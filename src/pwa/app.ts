import { App as CapApp } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import { renderSVG } from "uqr";
import {
  clearWorkCache,
  generateLocalWork,
  getCachedWork,
  precomputeWork,
} from "../core/pow";
import {
  DEFAULT_AUTO_LOCK_MINUTES,
  DEFAULT_PWA_RPC_URL,
  DEFAULT_REPRESENTATIVE,
  DEFAULT_RPC_URL,
  POCKET_CHANGE_WARNING_XNO,
  type BalanceInfo,
} from "../core/protocol";
import {
  HttpNanoWalletRpcClient,
  type AccountHistoryEntry,
} from "../core/rpc";
import {
  formatXnoDisplay,
  isValidNanoAddress,
  normalizeNanoAddress,
  parseSendAmountRaw,
  rawToXno,
  xnoToRaw,
} from "../core/units";
import {
  parseNanoPaymentInput,
  parseWebPayQuery,
  type ParsedNanoPaymentRequest,
} from "../core/uri";
import {
  changeVaultPassword,
  createNewWallet,
  decryptVault,
  deriveAccount,
  importWalletFromMnemonic,
  importWalletFromSeed,
  type DerivedAccount,
  type EncryptedVault,
} from "../core/vault";
import { WebNanoError, type SendResult } from "../core/protocol";
import { describeEarlierSend } from "../core/earlier-sends";
import { WalletService } from "../core/wallet-service";
import { AutoLock } from "./auto-lock";
import { startQrScanner, type QrScannerSession } from "./scanner";
import { PaymentGuard, UnsettledSends, type UnsettledSend } from "./unsettled";
import { loadVault, replaceVault } from "./vault-store";

const SETTINGS_STORAGE_KEY = "webnano_pwa_settings_v1";
const IOS_INSTALL_DISMISSED_KEY = "webnano_ios_install_dismissed";
const POCKET_CHANGE_WARNING_RAW = xnoToRaw(POCKET_CHANGE_WARNING_XNO);
const HEX64_RE = /^[0-9a-fA-F]{64}$/;

const isNativeApp = Capacitor.isNativePlatform();
const isStandaloneDisplay =
  typeof window !== "undefined" &&
  (window.matchMedia?.("(display-mode: standalone)")?.matches === true ||
    (navigator as { standalone?: boolean }).standalone === true);
const isIosSafari =
  typeof navigator !== "undefined" &&
  /iPad|iPhone|iPod/.test(navigator.userAgent) &&
  !/CriOS|FxiOS|EdgiOS/.test(navigator.userAgent);

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

let deferredInstallPrompt: BeforeInstallPromptEvent | null = null;

function isIosInstallHintDismissed(): boolean {
  try {
    return localStorage.getItem(IOS_INSTALL_DISMISSED_KEY) === "1";
  } catch {
    return true;
  }
}

function defaultRpcForPlatform(): string {
  // Capacitor serves from https://localhost where relative /rpc does not exist.
  return isNativeApp ? DEFAULT_RPC_URL : DEFAULT_PWA_RPC_URL;
}

type TabId = "wallet" | "send" | "receive" | "settings";

interface PwaSettings {
  rpcUrl: string;
  autoLockMinutes: number;
  autoReceive: boolean;
  defaultRepresentative: string;
}

const DEFAULT_SETTINGS: PwaSettings = {
  rpcUrl: defaultRpcForPlatform(),
  autoLockMinutes: DEFAULT_AUTO_LOCK_MINUTES,
  autoReceive: true,
  defaultRepresentative: DEFAULT_REPRESENTATIVE,
};

/**
 * Asks the browser not to evict the vault when space runs low. Browsers may refuse, so the recovery
 * phrase stays the only real backup.
 */
function requestPersistentStorage(): void {
  try {
    void navigator.storage
      ?.persist?.()
      .then((granted) => {
        state.storagePersisted = granted;
      })
      .catch(() => undefined);
  } catch {
    // Not supported
  }
}

function loadSettings(): PwaSettings {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw) as Partial<PwaSettings>;
    const rawRpc =
      typeof parsed.rpcUrl === "string" && parsed.rpcUrl.trim()
        ? parsed.rpcUrl.trim()
        : defaultRpcForPlatform();
    const rpcUrl = isNativeApp && rawRpc === "/rpc" ? DEFAULT_RPC_URL : rawRpc;
    return {
      rpcUrl,
      autoLockMinutes:
        typeof parsed.autoLockMinutes === "number" &&
        Number.isFinite(parsed.autoLockMinutes) &&
        parsed.autoLockMinutes >= 1 &&
        parsed.autoLockMinutes <= 1440
          ? Math.floor(parsed.autoLockMinutes)
          : DEFAULT_AUTO_LOCK_MINUTES,
      autoReceive:
        typeof parsed.autoReceive === "boolean" ? parsed.autoReceive : true,
      defaultRepresentative:
        typeof parsed.defaultRepresentative === "string" &&
        isValidNanoAddress(parsed.defaultRepresentative)
          ? normalizeNanoAddress(parsed.defaultRepresentative)
          : DEFAULT_REPRESENTATIVE,
    };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings(settings: PwaSettings): void {
  localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(settings));
}

function isValidPwaRpcSetting(val: string): boolean {
  const parts = val
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (parts.length === 0) return false;
  return parts.every((part) => {
    if (part === "/rpc") return true;
    try {
      const u = new URL(part);
      if (u.protocol === "https:") return true;
      return (
        u.protocol === "http:" &&
        (u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]")
      );
    } catch {
      return false;
    }
  });
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  opts: {
    className?: string;
    text?: string;
    type?: string;
    placeholder?: string;
    value?: string;
    href?: string;
    target?: string;
    rel?: string;
    onClick?: (e: MouseEvent) => void;
  } = {}
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (opts.className) node.className = opts.className;
  if (opts.text !== undefined) node.textContent = opts.text;
  if (opts.type && (node instanceof HTMLButtonElement || node instanceof HTMLInputElement)) {
    node.type = opts.type;
  }
  if (
    opts.placeholder !== undefined &&
    (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement)
  ) {
    node.placeholder = opts.placeholder;
  }
  if (
    opts.value !== undefined &&
    (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement)
  ) {
    node.value = opts.value;
  }
  if (opts.href && node instanceof HTMLAnchorElement) {
    node.href = opts.href;
  }
  if (opts.target && node instanceof HTMLAnchorElement) {
    node.target = opts.target;
  }
  if (opts.rel && node instanceof HTMLAnchorElement) {
    node.rel = opts.rel;
  }
  if (opts.onClick) {
    node.addEventListener("click", (e) => opts.onClick!(e as MouseEvent));
  }
  return node;
}

function renderQrImg(nanoUri: string): HTMLImageElement {
  const svg = renderSVG(nanoUri, {
    ecc: "M",
    border: 2,
    pixelSize: 6,
    whiteColor: "#ffffff",
    blackColor: "#0a0e14",
  });
  const img = document.createElement("img");
  img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  img.alt = "Nano payment QR code";
  return img;
}

function formatTimeAgo(unixSec?: string): string {
  const ts = unixSec && /^\d+$/.test(unixSec) ? Number(unixSec) : 0;
  if (!ts) return "";
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - ts);
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return `${Math.floor(diff / 86400)}d ago`;
}

// ---------------------------------------------------------------------------
// Application State (unlocked keypair lives STRICTLY in JS memory)
// ---------------------------------------------------------------------------

const initialPayQuery = parseWebPayQuery(window.location.search);
const initialPayRequest =
  initialPayQuery && initialPayQuery.amountRaw ? initialPayQuery : null;

