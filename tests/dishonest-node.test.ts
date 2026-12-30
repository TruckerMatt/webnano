import { block } from "nanocurrency-web";
import { tools } from "nanocurrency-web";
import { describe, expect, it, vi } from "vitest";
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

const EPOCH_LINK = bytesToHex(new TextEncoder().encode("epoch v2 block"), true).padEnd(64, "0");
/** Only the network can sign real epoch blocks, so the tests put their own key in its place. */
vi.mock("../src/core/epoch", async () => {
  const { wallet } = await import("nanocurrency-web"); // the same key as account(7)
  const { publicKey } = wallet.legacyAccounts("0".repeat(60) + "BEE7", 0, 0)[0];
  const link = Array.from("epoch v2 block", (c) => c.charCodeAt(0).toString(16))
    .join("")
    .toUpperCase()
    .padEnd(64, "0");
  return { EPOCH_SIGNERS: new Map([[link, publicKey]]) };
});

/** An epoch block for `address` signed by `signer`, which changes the balance by `extra`. */
function epochBlock(ledger: Ledger, address: string, signer = account(7), extra = 0n): Block {
  const previous = ledger.frontiers.get(address)!;
  return block.send(
    {
      walletBalanceRaw: (ledger.balance(address) + extra).toString(),
      fromAddress: address,
      toAddress: tools.publicKeyToAddress(EPOCH_LINK),
      representativeAddress: ledger.blocks.get(previous)!.representative,
      frontier: previous,
      amountRaw: "0",
      work: "0",
    },
    signer.privateKey
  ) as unknown as Block;
}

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

describe("blocks that a node must not get past the checks", () => {
  it("an older block of ours as the current frontier", async () => {
    const { ledger, svc } = setup((body) =>
      body.action === "block_info" && body.hash === ledger.frontiers.get(ME.address)
        ? { confirmed: "true", contents: older }
        : undefined
    );
    const older = ledger.blocks.get(ledger.frontiers.get(ME.address)!)!;
    await new WalletService(client(ledger)).send(ME, { to: SHOP, amountRaw: XNO / 2n });
    ledger.transfer(account(2), ME.address, 5n);
    const before = ledger.blocks.size;
    expect((await outcome(svc.send(ME, { to: SHOP, amountRaw: 1n }))).error?.code).toBe(
      "RPC_INTEGRITY_ERROR"
    );
    expect((await outcome(svc.receiveAllPending(ME))).error?.code).toBe("RPC_INTEGRITY_ERROR");
    expect(ledger.blocks.size).toBe(before);
  });

  it("a false account balance, when the block to receive is genuine", async () => {
    let signed: Block | undefined;
    const { ledger, svc } = setup((body) => {
      if (body.action === "process") signed = body.block;
      return body.action === "account_info"
        ? { frontier: ledger.frontiers.get(ME.address)!, balance: "0", representative: SHOP }
        : undefined;
    });
    ledger.transfer(account(2), ME.address, 5n);
    await outcome(svc.receiveAllPending(ME));
    expect(signed).toMatchObject({ balance: (XNO + 5n).toString() });
    expect(signed!.representative).not.toBe(SHOP);
    expect(ledger.balance(ME.address)).toBe(XNO + 5n);
  });

  it("the frontier of another account", async () => {
    const other = account(2);
    const { ledger, svc } = setup((body) =>
      body.action === "account_info"
        ? { frontier: ledger.frontiers.get(other.address)!, balance: "1", representative: SHOP }
        : undefined
    );
    ledger.add(openBlock(other, 50n * XNO));
    let signed = false;
    const { error } = await outcome(
      svc.send(ME, { to: SHOP, amountRaw: 1n }, { onSigned: () => void (signed = true) })
    );
    expect(error?.code).toBe("RPC_INTEGRITY_ERROR");
    expect(signed).toBe(false);
  });

  it("a block that names our key but sends nothing, or takes money in", async () => {
    let tried = false;
    let source = "";
    const { ledger, svc } = setup((body) => {
      if (body.action === "process") tried = true;
      return body.action === "receivable" ? { blocks: { [source]: "5" } } : undefined;
    });
    const thief = account(3);
    const previous = ledger.add(openBlock(thief, 10n));
    for (const amountRaw of ["0", "4"]) {
      // Signed by the thief: like a send to us, but its balance does not go down.
      const disguised = block.receive(
        {
          walletBalanceRaw: "10",
          toAddress: thief.address,
          representativeAddress: SHOP,
          frontier: previous,
          transactionHash: ME.publicKey,
          amountRaw,
          work: "0",
        },
        thief.privateKey
      ) as unknown as Block;
      source = computeStateBlockHash(disguised as never)!;
      ledger.blocks.set(source, disguised);
      expect((await outcome(svc.receiveAllPending(ME))).error?.code).toBe("RPC_INTEGRITY_ERROR");
    }
    expect(tried).toBe(false);
  });

  it("an epoch block that it invented, or that changes the balance", async () => {
    for (const [signer, extra] of [
      [account(9), 0n],
      [account(7), 1n],
    ] as const) {
      const { ledger, svc } = setup();
      ledger.add(epochBlock(ledger, ME.address, signer, extra));
      expect((await outcome(svc.send(ME, { to: SHOP, amountRaw: 1n }))).error?.code).toBe(
        "RPC_INTEGRITY_ERROR"
      );
      // As predecessor of a payment to us it would hide how much that payment is worth.
      const wallet = setup();
      const sender = account(3);
      wallet.ledger.add(openBlock(sender, 10n));
      wallet.ledger.add(epochBlock(wallet.ledger, sender.address, signer, extra));
      wallet.ledger.transfer(sender, ME.address, 5n);
      expect((await outcome(wallet.svc.receiveAllPending(ME))).error?.code).toBe(
        "RPC_INTEGRITY_ERROR"
      );
    }
  });

  it("knows the network's real epoch signers", async () => {
    const { EPOCH_SIGNERS } =
      await vi.importActual<typeof import("../src/core/epoch")>("../src/core/epoch");
    expect(EPOCH_SIGNERS.get(EPOCH_LINK)).toBe(
      tools
        .addressToPublicKey("nano_3qb6o6i1tkzr6jwr5s7eehfxwg9x6eemitdinbpi7u8bjjwsgqfj4wzser3x")
        .toUpperCase()
    );
    expect([...EPOCH_SIGNERS.values()][0]).toBe(tools.addressToPublicKey(SHOP).toUpperCase());
  });
});

