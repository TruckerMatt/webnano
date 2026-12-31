import { renderSVG } from "uqr";
import { isAutoApproveOrigin } from "../core/permissions";
import {
  POCKET_CHANGE_WARNING_XNO,
  type BalanceInfo,
  type PublicWalletState,
} from "../core/protocol";
import { formatXnoDisplay, rawToXno, xnoToRaw } from "../core/units";

function sendUi<T>(action: string, payload?: Record<string, unknown>): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(
      { type: "WEBNANO_UI_REQUEST", action, payload },
      (res?: { ok?: boolean; result?: T; error?: { message?: string; code?: string; hash?: string } }) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        if (!res?.ok) {
          const { message = "Request failed", code, hash } = res?.error ?? {};
          reject(Object.assign(new Error(message), { code, hash }));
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
const lockBtn = document.getElementById("lock-btn") as HTMLButtonElement;

let activeTab: "home" | "send" | "sites" | "settings" = "home";
let showQr = false;
let currentState: PublicWalletState | null = null;
let lastMnemonicBackup: string | null = null;
let feedbackMsg = "";
let feedbackIsError = false;
let renderSeq = 0;

function setFeedback(msg: string, isError = false) {
  feedbackMsg = msg;
  feedbackIsError = isError;
}

function clear(node: HTMLElement) {
  while (node.firstChild) node.removeChild(node.firstChild);
}

lockBtn.onclick = async () => {
  try {
    await sendUi("lock");
    lastMnemonicBackup = null;
    setFeedback("");
    await loadAndRender();
  } catch (err) {
    setFeedback(err instanceof Error ? err.message : "Failed to lock", true);
    await loadAndRender().catch(() => undefined);
  }
};

function renderOnboarding() {
  lockBtn.style.display = "none";
  clear(root);

  const card = el("div", { className: "card" });
  card.appendChild(el("h2", { text: "Pocket-Change Nano Wallet" }));
  card.appendChild(
    el("p", {
      className: "muted",
      text: "Lightweight spending wallet for 1-click desktop micropayments via window.nano. Keep only small amounts here.",
    })
  );

  const modeRow = el("div", { className: "row" });
  modeRow.style.margin = "10px 0";
  const createBtn = el("button", { text: "Create New", className: "full" });
  const importBtn = el("button", {
    text: "Import Phrase / Seed",
    className: "secondary full",
  });
  modeRow.appendChild(createBtn);
  modeRow.appendChild(importBtn);
  card.appendChild(modeRow);

  const formArea = el("div");
  const statusEl = el("p", { className: "error-msg" });

  const renderForm = (mode: "create" | "import") => {
    clear(formArea);
    statusEl.textContent = "";
    let importInput: HTMLTextAreaElement | null = null;
    if (mode === "import") {
      formArea.appendChild(
        el("label", { text: "BIP39 recovery phrase or 64/128-char hex seed" })
      );
      importInput = el("textarea");
      importInput.placeholder = "word1 word2 ... or hex seed";
      formArea.appendChild(importInput);
    }
    formArea.appendChild(el("label", { text: "Vault Password (min 8 chars)" }));
    const pw = el("input");
    pw.type = "password";
    pw.autocomplete = "new-password";
    formArea.appendChild(pw);

    formArea.appendChild(el("label", { text: "Confirm Password" }));
    const pw2 = el("input");
    pw2.type = "password";
    pw2.autocomplete = "new-password";
    formArea.appendChild(pw2);

    const submit = el("button", {
      text: mode === "create" ? "Create Encrypted Wallet" : "Import Wallet",
      className: "success full",
    });
    submit.style.marginTop = "10px";
    submit.onclick = async () => {
      statusEl.textContent = "";
      if (pw.value.length < 8) {
        statusEl.textContent = "Password must be at least 8 characters.";
        return;
      }
      if (pw.value !== pw2.value) {
        statusEl.textContent = "Passwords do not match.";
        return;
      }
      submit.disabled = true;
      try {
        if (mode === "create") {
          const res = await sendUi<{ address: string; mnemonic: string }>(
            "createWallet",
            { password: pw.value }
          );
          lastMnemonicBackup = res.mnemonic;
        } else {
          const val = (importInput?.value ?? "").trim();
          if (/^[0-9a-fA-F]{64}$|^[0-9a-fA-F]{128}$/.test(val)) {
            await sendUi("importSeed", { seed: val, password: pw.value });
          } else {
            await sendUi("importMnemonic", { mnemonic: val, password: pw.value });
          }
        }
        await loadAndRender();
      } catch (err) {
        statusEl.textContent = err instanceof Error ? err.message : "Failed";
      } finally {
        submit.disabled = false;
      }
    };
    formArea.appendChild(submit);
  };

  createBtn.onclick = () => renderForm("create");
  importBtn.onclick = () => renderForm("import");
  renderForm("create");

  card.appendChild(formArea);
  card.appendChild(statusEl);
  root.appendChild(card);
}

/** Deleting the vault, for the settings tab and for users who cannot unlock any more. */
function buildResetCard(): HTMLElement {
  const card = el("div", { className: "card" });
  card.appendChild(el("h3", { text: "Delete Wallet From This Browser" }));
  card.appendChild(
    el("div", {
      className: "warn-banner",
      text: "Without your recovery phrase or seed the funds are lost for good. Nobody can restore them. Your password does not help after deletion.",
    })
  );
  card.appendChild(
    el("label", { text: "I have my recovery phrase. Type DELETE to confirm" })
  );
  const confirmInput = el("input");
  confirmInput.autocomplete = "off";
  card.appendChild(confirmInput);
  const btn = el("button", { text: "Delete Wallet", className: "danger full" });
  btn.style.marginTop = "8px";
  btn.disabled = true;
  confirmInput.oninput = () => {
    btn.disabled = confirmInput.value !== "DELETE";
  };
  btn.onclick = async () => {
    btn.disabled = true;
    try {
      await sendUi("resetWallet", { confirmation: confirmInput.value });
      lastMnemonicBackup = null;
      activeTab = "home";
      setFeedback("");
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : "Delete failed", true);
    }
    await loadAndRender();
  };
  card.appendChild(btn);
  return card;
}

function buildPasswordCard(): HTMLElement {
  const card = el("div", { className: "card" });
  card.appendChild(el("h3", { text: "Change Password" }));
  const inputs = ["Current Password", "New Password (min 8 chars)", "Confirm New Password"].map(
    (label, i) => {
      card.appendChild(el("label", { text: label }));
      const input = el("input");
      input.type = "password";
      input.autocomplete = i === 0 ? "current-password" : "new-password";
      card.appendChild(input);
      return input;
    }
  );
  const status = el("p", { className: "error-msg" });
  const btn = el("button", { text: "Change Password", className: "secondary full" });
  btn.style.marginTop = "8px";
  btn.onclick = async () => {
    const [current, next, again] = inputs.map((i) => i.value);
    if (next !== again) {
      status.textContent = "New passwords do not match.";
      return;
    }
    btn.disabled = true;
    try {
      await sendUi("changePassword", { currentPassword: current, newPassword: next });
      setFeedback("Password changed.");
      await loadAndRender();
    } catch (err) {
      status.textContent = err instanceof Error ? err.message : "Password change failed";
      btn.disabled = false;
    }
  };
  card.appendChild(btn);
  card.appendChild(status);
  return card;
}

function renderUnlock(state: PublicWalletState) {
  lockBtn.style.display = "none";
  clear(root);

  const card = el("div", { className: "card" });
  card.appendChild(el("h2", { text: "Unlock WebNano" }));
  if (state.address) {
    card.appendChild(el("div", { className: "addr-box mono", text: state.address }));
  }

  const form = el("form");
  form.appendChild(el("label", { text: "Vault Password" }));
  const pw = el("input");
  pw.type = "password";
  pw.autocomplete = "current-password";
  form.appendChild(pw);

  const errEl = el("p", { className: "error-msg" });
  const btn = el("button", { text: "Unlock", className: "full" });
  btn.type = "submit";
  btn.style.marginTop = "10px";
  form.appendChild(btn);

  form.onsubmit = async (e) => {
    e.preventDefault();
    errEl.textContent = "";
    btn.disabled = true;
    try {
      await sendUi("unlock", { password: pw.value });
      await loadAndRender(true);
    } catch (err) {
      errEl.textContent = err instanceof Error ? err.message : "Incorrect password";
    } finally {
      btn.disabled = false;
    }
  };

  card.appendChild(form);
  card.appendChild(errEl);
  root.appendChild(card);

  const forgot = el("button", { text: "Forgot password?", className: "secondary full" });
  forgot.onclick = () => forgot.replaceWith(buildResetCard());
  root.appendChild(forgot);
}

function renderBackupBanner() {
  if (!lastMnemonicBackup) return;
  const card = el("div", { className: "card" });
  card.style.borderColor = "rgba(251, 191, 36, 0.5)";
  card.appendChild(el("h3", { text: "Save Your Recovery Phrase" }));
  card.appendChild(
    el("p", {
      className: "muted",
      text: "Back up these 24 words offline. Anyone with them controls this wallet.",
    })
  );
  card.appendChild(
    el("div", { className: "addr-box mono", text: lastMnemonicBackup })
  );
  const doneBtn = el("button", {
    text: "I Saved It",
    className: "secondary full",
  });
  doneBtn.onclick = () => {
    lastMnemonicBackup = null;
    renderDashboard(currentState!);
  };
  card.appendChild(doneBtn);
  root.appendChild(card);
}

function renderHomeTab(state: PublicWalletState) {
  const bal = state.cachedBalance;
  const confirmedRaw = BigInt(bal?.confirmedRaw ?? "0");
  const pendingRaw = BigInt(bal?.pendingRaw ?? "0");

  if (confirmedRaw > xnoToRaw(POCKET_CHANGE_WARNING_XNO)) {
    root.appendChild(
      el("div", {
        className: "warn-banner",
        text: `High balance for a hot browser wallet (>${POCKET_CHANGE_WARNING_XNO} XNO). Consider keeping only pocket change here.`,
      })
    );
  }

  const card = el("div", { className: "card" });
  card.style.textAlign = "center";
  card.appendChild(el("div", { className: "muted", text: "Available Balance" }));
  card.appendChild(
    el("div", {
      className: "balance",
      text: `${formatXnoDisplay(confirmedRaw)} XNO`,
      title: `${confirmedRaw.toString()} raw`,
    })
  );

  if (pendingRaw > 0n) {
    const pendRow = el("div", {
      className: "muted",
      text: `Pending: +${formatXnoDisplay(pendingRaw)} XNO (${bal?.pendingCount ?? 0})`,
    });
    pendRow.style.marginTop = "4px";
    card.appendChild(pendRow);
  }

  const addr = state.address ?? "";
  card.appendChild(el("div", { className: "addr-box mono", text: addr }));

  if (showQr && addr) {
    const qrWrap = el("div", { className: "qr-wrap" });
    const svg = renderSVG(`nano:${addr}`, {
      ecc: "M",
      border: 2,
      pixelSize: 5,
      whiteColor: "#ffffff",
      blackColor: "#0a0e14",
    });
    const img = document.createElement("img");
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    img.alt = "Fund WebNano QR code";
    img.width = 150;
    img.height = 150;
    img.style.display = "block";
    qrWrap.appendChild(img);
    card.appendChild(qrWrap);
  }

  const row = el("div", { className: "row-wrap" });
  row.style.justifyContent = "center";

  const copyBtn = el("button", { text: "Copy Address", className: "secondary sm" });
  copyBtn.onclick = async () => {
    try {
      await navigator.clipboard.writeText(addr);
      copyBtn.textContent = "Copied!";
      setTimeout(() => (copyBtn.textContent = "Copy Address"), 1200);
    } catch {
      copyBtn.textContent = "Copy failed";
    }
  };

  const qrBtn = el("button", {
    text: showQr ? "Hide QR" : "Show QR",
    className: "secondary sm",
  });
  qrBtn.onclick = () => {
    showQr = !showQr;
    renderDashboard(state);
  };

  const refreshBtn = el("button", { text: "Refresh", className: "secondary sm" });
  refreshBtn.onclick = async () => {
    refreshBtn.disabled = true;
    try {
      await sendUi<BalanceInfo>("refreshBalance");
      setFeedback("Balance updated.");
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : "Refresh failed", true);
    } finally {
      await loadAndRender();
    }
  };

  const receiveBtn = el("button", {
    text: pendingRaw > 0n ? `Receive (${bal?.pendingCount})` : "Receive Pending",
    className: pendingRaw > 0n ? "success sm" : "sm",
  });
  receiveBtn.onclick = async () => {
    receiveBtn.disabled = true;
    try {
      const res = await sendUi<{
        receivedCount: number;
        totalReceivedRaw: string;
        hasMore?: boolean;
        error?: string;
      }>("receivePending");
      if (res.receivedCount > 0) {
        const suffix = res.error
          ? ` (stopped early: ${res.error})`
          : res.hasMore
            ? " (more pending — click Receive again)"
            : "";
        setFeedback(
          `Received ${formatXnoDisplay(res.totalReceivedRaw)} XNO (${res.receivedCount} block${res.receivedCount === 1 ? "" : "s"})${suffix}.`,
          Boolean(res.error)
        );
      } else {
        setFeedback("No pending blocks to receive.");
      }
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : "Receive failed", true);
    } finally {
      await loadAndRender();
    }
  };

  row.appendChild(copyBtn);
  row.appendChild(qrBtn);
  row.appendChild(refreshBtn);
  row.appendChild(receiveBtn);
  card.appendChild(row);
  root.appendChild(card);

  // Payments To Check
  const open = state.activity.filter((e) => (e.unsettled || e.late) && !e.acknowledged);
  if (open.length > 0) {
    const gotIt = (text: string, ids: string[]) => {
      const button = el("button", { text, className: "secondary sm" });
      button.onclick = async () => {
        button.disabled = true;
        try {
          await sendUi("acknowledgeSends", { ids });
        } catch (err) {
          setFeedback(err instanceof Error ? err.message : "Could not be saved", true);
        }
        await loadAndRender();
      };
      return button;
    };
    const checkCard = el("div", { className: "card" });
    checkCard.appendChild(el("h3", { text: "Payments To Check" }));
    checkCard.appendChild(
      el("p", {
        className: "muted",
        text: "Refresh to check again. Got It only stops the warning before you pay the same again: it does not cancel a payment, and one that is not confirmed can still go through later.",
      })
    );
    const list = el("div");
    list.style.maxHeight = "220px";
    list.style.overflowY = "auto";
    for (const item of open) {
      const div = el("div", { className: "list-item" });
      const top = el("div", { className: "space-between" });
      top.appendChild(el("span", { text: `${formatXnoDisplay(item.amountRaw)} XNO` }));
      top.appendChild(gotIt("Got It", [item.id]));
      div.appendChild(top);
      div.appendChild(
        el("div", {
          className: "muted",
          text: item.late
            ? "Went through after all"
            : item.rejected
              ? "Rejected, but can still go through"
              : "Unconfirmed, may have been paid",
        })
      );
      div.appendChild(
        el("div", {
          className: "muted mono",
          text: `${item.origin ? `${item.origin} · ` : ""}${item.hash.slice(0, 16)}…`,
          title: `To ${item.counterparty ?? "?"}\nBlock ${item.hash}`,
        })
      );
      list.appendChild(div);
    }
    checkCard.appendChild(list);
    if (open.length > 1) {
      checkCard.appendChild(gotIt(`Got It For All ${open.length}`, open.map((e) => e.id)));
    }
    root.appendChild(checkCard);
  }

  // Recent Activity
  const actCard = el("div", { className: "card" });
  actCard.appendChild(el("h3", { text: "Recent Activity" }));
  if (state.activity.length === 0) {
    actCard.appendChild(el("p", { className: "muted", text: "No transactions yet." }));
  } else {
    for (const item of state.activity.slice(0, 8)) {
      const div = el("div", { className: "list-item" });
      const top = el("div", { className: "space-between" });
      const left = el("span", {
        text: `${item.type === "receive" ? "Received" : item.rejected ? "Rejected" : "Sent"} ${formatXnoDisplay(item.amountRaw)} XNO`,
      });
      left.style.fontWeight = "600";
      top.appendChild(left);
      if (item.unsettled) {
        top.appendChild(
          el("span", {
            className: "badge",
            text: item.rejected ? "MAY STILL GO THROUGH" : "UNCONFIRMED",
            title: item.rejected
              ? `The network said no, but a node that kept this payment can still publish it.\n${item.hash}`
              : `This payment may have been made. Refresh to check again.\n${item.hash}`,
          })
        );
      } else if (item.late) {
        top.appendChild(
          el("span", {
            className: "badge",
            text: "WENT THROUGH LATE",
            title: `This payment was made, although the wallet first said otherwise.\n${item.hash}`,
          })
        );
      } else if (item.autoApproved) {
        top.appendChild(el("span", { className: "badge auto", text: "AUTO" }));
      } else if (item.origin) {
        top.appendChild(el("span", { className: "badge", text: "SITE" }));
      }
      div.appendChild(top);
      div.appendChild(
        el("div", {
          className: "muted mono",
          text: item.origin
            ? `${item.origin} · ${item.hash.slice(0, 12)}…`
            : `${item.hash.slice(0, 20)}…`,
        })
      );
      actCard.appendChild(div);
    }
  }
  root.appendChild(actCard);
}

