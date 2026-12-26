//! Compact-block sync against lightwalletd-dd.
//!
//! `zcash_client_backend::sync::run` reduced to what the 0.4.6 lineage serves, with the three
//! techniques of hhanh00's zcash-sync (YWallet's Ycash wallet) that matter here:
//!
//! 1. **Download and scan overlap.** `GetBlockRange` is streamed by a producer task into a bounded
//!    channel of chunks cut by *output count* (Ycash blocks average 0.14 Sapling outputs, so a
//!    chunk of a few hundred outputs spans thousands of blocks; a block cap bounds memory), and the
//!    wallet scans each chunk while the next downloads.
//! 2. **Bootstrap from a `GetTreeState` checkpoint** at birthday − 1; nothing before the birthday
//!    is ever scanned. No `GetSubtreeRoots` exists on Ycash (`z_getsubtreesbyindex` is absent on
//!    4.5.0), so the shard tree is frontier-only, fed by scanned blocks: a note is spendable only
//!    once the wallet is fully synced from its birthday, never from a partial scan.
//! 3. **Reorg by checkpoint.** Each chunk's first `prev_hash` is compared with the wallet's stored
//!    hash for the block before it; on a mismatch (or a continuity error inside the scanner) the
//!    wallet truncates to the previous checkpoint and resumes from the suggested ranges in the
//!    same pass. A rewind the store refuses (no checkpoint at or below it since the birthday:
//!    a reorg within [`REORG_REWIND`] blocks of the birthday, YEW Z-9) goes instead to the block
//!    before the birthday with the server's chain state for it (`Wallet::rewind_for_reorg`).
//!
//! Two gaps in the 0.4.6 wire format are bridged locally: `CompactBlock.chainMetadata` is absent,
//! so the Sapling tree size after each block (needed for note positions and nullifiers) is
//! computed from the checkpoint's frontier plus each block's outputs and attached before caching.

use futures_util::StreamExt;
use serde::Serialize;
use tokio::sync::mpsc;
use zcash_client_backend::data_api::chain::{
    error::Error as ChainError, scan_cached_blocks, ChainState,
};
use zcash_client_backend::data_api::scanning::{ScanPriority, ScanRange};
use zcash_client_backend::data_api::{WalletCommitmentTrees, WalletRead, WalletWrite};
use zcash_client_backend::proto::compact_formats::{ChainMetadata, CompactBlock};
use zcash_client_sqlite::error::SqliteClientError;
use zcash_protocol::consensus::BlockHeight;

use crate::lwd;
use crate::net::parse_branch_id;
use crate::wallet::{clock, elapsed_ms, now_ms, Error, Wallet};
use rand::rngs::OsRng;
use zcash_client_sqlite::WalletDb;

/// A progress callback: `(fully scanned height, tip)` after every scanned chunk.
pub type OnChunk<'a> = &'a mut (dyn FnMut(u32, u32) + Send);

/// Chunking: cut a chunk once it holds this many Sapling outputs, or this many blocks.
pub const CHUNK_OUTPUTS: u32 = 1_000;
pub const DEFAULT_CHUNK_BLOCKS: u32 = 2_000;
/// Blocks to rewind below a mismatch, as `sync::run` does.
pub const REORG_REWIND: u32 = 10;
/// Refused rewinds answered from the birthday per sync, after which the refusal is returned: a
/// bound for a server whose chain keeps changing under the birthday (each one rescans from it).
pub const MAX_BIRTHDAY_REWINDS: u32 = 3;
/// The deepest reorg either node line accepts: `MAX_REORG_LENGTH = COINBASE_MATURITY - 1`
/// (ycash-dd `src/main.h:62`, ycash6 `src/main.h:66`), rounded up.
const MAX_REORG_DEPTH: u32 = 100;
/// `MAX_FUTURE_BLOCK_TIME_LOCAL` of both node lines (ycash-dd `src/chain.h:32`, ycash6
/// `src/chain.h:38`): a block more than this far ahead of the device's clock is not valid.
pub const MAX_FUTURE_BLOCK_TIME: i64 = 14_400;
/// The post-Blossom target spacing, seconds, on mainnet and testnet (ycash-dd
/// `src/consensus/params.h` `POST_BLOSSOM_POW_TARGET_SPACING`).
pub const TARGET_SPACING: i64 = 75;
/// Blocks the server's tip may be above the believed tip for a build: more, and the notes of the
/// transaction could stay held for good ([`Wallet::hold_unexpired`]).
pub const MAX_TIP_LEAD: u32 = 40;
/// Blocks a server's tip may be above the clock's bound ([`believed_tip`]).
pub const TIP_SLACK: u32 = 10;

/// The tip a sync uses for its decisions (scan queue, expiry of unmined transactions): the
/// server's `claimed` tip, at most what the clock allows since the last block received,
/// `anchor` = (height, time no later than the clock): `e + 3·√e + TIP_SLACK` blocks above it,
/// `e` = the elapsed time in target spacings (`spacing`, seconds). No anchor yet, or a spacing
/// of 0 (regtest, blocks at will): the claim.
pub fn believed_tip(claimed: u32, anchor: Option<(u32, i64)>, now: i64, spacing: i64) -> u32 {
    let Some((height, time)) = anchor else {
        return claimed;
    };
    if spacing <= 0 {
        return claimed;
    }
    let e = u32::try_from((now - time).max(0) / spacing).unwrap_or(u32::MAX);
    let bound = height
        .saturating_add(e)
        .saturating_add(e.isqrt().saturating_mul(3))
        .saturating_add(TIP_SLACK);
    claimed.min(bound)
}

/// The anchor after a received and scanned block `height` dated `time`: its time is the block's,
/// capped at the clock `now` and never before the old anchor's. It moves only when the elapsed
/// spacings between the two anchor times alone cover the height gained (no slack, no √ term), so
/// a server cannot move it closer to the clock than the chain could; else the old one stays.
pub fn advanced_anchor(
    old: Option<(u32, i64)>,
    height: u32,
    time: i64,
    now: i64,
    spacing: i64,
) -> Option<(u32, i64)> {
    let Some((h, t)) = old else {
        return Some((height, time.min(now)));
    };
    let t1 = time.min(now).max(t);
    if spacing <= 0 {
        return Some((height, t1));
    }
    let covered = u32::try_from((t1 - t) / spacing).unwrap_or(u32::MAX);
    if height > h && height - h <= covered {
        Some((height, t1))
    } else {
        Some((h, t))
    }
}

