// Presentation helpers with no DOM access so the thread layout, list labels,
// and time formatting can be unit tested.

const EMPTY_ARRAY = Object.freeze([]);
const EMPTY_SET = new Set();
const EMPTY_MAP = new Map();
const EMPTY_PARTICIPANT_INFO = {
  selfIDs: EMPTY_SET,
  others: EMPTY_ARRAY,
  byID: EMPTY_MAP,
  otherNames: "",
};
const participantCache = new WeakMap();

function participantInfo(conversation) {
  const participants = conversation?.participants;
  if (!participants?.length) return EMPTY_PARTICIPANT_INFO;
  let info = participantCache.get(participants);
  if (info) return info;
  const selfAddresses = new Set();
  for (const participant of participants)
    if (participant.is_me && participant.address)
      selfAddresses.add(participant.address);
  const selfIDs = new Set();
  const seen = new Set();
  const othersList = [];
  const byID = new Map();
  for (const participant of participants) {
    if (participant.id !== undefined) byID.set(participant.id, participant);
    const isSelf =
      participant.is_me ||
      (participant.address && selfAddresses.has(participant.address));
    if (isSelf) {
      selfIDs.add(participant.id);
      continue;
    }
    const key = participant.address || participant.name || participant.id;
    if (seen.has(key)) continue;
    seen.add(key);
    othersList.push(participant);
  }
  info = {
    selfIDs,
    others: othersList,
    byID,
    otherNames: othersList
      .map(
        (participant) =>
          participant.name || participant.address || participant.id,
      )
      .join(", "),
  };
  participantCache.set(participants, info);
  return info;
}

export function participantByID(conversation, id) {
  return participantInfo(conversation).byID.get(id);
}

// Google repeats a participant record per SIM or per self-chat leg, and the
// extra copies of the owner's own number are not flagged as self.
export function others(conversation) {
  return participantInfo(conversation).others;
}

export function displayName(conversation) {
  return (
    conversation.name ||
    participantInfo(conversation).otherNames ||
    conversation.id
  );
}

// Conversation rows name the author of their newest message the way the phone
// does: "You" for your own, a first name in a group, nothing in a one-to-one
// thread where the only other author is the row's own title.
export function previewSender(conversation) {
  const direction = conversation.preview_direction || "";
  if (direction === "outgoing") return "You";
  if (direction !== "incoming" || !isGroup(conversation)) return "";
  const sender = others(conversation).find(
    (participant) => participant.id === (conversation.preview_sender_id || ""),
  );
  if (!sender) return "";
  const name = sender.name || sender.address || "";
  return name.trim().split(/\s+/)[0] || "";
}

export function previewLine(conversation) {
  const text = conversation.preview || "";
  const sender = text ? previewSender(conversation) : "";
  return sender ? `${sender}: ${text}` : text;
}

export function isGroup(conversation) {
  return others(conversation).length > 1;
}

export function initials(name) {
  const word = (name || "").trim().split(/\s+/)[0] || "";
  const first = [...word][0] || "";
  return /\p{L}/u.test(first) ? first.toUpperCase() : "";
}

const avatarPalette = [
  "#0b57d0",
  "#d93025",
  "#188038",
  "#e37400",
  "#9334e6",
  "#e52592",
  "#007b83",
  "#b06000",
  "#5f6368",
  "#0b8043",
];

export function avatarColor(seed) {
  let hash = 0;
  for (const char of String(seed || ""))
    hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  return avatarPalette[hash % avatarPalette.length];
}

const sameDay = (a, b) =>
  a.getFullYear() === b.getFullYear() &&
  a.getMonth() === b.getMonth() &&
  a.getDate() === b.getDate();

const dayDistance = (date, now) =>
  (Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) -
    Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())) /
  86400000;

const clockFormat = new Intl.DateTimeFormat([], {
  hour: "numeric",
  minute: "2-digit",
});
const shortWeekdayFormat = new Intl.DateTimeFormat([], { weekday: "short" });
const longWeekdayFormat = new Intl.DateTimeFormat([], { weekday: "long" });
const shortDateFormat = new Intl.DateTimeFormat([], {
  month: "short",
  day: "numeric",
});
const weekdayDateFormat = new Intl.DateTimeFormat([], {
  weekday: "short",
  month: "short",
  day: "numeric",
});
const fullDateFormat = new Intl.DateTimeFormat([], {
  year: "numeric",
  month: "short",
  day: "numeric",
});

const clockCache = new Array(1440);

export function clockTime(date) {
  if (Number.isNaN(date.getTime())) return "Invalid Date";
  const minute = date.getHours() * 60 + date.getMinutes();
  return (clockCache[minute] ??= clockFormat.format(date));
}

// Conversation list stamp: time today, weekday this week, otherwise a date.
export function listTime(value, now = new Date()) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  if (sameDay(date, now)) return clockTime(date);
  const distance = dayDistance(date, now);
  if (distance > 0 && distance < 7) return shortWeekdayFormat.format(date);
  if (date.getFullYear() === now.getFullYear())
    return shortDateFormat.format(date);
  return fullDateFormat.format(date);
}

export function dayLabel(date, now = new Date()) {
  if (Number.isNaN(date.getTime())) return "Invalid Date";
  if (sameDay(date, now)) return "Today";
  const distance = dayDistance(date, now);
  if (distance === 1) return "Yesterday";
  if (distance > 0 && distance < 7) return longWeekdayFormat.format(date);
  if (date.getFullYear() === now.getFullYear())
    return weekdayDateFormat.format(date);
  return fullDateFormat.format(date);
}

export function dividerLabel(date, now = new Date()) {
  return `${dayLabel(date, now)} • ${clockTime(date)}`;
}

// Anything you send walks one progression — Sending… → Sent → Delivered → Read
// — shared by the outbox row and the stored message that takes its place, so
// the handoff never reads as a step backwards and only a real failure is an
// error.
const NO_STATUS = { label: "", error: false };
const SENDING = { label: "Sending…", error: false };
const SENT = { label: "Sent", error: false };
const CANCELED = { label: "Canceled", error: false };

export function messageStatus(status) {
  const value = (status || "").toLowerCase();
  if (!value.startsWith("outgoing")) return NO_STATUS;
  if (/cancel/.test(value)) return CANCELED;
  if (/fail|restricted|error/.test(value))
    return { label: "Not sent", error: true };
  if (/displayed|read/.test(value)) return { label: "Read", error: false };
  // Not delivered *yet* is Google still working, not a message that failed.
  if (/not_delivered/.test(value)) return SENT;
  if (/deliver/.test(value)) return { label: "Delivered", error: false };
  if (/send|pending|queue|draft|validating|retry|scheduled/.test(value))
    return SENDING;
  return SENT;
}

