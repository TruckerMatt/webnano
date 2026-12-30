import { assertNotRepeated, describeEarlierSend, type EarlierSend } from "../core/earlier-sends";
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
const MAX_RECORDS = 100;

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

  update(hash: string, patch: Partial<UnsettledSend>): void {
    this.save(this.list().map((s) => (s.hash === hash ? { ...s, ...patch } : s)));
  }

  remove(hash: string): void {
    this.save(this.list().filter((s) => s.hash !== hash));
  }

  clear(): void {
    this.store.removeItem(KEY);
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

  openLike(payment: Payment): UnsettledSend[] {
    const to = normalizeNanoAddress(payment.to);
    return this.open(payment.from).filter(
      (s) => s.to === to && s.amountRaw === payment.amountRaw.toString()
    );
  }

  acknowledge(send: Pick<UnsettledSend, "hash" | "state">): void {
    if (send.state === "late") this.records.remove(send.hash);
    else this.records.update(send.hash, { acknowledged: true });
  }

  /** Looks one send up. The record stays, whatever the answer is, until the user knows about it. */
  async check(send: UnsettledSend): Promise<"sent" | "dropped" | "unknown"> {
    if (send.state === "late") return "sent";
    const status = await this.service().sendStatus(
      send.from,
      send.hash,
      send.state === "rejected" ? undefined : send.previous
    );
    if (status === "sent") this.records.update(send.hash, { state: "late", acknowledged: false });
    if (status === "dropped") this.records.update(send.hash, { state: "rejected" });
    return status;
  }

  async checkAll(from: string): Promise<void> {
    for (const send of this.records.list(from)) {
      if (!this.running.has(send.hash)) await this.check(send);
    }
  }

  async clear(payment: Payment): Promise<Clearance> {
    const warned = new Set<string>();
    for (const earlier of this.openLike(payment)) {
      if ((await this.check(earlier)) === "sent") {
        this.records.remove(earlier.hash);
        // Another request for the same price must not get this payment's hash.
        if (payment.request !== undefined && earlier.request === payment.request) {
          return { kind: "paid", hash: earlier.hash };
        }
        const text = describeEarlierSend({ hash: earlier.hash, state: "late" });
        return {
          kind: "stop",
          message: `Nothing was sent now. ${text} Pay again only if you want to pay a second time.`,
        };
      }
      const state = this.records.list().find((s) => s.hash === earlier.hash)?.state;
      if (!this.confirm(`${describeEarlierSend({ hash: earlier.hash, state })} Pay again anyway?`)) {
        return { kind: "stop" };
      }
      warned.add(earlier.hash);
    }
    return { kind: "pay", warned };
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
              .filter((s) => s.state !== "late" && !s.acknowledged && !this.running.has(s.hash)),
          beforeSigning: (landed) => {
            const like = this.openLike(payment);
            for (const h of landed) this.records.update(h, { state: "late" });
            assertNotRepeated(like, { to, amountRaw }, landed, warned);
          },
          onSigned: (signed) => {
            for (const s of this.records.list()) if (warned.has(s.hash)) this.acknowledge(s);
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
      this.records.remove(hash);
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
