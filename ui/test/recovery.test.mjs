import test from 'node:test';
import assert from 'node:assert/strict';
import './dom-env.mjs';
import { fakeBackend, unlockedBackend, FAKE_PHRASE } from './fake-backend.mjs';
import { mountApp } from './helpers.mjs';
import { pickPositions, wordMatches, wordsOf } from '../lib/phrase.js';
import { translateCoreError } from '../engine/core-errors.js';

const settle = (ms) => new Promise((r) => setTimeout(r, ms));
const WORDS = wordsOf(FAKE_PHRASE);
const attributesOf = (root) => [...root.querySelectorAll('*')].flatMap((el) => [...el.attributes].map((a) => a.value)).join(' ');
const hold = async (el) => {
  el.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
  await settle(720);
};
const submit = (form) => form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));

test('the check picks three different words, in order, over the whole phrase', () => {
  const seen = new Set();
  for (let i = 0; i < 2000; i++) {
    const p = pickPositions();
    assert.equal(new Set(p).size, 3);
    assert.deepEqual(p, [...p].sort((a, b) => a - b));
    for (const x of p) { assert.ok(x >= 0 && x < 24); seen.add(x); }
  }
  assert.equal(seen.size, 24, 'every position can be asked for');
  assert.deepEqual(pickPositions(24, 3, () => 0.999999), [21, 22, 23]);
});

test('a typed word matches without case or spaces, and nothing else does', () => {
  assert.ok(wordMatches(FAKE_PHRASE, 1, '  Advice '));
  assert.ok(!wordMatches(FAKE_PHRASE, 1, 'letter'));
  assert.ok(!wordMatches(FAKE_PHRASE, 1, ''));
  assert.ok(!wordMatches('', 0, ''));
});

test('core refusals about a phrase are known sentences, in English unchanged', () => {
  for (const m of ['a recovery phrase is 24 words; this has 23', 'word 7 is not a recovery phrase word',
    'these 24 words do not belong together: check each word and their order']) assert.equal(translateCoreError(m), m);
});

async function atBackup(t) {
  const b = fakeBackend();
  const { app, root } = await mountApp(t, b);
  await app.go('#create');
  root.querySelector('input[name=password]').value = 'correct horse battery';
  root.querySelector('input[name=confirm]').value = 'correct horse battery';
  submit(root.querySelector('form'));
  await app.idle();
  await hold(root.querySelector('[data-role="hold"]'));
  return { app, root };
}

test('backup: 24 numbered words, then three of them, before the wallet opens', async (t) => {
  const { app, root } = await atBackup(t);
  const items = [...root.querySelectorAll('.phrase-grid li')];
  assert.deepEqual(items.map((li) => li.querySelector('.phrase-word').textContent), WORDS);
  assert.deepEqual(items.map((li) => li.querySelector('.phrase-n').textContent), WORDS.map((_, i) => String(i + 1)));
  assert.equal(root.querySelector('.phrase-grid').getAttribute('dir'), 'ltr');
  assert.ok(!/acoustic|cage/.test(attributesOf(root)), 'no word in an attribute');

  root.querySelector('[data-role="written"]').click();
  assert.equal(root.querySelector('.phrase-grid'), null, 'the words are gone while three are asked for');
  const form = root.querySelector('[data-role="words-form"]');
  submit(form); // empty
  await app.idle();
  assert.match(location.hash, /^#backup/);
  assert.equal(root.querySelector('[data-role="words-error"]').hasAttribute('hidden'), false);

  const inputs = [...root.querySelectorAll('input[name=word]')];
  assert.equal(inputs.length, 3);
  for (const i of inputs) i.value = WORDS[Number(i.dataset.position)];
  inputs[2].value = 'zoo'; // two of three is not enough
  submit(form);
  await app.idle();
  assert.match(location.hash, /^#backup/);
  inputs[2].value = WORDS[Number(inputs[2].dataset.position)].toUpperCase();
  submit(form);
  await app.idle();
  assert.match(location.hash, /^#home/);
});

test('backup: the words can be shown again', async (t) => {
  const { root } = await atBackup(t);
  root.querySelector('[data-role="written"]').click();
  root.querySelector('[data-role="again"]').click();
  assert.equal(root.querySelectorAll('.phrase-grid li').length, 24);
  assert.equal(root.querySelectorAll('input[name=word]').length, 0);
});

test('settings: the phrase needs the password and the checkbox, has no copy button, and hides', async (t) => {
  const b = unlockedBackend();
  const { app, root } = await mountApp(t, b, { hash: '#settings' });
  await app.idle();
  root.querySelector('[data-role="export-phrase"]').click();
  await app.idle();
  const dialog = root.querySelector('[role="dialog"]') || document.querySelector('[role="dialog"]');
  dialog.querySelector('input[type=password]').value = 'unlocked-password-1';
  submit(dialog.querySelector('form'));
  await app.idle();
  const slot = root.querySelector('[data-role="phrase-slot"]');
  assert.equal(slot.querySelector('[data-role="copy"]'), null);
  assert.equal(slot.querySelector('[data-role="hold"]').disabled, true);
  const box = slot.querySelector('input[name=understand]');
  box.checked = true;
  box.dispatchEvent(new Event('change', { bubbles: true }));
  assert.equal(slot.querySelector('[data-role="hold"]').disabled, false);
  slot.querySelector('[data-role="timed"]').click();
  assert.equal(slot.querySelectorAll('.phrase-grid li').length, 24);
  assert.ok(!/acoustic/.test(attributesOf(root)));
  slot.querySelector('[data-role="done"]').click();
  assert.ok(!/acoustic/.test(root.innerHTML));
  assert.ok(slot.querySelector('[data-role="export-phrase"]'));
});

test('signer recovery: words take a scheme, a file does not; the address is shown and the secret is not', async (t) => {
  const b = unlockedBackend();
  const { app, root } = await mountApp(t, b, { hash: '#signer-recovery' });
  await app.idle();
  const input = root.querySelector('[data-role="input"]');
  const type = (v) => { input.value = v; input.dispatchEvent(new Event('input', { bubbles: true })); };
  const go = async () => { root.querySelector('[data-role="convert"]').click(); await app.idle(); await settle(0); };
  const calls = () => b.calls.filter((c) => c[0] === 'signers.recovery').map((c) => c[1]);

  await go();
  assert.equal(calls().length, 0, 'nothing typed, nothing asked');
  type(FAKE_PHRASE);
  await go();
  assert.deepEqual(calls().at(-1), { input: FAKE_PHRASE, scheme: 'ml-dsa-65' });
  assert.equal(input.value, '', 'the words do not stay in the box');
  assert.equal(root.querySelector('[data-role="address"]').textContent, 'SignerAddr1');
  assert.ok(!/acoustic|5e5e/.test(root.innerHTML), 'hidden until asked for');
  root.querySelector('[data-role="phrase"] [data-role="timed"]').click();
  assert.equal(root.querySelectorAll('.phrase-grid li').length, 24);

  type('{"seed":"x"}');
  assert.ok(!/acoustic/.test(root.innerHTML), 'a new input drops the old result');
  assert.ok(root.querySelector('[data-role="scheme-field"]').hasAttribute('hidden'));
  await go();
  assert.equal(calls().at(-1).scheme, undefined);
  root.querySelector('[data-role="file"] [data-role="copy"]').click();
  await app.idle();
  assert.match(b.calls.filter((c) => c[0] === 'platform.copy').at(-1)[1], /"seed"/);
});
