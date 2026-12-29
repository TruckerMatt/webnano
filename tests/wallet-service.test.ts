import { describe, it, expect } from "vitest";
import { tools } from "nanocurrency-web";
import { MockNanoWalletRpcClient } from "../src/core/rpc";
import { xnoToRaw } from "../src/core/units";
import { createNewWallet } from "../src/core/vault";
import { WalletService } from "../src/core/wallet-service";

const MERCHANT =
  "nano_1b5ggqf3bue5urkm3k6xh9a5iwz6jsqi5d8kd3br5h1gomrmbjofn4a7e11d";

describe("WalletService", () => {
  it("uses subtype open on first receive, subtype receive on subsequent blocks, and serializes concurrent sends", async () => {
    const rpc = new MockNanoWalletRpcClient();
    const { account } = await createNewWallet("password123", 500);
    const svc = new WalletService(rpc);

    const initialBal = await svc.getBalance(account);
    expect(initialBal.unopened).toBe(true);
    await expect(
      svc.send(account, { to: MERCHANT, amountRaw: xnoToRaw("0.001") })
    ).rejects.toMatchObject({ code: "ACCOUNT_UNOPENED" });

    // Seed two pending blocks
    rpc.addReceivable(account.address, "A".repeat(64), xnoToRaw("0.05"));
    rpc.addReceivable(account.address, "B".repeat(64), xnoToRaw("0.05"));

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

  it("returns partial results when receiveAllPending fails midway", async () => {
    const rpc = new MockNanoWalletRpcClient();
    const { account } = await createNewWallet("password123", 500);
    const svc = new WalletService(rpc);

    rpc.addReceivable(account.address, "1".repeat(64), xnoToRaw("0.02"));
    rpc.addReceivable(account.address, "2".repeat(64), xnoToRaw("0.03"));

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
