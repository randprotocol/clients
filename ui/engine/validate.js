// Every value this wallet takes from a node, checked before it is believed.
//
// A node is not trusted infrastructure: it is a remote server the user named in Settings, and on
// this chain it is also the only thing that can be wrong about the tree without the wallet
// noticing. The failure this file exists to prevent is not a crash — it is a *silently poisoned
// note store*. `Math.max(...rows.map(r => r.height))` over a row whose `height` is a string is
// `NaN`; `NaN` flows into the scan cursor, IndexedDB's structured clone stores `NaN` happily, and
// every later scan then pages from `NaN`, never clears a pending note and never advances. Only a
// wipe recovers. So: no value from a node reaches arithmetic, a cursor or the persisted store
// without passing through here first.
//
// The rules are deliberately strict and deliberately boring. Integers must be *safe* non-negative
// integers (a block height past 2^53 would already be a lie, and `Number` cannot hold it anyway);
// hex is matched by pattern and bounded by length; amounts are decimal digit strings, never
// `Number`; arrays may not be longer than the page that was asked for.
//
// Errors are `NodeReplyError`, whose message names the RPC method and what was wrong with it. It
// never contains more than a short excerpt of the payload: an error string ends up in a banner, a
// log and possibly a bug report, and a node controls every byte of what it sent.

import { t } from '../i18n.js';

export class NodeReplyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'NodeReplyError';
  }
}

/** At most 80 characters of whatever the node sent, for an error message. */
function excerpt(value) {
  let text;
  try {
    text = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    text = String(value);
  }
  text = String(text ?? 'undefined').replace(/\s+/g, ' ');
  return text.length > 80 ? `${text.slice(0, 77)}…` : text;
}

function fail(method, what, value) {
  throw new NodeReplyError(`${method}: ${what}${value === undefined ? '' : ` (${excerpt(value)})`}`);
}

// ------------------------------------------------------------------------------- primitives ---

/** A safe non-negative integer, accepted as a number only. */
export function intField(method, what, value, { max = Number.MAX_SAFE_INTEGER } = {}) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max) {
    fail(method, t('{field} is not a non-negative integer', { field: what }), value);
  }
  return value;
}

/** Hex of an exact length (a commitment, a nullifier, a root: 64 characters). */
export function hexField(method, what, value, length) {
  if (typeof value !== 'string' || value.length !== length || !/^[0-9a-fA-F]*$/.test(value)) {
    fail(method, t('{field} is not {n} hex characters', { field: what, n: length }), value);
  }
  return value;
}

/**
 * What one note envelope may be, taken from the chain rather than guessed.
 *
 * `randprotocol-core`'s `MAX_ENVELOPE_BYTES` is 2048 for all four parts together, and its own
 * fixture is ML-KEM-768's 1088-byte ciphertext plus 60 + 60 + 140 bytes of sealed material
 * (`core/vendor/fullnode/crates/randprotocol-core/src/notes.rs`). Each field is bounded here at
 * roughly twice its real encoded length — hex, so two characters per byte — and the whole
 * envelope at twice the chain's own cap.
 *
 * The previous bound (65 536 characters per field) let a single 500-row page claim ~128 MB, which
 * a wallet would dutifully buffer and hand to `JSON.parse` before any of it was checked.
 */
export const ENVELOPE_LIMITS = Object.freeze({
  kem_ct: 2 * 2 * 1088,   // ML-KEM-768 ciphertext
  to_receiver: 2 * 2 * 256,
  to_sender: 2 * 2 * 256,
  body: 2 * 2 * 512,
  total: 2 * 2 * 2048,    // 2 × MAX_ENVELOPE_BYTES
});
/** No single page of leaves may be larger than this, in characters, however many rows it has. */
export const MAX_PAGE_CHARS = 8_000_000;

/** Hex of an unknown length (an envelope field), bounded so a reply cannot be a memory attack. */
export function hexBlob(method, what, value, { max = 65536 } = {}) {
  if (typeof value !== 'string' || value.length > max || !/^[0-9a-fA-F]*$/.test(value)) {
    fail(method, t('{field} is not hex of at most {max} characters', { field: what, max }), value);
  }
  return value;
}

/** A decimal string of units. Never parsed as a `Number`; callers use `BigInt`. */
export function unitsField(method, what, value) {
  const text = typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : value;
  if (typeof text !== 'string' || !/^[0-9]{1,30}$/.test(text)) {
    fail(method, t('{field} is not a decimal amount', { field: what }), value);
  }
  return text;
}

/** A transaction hash: 32 bytes of hex, with or without the `0x` this chain writes them with. */
export function hashField(method, what, value) {
  if (typeof value !== 'string' || !/^(0x)?[0-9a-fA-F]{64}$/.test(value)) {
    fail(method, t('{field} is not a transaction hash', { field: what }), value);
  }
  return value;
}

