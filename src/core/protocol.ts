import type { SearchProgress } from "./earlier-sends";
import type { OriginPermission } from "./permissions";
import type { NanoStateBlock } from "./rpc";

export const DEFAULT_RPC_URL =
  "https://rainstorm.city/api,https://app.natrium.io/api,https://rpc.nano.to";
export const DEFAULT_PWA_RPC_URL = "/rpc";
export const DEFAULT_REPRESENTATIVE =
  "nano_3t6k35gi95xu6tergt6p69ck76ogmitsa8mnijtpxm9fkcm736xtoncuohr3";
export const DEFAULT_AUTO_LOCK_MINUTES = 15;
export const POCKET_CHANGE_WARNING_XNO = "10";
export const PROVIDER_CHANNEL = "webnano-provider-v1";
export const WEBNANO_VERSION = "0.1.1";

export type ProviderMethod = "enable" | "isEnabled" | "getAccount" | "send";

export interface SendParams {
  to: string;
  /** Exact amount in raw integer string (takes precedence if provided). */
  amountRaw?: string;
  /** Amount as decimal XNO string (converted to raw). */
  amountXno?: string;
  /** Optional human-readable memo shown in the approval popup (never sent on-chain). */
  memo?: string;
}

export interface SendResult {
  hash: string;
  block: NanoStateBlock;
  amountRaw: string;
  to: string;
  from: string;
}

export interface ActivityEntry {
  id: string;
  ts: number;
  type: "send" | "receive";
  origin?: string;
  /** Tells the requests of a site apart. */
  requestId?: string;
  counterparty?: string;
  amountRaw: string;
  hash: string;
  autoApproved?: boolean;
  memo?: string;
  /** Set for a signed send that is not known to have gone through, also if nodes rejected it. */
  unsettled?: boolean;
  /** Frontier the unsettled send was built on. */
  previous?: string;
  /** What is known of the chain after `previous`. */
  search?: SearchProgress;
  /** With `unsettled`: nodes said that it is dead. They can be wrong, or lie. */
  rejected?: boolean;
  /** Another block has its place in the chain, says the latest search (see `SearchResult.dropped`). */
  replaced?: boolean;
  /** It went through, but only after the wallet had reported something else. */
  late?: boolean;
  /** The user knew about this send and chose to pay the same again. */
  acknowledged?: boolean;
}

export interface WalletSettings {
  rpcUrl: string;
  autoLockMinutes: number;
  defaultRepresentative: string;
}

export interface PendingApprovalView {
  id: string;
  kind: "enable" | "send";
  origin: string;
  createdAt: number;
  alreadyConnected: boolean;
  to?: string;
  amountRaw?: string;
  memo?: string;
  reason?: string;
  walletLocked: boolean;
}

export interface ApprovalDecision {
  approved: boolean;
  /** Optional per-tx auto-approve threshold (raw) to save for this origin. */
  autoApproveMaxRaw?: string;
  /** Optional 24h daily budget (raw) to save for this origin. */
  dailyBudgetRaw?: string;
}

export interface BalanceInfo {
  address: string;
  confirmedRaw: string;
  confirmedXno: string;
  pendingRaw: string;
  pendingXno: string;
  pendingCount: number;
  unopened: boolean;
}

export interface PublicWalletState {
  hasWallet: boolean;
  unlocked: boolean;
  address?: string;
  publicKey?: string;
  settings: WalletSettings;
  permissions: OriginPermission[];
  activity: ActivityEntry[];
  cachedBalance?: BalanceInfo;
}

export interface ProviderErrorPayload {
  code: string;
  message: string;
  /** Block to look up: the signed one, or for the codes about an earlier payment that one. */
  hash?: string;
}

export class WebNanoError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly hash?: string
  ) {
    super(message);
    this.name = "WebNanoError";
  }

  toJSON(): ProviderErrorPayload {
    return {
      code: this.code,
      message: this.message,
      ...(this.hash ? { hash: this.hash } : {}),
    };
  }
}