const state: {
  vault: EncryptedVault | null;
  unlockedAccount: DerivedAccount | null;
  settings: PwaSettings;
  tab: TabId;
  onboardingMode: "menu" | "create" | "import";
  backupMnemonic: string | null;
  balance: BalanceInfo | null;
  history: AccountHistoryEntry[];
  showExactBalance: boolean;
  powStatus: "idle" | "computing" | "ready";
  loadingBalance: boolean;
  busyReceiving: boolean;
  busySending: boolean;
  feedback: { text: string; isError: boolean } | null;
  sendTo: string;
  sendUnit: "xno" | "raw";
  sendAmount: string;
  sendMemo: string;
  receiveUnit: "xno" | "raw";
  receiveAmount: string;
  payRequest: ParsedNanoPaymentRequest | null;
  payCompleteHash: string | null;
  payError: string | null;
  /** The payment of the open request, while its outcome is unknown. */
  payUnknown: UnsettledSend | null;
  /** Hash of a block signed for the open request, which can still be published. */
  payOffered: string | null;
  storagePersisted: boolean | null;
  revealedSecret: string | null;
  scannerActive: boolean;
  scannerTarget: "send" | "pay";
} = {
  vault: loadVault(localStorage),
  unlockedAccount: null,
  settings: loadSettings(),
  tab: "wallet",
  onboardingMode: "menu",
  backupMnemonic: null,
  balance: null,
  history: [],
  showExactBalance: false,
  powStatus: "idle",
  loadingBalance: false,
  busyReceiving: false,
  busySending: false,
  feedback: null,
  sendTo: initialPayQuery && !initialPayQuery.amountRaw ? initialPayQuery.to : "",
  sendUnit: "xno",
  sendAmount: "",
  sendMemo:
    initialPayQuery && !initialPayQuery.amountRaw ? (initialPayQuery.memo ?? "") : "",
  receiveUnit: "xno",
  receiveAmount: "",
  payRequest: initialPayRequest,
  payCompleteHash: null,
  payError: null,
  payUnknown: null,
  payOffered: null,
  storagePersisted: null,
  revealedSecret: null,
  scannerActive: false,
  scannerTarget: "send",
};

if (initialPayQuery && !initialPayQuery.amountRaw) {
  state.tab = "send";
}

let activeScanner: QrScannerSession | null = null;
let scannerSeq = 0;

// Shared per-account serialization queue across all WalletService instances
// prevents frontier forks if auto-receive and send overlap.
const accountOpQueue = { chain: Promise.resolve() as Promise<unknown> };
const enqueueAccountOp = <T>(fn: () => Promise<T>): Promise<T> => {
  const next = accountOpQueue.chain.then(fn, fn);
  accountOpQueue.chain = next.catch(() => undefined);
  return next;
};

function createRpcClient(): HttpNanoWalletRpcClient {
  return new HttpNanoWalletRpcClient(state.settings.rpcUrl, {
    localWorkGenerate: generateLocalWork,
  });
}

function createWalletService(): WalletService {
  return new WalletService(
    createRpcClient(),
    state.settings.defaultRepresentative,
    enqueueAccountOp
  );
}

function updatePowBadge(): void {
  const pill = document.getElementById("pow-pill");
  if (!pill) return;
  pill.className =
    state.powStatus === "ready"
      ? "pill green"
      : state.powStatus === "computing"
        ? "pill amber"
        : "pill";
  pill.textContent =
    state.powStatus === "ready"
      ? "PoW Ready"
      : state.powStatus === "computing"
        ? "PoW…"
        : "PoW Idle";
}

function setFeedback(text: string, isError = false): void {
  state.feedback = { text, isError };
  render();
}

const autoLock = new AutoLock(() => lockWallet("Wallet auto-locked after inactivity."));

function bumpAutoLock(): void {
  if (state.unlockedAccount) autoLock.bump(state.settings.autoLockMinutes);
}

/** The unlocked account, unless the auto-lock deadline has passed. */
function activeAccount(): DerivedAccount | null {
  autoLock.check();
  return state.unlockedAccount;
}

const unsettledSends = new UnsettledSends(localStorage);
const guard = new PaymentGuard(unsettledSends, createWalletService, (question) =>
  window.confirm(question)
);

const linkKeys = new WeakMap<ParsedNanoPaymentRequest, string>();

/**
 * Payment requests are told apart by the id that the requesting page gave them. Each opening of a
 * link without one counts as a request of its own.
 */
function requestKey(req: ParsedNanoPaymentRequest): string {
  if (req.reqId && req.origin) return `${req.origin} ${req.reqId}`;
  const key = linkKeys.get(req) ?? `link ${crypto.randomUUID()}`;
  linkKeys.set(req, key);
  return key;
}

function lockWallet(reason?: string): void {
  autoLock.clear();
  stopScanner();
  state.unlockedAccount = null;
  state.revealedSecret = null;
  state.backupMnemonic = null;
  clearWorkCache();
  state.powStatus = "idle";
  if (reason) state.feedback = { text: reason, isError: false };
  render();
}

async function triggerPrecomputePow(account: DerivedAccount): Promise<void> {
  try {
    const rpc = createRpcClient();
    const info = await rpc.accountInfo(account.address);
    if (info.error) {
      state.powStatus = "idle";
      updatePowBadge();
      return;
    }
    const targetHash = info.unopened ? account.publicKey : info.frontier;
    const subtype = info.unopened ? "open" : "send";
    if (getCachedWork(targetHash, subtype)) {
      state.powStatus = "ready";
      updatePowBadge();
      return;
    }
    state.powStatus = "computing";
    updatePowBadge();
    const work = await precomputeWork(targetHash, subtype);
    state.powStatus = work ? "ready" : "idle";
    updatePowBadge();
  } catch {
    state.powStatus = "idle";
    updatePowBadge();
  }
}

async function refreshWallet(autoReceiveIfAllowed = false): Promise<void> {
  const address = state.unlockedAccount?.address ?? state.vault?.address;
  if (!address) return;
  state.loadingBalance = true;
  render();
  try {
    const rpc = createRpcClient();
    const svc = new WalletService(
      rpc,
      state.settings.defaultRepresentative,
      enqueueAccountOp
    );
    const [bal, hist] = await Promise.all([
      svc.getBalance({ address }),
      rpc.accountHistory(address, 15).catch(() => [] as AccountHistoryEntry[]),
    ]);
    state.balance = bal;
    state.history = hist;
    await guard.checkAll(address);

    if (
      autoReceiveIfAllowed &&
      state.settings.autoReceive &&
      state.unlockedAccount &&
      bal.pendingCount > 0 &&
      !state.busyReceiving
    ) {
      await receivePending(true);
      return;
    }

    if (state.unlockedAccount) {
      void triggerPrecomputePow(state.unlockedAccount);
    }
  } catch (err) {
    state.feedback = {
      text: err instanceof Error ? err.message : "Failed to refresh wallet",
      isError: true,
    };
  } finally {
    state.loadingBalance = false;
    render();
  }
}

async function receivePending(silentIfEmpty = false): Promise<void> {
  const account = activeAccount();
  if (!account || state.busyReceiving) return;
  state.busyReceiving = true;
  state.feedback = { text: "Generating local PoW & receiving pending XNO...", isError: false };
  render();
  try {
    const svc = createWalletService();
    const res = await svc.receiveAllPending(account);
    if (res.receivedCount > 0) {
      state.feedback = {
        text: `Received ${res.receivedCount} block(s) (+${rawToXno(res.totalReceivedRaw)} XNO)${res.error ? ` — partial: ${res.error}` : ""}`,
        isError: Boolean(res.error),
      };
    } else if (!silentIfEmpty) {
      state.feedback = { text: "No pending receivable blocks.", isError: false };
    }
    await refreshWallet(false);
  } catch (err) {
    state.feedback = {
      text: err instanceof Error ? err.message : "Failed to receive pending XNO",
      isError: true,
    };
  } finally {
    state.busyReceiving = false;
    render();
  }
}

