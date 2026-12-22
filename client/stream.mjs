// SSE frames can span arbitrary UTF-8 network chunks; unfinished frames wait.
export function createParser(onEvent) {
  let pending = "";
  return (chunk) => {
    if (!chunk) return;
    if (chunk.includes("\r") || pending.endsWith("\r")) {
      pending = (pending + chunk).replace(/\r\n/g, "\n");
    } else {
      pending += chunk;
    }
    let offset = 0;
    let end;
    while ((end = pending.indexOf("\n\n", offset)) >= 0) {
      const frame = pending.slice(offset, end);
      offset = end + 2;
      const data = [];
      for (const line of frame.split("\n")) {
        if (line.startsWith("data:"))
          data.push(line.slice(5).replace(/^ /, ""));
      }
      if (data.length) onEvent(JSON.parse(data.join("\n")));
    }
    if (offset) pending = pending.slice(offset);
    if (pending.length > 2 ** 20) throw new Error("Stream frame too large");
  };
}
export function idempotencyKey() {
  const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return key;
}

export function newRequest(
  conversationID,
  text,
  attachmentIDs = [],
  mentions = [],
) {
  const body = {
    conversation_id: conversationID,
    text,
    attachment_ids: [...attachmentIDs],
  };
  if (mentions.length) {
    body.mentions = mentions.map((mention) => ({
      participant_id: mention.participant_id,
      ...(mention.name ? { name: mention.name } : {}),
    }));
  }
  return {
    key: idempotencyKey(),
    body,
  };
}

// Media and text never share one send; a caption follows as its own message.
// A reply quotes from the first of them.
export function splitRequests(
  conversationID,
  text,
  attachmentIDs = [],
  network = "google-messages",
  replyTo = "",
  mentions = [],
) {
  const requests = [];
  // Identical uploads have the same ID, and a single request requires distinct IDs.
  let batch = [];
  for (const id of attachmentIDs) {
    if (batch.length && (network === "whatsapp" || batch.includes(id))) {
      requests.push(newRequest(conversationID, "", batch));
      batch = [];
    }
    batch.push(id);
  }
  if (batch.length) requests.push(newRequest(conversationID, "", batch));
  if (text.trim())
    requests.push(newRequest(conversationID, text, [], mentions));
  if (replyTo && requests.length) requests[0].body.reply_to = replyTo;
  return requests;
}

export function newConversationRequest(recipients, name = "") {
  return {
    key: idempotencyKey(),
    body: { recipients: [...recipients], name: name.trim() },
  };
}

// Google Messages cannot change who is in a conversation, so the bridge
// addresses one to everyone instead and the phone decides whether that is the
// thread already open or a new group.
export function addParticipantsRequest(recipients, name = "") {
  return {
    key: idempotencyKey(),
    body: { recipients: [...recipients], name: name.trim() },
  };
}

export function newReactionRequest(messageID, emoji, remove = false) {
  return {
    key: idempotencyKey(),
    body: { message_id: messageID, emoji, remove },
  };
}

export function validateAttachments(files) {
  if (files.length > 10) throw new Error("Choose no more than 10 attachments.");
  const size = files.reduce((total, file) => total + file.size, 0);
  if (size > 20 * 1024 * 1024)
    throw new Error("Attachments must total 20 MiB or less.");
  return size;
}

// WebKitGTK can fire "playing" before the first played range exists. Its
// controls then keep the loading spinner until another readiness event.
export function refreshPlaybackControls(media) {
  media.addEventListener("timeupdate", function refresh() {
    if (!media.played.length) return;
    media.removeEventListener("timeupdate", refresh);
    if (
      !media.error &&
      media.networkState === media.NETWORK_LOADING &&
      media.readyState === media.HAVE_FUTURE_DATA
    )
      media.dispatchEvent(new Event("canplay"));
  });
}

export function pastedImages(clipboardData) {
  const fromItems = [...(clipboardData?.items || [])]
    .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
    .map((item) => item.getAsFile())
    .filter(Boolean);
  if (fromItems.length) return fromItems;
  return [...(clipboardData?.files || [])].filter((file) =>
    file.type.startsWith("image/"),
  );
}

// WebKitGTK, the engine behind the desktop window, hands the paste event a
// DataTransfer with nothing in it — not even the text it goes on to insert. An
// empty one is the signal to ask the clipboard itself; a populated one already
// said everything it has, so other engines never take the slower path.
export function clipboardDataEmpty(clipboardData) {
  return (
    ![...(clipboardData?.types || [])].length &&
    ![...(clipboardData?.items || [])].length &&
    ![...(clipboardData?.files || [])].length
  );
}

export async function clipboardImages(clipboard) {
  if (!clipboard?.read) return [];
  let items;
  try {
    items = await clipboard.read();
  } catch {
    // Reading can be refused outright (no permission, no clipboard access).
    return [];
  }
  const images = [];
  for (const item of items) {
    const type = [...(item.types || [])].find((value) =>
      value.startsWith("image/"),
    );
    if (!type) continue;
    try {
      images.push(await item.getType(type));
    } catch {
      // A flavor the clipboard advertises but cannot produce is not an image.
    }
  }
  return images;
}

export function pastedImageName(file, index = 0) {
  if (file.name) return file.name;
  const extensions = {
    "image/gif": "gif",
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/svg+xml": "svg",
    "image/webp": "webp",
  };
  const suffix = index ? `-${index + 1}` : "";
  return `pasted-image${suffix}.${extensions[file.type] || "img"}`;
}

// A page cursor covers only the messages on that page. Advancing a thread-wide
// cursor would discard delayed receipts for messages on previously loaded pages.
export function applyMessageEvent(entry, event) {
  const version = entry.versions.get(event.entity_id) ?? entry.cursor;
  if (event.id <= version) return false;
  entry.messages.set(event.entity_id, event.data);
  entry.versions.set(event.entity_id, event.id);
  return true;
}

export function mergeMessagePage(entry, page) {
  const cursor = page.cursor || 0;
  for (const message of page.messages || []) {
    if ((entry.versions.get(message.id) || 0) > cursor) continue;
    entry.messages.set(message.id, message);
    entry.versions.set(message.id, cursor);
  }
  if (!entry.fetched) entry.cursor = cursor;
}

// Heartbeats arrive every 15 seconds, including when no messages change.
export async function readStreamChunk(reader, controller, timeout = 45000) {
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    return await reader.read();
  } finally {
    clearTimeout(timer);
  }
}

// Pages backwards until there is nothing older, `cancelled` says to stop, or a
// page hands back the cursor it was given, which would otherwise spin forever.
export async function walkOlder(
  fetchPage,
  { before, cancelled = () => false, onPage } = {},
) {
  let cursor = before || "";
  while (cursor && !cancelled()) {
    const next = (await fetchPage(cursor)) || "";
    if (next === cursor) break;
    cursor = next;
    onPage?.(cursor);
  }
  return cursor;
}
