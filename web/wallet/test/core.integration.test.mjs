// The same Backend, on the *real* wasm core rather than a stub: keys, the address, the vault and
// the unlock cycle, end to end. Nothing is stubbed here but the storage (a Map) and the node
// (there is none — every method exercised below is offline by nature).
//
// The core is loaded with `initSync` under Node, the way extension/test/smoke.mjs does it, so this
// runs in `node --test` with no browser. `rand_wallet_bg.wasm` is git-ignored build output; if it
// is absent and cannot be built, the whole file skips with a message rather than failing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { makeWasmBackend } from '../../../ui/engine/backend-wasm.js';
import { BUNDLE_INPUTS, coreApi } from '../../../ui/engine/wallet.js';
import { burnIsPossible } from '../../../ui/engine/backend-shared.js';
import { checkBridgeState, checkTokens } from '../../../ui/engine/validate.js';
import { assertBackend } from '../../../ui/backend.js';

const CORE_JS = new URL('../../../extension/shared/core/rand_wallet.js', import.meta.url);
const CORE_WASM = new URL('../../../extension/shared/core/rand_wallet_bg.wasm', import.meta.url);
const PASSWORD = 'a-real-password-for-a-real-vault';

const haveCore = existsSync(CORE_JS) && existsSync(CORE_WASM);
const BUILD_IT = 'the wasm core is not built — run `core/scripts/build-wasm.sh` (a few minutes), '
  + 'then re-run this file';
const skip = haveCore ? false : BUILD_IT;

/**
 * **This file is the only place two things are checked at all**, so its absence must not be quiet.
 *
 * `burn_is_possible`'s refusal table lives in `wallet-core` rather than in JavaScript (task 6.2 —
 * one implementation of a rule whose whole job is to agree with the ledger), and it is asserted
 * against the REAL core only here; so is the chain the shipped artefact was built for. The wasm is
 * git-ignored build output, so on a fresh clone — or a CI runner that skipped the build — both
 * would vanish into `skipped` and the suite would still read green.
 *
 * A fresh clone must not FAIL, so the default is a skip with a reason that names the command. What
 * this adds is a test that always runs: it says out loud, in the ordinary test output, that the
 * real-core coverage was not exercised — and with `RAND_REQUIRE_CORE=1` (set it wherever this is
 * run for real) the absence is an outright failure instead.
 */
test('the real-core coverage is either exercised or said out loud', (t) => {
  if (haveCore) return;
  const message = `SKIPPED: the real wasm core is absent, so the chain-14 artefact check and the `
    + `burn_is_possible refusal table did NOT run. ${BUILD_IT}.`;
  if (process.env.RAND_REQUIRE_CORE === '1') {
    assert.fail(`${message} (RAND_REQUIRE_CORE=1)`);
  }
  t.diagnostic(message);
});

/** The same `{call(method, params)}` shape the browser shells hand the backend, synchronous here. */
async function realCore() {
  const mod = await import(CORE_JS.href);
  mod.initSync({ module: readFileSync(CORE_WASM) });
  return {
    async call(method, params = {}) {
      const reply = JSON.parse(mod.call(method, JSON.stringify(params)));
      if (!reply.ok) throw new Error(reply.error);
      return reply.value;
    },
  };
}

function mapStorage() {
  const local = new Map();
  const session = new Map();
  const clone = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
  return {
    local,
    sessionMap: session,
    async get(k) { return clone(local.get(k)); },
    async set(k, v) { local.set(k, clone(v)); },
    async remove(k) { local.delete(k); },
    async clear() { local.clear(); session.clear(); },
    session: {
      async get(k) { return session.get(k); },
      async set(k, v) { session.set(k, v); },
      async remove(k) { session.delete(k); },
    },
  };
}

async function build() {
  const core = await realCore();
  const storage = mapStorage();
  const backend = makeWasmBackend({
    core,
    storage,
    platform: { name: 'node-integration', openExternal() {}, copy() {} },
    // No node is reachable from a test machine; nothing below asks for one.
    fetch: async () => { throw new Error('this test does not talk to a node'); },
    // Node has a real BroadcastChannel and a ref'd one would keep this process alive for ever.
    locks: null,
    broadcast: null,
  });
  return { backend, storage, core };
}