function stopScanner(): void {
  scannerSeq += 1;
  if (activeScanner) {
    activeScanner.stop();
    activeScanner = null;
  }
  state.scannerActive = false;
  renderScannerOverlay();
}

function openScanner(target: "send" | "pay"): void {
  if (activeScanner) {
    activeScanner.stop();
    activeScanner = null;
  }
  scannerSeq += 1;
  state.scannerTarget = target;
  state.scannerActive = true;
  state.feedback = null;
  renderScannerOverlay();
}

function handleScannedText(rawText: string): void {
  stopScanner();
  const parsed = parseNanoPaymentInput(rawText);
  if (!parsed) {
    setFeedback("QR code is not a valid Nano address or payment URI.", true);
    return;
  }
  if (parsed.isPayRequest && parsed.amountRaw) {
    state.payRequest = parsed;
    state.payOffered = null;
    state.payCompleteHash = null;
    state.payError = null;
    state.payUnknown = null;
    render();
    return;
  }
  state.sendTo = parsed.to;
  if (parsed.amountRaw) {
    state.sendUnit = "raw";
    state.sendAmount = parsed.amountRaw;
  }
  state.sendMemo = parsed.memo ?? "";
  state.tab = "send";
  setFeedback(
    parsed.amountRaw
      ? `Scanned invoice: ${rawToXno(parsed.amountRaw)} XNO (exact raw preserved)`
      : "Scanned recipient Nano address."
  );
}

function notifyOpener(payload: Record<string, unknown>, origin?: string): void {
  if (!origin || !window.opener || window.opener.closed) return;
  try {
    window.opener.postMessage(payload, origin);
  } catch {
    // Ignore cross-origin postMessage errors
  }
}

async function copyText(text: string, label: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    setFeedback(`${label} copied!`);
  } catch {
    setFeedback(`Failed to copy ${label.toLowerCase()}.`, true);
  }
}

function computeSendRaw(): bigint | null {
  const val = state.sendAmount.trim();
  if (!val) return null;
  try {
    if (state.sendUnit === "raw") {
      return parseSendAmountRaw({ amountRaw: val });
    }
    return parseSendAmountRaw({ amountXno: val });
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Views (100% createElement + textContent — zero raw innerHTML)
// ---------------------------------------------------------------------------

function updateInstallButton(): void {
  const btn = document.getElementById("install-app-btn");
  if (!btn) return;
  const shouldShow =
    !isNativeApp && !isStandaloneDisplay && deferredInstallPrompt !== null;
  btn.classList.toggle("hidden", !shouldShow);
}

async function triggerInstallPrompt(): Promise<void> {
  if (!deferredInstallPrompt) return;
  const evt = deferredInstallPrompt;
  deferredInstallPrompt = null;
  updateInstallButton();
  try {
    await evt.prompt();
    const choice = await evt.userChoice;
    if (choice.outcome === "accepted") {
      setFeedback("Installing WebNano to your device…");
    }
  } catch {
    // User dismissed or browser rejected prompt
  }
}

function buildIosInstallHint(): HTMLElement | null {
  if (
    !isIosSafari ||
    isNativeApp ||
    isStandaloneDisplay ||
    isIosInstallHintDismissed()
  ) {
    return null;
  }
  const card = el("div", { className: "card" });
  const row = el("div", { className: "row-between" });
  row.appendChild(
    el("p", {
      className: "muted",
      text: "Install WebNano on iOS: tap Share → Add to Home Screen.",
    })
  );
  row.appendChild(
    el("button", {
      className: "secondary small",
      type: "button",
      text: "Dismiss",
      onClick: () => {
        try {
          localStorage.setItem(IOS_INSTALL_DISMISSED_KEY, "1");
        } catch {
          // ignore
        }
        card.remove();
      },
    })
  );
  card.appendChild(row);
  return card;
}

function handleDeepLinkUrl(rawUrl: string): void {
  const parsed = parseNanoPaymentInput(rawUrl);
  if (!parsed) return;
  if (parsed.amountRaw) {
    state.payRequest = { ...parsed, isPayRequest: true };
    state.payOffered = null;
    state.payCompleteHash = null;
    state.payError = null;
    state.payUnknown = null;
    render();
    return;
  }
  state.sendTo = parsed.to;
  state.sendMemo = parsed.memo ?? "";
  state.tab = "send";
  render();
}

function buildHeader(): HTMLElement {
  const header = el("header", { className: "app-header" });
  const brand = el("div", { className: "brand" });
  const icon = document.createElement("img");
  icon.src = "/icons/icon192.png";
  icon.alt = "WebNano";
  brand.appendChild(icon);
  brand.appendChild(el("span", { className: "brand-title", text: "WebNano" }));
  header.appendChild(brand);

  const actions = el("div", { className: "header-actions" });
  const installBtn = el("button", {
    className:
      !isNativeApp && !isStandaloneDisplay && deferredInstallPrompt !== null
        ? "green small"
        : "green small hidden",
    type: "button",
    text: "Install App",
    onClick: () => void triggerInstallPrompt(),
  });
  installBtn.id = "install-app-btn";
  actions.appendChild(installBtn);

  if (state.unlockedAccount) {
    const powPill = el("span", {
      className:
        state.powStatus === "ready"
          ? "pill green"
          : state.powStatus === "computing"
            ? "pill amber"
            : "pill",
      text:
        state.powStatus === "ready"
          ? "PoW Ready"
          : state.powStatus === "computing"
            ? "PoW…"
            : "PoW Idle",
    });
    powPill.id = "pow-pill";
    actions.appendChild(powPill);
    actions.appendChild(
      el("button", {
        className: "secondary small",
        type: "button",
        text: "Lock",
        onClick: () => lockWallet("Wallet locked."),
      })
    );
  }
  header.appendChild(actions);
  return header;
}

function buildFeedback(): HTMLElement | null {
  if (!state.feedback) return null;
  return el("div", {
    className: `feedback${state.feedback.isError ? " err" : ""}`,
    text: state.feedback.text,
  });
}

function buildBackupCard(): HTMLElement {
  const card = el("div", { className: "card warn" });
  card.appendChild(el("h2", { text: "Save Your Recovery Phrase" }));
  card.appendChild(
    el("p", {
      className: "muted",
      text: "Write down these 24 words offline. WebNano never sends your seed anywhere — if you lose it, funds cannot be recovered.",
    })
  );
  card.appendChild(
    el("div", { className: "addr-box mono", text: state.backupMnemonic ?? "" })
  );
  const row = el("div", { className: "row" });
  row.appendChild(
    el("button", {
      className: "secondary small",
      type: "button",
      text: "Copy Phrase",
      onClick: () => void copyText(state.backupMnemonic ?? "", "Recovery phrase"),
    })
  );
  row.appendChild(
    el("button", {
      className: "green small",
      type: "button",
      text: "I Saved It",
      onClick: () => {
        state.backupMnemonic = null;
        void refreshWallet(true);
      },
    })
  );
  card.appendChild(row);
  return card;
}

function buildOnboarding(): HTMLElement {
  const card = el("div", { className: "card" });

  if (state.onboardingMode === "menu") {
    card.appendChild(el("h2", { text: "Exact-Raw Nano Spending Wallet" }));
    card.appendChild(
      el("p", {
        className: "muted",
        text: "Built for Nano402 & pocket-change micropayments. Keeps full 30-decimal raw precision, signs locally with client-side PoW, and works right in your browser or phone home screen.",
      })
    );
    card.appendChild(
      el("button", {
        className: "green full",
        type: "button",
        text: "Create New Wallet",
        onClick: () => {
          state.onboardingMode = "create";
          state.feedback = null;
          render();
        },
      })
    );
    card.appendChild(
      el("button", {
        className: "secondary full",
        type: "button",
        text: "Import Existing Seed / Phrase",
        onClick: () => {
          state.onboardingMode = "import";
          state.feedback = null;
          render();
        },
      })
    );
    return card;
  }

  if (state.onboardingMode === "create") {
    card.appendChild(el("h2", { text: "Create New Wallet" }));
    card.appendChild(
      el("p", {
        className: "muted",
        text: "Choose a password (8+ chars) to encrypt your vault locally with PBKDF2-SHA256 (600k iterations) + AES-256-GCM.",
      })
    );
    const form = document.createElement("form");
    form.style.display = "flex";
    form.style.flexDirection = "column";
    form.style.gap = "10px";

    const pw1 = el("input", { type: "password", placeholder: "Password (8+ characters)" });
    const pw2 = el("input", { type: "password", placeholder: "Confirm password" });
    const submitBtn = el("button", {
      className: "green full",
      type: "submit",
      text: "Create Encrypted Vault",
    });

    form.appendChild(pw1);
    form.appendChild(pw2);
    form.appendChild(submitBtn);
    form.appendChild(
      el("button", {
        className: "secondary full",
        type: "button",
        text: "Back",
        onClick: () => {
          state.onboardingMode = "menu";
          render();
        },
      })
    );

    form.onsubmit = async (e) => {
      e.preventDefault();
      if (pw1.value !== pw2.value) {
        setFeedback("Passwords do not match.", true);
        return;
      }
      submitBtn.disabled = true;
      submitBtn.textContent = "Encrypting vault…";
      try {
        const created = await createNewWallet(pw1.value);
        replaceVault(localStorage, null, created.vault);
        requestPersistentStorage();
        state.vault = created.vault;
        state.unlockedAccount = created.account;
        state.backupMnemonic = created.secret.mnemonic ?? null;
        state.onboardingMode = "menu";
        bumpAutoLock();
        setFeedback("Wallet created!");
      } catch (err) {
        setFeedback(err instanceof Error ? err.message : "Failed to create wallet", true);
        submitBtn.disabled = false;
        submitBtn.textContent = "Create Encrypted Vault";
      }
    };

    card.appendChild(form);
    return card;
  }

  // Import flow
  card.appendChild(el("h2", { text: "Import Wallet" }));
  card.appendChild(
    el("p", {
      className: "muted",
      text: "Paste a 24-word BIP39 recovery phrase, 128-char BIP39 hex seed, or 64-char legacy Nano seed.",
    })
  );
  const form = document.createElement("form");
  form.style.display = "flex";
  form.style.flexDirection = "column";
  form.style.gap = "10px";

  const secretInput = el("textarea", {
    className: "mono",
    placeholder: "24-word mnemonic or hex seed",
  });
  const pw = el("input", {
    type: "password",
    placeholder: "New vault password (8+ chars)",
  });
  const submitBtn = el("button", {
    className: "green full",
    type: "submit",
    text: "Import & Encrypt Vault",
  });

  form.appendChild(secretInput);
  form.appendChild(pw);
  form.appendChild(submitBtn);
  form.appendChild(
    el("button", {
      className: "secondary full",
      type: "button",
      text: "Back",
      onClick: () => {
        state.onboardingMode = "menu";
        render();
      },
    })
  );

  form.onsubmit = async (e) => {
    e.preventDefault();
    submitBtn.disabled = true;
    submitBtn.textContent = "Importing & encrypting…";
    try {
      const raw = secretInput.value.trim();
      const imported = /^[0-9a-fA-F]{64}$|^[0-9a-fA-F]{128}$/.test(raw)
        ? await importWalletFromSeed(raw, pw.value)
        : await importWalletFromMnemonic(raw, pw.value);
      replaceVault(localStorage, null, imported.vault);
      requestPersistentStorage();
      state.vault = imported.vault;
      state.unlockedAccount = imported.account;
      state.onboardingMode = "menu";
      bumpAutoLock();
      setFeedback("Wallet imported!");
      await refreshWallet(true);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : "Failed to import wallet", true);
      submitBtn.disabled = false;
      submitBtn.textContent = "Import & Encrypt Vault";
    }
  };

  card.appendChild(form);
  return card;
}

function buildUnlockCard(heading = "Unlock WebNano"): HTMLElement {
  const card = el("div", { className: "card" });
  card.appendChild(el("h2", { text: heading }));
  if (state.vault) {
    card.appendChild(
      el("div", { className: "addr-box mono", text: state.vault.address })
    );
  }
  const form = document.createElement("form");
  form.style.display = "flex";
  form.style.flexDirection = "column";
  form.style.gap = "10px";

  const pw = el("input", { type: "password", placeholder: "Vault password" });
  const btn = el("button", {
    className: "green full",
    type: "submit",
    text: "Unlock Wallet",
  });
  form.appendChild(pw);
  form.appendChild(btn);

  form.onsubmit = async (e) => {
    e.preventDefault();
    if (!state.vault) return;
    btn.disabled = true;
    btn.textContent = "Decrypting…";
    try {
      const secret = await decryptVault(state.vault, pw.value);
      state.unlockedAccount = deriveAccount(
        secret.seed,
        secret.seedType,
        secret.accountIndex
      );
      requestPersistentStorage();
      bumpAutoLock();
      state.feedback = null;
      await refreshWallet(true);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : "Incorrect password", true);
      btn.disabled = false;
      btn.textContent = "Unlock Wallet";
    }
  };

  card.appendChild(form);
  const forgot = el("button", {
    className: "secondary full",
    type: "button",
    text: "Forgot password?",
    onClick: () => forgot.replaceWith(buildResetCard()),
  });
  card.appendChild(forgot);
  return card;
}