function objectReply(method, value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(method, t('the reply is not an object'), value);
  return value;
}

function arrayReply(method, value, maxLength) {
  if (!Array.isArray(value)) fail(method, t('the reply is not an array'), value);
  if (value.length > maxLength) fail(method, t('the reply has {n} rows, more than the {max} asked for', { n: value.length, max: maxLength }));
  return value;
}

// ---------------------------------------------------------------------------------- replies ---

/** `rand_getHead` → `{height, hash?, view?}`. */
export function checkHead(reply) {
  const m = 'rand_getHead';
  const head = objectReply(m, reply);
  return { ...head, height: intField(m, 'height', head.height) };
}

/** `rand_getTreeInfo` → `{next_index, root, nullifiers}`. */
export function checkTreeInfo(reply) {
  const m = 'rand_getTreeInfo';
  const info = objectReply(m, reply);
  return { ...info, next_index: intField(m, 'next_index', info.next_index) };
}

/** `rand_getCommitments` → the page of leaves, exactly as `scan_page` takes them. */
export function checkCommitments(reply, { from, limit, leafCount } = {}) {
  const m = 'rand_getCommitments';
  if (!Number.isSafeInteger(from) || from < 0) throw new NodeReplyError(`${m}: ${t('called without the index it was asked from')}`);
  const rows = arrayReply(m, reply, limit);
  // A page must be an answer to the REQUEST, not just well-formed rows. `notes_from(from, limit)`
  // iterates the leaf column family forward from `from`, and leaf indexes are dense, so an honest
  // non-empty reply starts exactly at `from` and is contiguous. Without this check a node could
  // answer a request from 0 with leaf 900, the cursor would move to 901, and leaves 0–899 would
  // never be trial-decrypted — received notes silently missing, with nothing to show for it.
  if (rows.length > 0) {
    const first = rows[0] && rows[0].index;
    if (first !== from) fail(m, t('the page starts at leaf {leaf}, not the {from} it was asked for', { leaf: excerpt(first), from }));
  }
  let pageChars = 0;
  rows.forEach((row, i) => {
    if (!row || typeof row !== 'object') fail(m, t('row {i} is not an object', { i }), row);
    intField(m, `row ${i} index`, row.index);
    intField(m, `row ${i} height`, row.height);
    hexField(m, `row ${i} cm`, row.cm, 64);
    const env = row.envelope;
    if (!env || typeof env !== 'object') fail(m, t('row {i} envelope is not an object', { i }), env);
    let envChars = 0;
    for (const part of ['kem_ct', 'to_receiver', 'to_sender', 'body']) {
      hexBlob(m, `row ${i} envelope.${part}`, env[part], { max: ENVELOPE_LIMITS[part] });
      envChars += env[part].length;
    }
    if (envChars > ENVELOPE_LIMITS.total) fail(m, t('row {i} envelope is {n} characters, over the chain\'s own limit', { i, n: envChars }));
    pageChars += envChars;
    if (pageChars > MAX_PAGE_CHARS) fail(m, t('the page is over {max} characters of envelope', { max: MAX_PAGE_CHARS }));
    if (i > 0 && row.index !== rows[i - 1].index + 1) {
      fail(m, t('row {i} is leaf {leaf}, not {expected} — the page has a gap', { i, leaf: row.index, expected: rows[i - 1].index + 1 }));
    }
    // The tree cannot serve a leaf it has not grown. `leafCount` is `rand_getTreeInfo.next_index`
    // read in the same scan; where the node did not serve it, this check is simply skipped.
    if (Number.isSafeInteger(leafCount) && row.index >= leafCount) {
      fail(m, t('row {i} is leaf {leaf}, past the {n} leaves the tree reports', { i, leaf: row.index, n: leafCount }));
    }
  });
  return rows;
}

/** `rand_getNullifiers` → `[{height, nullifier}]`. The row this file exists for. */
export function checkNullifiers(reply, { from, limit, tip } = {}) {
  const m = 'rand_getNullifiers';
  if (!Number.isSafeInteger(from) || from < 0) throw new NodeReplyError(`${m}: ${t('called without the height it was asked from')}`);
  const rows = arrayReply(m, reply, limit);
  // `nullifiers_from(from, limit)` collects every row with `height >= from`, sorts, and truncates
  // to `limit` — so an honest reply is a PREFIX of the ordered set: non-decreasing in height, none
  // below `from`, none above the chain's tip. Checking that is what makes the page's coverage
  // knowable (see the cursor rule in wallet.js); without it a node can hand back one page of rows
  // all claiming `tip - 1` and skip everything in between.
  rows.forEach((row, i) => {
    if (!row || typeof row !== 'object') fail(m, t('row {i} is not an object', { i }), row);
    intField(m, `row ${i} height`, row.height);
    hexField(m, `row ${i} nullifier`, row.nullifier, 64);
    if (row.height < from) fail(m, t('row {i} is at height {height}, below the {from} it was asked from', { i, height: row.height, from }));
    if (Number.isSafeInteger(tip) && row.height > tip) {
      fail(m, t('row {i} is at height {height}, above the tip {tip} this node reported', { i, height: row.height, tip }));
    }
    if (i > 0 && row.height < rows[i - 1].height) {
      fail(m, t('row {i} is at height {height}, below row {prev}\'s {prevHeight} — the page is not sorted', { i, height: row.height, prev: i - 1, prevHeight: rows[i - 1].height }));
    }
  });
  return rows;
}

