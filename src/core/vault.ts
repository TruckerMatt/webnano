import { tools, wallet as nanoWallet } from "nanocurrency-web";
import { WebNanoError } from "./protocol";

export const DEFAULT_PBKDF2_ITERATIONS = 600_000;
export const MIN_PBKDF2_ITERATIONS = 100_000;
export const MAX_PBKDF2_ITERATIONS = 5_000_000;
export const MIN_PASSWORD_LENGTH = 8;

export interface DerivedAccount {
  address: string;
  publicKey: string;
  privateKey: string;
}

export interface VaultSecret {
  mnemonic?: string;
  seed: string; // 128-char hex (BIP39) or 64-char hex (legacy)
  seedType: "bip39" | "legacy";
  accountIndex: number;
  createdAt: number;
}

export interface EncryptedVault {
  version: 1;
  kdf: "PBKDF2-SHA256";
  iterations: number;
  saltB64: string;
  ivB64: string;
  ciphertextB64: string;
  address: string;
  publicKey: string;
}

export interface DecryptVaultOptions {
  /** Minimum allowed PBKDF2 iteration count (defaults to 100,000; lower only in unit tests). */
  minIterations?: number;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function assertPassword(password: string): void {
  if (typeof password !== "string" || password.trim().length < MIN_PASSWORD_LENGTH) {
    throw new WebNanoError(
      "WEAK_PASSWORD",
      `Password must contain at least ${MIN_PASSWORD_LENGTH} non-whitespace characters`
    );
  }
}

function buildVaultAad(meta: {
  version: number;
  kdf: string;
  iterations: number;
  address: string;
  publicKey: string;
}): Uint8Array {
  return textEncoder.encode(
    JSON.stringify({
      version: meta.version,
      kdf: meta.kdf,
      iterations: meta.iterations,
      address: meta.address,
      publicKey: meta.publicKey,
    })
  );
}

async function deriveAesKey(
  password: string,
  salt: Uint8Array,
  iterations: number
): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(password),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: salt as BufferSource,
      iterations,
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export function deriveAccount(
  seed: string,
  seedType: "bip39" | "legacy" = "bip39",
  index = 0
): DerivedAccount {
  const accounts =
    seedType === "legacy"
      ? nanoWallet.legacyAccounts(seed, index, index)
      : nanoWallet.accounts(seed, index, index);
  const acct = accounts[0];
  if (!acct) {
    throw new WebNanoError("DERIVE_FAILED", "Failed to derive Nano account");
  }
  return {
    address: acct.address,
    publicKey: acct.publicKey,
    privateKey: acct.privateKey,
  };
}

export async function encryptVault(
  secret: VaultSecret,
  password: string,
  address: string,
  publicKey: string,
  iterations = DEFAULT_PBKDF2_ITERATIONS
): Promise<EncryptedVault> {
  assertPassword(password);
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > MAX_PBKDF2_ITERATIONS) {
    throw new WebNanoError("INVALID_VAULT", "Invalid PBKDF2 iteration count");
  }

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey(password, salt, iterations);
  const aad = buildVaultAad({
    version: 1,
    kdf: "PBKDF2-SHA256",
    iterations,
    address,
    publicKey,
  });

  const plaintext = textEncoder.encode(JSON.stringify(secret));
  const cipherBuffer = await crypto.subtle.encrypt(
    {
      name: "AES-GCM",
      iv: iv as BufferSource,
      additionalData: aad as BufferSource,
    },
    key,
    plaintext
  );

  return {
    version: 1,
    kdf: "PBKDF2-SHA256",
    iterations,
    saltB64: bytesToBase64(salt),
    ivB64: bytesToBase64(iv),
    ciphertextB64: bytesToBase64(new Uint8Array(cipherBuffer)),
    address,
    publicKey,
  };
}

export async function decryptVault(
  vault: EncryptedVault,
  password: string,
  options: DecryptVaultOptions = {}
): Promise<VaultSecret> {
  if (!vault || vault.version !== 1 || vault.kdf !== "PBKDF2-SHA256") {
    throw new WebNanoError("INVALID_VAULT", "Unsupported vault format");
  }
  const minIter = options.minIterations ?? MIN_PBKDF2_ITERATIONS;
  if (
    !Number.isInteger(vault.iterations) ||
    vault.iterations < minIter ||
    vault.iterations > MAX_PBKDF2_ITERATIONS
  ) {
    throw new WebNanoError("INVALID_VAULT", "Invalid vault KDF iteration count");
  }
  if (!password) {
    throw new WebNanoError("INVALID_PASSWORD", "Password is required");
  }

  let salt: Uint8Array;
  let iv: Uint8Array;
  let ciphertext: Uint8Array;
  try {
    salt = base64ToBytes(vault.saltB64);
    iv = base64ToBytes(vault.ivB64);
    ciphertext = base64ToBytes(vault.ciphertextB64);
  } catch {
    throw new WebNanoError("INVALID_VAULT", "Corrupted vault encoding");
  }

  if (salt.length < 16 || iv.length !== 12 || ciphertext.length < 16) {
    throw new WebNanoError("INVALID_VAULT", "Corrupted vault parameters");
  }

  const key = await deriveAesKey(password, salt, vault.iterations);
  const aad = buildVaultAad({
    version: vault.version,
    kdf: vault.kdf,
    iterations: vault.iterations,
    address: vault.address,
    publicKey: vault.publicKey,
  });

  let plaintext: ArrayBuffer;
  try {
    plaintext = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: iv as BufferSource,
        additionalData: aad as BufferSource,
      },
      key,
      ciphertext as BufferSource
    );
  } catch {
    throw new WebNanoError("INVALID_PASSWORD", "Incorrect password or tampered vault");
  }

  try {
    const parsed = JSON.parse(textDecoder.decode(plaintext)) as VaultSecret;
    if (!parsed || typeof parsed.seed !== "string") {
      throw new Error("Invalid secret payload");
    }
    return parsed;
  } catch {
    throw new WebNanoError("INVALID_VAULT", "Corrupted vault payload");
  }
}

