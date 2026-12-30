import {
  createParser,
  applyMessageEvent,
  mergeMessagePage,
  readStreamChunk,
  walkOlder,
  newConversationRequest,
  addParticipantsRequest,
  newReactionRequest,
  clipboardDataEmpty,
  clipboardImages,
  pastedImageName,
  pastedImages,
  refreshPlaybackControls,
  splitRequests,
  validateAttachments,
} from "/stream.mjs";
import {
  appendThreadMessage,
  avatarColor,
  clockTime,
  composeHint,
  contactDetail,
  contactKey,
  contactName,
  displayName,
  filterConversations,
  formatSize,
  fullImageFor,
  fuzzyMatchConversations,
  highlightPositions,
  highlightRuns,
  importStatus,
  syncSummary,
  initials,
  insertMention,
  isGroup,
  layoutThread,
  linkify,
  listTime,
  matchContacts,
  matchMentions,
  mentionQuery,
  messageMatches,
  messageStatus,
  newerFirst,
  newestMessage,
  others,
  participantByID,
  participantList,
  quoteAuthor,
  quoteSnippet,
  outboxAttachmentCount,
  outboxStatus,
  outboxText,
  previewLine,
  queuePosition,
  reactedByMe,
  reactionTitle,
  resolveMentions,
  rowHeightEstimate,
  searchMatches,
  sendRetryDelay,
  slidingRows,
  sortConversations,
  summarizeHistory,
  threadOutbox,
  typedRecipient,
  upsertConversationOrder,
  URL_HINT,
  variableVirtualWindow,
  virtualWindow,
} from "/view.mjs";

const $ = (id) => document.getElementById(id);
// Present inside the Tauri desktop window, which keeps the token and shows
// notifications on the client's behalf.
const desktop = window.__TAURI__?.core?.invoke;
// Empty when the bridge serves this client, so every API path stays
// same-origin. The desktop app bundles the client instead and supplies the
// bridge it was pointed at, which is the only thing it loads over the network.
let apiBase = "";
const api = (path) => apiBase + path;
const normalizeBase = (url) => url.trim().replace(/\/+$/, "");
const DEFAULT_REACTIONS = ["👍", "❤️", "😂", "😮", "😢", "😠"];
const RECENT_REACTIONS = "reaction-recents";
const QUICK_REACTIONS = 6;
const THREAD_CACHE = 16;

let token = "",
  abort,
  streamAbort,
  streamHeard = 0,
  generation = 0;
let selected = "",
  previousSelected = "",
  composing = false;
const conversations = new Map();
const dirtyConversations = new Set();
let conversationOrder,
  lastListQuery = "",
  listRenderedDay = "",
  listStructureDirty = true,
  renderedSelected = "";
const outbox = new Map();
const outboxVersions = new Map();
const outboxVersionFor = (id) => outboxVersions.get(id) || 0;
const bumpOutboxVersion = (id) => {
  if (id) outboxVersions.set(id, (outboxVersions.get(id) || 0) + 1);
};
const historyJobs = new Map();
const threads = new Map();
let conversationCursor = 0,
  outboxCursor = 0,
  historyCursor = 0,
  cursor = 0;
const drafts = new Map();
const draftFiles = new Map();
const replyTargets = new Map();
const draftMentions = new Map();
const pendingReactions = new Map();
// Messages the bridge has not accepted yet, by conversation. Each keeps its
// finished uploads and idempotency keys, so retrying never duplicates a send.
const pendingSends = new Map();
let emojiCatalog, emojiTarget, emojiGroup;
let adopting = false,
  creatingConversation = false,
  pendingConversation,
  createdConversation,
  selectedFiles = [],
  selectedMentions = [],
  mentionActive = -1,
  mentionDismissedAt = -1;
let status = {},
  providerState = "offline",
  currentSessionEpoch = 0,
  typingUntil = 0,
  typingConversation = "",
  typingTimer,
  lastTypingAt = 0,
  importing = 0;
let pairingState = {},
  pairingPoll,
  pairingPanelOpen = false;
let pendingConversationFromLink = "";
let pendingPairingFromLink = false;
let contactBook = { contacts: [], stale: false };
let contactsLoading;
// Set while a conversation request is in flight or waiting to be retried, when
// its idempotency key is already bound to the recipients that were submitted.
let composeLocked = false;
let peopleConversation = "";
// Re-post the browser's subscription once per unlock so a bridge that lost its
// database, or a subscription the browser rotated, heals without user action.
let pushSynced = false;

// --- DOM helpers ------------------------------------------------------------

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}
const iconTemplates = new Map();
function icon(name) {
  let template = iconTemplates.get(name);
  if (!template) {
    template = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    use.setAttribute("href", `#i-${name}`);
    template.append(use);
    iconTemplates.set(name, template);
  }
  return template.cloneNode(true);
}
function button(text, className, onClick) {
  const node = el("button", text, className);
  node.type = "button";
  node.onclick = onClick;
  return node;
}
function fillAvatar(node, conversation) {
  const name = displayName(conversation);
  node.style.background = avatarColor(name);
  const letter = isGroup(conversation) ? "" : initials(name);
  node.replaceChildren(
    letter || icon(isGroup(conversation) ? "group" : "person"),
  );
}
const stillMotion = matchMedia("(prefers-reduced-motion: reduce)");

// Entrance classes are removed once they play so a later redraw of the same
// node does not replay them.
function animateIn(node) {
  if (stillMotion.matches || !presenting) return;
  node.classList.add("entering");
  node.addEventListener(
    "animationend",
    () => node.classList.remove("entering"),
    { once: true },
  );
}

// FLIP: measure before the reorder, then play the old position back so rows
// that moved slide into place instead of jumping.
function slideRows(before, container) {
  if (!before || !before.size) return;
  const view = container.getBoundingClientRect();
  const rows = [];
  for (const [node, from] of before) {
    const { top, height } = node.getBoundingClientRect();
    rows.push({ node, from, to: top, height });
  }
  for (const { node, delta } of slidingRows(rows, view))
    node.animate(
      [{ transform: `translateY(${delta}px)` }, { transform: "none" }],
      { duration: 260, easing: "cubic-bezier(0.05, 0.7, 0.1, 1)" },
    );
}

let noticeTimer;
function notice(message) {
  clearTimeout(noticeTimer);
  $("notice").textContent = message;
  $("notice").hidden = !message;
  if (message) noticeTimer = setTimeout(() => notice(""), 6000);
}
let composeExpanded = false;
let composeSingleLineChars = 0;
let composeCapped = false;
let composeLastLen = 0;
let composeGrowFrame;
function updateComposeSingleLineChars() {
  const width = $("text").clientWidth;
  // 14px is a conservative upper bound for 15px proportional ASCII glyphs, so
  // single-line ASCII drafts within this budget cannot wrap and need no DOM write.
  composeSingleLineChars = width > 64 ? Math.floor((width - 48) / 14) : 0;
}
function flushAutogrow(value) {
  const next = value ? `${value} ` : " ";
  const mirror = $("compose-size");
  if (mirror.textContent !== next) mirror.textContent = next;
  composeExpanded = value.length > 0;
  composeLastLen = value.length;
}
function autogrow(value = $("text").value) {
  const singleLineFast =
    composeSingleLineChars > 0 &&
    value.length <= composeSingleLineChars &&
    !value.includes("\n") &&
    !/[^\x20-\x7e]/.test(value);
  if (singleLineFast) {
    if (composeGrowFrame) {
      cancelAnimationFrame(composeGrowFrame);
      composeGrowFrame = undefined;
    }
    if (composeExpanded) {
      const mirror = $("compose-size");
      if (mirror.textContent !== " ") mirror.textContent = " ";
      composeExpanded = false;
    }
    composeLastLen = value.length;
    return;
  }
  // Already at max-height with a scrollbar and only growing: height cannot change.
  if (composeCapped && composeExpanded && value.length >= composeLastLen) {
    composeLastLen = value.length;
    return;
  }
  composeLastLen = value.length;
  if (composeGrowFrame) return;
  composeGrowFrame = requestAnimationFrame(() => {
    composeGrowFrame = undefined;
    flushAutogrow($("text").value);
  });
}
// Only a draft past the height cap may scroll; rounding elsewhere must not show a scrollbar.
new ResizeObserver(([{ target }]) => {
  updateComposeSingleLineChars();
  const capped = target.scrollHeight > target.clientHeight;
  if (capped !== composeCapped) {
    composeCapped = capped;
    target.parentElement.classList.toggle("capped", capped);
  }
}).observe($("compose-size"));

// Rendering is batched per animation frame; state changes mark parts dirty.
// A window on a hidden workspace gets no frames at all, so a timer stands in:
// the DOM stays current and a reveal has nothing left to catch up on.
const FRAME_TIMEOUT = 250;
const dirty = new Set();
let frame,
  frameTimer,
  presenting = true;
function invalidate(...parts) {
  for (const part of parts) dirty.add(part);
  if (frame) return;
  frame = requestAnimationFrame(() => render(true));
  frameTimer = setTimeout(() => render(false), FRAME_TIMEOUT);
}
function render(framed) {
  cancelAnimationFrame(frame);
  clearTimeout(frameTimer);
  frame = undefined;
  // Motion started without a frame would all play at once on reveal.
  presenting = framed;
  const parts = new Set(dirty);
  dirty.clear();
  if (parts.has("status")) renderStatus();
  if (parts.has("list")) renderList();
  if (parts.has("thread")) renderThread();
  else if (parts.has("thread-status")) renderThreadStatus();
  if (parts.has("compose")) renderCompose();
  if (parts.has("newchat")) renderNewChat();
  if (parts.has("history")) renderHistory();
}

// --- API --------------------------------------------------------------------

// onProgress hears 0 once headers arrive, then the running byte count.
async function request(path, { onProgress, ...options } = {}) {
  const headers = { Authorization: `Bearer ${token}`, ...options.headers };
  if (
    typeof options.body === "string" &&
    !Object.keys(headers).some((key) => key.toLowerCase() === "content-type")
  )
    headers["Content-Type"] = "application/json";
  const response = await fetch(api(path), {
    ...options,
    signal: options.signal || abort?.signal,
    headers,
  });
  onProgress?.(0);
  if (!response.ok) {
    const detail = (await response.text()).trim();
    const error = new Error(
      response.status === 401
        ? "Token rejected. Lock and unlock with your bridge token."
        : detail || `Request failed (${response.status}).`,
    );
    error.status = response.status;
    throw error;
  }
  if (response.status === 204) return null;
  const body =
    onProgress && response.body
      ? await readText(response.body, onProgress)
      : await response.text();
  return body ? JSON.parse(body) : null;
}

async function readText(stream, onProgress) {
  const reader = stream.getReader(),
    decoder = new TextDecoder();
  let text = "",
    bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    bytes += value.length;
    onProgress(bytes);
    text += decoder.decode(value, { stream: true });
  }
}

function thread(id) {
  let entry = threads.get(id);
  if (!entry) {
    entry = {
      messages: new Map(),
      versions: new Map(),
      cursor: 0,
      before: "",
      fetched: false,
      loading: undefined,
      touched: 0,
    };
    threads.set(id, entry);
    if (threads.size > THREAD_CACHE) {
      const oldest = [...threads.entries()]
        .filter(([key]) => key !== selected)
        .sort((a, b) => a[1].touched - b[1].touched)[0];
      if (oldest) threads.delete(oldest[0]);
    }
  }
  entry.touched = Date.now();
  return entry;
}

function loadThread(id, before = "", { limit = 100, quiet = false } = {}) {
  const entry = thread(id);
  if (entry.loading) return entry.loading;
  const requestGeneration = generation;
  entry.loading = (async () => {
    try {
      const page = await request(
        `/v1/conversations/${encodeURIComponent(id)}/messages?limit=${limit}${
          before ? `&before=${encodeURIComponent(before)}` : ""
        }`,
      );
      if (requestGeneration !== generation || threads.get(id) !== entry) return;
      mergeMessagePage(entry, page);
      if (viewedPreview?.conversationID === id)
        void updateImageViewer(entry.messages.get(viewedPreview.messageID));
      entry.layout = undefined;
      entry.dirtyKeys?.clear();
      entry.layoutVersion = (entry.layoutVersion || 0) + 1;
      if (before || !entry.fetched) entry.before = page.next_before || "";
      entry.fetched = true;
      if (id === selected) {
        if (!quiet) invalidate("thread", "compose");
        scheduleReadReceipt();
      }
    } finally {
      entry.loading = undefined;
    }
  })();
  return entry.loading;
}

let loadingAll, loadingAllGeneration;
// track wraps each request so the loading screen can report on it; it hands
// the request its abort signal and progress callback.
function loadAll({ track = (key, work) => work({}) } = {}) {
  if (loadingAll && loadingAllGeneration === generation) return loadingAll;
  const requestGeneration = (loadingAllGeneration = generation);
  streamAbort?.abort();
  const fetchStep = (key, path) =>
    track(key, (options) => request(path, options));
  const pending = (async () => {
    stopFullHistory();
    const [st, cs, os, hs] = await Promise.all([
      fetchStep("status", "/v1/status"),
      fetchStep("conversations", "/v1/conversations"),
      fetchStep("outbox", "/v1/outbox?confirmed=0"),
      fetchStep("history", "/v1/history").catch((error) => ({ error })),
    ]);
    if (requestGeneration !== generation) return;
    conversations.clear();
    dirtyConversations.clear();
    conversationOrder = undefined;
    listStructureDirty = true;
    for (const conversation of cs.conversations || [])
      conversations.set(conversation.id, conversation);
    conversationCursor = cs.cursor || 0;
    outbox.clear();
    outboxVersions.clear();
    for (const item of os.outbox || []) outbox.set(item.id, item);
    outboxCursor = os.cursor || 0;
    if (!hs.error) {
      historyJobs.clear();
      for (const job of hs.jobs || []) historyJobs.set(job.id, job);
      historyCursor = hs.cursor || 0;
    }
    const cursors = [conversationCursor, outboxCursor];
    if (!hs.error) cursors.push(historyCursor);
    cursor = Math.min(...cursors);
    threads.clear();
    if (selected) {
      thread(selected).fetched = false;
      void loadThread(selected).catch((error) => notice(error.message));
    }
    applyStatus(st);
    if (hs.error) notice(`History status unavailable: ${hs.error.message}`);
    if (!desktop && !pushSynced && $("notify").checked) {
      pushSynced = true;
      void enablePush().catch(() => {});
    }
    if (pendingPairingFromLink) {
      pendingPairingFromLink = false;
      openDialog("pairing-dialog");
    }
    if (
      pendingConversationFromLink &&
      conversations.has(pendingConversationFromLink)
    ) {
      const wanted = pendingConversationFromLink;
      pendingConversationFromLink = "";
      void select(wanted);
    }
    invalidate("status", "list", "thread", "compose", "history");
    maybeSelectCreatedConversation();
  })().finally(() => {
    if (loadingAll === pending) loadingAll = undefined;
  });
  loadingAll = pending;
  return pending;
}

let statusSignature = "";
function applyStatus(next) {
  const nextStatus = next || {};
  const nextSignature = JSON.stringify(nextStatus);
  if (nextSignature === statusSignature && status.state) return;
  statusSignature = nextSignature;
  const previousEpoch = currentSessionEpoch;
  const previousState = providerState;
  const previous = status;
  status = nextStatus;
  if (previous.state) notifyOutage(previous.outage, status.outage);
  providerState = status.state || "offline";
  currentSessionEpoch = status.session_epoch || 0;
  invalidate("status");
  if (
    previousState !== providerState ||
    previousEpoch !== currentSessionEpoch
  ) {
    invalidate("compose");
    if (previousState !== providerState) invalidate("thread");
    scheduleReadReceipt();
  }
  if (previousEpoch && currentSessionEpoch !== previousEpoch)
    void loadAll().catch((error) => notice(error.message));
}

async function pollStatus() {
  if (!token || $("app").hidden || loadingAll) return;
  const requestGeneration = generation;
  try {
    const next = await request("/v1/status");
    if (requestGeneration === generation) applyStatus(next);
  } catch {
    // The stream reconnect path reports connectivity problems.
  }
}

function addReplyRef(replyRefs, targetID, rowKey) {
  let set = replyRefs.get(targetID);
  if (!set) {
    set = new Set();
    replyRefs.set(targetID, set);
  }
  set.add(rowKey);
}

function applyEvent(event) {
  const id = event.id || 0;
  const data = event.data || {};
  switch (event.type) {
    case "conversation":
      if (id > conversationCursor) {
        conversations.set(event.entity_id, data);
        dirtyConversations.add(event.entity_id);
        if (conversationOrder && dirtyConversations.size > 4) {
          conversationOrder = undefined;
          listStructureDirty = true;
        }
        invalidate("list");
        if (event.entity_id === selected) {
          invalidate("thread", "compose");
          scheduleReadReceipt();
        }
        maybeSelectCreatedConversation();
      }
      break;
    case "message": {
      const entry = threads.get(data.conversation_id);
      if (!entry) break;
      const previous = entry.messages.get(event.entity_id);
      if (applyMessageEvent(entry, event)) {
        void updateImageViewer(data);
        entry.layoutVersion = (entry.layoutVersion || 0) + 1;
        const key = `m:${event.entity_id}`;
        const existingRow = entry.layout?.byKey.get(key);
        if (
          existingRow &&
          previous &&
          previous.time === data.time &&
          previous.direction === data.direction &&
          previous.sender_id === data.sender_id
        ) {
          existingRow.message = data;
          if (previous.reply_to !== data.reply_to) {
            if (previous.reply_to)
              entry.layout.replyRefs.get(previous.reply_to)?.delete(key);
            if (data.reply_to)
              addReplyRef(entry.layout.replyRefs, data.reply_to, key);
          }
          (entry.dirtyKeys ??= new Set()).add(key);
          const quoters = entry.layout.replyRefs.get(event.entity_id);
          if (quoters)
            for (const quoterKey of quoters) entry.dirtyKeys.add(quoterKey);
        } else if (
          !previous &&
          entry.layout &&
          entry.layout.day === new Date().toDateString() &&
          entry.layout.outboxVersion ===
            outboxVersionFor(data.conversation_id) &&
          !outbox.size
        ) {
          const appended = appendThreadMessage(entry.layout.rows, data);
          if (appended) {
            for (const row of appended.added) {
              const index = entry.layout.rows.length;
              entry.layout.rows.push(row);
              entry.layout.byKey.set(row.key, row);
              entry.layout.indexByKey.set(row.key, index);
              if (row.kind === "message" && row.message.reply_to)
                addReplyRef(
                  entry.layout.replyRefs,
                  row.message.reply_to,
                  row.key,
                );
            }
            if (appended.updatedPrev) {
              entry.rowHeights?.delete(appended.updatedPrev.key);
              (entry.dirtyKeys ??= new Set()).add(appended.updatedPrev.key);
            }
            buildThreadOffsets(entry);
            if (data.conversation_id === selected) renderedLayout = undefined;
          } else {
            entry.layout = undefined;
            entry.dirtyKeys?.clear();
          }
        } else {
          entry.layout = undefined;
          entry.dirtyKeys?.clear();
        }
        if (data.conversation_id === selected) {
          invalidate("thread", "compose");
          scheduleReadReceipt();
        }
      }
      break;
    }
    case "outbox":
      if (id > outboxCursor) {
        const previous = outbox.get(event.entity_id);
        outbox.set(event.entity_id, data);
        const prevConv =
          previous?.request?.conversation_id || previous?.conversation_id;
        const nextConv = data.request?.conversation_id || data.conversation_id;
        bumpOutboxVersion(prevConv);
        if (nextConv !== prevConv) bumpOutboxVersion(nextConv);
        if (prevConv === selected || nextConv === selected)
          invalidate("thread");
        maybeSelectCreatedConversation();
      }
      break;
    case "history":
      if (id > historyCursor) {
        historyJobs.set(event.entity_id, data);
        invalidate("history", "thread-status");
      }
      break;
    case "typing":
      if (data.active) {
        typingUntil = Date.now() + 5000;
        typingConversation = data.conversation_id || event.entity_id;
      } else typingUntil = 0;
      syncTypingIndicator();
      return;
    default:
      break;
  }
  if (id) cursor = Math.max(cursor, id);
}

async function stream(currentGeneration) {
  const current = () => generation === currentGeneration && !!token;
  while (current()) {
    if (loadingAll) await loadingAll.catch(() => {});
    if (!current()) return;
    const controller = (streamAbort = new AbortController());
    const signal = AbortSignal.any([abort.signal, controller.signal]);
    try {
      const response = await fetch(api(`/v1/stream?after=${cursor}`), {
        signal,
        headers: { Authorization: `Bearer ${token}` },
      });
      if (response.status === 400) {
        await loadAll();
        continue;
      }
      if (!response.ok) throw new Error("Live updates unavailable");
      streamHeard = Date.now();
      const reader = response.body.getReader(),
        decoder = new TextDecoder();
      let live = false;
      const parse = createParser((event) => {
        if (!current() || signal.aborted) return;
        if (event.type === "live") {
          live = true;
          return;
        }
        applyEvent(event);
        if (live && event.type === "message") notifyIncoming(event.data);
      });
      try {
        for (;;) {
          const chunk = await readStreamChunk(reader, controller);
          if (chunk.done) throw new Error("Live connection closed");
          streamHeard = Date.now();
          parse(decoder.decode(chunk.value, { stream: true }));
        }
      } finally {
        await reader.cancel().catch(() => {});
      }
    } catch {
      if (current() && !loadingAll && !controller.restart)
        notice("Live connection interrupted. Reconnecting…");
    }
    if (!current()) return;
    if (!loadingAll && !controller.restart)
      await new Promise((resolve) => setTimeout(resolve, 2000));
  }
}

// --- Conversation list ------------------------------------------------------

const LIST_OVERSCAN = 6;
const listNodes = new Map();
const listNodePool = [];
const seenListIDs = new Set();
const listTopSpacer = el("div", undefined, "list-spacer");
const listBottomSpacer = el("div", undefined, "list-spacer");
let listItems = [];
let listRowHeight = 68;
let listRowHeightMeasured = false;
let listWindowStart = 0,
  listWindowEnd = 0;
let listScrollFrame;
let listRendered = false;
$("conversations").onclick = (event) => {
  const row = event.target.closest?.("button.conversation");
  if (row?.dataset.id) void select(row.dataset.id);
};
$("conversations").addEventListener(
  "scroll",
  () => {
    if (listScrollFrame || !listItems.length) return;
    listScrollFrame = requestAnimationFrame(() => {
      listScrollFrame = undefined;
      mountListWindow();
    });
  },
  { passive: true },
);
if (typeof ResizeObserver === "function")
  new ResizeObserver(() => {
    listRowHeightMeasured = false;
    if (listItems.length) mountListWindow();
  }).observe($("conversations"));