/** `rand_getAnchor` → `{height, root}`. */
export function checkAnchor(reply) {
  const m = 'rand_getAnchor';
  const anchor = objectReply(m, reply);
  return { ...anchor, height: intField(m, 'height', anchor.height), root: hexField(m, 'root', anchor.root, 64) };
}

/** `rand_getWitness` → `null` past the end of the tree, else `{index, root, path}` (32 levels). */
export function checkWitness(reply, { depth = 32 } = {}) {
  const m = 'rand_getWitness';
  if (reply === null || reply === undefined) return null;
  const w = objectReply(m, reply);
  hexField(m, 'root', w.root, 64);
  if (!Array.isArray(w.path) || w.path.length !== depth) fail(m, t('path is not {n} levels', { n: depth }), w.path && w.path.length);
  w.path.forEach((level, i) => hexField(m, `path[${i}]`, level, 64));
  return w;
}

/** `rand_estimateFee` → the minimum fee in units, as a decimal string. */
export function checkFee(reply) {
  return unitsField('rand_estimateFee', 'the fee', reply);
}

/** No page of the token registry may be larger than the node's own `MAX_TOKEN_PAGE`. */
export const MAX_TOKEN_PAGE = 1000;
/** A token's `name`/`symbol`/`id_text` are node-controlled text and go straight into the UI. */
const MAX_TOKEN_TEXT = 128;

/**
 * The three decimal-string amounts and the UTC day number every **backing** row carries since the
 * bridge-hardening amendment, checked in the one place both `rand_getAssets` rows and
 * `rand_getTokens`' `authority.backings` pass through.
 *
 * `decimals` is the **source coin's**, not the token's eight on Rand — 18 for USDT on BSC — and it
 * is what `wallet-core`'s `burn_is_possible` derives the release unit from through the chain's own
 * `tokens::release_unit`. A `decimals` a node made up would change what the wallet believes a
 * whole unit is, so it is bounded to the `u8` the chain stores.
 */
function backingFields(m, what, row) {
  if (row.decimals !== undefined && row.decimals !== null) intField(m, `${what} decimals`, row.decimals, { max: 0xff });
  for (const key of ['locked', 'mint_cap_per_day', 'minted_today']) {
    if (row[key] !== undefined && row[key] !== null) unitsField(m, `${what} ${key}`, row[key]);
  }
  // A UTC day number, not an amount — the node renders it as a plain integer, deliberately.
  if (row.mint_day !== undefined && row.mint_day !== null) intField(m, `${what} mint_day`, row.mint_day);
}

/**
 * `rand_getAssets` → the bridge registry, ascending by index; `[]` on a chain without a bridge.
 *
 * **One row per BACKING since chain 14**, not one per asset: several rows share an `index` (zUSD
 * is seven rows at index 1), and which of them a burn names is the difference between a release
 * and `NotABacking`. Nothing here collapses them — that is `assets.list()`'s job, and it keeps
 * them all.
 */
export function checkAssets(reply, { max = 4096 } = {}) {
  const m = 'rand_getAssets';
  const rows = arrayReply(m, reply, max);
  rows.forEach((row, i) => {
    if (!row || typeof row !== 'object') fail(m, t('row {i} is not an object', { i }), row);
    intField(m, `row ${i} index`, row.index);
    backingFields(m, `row ${i}`, row);
    // `chain` is a **bridge chain id**, the same thing `checkBridgeState` bounds its derived
    // `chains` to, and a `u16` on the chain's side (`AssetInfo.chain`, and
    // `Action::BridgeBurn.to_chain`). Bounded here rather than at either caller because both of
    // them — `rand_getAssets` and `rand_getBridgeState`'s registry — come through this function,
    // and because `assets.list()` now carries this field into the withdraw flow, where a known
    // origin chain is offered as the ONLY destination: an unbounded value would reach
    // `prove_burn`'s `to_chain` without ever meeting the bounded `chains` list.
    if (row.chain !== undefined && row.chain !== null) intField(m, `row ${i} chain`, row.chain, { max: 0xffff });
    // The token's address on that chain: `AssetInfo.token` is `[u8; 32]`, hex-encoded by the node.
    if (row.token !== undefined && row.token !== null) hexField(m, `row ${i} token`, row.token, 64);
    if (row.asset_id !== undefined && row.asset_id !== null) hexField(m, `row ${i} asset_id`, row.asset_id, 64);
  });
  return rows;
}

