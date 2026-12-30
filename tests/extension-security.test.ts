import { describe, expect, it } from "vitest";
import { extensionWallet, ME, outcome, PASSWORD, SHOP, XNO } from "./helpers";

const SITE = "https://shop.example";
const PAY = { to: SHOP, amountRaw: (XNO / 100n).toString() };
const LIMITS = {
  autoApproveMaxRaw: (XNO / 10n).toString(),
  dailyBudgetRaw: (XNO / 2n).toString(),
};

describe("approval popup", () => {
  it("sends once when the same approval arrives twice", async () => {
    const { ledger, controller, popup } = await extensionWallet();
    const site = outcome(controller.handleProviderRequest(SITE, "send", PAY));
    const id = await popup();
    const results = await Promise.all([
      outcome(controller.resolvePendingRequest(id, { approved: true })),
      outcome(controller.resolvePendingRequest(id, { approved: true })),
    ]);
    expect(results.map((r) => r.error?.code)).toEqual([undefined, "REQUEST_IN_PROGRESS"]);
    expect((await site).value.hash).toBe(ledger.sends[0].hash);
    expect(ledger.sends).toHaveLength(1);
  });

  it("tells the site the real result when the popup closes during the payment", async () => {
    let id = "";
    const wallet = await extensionWallet((body) => {
      if (body.action === "process") wallet.controller.rejectPendingById(id);
      return undefined;
    });
    const site = outcome(wallet.controller.handleProviderRequest(SITE, "send", PAY));
    id = await wallet.popup();
    await wallet.controller.resolvePendingRequest(id, { approved: true });
    expect((await site).value.hash).toBe(wallet.ledger.sends[0].hash);
  });

  it("does not stay blocked when a payment fails after its popup was closed", async () => {
    let id = "";
    const wallet = await extensionWallet((body) => {
      if (body.action !== "account_info") return undefined;
      wallet.controller.rejectPendingById(id);
      return "timeout";
    });
    const { controller, popup } = wallet;
    const site = outcome(controller.handleProviderRequest(SITE, "send", PAY));
    id = await popup();
    await outcome(controller.resolvePendingRequest(id, { approved: true }));
    expect((await site).error.message).toMatch(/timed out/);
    void outcome(controller.handleProviderRequest(SITE, "enable", undefined));
    expect(await popup(2)).not.toBe(id);
  });

  it("ends the request when the outcome is unknown, so that nobody approves it again", async () => {
    const { controller, popup, storage } = await extensionWallet((b) =>
      b.action === "process" ? "timeout" : undefined
    );
    const site = outcome(controller.handleProviderRequest(SITE, "send", PAY));
    const id = await popup();
    const ui = await outcome(controller.resolvePendingRequest(id, { approved: true }));
    expect(ui.error.code).toBe("BROADCAST_AMBIGUOUS");
    const { error } = await site;
    expect(error.toJSON()).toMatchObject({ code: "BROADCAST_AMBIGUOUS" });
    expect(controller.getPendingRequest(id)).toBeNull();
    expect(storage.local.get("activity")).toMatchObject([
      { hash: error.toJSON().hash, unsettled: true },
    ]);
  });

  it("reports success when only the bookkeeping after a payment fails", async () => {
    const { ledger, controller, popup, storage } = await extensionWallet();
    const site = outcome(controller.handleProviderRequest(SITE, "send", PAY));
    const id = await popup();
    const setLocal = storage.adapter.setLocal;
    storage.adapter.setLocal = async (key, value) => {
      if (ledger.sends.length > 0) throw new Error("storage full");
      return setLocal(key, value);
    };
    await controller.resolvePendingRequest(id, { approved: true, ...LIMITS });
    expect((await site).value.hash).toBe(ledger.sends[0].hash);
  });
});

