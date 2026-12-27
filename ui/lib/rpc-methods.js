// The wallet's typed RPC surface, generated from ONE table instead of hand-copied per client.
//
// `ui/engine/rpc.js` builds two kinds of client — a failover POOL and a single-URL PINNED
// client — and until task 5.1 each hand-wrote its own subset of the node's ~15 most-used methods
// as `(args..., options) => call(wireName, [args...], options)`. That list had drifted well behind
// the vendored node (`core/vendor/fullnode/crates/randprotocol-node/src/rpc.rs`), which now
// dispatches 51 `rand_` methods. This file is the one place that list lives: `METHODS` names every
// method the node's dispatch table answers (see the "covers exactly the methods the vendored node
// dispatches" test in `ui/test/rpc-methods.test.mjs`, which pins the *set* — not the tool's own
// guess — against that source file), and `typed(call)` turns it into one async function per
// method, over whichever `call(method, params, options)` it is given.
//
// `rand_syncStatus` is `rand_status`'s alias (the dispatch arm is `"rand_syncStatus" |
// "rand_status" => {...}`) and is not a separate entry; `rand_getBalance`/`rand_getAccount`/
// `rand_getAssetBalance` are pre-account-removal names the dispatch table still refuses by name
// (`-32601`, to give a clear error rather than "method not allowed") and are not real methods.
//
// Every entry's `params` is the ORDERED list of positional arguments the wallet's own code passes
// today (or, for a method nothing calls yet, the minimum the node requires) — never the full set
// of a node parameter that happens to be optional. `rand_mint` accepts an optional second
// `amount`, `rand_getAnchor` an optional `height`, `rand_getCommitments` an optional `limit`, and
// so on (see `core/vendor/fullnode/docs/rpc.md`); this table lists only what the convenience
// method actually exposes, because `typed()` slices the caller's own argument list to `params`'s
// LENGTH — the names are documentation, the length is what decides where the trailing options
// object (`{signal}`) is found. Padding a method's `params` out to every node-optional argument
// would silently turn a caller's trailing `{signal}` into a bogus positional argument.
export const RPC_NAMESPACE = 'rand'; // the node's; see rpc.md §"Methods" / rpc.rs's dispatch table

