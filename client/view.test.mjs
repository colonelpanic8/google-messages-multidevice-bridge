import test from "node:test";
import assert from "node:assert/strict";
import {
  appendThreadMessage,
  clockTime,
  dayLabel,
  dividerLabel,
  contactDetail,
  contactKey,
  contactName,
  displayName,
  quoteAuthor,
  quoteSnippet,
  filterConversations,
  fullImageFor,
  fuzzyMatchConversations,
  fuzzyScore,
  highlightPositions,
  highlightRuns,
  importStatus,
  syncSummary,
  initials,
  insertMention,
  layoutThread,
  linkify,
  listTime,
  matchContacts,
  matchMentions,
  mentionQuery,
  newestMessage,
  participantByID,
  participantList,
  previewLine,
  queuePosition,
  resolveMentions,
  rowHeightEstimate,
  typedRecipient,
  reactedByMe,
  reactionNames,
  reactionTitle,
  messageStatus,
  outboxStatus,
  searchMatches,
  slidingRows,
  sortConversations,
  threadOutbox,
  sendRetryDelay,
  upsertConversationOrder,
  variableVirtualWindow,
  virtualWindow,
  visibleIndexRange,
} from "./view.mjs";

const at = (minutes) =>
  new Date(Date.UTC(2026, 8, 13, 12, minutes)).toISOString();
const now = new Date(Date.UTC(2026, 8, 13, 13, 0));

test("an image viewer follows its part even when the full media arrives out of order", () => {
  const thumbnail = {
    id: "thumb",
    part_id: "first",
    available: true,
    preview: true,
    mime: "image/png",
  };
  const other = {
    id: "other",
    part_id: "second",
    available: true,
    mime: "image/png",
  };
  const full = { ...thumbnail, id: "full", preview: false };
  assert.equal(fullImageFor([other, full], [thumbnail, other], 0), full);
  assert.equal(
    fullImageFor([other, thumbnail], [thumbnail, other], 0),
    undefined,
  );
  assert.equal(fullImageFor([other], [thumbnail], 0), undefined);

  const legacyThumbnail = { ...thumbnail, part_id: undefined };
  assert.equal(fullImageFor([full, other], [legacyThumbnail, other], 0), full);
  assert.equal(
    fullImageFor([other, full], [legacyThumbnail, other], 0),
    undefined,
  );
});

test("cached date formatters preserve local date labels and invalid dates", () => {
  const date = new Date(2024, 4, 12, 16, 30);
  assert.equal(
    clockTime(date),
    date.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" }),
  );
  assert.equal(
    dayLabel(date, now),
    date.toLocaleDateString([], {
      year: "numeric",
      month: "short",
      day: "numeric",
    }),
  );
  assert.equal(
    dividerLabel(date, now),
    `${dayLabel(date, now)} • ${clockTime(date)}`,
  );
  assert.equal(clockTime(new Date(NaN)), "Invalid Date");
  assert.equal(dayLabel(new Date(NaN)), "Invalid Date");
});

test("thread layout orders messages and outbox together without mutating inputs", () => {
  const messages = [
    { id: "b", time: at(2), direction: "incoming" },
    { id: "a", time: at(2), direction: "outgoing" },
    { id: "early", time: at(0), direction: "incoming" },
  ];
  const rows = layoutThread(messages, [{ id: "send", created: at(1) }], {
    now,
  });
  assert.deepEqual(
    rows.filter((row) => row.kind !== "divider").map((row) => row.key),
    ["m:early", "o:send", "m:a", "m:b"],
  );
  assert.deepEqual(
    messages.map((message) => message.id),
    ["b", "a", "early"],
  );
});

test("thread layout groups consecutive senders and inserts time dividers", () => {
  const rows = layoutThread(
    [
      { id: "1", time: at(0), direction: "incoming", sender_id: "a" },
      { id: "2", time: at(1), direction: "incoming", sender_id: "a" },
      { id: "3", time: at(2), direction: "outgoing", sender_id: "me" },
      { id: "4", time: at(30), direction: "incoming", sender_id: "a" },
    ],
    [{ id: "o1", created: at(31), state: "queued", request: { text: "hi" } }],
    { now },
  );
  assert.deepEqual(
    rows.map((row) => row.kind),
    [
      "divider",
      "message",
      "message",
      "message",
      "divider",
      "message",
      "outbox",
    ],
  );
  assert.deepEqual(
    rows
      .filter((row) => row.kind !== "divider")
      .map((row) => [row.first, row.last]),
    [
      [true, false],
      [false, true],
      [true, true],
      [true, true],
      [true, true],
    ],
  );
});

