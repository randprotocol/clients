// Onboarding: welcome → create/import → backup. No wallet exists yet for welcome/create/import
// (resolveRoute only reaches these while `!exists`); by the time `backup` renders, the wallet
// does exist (wallet.create/import already ran), which is why backup is reachable through the
// normal "unlocked" routing branch. resolveRoute also refuses to route back to welcome/create/
// import once a wallet exists, but the create/import submit handlers check again themselves
// (defence in depth — see wirePasswordForm) rather than trust that they were only ever reached
// while there is no wallet.
import { h, raw, on } from '../lib/dom.js';
import { icons } from '../lib/icons.js';
import { registerScreen } from '../app.js';
import { markInvalid, markValid } from '../lib/forms.js';
import { paintField } from '../lib/entropy.js';
import { paintPhrase, pickPositions, wordMatches, wordsOf, checkFieldsMarkup } from '../lib/phrase.js';
import { t } from '../i18n.js';

/** The strength meter's caption for a 0–4 score; read at each change so it follows the language. */
function strengthLabel(score) {
  return [t('Enter at least 10 characters'), t('Weak'), t('Fair'), t('Good'), t('Strong')][score];
}

/** A rough 0–4 estimate from length and character variety — good enough to nudge, not a policy. */
function scorePassword(pw) {
  if (!pw || pw.length < 10) return 0;
  let variety = 0;
  if (/[a-z]/.test(pw)) variety++;
  if (/[A-Z]/.test(pw)) variety++;
  if (/[0-9]/.test(pw)) variety++;
  if (/[^A-Za-z0-9]/.test(pw)) variety++;
  let score = 1;
  if (pw.length >= 14) score++;
  if (pw.length >= 20 || variety >= 3) score++;
  if (pw.length >= 24 && variety >= 2) score++;
  return Math.min(score, 4);
}

// ---------------------------------------------------------------------------------- welcome ---
registerScreen('welcome', {
  render() {
    return h`
      <div class="onboard">
        <div class="plate" aria-hidden="true"><canvas class="field"></canvas><span class="plate-word">rand</span></div>
        <div class="stack tight">
          <h1 class="title">${t('Rand Wallet')}</h1>
          <p class="subtitle pitch">${t('A shielded wallet for the Rand network. Balances and history stay private — every send is proved on this device.')}</p>
        </div>
        <div class="onboard-actions">
          <button class="btn btn-primary block" type="button" data-go="create">${t('Create a new wallet')}</button>
          <button class="btn block" type="button" data-go="import">${t('I already have a wallet')}</button>
        </div>
        <p class="caption onboard-foot">${raw(icons.shield())}${t('Your keys stay on this device unless you pair a prover you run.')}</p>
      </div>`;
  },
  // There is no address yet, so the welcome plate is the network's own field: the same seed on
  // every device, which makes it the product's face rather than any one wallet's.
  after(ctx, root) {
    const canvas = root.querySelector('.plate canvas.field');
    const field = canvas ? paintField(canvas, { seed: 'rand', cell: 4 }) : null;
    return () => field?.destroy();
  },
});

// ----------------------------------------------------------------------------- create/import ---
function passwordFormMarkup({ mode }) {
  const isImport = mode === 'import';
  return h`
    <div class="topbar">
      <button class="btn-icon icon-flip" type="button" data-go="welcome" aria-label="${t('Back')}">${raw(icons.chevron())}</button>
      <span class="topbar-title">${isImport ? t('Import wallet') : t('Create wallet')}</span>
      <span class="spacer"></span>
    </div>
    <div class="onboard form">
      <form novalidate class="stack loose">
        ${isImport ? raw(h`
        <label class="field">
          <span class="label">${t('Recovery phrase')}</span>
          <textarea name="key" rows="4" spellcheck="false" autocomplete="off" autocapitalize="none" autocorrect="off" dir="ltr" placeholder="${t('Type or paste your 24 words')}" aria-describedby="key-hint"></textarea>
          <span class="hint" id="key-hint">${t('The 24 words you wrote down. A 64-character recovery key or a wallet.key.json works too.')}</span>
          <span class="error" id="key-error">${t('Enter your recovery phrase.')}</span>
        </label>`) : ''}
        <label class="field">
          <span class="label">${isImport ? t('New password') : t('Password')}</span>
          <input name="password" type="password" autocomplete="new-password" minlength="10" aria-describedby="password-hint">
          <span class="strength" data-level="0">
            <span class="strength-track">
              <span class="strength-bar"></span><span class="strength-bar"></span><span class="strength-bar"></span><span class="strength-bar"></span>
            </span>
            <span class="strength-label">${strengthLabel(0)}</span>
          </span>
          <span class="hint" id="password-hint">${t('Unlocks this wallet on this device only — it is never sent anywhere.')}</span>
          <span class="error" id="password-error">${t('Use at least 10 characters.')}</span>
        </label>
        <label class="field">
          <span class="label">${t('Confirm password')}</span>
          <input name="confirm" type="password" autocomplete="new-password" aria-describedby="confirm-hint">
          <span class="hint" id="confirm-hint">${t('Type it once more.')}</span>
          <span class="error" id="confirm-error">${t('Passwords do not match.')}</span>
        </label>
        <button class="btn btn-primary block" type="submit">${isImport ? t('Import wallet') : t('Create wallet')}</button>
      </form>
    </div>`;
}