// name → {params: [...names], explore?: 'group'}. `explore` is a hint for a future explorer
// screen grouping (network / assets / bridge / lookup); it is metadata only and never read here.
export const METHODS = {
  // -- identity, chain & node info ----------------------------------------------------------
  chainId: { params: [] },
  tokenInfo: { params: [] },
  status: { params: [], explore: 'network' },
  getHead: { params: [], explore: 'network' },
  getEpoch: { params: [], explore: 'network' },
  getValidators: { params: [], explore: 'network' },
  getPeers: { params: [], explore: 'network' },
  getSupply: { params: [], explore: 'network' },
  getVersion: { params: [] },
  getGenesisHash: { params: [] },
  getHealth: { params: [] },
  getLimits: { params: [] },
  getMempoolInfo: { params: [] },
  getEmission: { params: [] },
  // The validator set's RAND/USD vote (`fees.usd_subsidy`, fullnode v0.8.0); nothing calls it yet.
  getRandPrice: { params: [] },
  // The genesis vesting register (fullnode v0.5.11, docs/rpc.md §rand_getVesting…); nothing in the
  // wallet calls these yet. Each lists only the parameters the node requires: `rand_getVesting`'s
  // `at_ms` is optional.
  getVesting: { params: ['id'] },
  getVestingSummary: { params: [] },
  getVestingSchedule: { params: ['fromMs', 'toMs', 'stepMs'] },

  // -- the commitment tree & notes -----------------------------------------------------------
  getTreeInfo: { params: [] },
  getAnchor: { params: [] },
  getWitness: { params: ['index'] },
  getWitnesses: { params: ['indices'] },
  getCommitments: { params: ['from', 'limit'] },
  // The same page with each envelope cut to its 1 208-byte head (fullnode v0.8.0; `-32601` on an
  // older node). Listed for the table; this wallet still scans with `getCommitments`.
  getScanLeaves: { params: ['from', 'limit'] },
  getNullifiers: { params: ['fromHeight', 'limit'] },
  getCompactBlocks: { params: ['fromHeight', 'toHeight'] },

  // -- node-held viewing keys (explorer-style scanning) --------------------------------------
  importViewingKey: { params: ['viewingKey'] },
  getViewingNotes: { params: ['viewingKey'] },
  // Loopback-only on the node (it forgets an imported viewing key); listed because the table covers
  // every method the vendored node dispatches, not because this wallet calls it.
  removeViewingKey: { params: ['viewingKey'] },
  checkTransaction: { params: ['hash', 'key'] },

  // -- programs -------------------------------------------------------------------------------
  getProgram: { params: ['id'], explore: 'lookup' },
  getProgramPublic: { params: ['id'] },
  getProgramCode: { params: ['id'], explore: 'lookup' },
  // RPL-2 program state (genesis-gated; `{"enabled": false}` on a chain without the section).
  getProgramCell: { params: ['id', 'key'] },
  getProgramCells: { params: ['id', 'page'] },
  getProgramVault: { params: ['id'] },

  // -- transactions, blocks & receipts --------------------------------------------------------
  getTransaction: { params: ['hash'], explore: 'lookup' },
  getTransactionStatus: { params: ['hashes'] },
  getRawTransaction: { params: ['hash'] },
  getReceipt: { params: ['hash'], explore: 'lookup' },
  getReceipts: { params: ['programId', 'fromHeight', 'toHeight'] },
  getCallEnvelope: { params: ['hash'], explore: 'lookup' },
  getBlockByHeight: { params: ['height'], explore: 'lookup' },
  getBlockByHash: { params: ['hash'], explore: 'lookup' },
  getBlocks: { params: ['fromHeight', 'toHeight'] },
  getFinality: { params: ['heightOrHash'] },
  getProposer: { params: ['view'] },
  // Admission by vote (fullnode v0.6.8): which node addresses the validators admitted.
  getAdmitted: { params: [] },
  // The legacy (pre-PQ-agility) keys still holding level-3 roles at the tip (fullnode v0.8.10,
  // issue #214). Operator-side: not in the node's PUBLIC_METHODS, so a public RPC refuses it.
  // Nothing in the wallet calls it.
  getPqLegacyKeys: { params: [] },

  // -- perps and multisig accounts (fullnode v0.8.0; genesis-gated, `{"enabled": false}` or a
  // refusal on a chain without the section). Nothing in the wallet calls these yet.
  getPerps: { params: [] },
  getPerpAccount: { params: ['account'] },
  getPerpAccounts: { params: ['page'] },
  getPerpInputs: { params: ['height'] },
  getMultisig: { params: ['id'] },
  // -- the reference-block window and the randomness beacon (fullnode 60a7d03, issue #168;
  // genesis-gated, `{"enabled": false}` on a chain without the section). Nothing in the wallet
  // calls these yet.
  getBlockContext: { params: ['height'] },
  getBeacon: { params: ['validator'] },

  // -- block aggregation ------------------------------------------------------------------------
  getAggregate: { params: ['hash'] },
  getAggregators: { params: [] },
  getUnsealed: { params: ['from', 'limit'] },

  // -- the bridge -------------------------------------------------------------------------------
  getBridgeState: { params: [], explore: 'bridge' },
  getBridgeBurn: { params: ['sequence'], explore: 'bridge' },
  bridgeAssetId: { params: ['tokenChain', 'tokenAddress'], explore: 'bridge' },
  getAssets: { params: [], explore: 'assets' },

  // -- the RPL token registry (chain 14) ---------------------------------------------------------
  // `rand_getTokens` is what `assets.list()` reads: every token, bridged and native, with its real
  // name, symbol, decimals, `id_text` and — for a bridged one — each backing coin. Both of its
  // arguments are optional on the node (`0` and `1000`), but this wallet PAGES the registry, so it
  // passes both and `params` is two long. `rand_getToken` and `rand_getTokenSupply` are per-token
  // lookups; the node's own docs warn that asking about one token tells the node which token the
  // caller cares about, so a wallet about to send reads the whole registry instead and these two
  // are here for an explorer view, not for the send path.
  getTokens: { params: ['fromIndex', 'limit'], explore: 'assets' },
  getToken: { params: ['token'], explore: 'lookup' },
  getTokenSupply: { params: ['token'], explore: 'assets' },

  // -- submitting & fees --------------------------------------------------------------------
  estimateFee: { params: ['shape'] },
  sendTransaction: { params: ['hex'] },
  mint: { params: ['address'] },
};

export function wireName(name) {
  return `${RPC_NAMESPACE}_${name}`;
}

/**
 * `typed(call)` — one async function per `METHODS` key, over `call(method, params, options)`.
 *
 * Each generated function takes exactly the method's declared positional arguments, in order,
 * plus one optional trailing `options` object (`{signal}`, matching every caller across
 * `ui/engine/backend-shared.js` and `ui/engine/wallet.js` today): `args.slice(0, params.length)`
 * becomes the wire `params` array — never padded past what the caller actually passed, so a
 * one-argument call to a two-`params` method (e.g. `mint(address)`, whose second `params` name
 * exists only in the node's optional-argument sense, not in this table) sends a one-element
 * array on the wire, exactly like a hand-written convenience method would — and `args[params.
 * length]` is the options object, if the caller passed one.
 */
export function typed(call) {
  const out = {};
  for (const [name, spec] of Object.entries(METHODS)) {
    const n = spec.params.length;
    const wire = wireName(name);
    out[name] = (...args) => call(wire, args.slice(0, n), args[n]);
  }
  return out;
}
