import { describe, it, expect } from "vitest";
import { block as nanoBlock, tools } from "nanocurrency-web";
import { computeStateBlockHash } from "../src/core/blake2b";
import { MockNanoWalletRpcClient, sanitizeCanonicalBlock } from "../src/core/rpc";
import { xnoToRaw } from "../src/core/units";
import { createNewWallet } from "../src/core/vault";
import { WalletService } from "../src/core/wallet-service";

const MERCHANT =
  "nano_1b5ggqf3bue5urkm3k6xh9a5iwz6jsqi5d8kd3br5h1gomrmbjofn4a7e11d";

describe("WalletService (verified-state signing & lost-reply recovery)", () => {
  it("uses subtype open on first receive, subtype receive on subsequent blocks, and serializes concurrent sends", async () => {
    const rpc = new MockNanoWalletRpcClient();
    const { account } = await createNewWallet("password123", 500);
    const { account: sender } = await createNewWallet("password123", 500);
    const svc = new WalletService(rpc);

    const initialBal = await svc.getBalance(account);
    expect(initialBal.unopened).toBe(true);
    await expect(
      svc.send(account, { to: MERCHANT, amountRaw: xnoToRaw("0.001") })
    ).rejects.toMatchObject({ code: "ACCOUNT_UNOPENED" });

    // Seed two genuine signed send blocks from sender
    rpc.addReceivable(account.address, "A".repeat(64), xnoToRaw("0.05"), sender.address, {
      senderAddress: sender.address,
      senderPrivateKey: sender.privateKey,
    });
    rpc.addReceivable(account.address, "B".repeat(64), xnoToRaw("0.05"), sender.address, {
      senderAddress: sender.address,
      senderPrivateKey: sender.privateKey,
    });

    const received = await svc.receiveAllPending(account);
    expect(received.receivedCount).toBe(2);
    expect(received.totalReceivedRaw).toBe(xnoToRaw("0.1").toString());
    expect(rpc.processedBlocks[0].subtype).toBe("open");
    expect(rpc.processedBlocks[1].subtype).toBe("receive");

    // Simulate PoW latency and fire 3 concurrent sends — mutex prevents frontier fork!
    rpc.setWorkDelayMs(15);
    const results = await Promise.all([
      svc.send(account, { to: MERCHANT, amountRaw: xnoToRaw("0.01") }),
      svc.send(account, { to: MERCHANT, amountRaw: xnoToRaw("0.02") }),
      svc.send(account, { to: MERCHANT, amountRaw: xnoToRaw("0.03") }),
    ]);

    expect(results).toHaveLength(3);
    for (const r of results) {
      expect(tools.verifyBlock(account.publicKey, r.block)).toBe(true);
    }

    const finalBal = await svc.getBalance(account);
    expect(finalBal.confirmedXno).toBe("0.04");

    await expect(
      svc.send(account, { to: MERCHANT, amountRaw: xnoToRaw("1") })
    ).rejects.toMatchObject({ code: "INSUFFICIENT_BALANCE" });
  });

  it("blocks dishonest RPC attacks: fake balance=0 receive drain & lying send balance", async () => {
    const rpc = new MockNanoWalletRpcClient();
    const { account } = await createNewWallet("password123", 500);
    const { account: attacker } = await createNewWallet("password123", 500);
    const svc = new WalletService(rpc);

    // Real account has 1 XNO in its signed frontier block.
    rpc.seedAccount(account.address, {
      balanceRaw: xnoToRaw("1"),
      privateKey: account.privateKey,
    });
    const realFrontier = rpc.accounts.get(account.address)!.frontier;

    // Attack 1 (Critical): Dishonest RPC reports balance=0 and passes attacker pubkey as receivable hash
    const origAccountInfo = rpc.accountInfo.bind(rpc);
    rpc.accountInfo = async (addr) => {
      const info = await origAccountInfo(addr);
      return { ...info, balance: "0" };
    };
    rpc.addReceivable(account.address, attacker.publicKey, "100");
    await expect(svc.receiveAllPending(account)).rejects.toMatchObject({
      code: "RPC_INTEGRITY_ERROR",
    });
    expect(rpc.processedBlocks).toHaveLength(0);

    // Attack 2 (High): Dishonest RPC lies about account_info.balance on send()
    // Verified frontier says 1 XNO, so a 0.01 XNO send MUST leave 0.99 XNO (NOT drain the account)!
    const sent = await svc.send(account, { to: MERCHANT, amountRaw: xnoToRaw("0.01") });
    expect(sent.block.balance).toBe(xnoToRaw("0.99").toString());
    expect(tools.verifyBlock(account.publicKey, sent.block)).toBe(true);

    // Attack 3: Tampered frontier block signature MUST fail closed
    const realBlock = rpc.blocks.get(realFrontier)!;
    rpc.blocks.set(realFrontier, { ...realBlock, signature: "0".repeat(128) });
    rpc.accountInfo = async () => ({
      unopened: false,
      frontier: realFrontier,
      balance: xnoToRaw("1").toString(),
      representative: MERCHANT,
    });
    await expect(
      svc.send(account, { to: MERCHANT, amountRaw: xnoToRaw("0.01") })
    ).rejects.toMatchObject({ code: "RPC_INTEGRITY_ERROR" });

    // Attack 4: Valid source block targeting someone ELSE must be rejected on receive
    const otherRpc = new MockNanoWalletRpcClient();
    const { account: sender } = await createNewWallet("password123", 500);
    const { account: victim } = await createNewWallet("password123", 500);
    const { account: third } = await createNewWallet("password123", 500);
    const open = sanitizeCanonicalBlock(
      nanoBlock.receive(
        {
          walletBalanceRaw: "0",
          toAddress: sender.address,
          representativeAddress: MERCHANT,
          frontier: "0".repeat(64),
          transactionHash: "C".repeat(64),
          amountRaw: xnoToRaw("1").toString(),
          work: "0000000000000001",
        },
        sender.privateKey
      )
    );
    const openHash = computeStateBlockHash(open)!;
    const sendToThird = sanitizeCanonicalBlock(
      nanoBlock.send(
        {
          walletBalanceRaw: xnoToRaw("1").toString(),
          fromAddress: sender.address,
          toAddress: third.address,
          representativeAddress: MERCHANT,
          frontier: openHash,
          amountRaw: xnoToRaw("0.5").toString(),
          work: "0000000000000002",
        },
        sender.privateKey
      )
    );
    const sendHash = computeStateBlockHash(sendToThird)!;
    otherRpc.blocks.set(openHash, open);
    otherRpc.blocks.set(sendHash, sendToThird);
    otherRpc.addReceivable(victim.address, sendHash, xnoToRaw("0.5"));

    const victimSvc = new WalletService(otherRpc);
    await expect(victimSvc.receiveAllPending(victim)).rejects.toMatchObject({
      code: "RPC_INTEGRITY_ERROR",
    });
  });

  it("recovers lost broadcast replies via block_info and throws BROADCAST_AMBIGUOUS when unknown", async () => {
    const rpc = new MockNanoWalletRpcClient();
    const { account } = await createNewWallet("password123", 500);
    rpc.seedAccount(account.address, {
      balanceRaw: xnoToRaw("1"),
      privateKey: account.privateKey,
    });
    const svc = new WalletService(rpc);

    // Case 1: Block lands on-chain, but HTTP reply throws network error
    const origProcess = rpc.process.bind(rpc);
    rpc.process = async (blk, subtype) => {
      await origProcess(blk, subtype);
      throw new Error("Connection reset by peer");
    };
    const recovered = await svc.send(account, { to: MERCHANT, amountRaw: xnoToRaw("0.01") });
    expect(recovered.hash).toMatch(/^[0-9A-F]{64}$/);
    expect(rpc.processedBlocks).toHaveLength(1);

    // Case 2: Network error AND block is NOT found on-chain -> BROADCAST_AMBIGUOUS
    rpc.process = async () => {
      throw new Error("Socket hang up");
    };
    await expect(
      svc.send(account, { to: MERCHANT, amountRaw: xnoToRaw("0.01") })
    ).rejects.toMatchObject({ code: "BROADCAST_AMBIGUOUS" });
  });

  it("returns partial results when receiveAllPending fails midway", async () => {
    const rpc = new MockNanoWalletRpcClient();
    const { account } = await createNewWallet("password123", 500);
    const { account: sender } = await createNewWallet("password123", 500);
    const svc = new WalletService(rpc);

    rpc.addReceivable(account.address, "1".repeat(64), xnoToRaw("0.02"), sender.address, {
      senderAddress: sender.address,
      senderPrivateKey: sender.privateKey,
    });
    rpc.addReceivable(account.address, "2".repeat(64), xnoToRaw("0.03"), sender.address, {
      senderAddress: sender.address,
      senderPrivateKey: sender.privateKey,
    });

    // Fail the 2nd process call
    let count = 0;
    const origProcess = rpc.process.bind(rpc);
    rpc.process = async (block, subtype) => {
      count += 1;
      if (count === 2) return { error: "Temporary RPC failure" };
      return origProcess(block, subtype);
    };

    const res = await svc.receiveAllPending(account);
    expect(res.receivedCount).toBe(1);
    expect(res.totalReceivedRaw).toBe(xnoToRaw("0.02").toString());
    expect(res.error).toMatch(/Temporary RPC failure/);
    expect(res.hasMore).toBe(true);
  });
});
