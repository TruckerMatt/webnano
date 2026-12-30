// Pure TypeScript RFC 7693 BLAKE2b (unkeyed, 1..64 byte digest) + Nano Base32 & state block hash.
// Zero external dependencies; runs identically in Cloudflare Workers, Node.js, and browsers.

const MASK64 = 0xffffffffffffffffn;

const IV: readonly bigint[] = [
  0x6a09e667f3bcc908n,
  0xbb67ae8584caa73bn,
  0x3c6ef372fe94f82bn,
  0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n,
  0x9b05688c2b3e6c1fn,
  0x1f83d9abfb41bd6bn,
  0x5be0cd19137e2179n,
];

const SIGMA: readonly (readonly number[])[] = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
  [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
  [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
  [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
  [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
];

function rotr64(x: bigint, n: bigint): bigint {
  return ((x >> n) | (x << (64n - n))) & MASK64;
}

function readU64LE(buf: Uint8Array, offset: number): bigint {
  let v = 0n;
  for (let i = 0; i < 8; i++) {
    v |= BigInt(buf[offset + i]) << BigInt(i * 8);
  }
  return v;
}

function compress(
  h: bigint[],
  chunk: Uint8Array,
  tLow: bigint,
  tHigh: bigint,
  last: boolean
): void {
  const m = new Array<bigint>(16);
  for (let i = 0; i < 16; i++) {
    m[i] = readU64LE(chunk, i * 8);
  }

  const v = new Array<bigint>(16);
  for (let i = 0; i < 8; i++) {
    v[i] = h[i];
    v[i + 8] = IV[i];
  }
  v[12] = (v[12] ^ tLow) & MASK64;
  v[13] = (v[13] ^ tHigh) & MASK64;
  if (last) {
    v[14] = (v[14] ^ MASK64) & MASK64;
  }

  const G = (
    a: number,
    b: number,
    c: number,
    d: number,
    x: bigint,
    y: bigint
  ) => {
    v[a] = (v[a] + v[b] + x) & MASK64;
    v[d] = rotr64(v[d] ^ v[a], 32n);
    v[c] = (v[c] + v[d]) & MASK64;
    v[b] = rotr64(v[b] ^ v[c], 24n);
    v[a] = (v[a] + v[b] + y) & MASK64;
    v[d] = rotr64(v[d] ^ v[a], 16n);
    v[c] = (v[c] + v[d]) & MASK64;
    v[b] = rotr64(v[b] ^ v[c], 63n);
  };

  for (let r = 0; r < 12; r++) {
    const s = SIGMA[r];
    G(0, 4, 8, 12, m[s[0]], m[s[1]]);
    G(1, 5, 9, 13, m[s[2]], m[s[3]]);
    G(2, 6, 10, 14, m[s[4]], m[s[5]]);
    G(3, 7, 11, 15, m[s[6]], m[s[7]]);
    G(0, 5, 10, 15, m[s[8]], m[s[9]]);
    G(1, 6, 11, 12, m[s[10]], m[s[11]]);
    G(2, 7, 8, 13, m[s[12]], m[s[13]]);
    G(3, 4, 9, 14, m[s[14]], m[s[15]]);
  }

  for (let i = 0; i < 8; i++) {
    h[i] = (h[i] ^ v[i] ^ v[i + 8]) & MASK64;
  }
}

export function blake2b(input: Uint8Array, outlen = 32): Uint8Array {
  if (!Number.isInteger(outlen) || outlen < 1 || outlen > 64) {
    throw new Error(`Invalid BLAKE2b output length: ${outlen} (expected 1..64)`);
  }

  const h = IV.slice();
  h[0] = (h[0] ^ BigInt(0x01010000 ^ outlen)) & MASK64;

  const block = new Uint8Array(128);
  let pos = 0;
  let total = 0n;

  if (input.length > 0) {
    let offset = 0;
    while (input.length - offset > 128) {
      total += 128n;
      compress(
        h,
        input.subarray(offset, offset + 128),
        total & MASK64,
        total >> 64n,
        false
      );
      offset += 128;
    }
    const rem = input.length - offset;
    block.set(input.subarray(offset), 0);
    pos = rem;
  }

  total += BigInt(pos);
  compress(h, block, total & MASK64, total >> 64n, true);

  const out = new Uint8Array(outlen);
  for (let i = 0; i < outlen; i++) {
    const word = h[i >> 3];
    out[i] = Number((word >> BigInt((i & 7) * 8)) & 0xffn);
  }
  return out;
}

const NANO_BASE32_ALPHABET = "13456789abcdefghijkmnopqrstuwxyz";
const NANO_ADDRESS_REGEX = /^(?:nano|xrb)_([13][13-9a-km-uw-z]{51})([13-9a-km-uw-z]{8})$/;
const HEX64_RE = /^[0-9a-fA-F]{64}$/;
const UINT_RE = /^(?:0|[1-9]\d{0,38})$/;
const UINT128_MAX = (1n << 128n) - 1n;

const BASE32_LOOKUP = new Map<string, number>();
for (let i = 0; i < NANO_BASE32_ALPHABET.length; i++) {
  BASE32_LOOKUP.set(NANO_BASE32_ALPHABET[i], i);
}

function decodeNanoBase32(str: string): Uint8Array | null {
  const totalBits = str.length * 5;
  const outLen = Math.floor(totalBits / 8);
  const out = new Uint8Array(outLen);
  let value = 0;
  let bits = 0;
  let idx = 0;

  // For Nano pubkeys (52 chars = 260 bits -> 32 bytes = 256 bits), drop 4 leading padding bits.
  const dropBits = totalBits - outLen * 8;
  let dropped = false;

  for (let i = 0; i < str.length; i++) {
    const charVal = BASE32_LOOKUP.get(str[i]);
    if (charVal === undefined) return null;
    value = (value << 5) | charVal;
    bits += 5;

    if (!dropped && dropBits > 0 && bits >= dropBits) {
      bits -= dropBits;
      dropped = true;
    }

    while (bits >= 8) {
      bits -= 8;
      if (idx < outLen) {
        out[idx++] = (value >> bits) & 0xff;
      }
    }
  }

  return idx === outLen ? out : null;
}

function encodeNanoBase32(bytes: Uint8Array, padLeadingBits = 0): string {
  let value = 0;
  let bits = padLeadingBits;
  let out = "";

  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += NANO_BASE32_ALPHABET[(value >> bits) & 31];
    }
  }

  if (bits > 0) {
    out += NANO_BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }

  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    throw new Error("Invalid hex string");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array, upper = true): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return upper ? out.toUpperCase() : out;
}