// Delivery is the message's story to tell, so a row still in the outbox says
// no more than that the send is under way — including once Google has accepted
// it, which confirms nothing the recipient would notice.
export function outboxStatus(item, connected = true) {
  switch (item.state) {
    case "queued":
      return connected
        ? SENDING
        : { label: "Waiting for phone…", error: false };
    case "sending":
    case "accepted":
    case "confirmed":
      return SENDING;
    case "canceled":
      return CANCELED;
    default:
      return {
        label: `Not sent${item.detail ? ` · ${item.detail}` : ""}`,
        error: true,
      };
  }
}

// A send the bridge never answered, or answered with a server-side failure,
// is retried on its own with backoff; one it refused is left for the user.
export function sendRetryDelay(error, failures) {
  const status = error?.status;
  if (status && status < 500 && status !== 408 && status !== 429) return 0;
  return Math.min(60_000, 2_000 * 2 ** Math.max(0, failures - 1));
}

export function outboxText(item) {
  const body = item.request || {};
  if (body.kind === "reaction")
    return `${body.remove ? "Removed" : "Reacted"} ${body.emoji}`;
  if (body.kind === "conversation")
    return `New conversation with ${(body.recipients || []).join(", ")}`;
  return body.text || "";
}

export function outboxAttachmentCount(item) {
  return item.request?.attachment_ids?.length || 0;
}

// Timestamps drop trailing fractional zeros (".85Z" vs ".852Z"), so they only
// order correctly once parsed.
const instant = (value) =>
  typeof value === "string"
    ? Date.parse(value) || 0
    : value
      ? new Date(value).getTime() || 0
      : 0;
const messageTime = (m) => instant(m.time);
const compareStrings = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// One line standing in for the message a reply quotes. The target may not be
// loaded, or may never have been stored at all.
export function quoteSnippet(message) {
  if (!message) return "Original message";
  if (message.deleted) return "Message deleted";
  const line = [message.subject, message.text]
    .filter(Boolean)
    .join(" ")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ");
  if (line) return Array.from(line).slice(0, 200).join("");
  if (!message.attachments?.length) return "Message";
  const kind = message.attachments[0].mime?.split("/")[0];
  return kind === "image"
    ? "Photo"
    : kind === "video"
      ? "Video"
      : kind === "audio"
        ? "Audio message"
        : "Attachment";
}

export function quoteAuthor(message, conversation) {
  if (!message) return "";
  if (message.direction === "outgoing") return "You";
  const sender = participantByID(conversation, message.sender_id);
  return (
    sender?.name ||
    sender?.address ||
    (conversation ? displayName(conversation) : "")
  );
}

export function sortMessages(messages) {
  return [...messages]
    .map((message) => ({
      message,
      time: messageTime(message),
      raw: message.time || "",
    }))
    .sort(
      (a, b) =>
        a.time - b.time ||
        compareStrings(a.raw, b.raw) ||
        compareStrings(a.message.id, b.message.id),
    )
    .map((entry) => entry.message);
}

export function newestMessage(messages) {
  let newest;
  let newestTime = -Infinity;
  let newestRaw = "";
  for (const message of messages) {
    const time = messageTime(message);
    const raw = message.time || "";
    if (
      !newest ||
      time > newestTime ||
      (time === newestTime &&
        (raw > newestRaw || (raw === newestRaw && message.id > newest.id)))
    ) {
      newest = message;
      newestTime = time;
      newestRaw = raw;
    }
  }
  return newest;
}

export function newerFirst(a, b) {
  return instant(b.updated) - instant(a.updated);
}

export function sortConversations(conversations) {
  const decorated = [];
  for (const conversation of conversations)
    decorated.push({ conversation, time: instant(conversation.updated) });
  decorated.sort(
    (a, b) =>
      b.time - a.time || compareStrings(b.conversation.id, a.conversation.id),
  );
  return decorated.map((entry) => entry.conversation);
}

export function upsertConversationOrder(order, conversation) {
  const time = instant(conversation.updated);
  const id = conversation.id;
  const next = order.filter((item) => item.id !== id);
  let low = 0,
    high = next.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const item = next[mid];
    const diff = instant(item.updated) - time || compareStrings(item.id, id);
    if (diff > 0) low = mid + 1;
    else high = mid;
  }
  next.splice(low, 0, conversation);
  return next;
}

// Binary search over vertically ordered rows to find the indices intersecting
// [viewTop, viewBottom]. Avoids measuring off-screen rows in a long list.
export function visibleIndexRange(length, boundsAt, viewTop, viewBottom) {
  if (!length) return [0, -1];
  let low = 0,
    high = length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const { top, height } = boundsAt(mid);
    if (top + height <= viewTop) low = mid + 1;
    else high = mid;
  }
  const start = low;
  low = start;
  high = length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (boundsAt(mid).top < viewBottom) low = mid + 1;
    else high = mid;
  }
  return [start, low - 1];
}

// Fixed-height virtualized slice [start, end) with spacer heights above/below.
export function virtualWindow(
  total,
  scrollTop,
  viewHeight,
  itemHeight,
  overscan = 10,
) {
  if (!total || itemHeight <= 0) return { start: 0, end: 0, top: 0, bottom: 0 };
  const topEdge = Math.max(0, scrollTop || 0);
  const height = Math.max(itemHeight, viewHeight || itemHeight);
  const first = Math.floor(topEdge / itemHeight);
  const last = Math.ceil((topEdge + height) / itemHeight);
  const start = Math.max(0, Math.min(total, first - overscan));
  const end = Math.max(start, Math.min(total, last + overscan));
  return {
    start,
    end,
    top: start * itemHeight,
    bottom: (total - end) * itemHeight,
  };
}

// Variable-height virtualized slice [start, end) over a prefix-sum offsets
// array of length total + 1 (where offsets[i] is item i's top and
// offsets[total] === totalHeight).
export function variableVirtualWindow(
  offsets,
  totalHeight,
  scrollTop,
  viewHeight,
  overscanPx = 900,
) {
  const total = Math.max(0, (offsets?.length || 0) - 1);
  if (!total) return { start: 0, end: 0, top: 0, bottom: 0 };
  const topBound = Math.max(0, (scrollTop || 0) - overscanPx);
  const bottomBound =
    (scrollTop || 0) + Math.max(0, viewHeight || 0) + overscanPx;
  let low = 0,
    high = total;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (offsets[mid + 1] <= topBound) low = mid + 1;
    else high = mid;
  }
  const start = Math.min(low, total - 1);
  low = start;
  high = total;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (offsets[mid] < bottomBound) low = mid + 1;
    else high = mid;
  }
  const end = Math.max(start + 1, Math.min(total, low));
  return {
    start,
    end,
    top: offsets[start],
    bottom: Math.max(0, totalHeight - offsets[end]),
  };
}

