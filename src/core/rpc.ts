import { block as nanoBlock } from "nanocurrency-web";
import { computeStateBlockHash } from "./blake2b";
import { DEFINITIVE_REJECTION_RE } from "./broadcast";
import { DEFAULT_REPRESENTATIVE } from "./protocol";

export interface NanoStateBlock {
  type: "state";
  account: string;
  previous: string;
  representative: string;
  balance: string;
  link: string;
  signature: string;
  work: string;
}

export type BlockSubtype = "send" | "receive" | "open";

export interface AccountInfoResponse {
  unopened: boolean;
  frontier: string;
  balance: string;
  representative: string;
  error?: string;
}

export interface ReceivableBlock {
  amount: string;
  source?: string;
}

export interface ProcessResponse {
  hash?: string;
  /** With `uncertain`, the block may have been published in spite of the error. */
  error?: string;
  uncertain?: boolean;
}

export interface AccountHistoryEntry {
  type: "send" | "receive";
  account: string;
  amount: string;
  local_timestamp?: string;
  hash: string;
  height?: string;
}

export interface BlockInfoResponse {
  block_account?: string;
  amount?: string;
  balance?: string;
  confirmed?: boolean;
  contents?: NanoStateBlock | string;
}

export interface NanoWalletRpcClient {
  accountInfo(address: string): Promise<AccountInfoResponse>;
  blockInfo(hash: string): Promise<BlockInfoResponse | null>;
  receivable(address: string, count?: number): Promise<Record<string, ReceivableBlock>>;
  workGenerate(hash: string, subtype: BlockSubtype): Promise<string>;
  process(block: NanoStateBlock, subtype: BlockSubtype): Promise<ProcessResponse>;
  accountHistory?(address: string, count?: number): Promise<AccountHistoryEntry[]>;
}

const ZERO_HASH = "0".repeat(64);
const HEX64_RE = /^[0-9a-fA-F]{64}$/;
const UINT_RE = /^\d+$/;
const WORK_SEND_DIFFICULTY = "fffffff800000000";
const WORK_RECEIVE_DIFFICULTY = "fffffe0000000000";

export function sanitizeCanonicalBlock(block: NanoStateBlock): NanoStateBlock {
  return {
    type: "state",
    account: block.account,
    previous: block.previous,
    representative: block.representative,
    balance: block.balance,
    link: block.link,
    signature: block.signature,
    work: block.work,
  };
}

export interface HttpNanoWalletRpcOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  headers?: Record<string, string>;
  /** Optional client-side PoW generator (e.g. nano-pow) tried before remote work_generate. */
  localWorkGenerate?: (hash: string, subtype: BlockSubtype) => Promise<string>;
}

const RETRIABLE_RPC_ERROR_RE =
  /rate.?limit|too many|disabled|not allowed|not supported|unavailable|timeout|timed out|overloaded|connection error|fetcherror/i;

function isRetriableRpcPayloadError(
  action: unknown,
  errMessage: string
): boolean {
  if (RETRIABLE_RPC_ERROR_RE.test(errMessage)) return true;
  if (action === "block_info" && /block not found/i.test(errMessage)) {
    return true;
  }
  return false;
}

export class HttpNanoWalletRpcClient implements NanoWalletRpcClient {
  private readonly rpcUrls: string[];
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly headers: Record<string, string>;
  private readonly localWorkGenerate?: (
    hash: string,
    subtype: BlockSubtype
  ) => Promise<string>;

  constructor(
    rpcUrl: string,
    options: HttpNanoWalletRpcOptions = {}
  ) {
    this.rpcUrls = rpcUrl
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (this.rpcUrls.length === 0) {
      this.rpcUrls = [rpcUrl];
    }
    this.fetchImpl =
      options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.timeoutMs = options.timeoutMs ?? 15_000;
    this.headers = options.headers ?? {};
    this.localWorkGenerate = options.localWorkGenerate;
  }

  private async postJson<T extends Record<string, unknown>>(
    body: Record<string, unknown>,
    rpcUrls = this.rpcUrls
  ): Promise<T> {
    let lastError: Error = new Error("Nano RPC request failed");

    for (let i = 0; i < rpcUrls.length; i++) {
      const targetUrl = rpcUrls[i];
      const hasFallback = i < rpcUrls.length - 1;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        const res = await this.fetchImpl(targetUrl, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...this.headers,
          },
          body: JSON.stringify(body),
          signal: controller.signal,
        });

        let data: unknown;
        try {
          data = await res.json();
        } catch {
          lastError = new Error(`Nano RPC returned invalid JSON (HTTP ${res.status})`);
          if (hasFallback) continue;
          throw lastError;
        }

