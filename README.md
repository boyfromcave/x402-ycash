# x402-ycash

x402 (HTTP-402, protocol v2, [x402.org](https://x402.org)) agent payments on the Ycash network, in
**YEC** and in **Ycash Yellowback (YED)**, a dollar on Ycash backed by YEC locked in post-quantum
vaults. One component of the [Ycash vaults and Yellowback](https://github.com/boyfromcave/yellowback)
project.

- **Pay-per-request** (`exact`): the agent signs a complete transparent transaction, the facilitator
  verifies it and relays it (the pattern of x402's Cardano binding).
- **Payment channels** (`batch-settlement`): a one-way CLTV channel, so per-request payments stay
  off chain until one close; YEC, then YED.
- **Private payments**: shielded (Sapling) YEC to a fresh diversified address per request.

## YEC, YED and the vault upgrade

x402 needs no change to the Ycash node: YEC payments run against the stock `ycashd` RPCs, and node
and pool operators do nothing for them. YED is different: it depends on a proposed Ycash network
upgrade that adds **post-quantum vaults**, YEC locked on chain under rules every node checks. Lock
YEC in a vault to mint YED (`1 YED = $1`); burn the YED to get the YEC back.

> **Status: in development.** YED runs on regtest and on a one-laptop devnet only (the project's
> fast test network carries the vault upgrade but has no YED attestor set, so no YED there). No
> activation height is set on mainnet or the public testnet, the upgrade has not been adopted by
> the Ycash Foundation, and there is no external audit.

- **What x402 does with YED:** pays YED per request and over YED payment channels, reading
  balances through the node's read-only `yed_*` RPCs. Every signature commits to the consensus
  branch ID of the *next* block, so a payment signed on the block before the upgrade activates
  still verifies after it. x402 does not touch the wYEC or nYEC bridges.
- **Node it needs:** any `ycashd` for YEC; for YED, a `ycashd` built from the
  `upgrade/vault` branch of [ycash-dd](https://github.com/boyfromcave/ycash-dd) or
  [ycash6](https://github.com/boyfromcave/ycash6) (the ycash6 pre-releases, `v6.22.0-beta2` on),
  speaking Yellowback `rpcversion` 9 (the scheme-visible post-quantum prefixes, decision D-9: ycash-dd and
  ycash6 6.22.x from that change on; an older node prints and takes the pre-D-9 post-quantum form, which
  these SDKs refuse) or 10 (beta3: `getcoinbasetemplatefor`, `transparentPools`, input addresses for
  post-quantum spends, the `gettransaction` fee, the `-ydf` default) or 11 (beta4: the v2 coinbase price
  tag with a post-quantum payout key, fee payees that may be post-quantum, the bonded attestor set). The
  SDKs use none of the 10 and 11 additions (x402 never mints, redeems or reads a price tag) and read
  `rpcversion` only as a minimum, `FEES_RPC_VERSION` 8, so a 10 or 11 node needs no SDK change.
- **Try it:** [Quick start on the devnet](#quick-start-on-the-devnet) below.

The binding specs are in [`specs/`](specs/), language-neutral test vectors in
[`vectors/`](vectors/); the plan behind them is in the
[parent project](https://github.com/boyfromcave/yellowback).

## Post-quantum YED

The vault upgrade makes YED post-quantum: from the node's Falcon height F
(`yed_getinfo.params.pq.falconHeight`) only a Falcon-512 key can hold YED. F is 0 on mainnet and
testnet, so there every YED payment is post-quantum from the upgrade's first block; regtest can set
it later (`-pqfalconheight`) to test both regimes. The SDKs follow the node's reported F.

- **Addresses:** YED addresses are 53 characters in their post-quantum form (mainnet `yb…`,
  testnet `yt…`, regtest `yr…`), beside the 35-character ordinary form used before F. Plain YEC has
  a post-quantum form too (`sq…` / `tq…` / `rq…`). The third character names the scheme (decision
  D-9, one 3-byte version per network, coin and scheme): `ybf…`/`sqf…` Falcon (FN-DSA-512),
  `ybs…`/`sqs…` SLH-DSA. The earlier form (`yb5…`, `sq4…`) is refused.
- **Bonsai** (beta7, test networks only; `tqb…`/`rqb…`) can be the `payTo` of an `exact` YEC payment in the TypeScript
  SDK, once the node says `getblockchaininfo.pqfeatures.bonsai.nextblock: true`; until then client and facilitator refuse it.
  A client that reads the chain through lightwalletd cannot ask, so it refuses. Not taken: YED, channels and refunds to a
  Bonsai address, a payment from one, a shared post-quantum signature, and multisig addresses (`sqk…`/`tqk…`/`rqk…`). The
  Python SDK refuses Bonsai addresses.
- **A key-held Falcon YED signer.** An agent that holds its own keys keeps a Falcon YED key beside
  its WIF key: `AGENT_YED_KEY` / `AGENT_YED_KEY_FILE` for the agent, `--yed-key-file` /
  `X402_YED_KEY_FILE` for the CLI (`x402-ycash yed-key new FILE` writes one, mode 0600). YED is paid
  from and returned to the Falcon key; YEC network fees still come from the WIF key.
- **`exact` YED:** from F the payTo and every YED change output must be Falcon addresses; clients
  refuse otherwise before signing, and the facilitator answers `invalid_exact_ycash_yed_holder`.
- **YED payment channels** open on the hybrid `TX_PQCHANNEL` (owner decision D-Q-19): the client's
  post-quantum key plus the server's secp256k1 key, with a CLTV refund to the client's
  post-quantum key. The client key is Falcon from F (SLH-DSA below it). The older P2SH YED channel is
  valid only below F, so never on mainnet; YEC channels stay P2SH.
- **Deterministic Falcon signing.** A Falcon voucher must stay a function of the channel, the
  cumulative amount and the branch ID, or a restarted client would sign different bytes that the
  server refuses. So the SDK derives Falcon's randomness from the secret key and the sighash
  (SHAKE256, domain-separated, like RFC 6979 for ECDSA). As safeguards, the first Falcon signature
  of a process is made twice and must match, the derived secrets are zeroed after use, and a
  known-answer test checks the signature against the node's own Falcon code byte for byte.
- **Sizes:** a Falcon voucher is about 1.8 KB, an SLH-DSA one about 8 KB (a server taking those
  raises its HTTP header limit; the example merchant allows 64 KB).

### Fees (`rpcversion` 8)

YED payments, YED channel fundings and closes pay the node's **network fee by size**, in dollars per
KB at the attested price (`yed_getinfo.params.fees.network`, the Yellowback rate). The server's
channel `closeFee` is the close's fee at that rate, and the client caps it (`AGENT_CHANNEL_MAX_CLOSE_FEE_ZAT`).
The facilitator caps a post-quantum or YED fee at the node's Yellowback cap, and a correctly priced
transaction that the node refuses only for exceeding `-maxtxfee` is resubmitted with
`allowhighfees`. The light-wallet path reads the same rates from lightwalletd. The Python mirror
(`python/`) follows the TypeScript SDK and signs Falcon with the node's own C code. Details:
`specs/scheme_batch_settlement_ycash.md`, "YED channels on `TX_PQCHANNEL`" and "The Falcon height".

## Layout

```
packages/ycash/   the x402 mechanism (TypeScript, on @x402/core v2): tx, yed, channel, exact, batch, node, store, lwd
packages/facilitator/  the standalone facilitator service: /verify, /settle, /supported, /healthz
packages/cli/     the `x402-ycash` command: pay a route, open, list, close and refund channels
examples/         merchant-express (an @x402/express server), agent-client (an @x402/fetch agent) and
                  chain-api (a paid chain-data API for agents, with its reference agent)
light/            x402-light, the Rust Sapling light client for private agents
python/           x402_ycash, the Python mirror of the SDK
specs/            the binding specifications (x402 Foundation templates)
vectors/          JSON test vectors every implementation must reproduce
```

## Develop

```
nvm use            # Node 22 (see .nvmrc); >= 20 works
npm ci
npm run lint
npm run typecheck
npm test           # unit tests
npm run test:kat -w x402-ycash-mechanism   # known-answer tests (Falcon among them)
npm run test:devnet   # against a running devnet (see the quick start below)
npm run test:devnet:http   # the HTTP path only: facilitator, merchant, agent and CLI as processes
                           # (+ X402_LWD_URL=host:port of a lightwalletd on node 0: the light-agent suite)
(cd light && cargo test --locked)            # the Rust light client (needs protoc)
(cd python && uv venv .venv && uv pip install --python .venv/bin/python -e . pytest pytest-asyncio \
  && .venv/bin/python -m pytest)             # the Python mirror
```

## Quick start on the devnet

Four terminals, one command each, from the repository root of a
[Yellowback workspace](https://github.com/boyfromcave/yellowback) checkout. The devnet is a local
test network of five regtest nodes, run by the node repository's devnet script: `dd` uses
ycash-dd, `6` ycash6. Point `YCASH_DD` (or `YCASH6`) at a node tree built from
`upgrade/vault` (otherwise the workspace's own `ycash-dd` / `ycash6` is used); its devnet
activates the vault upgrade by itself, with Falcon active as on mainnet.

```
# 1. a five-node regtest devnet (node 0 funded wallet, node 1 stock, nodes 2-4 pools)
X402_SCRATCH=$PWD/scratch scripts/devnet.sh up dd 181

# 2. the facilitator on node 0 (the merchant's own wallet): exact, channels, and sapling-proof with receipts
X402_NETWORK=ycash:regtest X402_DEVNET_JSON=$PWD/scratch/dd-181/devnet.json X402_CONFIRMATIONS_MIN=-1 X402_RECEIPT_KEY=$(openssl rand -hex 32) X402_ISSUED_REGISTRY=$PWD/scratch/issued.json X402_SETTLEMENT_STORE=$PWD/scratch/settlements.json X402_CHANNEL_STORE=$PWD/scratch/fac-channels.json npm run dev -w x402-ycash-facilitator

# 3. the merchant on :4021, paid to a node-1 address, all four routes live
FACILITATOR_URL=http://127.0.0.1:4022 MERCHANT_PAY_TO=$(X402_SCRATCH=$PWD/scratch scripts/devnet.sh cli dd 181 --node 1 -- getnewaddress) MERCHANT_DEVNET_JSON=$PWD/scratch/dd-181/devnet.json MERCHANT_CHANNEL_KEY=$(openssl rand -hex 32) MERCHANT_CHANNEL_STORE=$PWD/scratch/merchant-channels.json MERCHANT_ISSUED_REGISTRY=$PWD/scratch/issued.json MERCHANT_CHANNEL_CONFIRMATIONS=-1 MERCHANT_SHIELDED_CONFIRMATIONS=-1 npm start -w x402-ycash-example-merchant-express

# 4. the agent: ten paid requests from node 0's wallet (RESOURCE_URL …/exact/quote needs a block: scripts/devnet.sh cli dd 181 -- generate 1)
RESOURCE_URL=http://127.0.0.1:4021/exact/ticker REQUESTS=10 AGENT_DEVNET_JSON=$PWD/scratch/dd-181/devnet.json npm start -w x402-ycash-example-agent-client
```

Then try the other routes: `RESOURCE_URL=…/channel/search REQUESTS=100` pays on one channel
(close it with `npm start -s -w x402-ycash-cli -- channel close http://127.0.0.1:4021/channel/search
--devnet $PWD/scratch/dd-181/devnet.json --channels …` after setting `AGENT_CHANNEL_STORE` to the
same file), and `RESOURCE_URL=…/shielded/report AGENT_SHIELDED_FROM=<a Sapling address of the
agent's wallet with a confirmed note>` pays privately and prints the merchant's signed receipt.
`scripts/devnet.sh down dd 181` stops the devnet. Every block the payments need can come from
node 1, the stock seat: no node runs anything for x402.

### YED

Ycash Yellowback (YED) is paid on two more merchant routes, served only when the facilitator lists
YED in `/supported` (its node has YED live, as the devnet's node 0 does) and the merchant has a
Yellowback address: `GET /yed/report` (exact, `PRICE_YED_REPORT`, default `$2`;
never below $1.00, since a smaller YED output burns) and `GET /yed/stream` (a YED channel,
`PRICE_YED_STREAM` per request, default `$0.01`, deposits up to `MERCHANT_MAX_DEPOSIT_CENTS`). The
merchant re-reads the facilitator's `/supported` every minute and when a request reaches a YED
route that is off, so the routes come on when the facilitator starts after the merchant. A
YED channel's funding must be in a block, so run the merchant of step 3 without
`MERCHANT_CHANNEL_CONFIRMATIONS=-1` and add, for example,
`MERCHANT_YED_PAY_TO=$(X402_SCRATCH=$PWD/scratch scripts/devnet.sh cli dd 181 -- yed_getnewaddress)`.
Node 0 needs YED first: `scripts/devnet.sh cli dd 181 -- yed_mint 20000 48 "" "" false`, then a
block from a pool, whose blocks carry the price (`scripts/devnet.sh cli dd 181 --node 2 -- generate 1`).

```
# YED exact at $2 from node 0's wallet (YED is a default asset with a $1.00 cap: raise the agent's)
RESOURCE_URL=http://127.0.0.1:4021/yed/report MAX_PAYMENT_YED_CENTS=200 AGENT_DEVNET_JSON=$PWD/scratch/dd-181/devnet.json npm start -w x402-ycash-example-agent-client

# a YED channel of 150 one-cent requests with D = $5.00, then the CLI's close (the merchant gets max($1.00, charged))
RESOURCE_URL=http://127.0.0.1:4021/yed/stream REQUESTS=150 AGENT_YED_CHANNEL_DEPOSIT_CENTS=500 AGENT_CHANNEL_STORE=$PWD/scratch/yed.json AGENT_DEVNET_JSON=$PWD/scratch/dd-181/devnet.json npm start -w x402-ycash-example-agent-client
npm start -s -w x402-ycash-cli -- channel close http://127.0.0.1:4021/yed/stream --asset YED --devnet $PWD/scratch/dd-181/devnet.json --channels $PWD/scratch/yed.json
```

The agent pays YED from its own keys (`AGENT_WIF` for fees plus the Falcon YED key `AGENT_YED_KEY` /
`AGENT_YED_KEY_FILE`, see [Post-quantum YED](#post-quantum-yed)) or from the node's wallet, with
`MAX_PAYMENT_YED_CENTS` (default 100), `AGENT_YED_CHANNEL_DEPOSIT_CENTS` and
`AGENT_YED_CHANNEL_MAX_DEPOSIT_CENTS` (default $50). The CLI takes `--asset YED` on `pay` and
`channel open|close` (`--deposit` is then in cents), `--max-payment-yed` and `--max-deposit-yed`;
`channel refund` of a YED channel carries a TRANSFER of all of D, by default to the channel's
return address. Every channel's remainder (its vouchers, the close, the refund) returns to the
`returnAddress` the client names at open: the WIF key's address (for YED from F, the Falcon key's) or a new
address of the node's wallet, never the channel key, which no wallet watches.

## Facilitator

`packages/facilitator` (`x402-ycash-facilitator`) is a self-hostable x402 facilitator for one Ycash
network, served over HTTP as the x402 v2 specification's §7 describes:

| Route | What it does |
|---|---|
| `POST /verify` | Checks a `{x402Version, paymentPayload, paymentRequirements}` request and writes nothing. It answers 200 with a `VerifyResponse`, or 400 for a malformed request. |
| `POST /settle` | Settles the payment and answers with a `SettleResponse`. A `settlement_pending` response always carries the txid. |
| `GET /supported` | Lists `kinds`, `extensions` and `signers` (empty, since the facilitator signs nothing). Each Ycash kind carries the operator's `extra.confirmations: {minimum, maximum}`. |
| `GET /healthz` | Reports the node's `chain`, `line` (`v4`/`v6`), `subversion`, `yellowback` and `height`. It answers 503 when the node is unreachable or reports a chain that does not match the network. |

Extension outcomes travel in the `EXTENSION-RESPONSES` header (§7.2.1), never in the body. A
mechanism's internal error is logged and is answered only with `unexpected_verify_error` or
`unexpected_settle_error`. Logs are JSON lines on stdout. On SIGTERM the service stops accepting
new requests and finishes in-flight settles first.

The schemes are registered in `packages/facilitator/src/schemes.ts`, one
`facilitator.register(network, scheme)` call each: `exact` (`transparent`, plus `sapling-proof`
when the receipt key and the issued-address registry are configured) and `batch-settlement`.
`sapling-proof` is self-hosted: the facilitator's node must be the merchant's wallet, and the
registry file the one the merchant's server issues into.

```
npm run build
X402_NETWORK=ycash:regtest X402_DEVNET_JSON=…/devnet.json \
X402_SETTLEMENT_STORE=./settlements.json node packages/facilitator/dist/main.js
# or: docker build -f packages/facilitator/Dockerfile -t x402-ycash-facilitator .
```

Configuration comes from the environment. A JSON file named by `X402_FACILITATOR_CONFIG` can also
be used, with the same keys in camelCase; the environment wins over the file.

| Variable | Default | |
|---|---|---|
| `X402_NETWORK` | (required) | `ycash:mainnet`, `ycash:testnet` or `ycash:regtest`. The service refuses to start if the node reports another chain. |
| `X402_RPC_URL` + `X402_RPC_USER` / `X402_RPC_PASSWORD`, or `X402_RPC_COOKIE_FILE` | | The node's RPC. Credentials are sent as UTF-8 basic auth. |
| `X402_DEVNET_JSON`, `X402_DEVNET_NODE` | node `0` | A `yellowback-devnet` node, used instead of `X402_RPC_*`. |
| `X402_SETTLEMENT_STORE` | `x402-ycash-settlements.json` | The txid claim file, shared by every process that settles. |
| `X402_CONFIRMATIONS_MIN`, `X402_CONFIRMATIONS_MAX` | `0`, `20` | The confirmation range this facilitator settles. Settling from the mempool (−1) is an opt-in. |
| `X402_HOST`, `X402_PORT` | `127.0.0.1`, `4022` | The Docker image sets the host to `0.0.0.0`. |
| `X402_CHANNEL_STORE` | `x402-ycash-channels.json` | batch-settlement's record of the channels it relayed (audit). |
| `X402_RECEIPT_KEY` + `X402_ISSUED_REGISTRY` | (unset) | Both turn on `sapling-proof`: the receipt key (64 hex, a secp256k1 private key; never logged) and the issued-address registry file shared with the merchant. |
| `X402_SAPLING_BASE_ADDRESS`, `X402_SAPLING_NOTE_WAIT_MS` | (wallet's), `10000` | The merchant's base Sapling address; how long settle waits for a just-sent note to reach the wallet. |
| `X402_SAPLING_ISSUER`, `X402_SAPLING_VIEWING_KEY`, `X402_SAPLING_START_INDEX`, `X402_SAPLING_INDEX_FILE` | `node-wallet`, (unset), `1099511627776` (2^40), `x402-ycash-sapling-index.json` | `offline` is the viewing-key setup: addresses are issued from the merchant's `zxview…` key, and the node holds only that key (checked at startup). See docs/mainnet-runbook.md, "Shielded layout". |
| `X402_SHIELDED_METHODS`, `X402_SAPLING_MAINNET_OK` | `sapling-proof`, (unset) | The shielded methods served, a comma list of `sapling-proof` and `sapling`. `sapling` (the facilitator-submitted method) trial-decrypts the client's transaction with the offline issuer's viewing key, so it needs `X402_SAPLING_ISSUER=offline`; it is refused on `ycash:mainnet` unless `X402_SAPLING_MAINNET_OK=1`, since the spec says not to list it there before the end-to-end proof against the Rust light client exists. `/supported` lists the methods. |
| `X402_API_KEY` | (unset) | When set, `/verify` and `/settle` require `Authorization: Bearer <key>`. Use a random key (`openssl rand -hex 32`): it is a bearer secret, not a password. |
| `X402_RATE_LIMIT`, `X402_RATE_LIMIT_WINDOW_MS` | `1200`, `60000` | Per client address, at most this many `/verify` + `/settle` requests per window (failed bearer attempts count); then `429`. |
| `X402_TRUST_PROXY` | `0` | Reverse-proxy hops in front of the facilitator, so the limit applies to the client's address from `X-Forwarded-For`, not the proxy's. Leave `0` when clients connect directly. |
| `X402_BODY_LIMIT`, `X402_LOG_LEVEL`, `X402_SHUTDOWN_TIMEOUT_MS`, `X402_NODE_WAIT_MS`, `X402_RPC_TIMEOUT_MS` | `512kb`, `info`, `30000`, `60000`, `30000` | |

A second settle of a payment already claimed (a retry after `settlement_pending`, or a concurrent request
carrying the same payment) never broadcasts again; it resumes observing and answers with `extra.resumed: true`.
A server that serves one request per payment must not serve a request whose settle says `resumed`: under
concurrency, every request carrying one payment verifies before any of them settles (the chain-data API
claims payments before verify and refuses a resumed settle). `X402_TESTNET_PROFILE` (fast, slow or legacy,
`ycash:testnet` only) makes the facilitator refuse to start on another testnet; `/healthz` then reports it as
`testnetProfile` and answers 503 `profile_mismatch` if the node changes.

### Examples

- `examples/merchant-express` sells its routes through `@x402/express`: `GET /exact/quote` and
  `GET /exact/ticker` (exact, transparent YEC; the ticker is priced under the zero-confirmation cap
  `MERCHANT_ZERO_CONF_CAP_ZAT`, so it is served on mempool acceptance), `GET /channel/search` (a YEC
  channel) and `GET /shielded/report` (shielded YEC to a fresh diversified address per request), and
  `GET /shielded/private-report` (`sapling`: the client hands over a signed Sapling transaction, charged
  only once served; `PRICE_PRIVATE_REPORT_ZAT`), offered only while the facilitator lists `sapling`.
  Exact needs only `FACILITATOR_URL` and `MERCHANT_PAY_TO`. The channel route needs the merchant's
  node (`MERCHANT_DEVNET_JSON` or `MERCHANT_RPC_*`) and `MERCHANT_CHANNEL_KEY` (the server key S,
  64 hex), with `MERCHANT_MAX_DEPOSIT_ZAT`, `MERCHANT_CHANNEL_STORE`, `MERCHANT_MIN_LOCK_BLOCKS`,
  `MERCHANT_CLOSE_MARGIN_BLOCKS`, `MERCHANT_CHANNEL_CONFIRMATIONS` and `MERCHANT_CHANNEL_IDLE_MS`.
  The shielded route needs `MERCHANT_ISSUED_REGISTRY` (the facilitator's `X402_ISSUED_REGISTRY`)
  and `MERCHANT_SHIELDED_CONFIRMATIONS`, plus either the node's wallet (with
  `MERCHANT_SAPLING_BASE_ADDRESS`) or, with no node at all, `MERCHANT_SAPLING_ISSUER=offline`,
  `MERCHANT_SAPLING_VIEWING_KEY`, `MERCHANT_SAPLING_START_INDEX` and `MERCHANT_SAPLING_INDEX_FILE`. A route whose mode is not configured answers 501.
- `examples/agent-client` calls a paid route `REQUESTS` times with `@x402/fetch` and pays each 402
  automatically, capped at `MAX_PAYMENT_ZAT` per payment (YEC is allowed explicitly; it is not a
  USD asset). It reads its node (`AGENT_DEVNET_JSON` or `AGENT_RPC_*`) and signs with a key it
  holds (`AGENT_WIF`, its coins listed by the node, or by lightwalletd with `AGENT_LWD_URL` and no
  node at all) or with the node's wallet. It pays exact
  routes, channels (`AGENT_CHANNEL_STORE`, `AGENT_CHANNEL_DEPOSIT_ZAT`) and, with
  `AGENT_SHIELDED_FROM`, sapling-proof routes; with `AGENT_SAPLING_BUILDER` (CLI: `--sapling-builder`), sapling
  routes, paid with a signed transaction from an external builder: an http(s) URL of `x402-light serve`
  (JSON-RPC `build {to, amountZat, memoHex, expiryHeight?} → {txHex, txid}`) or a shell command speaking the
  same JSON on stdin/stdout (`packages/ycash/src/shielded/builder.ts`). Without one, sapling routes are refused. Run it with `npm start -w x402-ycash-example-agent-client`.

  Two limits protect the agent's funds, and they are independent of anything the merchant says:
  - **`MAX_PAYMENT_ZAT`**, the spend control, caps each payment's `amount` (and so each channel
    voucher's per-request ceiling).
  - **`AGENT_CHANNEL_MAX_DEPOSIT_ZAT`** (default `100000000`, 1 YEC) caps the deposit D a channel
    locks until its refund height. Spend controls never see D, and the server alone chooses its
    `maxDeposit`, so the client caps it too. The default deposit (`amount` × 100) is capped at both
    limits; an explicit `AGENT_CHANNEL_DEPOSIT_ZAT` above the client's cap refuses the `open`. In
    code: `new BatchYcashClientScheme({ maxDeposit: { YEC: … , YED: … } })`, whose defaults are
    `DEFAULT_CLIENT_MAX_DEPOSIT` (1 YEC and $50).
  - **`AGENT_CHANNEL_MAX_CLOSE_FEE_ZAT`** (default `5000` for YEC, `40000` for YED: its close is a post-quantum spend) caps the server-chosen `closeFee`, which
    is also locked in the channel and paid to miners at close; an offer above it refuses the
    `open` (`maxCloseFee` in code, default `DEFAULT_CLIENT_MAX_CLOSE_FEE`).

  A local-key agent hands its signed transactions to the facilitator or the channel server, which
  broadcast them, often through another node. Until the agent's own node sees such a spend, the
  coin still looks unspent there, so the agent keeps the coins of its signed, unconfirmed spends in
  a reservation file (`AGENT_RESERVATIONS`; default a per-payer file in the OS temp directory). Every
  agent process of the same payer shares it, and a coin is released when its spend confirms or
  expires. A channel funding expires at tip + 3 + 40 blocks (`fundingExpiryBlocks`), so a funding
  the server never relays frees its coins by height. The node-wallet
  signer uses the same file for its YED outputs, which `lockunspent` cannot mark (the Yellowback
  wallet keeps every YED output locked).

### Light agents: lightwalletd instead of a node

An agent that holds a WIF key needs no node of its own: with `AGENT_LWD_URL` (the agent) or
`--lwd host:port` / `X402_LWD_URL` (the CLI) it reads its coins, its YED outputs, the tip and the
branch id from a lightwalletd server and broadcasts its refunds through it. That covers transparent
YEC and YED `exact` payments, channel funding (YEC and YED), `channel status|close|refund`. The
address forms are `grpc://host:port` (plaintext), `grpcs://host:port` (TLS), or a bare `host:port`,
which is TLS unless the host is loopback.

```
# after `yellowback-devnet lightwalletd start --extra=--yellowback` (port 9067) on the devnet:
RESOURCE_URL=http://127.0.0.1:4021/exact/quote AGENT_WIF=<key> AGENT_LWD_URL=127.0.0.1:9067 npm start -w x402-ycash-example-agent-client
npm start -s -w x402-ycash-cli -- channel refund <channelId> --lwd 127.0.0.1:9067 --wif <key> --channels $PWD/scratch/c.json
```

The server must be lightwalletd-dd (`packages/ycash/proto/` is vendored from it) run with
`--yellowback` for YED: `GetAddressTokens` answers the token lookups, and without it YED outputs
cannot be told apart from plain coins, as on a stock node. Its node needs `-insightexplorer` and
`-txindex` (the devnet sets both on node 0). Three things differ from a node:

- **Shielded payments need a Sapling wallet.** lightwalletd holds none: `AGENT_SHIELDED_FROM` and
  `--shielded-from` (`z_sendmany`) need `AGENT_DEVNET_JSON`/`AGENT_RPC_*` or `--devnet`/`--rpc-url`,
  or the agent uses the Rust light client instead ([Private agents](#private-agents-a-sapling-key-and-lightwalletd)).
- **Mempool spends are invisible.** `GetAddressUtxos` and `GetAddressTokens` read the node's
  indexes, which hold confirmed outputs and are not updated by mempool spends, and `GetMempoolTx`
  sends only transactions with Sapling parts. The agent's reservation file is what keeps it off a
  coin it already spent; a spend of the same key from elsewhere shows up only as the facilitator's
  broadcast refusal. Change of an unconfirmed payment is spendable once it is mined.
- **The branch id is the next block's only on a current server.** lightwalletd-dd's
  `YellowbackStreamer.GetChainInfo` carries `nextblock`, which the agent signs for; a server
  without it (no `--yellowback`, or an older build) answers UNIMPLEMENTED and the agent falls
  back to `GetLightdInfo`'s `chaintip`, so on the one block before a network upgrade (the vault
  upgrade among them) a payment signed then would be refused.

### Private agents: a Sapling key and lightwalletd

An agent that pays only shielded YEC needs no node, no WIF and no wallet of its own beyond one
Sapling spending key: the Rust light client [`light/`](light/README.md) (`x402-light`) syncs its notes
from lightwalletd-dd, builds, proves and signs. Point the agent (`AGENT_SAPLING_BUILDER`) or the CLI
(`--sapling-builder`) at `x402-light serve` and nothing else:

```
cd light && cargo build --release && cd ..        # needs protoc; proving parameters as in light/README.md
# start x402-light against lightwalletd-dd and import the key (from z_exportkey, or a BIP-39 phrase);
# it prints AGENT_SAPLING_BUILDER=http://127.0.0.1:PORT and keeps syncing in the background
X402_LIGHT_KEY=secret-extended-key-regtest1… scripts/light-agent.sh start --data ~/.x402-light \
  --lwd 127.0.0.1:9067 --network regtest --birthday <height>
RESOURCE_URL=http://127.0.0.1:4021/shielded/private-report AGENT_SAPLING_BUILDER=http://127.0.0.1:PORT \
  MAX_PAYMENT_ZAT=5000000 npm start -w x402-ycash-example-agent-client
npm start -s -w x402-ycash-cli -- pay http://127.0.0.1:4021/shielded/report --sapling-builder http://127.0.0.1:PORT
scripts/light-agent.sh stop --data ~/.x402-light
```

- **`sapling`** (authorization flow): the light client's `build` returns a signed transaction it does
  not broadcast; the agent sets nExpiryHeight to tip + 3 + ⌈maxTimeoutSeconds/75⌉ from the light
  client's lightwalletd tip. The facilitator verifies it, the resource runs, then settle broadcasts it.
- **`sapling-proof`** (upfront): the light client's `send` pays the per-request address with the
  memo through lightwalletd, and the agent presents the txid (`LightClientShieldedPayer`).
- With only `AGENT_SAPLING_BUILDER=http://…` the agent is **private-only**: `exact` with
  `sapling-proof` and `sapling`; transparent and channel routes are refused. Add a node or a WIF key
  (with `AGENT_LWD_URL`) to pay those too; the light client then still pays both shielded methods
  unless `AGENT_SHIELDED_FROM` names a node wallet source. A command builder (not `http(s)://`) is
  only a `sapling` builder and needs a node for the tip.
- Fees: the light client pays the ZIP-317 conventional fee (10,000 zat for one spend and two
  outputs) and refuses a fixed `fee` below the facilitator's floor max(1000, 500 · max(2, logical
  actions)). Spendable notes need one confirmation; change of a payment is spendable once mined.
- Proven end to end on both node lines (`examples/merchant-express/test/devnet/light.http.devnet.test.ts`,
  run with `X402_LWD_URL` and `X402_LIGHT_BIN`): build + prove ≈ 2.3–2.7 s, a paid request ≈ 3.5–4.8 s.
  `sapling` stays opt-in on the facilitator (`X402_SHIELDED_METHODS`) and gated on mainnet
  (`X402_SAPLING_MAINNET_OK=1`) until it has run on mainnet ([runbook](docs/mainnet-runbook.md)).

## Run the paid API

`examples/chain-api` is a small API that sells chain data to agents, one request at a time, for transparent
YEC over x402, and, with the shielded setup, the same reads paid privately in shielded YEC
([Private routes](#private-routes-shielded-yec)). It is the first public demonstration (`docs/plans/x402-demonstrations.md` in the workspace,
§3.2): on the fast testnet at `fastnet-x402.ycash.team`, where coins have no value.

| Route | Price (D-10) | Answer |
|---|---|---|
| `GET /v1/tx/:txid` | 0.0001 YEC | the transaction decoded: inputs, outputs by script type, Sapling and Sprout counts, confirmations, fee |
| `GET /v1/address/:address` | 0.0001 YEC | balance, received, unspent outputs (largest 100), the last 100 txids of the last 10,000 blocks, mempool activity |
| `GET /v1/block/:id` | 0.0001 YEC | a block by height or hash: header, txids (first 100), `valuePools`, `transparentPools` (beta3 nodes), `chainSupply`, `blockfee` |
| `GET /v1/chain` | 0.0001 YEC | tip, difficulty, network solution rate, upgrades, value pools, mempool size and fee rates |
| `GET /v1/yellowback` | 0.0001 YEC | the vault upgrade's status, `vault_getinfo` and the YED reads; `active: false` with the reason where the network lacks it |
| `POST /v1/broadcast` | 0.0001 YEC | relays `{"hex": "…"}` (at most 100,000 bytes) and answers its txid, or 422 with the node's reason |
| `GET /`, `GET /pricing` | free | every route, price, parameter and payment kind, as JSON an agent reads |
| `GET /healthz` | free | whether the API reaches its node (polled, never a node call per request) |

What it does and does not do:

- **It holds no key.** Payments go to `API_PAY_TO`, an address of a wallet kept elsewhere; on the fast testnet,
  the faucet's own wallet, so spent coins flow back to the faucet. The facilitator holds no key either.
- **Payment first.** Parameters are checked before anything else (a bad request is a 400, never a 402); the
  facilitator verifies the payment before the node is read; the payment is settled only when the answer is
  below 400, so a 404 (an unknown transaction), a 422 or a 503 is not charged.
- **One payment buys one request.** The first request carrying a payment claims it in the API before the
  facilitator verifies it; any other request with the same payment, while the first is in flight or after
  it, gets **409 `payment_used`** (not 402, so an x402 client does not pay again by reflex). The claim is
  released only when the payment never reached the data (the facilitator refused it or did not answer);
  once the request reached the node the payment is used for `API_CLAIM_TTL_SECONDS` (2 hours, longer than a
  payment's validity) even if the answer was an error: not charged, but not reusable either; sign a new
  payment to retry. Across API processes, the facilitator marks a settle that did not claim the payment
  (`extra.resumed`) and the API refuses it, so the buffered answer is withheld. After settlement the
  facilitator's settlement store refuses the payment for good. The claim set holds at most
  `API_MAX_CLAIMS` (100,000) payments; when full it refuses new ones with 503 rather than forget one.
- **Settled at the mempool.** At 0.0001 YEC the payment is under the 0.001 YEC zero-confirmation cap
  (`API_ZERO_CONF_CAP_ZAT`), so the answer comes about a second after the payment reaches the mempool; the
  facilitator must allow it (`X402_CONFIRMATIONS_MIN=-1`). The risk of a double spend is the merchant's,
  bounded by that cap.
- **Bounded.** Unpaid requests (each 402 costs a challenge), paid attempts (each costs the facilitator a verify),
  paid relays and the free routes have their own per-address limits per minute (`API_UNPAID_PER_MINUTE` 30,
  `API_PAID_PER_MINUTE` 120, `API_RELAY_PER_MINUTE` 10, `API_FREE_PER_MINUTE` 120); at most
  `API_MAX_INFLIGHT` (16) paid requests run at once (more get 503, nothing charged); every list in an answer is
  cut at 100 entries; the address history looks back `API_HISTORY_WINDOW_BLOCKS` (10,000) blocks. An address
  with more than 5,000 unspent outputs, transactions in that window or mempool entries is answered **422
  `too_large`** (not charged; the payment is used, see above): ycashd's address index has no cheap count, so
  the node still reads the entries once before the API refuses to ship them.
- **Testnet only, and the fast one.** It refuses to start unless the node reports `testnetprofile` = `fast`
  (the three testnets share `ycash:testnet`, D-6). Regtest needs `API_ALLOW_REGTEST=1`; mainnet is refused
  until the X6 runbook has been run (D-9).
- **Read-only node calls, by name.** Only stock reads (`getrawtransaction`, `getblock`, `getblockhash`,
  `getblockchaininfo`, `getnetworksolps`, `getmempoolinfo`, `getrawmempool`, `getnetworkinfo`,
  `getblockcount`, `getaddress*`), `vault_getinfo`, `yed_getinfo`, `yed_getprice`, `yed_getstats`, and
  `sendrawtransaction` for the relay (high fees never allowed). Nothing a client sends picks a method or a URL.
- **The relay acts before settlement.** `/v1/broadcast` hands the transaction to the node before the payment
  is settled. If the relayed transaction spends the same input as the payment (or the payment is
  double-spent in the meantime), the settlement fails and that relay was free; the answer is withheld, but
  the transaction is on the network. Settling first would charge for transactions the node then refuses, so
  the order stays. Any node relays for free, so nothing is lost but the 0.0001.
- **The node needs `-txindex -insightexplorer`** (fees from the spent index, the address index). Without the
  address index, `/v1/address` answers 503 before any payment; without `-txindex`, a confirmed transaction
  outside the node's wallet is not found.

Run it beside a node and a facilitator. On the testnet the API refuses to start, and `/healthz` fails,
unless the facilitator's `/healthz` shows it enforces the fast profile (`X402_TESTNET_PROFILE=fast`): the
option stays optional for every other facilitator user, this deployment requires it. Never expose the API
port directly: put it behind the reverse proxy (Caddy) and publish it on loopback only
(`docker run -p 127.0.0.1:4021:4021 …`); with `API_TRUST_PROXY=1` the limits count the right-most
`X-Forwarded-For` entry, the one the proxy appends, so a client cannot choose its own address.

```sh
# the facilitator, settling at the mempool
X402_NETWORK=ycash:testnet X402_TESTNET_PROFILE=fast X402_CONFIRMATIONS_MIN=-1 \
X402_RPC_URL=http://127.0.0.1:18832 X402_RPC_COOKIE_FILE=$HOME/.ycash/testnet3/.cookie \
  npm start -s -w x402-ycash-facilitator              # or the image x402-ycash-facilitator

# the API on :4021, paid to the faucet's wallet
X402_NETWORK=ycash:testnet API_PAY_TO=sm… FACILITATOR_URL=http://127.0.0.1:4022 \
API_RPC_URL=http://127.0.0.1:18832 API_RPC_COOKIE_FILE=$HOME/.ycash/testnet3/.cookie \
API_LINK_FAUCET=https://fastnet-x402.ycash.team/faucet API_LINK_LIGHTWALLETD=fastnet-lightwallet.ycash.team:443 \
  npm start -s -w x402-ycash-chain-api                # or: docker build -f examples/chain-api/Dockerfile .
```

Other settings: `HOST` (default 127.0.0.1; the image binds 0.0.0.0), `PORT` (4021), `API_RPC_USER` and
`API_RPC_PASSWORD` instead of the cookie, `API_RPC_TIMEOUT_MS`, `FACILITATOR_API_KEY`, `API_PRICE_ZAT` and
`API_PRICE_BROADCAST_ZAT` (10000), `API_TRUST_PROXY` (reverse-proxy hops: 1 behind Caddy, so the limits count
the client and not the proxy), `API_LINK_EXPLORER`, `API_LINK_SOURCE`. The node RPC needs only the read calls
above and `sendrawtransaction`; without the private routes the API never calls a wallet RPC.

### Private routes: shielded YEC

With `API_ISSUED_REGISTRY` set, the API also sells every read route under `/v1/private/…`
(`/v1/private/tx/:txid`, `/v1/private/address/:address`, `/v1/private/block/:id`, `/v1/private/chain`,
`/v1/private/yellowback`; not the relay), paid with `exact` / `sapling-proof`: the 402 names a fresh
diversified Sapling address and a memo for that one request; the client sends shielded YEC there with that
memo and repeats the request with the txid; the facilitator, on the same wallet node, finds the note and
checks memo, amount and depth, records the payment once and signs a receipt (`offer-receipt` in the
`PAYMENT-RESPONSE` header), and only then does the API answer. `/pricing` lists the routes with `payment:
"sapling-proof"` and the second kind. What differs from the transparent routes:

- **The API's node must be the merchant's wallet.** Each 402 calls `z_getnewdiversifiedaddress` on
  `API_SAPLING_BASE_ADDRESS` (a Sapling address whose spending key the node's wallet holds; checked with
  `z_validateaddress` at startup); the facilitator (`X402_RECEIPT_KEY`, `X402_ISSUED_REGISTRY` = the same file
  as `API_ISSUED_REGISTRY`, `X402_SHIELDED_METHODS=sapling-proof`) reads the notes on that node. On the x402
  host the node holds the faucet's wallet already; the base address is one of its own, so what agents pay
  privately stays apart from the faucet's balance.
- **Paid upfront.** The payment is on chain before the request is answered, so a request answered with an
  error (an unknown transaction, `too_large`) is still charged; parameters are checked before any address is
  issued. If the facilitator does not see the note within `X402_SAPLING_NOTE_WAIT_MS` the answer is a 402 and
  the same payment can be presented again for the same request until it expires (600 s).
- **One payment, one request**, as for the transparent routes: the same payment again is 409, and the
  facilitator's settlement store refuses it across API restarts (`duplicate_settlement`).
- **Each unpaid private request issues an address.** `API_SHIELDED_MAX_OUTSTANDING` (1000) caps the issued
  requests held at once (each held about 75 minutes); past it new private 402s fail until records expire.

Settings: `API_ISSUED_REGISTRY`, `API_SAPLING_BASE_ADDRESS`, `API_SHIELDED_CONFIRMATIONS` (−1 the mempool to
20, default 1; within the facilitator's range), `API_PRICE_SHIELDED_ZAT` (default `API_PRICE_ZAT`),
`API_SHIELDED_MAX_OUTSTANDING`.

## Pay it from an agent in five minutes

You need Node.js 20 or newer and a checkout (`npm ci && npm run build`), or the CLI image
(`docker build -f packages/cli/Dockerfile -t x402-ycash-cli .`; published images, by digest, come from the
`images` workflow). No node: the agent reads its coins from the public light-wallet server.

```sh
# 1. a key, written to agent.wif (mode 0600); the command prints only the address
node packages/cli/dist/main.js key new agent.wif --network ycash:testnet
# 2. get testnet YEC for that address from the faucet (linked from /pricing), and wait for one block
#    (the explorer shows it); the faucet pays one output, and over lightwalletd one coin buys one
#    payment per block, so split it into ten coins of equal value, then wait for one more block
node packages/cli/dist/main.js split --count 10 --wif-file agent.wif \
  --lwd fastnet-lightwallet.ycash.team:443 --network ycash:testnet

# 3. the reference agent: reads /pricing, then pays for the chain summary, the tip block, a transaction,
#    its own address and the Yellowback state, at most 0.001 YEC in all (--budget, in zatoshis)
node examples/chain-api/dist/agent/main.js https://fastnet-x402.ycash.team --wif-file agent.wif \
  --lwd fastnet-lightwallet.ycash.team:443 --budget 100000

# or one route with the CLI
node packages/cli/dist/main.js pay https://fastnet-x402.ycash.team/v1/chain --network ycash:testnet \
  --lwd fastnet-lightwallet.ycash.team:443 --wif-file agent.wif
```

With the image, mount a directory and run as yourself (the same for `split`): `docker run --rm -u "$(id -u):$(id -g)" -v "$PWD:/w"
x402-ycash-cli key new /w/agent.wif --network ycash:testnet`, and `--entrypoint x402-chain-agent` with
`--wif-file /w/agent.wif --reservations /w/reservations.json` for the agent.

Honest limits:

- **One coin per payment until the next block.** lightwalletd lists confirmed coins only, so each payment spends
  a coin of its own and its change waits for a block; the fast testnet's blocks come in bursts. `split
  --count N` (2 to 50 outputs, each at least 20,000 zatoshis, `--min-output` to raise it) turns the key's
  confirmed coins into N equal coins to itself in one transaction; one block later the agent can pay N times
  in a row. When it runs out, the agent stops with "no confirmed coin left; wait for a block or run split". A
  payment the agent has signed holds its coins in the reservation file until it expires, so runs do not
  double-spend each other. `fastnet-lightwallet.ycash.team:443` serves native gRPC over TLS.
- **Network fees are on top** of the prices and of `--budget`, which counts what the agent pays the API.
  `--max-payment` (default 20,000 zatoshis) caps any one payment, and the agent pays only the `payTo` that
  `/pricing` names, in YEC, on the configured network.
- **The key file is plaintext.** It is protected by its mode (the CLI refuses a file group or others can read)
  and by your machine. Use testnet keys only.
- **Testnet coins only.** This is a demonstration; the mainnet service waits for the X6 runbook.

**Privately, from just a Sapling key.** A light-wallet server holds no Sapling wallet, so the agent pays the
private routes through the Rust light client ([Private agents](#private-agents-a-sapling-key-and-lightwalletd)):
one Sapling spending key, no node, no WIF.

```sh
# 1. a Sapling key (a secret-extended-key-… from z_exportkey, or a BIP-39 phrase) in a 0600 file; the light
#    client imports it and prints the URL the agent takes (it keeps syncing in the background)
X402_LIGHT_KEY_FILE=agent.zkey scripts/light-agent.sh start --data ~/.x402-light \
  --lwd fastnet-lightwallet.ycash.team:443 --network testnet --birthday <a recent height>
# 2. testnet YEC for its Sapling address (printed as "imported: ytestsapling1…") from the faucet
# 3. the private tour: the same five reads under /v1/private, each paid in shielded YEC
node examples/chain-api/dist/agent/main.js https://fastnet-x402.ycash.team \
  --sapling-builder http://127.0.0.1:PORT --budget 100000
scripts/light-agent.sh stop --data ~/.x402-light
```

The light client spends confirmed notes only: after a payment its change is spendable one block later, so the
agent waits for a spendable note before each payment (`--wait`, default 300 s) and syncs first. Each private
payment also pays the network fee (10,000 zatoshis, ZIP 317), on top of `--budget`.

## CLI

`packages/cli` is the `x402-ycash` command (`npm start -s -w x402-ycash-cli -- <args>` with absolute paths, or `x402-ycash`
after `npm run build`):

```
x402-ycash pay <url> [--count N]                 pay a route N times (exact, sapling-proof or a channel voucher)
x402-ycash channel open <url> [--deposit ZAT]    open a channel on the route (pays its first request)
x402-ycash channel status [channelId]            every channel in the store, or one, against the node
x402-ycash channel close <url> [channelId]       the client's close at the charged total; the server broadcasts it
x402-ycash channel refund <channelId> [--to A]   the client alone, from the refund height t
x402-ycash split --count N                       the --wif-file key's confirmed coins into N equal outputs to itself (2..50)
x402-ycash key new <FILE>                        write a new transparent key as WIF (mode 0600) and print its address
x402-ycash key address                           the address of --wif-file
x402-ycash yed-key new <FILE>                    write a new Falcon YED key (plaintext, mode 0600) and print its address
x402-ycash yed-key address                       the YED address of --yed-key-file
```

It reads its node from `--devnet devnet.json [--node N]` or `--rpc-url` with `--rpc-user` and
`--rpc-password` (or `--rpc-cookie`), or a lightwalletd server from `--lwd host:port` (with `--wif`;
see "Light agents" above), and pays with `--wif-file` (a WIF key in a file that only its owner can read: a
looser mode is refused, and the key is never printed) or `--wif` (the key on the command line, visible in the
process list), plus `--yed-key-file` for YED, or the node's wallet; the same
settings come from `X402_DEVNET_JSON`, `X402_RPC_*`, `X402_LWD_URL`, `X402_WIF_FILE`, `X402_WIF`, `X402_SHIELDED_FROM`,
`X402_CHANNEL_STORE` (default `~/.x402-ycash/channels.json`, a wallet file: it holds channel keys),
`X402_MAX_PAYMENT_ZAT`, `X402_MAX_DEPOSIT_ZAT` (`--max-deposit`, the most one channel may lock;
default 1 YEC), `X402_MAX_CLOSE_FEE_ZAT` (`--max-close-fee`, the largest server `closeFee` a channel
may lock; default 5000) and `X402_RESERVATIONS` (`--reservations`, the coin reservation file; default
`reservations.json` next to the channel store). The YED key file is a plaintext seed protected only by its
mode and its host: keep it readable by the agent's service user alone, on an encrypted volume or tmpfs
([runbook, Keys](docs/mainnet-runbook.md#4-keys)).

MIT licensed.
