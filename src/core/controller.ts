import {
  MAX_OPEN_SENDS,
  alreadyPaidError,
  assertNotRepeated,
  assertNotTooMany,
  tryAgainError,
  unsettledError,
  type EarlierSend,
  type SearchResult,
} from "./earlier-sends";
import {
  canAutoApprove,
  createDefaultOriginPermission,
  isAutoApproveOrigin,
  reserveAutoSpend,
  rollbackAutoSpend,
  validateOriginBudgets,
  type OriginPermission,
} from "./permissions";
import {
  DEFAULT_AUTO_LOCK_MINUTES,
  DEFAULT_REPRESENTATIVE,
  DEFAULT_RPC_URL,
  WebNanoError,
  type ActivityEntry,
  type ApprovalDecision,
  type BalanceInfo,
  type PendingApprovalView,
  type PublicWalletState,
  type SendParams,
  type SendResult,
  type WalletSettings,
} from "./protocol";
import { HttpNanoWalletRpcClient, type NanoWalletRpcClient } from "./rpc";
import { normalizeHttpOrigin } from "./sender";
import {
  isValidNanoAddress,
  normalizeNanoAddress,
  parseSendAmountRaw,
} from "./units";
import {
  changeVaultPassword,
  createNewWallet,
  decryptVault,
  importWalletFromMnemonic,
  importWalletFromSeed,
  type DerivedAccount,
  type EncryptedVault,
} from "./vault";
import { WalletService, type ReceivePendingResult } from "./wallet-service";

export interface LocalStoreData {
  vault?: EncryptedVault;
  settings?: WalletSettings;
  permissions?: Record<string, OriginPermission>;
  activity?: ActivityEntry[];
  /** Hashes of payments that were made, newest first. Outlives the activity list. */
  paidHashes?: string[];
  cachedBalance?: BalanceInfo;
}

export interface SessionStoreData {
  /** Only the derived account keypair is held in session memory (never mnemonic/seed). */
  unlockedAccount?: DerivedAccount;
  /** Epoch ms after which the account must no longer be used. */
  autoLockAt?: number;
  pendingApproval?: PendingApprovalView | null;
}

export interface StorageAdapter {
  getLocal<K extends keyof LocalStoreData>(key: K): Promise<LocalStoreData[K]>;
  setLocal<K extends keyof LocalStoreData>(
    key: K,
    value: LocalStoreData[K]
  ): Promise<void>;
  getSession<K extends keyof SessionStoreData>(
    key: K
  ): Promise<SessionStoreData[K]>;
  removeLocal(keys: Array<keyof LocalStoreData>): Promise<void>;
  setSession<K extends keyof SessionStoreData>(
    key: K,
    value: SessionStoreData[K]
  ): Promise<void>;
  clearSession(): Promise<void>;
}

export interface ControllerHooks {
  /** Called when an approval popup must be opened for the given pending request ID. */
  openApprovalPopup?: (requestId: string) => Promise<void> | void;
  /** Called when a second request arrives while an approval popup is already open. */
  focusApprovalPopup?: (requestId: string) => Promise<void> | void;
  /** Called whenever wallet is unlocked or auto-lock minutes change (schedules alarm). */
  resetAutoLock?: (minutes: number) => Promise<void> | void;
  /** Called when wallet locks (clears alarm). */
  clearAutoLock?: () => Promise<void> | void;
  /** Optional RPC client factory override (used by tests). */
  createRpc?: (rpcUrl: string) => NanoWalletRpcClient;
  /** Optional clock override (ms). */
  nowMs?: () => number;
  /** Optional PBKDF2 iterations override (faster in tests). */
  pbkdf2Iterations?: number;
  /** Optional minimum PBKDF2 iterations for decryptVault (faster in tests). */
  minPbkdf2Iterations?: number;
}

interface InternalPendingRequest {
  view: PendingApprovalView;
  executing?: boolean;
  trace: SendTrace;
  /** The popup was closed during execution, so nobody can answer a failure any more. */
  abandoned?: boolean;
  execute?: (decision: ApprovalDecision) => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

const MAX_ACTIVITY = 50;
/** Limit for sends that are open but acknowledged: their hashes must not be claimed again. */
const MAX_UNSETTLED = 200;
const MAX_PAID_HASHES = 1000;

/** A send that the user should know about before paying the same again. */
const isOpenSend = (entry: ActivityEntry): boolean =>
  Boolean(entry.unsettled || entry.late) && !entry.acknowledged;

const toEarlierSend = (entry: ActivityEntry): EarlierSend => ({
  hash: entry.hash,
  previous: entry.previous,
  to: entry.counterparty ?? "",
  amountRaw: entry.amountRaw,
  ...(entry.search ? { search: entry.search } : {}),
  ...(entry.replaced ? { replaced: true } : {}),
  ...(entry.late ? { state: "late" } : entry.rejected ? { state: "rejected" } : {}),
});

/** `late`: it went through after the wallet had reported something else. */
function settled(entry: ActivityEntry, late: boolean): ActivityEntry {
  const {
    unsettled: _unsettled,
    previous: _previous,
    search: _search,
    replaced: _replaced,
    rejected: _rejected,
    acknowledged: _acknowledged,
    late: _late,
    ...rest
  } = entry;
  return late ? { ...rest, late: true } : rest;
}

/** Blocks that a site's payment request has to do with, for a truthful answer if it ends unpaid. */
interface SendTrace {
  /** Signed for this request, newest last. */
  own: string[];
  /** Earlier payments of this same site, of the same amount and to the same recipient. */
  earlier: string[];
}

interface SendDetails extends Pick<ActivityEntry, "origin" | "requestId" | "autoApproved" | "memo"> {
  /** Value of `generation` when the payment was requested. */
  generation: number;
  /** Set if a person confirmed: hashes of earlier identical sends that they were told about. */
  warned?: Set<string>;
  /** Called with the hash of a signed block, after which the payment may happen anyway. */
  onSigned?: (hash: string) => void;
}

/** What the user must type to delete the vault. */
export const RESET_CONFIRMATION = "DELETE";

function isSingleSafeRpcUrl(urlStr: string): boolean {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol === "https:") return true;
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "[::1]")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isSafeRpcUrl(urlStr: string): boolean {
  const parts = urlStr
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (parts.length === 0) return false;
  return parts.every(isSingleSafeRpcUrl);
}