/// [`Wallet::hold_unexpired`]: release what the believed tip passed or what was mined, then
/// hold the rest.
const HOLD_UNEXPIRED: &str = "BEGIN IMMEDIATE;
CREATE TABLE IF NOT EXISTS ext_light_held (txid BLOB PRIMARY KEY, expiry INTEGER NOT NULL);
UPDATE transactions SET expiry_height =
    (SELECT h.expiry FROM ext_light_held h WHERE h.txid = transactions.txid)
  WHERE expiry_height = 0 AND txid IN (SELECT h.txid FROM ext_light_held h
    WHERE h.expiry <= :believed
       OR h.txid IN (SELECT txid FROM transactions WHERE mined_height IS NOT NULL));
DELETE FROM ext_light_held WHERE expiry <= :believed
  OR txid IN (SELECT txid FROM transactions WHERE mined_height IS NOT NULL);
INSERT OR REPLACE INTO ext_light_held (txid, expiry)
  SELECT txid, expiry_height FROM transactions
  WHERE mined_height IS NULL AND expiry_height > :believed;
UPDATE transactions SET expiry_height = 0
  WHERE mined_height IS NULL AND txid IN (SELECT txid FROM ext_light_held);
COMMIT;";

/// Seconds on the device's clock.
pub(crate) fn now_secs() -> i64 {
    (now_ms() / 1000.0) as i64
}

#[allow(non_snake_case)]
#[derive(Debug, Default, Serialize)]
pub struct SyncReport {
    pub tipHeight: u32,
    pub scannedHeight: Option<u32>,
    pub blocksScanned: u32,
    pub chunksScanned: u32,
    pub outputsScanned: u64,
    pub reorgs: u32,
    /// Reorgs whose rewind the store refused (no checkpoint at or below it, e.g. within
    /// [`REORG_REWIND`] blocks of the birthday), answered by rewinding to the block before the
    /// birthday and rescanning from there; also counted in `reorgs`.
    pub birthdayRewinds: u32,
    pub receivedNotes: u32,
    pub spentNotes: u32,
    pub downloadMillis: u128,
    pub scanMillis: u128,
    pub millis: u128,
    pub branchIdChecked: bool,
    /// The tip that ends holds ([`believed_tip`]); `tipHeight` is the server's.
    pub believedTipHeight: u32,
}

impl Wallet {
    /// One pass: tip, suggested ranges, stream + scan each, until nothing is left to scan.
    pub async fn sync(&mut self, chunk_blocks: u32) -> Result<SyncReport, Error> {
        self.sync_with(chunk_blocks, None).await
    }

    /// [`Wallet::sync`] reporting progress after each scanned chunk to `on_chunk` (the browser
    /// has no second connection or task to poll the store from; yew/web plan W0.5).
    pub async fn sync_with(
        &mut self,
        chunk_blocks: u32,
        mut on_chunk: Option<OnChunk<'_>>,
    ) -> Result<SyncReport, Error> {
        let started = now_ms();
        let mut report = SyncReport::default();
        self.account()?;
        let chunk_blocks = chunk_blocks.max(1);

        // X-F71: lightwalletd's GetLightdInfo reports the chaintip's branch id. We check our
        // parameters agree with the server at the tip, which catches a wrong --network or
        // --upgrades before any transaction is built with the wrong branch id.
        let info = lwd::info(&mut self.client).await?;
        if let Some(server_branch) = parse_branch_id(&info.consensus_branch_id) {
            let tip = BlockHeight::from_u32(u32::try_from(info.block_height).unwrap_or(0));
            let ours = self.params.branch_id_at(tip);
            if ours != server_branch {
                return Err(Error::Server(format!(
                    "branch id mismatch at height {tip}: lightwalletd says {:?} ({}), our parameters say {:?}; check --network/--upgrades",
                    server_branch, info.consensus_branch_id, ours
                )));
            }
            report.branchIdChecked = true;
        }
        // lightwalletd prints "main", "test" or "regtest".
        if info.chain_name != self.params.name().trim_end_matches("net") {
            return Err(Error::Server(format!(
                "lightwalletd serves chain {:?}, this wallet is {}",
                info.chain_name,
                self.params.name()
            )));
        }

        let (tip, believed) = self.server_tip().await?;
        report.tipHeight = u32::from(tip);
        self.hold_unexpired(believed)?;
        self.db.update_chain_tip(tip)?;

        'outer: loop {
            let ranges: Vec<ScanRange> = self
                .db
                .suggest_scan_ranges()?
                .into_iter()
                .filter(|r| r.priority() != ScanPriority::Ignored && !r.is_empty())
                .collect();
            let Some(range) = ranges.into_iter().next() else {
                break;
            };
            tracing::info!("scan range {range}");

            match self
                .scan_range(&range, chunk_blocks, &mut report, &mut on_chunk)
                .await?
            {
                RangeOutcome::Done => {}
                RangeOutcome::Reorg(at) => {
                    report.reorgs += 1;
                    if self.rewind_for_reorg(at, report.birthdayRewinds).await? == Rewind::Birthday
                    {
                        report.birthdayRewinds += 1;
                    }
                    // The rewind trimmed the scan queue, and the chain tip with it, to the rewound
                    // height: restore the tip so this pass rescans the new branch.
                    let (tip, believed) = self.server_tip().await?;
                    report.tipHeight = u32::from(tip);
                    self.hold_unexpired(believed)?;
                    self.db.update_chain_tip(tip)?;
                }
                RangeOutcome::HigherPriority => {}
            }
            self.clear_cache()?;
            continue 'outer;
        }