describe("auto-approve", () => {
  it("keeps the budget reserved and asks the user after an unknown outcome", async () => {
    let lose = true;
    const wallet = await extensionWallet((body) => {
      if (body.action === "process" && lose) {
        wallet.ledger.process(body.block);
        return "timeout";
      }
      return lose && body.action === "block_info" && wallet.ledger.sends.length > 0
        ? "timeout"
        : undefined;
    });
    const { controller, ledger, popups, popup } = wallet;
    await controller.updateOriginPermission(SITE, LIMITS);
    const first = await outcome(controller.handleProviderRequest(SITE, "send", PAY));
    expect(first.error.code).toBe("BROADCAST_AMBIGUOUS");
    const spends = async () => (await controller.getState()).permissions[0].recentAutoSpends;
    expect(await spends()).toHaveLength(1);

    // The site retries: this now needs the user, who can still see that the first one was paid.
    void outcome(controller.handleProviderRequest(SITE, "send", PAY));
    const id = await popup();
    expect(controller.getPendingRequest(id)!.reason).toBe("UNSETTLED_PAYMENT");
    lose = false;
    await controller.refreshBalance();
    expect((await controller.getState()).activity).toMatchObject([{ hash: ledger.sends[0].hash }]);
    expect((await controller.getState()).activity[0].unsettled).toBeUndefined();
    await controller.resolvePendingRequest(id, { approved: false });
    await controller.handleProviderRequest(SITE, "send", PAY);
    expect(popups).toHaveLength(1);
  });

  it("gives the budget back when nothing was sent", async () => {
    const answers = [{ error: "Bad signature" }, undefined];
    const { controller } = await extensionWallet((b) =>
      b.action === "process" ? answers[0] : b.action === "account_info" ? answers[1] : undefined
    );
    await controller.updateOriginPermission(SITE, LIMITS);
    expect((await outcome(controller.handleProviderRequest(SITE, "send", PAY))).error.code).toBe(
      "BROADCAST_FAILED"
    );
    answers[1] = { error: "Service down" };
    await outcome(controller.handleProviderRequest(SITE, "send", PAY));
    const state = await controller.getState();
    expect(state.permissions[0].recentAutoSpends).toEqual([]);
    expect(state.activity).toEqual([]);
  });

  it("still pays several identical requests at once without asking", async () => {
    const { controller, ledger, popups } = await extensionWallet();
    await controller.updateOriginPermission(SITE, LIMITS);
    await Promise.all(
      [1, 2, 3].map(() => controller.handleProviderRequest(SITE, "send", PAY))
    );
    expect(ledger.sends).toHaveLength(3);
    expect(popups).toEqual([]);
  });

  it("never applies to plain http:// sites, except on this computer", async () => {
    const { controller, storage, popup, ledger } = await extensionWallet();
    const plain = "http://shop.example";
    expect((await outcome(controller.updateOriginPermission(plain, LIMITS))).error?.code).toBe(
      "INSECURE_ORIGIN"
    );
    // Limits that an older version saved do not count either.
    const old = { connectedAt: 1, recentAutoSpends: [], ...LIMITS };
    storage.local.set("permissions", { [plain]: { origin: plain, ...old } });
    void outcome(controller.handleProviderRequest(plain, "send", PAY));
    const id = await popup();
    expect(ledger.sends).toEqual([]);
    expect(
      (await outcome(controller.resolvePendingRequest(id, { approved: true, ...LIMITS }))).error
        ?.code
    ).toBe("INSECURE_ORIGIN");
    expect(ledger.sends).toEqual([]);

    for (const local of ["http://localhost:3000", "http://127.0.0.1:8080", "http://[::1]:1"]) {
      await controller.updateOriginPermission(local, LIMITS);
      await controller.handleProviderRequest(local, "send", PAY);
    }
    expect(ledger.sends).toHaveLength(3);
    for (const fake of ["http://localhost.evil.example", "http://127.0.0.1.evil.example"]) {
      expect((await outcome(controller.updateOriginPermission(fake, LIMITS))).error?.code).toBe(
        "INSECURE_ORIGIN"
      );
    }
  });
});

describe("auto-lock", () => {
  it("is not postponed by payments that a site makes on its own", async () => {
    const resets: number[] = [];
    const { controller, popup } = await extensionWallet(undefined, {
      resetAutoLock: (m) => void resets.push(m),
    });
    await controller.updateOriginPermission(SITE, LIMITS);
    const before = resets.length;
    await controller.handleProviderRequest(SITE, "send", PAY);
    void outcome(controller.handleProviderRequest("https://other.example", "enable", undefined));
    await popup();
    expect(resets).toHaveLength(before);
  });

  it("holds after sleep, when the alarm did not run", async () => {
    let now = 1_750_000_000_000;
    const { controller, makeController, ledger, popup, storage } = await extensionWallet(
      undefined,
      { nowMs: () => now }
    );
    await controller.updateOriginPermission(SITE, LIMITS);
    now += 14 * 60_000;
    await controller.handleProviderRequest(SITE, "send", PAY);
    now += 60_000;
    // Also after the browser restarted the background worker.
    const restarted = makeController();
    void outcome(restarted.handleProviderRequest(SITE, "send", PAY));
    expect(restarted.getPendingRequest(await popup())!.walletLocked).toBe(true);
    expect(ledger.sends).toHaveLength(1);
    expect(storage.session.has("unlockedAccount")).toBe(false);
    expect((await restarted.getState()).unlocked).toBe(false);
  });
});

describe("password change and vault reset", () => {
  it("changes the password and keeps the wallet", async () => {
    const { controller } = await extensionWallet();
    const next = "another password";
    expect((await outcome(controller.changePassword("wrong password", next))).error.code).toBe(
      "INVALID_PASSWORD"
    );
    expect((await outcome(controller.changePassword(PASSWORD, "short"))).error.code).toBe(
      "WEAK_PASSWORD"
    );
    await controller.unlock(PASSWORD);
    await controller.changePassword(PASSWORD, next);
    await controller.lock();
    expect((await outcome(controller.unlock(PASSWORD))).error.code).toBe("INVALID_PASSWORD");
    expect((await controller.unlock(next)).address).toBe(ME.address);
  });

  it("deletes the wallet only after the typed confirmation, also while locked", async () => {
    const { controller, storage, popup } = await extensionWallet();
    await controller.updateOriginPermission(SITE, LIMITS);
    await controller.updateSettings({ autoLockMinutes: 7 });
    await controller.lock();
    for (const wrong of ["", "delete", "yes"]) {
      expect((await outcome(controller.resetWallet(wrong))).error.code).toBe(
        "CONFIRMATION_REQUIRED"
      );
    }
    expect(storage.local.has("vault")).toBe(true);
    const waiting = outcome(controller.handleProviderRequest(SITE, "send", PAY));
    await popup();
    await controller.resetWallet("DELETE");
    expect((await waiting).error.code).toBe("USER_REJECTED");
    expect([...storage.local.keys()]).toEqual(["settings"]);
    expect(await controller.getState()).toMatchObject({ hasWallet: false, permissions: [] });
    await controller.createWallet(PASSWORD);
  });
});
