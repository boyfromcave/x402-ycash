// `exact` YEC to a Bonsai (scheme 0x03, rqb…) payTo on a live devnet, end to end: the merchant's
// address comes from the stock node's wallet (getnewaddress pqbonsai), a local P2PKH payer pays it
// through x402Client, both facilitators (node 0 Yellowback, node 1 stock) verify and settle it, and
// the merchant's wallet holds the coin.
// Bonsai needs a Bonsai height on every node:
//   X402_NODE_ARGS="-nuparams=50515231:103 -pqfalconheight=103 -pqbonsaiheight=103" scripts/devnet.sh up 6 <seed>
// On a devnet without one (the default) the suite checks the refusals instead: the node makes no
// Bonsai address and the client refuses a Bonsai payTo before it builds a payment.
import { x402Client } from "@x402/core/client";
import { x402Facilitator } from "@x402/core/facilitator";
import { x402ResourceServer } from "@x402/core/server";
import type { PaymentPayload, PaymentRequirements, SupportedResponse } from "@x402/core/types";
import { beforeAll, expect, it } from "vitest";
import { exact } from "../../src/index.js";
import type { YcashRpc } from "../../src/node/index.js";
import { bonsaiUsable, type PQFeaturesInfo } from "../../src/pq/scheme.js";
import { InMemorySettlementStore } from "../../src/store/index.js";
import { addressToScript, bytesToHex, encodeAddress, encodeWif, hash160, parseTx, pubkeyFromPriv, randomPrivKey, txid as txidOf } from "../../src/tx/index.js";
import { describeDevnet, devnet, record, waitFor, type Devnet } from "./harness.js";

const NETWORK = "ycash:regtest" as const;
const AMOUNT = 250_000n; // 0.0025 YEC
/** vectors/pq/pq_bonsai_vectors.json, key hd-0: a well-formed regtest Bonsai address. */
const VECTOR_RQB = "rqb2f56XY1WHfWLDaGk7ros6HMDgMWUmpZMziUinmpqkctgh5Sz2X";

interface Stack {
  name: string;
  server: x402ResourceServer;
}

let d: Devnet;

async function makeStack(name: string, node: YcashRpc): Promise<Stack> {
  const scheme = new exact.ExactYcashFacilitatorScheme(node, { settlementStore: new InMemorySettlementStore(), confirmationTimeoutMs: 20_000, confirmationPollMs: 250 });
  const facilitator = new x402Facilitator().register(NETWORK, scheme);
  const client = {
    verify: (p: PaymentPayload, r: PaymentRequirements) => facilitator.verify(p, r),
    settle: (p: PaymentPayload, r: PaymentRequirements) => facilitator.settle(p, r),
    getSupported: async () => facilitator.getSupported() as SupportedResponse,
  };
  const server = new x402ResourceServer(client).register(NETWORK, new exact.ExactYcashServerScheme({ priceSource: new exact.YedGetPriceSource(d.wallet) }));
  await server.initialize();
  return { name, server };
}

async function requirementsFor(s: Stack, payTo: string, confirmations: number): Promise<PaymentRequirements> {
  const [req] = await s.server.buildPaymentRequirements({
    scheme: "exact", network: NETWORK, payTo, price: { amount: AMOUNT.toString(), asset: "YEC" }, maxTimeoutSeconds: 300,
    extra: { confirmationPolicy: { confirmations } },
  });
  return req as PaymentRequirements;
}