        if (!res.ok) {
          const msg =
            typeof data === "object" &&
            data !== null &&
            "error" in data &&
            typeof (data as { error?: unknown }).error === "string"
              ? (data as { error: string }).error
              : `Nano RPC failed with HTTP ${res.status}`;
          lastError = new Error(msg);
          if (
            hasFallback &&
            (res.status === 401 ||
              res.status === 403 ||
              res.status === 408 ||
              res.status === 429 ||
              res.status >= 500)
          ) {
            continue;
          }
          throw lastError;
        }

        if (!data || typeof data !== "object" || Array.isArray(data)) {
          lastError = new Error("Nano RPC returned non-object JSON response");
          if (hasFallback) continue;
          throw lastError;
        }

        const errField = (data as { error?: unknown }).error;
        if (
          hasFallback &&
          typeof errField === "string" &&
          isRetriableRpcPayloadError(body.action, errField)
        ) {
          lastError = new Error(errField);
          continue;
        }

        return data as T;
      } catch (err) {
        if (err instanceof Error && err.name === "AbortError") {
          lastError = new Error(`Nano RPC timed out after ${this.timeoutMs}ms`);
        } else if (err instanceof Error) {
          lastError = err;
        } else {
          lastError = new Error("Nano RPC network error");
        }
        if (hasFallback) continue;
        throw lastError;
      } finally {
        clearTimeout(timer);
      }
    }

    throw lastError;
  }

  async accountInfo(address: string): Promise<AccountInfoResponse> {
    let data: Record<string, unknown>;
    try {
      data = await this.postJson({
        action: "account_info",
        account: address,
        representative: "true",
      });
    } catch (err) {
      if (err instanceof Error && /account not found/i.test(err.message)) {
        return {
          unopened: true,
          frontier: ZERO_HASH,
          balance: "0",
          representative: DEFAULT_REPRESENTATIVE,
        };
      }
      throw err;
    }

    if (typeof data.error === "string") {
      if (/account not found/i.test(data.error)) {
        return {
          unopened: true,
          frontier: ZERO_HASH,
          balance: "0",
          representative: DEFAULT_REPRESENTATIVE,
        };
      }
      return {
        unopened: true,
        frontier: ZERO_HASH,
        balance: "0",
        representative: DEFAULT_REPRESENTATIVE,
        error: data.error,
      };
    }

    if (
      typeof data.frontier !== "string" ||
      !HEX64_RE.test(data.frontier) ||
      typeof data.balance !== "string" ||
      !UINT_RE.test(data.balance)
    ) {
      throw new Error("Nano RPC returned malformed account_info response");
    }

    return {
      unopened: false,
      frontier: data.frontier.toUpperCase(),
      balance: data.balance,
      representative:
        typeof data.representative === "string"
          ? data.representative
          : DEFAULT_REPRESENTATIVE,
    };
  }

  async blockInfo(hash: string): Promise<BlockInfoResponse | null> {
    if (!HEX64_RE.test(hash)) {
      throw new Error("Invalid block hash for block_info");
    }
    let data: Record<string, unknown>;
    try {
      data = await this.postJson({
        action: "block_info",
        json_block: "true",
        hash: hash.toUpperCase(),
      });
    } catch (err) {
      if (err instanceof Error && /block not found/i.test(err.message)) {
        return null;
      }
      throw err;
    }

    if (typeof data.error === "string") {
      if (/block not found/i.test(data.error)) return null;
      throw new Error(data.error);
    }

    let contents: NanoStateBlock | string | undefined;
    if (typeof data.contents === "string") {
      contents = data.contents;
    } else if (data.contents && typeof data.contents === "object" && !Array.isArray(data.contents)) {
      contents = data.contents as NanoStateBlock;
    }

    return {
      block_account: typeof data.block_account === "string" ? data.block_account : undefined,
      amount: typeof data.amount === "string" ? data.amount : undefined,
      balance: typeof data.balance === "string" ? data.balance : undefined,
      confirmed: data.confirmed === true || data.confirmed === "true",
      contents,
    };
  }

  async receivable(
    address: string,
    count = 20
  ): Promise<Record<string, ReceivableBlock>> {
    const data = await this.postJson({
      action: "receivable",
      account: address,
      count: String(count),
      source: "true",
    });

    if (typeof data.error === "string") {
      throw new Error(data.error);
    }

    const rawBlocks = data.blocks;
    if (!rawBlocks || typeof rawBlocks !== "object" || Array.isArray(rawBlocks)) {
      return {};
    }

    const result: Record<string, ReceivableBlock> = {};
    for (const [hash, entry] of Object.entries(
      rawBlocks as Record<string, unknown>
    )) {
      if (!HEX64_RE.test(hash)) continue;
      if (typeof entry === "string" && UINT_RE.test(entry)) {
        result[hash.toUpperCase()] = { amount: entry };
      } else if (entry && typeof entry === "object") {
        const obj = entry as { amount?: unknown; source?: unknown };
        if (typeof obj.amount === "string" && UINT_RE.test(obj.amount)) {
          result[hash.toUpperCase()] = {
            amount: obj.amount,
            source: typeof obj.source === "string" ? obj.source : undefined,
          };
        }
      }
    }
    return result;
  }

  async accountHistory(
    address: string,
    count = 15
  ): Promise<AccountHistoryEntry[]> {
    const data = await this.postJson({
      action: "account_history",
      account: address,
      count: String(count),
    });

    if (typeof data.error === "string") {
      if (/account not found/i.test(data.error)) return [];
      throw new Error(data.error);
    }

    const rawHistory = data.history;
    if (!Array.isArray(rawHistory)) return [];

    const out: AccountHistoryEntry[] = [];
    for (const item of rawHistory) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      if (
        (obj.type === "send" || obj.type === "receive") &&
        typeof obj.account === "string" &&
        typeof obj.amount === "string" &&
        UINT_RE.test(obj.amount) &&
        typeof obj.hash === "string" &&
        HEX64_RE.test(obj.hash)
      ) {
        out.push({
          type: obj.type,
          account: obj.account,
          amount: obj.amount,
          hash: obj.hash.toUpperCase(),
          local_timestamp:
            typeof obj.local_timestamp === "string"
              ? obj.local_timestamp
              : undefined,
          height: typeof obj.height === "string" ? obj.height : undefined,
        });
      }
    }
    return out;
  }

  async workGenerate(hash: string, subtype: BlockSubtype): Promise<string> {
    const reqHash = hash.toUpperCase();
    if (this.localWorkGenerate) {
      try {
        const localWork = await this.localWorkGenerate(reqHash, subtype);
        if (/^[0-9a-fA-F]{16}$/.test(localWork)) {
          return localWork.toUpperCase();
        }
      } catch {
        // Fall through to remote RPC work_generate
      }
    }

    const difficulty =
      subtype === "send" ? WORK_SEND_DIFFICULTY : WORK_RECEIVE_DIFFICULTY;

    let data = await this.postJson({
      action: "work_generate",
      hash: reqHash,
      difficulty,
    });

    if (
      typeof data.error === "string" &&
      /difficulty/i.test(data.error)
    ) {
      // Fallback for public RPC proxies that reject custom difficulty parameters.
      data = await this.postJson({
        action: "work_generate",
        hash: reqHash,
      });
    }

    if (typeof data.error === "string") {
      throw new Error(data.error);
    }
    if (typeof data.work !== "string" || !/^[0-9a-fA-F]{16}$/.test(data.work)) {
      throw new Error("Nano RPC returned invalid Proof-of-Work");
    }
    return data.work.toUpperCase();
  }

  /**
   * Offers the block to one node after another until one accepts or definitively rejects it. Once a
   * node gave no clear answer it may have published the block, so no later rejection settles it.
   */
  async process(
    block: NanoStateBlock,
    subtype: BlockSubtype
  ): Promise<ProcessResponse> {
    const body = {
      action: "process",
      json_block: "true",
      subtype,
      block: sanitizeCanonicalBlock(block),
    };
    let lastError = "Nano RPC process request failed";
    let uncertain = false;
    for (const url of this.rpcUrls) {
      let data: Record<string, unknown>;
      try {
        data = await this.postJson(body, [url]);
      } catch (err) {
        lastError = err instanceof Error ? err.message : "Nano RPC network error";
        uncertain = true;
        continue;
      }
      if (typeof data.hash === "string") return { hash: data.hash.toUpperCase() };
      if (typeof data.error !== "string") {
        lastError = "Nano RPC process response missing hash";
        uncertain = true;
        continue;
      }
      lastError = data.error;
      if (data.uncertain !== true && DEFINITIVE_REJECTION_RE.test(lastError)) {
        return uncertain ? { error: lastError, uncertain } : { error: lastError };
      }
      uncertain = true;
    }
    return { error: lastError, uncertain };
  }
}

