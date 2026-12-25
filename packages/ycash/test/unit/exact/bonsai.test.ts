// Copyright (c) 2026 The Ycash developers
// Distributed under the MIT software license.
//
// Beta7: a Bonsai address (scheme 3) as the payTo of an `exact` YEC payment, and everything that stays refused:
// YED to it, a payment from a Bonsai, shared-signature or multisig input, a multisig payTo.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { exact, pq } from "../../../src/index.js";
import { returnScriptOf } from "../../../src/batch/returnAddress.js";
import { YCASH_MAINNET, YCASH_REGTEST, YCASH_TESTNET, type YcashNetwork } from "../../../src/constants.js";
import { InMemorySettlementStore } from "../../../src/store/index.js";
import { addressToScript, buildScript, bytesToHex, decodeAddress, hexToBytes, newTx, parseScript, parseTx, SEQUENCE_FINAL, serializeTxHex } from "../../../src/tx/index.js";
import { FakeNode, FakeUtxoSource, paymentPayload, requirements, testKey } from "./fakeNode.js";

const file = (name: string): Buffer => readFileSync(fileURLToPath(new URL(`../../../../../vectors/pq/${name}`, import.meta.url)));
type Chain = "main" | "test" | "regtest";
interface BonsaiVectors {
  format: string;
  keys: { pk: string; keyhash: string; script: string; addresses: Record<Chain, string> }[];
  spends: { name: string; scriptSig: string; result: string }[];
  invalid_addresses: { network: Chain; reason: string; address: string }[];
}
interface MultisigVectors {
  format: string;
  policies: { addresses: Record<Chain, string> }[];
  sigops: { name: string; scriptSig: string; scriptPubKey: string }[];
}
const bonsaiFile = file("pq_bonsai_vectors.json");
const multisigFile = file("pq_multisig_static.json");
const bonsai = JSON.parse(bonsaiFile.toString("utf8")) as BonsaiVectors;
const multisig = JSON.parse(multisigFile.toString("utf8")) as MultisigVectors;
const NET: Record<Chain, YcashNetwork> = { main: YCASH_MAINNET, test: YCASH_TESTNET, regtest: YCASH_REGTEST };
const TAKE = { bonsai: true };
const key = bonsai.keys[0]!;
const payTo = key.addresses.regtest;
const shared = multisig.policies[0]!.addresses.regtest;
const feature = (nextblock: boolean) => ({ bonsai: { height: 100, useheight: 200, nextblock } });

describe("the beta7 vector files", () => {
  it("are the masters, byte for byte (vectors/README.md)", () => {
    expect(createHash("sha256").update(bonsaiFile).digest("hex")).toBe("3559a45209da5d471b9454fb88238586d35e7a2e8bfe4319ac4b301377b71a75");
    expect(createHash("sha256").update(multisigFile).digest("hex")).toBe("d027bf3c0f30b51b6911ba32a015c3419e153c2e0157e626e580c9cb59b211d7");
    expect([bonsai.format, multisig.format]).toEqual(["ycash-pq-bonsai-vectors-1", "ycash-pq-multisig-static-1"]);
  });

  it("every Bonsai address decodes to its script where a caller takes one, never on mainnet, never by default", () => {
    for (const k of bonsai.keys) {
      for (const chain of ["test", "regtest"] as const) {
        expect(decodeAddress(k.addresses[chain], NET[chain], TAKE)).toEqual({ network: NET[chain], kind: "pq", hash: hexToBytes(k.keyhash), scheme: 3 });
        expect(bytesToHex(addressToScript(k.addresses[chain], NET[chain], TAKE))).toBe(k.script);
        expect(() => decodeAddress(k.addresses[chain], NET[chain])).toThrow(/only as the payTo of an exact YEC payment/);
        expect(() => addressToScript(k.addresses[chain])).toThrow(/only as the payTo/);
      }
      expect(() => decodeAddress(k.addresses.main, YCASH_MAINNET, TAKE)).toThrow(/mainnet has no Bonsai/);
      expect(pq.pqpkhKeyId(hexToBytes(k.script))).toBeNull(); // never a YED holder or a channel key
    }
  });

  it("every refused address is refused; the rows without a Bonsai height are the node's to refuse", () => {
    for (const c of bonsai.invalid_addresses) {
      if (c.reason === "no-bonsai-height" && c.network !== "main") continue;
      expect(() => decodeAddress(c.address, NET[c.network], TAKE), `${c.address} (${c.reason})`).toThrow();
    }
  });

  it("a multisig address is refused by name on every network", () => {
    for (const p of multisig.policies) for (const a of Object.values(p.addresses)) expect(() => decodeAddress(a, undefined, TAKE)).toThrow(/shared \(multisig\) address/);
  });

  it("the node's later Bonsai spends are in the file", () => {
    expect(bonsai.spends.map((s) => s.name)).toEqual(expect.arrayContaining(["root-first-byte", "root-last-byte", "second-counter-layer-1", "second-counter-layer-2", "digit-sum-233-layer-2"]));
  });
});

