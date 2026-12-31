# WebNano

**Alby for Nano** — a lightweight, open-source Manifest V3 Chrome & Firefox browser extension that holds "pocket change" XNO and injects a minimal **`window.nano`** provider for 1-click desktop micro-payments.

Pairs directly with **[Nano402](https://github.com/TruckerMatt/nano402)** (HTTP 402 / x402 v2 micro-paywalls).

**Live Web / Mobile Wallet (PWA):** https://webnano-wallet.betatestermatt.workers.dev (full 30-decimal `raw` precision, client-side WebGPU/WebGL/WASM PoW, camera QR scanner, auto-receive, and 1-tap x402 payment requests)

**Live Demo:** https://nano402-edge.betatestermatt.workers.dev · **Prebuilt Downloads:** [WebNano v0.1.1 (Android APK, Chrome & Firefox ZIPs)](https://github.com/TruckerMatt/webnano/releases/tag/v0.1.1)

> **Android users of v0.1.1: back up your recovery phrase before you switch.** The v0.1.1 APK was signed with a debug key, so Android cannot update it to a release-signed version. You have to uninstall it first, and that deletes the wallet on the phone. In the app, open **Settings → Reveal Secret Backup**, write the phrase down, uninstall, install the new APK, and import the phrase.

---

## Security Model

- **Password-encrypted vault**: BIP39 mnemonic / seed encrypted at rest in `chrome.storage.local` using **PBKDF2-SHA256 (600,000 iterations) + AES-256-GCM**.
- **Verified-state signing**: The balance and representative that go into a signed block come only from the account's own frontier block, whose hash and signature WebNano checks itself. For a receive, the sender's block and the block before it are checked the same way, and the amount is computed from them. If anything is missing or does not match, nothing is signed (`RPC_INTEGRITY_ERROR`). This holds for the extension, the web wallet, the Android app and custom RPC nodes.
- **Unknown payments are not repeated blindly**: Once a payment is signed and handed to a node, only the block in your own chain proves what became of it. A node can publish it and answer that it was rejected, lost or replaced. WebNano therefore keeps the hash of every such payment, shows it as unconfirmed or rejected, and leaves its amount in the site's budget. Before it signs the next payment, it looks for these hashes in your own verified chain. The same amount to the same recipient is not sent again until you were told about the earlier payment and confirmed. If a site asks for it, that always takes a popup, also with auto-approval, and whether the earlier payment was made by hand, for another site, or dismissed. The question ends once a confirmed block of yours has taken the place of the earlier payment, because then only one of the two can go through. That is checked again in the chain before each payment. One approval never makes more than one payment, and WebNano never publishes an earlier payment again on its own. You can dismiss such a payment under "Payments To Check"; that only stops the warning. While 100 of them are open, WebNano signs nothing more.
- **One block is one payment**: The same amount to the same recipient, at the same place in your chain, is the same block. WebNano never reports one block as two payments. If a new payment is the same block as an earlier unconfirmed one, that block becomes the new payment, and the earlier one is off the record. If the block is already known to be paid, for example because a node is behind, nothing is sent (`TRY_AGAIN`).
- **Ephemeral session unlock**: The unlocked key lives only in `chrome.storage.session` and is cleared when the browser closes or the wallet auto-locks. The auto-lock time (default 15 minutes) counts from the unlock or the last payment you approved. Payments that a site makes within its budget do not extend it, and it also applies after the computer or phone was asleep.
- **Password change and reset**: Both are in Settings. A forgotten password cannot be recovered: delete the wallet (type `DELETE` to confirm) and import the recovery phrase again.
- **Authoritative origin enforcement**: Content script never forwards page-supplied origins; the background worker derives origins exclusively from `sender.origin` / `sender.tab.url`.
- **Per-origin auto-approve budgets**: Separate **per-transaction XNO cap** and **rolling 24-hour daily budget** per site (`0` = always prompt). Not available to plain `http://` sites, because anyone on the network could pose as them; only `localhost` and other loopback addresses are exempt.
- **Client-side signing**: Uses `nanocurrency-web` (`>=2.0.0`, patched for CVE-2026-71851) to sign `send` / `open` / `receive` state blocks locally. Private keys never leave the extension.
- **Serialized per-account queue**: Prevents frontier forks if a site fires concurrent `window.nano.send()` calls.
- **Pocket-change warning**: Displays a warning banner if confirmed balance exceeds 10 XNO.

### Known limits

- **Your RPC node can still mislead you.** It cannot change the amount or recipient of a payment, or make WebNano sign one that you or a site's budget did not allow. But it can hide payments, show a wrong balance or history, claim that an account does not exist, and report a payment as failed that it publishes, at once or later. If you then confirm paying again, you pay twice: look up the block hash with another node or explorer first. It also sees your address and IP address.
- **Accounts whose latest block is a legacy (pre-2018) block** cannot be verified and are refused, and so are incoming payments whose sender's previous block is of that kind.
- **The representative setting** applies to new accounts only. An opened account keeps its representative, because the one stated by a node is not trusted.
- **Web wallet storage**: the encrypted wallet is in the browser's `localStorage`. WebNano asks the browser to keep it permanently, but the browser may refuse and delete it later. The recovery phrase is the only backup.
- **Android WebView**: on old WebView versions that do not support document-start scripts, the content security policy blocks Capacitor's own bridge script. Update Android System WebView if the app does not react to `nano:` links.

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

`send()` can fail with these codes, among others:

| `code` | Meaning |
| --- | --- |
| `USER_REJECTED` | The user declined. Nothing was signed for this request, and no earlier payment like it from your site is open. |
| `BROADCAST_FAILED` | Every node that was asked rejected the block. **It can still go through** if a node kept it. Look up `hash` before you ask again. |
| `BROADCAST_AMBIGUOUS` | **The payment may have been made**, even if the user then declined or closed the popup. Do not ask for it again; look up `hash` first. The hash is not a receipt: the block can still become the payment of a later identical request. |
| `ALREADY_PAID` | `hash` was paid: either this request after it had been reported as failed, or an earlier payment from your site of the same amount to the same recipient. No second payment was made. |
| `UNSETTLED_PAYMENT` | An earlier payment of that kind (`hash`) may still go through, and the user has not agreed to pay again. Nothing was sent now. |
| `TRY_AGAIN` | Nothing was sent now: the node is behind, or the user has to look at an earlier payment first. Safe to repeat. |
| `TOO_MANY_UNSETTLED` | Nothing was sent. The user has to look at earlier unconfirmed payments first. |
| `TIMEOUT`, `EXTENSION_ERROR` | No answer from the wallet within 5 minutes, or the connection to it broke. The payment may have been made, or may still be approved. If a block was already signed, you get `BROADCAST_AMBIGUOUS` or `ALREADY_PAID` with its `hash` instead. |
| `RPC_INTEGRITY_ERROR` | The node's data could not be verified. Nothing was signed. |

**Accept each hash once.** Fulfil an order only for a hash that you have not used for another order, and check the block itself (recipient, amount, confirmed). Two identical orders can be told about the same block, one as unconfirmed and one as paid; it is one payment.

### Integration With Nano402

Nano402's browser widget automatically detects `window.nano` and renders a prominent **Pay with WebNano (1-Click)** button above the QR code. You can also opt into zero-click payments when the user has auto-approve enabled:

```js
const fetchPaid = window.Nano402Widget.createNano402BrowserFetch({
  autoPayWithWebNano: true, // falls back to modal if user/limit rejects
});
const res = await fetchPaid("/api/paid");
```

---

## Hosting the Web Wallet

`worker.ts` serves the web wallet and forwards `/rpc` to the nodes in `NANO_RPC_URL`. It passes on only the wallet's own actions and fields, requires a same-origin `Origin` header, and limits requests per IP address. A program that is not a browser can forge that header, and the counter exists separately in each Cloudflare instance, so treat both as a brake and not as protection. If your node costs money, add a [rate limiting rule](https://developers.cloudflare.com/waf/rate-limiting-rules/) for `/rpc` in the Cloudflare dashboard (this needs a custom domain).

## Android Releases

The **Build Android APK** workflow builds only release APKs, signed with your key. It fails if one of these repository secrets is missing; it never falls back to a debug build:

| Secret | Content |
| --- | --- |
| `ANDROID_KEYSTORE_BASE64` | The keystore file, base64-encoded |
| `ANDROID_KEYSTORE_PASSWORD` | Password of the keystore |
| `ANDROID_KEY_ALIAS` | Name of the key, `webnano` below |
| `ANDROID_KEY_PASSWORD` | Password of the key (same as the keystore's with the command below) |

Create the key once, on your own computer and outside this repository (needs a JDK, the GitHub CLI and Bash; Git Bash on Windows works):

```bash
keytool -genkeypair -v -storetype PKCS12 -keystore webnano-release.keystore \
  -alias webnano -keyalg RSA -keysize 4096 -validity 10000

base64 < webnano-release.keystore | tr -d '\n' | gh secret set ANDROID_KEYSTORE_BASE64 --repo TruckerMatt/webnano
gh secret set ANDROID_KEYSTORE_PASSWORD --repo TruckerMatt/webnano   # asks for the value
gh secret set ANDROID_KEY_ALIAS --repo TruckerMatt/webnano --body webnano
gh secret set ANDROID_KEY_PASSWORD --repo TruckerMatt/webnano        # the same password again
```

**Keep a backup of the keystore and its password.** Without them you can never update the installed app again.

To release:

1. Raise the version in `package.json`, `scripts/build.mjs` and `src/core/protocol.ts`. The Android `versionCode` is derived from it.
2. Create a GitHub release with the tag `v<version>`. This starts the workflow, which attaches the APK. It can also be started by hand with an existing tag.

An APK that is already attached to a release is never replaced.

## Development

```bash
npm run typecheck   # strict TypeScript check
npm test            # Vitest suite (vault, permissions, wallet queue, RPC, controller)
npm run build       # builds dist/chrome, dist/firefox and dist/pwa
```

## License

MIT
