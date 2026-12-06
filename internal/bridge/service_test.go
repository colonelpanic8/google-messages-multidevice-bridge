package bridge

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/colonelpanic8/google-messages-multidevice-bridge/internal/model"
	"github.com/colonelpanic8/google-messages-multidevice-bridge/internal/provider"
	"github.com/colonelpanic8/google-messages-multidevice-bridge/internal/store"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/events"
)

type fakeProvider struct {
	create           func(context.Context, []string, string) (provider.Snapshot, error)
	contacts         func(context.Context) ([]model.Contact, error)
	react            func(context.Context, provider.SendTarget, string, string, bool) error
	upload           func(context.Context, []byte, string, string) ([]byte, error)
	messagePage      func(context.Context, string, []byte) ([]provider.Snapshot, []byte, error)
	conversationPage func(context.Context, string, []byte) ([]provider.Snapshot, []byte, error)
	prepare          func(context.Context, string) (provider.SendTarget, error)
	send             func(context.Context, model.Outbox) error
	conversations    func(context.Context) ([]provider.Snapshot, error)
	messages         func(context.Context, string) ([]provider.Snapshot, error)
	requestMedia     func(context.Context, []byte) error
	markRead         func(context.Context, string, string) error
}

func (f *fakeProvider) RequestMedia(ctx context.Context, part []byte) error {
	if f.requestMedia != nil {
		return f.requestMedia(ctx, part)
	}
	return provider.ErrUnavailable
}

