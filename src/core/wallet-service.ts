import { block as nanoBlock } from "nanocurrency-web";
import {
  DEFAULT_REPRESENTATIVE,
  WebNanoError,
  type BalanceInfo,
  type SendResult,
} from "./protocol";
import { sanitizeCanonicalBlock, type NanoWalletRpcClient } from "./rpc";
import { isValidNanoAddress, normalizeNanoAddress, rawToXno } from "./units";
import type { DerivedAccount } from "./vault";

const ZERO_HASH = "0".repeat(64);
const ALREADY_PROCESSED_RE = /old block|already exists|already known/i;
const RECEIVE_BATCH_LIMIT = 20;

export interface ReceivePendingResult {
  receivedCount: number;
  totalReceivedRaw: string;
  hashes: string[];
  hasMore: boolean;
  /** Populated if a later pending block failed after earlier blocks succeeded. */
  error?: string;
}

export class WalletService {
  private readonly ownQueue = { chain: Promise.resolve() as Promise<unknown> };
  private readonly enqueueFn: <T>(fn: () => Promise<T>) => Promise<T>;

  constructor(
    private readonly rpc: NanoWalletRpcClient,
    private readonly defaultRepresentative = DEFAULT_REPRESENTATIVE,
    sharedEnqueue?: <T>(fn: () => Promise<T>) => Promise<T>
  ) {
    this.enqueueFn =
      sharedEnqueue ??
      (<T>(fn: () => Promise<T>): Promise<T> => {
        const next = this.ownQueue.chain.then(fn, fn);
        this.ownQueue.chain = next.catch(() => undefined);
        return next;
      });
  }

  async getBalance(account: Pick<DerivedAccount, "address">): Promise<BalanceInfo> {
    const [info, pendingMap] = await Promise.all([
      this.rpc.accountInfo(account.address),
      this.rpc.receivable(account.address, 50),
    ]);

    if (info.error) {
      throw new WebNanoError("RPC_ERROR", info.error);
    }

    let pendingRaw = 0n;
    const pendingEntries = Object.values(pendingMap);
    let validCount = 0;
    for (const entry of pendingEntries) {
      if (typeof entry.amount === "string" && /^\d+$/.test(entry.amount)) {
        pendingRaw += BigInt(entry.amount);
        validCount += 1;
      }
    }

    const confirmedRaw = /^\d+$/.test(info.balance || "0")
      ? BigInt(info.balance || "0")
      : 0n;
    return {
      address: account.address,
      confirmedRaw: confirmedRaw.toString(),
      confirmedXno: rawToXno(confirmedRaw),
      pendingRaw: pendingRaw.toString(),
      pendingXno: rawToXno(pendingRaw),
      pendingCount: validCount,
      unopened: info.unopened,
    };
  }

