package bridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	stdlog "log"
	"regexp"
	"sort"
	"time"

	"github.com/colonelpanic8/google-messages-multidevice-bridge/internal/model"
	"github.com/colonelpanic8/google-messages-multidevice-bridge/internal/provider"
	"github.com/colonelpanic8/google-messages-multidevice-bridge/internal/store"
)

var ErrInvalid = errors.New("invalid request")
var validKey = regexp.MustCompile(`^[A-Za-z0-9_-]{16,128}$`)

const maxConnectionEvents = 20

// Every conversation request is a push to the phone, so a periodic sync only
// fetches messages for conversations whose snapshot changed, plus any not
// fetched within fullReconcileEvery to repair missed receipts and reactions.
const fullReconcileEvery = time.Hour

// maxSyncBackoff caps the delay between syncs while the phone is unresponsive.
const maxSyncBackoff = 30 * time.Minute

// Degraded reasons. A phone cause is the event that last marked the phone
// unresponsive; awaiting_phone means nothing has confirmed it yet.
var degradedDetail = map[string]string{
	"transport_interrupted": "The connection to Google dropped; reconnecting automatically.",
	"phone_not_responding":  "Your phone stopped answering the bridge's pings.",
	"phone_ping_failed":     "The bridge could not send pings to your phone.",
	"awaiting_phone":        "Waiting for your phone to answer.",
}

func (b *Bridge) setStateLocked(state string) {
	now := time.Now().UTC()
	if state != b.status.State {
		if !b.status.StateSince.IsZero() {
			stdlog.Printf("%s state=%s after %s for %s", b.Network(), state, b.status.State, now.Sub(b.status.StateSince).Round(time.Second))
		}
		b.status.StateSince = now
	}
	b.status.State, b.status.Updated = state, now
}

func (b *Bridge) recordConnectionEventLocked(event string) {
	events := b.status.ConnectionEvents
	if len(events) >= maxConnectionEvents {
		events = events[len(events)-maxConnectionEvents+1:]
	}
	// A fresh slice keeps copies already handed out by Status unchanged.
	b.status.ConnectionEvents = append(append([]ConnectionEvent(nil), events...), ConnectionEvent{At: time.Now().UTC(), Event: event})
}

func (b *Bridge) recordConnectionEvent(event string) {
	stdlog.Printf("%s connection event=%s", b.Network(), event)
	b.mu.Lock()
	b.recordConnectionEventLocked(event)
	b.mu.Unlock()
}

// connection applies the liveness implied by a provider event. phoneCause names
// the event when it is what marked the phone unresponsive.
func (b *Bridge) connection(event string, transport, phone bool, phoneCause string) {
	stdlog.Printf("%s connection event=%s", b.Network(), event)
	b.mu.Lock()
	b.recordConnectionEventLocked(event)
	if b.status.State == "storage_failed" || b.status.State == "authentication_required" || b.status.State == "connection_failed" {
		b.mu.Unlock()
		return
	}
	if phone {
		b.phoneCause = ""
	} else if phoneCause != "" {
		b.phoneCause = phoneCause
	}
	b.status.Transport, b.status.Phone = transport, phone
	b.status.Reason = ""
	switch {
	case !transport:
		b.status.Reason = "transport_interrupted"
	case !phone && b.phoneCause != "":
		b.status.Reason = b.phoneCause
	case !phone:
		b.status.Reason = "awaiting_phone"
	}
	b.status.Detail = degradedDetail[b.status.Reason]
	if transport && phone {
		b.setStateLocked("connected")
	} else {
		b.setStateLocked("degraded")
	}
	b.mu.Unlock()
	wake(b.sendWake)
}
func wake(ch chan struct{}) {
	select {
	case ch <- struct{}{}:
	default:
	}
}
func (b *Bridge) RequestSync() { wake(b.syncWake) }

// RequestFullSync asks the next sync to fetch messages for every recent
// conversation, changed or not.
func (b *Bridge) RequestFullSync() {
	b.fullSync.Store(true)
	wake(b.syncWake)
}
func (b *Bridge) getProvider() provider.Provider {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.provider
}