function renderSendTab() {
  const card = el("div", { className: "card" });
  card.appendChild(el("h3", { text: "Send Nano (XNO)" }));

  const form = el("form");
  form.appendChild(el("label", { text: "Recipient Address" }));
  const toInput = el("input");
  toInput.placeholder = "nano_...";
  form.appendChild(toInput);

  form.appendChild(el("label", { text: "Amount (XNO)" }));
  const amtInput = el("input");
  amtInput.placeholder = "0.001";
  form.appendChild(amtInput);

  form.appendChild(el("label", { text: "Local Note (optional)" }));
  const memoInput = el("input");
  memoInput.placeholder = "Coffee, API credit, etc.";
  form.appendChild(memoInput);

  const btn = el("button", { text: "Send XNO", className: "success full" });
  btn.type = "submit";
  btn.style.marginTop = "12px";
  const warning = el("p", { className: "muted" });
  form.appendChild(warning);
  form.appendChild(btn);

  // Sends the user was warned about, for the payment that the warning was about.
  let warned: string[] = [];
  toInput.oninput = amtInput.oninput = () => {
    warned = [];
    btn.textContent = "Send XNO";
  };

  form.onsubmit = async (e) => {
    e.preventDefault();
    btn.disabled = true;
    try {
      const res = await sendUi<{ hash: string }>("manualSend", {
        warned,
        to: toInput.value.trim(),
        amountXno: amtInput.value.trim(),
        memo: memoInput.value.trim() || undefined,
      });
      setFeedback(`Sent! Hash: ${res.hash.slice(0, 16)}…`);
      activeTab = "home";
    } catch (err) {
      const { code, hash, message } = err as { code?: string; hash?: string; message?: string };
      if (code === "UNSETTLED_PAYMENT" && hash) {
        // Keep the form, so that paying anyway is one deliberate click.
        warned.push(hash);
        warning.textContent = message ?? "";
        btn.textContent = "Pay Again Anyway";
        btn.disabled = false;
        return;
      }
      setFeedback(err instanceof Error ? err.message : "Send failed", true);
    }
    await loadAndRender();
  };

  card.appendChild(form);
  root.appendChild(card);
}

