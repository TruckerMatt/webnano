import type { ApprovalDecision, PendingApprovalView } from "../core/protocol";
import { isAutoApproveOrigin } from "../core/permissions";
import { rawToXno, xnoToRaw } from "../core/units";

// Keep MV3 service worker alive while this approval popup is open
// (single retained port, 20s heartbeat, capped exponential backoff reconnect, clean teardown).
const MAX_KEEPALIVE_RETRIES = 10;
let keepalivePort: chrome.runtime.Port | null = null;
let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectAttempts = 0;
let unloading = false;

function clearReconnectTimer() {
  if (reconnectTimer !== null) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function stopKeepalive() {
  unloading = true;
  clearReconnectTimer();
  if (keepaliveTimer !== null) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
  const active = keepalivePort;
  keepalivePort = null;
  try {
    active?.disconnect();
  } catch {
    // Ignore disconnect errors on unload
  }
}

function scheduleReconnect() {
  if (unloading || reconnectTimer !== null) return;
  if (reconnectAttempts >= MAX_KEEPALIVE_RETRIES) {
    stopKeepalive();
    return;
  }
  const delayMs = Math.min(250 * 2 ** reconnectAttempts, 10_000);
  reconnectAttempts += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectKeepalive();
  }, delayMs);
}

function connectKeepalive() {
  if (unloading || keepalivePort) return;
  clearReconnectTimer();
  try {
    const port = chrome.runtime.connect({ name: "webnano-approval-keepalive" });
    keepalivePort = port;
    port.onMessage.addListener(() => {
      // Receiving pong confirms healthy active port; reset backoff.
      reconnectAttempts = 0;
    });
    port.onDisconnect.addListener(() => {
      if (keepalivePort !== port) return;
      keepalivePort = null;
      scheduleReconnect();
    });
    if (keepaliveTimer === null) {
      keepaliveTimer = setInterval(() => {
        if (unloading) return;
        if (!keepalivePort) {
          scheduleReconnect();
          return;
        }
        try {
          keepalivePort.postMessage({ type: "ping" });
        } catch {
          const dead = keepalivePort;
          keepalivePort = null;
          try {
            dead.disconnect();
          } catch {
            // Ignore
          }
          scheduleReconnect();
        }
      }, 20_000);
    }
  } catch {
    // Extension context invalidated or unavailable — stop retrying.
    stopKeepalive();
  }
}

connectKeepalive();
window.addEventListener("pagehide", stopKeepalive);
window.addEventListener("beforeunload", stopKeepalive);

interface UiError extends Error {
  code?: string;
}

function sendUi<T>(action: string, payload?: Record<string, unknown>): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(
      { type: "WEBNANO_UI_REQUEST", action, payload },
      (res?: {
        ok?: boolean;
        result?: T;
        error?: { code?: string; message?: string };
      }) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        if (!res?.ok) {
          const err = new Error(res?.error?.message ?? "Request failed") as UiError;
          err.code = res?.error?.code;
          reject(err);
          return;
        }
        resolve(res.result as T);
      }
    );
  });
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  opts: { className?: string; text?: string; title?: string } = {}
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (opts.className) node.className = opts.className;
  if (opts.text !== undefined) node.textContent = opts.text;
  if (opts.title) node.title = opts.title;
  return node;
}

const root = document.getElementById("root")!;
const params = new URLSearchParams(window.location.search);
const requestId = params.get("id") ?? "";

function clear(node: HTMLElement) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

async function resolveAndClose(decision: ApprovalDecision) {
  await sendUi("resolvePendingRequest", { id: requestId, decision });
  window.close();
}

function renderMissing(message = "This approval request is no longer active.") {
  clear(root);
  const card = el("div", { className: "card" });
  card.appendChild(el("h2", { text: "Request Expired" }));
  card.appendChild(el("p", { className: "muted", text: message }));
  const btn = el("button", { text: "Close", className: "secondary full" });
  btn.onclick = () => window.close();
  card.appendChild(btn);
  root.appendChild(card);
}

