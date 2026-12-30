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
  if (paid) {
    throw new WebNanoError(
      "ALREADY_PAID",
      `Nothing was sent now. ${describeEarlierSend({ hash: paid.hash, state: "late" })} Send again only to pay a second time.`,
      paid.hash
    );
  }
  const open = same.find((e) => !warned.has(e.hash));
  if (open) {
    throw new WebNanoError(
      "UNSETTLED_PAYMENT",
      `Nothing was sent now. ${describeEarlierSend(open)} Paying again may pay twice.`,
      open.hash
    );
  }
}