        report.scannedHeight = self
            .db
            .get_wallet_summary(crate::wallet::default_policy())?
            .map(|s| u32::from(s.fully_scanned_height()));
        // the anchor may have moved while scanning
        report.believedTipHeight = self.believed_of(report.tipHeight)?;
        self.hold_unexpired(report.believedTipHeight)?;
        report.millis = elapsed_ms(started);
        Ok(report)
    }

    /// Sets the spacing of [`believed_tip`] (0 = no bound), e.g. to bound a regtest in a test.
    #[doc(hidden)]
    pub fn set_tip_spacing(&mut self, spacing: i64) {
        self.tip_spacing = spacing;
    }

    /// The server's tip and that tip bounded by [`believed_tip`].
    pub(crate) async fn server_tip(&mut self) -> Result<(BlockHeight, u32), Error> {
        let claimed = u32::from(lwd::latest_height(&mut self.client).await?);
        let believed = self.believed_of(claimed)?;
        Ok((BlockHeight::from_u32(claimed), believed))
    }

    /// [`believed_tip`] of `claimed` from the stored anchor.
    pub(crate) fn believed_of(&mut self, claimed: u32) -> Result<u32, Error> {
        let mut anchor = self
            .cache
            .anchor()
            .map_err(|e| Error::Cache(e.to_string()))?;
        let now = now_secs();
        // The clock was set back after the anchor: its time is the clock's from now on, or the
        // bound would stay at anchor + slack until the clock passes it again.
        if let Some((h, t)) = anchor.filter(|&(_, t)| t > now) {
            tracing::warn!("anchor time {t} is after the clock {now}: set to the clock");
            self.cache
                .set_anchor(h, now)
                .map_err(|e| Error::Cache(e.to_string()))?;
            anchor = Some((h, now));
        }
        let tip = believed_tip(claimed, anchor, now, self.tip_spacing);
        if tip < claimed {
            tracing::warn!("server tip {claimed} not believed: above the clock's bound {tip}");
        }
        Ok(tip)
    }

    /// Only the believed tip ends a hold: an unmined transaction whose expiry height the believed
    /// tip has not passed keeps expiry height 0 (never) in the store, which reads the server's tip
    /// (scanning, sending); its height is kept in `ext_light_held` and put back once the believed
    /// tip passes it, or once it is mined.
    pub(crate) fn hold_unexpired(&mut self, believed: u32) -> Result<(), Error> {
        let path = self.data_dir.join("wallet.sqlite");
        // One connection per file in the browser: the store's is closed for this one.
        let spare = WalletDb::for_path(":memory:", self.params, clock(), OsRng)?;
        drop(std::mem::replace(&mut self.db, spare));
        // Never created here: a file that is gone stops the wallet, it is not replaced.
        let lost =
            |e: &dyn std::fmt::Display| Error::Init(format!("wallet file not reopened: {e}"));
        let conn = match rusqlite::Connection::open_with_flags(
            &path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_URI,
        ) {
            Ok(c) => c,
            Err(e) => {
                self.store_lost = true;
                return Err(lost(&e));
            }
        };
        let r = conn
            .busy_timeout(std::time::Duration::from_secs(10))
            .and_then(|_| {
                conn.execute_batch(&HOLD_UNEXPIRED.replace(":believed", &believed.to_string()))
            });
        drop(conn);
        match WalletDb::for_path(crate::wallet::path_str(&path), self.params, clock(), OsRng) {
            Ok(db) => self.db = db,
            Err(e) => {
                self.store_lost = true;
                return Err(lost(&e));
            }
        }
        r.map_err(|e| Error::Cache(e.to_string()))
    }

    /// Rewinds the store for a reorg detected at `at`: to the latest checkpoint at or below
    /// `at - REORG_REWIND`, as `sync::run` does. The store refuses (`RequestedRewindInvalid`) when
    /// it has no such checkpoint among the blocks it scanned, which start at the birthday and are
    /// checkpointed only where they hold a note commitment: every reorg within ten blocks of the
    /// birthday (a new or freshly restored wallet's first blocks), and any reorg on a chain with no
    /// Sapling output between the birthday and the rewind height. Without an answer the sync
    /// would fail at that refusal on this and every later call (YEW Z-9).
    ///
    /// The answer is the block before the birthday, where scanning starts anyway (no note of this
    /// account predates it): the store is truncated to the chain state the server reports for that
    /// height (`GetTreeState`), not the one saved at import, so it is right even when the reorg
    /// replaced the birthday block itself. Only the refusal is handled this way, and at most
    /// `MAX_BIRTHDAY_REWINDS` times per sync (`done` so far); any other error is returned.
    pub(crate) async fn rewind_for_reorg(
        &mut self,
        at: BlockHeight,
        done: u32,
    ) -> Result<Rewind, Error> {
        let rewind = at.saturating_sub(REORG_REWIND);
        tracing::warn!("chain reorg at {at}, rewinding to checkpoint {rewind}");
        match self.db.truncate_to_height(rewind) {
            Ok(_) => Ok(Rewind::Checkpoint),
            Err(SqliteClientError::RequestedRewindInvalid {
                safe_rewind_height,
                requested_height,
            }) if done < MAX_BIRTHDAY_REWINDS => {
                let birthday = self.db.get_account_birthday(self.account()?)?;
                let below = birthday - 1;
                tracing::warn!(
                    "rewind to {requested_height} refused (oldest checkpoint {safe_rewind_height:?}); rewinding to {below}, the block before the birthday"
                );
                let state = self.chain_state_at(below).await?;
                match self.db.truncate_to_chain_state(state) {
                    Ok(()) => {}
                    // The branch also replaced note commitments below the birthday, so the
                    // server's frontier there conflicts with the leaves saved at import. Go to
                    // a height below any reorg the node accepts (MAX_REORG_LENGTH), whose
                    // frontier both chains share, and drop every leaf after it. One
                    // transaction: the store either keeps its old state or has the new one.
                    // Scanning still starts at the birthday, from the server's state there.
                    Err(SqliteClientError::CommitmentTree(e)) => {
                        let deeper = below.saturating_sub(MAX_REORG_DEPTH);
                        tracing::warn!(
                            "the tree state at {below} changed ({e}); rewinding the tree to {deeper}"
                        );
                        let state = self.chain_state_at(deeper).await?;
                        self.db.transactionally(|wdb| {
                            wdb.truncate_to_chain_state(state)?;
                            wdb.with_sapling_tree_mut(|tree| {
                                tree.truncate_to_checkpoint(&deeper)?;
                                Ok::<_, SqliteClientError>(())
                            })
                        })?;
                    }
                    Err(e) => return Err(e.into()),
                }
                Ok(Rewind::Birthday)
            }
            Err(e) => Err(e.into()),
        }
    }

    /// Streams `range` from lightwalletd in a producer task, chunking by outputs/blocks, and scans
    /// each chunk as it lands. Stops early on a reorg or when scanning raised a higher-priority range.
    async fn scan_range(
        &mut self,
        range: &ScanRange,
        chunk_blocks: u32,
        report: &mut SyncReport,
        on_chunk: &mut Option<OnChunk<'_>>,
    ) -> Result<RangeOutcome, Error> {
        let start = range.block_range().start;
        let end = range.block_range().end - 1;

        // The checkpoint: the chain state at the block before the range (one GetTreeState call).
        let t0 = now_ms();
        let mut prior: ChainState = self.chain_state_at(start - 1).await?;
        report.downloadMillis += elapsed_ms(t0);

        // Reorg by checkpoint, before any scanning: does the wallet's stored hash for start-1
        // still match what the server says? (The scanner re-checks prev_hash per block.)
        if let Some(stored) = self.db.get_block_hash(start - 1)? {
            if stored != prior.block_hash() {
                return Ok(RangeOutcome::Reorg(start - 1));
            }
        }

        let (tx, mut rx) = mpsc::channel::<Result<Vec<CompactBlock>, lwd::Error>>(2);
        let mut client = self.client.clone();
        let producer = spawn_producer(async move {
            let mut stream = match lwd::block_stream(&mut client, start, end).await {
                Ok(s) => s,
                Err(e) => {
                    let _ = tx.send(Err(e)).await;
                    return;
                }
            };
            let mut chunk: Vec<CompactBlock> = Vec::new();
            let mut outputs = 0u32;
            while let Some(item) = stream.next().await {
                match item {
                    Ok(block) => {
                        outputs += block
                            .vtx
                            .iter()
                            .map(|t| t.outputs.len() as u32)
                            .sum::<u32>();
                        chunk.push(block);
                        if outputs >= CHUNK_OUTPUTS || chunk.len() as u32 >= chunk_blocks {
                            if tx.send(Ok(std::mem::take(&mut chunk))).await.is_err() {
                                return;
                            }
                            outputs = 0;
                        }
                    }
                    Err(status) => {
                        let _ = tx.send(Err(status.into())).await;
                        return;
                    }
                }
            }
            if !chunk.is_empty() {
                let _ = tx.send(Ok(chunk)).await;
            }
        });

        let mut outcome = RangeOutcome::Done;
        let mut expected = start;
        while let Some(item) = rx.recv().await {
            let blocks = item?;
            let Some(first) = blocks.first() else {
                continue;
            };
            if first.height() != expected {
                producer.abort();
                return Err(Error::Server(format!(
                    "block stream jumped from {expected} to {}",
                    first.height()
                )));
            }
            if first.prev_hash() != prior.block_hash() {
                outcome = RangeOutcome::Reorg(first.height());
                break;
            }
            let now = now_secs();
            if let Some(b) = blocks
                .iter()
                .find(|b| i64::from(b.time) > now + MAX_FUTURE_BLOCK_TIME)
            {
                producer.abort();
                return Err(Error::Server(format!(
                    "block {} is dated {}, more than {MAX_FUTURE_BLOCK_TIME} s after this device's clock",
                    b.height(),
                    b.time
                )));
            }
            let last = blocks
                .last()
                .map(|b| (u32::from(b.height()), i64::from(b.time)));
            let t1 = now_ms();
            let (next_state, summary) = match self.scan_chunk(blocks, &prior) {
                Ok(ok) => ok,
                Err(ChainError::Scan(err)) if err.is_continuity_error() => {
                    outcome = RangeOutcome::Reorg(err.at_height());
                    break;
                }
                Err(e) => {
                    producer.abort();
                    return Err(e.into());
                }
            };
            if let Some((h, t)) = last {
                let old = self
                    .cache
                    .anchor()
                    .map_err(|e| Error::Cache(e.to_string()))?;
                if let Some((h, t)) = advanced_anchor(old, h, t, now, self.tip_spacing) {
                    if old != Some((h, t)) {
                        self.cache
                            .set_anchor(h, t)
                            .map_err(|e| Error::Cache(e.to_string()))?;
                    }
                }
            }
            report.scanMillis += elapsed_ms(t1);
            report.blocksScanned += summary.blocks;
            report.outputsScanned += u64::from(summary.outputs);
            report.chunksScanned += 1;
            report.receivedNotes += summary.received;
            report.spentNotes += summary.spent;
            expected = next_state.block_height() + 1;
            prior = next_state;
            if let Some(f) = on_chunk.as_mut() {
                f(u32::from(expected) - 1, report.tipHeight);
            }

            // A found note may have raised a Verify/FoundNote range above this one: let the
            // outer loop re-ask for ranges.
            if let Some(top) = self.db.suggest_scan_ranges()?.first() {
                if top.priority() > range.priority() {
                    outcome = RangeOutcome::HigherPriority;
                    break;
                }
            }
        }
        producer.abort();
        Ok(outcome)
    }

    /// Attaches the synthesized tree sizes, caches the chunk, scans it, and returns the chain
    /// state at its last block (the next chunk's checkpoint) with counts.
    fn scan_chunk(
        &mut self,
        mut blocks: Vec<CompactBlock>,
        prior: &ChainState,
    ) -> Result<(ChainState, ChunkSummary), ChainError<SqliteClientError, SqliteClientError>> {
        let start = blocks[0].height();
        let mut size = prior.final_sapling_tree().tree_size();
        let mut outputs_total = 0u32;
        for block in &mut blocks {
            let outputs: u32 = block.vtx.iter().map(|tx| tx.outputs.len() as u32).sum();
            size += u64::from(outputs);
            outputs_total += outputs;
            // The sizes come from the lightwalletd's tree state and blocks: a size past u32 is the
            // server's error, not a reason to panic.
            let sapling_commitment_tree_size =
                u32::try_from(size).map_err(|_| bad_cmu(block.height()))?;
            block.chain_metadata = Some(ChainMetadata {
                sapling_commitment_tree_size,
                orchard_commitment_tree_size: 0,
            });
        }
        self.cache
            .insert(&blocks)
            .map_err(|e| ChainError::BlockSource(e.into()))?;
        let last_height = blocks.last().expect("non-empty").height();

        let summary = scan_cached_blocks(
            &self.params,
            &self.cache,
            &mut self.db,
            start,
            prior,
            blocks.len(),
        )?;
        let _ = self.clear_cache();

        // The next checkpoint is computed locally: the prior frontier plus this chunk's note
        // commitments, in block order. No further GetTreeState round trip.
        let mut frontier = prior.final_sapling_tree().clone();
        for block in &blocks {
            for tx in &block.vtx {
                for out in &tx.outputs {
                    let cmu = sapling::note::ExtractedNoteCommitment::from_bytes(
                        out.cmu
                            .as_slice()
                            .try_into()
                            .map_err(|_| bad_cmu(block.height()))?,
                    );
                    let cmu = Option::from(cmu).ok_or_else(|| bad_cmu(block.height()))?;
                    frontier.append(sapling::Node::from_cmu(&cmu));
                }
            }
        }
        let last = blocks.last().expect("non-empty");
        let next_state = ChainState::new(last_height, last.hash(), frontier);
        tracing::info!(
            "scanned {start}..={last_height} ({} blocks, {outputs_total} outputs) received {} spent {}",
            blocks.len(),
            summary.received_sapling_note_count(),
            summary.spent_sapling_note_count()
        );
        Ok((
            next_state,
            ChunkSummary {
                blocks: blocks.len() as u32,
                outputs: outputs_total,
                received: summary.received_sapling_note_count() as u32,
                spent: summary.spent_sapling_note_count() as u32,
            },
        ))
    }

    /// Drops every cached compact block (they are re-fetched on demand; keeping them is waste).
    pub(crate) fn clear_cache(&mut self) -> Result<(), Error> {
        self.cache
            .truncate()
            .map_err(|e| Error::Cache(e.to_string()))
    }
}

