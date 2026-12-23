// Facilitator verification rules 1–10 for `transparent` YEC (specs/scheme_exact_ycash.md,
// "Facilitator Verification Rules"), in the spec's order, read-only: nothing here broadcasts.
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { deepEqual } from "@x402/core/utils";
import { ASSET_YED, type YcashNetwork } from "../../constants.js";
import { yecToZat, type YcashRpc } from "../../node/index.js";
import type { SettlementStore } from "../../store/index.js";
import { txidKey } from "../../store/index.js";
import { bonsaiUsable } from "../../pq/scheme.js";
import { pqpkhKeyId } from "../../pq/script.js";
import { isFalconActiveAt, readFalconHeight, yedHolderProblem, type FalconHeightSource } from "../../channel/falcon.js";
import { addressToScript, encodeAddress, encodePQAddress, equalBytes, feeFloor, hasShielded, hexToBytes, needsHighFees, networkFeeCap, p2pkhHash, parseTx, readNetworkFees, txFee, txid as txidOf, type FeeKind, type Tx } from "../../tx/index.js";
import { checkTransferVerdict, decodedTransferOf, findPayload, isFindPayloadFailure, sameAssignments, validateTransferAssignments, type Assignment } from "../../yed/index.js";
import {
  ERR_AMOUNT_MISMATCH,
  ERR_ASSET_TRANSFER_METHOD,
  ERR_DUPLICATE_SETTLEMENT,
  ERR_EXPIRY,
  ERR_FEE_TOO_HIGH,
  ERR_FEE_TOO_LOW,
  ERR_INPUT_SPENT,
  ERR_NETWORK_MISMATCH,
  ERR_PAYMENT_FLOW,
  ERR_RECIPIENT_MISMATCH,
  ERR_REQUIREMENTS_MISMATCH,
  ERR_SCRIPT,
  ERR_SIGHASH,
  ERR_TRANSACTION,
  ERR_YED_HOLDER,
  ERR_YED_INPUT,
  ERR_YED_NODE_REQUIRED,
  ERR_YED_PAYLOAD,
  ERR_YED_UNCONFIRMED_INPUT,
  ERR_YED_VERDICT,
} from "../errors.js";
import {
  bonsaiProblem,
  assetTransferMethodOf,
  chainOfNetwork,
  checkTransparentMethod,
  checkTransparentRequirements,
  DUST_ZAT,
  expiryWindow,
  resolveConfirmationPolicy,
} from "../policy.js";
import { addressOfScript, addressOfScriptSig, checkSighashAll, checkSpentScript } from "../script.js";
import { SCHEME_EXACT, type ExactYcashTransparentPayload } from "../types.js";

/** The RPCs the facilitator reads (and, in settle, `sendrawtransaction`). Any `YcashRpc` fits. */
export type ExactFacilitatorRpc = Pick<
  YcashRpc,
  "getBlockchainInfo" | "getBlockCount" | "getTxOut" | "verifyScripts" | "sendRawTransaction" | "capabilities" | "yedValidateRawTransaction" | "yedDecodePayload"
>;

export interface VerifyLimits {
  /** Rule 3's size limit, bytes (default 100,000: MAX_STANDARD_TX_SIZE on both lines). */
  maxTransactionBytes: number;
  /** Bounds rule 6's gettxout calls (Implementation limits). */
  maxInputs: number;
  /** Rule 7's sanity cap, zatoshis (RECOMMENDED 100,000). */
  feeCapZat: bigint;
  /** The settled confirmation range; −1 needs the operator's opt-in (Confirmation policy). */
  minConfirmations: number;
  maxConfirmations: number;
  /** Policy assumed when the requirements carry none: the server normally sets it explicitly. */
  defaultConfirmations: number;
}

export type Failure = { ok: false; reason: string; message: string; payer?: string };

/** What the pure checks (rules 1, 3, 4, 5) resolved, before any chain lookup. */
export interface ResolvedPayment {
  network: YcashNetwork;
  hex: string;
  tx: Tx;
  txid: string;
  key: string;
  /** Index of the `payTo` output (rule 4). */
  payToVout: number;
  required: number;
  /** A YED payment: its TRANSFER as decoded locally (rule 4Y's pure half). */
  yed?: { opReturnIndex: number; assignments: Assignment[] };
}