function buildConversationNode(conversation) {
  const node = el("button", undefined, "conversation");
  node.type = "button";
  node.dataset.id = conversation.id;
  node.append(
    el("div", undefined, "avatar"),
    el("span", undefined, "name"),
    el("span", undefined, "time"),
    el("span", undefined, "preview"),
    el("span", undefined, "badge"),
  );
  return node;
}
function fillConversationNode(entry, conversation, now) {
  const node = entry.node;
  node.className = `conversation${conversation.id === selected ? " active" : ""}${
    conversation.unread ? " unread" : ""
  }${conversation.read_only ? " previous-session" : ""}`;
  const [avatar, name, time, preview, badge] = node.children;
  const label = displayName(conversation);
  const avatarKey = `${label}\0${isGroup(conversation)}`;
  if (entry.avatarKey !== avatarKey) {
    fillAvatar(avatar, conversation);
    entry.avatarKey = avatarKey;
  }
  name.textContent = label;
  time.textContent = listTime(conversation.updated, now);
  preview.textContent = previewLine(conversation);
  badge.hidden = !conversation.unread;
}
function conversationSignature(conversation, day) {
  return [
    displayName(conversation),
    previewLine(conversation),
    conversation.updated,
    day,
    conversation.unread,
    conversation.read_only,
    conversation.id === selected,
    conversation.participants?.length,
  ].join("|");
}
function syncConversationEntry(conversation, day, now, freshNodes) {
  let entry = listNodes.get(conversation.id);
  if (!entry) {
    entry = listNodePool.pop() || {
      node: buildConversationNode(conversation),
      signature: "",
      avatarKey: "",
    };
    entry.node.dataset.id = conversation.id;
    entry.signature = "";
    listNodes.set(conversation.id, entry);
    if (freshNodes && !seenListIDs.has(conversation.id))
      freshNodes.push(entry.node);
  }
  const signature = conversationSignature(conversation, day);
  if (entry.signature !== signature) {
    fillConversationNode(entry, conversation, now);
    entry.signature = signature;
  }
  return entry.node;
}
function reconcileChildren(container, desired) {
  let child = container.firstElementChild;
  if (!child || child.classList.contains("list-empty")) {
    const fragment = document.createDocumentFragment();
    for (const node of desired) fragment.append(node);
    container.replaceChildren(fragment);
    return;
  }
  let batch = null;
  const flush = () => {
    if (!batch) return;
    container.insertBefore(batch, child);
    batch = null;
  };
  for (const node of desired) {
    if (child === node) {
      flush();
      child = child.nextElementSibling;
      continue;
    }
    (batch ??= document.createDocumentFragment()).append(node);
  }
  flush();
  while (child) {
    const next = child.nextElementSibling;
    child.remove();
    child = next;
  }
}
function mountListWindow({
  force = false,
  animateReorder = false,
  freshNodes = null,
  now = new Date(),
  day = listRenderedDay || new Date().toDateString(),
} = {}) {
  const container = $("conversations");
  const total = listItems.length;
  if (!total) return;
  const win = virtualWindow(
    total,
    container.scrollTop,
    container.clientHeight || 800,
    listRowHeight,
    LIST_OVERSCAN,
  );
  if (!force && win.start === listWindowStart && win.end === listWindowEnd)
    return;

  // Measure mounted rows before any DOM write so FLIP slides only visible rows.
  let placed;
  if (animateReorder && !stillMotion.matches && presenting && listNodes.size) {
    let changed = win.start !== listWindowStart || win.end !== listWindowEnd;
    if (!changed) {
      let idx = win.start;
      for (
        let child = container.firstElementChild;
        child;
        child = child.nextElementSibling
      ) {
        if (!child.classList.contains("conversation")) continue;
        if (child.dataset.id !== listItems[idx++]?.id) {
          changed = true;
          break;
        }
      }
      if (idx !== win.end) changed = true;
    }
    if (changed) {
      placed = new Map();
      for (const entry of listNodes.values())
        if (entry.node.parentNode === container)
          placed.set(entry.node, entry.node.getBoundingClientRect().top);
    }
  }

  const mounted = new Set();
  for (let i = win.start; i < win.end; i++) mounted.add(listItems[i].id);
  // Release leaving nodes into the pool BEFORE mounting entering rows so
  // scrolling reuses existing DOM elements instead of allocating new ones.
  for (const [id, entry] of listNodes) {
    if (!mounted.has(id)) {
      entry.node.remove();
      listNodes.delete(id);
      if (listNodePool.length < 64) listNodePool.push(entry);
    }
  }
  const visible = [];
  for (let i = win.start; i < win.end; i++)
    visible.push(syncConversationEntry(listItems[i], day, now, freshNodes));
  const desired = [];
  if (win.top > 0) {
    listTopSpacer.style.height = `${win.top}px`;
    desired.push(listTopSpacer);
  }
  for (const node of visible) desired.push(node);
  if (win.bottom > 0) {
    listBottomSpacer.style.height = `${win.bottom}px`;
    desired.push(listBottomSpacer);
  }
  reconcileChildren(container, desired);
  listWindowStart = win.start;
  listWindowEnd = win.end;

  if (!listRowHeightMeasured) {
    const measured = visible[0]?.offsetHeight;
    if (measured > 0) {
      listRowHeightMeasured = true;
      if (Math.abs(measured - listRowHeight) >= 1) {
        listRowHeight = measured;
        if (win.start > 0)
          listTopSpacer.style.height = `${win.start * listRowHeight}px`;
        if (win.end < total)
          listBottomSpacer.style.height = `${(total - win.end) * listRowHeight}px`;
      }
    }
  }
  if (placed?.size) slideRows(placed, container);
}
function renderList() {
  const query = $("search").value;
  const now = new Date();
  const day = now.toDateString();
  const hadDataChange = listStructureDirty || dirtyConversations.size > 0;
  if (
    listRendered &&
    !hadDataChange &&
    query === lastListQuery &&
    day === listRenderedDay
  ) {
    if (renderedSelected !== selected) {
      for (const id of [renderedSelected, selected]) {
        if (!id) continue;
        const entry = listNodes.get(id);
        const conversation = conversations.get(id);
        if (entry && conversation) {
          entry.node.classList.toggle("active", id === selected);
          entry.signature = conversationSignature(conversation, day);
        }
      }
      renderedSelected = selected;
    }
    return;
  }
  if (!conversationOrder) {
    conversationOrder = sortConversations(conversations.values());
  } else if (dirtyConversations.size) {
    for (const id of dirtyConversations) {
      const conversation = conversations.get(id);
      if (conversation)
        conversationOrder = upsertConversationOrder(
          conversationOrder,
          conversation,
        );
    }
  }
  if (hadDataChange && $("switcher-dialog").open)
    renderSwitcher({ preserveActive: true });
  const queryChanged = query !== lastListQuery;
  const fullReplace = listStructureDirty || queryChanged;
  const prevNeedle = lastListQuery.trim().toLowerCase();
  const nextNeedle = query.trim().toLowerCase();
  const canNarrow =
    !hadDataChange &&
    listRendered &&
    prevNeedle &&
    nextNeedle.startsWith(prevNeedle);
  const items = filterConversations(
    canNarrow ? listItems : conversationOrder,
    query,
  );
  const container = $("conversations");
  listItems = items;
  container.dataset.count = String(items.length);
  if (queryChanged) container.scrollTop = 0;

  dirtyConversations.clear();
  listStructureDirty = false;
  renderedSelected = selected;
  listRenderedDay = day;
  if (hadDataChange || !listRendered) reportUnread();
  lastListQuery = query;

  if (!items.length) {
    for (const entry of listNodes.values()) {
      entry.node.remove();
      if (listNodePool.length < 64) listNodePool.push(entry);
    }
    listNodes.clear();
    listWindowStart = 0;
    listWindowEnd = 0;
    container.replaceChildren(
      el(
        "p",
        conversations.size
          ? "No conversations match."
          : "No conversations yet.",
        "list-empty",
      ),
    );
    if (hadDataChange || !listRendered)
      for (const id of conversations.keys()) seenListIDs.add(id);
    listRendered = true;
    return;
  }

  const freshNodes = listRendered && !fullReplace ? [] : null;
  mountListWindow({
    force: true,
    animateReorder: !fullReplace && listRendered,
    freshNodes,
    now,
    day,
  });
  if (hadDataChange || !listRendered)
    for (const id of conversations.keys()) seenListIDs.add(id);
  if (freshNodes?.length) for (const node of freshNodes) animateIn(node);
  listRendered = true;
}

let reportedUnread = -1;
function reportUnread() {
  if (!desktop) return;
  let count = 0;
  for (const conversation of conversations.values())
    if (conversation.unread && !conversation.read_only) count++;
  if (count === reportedUnread) return;
  reportedUnread = count;
  void desktop("set_unread", { count }).catch(() => {});
}

// --- Thread -----------------------------------------------------------------

const MEDIA_PREVIEWS = "img.preview, audio.preview, video.preview";
// Media stays loaded for rows scrolled out of the thread up to this many bytes.
const PREVIEW_CACHE_BYTES = 64 * 1024 * 1024;
const previewCache = new Map();
const resolvedPreviews = new Map();
const imageSizes = new Map();
let previewAbort = new AbortController();
let viewedPreview;
const previewObserver =
  typeof IntersectionObserver === "function"
    ? new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (!entry.isIntersecting || !entry.target.isConnected) continue;
            previewObserver.unobserve(entry.target);
            loadPreview(entry.target);
          }
        },
        { root: $("messages"), rootMargin: "200px 0px" },
      )
    : null;
