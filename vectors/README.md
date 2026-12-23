# Test vectors

Language-neutral JSON vectors (plan X-2): serialised transactions, ZIP-243 sighashes, scriptSigs,
TRANSFER payloads and facilitator verdicts, generated against real nodes of both lines (ycash-dd
4.5.0 and ycash6 6.21.0). Every implementation must reproduce them.

## `pq/` (the quantum line)

Copied byte for byte from the node, never regenerated here: `pq_vectors.json` from ycash-dd
`upgrade/quantum-vaults` at `aa0fd3812` (unchanged through ycash-dd `upgrade/vault` `8af82551b`),
`yellowback_pq_vectors.json` from ycash-dd `upgrade/vault` at `076a3251c` (byte-identical to ycash6
`6f3eac39f`; sha256 `9ca58298…784081`):

- `pq_vectors.json` = `src/test/data/pq_vectors.json`: SLH-DSA-SHA2-128s and FN-DSA-512 (PQClean
  padded) keys from 48-byte seeds, signatures over 32-byte sighashes (Falcon with its 88-byte
  entropy), key hashes, and the chunked `TX_PQPKH` spends. The TypeScript SDK (`@noble/post-quantum`
  0.7.1) reproduces every key and signature of both schemes; the Python mirror every SLH-DSA key and
  signature (the node test framework's stdlib port) and every Falcon key and signature (the node's
  vendored C through ctypes, `x402_ycash.pq.falcon`), and verifies both in stdlib Python.
- Beyond these three Falcon vectors, `packages/ycash/test/kat` (`npm run test:kat`) checks noble's
  floating-point Falcon against the NIST round-3 `falcon512-KAT.rsp` (100 entries) and PQClean's
  `falcon-padded-512` / `falcon-512` KAT digests, regenerated from their deterministic RNGs (nothing
  downloaded), and, with `FALCON_DIFF_JSON` from `python/tests/kat/gen_falcon_differential.py`, against
  N key pairs and signatures from the node's C (1,000/1,000 on 2026-10-10).
- `yellowback_pq_vectors.json` = `src/test/data/yellowback_pq_vectors.json`: its `scripts` are the node's
  `TX_PQCHANNEL` / `TX_PQPKH` matcher differential (type and YED holder per script), which both SDKs'
  parsers reproduce; its `chain` section is the module's and is not used here (re-pinned at
  `8af82551b`: only `chain` moved, with the module's golden at `SCHEMA_VERSION` 13 — the CAN-1 cancel
  refund; re-pinned at `076a3251c`: again only `chain`, `SCHEMA_VERSION` 14 — the per-vault cancel
  limit, state hash `02f3ce11…`; `scripts` is unchanged).

- `pq_address_vectors.json` = `src/test/data/pq_address_vectors.json` of ycash-dd / ycash6 `up/b2-pq-prefix`
  (decision D-9, the scheme-visible post-quantum prefixes; sha256
  `dbbd1da05d995d659e1e9f8a671197e141c272998722d6cca85cdbdb52b61797`): 72 valid addresses (every network,
  coin `yec`/`yed` and scheme, `version` the 3-byte version) and 60 invalid ones (the pre-D-9 form, truncated,
  extended, bad checksum, unknown version). Both SDKs' address codecs reproduce every valid one and refuse
  every invalid one (`packages/ycash/test/unit/pq.address.vectors.test.ts`, `python/tests/unit/test_pq_address_vectors.py`,
  which also pin the hash).

- `pq_bonsai_vectors.json` = `src/test/data/pq_bonsai_vectors.json` of ycash6 at `fcb4dd35d` (beta7; sha256 `f58582c7…3161e4`): Bonsai
  (scheme 3) keys, addresses, spends and refused addresses. x402 takes a Bonsai address as a payee only.
- `pq_multisig_static.json` = `scripts/data/pq_multisig_static.json` of the workspace repository at `9ecbaa7` (beta7; sha256
  `d027bf3c…b211d7`): used for the multisig addresses and scriptSigs x402 refuses. Both files' hashes are pinned in
  `packages/ycash/test/unit/exact/bonsai.test.ts`.

`yed/transfer_v3.json` is generated from the node tree's test framework (`gen_transfer_v3.py`), last
at ycash-dd `upgrade/vault` `8af82551b` (identical to the `aa0fd3812` output but for its `source`): the
MINT is payload version 4 there (its owner scheme ‖ keyHash), every other type stays version 3 (C-1).

## `sapling/`

The Zcash Sapling test vectors the `sapling` method's offline primitives are checked against
(`packages/ycash/src/shielded/sapling/{pedersen,decrypt}.ts`): `sapling_pedersen.json` (the Pedersen
hash), `sapling_note_encryption.json` (KA, KDF, ChaCha20-Poly1305, the note plaintext; lead byte
0x01) and `sapling_key_components.json` (ivk, default address, note commitment). They are reproduced
from zcash-hackworks/zcash-test-vectors as sapling-crypto 0.7.0 and Ycash 4.5.0 carry them, under
the licence in `sapling/LICENSE`. `sapling/generate.ts` adds `sapling_devnet.json`, wallet-built
ZIP 212 notes (lead byte 0x02) from both node lines with their viewing key: a t→z and a z→z payment
each, generated on ycash-dd 4.5.0 and ycash6 6.21.0-rc1 devnets (2026-10-04). The TypeScript
(`decrypt.test.ts`) and Python (`test_sapling_vectors.py`) suites both decrypt them. The lines differ in
shape only: 6.21.0 pads a t→z to two Sapling outputs (2171 bytes; 4.5.0 sends one, 1222 bytes); the
payment note is output 0 on both.
