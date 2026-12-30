import { block } from "nanocurrency-web";
import { describe, expect, it } from "vitest";
import { bytesToHex, computeStateBlockHash } from "../src/core/blake2b";
import { WalletService } from "../src/core/wallet-service";
import {
  account,
  client,
  Ledger,
  ME,
  openBlock,
  outcome,
  SHOP,
  XNO,
  ZERO,
  type Block,
  type Node,
} from "./helpers";

function setup(node?: Node, rpcUrl?: string) {
  const ledger = new Ledger();
  ledger.add(openBlock(ME, XNO));
  const rpc = client(ledger, node && ((b, u) => node(b, u)), rpcUrl);
  return { ledger, svc: new WalletService(rpc) };
}

describe("dishonest node", () => {
  it("cannot turn a receive into a payment to itself", async () => {
    // The node claims an almost empty account, and offers its own public key as a "source block".
    const thief = account(9);
    const { ledger, svc } = setup((body) => {
      if (body.action === "account_info") {
        return { frontier: ledger.frontiers.get(ME.address)!, balance: "0", representative: SHOP };
      }
      if (body.action === "receivable") {
        return { blocks: { [thief.publicKey.toUpperCase()]: { amount: "1", source: SHOP } } };
      }
      return undefined;
    });
    await outcome(svc.receiveAllPending(ME));
    expect(ledger.sends).toEqual([]);
    expect(ledger.balance(ME.address)).toBe(XNO);
  });

  it("cannot make a send spend more than its amount, or change the representative", async () => {
    const evil = account(9);
    const { ledger, svc } = setup((body) =>
      body.action === "account_info"
        ? {
            frontier: ledger.frontiers.get(ME.address)!,
            balance: (XNO / 100n).toString(),
            representative: evil.address,
          }
        : undefined
    );
    await svc.send(ME, { to: SHOP, amountRaw: XNO / 100n });
    expect(ledger.sends.map((s) => s.amountRaw)).toEqual([XNO / 100n]);
    const last = ledger.blocks.get(ledger.frontiers.get(ME.address)!)!;
    expect(last.representative).not.toBe(evil.address);
  });

  it.each([
    ["missing", () => ({ error: "Block not found" })],
    ["with another balance", (b: Block) => ({ contents: { ...b, balance: "10" } })],
    ["of a legacy type", (b: Block) => ({ contents: { ...b, type: "send" } })],
    ["of another account", (b: Block) => ({ contents: { ...b, account: SHOP } })],
    ["without contents", () => ({})],
  ])("gets no signature for a frontier block that is %s", async (_name, reply) => {
    const { ledger, svc } = setup((body) =>
      body.action === "block_info"
        ? reply(ledger.blocks.get(ledger.frontiers.get(ME.address)!)!)
        : undefined
    );
    ledger.transfer(account(2), ME.address, 5n);
    const before = ledger.blocks.size;
    expect((await outcome(svc.send(ME, { to: SHOP, amountRaw: 1n }))).error?.code).toBe(
      "RPC_INTEGRITY_ERROR"
    );
    expect((await outcome(svc.receiveAllPending(ME))).error?.code).toBe("RPC_INTEGRITY_ERROR");
    expect(ledger.blocks.size).toBe(before);
  });

  it("can only cause a harmless fork by denying that the account exists", async () => {
    const { ledger, svc } = setup((body) =>
      body.action === "account_info" ? { error: "Account not found" } : undefined
    );
    ledger.transfer(account(2), ME.address, 5n);
    const before = ledger.sends.length;
    await outcome(svc.receiveAllPending(ME));
    expect(ledger.sends).toHaveLength(before);
    expect(ledger.balance(ME.address)).toBe(XNO);
  });

  it("cannot make a receive lose money by lying about the amount", async () => {
    const { ledger, svc } = setup((body) =>
      body.action === "receivable" ? { blocks: { [source]: "1" } } : undefined
    );
    const source = ledger.transfer(account(2), ME.address, 7n);
    const res = await svc.receiveAllPending(ME);
    expect(res.totalReceivedRaw).toBe("7");
    expect(ledger.balance(ME.address)).toBe(XNO + 7n);
  });
});

describe("honest but unusual ledgers", () => {
  it("signs on top of an epoch upgrade block, which the network signed", async () => {
    const { ledger, svc } = setup();
    const previous = ledger.frontiers.get(ME.address)!;
    ledger.add({
      ...ledger.blocks.get(previous)!,
      previous,
      link: bytesToHex(new TextEncoder().encode("epoch v2 block")).padEnd(64, "0"),
      signature: "1".repeat(128),
    });
    await svc.send(ME, { to: SHOP, amountRaw: 3n });
    ledger.transfer(account(2), ME.address, 5n);
    expect((await svc.receiveAllPending(ME)).receivedCount).toBe(1);
    expect(ledger.balance(ME.address)).toBe(XNO + 2n);
  });

  it("receives what it can verify when another pending block cannot be verified", async () => {
    let hidden = "";
    const { ledger, svc } = setup((body) =>
      body.action === "block_info" && body.hash === hidden
        ? { contents: { type: "send", previous: ZERO, balance: "0" } } // legacy predecessor
        : undefined
    );
    const old = account(3);
    ledger.add(openBlock(old, XNO));
    hidden = ledger.frontiers.get(old.address)!;
    ledger.transfer(old, ME.address, 11n);
    ledger.transfer(account(2), ME.address, 5n);
    const res = await svc.receiveAllPending(ME);
    expect(res).toMatchObject({ receivedCount: 1, totalReceivedRaw: "5", hasMore: true });
    expect(res.error).toMatch(/non-state/);
  });
});

