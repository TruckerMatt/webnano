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
  error?: string;
}

export interface AccountHistoryEntry {
  type: "send" | "receive";
  account: string;
  amount: string;
  local_timestamp?: string;
  hash: string;
  height?: string;
}

export interface NanoWalletRpcClient {
  accountInfo(address: string): Promise<AccountInfoResponse>;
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
    body: Record<string, unknown>
  ): Promise<T> {
    let lastError: Error = new Error("Nano RPC request failed");

    for (let i = 0; i < this.rpcUrls.length; i++) {
      const targetUrl = this.rpcUrls[i];
      const hasFallback = i < this.rpcUrls.length - 1;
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

  async process(
    block: NanoStateBlock,
    subtype: BlockSubtype
  ): Promise<ProcessResponse> {
    const data = await this.postJson({
      action: "process",
      json_block: "true",
      subtype,
      block: sanitizeCanonicalBlock(block),
    });

    if (typeof data.error === "string") {
      return { error: data.error };
    }
    if (typeof data.hash === "string") {
      return { hash: data.hash.toUpperCase() };
    }
    return { error: "Nano RPC process response missing hash" };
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
    } = {}
  ): void {
    this.accounts.set(address, {
      unopened: opts.unopened ?? false,
      frontier: (opts.frontier ?? "1".repeat(64)).toUpperCase(),
      balance: BigInt(opts.balanceRaw ?? 0n),
      representative: opts.representative ?? DEFAULT_REPRESENTATIVE,
      receivable: new Map(),
    });
  }

  addReceivable(
    address: string,
    hash: string,
    amountRaw: bigint | string,
    source?: string
  ): void {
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
    acct.receivable.set(hash.toUpperCase(), {
      amount: BigInt(amountRaw).toString(),
      source,
    });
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
    const hash = this.seq.toString(16).toUpperCase().padStart(64, "E");
    const nextBalance = BigInt(block.balance);

    acct.unopened = false;
    acct.frontier = hash;
    acct.balance = nextBalance;
    acct.representative = block.representative;

    this.processedBlocks.push({ hash, subtype, block: { ...block } });
    return { hash };
  }
}