export interface VerifiedPayment extends ResolvedPayment {
  payer: string;
  feeZat: bigint;
  /**
   * Settle submits with `allowhighfees`: a PQ or YED payment's fee is above -maxtxfee but within the
   * node's PQ/Yellowback cap (rule 7, rpcversion 8).
   */
  allowHighFees?: boolean;
}

const fail = (reason: string, message: string, payer?: string): Failure => ({ ok: false, reason, message, ...(payer !== undefined ? { payer } : {}) });
const HEX = /^(?:[0-9a-f]{2})+$/;

/**
 * Rule 1, the requirement forms, and the pure part of the transaction (rules 3, 4 and 5): checks
 * that need no chain lookup, so a malformed payment is refused before any RPC is made.
 *
 * @param payload - The client's payment payload.
 * @param req - The server's payment requirements.
 * @param limits - The facilitator's size, input and confirmation limits.
 * @returns The resolved payment (parsed tx, txid, payTo vout, required confirmations), or a failure.
 */
export function resolvePayment(payload: PaymentPayload, req: PaymentRequirements, limits: VerifyLimits): { ok: true; state: ResolvedPayment } | Failure {
  // Rule 1: envelope.
  if (payload.x402Version !== 2) return fail(ERR_REQUIREMENTS_MISMATCH, `x402Version ${payload.x402Version} is not 2`);
  const acc = payload.accepted;
  if (!acc || typeof acc !== "object") return fail(ERR_REQUIREMENTS_MISMATCH, "accepted is missing");
  if (req.scheme !== SCHEME_EXACT) return fail(ERR_REQUIREMENTS_MISMATCH, `scheme ${req.scheme} is not exact`);
  for (const f of ["scheme", "network", "asset", "amount", "payTo", "maxTimeoutSeconds"] as const) {
    if (acc[f] !== req[f]) return fail(ERR_REQUIREMENTS_MISMATCH, `accepted.${f} differs from the requirements`);
  }
  if (assetTransferMethodOf(acc.extra) !== assetTransferMethodOf(req.extra)) {
    return fail(ERR_REQUIREMENTS_MISMATCH, "accepted names another assetTransferMethod");
  }
  for (const [k, v] of Object.entries(req.extra ?? {})) {
    if (k !== "assetTransferMethod" && !deepEqual(acc.extra?.[k], v)) return fail(ERR_REQUIREMENTS_MISMATCH, `accepted.extra.${k} differs from the requirements`);
  }
  const method = checkTransparentMethod(req.extra);
  if (method) return fail(method.reason === "method" ? ERR_ASSET_TRANSFER_METHOD : method.reason === "flow" ? ERR_PAYMENT_FLOW : ERR_REQUIREMENTS_MISMATCH, method.message);
  const form = checkTransparentRequirements(req);
  if (form) return fail(ERR_REQUIREMENTS_MISMATCH, form);
  const network = req.network as YcashNetwork;
  const policy = resolveConfirmationPolicy(req.extra, limits.defaultConfirmations);
  if (!policy) return fail(ERR_REQUIREMENTS_MISMATCH, "confirmationPolicy must be {confirmations} with an integer in [-1, 20]");
  if (policy.confirmations < limits.minConfirmations || policy.confirmations > limits.maxConfirmations) {
    return fail(ERR_REQUIREMENTS_MISMATCH, `this facilitator settles confirmations ${limits.minConfirmations}..${limits.maxConfirmations}, not ${policy.confirmations}`);
  }

  // Rule 3: decoding.
  const hex = (payload.payload as Partial<ExactYcashTransparentPayload>).transaction;
  if (typeof hex !== "string" || !HEX.test(hex)) return fail(ERR_TRANSACTION, "payload.transaction must be lowercase hex");
  if (hex.length / 2 > limits.maxTransactionBytes) return fail(ERR_TRANSACTION, `transaction exceeds ${limits.maxTransactionBytes} bytes`);
  let tx: Tx;
  try {
    tx = parseTx(hex); // v4 Sapling group only, no trailing bytes
  } catch (e) {
    return fail(ERR_TRANSACTION, (e as Error).message);
  }
  if (hasShielded(tx) || tx.valueBalance !== 0n) return fail(ERR_TRANSACTION, "a transparent payment carries no Sapling or JoinSplit component");
  if (tx.lockTime !== 0) return fail(ERR_TRANSACTION, "nLockTime must be 0");
  if (tx.vin.length === 0 || tx.vout.length === 0) return fail(ERR_TRANSACTION, "transaction has no inputs or no outputs");
  if (tx.vin.length > limits.maxInputs) return fail(ERR_TRANSACTION, `more than ${limits.maxInputs} inputs`);

  // Rule 4 (YEC) or 4Y's pure half (YED): recipient and amount.
  const payToScript = addressToScript(req.payTo, network, { bonsai: req.asset !== ASSET_YED });
  const hits = tx.vout.flatMap((o, n) => (equalBytes(o.scriptPubKey, payToScript) ? [n] : []));
  if (hits.length !== 1) return fail(ERR_RECIPIENT_MISMATCH, `${hits.length} outputs pay payTo; exactly one must`);
  const payToVout = hits[0] as number;
  let yed: ResolvedPayment["yed"];
  if (req.asset === ASSET_YED) {
    const r = resolveYedTransfer(tx, payToVout, Number(req.amount));
    if (!r.ok) return r;
    yed = r.transfer;
  } else if (tx.vout[payToVout]?.value !== BigInt(req.amount)) {
    return fail(ERR_AMOUNT_MISMATCH, `the payTo output is not exactly ${req.amount} zatoshis`);
  }

  // Rule 5: signature hash types.
  for (const [i, input] of tx.vin.entries()) {
    const bad = checkSighashAll(input.scriptSig);
    if (bad) return fail(ERR_SIGHASH, `input ${i}: ${bad}`);
  }
  const id = txidOf(hexToBytes(hex));
  return { ok: true, state: { network, hex, tx, txid: id, key: txidKey(network, id), payToVout, required: policy.confirmations, ...(yed ? { yed } : {}) } };
}