function renderSitesTab(state: PublicWalletState) {
  const card = el("div", { className: "card" });
  card.appendChild(el("h3", { text: "Connected Sites & Auto-Approve" }));
  card.appendChild(
    el("p", {
      className: "muted",
      text: "Set per-transaction and 24-hour daily auto-approve caps in XNO (0 = always ask).",
    })
  );

  if (state.permissions.length === 0) {
    card.appendChild(
      el("p", { className: "muted", text: "No sites connected yet." })
    );
  } else {
    for (const perm of state.permissions) {
      const item = el("div", { className: "list-item" });
      const head = el("div", { className: "space-between" });
      head.appendChild(el("span", { className: "mono", text: perm.origin }));
      const revokeBtn = el("button", { text: "Revoke", className: "danger sm" });
      revokeBtn.onclick = async () => {
        try {
          await sendUi("revokeOrigin", { origin: perm.origin });
          setFeedback(`Revoked ${perm.origin}`);
        } catch (err) {
          setFeedback(err instanceof Error ? err.message : "Revoke failed", true);
        } finally {
          await loadAndRender().catch(() => undefined);
        }
      };
      head.appendChild(revokeBtn);
      item.appendChild(head);

      const grid = el("div", { className: "row" });
      grid.style.marginTop = "6px";
      const perTx = el("input");
      perTx.value = rawToXno(perm.autoApproveMaxRaw);
      perTx.title = "Max XNO per auto-approved payment";
      const daily = el("input");
      daily.value = rawToXno(perm.dailyBudgetRaw);
      daily.title = "Max XNO per rolling 24h";
      const saveBtn = el("button", { text: "Save", className: "secondary sm" });
      saveBtn.onclick = async () => {
        try {
          await sendUi("updateOriginPermission", {
            origin: perm.origin,
            autoApproveMaxRaw: xnoToRaw(perTx.value || "0").toString(),
            dailyBudgetRaw: xnoToRaw(daily.value || "0").toString(),
          });
          setFeedback(`Saved limits for ${perm.origin}`);
        } catch (err) {
          setFeedback(err instanceof Error ? err.message : "Invalid limit", true);
        } finally {
          await loadAndRender();
        }
      };

      const perTxWrap = el("div");
      perTxWrap.style.flex = "1";
      perTxWrap.appendChild(el("label", { text: "Per-tx XNO" }));
      perTxWrap.appendChild(perTx);

      const dailyWrap = el("div");
      dailyWrap.style.flex = "1";
      dailyWrap.appendChild(el("label", { text: "24h Cap XNO" }));
      dailyWrap.appendChild(daily);

      grid.appendChild(perTxWrap);
      grid.appendChild(dailyWrap);
      grid.appendChild(saveBtn);
      if (isAutoApproveOrigin(perm.origin)) {
        item.appendChild(grid);
      } else {
        item.appendChild(
          el("p", {
            className: "muted",
            text: "Always asks: auto-approve needs an https:// site.",
          })
        );
      }
      card.appendChild(item);
    }
  }
  root.appendChild(card);
}

