import { describe, expect, it, vi } from "vitest";
import { computeStateBlockHash } from "../src/core/blake2b";
import { WalletService } from "../src/core/wallet-service";
import { account, client, extensionWallet, ME, outcome, PASSWORD, SHOP, XNO, type NodeReply } from "./helpers";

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

describe("payments that a node denies", () => {
  /** The node publishes the first payment, says "Bad signature" and hides the block once. */
  async function lyingNode() {
    let lies = 1;
    let hidden = "";
    const wallet = await extensionWallet((body) => {
      if (body.action === "block_info" && body.hash === hidden) {
        hidden = "";
        return { error: "Block not found" };
      }
      if (body.action !== "process" || lies-- <= 0) return undefined;
      hidden = String(wallet.ledger.process(body.block).hash);
      return { error: "Bad signature" };
    });
    return wallet;
  }

  it("finds the payment in its own chain before it pays the same again", async () => {
    const { controller, ledger } = await lyingNode();
    const first = await outcome(controller.manualSend(PAY));
    expect(first.error).toMatchObject({ code: "BROADCAST_FAILED", hash: ledger.sends[0].hash });
    expect((await controller.getState()).activity).toMatchObject([{ rejected: true }]);
    const second = await outcome(controller.manualSend(PAY));
    expect(second.error).toMatchObject({ code: "ALREADY_PAID", hash: ledger.sends[0].hash });
    expect((await controller.getState()).activity).toMatchObject([
      { hash: ledger.sends[0].hash, late: true },
    ]);
    expect(ledger.sends).toHaveLength(1);
    // The user may still want to pay twice.
    await controller.manualSend(PAY, [second.error.hash]);
    await controller.manualSend(PAY);
    expect(ledger.sends).toHaveLength(3);
  });

  it("finds it behind later blocks too", async () => {
    const { controller, ledger } = await lyingNode();
    await outcome(controller.manualSend(PAY));
    for (const amountRaw of ["1", "2", "3"]) {
      // Another wallet with the same seed, which knows nothing of the first payment.
      await new WalletService(client(ledger)).send(ME, { to: SHOP, amountRaw: BigInt(amountRaw) });
    }
    expect((await outcome(controller.manualSend(PAY))).error.code).toBe("ALREADY_PAID");
    expect(ledger.sends).toHaveLength(4);
  });

  it("lets an honest user retry after a genuine rejection, knowing the risk", async () => {
    let reject = true;
    const { controller, ledger, popup, popups } = await extensionWallet((b) =>
      reject && b.action === "process" ? { error: "Block work is less than threshold" } : undefined
    );
    const site = outcome(controller.handleProviderRequest(SITE, "send", PAY));
    const id = await popup();
    const failed = await outcome(controller.resolvePendingRequest(id, { approved: true }));
    expect(failed.error.message).toMatch(/can still go through/);
    reject = false;
    // The popup stays open and shows that message: approving again is a decision.
    await controller.resolvePendingRequest(id, { approved: true });
    expect((await site).value.hash).toBe(ledger.sends[0].hash);
    await controller.updateOriginPermission(SITE, LIMITS);
    await controller.handleProviderRequest(SITE, "send", PAY);
    expect(popups).toHaveLength(1);

    reject = true;
    const manual = { to: SHOP, amountRaw: "7" };
    await outcome(controller.manualSend(manual));
    reject = false;
    const asked = await outcome(controller.manualSend(manual));
    expect(asked.error).toMatchObject({ code: "UNSETTLED_PAYMENT" });
    await controller.manualSend(manual, [asked.error.hash]);
    expect(ledger.sends).toHaveLength(3);
  });

  it("keeps a send on record when a node says that another block replaced it", async () => {
    let held: Record<string, string> | undefined;
    let decoy: { hash: string; contents: Record<string, string> } | undefined;
    const { controller, ledger } = await extensionWallet((body) => {
      if (body.action === "process" && !held) {
        held = body.block;
        return "timeout";
      }
      if (body.action === "process" && !decoy) {
        decoy = { hash: computeStateBlockHash(body.block)!, contents: body.block };
        return { hash: decoy.hash };
      }
      if (decoy && body.action === "account_info") return { frontier: decoy.hash, balance: "1" };
      if (decoy && body.action === "block_info" && body.hash === decoy.hash) {
        return { confirmed: "true", contents: decoy.contents };
      }
      return undefined;
    });
    ledger.transfer(account(2), ME.address, 5n);
    await outcome(controller.manualSend(PAY));
    await controller.receivePending();
    const sent = async () => (await controller.getState()).activity.find((e) => e.type === "send");
    expect(await sent()).toMatchObject({ unsettled: true, rejected: true });
    decoy = undefined;
    ledger.process(held!);
    expect((await outcome(controller.manualSend(PAY))).error.code).toBe("ALREADY_PAID");
    expect(ledger.sends.filter((s) => s.to === SHOP)).toHaveLength(1);
  });
});

