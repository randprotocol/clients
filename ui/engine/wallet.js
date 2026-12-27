// Scan, send and faucet — the orchestration of design spec §3.2, mirroring the fullnode's
// `randprotocol_client::wallet`. Every cryptographic step is a core call; this file only moves
// JSON between the node and the note store.
//
// Storage- and platform-agnostic (task 1.6): where this used to import `./store.js` and
// `./core.js` it now takes them, so the browser extension and the local web wallet share one
// implementation of the chain protocol and differ only in where the bytes are kept.
//
//     makeWallet({ core, store, rpc, settings, annotate })
//       core     { call(method, params) -> Promise }   the wasm core, however it is reached
//       store    { getNoteStore(), setNoteStore(s), compareAndSet?(value, expectedRev) }
//       rpc      (settings?) -> RpcClient | Promise    a client for the node in force right now
//       settings () -> Promise<{rpcUrl, chainId, …}>   the current settings
//       annotate  default true — read block headers to date notes and link them to transactions
//
// Nothing in here persists a key: a spend key arrives as an argument and leaves with the call.
//
// Two invariants this file is responsible for, both learned the hard way (task 1.6 review):
//
//   * **Nothing a node said reaches arithmetic, a cursor or the store unchecked.** Every reply
//     goes through `./validate.js` first. One row with a string `height` used to make the scan
//     cursor `NaN`, and `NaN` persists perfectly well through IndexedDB's structured clone, so
//     every later scan paged from `NaN` for ever. See `persist()` for the last line of defence.
//   * **A cursor and the data it covers move together.** A cursor persisted for work that was
//     then thrown away (an abort, a failed page) silently skips that range for ever. The
//     bridge-attest cursor in particular now advances only in the same write as the deposits it
//     covers.
import {
  checkHead, checkTreeInfo, checkCommitments, checkNullifiers, checkAnchor, checkWitness,
  checkBlockHeader, checkBlockHeaders, checkBridgeState, checkSubmitted, checkGenesisHash, checkBlockActions,
  checkTransaction, checkLimits, intField, NodeReplyError,
  checkFee, checkProgramCode, checkProgramPublic, checkProgramCell, checkProgramVault,
} from './validate.js';
import { isTransportFailure } from './rpc.js';
import { invokeError, createdCells, vaultShortfall, isStaleRead } from './invoke.js';
import { translatedCoreError } from './core-errors.js';
import { t } from '../i18n.js';

const PAGE = 500;
export const COMMIT_TIMEOUT_MS = 180_000;
/** How many block headers one scan will fetch to date the notes it found (see `annotateBlocks`). */
const MAX_BLOCK_TIMES_PER_SCAN = 128;

/**
 * How many notes one bundle can spend **per group**. It is the chain's rule, not this file's:
 * chain 14's hidden-asset bundle has four slots in two groups of two — slots 0–1 carry a private
 * asset, slots 2–3 carry RAND — and the core's selection refuses a `need` that would take a third
 * note of either ("need more than two notes; …consolidate first"). It is a named constant here,
 * and only here, so that the one place JavaScript has to know it is greppable — and
 * `web/wallet/test/core.integration.test.mjs` cross-checks it against the real wasm core rather
 * than trusting this line. A core that reports `bundle_inputs` in its `version` constants wins
 * over it (the chain-14 core does).
 */
export const BUNDLE_INPUTS = 2;

/** The vendored `gas::MAX_PROOF_BYTES`, for a node that reports a gas section but no
 *  `max_proof_bytes`: what an invoke's fee quotes the call proof's bytes at (see `quoteInvoke`). */
const DEFAULT_PROOF_CAP = 2_097_152;

/** The ledger's proof window without `proof_window_blocks` (256), and the most this wallet will
 *  wait on a node's word (4096) — fullnode #118's clamp. */
const PROOF_WINDOW_MIN = 256;
const PROOF_WINDOW_MAX = 4096;

/**
 * The chain's `envelope_bytes`, from `rand_getLimits` on `client` — the client the caller verified,
 * never a fresh one (spec 2026-09-26 §2.4). `prove_transfer` and `prove_burn` seal every output
 * at exactly this size, and the ledger refuses any other size on a chain that declares one.
 *
 * `null` means the legacy envelope and no memo: a chain that reports `null` (every genesis before
 * the memo), a reply without the field, or a node that predates `rand_getLimits` altogether
 * (JSON-RPC `-32601`, or a client object with no such method). **Anything else propagates** — a
 * node that did not answer is not a node that said "no memo", and guessing `null` on a memo chain
 * spends two minutes proving a transaction the chain is certain to refuse.
 */
export async function envelopeBytesOf(client, signal) {
  return (await chainLimitsOf(client, signal)).envelopeBytes;
}

/**
 * `rand_getLimits`' three fields a transfer needs, from one request: `envelopeBytes` (above),
 * `maxProofBytes`, the chain's proof-size cap — `null` where the node does not say, which the core
 * reads as its own vendored `MAX_PROOF_BYTES`, never as "unbounded" — and `bundleGasLimit`, the
 * gas every bundle proof must declare on a chain with a `gas` section (chain 18, constraint set
 * 8), `null` on a chain without one. The core refuses a `bundleGasLimit` other than its own
 * guest's ceiling before building anything: a proof declaring another value is refused by every
 * validator, so the wallet must be updated, not the proof retried. The same missing-method rule
 * as `envelopeBytesOf`.
 */
export async function chainLimitsOf(client, signal) {
  const none = { envelopeBytes: null, maxProofBytes: null, bundleGasLimit: null, programState: null, proofWindowBlocks: null };
  if (!client || typeof client.getLimits !== 'function') return none;
  let reply;
  try {
    reply = await client.getLimits(signal ? { signal } : undefined);
  } catch (err) {
    if (err && err.code === -32601) return none;
    throw err;
  }
  return checkLimits(reply);
}

const HC_BUNDLE_RE = /^[0-9a-f]{64}$/;

/** `rand_status`'s `field` as a guest digest: `null` when absent, 64 lowercase hex, or a rejection. */
function guestDigestOf(st, field) {
  const raw = st && typeof st === 'object' ? st[field] : undefined;
  if (raw === undefined || raw === null) return null;
  const hc = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!HC_BUNDLE_RE.test(hc)) {
    const shown = typeof raw === 'string' ? raw.slice(0, 80) : typeof raw;
    throw new NodeReplyError(`rand_status: ${field} is not 64 hex characters (${shown})`);
  }
  return hc;
}

/**
 * The chain's proof parameters from ONE `rand_status` on the verified client — what a proof must
 * be made with:
 *  - `hcBundle`: the chain's bundle guest, `rand_status.hc_bundle` (64 hex). `null` (a node that
 *    does not report it, or predates `rand_status`) leaves the core on this build's default guest;
 *    a value that is there but is not 64 hex rejects with a `NodeReplyError`.
 *  - `hcAuth`: the chain's auth guest, `rand_status.hc_auth` (64 hex) — split authorisation,
 *    fullnode v0.6.3: a transaction carries an auth proof this device makes from the spend key
 *    beside a bundle proof that needs only the viewing key. `null` on a chain without it. The core
 *    refuses, before anything is built, bundle guest v3 whose auth guest is `null` or not its own,
 *    and an auth guest beside an older bundle guest; malformed rejects exactly as `hcBundle`.
 *  - `profile`: the FRI profile its validators verify, `rand_status.fri_profile`. Only `'test'`
 *    (a Test-profile chain — fast, insecure, tests only) is taken from the node; anything else,
 *    absent included, is `'production'`, which is every live chain.
 * A proof on the wrong guest or profile is refused by the chain, so neither is a lever for the
 * node — only a way to be refused sooner, or (a node that lies) a proof its own validators refuse,
 * which that node could have dropped anyway. The core refuses a guest it does not carry before
 * building anything.
 */
export async function proofParamsOf(client, signal) {
  if (!client || typeof client.status !== 'function') return { hcBundle: null, hcAuth: null, profile: 'production' };
  let st;
  try {
    st = await client.status(signal ? { signal } : undefined);
  } catch (err) {
    if (err && err.code === -32601) return { hcBundle: null, hcAuth: null, profile: 'production' };
    throw err;
  }
  // Absent is an older node: the build's default guest. PRESENT but malformed is a node this
  // wallet cannot read, refused up front like a bad `rand_getLimits` — never silently replaced by
  // the default guest, which on a chain that moved guests is a proof its validators refuse.
  return {
    hcBundle: guestDigestOf(st, 'hc_bundle'),
    hcAuth: guestDigestOf(st, 'hc_auth'),
    profile: st && st.fri_profile === 'test' ? 'test' : 'production',
  };
}

/**
 * The two guest fields of a `prove_*` / `prepare_*` request. Neither, when the node names no
 * bundle guest (the core then proves for the chain its defaults describe). Otherwise both, with
 * `hc_auth` sent even when `null`: "this chain names no auth guest" is what the core must hear to
 * refuse a v3 bundle guest it could not authorise a spend for.
 */
function guestFields(hcBundle, hcAuth) {
  if (!hcBundle && !hcAuth) return {};
  return { ...(hcBundle ? { hc_bundle: hcBundle } : {}), hc_auth: hcAuth ?? null };
}

/**
 * Every numeric field of the store that must be a safe non-negative integer, and the subset that
 * is a **work cursor**.
 *
 * The distinction is the whole of fix round 2's headline. `head` is the node's *reported* tip — a
 * mirror of something a remote server said, not a record of work this wallet did — and enforcing
 * it as monotone bricked the wallet: a lagging replica, a node restored from a snapshot, a
 * younger chain, or one hostile-but-valid `rand_getHead` near 2^53, and every later scan threw
 * "head moved backwards" for ever, with no way out but a wipe. A tip that goes down is a fact
 * about the node, not a corruption of the store.
 *
 * A **work cursor** is different: it says "this wallet has read the chain up to here", and it can
 * only go backwards if something overwrote it. Those stay monotone.
 */
const NUMERIC_FIELDS = ['scanned_index', 'scanned_height', 'scanned_attest_height', 'head'];
const WORK_CURSORS = ['scanned_index', 'scanned_height', 'scanned_attest_height'];
/** Keys held on the in-memory store that must never be written to storage. */
const TRANSIENT = ['recovered', 'rev', 'behind', 'wrongChain', 'bridgeUnknown', 'identityUnknown'];

/**
 * ---------------------------------------------------------------------------------------------
 * THE CURSOR RULE — how far one nullifier reply may move `scanned_height`, and why.
 * ---------------------------------------------------------------------------------------------
 *
 * The principle: **a work cursor may only move over data this wallet requested, received and
 * validated as being the data it asked for.** "The node said so" never moves a cursor.
 *
 * What the RPC actually is (`randprotocol-node`'s `storage.rs::nullifiers_from`, via
 * `rand_getNullifiers(from_height, limit)`, `limit` capped at 1000):
 *
 *     collect every (height, nullifier) with height >= from_height; sort(); truncate(limit)
 *
 * so an honest reply is a **prefix of the ordered set** — sorted by height, nothing below
 * `from_height`, and one height's rows *can* be split across pages by the truncation.
 * `checkNullifiers` rejects anything that is not such a prefix (out of order, below `from`, above
 * the tip the node reported this scan).
 *
 * Coverage of one validated reply requested at `f`, with the tip `T` this node reported:
 *
 *   FULL page (`rows.length === limit`), last row height `L`:
 *       every row with height in [f, L) sorts before the truncation point, so the page contains
 *       ALL of them. Height `L` itself may be cut in half. → fully covered: [f, L-1].
 *       Cursor → `L` (so `L` is read again next time), clamped: `min(L, f + HEIGHT_SPAN)`.
 *       Clamping DOWN is always sound: the rows above the clamp were still processed (marking a
 *       nullifier spent is idempotent), and the next request simply re-reads them.
 *       `L === f` means one height holds more than `limit` nullifiers — see "Known limitations".
 *
 *   SHORT or EMPTY page (`rows.length < limit`):
 *       the node asserts there is nothing else at or after `f` — at all, up to its own tip. That
 *       assertion is the only evidence, and `T` is a number this wallet must not trust, so the
 *       cursor takes it one span at a time. Cursor → `min(f + HEIGHT_SPAN, T + 1)`.
 *
 * Invariant (induction over replies): each reply's coverage begins exactly at the previous
 * cursor, so after any sequence the union of coverage is contiguous from where the store started,
 * and every height below `scanned_height` was covered by a reply that was consistent with its own
 * request. No reply moves the cursor past `T + 1`, and one scan moves it by at most
 * `MAX_HEIGHTS_PER_SCAN` however large `T` is.
 *
 * WHAT A HOSTILE NODE CAN STILL DO, and this is not fixable here: answer "no nullifiers" for a
 * range that has some. A short page is a claim of absence, and this protocol has no proof of
 * absence — a light client cannot tell a quiet chain from a lying node. The consequence is a
 * spent note still shown as spendable; a transfer built on it is refused by the chain as a
 * double-spend rather than losing anything. Rescanning against a node you trust re-reads every
 * height and repairs the view. The same is true of withheld *leaves*: a node that omits notes
 * makes them invisible, not lost. See web/wallet/README.md.
 */