export function nanoAddressToPublicKey(address: string): Uint8Array | null {
  const match = NANO_ADDRESS_REGEX.exec(address);
  if (!match) return null;

  const [, pubkeyPart, checksumPart] = match;
  const pubkey = decodeNanoBase32(pubkeyPart);
  const checksum = decodeNanoBase32(checksumPart);
  if (!pubkey || pubkey.length !== 32 || !checksum || checksum.length !== 5) {
    return null;
  }

  const computed = blake2b(pubkey, 5).reverse();
  for (let i = 0; i < 5; i++) {
    if (computed[i] !== checksum[i]) return null;
  }

  return pubkey;
}

export function publicKeyToNanoAddress(
  pubKeyHexOrBytes: string | Uint8Array
): string {
  const pubkey =
    typeof pubKeyHexOrBytes === "string"
      ? hexToBytes(pubKeyHexOrBytes)
      : pubKeyHexOrBytes;
  if (pubkey.length !== 32) {
    throw new Error("Nano public key must be exactly 32 bytes");
  }

  const pubkeyEncoded = encodeNanoBase32(pubkey, 4);
  const checksum = blake2b(pubkey, 5).reverse();
  const checksumEncoded = encodeNanoBase32(checksum, 0);
  return `nano_${pubkeyEncoded}${checksumEncoded}`;
}

export function computeStateBlockHash(block: {
  account: string;
  previous: string;
  representative: string;
  balance: string;
  link: string;
}): string | null {
  const accountKey = nanoAddressToPublicKey(block.account);
  const repKey = nanoAddressToPublicKey(block.representative);
  if (!accountKey || !repKey) return null;

  if (!HEX64_RE.test(block.previous)) return null;
  const previousBytes = hexToBytes(block.previous);

  if (typeof block.balance !== "string" || !UINT_RE.test(block.balance)) return null;
  const balanceBigInt = BigInt(block.balance);
  if (balanceBigInt < 0n || balanceBigInt > UINT128_MAX) return null;

  const balanceBytes = new Uint8Array(16);
  let tmp = balanceBigInt;
  for (let i = 15; i >= 0; i--) {
    balanceBytes[i] = Number(tmp & 0xffn);
    tmp >>= 8n;
  }

  let linkBytes: Uint8Array | null;
  if (HEX64_RE.test(block.link)) {
    linkBytes = hexToBytes(block.link);
  } else {
    linkBytes = nanoAddressToPublicKey(block.link);
  }
  if (!linkBytes || linkBytes.length !== 32) return null;

  // State block hash preimage: 31x0x00 + 0x06 (32B) || account (32B) || previous (32B)
  // || representative (32B) || balance (16B big-endian) || link (32B) = 176 bytes.
  const preimage = new Uint8Array(176);
  preimage[31] = 0x06;
  preimage.set(accountKey, 32);
  preimage.set(previousBytes, 64);
  preimage.set(repKey, 96);
  preimage.set(balanceBytes, 128);
  preimage.set(linkBytes, 144);

  return bytesToHex(blake2b(preimage, 32), true);
}