function wirePasswordForm(ctx, root, { mode }) {
  const isImport = mode === 'import';
  const form = root.querySelector('form');
  const pwField = form.querySelector('input[name=password]');
  const confirmField = form.querySelector('input[name=confirm]');
  const pwWrap = pwField.closest('.field');
  const confirmWrap = confirmField.closest('.field');
  const strengthEl = form.querySelector('.strength');
  const strengthText = strengthEl.querySelector('.strength-label');
  const keyField = isImport ? form.querySelector('textarea[name=key]') : null;
  const keyWrap = keyField ? keyField.closest('.field') : null;

  const offInput = on(form, 'input[name=password]', 'input', (_evt, input) => {
    const score = scorePassword(input.value);
    strengthEl.dataset.level = String(score);
    strengthText.textContent = strengthLabel(score);
    if (input.value.length >= 10) markValid(pwWrap, pwField, 'password-hint');
  });

  // CLI-1002 (audit v14): one create/import at a time. The backend derives the vault key for a
  // few hundred milliseconds before anything is stored, and a second submit in that window (a
  // double click, Enter held down) used to start a second wallet — the backup screen then showed
  // a recovery key the vault did not hold. The backend refuses that itself now; this guard is the
  // screen's own half, and the disabled button is what tells the user the first click was heard.
  const submitBtn = form.querySelector('button[type=submit]');
  let inFlight = false;
  function setBusy(busy) {
    inFlight = busy;
    if (!submitBtn) return;
    submitBtn.disabled = busy;
    if (busy) submitBtn.setAttribute('aria-busy', 'true');
    else submitBtn.removeAttribute('aria-busy');
  }

  async function onSubmit(evt) {
    evt.preventDefault();
    if (inFlight) return;
    let ok = true;
    if (keyField) {
      if (!keyField.value.trim()) { markInvalid(keyWrap, keyField, 'key-error'); ok = false; }
      else markValid(keyWrap, keyField, 'key-hint');
    }
    if (pwField.value.length < 10) { markInvalid(pwWrap, pwField, 'password-error'); ok = false; }
    else markValid(pwWrap, pwField, 'password-hint');
    if (confirmField.value !== pwField.value || confirmField.value === '') {
      markInvalid(confirmWrap, confirmField, 'confirm-error'); ok = false;
    } else markValid(confirmWrap, confirmField, 'confirm-hint');
    if (!ok) return;

    // Taken synchronously, before the first await: a second submit event dispatched in the same
    // turn finds it set.
    setBusy(true);
    try {
      // Defence in depth: resolveRoute already refuses to route here once a wallet exists, so this
      // should be unreachable in normal use — but this handler must never call wallet.create/import
      // a second time over an existing wallet (that overwrites, i.e. destroys, the current keys),
      // so it checks again itself rather than trust routing alone.
      if (await ctx.backend.wallet.exists()) {
        ctx.toast(t('A wallet already exists on this device.'), { kind: 'negative' });
        ctx.go('#home');
        return;
      }

      // Through the shell, not backend.wallet.create/import directly: a new wallet is a new
      // session, and ctx.createWallet/importWallet start it *before* this returns, so #backup
      // below renders inside the new session (and can still read its own spend key).
      if (isImport) await ctx.importWallet(keyField.value.trim(), pwField.value);
      else await ctx.createWallet(pwField.value);
      pwField.value = '';
      confirmField.value = '';
      if (keyField) keyField.value = '';
      // Awaited, so the button stays disabled until this form has been replaced by #backup.
      await ctx.go('#backup');
    } catch (err) {
      const message = (err && err.message) || t('Could not create the wallet.');
      pwWrap.querySelector('.error').textContent = message;
      markInvalid(pwWrap, pwField, 'password-error');
      ctx.toast(message, { kind: 'negative' });
    } finally {
      setBusy(false);
    }
  }
  form.addEventListener('submit', onSubmit);

  return () => { offInput(); };
}

registerScreen('create', {
  render: () => passwordFormMarkup({ mode: 'create' }),
  after: (ctx, root) => wirePasswordForm(ctx, root, { mode: 'create' }),
});

registerScreen('import', {
  render: () => passwordFormMarkup({ mode: 'import' }),
  after: (ctx, root) => wirePasswordForm(ctx, root, { mode: 'import' }),
});

// ----------------------------------------------------------------------------------- backup ---
const PHRASE_MASK = '•••• •••• •••• •••• •••• •••• •••• ••••';