func (b *Bridge) setProvider(p provider.Provider) {
	b.mu.Lock()
	b.provider = p
	b.mu.Unlock()
}
func (b *Bridge) borrowProvider(ctx context.Context) (provider.Provider, context.Context, func()) {
	b.mu.Lock()
	p, lifetime := b.provider, b.providerCtx
	if p == nil {
		b.mu.Unlock()
		return nil, ctx, func() {}
	}
	b.providerOps.Add(1)
	b.mu.Unlock()
	callCtx, cancel := context.WithTimeout(ctx, 45*time.Second)
	stop := func() bool { return false }
	if lifetime != nil {
		stop = context.AfterFunc(lifetime, cancel)
	}
	return p, callCtx, func() { stop(); cancel(); b.providerOps.Done() }
}

// Prepare upgrades the prototype's latest snapshots. Original durable events are
// retained; the API normalizes them on read. Re-running this is safe.
func (b *Bridge) Prepare() error {
	b.prepareOnce.Do(func() { b.prepareErr = b.prepare() })
	return b.prepareErr
}
func (b *Bridge) prepare() error {
	interrupted, err := b.Store.RecoverPairingAttempt()
	if err != nil {
		return err
	}
	if interrupted {
		b.mu.Lock()
		b.pairingState = PairingState{generation: b.pairingState.generation + 1, State: "failed", Reason: "bridge_restarted", Detail: "The bridge restarted during pairing; the previous saved session was kept. Start pairing again"}
		b.mu.Unlock()
	}
	if err := b.Store.UpgradeSessionMetadata(); err != nil {
		return err
	}
	if err := b.Store.RecoverSending(); err != nil {
		return err
	}
	for _, kind := range []string{"message", "conversation"} {
		var upgrades []provider.Snapshot
		if _, err := b.Store.EachLatest(kind, func(raw json.RawMessage) error {
			snap, legacy, err := provider.NormalizeLegacy(kind, raw)
			if legacy && err == nil {
				upgrades = append(upgrades, snap)
			}
			return err
		}); err != nil {
			return err
		}
		for _, snap := range upgrades {
			if _, err := b.Store.Apply(snap.Event, snap.Private, nil); err != nil {
				return err
			}
		}
	}
	return nil
}
func (b *Bridge) Queue(id string, req model.SendRequest) (model.Outbox, bool, error) {
	b.mutationMu.RLock()
	defer b.mutationMu.RUnlock()
	if b.PairingActive() {
		return model.Outbox{}, false, ErrPairing
	}
	if err := validateRequest(&req); err != nil || !validKey.MatchString(id) {
		return model.Outbox{}, false, ErrInvalid
	}
	if existing, err := b.Store.Outbox(id); err == nil {
		if !existing.Request.Equal(req) {
			return model.Outbox{}, false, store.ErrConflict
		}
		return existing, false, nil
	} else if !errors.Is(err, store.ErrNotFound) {
		return model.Outbox{}, false, err
	}
	if req.Kind != "conversation" {
		if current, err := b.Store.EntityCurrent("conversation", req.ConversationID); err != nil {
			return model.Outbox{}, false, err
		} else if !current {
			return model.Outbox{}, false, ErrInvalid
		}
		raw, err := b.Store.Record("conversation", req.ConversationID)
		if err != nil {
			return model.Outbox{}, false, err
		}
		var conv model.Conversation
		if err = json.Unmarshal(raw, &conv); err != nil {
			return model.Outbox{}, false, err
		}
		if conv.ReadOnly || conv.State == "deleted" {
			return model.Outbox{}, false, ErrInvalid
		}
		target := req.ReplyTo
		if len(req.Mentions) > 0 {
			known := make(map[string]bool, len(conv.Participants))
			for _, p := range conv.Participants {
				if p.ID != "" {
					known[p.ID] = true
				}
			}
			for _, m := range req.Mentions {
				if !known[m.ParticipantID] {
					return model.Outbox{}, false, ErrInvalid
				}
			}
		}
		if req.Kind == "reaction" {
			target = req.MessageID
		}
		if target != "" {
			if err := b.targetMessage(req.ConversationID, target); err != nil {
				return model.Outbox{}, false, err
			}
		}
		var size int64
		for _, id := range req.AttachmentIDs {
			upload, err := b.upload(id)
			if err != nil {
				return model.Outbox{}, false, err
			}
			size += upload.Size
		}
		if size > provider.MaxAttachmentBytes {
			return model.Outbox{}, false, provider.ErrTooLarge
		}
	}
	transactionID := b.connector.TransactionID()
	if b.Network() == "whatsapp" {
		if len(req.AttachmentIDs) > 1 {
			return model.Outbox{}, false, ErrInvalid
		}
	}
	o, created, err := b.Store.Enqueue(id, transactionID, req)
	if err == nil {
		b.Hub.Notify()
		wake(b.sendWake)
	}
	return o, created, err
}

