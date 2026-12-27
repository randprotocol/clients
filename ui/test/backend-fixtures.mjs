// The stubs every Backend test drives a real backend with: a stub core, Map-backed storage, a
// stub `fetch` that answers JSON-RPC, and the probes that watch what they were handed.
//
// Extracted from `backend-wasm.test.mjs` for task 3.2, which adds a second real Backend
// (`ui/engine/backend-native.js`). Both are the SAME ~1100 lines of `backend-shared.js` wrapped in
// a different `canProve`/`executeSend`, so both are tested against the same fixtures and — see
// `./backend-cases.mjs` — the same inherited cases, rather than a copy of each that can drift.
//
// Nothing here touches a browser, IndexedDB, a node, or a Tauri command.
import assert from 'node:assert/strict';

export const SPEND_KEY = 'a1'.repeat(32);
export const VIEWING_KEY = 'b2'.repeat(32);
export const PK = 'c3'.repeat(32);
export const ADDRESS = 'rand1' + 'q'.repeat(60);
export const PASSWORD = 'correct-horse-battery-staple';
export const GENESIS = 'aa'.repeat(32);

// ------------------------------------------------------------------------------- stub storage --
/** The `storage` contract a backend factory takes, over two Maps. `session` is memory-only. */
export function mapStorage() {
  const local = new Map();
  const sessionMap = new Map();
  const writes = []; // every [key, value] ever written to the PERSISTENT half
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  return {
    local,
    sessionMap,
    writes,
    async get(key) { return clone(local.get(key)); },
    async set(key, value) { writes.push([key, value]); local.set(key, clone(value)); },
    async remove(key) { local.delete(key); },
    async clear() { local.clear(); sessionMap.clear(); },
    session: {
      async get(key) { return sessionMap.get(key); },
      async set(key, value) { sessionMap.set(key, value); },
      async remove(key) { sessionMap.delete(key); },
    },
  };
}

/** A Map-backed storage with the optional conditional write, as web/wallet/idb.js provides it. */
export function casStorage() {
  const s = mapStorage();
  s.compareAndSet = async (key, expectedRev, value) => {
    const current = s.local.get(key);
    const found = current && typeof current === 'object' ? current.rev : undefined;
    if (found !== expectedRev) {
      const err = new Error(`${key} changed underneath this write`);
      err.name = 'StaleStoreError';
      throw err;
    }
    const rev = Number.isSafeInteger(found) ? found + 1 : 1;
    s.writes.push([key, value]);
    s.local.set(key, JSON.parse(JSON.stringify({ ...value, rev })));
    return rev;
  };
  return s;
}

/**
 * Drains the microtask queue. Every assertion that follows a `t.mock.timers.tick()` needs this,
 * and so does every assertion *before* one: with `setTimeout` mocked, a `sleep()` deep inside an
 * async chain has not been scheduled yet when the chain's first `await` returns, so ticking before
 * the chain reaches it would advance a clock nothing is waiting on.
 */
export async function drain(times = 20) {
  for (let i = 0; i < times; i += 1) await Promise.resolve();
}

// ---------------------------------------------------------------------------------- stub core --
/**
 * The core's `version` reply, as one value rather than a literal buried in `stubCore`.
 *
 * Exported because the endpoint set a wallet defaults to comes FROM here (`default_rpc_urls`,
 * task 5.0) and is deliberately not writable through `settings.set` — so a test that wants a
 * different default set supplies a core that reports one, which is also the only way a real
 * build's set will ever change. `coreOn([...])` below is the short form.
 */
