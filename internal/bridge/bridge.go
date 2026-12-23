package bridge

import (
	"context"
	"errors"
	"fmt"
	stdlog "log"
	"sync"
	"sync/atomic"
	"time"

	"github.com/colonelpanic8/google-messages-multidevice-bridge/internal/buildinfo"
	"github.com/colonelpanic8/google-messages-multidevice-bridge/internal/provider"
	"github.com/colonelpanic8/google-messages-multidevice-bridge/internal/store"
)

// ErrStorage wraps failures that leave the database untrustworthy. Callers
// should stop serving; every other Run error leaves stored history readable.
var ErrStorage = errors.New("storage failure")

type Status struct {
	Build      buildinfo.Info `json:"build"`
	Network    string         `json:"network"`
	State      string         `json:"state"`
	Reason     string         `json:"reason,omitempty"`
	Detail     string         `json:"detail,omitempty"`
	Updated    time.Time      `json:"updated"`
	StateSince time.Time      `json:"state_since"`
	Transport  bool           `json:"transport_connected"`
	Phone      bool           `json:"phone_responsive"`
	SyncState  string         `json:"sync_state"`
	LastSync   *time.Time     `json:"last_sync,omitempty"`
	// LastDataReceived is when provider data last changed stored history;
	// LastSync only means a sync round trip succeeded.
	LastDataReceived      *time.Time `json:"last_data_received,omitempty"`
	DroppedUpdates        int        `json:"dropped_updates,omitempty"`
	LastDroppedUpdate     *time.Time `json:"last_dropped_update,omitempty"`
	SessionEpoch          uint64     `json:"session_epoch"`
	PreviousConversations int        `json:"previous_session_conversations"`
	PreviousMessages      int        `json:"previous_session_messages"`
	// Oldest first, so a client can tell a flapping connection from a stuck one.
	ConnectionEvents []ConnectionEvent `json:"connection_events,omitempty"`
	PhoneReport      PhoneReport       `json:"phone_report"`
	Outage           *Outage           `json:"outage,omitempty"`
}

// PhoneReport is the phone's latest account of its own connection, from the
// alerts it sends. Empty fields mean it has not said.
type PhoneReport struct {
	Network       string `json:"network,omitempty"`
	Session       string `json:"session,omitempty"`
	BatteryLow    bool   `json:"battery_low,omitempty"`
	PushThrottled bool   `json:"push_throttled,omitempty"`
}

// Outage spans a loss of the phone connection, including brief recoveries
// inside it. Announced is set once it has lasted long enough to tell anyone.
type Outage struct {
	Since     time.Time `json:"since"`
	Announced bool      `json:"announced"`
}

type ConnectionEvent struct {
	At    time.Time `json:"at"`
	Event string    `json:"event"`
}

type Bridge struct {
	whatsappQuarantined uint64

	network          string
	mutationMu       sync.RWMutex
	offlineOnly      bool
	pairingState     PairingState
	pairCookies      map[string]string
	pairBotGuard     *botGuardOffer // travels with pairCookies; never persisted
	attemptBotGuard  *botGuardOffer // handed to the running pairing attempt
	pairWake         chan struct{}
	pairCancel       context.CancelFunc
	pairDone         chan struct{}
	pairAttempt      func(context.Context, map[string]string, func(string)) error
	connectionCancel context.CancelFunc
	reconnectWake    chan struct{}
	reconnectDelay   time.Duration
	historyWake      chan struct{}
	typingSent       map[string]time.Time
	contactsMu       sync.Mutex
	mediaRequested   map[string]time.Time
	Store            *store.Store
	Hub              *Hub
	connector        connection
	fatal            chan error
	mu               sync.RWMutex
	status           Status
	phoneCause       string
	provider         provider.Provider
	providerCtx      context.Context
	providerOps      sync.WaitGroup
	prepareOnce      sync.Once
	prepareErr       error
	storageErr       error
	syncWake         chan struct{}
	fullSync         atomic.Bool
	sendWake         chan struct{}
	eventMu          sync.Mutex
	stopped          bool
	pairing          bool

	lastData      time.Time
	lastDataSaved time.Time

	syncEvery   time.Duration
	sendRetry   time.Duration
	sendTimeout time.Duration
}