export const HEIGHT_SPAN = PAGE;
/**
 * …and how many such replies one scan will take. Without it the loop is `tip / HEIGHT_SPAN`
 * iterations, which for a hostile tip near 2^53 is not a slow scan but an infinite one (the first
 * version of this fix exhausted the heap). With it, one scan advances a height cursor by at most
 * `HEIGHT_SPAN * MAX_HEIGHT_PAGES_PER_SCAN` and the next scan carries on from there; a tip that is
 * a lie costs re-reading that much, and `sync.rescan()` is the one-click cure if a wallet ever
 * does end up ahead of an honest node.
 */
const MAX_HEIGHT_PAGES_PER_SCAN = 512;
/** …and the total a single scan may advance `scanned_height`, whatever the replies look like. */
export const MAX_HEIGHTS_PER_SCAN = HEIGHT_SPAN * MAX_HEIGHT_PAGES_PER_SCAN;
/**
 * How many blocks `rebuildableDeposits` may open in one scan when the node has no
 * `rand_getBlocks` and every height costs a call — and how far the cursor may move in one scan
 * over a chain that has no bridge at all.
 */
const MAX_ATTEST_HEIGHTS_PER_SCAN = 512;
/** Headers asked of one `rand_getBlocks` call: the node's own cap (`MAX_BLOCK_HEADERS`). */
const ATTEST_HEADER_PAGE = 1024;
/**
 * What one scan may spend looking for deposits, in REQUESTS — header pages and opened blocks
 * together. Requests are what a rate-limited endpoint counts, and this pass runs before a single
 * note is read: at 96 it crosses a day of blocks at a block a second (85 pages) and still leaves
 * the notes and the spends their share of the endpoint's burst. A longer gap is closed over
 * several scans, the cursor saved at each.
 */
const MAX_ATTEST_REQUESTS_PER_SCAN = 96;
/**
 * What the deposit walk reads out of a block: the two action kinds `notesOf` opens, and the size
 * one of them may be before the wallet refuses it. Every other kind is dropped unread, whatever
 * its size (CLI-201: a 21 093-character guardian rotation stopped the walk for good). The cap is
 * generous for the two that are read — an attest names one deposit and a burn one payout, a few
 * hundred characters — and still a bound: the action is handed to the core as JSON.
 */
export const DEPOSIT_ACTIONS = Object.freeze({ kinds: Object.freeze(['bridge_attest', 'bridge_burn']), maxActionChars: 65536 });

/**
 * VK-751 (audit v14) — WHO CREATED A "SENT" NOTE.
 *
 * An envelope's sender part opens under the wallet's *viewing* key, and that key is handed out: to
 * the prover of every delegated proof, to an auditor, to a node it is imported into. Whoever holds
 * it can seal a note of their own under it, so "the sender part opens" is not "this wallet sent
 * it" — it used to be read as exactly that, and a planted payment (the planter's payee, amount and
 * memo) landed in the victim's history. What a holder of the viewing key cannot choose is the
 * note's **creator**: the bundle guest commits every output with `from` = the spender's own `pk`
 * (`hidden.rs`, `HiddenOutput::note`), a private multisig account's bundle included (its `pk`).
 *
 * The rule, the same one the node's viewing rows and the explorer apply. With `pk_self` the pk of
 * the key being scanned, a row whose sender part opened is:
 *
 *   `from == pk_self`              → **Sent**.
 *   `from` a chain-fixed constant  → **sent, sender unverified** (`unverified: true`): a relayed
 *                                    bridge deposit or fee / faucet mint / staking withdrawal
 *                                    (zero), an RPL mint (`rpl-mint`), a program payout
 *                                    (`rpl2-pay`), a perp payout (`rpl3-pay`). These are sealed
 *                                    under the SUBMITTER's key with a constant creator, so the row
 *                                    may be this key's own doing — and an ovk holder can mint its
 *                                    own token and seal it the same way. Kept apart; never counted
 *                                    as Sent, never matched to a submission.
 *   anything else                  → dropped. A row with no `from` at all (a core from before
 *                                    this rule) is evidence of nothing and is dropped too.
 *
 * The core applies the same rule (`wallet-core`'s `classify`) and reports `from` on every row; it
 * is applied again here because this is the last thing between a row and the store.
 */
const fixedCreator = (tag) => (Array.from(tag, (ch) => ch.charCodeAt(0).toString(16).padStart(2, '0')).join('') + '0'.repeat(64)).slice(0, 64);
export const FIXED_CREATORS = Object.freeze({
  zero: '0'.repeat(64),          // bridge deposit and fee, faucet mint, genesis, staking withdrawal
  mint: fixedCreator('rpl-mint'),    // `tokens::MINT_FROM`
  program: fixedCreator('rpl2-pay'), // `program_state::PROGRAM_FROM`
  perp: fixedCreator('rpl3-pay'),    // `perps::PERP_FROM`
});
const FIXED_CREATOR_SET = new Set(Object.values(FIXED_CREATORS));
const HEX64_RE = /^[0-9a-f]{64}$/;

/** `'sent' | 'unverified' | null` for one row whose sender part opened, against this wallet's pk. */
export function sentRole(row, ownPk) {
  const from = row && typeof row.from === 'string' ? row.from.trim().toLowerCase().replace(/^0x/, '') : '';
  const own = typeof ownPk === 'string' ? ownPk.trim().toLowerCase().replace(/^0x/, '') : '';
  if (!HEX64_RE.test(from) || !HEX64_RE.test(own)) return null;
  if (from === own) return 'sent';
  return FIXED_CREATOR_SET.has(from) ? 'unverified' : null;
}

export function emptyNoteStore() {
  return {
    scanned_index: 0, scanned_height: 0, scanned_attest_height: 0,
    notes: [], sent: [], submissions: [],
    // height -> unix milliseconds, filled in as notes are found. The chain's own `time` word is a
    // block number, not a clock, so this is the only place a wallet can learn when a note landed.
    block_times: {},
    // Which chain this store was built from, recorded on the first scan and checked on every one
    // after: a note store is meaningless against a different chain, and merging one into the
    // other silently invents history. `null` until the first scan learns them.
    chain_id: null,
    genesis: null,
    // Bumped by every `rescan()`. A scan that loaded the store before a reset must not write its
    // page back over it — that is how a reset silently no-opped while the UI said "Rescanned".
    reset_epoch: 0,
    // note commitment -> the hash of the transaction that created it, learned from the same block
    // headers. `rand_getCommitments` serves leaves, not transactions, so without this a received
    // note has no hash and no transaction page to open.
    note_tx: {},
    last_sync_ms: 0, head: 0,
  };
}

export function toUnits(v) {
  try { return BigInt(String(v ?? '0')); } catch { return 0n; }
}

export function balanceOf(store, asset = 0) {
  return (store.notes || []).filter((n) => isSpendable(n) && n.asset === asset).reduce((a, n) => a + toUnits(n.amount), 0n);
}
export function isSpendable(n) { return !n.spent && n.pending == null && toUnits(n.amount) > 0n; }

/** The asset indexes this store holds any note of, spendable or not. */
export function assetIndexes(store) {
  return [...new Set((store.notes || []).map((n) => Number(n.asset) || 0))].sort((a, b) => a - b);
}

/**
 * Merges notes into `store` by leaf index, **monotonically** (CLI-1001, audit v14): a note both
 * sides hold keeps the store's copy, but never loses a mark the other side put on it. A spent flag
 * is evidence (a nullifier some scan read), and a pending mark is a send that may still land; the
 * side that lacks one has simply not seen it yet. Keeping one copy whole dropped the other's mark
 * while the height cursor that covered it was kept — a spent note offered as spendable until a
 * rescan. A mark kept one scan too long costs nothing: the next scan clears a pending mark through
 * `pending_cleared` exactly as it would have.
 */
function mergeNotes(store, received) {
  for (const n of received) {
    const mine = store.notes.find((x) => x.index === n.index);
    if (!mine) { store.notes.push(n); continue; }
    if (n.spent) mine.spent = true;
    if (mine.pending == null && n.pending != null) mine.pending = n.pending;
  }
}
function mergeSent(store, sent) {
  for (const s of sent) if (!store.sent.some((x) => x.index === s.index)) store.sent.push(s);
}

/** A submission only ever moves forward: pending, then expired or (on evidence) committed. */
const SUBMISSION_RANK = { pending: 0, expired: 1, committed: 2 };
function mergeSubmissions(store, submissions) {
  for (const sub of submissions) {
    const mine = store.submissions.find((x) => x.hash === sub.hash);
    if (!mine) { store.submissions.push(sub); continue; }
    if ((SUBMISSION_RANK[sub.status] ?? 0) > (SUBMISSION_RANK[mine.status] ?? 0)) mine.status = sub.status;
    if (!mine.height && sub.height) mine.height = sub.height;
  }
}

/**
 * Folds `st` — a writer's view that lost a race — into `fresh`, the store that won it. Every part
 * is a union, so doing it twice is a no-op and nothing either side learned is lost.
 *
 * The cursors: `scanned_index` and `scanned_attest_height` take the further of the two, because
 * the notes each side found below its own cursor are all in the union. `scanned_height` is
 * different. It says "every nullifier below here was compared with this store's notes", and that
 * is true of the merged notes only if the side that read further HELD them all: a note the other
 * side found was never compared with those heights. Then the merged cursor is the nearer of the
 * two — a cursor that moves down only costs reading those heights again.
 */
function mergeStores(fresh, st) {
  const cur = (v) => (isCursor(v) ? v : 0);
  const freshHas = new Set(fresh.notes.map((n) => n.index));
  const stHas = new Set(st.notes.map((n) => n.index));
  const freshLacks = st.notes.some((n) => !freshHas.has(n.index));
  const stLacks = fresh.notes.some((n) => !stHas.has(n.index));
  mergeNotes(fresh, st.notes);
  mergeSent(fresh, st.sent);
  mergeSubmissions(fresh, st.submissions);
  Object.assign(fresh.block_times, st.block_times);
  Object.assign(fresh.note_tx, st.note_tx);
  for (const key of ['scanned_index', 'scanned_attest_height']) fresh[key] = Math.max(cur(fresh[key]), cur(st[key]));
  const fh = cur(fresh.scanned_height);
  const sh = cur(st.scanned_height);
  const furtherLacks = fh > sh ? freshLacks : (sh > fh ? stLacks : false);
  fresh.scanned_height = furtherLacks ? Math.min(fh, sh) : Math.max(fh, sh);
  fresh.reset_epoch = Math.max(fresh.reset_epoch || 0, st.reset_epoch || 0);
  fresh.head = isCursor(st.head) ? st.head : cur(fresh.head);
  fresh.chain_id = st.chain_id ?? fresh.chain_id ?? null;
  fresh.genesis = st.genesis ?? fresh.genesis ?? null;
  fresh.last_sync_ms = Math.max(Number(fresh.last_sync_ms) || 0, Number(st.last_sync_ms) || 0);
  return fresh;
}

