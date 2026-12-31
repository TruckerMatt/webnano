/**
 * Epoch upgrade blocks of the main network: their link, and the public key that signs them instead
 * of the account (v1: the genesis account, v2: nano_3qb6o6i1tkzr6jwr5s7eehfxwg9x6eemitdinbpi7u8bjjwsgqfj4wzser3x).
 */
export const EPOCH_SIGNERS: ReadonlyMap<string, string> = new Map([
  [epochLink("epoch v1 block"), "E89208DD038FBB269987689621D52292AE9C35941A7484756ECCED92A65093BA"],
  [epochLink("epoch v2 block"), "DD24A9200D4BF8247981E4AC63DBDE38FD2319386970A26D02ECC98C79975DB1"],
]);

function epochLink(text: string): string {
  return Array.from(text, (c) => c.charCodeAt(0).toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase()
    .padEnd(64, "0");
}