/**
 * `rand_getTokens` → `{enabled, next_index, registration_fee, tokens: [...]}` — chain 14's RPL
 * token registry, and the only place a token's real `name`, `symbol`, `decimals` and `id_text`
 * exist. (`rand_getAssets` carries the bridge's backing rows and no names at all; before chain 14
 * a wallet had nothing better than `RPL#<index>` at nine decimals, which is now a lie — a bridged
 * token is eight decimals on Rand and says so.)
 *
 * The one reshaping this does: a **bridged** token's coins live under `authority.backings`, and a
 * native one has none. They are lifted to a plain `backings` array — empty for a native token —
 * because every caller wants "which coins hold this token's value", and none of them wants to
 * branch on an authority kind to find out. `authority` itself is dropped: nothing in this wallet
 * mints, and its `key`/`program` are bytes no screen has any use for.
 *
 * `enabled: false` (a chain with no `tokens` section) is an answer, not an error.
 *
 * A page must answer the REQUEST it was asked with, in the two ways the walk depends on: indices
 * strictly ascending, and none below the `from` the page was asked for — the caller moves a
 * cursor to the last row's index + 1, so an unordered page walks that cursor backwards and one
 * starting below `from` rewinds the walk over rows already read. This chain's registry is DENSE
 * (indices come off a counter and nothing deregisters — `ledger::tokens`), so a page that skips
 * an index is a node lying. It is tolerated anyway, and for one reason only: a node that wants
 * rows skipped can serve a short page and claim the registry ends — the protocol's own rule —
 * so refusing the jump here would buy nothing, and the walk still only advances over rows it
 * actually read.
 */
export function checkTokens(reply, { max = MAX_TOKEN_PAGE, from } = {}) {
  const m = 'rand_getTokens';
  const r = objectReply(m, reply);
  const rows = arrayReply(m, r.tokens === undefined || r.tokens === null ? [] : r.tokens, max);
  const tokens = rows.map((row, i) => {
    if (!row || typeof row !== 'object') fail(m, t('row {i} is not an object', { i }), row);
    // Index 0 is RAND and is never listed (the node's own docs say so). A row claiming it is a
    // node lying about the native token, and it would collide with `assets.list()`'s own entry.
    const index = intField(m, `row ${i} index`, row.index);
    if (index < 1) fail(m, t('row {i} index is 0, which is RAND and is never in the registry', { i }));
    if (Number.isSafeInteger(from) && index < from) {
      fail(m, t('row {i} is token {token}, below the {from} it was asked from', { i, token: index, from }));
    }
    if (i > 0 && index <= rows[i - 1].index) {
      fail(m, t('row {i} is token {token}, not above row {prev}\'s {prevToken} — the page is not ascending', { i, token: index, prev: i - 1, prevToken: rows[i - 1].index }));
    }
    hexField(m, `row ${i} id`, row.id, 64);
    // A token's own decimals on Rand: the chain stores 0..=9 (`ledger::tokens`), and a bridged
    // one is always 8. Anything else would misprint every balance of it.
    const decimals = intField(m, `row ${i} decimals`, row.decimals, { max: 9 });
    unitsField(m, `row ${i} total_supply`, row.total_supply);
    const text = (what, value, required) => {
      if (value === undefined || value === null) {
        if (required) fail(m, t('row {i} {field} is missing', { i, field: what }));
        return undefined;
      }
      if (typeof value !== 'string' || value.length > MAX_TOKEN_TEXT) {
        fail(m, t('row {i} {field} is not text of at most {max} characters', { i, field: what, max: MAX_TOKEN_TEXT }), value);
      }
      return value;
    };
    const authority = row.authority && typeof row.authority === 'object' && !Array.isArray(row.authority)
      ? row.authority
      : {};
    const raw = Array.isArray(authority.backings) ? authority.backings : [];
    if (raw.length > max) fail(m, t('row {i} has {n} backings', { i, n: raw.length }));
    const backings = raw.map((b, j) => {
      if (!b || typeof b !== 'object') fail(m, t('row {i} backing {j} is not an object', { i, j }), b);
      // The same bound `checkAssets` puts on a registry row's chain: a `u16` `to_chain`.
      intField(m, `row ${i} backing ${j} chain`, b.chain, { max: 0xffff });
      hexField(m, `row ${i} backing ${j} token`, b.token, 64);
      backingFields(m, `row ${i} backing ${j}`, b);
      return {
        chain: b.chain,
        token: b.token,
        locked: b.locked === undefined || b.locked === null ? '0' : String(b.locked),
        decimals: Number(b.decimals ?? 0),
      };
    });
    const out = {
      index, id: row.id, symbol: text('symbol', row.symbol, true), decimals,
      totalSupply: String(row.total_supply), backings,
    };
    const name = text('name', row.name, false);
    if (name) out.name = name;
    const idText = text('id_text', row.id_text, false);
    if (idText) out.idText = idText;
    return out;
  });
  return {
    enabled: r.enabled === true,
    next_index: r.next_index === undefined || r.next_index === null ? 0 : intField(m, 'next_index', r.next_index),
    registration_fee: r.registration_fee === undefined || r.registration_fee === null
      ? '0'
      : unitsField(m, 'registration_fee', r.registration_fee),
    tokens,
  };
}