test("outbox rows hide conversation requests and confirmed stored sends", () => {
  const outbox = [
    { id: "a", state: "queued", request: { conversation_id: "c", text: "x" } },
    {
      id: "b",
      state: "confirmed",
      message_id: "m1",
      request: { conversation_id: "c" },
    },
    {
      id: "c",
      state: "confirmed",
      message_id: "m9",
      request: { conversation_id: "c" },
    },
    {
      id: "d",
      state: "queued",
      request: { kind: "conversation", recipients: ["+1"] },
      conversation_id: "c",
    },
    { id: "e", state: "queued", request: { conversation_id: "other" } },
    {
      id: "f",
      state: "accepted",
      request: { kind: "reaction", conversation_id: "c", emoji: "👍" },
    },
    {
      id: "g",
      state: "sending",
      request: { kind: "reaction", conversation_id: "c", emoji: "👍" },
    },
    { id: "h", state: "accepted", request: { conversation_id: "c" } },
  ];
  assert.deepEqual(
    threadOutbox(outbox, "c").map((item) => item.id),
    ["a", "g", "h"],
  );
});

test("status labels collapse provider states", () => {
  assert.deepEqual(messageStatus("outgoing_displayed"), {
    label: "Read",
    error: false,
  });
  assert.deepEqual(messageStatus("outgoing_delivered"), {
    label: "Delivered",
    error: false,
  });
  assert.deepEqual(messageStatus("outgoing_complete"), {
    label: "Sent",
    error: false,
  });
  assert.deepEqual(messageStatus("outgoing_sending"), {
    label: "Sending…",
    error: false,
  });
  assert.deepEqual(messageStatus("outgoing_not_delivered_yet"), {
    label: "Sent",
    error: false,
  });
  assert.deepEqual(messageStatus("outgoing_failed_generic"), {
    label: "Not sent",
    error: true,
  });
  assert.equal(messageStatus("incoming_complete").label, "");
});

test("an outbox row reports progress until its message takes over", () => {
  const sending = { label: "Sending…", error: false };
  assert.deepEqual(outboxStatus({ state: "queued" }, true), sending);
  assert.deepEqual(outboxStatus({ state: "queued" }, false), {
    label: "Waiting for phone…",
    error: false,
  });
  assert.deepEqual(outboxStatus({ state: "sending" }, true), sending);
  assert.deepEqual(
    outboxStatus({ state: "accepted", detail: "Google accepted" }, true),
    sending,
  );
  assert.deepEqual(outboxStatus({ state: "confirmed" }, true), sending);
  assert.deepEqual(
    outboxStatus({ state: "ambiguous", detail: "unknown" }, true),
    { label: "Not sent · unknown", error: true },
  );
});

test("names, initials, and search", () => {
  const conversation = {
    id: "9",
    participants: [
      { id: "1", name: "Me", is_me: true },
      { id: "2", name: "Ada Lovelace", address: "+15550100" },
      { id: "3", name: "Ada Lovelace", address: "+15550100" },
    ],
  };
  assert.equal(displayName(conversation), "Ada Lovelace");
  const selfCopies = {
    id: "1",
    participants: [
      { id: "2", name: "Me", address: "+1300", is_me: true },
      { id: "17", name: "Kat", address: "+1949" },
      { id: "18", name: "Me", address: "+1300" },
    ],
  };
  assert.equal(displayName(selfCopies), "Kat");
  assert.equal(filterConversations([selfCopies], "kat").length, 1);
  assert.equal(initials("Ada Lovelace"), "A");
  assert.equal(initials("+1 555"), "");
  assert.equal(filterConversations([conversation], "0100").length, 1);
  assert.equal(filterConversations([conversation], "zzz").length, 0);
});

