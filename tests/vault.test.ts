import { describe, it, expect } from "vitest";
import {
  createNewWallet,
  decryptVault,
  deriveAccount,
  importWalletFromMnemonic,
  importWalletFromSeed,
} from "../src/core/vault";
import { isValidNanoAddress } from "../src/core/units";

const FAST_ITERS = 1_000;

describe("WebNano encrypted vault", () => {
  it("creates, encrypts, decrypts, and re-derives a BIP39 wallet", async () => {
    const { vault, secret, account } = await createNewWallet(
      "strong-password-123",
      FAST_ITERS
    );

    expect(isValidNanoAddress(account.address)).toBe(true);
    expect(vault.address).toBe(account.address);
    expect(vault.version).toBe(1);
    expect(vault.kdf).toBe("PBKDF2-SHA256");
    expect(secret.mnemonic?.split(" ").length).toBe(24);

    // Ciphertext must not contain plaintext mnemonic/seed
    const vaultJson = JSON.stringify(vault);
    expect(vaultJson).not.toContain(secret.seed);
    expect(vaultJson).not.toContain(secret.mnemonic!);

    const decrypted = await decryptVault(vault, "strong-password-123", {
      minIterations: FAST_ITERS,
    });
    expect(decrypted.seed).toBe(secret.seed);
    expect(decrypted.mnemonic).toBe(secret.mnemonic);

    const rederived = deriveAccount(decrypted.seed, decrypted.seedType, 0);
    expect(rederived.address).toBe(account.address);
    expect(rederived.privateKey).toBe(account.privateKey);
  });

  it("rejects wrong passwords, whitespace-only passwords, AAD metadata tampering, and bad KDF/IV", async () => {
    await expect(createNewWallet("short", FAST_ITERS)).rejects.toMatchObject({
      code: "WEAK_PASSWORD",
    });
    await expect(createNewWallet("          ", FAST_ITERS)).rejects.toMatchObject({
      code: "WEAK_PASSWORD",
    });

    const { vault } = await createNewWallet("strong-password-123", FAST_ITERS);

    await expect(
      decryptVault(vault, "wrong-password", { minIterations: FAST_ITERS })
    ).rejects.toMatchObject({ code: "INVALID_PASSWORD" });

    // Tampering plaintext vault.address fails AES-GCM AAD authentication!
    const tamperedAddress = {
      ...vault,
      address: "nano_1b5ggqf3bue5urkm3k6xh9a5iwz6jsqi5d8kd3br5h1gomrmbjofn4a7e11d",
    };
    await expect(
      decryptVault(tamperedAddress, "strong-password-123", {
        minIterations: FAST_ITERS,
      })
    ).rejects.toMatchObject({ code: "INVALID_PASSWORD" });

    // Rejects iteration count below default minimum (100,000) when no override is given
    await expect(
      decryptVault(vault, "strong-password-123")
    ).rejects.toMatchObject({ code: "INVALID_VAULT" });

    // Rejects invalid IV length
    await expect(
      decryptVault(
        { ...vault, ivB64: btoa("short") },
        "strong-password-123",
        { minIterations: FAST_ITERS }
      )
    ).rejects.toMatchObject({ code: "INVALID_VAULT" });
  });

  it("imports valid BIP39 mnemonics, 128-char BIP39 seeds, and 64-char legacy seeds", async () => {
    const created = await createNewWallet("pw-12345678", FAST_ITERS);

    const fromMnemonic = await importWalletFromMnemonic(
      created.secret.mnemonic!,
      "pw-12345678",
      FAST_ITERS
    );
    expect(fromMnemonic.account.address).toBe(created.account.address);

    const fromSeed = await importWalletFromSeed(
      created.secret.seed,
      "pw-12345678",
      FAST_ITERS
    );
    expect(fromSeed.account.address).toBe(created.account.address);

    const legacy = await importWalletFromSeed(
      "AB".repeat(32),
      "pw-12345678",
      FAST_ITERS
    );
    expect(isValidNanoAddress(legacy.account.address)).toBe(true);
    expect(legacy.secret.seedType).toBe("legacy");

    await expect(
      importWalletFromMnemonic("not a valid phrase", "pw-12345678", FAST_ITERS)
    ).rejects.toMatchObject({ code: "INVALID_MNEMONIC" });
    await expect(
      importWalletFromSeed("deadbeef", "pw-12345678", FAST_ITERS)
    ).rejects.toMatchObject({ code: "INVALID_SEED" });
  });
});