function buildResetCard(): HTMLElement {
  const card = el("div", { className: "card" });
  card.appendChild(el("h3", { text: "Delete Wallet From This Device" }));
  card.appendChild(
    el("div", {
      className: "feedback err",
      text: "Without your recovery phrase or seed the funds are lost for good. Nobody can restore them. Your password does not help after deletion.",
    })
  );
  card.appendChild(
    el("label", { text: "I have my recovery phrase. Type DELETE to confirm" })
  );
  const input = el("input", { type: "text", placeholder: "DELETE" });
  input.autocomplete = "off";
  const btn = el("button", {
    className: "danger full",
    type: "button",
    text: "Delete Wallet",
    onClick: () => {
      if (input.value !== "DELETE" || state.busySending || state.busyReceiving) return;
      try {
        replaceVault(localStorage, state.vault, null);
      } catch (err) {
        setFeedback((err as Error).message, true);
        return;
      }
      unsettledSends.clear();
      state.vault = null;
      state.balance = null;
      state.history = [];
      lockWallet("Vault removed.");
    },
  });
  btn.disabled = true;
  input.oninput = () => {
    btn.disabled = input.value !== "DELETE";
  };
  card.appendChild(input);
  card.appendChild(btn);
  return card;
}

function buildPasswordCard(): HTMLElement {
  const card = el("div", { className: "card" });
  card.appendChild(el("h3", { text: "Change Password" }));
  const [current, next, again] = [
    "Current password",
    "New password (8+ characters)",
    "Confirm new password",
  ].map((placeholder) => {
    const input = el("input", { type: "password", placeholder });
    card.appendChild(input);
    return input;
  });
  const btn = el("button", {
    className: "secondary full",
    type: "button",
    text: "Change Password",
    onClick: async () => {
      const vault = state.vault;
      if (!vault) return;
      if (next.value !== again.value) {
        setFeedback("New passwords do not match.", true);
        return;
      }
      btn.disabled = true;
      btn.textContent = "Encrypting vault…";
      try {
        const changed = await changeVaultPassword(vault, current.value, next.value);
        if (state.vault !== vault) return;
        replaceVault(localStorage, vault, changed);
        state.vault = changed;
        setFeedback("Password changed.");
      } catch (err) {
        setFeedback(err instanceof Error ? err.message : "Password change failed", true);
      }
    },
  });
  card.appendChild(btn);
  return card;
}