test("preview lines attribute the newest message", () => {
  const group = {
    id: "g",
    preview: "on my way",
    participants: [
      { id: "1", name: "Me", is_me: true },
      { id: "2", name: "Ada Lovelace", address: "+15550100" },
      { id: "3", name: "Grace Hopper", address: "+15550101" },
    ],
  };
  assert.equal(
    previewLine({ ...group, preview_direction: "outgoing" }),
    "You: on my way",
  );
  assert.equal(
    previewLine({
      ...group,
      preview_direction: "incoming",
      preview_sender_id: "3",
    }),
    "Grace: on my way",
  );
  assert.equal(
    previewLine({
      ...group,
      preview_direction: "incoming",
      preview_sender_id: "?",
    }),
    "on my way",
  );
  const direct = {
    id: "d",
    preview: "hi",
    preview_direction: "incoming",
    preview_sender_id: "2",
    participants: [
      { id: "1", name: "Me", is_me: true },
      { id: "2", name: "Ada Lovelace", address: "+15550100" },
    ],
  };
  assert.equal(previewLine(direct), "hi");
  assert.equal(
    previewLine({ ...direct, preview_direction: "outgoing" }),
    "You: hi",
  );
  assert.equal(previewLine({ id: "e", preview_direction: "outgoing" }), "");
});

test("list time uses clock time today", () => {
  assert.match(listTime(at(5), now), /12:05|13:05|\d/);
  assert.equal(listTime("", now), "");
});

test("linkify finds URLs and keeps surrounding text", () => {
  assert.deepEqual(linkify("see https://a.io/x, ok"), [
    { text: "see " },
    { text: "https://a.io/x", href: "https://a.io/x" },
    { text: ", ok" },
  ]);
  assert.deepEqual(linkify("plain"), [{ text: "plain" }]);
});

test("reaction attribution names participants and folds the owner's SIM legs", () => {
  const conversation = {
    id: "c",
    participants: [
      { id: "me", name: "Me", address: "+1300", is_me: true },
      { id: "me-sim2", name: "Me", address: "+1300" },
      { id: "a", name: "Ada Lovelace", address: "+15550100" },
      { id: "b", address: "+15550199" },
    ],
  };
  assert.deepEqual(
    reactionNames(
      { emoji: "👍", participants: ["a", "me-sim2"] },
      conversation,
    ),
    ["You", "Ada Lovelace"],
  );
  assert.deepEqual(
    reactionNames(
      { emoji: "👍", participants: ["a", "b", "gone"] },
      conversation,
    ),
    ["Ada Lovelace", "+15550199", "Someone"],
  );
  assert.equal(
    reactionTitle({ emoji: "👍", participants: ["me"] }, conversation),
    "You reacted 👍",
  );
  assert.equal(
    reactionTitle(
      { emoji: "❤️", participants: ["a", "b", "me"] },
      conversation,
    ),
    "You, Ada Lovelace, and +15550199 reacted ❤️",
  );
  assert.equal(
    reactionTitle({ emoji: "😮", participants: [] }, conversation),
    "Reacted 😮",
  );
  assert.equal(reactedByMe({ participants: ["me-sim2"] }, conversation), true);
  assert.equal(reactedByMe({ participants: ["a"] }, conversation), false);
});

test("import status distinguishes a running import from one still in line", () => {
  const jobs = [
    { id: "messages:a", state: "queued", updated: at(0) },
    { id: "messages:b", state: "queued", updated: at(1) },
    { id: "messages:c", state: "complete", updated: at(2) },
  ];
  assert.equal(queuePosition(jobs, "messages:a"), 0);
  assert.equal(queuePosition(jobs, "messages:b"), 1);
  assert.equal(queuePosition(jobs, "messages:c"), -1);

  const running = importStatus(jobs[0], { ahead: 0 });
  assert.equal(running.state, "active");
  assert.match(running.label, /Importing older messages/);

  const waiting = importStatus(jobs[1], { ahead: 1 });
  assert.equal(waiting.state, "waiting");
  assert.match(waiting.label, /1 conversation ahead/);
});

