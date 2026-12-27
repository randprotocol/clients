// Everything a Backend does that has NOTHING to do with which shell it is running in.
//
// `ui/engine/backend-shared.js` is ~1100 lines — session lifecycle, storage, the verified-chain
// gate, scan/rescan, the unlock-attempt throttle — and every real Backend is that file wrapped in
// exactly two shell-specific things: whether a bundle proof can be produced at all (`canProve`)
// and how a send that CAN be proved is carried out (`executeSend`). So these cases are written
// once, here, and run against EVERY factory rather than copied per shell and left to drift:
// `backend-wasm.test.mjs` and `backend-native.test.mjs` each import this and call it. A behaviour
// that turns out to differ between the two shells does not belong in this file.
//
// The one rule it exists above all to pin down: the plaintext spend key may exist in exactly two
// places — the value the core handed back, and `storage.session`. Every stub records every
// argument it is ever given, and `assertKeyNeverLeaked` scans all of them for the key string.
import test from 'node:test';
import assert from 'node:assert/strict';
import { assertBackend } from '../backend.js';
import { NodeReplyError } from '../engine/validate.js';
// Straight from the shared factory, not from a shell's re-export: the backoff schedule these
// cases assert is the shared one, whichever factory is being driven.
import { unlockDelayMs } from '../engine/backend-shared.js';
import {
  SPEND_KEY, VIEWING_KEY, PASSWORD, PK, ADDRESS, GENESIS, URL_A, URL_B, URL_C,
  mapStorage, casStorage, drain, stubCore, stubFetch, stubPlatform, chainFetch, nodeWithout,
  nodeFarm, node, unreachable, coreOn, withKdfSpy, assertKeyNeverLeaked, capturingMapWrites, CORE_VERSION,
  tokenRegistry, zusd, backing, assetRows, USDT_ETH, USDC_ETH, USDT_BSC, NO_SPENDABLE_RAND,
  PROVER_TOKEN, proverLink,
} from './backend-fixtures.mjs';

/**
 * Registers every shell-independent case against one factory.
 *
 *   label        names the shell in every test title, so a failure says which one broke.
 *   build(opts)  `{backend, core, storage, platform, fetch}` over that factory, taking the same
 *                `{core, storage, platform, fetch, locks, broadcast}` overrides for every shell —
 *                see the two callers. `locks`/`broadcast` default to OFF, because Node's own
 *                BroadcastChannel left ref'd keeps the whole test process alive.
 *   refusedSend(backend)  a `send.send()` this shell is certain to REJECT with `definite: true`,
 *                without proving anything and without reaching the node with a transaction. The
 *                idle-lock cases need a send in flight and do not care what it is; what a send
 *                that gets further does is not shell-independent, so it is not tested here. A
 *                shell that cannot prove refuses at `canProve()`; one that can refuses the same
 *                way for a non-native asset.
 */