function completePayRequest(
  req: ParsedNanoPaymentRequest,
  sent: { hash: string; amountRaw: string; block?: SendResult["block"] }
): void {
  state.payCompleteHash = sent.hash;
  state.payUnknown = null;
  state.payError = null;
  try {
    window.history.replaceState({}, "", "/");
  } catch {
    // ignore history errors
  }
  notifyOpener({ type: "webnano-pay-result", reqId: req.reqId, ok: true, ...sent }, req.origin);
}

/** Tells the requesting page that no payment is confirmed, or that it cannot be known. */
function notifyUnpaid(req: ParsedNanoPaymentRequest, error: string): void {
  const from = state.vault?.address;
  const known =
    from && req.amountRaw
      ? guard.outcomeFor(
          { from, to: req.to, amountRaw: BigInt(req.amountRaw), request: requestKey(req) },
          req.origin
        )
      : null;
  const unknown = state.payOffered !== null || state.busySending;
  notifyOpener(
    {
      type: "webnano-pay-result",
      reqId: req.reqId,
      ok: false,
      ...(known
        ? { error: known.message, code: known.code, hash: known.hash }
        : unknown
        ? {
            error: "The payment may have been made. Check it before paying again.",
            code: "BROADCAST_AMBIGUOUS",
            ...(state.payOffered ? { hash: state.payOffered } : {}),
          }
        : { error }),
    },
    req.origin
  );
}

function leavePayRequest(req: ParsedNanoPaymentRequest): void {
  notifyUnpaid(req, "Payment rejected by user");
  if (window.opener) {
    window.close();
    return;
  }
  state.payRequest = null;
  state.payUnknown = null;
  state.payOffered = null;
  state.payError = null;
  window.history.replaceState({}, "", "/");
  render();
}

function buildPayRequestCard(): HTMLElement {
  const req = state.payRequest!;
  const card = el("div", { className: "card pay-req" });
  const head = el("div", { className: "row-between" });
  head.appendChild(el("h2", { text: "Payment Request" }));
  head.appendChild(el("span", { className: "pill green", text: "Exact Raw" }));
  card.appendChild(head);

  if (req.origin) {
    let referrerOrigin: string | null = null;
    try {
      if (document.referrer) referrerOrigin = new URL(document.referrer).origin;
    } catch {
      referrerOrigin = null;
    }
    if (referrerOrigin === req.origin) {
      card.appendChild(
        el("p", { className: "muted", text: `Requested by: ${req.origin}` })
      );
    } else {
      const warnRow = el("div", { className: "row" });
      warnRow.appendChild(
        el("span", { className: "pill amber", text: "Unverified Origin" })
      );
      card.appendChild(warnRow);
      card.appendChild(
        el("p", {
          className: "muted",
          text: `Callback target (unverified — verify recipient address & amount): ${req.origin}`,
        })
      );
    }
  }
  if (req.memo) {
    card.appendChild(el("p", { className: "muted", text: req.memo }));
  }

  if (req.amountRaw) {
    card.appendChild(
      el("div", {
        className: "balance-hero",
        text: `${rawToXno(req.amountRaw)} XNO`,
      })
    );
    card.appendChild(
      el("div", {
        className: "balance-exact mono",
        text: `Exact raw: ${req.amountRaw}`,
      })
    );
  }

  card.appendChild(el("label", { text: "Recipient Address" }));
  card.appendChild(el("div", { className: "addr-box mono", text: req.to }));

  if (state.payCompleteHash) {
    card.appendChild(
      el("div", {
        className: "feedback",
        text: `Sent! Block hash: ${state.payCompleteHash}`,
      })
    );
    const row = el("div", { className: "row" });
    row.appendChild(
      el("button", {
        className: "secondary grow",
        type: "button",
        text: "Copy Hash",
        onClick: () => void copyText(state.payCompleteHash!, "Block hash"),
      })
    );
    row.appendChild(
      el("button", {
        className: "green grow",
        type: "button",
        text: window.opener ? "Close Window" : "Back to Wallet",
        onClick: () => {
          if (window.opener) {
            window.close();
          } else {
            state.payRequest = null;
            state.payCompleteHash = null;
            window.history.replaceState({}, "", "/");
            render();
          }
        },
      })
    );
    card.appendChild(row);
    return card;
  }

  if (state.payError) {
    card.appendChild(el("div", { className: "feedback err", text: state.payError }));
  }

  if (state.payUnknown) {
    const checkBtn = el("button", {
      className: "green full",
      type: "button",
      text: "Check Payment Again",
      onClick: async () => {
        const send = state.payUnknown;
        if (!send) return;
        checkBtn.disabled = true;
        const status = await guard.check(send);
        if (status === "sent") {
          guard.acknowledge(send.hash);
          completePayRequest(req, { hash: send.hash, amountRaw: send.amountRaw });
        } else if (status === "dropped") {
          state.payUnknown = null;
          state.payError = "The network says that the payment was not made. A node that kept it could still publish it.";
        }
        render();
      },
    });
    card.appendChild(checkBtn);
    card.appendChild(
      el("button", {
        className: "secondary full",
        type: "button",
        text: window.opener ? "Close Window" : "Back to Wallet",
        onClick: () => leavePayRequest(req),
      })
    );
    return card;
  }

  if (!state.vault) {
    card.appendChild(
      el("p", {
        className: "muted",
        text: "Create or import a wallet below first to approve this payment.",
      })
    );
    return card;
  }

  if (!state.unlockedAccount) {
    card.appendChild(buildUnlockCard("Unlock to Approve Payment"));
    return card;
  }

  if (req.amountRaw) {
    for (const send of guard.openLike({
      from: state.unlockedAccount.address,
      to: req.to,
      amountRaw: BigInt(req.amountRaw),
      request: requestKey(req),
    })) {
      card.appendChild(el("div", { className: "feedback err", text: describeEarlierSend(send) }));
    }
  }

  const row = el("div", { className: "row" });
  const rejectBtn = el("button", {
    className: "secondary grow",
    type: "button",
    text: "Reject",
    onClick: () => {
      if (!state.busySending) leavePayRequest(req);
    },
  });

  const confirmBtn = el("button", {
    className: "green grow",
    type: "button",
    text: state.busySending
      ? "Signing & Generating PoW…"
      : state.busyReceiving
        ? "Finishing Pending Receive…"
        : "Confirm & Pay",
    onClick: async () => {
      if (state.busySending || state.busyReceiving) return;
      const account = activeAccount();
      if (!account || !req.amountRaw) return;
      bumpAutoLock();
      state.busySending = true;
      state.payError = null;
      render();
      try {
        const payment = {
          from: account.address,
          to: req.to,
          amountRaw: BigInt(req.amountRaw),
          request: requestKey(req),
        };
        const cleared = await guard.clear(payment);
        if (cleared.kind === "stop") {
          state.payError = cleared.message ?? null;
          return;
        }
        const { hash, block } =
          cleared.kind === "pay"
            ? await guard.send(account, payment, cleared.warned)
            : { hash: cleared.hash, block: undefined };
        completePayRequest(req, { hash, amountRaw: req.amountRaw, ...(block ? { block } : {}) });
        void refreshWallet(false);
      } catch (err) {
        state.payError = err instanceof Error ? err.message : "Payment failed";
        if (err instanceof WebNanoError && err.code.startsWith("BROADCAST_")) {
          state.payOffered = err.hash ?? null;
        }
        if (err instanceof WebNanoError && err.code === "BROADCAST_AMBIGUOUS") {
          state.payUnknown = unsettledSends.list().find((s) => s.hash === err.hash) ?? null;
        }
      } finally {
        state.busySending = false;
        render();
      }
    },
  });
  confirmBtn.disabled = state.busySending || state.busyReceiving || !req.amountRaw;

  row.appendChild(rejectBtn);
  row.appendChild(confirmBtn);
  card.appendChild(row);
  return card;
}