test("import status stays silent only once the conversation is fully imported", () => {
  assert.equal(importStatus({ state: "complete" }), null);
  assert.equal(importStatus(undefined).state, "idle");
  assert.equal(importStatus({ state: "paused" }).state, "paused");

  const failed = importStatus({
    state: "failed",
    detail: "cursor unsupported",
  });
  assert.equal(failed.state, "failed");
  assert.equal(failed.label, "cursor unsupported");
  assert.equal(importStatus({ state: "failed" }).label, "Import stopped.");

  const offline = importStatus(
    { state: "queued", records: 12 },
    {
      connected: false,
    },
  );
  assert.equal(offline.state, "waiting");
  assert.match(offline.label, /reconnects · 12 imported/);

  const retrying = importStatus({
    state: "queued",
    detail: "Phone history unavailable; will retry",
  });
  assert.match(retrying.label, /will retry/);
});

const addressBook = [
  { id: "p1", name: "Ada Lovelace", address: "+14155550100", frequent: true },
  { id: "p2", name: "Alan Turing", address: "+442071838750" },
  { id: "p3", name: "", address: "+15125550111", formatted: "(512) 555-0111" },
  { id: "p4", name: "No Number", address: "" },
];

test("contacts match by name, by word, and by the digits of a number", () => {
  assert.deepEqual(
    matchContacts(addressBook, "ada").map((c) => c.id),
    ["p1"],
  );
  assert.deepEqual(
    matchContacts(addressBook, "lovelace").map((c) => c.id),
    ["p1"],
  );
  assert.deepEqual(
    matchContacts(addressBook, "(512) 555").map((c) => c.id),
    ["p3"],
  );
  // A name prefix outranks a match buried in the middle of another name.
  assert.deepEqual(
    matchContacts(addressBook, "a").map((c) => c.id),
    ["p1", "p2"],
  );
});

test("typing another name fragment narrows the whole address book", () => {
  const contacts = [
    ...Array.from({ length: 8 }, (_, i) => ({
      name: "Ada Jones",
      address: `+1415555010${i}`,
    })),
    { name: "Ada Marie Lovelace", address: "+14155550108" },
  ];
  assert.ok(!matchContacts(contacts, "ad").includes(contacts[8]));
  for (const query of ["ad l", "ad lov", "LOV ad"]) {
    assert.deepEqual(matchContacts(contacts, query), [contacts[8]]);
  }
  assert.deepEqual(matchContacts(contacts, "absent 555"), []);
});

test("the picker offers only contacts that can be addressed", () => {
  assert.ok(!matchContacts(addressBook, "").some((c) => c.id === "p4"));
  assert.deepEqual(
    matchContacts(addressBook, "", { exclude: [addressBook[0]] }).map(
      (c) => c.id,
    ),
    ["p2", "p3"],
  );
});

test("a number typed in full is a recipient of its own", () => {
  assert.equal(typedRecipient(" +14155550100 ")?.address, "+14155550100");
  assert.equal(typedRecipient("4155550100"), null);
  assert.equal(typedRecipient("+1"), null);
});

test("a contact reads as its name over its number, and is keyed by number", () => {
  assert.equal(contactName(addressBook[0]), "Ada Lovelace");
  assert.equal(contactDetail(addressBook[0]), "+14155550100");
  // A contact with no name already shows its number, so the second line stays
  // empty rather than repeating it.
  assert.equal(contactName(addressBook[2]), "(512) 555-0111");
  assert.equal(contactDetail(addressBook[2]), "");
  assert.equal(contactKey(addressBook[0]), "+14155550100");
});

test("a group lists everyone with the owner last", () => {
  const conversation = {
    participants: [
      { id: "me", name: "Me", address: "+15550000000", is_me: true },
      { id: "a", name: "Ada", address: "+14155550100", is_me: false },
      { id: "b", name: "", address: "+442071838750", is_me: false },
    ],
  };
  assert.deepEqual(
    participantList(conversation).map((p) => [p.name, p.detail, p.isMe]),
    [
      ["Ada", "+14155550100", false],
      ["+442071838750", "", false],
      ["You", "+15550000000", true],
    ],
  );
});

test("highlight runs mark every match regardless of case or regex syntax", () => {
  assert.deepEqual(highlightRuns("Code? code! CODE?", "code?"), [
    { text: "Code?", match: true },
    { text: " code! " },
    { text: "CODE?", match: true },
  ]);
  assert.deepEqual(highlightRuns("plain", " "), [{ text: "plain" }]);
});