function clearPreviews() {
  previewObserver?.disconnect();
  previewAbort.abort();
  previewAbort = new AbortController();
  for (const pending of previewCache.values())
    pending.then((url) => URL.revokeObjectURL(url)).catch(() => {});
  previewCache.clear();
  resolvedPreviews.clear();
  imageSizes.clear();
}
// Moves the preview to the end of the map, which is ordered by last use.
function loadedPreview(id) {
  const preview = resolvedPreviews.get(id);
  if (!preview) return undefined;
  resolvedPreviews.delete(id);
  resolvedPreviews.set(id, preview);
  return preview.url;
}
function trimPreviews(incoming) {
  let total = incoming;
  for (const { size } of resolvedPreviews.values()) total += size;
  if (total <= PREVIEW_CACHE_BYTES) return;
  const used = new Set([viewedPreview?.fullID]);
  for (const media of $("rows").querySelectorAll(MEDIA_PREVIEWS))
    used.add(media.dataset.attachmentId);
  for (const [id, { url, size }] of resolvedPreviews) {
    if (used.has(id) || $("image-viewer").src === url) continue;
    URL.revokeObjectURL(url);
    resolvedPreviews.delete(id);
    previewCache.delete(id);
    total -= size;
    if (total <= PREVIEW_CACHE_BYTES) return;
  }
}
function unobservePreviews(node) {
  for (const media of node.querySelectorAll(MEDIA_PREVIEWS))
    previewObserver?.unobserve(media);
}
// Moving the element within one task keeps it playing.
function keepPlayback(from, to) {
  for (const old of from.querySelectorAll("audio.preview, video.preview")) {
    if (!old.currentTime) continue;
    for (const media of to.querySelectorAll(old.tagName)) {
      if (media.dataset.attachmentId !== old.dataset.attachmentId) continue;
      if (old.tagName === "VIDEO")
        media.parentElement.style.containIntrinsicSize =
          old.parentElement.style.containIntrinsicSize;
      media.replaceWith(old);
    }
  }
}
function previewURL(id, mime) {
  let pending = previewCache.get(id);
  if (!pending) {
    pending = fetch(api(`/v1/attachments/${encodeURIComponent(id)}`), {
      signal: previewAbort.signal,
      headers: { Authorization: `Bearer ${token}` },
    })
      .then(async (response) => {
        if (!response.ok) throw new Error("preview unavailable");
        let blob = await response.blob();
        if (desktop && mime?.startsWith("video/")) {
          const { interleaveMP4 } = await import("/mp4.mjs");
          blob = interleaveMP4(await blob.arrayBuffer()) || blob;
        }
        const url = URL.createObjectURL(
          mime && blob.type !== mime ? new Blob([blob], { type: mime }) : blob,
        );
        if (previewCache.get(id) === pending) {
          trimPreviews(blob.size);
          resolvedPreviews.set(id, { url, size: blob.size });
        }
        return url;
      })
      .catch((error) => {
        if (previewCache.get(id) === pending) previewCache.delete(id);
        throw error;
      });
    previewCache.set(id, pending);
  }
  return pending;
}
async function loadPreview(media) {
  const signal = previewAbort.signal;
  try {
    const url = await previewURL(
      media.dataset.attachmentId,
      media.dataset.mime,
    );
    if (signal.aborted || !media.isConnected) return;
    media.src = url;
  } catch {
    if (signal.aborted || !media.isConnected) return;
    if (media.tagName === "AUDIO") media.remove();
    else media.dispatchEvent(new Event("error"));
  }
}
async function downloadAttachment(attachment) {
  const response = await fetch(
    api(`/v1/attachments/${encodeURIComponent(attachment.id)}`),
    { signal: abort.signal, headers: { Authorization: `Bearer ${token}` } },
  );
  if (!response.ok)
    throw new Error(
      "Attachment unavailable. It may require the phone or exceed 20 MiB.",
    );
  const name = attachment.name || "attachment";
  const blob = new Blob([await response.blob()], {
    type: attachment.mime || "",
  });
  if (
    desktop &&
    (await desktop("save_file", await blob.arrayBuffer(), {
      headers: { "file-name": encodeURIComponent(name) },
    }))
  )
    return;
  const url = URL.createObjectURL(blob);
  const link = el("a");
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
function renderAttachment(message, index, readOnly) {
  const attachment = message.attachments[index];
  if (attachment.available && attachment.mime?.startsWith("image/")) {
    const bubble = el("div", undefined, "bubble media");
    const img = el("img", undefined, "preview");
    img.alt = attachment.name || "Image attachment";
    img.loading = "lazy";
    img.decoding = "async";
    img.dataset.attachmentId = attachment.id;
    img.dataset.mime = attachment.mime;
    rowData.set(img, { message, index, readOnly });
    img.onerror = () =>
      bubble.replaceWith(renderFileAttachment(attachment, readOnly));
    img.onload = () => {
      imageSizes.set(attachment.id, [img.naturalWidth, img.naturalHeight]);
      img.style.width = img.style.aspectRatio = "";
    };
    bubble.append(img);
    const cached = loadedPreview(attachment.id);
    // Hold the space of an image that has to load again, or the thread jumps.
    const size = !cached && imageSizes.get(attachment.id);
    if (size) {
      const [width, height] = size;
      img.style.width = `${Math.min(width, (360 * width) / height)}px`;
      img.style.aspectRatio = `${width} / ${height}`;
    }
    if (cached) img.src = cached;
    else if (previewObserver) previewObserver.observe(img);
    else void loadPreview(img);
    return bubble;
  }
  // Until the phone uploads a video, its preview is only a still thumbnail.
  if (
    attachment.available &&
    !attachment.preview &&
    attachment.mime?.startsWith("video/")
  )
    return renderVideo(attachment, readOnly);
  return renderFileAttachment(attachment, readOnly);
}
function previewPlayer(tag, attachment) {
  const media = el(tag, undefined, "preview");
  media.controls = true;
  media.preload = "metadata";
  media.dataset.attachmentId = attachment.id;
  media.dataset.mime = attachment.mime;
  if (desktop) refreshPlaybackControls(media);
  return media;
}
function renderVideo(attachment, readOnly) {
  const bubble = el("div", undefined, "bubble media");
  const video = previewPlayer("video", attachment);
  video.playsInline = true;
  video.setAttribute("aria-label", attachment.name || "Video attachment");
  const showFile = () =>
    video
      .closest(".bubble")
      ?.replaceWith(renderFileAttachment(attachment, readOnly));
  video.onerror = showFile;
  // Fit 360px by width alone: a height limit would letterbox tall videos that
  // hit the minimum width.
  video.onresize = () => {
    const { videoWidth, videoHeight } = video;
    if (videoHeight)
      video.style.width = `${Math.min(videoWidth, (360 * videoWidth) / videoHeight)}px`;
  };
  // WebKitGTK can paint the first frame before applying the video's rotation,
  // leaving it sideways and squashed. A tiny seek repaints it.
  if (desktop)
    video.addEventListener(
      "loadeddata",
      () => {
        if (video.paused && !video.currentTime) video.currentTime = 0.001;
      },
      { once: true },
    );
  // An unsupported video codec can still load as sound without a picture.
  video.onloadedmetadata = () => {
    if (!video.videoWidth) showFile();
  };
  const overlay = el("div", undefined, "video-overlay");
  overlay.append(downloadButton(attachment));
  bubble.append(video, overlay);
  // Fullscreen takes the video out of flow. Keep the thread from shrinking.
  new ResizeObserver(([{ contentRect }]) => {
    const { width, height } = contentRect;
    if (width && height && !bubble.contains(document.fullscreenElement))
      bubble.style.containIntrinsicSize = `${width}px ${height}px`;
  }).observe(bubble);
  const cached = loadedPreview(attachment.id);
  if (cached) video.src = cached;
  else if (previewObserver) previewObserver.observe(video);
  else void loadPreview(video);
  return bubble;
}
function downloadButton(attachment) {
  const download = button(undefined, "icon-button", async () => {
    download.disabled = true;
    try {
      await downloadAttachment(attachment);
    } catch (error) {
      notice(error.message);
    } finally {
      download.disabled = false;
    }
  });
  download.setAttribute("aria-label", "Download");
  download.append(icon("download"));
  return download;
}
function requestFullMedia(id) {
  return request(`/v1/attachments/${encodeURIComponent(id)}/request`, {
    method: "POST",
  });
}
function renderFileAttachment(attachment, readOnly) {
  const playable =
    attachment.available && /^audio\//.test(attachment.mime || "");
  const node = el(
    "div",
    undefined,
    playable ? "attachment audio" : "attachment",
  );
  const info = el("div", undefined, "file-info");
  info.append(
    el("strong", attachment.name || "Attachment"),
    el(
      "span",
      `${formatSize(attachment.size || 0)}${attachment.preview ? " · Preview" : ""}${
        attachment.available ? "" : " · On phone"
      }`,
    ),
  );
  if (playable) {
    const audio = previewPlayer("audio", attachment);
    info.append(audio);
    const cached = loadedPreview(attachment.id);
    if (cached) audio.src = cached;
    else if (previewObserver) previewObserver.observe(audio);
    else void loadPreview(audio);
  }
  node.append(icon(playable ? "mic" : "file"), info);
  if (attachment.available) node.append(downloadButton(attachment));
  if (attachment.requestable && !readOnly) {
    const requestButton = button("Get from phone", "request", async () => {
      requestButton.disabled = true;
      try {
        await requestFullMedia(attachment.id);
        notice("Requested. The message updates when the phone uploads it.");
      } catch (error) {
        notice(error.message);
        requestButton.disabled = false;
      }
    });
    info.append(el("br"), requestButton);
  }
  return node;
}
function imageStatus(text) {
  const label = $("image-status");
  label.textContent = text;
  label.hidden = !text;
}
function showImage(img, message, index, readOnly) {
  const attachment = message.attachments[index];
  const viewer = $("image-viewer");
  viewer.src = img.src;
  viewer.alt = img.alt;
  imageStatus(attachment.preview ? "Preview" : "");
  $("image-dialog").showModal();
  if (!attachment.requestable || readOnly) return;
  const preview = {
    conversationID: message.conversation_id,
    messageID: message.id,
    attachments: message.attachments,
    index,
  };
  viewedPreview = preview;
  imageStatus("Getting full image from phone…");
  preview.timer = setTimeout(() => {
    if (viewedPreview === preview && $("image-dialog").open)
      imageStatus("Preview · Still waiting for the full image");
  }, 30000);
  void updateImageViewer(
    storedMessage(preview.conversationID, preview.messageID),
  );
  if (preview.fullID) return;
  void requestFullMedia(attachment.id).catch((error) => {
    if (viewedPreview !== preview || preview.fullID || !$("image-dialog").open)
      return;
    clearTimeout(preview.timer);
    imageStatus(`Preview · ${error.message}`);
  });
}
async function updateImageViewer(message) {
  const preview = viewedPreview;
  if (
    !preview ||
    message?.id !== preview.messageID ||
    message.conversation_id !== preview.conversationID ||
    !$("image-dialog").open
  )
    return;
  if (message.deleted) {
    $("image-dialog").close();
    return;
  }
  if (preview.fullID) return;
  const full = fullImageFor(
    message.attachments || [],
    preview.attachments,
    preview.index,
  );
  if (!full) return;
  preview.fullID = full.id;
  clearTimeout(preview.timer);
  imageStatus("Loading full image…");
  try {
    const img = new Image();
    img.src = await previewURL(full.id, full.mime);
    await img.decode();
    if (viewedPreview !== preview || !$("image-dialog").open) return;
    $("image-viewer").src = img.src;
    imageStatus("");
  } catch {
    if (viewedPreview === preview && $("image-dialog").open)
      imageStatus("Preview · Could not load full image");
  }
}
// The desktop window has no new-window handler, so WebKitGTK silently drops
// target="_blank" and window.open. There the shell opens the link instead.
function openExternal(url) {
  if (desktop && /^https?:/i.test(url)) {
    void desktop("open_external", { url }).catch(() => {});
    return;
  }
  window.open(url, "_blank", "noopener");
}
function appendHighlighted(parent, text, query) {
  if (!query) {
    if (text) parent.append(text);
    return;
  }
  for (const run of highlightRuns(text, query))
    parent.append(run.match ? el("mark", run.text) : run.text);
}
function appendMatchedPositions(parent, text, positions) {
  if (!positions?.length) {
    if (text) parent.append(text);
    return;
  }
  for (const run of highlightPositions(text, positions))
    parent.append(run.match ? el("mark", run.text) : run.text);
}
function textBubble(text, extraClass = "", options = {}) {
  const opts = typeof options === "string" ? { highlight: options } : options;
  const highlight = opts.highlight || "";
  const bubble = el(
    "div",
    undefined,
    extraClass ? `bubble ${extraClass}` : "bubble",
  );
  const paragraph = el("p");
  const source = String(text || "");
  if (
    !highlight &&
    source &&
    (!source.includes("@") || (!opts.mentions?.length && !opts.conversation)) &&
    !URL_HINT.test(source)
  ) {
    paragraph.textContent = source;
    bubble.append(paragraph);
    return bubble;
  }
  for (const segment of linkify(source, opts)) {
    if (segment.href) {
      const link = el("a");
      appendHighlighted(link, segment.text, highlight);
      link.href = segment.href;
      link.target = "_blank";
      link.rel = "noreferrer noopener";
      paragraph.append(link);
      continue;
    }
    if (segment.mention) {
      const span = el(
        "span",
        undefined,
        `mention${segment.mention.is_me ? " me" : ""}`,
      );
      appendHighlighted(span, segment.text, highlight);
      paragraph.append(span);
      continue;
    }
    appendHighlighted(paragraph, segment.text, highlight);
  }
  bubble.append(paragraph);
  return bubble;
}
function reactionKey(conversationID, messageID, emoji, remove = false) {
  return [conversationID, messageID, emoji, remove].join("|");
}
function readRecentReactions() {
  try {
    const stored = JSON.parse(localStorage.getItem(RECENT_REACTIONS) || "[]");
    return Array.isArray(stored)
      ? stored.filter((emoji) => typeof emoji === "string" && emoji)
      : [];
  } catch {
    return [];
  }
}
let savedReactions = readRecentReactions();
let quickReactionEmojis;
function recentReactions() {
  return savedReactions;
}
window.addEventListener("storage", (event) => {
  if (event.key !== RECENT_REACTIONS && event.key !== null) return;
  savedReactions = readRecentReactions();
  quickReactionEmojis = undefined;
  invalidate("thread");
});
function rememberReaction(emoji) {
  const recents = [
    emoji,
    ...recentReactions().filter((recent) => recent !== emoji),
  ].slice(0, 24);
  savedReactions = recents;
  quickReactionEmojis = undefined;
  try {
    localStorage.setItem(RECENT_REACTIONS, JSON.stringify(recents));
  } catch {
    // A browser that refuses storage just loses the recents list.
  }
}
// The quick row keeps what this browser reaches for, padded with the defaults.
function quickReactions() {
  return (quickReactionEmojis ??= [
    ...new Set([...recentReactions(), ...DEFAULT_REACTIONS]),
  ].slice(0, QUICK_REACTIONS));
}
const rowData = new WeakMap();
let reactionPickerTemplate, replyActionTemplate;
function reactionPicker() {
  if (!reactionPickerTemplate) {
    const picker = el("details", undefined, "react");
    const summary = el("summary");
    summary.setAttribute("aria-label", "Add reaction");
    summary.append(icon("emoji"));
    picker.append(summary);
    reactionPickerTemplate = picker;
  }
  return reactionPickerTemplate.cloneNode(true);
}
function replyActionButton() {
  if (!replyActionTemplate) {
    const reply = el("button", undefined, "reply-action");
    reply.type = "button";
    reply.append(icon("reply"));
    reply.title = "Reply";
    reply.setAttribute("aria-label", "Reply");
    replyActionTemplate = reply;
  }
  return replyActionTemplate.cloneNode(true);
}
const ensureBubbleTitle = (event) => {
  const bubble = event.target?.closest?.(".bubble");
  if (!bubble || bubble.title || !bubble.dataset.time) return;
  bubble.title = new Date(bubble.dataset.time).toLocaleString();
};
$("rows").addEventListener("mouseover", ensureBubbleTitle);
$("rows").addEventListener("focusin", ensureBubbleTitle);
$("rows").addEventListener(
  "toggle",
  (event) => {
    const picker = event.target;
    if (!picker?.classList?.contains("react")) return;
    const rowNode = picker.closest(".row");
    rowNode?.classList.toggle("react-open", picker.open);
    if (!picker.open || picker.childElementCount > 1) return;
    const messageID = rowData.get(rowNode)?.message?.id;
    if (!messageID) return;
    const choices = el("div", undefined, "react-choices");
    for (const emoji of quickReactions()) {
      const choice = button(emoji, undefined, () => {
        picker.open = false;
        void startReaction(messageID, emoji);
      });
      choice.setAttribute("aria-label", `React ${emoji}`);
      choices.append(choice);
    }
    const more = button(undefined, "react-more", () => {
      picker.open = false;
      void openEmojiPicker(messageID);
    });
    more.append(icon("search"));
    more.title = "Search all emoji";
    more.setAttribute("aria-label", "Search all emoji");
    choices.append(more);
    picker.append(choices);
  },
  true,
);
$("rows").addEventListener("click", (event) => {
  const target = event.target;
  const reply = target.closest?.(".reply-action");
  if (reply) {
    const message = rowData.get(reply.closest(".row"))?.message;
    if (message) startReply(message);
    return;
  }
  const quote = target.closest?.("button.quote");
  if (quote && !quote.disabled && quote.dataset.targetId) {
    jumpToMessage(quote.dataset.targetId);
    return;
  }
  const chip = target.closest?.("button.reaction.mine");
  if (chip) {
    const messageID = rowData.get(chip.closest(".row"))?.message?.id;
    if (messageID && chip.dataset.emoji)
      void startReaction(messageID, chip.dataset.emoji, true);
    return;
  }
  const img = target.closest?.("img.preview");
  if (img && img.naturalWidth) {
    const info = rowData.get(img);
    if (info) showImage(img, info.message, info.index, info.readOnly);
  }
});
function pendingReactionRows(message) {
  const rows = [];
  for (const [key, pending] of pendingReactions) {
    if (
      pending.conversationID !== selected ||
      pending.request.body.message_id !== message.id
    )
      continue;
    const row = el("div", undefined, "pending-reaction");
    row.append(
      el(
        "span",
        `${pending.request.body.emoji} ${
          pending.request.body.remove ? "removal" : "reaction"
        } not acknowledged.`,
      ),
      button("Retry", undefined, () => void submitReaction(key)),
      button("Discard", undefined, () => {
        pendingReactions.delete(key);
        invalidate("thread");
      }),
    );
    for (const control of row.querySelectorAll("button"))
      control.disabled = pending.sending;
    rows.push(row);
  }
  return rows;
}
function storedMessage(conversationID, id) {
  return threads.get(conversationID)?.messages.get(id);
}
function quoteSignature(id, conversation) {
  if (!id) return "";
  const target = storedMessage(conversation.id, id);
  return `${quoteAuthor(target, conversation)}\n${quoteSnippet(target)}`;
}
function quoteNode(id, conversation) {
  const target = storedMessage(conversation.id, id);
  const node = el("button", undefined, "quote");
  node.type = "button";
  node.dataset.targetId = id;
  const author = quoteAuthor(target, conversation);
  if (author) node.append(el("span", author, "quote-author"));
  node.append(el("span", quoteSnippet(target), "quote-text"));
  node.disabled = !target;
  if (target) node.title = "Show the original message";
  return node;
}
function jumpToMessage(id) {
  const node = ensureMessageMounted(id);
  if (!node) return;
  node.scrollIntoView({
    block: "center",
    behavior: stillMotion.matches ? "auto" : "smooth",
  });
  node.classList.remove("flash");
  requestAnimationFrame(() => node.classList.add("flash"));
}
function startReply(message) {
  if (!selected || pendingSends.has(selected)) return;
  replyTargets.set(selected, message.id);
  invalidate("compose");
  $("text").focus();
}
// The message a send from the open conversation would reply to, if it can
// still take one.
function replyTarget() {
  const id = replyTargets.get(selected);
  const target = id && storedMessage(selected, id);
  return target && !target.deleted && !target.read_only ? target : undefined;
}
function buildMessageRow(row, conversation) {
  const message = row.message;
  const direction =
    message.direction === "outgoing" || message.direction === "incoming"
      ? message.direction
      : "system";
  const node = el(
    "div",
    undefined,
    `row ${direction}${row.first ? " first" : ""}${row.last ? " last" : ""}`,
  );
  rowData.set(node, { message });
  if (direction === "incoming" && row.first && isGroup(conversation)) {
    const sender = participantByID(conversation, message.sender_id);
    if (sender) node.append(el("div", sender.name || sender.address, "sender"));
  }
  if (message.reply_to && !message.deleted)
    node.append(quoteNode(message.reply_to, conversation));
  const line = el("div", undefined, "bubble-line");
  const bubbles = el("div", undefined, "bubbles");
  const attachments = message.deleted ? [] : message.attachments || [];
  const readOnly = message.read_only || conversation.read_only;
  const bubbleClass = `${message.read_only ? "previous-session" : ""}${
    message.deleted ? " deleted" : ""
  }`.trim();
  if (message.deleted)
    bubbles.append(textBubble("Message deleted", bubbleClass));
  else if (message.text || message.subject || !attachments.length) {
    const highlight = findHighlight(message);
    const bubble = textBubble(
      message.text || (attachments.length ? "" : "Message content unavailable"),
      bubbleClass,
      {
        highlight,
        ...(message.text
          ? { mentions: message.mentions, conversation }
          : undefined),
      },
    );
    if (message.subject) {
      const subject = el("strong", undefined, "subject");
      appendHighlighted(subject, message.subject, highlight);
      bubble.prepend(subject);
    }
    bubbles.append(bubble);
  }
  for (let index = 0; index < attachments.length; index++)
    bubbles.append(renderAttachment(message, index, message.read_only));
  if (message.time)
    // A tooltip would cover a video's controls.
    for (const bubble of bubbles.children)
      if (!bubble.querySelector("video")) bubble.dataset.time = message.time;
  line.append(bubbles);
  if (!message.deleted && !readOnly && direction !== "system")
    line.append(reactionPicker(), replyActionButton());
  node.append(line);
  if (message.reactions?.length) {
    const reactions = el("div", undefined, "reactions");
    for (const reaction of message.reactions) {
      const count = reaction.participants?.length || 0;
      const label = `${reaction.emoji}${count > 1 ? ` ${count}` : ""}`;
      const mine = reactedByMe(reaction, conversation);
      const title = reactionTitle(reaction, conversation);
      // Only a reaction of your own can be taken back, so everything else
      // stays a plain chip that still names who reacted on hover.
      const chip =
        readOnly || !mine
          ? el("span", label, "reaction")
          : el("button", label, "reaction mine");
      if (chip.tagName === "BUTTON") {
        chip.type = "button";
        chip.dataset.emoji = reaction.emoji;
      }
      chip.title = title;
      chip.setAttribute(
        "aria-label",
        mine && !readOnly ? `Remove your reaction · ${title}` : title,
      );
      reactions.append(chip);
    }
    node.append(reactions);
  }
  if (pendingReactions.size) node.append(...pendingReactionRows(message));
  const meta = [];
  let failed = false;
  if (message.read_only) meta.push("Previous pairing · read only");
  if (direction === "outgoing" && row.last) {
    const status = messageStatus(message.status);
    if (status.label) {
      meta.push(status.label);
      failed = status.error;
    }
  }
  if (meta.length)
    node.append(el("div", meta.join(" · "), `meta${failed ? " error" : ""}`));
  return node;
}
function buildOutboxRow(row, conversation) {
  const item = row.item;
  const kind = item.request?.kind;
  const status = outboxStatus(item, providerState === "connected");
  const node = el(
    "div",
    undefined,
    `row ${kind === "reaction" ? "system" : "outgoing"}${row.first ? " first" : ""}${
      row.last ? " last" : ""
    }`,
  );
  if (item.request?.reply_to && conversation)
    node.append(quoteNode(item.request.reply_to, conversation));
  const line = el("div", undefined, "bubble-line");
  const bubbles = el("div", undefined, "bubbles");
  const text = outboxText(item);
  const count = outboxAttachmentCount(item);
  if (text || !count)
    bubbles.append(
      textBubble(
        text || "Message",
        "",
        text ? { mentions: item.request?.mentions, conversation } : undefined,
      ),
    );
  if (count)
    bubbles.append(textBubble(`${count} attachment${count === 1 ? "" : "s"}`));
  if (item.created)
    for (const bubble of bubbles.children) bubble.dataset.time = item.created;
  line.append(bubbles);
  node.append(line);
  const meta = el(
    "div",
    `${item.session_epoch !== currentSessionEpoch ? "Previous pairing · " : ""}${status.label}`,
    `meta${status.error ? " error" : ""}`,
  );
  // The bridge's own words about the send stay available without spending a
  // line of the thread on them.
  if (item.detail) meta.title = item.detail;
  if (item.state === "queued")
    meta.append(
      button("Cancel", undefined, async () => {
        try {
          await request(`/v1/outbox/${encodeURIComponent(item.id)}/cancel`, {
            method: "POST",
          });
        } catch (error) {
          notice(error.message);
        }
      }),
    );
  node.append(meta);
  return node;
}

const ROW_GAP = 2;
const ROW_FIRST_MARGIN = 8;
const THREAD_OVERSCAN_PX = 450;
const EMPTY_OUTBOX = Object.freeze([]);
const threadNodes = new Map();
const threadTopSpacer = el("div", undefined, "thread-spacer");
const threadBottomSpacer = el("div", undefined, "thread-spacer");
let threadNodesFor = "";
let threadWindowStart = 0,
  threadWindowEnd = 0,
  threadWindowLayout,
  threadScrollFrame,
  threadRenderState,
  threadLastWidth = 0,
  pinnedThreadHeight,
  threadMaxScrollTop;
let threadHeaderConversation,
  threadHeaderSignature,
  threadContextConversation,
  threadContextReactions,
  threadContextValue,
  renderedLayout,
  renderedContext;
let preserveScroll = false;
let threadSwitching = false;
let fullHistory;
let bulkRows = false;

function scheduleThreadWindow() {
  if (threadScrollFrame || !threadRenderState) return;
  threadScrollFrame = requestAnimationFrame(() => {
    threadScrollFrame = undefined;
    mountThreadWindow();
  });
}
function threadAtBottom(container) {
  // Fullscreen can clamp scrollTop at an intermediate window size before
  // ResizeObserver reports the new viewport.
  if (pinnedThreadHeight && pinnedThreadHeight !== container.clientHeight)
    return true;
  const max = container.scrollHeight - container.clientHeight;
  return Math.min(threadMaxScrollTop ?? max, max) - container.scrollTop <= 1;
}
$("messages").addEventListener("scroll", scheduleThreadWindow, {
  passive: true,
});
if (typeof ResizeObserver === "function") {
  new ResizeObserver(([{ contentRect }]) => {
    if (!threadRenderState) return;
    const container = $("messages");
    const atBottom = threadAtBottom(container);
    const width = Math.round(contentRect.width);
    const widthChanged =
      threadLastWidth > 0 && Math.abs(width - threadLastWidth) >= 2;
    threadLastWidth = width;
    mountThreadWindow({ force: widthChanged, atBottom });
    threadMaxScrollTop = container.scrollHeight - container.clientHeight;
  }).observe($("messages"));
  new ResizeObserver(() => {
    const container = $("messages");
    const maxScrollTop = container.scrollHeight - container.clientHeight;
    if (
      !container.clientHeight ||
      !threadRenderState ||
      threadNodesFor !== selected ||
      threadWindowLayout !== threadRenderState.entry.layout ||
      maxScrollTop === threadMaxScrollTop
    )
      return;
    measureThreadWindow(container.scrollTop, threadAtBottom(container), true);
  }).observe($("rows"));
}

function rowStride(row, measuredHeight) {
  return (
    measuredHeight +
    (row.kind !== "divider" && row.first ? ROW_FIRST_MARGIN : 0) +
    ROW_GAP
  );
}
function buildThreadOffsets(entry) {
  const rows = entry.layout?.rows || [];
  const heights = (entry.rowHeights ??= new Map());
  const offsets = new Float64Array(rows.length + 1);
  let y = 0;
  for (let i = 0; i < rows.length; i++) {
    offsets[i] = y;
    const row = rows[i];
    y += heights.get(row.key) ?? rowHeightEstimate(row);
  }
  offsets[rows.length] = y;
  entry.offsets = offsets;
  entry.totalHeight = y;
}
function ensureMessageMounted(id) {
  const key = `m:${id}`;
  const existing = threadNodes.get(key)?.node;
  if (existing) return existing;
  const entry = threads.get(selected);
  const index = entry?.layout?.indexByKey?.get(key);
  if (index === undefined || !entry.offsets || !threadRenderState)
    return undefined;
  const container = $("messages");
  const rowTop = $("rows").offsetTop + entry.offsets[index];
  const rowHeight = entry.offsets[index + 1] - entry.offsets[index];
  container.scrollTop = Math.max(
    0,
    rowTop - (container.clientHeight - rowHeight) / 2,
  );
  mountThreadWindow({ force: true, atBottom: false });
  return threadNodes.get(key)?.node;
}
function mountThreadWindow({
  force = false,
  atBottom,
  replacing = null,
  bulk = false,
} = {}) {
  if (!threadRenderState || threadNodesFor !== selected) return;
  const { entry, conversation, context, pending } = threadRenderState;
  const rows = entry.layout?.rows;
  if (!rows?.length) return;
  if (!entry.offsets || entry.offsets.length !== rows.length + 1)
    buildThreadOffsets(entry);
  const container = $("messages");
  const rowsNode = $("rows");
  const scrollTop = container.scrollTop;
  const viewHeight = container.clientHeight || 800;
  atBottom ??= threadAtBottom(container);
  const targetScrollTop = atBottom
    ? Math.max(0, entry.totalHeight - viewHeight)
    : Math.max(0, scrollTop - rowsNode.offsetTop);
  const win = variableVirtualWindow(
    entry.offsets,
    entry.totalHeight,
    targetScrollTop,
    viewHeight,
    THREAD_OVERSCAN_PX,
  );
  if (atBottom) {
    win.end = rows.length;
    win.bottom = 0;
  }
  if (
    !force &&
    win.start === threadWindowStart &&
    win.end === threadWindowEnd &&
    threadWindowLayout === entry.layout
  ) {
    pinnedThreadHeight = atBottom ? viewHeight : undefined;
    if (atBottom) container.scrollTop = container.scrollHeight;
    return;
  }

  const mounted = new Set();
  const visible = [];
  for (let i = win.start; i < win.end; i++) {
    const row = rows[i];
    mounted.add(row.key);
    const signature = rowSignature(row, conversation, pending);
    let cached = threadNodes.get(row.key);
    const fresh = !cached;
    if (
      !cached ||
      cached.signature !== signature ||
      (row.kind !== "divider" && cached.context !== context) ||
      (row.kind === "message" && cached.message !== row.message)
    ) {
      const node =
        row.kind === "divider"
          ? el("div", row.label, "divider")
          : row.kind === "message"
            ? buildMessageRow(row, conversation)
            : buildOutboxRow(row, conversation);
      if (cached) {
        unobservePreviews(cached.node);
        cached.node.replaceWith(node);
        keepPlayback(cached.node, node);
        entry.rowHeights?.delete(row.key);
      }
      cached = { node, signature, context, message: row.message };
      threadNodes.set(row.key, cached);
      if (
        fresh &&
        force &&
        replacing &&
        !threadSwitching &&
        !bulk &&
        !(row.kind === "message" && replacing.has(row.message.id))
      )
        animateIn(node);
    }
    visible.push(cached.node);
  }
  for (const [key, cached] of threadNodes) {
    if (!mounted.has(key)) {
      unobservePreviews(cached.node);
      cached.node.remove();
      threadNodes.delete(key);
    }
  }
  const desired = [];
  if (win.top > 0) {
    threadTopSpacer.style.height = `${Math.max(0, win.top - ROW_GAP)}px`;
    desired.push(threadTopSpacer);
  }
  for (const node of visible) desired.push(node);
  if (win.bottom > 0) {
    threadBottomSpacer.style.height = `${Math.max(0, win.bottom - ROW_GAP)}px`;
    desired.push(threadBottomSpacer);
  }
  if (
    !rowsNode.firstElementChild ||
    rowsNode.firstElementChild.classList.contains("skeleton") ||
    rowsNode.firstElementChild.classList.contains("thread-empty")
  ) {
    const fragment = document.createDocumentFragment();
    for (const node of desired) fragment.append(node);
    rowsNode.replaceChildren(fragment);
  } else {
    reconcileChildren(rowsNode, desired);
  }
  threadWindowStart = win.start;
  threadWindowEnd = win.end;
  threadWindowLayout = entry.layout;
  measureThreadWindow(scrollTop, atBottom);
}

function measureThreadWindow(scrollTop, atBottom, remeasure = false) {
  const { entry } = threadRenderState;
  const rows = entry.layout.rows;
  const container = $("messages");
  const viewportTopInRows = scrollTop - $("rows").offsetTop;
  let aboveDelta = 0;
  let anyChanged = false;
  for (let i = threadWindowStart; i < threadWindowEnd; i++) {
    const row = rows[i];
    // Keep offscreen measurements as estimates when the viewport changes.
    const mounted = threadNodes.get(row.key);
    if (
      !remeasure &&
      mounted.measuredWidth === threadLastWidth &&
      entry.rowHeights.has(row.key)
    )
      continue;
    const measured = mounted.node.offsetHeight;
    if (measured <= 0) continue;
    mounted.measuredWidth = threadLastWidth;
    const stride = rowStride(row, measured);
    const delta = stride - (entry.offsets[i + 1] - entry.offsets[i]);
    entry.rowHeights.set(row.key, stride);
    if (!delta) continue;
    anyChanged = true;
    if (entry.offsets[i + 1] <= viewportTopInRows) aboveDelta += delta;
  }
  if (anyChanged) {
    buildThreadOffsets(entry);
    if (threadWindowStart > 0)
      threadTopSpacer.style.height = `${Math.max(0, entry.offsets[threadWindowStart] - ROW_GAP)}px`;
    if (threadWindowEnd < rows.length)
      threadBottomSpacer.style.height = `${Math.max(0, entry.totalHeight - entry.offsets[threadWindowEnd] - ROW_GAP)}px`;
    scheduleThreadWindow();
  }
  const scrollHeight = container.scrollHeight;
  threadMaxScrollTop = scrollHeight - container.clientHeight;
  pinnedThreadHeight = atBottom ? container.clientHeight : undefined;
  if (atBottom) container.scrollTop = scrollHeight;
  else if (aboveDelta) container.scrollTop = scrollTop + aboveDelta;
}
function rowSignature(row, conversation, pending) {
  if (row.kind === "divider") return row.label;
  if (row.kind === "message")
    return `${row.first}:${row.last}:${pending.get(row.message.id) || ""}:${findHighlight(row.message)}:${quoteSignature(row.message.reply_to, conversation)}`;
  return JSON.stringify([
    row.item,
    row.first,
    row.last,
    currentSessionEpoch,
    providerState,
    quoteSignature(row.item?.request?.reply_to, conversation),
  ]);
}
function renderThread() {
  const bulk = bulkRows;
  bulkRows = false;
  const conversation = conversations.get(selected);
  $("empty").hidden = !!conversation || composing;
  $("new-chat").hidden = !composing;
  $("thread").hidden = !conversation || composing;
  document.body.classList.toggle("thread-open", !!conversation || composing);
  if ($("people-dialog").open) renderPeople();
  if (!conversation) return;
  if (conversation !== threadHeaderConversation) {
    const headerSignature = JSON.stringify([
      conversation.id,
      conversation.name,
      conversation.protocol,
      conversation.read_only,
      conversation.participants,
    ]);
    if (headerSignature !== threadHeaderSignature) {
      fillAvatar($("thread-avatar"), conversation);
      $("thread-title").textContent = displayName(conversation);
      $("thread-info").textContent = `${
        others(conversation)
          .map((participant) => participant.address || participant.name)
          .join(", ") || (conversation.protocol || "message").toUpperCase()
      }${conversation.read_only ? " · Previous pairing · read only" : ""}`;
      threadHeaderSignature = headerSignature;
    }
    threadHeaderConversation = conversation;
  }
  const entry = thread(selected);
  const now = new Date();
  const day = now.toDateString();
  const currentOutboxVersion = outboxVersionFor(selected);
  const container = $("messages");
  const rowsNode = $("rows");
  // Capture the first visible row before prepending older history so scroll stays pinned.
  let anchorKey = "";
  let anchorDelta = 0;
  if (
    preserveScroll &&
    threadNodesFor === selected &&
    threadRenderState?.entry === entry
  ) {
    const viewTop = container.getBoundingClientRect().top;
    for (const [key, cached] of threadNodes) {
      if (cached.node.parentNode !== rowsNode) continue;
      const rect = cached.node.getBoundingClientRect();
      if (rect.bottom >= viewTop) {
        anchorKey = key;
        anchorDelta = rect.top - viewTop;
        break;
      }
    }
  }
  if (
    !entry.layout ||
    entry.layout.outboxVersion !== currentOutboxVersion ||
    entry.layout.day !== day
  ) {
    const rows = layoutThread(
      entry.messages.values(),
      outbox.size ? threadOutbox([...outbox.values()], selected) : EMPTY_OUTBOX,
      { now },
    );
    const byKey = new Map();
    const indexByKey = new Map();
    const replyRefs = new Map();
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      byKey.set(row.key, row);
      indexByKey.set(row.key, i);
      const replyTo =
        row.kind === "message"
          ? row.message.reply_to
          : row.kind === "outbox"
            ? row.item?.request?.reply_to
            : "";
      if (replyTo) addReplyRef(replyRefs, replyTo, row.key);
    }
    entry.layout = {
      day,
      outboxVersion: currentOutboxVersion,
      rows,
      byKey,
      indexByKey,
      replyRefs,
    };
    entry.dirtyKeys?.clear();
    buildThreadOffsets(entry);
  }
  const { rows } = entry.layout;
  rowsNode.dataset.count = String(rows.length);
  const quick = quickReactions();
  if (
    conversation !== threadContextConversation ||
    quick !== threadContextReactions
  ) {
    threadContextValue = JSON.stringify([
      conversation.read_only,
      conversation.participants,
      quick,
    ]);
    threadContextConversation = conversation;
    threadContextReactions = quick;
  }
  const context = threadContextValue;
  const pending = new Map();
  if (pendingReactions.size) {
    for (const [key, item] of pendingReactions) {
      if (item.conversationID !== selected) continue;
      const id = item.request.body.message_id;
      pending.set(
        id,
        (pending.get(id) || "") +
          JSON.stringify([key, item.sending, item.error]),
      );
    }
  }
  const renderContext = `${context}|${
    pending.size ? JSON.stringify([...pending]) : ""
  }|${currentSessionEpoch}|${providerState}|${finder.open ? finder.query : ""}`;
  if (
    threadNodesFor === selected &&
    renderedLayout === entry.layout &&
    renderedContext === renderContext &&
    !entry.scrollToTop &&
    !entry.scrollToBottom &&
    !preserveScroll
  ) {
    threadRenderState = { entry, conversation, context, pending };
    if (entry.dirtyKeys?.size) {
      const atBottom =
        container.scrollHeight - container.scrollTop - container.clientHeight <
        80;
      for (const key of entry.dirtyKeys) entry.rowHeights.delete(key);
      entry.dirtyKeys.clear();
      buildThreadOffsets(entry);
      mountThreadWindow({ force: true, atBottom });
    }
    renderThreadStatus();
    renderFind();
    return;
  }
  entry.dirtyKeys?.clear();
  // Messages for a newly selected conversation usually land a render after the
  // switch, so the thread animates once as a whole instead of row by row.
  const switched = threadNodesFor !== selected;
  if (switched) {
    clearPreviews();
    threadNodes.clear();
    rowsNode.replaceChildren();
    threadNodesFor = selected;
    threadWindowStart = 0;
    threadWindowEnd = 0;
    threadWindowLayout = undefined;
    pinnedThreadHeight = undefined;
    threadMaxScrollTop = undefined;
    threadSwitching = true;
    animateIn($("thread").querySelector(".thread-header"));
  }
  // A message that takes over from its own outbox row is already on screen, so
  // it slots into that row's place instead of animating in as something new.
  const replacing = new Set();
  if (outbox.size && threadNodes.size)
    for (const item of outbox.values())
      if (item.message_id && threadNodes.has(`o:${item.id}`))
        replacing.add(item.message_id);
  let atBottom = false;
  if (!entry.scrollToTop && !preserveScroll) {
    atBottom =
      entry.scrollToBottom ||
      container.scrollHeight - container.scrollTop - container.clientHeight <
        80;
  }
  threadRenderState = { entry, conversation, context, pending };
  renderedLayout = entry.layout;
  renderedContext = renderContext;
  renderThreadStatus();
  if (!rows.length) {
    threadNodes.clear();
    threadWindowStart = 0;
    threadWindowEnd = 0;
    threadWindowLayout = entry.layout;
    preserveScroll = false;
    renderFind();
    return;
  }
  if (entry.scrollToTop) {
    container.scrollTop = 0;
    mountThreadWindow({ force: true, atBottom: false, replacing, bulk: true });
    container.scrollTop = 0;
    entry.scrollToTop = false;
    preserveScroll = false;
  } else if (preserveScroll && anchorKey) {
    const anchorIndex = entry.layout.indexByKey.get(anchorKey);
    if (anchorIndex !== undefined) {
      container.scrollTop = Math.max(
        0,
        rowsNode.offsetTop + entry.offsets[anchorIndex] - anchorDelta,
      );
    }
    mountThreadWindow({ force: true, atBottom: false, replacing, bulk: true });
    const anchoredNode = threadNodes.get(anchorKey)?.node;
    if (anchoredNode) {
      const nextDelta =
        anchoredNode.getBoundingClientRect().top -
        container.getBoundingClientRect().top;
      if (Math.abs(nextDelta - anchorDelta) >= 1)
        container.scrollTop += nextDelta - anchorDelta;
    }
    preserveScroll = false;
  } else {
    mountThreadWindow({
      force: true,
      atBottom,
      replacing: switched ? null : replacing,
      bulk,
    });
    preserveScroll = false;
    if (atBottom && entry.fetched) entry.scrollToBottom = false;
  }
  if (threadSwitching && rows.length) {
    threadSwitching = false;
    animateIn(rowsNode);
  }
  renderFind();
}

