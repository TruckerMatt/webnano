import { describe, expect, it } from "vitest";
import { changeVaultPassword, decryptVault, deriveAccount } from "../src/core/vault";
import vaults from "./fixtures/vaults-v0.1.1.json";

describe("vaults written by v0.1.1", () => {
  it.each(["bip39", "legacy"] as const)("unlocks and re-encrypts the %s vault", async (kind) => {
    const vault = vaults[kind] as Parameters<typeof decryptVault>[0];
    const secret = await decryptVault(vault, vaults.password);
    const { address } = deriveAccount(secret.seed, secret.seedType, secret.accountIndex);
    expect(address).toBe(vault.address);
    const next = await changeVaultPassword(vault, vaults.password, "a new password");
    expect(await decryptVault(next, "a new password")).toEqual(secret);
    await expect(decryptVault(next, vaults.password)).rejects.toMatchObject({
      code: "INVALID_PASSWORD",
    });
  });
});