test("search matches merge loaded messages over results, newest first", () => {
  const results = [
    { id: "b", time: at(2), text: "pizza tonight?" },
    { id: "a", time: at(1), text: "Pizza place" },
  ];
  const loaded = [
    { id: "a", time: at(1), text: "Pizza place", deleted: true },
    { id: "c", time: at(3), text: "no", subject: "PIZZA" },
    { id: "d", time: at(4), text: "unrelated" },
  ];
  assert.deepEqual(searchMatches(results, loaded, "pizza"), ["c", "b"]);
});

test("a reorder slides only the moved rows that are on screen", () => {
  const view = { top: 100, bottom: 500 };
  const height = 68;
  // Row 900 jumps to the top of a 1000-row list, pushing the rest down one.
  const rows = [{ node: "moved", from: 100 + 900 * height, to: 100, height }];
  for (let index = 0; index < 999; index++) {
    const from = 100 + index * height;
    rows.push({
      node: index,
      from,
      to: index < 900 ? from + height : from,
      height,
    });
  }
  const moves = slidingRows(rows, view);
  assert.deepEqual(
    moves.map((move) => move.node),
    ["moved", 0, 1, 2, 3, 4, 5],
  );
  assert.equal(moves[0].delta, 900 * height);
  assert.equal(moves[1].delta, -height);
});

test("quotes name their author and summarize the original", () => {
  const conversation = {
    id: "c1",
    participants: [
      { id: "p1", name: "Ada" },
      { id: "me", is_me: true },
    ],
  };
  assert.equal(quoteSnippet(undefined), "Original message");
  assert.equal(quoteAuthor(undefined, conversation), "");
  assert.equal(quoteSnippet({ text: "  see\nyou   there " }), "see you there");
  assert.equal(
    quoteSnippet({ text: "", attachments: [{ mime: "image/jpeg" }] }),
    "Photo",
  );
  assert.equal(
    quoteSnippet({ text: "gone", deleted: true }),
    "Message deleted",
  );
  assert.equal(
    quoteAuthor({ direction: "incoming", sender_id: "p1" }, conversation),
    "Ada",
  );
  assert.equal(quoteAuthor({ direction: "outgoing" }, conversation), "You");
});

test("unanswered sends retry with backoff while refusals wait for the user", () => {
  const offline = new TypeError("Failed to fetch");
  assert.equal(sendRetryDelay(offline, 1), 2_000);
  assert.equal(sendRetryDelay(offline, 3), 8_000);
  assert.equal(sendRetryDelay(offline, 20), 60_000);
  assert.equal(sendRetryDelay({ status: 502 }, 1), 2_000);
  assert.equal(sendRetryDelay({ status: 429 }, 2), 4_000);
  assert.equal(sendRetryDelay({ status: 400 }, 1), 0);
  assert.equal(sendRetryDelay({ status: 401 }, 1), 0);
  assert.equal(sendRetryDelay({ status: 409 }, 1), 0);
});

test("mentionQuery detects active @triggers and ignores email addresses", () => {
  assert.deepEqual(mentionQuery("@ad", 3), {
    start: 0,
    end: 3,
    query: "ad",
  });
  assert.deepEqual(mentionQuery("hey @Ada Lo", 11), {
    start: 4,
    end: 11,
    query: "Ada Lo",
  });
  assert.equal(mentionQuery("user@example.com", 16), null);
  assert.equal(mentionQuery("hey @ada\nnext", 13), null);
  assert.equal(mentionQuery("hey @ ada", 9), null);
});