struct ChunkSummary {
    blocks: u32,
    outputs: u32,
    received: u32,
    spent: u32,
}

/// The download task beside the scan: a tokio task natively, a browser microtask on wasm32
/// (`wasm-bindgen-futures`; the gRPC-web client is `!Send`, and there is no tokio runtime).
#[cfg(not(target_arch = "wasm32"))]
fn spawn_producer(fut: impl std::future::Future<Output = ()> + Send + 'static) -> Producer {
    tokio::spawn(fut)
}
#[cfg(not(target_arch = "wasm32"))]
type Producer = tokio::task::JoinHandle<()>;

#[cfg(target_arch = "wasm32")]
fn spawn_producer(fut: impl std::future::Future<Output = ()> + 'static) -> Producer {
    wasm_bindgen_futures::spawn_local(fut);
    Producer
}
/// A spawned browser task cannot be aborted; dropping the receiver ends it at its next send.
#[cfg(target_arch = "wasm32")]
struct Producer;
#[cfg(target_arch = "wasm32")]
impl Producer {
    fn abort(&self) {}
}

fn bad_cmu(height: BlockHeight) -> ChainError<SqliteClientError, SqliteClientError> {
    ChainError::Scan(zcash_client_backend::scanning::ScanError::TreeSizeInvalid {
        protocol: zcash_protocol::ShieldedProtocol::Sapling,
        at_height: height,
    })
}