function renderThreadStatus() {
  const conversation = conversations.get(selected);
  if (!conversation) return;
  const entry = thread(selected);
  const rowsNode = $("rows");
  const importState = renderImportStatus(conversation);
  const arriving =
    importState?.state === "active" || importState?.state === "waiting";
  const empty =
    !entry.messages.size &&
    (!outbox.size || !threadOutbox([...outbox.values()], selected).length);
  if (empty)
    rowsNode.replaceChildren(
      !entry.fetched || arriving
        ? skeletonThread()
        : el("p", "No messages in stored history yet.", "thread-empty"),
    );
  $("older").hidden = !entry.before && !fullHistory && !importState;
  $("load-older").hidden = !!fullHistory || !entry.before;
  $("older-progress").hidden = !fullHistory;
  let hasReadable = false;
  if (!conversation.read_only) {
    for (const message of entry.messages.values()) {
      if (!message.read_only) {
        hasReadable = true;
        break;
      }
    }
  }
  $("mark-read").disabled = conversation.read_only || !hasReadable;
  $("import-conversation").disabled = conversation.read_only || importing > 0;
  $("load-full-history").disabled = !!fullHistory;
}

// A thread with nothing in it yet reads as an empty conversation, which is the
// wrong thing to say while its messages are still on their way. Placeholder
// bubbles say "loading" in the shape the messages will take.
const SKELETON_ROWS = [
  ["in", 62],
  ["out", 44],
  ["in", 78],
  ["out", 56],
  ["in", 38],
];
function skeletonThread() {
  const node = el("div", undefined, "skeleton");
  node.ariaHidden = "true";
  for (const [side, width] of SKELETON_ROWS) {
    const row = el("div", undefined, `skeleton-row ${side}`);
    const bubble = el("div", undefined, "skeleton-bubble");
    bubble.style.width = `${width}%`;
    row.append(bubble);
    node.append(row);
  }
  return node;
}

// A thread only holds what the bridge has imported so far, so an unfinished
// import is reported where the stored history runs out instead of being left to
// look like the whole conversation.
function renderImportStatus(conversation) {
  const id = `messages:${conversation.id}`;
  const job = historyJobs.get(id);
  const state = importStatus(job, {
    ahead:
      job?.state === "queued"
        ? Math.max(queuePosition(historyJobs.values(), id), 0)
        : 0,
    connected: providerState === "connected",
  });
  const node = $("import-status");
  node.hidden = !state;
  if (state) {
    node.className = `import-status ${state.state}`;
    if ($("import-status-text").textContent !== state.label)
      $("import-status-text").textContent = state.label;
  }
  const action = $("import-status-action");
  action.hidden = !state?.action;
  if (state?.action) {
    action.textContent = state.action;
    action.disabled = conversation.read_only || importing > 0;
  }
  return state;
}

// --- Contacts and recipient picking ----------------------------------------

async function loadContacts({ refresh = false } = {}) {
  if (contactsLoading) return contactsLoading;
  const requestGeneration = generation;
  contactsLoading = (async () => {
    try {
      const book = await request(`/v1/contacts${refresh ? "?refresh=1" : ""}`);
      if (requestGeneration !== generation) return;
      contactBook = {
        contacts: book?.contacts || [],
        stale: !!book?.stale,
        updated: book?.updated || "",
      };
      invalidate("newchat");
      if ($("people-dialog").open) renderPeople();
    } catch {
      // A phone that has never been read leaves the picker to typed numbers,
      // which still start a conversation.
    } finally {
      contactsLoading = undefined;
    }
  })();
  return contactsLoading;
}

// One recipient picker: chips for who is chosen and a list completing what is
// typed from the address book. The compose view and the group's Add people
// section are the same control over different fields.
function createPicker({ chips, input, list, onChange, excluded }) {
  let chosen = [];
  let active = -1;
  let locked = false;
  let lastRenderKey = "";
  let lastContacts;
  let lastExcludedKey = "";
  const suggestions = () => {
    const query = $(input).value;
    const typed = typedRecipient(query);
    const matches = matchContacts(contactBook.contacts, query, {
      exclude: [...chosen, ...(excluded?.() || [])],
    });
    if (typed && !matches.some((match) => match.address === typed.address))
      return [typed, ...matches];
    return matches;
  };
  const choose = (contact) => {
    if (
      locked ||
      chosen.some((entry) => contactKey(entry) === contactKey(contact))
    )
      return;
    chosen = [...chosen, contact];
    $(input).value = "";
    active = -1;
    picker.render();
    // Choosing from the list leaves the field ready for the next recipient
    // instead of leaving focus on a suggestion that is no longer there.
    $(input).focus();
    onChange?.();
  };
  const remove = (contact) => {
    if (locked) return;
    chosen = chosen.filter(
      (entry) => contactKey(entry) !== contactKey(contact),
    );
    picker.render();
    $(input).focus();
    onChange?.();
  };
  const picker = {
    get chosen() {
      return chosen;
    },
    addresses: () => chosen.map((contact) => contact.address),
    set(contacts) {
      chosen = [...contacts];
      active = -1;
      picker.render();
    },
    lock(value) {
      locked = value;
      $(input).disabled = value;
      picker.render();
    },
    clear() {
      chosen = [];
      active = -1;
      locked = false;
      $(input).value = "";
      $(input).disabled = false;
      picker.render();
    },
    // The typed-but-not-yet-chosen number counts as a recipient, so a number
    // typed in full never has to be confirmed before submitting.
    recipients() {
      const addresses = picker.addresses();
      const typed = typedRecipient($(input).value);
      if (typed && !addresses.includes(typed.address))
        addresses.push(typed.address);
      return addresses;
    },
    render() {
      const query = $(input).value;
      const excludedItems = excluded?.() || [];
      const excludedKey = excludedItems.map(contactKey).join("\0");
      const renderKey = `${locked}|${active}|${query}|${chosen.map(contactKey).join("\0")}`;
      if (
        renderKey === lastRenderKey &&
        contactBook.contacts === lastContacts &&
        excludedKey === lastExcludedKey
      )
        return;
      lastRenderKey = renderKey;
      lastContacts = contactBook.contacts;
      lastExcludedKey = excludedKey;
      const chipsNode = $(chips);
      chipsNode.replaceChildren();
      for (const contact of chosen) {
        const chip = el("span", undefined, "recipient-chip");
        chip.append(el("span", contactName(contact)));
        const close = button("", "chip-remove", () => remove(contact));
        close.append(icon("close"));
        close.setAttribute("aria-label", `Remove ${contactName(contact)}`);
        close.disabled = locked;
        chip.append(close);
        chipsNode.append(chip);
      }
      const listNode = $(list);
      const options = locked ? [] : suggestions();
      if (active >= options.length) active = options.length - 1;
      listNode.replaceChildren();
      for (const [index, contact] of options.entries()) {
        const row = button("", "contact-row", () => choose(contact));
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", String(index === active));
        if (index === active) row.classList.add("active");
        const avatar = el("span", initials(contactName(contact)), "avatar");
        avatar.style.background = avatarColor(contactName(contact));
        if (!avatar.textContent) avatar.append(icon("person"));
        row.append(avatar);
        const text = el("span", undefined, "contact-text");
        text.append(el("span", contactName(contact), "name"));
        const detail = contactDetail(contact);
        if (detail) text.append(el("span", detail, "detail"));
        row.append(text);
        listNode.append(row);
      }
      listNode.hidden = !options.length;
      $(input).setAttribute("aria-expanded", String(!!options.length));
    },
    onInput() {
      active = -1;
      picker.render();
      onChange?.();
    },
    onKeyDown(event) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        const options = suggestions();
        if (!options.length) return;
        event.preventDefault();
        active += event.key === "ArrowDown" ? 1 : -1;
        if (active >= options.length) active = -1;
        if (active < -1) active = options.length - 1;
        picker.render();
        return;
      }
      if (event.key === "Enter") {
        const options = suggestions();
        if (active >= 0 && options[active]) {
          event.preventDefault();
          choose(options[active]);
        } else if (options.length === 1 && typedRecipient($(input).value)) {
          event.preventDefault();
          choose(options[0]);
        }
        return;
      }
      // A separator ends a typed number the way a comma does in a mail client.
      if ([",", ";", " "].includes(event.key)) {
        const typed = typedRecipient($(input).value);
        if (typed) {
          event.preventDefault();
          choose(typed);
        }
        return;
      }
      if (event.key === "Escape") {
        const options = suggestions();
        if (!options.length) return;
        event.stopPropagation();
        active = -1;
        $(input).value = "";
        picker.render();
        onChange?.();
        return;
      }
      if (event.key === "Backspace" && !$(input).value && chosen.length)
        remove(chosen[chosen.length - 1]);
    },
  };
  $(input).oninput = () => picker.onInput();
  $(input).onkeydown = (event) => picker.onKeyDown(event);
  return picker;
}

const composePicker = createPicker({
  chips: "recipient-chips",
  input: "recipients",
  list: "contact-suggestions",
  onChange: () => invalidate("newchat"),
});
const addPicker = createPicker({
  chips: "add-chips",
  input: "add-recipients",
  list: "add-suggestions",
  // Someone already in the conversation is not someone to add to it.
  excluded: () => others(conversations.get(peopleConversation) || {}),
  onChange: () => renderAddPeople(),
});

function renderNewChat() {
  // A number typed but not yet turned into a chip is already a recipient, so
  // the group it would make is named from the same count the request uses.
  const recipients = composePicker.recipients();
  $("group-name-field").hidden = recipients.length < 2;
  $("group-name").disabled = composeLocked;
  $("compose-hint").textContent = composeHint(recipients, contactBook);
  $("create-conversation").disabled =
    creatingConversation || !recipients.length;
  composePicker.render();
}

const THUMBNAIL_HEIGHT = 88;
const draftThumbnails = new WeakMap();
let thumbnailQueue = Promise.resolve();
async function drawThumbnail(file) {
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const { naturalWidth, naturalHeight } = img;
    const width = Math.min(
      160,
      Math.max(56, (THUMBNAIL_HEIGHT * naturalWidth) / naturalHeight),
    );
    const density = Math.min(2, window.devicePixelRatio || 1);
    const canvas = el("canvas");
    canvas.width = Math.round(width * density);
    canvas.height = Math.round(THUMBNAIL_HEIGHT * density);
    canvas.style.width = `${width}px`;
    const scale = Math.max(
      canvas.width / naturalWidth,
      canvas.height / naturalHeight,
    );
    const context = canvas.getContext("2d");
    context.imageSmoothingQuality = "high";
    context.drawImage(
      img,
      (canvas.width - naturalWidth * scale) / 2,
      (canvas.height - naturalHeight * scale) / 2,
      naturalWidth * scale,
      naturalHeight * scale,
    );
    return canvas;
  } finally {
    URL.revokeObjectURL(url);
  }
}
// Drawn one at a time and kept only at display size: ten camera photos decoded
// at full resolution take hundreds of megabytes.
function draftThumbnail(file) {
  let thumbnail = draftThumbnails.get(file);
  if (!thumbnail) {
    thumbnail = { canvas: undefined };
    thumbnail.drawn = thumbnailQueue = thumbnailQueue.then(async () => {
      thumbnail.canvas = await drawThumbnail(file).catch(() => null);
    });
    draftThumbnails.set(file, thumbnail);
  }
  return thumbnail;
}
function showDraftImage(file) {
  const url = URL.createObjectURL(file);
  $("image-viewer").src = url;
  $("image-viewer").alt = file.name;
  imageStatus("");
  $("image-dialog").addEventListener("close", () => URL.revokeObjectURL(url), {
    once: true,
  });
  $("image-dialog").showModal();
}
function draftAttachment(file, remove) {
  const label = `${file.name} (${formatSize(file.size)})`;
  const chip = () => {
    const node = el("span", label, "chip");
    if (remove) node.append(remove);
    return node;
  };
  const thumbnail = file.type.startsWith("image/") && draftThumbnail(file);
  if (!thumbnail || thumbnail.canvas === null) return chip();
  const tile = el("span", undefined, "draft-image");
  const view = button(undefined, "draft-image-view", () =>
    showDraftImage(file),
  );
  view.title = label;
  view.setAttribute("aria-label", `View ${file.name}`);
  tile.append(view);
  if (remove) tile.append(remove);
  if (thumbnail.canvas) view.append(thumbnail.canvas);
  else
    void thumbnail.drawn.then(() => {
      if (thumbnail.canvas) view.append(thumbnail.canvas);
      // Some formats, such as HEIC, cannot be drawn by every browser.
      else tile.replaceWith(chip());
    });
  return tile;
}

let renderedAttachmentsKey = "";
function renderSelectedAttachments() {
  const files = pendingSends.get(selected)?.files || selectedFiles;
  const disabled = $("attachments").disabled;
  const key = `${selected}|${disabled}|${files.map((file) => `${file.name}:${file.size}:${file.lastModified}`).join("|")}`;
  if (key === renderedAttachmentsKey) return;
  renderedAttachmentsKey = key;
  const chips = $("selected-attachments");
  chips.replaceChildren();
  for (const [index, file] of files.entries()) {
    let remove;
    if (!disabled) {
      remove = button("", "chip-remove", () => {
        selectedFiles = selectedFiles.filter((_, i) => i !== index);
        draftFiles.set(selected, selectedFiles);
        invalidate("compose");
      });
      remove.setAttribute("aria-label", `Remove ${file.name}`);
      remove.append(icon("close"));
    }
    chips.append(draftAttachment(file, remove));
  }
  if (files.length) {
    const total = files.reduce((sum, file) => sum + file.size, 0);
    chips.append(
      el(
        "span",
        `${files.length}/10 · ${formatSize(total)} of 20 MB`,
        "chip total",
      ),
    );
  }
}
function closeMentionSuggestions() {
  mentionActive = -1;
  const list = $("mention-suggestions");
  if (!list.hidden) {
    list.hidden = true;
    list.replaceChildren();
  }
}

function activeMentionSuggestions() {
  const conversation = conversations.get(selected);
  if (!conversation || conversation.read_only || pendingSends.has(selected))
    return null;
  const text = $("text").value;
  if (!text.includes("@")) return null;
  const cursor = $("text").selectionStart ?? text.length;
  const range = mentionQuery(text, cursor);
  if (!range || range.start === mentionDismissedAt) return null;
  const matches = matchMentions(conversation, range.query);
  if (!matches.length) return null;
  return { range, matches };
}

function chooseMention(candidate) {
  const state = activeMentionSuggestions();
  if (!state) return false;
  const inserted = insertMention(
    $("text").value,
    state.range,
    candidate.participant || candidate,
  );
  $("text").value = inserted.text;
  $("text").setSelectionRange(inserted.cursor, inserted.cursor);
  if (
    !selectedMentions.some(
      (item) => item.participant_id === inserted.mention.participant_id,
    )
  ) {
    selectedMentions = [...selectedMentions, inserted.mention];
  }
  if (selected) {
    drafts.set(selected, inserted.text);
    draftMentions.set(selected, selectedMentions);
  }
  mentionDismissedAt = -1;
  closeMentionSuggestions();
  autogrow();
  scheduleTyping();
  $("text").focus();
  return true;
}

function renderMentionSuggestions(value = $("text").value) {
  const list = $("mention-suggestions");
  if (!value.includes("@") && list.hidden) return;
  const state = activeMentionSuggestions();
  if (!state) {
    closeMentionSuggestions();
    return;
  }
  if (mentionActive < 0 || mentionActive >= state.matches.length)
    mentionActive = 0;
  list.replaceChildren();
  for (const [index, candidate] of state.matches.entries()) {
    const row = button("", "contact-row", () => chooseMention(candidate));
    row.onmousedown = (event) => event.preventDefault();
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(index === mentionActive));
    if (index === mentionActive) row.classList.add("active");
    const avatar = el("span", initials(candidate.name), "avatar");
    avatar.style.background = avatarColor(candidate.name);
    if (!avatar.textContent) avatar.append(icon("person"));
    row.append(avatar);
    const text = el("span", undefined, "contact-text");
    text.append(el("span", candidate.name, "name"));
    if (candidate.address && candidate.address !== candidate.name)
      text.append(el("span", candidate.address, "detail"));
    row.append(text);
    list.append(row);
  }
  list.hidden = false;
}