/**
 * `rand_getBlockByHeight` → the header, for `annotateBlocks`. Deliberately the most forgiving
 * validator here, because this call is a best-effort enrichment (a timestamp and a transaction
 * hash) and not something a scan's correctness rests on: a header that does not check out yields
 * `null`, i.e. an undated, unlinked note, rather than an error that fails the whole scan. What it
 * must never do is let a bad `timestamp_ms` through into a stored value.
 */
export function checkBlockHeader(reply) {
  const m = 'rand_getBlockByHeight';
  if (reply === null || reply === undefined) return null;
  if (typeof reply !== 'object' || Array.isArray(reply)) return null;
  const out = {};
  if (typeof reply.timestamp_ms === 'number' && Number.isSafeInteger(reply.timestamp_ms) && reply.timestamp_ms > 0) {
    out.timestamp_ms = reply.timestamp_ms;
  }
  out.transactions = [];
  if (Array.isArray(reply.transactions)) {
    for (const tx of reply.transactions.slice(0, 4096)) {
      if (!tx || typeof tx !== 'object') continue;
      if (typeof tx.hash !== 'string' || !/^(0x)?[0-9a-fA-F]{64}$/.test(tx.hash)) continue;
      const commitments = [];
      const list = tx.bundle && Array.isArray(tx.bundle.commitments) ? tx.bundle.commitments : [];
      for (const cm of list.slice(0, 64)) {
        if (typeof cm === 'string' && /^[0-9a-fA-F]{64}$/.test(cm)) commitments.push(cm);
      }
      out.transactions.push({ hash: tx.hash, commitments });
    }
  }
  // `fail` is never reached above; the method name is kept for symmetry with the others.
  void m;
  return out;
}

/**
 * `rand_getBlocks(from, to)` → the headers of that range, reduced to the two fields the deposit
 * scan reads: `[{height, tx_count}]`.
 *
 * The node walks `from..=to` (capped at its own tip and at 1024 headers) and answers one header
 * per block, in order, so an honest reply is a contiguous run that starts exactly at `from` and
 * never passes `to`. It may be SHORTER than the range — the node's tip is its own — and the
 * caller covers only what came back. Anything else is not an answer to this request: a reply that
 * starts late or skips a height would carry the deposit cursor over blocks nobody looked at, which
 * is a bridge deposit that never appears.
 *
 * `tx_count` is the node's word that a block is empty, exactly as the block itself would be; this
 * protocol has no proof of absence (see THE CURSOR RULE in engine/wallet.js).
 */
export function checkBlockHeaders(reply, { from, to } = {}) {
  const m = 'rand_getBlocks';
  if (!Number.isSafeInteger(from) || from < 0 || !Number.isSafeInteger(to) || to < from) {
    throw new NodeReplyError(`${m}: ${t('called without the range it was asked for')}`);
  }
  const rows = arrayReply(m, reply, to - from + 1);
  return rows.map((row, i) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) fail(m, t('header {i} is not an object', { i }), row);
    const height = intField(m, `header ${i} height`, row.height);
    if (height !== from + i) fail(m, t('header {i} is block {height}, not the {expected} the range calls for', { i, height, expected: from + i }));
    return { height, tx_count: intField(m, `header ${i} tx_count`, row.tx_count) };
  });
}

/**
 * `rand_getGenesisHash` → the chain's genesis hash, hex.
 *
 * Chain id alone is not enough on a project that cuts chains as often as this one (the node's own
 * docs say so): two chains can carry the same id on a misconfigured node. This is what tells a
 * wallet that the node it is now pointed at is not the chain its note store was built from.
 */
export function checkGenesisHash(reply) {
  const m = 'rand_getGenesisHash';
  if (typeof reply !== 'string') fail(m, t('the reply is not a string'), reply);
  const value = reply.trim().replace(/^0x/i, '');
  if (value.length < 32 || value.length > 128 || !/^[0-9a-fA-F]+$/.test(value)) {
    fail(m, t('the genesis hash is not hex of a plausible length'), reply);
  }
  return value.toLowerCase();
}