export interface MockAccountState {
  unopened: boolean;
  frontier: string;
  balance: bigint;
  representative: string;
  receivable: Map<string, ReceivableBlock>;
}

export class MockNanoWalletRpcClient implements NanoWalletRpcClient {
  readonly accounts = new Map<string, MockAccountState>();
  readonly blocks = new Map<string, NanoStateBlock>();
  readonly processedBlocks: Array<{
    hash: string;
    subtype: BlockSubtype;
    block: NanoStateBlock;
  }> = [];
  private seq = 0;
  private failNextProcess: string | null = null;
  private workDelayMs = 0;

  seedAccount(
    address: string,
    opts: {
      balanceRaw?: bigint | string;
      frontier?: string;
      representative?: string;
      unopened?: boolean;
      /** Optional real private key to sign a valid frontier state block for verification. */
      privateKey?: string;
      /** Optional pre-signed frontier block. */
      frontierBlock?: NanoStateBlock;
    } = {}
  ): void {
    const rep = opts.representative ?? DEFAULT_REPRESENTATIVE;
    const balance = BigInt(opts.balanceRaw ?? 0n);
    let frontier = (opts.frontier ?? "1".repeat(64)).toUpperCase();

    if (opts.frontierBlock) {
      const h = computeStateBlockHash(opts.frontierBlock);
      if (!h) throw new Error("Invalid frontierBlock passed to seedAccount");
      frontier = h;
      this.blocks.set(h, sanitizeCanonicalBlock(opts.frontierBlock));
    } else if (opts.privateKey && !opts.unopened) {
      const signed = nanoBlock.receive(
        {
          walletBalanceRaw: "0",
          toAddress: address,
          representativeAddress: rep,
          frontier: ZERO_HASH,
          transactionHash: (opts.frontier ?? "A".repeat(64)).toUpperCase(),
          amountRaw: balance.toString(),
          work: "0000000000000001",
        },
        opts.privateKey
      );
      const canonical = sanitizeCanonicalBlock(signed);
      const h = computeStateBlockHash(canonical)!;
      frontier = h;
      this.blocks.set(h, canonical);
    }

    this.accounts.set(address, {
      unopened: opts.unopened ?? false,
      frontier,
      balance,
      representative: rep,
      receivable: new Map(),
    });
  }

