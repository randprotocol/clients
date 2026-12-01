// The send flow (#send, #send/<index>, #sent/<hash>) — task 1.5.
//
// The brief's four Step-1 tests are here, with the amendments applied:
//   * addresses are `rand1…`, not the renamed-away prefix (amendment 1);
//   * they go through the shared `mountApp` helper (as task 1.4's tests do) so a failed assertion
//     cannot leak a mount into the rest of the suite;
//   * their recipient is NOT `rand1qqq…q`. That is `unlockedBackend()`'s *own* address, so the
//     brief's literal fixture would make every one of its tests a self-send, and amendment 3 puts
//     a confirmation in front of those. The self-send path has a test of its own below.
//
// `app.idle()` waits for every tracked backend call, so a test that deliberately holds `send.send`
// open (to look at the proving step) must drive the queue with plain turns instead — the same
// convention screens.test.mjs already follows for a scan that never settles.
import test from 'node:test';
import assert from 'node:assert/strict';
import './dom-env.mjs';
import { registerScreen } from '../app.js';
import { unlockedBackend, NO_SPENDABLE_RAND_TEXT, fakeFingerprint } from './fake-backend.mjs';
import { mountApp } from './helpers.mjs';
import { explainProvingError } from '../screens/send.js';
import { markUnknownOutcome, unknownOutcome, outcomeOf, isAbortError, AFTER_BROADCAST, CANCELLABLE } from '../screens/send/state.js';
import { outcomeOf as withdrawOutcomeOf } from '../screens/withdraw.js';
import { RpcError } from '../engine/rpc.js';
import { UNLISTED_TEXT } from '../lib/assets.js';

const TO = `rand1${'p'.repeat(40)}`;
const OWN = `rand1${'q'.repeat(40)}`; // unlockedBackend()'s own address
const turns = async (n = 3) => { for (let i = 0; i < n; i += 1) await new Promise((r) => setTimeout(r, 0)); };

/** The RAND row, at whatever decimals a test wants to give this chain's native token. */
const randRow = (over = {}) => ({ index: 0, id: 'rand', name: 'Rand', symbol: 'RAND', decimals: 9, balance: '3500000000', pending: '0', ...over });
/** A listed registry token: eight decimals on Rand, exactly as a bridged one is. */
const tokenRow = (over = {}) => ({ index: 1, id: 'z'.repeat(64), idText: `rpl1${'q'.repeat(58)}`, name: 'Shielded USD', symbol: 'zUSD', decimals: 8, balance: '120000000', pending: '0', backings: [{ chain: 2, token: 'ee'.repeat(32), locked: '900000000', decimals: 6 }], ...over });
/** Held, but absent from the node's registry: the decimals are the wallet's guess. */
const unlistedRow = (over = {}) => ({ index: 3, id: 'rpl-3', symbol: 'RPL#3', decimals: 9, balance: '7', pending: '0', unlisted: true, ...over });
const listing = (rows) => ({ assets: { list: async () => rows.map((r) => ({ ...r })) } });

/**
 * `assert.equal(node, null)` is a landmine here: when it *fails*, node's assert builds a diff by
 * inspecting both values, and inspecting a linkedom node graph exhausts the heap — the whole file
 * dies with SIGKILL, no message, pointing at the wrong test. Never let assert inspect a DOM node.
 */
function assertGone(el, what) {
  assert.ok(el === null || el === undefined, `${what} should not be on the page`);
}

/** A screen that hands its render's `ctx` back to the test, for the "never in ctx.state" checks. */
const spied = [];
registerScreen('spy', {
  render: () => '<h1 class="sr-only">Spy</h1>',
  after(ctx) { spied.push(ctx); },
});

/** True if `needle` appears in any string reachable from `value`. */
function reaches(value, needle, seen = new Set()) {
  if (typeof value === 'string') return value.includes(needle);
  if (!value || typeof value !== 'object' || seen.has(value)) return false;
  seen.add(value);
  for (const v of Object.values(value)) if (reaches(v, needle, seen)) return true;
  return false;
}

