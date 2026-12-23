// Mints the BotGuard token that Google's SignInGaia now asks some accounts
// for. botguard.js is libgm's BotGuardExtractJS, copied unchanged (a Go test
// keeps the copies identical). It must run in the page's own JavaScript world
// on messages.google.com, so the helper opens Messages for Web's config page in
// a background tab, runs the script there, and closes the tab.

import { PairingHelperError } from "./core.mjs";

export const BOTGUARD_PAGE_URL = "https://messages.google.com/web/config";
const BOTGUARD_ORIGIN = "https://messages.google.com";

function waitForLoad(tabs, tabId, timeoutMs) {
  return new Promise((resolve, reject) => {
    let timer;
    const done = (error) => {
      clearTimeout(timer);
      tabs.onUpdated.removeListener(listener);
      if (error) reject(error);
      else resolve();
    };
    const listener = (id, changeInfo) => {
      if (id === tabId && changeInfo.status === "complete") done();
    };
    timer = setTimeout(
      () => done(new PairingHelperError("botguard-page-timeout")),
      timeoutMs,
    );
    tabs.onUpdated.addListener(listener);
    // The page may have finished before the listener was added.
    tabs.get(tabId).then(
      (tab) => {
        if (tab.status === "complete") done();
      },
      () => done(new PairingHelperError("botguard-tab-closed")),
    );
  });
}

export function createBotGuardMinter(
  { tabs, scripting },
  { loadTimeoutMs = 20000, totalTimeoutMs = 45000 } = {},
) {
  return async () => {
    const tab = await tabs.create({ url: BOTGUARD_PAGE_URL, active: false });
    let timer;
    try {
      const mint = (async () => {
        await waitForLoad(tabs, tab.id, loadTimeoutMs);
        // Without the messages.google.com permission or after a redirect to
        // sign-in, the URL is hidden or elsewhere.
        const loaded = await tabs.get(tab.id);
        if (
          typeof loaded.url !== "string" ||
          new URL(loaded.url).origin !== BOTGUARD_ORIGIN
        ) {
          throw new PairingHelperError("botguard-not-signed-in");
        }
        const [injection] = await scripting.executeScript({
          target: { tabId: tab.id },
          world: "MAIN",
          files: ["botguard.js"],
        });
        return injection?.result?.botguard_token;
      })();
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(
          () => reject(new PairingHelperError("botguard-timeout")),
          totalTimeoutMs,
        );
      });
      return await Promise.race([mint, timeout]);
    } finally {
      clearTimeout(timer);
      try {
        await tabs.remove(tab.id);
      } catch {}
    }
  };
}
