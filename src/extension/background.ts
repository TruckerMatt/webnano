import {
  WebNanoController,
  type LocalStoreData,
  type SessionStoreData,
  type StorageAdapter,
} from "../core/controller";
import { generateLocalWork } from "../core/pow";
import {
  WebNanoError,
  type ApprovalDecision,
  type SendParams,
  type WalletSettings,
} from "../core/protocol";
import { HttpNanoWalletRpcClient, type BlockSubtype } from "../core/rpc";
import { isExtensionUiSender, validateProviderSender } from "../core/sender";

let ensuringOffscreen: Promise<void> | null = null;

async function ensureOffscreenDocument(): Promise<void> {
  const offscreenApi = (
    chrome as unknown as {
      offscreen?: {
        createDocument: (opts: {
          url: string;
          reasons: string[];
          justification: string;
        }) => Promise<void>;
      };
    }
  ).offscreen;
  if (!offscreenApi) {
    throw new Error("Chrome offscreen API unavailable");
  }

  const runtimeAny = chrome.runtime as unknown as {
    getContexts?: (filter: {
      contextTypes: string[];
      documentUrls: string[];
    }) => Promise<Array<unknown>>;
  };
  const offscreenUrl = chrome.runtime.getURL("offscreen.html");
  if (typeof runtimeAny.getContexts === "function") {
    const existing = await runtimeAny.getContexts({
      contextTypes: ["OFFSCREEN_DOCUMENT"],
      documentUrls: [offscreenUrl],
    });
    if (existing.length > 0) return;
  }

  if (!ensuringOffscreen) {
    ensuringOffscreen = offscreenApi
      .createDocument({
        url: "offscreen.html",
        reasons: ["WORKERS"],
        justification: "Compute Nano Proof-of-Work locally without remote RPC",
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/single offscreen document|already exists/i.test(msg)) {
          throw err;
        }
      })
      .finally(() => {
        ensuringOffscreen = null;
      });
  }

  await ensuringOffscreen;
}

async function computeExtensionWork(
  hash: string,
  subtype: BlockSubtype
): Promise<string> {
  // Firefox MV3 uses a DOM background page, so nano-pow runs directly.
  if (typeof document !== "undefined") {
    return generateLocalWork(hash, subtype);
  }
  // Chrome MV3 uses a Service Worker; delegate PoW to offscreen.html DOM document.
  await ensureOffscreenDocument();
  const res = (await chrome.runtime.sendMessage({
    type: "WEBNANO_OFFSCREEN_POW",
    hash,
    subtype,
  })) as { ok?: boolean; work?: string; error?: string } | undefined;
  if (!res?.ok || !res.work) {
    throw new Error(res?.error || "Offscreen PoW generation failed");
  }
  return res.work;
}

const AUTO_LOCK_ALARM = "webnano-autolock";
const KEEPALIVE_PORT_NAME = "webnano-approval-keepalive";

// Enforce trusted-context-only access on session storage (defense-in-depth).
try {
  const sessionArea = chrome.storage.session as
    | (chrome.storage.SessionStorageArea & {
        setAccessLevel?: (opts: { accessLevel: string }) => Promise<void>;
      })
    | undefined;
  void sessionArea?.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" });
} catch {
  // Ignore on runtimes that do not implement setAccessLevel
}

// Clear any orphaned pending approval left behind by an earlier SW restart.
void chrome.storage.session?.remove?.("pendingApproval").catch(() => undefined);

// Keep MV3 service worker alive while an approval popup window is open.
const keepalivePorts = new Set<chrome.runtime.Port>();
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== KEEPALIVE_PORT_NAME) return;
  if (!isExtensionUiSender(port.sender ?? {}, chrome.runtime.id, chrome.runtime.getURL(""))) {
    port.disconnect();
    return;
  }
  keepalivePorts.add(port);
  port.onMessage.addListener((msg) => {
    if (msg && typeof msg === "object" && (msg as { type?: string }).type === "ping") {
      try {
        port.postMessage({ type: "pong", ts: Date.now() });
      } catch {
        keepalivePorts.delete(port);
      }
    }
  });
  port.onDisconnect.addListener(() => {
    keepalivePorts.delete(port);
  });
});

