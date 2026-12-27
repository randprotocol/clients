// The 24-word recovery phrase on screen: the numbered grid, and the "which words did you write
// down?" check. The words come from the core (`recovery_phrase`) and are always English, so the
// grid is laid out left to right in every language. As with every secret (./reveal.js), they are
// only ever text nodes, and only while shown.
import { h } from './dom.js';
import { t } from '../i18n.js';

/** How many words the backup check asks for. */
export const CHECK_WORDS = 3;
/** Long enough to copy 24 words by hand; the ten seconds a pasted key gets are not. */
export const PHRASE_SHOW_MS = 120_000;

export const wordsOf = (phrase) => String(phrase || '').trim().split(/\s+/).filter(Boolean);

/** Paints `phrase` into `el` as a numbered list. The words are text, never markup. */
export function paintPhrase(el, phrase) {
  el.textContent = '';
  const list = document.createElement('ol');
  list.className = 'phrase-grid';
  list.setAttribute('dir', 'ltr');
  list.setAttribute('lang', 'en');
  list.setAttribute('translate', 'no');
  wordsOf(phrase).forEach((word, i) => {
    const li = document.createElement('li');
    const n = document.createElement('span');
    n.className = 'phrase-n';
    n.textContent = String(i + 1);
    const w = document.createElement('span');
    w.className = 'phrase-word';
    w.textContent = word;
    li.appendChild(n);
    li.appendChild(w);
    list.appendChild(li);
  });
  el.appendChild(list);
}

/** `count` different positions (0-based, ascending) out of `total`. `random` is for tests. */
export function pickPositions(total = 24, count = CHECK_WORDS, random = Math.random) {
  const pool = Array.from({ length: total }, (_, i) => i);
  const out = [];
  while (out.length < count && pool.length) out.push(pool.splice(Math.floor(random() * pool.length), 1)[0]);
  return out.sort((a, b) => a - b);
}

/** Whether what was typed for word `position` is that word: case and spaces do not matter. */
export const wordMatches = (phrase, position, typed) => {
  const want = wordsOf(phrase)[position];
  return !!want && String(typed || '').trim().toLowerCase() === want;
};

export const checkFieldsMarkup = (positions) => positions.map((p) => h`
  <label class="field">
    <span class="label">${t('Word {n}', { n: String(p + 1) })}</span>
    <input name="word" data-position="${String(p)}" type="text" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" dir="ltr">
  </label>`).join('');
