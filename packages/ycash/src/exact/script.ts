// scriptSig inspection for verification rule 5 and the response's `payer`.
import type { YcashNetwork } from "../constants.js";
import { keyIdOf } from "../pq/scheme.js";
import { isBonsaiSpend, isMultisigSpend, parsePQSpend, payeeOnlyKind, pqpkhKeyId } from "../pq/script.js";
import { encodeAddress, encodePQAddress, hash160, p2pkhHash, p2shHash, parseScript, SIGHASH, type ScriptChunk } from "../tx/index.js";

/** The hash type of a shared post-quantum signature (beta7), which x402 does not take. */
const SIGHASH_PQ_SHARED = 0x11;

const FROM_BONSAI = "a payment from a Bonsai address is not accepted";
const FROM_MULTISIG = "a payment from a shared (multisig) address is not accepted";

/**
 * Whether a push is a DER signature followed by a hash-type byte, by its shape alone: 0x30, a
 * length byte covering the rest but the hash type, then two INTEGERs (BIP66). Strictness is the
 * node's job (rule 9); this only finds which pushes are signatures.
 *
 * @param b - A scriptSig push.
 * @returns True when the push has the shape of a DER signature plus hash type.
 */
export function looksLikeSignature(b: Uint8Array): boolean {
  if (b.length < 9 || b.length > 73) return false;
  if (b[0] !== 0x30 || b[1] !== b.length - 3) return false;
  const rLen = b[3] as number;
  return b[2] === 0x02 && 5 + rLen < b.length - 1 && b[4 + rLen] === 0x02;
}

/**
 * Rule 5: every signature in the scriptSig carries SIGHASH_ALL, and there is at least one (an
 * unsigned input would let anyone rewrite the outputs). A post-quantum (TX_PQPKH) spend,
 * `<sig chunks> <s> <pk chunks> <p>`, carries one signature, its hash type the last byte of its last chunk.
 * Beta7's other input forms are refused by name: a shared signature (hash type 0x11 on the first input, an
 * empty scriptSig on the others), a Bonsai spend and a multisig spend.
 *
 * @param scriptSig - The input's raw scriptSig.
 * @returns A rejection reason, or null when the scriptSig passes.
 */
export function checkSighashAll(scriptSig: Uint8Array): string | null {
  if (scriptSig.length === 0) return "scriptSig carries no signature: every input needs its own (a shared post-quantum signature is not accepted)";
  let chunks: ScriptChunk[];
  try {
    chunks = parseScript(scriptSig);
  } catch {
    return "scriptSig does not parse";
  }
  const pq = parsePQSpend(chunks);
  if (pq) {
    const t = pq.sig[pq.sig.length - 1] as number;
    if (t === SIGHASH_PQ_SHARED) return "signature hash type 0x11 is not SIGHASH_ALL: a shared post-quantum signature is not accepted";
    return t === SIGHASH.ALL ? null : `signature hash type 0x${t.toString(16)} is not SIGHASH_ALL`;
  }
  if (isBonsaiSpend(chunks)) return FROM_BONSAI;
  if (isMultisigSpend(chunks)) return FROM_MULTISIG;
  const sigs = chunks.filter((c) => c.data !== undefined && looksLikeSignature(c.data)).map((c) => c.data as Uint8Array);
  if (sigs.length === 0) return "scriptSig carries no signature";
  const bad = sigs.find((s) => s[s.length - 1] !== SIGHASH.ALL);
  return bad ? `signature hash type 0x${(bad[bad.length - 1] as number).toString(16)} is not SIGHASH_ALL` : null;
}

/**
 * Rule 6: a payment spends no Bonsai or multisig output, whatever form its scriptSig has.
 *
 * @param spk - The scriptPubKey of the coin the input spends.
 * @returns A rejection reason, or null.
 */
export function checkSpentScript(spk: Uint8Array): string | null {
  const kind = payeeOnlyKind(spk);
  return kind === "bonsai" ? FROM_BONSAI : kind === "multisig" ? FROM_MULTISIG : null;
}

/**
 * Encodes the address a P2PKH, P2SH or TX_PQPKH scriptPubKey pays to (a TX_PQPKH in the plain-YEC
 * `sq…`/`tq…`/`rq…` form).
 *
 * @param spk - The scriptPubKey.
 * @param network - The network whose address prefix to use.
 * @returns The address, or "" for any other script type.
 */
export function addressOfScript(spk: Uint8Array, network: YcashNetwork): string {
  const pkh = p2pkhHash(spk);
  if (pkh) return encodeAddress(network, "p2pkh", pkh);
  const pq = pqpkhKeyId(spk);
  if (pq) return encodePQAddress(network, "pq", pq);
  const sh = p2shHash(spk);
  return sh ? encodeAddress(network, "p2sh", sh) : "";
}

/**
 * The address a verified scriptSig spends from, for a settle that resumes after the inputs are
 * spent (gettxout no longer shows them): `<sig> <pubkey>` is P2PKH, a chunked post-quantum spend is
 * the TX_PQPKH of SHA256(scheme ‖ pk), otherwise the last push is a P2SH redeem script.
 *
 * @param scriptSig - The input's raw scriptSig.
 * @param network - The network whose address prefix to use.
 * @returns The spending address, or "" when the scriptSig does not parse or has no final push.
 */
export function addressOfScriptSig(scriptSig: Uint8Array, network: YcashNetwork): string {
  let chunks: ScriptChunk[];
  try {
    chunks = parseScript(scriptSig);
  } catch {
    return "";
  }
  const pq = parsePQSpend(chunks);
  if (pq) return encodePQAddress(network, "pq", keyIdOf(pq.scheme, pq.pk));
  const last = chunks[chunks.length - 1]?.data;
  if (!last || last.length === 0) return "";
  const isPubkey = (last.length === 33 && (last[0] === 2 || last[0] === 3)) || (last.length === 65 && last[0] === 4);
  if (chunks.length === 2 && isPubkey && chunks[0]?.data && looksLikeSignature(chunks[0].data)) {
    return encodeAddress(network, "p2pkh", hash160(last));
  }
  return encodeAddress(network, "p2sh", hash160(last));
}
