import { describe, it, expect } from "vitest";
import {
  WebNanoController,
  type LocalStoreData,
  type SessionStoreData,
  type StorageAdapter,
} from "../src/core/controller";
import { MockNanoWalletRpcClient } from "../src/core/rpc";
import { xnoToRaw } from "../src/core/units";
import { type DerivedAccount } from "../src/core/vault";

const MERCHANT =
  "nano_1b5ggqf3bue5urkm3k6xh9a5iwz6jsqi5d8kd3br5h1gomrmbjofn4a7e11d";

function createMemoryStorage() {
  const local = new Map<string, unknown>();
  const session = new Map<string, unknown>();
  const adapter: StorageAdapter = {
    async getLocal<K extends keyof LocalStoreData>(k: K) {
      return local.get(k) as LocalStoreData[K];
    },
    async setLocal<K extends keyof LocalStoreData>(k: K, v: LocalStoreData[K]) {
      local.set(k, v);
    },
    async removeLocal(keys) {
      for (const k of keys) local.delete(k);
    },
    async getSession<K extends keyof SessionStoreData>(k: K) {
      return session.get(k) as SessionStoreData[K];
    },
    async setSession<K extends keyof SessionStoreData>(k: K, v: SessionStoreData[K]) {
      session.set(k, v);
    },
    async clearSession() {
      session.clear();
    },
  };
  return { adapter, local, session };
}