const chromeStorage: StorageAdapter = {
  async getLocal<K extends keyof LocalStoreData>(key: K) {
    const res = await chrome.storage.local.get(key);
    return res[key] as LocalStoreData[K];
  },
  async setLocal<K extends keyof LocalStoreData>(
    key: K,
    value: LocalStoreData[K]
  ) {
    await chrome.storage.local.set({ [key]: value });
  },
  async removeLocal(keys: Array<keyof LocalStoreData>) {
    await chrome.storage.local.remove(keys);
  },
  async getSession<K extends keyof SessionStoreData>(key: K) {
    if (chrome.storage.session) {
      const res = await chrome.storage.session.get(key);
      return res[key] as SessionStoreData[K];
    }
    return undefined;
  },
  async setSession<K extends keyof SessionStoreData>(
    key: K,
    value: SessionStoreData[K]
  ) {
    if (chrome.storage.session) {
      await chrome.storage.session.set({ [key]: value });
    }
  },
  async clearSession() {
    if (chrome.storage.session) {
      await chrome.storage.session.clear();
    }
  },
};

const windowIdToRequestId = new Map<number, string>();

function findWindowIdByRequestId(requestId: string): number | undefined {
  for (const [winId, mappedId] of windowIdToRequestId) {
    if (mappedId === requestId) return winId;
  }
  return undefined;
}

const controller = new WebNanoController(chromeStorage, {
  async openApprovalPopup(requestId: string) {
    const url = chrome.runtime.getURL(
      `approve.html?id=${encodeURIComponent(requestId)}`
    );
    const win = await chrome.windows.create({
      url,
      type: "popup",
      width: 410,
      height: 620,
      focused: true,
    });
    if (win?.id !== undefined) {
      windowIdToRequestId.set(win.id, requestId);
    }
  },
  async focusApprovalPopup(requestId: string) {
    const winId = findWindowIdByRequestId(requestId);
    if (winId !== undefined) {
      await chrome.windows.update(winId, { focused: true }).catch(() => undefined);
    }
  },
  async resetAutoLock(minutes: number) {
    await chrome.alarms.clear(AUTO_LOCK_ALARM);
    await chrome.alarms.create(AUTO_LOCK_ALARM, {
      delayInMinutes: Math.max(1, minutes),
    });
  },
  async clearAutoLock() {
    await chrome.alarms.clear(AUTO_LOCK_ALARM);
  },
  createRpc(rpcUrl: string) {
    return new HttpNanoWalletRpcClient(rpcUrl, {
      localWorkGenerate: computeExtensionWork,
    });
  },
});

chrome.windows.onRemoved.addListener((windowId) => {
  const reqId = windowIdToRequestId.get(windowId);
  if (!reqId) return;
  windowIdToRequestId.delete(windowId);
  controller.rejectPendingById(reqId, "Approval popup closed by user");
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === AUTO_LOCK_ALARM) {
    void controller.lock();
  }
});