func (f *fakeProvider) Prepare(ctx context.Context, id string) (provider.SendTarget, error) {
	if f.prepare != nil {
		return f.prepare(ctx, id)
	}
	return provider.SendTarget{ConversationID: id}, nil
}
func (f *fakeProvider) Send(ctx context.Context, target provider.SendTarget, o model.Outbox) error {
	return f.send(ctx, o)
}
func (f *fakeProvider) Conversations(ctx context.Context) ([]provider.Snapshot, error) {
	return f.conversations(ctx)
}
func (f *fakeProvider) Messages(ctx context.Context, id string) ([]provider.Snapshot, error) {
	return f.messages(ctx, id)
}
func (f *fakeProvider) MarkRead(ctx context.Context, conv, id string) error {
	if f.markRead != nil {
		return f.markRead(ctx, conv, id)
	}
	return nil
}
func (f *fakeProvider) Attachment(context.Context, []byte) ([]byte, error) {
	return []byte("synthetic media"), nil
}
func testBridge(t *testing.T) *Bridge {
	t.Helper()
	s, err := store.Open(filepath.Join(t.TempDir(), "bridge.db"), bytes.Repeat([]byte{2}, 32))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return New(s)
}
func snapshot(t *testing.T, kind, id string, value any) provider.Snapshot {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return provider.Snapshot{Event: store.Event{Type: kind, EntityID: id, Data: data}}
}
func TestSendPersistsAttemptBeforeProviderAndNeverAutomaticallyRetries(t *testing.T) {
	for _, test := range []struct {
		name, state string
		err         error
	}{{"accepted", "accepted", nil}, {"timeout", "ambiguous", context.DeadlineExceeded}, {"rejected", "rejected", provider.ErrRejected}} {
		t.Run(test.name, func(t *testing.T) {
			b := testBridge(t)
			conv := snapshot(t, "conversation", "c1", model.Conversation{Schema: 1, ID: "c1"})
			if _, err := b.Store.Append(conv.Event); err != nil {
				t.Fatal(err)
			}
			req := model.SendRequest{ConversationID: "c1", Text: "synthetic"}
			o, created, err := b.Queue("idempotency-key-01", req)
			if err != nil || !created {
				t.Fatalf("%+v %v %v", o, created, err)
			}
			calls := 0
			b.provider = &fakeProvider{send: func(ctx context.Context, o model.Outbox) error {
				calls++
				stored, err := b.Store.Outbox(o.ID)
				if err != nil || stored.State != "sending" {
					t.Fatalf("attempt not durable before send: %+v %v", stored, err)
				}
				return test.err
			}}
			if sent, err := b.sendOne(context.Background()); err != nil || !sent {
				t.Fatalf("%v %v", sent, err)
			}
			stored, err := b.Store.Outbox(o.ID)
			if err != nil || stored.State != test.state {
				t.Fatalf("%+v %v", stored, err)
			}
			if _, created, err = b.Queue(o.ID, req); err != nil || created {
				t.Fatalf("duplicate queue: %v %v", created, err)
			}
			if sent, err := b.sendOne(context.Background()); err != nil || sent || calls != 1 {
				t.Fatalf("unexpected resend %v %v calls=%d", sent, err, calls)
			}
		})
	}
}
func TestReconciliationRepairsMissingMessageWithoutRegressingLiveReceipt(t *testing.T) {
	b := testBridge(t)
	conv := snapshot(t, "conversation", "c1", model.Conversation{Schema: 1, ID: "c1"})
	old := model.Message{Schema: 1, ID: "m1", ConversationID: "c1", Status: "outgoing_complete", Text: "synthetic"}
	b.provider = &fakeProvider{
		conversations: func(context.Context) ([]provider.Snapshot, error) { return []provider.Snapshot{conv}, nil },
		messages: func(context.Context, string) ([]provider.Snapshot, error) {
			live := old
			live.Status = "outgoing_displayed"
			if _, err := b.Store.Append(snapshot(t, "message", "m1", live).Event); err != nil {
				t.Fatal(err)
			}
			missing := model.Message{Schema: 1, ID: "m2", ConversationID: "c1", Text: "missed while disconnected"}
			return []provider.Snapshot{snapshot(t, "message", "m1", old), snapshot(t, "message", "m2", missing)}, nil
		},
	}
	if err := b.reconcile(context.Background(), nil, nil); err != nil {
		t.Fatal(err)
	}
	raw, err := b.Store.Record("message", "m1")
	if err != nil {
		t.Fatal(err)
	}
	var got model.Message
	if err = json.Unmarshal(raw, &got); err != nil {
		t.Fatal(err)
	}
	if got.Status != "outgoing_displayed" {
		t.Fatal("receipt regressed")
	}
	if _, err = b.Store.Record("message", "m2"); err != nil {
		t.Fatal("gap was not filled", err)
	}
}
func TestTransportRecoveryDoesNotInventPhoneRecovery(t *testing.T) {
	b := testBridge(t)
	b.Handle(&events.ClientReady{})
	b.Handle(&events.PhoneNotResponding{})
	b.Handle(&events.ListenTemporaryError{})
	b.Handle(&events.ListenRecovered{})
	status := b.Status()
	if status.State != "degraded" || !status.Transport || status.Phone {
		t.Fatalf("%+v", status)
	}
	b.Handle(&events.PhoneRespondingAgain{})
	if b.Status().State != "connected" {
		t.Fatal(b.Status())
	}
}
func TestCatchUpRequestKeepsPhoneResponsive(t *testing.T) {
	b := testBridge(t)
	b.Handle(&events.ClientReady{})
	b.Handle(&events.PhoneNotResponding{})
	// libgm requests a catch-up, announced as NoDataReceived, whenever the phone answers again.
	b.Handle(&events.PhoneRespondingAgain{})
	b.Handle(&events.NoDataReceived{})
	status := b.Status()
	if status.State != "connected" || !status.Phone || status.Reason != "" {
		t.Fatalf("%+v", status)
	}
	if events := status.ConnectionEvents; events[len(events)-1].Event != "no_data_received" {
		t.Fatalf("events %+v", events)
	}
}
func TestDuplicateRequestSurvivesConversationBecomingReadOnly(t *testing.T) {
	b := testBridge(t)
	conv := model.Conversation{Schema: 1, ID: "c1"}
	if _, err := b.Store.Append(snapshot(t, "conversation", "c1", conv).Event); err != nil {
		t.Fatal(err)
	}
	req := model.SendRequest{ConversationID: "c1", Text: "synthetic"}
	if _, _, err := b.Queue("idempotency-key-01", req); err != nil {
		t.Fatal(err)
	}
	conv.ReadOnly = true
	if _, err := b.Store.Append(snapshot(t, "conversation", "c1", conv).Event); err != nil {
		t.Fatal(err)
	}
	if _, created, err := b.Queue("idempotency-key-01", req); err != nil || created {
		t.Fatalf("lost idempotency: %v %v", created, err)
	}
	if _, _, err := b.Queue("idempotency-key-02", req); !errors.Is(err, ErrInvalid) {
		t.Fatalf("new send to read-only conversation: %v", err)
	}
}