function renderApproval(req: PendingApprovalView) {
  clear(root);

  const card = el("div", { className: "card" });
  card.style.textAlign = "center";

  const heading =
    req.kind === "enable"
      ? "Connect Site"
      : req.alreadyConnected
        ? "Approve Payment"
        : "Connect & Approve Payment";
  card.appendChild(el("h2", { text: heading }));

  const pillWrap = el("div");
  pillWrap.style.margin = "8px 0 12px";
  pillWrap.appendChild(el("span", { className: "origin-pill", text: req.origin }));
  card.appendChild(pillWrap);

  if (req.kind === "send" && req.amountRaw && req.to) {
    const exactXno = rawToXno(req.amountRaw);
    card.appendChild(el("div", { className: "muted", text: "Amount to send" }));
    card.appendChild(
      el("div", {
        className: "balance",
        text: `${exactXno} XNO`,
        title: `${req.amountRaw} raw`,
      })
    );
    card.appendChild(el("div", { className: "muted", text: "Recipient" }));
    card.appendChild(el("div", { className: "addr-box mono", text: req.to }));
    if (req.memo) {
      card.appendChild(el("div", { className: "muted", text: "Note" }));
      card.appendChild(el("div", { className: "addr-box", text: req.memo }));
    }
    if (!req.alreadyConnected) {
      card.appendChild(
        el("p", {
          className: "muted",
          text: "Approving also connects this site to view your receiving address.",
        })
      );
    }
  } else {
    card.appendChild(
      el("p", {
        className: "muted",
        text: "Allow this site to view your WebNano receiving address and request payments.",
      })
    );
  }

  if (req.reason === "UNSETTLED_PAYMENT") {
    card.appendChild(
      el("div", {
        className: "warn-banner",
        text: "You have already tried to pay this amount to this recipient, here, on another site or by hand. That payment was reported as failed or unconfirmed, but it may have gone through or can still do so. If you approve, you may pay twice. To be sure, open WebNano, refresh, and look at Recent Activity first.",
      })
    );
  }

  if (req.reason === "TOO_MANY_UNSETTLED") {
    card.appendChild(
      el("div", {
        className: "warn-banner",
        text: 'Many earlier payments failed or are unconfirmed, so nothing more is sent. Open WebNano, refresh, and look at "Payments To Check" first.',
      })
    );
  }

  // Optional auto-approve budget config
  const autoBox = el("div");
  autoBox.style.textAlign = "left";
  autoBox.style.marginTop = "12px";

  const checkRow = el("label", { className: "checkbox-row" });
  const autoCheck = el("input");
  autoCheck.type = "checkbox";
  checkRow.appendChild(autoCheck);
  checkRow.appendChild(
    el("span", { text: "Auto-approve small payments from this site" })
  );
  autoBox.appendChild(checkRow);

  const limitsArea = el("div");
  limitsArea.style.display = "none";
  const grid = el("div", { className: "row" });
  const perTxWrap = el("div");
  perTxWrap.style.flex = "1";
  perTxWrap.appendChild(el("label", { text: "Max per payment (XNO)" }));
  const perTxInput = el("input");
  perTxInput.value = "0.01";
  perTxWrap.appendChild(perTxInput);

  const dailyWrap = el("div");
  dailyWrap.style.flex = "1";
  dailyWrap.appendChild(el("label", { text: "Daily 24h cap (XNO)" }));
  const dailyInput = el("input");
  dailyInput.value = "0.1";
  dailyWrap.appendChild(dailyInput);

  grid.appendChild(perTxWrap);
  grid.appendChild(dailyWrap);
  limitsArea.appendChild(grid);
  autoBox.appendChild(limitsArea);

  autoCheck.onchange = () => {
    limitsArea.style.display = autoCheck.checked ? "block" : "none";
  };
  if (isAutoApproveOrigin(req.origin)) card.appendChild(autoBox);

  // Dynamic unlock section (shown initially if locked OR if auto-lock fired mid-review)
  const unlockBox = el("div");
  unlockBox.style.display = req.walletLocked && req.kind === "send" ? "block" : "none";
  unlockBox.style.marginTop = "12px";
  unlockBox.style.textAlign = "left";
  unlockBox.appendChild(
    el("div", {
      className: "warn-banner",
      text: "Wallet is locked. Enter your password to unlock and send.",
    })
  );
  const unlockPw = el("input");
  unlockPw.type = "password";
  unlockPw.placeholder = "Vault password";
  unlockBox.appendChild(unlockPw);
  card.appendChild(unlockBox);

  const errEl = el("p", { className: "error-msg" });
  card.appendChild(errEl);

  const actions = el("div", { className: "row" });
  actions.style.marginTop = "12px";
  const rejectBtn = el("button", { text: "Reject", className: "danger full" });
  const approveLabel =
    req.kind === "enable"
      ? "Connect"
      : req.alreadyConnected
        ? "Approve & Send"
        : "Connect & Send";
  const approveBtn = el("button", {
    text: approveLabel,
    className: "success full",
  });

  rejectBtn.onclick = async () => {
    rejectBtn.disabled = true;
    approveBtn.disabled = true;
    try {
      await resolveAndClose({ approved: false });
    } catch {
      window.close();
    }
  };

  approveBtn.onclick = async () => {
    errEl.textContent = "";
    approveBtn.disabled = true;
    rejectBtn.disabled = true;
    approveBtn.textContent =
      req.kind === "send" ? "Signing & sending..." : "Connecting...";

    try {
      let autoApproveMaxRaw: string | undefined;
      let dailyBudgetRaw: string | undefined;
      if (autoCheck.checked) {
        const perTx = xnoToRaw(perTxInput.value.trim() || "0");
        const daily = xnoToRaw(dailyInput.value.trim() || "0");
        if (perTx > 0n && daily < perTx) {
          throw new Error("Daily 24h cap must be at least the max per payment.");
        }
        autoApproveMaxRaw = perTx.toString();
        dailyBudgetRaw = daily.toString();
      }

      if (unlockBox.style.display !== "none" && req.kind === "send") {
        if (!unlockPw.value) {
          throw new Error("Enter your wallet password to approve this payment.");
        }
        await sendUi("unlock", { password: unlockPw.value });
        req.walletLocked = false;
      }

      await resolveAndClose({
        approved: true,
        autoApproveMaxRaw,
        dailyBudgetRaw,
      });
    } catch (err) {
      const uiErr = err as UiError;
      if (uiErr.code === "WALLET_LOCKED") {
        req.walletLocked = true;
        unlockBox.style.display = "block";
      }
      errEl.textContent = uiErr.message || "Failed";
      if (uiErr.code === "BROADCAST_AMBIGUOUS" || uiErr.code === "REQUEST_NOT_FOUND") {
        // The request is over: offering Approve again could pay twice.
        approveBtn.remove();
        rejectBtn.textContent = "Close";
        rejectBtn.disabled = false;
        rejectBtn.onclick = () => window.close();
        return;
      }
      approveBtn.textContent = approveLabel;
      approveBtn.disabled = false;
      rejectBtn.disabled = false;
    }
  };

  actions.appendChild(rejectBtn);
  actions.appendChild(approveBtn);
  card.appendChild(actions);
  root.appendChild(card);
}

async function init() {
  if (!requestId) {
    renderMissing();
    return;
  }
  try {
    const req = await sendUi<PendingApprovalView | null>("getPendingRequest", {
      id: requestId,
    });
    if (!req) {
      renderMissing();
      return;
    }
    renderApproval(req);
  } catch (err) {
    renderMissing(
      err instanceof Error ? err.message : "Failed to load approval request."
    );
  }
}

void init();
