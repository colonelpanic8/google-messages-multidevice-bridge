// Run from the repository root against the synthetic browser fixture.
export default async function checkVideo(page) {
  const assert = (condition, message) => {
    if (!condition) throw new Error(message);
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
      body: `${await response.text()}
window.videoFixture = {
  update(change) {
    const entry = threads.get(selected);
    entry.messages.set("m3b", { ...entry.messages.get("m3b"), ...change });
    entry.layout = undefined;
    renderThread();
  },
};`,
    });
  });
  const open = async () => {
    await page.reload();
    const token = page.getByRole("textbox", { name: "Bridge API token" });
    await token.fill("synthetic-browser-test-token-only");
    await token.press("Enter");
    await page.getByRole("button", { name: /Weekend plans/ }).press("Enter");
  };
  await open();
  await page.waitForFunction(
    () => document.querySelector("video.preview")?.videoWidth === 640,
  );
  const video = page.locator("video.preview");
  for (const width of [1280, 761, 375, 320]) {
    await page.setViewportSize({ width, height: 800 });
    const fits = await video.evaluate((node) => {
      const bubble = node.closest(".bubble");
      const download = bubble.querySelector("button").getBoundingClientRect();
      const reaction = node
        .closest(".bubble-line")
        .querySelector(".react")
        .getBoundingClientRect();
      const box = node.getBoundingClientRect();
      return (
        box.width >= 220 &&
        box.width <= 360 &&
        Math.abs(box.height - (box.width * 9) / 16) < 1 &&
        Math.abs(bubble.getBoundingClientRect().width - box.width) < 1 &&
        reaction.left >= box.right &&
        (box.width >= 360 || box.right - download.right >= 54)
      );
    });
    assert(fits, `Video and controls should fit without overlap at ${width}px`);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await video.hover();
  assert(
    !(await page.locator(".bubble:has(video.preview)").getAttribute("title")),
    "A timestamp tooltip must not cover the video controls",
  );
  await video.evaluate(async (node) => {
    node.muted = true;
    await node.play();
  });
  await page.waitForFunction(
    () => document.querySelector("video.preview").currentTime > 0.3,
  );
  await page.evaluate(() =>
    window.videoFixture.update({
      reactions: [{ emoji: "👍", participants: ["me"] }],
    }),
  );
  await page.locator(".row:has(video.preview) .reaction").waitFor();
  const at = await video.evaluate((node) => node.currentTime);
  assert(at > 0.3, "A reaction must not restart a playing video");
  await page.waitForFunction(
    (time) => {
      const node = document.querySelector("video.preview");
      return !node.paused && node.currentTime > time;
    },
    at,
    { timeout: 5000 },
  );
  const keptSpace = await video.evaluate(async (node) => {
    const bubble = node.closest(".bubble");
    const before = bubble.getBoundingClientRect();
    await node.requestFullscreen();
    try {
      const during = bubble.getBoundingClientRect();
      return (
        Math.abs(during.width - before.width) < 1 &&
        Math.abs(during.height - before.height) < 1
      );
    } finally {
      await document.exitFullscreen();
    }
  });
  assert(keptSpace, "Fullscreen must not collapse the video in the thread");
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page
      .locator(".bubble:has(video.preview)")
      .getByRole("button", { name: "Download" })
      .click(),
  ]);
  assert(
    download.suggestedFilename() === "park.mp4",
    "Download should keep the video's name",
  );

  await page.route("**/v1/attachments/dddd*", (route) =>
    route.fulfill({ path: "internal/api/testdata/portrait.mp4" }),
  );
  await open();
  await page.waitForFunction(
    () => document.querySelector("video.preview")?.videoWidth === 270,
  );
  for (const width of [1280, 320]) {
    await page.setViewportSize({ width, height: 800 });
    const box = await video.evaluate((node) => ({
      width: node.offsetWidth,
      height: node.offsetHeight,
      bubble: node.closest(".bubble").offsetWidth,
    }));
    assert(
      box.width >= 224 &&
        box.bubble === box.width &&
        Math.abs(box.height - (box.width * 16) / 9) <= 1,
      `A portrait video should keep its shape at ${width}px, got ${box.width}x${box.height}`,
    );
  }
  await page.setViewportSize({ width: 1280, height: 800 });

  await page.unroute("**/v1/attachments/dddd*");
  await page.route("**/v1/attachments/dddd*", (route) =>
    route.fulfill({ body: "not a video" }),
  );
  await open();
  await page.locator(".attachment", { hasText: "park.mp4" }).waitFor();
  assert(
    (await video.count()) === 0,
    "A video the browser cannot play should fall back to a file",
  );
  return "ok";
}