describe("a Bonsai payTo", () => {
  const payer = testKey(1);
  let node: FakeNode;
  let facilitator: exact.ExactYcashFacilitatorScheme;
  const client = () => new exact.ExactYcashScheme(new exact.LocalKeySigner(payer.wif, new FakeUtxoSource(node)));
  const req = requirements(payTo, "250000", { confirmationPolicy: { confirmations: 1 } });
  const pay = async () => ((await client().createPaymentPayload(2, req)).payload as { transaction: string }).transaction;
  beforeEach(() => {
    node = new FakeNode();
    node.addCoin(1_000_000n, payer.script);
    facilitator = new exact.ExactYcashFacilitatorScheme(node, { settlementStore: new InMemorySettlementStore(), confirmationTimeoutMs: 0 });
  });

  it("the client pays it and the checker accepts the payment once the node allows it", async () => {
    node.pqfeatures = feature(true);
    const hex = await pay();
    expect(payTo.startsWith("rqb")).toBe(true);
    expect(bytesToHex(parseTx(hex).vout[0]!.scriptPubKey)).toBe(key.script);
    expect(await facilitator.verify(paymentPayload(req, hex), req)).toEqual({ isValid: true, payer: payer.address });
  });

  it("before that, on a node without the feature and on an older node, both sides refuse it", async () => {
    node.pqfeatures = feature(true);
    const hex = await pay();
    for (const features of [undefined, {}, feature(false)]) {
      node.pqfeatures = features;
      await expect(pay()).rejects.toThrow(/does not say that a Bonsai address can be paid/);
      const v = await facilitator.verify(paymentPayload(req, hex), req);
      expect(v).toMatchObject({ isValid: false, invalidReason: exact.ERR_REQUIREMENTS_MISMATCH });
      expect(v.invalidMessage).toMatch(/pqfeatures.bonsai.nextblock/);
    }
  });

  it("chainStateOf takes the node's word for the next block, and no answer means no", () => {
    const info = { chain: "regtest", blocks: 300, consensus: { nextblock: "19bd2d2f" } };
    const state = { chain: "regtest", height: 300, branchId: 0x19bd2d2f };
    expect(exact.chainStateOf({ ...info, pqfeatures: feature(true) })).toEqual({ ...state, bonsaiUsable: true });
    for (const no of [{ pqfeatures: feature(false) }, { pqfeatures: {} }, {}]) expect(exact.chainStateOf({ ...info, ...no })).toEqual(state);
  });

  it("an ordinary payment asks nothing of a node without pqfeatures", async () => {
    const plain = requirements(testKey(2).address, "250000", { confirmationPolicy: { confirmations: 1 } });
    const hex = ((await client().createPaymentPayload(2, plain)).payload as { transaction: string }).transaction;
    expect(await facilitator.verify(paymentPayload(plain, hex), plain)).toMatchObject({ isValid: true });
  });

  it("its dust threshold is the size of a Bonsai spend", () => {
    expect(pq.pqSpendSize(3)).toBe(7902);
    expect(pq.pqDustThreshold(3)).toBe(2394n);
    expect(exact.checkTransparentYecRequirements(requirements(payTo, "2393"))).toMatch(/dust threshold of 2394/);
    expect(exact.checkTransparentYecRequirements(requirements(payTo, "2394"))).toBeNull();
  });
});