function buildWalletTab(): HTMLElement {
  const wrap = document.createElement("div");
  const bal = state.balance;
  const confirmedRaw = bal ? BigInt(bal.confirmedRaw) : 0n;

  if (confirmedRaw > POCKET_CHANGE_WARNING_RAW) {
    const warn = el("div", { className: "card warn" });
    warn.appendChild(
      el("p", {
        className: "muted",
        text: `High balance warning: you hold more than ${POCKET_CHANGE_WARNING_XNO} XNO. WebNano is designed strictly for small pocket-change spending balances.`,
      })
    );
    wrap.appendChild(warn);
  }

  const card = el("div", { className: "card" });
  const top = el("div", { className: "row-between" });
  top.appendChild(el("span", { className: "muted", text: "Confirmed Balance (tap for exact)" }));
  top.appendChild(
    el("button", {
      className: "secondary small",
      type: "button",
      text: state.loadingBalance ? "…" : "Refresh",
      onClick: () => void refreshWallet(true),
    })
  );
  card.appendChild(top);

  const heroText = bal ? `${formatXnoDisplay(bal.confirmedRaw, 6)} XNO` : "— XNO";
  const hero = el("div", {
    className: "balance-hero",
    text: heroText,
    onClick: () => {
      state.showExactBalance = !state.showExactBalance;
      render();
    },
  });
  card.appendChild(hero);

  if (bal && state.showExactBalance) {
    card.appendChild(
      el("div", {
        className: "balance-exact mono",
        text: `${rawToXno(bal.confirmedRaw)} XNO\n${bal.confirmedRaw} raw`,
      })
    );
  }

  if (bal && bal.pendingCount > 0) {
    const pend = el("div", { className: "card warn" });
    pend.style.margin = "4px 0 0";
    pend.appendChild(
      el("p", {
        className: "muted",
        text: `${bal.pendingCount} pending receivable block(s): +${rawToXno(bal.pendingRaw)} XNO`,
      })
    );
    pend.appendChild(
      el("button", {
        className: "amber small",
        type: "button",
        text: state.busyReceiving ? "Receiving…" : "Receive Pending Now",
        onClick: () => void receivePending(false),
      })
    );
    card.appendChild(pend);
  }

  const quick = el("div", { className: "row" });
  quick.appendChild(
    el("button", {
      className: "green grow",
      type: "button",
      text: "Scan QR & Pay",
      onClick: () => openScanner("send"),
    })
  );
  quick.appendChild(
    el("button", {
      className: "grow",
      type: "button",
      text: "Send",
      onClick: () => {
        state.tab = "send";
        render();
      },
    })
  );
  quick.appendChild(
    el("button", {
      className: "secondary grow",
      type: "button",
      text: "Receive",
      onClick: () => {
        state.tab = "receive";
        render();
      },
    })
  );
  card.appendChild(quick);
  wrap.appendChild(card);

  const unknown = guard.open(state.vault?.address ?? "");
  if (unknown.length > 0) {
    const warn = el("div", { className: "card warn" });
    warn.appendChild(el("h3", { text: "Payments To Check" }));
    for (const send of unknown) {
      warn.appendChild(
        el("p", {
          className: "muted mono",
          text: `${rawToXno(send.amountRaw)} XNO to ${send.to.slice(0, 12)}…${send.to.slice(-5)}, block ${send.hash.slice(0, 16)}…: ${
            send.state === "late"
              ? "went through after all"
              : send.state === "rejected"
                ? "rejected, but can still go through"
                : "unconfirmed, may have been paid"
          }`,
        })
      );
      warn.appendChild(
        el("button", {
          className: "secondary small",
          type: "button",
          text: "Got It",
          onClick: () => {
            guard.acknowledge(send.hash);
            render();
          },
        })
      );
    }
    if (unknown.length > 1) {
      warn.appendChild(
        el("button", {
          className: "secondary full",
          type: "button",
          text: `Got It For All ${unknown.length}`,
          onClick: () => {
            for (const send of unknown) guard.acknowledge(send.hash);
            render();
          },
        })
      );
    }
    warn.appendChild(
      el("p", {
        className: "dim",
        text: "Tap Refresh to check again before you repeat one. Got It only stops the warning: it does not cancel a payment, and one that is not confirmed can still go through later.",
      })
    );
    wrap.appendChild(warn);
  }

  // Recent History
  const histCard = el("div", { className: "card" });
  histCard.appendChild(el("h3", { text: "Recent Activity" }));
  if (state.history.length === 0) {
    histCard.appendChild(
      el("p", { className: "dim", text: "No confirmed transactions yet." })
    );
  } else {
    const list = el("div", { className: "history-list" });
    for (const item of state.history) {
      const row = el("div", { className: "history-item" });
      const left = el("div", { className: "history-left" });
      const isIn = item.type === "receive";
      left.appendChild(
        el("span", {
          className: `history-amt ${isIn ? "in" : "out"}`,
          text: `${isIn ? "+" : "-"}${formatXnoDisplay(item.amount, 8)} XNO`,
        })
      );
      left.appendChild(
        el("span", {
          className: "dim mono",
          text: `${item.account.slice(0, 10)}…${item.account.slice(-5)} · ${formatTimeAgo(item.local_timestamp)}`,
        })
      );
      row.appendChild(left);
      if (HEX64_RE.test(item.hash)) {
        const a = el("a", {
          href: `https://blocklattice.io/block/${encodeURIComponent(item.hash)}`,
          target: "_blank",
          rel: "noopener noreferrer",
          text: "Tx ↗",
        });
        row.appendChild(a);
      }
      list.appendChild(row);
    }
    histCard.appendChild(list);
  }
  wrap.appendChild(histCard);

  return wrap;
}