func TestPreparationDoesNotConsumeSendAndCancellationWins(t *testing.T) {
	for _, outcome := range []string{"unavailable", "canceled", "rejected"} {
		t.Run(outcome, func(t *testing.T) {
			b := testBridge(t)
			if _, err := b.Store.Append(snapshot(t, "conversation", "c1", model.Conversation{Schema: 1, ID: "c1"}).Event); err != nil {
				t.Fatal(err)
			}
			o, _, err := b.Queue("preparation-key-01", model.SendRequest{ConversationID: "c1", Text: "synthetic"})
			if err != nil {
				t.Fatal(err)
			}
			b.setProvider(&fakeProvider{prepare: func(ctx context.Context, id string) (provider.SendTarget, error) {
				item, err := b.Store.Outbox(o.ID)
				if err != nil || item.State != "queued" {
					t.Fatalf("preparation consumed send: %+v %v", item, err)
				}
				if outcome == "canceled" {
					if _, err := b.Store.CancelQueued(o.ID); err != nil {
						t.Fatal(err)
					}
					return provider.SendTarget{ConversationID: id}, nil
				}
				if outcome == "rejected" {
					return provider.SendTarget{}, provider.ErrRejected
				}
				return provider.SendTarget{}, provider.ErrUnavailable
			}, send: func(context.Context, model.Outbox) error { t.Fatal("unexpected send"); return nil }})
			if _, err := b.sendOne(context.Background()); err != nil {
				t.Fatal(err)
			}
			item, err := b.Store.Outbox(o.ID)
			expected := outcome
			if outcome == "unavailable" {
				expected = "queued"
			}
			if err != nil || item.State != expected {
				t.Fatalf("%+v %v", item, err)
			}
		})
	}
}

func TestReconciliationChecksUnchangedConversationsAndFencesDuplicateLiveReceipt(t *testing.T) {
	b := testBridge(t)
	conv := snapshot(t, "conversation", "c1", model.Conversation{Schema: 1, ID: "c1"})
	current := model.Message{Schema: 1, ID: "m1", ConversationID: "c1", Status: "outgoing_displayed"}
	b.persist(conv)
	b.persist(snapshot(t, "message", "m1", current))
	calls := 0
	b.setProvider(&fakeProvider{
		conversations: func(context.Context) ([]provider.Snapshot, error) { return []provider.Snapshot{conv}, nil },
		messages: func(context.Context, string) ([]provider.Snapshot, error) {
			calls++
			// Identical live snapshots still establish a newer observation boundary.
			b.persist(snapshot(t, "message", "m1", current))
			old := current
			old.Status = "outgoing_complete"
			return []provider.Snapshot{snapshot(t, "message", "m1", old)}, nil
		},
	})
	for range 2 {
		if err := b.reconcile(context.Background(), nil, nil); err != nil {
			t.Fatal(err)
		}
	}
	raw, err := b.Store.Record("message", "m1")
	if err != nil {
		t.Fatal(err)
	}
	var got model.Message
	if err := json.Unmarshal(raw, &got); err != nil {
		t.Fatal(err)
	}
	if calls != 2 || got.Status != current.Status {
		t.Fatalf("calls=%d message=%+v", calls, got)
	}
}

func TestProviderAPICallsCancelAndDrainBeforeShutdown(t *testing.T) {
	b := testBridge(t)
	lifetime, cancel := context.WithCancel(context.Background())
	b.providerCtx = lifetime
	b.setProvider(&fakeProvider{})
	_, ctx, release := b.borrowProvider(context.Background())
	cancel()
	b.setProvider(nil)
	select {
	case <-ctx.Done():
	case <-time.After(time.Second):
		t.Fatal("provider call not canceled")
	}
	done := make(chan struct{})
	go func() { b.providerOps.Wait(); close(done) }()
	select {
	case <-done:
		t.Fatal("shutdown did not wait for active operation")
	default:
	}
	release()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("shutdown did not drain")
	}
	p, _, release := b.borrowProvider(context.Background())
	defer release()
	if p != nil {
		t.Fatal("provider still admits operations")
	}
}

