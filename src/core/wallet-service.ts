import { block as nanoBlock } from "nanocurrency-web";
import { computeStateBlockHash } from "./blake2b";
import { DEFINITIVE_REJECTION_RE } from "./broadcast";
import type { EarlierSend } from "./earlier-sends";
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
const MAX_CHAIN_WALK = 64;
const RECEIVE_BATCH_LIMIT = 20;

export interface ReceivePendingResult {
  receivedCount: number;
  totalReceivedRaw: string;
  hashes: string[];
  hasMore: boolean;
  /** Set if some pending blocks were received and others were skipped or failed. */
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

/**
 * Broadcasts a signed block. Throws BROADCAST_FAILED if every node that was asked says that the block
 * is unacceptable, else BROADCAST_AMBIGUOUS, both with the block hash. Nodes can publish a block and
 * deny it, so BROADCAST_FAILED is no proof either.
 */
async function broadcastWithVerification(
  rpc: NanoWalletRpcClient,
  canonical: NanoStateBlock,
  expectedHash: string,
  subtype: "send" | "receive" | "open",
  accountAddress: string
): Promise<void> {
  let problem: string;
  let rejected = false;
  try {
    const proc = await rpc.process(canonical, subtype);
    if (proc.hash?.toUpperCase() === expectedHash) return;
    problem = proc.hash
      ? "RPC returned the hash of another block"
      : (proc.error ?? "RPC returned no result");
    rejected =
      !proc.hash && !proc.uncertain && DEFINITIVE_REJECTION_RE.test(proc.error ?? "");
  } catch (err) {
    problem = err instanceof Error ? err.message : "network error";
  }
  if (await verifyBroadcastLanded(rpc, expectedHash, accountAddress)) return;
  if (rejected) {
    throw new WebNanoError(
      "BROADCAST_FAILED",
      subtype === "send"
        ? `The payment was rejected (${problem}). It can still go through if a node kept it: check block ${expectedHash} before you pay again.`
        : problem,
      expectedHash
    );
  }
  throw new WebNanoError(
    "BROADCAST_AMBIGUOUS",
    subtype === "send"
      ? `The payment may have been sent (${problem}). Do not pay again before checking block ${expectedHash}.`
      : `Receive block ${expectedHash} is not confirmed yet (${problem}). Refresh and try again.`,
    expectedHash
  );
}

function canonicalHash(canonical: NanoStateBlock): string {
  const hash = computeStateBlockHash(canonical);
  if (!hash) {
    throw new WebNanoError("INTERNAL_ERROR", "Failed to compute canonical state block hash");
  }
  return hash;
}

export interface SendOptions {
  /**
   * Awaited after signing and before the first broadcast, so the caller can store the hash of a
   * payment whose outcome may stay unknown. If it throws, nothing is broadcast.
   */
  onSigned?: (signed: { hash: string; previous: string }) => Promise<void> | void;
  /** Sends that may still go through. They are looked for in the account's own chain first. */
  earlier?: () => Promise<EarlierSend[]> | EarlierSend[];
  /** Awaited before signing, with the hashes of `earlier` sends that were found. May throw. */
  beforeSigning?: (landed: string[]) => Promise<void> | void;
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
      let firstError: unknown;

      for (const [pendingHash] of entries) {
        const subtype = unopened ? "open" : "receive";
        const workTarget = unopened ? account.publicKey : currentFrontier;

        let verifiedRec;
        try {
          // Verify source send block + sender previous block and derive amount locally!
          verifiedRec = await verifyReceivableSource(this.rpc, account.address, pendingHash);
        } catch (err) {
          firstError ??= err;
          // One entry that cannot be verified must not hold up the others.
          if (err instanceof WebNanoError && err.code === "RPC_INTEGRITY_ERROR") continue;
          break;
        }

        try {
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
          const hash = canonicalHash(canonical);
          await broadcastWithVerification(this.rpc, canonical, hash, subtype, account.address);

          currentBalance += verifiedRec.amount;
          currentFrontier = hash;
          unopened = false;
          totalReceived += verifiedRec.amount;
          hashes.push(hash);
        } catch (err) {
          // Without a clear answer our own frontier is unknown, so the batch ends here. A receive
          // can safely be tried again: a source block can only be received once.
          firstError ??= err;
          break;
        }
      }

      if (hashes.length === 0 && firstError) throw firstError;
      return {
        receivedCount: hashes.length,
        totalReceivedRaw: totalReceived.toString(),
        hashes,
        hasMore: hasMore || firstError !== undefined,
        ...(firstError
          ? { error: firstError instanceof Error ? firstError.message : "Partial receive failure" }
          : {}),
      };
    });
  }

  /**
   * Finds out what became of a signed send. "dropped" means the node says that another block of ours
   * was confirmed on the same `previous`. If that is true the send is dead, but a node can lie: keep
   * the record. A frontier that merely moved proves nothing.
   */
  async sendStatus(
    address: string,
    hash: string,
    previous?: string
  ): Promise<"sent" | "dropped" | "unknown"> {
    try {
      if (await verifyBroadcastLanded(this.rpc, hash, address)) return "sent";
      if (!previous) return "unknown";
      const info = await this.rpc.accountInfo(address);
      if (info.unopened || info.error) return "unknown";
      let cursor = info.frontier;
      for (let i = 0; i < MAX_CHAIN_WALK && cursor !== ZERO_HASH; i++) {
        if (cursor === hash) return "sent";
        const block = await this.rpc.blockInfo(cursor);
        const own = verifyStateBlock(block?.contents, cursor, address);
        if (own.previous === previous) {
          return own.signedByAccount && block?.confirmed ? "dropped" : "unknown";
        }
        cursor = own.previous;
      }
    } catch {
      // Cannot be determined now
    }
    return "unknown";
  }

  /**
   * Hashes of the sends that are part of the chain which ends in the verified frontier. Whatever the
   * node says about them, a block built on that chain comes after them.
   */
  private async findLanded(
    address: string,
    frontier: { hash: string; previous: string },
    sends: EarlierSend[]
  ): Promise<string[]> {
    const landed: string[] = [];
    let open = sends;
    let cursor = frontier;
    for (let i = 0; i < MAX_CHAIN_WALK; i++) {
      if (open.some((s) => s.hash === cursor.hash)) landed.push(cursor.hash);
      // A send can only come after the block it was built on.
      open = open.filter((s) => s.hash !== cursor.hash && s.previous !== cursor.hash);
      if (open.length === 0 || cursor.previous === ZERO_HASH) break;
      try {
        const info = await this.rpc.blockInfo(cursor.previous);
        cursor = verifyStateBlock(info?.contents, cursor.previous, address);
      } catch {
        break; // for example a legacy block
      }
    }
    return landed;
  }

  async send(
    account: DerivedAccount,
    params: { to: string; amountRaw: bigint },
    options: SendOptions = {}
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
      const earlier = (await options.earlier?.()) ?? [];
      const landed = await this.findLanded(
        account.address,
        { hash: verified.frontier, previous: verified.block.previous },
        earlier
      );
      await options.beforeSigning?.(landed);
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
      const hash = canonicalHash(canonical);
      await options.onSigned?.({ hash, previous: verified.frontier });
      await broadcastWithVerification(this.rpc, canonical, hash, "send", account.address);

      return {
        hash,
        block: canonical,
        amountRaw: params.amountRaw.toString(),
        to: normalizedTo,
        from: account.address,
      };
    });
  }
}
