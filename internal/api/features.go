package api

import (
	"bytes"
	"errors"
	"github.com/colonelpanic8/google-messages-multidevice-bridge/internal/bridge"
	"github.com/colonelpanic8/google-messages-multidevice-bridge/internal/model"
	"github.com/colonelpanic8/google-messages-multidevice-bridge/internal/provider"
	"net/http"
	"strings"
	"time"
)

const uploadTimeout = 10 * time.Minute

func registerFeatures(mux *http.ServeMux, b *bridge.Bridge) {
	mux.HandleFunc("POST /v1/connection/restart", func(w http.ResponseWriter, r *http.Request) { b.RequestReconnect(); w.WriteHeader(http.StatusAccepted) })
	queue := func(w http.ResponseWriter, r *http.Request, req model.SendRequest) {
		out, created, err := b.Queue(r.Header.Get("Idempotency-Key"), req)
		if err != nil {
			apiError(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		if created {
			w.WriteHeader(http.StatusAccepted)
		}
		writeJSON(w, out)
	}
	mux.HandleFunc("GET /v1/contacts", func(w http.ResponseWriter, r *http.Request) {
		q, limit, ok := searchOptions(w, r)
		if !ok {
			return
		}
		book, err := b.Contacts(r.Context(), r.URL.Query().Get("refresh") == "1")
		if err != nil {
			apiError(w, err)
			return
		}
		filtered := make([]model.Contact, 0, len(book.Contacts))
		for _, c := range book.Contacts {
			if searchMatch(q, []string{c.Name}, []string{c.Address, c.Formatted}) {
				filtered = append(filtered, c)
			}
		}
		if limit > 0 && len(filtered) > limit {
			filtered = filtered[:limit]
		}
		book.Contacts = filtered
		writeLargeJSON(w, r, book)
	})
	mux.HandleFunc("POST /v1/conversations", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Recipients []string `json:"recipients"`
			Name       string   `json:"name"`
		}
		if !decode(w, r, &req) {
			return
		}
		queue(w, r, model.SendRequest{Kind: "conversation", Recipients: req.Recipients, GroupName: req.Name})
	})
	// Google Messages has no way to change who is in an existing conversation,
	// so adding people addresses a conversation to everyone instead: the phone
	// hands back the existing thread when the set already matches, and forms a
	// group when it does not.
	mux.HandleFunc("POST /v1/conversations/{id}/participants", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Recipients []string `json:"recipients"`
			Name       string   `json:"name"`
		}
		if !decode(w, r, &req) {
			return
		}
		existing, err := b.ConversationRecipients(r.PathValue("id"))
		if err != nil {
			apiError(w, err)
			return
		}
		// Naming someone already in the conversation is not an error; it just
		// does not add anyone.
		seen := make(map[string]bool, len(existing))
		for _, recipient := range existing {
			seen[recipient] = true
		}
		for _, recipient := range req.Recipients {
			if !seen[recipient] {
				seen[recipient] = true
				existing = append(existing, recipient)
			}
		}
		queue(w, r, model.SendRequest{Kind: "conversation", Recipients: existing, GroupName: req.Name})
	})
	mux.HandleFunc("POST /v1/conversations/{id}/reactions", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			MessageID string `json:"message_id"`
			Emoji     string `json:"emoji"`
			Remove    bool   `json:"remove"`
		}
		if !decode(w, r, &req) {
			return
		}
		queue(w, r, model.SendRequest{Kind: "reaction", ConversationID: r.PathValue("id"), MessageID: req.MessageID, Emoji: req.Emoji, Remove: req.Remove})
	})
	mux.HandleFunc("POST /v1/conversations/{id}/typing", func(w http.ResponseWriter, r *http.Request) {
		if err := b.Typing(r.Context(), r.PathValue("id")); err != nil {
			apiError(w, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("POST /v1/attachments/{id}/request", func(w http.ResponseWriter, r *http.Request) {
		id := r.PathValue("id")
		if len(id) != 64 || strings.ContainsAny(id, "/\\.") {
			apiError(w, bridge.ErrInvalid)
			return
		}
		if err := b.RequestAttachment(r.Context(), id); err != nil {
			apiError(w, err)
			return
		}
		w.WriteHeader(http.StatusAccepted)
	})
	mux.HandleFunc("POST /v1/uploads", func(w http.ResponseWriter, r *http.Request) {
		// The server's read timeout is sized for JSON bodies, not for 20 MiB
		// over a slow uplink.
		_ = http.NewResponseController(w).SetReadDeadline(time.Now().Add(uploadTimeout))
		r.Body = http.MaxBytesReader(w, r.Body, provider.MaxAttachmentBytes)
		// Sized up front, so a large upload is not copied as its buffer grows.
		var body bytes.Buffer
		body.Grow(int(min(max(r.ContentLength, 0), provider.MaxAttachmentBytes)) + bytes.MinRead)
		_, err := body.ReadFrom(r.Body)
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			apiError(w, provider.ErrTooLarge)
			return
		}
		if err != nil {
			http.Error(w, "upload interrupted", http.StatusBadRequest)
			return
		}
		out, err := b.SaveUpload(r.URL.Query().Get("name"), r.Header.Get("Content-Type"), body.Bytes())
		if err != nil {
			apiError(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		writeJSON(w, out)
	})
	mux.HandleFunc("POST /v1/history", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			ConversationID string `json:"conversation_id"`
			Folder         string `json:"folder"`
			Restart        bool   `json:"restart"`
		}
		if !decode(w, r, &req) {
			return
		}
		job, err := b.QueueHistory(req.ConversationID, req.Folder, req.Restart)
		if err != nil {
			apiError(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusAccepted)
		writeJSON(w, job)
	})
	mux.HandleFunc("GET /v1/history", func(w http.ResponseWriter, r *http.Request) {
		jobs, cursor, err := b.Store.Snapshot("history")
		if err != nil {
			apiError(w, err)
			return
		}
		writeLargeJSON(w, r, map[string]any{"jobs": jobs, "cursor": cursor})
	})
	mux.HandleFunc("POST /v1/history/{id}/pause", func(w http.ResponseWriter, r *http.Request) {
		job, err := b.Store.PauseHistory(r.PathValue("id"))
		if err != nil {
			apiError(w, err)
			return
		}
		b.Hub.Notify()
		writeJSON(w, job)
	})
}