export function rowHeightEstimate(row) {
  if (!row) return 64;
  if (row.kind === "divider") return 42;
  const message = row.kind === "message" ? row.message : null;
  const hasMedia = message?.attachments?.some((attachment) => {
    const type = (attachment.mime || attachment.mime_type || "").toLowerCase();
    return type.startsWith("image/") || type.startsWith("video/");
  });
  let height = hasMedia ? 240 : 56;
  if (row.first) height += 8;
  if (message?.reactions?.length) height += 24;
  if (message?.reply_to) height += 44;
  return height;
}

// Rows worth sliding after a reorder: the ones that moved and are on screen at
// either end of the move. One conversation jumping to the top shifts every row
// above its old place, and animating all of those stalls a long list.
export function slidingRows(rows, view) {
  const onScreen = (top, height) =>
    top + height > view.top && top < view.bottom;
  const moves = [];
  for (const { node, from, to, height } of rows) {
    const delta = from - to;
    if (Math.abs(delta) < 2) continue;
    if (onScreen(from, height) || onScreen(to, height))
      moves.push({ node, delta });
  }
  return moves;
}

const FUZZY_SEPARATOR = /[\s\-_./(),:+@]/;

function isSubsequence(lower, needle) {
  let i = 0;
  for (let j = 0; j < lower.length && i < needle.length; j++) {
    if (lower[j] === needle[i]) i++;
  }
  return i === needle.length;
}

function greedyFuzzyScore(source, lower, needle) {
  const positions = [];
  let score = 0;
  let prev = -1;
  let i = 0;
  for (let j = 0; j < lower.length && i < needle.length; j++) {
    if (lower[j] !== needle[i]) continue;
    positions.push(j);
    if (prev >= 0) {
      score += j === prev + 1 ? 15 : -3 - (j - prev - 1);
    } else {
      score -= j * 0.5;
    }
    if (j === 0) score += 20;
    else if (FUZZY_SEPARATOR.test(source[j - 1])) score += 16;
    prev = j;
    i++;
  }
  if (i !== needle.length) return null;
  if (positions.length === lower.length) score += 40;
  else if (positions[positions.length - 1] - positions[0] === needle.length - 1)
    score += 10;
  score -= lower.length * 0.02;
  return { score, positions };
}

// Scores a case-insensitive fuzzy subsequence match of query within text,
// favoring word starts, consecutive runs, and tighter matches.
export function fuzzyScore(text, query) {
  let source = String(text || "");
  const needle = String(query || "")
    .trim()
    .toLowerCase();
  if (!needle) return { score: 0, positions: [] };
  if (!source) return null;
  const lower = source.toLowerCase();
  if (lower.length !== source.length) source = lower;
  if (needle.length > lower.length || !isSubsequence(lower, needle))
    return null;
  const n = needle.length;
  const m = lower.length;
  if (n > 64 || m > 512) return greedyFuzzyScore(source, lower, needle);

  const bonus = new Float64Array(m);
  for (let j = 0; j < m; j++) {
    if (j === 0) bonus[j] = 20;
    else if (FUZZY_SEPARATOR.test(source[j - 1])) bonus[j] = 16;
    else if (
      source[j - 1] === lower[j - 1] &&
      source[j] !== lower[j] &&
      lower[j - 1] !== lower[j - 1].toUpperCase()
    )
      bonus[j] = 12;
  }

  const D = new Float64Array(n * m).fill(-Infinity);
  const P = new Int16Array(n * m).fill(-1);

  for (let j = 0; j < m; j++) {
    if (lower[j] === needle[0]) D[j] = bonus[j] - j * 0.5;
  }

  for (let i = 1; i < n; i++) {
    const prevRow = (i - 1) * m;
    const row = i * m;
    let bestGap = -Infinity;
    let bestGapJ = -1;
    for (let j = i; j < m; j++) {
      if (j >= 2) {
        const candidate = D[prevRow + j - 2];
        if (candidate !== -Infinity) {
          const gapStart = candidate - 4;
          if (gapStart > bestGap) {
            bestGap = gapStart;
            bestGapJ = j - 2;
          }
        }
      }
      if (lower[j] === needle[i]) {
        let best = -Infinity;
        let bestPrev = -1;
        const consecutive = D[prevRow + j - 1];
        if (consecutive !== -Infinity) {
          best = consecutive + 15 + bonus[j] * 0.5;
          bestPrev = j - 1;
        }
        if (bestGap !== -Infinity) {
          const gapped = bestGap + bonus[j];
          if (gapped > best) {
            best = gapped;
            bestPrev = bestGapJ;
          }
        }
        D[row + j] = best;
        P[row + j] = bestPrev;
      }
      if (bestGap !== -Infinity) bestGap -= 1;
    }
  }

  const lastRow = (n - 1) * m;
  let bestScore = -Infinity;
  let endJ = -1;
  for (let j = n - 1; j < m; j++) {
    if (D[lastRow + j] > bestScore) {
      bestScore = D[lastRow + j];
      endJ = j;
    }
  }
  if (endJ < 0) return null;

  const positions = new Array(n);
  let cur = endJ;
  for (let i = n - 1; i >= 0; i--) {
    positions[i] = cur;
    cur = P[i * m + cur];
  }

  let score = bestScore;
  if (n === m) score += 40;
  else if (positions[n - 1] - positions[0] === n - 1) score += 10;
  score -= m * 0.02;
  return { score, positions };
}

function fuzzyScoreDigits(address, digitIndices, digits, needleDigits) {
  if (!digits || !needleDigits) return null;
  const hit = fuzzyScore(digits, needleDigits);
  if (!hit) return null;
  return {
    score: hit.score,
    positions: hit.positions.map((index) => digitIndices[index]),
  };
}

