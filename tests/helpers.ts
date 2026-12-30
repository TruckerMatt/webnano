import { block, tools, wallet } from "nanocurrency-web";
import { computeStateBlockHash } from "../src/core/blake2b";
import {
  WebNanoController,
  type ControllerHooks,
  type LocalStoreData,
  type SessionStoreData,
  type StorageAdapter,
} from "../src/core/controller";
import { HttpNanoWalletRpcClient } from "../src/core/rpc";
import type { DerivedAccount } from "../src/core/vault";

export const XNO = 10n ** 30n;
export const ZERO = "0".repeat(64);
export const REP = "nano_1b5ggqf3bue5urkm3k6xh9a5iwz6jsqi5d8kd3br5h1gomrmbjofn4a7e11d";
export const SHOP = "nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3";

export function account(n: number): DerivedAccount {
  const { address, publicKey, privateKey } = wallet.legacyAccounts(
    "0".repeat(60) + "BEE" + n,
    0,
    0
  )[0];
  return { address, publicKey, privateKey };
}
export const ME = account(1);

export type Block = Record<string, string>;
type Transfer = { hash: string; from: string; to: string; amountRaw: bigint };

export function openBlock(acct: DerivedAccount, balanceRaw: bigint): Block {
  return block.receive(
    {
      walletBalanceRaw: "0",
      toAddress: acct.address,
      representativeAddress: REP,
      frontier: ZERO,
      transactionHash: "A".repeat(64),
      amountRaw: balanceRaw.toString(),
      work: "0000000000000001",
    },
    acct.privateKey
  ) as unknown as Block;
}

/**
 * The real ledger behind one or more simulated nodes. As on the network, the change of the balance
 * alone decides whether a block sends or receives, whatever "subtype" the wallet states.
 */
export class Ledger {
  readonly blocks = new Map<string, Block>();
  readonly frontiers = new Map<string, string>();
  readonly sends: Transfer[] = [];
  readonly received = new Set<string>();

  add(b: Block): string {
    const hash = computeStateBlockHash(b as never)!;
    this.blocks.set(hash, b);
    this.frontiers.set(b.account, hash);
    return hash;
  }

  balance(address: string): bigint {
    const frontier = this.frontiers.get(address);
    return frontier ? BigInt(this.blocks.get(frontier)!.balance) : 0n;
  }

  /** A genuine transfer to `to`, waiting to be received. */
  transfer(from: DerivedAccount, to: string, amountRaw: bigint): string {
    if (!this.frontiers.has(from.address)) this.add(openBlock(from, 1000n * XNO));
    const b = block.send(
      {
        walletBalanceRaw: this.balance(from.address).toString(),
        fromAddress: from.address,
        toAddress: to,
        representativeAddress: REP,
        frontier: this.frontiers.get(from.address)!,
        amountRaw: amountRaw.toString(),
        work: "0000000000000001",
      },
      from.privateKey
    ) as unknown as Block;
    return (this.process(b) as { hash: string }).hash;
  }

  process(b: Block): Record<string, unknown> {
    const hash = computeStateBlockHash(b as never)!;
    const previous = b.previous.toUpperCase();
    const link = b.link.toUpperCase();
    if (this.blocks.has(hash)) return { error: "Old block" };
    if (!tools.verifyBlock(tools.addressToPublicKey(b.account), b as never)) {
      return { error: "Bad signature" };
    }
    if (previous !== (this.frontiers.get(b.account) ?? ZERO)) return { error: "Fork" };
    const delta = this.balance(b.account) - BigInt(b.balance);
    if (delta > 0n) {
      const to = tools.publicKeyToAddress(link);
      this.sends.push({ hash, from: b.account, to, amountRaw: delta });
    } else {
      const source = this.sends.find((s) => s.hash === link);
      if (!source || source.to !== b.account || this.received.has(link)) {
        return { error: "Unreceivable" };
      }
      if (source.amountRaw !== -delta) return { error: "Balance and amount delta don't match" };
      this.received.add(link);
    }
    this.blocks.set(hash, b);
    this.frontiers.set(b.account, hash);
    return { hash };
  }