function renderSettingsTab(state: PublicWalletState) {
  const card = el("div", { className: "card" });
  card.appendChild(el("h3", { text: "Settings" }));

  card.appendChild(el("label", { text: "Nano RPC URL" }));
  const rpcInput = el("input");
  rpcInput.value = state.settings.rpcUrl;
  card.appendChild(rpcInput);

  card.appendChild(el("label", { text: "Representative for a new account (an opened account keeps its own)" }));
  const repInput = el("input");
  repInput.value = state.settings.defaultRepresentative;
  card.appendChild(repInput);

  card.appendChild(el("label", { text: "Auto-Lock (minutes)" }));
  const lockInput = el("input");
  lockInput.type = "number";
  lockInput.min = "1";
  lockInput.max = "1440";
  lockInput.value = String(state.settings.autoLockMinutes);
  card.appendChild(lockInput);

  const saveBtn = el("button", { text: "Save Settings", className: "full" });
  saveBtn.style.marginTop = "10px";
  const BUILT_IN_RPC_ORIGINS = new Set([
    "https://rainstorm.city/*",
    "https://app.natrium.io/*",
    "https://rpc.nano.to/*",
  ]);

  saveBtn.onclick = async () => {
    try {
      const nextRpc = rpcInput.value.trim();
      const parts = nextRpc
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      if (parts.length === 0) {
        throw new Error("Please enter at least one RPC URL.");
      }

      const missingOrigins: string[] = [];
      for (const part of parts) {
        const parsedRpc = new URL(part);
        // Chrome MV3 match patterns forbid port numbers — use protocol + hostname.
        const originPattern = `${parsedRpc.protocol}//${parsedRpc.hostname}/*`;
        if (
          !BUILT_IN_RPC_ORIGINS.has(originPattern) &&
          !missingOrigins.includes(originPattern)
        ) {
          missingOrigins.push(originPattern);
        }
      }

      if (
        missingOrigins.length > 0 &&
        typeof chrome.permissions?.request === "function"
      ) {
        const granted = await chrome.permissions.request({
          origins: missingOrigins,
        });
        if (!granted) {
          setFeedback("Host permission denied for custom RPC URL(s).", true);
          await loadAndRender();
          return;
        }
      }
      await sendUi("updateSettings", {
        rpcUrl: nextRpc,
        defaultRepresentative: repInput.value.trim(),
        autoLockMinutes: Number(lockInput.value) || 15,
      });
      setFeedback("Settings saved.");
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : "Save failed", true);
    } finally {
      await loadAndRender().catch(() => undefined);
    }
  };
  card.appendChild(saveBtn);
  root.appendChild(card);

  // Backup Phrase Reveal
  const backupCard = el("div", { className: "card" });
  backupCard.appendChild(el("h3", { text: "Backup Recovery Phrase" }));
  backupCard.appendChild(el("label", { text: "Enter Password to Reveal" }));
  const pw = el("input");
  pw.type = "password";
  backupCard.appendChild(pw);
  const revealOut = el("div", { className: "addr-box mono" });
  revealOut.style.display = "none";
  const revealBtn = el("button", {
    text: "Reveal Phrase / Seed",
    className: "secondary full",
  });
  revealBtn.style.marginTop = "8px";
  revealBtn.onclick = async () => {
    try {
      const res = await sendUi<{ mnemonic?: string; seed: string }>(
        "exportMnemonic",
        { password: pw.value }
      );
      revealOut.textContent = res.mnemonic ?? `Seed: ${res.seed}`;
      revealOut.style.display = "block";
      pw.value = "";
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : "Wrong password", true);
      await loadAndRender();
    }
  };
  backupCard.appendChild(revealBtn);
  backupCard.appendChild(revealOut);
  root.appendChild(backupCard);
  root.appendChild(buildPasswordCard());
  root.appendChild(buildResetCard());
}