// targetMessage checks that a reaction or reply names a live message in the
// conversation it is sent to.
func (b *Bridge) targetMessage(conversationID, id string) error {
	if current, err := b.Store.EntityCurrent("message", id); err != nil {
		return err
	} else if !current {
		return ErrInvalid
	}
	raw, err := b.Store.Record("message", id)
	if err != nil {
		return err
	}
	var msg model.Message
	if json.Unmarshal(raw, &msg) != nil || msg.ConversationID != conversationID || msg.Deleted {
		return ErrInvalid
	}
	return nil
}
func (b *Bridge) sendLoop(ctx context.Context) {
	ticker := time.NewTicker(b.sendRetry)
	defer ticker.Stop()
	for {
		if ctx.Err() != nil {
			return
		}
		if b.Status().State == "connected" {
			sent, err := b.sendOne(ctx)
			if err != nil {
				b.storageFailure(err)
				return
			}
			if sent {
				continue
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		case <-b.sendWake:
		}
	}
}
func (b *Bridge) sendOne(ctx context.Context) (bool, error) {
	p := b.getProvider()
	if p == nil || ctx.Err() != nil {
		return false, nil
	}
	records, err := b.Store.Queued("outbox")
	if err != nil {
		return false, err
	}
	queued := make([]model.Outbox, len(records))
	for i, raw := range records {
		if err := json.Unmarshal(raw, &queued[i]); err != nil {
			return false, err
		}
	}
	sort.Slice(queued, func(i, j int) bool { return queued[i].Created.Before(queued[j].Created) })
	blocked := make(map[string]bool)
	for _, candidate := range queued {
		if blocked[candidate.Request.ConversationID] {
			continue
		}
		callCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
		var target provider.SendTarget
		var err error
		if candidate.Request.Kind != "conversation" {
			target, err = p.Prepare(callCtx, candidate.Request.ConversationID)
		}
		if err == nil {
			target, err = b.prepareMedia(callCtx, p, target, candidate.Request)
		}
		cancel()
		if ctx.Err() != nil {
			return false, nil
		}
		if errors.Is(err, provider.ErrRejected) {
			err = b.Store.RejectQueued(candidate.ID, "Conversation has no usable outgoing sender or is read-only")
			if errors.Is(err, store.ErrConflict) {
				continue
			}
			if err != nil {
				return false, err
			}
			b.Hub.Notify()
			return true, nil
		}
		if errors.Is(err, ErrStorage) {
			return false, err
		}
		if err != nil {
			stdlog.Printf("%s send %s not ready: %v", b.Network(), candidate.ID, err)
			blocked[candidate.Request.ConversationID] = true
			continue
		}
		if b.PairingActive() {
			return false, nil
		}
		watermark, err := b.Store.HistoryWatermark()
		if err != nil {
			return false, err
		}
		o, err := b.claimSend(candidate.ID)
		if errors.Is(err, ErrPairing) {
			return false, nil
		}
		if errors.Is(err, store.ErrConflict) {
			continue
		}
		if err != nil {
			return false, err
		}
		b.Hub.Notify()
		callCtx, cancel = context.WithTimeout(ctx, b.sendTimeout)
		dispatched := time.Now()
		switch o.Request.Kind {
		case "conversation":
			var snap provider.Snapshot
			snap, err = p.CreateConversation(callCtx, o.Request.Recipients, o.Request.GroupName)
			if err == nil {
				cancel()
				if err = b.Store.FinishConversation(o.ID, snap.Event, snap.Private, watermark); err != nil {
					return true, err
				}
				b.Hub.Notify()
				b.RequestSync()
				return true, nil
			}
		case "reaction":
			target.TransactionID = o.TransactionID
			err = p.React(callCtx, target, o.Request.MessageID, o.Request.Emoji, o.Request.Remove)
		default:
			err = p.Send(callCtx, target, o)
		}
		cancel()
		state, detail := "accepted", "Provider accepted the request; delivery is not confirmed"
		if o.Request.Kind == "reaction" {
			detail = "Provider accepted the reaction update"
		}
		if errors.Is(err, provider.ErrRejected) {
			state, detail = "rejected", "Provider explicitly rejected the send request"
			if errors.Is(err, provider.ErrRecipientUnavailable) {
				detail = "Recipient is not registered on this network"
			}
		} else if err != nil {
			state, detail = "ambiguous", "Send outcome unknown; inspect phone before sending again"
		}
		if err != nil {
			stdlog.Printf("%s send %s %s after %s: %v", b.Network(), o.ID, state, time.Since(dispatched).Round(time.Millisecond), err)
		}
		if err = b.Store.Finish(o.ID, state, detail); err != nil {
			return true, err
		}
		b.Hub.Notify()
		b.RequestSync()
		return true, nil
	}
	return false, nil
}
func (b *Bridge) syncLoop(ctx context.Context) {
	ticker := time.NewTicker(b.syncEvery)
	defer ticker.Stop()
	// A new connection starts empty, so its first sync fetches everything.
	seen := map[string]reconciled{}
	failures := 0
	var retryAt time.Time
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		case <-b.syncWake:
		}
		if ctx.Err() != nil {
			return
		}
		before := b.Status()
		// A fresh libgm session may never emit ClientReady. A read-only history
		// request establishes phone liveness without allowing queued mutations.
		if !before.Transport || (before.State != "connected" && before.State != "degraded") {
			continue
		}
		// Requests the phone cannot answer queue up for it, so stop adding
		// them until it answers something else or someone asks.
		started := time.Now()
		if failures > 0 && !before.Phone && started.Before(retryAt) && !b.fullSync.Load() {
			continue
		}
		if b.fullSync.Swap(false) {
			clear(seen)
		}
		b.mu.Lock()
		b.status.SyncState = "running"
		b.mu.Unlock()
		err := b.reconcile(ctx, seen, func() { b.phoneAnswered(ctx, before) })
		b.mu.Lock()
		if err != nil {
			failures++
			backoff := min(b.syncEvery<<min(failures-1, 8), maxSyncBackoff)
			retryAt = started.Add(backoff)
			stdlog.Printf("%s sync failed (%d in a row): %v", b.Network(), failures, err)
			b.status.SyncState = "failed"
		} else {
			failures = 0
			now := time.Now().UTC()
			b.status.SyncState = "recent_window_complete"
			if b.Network() == "whatsapp" {
				b.status.SyncState = "metadata_refreshed"
			}
			b.status.LastSync = &now
		}
		b.mu.Unlock()
	}
}

