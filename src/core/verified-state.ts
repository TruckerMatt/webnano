import { tools } from "nanocurrency-web";
import { bytesToHex, computeStateBlockHash, nanoAddressToPublicKey } from "./blake2b";
import { WebNanoError } from "./protocol";
import type { NanoStateBlock, NanoWalletRpcClient } from "./rpc";
import { isValidNanoAddress, normalizeNanoAddress } from "./units";

const ZERO_HASH = "0".repeat(64);
const HEX64_RE = /^[0-9a-fA-F]{64}$/;
const HEX128_RE = /^[0-9a-fA-F]{128}$/;
const UINT_RE = /^(?:0|[1-9]\d{0,38})$/;
/** Links of the network's epoch upgrade blocks, which the network signs instead of the account. */
const EPOCH_LINKS = new Set(
  ["epoch v1 block", "epoch v2 block"].map((s) =>
    bytesToHex(new TextEncoder().encode(s), true).padEnd(64, "0")
  )
);
const UINT128_MAX = (1n << 128n) - 1n;

export interface VerifiedStateBlock {
  block: NanoStateBlock;
  hash: string;
  account: string;
  accountPublicKey: string;
  previous: string;
  representative: string;
  balance: bigint;
  linkHex: string;
  /** False for an epoch upgrade block, whose signature is not checked. */
  signedByAccount: boolean;
}

export interface VerifiedFrontier {
  frontier: string;
  balance: bigint;
  representative: string;
  block: NanoStateBlock;
}

export interface VerifiedReceivable {
  hash: string;
  amount: bigint;
  sender: string;
  sourceBlock: NanoStateBlock;
  previousBlock: NanoStateBlock;
}

function parseBlockObject(raw: unknown): NanoStateBlock | null {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return null;
  }
  const b = obj as Record<string, unknown>;
  if (
    b.type !== "state" ||
    typeof b.account !== "string" ||
    !isValidNanoAddress(b.account) ||
    typeof b.previous !== "string" ||
    !HEX64_RE.test(b.previous) ||
    typeof b.representative !== "string" ||
    !isValidNanoAddress(b.representative) ||
    typeof b.balance !== "string" ||
    !UINT_RE.test(b.balance) ||
    typeof b.link !== "string" ||
    typeof b.signature !== "string" ||
    !HEX128_RE.test(b.signature)
  ) {
    return null;
  }
  const bal = BigInt(b.balance);
  if (bal < 0n || bal > UINT128_MAX) return null;

  let linkHex: string;
  if (HEX64_RE.test(b.link)) {
    linkHex = b.link.toUpperCase();
  } else {
    const destPk = nanoAddressToPublicKey(b.link);
    if (!destPk) return null;
    linkHex = bytesToHex(destPk, true);
  }

  return {
    type: "state",
    account: normalizeNanoAddress(b.account),
    previous: b.previous.toUpperCase(),
    representative: normalizeNanoAddress(b.representative),
    balance: b.balance,
    link: linkHex,
    signature: b.signature.toUpperCase(),
    work: typeof b.work === "string" ? b.work.toUpperCase() : "",
  };
}

/**
 * Cryptographically verifies a Nano state block's canonical 176-byte BLAKE2b hash
 * and Ed25519-BLAKE2b-512 signature.
 *
 * An epoch upgrade block changes neither balance nor representative and is not signed by the
 * account. Accepting an invented one is harmless: a block built on it is invalid on the network.
 */
export function verifyStateBlock(
  rawContents: unknown,
  expectedHash: string,
  expectedAccount?: string
): VerifiedStateBlock {
  if (!HEX64_RE.test(expectedHash)) {
    throw new WebNanoError("RPC_INTEGRITY_ERROR", "Invalid expected block hash");
  }
  const block = parseBlockObject(rawContents);
  if (!block) {
    throw new WebNanoError("RPC_INTEGRITY_ERROR", "RPC returned malformed or non-state block contents");
  }
  const normExpectedHash = expectedHash.toUpperCase();
  const computedHash = computeStateBlockHash(block);
  if (!computedHash || computedHash !== normExpectedHash) {
    throw new WebNanoError(
      "RPC_INTEGRITY_ERROR",
      `RPC block hash mismatch for ${normExpectedHash}`
    );
  }
  if (expectedAccount && block.account !== normalizeNanoAddress(expectedAccount)) {
    throw new WebNanoError(
      "RPC_INTEGRITY_ERROR",
      `RPC block account ${block.account} does not match expected ${expectedAccount}`
    );
  }
  const pkBytes = nanoAddressToPublicKey(block.account);
  if (!pkBytes) {
    throw new WebNanoError("RPC_INTEGRITY_ERROR", "Invalid account public key in block");
  }
  const pkHex = bytesToHex(pkBytes, true);
  const signedByAccount = !EPOCH_LINKS.has(block.link);
  if (signedByAccount && !tools.verifyBlock(pkHex, block)) {
    throw new WebNanoError(
      "RPC_INTEGRITY_ERROR",
      `Invalid Ed25519 signature on block ${normExpectedHash}`
    );
  }
  return {
    block,
    hash: normExpectedHash,
    account: block.account,
    accountPublicKey: pkHex,
    previous: block.previous,
    representative: block.representative,
    balance: BigInt(block.balance),
    linkHex: block.link,
    signedByAccount,
  };
}

