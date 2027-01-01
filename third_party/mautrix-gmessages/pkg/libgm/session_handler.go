package libgm

import (
	"context"
	"encoding/base64"
	"errors"
	"fmt"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/rs/zerolog"
	"golang.org/x/exp/slices"
	"google.golang.org/protobuf/proto"

	"go.mau.fi/mautrix-gmessages/pkg/libgm/gmproto"
	"go.mau.fi/mautrix-gmessages/pkg/libgm/util"
)

// ErrPhoneNotResponding is returned when the phone doesn't respond to a request within responseHardTimeout.
// The request was already accepted by the server, so the phone may still process it if it comes back online.
var ErrPhoneNotResponding = errors.New("phone did not respond to request")

// ErrConnectionClosed is returned for requests that were still waiting for a response when the client was disconnected.
var ErrConnectionClosed = errors.New("client disconnected before response was received")

// pingShortCircuitTimeout is how long to wait for a response before poking the ditto pinger
// (which will send a PhoneNotResponding event if its ping doesn't get a response quickly either).
const pingShortCircuitTimeout = 5 * time.Second

// responseHardTimeout is how long to wait for the phone to respond to a request before giving up.
const responseHardTimeout = 60 * time.Second

// maxQueuedAcks caps how many message acks are kept queued for retry when ack requests fail,
// so the queue can't grow unboundedly if the server is unreachable for a long time.
const maxQueuedAcks = 1024
const ackRequestTimeout = 15 * time.Second

// maxAbandonedRequests bounds how many abandoned requests are remembered so a
// late answer can be attributed and timed.
const maxAbandonedRequests = 256

type sentRequest struct {
	action gmproto.ActionType
	sent   time.Time
}

type SessionHandler struct {
	client *Client

	responseWaiters     map[string]chan<- *IncomingRPCMessage
	responseWaitersLock sync.Mutex

	// gaiaPairingWaiters maps an in-flight Gaia pairing action to its request ID.
	// Guarded by responseWaitersLock.
	gaiaPairingWaiters map[gmproto.ActionType]string

	// sent describes each request in responseWaiters. abandoned keeps that
	// description after the waiter gives up. Both are guarded by
	// responseWaitersLock.
	sent           map[string]sentRequest
	abandoned      map[string]sentRequest
	abandonedOrder []string

	ackMapLock sync.Mutex
	ackMap     []string
	ackRunLock sync.Mutex
	ackRunning bool
	ackDone    chan struct{}

	sessionIDLock sync.RWMutex
	sessionID     string
}

func (s *SessionHandler) ResetSessionID() {
	s.sessionIDLock.Lock()
	s.sessionID = uuid.NewString()
	s.sessionIDLock.Unlock()
}

func (s *SessionHandler) SessionID() string {
	s.sessionIDLock.RLock()
	defer s.sessionIDLock.RUnlock()
	return s.sessionID
}

func (s *SessionHandler) sendMessageNoResponse(ctx context.Context, params SendMessageParams) error {
	requestID, payload, err := s.buildMessage(params)
	if err != nil {
		return err
	}

	url := util.SendMessageURL
	if s.client.AuthData.HasCookies() {
		url = util.SendMessageURLGoogle
	}
	s.client.Logger.Debug().
		Stringer("message_action", params.Action).
		Str("message_id", requestID).
		Msg("Sending request to phone (not expecting response)")
	_, err = typedHTTPResponse[*gmproto.OutgoingRPCResponse](
		s.client.makeProtobufHTTPRequestContext(ctx, url, payload, ContentTypePBLite, false, params.NoRetry),
	)
	return err
}

func (s *SessionHandler) sendAsyncMessage(ctx context.Context, params SendMessageParams) (<-chan *IncomingRPCMessage, error) {
	ch, _, err := s.sendAsyncMessageWithID(ctx, params)
	return ch, err
}

