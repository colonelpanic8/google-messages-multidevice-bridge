import assert from "node:assert/strict";
import test from "node:test";

import { BOTGUARD_PAGE_URL, createBotGuardMinter } from "./botguard.mjs";
import { botGuardResult, handoffCredentials } from "./core.mjs";

const TEST_TICKET = "A".repeat(43);

function fakeChrome({ url = BOTGUARD_PAGE_URL, result, hang = false } = {}) {
  const calls = [];
  const listeners = new Set();
  let status = "loading";
  const api = {
    calls,
    tabs: {
      create: async (details) => {
        calls.push(["create", details]);
        setTimeout(() => {
          status = "complete";
          for (const listener of listeners) {
            listener(7, { status: "complete" });
          }
        }, 1);
        return { id: 7 };
      },
      get: async (id) => ({ id, status, url }),
      remove: async (id) => {
        calls.push(["remove", id]);
      },
      onUpdated: {
        addListener: (listener) => listeners.add(listener),
        removeListener: (listener) => listeners.delete(listener),
      },
    },
    scripting: {
      executeScript: async (injection) => {
        calls.push(["execute", injection]);
        if (hang) return new Promise(() => {});
        return [{ result }];
      },
    },
  };
  return api;
}

test("minter runs libgm's script in the page world and closes its tab", async () => {
  const api = fakeChrome({ result: { botguard_token: '{"token":"t"}' } });
  const token = await createBotGuardMinter(api)();
  assert.equal(token, '{"token":"t"}');
  assert.deepEqual(api.calls[0], [
    "create",
    { url: BOTGUARD_PAGE_URL, active: false },
  ]);
  assert.deepEqual(api.calls[1], [
    "execute",
    { target: { tabId: 7 }, world: "MAIN", files: ["botguard.js"] },
  ]);
  assert.deepEqual(api.calls.at(-1), ["remove", 7]);
});

test("minter refuses to inject outside messages.google.com", async () => {
  const api = fakeChrome({ url: "https://accounts.google.com/signin" });
  await assert.rejects(createBotGuardMinter(api)(), {
    code: "botguard-not-signed-in",
  });
  assert.equal(
    api.calls.some(([name]) => name === "execute"),
    false,
  );
  assert.deepEqual(api.calls.at(-1), ["remove", 7]);
});

test("minter times out and still closes its tab", async () => {
  const api = fakeChrome({ hang: true });
  await assert.rejects(createBotGuardMinter(api, { totalTimeoutMs: 20 })(), {
    code: "botguard-timeout",
  });
  assert.deepEqual(api.calls.at(-1), ["remove", 7]);
});

test("browser check failures become a reportable error, not a blocked handoff", async () => {
  assert.equal(await botGuardResult(undefined), undefined);
  assert.equal(await botGuardResult(async () => "{}"), "{}");
  assert.deepEqual(JSON.parse(await botGuardResult(async () => undefined)), {
    error: "the browser check returned no token",
  });
  assert.deepEqual(
    JSON.parse(await botGuardResult(async () => "x".repeat(16 * 1024 + 1))),
    { error: "the browser check returned no token" },
  );
  assert.deepEqual(
    JSON.parse(
      await botGuardResult(async () => {
        throw new Error("secret detail");
      }),
    ),
    { error: "the browser check failed" },
  );
});

test("handoff mints after permission and before reading cookies", async () => {
  const order = [];
  let posted;
  await handoffCredentials({
    bridgeURL: "https://bridge.example/",
    ticket: TEST_TICKET,
    requestPermissions: async () => {
      order.push("permissions");
      return true;
    },
    removePermissions: async () => {},
    mintBotGuard: async () => {
      order.push("mint");
      return '{"token":"t","salt":"S"}';
    },
    getCookie: async () => {
      order.push("cookie");
      return { value: "present" };
    },
    fetchImpl: async (_url, options) => {
      posted = JSON.parse(options.body);
      return { status: 202 };
    },
  });
  assert.deepEqual(order.slice(0, 3), ["permissions", "mint", "cookie"]);
  assert.equal(posted.botguard_token, '{"token":"t","salt":"S"}');
});

test("handoff never mints when permission is denied", async () => {
  let minted = false;
  await assert.rejects(
    handoffCredentials({
      bridgeURL: "https://bridge.example/",
      ticket: TEST_TICKET,
      requestPermissions: async () => false,
      removePermissions: async () => {},
      mintBotGuard: async () => {
        minted = true;
        return "{}";
      },
      getCookie: async () => ({ value: "present" }),
      fetchImpl: async () => ({ status: 202 }),
    }),
    { code: "permission-denied" },
  );
  assert.equal(minted, false);
});
