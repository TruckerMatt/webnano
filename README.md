# WebNano

**Alby for Nano** — a lightweight, open-source Manifest V3 Chrome & Firefox browser extension that holds "pocket change" XNO and injects a minimal **`window.nano`** provider for 1-click desktop micro-payments.

Pairs directly with **[Nano402](https://github.com/TruckerMatt/nano402)** (HTTP 402 / x402 v2 micro-paywalls).

**Live Web / Mobile Wallet (PWA):** https://webnano-wallet.betatestermatt.workers.dev (full 30-decimal `raw` precision, client-side WebGPU/WebGL/WASM PoW, camera QR scanner, auto-receive, and 1-tap x402 payment requests)

**Live Demo:** https://nano402-edge.betatestermatt.workers.dev · **Prebuilt Downloads:** [WebNano v0.1.1 (Android APK, Chrome & Firefox ZIPs)](https://github.com/TruckerMatt/webnano/releases/tag/v0.1.1)

> **Android Upgrade Notice:** Earlier `v0.1.1` Android APKs were debug-signed. Future releases use a permanent release keystore (`ANDROID_KEYSTORE_*` CI secrets)—back up your recovery phrase before uninstalling the debug APK to switch to a release-signed build.

---

## Security Model

- **Password-encrypted vault**: BIP39 mnemonic / seed encrypted at rest in `chrome.storage.local` using **PBKDF2-SHA256 (600,000 iterations) + AES-256-GCM**.
- **Verified-state signing**: Before signing any `send`, `open`, or `receive` block, WebNano fetches the frontier (and for receives, the sender's send + previous blocks) via `block_info`, recomputes the canonical 176-byte BLAKE2b state-block hashes, and verifies Ed25519-BLAKE2b-512 signatures locally—preventing a dishonest RPC from stealing balances via falsified `account_info` or `receivable` amounts.
- **Ephemeral session unlock**: Unlocked secret lives only in `chrome.storage.session` and clears automatically on browser close or configurable `chrome.alarms` auto-lock (default 15 minutes).
- **Authoritative origin enforcement**: Content script never forwards page-supplied origins; the background worker derives origins exclusively from `sender.origin` / `sender.tab.url`.
- **Per-origin auto-approve budgets**: Separate **per-transaction XNO cap** and **rolling 24-hour daily budget** per site (`0` = always prompt).
- **Client-side signing**: Uses `nanocurrency-web` (`>=2.0.0`, patched for CVE-2026-71851) to sign `send` / `open` / `receive` state blocks locally. Private keys never leave the extension.
- **Serialized per-account queue**: Prevents frontier forks if a site fires concurrent `window.nano.send()` calls.
- **Pocket-change warning**: Displays a warning banner if confirmed balance exceeds 10 XNO.

---

## Install Locally (Chrome & Firefox)

```bash
npm install
npm run build
```

- **Chrome / Brave / Edge**:
  1. Open `chrome://extensions`
  2. Enable **Developer mode**
  3. Click **Load unpacked** and select `dist/chrome/`
- **Firefox (128+)**:
  1. Open `about:debugging#/runtime/this-firefox`
  2. Click **Load Temporary Add-on…** and select `dist/firefox/manifest.json`

---

## `window.nano` Provider API

WebNano injects a frozen `window.nano` object into every `http(s)` page and dispatches a `nano#initialized` event.

```ts
// Check presence
if (window.nano?.isWebNano) {
  // 1. Optional: request permission to view receiving address
  const { address } = await window.nano.enable();

  // 2. Check if already connected
  const { enabled } = await window.nano.isEnabled();

  // 3. Get connected address (requires enable())
  const account = await window.nano.getAccount();

  // 4. Send a micro-payment (1-click popup or auto-approved within site budget)
  const { hash, block, amountRaw, to, from } = await window.nano.send({
    to: "nano_1...",
    amountXno: "0.0001", // or exact amountRaw: "100000000000000000000000000"
    memo: "Unlock article", // optional local display note (never sent on-chain)
  });
}
```

### Integration With Nano402

Nano402's browser widget automatically detects `window.nano` and renders a prominent **Pay with WebNano (1-Click)** button above the QR code. You can also opt into zero-click payments when the user has auto-approve enabled:

```js
const fetchPaid = window.Nano402Widget.createNano402BrowserFetch({
  autoPayWithWebNano: true, // falls back to modal if user/limit rejects
});
const res = await fetchPaid("/api/paid");
```

---

## Development

```bash
npm run typecheck   # strict TypeScript check
npm test            # Vitest suite (vault, permissions, wallet queue, RPC, controller)
npm run build       # builds dist/chrome and dist/firefox MV3 packages
```

## License

MIT