test('the real core satisfies the Backend contract', { skip }, async () => {
  const { backend } = await build();
  assertBackend(backend);
});

test('create → a real address, a real vault, a real viewing key', { skip }, async () => {
  const { backend, storage, core } = await build();
  const constants = await core.call('version');

  assert.equal(await backend.wallet.exists(), false);
  const created = await backend.wallet.create(PASSWORD);

  // The address comes from the core's own human-readable part, never a literal in JavaScript.
  assert.ok(constants.address_hrp, 'the core reports an address prefix');
  assert.ok(created.address.startsWith(constants.address_hrp), `address ${created.address.slice(0, 12)}… does not start with ${constants.address_hrp}`);
  // `rand1` + base58 of 32 + 1184 bytes; 1665 or 1666 characters (see extension/test/smoke.mjs).
  assert.ok([1665, 1666].includes(created.address.length), `address length ${created.address.length}`);
  assert.match(created.pk, /^[0-9a-f]{64}$/);

  const parsed = await backend.wallet.parseAddress(created.address);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.pk, created.pk);
  assert.equal((await backend.wallet.parseAddress('rand1nope')).valid, false);

  // The vault is a real AES-GCM ciphertext, and the plaintext is only in the session.
  const vault = storage.local.get('vault');
  assert.equal(vault.kdf, 'pbkdf2-sha256');
  assert.equal(vault.iter, 600000);
  const spendKey = await backend.wallet.exportSpendKey();
  assert.match(spendKey, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify([...storage.local.entries()]).includes(spendKey), false, 'the spend key is in persistent storage');
  assert.equal(storage.sessionMap.get('unlocked').spend_key, spendKey);

  const viewingKey = await backend.wallet.viewingKey();
  assert.match(viewingKey, /^[0-9a-f]{64}$/);
  assert.notEqual(viewingKey, spendKey);

  // The settings this shell starts with come from the core, so they describe the chain it was
  // built against and cannot drift from it.
  const settings = await backend.settings.get();
  assert.equal(settings.chainId, constants.default_chain_id);
});

test('lock and unlock round-trip through the real vault', { skip }, async () => {
  const { backend } = await build();
  const created = await backend.wallet.create(PASSWORD);
  const spendKey = await backend.wallet.exportSpendKey();

  await backend.wallet.lock();
  assert.equal(await backend.wallet.isUnlocked(), false);
  await assert.rejects(() => backend.wallet.exportSpendKey(), /locked/);

  await assert.rejects(() => backend.wallet.unlock('not the password'), /^Error: wrong password$/);
  assert.equal(await backend.wallet.isUnlocked(), false);

  const reopened = await backend.wallet.unlock(PASSWORD);
  assert.equal(reopened.address, created.address);
  assert.equal(await backend.wallet.isUnlocked(), true);
  assert.equal(await backend.wallet.exportSpendKey(), spendKey, 'the same key came back out');
});

test('verifyPassword answers true and false without touching the session', { skip }, async () => {
  const { backend } = await build();
  await backend.wallet.create(PASSWORD);
  assert.equal(await backend.wallet.verifyPassword(PASSWORD), true);
  assert.equal(await backend.wallet.verifyPassword(`${PASSWORD}!`), false);
  assert.equal(await backend.wallet.verifyPassword(''), false);
  assert.equal(await backend.wallet.isUnlocked(), true, 're-authentication is not unlocking');
});

test('the 24 words bring the same wallet back on another device', { skip }, async () => {
  const first = await build();
  const created = await first.backend.wallet.create(PASSWORD);
  const phrase = await first.backend.wallet.recoveryPhrase();
  assert.equal(phrase.split(' ').length, 24);
  assert.equal(JSON.stringify([...first.storage.local.entries()]).includes(phrase.split(' ').slice(0, 3).join(' ')), false, 'the words are not stored');

  // Another device: nothing shared but the paper, copied out numbered and in capitals.
  const second = await build();
  const paper = phrase.split(' ').map((w, i) => `${i + 1}. ${w.toUpperCase()}`).join('\n');
  const restored = await second.backend.wallet.import(paper, `${PASSWORD} two`);
  assert.equal(restored.address, created.address);
  assert.equal(await second.backend.wallet.exportSpendKey(), await first.backend.wallet.exportSpendKey());

  const third = await build();
  await assert.rejects(() => third.backend.wallet.import(phrase.split(' ').slice(1).join(' '), PASSWORD), /24 words; this has 23/);
  assert.equal(await third.backend.wallet.exists(), false, 'a refused phrase makes no wallet');
});