export const CORE_VERSION = Object.freeze({
  version: '0.1.0', default_chain_id: 13, default_rpc_url: 'https://rpc.randprotocol.org',
  explorer_url: 'https://randscan.org', address_hrp: 'rand1', token_symbol: 'RAND',
  token_decimals: 9, units_per_rand: '1000000000', bundle_base_fee: '1000000',
  prover_peak_memory_bytes: 6200000000,
  // Chain 14: one bundle, four slots, one proof for a transfer AND for a burn.
  bundle_inputs: 2, bundle_slots: 4, bundle_asset_slots: 2,
  transfer_proofs: 1, bridge_burn_proofs: 1, rpl_transfer: true,
  bridge_burn_fee: '10000000',
  // Delegated proving (plan 2026-09-28): the prover wire this core seals and opens.
  prover_wire: 1,
  // Split authorisation (fullnode v0.6.3, every chain since 17): the default chain's two guests,
  // and the sentence a shell shows before a prover that is not the user's own is paired.
  hc_bundle: 'd3'.repeat(32), hc_auth: 'a7'.repeat(32), split_authorisation: true,
  prover_witness_kinds: ['viewing_key', 'spend_key'],
  prover_history_warning: 'This prover will be able to read this wallet\'s whole history — every payment '
    + 'received and sent, before and after today. It cannot spend. To keep your history private, run your own.',
  // The RandProtocol provers (wallet 0.6.9): a pool of members, each with its OWN key — here the
  // stub grammar's POOLA/POOLB/POOLC keys, not marked own, at the real pool's member URLs.
  trusted_prover_pool: {
    name: 'RandProtocol',
    members: [['a', 'POOLA', 'd1'], ['b', 'POOLB', 'd2'], ['c', 'POOLC', 'd3']].map(([name, key, t]) => ({
      name, url: `https://prover.randprotocol.org/m/${name}`, fingerprint: proverFingerprint(key), own: false,
      link: `randprover:${key}?url=${encodeURIComponent(`https://prover.randprotocol.org/m/${name}`)}&token=${t.repeat(32)}`,
    })),
  },
});
/** The stub's pool: `CORE_VERSION.trusted_prover_pool`; member `name`'s key is `proverEk(POOL<NAME>)`. */
export const TRUSTED_POOL = CORE_VERSION.trusted_prover_pool;
/** One pool member's fixture: `{name, url, fingerprint, link, key, token}`. */
export function poolMember(name) {
  const m = TRUSTED_POOL.members.find((x) => x.name === name);
  return { ...m, key: `POOL${name.toUpperCase()}`, token: m.link.split('&token=')[1] };
}

/** The stub chain's guests: bundle guest v3 and the auth guest (a split-authorisation chain)… */
export const HC_V3 = CORE_VERSION.hc_bundle;
export const HC_AUTH = CORE_VERSION.hc_auth;
/** …and an older bundle guest, whose witness carries the spend key and which has no auth guest. */
export const HC_V2 = 'f0'.repeat(32);
/** The core's refusal for a spend-key witness bound for a prover that is not the user's own. */
export const NOT_OWN = 'this chain\'s bundle witness carries the spend key; only a prover paired as your own '
  + '(a link made with `rand-prover pair --own`) may receive it';

/**
 * The stub of the core's `chain_guests`: the same four outcomes, on the stub digests. Both absent
 * is the default chain's pair; v3 needs this build's auth guest; an older guest must have none.
 */
export function stubChainGuests({ hc_bundle: hc = null, hc_auth: auth = null } = {}) {
  const bundle = hc ?? HC_V3;
  if (bundle !== HC_V3) {
    if (auth !== null) throw new Error(`this chain names an auth guest but a v1/v2 bundle guest (${bundle}); the node is misconfigured or lying — refusing to prove`);
    return { hc_bundle: bundle, hc_auth: null, split_authorisation: false, witness_kind: 'spend_key' };
  }
  if (hc === null && auth === null) return { hc_bundle: HC_V3, hc_auth: HC_AUTH, split_authorisation: true, witness_kind: 'viewing_key' };
  if (auth === null) throw new Error('this chain\'s bundle guest is v3 (split authorisation) but the node names no auth guest');
  if (auth !== HC_AUTH) throw new Error(`this chain\'s auth guest is ${auth}; this wallet carries ${HC_AUTH} — update the wallet`);
  return { hc_bundle: HC_V3, hc_auth: HC_AUTH, split_authorisation: true, witness_kind: 'viewing_key' };
}

// ------------------------------------------------------------------------ a paired prover -----
/** A prover on this machine, as a pairing link names it (http is allowed only here). */
export const PROVER_URL = 'http://127.0.0.1:8546';
export const PROVER_TOKEN = '7a'.repeat(32);
/** The stub core's key for a link whose key part is `key`: 1 184 bytes, as hex. */
export function proverEk(key = 'KEY') {
  const byte = (key.split('').reduce((a, ch) => a + ch.charCodeAt(0), 0) % 256).toString(16).padStart(2, '0');
  return byte.repeat(1184);
}
/** The stub core's fingerprint of a prover key (hex) — what its `prover_fingerprint` answers. */
export function fingerprintOfEk(ek) {
  return `${String(ek).slice(0, 4).toUpperCase()}-PROV-ERFP-0000`;
}
/** The stub core's fingerprint of `proverEk(key)`. */
export function proverFingerprint(key = 'KEY') {
  return fingerprintOfEk(proverEk(key));
}
/** A `randprover:` link in the stub core's grammar (the real one is the core's, base58 and all). */
export function proverLink({ key = 'KEY', url = PROVER_URL, token = PROVER_TOKEN, own = true } = {}) {
  return `randprover:${key}?url=${encodeURIComponent(url)}&token=${token}${own ? '&own=1' : ''}`;
}
/**
 * `prover_info` for the prover whose link key is `key` — by default what a v0.6.7 `rand-prover`
 * answers when started without `--accept-spend-key`: viewing-key jobs only, no fee.
 */
