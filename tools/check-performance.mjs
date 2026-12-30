// Synthetic fixture only: instrumentation is injected by Playwright, never shipped.
export default async function checkPerformance(page, verify = true) {
  const assert = (condition, message) => {
    if (verify && !condition) throw new Error(message);
  };
  await page.evaluate(async () => {
    for (const registration of await navigator.serviceWorker.getRegistrations())
      await registration.unregister();
  });
  await page.route("**/sw.js", (route) => route.abort());
  await page.route("**/app.js", async (route) => {
    const response = await route.fetch();
    const headers = response.headers();
    delete headers["content-encoding"];
    delete headers["content-length"];
    await route.fulfill({
      response,
      headers,
      body:
        (await response.text()) +
        `
const measurements = { renders: 0, lists: 0 };
const revoked = new Set();
const revoke = URL.revokeObjectURL.bind(URL);
URL.revokeObjectURL = (url) => { revoke(url); revoked.add(url); };
const originalThreadRender = renderThread;
renderThread = () => { measurements.renders++; const start = performance.now(); originalThreadRender(); measurements.lastRenderMilliseconds = performance.now() - start; };
const originalListRender = renderList;
renderList = () => { measurements.lists++; const start = performance.now(); originalListRender(); measurements.lastListMilliseconds = performance.now() - start; };
window.performanceFixture = {
  measurements, renderThread, applyEvent, select, loadAll, revoked,
  previews: () => previewCache.size, previewURL, trimPreviews,
  message: () => threads.get(selected).messages.get("long-1500"),
};`,
    });
  });
  await page.reload();
  await page
    .getByRole("textbox", { name: "Bridge API token" })
    .fill("synthetic-browser-test-token-only");
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await page.getByRole("button", { name: /L Long history/ }).click();
  const start = Date.now();
  await page.getByRole("button", { name: "Conversation options" }).click();
  await page
    .getByRole("menuitem", { name: "Go to start of conversation" })
    .click();
  await page.waitForFunction(
    () => Number(document.getElementById("rows").dataset.count) === 3000,
  );
  assert(
    (await page.locator("#rows > .row, #rows > .divider").count()) < 200,
    "Long threads must virtualize rows instead of mounting all 3000 nodes",
  );
  const historyMilliseconds = Date.now() - start;
  assert(
    (await page.locator("#rows .react-choices").count()) === 0,
    "Closed reaction menus should not allocate buttons",
  );
  const reaction = page.locator("#rows .react summary").first();
  await reaction.click();
  await page.getByRole("button", { name: "React 👍", exact: true }).waitFor();
  await reaction.click();
  // The live update below targets the newest row, outside the initial window.
  await page.locator("#messages").evaluate((node) => {
    node.scrollTop = node.scrollHeight;
  });
  await page.getByText("Message 1500", { exact: true }).waitFor();
  const result = await page.evaluate(async () => {
    const f = window.performanceFixture;
    const settle = () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      );
    await settle();
    const samples = [];
    for (let i = 0; i < 8; i++) {
      const start = performance.now();
      f.renderThread();
      document.getElementById("messages").scrollHeight;
      samples.push(performance.now() - start);
      await settle();
    }
    samples.sort((a, b) => a - b);
    const before = f.measurements.renders;
    f.applyEvent({
      id: 1000001,
      type: "outbox",
      entity_id: "other-send",
      data: {
        id: "other-send",
        state: "queued",
        request: { conversation_id: "synthetic-sms", text: "Synthetic" },
      },
    });
    f.applyEvent({
      id: 1000002,
      type: "history",
      entity_id: "messages:synthetic-long",
      data: {
        id: "messages:synthetic-long",
        kind: "messages",
        conversation_id: "synthetic-long",
        state: "queued",
        records: 1500,
      },
    });
    await settle();
    const unrelatedRenders = f.measurements.renders - before;
    f.applyEvent({
      id: 1000003,
      type: "message",
      entity_id: "long-1500",
      data: { ...f.message(), text: "Updated synthetic message" },
    });
    await settle();
    const messageUpdateMilliseconds = f.measurements.lastRenderMilliseconds;
    const messageUpdated = document
      .getElementById("rows")
      .textContent.includes("Updated synthetic message");
    return {
      renderMilliseconds: { median: samples[4], max: samples[7] },
      unrelatedRenders,
      messageUpdated,
      messageUpdateMilliseconds,
      domElements: document.getElementById("rows").querySelectorAll("*").length,
    };
  });
  assert(
    result.unrelatedRenders === 0,
    "History progress and another chat's outbox must not rebuild messages",
  );
  assert(result.messageUpdated, "Live message updates must still appear");
  let requests = 0;
  const count = (request) => {
    if (request.url().includes("/messages?")) requests++;
  };
  page.on("request", count);
  await page.evaluate(() => window.performanceFixture.select("synthetic-sms"));
  await page.evaluate(async () => {
    window.performanceFixture.applyEvent({
      id: 1000004,
      type: "history",
      entity_id: "messages:synthetic-sms",
      data: {
        id: "messages:synthetic-sms",
        kind: "messages",
        conversation_id: "synthetic-sms",
        state: "queued",
      },
    });
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    );
  });
  assert(
    (await page.locator("#rows").textContent()).includes("Synthetic"),
    "History progress must preserve pending messages in an empty thread",
  );
  await page.evaluate(() => window.performanceFixture.select("synthetic-long"));
  page.off("request", count);
  assert(
    requests === 1,
    "Returning to a live cached conversation must not refetch messages",
  );
  if (verify) {
    await page.evaluate(() =>
      window.performanceFixture.select("synthetic-conversation"),
    );
    await page.waitForFunction(
      () =>
        document.querySelector("#rows img.preview")?.naturalWidth > 0 &&
        document.querySelector("#rows audio.preview")?.duration > 0 &&
        document.querySelector("#rows video.preview")?.videoWidth > 0,
    );
    const previewURLs = await page
      .locator("#rows .preview")
      .evaluateAll((nodes) => nodes.map((node) => node.src));
    await page.evaluate(() =>
      window.performanceFixture.trimPreviews(Number.MAX_SAFE_INTEGER),
    );
    assert(
      await page.evaluate(
        (urls) =>
          !urls.some((url) => window.performanceFixture.revoked.has(url)),
        previewURLs,
      ),
      "Trimming the media cache must spare media in the thread",
    );
    await page.evaluate(() =>
      window.performanceFixture.select("synthetic-group"),
    );
    await page.waitForFunction(
      () => window.performanceFixture.previews() === 0,
    );
    assert(
      await page.evaluate(
        (urls) =>
          urls.every((url) => window.performanceFixture.revoked.has(url)),
        previewURLs,
      ),
      "Leaving a conversation must revoke every media preview URL",
    );
    assert(
      await page.evaluate(async () => {
        const f = window.performanceFixture;
        const url = await f.previewURL("a".repeat(64), "image/png");
        f.trimPreviews(1024);
        const kept = !f.revoked.has(url);
        f.trimPreviews(Number.MAX_SAFE_INTEGER);
        return kept && f.revoked.has(url) && f.previews() === 0;
      }),
      "Media out of the thread must be released once the cache is full",
    );
  }
  const list = await page.evaluate(async () => {
    const f = window.performanceFixture;
    const settle = () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      );
    for (let i = 0; i < 2000; i++) {
      const id = `perf-${i}`;
      f.applyEvent({
        id: 3000000 + i,
        type: "conversation",
        entity_id: id,
        data: {
          id,
          name: `Synthetic person ${i}`,
          updated: "2020-01-01T00:00:00Z",
        },
      });
    }
    await settle();
    const initialMilliseconds = f.measurements.lastListMilliseconds;
    const search = document.getElementById("search");
    const samples = [];
    for (const query of ["Synthetic person 19", "Synthetic person 1", ""]) {
      search.value = query;
      search.dispatchEvent(new Event("input", { bubbles: true }));
      await settle();
      samples.push({
        query,
        milliseconds: f.measurements.lastListMilliseconds,
        matches: Number(document.getElementById("conversations").dataset.count),
        mounted: document.querySelectorAll(
          "#conversations > button.conversation",
        ).length,
      });
    }
    // The last of 2,000 rows jumps to the top, shifting every row above it.
    // From the top of the list: scroll anchoring would hide the shift.
    document.getElementById("conversations").scrollTop = 0;
    f.applyEvent({
      id: 3002000,
      type: "conversation",
      entity_id: "perf-0",
      data: {
        id: "perf-0",
        name: "Synthetic person 0",
        updated: new Date().toISOString(),
      },
    });
    await settle();
    const reorder = {
      milliseconds: f.measurements.lastListMilliseconds,
      first:
        document.getElementById("conversations").firstElementChild.textContent,
      // Script-driven slides only; entrance animations are CSS.
      animations: document
        .getElementById("conversations")
        .getAnimations({ subtree: true })
        .filter((animation) => animation.constructor === Animation).length,
    };
    // A window on a hidden workspace is never given a frame.
    const requestFrame = window.requestAnimationFrame;
    window.requestAnimationFrame = () => 1;
    f.applyEvent({
      id: 3002001,
      type: "conversation",
      entity_id: "perf-1",
      data: {
        id: "perf-1",
        name: "Renamed without a frame",
        updated: new Date().toISOString(),
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 500));
    window.requestAnimationFrame = requestFrame;
    const frameless = document
      .getElementById("conversations")
      .textContent.includes("Renamed without a frame");
    return { initialMilliseconds, searches: samples, reorder, frameless };
  });
  assert(
    list.reorder.first.includes("Synthetic person 0") &&
      list.reorder.animations > 0 &&
      list.reorder.animations < 100,
    "A reorder must slide only the rows on screen",
  );
  assert(list.frameless, "The list must keep up while no frames are drawn");
  assert(
    list.searches[0].matches === 111 &&
      list.searches[1].matches === 1111 &&
      list.searches[2].matches === 2004 &&
      list.searches[2].mounted < 100,
    "Filtering and restoring the conversation list must preserve matches while virtualizing DOM nodes",
  );
  if (verify) {
    await page.evaluate(() =>
      window.performanceFixture.select("synthetic-long"),
    );
    await page.evaluate(() => window.performanceFixture.loadAll());
    await page.waitForFunction(
      () => window.performanceFixture.message()?.text === "Message 1500",
    );
    await page.waitForFunction(
      () =>
        Number(document.getElementById("conversations").dataset.count) === 4,
    );
  }
  return { historyMilliseconds, ...result, switchRequests: requests, list };
}
