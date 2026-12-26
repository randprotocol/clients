// In-memory fake implementation of the ui/backend.js contract, for tests (used both by this
// package's own tests and by later tasks' screen/flow tests). Every method is async and every
// call is recorded on `b.calls` as `['group.method', ...args]`.

const MIN_PASSWORD_LEN = 10;

export const FAKE_SUMMARY = Object.freeze({
  outputs: [
    { owner_fingerprint: '73b39a1c1c0a542c', to_account: false, amount: '0', asset: 0, memo: '', matches: null, needs_payee: false },
    { owner_fingerprint: 'aa07d8b1a7719fe1', to_account: false, amount: '0', asset: 0, memo: '', matches: null, needs_payee: false },
    { owner_fingerprint: '01d4e78ab6788c5a', to_account: false, amount: '10000000000', asset: 0, memo: '', matches: 'ABCD-EFGH-JKMN-PQRS', needs_payee: true },
    { owner_fingerprint: 'e5bd99d6fa68638e', to_account: true, amount: '14999000000', asset: 0, memo: '', matches: null, needs_payee: false },
  ], recipients_checked: true, fee: '1000000', burns: { burn_a: '0', burn_asset: 0, burn_r: '0' }, expires_at: 2024,
  signing_message: '00', policy_fingerprint: 'SSJG-ERXD-74B6-SS8Z', chain_id: 21, genesis: '00'.repeat(32), binding_domain: 1,
  lines: [
    '0: → 0 RAND to 73b39a1c1c0a542c memo "" (owner key verified; delivery key NOT verifiable from this proposal)',
    '1: → 0 RAND to aa07d8b1a7719fe1 memo "" (owner key verified; delivery key NOT verifiable from this proposal)',
    '2: → 10 RAND to 01d4e78ab6788c5a memo "" (owner key verified; delivery key NOT verifiable from this proposal)',
    '3: → 14.999 RAND to this account e5bd99d6fa68638e memo "" (owner key verified; delivery key NOT verifiable from this proposal)',
    'fee 0.001 RAND', 'burn 0 of asset 0, 0 RAND',
  ],
});


/**
 * `wallet-core`'s `NO_SPENDABLE_RAND`, as the real engine surfaces it. A token transfer pays its
 * fee in RAND out of the other half of the same bundle, so a wallet holding only the token cannot
 * send it at all — and the screens show the backend's sentence verbatim, which is what the flow
 * tests pin.
 */
export const NO_SPENDABLE_RAND_TEXT = 'a transfer pays its fee in RAND, and this wallet holds no '
  + 'spendable RAND: receive some RAND (on a testnet, `rand faucet`) and retry';

/**
 * A stand-in for the core's `address_fingerprint` (spec 2026-09-26 §2.1): deterministic per
 * address, in the real grouped shape (four groups of four Crockford digits). NOT the real
 * derivation — the fake has no core — so tests compare against this function, never a literal.
 */
/** A real 24-word phrase (BIP-39's 0x80… vector), for the screens that show one. */
export const FAKE_PHRASE = 'letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic bless';

export function fakeFingerprint(address) {
  const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let h = 2166136261;
  let out = '';
  const s = String(address);
  for (let round = 0; out.length < 16; round += 1) {
    for (let i = 0; i < s.length; i += 1) h = Math.imul(h ^ s.charCodeAt(i) ^ round, 16777619) >>> 0;
    out += ALPHABET[h % 32];
  }
  return out.match(/.{4}/g).join('-');
}

function fixedAddress() {
  return 'rand1' + 'q'.repeat(40);
}

function fixedPk() {
  return 'ab'.repeat(32);
}

function defaultSettings() {
  return {
    rpcUrl: 'http://127.0.0.1:8899',
    rpcUrls: ['https://rpc.randprotocol.org'],
    theme: 'system', autoLockMin: 15, explorerUrl: 'https://randscan.org', chainId: 14,
    prover: { mode: 'device' },
  };
}