export function proverInfo(key = 'KEY', { witnessKinds = ['viewing_key'], depth = 0, fee = null } = {}) {
  return {
    version: '0.6.7', kem_fingerprint: proverFingerprint(key), kem_ek: proverEk(key),
    hc_bundles: [HC_V3, HC_V2], profiles: ['production'], backend: 'cpu',
    witness_kinds: witnessKinds, queue: { depth, max: 4, proving: 0 }, fee,
  };
}
/** The sealed job the stub core "seals": a constant, carrying nothing it was given. */
export const SEALED_JOB = '5e'.repeat(64);
export const PROVER_REPLY = 'e1'.repeat(64);

/**
 * `wallet-core`'s `NO_SPENDABLE_RAND`, verbatim — a token transfer pays its fee in RAND out of
 * slots 2–3 of the same bundle, so a wallet holding only the token cannot send it at all. Exported
 * because both the stub core below and the tests that assert the refusal need the same sentence.
 */
export const NO_SPENDABLE_RAND = 'a transfer pays its fee in RAND, and this wallet holds no '
  + 'spendable RAND: receive some RAND (on a testnet, `rand faucet`) and retry';

/** The spendable notes of one asset, largest first, capped at what one bundle group can spend. */
function group(notes, asset) {
  return (notes || [])
    .filter((n) => !n.spent && n.pending == null && BigInt(n.amount) > 0n && (Number(n.asset) || 0) === asset)
    .sort((a, b) => (BigInt(b.amount) > BigInt(a.amount) ? 1 : -1))
    .slice(0, 2);
}

/** `select_groups`, as the core does it: take notes of `asset` until `want` is covered, or refuse. */
function take(notes, asset, want, message) {
  let sum = 0n;
  const chosen = [];
  for (const n of group(notes, asset)) {
    if (sum >= want) break;
    sum += BigInt(n.amount);
    chosen.push(n);
  }
  if (sum < want) throw new Error(message);
  return { chosen, change: sum - want };
}