  addReceivable(
    address: string,
    hash: string,
    amountRaw: bigint | string,
    source?: string,
    opts: {
      /** Optional sender keypair to sign a genuine 2-block open+send chain for verification. */
      senderAddress?: string;
      senderPrivateKey?: string;
      /** Optional pre-signed source and previous blocks. */
      sourceBlock?: NanoStateBlock;
      previousBlock?: NanoStateBlock;
    } = {}
  ): string {
    let acct = this.accounts.get(address);
    if (!acct) {
      acct = {
        unopened: true,
        frontier: ZERO_HASH,
        balance: 0n,
        representative: DEFAULT_REPRESENTATIVE,
        receivable: new Map(),
      };
      this.accounts.set(address, acct);
    }

    const amt = BigInt(amountRaw);
    let finalHash = hash.toUpperCase();
    let finalSource = source;

    if (opts.sourceBlock && opts.previousBlock) {
      const prevH = computeStateBlockHash(opts.previousBlock);
      const srcH = computeStateBlockHash(opts.sourceBlock);
      if (!prevH || !srcH) throw new Error("Invalid source/previous blocks");
      this.blocks.set(prevH, sanitizeCanonicalBlock(opts.previousBlock));
      this.blocks.set(srcH, sanitizeCanonicalBlock(opts.sourceBlock));
      finalHash = srcH;
      finalSource = opts.sourceBlock.account;
    } else if (opts.senderAddress && opts.senderPrivateKey) {
      const startBalance = amt + 1000n;
      const openBlock = sanitizeCanonicalBlock(
        nanoBlock.receive(
          {
            walletBalanceRaw: "0",
            toAddress: opts.senderAddress,
            representativeAddress: DEFAULT_REPRESENTATIVE,
            frontier: ZERO_HASH,
            transactionHash: hash.toUpperCase(),
            amountRaw: startBalance.toString(),
            work: "0000000000000001",
          },
          opts.senderPrivateKey
        )
      );
      const openHash = computeStateBlockHash(openBlock)!;
      const sendBlock = sanitizeCanonicalBlock(
        nanoBlock.send(
          {
            walletBalanceRaw: startBalance.toString(),
            fromAddress: opts.senderAddress,
            toAddress: address,
            representativeAddress: DEFAULT_REPRESENTATIVE,
            frontier: openHash,
            amountRaw: amt.toString(),
            work: "0000000000000002",
          },
          opts.senderPrivateKey
        )
      );
      const sendHash = computeStateBlockHash(sendBlock)!;
      this.blocks.set(openHash, openBlock);
      this.blocks.set(sendHash, sendBlock);
      finalHash = sendHash;
      finalSource = opts.senderAddress;
    }

    acct.receivable.set(finalHash, {
      amount: amt.toString(),
      source: finalSource,
    });
    return finalHash;
  }

