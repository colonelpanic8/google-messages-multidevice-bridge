# Google Messages Bridge Pairing Helper

This is an unpacked Chromium Manifest V3 extension. It has no build step and does not store Google cookies, pairing tickets, API bearer tokens, or telemetry. Optional background recovery stores the bridge origin and a pairing-only token in extension storage.

## Google's browser check

Since December 2026 Google asks some accounts for a BotGuard attestation before Google account pairing can start. Messages for Web answers it in the browser, so the helper does the same: after you grant access, it opens `https://messages.google.com/web/config` in a background tab, runs `botguard.js` (libgm's `BotGuardExtractJS`, copied unchanged) in that page, closes the tab, and sends the resulting token with the cookies. This needs the `scripting` permission. The bridge uses the token only if Google asks for it. If the check fails, the cookies are still sent and the bridge reports why pairing could not continue.

## Install from source

1. Extract the pairing-helper source ZIP supplied by the bridge.
2. Open `chrome://extensions` in Chrome or Chromium.
3. Enable **Developer mode**.
4. Click **Load unpacked** and select the extracted directory containing `manifest.json`.
5. Pin **Google Messages Bridge Pairing Helper** and click its toolbar action.

Leave **Enable background recovery** checked during a successful handoff to let any bridge client initiate future reconnections. Chrome can run the pairing helper's service worker without keeping the setup tab open.

The runtime ZIP should copy these files unchanged: `manifest.json`, `service-worker.js`, `setup.html`, `setup.css`, `setup.mjs`, `core.mjs`, `botguard.mjs`, and `botguard.js`. `README.md` may also be included. No compilation, dependency installation, or generated artifact is needed.

## Test

From the repository root:

```sh
node --test internal/api/pairinghelper/*.test.mjs
node --check internal/api/pairinghelper/service-worker.js
node --check internal/api/pairinghelper/setup.mjs
node --check internal/api/pairinghelper/core.mjs
node --check internal/api/pairinghelper/botguard.mjs
```