export function stubCore(overrides = {}) {
  const calls = [];
  const info = { spend_key: SPEND_KEY, viewing_key: VIEWING_KEY, pk: PK, address: ADDRESS, key_file: '{"version":2}' };
  const defaults = {
    version: () => ({ ...CORE_VERSION }),
    keygen: () => ({ ...info }),
    wallet_info: () => ({ ...info }),
    import_key: () => ({ ...info }),
    recovery_phrase: ({ spend_key }) => ({ phrase: `words of ${spend_key}` }),
    // Any kind (fullnode issue #217): the real core answers the prefix and the KEM scheme too.
    parse_address: ({ address }) => {
      const prefix = /^rand[123]/.exec(String(address));
      const scheme = prefix && { rand1: 'ml-kem-768', rand2: 'ml-kem-1024', rand3: 'x25519-ml-kem-1024' }[prefix[0]];
      return prefix
        ? { valid: true, pk: PK, error: null, prefix: prefix[0], scheme }
        : { valid: false, pk: null, error: 'not a shielded address', prefix: null, scheme: null };
    },
    // This wallet's address of another kind: NOT a derivation, just the shape the core answers.
    kem_address: ({ spend_key, scheme }) => {
      const prefix = { 'ml-kem-768': 'rand1', 'ml-kem-1024': 'rand2', 'x25519-ml-kem-1024': 'rand3', hybrid: 'rand3' }[scheme];
      if (!prefix) throw new Error(`${JSON.stringify(scheme)} is not a KEM scheme`);
      if (spend_key !== SPEND_KEY) throw new Error('wrong spend key');
      return { address: prefix === 'rand1' ? ADDRESS : `${prefix}${ADDRESS.slice(5)}`, scheme, prefix, fingerprint: 'STUB-FING-ERPR-INT0' };
    },
    scan_page: ({ rows }) => ({ received: [], sent: [], next_index: rows.length ? rows[rows.length - 1].index + 1 : 0, rows: rows.length }),
    pending_cleared: () => false,
    select_inputs: ({ notes, need }) => {
      const spendable = notes.filter((n) => !n.spent && n.pending == null && BigInt(n.amount) > 0n);
      spendable.sort((a, b) => (BigInt(b.amount) > BigInt(a.amount) ? 1 : -1));
      let sum = 0n;
      const chosen = [];
      for (const n of spendable.slice(0, 2)) {
        if (sum >= BigInt(need)) break;
        sum += BigInt(n.amount);
        chosen.push(n);
      }
      if (sum < BigInt(need)) throw new Error('insufficient balance');
      return { chosen, need: String(need), change: (sum - BigInt(need)).toString() };
    },
    /**
     * Chain 14's one planning call, for RAND and for a token alike (task 6.1 §1). Asset 0 pays
     * value *and* fee from `inputs` and `fee_inputs` is empty; asset ≥ 1 spends notes of that
     * token from `inputs` and RAND from `fee_inputs`, and `need` is the amount ALONE.
     */
    plan_transfer: ({ notes = [], asset = 0, amount, fee }) => {
      const index = Number(asset) || 0;
      if (index === 0) {
        const need = BigInt(amount) + BigInt(fee);
        const { chosen, change } = take(notes, 0, need, 'insufficient balance');
        return {
          inputs: chosen, fee_inputs: [], need: need.toString(),
          change: change.toString(), fee_change: '0', fee: String(fee), proofs: 1,
        };
      }
      const a = take(notes, index, BigInt(amount), `insufficient balance: need ${amount} units of asset ${index}`);
      const r = take(notes, 0, BigInt(fee), NO_SPENDABLE_RAND);
      return {
        inputs: a.chosen, fee_inputs: r.chosen, need: String(amount),
        change: a.change.toString(), fee_change: r.change.toString(), fee: String(fee), proofs: 1,
      };
    },

    /** The most one bundle can move, and — for a token — `reason` when the RAND fee is the blocker. */
    max_sendable: ({ notes = [], asset = 0, fee }) => {
      const index = Number(asset) || 0;
      const held = group(notes, index);
      const have = held.reduce((a, n) => a + BigInt(n.amount), 0n);
      if (index === 0) {
        const amount = have > BigInt(fee) ? have - BigInt(fee) : 0n;
        return { amount: amount.toString(), fee: String(fee), inputs: held.length, fee_inputs: 0, reason: null };
      }
      const rand = group(notes, 0);
      const randHeld = rand.reduce((a, n) => a + BigInt(n.amount), 0n);
      if (randHeld < BigInt(fee)) {
        return { amount: '0', fee: String(fee), inputs: 0, fee_inputs: 0, reason: NO_SPENDABLE_RAND };
      }
      // A token's max does NOT subtract the fee: the fee is RAND, from the other group.
      return { amount: have.toString(), fee: String(fee), inputs: held.length, fee_inputs: rand.length, reason: null };
    },

    /**
     * The core's own pure pre-flight check over a `rand_getBridgeState` reply the client fetched
     * (task 6.1 §1). The real one derives the release unit through the chain's `release_unit`;
     * this stub mirrors its order and its sentences closely enough to pin the JS side's plumbing.
     * The refusal table itself is asserted against the REAL core in
     * `web/wallet/test/core.integration.test.mjs`.
     */
    burn_is_possible: ({ bridge_state: state, asset, to_chain: toChain, token, amount, relayer_fee: relayerFee }) => {
      if (!state || state.enabled !== true) throw new Error('this chain has no bridge, so there is nothing to burn to');
      const rows = Array.isArray(state.assets) ? state.assets : [];
      const ofAsset = rows.filter((r) => Number(r && r.index) === Number(asset));
      if (ofAsset.length === 0) {
        const known = rows.map((r) => Number(r && r.index)).filter((i) => Number.isFinite(i));
        throw new Error(`asset ${asset} is not in this chain's registry, so no note of it was ever deposited${known.length ? ` (registered: ${known.join(', ')})` : ' (the registry is empty)'}`);
      }
      const backing = ofAsset.find((r) => Number(r.chain) === Number(toChain) && r.token === token);
      if (!backing) {
        const coins = ofAsset.map((r) => `chain ${r.chain} token ${r.token}`).join(', ');
        throw new Error(`coin ${token} on chain ${toChain} does not back asset ${asset}; its backings are: ${coins}`);
      }
      const decimals = Number(backing.decimals ?? 8);
      const unit = 10n ** BigInt(Math.max(0, 8 - decimals));
      if (BigInt(amount) % unit !== 0n || BigInt(relayerFee || '0') % unit !== 0n) {
        throw new Error(`${token} on chain ${toChain} has ${decimals} decimals: the amount and the relayer fee must be multiples of ${unit}`);
      }
      const locked = BigInt(String(backing.locked ?? '0'));
      if (BigInt(amount) > locked) {
        throw new Error(`only ${locked} is locked in that coin on chain ${toChain}; choose another backing or a smaller amount`);
      }
      return true;
    },

    prove_transfer: () => { throw new Error('prove_transfer must never run in wasm'); },
    // The address-sharing trio (spec 2026-09-26 §2), in the core's own shapes: every one of them
    // is wallet-core's code in a real build, so this stub only has to answer in its shapes. The
    // link grammar here is deliberately the simplest one that round-trips the tests' values.
    address_fingerprint: ({ address }) => {
      if (!String(address).startsWith('rand1')) throw new Error('address: not a shielded address');
      return { fingerprint: 'STUB-FING-ERPR-INT0' };
    },
    uri_format: ({ address, amount, asset, memo }) => {
      if (!String(address).startsWith('rand1')) throw new Error('address: not a shielded address');
      const q = [];
      if (amount) q.push(`amount=${amount}`);
      if (asset) q.push(`asset=${asset}`);
      if (memo) q.push(`memo=${encodeURIComponent(memo)}`);
      return { uri: `randpay:${address}${q.length ? `?${q.join('&')}` : ''}` };
    },
    uri_parse: ({ uri }) => {
      const m = /^randpay:(rand1[^?]*)(?:\?(.*))?$/i.exec(String(uri));
      if (!m) throw new Error('not a randpay: link');
      const out = { address: m[1], amount: null, asset: null, memo: null, fingerprint: 'STUB-FING-ERPR-INT0' };
      for (const pair of (m[2] || '').split('&').filter(Boolean)) {
        const [k, v = ''] = pair.split('=');
        out[k] = decodeURIComponent(v);
      }
      return out;
    },
    format_amount: ({ units }) => String(units),
    // Delegated proving: the core's own parser and fingerprint (in a stub grammar), and the proof
    // split — `prepare_*` returns a constant sealed job and a `pending` that carries, like the real
    // one, no spend key; `finish_proof` assembles the result `prove_*` would have from it.
    parse_prover_link: ({ link }) => {
      const m = /^randprover:([A-Za-z0-9]+)\?(.*)$/.exec(String(link));
      if (!m) throw new Error('not a randprover: link');
      const q = {};
      for (const pair of m[2].split('&')) { const [k, v = ''] = pair.split('='); q[k] = decodeURIComponent(v); }
      if (!q.url) throw new Error('the link has no url');
      if (!/^[0-9a-f]{64}$/.test(q.token || '')) throw new Error('token is not 64 hex digits');
      return { kem_ek: proverEk(m[1]), url: q.url, token: q.token, own: q.own === '1', fingerprint: proverFingerprint(m[1]) };
    },
    prover_fingerprint: ({ kem_ek: ek }) => fingerprintOfEk(ek),
    chain_guests: (p) => stubChainGuests(p),
    prepare_transfer: (p) => stubPrepared('transfer', p),
    prepare_burn: (p) => stubPrepared('burn', p),
    finish_proof: ({ pending, reply_hex: reply }) => {
      if (reply !== PROVER_REPLY) throw new Error('the prover\'s reply does not open');
      return stubResult(pending);
    },
  };
  const impl = { ...defaults, ...overrides };
  return {
    calls,
    async call(method, params = {}) {
      calls.push([method, params]);
      const fn = impl[method];
      if (!fn) throw new Error(`unknown method ${method}`);
      return fn(params);
    },
  };
}