function renderDashboard(state: PublicWalletState) {
  lockBtn.style.display = "inline-block";
  clear(root);

  renderBackupBanner();

  const tabs = el("div", { className: "tabs" });
  const defs: Array<{ id: typeof activeTab; label: string }> = [
    { id: "home", label: "Wallet" },
    { id: "send", label: "Send" },
    { id: "sites", label: "Sites" },
    { id: "settings", label: "Settings" },
  ];
  for (const d of defs) {
    const t = el("button", {
      className: d.id === activeTab ? "tab active" : "tab",
      text: d.label,
    });
    t.onclick = () => {
      activeTab = d.id;
      setFeedback("");
      renderDashboard(state);
    };
    tabs.appendChild(t);
  }
  root.appendChild(tabs);

  if (feedbackMsg) {
    root.appendChild(
      el("p", {
        className: feedbackIsError ? "error-msg" : "ok-msg",
        text: feedbackMsg,
      })
    );
  }

  if (activeTab === "home") renderHomeTab(state);
  else if (activeTab === "send") renderSendTab();
  else if (activeTab === "sites") renderSitesTab(state);
  else renderSettingsTab(state);
}

async function loadAndRender(autoRefresh = false) {
  const seq = ++renderSeq;
  try {
    currentState = await sendUi<PublicWalletState>("getState");
  } catch (err) {
    clear(root);
    root.appendChild(
      el("p", {
        className: "error-msg",
        text: err instanceof Error ? err.message : "Failed to load wallet state",
      })
    );
    return;
  }
  if (!currentState.hasWallet) {
    renderOnboarding();
    return;
  }
  if (!currentState.unlocked) {
    renderUnlock(currentState);
    return;
  }
  renderDashboard(currentState);
  if (autoRefresh) {
    sendUi<BalanceInfo>("refreshBalance")
      .then((bal) => {
        // Only re-render if state wasn't locked/changed and user is still on Wallet tab.
        if (seq !== renderSeq || !currentState?.unlocked || activeTab !== "home") {
          return;
        }
        currentState.cachedBalance = bal;
        renderDashboard(currentState);
      })
      .catch(() => undefined);
  }
}

void loadAndRender(true).catch(() => undefined);