/**
 * `rand_getBlockByHeight`, as `rebuildableDeposits` needs it: the *actions* of the block's
 * transactions, each a plain object of bounded size, because every one of them is handed to the
 * wasm core (`rebuilt_deposit`). Nothing raw from a node reaches the core.
 *
 * `kinds`, when given, names the only action kinds the caller will read: every other action is
 * dropped BEFORE its size is measured, so a large action of a kind the wallet never opens cannot
 * fail the block. Without it (CLI-201) one block holding any action over the cap — a PQ
 * guardian rotation prints 10 585 to 21 093 characters, no attacker needed — stopped the deposit
 * walk at that height for good: the walk read the refusal as "the node would not answer", kept
 * the cursor under the block, and asked for the same block on every scan after. Only an oversize
 * action of a kind that IS read still refuses, and that cap is the caller's to size for what the
 * core can take.
 *
 * `announced` and `height`, when given, hold the body to its header — see the first lines below.
 */
export function checkBlockActions(reply, { maxTransactions = 4096, maxActionChars = 8192, kinds = null, announced = 0, height = null } = {}) {
  const m = 'rand_getBlockByHeight';
  // CLI-1009 (audit v14). `announced` is the `tx_count` the block's HEADER gave, when the caller
  // read one: a body that is `null`, or carries fewer transactions than that, is not a block with
  // no actions — it is a block that was not served, and reading it as empty moved the deposit
  // cursor past it for good. An honest node answers a pruned height with an error, never with
  // `null`. More transactions than announced withholds nothing and is left alone.
  const want = Number.isSafeInteger(announced) && announced > 0 ? announced : 0;
  const short = (got) => fail(m, t('block {height} has {got} of the {n} transactions its header announced', { height: height ?? '?', got, n: want }));
  if (reply === null || reply === undefined) {
    if (want) short(0);
    return [];
  }
  if (typeof reply !== 'object' || Array.isArray(reply)) fail(m, t('the reply is not an object'), reply);
  const list = Array.isArray(reply.transactions) ? reply.transactions : [];
  if (list.length < want) short(list.length);
  if (list.length > maxTransactions) fail(m, t('the block has {n} transactions', { n: list.length }));
  const wanted = Array.isArray(kinds) ? new Set(kinds) : null;
  const actions = [];
  for (const tx of list) {
    if (!tx || typeof tx !== 'object') continue;
    const action = tx.action;
    if (!action || typeof action !== 'object' || Array.isArray(action)) continue;
    if (typeof action.kind !== 'string' || action.kind.length > 64) continue;
    if (wanted && !wanted.has(action.kind)) continue;
    let encoded;
    try { encoded = JSON.stringify(action); } catch { continue; } // a cycle, or something unserialisable
    if (typeof encoded !== 'string' || encoded.length > maxActionChars) {
      fail(m, t('an action is {n} characters, more than {max}', { n: encoded ? encoded.length : '?', max: maxActionChars }));
    }
    // Re-parsed, so what reaches the core is a plain object with no prototype tricks or getters.
    actions.push(JSON.parse(encoded));
  }
  return actions;
}

/** `rand_getTransaction` → `null` until committed, else the record; only `height` is read. */
export function checkTransaction(reply) {
  const m = 'rand_getTransaction';
  if (reply === null || reply === undefined) return null;
  const record = objectReply(m, reply);
  return { height: intField(m, 'height', record.height) };
}

/**
 * `rand_getLimits` → the chain's `envelope_bytes` (spec 2026-09-26 §2.4): the exact size every
 * note envelope must be on a chain that declares one, or `null` on a chain that does not (every
 * genesis before the memo, chain 14 included) — which seals the legacy envelope and carries no
 * memo. A missing field is `null` too: an older node's reply simply has no such key. Beside it,
 * `max_proof_bytes` (the proof cap) and `bundle_gas_limit` (chain 18's pinned bundle gas), each
 * `null` where the node does not say.
 *
 * Anything else is refused rather than read as "no memo": a proof sealed at the wrong size is
 * refused by a memo chain as a permanent `EnvelopeSize`, after two minutes of proving.
 */