function submit(root) {
  root.querySelector('form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
}

/** Walks #send → asset picker → details → Review, exactly as the brief's helper does. */
async function review(t, b, { to = TO, amount = '1' } = {}) {
  const { app, root } = await mountApp(t, b, { hash: '#send' });
  await app.idle();
  root.querySelector('[data-asset="0"]').click();
  await app.idle();
  root.querySelector('textarea[name=to]').value = to;
  root.querySelector('input[name=amount]').value = amount;
  submit(root);
  await app.idle();
  return { root, app };
}

/** A backend whose `send.send()` never settles on its own; `ctl` drives it. */
function controlledSend(overrides = {}) {
  const ctl = { calls: 0, phases: [], options: [], emit: null, settle: null, fail: null };
  const b = unlockedBackend({
    ...overrides,
    send: {
      canProve: async () => ({ ok: true }),
      ...(overrides.send || {}),
      send: (_req, onPhase, options) => {
        ctl.calls += 1;
        ctl.options.push(options);
        ctl.emit = (phase) => { ctl.phases.push(phase); onPhase(phase); };
        return new Promise((resolve, reject) => { ctl.settle = resolve; ctl.fail = reject; });
      },
    },
  });
  return { b, ctl };
}

// ------------------------------------------------------------- the brief's Step 1 tests --------

test('a shell that cannot prove shows the reason and no prove button', async (t) => {
  const b = unlockedBackend({ send: { canProve: async () => ({ ok: false, reason: 'Proving needs about 6.2 GB; browsers allow 4 GB.' }) } });
  const { root } = await review(t, b);
  assertGone(root.querySelector('[data-action="prove"]'), 'root.querySelector([data-action="prove"])');
  assert.match(root.textContent, /6\.2 GB/);
});

test('the first send through the RandProtocol prover shows its notice first; read, it is the prove button', async (t) => {
  let notice = true;
  const sends = [];
  const b = unlockedBackend({
    send: {
      canProve: async () => ({ ok: true, via: 'prover', prover: 'default', provers: 4, ...(notice ? { notice: true } : {}) }),
      send: async (req) => { sends.push(req); return { hash: 'ab'.repeat(32), txKey: 'cd'.repeat(32) }; },
    },
    prover: { acknowledgeDefault: () => { notice = false; } },
  });
  const { root, app } = await review(t, b);
  // The notice, not the button: what the prover sees, that it cannot spend, and the way out.
  assertGone(root.querySelector('[data-action="prove"]'), 'the prove button before the notice was read');
  const box = root.querySelector('[data-role="prover-notice"]');
  assert.ok(box, 'the one-time notice');
  assert.match(box.textContent, /viewing key/);
  assert.match(box.textContent, /The RandProtocol provers can read your history/);
  assert.match(box.textContent, /one of the RandProtocol provers \(4 machines operated by RandProtocol; each one that proves a send sees that wallet's viewing key\)/);
  assert.match(box.textContent, /whole history/);
  assert.match(box.textContent, /past and future/);
  assert.match(box.textContent, /cannot spend/);
  const own = root.querySelector('[data-role="use-own-prover"]');
  assert.equal(own.getAttribute('data-go'), 'settings');
  assert.match(own.textContent, /Use my own prover/);

  root.querySelector('[data-action="acknowledge-prover"]').click();
  await app.idle();
  assert.equal(b.calls.filter((c) => c[0] === 'prover.acknowledgeDefault').length, 1);
  assertGone(root.querySelector('[data-role="prover-notice"]'), 'the notice after it was read');
  root.querySelector('[data-action="prove"]').click();
  await app.idle();
  assert.equal(sends.length, 1);
  assert.match(location.hash, /^#sent\//);
});

test('Firefox: the notice asks for data-collection consent inside its click; declined, there is no prover', async (t) => {
  for (const granted of [false, true]) {
    const order = [];
    let notice = true;
    const b = unlockedBackend({
      send: { canProve: async () => ({ ok: true, via: 'prover', prover: 'default', ...(notice ? { notice: true } : {}) }) },
      prover: { acknowledgeDefault: () => { order.push('acknowledge'); notice = false; } },
    });
    b.platform.requestDataCollectionConsent = () => { order.push('request'); return Promise.resolve(granted); };
    const { root, app } = await review(t, b);
    const click = root.querySelector('[data-action="acknowledge-prover"]');
    click.click();
    assert.deepEqual(order, ['request'], 'the permission was not asked synchronously inside the click');
    await app.idle();
    if (!granted) {
      assert.deepEqual(order, ['request'], 'a declined consent was remembered as read');
      assertGone(root.querySelector('[data-action="prove"]'), 'the prove button after a declined consent');
      assertGone(root.querySelector('[data-action="acknowledge-prover"]'), 'the notice after a declined consent');
      assert.match(root.querySelector('[data-role="prover-declined"]').textContent, /Firefox did not allow.*Pair your own prover in Settings/s);
      assert.equal(root.querySelector('[data-role="use-own-prover"]').getAttribute('data-go'), 'settings');
    } else {
      assert.deepEqual(order, ['request', 'acknowledge']);
      assert.ok(root.querySelector('[data-action="prove"]'));
    }
  }
});

test('"Use my own prover" on the notice goes to Settings and sends nothing', async (t) => {
  const b = unlockedBackend({ send: { canProve: async () => ({ ok: true, via: 'prover', prover: 'default', notice: true }) } });
  const { root, app } = await review(t, b);
  root.querySelector('[data-role="use-own-prover"]').click();
  await app.idle();
  assert.match(location.hash, /^#settings/);
  assert.equal(b.calls.filter((c) => c[0] === 'send.send' || c[0] === 'prover.acknowledgeDefault').length, 0);
});

test('the RandProtocol prover not answering is said plainly, with Settings one tap away', async (t) => {
  const reason = 'The RandProtocol prover cannot be reached right now (it did not answer: fetch failed). Try again later, or pair your own prover in Settings.';
  const b = unlockedBackend({ send: { canProve: async () => ({ ok: false, unreachable: true, reason }) } });
  const { root } = await review(t, b);
  assertGone(root.querySelector('[data-action="prove"]'), 'the prove button while the prover is away');
  const box = root.querySelector('[data-role="prover-unreachable"]');
  assert.ok(box);
  assert.match(box.textContent, /cannot be reached/);
  assert.ok(box.textContent.includes(reason));
  assert.doesNotMatch(root.textContent, /import into the desktop app/);
  assert.equal(root.querySelector('[data-role="use-own-prover"]').getAttribute('data-go'), 'settings');
});

test('a busy pool shows the pool\'s busy banner, not "this device cannot prove"', async (t) => {
  const reason = 'The RandProtocol provers are all busy right now; try again in a minute, or pair your own prover in Settings.';
  const b = unlockedBackend({ send: { canProve: async () => ({ ok: false, busy: true, provers: 2, reason }) } });
  const { root } = await review(t, b);
  assertGone(root.querySelector('[data-action="prove"]'), 'the prove button while the pool is busy');
  const box = root.querySelector('[data-role="prover-unreachable"]');
  assert.ok(box, 'no pool banner for a busy pool');
  assert.match(box.textContent, /The RandProtocol provers are busy/);
  assert.ok(box.textContent.includes(reason));
  assert.doesNotMatch(root.textContent, /This device cannot prove the transfer/);
  assert.equal(root.querySelector('[data-role="use-own-prover"]').getAttribute('data-go'), 'settings');
});

test('a shell that can prove walks the phases and lands on sent', async (t) => {
  const phases = [];
  const b = unlockedBackend({
    send: {
      canProve: async () => ({ ok: true }),
      send: async (_req, onPhase) => {
        for (const p of ['selecting', 'witness', 'proving', 'submitting', 'confirming']) { onPhase(p); phases.push(p); }
        return { hash: 'ab'.repeat(32), txKey: 'cd'.repeat(32) };
      },
    },
  });
  const { root, app } = await review(t, b);
  root.querySelector('[data-action="prove"]').click();
  await app.idle();
  assert.equal(phases.length, 5);
  assert.match(location.hash, /^#sent\//);
  assert.ok(root.textContent.length > 0);
});

test('amount above balance is refused before estimate', async (t) => {
  const b = unlockedBackend();
  const { app, root } = await mountApp(t, b, { hash: '#send/0' });
  await app.idle();
  root.querySelector('textarea[name=to]').value = TO;
  root.querySelector('input[name=amount]').value = '999';
  submit(root);
  await app.idle();
  assert.match(root.querySelector('.field-error').textContent, /balance/i);
  assert.equal(b.calls.filter((c) => c[0] === 'send.estimate').length, 0);
});

test('a device that cannot prove shows only the engine\'s reason, never "import into the desktop app"', async (t) => {
  const reason = 'Proving needs about 6.2 GB of free memory; this computer reports 4 GB. Turn the RandProtocol provers on in Settings, or pair your own prover.';
  const b = unlockedBackend({ send: { canProve: async () => ({ ok: false, reason }) } });
  const { root } = await review(t, b);
  assert.match(root.textContent, /This device cannot prove the transfer/);
  assert.ok(root.textContent.includes(reason));
  assert.doesNotMatch(root.textContent, /desktop app/);
});

test('explainProvingError maps wasm OOM', () => {
  assert.match(explainProvingError('RuntimeError: unreachable'), /memory/);
  assert.match(explainProvingError('out of memory'), /memory/);
  assert.match(explainProvingError('failed to allocate'), /memory/);
  assert.match(explainProvingError('RuntimeError: unreachable'), /desktop app/i);
  assert.match(explainProvingError('RuntimeError: unreachable'), /Turn the RandProtocol provers on in Settings, pair your own prover/);
  // Anything else is the node's own words, unchanged.
  assert.equal(explainProvingError('rejected by the mempool'), 'rejected by the mempool');
});

// ------------------------------------------------- chain 14: every listed asset is sendable ---

test('a token send goes through end to end: picker, the token’s own decimals, a RAND fee, phases', async (t) => {
  const phases = [];
  const b = unlockedBackend({
    ...listing([randRow(), tokenRow()]),
    send: {
      canProve: async () => ({ ok: true }),
      send: async (_req, onPhase) => {
        for (const p of ['selecting', 'witness', 'proving', 'submitting', 'confirming']) { onPhase(p); phases.push(p); }
        return { hash: `0x${'ab'.repeat(32)}`, txKey: `tk-${'cd'.repeat(16)}` };
      },
    },
  });
  const { app, root } = await mountApp(t, b, { hash: '#send' });
  await app.idle();

  const token = root.querySelector('[data-asset="1"]');
  assert.ok(token, 'the token is listed');
  assert.equal(token.hasAttribute('aria-disabled'), false, 'chain 14 transfers a token like any other asset');
  token.click();
  await app.idle();

  // 120000000 units of an EIGHT-decimal token is 1.2 — at RAND's nine it would read 0.12.
  assert.match(root.textContent, /Available 1\.2 zUSD/);
  root.querySelector('textarea[name=to]').value = TO;
  root.querySelector('input[name=amount]').value = '0.5';
  submit(root);
  await app.idle();

  const [, est] = b.calls.find((c) => c[0] === 'send.estimate');
  assert.equal(est.asset, 1);
  assert.equal(est.amount, '50000000', 'the amount is parsed with the ASSET’s decimals, not RAND’s');

  // The fee is RAND, said in RAND: 10000 units of a nine-decimal RAND is 0.00001.
  assert.match(root.textContent, /Network fee/);
  assert.match(root.textContent, /0\.00001 RAND/);
  assert.doesNotMatch(root.textContent, /0\.00001 zUSD/, 'the fee is never denominated in the token');

  root.querySelector('[data-action="prove"]').click();
  await app.idle();
  assert.equal(phases.length, 5);
  const [, sent] = b.calls.find((c) => c[0] === 'send.send');
  assert.equal(sent.asset, 1);
  assert.equal(sent.amount, '50000000');
  assert.match(location.hash, /^#sent\//);
});

test('a token’s review has no Total: the amount and the fee are different assets', async (t) => {
  const b = unlockedBackend({ ...listing([randRow(), tokenRow()]), send: { canProve: async () => ({ ok: true }) } });
  const { app, root } = await mountApp(t, b, { hash: '#send/1' });
  await app.idle();
  root.querySelector('textarea[name=to]').value = TO;
  root.querySelector('input[name=amount]').value = '0.5';
  submit(root);
  await app.idle();
  assert.ok(root.querySelector('[data-action="prove"]'), 'the review');
  assert.doesNotMatch(root.textContent, /Total/, '0.5 zUSD + 0.00001 RAND is not a number');
});

test('the network fee’s decimals are READ from the RAND row, never written as 9', async (t) => {
  // A chain whose native token has six decimals. A hard-coded 9 prints this fee a thousand times
  // too small — the whole of 4.5's M8.
  const b = unlockedBackend({
    ...listing([randRow({ decimals: 6, balance: '3500000' }), tokenRow()]),
    send: { canProve: async () => ({ ok: true }) },
  });
  const { app, root } = await mountApp(t, b, { hash: '#send/1' });
  await app.idle();
  root.querySelector('textarea[name=to]').value = TO;
  root.querySelector('input[name=amount]').value = '0.5';
  submit(root);
  await app.idle();
  assert.match(root.textContent, /0\.01 RAND/, '10000 units at the RAND row’s own six decimals');
  assert.doesNotMatch(root.textContent, /0\.00001 RAND/);
});

test('a wallet with no RAND to pay the fee is refused BEFORE review, in the backend’s own words', async (t) => {
  const b = unlockedBackend({ ...listing([randRow({ balance: '0' }), tokenRow()]), send: { canProve: async () => ({ ok: true }) } });
  const { app, root } = await mountApp(t, b, { hash: '#send/1' });
  await app.idle();
  root.querySelector('textarea[name=to]').value = TO;
  root.querySelector('input[name=amount]').value = '0.5';
  submit(root);
  await app.idle();

  assert.ok(root.textContent.includes(NO_SPENDABLE_RAND_TEXT), 'the core’s sentence, unedited');
  assertGone(root.querySelector('[data-action="prove"]'), 'root.querySelector([data-action="prove"])');
  assert.equal(b.calls.filter((c) => c[0] === 'send.send').length, 0, 'and nothing was proved');
  assert.ok(root.querySelector('input[name=amount]'), 'the flow stayed on the form');
});

test('an asset the registry does not list is shown, explained, and not sendable', async (t) => {
  const b = unlockedBackend(listing([randRow(), unlistedRow()]));
  const { app, root } = await mountApp(t, b, { hash: '#send' });
  await app.idle();
  const row = root.querySelector('[data-asset="3"]');
  assert.ok(row, 'it is listed — hiding a balance the wallet really holds would look broken');
  assert.equal(row.getAttribute('aria-disabled'), 'true');
  const describedBy = row.getAttribute('aria-describedby');
  assert.ok(describedBy, 'the reason is tied to the control');
  assert.equal(root.querySelector(`#${describedBy}`).textContent, UNLISTED_TEXT);

  row.click();
  await app.idle();
  assert.ok(root.querySelector('[data-asset="3"]'), 'clicking it does not advance to a form');
  assertGone(root.querySelector('input[name=amount]'), 'root.querySelector(input[name=amount])');
});

test('#send/<n> for an unlisted asset explains instead of ever rendering the form', async (t) => {
  const b = unlockedBackend(listing([randRow(), unlistedRow()]));
  const { app, root } = await mountApp(t, b, { hash: '#send/3' });
  await app.idle();
  assertGone(root.querySelector('form'), 'no send form for an asset whose decimals are a guess');
  assert.ok(root.textContent.includes(UNLISTED_TEXT));
  assert.ok(root.querySelector('[data-go="send/0"]'), 'a way back to sending RAND');
});

test('#send/1 renders the form for a listed token', async (t) => {
  const b = unlockedBackend(listing([randRow(), tokenRow()]));
  const { app, root } = await mountApp(t, b, { hash: '#send/1' });
  await app.idle();
  assert.ok(root.querySelector('textarea[name=to]'), 'straight to the recipient');
  assert.match(root.textContent, /zUSD/);
});

test('#send skips the picker when there is only one asset to list', async (t) => {
  const b = unlockedBackend({ assets: { list: async () => [{ index: 0, id: 'rand', name: 'Rand', symbol: 'RAND', decimals: 9, balance: '3500000000', pending: '0' }] } });
  const { app, root } = await mountApp(t, b, { hash: '#send' });
  await app.idle();
  assertGone(root.querySelector('[data-asset="0"]'), 'no picker to step through');
  assert.ok(root.querySelector('textarea[name=to]'), 'straight to the recipient');
});

// --------------------------------------------- task 14: `#send?uri=<link>` opens pre-filled ----
// The shell (a Tauri `randpay:` open, the web wallet's registered protocol handler) forwards the
// raw link string, never parses it: `#send?uri=<encoded randpay: link>` lands on the send screen
// with the recipient field already holding the link's own text, resolved the one way any
// recipient is (`core.call('uri_parse')`, reached through the same `takeRecipient` a paste or a
// scan goes through).

test('#send?uri=<link> lands on the send screen with the recipient filled', async (t) => {
  const b = unlockedBackend(listing([randRow()]));
  const link = `randpay:${TO}?amount=2`;
  const { app, root } = await mountApp(t, b, { hash: `#send?uri=${encodeURIComponent(link)}` });
  await app.idle();
  assertGone(root.querySelector('[data-asset="0"]'), 'the recipient is already known — no picker');
  assert.equal(root.querySelector('textarea[name=to]').value, link);
  assert.match(root.querySelector('[data-role="to-link"]').textContent, /Payment link/);
  assert.equal(root.querySelector('input[name=amount]').value, '2');
});

test('#send?uri=<link> replaces whatever the recipient field already held', async (t) => {
  const b = unlockedBackend(listing([randRow()]));
  const { app, root } = await mountApp(t, b, { hash: '#send/0' });
  await app.idle();
  root.querySelector('textarea[name=to]').value = 'partial-typing';
  const link = `randpay:${TO}`;
  await app.go(`send?uri=${encodeURIComponent(link)}`);
  await app.idle();
  assert.equal(root.querySelector('textarea[name=to]').value, link);
});

test('#send?uri= with an address that does not parse shows the same reason a paste would', async (t) => {
  const b = unlockedBackend(listing([randRow()]));
  const { app, root } = await mountApp(t, b, { hash: `#send?uri=${encodeURIComponent('randpay:not-an-address')}` });
  await app.idle();
  const field = root.querySelector('textarea[name=to]').closest('.field');
  assert.ok(field.classList.contains('invalid'));
});

// ----------------------------------------------------- amendment 3: recipient validation ------

test('an invalid recipient shows the backend’s own reason inline', async (t) => {
  const b = unlockedBackend();
  const { app, root } = await mountApp(t, b, { hash: '#send/0' });
  await app.idle();
  // `rand1`-prefixed, so it is read as an address (spec 2026-09-26 §3.1's order: address, link,
  // contact name) and the backend's own reason is what comes back. Anything without the prefix is
  // a contact name now, refused with the three-way sentence (tested below).
  root.querySelector('textarea[name=to]').value = 'rand1-not-an-address';
  root.querySelector('input[name=amount]').value = '1';
  submit(root);
  await app.idle();
  const field = root.querySelector('textarea[name=to]').closest('.field');
  assert.ok(field.classList.contains('invalid'));
  assert.match(field.querySelector('.field-error').textContent, /not a rand1 address/);
  assert.equal(root.querySelector('textarea[name=to]').getAttribute('aria-invalid'), 'true');
});

test('a self-send asks once and then goes through', async (t) => {
  const b = unlockedBackend({ send: { canProve: async () => ({ ok: true }) } });
  const { app, root } = await mountApp(t, b, { hash: '#send/0' });
  await app.idle();
  root.querySelector('textarea[name=to]').value = OWN;
  root.querySelector('input[name=amount]').value = '1';
  submit(root);
  await app.idle();

  const dialog = root.querySelector('[role="dialog"]');
  assert.ok(dialog, 'a self-send is confirmed, not refused');
  assert.match(dialog.textContent, /Send to yourself\? This consolidates your notes\./);
  assertGone(root.querySelector('[data-action="prove"]'), 'and it has not reached review yet');

  dialog.querySelector('[data-role="confirm"]').click();
  await app.idle();
  assert.ok(root.querySelector('[data-action="prove"]'), 'confirming lands on review');
});

// ---------------------------------------------------------- amendment 4: amounts, BigInt ------

const AMOUNT_CASES = [
  { name: 'an empty amount', value: '', expect: /amount/i },
  { name: 'zero', value: '0', expect: /greater than zero/i },
  { name: 'more fractional digits than the asset has', value: '1.0000000001', expect: /decimal places/i },
  { name: 'more than the balance', value: '999', expect: /balance/i },
];

for (const { name, value, expect } of AMOUNT_CASES) {
  test(`${name} is refused locally, with no backend call`, async (t) => {
    const b = unlockedBackend();
    const { app, root } = await mountApp(t, b, { hash: '#send/0' });
    await app.idle();
    root.querySelector('textarea[name=to]').value = TO;
    root.querySelector('input[name=amount]').value = value;
    submit(root);
    await app.idle();
    assert.match(root.querySelector('.field-error').textContent, expect);
    assert.equal(b.calls.filter((c) => c[0] === 'send.estimate').length, 0);
    assertGone(root.querySelector('[data-action="prove"]'), 'root.querySelector([data-action="prove"])');
  });
}

test('the whole balance is refused once the fee is known', async (t) => {
  // 3.5 RAND exactly, with a 0.00001 RAND fee on top, is more than the wallet holds. That needs
  // the estimate, so it is the one amount check that is allowed to reach the backend first.
  const b = unlockedBackend();
  const { app, root } = await mountApp(t, b, { hash: '#send/0' });
  await app.idle();
  root.querySelector('textarea[name=to]').value = TO;
  root.querySelector('input[name=amount]').value = '3.5';
  submit(root);
  await app.idle();
  assert.equal(b.calls.filter((c) => c[0] === 'send.estimate').length, 1);
  assert.match(root.querySelector('.field-error').textContent, /fee/i);
  assertGone(root.querySelector('[data-action="prove"]'), 'root.querySelector([data-action="prove"])');
});

test('Max fills the balance minus the fee', async (t) => {
  const b = unlockedBackend();
  const { app, root } = await mountApp(t, b, { hash: '#send/0' });
  await app.idle();
  root.querySelector('textarea[name=to]').value = TO;
  root.querySelector('[data-role="max"]').click();
  await app.idle();
  // balance 3.5 RAND − fee 0.00001 RAND. Which backend call told us the fee is the subject of the
  // two `Max …` tests in the fix-round section below; here it only has to be right.
  assert.equal(root.querySelector('input[name=amount]').value, '3.49999');
  assert.equal(b.calls.filter((c) => c[0] === 'send.maxSendable' || c[0] === 'send.estimate').length, 1);
});

test('a "needs more than two notes" estimate is surfaced verbatim', async (t) => {
  const message = 'This send needs 3 notes; a transfer spends exactly 2. Consolidate first by sending to yourself.';
  const b = unlockedBackend({ send: { estimate: async () => { throw new Error(message); } } });
  const { app, root } = await mountApp(t, b, { hash: '#send/0' });
  await app.idle();
  root.querySelector('textarea[name=to]').value = TO;
  root.querySelector('input[name=amount]').value = '1';
  submit(root);
  await app.idle();
  assert.ok(root.textContent.includes(message), 'the backend’s own words, unedited');
  assertGone(root.querySelector('[data-action="prove"]'), 'root.querySelector([data-action="prove"])');
});

// -------------------------------------------------------------- amendment 5: the review -------

test('review shows the fee, the total, the change and one proof', async (t) => {
  const b = unlockedBackend({ send: { canProve: async () => ({ ok: true }), estimate: async () => ({ fee: '10000', inputs: 2, change: '1499990000', proofs: 1 }) } });
  const { root } = await review(t, b);
  const text = root.textContent;
  assert.match(text, /Network fee/);
  assert.match(text, /Total/);
  assert.match(text, /Change/);
  assert.match(text, /1 proof/);
  assert.match(text, /about 2 minutes/i);
  // The full address is available behind a control, not printed in the middle of the summary.
  assert.ok(root.querySelector('[data-role="expand-to"]'));
  assert.ok(root.querySelector('[data-role="to-full"]').hasAttribute('hidden'));
  root.querySelector('[data-role="expand-to"]').click();
  assert.equal(root.querySelector('[data-role="to-full"]').hasAttribute('hidden'), false);
  assert.ok(root.querySelector('[data-role="to-full"]').textContent.includes(TO));
});

test('review never estimates by simulating a send', async (t) => {
  const b = unlockedBackend({ send: { canProve: async () => ({ ok: true }) } });
  const { root } = await review(t, b);
  assert.ok(root.querySelector('[data-action="prove"]'));
  assert.equal(b.calls.filter((c) => c[0] === 'send.send').length, 0);
});

// ------------------------------------------------------------- amendment 6: proving -----------

test('proving shows a labelled progressbar, the phase and an elapsed timer', async (t) => {
  const { b, ctl } = controlledSend();
  const { root, app } = await review(t, b);
  root.querySelector('[data-action="prove"]').click();
  await turns();

  const ring = root.querySelector('.ring[role="progressbar"]');
  assert.ok(ring, 'the proving ring is a progressbar');
  assert.equal(ring.hasAttribute('aria-valuenow'), false, 'indeterminate');
  assert.equal(root.querySelector('[data-role="elapsed"]').textContent, '00:00');
  assert.match(root.textContent, /Keep this window open/i);

  ctl.emit('witness');
  await turns();
  assert.match(root.querySelector('[data-role="phase"]').textContent, /witness/i);
  assert.match(ring.getAttribute('aria-label'), /witness/i);

  // Cancel is offered right up to the moment the transaction is handed to the node, and not after.
  assert.ok(root.querySelector('[data-role="cancel"]'));
  ctl.emit('submitting');
  await turns();
  assertGone(root.querySelector('[data-role="cancel"]'), 'root.querySelector([data-role="cancel"])');
  assert.ok(app);
});

test('send.send is given a session-linked AbortSignal as its third argument', async (t) => {
  const { b, ctl } = controlledSend();
  const { root, app } = await review(t, b);
  root.querySelector('[data-action="prove"]').click();
  await turns();
  const signal = ctl.options[0] && ctl.options[0].signal;
  assert.ok(signal, 'send.send(req, onPhase, { signal })');
  assert.equal(signal.aborted, false);
  root.querySelector('.sidebar [data-action="lock"], .tabbar [data-action="lock"]').click();
  await turns();
  assert.equal(signal.aborted, true, 'locking the wallet aborts the proof');
  assert.ok(app);
});

test('leaving the proving screen does not cancel the proof, and coming back re-attaches', async (t) => {
  const { b, ctl } = controlledSend();
  const { root, app } = await review(t, b);
  root.querySelector('[data-action="prove"]').click();
  await turns();
  ctl.emit('proving');
  await turns();

  await app.go('#home');
  await turns();
  assert.equal(ctl.options[0].signal.aborted, false, 'the proof is still running');
  assert.equal(ctl.calls, 1);

  // The shell carries a chip back to it while it runs.
  const chip = root.querySelector('[data-role="pinned"] .chip');
  assert.ok(chip, 'a Proving… chip is pinned in the nav');
  assert.match(chip.textContent, /Proving/);
  assert.match(chip.textContent, /\d\d:\d\d/);
  assert.equal(chip.getAttribute('data-go'), 'send');

  await app.go('#send');
  await turns();
  assert.ok(root.querySelector('.ring[role="progressbar"]'), 're-attached to the running proof');
  assert.equal(ctl.calls, 1, 'and did not start a second one');
  assert.match(root.querySelector('[data-role="phase"]').textContent, /prov/i);
});

test('a second send cannot be started while one is in flight', async (t) => {
  const { b, ctl } = controlledSend();
  const { root, app } = await review(t, b);
  root.querySelector('[data-action="prove"]').click();
  await turns();
  assert.equal(ctl.calls, 1);

  await app.go('#send/0');
  await turns();
  // Whatever the user asks for, #send shows the proof that is already running.
  assert.ok(root.querySelector('.ring[role="progressbar"]'));
  assertGone(root.querySelector('form'), 'root.querySelector(form)');
  assert.equal(ctl.calls, 1);
});

test('the proving timer stops when the screen is left', async (t) => {
  const { b, ctl } = controlledSend();
  const { root, app } = await review(t, b);
  root.querySelector('[data-action="prove"]').click();
  await turns();
  const elapsedEl = root.querySelector('[data-role="elapsed"]');
  assert.equal(elapsedEl.textContent, '00:00');

  await app.go('#home');
  await turns();
  // `elapsedEl` is detached now. A timer the screen forgot to clear would still be writing to it.
  await new Promise((r) => setTimeout(r, 1300));
  assert.equal(elapsedEl.textContent, '00:00', 'the screen’s interval was cleared on cleanup');
  assert.ok(ctl);
});

test('a failed proof explains itself and Retry comes back to review with the form intact', async (t) => {
  const { b, ctl } = controlledSend();
  const { root, app } = await review(t, b, { amount: '1.25' });
  root.querySelector('[data-action="prove"]').click();
  await turns();
  ctl.fail(new Error('RuntimeError: unreachable'));
  await turns();

  const banner = root.querySelector('.banner.negative');
  assert.ok(banner);
  assert.match(banner.textContent, /memory/i);
  assert.match(banner.textContent, /desktop app/i);

  root.querySelector('[data-role="retry"]').click();
  await turns();
  assert.ok(root.querySelector('[data-action="prove"]'), 'back on review');
  assert.match(root.textContent, /1\.25/, 'with the amount still there');

  await app.go('#send');
  await turns();
  const to = root.querySelector('textarea[name=to]') || root.querySelector('[data-role="to-full"]');
  assert.ok(to, 'and the draft still reachable');
});

// ----------------------------------------------------------------- amendment 7: #sent ---------

test('#sent shows the amount, the recipient and the key behind hold-to-reveal', async (t) => {
  const txKey = `tk-${'cd'.repeat(16)}`;
  const hash = `0x${'ab'.repeat(32)}`;
  const b = unlockedBackend({ send: { canProve: async () => ({ ok: true }), send: async () => ({ hash, txKey }) } });
  const { root, app } = await review(t, b, { amount: '1.5' });
  root.querySelector('[data-action="prove"]').click();
  await app.idle();

  assert.equal(location.hash, `#sent/${hash}`);
  assert.match(root.textContent, /1\.5/);
  assert.ok(root.innerHTML.includes(TO.slice(0, 12)), 'the recipient is shown');
  assert.ok(root.querySelector('[data-role="hold"]'), 'the key is behind a hold-to-reveal');
  assert.ok(!root.textContent.includes(txKey), 'and is not on screen until it is revealed');
  assert.ok(root.querySelector('[data-role="explorer"]'), 'with an explorer link');
  assert.ok(root.querySelector('[data-go="home"]'), 'and a way home');
});

test('the transaction key never reaches an attribute, ctx.state, the hash or storage', async (t) => {
  const txKey = `tk-${'ef'.repeat(16)}`;
  const hash = `0x${'ab'.repeat(32)}`;
  const b = unlockedBackend({ send: { canProve: async () => ({ ok: true }), send: async () => ({ hash, txKey }) } });
  const { root, app } = await review(t, b);
  root.querySelector('[data-action="prove"]').click();
  await app.idle();

  const attributes = () => [...root.querySelectorAll('*')]
    .flatMap((el) => [...el.attributes].map((a) => `${a.name}=${a.value}`)).join(' ');
  assert.ok(!attributes().includes(txKey));
  assert.ok(!location.hash.includes(txKey));

  // Reveal: the key is written to one text node and nowhere else.
  const hold = root.querySelector('[data-role="hold"]');
  hold.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
  await new Promise((r) => setTimeout(r, 750));
  assert.ok(root.textContent.includes(txKey), 'revealed');
  assert.ok(!attributes().includes(txKey), 'still not in any attribute');
  assert.ok(!location.hash.includes(txKey));

  root.querySelector('[data-role="copy-key"]').click();
  await app.idle();
  assert.deepEqual(b.calls.filter((c) => c[0] === 'platform.copy').at(-1), ['platform.copy', txKey]);

  spied.length = 0;
  await app.go('#spy');
  await app.idle();
  assert.equal(reaches(spied[0].state, txKey), false, 'the key was never put on ctx.state');
});

test('#sent copies the whole transaction hash, not the shortened one shown', async (t) => {
  const hash = `0x${'ab'.repeat(32)}`;
  const b = unlockedBackend({ send: { canProve: async () => ({ ok: true }), send: async () => ({ hash, txKey: `tk-${'ef'.repeat(16)}` }) } });
  const { root, app } = await review(t, b);
  root.querySelector('[data-action="prove"]').click();
  await app.idle();
  const btn = root.querySelector('[data-role="copy-hash"]');
  assert.ok(btn, 'a copy button beside the transaction hash');
  btn.click();
  await app.idle();
  assert.deepEqual(b.calls.filter((c) => c[0] === 'platform.copy').at(-1), ['platform.copy', hash]);
});

test('#sent reached cold (a reload) shows the hash and a link, and no key', async (t) => {
  const hash = `0x${'ab'.repeat(32)}`;
  const { app, root } = await mountApp(t, unlockedBackend(), { hash: `#sent/${hash}` });
  await app.idle();
  assertGone(root.querySelector('[data-role="hold"]'), 'no key to reveal');
  assert.ok(root.textContent.includes(hash.slice(0, 10)));
  assert.ok(root.querySelector(`[data-go="tx/${hash}"]`), 'a link to the transaction instead');
});

// ------------------------------------------------------------------------ accessibility -------

test('every step has one page title, an announced step indicator and a big enough primary action', async (t) => {
  const { app, root } = await mountApp(t, unlockedBackend(), { hash: '#send' });
  await app.idle();
  assert.equal(root.querySelectorAll('main h1, .app h1').length <= 1, true);
  const indicator = root.querySelector('[data-role="step-indicator"]');
  assert.ok(indicator);
  assert.equal(indicator.getAttribute('aria-live'), 'polite');
  assert.match(indicator.textContent, /Step 1 of 3/);

  root.querySelector('[data-asset="0"]').click();
  await app.idle();
  assert.match(root.querySelector('[data-role="step-indicator"]').textContent, /Step 2 of 3/);
  assert.ok(document.activeElement && document.activeElement.tagName === 'H2', 'focus moved to the step heading');
});

// =============================================================== fix round 1 ====================

// ---- 1. a failure's meaning depends on the phase it happened in --------------------------------

const BEFORE_SUBMIT = ['selecting', 'witness', 'proving'];
const AFTER_SUBMIT = ['submitting', 'confirming'];

for (const phase of BEFORE_SUBMIT) {
  test(`a failure during '${phase}' says the transfer was not sent, and offers a retry`, async (t) => {
    const { b, ctl } = controlledSend();
    const { root, app } = await review(t, b);
    root.querySelector('[data-action="prove"]').click();
    await turns();
    ctl.emit(phase);
    await turns();
    ctl.fail(new Error('the prover gave up'));
    await turns();

    assert.match(root.textContent, /was not sent/i);
    assert.ok(root.querySelector('[data-role="retry"]'), 'nothing was broadcast, so a retry is safe');
    assertGone(root.querySelector('[data-role="check-activity"]'), 'root.querySelector([data-role="check-activity"])');
    assert.ok(app);
  });
}

for (const phase of AFTER_SUBMIT) {
  test(`a failure during '${phase}' says the outcome is unknown and never invites a resend`, async (t) => {
    const { b, ctl } = controlledSend();
    const { root, app } = await review(t, b);
    root.querySelector('[data-action="prove"]').click();
    await turns();
    ctl.emit(phase);
    await turns();
    ctl.fail(new Error('the socket dropped'));
    await turns();

    assert.match(root.textContent, /We couldn.t confirm this transfer/i);
    assert.match(root.textContent, /may already have been sent/i);
    assert.match(root.textContent, /sending twice would pay twice/i);
    assert.ok(root.querySelector('[data-role="check-activity"]'), 'the way out is Activity');
    assertGone(root.querySelector('[data-action="prove"]'), 'no way to prove again');
    assertGone(root.querySelector('[data-role="retry"]'), 'and no way back to review');
    assertGone(root.querySelector('[data-role="edit"]'), 'root.querySelector([data-role="edit"])');
    assert.ok(app);
  });
}

test('a rejection the backend calls definite is a plain failure, whatever the phase', async (t) => {
  const { b, ctl } = controlledSend();
  const { root } = await review(t, b);
  root.querySelector('[data-action="prove"]').click();
  await turns();
  ctl.emit('submitting');
  await turns();
  const err = new Error('the node refused it: fee below the floor');
  err.definite = true; // the node answered, so we know it did not land
  ctl.fail(err);
  await turns();

  assert.match(root.textContent, /was not sent/i);
  assert.match(root.textContent, /fee below the floor/);
  assert.ok(root.querySelector('[data-role="retry"]'));
  assertGone(root.querySelector('[data-role="check-activity"]'), 'root.querySelector([data-role="check-activity"])');
});

test('the unknown screen links to the explorer only for a well-formed hash', async (t) => {
  const good = `0x${'ab'.repeat(32)}`;
  for (const [hash, expected] of [[good, true], ['javascript:alert(1)', false], ['nope', false], [undefined, false]]) {
    const { b, ctl } = controlledSend();
    const { root } = await review(t, b);
    root.querySelector('[data-action="prove"]').click();
    await turns();
    ctl.emit('submitting');
    await turns();
    const err = new Error('timed out waiting for the node');
    if (hash !== undefined) err.hash = hash;
    ctl.fail(err);
    await turns();
    const link = root.querySelector('[data-role="explorer-unknown"]');
    assert.equal(!!link, expected, `hash ${String(hash)}`);
    if (!expected && hash) assert.ok(!root.innerHTML.includes(hash), 'and the bad hash is not printed');
  }
});

test('Check Activity syncs, then lands on #activity', async (t) => {
  const { b, ctl } = controlledSend();
  const { root, app } = await review(t, b);
  root.querySelector('[data-action="prove"]').click();
  await turns();
  ctl.emit('confirming');
  await turns();
  ctl.fail(new Error('timed out'));
  await turns();

  const scansBefore = b.calls.filter((c) => c[0] === 'sync.scan').length;
  root.querySelector('[data-role="check-activity"]').click();
  await turns(6);
  assert.ok(b.calls.filter((c) => c[0] === 'sync.scan').length > scansBefore, 'it re-scans first');
  assert.equal(location.hash, '#activity');
  assert.ok(app);
});

test('after an unknown outcome, review warns and gates Prove until a sync has finished', async (t) => {
  // A scan that never settles, so the gate cannot lift on its own.
  const { b, ctl } = controlledSend({ sync: { scan: () => new Promise(() => {}) } });
  const { root, app } = await review(t, b);
  root.querySelector('[data-action="prove"]').click();
  await turns();
  ctl.emit('submitting');
  await turns();
  ctl.fail(new Error('timed out'));
  await turns();
  root.querySelector('[data-role="check-activity"]').click();
  await turns();

  await app.go('#send');
  await turns();
  assert.ok(root.querySelector('[data-role="unknown-notice"]'), 'the warning stands on the form');
  submit(root);
  await turns(6);

  const notice = root.querySelector('[data-role="unknown-notice"]');
  assert.ok(notice, 'and above the review');
  assert.match(notice.textContent, /outcome is unknown/i);
  const prove = root.querySelector('[data-action="prove"]');
  assert.ok(prove);
  assert.equal(prove.disabled, true, 'proving is gated');
  const gate = root.querySelector('input[name="checked-activity"]');
  assert.ok(gate);
  assert.match(gate.closest('label').textContent, /I checked — it did not go through/);

  gate.checked = true;
  gate.dispatchEvent(new Event('change', { bubbles: true }));
  assert.equal(root.querySelector('[data-action="prove"]').disabled, false);
});

test('a completed sync lifts the unknown-outcome gate', async (t) => {
  const { b, ctl } = controlledSend();
  const { root, app } = await review(t, b);
  root.querySelector('[data-action="prove"]').click();
  await turns();
  ctl.emit('submitting');
  await turns();
  ctl.fail(new Error('timed out'));
  await turns();
  root.querySelector('[data-role="check-activity"]').click();
  await turns(6); // the fake's scan resolves

  await app.go('#send');
  await turns();
  submit(root);
  await turns(6);
  // Per the controller's ruling: the notice goes with the gate. Once a scan that started after the
  // failure has finished, the user has had their chance to look, and the wallet stops nagging.
  assertGone(root.querySelector('[data-role="unknown-notice"]'), 'the notice');
  assertGone(root.querySelector('input[name="checked-activity"]'), 'the gate');
  assert.equal(root.querySelector('[data-action="prove"]').disabled, false);
});

// ---- 4. a send that finishes while the user is elsewhere ---------------------------------------

test('a send that completes off-screen leaves no key reachable from ctx.state, and says so', async (t) => {
  const txKey = `tk-${'9a'.repeat(16)}`;
  const hash = `0x${'ab'.repeat(32)}`;
  const { b, ctl } = controlledSend();
  const { root, app } = await review(t, b);
  root.querySelector('[data-action="prove"]').click();
  await turns();
  await app.go('#home');
  await turns();

  ctl.settle({ hash, txKey });
  await turns();

  const chip = root.querySelector('[data-role="pinned"] .chip');
  assert.ok(chip, 'the user is told, without being yanked off the screen they were on');
  assert.match(chip.textContent, /Sent/);
  assert.equal(chip.getAttribute('data-go'), `sent/${hash}`);

  spied.length = 0;
  await app.go('#spy');
  await app.idle();
  const state = spied[0].state;
  assert.equal(reaches(state, txKey), false, 'not in ctx.state');
  assert.ok(state.send, 'the finished send is still recorded');
  const settled = await state.send.promise;
  assert.deepEqual(settled, { hash }, 'and its promise fulfils to the hash alone');
  assert.equal(reaches(settled, txKey), false);
});

test('a malformed hash from the backend goes to activity, not to #sent/<junk>', async (t) => {
  const b = unlockedBackend({
    send: { canProve: async () => ({ ok: true }), send: async () => ({ hash: 'javascript:alert(1)', txKey: 'tk-x' }) },
  });
  const { root, app } = await review(t, b);
  root.querySelector('[data-action="prove"]').click();
  await app.idle();
  assert.equal(location.hash, '#activity');
  assert.ok(!location.hash.includes('javascript'));
  assert.ok(app && root);
});

// ---- 6. Max ------------------------------------------------------------------------------------

test('Max uses send.maxSendable when the backend offers one', async (t) => {
  const b = unlockedBackend();
  const { app, root } = await mountApp(t, b, { hash: '#send/0' });
  await app.idle();
  root.querySelector('textarea[name=to]').value = TO;
  root.querySelector('[data-role="max"]').click();
  await app.idle();
  assert.equal(root.querySelector('input[name=amount]').value, '3.49999');
  assert.equal(b.calls.filter((c) => c[0] === 'send.maxSendable').length, 1);
  assert.equal(b.calls.filter((c) => c[0] === 'send.estimate').length, 0, 'no whole-balance estimate');
});

test('Max falls back to a one-unit estimate where the backend has no maxSendable', async (t) => {
  const b = unlockedBackend();
  delete b.send.maxSendable;
  const { app, root } = await mountApp(t, b, { hash: '#send/0' });
  await app.idle();
  root.querySelector('textarea[name=to]').value = TO;
  root.querySelector('[data-role="max"]').click();
  await app.idle();
  assert.equal(root.querySelector('input[name=amount]').value, '3.49999');
  const estimates = b.calls.filter((c) => c[0] === 'send.estimate');
  assert.equal(estimates.length, 1);
  assert.equal(estimates[0][1].amount, '1', 'a one-unit probe, not the whole balance');
});

test('Max on a token fills the WHOLE balance — the fee is RAND out of the other half of the bundle', async (t) => {
  const b = unlockedBackend(listing([randRow(), tokenRow()]));
  const { app, root } = await mountApp(t, b, { hash: '#send/1' });
  await app.idle();
  root.querySelector('textarea[name=to]').value = TO;
  root.querySelector('[data-role="max"]').click();
  await app.idle();
  assert.equal(root.querySelector('input[name=amount]').value, '1.2', 'no fee is subtracted from a token');
  const [, asked] = b.calls.find((c) => c[0] === 'send.maxSendable');
  assert.equal(asked.asset, 1, 'the backend is asked about THIS asset; spendability is never computed here');
});

test('Max on a token with no RAND for the fee shows the backend’s reason, not a bare zero', async (t) => {
  const b = unlockedBackend(listing([randRow({ balance: '0' }), tokenRow()]));
  const { app, root } = await mountApp(t, b, { hash: '#send/1' });
  await app.idle();
  root.querySelector('textarea[name=to]').value = TO;
  root.querySelector('[data-role="max"]').click();
  await app.idle();
  assert.ok(root.textContent.includes(NO_SPENDABLE_RAND_TEXT));
  assert.notEqual(root.querySelector('input[name=amount]').value, '0');
});

test('Max on a token with SOME RAND, but not the fee, gets the fee’s own sentence', async (t) => {
  // The window between "no RAND at all" and "enough": `select_rand_fee` refuses differently
  // there ("the RAND fee: insufficient balance: have … RAND, need … RAND"), and the screen shows
  // whichever sentence the backend wrote — so the fake must say the one the core would.
  const b = unlockedBackend(listing([randRow({ balance: '5000' }), tokenRow()]));
  const { app, root } = await mountApp(t, b, { hash: '#send/1' });
  await app.idle();
  root.querySelector('textarea[name=to]').value = TO;
  root.querySelector('[data-role="max"]').click();
  await app.idle();
  assert.match(root.textContent, /the RAND fee: insufficient balance: have 0\.000005 RAND, need 0\.00001 RAND/);
  assert.notEqual(root.querySelector('input[name=amount]').value, '0');
});

test('Max on a token without maxSendable still does not subtract the RAND fee', async (t) => {
  const b = unlockedBackend(listing([randRow(), tokenRow()]));
  delete b.send.maxSendable;
  const { app, root } = await mountApp(t, b, { hash: '#send/1' });
  await app.idle();
  root.querySelector('textarea[name=to]').value = TO;
  root.querySelector('[data-role="max"]').click();
  await app.idle();
  assert.equal(root.querySelector('input[name=amount]').value, '1.2');
});

test('Max explains itself when the balance does not cover the fee', async (t) => {
  const b = unlockedBackend({
    assets: { list: async () => [{ index: 0, id: 'rand', name: 'Rand', symbol: 'RAND', decimals: 9, balance: '5000', pending: '0' }] },
    // 5000 units of RAND against a 10000-unit fee: there is nothing sendable.
    send: { maxSendable: async () => ({ amount: '0', fee: '10000' }) },
  });
  const { app, root } = await mountApp(t, b, { hash: '#send/0' });
  await app.idle();
  const amount = root.querySelector('input[name=amount]');
  amount.value = '0.000001';
  root.querySelector('textarea[name=to]').value = TO;
  root.querySelector('[data-role="max"]').click();
  await app.idle();
  assert.match(root.querySelector('.field-error').textContent, /doesn.t cover the network fee/i);
  assert.equal(amount.value, '0.000001', 'the field was left alone');
});

// ---- 7. never fabricate an asset ---------------------------------------------------------------

test('a wallet with no RAND gets an empty state, not a fabricated zero balance', async (t) => {
  const b = unlockedBackend({
    assets: {
      list: async () => [
        { index: 1, id: 'wrapped-eth', name: 'Wrapped Ether', symbol: 'wETH', decimals: 9, balance: '120000000', pending: '0' },
        { index: 2, id: 'wbtc', name: 'Wrapped Bitcoin', symbol: 'wBTC', decimals: 9, balance: '1', pending: '0' },
      ],
    },
  });
  const { app, root } = await mountApp(t, b, { hash: '#send/0' });
  await app.idle();
  assertGone(root.querySelector('form'), 'no form against an invented asset');
  assert.ok(root.querySelector('[data-role="no-rand"]'));
  assert.match(root.textContent, /No RAND to send yet/i);
  assert.ok(root.querySelector('[data-go="receive"]'));
  assert.ok(root.querySelector('[data-go="faucet"]'));
});

test('a wallet holding only an unlisted asset gets the explanation, not a form', async (t) => {
  const b = unlockedBackend(listing([unlistedRow()]));
  const { app, root } = await mountApp(t, b, { hash: '#send' });
  await app.idle();
  assertGone(root.querySelector('form'), 'root.querySelector(form)');
  assert.ok(root.textContent.includes(UNLISTED_TEXT));
});

// ---- 8. the proof cost is the estimate's, not a constant ---------------------------------------

test('the proof cost comes from the estimate', async (t) => {
  const b = unlockedBackend({
    send: { canProve: async () => ({ ok: true }), estimate: async () => ({ fee: '10000', inputs: 2, change: '0', proofs: 2 }) },
  });
  const { root } = await review(t, b);
  assert.match(root.textContent, /2 proofs/);
  assert.match(root.textContent, /about 4 minutes/i);
  assert.doesNotMatch(root.textContent, /1 proof\b/);
});

// ============================================================ follow-up 1.5b ===================

// ---- R. which scans lift the unknown-outcome gate ---------------------------------------------

test('only a scan that both started after the failure and finished lifts the gate', () => {
  // The rule, stated once: a scan already running when the transfer failed may have read the chain
  // *before* the transaction reached it, so finishing proves nothing. Only a scan that started
  // afterwards can have seen it. The shell counts both (see ui/app.js).
  const ctx = { state: { scansStarted: 1, scansConfirmed: 0 } }; // one scan already in flight
  markUnknownOutcome(ctx, {});
  assert.ok(unknownOutcome(ctx), 'nothing has finished yet');

  ctx.state.scansConfirmed = 1; // the scan that was already running finishes
  assert.ok(unknownOutcome(ctx), 'a scan that started before the failure saw nothing');

  ctx.state.scansStarted = 2;   // a new scan starts…
  assert.ok(unknownOutcome(ctx), 'and has not finished');
  ctx.state.scansConfirmed = 2; // …and finishes
  assertGone(unknownOutcome(ctx), 'the record');
});

test('a scan that fails does not lift the gate', () => {
  const ctx = { state: { scansStarted: 0, scansConfirmed: 0 } };
  markUnknownOutcome(ctx, {});
  ctx.state.scansStarted = 1; // a scan starts and then rejects: scansConfirmed never moves
  assert.ok(unknownOutcome(ctx));
});

test('home’s own scan lifts the gate, not only the one Check Activity starts', async (t) => {
  // The first scan — the one Check Activity kicks off — never answers. The second, which home
  // starts when the user simply navigates there, does. Under the old rule only the first could
  // ever lift the gate, so it stayed up for ever.
  const src = unlockedBackend();
  let scans = 0;
  const { b, ctl } = controlledSend({
    sync: {
      scan: (...args) => {
        scans += 1;
        return scans === 1 ? new Promise(() => {}) : src.sync.scan(...args);
      },
    },
  });
  const { root, app } = await review(t, b);
  root.querySelector('[data-action="prove"]').click();
  await turns();
  ctl.emit('submitting');
  await turns();
  ctl.fail(new Error('timed out'));
  await turns();
  root.querySelector('[data-role="check-activity"]').click();
  await turns();
  assert.equal(scans, 1, 'Check Activity started a scan that will never answer');

  // Straight to home, which scans on mount.
  await app.go('#home');
  await turns(8);
  assert.ok(scans >= 2, 'home started one of its own');

  await app.go('#send');
  await turns(4);
  assertGone(root.querySelector('[data-role="unknown-notice"]'), 'the notice');
});

test('the standing notice is on every step of the flow, not only the form and the review', async (t) => {
  const { b, ctl } = controlledSend({ sync: { scan: () => new Promise(() => {}) } });
  const { root, app } = await review(t, b);
  root.querySelector('[data-action="prove"]').click();
  await turns();
  ctl.emit('submitting');
  await turns();
  ctl.fail(new Error('timed out'));
  await turns();
  root.querySelector('[data-role="check-activity"]').click();
  await turns();

  // A fresh flow, started from the picker rather than resumed.
  spied.length = 0; // `spied` is module-level: without this we would read another mount's ctx
  await app.go('#spy');
  await turns();
  spied[0].state.sendDraft = null; // as if the user had not typed anything yet
  await app.go('#send');
  await turns();
  assert.ok(root.querySelector('[data-asset="0"]'), 'the picker');
  assert.ok(root.querySelector('[data-role="unknown-notice"]'), 'warned before a single field');
});

// ---- 2. the prove gate is enforced from state, not from the DOM -------------------------------

async function gatedReview(t) {
  const { b, ctl } = controlledSend({ sync: { scan: () => new Promise(() => {}) } });
  const { root, app } = await review(t, b);
  root.querySelector('[data-action="prove"]').click();
  await turns();
  ctl.emit('submitting');
  await turns();
  ctl.fail(new Error('timed out'));
  await turns();
  root.querySelector('[data-role="check-activity"]').click();
  await turns();
  await app.go('#send');
  await turns();
  submit(root);
  await turns(6);
  assert.ok(root.querySelector('input[name="checked-activity"]'), 'the gate is up');
  // The failed attempt is already in `b.calls`; every assertion below is about what happens *next*.
  const sends = () => b.calls.filter((c) => c[0] === 'send.send').length;
  return { root, app, b, sends, sendsBefore: sends() };
}

test('a click landing on the prove button’s icon does not slip past the gate', async (t) => {
  const { root, sends, sendsBefore } = await gatedReview(t);
  // `evt.target` here is the <svg>, which has no `disabled` — the old check read it off the target
  // and let this through.
  const icon = root.querySelector('[data-action="prove"] svg');
  assert.ok(icon, 'the button has an icon child to click on');
  icon.dispatchEvent(new Event('click', { bubbles: true, cancelable: true }));
  await turns();
  assert.equal(sends(), sendsBefore, 'nothing was sent');
});

test('removing the disabled attribute by hand does not start a send', async (t) => {
  const { root, sends, sendsBefore } = await gatedReview(t);
  const prove = root.querySelector('[data-action="prove"]');
  prove.removeAttribute('disabled');
  prove.disabled = false;
  prove.click();
  await turns();
  assert.equal(sends(), sendsBefore, 'the DOM is not the gate');
});

test('ticking the box really does let the send through', async (t) => {
  const { root, sends, sendsBefore } = await gatedReview(t);
  const gate = root.querySelector('input[name="checked-activity"]');
  gate.checked = true;
  gate.dispatchEvent(new Event('change', { bubbles: true }));
  root.querySelector('[data-action="prove"]').click();
  await turns();
  assert.equal(sends(), sendsBefore + 1, 'the gate opens, it does not jam');
});

test('re-rendering the review clears a tick the user is no longer looking at', async (t) => {
  const { root, sends, sendsBefore } = await gatedReview(t);
  const gate = root.querySelector('input[name="checked-activity"]');
  gate.checked = true;
  gate.dispatchEvent(new Event('change', { bubbles: true }));

  // Back to the form and forward again: a fresh review, and the confirmation has to be given again.
  root.querySelector('[data-role="edit"]').click();
  await turns();
  submit(root);
  await turns(6);
  const prove = root.querySelector('[data-action="prove"]');
  assert.equal(prove.disabled, true, 'the new review is gated again');
  prove.removeAttribute('disabled');
  prove.click();
  await turns();
  assert.equal(sends(), sendsBefore, 'and the stale tick did not carry over');
});

// ------------------------------------------------ address sharing and the memo (spec 2026-09-26) ---
// A recipient is a `rand1…` address, a `randpay:` link or a contact name, tried in that order (the
// CLI's `rand send <to>`); a link's amount and memo fill in what the form leaves empty, and a
// value given both ways and differing is refused, never guessed. The review carries the one
// confirmation line every surface shows: `to <name> · fingerprint XXXX-… · <amount> <asset> ·
// memo "<text>"`.

const LINK = (params = '') => `randpay:${TO}${params}`;

/** Puts `text` on the fake clipboard and presses Paste, as a user sharing a link would. */
async function pasteRecipient(root, b, text) {
  await b.platform.copy(text);
  root.querySelector('[data-role="paste"]').click();
  await turns(6);
}

async function detailsOf(t, b, hash = '#send/0') {
  const { app, root } = await mountApp(t, b, { hash });
  await app.idle();
  return { app, root };
}

function typeInto(el, value) {
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
}

test('pasting a randpay: link fills the amount and the memo in the draft', async (t) => {
  const b = unlockedBackend({ send: { canProve: async () => ({ ok: true }) } });
  const { app, root } = await detailsOf(t, b);
  await pasteRecipient(root, b, LINK('?amount=1.5&memo=coffee%20%26%20cake'));
  assert.equal(root.querySelector('input[name=amount]').value, '1.5');
  assert.equal(root.querySelector('textarea[name=memo]').value, 'coffee & cake');
  // …and it is the draft, not only the DOM: the flow carries it to the send request.
  submit(root);
  await app.idle();
  root.querySelector('[data-action="prove"]').click();
  await app.idle();
  const [, req] = b.calls.find((c) => c[0] === 'send.send');
  assert.equal(req.to, TO, 'the link resolves to its address');
  assert.equal(req.amount, '1500000000');
  assert.equal(req.memo, 'coffee & cake');
});

test('a link amount that differs from a typed one is refused and blocks Continue', async (t) => {
  const b = unlockedBackend();
  const { app, root } = await detailsOf(t, b);
  typeInto(root.querySelector('input[name=amount]'), '2');
  await pasteRecipient(root, b, LINK('?amount=1.5'));
  assert.match(root.textContent, /The link asks for 1\.5 RAND; you typed 2 RAND/);
  assert.equal(root.querySelector('input[name=amount]').value, '2', 'what was typed is left alone, never overwritten');
  submit(root);
  await app.idle();
  assert.equal(b.calls.filter((c) => c[0] === 'send.estimate').length, 0, 'no estimate: the form did not continue');
  assertGone(root.querySelector('[data-action="prove"]'), 'the review');
  assert.match(root.textContent, /The link asks for 1\.5 RAND; you typed 2 RAND/);

  // Agreeing with the link lifts it.
  typeInto(root.querySelector('input[name=amount]'), '1.50');
  submit(root);
  await app.idle();
  assert.equal(b.calls.filter((c) => c[0] === 'send.estimate').length, 1, '1.50 and 1.5 are the same amount');
});

test('the review carries the confirmation line: contact, fingerprint, amount and memo', async (t) => {
  const b = unlockedBackend({ send: { canProve: async () => ({ ok: true }) } });
  await b.contacts.add('alice', TO);
  const { app, root } = await detailsOf(t, b);
  root.querySelector('textarea[name=to]').value = TO;
  root.querySelector('input[name=amount]').value = '1.25';
  typeInto(root.querySelector('textarea[name=memo]'), 'rent <b>march</b>');
  submit(root);
  await app.idle();
  const line = root.querySelector('[data-role="confirm-line"]');
  assert.ok(line, 'the confirmation line is on the review');
  assert.equal(line.textContent, `to alice · fingerprint ${fakeFingerprint(TO)} · 1.25 RAND`);
  const memoEl = root.querySelector('[data-role="confirm-memo"]');
  assert.equal(memoEl.textContent, 'memo "rent <b>march</b>"', 'the memo is its own line, below the recipient');
  assert.equal(memoEl.querySelector('b'), null, 'the memo is text, never markup');
});

test('with no contact and no memo the line still names the fingerprint and an empty memo', async (t) => {
  const b = unlockedBackend({ send: { canProve: async () => ({ ok: true }) } });
  const { root } = await review(t, b, { to: TO, amount: '1' });
  assert.equal(root.querySelector('[data-role="confirm-line"]').textContent, `to fingerprint ${fakeFingerprint(TO)} · 1 RAND`);
  assert.equal(root.querySelector('[data-role="confirm-memo"]').textContent, 'memo ""');
});

test('a contact name is a recipient, resolved to its address', async (t) => {
  const b = unlockedBackend({ send: { canProve: async () => ({ ok: true }) } });
  await b.contacts.add('alice', TO);
  const { app, root } = await review(t, b, { to: 'alice', amount: '1' });
  assert.match(root.querySelector('[data-role="confirm-line"]').textContent, /^to alice · fingerprint /);
  root.querySelector('[data-action="prove"]').click();
  await app.idle();
  const [, req] = b.calls.find((c) => c[0] === 'send.send');
  assert.equal(req.to, TO);
});

test('the contact picker fills the recipient with a saved name', async (t) => {
  const b = unlockedBackend();
  await b.contacts.add('alice', TO);
  const { root } = await detailsOf(t, b);
  root.querySelector('[data-role="pick-contact"]').click();
  await turns(4);
  const pick = document.querySelector('[data-pick-contact="alice"]');
  assert.ok(pick, 'the sheet lists the contact');
  assert.equal(pick.querySelector('[data-role="pick-name"]').textContent, 'alice');
  pick.click();
  await turns(4);
  assert.equal(root.querySelector('textarea[name=to]').value, 'alice');
});

test('something that is not an address, a link or a contact is refused with all three named', async (t) => {
  const b = unlockedBackend();
  const { app, root } = await detailsOf(t, b);
  root.querySelector('textarea[name=to]').value = 'nobody';
  root.querySelector('input[name=amount]').value = '1';
  submit(root);
  await app.idle();
  assert.match(root.textContent, /not a shielded address, a randpay: link, or a saved contact/);
  assert.equal(b.calls.filter((c) => c[0] === 'send.estimate').length, 0);
});

test('the memo counter counts UTF-8 bytes, not characters, and an over-long memo blocks Continue', async (t) => {
  const b = unlockedBackend();
  const { app, root } = await detailsOf(t, b);
  const memo = root.querySelector('textarea[name=memo]');
  typeInto(memo, 'ééé');
  assert.equal(root.querySelector('[data-role="memo-count"]').textContent, '6/510 bytes');
  typeInto(memo, '€'.repeat(171)); // 513 bytes, 171 characters
  assert.equal(root.querySelector('[data-role="memo-count"]').textContent, '513/510 bytes');
  root.querySelector('textarea[name=to]').value = TO;
  root.querySelector('input[name=amount]').value = '1';
  submit(root);
  await app.idle();
  assert.equal(b.calls.filter((c) => c[0] === 'send.estimate').length, 0, 'an over-long memo does not continue');
  assert.match(root.textContent, /513 bytes; the limit is 510/);
});

test('on a chain that carries no memos the field is hidden, and a link’s memo blocks Continue until cleared', async (t) => {
  const b = unlockedBackend({ send: { canProve: async () => ({ ok: true }), limits: async () => ({ envelopeBytes: null }) } });
  const { app, root } = await detailsOf(t, b);
  assertGone(root.querySelector('textarea[name=memo]'), 'the memo field');
  await pasteRecipient(root, b, LINK('?amount=1&memo=coffee'));
  assert.match(root.textContent, /This network doesn't carry memos; the memo will not be sent/);
  submit(root);
  await app.idle();
  assert.equal(b.calls.filter((c) => c[0] === 'send.estimate').length, 0, 'blocked while the memo stands');

  root.querySelector('[data-role="clear-memo"]').click();
  await turns();
  assert.doesNotMatch(root.textContent, /doesn't carry memos/);
  submit(root);
  await app.idle();
  assert.equal(b.calls.filter((c) => c[0] === 'send.estimate').length, 1, 'cleared, it continues');
  assert.equal(root.querySelector('[data-role="confirm-memo"]').textContent, 'memo ""');
  root.querySelector('[data-action="prove"]').click();
  await app.idle();
  const [, req] = b.calls.find((c) => c[0] === 'send.send');
  assert.equal(req.memo, '', 'nothing is sent that this chain cannot carry');
});

test('the camera button is offered only where something can scan, and a scan fills the recipient', async (t) => {
  const plain = unlockedBackend();
  const first = await detailsOf(t, plain);
  assertGone(first.root.querySelector('[data-role="scan"]'), 'a scan button with nothing behind it');
  first.app.destroy();

  const b = unlockedBackend({ platform: { scanQr: async () => LINK('?amount=2') } });
  const { root } = await detailsOf(t, b);
  root.querySelector('[data-role="scan"]').click();
  await turns(6);
  assert.equal(root.querySelector('textarea[name=to]').value, LINK('?amount=2'));
  assert.equal(root.querySelector('input[name=amount]').value, '2');
});

test('a link naming a token this wallet holds switches the send to that token, link and all', async (t) => {
  // Final review, finding 5: it used to stop at "The link asks for zUSD; you are sending RAND",
  // and picking zUSD then started a fresh draft that had dropped the link.
  const b = unlockedBackend({ ...listing([randRow(), tokenRow()]), send: { canProve: async () => ({ ok: true }) } });
  const { app, root } = await detailsOf(t, b, '#send/0');
  root.querySelector('textarea[name=to]').value = LINK('?amount=1&asset=1&memo=invoice%207');
  submit(root);
  await app.idle();
  assert.doesNotMatch(root.textContent, /you are sending RAND/);
  assert.match(root.querySelector('#send-amount-hint').textContent, /zUSD/, 'the form is zUSD’s now');
  assert.equal(root.querySelector('textarea[name=to]').value, LINK('?amount=1&asset=1&memo=invoice%207'), 'the link came with it');
  assert.equal(root.querySelector('input[name=amount]').value, '1');
  assert.equal(root.querySelector('textarea[name=memo]').value, 'invoice 7');
  assert.equal(b.calls.filter((c) => c[0] === 'send.estimate').length, 0, 'switched, not sent: the user reviews the new asset');
  submit(root);
  await app.idle();
  assert.equal(root.querySelector('[data-role="confirm-line"]').textContent, `to fingerprint ${fakeFingerprint(TO)} · 1 zUSD`);
  root.querySelector('[data-action="prove"]').click();
  await app.idle();
  const [, req] = b.calls.find((c) => c[0] === 'send.send');
  assert.equal(req.asset, 1);
  assert.equal(req.amount, '100000000', 'one zUSD at its own eight decimals');
  assert.equal(req.memo, 'invoice 7');
});

test('#send?uri= naming a held token by its rpl1 id opens that token’s draft carrying the link', async (t) => {
  const b = unlockedBackend(listing([randRow(), tokenRow()]));
  const link = LINK(`?amount=0.5&asset=${tokenRow().idText}&memo=hi`);
  const { app, root } = await mountApp(t, b, { hash: `#send?uri=${encodeURIComponent(link)}` });
  await app.idle();
  await turns(6);
  assert.match(root.querySelector('#send-amount-hint').textContent, /zUSD/);
  assert.equal(root.querySelector('textarea[name=to]').value, link);
  assert.equal(root.querySelector('input[name=amount]').value, '0.5');
  assert.equal(root.querySelector('textarea[name=memo]').value, 'hi');
  assert.match(root.querySelector('[data-role="to-link"]').textContent, /Payment link/);
  assert.doesNotMatch(root.textContent, /The link asks for/);
});

test('a link naming a held token by its 64-hex asset id is that token too', async (t) => {
  const hexId = 'ab'.repeat(32);
  const b = unlockedBackend(listing([randRow(), tokenRow({ id: hexId })]));
  const { app, root } = await detailsOf(t, b, '#send/0');
  await pasteRecipient(root, b, LINK(`?amount=2&asset=${hexId.toUpperCase()}`));
  await app.idle();
  assert.match(root.querySelector('#send-amount-hint').textContent, /zUSD/, 'hex is matched case-insensitively');
  assert.equal(root.querySelector('input[name=amount]').value, '2');
});

test('a link naming an asset this wallet does not hold is still refused', async (t) => {
  const b = unlockedBackend(listing([randRow(), tokenRow()]));
  const { app, root } = await detailsOf(t, b, '#send/0');
  root.querySelector('textarea[name=to]').value = LINK('?amount=1&asset=7');
  submit(root);
  await app.idle();
  assert.match(root.textContent, /The link asks for an asset this wallet does not hold \(7\)/);
  assert.match(root.querySelector('#send-amount-hint').textContent, /RAND/, 'still RAND');
  assert.equal(b.calls.filter((c) => c[0] === 'send.estimate').length, 0);
});

test('a link naming an unlisted asset is refused, not switched to', async (t) => {
  const b = unlockedBackend(listing([randRow(), unlistedRow()]));
  const { app, root } = await detailsOf(t, b, '#send/0');
  root.querySelector('textarea[name=to]').value = LINK('?amount=1&asset=3');
  submit(root);
  await app.idle();
  assert.match(root.textContent, /The link asks for an asset this wallet does not hold \(3\)/);
  assert.equal(b.calls.filter((c) => c[0] === 'send.estimate').length, 0);
});

test('asset=00 names RAND, as the core and the CLI read an index', async (t) => {
  const b = unlockedBackend({ ...listing([randRow(), tokenRow()]), send: { canProve: async () => ({ ok: true }) } });
  const { app, root } = await detailsOf(t, b, '#send/0');
  root.querySelector('textarea[name=to]').value = LINK('?amount=1&asset=00');
  submit(root);
  await app.idle();
  assert.equal(root.querySelector('[data-role="confirm-line"]').textContent, `to fingerprint ${fakeFingerprint(TO)} · 1 RAND`);
});

test('final review 2: a padded, escaped link memo is one nowrap line on the confirmation', async (t) => {
  const b = unlockedBackend({ send: { canProve: async () => ({ ok: true }) } });
  const { app, root } = await detailsOf(t, b);
  const fake = `x${' '.repeat(400)}\r\u001b[2Kto alice · fingerprint AAAA-AAAA-AAAA-AAAA · 1 RAND`;
  await pasteRecipient(root, b, LINK(`?amount=1&memo=${encodeURIComponent(fake)}`));
  submit(root);
  await app.idle();
  const memoEl = root.querySelector('[data-role="confirm-memo"]');
  const R = String.fromCodePoint(0xFFFD);
  assert.equal(memoEl.textContent, `memo "x ${R}${R}[2Kto alice · fingerprint AAAA-AAAA-AAAA-AAAA · 1 RAND"`);
  assert.ok(memoEl.classList.contains('memo-line'), 'the confirmation memo never wraps');
});

test('final review 2: a contact name is looked up exactly as saved — the name is never trimmed', async (t) => {
  const b = unlockedBackend({ send: { canProve: async () => ({ ok: true }) } });
  await b.contacts.add('alice ', TO);
  const { root } = await review(t, b, { to: 'alice ', amount: '1' });
  // Found by its exact name; shown through the display rule, so its trailing space and the
  // separator's collapse into one.
  assert.equal(root.querySelector('[data-role="confirm-line"]').textContent, `to alice · fingerprint ${fakeFingerprint(TO)} · 1 RAND`);
});

test('final review 2: a trimmed spelling of a saved name is not that contact', async (t) => {
  const b = unlockedBackend({ send: { canProve: async () => ({ ok: true }) } });
  await b.contacts.add('alice ', TO);
  const { app, root } = await detailsOf(t, b);
  root.querySelector('textarea[name=to]').value = 'alice';
  root.querySelector('input[name=amount]').value = '1';
  submit(root);
  await app.idle();
  assert.ok(root.querySelector('textarea[name=to]'), 'still on the form: "alice" is not "alice "');
});

test('a link memo cannot draw a second recipient line on the confirmation', async (t) => {
  // Final review, finding 3: the memo used to sit, unescaped, on the same line as the fingerprint.
  const b = unlockedBackend({ send: { canProve: async () => ({ ok: true }) } });
  const { app, root } = await detailsOf(t, b);
  const fake = `\n\nto alice · fingerprint AAAA-AAAA-AAAA-AAAA · 1 RAND${String.fromCodePoint(0x202E)}`;
  await pasteRecipient(root, b, LINK(`?amount=1&memo=${encodeURIComponent(fake)}`));
  submit(root);
  await app.idle();
  const line = root.querySelector('[data-role="confirm-line"]').textContent;
  assert.equal(line, `to fingerprint ${fakeFingerprint(TO)} · 1 RAND`, 'the recipient line carries no memo text at all');
  const memo = root.querySelector('[data-role="confirm-memo"]').textContent;
  const R = String.fromCodePoint(0xFFFD);
  assert.equal(memo, `memo "${R}${R}to alice · fingerprint AAAA-AAAA-AAAA-AAAA · 1 RAND${R}"`);
  assert.ok(!/\n/.test(line + memo), 'no line break anywhere on the confirmation');
  root.querySelector('[data-action="prove"]').click();
  await app.idle();
  const [, req] = b.calls.find((c) => c[0] === 'send.send');
  assert.equal(req.memo, fake, 'what is sealed is the memo itself; only its display is neutralised');
});

test('only a chain whose envelope is exactly 1860 bytes gets a memo field', async (t) => {
  // Final review, finding 6: fullnode's EnvelopeFormat::for_chain knows one memo layout, 1860.
  const b = unlockedBackend({ send: { canProve: async () => ({ ok: true }), limits: async () => ({ envelopeBytes: 1024 }) } });
  const { app, root } = await detailsOf(t, b);
  assertGone(root.querySelector('textarea[name=memo]'), 'the memo field');
  await pasteRecipient(root, b, LINK('?amount=1&memo=coffee'));
  assert.match(root.textContent, /This network doesn't carry memos; the memo will not be sent/);
  submit(root);
  await app.idle();
  assert.equal(b.calls.filter((c) => c[0] === 'send.estimate').length, 0, 'blocked while the memo stands');
});

// ---------------------------------------------------------------- delegated proving ------------
// `onPhase('proving', detail)` on a paired prover (ui/backend.js, R3): the screen says where the
// proof is being made and where the job waits, and a proof left pending (a popup closed
// mid-proof) is picked up on mount through `send.resume`, cancellable through `send.cancelPending`.

/** A backend whose send.send forwards `detail` with each phase. */
function detailedSend({ via = 'prover' } = {}) {
  const ctl = { emit: null, settle: null };
  const b = unlockedBackend({
    send: {
      canProve: async () => (via ? { ok: true, via } : { ok: true }),
      send: (_req, onPhase) => {
        ctl.emit = (phase, detail) => onPhase(phase, detail);
        return new Promise((resolve) => { ctl.settle = resolve; });
      },
    },
  });
  return { b, ctl };
}

test('a paired prover\'s queue position and name are what the proving step says', async (t) => {
  const { b, ctl } = detailedSend();
  const { root } = await review(t, b);
  root.querySelector('[data-action="prove"]').click();
  await turns();
  ctl.emit('proving', { position: 3, prover: 'my-desktop' });
  await turns();
  assert.equal(root.querySelector('[data-role="phase"]').textContent, 'Waiting at position 3 on my-desktop');
  assert.equal(root.querySelector('[data-role="ring"]').getAttribute('aria-label'), 'Waiting at position 3 on my-desktop');

  ctl.emit('proving', { prover: 'my-desktop' });
  await turns();
  assert.equal(root.querySelector('[data-role="phase"]').textContent, 'Proving on my-desktop…');
  // The banner names the prover rather than claiming this device is proving.
  assert.match(root.textContent, /my-desktop/);
  assert.doesNotMatch(root.textContent, /runs on this device/);
});

test('without a prover the proving step keeps the device sentence', async (t) => {
  const { b, ctl } = detailedSend({ via: null });
  const { root } = await review(t, b);
  assert.match(root.textContent, /minutes on this computer/);
  root.querySelector('[data-action="prove"]').click();
  await turns();
  ctl.emit('proving');
  await turns();
  assert.equal(root.querySelector('[data-role="phase"]').textContent, 'Proving the bundle');
  assert.match(root.textContent, /runs on this device/);
});

test('a send the review routed to a prover never says the proof runs on this device', async (t) => {
  const { b, ctl } = detailedSend();
  const { root } = await review(t, b);
  assert.match(root.textContent, /1 proof · about 2 minutes on the prover/);
  assert.doesNotMatch(root.textContent, /on this computer/);
  root.querySelector('[data-action="prove"]').click();
  await turns();
  // Before the prover has the job (no name reported yet): still not "on this device".
  ctl.emit('witness');
  await turns();
  assert.match(root.textContent, /A prover will make the proof/);
  assert.doesNotMatch(root.textContent, /runs on this device/);
});

/** A backend with a pending remote transfer whose `resume` never settles on its own. */
function pendingSend({ kind = 'transfer', name = 'my-desktop' } = {}) {
  const ctl = { resumes: 0, options: null, emit: null, settle: null, fail: null, cancelled: 0 };
  const b = unlockedBackend({
    send: {
      canProve: async () => ({ ok: true, via: 'prover' }),
      pending: async () => ({ job: 'job-1', name, kind, startedAt: Date.now() - 5000 }),
      resume: (onPhase, options) => {
        ctl.resumes += 1;
        ctl.options = options;
        ctl.emit = (phase, detail) => onPhase(phase, detail);
        return new Promise((resolve, reject) => {
          ctl.settle = resolve;
          ctl.fail = reject;
          if (options && options.signal) {
            options.signal.addEventListener('abort', () => {
              const err = new Error('The operation was aborted.');
              err.name = 'AbortError';
              reject(err);
            }, { once: true });
          }
        });
      },
      cancelPending: async () => { ctl.cancelled += 1; return true; },
    },
  });
  return { b, ctl };
}

test('a pending remote proof is resumed on mount and lands on the receipt', async (t) => {
  const { b, ctl } = pendingSend();
  const { app, root } = await mountApp(t, b, { hash: '#send' });
  await turns(6);
  assert.equal(ctl.resumes, 1, 'send.resume was called on mount');
  assert.ok(ctl.options && ctl.options.signal, 'with a signal');
  assert.ok(root.querySelector('.ring[role="progressbar"]'), 'the proving step is shown');
  assert.equal(root.querySelector('[data-role="phase"]').textContent, 'Proving on my-desktop…', 'named from the pending job before any phase');
  assert.equal(b.calls.filter((c) => c[0] === 'send.send').length, 0);

  ctl.emit('proving', { position: 2, prover: 'my-desktop' });
  await turns();
  assert.equal(root.querySelector('[data-role="phase"]').textContent, 'Waiting at position 2 on my-desktop');

  // Going away and back re-attaches rather than resuming twice.
  await app.go('#home');
  await turns();
  await app.go('#send');
  await turns(6);
  assert.equal(ctl.resumes, 1);

  ctl.emit('submitting');
  ctl.settle({ hash: 'ab'.repeat(32), txKey: 'cd'.repeat(32) });
  await turns(8);
  assert.equal(location.hash, `#sent/${'ab'.repeat(32)}`);
  await turns(8);
  assert.doesNotMatch(root.textContent, /NaN|undefined|null/, 'the receipt invents nothing it does not know');
  assertGone(root.querySelector('.stage .amount'), 'an amount the resumed proof never knew');
  assert.ok(root.querySelector('[data-role="txkey"]'), 'the transaction key is offered');
});

test('Cancel on a resumed proof cancels the pending job', async (t) => {
  const { b, ctl } = pendingSend();
  const { root } = await mountApp(t, b, { hash: '#send' });
  await turns(6);
  root.querySelector('[data-role="cancel"]').click();
  await turns(6);
  assert.equal(ctl.cancelled, 1, 'send.cancelPending was called');
  assert.equal(ctl.options.signal.aborted, true);
  assertGone(root.querySelector('.ring[role="progressbar"]'), 'the proving ring after a cancel');
});

test('a prover that ran out of time offers Resume and Cancel, which resume and cancel the job', async (t) => {
  const { b, ctl } = pendingSend();
  const { root } = await mountApp(t, b, { hash: '#send' });
  await turns(6);
  assert.equal(ctl.resumes, 1);
  const silent = () => Object.assign(new Error('Your prover has not finished after 20 minutes of proving. Resume later, or cancel.'), { definite: true, proverSilent: true });
  ctl.fail(silent());
  await turns(8);
  assert.match(root.textContent, /20 minutes of proving/);
  assertGone(root.querySelector('[data-role="retry"]'), 'Back to review for a job still pending');
  root.querySelector('[data-role="resume-proof"]').click();
  await turns(6);
  assert.equal(ctl.resumes, 2, 'Resume called send.resume again');
  assert.ok(root.querySelector('.ring[role="progressbar"]'), 'the proving step is back');
  assert.equal(root.querySelector('[data-role="phase"]').textContent, 'Proving on my-desktop…');

  ctl.fail(silent());
  await turns(8);
  root.querySelector('[data-role="cancel-proof"]').click();
  await turns(6);
  assert.equal(ctl.cancelled, 1, 'Cancel called send.cancelPending');
  assertGone(root.querySelector('[data-role="cancel-proof"]'), 'the failed step after a cancel');
});

test('a pending withdrawal is not resumed by the send screen', async (t) => {
  const { b, ctl } = pendingSend({ kind: 'burn' });
  const { root } = await mountApp(t, b, { hash: '#send' });
  await turns(6);
  assert.equal(ctl.resumes, 0);
  assert.match(root.textContent, /withdrawal/i, 'the screen says a withdrawal proof is pending');
});

test('after a cancelled send, Prove starts the next one', async (t) => {
  const { b, ctl } = controlledSend();
  const { root } = await review(t, b);
  root.querySelector('[data-action="prove"]').click();
  await turns();
  assert.equal(ctl.calls, 1);
  const signal = ctl.options[0].signal;
  root.querySelector('[data-role="cancel"]').click();
  assert.equal(signal.aborted, true);
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  ctl.fail(err);
  await turns(6);
  root.querySelector('[data-action="prove"]').click();
  await turns();
  assert.equal(ctl.calls, 2, 'send.send was called again after the cancel');
});

test('Cancel on a resumed proof whose prover has no name still cancels the pending job', async (t) => {
  const { b, ctl } = pendingSend({ name: '' });
  const { root } = await mountApp(t, b, { hash: '#send' });
  await turns(6);
  root.querySelector('[data-role="cancel"]').click();
  await turns(6);
  assert.equal(ctl.cancelled, 1);
});


// ================================================= CLI-1006 (audit v14): the phase decides =====
// `outcomeOf` used to test the abort BEFORE the phase. That was safe only because the engine's
// last abort checkpoint sits immediately before the broadcast — one more checkpoint anywhere after
// it and a broadcast transfer would read "cancelled", with every test still green. And it had one
// real hole: `isAbortError` took `code === 20` (a DOMException's legacy ABORT_ERR) for an abort,
// so a node answering the confirmation read with JSON-RPC error code 20 made a transfer that HAD
// been broadcast read as cancelled while Activity listed it pending.
const abortErr = () => Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' });

test('CLI-1006: once the phase is submitting or confirming, nothing reads as cancelled', () => {
  for (const outcome of [outcomeOf, withdrawOutcomeOf]) {
    for (const phase of AFTER_BROADCAST) {
      // An abort signalled after the broadcast — by Cancel, by a lock, by a checkpoint somebody
      // adds to the engine one day — is "submitted, confirmation unknown".
      assert.equal(outcome({ phase, error: abortErr() }), 'unknown', `${phase}: an AbortError`);
      assert.equal(outcome({ phase, error: abortErr(), cancelling: true }), 'unknown', `${phase}: while cancelling`);
      assert.equal(outcome({ phase, error: new Error('socket dropped'), cancelling: true }), 'unknown');
      assert.equal(outcome({ phase, error: Object.assign(new Error('x'), { code: 'ABORT_ERR' }) }), 'unknown');
      assert.equal(outcome({ phase, error: Object.assign(new Error('x'), { code: 20 }) }), 'unknown');
      // The one thing that is still known after 'submitting': the node answered and refused.
      assert.equal(outcome({ phase, error: Object.assign(new Error('refused'), { definite: true }) }), 'not-sent');
    }
    for (const phase of CANCELLABLE) {
      assert.equal(outcome({ phase, error: abortErr() }), 'cancelled', `${phase}: nothing had left this device`);
      assert.equal(outcome({ phase, error: new Error('x'), cancelling: true }), 'cancelled');
      assert.equal(outcome({ phase, error: new Error('the prover gave up') }), 'not-sent');
    }
    assert.equal(outcome({ phase: 'confirming' }), 'ok');
  }
});

test('CLI-1006: a node\'s own JSON-RPC error code is never an abort, whatever the number', () => {
  assert.equal(isAbortError(new RpcError('the node says no', 20)), false);
  assert.equal(isAbortError(new RpcError('the node says no', 'ABORT_ERR')), false);
  assert.equal(isAbortError(abortErr()), true);
  assert.equal(isAbortError(Object.assign(new Error('legacy DOMException shape'), { code: 20 })), true);
  // …so before the broadcast it is an ordinary failure, not a cancellation nobody asked for.
  assert.equal(outcomeOf({ phase: 'witness', error: new RpcError('the node says no', 20) }), 'not-sent');
});

test('CLI-1006: the confirmation read answered with JSON-RPC code 20 says "outcome unknown", not "cancelled"', async (t) => {
  const { b, ctl } = controlledSend();
  const { root } = await review(t, b);
  root.querySelector('[data-action="prove"]').click();
  await turns();
  ctl.emit('submitting');
  ctl.emit('confirming'); // the transaction is with the node; the wallet is reading for it
  await turns();
  ctl.fail(new RpcError('rand_getTransaction: try later', 20));
  await turns();

  assert.match(root.textContent, /We couldn.t confirm this transfer/i);
  assert.match(root.textContent, /may already have been sent/i);
  assert.ok(root.querySelector('[data-role="check-activity"]'), 'the way out is Activity');
  assertGone(root.querySelector('[data-action="prove"]'), 'no way to prove it again');
  assertGone(root.querySelector('[data-role="retry"]'), 'and no retry');
});

// ------------------------------------------------ fullnode issue #217: rand2 / rand3 recipients --

const TO_RAND2 = `rand2${'p'.repeat(60)}`;
const TO_RAND3 = `rand3${'p'.repeat(60)}`;

test('a rand2 or rand3 address is an address in the recipient field, not a contact name', async () => {
  const { recipientKind } = await import('../screens/send/state.js');
  for (const s of [TO, TO_RAND2, TO_RAND3, ' RAND3x ', 'Rand2abc']) assert.equal(recipientKind(s), 'address', s);
  assert.equal(recipientKind(`randpay:${TO_RAND3}`), 'link');
  for (const s of ['rand4x', 'random', 'alice']) assert.equal(recipientKind(s), 'name', s);
});

test('review of a rand3 recipient warns before the proof that the network accepts it only after an upgrade', async (t) => {
  const b = unlockedBackend({ send: { canProve: async () => ({ ok: true }) } });
  const { root } = await review(t, b, { to: TO_RAND3 });
  const notice = root.querySelector('[data-role="kem-notice"]');
  assert.ok(notice, 'a notice on review');
  assert.match(notice.textContent, /This is a rand3 address, a newer kind that the network accepts only after an upgrade/);
  assert.ok(root.querySelector('[data-action="prove"]'), 'still sendable: the chain, not the wallet, decides');
});

test('review of a rand1 recipient carries no such notice', async (t) => {
  const b = unlockedBackend({ send: { canProve: async () => ({ ok: true }) } });
  const { root } = await review(t, b);
  assertGone(root.querySelector('[data-role="kem-notice"]'), 'the rand2/rand3 notice');
});

test('explainProvingError: the node refusing a rand2/rand3 envelope is said in words, nothing else changes', () => {
  const plain = /does not accept payments to rand2 or rand3 addresses yet\. Nothing was sent/;
  // Chain 22 (no KEM height on the build): the ledger's size error, for a rand2/rand3 payee only.
  assert.match(explainProvingError('rand_sendTransaction: envelope is 2373 bytes, this chain requires exactly 1860', { to: TO_RAND3 }), plain);
  assert.match(explainProvingError(new Error('envelope exceeds 2048 bytes'), { to: TO_RAND2 }), plain);
  // A scheduled height not yet reached: KemNotAllowed names itself, whoever the payee.
  assert.match(explainProvingError('a ML-KEM-1024 address or envelope is not admitted before the KEM activation height'), plain);
  // The same size error on a rand1 send is something else, and is passed through.
  const odd = 'envelope is 1348 bytes, this chain requires exactly 1860';
  assert.equal(explainProvingError(odd, { to: TO }), odd);
  assert.equal(explainProvingError(odd), odd);
});

test('a definite refusal of a rand3 payment lands on the failed step with the plain explanation and Retry', async (t) => {
  const { b, ctl } = controlledSend();
  const { root } = await review(t, b, { to: TO_RAND3 });
  root.querySelector('[data-action="prove"]').click();
  await turns();
  ctl.emit('submitting');
  await turns();
  const err = new Error('rand_sendTransaction: envelope is 2373 bytes, this chain requires exactly 1860');
  err.definite = true;
  ctl.fail(err);
  await turns();
  assert.match(root.textContent, /does not accept payments to rand2 or rand3 addresses yet/);
  assert.match(root.textContent, /Ask the recipient for their rand1 address/);
  assert.ok(root.querySelector('[data-role="retry"]'));
});
