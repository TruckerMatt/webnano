/** A signed send of which it is not known whether the network has it. */
export interface UnsettledSend {
  hash: string;
  previous: string;
  from: string;
  to: string;
  amountRaw: string;
  ts: number;
}

const KEY = "webnano_pwa_unsettled_v1";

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
          typeof s.amountRaw === "string" &&
          /^\d+$/.test(s.amountRaw) &&
          (from === undefined || s.from === from)
      );
    } catch {
      return [];
    }
  }

  /** Throws if it cannot be stored; the payment must then not be broadcast. */
  add(send: UnsettledSend): void {
    this.store.setItem(KEY, JSON.stringify([...this.list(), send]));
  }

  remove(hash: string): void {
    this.store.setItem(KEY, JSON.stringify(this.list().filter((s) => s.hash !== hash)));
  }

  clear(): void {
    this.store.removeItem(KEY);
  }
}