func (s *SessionHandler) sendAsyncMessageWithID(ctx context.Context, params SendMessageParams) (chan *IncomingRPCMessage, string, error) {
	requestID, payload, err := s.buildMessage(params)
	if err != nil {
		return nil, "", err
	}

	ch := s.waitResponse(requestID)
	s.responseWaitersLock.Lock()
	if s.sent == nil {
		s.sent = make(map[string]sentRequest)
	}
	s.sent[requestID] = sentRequest{action: params.Action, sent: time.Now()}
	if isGaiaPairingAction(params.Action) {
		if s.gaiaPairingWaiters == nil {
			s.gaiaPairingWaiters = make(map[gmproto.ActionType]string)
		}
		s.gaiaPairingWaiters[params.Action] = requestID
	}
	s.responseWaitersLock.Unlock()
	url := util.SendMessageURL
	if s.client.AuthData.HasCookies() {
		url = util.SendMessageURLGoogle
	}
	s.client.Logger.Debug().
		Stringer("message_action", params.Action).
		Str("message_id", requestID).
		Msg("Sending request to phone")
	_, err = typedHTTPResponse[*gmproto.OutgoingRPCResponse](
		s.client.makeProtobufHTTPRequestContext(ctx, url, payload, ContentTypePBLite, false, params.NoRetry),
	)
	if err != nil {
		s.cancelResponse(requestID, ch)
		return nil, "", err
	}
	return ch, requestID, nil
}

func typedResponse[T proto.Message](resp *IncomingRPCMessage, err error) (casted T, retErr error) {
	if err != nil {
		retErr = err
		return
	}
	var ok bool
	casted, ok = resp.DecryptedMessage.(T)
	if !ok {
		retErr = fmt.Errorf("unexpected response type %T for %s, expected %T", resp.DecryptedMessage, resp.ResponseID, casted)
	}
	return
}

func (s *SessionHandler) waitResponse(requestID string) chan *IncomingRPCMessage {
	ch := make(chan *IncomingRPCMessage, 1)
	s.responseWaitersLock.Lock()
	s.responseWaiters[requestID] = ch
	s.responseWaitersLock.Unlock()
	return ch
}

// isGaiaPairingAction reports whether the action is part of the Gaia pairing
// handshake. Google does not echo the request ID back in the session ID of
// these responses, so they are correlated by action instead.
func isGaiaPairingAction(action gmproto.ActionType) bool {
	switch action {
	case gmproto.ActionType_CREATE_GAIA_PAIRING_CLIENT_INIT,
		gmproto.ActionType_CREATE_GAIA_PAIRING_CLIENT_FINISHED:
		return true
	default:
		return false
	}
}

// forgetGaiaPairingWaiter drops any pairing correlation pointing at requestID.
// The caller must hold responseWaitersLock.
func (s *SessionHandler) forgetGaiaPairingWaiter(requestID string) {
	for action, pendingID := range s.gaiaPairingWaiters {
		if pendingID == requestID {
			delete(s.gaiaPairingWaiters, action)
		}
	}
}

func (s *SessionHandler) cancelResponse(requestID string, ch chan *IncomingRPCMessage) {
	s.responseWaitersLock.Lock()
	defer s.responseWaitersLock.Unlock()
	s.forgetGaiaPairingWaiter(requestID)
	// Only close the channel if the response hasn't been claimed yet: receiveResponse
	// removes the waiter from the map (under the lock) before sending to the channel,
	// so closing an already-claimed channel here could panic that send.
	if _, ok := s.responseWaiters[requestID]; ok {
		delete(s.responseWaiters, requestID)
		s.abandon(requestID)
		close(ch)
	}
}

// abandon keeps requestID's description so a late answer can be timed. The
// caller must hold responseWaitersLock.
func (s *SessionHandler) abandon(requestID string) {
	req, ok := s.sent[requestID]
	if !ok {
		return
	}
	delete(s.sent, requestID)
	if s.abandoned == nil {
		s.abandoned = make(map[string]sentRequest)
	}
	if len(s.abandonedOrder) >= maxAbandonedRequests {
		delete(s.abandoned, s.abandonedOrder[0])
		s.abandonedOrder = s.abandonedOrder[1:]
	}
	s.abandoned[requestID] = req
	s.abandonedOrder = append(s.abandonedOrder, requestID)
}

