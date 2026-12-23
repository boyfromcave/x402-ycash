// Copyright (c) 2026 The Ycash developers
// Distributed under the MIT software license.
//
// The post-quantum signature schemes of the vault upgrade's quantum line (quantum spec §0; the
// node's registry is ycash-dd src/crypto/pq/scheme.h). A key is named on chain by its key hash,
// SHA256(scheme ‖ pk), never by the key itself.
import { sha256 } from "@noble/hashes/sha2.js";

/** SLH-DSA-SHA2-128s (FIPS 205, pure, empty context), active with the vault upgrade. */
export const SCHEME_SLH_DSA_SHA2_128S = 0x01;
/** FN-DSA-512 in PQClean's padded format (`falcon-padded-512`), gated by the node's Falcon height. */
export const SCHEME_FN_DSA_512 = 0x02;

/**
 * Bonsai (beta7, quantum spec §2.1a): a plain-YEC output scheme on networks with a Bonsai height. Here it is
 * a payee only: it is not a {@link PQScheme}, so no channel, YED holder or signer can take it.
 */
export const SCHEME_BONSAI = 0x03;
/** A Bonsai public key and signature (without the hash-type byte): for sizes only, pubKeySize and sigSize stay 0. */
export const BONSAI_PUBKEY_SIZE = 40;
export const BONSAI_SIG_SIZE = 7812;

export type PQScheme = typeof SCHEME_SLH_DSA_SHA2_128S | typeof SCHEME_FN_DSA_512;

/** A scheme that may appear in a TX_PQPKH output (the node's pq::IsPlainScheme). */
export type PlainPQScheme = PQScheme | typeof SCHEME_BONSAI;

export const KEYHASH_SIZE = 32;
/** Every chunk but the last is exactly this long (== MAX_SCRIPT_ELEMENT_SIZE). */
export const MAX_CHUNK = 520;
/** Key generation takes a 48-byte seed for both schemes (SLH: SK.seed ‖ SK.prf ‖ PK.seed; Falcon: PQClean's DRBG seed, C-8). */
export const SEED_SIZE = 48;

const PUBKEY_SIZE: Readonly<Record<PQScheme, number>> = { [SCHEME_SLH_DSA_SHA2_128S]: 32, [SCHEME_FN_DSA_512]: 897 };
/** Signature sizes without the trailing hash-type byte. */
const SIG_SIZE: Readonly<Record<PQScheme, number>> = { [SCHEME_SLH_DSA_SHA2_128S]: 7856, [SCHEME_FN_DSA_512]: 666 };

/** A post-quantum key as the chain names it: the scheme and SHA256(scheme ‖ pk) (the node's CPQKeyID). */
export interface PQKeyId {
  scheme: PQScheme;
  hash: Uint8Array;
}

/** The key id of a TX_PQPKH payee, Bonsai included. */
export interface PlainPQKeyId {
  scheme: PlainPQScheme;
  hash: Uint8Array;
}

/**
 * Whether `s` is a scheme this SDK signs with and that may hold YED or open a channel (activation is the node's concern, not this registry's).
 *
 * @param s - A scheme byte.
 * @returns True for 0x01 and 0x02.
 */
export function isKnownScheme(s: number): s is PQScheme {
  return s === SCHEME_SLH_DSA_SHA2_128S || s === SCHEME_FN_DSA_512;
}

/**
 * Whether `s` may appear in a TX_PQPKH output (the node's pq::IsPlainScheme).
 *
 * @param s - A scheme byte.
 * @returns True for 0x01, 0x02 and 0x03.
 */
export function isPlainScheme(s: number): s is PlainPQScheme {
  return isKnownScheme(s) || s === SCHEME_BONSAI;
}

/** The part of `getblockchaininfo` that says whether a Bonsai address may be paid. */
export interface PQFeaturesInfo {
  /** Absent on a node before beta7 and on a network without PQREADY; `bonsai` absent where there is no Bonsai height. */
  pqfeatures?: { bonsai?: { height: number; useheight: number; nextblock: boolean } };
}

/**
 * Whether the node says a Bonsai address may be paid in the next block. Absent means no.
 *
 * @param info - The `getblockchaininfo` result.
 * @returns `pqfeatures.bonsai.nextblock`, false when absent.
 */
export function bonsaiUsable(info: PQFeaturesInfo): boolean {
  return info.pqfeatures?.bonsai?.nextblock === true;
}

/**
 * The public-key size of a scheme.
 *
 * @param s - A scheme byte.
 * @returns 32 or 897; 0 for an unknown scheme.
 */
export function pubKeySize(s: number): number {
  return isKnownScheme(s) ? PUBKEY_SIZE[s] : 0;
}

/**
 * The signature size of a scheme, without the hash-type byte.
 *
 * @param s - A scheme byte.
 * @returns 7856 or 666; 0 for an unknown scheme.
 */
export function sigSize(s: number): number {
  return isKnownScheme(s) ? SIG_SIZE[s] : 0;
}

/**
 * The scheme whose public key has this length. Never Bonsai: a Bonsai spend is not a payment this SDK takes.
 *
 * @param len - A public-key length.
 * @returns The scheme, or undefined.
 */
export function schemeOfPubKeyLength(len: number): PQScheme | undefined {
  if (len === PUBKEY_SIZE[SCHEME_SLH_DSA_SHA2_128S]) return SCHEME_SLH_DSA_SHA2_128S;
  if (len === PUBKEY_SIZE[SCHEME_FN_DSA_512]) return SCHEME_FN_DSA_512;
  return undefined;
}

/**
 * The key hash: SHA256(scheme ‖ pk) (the node's pq::KeyHash).
 *
 * @param scheme - The scheme.
 * @param pk - The public key.
 * @returns The 32-byte key hash.
 * @throws Error when the key has the wrong length for the scheme.
 */
export function keyHash(scheme: PQScheme, pk: Uint8Array): Uint8Array {
  if (pk.length !== pubKeySize(scheme)) throw new Error(`a scheme ${scheme} public key is ${pubKeySize(scheme)} bytes, not ${pk.length}`);
  const b = new Uint8Array(1 + pk.length);
  b[0] = scheme;
  b.set(pk, 1);
  return sha256(b);
}

/**
 * The key id of a public key.
 *
 * @param scheme - The scheme.
 * @param pk - The public key.
 * @returns Its PQKeyId.
 */
export function keyIdOf(scheme: PQScheme, pk: Uint8Array): PQKeyId {
  return { scheme, hash: keyHash(scheme, pk) };
}
