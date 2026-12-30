import { WebNanoError } from "./protocol";

/**
 * A send that was signed and offered to a node, but was never reported as paid. Whoever has the
 * block can publish it, so it stays on record even if nodes rejected it or say another block took
 * its place.
 */
export interface EarlierSend {
  hash: string;
  /** Frontier it was built on. */
  previous?: string;
  to: string;
  amountRaw: string;
  /** "rejected": nodes said no. "late": it went through after all, which the user may not know. */
  state?: "rejected" | "late";
  search?: SearchProgress;
  /** See `SearchResult.dropped`; from the latest search. */
  replaced?: boolean;
}

/**
 * Which part of our own chain is known not to contain a send: from `top` down to the block it was
 * built on, or only down to just above `next` if that is set. Blocks name their predecessor by
 * hash, so this stays true for every chain that contains `top`.
 */
export interface SearchProgress {
  top: string;
  next?: string;
}

export interface SearchResult {
  /** Hashes of sends that are part of the chain. */
  landed: string[];
  /**
   * Hashes of sends whose place in the searched chain a confirmed block of ours has taken. A payment
   * built on this chain and such a send can never both go through, even if the node lies about the
   * chain. For another chain this says nothing, so it has to be found again before each payment.
   */
  dropped: string[];
  /** What to store for the sends that were not found. */
  progress: Map<string, SearchProgress>;
  /** Set if a request failed, so that the search ended early. */
  error?: unknown;
}

/** From this many open sends on, nothing more is signed until the user has dealt with some. */
export const MAX_OPEN_SENDS = 100;

export function assertNotTooMany(open: number): void {
  if (open < MAX_OPEN_SENDS) return;
  throw new WebNanoError(
    "TOO_MANY_UNSETTLED",
    `Nothing was sent. ${open} earlier payments failed or are unconfirmed. Open WebNano, refresh, and look at "Payments To Check" first.`
  );
}

/**
 * Identical payments at the same place in the chain are the same block. If a node is behind, a new
 * payment can so be one that is already paid; claiming that hash twice would count it twice.
 * Carries no hash, because the other payment may be none of the site's business.
 */
export function tryAgainError(): WebNanoError {
  return new WebNanoError(
    "TRY_AGAIN",
    "Nothing was sent now: the node does not know your latest payment yet, or you have to check an earlier one first. Try again in a moment."
  );
}

export function alreadyPaidError(hash: string): WebNanoError {
  return new WebNanoError(
    "ALREADY_PAID",
    `No second payment was made. ${describeEarlierSend({ hash, state: "late" })} Send again only to pay a second time.`,
    hash
  );
}

export function unsettledError(send: Pick<EarlierSend, "hash" | "state">): WebNanoError {
  return new WebNanoError(
    "UNSETTLED_PAYMENT",
    `Nothing was sent now. ${describeEarlierSend(send)} Paying again may pay twice.`,
    send.hash
  );
}

const short = (hash: string) => `block ${hash.slice(0, 16)}…`;

export function describeEarlierSend(send: Pick<EarlierSend, "hash" | "state">): string {
  const same = "An earlier payment of the same amount to this recipient";
  if (send.state === "late") return `${same} went through (${short(send.hash)}).`;
  return send.state === "rejected"
    ? `${same} was rejected, but can still go through if a node kept it (${short(send.hash)}).`
    : `${same} may have gone through (${short(send.hash)}).`;
}

/**
 * Stops a payment that repeats an earlier one without the user knowing. `landed` are the hashes
 * just found in the account's own chain, `warned` those the user was told about before confirming.
 */
export function assertNotRepeated(
  earlier: EarlierSend[],
  payment: { to: string; amountRaw: string },
  landed: string[],
  warned: ReadonlySet<string>
): void {
  const same = earlier.filter((e) => e.to === payment.to && e.amountRaw === payment.amountRaw);
  const paid = same.find((e) => landed.includes(e.hash));
  if (paid) throw alreadyPaidError(paid.hash);
  const open = same.find((e) => !warned.has(e.hash));
  if (open) throw unsettledError(open);
}