// lateResponse reports the abandoned request msg answers, at most once.
func (s *SessionHandler) lateResponse(msg *IncomingRPCMessage) (sentRequest, bool) {
	if msg.Message == nil {
		return sentRequest{}, false
	}
	s.responseWaitersLock.Lock()
	defer s.responseWaitersLock.Unlock()
	req, ok := s.abandoned[msg.Message.SessionID]
	delete(s.abandoned, msg.Message.SessionID)
	return req, ok
}

func (s *SessionHandler) cancelAllResponseWaiters() {
	s.responseWaitersLock.Lock()
	defer s.responseWaitersLock.Unlock()
	for requestID, ch := range s.responseWaiters {
		delete(s.responseWaiters, requestID)
		s.abandon(requestID)
		close(ch)
	}
	clear(s.gaiaPairingWaiters)
}

func (s *SessionHandler) receiveResponse(msg *IncomingRPCMessage) bool {
	if msg.Message == nil {
		return false
	}
	if s.client.AuthData.HasCookies() {
		switch msg.Message.Action {
		case gmproto.ActionType_CREATE_GAIA_PAIRING_CLIENT_INIT, gmproto.ActionType_CREATE_GAIA_PAIRING_CLIENT_FINISHED:
		default:
			// Very hacky way to ignore weird messages that come before real responses
			// TODO figure out how to properly handle these
			if msg.Message.UnencryptedData != nil && msg.Message.EncryptedData == nil {
				return false
			}
		}
	}
	requestID := msg.Message.SessionID
	s.responseWaitersLock.Lock()
	ch, ok := s.responseWaiters[requestID]
	if !ok && !msg.IsOld && isGaiaPairingAction(msg.Message.Action) {
		// Gaia pairing responses carry a server-generated session ID rather than
		// the request ID, so the only usable correlation is the pairing action.
		// Restrict this fallback to live responses so replayed backlog messages
		// from earlier pairing attempts cannot hijack an active pairing waiter.
		if pendingID, found := s.gaiaPairingWaiters[msg.Message.Action]; found {
			if ch, ok = s.responseWaiters[pendingID]; ok {
				requestID = pendingID
			}
		}
	}
	if !ok {
		s.responseWaitersLock.Unlock()
		return false
	}
	delete(s.responseWaiters, requestID)
	delete(s.sent, requestID)
	s.forgetGaiaPairingWaiter(requestID)
	s.responseWaitersLock.Unlock()
	// Ditto activity is handled by the pinger directly
	if msg.Message.Action != gmproto.ActionType_NOTIFY_DITTO_ACTIVITY {
		s.client.onPhoneActivity("request response")
	}
	evt := s.client.Logger.Debug().
		Str("request_message_id", requestID).
		Str("response_message_id", msg.ResponseID)
	if msg.Message != nil {
		evt.Stringer("message_action", msg.Message.Action)
	}
	if s.client.Logger.GetLevel() == zerolog.TraceLevel {
		if msg.DecryptedData != nil {
			evt.Str("data", base64.StdEncoding.EncodeToString(msg.DecryptedData))
		}
		if msg.DecryptedMessage != nil {
			evt.Str("proto_name", string(msg.DecryptedMessage.ProtoReflect().Descriptor().FullName()))
		}
	}
	evt.Msg("Received response")
	ch <- msg
	return true
}

