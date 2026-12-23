package api

import (
	"archive/zip"
	"bytes"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"github.com/skip2/go-qrcode"
	"io"
	"io/fs"
	"net/http"
	"strings"

	"github.com/colonelpanic8/google-messages-multidevice-bridge/internal/bridge"
)

//go:embed pairinghelper
var pairingHelper embed.FS

func registerPairing(mux *http.ServeMux, b *bridge.Bridge) {
	mux.HandleFunc("PUT /v1/pairing/recovery", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Enabled     bool   `json:"enabled"`
			PhoneNumber string `json:"phone_number"`
			Resume      bool   `json:"resume"`
		}
		if !decode(w, r, &req) {
			return
		}
		if err := b.ConfigurePairingRecovery(req.Enabled, req.PhoneNumber, req.Resume); err != nil {
			apiError(w, err)
			return
		}
		writeJSON(w, b.PairingStatus())
	})
	mux.HandleFunc("POST /v1/pairing/phone", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Phone    string `json:"phone_number"`
			NewPhone bool   `json:"new_phone"`
		}
		if !decode(w, r, &req) {
			return
		}
		if req.Phone == "" {
			apiError(w, bridge.ErrInvalid)
			return
		}
		state, err := b.BeginWhatsAppPairing(req.Phone, req.NewPhone)
		if err != nil {
			apiError(w, err)
			return
		}
		w.WriteHeader(http.StatusAccepted)
		writeJSON(w, state)
	})
	mux.HandleFunc("GET /v1/pairing/qr", func(w http.ResponseWriter, r *http.Request) {
		state := b.PairingStatus()
		if state.State != "scan_qr" || state.QR == "" {
			http.Error(w, "no active QR", 404)
			return
		}
		png, err := qrcode.Encode(state.QR, qrcode.Medium, 320)
		if err != nil {
			apiError(w, err)
			return
		}
		w.Header().Set("Content-Type", "image/png")
		_, _ = w.Write(png)
	})

	mux.HandleFunc("GET /v1/pairing", func(w http.ResponseWriter, r *http.Request) { writeJSON(w, b.PairingStatus()) })
	mux.HandleFunc("POST /v1/pairing/start", func(w http.ResponseWriter, r *http.Request) {
		newPhone, ok := pairingOptions(w, r)
		if !ok {
			return
		}
		state, err := b.BeginPairing(newPhone)
		if err != nil {
			apiError(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusAccepted)
		writeJSON(w, state)
	})
	mux.HandleFunc("POST /v1/pairing/repair", func(w http.ResponseWriter, r *http.Request) {
		newPhone, ok := pairingOptions(w, r)
		if !ok {
			return
		}
		state, err := b.BeginRepairing(newPhone)
		if err != nil {
			apiError(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusAccepted)
		writeJSON(w, state)
	})
	mux.HandleFunc("POST /v1/pairing/adopt", func(w http.ResponseWriter, r *http.Request) {
		adopted, err := b.AdoptStoredRecords()
		if err != nil {
			apiError(w, err)
			return
		}
		writeJSON(w, map[string]any{"adopted": adopted, "pairing": b.PairingStatus()})
	})
	mux.HandleFunc("POST /v1/pairing/cancel", func(w http.ResponseWriter, r *http.Request) {
		state, err := b.CancelPairingAndWait(r.Context())
		if err != nil {
			apiError(w, err)
			return
		}
		writeJSON(w, state)
	})
}

// pairingOptions reads the optional start body. An empty body means the same
// phone is being paired again.
func pairingOptions(w http.ResponseWriter, r *http.Request) (bool, bool) {
	var req struct {
		NewPhone bool `json:"new_phone"`
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 4<<10))
	if err != nil {
		http.Error(w, "invalid pairing options", 400)
		return false, false
	}
	if len(bytes.TrimSpace(body)) == 0 {
		return false, true
	}
	if err := json.Unmarshal(body, &req); err != nil {
		http.Error(w, "invalid pairing options", 400)
		return false, false
	}
	return req.NewPhone, true
}

func pairingCredentials(w http.ResponseWriter, r *http.Request, b *bridge.Bridge) {
	if r.Method != "POST" {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	// This endpoint accepts only a short-lived, one-use pairing ticket. A normal
	// browser page cannot authenticate here with cookies or the bridge bearer.
	r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
	var req struct {
		Ticket      string            `json:"ticket"`
		Cookies     map[string]string `json:"cookies"`
		EnrollAgent bool              `json:"enroll_agent,omitempty"`
		// BotGuardToken is the JSON string produced by libgm.BotGuardExtractJS in
		// the signed-in browser, used only if Google asks for attestation.
		BotGuardToken string `json:"botguard_token,omitempty"`
	}
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if r.Header.Get("Content-Type") != "application/json" || decoder.Decode(&req) != nil || decoder.Decode(new(any)) != io.EOF {
		http.Error(w, "invalid pairing handoff", 400)
		return
	}
	err := b.SubmitPairingCredentials(req.Ticket, req.Cookies, req.BotGuardToken)
	if errors.Is(err, bridge.ErrPairingTicket) {
		http.Error(w, "invalid or expired pairing ticket", http.StatusForbidden)
		return
	}
	if err != nil {
		http.Error(w, "Google sign-in cookies are incomplete", http.StatusBadRequest)
		return
	}
	if req.EnrollAgent {
		raw := make([]byte, 32)
		if _, err := rand.Read(raw); err != nil {
			http.Error(w, "could not enroll background recovery", http.StatusInternalServerError)
			return
		}
		token := base64.RawURLEncoding.EncodeToString(raw)
		digest := sha256.Sum256([]byte(token))
		if err := b.Store.SavePairingAgentDigest(digest[:]); err != nil {
			http.Error(w, "could not enroll background recovery", http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusAccepted)
		writeJSON(w, map[string]any{"agent_token": token, "poll_interval_seconds": 60})
		return
	}
	w.WriteHeader(http.StatusAccepted)
}

func pairingAgentPending(w http.ResponseWriter, r *http.Request, b *bridge.Bridge) {
	if r.Method != "GET" {
		w.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	token, ok := strings.CutPrefix(r.Header.Get("Authorization"), "Pairing-Agent ")
	got := sha256.Sum256([]byte(token))
	want, err := b.Store.PairingAgentDigest()
	if err != nil || !ok || len(want) != sha256.Size || subtle.ConstantTimeCompare(got[:], want) != 1 {
		w.Header().Set("WWW-Authenticate", "Pairing-Agent")
		http.Error(w, "unauthorized", http.StatusUnauthorized)
		return
	}
	state := b.PairingStatus()
	if state.State != "waiting_for_login" || state.Ticket == "" {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	writeJSON(w, map[string]any{"ticket": state.Ticket, "expires": state.Expires})
}
func servePairingHelper(w http.ResponseWriter, r *http.Request) bool {
	if r.URL.Path != "/pairing-helper.zip" || (r.Method != "GET" && r.Method != "HEAD") {
		return false
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", `attachment; filename="google-messages-pairing-helper.zip"`)
	if r.Method == "HEAD" {
		return true
	}
	archive := zip.NewWriter(w)
	_ = fs.WalkDir(pairingHelper, "pairinghelper", func(path string, entry fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if entry.IsDir() || strings.Contains(path, ".test.") {
			return nil
		}
		data, err := pairingHelper.ReadFile(path)
		if err != nil {
			return err
		}
		file, err := archive.Create(strings.TrimPrefix(path, "pairinghelper/"))
		if err != nil {
			return err
		}
		_, err = file.Write(data)
		return err
	})
	_ = archive.Close()
	return true
}