/**
 * Rule 4Y without the node: the payTo output is above dust, the transaction's one OP_RETURN is a
 * TRANSFER whose assignments the overlay would register (vouts exist, distinct, not the OP_RETURN,
 * each in [100, 10,000,000]), and exactly one assignment names the payTo output, for `amount`.
 *
 * @param tx - The parsed payment transaction.
 * @param payToVout - Index of the output paying `payTo`.
 * @param amountCents - The required amount, in YED cents.
 * @returns The TRANSFER's OP_RETURN index and assignments, or a failure.
 */
function resolveYedTransfer(tx: Tx, payToVout: number, amountCents: number): { ok: true; transfer: NonNullable<ResolvedPayment["yed"]> } | Failure {
  if ((tx.vout[payToVout]?.value ?? 0n) < DUST_ZAT) return fail(ERR_RECIPIENT_MISMATCH, `the payTo output is below the ${DUST_ZAT}-zatoshi dust threshold`);
  const found = findPayload(tx.vout);
  if (!found) return fail(ERR_YED_PAYLOAD, "no OP_RETURN: the transaction carries no TRANSFER");
  if (isFindPayloadFailure(found)) return fail(ERR_YED_PAYLOAD, `no Yellowback payload (${found.error})`);
  if (found.payload.type !== "transfer") return fail(ERR_YED_PAYLOAD, `a ${found.payload.type} payload, not a transfer`);
  const assignments = [...found.payload.assignments];
  const check = validateTransferAssignments(assignments, tx.vout.length, found.index);
  if (!check.valid) return fail(ERR_YED_PAYLOAD, `assignment ${check.assignment ?? ""} ${check.error}`.replace("  ", " "));
  const toPayTo = assignments.filter((a) => a.vout === payToVout);
  if (toPayTo.length !== 1 || toPayTo[0]?.cents !== amountCents) return fail(ERR_AMOUNT_MISMATCH, `payTo is not assigned exactly ${amountCents} cents`);
  return { ok: true, transfer: { opReturnIndex: found.index, assignments } };
}

/**
 * Rule 2: the node's chain must be the one the requirements' network names.
 *
 * @param rpc - The facilitator's node RPC.
 * @param network - The CAIP-2 network from the requirements.
 * @returns The node's tip height on success (rule 8 reads the expiry window against it) and whether a Bonsai
 * payee can be paid in the next block, or a failure.
 */
