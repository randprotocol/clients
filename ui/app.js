// App shell shared by every wallet screen: router, theme, the locked/unlocked gate, and
// navigation (tab bar when compact, sidebar when wide). Screens register themselves with
// `registerScreen` and only ever talk to the `ctx` object `mount()` hands them — never to
// `document`/`window`/the concrete backend shell directly (besides through `ctx.backend`).
import { h, raw, on } from './lib/dom.js';
import { t, setLocale, resolveLocale, localeInfo } from './i18n.js';
import { assertBackend, BACKEND_SHAPE } from './backend.js';
import { icons } from './lib/icons.js';
import { shortAddress } from './lib/format.js';
import { brandMarkup } from './lib/entropy.js';
import {
  parseHash, routeHash, routeGo, isParentRoute, planPanes,
  createPane, createRenderToken, TWO_PANE_QUERY,
} from './lib/panes.js';

// Screens registered so far, `#name` → { render(ctx, arg), after?(ctx, root), tab? }. Registering
// is a module-level, import-time side effect (each screens/*.js file calls `registerScreen` when
// imported) — the registry itself is shared across every `mount()` call in a process, but all
// per-mount state (routing, sheets, toasts, in-flight tracking) lives inside `mount()`'s closure.
const screens = new Map();

/**
 * Registers a screen. `render` may be sync or return a Promise<string> (an `h`-built string).
 *
 * Options beyond `render`/`after`/`tab`/`nav`, added in task 1.7 for the wide two-pane layout —
 * all optional, and every screen registered before it behaves exactly as it did:
 *
 *   pane: 'detail'            this screen is the *detail of a list*. On a wide viewport it renders
 *                             into `<aside class="detail">` beside its parent instead of replacing
 *                             the content pane. Compact and the popup are unaffected.
 *   parent(arg, from)         → the parent's hash. `from` is the shell's memory of the last list
 *                             route the user was on (see `isParentRoute`), or null on a deep link,
 *                             so a screen can keep the user's own list and still have a default.
 *                             Required for `pane: 'detail'` to get a second pane at all.
 *   detailEmpty: '…'          this screen is a list whose detail column stays reserved, with this
 *                             sentence in it, while nothing is selected. A function returning the
 *                             sentence is read at each render, so `() => t('…')` follows the
 *                             language.
 */
export function registerScreen(name, def) {
  if (!def || typeof def.render !== 'function') throw new Error(`registerScreen(${name}): render is required`);
  screens.set(name, def);
}

// Labels are functions: the language can change while the app is mounted, so a label is read at
// each render, never at import.
const TABS = [
  { name: 'home', label: () => t('Home'), icon: 'home' },
  { name: 'activity', label: () => t('Activity'), icon: 'activity' },
  { name: 'explore', label: () => t('Explore'), icon: 'compass' },
  { name: 'settings', label: () => t('Settings'), icon: 'settings' },
];
const WIDE_AT = 900; // keep in sync with tokens.css --wide-at

// The only `ctx.state` keys that survive the end of a wallet session: device-level UI preferences
// that are not derived from any wallet. Everything else in `ctx.state` is wallet data by default
// and is dropped — a new key is only added here if it is genuinely account-independent.
const SESSION_SAFE_STATE_KEYS = ['theme', 'locale'];

// Wallet methods after which a different wallet (or none) is being looked at. Each one ends the
// wallet session; see the interception in mount() and `ctx.session` below.
const SESSION_ENDING_WALLET_METHODS = ['lock', 'wipe', 'unlock', 'create', 'import'];

// Optional backend methods that are *not* operations and must be forwarded synchronously, exactly
// as the backend defined them, rather than wrapped into promise-returning tracked calls:
//   wallet.onLocked(cb)   returns the unsubscribe function — a Promise instead of it is useless
//   wallet.noteActivity() fire-and-forget, called on every (throttled) user event
//   sync.onChanged(cb)    likewise a subscription: another tab finished, refresh from the cache
// See `trackGroup`.
const SYNC_PASSTHROUGH = { wallet: ['onLocked', 'noteActivity'], sync: ['onChanged'] };

/**
 * The network chip's text, derived from `settings.get().chainId` — never a chain number written
 * into a screen. A numeric id reads as "Chain 14"; anything else (a named network some other
 * shell reports) is shown as given, escaped by `h` at the call site.
 */
function networkLabel(chainId) {
  if (chainId === undefined || chainId === null || chainId === '') return t('Not connected');
  return /^\d+$/.test(String(chainId)) ? t('Chain {id}', { id: chainId }) : String(chainId);
}

function route(name, arg) {
  return arg === undefined ? { name } : { name, arg };
}

const PRE_WALLET_SCREENS = ['create', 'import', 'backup'];
// Once a wallet exists on the device, create/import/welcome must never render again — reaching
// wallet.create()/wallet.import() a second time would overwrite (and lose) the existing keys.
// `backup` is deliberately not in this list: it stays reachable, but only through the "unlocked"
// branch below (immediately after wallet.create()/import() itself flips `exists` to true), never
// through the `!exists` branch above.
const ONBOARDING_ONLY_SCREENS = ['welcome', 'create', 'import'];

/**
 * Pure routing decision, exported for tests. `hash` is the raw `location.hash` (leading `#`
 * optional).
 *
 *   exists  unlocked  hash names…              → resolves to
 *   false   —         create/import/backup      the requested screen
 *   false   —         anything else             welcome
 *   true    false     anything                  lock (create/import/welcome included — a locked
 *                                                device never re-exposes them)
 *   true    true      welcome/create/import      home (a wallet already exists; never re-run
 *                                                create/import over it)
 *   true    true      empty                      home
 *   true    true      anything else (incl.       the requested screen
 *                      backup, asset/1, …)
 */
export function resolveRoute({ exists, unlocked }, hash) {
  const { name, arg } = parseHash(hash);
  if (!exists) {
    return PRE_WALLET_SCREENS.includes(name) ? route(name, arg) : route('welcome');
  }
  if (!unlocked) return route('lock');
  if (!name || ONBOARDING_ONLY_SCREENS.includes(name)) return route('home');
  return route(name, arg);
}

/**
 * Wraps a backend group so every call is visible to `onCall` (for `app.idle()`).
 *
 * Two things this must not assume about `orig`, because a real shell's backend is not the
 * object-literal the fake is:
 *   * **its methods may live on a prototype.** A shell that writes `class ChromeWallet { async
 *     exists() {…} }` has *no* own enumerable keys at all, so an `Object.keys(orig)` copy silently
 *     produced an empty group and the app died on its first call. Every property on the whole
 *     prototype chain (down to, but not including, `Object.prototype`) is considered.
 *   * **it may carry more than BACKEND_SHAPE names.** `platform.name` is a plain string field;
 *     `platform.ensureHostPermission` / `platform.openFlowInTab` are optional functions only some
 *     shells have; a whole optional group (a future `bridge`) is not in BACKEND_SHAPE either.
 *     Everything present is carried over, so a screen can feature-detect it the usual way.
 *
 * Calls are also normalised: a method that throws *synchronously* (a shell's guard clause, e.g.
 * "no wallet unlocked") becomes a rejected promise, so every caller can rely on the one failure
 * channel the Backend contract describes.
 */
