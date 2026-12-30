import {
  alreadyPaidError,
  assertNotRepeated,
  assertNotTooMany,
  describeEarlierSend,
  tryAgainError,
  unsettledError,
  type EarlierSend,
  type SearchResult,
} from "../core/earlier-sends";
import { WebNanoError, type SendResult } from "../core/protocol";
import { normalizeNanoAddress } from "../core/units";
import type { DerivedAccount } from "../core/vault";
import type { WalletService } from "../core/wallet-service";

/** A signed send that was not reported as paid, or went through only after that ("late"). */
export interface UnsettledSend extends EarlierSend {
  previous: string;
  from: string;
  ts: number;
  /** Identifies the payment request it answered. */
  request?: string;
  /** The user knows about it, so it no longer stands in the way of an identical payment. */
  acknowledged?: boolean;
}

const KEY = "webnano_pwa_unsettled_v1";
const PAID_KEY = "webnano_pwa_paid_v1";
const MAX_RECORDS = 200;
const MAX_PAID_HASHES = 1000;

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** Kept in localStorage so that a payment is not forgotten when the app is closed or killed. */
export class UnsettledSends {
  constructor(private readonly store: Store) {}

  list(from?: string): UnsettledSend[] {
    try {
      const parsed: unknown = JSON.parse(this.store.getItem(KEY) ?? "[]");
      if (!Array.isArray(parsed)) return [];
      return (parsed as UnsettledSend[]).filter(
        (s) =>
          s &&
          typeof s.hash === "string" &&
          typeof s.to === "string" &&
          typeof s.amountRaw === "string" &&
          /^\d+$/.test(s.amountRaw) &&
          (from === undefined || s.from === from)
      );
    } catch {
      return [];
    }
  }

  private save(sends: UnsettledSend[]): void {
    this.store.setItem(KEY, JSON.stringify(sends));
  }

  /** Throws if it cannot be stored; the payment must then not be broadcast. */
  add(send: UnsettledSend): void {
    // A retry at the same position is the same block, and so the same payment.
    const sends = [...this.list().filter((s) => s.hash !== send.hash), send];
    // Only what the user knows about may be forgotten.
    while (sends.length > MAX_RECORDS) {
      const oldest = sends.findIndex((s) => s.acknowledged);
      if (oldest < 0) break;
      sends.splice(oldest, 1);
    }
    this.save(sends);
  }

  apply(change: (send: UnsettledSend) => UnsettledSend): void {
    const sends = this.list().map(change);
    for (const s of sends) if (s.state === "late") this.addPaid(s.hash);
    this.save(sends);
  }

  update(hash: string, patch: Partial<UnsettledSend>): void {
    this.apply((s) => (s.hash === hash ? { ...s, ...patch } : s));
  }

  private paid(): string[] {
    try {
      const parsed: unknown = JSON.parse(this.store.getItem(PAID_KEY) ?? "[]");
      return Array.isArray(parsed) ? (parsed as string[]) : [];
    } catch {
      return [];
    }
  }

  /** Whether this block is a payment that was made, so that no other payment may claim it. */
  isPaid(hash: string): boolean {
    return this.paid().includes(hash);
  }

  addPaid(hash: string): void {
    const paid = this.paid();
    if (paid.includes(hash)) return;
    this.store.setItem(PAID_KEY, JSON.stringify([hash, ...paid].slice(0, MAX_PAID_HASHES)));
  }

  remove(hash: string): void {
    this.save(this.list().filter((s) => s.hash !== hash));
  }

  clear(): void {
    this.store.removeItem(KEY);
    this.store.removeItem(PAID_KEY);
  }
}

export interface Payment {
  from: string;
  to: string;
  amountRaw: bigint;
  /** Identifies the payment request, if the requesting page gave it an id. */
  request?: string;
}

