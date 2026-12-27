// `#signer-recovery`: a signer key file (treasury, validator or multisig) as 24 words, and 24 words
// back into the key file. The core does the work (`signer_recovery`); nothing here is stored, sent
// or kept: the result lives in this screen's closure until it is hidden or the screen unmounts.
import { h, raw } from '../lib/dom.js';
import { icons } from '../lib/icons.js';
import { registerScreen } from '../app.js';
import { wireSecretReveal } from '../lib/reveal.js';
import { paintPhrase, PHRASE_SHOW_MS } from '../lib/phrase.js';
import { t } from '../i18n.js';

/** The schemes a phrase can be restored under; ML-DSA-65 first, as chain 23's treasury needs. */
export const SCHEMES = [
  ['ml-dsa-65', 'ML-DSA-65'],
  ['ml-dsa-87', 'ML-DSA-87'],
  ['ml-dsa-44', 'ML-DSA-44'],
  ['hybrid-ml-dsa-65-slh-dsa-128s', 'ML-DSA-65 + SLH-DSA-128s'],
  ['dilithium2', 'Dilithium2'],
];
const isFile = (text) => String(text || '').replace(/^\ufeff/, '').trim().startsWith('{');

registerScreen('signer-recovery', {
  render: () => h`<h1 class="sr-only">${t('Signer key recovery')}</h1>
    <div class="topbar"><button class="btn-icon icon-flip" type="button" data-go="signers" aria-label="${t('Back')}">${raw(icons.chevron())}</button><span class="topbar-title">${t('Signer key recovery')}</span><span class="spacer"></span></div>
    <div class="stack" data-role="body">
      <p class="caption">${t('Your wallet\'s recovery phrase does not cover a signer key. Each signer key has its own 24 words.')}</p>
      <div class="card stack">
        <label class="field">
          <span class="label">${t('Signer key file, or its 24 words')}</span>
          <textarea data-role="input" rows="4" spellcheck="false" autocomplete="off" autocapitalize="none" dir="ltr"></textarea>
          <span class="hint">${t('Paste a key file to get its words, or the words to get the key file back.')}</span>
        </label>
        <label class="field" data-role="scheme-field">
          <span class="label">${t('Signature scheme')}</span>
          <select data-role="scheme">${raw(SCHEMES.map(([v, name]) => h`<option value="${v}">${name}</option>`).join(''))}</select>
          <span class="hint">${t('The words do not record the scheme. Write it down beside them.')}</span>
        </label>
        <p class="error field-error" data-role="error" role="alert" hidden></p>
        <button class="btn btn-primary block" type="button" data-role="convert">${t('Continue')}</button>
      </div>
      <div data-role="out"></div>
    </div>`,
  after(ctx, root) {
    const q = (role) => root.querySelector(`[data-role="${role}"]`);
    const input = q('input');
    const errorEl = q('error');
    const out = q('out');
    let result = null;
    let reveals = [];

    function clear() {
      const old = reveals;
      reveals = [];
      result = null;
      for (const r of old) r.destroy();
      out.textContent = '';
    }
    function fail(message) {
      errorEl.textContent = message || '';
      if (message) errorEl.removeAttribute('hidden'); else errorEl.setAttribute('hidden', '');
    }
    input.addEventListener('input', () => {
      clear();
      fail('');
      // A file records its own scheme; asking for it again could only contradict it.
      if (isFile(input.value)) q('scheme-field').setAttribute('hidden', ''); else q('scheme-field').removeAttribute('hidden');
    });
    q('scheme').addEventListener('change', clear);

    q('convert').addEventListener('click', async () => {
      clear();
      fail('');
      const text = input.value;
      if (!text.trim()) { fail(t('Paste a signer key file or its 24 words.')); return; }
      let res;
      try {
        res = await ctx.backend.signers.recovery({ input: text, scheme: isFile(text) ? undefined : (q('scheme').value || SCHEMES[0][0]) });
      } catch (err) {
        if (ctx.isCurrent()) fail((err && err.message) || String(err));
        return;
      }
      if (!ctx.isCurrent() || input.value !== text) return;
      result = res;
      input.value = ''; // the secret is shown on request below, not left in a text box
      const panel = (role, label) => h`<div class="hold-reveal" data-role="${role}">
          <span class="label">${label}</span>
          <span class="key-mask masked" data-role="mask">•••• •••• •••• •••• •••• ••••</span>
          <button class="btn block hold-btn" type="button" data-role="hold"><span class="fill"></span>${raw(icons.eye())}${t('Hold to reveal')}</button>
          <button class="btn block" type="button" data-role="timed"></button>
          ${role === 'file' ? raw(h`<button class="btn block" type="button" data-role="copy">${raw(icons.copy())}${t('Copy key file')}</button>`) : ''}
        </div>`;
      out.innerHTML = h`<div class="card stack">
        <div class="banner"><span class="ic">${raw(icons.shield())}</span><span><span class="banner-title">${t('Compare this address with the one you know')}</span>${t('Any valid 24 words make some key. It is yours only if the address and scheme match.')}</span></div>
        <div class="field"><span class="label">${t('Signer address')}</span><span class="mono" data-role="address"></span></div>
        <div class="field"><span class="label">${t('Signature scheme')}</span><span class="mono" data-role="scheme-out"></span></div>
        <div class="field"><span class="label">${t('Public key')}</span><span class="mono truncate" data-role="public-key"></span>
          <button class="btn sm" type="button" data-role="copy-pk">${t('Copy public key')}</button></div>
        ${raw(panel('phrase', t('Recovery phrase')))}
        <p class="caption">${t('The words are always in English.')}</p>
        ${raw(panel('file', t('Key file')))}
        <p class="caption">${t('Save the key file as the signer had it, readable only by you (chmod 600).')}</p>
      </div>`;
      q('address').textContent = res.address;
      q('scheme-out').textContent = res.scheme;
      q('public-key').textContent = res.public_key;
      q('copy-pk').addEventListener('click', async () => {
        await ctx.backend.platform.copy(res.public_key);
        if (ctx.isCurrent()) ctx.toast(t('Copied'), { kind: 'positive' });
      });
      reveals = [
        wireSecretReveal(q('phrase'), { getSecret: () => result && result.phrase, paint: paintPhrase, showMs: PHRASE_SHOW_MS }),
        wireSecretReveal(q('file'), {
          getSecret: () => result && result.key_file,
          copy: (s) => ctx.backend.platform.copy(s),
          onCopied: () => { if (ctx.isCurrent()) ctx.toast(t('Copied'), { kind: 'positive' }); },
        }),
      ];
    });
    return () => { clear(); input.value = ''; };
  },
});