export class WebNanoController {
  private readonly pending = new Map<string, InternalPendingRequest>();
  private openingApproval = false;
  /** Activity entries of sends that are still running, so not (yet) of unknown outcome. */
  private readonly sending = new Set<string>();
  /** Counts vault deletions, so that what began before one cannot write anything back after it. */
  private generation = 0;
  private readonly getNow: () => number;
  private readonly createRpc: (url: string) => NanoWalletRpcClient;
  private cachedWalletService: {
    url: string;
    rep: string;
    svc: WalletService;
  } | null = null;

  // Shared mutexes prevent stale permission writebacks AND frontier forks across RPC swaps.
  private storageChain: Promise<unknown> = Promise.resolve();
  private accountChain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly storage: StorageAdapter,
    private readonly hooks: ControllerHooks = {}
  ) {
    this.getNow = hooks.nowMs ?? (() => Date.now());
    this.createRpc = hooks.createRpc ?? ((url) => new HttpNanoWalletRpcClient(url));
  }

  private withStorageLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.storageChain.then(fn, fn);
    this.storageChain = next.catch(() => undefined);
    return next;
  }

  private readonly enqueueAccountOp = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = this.accountChain.then(fn, fn);
    this.accountChain = next.catch(() => undefined);
    return next;
  };

  private async getSettings(): Promise<WalletSettings> {
    const stored = await this.storage.getLocal("settings");
    return {
      rpcUrl: stored?.rpcUrl ?? DEFAULT_RPC_URL,
      autoLockMinutes: stored?.autoLockMinutes ?? DEFAULT_AUTO_LOCK_MINUTES,
      defaultRepresentative:
        stored?.defaultRepresentative ?? DEFAULT_REPRESENTATIVE,
    };
  }

  private async getPermissionsMap(): Promise<Record<string, OriginPermission>> {
    return (await this.storage.getLocal("permissions")) ?? {};
  }

  private async getWalletService(): Promise<WalletService> {
    const settings = await this.getSettings();
    if (
      !this.cachedWalletService ||
      this.cachedWalletService.url !== settings.rpcUrl ||
      this.cachedWalletService.rep !== settings.defaultRepresentative
    ) {
      this.cachedWalletService = {
        url: settings.rpcUrl,
        rep: settings.defaultRepresentative,
        svc: new WalletService(
          this.createRpc(settings.rpcUrl),
          settings.defaultRepresentative,
          this.enqueueAccountOp
        ),
      };
    }
    return this.cachedWalletService.svc;
  }

  /** Also enforces the auto-lock deadline itself: alarms do not run while the computer sleeps. */
  private async getUnlockedAccount(): Promise<DerivedAccount | null> {
    const account = await this.storage.getSession("unlockedAccount");
    if (!account) return null;
    const deadline = await this.storage.getSession("autoLockAt");
    if (typeof deadline === "number" && this.getNow() >= deadline) {
      await this.lock();
      return null;
    }
    return account;
  }

  private async restartAutoLock(minutes: number): Promise<void> {
    await this.storage.setSession("autoLockAt", this.getNow() + minutes * 60_000);
    await this.hooks.resetAutoLock?.(minutes);
  }

  private assertNotReset(generation: number): void {
    if (generation !== this.generation) {
      throw new WebNanoError("NO_WALLET", "The wallet was removed");
    }
  }

  private async updateActivity(
    generation: number,
    update: (entries: ActivityEntry[]) => ActivityEntry[]
  ): Promise<void> {
    await this.withStorageLock(async () => {
      this.assertNotReset(generation);
      const next = update((await this.storage.getLocal("activity")) ?? []);
      const known = (await this.storage.getLocal("paidHashes")) ?? [];
      const paid = next.filter((e) => e.type === "send" && !e.unsettled).map((e) => e.hash);
      if (paid.some((hash) => !known.includes(hash))) {
        await this.storage.setLocal(
          "paidHashes",
          [...new Set([...paid, ...known])].slice(0, MAX_PAID_HASHES)
        );
      }
      await this.storage.setLocal(
        "activity",
        next.filter(
          (entry, i) =>
            i < MAX_ACTIVITY || isOpenSend(entry) || (entry.unsettled && i < MAX_UNSETTLED)
        )
      );
    });
  }

  private async appendActivity(
    generation: number,
    entry: Omit<ActivityEntry, "id">,
    updateOthers = (entries: ActivityEntry[]) => entries
  ): Promise<string> {
    const id = crypto.randomUUID();
    await this.updateActivity(generation, (entries) => [{ ...entry, id }, ...updateOthers(entries)]);
    return id;
  }

  private settleActivity(
    generation: number,
    id: string,
    outcome: "sent" | "rejected"
  ): Promise<void> {
    return this.updateActivity(generation, (entries) =>
      entries.map((entry) => {
        if (entry.id !== id || !entry.unsettled) return entry;
        return outcome === "rejected"
          ? { ...entry, rejected: true }
          : settled(entry, false);
      })
    );
  }

  private async openSends(): Promise<ActivityEntry[]> {
    return ((await this.storage.getLocal("activity")) ?? []).filter(
      (entry) => isOpenSend(entry) && !this.sending.has(entry.id)
    );
  }

  /**
   * Earlier sends that this payment would repeat, whoever asked for them. For a site that includes
   * dismissed ones: they can still go through, and the user may not think of them there. Leaves out
   * those that cannot go through along with it: `dropped`, or if not given, what the last search found.
   */
  private async repeatedSends(
    to: string,
    amountRaw: bigint,
    bySite: boolean,
    dropped?: string[]
  ): Promise<ActivityEntry[]> {
    return ((await this.storage.getLocal("activity")) ?? []).filter(
      (entry) =>
        entry.type === "send" &&
        entry.counterparty === to &&
        entry.amountRaw === amountRaw.toString() &&
        !this.sending.has(entry.id) &&
        !(dropped ? dropped.includes(entry.hash) : entry.replaced) &&
        (isOpenSend(entry) || (bySite && entry.unsettled))
    );
  }

  /** Stores what a search in our own chain found out. */
  private applySearch(generation: number, found: SearchResult): Promise<void> {
    return this.updateActivity(generation, (entries) =>
      entries.map((entry) => {
        if (!entry.unsettled) return entry;
        if (found.landed.includes(entry.hash)) return settled(entry, true);
        const search = found.progress.get(entry.hash);
        return {
          ...entry,
          ...(search ? { search } : {}),
          ...(search ? { replaced: found.dropped.includes(entry.hash) } : {}),
          ...(found.dropped.includes(entry.hash) ? { rejected: true } : {}),
        };
      })
    );
  }

  /** Looks up sends whose outcome was unknown, for example after a timeout or a crash. */
  private async settleUnknownSends(svc: WalletService, address: string): Promise<void> {
    const generation = this.generation;
    const unknown = ((await this.storage.getLocal("activity")) ?? []).filter(
      (entry) => entry.unsettled && !this.sending.has(entry.id)
    );
    if (unknown.length === 0) return;
    await this.applySearch(generation, await svc.findSends(address, unknown.map(toEarlierSend)));
  }

  /** The user has read about these sends, so they no longer stand in the way of new payments. */
  async acknowledgeSends(ids: string[]): Promise<void> {
    await this.updateActivity(this.generation, (entries) =>
      entries.map((entry) => {
        if (!ids.includes(entry.id) || !isOpenSend(entry)) return entry;
        return entry.late ? settled(entry, false) : { ...entry, acknowledged: true };
      })
    );
  }

  /**
   * Sends and keeps a record of it. The record exists before the first broadcast and stays marked
   * as unsettled until the payment is known to have gone through, even if nodes reject it.
   * Refuses to repeat an earlier payment of that kind unless the user was warned about it. Makes one
   * payment at most: nothing here publishes the block of an earlier one along with it.
   */
  private async sendAndRecord(
    account: DerivedAccount,
    to: string,
    amountRaw: bigint,
    { generation, warned, onSigned, ...details }: SendDetails
  ): Promise<SendResult> {
    const svc = await this.getWalletService();
    const payment = { to, amountRaw: amountRaw.toString() };
    let entryId: string | undefined;
    let result: SendResult;
    try {
      result = await svc.send(
        account,
        { to, amountRaw },
        {
          // Also those left out above because of the last search: this chain may be another one.
          earlier: async () =>
            ((await this.storage.getLocal("activity")) ?? [])
              .filter((e) => e.unsettled && !this.sending.has(e.id) && (isOpenSend(e) || e.replaced))
              .map(toEarlierSend),
          beforeSigning: async (found) => {
            const { origin } = details;
            const like = await this.repeatedSends(
              to,
              amountRaw,
              origin !== undefined,
              found.dropped
            );
            const check = (entries: ActivityEntry[]) =>
              assertNotRepeated(
                entries.map(toEarlierSend),
                payment,
                found.landed,
                warned ?? new Set()
              );
            if (found.landed.length + found.progress.size > 0) {
              await this.applySearch(generation, found);
            }
            check(like.filter((e) => e.origin === origin));
            // Without a popup this error goes to the site, which must not learn about others.
            if (details.autoApproved && like.length > 0) throw tryAgainError();
            check(like);
            assertNotTooMany((await this.openSends()).length);
          },
          onSigned: async ({ hash, previous }) => {
            const same = ((await this.storage.getLocal("activity")) ?? []).find(
              (e) => e.type === "send" && e.hash === hash
            );
            const paid = (await this.storage.getLocal("paidHashes")) ?? [];
            if (paid.includes(hash) || (same && !same.unsettled)) throw tryAgainError();
            // An open send with the same block becomes this payment, if the user knows about it.
            if (same && details.origin && !warned?.has(hash)) throw tryAgainError();
            const known = (entries: ActivityEntry[]) =>
              entries
                .filter((e) => e.hash !== hash)
                .map((e) => (warned?.has(e.hash) ? { ...e, acknowledged: true } : e));
            entryId = await this.appendActivity(
              generation,
              {
                ...details,
                ts: this.getNow(),
                type: "send",
                counterparty: to,
                amountRaw: amountRaw.toString(),
                hash,
                previous,
                unsettled: true,
              },
              known
            );
            this.sending.add(entryId);
            onSigned?.(hash);
          },
        }
      );
    } catch (err) {
      const unknown = err instanceof WebNanoError && err.code === "BROADCAST_AMBIGUOUS";
      if (entryId && !unknown) {
        await this.settleActivity(generation, entryId, "rejected").catch(() => undefined);
      }
      if (entryId) this.sending.delete(entryId);
      // The person sees this error, and so may decide to pay (again) in spite of that send.
      if (warned && err instanceof WebNanoError && err.hash) warned.add(err.hash);
      throw err;
    }
    // The money is gone: from here on nothing may turn the result into an error.
    if (entryId) {
      await this.settleActivity(generation, entryId, "sent").catch(() => undefined);
      this.sending.delete(entryId);
    }
    // The search before signing has just covered the earlier sends, except dismissed ones. If the user
    // was asked because of one, find out whether that is needed again next time.
    await this.refreshBalance(Boolean(warned?.size)).catch(() => undefined);
    return result;
  }

  private async saveOriginPermissionDecision(
    origin: string,
    decision: ApprovalDecision,
    nowMs: number,
    generation: number
  ): Promise<void> {
    if (
      decision.autoApproveMaxRaw !== undefined ||
      decision.dailyBudgetRaw !== undefined
    ) {
      const check = validateOriginBudgets(
        decision.autoApproveMaxRaw ?? "0",
        decision.dailyBudgetRaw ?? "0"
      );
      if (!check.ok) {
        throw new WebNanoError("INVALID_AMOUNT", check.error);
      }
    }

    this.assertAutoApproveAllowed(origin, decision.autoApproveMaxRaw);

    await this.withStorageLock(async () => {
      this.assertNotReset(generation);
      const latest = await this.getPermissionsMap();
      const updated =
        latest[origin] ?? createDefaultOriginPermission(origin, nowMs);
      if (decision.autoApproveMaxRaw !== undefined) {
        updated.autoApproveMaxRaw = decision.autoApproveMaxRaw;
      }
      if (decision.dailyBudgetRaw !== undefined) {
        updated.dailyBudgetRaw = decision.dailyBudgetRaw;
      }
      latest[origin] = updated;
      await this.storage.setLocal("permissions", latest);
    });
  }

  private assertAutoApproveAllowed(origin: string, autoApproveMaxRaw?: string): void {
    if (autoApproveMaxRaw && BigInt(autoApproveMaxRaw) > 0n && !isAutoApproveOrigin(origin)) {
      throw new WebNanoError(
        "INSECURE_ORIGIN",
        "Auto-approve needs an https:// site. Others on the network can change an http:// page."
      );
    }
  }

  private async openSingleFlightApproval(
    view: Omit<PendingApprovalView, "id" | "createdAt" | "walletLocked">,
    execute: (decision: ApprovalDecision) => Promise<unknown>,
    trace: SendTrace = { own: [], earlier: [] }
  ): Promise<unknown> {
    // Prevent popup-bombing DoS synchronously before any await (fixes Promise.all TOCTOU).
    if (this.openingApproval || this.pending.size > 0) {
      const existingId = this.pending.keys().next().value as string | undefined;
      if (existingId) {
        await Promise.resolve(this.hooks.focusApprovalPopup?.(existingId)).catch(
          () => undefined
        );
      }
      throw new WebNanoError(
        "REQUEST_IN_PROGRESS",
        "Another WebNano approval popup is already open. Complete or close it first."
      );
    }

    this.openingApproval = true;
    let id = "";
    let fullView: PendingApprovalView;
    try {
      const unlocked = await this.getUnlockedAccount();
      id = crypto.randomUUID();
      fullView = {
        ...view,
        id,
        createdAt: this.getNow(),
        walletLocked: unlocked === null,
      };
      await this.storage.setSession("pendingApproval", fullView);
    } catch (err) {
      this.openingApproval = false;
      throw err;
    }

    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { view: fullView, execute, trace, resolve, reject });
      this.openingApproval = false;
      Promise.resolve()
        .then(() => this.hooks.openApprovalPopup?.(id))
        .catch(async (err) => {
          this.pending.delete(id);
          await this.storage.setSession("pendingApproval", null).catch(() => undefined);
          reject(
            err instanceof Error
              ? err
              : new WebNanoError("POPUP_FAILED", "Failed to open approval popup")
          );
        });
    });
  }

  getPendingRequest(id: string): PendingApprovalView | null {
    const req = this.pending.get(id);
    return req ? { ...req.view } : null;
  }

  /**
   * Resolves a pending approval request.
   * For approved requests, runs execution (e.g. sign & broadcast) BEFORE closing the popup
   * so errors (such as WALLET_LOCKED or INSUFFICIENT_BALANCE) are surfaced inline to the user.
   */
  async resolvePendingRequest(
    id: string,
    decision: ApprovalDecision
  ): Promise<{ ok: boolean }> {
    const req = this.pending.get(id);
    if (!req) {
      throw new WebNanoError(
        "REQUEST_NOT_FOUND",
        "Approval request no longer pending"
      );
    }
    if (req.executing) {
      throw new WebNanoError(
        "REQUEST_IN_PROGRESS",
        "This request is already being processed"
      );
    }

    if (!decision.approved) {
      this.pending.delete(id);
      await this.rejectUnpaid(req, new WebNanoError("USER_REJECTED", "Request rejected by user"));
      return { ok: true };
    }

    // Validate budgets up front before attempting send.
    if (
      decision.autoApproveMaxRaw !== undefined ||
      decision.dailyBudgetRaw !== undefined
    ) {
      const check = validateOriginBudgets(
        decision.autoApproveMaxRaw ?? "0",
        decision.dailyBudgetRaw ?? "0"
      );
      if (!check.ok) {
        throw new WebNanoError("INVALID_AMOUNT", check.error);
      }
    }
    this.assertAutoApproveAllowed(req.view.origin, decision.autoApproveMaxRaw);

    // Execute action while keeping pending request alive in case of recoverable error (e.g. WALLET_LOCKED).
    // Mark executing=true so closing the popup window mid-broadcast cannot emit a false USER_REJECTED.
    req.executing = true;
    let result: unknown;
    try {
      result = req.execute ? await req.execute(decision) : decision;
    } catch (err) {
      req.executing = false;
      const unknown = err instanceof WebNanoError && err.code === "BROADCAST_AMBIGUOUS";
      // After an unknown outcome a second click on Approve could pay twice, so the request ends.
      if (unknown || req.abandoned) {
        this.pending.delete(id);
        await this.rejectUnpaid(req, err instanceof Error ? err : new Error(String(err)));
      }
      throw err;
    }

    this.pending.delete(id);
    req.resolve(result);
    await this.storage.setSession("pendingApproval", null).catch(() => undefined);
    return { ok: true };
  }

  rejectPendingById(id: string, reason = "Approval popup closed"): void {
    const req = this.pending.get(id);
    if (!req) return;
    if (req.executing) {
      req.abandoned = true;
      return;
    }
    this.pending.delete(id);
    void this.rejectUnpaid(req, new WebNanoError("USER_REJECTED", reason));
  }

  /**
   * Ends a request without a success. `reason` must not hide from the site that a block was signed
   * for this request, or that an earlier payment of its may have been made.
   */
  private async rejectUnpaid(req: InternalPendingRequest, reason: Error): Promise<void> {
    const { own, earlier } = req.trace;
    let answer = reason;
    const hash = reason instanceof WebNanoError ? reason.hash : undefined;
    if (hash && !own.includes(hash) && !earlier.includes(hash)) {
      // About a payment that this site has nothing to do with.
      answer = new WebNanoError("USER_REJECTED", "Nothing was sent");
    }
    const complete =
      answer === reason && hash && (reason as WebNanoError).code !== "UNSETTLED_PAYMENT";
    if (!complete && own.length + earlier.length > 0) {
      const activity = await this.storage.getLocal("activity").catch(() => undefined);
      const paid = [...own, ...earlier].find((hash) =>
        activity?.some((e) => e.hash === hash && !e.unsettled)
      );
      const last = own[own.length - 1];
      if (paid) {
        answer = own.includes(paid)
          ? new WebNanoError("ALREADY_PAID", "The payment was made.", paid)
          : alreadyPaidError(paid);
      } else if (last) {
        answer = new WebNanoError(
          "BROADCAST_AMBIGUOUS",
          `The payment was signed and may still be made. Do not pay again before checking block ${last}.`,
          last
        );
      } else {
        answer = unsettledError({ hash: earlier[earlier.length - 1] });
      }
    }
    req.reject(answer);
    await this.storage.setSession("pendingApproval", null).catch(() => undefined);
  }

  /**
   * For a site that got no answer, because the worker was restarted or the request took too long:
   * the block that was signed for this very request, if there is one.
   */
  async findSendOutcome(
    rawOrigin: string | undefined,
    requestId: unknown
  ): Promise<WebNanoError | null> {
    const origin = normalizeHttpOrigin(rawOrigin);
    if (!origin || typeof requestId !== "string" || !requestId) return null;
    const signed = ((await this.storage.getLocal("activity")) ?? []).filter(
      (e) => e.type === "send" && e.origin === origin && e.requestId === requestId
    );
    const entry = signed.find((e) => !e.unsettled) ?? signed[0];
    if (!entry) return null;
    return entry.unsettled
      ? new WebNanoError(
          "BROADCAST_AMBIGUOUS",
          `The payment was signed and may have been made. Do not pay again before checking block ${entry.hash}.`,
          entry.hash
        )
      : new WebNanoError("ALREADY_PAID", "The payment was made.", entry.hash);
  }

  async getState(): Promise<PublicWalletState> {
    const [vault, unlocked, settings, permissionsMap, activity, cachedBalance] =
      await Promise.all([
        this.storage.getLocal("vault"),
        this.getUnlockedAccount(),
        this.getSettings(),
        this.getPermissionsMap(),
        this.storage.getLocal("activity"),
        this.storage.getLocal("cachedBalance"),
      ]);

    return {
      hasWallet: Boolean(vault),
      unlocked: Boolean(vault && unlocked),
      address: vault?.address,
      publicKey: vault?.publicKey,
      settings,
      permissions: Object.values(permissionsMap).sort(
        (a, b) => b.connectedAt - a.connectedAt
      ),
      activity: activity ?? [],
      cachedBalance,
    };
  }

  async createWallet(password: string): Promise<{
    address: string;
    mnemonic: string;
  }> {
    const existing = await this.storage.getLocal("vault");
    if (existing) {
      throw new WebNanoError("WALLET_EXISTS", "A wallet is already initialized");
    }
    const { vault, secret, account } = await createNewWallet(
      password,
      this.hooks.pbkdf2Iterations
    );
    await this.storage.setLocal("vault", vault);
    // Only store derived account keypair in session — never mnemonic or seed!
    await this.storage.setSession("unlockedAccount", account);
    const settings = await this.getSettings();
    await this.restartAutoLock(settings.autoLockMinutes);
    return { address: account.address, mnemonic: secret.mnemonic! };
  }

  async importMnemonic(
    mnemonic: string,
    password: string
  ): Promise<{ address: string }> {
    const existing = await this.storage.getLocal("vault");
    if (existing) {
      throw new WebNanoError("WALLET_EXISTS", "A wallet is already initialized");
    }
    const { vault, account } = await importWalletFromMnemonic(
      mnemonic,
      password,
      this.hooks.pbkdf2Iterations
    );
    await this.storage.setLocal("vault", vault);
    await this.storage.setSession("unlockedAccount", account);
    const settings = await this.getSettings();
    await this.restartAutoLock(settings.autoLockMinutes);
    return { address: account.address };
  }

  async importSeed(
    seedHex: string,
    password: string
  ): Promise<{ address: string }> {
    const existing = await this.storage.getLocal("vault");
    if (existing) {
      throw new WebNanoError("WALLET_EXISTS", "A wallet is already initialized");
    }
    const { vault, account } = await importWalletFromSeed(
      seedHex,
      password,
      this.hooks.pbkdf2Iterations
    );
    await this.storage.setLocal("vault", vault);
    await this.storage.setSession("unlockedAccount", account);
    const settings = await this.getSettings();
    await this.restartAutoLock(settings.autoLockMinutes);
    return { address: account.address };
  }

  async unlock(password: string): Promise<{ address: string }> {
    const vault = await this.storage.getLocal("vault");
    if (!vault) {
      throw new WebNanoError("NO_WALLET", "No wallet configured");
    }
    const secret = await decryptVault(vault, password, {
      minIterations: this.hooks.minPbkdf2Iterations,
    });
    const { deriveAccount } = await import("./vault");
    const account = deriveAccount(
      secret.seed,
      secret.seedType,
      secret.accountIndex
    );
    await this.storage.setSession("unlockedAccount", account);
    for (const item of this.pending.values()) {
      item.view.walletLocked = false;
    }
    const settings = await this.getSettings();
    await this.restartAutoLock(settings.autoLockMinutes);
    return { address: vault.address };
  }

  async lock(): Promise<void> {
    await this.storage.clearSession();
    await this.hooks.clearAutoLock?.();
    for (const item of this.pending.values()) {
      item.view.walletLocked = true;
    }
  }

  async exportMnemonic(
    password: string
  ): Promise<{ mnemonic?: string; seed: string }> {
    const vault = await this.storage.getLocal("vault");
    if (!vault) {
      throw new WebNanoError("NO_WALLET", "No wallet configured");
    }
    const secret = await decryptVault(vault, password, {
      minIterations: this.hooks.minPbkdf2Iterations,
    });
    return { mnemonic: secret.mnemonic, seed: secret.seed };
  }

  async changePassword(currentPassword: string, newPassword: string): Promise<void> {
    await this.withStorageLock(async () => {
      const vault = await this.storage.getLocal("vault");
      if (!vault) {
        throw new WebNanoError("NO_WALLET", "No wallet configured");
      }
      const next = await changeVaultPassword(vault, currentPassword, newPassword, {
        iterations: this.hooks.pbkdf2Iterations,
        minIterations: this.hooks.minPbkdf2Iterations,
      });
      await this.storage.setLocal("vault", next);
    });
  }

  /**
   * Deletes the wallet from this browser. Works while locked, for users who forgot the password.
   * Waits for a running payment, and keeps the general settings.
   */
  async resetWallet(confirmation: string): Promise<void> {
    if (confirmation !== RESET_CONFIRMATION) {
      throw new WebNanoError(
        "CONFIRMATION_REQUIRED",
        `Type ${RESET_CONFIRMATION} to delete the wallet from this browser`
      );
    }
    await this.enqueueAccountOp(async () => {
      for (const id of [...this.pending.keys()]) {
        this.rejectPendingById(id, "Wallet was removed");
      }
      await this.lock();
      await this.withStorageLock(() => {
        this.generation += 1;
        return this.storage.removeLocal([
          "vault",
          "permissions",
          "activity",
          "paidHashes",
          "cachedBalance",
        ]);
      });
    });
  }

  async refreshBalance(settle = true): Promise<BalanceInfo> {
    const vault = await this.storage.getLocal("vault");
    if (!vault) {
      throw new WebNanoError("NO_WALLET", "No wallet configured");
    }
    const svc = await this.getWalletService();
    const balance = await svc.getBalance({ address: vault.address });
    const current = await this.withStorageLock(async () => {
      if ((await this.storage.getLocal("vault"))?.address !== vault.address) return false;
      await this.storage.setLocal("cachedBalance", balance);
      return true;
    });
    if (!current) return balance;
    if (settle) await this.settleUnknownSends(svc, vault.address);
    return balance;
  }

  async receivePending(): Promise<ReceivePendingResult> {
    const account = await this.getUnlockedAccount();
    if (!account) {
      throw new WebNanoError(
        "WALLET_LOCKED",
        "Unlock your wallet to receive pending XNO"
      );
    }
    const svc = await this.getWalletService();
    const generation = this.generation;
    const result = await svc.receiveAllPending(account);
    if (result.receivedCount > 0) {
      await this.appendActivity(generation, {
        ts: this.getNow(),
        type: "receive",
        amountRaw: result.totalReceivedRaw,
        hash: result.hashes[result.hashes.length - 1],
      });
    }
    await this.refreshBalance().catch(() => undefined);
    return result;
  }

  /**
   * `warned`: hashes from earlier UNSETTLED_PAYMENT or BROADCAST_FAILED errors for this payment, if
   * the user wants to pay in spite of them.
   */
  async manualSend(params: SendParams, warned: string[] = []): Promise<SendResult> {
    const generation = this.generation;
    const account = await this.getUnlockedAccount();
    if (!account) {
      throw new WebNanoError("WALLET_LOCKED", "Unlock your wallet to send XNO");
    }
    const amountRaw = parseSendAmountRaw(params);
    if (!isValidNanoAddress(params.to)) {
      throw new WebNanoError("INVALID_ADDRESS", "Invalid recipient Nano address");
    }
    return this.sendAndRecord(account, normalizeNanoAddress(params.to), amountRaw, {
      memo: params.memo,
      generation,
      warned: new Set(warned),
    });
  }

  async updateOriginPermission(
    origin: string,
    patch: { autoApproveMaxRaw: string; dailyBudgetRaw: string }
  ): Promise<OriginPermission> {
    const normalized = normalizeHttpOrigin(origin);
    if (!normalized) {
      throw new WebNanoError("INVALID_ORIGIN", "Invalid origin URL");
    }
    const valid = validateOriginBudgets(
      patch.autoApproveMaxRaw,
      patch.dailyBudgetRaw
    );
    if (!valid.ok) {
      throw new WebNanoError("INVALID_AMOUNT", valid.error);
    }

    this.assertAutoApproveAllowed(normalized, patch.autoApproveMaxRaw);

    return this.withStorageLock(async () => {
      const permissions = await this.getPermissionsMap();
      const current =
        permissions[normalized] ??
        createDefaultOriginPermission(normalized, this.getNow());
      const updated: OriginPermission = {
        ...current,
        autoApproveMaxRaw: patch.autoApproveMaxRaw,
        dailyBudgetRaw: patch.dailyBudgetRaw,
      };
      permissions[normalized] = updated;
      await this.storage.setLocal("permissions", permissions);
      return updated;
    });
  }

  async revokeOrigin(origin: string): Promise<void> {
    const normalized = normalizeHttpOrigin(origin);
    if (!normalized) return;
    await this.withStorageLock(async () => {
      const permissions = await this.getPermissionsMap();
      delete permissions[normalized];
      await this.storage.setLocal("permissions", permissions);
    });
  }

  async updateSettings(patch: Partial<WalletSettings>): Promise<WalletSettings> {
    return this.withStorageLock(async () => {
      const current = await this.getSettings();
      const nextRpc = patch.rpcUrl?.trim() || current.rpcUrl;
      if (!isSafeRpcUrl(nextRpc)) {
        throw new WebNanoError(
          "INVALID_RPC_URL",
          "RPC URL must use https:// (or http://localhost for local nodes)"
        );
      }

      const nextRep =
        patch.defaultRepresentative?.trim() || current.defaultRepresentative;
      if (!isValidNanoAddress(nextRep)) {
        throw new WebNanoError(
          "INVALID_ADDRESS",
          "Invalid representative Nano address"
        );
      }

      let nextLock = current.autoLockMinutes;
      if (patch.autoLockMinutes !== undefined) {
        if (!Number.isFinite(patch.autoLockMinutes)) {
          throw new WebNanoError(
            "INVALID_SETTING",
            "autoLockMinutes must be a finite number"
          );
        }
        nextLock = Math.max(1, Math.min(1440, Math.floor(patch.autoLockMinutes)));
      }

      const updated: WalletSettings = {
        rpcUrl: nextRpc,
        autoLockMinutes: nextLock,
        defaultRepresentative: normalizeNanoAddress(nextRep),
      };
      await this.storage.setLocal("settings", updated);
      // Clearing cachedWalletService preserves the shared accountChain mutex!
      this.cachedWalletService = null;

      if (await this.getUnlockedAccount()) {
        await this.restartAutoLock(updated.autoLockMinutes);
      }
      return updated;
    });
  }

  // ---- Website-facing window.nano provider dispatcher ----

  async handleProviderRequest(
    rawOrigin: string | undefined,
    method: string,
    params: unknown,
    requestId?: string
  ): Promise<unknown> {
    const origin = normalizeHttpOrigin(rawOrigin);
    if (!origin) {
      throw new WebNanoError(
        "INVALID_ORIGIN",
        "WebNano is only available on non-opaque http(s) origins"
      );
    }

    if (method === "isEnabled") {
      const perms = await this.getPermissionsMap();
      return { enabled: Boolean(perms[origin]) };
    }

    const generation = this.generation;
    const vault = await this.storage.getLocal("vault");
    if (!vault) {
      throw new WebNanoError(
        "NO_WALLET",
        "WebNano wallet is not set up yet. Open the extension popup to create or import a wallet."
      );
    }

    if (method === "enable") {
      const perms = await this.getPermissionsMap();
      if (perms[origin]) {
        return { address: vault.address, enabled: true };
      }

      return this.openSingleFlightApproval(
        {
          kind: "enable",
          origin,
          alreadyConnected: false,
        },
        async (decision) => {
          await this.saveOriginPermissionDecision(
            origin,
            decision,
            this.getNow(),
            generation
          );
          return { address: vault.address, enabled: true };
        }
      );
    }

    if (method === "getAccount") {
      const perms = await this.getPermissionsMap();
      if (!perms[origin]) {
        throw new WebNanoError(
          "UNAUTHORIZED",
          "Origin is not connected. Call window.nano.enable() first."
        );
      }
      return { address: vault.address, publicKey: vault.publicKey };
    }

    if (method === "send") {
      if (!params || typeof params !== "object" || Array.isArray(params)) {
        throw new WebNanoError(
          "INVALID_PARAMS",
          "send() expects { to, amountRaw | amountXno }"
        );
      }
      const p = params as SendParams;
      if (!isValidNanoAddress(p.to)) {
        throw new WebNanoError("INVALID_ADDRESS", "Invalid recipient Nano address");
      }
      let amountRaw: bigint;
      try {
        amountRaw = parseSendAmountRaw(p);
      } catch (err) {
        throw new WebNanoError(
          "INVALID_AMOUNT",
          err instanceof Error ? err.message : "Invalid amount"
        );
      }
      const normalizedTo = normalizeNanoAddress(p.to);
      const memo =
        typeof p.memo === "string" && p.memo.trim().length > 0
          ? p.memo.trim().slice(0, 120)
          : undefined;

      // Atomically check auto-approve AND reserve daily budget BEFORE calling svc.send().
      // Prevents concurrent Promise.all() auto-approve calls from draining past dailyBudgetRaw!
      const reservation = await this.withStorageLock(async () => {
        this.assertNotReset(generation);
        const now = this.getNow();
        const perms = await this.getPermissionsMap();
        const existingPerm = perms[origin];
        const unlocked = await this.getUnlockedAccount();
        const check = canAutoApprove(existingPerm, amountRaw, now);
        // A payment that failed may have gone through, or still do so: let the user decide.
        const repeats = await this.repeatedSends(normalizedTo, amountRaw, true);
        const unsettled = repeats.length > 0;
        const tooMany = (await this.openSends()).length >= MAX_OPEN_SENDS;

        if (unlocked && existingPerm && check.allowed && !unsettled && !tooMany) {
          const { permission, reservationId } = reserveAutoSpend(
            existingPerm,
            amountRaw,
            now
          );
          perms[origin] = permission;
          await this.storage.setLocal("permissions", perms);
          return {
            autoApproved: true as const,
            reservationId,
            alreadyConnected: true,
            reason: undefined,
            repeats,
          };
        }

        return {
          autoApproved: false as const,
          reservationId: undefined,
          alreadyConnected: Boolean(existingPerm),
          repeats,
          reason: unsettled
            ? "UNSETTLED_PAYMENT"
            : tooMany
              ? "TOO_MANY_UNSETTLED"
              : !unlocked
              ? "WALLET_LOCKED"
              : (check.reason ?? "AUTO_APPROVE_DISABLED"),
        };
      });

      const performSend = async (
        autoApproved: boolean,
        options: Pick<SendDetails, "warned" | "onSigned">
      ): Promise<SendResult> => {
        const activeAccount = await this.getUnlockedAccount();
        if (!activeAccount) {
          throw new WebNanoError("WALLET_LOCKED", "Wallet is locked");
        }
        const settings = await this.getSettings();
        // Auto-approved sends must NOT extend the wallet auto-lock timer!
        if (!autoApproved) {
          await this.restartAutoLock(settings.autoLockMinutes);
        }

        return this.sendAndRecord(activeAccount, normalizedTo, amountRaw, {
          origin,
          ...(requestId ? { requestId } : {}),
          autoApproved,
          memo,
          generation,
          ...options,
        });
      };

      if (reservation.autoApproved && reservation.reservationId) {
        let signed = false;
        try {
          return await performSend(true, { onSigned: () => void (signed = true) });
        } catch (err) {
          // A signed payment stays in the budget: a node can publish it and say that it did not.
          if (!signed) {
            await this.withStorageLock(async () => {
              const latest = await this.getPermissionsMap();
              if (latest[origin]) {
                latest[origin] = rollbackAutoSpend(
                  latest[origin],
                  reservation.reservationId
                );
                await this.storage.setLocal("permissions", latest);
              }
            });
          }
          throw err;
        }
      }

      // The popup warns about these.
      const warned = new Set(reservation.repeats.map((e) => e.hash));
      const trace: SendTrace = {
        own: [],
        earlier: reservation.repeats.filter((e) => e.origin === origin).map((e) => e.hash),
      };
      return this.openSingleFlightApproval(
        {
          kind: "send",
          origin,
          alreadyConnected: reservation.alreadyConnected,
          to: normalizedTo,
          amountRaw: amountRaw.toString(),
          memo,
          reason: reservation.reason,
        },
        async (decision) => {
          // Execute send FIRST (fails cleanly if still locked or insufficient balance without mutating permissions).
          const result = await performSend(false, {
            warned,
            onSigned: (hash) => void trace.own.push(hash),
          }).catch(async (err) => {
            const hash = err instanceof WebNanoError ? err.hash : undefined;
            const activity = hash ? await this.storage.getLocal("activity") : undefined;
            if (activity?.some((e) => e.hash === hash && e.origin === origin)) {
              trace.earlier.push(hash!);
            }
            throw err;
          });
          // The payment is made: failing now would invite a second one.
          await this.saveOriginPermissionDecision(
            origin,
            decision,
            this.getNow(),
            generation
          ).catch(() => undefined);
          return result;
        },
        trace
      );
    }

    throw new WebNanoError("UNSUPPORTED_METHOD", `Unsupported method: ${method}`);
  }
}