// Splits text into runs, flagging characters at the given 0-based indices.
export function highlightPositions(text, positions) {
  const source = String(text || "");
  if (!source) return [];
  if (!positions?.length) return [{ text: source }];
  const sorted = [...new Set(positions)]
    .filter((index) => index >= 0 && index < source.length)
    .sort((a, b) => a - b);
  if (!sorted.length) return [{ text: source }];
  const runs = [];
  let cursor = 0;
  let start = sorted[0];
  let end = start + 1;
  for (let i = 1; i <= sorted.length; i++) {
    const pos = sorted[i];
    if (pos === end) {
      end++;
      continue;
    }
    if (start > cursor) runs.push({ text: source.slice(cursor, start) });
    runs.push({ text: source.slice(start, end), match: true });
    cursor = end;
    if (i < sorted.length) {
      start = pos;
      end = pos + 1;
    }
  }
  if (cursor < source.length) runs.push({ text: source.slice(cursor) });
  return runs;
}

const searchCache = new WeakMap();
function conversationSearch(conversation) {
  let cached = searchCache.get(conversation);
  if (
    cached &&
    cached.name === conversation.name &&
    cached.participants === conversation.participants
  )
    return cached;
  const label = displayName(conversation);
  const labelLower = label.toLowerCase();
  const participantNames = [];
  const participantAddresses = [];
  const seenNames = new Set([labelLower]);
  const seenAddresses = new Set();
  for (const participant of others(conversation)) {
    const pName = (participant.name || "").trim();
    if (pName) {
      const pLower = pName.toLowerCase();
      if (!seenNames.has(pLower)) {
        seenNames.add(pLower);
        participantNames.push(pName);
      }
    }
    const address = (participant.address || "").trim();
    if (address) {
      const addrLower = address.toLowerCase();
      if (!seenAddresses.has(addrLower)) {
        seenAddresses.add(addrLower);
        const digitIndices = [];
        let digits = "";
        for (let i = 0; i < address.length; i++) {
          const ch = address[i];
          if (ch >= "0" && ch <= "9") {
            digitIndices.push(i);
            digits += ch;
          }
        }
        const prefix = pName && pName !== address ? `${pName} · ` : "";
        participantAddresses.push({
          address,
          lower: addrLower,
          digits,
          digitIndices,
          label: prefix + address,
          offset: prefix.length,
        });
      }
    }
  }
  cached = {
    name: conversation.name,
    participants: conversation.participants,
    displayName: label,
    nameLower: labelLower,
    addressesLower: participantAddresses.map((entry) => entry.lower),
    participantNames,
    participantAddresses,
  };
  searchCache.set(conversation, cached);
  return cached;
}

export function filterConversations(conversations, query) {
  const needle = (query || "").trim().toLowerCase();
  if (!needle) return conversations;
  return conversations.filter((conversation) => {
    const entry = conversationSearch(conversation);
    if (entry.nameLower.includes(needle)) return true;
    return entry.addressesLower.some((address) => address.includes(needle));
  });
}

// Fuzzy, orderless conversation search for the completing-read switcher.
// An empty query puts the previously opened conversation first and moves the
// current conversation to the end so switching to another thread is one key.
export function fuzzyMatchConversations(
  conversations,
  query,
  { currentID = "", previousID = "", limit = Infinity } = {},
) {
  const list = conversations || EMPTY_ARRAY;
  const trimmed = (query || "").trim();
  if (!trimmed) {
    let previous = null;
    let current = null;
    const rest = [];
    for (const conversation of list) {
      if (currentID && conversation.id === currentID) current = conversation;
      else if (previousID && conversation.id === previousID)
        previous = conversation;
      else rest.push(conversation);
    }
    const ordered = [];
    if (previous)
      ordered.push({
        conversation: previous,
        score: 0,
        nameMatches: EMPTY_ARRAY,
        detail: "",
        detailMatches: EMPTY_ARRAY,
        tag: "Previous",
      });
    for (const conversation of rest) {
      if (ordered.length >= limit) return ordered;
      ordered.push({
        conversation,
        score: 0,
        nameMatches: EMPTY_ARRAY,
        detail: "",
        detailMatches: EMPTY_ARRAY,
        tag: "",
      });
    }
    if (current && ordered.length < limit)
      ordered.push({
        conversation: current,
        score: 0,
        nameMatches: EMPTY_ARRAY,
        detail: "",
        detailMatches: EMPTY_ARRAY,
        tag: "Current",
      });
    return ordered;
  }

  const tokens = trimmed.toLowerCase().split(/\s+/);
  const fullLower = trimmed.toLowerCase();
  const ranked = [];

  for (let index = 0; index < list.length; index++) {
    const conversation = list[index];
    const entry = conversationSearch(conversation);
    const namePositions = [];
    const detailHits = new Map();
    let totalScore = 0;
    let matchedAll = true;

    for (const token of tokens) {
      let bestFieldScore = -Infinity;
      let bestKind = "";
      let bestPositions = null;
      let bestDetailLabel = "";

      const nameHit = fuzzyScore(entry.displayName, token);
      if (nameHit) {
        bestFieldScore = nameHit.score + 30;
        bestKind = "name";
        bestPositions = nameHit.positions;
      }

      for (const pName of entry.participantNames) {
        const hit = fuzzyScore(pName, token);
        if (hit && hit.score + 10 > bestFieldScore) {
          bestFieldScore = hit.score + 10;
          bestKind = "detail";
          bestPositions = hit.positions;
          bestDetailLabel = pName;
        }
      }

      const tokenDigits = /^[+\d().\s-]+$/.test(token) ? digitsOf(token) : "";
      for (const addr of entry.participantAddresses) {
        let hit = fuzzyScore(addr.address, token);
        if (tokenDigits) {
          const digitHit = fuzzyScoreDigits(
            addr.address,
            addr.digitIndices,
            addr.digits,
            tokenDigits,
          );
          if (digitHit && (!hit || digitHit.score > hit.score)) hit = digitHit;
        }
        const isDisplayName = addr.label === entry.displayName;
        const fieldScore = hit
          ? hit.score + (isDisplayName ? 30 : 0)
          : -Infinity;
        if (hit && fieldScore > bestFieldScore) {
          bestFieldScore = fieldScore;
          bestKind = isDisplayName ? "name" : "detail";
          bestPositions = addr.offset
            ? hit.positions.map((pos) => pos + addr.offset)
            : hit.positions;
          bestDetailLabel = addr.label;
        }
      }

      if (!bestKind) {
        matchedAll = false;
        break;
      }
      totalScore += bestFieldScore;
      if (bestKind === "name") {
        for (const pos of bestPositions) namePositions.push(pos);
      } else {
        let existing = detailHits.get(bestDetailLabel);
        if (!existing) {
          existing = {
            label: bestDetailLabel,
            score: 0,
            positions: [],
          };
          detailHits.set(bestDetailLabel, existing);
        }
        existing.score += bestFieldScore;
        for (const pos of bestPositions) existing.positions.push(pos);
      }
    }

    if (!matchedAll) continue;

    if (tokens.length > 1) {
      const fullHit = fuzzyScore(entry.displayName, fullLower);
      if (fullHit) totalScore += 20;
    }

    // Gentle recency tiebreaker so active threads surface ahead of dormant
    // ones when match quality is otherwise indistinguishable.
    const recencyBonus = Math.max(0, 4 - index * 0.05);
    totalScore += recencyBonus;

    let detail = "";
    let detailMatches = EMPTY_ARRAY;
    if (detailHits.size) {
      let bestDetail = null;
      for (const hit of detailHits.values()) {
        if (!bestDetail || hit.score > bestDetail.score) bestDetail = hit;
      }
      detail = bestDetail.label;
      detailMatches = bestDetail.positions;
    }

    ranked.push({
      conversation,
      score: totalScore,
      nameMatches: namePositions,
      detail,
      detailMatches,
      tag: currentID && conversation.id === currentID ? "Current" : "",
      index,
    });
  }

  ranked.sort(
    (a, b) =>
      b.score - a.score ||
      a.index - b.index ||
      compareStrings(b.conversation.id, a.conversation.id),
  );
  const sliced = Number.isFinite(limit) ? ranked.slice(0, limit) : ranked;
  return sliced.map(
    ({ conversation, score, nameMatches, detail, detailMatches, tag }) => ({
      conversation,
      score,
      nameMatches,
      detail,
      detailMatches,
      tag,
    }),
  );
}