function renderCompose() {
  const conversation = conversations.get(selected);
  if (!conversation) return;
  const pendingSend = pendingSends.get(selected);
  const hasPending = !!pendingSend;
  const sending = !!pendingSend?.sending;
  $("text").disabled = conversation.read_only;
  // Read-only rather than disabled, which would throw away keyboard focus.
  $("text").readOnly = hasPending;
  $("attachments").disabled = conversation.read_only || hasPending;
  $("send").disabled = conversation.read_only || sending || hasPending;
  $("text").placeholder = conversation.read_only
    ? "Read only · previous pairing"
    : conversation.protocol === "rcs"
      ? "RCS message"
      : "Text message";
  const replying = hasPending
    ? storedMessage(pendingSend.conversationID, pendingSend.replyTo)
    : replyTarget();
  $("reply-bar").hidden = !replying || conversation.read_only;
  if (replying) {
    $("reply-author").textContent =
      `Replying to ${quoteAuthor(replying, conversation)}`;
    $("reply-text").textContent = quoteSnippet(replying);
  }
  $("cancel-reply").hidden = hasPending;
  $("pending-send").hidden = !hasPending;
  if (hasPending) {
    $("pending-send-text").textContent = sending
      ? pendingSend.progress || "Sending…"
      : pendingSend.error || "Message not sent.";
    $("retry-send").hidden = sending;
    $("discard-send").hidden = sending;
    $("retry-send").textContent = pendingSend.retryTimer
      ? "Retry now"
      : "Retry";
  }
  $("send-hint").textContent =
    providerState === "connected"
      ? ""
      : providerState === "authentication_required"
        ? "Pair your phone before sending."
        : providerState === "connection_failed"
          ? "Phone connection failed. Messages queue until it reconnects."
          : "Phone offline. Messages queue until it connects.";
  renderSelectedAttachments();
  renderMentionSuggestions();
}

// --- Status, banner, settings ----------------------------------------------

const CONNECTION_EVENTS = {
  client_ready: "Connected to Google and your phone",
  connected: "Connected",
  listen_temporary_error: "Connection to Google dropped",
  listen_recovered: "Connection to Google restored",
  phone_not_responding: "Phone stopped answering pings",
  phone_ping_failed: "Could not send a ping to the phone",
  no_data_received: "Asked Google for missed updates",
  phone_responding_again: "Phone answering again",
  sync_reached_phone: "History check reached the phone",
  reconnect_requested: "Reconnect requested",
  connection_stopped: "Connection stopped; retrying",
  logged_out: "Signed out by Google",
  listen_fatal_error: "Connection failed",
  alert_browser_active: "Phone made a web session active",
  alert_browser_inactive: "Phone marked this web session inactive",
  alert_browser_inactive_from_timeout: "Phone timed out this web session",
  alert_browser_inactive_from_inactivity: "Phone idled this web session",
  alert_mobile_wifi_connection: "Phone switched to Wi-Fi",
  alert_mobile_data_connection: "Phone switched to mobile data",
  alert_mobile_battery_low: "Phone battery low",
  alert_mobile_battery_restored: "Phone battery recovered",
  alert_push_throttle_started: "Google started throttling pushes to the phone",
  alert_push_throttling: "Google is throttling pushes to the phone",
  alert_push_throttle_ended: "Google stopped throttling pushes to the phone",
  alert_disconnected_from_satellite: "Phone disconnected from satellite",
};

const PHONE_SESSION = {
  inactive: "this web session is inactive",
  timed_out: "this web session timed out",
  idle: "this web session is idle",
};

function phoneReport(report = {}) {
  const parts = [];
  if (report.network)
    parts.push(report.network === "wifi" ? "on Wi-Fi" : "on mobile data");
  if (report.battery_low) parts.push("battery low");
  if (report.push_throttled) parts.push("Google is throttling pushes to it");
  if (PHONE_SESSION[report.session]) parts.push(PHONE_SESSION[report.session]);
  return parts.length ? `Phone reports: ${parts.join(", ")}.` : "";
}

function renderConnectionEvents() {
  const events = status.connection_events || [];
  $("connection-history").hidden = !token || !events.length;
  $("connection-events").replaceChildren(
    ...events
      .toReversed()
      .map((event) =>
        el(
          "li",
          `${clockTime(new Date(event.at))} · ${
            CONNECTION_EVENTS[event.event] || event.event.replaceAll("_", " ")
          }`,
          "hint",
        ),
      ),
  );
}

const REPOSITORY =
  "https://github.com/colonelpanic8/google-messages-multidevice-bridge";
let appInfo, aboutSignature;
function buildLine(build) {
  if (!build?.version) return el("dd", "Unknown");
  const line = el("dd", build.version);
  const commit = build.commit?.replace(/-dirty$/, "");
  if (commit) {
    line.append(" · ");
    const link = el("a", build.commit.replace(commit, commit.slice(0, 7)));
    link.href = `${REPOSITORY}/commit/${commit}`;
    link.target = "_blank";
    link.rel = "noopener";
    link.title = build.commit;
    line.append(link);
  }
  return line;
}
function renderAbout() {
  const signature = JSON.stringify([appInfo, status.build]);
  if (signature === aboutSignature) return;
  aboutSignature = signature;
  const rows = [];
  if (desktop) rows.push(el("dt", "Desktop app"), buildLine(appInfo));
  rows.push(el("dt", "Bridge"), buildLine(status.build));
  $("about").replaceChildren(...rows);
}
const DROP_WARNING_MS = 60 * 60 * 1000;
function renderStatus() {
  const settingsOpen = $("settings-dialog").open;
  if (settingsOpen) renderAbout();
  if (status.network === "whatsapp") {
    $("add-people-hint").textContent =
      "Adding people creates a new group with the combined recipients.";
  }

  if (status.network)
    document.title = status.network === "whatsapp" ? "WhatsApp" : "Messages";

  const state = providerState.replaceAll("_", " ");
  const sync = syncSummary(status);
  if (settingsOpen) {
    $("status").textContent = token ? state : "Locked";
    $("provider-detail").textContent = status.detail || "";
    renderConnectionEvents();
    const report = token ? phoneReport(status.phone_report) : "";
    $("phone-report").hidden = !report;
    $("phone-report").textContent = report;
    $("sync-status").textContent = token
      ? [...sync.lines, sync.warning].filter(Boolean).join(" ")
      : "";
  }
  const previousCount =
    (status.previous_session_conversations || 0) +
    (status.previous_session_messages || 0);
  $("session-boundary").hidden = !previousCount;
  $("session-boundary-text").textContent = previousCount
    ? `${status.previous_session_conversations || 0} conversations and ${
        status.previous_session_messages || 0
      } messages from an earlier pairing are read-only.`
    : "";
  $("adopt-records").disabled = adopting;
  const needsAction = ["connection_failed", "authentication_required"].includes(
    providerState,
  );
  $("connection-actions").hidden = !needsAction && providerState !== "degraded";
  $("retry-connection").hidden = providerState === "authentication_required";
  $("connection-recovery").textContent =
    providerState === "authentication_required"
      ? status.reason === "session_expired"
        ? "Your phone session expired or was revoked. Pair again and confirm the emoji on your phone."
        : "Pair with your phone and confirm the emoji it shows."
      : providerState === "degraded"
        ? "Your phone isn't answering. Reconnecting starts a fresh session with it."
        : "Retry the connection. If credentials changed, pair again.";
  const banner = $("banner");
  const dropWarning =
    providerState === "connected" &&
    status.last_dropped_update &&
    Date.now() - new Date(status.last_dropped_update) < DROP_WARNING_MS
      ? sync.warning
      : "";
  banner.hidden = !token || (providerState === "connected" && !dropWarning);
  banner.className = `banner${needsAction ? " error" : ""}`;
  const action = $("banner-action");
  action.onclick = null;
  action.textContent = "";
  if (providerState === "authentication_required") {
    $("banner-text").textContent =
      status.reason === "session_expired"
        ? "Your phone session expired. Pair again to continue."
        : "Pair your phone to continue.";
    action.textContent =
      status.reason === "session_expired" ? "Reconnect phone" : "Pair phone";
    action.onclick = () => openDialog("pairing-dialog");
  } else if (providerState === "connection_failed") {
    $("banner-text").textContent = `Can't reach your phone.${
      status.detail ? ` ${status.detail}` : ""
    }`;
    action.textContent = "Retry";
    action.onclick = retryConnection;
  } else if (providerState === "connecting") {
    $("banner-text").textContent = "Connecting to your phone…";
  } else if (dropWarning) {
    $("banner-text").textContent = dropWarning;
  } else {
    const since =
      providerState === "degraded" && status.state_since
        ? ` since ${clockTime(new Date(status.state_since))}`
        : "";
    $("banner-text").textContent = `Phone connection ${state}${since}.${
      status.detail ? ` ${status.detail}` : " Messages queue until it connects."
    }`;
    if (providerState === "degraded") {
      action.textContent = "Reconnect";
      action.onclick = retryConnection;
    }
  }
}

function openDialog(id) {
  closeMenus();
  const dialog = $(id);
  if (!dialog.open) dialog.showModal();
  if (id === "pairing-dialog") {
    pairingPanelOpen = true;
    void loadPairingState();
  }
  if (id === "history-dialog") renderHistory();
  if (id === "settings-dialog") renderStatus();
}
for (const dialog of document.querySelectorAll("dialog")) {
  for (const close of dialog.querySelectorAll("[data-close]"))
    close.onclick = () => dialog.close();
  dialog.onclick = (event) => {
    if (event.target === dialog) dialog.close();
  };
}
$("image-dialog").onclick = () => $("image-dialog").close();
$("image-dialog").onclose = () => {
  clearTimeout(viewedPreview?.timer);
  viewedPreview = undefined;
  $("image-viewer").removeAttribute("src");
};
$("pairing-dialog").onclose = () => {
  pairingPanelOpen = false;
  clearTimeout(pairingPoll);
  pairingPoll = undefined;
};
$("emoji-dialog").onclose = () => {
  emojiTarget = undefined;
};
$("emoji-search").oninput = () => {
  if (emojiCatalog) renderEmojiGrid();
};
$("emoji-search").onkeydown = (event) => {
  if (event.key !== "Enter") return;
  event.preventDefault();
  $("emoji-grid").querySelector("button[data-emoji]")?.click();
};
$("emoji-grid").onclick = (event) => {
  const choice = event.target.closest("button[data-emoji]");
  if (!choice || !emojiTarget) return;
  const { conversationID, messageID } = emojiTarget;
  $("emoji-dialog").close();
  void startReaction(messageID, choice.dataset.emoji, false, conversationID);
};

function closeMenus() {
  for (const menu of document.querySelectorAll(".menu")) menu.hidden = true;
}
function bindMenu(buttonID, menuID) {
  $(buttonID).onclick = (event) => {
    event.stopPropagation();
    const open = $(menuID).hidden;
    closeMenus();
    $(menuID).hidden = !open;
  };
  $(menuID).onclick = (event) => {
    if (event.target.closest("button")) closeMenus();
  };
}
bindMenu("main-menu-button", "main-menu");
bindMenu("thread-menu-button", "thread-menu");
document.addEventListener("click", closeMenus);
document.addEventListener("click", (event) => {
  if (!desktop || event.defaultPrevented || event.button) return;
  const link = event.target.closest?.("a[href]");
  if (!link || link.hasAttribute("download")) return;
  const external = link.target === "_blank" || link.origin !== location.origin;
  if (!external || !/^https?:/i.test(link.href)) return;
  event.preventDefault();
  openExternal(link.href);
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeMenus();
  if (
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    !event.shiftKey &&
    event.key.toLowerCase() === "k" &&
    !$("app").hidden
  ) {
    if ($("switcher-dialog").open) {
      event.preventDefault();
      $("switcher-dialog").close();
      return;
    }
    if (!document.querySelector("dialog[open]")) {
      event.preventDefault();
      openSwitcher();
      return;
    }
  }
  if (
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    event.key.toLowerCase() === "f" &&
    !$("thread").hidden &&
    !document.querySelector("dialog[open]")
  ) {
    event.preventDefault();
    openFind();
  }
});

// --- Conversation switcher --------------------------------------------------

const SWITCHER_LIMIT = 50;
const switcher = {
  matches: [],
  total: 0,
  active: 0,
  returnFocus: null,
  selectedConversation: false,
};

function openSwitcher() {
  if ($("app").hidden) return;
  if ($("switcher-dialog").open) {
    $("switcher-dialog").close();
    return;
  }
  switcher.returnFocus =
    document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
  switcher.selectedConversation = false;
  switcher.active = 0;
  $("switcher-input").value = "";
  if (!conversationOrder)
    conversationOrder = sortConversations(conversations.values());
  openDialog("switcher-dialog");
  renderSwitcher();
  $("switcher-input").focus();
}

function renderSwitcher({ preserveActive = false } = {}) {
  const ordered =
    conversationOrder || sortConversations(conversations.values());
  const query = $("switcher-input").value;
  const previousActiveID = preserveActive
    ? switcher.matches[switcher.active]?.conversation.id || ""
    : "";
  const allMatches = fuzzyMatchConversations(ordered, query, {
    currentID: selected,
    previousID: previousSelected,
  });
  switcher.total = allMatches.length;
  switcher.matches = allMatches.slice(0, SWITCHER_LIMIT);
  if (previousActiveID) {
    const kept = switcher.matches.findIndex(
      (entry) => entry.conversation.id === previousActiveID,
    );
    switcher.active = kept >= 0 ? kept : 0;
  } else {
    switcher.active = 0;
  }

  $("switcher-count").textContent =
    switcher.total > switcher.matches.length
      ? `${switcher.matches.length}/${switcher.total}`
      : String(switcher.total);

  const list = $("switcher-list");
  if (!switcher.matches.length) {
    list.replaceChildren(
      el(
        "p",
        conversations.size
          ? "No matching conversations."
          : "No conversations yet.",
        "switcher-empty",
      ),
    );
    $("switcher-input").removeAttribute("aria-activedescendant");
    return;
  }

  const now = new Date();
  const fragment = document.createDocumentFragment();
  for (let i = 0; i < switcher.matches.length; i++) {
    const match = switcher.matches[i];
    const { conversation } = match;
    const isActive = i === switcher.active;
    const row = el(
      "button",
      undefined,
      `switcher-item${isActive ? " active" : ""}${conversation.unread ? " unread" : ""}`,
    );
    row.type = "button";
    row.id = `switcher-option-${i}`;
    row.dataset.index = String(i);
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(isActive));

    const avatar = el("div", undefined, "avatar");
    fillAvatar(avatar, conversation);

    const head = el("span", undefined, "switcher-head");
    const name = el("span", undefined, "name");
    appendMatchedPositions(name, displayName(conversation), match.nameMatches);
    head.append(name);
    if (match.tag) head.append(el("span", match.tag, "switcher-tag"));

    const time = el("span", listTime(conversation.updated, now), "time");

    const sub = el("span", undefined, "sub");
    if (match.detail)
      appendMatchedPositions(sub, match.detail, match.detailMatches);
    else sub.textContent = previewLine(conversation);

    const badge = el("span", undefined, "badge");
    badge.hidden = !conversation.unread;

    row.append(avatar, head, time, sub, badge);
    fragment.append(row);
  }
  const previousScrollTop = preserveActive ? list.scrollTop : 0;
  list.replaceChildren(fragment);
  $("switcher-input").setAttribute(
    "aria-activedescendant",
    `switcher-option-${switcher.active}`,
  );
  list.scrollTop = previousScrollTop;
  if (preserveActive)
    list.children[switcher.active]?.scrollIntoView({ block: "nearest" });
}

function stepSwitcher(delta, { clamp = false } = {}) {
  const count = switcher.matches.length;
  if (!count) return;
  const previous = switcher.active;
  const next = clamp
    ? Math.max(0, Math.min(count - 1, previous + delta))
    : (previous + delta + count) % count;
  if (next === previous) return;
  switcher.active = next;
  const list = $("switcher-list");
  const prevRow = list.children[previous];
  const nextRow = list.children[next];
  if (prevRow) {
    prevRow.classList.remove("active");
    prevRow.setAttribute("aria-selected", "false");
  }
  if (nextRow) {
    nextRow.classList.add("active");
    nextRow.setAttribute("aria-selected", "true");
    $("switcher-input").setAttribute("aria-activedescendant", nextRow.id);
    nextRow.scrollIntoView({ block: "nearest" });
  }
}

function confirmSwitcher(index = switcher.active) {
  const match = switcher.matches[index];
  if (!match) return;
  const id = match.conversation.id;
  switcher.selectedConversation = true;
  $("switcher-dialog").close();
  void select(id);
  requestAnimationFrame(() => {
    if (
      selected === id &&
      !composing &&
      !$("thread").hidden &&
      !$("text").disabled &&
      !$("text").readOnly
    )
      $("text").focus();
  });
}

$("switcher-dialog").onclose = () => {
  const target = !switcher.selectedConversation ? switcher.returnFocus : null;
  switcher.returnFocus = null;
  switcher.matches = [];
  switcher.total = 0;
  switcher.active = 0;
  switcher.selectedConversation = false;
  $("switcher-list").replaceChildren();
  if (target?.isConnected && !target.hidden && !target.disabled) target.focus();
};
$("switcher-input").oninput = () => renderSwitcher();
$("switcher-list").onclick = (event) => {
  const row = event.target.closest?.("button.switcher-item");
  if (!row) return;
  confirmSwitcher(Number(row.dataset.index));
};
$("switcher-dialog").addEventListener("keydown", (event) => {
  const key = event.key.toLowerCase();
  const ctrlOnly =
    event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey;
  if (event.key === "ArrowDown" || (ctrlOnly && key === "n")) {
    event.preventDefault();
    stepSwitcher(1);
  } else if (event.key === "ArrowUp" || (ctrlOnly && key === "p")) {
    event.preventDefault();
    stepSwitcher(-1);
  } else if (event.key === "Tab") {
    event.preventDefault();
    stepSwitcher(event.shiftKey ? -1 : 1);
  } else if (event.key === "PageDown") {
    event.preventDefault();
    stepSwitcher(5, { clamp: true });
  } else if (event.key === "PageUp") {
    event.preventDefault();
    stepSwitcher(-5, { clamp: true });
  } else if (
    (event.key === "Enter" && !event.isComposing) ||
    (ctrlOnly && key === "j")
  ) {
    event.preventDefault();
    confirmSwitcher();
  } else if (event.key === "Escape" || (ctrlOnly && key === "g")) {
    event.preventDefault();
    $("switcher-dialog").close();
  }
});

// --- Pairing ----------------------------------------------------------------

function pairingActive() {
  return [
    "waiting_for_login",
    "connecting",
    "confirm_on_phone",
    "scan_qr",
    "enter_pairing_code",
  ].includes(pairingState.state);
}
let waQRValue = "",
  waQRURL = "";
function renderPairing() {
  const recovery = pairingState.recovery || {};
  $("wa-recovery-enable").textContent = recovery.enabled
    ? "Resume automatic recovery"
    : "Enable automatic recovery for this number";
  $("wa-recovery-enable").disabled =
    pairingActive() ||
    (recovery.enabled && !recovery.paused && recovery.attempts < 3);
  $("wa-recovery-disable").hidden = !recovery.enabled;
  $("wa-recovery-status").textContent = !recovery.enabled
    ? "Automatic recovery is off."
    : recovery.paused
      ? "Recovery paused. Resume when your phone is ready."
      : recovery.attempts >= 3 && !pairingActive()
        ? "Attempt limit reached. Resume when your phone is ready."
        : `Recovery enabled · ${recovery.attempts}/3 attempts${recovery.attempts > 0 && !pairingActive() ? ` · next eligible ${new Date(recovery.next_attempt).toLocaleTimeString()}` : ""}`;
  if (recovery.phone_number && !$("wa-phone").value)
    $("wa-phone").value = recovery.phone_number;
  const whatsapp = status.network === "whatsapp";
  $("whatsapp-pairing").hidden = !whatsapp;
  $("pairing-browser-setup").hidden = whatsapp;
  $("wa-code").textContent = pairingState.pairing_code || "";
  $("wa-qr-start").disabled = pairingActive();
  $("wa-phone-start").disabled = pairingActive();
  $("wa-qr").hidden = !whatsapp || !pairingState.qr;
  if ((pairingState.qr || "") !== waQRValue) {
    waQRValue = pairingState.qr || "";
    if (waQRURL) URL.revokeObjectURL(waQRURL);
    waQRURL = "";
    if (waQRValue) {
      const expected = waQRValue;
      fetch(api("/v1/pairing/qr"), {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
      })
        .then((response) => {
          if (!response.ok) throw new Error("QR unavailable");
          return response.blob();
        })
        .then((blob) => {
          if (expected !== waQRValue || !token) return;
          waQRURL = URL.createObjectURL(blob);
          $("wa-qr").src = waQRURL;
        })
        .catch(() => {
          $("wa-qr").hidden = true;
        });
    }
  }

  const state =
    pairingState.state ||
    (pairingState.required ? "pairing required" : "not started");
  $("bridge-url").value = pairingState.ticket
    ? apiBase || window.location.origin
    : "";
  $("pairing-ticket").value = pairingState.ticket || "";
  $("pairing-fields").hidden =
    !pairingState.ticket || pairingState.agent_enrolled;
  $("pairing-emoji").hidden =
    state !== "confirm_on_phone" || !pairingState.emoji;
  $("pairing-emoji").textContent = pairingState.emoji
    ? `Confirm ${pairingState.emoji} on your phone`
    : "";
  $("pairing-status").textContent = `${state.replaceAll("_", " ")}${
    pairingState.detail ? ` · ${pairingState.detail}` : ""
  }${
    pairingActive() && pairingState.expires
      ? ` · expires ${new Date(pairingState.expires).toLocaleTimeString()}`
      : ""
  }`;
  $("start-pairing").disabled = pairingActive();
  $("start-pairing").textContent = "Start browser sign-in";
  $("repair-pairing").hidden =
    !pairingState.can_repair && !pairingState.agent_enrolled;
  $("repair-intro").hidden =
    !pairingState.can_repair && !pairingState.agent_enrolled;
  $("repair-pairing").disabled =
    pairingActive() && state !== "waiting_for_login";
  const setup = $("pairing-browser-setup");
  const setupState = `${state}:${!!pairingState.can_repair}:${!!pairingState.agent_enrolled}`;
  if (setup.dataset.state !== setupState) {
    setup.open =
      (!pairingState.can_repair && !pairingState.agent_enrolled) ||
      (state === "waiting_for_login" && !pairingState.agent_enrolled) ||
      state === "failed";
    setup.dataset.state = setupState;
  }
  $("pairing-helper-download").href = api("/pairing-helper.zip");
  $("cancel-pairing").hidden =
    !pairingActive() && !(recovery.enabled && !recovery.paused);
  $("cancel-pairing").textContent = pairingActive()
    ? "Cancel pairing"
    : "Pause automatic recovery";
}
function schedulePairingPoll() {
  clearTimeout(pairingPoll);
  pairingPoll = undefined;
  if (
    !pairingPanelOpen ||
    (!pairingActive() && !pairingState.recovery?.enabled)
  )
    return;
  pairingPoll = setTimeout(
    async () => {
      const pollGeneration = generation;
      try {
        const state = await request("/v1/pairing");
        if (pollGeneration !== generation) return;
        const completed =
          state.state === "paired" && pairingState.state !== "paired";
        pairingState = state;
        renderPairing();
        if (completed) void loadAll().catch((error) => notice(error.message));
      } catch (error) {
        if (pollGeneration !== generation) return;
        $("pairing-status").textContent = error.message;
      }
      schedulePairingPoll();
    },
    pairingActive() ? 1000 : 3000,
  );
}
async function loadPairingState() {
  const requestGeneration = generation;
  try {
    const state = await request("/v1/pairing");
    if (requestGeneration !== generation) return;
    pairingState = state;
    renderPairing();
    schedulePairingPoll();
  } catch (error) {
    if (requestGeneration !== generation) return;
    $("pairing-status").textContent = error.message;
  }
}