/// How [`Wallet::rewind_for_reorg`] rewound.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Rewind {
    /// To a checkpoint at or below `at - REORG_REWIND`.
    Checkpoint,
    /// To the block before the birthday, the store having refused the checkpoint rewind.
    Birthday,
}

enum RangeOutcome {
    Done,
    Reorg(BlockHeight),
    HigherPriority,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::fake_lwd::{self, Chain, Fake};
    use crate::wallet::{Options, Wallet};
    use crate::YcashNetwork;

    const BIRTHDAY: u32 = 101;

    /// A wallet over the fake with a fresh key born at `BIRTHDAY`, synced to `tip` of a chain with
    /// a Sapling output at each of `outputs`.
    async fn synced(name: &str, tip: u64, outputs: &[u64]) -> (Fake, Wallet, std::path::PathBuf) {
        synced_from(name, BIRTHDAY, tip, outputs).await
    }

    async fn synced_from(
        name: &str,
        birthday: u32,
        tip: u64,
        outputs: &[u64],
    ) -> (Fake, Wallet, std::path::PathBuf) {
        let (fake, channel, _) = fake_lwd::start(true).await;
        let mut chain = Chain::new(tip);
        chain.outputs.extend(outputs);
        fake.set_chain(chain);
        let dir = fake_lwd::temp_data_dir(name);
        let mut w = Wallet::open(Options {
            channel: Some(channel),
            ..Options::new(&dir, "fake", YcashNetwork::devnet_regtest())
        })
        .await
        .expect("open");
        let extsk = sapling::zip32::ExtendedSpendingKey::master(&[7; 32]);
        w.register_key(extsk, Some(birthday)).await.expect("key");
        let r = w.sync(DEFAULT_CHUNK_BLOCKS).await.expect("first sync");
        assert_eq!(r.scannedHeight, Some(tip as u32));
        assert_eq!((r.reorgs, r.birthdayRewinds), (0, 0));
        (fake, w, dir)
    }

    fn stored_hash(w: &Wallet, h: u64) -> Option<[u8; 32]> {
        w.db.get_block_hash(BlockHeight::from_u32(h as u32))
            .expect("read")
            .map(|b| b.0)
    }

    /// After a sync: every block from the birthday to the tip is the served chain's. (The scanner
    /// checks each chunk's Sapling tree size against its checkpoint, so a wrong tree state at the
    /// rewind would have failed the sync.)
    async fn assert_on_chain(fake: &Fake, w: &mut Wallet) {
        let chain = fake.chain().expect("chain");
        for h in u64::from(BIRTHDAY)..=chain.tip {
            assert_eq!(stored_hash(w, h), Some(chain.hash(h)), "block {h}");
        }
        let top = w.db.get_max_height_hash().expect("max height");
        assert_eq!(top.map(|(h, _)| u64::from(u32::from(h))), Some(chain.tip));
    }