function trackGroup(orig, declared, onCall, passthrough = []) {
  const g = {};
  const track = (fn) => (...args) => {
    let p;
    try { p = Promise.resolve(fn.apply(orig, args)); } catch (err) { p = Promise.reject(err); }
    onCall(p);
    return p;
  };
  // A subscription is not an operation: `wallet.onLocked(cb)` answers with the *unsubscribe
  // function*, and `wallet.noteActivity()` answers with nothing and must cost nothing. Wrapping
  // either in `Promise.resolve` hands the caller a Promise where it expected a function — a
  // screen that took the result and called it would throw — and makes `app.idle()` wait on a
  // registration that was never work. These are bound to the original and returned untouched.
  const wrap = (key, fn) => (passthrough.includes(key) ? fn.bind(orig) : track(fn));
  const add = (key, descriptor) => {
    if (key === 'constructor' || Object.prototype.hasOwnProperty.call(g, key)) return;
    if (descriptor.get || descriptor.set) {
      // An accessor is *forwarded*, never read here. Reading it at mount would run a getter that
      // may be expensive, may throw, or may be lazily constructing the very thing it guards — and
      // the copy would then be a stale snapshot of a value the shell meant to compute per read.
      Object.defineProperty(g, key, {
        configurable: true,
        enumerable: true,
        get() {
          const value = orig[key];
          return typeof value === 'function' ? wrap(key, value) : value;
        },
      });
      return;
    }
    if (typeof descriptor.value === 'function') g[key] = wrap(key, descriptor.value);
    else if (descriptor.value !== undefined) g[key] = descriptor.value;
  };
  for (let o = orig; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    for (const key of Object.getOwnPropertyNames(o)) add(key, Object.getOwnPropertyDescriptor(o, key));
  }
  // Anything BACKEND_SHAPE names that no descriptor turned up — a Proxy-backed backend, say —
  // still has to be wrapped, even though that does mean reading it.
  for (const key of declared) {
    if (Object.prototype.hasOwnProperty.call(g, key)) continue;
    let value;
    try { value = orig[key]; } catch { continue; }
    if (typeof value === 'function') g[key] = wrap(key, value);
  }
  return g;
}

/**
 * Replaces one method on a *wrapped* group with `fn`.
 *
 * Plain assignment is not enough: `trackGroup` forwards an accessor property with a getter and no
 * setter, so a shell that exposes `sync.scan` (or one of the session-ending `wallet.*` methods) as
 * a getter would make `group.method = …` throw "Cannot set property … which has only a getter" —
 * an ES module is always strict — and the app would fail to mount at all.
 */
function defineMethod(group, name, fn) {
  Object.defineProperty(group, name, { value: fn, writable: true, configurable: true, enumerable: true });
}

/** Wraps every backend group (the BACKEND_SHAPE ones, plus any optional group a shell adds). */
function trackedBackend(backend, onCall) {
  const wrapped = {};
  const groups = new Set(Object.keys(BACKEND_SHAPE));
  for (const [key, value] of Object.entries(backend)) {
    // A group is an object of methods; `calls` (the fake's array of recorded calls) and any other
    // non-group field on the backend itself is left alone.
    if (value && typeof value === 'object' && !Array.isArray(value)) groups.add(key);
  }
  for (const group of groups) {
    const orig = backend[group];
    if (!orig || typeof orig !== 'object') continue;
    wrapped[group] = trackGroup(orig, BACKEND_SHAPE[group] || [], onCall, SYNC_PASSTHROUGH[group] || []);
  }
  return wrapped;
}

// A screen's own heading, in the order the screens actually write one: an explicit
// `[data-autofocus]` opt-in first, then the page title (`<h1>`, visible or `.sr-only`), then a
// topbar's title, then any other title, then the first focusable control.
//
// A *list* of selectors, tried one at a time, rather than one `h1, .topbar-title, .title` query:
// `querySelector` answers in document order, not in selector order, so the single query silently
// preferred whichever came first in the markup. On the asset detail that is the topbar's `wETH`
// rather than the screen's own `<h1 class="title">Wrapped Ether</h1>` — so the heading a screen
// reader announced on arrival was the abbreviation, not the name.
const SCREEN_START_SELECTORS = ['[data-autofocus]', 'h1', '.topbar-title', '.title'];

/**
 * Where focus goes after a route change that left it nowhere.
 *
 * A browser drops focus to `<body>` whenever the focused node is removed — which is exactly what
 * happens when a wallet session ends under an open sheet (lock → Wipe → wipe: the sheet's button
 * is torn down, then the app navigates). Focus on `<body>` means a keyboard or screen-reader user
 * starts the next screen from the very top of the document, past the nav, with no announcement of
 * where they now are. So: if focus is on `<body>` or on a node that is no longer in the document,
 * move it to the new screen's start. If the user's focus is somewhere real, it is left alone.
 */
function focusScreenStart(mainEl) {
  const active = document.activeElement;
  if (active && active !== document.body && document.body.contains(active)) return;
  focusPaneStart(mainEl);
}

/**
 * Moves focus to a pane's own start, whatever focus was doing before.
 *
 * `focusScreenStart` only *rescues* focus that has nowhere to be; opening the detail pane is the
 * opposite case — the user asked for that pane, focus is on the row they clicked (somewhere very
 * real), and a keyboard or screen-reader user has to be taken to what just appeared. The one
 * exception is the arrow keys, where focus deliberately stays in the list; the shell suppresses
 * this call for those (see `focusStaysInList` in mount()).
 */
function focusPaneStart(paneEl) {
  let target = null;
  for (const selector of SCREEN_START_SELECTORS) {
    target = paneEl.querySelector(selector);
    if (target) break;
  }
  if (!target) target = focusableIn(paneEl)[0];
  if (!target || typeof target.focus !== 'function') return;
  // A heading is not focusable on its own; `tabindex="-1"` makes it focusable programmatically
  // without adding it to the tab order.
  if (!target.hasAttribute('tabindex') && !/^(A|BUTTON|INPUT|SELECT|TEXTAREA)$/.test(target.tagName)) {
    target.setAttribute('tabindex', '-1');
  }
  target.focus();
}

function focusableIn(root) {
  return Array.from(root.querySelectorAll(
    'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
  ));
}

let sheetIdSeq = 0;

// The built-in screens (onboarding + lock) register themselves as a side effect of being
// imported. They are loaded dynamically, the first time `mount()` runs, rather than with a
// static `import` at module scope: app.js ↔ screens/*.js is a genuine cycle (registerScreen is
// defined here, screens/*.js call it), and a static import of a cycle partner runs that partner's
// whole module body — including its top-level `registerScreen(...)` calls — before this module's
// own top-level code (the `screens` map) has executed, which throws. A dynamic import inside the
// already-async `mount()` sidesteps that: by the time `mount()` runs, this module has fully
// finished evaluating.
let screensLoaded = null;
function ensureBuiltinScreensLoaded() {
  if (!screensLoaded) {
    screensLoaded = Promise.all([
      import('./screens/onboarding.js'),
      import('./screens/lock.js'),
      import('./screens/home.js'),
      import('./screens/asset.js'),
      import('./screens/activity.js'),
      import('./screens/detail.js'),
      import('./screens/receive.js'),
      import('./screens/contacts.js'),
      import('./screens/signers.js'),
      import('./screens/signer-recovery.js'),
      import('./screens/faucet.js'),
      import('./screens/send.js'),
      import('./screens/swap.js'),
      import('./screens/withdraw.js'),
      import('./screens/settings.js'),
      import('./screens/explore.js'),
    ]);
  }
  return screensLoaded;
}