// --- History ----------------------------------------------------------------

function jobLabel(job) {
  if (job.conversation_id) {
    const conversation = conversations.get(job.conversation_id);
    return conversation ? displayName(conversation) : "One conversation";
  }
  return `${job.folder || job.kind || "history"} folder`;
}
function historyBody(job, restart = false) {
  const body = job.conversation_id
    ? { conversation_id: job.conversation_id }
    : { folder: job.folder };
  if (restart) body.restart = true;
  return body;
}
function renderHistory() {
  if (!$("history-dialog").open) return;
  $("import-all").disabled = importing > 0;
  const jobs = [...historyJobs.values()];
  const summary = summarizeHistory(jobs);
  $("history-summary").textContent = jobs.length
    ? `${summary.total} imports · ${summary.active} in progress · ${summary.complete} complete · ${summary.failed} failed · ${summary.paused} paused`
    : "";
  const container = $("history-jobs");
  container.replaceChildren();
  if (!jobs.length) {
    container.append(el("p", "No imports requested yet.", "hint"));
    return;
  }
  const shown = jobs
    .sort(
      (a, b) =>
        (a.state === "complete") - (b.state === "complete") || newerFirst(a, b),
    )
    .slice(0, 100);
  for (const job of shown) {
    const previousPairing = job.session_epoch !== currentSessionEpoch;
    const node = el("div", undefined, `history-job ${job.state}`);
    node.append(
      el("strong", jobLabel(job)),
      el(
        "span",
        `${previousPairing ? "Previous pairing · " : ""}${(job.state || "queued").replaceAll("_", " ")} · ${job.pages || 0} pages · ${job.records || 0} records${
          job.detail ? ` · ${job.detail}` : ""
        }`,
        "state",
      ),
    );
    const actions = el("div", undefined, "button-row");
    if (job.state === "queued")
      actions.append(
        button("Pause", "text-button", () => void pauseHistory(job.id)),
      );
    if (["paused", "failed"].includes(job.state))
      actions.append(
        button("Resume", "text-button", () => void queueHistory(job, false)),
      );
    if (["complete", "failed"].includes(job.state))
      actions.append(
        button("Fresh scan", "text-button", () => void queueHistory(job, true)),
      );
    if (actions.childElementCount) node.append(actions);
    container.append(node);
  }
  if (jobs.length > shown.length)
    container.append(
      el("p", `${jobs.length - shown.length} more imports not shown.`, "hint"),
    );
}
async function queueHistory(job, restart) {
  const actionGeneration = generation;
  importing++;
  invalidate("history", "thread");
  try {
    await request("/v1/history", {
      method: "POST",
      body: JSON.stringify(historyBody(job, restart)),
    });
    if (actionGeneration !== generation) return;
    notice(restart ? "Fresh history scan queued." : "History import queued.");
  } catch (error) {
    if (actionGeneration !== generation) return;
    notice(error.message);
  } finally {
    if (actionGeneration === generation) {
      importing--;
      invalidate("history", "thread");
    }
  }
}
async function pauseHistory(id) {
  const actionGeneration = generation;
  try {
    await request(`/v1/history/${encodeURIComponent(id)}/pause`, {
      method: "POST",
    });
    if (actionGeneration !== generation) return;
    notice("History import paused.");
  } catch (error) {
    if (actionGeneration !== generation) return;
    notice(error.message);
  }
}

// --- Selection and new conversations ---------------------------------------

function stashDraft() {
  if (!selected) return;
  drafts.set(selected, $("text").value);
  draftFiles.set(selected, selectedFiles);
  draftMentions.set(selected, selectedMentions);
}
async function select(id) {
  stashDraft();
  stopFullHistory();
  if (id !== selected) {
    if (selected) previousSelected = selected;
    closeFind();
  }
  selected = id;
  composing = false;
  selectedFiles = draftFiles.get(id) || [];
  selectedMentions = draftMentions.get(id) || [];
  mentionDismissedAt = -1;
  closeMentionSuggestions();
  $("text").value = drafts.get(id) || "";
  $("attachments").value = "";
  autogrow();
  const entry = thread(id);
  entry.scrollToBottom = true;
  syncTypingIndicator();
  invalidate("list", "thread", "compose");
  receiptAttempts.delete(id);
  try {
    if (!entry.fetched) await loadThread(id);
  } catch (error) {
    notice(error.message);
  }
  scheduleReadReceipt();
}
function deselect() {
  stashDraft();
  stopFullHistory();
  closeFind();
  closeMentionSuggestions();
  if (selected) previousSelected = selected;
  selected = "";
  composing = false;
  syncTypingIndicator();
  invalidate("list", "thread");
}
function maybeSelectCreatedConversation() {
  if (!createdConversation || createdConversation.selecting) return;
  const tracked = outbox.get(createdConversation.outboxID);
  if (
    tracked &&
    ["canceled", "rejected", "ambiguous"].includes(tracked.state)
  ) {
    // A request that did not produce a conversation comes back as a filled-in
    // compose view, so the recipients it was for can be reviewed and resubmitted.
    $("people-dialog").close();
    composeLocked = false;
    composePicker.lock(false);
    composePicker.set(recipientsOf(tracked.request?.recipients || []));
    $("group-name").value = tracked.request?.group_name || "";
    composing = true;
    $("conversation-status").textContent = `${tracked.state}: ${
      tracked.detail || "Conversation was not created."
    } Review the recipients before submitting a new request.`;
    createdConversation = undefined;
    invalidate("thread", "newchat");
    return;
  }
  const conversationID =
    createdConversation.conversationID || tracked?.conversation_id;
  if (!conversationID) {
    $("conversation-status").textContent =
      tracked?.detail || "Waiting for the phone to create the conversation…";
    return;
  }
  createdConversation.conversationID = conversationID;
  if (!conversations.has(conversationID)) {
    $("conversation-status").textContent =
      "Conversation accepted; waiting for its stored record…";
    return;
  }
  createdConversation.selecting = true;
  queueMicrotask(() => {
    createdConversation = undefined;
    $("conversation-status").textContent = "";
    resetCompose();
    void select(conversationID);
  });
}
const normalizeOutbox = (response) => response?.outbox || response;

// Rebuilds picker entries from bare addresses, naming them from the address
// book so a resubmitted request still reads as people rather than numbers.
function recipientsOf(addresses) {
  return addresses.map(
    (address) =>
      contactBook.contacts.find((contact) => contact.address === address) ||
      typedRecipient(address) || { id: "", name: "", address },
  );
}
function resetCompose() {
  pendingConversation = undefined;
  composeLocked = false;
  composePicker.clear();
  $("group-name").value = "";
  $("conversation-status").textContent = "";
  $("create-conversation").textContent = "Create";
  invalidate("newchat");
}
async function createConversation() {
  if (!pendingConversation) {
    const recipients = composePicker.recipients();
    if (!recipients.length) {
      $("conversation-status").textContent =
        "Choose a contact, or type an international number such as +14155550100.";
      return;
    }
    pendingConversation = newConversationRequest(
      recipients,
      recipients.length > 1 ? $("group-name").value : "",
    );
  }
  const pending = pendingConversation;
  creatingConversation = true;
  composeLocked = true;
  composePicker.lock(true);
  $("create-conversation").disabled = true;
  $("conversation-status").textContent = "Requesting conversation…";
  invalidate("newchat");
  try {
    const result = normalizeOutbox(
      await request("/v1/conversations", {
        method: "POST",
        headers: { "Idempotency-Key": pending.key },
        body: JSON.stringify(pending.body),
      }),
    );
    if (pending !== pendingConversation) return;
    pendingConversation = undefined;
    createdConversation = {
      outboxID: result.id,
      conversationID: result.conversation_id || "",
    };
    $("conversation-status").textContent =
      "Conversation request accepted. Waiting for your phone…";
    maybeSelectCreatedConversation();
  } catch (error) {
    if (pending !== pendingConversation) return;
    $("conversation-status").textContent =
      `${error.message} Retry preserves the same idempotency key and recipients.`;
  } finally {
    creatingConversation = false;
    if (pending === pendingConversation) {
      $("create-conversation").textContent = "Retry";
    } else {
      composeLocked = false;
      composePicker.lock(false);
      $("create-conversation").textContent = "Create";
    }
    $("create-conversation").disabled = false;
    invalidate("newchat");
  }
}

// --- Reactions, uploads, sending -------------------------------------------

async function startReaction(
  messageID,
  emoji,
  remove = false,
  conversationID = selected,
) {
  if (!conversationID) return;
  if (!remove) rememberReaction(emoji);
  const key = reactionKey(conversationID, messageID, emoji, remove);
  if (!pendingReactions.has(key))
    pendingReactions.set(key, {
      conversationID,
      request: newReactionRequest(messageID, emoji, remove),
      sending: false,
    });
  await submitReaction(key);
}

// The catalog is a large generated module, so it is fetched the first time
// somebody looks past the quick row.
async function openEmojiPicker(messageID) {
  emojiTarget = { conversationID: selected, messageID };
  $("emoji-search").value = "";
  emojiGroup = undefined;
  $("emoji-grid").replaceChildren();
  $("emoji-tabs").replaceChildren();
  openDialog("emoji-dialog");
  if (!emojiCatalog) {
    $("emoji-status").textContent = "Loading emoji…";
    try {
      emojiCatalog = await import("/emoji.mjs");
    } catch {
      $("emoji-status").textContent =
        "Emoji list unavailable. Reload and try again.";
      return;
    }
    if (!$("emoji-dialog").open) return;
  }
  renderEmojiTabs();
  renderEmojiGrid();
  $("emoji-search").focus();
}
function emojiCategories() {
  const recents = recentReactions().map(
    (emoji) => emojiCatalog.lookupEmoji(emoji) || { emoji, label: emoji },
  );
  return recents.length
    ? [{ name: "Recent", tab: "🕘", emoji: recents }, ...emojiCatalog.GROUPS]
    : emojiCatalog.GROUPS;
}
function renderEmojiTabs() {
  $("emoji-tabs").replaceChildren(
    ...emojiCategories().map((category) => {
      const tab = button(
        category.tab || category.emoji[0]?.emoji || "?",
        "emoji-tab",
        () => {
          emojiGroup = category.name;
          $("emoji-search").value = "";
          renderEmojiGrid();
        },
      );
      tab.dataset.group = category.name;
      tab.title = category.name;
      tab.setAttribute("aria-label", category.name);
      return tab;
    }),
  );
}
function renderEmojiGrid() {
  const query = $("emoji-search").value.trim();
  let entries;
  if (query) {
    entries = emojiCatalog.searchEmoji(query);
    $("emoji-status").textContent = entries.length
      ? ""
      : `No emoji match “${query}”.`;
  } else {
    const categories = emojiCategories();
    const category =
      categories.find((entry) => entry.name === emojiGroup) || categories[0];
    emojiGroup = category.name;
    entries = category.emoji;
    $("emoji-status").textContent = "";
  }
  $("emoji-grid").replaceChildren(
    ...entries.map((entry) => {
      const choice = button(entry.emoji, "emoji-choice");
      choice.dataset.emoji = entry.emoji;
      choice.title = entry.label || entry.emoji;
      choice.setAttribute("aria-label", entry.label || entry.emoji);
      return choice;
    }),
  );
  for (const tab of $("emoji-tabs").children)
    tab.setAttribute(
      "aria-current",
      String(!query && tab.dataset.group === emojiGroup),
    );
  $("emoji-grid").scrollTop = 0;
}
async function submitReaction(key) {
  const pending = pendingReactions.get(key);
  if (!pending || pending.sending) return;
  pending.sending = true;
  invalidate("thread");
  try {
    await request(
      `/v1/conversations/${encodeURIComponent(pending.conversationID)}/reactions`,
      {
        method: "POST",
        headers: { "Idempotency-Key": pending.request.key },
        body: JSON.stringify(pending.request.body),
      },
    );
    if (pendingReactions.get(key) !== pending) return;
    pendingReactions.delete(key);
  } catch (error) {
    if (pendingReactions.get(key) !== pending) return;
    notice(`${error.message} Retry reuses the same request.`);
  } finally {
    pending.sending = false;
    invalidate("thread");
  }
}
async function uploadFiles(pending) {
  while (pending.uploadIDs.length < pending.files.length) {
    const file = pending.files[pending.uploadIDs.length];
    pending.progress = `Uploading ${pending.uploadIDs.length + 1} of ${pending.files.length}: ${file.name}`;
    invalidate("compose");
    const upload = await request(
      `/v1/uploads?name=${encodeURIComponent(file.name)}`,
      {
        method: "POST",
        headers: { "Content-Type": file.type || "application/octet-stream" },
        body: file,
      },
    );
    if (!upload?.id) throw new Error("Upload response did not include an ID.");
    pending.uploadIDs.push(upload.id);
  }
}
function clearPendingSend(pending) {
  clearTimeout(pending.retryTimer);
  pending.retryTimer = undefined;
  if (pendingSends.get(pending.conversationID) === pending)
    pendingSends.delete(pending.conversationID);
}
function clearPendingSends() {
  for (const pending of [...pendingSends.values()]) clearPendingSend(pending);
}
async function sendMessage(conversationID = selected) {
  let pendingSend = pendingSends.get(conversationID);
  if (pendingSend?.sending) return;
  if (!pendingSend) {
    if (conversationID !== selected) return;
    const text = $("text").value;
    try {
      validateAttachments(selectedFiles);
    } catch (error) {
      notice(error.message);
      return;
    }
    if (!text.trim() && !selectedFiles.length) return;
    const mentions = resolveMentions(
      text,
      conversations.get(selected),
      selectedMentions,
    );
    pendingSend = {
      conversationID: selected,
      files: [...selectedFiles],
      uploadIDs: [],
      text,
      replyTo: replyTarget()?.id || "",
      mentions,
      requests: undefined,
      progress: "",
      error: "",
      sending: false,
      failures: 0,
      retryTimer: undefined,
    };
    pendingSends.set(conversationID, pendingSend);
  }
  closeMentionSuggestions();
  const pending = pendingSend,
    sendGeneration = generation;
  const current = () =>
    sendGeneration === generation &&
    pendingSends.get(conversationID) === pending;
  clearTimeout(pending.retryTimer);
  pending.retryTimer = undefined;
  pending.sending = true;
  pending.error = "";
  invalidate("compose");
  try {
    await uploadFiles(pending);
    pending.requests ||= splitRequests(
      pending.conversationID,
      pending.text,
      pending.uploadIDs,
      status.network,
      pending.replyTo,
      pending.mentions || [],
    );
    for (const item of pending.requests) {
      if (item.queued) continue;
      pending.progress =
        pending.requests.length > 1
          ? `Sending ${item.body.attachment_ids.length ? "attachments" : "caption"}…`
          : "Sending…";
      invalidate("compose");
      await request("/v1/messages", {
        method: "POST",
        headers: { "Idempotency-Key": item.key },
        body: JSON.stringify(item.body),
      });
      item.queued = true;
    }
    if (!current()) return;
    clearPendingSend(pending);
    drafts.delete(conversationID);
    draftFiles.delete(conversationID);
    replyTargets.delete(conversationID);
    draftMentions.delete(conversationID);
    thread(conversationID).scrollToBottom = true;
    if (conversationID === selected) {
      selectedFiles = [];
      selectedMentions = [];
      mentionDismissedAt = -1;
      $("attachments").value = "";
      $("text").value = "";
      autogrow();
      if (!composing) $("text").focus();
    }
  } catch (error) {
    if (!current()) return;
    pending.progress = "";
    pending.failures++;
    const delay = sendRetryDelay(error, pending.failures);
    if (delay) {
      pending.error = `${error.message} Retrying in ${Math.round(delay / 1000)} s.`;
      pending.retryTimer = setTimeout(() => {
        pending.retryTimer = undefined;
        if (current()) void sendMessage(conversationID);
      }, delay);
    } else {
      pending.error = `${error.message} Retry keeps the same message and finished uploads.`;
    }
    if (conversationID !== selected && (!delay || pending.failures === 1))
      notice(
        `Message to ${displayName(conversations.get(conversationID))} not sent yet. ${
          delay ? "Retrying in the background." : pending.error
        }`,
      );
  } finally {
    if (sendGeneration === generation) {
      pending.sending = false;
      invalidate("compose", "thread");
    }
  }
}
function typingContentPresent(value = $("text").value) {
  return !!value.trim() || selectedFiles.length > 0;
}
let typingScheduledFor = "";
function scheduleTyping(value = $("text").value) {
  if (
    !token ||
    !selected ||
    providerState !== "connected" ||
    !$("send-typing").checked ||
    !typingContentPresent(value) ||
    pendingSends.has(selected)
  )
    return;
  if (typingTimer && typingScheduledFor === selected) return;
  clearTimeout(typingTimer);
  const delay = Math.max(0, 4000 - (Date.now() - lastTypingAt));
  const conversationID = selected;
  typingScheduledFor = conversationID;
  typingTimer = setTimeout(async () => {
    typingTimer = undefined;
    typingScheduledFor = "";
    const typingGeneration = generation;
    if (
      conversationID !== selected ||
      providerState !== "connected" ||
      !$("send-typing").checked ||
      !typingContentPresent()
    )
      return;
    lastTypingAt = Date.now();
    try {
      await request(
        `/v1/conversations/${encodeURIComponent(conversationID)}/typing`,
        { method: "POST" },
      );
    } catch (error) {
      if (typingGeneration === generation && error.status !== 503)
        notice(error.message);
    }
  }, delay);
}

// --- Notifications ----------------------------------------------------------

// Matches the bridge's web push window: history imports and status changes
// replay old messages through the live stream, and none of them are news.
const NOTIFY_WINDOW = 5 * 60 * 1000;
// A window parked on a hidden workspace still reports itself visible, so
// only one that also holds focus counts as somebody looking at it.
const watching = () => !document.hidden && document.hasFocus();
const notified = new Set();
function notifyIncoming(message) {
  if (
    !$("notify").checked ||
    Date.now() - new Date(message.time).getTime() > NOTIFY_WINDOW ||
    (!desktop &&
      (typeof Notification !== "function" ||
        Notification.permission !== "granted")) ||
    message.direction !== "incoming" ||
    message.deleted ||
    notified.has(message.id) ||
    (watching() && message.conversation_id === selected)
  )
    return;
  notified.add(message.id);
  const conversation = conversations.get(message.conversation_id);
  const sender = conversation?.participants?.find(
    (participant) => participant.id === message.sender_id,
  );
  const title = conversation?.name || sender?.name || "New message";
  const body =
    message.text ||
    (message.attachments?.length ? "Attachment" : "New message");
  const text =
    sender && conversation?.participants?.length > 2
      ? `${sender.name || sender.address}: ${body}`
      : body;
  if (desktop) {
    void desktop("notify", { title, body: text }).catch(() => {});
    return;
  }
  const notification = new Notification(title, { body: text, tag: message.id });
  notification.onclick = () => {
    window.focus();
    void select(message.conversation_id);
    notification.close();
  };
}
// Browsers hear about outages through web push; the desktop app has none.
function notifyOutage(before, after) {
  if (!desktop || !$("notify").checked) return;
  const label = status.network === "whatsapp" ? "WhatsApp" : "Messages";
  if (!before?.announced && after?.announced)
    void desktop("notify", {
      title: `${label} connection lost`,
      body: `Your phone has not been reachable since ${clockTime(new Date(after.since))}. Messages may be delayed until it is.`,
    }).catch(() => {});
  else if (before?.announced && !after)
    void desktop("notify", {
      title: `${label} connection restored`,
      body: "Your phone is reachable again.",
    }).catch(() => {});
}
// Base64url as the Push API wants it for the server's VAPID public key.
function decodeKey(value) {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(padded.padEnd(Math.ceil(padded.length / 4) * 4, "="));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}
async function pushRegistration() {
  if (!("serviceWorker" in navigator) || !("PushManager" in window))
    throw new Error(
      "This browser cannot deliver notifications in the background.",
    );
  return navigator.serviceWorker.ready;
}
async function enablePush() {
  if (typeof Notification !== "function")
    throw new Error("This browser has no notification support.");
  if (Notification.permission === "default")
    await Notification.requestPermission();
  if (Notification.permission !== "granted")
    throw new Error("Browser notifications were not allowed.");
  const state = await request("/v1/push");
  if (!state.enabled || !state.public_key)
    throw new Error("This bridge has notifications turned off.");
  const registration = await pushRegistration();
  const subscription =
    (await registration.pushManager.getSubscription()) ||
    (await registration.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: decodeKey(state.public_key),
    }));
  await request("/v1/push/subscriptions", {
    method: "POST",
    body: JSON.stringify(subscription),
  });
}
async function disablePush() {
  if (!("serviceWorker" in navigator)) return;
  const registration = await navigator.serviceWorker.getRegistration();
  const subscription = await registration?.pushManager.getSubscription();
  if (!subscription) return;
  await request("/v1/push/subscriptions", {
    method: "DELETE",
    body: JSON.stringify({ endpoint: subscription.endpoint }),
  }).catch(() => {});
  await subscription.unsubscribe().catch(() => {});
}
$("notify").onchange = async () => {
  const wanted = $("notify").checked;
  $("notify").disabled = true;
  try {
    if (desktop) notice(wanted ? "Notifications on." : "Notifications off.");
    else if (wanted) {
      await enablePush();
      notice("Notifications on, including while this app is closed.");
    } else {
      await disablePush();
      notice("Notifications off on this device.");
    }
    localStorage.setItem("notify", wanted ? "1" : "");
  } catch (error) {
    $("notify").checked = false;
    localStorage.setItem("notify", "");
    notice(error.message);
  } finally {
    $("notify").disabled = false;
    renderNotifyControls();
  }
};
$("test-notification").onclick = async () => {
  $("test-notification").disabled = true;
  try {
    await request("/v1/push/test", { method: "POST" });
    notice("Test notification sent to every subscribed device.");
  } catch (error) {
    notice(error.message);
  } finally {
    $("test-notification").disabled = false;
  }
};
function renderNotifyControls() {
  $("test-notification").hidden = !$("notify").checked;
}
$("notify").checked =
  !!localStorage.getItem("notify") &&
  (!!desktop ||
    (typeof Notification === "function" &&
      Notification.permission === "granted"));