function buildSendTab(): HTMLElement {
  const card = el("div", { className: "card" });
  const head = el("div", { className: "row-between" });
  head.appendChild(el("h2", { text: "Send Nano (Exact Raw)" }));
  head.appendChild(
    el("button", {
      className: "secondary small",
      type: "button",
      text: "Scan QR",
      onClick: () => openScanner("send"),
    })
  );
  card.appendChild(head);

  const form = document.createElement("form");
  form.style.display = "flex";
  form.style.flexDirection = "column";
  form.style.gap = "10px";

  const toWrap = document.createElement("div");
  toWrap.appendChild(el("label", { text: "Recipient (address or nano: URI)" }));
  const toInput = el("input", {
    className: "mono",
    type: "text",
    placeholder: "nano_...",
    value: state.sendTo,
  });
  toInput.oninput = () => {
    const val = toInput.value.trim();
    if (/^(?:nano|xrb):/i.test(val)) {
      const parsed = parseNanoPaymentInput(val);
      if (parsed) {
        state.sendTo = parsed.to;
        if (parsed.amountRaw) {
          state.sendUnit = "raw";
          state.sendAmount = parsed.amountRaw;
        }
        if (parsed.memo) state.sendMemo = parsed.memo;
        render();
        return;
      }
    }
    state.sendTo = toInput.value;
  };
  toWrap.appendChild(toInput);
  form.appendChild(toWrap);

  const unitRow = el("div", { className: "row-between" });
  unitRow.appendChild(el("label", { text: "Amount" }));
  const seg = el("div", { className: "seg" });
  seg.appendChild(
    el("button", {
      className: state.sendUnit === "xno" ? "active" : "",
      type: "button",
      text: "XNO (30 dec)",
      onClick: () => {
        const raw = computeSendRaw();
        state.sendUnit = "xno";
        if (raw !== null) state.sendAmount = rawToXno(raw);
        render();
      },
    })
  );
  seg.appendChild(
    el("button", {
      className: state.sendUnit === "raw" ? "active" : "",
      type: "button",
      text: "Exact raw",
      onClick: () => {
        const raw = computeSendRaw();
        state.sendUnit = "raw";
        if (raw !== null) state.sendAmount = raw.toString();
        render();
      },
    })
  );
  unitRow.appendChild(seg);
  form.appendChild(unitRow);

  const amtInput = el("input", {
    className: "mono",
    type: "text",
    placeholder: state.sendUnit === "raw" ? "100000000000000000000000000" : "0.0001",
    value: state.sendAmount,
  });
  const preview = el("p", { className: "dim mono" });
  const updatePreview = () => {
    const raw = computeSendRaw();
    if (raw === null) {
      preview.textContent = "Enter a valid positive amount (up to 30 decimals).";
    } else if (state.sendUnit === "xno") {
      preview.textContent = `= ${raw.toString()} raw`;
    } else {
      preview.textContent = `= ${rawToXno(raw)} XNO`;
    }
  };
  amtInput.oninput = () => {
    state.sendAmount = amtInput.value;
    updatePreview();
  };
  updatePreview();
  form.appendChild(amtInput);
  form.appendChild(preview);

  const presets = el("div", { className: "row" });
  for (const preset of ["0.0001", "0.001", "0.01"]) {
    presets.appendChild(
      el("button", {
        className: "secondary small",
        type: "button",
        text: `${preset} XNO`,
        onClick: () => {
          state.sendUnit = "xno";
          state.sendAmount = preset;
          render();
        },
      })
    );
  }
  if (state.balance && BigInt(state.balance.confirmedRaw) > 0n) {
    presets.appendChild(
      el("button", {
        className: "secondary small",
        type: "button",
        text: "Max",
        onClick: () => {
          state.sendUnit = "raw";
          state.sendAmount = state.balance!.confirmedRaw;
          render();
        },
      })
    );
  }
  form.appendChild(presets);

  if (state.sendMemo) {
    form.appendChild(el("p", { className: "dim", text: `Memo: ${state.sendMemo}` }));
  }

  const sendBtn = el("button", {
    className: "green full",
    type: "submit",
    text: state.busySending
      ? "Signing & Generating PoW…"
      : state.busyReceiving
        ? "Finishing Pending Receive…"
        : "Send Now",
  });
  sendBtn.disabled = state.busySending || state.busyReceiving;
  form.appendChild(sendBtn);

  form.onsubmit = async (e) => {
    e.preventDefault();
    if (state.busySending || state.busyReceiving) return;
    const account = activeAccount();
    if (!account) return;
    bumpAutoLock();
    const to = state.sendTo.trim();
    if (!isValidNanoAddress(to)) {
      setFeedback("Enter a valid Nano address.", true);
      return;
    }
    const raw = computeSendRaw();
    if (!raw || raw <= 0n) {
      setFeedback("Enter a valid positive amount.", true);
      return;
    }
    state.busySending = true;
    state.feedback = { text: "Generating local PoW & broadcasting send block…", isError: false };
    render();
    try {
      const payment = { from: account.address, to, amountRaw: raw };
      const cleared = await guard.clear(payment);
      if (cleared.kind !== "pay") {
        const message = cleared.kind === "stop" ? cleared.message : undefined;
        state.feedback = message ? { text: message, isError: false } : null;
        return;
      }
      const { hash } = await guard.send(account, payment, cleared.warned);
      state.sendAmount = "";
      state.sendMemo = "";
      state.feedback = {
        text: `Sent ${rawToXno(raw)} XNO! Hash: ${hash}`,
        isError: false,
      };
      await refreshWallet(false);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : "Send failed", true);
    } finally {
      state.busySending = false;
      render();
    }
  };

  card.appendChild(form);
  return card;
}

function buildReceiveTab(): HTMLElement {
  const card = el("div", { className: "card" });
  card.appendChild(el("h2", { text: "Receive Nano (XNO)" }));
  const address = state.unlockedAccount?.address ?? state.vault?.address ?? "";

  const buildCurrentReceiveUri = () => {
    try {
      if (!state.receiveAmount.trim()) return `nano:${address}`;
      const r =
        state.receiveUnit === "raw"
          ? parseSendAmountRaw({ amountRaw: state.receiveAmount })
          : parseSendAmountRaw({ amountXno: state.receiveAmount });
      return `nano:${address}?amount=${r.toString()}`;
    } catch {
      return `nano:${address}`;
    }
  };

  const qrWrap = el("div", { className: "qr-box" });
  qrWrap.appendChild(renderQrImg(buildCurrentReceiveUri()));
  card.appendChild(qrWrap);

  card.appendChild(el("div", { className: "addr-box mono", text: address }));
  const row = el("div", { className: "row" });
  row.appendChild(
    el("button", {
      className: "green grow",
      type: "button",
      text: "Copy Address",
      onClick: () => void copyText(address, "Address"),
    })
  );
  row.appendChild(
    el("button", {
      className: "secondary grow",
      type: "button",
      text: "Copy URI",
      onClick: () => void copyText(buildCurrentReceiveUri(), "Payment URI"),
    })
  );
  card.appendChild(row);

  const unitRow = el("div", { className: "row-between" });
  unitRow.appendChild(el("label", { text: "Optional Request Amount" }));
  const seg = el("div", { className: "seg" });
  seg.appendChild(
    el("button", {
      className: state.receiveUnit === "xno" ? "active" : "",
      type: "button",
      text: "XNO",
      onClick: () => {
        state.receiveUnit = "xno";
        render();
      },
    })
  );
  seg.appendChild(
    el("button", {
      className: state.receiveUnit === "raw" ? "active" : "",
      type: "button",
      text: "raw",
      onClick: () => {
        state.receiveUnit = "raw";
        render();
      },
    })
  );
  unitRow.appendChild(seg);
  card.appendChild(unitRow);

  const amtInput = el("input", {
    className: "mono",
    type: "text",
    placeholder: state.receiveUnit === "raw" ? "Exact raw integer" : "0.0001",
    value: state.receiveAmount,
  });
  amtInput.oninput = () => {
    state.receiveAmount = amtInput.value;
    // Update QR without losing input focus
    const nextUri = (() => {
      try {
        if (!state.receiveAmount.trim()) return `nano:${address}`;
        const r =
          state.receiveUnit === "raw"
            ? parseSendAmountRaw({ amountRaw: state.receiveAmount })
            : parseSendAmountRaw({ amountXno: state.receiveAmount });
        return `nano:${address}?amount=${r.toString()}`;
      } catch {
        return `nano:${address}`;
      }
    })();
    qrWrap.textContent = "";
    qrWrap.appendChild(renderQrImg(nextUri));
  };
  card.appendChild(amtInput);

  return card;
}