export function checkLimits(reply) {
  const m = 'rand_getLimits';
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) fail(m, t('not an object'), reply);
  const v = reply.envelope_bytes;
  const envelopeBytes = v === undefined || v === null
    ? null
    : intField(m, 'envelope_bytes', v, { max: 1 << 20 }) || fail(m, t('{field} is zero', { field: 'envelope_bytes' }), v);
  // The chain's proof-size cap, which a remote prover's proof is held to (`finish_proof`). Absent
  // means the core's own vendored `MAX_PROOF_BYTES` — never "unbounded".
  const p = reply.max_proof_bytes;
  const maxProofBytes = p === undefined || p === null
    ? null
    : intField(m, 'max_proof_bytes', p, { max: 1 << 30 }) || fail(m, t('{field} is zero', { field: 'max_proof_bytes' }), p);
  // Constraint set 8 (chain 18, spec 2026-09-28 §4.3): the gas every bundle proof must declare on
  // a chain with a `gas` section. `null` (and a reply without the key) is a chain without one. The
  // core refuses a value other than its own guest's ceiling before building anything.
  const g = reply.bundle_gas_limit;
  const bundleGasLimit = g === undefined || g === null
    ? null
    : intField(m, 'bundle_gas_limit', g, { max: Number.MAX_SAFE_INTEGER }) || fail(m, t('{field} is zero', { field: 'bundle_gas_limit' }), g);
  // RPL-2 (fullnode v0.6.8): `{cell_fee, max_reads, max_writes, max_payouts}` on a chain whose
  // genesis carries a `program_state` section, `null` (or no key, an older node) on one without —
  // where every invoke is refused, so the wallet says so before anything is built.
  const ps = reply.program_state;
  let programState = null;
  if (ps !== undefined && ps !== null) {
    if (typeof ps !== 'object' || Array.isArray(ps)) fail(m, t('{field} is not an object', { field: 'program_state' }), ps);
    programState = {
      cellFee: unitsField(m, 'program_state.cell_fee', ps.cell_fee),
      maxReads: intField(m, 'program_state.max_reads', ps.max_reads, { max: 1024 }),
      maxWrites: intField(m, 'program_state.max_writes', ps.max_writes, { max: 1024 }),
      maxPayouts: intField(m, 'program_state.max_payouts', ps.max_payouts, { max: 1024 }),
    };
  }
  // Fullnode #118 (v0.6.8): how many blocks a bundle's `time` and anchor stay valid — 1024 on chain
  // 20; `null` on a chain without the field, where the ledger's 256 holds. The caller clamps it.
  const w = reply.proof_window_blocks;
  const proofWindowBlocks = w === undefined || w === null ? null : intField(m, 'proof_window_blocks', w, { max: 1 << 30 });
  return { envelopeBytes, maxProofBytes, bundleGasLimit, programState, proofWindowBlocks };
}

// --------------------------------------------------------------------- RPL-2 program state ---
// What an invoke reads from the node before it proves anything. None of it is trusted further than
// its shape: the core hashes the code and public input against the program id (`dry_run_invoke`
// refuses a node serving other code), and the cells are re-checked by the chain itself (a stale
// read is refused there, `StaleRead`).

/** A program's code is at most `max_program_words` (65 535 on the devnet) words. */
const MAX_PROGRAM_WORDS = 1 << 20;
const WORD8_RE = /^(0x)?[0-9a-fA-F]{64}$/;
const word8 = (method, what, value) => {
  if (typeof value !== 'string' || !WORD8_RE.test(value)) fail(method, t('{field} is not {n} hex characters', { field: what, n: 64 }), value);
  return value.replace(/^0x/, '').toLowerCase();
};

/** `{"enabled": false}`: what every program-state method answers on a chain without the section. */
function sectionOff(reply) {
  return !!reply && typeof reply === 'object' && !Array.isArray(reply) && reply.enabled === false;
}

/** `rand_getProgramCode` → `{base_pc, words}`, or `null` for an id no program has. */
export function checkProgramCode(reply) {
  const m = 'rand_getProgramCode';
  if (reply === null) return null;
  const r = objectReply(m, reply);
  const base_pc = intField(m, 'base_pc', r.base_pc, { max: 0xffffffff });
  const words = arrayReply(m, r.words, MAX_PROGRAM_WORDS);
  for (const w of words) intField(m, 'a code word', w, { max: 0xffffffff });
  return { base_pc, words };
}

/** `rand_getProgramPublic` → the public words as hex (`""` without), or `null` for no program. */
export function checkProgramPublic(reply) {
  const m = 'rand_getProgramPublic';
  if (reply === null) return null;
  const hex = hexBlob(m, 'the public input', reply, { max: 8 * MAX_PROGRAM_WORDS });
  if (hex.length % 8 !== 0) fail(m, t('the public input is not whole words'), hex.length);
  return hex.toLowerCase();
}

/** `rand_getProgramCell` → the cell's value (64 hex; zeros for absent), or `null` without the section. */
export function checkProgramCell(reply, key) {
  const m = 'rand_getProgramCell';
  if (sectionOff(reply)) return null;
  const r = objectReply(m, reply);
  const got = word8(m, 'key', r.key);
  if (key !== undefined && got !== String(key).replace(/^0x/, '').toLowerCase()) fail(m, t('the reply is for another key'), got);
  return word8(m, 'value', r.value);
}

/** `rand_getProgramCells` (one page) → `{cells: [{key, value}], next}` (`next` a 64-hex key or
 *  `null` on the last page), or `null` without the section. */
export function checkProgramCells(reply) {
  const m = 'rand_getProgramCells';
  if (sectionOff(reply)) return null;
  const r = objectReply(m, reply);
  const cells = arrayReply(m, r.cells, 4096).map((c) => {
    const o = objectReply(m, c);
    return { key: word8(m, 'key', o.key), value: word8(m, 'value', o.value) };
  });
  const next = r.next === null || r.next === undefined ? null : word8(m, 'next', r.next);
  return { cells, next };
}