func TestPrepareOnlyRecoversInterruptedSendsOnce(t *testing.T) {
	b := testBridge(t)
	if err := b.Prepare(); err != nil {
		t.Fatal(err)
	}
	o, _, err := b.Store.Enqueue("recovery-key-0001", "txn", model.SendRequest{ConversationID: "c1", Text: "synthetic"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := b.Store.ClaimQueued(o.ID); err != nil {
		t.Fatal(err)
	}
	if err := b.Prepare(); err != nil {
		t.Fatal(err)
	}
	got, err := b.Store.Outbox(o.ID)
	if err != nil || got.State != "sending" {
		t.Fatalf("live attempt changed by repeated preparation: %+v %v", got, err)
	}
}

func TestUnavailablePreparationPreservesConversationOrderWithoutBlockingOthers(t *testing.T) {
	b := testBridge(t)
	for i, c := range []string{"c1", "c1", "c2"} {
		_, _, err := b.Store.Enqueue(fmt.Sprintf("outbox-key-%06d", i), fmt.Sprint("txn", i), model.SendRequest{ConversationID: c, Text: "synthetic"})
		if err != nil {
			t.Fatal(err)
		}
	}
	prepared := []string{}
	b.setProvider(&fakeProvider{prepare: func(ctx context.Context, id string) (provider.SendTarget, error) {
		prepared = append(prepared, id)
		if id == "c1" {
			return provider.SendTarget{}, provider.ErrUnavailable
		}
		return provider.SendTarget{ConversationID: id}, nil
	}, send: func(ctx context.Context, o model.Outbox) error {
		if o.Request.ConversationID != "c2" {
			t.Fatal("sent past unavailable predecessor")
		}
		return nil
	}})
	if sent, err := b.sendOne(context.Background()); err != nil || !sent {
		t.Fatalf("%v %v", sent, err)
	}
	if len(prepared) != 2 || prepared[0] != "c1" || prepared[1] != "c2" {
		t.Fatal(prepared)
	}
}

func TestMissingSessionReportsAuthenticationRequired(t *testing.T) {
	b := testBridge(t)
	if err := b.Run(context.Background(), false, nil, nil); err == nil {
		t.Fatal("expected missing session")
	}
	b.Handle(&events.ListenRecovered{})
	s := b.Status()
	if s.State != "authentication_required" || s.Transport || s.Phone {
		t.Fatalf("%+v", s)
	}
}

func TestFatalProviderEventsDistinguishExpiredAuthentication(t *testing.T) {
	t.Run("expired authentication", func(t *testing.T) {
		b := testBridge(t)
		if err := b.Handle(&events.ListenFatalError{Error: events.ErrInvalidCredentials}); err != nil {
			t.Fatal(err)
		}
		status := b.Status()
		if status.State != "authentication_required" || status.Reason != "session_expired" {
			t.Fatalf("%+v", status)
		}
		pairing := b.PairingStatus()
		if !pairing.Required || pairing.Reason != "session_expired" || pairing.RequiredReason != "session_expired" {
			t.Fatalf("%+v", pairing)
		}
	})
	t.Run("non-authentication fatal error", func(t *testing.T) {
		b := testBridge(t)
		if err := b.Handle(&events.ListenFatalError{Error: errors.New("synthetic transport failure")}); err != nil {
			t.Fatal(err)
		}
		status := b.Status()
		if status.State != "connection_failed" || status.Reason != "provider_failure" {
			t.Fatalf("%+v", status)
		}
		if b.PairingStatus().Required {
			t.Fatal("transient/provider failure demanded re-pairing")
		}
	})
}

func TestSupervisorWaitsForAuthRecoveryButRetriesTransientFailure(t *testing.T) {
	t.Run("authentication waits", func(t *testing.T) {
		b := testBridge(t)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		var calls atomic.Int32
		first := make(chan struct{})
		second := make(chan struct{})
		done := make(chan error, 1)
		go func() {
			done <- b.supervise(ctx, false, func(context.Context) error {
				call := calls.Add(1)
				if call == 1 {
					close(first)
					b.setStatusReason("authentication_required", "session_expired", "re-pair")
					return errors.New("expired")
				}
				close(second)
				<-ctx.Done()
				return nil
			})
		}()
		<-first
		time.Sleep(20 * time.Millisecond)
		if got := calls.Load(); got != 1 {
			t.Fatalf("authentication failure retried %d times", got)
		}
		b.RequestReconnect()
		select {
		case <-second:
		case <-time.After(time.Second):
			t.Fatal("explicit recovery did not wake supervisor")
		}
		cancel()
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	})
	t.Run("transient retries", func(t *testing.T) {
		b := testBridge(t)
		b.reconnectDelay = time.Millisecond
		ctx, cancel := context.WithCancel(context.Background())
		second := make(chan struct{})
		done := make(chan error, 1)
		var calls atomic.Int32
		go func() {
			done <- b.supervise(ctx, false, func(context.Context) error {
				if calls.Add(1) == 2 {
					close(second)
				}
				return errors.New("temporary network failure")
			})
		}()
		select {
		case <-second:
		case <-time.After(time.Second):
			t.Fatal("transient failure was not retried")
		}
		cancel()
		if err := <-done; err != nil {
			t.Fatal(err)
		}
		if b.PairingStatus().Required {
			t.Fatal("transient failure demanded re-pairing")
		}
	})
}

func TestShutdownDuringAttemptRecordsAmbiguityAndStopsWorker(t *testing.T) {
	b := testBridge(t)
	o, _, err := b.Store.Enqueue("shutdown-send-key1", "transaction", model.SendRequest{ConversationID: "c1", Text: "synthetic"})
	if err != nil {
		t.Fatal(err)
	}
	started := make(chan struct{})
	b.setProvider(&fakeProvider{send: func(ctx context.Context, o model.Outbox) error { close(started); <-ctx.Done(); return ctx.Err() }})
	b.connection("client_ready", true, true, "")
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan struct{})
	go func() { b.sendLoop(ctx); close(done) }()
	select {
	case <-started:
	case <-time.After(time.Second):
		t.Fatal("send did not start")
	}
	cancel()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("send worker did not join")
	}
	got, err := b.Store.Outbox(o.ID)
	if err != nil || got.State != "ambiguous" {
		t.Fatalf("%+v %v", got, err)
	}
	if err := b.Store.RecoverSending(); err != nil {
		t.Fatal(err)
	}
	if attempted, err := b.sendOne(context.Background()); err != nil || attempted {
		t.Fatalf("ambiguous attempt reclaimed: %v %v", attempted, err)
	}
}