    async fn cleanup(w: Wallet, dir: std::path::PathBuf) {
        drop(w);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_tip_is_bounded_by_the_clock_since_the_last_block() {
        let now = 1_800_000_000;
        assert_eq!(
            believed_tip(500, None, now, TARGET_SPACING),
            500,
            "no anchor"
        );
        assert_eq!(
            believed_tip(500, Some((100, now)), now, 0),
            500,
            "no spacing"
        );
        assert_eq!(
            believed_tip(500, Some((100, now)), now, TARGET_SPACING),
            110
        );
        // an hour: 48 spacings, 3 * 6 + 10 more
        assert_eq!(
            believed_tip(500, Some((100, now - 3_600)), now, TARGET_SPACING),
            176
        );
        assert_eq!(
            believed_tip(150, Some((100, now - 3_600)), now, TARGET_SPACING),
            150
        );
        // an anchor time after the clock (set back since) counts as now
        assert_eq!(
            believed_tip(500, Some((100, now + 900)), now, TARGET_SPACING),
            110
        );
    }

    /// A server tip above the clock's bound is not believed: the store's tip (the height its
    /// expiry of unmined transactions reads) stops at the bound.
    #[tokio::test]
    async fn a_server_tip_above_the_clock_bound_is_not_believed() {
        let (fake, mut w, dir) = synced("tip-bound", 140, &[]).await;
        let now = u32::try_from(now_secs()).unwrap();
        fake.with_chain(|c| c.time_base = now - 140);
        // re-read 141.. with recent times: the anchor is block 141 at about now
        fake.with_chain(|c| c.tip = 141);
        w.sync(DEFAULT_CHUNK_BLOCKS).await.expect("sync");
        w.set_tip_spacing(TARGET_SPACING);
        fake.with_chain(|c| c.tip = 10_000);
        let r = w.sync(DEFAULT_CHUNK_BLOCKS).await.expect("sync");
        assert_eq!(r.believedTipHeight, 141 + TIP_SLACK, "{r:?}");
        assert_eq!(r.tipHeight, 10_000);
        cleanup(w, dir).await;
    }

    #[test]
    fn the_anchor_moves_only_as_far_as_the_clock_covers() {
        let now = 1_800_000_000;
        let a = Some((100, now - 750));
        // ten spacings since: ten blocks move it
        assert_eq!(
            advanced_anchor(a, 110, now, now, TARGET_SPACING),
            Some((110, now))
        );
        // eleven do not
        assert_eq!(advanced_anchor(a, 111, now, now, TARGET_SPACING), a);
        // a block dated after the clock counts at the clock
        assert_eq!(
            advanced_anchor(a, 105, now + 5_000, now, TARGET_SPACING),
            Some((105, now))
        );
        // a block dated before the anchor never sets its time back (and covers nothing)
        assert_eq!(advanced_anchor(a, 101, now - 9_000, now, TARGET_SPACING), a);
        assert_eq!(
            advanced_anchor(Some((100, now)), 100, now - 9_000, now, 0),
            Some((100, now))
        );
        // the first one: capped at the clock
        assert_eq!(
            advanced_anchor(None, 7, now + 50, now, TARGET_SPACING),
            Some((7, now))
        );
    }

    /// Back-to-back syncs against a server claiming far ahead, with fresh or old-dated blocks:
    /// the tip stays at the first bound.
    #[tokio::test]
    async fn repeated_syncs_against_a_lying_server_stay_bounded() {
        for (name, old) in [("tip-repeat", false), ("tip-repeat-old", true)] {
            let (fake, mut w, dir) = synced(name, 140, &[]).await;
            let now = u32::try_from(now_secs()).unwrap();
            fake.with_chain(|c| {
                c.time_base = now - 140;
                c.tip = 141;
            });
            w.sync(DEFAULT_CHUNK_BLOCKS).await.expect("sync");
            w.set_tip_spacing(TARGET_SPACING);
            unmined(&w, 1, 160);
            fake.with_chain(|c| {
                c.tip = 10_000;
                if old {
                    c.time_base = 1_000_000_000;
                }
            });
            for i in 0..6 {
                let r = w.sync(DEFAULT_CHUNK_BLOCKS).await.expect("sync");
                assert_eq!(
                    r.believedTipHeight,
                    141 + TIP_SLACK,
                    "{name} sync {i}: {r:?}"
                );
                assert_eq!(held(&w, 1), Some(0), "{name} sync {i}");
            }
            cleanup(w, dir).await;
        }
    }

    /// The pass after a reorg is bounded too.
    #[tokio::test]
    async fn the_tip_after_a_reorg_is_bounded() {
        let (fake, mut w, dir) = synced("tip-reorg", 140, &[110, 120, 128, 137]).await;
        let now = u32::try_from(now_secs()).unwrap();
        fake.with_chain(|c| {
            c.time_base = now - 140;
            c.tip = 141;
        });
        w.sync(DEFAULT_CHUNK_BLOCKS).await.expect("sync");
        w.set_tip_spacing(TARGET_SPACING);
        unmined(&w, 1, 160);
        fake.with_chain(|c| c.fork(136, 10_000));
        let r = w.sync(DEFAULT_CHUNK_BLOCKS).await.expect("sync");
        assert_eq!(r.reorgs, 1, "{r:?}");
        assert_eq!(r.believedTipHeight, 141 + TIP_SLACK, "{r:?}");
        assert_eq!(held(&w, 1), Some(0));
        cleanup(w, dir).await;
    }

    /// A clock set back after the anchor does not hold the wallet at anchor + slack: the anchor's
    /// time becomes the clock's.
    #[tokio::test]
    async fn a_clock_set_back_after_the_anchor_does_not_hold_the_tip() {
        let (fake, mut w, dir) = synced("tip-clock-back", 140, &[]).await;
        w.set_tip_spacing(TARGET_SPACING);
        let now = now_secs();
        w.cache.set_anchor(140, now + 86_400).expect("anchor");
        fake.with_chain(|c| c.tip = 145);
        w.sync(DEFAULT_CHUNK_BLOCKS).await.expect("sync");
        let (h, t) = w.cache.anchor().expect("read").expect("anchor");
        assert!(t <= now_secs(), "anchor time {t} after the clock");
        // an hour later by the anchor: the bound is open again
        w.cache.set_anchor(h, now - 3_600).expect("anchor");
        fake.with_chain(|c| c.tip = 180);
        let r = w.sync(DEFAULT_CHUNK_BLOCKS).await.expect("sync");
        assert_eq!(r.believedTipHeight, 180);
        cleanup(w, dir).await;
    }

    /// An unmined transaction (txid `[n; 32]`) with expiry height `expiry`.
    fn unmined(w: &Wallet, n: u8, expiry: u32) {
        let c = rusqlite::Connection::open(w.data_dir.join("wallet.sqlite")).expect("open");
        c.execute(
            "INSERT INTO transactions (txid, expiry_height, min_observed_height) VALUES (?1, ?2, 1)",
            rusqlite::params![vec![n; 32], expiry],
        )
        .expect("insert");
    }

    /// Its expiry height in the store (0 = held).
    fn held(w: &Wallet, n: u8) -> Option<u32> {
        let c = rusqlite::Connection::open(w.data_dir.join("wallet.sqlite")).expect("open");
        c.query_row(
            "SELECT expiry_height FROM transactions WHERE txid = ?1",
            [vec![n; 32]],
            |r| r.get(0),
        )
        .ok()
    }

    /// An honest chain running ahead (200 blocks in 2 h): sending stays possible on every sync
    /// (the store is at the server's tip), and a hold ends only at the believed tip.
    #[tokio::test]
    async fn a_fast_honest_chain_allows_sends_and_ends_holds_by_the_believed_tip() {
        let (fake, mut w, dir) = synced("tip-fast", 140, &[]).await;
        let now = u32::try_from(now_secs()).unwrap();
        // block 140 two hours ago, then one every 36 s
        let step = 36;
        fake.with_chain(|c| {
            c.time_step = step;
            c.time_base = now - 7_200 - 140 * step;
            c.tip = 141;
        });
        w.sync(DEFAULT_CHUNK_BLOCKS).await.expect("sync");
        w.set_tip_spacing(TARGET_SPACING);
        unmined(&w, 1, 190);
        unmined(&w, 2, 150);
        for tip in [200, 260, 340] {
            fake.with_chain(|c| c.tip = tip);
            let r = w.sync(DEFAULT_CHUNK_BLOCKS).await.expect("sync");
            assert_eq!(r.tipHeight, tip as u32);
            let s = w.status(1).await.expect("status");
            assert!(s.synced, "tip {tip}: {r:?}");
            let b = r.believedTipHeight;
            assert_eq!(
                held(&w, 1),
                Some(if b >= 190 { 190 } else { 0 }),
                "tip {tip}: {r:?}"
            );
            assert_eq!(
                held(&w, 2),
                Some(if b >= 150 { 150 } else { 0 }),
                "tip {tip}: {r:?}"
            );
        }
        cleanup(w, dir).await;
    }

    /// A hold ends exactly when the believed tip reaches the expiry height, not a block before.
    #[tokio::test]
    async fn a_hold_ends_at_its_expiry_height_and_not_before() {
        let (_fake, mut w, dir) = synced("hold-edge", 104, &[]).await;
        // a transaction first seen at each believed tip, and one held since the first
        unmined(&w, 9, 150);
        for (n, b) in [(1u8, 140), (2, 145), (3, 149)] {
            unmined(&w, n, 150);
            w.hold_unexpired(b).expect("hold");
            assert_eq!(held(&w, n), Some(0), "believed {b}");
            assert_eq!(held(&w, 9), Some(0), "believed {b}");
        }
        w.hold_unexpired(150).expect("hold");
        for n in [1, 2, 3, 9] {
            assert_eq!(held(&w, n), Some(150), "tx {n}");
        }
        cleanup(w, dir).await;
    }

    /// The anchor moves while scanning: the hold at the end of a sync reads the tip believed then.
    #[tokio::test]
    async fn the_hold_at_the_end_of_a_sync_uses_the_moved_anchor() {
        let (fake, mut w, dir) = synced("hold-end", 140, &[]).await;
        let now = now_secs();
        w.set_tip_spacing(TARGET_SPACING);
        w.cache.set_anchor(140, now - 7_200).expect("anchor");
        // one block per spacing from the anchor: blocks after the clock count at the clock
        let base = u32::try_from(now - 7_200 - 140 * 75).unwrap();
        fake.with_chain(|c| {
            c.time_step = 75;
            c.time_base = base;
            c.tip = 275;
        });
        unmined(&w, 1, 260);
        let r = w.sync(10).await.expect("sync");
        assert!(r.believedTipHeight < 260, "{r:?}");
        assert_eq!(held(&w, 1), Some(0), "{r:?}");
        cleanup(w, dir).await;
    }

    /// The hold step never continues on an empty store: a wallet file that is gone stops it.
    #[tokio::test]
    async fn a_wallet_file_that_cannot_be_reopened_stops_the_wallet() {
        let (_fake, mut w, dir) = synced("hold-lost", 104, &[]).await;
        let file = w.data_dir.join("wallet.sqlite");
        std::fs::rename(&file, w.data_dir.join("moved.sqlite")).expect("move");
        assert!(matches!(w.hold_unexpired(100), Err(Error::Init(_))));
        assert!(!file.exists(), "not created again");
        assert!(matches!(w.account(), Err(Error::Init(_))));
        assert!(w.sync(DEFAULT_CHUNK_BLOCKS).await.is_err());
        cleanup(w, dir).await;
    }

    /// No transaction is built while the server's tip is more than `MAX_TIP_LEAD` above the
    /// believed one.
    #[tokio::test]
    async fn no_build_while_the_server_tip_leads_the_believed_one() {
        let (fake, mut w, dir) = synced("build-lead", 140, &[]).await;
        let now = u32::try_from(now_secs()).unwrap();
        fake.with_chain(|c| {
            c.time_base = now - 140;
            c.tip = 141;
        });
        w.sync(DEFAULT_CHUNK_BLOCKS).await.expect("sync");
        w.set_tip_spacing(TARGET_SPACING);
        fake.with_chain(|c| c.tip = u64::from(141 + TIP_SLACK + MAX_TIP_LEAD + 1));
        w.sync(DEFAULT_CHUNK_BLOCKS).await.expect("sync");
        let req: crate::wallet::BuildRequest =
            serde_json::from_value(serde_json::json!({"to": "x", "amountZat": 1})).expect("req");
        match w.build(&req).await {
            Err(Error::Server(m)) => assert!(m.contains("believed"), "{m}"),
            other => panic!("expected a refusal, got {:?}", other.map(|_| ())),
        }
        // within the lead: not refused for it
        fake.with_chain(|c| c.tip = u64::from(141 + TIP_SLACK + MAX_TIP_LEAD));
        w.sync(DEFAULT_CHUNK_BLOCKS).await.expect("sync");
        if let Err(Error::Server(m)) = w.build(&req).await {
            assert!(!m.contains("believed"), "{m}");
        }
        cleanup(w, dir).await;
    }

    /// A block dated more than `MAX_FUTURE_BLOCK_TIME` after the device's clock is refused.
    #[tokio::test]
    async fn a_block_dated_after_the_clock_is_refused() {
        let (fake, mut w, dir) = synced("tip-future", 104, &[]).await;
        let later = u32::try_from(now_secs() + MAX_FUTURE_BLOCK_TIME + 600).unwrap();
        fake.with_chain(|c| {
            c.time_base = later;
            c.tip = 110;
        });
        match w.sync(DEFAULT_CHUNK_BLOCKS).await {
            Err(Error::Server(m)) => assert!(m.contains("dated"), "{m}"),
            other => panic!("expected a refusal, got {other:?}"),
        }
        cleanup(w, dir).await;
    }

    /// YEW Z-9: a reorg within ten blocks of the birthday replacing the block that holds a
    /// receipt (102). The checkpoint rewind (105 - 10 = 95) lies below the store's oldest
    /// checkpoint (102, the only block with a note commitment) and is refused; the sync rewinds to
    /// 100 with the server's tree state and scans the new branch instead of failing on this and
    /// every later call.
    #[tokio::test]
    async fn a_reorg_near_the_birthday_rewinds_to_the_birthday() {
        let (fake, mut w, dir) = synced("rewind-near", 105, &[102]).await;
        fake.with_chain(|c| c.fork(102, 106));
        fake.tree_states.lock().unwrap().clear();

        let r = w.sync(DEFAULT_CHUNK_BLOCKS).await.expect("syncs through");
        assert_eq!(r.scannedHeight, Some(106));
        assert_eq!((r.reorgs, r.birthdayRewinds), (1, 1), "{r:?}");
        assert_eq!(r.blocksScanned, 6, "rescanned from the birthday: {r:?}");
        assert!(
            fake.tree_states
                .lock()
                .unwrap()
                .contains(&u64::from(BIRTHDAY - 1)),
            "the birthday's chain state comes from the server"
        );
        assert_on_chain(&fake, &mut w).await;

        // The next reorg near the birthday is answered the same way, not refused for good.
        fake.with_chain(|c| c.fork(104, 107));
        let r = w.sync(DEFAULT_CHUNK_BLOCKS).await.expect("again");
        assert_eq!((r.scannedHeight, r.birthdayRewinds), (Some(107), 1));
        assert_on_chain(&fake, &mut w).await;
        let r = w.sync(DEFAULT_CHUNK_BLOCKS).await.expect("quiet");
        assert_eq!((r.reorgs, r.blocksScanned), (0, 0));
        cleanup(w, dir).await;
    }

    /// A deeper branch: one replacing the birthday block itself, and one forking below the
    /// birthday. The rewind uses the server's current state for the block before the birthday,
    /// not the one saved at import.
    #[tokio::test]
    async fn a_branch_replacing_the_birthday_block_or_below_syncs_through() {
        for (name, from, outputs) in [
            ("rewind-at", u64::from(BIRTHDAY), &[103][..]),
            ("rewind-below", 97, &[103][..]),
            // The branch also replaces a note commitment below the birthday: the tree state at
            // the block before the birthday changes, and the rewind takes the server's.
            ("rewind-below-tree", 97, &[98, 103][..]),
        ] {
            let (fake, mut w, dir) = synced(name, 104, outputs).await;
            fake.with_chain(|c| c.fork(from, 109));
            let r = w.sync(DEFAULT_CHUNK_BLOCKS).await.expect("syncs through");
            assert_eq!(r.scannedHeight, Some(109), "{name}");
            assert_eq!(r.birthdayRewinds, 1, "{name}: {r:?}");
            assert_on_chain(&fake, &mut w).await;
            cleanup(w, dir).await;
        }
    }

    /// Far from the birthday, with a checkpoint (a block with a note commitment) at or below the
    /// rewind height, the checkpoint rewind is accepted as before: no rescan from the birthday.
    #[tokio::test]
    async fn a_reorg_far_from_the_birthday_uses_the_checkpoint() {
        let (fake, mut w, dir) = synced("rewind-far", 140, &[110, 120, 128, 137]).await;
        fake.with_chain(|c| c.fork(136, 141));
        fake.tree_states.lock().unwrap().clear();
        let r = w.sync(DEFAULT_CHUNK_BLOCKS).await.expect("sync");
        assert_eq!(r.scannedHeight, Some(141));
        assert_eq!((r.reorgs, r.birthdayRewinds), (1, 0), "{r:?}");
        assert!(!fake
            .tree_states
            .lock()
            .unwrap()
            .contains(&u64::from(BIRTHDAY - 1)));
        // 140 - 10 = 130 lands on the checkpoint at 128: 129..=141 rescanned.
        assert_eq!(r.blocksScanned, 13, "{r:?}");
        assert_on_chain(&fake, &mut w).await;
        cleanup(w, dir).await;
    }

    /// The refusal is not only "within ten blocks of the birthday": the store checkpoints only
    /// blocks with note commitments, so with no Sapling output between the birthday and the
    /// rewind height (common on a quiet chain) it refuses too, and the same answer applies.
    #[tokio::test]
    async fn a_reorg_with_no_checkpoint_below_rewinds_to_the_birthday() {
        let (fake, mut w, dir) = synced("rewind-quiet", 140, &[]).await;
        fake.with_chain(|c| c.fork(136, 141));
        let r = w.sync(DEFAULT_CHUNK_BLOCKS).await.expect("sync");
        assert_eq!(r.scannedHeight, Some(141));
        assert_eq!((r.reorgs, r.birthdayRewinds), (1, 1), "{r:?}");
        assert_eq!(r.blocksScanned, 41, "{r:?}");
        assert_on_chain(&fake, &mut w).await;
        cleanup(w, dir).await;
    }

    /// The same, on a chain whose tree is not empty below the reorg: the stale leaf at 298 goes,
    /// the shared ones (150, 250) stay, and the new branch's 298 and 303 are scanned on top.
    #[tokio::test]
    async fn a_branch_replacing_a_commitment_below_the_birthday_keeps_the_shared_tree() {
        let (fake, mut w, dir) = synced_from("rewind-deep", 301, 304, &[150, 250, 298, 303]).await;
        fake.with_chain(|c| c.fork(297, 306));
        let r = w.sync(DEFAULT_CHUNK_BLOCKS).await.expect("syncs through");
        assert_eq!(
            (r.scannedHeight, r.birthdayRewinds),
            (Some(306), 1),
            "{r:?}"
        );
        let asked = fake.tree_states.lock().unwrap().clone();
        assert!(
            asked.contains(&300) && asked.contains(&200),
            "300 conflicted, so the tree went to 300 - 100: {asked:?}"
        );
        let chain = fake.chain().expect("chain");
        for h in 301..=306 {
            assert_eq!(stored_hash(&w, h), Some(chain.hash(h)), "block {h}");
        }
        // The next block's output lands at the right position: scanning checks the tree size.
        fake.with_chain(|c| {
            c.outputs.insert(307);
            c.tip = 307;
        });
        let r = w.sync(DEFAULT_CHUNK_BLOCKS).await.expect("next block");
        assert_eq!((r.scannedHeight, r.reorgs), (Some(307), 0));
        cleanup(w, dir).await;
    }

    /// The birthday answer is bounded per sync; past the bound the refusal is returned as is.
    #[tokio::test]
    async fn birthday_rewinds_are_bounded() {
        let (fake, mut w, dir) = synced("rewind-bound", 105, &[102]).await;
        let at = BlockHeight::from_u32(105);
        match w.rewind_for_reorg(at, MAX_BIRTHDAY_REWINDS).await {
            Err(Error::Wallet(SqliteClientError::RequestedRewindInvalid {
                requested_height,
                ..
            })) => assert_eq!(u32::from(requested_height), 95),
            other => panic!("expected the refusal, got {other:?}"),
        }
        assert_eq!(stored_hash(&w, 105), Some(fake.chain().unwrap().hash(105)));
        assert_eq!(
            w.rewind_for_reorg(at, MAX_BIRTHDAY_REWINDS - 1)
                .await
                .expect("within the bound"),
            Rewind::Birthday
        );
        assert_eq!(
            stored_hash(&w, u64::from(BIRTHDAY)),
            None,
            "truncated to 100"
        );
        cleanup(w, dir).await;
    }
}
