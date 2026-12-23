# HTTP API, schema 1

The bridge serves the web client at `/` and the bundled Chromium extension source
at `/pairing-helper.zip`. Those assets are public. Every `/v1/` route requires
`Authorization: Bearer <token>` except the narrowly scoped
`POST /v1/pairing/credentials` handoff, which accepts only a current pairing ticket,
and `GET /v1/pairing/agent/pending`, which accepts only a scoped pairing-agent token.
Tokens in query parameters and cookie authentication are not supported.

The API sends `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`.
It does not enable CORS. Authenticated non-GET/HEAD requests with an `Origin` header
must have the same HTTP or HTTPS origin as the request host.

The canonical record definitions are in [`internal/model/model.go`](../internal/model/model.go).
They contain `schema: 1`, use snake_case keys, and represent times as UTC RFC 3339
strings. Message time is the phone's original timestamp; durable event time is local
commit time. Unknown normalized Google status strings must remain displayable.

## Routes

| Method and route                                                    | Behavior                                                                                       |
| ------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `GET /v1/status`                                                    | Connection, phone responsiveness, and recent-reconciliation status                             |
| `POST /v1/connection/restart`                                       | Wake the supervisor and restart/cancel the current connection; returns 202                     |
| `PUT /v1/pairing/recovery` | Configure/resume opt-in WhatsApp phone-code recovery; returns current pairing state |
| `GET /v1/pairing`                                                   | Current guided-pairing state                                                                   |
| `POST /v1/pairing/start`                                            | Start pairing/re-pairing and return a short-lived ticket; returns 202, or 400 in offline mode  |
| `POST /v1/pairing/adopt`                                            | Claim every stored conversation and message for the current session; returns the count |
| `POST /v1/pairing/repair` | Re-pair using the encrypted saved Google sign-in; returns 202, or 400 when unavailable/offline |
| `POST /v1/pairing/cancel`                                           | Cancel the active pairing attempt and return its state                                         |
| `GET /v1/pairing/agent/pending`                                     | Return a pending ticket to an enrolled background pairing helper, or 204                       |
| `GET /v1/conversations`                                             | Latest stored conversations, newest first, and snapshot `cursor`                               |
| `POST /v1/conversations`                                            | Queue durable conversation creation from E.164 recipients                                      |
| `POST /v1/conversations/{id}/participants`                          | Queue a conversation addressed to everyone already in `{id}` plus the named recipients         |
| `GET /v1/contacts?refresh=1`                                        | The phone's address book, read again only when the stored copy has aged out or `refresh=1`     |
| `GET /v1/conversations/{id}/messages?limit=100&before={message_id}` | Latest locally stored message snapshots, newest first; limit 1–500                             |
| `GET /v1/messages?q=&conversation_id=&since=&direction=&limit=100`  | Stored messages, newest first, across every conversation or one; see [Message search](#message-search) |
| `POST /v1/conversations/{id}/reactions`                             | Queue a durable reaction add/remove                                                            |
| `POST /v1/conversations/{id}/typing`                                | Send an immediate, non-durable typing update; returns 204                                      |
| `POST /v1/conversations/{id}/read`                                  | Send an immediate, explicit read receipt; returns 204                                          |
| `POST /v1/uploads?name={filename}`                                  | Store one encrypted local upload from the raw request body; returns 201                        |
| `GET /v1/outbox`                                                    | Durable operation records and snapshot `cursor`                                                |
| `GET /v1/outbox/{idempotency_key}`                                  | One durable operation record                                                                   |
| `POST /v1/messages`                                                 | Queue a durable text and/or attachment message                                                 |
| `POST /v1/outbox/{idempotency_key}/cancel`                          | Cancel only while queued; returns 409 after an attempt starts                                  |
| `POST /v1/sync`                                                     | Request bounded recent reconciliation; requires a connected or degraded session; returns 202   |
| `POST /v1/history`                                                  | Queue, resume, or restart a durable folder/conversation history job; returns 202               |
| `GET /v1/history`                                                   | Durable history jobs and snapshot `cursor`                                                     |
| `POST /v1/history/{id}/pause`                                       | Pause a job; an in-flight page may finish but cannot advance the paused checkpoint             |
| `GET /v1/attachments/{id}`                                          | Download a stored attachment, fetching and caching it encrypted when necessary; at most 20 MiB |
| `POST /v1/attachments/{id}/request`                                 | Ask the phone to upload full media for a `requestable` attachment; returns 202, once a minute  |
| `GET /v1/events?after=0&limit=100`                                  | Durable events and `next_cursor`; limit 1–1000                                                 |
| `GET /v1/push`                                                      | Whether notifications are enabled, the VAPID public key, and the subscription count            |
| `POST /v1/push/subscriptions`                                       | Store one browser push subscription, keyed by endpoint so re-subscribing replaces it; 201      |
| `DELETE /v1/push/subscriptions`                                     | Remove a subscription by `{"endpoint":"..."}`; returns 204                                     |
| `POST /v1/push/test`                                                | Send a test notification to every subscribed device; 409 when none, 502 when delivery fails    |
| `GET /v1/stream?after=0`                                            | Durable event replay, a `live` marker once caught up, then SSE notifications and typing        |

## JSON and upload limits

Routes using the standard JSON decoder require media type `application/json`, reject
unknown fields and trailing JSON values, and cap bodies at 32 KiB. No-body mutation
routes do not use that decoder. The pairing credential handoff has its own stricter
contract below.

`POST /v1/uploads` is not JSON. Its body is the file bytes, `Content-Type` must parse
as a MIME media type, and `name` must be nonempty and at most 255 bytes without CR,
LF, or NUL. The stored name is reduced to its basename. Empty files and files larger
than 20 MiB are rejected. Upload IDs are opaque 64-character identifiers; uploading
the same name, MIME type, and bytes returns the existing record.

An upload only stores encrypted source bytes locally. When a queued message is
prepared, the provider upload result is encrypted as private state before the outbox
record is claimed for its single message-send attempt.

## Pairing

`GET /v1/status` includes a machine-readable `reason` when recovery needs an
explicit action. `session_expired`, `no_session`, and `invalid_session` accompany
`authentication_required`; clients should direct the user to Pair / Re-pair instead
of repeatedly restarting. `provider_failure` and `transient_connection_failure`
accompany retryable connection failures. Both status and pairing responses include
`session_epoch`, `previous_session_conversations`, and
`previous_session_messages` so clients can disclose the stored account boundary.

`degraded` means the upstream session exists but something is not answering, and
`reason` says which: `transport_interrupted` (the Google connection dropped),
`phone_not_responding`, `phone_ping_failed`, or
`awaiting_phone` (nothing has confirmed the phone since the connection started).
`detail` carries a sentence for display. `state_since` is when the current `state`
began. `connection_events` lists up to 20 recent connection events, oldest first,
as `{"at", "event"}`; it is kept in memory and starts empty when the bridge restarts.
Events named `alert_<type>` are alerts the phone sent about itself, such as
`alert_mobile_data_connection` or `alert_push_throttle_started`.

`last_sync` is when a reconciliation round trip last succeeded; it advances even
when the phone returned nothing new. `last_data_received` is when data from the
provider (a live update, reconciliation, or history import) last changed stored
history. It survives restarts, but its stored copy is written at most once a
minute. `dropped_updates` counts provider records since the bridge started, from live
updates and from list or history responses, that could not be stored because
they carried no conversation or message ID or were otherwise invalid, and
`last_dropped_update` is when the latest arrived. A recent `last_sync` alongside
a stale `last_data_received` or a growing `dropped_updates` means the bridge is
connected but not ingesting.

`phone_report` is the latest the phone has said through those alerts:
`network` (`wifi` or `mobile_data`), `session` (`active`, `inactive`,
`timed_out`, or `idle`, describing a web session), `battery_low`, and
`push_throttled`. Absent fields mean the phone has not said since the bridge
started.

`outage` is present while the connection is `degraded`, `connecting`, or
`connection_failed`, as `{"since", "announced"}`. A recovery shorter than five
minutes does not end it. `announced` becomes true once it has lasted 15 minutes;
at that point, and when an announced outage ends, the bridge sends a web push
tagged `connection`.

Authenticated pairing control uses these states:

- `waiting_for_login`: a ticket is available for the helper.
- `connecting`: valid cookies were accepted and the bridge is contacting Google.
- `confirm_on_phone`: `emoji` must be selected in Google Messages on the phone.
- `paired`, `failed`, or `canceled`: terminal state for that generation.

Pairing status includes `can_repair` when the stored session has the required
Google sign-in cookies. `POST /v1/pairing/repair` uses those cookies internally and
proceeds directly to `connecting`, then `confirm_on_phone`; it exposes neither
cookies nor a ticket. An existing `waiting_for_login` attempt is replaced and its
ticket invalidated. Other active attempts are returned unchanged. A failed repair
keeps the saved session and permits browser sign-in through `/v1/pairing/start`.
Repair has the same queued-operation cancellation and session-epoch rules as
browser pairing; the epoch advances only after successful phone confirmation.

Pairing status includes `agent_enrolled` when a background helper has been enrolled.
An authenticated client can then use `POST /v1/pairing/start`; the helper polls the
scoped pending route and completes the credential handoff without its setup page.

`POST /v1/pairing/start` returns the existing state if pairing is already active.
Both `start` and `repair` accept an optional JSON body `{"new_phone": true}`. For Google Messages, without
it the bridge assumes the same phone is being paired again and keeps every stored
conversation and message writable. `POST /v1/pairing/adopt` clears a boundary that is
already stored, for a database re-paired before the bridge asked. It stamps every
stored conversation and message with the current session epoch, zeroes the previous
session counts, and reports `adopted`. It is idempotent and changes no history job.
Otherwise it creates a random 32-byte base64url ticket: exactly 43 characters,
one-use, credential-handoff-only, and expiring after ten minutes.
`POST /v1/pairing/cancel` cancels and joins an in-flight provider attempt before
returning, so a fresh start cannot overlap it. Starting pairing is disabled under
`serve --offline` and returns 400. A pairing generation guard prevents a canceled
older attempt from overwriting a newer ticket or result.

The extension sends this request without bearer authentication:

```http
POST /v1/pairing/credentials
Content-Type: application/json
```

```json
{
  "ticket": "43-character-one-time-ticket",
  "cookies": {
    "SID": "...",
    "HSID": "...",
    "OSID": "...",
    "SSID": "...",
    "APISID": "...",
    "SAPISID": "...",
    "__Secure-1PSIDTS": "optional"
  },
  "botguard_token": "{\"token\":\"...\",\"salt\":\"...\",\"user_agent\":\"...\"}",
  "enroll_agent": true
}
```

This endpoint requires the `Content-Type` value to be exactly `application/json`,
caps the body at 64 KiB, rejects unknown top-level fields and trailing JSON, and
returns 202 after accepting the handoff. A wrong, expired, used,
or inactive ticket returns 403. Missing required cookies, empty required values, or
any allowlisted cookie over 8192 bytes returns 400. Unknown cookie-map entries are
discarded. The ticket is cleared when a valid handoff transitions to `connecting`;
it is never accepted again.

Pairing responses include `required`, `required_reason`, and the attempt's `reason`.
`required_reason` preserves the authentication cause after a canceled or failed
attempt. An expired ticket transitions to `failed` with `ticket_expired`. A bridge
restart during an active attempt invalidates the in-memory ticket, preserves the last
saved session, and reports `failed` with `bridge_restarted`. No ticket or Google
cookies are persisted in the recovery marker.

`botguard_token` is optional: the JSON string returned by libgm's
`BotGuardExtractJS` run on `messages.google.com` in the signed-in browser, or
`{"error":"..."}` when the browser could not mint one. It is capped at 16 KiB,
held in memory for that attempt only, and never persisted. Since December 2026
Google answers the first `SignInGaia` call for some accounts with HTTP 403 and
TachyonError code 49; only then does the bridge retry once with this token and
the minting browser's `User-Agent` and client hints. Without a token, that
attempt fails with a reason that says to update the helper.

`enroll_agent` is optional. When true, the 202 response contains a fresh
43-character `agent_token`. The helper stores that token and the bridge origin in
Chrome extension storage while the bridge stores only its encrypted SHA-256 digest.
The scoped token is accepted only as `Authorization: Pairing-Agent <token>` by:

```http
GET /v1/pairing/agent/pending
```

That route returns 204 unless a `waiting_for_login` ticket exists. It cannot access
messages, mutation routes, or general pairing state.

The helper does not receive the bearer token. It validates the bridge as an origin
with no userinfo, non-root path, query, or fragment; requires HTTPS except for
loopback or a literal Tailscale `100.64.0.0/10` HTTP address; requests optional host
permissions only on the explicit Connect click; reads only the seven cookie names
shown above; and uses `redirect: "error"`. Background recovery retains those host
permissions and stores the scoped token, but never persists cookie values. The
required six-cookie set follows the pinned libgm login contract.

Starting re-pairing serializes mutation admission with the session change and
immediately cancels all still-queued outbox operations; attempted records retain
their existing terminal/ambiguous state. Cancel or failure does not roll those
cancellations back, but it also does not change the entity epoch, provider upload
descriptors, or history jobs. Saving a Google same-phone re-pair changes none of those either.
Successfully saving a Google session started with `new_phone`, or any WhatsApp
pairing, clears provider upload
descriptors, pauses and resets existing history jobs, and advances the entity epoch.
Previously stored entities then remain readable, but conversations and
messages cannot be mutation targets until the new session observes them again. Their
snapshot records carry `read_only:true` while stale. Outbox and history records carry
the `session_epoch` that owns them; an old attempted outbox record cannot be confirmed
by an event from the new epoch. A successful pairing clears all private provider
descriptors, preventing an attachment, history, or upload credential from being used
against a different account, while retaining locally cached attachment bytes.

## Durable operations and idempotency

Conversation, message, and reaction requests require an `Idempotency-Key` header of
16–128 ASCII letters, digits, hyphens, or underscores. The key belongs to this bridge
database across every client. A new record returns 202. Repeating the same normalized
request returns the existing record with 200; changing the request under the same key
returns 409. Reusing a different key authorizes a distinct operation.

### Message

```json
{
  "conversation_id": "stored-conversation-id",
  "text": "Message text; empty when attachments are present",
  "attachment_ids": ["opaque-upload-id"],
  "reply_to": "stored-message-id",
  "mentions": [{ "participant_id": "participant-id", "name": "Display Name" }]
}
```

`conversation_id` is required and limited to 256 bytes. Text must be valid UTF-8 and
at most 16,000 bytes. A request carries either nonblank text or one to ten distinct
stored upload IDs totaling at most 20 MiB, never both: the phone delivers only the
text when media and text share one send. Queue a caption as a second message with
its own key. The web client does this automatically.

`reply_to` is optional and names a current, undeleted message in the same
conversation; the send then quotes it. Stored messages carry `reply_to` when they
quote another message, whether or not that message is stored locally.

`mentions` is optional and allowed only on text messages (up to 50 entries). Each
entry requires a `participant_id` belonging to the target conversation and an optional
display `name` (up to 256 bytes, no control characters); duplicates are collapsed by
`participant_id` and conflicting names for the same `participant_id` are rejected with
400. On WhatsApp, mentions are transmitted in `ExtendedTextMessage.ContextInfo.MentionedJID`
and extracted from incoming and edited messages. On Google Messages (whose paired-web
`SendMessageRequest` protobuf has no structured mention range field), mentions are
preserved across the outbox `TransactionID` echo and resolved against conversation
participants on stored message snapshots.

### Conversation creation

```json
{ "recipients": ["+14155550100", "+442071838750"], "name": "Book club" }
```

One to twenty unique E.164 phone numbers are required. Recipients are sorted before
idempotency comparison. Conversation creation sends no message. `name` is optional,
at most 100 characters, and is rejected for fewer than two recipients because only a
group can carry one. If Google first responds `CREATE_RCS`, the provider performs one
explicit second confirmation with `CreateRCSGroup=true` and that name, within the same
durable attempt; the name is only kept when Google creates an RCS group. Any transport
error or uncertain response is `ambiguous`; neither request is replayed automatically.

### Adding people to a conversation

```json
{ "recipients": ["+15125550111"], "name": "Book club" }
```

Google Messages exposes no way to change who is in an existing conversation:
`ADD_PARTICIPANT_TO_RCS_GROUP` and `REMOVE_PARTICIPANT_FROM_RCS_GROUP` are action
codes with no request schema in the protocol the bridge speaks. So
`POST /v1/conversations/{id}/participants` queues an ordinary conversation creation
addressed to everyone already in `{id}` plus the named recipients. Google returns the
existing conversation when that set already matches one, and otherwise creates a new
group. The owner is dropped from the set, recipients already present are not repeated,
and a conversation holding a participant with no E.164 address is rejected with 400
rather than silently leaving that person out. Everything else — validation, the outbox,
and idempotency — is conversation creation.

### Contacts

`GET /v1/contacts` returns `{"schema":1,"contacts":[…],"updated":"…","stale":false}`.
Each contact carries `id`, `name`, the `address` a conversation can be created for,
the phone's own `formatted` rendering, and `frequent` for the handful the phone ranks
as most used. A contact the phone reports without an E.164 number keeps its name and
`formatted` but has no `address`, and cannot be addressed.

The address book is read from the phone at most every 15 minutes unless `refresh=1`
asks for a fresh read, and the last successful read is stored encrypted so completing
a recipient still works across restarts. A read that cannot reach the phone returns
the stored copy with `stale:true`; with no stored copy it returns 503. Re-pairing
discards the address book, which belonged to the phone being replaced.

### Reaction

```json
{ "message_id": "stored-message-id", "emoji": "👍", "remove": false }
```

The message must be a current, non-deleted record in the path conversation. Emoji is
nonblank valid UTF-8 and at most 64 bytes. `remove:true` requests removal. Reactions
use the durable outbox and the same uncertainty rules as messages.

### Typing and mark-read

Typing has no body or idempotency key. It is direct, connected-only, and locally
rate-limited to one provider update per conversation every four seconds. Mark-read
uses `{"message_id":"..."}` and validates that the current message belongs to the
path conversation. These calls are not durable and are not automatically retried.

Mutation admission for queueing, outbox claiming, typing, and mark-read is serialized
with pairing start. Once pairing begins, those operations fail with 503 instead of
crossing the old/new-session boundary.

## Outbox states

| State       | Meaning                                                                                               |
| ----------- | ----------------------------------------------------------------------------------------------------- |
| `queued`    | Persisted locally; no provider attempt has been claimed; cancellation remains possible                |
| `sending`   | The attempt was recorded durably before issuing the provider mutation                                 |
| `accepted`  | Google accepted the operation; this is not a message delivery receipt                                 |
| `rejected`  | The provider explicitly refused the operation or outgoing configuration was unusable                  |
| `ambiguous` | The attempt outcome is unknown, including interruption or a lost response; never automatically resent |
| `confirmed` | A sent message with matching transaction and conversation IDs was observed in history                 |
| `canceled`  | Canceled locally before an attempt started, including cancellation at re-pair start                   |

Queuing works while disconnected or under `serve --offline`. Read-only recipient/SIM
preparation can be retried while the record remains queued. Media upload is also
preflight: a successful descriptor is saved privately, but an uncertain upload that
did not produce a saved descriptor can be attempted again. The message mutation is
issued once after all descriptors exist and the outbox transitions to `sending`.

An HTTP response can be lost after a local queue transaction commits. Retry the same
key and body, or fetch that key. Do not turn an `ambiguous` operation into a new key
without inspecting the phone. Text or timestamp similarity never confirms a send.

## History jobs

Queue exactly one of:

```json
{ "folder": "inbox" }
```

```json
{ "conversation_id": "stored-conversation-id" }
```

Folders are `inbox`, `archive`, and `spam`. A folder job pages conversation snapshots
and queues a message-history job for each observed conversation. Cursors are encrypted
private provider data, scoped to the job kind plus folder or conversation. The API
never exposes them.

Jobs have `queued`, `paused`, `failed`, or `complete` state plus page/record counters.
Submitting a paused or failed job without `restart` resumes from its checkpoint.
`{"restart":true}` clears its counters, cursor, and seen-page set. Pause prevents an
in-flight page from advancing the checkpoint; resume safely re-reads that page.

Transient phone/provider errors leave the cursor unchanged and set `retry_at` 30
seconds later. Invalid cursors and conversation-list responses that contain only an
unsupported cursor byte field fail with an explicit unsupported/invalid detail while
preserving the checkpoint. A repeated opaque cursor also fails instead of retrying
forever. A `complete` job only means the provider returned no next mapped cursor; it
does not guarantee that Google exposed every historical entity or attachment.

Recent reconciliation is separate: it checks up to 30 inbox conversations every
five minutes and after recovery, fetching up to 50 messages from each conversation
that changed since its last fetch or was last fetched over an hour ago. The first
sync of each connection and an explicit `POST /v1/sync` fetch messages from all of
them. Every request reaches the phone, so while it is not responding, syncs other
than explicit ones back off from five minutes, doubling up to 30.

## Message search

`GET /v1/messages` filters stored, non-deleted messages from every conversation and
returns `{"messages":[…],"cursor":N}`, newest first. `q` is a case-insensitive
substring of the text or subject, `since` an RFC 3339 time, `direction` `incoming`
or `outgoing`, and `limit` 1–500 (default 100). `conversation_id` restricts the
search to one conversation's whole stored history and returns 404 for an unknown
conversation. Otherwise, with `since`, only conversations updated since then are
read, so polling a recent window stays cheap. Every event after `cursor` covers
what the response may have missed, which lets a client wait for a new match by
replaying `/v1/events` from it.

## Snapshots, events, and SSE

Durable events contain `id`, `type`, `entity_id`, `time`, and `data`. Apply message,
conversation, upload, history, and outbox snapshots by entity ID rather than treating
every event as a new object. A snapshot response and its cursor come from one database
read transaction. Replay events strictly after that cursor. When combining snapshots,
track each cursor or re-fetch affected views after replay.

A conversation snapshot's `preview` and `updated` follow the newest message stored
for it, because Google resends the conversation itself minutes after the message
that changed it. That message also supplies `preview_direction` and
`preview_sender_id`, so a list row can name the preview's author. The provider's
own preview stands, unattributed, only while it knows of a later message the
bridge has not stored; a message with nothing to show, such as a protocol notice,
is not a preview source. `unread` follows the same message: an incoming message
that is new to the store, less than five minutes old, and not already displayed
on the phone raises it, an outgoing one clears it, and an accepted read receipt
clears it without waiting for Google. Reconciliation re-observing a message it
already holds never moves the flag. Deriving any of this republishes the
conversation snapshot as an ordinary conversation event.

Message pagination is over locally stored snapshots. `next_before` is the last record
of the returned page when more local records exist and is empty at the end. Supplying
an unknown `before` message returns 400.

`Last-Event-ID` takes precedence over the SSE `after` query parameter. Cursors ahead
of the current database return 400; a restored backup may require a full snapshot
reload. These cursors are local event IDs, not Google history cursors.

Typing events have no durable ID. Their data contains `schema`, `conversation_id`,
`participant_id`, and `active`. Discard them after five seconds and do not advance a
durable cursor. Use fetch streaming to provide the bearer header; native EventSource
cannot supply it.

Legacy protobuf events are sanitized into schema 1 before replay. Provider media IDs,
decryption keys, cookies, pairing state, and history cursors are not public schema.
Attachments use opaque bridge IDs and download as files; clients must not render
arbitrary attachment HTML in the bridge origin. When present, `part_id` identifies
a Google Messages attachment within its message across preview and full-media
updates. Use the updated attachment's `id` to download the full media.

## Notifications

The bridge signs Web Push messages with a VAPID key pair generated on first use
and stored encrypted alongside everything else. Clients read the public key from
`GET /v1/push` and subscribe through their browser, then post the resulting
subscription. Payloads are encrypted for each subscription's own keys (RFC 8291),
so the relaying push service sees delivery metadata but never message content.

A notification is raised only for a message that is incoming, not deleted, less
than five minutes old, and not already announced. History imports and
reconciliation replay old messages through the same event log and must never
light up a phone, which is what the age check is for. Subscriptions the push
service reports as `404` or `410` are deleted.

## Conversation and contact search

Both networks accept optional `q` and `limit` parameters on
`GET /v1/conversations` and `GET /v1/contacts`. Matching is case-insensitive:
conversation names, participant names and addresses, or contact names and addresses.
Phone-number queries may include spaces, parentheses, hyphens, dots and a leading
plus; their digits match the digits of an address. Empty `q` matches everything.
Filtering precedes limiting. `limit` must be an integer from 1 through 500;
invalid, empty or repeated limits return 400. Omitting it preserves the original
unlimited snapshot response. Conversation ordering remains newest first; contact
ordering remains the address-book order. Filtering never changes the snapshot
`cursor`. These are search results, not additional pagination cursors.

A successful conversation-creation outbox record has `state:"accepted"` and a
top-level `conversation_id`. Clients may poll `GET /v1/outbox/{key}`, then use that
ID in `POST /v1/messages`. A rejected or ambiguous creation has no guaranteed ID.

## WhatsApp network (schema 1)

Status `detail` includes `N WhatsApp pending events quarantined` when malformed
pending events have been isolated. Their original bytes remain encrypted for
manual recovery, while other events continue processing. The count survives
restarts; no new route or schema version is required.

Known pre-write WhatsApp failures (not connected, not logged in, invalid destination)
produce `rejected`; timeouts, post-write disconnection and unknown failures remain
`ambiguous`. Recipient-requested retry receipts may re-encrypt the same message ID
for the requesting device. This protocol redelivery does not repeat an uncertain
`SendMessage` or create another outbox operation. Its encrypted payload cache
survives restarts, with records older than seven days pruned during sends.

`serve --network whatsapp` uses the same authenticated routes and outbox. The
default remains `google-messages`. `GET /v1/status` adds `network` with one of
those values. On WhatsApp, `phone_responsive:true` means the linked-device
connection is usable; it does not assert that the primary phone is online. The
phone need not stay online for ordinary messaging. WhatsApp reconciliation reports
`sync_state:"metadata_refreshed"`: it refreshes chat metadata, while messages arrive
through the event stream and history sync.

### Linking

`POST /v1/pairing/start` starts QR linking on WhatsApp, with the existing optional
`{"new_phone":true}` body. Every successful WhatsApp linking now uses a fresh
credential namespace and starts a new entity epoch, even for the same number.
Cancellation/failure keeps the previous session. Old records remain read-only until
actually observed by the new session; metadata refresh alone cannot adopt them.
Poll `GET /v1/pairing`:

- `connecting`: connecting to the linked-device service.
- `scan_qr`: `qr` contains the current QR payload. It rotates; replace the old QR.
- `enter_pairing_code`: `pairing_code` contains the code to enter on the phone.
- `paired`, `failed`, `canceled`: terminal states; QR and pairing code are cleared.

`GET /v1/pairing/qr` returns a locally generated PNG for the current QR, or 404
when none is active. It requires the same bearer authentication and is never
rendered by an external service. Fetch it with authentication and use a blob URL.

For phone-code linking, use the new authenticated route:

```http
POST /v1/pairing/phone
Content-Type: application/json
```

```json
{"phone_number":"+14155550100","new_phone":false}
```

It returns 202 and the pairing state. Phone numbers must be E.164. Open WhatsApp's
Linked devices screen and choose linking with a phone number. Both linking methods
have the existing cancellation and offline-mode restrictions. WhatsApp does not
use the Chromium Google-sign-in helper or `/pairing/repair` (400 on WhatsApp).
Changing the account number automatically advances the entity epoch.

Logout is `authentication_required/session_expired`; a reported account ban is
`authentication_required/account_banned`. Stream replacement, temporary ban and
an obsolete client use `connection_failed` with `stream_replaced`,
`temporary_ban`, or `client_outdated`. Those conditions wait for an explicit
restart or linking attempt unless WhatsApp session-expiry recovery is explicitly
enabled (see below); ordinary disconnections use supervisor backoff.

### Records, contacts and mutations

Direct conversation and participant IDs are non-device LID JIDs; group IDs end in
`@g.us`. IDs are opaque to clients and must be URL-encoded in route paths.
A message ID combines the canonical chat and remote message ID; it can contain
`/`. A known phone number appears as E.164 in `Participant.Address` and contact
`address`. Unresolved PN events wait durably for their LID mapping rather than
creating a duplicate chat. Contacts come from the synchronized app-state address
book; push names and business names supplement conversation participants.

WhatsApp `Message.Status` values are:

| Value | Meaning |
| --- | --- |
| `received` | Incoming content was observed |
| `server_ack` | WhatsApp accepted an outgoing message, or an outgoing echo was observed |
| `delivered` | A delivery receipt was observed |
| `read` | A read/played receipt was observed |

Receipts do not regress a higher status. For groups, delivered/read mean a receipt
from a recipient, not proof that every participant received/read it. These values
are independent of outbox state. Edits update the original message, revokes set
`deleted:true`, and reactions update its `reactions` list. Readable ephemeral and
view-once wrappers are unwrapped. Older local versions and cached media remain in
the encrypted archive.

Conversation records optionally add `archived`, `pinned` and `muted_until`.
Group subjects/participants are refreshed from group metadata. Text, image, video,
audio and document sends use the existing message/upload routes. WhatsApp accepts
one attachment per outbox request (400 for more); queue separate requests for more
files. The web client does this automatically and queues any caption separately.
Attachments retain the existing 20-MiB bridge limit and download route.
WhatsApp does not implement Google's explicit full-media request operation.

One-recipient creation checks registration with WhatsApp and returns the canonical
chat without sending a message. Unregistered recipients produce a rejected outbox
record with an explicit registration detail. Multiple recipients create a group
using `name`, or `New group` when omitted. Adding participants through the existing
API route creates a conversation with the combined recipients; it does not modify
the existing group. Mark-read and typing remain immediate, connected-only calls.

### History

Full-history sync is requested at linking and ingested durably as events arrive.
Per-conversation jobs request older messages from the primary device using the
oldest known message as their boundary. A chat without any known message cannot
supply that boundary and the job fails as unsupported. A missing asynchronous
response keeps the job queued; read-only requests may be repeated after two minutes.
Inbox/archive jobs enumerate locally synchronized chats; spam yields no chats.

A completed job means the available response did not expose an older boundary.
It does not prove a complete archive. Imported messages arrive through ordinary
message events; per-job record counts do not count asynchronous imports. Local
history and downloaded attachments remain readable without an upstream connection.

WhatsApp linking has been observed by the operator, and the connected status was
verified through read-only API access. The fixes below are tested offline; full
history coverage, delivery and media transfers still require live verification.

Only user-displayable WhatsApp content creates message records. Protocol/peer
traffic, sender-key-only messages, poll updates, keep/pin controls, ephemeral
settings, call logs and security/system notices do not. Reactions, edits and revokes
update their target. Broadcast/status and newsletter chats are excluded. Templates,
interactive messages, contacts, locations and poll creations have text summaries;
interactive operations are not implemented. Empty legacy protocol artifacts are
omitted from message snapshots; empty previous-epoch conversations are omitted
from conversation snapshots. Raw historical event-log entries remain retained.
After re-pairing, clients should take fresh snapshots and resume SSE from their
snapshot cursors, rather than rebuild state by replaying the old epoch from zero.

Conversation `updated`, `preview`, `preview_sender_id` and `preview_direction`
follow the newest displayable message. History conversation timestamps supply
`updated` before messages arrive. Optional `unread_count` records the history
snapshot count; fresh incoming messages increase it and mark-read clears it.
Replayed history, edits and receipts do not increment it. `unread` remains present.

App-state collections are fetched once per connection after keys are available;
incomplete attempts are retried every 30 seconds and fully resynced after failure
or reconnect. Contact snapshots include app-state names, push names and business
names. Entries with a known phone number are available before a LID mapping exists;
these contact IDs initially use the phone JID and become canonical LIDs when known.
Conversation IDs remain canonical LIDs. Contacts refresh from the local encrypted
address book without making one network lookup per contact.

### Automatic WhatsApp pairing recovery

Recovery is off by default. Configure it with the normal API bearer:

```http
PUT /v1/pairing/recovery
Content-Type: application/json

{"enabled":true,"phone_number":"+15555550123"}
```

Returns 200 with the current pairing state. This route is WhatsApp-only (400 on
Google); enabling requires an E.164 phone number. Enabling/resuming during an
active pairing returns 503. `{"enabled":false}` disables recovery, forgets its
phone number, and cancels an active automatic attempt. Configuration and retry
budgets are encrypted in the database and survive restart. No CLI/Nix setting
or plaintext phone-number file is needed.

Only `authentication_required` with reason `no_session` or `session_expired`
starts automatic phone-code linking. Transient disconnects, quarantine counts,
invalid stored sessions, bans, stream replacement, and obsolete clients never
trigger it. Offline mode does not pair. Each episode allows three attempts,
spaced at least four minutes apart (up to three minutes for linking plus a
one-minute cooldown). After exhaustion it waits for user action. A crash consumes
the reserved attempt rather than replenishing the budget. A successful pairing
resets the budget. Terminal ban/replacement/outdated-client errors during linking
pause recovery.

`GET /v1/pairing` adds `automatic:true` for an automatically initiated attempt and,
on WhatsApp instances, a `recovery` object:

```json
{"enabled":true,"phone_number":"+15555550123","attempts":1,"paused":false,"next_attempt":"2026-09-27T20:04:00Z"}
```

`next_attempt` is the earliest time another attempt may start, not a promise of
one: authentication must still be expired, recovery enabled and unpaused, and the
budget below three. Before the first attempt it is the zero timestamp. Repeating
the same configuration preserves the budget. To explicitly resume after a pause
or exhausted budget, PUT the enabled configuration with `"resume":true`.
`POST /v1/pairing/cancel` pauses automatic recovery, including during cooldown;
manual pairing remains available. Cancellation does not refund attempts.

EVA should poll `/v1/pairing` every few seconds during linking and read the code
only from its authenticated `enter_pairing_code` response. Show a notification
and a user action to open WhatsApp (`com.whatsapp` on Android), then guide the
user through **Linked devices → Link a device → Link with phone number**. Phone
approval and any biometric prompt remain manual; the bridge cannot open a native
phone app itself. Never put codes, QR strings, or phone numbers into notifications
or logs. The bridge's existing Web Push subscriptions receive a content-free
notification when an automatic code is ready, and when attempts are exhausted;
these are Web Push notifications, not an EVA-specific push transport. Tapping the
web notification opens the pairing panel. Delivery requires an existing working
push subscription. Pairing state/codes are not durable SSE events.

Automatic attempts have the same outbox and epoch effects as manual pairing:
starting cancels queued operations; a successful link creates fresh device keys
and advances the epoch. Clients must refresh snapshots after the epoch changes.
Automatic pairing never retries a user message whose outcome is uncertain.
