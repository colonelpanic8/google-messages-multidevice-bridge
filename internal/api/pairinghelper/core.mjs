export const GOOGLE_SIGN_IN_URL =
  "https://accounts.google.com/AccountChooser?continue=https://messages.google.com/web/config";

export const COOKIE_SPECS = Object.freeze([
  Object.freeze({ name: "SID", url: "https://google.com/", required: true }),
  Object.freeze({ name: "HSID", url: "https://google.com/", required: true }),
  Object.freeze({
    name: "OSID",
    url: "https://messages.google.com/",
    required: true,
  }),
  Object.freeze({ name: "SSID", url: "https://google.com/", required: true }),
  Object.freeze({ name: "APISID", url: "https://google.com/", required: true }),
  Object.freeze({
    name: "SAPISID",
    url: "https://google.com/",
    required: true,
  }),
  Object.freeze({
    name: "__Secure-1PSIDTS",
    url: "https://google.com/",
    required: false,
  }),
]);

// The bridge rejects larger BotGuard results; real ones are under 2 KiB.
export const MAX_BOTGUARD_TOKEN = 16 * 1024;

// botGuardResult runs the optional browser check and always yields a string for
// the bridge: the token JSON, or an error JSON it can report. A failed check
// never blocks the handoff, because Google asks for one only on some accounts.
export async function botGuardResult(mintBotGuard) {
  if (typeof mintBotGuard !== "function") return undefined;
  try {
    const token = await mintBotGuard();
    if (
      typeof token === "string" &&
      token !== "" &&
      token.length <= MAX_BOTGUARD_TOKEN
    ) {
      return token;
    }
    return JSON.stringify({ error: "the browser check returned no token" });
  } catch (error) {
    const reason =
      error instanceof PairingHelperError
        ? error.code
        : "the browser check failed";
    return JSON.stringify({ error: reason });
  }
}

export class PairingHelperError extends Error {
  constructor(code) {
    super(code);
    this.name = "PairingHelperError";
    this.code = code;
  }
}

function parseIPv4(hostname) {
  const parts = hostname.split(".");
  if (parts.length !== 4 || parts.some((part) => !/^\d{1,3}$/.test(part))) {
    return null;
  }
  const octets = parts.map(Number);
  return octets.every((octet) => octet >= 0 && octet <= 255) ? octets : null;
}

function isAllowedHTTPHost(hostname) {
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || lower === "[::1]" || lower === "::1") {
    return true;
  }
  const octets = parseIPv4(lower);
  if (!octets) {
    return false;
  }
  return (
    octets[0] === 127 ||
    (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127)
  );
}

export function validateBridgeURL(rawURL) {
  let url;
  try {
    url = new URL(rawURL.trim());
  } catch {
    throw new PairingHelperError("invalid-bridge-url");
  }
  if (
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    url.href !== `${url.origin}/`
  ) {
    throw new PairingHelperError("invalid-bridge-url");
  }
  if (url.protocol === "http:" && !isAllowedHTTPHost(url.hostname)) {
    throw new PairingHelperError("insecure-bridge-url");
  }
  return url.origin;
}

export function requestedOrigins(bridgeOrigin) {
  const bridge = new URL(bridgeOrigin);
  return [
    ...new Set([
      "https://google.com/*",
      "https://messages.google.com/*",
      `${bridge.protocol}//${bridge.host}/*`,
    ]),
  ];
}

export async function collectAllowedCookies(getCookie) {
  const cookies = {};
  for (const spec of COOKIE_SPECS) {
    const cookie = await getCookie({ name: spec.name, url: spec.url });
    if (cookie && typeof cookie.value === "string" && cookie.value !== "") {
      cookies[spec.name] = cookie.value;
    } else if (spec.required) {
      throw new PairingHelperError("missing-google-cookies");
    }
  }
  return cookies;
}

export async function handoffCredentials({
  bridgeURL,
  ticket,
  requestPermissions,
  removePermissions,
  getCookie,
  fetchImpl,
  enrollAgent = false,
  retainPermissions = false,
  mintBotGuard,
}) {
  const origin = validateBridgeURL(bridgeURL);
  if (typeof ticket !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) {
    throw new PairingHelperError("invalid-ticket");
  }
  const origins = requestedOrigins(origin);
  let granted = false;
  let cookies;
  let botguard;
  let body;
  try {
    granted = await requestPermissions({ origins });
    if (!granted) {
      throw new PairingHelperError("permission-denied");
    }
    // Mint before reading cookies: loading Messages for Web can rotate them.
    botguard = await botGuardResult(mintBotGuard);
    cookies = await collectAllowedCookies(getCookie);
    const payload = { ticket, cookies };
    if (botguard !== undefined) payload.botguard_token = botguard;
    if (enrollAgent) payload.enroll_agent = true;
    body = JSON.stringify(payload);
    const response = await fetchImpl(`${origin}/v1/pairing/credentials`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
      referrerPolicy: "no-referrer",
    });
    if (response.status !== 202) {
      throw new PairingHelperError("handoff-rejected");
    }
    let agentToken;
    if (enrollAgent) {
      const enrollment = await response.json();
      agentToken = enrollment.agent_token;
      if (
        typeof agentToken !== "string" ||
        !/^[A-Za-z0-9_-]{43}$/.test(agentToken)
      ) {
        throw new PairingHelperError("handoff-rejected");
      }
    }
    return { origin, ...(agentToken ? { agentToken } : {}) };
  } finally {
    cookies = undefined;
    botguard = undefined;
    body = undefined;
    ticket = "";
    if (granted && !retainPermissions) {
      try {
        await removePermissions({ origins });
      } catch {}
    }
  }
}

export async function pollPairingAgent({
  bridgeURL,
  agentToken,
  hasPermissions,
  removePermissions,
  getCookie,
  fetchImpl,
  mintBotGuard,
}) {
  const origin = validateBridgeURL(bridgeURL);
  if (
    typeof agentToken !== "string" ||
    !/^[A-Za-z0-9_-]{43}$/.test(agentToken)
  ) {
    throw new PairingHelperError("invalid-agent-token");
  }
  const origins = requestedOrigins(origin);
  if (!(await hasPermissions({ origins }))) {
    throw new PairingHelperError("permission-denied");
  }
  const pending = await fetchImpl(`${origin}/v1/pairing/agent/pending`, {
    method: "GET",
    headers: { Authorization: `Pairing-Agent ${agentToken}` },
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
    referrerPolicy: "no-referrer",
  });
  if (pending.status === 204) return false;
  if (pending.status !== 200) throw new PairingHelperError("agent-rejected");
  const payload = await pending.json();
  await handoffCredentials({
    bridgeURL: origin,
    ticket: payload.ticket,
    requestPermissions: async () => true,
    removePermissions,
    getCookie,
    fetchImpl,
    retainPermissions: true,
    mintBotGuard,
  });
  return true;
}