/** The shape ui/ recognises as "this was cancelled", not "the node failed" (ui/backend.js). */
export function abortError() {
  const err = new Error(t('The operation was aborted.'));
  err.name = 'AbortError';
  return err;
}

function throwIfAborted(signal) {
  if (signal && signal.aborted) throw abortError();
}

/**
 * A write that lost a race with another tab. `storage.compareAndSet` raises it (by `name`, not by
 * class, so `web/wallet/idb.js` does not have to import from `ui/engine/`); the scan catches it,
 * merges what the other tab wrote and retries once.
 */
export function isStaleStoreError(err) {
  return !!err && err.name === 'StaleStoreError';
}

/** How many times one save is merged and retried after losing a race before it gives up. */
const MERGE_RETRIES = 3;

function staleAfterRetry() {
  const err = new Error(t('another tab changed this wallet while it was syncing; try again'));
  err.retryable = true;
  return err;
}

/** True only for a safe non-negative integer. */
function isCursor(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * The core's methods by name, over the one `call(method, params)` entry point every binding has.
 * A rejection comes back with the core's English sentence put into the user's language
 * (./core-errors.js) — here, once, so no caller and no screen has to know which of its errors
 * came from Rust.
 */
export function coreApi(core) {
  const call = async (method, params) => {
    try {
      return await core.call(method, params || {});
    } catch (err) {
      throw translatedCoreError(err);
    }
  };
  return {
    call,
    version: () => call('version'),
    keygen: () => call('keygen'),
    walletInfo: (spend_key) => call('wallet_info', { spend_key }),
    importKey: (input) => call('import_key', { input }),
    // The spend key as 24 words (BIP-39's encoding of the key itself); `importKey` takes them back.
    recoveryPhrase: (spend_key) => call('recovery_phrase', { spend_key }),
    // A signer key's file, 64-hex seed or 24 words → all of them, with its address and scheme.
    signerRecovery: (input, scheme) => call('signer_recovery', { input, ...(scheme ? { scheme } : {}) }),
    parseAddress: (address) => call('parse_address', { address }),
    scanPage: (spend_key, rows) => call('scan_page', { spend_key, rows }),
    rebuiltDeposit: (spend_key, action) => call('rebuilt_deposit', { spend_key, action }),
    // Every note a committed action created for this wallet from its public fields — a bridge
    // deposit (net of the chain's fee, v0.6.8), an invoke's payouts — and, when this wallet is the
    // chain's bridge fee recipient, the fee notes of deposits and burns.
    rebuiltNotes: (spend_key, action, fee_recipient) => call('rebuilt_notes', { spend_key, action, ...(fee_recipient ? { fee_recipient } : {}) }),
    pendingCleared: (note, read_through, window) => call('pending_cleared', { note, read_through, ...(window ? { window } : {}) }),
    selectInputs: (notes, need, asset = 0) => call('select_inputs', { notes, need: String(need), asset }),
    /**
     * Chain 14's ONE planning call, for RAND and for a token alike. `asset: 0` (or omitted) picks
     * RAND notes that cover amount + fee and leaves `fee_inputs` empty; `asset >= 1` picks notes
     * of that token for `inputs` and RAND notes for `fee_inputs`, because a transfer of a token
     * still pays its fee in RAND — out of slots 2–3 of the same bundle, in the same single proof.
     */
    planTransfer: (req) => call('plan_transfer', req),
    /** The most one bundle can move, and — for a token — why the answer is zero when it is. */
    maxSendable: (req) => call('max_sendable', req),
    proveTransfer: (req) => call('prove_transfer', req),
    // Delegated proving (plan 2026-09-28): the same build, sealed to a paired prover instead of
    // proved here (`{sealed_hex, pending, expected}`; `pending` carries no spend key), and the
    // prover's reply opened, checked and verified into the result `prove_*` would have returned.
    chainGuests: (guests) => call('chain_guests', guests || {}),
    prepareTransfer: (req) => call('prepare_transfer', req),
    prepareBurn: (req) => call('prepare_burn', req),
    finishProof: (pending, reply_hex) => call('finish_proof', { pending, reply_hex }),
    parseProverLink: (link) => call('parse_prover_link', { link }),
    proverFingerprint: (kem_ek) => call('prover_fingerprint', { kem_ek }),
    // Private multisig signing (wallet-core msauth.rs): check, sign, verify a share, import a
    // signer key, describe a policy. `seed` is 64 hex; never log a call's params.
    msauthCheck: (proposal, policy, expected_recipients = []) => call('msauth_check', { proposal, policy, expected_recipients }),
    msauthSign: (proposal, policy, seed, expected_recipients = []) => call('msauth_sign', { proposal, policy, seed, expected_recipients }),
    msauthVerifyShare: (proposal, policy, share) => call('msauth_verify_share', { proposal, policy, share }),
    msauthSignerImport: (input, policy) => call('msauth_signer_import', policy ? { input, policy } : { input }),
    msauthPolicyInfo: (policy) => call('msauth_policy_info', { policy }),
    // A bridge burn. `plan_burn` selects both groups' notes (the token to burn and the RAND to pay
    // with) and costs nothing; `prove_burn` proves the ONE bundle they share, which since chain 14
    // is a single proof of about two minutes rather than two of about three and a half.
    // `fee` is optional on the plan (it defaults to the chain's `BRIDGE_BURN_FEE`) and **required**
    // on the proof — see core/crates/wallet-core.
    planBurn: (req) => call('plan_burn', req),
    proveBurn: (req) => call('prove_burn', req),
    /**
     * The four facts about the chain a burn needs before any proving, over a `rand_getBridgeState`
     * reply the caller already fetched: the bridge is on, the index is registered, the named coin
     * backs it, and that coin is holding enough — in whole release units. Pure; `wallet-core` does
     * no I/O. Resolves `true` or rejects with the chain's own sentence.
     */
    burnIsPossible: (req) => call('burn_is_possible', req),
    // RPL-2 `invoke`. `dry_run_invoke` runs the program on the transition in the emulator (no
    // proof): the tier, the gas and whether the program accepts it at all, after checking that the
    // node's code and public input hash to the program id. `plan_invoke` is `plan_burn`'s twin;
    // `prove_invoke`/`prepare_invoke` make the call proof (and the auth proof) here, and the bundle
    // proof here or at the paired prover.
    dryRunInvoke: (req) => call('dry_run_invoke', req),
    planInvoke: (req) => call('plan_invoke', req),
    proveInvoke: (req) => call('prove_invoke', req),
    prepareInvoke: (req) => call('prepare_invoke', req),
    openWithTxKey: (cm, envelope, tx_key) => call('open_with_tx_key', { cm, envelope, tx_key }),
    formatAmount: (units) => call('format_amount', { units: String(units) }),
    parseAmount: (text) => call('parse_amount', { text }),
  };
}

/**
 * The chain id a proof commits to: the chain that was **verified**, not the one in settings.
 *
 * They can diverge silently — a store that knows chain 14 scans happily whatever
 * `settings.chainId` says, because the configured id is only compared when an identity is first
 * adopted — and a proof bound to the wrong chain id is refused by the chain at best. Shared by
 * `send` and `burn` so the two cannot drift.
 */
/**
 * The genesis hash a transaction binds (fullnode BIND-1): the verified identity's, else the
 * store's — the one this wallet adopted at its first scan. The core needs it on every chain after
 * 19 and ignores it on 14–19; it is sent whenever it is known.
 */
function provenGenesisOf(st, identity) {
  const g = (identity && identity.genesis) || st.genesis;
  return typeof g === 'string' && /^(0x)?[0-9a-fA-F]{64}$/.test(g) ? g.replace(/^0x/, '').toLowerCase() : null;
}

function provenChainIdOf(st, identity) {
  const proven = identity && identity.chainId !== null && identity.chainId !== undefined
    ? identity.chainId
    : st.chain_id;
  if (proven === null || proven === undefined) {
    throw new Error(t('this wallet has no verified chain to prove against'));
  }
  if (st.chain_id !== null && String(st.chain_id) !== String(proven)) {
    const err = new Error(t('This node is on a different chain — switch node or rescan.'));
    err.definite = true;
    throw err;
  }
  return proven;
}

export function makeWallet({ core, store, rpc, settings, annotate = true, onReset }) {
  if (!core || typeof core.call !== 'function') throw new Error('makeWallet needs a core with call()');
  if (!store || typeof store.getNoteStore !== 'function') throw new Error('makeWallet needs a note store');
  const c = coreApi(core);
  const currentSettings = typeof settings === 'function' ? settings : async () => ({});
  const rpcFor = async (s) => {
    const client = typeof rpc === 'function' ? rpc(s) : rpc;
    return client && typeof client.then === 'function' ? await client : client;
  };

  /**
   * Reads the note store, and **self-heals a poisoned one**. A cursor that is not a safe
   * non-negative integer — `NaN`, `null`, a string, `Infinity` — can only have come from a bug or
   * from a node reply that got through before `validate.js` existed, and there is no way to reason
   * about how far such a store has read. The notes are kept (they are real, and re-deriving them
   * costs a full scan) and every cursor is reset to 0, so the next scan re-reads the tree from
   * leaf 0 and re-establishes them. `recovered` rides back on the scan result exactly once, for
   * the UI to say so (ui/backend.js).
   */
  async function loadStore() {
    const raw = (await store.getNoteStore()) || {};
    const s = { ...emptyNoteStore(), ...raw };
    if (!s.block_times || typeof s.block_times !== 'object') s.block_times = {};
    if (!s.note_tx || typeof s.note_tx !== 'object') s.note_tx = {};
    if (!Array.isArray(s.notes)) s.notes = [];
    if (!Array.isArray(s.sent)) s.sent = [];
    if (!Array.isArray(s.submissions)) s.submissions = [];
    const broken = NUMERIC_FIELDS.filter((key) => !isCursor(s[key]));
    if (broken.length) {
      for (const key of NUMERIC_FIELDS) s[key] = 0;
      s.recovered = true;
    }
    if (!isCursor(s.reset_epoch)) s.reset_epoch = 0;
    if (typeof s.genesis !== 'string' || s.genesis === '') s.genesis = null;
    if (!isCursor(s.chain_id) && typeof s.chain_id !== 'string') s.chain_id = null;
    return s;
  }

  /**
   * The last line of defence in front of storage. Refuses to write a store whose cursors are not
   * safe non-negative integers, or that has moved **backwards** — a cursor only ever advances, so
   * a regression means something overwrote it with stale or corrupt data, and persisting that
   * would lose every leaf in between. Throwing keeps whatever is already there.
   *
   * With `store.compareAndSet` (a shell whose storage can do it — see web/wallet/idb.js) the write
   * is conditional on the revision this store was loaded at, so two tabs cannot silently overwrite
   * each other. On a lost race the other tab's store is merged in and the write retried once.
   */
  async function persist(st, previous, { reset = false } = {}) {
    // A reset that happened underneath this scan wins. Without this the losing writer's merge path
    // re-maxes the cursors and re-merges the notes, and the rescan the user asked for evaporates.
    if (!reset) {
      const current = (await store.getNoteStore()) || {};
      const epoch = isCursor(current.reset_epoch) ? current.reset_epoch : 0;
      if (epoch > (isCursor(st.reset_epoch) ? st.reset_epoch : 0)) {
        const err = new Error(t('this wallet was rescanned while the scan was running; the scan was discarded'));
        err.name = 'StoreResetError';
        err.retryable = true;
        throw err;
      }
    }
    for (const key of NUMERIC_FIELDS) {
      if (!isCursor(st[key])) throw new Error(`refusing to save the note store: ${key} is not a block cursor (${String(st[key])})`);
    }
    // Monotonicity is asserted for work cursors only. `head` is the node's reported tip, and a tip
    // that goes down is an ordinary fact about a node (a lagging replica, a restore from snapshot,
    // a different node in Settings) — not a reason to refuse every future write for ever.
    for (const key of WORK_CURSORS) {
      if (previous && isCursor(previous[key]) && st[key] < previous[key]) {
        throw new Error(`refusing to save the note store: ${key} moved backwards, ${previous[key]} → ${st[key]}`);
      }
    }
    const cleanOf = (value) => {
      const clean = {};
      for (const [key, v] of Object.entries(value)) if (!TRANSIENT.includes(key)) clean[key] = v;
      return clean;
    };
    for (let attempt = 0; ; attempt += 1) {
      try {
        await conditionalWrite(cleanOf(st), st);
        return st;
      } catch (err) {
        if (!isStaleStoreError(err)) throw err;
        // A RESET is never merged. Merging a reset into the winner's store is exactly how a rescan
        // silently no-ops: the cursors get re-maxed and the notes re-added. `rescan` catches this,
        // re-reads and applies the reset to the new store instead.
        if (reset) throw err;
        // Losing again and again means the writers are fighting; that is the user's to retry.
        if (attempt >= MERGE_RETRIES) throw staleAfterRetry();
        // Somebody else wrote while this one was working — another tab, or (CLI-1001) a send that
        // saved its submission while this scan was on the network. Take their store and fold this
        // writer's findings into it: every merge is a union (`mergeStores`), so nothing either
        // side learned is lost and doing it twice is a no-op.
        const fresh = await loadStore();
        if ((fresh.reset_epoch || 0) > (st.reset_epoch || 0)) {
          const stop = new Error(t('this wallet was rescanned while the scan was running; the scan was discarded'));
          stop.name = 'StoreResetError';
          stop.retryable = true;
          throw stop;
        }
        mergeStores(fresh, st);
        // `fresh` carries the revision it was read at, which is what the next attempt is held to.
        Object.assign(st, fresh);
        // A merge may move `scanned_height` DOWN (see `mergeStores`), on purpose. The caller's
        // "before" snapshot is only this function's monotonicity reference, so it follows.
        if (previous) for (const key of WORK_CURSORS) if (isCursor(previous[key])) previous[key] = Math.min(previous[key], st[key]);
      }
    }
  }

  /**
   * One conditional write of the note store: it lands only if nobody wrote since `st` was loaded,
   * and otherwise rejects with a `StaleStoreError` for `persist` to merge and retry.
   *
   * Where the shell's storage has `compareAndSet` (web/wallet/idb.js: one IndexedDB transaction)
   * that is the whole of it. Where it has not — the extension and the desktop shell, a plain
   * get/set — the same contract is kept HERE (CLI-1001): the store carries a `write_seq`, bumped
   * by every write, and the read-compare-write runs under this engine's own lock, so a scan and a
   * send of one backend can no longer overwrite each other. It is not a transaction — two
   * processes can still interleave between the read and the write — but the window is those two
   * storage calls rather than the whole length of a scan.
   */
  let writeChain = Promise.resolve();
  function exclusive(fn) {
    const run = writeChain.then(fn, fn);
    writeChain = run.catch(() => {});
    return run;
  }
  async function conditionalWrite(clean, st) {
    if (typeof store.compareAndSet === 'function') {
      st.rev = await store.compareAndSet(clean, st.rev);
      return;
    }
    await exclusive(async () => {
      const current = (await store.getNoteStore()) || {};
      const found = isCursor(current.write_seq) ? current.write_seq : 0;
      const expected = isCursor(st.write_seq) ? st.write_seq : 0;
      if (found !== expected) {
        const err = new Error(`the note store changed underneath this write (expected write ${expected}, found ${found})`);
        err.name = 'StaleStoreError';
        throw err;
      }
      await store.setNoteStore({ ...clean, write_seq: found + 1 });
      st.write_seq = found + 1;
    });
  }

  /**
   * Bridge deposits this wallet can rebuild from committed blocks it has not read yet.
   *
   * It deliberately does **not** move `st.scanned_attest_height`: the caller advances it only once
   * the deposits it found have actually been placed and persisted. Advancing it here meant an
   * abort between commitment pages persisted the cursor while the deposits gathered for that
   * range were dropped on the floor, and a bridge deposit could be missed permanently.
   */
  /**
   * The notes one block action created for this wallet from its public fields: a bridge deposit,
   * and — on a chain with `bridge.fees` where this wallet is the recipient — the fee notes of
   * deposits and burns (they carry no envelope; nothing else finds them). Without a fee
   * recipient this is the deposit alone, as it always was.
   */
  async function notesOf(spendKey, action, feeRecipient) {
    if (action.kind === 'bridge_attest' && !feeRecipient) {
      const note = await c.rebuiltDeposit(spendKey, action);
      return note ? [note] : [];
    }
    if (action.kind === 'bridge_attest' || (feeRecipient && action.kind === 'bridge_burn')) {
      return (await c.rebuiltNotes(spendKey, action, feeRecipient)) || [];
    }
    return [];
  }

  async function rebuildableDeposits(client, spendKey, st, head, signal, onProgress) {
    const out = new Map();
    const start = st.scanned_attest_height;
    if (start > head) return { deposits: out, through: start - 1 };
    // Three outcomes, not two. "The bridge is off" is an answer — there are no attestations to
    // find, so reading nothing really does cover the range. "I could not tell you" is not: the
    // old code swallowed the error into `enabled = false` and then advanced the cursor 512 heights
    // per scan over blocks it never looked at, so a node that was merely down for that one call
    // could hide a bridge deposit for ever.
    let enabled = false;
    let known = false;
    let feeRecipient = null;
    try {
      const bs = checkBridgeState(await client.bridgeState({ signal }));
      enabled = bs.enabled;
      feeRecipient = bs.fees ? bs.fees.recipient : null;
      known = true;
    } catch (err) {
      if (err && err.name === 'AbortError') throw err;
    }
    if (!known) return { deposits: out, through: start - 1, unknown: true };
    // A chain with no bridge has no attestations, so the range is read by reading nothing — but
    // the cursor still moves only as far as one scan's worth, for the same reason every other
    // cursor does: `head` is the node's claim, and a claim near 2^53 must not become a cursor.
    if (!enabled) return { deposits: out, through: Math.min(head, start + MAX_ATTEST_HEIGHTS_PER_SCAN - 1) };
    const walked = typeof client.getBlocks === 'function'
      ? await depositsByHeader(client, spendKey, start, head, signal, onProgress, out, feeRecipient)
      : null;
    if (walked) return walked;
    // A node with no `rand_getBlocks`: one `rand_getBlockByHeight` per height, so this is capped —
    // a wallet that has been away for 50 000 blocks catches up over several scans instead of
    // making 50 000 calls in one, and the cursor advances only as far as the blocks actually
    // examined (the same rule as every other cursor here).
    const last = Math.min(head, start + MAX_ATTEST_HEIGHTS_PER_SCAN - 1);
    let examined = start - 1;
    for (let h = start; h <= last; h++) {
      throwIfAborted(signal);
      const raw = await client.blockByHeight(h, { signal });
      // No header here to say what the block holds, but `h` is at or under the tip this node just
      // named: `null` for it is a block the node did not serve, not an empty one (CLI-1009). The
      // walk stops under it and the next scan asks again.
      if (raw === null || raw === undefined) return { deposits: out, through: examined, unknown: true };
      // Every action is re-parsed into a plain, size-bounded object before it reaches the core.
      for (const action of checkBlockActions(raw, DEPOSIT_ACTIONS)) {
        for (const note of await notesOf(spendKey, action, feeRecipient)) out.set(note.cm, note);
      }
      examined = h;
      if ((h - start) % 64 === 63) onProgress?.({ phase: 'deposits', scanned: h, total: head });
    }
    return { deposits: out, through: examined };
  }

  /**
   * The same search by header: `rand_getBlocks(from, to)` answers up to 1024 headers a call, each
   * with a `tx_count`, and only a block that carries a transaction can carry a `bridge_attest`.
   * On the chain this was measured on (2026-09-30: 100 352 blocks, 534 of them with a transaction)
   * that is 98 + 534 requests where one call per height was 100 352 — the difference between a
   * first scan a rate-limited public endpoint serves and one it refuses for ever.
   *
   * THE CURSOR RULE holds as it does everywhere here: `through` is the last height this wallet
   * asked for, was answered about and validated — a header that says "empty", or a block that was
   * opened. It never moves over a header page that is not an answer to its request, nor past a
   * busy block that was not opened.
   *
   * What the node will not serve stops the walk WHERE IT STOPPED, and does not fail the scan: the
   * deposits found below that point are kept, the cursor stays under it, the caller is told
   * (`unknown`), and the notes and spends — which are most of a wallet — are read regardless. It
   * used to be one refused block read, no balance at all.
   *
   * Returns `null`, having moved nothing, when the node does not know `rand_getBlocks`.
   */
  async function depositsByHeader(client, spendKey, start, head, signal, onProgress, out, feeRecipient = null) {
    let examined = start - 1;
    let budget = MAX_ATTEST_REQUESTS_PER_SCAN;
    // Only what the NODE said or failed to say is "unknown". The core refusing an action it was
    // handed is this wallet's own failure and is not caught here.
    const ask = async (run) => {
      try {
        return { value: await run() };
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        return { failed: err };
      }
    };
    while (examined < head && budget > 0) {
      throwIfAborted(signal);
      const from = examined + 1;
      const to = Math.min(head, from + ATTEST_HEADER_PAGE - 1);
      const page = await ask(async () => checkBlockHeaders(await client.getBlocks(from, to, { signal }), { from, to }));
      if (page.failed) {
        // "No such method" as the very first answer is a node that predates it, not a failure.
        const unsupported = page.failed.code === -32601 && !isTransportFailure(page.failed);
        if (unsupported && budget === MAX_ATTEST_REQUESTS_PER_SCAN) return null;
        return { deposits: out, through: examined, unknown: true };
      }
      budget -= 1;
      const headers = page.value;
      // The node named a tip at or above `from` and then had no header for it.
      if (headers.length === 0) return { deposits: out, through: examined, unknown: true };
      for (const header of headers) {
        if (header.tx_count > 0) {
          if (budget <= 0) return { deposits: out, through: examined }; // enough for one scan
          throwIfAborted(signal);
          budget -= 1;
          // Every action is re-parsed into a plain, size-bounded object before it reaches the core.
          // …and held to the header that announced it (CLI-1009): a body that is `null` or short
          // of `tx_count` is a block that was not served. It is refused like any other reply the
          // node did not give — the cursor stays under it, the caller is told (`unknown`), and the
          // next scan asks for the same block again.
          const block = await ask(async () => checkBlockActions(
            await client.blockByHeight(header.height, { signal }),
            { ...DEPOSIT_ACTIONS, announced: header.tx_count, height: header.height },
          ));
          if (block.failed) return { deposits: out, through: examined, unknown: true };
          for (const action of block.value) {
            for (const note of await notesOf(spendKey, action, feeRecipient)) out.set(note.cm, note);
          }
        }
        examined = header.height;
      }
      onProgress?.({ phase: 'deposits', scanned: examined, total: head });
      if (headers.length < to - from + 1) break; // the node's own tip is below the one it named
    }
    return { deposits: out, through: examined };
  }

  /**
   * Fills in the two things a leaf does not carry: **when** it landed and **which transaction**
   * created it. Both come from the header of the block it is in.
   *
   * A note carries the chain's `time` word, which is a *block number* (see `pending_cleared`'s
   * 256-block window), not a clock, so `timestamp_ms` from the block header is the only honest
   * answer to "when did this happen"; and `rand_getCommitments` serves leaves, not transactions,
   * so a received note has no hash until one of the block's transactions is found to have created
   * its commitment.
   *
   * Bounded and best-effort: at most `MAX_BLOCK_TIMES_PER_SCAN` headers per scan, newest blocks
   * first, and a node that will not answer simply leaves those notes undated and unlinked — the
   * UI renders an activity item with no time and no transaction page rather than a wrong one.
   * Off (`annotate: false`) for the old extension UI, which shows block heights and never asked
   * for this.
   */
  async function annotateBlocks(client, st, signal) {
    const wanted = new Set();
    for (const n of st.notes) if (isCursor(n.height) && st.block_times[n.height] === undefined) wanted.add(n.height);
    for (const s of st.sent) if (isCursor(s.height) && st.block_times[s.height] === undefined) wanted.add(s.height);
    let budget = MAX_BLOCK_TIMES_PER_SCAN;
    for (const height of [...wanted].sort((a, b) => b - a)) {
      if (budget-- <= 0) break;
      throwIfAborted(signal);
      let header;
      try {
        header = checkBlockHeader(await client.blockByHeight(height, { signal }));
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        break; // a node that cannot serve one header will not serve the rest either
      }
      if (!header) continue;
      if (header.timestamp_ms !== undefined) st.block_times[height] = header.timestamp_ms;
      for (const tx of header.transactions) {
        for (const cm of tx.commitments) st.note_tx[cm] = tx.hash;
      }
    }
  }

  /**
   * Which chain is at the other end of this RPC URL: the chain id and the genesis hash.
   *
   * Both, because id alone is not enough — "chain 11 and chain 12 could carry the same id on a
   * misconfigured node". This function reports exactly what the node said and nothing else: a
   * missing method yields `chainId: null` or `genesis: null` for that field alone, with
   * `reachable` saying whether the node answered anything at all. There is no fallback to
   * `settings.chainId` here or anywhere below it — a node that omits a field is judged on that
   * omission by `chainVerdict`, never quietly waved through on the id alone.
   */
  async function chainIdentity(client, signal) {
    // "The node said no" and "there was no node" are different facts, and the caller needs both:
    // a node that answers `unknown method` has identified itself as anonymous, while one that
    // cannot be reached has identified itself as nothing at all.
    //
    // The discriminator is `isTransportFailure` — `err.failure`, set by engine/rpc.js only where
    // a request genuinely produced no JSON-RPC reply — and NOT `err.code === -1`. `-1` is the code
    // rpc.js *puts on* such a failure, but it is also a perfectly legal application-defined
    // JSON-RPC code (the reserved range is -32768..-32000), so a node answering
    // `{"error":{"code":-1}}` used to be filed here as unreachable — and an unreachable node is
    // what the chain gate reports as "could not verify this node's chain".
    let reachable = false;
    const attempt = async (run) => {
      try {
        const value = await run();
        reachable = true;
        return value;
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        if (!isTransportFailure(err)) reachable = true; // the node answered, even if with a refusal
        return null;
      }
    };
    const genesis = await attempt(async () => checkGenesisHash(await client.rpc('rand_getGenesisHash', [], { signal })));
    const raw = await attempt(async () => client.chainId({ signal }));
    const chainId = raw === undefined || raw === null || raw === '' ? null : raw;
    return { chainId, genesis, reachable };
  }

  /**
   * Which chain is at the other end, and what to do about it.
   *
   * **The node's identity is the node's own word, and nothing else** — `chainIdentity` asks the
   * node and reports exactly what it said, with no fallback to anything this wallet already
   * believes. Omitting two methods is not a proof of anything.
   *
   *   store knows   node supplies              verdict
   *   ───────────   ───────────────────────    ──────────────────────────────────────────────────
   *   nothing       both id and genesis        adopt them — unless the id differs from the one
   *                                            this wallet was configured for, which is
   *                                            `wrongChain` (a new wallet built for chain 14 must
   *                                            not be pinned to an attacker's chain 15)
   *   nothing       one, or neither            `identityUnknown` — do not scan. A wallet must not
   *                                            pin itself to a chain nobody named.
   *   an identity   not every field it knows   `wrongChain`, `got` marked `unknown`
   *   an identity   every field it knows       must match all of them, else `wrongChain`
   */
  function chainVerdict(st, identity, configuredChainId) {
    const knows = { chainId: st.chain_id !== null, genesis: st.genesis !== null };
    const has = { chainId: identity.chainId !== null, genesis: identity.genesis !== null };
    const wrong = (got) => ({ kind: 'wrongChain', expected: { chainId: st.chain_id, genesis: st.genesis }, got });

    if (!knows.chainId && !knows.genesis) {
      if (!has.chainId || !has.genesis) return { kind: 'identityUnknown' };
      const configured = configuredChainId === undefined || configuredChainId === null || configuredChainId === ''
        ? null
        : configuredChainId;
      if (configured !== null && String(configured) !== String(identity.chainId)) {
        return {
          kind: 'wrongChain',
          expected: { chainId: configured, genesis: null },
          got: { chainId: identity.chainId, genesis: identity.genesis },
        };
      }
      // A first scan adopts what the node supplied, in full.
      return { kind: 'adopt' };
    }

    // `got` is built field by field on purpose: `identity` carries `reachable`, which is this
    // file's business and not something a banner should ever be handed.
    const got = { chainId: identity.chainId, genesis: identity.genesis };
    const missing = (knows.chainId && !has.chainId) || (knows.genesis && !has.genesis);
    if (missing) return wrong({ ...got, unknown: true });
    if (knows.chainId && String(st.chain_id) !== String(identity.chainId)) return wrong(got);
    if (knows.genesis && st.genesis !== identity.genesis) return wrong(got);
    // item 7: a store that knows only one half learns the other from a node whose known half
    // matches — otherwise a chain-id-only store accepts chain 14 with ANY genesis for ever.
    if (knows.chainId !== knows.genesis && (has.chainId && has.genesis)) {
      return { kind: 'ok', adoptMissing: { chainId: identity.chainId, genesis: identity.genesis } };
    }
    return { kind: 'ok' };
  }

  /**
   * The cached store, plus one transient marker for the caller. Used for the two outcomes that are
   * neither a successful scan nor an error — a node on another chain, and a node that is behind.
   * Nothing is persisted and nothing is merged: the marker is stripped before any write (TRANSIENT).
   */
  function withMarker(st, key, value) {
    const out = { ...st };
    out[key] = value;
    return out;
  }

  /**
   * The way out that is not a wipe. Clears the work cursors so the chain is re-read from the
   * start; with `{ forChain: true }` (a chain change) it also drops the notes, the sent rows, the
   * submissions and the block annotations, because they describe a chain this wallet is no longer
   * on. The vault, the settings and the keys are untouched — this is a cache reset, not a wipe.
   */
  async function rescan(spendKey, { forChain = false, onProgress, signal, client } = {}, settingsOverride) {
    // Written as a RESET, never merged: on a lost compare-and-set race the reset is re-applied to
    // whatever the winner wrote, not folded into it. Merging a reset is how it silently no-ops.
    let written = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      throwIfAborted(signal);
      const st = await loadStore();
      for (const key of WORK_CURSORS) st[key] = 0;
      st.head = 0;
      st.chain_id = null;
      st.genesis = null;
      if (forChain) {
        st.notes = [];
        st.sent = [];
        st.submissions = [];
        st.block_times = {};
        st.note_tx = {};
      }
      st.last_sync_ms = 0;
      // Every scan that loaded the store before this point must now abandon its page.
      st.reset_epoch = (st.reset_epoch || 0) + 1;
      try {
        // `previous` omitted and `reset` set: resetting the cursors IS the point, so neither the
        // monotonicity check nor the epoch check applies to this write.
        await persist(st, undefined, { reset: true });
        written = st;
        break;
      } catch (err) {
        if (!isStaleStoreError(err)) throw err;
        // Someone else wrote first; read their store and reset that one instead.
      }
    }
    if (!written) {
      const err = new Error(t('another tab kept changing this wallet; try the rescan again'));
      err.retryable = true;
      throw err;
    }
    onReset?.(written.reset_epoch);
    return scan(spendKey, { onProgress, signal, client }, settingsOverride);
  }

  /**
   * Trial-decrypt every new leaf, then mark spent notes from the nullifier set. `onProgress`
   * receives `{phase, scanned, total}`. Saves the store and returns it. `signal` aborts the paging
   * and rejects with an AbortError.
   */
  async function scan(spendKey, { onProgress, signal, client: given } = {}, settingsOverride) {
    throwIfAborted(signal);
    const s = settingsOverride || (await currentSettings());
    // One client for the whole scan. The caller may hand in the one it verified — and should:
    // resolving a fresh one here would let a node saved mid-scan collect a verdict it never
    // earned (see backend-wasm.js's `runScan`).
    const client = given || (await rpcFor(s));
    const st = await loadStore();
    const before = { ...st };
    const head0 = checkHead(await client.head({ signal })).height;

    // ---- is this the chain this store was built from? ----
    // A note store is a cache of ONE chain's tree. Merged into another chain's it invents history
    // — leaf indexes mean something else, heights mean something else, and nothing says so. The
    // identity is read on the first scan and checked on every one after; a mismatch scans nothing,
    // persists nothing, and hands the caller something the UI can act on.
    const identity = await chainIdentity(client, signal);
    const verdict = chainVerdict(st, identity, s && s.chainId);
    if (verdict.kind === 'wrongChain') {
      return withMarker(st, 'wrongChain', { expected: verdict.expected, got: verdict.got });
    }
    if (verdict.kind === 'identityUnknown') {
      // Blocking, not informational: a wallet that adopts an unnamed chain can never afterwards
      // tell that it has been moved to a different one.
      return withMarker(st, 'identityUnknown', true);
    }

    // ---- is this node behind this wallet? ----
    // Not an error and not a reason to move anything: a replica that has not caught up, or a node
    // restored from a snapshot. Scanning resumes by itself once its tip passes what we have read.
    if (st.scanned_height > 0 && head0 < st.scanned_height - 1) {
      return withMarker(st, 'behind', { tip: head0, wallet: st.scanned_height - 1 });
    }

    // A first scan adopts the identity the node gave in full; `chainVerdict` has already refused
    // anything less than that.
    if (verdict.kind === 'adopt') { st.chain_id = identity.chainId; st.genesis = identity.genesis; }
    // A store that knew only one half now learns the other, persisted with this scan's page.
    if (verdict.adoptMissing) {
      st.chain_id = verdict.adoptMissing.chainId;
      st.genesis = verdict.adoptMissing.genesis;
    }

    const { deposits, through: attestThrough, unknown: bridgeUnknown } = await rebuildableDeposits(client, spendKey, st, head0, signal, onProgress);
    // The tree's leaf count, when the node serves it: a page may never claim a leaf beyond it.
    let total = 0;
    let leafCount;
    try {
      total = checkTreeInfo(await client.treeInfo({ signal })).next_index;
      leafCount = total;
    } catch { /* a node without it: the continuity checks still apply, this one is skipped */ }

    // This wallet's own pk, from the core and from the key being scanned — asked for once, and
    // only by a scan that found a row to judge with it.
    let ownPkHex;
    const ownPk = async () => {
      if (ownPkHex === undefined) ownPkHex = String((await c.walletInfo(spendKey)).pk || '');
      return ownPkHex;
    };

    const placePage = async (rows) => {
      const res = await c.scanPage(spendKey, rows);
      // A rebuilt deposit takes precedence over whatever its envelope says.
      for (const r of rows) {
        const dep = deposits.get(r.cm);
        if (dep) { deposits.delete(r.cm); mergeNotes(st, [{ ...dep, index: r.index, height: r.height }]); }
      }
      mergeNotes(st, res.received);
      // VK-751: a row is Sent only when the note's creator is this wallet (see `sentRole`). What
      // this page says about its own leaves REPLACES what was stored for them, so a rescan also
      // removes a planted row a build from before the rule had kept.
      const opened = [...(Array.isArray(res.sent) ? res.sent : []), ...(Array.isArray(res.sent_unverified) ? res.sent_unverified : [])];
      const kept = [];
      if (opened.length) {
        const pk = await ownPk();
        for (const row of opened) {
          const role = sentRole(row, pk);
          if (role === 'sent') { const { unverified: _drop, ...clean } = row; kept.push(clean); }
          else if (role === 'unverified') kept.push({ ...row, unverified: true });
        }
      }
      const first = rows[0].index;
      const last = rows[rows.length - 1].index;
      st.sent = st.sent.filter((x) => !(x.index >= first && x.index <= last));
      mergeSent(st, kept);
      const next = intField('scan_page', 'next_index', res.next_index);
      // Our own trust boundary, so it costs nothing to close: the core cannot have seen a leaf
      // past the page it was handed, and one before `from` would move the cursor backwards.
      const from = rows[0].index;
      if (next < from) throw new Error(`the core reported next_index ${next} for a page starting at ${from}`);
      return Math.min(next, from + rows.length);
    };

    /**
     * One page of leaves from `from`, held to the request and to the tree's leaf count. **The tree
     * grows while a scan pages it**: a block can land between `rand_getTreeInfo` and a page, and
     * on a busy chain one does (chain 19, 2026-10-01: a page at leaf 24 against a count of 24).
     * A page that reaches past the count read so far is checked against the count read AGAIN,
     * from the same node — still never a leaf the node itself says it has not grown.
     */
    const pageFrom = async (from) => {
      const raw = await client.commitments(from, PAGE, { signal });
      const last = Array.isArray(raw) && raw.length > 0 ? raw[raw.length - 1] : null;
      if (Number.isSafeInteger(leafCount) && last && Number.isSafeInteger(last.index) && last.index >= leafCount) {
        try {
          leafCount = Math.max(leafCount, checkTreeInfo(await client.treeInfo({ signal })).next_index);
          total = leafCount;
        } catch (err) {
          if (err && err.name === 'AbortError') throw err;
          /* the count stays as it was, and the page is held to it */
        }
      }
      return checkCommitments(raw, { from, limit: PAGE, leafCount });
    };

    for (;;) {
      throwIfAborted(signal);
      const cursorBefore = st.scanned_index;
      const rows = await pageFrom(cursorBefore);
      if (rows.length === 0) break;
      const next = await placePage(rows);
      st.scanned_index = Math.max(st.scanned_index, next);
      if (st.scanned_index <= cursorBefore) throw new Error(`rand_getCommitments returned ${rows.length} rows from ${cursorBefore} without advancing`);
      onProgress?.({ phase: 'notes', scanned: st.scanned_index, total });
      await persist(st, before);
    }
    // A deposit whose leaf sits below the cursor: re-offer the leaves from the start, once.
    let from = 0;
    while (deposits.size > 0) {
      throwIfAborted(signal);
      const cursorBefore = from;
      const rows = await pageFrom(cursorBefore);
      if (rows.length === 0) throw new Error(`${deposits.size} rebuilt deposit(s) match no leaf of the tree`);
      await placePage(rows);
      from = Math.max(from, rows[rows.length - 1].index + 1);
      if (from <= cursorBefore) throw new Error('rand_getCommitments did not advance');
    }
    // Every deposit found for [scanned_attest_height, attestThrough] is now in `st.notes`, so the
    // cursor may move — and it is written in the same save as the notes it covers, below.
    // `attestThrough` is the last height actually EXAMINED, never the node's claimed tip.
    st.scanned_attest_height = Math.max(st.scanned_attest_height, attestThrough + 1);

    // Head read *before* paging nullifiers, so every block up to it is covered by the pages.
    const headBefore = checkHead(await client.head({ signal })).height;
    const startedAt = st.scanned_height;
    let cursor = st.scanned_height;
    for (let page = 0; ; page += 1) {
      throwIfAborted(signal);
      if (cursor > headBefore) break; // caught up with what this node claims to have
      if (page >= MAX_HEIGHT_PAGES_PER_SCAN) break; // enough for one scan; the next one continues
      if (cursor - startedAt >= MAX_HEIGHTS_PER_SCAN) break; // …and enough ground, however it moved
      const from = cursor;
      // Validated against the request: a prefix of the ordered set, sorted, nothing below `from`,
      // nothing above the tip this node reported. See THE CURSOR RULE above.
      const rows = checkNullifiers(
        await client.nullifiers(from, PAGE, { signal }),
        { from, limit: PAGE, tip: headBefore },
      );
      const set = new Set(rows.map((r) => r.nullifier));
      for (const n of st.notes) if (set.has(n.nf)) n.spent = true;

      if (rows.length < PAGE) {
        // A claim of absence from `from` onwards. Evidence for the rows (there are none); the
        // reach of the claim is the node's tip, taken one span at a time.
        const next = Math.min(from + HEIGHT_SPAN, headBefore + 1);
        cursor = Math.max(cursor + 1, next); // always progress, so the loop cannot spin
        if (cursor > headBefore) { cursor = headBefore + 1; break; }
        onProgress?.({ phase: 'spends', scanned: cursor, total: headBefore });
        continue;
      }

      // A full page is a prefix: [from, last) is complete, `last` itself may be truncated, so the
      // cursor stops AT `last` and reads it again. Clamped to one span — clamping down only costs
      // a re-read, and it is what stops a page of rows all claiming `tip - 1` from carrying the
      // cursor over every height in between.
      const last = rows[rows.length - 1].height;
      if (last === from) {
        // The condition fires at exactly PAGE too: a full page that never left `from` means the
        // block holds at least that many, and this wallet cannot page inside one height.
        const err = new Error(t('block {height} has {n} or more nullifiers; this wallet cannot page inside one block', { height: from, n: PAGE }));
        err.name = 'NodeLimitError';
        err.code = 'too_many_nullifiers_in_block';
        throw err;
      }
      cursor = Math.min(last, from + HEIGHT_SPAN);
      onProgress?.({ phase: 'spends', scanned: cursor, total: headBefore });
    }
    // Only as far as the pages actually covered. Never `headBefore + 1` on the node's say-so.
    st.scanned_height = Math.max(st.scanned_height, Math.min(cursor, headBefore + 1));
    const readThrough = st.scanned_height - 1;
    // The chain's proof window (fullnode #118: 1024 on chain 20, 256 without the field), read only
    // when something is waiting on it, clamped as the core clamps it. A note released before the
    // window ends could be spent again while its first submission can still land.
    const waiting = st.notes.some((n) => n.pending != null) || st.submissions.some((sub) => sub.status === 'pending');
    let window = PROOF_WINDOW_MIN;
    if (waiting) {
      try {
        const w = (await chainLimitsOf(client, signal)).proofWindowBlocks;
        window = Math.min(Math.max(w ?? PROOF_WINDOW_MIN, PROOF_WINDOW_MIN), PROOF_WINDOW_MAX);
      } catch (err) {
        if (err && err.name === 'AbortError') throw err;
        // Unread: the longest window this wallet accepts, so nothing is released early.
        window = PROOF_WINDOW_MAX;
      }
    }
    for (const n of st.notes) {
      if (n.pending != null && (await c.pendingCleared(n, readThrough, window))) n.pending = null;
    }
    // Submissions: resolved when their nullifiers are spent or their window has passed.
    for (const sub of st.submissions) {
      if (sub.status !== 'pending') continue;
      const spent = st.notes.filter((n) => sub.spent_indices?.includes(n.index));
      if (spent.length && spent.every((n) => n.spent)) sub.status = 'committed';
      else if (readThrough > sub.time + window) sub.status = 'expired';
    }
    if (annotate) await annotateBlocks(client, st, signal);
    st.head = headBefore;
    st.last_sync_ms = Date.now();
    throwIfAborted(signal);
    await persist(st, before);
    // Transient, never persisted: things the caller should know about THIS scan.
    if (bridgeUnknown) st.bridgeUnknown = true;
    return st;
  }

  /** Fetch the anchor and one witness per input, refetching if the tree moved (3 attempts). */
  async function anchorAndWitnesses(client, chosen, signal) {
    for (let attempt = 1; ; attempt++) {
      throwIfAborted(signal);
      const anchor = checkAnchor(await client.anchor({ signal }));
      const paths = [];
      let moved = false;
      for (const n of chosen) {
        const w = checkWitness(await client.witness(n.index, { signal }));
        if (!w) throw new Error(`no leaf at index ${n.index}`);
        if (w.root !== anchor.root) { moved = true; break; }
        paths.push(w.path);
      }
      if (!moved) return { anchor, paths };
      if (attempt >= 3) throw new Error(t('the tree moved while fetching witnesses; retry'));
    }
  }

  /**
   * Plan, prove and submit a transfer — of RAND, or of an RPL token. `onPhase` receives 'select' |
   * 'witness' | 'prove' | 'submit' | 'wait'. Resolves with the submission record; the proof runs
   * in the core worker.
   *
   * Chain 14 made this ONE shape for both. The bundle has four slots in two groups: slots 0–1 for
   * a private asset `A`, slots 2–3 for RAND. `asset: 0` means every slot is RAND and the fee comes
   * out of the same notes as the value — exactly the pre-chain-14 transfer. `asset >= 1` spends
   * notes of that token from slots 0–1 and pays the RAND fee from slots 2–3, **in the same single
   * proof**; a wallet holding the token and no RAND cannot send it, and `plan_transfer` refuses
   * that here, before a witness is fetched.
   *
   * Both groups' witnesses come from ONE `anchorAndWitnesses` call, because `prove_transfer` takes
   * a single `anchor_height`/`anchor_root` and the bundle is folded against one root.
   *
   * A wasm shell reaches it only with a paired prover: a bundle proof peaks at ~6.2 GB and wasm32
   * stops at 4 GiB, so the proof is made by `prove` — the backend's hook that seals the witness to
   * the prover through the core's `prepare_transfer` and returns `finish_proof`'s result, the same
   * shape `prove_transfer` returns. Without the hook the core proves here. Either way the request
   * carries the chain's bundle guest and FRI profile (`proofParamsOf`), and everything after the proof is
   * `completeSend`.
   */
  async function send(spendKey, { to, asset = 0, amountUnits, feeUnits, memo = '', wait = true, onPhase, signal, client: given, identity, prove }, settingsOverride) {
    const s = settingsOverride || (await currentSettings());
    // The client the caller verified, for every step: the fee, the anchor, the witnesses, the
    // broadcast and every retry. A transfer assembled from two nodes is not a transfer.
    const client = given || (await rpcFor(s));
    const index = Number(asset) || 0;
    onPhase?.('select');
    const st = await scan(spendKey, { signal, client }, s);
    // The core's own selection, for both groups at once. Everything it can refuse — not enough of
    // the token, no spendable RAND for the fee, more than two notes either side — is refused here,
    // before a single witness is fetched and long before a proof is started.
    const plan = await c.planTransfer({
      notes: st.notes, asset: index, amount: String(amountUnits), fee: String(feeUnits),
    });
    const inputs = plan.inputs || [];
    const feeInputs = plan.fee_inputs || [];
    onPhase?.('witness');
    // The envelope size is the chain's, read from the same verified client as everything else,
    // before the witnesses — a reply this wallet cannot use refuses the send while nothing has
    // been proved. The core refuses a non-empty memo on a chain that reports `null`, also before
    // proving (wallet-core's `envelope_format_for`).
    const { envelopeBytes, maxProofBytes, bundleGasLimit } = await chainLimitsOf(client, signal);
    const { hcBundle, hcAuth, profile } = await proofParamsOf(client, signal);
    const { anchor, paths } = await anchorAndWitnesses(client, [...inputs, ...feeInputs], signal);
    // A remote prover reports its own 'prove' phases (queued, proving); the device reports one.
    if (typeof prove !== 'function') onPhase?.('prove');
    const provenChainId = provenChainIdOf(st, identity);
    const request = {
      spend_key: spendKey,
      chain_id: provenChainId,
      ...(provenGenesisOf(st, identity) ? { genesis: provenGenesisOf(st, identity) } : {}),
      to,
      asset: index,
      amount: String(amountUnits),
      fee: String(plan.fee ?? feeUnits),
      anchor_height: anchor.height,
      anchor_root: anchor.root,
      inputs: inputs.map((note, i) => ({ note, path: paths[i] })),
      // Empty for a RAND transfer, and the core refuses a non-empty one there: on chain 14 a RAND
      // transfer's fee comes out of `inputs` itself.
      fee_inputs: feeInputs.map((note, i) => ({ note, path: paths[inputs.length + i] })),
      profile,
      // Sealed with the payment only; change and dummies carry an empty field of the same size.
      memo: String(memo ?? ''),
      envelope_bytes: envelopeBytes,
      // Chain 18's pinned bundle gas (`null` without a gas section): the core refuses a chain
      // whose pin its guest does not declare, before anything is built.
      bundle_gas_limit: bundleGasLimit,
      // The chain's guests, for the device's proof and the prover's alike: a proof of this build's
      // default guest would be refused by a chain that pins another, and on a split-authorisation
      // chain the core makes the auth proof here, from the spend key, whoever proves the bundle.
      ...guestFields(hcBundle, hcAuth),
    };
    const res = typeof prove === 'function'
      ? await prove({ kind: 'transfer', request, maxProofBytes, hcBundle, hcAuth, meta: { to, memo: String(memo ?? '') }, onPhase, signal })
      : await c.proveTransfer(request);
    return completeSend(spendKey, res, { to, memo, wait, onPhase, signal, client }, s);
  }

  /**
   * Everything a transfer does once its proof exists: submit, record, wait, re-scan. Split out of
   * `send` so a proof finished by a remote prover after the popup that asked for it closed
   * (`send.resume`, backend-shared.js) is submitted by exactly the same code.
   */
  async function completeSend(spendKey, res, { to, memo = '', wait = true, onPhase, signal, client: given }, settingsOverride) {
    const s = settingsOverride || (await currentSettings());
    const client = given || (await rpcFor(s));
    // The last point at which nothing has left this device. Past it a failure means the outcome is
    // unknown, not "not sent" (see ui/backend.js on `send.send`'s rejection fields).
    throwIfAborted(signal);
    onPhase?.('submit');
    const hash = checkSubmitted('rand_sendTransaction', await client.sendTransaction(res.tx_hex));
    const fresh = await loadStore();
    for (const n of fresh.notes) if (res.spent_indices.includes(n.index)) n.pending = res.time;
    const toInfo = await c.parseAddress(to);
    const submission = {
      hash, to, to_pk: toInfo.pk, asset: Number(res.asset) || 0,
      amount: res.amount, change: res.change, fee_change: res.fee_change,
      fee: res.fee, time: res.time, tier: res.tier,
      proof_bytes: res.proof_bytes,
      // **The PAYMENT's key and leaf, never `tx_keys[0]`/`commitments[0]`.** Those arrays are four
      // wide and in SLOT order since chain 14, and slot 0 is the payment only for a token: for a
      // RAND transfer it is a zero-value dummy sealed to a throwaway wallet that `build_bundle`
      // generated and dropped, so its key opens nothing, for anybody, including this sender. The
      // core resolves the right slot and reports these two scalars precisely so no client has to.
      tx_key: res.payment_tx_key, commitment: res.payment_commitment,
      spent_indices: res.spent_indices, status: 'pending', created_ms: Date.now(),
    };
    // The sender's own copy of what it wrote: the chain will hand it back through `ovk` on the
    // next scan too, but a pending transfer is shown from this record until then.
    if (memo) submission.memo = String(memo);
    fresh.submissions.unshift(submission);
    await persist(fresh);
    if (wait) {
      onPhase?.('wait');
      const committed = await waitForTransaction(client, hash, COMMIT_TIMEOUT_MS);
      if (committed) {
        const after = await loadStore();
        const sub = after.submissions.find((x) => x.hash === hash);
        if (sub) { sub.status = 'committed'; sub.height = committed.height; }
        await persist(after);
        // The SAME client the gate verified for this send — not a fresh one. Calling `scan` with
        // no client here would let it resolve its own via `rpcFor(s)`, which reads whatever
        // `settings.rpcUrl` says *now*; a node saved between 'submit' and here would collect a
        // verdict it never earned, exactly the bug `requireVerifiedChain()` exists to prevent.
        await scan(spendKey, { client }, s);
      }
    }
    return submission;
  }

  /**
   * Plan, prove and submit a **bridge burn**: `amount` of an RPL token leaves the shielded pool
   * for `to` on `to_chain`, redeeming the coin `token` there, paid for in RAND.
   * `onPhase` receives 'select' | 'witness' | 'prove' | 'submit' | 'wait'.
   *
   * Since chain 14 this is `send()`'s shape almost exactly — **one bundle, one proof** — with two
   * differences, both the chain's:
   *
   *   1. **It names the coin it redeems.** One RPL token can be backed by several coins on several
   *      chains (zUSD is seven), and `Action::BridgeBurn` carries `(to_chain, token)`. A pair that
   *      does not back this asset, or a coin that is not holding enough, is refused by the ledger
   *      — which is why `bridge.withdraw` (backend-shared.js) puts the whole question to the
   *      core's `burn_is_possible` against a fetched `rand_getBridgeState` before any of this runs.
   *      `wallet-core` does no I/O, and neither does this function's plan step, so unless it
   *      happens there it does not happen at all.
   *   2. **Nothing is addressed to anybody inside the pool.** Every output comes back to this
   *      wallet; the recipient lives in the action's `to_chain`/`to`. So `payment_slot`,
   *      `payment_tx_key` and `payment_commitment` come back as `null`, there is no `to_pk` and no
   *      transaction key to hand over, and the submission record is what Activity shows.
   *
   * The token group and the RAND fee group are slots 0–1 and 2–3 of the SAME bundle, so their
   * witnesses come from ONE `anchorAndWitnesses` call folded against one root — `prove_burn` takes
   * a single anchor and the ledger checks the bundle against it. Chain 13's two bundles, its
   * "asset bundle first, fee bundle second" ordering and its `'prove-asset'` phase are all gone.
   */
  async function burn(spendKey, {
    asset, amountUnits, relayerFeeUnits = '0', toChain, token, to, feeUnits,
    wait = true, onPhase, signal, client: given, identity, prove,
  }, settingsOverride) {
    const s = settingsOverride || (await currentSettings());
    const client = given || (await rpcFor(s));
    onPhase?.('select');
    const st = await scan(spendKey, { signal, client }, s);
    const plan = await c.planBurn({
      notes: st.notes,
      asset: Number(asset),
      amount: String(amountUnits),
      // Always explicit: the UI has already shown this number to the user as part of an estimate,
      // and `prove_burn` has no default of its own, so the plan and the proof must agree.
      ...(feeUnits === undefined || feeUnits === null ? {} : { fee: String(feeUnits) }),
    });
    const assetInputs = plan.inputs || [];
    const feeInputs = plan.fee_inputs || [];
    onPhase?.('witness');
    // A burn carries no memo, but its change and dummies are sealed at the chain's size all the
    // same (see `envelopeBytesOf`).
    const { envelopeBytes, maxProofBytes, bundleGasLimit } = await chainLimitsOf(client, signal);
    const { hcBundle, hcAuth, profile } = await proofParamsOf(client, signal);
    // One fetch for both groups, so the whole bundle is folded against the same root.
    const { anchor, paths } = await anchorAndWitnesses(client, [...assetInputs, ...feeInputs], signal);
    if (typeof prove !== 'function') onPhase?.('prove');
    const provenChainId = provenChainIdOf(st, identity);
    const request = {
      spend_key: spendKey,
      chain_id: provenChainId,
      ...(provenGenesisOf(st, identity) ? { genesis: provenGenesisOf(st, identity) } : {}),
      asset: Number(asset),
      amount: String(amountUnits),
      relayer_fee: String(relayerFeeUnits ?? '0'),
      to_chain: Number(toChain),
      token: String(token),
      to: String(to),
      fee: String(plan.fee),
      anchor_height: anchor.height,
      anchor_root: anchor.root,
      inputs: assetInputs.map((note, i) => ({ note, path: paths[i] })),
      fee_inputs: feeInputs.map((note, i) => ({ note, path: paths[assetInputs.length + i] })),
      profile,
      envelope_bytes: envelopeBytes,
      bundle_gas_limit: bundleGasLimit,
      ...guestFields(hcBundle, hcAuth),
    };
    const res = typeof prove === 'function'
      ? await prove({ kind: 'burn', request, maxProofBytes, hcBundle, hcAuth, meta: {}, onPhase, signal })
      : await c.proveBurn(request);
    return completeBurn(spendKey, res, { wait, onPhase, signal, client }, s);
  }

  /** `completeSend` for a burn: submit, record, wait, re-scan. */
  async function completeBurn(spendKey, res, { wait = true, onPhase, signal, client: given }, settingsOverride) {
    const s = settingsOverride || (await currentSettings());
    const client = given || (await rpcFor(s));
    // The last point at which nothing has left this device.
    throwIfAborted(signal);
    onPhase?.('submit');
    const hash = checkSubmitted('rand_sendTransaction', await client.sendTransaction(res.tx_hex));
    const fresh = await loadStore();
    // Both groups' inputs, the token's notes first then RAND — `spent_indices`' documented order.
    for (const n of fresh.notes) if (res.spent_indices.includes(n.index)) n.pending = res.time;
    const submission = {
      hash, kind: 'burn', asset: res.asset, amount: res.amount, relayer_fee: res.relayer_fee,
      // `token` and `to` come back normalized (lower-cased, `0x` stripped); the bytes are unchanged.
      to_chain: res.to_chain, token: res.token, to: res.to,
      change: res.change, fee: res.fee, fee_change: res.fee_change, time: res.time, tier: res.tier,
      proof_bytes: res.proof_bytes, spent_indices: res.spent_indices,
      // No `tx_key` and no `commitment`: a burn pays nobody inside the pool, so the core's three
      // `payment_*` fields are present and null, and there is nothing to disclose to anybody.
      status: 'pending', created_ms: Date.now(),
    };
    fresh.submissions.unshift(submission);
    await persist(fresh);
    if (wait) {
      onPhase?.('wait');
      const committed = await waitForTransaction(client, hash, COMMIT_TIMEOUT_MS);
      if (committed) {
        const after = await loadStore();
        const sub = after.submissions.find((x) => x.hash === hash);
        if (sub) { sub.status = 'committed'; sub.height = committed.height; }
        await persist(after);
        // The SAME client the gate verified, for the same reason `send` does it.
        await scan(spendKey, { client }, s);
      }
    }
    return submission;
  }

  /**
   * Everything an RPL-2 invoke can be refused for **without proving anything**, and its price:
   * `request` is `normalizeInvokeRequest`'s (ui/engine/invoke.js). In this order, the cheapest
   * question first:
   *
   *   1. the chain runs programs at all (`rand_getLimits.program_state`) — `PROGRAMS_UNSUPPORTED`;
   *   2. the program exists, and its code and public input are what the core will prove against
   *      (`dry_run_invoke` hashes them to the id; a node serving other code is refused there);
   *   3. every cell the site read is still what the chain holds — `STALE_READ`, which the site
   *      answers by re-quoting (the chain would refuse the same transaction `StaleRead`, after the
   *      proofs were paid for);
   *   4. the program accepts the transition (`dry_run_invoke`: the emulator, no proof) — its tier
   *      and gas, which price the fee;
   *   5. the fee: `rand_estimateFee {"kind":"invoke"}` at that tier and gas, the proof's bytes
   *      quoted at the chain's cap as the CLI quotes them (`hardened_call_quote_bytes`: the fee is
   *      in the bundle, which the call proof commits to, so it is fixed before the proof exists),
   *      plus `cell_fee` per cell the writes create;
   *   6. the vault covers what the transition pays out — `VAULT_SHORT`;
   *   7. this wallet's notes cover the deposit and the fee (`plan_invoke`) — `INSUFFICIENT_FUNDS`.
   *
   * Returns `{transition, dry, fee, cells, limits, plan, notes}`. `client` is the caller's verified
   * one: every read of a quote comes from the node the invoke will be submitted to.
   */
  async function quoteInvoke(spendKey, request, { signal, client: given, scanFirst = true } = {}, settingsOverride) {
    const s = settingsOverride || (await currentSettings());
    const client = given || (await rpcFor(s));
    const limits = await chainLimitsOf(client, signal);
    if (!limits.programState) {
      throw invokeError('PROGRAMS_UNSUPPORTED', t('This chain does not run programs yet, so Rand Wallet cannot send this. Nothing was sent.'));
    }
    const program = request.program;
    const code = checkProgramCode(await client.getProgramCode(program, { signal }));
    if (!code) throw invokeError('NO_PROGRAM', t('There is no program {program}… on this chain. Nothing was sent.', { program: program.slice(0, 12) }));
    const publicHex = checkProgramPublic(await client.getProgramPublic(program, { signal })) ?? '';
    const live = async (key) => {
      const v = checkProgramCell(await client.getProgramCell(program, key, { signal }), key);
      if (v === null) throw invokeError('PROGRAMS_UNSUPPORTED', t('This chain does not run programs yet, so Rand Wallet cannot send this. Nothing was sent.'));
      return v;
    };
    for (const r of request.reads) {
      // eslint-disable-next-line no-await-in-loop -- a handful of cells, one node, in order
      if ((await live(r.key)) !== r.value) {
        throw invokeError('STALE_READ', t('The pool changed since this page read it. Nothing was sent; the site can quote again.'));
      }
    }
    const cells = await createdCells(request, live);
    const transition = {
      program,
      program_code: code,
      public_hex: publicHex,
      private_inputs: request.inputs,
      reads: request.reads,
      writes: request.writes,
      inflow: request.inflow,
      pays: request.pays,
      mints: request.mints,
    };
    let dry;
    try {
      dry = await c.dryRunInvoke(transition);
    } catch (err) {
      throw invokeError('PROGRAM_REFUSED', t('The program would not accept this request, so nothing was sent: {reason}', { reason: (err && err.message) || err }));
    }
    // Under a `gas` section (`bundle_gas_limit` set: chain 18 and later) the call is priced by the
    // gas it declares and every byte of its proof; without one, by tier alone.
    const gasSection = limits.bundleGasLimit !== null;
    const spec = {
      kind: 'invoke',
      tier: dry.tier,
      keccak_log_height: dry.keccak_log_height,
      sha256_log_height: dry.sha256_log_height,
      created_cells: cells,
      ...(gasSection ? { gas: dry.gas_limit, bytes: limits.maxProofBytes ?? DEFAULT_PROOF_CAP } : {}),
    };
    const fee = checkFee(await client.estimateFee(spec, { signal }));
    if (request.pays.length > 0) {
      const vault = checkProgramVault(await client.getProgramVault(program, { signal }));
      const short = vaultShortfall(request, vault || []);
      if (short) {
        throw invokeError('VAULT_SHORT', t('The pool does not hold enough to pay this out. Nothing was sent; the site can quote again.'));
      }
    }
    const st = scanFirst ? await scan(spendKey, { signal, client }, s) : await loadStore();
    let plan;
    try {
      plan = await c.planInvoke({
        notes: st.notes || [],
        burn_r: request.inflow.rand,
        burn_asset: request.inflow.kind === 'none' ? 0 : request.inflow.asset,
        burn_a: request.inflow.kind === 'none' ? '0' : request.inflow.amount,
        fee,
      });
    } catch (err) {
      throw invokeError('INSUFFICIENT_FUNDS', t('Rand Wallet does not hold enough to cover this and its network fee: {reason}', { reason: (err && err.message) || err }));
    }
    return { transition, dry, fee: String(plan.fee ?? fee), cells, limits, plan, notes: st.notes || [], st };
  }

  /**
   * Quote, prove and submit an RPL-2 invoke. `onPhase` receives 'select' | 'witness' | 'prove' |
   * 'submit' | 'wait'. Resolves with the submission record.
   *
   * The quote is taken again here, whatever the approval window showed, because time has passed:
   * the cells may have moved and the notes may be spent. **The anchor is taken last**, after every
   * other read and right before the proofs: the bundle's `time` is the anchor's height, and the
   * chain refuses a bundle more than 256 blocks behind its tip when the transaction arrives — on a
   * three-second chain, under thirteen minutes for the call proof (made here), the auth proof (made
   * here) and the bundle proof (here, or at the paired prover through `prove`).
   */
  async function invoke(spendKey, { request, wait = true, onPhase, signal, client: given, identity, prove }, settingsOverride) {
    const s = settingsOverride || (await currentSettings());
    const client = given || (await rpcFor(s));
    onPhase?.('select');
    const q = await quoteInvoke(spendKey, request, { signal, client }, s);
    const inputs = q.plan.inputs || [];
    const feeInputs = q.plan.fee_inputs || [];
    onPhase?.('witness');
    const { hcBundle, hcAuth, profile } = await proofParamsOf(client, signal);
    const { anchor, paths } = await anchorAndWitnesses(client, [...inputs, ...feeInputs], signal);
    if (typeof prove !== 'function') onPhase?.('prove');
    const provenChainId = provenChainIdOf(q.st, identity);
    const req = {
      spend_key: spendKey,
      chain_id: provenChainId,
      ...(provenGenesisOf(q.st, identity) ? { genesis: provenGenesisOf(q.st, identity) } : {}),
      ...q.transition,
      fee: q.fee,
      tier: q.dry.tier,
      gas_limit: q.limits.bundleGasLimit !== null ? q.dry.gas_limit : null,
      anchor_height: anchor.height,
      anchor_root: anchor.root,
      inputs: inputs.map((note, i) => ({ note, path: paths[i] })),
      fee_inputs: feeInputs.map((note, i) => ({ note, path: paths[inputs.length + i] })),
      profile,
      envelope_bytes: q.limits.envelopeBytes,
      bundle_gas_limit: q.limits.bundleGasLimit,
      ...(q.limits.maxProofBytes ? { max_proof_bytes: q.limits.maxProofBytes } : {}),
      ...guestFields(hcBundle, hcAuth),
    };
    const res = typeof prove === 'function'
      ? await prove({ kind: 'invoke', request: req, maxProofBytes: q.limits.maxProofBytes, hcBundle, hcAuth, meta: { program: request.program }, onPhase, signal })
      : await c.proveInvoke(req);
    return completeInvoke(spendKey, res, { wait, onPhase, signal, client }, s);
  }

  /** `completeSend` for an invoke: submit, record, wait, re-scan. A stale read refused by the
   *  chain at submit is `STALE_READ`, like one caught by the quote. */
  async function completeInvoke(spendKey, res, { wait = true, onPhase, signal, client: given }, settingsOverride) {
    const s = settingsOverride || (await currentSettings());
    const client = given || (await rpcFor(s));
    throwIfAborted(signal);
    onPhase?.('submit');
    let hash;
    try {
      hash = checkSubmitted('rand_sendTransaction', await client.sendTransaction(res.tx_hex));
    } catch (err) {
      if (isStaleRead(err)) {
        throw invokeError('STALE_READ', t('The pool changed while this was being proved. Nothing was sent; the site can quote again.'));
      }
      throw err;
    }
    const fresh = await loadStore();
    for (const n of fresh.notes) if ((res.spent_indices || []).includes(n.index)) n.pending = res.time;
    const submission = {
      hash, kind: 'invoke', program: res.program, asset: Number(res.asset) || 0,
      burn_r: res.burn_r, burn_asset: res.burn_asset, burn_a: res.burn_a,
      // What the transition pays this wallet: the notes the next scan finds by trial decryption.
      payouts: (res.payouts || []).map((n) => ({ asset: Number(n.asset) || 0, amount: String(n.amount) })),
      change: res.change, fee: res.fee, fee_change: res.fee_change, time: res.time, tier: res.tier,
      proof_bytes: res.proof_bytes, spent_indices: res.spent_indices || [],
      status: 'pending', created_ms: Date.now(),
    };
    fresh.submissions.unshift(submission);
    await persist(fresh);
    if (wait) {
      onPhase?.('wait');
      const committed = await waitForTransaction(client, hash, COMMIT_TIMEOUT_MS);
      if (committed) {
        const after = await loadStore();
        const sub = after.submissions.find((x) => x.hash === hash);
        if (sub) { sub.status = 'committed'; sub.height = committed.height; }
        await persist(after);
        await scan(spendKey, { client }, s);
      }
    }
    return submission;
  }

  /** Testnet faucet: RAND into a note only this wallet can open. */
  async function faucet(spendKey, address, settingsOverride) {
    const s = settingsOverride || (await currentSettings());
    const client = await rpcFor(s);
    const hash = checkSubmitted('rand_mint', await client.mint(address));
    const st = await loadStore();
    st.submissions.unshift({ hash, kind: 'faucet', amount: '100000000000', status: 'pending', created_ms: Date.now(), time: st.head || 0 });
    await persist(st);
    const committed = await waitForTransaction(client, hash, COMMIT_TIMEOUT_MS);
    const after = await loadStore();
    const sub = after.submissions.find((x) => x.hash === hash);
    if (sub) sub.status = committed ? 'committed' : 'pending';
    await persist(after);
    if (committed) await scan(spendKey, {}, s);
    return hash;
  }

  return {
    scan, rescan, send, burn, completeSend, completeBurn, quoteInvoke, invoke, completeInvoke, faucet, loadStore, persist, core: c, rpcFor, activity, balanceOf, isSpendable, anchorAndWitnesses,
    // Exposed so a backend can prove the chain WITHOUT scanning — the gate in front of send and
    // faucet is two RPC calls, not a page of leaves.
    chainIdentity, chainVerdict,
  };
}