test("matchMentions, insertMention, resolveMentions, and linkify mentions", () => {
  const conversation = {
    id: "g",
    participants: [
      { id: "me", name: "My Self", address: "+15550000000", is_me: true },
      { id: "p1", name: "Ada Lovelace", address: "+14155550100" },
      { id: "p2", name: "Grace Hopper", address: "+14155550101" },
    ],
  };

  assert.deepEqual(
    matchMentions(conversation, "hop").map((c) => c.id),
    ["p2"],
  );
  assert.deepEqual(
    matchMentions(conversation, "").map((c) => c.id),
    ["p1", "p2"],
  );

  const inserted = insertMention(
    "Hello @ad",
    { start: 6, end: 9 },
    conversation.participants[1],
  );
  assert.equal(inserted.text, "Hello @Ada Lovelace ");
  assert.equal(inserted.cursor, 20);
  assert.deepEqual(inserted.mention, {
    participant_id: "p1",
    name: "Ada Lovelace",
  });

  assert.deepEqual(
    resolveMentions("Hello @Ada Lovelace and @Grace Hopper!", conversation, [
      inserted.mention,
    ]),
    [
      { participant_id: "p1", name: "Ada Lovelace" },
      { participant_id: "p2", name: "Grace Hopper" },
    ],
  );

  assert.deepEqual(
    linkify("Ping @Ada Lovelace and @15550000000 at https://example.com", {
      conversation,
      mentions: [
        { participant_id: "p1", name: "Ada Lovelace" },
        { participant_id: "me", name: "My Self" },
      ],
    }),
    [
      { text: "Ping " },
      {
        text: "@Ada Lovelace",
        mention: { participant_id: "p1", name: "Ada Lovelace", is_me: false },
      },
      { text: " and " },
      {
        text: "@My Self",
        mention: { participant_id: "me", name: "My Self", is_me: true },
      },
      { text: " at " },
      { text: "https://example.com", href: "https://example.com" },
    ],
  );
});

test("timestamps with trimmed fractions order by instant, not text", () => {
  const messages = [
    { id: "1", time: "2000-01-01T00:00:00.85Z" },
    { id: "3", time: "2000-01-01T00:00:00.852Z" },
    { id: "2", time: "2000-01-01T00:00:00.851Z" },
  ];
  assert.equal(newestMessage(messages).id, "3");
  assert.equal(newestMessage([]), undefined);
  assert.deepEqual(
    sortConversations([
      { id: "a", updated: "2000-01-01T00:00:00.85Z" },
      { id: "b", updated: "2000-01-01T00:00:00.852Z" },
    ]).map((c) => c.id),
    ["b", "a"],
  );
});

test("incremental conversation order matches full sort", () => {
  const initial = sortConversations([
    { id: "a", updated: at(1) },
    { id: "b", updated: at(3) },
    { id: "c", updated: at(2) },
  ]);
  const movedTop = upsertConversationOrder(initial, {
    id: "a",
    updated: at(5),
  });
  assert.deepEqual(
    movedTop.map((c) => c.id),
    ["a", "b", "c"],
  );
  const addedTie = upsertConversationOrder(movedTop, {
    id: "d",
    updated: at(3),
  });
  assert.deepEqual(
    addedTie.map((c) => c.id),
    sortConversations(addedTie).map((c) => c.id),
  );
});

test("visibleIndexRange finds only the rows intersecting the viewport", () => {
  const bounds = (i) => ({ top: 100 + i * 68, height: 68 });
  assert.deepEqual(visibleIndexRange(0, bounds, 100, 500), [0, -1]);
  assert.deepEqual(visibleIndexRange(1000, bounds, 100, 500), [0, 5]);
  assert.deepEqual(
    visibleIndexRange(1000, bounds, 100 + 68 * 50, 100 + 68 * 55),
    [50, 54],
  );
  assert.deepEqual(visibleIndexRange(10, bounds, 900, 1200), [10, 9]);
});

test("participantByID looks up participants without linear scans", () => {
  const conversation = {
    participants: [
      { id: "p1", name: "Ada" },
      { id: "p2", name: "Grace" },
    ],
  };
  assert.equal(participantByID(conversation, "p2")?.name, "Grace");
  assert.equal(participantByID(conversation, "missing"), undefined);
  assert.equal(participantByID({}, "p1"), undefined);
});

test("sync summary separates new data from successful checks", () => {
  const now = new Date(2026, 11, 5, 23, 30);
  const at = (h, m) => new Date(2026, 11, 5, h, m).toISOString();
  const stale = syncSummary(
    { last_sync: at(23, 29), last_data_received: at(17, 18) },
    now,
  );
  assert.match(stale.lines[0], /^Last new data from phone: .*\(6 h ago\)\.$/);
  assert.match(stale.lines[1], /^Recent history checked .*\(1 min ago\)\.$/);
  assert.equal(stale.warning, "");
  const dropping = syncSummary(
    {
      last_sync: at(23, 29),
      dropped_updates: 3,
      last_dropped_update: at(23, 20),
    },
    now,
  );
  assert.equal(
    dropping.lines[0],
    "No new data from the phone has been recorded yet.",
  );
  assert.match(
    dropping.warning,
    /^3 phone updates could not be read, most recently .*\(10 min ago\)\. Some messages may be missing\.$/,
  );
});

