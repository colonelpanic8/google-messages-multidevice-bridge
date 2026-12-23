package bridge

import (
	"context"
	"errors"
	"strings"
	"testing"

	"go.mau.fi/mautrix-gmessages/pkg/libgm"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/events"
)

type fakeGaia struct {
	results []error
	tokens  []*libgm.BotGuardToken
}

func (f *fakeGaia) start(_, _ context.Context, token *libgm.BotGuardToken) (string, *libgm.PairingSession, error) {
	f.tokens = append(f.tokens, token)
	err := f.results[0]
	f.results = f.results[1:]
	if err != nil {
		return "", nil, err
	}
	return "🦊", &libgm.PairingSession{}, nil
}

func syntheticOffer(t *testing.T) *botGuardOffer {
	t.Helper()
	token, err := libgm.ParseBotGuardToken(`{"token":"snapshot","salt":"SALT","user_agent":"Synthetic/1.0"}`)
	if err != nil {
		t.Fatal(err)
	}
	return &botGuardOffer{token: token}
}

func TestStartGaiaPairingRetriesOnceWithTokenOnlyForAttestation(t *testing.T) {
	attest := events.ErrAttestationRequired
	other := errors.New("synthetic failure")
	for _, test := range []struct {
		name     string
		results  []error
		offer    func(*testing.T) *botGuardOffer
		calls    int
		wantErr  error
		wantText string
	}{
		{name: "success needs no token", results: []error{nil}, offer: syntheticOffer, calls: 1},
		{name: "other errors are not retried", results: []error{other}, offer: syntheticOffer, calls: 1, wantErr: other},
		{name: "attestation without token", results: []error{attest}, offer: func(*testing.T) *botGuardOffer { return nil }, calls: 1, wantErr: attest, wantText: "download the helper again"},
		{name: "attestation with helper failure", results: []error{attest}, offer: func(*testing.T) *botGuardOffer { return &botGuardOffer{reason: "timed out"} }, calls: 1, wantErr: attest, wantText: "timed out"},
		{name: "attestation then success", results: []error{attest, nil}, offer: syntheticOffer, calls: 2},
		{name: "attestation twice", results: []error{attest, attest}, offer: syntheticOffer, calls: 2, wantErr: attest, wantText: "did not accept"},
	} {
		t.Run(test.name, func(t *testing.T) {
			fake := &fakeGaia{results: test.results}
			code, _, err := startGaiaPairing(context.Background(), context.Background(), fake.start, test.offer(t))
			if len(fake.tokens) != test.calls {
				t.Fatalf("calls = %d, want %d", len(fake.tokens), test.calls)
			}
			if fake.tokens[0] != nil {
				t.Fatal("first attempt carried a token")
			}
			if test.calls == 2 && (fake.tokens[1] == nil || fake.tokens[1].Token.IsRetry != 1) {
				t.Fatalf("retry token = %+v", fake.tokens[1])
			}
			if test.wantErr == nil {
				if err != nil || code == "" {
					t.Fatalf("code=%q err=%v", code, err)
				}
				return
			}
			if !errors.Is(err, test.wantErr) || !strings.Contains(err.Error(), test.wantText) {
				t.Fatalf("err = %v", err)
			}
		})
	}
}

func TestBotGuardOfferTravelsWithCookiesAndIsCleared(t *testing.T) {
	b := testBridge(t)
	state, err := b.BeginPairing(false)
	if err != nil {
		t.Fatal(err)
	}
	if err := b.SubmitPairingCredentials(state.Ticket, syntheticCookies(), strings.Repeat("x", maxBotGuardToken+1)); !errors.Is(err, ErrInvalid) {
		t.Fatalf("oversized token: %v", err)
	}
	if err := b.SubmitPairingCredentials(state.Ticket, syntheticCookies(), `{"error":"timed out\nnow"}`); err != nil {
		t.Fatal(err)
	}
	b.mu.Lock()
	offer := b.pairBotGuard
	b.mu.Unlock()
	if offer == nil || offer.token != nil || offer.reason != "timed outnow" {
		t.Fatalf("offer = %+v", offer)
	}
	b.CancelPairing()
	b.mu.Lock()
	cleared := b.pairBotGuard == nil && b.pairCookies == nil
	b.mu.Unlock()
	if !cleared {
		t.Fatal("cancel kept pairing credentials")
	}

	state, err = b.BeginPairing(false)
	if err != nil {
		t.Fatal(err)
	}
	if err := b.SubmitPairingCredentials(state.Ticket, syntheticCookies(), `{"token":"snapshot","salt":"SALT"}`); err != nil {
		t.Fatal(err)
	}
	b.mu.Lock()
	offer = b.pairBotGuard
	b.mu.Unlock()
	if offer == nil || offer.token.GetToken().GetSnapshot() != "snapshot" {
		t.Fatalf("offer = %+v", offer)
	}
	data, err := b.Store.Session()
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "snapshot") {
		t.Fatal("token persisted")
	}
	b.CancelPairing()
}