describe("what stays refused", () => {
  const yed = (to: string) => ({ ...requirements(to, "2500"), asset: "YED" });

  it("YED to a Bonsai address, and any payment to a multisig address", () => {
    expect(exact.checkTransparentRequirements(yed(payTo))).toMatch(/Bonsai address .* only as the payTo of an exact YEC payment/);
    expect(exact.checkTransparentRequirements(yed(shared))).toMatch(/shared \(multisig\) address/);
    expect(exact.checkTransparentRequirements(requirements(shared, "250000"))).toMatch(/shared \(multisig\) address/);
  });

  it("the checker refuses YED to a Bonsai address and any payment to a multisig address", async () => {
    const node = new FakeNode();
    node.yellowback = true;
    node.pqfeatures = feature(true);
    const facilitator = new exact.ExactYcashFacilitatorScheme(node, { settlementStore: new InMemorySettlementStore(), confirmationTimeoutMs: 0 });
    const dummy = "00";
    const yedBonsai = await facilitator.verify(paymentPayload(yed(payTo), dummy), yed(payTo));
    expect(yedBonsai).toMatchObject({ isValid: false, invalidReason: exact.ERR_REQUIREMENTS_MISMATCH });
    expect(yedBonsai.invalidMessage).toMatch(/Bonsai address .* only as the payTo of an exact YEC payment/);
    for (const req of [requirements(shared, "250000"), yed(shared)]) {
      const v = await facilitator.verify(paymentPayload(req, dummy), req);
      expect(v).toMatchObject({ isValid: false, invalidReason: exact.ERR_REQUIREMENTS_MISMATCH });
      expect(v.invalidMessage).toMatch(/shared \(multisig\) address/);
    }
  });

  it("a channel's return address, YEC and YED", () => {
    for (const asset of ["YEC", "YED"]) for (const a of [payTo, shared]) expect(() => returnScriptOf(a, YCASH_REGTEST, asset, testKey(2).script)).toThrow(/Bonsai|multisig/);
  });

  it("a payment from a Bonsai, a multisig or a shared-signature input", () => {
    const spend = hexToBytes(bonsai.spends.find((s) => s.name === "all-regular")!.scriptSig);
    expect(exact.checkSighashAll(spend)).toMatch(/from a Bonsai address/);
    for (const s of bonsai.spends) {
      if (s.scriptSig.length === 0) continue;
      const raw = hexToBytes(s.scriptSig);
      if (pq.isBonsaiSpend(parseScript(raw))) expect(exact.checkSighashAll(raw), s.name).toMatch(/from a Bonsai address/);
    }
    expect(exact.checkSighashAll(hexToBytes(multisig.sigops[0]!.scriptSig))).toMatch(/from a shared \(multisig\) address/);
    // a shared group: hash type 0x11 on the first input, nothing on the others
    const leader = buildScript(pq.pqSpendItems(new Uint8Array(897), Uint8Array.from([...new Uint8Array(666), 0x11])));
    expect(exact.checkSighashAll(leader)).toMatch(/0x11 .* shared post-quantum signature is not accepted/);
    expect(exact.checkSighashAll(new Uint8Array())).toMatch(/no signature.*shared post-quantum signature is not accepted/);
  });

  it("the facilitator names the input", async () => {
    const node = new FakeNode();
    const facilitator = new exact.ExactYcashFacilitatorScheme(node, { settlementStore: new InMemorySettlementStore(), confirmationTimeoutMs: 0 });
    const merchant = testKey(2);
    const coin = node.addCoin(1_000_000n, hexToBytes(key.script));
    const tx = newTx({ vin: [{ prevout: coin, scriptSig: hexToBytes(bonsai.spends[0]!.scriptSig), sequence: SEQUENCE_FINAL }], vout: [{ value: 250_000n, scriptPubKey: merchant.script }], expiryHeight: node.tip + 5 });
    const req = requirements(merchant.address, "250000", { confirmationPolicy: { confirmations: 1 } });
    expect(await facilitator.verify(paymentPayload(req, serializeTxHex(tx)), req)).toMatchObject({ isValid: false, invalidReason: exact.ERR_SIGHASH, invalidMessage: "input 0: a payment from a Bonsai address is not accepted" });
  });

  it("the spent output decides, whatever the form of the scriptSig", async () => {
    const merchant = testKey(2);
    const req = requirements(merchant.address, "250000", { confirmationPolicy: { confirmations: 1 } });
    // a push shaped like a DER signature with SIGHASH_ALL, before the spend's own items
    const der = Uint8Array.from([0x30, 6, 2, 1, 1, 2, 1, 1, 1]);
    for (const [script, spend, message] of [
      [key.script, bonsai.spends[0]!.scriptSig, "input 0: a payment from a Bonsai address is not accepted"],
      [multisig.sigops[0]!.scriptPubKey, multisig.sigops[0]!.scriptSig, "input 0: a payment from a shared (multisig) address is not accepted"],
    ] as const) {
      const scriptSig = Uint8Array.from([der.length, ...der, ...hexToBytes(spend)]);
      expect(exact.checkSighashAll(scriptSig)).toBeNull();
      const node = new FakeNode();
      const facilitator = new exact.ExactYcashFacilitatorScheme(node, { settlementStore: new InMemorySettlementStore(), confirmationTimeoutMs: 0 });
      const tx = newTx({ vin: [{ prevout: node.addCoin(1_000_000n, hexToBytes(script)), scriptSig, sequence: SEQUENCE_FINAL }], vout: [{ value: 250_000n, scriptPubKey: merchant.script }], expiryHeight: node.tip + 5 });
      expect(await facilitator.verify(paymentPayload(req, serializeTxHex(tx)), req)).toMatchObject({ isValid: false, invalidReason: exact.ERR_SIGHASH, invalidMessage: message });
      expect(node.calls).not.toContain("signrawtransaction");
    }
  });

  it("every other output form stays spendable", () => {
    const hash = "11".repeat(32);
    for (const spk of [bytesToHex(testKey(1).script), `a914${"11".repeat(20)}87`, `20${hash}51c2`, `20${hash}52c2`, ""]) expect(exact.checkSpentScript(hexToBytes(spk))).toBeNull();
  });
});