// phoneAnswered marks the phone reachable after a sync round trip, unless a
// connection event arrived since the sync began.
func (b *Bridge) phoneAnswered(ctx context.Context, before Status) {
	b.mu.Lock()
	if b.status.Updated.Equal(before.Updated) && ctx.Err() == nil {
		if !b.status.Phone || b.status.State != "connected" {
			b.recordConnectionEventLocked("sync_reached_phone")
		}
		b.setStateLocked("connected")
		b.status.Phone = true
		b.phoneCause = ""
		b.status.Reason, b.status.Detail = "", ""
		b.status.Updated = time.Now().UTC()
	}
	b.mu.Unlock()
	wake(b.sendWake)
	wake(b.historyWake)
}
func (b *Bridge) apply(snap provider.Snapshot, watermark uint64) error {
	added, err := b.Store.Apply(snap.Event, snap.Private, &watermark)
	if added {
		b.dataReceived()
		b.Hub.Notify()
	}
	if errors.Is(err, store.ErrInvalidEvent) {
		b.droppedUpdate(err)
		return nil
	}
	if err != nil {
		b.storageFailure(err)
		return fmt.Errorf("%w: %v", ErrStorage, err)
	}
	return nil
}

type reconciled struct {
	snapshot string
	at       time.Time
}