describe("cost of earlier payments", () => {
  const LOST = { to: SHOP, amountRaw: "99" };

  async function counted() {
    const node = { requests: 0, lose: false, reject: false, fail: (_: any) => false };
    const wallet = await extensionWallet((body) => {
      node.requests += 1;
      if (node.fail(body)) return "timeout";
      if (body.action !== "process") return undefined;
      return node.lose ? "timeout" : node.reject ? { error: "Bad signature" } : undefined;
    });
    const send = async (amountRaw: string) => {
      node.requests = 0;
      const res = await outcome(wallet.controller.manualSend({ to: SHOP, amountRaw }));
      return { ...res, requests: node.requests };
    };
    return { ...wallet, node, send };
  }

  it("stays the same for every send after a lost one, also after more than 64 blocks", async () => {
    const { node, send, controller } = await counted();
    const normal = (await send("1")).requests;
    node.lose = true;
    await send(LOST.amountRaw);
    node.lose = false;
    for (let i = 0; i < 80; i++) {
      const res = await send(String(1000 + i));
      expect(res.error).toBeUndefined();
      expect(res.requests).toBeLessThanOrEqual(normal + 1);
    }
    node.requests = 0;
    await controller.refreshBalance();
    expect(node.requests).toBeLessThanOrEqual(6);
  });

  it("searches a long stretch in parts, and still finds the payment", async () => {
    const { node, send, ledger, controller } = await counted();
    const normal = (await send("1")).requests;
    let held: any;
    node.fail = (body) => body.action === "process" && Boolean((held = body.block));
    await send(LOST.amountRaw);
    node.fail = () => false;
    ledger.process(held);
    const other = new WalletService(client(ledger));
    for (let i = 0; i < 80; i++) await other.send(ME, { to: SHOP, amountRaw: 7n });
    const paid = async () => (await controller.getState()).activity.some((e) => e.late);
    let sends = 0;
    while (!(await paid())) {
      expect((await send(String(1000 + sends))).requests).toBeLessThanOrEqual(normal + 32);
      expect(++sends).toBeLessThanOrEqual(3);
    }
    expect(sends).toBe(3);
  });

  it("makes one search for many failed payments, and stops at 100 of them", async () => {
    const { node, send, controller, ledger } = await counted();
    const normal = (await send("1")).requests;
    node.reject = true;
    await controller.updateOriginPermission(SITE, LIMITS);
    for (let i = 0; i < 99; i++) {
      await outcome(controller.handleProviderRequest(SITE, "send", { to: SHOP, amountRaw: `${i + 9}` }));
    }
    node.reject = false;
    const next = await send("5000");
    expect(next.error).toBeUndefined();
    expect(next.requests).toBeLessThanOrEqual(normal + 1);

    node.reject = true;
    await send("5001");
    node.reject = false;
    const before = ledger.sends.length;
    expect((await send("5002")).error).toMatchObject({ code: "TOO_MANY_UNSETTLED" });
    expect(ledger.sends).toHaveLength(before);
    const open = (await controller.getState()).activity.filter((e) => e.unsettled);
    expect(open).toHaveLength(100);
    // Nothing is forgotten, and the user can go on after a look at them.
    await controller.acknowledgeSends(open.map((e) => e.id));
    expect((await send("5002")).error).toBeUndefined();
  });

  it("asks the user, when 100 payments are open, instead of paying on its own", async () => {
    const { controller, storage, popup } = await counted();
    storage.local.set(
      "activity",
      Array.from({ length: 100 }, (_, i) => ({
        id: `${i}`,
        ts: 1,
        type: "send",
        counterparty: SHOP,
        amountRaw: "3",
        hash: i.toString(16).toUpperCase().padStart(64, "0"),
        previous: "F".repeat(64),
        unsettled: true,
      }))
    );
    await controller.updateOriginPermission(SITE, LIMITS);
    void outcome(controller.handleProviderRequest(SITE, "send", PAY));
    expect(controller.getPendingRequest(await popup())!.reason).toBe("TOO_MANY_UNSETTLED");
  });

  it("creates no record when an earlier payment cannot be looked up", async () => {
    const { node, send, controller, ledger } = await counted();
    node.lose = true;
    await send(LOST.amountRaw);
    node.lose = false;
    const other = new WalletService(client(ledger));
    for (let i = 0; i < 3; i++) await other.send(ME, { to: SHOP, amountRaw: 7n });
    const frontier = ledger.frontiers.get(ME.address);
    // For example "429 Too Many Requests" from the second lookup on.
    node.fail = (b) => b.action === "process" || (b.action === "block_info" && b.hash !== frontier);
    const res = await send("5");
    expect(res.error.message).toMatch(/^Nothing was sent: an earlier payment could not be looked up/);
    expect(res.error.message).toContain("Payments To Check");
    expect((await controller.getState()).activity).toHaveLength(1);
    // The user can still pay without that lookup.
    await controller.acknowledgeSends([(await controller.getState()).activity[0].id]);
    node.fail = (b) => b.action === "block_info" && b.hash !== frontier;
    expect((await send("5")).value.hash).toBe(ledger.sends[3].hash);
  });

  it("warns again if a payment goes through after the user dismissed it", async () => {
    const { node, send, controller, ledger } = await counted();
    let held: any;
    node.fail = (body) => body.action === "process" && Boolean((held = body.block));
    await send(LOST.amountRaw);
    node.fail = () => false;
    const entry = async () => (await controller.getState()).activity[0];
    await controller.acknowledgeSends([(await entry()).id]);
    expect(await entry()).toMatchObject({ unsettled: true, acknowledged: true });
    ledger.process(held);
    await controller.refreshBalance();
    expect(await entry()).toMatchObject({ late: true });
    expect((await entry()).acknowledged).toBeUndefined();
    expect((await send(LOST.amountRaw)).error.code).toBe("UNSETTLED_PAYMENT");
    await controller.acknowledgeSends([(await entry()).id]);
    expect((await entry()).late).toBeUndefined();
    expect((await send(LOST.amountRaw)).error).toBeUndefined();
  });
});