test('a signer key file becomes 24 words and the identical file again', { skip }, async () => {
  const { backend, storage } = await build();
  await backend.wallet.create(PASSWORD);
  const before = JSON.stringify([...storage.local.entries()]);
  const made = await backend.signers.recovery({ input: '07'.repeat(32), scheme: 'ml-dsa-65' });
  assert.equal(made.public_key.length > 2 * 1952 - 1, true);
  const fromFile = await backend.signers.recovery({ input: made.key_file });
  const fromWords = await backend.signers.recovery({ input: fromFile.phrase, scheme: 'ml-dsa-65' });
  assert.equal(fromWords.key_file, made.key_file);
  const wrongScheme = await backend.signers.recovery({ input: fromFile.phrase, scheme: 'ml-dsa-87' });
  assert.notEqual(wrongScheme.address, made.address, 'the scheme matters: the address shows it');
  assert.equal(JSON.stringify([...storage.local.entries()]), before, 'nothing is stored');
});

test('import brings a key back, in both forms the core accepts', { skip }, async () => {
  const { backend } = await build();
  const created = await backend.wallet.create(PASSWORD);
  const spendKey = await backend.wallet.exportSpendKey();
  await backend.wallet.wipe();

  const reimported = await backend.wallet.import(spendKey, PASSWORD);
  assert.equal(reimported.address, created.address, 'the same key gives the same address');

  await backend.wallet.wipe();
  const fromKeyFile = await backend.wallet.import(JSON.stringify({ version: 2, spend_key: spendKey }), PASSWORD);
  assert.equal(fromKeyFile.address, created.address);

  await backend.wallet.wipe();
  await assert.rejects(() => backend.wallet.import('not-a-key', `${PASSWORD}x`), /64 hex|key file/);
  assert.equal(await backend.wallet.exists(), false, 'a refused import leaves no wallet behind');
});

test('an empty wallet has one asset, no notes and cannot prove', { skip }, async () => {
  const { backend } = await build();
  await backend.wallet.create(PASSWORD);

  const assets = await backend.assets.list(); // the registry RPC fails; RAND still answers
  assert.equal(assets.length, 1);
  assert.equal(assets[0].index, 0);
  assert.equal(assets[0].symbol, 'RAND');
  assert.equal(assets[0].balance, '0');

  const cached = await backend.sync.cached();
  assert.deepEqual(cached.notes, []);
  assert.deepEqual(cached.activity, []);

  const prove = await backend.send.canProve();
  assert.equal(prove.ok, false);
  assert.match(prove.reason, /6.2 GB/);
  await assert.rejects(() => backend.send.send({ asset: 0, to: 'rand1x', amount: '1' }, () => {}), (err) => err.definite === true);
});

test('BUNDLE_INPUTS matches what the real core will actually select', { skip }, async () => {
  // `maxSendable` takes "the largest N spendable notes" from `BUNDLE_INPUTS`, which is a chain
  // rule written down in JavaScript. This is the cross-check that it is the *right* number: the
  // core is asked to select for a need that N notes can cover and for one that needs N + 1.
  const core = await realCore();
  const call = (m, p) => core.call(m, p);
  const note = (index, units) => ({
    index, note: '00'.repeat(112), cm: `${index}`.padStart(2, '0').repeat(32),
    nf: `${index + 50}`.padStart(2, '0').repeat(32), amount: String(units), asset: 0,
    time: 1, from: '00'.repeat(32), height: 1, spent: false, pending: null,
  });
  const ONE = 1_000_000_000;
  const notes = Array.from({ length: BUNDLE_INPUTS + 1 }, (_, i) => note(i, ONE));

  // Exactly BUNDLE_INPUTS notes' worth: selectable.
  const fits = await call('select_inputs', { notes, asset: 0, need: String(BUNDLE_INPUTS * ONE) });
  assert.equal(fits.chosen.length, BUNDLE_INPUTS, `the core chose ${fits.chosen.length}, not ${BUNDLE_INPUTS}`);

  // One unit more than BUNDLE_INPUTS notes hold, with a further note available: refused, which is
  // what proves the limit is BUNDLE_INPUTS and not something larger.
  await assert.rejects(
    () => call('select_inputs', { notes, asset: 0, need: String(BUNDLE_INPUTS * ONE + 1) }),
    /more than two notes|consolidate/i,
    `the core accepted a selection needing ${BUNDLE_INPUTS + 1} notes, so BUNDLE_INPUTS is wrong`,
  );

  // And the constant is not reported by the core today — if it ever is, maxSendable prefers it.
  const constants = await call('version', {});
  if (constants.bundle_inputs !== undefined) {
    assert.equal(constants.bundle_inputs, BUNDLE_INPUTS, 'the core now reports a different input count');
  }
});