  async receiveAllPending(account: DerivedAccount): Promise<ReceivePendingResult> {
    return this.enqueueFn(async () => {
      const [info, pendingMap] = await Promise.all([
        this.rpc.accountInfo(account.address),
        this.rpc.receivable(account.address, RECEIVE_BATCH_LIMIT),
      ]);

      if (info.error) {
        throw new WebNanoError("RPC_ERROR", info.error);
      }

      const entries = Object.entries(pendingMap);
      const hasMore = entries.length >= RECEIVE_BATCH_LIMIT;
      if (entries.length === 0) {
        return {
          receivedCount: 0,
          totalReceivedRaw: "0",
          hashes: [],
          hasMore: false,
        };
      }

      let currentBalance = BigInt(info.balance || "0");
      let currentFrontier = info.unopened ? ZERO_HASH : info.frontier;
      let unopened = info.unopened;
      const representative = info.unopened
        ? this.defaultRepresentative
        : info.representative || this.defaultRepresentative;

      let totalReceived = 0n;
      const hashes: string[] = [];

      for (const [pendingHash, rec] of entries) {
        if (!/^\d+$/.test(rec.amount)) continue;
        const subtype = unopened ? "open" : "receive";
        const workTarget = unopened ? account.publicKey : currentFrontier;

        try {
          const work = await this.rpc.workGenerate(workTarget, subtype);
          const signed = nanoBlock.receive(
            {
              walletBalanceRaw: currentBalance.toString(),
              toAddress: account.address,
              representativeAddress: representative,
              frontier: currentFrontier,
              transactionHash: pendingHash.toUpperCase(),
              amountRaw: rec.amount,
              work,
            },
            account.privateKey
          );

          const canonical = sanitizeCanonicalBlock(signed);
          const proc = await this.rpc.process(canonical, subtype);
          if (!proc.hash) {
            if (proc.error && ALREADY_PROCESSED_RE.test(proc.error)) {
              continue;
            }
            const msg =
              proc.error ?? `Failed to process ${subtype} block for ${pendingHash}`;
            if (hashes.length > 0) {
              return {
                receivedCount: hashes.length,
                totalReceivedRaw: totalReceived.toString(),
                hashes,
                hasMore: true,
                error: msg,
              };
            }
            throw new WebNanoError("BROADCAST_FAILED", msg);
          }

          const receivedAmount = BigInt(rec.amount);
          currentBalance += receivedAmount;
          currentFrontier = proc.hash.toUpperCase();
          unopened = false;
          totalReceived += receivedAmount;
          hashes.push(currentFrontier);
        } catch (err) {
          if (hashes.length > 0) {
            return {
              receivedCount: hashes.length,
              totalReceivedRaw: totalReceived.toString(),
              hashes,
              hasMore: true,
              error: err instanceof Error ? err.message : "Partial receive failure",
            };
          }
          throw err;
        }
      }

      return {
        receivedCount: hashes.length,
        totalReceivedRaw: totalReceived.toString(),
        hashes,
        hasMore,
      };
    });
  }

  async send(
    account: DerivedAccount,
    params: { to: string; amountRaw: bigint }
  ): Promise<SendResult> {
    if (!isValidNanoAddress(params.to)) {
      throw new WebNanoError("INVALID_ADDRESS", "Invalid recipient Nano address");
    }
    if (params.amountRaw <= 0n) {
      throw new WebNanoError("INVALID_AMOUNT", "Send amount must be greater than zero");
    }

    const normalizedTo = normalizeNanoAddress(params.to);

    return this.enqueueFn(async () => {
      const info = await this.rpc.accountInfo(account.address);
      if (info.error) {
        throw new WebNanoError("RPC_ERROR", info.error);
      }
      if (info.unopened) {
        throw new WebNanoError(
          "ACCOUNT_UNOPENED",
          "Account has no confirmed funds yet. Receive pending XNO first."
        );
      }

      const currentBalance = BigInt(info.balance || "0");
      if (currentBalance < params.amountRaw) {
        throw new WebNanoError(
          "INSUFFICIENT_BALANCE",
          `Insufficient balance: have ${rawToXno(currentBalance)} XNO, need ${rawToXno(params.amountRaw)} XNO`
        );
      }

      const work = await this.rpc.workGenerate(info.frontier, "send");
      const signed = nanoBlock.send(
        {
          walletBalanceRaw: currentBalance.toString(),
          fromAddress: account.address,
          toAddress: normalizedTo,
          representativeAddress: info.representative || this.defaultRepresentative,
          frontier: info.frontier,
          amountRaw: params.amountRaw.toString(),
          work,
        },
        account.privateKey
      );

      const canonical = sanitizeCanonicalBlock(signed);
      const proc = await this.rpc.process(canonical, "send");
      if (!proc.hash) {
        throw new WebNanoError(
          "BROADCAST_FAILED",
          proc.error ?? "Failed to broadcast send block"
        );
      }

      return {
        hash: proc.hash.toUpperCase(),
        block: canonical,
        amountRaw: params.amountRaw.toString(),
        to: normalizedTo,
        from: account.address,
      };
    });
  }
}
