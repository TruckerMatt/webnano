import type { EncryptedVault } from "../core/vault";

const KEY = "webnano_pwa_vault_v1";

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export function loadVault(store: Store): EncryptedVault | null {
  try {
    const parsed = JSON.parse(store.getItem(KEY) ?? "null") as EncryptedVault | null;
    return parsed && parsed.version === 1 && typeof parsed.ciphertextB64 === "string"
      ? parsed
      : null;
  } catch {
    return null;
  }
}

/**
 * Stores `next` (null deletes) only if the stored vault still is the one this tab knows. Otherwise a
 * tab left open would overwrite the wallet that another tab created or changed since.
 */
export function replaceVault(
  store: Store,
  known: EncryptedVault | null,
  next: EncryptedVault | null
): void {
  if (JSON.stringify(loadVault(store)) !== JSON.stringify(known)) {
    throw new Error(
      "The wallet in this browser was changed in another tab, so nothing was saved here. Reload this page."
    );
  }
  if (next) store.setItem(KEY, JSON.stringify(next));
  else store.removeItem(KEY);
}