export async function checkNetwork(rpc: ExactFacilitatorRpc, network: YcashNetwork): Promise<{ ok: true; tip: number; bonsai: boolean } | Failure> {
  const info = await rpc.getBlockchainInfo();
  if (info.chain !== chainOfNetwork(network)) return fail(ERR_NETWORK_MISMATCH, `the node runs ${info.chain}, the requirements name ${network}`);
  return { ok: true, tip: info.blocks, bonsai: bonsaiUsable(info) };
}

/**
 * Rules 1–10 in order. A tx this facilitator already claimed (its own broadcast) has spent its
 * inputs, so rules 6–9Y "no longer apply" (rule 6's note) and the answer is rule 10's
 * `duplicate_settlement` rather than a spent-input failure.
 *
 * @param rpc - The facilitator's node RPC (read-only calls only).
 * @param store - The settlement store holding claimed txids.
 * @param payload - The client's payment payload.
 * @param req - The server's payment requirements.
 * @param limits - The facilitator's size, input, fee and confirmation limits.
 * @returns The verified payment with its payer and fee in zatoshis, or the first failing rule.
 */
export async function verifyTransparent(
  rpc: ExactFacilitatorRpc,
  store: SettlementStore,
  payload: PaymentPayload,
  req: PaymentRequirements,
  limits: VerifyLimits,
): Promise<{ ok: true; state: VerifiedPayment } | Failure> {
  // A YED payment needs the overlay's RPCs (rules 4Y, 9Y): refuse it first on a stock node.
  const yellowback = (await rpc.capabilities()).yellowback;
  if (req.asset === ASSET_YED && !yellowback) return fail(ERR_YED_NODE_REQUIRED, "a YED payment needs a facilitator node run with -experimentalfeatures -yellowback");
  const resolved = resolvePayment(payload, req, limits);
  if (!resolved.ok) return resolved;
  const s = resolved.state;
  const net = await checkNetwork(rpc, s.network);
  if (!net.ok) return net;
  const early = bonsaiProblem(req, net.bonsai);
  if (early) return fail(ERR_REQUIREMENTS_MISMATCH, early);
  // Rule 4Y, the Falcon height (quantum spec TOK-PQ): from F every output the TRANSFER assigns YED to,
  // payTo included, is a Falcon TX_PQPKH (the node would refuse the transaction, not burn it); below F
  // a scheme-2 output does not relay.
  if (s.yed) {
    const falconActive = isFalconActiveAt(await readFalconHeight(rpc as ExactFacilitatorRpc & FalconHeightSource, s.network), net.tip + 1);
    for (const a of s.yed.assignments) {
      const problem = yedHolderProblem(s.tx.vout[a.vout]?.scriptPubKey ?? new Uint8Array(), falconActive);
      if (problem) return fail(ERR_YED_HOLDER, `${a.vout === s.payToVout ? "payTo" : `output ${a.vout}`}: ${problem}`);
    }
  }

  if (await store.isClaimed(s.key)) {
    return fail(ERR_DUPLICATE_SETTLEMENT, `${s.txid} is already claimed`, addressOfScriptSig(s.tx.vin[0]?.scriptSig ?? new Uint8Array(), s.network));
  }

  // Rule 6: every input confirmed and unspent, and not spent in the mempool (plan R-6, X-F10).
  const values: bigint[] = [];
  let payer = "";
  let pqInput = false;
  for (const [i, input] of s.tx.vin.entries()) {
    const { txid, vout } = input.prevout;
    const confirmed = await rpc.getTxOut(txid, vout, false);
    if (!confirmed) return fail(ERR_INPUT_SPENT, `input ${i} (${txid}:${vout}) is unknown, unconfirmed or spent`);
    if (!(await rpc.getTxOut(txid, vout, true))) return fail(ERR_INPUT_SPENT, `input ${i} (${txid}:${vout}) is spent by a mempool transaction`);
    const spk = hexToBytes(confirmed.scriptPubKey.hex);
    const refused = checkSpentScript(spk);
    if (refused) return fail(ERR_SIGHASH, `input ${i}: ${refused}`);
    values.push(yecToZat(confirmed.value));
    if (pqpkhKeyId(spk)) pqInput = true;
    if (i === 0) payer = payerOf(spk, s);
  }

  // Rule 4Y, the node's half: the overlay decodes the same TRANSFER (plan Y-9).
  if (s.yed) {
    const decoded = decodedTransferOf(await rpc.yedDecodePayload(s.hex));
    if (!decoded) return fail(ERR_YED_PAYLOAD, "yed_decodepayload finds no TRANSFER", payer);
    if (decoded.opReturnIndex !== s.yed.opReturnIndex || !sameAssignments(decoded.assignments, s.yed.assignments)) {
      return fail(ERR_YED_PAYLOAD, "yed_decodepayload disagrees with the transaction's TRANSFER", payer);
    }
  }

  // Rule 7: fee floor (SDK and facilitator policy, X-F3) and sanity cap. A YED or post-quantum
  // payment pays a dollar-per-KB rate (rpcversion 8, yed_getinfo.params.fees.network), far above a
  // plain cap: its cap is the node's PQ/Yellowback cap. The floor stays S-6, what both lines mine:
  // the rate is the payer's policy and moves with the price between build and verify.
  const fee = txFee(s.tx, values);
  const floor = feeFloor(s.tx);
  if (fee < floor) return fail(ERR_FEE_TOO_LOW, `fee ${fee} is below the floor ${floor}`, payer);
  const kind: FeeKind = s.yed ? "yellowback" : pqInput ? "pq" : "plain";
  const fees = kind === "plain" ? undefined : await readNetworkFees(rpc as { yedGetInfo?: YcashRpc["yedGetInfo"] });
  const cap = networkFeeCap(kind, limits.feeCapZat, fees);
  if (fee > cap) return fail(ERR_FEE_TOO_HIGH, `fee ${fee} is above the cap ${cap}`, payer);

  // Rule 8: expiry window, read against the tip rule 2 saw.
  const w = expiryWindow(net.tip, req.maxTimeoutSeconds);
  const e = s.tx.expiryHeight;
  if (e === 0 || e < w.min || e > w.max) return fail(ERR_EXPIRY, `nExpiryHeight ${e} is outside [${w.min}, ${w.max}]`, payer);

  // Rule 9: the node's script verifier, signing nothing (plan R-5).
  const scripts = await rpc.verifyScripts(s.hex);
  if (!scripts.complete || scripts.errors.length > 0) {
    return fail(ERR_SCRIPT, scripts.errors.map((x) => `${x.txid}:${x.vout} ${x.error}`).join("; ") || "incomplete", payer);
  }

  // Rule 9Y. YEC: on a Yellowback node, it must not spend a YED-bearing coin (plan Y-4). YED: the
  // overlay's verdict is ok and nothing burns, every token input confirmed (plan Y-5, Y-7).
  if (yellowback) {
    const v = await rpc.yedValidateRawTransaction(s.hex);
    if (s.yed) {
      const problem = checkTransferVerdict(v);
      if (problem) return fail(problem.problem === "unconfirmed_input" ? ERR_YED_UNCONFIRMED_INPUT : ERR_YED_VERDICT, problem.message, payer);
    } else if (v.yedIn !== 0) {
      return fail(ERR_YED_INPUT, `the transaction spends ${v.yedIn} YED cents, which a YEC payment would burn`, payer);
    }
  }

  // Rule 10: not claimed (re-read: the claim may have landed while the lookups ran).
  if (await store.isClaimed(s.key)) return fail(ERR_DUPLICATE_SETTLEMENT, `${s.txid} is already claimed`, payer);
  return { ok: true, state: { ...s, payer, feeZat: fee, ...(needsHighFees(fee, kind, fees) ? { allowHighFees: true } : {}) } };
}

/**
 * The response's `payer`: input 0's address, in the Yellowback form (`yb…`/`yt…`/`yr…`, 35 or 53
 * characters) for a YED payment from a P2PKH or TX_PQPKH coin.
 *
 * @param spk - The scriptPubKey of the coin input 0 spends.
 * @param s - The payment's network and, for YED, its decoded transfer.
 * @returns The payer address.
 */
export function payerOf(spk: Uint8Array, s: Pick<ResolvedPayment, "network" | "yed">): string {
  if (s.yed) {
    const pkh = p2pkhHash(spk);
    if (pkh) return encodeAddress(s.network, "yed", pkh);
    const pq = pqpkhKeyId(spk);
    if (pq) return encodePQAddress(s.network, "yedpq", pq);
  }
  return addressOfScript(spk, s.network);
}