test("virtualWindow bounds fixed-height list slices with spacers", () => {
  assert.deepEqual(virtualWindow(0, 0, 800, 68, 10), {
    start: 0,
    end: 0,
    top: 0,
    bottom: 0,
  });
  assert.deepEqual(virtualWindow(10, 0, 800, 68, 10), {
    start: 0,
    end: 10,
    top: 0,
    bottom: 0,
  });
  const topSlice = virtualWindow(1600, 0, 680, 68, 5);
  assert.deepEqual(topSlice, {
    start: 0,
    end: 15,
    top: 0,
    bottom: 1585 * 68,
  });
  const midSlice = virtualWindow(1600, 68 * 500, 680, 68, 5);
  assert.deepEqual(midSlice, {
    start: 495,
    end: 515,
    top: 495 * 68,
    bottom: 1085 * 68,
  });
  const bottomSlice = virtualWindow(1600, 68 * 1590, 680, 68, 5);
  assert.equal(bottomSlice.end, 1600);
  assert.equal(bottomSlice.bottom, 0);
});

test("variableVirtualWindow slices variable-height prefix offsets cleanly", () => {
  assert.deepEqual(
    variableVirtualWindow(new Float64Array([0]), 0, 0, 800, 200),
    {
      start: 0,
      end: 0,
      top: 0,
      bottom: 0,
    },
  );
  const heights = [40, 100, 60, 240, 60, 60, 60, 60, 60, 60];
  const offsets = new Float64Array(heights.length + 1);
  let y = 0;
  for (let i = 0; i < heights.length; i++) {
    offsets[i] = y;
    y += heights[i];
  }
  offsets[heights.length] = y;
  const nearTop = variableVirtualWindow(offsets, y, 0, 150, 50);
  assert.equal(nearTop.start, 0);
  assert.equal(nearTop.top, 0);
  assert.equal(nearTop.end, 3);
  const nearBottom = variableVirtualWindow(offsets, y, y - 150, 150, 50);
  assert.equal(nearBottom.end, heights.length);
  assert.equal(nearBottom.bottom, 0);
  assert.ok(nearBottom.start > 0);
});

test("rowHeightEstimate distinguishes dividers, text, replies, and media", () => {
  assert.equal(rowHeightEstimate({ kind: "divider" }), 42);
  const plain = rowHeightEstimate({
    kind: "message",
    first: false,
    message: { text: "hi" },
  });
  const media = rowHeightEstimate({
    kind: "message",
    first: true,
    message: {
      reply_to: "m1",
      reactions: [{ emoji: "👍" }],
      attachments: [{ mime: "image/jpeg" }],
    },
  });
  assert.ok(media > plain + 200);
});

test("appendThreadMessage matches full layoutThread for newer messages", () => {
  const m1 = { id: "1", direction: "outgoing", time: at(1), text: "first" };
  const m2 = { id: "2", direction: "outgoing", time: at(2), text: "second" };
  const m3 = {
    id: "3",
    direction: "incoming",
    sender_id: "p1",
    time: at(20),
    text: "later",
  };
  const rows = layoutThread([m1], [], { now });
  const step1 = appendThreadMessage(rows, m2, now);
  assert.equal(step1.updatedPrev?.key, "m:1");
  rows.push(...step1.added);
  const step2 = appendThreadMessage(rows, m3, now);
  assert.equal(step2.updatedPrev, null);
  rows.push(...step2.added);
  assert.deepEqual(rows, layoutThread([m1, m2, m3], [], { now }));
  // Out-of-order message falls back to full layout.
  const older = {
    id: "0",
    direction: "outgoing",
    time: at(0),
    text: "earlier",
  };
  assert.equal(appendThreadMessage(rows, older, now), null);
});