/**
 * `prepare_*`'s reply in the stub: the request's public facts in `pending`, never its spend key —
 * after the real core's refusals, in its order: the chain's guests decide the witness kind (never
 * the caller), a spend-key witness needs `prover.own`, and a prover's fee is not paid.
 */
function stubPrepared(kind, p) {
  if (!p.prover || !/^[0-9a-f]{64}$/.test(p.prover.token || '')) throw new Error('prover: token must be 64 hex characters');
  const guests = stubChainGuests({ hc_bundle: p.prover.hc_bundle ?? p.hc_bundle ?? null, hc_auth: p.hc_auth ?? null });
  const asked = p.prover.witness_kind;
  if (asked !== undefined && asked !== null && asked !== guests.witness_kind) {
    throw new Error(`witness_kind "${asked}" is not what this chain's bundle guest takes (${guests.witness_kind})`);
  }
  if (guests.witness_kind === 'spend_key' && p.prover.own !== true) throw new Error(NOT_OWN);
  const fee = p.prover.fee;
  if (fee !== undefined && fee !== null && !(fee && /^0+$/.test(String(fee.amount)))) {
    throw new Error('this prover charges a fee, and this version of the wallet does not pay a prover\'s fee');
  }
  const asset = Number(p.asset) || 0;
  const slot = kind === 'transfer' ? (asset === 0 ? 2 : 0) : null;
  const pending = {
    kind, tx_hex: 'ab'.repeat(200), expected: 'ee'.repeat(32), reply_key: 'cc'.repeat(32),
    max_proof_bytes: p.max_proof_bytes ?? 2097152, profile: p.profile || 'production',
    hc_bundle: guests.hc_bundle, witness_kind: guests.witness_kind,
    scalars: {
      time: 7, asset, amount: String(p.amount), change: '0', fee_change: '0', fee: String(p.fee),
      // Two-hex-digit patterns no fixture key uses (SPEND_KEY is a1…, PK c3…), so a leak probe
      // never mistakes a slot array for a secret.
      nullifiers: ['50', '51', '52', '53'].map((x) => x.repeat(32)),
      commitments: ['60', '61', '62', '63'].map((x) => x.repeat(32)),
      tx_keys: ['70', '71', '72', '73'].map((x) => x.repeat(32)),
      payment_slot: slot,
      payment_tx_key: slot === null ? null : `7${slot}`.repeat(32),
      payment_commitment: slot === null ? null : `6${slot}`.repeat(32),
      spent_indices: [...(p.inputs || []), ...(p.fee_inputs || [])].map((i) => i.note.index),
      proofs: 1,
      relayer_fee: kind === 'burn' ? String(p.relayer_fee) : null,
      to_chain: kind === 'burn' ? Number(p.to_chain) : null,
      token: kind === 'burn' ? String(p.token) : null,
      to: kind === 'burn' ? String(p.to) : null,
    },
  };
  return { sealed_hex: SEALED_JOB, pending, expected: pending.expected };
}