export async function waitForTransaction(client, hash, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    // Validated: its `height` ends up on a submission record, and from there in the UI.
    const r = checkTransaction(await client.getTransaction(hash));
    if (r) return r;
    await new Promise((r2) => setTimeout(r2, 1500));
  }
  return null;
}

/** Everything the Activity list shows, newest first. A committed payment appears once: the
 * submission record (which carries the hash and the transaction key) wins over the `sent` row
 * the scan later finds for the same note. */
export function activity(store) {
  const rows = [];
  for (const n of store.notes) {
    if (toUnits(n.amount) === 0n) continue; // zero-value change notes are real leaves that buy nothing
    rows.push({ kind: 'received', index: n.index, amount: n.amount, asset: n.asset, height: n.height, from: n.from, spent: n.spent, pending: n.pending != null, note: n, memo: n.memo ?? null, sort: n.height });
  }
  const subs = store.submissions || [];
  for (const s of store.sent) {
    // VK-751: a row whose creator is a chain constant is not known to be this wallet's doing. It
    // is its own kind, and it neither stands in for a submission nor dates one.
    if (s.unverified) {
      rows.push({ kind: 'sent_unverified', index: s.index, amount: s.amount, asset: s.asset, height: s.height, to_pk: s.to_pk, memo: s.memo ?? null, sort: s.height });
      continue;
    }
    const sub = subs.find((x) => x.to_pk === s.to_pk && x.amount === s.amount && x.time === s.time);
    if (sub) { if (!sub.height) sub.height = s.height; continue; }
    rows.push({ kind: 'sent', index: s.index, amount: s.amount, asset: s.asset, height: s.height, to_pk: s.to_pk, memo: s.memo ?? null, sort: s.height });
  }
  for (const s of subs) rows.push({ kind: s.kind === 'faucet' ? 'faucet' : 'submission', hash: s.hash, amount: s.amount, status: s.status, created_ms: s.created_ms, sub: s, height: s.height || 0, sort: s.height || Number.MAX_SAFE_INTEGER });
  return rows.sort((a, b) => (b.sort || 0) - (a.sort || 0) || (b.created_ms || 0) - (a.created_ms || 0) || (b.index || 0) - (a.index || 0));
}