describe("honest but unusual ledgers", () => {
  it("signs on top of an epoch upgrade block, which the network signed", async () => {
    const { ledger, svc } = setup();
    ledger.add(epochBlock(ledger, ME.address));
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

  it("reports only a rejection of the block itself as failed, and names the block", async () => {
    let error = "Bad signature";
    let extra = {};
    const { svc } = setup((b) => (b.action === "process" ? { error, ...extra } : undefined));
    const code = async () =>
      (await outcome(svc.send(ME, { to: SHOP, amountRaw: 1n }))).error.code;
    expect((await outcome(svc.send(ME, { to: SHOP, amountRaw: 1n }))).error).toMatchObject({
      code: "BROADCAST_FAILED",
      hash: expect.stringMatching(/^[0-9A-F]{64}$/),
    });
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

  it("calls a send dead only once a confirmed block has its place, and looks again until then", async () => {
    let drop = true;
    let confirmed = "false";
    const { ledger, svc } = setup((body) => {
      if (body.action === "process" && drop) return "timeout";
      if (body.action === "block_info" && ledger.blocks.has(body.hash)) {
        return { ...ledger.answer(body), confirmed };
      }
      return undefined;
    });
    let lost = { hash: "", previous: "", to: SHOP, amountRaw: "1" };
    await outcome(
      svc.send(ME, { to: SHOP, amountRaw: 1n }, { onSigned: (s) => void (lost = { ...lost, ...s }) })
    );
    drop = false;
    // Nothing is in its place yet.
    expect((await svc.findSends(ME.address, [lost])).dropped).toEqual([]);
    const taker = await svc.send(ME, { to: SHOP, amountRaw: 2n });
    await svc.send(ME, { to: SHOP, amountRaw: 3n });
    const before = await svc.findSends(ME.address, [lost]);
    expect(before).toMatchObject({ landed: [], dropped: [] });
    const search = before.progress.get(lost.hash)!;
    expect(search.next).toBe(taker.hash);
    confirmed = "true";
    const after = await svc.findSends(ME.address, [{ ...lost, search }]);
    expect(after).toMatchObject({ landed: [], dropped: [lost.hash] });
    expect(after.progress.get(lost.hash)!.next).toBeUndefined();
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