function buildSettingsTab(): HTMLElement {
  const wrap = document.createElement("div");

  const card = el("div", { className: "card" });
  card.appendChild(el("h2", { text: "Settings" }));

  const rpcWrap = document.createElement("div");
  rpcWrap.appendChild(
    el("label", { text: "RPC Endpoint (/rpc uses multi-node failover proxy)" })
  );
  const rpcInput = el("input", {
    className: "mono",
    type: "text",
    value: state.settings.rpcUrl,
    placeholder: "/rpc or https://...",
  });
  rpcWrap.appendChild(rpcInput);
  card.appendChild(rpcWrap);

  const lockWrap = document.createElement("div");
  lockWrap.appendChild(el("label", { text: "Auto-Lock (minutes)" }));
  const lockInput = el("input", {
    type: "number",
    value: String(state.settings.autoLockMinutes),
  });
  lockWrap.appendChild(lockInput);
  card.appendChild(lockWrap);

  const autoRecLabel = document.createElement("label");
  autoRecLabel.className = "check-row";
  const autoRecCheck = document.createElement("input");
  autoRecCheck.type = "checkbox";
  autoRecCheck.checked = state.settings.autoReceive;
  autoRecLabel.appendChild(autoRecCheck);
  autoRecLabel.appendChild(
    document.createTextNode("Auto-pocket pending receivable blocks on unlock")
  );
  card.appendChild(autoRecLabel);

  card.appendChild(
    el("button", {
      className: "green full",
      type: "button",
      text: "Save Settings",
      onClick: () => {
        const nextRpc = rpcInput.value.trim() || DEFAULT_PWA_RPC_URL;
        if (!isValidPwaRpcSetting(nextRpc)) {
          setFeedback("RPC URL must be /rpc or https:// URLs.", true);
          return;
        }
        const mins = Math.max(1, Math.min(1440, Math.floor(Number(lockInput.value) || 15)));
        state.settings = {
          ...state.settings,
          rpcUrl: nextRpc,
          autoLockMinutes: mins,
          autoReceive: autoRecCheck.checked,
        };
        saveSettings(state.settings);
        bumpAutoLock();
        setFeedback("Settings saved.");
      },
    })
  );
  wrap.appendChild(card);

  // Backup card
  const backupCard = el("div", { className: "card" });
  backupCard.appendChild(el("h3", { text: "Backup Recovery Phrase / Seed" }));
  const pw = el("input", {
    type: "password",
    placeholder: "Enter vault password to reveal",
  });
  backupCard.appendChild(pw);
  backupCard.appendChild(
    el("button", {
      className: "secondary full",
      type: "button",
      text: "Reveal Secret Backup",
      onClick: async () => {
        if (!state.vault) return;
        try {
          const sec = await decryptVault(state.vault, pw.value);
          state.revealedSecret = sec.mnemonic ?? `Seed: ${sec.seed}`;
          render();
        } catch (err) {
          setFeedback(err instanceof Error ? err.message : "Wrong password", true);
        }
      },
    })
  );
  if (state.revealedSecret) {
    backupCard.appendChild(
      el("div", { className: "addr-box mono", text: state.revealedSecret })
    );
    backupCard.appendChild(
      el("button", {
        className: "secondary small",
        type: "button",
        text: "Hide",
        onClick: () => {
          state.revealedSecret = null;
          render();
        },
      })
    );
  }
  wrap.appendChild(backupCard);

  if (state.storagePersisted === false && !isNativeApp) {
    wrap.appendChild(
      el("p", {
        className: "dim",
        text: "This browser may delete the wallet when storage runs low or after long disuse. Keep your recovery phrase, and install the app to lower that risk.",
      })
    );
  }
  wrap.appendChild(buildPasswordCard());
  wrap.appendChild(buildResetCard());

  return wrap;
}

function buildTabBar(): HTMLElement {
  const bar = el("nav", { className: "tab-bar" });
  const inner = el("div", { className: "tab-bar-inner" });
  const tabs: Array<{ id: TabId; label: string }> = [
    { id: "wallet", label: "Wallet" },
    { id: "send", label: "Send" },
    { id: "receive", label: "Receive" },
    { id: "settings", label: "Settings" },
  ];
  for (const t of tabs) {
    inner.appendChild(
      el("button", {
        className: `tab-btn${state.tab === t.id ? " active" : ""}`,
        type: "button",
        text: t.label,
        onClick: () => {
          bumpAutoLock();
          state.tab = t.id;
          state.feedback = null;
          render();
        },
      })
    );
  }
  bar.appendChild(inner);
  return bar;
}

function renderScannerOverlay(): void {
  const host = document.getElementById("scanner-overlay");
  if (!host) return;
  host.textContent = "";
  if (!state.scannerActive) return;

  const seq = scannerSeq;
  const backdrop = el("div", { className: "modal-backdrop" });
  const card = el("div", { className: "modal-card" });
  card.appendChild(el("h2", { text: "Scan Nano QR Code" }));

  const video = document.createElement("video");
  video.className = "scanner-video";
  card.appendChild(video);

  const errEl = el("p", {
    className: "muted",
    text: "Point camera at a Nano or Nano402 QR code.",
  });
  card.appendChild(errEl);

  card.appendChild(
    el("button", {
      className: "secondary full",
      type: "button",
      text: "Cancel",
      onClick: () => stopScanner(),
    })
  );
  backdrop.appendChild(card);
  host.appendChild(backdrop);

  void startQrScanner(
    video,
    (text) => {
      if (!state.scannerActive || seq !== scannerSeq) return;
      handleScannedText(text);
    },
    (msg) => {
      if (!state.scannerActive || seq !== scannerSeq) return;
      errEl.textContent = msg;
    }
  )
    .then((session) => {
      if (!state.scannerActive || seq !== scannerSeq) {
        session.stop();
        return;
      }
      activeScanner = session;
    })
    .catch((err) => {
      if (!state.scannerActive || seq !== scannerSeq) return;
      errEl.textContent =
        err instanceof Error ? err.message : "Could not start camera.";
    });
}

function render(): void {
  const root = document.getElementById("app");
  if (!root) return;
  root.textContent = "";

  root.appendChild(buildHeader());

  const iosHint = buildIosInstallHint();
  if (iosHint) root.appendChild(iosHint);

  const fb = buildFeedback();
  if (fb) root.appendChild(fb);

  if (state.payRequest) {
    root.appendChild(buildPayRequestCard());
  }

  if (state.backupMnemonic) {
    root.appendChild(buildBackupCard());
  } else if (!state.vault) {
    root.appendChild(buildOnboarding());
  } else if (!state.unlockedAccount && !state.payRequest) {
    root.appendChild(buildUnlockCard());
  } else if (state.unlockedAccount && !state.payRequest) {
    if (state.tab === "wallet") root.appendChild(buildWalletTab());
    else if (state.tab === "send") root.appendChild(buildSendTab());
    else if (state.tab === "receive") root.appendChild(buildReceiveTab());
    else if (state.tab === "settings") root.appendChild(buildSettingsTab());
    root.appendChild(buildTabBar());
  }
}

window.addEventListener("pagehide", (evt) => {
  stopScanner();
  if (!evt.persisted && state.payRequest && !state.payCompleteHash) {
    notifyUnpaid(state.payRequest, "Payment window closed");
  }
});

// Timers stand still while the app is in the background: check the auto-lock deadline on return, and
// before a touch or key press can reach a wallet that should be locked.
const enforceAutoLock = () => {
  autoLock.check();
};
document.addEventListener("visibilitychange", enforceAutoLock);
window.addEventListener("pageshow", enforceAutoLock);
window.addEventListener("focus", enforceAutoLock);
for (const type of ["pointerdown", "keydown"]) {
  document.addEventListener(type, enforceAutoLock, { capture: true });
}

// 1-tap PWA install prompt (Android Chrome / Desktop Edge & Chrome)
if (!isNativeApp) {
  window.addEventListener("beforeinstallprompt", (evt) => {
    evt.preventDefault();
    deferredInstallPrompt = evt as BeforeInstallPromptEvent;
    updateInstallButton();
  });

  window.addEventListener("appinstalled", () => {
    deferredInstallPrompt = null;
    updateInstallButton();
    setFeedback("WebNano installed to your device!");
  });
}

// Native Android/iOS nano: & xrb: deep-link handling via Capacitor App plugin
if (isNativeApp) {
  void CapApp.addListener("resume", enforceAutoLock);
  void CapApp.getLaunchUrl()
    .then((launch) => {
      if (launch?.url) handleDeepLinkUrl(launch.url);
    })
    .catch(() => undefined);

  void CapApp.addListener("appUrlOpen", (event) => {
    if (event?.url) handleDeepLinkUrl(event.url);
  });
}

// Register service worker for offline shell & home screen installability (web only)
if (!isNativeApp && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch(() => {
      // Ignore SW registration failure (e.g. non-secure local origin)
    });
  });
}

render();