/**
 * Fetches the account's frontier block via `block_info`, verifies its hash, account,
 * and Ed25519 signature locally, and returns ONLY the cryptographically verified
 * balance and representative. Refuses to sign on any mismatch.
 */
export async function verifyFrontierBlock(
  rpc: NanoWalletRpcClient,
  accountAddress: string,
  expectedFrontier: string
): Promise<VerifiedFrontier> {
  if (!HEX64_RE.test(expectedFrontier) || expectedFrontier.toUpperCase() === ZERO_HASH) {
    throw new WebNanoError("RPC_INTEGRITY_ERROR", "Invalid frontier hash for opened account");
  }
  const info = await rpc.blockInfo(expectedFrontier.toUpperCase());
  if (!info || info.contents === undefined) {
    throw new WebNanoError(
      "RPC_INTEGRITY_ERROR",
      `Unable to verify frontier block ${expectedFrontier.toUpperCase()} via block_info`
    );
  }
  const verified = verifyStateBlock(info.contents, expectedFrontier, accountAddress);
  return {
    frontier: verified.hash,
    balance: verified.balance,
    representative: verified.representative,
    block: verified.block,
  };
}

/**
 * Fetches a pending receivable send block AND its previous block via `block_info`,
 * verifies both hashes and Ed25519 signatures, verifies the send targets `recipientAddress`,
 * and derives the exact received amount as `prev.balance - send.balance`.
 */
export async function verifyReceivableSource(
  rpc: NanoWalletRpcClient,
  recipientAddress: string,
  pendingHash: string
): Promise<VerifiedReceivable> {
  const normRecipient = normalizeNanoAddress(recipientAddress);
  const recipientPkBytes = nanoAddressToPublicKey(normRecipient);
  if (!recipientPkBytes) {
    throw new WebNanoError("INVALID_ADDRESS", "Invalid recipient Nano address");
  }
  const recipientPkHex = bytesToHex(recipientPkBytes, true);

  if (!HEX64_RE.test(pendingHash) || pendingHash.toUpperCase() === ZERO_HASH) {
    throw new WebNanoError("RPC_INTEGRITY_ERROR", "Invalid pending source block hash");
  }
  const srcInfo = await rpc.blockInfo(pendingHash.toUpperCase());
  if (!srcInfo || srcInfo.contents === undefined) {
    throw new WebNanoError(
      "RPC_INTEGRITY_ERROR",
      `Unable to verify receivable source block ${pendingHash.toUpperCase()}`
    );
  }
  const src = verifyStateBlock(srcInfo.contents, pendingHash);

  // Confirm source block is a send targeting our exact account public key.
  if (src.linkHex !== recipientPkHex) {
    throw new WebNanoError(
      "RPC_INTEGRITY_ERROR",
      `Receivable block ${src.hash} does not send to ${normRecipient}`
    );
  }
  if (src.previous === ZERO_HASH) {
    throw new WebNanoError(
      "RPC_INTEGRITY_ERROR",
      `Receivable block ${src.hash} is an open block, not a send`
    );
  }

  // Fetch & verify sender's previous block to compute exact balance delta locally.
  const prevInfo = await rpc.blockInfo(src.previous);
  if (!prevInfo || prevInfo.contents === undefined) {
    throw new WebNanoError(
      "RPC_INTEGRITY_ERROR",
      `Unable to verify sender previous block ${src.previous} for receivable ${src.hash}`
    );
  }
  const prev = verifyStateBlock(prevInfo.contents, src.previous, src.account);
  const delta = prev.balance - src.balance;
  if (delta <= 0n) {
    throw new WebNanoError(
      "RPC_INTEGRITY_ERROR",
      `Receivable block ${src.hash} is not a positive balance send (delta=${delta.toString()})`
    );
  }

  return {
    hash: src.hash,
    amount: delta,
    sender: src.account,
    sourceBlock: src.block,
    previousBlock: prev.block,
  };
}