  async blockInfo(hash: string): Promise<BlockInfoResponse | null> {
    const blk = this.blocks.get(hash.toUpperCase());
    if (!blk) return null;
    return {
      block_account: blk.account,
      balance: blk.balance,
      confirmed: true,
      contents: { ...blk },
    };
  }

  setFailNextProcess(message: string | null): void {
    this.failNextProcess = message;
  }

  setWorkDelayMs(ms: number): void {
    this.workDelayMs = ms;
  }

  async accountInfo(address: string): Promise<AccountInfoResponse> {
    const acct = this.accounts.get(address);
    if (!acct || acct.unopened) {
      return {
        unopened: true,
        frontier: ZERO_HASH,
        balance: "0",
        representative: DEFAULT_REPRESENTATIVE,
      };
    }
    return {
      unopened: false,
      frontier: acct.frontier,
      balance: acct.balance.toString(),
      representative: acct.representative,
    };
  }

  async receivable(
    address: string,
    count = 20
  ): Promise<Record<string, ReceivableBlock>> {
    const acct = this.accounts.get(address);
    if (!acct) return {};
    const out: Record<string, ReceivableBlock> = {};
    let i = 0;
    for (const [hash, rec] of acct.receivable) {
      if (i++ >= count) break;
      out[hash] = { ...rec };
    }
    return out;
  }

  async workGenerate(_hash: string, _subtype: BlockSubtype): Promise<string> {
    if (this.workDelayMs > 0) {
      await new Promise((r) => setTimeout(r, this.workDelayMs));
    }
    this.seq += 1;
    return this.seq.toString(16).toUpperCase().padStart(16, "0");
  }

  async accountHistory(
    address: string,
    count = 15
  ): Promise<AccountHistoryEntry[]> {
    return this.processedBlocks
      .filter((p) => p.block.account === address)
      .slice(-count)
      .reverse()
      .map((p) => ({
        type: p.subtype === "send" ? "send" : "receive",
        account: p.block.account,
        amount: "0",
        hash: p.hash,
        local_timestamp: String(Math.floor(Date.now() / 1000)),
      }));
  }

  async process(
    block: NanoStateBlock,
    subtype: BlockSubtype
  ): Promise<ProcessResponse> {
    if (this.failNextProcess) {
      const msg = this.failNextProcess;
      this.failNextProcess = null;
      return { error: msg };
    }

    let acct = this.accounts.get(block.account);
    if (!acct) {
      acct = {
        unopened: true,
        frontier: ZERO_HASH,
        balance: 0n,
        representative: block.representative,
        receivable: new Map(),
      };
      this.accounts.set(block.account, acct);
    }

    // Strict frontier check mirrors real Nano ledger (catches concurrent fork bugs).
    if (block.previous.toUpperCase() !== acct.frontier.toUpperCase()) {
      return { error: "Fork" };
    }

    // Strictly enforce Nano subtype semantics for open vs receive blocks!
    if (subtype === "open") {
      if (block.previous.toUpperCase() !== ZERO_HASH) {
        return { error: "Invalid subtype: open block must have zero previous" };
      }
      const pendingHash = block.link.toUpperCase();
      if (!acct.receivable.has(pendingHash)) {
        return { error: "Unreceivable" };
      }
      acct.receivable.delete(pendingHash);
    } else if (subtype === "receive") {
      if (block.previous.toUpperCase() === ZERO_HASH) {
        return { error: "Invalid subtype: unopened account requires subtype open" };
      }
      const pendingHash = block.link.toUpperCase();
      if (!acct.receivable.has(pendingHash)) {
        return { error: "Unreceivable" };
      }
      acct.receivable.delete(pendingHash);
    } else if (subtype === "send") {
      if (acct.unopened || BigInt(block.balance) > acct.balance) {
        return { error: "Invalid send balance" };
      }
    } else {
      return { error: "Invalid block subtype" };
    }

    this.seq += 1;
    const hash =
      computeStateBlockHash(block) ??
      this.seq.toString(16).toUpperCase().padStart(64, "E");
    const nextBalance = BigInt(block.balance);

    acct.unopened = false;
    acct.frontier = hash;
    acct.balance = nextBalance;
    acct.representative = block.representative;

    const stored = sanitizeCanonicalBlock(block);
    this.blocks.set(hash, stored);
    this.processedBlocks.push({ hash, subtype, block: stored });
    return { hash };
  }
}