func (s *SessionHandler) sendMessageWithParams(ctx context.Context, params SendMessageParams) (*IncomingRPCMessage, error) {
	ch, requestID, err := s.sendAsyncMessageWithID(ctx, params)
	if err != nil {
		return nil, err
	}

	hardTimer := time.NewTimer(responseHardTimeout)
	defer hardTimer.Stop()

	// Only short-circuit requests made by the user, no need to timeout faster for background reqs
	var shortCircuit <-chan time.Time
	if params.UserInitiated {
		shortCircuitTimer := time.NewTimer(pingShortCircuitTimeout)
		defer shortCircuitTimer.Stop()
		shortCircuit = shortCircuitTimer.C
	}

	for {
		select {
		case resp, ok := <-ch:
			if !ok {
				return nil, ErrConnectionClosed
			}
			return resp, nil
		case <-ctx.Done():
			s.cancelResponse(requestID, ch)
			return nil, ctx.Err()
		case <-shortCircuit:
			// Notify the pinger in order to trigger an event that the phone isn't responding
			select {
			case s.client.pingShortCircuit <- struct{}{}:
			default:
			}
			// A nil channel blocks forever, so this only ever fires once per request.
			shortCircuit = nil
		case <-hardTimer.C:
			s.cancelResponse(requestID, ch)
			return nil, fmt.Errorf("%w in %s", ErrPhoneNotResponding, responseHardTimeout)
		}
	}
}

func (s *SessionHandler) sendMessage(ctx context.Context, actionType gmproto.ActionType, encryptedData proto.Message) (*IncomingRPCMessage, error) {
	return s.sendMessageWithParams(ctx, SendMessageParams{
		Action: actionType,
		Data:   encryptedData,
	})
}

func (s *SessionHandler) sendUserMessage(ctx context.Context, actionType gmproto.ActionType, encryptedData proto.Message) (*IncomingRPCMessage, error) {
	return s.sendMessageWithParams(ctx, SendMessageParams{
		Action:        actionType,
		Data:          encryptedData,
		UserInitiated: true,
		NoRetry:       true,
	})
}

type SendMessageParams struct {
	Action gmproto.ActionType
	Data   proto.Message

	RequestID   string
	OmitTTL     bool
	CustomTTL   int64
	DontEncrypt bool
	MessageType gmproto.MessageType

	UserInitiated bool
	// NoRetry disables libgm's retry loop for relay server errors.
	NoRetry bool
}

func (s *SessionHandler) buildMessage(params SendMessageParams) (string, proto.Message, error) {
	var err error
	sessionID := s.SessionID()
	mobile, _ := s.client.AuthData.devices()
	destRegID := s.client.AuthData.destRegID()

	requestID := params.RequestID
	if requestID == "" {
		requestID = uuid.NewString()
	}

	if params.MessageType == 0 {
		params.MessageType = gmproto.MessageType_BUGLE_MESSAGE
	}

	message := &gmproto.OutgoingRPCMessage{
		Mobile: mobile,
		Data: &gmproto.OutgoingRPCMessage_Data{
			RequestID:  requestID,
			BugleRoute: gmproto.BugleRoute_DataEvent,
			MessageTypeData: &gmproto.OutgoingRPCMessage_Data_Type{
				EmptyArr:    &gmproto.EmptyArr{},
				MessageType: params.MessageType,
			},
		},
		Auth: &gmproto.OutgoingRPCMessage_Auth{
			RequestID:        requestID,
			TachyonAuthToken: s.client.AuthData.TachyonToken(),
			ConfigVersion:    util.ConfigMessage,
		},
		DestRegistrationIDs: []string{},
	}
	if destRegID != uuid.Nil {
		message.DestRegistrationIDs = append(message.DestRegistrationIDs, destRegID.String())
	}
	if params.CustomTTL != 0 {
		message.TTL = params.CustomTTL
	} else if !params.OmitTTL {
		message.TTL = s.client.AuthData.tachyonTTL()
	}
	var encryptedData, unencryptedData []byte
	if params.Data != nil {
		var serializedData []byte
		serializedData, err = proto.Marshal(params.Data)
		if err != nil {
			return "", nil, err
		}
		if params.DontEncrypt {
			unencryptedData = serializedData
		} else {
			encryptedData, err = s.client.AuthData.requestCrypto().Encrypt(serializedData)
			if err != nil {
				return "", nil, err
			}
		}
	}
	message.Data.MessageData, err = proto.Marshal(&gmproto.OutgoingRPCData{
		RequestID:            requestID,
		Action:               params.Action,
		UnencryptedProtoData: unencryptedData,
		EncryptedProtoData:   encryptedData,
		SessionID:            sessionID,
	})
	if err != nil {
		return "", nil, err
	}

	return requestID, message, err
}