describe("one block is one payment", () => {
  const OTHER = "https://other.example";

  /** The first payment gets lost on the way, or lands without an answer. */
  async function losing(lands: boolean, bySite = true) {
    const node: {
      lose: boolean;
      lag: string;
      swallow?: boolean;
      kept?: { hash: string; block: Record<string, string> };
    } = { lose: true, lag: "" };
    const wallet = await extensionWallet((body) => {
      if (node.lag && body.action === "account_info") {
        return { frontier: node.lag, balance: "1", representative: SHOP };
      }
      if (node.swallow && body.action === "process") {
        node.kept = { hash: computeStateBlockHash(body.block)!, block: body.block };
        return { hash: node.kept.hash };
      }
      if (node.swallow && body.action === "block_info" && body.hash === node.kept?.hash) {
        return { confirmed: "true", contents: node.kept!.block };
      }
      if (node.lose && body.action === "block_info" && wallet.ledger.sends.length > 0) return "timeout";
      if (!node.lose || body.action !== "process") return undefined;
      if (lands) wallet.ledger.process(body.block);
      return "timeout";
    });
    await wallet.controller.updateOriginPermission(SITE, LIMITS);
    await wallet.controller.updateOriginPermission(OTHER, LIMITS);
    const first = await outcome(
      bySite
        ? wallet.controller.handleProviderRequest(SITE, "send", PAY)
        : wallet.controller.manualSend(PAY)
    );
    expect(first.error.code).toBe("BROADCAST_AMBIGUOUS");
    node.lose = false;
    return { ...wallet, node, lost: first.error.hash as string };
  }

  type Wallet = Awaited<ReturnType<typeof losing>>;
  async function approveIfAsked(w: Wallet, controller: typeof w.controller) {
    const site = outcome(controller.handleProviderRequest(SITE, "send", PAY));
    const first = await Promise.race([site, w.popup()]);
    if (typeof first === "string") {
      await controller.resolvePendingRequest(first, { approved: true });
    }
    expect((await site).error).toBeUndefined();
  }
  /** One request, one approval. */
  async function approveOnce(w: Wallet, controller: typeof w.controller, origin: string) {
    const n = w.popups.length + 1;
    const site = outcome(controller.handleProviderRequest(origin, "send", PAY));
    const id = await w.popup(n);
    const { reason } = controller.getPendingRequest(id)!;
    await controller.resolvePendingRequest(id, { approved: true });
    return { reason, ...(await site) };
  }

  for (const first of ["another site", "the user by hand"]) {
    for (const dismissed of [false, true]) {
      for (const restart of [false, true]) {
        const name = `${first}${dismissed ? ", dismissed" : ""}${restart ? ", worker restarted" : ""}`;
        it(`makes one payment per approval, and none without a popup, after a lost one by ${name}`, async () => {
          const w = await losing(false, first === "another site");
          if (dismissed) {
            const { activity } = await w.controller.getState();
            await w.controller.acknowledgeSends(activity.map((e) => e.id));
          }
          const controller = restart ? w.makeController() : w.controller;
          const b = await approveOnce(w, controller, OTHER);
          expect(b.reason).toBe("UNSETTLED_PAYMENT");
          expect(w.ledger.sends.map((s) => s.hash)).toEqual([b.value.hash]);
          // The lost payment has become this one. It is on record once.
          expect((await controller.getState()).activity).toMatchObject([
            { hash: b.value.hash, origin: OTHER },
          ]);
          // Nothing is left in the way of the next order.
          const next = await outcome(controller.handleProviderRequest(OTHER, "send", PAY));
          expect(next.value.hash).toBe(w.ledger.sends[1].hash);
          expect(w.ledger.sends).toHaveLength(2);
        });
      }
    }
  }

  for (const dismissed of [false, true]) {
    for (const restart of [false, true]) {
      it(`auto-approves again once another block took the place of a lost payment${dismissed ? ", dismissed" : ""}${restart ? ", worker restarted" : ""}`, async () => {
        const w = await losing(false);
        if (dismissed) {
          const { activity } = await w.controller.getState();
          await w.controller.acknowledgeSends(activity.map((e) => e.id));
        }
        await w.controller.manualSend({ ...PAY, amountRaw: "5" });
        const controller = restart ? w.makeController() : w.controller;
        await approveIfAsked(w, controller);
        const asked = w.popups.length;
        expect(asked).toBeLessThanOrEqual(1);
        for (let i = 0; i < 3; i++) {
          expect((await outcome(controller.handleProviderRequest(SITE, "send", PAY))).error).toBeUndefined();
        }
        expect(w.popups).toHaveLength(asked);
        expect(w.ledger.sends).toHaveLength(5);
        expect(w.ledger.sends.map((s) => s.hash)).not.toContain(w.lost);
      });
    }
  }

  for (const landed of [true, false]) {
    for (const restart of [false, true]) {
      it(`still asks when the node only claimed that the place was taken: ${landed ? "it was paid" : "it is free"}${restart ? ", worker restarted" : ""}`, async () => {
        const w = await losing(landed);
        const place = (await w.controller.getState()).activity[0].previous!;
        // The node shows a chain in which another block of ours, which it kept, has the place.
        w.node.lag = place;
        w.node.swallow = true;
        await outcome(w.controller.manualSend({ ...PAY, amountRaw: "5" }));
        expect(w.node.kept).toBeDefined();
        w.node.lag = w.node.kept!.hash;
        await w.controller.refreshBalance();
        const before = (await w.controller.getState()).activity.find((e) => e.hash === w.lost)!;
        await w.controller.acknowledgeSends([before.id]);
        expect(before.replaced).toBe(true);
        // Then the truth comes out.
        w.node.swallow = false;
        w.node.lag = "";
        const controller = restart ? w.makeController() : w.controller;
        const count = w.ledger.sends.length;
        const { error } = await outcome(controller.handleProviderRequest(SITE, "send", PAY));
        expect(error).toMatchObject({ code: landed ? "ALREADY_PAID" : "UNSETTLED_PAYMENT", hash: w.lost });
        expect(w.ledger.sends).toHaveLength(count);
        if (landed) return;
        // Now that this is known, the popup asks first.
        expect((await approveOnce(w, controller, SITE)).reason).toBe("UNSETTLED_PAYMENT");
        expect(w.ledger.sends).toHaveLength(1);
      });
    }
  }

  it("shows the user that an earlier payment did land, before a second one is made", async () => {
    const w = await losing(true);
    const site = outcome(w.controller.handleProviderRequest(OTHER, "send", PAY));
    const id = await w.popup();
    const ui = await outcome(w.controller.resolvePendingRequest(id, { approved: true }));
    expect(ui.error).toMatchObject({ code: "ALREADY_PAID", hash: w.lost });
    expect(w.ledger.sends).toHaveLength(1);
    await w.controller.resolvePendingRequest(id, { approved: false });
    // The other site does not learn about it.
    const { error } = await site;
    expect(error.code).toBe("USER_REJECTED");
    expect(error.hash).toBeUndefined();
  });

  it("does not tell a site about the payment of another one if its popup is closed meanwhile", async () => {
    const w = await losing(true);
    const site = outcome(w.controller.handleProviderRequest(OTHER, "send", PAY));
    const id = await w.popup();
    const ui = outcome(w.controller.resolvePendingRequest(id, { approved: true }));
    w.controller.rejectPendingById(id);
    expect((await ui).error).toMatchObject({ code: "ALREADY_PAID", hash: w.lost });
    const { error } = await site;
    expect(error).toMatchObject({ code: "USER_REJECTED", message: "Nothing was sent" });
    expect(error.hash).toBeUndefined();
  });

  it("does not auto-approve a payment that fails only after the site asked for the same", async () => {
    const wallet = await extensionWallet((b) => {
      if (b.action !== "process" || !lose) return undefined;
      lose = false;
      return { error: "Bad signature" };
    });
    let lose = true;
    const { controller, ledger, popups } = wallet;
    await controller.updateOriginPermission(OTHER, LIMITS);
    const manual = outcome(controller.manualSend(PAY));
    // The site asks while the payment by hand is still being made.
    const site = outcome(controller.handleProviderRequest(OTHER, "send", PAY));
    expect((await manual).error.code).toBe("BROADCAST_FAILED");
    const { error } = await site;
    expect(error.code).toBe("TRY_AGAIN");
    expect(error.hash).toBeUndefined();
    expect(ledger.sends).toEqual([]);
    expect(popups).toEqual([]);
    expect((await controller.getState()).permissions[0].recentAutoSpends).toEqual([]);
  });

  it("publishes nothing if an identical open payment only shows up while it signs", async () => {
    let onWork = () => {};
    const { controller, ledger, storage, popup } = await extensionWallet((b) => {
      if (b.action === "work_generate") onWork();
      return b.action === "process" && ledgerDown ? "timeout" : undefined;
    });
    let ledgerDown = true;
    await outcome(controller.manualSend(PAY));
    const open = storage.local.get("activity");
    storage.local.set("activity", []);
    ledgerDown = false;
    onWork = () => void storage.local.set("activity", open);
    void outcome(controller.handleProviderRequest(OTHER, "send", PAY));
    const id = await popup();
    const { error } = await outcome(controller.resolvePendingRequest(id, { approved: true }));
    expect(error.code).toBe("TRY_AGAIN");
    expect(ledger.sends).toEqual([]);
    // The popup is still there: it now names the earlier payment, and then pays once.
    const asked = await outcome(controller.resolvePendingRequest(id, { approved: true }));
    expect(asked.error.code).toBe("UNSETTLED_PAYMENT");
    await controller.resolvePendingRequest(id, { approved: true });
    expect(ledger.sends).toHaveLength(1);
  });

  it("between a site and a payment by hand", async () => {
    const { controller, ledger, lost } = await losing(false);
    const asked = await outcome(controller.manualSend(PAY));
    expect(asked.error).toMatchObject({ code: "UNSETTLED_PAYMENT", hash: lost });
    expect((await controller.manualSend(PAY, [lost])).hash).toBe(lost);
    expect((await controller.manualSend(PAY)).hash).not.toBe(lost);
    expect(ledger.sends).toHaveLength(2);
  });

  it("between two requests of one site", async () => {
    const w = await losing(false);
    const b = await approveOnce(w, w.controller, SITE);
    expect(b.reason).toBe("UNSETTLED_PAYMENT");
    expect(w.ledger.sends.map((s) => s.hash)).toEqual([b.value.hash]);
    const c = await outcome(w.controller.handleProviderRequest(SITE, "send", PAY));
    expect(c.value.hash).toBe(w.ledger.sends[1].hash);
  });

  it("when the node does not know the latest payment yet", async () => {
    const { controller, ledger, storage, makeController } = await extensionWallet();
    await controller.updateOriginPermission(SITE, LIMITS);
    const start = ledger.frontiers.get(ME.address)!;
    const month1 = await outcome(controller.handleProviderRequest(SITE, "send", PAY));
    expect(month1.error).toBeUndefined();
    // The activity list may be too short to remember it.
    storage.local.set("activity", []);
    const answer = ledger.answer.bind(ledger);
    ledger.answer = (body) =>
      body.action === "account_info"
        ? { frontier: start, balance: XNO.toString(), representative: SHOP }
        : answer(body);
    const later = makeController();
    for (const pay of [
      () => later.handleProviderRequest(SITE, "send", PAY),
      () => later.manualSend(PAY),
    ]) {
      expect((await outcome(pay())).error).toMatchObject({ code: "TRY_AGAIN" });
    }
    expect((await later.getState()).permissions[0].recentAutoSpends).toHaveLength(1);
    ledger.answer = answer;
    const month2 = await outcome(later.handleProviderRequest(SITE, "send", PAY));
    expect(month2.value.hash).toBe(ledger.sends[1].hash);
  });
});

