import { block as nanoBlock } from "nanocurrency-web";
import { computeStateBlockHash } from "./blake2b";
import {
  DEFAULT_REPRESENTATIVE,
  WebNanoError,
  type BalanceInfo,
  type SendResult,
} from "./protocol";
import { sanitizeCanonicalBlock, type NanoStateBlock, type NanoWalletRpcClient } from "./rpc";
import { isValidNanoAddress, normalizeNanoAddress, rawToXno } from "./units";
import type { DerivedAccount } from "./vault";
import {
  verifyFrontierBlock,
  verifyReceivableSource,
  verifyStateBlock,
} from "./verified-state";

const ZERO_HASH = "0".repeat(64);
const ALREADY_PROCESSED_RE = /old block|already exists|already known/i;
const DEFINITIVE_REJECT_RE =
  /bad signature|bad work|insufficient|unreceivable|negative|invalid block|not found|fork/i;
const RECEIVE_BATCH_LIMIT = 20;

export interface ReceivePendingResult {
  receivedCount: number;
  totalReceivedRaw: string;
  hashes: string[];
  hasMore: boolean;
  /** Populated if a later pending block failed after earlier blocks succeeded. */
  error?: string;
}

async function verifyBroadcastLanded(
  rpc: NanoWalletRpcClient,
  expectedHash: string,
  expectedAccount: string
): Promise<boolean> {
  try {
    const info = await rpc.blockInfo(expectedHash);
    if (!info || info.contents === undefined) return false;
    verifyStateBlock(info.contents, expectedHash, expectedAccount);
    return true;
  } catch {
    return false;
  }
}

async function broadcastWithVerification(
  rpc: NanoWalletRpcClient,
  canonical: NanoStateBlock,
  subtype: "send" | "receive" | "open",
  accountAddress: string
): Promise<{ hash: string; alreadyProcessed?: boolean }> {
  const expectedHash = computeStateBlockHash(canonical);
  if (!expectedHash) {
    throw new WebNanoError("INTERNAL_ERROR", "Failed to compute canonical state block hash");
  }

  let proc: { hash?: string; error?: string };
  try {
    proc = await rpc.process(canonical, subtype);
  } catch (err) {
    // Lost broadcast reply: check on-chain before assuming failure!
    if (await verifyBroadcastLanded(rpc, expectedHash, accountAddress)) {
      return { hash: expectedHash };
    }
    throw new WebNanoError(
      "BROADCAST_AMBIGUOUS",
      `Broadcast outcome unknown for ${expectedHash}: ${err instanceof Error ? err.message : "network error"}. Check your history before retrying.`
    );
  }

  if (proc.hash) {
    if (proc.hash.toUpperCase() !== expectedHash) {
      if (await verifyBroadcastLanded(rpc, expectedHash, accountAddress)) {
        return { hash: expectedHash };
      }
      throw new WebNanoError(
        "BROADCAST_AMBIGUOUS",
        `RPC returned mismatched hash for ${expectedHash}. Check your history before retrying.`
      );
    }
    return { hash: expectedHash };
  }

  const errMsg = proc.error ?? `Failed to process ${subtype} block`;
  if (await verifyBroadcastLanded(rpc, expectedHash, accountAddress)) {
    return { hash: expectedHash };
  }
  if (subtype !== "send" && ALREADY_PROCESSED_RE.test(errMsg)) {
    return { hash: expectedHash, alreadyProcessed: true };
  }
  if (DEFINITIVE_REJECT_RE.test(errMsg) && !ALREADY_PROCESSED_RE.test(errMsg)) {
    throw new WebNanoError("BROADCAST_FAILED", errMsg);
  }
  throw new WebNanoError(
    "BROADCAST_AMBIGUOUS",
    `Broadcast outcome unknown for ${expectedHash}: ${errMsg}. Check your history before retrying.`
  );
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

      // NEVER trust account_info.balance or representative without verifying the signed frontier block!
      let currentBalance = 0n;
      let currentFrontier = ZERO_HASH;
      let unopened = info.unopened;
      let representative = this.defaultRepresentative;

      if (!info.unopened) {
        const verifiedFrontier = await verifyFrontierBlock(
          this.rpc,
          account.address,
          info.frontier
        );
        currentBalance = verifiedFrontier.balance;
        currentFrontier = verifiedFrontier.frontier;
        representative = verifiedFrontier.representative;
      }

      let totalReceived = 0n;
      const hashes: string[] = [];

      for (const [pendingHash] of entries) {
        const subtype = unopened ? "open" : "receive";
        const workTarget = unopened ? account.publicKey : currentFrontier;

        try {
          // Verify source send block + sender previous block and derive amount locally!
          const verifiedRec = await verifyReceivableSource(
            this.rpc,
            account.address,
            pendingHash
          );

          const work = await this.rpc.workGenerate(workTarget, subtype);
          const signed = nanoBlock.receive(
            {
              walletBalanceRaw: currentBalance.toString(),
              toAddress: account.address,
              representativeAddress: representative,
              frontier: currentFrontier,
              transactionHash: verifiedRec.hash,
              amountRaw: verifiedRec.amount.toString(),
              work,
            },
            account.privateKey
          );

          const canonical = sanitizeCanonicalBlock(signed);
          const proc = await broadcastWithVerification(
            this.rpc,
            canonical,
            subtype,
            account.address
          );
          if (proc.alreadyProcessed) {
            continue;
          }

          currentBalance += verifiedRec.amount;
          currentFrontier = proc.hash;
          unopened = false;
          totalReceived += verifiedRec.amount;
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

      // NEVER trust account_info.balance or representative — verify signed frontier block locally!
      const verified = await verifyFrontierBlock(
        this.rpc,
        account.address,
        info.frontier
      );
      if (verified.balance < params.amountRaw) {
        throw new WebNanoError(
          "INSUFFICIENT_BALANCE",
          `Insufficient balance: have ${rawToXno(verified.balance)} XNO, need ${rawToXno(params.amountRaw)} XNO`
        );
      }

      const work = await this.rpc.workGenerate(verified.frontier, "send");
      const signed = nanoBlock.send(
        {
          walletBalanceRaw: verified.balance.toString(),
          fromAddress: account.address,
          toAddress: normalizedTo,
          representativeAddress: verified.representative,
          frontier: verified.frontier,
          amountRaw: params.amountRaw.toString(),
          work,
        },
        account.privateKey
      );

      const canonical = sanitizeCanonicalBlock(signed);
      const proc = await broadcastWithVerification(
        this.rpc,
        canonical,
        "send",
        account.address
      );

      return {
        hash: proc.hash,
        block: canonical,
        amountRaw: params.amountRaw.toString(),
        to: normalizedTo,
        from: account.address,
      };
    });
  }
}