/** `rand_getProgramVault` → `[{asset, amount}]` ascending, or `null` without the section. */
export function checkProgramVault(reply) {
  const m = 'rand_getProgramVault';
  if (sectionOff(reply)) return null;
  const rows = arrayReply(m, reply, 4096);
  let last = -1;
  return rows.map((row) => {
    const r = objectReply(m, row);
    const asset = intField(m, 'asset', r.asset, { max: 0xffffffff });
    if (asset <= last) fail(m, t('the vault is not in ascending asset order'), asset);
    last = asset;
    return { asset, amount: unitsField(m, 'amount', r.amount) };
  });
}

/** `rand_sendTransaction` / `rand_mint` → the transaction hash. */
export function checkSubmitted(method, reply) {
  return hashField(method, 'the transaction hash', reply);
}

/**
 * `rand_getBridgeState` → `{enabled, chains, assets, mintPaused}`.
 *
 * **There is no `chains` field on the wire.** The node's own reply (fullnode
 * `randprotocol-node/src/rpc.rs`, `"rand_getBridgeState"`) is `{enabled, emitter, emitters:
 * {"<chain>": "<addr hex>"}, guardian_set_index, guardians, pq_guardians, mint_paused,
 * pause_nonce, list_nonce, pause_key, registration_fee, burn_sequence, assets}` when a bridge is
 * configured, and the single field `{enabled: false}` when it is not. The set of chains this
 * bridge knows is the **keys of `emitters`**, derived here so nobody goes looking for a summary
 * the node never sends.
 *
 * `assets` is the same registry `rand_getAssets` returns — both are built by the node's one
 * `assets_json(&bridge)`, one row per backing — and it is what `wallet-core`'s `burn_is_possible`
 * reads to decide whether a burn is worth proving. It is passed through whole, extra fields and
 * all, because that function needs a row's `decimals` and `locked`, not just its index.
 *
 * `mintPaused` (bridge hardening B1) is reported rather than folded into `enabled`: while it is
 * true the chain refuses every transfer attest, so nothing arrives — but burns stay open, so a
 * wallet can still withdraw and should be able to say why nothing is coming in.
 *
 * **`next_index` is gone** from chain 14's reply and is not read here: a bridged token is listed
 * under an index its registration already fixed, so there is no index left to predict.
 */
export function checkBridgeState(reply) {
  const m = 'rand_getBridgeState';
  const state = objectReply(m, reply);
  const enabled = state.enabled === true;
  const mintPaused = state.mint_paused === true;
  const chains = [];
  const emitters = state.emitters;
  if (emitters && typeof emitters === 'object' && !Array.isArray(emitters)) {
    for (const key of Object.keys(emitters).slice(0, 4096)) {
      const id = Number(key);
      // A bridge chain id is a u16 on the chain's side (`Action::BridgeBurn.to_chain`) — the same
      // bound `checkAssets` puts on a registry row's `chain`. The dispositions differ on purpose:
      // here a bad key is DROPPED, because these are the keys of a map and one nonsense key should
      // not cost a caller the chains that are fine; there a bad `chain` REJECTS the whole reply,
      // which is what every other field of a registry row already does.
      if (Number.isSafeInteger(id) && id >= 0 && id <= 0xffff) chains.push(id);
    }
    chains.sort((a, b) => a - b);
  }
  // Absent on a bridge-less chain, and validated exactly as the registry call's own rows are —
  // one implementation, because they are one reply.
  const assets = state.assets === undefined || state.assets === null ? [] : checkAssets(state.assets);
  // v0.6.8 `bridge.fees`: `{mint_bps, burn_bps, recipient}` — every bridge deposit and burn keeps
  // a share for the recipient, whose fee notes carry no envelope and are rebuilt, not decrypted.
  // Shape only: the core parses the address, and a rebuilt note is placed only at a leaf whose
  // commitment it hashes to.
  let fees = null;
  const f = state.fees;
  if (f !== undefined && f !== null) {
    if (typeof f !== 'object' || Array.isArray(f)) fail(m, t('{field} is not an object', { field: 'fees' }), f);
    // rand1 only, on purpose: the bridge fee recipient is ML-KEM-768 at every height
    // (fullnode `genesis::check_bridge`, issue #217), unlike a payee, which may be rand2/rand3.
    if (typeof f.recipient !== 'string' || f.recipient.length > 8192 || !/^rand1[0-9A-Za-z]+$/.test(f.recipient)) fail(m, t('{field} is not an address', { field: 'fees.recipient' }), f.recipient);
    fees = {
      mintBps: intField(m, 'fees.mint_bps', f.mint_bps, { max: 10000 }),
      burnBps: intField(m, 'fees.burn_bps', f.burn_bps, { max: 10000 }),
      recipient: f.recipient,
    };
  }
  return { enabled, chains, assets, mintPaused, fees };
}