test("fuzzyScore prefers exact, prefix, and word-boundary alignments over scattered hits", () => {
  const exact = fuzzyScore("Alex", "alex");
  const prefix = fuzzyScore("Alex Rivera", "alex");
  const midWord = fuzzyScore("Galaxia", "alex");
  assert.ok(exact && prefix && !midWord);
  assert.ok(exact.score > prefix.score);

  const initialsHit = fuzzyScore("Book club", "bc");
  const scatteredHit = fuzzyScore("abba club", "bc");
  assert.deepEqual(initialsHit.positions, [0, 5]);
  assert.ok(initialsHit.score > scatteredHit.score);

  const subseq = fuzzyScore("Weekend plans", "wknd");
  assert.deepEqual(subseq.positions, [0, 3, 5, 6]);
  assert.equal(fuzzyScore("Weekend plans", "xyz"), null);
});

test("highlightPositions merges adjacent indices into runs", () => {
  assert.deepEqual(highlightPositions("Weekend plans", [6, 0, 5, 3, 5]), [
    { text: "W", match: true },
    { text: "ee" },
    { text: "k", match: true },
    { text: "e" },
    { text: "nd", match: true },
    { text: " plans" },
  ]);
  assert.deepEqual(highlightPositions("Book club", []), [
    { text: "Book club" },
  ]);
});

test("fuzzyMatchConversations prioritizes previous and deprioritizes current on empty query", () => {
  const list = [
    { id: "c1", name: "Weekend plans", updated: at(30), participants: [] },
    { id: "c2", name: "Book club", updated: at(20), participants: [] },
    { id: "c3", name: "Project notes", updated: at(10), participants: [] },
  ];
  const empty = fuzzyMatchConversations(list, "", {
    currentID: "c1",
    previousID: "c3",
  });
  assert.deepEqual(
    empty.map((entry) => [entry.conversation.id, entry.tag]),
    [
      ["c3", "Previous"],
      ["c2", ""],
      ["c1", "Current"],
    ],
  );
});

test("fuzzyMatchConversations supports fuzzy, orderless, participant, and digit matching", () => {
  const list = [
    {
      id: "c1",
      name: "Weekend plans",
      updated: at(30),
      participants: [
        { id: "p1", name: "Alex Rivera", address: "+1 415 555-0100" },
        { id: "me", name: "You", is_me: true },
      ],
    },
    {
      id: "c2",
      name: "Book club",
      updated: at(20),
      participants: [
        { id: "p1", name: "Alex Rivera", address: "+14155550100" },
        { id: "p2", name: "Sam Okafor", address: "+442071838750" },
        { id: "me", name: "You", is_me: true },
      ],
    },
    {
      id: "c3",
      name: "",
      updated: at(10),
      participants: [{ id: "p3", address: "+1 (303) 555-0142" }],
    },
  ];

  const subseq = fuzzyMatchConversations(list, "wknd");
  assert.equal(subseq.length, 1);
  assert.equal(subseq[0].conversation.id, "c1");
  assert.deepEqual(subseq[0].nameMatches, [0, 3, 5, 6]);

  const orderless = fuzzyMatchConversations(list, "club book");
  assert.equal(orderless.length, 1);
  assert.equal(orderless[0].conversation.id, "c2");
  assert.deepEqual(highlightPositions("Book club", orderless[0].nameMatches), [
    { text: "Book", match: true },
    { text: " " },
    { text: "club", match: true },
  ]);

  const byMember = fuzzyMatchConversations(list, "sam book");
  assert.equal(byMember.length, 1);
  assert.equal(byMember[0].conversation.id, "c2");
  assert.equal(byMember[0].detail, "Sam Okafor");
  assert.deepEqual(byMember[0].detailMatches, [0, 1, 2]);

  const byDigits = fuzzyMatchConversations(list, "303555");
  assert.equal(byDigits.length, 1);
  assert.equal(byDigits[0].conversation.id, "c3");
  assert.equal(byDigits[0].detail, "");
  assert.deepEqual(
    highlightPositions("+1 (303) 555-0142", byDigits[0].nameMatches),
    [
      { text: "+1 (" },
      { text: "303", match: true },
      { text: ") " },
      { text: "555", match: true },
      { text: "-0142" },
    ],
  );
});