function defaultAssets() {
  return [
    { index: 0, id: 'rand', name: 'Rand', symbol: 'RAND', decimals: 9, balance: '3500000000', pending: '0' },
    // A bridged token carries **every backing** — the coins on other chains that are holding its
    // value — exactly as the real `assets.list()` threads them through from `rand_getTokens`. One
    // token can have several (zUSD has seven), and a burn names the one it redeems, so the
    // Withdraw flow picks a backing rather than a chain. Chain 2 is an EVM chain, so that flow
    // validates a 20-byte address against it.
    {
      index: 1, id: 'wrapped-eth', idText: `rpl1${'q'.repeat(58)}`,
      name: 'Wrapped Ether', symbol: 'wETH', decimals: 8,
      balance: '120000000', pending: '0',
      backings: [{ chain: 2, token: 'ee'.repeat(32), locked: '900000000', decimals: 18 }],
    },
  ];
}

/** The shape ui/ recognises as "this was cancelled", not "the node failed". */
function abortError() {
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function requirePassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD_LEN) {
    throw new Error(`password must be at least ${MIN_PASSWORD_LEN} characters`);
  }
}

// Subscription-style members: they answer with an unsubscribe function (or nothing) and must not
// be made async, exactly as ui/app.js's SYNC_PASSTHROUGH describes. A fake that promise-wraps
// them would hide the very bug that list exists to prevent.
const PASSTHROUGH = new Set(['onLocked', 'noteActivity', 'onChanged']);

/** Wraps every function in `defs` (merged with `overridesGroup`) so calls are recorded on `calls`. */
function buildGroup(groupName, defs, overridesGroup, calls) {
  const merged = { ...defs, ...(overridesGroup || {}) };
  const out = {};
  for (const [key, val] of Object.entries(merged)) {
    if (typeof val === 'function' && PASSTHROUGH.has(key)) {
      out[key] = (...args) => { calls.push([`${groupName}.${key}`, ...args]); return val(...args); };
    } else if (typeof val === 'function') {
      out[key] = async (...args) => {
        calls.push([`${groupName}.${key}`, ...args]);
        return val(...args);
      };
    } else {
      out[key] = val;
    }
  }
  return out;
}