/** `finish_proof`'s result in the stub: `prove_*`'s shape, from `pending.scalars`. */
export const PROVED_TX_HASH = '9d'.repeat(32);
function stubResult(pending) {
  const sc = pending.scalars;
  const base = {
    tx_hex: pending.tx_hex, hash: PROVED_TX_HASH, time: sc.time, asset: sc.asset, amount: sc.amount,
    change: sc.change, fee_change: sc.fee_change, fee: sc.fee, tier: 14, proof_bytes: 1_429_764,
    tx_bytes: 1_435_625, nullifiers: sc.nullifiers, commitments: sc.commitments, tx_keys: sc.tx_keys,
    payment_slot: sc.payment_slot, payment_tx_key: sc.payment_tx_key, payment_commitment: sc.payment_commitment,
    spent_indices: sc.spent_indices, proofs: sc.proofs,
  };
  if (pending.kind === 'burn') Object.assign(base, { relayer_fee: sc.relayer_fee, to_chain: sc.to_chain, token: sc.token, to: sc.to });
  return base;
}

// --------------------------------------------------------------------------------- stub fetch --
/** A JSON-RPC endpoint over a table of `method -> (params) => result`. Records every request. */
export function stubFetch(table = {}) {
  const requests = [];
  const defaults = {
    rand_getHead: () => ({ height: 100, hash: 'ff'.repeat(32), view: 120 }),
    rand_getTreeInfo: () => ({ next_index: 2, root: '0'.repeat(64), nullifiers: 0 }),
    rand_getCommitments: () => [],
    rand_getNullifiers: () => [],
    rand_getBridgeState: () => ({ enabled: false }),
    rand_getAssets: () => [],
    // Chain 14's RPL token registry. A chain with no `tokens` section answers exactly this.
    rand_getTokens: () => ({ enabled: false, tokens: [] }),
    rand_estimateFee: () => '1000000',
    rand_status: () => ({ height: 100, peer_count: 3, syncing: false }),
    rand_chainId: () => 13,
    // An honest node names its chain. A node that serves neither this nor `rand_chainId` is
    // refused outright now (it could otherwise bypass the wrong-chain check by omitting two
    // methods), so the DEFAULT stub has to be an honest node — the anonymous one is a fixture
    // some tests build deliberately.
    rand_getGenesisHash: () => GENESIS,
    // A paired prover's four methods (they reach the prover's URL, not the node's, through the
    // same injected fetch — which is how the key-leak probes see them). The default job proves at
    // once; a test scripts `prover_status` to walk it through queued and proving.
    prover_info: () => proverInfo(),
    prover_submit: () => ({ job: 'job-1' }),
    prover_status: () => ({ state: 'done', reply: PROVER_REPLY }),
    prover_cancel: () => ({ cancelled: true }),
  };
  const impl = { ...defaults, ...table };
  const fn = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url, body, raw: init.body });
    const handler = impl[body.method];
    if (!handler) {
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: `unknown method ${body.method}` } }) };
    }
    let result;
    try { result = await handler(body.params); } catch (err) {
      // A handler may throw a JSON-RPC error of its own (`err.code`, `err.data`) — the prover's
      // `busy` is one — and every other throw is the node's generic -32000.
      const error = { code: Number.isInteger(err.code) ? err.code : -32000, message: err.message };
      if (err.data !== undefined) error.data = err.data;
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: body.id, error }) };
    }
    return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: body.id, result }) };
  };
  fn.requests = requests;
  return fn;
}