func TestStorageFailureTakesPriorityOverQueuedProviderFailure(t *testing.T) {
	b := testBridge(t)
	b.fail(errors.New("synthetic connection failure"))
	b.storageFailure(errors.New("synthetic disk failure"))
	if err := b.Run(context.Background(), true, nil, nil); !errors.Is(err, ErrStorage) {
		t.Fatalf("storage failure hidden: %v", err)
	}
	if b.Status().State != "storage_failed" {
		t.Fatal(b.Status())
	}
}

func (f *fakeProvider) CreateConversation(ctx context.Context, recipients []string, groupName string) (provider.Snapshot, error) {
	if f.create != nil {
		return f.create(ctx, recipients, groupName)
	}
	return provider.Snapshot{}, provider.ErrUnavailable
}
func (f *fakeProvider) Contacts(ctx context.Context) ([]model.Contact, error) {
	if f.contacts != nil {
		return f.contacts(ctx)
	}
	return nil, provider.ErrUnavailable
}
func (f *fakeProvider) React(ctx context.Context, target provider.SendTarget, id, emoji string, remove bool) error {
	if f.react != nil {
		return f.react(ctx, target, id, emoji, remove)
	}
	return provider.ErrUnavailable
}
func (f *fakeProvider) Typing(context.Context, provider.SendTarget) error { return nil }
func (f *fakeProvider) Upload(ctx context.Context, data []byte, name, mime string) ([]byte, error) {
	if f.upload != nil {
		return f.upload(ctx, data, name, mime)
	}
	return nil, provider.ErrUnavailable
}
func (f *fakeProvider) MessagePage(ctx context.Context, id string, cursor []byte) ([]provider.Snapshot, []byte, error) {
	if f.messagePage != nil {
		return f.messagePage(ctx, id, cursor)
	}
	return nil, nil, provider.ErrUnavailable
}
func (f *fakeProvider) ConversationPage(ctx context.Context, folder string, cursor []byte) ([]provider.Snapshot, []byte, error) {
	if f.conversationPage != nil {
		return f.conversationPage(ctx, folder, cursor)
	}
	return nil, nil, provider.ErrUnavailable
}