describe("WebNanoController", () => {
  it("never stores mnemonic/seed in session storage and blocks concurrent auto-approve daily budget bypass", async () => {
    const rpc = new MockNanoWalletRpcClient();
    rpc.setWorkDelayMs(10);
    const { adapter, session } = createMemoryStorage();

    let autoLockResets = 0;
    const controller = new WebNanoController(adapter, {
      createRpc: () => rpc,
      pbkdf2Iterations: 500,
      minPbkdf2Iterations: 500,
      resetAutoLock: async () => {
        autoLockResets += 1;
      },
      openApprovalPopup: async () => {
        throw new Error("Should not open popup for 1st auto-approved send");
      },
    });

    const { address } = await controller.createWallet("password123");
    const unlockedAcct = (await adapter.getSession("unlockedAccount")) as DerivedAccount;
    rpc.seedAccount(address, {
      balanceRaw: xnoToRaw("1"),
      privateKey: unlockedAcct.privateKey,
    });
    const resetsAfterCreate = autoLockResets;

    // Session storage must NOT contain mnemonic or seed!
    const sessionDump = JSON.stringify(Array.from(session.entries()));
    expect(sessionDump).not.toContain("mnemonic");
    expect(sessionDump).not.toContain('"seed"');

    // Grant auto-approve: max 0.01 XNO per tx, 0.01 XNO daily cap
    await controller.updateOriginPermission("https://race.example", {
      autoApproveMaxRaw: xnoToRaw("0.01").toString(),
      dailyBudgetRaw: xnoToRaw("0.01").toString(),
    });

    // Fire 5 concurrent sends for 0.01 XNO each — ONLY 1 may auto-approve!
    const outcomes = await Promise.allSettled(
      Array.from({ length: 5 }, () =>
        controller.handleProviderRequest("https://race.example", "send", {
          to: MERCHANT,
          amountXno: "0.01",
        })
      )
    );

    const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
    const rejected = outcomes.filter((o) => o.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(4);
    expect(rpc.processedBlocks).toHaveLength(1);
    // Auto-approved send must NOT reset the auto-lock timer!
    expect(autoLockResets).toBe(resetsAfterCreate);
  });

  it("prevents stale permission writeback, enforces single-flight approval, and validates settings/budgets", async () => {
    const rpc = new MockNanoWalletRpcClient();
    const { adapter } = createMemoryStorage();
    let popupId = "";
    let releasePopup: () => void = () => undefined;

    const controller = new WebNanoController(adapter, {
      createRpc: () => rpc,
      pbkdf2Iterations: 500,
      minPbkdf2Iterations: 500,
      openApprovalPopup: async (reqId) => {
        popupId = reqId;
        await new Promise<void>((r) => {
          releasePopup = r;
        });
      },
    });

    const { address, mnemonic } = await controller.createWallet("password123");
    const unlockedAcct2 = (await adapter.getSession("unlockedAccount")) as DerivedAccount;
    rpc.seedAccount(address, {
      balanceRaw: xnoToRaw("1"),
      privateKey: unlockedAcct2.privateKey,
    });

    // exportMnemonic requires password
    expect((await controller.exportMnemonic("password123")).mnemonic).toBe(
      mnemonic
    );

    // Rejects non-loopback http:// RPC and NaN autoLockMinutes
    await expect(
      controller.updateSettings({ rpcUrl: "http://insecure.example/rpc" })
    ).rejects.toMatchObject({ code: "INVALID_RPC_URL" });
    await expect(
      controller.updateSettings({ autoLockMinutes: Number.NaN })
    ).rejects.toMatchObject({ code: "INVALID_SETTING" });

    // Allows localhost http:// RPC
    const updatedSettings = await controller.updateSettings({
      rpcUrl: "http://127.0.0.1:7076",
      autoLockMinutes: 30,
    });
    expect(updatedSettings.rpcUrl).toBe("http://127.0.0.1:7076");

    // Rejects per-tx cap > daily cap
    await expect(
      controller.updateOriginPermission("https://a.example", {
        autoApproveMaxRaw: xnoToRaw("0.5").toString(),
        dailyBudgetRaw: xnoToRaw("0.1").toString(),
      })
    ).rejects.toMatchObject({ code: "INVALID_AMOUNT" });

    // Connect Site B before opening Site A's approval popup
    await controller.updateOriginPermission("https://site-b.example", {
      autoApproveMaxRaw: xnoToRaw("0.01").toString(),
      dailyBudgetRaw: xnoToRaw("0.1").toString(),
    });

    // Open Site A approval popup
    let siteAPopupReady!: () => void;
    const siteAPopupOpened = new Promise<void>((r) => {
      siteAPopupReady = r;
    });
    const origOpen = (controller as unknown as { hooks: { openApprovalPopup: (id: string) => Promise<void> } }).hooks.openApprovalPopup;
    (controller as unknown as { hooks: { openApprovalPopup: (id: string) => Promise<void> } }).hooks.openApprovalPopup = async (id: string) => {
      siteAPopupReady();
      return origOpen(id);
    };

    // Synchronous Promise.all() popup bombing: ONLY 1 popup opens, others reject REQUEST_IN_PROGRESS!
    const siteAPromise = controller.handleProviderRequest(
      "https://site-a.example",
      "enable",
      undefined
    );
    const siteCPromise = controller.handleProviderRequest(
      "https://site-c.example",
      "enable",
      undefined
    );
    const siteDPromise = controller.handleProviderRequest(
      "https://site-d.example",
      "enable",
      undefined
    );

    await expect(siteCPromise).rejects.toMatchObject({
      code: "REQUEST_IN_PROGRESS",
    });
    await expect(siteDPromise).rejects.toMatchObject({
      code: "REQUEST_IN_PROGRESS",
    });
    await siteAPopupOpened;

    // Revoke Site B while Site A's popup is open
    await controller.revokeOrigin("https://site-b.example");

    // Approve Site A — Site B MUST STAY REVOKED (no stale snapshot resurrection!)
    await controller.resolvePendingRequest(popupId, { approved: true });
    releasePopup?.();
    await siteAPromise;

    const state = await controller.getState();
    const origins = state.permissions.map((p) => p.origin);
    expect(origins).toContain("https://site-a.example");
    expect(origins).not.toContain("https://site-b.example");
  });

  it("handles locked-wallet send approval with inline unlock and surfaces error without dropping request", async () => {
    const rpc = new MockNanoWalletRpcClient();
    const { adapter } = createMemoryStorage();
    let popupId = "";
    let popupReady!: () => void;
    const popupOpened = new Promise<void>((r) => {
      popupReady = r;
    });

    const controller = new WebNanoController(adapter, {
      createRpc: () => rpc,
      pbkdf2Iterations: 500,
      minPbkdf2Iterations: 500,
      openApprovalPopup: async (reqId) => {
        popupId = reqId;
        popupReady();
      },
    });

    const { address } = await controller.createWallet("password123");
    const unlockedAcct3 = (await adapter.getSession("unlockedAccount")) as DerivedAccount;
    rpc.seedAccount(address, {
      balanceRaw: xnoToRaw("1"),
      privateKey: unlockedAcct3.privateKey,
    });
    await controller.lock();

    const sendPromise = controller.handleProviderRequest(
      "https://shop.example",
      "send",
      { to: MERCHANT, amountXno: "0.005" }
    );
    await popupOpened;

    // Approving while still locked fails with WALLET_LOCKED and keeps request pending!
    await expect(
      controller.resolvePendingRequest(popupId, { approved: true })
    ).rejects.toMatchObject({ code: "WALLET_LOCKED" });
    expect(controller.getPendingRequest(popupId)?.alreadyConnected).toBe(false);

    // Unlock and retry approval — succeeds cleanly!
    await controller.unlock("password123");
    await controller.resolvePendingRequest(popupId, { approved: true });
    const result = (await sendPromise) as { hash: string };
    expect(result.hash).toMatch(/^[0-9A-F]{64}$/);
  });

  it("ignores popup close (rejectPendingById) while an approved send is already executing", async () => {
    const rpc = new MockNanoWalletRpcClient();
    rpc.setWorkDelayMs(30);
    const { adapter } = createMemoryStorage();
    let popupId = "";
    let popupReady!: () => void;
    const popupOpened = new Promise<void>((r) => {
      popupReady = r;
    });

    const controller = new WebNanoController(adapter, {
      createRpc: () => rpc,
      pbkdf2Iterations: 500,
      minPbkdf2Iterations: 500,
      openApprovalPopup: async (reqId) => {
        popupId = reqId;
        popupReady();
      },
    });

    const { address } = await controller.createWallet("password123");
    const unlockedAcct = (await adapter.getSession("unlockedAccount")) as DerivedAccount;
    rpc.seedAccount(address, {
      balanceRaw: xnoToRaw("1"),
      privateKey: unlockedAcct.privateKey,
    });

    const sendPromise = controller.handleProviderRequest(
      "https://shop.example",
      "send",
      { to: MERCHANT, amountXno: "0.005" }
    );
    await popupOpened;

    const resolvePromise = controller.resolvePendingRequest(popupId, { approved: true });
    // Simulate OS/user closing the popup window immediately after clicking Approve
    controller.rejectPendingById(popupId, "Popup closed mid-broadcast");

    await resolvePromise;
    const result = (await sendPromise) as { hash: string };
    expect(result.hash).toMatch(/^[0-9A-F]{64}$/);
  });
});