describeDevnet("exact YEC to a Bonsai (rqb…) payTo on a live devnet", () => {
  const stacks: Stack[] = [];
  let bonsai = false;
  let priv: Uint8Array;
  let payerAddress: string;
  let client: x402Client;

  beforeAll(async () => {
    d = await devnet();
    bonsai = bonsaiUsable(await d.wallet.call<PQFeaturesInfo>("getblockchaininfo"));
    stacks.push(await makeStack("yellowback", d.wallet), await makeStack("stock", d.stock));
    priv = randomPrivKey();
    payerAddress = encodeAddress(NETWORK, "p2pkh", hash160(pubkeyFromPriv(priv)));
    const signer = new exact.LocalKeySigner(encodeWif(priv, NETWORK), new exact.RpcUtxoSource(d.wallet, { importAddress: true }));
    client = new x402Client().register(NETWORK, new exact.ExactYcashScheme(signer));
    client.setSpendControls({ allowedAssets: [exact.yecSpendControl(NETWORK, 10_000_000n)] });
    await d.wallet.call("importaddress", [payerAddress, "", false]);
    for (let i = 0; i < 6; i++) await d.fund(payerAddress, 10_000_000n);
    await d.mine(1);
  });

  it("without a Bonsai height: the node makes no Bonsai address and the client refuses one as payTo", async (ctx) => {
    if (bonsai) return ctx.skip("Bonsai is usable at the next block on this devnet: the payment cases run instead");
    await expect(d.stock.call("getnewaddress", ["pqbonsai"])).rejects.toThrow();
    const s = stacks[0] as Stack;
    const req = await requirementsFor(s, VECTOR_RQB, 0);
    const pl = await client.createPaymentPayload(await s.server.createPaymentRequiredResponse([req], { url: "https://merchant.test/resource" })).catch((e: Error) => e);
    expect(pl).toBeInstanceOf(Error);
    expect((pl as Error).message).toMatch(/does not say that a Bonsai address can be paid/);
  });

  for (const which of ["yellowback", "stock"] as const) {
    it(`[${which}] pays a wallet's rqb… address: verify, settle from the mempool and at 1 confirmation, the merchant holds the coin`, async (ctx) => {
      if (!bonsai) return ctx.skip("no Bonsai height on this devnet: start it with the X402_NODE_ARGS of the file header");
      const s = stacks.find((x) => x.name === which) as Stack;
      const merchant = await d.stock.call<string>("getnewaddress", ["pqbonsai"]);
      expect(merchant).toMatch(/^rqb[1-9A-HJ-NP-Za-km-z]{50}$/);
      const info = await d.stock.call<{ isvalid: boolean; ismine: boolean; pqscheme: number; scriptPubKey: string }>("validateaddress", [merchant]);
      expect(info).toMatchObject({ isvalid: true, ismine: true, pqscheme: 3 });
      const script = addressToScript(merchant, NETWORK, { bonsai: true });
      // `20 <keyHash> 53 c2`: the node's script and the SDK's agree
      expect(bytesToHex(script)).toBe(info.scriptPubKey);

      const txids: string[] = [];
      for (const c of [-1, 1]) {
        const req = await requirementsFor(s, merchant, c);
        expect(req.payTo).toBe(merchant);
        const pl = await client.createPaymentPayload(await s.server.createPaymentRequiredResponse([req], { url: "https://merchant.test/resource" }));
        const hex = (pl.payload as { transaction: string }).transaction;
        const id = txidOf(hex);
        const paying = parseTx(hex).vout.filter((o) => bytesToHex(o.scriptPubKey) === info.scriptPubKey);
        expect(paying.map((o) => o.value)).toEqual([AMOUNT]);

        const matched = s.server.findMatchingRequirements([req], pl) as PaymentRequirements;
        const v = await s.server.verifyPayment(pl, matched);
        expect(v).toMatchObject({ isValid: true, payer: payerAddress });
        const settling = s.server.settlePayment(pl, matched);
        await waitFor(async () => (await d.stock.getRawMempool()).includes(id), { what: `${id} in node 1's mempool` });
        if (c >= 0) await d.mine(1, d.stock);
        const settled = await settling;
        expect(settled).toMatchObject({ success: true, transaction: id, network: NETWORK, payer: payerAddress });
        expect(settled.extra).toEqual(c < 0 ? { status: "mempool", confirmations: -1 } : { status: "confirmed", confirmations: 1 });
        txids.push(id);
      }
      await d.mine(1, d.stock);

      // The merchant's wallet sees both coins at its rqb… address, and the chain names that address.
      const unspent = await d.stock.call<{ txid: string; address: string; amountZat?: number; amount: number }[]>("listunspent", [1, 9_999_999, [merchant]]);
      expect(unspent.map((u) => u.txid).sort()).toEqual([...txids].sort());
      for (const u of unspent) expect(BigInt(u.amountZat ?? Math.round(u.amount * 1e8))).toBe(AMOUNT);
      for (const id of txids) {
        const { n } = await d.findVout(id, merchant);
        const out = await d.stock.getTxOut(id, n, false);
        expect(out?.scriptPubKey.hex).toBe(info.scriptPubKey);
      }
      record(d.line, `bonsai payTo settled, facilitator ${which}`, { merchant, txids });

      // A payment built for a second rqb… address is refused against the first.
      const other = await d.stock.call<string>("getnewaddress", ["pqbonsai"]);
      const req = await requirementsFor(s, merchant, -1);
      const built = await requirementsFor(s, other, -1);
      const r = await client.createPaymentPayload(await s.server.createPaymentRequiredResponse([built], { url: "https://merchant.test/resource" }));
      const v = await s.server.verifyPayment({ ...r, accepted: req }, req);
      expect(v).toMatchObject({ isValid: false, invalidReason: exact.ERR_RECIPIENT_MISMATCH });
    });
  }
});