// A conversation-kind outbox row only matters to the new chat flow. A send is
// confirmed by its stored message, which then speaks for it whether or not
// that message is on a loaded page. A reaction is never confirmed: accepted is
// as far as it goes, and the reacted-to message shows the result.
export function threadOutbox(outbox, conversationID) {
  return outbox.filter((item) => {
    const body = item.request || {};
    if (body.kind === "conversation") return false;
    if ((body.conversation_id || item.conversation_id) !== conversationID)
      return false;
    if (body.kind === "reaction" && item.state === "accepted") return false;
    return item.state !== "confirmed";
  });
}

const GROUP_GAP = 10 * 60 * 1000;

// Rows for the thread: time dividers, messages, and pending outbox items, with
// grouping flags for bubble shapes and sender labels.
export function layoutThread(messages, outbox, options = {}) {
  const now = options.now || new Date();
  const items = [];
  for (const message of messages)
    items.push({
      kind: "message",
      key: `m:${message.id}`,
      time: messageTime(message),
      sender:
        message.direction === "outgoing"
          ? "me"
          : message.direction === "system"
            ? "system"
            : `p:${message.sender_id || ""}`,
      direction: message.direction,
      message,
    });
  for (const item of outbox)
    items.push({
      kind: "outbox",
      key: `o:${item.id}`,
      time: instant(item.created),
      sender: "me",
      direction: "outgoing",
      item,
    });
  items.sort((a, b) => a.time - b.time || compareStrings(a.key, b.key));
  const rows = [];
  const dayLabels = new Map();
  let previous;
  let prevYear = -1,
    prevMonth = -1,
    prevDay = -1;
  for (const item of items) {
    const date = new Date(item.time);
    const year = date.getFullYear(),
      month = date.getMonth(),
      day = date.getDate();
    if (
      !previous ||
      item.time - previous.time > GROUP_GAP ||
      year !== prevYear ||
      month !== prevMonth ||
      day !== prevDay
    ) {
      const dayKey = Number.isNaN(year) ? -1 : year * 512 + month * 32 + day;
      let dayText = dayLabels.get(dayKey);
      if (dayText === undefined) {
        dayText = dayLabel(date, now);
        dayLabels.set(dayKey, dayText);
      }
      rows.push({
        kind: "divider",
        key: `d:${item.key}`,
        label: `${dayText} • ${clockTime(date)}`,
      });
    }
    rows.push(item);
    previous = item;
    prevYear = year;
    prevMonth = month;
    prevDay = day;
  }
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.kind === "divider") continue;
    const before = rows[i - 1];
    const after = rows[i + 1];
    row.first =
      !before || before.kind === "divider" || before.sender !== row.sender;
    row.last =
      !after || after.kind === "divider" || after.sender !== row.sender;
  }
  return rows;
}

// O(1) append for a newly arrived message strictly after the tail row.
// Returns null when the message belongs earlier and needs a full layout.
export function appendThreadMessage(rows, message, now = new Date()) {
  const item = {
    kind: "message",
    key: `m:${message.id}`,
    time: messageTime(message),
    sender:
      message.direction === "outgoing"
        ? "me"
        : message.direction === "system"
          ? "system"
          : `p:${message.sender_id || ""}`,
    direction: message.direction,
    message,
    first: true,
    last: true,
  };
  const last = rows.length ? rows[rows.length - 1] : null;
  if (last) {
    if (last.kind === "divider") return null;
    if (
      item.time < last.time ||
      (item.time === last.time && compareStrings(last.key, item.key) >= 0)
    )
      return null;
  }
  const date = new Date(item.time);
  const lastDate = last ? new Date(last.time) : null;
  const needDivider =
    !last ||
    item.time - last.time > GROUP_GAP ||
    date.getFullYear() !== lastDate.getFullYear() ||
    date.getMonth() !== lastDate.getMonth() ||
    date.getDate() !== lastDate.getDate();
  const added = [];
  let updatedPrev = null;
  if (needDivider) {
    added.push({
      kind: "divider",
      key: `d:${item.key}`,
      label: `${dayLabel(date, now)} • ${clockTime(date)}`,
    });
  } else if (last.sender === item.sender) {
    item.first = false;
    if (last.last) {
      last.last = false;
      updatedPrev = last;
    }
  }
  added.push(item);
  return { added, updatedPrev };
}

