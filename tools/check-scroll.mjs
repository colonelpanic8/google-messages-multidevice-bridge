// Run against the synthetic browser fixture; see README.md.
export default async function checkScroll(page) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page
    .getByRole("textbox", { name: "Bridge API token" })
    .fill("synthetic-browser-test-token-only");
  await page.getByRole("button", { name: "Unlock", exact: true }).click();
  await page.getByRole("button", { name: /L Long history/ }).click();
  await page.getByRole("button", { name: "Conversation options" }).click();
  await page
    .getByRole("menuitem", { name: "Go to start of conversation" })
    .click();
  await page.waitForFunction(
    () => document.getElementById("rows").dataset.count === "3000",
  );

  await page.evaluate(async () => {
    const messages = document.getElementById("messages");
    const rows = document.getElementById("rows");
    const settle = () =>
      new Promise((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(resolve)),
      );
    const bottomGap = () =>
      messages.scrollHeight - messages.scrollTop - messages.clientHeight;

    messages.scrollTop = messages.scrollHeight;
    await settle();
    if (
      !rows.lastElementChild.textContent.includes("Message 1500") ||
      bottomGap() > 1
    )
      throw new Error("Scrolling to the bottom must reveal the latest message");

    // Fullscreen can briefly grow the viewport beyond its final size before
    // the next resize notification. The browser clamps scrollTop immediately.
    const height = messages.clientHeight;
    messages.style.flex = "none";
    messages.style.height = `${height + 87}px`;
    const clamped = messages.scrollTop;
    messages.style.height = `${height + 47}px`;
    await settle();
    if (messages.scrollTop <= clamped || bottomGap() > 1)
      throw new Error("A rapid resize must keep the latest message in view");
    messages.style.flex = "";
    messages.style.height = "";
    await settle();

    messages.scrollTop -= messages.clientHeight;
    await settle();
    const top = messages.getBoundingClientRect().top;
    const anchor = [...rows.querySelectorAll(".row")].find(
      (row) => row.getBoundingClientRect().top >= top,
    );
    const beforeResize = anchor.getBoundingClientRect().top;
    messages.style.width = `${messages.clientWidth - 40}px`;
    await settle();
    messages.style.width = "";
    await settle();
    if (Math.abs(anchor.getBoundingClientRect().top - beforeResize) > 1)
      throw new Error(
        "Resizing rows that still fit must keep the reading position",
      );
    messages.scrollTop = messages.scrollHeight;
    await settle();

    // Simulate a preview expanding after its message has already rendered.
    const newest = rows.lastElementChild;
    const oldHeight = messages.scrollHeight;
    newest.style.paddingTop = `${messages.clientHeight * 2}px`;
    await settle();
    if (messages.scrollHeight <= oldHeight || bottomGap() > 1)
      throw new Error("The bottom must follow late row growth");

    messages.scrollTop -= messages.clientHeight;
    await settle();
    const readingPosition = messages.scrollTop;
    newest.style.paddingTop = `${messages.clientHeight * 3}px`;
    await settle();
    if (Math.abs(messages.scrollTop - readingPosition) > 1)
      throw new Error("Late row growth must respect scrolling back");
  });
}