/**
 * `mount(container, backend, { mode = 'app' } = {})` — throws (via `assertBackend`) if `backend`
 * does not satisfy BACKEND_SHAPE. Renders into `container`; sets `document.documentElement`'s
 * theme and `document.body`'s compact/wide/popup/sidebar classes (these are page-level, not
 * container-scoped, so the real shells should mount into `document.body`). Returns
 * `{ go(hash), idle(), destroy() }`.
 */
export async function mount(container, backend, { mode = 'app' } = {}) {
  assertBackend(backend);
  // `popup` (the toolbar's 360×600) and `sidebar` (a browser side panel: the window's full height,
  // as wide as the user drags it) are both a phone-shaped column that never goes wide.
  const narrow = mode === 'popup' || mode === 'sidebar';
  await ensureBuiltinScreensLoaded();

  const inflight = new Set();
  function trackTask(p) {
    inflight.add(p);
    p.finally(() => inflight.delete(p)).catch(() => {});
  }
  const backendApi = trackedBackend(backend, trackTask);

  let renderSeq = 0;
  let renderPromise = null;
  let destroyed = false;

  // ---- the two panes ----
  // Each pane is an independent screen instance: its own element, its own per-render token
  // (`ctx.isCurrent()`/`ctx.signal`), its own `after()` cleanup and its own route key. A render
  // touches a pane only when that pane's key changes, which is what keeps a list mounted — and
  // un-re-fetched — while the detail beside it is swapped.
  let originParentHash = null; // the last *list* route the user was on; a route string, nothing more
  let detailClose = null;      // { go, parentHash } while a detail pane is open
  let selectedGo = null;       // the open detail as `data-go` writes it, or null
  const selectedListeners = new Set();
  let focusStaysInList = false; // set for one render by the arrow keys

  // ---- wallet session ----
  // One session is one stretch of one wallet being looked at. It ends the moment *who is looking*
  // changes — lock, wipe, unlock, create, import, destroy — and everything derived from the
  // previous wallet has to end with it: `ctx.state` is emptied and `ctx.session.signal` aborts, so
  // an in-flight scan started under the old wallet can neither be attached to nor painted under
  // the new one. Screens never end a session themselves: the shell intercepts the five wallet
  // methods that change who is looking (see SESSION_ENDING_WALLET_METHODS below), so a screen
  // added later cannot forget to — the `ctx.lockWallet()`-style helpers are naming, not the
  // mechanism.
  let sessionSeq = 0;
  let session = null;
  let abortSession = () => {};
  function startSession() {
    sessionSeq += 1;
    const ac = typeof AbortController === 'function' ? new AbortController() : null;
    abortSession = ac ? () => ac.abort() : () => {};
    // Frozen and minimal: a screen may hold on to the object it was given and compare its `id`
    // with `ctx.session.id` later, so it must not be something a screen can quietly change.
    session = Object.freeze({ id: sessionSeq, signal: ac ? ac.signal : undefined });
    return session;
  }
  startSession();

  function endSession() {
    try { abortSession(); } catch { /* an already-aborted controller */ }
    closeSheet(); // a dialog belongs to the session that opened it
    setPinnedChip(null); // and so does anything pinned in the nav by it
    // …and so does everything the two-pane layout remembers about *where in this wallet* the user
    // was. `originParentHash` is only a route string, but `selectedGo` and `detailClose.go` carry
    // a transaction hash — wallet-derived data, and the next wallet inherits none of it. A deep
    // link into the new wallet falls back to the screen's own default parent.
    originParentHash = null;
    setSelected(null);
    detailClose = null;
    const carried = {};
    for (const key of SESSION_SAFE_STATE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(ctx.state, key)) carried[key] = ctx.state[key];
    }
    // Empty the old object as well as replacing it: a screen may already be holding a reference
    // to it, and that reference must not keep the previous wallet's data reachable.
    for (const key of Object.keys(ctx.state)) delete ctx.state[key];
    ctx.state = carried;
    return startSession();
  }

  const mainEl = document.createElement('main');
  mainEl.className = 'app';
  // The wide layout's third column. It is inserted only while something is in it: `base.css`
  // reserves the column with `body.wide:has(.detail)`, so an always-present empty aside would push
  // the content column off centre on every single-pane screen.
  const detailEl = document.createElement('aside');
  detailEl.className = 'detail';
  const contentPane = createPane(mainEl, 'content');
  const detailPane = createPane(detailEl, 'detail');
  const sidebarEl = document.createElement('nav');
  sidebarEl.className = 'sidebar';
  const tabbarEl = document.createElement('nav');
  tabbarEl.className = 'tabbar';
  const toastArea = document.createElement('div');
  toastArea.className = 'toast-area';
  toastArea.setAttribute('aria-live', 'polite');
  toastArea.setAttribute('role', 'status');
  container.append(mainEl, toastArea);

  // ---- theme and language ----
  const settings = await backendApi.settings.get();
  document.documentElement.dataset.theme = settings.theme || 'system';
  // The language is chosen before the first render, from the setting or else the device; a
  // dictionary that fails to load is reported to the console and the wallet comes up in English.
  async function applyLocale(setting) {
    const device = (typeof navigator !== 'undefined' && navigator.languages) || [];
    const code = resolveLocale(setting, device);
    let inForce = code;
    try {
      await setLocale(code);
    } catch (err) {
      console.error(`rand-wallet: the ${code} dictionary could not be loaded`, err);
      inForce = await setLocale('en');
    }
    const info = localeInfo(inForce);
    document.documentElement.lang = info.tag;
    document.documentElement.dir = info.dir;
    return inForce;
  }
  await applyLocale(settings.locale);

  // ---- compact / wide ----
  // The 3-column wide grid (sidebar | app | detail) only makes sense once there is a sidebar to
  // put in it, i.e. once the wallet is unlocked — welcome/create/import/lock stay a single
  // centred column even on a wide viewport, the same as they would on the popup or a phone.
  // Two breakpoints, not one. `WIDE_AT` (900) brings in the sidebar; `TWO_PANE_AT` (1080, see
  // ui/lib/panes.js for the arithmetic) is the width at which there is room for a *second pane*
  // without one of the two ending up narrower than the single column it replaced. Between them
  // the layout is sidebar + one content pane, and a detail route replaces that pane exactly as it
  // does on a phone.
  let mql = null;
  let mqlListener = null;
  let twoPaneMql = null;
  let twoPaneListener = null;
  let viewportWide = false;
  let viewportTwoPane = false;
  let lastUnlocked = false;
  /** The wide layout is on: a sidebar and a desktop-width column. */
  function wideLayout() {
    return !narrow && viewportWide && lastUnlocked;
  }
  /** …and there is room to put a detail beside it. */
  function twoPaneLayout() {
    return !narrow && viewportTwoPane && lastUnlocked;
  }
  function applyBodyLayout() {
    const wide = wideLayout();
    document.body.classList.toggle('wide', wide);
    document.body.classList.toggle('compact', !wide);
    // Never leave the two-pane grid on a layout that has no second column; doRender sets it when
    // a detail column is actually mounted.
    if (!wide) document.body.classList.remove('two-pane');
  }
  if (narrow) {
    document.body.classList.add('compact', mode);
  } else {
    document.body.classList.remove('popup', 'sidebar');
    if (typeof matchMedia === 'function') {
      const listen = (list, fn) => {
        if (typeof list.addEventListener === 'function') list.addEventListener('change', fn);
        else if (typeof list.addListener === 'function') list.addListener(fn);
      };
      mql = matchMedia(`(min-width: ${WIDE_AT}px)`);
      viewportWide = mql.matches;
      mqlListener = (e) => { viewportWide = e.matches; applyBodyLayout(); scheduleRender(); };
      listen(mql, mqlListener);
      // Crossing *this* one changes how many panes there are, not just the CSS, so it is a real
      // re-render: a transaction that was filling the content pane has to move into the detail
      // pane with its list beside it, and back. The route itself never changes. The query string
      // comes from ui/lib/panes.js, which ui/base.css mirrors — one number, two readers.
      twoPaneMql = matchMedia(TWO_PANE_QUERY);
      viewportTwoPane = twoPaneMql.matches;
      twoPaneListener = (e) => { viewportTwoPane = e.matches; scheduleRender(); };
      listen(twoPaneMql, twoPaneListener);
    }
    applyBodyLayout();
  }

  // ---- sheet / modal ----
  let sheetEl = null;
  let scrimEl = null;
  let sheetReturnFocus = null;
  let sheetKeydownHandler = null;

  function closeSheet() {
    if (!sheetEl) return;
    sheetEl.remove();
    if (scrimEl) scrimEl.remove();
    if (sheetKeydownHandler) document.removeEventListener('keydown', sheetKeydownHandler);
    sheetEl = null; scrimEl = null; sheetKeydownHandler = null;
    const toFocus = sheetReturnFocus;
    sheetReturnFocus = null;
    if (toFocus && typeof toFocus.focus === 'function') toFocus.focus();
  }

  /** Opens a sheet (a centred modal under body.wide) with `html` as its contents; closing any
   *  sheet already open first. Returns the sheet element so the caller can wire up its own
   *  buttons (`on(dialog, '[data-role="confirm"]', 'click', …)`). Escape and a scrim click close
   *  it; Tab is trapped inside; focus moves to the first focusable element on open and is
   *  restored to whatever was focused before on close. */
  function sheet(html) {
    closeSheet();
    sheetReturnFocus = document.activeElement;
    scrimEl = document.createElement('div');
    scrimEl.className = 'scrim';
    sheetEl = document.createElement('div');
    sheetEl.className = 'sheet';
    sheetEl.setAttribute('role', 'dialog');
    sheetEl.setAttribute('aria-modal', 'true');
    sheetEl.innerHTML = html;
    const titleEl = sheetEl.querySelector('.sheet-title, .modal-title');
    if (titleEl) {
      if (!titleEl.id) titleEl.id = `sheet-title-${++sheetIdSeq}`;
      sheetEl.setAttribute('aria-labelledby', titleEl.id);
    }
    scrimEl.addEventListener('click', closeSheet);
    sheetKeydownHandler = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); closeSheet(); return; }
      if (e.key === 'Tab') {
        const items = focusableIn(sheetEl);
        if (items.length === 0) return;
        const first = items[0], last = items[items.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener('keydown', sheetKeydownHandler);
    container.append(scrimEl, sheetEl);
    const focusables = focusableIn(sheetEl);
    if (focusables.length) focusables[0].focus();
    else { sheetEl.setAttribute('tabindex', '-1'); sheetEl.focus(); }
    return sheetEl;
  }

  // ---- toasts ----
  function toast(message, { kind } = {}) {
    const el = document.createElement('div');
    el.className = kind ? `toast ${kind}` : 'toast';
    const icName = kind === 'positive' ? 'check' : kind === 'negative' ? 'warning' : null;
    el.innerHTML = h`${icName ? raw(`<span class="ic">${icons[icName]()}</span>`) : ''}<span>${message}</span>`;
    toastArea.append(el);
    setTimeout(() => el.remove(), 2600);
  }

  // ---- ctx handed to every screen ----
  // This is the *base* ctx: everything that lives as long as the mount. Each render gets its own
  // view of it (`Object.create(baseCtx)` + `isCurrent`/`signal`, see doRender) so a screen can
  // tell whether it is still the screen on display after an await — `ctx.state`, `ctx.go`,
  // `ctx.toast`, `ctx.sheet`, `ctx.backend` all resolve through the prototype to the objects
  // below, so they are shared, identical and mutable across renders exactly as before.
  const ctx = {
    backend: backendApi,
    go,
    toast,
    sheet,
    closeSheet,
    setPinnedChip,
    state: {},
    mode,
    canProve: backendApi.send.canProve,
    // ---- the wide layout's second pane (task 1.7) ----
    // `pane` is set per render ('content' | 'detail') in renderPane(); it is declared here so the
    // base ctx has the whole shape even for the screens that never look at it.
    pane: 'content',
    /** The detail currently open, as `data-go` writes it (`'tx/0x…'`), or null. */
    get selected() { return selectedGo; },
    /** Notified whenever `ctx.selected` changes. Returns its own unsubscribe. */
    onSelectedChange(fn) {
      if (typeof fn !== 'function') return () => {};
      selectedListeners.add(fn);
      return () => selectedListeners.delete(fn);
    },
    // The current session, read fresh every time: a screen that captured `ctx.session` at render
    // time keeps the object it was given, and comparing its `.id` with `ctx.session.id` later is
    // how it tells that the wallet underneath it changed.
    get session() { return session; },
    endSession,
    // The names screens should use for a wallet transition. They read better than
    // `ctx.backend.wallet.lock()` and they document the side effect — but the session is ended by
    // the interception above, not by these, so a screen that reaches for `ctx.backend.wallet.*`
    // anyway still cannot leave a session behind.
    lockWallet: () => backendApi.wallet.lock(),
    wipeWallet: () => backendApi.wallet.wipe(),
    unlockWallet: (password) => backendApi.wallet.unlock(password),
    createWallet: (password) => backendApi.wallet.create(password),
    importWallet: (secret, password) => backendApi.wallet.import(secret, password),
    /**
     * Changes the language: persists the setting (`'auto'` or a code), loads the dictionary, sets
     * `<html lang dir>` and re-renders the screen on display. Resolves to the code in force.
     */
    async setLocale(value) {
      await backendApi.settings.set({ locale: value });
      const code = await applyLocale(value);
      await scheduleRender();
      return code;
    },
  };

  // Every `sync.scan` is counted, started and finished, on session-scoped state. Nothing in the
  // shell uses the numbers; the send flow does, to decide whether the user has had a chance to see
  // whether a transfer whose outcome it could not establish is on chain after all (see
  // ui/screens/send/state.js). The shell is where this belongs because every backend call goes
  // through it, so a scan started by *any* screen counts — the one home starts on mount just as
  // much as the one the send flow starts deliberately.
  //
  // Two separate numbers on purpose: `scansStarted` is the ordinal handed to each call, and
  // `scansConfirmed` is the highest ordinal to have *fulfilled*. A rejected or aborted scan read
  // nothing, so it never moves the second one.
  //
  // **The state object is captured at the call, not resolved at the answer.** `endSession()`
  // *replaces* `ctx.state`, so a scan started under one wallet may fulfil long after another one
  // is on screen; writing its ordinal into the new session's counters would leave that session
  // with `scansConfirmed` set while its own `scansStarted` is back at 0 — and the send flow's
  // unknown-outcome gate (lifted the moment `scansConfirmed > atStarted`) would be lifted before
  // any scan had run under that wallet at all. A scan from an ended session credits nothing.
  const origScan = backendApi.sync.scan;
  if (typeof origScan === 'function') {
    defineMethod(backendApi.sync, 'scan', (...args) => {
      const state = ctx.state; // this session's state object, captured synchronously
      const ordinal = (state.scansStarted = (state.scansStarted || 0) + 1);
      const p = origScan(...args);
      p.then(
        () => {
          if (ctx.state !== state) return; // the wallet under it changed; this proves nothing
          if (ordinal > (state.scansConfirmed || 0)) state.scansConfirmed = ordinal;
        },
        () => { /* a scan that failed saw nothing */ },
      );
      return p;
    });
  }

  // One place, not five call sites: every wallet method that changes *who is looking* ends the
  // session the moment it succeeds — before the caller's `await` resumes, so a handler that
  // navigates straight afterwards (create → #backup) is already inside the new session. A failure
  // (a wrong password) changes nothing.
  for (const method of SESSION_ENDING_WALLET_METHODS) {
    const orig = backendApi.wallet[method];
    if (typeof orig !== 'function') continue;
    defineMethod(backendApi.wallet, method, (...args) => {
      const p = (async () => {
        const result = await orig(...args);
        endSession();
        return result;
      })();
      // Tracked like any other backend call: this outer promise settles *after* the inner one (it
      // still has to end the session), so `app.idle()` has to know about it too, or it can return
      // in the window between the wallet method answering and the session actually ending.
      trackTask(p);
      return p;
    });
  }

  function navLink(tab, activeName, variant) {
    const active = tab.name === activeName;
    const cls = variant === 'tab' ? (active ? 'tab on' : 'tab') : (active ? 'nav-item on' : 'nav-item');
    const current = active ? raw(' aria-current="page"') : '';
    return h`<a class="${cls}" href="#${tab.name}" data-go="${tab.name}"${current}>${raw(icons[tab.icon]())}${tab.label()}</a>`;
  }

  function renderTabbar(activeName) {
    tabbarEl.innerHTML = h`
      <div class="tabbar-notice" data-role="pinned"></div>
      <div class="tabbar-inner">${raw(TABS.map((t) => navLink(t, activeName, 'tab')).join(''))}</div>`;
  }

  function renderSidebar(activeName) {
    sidebarEl.innerHTML = h`
      <div class="sidebar-inner">
        ${raw(brandMarkup())}
        ${raw(TABS.map((t) => navLink(t, activeName, 'nav-item')).join(''))}
        <div class="sidebar-foot stack tight">
          <span data-role="pinned"></span>
          <span class="chip"><span class="dot"></span>${networkLabel(settings.chainId)}</span>
          <button class="btn sm block" type="button" data-action="lock">${raw(icons.lock())}${t('Lock')}</button>
        </div>
      </div>`;
  }

  // ---- pinned chip ----
  // One small, persistent chip in the nav, for work that outlives the screen that started it: the
  // send flow uses it for "Proving… 02:41", so a proof the user walked away from is still visible
  // and one tap from being watched again. It belongs to the wallet session (a lock clears it), it
  // is re-painted after every nav re-render, and its text is escaped like anything else.
  let pinnedChip = null;

  function paintPinnedChip() {
    const done = pinnedChip && pinnedChip.kind === 'positive';
    const markup = pinnedChip
      ? h`<a class="chip ${done ? 'positive' : 'warn'}" href="#${pinnedChip.go}" data-go="${pinnedChip.go}">${raw(done ? icons.check() : '<span class="dot busy"></span>')}${pinnedChip.text}</a>`
      : '';
    for (const slot of [sidebarEl, tabbarEl]) {
      const el = slot.querySelector('[data-role="pinned"]');
      if (el) el.innerHTML = markup;
    }
  }

  /** Pins (or, with `null`, clears) the nav chip. `{text, go, kind}` — `go` is a route name, as
   *  `data-go` takes it, and `kind` is `'warn'` (the default: something is under way) or
   *  `'positive'` (it finished). Cleared automatically when the wallet session ends. */
  function setPinnedChip(chip) {
    pinnedChip = chip && chip.text
      ? { text: String(chip.text), go: String(chip.go || 'home'), kind: chip.kind === 'positive' ? 'positive' : 'warn' }
      : null;
    paintPinnedChip();
  }

  const fallbackScreen = {
    async render() {
      const info = await ctx.backend.wallet.info().catch(() => null);
      return h`
        <div class="topbar">${raw(brandMarkup())}</div>
        <div class="card stack">
          <span class="title">${t('More is on the way')}</span>
          <span class="subtitle">${t('This screen ships in a later task. Your wallet is unlocked and ready.')}</span>
          ${info ? raw(h`<div class="kv"><span class="k">${t('Address')}</span><span class="v mono">${shortAddress(info.address)}</span></div>`) : ''}
        </div>`;
    },
  };

  /** The placeholder in a reserved-but-empty detail column. Inert markup, not a screen. */
  function detailEmptyMarkup(text) {
    return h`
      <div class="detail-empty">
        <span class="ic">${raw(icons.activity())}</span>
        <span>${text}</span>
      </div>`;
  }

  /**
   * Mounts one screen into one pane: its own render token, its own view of `ctx`, its own
   * `after()` cleanup. Everything the single-pane version did, done twice a render at most.
   */
  async function renderPane(pane, screen, r, key) {
    // Structurally safe, whatever the caller did: whatever this pane held is torn down *here* —
    // its cleanup run exactly once and dropped — before anything new is mounted. The router is
    // careful not to call this for a pane it is reusing, but a future slip must not be able to
    // leave a live screen's cleanup orphaned; that is what strands a revealed secret in a
    // detached node with its listeners still attached.
    pane.retire();
    const token = createRenderToken();
    const myEpoch = pane.claim(key, token);
    // Two names for one fact, kept in step by `retire()`/`claim()`: `isCurrent()` is what a
    // *screen* asks ("am I still on display?"), `mine()` is what this function asks ("does this
    // pane still belong to this mount?"). A route that comes back cannot forge the epoch.
    const mine = () => !destroyed && pane.epoch === myEpoch;
    const screenCtx = Object.create(ctx);
    screenCtx.isCurrent = () => token.alive && !destroyed;
    screenCtx.signal = token.signal;
    screenCtx.pane = pane.name;

    let markup = '';
    try {
      markup = (await screen.render(screenCtx, r.arg)) || '';
    } catch (err) {
      console.error('rand-wallet: screen render failed', err);
      markup = h`<div class="banner negative"><span class="ic">${raw(icons.warning())}</span><span><span class="banner-title">${t('Something went wrong')}</span>${t('This screen could not be shown.')}</span></div>`;
    }
    // Past the commit point the epoch, not the sequence number, is the authority: a newer render
    // that resolved to the destination already on screen returns without committing, and must not
    // stop this one from finishing the job it is halfway through.
    if (!mine()) return myEpoch;
    pane.el.innerHTML = markup;

    if (typeof screen.after !== 'function') return myEpoch;
    try {
      // `r.arg` (the `#name/arg` suffix, e.g. the index in `#asset/1` or the hash in `#tx/0x…`)
      // is a third, optional argument — added in task 1.4 for the asset/tx/note detail screens,
      // which need to know which one they are showing once their markup is already in the DOM
      // (`render(ctx, arg)` already gets it; `after` didn't). Purely additive: every screen
      // registered before this task takes only `(ctx, root)` and ignores the third argument.
      const cleanup = await screen.after(screenCtx, pane.el, r.arg);
      if (!mine()) { if (typeof cleanup === 'function') { try { cleanup(); } catch { /* stale */ } } return myEpoch; }
      if (typeof cleanup === 'function') pane.cleanup = cleanup;
    } catch (err) {
      console.error('rand-wallet: screen after() failed', err);
    }
    return myEpoch;
  }

  async function doRender() {
    if (destroyed) return;
    const mySeq = ++renderSeq;

    let exists = false, unlocked = false;
    try {
      exists = await backendApi.wallet.exists();
      unlocked = exists && await backendApi.wallet.isUnlocked();
    } catch (err) {
      console.error('rand-wallet: failed to read wallet state', err);
    }
    if (destroyed || mySeq !== renderSeq) return;

    const r = resolveRoute({ exists, unlocked }, location.hash || '');
    if (destroyed || mySeq !== renderSeq) return;

    // If the requested hash actually resolved somewhere else (e.g. #create once a wallet already
    // exists — see ONBOARDING_ONLY_SCREENS above — refuses and lands on home), keep location.hash
    // truthful: it must name the screen that is about to render, not the one that was asked for
    // and refused, otherwise the address bar and the screen on it disagree.
    const { name: requestedName } = parseHash(location.hash || '');
    if (requestedName !== '' && requestedName !== r.name) {
      const canonical = routeHash(r);
      if (location.hash !== canonical) location.hash = canonical;
      // The assignment above may have synchronously re-entered this function (this test
      // environment dispatches `hashchange` synchronously; see dom-env.mjs) and started a newer
      // render — if so, let that one finish the job instead of doubling up on it.
      if (destroyed || mySeq !== renderSeq) return;
    }

    const screen = screens.get(r.name) || fallbackScreen;
    // A screen can opt out of nav even while unlocked (`nav: false`) — used by `backup`, a
    // security gate the user should not be able to tab away from mid-flow. The wide grid follows
    // nav visibility: without a sidebar to put in its first column it would just leave a blank
    // gutter (see applyBodyLayout), so `backup`, the lock screen and onboarding are never
    // two-pane either. The *flows* (send, receive, faucet, settings) do keep their sidebar; they
    // are single-pane simply because they are not `pane: 'detail'` screens, which is
    // `planPanes`'s decision, not this line's.
    const showNav = unlocked && screen.nav !== false;
    // Two panes need the second breakpoint, not the first: between 900 and TWO_PANE_AT there is
    // a sidebar but no room to split what is left.
    const twoPane = showNav && !narrow && viewportTwoPane;

    // ---- who goes where ----
    const plan = planPanes({
      route: r, screen, twoPane, from: originParentHash, lookup: (name) => screens.get(name),
    });
    const contentKey = `${unlocked ? '1' : '0'}:${plan.content.name}:${plan.content.arg ?? ''}`;
    // `detailEmpty` may be a function (read at each render, so it follows the language) or, as
    // before, a string.
    const detailEmpty = typeof plan.contentScreen.detailEmpty === 'function' ? plan.contentScreen.detailEmpty() : plan.contentScreen.detailEmpty;
    const emptyText = !plan.detail && twoPane && typeof detailEmpty === 'string'
      ? detailEmpty
      : null;
    // The placeholder is part of what is on screen, so it is part of the key — otherwise a list
    // that starts reserving its column would never get one painted. The NUL prefix is simply a
    // character no route name can contain, so a placeholder key can never collide with a real one.
    const detailKey = plan.detail
      ? `${plan.detail.name}:${plan.detail.arg ?? ''}`
      : (emptyText ? `\u0000empty:${emptyText}` : '');

    // A real browser fires `hashchange` asynchronously (a task, not a microtask), so go()'s own
    // explicit render and the native event it triggers both land here — the second one after the
    // first has already finished. Rebuilding the DOM a second time for the exact same destination
    // would blow away whatever the user has since typed into the screen that render #1 produced,
    // so a repeat of what is already on screen — in *both* panes — is a no-op. Neither pane's
    // token is retired here: nothing about either is being replaced.
    const contentChanged = contentKey !== contentPane.key;
    const detailChanged = detailKey !== detailPane.key;
    // The arrow keys navigate *and* keep focus in the list; every other way of opening a detail
    // takes focus to it. Read here rather than at the top of this function: `go()` starts two
    // renders (its own, and the one the browser's `hashchange` triggers), the first of which
    // retires itself above without ever committing — reading the flag earlier would let that
    // discarded render swallow it, and the render that actually commits would steal the focus.
    const keepFocusInList = focusStaysInList;
    focusStaysInList = false;
    if (!contentChanged && !detailChanged) return;

    // ---- commit point: from here on, whatever each changed pane held is gone ----
    // What was open, and whether this navigation is that detail being *closed* — a move to its own
    // parent — rather than an ordinary one. Read before `detailClose`/`selectedGo` move on.
    //
    // Deliberately not "the detail pane became empty": closing a transaction whose parent is
    // `#asset/<i>` lands on a route that is itself a detail (home + the asset), so the pane is
    // still full. It is still a close, and focus still owes the user the row they came from.
    const closedDetailGo = detailChanged ? selectedGo : null;
    const wasClose = !!closedDetailGo && !!detailClose && detailClose.parentHash === routeHash(r);
    // The epochs this render is writing against. A pane it is *not* touching keeps the epoch it
    // already has — if a newer render remounts that one, this render has to notice and stop, and
    // its key coming back around must not be able to convince it otherwise. `retire()`/`claim()`
    // move the epoch on; nothing moves it back.
    let myContentEpoch = contentPane.epoch;
    let myDetailEpoch = detailPane.epoch;
    const owns = () => !destroyed
      && contentPane.epoch === myContentEpoch
      && detailPane.epoch === myDetailEpoch;
    // Only the URL's own route is remembered as an origin — not the parent the plan just chose,
    // which would be remembering our own answer, and not a detail route, which is not a list.
    if (isParentRoute(r.name)) originParentHash = routeHash(r);
    // Before either pane renders: a list screen reads `ctx.selected` as it paints, and a list
    // screen that is *staying* mounted is told to move its marker instead of re-rendering.
    setSelected(plan.detail ? routeGo(plan.detail) : null);
    detailClose = plan.detail ? { go: routeGo(plan.detail), parentHash: routeHash(plan.content) } : null;

    // ---- nav ----
    // The active tab follows the *content* pane: with a transaction open beside the activity list,
    // it is still Activity the user is in.
    const activeTab = plan.contentScreen.tab || plan.content.name;
    lastUnlocked = showNav;
    applyBodyLayout();
    document.body.classList.toggle('nav-on', showNav);
    if (showNav) {
      if (!container.contains(sidebarEl)) container.insertBefore(sidebarEl, mainEl);
      if (!container.contains(tabbarEl)) container.append(tabbarEl);
      renderSidebar(activeTab);
      renderTabbar(activeTab);
      paintPinnedChip(); // the nav was just rebuilt, so the chip has to be put back
    } else {
      if (container.contains(sidebarEl)) sidebarEl.remove();
      if (container.contains(tabbarEl)) tabbarEl.remove();
    }

    // ---- the panes ----
    // Rendering a pane is an await, so a newer render can commit while this one is inside it —
    // and a newer render that changed only the *other* pane deliberately leaves this render's
    // screen alive (nothing about its pane is being replaced), so `isCurrent()` inside renderPane
    // does not stop this render here. `owns()` is the other half, and it is checked after every
    // await: a pane whose epoch has moved on belongs to a newer render and must not be touched.
    if (contentChanged) {
      myContentEpoch = await renderPane(contentPane, plan.contentScreen, plan.content, contentKey);
    }
    if (!owns()) return;
    if (detailChanged) {
      if (plan.detail || emptyText) {
        if (!container.contains(detailEl)) container.insertBefore(detailEl, mainEl.nextSibling);
      }
      if (plan.detail) {
        myDetailEpoch = await renderPane(detailPane, plan.detailScreen, plan.detail, detailKey);
      } else {
        // No screen to mount, so the retire this pane needs is done here rather than by
        // renderPane — the placeholder and the empty column are inert markup, not instances.
        myDetailEpoch = detailPane.retire();
        detailPane.key = detailKey;
        if (emptyText) detailEl.innerHTML = detailEmptyMarkup(emptyText);
        else { detailEl.innerHTML = ''; detailEl.remove(); }
      }
    }
    if (!owns()) return;
    // The grid's third and fourth columns exist only while a detail column does. A class the
    // shell sets, rather than `:has(.detail)`, so an engine without `:has()` still lays this out.
    document.body.classList.toggle('two-pane', container.contains(detailEl));

    // ---- focus ----
    // Last, so a screen that placed focus itself (an `input.focus()` in its own `after()`) wins.
    if (keepFocusInList) return;
    if (wasClose) {
      // A close, not a navigation: focus goes back to the row that opened the detail. Usually
      // that row is still in the content pane, which a close never re-renders — but closing a
      // transaction whose parent was an asset lands on `#asset/<i>`, i.e. home + the asset, and
      // the row is now inside the *detail* pane.
      focusClosedRow(closedDetailGo);
    } else if (detailChanged && plan.detail) {
      focusPaneStart(detailEl);
    } else if (contentChanged) {
      focusScreenStart(mainEl);
    }
  }

  /**
   * Focus the row `go` names, wherever it ended up, after its detail was closed.
   *
   * The detail pane is searched first: a route can list the same transaction in both panes (home
   * in the content pane and the asset beside it both show that transfer), and the one the user's
   * attention just moved to is the one that should take focus. Falling back, the pane that is
   * actually on screen gets its own start rather than nothing at all.
   */
  function focusClosedRow(go) {
    const panes = container.contains(detailEl) ? [detailEl, mainEl] : [mainEl];
    for (const paneEl of panes) {
      const row = go
        ? [...paneEl.querySelectorAll('[data-go]')].find((el) => el.getAttribute('data-go') === go)
        : null;
      if (row && typeof row.focus === 'function') { row.focus(); return; }
    }
    if (container.contains(detailEl)) focusPaneStart(detailEl);
    else focusScreenStart(mainEl);
  }

  function setSelected(next) {
    if (next === selectedGo) return;
    selectedGo = next;
    for (const fn of [...selectedListeners]) {
      try { fn(selectedGo); } catch (err) { console.error('rand-wallet: selection listener failed', err); }
    }
  }

  /** Closes the detail pane by navigating to its parent — the one place closing is defined. */
  function closeDetail() {
    if (!detailClose) return false;
    go(detailClose.parentHash);
    return true;
  }

  function scheduleRender() {
    const p = doRender();
    renderPromise = p;
    p.finally(() => { if (renderPromise === p) renderPromise = null; }).catch(() => {});
    return p;
  }

  function go(hash) {
    const next = hash ? (String(hash).startsWith('#') ? String(hash) : `#${hash}`) : '';
    if (location.hash !== next) location.hash = next;
    return scheduleRender();
  }

  async function idle() {
    // Await the current render and any backend call in flight (including ones kicked off by a
    // screen's own event handlers, e.g. a form submit), looping in case settling one spawns
    // another — never a timeout, per the app.idle() contract.
    //
    // The queue going empty is not the same as the work being finished: a handler that awaited one
    // of these promises resumes on a *later* microtask, and what it does next (call another
    // backend method, navigate) has not been queued yet at the instant the last promise settles.
    // The previous version allowed for that with a fixed number of `await Promise.resolve()`
    // passes — a magic number that silently decided how many hops a screen was allowed to take.
    // Instead each pass ends with one macrotask hop (`setTimeout(…, 0)`), which by definition runs
    // only once the whole microtask queue has drained, however deep it is; the loop ends the first
    // time a full pass finds nothing new, and still never gives up early.
    for (;;) {
      const pending = [...inflight];
      if (renderPromise) pending.push(renderPromise);
      if (pending.length > 0) await Promise.allSettled(pending);
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (inflight.size === 0 && !renderPromise) return;
    }
  }

  const offHashchange = (() => {
    const handler = () => scheduleRender();
    window.addEventListener('hashchange', handler);
    return () => window.removeEventListener('hashchange', handler);
  })();

  const offGoClicks = on(container, '[data-go]', 'click', (evt, matched) => {
    evt.preventDefault();
    const dest = matched.getAttribute('data-go');
    // Clicking the row that is already open closes its detail pane, the way a selected item in a
    // two-pane list does everywhere else. Only from the list itself: a link inside the detail
    // pane pointing at its own route still navigates.
    if (detailClose && dest === detailClose.go && mainEl.contains(matched) && closeDetail()) return;
    go(dest);
  });

  const offCloseDetail = on(container, '[data-action="close-detail"]', 'click', (evt) => {
    evt.preventDefault();
    closeDetail();
  });

  // ---- Escape closes the detail pane ----
  // Only when no sheet is open: a sheet is modal, its own handler owns Escape, and closing the
  // pane underneath it would be answering a key the user aimed at the dialog.
  const offDetailEscape = (() => {
    const handler = (evt) => {
      if (destroyed || evt.key !== 'Escape' || sheetEl || !detailClose) return;
      evt.preventDefault();
      closeDetail();
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  })();

  // ---- Up/Down along a list, in the wide layout ----
  // What makes a two-pane list feel native: the arrows move to the adjacent row and open it
  // beside the list, while focus stays on the row (so the next arrow continues from there rather
  // than from wherever the detail pane put it). Enter and Space are untouched — they are a
  // `<button>`'s own click. Compact and the popup never see this: there is no second pane to open
  // into, and hijacking the arrows would only break scrolling.
  const offRowArrows = (() => {
    const handler = (evt) => {
      if (destroyed || sheetEl) return;
      if (evt.key !== 'ArrowDown' && evt.key !== 'ArrowUp') return;
      // A modified arrow is somebody else's shortcut — the browser's (Cmd+↓ = end of page on
      // macOS), the platform's, or a selection gesture. Never ours.
      if (evt.metaKey || evt.ctrlKey || evt.altKey || evt.shiftKey) return;
      if (!twoPaneLayout()) return;
      const target = evt.target instanceof Element ? evt.target : null;
      // …and inside anything editable the arrows belong to the caret, not to the list.
      if (target && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)) return;
      const row = target && target.closest('.row[data-go]');
      if (!row || !mainEl.contains(row)) return;
      const rows = [...mainEl.querySelectorAll('.row[data-go]')];
      const i = rows.indexOf(row);
      if (i === -1) return;
      const next = rows[i + (evt.key === 'ArrowDown' ? 1 : -1)];
      if (!next) return;
      evt.preventDefault();
      next.focus();
      const dest = next.getAttribute('data-go');
      const def = screens.get(parseHash(dest).name);
      // A row that leads somewhere full-screen (a flow, another list) is not opened by an arrow
      // key — moving the highlight must never navigate away from the list being moved along.
      if (!def || def.pane !== 'detail') return;
      focusStaysInList = true;
      go(`#${dest}`);
    };
    container.addEventListener('keydown', handler);
    return () => container.removeEventListener('keydown', handler);
  })();

  const offLockClicks = on(container, '[data-action="lock"]', 'click', async (evt) => {
    evt.preventDefault();
    await ctx.lockWallet();
    go('#lock');
  });

  // ---- telling the backend the user is still here ----
  // A backend's idle timer has to measure *the user being away*, and the only thing that knows
  // about the user is the shell. Backend traffic is not evidence of a person: a screen that
  // re-scans on a timer, a poll, a background refresh would all keep an abandoned wallet unlocked
  // for ever if they counted. So the backend restarts its timer on exactly this and nothing else.
  //
  // Throttled hard (once per 5 s) because these fire continuously while someone types or scrolls,
  // and taken off the *raw* backend so it is the backend's own synchronous, fire-and-forget method
  // rather than a tracked call `app.idle()` would then have to wait on.
  const ACTIVITY_THROTTLE_MS = 5000;
  const ACTIVITY_EVENTS = ['pointerdown', 'keydown', 'wheel', 'touchstart'];
  const offActivity = (() => {
    const note = backend.wallet && backend.wallet.noteActivity;
    if (typeof note !== 'function') return () => {};
    let lastAt = 0;
    const handler = () => {
      const now = Date.now();
      if (now - lastAt < ACTIVITY_THROTTLE_MS) return;
      lastAt = now;
      // Fire and forget: a backend that throws here must not break the user's keystroke.
      try { note.call(backend.wallet); } catch (err) { console.error('rand-wallet: noteActivity failed', err); }
    };
    for (const type of ACTIVITY_EVENTS) container.addEventListener(type, handler, { passive: true });
    return () => { for (const type of ACTIVITY_EVENTS) container.removeEventListener(type, handler); };
  })();

  // A lock the *backend* decided on — every real shell locks on an idle timer built from
  // `settings.autoLockMin`. The five wallet methods the shell intercepts cover locks the user
  // asked for; this covers the ones nobody asked for. Optional in the contract (see
  // ui/backend.js): a backend that cannot lock itself simply has no `onLocked`.
  const offLocked = (() => {
    // Deliberately the *raw* backend, not `backendApi`: `trackGroup` turns every method into one
    // that returns a promise (so `app.idle()` can wait on it), which is right for a wallet
    // operation and wrong for registering a listener — the unsubscribe function would come back
    // wrapped in a Promise and could never be called. Subscribing is not a backend call.
    const subscribe = backend.wallet && backend.wallet.onLocked;
    if (typeof subscribe !== 'function') return () => {};
    let unsubscribe;
    try {
      unsubscribe = subscribe.call(backend.wallet, () => {
        if (destroyed) return;
        // The same two steps as an intercepted `lock()`: everything derived from that wallet ends,
        // then the lock screen. `resolveRoute` would send us there anyway, but only at the next
        // render — and the screen on display is showing the previous wallet's data until then.
        endSession();
        go('#lock');
      });
    } catch (err) {
      console.error('rand-wallet: backend.wallet.onLocked failed', err);
      return () => {};
    }
    return typeof unsubscribe === 'function' ? unsubscribe : () => {};
  })();

  await scheduleRender();

  return {
    go,
    idle,
    /** The current wallet session, `{ id, signal }` — the same object screens get as `ctx.session`. */
    get session() { return session; },
    /**
     * Diagnostic view of the two panes, for tests and for a shell's own assertions: per pane the
     * mounted route key, its monotonic mount epoch and whether it owns a cleanup — which is what
     * makes "exactly one live instance per pane, zero orphaned cleanups" checkable from outside.
     * Route data only; nothing here is not already in `location.hash`.
     */
    debugPanes() {
      return {
        content: contentPane.debug(),
        detail: detailPane.debug(),
        selected: selectedGo,
        closeTo: detailClose ? detailClose.parentHash : null,
      };
    },
    destroy() {
      destroyed = true;
      // Every token dead first, both panes, so nothing a cleanup does can still be painted by a
      // screen that is mid-await.
      contentPane.retireToken();
      detailPane.retireToken();
      offHashchange();
      offGoClicks();
      offCloseDetail();
      offDetailEscape();
      offRowArrows();
      offLockClicks();
      offActivity();
      try { offLocked(); } catch { /* a backend that dropped its own listener */ }
      for (const [list, fn] of [[mql, mqlListener], [twoPaneMql, twoPaneListener]]) {
        if (!list || !fn) continue;
        if (typeof list.removeEventListener === 'function') list.removeEventListener('change', fn);
        else if (typeof list.removeListener === 'function') list.removeListener(fn);
      }
      // The detail's cleanup first: it is the inner screen, and it is the one holding a secret.
      detailPane.runCleanup();
      contentPane.runCleanup();
      contentPane.key = null;
      detailPane.key = null;
      selectedListeners.clear();
      selectedGo = null;
      detailClose = null;
      // Ends the session last, so the screen's own cleanup has already run: aborts the signal,
      // closes any sheet and empties ctx.state, exactly as a lock would.
      endSession();
      // …and then the backend releases whatever it holds outside itself (a BroadcastChannel, a
      // port, a watcher). Optional in the contract; taken off the raw backend, like the other
      // lifecycle methods, and never allowed to fail a teardown.
      if (typeof backend.dispose === 'function') {
        try { backend.dispose(); } catch (err) { console.error('rand-wallet: backend.dispose() failed', err); }
      }
      container.textContent = '';
      document.body.classList.remove('compact', 'wide', 'popup', 'sidebar', 'nav-on', 'two-pane');
    },
  };
}