/**
 * `pay`: go on; `warned` are the earlier sends that the user accepted to repeat.
 * `paid`: this very request was already paid. `stop`: do not pay now, and say `message` if set.
 */
export type Clearance =
  | { kind: "pay"; warned: Set<string> }
  | { kind: "paid"; hash: string }
  | { kind: "stop"; message?: string };

/** Keeps the user from paying twice because of an answer that was missing or wrong. */
export class PaymentGuard {
  /** Sends still running in this window: their outcome is not unknown yet. */
  private readonly running = new Set<string>();

  constructor(
    private readonly records: UnsettledSends,
    private readonly service: () => WalletService,
    private readonly confirm: (question: string) => boolean
  ) {}

  /** Sends that the user should know about. */
  open(from: string): UnsettledSend[] {
    return this.records.list(from).filter((s) => !s.acknowledged && !this.running.has(s.hash));
  }

  /**
   * Earlier sends that this payment would repeat. For a payment request that includes dismissed ones
   * that can still go through, and one that is known to have paid this very request. Leaves out those
   * that cannot go through along with it: `dropped`, or if not given, what the last search found.
   */
  openLike(payment: Payment, dropped?: string[]): UnsettledSend[] {
    const to = normalizeNanoAddress(payment.to);
    return this.records.list(payment.from).filter(
      (s) =>
        s.to === to &&
        s.amountRaw === payment.amountRaw.toString() &&
        !this.running.has(s.hash) &&
        !(dropped ? dropped.includes(s.hash) : s.replaced) &&
        (!s.acknowledged ||
          (payment.request !== undefined &&
            (s.state !== "late" || s.request === payment.request)))
    );
  }

  /** The user knows about it. What paid a request stays on record, in case that is opened again. */
  acknowledge(hash: string): void {
    const send = this.records.list().find((s) => s.hash === hash);
    if (send?.state === "late" && send.request === undefined) this.records.remove(hash);
    else this.records.update(hash, { acknowledged: true });
  }

  /** Looks one send up. The record stays, whatever the answer is, until the user knows about it. */
  async check(send: UnsettledSend): Promise<"sent" | "dropped" | "unknown"> {
    if (send.state === "late") return "sent";
    const status = await this.service().sendStatus(
      send.from,
      send.hash,
      send.state === "rejected" ? undefined : send.previous
    );
    if (status === "sent") this.records.update(send.hash, { state: "late", acknowledged: false, replaced: false });
    if (status === "dropped") this.records.update(send.hash, { state: "rejected" });
    return status;
  }

  /** Looks sends up in our own chain, all with one search. Records stay, as in `check`. */
  private async search(from: string, sends: UnsettledSend[]): Promise<void> {
    if (sends.length > 0) this.apply(await this.service().findSends(from, sends));
  }

  private apply(found: SearchResult): void {
    this.records.apply((s) => {
      if (s.state === "late") return s;
      if (found.landed.includes(s.hash)) {
        return { ...s, state: "late", acknowledged: false, replaced: false };
      }
      const search = found.progress.get(s.hash);
      return {
        ...s,
        ...(search ? { search } : {}),
        ...(search ? { replaced: found.dropped.includes(s.hash) } : {}),
        ...(found.dropped.includes(s.hash) ? { state: "rejected" } : {}),
      };
    });
  }

  async checkAll(from: string): Promise<void> {
    await this.search(
      from,
      this.records.list(from).filter((s) => s.state !== "late" && !this.running.has(s.hash))
    );
  }