renderNotifyControls();

// --- Lock / unlock ----------------------------------------------------------

function clearPrivateUI() {
  pushSynced = false;
  clearPreviews();
  notified.clear();
  receiptAttempts.clear();
  clearTimeout(receiptTimer);
  clearPendingSends();
  pendingConversation = createdConversation = undefined;
  selectedFiles = [];
  selectedMentions = [];
  mentionDismissedAt = -1;
  closeMentionSuggestions();
  drafts.clear();
  draftFiles.clear();
  draftMentions.clear();
  conversations.clear();
  dirtyConversations.clear();
  conversationOrder = undefined;
  listStructureDirty = true;
  renderedSelected = "";
  listRenderedDay = "";
  outbox.clear();
  outboxVersions.clear();
  historyJobs.clear();
  threads.clear();
  listNodes.clear();
  listNodePool.length = 0;
  listRowHeightMeasured = false;
  seenListIDs.clear();
  listItems = [];
  listWindowStart = 0;
  listWindowEnd = 0;
  listRendered = false;
  threadNodes.clear();
  threadNodesFor = "";
  threadWindowStart = 0;
  threadWindowEnd = 0;
  threadWindowLayout = undefined;
  threadRenderState = undefined;
  typingScheduledFor = "";
  threadHeaderConversation =
    threadHeaderSignature =
    threadContextConversation =
    threadContextReactions =
    threadContextValue =
    renderedLayout =
    renderedContext =
      undefined;
  renderedAttachmentsKey = "";
  statusSignature = "";
  selected = "";
  previousSelected = "";
  composing = false;
  cursor = conversationCursor = outboxCursor = historyCursor = 0;
  typingUntil = 0;
  typingConversation = "";
  syncTypingIndicator();
  status = {};
  waQRValue = "";
  if (waQRURL) URL.revokeObjectURL(waQRURL);
  waQRURL = "";
  $("wa-qr").removeAttribute("src");
  $("wa-code").textContent = "";
  providerState = "offline";
  creatingConversation = false;
  importing = 0;
  clearTimeout(typingTimer);
  clearTimeout(pairingPoll);
  typingTimer = undefined;
  pairingPoll = undefined;
  pairingPanelOpen = false;
  pairingState = {};
  lastTypingAt = 0;
  drafts.clear();
  draftFiles.clear();
  pendingReactions.clear();
  closeFind();
  for (const dialog of document.querySelectorAll("dialog")) dialog.close();
  closeMenus();
  notice("");
  for (const id of [
    "provider-detail",
    "sync-status",
    "conversation-status",
    "thread-title",
    "thread-info",
    "pairing-status",
    "pairing-emoji",
    "wa-code",
    "wa-recovery-status",
    "history-summary",
  ])
    $(id).textContent = "";
  for (const id of [
    "search",
    "recipients",
    "text",
    "attachments",
    "bridge-url",
    "pairing-ticket",
    "wa-phone",
  ])
    $(id).value = "";
  autogrow();
  contactBook = { contacts: [], stale: false };
  peopleConversation = "";
  addPicker.clear();
  resetCompose();
  $("pairing-fields").hidden = true;
  $("connection-actions").hidden = true;
  $("banner").hidden = true;
  $("session-boundary").hidden = true;
  $("rows").replaceChildren();
  $("history-jobs").replaceChildren();
  $("selected-attachments").replaceChildren();
  $("typing").hidden = true;
  document.body.classList.remove("thread-open");
  renderStatus();
  renderList();
  renderThread();
}
// --- Loading screen ---------------------------------------------------------

// A step that goes this long without any sign of life is abandoned, and one
// quiet for SLOW_STEP says so and counts down. The keyring gets longer because
// it may be waiting on the user to unlock it.
const STALL_TIMEOUT = 20000;
const KEYRING_TIMEOUT = 90000;
const SLOW_STEP = 4000;
const BRIDGE_SLOW = "The bridge has not answered yet.";
const plural = (n, noun) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const LOAD_STEPS = {
  bridge: {
    label: "Read saved bridge address",
    slow: "The desktop app has not answered yet.",
    done: (url) => (url ? normalizeBase(url) : "None saved"),
  },
  token: {
    label: "Read saved token",
    slow: "Waiting on the system keyring. It may be asking you to unlock it.",
    timeout: KEYRING_TIMEOUT,
    done: (saved) => (saved ? "Found" : "None saved"),
  },
  status: {
    label: "Check bridge and phone status",
    slow: BRIDGE_SLOW,
    done: (st) => `Phone ${(st?.state || "offline").replaceAll("_", " ")}`,
  },
  conversations: {
    label: "Download conversation list",
    slow: BRIDGE_SLOW,
    done: (cs) => plural(cs?.conversations?.length || 0, "conversation"),
  },
  outbox: {
    label: "Download unsent messages",
    slow: BRIDGE_SLOW,
    done: (os) => {
      const unsent = (os?.outbox || []).filter((item) =>
        ["queued", "sending"].includes(item.state),
      ).length;
      return unsent ? `${unsent} queued` : "Nothing queued";
    },
  },
  history: {
    label: "Check history imports",
    slow: BRIDGE_SLOW,
    optional: true,
    done: (hs) => plural(hs?.jobs?.length || 0, "import job"),
  },
};
const FETCH_STEPS = ["status", "conversations", "outbox", "history"];
const SCREENS = ["connect", "login", "loading", "app"];

let loading, loadingTicker;
function showScreen(id) {
  for (const screen of SCREENS) $(screen).hidden = screen !== id;
  if (id !== "loading") {
    clearInterval(loadingTicker);
    loadingTicker = undefined;
  }
}

function bridgeLabel() {
  return apiBase || location.origin;
}

function beginLoading(keys) {
  loading = {
    failed: false,
    steps: keys.map((key) => ({ key, ...LOAD_STEPS[key], state: "pending" })),
  };
  $("loading-steps").replaceChildren(
    ...loading.steps.map((step) => {
      const node = el("li", undefined, "load-step");
      node.append(
        el("span", undefined, "load-mark"),
        el("span", step.label, "load-label"),
        el("span", "", "load-time"),
        el("span", "", "load-detail"),
      );
      step.node = node;
      return node;
    }),
  );
  $("loading-actions").hidden = true;
  showScreen("loading");
  clearInterval(loadingTicker);
  loadingTicker = setInterval(renderLoading, 200);
  renderLoading();
}

const STEP_MARKS = { done: "check", failed: "close", skipped: "info" };
function seconds(ms) {
  return `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)} s`;
}
function renderLoading() {
  if (!loading) return;
  const now = performance.now();
  const { steps, failed } = loading;
  const finished = steps.filter((step) =>
    ["done", "skipped"].includes(step.state),
  ).length;
  const active = steps.some((step) => step.state === "active");
  for (const step of steps) {
    const node = step.node;
    const quiet = now - step.lastActivity;
    const slow = step.state === "active" && quiet > SLOW_STEP;
    node.className = `load-step ${step.state}${slow ? " slow" : ""}`;
    const mark = node.querySelector(".load-mark");
    if (mark.dataset.icon !== (STEP_MARKS[step.state] || "")) {
      mark.dataset.icon = STEP_MARKS[step.state] || "";
      mark.replaceChildren(
        ...(STEP_MARKS[step.state] ? [icon(STEP_MARKS[step.state])] : []),
      );
    }
    node.querySelector(".load-time").textContent = step.started
      ? seconds((step.finished || now) - step.started)
      : "";
    node.querySelector(".load-detail").textContent =
      step.state !== "active"
        ? step.detail || ""
        : slow
          ? `${step.slow} Giving up in ${Math.max(
              1,
              Math.ceil((step.timeout - quiet) / 1000),
            )} s.`
          : step.activity;
  }
  const bar = $("loading-bar");
  bar.className = `load-bar${active ? " active" : ""}${failed ? " failed" : ""}`;
  bar.style.setProperty("--progress", `${(finished / steps.length) * 100}%`);
  bar.setAttribute("aria-valuemax", steps.length);
  bar.setAttribute("aria-valuenow", finished);
  $("loading-target").textContent =
    apiBase || !desktop ? `Bridge: ${bridgeLabel()}` : "";
  const title = failed
    ? "Couldn't load your messages"
    : `Loading your messages (${finished} of ${steps.length})`;
  if ($("loading-title").textContent !== title)
    $("loading-title").textContent = title;
  $("loading").setAttribute("aria-busy", String(!failed));
}

// Runs one step of the current load, aborting it when it shows no sign of life
// for its timeout. Desktop calls cannot be aborted, so the step stops
// waiting on them instead.
async function runStep(key, work) {
  const step = loading?.steps.find((candidate) => candidate.key === key);
  if (!step) return work({});
  step.timeout ??= STALL_TIMEOUT;
  const parent = abort;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  parent.signal.addEventListener("abort", cancel, { once: true });
  let stalled = false,
    received = -1,
    timer;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      stalled = true;
      controller.abort();
    }, step.timeout);
  };
  const stopped = new Promise((_, reject) =>
    controller.signal.addEventListener("abort", () =>
      reject(new DOMException("Aborted", "AbortError")),
    ),
  );
  step.state = "active";
  step.started = step.lastActivity = performance.now();
  step.activity = FETCH_STEPS.includes(key) ? "Waiting for the bridge…" : "";
  arm();
  renderLoading();
  try {
    const result = await Promise.race([
      work({
        signal: controller.signal,
        onProgress: (bytes) => {
          arm();
          received = bytes;
          step.lastActivity = performance.now();
          step.activity = bytes
            ? `Receiving… ${formatSize(bytes)}`
            : "Receiving…";
        },
      }),
      stopped,
    ]);
    step.state = "done";
    step.detail = [step.done(result), received >= 1024 && formatSize(received)]
      .filter(Boolean)
      .join(" · ");
    return result;
  } catch (error) {
    if (stalled) {
      const waited = seconds(step.timeout);
      error = new Error(
        received >= 0
          ? `The bridge stopped sending data for ${waited}.`
          : FETCH_STEPS.includes(key)
            ? `No response from the bridge after ${waited}.`
            : `No answer after ${waited}.`,
      );
    } else if (error.name === "AbortError" && parent.signal.aborted) {
      step.state = "cancelled";
      step.detail = "Stopped";
      throw error;
    } else if (error instanceof TypeError)
      error = new Error(
        `Couldn't reach ${bridgeLabel()}. Check the address and your network.`,
      );
    else if (typeof error === "string") error = new Error(error);
    step.state = step.optional ? "skipped" : "failed";
    step.detail = step.optional ? `Skipped: ${error.message}` : error.message;
    throw error;
  } finally {
    step.finished = performance.now();
    clearTimeout(timer);
    parent.signal.removeEventListener("abort", cancel);
    controller.abort();
    renderLoading();
  }
}

function failLoading() {
  // Stops whatever the failed step's siblings are still waiting on.
  abort?.abort();
  loading.failed = true;
  for (const step of loading.steps)
    if (step.state === "pending") {
      step.state = "cancelled";
      step.detail = "Not started";
    }
  $("loading-actions").hidden = false;
  $("loading-bridge").hidden = !desktop;
  $("loading-token").hidden = desktop && !apiBase;
  renderLoading();
  $("loading-retry").focus();
}

// --- Unlock flow ------------------------------------------------------------

function showLogin(error = "") {
  showScreen("login");
  $("login-error").textContent = error;
  $("token").focus();
}

function lock() {
  abort?.abort();
  generation++;
  token = "";
  lastAttempt = undefined;
  loading = undefined;
  clearPrivateUI();
}

// attempt.token is a token the user typed or a link carried (source "link").
// Without one the desktop app's saved token is used, and readBridge also reads
// its saved bridge address.
let lastAttempt;
async function unlock(attempt) {
  lastAttempt = attempt;
  abort?.abort();
  abort = new AbortController();
  const attemptGeneration = ++generation;
  const current = () => attemptGeneration === generation;
  token = "";
  beginLoading([
    ...(attempt.readBridge ? ["bridge"] : []),
    ...(attempt.token ? [] : ["token"]),
    ...FETCH_STEPS,
  ]);
  try {
    if (attempt.readBridge) {
      const saved = await runStep("bridge", () => desktop("get_bridge_url"));
      if (!current()) return;
      if (!saved) return showConnect();
      apiBase = normalizeBase(saved);
    }
    let candidate = attempt.token;
    if (!candidate) {
      candidate = await runStep("token", () => desktop("get_token"));
      if (!current()) return;
      if (!candidate) return showLogin();
    }
    token = candidate;
    await loadAll({ track: runStep });
    if (!current()) return;
    lastAttempt = loading = undefined;
    showScreen("app");
    notice("");
    if (desktop) void desktop("save_token", { token }).catch(() => {});
    void stream(generation);
  } catch (error) {
    if (!current()) return;
    token = "";
    if (error.status === 401) {
      abort.abort();
      lastAttempt = loading = undefined;
      return showLogin(
        attempt.source === "link"
          ? "The bridge rejected the token from the link. Enter the current one."
          : attempt.token
            ? "The bridge rejected that token."
            : "The bridge rejected the saved token. Enter the current one.",
      );
    }
    failLoading();
  }
}

$("login-form").onsubmit = (event) => {
  event.preventDefault();
  const typed = $("token").value.trim();
  $("token").value = "";
  void unlock({ token: typed });
};
$("loading-retry").onclick = () => void unlock(lastAttempt || {});
$("loading-token").onclick = () => {
  lock();
  showLogin();
};
$("loading-bridge").onclick = () => showConnect(apiBase);
$("logout").onclick = () => {
  if (desktop) void desktop("clear_token").catch(() => {});
  lock();
  showLogin();
};

// --- Wiring -----------------------------------------------------------------

$("search").oninput = () => invalidate("list");
$("adopt-records").onclick = async () => {
  const actionGeneration = generation;
  adopting = true;
  invalidate("status");
  try {
    const result = await request("/v1/pairing/adopt", { method: "POST" });
    if (actionGeneration !== generation) return;
    notice(`${result.adopted} stored records now belong to this phone.`);
    await loadAll();
  } catch (error) {
    if (actionGeneration !== generation) return;
    notice(error.message);
  } finally {
    adopting = false;
    invalidate("status");
  }
};
$("open-pairing").onclick = () => openDialog("pairing-dialog");
$("settings-pairing").onclick = () => {
  $("settings-dialog").close();
  openDialog("pairing-dialog");
};
$("open-settings").onclick = () => {
  if (desktop && !appInfo)
    void desktop("app_info")
      .then((info) => {
        appInfo = info;
        renderAbout();
      })
      .catch(() => {});
  openDialog("settings-dialog");
};
$("open-history").onclick = () => openDialog("history-dialog");
async function startPairing(reuseSignIn = false) {
  if (
    [...pendingSends.values()].some((pending) => pending.sending) ||
    creatingConversation ||
    [...pendingReactions.values()].some((pending) => pending.sending)
  ) {
    $("pairing-status").textContent =
      "Wait for the active browser request to finish, then start pairing.";
    return;
  }
  const actionGeneration = generation;
  $("start-pairing").disabled = true;
  $("repair-pairing").disabled = true;
  try {
    const state = await request(
      reuseSignIn ? "/v1/pairing/repair" : "/v1/pairing/start",
      {
        method: "POST",
        body: JSON.stringify({ new_phone: $("pairing-new-phone").checked }),
      },
    );
    if (actionGeneration !== generation) return;
    pairingState = state;
    const clearedLocalRetry =
      pendingSends.size > 0 ||
      !!pendingConversation ||
      pendingReactions.size > 0;
    clearPendingSends();
    pendingConversation = undefined;
    pendingReactions.clear();
    $("recipients").disabled = false;
    $("create-conversation").textContent = "Create";
    invalidate("thread", "compose");
    renderPairing();
    if (clearedLocalRetry)
      notice(
        "Pairing changed; review the recipient and submit each operation again.",
      );
    schedulePairingPoll();
  } catch (error) {
    if (actionGeneration !== generation) return;
    renderPairing();
    $("pairing-status").textContent = error.message;
  }
}
$("start-pairing").onclick = () => startPairing();
$("wa-qr-start").onclick = () => startPairing();
async function configureRecovery(enabled) {
  const actionGeneration = generation;
  try {
    const state = await request("/v1/pairing/recovery", {
      method: "PUT",
      body: JSON.stringify({
        enabled,
        phone_number: enabled ? $("wa-phone").value.trim() : "",
        resume: enabled,
      }),
    });
    if (actionGeneration !== generation) return;
    pairingState = state;
    renderPairing();
    schedulePairingPoll();
  } catch (error) {
    if (actionGeneration !== generation) return;
    $("pairing-status").textContent = error.message;
  }
}
$("wa-recovery-enable").onclick = () => configureRecovery(true);
$("wa-recovery-disable").onclick = () => configureRecovery(false);
$("wa-phone-start").onclick = async () => {
  try {
    pairingState = await request("/v1/pairing/phone", {
      method: "POST",
      body: JSON.stringify({
        phone_number: $("wa-phone").value.trim(),
        new_phone: $("pairing-new-phone").checked,
      }),
    });
    renderPairing();
    schedulePairingPoll();
  } catch (error) {
    $("pairing-status").textContent = error.message;
  }
};

$("repair-pairing").onclick = () => startPairing(!pairingState.agent_enrolled);
$("cancel-pairing").onclick = async () => {
  const actionGeneration = generation;
  $("cancel-pairing").disabled = true;
  try {
    const state = await request("/v1/pairing/cancel", { method: "POST" });
    if (actionGeneration !== generation) return;
    pairingState = state;
    renderPairing();
    schedulePairingPoll();
  } catch (error) {
    if (actionGeneration !== generation) return;
    $("pairing-status").textContent = error.message;
  } finally {
    $("cancel-pairing").disabled = false;
  }
};
for (const copy of document.querySelectorAll("[data-copy]"))
  copy.onclick = async () => {
    const input = $(copy.dataset.copy);
    try {
      await navigator.clipboard.writeText(input.value);
    } catch {
      input.select();
      document.execCommand("copy");
      input.setSelectionRange(0, 0);
    }
    $("pairing-status").textContent = "Copied.";
  };
$("new-conversation").onclick = () => {
  stashDraft();
  composing = true;
  invalidate("thread", "newchat");
  void loadContacts();
  $("recipients").focus();
};
$("cancel-conversation").onclick = () => {
  resetCompose();
  composing = false;
  invalidate("thread");
};
$("new-conversation-form").onsubmit = (event) => {
  event.preventDefault();
  void createConversation();
};
for (const back of document.querySelectorAll("[data-back]"))
  back.onclick = () => {
    if (composing) $("cancel-conversation").onclick();
    else deselect();
  };
async function syncRecent() {
  try {
    await request("/v1/sync", { method: "POST" });
    notice("Recent-history check requested.");
  } catch (error) {
    notice(error.message);
  }
}
$("sync").onclick = syncRecent;
$("settings-sync").onclick = syncRecent;
async function retryConnection() {
  $("retry-connection").disabled = true;
  try {
    await request("/v1/connection/restart", { method: "POST" });
    notice("Connection restart requested.");
    void pollStatus();
  } catch (error) {
    notice(error.message);
  } finally {
    $("retry-connection").disabled = false;
  }
}
$("retry-connection").onclick = retryConnection;
$("import-all").onclick = async () => {
  const actionGeneration = generation;
  importing++;
  invalidate("history", "thread");
  const results = await Promise.allSettled(
    ["inbox", "archive", "spam"].map((folder) =>
      request("/v1/history", {
        method: "POST",
        body: JSON.stringify({ folder }),
      }),
    ),
  );
  if (actionGeneration !== generation) return;
  importing--;
  const failed = results.filter((result) => result.status === "rejected");
  notice(
    failed.length
      ? `${3 - failed.length} history folders queued; ${failed.length} failed to queue.`
      : "Inbox, archive, and spam imports queued.",
  );
  invalidate("history", "thread");
};
// --- People in a conversation ----------------------------------------------