func (s *SessionHandler) queueMessageAck(messageID string) {
	s.ackMapLock.Lock()
	defer s.ackMapLock.Unlock()
	if !slices.Contains(s.ackMap, messageID) {
		s.ackMap = append(s.ackMap, messageID)
		s.client.Logger.Trace().Any("message_id", messageID).Msg("Queued ack for message")
	} else {
		s.client.Logger.Trace().Any("message_id", messageID).Msg("Ack for message was already queued")
	}
}

func (s *SessionHandler) startAckInterval(lifecycle *clientLifecycle) {
	s.ackRunLock.Lock()
	if s.ackRunning {
		s.ackRunLock.Unlock()
		return
	}
	done := make(chan struct{})
	s.ackRunning, s.ackDone = true, done
	s.ackRunLock.Unlock()
	if s.client.goWorker(lifecycle, func(ctx context.Context) {
		ticker := time.NewTicker(5 * time.Second)
		defer ticker.Stop()
		defer func() {
			s.ackRunLock.Lock()
			s.ackRunning = false
			close(done)
			s.ackRunLock.Unlock()
		}()
		for {
			select {
			case <-ticker.C:
				s.sendAckRequest(ctx)
			case <-ctx.Done():
				return
			}
		}
	}) {
		return
	}
	s.ackRunLock.Lock()
	s.ackRunning = false
	close(done)
	s.ackRunLock.Unlock()
}

func (s *SessionHandler) sendAckRequest(ctx context.Context) {
	s.ackMapLock.Lock()
	dataToAck := s.ackMap
	s.ackMap = nil
	s.ackMapLock.Unlock()
	if len(dataToAck) == 0 {
		return
	}
	ackMessages := make([]*gmproto.AckMessageRequest_Message, len(dataToAck))
	_, browser := s.client.AuthData.devices()
	for i, reqID := range dataToAck {
		ackMessages[i] = &gmproto.AckMessageRequest_Message{
			RequestID: reqID,
			Device:    browser,
		}
	}
	payload := &gmproto.AckMessageRequest{
		AuthData: &gmproto.AuthMessage{
			RequestID:        uuid.NewString(),
			TachyonAuthToken: s.client.AuthData.TachyonToken(),
			Network:          s.client.AuthData.AuthNetwork(),
			ConfigVersion:    util.ConfigMessage,
		},
		EmptyArr: &gmproto.EmptyArr{},
		Acks:     ackMessages,
	}
	url := util.AckMessagesURL
	if s.client.AuthData.HasCookies() {
		url = util.AckMessagesURLGoogle
	}
	requestCtx, cancel := context.WithTimeout(ctx, ackRequestTimeout)
	defer cancel()
	_, err := typedHTTPResponse[*gmproto.OutgoingRPCResponse](
		s.client.makeProtobufHTTPRequestContext(requestCtx, url, payload, ContentTypePBLite, false, false),
	)
	if err != nil {
		// Unacked messages may stall event delivery, so re-queue them to retry on the next tick.
		s.ackMapLock.Lock()
		if len(dataToAck)+len(s.ackMap) <= maxQueuedAcks {
			s.ackMap = append(dataToAck, s.ackMap...)
			s.client.Logger.Err(err).Strs("message_ids", dataToAck).Msg("Failed to send acks, re-queued for retry")
		} else {
			s.client.Logger.Err(err).Strs("message_ids", dataToAck).Msg("Failed to send acks, dropping as retry queue is full")
		}
		s.ackMapLock.Unlock()
	} else {
		s.client.Logger.Trace().Strs("message_ids", dataToAck).Msg("Sent acks")
	}
}
