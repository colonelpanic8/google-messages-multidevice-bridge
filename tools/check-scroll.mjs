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
    const newest = rows.lastElementChild;
    if (!newest.textContent.includes("Message 1500") || bottomGap() > 1)
      throw new Error("Scrolling to the bottom must reveal the latest message");

    // Simulate a preview expanding after its message has already rendered.
    newest.style.paddingTop = `${messages.clientHeight * 2}px`;
    await settle();
    if (bottomGap() > 1)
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