function renderAddPeople() {
  const conversation = conversations.get(peopleConversation);
  const chosen = addPicker.recipients();
  $("add-people-submit").disabled = !chosen.length;
  // Everyone already here plus everyone chosen is what the phone is asked for,
  // so the button says which of the two outcomes that is.
  const total = others(conversation || {}).length + chosen.length;
  $("add-people-submit").textContent =
    total > 1 ? "Start group with everyone" : "Start conversation";
  addPicker.render();
}
function renderPeople() {
  const conversation = conversations.get(peopleConversation);
  if (!conversation) {
    $("people-dialog").close();
    return;
  }
  $("people-title").textContent = isGroup(conversation)
    ? displayName(conversation)
    : "People";
  const list = $("people-list");
  list.replaceChildren();
  for (const person of participantList(conversation)) {
    const row = el("div", undefined, "person-row");
    const avatar = el("span", initials(person.name), "avatar");
    avatar.style.background = avatarColor(person.name);
    if (!avatar.textContent) avatar.append(icon("person"));
    row.append(avatar);
    const text = el("span", undefined, "contact-text");
    text.append(el("span", person.name, "name"));
    if (person.detail) text.append(el("span", person.detail, "detail"));
    row.append(text);
    list.append(row);
  }
  // A read-only conversation belongs to a previous pairing, and nothing can be
  // addressed from it.
  $("add-people").hidden = conversation.read_only;
  renderAddPeople();
}
function openPeople() {
  if (!selected) return;
  peopleConversation = selected;
  addPicker.clear();
  $("add-people-status").textContent = "";
  renderPeople();
  $("people-dialog").showModal();
  void loadContacts();
}
async function addPeople() {
  const conversation = conversations.get(peopleConversation);
  const recipients = addPicker.recipients();
  if (!conversation || !recipients.length) return;
  const pending = addParticipantsRequest(
    recipients,
    others(conversation).length + recipients.length > 1
      ? displayName(conversation)
      : "",
  );
  $("add-people-submit").disabled = true;
  addPicker.lock(true);
  $("add-people-status").textContent = "Requesting conversation…";
  try {
    const result = normalizeOutbox(
      await request(
        `/v1/conversations/${encodeURIComponent(peopleConversation)}/participants`,
        {
          method: "POST",
          headers: { "Idempotency-Key": pending.key },
          body: JSON.stringify(pending.body),
        },
      ),
    );
    createdConversation = {
      outboxID: result.id,
      conversationID: result.conversation_id || "",
    };
    $("add-people-status").textContent =
      "Request accepted. Waiting for your phone…";
    maybeSelectCreatedConversation();
    // The dialog carries the only copy of that status, so closing it hands the
    // same news to the toast.
    if (createdConversation) {
      $("people-dialog").close();
      notice("Request accepted. Your phone opens the conversation.");
    }
  } catch (error) {
    $("add-people-status").textContent = error.message;
  } finally {
    addPicker.lock(false);
    renderAddPeople();
  }
}
$("open-people").onclick = openPeople;
$("add-people-submit").onclick = () => void addPeople();

$("import-conversation").onclick = () =>
  void queueHistory({ conversation_id: selected }, false);
$("import-status-action").onclick = () =>
  void queueHistory({ conversation_id: selected }, false);
$("compose").onsubmit = (event) => {
  event.preventDefault();
  void sendMessage();
};
$("retry-send").onclick = () => void sendMessage();
$("discard-send").onclick = () => {
  const pendingSend = pendingSends.get(selected);
  if (!pendingSend || pendingSend.sending) return;
  const uploaded = pendingSend.uploadIDs.length;
  clearPendingSend(pendingSend);
  notice(
    uploaded
      ? "Pending message discarded. Already uploaded bytes are no longer attached to a draft."
      : "Pending message discarded.",
  );
  invalidate("compose");
};
$("text").oninput = () => {
  const value = $("text").value;
  if (selected) drafts.set(selected, value);
  mentionDismissedAt = -1;
  autogrow(value);
  renderMentionSuggestions(value);
  scheduleTyping(value);
};
$("text").onclick = () => renderMentionSuggestions();
$("text").onblur = () => closeMentionSuggestions();
function acceptsAttachments() {
  const conversation = conversations.get(selected);
  return conversation && !conversation.read_only && !pendingSends.has(selected);
}
function addAttachments(files) {
  if (!files.length || !acceptsAttachments()) return;
  const next = [...selectedFiles, ...files];
  try {
    validateAttachments(next);
    selectedFiles = next;
    draftFiles.set(selected, selectedFiles);
    scheduleTyping();
  } catch (error) {
    notice(error.message);
  }
  invalidate("compose");
}
function canDropAttachments(target) {
  return (
    target &&
    !$("thread").hidden &&
    $("thread").contains(target) &&
    acceptsAttachments()
  );
}
document.addEventListener("dragover", (event) => {
  if (!event.dataTransfer?.types.includes("Files")) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = canDropAttachments(event.target)
    ? "copy"
    : "none";
});
document.addEventListener("drop", (event) => {
  const files = [...(event.dataTransfer?.files || [])];
  if (!files.length) return;
  event.preventDefault();
  if (canDropAttachments(event.target)) addAttachments(files);
});

async function attachDesktopDrop({ paths, position }) {
  // GTK delivers WebKit a URI list. Tauri supplies the actual OS file paths.
  const scale = /Linux/.test(navigator.userAgent) ? 1 : window.devicePixelRatio;
  const target = document.elementFromPoint(
    position.x / scale,
    position.y / scale,
  );
  if (!paths.length || !canDropAttachments(target)) return;
  const conversationID = selected,
    dropGeneration = generation;
  try {
    const size = validateAttachments([
      ...selectedFiles,
      ...paths.map(() => ({ size: 0 })),
    ]);
    const payload = await desktop("read_dropped_files", {
      paths,
      limit: 20 * 1024 * 1024 - size,
    });
    const bytes = new Uint8Array(payload);
    const view = new DataView(bytes.buffer);
    const decode = new TextDecoder();
    const separator = window.__TAURI__.path.sep();
    let offset = 0;
    const files = paths.map((path) => {
      const size = view.getUint32(offset, true);
      const typeStart = offset + 4;
      const typeEnd = bytes.indexOf(0, typeStart);
      const start = typeEnd + 1;
      offset = start + size;
      return new File(
        [bytes.subarray(start, offset)],
        path.split(separator).pop(),
        {
          type: decode.decode(bytes.subarray(typeStart, typeEnd)),
        },
      );
    });
    if (selected === conversationID && generation === dropGeneration)
      addAttachments(files);
  } catch (error) {
    if (selected === conversationID && generation === dropGeneration)
      notice(String(error));
  }
}

function attachPastedImages(images) {
  addAttachments(
    images.map((image, index) =>
      image.name
        ? image
        : new File([image], pastedImageName(image, index), {
            type: image.type,
            lastModified: image.lastModified,
          }),
    ),
  );
}
$("text").onpaste = async (event) => {
  if (!acceptsAttachments()) return;
  const pasted = pastedImages(event.clipboardData);
  if (pasted.length) {
    event.preventDefault();
    attachPastedImages(pasted);
    return;
  }
  // WebKitGTK can omit images from the paste event. Let it handle text paste
  // while the desktop reads an image from the system clipboard.
  if (!clipboardDataEmpty(event.clipboardData)) return;
  const conversationID = selected,
    pasteGeneration = generation;
  try {
    const payload = desktop ? await desktop("read_clipboard_image") : null;
    const bytes = payload === null ? null : new Uint8Array(payload);
    const images =
      bytes === null
        ? await clipboardImages(navigator.clipboard)
        : bytes.byteLength
          ? [new Blob([bytes], { type: "image/png" })]
          : [];
    if (selected === conversationID && generation === pasteGeneration)
      attachPastedImages(images);
  } catch (error) {
    if (selected === conversationID && generation === pasteGeneration)
      notice(String(error));
  }
};
function cancelReply() {
  if (pendingSends.has(selected) || !replyTargets.delete(selected))
    return false;
  invalidate("compose");
  return true;
}
$("cancel-reply").onclick = () => {
  cancelReply();
  $("text").focus();
};
$("text").onkeydown = (event) => {
  const state = !$("mention-suggestions").hidden && activeMentionSuggestions();
  if (state) {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      mentionActive =
        (mentionActive +
          (event.key === "ArrowDown" ? 1 : state.matches.length - 1)) %
        state.matches.length;
      renderMentionSuggestions();
      return;
    }
    if (
      event.key === "Tab" ||
      (event.key === "Enter" && !event.shiftKey && !event.isComposing)
    ) {
      event.preventDefault();
      chooseMention(state.matches[mentionActive] || state.matches[0]);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      mentionDismissedAt = state.range.start;
      closeMentionSuggestions();
      return;
    }
  }
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    if (!pendingSends.has(selected)) void sendMessage();
  } else if (event.key === "Escape" && cancelReply()) {
    event.preventDefault();
    event.stopPropagation();
  }
};
$("attachments").onchange = () => {
  const files = [...$("attachments").files];
  $("attachments").value = "";
  addAttachments(files);
};
async function loadOlder() {
  const id = selected;
  const entry = threads.get(id);
  if (!entry || !entry.before || entry.loading || fullHistory) return;
  const olderButton = $("load-older");
  olderButton.disabled = true;
  try {
    preserveScroll = true;
    await loadThread(id, entry.before);
  } catch (error) {
    preserveScroll = false;
    notice(error.message);
  } finally {
    olderButton.disabled = false;
  }
}
$("load-older").onclick = loadOlder;
if (typeof IntersectionObserver === "function")
  new IntersectionObserver(
    (entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void loadOlder();
    },
    { root: $("messages") },
  ).observe($("older"));

// Walks every remaining page of stored history in one go and lands on the
// oldest message. Pages render only once at the end, because relaying the
// thread after each page is what makes long conversations crawl.
const FULL_HISTORY_PAGE = 500;
function stopFullHistory() {
  if (fullHistory) fullHistory.cancelled = true;
}
async function loadFullHistory() {
  const id = selected;
  const entry = id && threads.get(id);
  if (!entry || fullHistory) return;
  if (!entry.before) {
    $("messages").scrollTop = 0;
    return;
  }
  const run = (fullHistory = { id, cancelled: false });
  const stale = () =>
    run !== fullHistory || selected !== id || threads.get(id) !== entry;
  try {
    showFullHistoryProgress(entry.messages.size);
    await walkOlder(
      async (before) => {
        await loadThread(id, before, { limit: FULL_HISTORY_PAGE, quiet: true });
        return stale() ? before : entry.before;
      },
      {
        before: entry.before,
        cancelled: () => run.cancelled || stale(),
        onPage: () => showFullHistoryProgress(entry.messages.size),
      },
    );
    if (stale()) return;
    // Stopping partway keeps the viewport where it was; reaching the start is
    // the whole point of the button, so land there.
    if (entry.before) {
      notice(`Stopped after loading ${entry.messages.size} messages.`);
      preserveScroll = true;
    } else {
      notice(
        `Loaded ${entry.messages.size} messages, back to the start of the conversation.`,
      );
      entry.scrollToTop = true;
    }
  } catch (error) {
    notice(error.message);
  } finally {
    if (run === fullHistory) fullHistory = undefined;
    // One relayout for every page at once: no entrance animation per row.
    bulkRows = true;
    invalidate("thread", "compose");
  }
}
// Written straight to the DOM: the batched renderer does not run during a
// walk, because the point is to relayout the thread only once at the end.
function showFullHistoryProgress(loaded) {
  $("older").hidden = false;
  $("load-older").hidden = true;
  $("older-progress").hidden = false;
  $("load-full-history").disabled = true;
  $("older-progress-text").textContent = loaded
    ? `Loading older messages… ${loaded} so far`
    : "Loading older messages…";
}
$("load-full-history").onclick = () => void loadFullHistory();
$("stop-full-history").onclick = stopFullHistory;

// --- Search in conversation -------------------------------------------------

// Results come from the conversation's whole stored history; a match outside
// the loaded pages is revealed by paging older history in until it arrives.
const FIND_LIMIT = 500;
const finder = {
  open: false,
  query: "",
  results: [],
  matches: [],
  current: "",
  truncated: false,
  searching: false,
  revealing: false,
  scroll: false,
  generation: 0,
  timer: undefined,
};
function findHighlight(message) {
  return finder.open && messageMatches(message, finder.query)
    ? finder.query
    : "";
}
function openFind() {
  if (!conversations.has(selected) || composing) return;
  finder.open = true;
  $("find-bar").hidden = false;
  $("find-input").focus();
  $("find-input").select();
  invalidate("thread");
}
function closeFind() {
  clearTimeout(finder.timer);
  finder.generation++;
  Object.assign(finder, {
    open: false,
    query: "",
    results: [],
    matches: [],
    current: "",
    truncated: false,
    searching: false,
    revealing: false,
    scroll: false,
  });
  $("find-input").value = "";
  $("find-bar").hidden = true;
  invalidate("thread");
}
async function runFind() {
  const id = selected;
  const query = $("find-input").value.trim();
  const run = ++finder.generation;
  Object.assign(finder, {
    query,
    results: [],
    current: "",
    truncated: false,
    searching: !!query,
    revealing: false,
  });
  invalidate("thread");
  if (!query) return;
  try {
    const page = await request(
      `/v1/messages?conversation_id=${encodeURIComponent(id)}&q=${encodeURIComponent(query)}&limit=${FIND_LIMIT}`,
    );
    if (run !== finder.generation) return;
    finder.results = page.messages || [];
    finder.truncated = finder.results.length === FIND_LIMIT;
  } catch (error) {
    if (run !== finder.generation) return;
    notice(error.message);
  }
  finder.searching = false;
  const entry = threads.get(id);
  const newest = searchMatches(
    finder.results,
    entry ? [...entry.messages.values()] : [],
    query,
  )[0];
  if (newest) await revealMatch(newest);
  else invalidate("thread");
}
async function revealMatch(id) {
  const conversationID = selected;
  const entry = thread(conversationID);
  const run = finder.generation;
  finder.current = id;
  if (!entry.messages.has(id) && entry.before) {
    finder.revealing = true;
    invalidate("thread");
    try {
      await entry.loading?.catch(() => {});
      await walkOlder(
        async (before) => {
          await loadThread(conversationID, before, {
            limit: FULL_HISTORY_PAGE,
            quiet: true,
          });
          return entry.before;
        },
        {
          before: entry.before,
          cancelled: () =>
            entry.messages.has(id) ||
            run !== finder.generation ||
            selected !== conversationID ||
            threads.get(conversationID) !== entry,
        },
      );
    } catch (error) {
      notice(error.message);
    }
    if (run !== finder.generation) return;
    finder.revealing = false;
    bulkRows = true;
  }
  finder.scroll = true;
  invalidate("thread", "compose");
}
function stepFind(delta) {
  const index = finder.matches.indexOf(finder.current);
  const next = finder.matches[index < 0 ? 0 : index + delta];
  if (next) void revealMatch(next);
}
function renderFind() {
  const current =
    finder.open &&
    finder.current &&
    (finder.scroll
      ? ensureMessageMounted(finder.current)
      : threadNodes.get(`m:${finder.current}`)?.node);
  for (const node of $("rows").querySelectorAll(".find-current"))
    if (node !== current) node.classList.remove("find-current");
  if (current) {
    current.classList.add("find-current");
    if (finder.scroll)
      current.scrollIntoView({
        block: "center",
        behavior: stillMotion.matches ? "auto" : "smooth",
      });
  }
  finder.scroll = false;
  if (!finder.open) return;
  const entry = threads.get(selected);
  const matchesKey = `${selected}|${finder.query}|${entry?.layoutVersion || 0}`;
  if (
    finder.matchesKey !== matchesKey ||
    finder.matchesResults !== finder.results
  ) {
    finder.matches = finder.query
      ? searchMatches(
          finder.results,
          entry ? [...entry.messages.values()] : [],
          finder.query,
        )
      : [];
    finder.matchesKey = matchesKey;
    finder.matchesResults = finder.results;
  }
  const index = finder.matches.indexOf(finder.current);
  const total = `${finder.matches.length}${finder.truncated ? "+" : ""}`;
  $("find-count").textContent = !finder.query
    ? ""
    : finder.searching
      ? "Searching…"
      : finder.revealing
        ? "Loading older messages…"
        : !finder.matches.length
          ? "No results"
          : index < 0
            ? total
            : `${index + 1} of ${total}`;
  $("find-older").disabled =
    finder.revealing || index + 1 >= finder.matches.length;
  $("find-newer").disabled = finder.revealing || index <= 0;
}
$("find-button").onclick = openFind;
$("find-close").onclick = closeFind;
$("find-older").onclick = () => stepFind(1);
$("find-newer").onclick = () => stepFind(-1);
$("find-input").oninput = () => {
  clearTimeout(finder.timer);
  finder.timer = setTimeout(runFind, 200);
};
$("find-input").onkeydown = (event) => {
  if (event.key === "Escape") {
    event.preventDefault();
    closeFind();
    $("text").focus();
  } else if (event.key === "Enter") {
    event.preventDefault();
    if (finder.query !== $("find-input").value.trim()) {
      clearTimeout(finder.timer);
      void runFind();
    } else stepFind(event.shiftKey ? -1 : 1);
  }
};

// --- Read receipts ----------------------------------------------------------

// Only a message from the live session can carry a read receipt: records held
// over from a previous session are no longer current and the phone rejects
// them.
function newestReadable(id) {
  return newestMessage(
    [...(threads.get(id)?.messages.values() || [])].filter(
      (message) => !message.read_only,
    ),
  );
}
async function sendReadReceipt(id, messageID) {
  await request(`/v1/conversations/${encodeURIComponent(id)}/read`, {
    method: "POST",
    body: JSON.stringify({ message_id: messageID }),
  });
}

// A conversation on screen has been seen, so it clears its own badge instead of
// waiting for an explicit mark-read. The attempted message is remembered so a
// receipt the phone never accepts is not retried on every event; selecting the
// conversation again asks once more.
const receiptAttempts = new Map();
let receiptTimer;
function scheduleReadReceipt() {
  clearTimeout(receiptTimer);
  receiptTimer = setTimeout(() => void markSelectedRead(), 250);
}
async function markSelectedRead() {
  const id = selected;
  const conversation = conversations.get(id);
  if (
    !token ||
    !id ||
    !watching() ||
    !$("auto-mark-read").checked ||
    providerState !== "connected" ||
    !conversation?.unread ||
    conversation.read_only
  )
    return;
  const latest = newestReadable(id);
  if (!latest || receiptAttempts.get(id) === latest.id) return;
  receiptAttempts.set(id, latest.id);
  try {
    await sendReadReceipt(id, latest.id);
  } catch {
    // Silent: an unsolicited receipt is not worth a notice, and the next
    // message or the next visit tries again.
  }
}
// Heartbeats arrive every 15 seconds, so a stream quiet for longer went stale
// while the window was hidden. A healthy one is left alone: reconnecting
// replays events and leaves the window without live updates meanwhile.
function resumed() {
  if (document.hidden) return;
  if (
    streamAbort &&
    !streamAbort.signal.aborted &&
    Date.now() - streamHeard > 20000
  ) {
    streamAbort.restart = true;
    streamAbort.abort();
  }
  scheduleReadReceipt();
  void pollStatus();
}
document.addEventListener("visibilitychange", resumed);
window.addEventListener("focus", resumed);
$("mark-read").onclick = async () => {
  const latest = newestReadable(selected);
  if (!latest) return;
  receiptAttempts.set(selected, latest.id);
  try {
    await sendReadReceipt(selected, latest.id);
    notice("Read receipt requested.");
  } catch (error) {
    notice(error.message);
  }
};
let typingShown = false;
let typingHideTimer;
function syncTypingIndicator() {
  clearTimeout(typingHideTimer);
  typingHideTimer = undefined;
  const remaining = typingUntil - Date.now();
  const wanted = !!selected && remaining > 0 && typingConversation === selected;
  if (wanted !== typingShown) {
    typingShown = wanted;
    $("typing").hidden = !wanted;
    if (wanted) {
      const container = $("messages");
      if (
        container.scrollHeight - container.scrollTop - container.clientHeight <
        120
      )
        container.scrollTop = container.scrollHeight;
    }
  }
  if (wanted) typingHideTimer = setTimeout(syncTypingIndicator, remaining + 20);
}
setInterval(() => void pollStatus(), 10000);

// The service worker backs the installed app: an offline shell and, once a
// subscription exists, notifications delivered while no window is open. The
// desktop app already ships the shell and notifies through the OS.
if (!desktop && "serviceWorker" in navigator) {
  navigator.serviceWorker.register("/sw.js").catch(() => {
    notice("Background updates are unavailable in this browser.");
  });
  navigator.serviceWorker.addEventListener("message", (event) => {
    if (event.data?.type === "open-pairing") {
      if (token) openDialog("pairing-dialog");
      else pendingPairingFromLink = true;
    }
    if (event.data?.type === "open-conversation" && event.data.conversation)
      void select(event.data.conversation);
  });
}
{
  pendingPairingFromLink =
    new URLSearchParams(location.search).get("pairing") === "1";
  const requested = new URLSearchParams(location.search).get("conversation");
  if (requested) {
    history.replaceState(null, "", location.pathname);
    pendingConversationFromLink = requested;
  }
}
// --- Desktop bootstrap ------------------------------------------------------

// A browser loaded this client from the bridge it talks to. The desktop app
// bundles the client and starts with no bridge at all, so it has to ask for one
// before the token screen means anything.
// Switching bridges locks first: anything loaded came from the old one.
function showConnect(prefill = "") {
  lock();
  $("connect-url").value = prefill;
  $("connect-error").textContent = "";
  showScreen("connect");
  $("connect-url").focus();
}

// Accepts a token from the URL fragment so a bookmark can unlock the client.
// The fragment is never sent to the server; it is cleared from the address bar
// and history entry as soon as it is read, so a shared screenshot of the tab
// does not leak it.
function takeTokenFromURL() {
  const hash = location.hash.startsWith("#") ? location.hash.slice(1) : "";
  if (!hash) return "";
  const params = new URLSearchParams(hash);
  const fromURL = (params.get("token") || "").trim();
  if (!fromURL) return "";
  params.delete("token");
  const rest = params.toString();
  history.replaceState(
    null,
    "",
    location.pathname + location.search + (rest ? "#" + rest : ""),
  );
  return fromURL;
}

if (desktop) {
  // Closing the window only hides it to the tray.
  const quit = () => void desktop("quit").catch(() => {});
  $("quit").hidden = false;
  $("quit").onclick = quit;
  document.addEventListener("keydown", (event) => {
    if (
      (event.ctrlKey || event.metaKey) &&
      !event.altKey &&
      !event.shiftKey &&
      event.key.toLowerCase() === "q"
    ) {
      event.preventDefault();
      quit();
    }
  });
  $("connect-form").onsubmit = async (event) => {
    event.preventDefault();
    $("connect-error").textContent = "";
    const url = normalizeBase($("connect-url").value);
    try {
      await desktop("save_bridge_url", { url });
    } catch (message) {
      $("connect-error").textContent = String(message);
      return;
    }
    apiBase = url;
    void unlock({});
  };
  // The token screen waits until the bridge is known, so it never asks for a
  // token against nothing.
  void unlock({ readBridge: true });
  // The tray's "Change bridge URL…" item.
  void window.__TAURI__?.event
    ?.listen("show-connect", () => showConnect(apiBase))
    .catch(() => {});
  void window.__TAURI__.event
    .listen("tauri://drag-drop", ({ payload }) => attachDesktopDrop(payload))
    .catch(() => {});
  void window.__TAURI__?.event
    ?.listen("copy-image", async ({ payload: url }) => {
      try {
        const response = await fetch(url);
        await desktop("write_clipboard_image", await response.arrayBuffer());
      } catch (error) {
        notice(`Could not copy image. ${error.message || error}`);
      }
    })
    .catch(() => {});
} else {
  const fromURL = takeTokenFromURL();
  if (fromURL) void unlock({ token: fromURL, source: "link" });
  else showLogin();
}