registerScreen('backup', {
  nav: false, // a security gate — no tab bar/sidebar to tab away through mid-flow
  render() {
    return h`
      <div class="topbar"><span class="topbar-title">${t('Back up your wallet')}</span></div>
      <div class="onboard form">
        <div class="stack loose">
          <div class="banner">
            <span class="ic">${raw(icons.shield())}</span>
            <span><span class="banner-title">${t('Save your recovery phrase')}</span>${t('These 24 words are your wallet. Anyone who has them can spend your funds, and without them a lost ' +
              'device means lost funds. Write them down in order and keep them offline. You can view them again in Settings with your password.')}</span>
          </div>
          <div class="hold-reveal" data-role="show-step">
            <span class="key-mask masked" data-role="key">${PHRASE_MASK}</span>
            <button class="btn block hold-btn" type="button" data-role="hold">
              <span class="fill"></span>${raw(icons.eye())}${t('Hold to reveal')}
            </button>
          </div>
          <form novalidate class="stack" data-role="check-form" hidden>
            <span class="hint">${t('The words are always in English.')}</span>
            <button class="btn block" type="button" data-role="written">${t('I have written them down')}</button>
          </form>
          <form novalidate class="stack" data-role="words-form" hidden>
            <span class="label">${t('Enter these words from your written copy.')}</span>
            <div class="stack" data-role="words"></div>
            <p class="error field-error" data-role="words-error" role="alert" hidden>${t('That does not match. Check your written copy.')}</p>
            <button class="btn block" type="button" data-role="again">${t('Show the words again')}</button>
            <button class="btn btn-primary block" type="submit">${t('Continue')}</button>
          </form>
        </div>
      </div>`;
  },
  async after(ctx, root) {
    let phrase = null;
    try {
      phrase = await ctx.backend.wallet.recoveryPhrase();
    } catch {
      if (ctx.isCurrent()) ctx.toast(t('Could not load your recovery phrase.'), { kind: 'negative' });
    }
    // The user may have navigated away while the phrase was being made. Drop it on the floor
    // rather than wiring up a screen that is no longer on display: `phrase` goes out of scope with
    // this function, so it is never written anywhere at all.
    if (!ctx.isCurrent()) { phrase = null; return; }

    const mask = root.querySelector('[data-role="key"]');
    const holdBtn = root.querySelector('[data-role="hold"]');
    const showStep = root.querySelector('[data-role="show-step"]');
    const writtenForm = root.querySelector('[data-role="check-form"]');
    const form = root.querySelector('[data-role="words-form"]');
    const fields = root.querySelector('[data-role="words"]');
    const errorEl = root.querySelector('[data-role="words-error"]');
    let holdTimer = null;
    let revealed = false;
    let positions = [];

    function remask() {
      mask.textContent = PHRASE_MASK;
      mask.classList.add('masked');
    }
    function reveal() {
      if (!phrase) return;
      revealed = true;
      paintPhrase(mask, phrase); // the only place the words are ever written: text nodes in here
      mask.classList.remove('masked');
      holdBtn.classList.remove('holding');
      holdBtn.hidden = true;
      writtenForm.hidden = false;
    }
    function startHold(evt) {
      evt.preventDefault();
      if (!phrase) return;
      holdBtn.classList.add('holding');
      clearTimeout(holdTimer);
      holdTimer = setTimeout(reveal, 650);
    }
    function cancelHold() {
      holdBtn.classList.remove('holding');
      clearTimeout(holdTimer);
    }
    holdBtn.addEventListener('pointerdown', startHold);
    holdBtn.addEventListener('pointerup', cancelHold);
    holdBtn.addEventListener('pointerleave', cancelHold);
    holdBtn.addEventListener('pointercancel', cancelHold);
    holdBtn.addEventListener('keydown', (evt) => {
      if (evt.key === 'Enter' || evt.key === ' ') startHold(evt);
    });
    holdBtn.addEventListener('keyup', cancelHold);

    // The words leave the screen before three of them are asked for, or the check proves nothing.
    root.querySelector('[data-role="written"]').addEventListener('click', () => {
      if (!revealed || !phrase) return;
      remask();
      positions = pickPositions(wordsOf(phrase).length);
      fields.innerHTML = checkFieldsMarkup(positions);
      errorEl.setAttribute('hidden', '');
      showStep.hidden = true;
      writtenForm.hidden = true;
      form.hidden = false;
      const first = fields.querySelector('input');
      if (first && typeof first.focus === 'function') first.focus();
    });
    root.querySelector('[data-role="again"]').addEventListener('click', () => {
      fields.textContent = '';
      form.hidden = true;
      showStep.hidden = false;
      reveal();
    });

    form.addEventListener('submit', (evt) => {
      evt.preventDefault();
      const inputs = [...fields.querySelectorAll('input')];
      const ok = revealed && phrase && positions.length > 0 && inputs.length === positions.length
        && inputs.every((input, i) => wordMatches(phrase, positions[i], input.value));
      if (!ok) {
        errorEl.removeAttribute('hidden');
        return;
      }
      cleanup();
      ctx.go('#home');
    });

    function cleanup() {
      phrase = null;
      mask.textContent = '';
      mask.classList.add('masked');
      fields.textContent = '';
      clearTimeout(holdTimer);
    }
    return cleanup;
  },
});