describe("what a site learns when its request ends", () => {
  const END = {
    reject: (c: any, id: string) => c.resolvePendingRequest(id, { approved: false }),
    close: async (c: any, id: string) => c.rejectPendingById(id),
  };

  for (const [how, end] of Object.entries(END)) {
    it(`names the signed block after ${how}, if the payment was reported as failed`, async () => {
      for (const published of [false, true]) {
        const wallet = await extensionWallet((body) => {
          if (body.action === "block_info" && body.hash === wallet.ledger.sends[0]?.hash && lying) {
            return { error: "Block not found" };
          }
          if (body.action !== "process") return undefined;
          if (published) wallet.ledger.process(body.block);
          return { error: "Bad signature" };
        });
        let lying = true;
        const { controller, popup } = wallet;
        const site = outcome(controller.handleProviderRequest(SITE, "send", PAY));
        const id = await popup();
        const failed = await outcome(controller.resolvePendingRequest(id, { approved: true }));
        expect(failed.error.code).toBe("BROADCAST_FAILED");
        lying = false;
        if (published) await controller.refreshBalance();
        await end(controller, id);
        expect((await site).error).toMatchObject({
          code: published ? "ALREADY_PAID" : "BROADCAST_AMBIGUOUS",
          hash: failed.error.hash,
        });
      }
    });

    it(`names the earlier payment after ${how}, also after a restart of the worker`, async () => {
      const wallet = await extensionWallet((b) => (b.action === "process" ? "timeout" : undefined));
      void outcome(wallet.controller.handleProviderRequest(SITE, "send", PAY));
      const lost = await outcome(
        wallet.controller.resolvePendingRequest(await wallet.popup(), { approved: true })
      );
      const restarted = wallet.makeController();
      const site = outcome(restarted.handleProviderRequest(SITE, "send", PAY));
      await end(restarted, await wallet.popup(2));
      expect((await site).error).toMatchObject({
        code: "UNSETTLED_PAYMENT",
        hash: lost.error.hash,
      });
    });

    it(`still says that nothing was sent after ${how}, if nothing was signed`, async () => {
      const { controller, popup } = await extensionWallet();
      const site = outcome(controller.handleProviderRequest(SITE, "send", PAY));
      await end(controller, await popup());
      expect((await site).error).toMatchObject({ code: "USER_REJECTED" });
    });
  }

  it("names the signed block when a later attempt fails after the popup was closed", async () => {
    let phase = 0;
    let id = "";
    const { controller, popup } = await extensionWallet((body) => {
      if (body.action === "process") return { error: "Bad signature" };
      if (phase === 1 && body.action === "account_info") {
        controller.rejectPendingById(id);
        return "timeout";
      }
      return undefined;
    });
    const site = outcome(controller.handleProviderRequest(SITE, "send", PAY));
    id = await popup();
    const failed = await outcome(controller.resolvePendingRequest(id, { approved: true }));
    phase = 1;
    await outcome(controller.resolvePendingRequest(id, { approved: true }));
    expect((await site).error).toMatchObject({
      code: "BROADCAST_AMBIGUOUS",
      hash: failed.error.hash,
    });
  });

  it("can look up the block after a restart, but only that of the very same request", async () => {
    let lose = true;
    const { controller, makeController, popup } = await extensionWallet((b) =>
      b.action === "process" && lose ? "timeout" : undefined
    );
    // Two identical orders; only the first gets as far as a signature.
    void outcome(controller.handleProviderRequest(SITE, "send", PAY, "order-1"));
    const lost = await outcome(controller.resolvePendingRequest(await popup(), { approved: true }));
    void outcome(controller.handleProviderRequest(SITE, "send", PAY, "order-2"));
    const second = await popup(2);
    const restarted = makeController();
    expect(await restarted.findSendOutcome(SITE, "order-1")).toMatchObject({
      code: "BROADCAST_AMBIGUOUS",
      hash: lost.error.hash,
    });
    expect(await restarted.findSendOutcome(SITE, "order-2")).toBeNull();
    expect(await restarted.findSendOutcome("https://x.example", "order-1")).toBeNull();
    expect(await restarted.findSendOutcome(SITE, undefined)).toBeNull();
    // The second order gets the block, so it is not the first one's any more.
    lose = false;
    await controller.resolvePendingRequest(second, { approved: true });
    expect(await restarted.findSendOutcome(SITE, "order-1")).toBeNull();
    expect(await restarted.findSendOutcome(SITE, "order-2")).toMatchObject({
      code: "ALREADY_PAID",
      hash: lost.error.hash,
    });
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
    expect((await controller.getState()).activity[0].late).toBe(true);
    await controller.resolvePendingRequest(id, { approved: false });
    // The user has not said yet that the same may be paid again.
    const again = outcome(controller.handleProviderRequest(SITE, "send", PAY));
    await controller.resolvePendingRequest(await popup(2), { approved: true });
    expect((await again).value.hash).toBe(ledger.sends[1].hash);
    await controller.handleProviderRequest(SITE, "send", PAY);
    expect(ledger.sends).toHaveLength(3);
    expect(popups).toHaveLength(2);
  });

  it("gives the budget back only when nothing was signed", async () => {
    const answers: NodeReply[] = [{ error: "Bad signature" }, { error: "Service down" }];
    const { controller } = await extensionWallet((b) =>
      b.action === "process"
        ? answers[0]
        : b.action === "account_info"
          ? answers[1]
          : undefined
    );
    await controller.updateOriginPermission(SITE, LIMITS);
    await outcome(controller.handleProviderRequest(SITE, "send", PAY));
    let state = await controller.getState();
    expect(state.permissions[0].recentAutoSpends).toEqual([]);
    expect(state.activity).toEqual([]);
    answers[1] = undefined;
    expect((await outcome(controller.handleProviderRequest(SITE, "send", PAY))).error.code).toBe(
      "BROADCAST_FAILED"
    );
    state = await controller.getState();
    expect(state.permissions[0].recentAutoSpends).toHaveLength(1);
    expect(state.activity).toMatchObject([{ unsettled: true, rejected: true }]);
  });

  it("cannot be drained by a node that publishes payments and denies it", async () => {
    let hidden = "";
    const wallet = await extensionWallet((body) => {
      if (body.action === "account_info") hidden = "";
      if (body.action === "block_info" && body.hash === hidden) return { error: "Block not found" };
      if (body.action !== "process") return undefined;
      hidden = String(wallet.ledger.process(body.block).hash);
      return { error: "Bad signature" };
    });
    const { controller, ledger } = wallet;
    const budget = XNO / 50n;
    await controller.updateOriginPermission(SITE, {
      autoApproveMaxRaw: (XNO / 100n).toString(),
      dailyBudgetRaw: budget.toString(),
    });
    for (let i = 0; i < 20; i++) {
      // Different amounts, so that no request looks like a repeated one.
      const amountRaw = (XNO / 200n + BigInt(i)).toString();
      void outcome(controller.handleProviderRequest(SITE, "send", { to: SHOP, amountRaw }));
      await vi.waitFor(async () => {
        const { permissions } = await controller.getState();
        const n = permissions[0].recentAutoSpends.length;
        expect(n >= 3 || ledger.sends.length === i + 1).toBe(true);
      });
    }
    await new Promise((r) => setTimeout(r, 30));
    expect(ledger.sends).toHaveLength(3);
    expect(ledger.sends.reduce((sum, s) => sum + s.amountRaw, 0n)).toBeLessThanOrEqual(budget);
    expect((await controller.getState()).activity).toHaveLength(3);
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

  it("writes nothing back when the wallet is deleted during an approved payment", async () => {
    for (const ticks of [0, 1, 5, 20]) {
      const { controller, storage, popup } = await extensionWallet();
      void outcome(controller.handleProviderRequest(SITE, "send", PAY));
      const id = await popup();
      const approval = outcome(
        controller.resolvePendingRequest(id, { approved: true, ...LIMITS })
      );
      for (let i = 0; i < ticks; i++) await Promise.resolve();
      await controller.resetWallet("DELETE");
      await approval;
      await new Promise((r) => setTimeout(r, 5));
      expect([...storage.local.keys()]).toEqual([]);
    }
  });
});