func New(s *store.Store) *Bridge {
	b := &Bridge{connector: &googleConnection{}, pairWake: make(chan struct{}, 1), reconnectWake: make(chan struct{}, 1), reconnectDelay: 5 * time.Second, historyWake: make(chan struct{}, 1), Store: s, Hub: NewHub(), fatal: make(chan error, 1), syncWake: make(chan struct{}, 1), sendWake: make(chan struct{}, 1), syncEvery: 5 * time.Minute, sendRetry: 5 * time.Second, sendTimeout: 90 * time.Second}
	b.setStatus("offline", "")
	return b
}
func (b *Bridge) Status() Status {
	b.mu.RLock()
	status := b.status
	status.Build = buildinfo.Get()
	status.Network = b.Network()
	if b.whatsappQuarantined > 0 {
		if status.Detail != "" {
			status.Detail += "; "
		}
		status.Detail += fmt.Sprintf("%d WhatsApp pending events quarantined", b.whatsappQuarantined)
	}
	lastData := b.lastData
	b.mu.RUnlock()
	if saved, err := b.Store.LastDataReceived(); err == nil && saved.After(lastData) {
		lastData = saved
	}
	if !lastData.IsZero() {
		status.LastDataReceived = &lastData
	}
	if summary, err := b.Store.SessionSummary(); err == nil {
		status.SessionEpoch = summary.Epoch
		status.PreviousConversations = summary.PreviousConversations
		status.PreviousMessages = summary.PreviousMessages
	}
	return status
}
func (b *Bridge) setStatus(state, detail string) {
	b.setStatusReason(state, "", detail)
}
func (b *Bridge) setStatusReason(state, reason, detail string) {
	defer b.Hub.Notify()
	b.mu.Lock()
	b.setStateLocked(state)
	b.status.Reason, b.status.Detail = reason, detail
	if state != "connected" && state != "degraded" {
		b.status.Transport, b.status.Phone = false, false
	}
	b.mu.Unlock()
}
func (b *Bridge) fail(err error) {
	if !b.failed() {
		b.setStatus("connection_failed", "Provider stopped; restart the service or pair again")
	}
	select {
	case b.fatal <- err:
	default:
	}
}
func (b *Bridge) storageFailure(err error) {
	b.mu.Lock()
	b.storageErr = fmt.Errorf("%w: %v", ErrStorage, err)
	b.mu.Unlock()
	b.setStatus("storage_failed", "Database write failed; stop the service and inspect storage")
	b.fail(fmt.Errorf("%w: %v", ErrStorage, err))
	wake(b.reconnectWake)
	wake(b.pairWake)
}

// persist commits before the error-aware provider callback admits its ACK.
func (b *Bridge) persist(snap provider.Snapshot) error {
	changed, err := b.Store.Apply(snap.Event, snap.Private, nil)
	if errors.Is(err, store.ErrInvalidEvent) {
		b.droppedUpdate(err)
		return nil
	}
	if err != nil {
		b.storageFailure(err)
		return fmt.Errorf("%w: %v", ErrStorage, err)
	}
	if changed {
		b.dataReceived()
		b.Hub.Notify()
	}
	return nil
}

const lastDataSaveEvery = time.Minute

func (b *Bridge) dataReceived() {
	now := time.Now().UTC()
	b.mu.Lock()
	b.lastData = now
	save := now.Sub(b.lastDataSaved) >= lastDataSaveEvery
	if save {
		b.lastDataSaved = now
	}
	b.mu.Unlock()
	if save {
		if err := b.Store.MarkDataReceived(now); err != nil {
			stdlog.Printf("%s record data received: %v", b.Network(), err)
		}
	}
}

func (b *Bridge) droppedUpdate(err error) {
	stdlog.Printf("%s dropped phone update: %v", b.Network(), err)
	now := time.Now().UTC()
	b.mu.Lock()
	b.status.DroppedUpdates++
	b.status.LastDroppedUpdate = &now
	b.mu.Unlock()
	b.Hub.Notify()
}
func (b *Bridge) closeHandler() {
	b.eventMu.Lock()
	b.stopped = true
	b.eventMu.Unlock()
}
func (b *Bridge) failed() bool {
	switch b.Status().State {
	case "authentication_required", "connection_failed", "storage_failed":
		return true
	}
	return false
}

// connection owns network-specific pairing, events and connection lifetime.
type connection interface {
	TransactionID() string
	Run(*Bridge, context.Context, bool, map[string]string, func(string)) error
	Handle(*Bridge, any) error
}

func (b *Bridge) Run(ctx context.Context, offline bool, credentials map[string]string, confirmation func(string)) error {
	return b.connector.Run(b, ctx, offline, credentials, confirmation)
}

func (b *Bridge) Handle(event any) error { return b.connector.Handle(b, event) }