// reconcile refreshes recent conversations. With a seen map it skips message
// fetches for conversations unchanged since a fetch within fullReconcileEvery
// and records the ones it fetches; a nil map fetches every conversation.
// answered runs once the phone has answered the conversation list. The phone
// drops an occasional message fetch, so one unanswered fetch neither hides
// that it is reachable nor stops the remaining conversations from syncing.
func (b *Bridge) reconcile(ctx context.Context, seen map[string]reconciled, answered func()) error {
	p := b.getProvider()
	if p == nil {
		return provider.ErrUnavailable
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Minute)
	defer cancel()
	watermark, err := b.Store.HistoryWatermark()
	if err != nil {
		b.storageFailure(err)
		return err
	}
	callCtx, done := context.WithTimeout(ctx, 30*time.Second)
	convs, err := p.Conversations(callCtx)
	done()
	if err != nil {
		return err
	}
	if answered != nil {
		answered()
	}
	var fetchErr error
	for _, c := range convs {
		if err = b.apply(c, watermark); err != nil {
			return err
		}
		id, snapshot := c.Event.EntityID, string(c.Event.Data)
		if last, ok := seen[id]; ok && last.snapshot == snapshot && time.Since(last.at) < fullReconcileEvery {
			continue
		}
		mark, err := b.Store.HistoryWatermark()
		if err != nil {
			b.storageFailure(err)
			return err
		}
		callCtx, done := context.WithTimeout(ctx, 30*time.Second)
		messages, err := p.Messages(callCtx, c.Event.EntityID)
		done()
		if err != nil {
			if ctx.Err() != nil {
				return err
			}
			if fetchErr == nil {
				fetchErr = fmt.Errorf("conversation %s: %w", id, err)
			}
			continue
		}
		for _, m := range messages {
			if err = b.apply(m, mark); err != nil {
				return err
			}
		}
		if seen != nil {
			seen[id] = reconciled{snapshot: snapshot, at: time.Now()}
		}
	}
	return fetchErr
}
func (b *Bridge) MarkRead(ctx context.Context, conv, id string) error {
	b.mutationMu.RLock()
	defer b.mutationMu.RUnlock()
	if b.PairingActive() {
		return ErrPairing
	}
	if current, err := b.Store.EntityCurrent("message", id); err != nil {
		return err
	} else if !current {
		return ErrInvalid
	}
	raw, err := b.Store.Record("message", id)
	if err != nil {
		return err
	}
	var m model.Message
	if json.Unmarshal(raw, &m) != nil || m.ConversationID != conv {
		return ErrInvalid
	}
	p, ctx, release := b.borrowProvider(ctx)
	defer release()
	if p == nil || b.Status().State != "connected" {
		return provider.ErrUnavailable
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if err = p.MarkRead(ctx, conv, id); err != nil {
		return provider.ErrUnavailable
	}
	changed, err := b.Store.ReadConversation(conv, m.Time)
	if err != nil {
		b.storageFailure(err)
		return fmt.Errorf("%w: %v", ErrStorage, err)
	}
	if changed {
		b.Hub.Notify()
	}
	b.RequestSync()
	return nil
}
func (b *Bridge) Attachment(ctx context.Context, id string) ([]byte, error) {
	if len(id) != 64 {
		return nil, ErrInvalid
	}
	data, err := b.Store.Media(id)
	if err == nil {
		return data, nil
	}
	if !errors.Is(err, store.ErrNotFound) {
		return nil, err
	}
	metadata, err := b.Store.Private(id)
	if err != nil {
		return nil, err
	}
	p, ctx, release := b.borrowProvider(ctx)
	defer release()
	if p == nil {
		return nil, provider.ErrUnavailable
	}
	data, err = p.Attachment(ctx, metadata)
	if err != nil {
		return nil, err
	}
	if len(data) > provider.MaxAttachmentBytes {
		return nil, ErrInvalid
	}
	if err = b.Store.PutMedia(id, data); err != nil {
		return nil, err
	}
	return data, nil
}

// RequestAttachment asks the phone for full media once per minute per
// attachment. The result arrives later as a message update.
func (b *Bridge) RequestAttachment(ctx context.Context, id string) error {
	if len(id) != 64 {
		return ErrInvalid
	}
	part, err := b.Store.Private(provider.PartKey(id))
	if err != nil {
		return err
	}
	p, ctx, release := b.borrowProvider(ctx)
	defer release()
	if p == nil || b.Status().State != "connected" {
		return provider.ErrUnavailable
	}
	b.mu.Lock()
	now := time.Now()
	if last := b.mediaRequested[id]; now.Sub(last) < time.Minute {
		b.mu.Unlock()
		return nil
	}
	if b.mediaRequested == nil {
		b.mediaRequested = make(map[string]time.Time)
	}
	b.mediaRequested[id] = now
	b.mu.Unlock()
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	if err = p.RequestMedia(ctx, part); err != nil {
		b.mu.Lock()
		delete(b.mediaRequested, id)
		b.mu.Unlock()
		return err
	}
	return nil
}

func (b *Bridge) claimSend(id string) (model.Outbox, error) {
	b.mutationMu.RLock()
	defer b.mutationMu.RUnlock()
	if b.PairingActive() {
		return model.Outbox{}, ErrPairing
	}
	return b.Store.ClaimQueued(id)
}