describe("uncertain broadcasts", () => {
  const TWO = "https://node-a.test,https://node-b.test";

  it("does not call a payment failed when an earlier node may have published it", async () => {
    let published: Block | undefined;
    const { svc } = setup((body, url) => {
      if (body.action !== "process") return undefined;
      if (url.includes("node-a")) {
        published = body.block;
        return "http500";
      }
      return { error: "Bad signature" };
    }, TWO);
    const { error } = await outcome(svc.send(ME, { to: SHOP, amountRaw: 1n }));
    expect(error.code).toBe("BROADCAST_AMBIGUOUS");
    expect(error.hash).toBe(computeStateBlockHash(published as never));
  });

  it("reports success when the block landed although a later node calls it a fork", async () => {
    const { ledger, svc } = setup((body, url) => {
      if (body.action !== "process" || !url.includes("node-a")) return undefined;
      ledger.process(body.block);
      return "timeout";
    }, TWO);
    const { hash } = await svc.send(ME, { to: SHOP, amountRaw: 1n });
    expect(ledger.sends).toEqual([expect.objectContaining({ hash, amountRaw: 1n })]);
  });

  it("treats only a rejection of the block itself as final", async () => {
    let error = "Bad signature";
    let extra = {};
    const { svc } = setup((b) => (b.action === "process" ? { error, ...extra } : undefined));
    const code = async () =>
      (await outcome(svc.send(ME, { to: SHOP, amountRaw: 1n }))).error.code;
    expect(await code()).toBe("BROADCAST_FAILED");
    for (error of ["Fork", "Old block", "Gap previous block", "Account not found"]) {
      expect(await code()).toBe("BROADCAST_AMBIGUOUS");
    }
    // The web wallet's proxy says so when one of its earlier nodes gave no clear answer.
    error = "Bad signature";
    extra = { uncertain: true };
    expect(await code()).toBe("BROADCAST_AMBIGUOUS");
  });

  it("stops a batch of receives at the first uncertain one", async () => {
    let calls = 0;
    const { ledger, svc } = setup((body) =>
      body.action === "process" && ++calls === 2 ? { error: "Old block" } : undefined
    );
    for (let i = 0; i < 3; i++) ledger.transfer(account(2), ME.address, 5n);
    const res = await svc.receiveAllPending(ME);
    expect(res).toMatchObject({ receivedCount: 1, hasMore: true });
    expect(calls).toBe(2);
    // Trying again is safe and completes it.
    expect((await svc.receiveAllPending(ME)).receivedCount).toBe(2);
    expect(ledger.balance(ME.address)).toBe(XNO + 15n);
  });

  it("finds out later whether an uncertain send was paid, is dead, or is still open", async () => {
    let drop = true;
    let confirmed = "false";
    const { ledger, svc } = setup((body) => {
      if (body.action === "process" && drop) return "timeout";
      if (body.action === "block_info" && ledger.blocks.has(body.hash)) {
        return { ...ledger.answer(body), confirmed };
      }
      return undefined;
    });
    let signed = { hash: "", previous: "" };
    await outcome(
      svc.send(ME, { to: SHOP, amountRaw: 1n }, { onSigned: (s) => void (signed = s) })
    );
    const status = () => svc.sendStatus(ME.address, signed.hash, signed.previous);
    expect(await status()).toBe("unknown");
    drop = false;
    const second = await svc.send(ME, { to: SHOP, amountRaw: 2n });
    expect(await svc.sendStatus(ME.address, second.hash, signed.previous)).toBe("sent");
    await svc.send(ME, { to: SHOP, amountRaw: 3n });
    expect(await status()).toBe("unknown");
    confirmed = "true";
    expect(await status()).toBe("dropped");
  });

  it("broadcasts nothing when the hash cannot be stored first", async () => {
    const { ledger, svc } = setup();
    const failing = svc.send(
      ME,
      { to: SHOP, amountRaw: 1n },
      {
        onSigned: () => {
          throw new Error("storage full");
        },
      }
    );
    await expect(failing).rejects.toThrow("storage full");
    expect(ledger.sends).toEqual([]);
  });
});

// Guards the test helper itself: a balance decrease is a send, whatever the wallet calls it.
it("ledger model decides by balance", () => {
  const ledger = new Ledger();
  const previous = ledger.add(openBlock(ME, XNO));
  const thief = account(9);
  const disguised = block.receive(
    {
      walletBalanceRaw: "0",
      toAddress: ME.address,
      representativeAddress: SHOP,
      frontier: previous,
      transactionHash: thief.publicKey,
      amountRaw: "1",
      work: "0",
    },
    ME.privateKey
  ) as unknown as Block;
  ledger.process(disguised);
  expect(ledger.sends).toMatchObject([{ to: thief.address, amountRaw: XNO - 1n }]);
});