/** A fetch whose genesis hash (and chain id) can be switched between calls. */
export function chainFetch(state, table = {}) {
  return stubFetch({
    rand_getGenesisHash: () => state.genesis,
    rand_chainId: () => state.chainId,
    ...table,
  });
}

/** A node that answers only the methods listed; anything else is an unknown-method RPC error. */
export function nodeWithout(missing, table = {}) {
  const gone = {};
  for (const method of missing) gone[method] = () => { throw new Error(`unknown method ${method}`); };
  return stubFetch({ ...gone, ...table });
}

/**
 * One `rand_getTokens` row, modelled on what the live chain-14 node actually answers for zUSD:
 * a bridged token at index 1, eight decimals on Rand, backed by **seven coins across four chains**
 * — which is the whole reason `assets.list()` carries `backings` instead of one `chain`.
 *
 * `USDT_ETH` is the first of them, and is the coin the withdraw fixtures burn to.
 */
export const USDT_ETH = '000000000000000000000000dac17f958d2ee523a2206206994597c13d831ec7';
export const USDC_ETH = '000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
export const USDT_BSC = '00000000000000000000000055d398326f99059ff775485246999027b3197955';

export function backing(chain, token, { decimals = 6, locked = '900000000' } = {}) {
  return { chain, token, decimals, locked, mint_cap_per_day: '10000000000000', minted_today: '0', mint_day: 20716 };
}

export function zusd(backings = [backing(2, USDT_ETH), backing(2, USDC_ETH, { locked: '0' }), backing(3, USDT_BSC, { decimals: 18 })]) {
  return {
    index: 1,
    id: '32e5ab28c782c663e14da2650a3feb12f16a12db85599f4f62dc169d26f37b1f',
    id_text: 'rpl1xtj6k2x8strx8c2d5fjs50ltztck5ykms4ve7nmzmstf6fhn0v0spelqtx',
    name: 'Shielded USD', symbol: 'zUSD', decimals: 8, mint_nonce: 0,
    total_supply: '3600000000', registered_at: 256,
    authority: { kind: 'bridge', backings },
  };
}

/** The whole `rand_getTokens` reply around a list of token rows. */
export function tokenRegistry(tokens = [zusd()], { nextIndex } = {}) {
  return {
    enabled: true,
    registration_fee: '1000000000',
    next_index: nextIndex ?? (tokens.reduce((m, t) => Math.max(m, t.index), 0) + 1),
    tokens,
  };
}

/** `rand_getAssets` / `rand_getBridgeState.assets` — the same registry, one row per backing. */
export function assetRows(token = zusd()) {
  return (token.authority.backings || []).map((b, i) => ({
    index: token.index, chain: b.chain, token: b.token, decimals: b.decimals, locked: b.locked,
    mint_cap_per_day: b.mint_cap_per_day, minted_today: b.minted_today, mint_day: b.mint_day,
    asset_id: `${String(i + 10).repeat(32)}`.slice(0, 64),
  }));
}

export function stubPlatform() {
  const copied = [];
  return { name: 'test', copied, openExternal() {}, copy(text) { copied.push(text); } };
}

/**
 * Spies on WebCrypto for the duration of `fn`, recording when each PBKDF2 derivation *starts* and
 * *ends* — which is how "the attempts ran one at a time" is asserted, rather than by timing.
 */
export async function withKdfSpy(fn) {
  const real = globalThis.crypto;
  const order = [];
  const derives = [];
  let seq = 0;
  const spy = {
    getRandomValues: (a) => real.getRandomValues(a),
    randomUUID: () => real.randomUUID(),
    subtle: {
      importKey: (...a) => real.subtle.importKey(...a),
      encrypt: (...a) => real.subtle.encrypt(...a),
      decrypt: (...a) => real.subtle.decrypt(...a),
      deriveKey: async (algo, ...rest) => {
        const id = ++seq;
        derives.push(algo);
        order.push(`start:${id}`);
        try {
          return await real.subtle.deriveKey(algo, ...rest);
        } finally {
          order.push(`end:${id}`);
        }
      },
    },
  };
  Object.defineProperty(globalThis, 'crypto', { value: spy, configurable: true });
  try {
    return await fn({ order, derives });
  } finally {
    Object.defineProperty(globalThis, 'crypto', { value: real, configurable: true });
  }
}

/** Everything any stub was ever handed, flattened to one searchable string. */
export function everythingRecorded({ core, storage, fetch, platform }) {
  return JSON.stringify([
    core.calls.map(([m, p]) => [m, p]),
    storage.writes,
    [...storage.local.entries()],
    fetch.requests,
    platform.copied || [],
  ]);
}