// ------------------------------------------------------------------------- the chain-14 core ---

test('the artefact this wallet loads is built for chain 21 on the hidden-asset bundle', { skip }, async () => {
  const { PROVER_WARNING } = await import('../../../ui/screens/settings.js');
  // The wasm is git-ignored build output, so "is it the current one" is a real question: a stale
  // artefact would answer every offline call above perfectly while proving against a guest the
  // chain no longer runs. These are the constants that moved, and a stale build fails here.
  const core = await realCore();
  const k = await core.call('version');
  assert.equal(k.default_chain_id, 22, 'chain 22 from 60a7d03 (constraint set 11); 21 from e34117b (constraint set 9); 20 from 2026-10-01 before that');
  // Fullnode v0.6.7 (constraint set 8 and split authorisation — the build chains 18 and 19 run):
  // every bundle proof declares the guest's ceiling, which the genesis pins; the chains on which a
  // memo claim is never believed; the two guests chain 18's `rand_status` names (2026-09-30).
  assert.equal(k.chain_build, '1ba0708');
  assert.equal(k.bundle_gas_limit, 22527);
  assert.equal(k.hc_bundle, '00782b22b1efdf6bbc4d9001b27baa28c03e75732090c6ccd494ddd1365c141e', 'bundle guest v3 (constraint set 11)');
  assert.equal(k.hc_auth, '8373994c200819c899236f822f0315efea213b3506a1df0785544a6c90a46078', 'the auth guest (constraint set 11)');
  assert.equal(k.split_authorisation, true);
  assert.deepEqual(k.prover_witness_kinds, ['viewing_key', 'spend_key']);
  // The sentence the settings screen shows before a pairing is saved is the core's own.
  assert.equal(k.prover_history_warning, PROVER_WARNING);
  assert.equal(k.prover_peak_memory_bytes, 6200000000);
  // The RandProtocol provers (wallet 0.6.9): each member pinned to its own key, its link parsing
  // through this very core to that key and URL — nobody's own — and never the 0.6.8 shared key.
  assert.equal(k.trusted_prover, undefined, 'the single shared prover is still reported');
  const pool = k.trusted_prover_pool;
  assert.ok(pool && pool.members.length >= 2);
  for (const m of pool.members) {
    assert.notEqual(m.fingerprint, 'RGTF-7HKJ-XZFV-GQ1J');
    assert.match(m.url, /^https:\/\/prover\.randprotocol\.org\/m\//);
    assert.equal(m.own, false);
    const link = await core.call('parse_prover_link', { link: m.link });
    assert.equal(link.fingerprint, m.fingerprint, m.name);
    assert.equal(link.url, m.url, m.name);
    assert.equal(link.own, false);
    assert.equal(await core.call('prover_fingerprint', { kem_ek: link.kem_ek }), m.fingerprint);
  }
  assert.deepEqual(k.legacy_envelope_chain_ids, [14, 15, 16, 17]);
  assert.equal(k.rpl_transfer, true, 'a token transfer is admitted (since chain 14)');
  assert.equal(k.transfer_proofs, 1);
  assert.equal(k.bridge_burn_proofs, 1, 'a burn was two proofs on chain 13 and is one now');
  assert.equal(k.bundle_slots, 4);
  assert.equal(k.bundle_asset_slots, 2);
  assert.equal(k.bundle_inputs, BUNDLE_INPUTS, 'per GROUP, on a four-slot bundle');
});

/**
 * The refusal table `burnIsPossible` adapts, asserted against the **real** implementation rather
 * than a stub of it. This is where the one-implementation choice is paid for: the rule (including
 * the chain's own `release_unit` and the per-backing `locked` amount) lives in `wallet-core`, and
 * what JavaScript owns is only the adaptation — so this is the test that the two fit together.
 *
 * The bridge state is a real `rand_getBridgeState` shape put through the wallet's own validator
 * first, exactly as `bridge.withdraw` does it, so a validator that dropped a field the core needs
 * would fail here too.
 */
test('burn_is_possible, through the wallet’s own adapter, on the real core', { skip }, async () => {
  const core = coreApi(await realCore());
  const USDT = '000000000000000000000000dac17f958d2ee523a2206206994597c13d831ec7';
  const USDC = '000000000000000000000000a0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';
  const BSC = '00000000000000000000000055d398326f99059ff775485246999027b3197955';
  const row = (chain, token, decimals, locked) => ({
    index: 1, chain, token, decimals, locked, asset_id: 'ab'.repeat(32),
    mint_cap_per_day: '10000000000000', minted_today: '0', mint_day: 20716,
  });
  const state = checkBridgeState({
    enabled: true,
    emitters: { 2: 'aa'.repeat(20), 3: 'bb'.repeat(20) },
    mint_paused: false,
    assets: [row(2, USDT, 6, '900000000'), row(2, USDC, 6, '0'), row(3, BSC, 18, '900000000')],
  });

  // The happy path: a coin that backs this asset, on its own chain, holding enough, in whole
  // release units (six decimals on the source coin ⇒ multiples of 100).
  assert.deepEqual(await burnIsPossible(core, state, 1, 2, USDT, '400', '100'), { ok: true });

  const cases = [
    ['a chain with no bridge', [checkBridgeState({ enabled: false }), 1, 2, USDT, '400', '0'], /no bridge/i],
    ['an index nothing was registered under', [state, 7, 2, USDT, '400', '0'], /not in this chain's registry/],
    ['a coin that backs nothing', [state, 1, 2, 'ff'.repeat(32), '400', '0'], /does not back asset 1/],
    ['the right coin on the wrong chain', [state, 1, 3, USDT, '400', '0'], /does not back asset 1/],
    ['an amount that is not a whole release unit', [state, 1, 2, USDT, '401', '0'], /must be multiples of 100/],
    ['a relayer fee that is not one either', [state, 1, 2, USDT, '400', '1'], /must be multiples of 100/],
    ['more than that one coin is holding', [state, 1, 2, USDC, '400', '0'], /^Only 0 is locked in that coin on chain 2/],
  ];
  for (const [what, args, pattern] of cases) {
    const answer = await burnIsPossible(core, ...args);
    assert.equal(answer.ok, false, what);
    assert.match(answer.reason, pattern, what);
    // Shown verbatim in a banner: the words are the chain's, the sentence shape is the wallet's.
    // A reason that opens on a coin's hex id keeps it as it is — upper-casing an identifier would
    // be a change to the fact, not to the punctuation.
    assert.match(answer.reason, /^[A-Z0-9]/, what);
    assert.match(answer.reason, /[.!?]$/, what);
  }

  // `locked` is a decimal STRING on chain 14 and a JSON number on an older node; both are read.
  const older = checkBridgeState({ enabled: true, emitters: {}, assets: [{ ...row(2, USDT, 6, '900000000'), locked: 900000000 }] });
  assert.deepEqual(await burnIsPossible(core, older, 1, 2, USDT, '400', '100'), { ok: true });
});

/** The other half of the same contract: the validator accepts what the node really sends. */
test('checkTokens accepts a real chain-14 token registry, backings and all', { skip }, async () => {
  const reply = checkTokens({
    enabled: true,
    registration_fee: '1000000000',
    next_index: 2,
    tokens: [{
      index: 1,
      id: '32e5ab28c782c663e14da2650a3feb12f16a12db85599f4f62dc169d26f37b1f',
      id_text: 'rpl1xtj6k2x8strx8c2d5fjs50ltztck5ykms4ve7nmzmstf6fhn0v0spelqtx',
      name: 'Shielded USD', symbol: 'zUSD', decimals: 8, mint_nonce: 0,
      total_supply: '3600000000', registered_at: 256,
      authority: {
        kind: 'bridge',
        backings: [{
          chain: 2, decimals: 6, locked: '900000000', mint_cap_per_day: '10000000000000',
          mint_day: 20716, minted_today: '1000000000',
          token: '000000000000000000000000dac17f958d2ee523a2206206994597c13d831ec7',
        }],
      },
    }],
  });
  assert.equal(reply.tokens[0].symbol, 'zUSD');
  assert.equal(reply.tokens[0].backings[0].decimals, 6);
});

test('the real core refuses a vault this build cannot understand, without a KDF', { skip }, async () => {
  const { backend, storage } = await build();
  await backend.wallet.create(PASSWORD);
  await backend.wallet.lock();
  storage.local.set('vault', { ...storage.local.get('vault'), v: 2 });
  await assert.rejects(() => backend.wallet.unlock(PASSWORD), (err) => {
    assert.equal(err.code, 'VAULT_VERSION');
    return true;
  });
  assert.equal(storage.local.get('unlockFailures'), undefined);
});

// ---------------------------------------------- address sharing (spec 2026-09-26 §2, §3.3) -----
// The backend's `address` and `contacts` groups against the REAL core: the parameter names this
// JavaScript sends are the ones wallet-core's dispatch reads, and the formats are fullnode's own.
test('address: the real fingerprint, and a randpay: link that round-trips a memo', { skip }, async () => {
  const { backend } = await build();
  const { address } = await backend.wallet.create(PASSWORD);
  const fp = await backend.address.fingerprint(address);
  assert.match(fp, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/, 'four groups of four Crockford digits');
  assert.equal(await backend.address.fingerprint(address), fp, 'deterministic');

  assert.equal(await backend.address.formatLink({ address }), `randpay:${address}`, 'no parameters: the bare link');
  const link = await backend.address.formatLink({ address, amount: '1.5', memo: 'rent & café' });
  assert.ok(link.startsWith(`randpay:${address}?amount=1.5&memo=`));
  const parsed = await backend.address.parseLink(link);
  assert.deepEqual(parsed, { address, amount: '1.5', asset: null, memo: 'rent & café', fingerprint: fp });

  await assert.rejects(backend.address.formatLink({ address, memo: 'x'.repeat(511) }));
  await assert.rejects(backend.address.parseLink(`bitcoin:${address}`));
  await assert.rejects(backend.address.fingerprint('rand1nope'));
});

test('contacts: a real address is saved; something the core cannot parse is not', { skip }, async () => {
  const { backend, storage } = await build();
  const { address } = await backend.wallet.create(PASSWORD);
  await backend.contacts.add('me', address);
  assert.deepEqual(storage.local.get('contacts'), { entries: { me: address } });
  assert.equal(await backend.contacts.nameOf(address), 'me');
  await assert.rejects(backend.contacts.add('nobody', 'rand1nope'));
});

// ------------------------------------------- address kinds (fullnode issue #217) on the real core --
// `rand1` ML-KEM-768 (the wallet's own, always the default), `rand2` ML-KEM-1024 and `rand3`
// X25519 + ML-KEM-1024. Vectors: fullnode `address-sharing.json`, `kem_addresses` (spend key [7; 8]).
const KEM_VECTORS = new URL('../../../core/vendor/fullnode/crates/randprotocol-core/tests/vectors/address-sharing.json', import.meta.url);

test('address kinds: the real core reads, fingerprints and links every kind, and refuses a mismatched prefix', { skip: skip || (!existsSync(KEM_VECTORS) && 'the fullnode submodule is not checked out') }, async () => {
  const { backend } = await build();
  const own = await backend.wallet.create(PASSWORD);
  assert.ok(own.address.startsWith('rand1'), 'a new wallet’s address is rand1');
  const rows = JSON.parse(readFileSync(KEM_VECTORS, 'utf8')).kem_addresses;
  assert.equal(rows.length, 3);
  for (const row of rows) {
    const parsed = await backend.wallet.parseAddress(row.address);
    assert.equal(parsed.valid, true, row.prefix);
    assert.equal(parsed.prefix, row.prefix);
    assert.equal(parsed.scheme, row.scheme);
    assert.equal(await backend.address.fingerprint(row.address), row.fingerprint);
    const link = await backend.address.formatLink({ address: row.address, amount: '1', memo: 'hi' });
    assert.equal((await backend.address.parseLink(link)).address, row.address);
    await backend.contacts.add(`c-${row.prefix}x`, row.address);
  }
  // A prefix that names one scheme over another scheme's key is refused, never read as either.
  const wrong = rows[2].address.replace(/^rand3/, 'rand2');
  const refused = await backend.wallet.parseAddress(wrong);
  assert.equal(refused.valid, false);
  await assert.rejects(backend.address.formatLink({ address: wrong }));
  await assert.rejects(backend.contacts.add('wrong', wrong));
  // This wallet's own rand2 / rand3 addresses: on request only, each a valid address of its kind.
  for (const [scheme, prefix] of [['ml-kem-1024', 'rand2'], ['x25519-ml-kem-1024', 'rand3']]) {
    const k = await backend.wallet.kemAddress(scheme);
    assert.ok(k.address.startsWith(prefix), scheme);
    assert.equal(k.prefix, prefix);
    assert.equal(k.fingerprint, await backend.address.fingerprint(k.address));
    assert.equal((await backend.wallet.parseAddress(k.address)).valid, true);
  }
  assert.equal((await backend.wallet.kemAddress('ml-kem-768')).address, own.address);
  assert.equal((await backend.wallet.info()).address, own.address, 'still rand1 by default');
});

test('address kinds: the receive QR (level M, ui/lib/qr.js) holds a memo up to its budget and refuses one past it', { skip: skip || (!existsSync(KEM_VECTORS) && 'the fullnode submodule is not checked out') }, async () => {
  const { encodeBytes } = await import('../../../ui/lib/qr.js');
  const { backend } = await build();
  await backend.wallet.create(PASSWORD);
  const rows = JSON.parse(readFileSync(KEM_VECTORS, 'utf8')).kem_addresses;
  const fits = async (address, memo) => {
    const uri = await backend.address.formatLink({ address, amount: '1', memo });
    try { encodeBytes(new TextEncoder().encode(uri), 1, 'M'); return true; } catch { return false; }
  };
  // The longest address of each kind, `amount=1`: unreserved-ASCII and percent-encoded budgets.
  // rand1 and rand2 are fullnode's qr.rs figures exactly; rand3 measures 72 / 24 here against
  // qr.rs's 66 / 22 (the Rust encoder segments the link differently) — either way, past the
  // budget the receive screen shows its too-long notice instead of a QR.
  for (const [prefix, ascii, encoded] of [['rand1', 510, 214], ['rand2', 116, 38], ['rand3', 72, 24]]) {
    const { address } = rows.find((r) => r.prefix === prefix);
    assert.equal(await fits(address, ''), true, `${prefix}: the bare link fits`);
    assert.equal(await fits(address, 'x'.repeat(ascii)), true, `${prefix}: ${ascii} ASCII bytes fit`);
    assert.equal(await fits(address, ' '.repeat(encoded)), true, `${prefix}: ${encoded} encoded bytes fit`);
    if (ascii < 510) assert.equal(await fits(address, 'x'.repeat(ascii + 1)), false, `${prefix}: one more does not`);
    assert.equal(await fits(address, ' '.repeat(encoded + 1)), false, `${prefix}: one more encoded byte does not`);
  }
});

// -------------------------------------------- delegated proving (plan 2026-09-28, Task 3) -----
// `parse_prover_link` and `prover_fingerprint` against the REAL core, on a link built here from a
// known key: 1 184 bytes of 0x07 (the parser checks only the length; it need not be a valid
// ML-KEM key). The fingerprint is pinned in wallet-core's own unit test too. Base58 is encoded here
// in the TEST only — the engine never does it, which is the point of asking the core.
function base58(bytes) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let out = '';
  while (n > 0n) { out = alphabet[Number(n % 58n)] + out; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; out = `1${out}`; }
  return out;
}

test('prover: the real core parses a pairing link and fingerprints its key', { skip }, async () => {
  const core = await realCore();
  const ek = new Uint8Array(1184).fill(7);
  const token = '3c'.repeat(32);
  const link = `randprover:${base58(ek)}?url=${encodeURIComponent('http://127.0.0.1:8546')}&token=${token}&own=1`;
  const parsed = await core.call('parse_prover_link', { link });
  assert.deepEqual(parsed, {
    kem_ek: '07'.repeat(1184), url: 'http://127.0.0.1:8546', token, own: true, fingerprint: 'Z254-BQX0-VPMT-8YJR',
  });
  assert.equal(await core.call('prover_fingerprint', { kem_ek: '07'.repeat(1184) }), 'Z254-BQX0-VPMT-8YJR');
  const notOwn = await core.call('parse_prover_link', { link: link.replace('&own=1', '') });
  assert.equal(notOwn.own, false);
  await assert.rejects(core.call('parse_prover_link', { link: 'https://127.0.0.1:8546' }));
  assert.equal((await core.call('version')).prover_wire, 1);
});

test('the wasm core checks and signs fullnode\'s private-multisig vectors exactly', { skip }, async () => {
  const core = await realCore();
  const fx = (n) => readFileSync(new URL(`../../../ui/test/fixtures/msauth/${n}.json`, import.meta.url), 'utf8');
  const expected = JSON.parse(fx('expected'));
  const seeds = JSON.parse(fx('signer-seeds'));
  const [proposal, policy] = [fx('proposal-valid'), fx('policy')];
  // The real payee, as fullnode's generator wrote it into the informational summary.
  const payee = JSON.parse(proposal).summary[0].split(' ').pop();
  assert.equal(payee, expected.recipient);
  const expected_recipients = [`${payee}:10`];
  const s = await core.call('msauth_check', { proposal, policy, expected_recipients });
  assert.equal(s.recipients_checked, true);
  assert.equal(s.policy_fingerprint, 'SSJG-ERXD-74B6-SS8Z');
  assert.equal(s.outputs[2].amount, '10000000000');
  assert.deepEqual(s.lines, expected.lines_expecting_recipient);
  for (const [i, want] of [[0, expected.share_0], [2, expected.share_2]]) {
    assert.equal(await core.call('msauth_sign', { proposal, policy, seed: seeds.members[i], expected_recipients }), want);
    assert.equal(await core.call('msauth_verify_share', { proposal, policy, share: want }), true);
  }
  await assert.rejects(core.call('msauth_sign', { proposal, policy, seed: seeds.members[0] }),
    /^Error: no expected recipient given: the payee was NOT checked$/);
  await assert.rejects(core.call('msauth_sign', { proposal: fx('proposal-substituted-recipient'), policy, seed: seeds.members[0], expected_recipients: [payee] }),
    (e) => e.message === expected.substituted_refusal);
  await assert.rejects(core.call('msauth_sign', { proposal, policy, seed: seeds.non_member, expected_recipients }), /not one of the policy's signers/);
  await assert.rejects(core.call('msauth_check', { proposal: fx('proposal-unbound'), policy }), /does not hash to the proposal's binding/);
  const imported = await core.call('msauth_signer_import', { input: seeds.members[2], policy });
  assert.equal(imported.index, 2);
});

test('signer recovery offers every signature scheme the vendored node has, and restores each', { skip }, async () => {
  // A scheme the core can turn into words but the screen cannot name is a backup nobody can restore.
  const { SCHEMES } = await import('../../../ui/screens/signer-recovery.js');
  const CRYPTO = new URL('../../../core/vendor/fullnode/crates/randprotocol-core/src/crypto.rs', import.meta.url);
  const names = [...new Set([...readFileSync(CRYPTO, 'utf8').matchAll(/SigScheme::\w+ => "([a-z0-9-]+)"/g)].map((m) => m[1]))];
  assert.ok(names.includes('ml-dsa-65') && names.includes('dilithium2'), 'the names were found in crypto.rs');
  assert.deepEqual(SCHEMES.map(([id]) => id).sort(), names.sort());
  const core = coreApi(await realCore());
  for (const name of names) {
    const made = await core.signerRecovery('07'.repeat(32), name);
    assert.deepEqual(await core.signerRecovery(made.phrase, name), made, name);
    assert.deepEqual(await core.signerRecovery(made.key_file), made, name);
  }
});