export async function createNewWallet(
  password: string,
  iterations = DEFAULT_PBKDF2_ITERATIONS
): Promise<{
  vault: EncryptedVault;
  secret: VaultSecret;
  account: DerivedAccount;
}> {
  assertPassword(password);
  const generated = nanoWallet.generate();
  const acct = generated.accounts[0];
  const secret: VaultSecret = {
    mnemonic: generated.mnemonic,
    seed: generated.seed,
    seedType: "bip39",
    accountIndex: 0,
    createdAt: Date.now(),
  };
  const vault = await encryptVault(
    secret,
    password,
    acct.address,
    acct.publicKey,
    iterations
  );
  return {
    vault,
    secret,
    account: {
      address: acct.address,
      publicKey: acct.publicKey,
      privateKey: acct.privateKey,
    },
  };
}

export async function importWalletFromMnemonic(
  mnemonic: string,
  password: string,
  iterations = DEFAULT_PBKDF2_ITERATIONS
): Promise<{
  vault: EncryptedVault;
  secret: VaultSecret;
  account: DerivedAccount;
}> {
  assertPassword(password);
  const normalized = mnemonic.trim().toLowerCase().replace(/\s+/g, " ");
  if (!tools.validateMnemonic(normalized)) {
    throw new WebNanoError("INVALID_MNEMONIC", "Invalid BIP39 recovery phrase");
  }

  const imported = nanoWallet.fromMnemonic(normalized);
  const acct = imported.accounts[0];
  const secret: VaultSecret = {
    mnemonic: normalized,
    seed: imported.seed,
    seedType: "bip39",
    accountIndex: 0,
    createdAt: Date.now(),
  };
  const vault = await encryptVault(
    secret,
    password,
    acct.address,
    acct.publicKey,
    iterations
  );
  return {
    vault,
    secret,
    account: {
      address: acct.address,
      publicKey: acct.publicKey,
      privateKey: acct.privateKey,
    },
  };
}

export async function importWalletFromSeed(
  seedHex: string,
  password: string,
  iterations = DEFAULT_PBKDF2_ITERATIONS
): Promise<{
  vault: EncryptedVault;
  secret: VaultSecret;
  account: DerivedAccount;
}> {
  assertPassword(password);
  const trimmed = seedHex.trim().toUpperCase();

  let seedType: "bip39" | "legacy";
  let imported;
  if (/^[0-9A-F]{128}$/.test(trimmed)) {
    seedType = "bip39";
    imported = nanoWallet.fromSeed(trimmed);
  } else if (/^[0-9A-F]{64}$/.test(trimmed)) {
    seedType = "legacy";
    imported = nanoWallet.fromLegacySeed(trimmed);
  } else {
    throw new WebNanoError(
      "INVALID_SEED",
      "Seed must be a 64-char (legacy) or 128-char (BIP39) hex string"
    );
  }

  const acct = imported.accounts[0];
  const secret: VaultSecret = {
    seed: trimmed,
    seedType,
    accountIndex: 0,
    createdAt: Date.now(),
  };
  const vault = await encryptVault(
    secret,
    password,
    acct.address,
    acct.publicKey,
    iterations
  );
  return {
    vault,
    secret,
    account: {
      address: acct.address,
      publicKey: acct.publicKey,
      privateKey: acct.privateKey,
    },
  };
}

/** Re-encrypts the vault under a new password (and the current KDF strength). */
export async function changeVaultPassword(
  vault: EncryptedVault,
  currentPassword: string,
  newPassword: string,
  options: DecryptVaultOptions & { iterations?: number } = {}
): Promise<EncryptedVault> {
  const secret = await decryptVault(vault, currentPassword, options);
  const next = await encryptVault(
    secret,
    newPassword,
    vault.address,
    vault.publicKey,
    options.iterations
  );
  // Prove that the new vault opens before the caller replaces the old one.
  const check = await decryptVault(next, newPassword, options);
  if (check.seed !== secret.seed || check.mnemonic !== secret.mnemonic) {
    throw new WebNanoError("INVALID_VAULT", "Re-encrypted vault failed verification");
  }
  return next;
}