  answer(body: Record<string, any>): Record<string, unknown> {
    switch (body.action) {
      case "account_info": {
        const frontier = this.frontiers.get(body.account);
        return frontier
          ? {
              frontier,
              balance: this.balance(body.account).toString(),
              representative: this.blocks.get(frontier)!.representative,
            }
          : { error: "Account not found" };
      }
      case "receivable":
        return {
          blocks: Object.fromEntries(
            this.sends
              .filter((s) => s.to === body.account && !this.received.has(s.hash))
              .map((s) => [s.hash, { amount: s.amountRaw.toString(), source: s.from }])
          ),
        };
      case "block_info": {
        const b = this.blocks.get(body.hash);
        return b
          ? { block_account: b.account, confirmed: "true", contents: b }
          : { error: "Block not found" };
      }
      case "work_generate":
        return { work: "0123456789abcdef" };
      case "process":
        return this.process(body.block);
      default:
        return { error: "Unhandled" };
    }
  }
}

export type NodeReply = Record<string, unknown> | "timeout" | "http500" | undefined;
/** May replace the ledger's answer; undefined means "answer honestly". */
export type Node = (
  body: Record<string, any>,
  url: string
) => NodeReply | Promise<NodeReply>;

export function client(
  ledger: Ledger,
  node: Node = () => undefined,
  rpcUrl = "https://node-a.test"
): HttpNanoWalletRpcClient {
  return new HttpNanoWalletRpcClient(rpcUrl, {
    fetchImpl: (async (url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      const reply = await node(body, url);
      if (reply === "timeout") throw new Error("timed out");
      if (reply === "http500") return new Response("oops", { status: 500 });
      return Response.json(reply ?? ledger.answer(body));
    }) as typeof fetch,
  });
}

export function memoryStorage() {
  const local = new Map<string, unknown>();
  const session = new Map<string, unknown>();
  const adapter: StorageAdapter = {
    async getLocal<K extends keyof LocalStoreData>(k: K) {
      return structuredClone(local.get(k)) as LocalStoreData[K];
    },
    async setLocal(k, v) {
      local.set(k, structuredClone(v));
    },
    async removeLocal(keys) {
      for (const k of keys) local.delete(k);
    },
    async getSession<K extends keyof SessionStoreData>(k: K) {
      return structuredClone(session.get(k)) as SessionStoreData[K];
    },
    async setSession(k, v) {
      session.set(k, structuredClone(v));
    },
    async clearSession() {
      session.clear();
    },
  };
  return { adapter, local, session };
}

export const PASSWORD = "password123";

/** An unlocked extension wallet of ME that owns 1 XNO, and a popup that waits for the test. */
export async function extensionWallet(node?: Node, hooks: ControllerHooks = {}, rpcUrl?: string) {
  const ledger = new Ledger();
  ledger.add(openBlock(ME, XNO));
  const storage = memoryStorage();
  const popups: string[] = [];
  const makeController = () =>
    new WebNanoController(storage.adapter, {
      createRpc: () => client(ledger, node, rpcUrl),
      openApprovalPopup: (id) => void popups.push(id),
      pbkdf2Iterations: 500,
      minPbkdf2Iterations: 500,
      ...hooks,
    });
  const controller = makeController();
  await controller.importSeed("0".repeat(60) + "BEE1", PASSWORD);
  const popup = async (n = 1) => {
    while (popups.length < n) await new Promise((r) => setTimeout(r, 1));
    return popups[n - 1];
  };
  return { ledger, storage, controller, makeController, popups, popup };
}

export const outcome = (p: Promise<unknown>) =>
  p.then(
    (value) => ({ value, error: undefined }),
    (error) => ({ value: undefined, error })
  ) as Promise<{ value: any; error: any }>;