export function assertKeyNeverLeaked(env, key = SPEND_KEY) {
  const haystack = everythingRecorded(env);
  // The core is the one place the key legitimately goes (wallet_info/scan_page/select_inputs take
  // it as a parameter); everything else must never have seen it.
  const withoutCore = JSON.stringify([
    env.storage.writes,
    [...env.storage.local.entries()],
    env.fetch.requests,
    env.platform.copied || [],
  ]);
  assert.ok(haystack.length > 0);
  assert.ok(!withoutCore.includes(key), 'the plaintext spend key reached storage, the network or the clipboard');
}

// --------------------------------------------------------------------- several nodes at once ---
export const URL_A = 'http://127.0.0.1:7400';
export const URL_B = 'http://127.0.0.1:7401';
export const URL_C = 'http://127.0.0.1:7402';

/**
 * A fetch that serves several nodes, one per URL, and records every call as `port:method` in one
 * shared log — so a test can assert not only what was asked but *whom*.
 */
export function nodeFarm(nodes) {
  const log = [];
  const held = [];
  const fn = async (url, init) => {
    const body = JSON.parse(init.body);
    const port = String(url).split(':').pop();
    log.push(`${port}:${body.method}`);
    const node = nodes[url];
    if (!node) throw new Error(`no node at ${url}`);
    const answer = node[body.method];
    if (answer === undefined) {
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: `unknown method ${body.method}` } }) };
    }
    let result;
    try { result = typeof answer === 'function' ? await answer(body.params) : answer; } catch (err) {
      return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: err.message } }) };
    }
    return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: body.id, result }) };
  };
  fn.log = log;
  fn.held = held;
  fn.callsTo = (port) => log.filter((line) => line.startsWith(`${port}:`));
  return fn;
}

/** A stub core whose build defaults to this endpoint set — the only way one is ever configured. */
export function coreOn(urls, overrides = {}) {
  return stubCore({ version: () => ({ ...CORE_VERSION, default_rpc_urls: [...urls] }), ...overrides });
}

/**
 * A `nodeFarm` with holes in the WIRE rather than in the node: `isDead(url, method)` decides which
 * requests never reach an endpoint at all.
 *
 * The difference matters and is the whole reason this exists (task 5.0). A `nodeFarm` handler that
 * throws produces a JSON-RPC *error reply* — the node answered, and a wallet must never repeat
 * that question elsewhere. What a proxy going away produces is a `fetch` that rejects before a
 * reply exists, which is the only failure a wallet may carry to another endpoint. Dead requests
 * are still logged (with a trailing `!`) so a test can assert they were attempted.
 */
export function unreachable(farm, isDead) {
  const fn = async (url, init) => {
    const body = JSON.parse(init.body);
    if (isDead(url, body.method)) {
      farm.log.push(`${String(url).split(':').pop()}:${body.method}!`);
      throw new TypeError('fetch failed');
    }
    return farm(url, init);
  };
  fn.log = farm.log;
  fn.callsTo = farm.callsTo;
  return fn;
}

/** The methods an honest node of a given chain answers. `hold` gates one method open. */
export function node({ chainId, genesis, height = 100, hold }) {
  const base = {
    rand_getHead: { height, hash: 'ff'.repeat(32) },
    rand_getTreeInfo: { next_index: 0, root: '0'.repeat(64), nullifiers: 0 },
    rand_getCommitments: [],
    rand_getNullifiers: [],
    rand_getBridgeState: { enabled: false },
    rand_getAssets: [],
    rand_getTokens: { enabled: false, tokens: [] },
    rand_estimateFee: '1000000',
    rand_status: { height, peer_count: 1, syncing: false },
    rand_chainId: chainId,
    rand_getGenesisHash: genesis,
    rand_mint: `0x${'ab'.repeat(32)}`,
  };
  if (hold) base[hold.method] = async () => { await hold.gate; return hold.value; };
  return base;
}

/**
 * Records every `Map.prototype.set` made while `run()` is in flight.
 *
 * `chainState` (backend-shared.js) is a private closure variable with no getter in the Backend
 * contract, so the only way to see what a scan recorded against a URL without changing production
 * code is to watch the `Map.set` that writes it — the same kind of black-box probe as the fetch
 * log above, aimed at a different boundary. `mapStorage`'s own `local`/`sessionMap` are real
 * `Map`s too, so several other entries come through this same patch (the note store, the wallet
 * record, …); none of them is `{state: 'ok', …}` shaped, which is what the callers actually look
 * for, so they need no filtering by hand.
 */
export async function capturingMapWrites(run) {
  const captured = [];
  const original = Map.prototype.set;
  Map.prototype.set = function patched(key, value) { captured.push([key, value]); return original.call(this, key, value); };
  try {
    await run();
  } finally {
    Map.prototype.set = original;
  }
  return captured;
}