export function sharedBackendCases({ label, build, refusedSend }) {
const scoped = (name, fn) => test(`${label}: ${name}`, fn);

  // ------------------------------------------------------------------------------------- tests ---

  scoped('this backend satisfies the Backend contract', () => {
    const { backend } = build();
    assertBackend(backend);
  });

  scoped('create stores a vault and keeps the plaintext key only in session', async () => {
    const env = build();
    const { backend, storage } = env;
    assert.equal(await backend.wallet.exists(), false);
    const created = await backend.wallet.create(PASSWORD);
    assert.equal(created.address, ADDRESS);
    assert.equal(await backend.wallet.exists(), true);
    assert.equal(await backend.wallet.isUnlocked(), true);

    const vault = storage.local.get('vault');
    assert.equal(vault.kdf, 'pbkdf2-sha256');
    assert.equal(vault.iter, 600000);
    assert.ok(vault.ct && vault.iv && vault.salt);
    assert.equal(JSON.stringify(vault).includes(SPEND_KEY), false);

    // The plaintext lives in session, and only there.
    assert.equal((await storage.session.get('unlocked')).spend_key, SPEND_KEY);
    assertKeyNeverLeaked(env);

    // …and the public facts a screen reads are persisted.
    assert.deepEqual(await backend.wallet.info(), { address: ADDRESS, pk: PK });
  });

  scoped('create refuses a short password and refuses to overwrite an existing wallet', async () => {
    const { backend } = build();
    await assert.rejects(() => backend.wallet.create('short'), /at least 10/);
    await backend.wallet.create(PASSWORD);
    await assert.rejects(() => backend.wallet.create(PASSWORD), /already exists/);
  });

  // ---- CLI-1002 (audit v14): a double click on "Create wallet" must not make two wallets ----
  // The vault is written only after PBKDF2 at 600 000 iterations, so a second `create` used to
  // pass the existence check while the first was still deriving: both succeeded with different
  // keys, the backup screen revealed one and the vault ended on the other.
  /** A core whose every `keygen` is a different wallet, as the real one's is. */
  function distinctKeysCore(overrides = {}) {
    let n = 0;
    const infoOf = (i) => ({ spend_key: `spend-key-${i}-${'ab'.repeat(16)}`, viewing_key: `viewing-key-${i}`, pk: `pk-${i}`, address: `rand1wallet${i}`, key_file: '{"version":2}' });
    const byKey = (spend_key) => infoOf(Number(String(spend_key).split('-')[2]));
    return stubCore({
      keygen: () => { n += 1; return infoOf(n); },
      wallet_info: ({ spend_key }) => byKey(spend_key),
      import_key: ({ input }) => byKey(input),
      ...overrides,
    });
  }
  const vaultWrites = (storage) => storage.writes.filter(([key]) => key === 'vault');

  scoped('CLI-1002: two concurrent creates make ONE wallet, and the key revealed opens the vault', async () => {
    const core = distinctKeysCore();
    const { backend, storage } = build({ core });
    const results = await Promise.allSettled([backend.wallet.create(PASSWORD), backend.wallet.create(PASSWORD)]);
    const made = results.filter((r) => r.status === 'fulfilled').map((r) => r.value);
    assert.ok(made.length >= 1, 'the first create succeeds');
    assert.equal(new Set(made.map((m) => m.address)).size, 1, 'every caller that was answered was answered with the same wallet');
    assert.equal(core.calls.filter(([m]) => m === 'keygen').length, 1, 'one key was generated');
    assert.equal(vaultWrites(storage).length, 1, 'one vault was written');

    // What the backup screen reveals is the key the vault holds, the session holds and the stored
    // address names.
    const revealed = await backend.wallet.exportSpendKey();
    assert.equal((await backend.wallet.info()).address, made[0].address);
    await backend.wallet.lock();
    const reopened = await backend.wallet.unlock(PASSWORD);
    assert.equal(reopened.address, made[0].address, 'the vault opens to the wallet that was shown');
    assert.equal(await backend.wallet.exportSpendKey(), revealed, 'the revealed key is the vault\'s key');
  });

  scoped('CLI-1002: a second create that differs from the one in flight is refused, and changes nothing', async () => {
    const core = distinctKeysCore();
    const { backend, storage } = build({ core });
    const first = backend.wallet.create(PASSWORD);
    await assert.rejects(() => backend.wallet.create(`${PASSWORD}-another`), /already exists/);
    await assert.rejects(() => backend.wallet.import('spend-key-9-zz', PASSWORD), /already exists/);
    const made = await first;
    assert.equal(vaultWrites(storage).length, 1);
    assert.equal(core.calls.filter(([m]) => m === 'keygen' || m === 'import_key').length, 1);
    await backend.wallet.lock();
    assert.equal((await backend.wallet.unlock(PASSWORD)).address, made.address);
    // …and once it has landed, the guard is released: a later create is refused for the ordinary reason.
    await assert.rejects(() => backend.wallet.create(PASSWORD), /already exists/);
  });

  scoped('CLI-1002: two concurrent imports of one key make one wallet', async () => {
    const core = distinctKeysCore();
    const { backend, storage } = build({ core });
    const key = 'spend-key-4-imported';
    const results = await Promise.allSettled([backend.wallet.import(key, PASSWORD), backend.wallet.import(key, PASSWORD)]);
    assert.ok(results.some((r) => r.status === 'fulfilled'));
    assert.equal(vaultWrites(storage).length, 1, 'one vault was written');
    assert.equal(core.calls.filter(([m]) => m === 'import_key').length, 1);
    assert.equal((await backend.wallet.info()).address, 'rand1wallet4');
  });

  scoped('CLI-1002: a vault that appears while the key is being derived is never overwritten', async () => {
    // Another context (a second tab, the extension's other window) finished its own create between
    // this one's existence check and its write. The check is repeated at the write.
    const theirs = { v: 1, kdf: 'pbkdf2-sha256', iter: 600000, salt: 'theirs', iv: 'theirs', ct: 'theirs' };
    let storage;
    const core = distinctKeysCore({
      keygen: () => {
        storage.local.set('vault', theirs); // after create()'s first check, before its write
        return { spend_key: `spend-key-1-${'ab'.repeat(16)}`, viewing_key: 'viewing-key-1', pk: 'pk-1', address: 'rand1wallet1', key_file: '{}' };
      },
    });
    const env = build({ core });
    storage = env.storage;
    await assert.rejects(() => env.backend.wallet.create(PASSWORD), /already exists/);
    assert.deepEqual(storage.local.get('vault'), theirs, 'the other wallet\'s vault is untouched');
    assert.equal(vaultWrites(storage).length, 0);
    assert.equal(await env.backend.wallet.isUnlocked(), false, 'and no session was started for a wallet that was not stored');
  });

  scoped('unlock rejects a wrong password with a constant message, and the delay grows', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { backend, storage } = build();
    await backend.wallet.create(PASSWORD);
    await backend.wallet.lock();

    // The first two failures are not delayed at all.
    await assert.rejects(() => backend.wallet.unlock('nope-nope-nope'), /^Error: wrong password$/);
    await assert.rejects(() => backend.wallet.unlock('nope-nope-nope'), /^Error: wrong password$/);
    assert.equal(storage.local.get('unlockFailures').count, 2);

    // The third waits: the promise must not settle until the clock moves.
    let settled = false;
    const third = backend.wallet.unlock('nope-nope-nope').then(
      () => { settled = true; },
      () => { settled = true; },
    );
    await drain();
    assert.equal(settled, false, 'the third attempt did not wait at all');
    t.mock.timers.tick(unlockDelayMs(2) - 1);
    await drain();
    assert.equal(settled, false, 'the third attempt stopped waiting early');
    t.mock.timers.tick(1);
    await third;
    assert.equal(settled, true);
    assert.equal(storage.local.get('unlockFailures').count, 3);

    // A success resets the counter — after serving the delay its own predecessors earned.
    const ok = backend.wallet.unlock(PASSWORD);
    await drain();
    t.mock.timers.tick(unlockDelayMs(3));
    await ok;
    assert.equal(await backend.wallet.isUnlocked(), true);
    assert.equal(storage.local.get('unlockFailures'), undefined);
  });

  scoped('verifyPassword runs the full KDF over the real vault, and changes nothing', async () => {
    const { backend, storage } = build();
    await backend.wallet.create(PASSWORD);

    const real = globalThis.crypto;
    const derives = [];
    const decrypts = [];
    const spy = {
      getRandomValues: (a) => real.getRandomValues(a),
      randomUUID: () => real.randomUUID(),
      subtle: {
        importKey: (...a) => real.subtle.importKey(...a),
        deriveKey: (algo, ...rest) => { derives.push(algo); return real.subtle.deriveKey(algo, ...rest); },
        encrypt: (...a) => real.subtle.encrypt(...a),
        decrypt: (...a) => { decrypts.push(a[0]); return real.subtle.decrypt(...a); },
      },
    };
    Object.defineProperty(globalThis, 'crypto', { value: spy, configurable: true });
    try {
      assert.equal(await backend.wallet.verifyPassword(PASSWORD), true);
      assert.equal(derives.length, 1, 'verifyPassword must derive a key, not read a stored hash');
      assert.equal(derives[0].name, 'PBKDF2');
      assert.equal(derives[0].iterations, 600000);
      assert.equal(decrypts.length, 1, 'verifyPassword must actually decrypt the vault');

      assert.equal(await backend.wallet.verifyPassword('not-the-password'), false);
      assert.equal(derives.length, 2, 'a wrong password must cost the same KDF as a right one');
      assert.equal(derives[1].iterations, 600000);
    } finally {
      Object.defineProperty(globalThis, 'crypto', { value: real, configurable: true });
    }

    // It is re-authentication, not unlocking: nothing about the session changed.
    assert.equal(await backend.wallet.isUnlocked(), true);
    assert.equal((await storage.session.get('unlocked')).spend_key, SPEND_KEY);
  });

  scoped('lock clears the session; the vault and the public facts survive', async () => {
    const { backend, storage } = build();
    await backend.wallet.create(PASSWORD);
    await backend.wallet.lock();
    assert.equal(await backend.wallet.isUnlocked(), false);
    assert.equal(await storage.session.get('unlocked'), undefined);
    assert.equal(await backend.wallet.exists(), true);
    await assert.rejects(() => backend.wallet.exportSpendKey(), /locked/);
    await assert.rejects(() => backend.wallet.recoveryPhrase(), /locked/);
    await assert.rejects(() => backend.wallet.viewingKey(), /locked/);
  });

  scoped('auto-lock fires after the configured idle time and notifies the shell', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { backend, storage } = build();
    await backend.settings.set({ autoLockMin: 1 });
    await backend.wallet.create(PASSWORD);
    assert.equal(await backend.wallet.isUnlocked(), true);

    const locked = [];
    const off = backend.wallet.onLocked(() => locked.push('locked'));

    t.mock.timers.tick(59_000);
    await drain();
    assert.equal(locked.length, 0, 'it locked before the idle time was up');
    t.mock.timers.tick(2_000);
    await drain();
    assert.deepEqual(locked, ['locked']);
    assert.equal(await backend.wallet.isUnlocked(), false);
    assert.equal(storage.sessionMap.get('unlocked'), undefined);
    off();
  });

  scoped('autoLockMin 0 never auto-locks', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { backend } = build();
    await backend.settings.set({ autoLockMin: 0 });
    await backend.wallet.create(PASSWORD);
    t.mock.timers.tick(6 * 60 * 60 * 1000);
    await drain();
    assert.equal(await backend.wallet.isUnlocked(), true);
  });

  scoped('wipe empties storage', async () => {
    const { backend, storage } = build();
    await backend.wallet.create(PASSWORD);
    assert.ok(storage.local.size > 0);
    await backend.wallet.wipe();
    assert.equal(storage.local.size, 0);
    assert.equal(storage.sessionMap.size, 0);
    assert.equal(await backend.wallet.exists(), false);
  });

  scoped('import takes a key or a key file through the core', async () => {
    const { backend, core } = build();
    await backend.wallet.import(SPEND_KEY, PASSWORD);
    assert.ok(core.calls.some(([m, p]) => m === 'import_key' && p.input === SPEND_KEY));
    assert.equal(await backend.wallet.isUnlocked(), true);
  });

  scoped('scan pages commitments, calls scan_page, persists, reports progress', async () => {
    const rows = [
      { index: 0, cm: '0a'.repeat(32), height: 5, envelope: { kem_ct: '', to_receiver: '', to_sender: '', body: '' } },
      { index: 1, cm: '0b'.repeat(32), height: 7, envelope: { kem_ct: '', to_receiver: '', to_sender: '', body: '' } },
    ];
    let served = false;
    const note = {
      index: 1, note: '00'.repeat(112), cm: '0b'.repeat(32), nf: '0c'.repeat(32),
      amount: '2500000000', asset: 0, time: 7, from: '00'.repeat(32), height: 7, spent: false, pending: null,
    };
    const core = stubCore({
      scan_page: ({ rows: page }) => ({
        received: page.some((r) => r.index === 1) ? [note] : [],
        sent: [], next_index: page[page.length - 1].index + 1, rows: page.length,
      }),
    });
    const fetch = stubFetch({
      rand_getCommitments: ([from]) => { if (from === 0 && !served) { served = true; return rows; } return []; },
      rand_getBlockByHeight: ([h]) => ({ height: h, timestamp_ms: 1788000000000 }),
    });
    const env = build({ core, fetch });
    const { backend, storage } = env;
    await backend.wallet.create(PASSWORD);

    const progress = [];
    const result = await backend.sync.scan((p) => progress.push(p));
    assert.ok(progress.length >= 1, 'scan reported no progress');
    assert.ok(progress.every((p) => typeof p.scanned === 'number' && typeof p.head === 'number'));
    assert.ok(core.calls.some(([m]) => m === 'scan_page'));

    assert.equal(result.notes.length, 1);
    assert.deepEqual(result.notes[0], {
      index: 1, asset: 0, amount: '2500000000', blockHeight: 7, spent: false, commitment: '0b'.repeat(32),
      time: 1788000000,
    });
    assert.equal(result.activity.length, 1);
    assert.equal(result.activity[0].kind, 'in');
    assert.equal(result.activity[0].amount, '2500000000');
    assert.equal(result.head, 100);

    // Persisted, and readable again without the node.
    assert.ok(storage.local.get('notes').notes.length === 1);
    const cached = await backend.sync.cached();
    assert.equal(cached.notes.length, 1);
    assert.equal(cached.head, 100);

    assertKeyNeverLeaked(env);
  });

  scoped('scan honours an AbortSignal and rejects with an AbortError', async () => {
    const controller = new AbortController();
    const page = (n) => Array.from({ length: 2 }, (_, i) => ({
      index: n + i, cm: '0a'.repeat(32), height: 1, envelope: { kem_ct: '', to_receiver: '', to_sender: '', body: '' },
    }));
    let from = 0;
    const fetch = stubFetch({
      rand_getCommitments: ([f]) => { from = f; controller.abort(); return page(f); },
    });
    const { backend } = build({ fetch });
    await backend.wallet.create(PASSWORD);
    await assert.rejects(
      () => backend.sync.scan(() => {}, { signal: controller.signal }),
      (err) => err.name === 'AbortError',
    );
    assert.equal(from, 0);
  });

  scoped('scan rejects when the wallet is locked', async () => {
    const { backend } = build();
    await backend.wallet.create(PASSWORD);
    await backend.wallet.lock();
    await assert.rejects(() => backend.sync.scan(() => {}), /locked/);
  });

  scoped('assets.list puts RAND first and names a token from the chain’s own registry', async () => {
    const fetch = stubFetch({ rand_getTokens: () => tokenRegistry() });
    const { backend, storage } = build({ fetch });
    await backend.wallet.create(PASSWORD);
    const list = await backend.assets.list();
    assert.equal(list[0].index, 0);
    assert.equal(list[0].symbol, 'RAND');
    assert.equal(list[0].name, 'Rand');
    assert.equal(list[0].decimals, 9);
    assert.equal(list[0].id, 'rand');
    assert.equal(list[0].balance, '0');
    // Chain 14: a token has a REAL name, symbol, id and decimal count. `RPL#<index>` at nine
    // decimals was a stand-in for a registry that carried none of them, and is now a lie.
    assert.equal(list[1].index, 1);
    assert.equal(list[1].symbol, 'zUSD');
    assert.equal(list[1].name, 'Shielded USD');
    assert.equal(list[1].decimals, 8, 'a bridged token is eight decimals on Rand, never RAND’s nine');
    assert.equal(list[1].id, zusd().id);
    assert.equal(list[1].idText, zusd().id_text);
    assert.equal(list[1].unlisted, undefined, 'a token the node listed is not a fallback');
    // Cached for an offline start, exactly as the registry was.
    assert.ok(storage.local.get('tokens'));
  });

  scoped('assets.list carries EVERY backing, not the last one to be read', async () => {
    // zUSD is one token backed by several coins. `byIndex.set(index, row)` over `rand_getAssets`
    // kept only the last, so the withdraw flow offered one destination out of seven — and burning
    // to the wrong coin is `NotABacking`, learned after a proof.
    const fetch = stubFetch({ rand_getTokens: () => tokenRegistry() });
    const { backend } = build({ fetch });
    await backend.wallet.create(PASSWORD);
    const list = await backend.assets.list();
    assert.deepEqual(list[1].backings, [
      { chain: 2, token: USDT_ETH, locked: '900000000', decimals: 6 },
      { chain: 2, token: USDC_ETH, locked: '0', decimals: 6 },
      { chain: 3, token: USDT_BSC, locked: '900000000', decimals: 18 },
    ]);
    // RAND is this chain's own token and is backed by nothing.
    assert.equal('backings' in list[0], false);
    // And nothing pretends there is one origin chain any more.
    assert.equal('chain' in list[1], false, 'a single `chain` cannot name seven backings');
  });

  scoped('assets.list keeps a fallback name for a held index the node does not list, and says so', async () => {
    const { backend, storage } = build();
    await backend.wallet.create(PASSWORD);
    const notes = storage.local.get('notes');
    notes.notes = [{ index: 0, amount: '7', asset: 3, spent: false, pending: null, height: 1, cm: 'x', time: 1 }];
    storage.local.set('notes', notes);
    const list = await backend.assets.list();
    assert.equal(list[1].index, 3);
    assert.equal(list[1].symbol, 'RPL#3');
    assert.equal(list[1].balance, '7');
    assert.equal(list[1].unlisted, true, 'a screen must be able to say this name is the wallet’s own guess');
    assert.equal('backings' in list[1], false, 'a guessed backing would send a burn nowhere');
  });

  /**
   * The paging cursor is the last row's index + 1, and **not** `next_index`.
   *
   * `rand_getTokens`' `next_index` is the index the next *registration* will hand out — the end of
   * the registry — and the node sends it on every page (`tokens::next_index()`'s doc comment says
   * so, and docs/rpc.md states the rule as "a page shorter than `limit` is the last"). Reading it
   * as a cursor makes the second request jump past everything still unread, so a registry larger
   * than one page loses its tail in silence. A dropped token then falls into the `unlisted`
   * branch, where its balance is printed at nine decimals instead of its own eight — off by ten —
   * and it has no backings, so Withdraw dead-ends on it.
   *
   * 1 500 rows and 1 000 to a page, which is where the old cursor and the right one differ. The
   * previous fixture had exactly one full page, where `max(last + 1, next_index)` and `last + 1`
   * happen to agree.
   */
  scoped('assets.list pages the whole registry, past the first page, to the end', async () => {
    const asked = [];
    const many = Array.from({ length: 1500 }, (_, i) => ({ ...zusd(), index: i + 1, symbol: `T${i + 1}` }));
    const fetch = stubFetch({
      rand_getTokens: (params) => {
        asked.push(params);
        const from = Number((params && params[0]) || 0);
        const page = many.filter((t) => t.index >= from).slice(0, 1000);
        // The registry's END, on every page — exactly as the node sends it.
        return { enabled: true, registration_fee: '0', next_index: 1501, tokens: page };
      },
    });
    const { backend } = build({ fetch });
    await backend.wallet.create(PASSWORD);
    const list = await backend.assets.list();
    assert.equal(list.length, 1501, 'RAND plus every listed token');
    assert.equal(list[list.length - 1].symbol, 'T1500', 'the tail of the registry was dropped');
    assert.deepEqual(asked, [[0, 1000], [1001, 1000]], 'the cursor is the last row read, not the registry’s end');
  });

  scoped('assets.list stops on a short page, and on one that does not advance', async () => {
    const asked = [];
    const page = Array.from({ length: 1000 }, (_, i) => ({ ...zusd(), index: i + 1, symbol: `T${i + 1}` }));
    // A node that answers the same full page whatever it is asked. Without a progress requirement
    // this is a loop whose length a remote server chooses.
    const fetch = stubFetch({
      rand_getTokens: (params) => {
        asked.push(params);
        return { enabled: true, registration_fee: '0', next_index: 1001, tokens: page };
      },
    });
    const { backend } = build({ fetch });
    await backend.wallet.create(PASSWORD);
    const list = await backend.assets.list();
    assert.ok(asked.length <= 16, `the walk made ${asked.length} requests`);
    assert.equal(list.length, 1001, 'a repeated page was counted twice');
  });

  scoped('a bad page mid-walk shows its validated prefix but never shrinks the cache', async () => {
    // Only a walk that ends by the node's own end rule (a short page) is written to the cache.
    // One corrupted reply ends a re-walk early, and the validated prefix is what the session
    // sees — but persisting it would shrink a good registry the wallet already had down to what
    // that one bad page let through. (The failure direction is safe either way: a token missing
    // from the registry renders `unlisted`, which can be neither sent nor withdrawn.)
    const storage = mapStorage();
    const full = Array.from({ length: 1500 }, (_, i) => ({ ...zusd(), index: i + 1, symbol: `T${i + 1}` }));
    const pageOf = (from) => full.filter((t) => t.index >= from).slice(0, 1000);
    const honest = build({
      storage,
      fetch: stubFetch({
        rand_getTokens: (params) => {
          const from = Number((params && params[0]) || 0);
          return { enabled: true, registration_fee: '0', next_index: 1501, tokens: pageOf(from) };
        },
      }),
    });
    await honest.backend.wallet.create(PASSWORD);
    assert.equal((await honest.backend.assets.list()).length, 1501);
    assert.equal(storage.local.get('tokens').length, 1500, 'a completed walk was cached');

    // Page 1 fine, page 2 garbage: the walk ends with a validated prefix of 1 000.
    const corrupt = build({
      storage,
      fetch: stubFetch({
        rand_getTokens: (params) => {
          const from = Number((params && params[0]) || 0);
          if (from === 0) return { enabled: true, registration_fee: '0', next_index: 1501, tokens: pageOf(0) };
          return { enabled: true, tokens: [{ index: 'one' }] };
        },
      }),
    });
    const list = await corrupt.backend.assets.list();
    assert.equal(list.length, 1001, 'the validated prefix is what this session sees');
    assert.equal(storage.local.get('tokens').length, 1500, 'but the cache was never shrunk to it');
  });

  scoped('bridge.state and bridge.canWithdraw both refuse a chain with no bridge', async () => {
    const { backend } = build();
    await backend.wallet.create(PASSWORD);
    // The default stub node answers `{enabled: false}` — a chain with no bridge at all.
    assert.deepEqual(await backend.bridge.state(), { enabled: false, chains: [], mintPaused: false });
    const can = await backend.bridge.canWithdraw();
    assert.equal(can.ok, false);
    // The proof route is asked first, so a shell that cannot prove says that instead.
    assert.ok(['BRIDGE_DISABLED', 'PROVER_UNAVAILABLE'].includes(can.code), `a coded refusal, got ${can.code}`);
    assert.ok(can.reason, 'and says why, in words meant for the user');
  });

  scoped('bridge.state derives its chains from the node’s emitters map', async () => {
    const fetch = stubFetch({
      rand_getBridgeState: () => ({
        enabled: true,
        emitter: 'ab'.repeat(32),
        emitters: { 2: 'aa'.repeat(20), 4: 'bb'.repeat(20) },
        guardian_set_index: 0,
        guardians: [],
        burn_sequence: 3,
        // Chain 14 dropped `next_index` (a bridged token is listed under an index the
        // registration already fixed) and added `mint_paused`.
        mint_paused: false,
        assets: assetRows(),
      }),
    });
    const { backend } = build({ fetch });
    await backend.wallet.create(PASSWORD);
    assert.deepEqual(await backend.bridge.state(), { enabled: true, chains: [2, 4], mintPaused: false });
  });

  scoped('bridge.state reports a paused mint, which is not the same as no bridge', async () => {
    // B1: while minting is paused, deposits do not arrive — but burns stay open, so a wallet can
    // still withdraw and should be able to say why nothing is coming in.
    const fetch = stubFetch({
      rand_getBridgeState: () => ({
        enabled: true, emitters: { 2: 'aa'.repeat(20) }, mint_paused: true, assets: assetRows(),
      }),
    });
    const { backend } = build({ fetch });
    await backend.wallet.create(PASSWORD);
    const state = await backend.bridge.state();
    assert.equal(state.enabled, true);
    assert.equal(state.mintPaused, true);
  });

  scoped('assets.list still answers when the token registry RPC fails', async () => {
    const fetch = stubFetch({ rand_getTokens: () => { throw new Error('no tokens here'); } });
    const { backend } = build({ fetch });
    await backend.wallet.create(PASSWORD);
    const list = await backend.assets.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].symbol, 'RAND');
  });

  scoped('assets.list starts offline from the cached registry', async () => {
    // The registry is cached so a reload opens on the symbols it had rather than on `RPL#1`.
    const storage = mapStorage();
    const online = build({ storage, fetch: stubFetch({ rand_getTokens: () => tokenRegistry() }) });
    await online.backend.wallet.create(PASSWORD);
    await online.backend.assets.list();

    const offline = build({ storage, fetch: stubFetch({ rand_getTokens: () => { throw new Error('offline'); } }) });
    const list = await offline.backend.assets.list();
    assert.equal(list[1].symbol, 'zUSD', 'an offline start lost the token registry');
    assert.equal(list[1].decimals, 8);
  });

  /**
   * **The registry read goes through the chain gate, like every other node read that shapes a
   * transaction.** It did not, and on chain 13 that was harmless: a token's `decimals` was a local
   * constant. On chain 14 the node supplies it, and it is what `parseUnits(text, asset.decimals)`
   * scales every amount the user types by — in Send and in Withdraw alike. A node that inflated it
   * by one would make a user send ten times what they meant, and `burn_is_possible` would not
   * notice: it checks the release unit against the **backing's source** decimals off the verified
   * bridge state, and never the token's Rand-side decimals.
   */
  scoped('a token registry from a node the gate refuses is neither believed nor cached', async () => {
    const storage = mapStorage();
    const honest = build({ storage, fetch: stubFetch({ rand_getTokens: () => tokenRegistry() }) });
    await honest.backend.wallet.create(PASSWORD);
    await honest.backend.sync.scan(() => {}); // adopts this chain's id and genesis
    assert.equal((await honest.backend.assets.list())[1].decimals, 8);

    // A different chain, whose registry would put zUSD at two decimals.
    const wrong = build({
      storage,
      fetch: chainFetch({ genesis: 'cc'.repeat(32), chainId: 99 }, {
        rand_getTokens: () => tokenRegistry([{ ...zusd(), decimals: 2 }]),
      }),
    });
    const list = await wrong.backend.assets.list();
    assert.equal(list[0].symbol, 'RAND', 'RAND is this wallet’s own token and needs no node at all');
    assert.equal(list[1].decimals, 8, 'an unverified node’s decimals scaled what the user types');
    assert.equal(storage.local.get('tokens')[0].decimals, 8, '…and were written to the cache');
    assert.equal(
      wrong.fetch.requests.some((r) => r.body.method === 'rand_getTokens'), false,
      'the registry was read from a node the gate refused',
    );
  });

  scoped('assets.list answers from the cache when no node can be reached at all', async () => {
    const storage = mapStorage();
    const online = build({ storage, fetch: stubFetch({ rand_getTokens: () => tokenRegistry() }) });
    await online.backend.wallet.create(PASSWORD);
    await online.backend.assets.list();

    const offline = build({ storage, fetch: async () => { throw new TypeError('fetch failed'); } });
    const list = await offline.backend.assets.list();
    assert.equal(list[0].symbol, 'RAND');
    assert.equal(list[1].symbol, 'zUSD', 'an unreachable node lost the names the wallet already had');
  });

  scoped('the registry is asked for only AFTER the node has named its chain', async () => {
    const fetch = stubFetch({ rand_getTokens: () => tokenRegistry() });
    const { backend } = build({ fetch });
    await backend.wallet.create(PASSWORD);
    await backend.assets.list();
    const order = fetch.requests.map((r) => r.body.method);
    const tokensAt = order.indexOf('rand_getTokens');
    assert.ok(tokensAt >= 0, 'the registry was never read');
    for (const identity of ['rand_chainId', 'rand_getGenesisHash']) {
      const at = order.indexOf(identity);
      assert.ok(at >= 0 && at < tokensAt, `${identity} was not asked before the registry`);
    }
    // …and those three are ALL it puts on the wire. In particular it does not read
    // `rand_getAssets`, whose rows carry no symbol and no decimals: the bridge's own registry is
    // read once per burn, off the verified client, inside `screenBurn`.
    assert.deepEqual(
      new Set(order), new Set(['rand_chainId', 'rand_getGenesisHash', 'rand_getTokens']),
      'assets.list() made a node read nobody has accounted for',
    );
  });

  scoped('the gate does not put an identity round trip on every assets.list()', async () => {
    // Every screen calls `assets.list()`. The verdict is cached per URL for the session, so the
    // gate costs two RPC calls once and nothing after that; a gate that re-verified per call would
    // be a real cost on a screen that lists assets on every render.
    const fetch = stubFetch({ rand_getTokens: () => tokenRegistry() });
    const { backend } = build({ fetch });
    await backend.wallet.create(PASSWORD);
    const count = (m) => fetch.requests.filter((r) => r.body.method === m).length;
    await backend.assets.list();
    const identities = count('rand_getGenesisHash');
    assert.equal(identities, 1, 'the first call verified the node');
    await backend.assets.list();
    await backend.assets.list();
    assert.equal(count('rand_getGenesisHash'), identities, 'the node was re-verified on every call');
    assert.equal(count('rand_getTokens'), 3, 'the registry itself is still read fresh each time');
  });

  scoped('assets.list includes an asset the note store holds even without a registry', async () => {
    const { backend, storage } = build();
    await backend.wallet.create(PASSWORD);
    const notes = storage.local.get('notes');
    notes.notes = [{ index: 0, amount: '7', asset: 3, spent: false, pending: null, height: 1, cm: 'x', time: 1 }];
    storage.local.set('notes', notes);
    const list = await backend.assets.list();
    assert.deepEqual(list.map((a) => a.index), [0, 3]);
    assert.equal(list[1].symbol, 'RPL#3');
    assert.equal(list[1].balance, '7');
  });

  scoped('estimate asks the node for the fee and the core for the inputs', async () => {
    const { backend, storage, core, fetch } = build();
    await backend.wallet.create(PASSWORD);
    const notes = storage.local.get('notes');
    notes.notes = [{ index: 0, amount: '5000000000', asset: 0, spent: false, pending: null, height: 1, cm: 'x', nf: 'y', time: 1 }];
    storage.local.set('notes', notes);

    const est = await backend.send.estimate({ asset: 0, to: ADDRESS, amount: '1000000000' });
    assert.equal(est.fee, '1000000');
    assert.equal(est.inputs, 1);
    assert.equal(est.change, '3999000000');
    assert.equal(est.proofs, 1);
    // Chain 14: a RAND transfer pays its fee out of `inputs`, so there is no second group.
    assert.equal(est.feeInputs, 0);
    assert.equal(est.feeChange, '0');
    assert.ok(fetch.requests.some((r) => r.body.method === 'rand_estimateFee'));
    assert.ok(core.calls.some(([m]) => m === 'plan_transfer'), 'the estimate is the core’s own plan');
  });

  scoped('estimate plans a TOKEN transfer, with the RAND fee in its own group', async () => {
    const { backend, storage, core } = build();
    await backend.wallet.create(PASSWORD);
    const notes = storage.local.get('notes');
    notes.notes = [
      { index: 0, amount: '5000000000', asset: 0, spent: false, pending: null, height: 1, cm: 'x', nf: 'y', time: 1 },
      { index: 1, amount: '500', asset: 1, spent: false, pending: null, height: 1, cm: 'z', nf: 'w', time: 1 },
    ];
    storage.local.set('notes', notes);

    const est = await backend.send.estimate({ asset: 1, to: ADDRESS, amount: '100' });
    assert.equal(est.inputs, 1, 'the token group');
    assert.equal(est.feeInputs, 1, 'and the RAND group that pays the fee');
    assert.equal(est.change, '400', 'change is in units of the token');
    assert.equal(est.feeChange, '4999000000', 'and the RAND change is its own figure');
    assert.equal(est.fee, '1000000');
    assert.equal(est.proofs, 1, 'one bundle, one proof — for a token exactly as for RAND');
    const [, planned] = core.calls.find(([m]) => m === 'plan_transfer');
    assert.equal(planned.asset, 1, 'the asset never reached the core');
  });

  scoped('a token transfer with no spendable RAND is refused in the core’s own words', async () => {
    const { backend, storage } = build();
    await backend.wallet.create(PASSWORD);
    const notes = storage.local.get('notes');
    notes.notes = [{ index: 1, amount: '500', asset: 1, spent: false, pending: null, height: 1, cm: 'z', nf: 'w', time: 1 }];
    storage.local.set('notes', notes);
    await assert.rejects(() => backend.send.estimate({ asset: 1, to: ADDRESS, amount: '100' }), (err) => {
      assert.equal(err.message, NO_SPENDABLE_RAND);
      return true;
    });
  });

  scoped('estimate surfaces the core-s own consolidate message', async () => {
    const core = stubCore({ plan_transfer: () => { throw new Error('need more than two notes; the largest two hold 3 RAND — consolidate first by sending to your own address'); } });
    const { backend } = build({ core });
    await backend.wallet.create(PASSWORD);
    await assert.rejects(
      () => backend.send.estimate({ asset: 0, to: ADDRESS, amount: '9000000000' }),
      /consolidate first/,
    );
  });

  scoped('maxSendable is the balance less the fee, floored at zero', async () => {
    const { backend, storage } = build();
    await backend.wallet.create(PASSWORD);
    const notes = storage.local.get('notes');
    notes.notes = [
      { index: 0, amount: '3000000000', asset: 0, spent: false, pending: null, height: 1, cm: 'x', nf: 'y', time: 1 },
      { index: 1, amount: '2000000000', asset: 0, spent: false, pending: null, height: 1, cm: 'z', nf: 'w', time: 1 },
      { index: 2, amount: '9000000000', asset: 0, spent: true, pending: null, height: 1, cm: 'q', nf: 'e', time: 1 },
    ];
    storage.local.set('notes', notes);
    const max = await backend.send.maxSendable({ asset: 0 });
    assert.equal(max.fee, '1000000');
    assert.equal(max.amount, '4999000000'); // the two largest spendable notes, less the fee
  });

  scoped('maxSendable answers 0 for an empty wallet rather than throwing', async () => {
    const { backend } = build();
    await backend.wallet.create(PASSWORD);
    assert.deepEqual(await backend.send.maxSendable({ asset: 0 }), { amount: '0', fee: '1000000' });
  });

  scoped('maxSendable for a TOKEN does not subtract the RAND fee, and says when it cannot be paid', async () => {
    const { backend, storage, core } = build();
    await backend.wallet.create(PASSWORD);
    const token = { index: 1, amount: '500', asset: 1, spent: false, pending: null, height: 1, cm: 'z', nf: 'w', time: 1 };
    const notes = storage.local.get('notes');
    notes.notes = [token, { index: 0, amount: '5000000000', asset: 0, spent: false, pending: null, height: 1, cm: 'x', nf: 'y', time: 1 }];
    storage.local.set('notes', notes);
    const max = await backend.send.maxSendable({ asset: 1 });
    assert.equal(max.amount, '500', 'the fee is RAND, from the other group — it never comes off the token');
    assert.equal(max.fee, '1000000');
    assert.equal(max.reason, undefined);
    const [, asked] = core.calls.find(([m]) => m === 'max_sendable');
    assert.equal(asked.asset, 1);

    // The same wallet without any RAND: zero, and the core's sentence saying why.
    notes.notes = [token];
    storage.local.set('notes', notes);
    const blocked = await backend.send.maxSendable({ asset: 1 });
    assert.equal(blocked.amount, '0');
    assert.equal(blocked.reason, NO_SPENDABLE_RAND, 'a "you can send 0" with no reason is a dead end');
  });

  scoped('rpc.call only allows rand_ and bridge_ methods', async () => {
    const { backend, fetch } = build();
    assert.deepEqual(await backend.rpc.call('rand_status'), { height: 100, peer_count: 3, syncing: false });
    assert.equal(await backend.rpc.call('rand_chainId'), 13);
    await assert.rejects(() => backend.rpc.call('eth_getBalance', []), /not allowed/);
    await assert.rejects(() => backend.rpc.call('__proto__'), /not allowed/);
    assert.equal(fetch.requests.some((r) => r.body.method === 'eth_getBalance'), false);
  });

  scoped('rpc.probe answers what one URL claims, and never rounds the chain’s own numbers', async () => {
    const huge = '9007199254740993123'; // past 2^53: a Number() round trip would invent digits
    const fetch = stubFetch({
      rand_status: () => ({ height: huge, peer_count: 1, syncing: false }),
    });
    const { backend } = build({ fetch });
    await backend.wallet.create(PASSWORD);
    const answer = await backend.rpc.probe('https://node.example');
    assert.equal(answer.url, 'https://node.example');
    assert.equal(answer.height, huge, 'the height came back as the string the node sent, digit for digit');
    assert.equal(String(answer.chainId), '13');

    // A numeric height within the safe range is stringified, and a garbage one is "unknown" —
    // never "0" and never NaN on a banner.
    const numeric = build({ fetch: stubFetch() });
    await numeric.backend.wallet.create(PASSWORD);
    assert.equal((await numeric.backend.rpc.probe('https://node.example')).height, '100');

    await assert.rejects(() => backend.rpc.probe('ftp://node.example'), /http/);
  });

  scoped('settings default to the core-s own constants and round-trip', async () => {
    const { backend } = build();
    const s = await backend.settings.get();
    assert.equal(s.chainId, 13); // from the core's `version`, never hard-coded here
    assert.equal(s.theme, 'system');
    assert.equal(s.autoLockMin, 15);
    // Task 5.0: the node is a LIST with a default set, and `rpcUrl` is the user's override —
    // empty until they save one, so "the user chose this" is never confused with "this is ours".
    // The set is the one live public endpoint today; it grows when more than one exists.
    assert.equal(s.rpcUrl, '');
    assert.deepEqual(s.rpcUrls, [
      'https://rpc.randprotocol.org',
    ]);
    const next = await backend.settings.set({ theme: 'light' });
    assert.equal(next.theme, 'light');
    assert.equal((await backend.settings.get()).theme, 'light');
  });

  scoped('faucet mints to this wallet-s own address and records a pending item', async () => {
    const fetch = stubFetch({
      rand_mint: ([address]) => { assert.equal(address, ADDRESS); return '0x' + 'ab'.repeat(32); },
      rand_getTransaction: () => null,
    });
    const env = build({ fetch });
    const { backend } = env;
    await backend.wallet.create(PASSWORD);
    const res = await backend.faucet.request();
    assert.ok(res.hash);
    const cached = await backend.sync.cached();
    assert.ok(cached.activity.some((a) => a.kind === 'pending' || a.kind === 'faucet'));
    assertKeyNeverLeaked(env);
  });

  scoped('platform is passed through untouched, including optional members', () => {
    const platform = { name: 'web', version: '1.6.0', openExternal() {}, copy() {}, paste: async () => 'x' };
    const { backend } = build({ platform });
    assert.equal(backend.platform.name, 'web');
    assert.equal(backend.platform.version, '1.6.0');
    assert.equal(typeof backend.platform.paste, 'function');
  });

  scoped('nothing secret ever reaches the network, persistent storage or the clipboard', async () => {
    const env = build();
    const { backend, storage } = env;
    await backend.wallet.create(PASSWORD);
    await backend.sync.scan(() => {});
    await backend.assets.list();
    await backend.wallet.viewingKey();
    await backend.wallet.exportSpendKey();
    await backend.settings.set({ theme: 'dark' });
    await backend.wallet.lock();
    await backend.wallet.unlock(PASSWORD);

    assertKeyNeverLeaked(env);
    assertKeyNeverLeaked(env, PASSWORD);
    // The viewing key is a secret too: it discloses the whole history.
    assertKeyNeverLeaked(env, VIEWING_KEY);
    // And the session is the only home of the plaintext.
    assert.equal((await storage.session.get('unlocked')).spend_key, SPEND_KEY);
  });

  scoped('a paired prover sees neither the spend key nor the pairing token in clear', async () => {
    // The prover's requests go through the same injected fetch as the node's, so the probe below
    // covers them: pairing, probing and a lock/unlock round trip put neither secret on any wire,
    // in persistent storage in the clear, or on the clipboard. (A send through the prover is
    // covered in prover.test.mjs, where the job is sealed.)
    const env = build();
    const { backend, storage } = env;
    await backend.wallet.create(PASSWORD);
    await backend.prover.pair(proverLink(), PASSWORD);
    assert.equal((await backend.prover.probe()).ok, true);
    await backend.send.canProve();
    await backend.wallet.lock();
    await backend.wallet.unlock(PASSWORD);
    assert.ok(env.fetch.requests.some((r) => r.body.method === 'prover_info'), 'the prover was never asked');
    assertKeyNeverLeaked(env);
    assertKeyNeverLeaked(env, PROVER_TOKEN);
    assertKeyNeverLeaked(env, PASSWORD);
    assert.equal((await storage.session.get('unlocked')).prover.token, PROVER_TOKEN);
  });

  // =============================================================== fix round 1 ====================

  // ---- 1. every password attempt runs alone -------------------------------------------------- //

  scoped('parallel wrong attempts run their KDFs one at a time, and each pays its own delay', async () => {
    const env = build();
    const { backend, storage } = env;
    await backend.wallet.create(PASSWORD);
    await backend.wallet.lock();

    const spied = await withKdfSpy(async ({ order }) => {
      // Five at once — a scripted batch, which used to read the same failure count, wait the same
      // zero, and run five KDFs in parallel for the price of one delay.
      const results = await Promise.all(
        Array.from({ length: 5 }, () => backend.wallet.unlock('nope-nope-nope').then(() => 'ok', (e) => e.message)),
      );
      assert.deepEqual(results, Array(5).fill('wrong password'));
      return order;
    });

    // Strictly sequential: every start is immediately followed by its own end.
    assert.equal(spied.length, 10, `expected 5 derivations, saw ${spied.length / 2}`);
    for (let i = 0; i < spied.length; i += 2) {
      const id = spied[i].split(':')[1];
      assert.equal(spied[i], `start:${id}`);
      assert.equal(spied[i + 1], `end:${id}`, `derivation ${id} overlapped another: ${spied.join(' ')}`);
    }
    // …and all five were counted, so the backoff is where five sequential attempts would leave it.
    assert.equal(storage.local.get('unlockFailures').count, 5);
  });

  scoped('the failure is persisted BEFORE the KDF, so an abandoned attempt still counts', async () => {
    const storage = mapStorage();
    const { backend } = build({ storage });
    await backend.wallet.create(PASSWORD);
    await backend.wallet.lock();

    // A reload mid-attempt is a second backend over the same storage. It must see the increment
    // that the attempt made on its way in, not a count that only lands if the KDF finishes.
    let seenDuringKdf;
    await withKdfSpy(async () => {
      const original = globalThis.crypto.subtle.deriveKey;
      globalThis.crypto.subtle.deriveKey = async (...args) => {
        if (seenDuringKdf === undefined) {
          const reloaded = build({ storage }).backend;
          seenDuringKdf = (await reloaded.settings.get()) && storage.local.get('unlockFailures');
        }
        return original(...args);
      };
      await assert.rejects(() => backend.wallet.unlock('wrong-wrong-wrong'), /wrong password/);
    });
    assert.equal(seenDuringKdf && seenDuringKdf.count, 1, 'the attempt was not counted before its KDF ran');
  });

  scoped('a flood of attempts is refused rather than queued without limit', async (t) => {
    // Mocked timers, because the accepted attempts serve a real, growing backoff: eight of them in a
    // row is half a minute of wall clock, and no test should ever wait on that.
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { backend } = build();
    await backend.wallet.create(PASSWORD);
    await backend.wallet.lock();
    const many = Array.from({ length: 12 }, () => backend.wallet.unlock('nope-nope-nope').then(() => 'ok', (e) => e.message));
    // A *real* interval driving the *fake* clock: each accepted attempt runs a real 600 000-iteration
    // KDF, so a fixed number of ticks cannot know when the next delay has been scheduled. Only
    // `setTimeout` is mocked, so `setInterval` is still the host's.
    const pump = setInterval(() => { try { t.mock.timers.tick(60_000); } catch { /* disabled */ } }, 2);
    const results = await Promise.all(many);
    clearInterval(pump);
    const refused = results.filter((r) => r === 'too many attempts in progress');
    const tried = results.filter((r) => r === 'wrong password');
    assert.ok(refused.length > 0, 'nothing was refused, so the queue is unbounded');
    assert.ok(tried.length > 0, 'everything was refused, so the queue is useless');
    assert.equal(refused.length + tried.length, 12);
  });

  scoped('verifyPassword shares the one queue, and a success resets the count', async () => {
    const env = build();
    const { backend, storage } = env;
    await backend.wallet.create(PASSWORD);

    const order = await withKdfSpy(async ({ order: o }) => {
      const answers = await Promise.all([
        backend.wallet.verifyPassword('wrong-one-here'),
        backend.wallet.verifyPassword('wrong-two-here'),
      ]);
      assert.deepEqual(answers, [false, false]);
      return o;
    });
    assert.equal(order.length, 4);
    assert.deepEqual(order.slice(0, 2), ['start:1', 'end:1'], 'verifyPassword jumped the queue');
    assert.equal(storage.local.get('unlockFailures').count, 2);

    assert.equal(await backend.wallet.verifyPassword(PASSWORD), true);
    assert.equal(storage.local.get('unlockFailures'), undefined, 'a success did not reset the count');
  });

  // ---- 4 & 5. a vault that no password can open ---------------------------------------------- //

  scoped('a vault from a newer build says so, and is not a password attempt', async () => {
    const { backend, storage } = build();
    await backend.wallet.create(PASSWORD);
    await backend.wallet.lock();
    storage.local.set('vault', { ...storage.local.get('vault'), v: 99 });

    for (let i = 0; i < 3; i += 1) {
      await assert.rejects(() => backend.wallet.unlock(PASSWORD), (err) => {
        assert.equal(err.name, 'VaultVersionError');
        assert.equal(err.code, 'VAULT_VERSION');
        assert.equal(err.recoverable, true);
        assert.match(err.message, /newer version of Rand Wallet/);
        return true;
      });
    }
    assert.equal(storage.local.get('unlockFailures'), undefined, 'an unopenable vault grew the backoff');
  });

  scoped('a structurally damaged vault says so, and is not a password attempt', async () => {
    const cases = {
      'iter too low (the KDF turned off)': (v) => ({ ...v, iter: 1 }),
      'iter absurdly high (a KDF denial of service)': (v) => ({ ...v, iter: 500_000_000 }),
      'salt is not base64': (v) => ({ ...v, salt: 'not base64!!' }),
      'iv is the wrong size': (v) => ({ ...v, iv: 'AA' }),
      'ct is missing': (v) => ({ ...v, ct: undefined }),
      'kdf is something else': (v) => ({ ...v, kdf: 'scrypt' }),
      'not an object at all': () => 'rubbish',
    };
    for (const [what, damage] of Object.entries(cases)) {
      const { backend, storage } = build();
      await backend.wallet.create(PASSWORD);
      await backend.wallet.lock();
      storage.local.set('vault', damage(storage.local.get('vault')));
      await assert.rejects(() => backend.wallet.unlock(PASSWORD), (err) => {
        assert.equal(err.name, 'VaultDamagedError', what);
        assert.equal(err.code, 'VAULT_DAMAGED', what);
        assert.equal(err.recoverable, true, what);
        assert.equal(err.message, 'wallet data is damaged', what);
        return true;
      });
      assert.equal(storage.local.get('unlockFailures'), undefined, `${what}: counted as a password attempt`);
      // verifyPassword rejects too, rather than answering a plain `false`.
      await assert.rejects(() => backend.wallet.verifyPassword(PASSWORD), /damaged/);
    }
  });

  scoped('a sound vault with a wrong password is still, and only, `wrong password`', async () => {
    const { backend } = build();
    await backend.wallet.create(PASSWORD);
    await backend.wallet.lock();
    await assert.rejects(() => backend.wallet.unlock('not-the-password'), (err) => {
      assert.equal(err.message, 'wrong password');
      assert.equal(err.recoverable, undefined, 'a wrong password must not offer a wipe');
      return true;
    });
  });

  // ---- 2. the idle timer measures the user, not the traffic ---------------------------------- //

  scoped('backend traffic does NOT restart the idle timer', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { backend } = build();
    await backend.settings.set({ autoLockMin: 15 });
    await backend.wallet.create(PASSWORD);
    const locked = [];
    backend.wallet.onLocked(() => locked.push('locked'));

    // A screen that re-scans every minute — exactly the thing that used to keep an abandoned,
    // unlocked wallet unlocked for ever.
    for (let minute = 1; minute <= 20; minute += 1) {
      t.mock.timers.tick(60_000);
      await drain();
      if (await backend.wallet.isUnlocked()) await backend.sync.scan(() => {}).catch(() => {});
      await drain();
      if (minute === 14) assert.equal(locked.length, 0, 'it locked early');
    }
    assert.deepEqual(locked, ['locked'], 'the wallet never locked despite 20 idle minutes');
  });

  scoped('noteActivity restarts the idle timer', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { backend } = build();
    await backend.settings.set({ autoLockMin: 15 });
    await backend.wallet.create(PASSWORD);
    const locked = [];
    backend.wallet.onLocked(() => locked.push('locked'));

    for (let minute = 1; minute <= 20; minute += 1) {
      t.mock.timers.tick(60_000);
      await drain();
      backend.wallet.noteActivity(); // the user is still here
      await drain();
    }
    assert.deepEqual(locked, [], 'activity did not hold the lock off');
    assert.equal(await backend.wallet.isUnlocked(), true);

    // …and once they stop, it locks on schedule.
    t.mock.timers.tick(15 * 60_000 + 1000);
    await drain();
    assert.deepEqual(locked, ['locked']);
  });

  scoped('noteActivity on a locked wallet does not arm a timer', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { backend } = build();
    await backend.settings.set({ autoLockMin: 1 });
    await backend.wallet.create(PASSWORD);
    await backend.wallet.lock();
    const locked = [];
    backend.wallet.onLocked(() => locked.push('locked'));
    backend.wallet.noteActivity();
    t.mock.timers.tick(10 * 60_000);
    await drain();
    assert.deepEqual(locked, [], 'a locked wallet armed an idle timer');
  });

  scoped('a lock that comes due during a send waits for the send, then happens', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { backend } = build();
    await backend.settings.set({ autoLockMin: 1 });
    await backend.wallet.create(PASSWORD);
    const locked = [];
    backend.wallet.onLocked(() => locked.push('locked'));

    // The send is in flight the instant this returns its promise: `send.send` takes the hold and
    // then awaits. Firing the idle timer now is the race the hold exists for.
    const inFlight = refusedSend(backend);
    t.mock.timers.tick(61_000);
    assert.deepEqual(locked, [], 'the wallet locked in the middle of a transfer');
    assert.equal(await backend.wallet.isUnlocked(), true, 'the spend key was dropped mid-transfer');

    await assert.rejects(() => inFlight, (err) => err.definite === true);
    await drain();

    // …and the moment the transfer settled, the lock that was due happened.
    assert.deepEqual(locked, ['locked'], 'the deferred lock never happened');
    assert.equal(await backend.wallet.isUnlocked(), false);
  });

  // ---- 3. a node reply never poisons the store ----------------------------------------------- //

  scoped('a malformed node reply is a typed error, and nothing is persisted', async () => {
    const bad = {
      'a nullifier row whose height is a string': {
        rand_getNullifiers: () => [{ height: '9', nullifier: 'ab'.repeat(32) }],
      },
      'a head that is null': { rand_getHead: () => null },
      'a head whose height is NaN-ish': { rand_getHead: () => ({ height: 'soon' }) },
      'a commitment row with no envelope': {
        rand_getCommitments: ([from]) => (from === 0 ? [{ index: 0, cm: 'ab'.repeat(32), height: 1 }] : []),
      },
      'a commitment row whose cm is not hex': {
        rand_getCommitments: ([from]) => (from === 0 ? [{ index: 0, cm: 'zz', height: 1, envelope: { kem_ct: '', to_receiver: '', to_sender: '', body: '' } }] : []),
      },
      'a page longer than the one asked for': {
        rand_getCommitments: () => Array.from({ length: 501 }, (_, i) => ({ index: i, cm: 'ab'.repeat(32), height: 1, envelope: { kem_ct: '', to_receiver: '', to_sender: '', body: '' } })),
      },
    };
    for (const [what, table] of Object.entries(bad)) {
      const { backend, storage } = build({ fetch: stubFetch(table) });
      await backend.wallet.create(PASSWORD);
      const before = JSON.stringify(storage.local.get('notes'));
      await assert.rejects(() => backend.sync.scan(() => {}), (err) => {
        assert.equal(err.name, 'NodeReplyError', `${what}: got ${err.name}: ${err.message}`);
        assert.ok(err instanceof NodeReplyError, what);
        assert.match(err.message, /^rand_/, what);
        return true;
      });
      assert.equal(JSON.stringify(storage.local.get('notes')), before, `${what}: the store was written anyway`);
    }
  });

  scoped('a bad fee or asset registry is refused rather than believed', async () => {
    const feeEnv = build({ fetch: stubFetch({ rand_estimateFee: () => '1.5' }) });
    await feeEnv.backend.wallet.create(PASSWORD);
    await assert.rejects(
      () => feeEnv.backend.send.estimate({ asset: 0, to: ADDRESS, amount: '1' }),
      (err) => err.name === 'NodeReplyError',
    );

    // The registry is best-effort, so a bad one falls back to the cache and RAND still answers.
    const assetEnv = build({ fetch: stubFetch({ rand_getTokens: () => ({ enabled: true, tokens: [{ index: 'one' }] }) }) });
    await assetEnv.backend.wallet.create(PASSWORD);
    const list = await assetEnv.backend.assets.list();
    assert.equal(list.length, 1);
    assert.equal(list[0].symbol, 'RAND');
    assert.equal(assetEnv.storage.local.get('tokens'), undefined, 'a malformed registry was cached');
  });

  scoped('a note store poisoned with NaN cursors self-heals, keeps its notes, and says so once', async () => {
    const { backend, storage } = build();
    await backend.wallet.create(PASSWORD);
    const note = {
      index: 4, note: '00'.repeat(112), cm: '0b'.repeat(32), nf: '0c'.repeat(32),
      amount: '2500000000', asset: 0, time: 7, from: '00'.repeat(32), height: 7, spent: false, pending: null,
    };
    // Exactly what the old nullifier loop used to leave behind.
    storage.local.set('notes', {
      ...storage.local.get('notes'), notes: [note],
      scanned_index: Number.NaN, scanned_height: Number.NaN, scanned_attest_height: 0, head: 0,
    });

    const result = await backend.sync.scan(() => {});
    assert.equal(result.recovered, true, 'the UI was not told the store had been reset');
    assert.equal(result.notes.length, 1, 'the notes were thrown away with the cursors');
    const saved = storage.local.get('notes');
    for (const key of ['scanned_index', 'scanned_height', 'scanned_attest_height', 'head']) {
      assert.ok(Number.isSafeInteger(saved[key]), `${key} is still ${String(saved[key])}`);
    }
    // Said once: the next scan is an ordinary one.
    const again = await backend.sync.scan(() => {});
    assert.equal(again.recovered, undefined);
  });

  scoped('the store writer refuses a cursor that is not a block height, or one that went backwards', async () => {
    const { backend, storage } = build();
    await backend.wallet.create(PASSWORD);
    await backend.sync.scan(() => {});
    const good = storage.local.get('notes');
    assert.ok(Number.isSafeInteger(good.scanned_height));

    // A store writer is the last line of defence, so it is asserted directly rather than through a
    // node reply that (now) can no longer produce this.
    build({ storage });
    const { makeWallet } = await import('../engine/wallet.js');
    const wallet = makeWallet({
      core: stubCore(),
      store: {
        async getNoteStore() { return storage.local.get('notes'); },
        async setNoteStore(s) { storage.local.set('notes', s); },
      },
      rpc: () => ({}),
      settings: async () => ({}),
    });
    const st = await wallet.loadStore();
    await assert.rejects(
      () => wallet.persist({ ...st, scanned_height: Number.NaN }, st),
      /refusing to save the note store: scanned_height is not a block cursor/,
    );
    await assert.rejects(
      () => wallet.persist({ ...st, scanned_index: 0 }, { ...st, scanned_index: 50 }),
      /moved backwards, 50 → 0/,
    );
    assert.deepEqual(storage.local.get('notes'), good, 'a refused write changed the store anyway');
  });

  // ---- 6. two tabs ---------------------------------------------------------------------------- //

  scoped('the note store is written conditionally when storage can, and a lost race is merged', async () => {
    const storage = casStorage();
    const { backend } = build({ storage });
    await backend.wallet.create(PASSWORD);
    await backend.sync.scan(() => {});
    const afterFirst = storage.local.get('notes');
    assert.ok(Number.isSafeInteger(afterFirst.rev) && afterFirst.rev >= 1, 'the conditional write did not stamp a revision');

    // Another tab writes between this scan's load and its save: the note it added must survive.
    const otherNote = {
      index: 99, note: '00'.repeat(112), cm: '0e'.repeat(32), nf: '0f'.repeat(32),
      amount: '7000000000', asset: 0, time: 3, from: '00'.repeat(32), height: 3, spent: false, pending: null,
    };
    const realGet = storage.get;
    let interfered = false;
    storage.get = async (key) => {
      const value = await realGet.call(storage, key);
      if (key === 'notes' && !interfered) {
        interfered = true;
        const current = storage.local.get('notes');
        storage.local.set('notes', { ...current, notes: [...current.notes, otherNote], rev: current.rev + 1 });
      }
      return value;
    };
    const result = await backend.sync.scan(() => {});
    storage.get = realGet;

    assert.ok(result.notes.some((n) => n.index === 99), "the other tab's note was overwritten");
    assert.ok(storage.local.get('notes').rev > afterFirst.rev);
  });

  scoped('only one tab scans: the other waits for the announcement and reads what it wrote', async () => {
    // A fake Web Locks API and a fake BroadcastChannel — the two things the browser provides.
    const held = new Set();
    const locks = {
      async request(name, opts, cb) {
        if (held.has(name)) return cb(null); // `ifAvailable` hands back null
        held.add(name);
        try { return await cb({ name }); } finally { held.delete(name); }
      },
    };
    const listeners = new Set();
    const channel = {
      postMessage(data) { for (const fn of [...listeners]) fn({ data }); },
      addEventListener(_type, fn) { listeners.add(fn); },
      removeEventListener(_type, fn) { listeners.delete(fn); },
    };
    const storage = casStorage();
    const one = build({ storage, locks, broadcast: channel }).backend;
    await one.wallet.create(PASSWORD);

    // Tab one holds the lock and is mid-scan; tab two asks at the same moment.
    let releaseScan;
    const scanGate = new Promise((r) => { releaseScan = r; });
    const slowFetch = stubFetch({ rand_getHead: () => ({ height: 42, hash: 'ab'.repeat(32) }) });
    const slow = async (...args) => { await scanGate; return slowFetch(...args); };
    slow.requests = slowFetch.requests;
    const two = build({ storage, fetch: slow, locks, broadcast: channel }).backend;

    const first = two.sync.scan(() => {});
    await drain();
    const second = one.sync.scan(() => {}); // the lock is taken — this one must not hit the node
    await drain();
    releaseScan();
    const [a, b] = await Promise.all([first, second]);

    assert.equal(a.head, 42);
    assert.equal(b.head, 42, 'the waiting tab did not pick up what the scanning tab wrote');
    assert.equal(one.platform.name, 'test');
  });

  // ---- 8. the two-note rule belongs to the chain --------------------------------------------- //

  scoped('maxSendable is the CORE-s answer, not a selection rule written here', async () => {
    // How many notes a bundle spends, and whether the fee comes off the amount, are the chain's
    // rules. This file used to reimplement both — "the largest N spendable notes, less the fee" —
    // which was true only of RAND and only while N was whatever `version.bundle_inputs` said. The
    // core's `max_sendable` is held to agree with its own `plan_transfer` by a property test in
    // the crate, so asking it is the only way the number shown and the number that can actually
    // be sent cannot drift.
    const notes = [
      { index: 0, amount: '3000000000', asset: 0, spent: false, pending: null, height: 1, cm: 'a', nf: 'b', time: 1 },
      { index: 1, amount: '2000000000', asset: 0, spent: false, pending: null, height: 1, cm: 'c', nf: 'd', time: 1 },
      { index: 2, amount: '1000000000', asset: 0, spent: false, pending: null, height: 1, cm: 'e', nf: 'f', time: 1 },
    ];
    const seed = async (backend, storage) => {
      await backend.wallet.create(PASSWORD);
      storage.local.set('notes', { ...storage.local.get('notes'), notes });
    };

    const plain = build();
    await seed(plain.backend, plain.storage);
    assert.equal((await plain.backend.send.maxSendable({ asset: 0 })).amount, '4999000000');
    assert.ok(plain.core.calls.some(([m]) => m === 'max_sendable'), 'the answer was computed here');

    // A core that selects differently is simply believed: nothing here second-guesses it.
    const generous = build({ core: stubCore({ max_sendable: ({ fee }) => ({ amount: '5999000000', fee: String(fee), inputs: 3, fee_inputs: 0, reason: null }) }) });
    await seed(generous.backend, generous.storage);
    assert.equal((await generous.backend.send.maxSendable({ asset: 0 })).amount, '5999000000');
  });

  // =============================================================== fix round 2 ====================

  scoped('wipe forgets a deferred lock, so releasing a hold afterwards is silent', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { backend } = build();
    await backend.settings.set({ autoLockMin: 1 });
    await backend.wallet.create(PASSWORD);
    const locked = [];
    backend.wallet.onLocked(() => locked.push('locked'));

    // A send in flight, the idle timer comes due (deferred), then the wallet is wiped.
    const inFlight = refusedSend(backend);
    t.mock.timers.tick(61_000);
    await backend.wallet.wipe();
    await assert.rejects(() => inFlight, (err) => err.definite === true);
    await drain();

    assert.deepEqual(locked, [], 'a wiped wallet fired onLocked at a shell that had moved on');
  });

  scoped('noteActivity never rejects, even when storage is broken', async () => {
    const storage = mapStorage();
    const { backend } = build({ storage });
    await backend.settings.set({ autoLockMin: 5 });
    await backend.wallet.create(PASSWORD);

    const rejections = [];
    const onUnhandled = (err) => rejections.push(err);
    process.on('unhandledRejection', onUnhandled);
    storage.get = async () => { throw new Error('the database is gone'); };
    try {
      assert.doesNotThrow(() => backend.wallet.noteActivity(), 'it threw on the keystroke path');
      await drain(50);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    assert.deepEqual(rejections, [], 'a keystroke produced an unhandled rejection');
  });

  scoped('user activity during a hold cancels the deferred lock and restarts the clock', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { backend } = build();
    await backend.settings.set({ autoLockMin: 1 });
    await backend.wallet.create(PASSWORD);
    const locked = [];
    backend.wallet.onLocked(() => locked.push('locked'));

    const inFlight = refusedSend(backend);
    t.mock.timers.tick(61_000);            // the lock comes due, and waits for the send
    backend.wallet.noteActivity();          // …but the user is right here, typing
    await drain();
    await assert.rejects(() => inFlight, (err) => err.definite === true);
    await drain();

    assert.deepEqual(locked, [], 'it locked the moment the send settled, despite the user being active');
    assert.equal(await backend.wallet.isUnlocked(), true);

    // …and the clock restarted from the activity, so it still locks once they really do stop.
    t.mock.timers.tick(61_000);
    await drain();
    assert.deepEqual(locked, ['locked'], 'the idle timer never came back');
  });

  scoped('the failure counter survives two tabs counting at once', async () => {
    // One shared number. Without a conditional write both tabs read n, both write n + 1, and two
    // wrong guesses cost one step of backoff between them.
    const storage = casStorage();
    const one = build({ storage }).backend;
    await one.wallet.create(PASSWORD);
    await one.wallet.lock();
    const two = build({ storage }).backend;

    await Promise.all([
      one.wallet.unlock('nope-nope-nope').catch(() => {}),
      two.wallet.unlock('nope-nope-nope').catch(() => {}),
    ]);
    assert.equal(storage.local.get('unlockFailures').count, 2, 'one tab’s attempt was lost');
  });

  scoped('dispose closes the broadcast channel and is idempotent', async () => {
    let closed = 0;
    const channel = {
      postMessage() {}, addEventListener() {}, removeEventListener() {},
      close() { closed += 1; },
    };
    const { backend } = build({ broadcast: channel });
    await backend.wallet.create(PASSWORD);
    backend.dispose();
    backend.dispose();
    assert.equal(closed, 1, 'the channel was left open, or closed twice');

    // …and a wipe closes it too.
    const second = build({ broadcast: { ...channel, close() { closed += 1; } } }).backend;
    await second.wallet.create(PASSWORD);
    await second.wallet.wipe();
    assert.equal(closed, 2);
  });

  scoped('the wait for another tab is short, and says so rather than hanging', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const locks = { async request(_name, _opts, cb) { return cb(null); } }; // always taken
    const listeners = new Set();
    const channel = {
      postMessage() {}, close() {},
      addEventListener(_t, fn) { listeners.add(fn); },
      removeEventListener(_t, fn) { listeners.delete(fn); },
    };
    const { backend } = build({ locks, broadcast: channel });
    await backend.wallet.create(PASSWORD);

    const p = backend.sync.scan(() => {});
    let settled = false;
    p.then(() => { settled = true; }, () => { settled = true; });
    await drain(); // let the scan reach the wait, so there is a timer to advance
    t.mock.timers.tick(7_000);
    await drain();
    assert.equal(settled, false, 'it gave up before the wait was over');
    t.mock.timers.tick(2_000);
    const answer = await p;
    assert.equal(answer.otherTab, true, 'the UI was not told why this is cached data');
  });

  scoped('sync.rescan needs an unlocked wallet and re-reads from zero', async () => {
    const { backend, storage } = build();
    await backend.wallet.create(PASSWORD);
    await backend.sync.scan(() => {});
    storage.local.set('notes', { ...storage.local.get('notes'), scanned_index: 900, scanned_height: 900 });

    const after = await backend.sync.rescan();
    // Reset, then re-established from the node — so it is the node's height, never the 900 that was
    // there before (which is the whole point: the wallet no longer claims to have read that far).
    assert.ok(after.scannedHeight < 900, `the cursors were not reset: ${after.scannedHeight}`);
    assert.ok(storage.local.get('notes').scanned_index < 900);
    assert.ok(await backend.wallet.exists(), 'a rescan wiped the wallet');
    assert.equal((await backend.wallet.exportSpendKey()), SPEND_KEY, 'a rescan touched the keys');

    await backend.wallet.lock();
    await assert.rejects(() => backend.sync.rescan(), /locked/);
  });

  scoped('a scan against a node on another chain reports it without scanning', async () => {
    const fetch = stubFetch({ rand_getGenesisHash: () => 'aa'.repeat(32) });
    const { backend, storage } = build({ fetch });
    await backend.wallet.create(PASSWORD);
    await backend.sync.scan(() => {});
    assert.equal(storage.local.get('notes').genesis, 'aa'.repeat(32));

    const moved = build({
      storage,
      fetch: stubFetch({ rand_getGenesisHash: () => 'bb'.repeat(32), rand_chainId: () => 14 }),
    }).backend;
    const answer = await moved.sync.scan(() => {});
    assert.ok(answer.wrongChain, 'the chain change went unnoticed');
    assert.equal(answer.wrongChain.got.chainId, 14);
  });

  scoped('a node older than rand_getGenesisHash is refused, not trusted', async () => {
    // It used to be accepted on `settings.chainId` alone — which the backend always supplies, so a
    // node bypassed the entire wrong-chain check by not implementing two methods.
    const fetch = stubFetch({ rand_getGenesisHash: () => { throw new Error('unknown method'); } });
    const { backend, storage } = build({ fetch });
    await backend.wallet.create(PASSWORD);
    const answer = await backend.sync.scan(() => {});
    assert.equal(answer.identityUnknown, true, 'a wallet pinned itself to a chain nobody named');
    assert.equal(storage.local.get('notes').chain_id, null, 'it recorded an identity anyway');
    assert.equal(storage.local.get('notes').scanned_index, 0, 'it scanned an unidentified chain');
  });

  // =============================================================== fix round 3 ====================

  scoped('while the node is on another chain, nothing acts on the notes', async () => {
    const state = { genesis: 'aa'.repeat(32), chainId: 13 };
    const storage = mapStorage();
    const fetch = chainFetch(state, { rand_mint: () => `0x${'ab'.repeat(32)}` });
    const { backend } = build({ storage, fetch });
    await backend.wallet.create(PASSWORD);
    await backend.sync.scan(() => {});

    // Give it something to be tempted by, then move the node to another chain.
    storage.local.set('notes', {
      ...storage.local.get('notes'),
      notes: [{ index: 0, amount: '5000000000', asset: 0, spent: false, pending: null, height: 1, cm: 'x', nf: 'y', time: 1 }],
    });
    state.genesis = 'bb'.repeat(32);
    state.chainId = 14;
    const answer = await backend.sync.scan(() => {});
    assert.ok(answer.wrongChain);

    // Every route that would mix chain A's notes with chain B's node is refused, definitely.
    const refusals = [
      () => backend.send.estimate({ asset: 0, to: ADDRESS, amount: '1' }),
      () => backend.send.maxSendable({ asset: 0 }),
      () => backend.faucet.request(),
    ];
    for (const call of refusals) {
      await assert.rejects(call, (err) => {
        assert.match(err.message, /different chain/);
        assert.equal(err.definite, true, 'the UI must be able to offer a retry');
        return true;
      });
    }
    // …and the faucet did not mint on the way to being refused.
    assert.equal(fetch.requests.some((r) => r.body.method === 'rand_mint'), false, 'it minted against an unchecked chain');

    // …and so is `send.send`. WHY it refuses is the one thing that differs by shell — a shell that
    // cannot prove says so at `canProve()`, before asking the network anything; one that can reaches
    // the chain gate — so the shape of the refusal is what is asserted here, and each shell's own
    // test file asserts its wording.
    await assert.rejects(
      () => refusedSend(backend),
      (err) => { assert.equal(err.definite, true); return true; },
    );

    // …and every screen can see it, not just the one that happened to scan.
    assert.ok((await backend.sync.cached()).wrongChain, 'sync.cached() hid the state from the other screens');
  });

  scoped('the wrong-chain refusal is cleared by a good scan, by a rescan, and by changing the node', async () => {
    const state = { genesis: 'aa'.repeat(32), chainId: 13 };
    const storage = mapStorage();
    const { backend } = build({ storage, fetch: chainFetch(state) });
    await backend.wallet.create(PASSWORD);
    await backend.sync.scan(() => {});
    state.genesis = 'bb'.repeat(32);
    await backend.sync.scan(() => {});
    await assert.rejects(() => backend.send.maxSendable({ asset: 0 }), /different chain/);

    // Back to the right node.
    state.genesis = 'aa'.repeat(32);
    await backend.sync.scan(() => {});
    await assert.doesNotReject(() => backend.send.maxSendable({ asset: 0 }));

    // A settings change re-opens the question for the NEW url — it does not bless it. The verdict
    // is per URL, and an unverified node is checked on the spot rather than assumed good.
    state.genesis = 'cc'.repeat(32);
    await backend.sync.scan(() => {});
    await assert.rejects(() => backend.send.maxSendable({ asset: 0 }), /different chain/);
    await backend.settings.set({ rpcUrl: 'http://127.0.0.1:9999' });
    await assert.rejects(
      () => backend.send.maxSendable({ asset: 0 }),
      /different chain/,
      'a new URL was taken on trust; the node behind it is still on the wrong chain',
    );

    // …and a rescan adopts whatever chain the node is on.
    await backend.sync.scan(() => {});
    await assert.rejects(() => backend.send.maxSendable({ asset: 0 }), /different chain/);
    await backend.sync.rescan({ forChain: true });
    await assert.doesNotReject(() => backend.send.maxSendable({ asset: 0 }));
  });

  scoped('behind: a second node saying the same thing is what flags the wallet, across URL changes', async () => {
    // The journey the old rule could not see: the tally was cleared on every `rpcUrl` change, i.e.
    // on exactly the action that would fill it, so `walletAhead` was unreachable.
    const storage = mapStorage();
    const ahead = { rand_getHead: () => ({ height: 100, hash: 'ab'.repeat(32) }) };
    const { backend } = build({ storage, fetch: stubFetch(ahead) });
    await backend.wallet.create(PASSWORD);
    await backend.sync.scan(() => {});

    const lagging = stubFetch({ rand_getHead: () => ({ height: 60, hash: 'ab'.repeat(32) }) });
    const one = build({ storage, fetch: lagging }).backend;
    await one.settings.set({ rpcUrl: 'http://127.0.0.1:7001' });
    const first = await one.sync.scan(() => {});
    assert.ok(first.behind, 'no behind marker');
    assert.equal(first.behind.walletAhead, undefined, 'one lagging node is just one lagging node');

    await one.settings.set({ rpcUrl: 'http://127.0.0.1:7002' });
    const second = await one.sync.scan(() => {});
    assert.ok(second.behind);
    assert.equal(second.behind.walletAhead, true, 'two different nodes agreeing did not flag the wallet');

    // A clean scan puts it away again.
    const caughtUp = build({ storage, fetch: stubFetch(ahead) }).backend;
    await caughtUp.settings.set({ rpcUrl: 'http://127.0.0.1:7002' });
    const clean = await caughtUp.sync.scan(() => {});
    assert.equal(clean.behind, undefined);
  });

  scoped('behind: a large gap flags the wallet on its own', async () => {
    const storage = mapStorage();
    const { backend } = build({ storage, fetch: stubFetch({ rand_getHead: () => ({ height: 40_000, hash: 'ab'.repeat(32) }) }) });
    await backend.wallet.create(PASSWORD);
    await backend.sync.scan(() => {});
    const lagging = build({ storage, fetch: stubFetch({ rand_getHead: () => ({ height: 40, hash: 'ab'.repeat(32) }) }) }).backend;
    const answer = await lagging.sync.scan(() => {});
    assert.ok(answer.behind);
    assert.equal(answer.behind.walletAhead, true, `a gap of ${answer.behind.wallet - answer.behind.tip} did not flag it`);
  });

  scoped('onChanged fires for another tab’s scan and reset, for as long as the backend lives', async () => {
    const listeners = new Set();
    const channel = {
      postMessage() {}, close() {},
      addEventListener(_t, fn) { listeners.add(fn); },
      removeEventListener(_t, fn) { listeners.delete(fn); },
    };
    const { backend } = build({ broadcast: channel });
    await backend.wallet.create(PASSWORD);

    const seen = [];
    const off = backend.sync.onChanged((e) => seen.push(e.reason));
    assert.equal(typeof off, 'function');

    const fire = (type) => { for (const fn of [...listeners]) fn({ data: { type } }); };
    fire('scan-done');
    fire('store-reset');
    fire('something-else');
    assert.deepEqual(seen, ['scan', 'reset']);

    // The old code installed the only listener inside `waitForOtherTab` and removed it on resolve,
    // so the "this will refresh when that finishes" banner was a promise nothing could keep.
    await backend.sync.scan(() => {}).catch(() => {});
    fire('scan-done');
    assert.deepEqual(seen, ['scan', 'reset', 'scan'], 'the listener did not survive a scan');

    off();
    fire('scan-done');
    assert.deepEqual(seen, ['scan', 'reset', 'scan']);
  });

  scoped('a rescan takes the scan lock, and says so rather than no-opping when it cannot', async () => {
    const held = new Set();
    const locks = {
      async request(name, opts, cb) {
        if (held.has(name)) return cb(null);
        held.add(name);
        try { return await cb({ name }); } finally { held.delete(name); }
      },
    };
    const storage = casStorage();
    const { backend } = build({ storage, locks, broadcast: null });
    await backend.wallet.create(PASSWORD);
    await assert.doesNotReject(() => backend.sync.rescan(), 'a free lock should just work');

    // Now pretend another tab holds it for good.
    const busy = { async request(_n, _o, cb) { return cb(null); } };
    const blocked = build({ storage, locks: busy, broadcast: null }).backend;
    await assert.rejects(() => blocked.sync.rescan(), (err) => {
      assert.match(err.message, /Another tab is syncing/);
      assert.equal(err.retryable, true);
      return true;
    });
  });

  scoped('a wallet created again after a wipe still coordinates with other tabs', async () => {
    // `wipe()` closed the channel for the life of the page, so a fresh wallet in the same mount had
    // no multi-tab coordination at all until a reload.
    let opened = 0;
    const makeFake = () => {
      opened += 1;
      const listeners = new Set();
      return {
        posted: [], closed: false,
        postMessage(m) { this.posted.push(m); },
        close() { this.closed = true; },
        addEventListener(_t, fn) { listeners.add(fn); },
        removeEventListener(_t, fn) { listeners.delete(fn); },
        fire(type) { for (const fn of [...listeners]) fn({ data: { type } }); },
      };
    };
    const channel = makeFake();
    const { backend } = build({ broadcast: channel });
    await backend.wallet.create(PASSWORD);
    await backend.wallet.wipe();
    assert.equal(channel.closed, true, 'the channel was left open by a wipe');

    await backend.wallet.create(PASSWORD);
    const seen = [];
    backend.sync.onChanged(() => seen.push('changed'));
    channel.fire('scan-done');
    assert.deepEqual(seen, ['changed'], 'a wallet created after a wipe never hears from another tab again');
    assert.equal(opened, 1, 'the injected channel is reused; a real one would be re-opened');
  });

  // =============================================================== fix round 4 ====================
  // Every test here drives a REAL backend factory. The round-3 versions used `makeWallet` with
  // `settings: async () => ({})` — a configuration the shell never produces — and passed while the
  // behaviour through the backend was different.

  scoped('IDENTITY: a node that names neither its chain nor its genesis is refused on a first scan', async () => {
    const { backend, storage } = build({ fetch: nodeWithout(['rand_chainId', 'rand_getGenesisHash']) });
    await backend.wallet.create(PASSWORD);
    const answer = await backend.sync.scan(() => {});
    assert.equal(answer.identityUnknown, true, 'a wallet pinned itself to a chain nobody named');
    assert.equal(answer.wrongChain, undefined);
    assert.equal(storage.local.get('notes').scanned_index, 0, 'it scanned an unidentified chain');
    assert.equal(storage.local.get('notes').chain_id, null);
    assert.equal(storage.local.get('notes').genesis, null);
  });

  scoped('IDENTITY: half an identity is not an identity', async () => {
    for (const missing of [['rand_chainId'], ['rand_getGenesisHash']]) {
      const { backend, storage } = build({ fetch: nodeWithout(missing) });
      await backend.wallet.create(PASSWORD);
      const answer = await backend.sync.scan(() => {});
      assert.equal(answer.identityUnknown, true, `a node without ${missing[0]} was adopted`);
      assert.equal(storage.local.get('notes').chain_id, null);
    }
  });

  scoped('IDENTITY: a node with both is adopted, and then has to keep matching both', async () => {
    const state = { genesis: GENESIS, chainId: 13 };
    const storage = mapStorage();
    const { backend } = build({ storage, fetch: chainFetch(state) });
    await backend.wallet.create(PASSWORD);
    assert.equal((await backend.sync.scan(() => {})).wrongChain, undefined);
    assert.equal(storage.local.get('notes').genesis, GENESIS);
    assert.equal(storage.local.get('notes').chain_id, 13);

    // Same id, different genesis — the case chain id alone cannot see.
    state.genesis = 'cc'.repeat(32);
    const differs = await backend.sync.scan(() => {});
    assert.ok(differs.wrongChain, 'two chains sharing an id were treated as one');
    assert.equal(differs.wrongChain.got.genesis, 'cc'.repeat(32));
  });

  scoped('IDENTITY: a node that stops naming its chain is a wrong chain, not a free pass', async () => {
    // THE PROBE: store knows chain 13 / aa…, node answers neither method. It used to scan happily,
    // because `chainIdentity` fell back to `settings.chainId`, which the backend always supplies.
    const storage = mapStorage();
    const { backend } = build({ storage });
    await backend.wallet.create(PASSWORD);
    await backend.sync.scan(() => {});
    const height = storage.local.get('notes').scanned_height;
    assert.ok(height > 0);

    const mute = build({ storage, fetch: nodeWithout(['rand_chainId', 'rand_getGenesisHash']) }).backend;
    const answer = await mute.sync.scan(() => {});
    assert.ok(answer.wrongChain, 'omitting two methods bypassed the whole wrong-chain refusal');
    assert.equal(answer.wrongChain.got.unknown, true);
    assert.equal(storage.local.get('notes').scanned_height, height, 'it scanned anyway');

    // Losing only one of the two it knows is enough.
    const half = build({ storage, fetch: nodeWithout(['rand_getGenesisHash']) }).backend;
    assert.ok((await half.sync.scan(() => {})).wrongChain, 'a node that dropped its genesis was accepted');
  });

  scoped('IDENTITY: a new wallet cannot be pinned to a chain it was not configured for', async () => {
    // The configured chain id is used for exactly one thing: catching this.
    const { backend, storage } = build({ fetch: chainFetch({ genesis: 'dd'.repeat(32), chainId: 14 }) });
    await backend.wallet.create(PASSWORD);
    const answer = await backend.sync.scan(() => {});
    assert.ok(answer.wrongChain, 'a brand-new wallet adopted an attacker’s chain');
    assert.equal(answer.wrongChain.expected.chainId, 13, 'the chain this wallet was built for');
    assert.equal(answer.wrongChain.got.chainId, 14);
    assert.equal(storage.local.get('notes').chain_id, null, 'it recorded the wrong chain anyway');
  });

  scoped('GATE: a URL change then an immediate faucet does not mint against an unchecked chain', async () => {
    // The un-named window: right after a URL change `wrongChain` was null, which read as "fine".
    const storage = mapStorage();
    const { backend } = build({ storage });
    await backend.wallet.create(PASSWORD);
    await backend.sync.scan(() => {});

    const wrongNode = chainFetch({ genesis: 'ee'.repeat(32), chainId: 14 }, { rand_mint: () => `0x${'ab'.repeat(32)}` });
    const moved = build({ storage, fetch: wrongNode }).backend;
    await moved.settings.set({ rpcUrl: 'http://127.0.0.1:7100' });
    await assert.rejects(() => moved.faucet.request(), (err) => {
      assert.match(err.message, /different chain/);
      assert.equal(err.definite, true);
      return true;
    });
    assert.equal(wrongNode.requests.some((r) => r.body.method === 'rand_mint'), false, 'it minted before checking');
    // The check is cheap and cached: two calls, not a scan.
    assert.equal(wrongNode.requests.some((r) => r.body.method === 'rand_getCommitments'), false);
  });

  scoped('GATE: a fresh session before any scan checks the chain before minting', async () => {
    const storage = mapStorage();
    const first = build({ storage }).backend;
    await first.wallet.create(PASSWORD);
    await first.sync.scan(() => {});

    // A new backend over the same storage: a reload. Nothing has been verified in THIS session.
    const rightNode = chainFetch({ genesis: GENESIS, chainId: 13 }, { rand_mint: () => `0x${'ab'.repeat(32)}` });
    const fresh = build({ storage, fetch: rightNode }).backend;
    await fresh.wallet.unlock(PASSWORD);
    const res = await fresh.faucet.request();
    assert.ok(res.hash);
    const identityCalls = rightNode.requests.filter((r) => r.body.method === 'rand_getGenesisHash').length;
    assert.equal(identityCalls, 1, `the chain was checked ${identityCalls} times, not once`);
    assert.ok(rightNode.requests.some((r) => r.body.method === 'rand_mint'));

    // …and cached for the session: a second faucet does not re-check.
    await fresh.faucet.request();
    assert.equal(rightNode.requests.filter((r) => r.body.method === 'rand_getGenesisHash').length, 1);
  });

  scoped('GATE: a node that cannot be reached is a retryable refusal, not a silent pass', async () => {
    const storage = mapStorage();
    const { backend } = build({ storage });
    await backend.wallet.create(PASSWORD);
    await backend.sync.scan(() => {});

    const dead = async () => { throw new Error('connection refused'); };
    dead.requests = [];
    const offline = build({ storage, fetch: dead }).backend;
    await offline.settings.set({ rpcUrl: 'http://127.0.0.1:7200' });
    await assert.rejects(() => offline.faucet.request(), (err) => {
      assert.match(err.message, /Could not verify this node's chain/);
      assert.equal(err.retryable, true);
      assert.notEqual(err.definite, true, 'an unreachable node is not proof of anything');
      return true;
    });
    await assert.rejects(() => offline.send.maxSendable({ asset: 0 }), /Could not verify/);
  });

  scoped('GATE: an anonymous node cannot be acted on either', async () => {
    const storage = mapStorage();
    const { backend } = build({ storage });
    await backend.wallet.create(PASSWORD);
    await backend.sync.scan(() => {});
    const mute = build({ storage, fetch: nodeWithout(['rand_chainId', 'rand_getGenesisHash'], { rand_mint: () => `0x${'ab'.repeat(32)}` }) }).backend;
    await mute.settings.set({ rpcUrl: 'http://127.0.0.1:7300' });
    await assert.rejects(() => mute.faucet.request(), /different chain|Could not verify/);
  });

  scoped('a block at the page limit is a typed error naming the limit', async () => {
    const rows = Array.from({ length: 500 }, () => ({ height: 0, nullifier: 'ab'.repeat(32) }));
    const { backend } = build({ fetch: stubFetch({ rand_getNullifiers: () => rows }) });
    await backend.wallet.create(PASSWORD);
    await assert.rejects(() => backend.sync.scan(() => {}), (err) => {
      assert.equal(err.name, 'NodeLimitError');
      assert.equal(err.code, 'too_many_nullifiers_in_block');
      assert.match(err.message, /500 or more nullifiers/);
      return true;
    });
  });

  scoped('the core’s next_index cannot carry the leaf cursor past the page it was given', async () => {
    const core = stubCore({
      scan_page: () => ({ received: [], sent: [], next_index: 9_000_000, rows: 1 }),
    });
    const fetch = stubFetch({
      rand_getTreeInfo: () => ({ next_index: 50, root: '0'.repeat(64), nullifiers: 0 }),
      rand_getCommitments: ([from]) => (from === 0
        ? [{ index: 0, cm: '0a'.repeat(32), height: 1, envelope: { kem_ct: '', to_receiver: '', to_sender: '', body: '' } }]
        : []),
    });
    const { backend, storage } = build({ core, fetch });
    await backend.wallet.create(PASSWORD);
    await backend.sync.scan(() => {});
    assert.equal(storage.local.get('notes').scanned_index, 1, 'the cursor took the core’s word over the page');
  });

  // =============================================================== fix round 5 ====================
  // The reviewer's probes, as tests. Two scripted nodes on DISTINCT URLs, a reply held open and
  // released by hand, and the per-URL RPC log asserted line by line — because the defect is not
  // "the wrong answer" but "the right answer recorded against the wrong node".

  scoped('PROBE: a scan of node A must not mark node B verified when B was saved mid-scan', async () => {
    // The scan runs on the SESSION signal, so it keeps going while the user is on Settings — an
    // ordinary journey. The verdict used to be stamped on whatever URL was current when the scan
    // RETURNED, so B was recorded `ok` without ever being asked an identity question.
    let release;
    const gate = new Promise((r) => { release = r; });
    const fetch = nodeFarm({
      [URL_A]: node({ chainId: 13, genesis: GENESIS, hold: { method: 'rand_getCommitments', gate, value: [] } }),
      [URL_B]: node({ chainId: 14, genesis: 'cc'.repeat(32) }),
    });
    const storage = mapStorage();
    const { backend } = build({ storage, fetch });
    await backend.settings.set({ rpcUrl: URL_A });
    await backend.wallet.create(PASSWORD);

    const scanning = backend.sync.scan(() => {});
    await drain();
    await backend.settings.set({ rpcUrl: URL_B }); // the user saves a new node mid-scan
    release();
    const result = await scanning;

    // The scan of A is still a valid scan of A…
    assert.equal(result.head, 100);
    // …but it says so, so the UI can re-scan against B rather than show A's tip as B's.
    assert.equal(result.staleNode, true, 'the result did not say it came from the node that is no longer current');

    // …and B has been told nothing about itself.
    assert.deepEqual(fetch.callsTo('7401'), [], 'the scan talked to B at all');

    // The probe's payload: the faucet must now ask B who it is, and refuse.
    await assert.rejects(() => backend.faucet.request(), /different chain/);
    assert.deepEqual(
      fetch.callsTo('7401'),
      ['7401:rand_getGenesisHash', '7401:rand_chainId'],
      'the faucet acted on B without asking it anything',
    );
    assert.equal(fetch.log.includes('7401:rand_mint'), false, 'it minted on the chain-14 node');
  });

  scoped('PROBE: the same for rescan', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const fetch = nodeFarm({
      [URL_A]: node({ chainId: 13, genesis: GENESIS, hold: { method: 'rand_getCommitments', gate, value: [] } }),
      [URL_B]: node({ chainId: 14, genesis: 'cc'.repeat(32) }),
    });
    const storage = mapStorage();
    const { backend } = build({ storage, fetch });
    await backend.settings.set({ rpcUrl: URL_A });
    await backend.wallet.create(PASSWORD);

    const rescanning = backend.sync.rescan();
    await drain();
    await backend.settings.set({ rpcUrl: URL_B });
    release();
    await rescanning;

    await assert.rejects(() => backend.faucet.request(), /different chain/);
    assert.equal(fetch.log.includes('7401:rand_mint'), false, 'a rescan of A blessed B');
  });

  scoped('PROBE: a URL change DURING the identity check does not send the mint to the new node', async () => {
    // The gate captured one client at entry; the caller then did its own `await rpcClient()`, which
    // after a URL change returns a different node. Log ended `7400:…, 7400:…, 7401:rand_mint`.
    let release;
    const gate = new Promise((r) => { release = r; });
    const fetch = nodeFarm({
      [URL_A]: node({ chainId: 13, genesis: GENESIS, hold: { method: 'rand_chainId', gate, value: 13 } }),
      [URL_B]: node({ chainId: 14, genesis: 'cc'.repeat(32) }),
    });
    // No prior scan: A is unverified, so the faucet's own gate does the identity round trip — which
    // is exactly the window this probe opens.
    const storage = mapStorage();
    const { backend } = build({ storage, fetch });
    await backend.settings.set({ rpcUrl: URL_A });
    await backend.wallet.create(PASSWORD);

    const minting = backend.faucet.request();
    await drain();
    await backend.settings.set({ rpcUrl: URL_B }); // changes while the identity round trip is open
    release();
    await minting.catch(() => {});

    assert.equal(fetch.log.includes('7401:rand_mint'), false, 'it minted on the node it never verified');
    assert.ok(fetch.log.includes('7400:rand_mint'), 'the mint did not go to the node the gate verified');
  });

  scoped('PROBE: a URL change during the identity check does not price the fee on the new node', async () => {
    let release;
    const gate = new Promise((r) => { release = r; });
    const fetch = nodeFarm({
      [URL_A]: node({ chainId: 13, genesis: GENESIS, hold: { method: 'rand_chainId', gate, value: 13 } }),
      [URL_B]: node({ chainId: 14, genesis: 'cc'.repeat(32) }),
    });
    const storage = mapStorage();
    const { backend } = build({ storage, fetch });
    await backend.settings.set({ rpcUrl: URL_A });
    await backend.wallet.create(PASSWORD);

    const pricing = backend.send.maxSendable({ asset: 0 });
    await drain();
    await backend.settings.set({ rpcUrl: URL_B });
    release();
    await pricing.catch(() => {});

    assert.equal(fetch.log.includes('7401:rand_estimateFee'), false,
      'a chain-14 fee was fetched for chain-13 notes');
    assert.ok(fetch.log.includes('7400:rand_estimateFee'), 'the fee did not come from the verified node');
  });

  // =============================================================== task 1.8 =======================
  // Item B: `scan`/`rescan` used to call `recordVerdict(url, 'ok')` with no fourth argument, so
  // `requireVerifiedChain()`'s cache returned `identity: undefined` for the rest of the session even
  // though the scan that earned the verdict had just checked one. `chainState` is a private closure
  // variable with no getter in the Backend contract, so the only way to see what was recorded
  // without changing production code is `capturingMapWrites` (backend-fixtures.mjs), which watches
  // the `Map.set` that writes it.

  scoped('a scan records the identity it verified, not just the verdict', async () => {
    const storage = mapStorage();
    const { backend } = build({ storage });
    await backend.wallet.create(PASSWORD);

    const writes = await capturingMapWrites(() => backend.sync.scan(() => {}));

    const verdict = writes.find(([, value]) => value && value.state === 'ok');
    assert.ok(verdict, 'no ok verdict was ever recorded');
    assert.ok(verdict[1].identity, 'the verdict recorded no identity — requireVerifiedChain() would hand back identity: undefined');
    assert.equal(verdict[1].identity.chainId, 13);
    assert.equal(verdict[1].identity.genesis, GENESIS);
  });

  scoped('a rescan records the identity it verified too', async () => {
    const storage = mapStorage();
    const { backend } = build({ storage });
    await backend.wallet.create(PASSWORD);
    await backend.sync.scan(() => {});

    const writes = await capturingMapWrites(() => backend.sync.rescan());

    const verdict = writes.find(([, value]) => value && value.state === 'ok');
    assert.ok(verdict, 'no ok verdict was ever recorded');
    assert.ok(verdict[1].identity, 'the rescan\'s verdict recorded no identity');
    assert.equal(verdict[1].identity.chainId, 13);
    assert.equal(verdict[1].identity.genesis, GENESIS);
  });

  scoped('a store that knows only its chain id learns its genesis from a node whose id matches', async () => {
    // What round 3's code persisted. Without this it accepts chain 13 with ANY genesis for ever —
    // and this replaces the coverage deleted in round 4.
    const storage = mapStorage();
    const { backend } = build({ storage });
    await backend.wallet.create(PASSWORD);
    storage.local.set('notes', { ...storage.local.get('notes'), chain_id: 13, genesis: null });

    const answer = await backend.sync.scan(() => {});
    assert.equal(answer.wrongChain, undefined, 'a matching chain id was called a mismatch');
    assert.equal(storage.local.get('notes').genesis, GENESIS, 'the missing half was never learned');

    // …and from then on a different genesis on the same id is caught.
    const other = build({ storage, fetch: chainFetch({ genesis: 'cc'.repeat(32), chainId: 13 }) }).backend;
    assert.ok((await other.sync.scan(() => {})).wrongChain, 'chain 13 with any genesis was accepted');
  });

  scoped('a store that knows only its chain id refuses a node with a different one', async () => {
    const storage = mapStorage();
    const { backend } = build({ storage });
    await backend.wallet.create(PASSWORD);
    storage.local.set('notes', { ...storage.local.get('notes'), chain_id: 13, genesis: null });

    const moved = build({ storage, fetch: chainFetch({ genesis: GENESIS, chainId: 14 }) }).backend;
    const answer = await moved.sync.scan(() => {});
    assert.ok(answer.wrongChain, 'a chain-id-only store accepted another chain');
    assert.equal(answer.wrongChain.got.chainId, 14);
    assert.equal(storage.local.get('notes').genesis, null, 'it adopted the wrong chain’s genesis');
  });

  scoped('a store that knows only its genesis learns its chain id the same way', async () => {
    const storage = mapStorage();
    const { backend } = build({ storage });
    await backend.wallet.create(PASSWORD);
    storage.local.set('notes', { ...storage.local.get('notes'), chain_id: null, genesis: GENESIS });
    await backend.sync.scan(() => {});
    assert.equal(storage.local.get('notes').chain_id, 13);
  });

  scoped('send.send declares the contract signature every shell shares', async () => {
    const { backend } = build();
    await backend.wallet.create(PASSWORD);
    assert.equal(backend.send.send.length, 2, '(req, onPhase, options = {}) — options has a default');
  });

  // =============================================================== task 5.0 =======================
  // Several default endpoints, with failover — held against task 1.6's invariant.
  //
  // The danger in "try the next node when this one fails" is not that it might not work; it is
  // that it might work *too well* and carry an operation onto a host `requireVerifiedChain()`
  // never asked anything. These three cases are the proof that it cannot, driven through the real
  // Backend rather than through `makeRpc` alone: the first shows the failure surfacing instead of
  // rerouting, the second shows the replacement endpoint proving its chain before one leaf of its
  // data is read, and the third shows a wrong-chain replacement refused exactly as cleanly as a
  // single misconfigured node.

  scoped('FAILOVER: an endpoint that dies mid-scan is never silently replaced inside that scan', async () => {
    const farm = nodeFarm({
      [URL_A]: node({ chainId: 13, genesis: GENESIS, height: 100 }),
      [URL_B]: node({ chainId: 13, genesis: GENESIS, height: 200 }),
    });
    // A answers the whole opening of a scan — head, genesis, chain id, bridge state, tree info —
    // and then stops existing, exactly where the scan starts reading the tree.
    const fetch = unreachable(farm, (url, method) => url === URL_A && method === 'rand_getCommitments');
    const storage = mapStorage();
    const { backend } = build({ storage, fetch, core: coreOn([URL_A, URL_B]) });
    await backend.wallet.create(PASSWORD);

    // The scan fails. It does NOT quietly finish on B.
    await assert.rejects(() => backend.sync.scan(() => {}), /cannot reach/);
    assert.deepEqual(farm.callsTo('7401'), [], 'the scan carried on against an endpoint nothing had checked');
    assert.ok(farm.callsTo('7400').includes('7400:rand_getCommitments!'), 'A was never asked for the tree');
    assert.equal(storage.local.get('notes').head, 0, 'a half-finished scan was written to the store');

    // Retried from the top — which is the only way failover happens — the next operation moves to
    // B, and B has to name its chain before it is used for anything at all.
    const again = await backend.sync.scan(() => {});
    assert.equal(again.head, 200, 'the retry did not move to the healthy endpoint');

    const b = farm.callsTo('7401');
    const named = b.indexOf('7401:rand_chainId');
    const genesis = b.indexOf('7401:rand_getGenesisHash');
    const firstData = b.findIndex((line) => /rand_(getCommitments|getNullifiers|getTreeInfo|getBridgeState)$/.test(line));
    assert.equal(named, 0, 'the first thing asked of the new endpoint was not who it is');
    assert.ok(firstData > 0, 'the new endpoint served no data at all');
    assert.ok(genesis >= 0 && genesis < firstData, 'its genesis was never checked before its data was read');
    assert.ok(named < firstData, 'its data was read before it named its chain');
    // And the store adopted B's identity only after that check passed.
    assert.equal(storage.local.get('notes').chain_id, 13);
    assert.equal(storage.local.get('notes').genesis, GENESIS);
  });

  scoped('FAILOVER: a replacement endpoint on the wrong chain is refused, never trusted', async () => {
    // A is gone; B answers and is on chain 14. There is nothing usable, and the wallet says the
    // one thing it actually knows — in the same words, and with the same `definite` flag, as if a
    // single misconfigured node had been the only one configured.
    const farm = nodeFarm({
      [URL_A]: node({ chainId: 13, genesis: GENESIS }),
      [URL_B]: node({ chainId: 14, genesis: 'cc'.repeat(32) }),
    });
    const fetch = unreachable(farm, (url) => url === URL_A);
    const { backend } = build({ storage: mapStorage(), fetch, core: coreOn([URL_A, URL_B]) });
    await backend.wallet.create(PASSWORD);

    await assert.rejects(() => backend.faucet.request(), (err) => {
      assert.match(err.message, /different chain/);
      assert.equal(err.definite, true, 'a wrong chain was reported as something worth retrying');
      assert.equal(err.wrongChain.got.chainId, 14);
      return true;
    });
    assert.equal(farm.log.includes('7401:rand_mint'), false, 'it minted on the chain-14 endpoint');

    // A scan says the same thing in the shape a screen reads, rather than hanging or half-reading.
    const answer = await backend.sync.scan(() => {});
    assert.ok(answer.wrongChain, 'the scan did not say which chain it found');
    assert.equal(answer.wrongChain.got.chainId, 14);
    assert.equal(farm.log.includes('7401:rand_getCommitments'), false, 'it read the chain-14 tree');
  });

  scoped('FAILOVER: a wrong-chain endpoint is stepped over entirely when a healthy one exists', async () => {
    // The cheap pre-use check earning its keep: the user is never shown a refusal at all, because
    // the misconfigured endpoint never becomes the one an operation is pinned to.
    const farm = nodeFarm({
      [URL_A]: node({ chainId: 14, genesis: 'cc'.repeat(32) }),
      [URL_B]: node({ chainId: 13, genesis: GENESIS, height: 150 }),
    });
    const { backend } = build({ storage: mapStorage(), fetch: farm, core: coreOn([URL_A, URL_B]) });
    await backend.wallet.create(PASSWORD);

    const answer = await backend.sync.scan(() => {});
    assert.equal(answer.wrongChain, undefined);
    assert.equal(answer.head, 150);
    assert.deepEqual(farm.callsTo('7400'), ['7400:rand_chainId'], 'the chain-14 endpoint was asked more than who it is');

    const { hash } = await backend.faucet.request();
    assert.ok(hash);
    assert.equal(farm.log.includes('7400:rand_mint'), false);
  });

  scoped('FAILOVER: the default endpoint set is never frozen into storage by an unrelated setting', async () => {
    // `setSettings` writes the whole merged object, so without `rpcUrls` being read-only the very
    // first `settings.set` a wallet ever made — a theme change — would nail that build's endpoint
    // set into storage, where it would win every future merge. None of the three hosts is live
    // yet, so the set is likely to change before launch and no wallet would ever see it.
    const storage = mapStorage();
    const { backend } = build({ storage, core: coreOn([URL_A, URL_B]) });
    assert.deepEqual((await backend.settings.get()).rpcUrls, [URL_A, URL_B]);

    const returned = await backend.settings.set({ theme: 'light' });
    assert.deepEqual(returned.rpcUrls, [URL_A, URL_B], 'settings.set answered without the endpoint set');
    assert.equal(Object.prototype.hasOwnProperty.call(storage.local.get('settings'), 'rpcUrls'), false,
      'a screen changing the theme wrote the endpoint set into storage');

    // The same storage, read by a build that ships a different set: it gets the NEW one.
    const moved = build({ storage, core: coreOn([URL_C]) }).backend;
    const after = await moved.settings.get();
    assert.deepEqual(after.rpcUrls, [URL_C], 'the wallet was stuck on the endpoint set it first saved');
    assert.equal(after.theme, 'light', 'the settings that ARE the user-s were lost with it');

    // Even a caller that passes one explicitly cannot persist it.
    await moved.settings.set({ rpcUrls: [URL_A, URL_B] });
    assert.deepEqual((await moved.settings.get()).rpcUrls, [URL_C]);
    assert.equal(Object.prototype.hasOwnProperty.call(storage.local.get('settings'), 'rpcUrls'), false);
  });

  scoped('FAILOVER: a stale endpoint set already sitting in storage is ignored on READ', async () => {
    // Task 5.0 finding N1: `setSettings` refuses to WRITE `rpcUrls`, and the case above pins that
    // — but the other half is the read. A wallet built before that rule, or one whose storage was
    // written by hand or by a migration, has a set in there already; merged back in it would
    // freeze that build's hosts for ever and no release could move them. None of the three is live
    // yet, so this is the failure that would ship.
    const storage = mapStorage();
    storage.local.set('settings', {
      theme: 'dark', autoLockMin: 5,
      rpcUrls: ['https://rpc-from-an-older-build.example', 'https://another.example'],
    });
    const { backend } = build({ storage, core: coreOn([URL_A, URL_B]) });
    const s = await backend.settings.get();
    assert.deepEqual(s.rpcUrls, [URL_A, URL_B], 'a persisted endpoint set was read back as the wallet-s');
    // …and everything that IS a user setting survived being read past.
    assert.equal(s.theme, 'dark');
    assert.equal(s.autoLockMin, 5);
    // The next write does not carry it back either.
    await backend.settings.set({ theme: 'light' });
    assert.equal(Object.prototype.hasOwnProperty.call(storage.local.get('settings'), 'rpcUrls'), false);
  });

  scoped('the chain id is the core-s, never one a settings write pinned in storage', async () => {
    // `settings.set` writes the whole object back, so every wallet that changed its theme on a
    // chain-14 build had `chainId: 14` saved — and a core moved to chain 16 moved none of them.
    const storage = mapStorage();
    storage.local.set('settings', { theme: 'dark', chainId: 14 });
    const on16 = () => stubCore({ version: () => ({ ...CORE_VERSION, default_chain_id: 16 }) });
    const { backend } = build({ storage, core: on16() });
    const s = await backend.settings.get();
    assert.equal(s.chainId, 16, 'a chain id saved by an older build won over the core');
    assert.equal(s.theme, 'dark');
    await backend.settings.set({ theme: 'light', chainId: 14 });
    assert.equal(Object.prototype.hasOwnProperty.call(storage.local.get('settings'), 'chainId'), false,
      'a settings write persisted the chain id');
    assert.equal((await backend.settings.get()).chainId, 16);
  });

  scoped('FAILOVER: a stored rpc.randprotocol.org is honoured — it IS the default endpoint', async () => {
    // `settings.set` writes the whole object back, defaults included, so every wallet that ever
    // changed its theme has the old single URL persisted. It IS the live default endpoint again
    // today, so the migration drops it only once the default set has moved off it — until then
    // the stored copy and the default are the same host, and the wallet must land on exactly it
    // (never on the dead three-host set that stood in between).
    const storage = mapStorage();
    const { backend } = build({ storage });
    storage.local.set('settings', { theme: 'dark', rpcUrl: 'https://rpc.randprotocol.org' });
    const s = await backend.settings.get();
    assert.equal(s.theme, 'dark', 'the rest of the stored settings were thrown away with it');
    assert.equal(s.rpcUrl, 'https://rpc.randprotocol.org');
    assert.deepEqual(s.rpcUrls, [
      'https://rpc.randprotocol.org',
    ]);

    // A URL the user really did type is still theirs.
    await backend.settings.set({ rpcUrl: URL_A });
    assert.equal((await backend.settings.get()).rpcUrl, URL_A);
  });

  scoped('FAILOVER: the user-s own RPC URL replaces the whole set, and clearing it restores it', async () => {
    const farm = nodeFarm({
      [URL_A]: node({ chainId: 13, genesis: GENESIS, height: 100 }),
      [URL_C]: node({ chainId: 13, genesis: GENESIS, height: 300 }),
    });
    const { backend } = build({ storage: mapStorage(), fetch: farm, core: coreOn([URL_A]) });
    await backend.wallet.create(PASSWORD);
    await backend.settings.set({ rpcUrl: URL_C });

    assert.equal((await backend.sync.scan(() => {})).head, 300);
    assert.deepEqual(farm.callsTo('7400'), [], 'the default set was still being talked to');

    // An override is exactly one node: no probe, and no quiet topping-up with hosts of ours.
    assert.equal(farm.callsTo('7402').includes('7402:rand_chainId'), true);

    await backend.settings.set({ rpcUrl: '' });
    await backend.sync.rescan();
    assert.ok(farm.callsTo('7400').length > 0, 'clearing the override did not go back to the defaults');
  });

  // ---------------------------------------------- address sharing and the memo (spec 2026-09-26) ---

  scoped('wallet.kemAddress and parseAddress: every address kind (fullnode issue #217), the core’s answer', async () => {
    const { backend, core } = build();
    await backend.wallet.create(PASSWORD);
    const r3 = await backend.wallet.kemAddress('x25519-ml-kem-1024');
    assert.deepEqual(r3, { address: `rand3${ADDRESS.slice(5)}`, scheme: 'x25519-ml-kem-1024', prefix: 'rand3', fingerprint: 'STUB-FING-ERPR-INT0' });
    const call = core.calls.filter(([m]) => m === 'kem_address').pop()[1];
    assert.equal(call.scheme, 'x25519-ml-kem-1024');
    assert.equal(typeof call.spend_key, 'string', 'derived from the unlocked spend key');
    assert.equal((await backend.wallet.info()).address, ADDRESS, 'info() is still the rand1 address');
    const parsed = await backend.wallet.parseAddress(r3.address);
    assert.equal(parsed.valid, true);
    assert.equal(parsed.prefix, 'rand3');
    assert.equal(parsed.scheme, 'x25519-ml-kem-1024');
    await assert.rejects(backend.wallet.kemAddress('ml-kem-512'), /not a KEM scheme/);
    await backend.wallet.lock();
    await assert.rejects(backend.wallet.kemAddress('ml-kem-1024'), (err) => !!err);
  });

  scoped('address: fingerprint, parseLink and formatLink are the core’s, over its one call()', async () => {
    const { backend, core } = build();
    await backend.wallet.create(PASSWORD);
    assert.equal(await backend.address.fingerprint(ADDRESS), 'STUB-FING-ERPR-INT0');
    assert.ok(core.calls.some(([m, p]) => m === 'address_fingerprint' && p.address === ADDRESS));
    const link = await backend.address.formatLink({ address: ADDRESS, amount: '1.5', memo: 'hi' });
    assert.equal(link, `randpay:${ADDRESS}?amount=1.5&memo=hi`);
    const blank = core.calls.filter(([m]) => m === 'uri_format').pop()[1];
    assert.deepEqual(blank, { address: ADDRESS, amount: '1.5', memo: 'hi' }, 'an empty field is left out, never sent as ""');
    const parsed = await backend.address.parseLink(link);
    assert.deepEqual(parsed, { address: ADDRESS, amount: '1.5', asset: null, memo: 'hi', fingerprint: 'STUB-FING-ERPR-INT0' });
    await assert.rejects(backend.address.parseLink('bitcoin:x'), /not a randpay: link/);
  });

  scoped('contacts: stored under `contacts` beside the other keys, the CLI’s rules, and gone with a wipe', async () => {
    const { backend, storage } = build();
    await backend.wallet.create(PASSWORD);
    await backend.contacts.add('alice', ADDRESS);
    assert.deepEqual(await backend.contacts.list(), [{ name: 'alice', address: ADDRESS }]);
    assert.deepEqual(storage.local.get('contacts'), { entries: { alice: ADDRESS } });
    assert.equal(await backend.contacts.nameOf(ADDRESS), 'alice');
    await assert.rejects(backend.contacts.add('RandPay:x', `rand1${'z'.repeat(60)}`), /cannot start with rand1, rand2, rand3 or randpay:/);
    await assert.rejects(backend.contacts.add('bob', 'not-an-address'), /not a shielded address/);
    await assert.rejects(backend.contacts.add('alias', ADDRESS), /already saved as alice/);
    await backend.contacts.remove('alice');
    assert.deepEqual(await backend.contacts.list(), []);
    await backend.contacts.add('carol', ADDRESS);
    await backend.wallet.wipe();
    assert.equal(storage.local.get('contacts'), undefined, 'a wipe takes the contacts with it');
  });

  scoped('send.limits reads envelope_bytes from rand_getLimits, and a node without it carries no memo', async () => {
    const memoNode = build({ fetch: stubFetch({ rand_getLimits: () => ({ max_block_bytes: 4194304, envelope_bytes: 1860 }) }) });
    await memoNode.backend.wallet.create(PASSWORD);
    assert.deepEqual(await memoNode.backend.send.limits(), { envelopeBytes: 1860 });

    const legacy = build({ fetch: stubFetch({ rand_getLimits: () => ({ max_block_bytes: 4194304, envelope_bytes: null }) }) });
    await legacy.backend.wallet.create(PASSWORD);
    assert.deepEqual(await legacy.backend.send.limits(), { envelopeBytes: null });

    const old = build(); // the default stub node has no rand_getLimits at all: -32601
    await old.backend.wallet.create(PASSWORD);
    assert.deepEqual(await old.backend.send.limits(), { envelopeBytes: null });
  });

  // Fullnode issue #64: on a chain whose genesis sets no envelope size, a node claiming the memo
  // form is not believed — believing it would have this wallet seal 1 860-byte envelopes among
  // everyone else's 1 348, a permanent public tag on each transaction it sent.
  scoped('send.limits never believes a memo claim on a chain pinned as pre-memo (#64)', async () => {
    // A node on the build's own chain, claiming the memo envelope.
    const on = (chainId) => build({
      core: stubCore({ version: () => ({ ...CORE_VERSION, default_chain_id: chainId }) }),
      fetch: chainFetch({ genesis: GENESIS, chainId }, { rand_getLimits: () => ({ max_block_bytes: 4194304, envelope_bytes: 1860 }) }),
    });
    for (const chainId of [14, 15, 16, 17]) {
      const pinned = on(chainId);
      await pinned.backend.wallet.create(PASSWORD);
      assert.deepEqual(await pinned.backend.send.limits(), { envelopeBytes: null }, `chain ${chainId}`);
    }
    // Chain 18 is cut with envelope_bytes 1860: the claim is taken.
    const memoChain = on(18);
    await memoChain.backend.wallet.create(PASSWORD);
    assert.deepEqual(await memoChain.backend.send.limits(), { envelopeBytes: 1860 });
  });

  scoped('a note’s memo and a sent row’s memo reach sync as `memo`, and a note without one has none', async () => {
    const rows = [
      { index: 0, cm: '0a'.repeat(32), height: 5, envelope: { kem_ct: '', to_receiver: '', to_sender: '', body: '' } },
      { index: 1, cm: '0b'.repeat(32), height: 7, envelope: { kem_ct: '', to_receiver: '', to_sender: '', body: '' } },
    ];
    let served = false;
    const withMemo = {
      index: 1, note: '00'.repeat(112), cm: '0b'.repeat(32), nf: '0c'.repeat(32),
      amount: '2500000000', asset: 0, time: 7, from: '00'.repeat(32), height: 7, spent: false, pending: null, memo: 'rent',
    };
    const without = { ...withMemo, index: 0, cm: '0a'.repeat(32), nf: '0d'.repeat(32), height: 5, memo: null };
    // `from: PK` — the note's creator is this wallet, which is what makes the row Sent (VK-751).
    const sent = { index: 1, amount: '100', asset: 0, height: 7, to_pk: 'ee'.repeat(32), time: 3, memo: 'thanks', from: PK };
    const core = stubCore({
      scan_page: ({ rows: page }) => ({
        received: page.length ? [without, withMemo] : [], sent: page.length ? [sent] : [],
        next_index: page.length ? page[page.length - 1].index + 1 : 0, rows: page.length,
      }),
    });
    const fetch = stubFetch({
      rand_getCommitments: ([from]) => { if (from === 0 && !served) { served = true; return rows; } return []; },
      rand_getBlockByHeight: ([h]) => ({ height: h, timestamp_ms: 1788000000000 }),
    });
    const { backend } = build({ core, fetch });
    await backend.wallet.create(PASSWORD);
    const result = await backend.sync.scan(() => {});
    const byIndex = new Map(result.notes.map((n) => [n.index, n]));
    assert.equal(byIndex.get(1).memo, 'rent');
    assert.equal('memo' in byIndex.get(0), false, 'no memo, no field');
    const ins = result.activity.filter((a) => a.kind === 'in');
    assert.deepEqual(ins.map((a) => a.memo ?? null).sort(), ['rent', null].sort());
    const out = result.activity.find((a) => a.kind === 'out');
    assert.equal(out.memo, 'thanks');
  });

  scoped('VK-751: a planted sent row reaches neither the store nor sync; a constant-creator row is `out-unverified`, never `out`', async () => {
    const rows = [0, 1, 2].map((index) => ({ index, cm: `0${index}`.repeat(32), height: 5, envelope: { kem_ct: '', to_receiver: '', to_sender: '', body: '' } }));
    let served = false;
    const row = (index, from, memo) => ({ index, amount: '4200', asset: 0, height: 5, to_pk: 'ee'.repeat(32), time: 3, memo, from });
    const core = stubCore({
      scan_page: ({ rows: page }) => ({
        received: [],
        // Leaf 0: sealed by a holder of the viewing key (its own pk as creator). Leaf 1: a mint
        // sealed under this wallet's key. Leaf 2: a payment this wallet made.
        sent: page.length ? [row(0, '66'.repeat(32), 'planted'), row(2, PK, 'mine')] : [],
        sent_unverified: page.length ? [row(1, `${Buffer.from('rpl-mint').toString('hex')}${'00'.repeat(24)}`, 'minted')] : [],
        next_index: page.length ? page[page.length - 1].index + 1 : 0, rows: page.length,
      }),
    });
    const fetch = stubFetch({
      rand_getCommitments: ([from]) => { if (from === 0 && !served) { served = true; return rows; } return []; },
      rand_getBlockByHeight: ([h]) => ({ height: h, timestamp_ms: 1788000000000 }),
      rand_getTreeInfo: () => ({ next_index: 3, root: '00'.repeat(32), nullifiers: 0 }),
    });
    const { backend, storage } = build({ core, fetch });
    await backend.wallet.create(PASSWORD);
    const result = await backend.sync.scan(() => {});
    assert.equal(JSON.stringify(storage.local.get('notes')).includes('planted'), false, 'the planted row is in the store');
    assert.equal(JSON.stringify(result).includes('planted'), false, 'the planted row reached the screens');
    assert.deepEqual(result.activity.filter((a) => a.kind === 'out').map((a) => a.memo), ['mine'], 'exactly the wallet\'s own payment is Sent');
    const unverified = result.activity.filter((a) => a.kind === 'out-unverified');
    assert.deepEqual(unverified.map((a) => [a.memo, a.amount, a.block]), [['minted', '4200', 5]]);
    assert.equal(result.activity.some((a) => a.kind === 'pending'), false, 'and it is not mistaken for a submission');
  });
}