func TestHistoryBootstrapsPhoneWithoutClientReady(t *testing.T) {
	for _, outcome := range []string{"success", "unavailable", "newer-disconnect", "message-timeout"} {
		t.Run(outcome, func(t *testing.T) {
			b := testBridge(t)
			b.setStatus("connecting", "")
			b.provider = &fakeProvider{conversations: func(context.Context) ([]provider.Snapshot, error) {
				if outcome == "unavailable" {
					return nil, provider.ErrUnavailable
				}
				if outcome == "newer-disconnect" {
					if err := b.Handle(&events.ListenTemporaryError{}); err != nil {
						return nil, err
					}
				}
				if outcome == "message-timeout" {
					return []provider.Snapshot{snapshot(t, "conversation", "c1", model.Conversation{Schema: 1, ID: "c1"})}, nil
				}
				return nil, nil
			}, messages: func(context.Context, string) ([]provider.Snapshot, error) {
				return nil, provider.ErrUnavailable
			}}
			if err := b.Handle(&events.ListenRecovered{}); err != nil {
				t.Fatal(err)
			}
			ctx, cancel := context.WithCancel(context.Background())
			done := make(chan struct{})
			go func() { defer close(done); b.syncLoop(ctx) }()
			defer func() { cancel(); <-done }()
			deadline := time.Now().Add(2 * time.Second)
			for {
				status := b.Status()
				if status.SyncState == "failed" || status.SyncState == "recent_window_complete" {
					if outcome == "success" {
						if status.State != "connected" || !status.Phone || status.LastSync == nil {
							t.Fatalf("history did not establish liveness: %+v", status)
						}
					} else if outcome == "message-timeout" {
						if status.SyncState != "failed" || status.State != "connected" || !status.Phone {
							t.Fatalf("an answered conversation list did not establish liveness: %+v", status)
						}
					} else if status.State == "connected" || status.Phone {
						t.Fatalf("history invented liveness: %+v", status)
					}
					break
				}
				if time.Now().After(deadline) {
					t.Fatalf("history never ran without ClientReady: %+v", status)
				}
				time.Sleep(time.Millisecond)
			}
		})
	}
}

func TestPhoneNotRespondingProbesWithoutWaitingForPeriodicSync(t *testing.T) {
	b := testBridge(t)
	var calls atomic.Int32
	b.provider = &fakeProvider{conversations: func(context.Context) ([]provider.Snapshot, error) {
		// The first sync overlaps the alert, so it cannot vouch for the phone.
		if calls.Add(1) == 1 {
			if err := b.Handle(&events.PhoneNotResponding{}); err != nil {
				return nil, err
			}
		}
		return nil, nil
	}}
	if err := b.Handle(&events.ClientReady{}); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); b.syncLoop(ctx) }()
	defer func() { cancel(); <-done }()
	deadline := time.Now().Add(2 * time.Second)
	for {
		status := b.Status()
		if calls.Load() >= 2 && status.State == "connected" && status.Phone {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("calls=%d status=%+v", calls.Load(), status)
		}
		time.Sleep(time.Millisecond)
	}
}