const URL_PATTERN = /\b(?:https?:\/\/|www\.)[^\s<>"']+[^\s<>"'.,;:!?)\]]/gi;
export const URL_HINT = /https?:\/\/|www\./i;
const WORD_CHAR = /[\p{L}\p{N}_]/u;

// Google repeats the owner across SIM legs, so every self participant id counts
// as "you" when attributing a reaction or highlighting a mention.
function selfParticipantIDs(conversation) {
  return participantInfo(conversation).selfIDs;
}

export function mentionLabel(participant) {
  return (
    participant?.name ||
    participant?.address ||
    participant?.id ||
    ""
  ).trim();
}

export function mentionCandidates(conversation) {
  if (!conversation) return [];
  return others(conversation)
    .map((participant) => ({
      id: participant.id,
      name: mentionLabel(participant),
      address: (participant.address || "").trim(),
      participant,
    }))
    .filter((candidate) => candidate.id && candidate.name);
}

// Active @mention token immediately preceding the cursor, or null when the
// cursor is not inside a mention trigger.
export function mentionQuery(text, cursor = (text || "").length) {
  const value = String(text || "");
  const pos = Math.max(0, Math.min(cursor, value.length));
  const before = value.slice(0, pos);
  const at = before.lastIndexOf("@");
  if (at < 0) return null;
  if (at > 0 && WORD_CHAR.test(before[at - 1])) return null;
  const query = before.slice(at + 1);
  if (query.length > 64 || /[\r\n]/.test(query) || /^\s/.test(query))
    return null;
  return { start: at, end: pos, query };
}

export function matchMentions(conversation, query = "") {
  const needle = String(query || "")
    .trim()
    .toLowerCase();
  const candidates = mentionCandidates(conversation);
  if (!needle) {
    return [...candidates].sort((a, b) =>
      a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
    );
  }
  const scored = [];
  for (const candidate of candidates) {
    const nameLower = candidate.name.toLowerCase();
    const addrLower = candidate.address.toLowerCase();
    const words = nameLower.split(/\s+/);
    let rank = 0;
    if (nameLower.startsWith(needle)) rank = 3;
    else if (words.some((word) => word.startsWith(needle))) rank = 2;
    else if (nameLower.includes(needle) || addrLower.includes(needle)) rank = 1;
    if (rank > 0) scored.push({ candidate, rank });
  }
  return scored
    .sort(
      (a, b) =>
        b.rank - a.rank ||
        a.candidate.name.localeCompare(b.candidate.name, undefined, {
          sensitivity: "base",
        }),
    )
    .map((entry) => entry.candidate);
}

export function insertMention(text, range, participant) {
  const value = String(text || "");
  const start = Math.max(
    0,
    Math.min(range?.start ?? value.length, value.length),
  );
  const end = Math.max(start, Math.min(range?.end ?? start, value.length));
  const label = mentionLabel(participant);
  const after = value.slice(end);
  const token = `@${label}`;
  const spacer = after.startsWith(" ") ? "" : " ";
  const nextText = `${value.slice(0, start)}${token}${spacer}${after}`;
  const cursor = start + token.length + 1;
  return {
    text: nextText,
    cursor: Math.min(cursor, nextText.length),
    mention: {
      participant_id: participant.id,
      name: label,
    },
  };
}

function bareDigits(value) {
  return String(value || "")
    .split("@")[0]
    .replace(/\D+/g, "");
}

function mentionPatterns(
  conversation,
  mentions = [],
  { includeSelf = true } = {},
) {
  const info = participantInfo(conversation);
  const cacheKey = includeSelf ? "patternsAll" : "patternsOthers";
  if (!mentions?.length && info !== EMPTY_PARTICIPANT_INFO && info[cacheKey])
    return info[cacheKey];
  const self = info.selfIDs;
  const byID = info.byID;
  const entries = [];
  const addEntry = (token, participantID, display, isMe) => {
    const clean = String(token || "").trim();
    if (!clean || !participantID) return;
    entries.push({
      token: clean,
      tokenLower: clean.toLowerCase(),
      participant_id: participantID,
      name: display || clean,
      is_me: Boolean(isMe),
    });
  };

  for (const mention of mentions || []) {
    const id = mention?.participant_id || "";
    if (!id) continue;
    const participant = byID.get(id);
    const display = (
      mention.name ||
      mentionLabel(participant) ||
      id.split("@")[0]
    ).trim();
    const isMe = self.has(id) || Boolean(participant?.is_me);
    addEntry(display, id, display, isMe);
    if (participant) {
      const pName = mentionLabel(participant);
      if (pName && pName !== display) addEntry(pName, id, display, isMe);
      const digits = bareDigits(participant.address || id);
      if (digits) addEntry(digits, id, display, isMe);
      if (participant.address)
        addEntry(participant.address.trim(), id, display, isMe);
    } else {
      const digits = bareDigits(id);
      if (digits) addEntry(digits, id, display, isMe);
    }
  }

  const participants = includeSelf
    ? conversation?.participants || []
    : info.others;
  for (const participant of participants) {
    if (!participant?.id) continue;
    const display = mentionLabel(participant);
    if (!display) continue;
    const isMe = self.has(participant.id) || Boolean(participant.is_me);
    addEntry(display, participant.id, display, isMe);
  }

  const seen = new Set();
  const result = entries
    .filter((entry) => {
      const key = `${entry.tokenLower}\0${entry.participant_id}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .sort((a, b) => b.token.length - a.token.length);
  if (!mentions?.length && info !== EMPTY_PARTICIPANT_INFO)
    info[cacheKey] = result;
  return result;
}

function findNextMention(text, fromIndex, patterns) {
  const lower = text.toLowerCase();
  let at = text.indexOf("@", fromIndex);
  while (at >= 0) {
    if (at === 0 || !WORD_CHAR.test(text[at - 1])) {
      for (const pattern of patterns) {
        const end = at + 1 + pattern.token.length;
        if (
          end <= text.length &&
          lower.slice(at + 1, end) === pattern.tokenLower &&
          (end === text.length || !WORD_CHAR.test(text[end]))
        ) {
          return { start: at, end, pattern };
        }
      }
    }
    at = text.indexOf("@", at + 1);
  }
  return null;
}

export function resolveMentions(text, conversation, drafted = []) {
  const value = String(text || "");
  if (!value.includes("@")) return [];
  const patterns = mentionPatterns(conversation, drafted, {
    includeSelf: false,
  });
  if (!patterns.length) return [];
  const resolved = [];
  const seen = new Set();
  let index = 0;
  while (index < value.length) {
    const match = findNextMention(value, index, patterns);
    if (!match) break;
    const { pattern } = match;
    if (!seen.has(pattern.participant_id)) {
      seen.add(pattern.participant_id);
      resolved.push({
        participant_id: pattern.participant_id,
        name: pattern.name,
      });
    }
    index = match.end;
  }
  return resolved;
}

function segmentMentions(text, patterns) {
  if (!patterns.length || !text.includes("@")) return [{ text }];
  const segments = [];
  let index = 0;
  while (index < text.length) {
    const match = findNextMention(text, index, patterns);
    if (!match) break;
    if (match.start > index) {
      segments.push({ text: text.slice(index, match.start) });
    }
    const { pattern } = match;
    segments.push({
      text: `@${pattern.name}`,
      mention: {
        participant_id: pattern.participant_id,
        name: pattern.name,
        is_me: pattern.is_me,
      },
    });
    index = match.end;
  }
  if (index < text.length) segments.push({ text: text.slice(index) });
  return segments;
}

export function linkify(text, options = {}) {
  const source = String(text || "");
  if (!source) return [];
  const hasAt = source.includes("@");
  const patterns =
    hasAt && (options?.mentions?.length || options?.conversation)
      ? mentionPatterns(options.conversation, options.mentions)
      : EMPTY_ARRAY;
  if (!URL_HINT.test(source)) {
    return patterns.length
      ? segmentMentions(source, patterns)
      : [{ text: source }];
  }
  const pushText = (segments, chunk) => {
    if (!chunk) return;
    if (!patterns.length) {
      segments.push({ text: chunk });
      return;
    }
    segments.push(...segmentMentions(chunk, patterns));
  };
  const segments = [];
  let index = 0;
  for (const match of source.matchAll(URL_PATTERN)) {
    if (match.index > index)
      pushText(segments, source.slice(index, match.index));
    const url = match[0];
    segments.push({
      text: url,
      href: url.startsWith("www.") ? `https://${url}` : url,
    });
    index = match.index + url.length;
  }
  if (index < source.length) pushText(segments, source.slice(index));
  return segments;
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Splits text into runs, flagging every case-insensitive occurrence of query.
export function highlightRuns(text, query) {
  const source = text || "";
  const needle = (query || "").trim();
  if (!needle) return source ? [{ text: source }] : [];
  const runs = [];
  let index = 0;
  for (const match of source.matchAll(
    new RegExp(escapeRegExp(needle), "giu"),
  )) {
    if (match.index > index)
      runs.push({ text: source.slice(index, match.index) });
    runs.push({ text: match[0], match: true });
    index = match.index + match[0].length;
  }
  if (index < source.length) runs.push({ text: source.slice(index) });
  return runs;
}

// The bridge's message search rule, so loaded messages can join its results.
export function messageMatches(message, query) {
  const needle = (query || "").trim().toLowerCase();
  if (!needle || message.deleted) return false;
  return [message.text, message.subject].some((value) =>
    (value || "").toLowerCase().includes(needle),
  );
}

// Matching message IDs, newest first. Loaded copies replace search results,
// so an edit or deletion since the search wins and new arrivals join in.
export function searchMatches(results, loaded, query) {
  const messages = new Map(results.map((message) => [message.id, message]));
  for (const message of loaded) messages.set(message.id, message);
  return sortMessages(
    [...messages.values()].filter((message) => messageMatches(message, query)),
  )
    .reverse()
    .map((message) => message.id);
}

export function formatSize(size) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${Math.ceil(size / 1024)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

export function fullImageFor(attachments, previous, index) {
  const preview = previous[index];
  const partID = preview.part_id;
  let full =
    partID && attachments.find((attachment) => attachment.part_id === partID);
  // Older snapshots lack part IDs. Match by position only if the other parts agree.
  if (
    !full &&
    attachments.length === previous.length &&
    !(partID && attachments[index]?.part_id) &&
    previous.every(
      (attachment, i) => i === index || attachment.id === attachments[i].id,
    )
  ) {
    full = attachments[index];
  }
  if (
    full?.available &&
    full.id !== preview.id &&
    !full.preview &&
    full.mime?.startsWith("image/")
  )
    return full;
}

export function summarizeHistory(jobs) {
  const summary = { total: 0, active: 0, complete: 0, failed: 0, paused: 0 };
  for (const job of jobs) {
    summary.total++;
    if (job.state === "complete") summary.complete++;
    else if (job.state === "failed") summary.failed++;
    else if (job.state === "paused") summary.paused++;
    else summary.active++;
  }
  return summary;
}

export function reactedByMe(reaction, conversation) {
  const self = selfParticipantIDs(conversation);
  return (reaction?.participants || []).some((id) => self.has(id));
}

// Names behind a reaction chip, with the owner first and labelled "You".
export function reactionNames(reaction, conversation) {
  const { selfIDs: self, byID } = participantInfo(conversation);
  const names = [];
  let mine = false;
  for (const id of reaction?.participants || []) {
    if (self.has(id)) {
      mine = true;
      continue;
    }
    const participant = byID.get(id);
    const name = participant?.name || participant?.address || "Someone";
    if (!names.includes(name)) names.push(name);
  }
  return mine ? ["You", ...names] : names;
}

export function formatNameList(names) {
  if (names.length < 3) return names.join(" and ");
  return `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`;
}

// Tooltip for a reaction chip: who reacted, and with what.
export function reactionTitle(reaction, conversation) {
  const names = reactionNames(reaction, conversation);
  const emoji = reaction?.emoji || "";
  if (!names.length) return `Reacted ${emoji}`.trim();
  return `${formatNameList(names)} reacted ${emoji}`.trim();
}

// The worker takes eligible queued jobs oldest-updated first, so a job's place
// in that order is how many other imports run before this one.
export function queuePosition(jobs, id) {
  let targetIndex = -1;
  let targetTime = 0;
  let index = 0;
  for (const job of jobs) {
    if (job.state === "queued" && job.id === id) {
      targetIndex = index;
      targetTime = instant(job.updated);
      break;
    }
    index++;
  }
  if (targetIndex < 0) return -1;
  let ahead = 0;
  index = 0;
  for (const job of jobs) {
    if (job.state === "queued") {
      const time = instant(job.updated);
      if (time < targetTime || (time === targetTime && index < targetIndex))
        ahead++;
    }
    index++;
  }
  return ahead;
}

// What to say above the oldest stored message. A thread whose import has not
// finished is not a complete history, and silently looking complete is what
// makes a half-imported thread read as a broken one. Null once the import is
// done and the thread can be trusted to be whole.
export function importStatus(job, { ahead = 0, connected = true } = {}) {
  if (!job)
    return {
      state: "idle",
      label: "Older messages have not been imported from this conversation.",
      action: "Import from phone",
    };
  if (job.state === "complete") return null;
  if (job.state === "failed")
    return {
      state: "failed",
      label: job.detail || "Import stopped.",
      action: "Try again",
    };
  if (job.state === "paused")
    return { state: "paused", label: "Import paused.", action: "Resume" };
  const progress = job.records ? ` · ${job.records} imported` : "";
  if (job.detail) return { state: "waiting", label: job.detail + progress };
  if (!connected)
    return {
      state: "waiting",
      label: `Older messages import when the phone reconnects${progress}`,
    };
  if (ahead > 0)
    return {
      state: "waiting",
      label: `Waiting to import older messages · ${ahead} ${
        ahead === 1 ? "conversation" : "conversations"
      } ahead${progress}`,
    };
  return {
    state: "active",
    label: `Importing older messages from your phone…${progress}`,
  };
}

// --- Contacts and participants ---------------------------------------------

// The phone reports a number the way it dials or displays it, so a query typed
// with punctuation still has to reach the contact behind it.
const digitsOf = (value) => (value || "").replace(/\D/g, "");

// A contact is identified by the number it would address, because the address
// book repeats one person per number and per SIM.
export function contactKey(contact) {
  return (
    contact?.address ||
    `${contact?.id || ""}:${contact?.formatted || contact?.name || ""}`
  );
}

export function contactName(contact) {
  return contact?.name || contact?.formatted || contact?.address || "Unknown";
}

// The second line of a picker row, empty when the first line is already the
// number.
export function contactDetail(contact) {
  const number = contact?.formatted || contact?.address || "";
  return contact?.name ? number : "";
}

// A number typed in full is a recipient in its own right, so someone who is not
// in the address book is still reachable.
export function typedRecipient(value) {
  const text = (value || "").trim();
  if (!/^\+[1-9]\d{6,14}$/.test(text)) return null;
  return { id: "", name: "", address: text, formatted: text };
}

const contactSearchCache = new WeakMap();
function contactIndex(contact) {
  let cached = contactSearchCache.get(contact);
  if (
    cached &&
    cached.name === contact.name &&
    cached.address === contact.address &&
    cached.formatted === contact.formatted
  )
    return cached;
  const nameLower = (contact.name || "").toLowerCase();
  cached = {
    name: contact.name,
    address: contact.address,
    formatted: contact.formatted,
    nameLower,
    words: nameLower.split(/\s+/),
    numbers: [digitsOf(contact.address), digitsOf(contact.formatted)],
  };
  contactSearchCache.set(contact, cached);
  return cached;
}

// Contacts to offer for what has been typed so far. An empty query offers the
// address book as the bridge ordered it, which puts frequent contacts first.
export function matchContacts(
  contacts,
  query,
  { exclude = [], limit = 8 } = {},
) {
  const taken = exclude.length ? new Set(exclude.map(contactKey)) : EMPTY_SET;
  const needle = (query || "").trim().toLowerCase();
  if (!needle) {
    const result = [];
    for (const contact of contacts || []) {
      if (!contact.address || taken.has(contactKey(contact))) continue;
      result.push(contact);
      if (result.length >= limit) break;
    }
    return result;
  }
  const terms = needle.split(/\s+/);
  const needleDigits = /^[+\d().\s-]+$/.test(needle) ? digitsOf(needle) : "";
  const ranked = [];
  for (const contact of contacts || []) {
    if (!contact.address || taken.has(contactKey(contact))) continue;
    const entry = contactIndex(contact);
    const { nameLower: name, words, numbers } = entry;
    let rank = -1;
    if (name.startsWith(needle)) rank = 0;
    else if (terms.every((term) => words.some((word) => word.startsWith(term))))
      rank = 1;
    else if (
      needleDigits &&
      numbers.some((number) => number.startsWith(needleDigits))
    )
      rank = 2;
    else if (name.includes(needle)) rank = 3;
    else if (
      needleDigits &&
      numbers.some((number) => number.includes(needleDigits))
    )
      rank = 4;
    if (rank >= 0) ranked.push({ rank, contact });
  }
  return ranked
    .sort((a, b) => a.rank - b.rank)
    .slice(0, limit)
    .map((entry) => entry.contact);
}

// Everyone in a conversation, with the owner last and named as themselves.
export function participantList(conversation) {
  const people = others(conversation).map((participant) => ({
    id: participant.id,
    name: participant.name || participant.address || participant.id,
    detail: participant.name ? participant.address || "" : "",
    isMe: false,
  }));
  const me = (conversation?.participants || []).find(
    (participant) => participant.is_me,
  );
  if (me)
    people.push({
      id: me.id,
      name: "You",
      detail: me.address || "",
      isMe: true,
    });
  return people;
}

// What the compose view says under the recipient field. Naming a group is only
// offered once there is a group to name.
export function composeHint(recipients, contactBook) {
  if (recipients.length > 1)
    return "Your phone creates the group. A name is only kept if it creates an RCS group.";
  if (contactBook?.stale)
    return "Showing contacts from the last time the phone was reachable.";
  if (!contactBook?.contacts?.length)
    return "Type international numbers such as +14155550100.";
  return "Pick contacts, or type an international number such as +14155550100.";
}

function sinceLabel(value, now) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const minutes = Math.max(0, Math.round((now - date) / 60000));
  const ago =
    minutes < 1
      ? "just now"
      : minutes < 60
        ? `${minutes} min ago`
        : minutes < 48 * 60
          ? `${Math.round(minutes / 60)} h ago`
          : `${Math.round(minutes / 1440)} days ago`;
  const when = sameDay(date, now)
    ? clockTime(date)
    : `${dayLabel(date, now)} ${clockTime(date)}`;
  return `${when} (${ago})`;
}

// A successful history check only proves the phone answered. The bridge also
// reports when data from it last changed anything and how many updates it
// could not read, which is what shows whether syncing actually works.
export function syncSummary(status, now = new Date()) {
  const lines = [];
  if (status.last_data_received)
    lines.push(
      `Last new data from phone: ${sinceLabel(status.last_data_received, now)}.`,
    );
  else lines.push("No new data from the phone has been recorded yet.");
  if (status.last_sync)
    lines.push(
      `Recent history checked ${sinceLabel(status.last_sync, now)}.${
        status.sync_state === "failed" ? " Latest check failed." : ""
      }`,
    );
  else lines.push("Recent history has not been reconciled yet.");
  let warning = "";
  if (status.dropped_updates) {
    warning = `${status.dropped_updates} phone update${
      status.dropped_updates === 1 ? "" : "s"
    } could not be read`;
    if (status.last_dropped_update)
      warning += `, most recently ${sinceLabel(status.last_dropped_update, now)}`;
    warning += ". Some messages may be missing.";
  }
  return { lines, warning };
}