function createBackend(initial = {}, overrides = {}) {
  const state = {
    wallet: null, // { address, pk, password }
    unlocked: false,
    settings: defaultSettings(),
    assets: defaultAssets(),
    activity: [],
    notes: [],
    clipboard: '',
    scannedHeight: 1000,
    head: 1000,
    lastSyncMs: Date.now(),
    rescans: [],
    bridgeEnabled: true,
    bridgeChains: [2, 3, 4],
    // The chain's `envelope_bytes` (`send.limits`): a memo chain by default; `null` is a chain
    // that carries no memo.
    envelopeBytes: 1860,
    contacts: new Map(),
    // Private multisig signer profiles: `[{id, label, index}]`, and what `signers.check` answers.
    signers: [],
    signerCheck: { summary: FAKE_SUMMARY, signable: true, head: 100, blocksLeft: 1924 },
    // Delegated proving: the remote proof still in flight (`send.pending`), `{job, name, kind,
    // startedAt}` or null, and what `prover.probe` answers for a paired prover.
    pendingProof: null,
    proverProbe: { ok: true, queue: { depth: 0, max: 4, proving: 0 }, witnessKinds: ['spend_key'], fee: null, hcBundles: [] },
    ...initial,
  };

  const calls = [];

  const walletDefs = {
    exists: () => !!state.wallet,
    create: (password) => {
      requirePassword(password);
      state.wallet = { address: fixedAddress(), pk: fixedPk(), password };
      state.unlocked = true;
      return { address: state.wallet.address, pk: state.wallet.pk };
    },
    import: (secret, password) => {
      requirePassword(password);
      state.wallet = { address: fixedAddress(), pk: fixedPk(), password };
      state.unlocked = true;
      return { address: state.wallet.address, pk: state.wallet.pk };
    },
    unlock: (password) => {
      if (!state.wallet) throw new Error('no wallet');
      if (password !== state.wallet.password) throw new Error('wrong password');
      state.unlocked = true;
    },
    // Re-authentication only: it answers the question and changes nothing, so the wallet session
    // the caller is in survives it (see ui/backend.js).
    verifyPassword: (password) => !!state.wallet && password === state.wallet.password,
    lock: () => {
      state.unlocked = false;
    },
    isUnlocked: () => state.unlocked,
    info: () => {
      if (!state.wallet) throw new Error('no wallet');
      return { address: state.wallet.address, pk: state.wallet.pk };
    },
    // Any kind of address (fullnode issue #217): `rand1`, `rand2` or `rand3`.
    parseAddress: (address) => {
      const valid = typeof address === 'string' && /^rand[123]/.test(address) && address.length >= 45;
      return valid ? { valid: true } : { valid: false, reason: 'not a rand1 address' };
    },
    // OPTIONAL: this wallet's address of another kind. NOT a real derivation: the rand1 address
    // with its prefix swapped and a scheme tag, enough for a screen to tell the kinds apart.
    kemAddress: (scheme) => {
      if (!state.wallet) throw new Error('no wallet');
      const prefix = { 'ml-kem-768': 'rand1', 'ml-kem-1024': 'rand2', 'x25519-ml-kem-1024': 'rand3' }[scheme];
      if (!prefix) throw new Error(`${JSON.stringify(scheme)} is not a KEM scheme`);
      const address = prefix === 'rand1' ? state.wallet.address : `${prefix}${state.wallet.address.slice(5)}${prefix === 'rand2' ? 'm' : 'x'.repeat(4)}`;
      return { address, scheme, prefix, fingerprint: fakeFingerprint(address) };
    },
    viewingKey: () => `vk-${state.wallet ? state.wallet.pk : ''}`,
    recoveryPhrase: () => FAKE_PHRASE,
    exportSpendKey: () => `sk-${state.wallet ? state.wallet.pk : ''}`,
    wipe: () => {
      state.wallet = null;
      state.unlocked = false;
    },
  };

  const syncDefs = {
    // Return copies, not live references, so a caller mutating the result (or a later state
    // change) can never reach back into this backend's own arrays — the same convention
    // assets.list() already follows below.
    cached: () => ({
      notes: state.notes.map((n) => ({ ...n })),
      activity: state.activity.map((a) => ({ ...a })),
      scannedHeight: state.scannedHeight,
      head: state.head,
      lastSyncMs: state.lastSyncMs,
    }),
    // `options.signal` is the wallet session's AbortSignal (see ui/backend.js). This fake answers
    // immediately, so the only abort it can observe is one that already happened before the call;
    // it *rejects* with an AbortError then, the way a real backend would mid-scan. `async` on
    // purpose, rather than leaning on buildGroup's wrapper: the contract says every backend method
    // reports failure through a rejected promise, never a synchronous throw, and a fake that only
    // happens to satisfy that because of how it is wrapped is not pinning the contract down.
    scan: async (onProgress, options) => {
      const signal = options && options.signal;
      if (signal && signal.aborted) throw abortError();
      if (typeof onProgress === 'function') onProgress({ scanned: state.scannedHeight, head: state.head });
      return {
        notes: state.notes.map((n) => ({ ...n })),
        activity: state.activity.map((a) => ({ ...a })),
        scannedHeight: state.scannedHeight,
        head: state.head,
        lastSyncMs: state.lastSyncMs,
      };
    },
  };

  // OPTIONAL in the contract (ui/backend.js), present here so the Settings control and the
  // wrong-chain banner's action are exercised. A test deletes it to cover the other branch.
  syncDefs.rescan = async (options = {}) => {
    state.rescans.push(options || {});
    if (options && options.forChain) { state.notes = []; state.activity = []; }
    return {
      notes: state.notes.map((n) => ({ ...n })),
      activity: state.activity.map((a) => ({ ...a })),
      scannedHeight: 0,
      head: state.head,
      lastSyncMs: Date.now(),
    };
  };

  const assetsDefs = {
    list: () => state.assets.map((a) => ({ ...a })),
  };

  const FEE = 10000n;
  // The send logic reads the SAME list the screens are served — through the wrapped,
  // override-aware method, not `state.assets` — so a test whose wallet holds no RAND gets the
  // refusal that wallet would really get. Wired up after construction (below).
  const self = { api: null };
  const servedAssets = async () => (self.api ? self.api.assets.list() : state.assets.map((a) => ({ ...a })));
  /** How much spendable RAND this wallet has to pay a fee out of. */
  const randBalance = async () => BigInt(((await servedAssets()).find((a) => a.index === 0) || {}).balance || '0');

  /** The core's `format_amount` for its refusal sentences: nine decimals, no grouping. */
  const fmtRand = (units) => {
    const base = 1000000000n;
    const frac = (units % base).toString().padStart(9, '0').replace(/0+$/, '');
    return frac ? `${units / base}.${frac}` : `${units / base}`;
  };
  /**
   * The two refusals a token transfer gets out of `wallet-core`'s `select_rand_fee`, mirrored
   * exactly: NO RAND at all is `NO_SPENDABLE_RAND_TEXT`; some, but not enough for the fee, is the
   * fee's own "insufficient balance" — the screens show either sentence verbatim.
   */
  const feeRefusal = async () => {
    const rand = await randBalance();
    if (rand === 0n) return NO_SPENDABLE_RAND_TEXT;
    if (rand < FEE) return `the RAND fee: insufficient balance: have ${fmtRand(rand)} RAND, need ${fmtRand(FEE)} RAND`;
    return null;
  };

  const sendDefs = {
    canProve: () => ({ ok: false, reason: 'test' }),
    limits: () => ({ envelopeBytes: state.envelopeBytes }),
    // Chain 14 transfers any asset, and the fee is RAND out of slots 2–3 of the same bundle — so
    // a wallet holding a token and no RAND cannot send that token, and the refusal is the core's
    // own sentence, made before anything is selected (ui/backend.js on `send.estimate`).
    estimate: async (req = {}) => {
      if (Number(req.asset) !== 0) {
        const refusal = await feeRefusal();
        if (refusal) throw new Error(refusal);
      }
      return { fee: FEE.toString(), inputs: 1, feeInputs: Number(req.asset) === 0 ? 0 : 1, change: '0', feeChange: '0', proofs: 1 };
    },
    // Optional in the contract (see ui/backend.js). Exact here because this fake knows its own
    // arithmetic — and asset-aware, because the two answers differ: a RAND transfer pays its fee
    // out of the very notes it is sending, and a TOKEN transfer pays it out of the RAND half of
    // the bundle, so the whole token balance is sendable (or none of it is, if there is no RAND).
    maxSendable: async ({ asset = 0 } = {}) => {
      const entry = (await servedAssets()).find((a) => a.index === asset);
      const balance = BigInt((entry && entry.balance) || '0');
      if (Number(asset) === 0) {
        const amount = balance > FEE ? balance - FEE : 0n;
        return { amount: amount.toString(), fee: FEE.toString() };
      }
      // The same question the core's max_sendable asks `select_rand_fee`, so "Max" and the plan
      // behind Review can never disagree about whether the fee is payable.
      const refusal = await feeRefusal();
      if (refusal) return { amount: '0', fee: FEE.toString(), reason: refusal };
      return { amount: balance.toString(), fee: FEE.toString() };
    },
    // `options.signal` is the session-linked AbortSignal (see ui/backend.js). This fake answers
    // immediately, so the only abort it can observe is one that happened before the call; it
    // rejects with an AbortError then, the way a real prover would mid-proof.
    send: async (_req, onPhase, options) => {
      const signal = options && options.signal;
      if (signal && signal.aborted) throw abortError();
      if (typeof onPhase === 'function') {
        for (const phase of ['selecting', 'witness', 'proving', 'submitting', 'confirming']) onPhase(phase);
      }
      return { hash: `0x${'ab'.repeat(32)}`, txKey: `tk-${'cd'.repeat(16)}` };
    },
    // OPTIONAL in the contract: a remote proof left in flight (a popup closed mid-proof). A test
    // seeds `pendingProof` (initial state) to have the screens find one on mount.
    pending: () => (state.pendingProof ? { ...state.pendingProof } : null),
    resume: async (onPhase, options) => {
      const signal = options && options.signal;
      if (signal && signal.aborted) throw abortError();
      const rec = state.pendingProof;
      if (!rec) { const err = new Error('No proof is pending.'); err.definite = true; throw err; }
      if (typeof onPhase === 'function') {
        onPhase('proving', { prover: rec.name });
        onPhase('submitting');
        onPhase('confirming');
      }
      state.pendingProof = null;
      return rec.kind === 'burn'
        ? { hash: `0x${'be'.repeat(32)}` }
        : { hash: `0x${'ab'.repeat(32)}`, txKey: `tk-${'cd'.repeat(16)}` };
    },
    cancelPending: () => { const had = !!state.pendingProof; state.pendingProof = null; return had; },
  };

  const faucetDefs = {
    request: () => ({ hash: `0x${'11'.repeat(32)}` }),
  };

  // OPTIONAL in the contract (ui/backend.js) — a whole group most shells do not have. Present here
  // so the Withdraw flow can be driven; a test deletes `backend.bridge` (or overrides
  // `canWithdraw`) to cover the shells that cannot withdraw at all.
  const BURN_FEE = 10000000n; // gas::BRIDGE_BURN_FEE, 0.01 RAND
  const bridgeDefs = {
    state: () => ({ enabled: state.bridgeEnabled, chains: state.bridgeChains.slice(), mintPaused: false }),
    canWithdraw: () => (state.bridgeEnabled
      ? { ok: true }
      : { ok: false, reason: 'This chain has no bridge, so there is nothing to withdraw to.' }),
    estimate: ({ asset, amount, relayerFee = '0', token } = {}) => {
      if (Number(asset) < 1) throw new Error('RAND is not a bridged asset, so it cannot be withdrawn.');
      if (!token) throw new Error('A withdrawal names the coin it redeems.');
      const units = BigInt(amount || '0');
      const relayer = BigInt(relayerFee || '0');
      if (units <= 0n) throw new Error('A withdrawal of zero moves nothing.');
      if (relayer > units) throw new Error('The relayer fee is more than the amount being withdrawn.');
      return {
        fee: BURN_FEE.toString(),
        relayerFee: relayer.toString(),
        receive: (units - relayer).toString(),
        change: '0',
        feeChange: '0',
        // Chain 14: one bundle, one proof — for a burn exactly as for a transfer.
        proofs: 1,
      };
    },
    // Reports every phase the contract declares, in order, so a screen that labels one of them
    // wrong fails a test rather than a user. `'proving-asset'` left the vocabulary with chain 14's
    // single-bundle burn; a phase this list does not contain is one no backend may report.
    withdraw: async (_req, onPhase, options) => {
      const signal = options && options.signal;
      if (signal && signal.aborted) throw abortError();
      if (typeof onPhase === 'function') {
        for (const phase of ['selecting', 'witness', 'proving', 'submitting', 'confirming']) {
          onPhase(phase);
        }
      }
      return { hash: `0x${'be'.repeat(32)}` };
    },
  };

  // OPTIONAL in the contract (ui/backend.js): the address-sharing formats. The link grammar here
  // is the real one's shape (`randpay:<address>[?amount=…&asset=…&memo=…]`, percent-encoded
  // memo) without its checks beyond what the screens' tests lean on.
  const isAddress = (a) => typeof a === 'string' && /^rand[123]/.test(a) && a.length >= 45;
  const addressDefs = {
    fingerprint: (a) => {
      if (!isAddress(a)) throw new Error('address: not a shielded address');
      return fakeFingerprint(a);
    },
    parseLink: (uri) => {
      const m = /^randpay:([^?]*)(?:\?(.*))?$/i.exec(String(uri || '').trim());
      if (!m || !isAddress(m[1])) throw new Error('not a randpay: link');
      const out = { address: m[1], amount: null, asset: null, memo: null, fingerprint: fakeFingerprint(m[1]) };
      for (const pair of (m[2] || '').split('&').filter(Boolean)) {
        const eq = pair.indexOf('=');
        const k = eq < 0 ? pair : pair.slice(0, eq);
        if (!['amount', 'asset', 'memo'].includes(k)) throw new Error(`unknown parameter ${k}`);
        out[k] = decodeURIComponent(eq < 0 ? '' : pair.slice(eq + 1));
      }
      return out;
    },
    formatLink: ({ address, amount, asset, memo } = {}) => {
      if (!isAddress(address)) throw new Error('address: not a shielded address');
      const q = [];
      if (amount) q.push(`amount=${amount}`);
      if (asset) q.push(`asset=${asset}`);
      if (memo) q.push(`memo=${encodeURIComponent(memo)}`);
      return `randpay:${address}${q.length ? `?${q.join('&')}` : ''}`;
    },
  };

  // OPTIONAL in the contract: the address book, with the CLI's rules (ui/lib/contacts.js is the
  // real implementation; this fake keeps its own Map so a test can seed it through the API).
  const contactsDefs = {
    list: () => [...state.contacts.keys()].sort().map((name) => ({ name, address: state.contacts.get(name) })),
    add: (name, address) => {
      const lower = String(name).toLowerCase();
      if (!name || [...String(name)].length > 64 || /^rand[123]/.test(lower) || lower.startsWith('randpay:')) {
        throw new Error('a contact name is 1-64 characters and cannot start with rand1, rand2, rand3 or randpay:');
      }
      if (!isAddress(address)) throw new Error('not a shielded address');
      if (state.contacts.has(name)) throw new Error(`a contact named ${name} exists`);
      for (const [other, saved] of state.contacts) if (saved === address) throw new Error(`this address is already saved as ${other}`);
      state.contacts.set(name, address);
      return contactsDefs.list();
    },
    remove: (name) => {
      if (!state.contacts.delete(name)) throw new Error(`no contact named ${name}`);
    },
    nameOf: (address) => {
      for (const [name, saved] of state.contacts) if (saved === address) return name;
      return null;
    },
    addressOf: (name) => (state.contacts.has(name) ? state.contacts.get(name) : null),
  };

  // OPTIONAL in the contract: delegated proving's `prover` group, over the stub link grammar
  // `randprover:<KEY>?url=<url>&token=<64 hex>[&own=1]`. A test deletes `backend.prover` to cover
  // a shell without it.
  // The core's `prover_history_warning`, which the engine relays for a link not marked own.
  const PROVER_NOT_OWN = 'This prover will be able to read this wallet\'s whole history — every payment '
    + 'received and sent, before and after today. It cannot spend. To keep your history private, run your own.';
  const TRUSTED_PROVER = Object.freeze({
    name: 'RandProtocol',
    members: ['a', 'b', 'c'].map((n) => ({ name: n, url: `https://prover.randprotocol.org/m/${n}`, fingerprint: fakeFingerprint(`prover:POOL${n.toUpperCase()}`) })),
  });
  const readProverLink = (link) => {
    const m = /^randprover:([A-Za-z0-9]+)\?(.*)$/.exec(String(link || '').trim());
    if (!m) throw new Error('not a randprover: link');
    const q = {};
    for (const pair of m[2].split('&')) { const [k, v = ''] = pair.split('='); q[k] = decodeURIComponent(v); }
    if (!/^[0-9a-f]{64}$/.test(q.token || '')) throw new Error('the link\'s token is not 64 hex digits');
    let url;
    try { url = new URL(q.url); } catch { throw new Error('The pairing link\'s prover address is not a URL.'); }
    const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
      throw new Error('Use https for a prover — plain http is only allowed for a prover on this machine.');
    }
    return { key: m[1], url: String(q.url).replace(/\/+$/, ''), host: url.host, own: q.own === '1', fingerprint: fakeFingerprint(`prover:${m[1]}`) };
  };
  const signersDefs = {
    list: () => state.signers.map(({ id, label, index }) => ({ id, label, index, fingerprint: 'SSJG-ERXD-74B6-SS8Z', threshold: 2, signers: 3, address: 'rand1' + 'm'.repeat(40) })),
    preview: () => ({ fingerprint: 'SSJG-ERXD-74B6-SS8Z', threshold: 2, signers: 3, address: 'rand1' + 'm'.repeat(40), policyHash: '33'.repeat(32), index: 1, publicKey: 'bb' }),
    add: ({ label, password }) => {
      if (password !== state.wallet.password) throw new Error('wrong password');
      state.signers.push({ id: `s${state.signers.length + 1}`, label, index: 1 });
      return signersDefs.list();
    },
    recovery: ({ scheme }) => ({ phrase: FAKE_PHRASE, scheme: scheme || 'ml-dsa-65', address: 'SignerAddr1', public_key: 'cc'.repeat(16), key_file: `{"seed":"${'5e'.repeat(32)}"}\n` }),
    remove: (id) => { state.signers = state.signers.filter((s) => s.id !== id); return signersDefs.list(); },
    check: () => state.signerCheck,
    sign: (id, proposal, expected, password) => {
      if (password !== state.wallet.password) throw new Error('wrong password');
      state.signCalls = (state.signCalls || 0) + 1;
      return { share: '1:' + 'ab'.repeat(8), index: 1 };
    },
    verifyShare: (id, proposal, share) => ({ index: Number(String(share).split(':')[0]) }),
  };

  const proverDefs = {
    preview: (link) => {
      const r = readProverLink(link);
      return { url: r.url, fingerprint: r.fingerprint, own: r.own, ...(r.own ? {} : { warning: PROVER_NOT_OWN }) };
    },
    pair: (link, password) => {
      if (!state.wallet || password !== state.wallet.password) throw new Error('wrong password');
      const r = readProverLink(link);
      state.settings.prover = { mode: 'remote', name: r.host, url: r.url, kemEk: `ek-${r.key}`, fingerprint: r.fingerprint, own: r.own };
      return { ...state.settings.prover };
    },
    probe: () => (state.settings.prover && (state.settings.prover.mode === 'remote' || state.settings.prover.mode === 'default')
      ? state.proverProbe
      : { ok: false, reason: 'No prover is paired.' }),
    // Like the engine: forgetting a paired prover goes back to the default, the RandProtocol prover.
    forget: () => { state.settings.prover = { mode: 'default', ...TRUSTED_PROVER }; },
    // The prover the build ships the address of, and its one-step pairing (the same `pair`).
    trusted: () => ({ ...TRUSTED_PROVER, warning: PROVER_NOT_OWN }),
    // Wallet 0.6.8: the default (nothing paired) and none, one call each; the one-time notice.
    useDefault: () => { state.settings.prover = { mode: 'default', ...TRUSTED_PROVER }; },
    useNone: () => { state.settings.prover = { mode: 'device' }; },
    defaultNotice: () => ({ ...TRUSTED_PROVER, warning: PROVER_NOT_OWN, read: state.proverNoticeRead === true }),
    acknowledgeDefault: () => { state.proverNoticeRead = true; },
  };

  const rpcDefs = {
    // The two methods the settings screen's "Test connection" uses; anything else echoes, as
    // before, so a test can assert on a call without this fake pretending to be a whole node.
    call: (method, params) => {
      if (method === 'rand_status') return { height: state.head, peers: 8, syncing: false };
      if (method === 'rand_chainId') return state.settings.chainId;
      return { method, params: params ?? null };
    },
    // The reachability check Test and Save run (ui/backend.js on `rpc.probe`). This fake answers
    // for every URL — a test that needs a dead or wrong-chain node overrides it.
    probe: (url) => ({ url: String(url), chainId: state.settings.chainId, height: state.head }),
  };

  const settingsDefs = {
    get: () => ({ ...state.settings }),
    set: (patch) => {
      Object.assign(state.settings, patch);
      return { ...state.settings };
    },
  };

  const platformDefs = {
    name: 'fake',
    // Optional in the contract (see ui/backend.js); present here so the About section's "with a
    // version" branch is exercised. A test deletes it to cover the other branch.
    version: '1.5.0-dev',
    openExternal: (_url) => {},
    copy: (text) => { state.clipboard = String(text ?? ''); },
    // Also optional in the contract. A clipboard that remembers what `copy` put in it is exactly
    // as much of one as the screens need.
    paste: () => state.clipboard || '',
  };

  const backend = {
    wallet: buildGroup('wallet', walletDefs, overrides.wallet, calls),
    sync: buildGroup('sync', syncDefs, overrides.sync, calls),
    assets: buildGroup('assets', assetsDefs, overrides.assets, calls),
    send: buildGroup('send', sendDefs, overrides.send, calls),
    faucet: buildGroup('faucet', faucetDefs, overrides.faucet, calls),
    bridge: buildGroup('bridge', bridgeDefs, overrides.bridge, calls),
    address: buildGroup('address', addressDefs, overrides.address, calls),
    contacts: buildGroup('contacts', contactsDefs, overrides.contacts, calls),
    prover: buildGroup('prover', proverDefs, overrides.prover, calls),
    signers: buildGroup('signers', signersDefs, overrides.signers, calls),
    rpc: buildGroup('rpc', rpcDefs, overrides.rpc, calls),
    settings: buildGroup('settings', settingsDefs, overrides.settings, calls),
    platform: buildGroup('platform', platformDefs, overrides.platform, calls),
    calls,
  };
  self.api = backend;

  return backend;
}