function serializeError(err: unknown): { code: string; message: string } {
  if (err instanceof WebNanoError) {
    return err.toJSON();
  }
  return {
    code: "INTERNAL_ERROR",
    message: err instanceof Error ? err.message : "Unknown error",
  };
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== "object") return false;

  // The content script asks this when a payment request got no answer.
  if (message.type === "WEBNANO_SEND_OUTCOME") {
    const origin = validateProviderSender(sender, chrome.runtime.id);
    if (!origin) return false;
    void controller
      .findSendOutcome(origin, message.requestId)
      .then((found) => sendResponse(found?.toJSON() ?? null))
      .catch(() => sendResponse(null));
    return true;
  }

  // Website-facing requests from top-level frame content script ONLY
  if (message.type === "WEBNANO_PROVIDER_REQUEST") {
    const origin = validateProviderSender(sender, chrome.runtime.id);
    if (!origin) {
      sendResponse({
        ok: false,
        error: {
          code: "INVALID_ORIGIN",
          message: "WebNano is only available in top-level non-opaque http(s) pages",
        },
      });
      return false;
    }

    void controller
      .handleProviderRequest(
        origin,
        String(message.method),
        message.params,
        typeof message.requestId === "string" ? message.requestId.slice(0, 64) : undefined
      )
      .then((result) => sendResponse({ ok: true, result }))
      .catch((err) => sendResponse({ ok: false, error: serializeError(err) }));
    return true;
  }

  // Internal extension UI requests (popup.html / approve.html ONLY)
  if (message.type === "WEBNANO_UI_REQUEST") {
    if (!isExtensionUiSender(sender, chrome.runtime.id, chrome.runtime.getURL(""))) {
      sendResponse({
        ok: false,
        error: { code: "FORBIDDEN", message: "Unauthorized UI caller" },
      });
      return false;
    }

    const action = String(message.action);
    const payload = (message.payload ?? {}) as Record<string, unknown>;

    const handleUi = async (): Promise<unknown> => {
      switch (action) {
        case "getState":
          return controller.getState();
        case "createWallet":
          return controller.createWallet(String(payload.password ?? ""));
        case "importMnemonic":
          return controller.importMnemonic(
            String(payload.mnemonic ?? ""),
            String(payload.password ?? "")
          );
        case "importSeed":
          return controller.importSeed(
            String(payload.seed ?? ""),
            String(payload.password ?? "")
          );
        case "unlock":
          return controller.unlock(String(payload.password ?? ""));
        case "lock":
          await controller.lock();
          return { ok: true };
        case "exportMnemonic":
          return controller.exportMnemonic(String(payload.password ?? ""));
        case "changePassword":
          await controller.changePassword(
            String(payload.currentPassword ?? ""),
            String(payload.newPassword ?? "")
          );
          return { ok: true };
        case "resetWallet":
          await controller.resetWallet(String(payload.confirmation ?? ""));
          return { ok: true };
        case "refreshBalance":
          return controller.refreshBalance();
        case "receivePending":
          return controller.receivePending();
        case "manualSend":
          return controller.manualSend(
            payload as unknown as SendParams,
            Array.isArray(payload.warned) ? payload.warned.map(String) : []
          );
        case "acknowledgeSends":
          await controller.acknowledgeSends(
            Array.isArray(payload.ids) ? payload.ids.map(String) : []
          );
          return { ok: true };
        case "updateOriginPermission":
          return controller.updateOriginPermission(String(payload.origin ?? ""), {
            autoApproveMaxRaw: String(payload.autoApproveMaxRaw ?? "0"),
            dailyBudgetRaw: String(payload.dailyBudgetRaw ?? "0"),
          });
        case "revokeOrigin":
          await controller.revokeOrigin(String(payload.origin ?? ""));
          return { ok: true };
        case "updateSettings":
          return controller.updateSettings(payload as Partial<WalletSettings>);
        case "getPendingRequest":
          return controller.getPendingRequest(String(payload.id ?? ""));
        case "resolvePendingRequest": {
          const reqId = String(payload.id ?? "");
          const res = await controller.resolvePendingRequest(
            reqId,
            payload.decision as ApprovalDecision
          );
          const winId = findWindowIdByRequestId(reqId);
          if (winId !== undefined) windowIdToRequestId.delete(winId);
          return res;
        }
        default:
          throw new WebNanoError(
            "UNKNOWN_ACTION",
            `Unknown UI action: ${action}`
          );
      }
    };

    void handleUi()
      .then((result) => sendResponse({ ok: true, result }))
      .catch((err) => sendResponse({ ok: false, error: serializeError(err) }));
    return true;
  }

  return false;
});