  async clear(payment: Payment): Promise<Clearance> {
    const like = this.openLike(payment).filter((s) => s.state !== "late");
    // If the search fails, the user is asked about what is known.
    await this.search(payment.from, like).catch(() => undefined);
    const open = this.openLike(payment);
    const isSame = (s: UnsettledSend) =>
      payment.request !== undefined && s.request === payment.request;
    const late = open.filter((s) => s.state === "late");
    const paid = late.find(isSame) ?? late[0];
    if (paid) {
      this.acknowledge(paid.hash);
      // Another request for the same price must not get this payment's hash.
      if (isSame(paid)) return { kind: "paid", hash: paid.hash };
      return {
        kind: "stop",
        message: `Nothing was sent now. ${describeEarlierSend(paid)} Pay again only if you want to pay a second time.`,
      };
    }
    if (open.length > 0) {
      const more = open.length > 1 ? ` There are ${open.length} such payments.` : "";
      if (!this.confirm(`${describeEarlierSend(open[0])}${more} Pay again anyway?`)) {
        return { kind: "stop" };
      }
    }
    return { kind: "pay", warned: new Set(open.map((s) => s.hash)) };
  }

  /**
   * What the requesting page must know if the user leaves its request: a block that may have paid it,
   * or an earlier request of that page for the same payment. `site` is the page's origin.
   */
  outcomeFor(payment: Payment, site?: string): WebNanoError | null {
    const all = this.records.list(payment.from).reverse();
    const own = all.filter((s) => payment.request !== undefined && s.request === payment.request);
    const paid = own.find((s) => s.state === "late");
    if (paid) return new WebNanoError("ALREADY_PAID", "The payment was made.", paid.hash);
    if (own[0]) {
      return new WebNanoError(
        "BROADCAST_AMBIGUOUS",
        "The payment may have been made. Check it before paying again.",
        own[0].hash
      );
    }
    const earlier = this.openLike(payment).filter(
      (s) => site !== undefined && s.request?.startsWith(`${site} `)
    );
    const late = earlier.find((s) => s.state === "late");
    if (late) return alreadyPaidError(late.hash);
    return earlier[0] ? unsettledError(earlier[0]) : null;
  }

  /** Sends, and keeps a record of the signed block unless the payment is known to be made. */
  async send(
    account: DerivedAccount,
    payment: Payment,
    warned: ReadonlySet<string>
  ): Promise<SendResult> {
    const to = normalizeNanoAddress(payment.to);
    const amountRaw = payment.amountRaw.toString();
    let hash = "";
    try {
      const result = await this.service().send(
        account,
        { to, amountRaw: payment.amountRaw },
        {
          earlier: () =>
            this.records
              .list(account.address)
              .filter(
                (s) =>
                  s.state !== "late" &&
                  // Also those left out of the question: this chain may be another one.
                  (!s.acknowledged || s.replaced) &&
                  !this.running.has(s.hash)
              ),
          beforeSigning: (found) => {
            const like = this.openLike(payment, found.dropped);
            if (found.landed.length + found.progress.size > 0) this.apply(found);
            assertNotRepeated(like, { to, amountRaw }, found.landed, warned);
            assertNotTooMany(this.open(account.address).length);
          },
          onSigned: (signed) => {
            const same = this.records.list().find((s) => s.hash === signed.hash);
            if (this.records.isPaid(signed.hash)) throw tryAgainError();
            // An open send with the same block becomes this payment, if the user knows about it.
            if (same && payment.request !== undefined && !warned.has(signed.hash)) {
              throw tryAgainError();
            }
            for (const h of warned) this.acknowledge(h);
            this.records.add({
              ...signed,
              from: account.address,
              to,
              amountRaw,
              ts: Date.now(),
              ...(payment.request !== undefined ? { request: payment.request } : {}),
            });
            hash = signed.hash;
            this.running.add(hash);
          },
        }
      );
      // The money is gone: a full storage must not turn this into an error.
      try {
        this.records.addPaid(hash);
        this.records.remove(hash);
      } catch {
        // The record stays and is found again later.
      }
      return result;
    } catch (err) {
      if (hash && err instanceof WebNanoError && err.code === "BROADCAST_FAILED") {
        this.records.update(hash, { state: "rejected" });
      }
      throw err;
    } finally {
      this.running.delete(hash);
    }
  }
}