/** In-memory fake backend: starts with no wallet. `fakeBackend(overrides)` deep-merges per-group overrides. */
export function fakeBackend(overrides = {}) {
  return createBackend({}, overrides);
}

/**
 * A fake backend that already has a wallet and is unlocked, with one activity item of each of the
 * contract's four kinds (`in`, `out`, `faucet`, `pending` — see ui/backend.js) and the two notes
 * the two `in` items reference by `index`.
 *
 * The `faucet` item deliberately carries none of the optional `address`/`block`/`fee`/`txKey`
 * fields, so a screen that renders those rows unconditionally fails a test rather than a user.
 *
 * `activity[].time` and `notes[].time` are unix seconds (the chain's convention — see
 * `groupByDay` in lib/assets.js, whose own test fixes this contract), not milliseconds; every
 * other `*Ms` field in this file (`lastSyncMs`, `Date.now()`) stays milliseconds, as named.
 */
export function unlockedBackend(overrides = {}) {
  const now = Date.now();
  const nowSec = Math.floor(now / 1000);
  const initial = {
    wallet: { address: fixedAddress(), pk: fixedPk(), password: 'unlocked-password-1' },
    unlocked: true,
    activity: [
      {
        kind: 'in', asset: 0, amount: '1000000000', time: nowSec - 3600, hash: `0x${'aa'.repeat(32)}`,
        index: 3, address: 'rand1' + 's'.repeat(40), block: 1402914,
      },
      {
        kind: 'out', asset: 0, amount: '500000000', time: nowSec - 1800, hash: `0x${'bb'.repeat(32)}`,
        address: 'rand1' + 'p'.repeat(40), block: 1402918, fee: '2100000', txKey: `tk-${'cd'.repeat(16)}`,
      },
      {
        kind: 'in', asset: 1, amount: '20000000', time: nowSec - 600, hash: `0x${'cc'.repeat(32)}`,
        index: 7, address: 'rand1' + 'w'.repeat(40), block: 1402918,
      },
      { kind: 'faucet', asset: 0, amount: '10000000000', time: nowSec - 7200, hash: `0x${'ff'.repeat(32)}` },
    ],
    notes: [
      { index: 3, asset: 0, amount: '1000000000', blockHeight: 1402914, spent: false, commitment: `0x${'a1'.repeat(32)}`, time: nowSec - 3600 },
      { index: 7, asset: 1, amount: '20000000', blockHeight: 1402918, spent: false, commitment: `0x${'c3'.repeat(32)}`, time: nowSec - 600 },
    ],
  };
  return createBackend(initial, overrides);
}