func TestDegradedStatusNamesTheCause(t *testing.T) {
	b := testBridge(t)
	check := func(state, reason string) Status {
		t.Helper()
		status := b.Status()
		if status.State != state || status.Reason != reason || (reason != "") != (status.Detail != "") {
			t.Fatalf("want %s/%s, got %+v", state, reason, status)
		}
		return status
	}
	b.Handle(&events.ClientReady{})
	connectedSince := check("connected", "").StateSince
	b.Handle(&events.PhoneNotResponding{})
	degradedSince := check("degraded", "phone_not_responding").StateSince
	if !degradedSince.After(connectedSince) {
		t.Fatalf("state_since did not advance: %v then %v", connectedSince, degradedSince)
	}
	b.Handle(&events.ListenTemporaryError{})
	if check("degraded", "transport_interrupted").StateSince != degradedSince {
		t.Fatal("state_since moved without a state change")
	}
	// The transport is back but nothing has vouched for the phone.
	b.Handle(&events.ListenRecovered{})
	check("degraded", "phone_not_responding")
	b.Handle(&events.PhoneRespondingAgain{})
	check("connected", "")
	var got []string
	for _, event := range b.Status().ConnectionEvents {
		got = append(got, event.Event)
	}
	want := []string{"client_ready", "phone_not_responding", "listen_temporary_error", "listen_recovered", "phone_responding_again"}
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("events %v", got)
	}
	for range maxConnectionEvents + 5 {
		b.Handle(&events.PingFailed{})
	}
	if events := b.Status().ConnectionEvents; len(events) != maxConnectionEvents || events[0].Event != "phone_ping_failed" {
		t.Fatalf("history not bounded: %d", len(events))
	}
}

// A read receipt waits on the phone for up to 30 seconds; a send submitted
// meanwhile must not wait with it.
func TestQueueDoesNotWaitForMarkRead(t *testing.T) {
	b := testBridge(t)
	b.persist(snapshot(t, "conversation", "c1", model.Conversation{Schema: 1, ID: "c1"}))
	b.persist(snapshot(t, "message", "m1", model.Message{Schema: 1, ID: "m1", ConversationID: "c1", Time: time.Now().UTC(), Direction: "incoming", Text: "x", Status: "incoming_complete"}))
	entered, release := make(chan struct{}), make(chan struct{})
	b.provider = &fakeProvider{markRead: func(ctx context.Context, _, _ string) error {
		close(entered)
		select {
		case <-release:
		case <-ctx.Done():
		}
		return nil
	}}
	b.Handle(&events.ClientReady{})
	read := make(chan error, 1)
	go func() { read <- b.MarkRead(context.Background(), "c1", "m1") }()
	<-entered
	queued := make(chan error, 1)
	go func() {
		_, _, err := b.Queue("idempotency-key-01", model.SendRequest{ConversationID: "c1", Text: "hi"})
		queued <- err
	}()
	select {
	case err := <-queued:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("queueing a send waited for the read receipt")
	}
	close(release)
	if err := <-read; err != nil {
		t.Fatal(err)
	}
}

func TestReconcileContinuesPastOneUnansweredFetch(t *testing.T) {
	b := testBridge(t)
	b.provider = &fakeProvider{conversations: func(context.Context) ([]provider.Snapshot, error) {
		return []provider.Snapshot{
			snapshot(t, "conversation", "c1", model.Conversation{Schema: 1, ID: "c1"}),
			snapshot(t, "conversation", "c2", model.Conversation{Schema: 1, ID: "c2"}),
		}, nil
	}, messages: func(_ context.Context, id string) ([]provider.Snapshot, error) {
		if id == "c1" {
			return nil, provider.ErrUnavailable
		}
		return []provider.Snapshot{snapshot(t, "message", "m2", model.Message{Schema: 1, ID: "m2", ConversationID: "c2", Time: time.Now()})}, nil
	}}
	seen := map[string]reconciled{}
	if err := b.reconcile(context.Background(), seen, nil); !errors.Is(err, provider.ErrUnavailable) {
		t.Fatalf("reconcile: %v", err)
	}
	if _, err := b.Store.Record("message", "m2"); err != nil {
		t.Fatalf("later conversation not synced: %v", err)
	}
	if _, ok := seen["c1"]; ok {
		t.Fatal("failed conversation marked reconciled")
	}
}
