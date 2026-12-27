//! Rand Wallet core.
//!
//! Everything a lightweight client cannot do in its own language lives here: the Poseidon2 key
//! hierarchy, ML-KEM-768 + ChaCha20-Poly1305 envelopes, note commitments and nullifiers, and the
//! STARK proof of one hidden-asset bundle — four input and four output slots, slots 0–1 carrying a
//! private asset the chain never sees and slots 2–3 carrying RAND and paying the fee, so a
//! transfer of RAND, of a bridged coin and of an RPL token are one indistinguishable shape. The iOS app (Swift), the Android app (Java) and the
//! browser extensions (JavaScript) each keep their own HTTP client, note store and UI, and call
//! into this crate through one JSON entry point, [`call`], so the four clients share exactly one
//! implementation of every cryptographic rule the chain enforces.
//!
//! Nothing here performs I/O. A client pages `rand_getCommitments` and hands the rows to
//! [`scan_page`]; it fetches the anchor and the witnesses and hands them to [`prove_transfer`],
//! which returns the encoded transaction to submit. Spend keys enter as parameters and are
//! never stored.
//!
//! Wire conventions match `docs/rpc.md` of the fullnode: `Word8` values (keys, commitments,
//! nullifiers, roots, witness levels) are 64 lowercase hex characters, little-endian word by
//! word; amounts of value are decimal strings of units (1 RAND = 10^9 units), never a JSON number
//! (see [`dispatch`]'s `amount_param`); heights, leaf indices and counts are plain JSON numbers
//! (see `index_param`); addresses are `rand1` + base58 — the wallet's own, always — and a
//! recipient may also be a `rand2` (ML-KEM-1024) or `rand3` (X25519 + ML-KEM-1024) address
//! (fullnode issue #217, `ShieldedAddress::parse_any`), which the chain admits only from its KEM
//! activation height.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use randprotocol_core::gas;
use randprotocol_core::ledger::program_state::{
    self, Cell, Inflow, Payout, Transition, CONTEXT_HEADER_WORDS, MAX_PAYOUTS, MAX_READS,
    MAX_WRITES, PROGRAM_FROM,
};
use randprotocol_core::ledger::TIME_WINDOW;
use randprotocol_core::notes::{
    word8_from_hex, word8_to_hex, Bundle, Envelope, EnvelopeFormat, ShieldedAddress, Word8, DEPTH, KEM_EK_BYTES,
    MEMO_TEXT_MAX_BYTES,
};
use randprotocol_core::payment_uri::PaymentUri;
use randprotocol_core::program::{program_id_with_public, ProgramId};
use randprotocol_core::types::{BindingDomain, TX_BINDING_WORDS};
use randprotocol_core::{format_amount, parse_amount, Action, Hash, Transaction, FAUCET_MAX_UNITS};
use randprotocol_zkvm::address::{address_of, envelope_from_core, seal_note_as};
use randprotocol_core::confidential::ConfidentialExecutor;
use randprotocol_prover::wire::{fresh_reply_key, open_reply, seal_job, ProveJob, WitnessKind, WIRE_VERSION};
use randprotocol_zkvm::executor::{self, prove_auth, prove_bundle_for, ZkExecutor};
use randprotocol_zkvm::isa::Program;
use randprotocol_zkvm::hidden::{self, HiddenDigestInput, HiddenDigestInputV3, HiddenOutput, A_SLOTS, SLOTS};
use randprotocol_zkvm::machine::{Backend, FriProfile};
use randprotocol_zkvm::notes::{Note, SpendKey, ViewingKey};
use randprotocol_zkvm::pq_kem::ScanKeys;
use randprotocol_zkvm::viewing::TxKey;
use randprotocol_core::kem::KemScheme;

mod msauth;
mod recovery;

/// The RPC namespace the fullnode defines (`rand_getCommitments`, …). A wire name: it follows
/// the node, never this wallet.
pub const RPC_NAMESPACE: &str = "rand";
/// The address human-readable part, taken from the fullnode rather than restated here, so the
/// two can never drift.
pub const ADDRESS_HRP: &str = randprotocol_core::notes::ADDRESS_PREFIX;
/// Units per whole token, as the chain defines it.
pub use randprotocol_core::UNITS_PER_RAND;

pub const VERSION: &str = env!("CARGO_PKG_VERSION");
/// The fullnode commit the vendored chain crates come from (core/vendor/fullnode): fullnode's
/// tag `v0.8.10` `1ba07081`: the perps engine-v2 fork on chain 22 from block 1 000 000, the
/// dormant post-quantum agility (#213–#217: `rand2…` ML-KEM-1024 and `rand3…` X25519+ML-KEM-1024
/// addresses beside `rand1…` ML-KEM-768, refused as recipients until the chain sets a KEM height,
/// which chain 22 does not) and the RUSTSEC fixes (#212); over fullnode's tag `v0.8.9`
/// `7c797926` (the hardening fork, chain 22 block 900 000: seven height-gated validity rules).
/// Before them: fullnode's tag `v0.8.8` `abef4490` (PR #202): the open validator mint, a height-activated ledger rule on
/// chain 22 from block 140 000 (a registered validator may mint to any recipient; the genesis
/// `faucet_recipients` / `faucet_minters` lists stop applying), plus chain 22's constraint-set
/// row; node and ledger only, the proof guests, keys and wire are v0.8.7's. Before it: fullnode's
/// tag `v0.8.7` `bf5aabdf`, and before that `feat/cs11-revendor` `60a7d03` (PR #194, the v0.8.7
/// candidate for chain 22; `CHAIN_BUILD` stayed `60a7d03` through wallet 0.8.7): **constraint set
/// 11**, circuits `76a48dca` — new Poseidon2 round constants (Grain), so every note commitment,
/// nullifier, scan key, Merkle and state root and the genesis hash move; the proof header declares
/// its Poseidon2 height; bundle guest v3 `hc_bundle` `00782b22…`, `hc_auth` `8373994c…`,
/// `hc_auth_multisig` `41db73c5…`; `gas_max(14,0,0)` = `bundle_gas_limit` 22 527 (was 20 479),
/// auth 1 407, msauth 355 775; the msauth key blob `168d79a8…`. A node on it refuses every chain
/// 14–21 genesis, so this build is chain-22-only (chain 21 fixes go to the v0.8.6 line). Before
/// it: fullnode `v0.8.5` `d8efd47` (v0.8.4 plus the audit v12 node fixes, constraint set 9). Before
/// that: fullnode `main` `97bcf4b` (the v0.8.3 batch: #151's counter-mode prover randomness and per-shape
/// `ProverData` cache, so a bundle proof in the wallet is ~40% faster; proof format, guests and
/// verifier keys unchanged, so chain 21's v0.8.0–v0.8.2 nodes accept its proofs). Before it: fullnode
/// tag `v0.8.0` (`c0878c3`: private multisig, constraint set 9, chain 21 onward; over `main`
/// `a1785c9` it adds the chain-21 cutover runbook and scripts and the release assets, with
/// `randprotocol-msig`, the proof guests and keys unchanged). Before it: `main` `a1785c9`
/// (origin/main: the private-multisig merge `9b01492` plus the verified fold, the
/// admission verified set folded into the verify cache, and a cut-script change; `randprotocol-msig`
/// and the proof guests and keys are unchanged). Before it: `main` `9b01492` (the merge of
/// `feat/private-multisig` `2771be22`) — over `e34117be` it adds the
/// signer's payee check to `randprotocol-msig` (`check_proposal_expecting` / `sign_expecting`
/// with `rand1…[:AMOUNT]` expected recipients, each output's `matches`, `recipients_checked`, the
/// summary's chain/genesis first line) and the `proposal-substituted-recipient` vector; the proof
/// guests and keys are `e34117be`'s. Before it: fullnode `feat/private-multisig` `e34117be` —
/// constraint set 9 (the MODQ chip: every proof key and the
/// proof encoding move; `hc_bundle` `60af094a…` and `hc_auth` `1e4e347f…` unchanged), the `msauth`
/// guest, `randprotocol-msig`; a node on it refuses chains 18–20, so this build is chain-21-only
/// (chain 20 fixes go to `release/chain20`). `dilithium-core` and the zkvm's `dilithium_host` are
/// gated off wasm32 in the vendored zkvm crate. Before it: fullnode `main`
/// `37c4fdd` (the v0.8.0 candidate) — over `v0.7.0` it adds the new action kinds (perps 34–39,
/// multisig 40–43, `SetRandPrice` 44), `Action::Aggregate`'s `payout_total` and `layout`, and the
/// scan heads (`rand_getScanLeaves`); chain 20 keeps running on it with every gated action refused,
/// and the wallet's bundle and auth guests are unchanged (`inner_vk_digest` `346ee184…`). Before it:
/// fullnode's tag `v0.7.0` (`806ed34`) — over `v0.6.9` (`3f43101`, node-only on chain 20: headers carry invokes in
/// `public_notes`) it adds the audit v7 rows, the incremental token root (TOK-1) and the pool's
/// per-member keys; the proof guests are byte-identical (circuits re-pinned at `6d2015d` for the
/// provenance only), and evm-core/sbpf-core now come vendored inside the fullnode tree. Chain 20
/// was cut on `v0.6.8` (`c9c9bd3`). v0.6.8 is RPL-2 (program state, vaults and the `Invoke`
/// action, Action 33), BIND-1 (a transaction binds its chain's genesis hash on every chain after
/// 19, [`binding_domain_of`]) and `bridge.fees` (a deposit is the gross less the chain's share,
/// [`rebuilt_deposit`], [`bridge_fee_quote`]); the proof guests are v0.6.7's. Before it: fullnode's
/// tag `v0.6.7` (`86941a1`, circuits `aeacf31`), the build chains 18 and 19 run — **constraint set 8**
/// (one more public value on every proof, `pv::GAS`, the declared gas limit; the genesis `gas`
/// section whose `bundle_gas_limit` every bundle proof must declare exactly,
/// [`check_bundle_gas_limit`]) and **split authorisation** (fullnode v0.6.3, delegated proving
/// Phase 2): bundle guest v3 takes the viewing key `nk` and a per-transaction salt instead of the
/// spend key, every `Bundle` carries `auth_commit` and an `auth_proof` the wallet makes itself
/// over the spend key and that salt, and the transaction id domain is `rand-txid-3`
/// ([`chain_guests`], [`prove_auth_locally`]). Earlier: `d742a9b` (the tag `v0.6.6`, a
/// pre-rebase line with constraint set 8 and **no** split authorisation — a wallet built on it
/// could scan chain 18 and every send was refused `AuthMissing`), `98d1ff6` (v0.6.2, constraint
/// set 7 — the delegated prover, `randprotocol-prover`'s sealed job wire, unchanged since),
/// `e6d1327`, `109f47d`, `1a13359` (`feat/address-sharing` on v0.5.9: the address fingerprint,
/// `randpay:` links and the encrypted memo), `9c142c1` (v0.5.1).
pub const CHAIN_BUILD: &str = "1ba0708";
/// The chain the defaults below describe: chain 22 (fullnode v0.8.7, constraint set 11), cut from
/// chain 21's state. A wallet built against it refuses a node on any other chain until 22 is up,
/// then adopts 22's genesis on its first scan. Before it, chain 21 (fullnode v0.8.0, constraint
/// set 9; perps, multisig, the `fees` section, `hc_auth_multisig`), cut from chain 20's state. Before it, chain
/// 20, cut 2026-10-01 on fullnode v0.6.8 (`c9c9bd3`) from chain 19's state, with `program_state`, `binding_domain: 1` and `bridge.fees` (10 bps each
/// way) in its genesis. Before it, chain 19, the next cut (not live on 2026-09-30; the
/// public node answered chain 18, genesis `a7cb020c…`, that day; chain 18 was the aim from
/// 2026-09-29, 16 from 2026-09-28). Chain 19 is chain 18 re-cut on the same build (fullnode
/// v0.6.7, constraint set 8, the memo envelope) with the redeployed bridge endpoints in its
/// genesis, so nothing but this number moves. A wallet built against it refuses a node on any
/// other chain until 19 is up, then adopts 19's genesis on its first scan. Chain 14 (genesis
/// `1cff3b7d…`, cut 2026-09-20) is where this wallet was first built: the shielded pool on the
/// **hidden-asset bundle** (one 4-in/4-out proof for RAND, a bridged coin or an RPL token alike),
/// transaction binding, RPL tokens, staking and the call limits, zkVM constraint set 6,
/// production FRI profile.
///
/// A **test build** for another chain sets `RAND_WALLET_CHAIN_ID` (and `RAND_WALLET_RPC_URL`) at
/// compile time — `scripts/devnet/pack-devnet.sh`, durian.market's devnet, chain 1919. A release is
/// never built with either: without them both constants are the ones written here.
pub const DEFAULT_CHAIN_ID: u64 = match option_env!("RAND_WALLET_CHAIN_ID") {
    Some(id) => parse_chain_id(id),
    None => 22,
};
pub const DEFAULT_RPC_URL: &str = match option_env!("RAND_WALLET_RPC_URL") {
    Some(url) => url,
    None => "https://rpc.randprotocol.org",
};
/// The build-time chain id, refused at compile time unless it is decimal digits.
const fn parse_chain_id(s: &str) -> u64 {
    let b = s.as_bytes();
    assert!(!b.is_empty(), "RAND_WALLET_CHAIN_ID is empty");
    let mut i = 0;
    let mut n: u64 = 0;
    while i < b.len() {
        assert!(b[i].is_ascii_digit(), "RAND_WALLET_CHAIN_ID is not a decimal number");
        n = n * 10 + (b[i] - b'0') as u64;
        i += 1;
    }
    n
}
/// BIND-1 (fullnode audit v6): the chains whose transactions bind the chain id alone — every chain
/// cut before genesis `binding_domain` existed. Every other chain binds its genesis hash as well,
/// so a transaction for it is valid there and on no other chain. The fullnode client's own
/// `CHAIN_ID_BINDING_CHAIN_IDS`, held to it by a test that reads the vendored source.
pub const CHAIN_ID_BINDING_CHAIN_IDS: &[u64] = &[14, 15, 16, 17, 18, 19];

/// The binding a transaction for `chain_id` is built under: the chain id alone on the chains in
/// [`CHAIN_ID_BINDING_CHAIN_IDS`], the genesis hash and the chain id on every other — where the
/// request must carry `genesis` (64 hex: the store's, from `rand_getGenesisHash` at its first
/// scan). A node lying about the hash can only make the transaction invalid on the real chain,
/// never valid on a second one (upstream's `binding_domain_for`).
fn binding_domain_of(chain_id: u64, genesis: Option<&str>) -> Result<BindingDomain> {
    if CHAIN_ID_BINDING_CHAIN_IDS.contains(&chain_id) {
        return Ok(BindingDomain::ChainId);
    }
    let g = genesis.map(str::trim).filter(|g| !g.is_empty()).ok_or_else(|| {
        format!("chain {chain_id} binds its genesis hash into every transaction (BIND-1): the request must carry `genesis`")
    })?;
    let bytes = hex::decode(g.strip_prefix("0x").unwrap_or(g)).map_err(|_| "genesis is not hex".to_string())?;
    let arr: [u8; 32] = bytes.try_into().map_err(|_| "genesis must be 32 bytes (64 hex characters)".to_string())?;
    Ok(BindingDomain::Genesis(Hash(arr)))
}

pub const EXPLORER_URL: &str = "https://randscan.org";

/// The RandProtocol provers every client ships (wallet 0.6.9; audit v7 VK-9, fullnode #123): a
/// pool of `rand-prover`s operated by RandProtocol (two since wallet 0.8.1, a and b), EACH WITH
/// ITS OWN KEY, taking viewing-key jobs only and charging nothing. The pinned list is data — `trusted-prover-pool.json` beside this file, copied
/// from `~/rand-prover-trusted/public/pool.json` (the same descriptor is served at
/// `https://prover.randprotocol.org/.well-known/rand-prover-pool.json` for people and tools, never
/// read by a wallet) — so a member removed or re-keyed is one entry changed and the others keep
/// working. Each entry's `link` (its own key and public token) is held to its pinned `fingerprint`
/// and `url` by [`trusted_prover_pool`]; a test fails loudly on any mismatch. The shared pool key of
/// wallet 0.6.8 is gone: nothing here can reach it.
pub const TRUSTED_PROVER_POOL_JSON: &str = include_str!("trusted-prover-pool.json");

/// One member of the pool, checked: its link parses, names the pinned URL and key, and is nobody's
/// own (a shared machine is not the user's).
fn trusted_member(m: &Value) -> Result<Value> {
    let name = m["name"].as_str().unwrap_or_default();
    let (url, fingerprint, link) = (
        m["url"].as_str().unwrap_or_default(),
        m["fingerprint"].as_str().unwrap_or_default(),
        m["link"].as_str().unwrap_or_default(),
    );
    if name.is_empty() || url.is_empty() || fingerprint.is_empty() || link.is_empty() {
        return bad(format!("pool member {name:?} is missing its name, url, fingerprint or link"));
    }
    let l = randprotocol_prover::pairing::PairingLink::parse(link)
        .map_err(|e| format!("pool member {name}: the link does not parse: {e}"))?;
    let got = l.fingerprint().to_string();
    if got != fingerprint {
        return bad(format!("pool member {name}: the link names key {got}, but the pinned fingerprint is {fingerprint}"));
    }
    if l.url != url {
        return bad(format!("pool member {name}: the link names {}, but the pinned URL is {url}", l.url));
    }
    if l.own {
        return bad(format!("pool member {name}: the link is marked own=1; a shared machine is nobody's own"));
    }
    Ok(json!({ "name": name, "url": url, "fingerprint": fingerprint, "link": link, "own": false }))
}

/// The pool as `version` reports it: `{name, members: [{name, url, fingerprint, link, own}]}`, each
/// member checked by [`trusted_member`] — a member that fails is left out (the others keep working),
/// and the test below makes sure none ever ships that way. `None` when no member passes.
pub fn trusted_prover_pool() -> Option<Value> {
    let d: Value = serde_json::from_str(TRUSTED_PROVER_POOL_JSON).ok()?;
    let members: Vec<Value> = d["members"].as_array()?.iter().filter_map(|m| trusted_member(m).ok()).collect();
    if members.is_empty() {
        return None;
    }
    Some(json!({ "name": d["name"].as_str().unwrap_or("RandProtocol"), "members": members }))
}
/// Peak resident memory of one bundle proof, measured on this crate's own fixture
/// (`examples/prove_fixture.rs`, Apple M-series): the prover materialises every table's
/// low-degree extension at once. Clients compare it with the device's memory before proving,
/// and wasm32 (4 GiB address space) cannot prove the bundle at all until this drops. (The auth
/// proof a split-authorisation transaction also carries is tier 10 and small — under 400 MiB in
/// wasm32 — and is never what this number gates.)
///
/// **Re-measured on fullnode v0.6.7 (2026-10-01)** — constraint set 8, bundle guest v3 — Apple
/// M-series, `--release`, `/usr/bin/time -l ./target/release/examples/prove_fixture <kind>
/// <profile>`, which makes the auth proof, then the bundle proof, then runs `Ledger::validate`:
///
/// | fixture | profile | proving | peak RSS |
/// |---|---|---|---|
/// | `transfer` (RAND) | production | 117.2 s | 6 121 111 552 |
/// | `burn` | production | 112.2 s | 6 148 816 896 |
/// | `transfer` (RAND) | test | 114.6 s | **6 159 302 656** |
/// | `token` (asset 1) | test | 123.8 s | 6 127 730 688 |
/// | `burn` | test | 127.6 s | 6 112 034 816 |
///
/// Up from the 5 656 723 456 measured on chain 14's guest (2026-09-20) by about 9%: constraint set
/// 8's `GAS` column and the v3 guest's wider witness (1 212 words) and program. The published
/// requirement (an 8 GiB device gate) is unchanged.
///
/// The constant is the largest measured run **rounded up to 6.2 GB**, not the sample itself. Peak
/// RSS varies run to run, with the allocator and with the OS version, so a constant equal to one
/// sample would leave a `>=` comparison with no margin at all and would read as a threshold that
/// had been tuned to pass. 6 200 000 000 is ~0.7% above the largest of the five runs, the same
/// shape of headroom the earlier figures had. It is **descriptive, not the gate**: the operative
/// device check is `MIN_PROVE_GIB` (8 GiB) in `ui/engine/backend-native.js`, and wasm32 cannot
/// prove the bundle at all until this number drops below a 4 GiB address space.
pub const PROVER_PEAK_MEMORY_BYTES: u64 = 6_200_000_000;

/// A bundle spends at most this many input notes **per group** — slots 0–1 carry the private
/// asset, slots 2–3 carry RAND — so coin selection picks at most two notes of each. Unchanged
/// from the 2-in/2-out bundle: `select_inputs` enforces it per asset, and a client that wants the
/// number without re-deriving it reads `bundle_inputs` from `version`.
pub const BUNDLE_INPUTS: usize = 2;

/// Input and output slots of one hidden-asset bundle (`randprotocol_zkvm::hidden::SLOTS`), and
/// how many of them carry the private asset `A` (`A_SLOTS`). Reported by `version` as
/// `bundle_slots`, so no client hard-codes four.
pub const BUNDLE_SLOTS: usize = SLOTS;

/// `build_bundle` and `BundlePlan::outputs` fill four slots by hand, two of them the private
/// asset's. Upstream asserts the same pair at runtime (`debug_assert!` in its `build_bundle`);
/// here it is a compile-time assertion, so a resync that changed the guest's slot layout would
/// fail the build rather than a debug run.
const _: () = assert!(A_SLOTS == 2 && BUNDLE_SLOTS == 4, "the slot layout build_bundle fills");

/// The fee is always RAND, from slots 2–3 of the same proof (spec §3.9), so a wallet holding a
/// token and no spendable RAND cannot transfer or burn it at all. Upstream's own refusal, verbatim
/// (`randprotocol_client::wallet::Plan::select`), so this wallet and the `rand` CLI say the same
/// sentence — exported as a constant so a UI can match on it rather than on a substring.
pub const NO_SPENDABLE_RAND: &str = "a transfer pays its fee in RAND, and this wallet holds no spendable RAND: \
     receive some RAND (on a testnet, `rand faucet`) and retry";

/// [`NO_SPENDABLE_RAND`]'s other half, also upstream's: RAND held back by a submission that has
/// not committed is not missing, only unavailable, and the answer is "wait", not "go and get
/// some". The `{}` is the held amount, `format_amount`ed.
pub const NO_SPENDABLE_RAND_PENDING: &str = "a transfer pays its fee in RAND, and this wallet holds no spendable RAND: \
     {} RAND is held by a pending submission — rescan once it commits (or expires) and retry";

/// Asset 0 is RAND, the chain's own token: nothing ever deposited it across the bridge, so the
/// registry does not hold it and there is no source chain to release it on. Upstream's own
/// refusal, verbatim (`randprotocol_client::wallet::submit_burn`, the first thing it checks), so
/// this wallet and the `rand` CLI say the same sentence.
pub const RAND_NOT_BRIDGED: &str = "asset 0 is RAND, which is not a bridged asset and cannot be burned";

/// An RPL-2 invoke deposits RAND into a program's vault through the bundle's `burn_r`, never as a
/// `burn_a` of asset 0 (the ledger's `NonCanonicalRandBurn`). Upstream's `submit_bound_invoke`
/// refusal, in its words.
pub const RAND_NOT_BURN_A: &str = "RAND goes into the vault through burn_r, never burn_a";

// ------------------------------------------------------------------ errors

pub type Result<T> = std::result::Result<T, String>;

fn bad<T>(msg: impl Into<String>) -> Result<T> {
    Err(msg.into())
}

// ------------------------------------------------------------------ keys and addresses

/// A spend key and everything derived from it.
pub struct Wallet {
    pub sk: SpendKey,
    pub vk: ViewingKey,
    /// The wallet's `rand1` (ML-KEM-768) address: the one every client shows and shares by
    /// default, byte for byte what every earlier release derived.
    pub address: ShieldedAddress,
    /// The keys a scan opens envelopes with, derived once (fullnode issue #217, as
    /// `randprotocol_client::wallet::Wallet::scan_keys`): the ML-KEM-768 key of the `rand1`
    /// address and the ML-KEM-1024 and hybrid keys of the same viewing key's `rand2` / `rand3`
    /// addresses — one decapsulation per leaf, of the scheme its `kem_ct` names.
    pub scan_keys: ScanKeys,
}

impl Wallet {
    pub fn from_spend_key(sk: SpendKey) -> Wallet {
        let vk = sk.viewing_key();
        Wallet { sk, vk, address: address_of(&vk), scan_keys: ScanKeys::of(&vk) }
    }

    /// This wallet's address under `scheme` (issue #217): `rand1` (the default, [`Wallet::address`]),
    /// `rand2` (ML-KEM-1024) or `rand3` (X25519 + ML-KEM-1024). All three receive into this wallet
    /// (the scan opens every scheme); a chain admits notes to `rand2` / `rand3` only from its KEM
    /// activation height.
    pub fn address_for(&self, scheme: KemScheme) -> ShieldedAddress {
        match scheme {
            KemScheme::MlKem768 => self.address.clone(),
            _ => randprotocol_zkvm::pq_kem::address_of(&self.vk, scheme),
        }
    }

    pub fn from_hex(spend_key_hex: &str) -> Result<Wallet> {
        let words = word8_from_hex(spend_key_hex.trim().trim_start_matches("0x"))
            .ok_or("spend key must be 64 hex characters")?;
        Ok(Wallet::from_spend_key(SpendKey(words)))
    }

    pub fn generate() -> Wallet {
        Wallet::from_spend_key(SpendKey::random())
    }

    pub fn spend_key_hex(&self) -> String {
        word8_to_hex(&self.sk.0)
    }

    /// The viewing key `nk`: what randscan.org's "My history" page takes.
    pub fn viewing_key_hex(&self) -> String {
        word8_to_hex(&self.vk.nk)
    }

    /// The `wallet.key.json` the `rand` CLI reads (version 2), for export.
    pub fn key_file_json(&self) -> String {
        json!({ "version": 2, "spend_key": self.spend_key_hex() }).to_string()
    }
}

/// Everything a client shows about a wallet, derived from its spend key.
#[derive(Serialize)]
pub struct WalletInfo {
    pub spend_key: String,
    pub viewing_key: String,
    pub pk: String,
    pub address: String,
    pub key_file: String,
}

pub fn wallet_info(w: &Wallet) -> WalletInfo {
    WalletInfo {
        spend_key: w.spend_key_hex(),
        viewing_key: w.viewing_key_hex(),
        pk: word8_to_hex(&w.vk.pk()),
        address: w.address.to_string(),
        key_file: w.key_file_json(),
    }
}

/// Accept a spend key as 64 hex characters, as the contents of a `wallet.key.json`, or as its
/// 24-word recovery phrase ([`recovery`]).
pub fn spend_key_from_input(input: &str) -> Result<String> {
    let s = input.trim();
    if s.starts_with('{') {
        let v: Value = serde_json::from_str(s).map_err(|e| format!("not a key file: {e}"))?;
        if v["version"].as_u64() != Some(2) {
            return bad("key file must be version 2");
        }
        let sk = v["spend_key"].as_str().ok_or("key file has no spend_key")?;
        word8_from_hex(sk).ok_or("spend_key must be 64 hex characters")?;
        return Ok(sk.to_lowercase());
    }
    if recovery::looks_like_phrase(s) {
        return Ok(hex::encode(&recovery::secret_of(s)?[..]));
    }
    let s = s.trim_start_matches("0x");
    word8_from_hex(s).ok_or("a spend key is 64 hex characters, or a wallet.key.json")?;
    Ok(s.to_lowercase())
}

#[derive(Serialize)]
pub struct AddressInfo {
    pub valid: bool,
    pub pk: Option<String>,
    pub error: Option<String>,
    /// The address's KEM scheme (issue #217), [`scheme_name`]: `"ml-kem-768"` (`rand1`),
    /// `"ml-kem-1024"` (`rand2`) or `"x25519-ml-kem-1024"` (`rand3`); `null` when not valid.
    pub scheme: Option<&'static str>,
    /// The address's prefix, `rand1` / `rand2` / `rand3`; `null` when not valid.
    pub prefix: Option<&'static str>,
}

/// The name a KEM scheme goes by on the JSON API — the vectors' and the CLI's `--kem` spelling.
pub fn scheme_name(s: KemScheme) -> &'static str {
    match s {
        KemScheme::MlKem768 => "ml-kem-768",
        KemScheme::MlKem1024 => "ml-kem-1024",
        KemScheme::XWingMlKem1024 => "x25519-ml-kem-1024",
    }
}

/// [`scheme_name`] read back, plus the CLI's `hybrid` for the X25519 + ML-KEM-1024 scheme.
pub fn scheme_of_name(s: &str) -> Result<KemScheme> {
    match s.trim() {
        "hybrid" => Ok(KemScheme::XWingMlKem1024),
        other => KemScheme::parse(other)
            .ok_or_else(|| format!("{other:?} is not a KEM scheme: ml-kem-768, ml-kem-1024 or x25519-ml-kem-1024 (hybrid)")),
    }
}

/// A recipient's address under any KEM scheme (issue #217): `rand1…` (ML-KEM-768), `rand2…`
/// (ML-KEM-1024) or `rand3…` (X25519 + ML-KEM-1024), its prefix agreeing with its key
/// (`ShieldedAddress::parse_any`). What a payee, a contact, a `randpay:` link or a payout names.
/// Whether the chain admits a `rand2` / `rand3` one yet is the ledger's rule at submission: chain
/// 22 refuses it until a network upgrade sets a KEM height. The places a protocol field must be
/// ML-KEM-768 (the bridge fee recipient here) keep `ShieldedAddress::parse`.
pub fn parse_recipient(s: &str) -> std::result::Result<ShieldedAddress, randprotocol_core::notes::AddressError> {
    ShieldedAddress::parse_any(s.trim())
}

pub fn parse_address(s: &str) -> AddressInfo {
    match parse_recipient(s) {
        Ok(a) => {
            let scheme = a.kem_scheme().unwrap_or(KemScheme::MlKem768);
            AddressInfo {
                valid: true,
                pk: Some(word8_to_hex(&a.pk)),
                error: None,
                scheme: Some(scheme_name(scheme)),
                prefix: Some(scheme.address_prefix()),
            }
        }
        Err(e) => AddressInfo { valid: false, pk: None, error: Some(e.to_string()), scheme: None, prefix: None },
    }
}

/// `kem_address` (issue #217): this wallet's address under `scheme`, with its fingerprint — for a
/// client's explicit "other address formats" view. Never a default: `wallet_info`'s `address` is
/// the `rand1` one.
pub fn kem_address(w: &Wallet, scheme: KemScheme) -> Value {
    let a = w.address_for(scheme);
    json!({
        "address": a.to_string(),
        "scheme": scheme_name(scheme),
        "prefix": scheme.address_prefix(),
        "fingerprint": a.fingerprint().to_string(),
    })
}

// ------------------------------------------------------------------ sharing an address

/// The address's fingerprint (spec 2026-09-26 §2.1): 80 bits of a domain-separated blake3 over
/// the address's raw bytes, as four groups of four Crockford base32 digits (`1WCV-YC8F-47BY-5RZY`).
/// Display only — two people compare it out loud; nothing on the wire carries it. Always
/// recomputed from the address in hand, by fullnode's own `ShieldedAddress::fingerprint`.
pub fn address_fingerprint(address: &str) -> Result<String> {
    let a = parse_recipient(address).map_err(|e| format!("address: {e}"))?;
    Ok(a.fingerprint().to_string())
}

/// A `randpay:` link read into its fields (spec 2026-09-26 §2.2), with the fingerprint of the
/// address it names — recomputed here, never taken from the link, which carries none. Absent
/// parameters are `null`; `amount` is the display decimal as written (the asset's decimals are
/// checked on the send path, where they are known).
pub fn uri_parse(uri: &str) -> Result<Value> {
    let u = PaymentUri::parse(uri.trim()).map_err(|e| e.to_string())?;
    Ok(json!({
        "address": u.address.to_string(),
        "amount": u.amount,
        "asset": u.asset,
        "memo": u.memo,
        "fingerprint": u.address.fingerprint().to_string(),
    }))
}

/// A `randpay:` link from its fields. An empty `amount`, `asset` or `memo` is left out (a receive
/// form's blank field means "the payer decides"). The link is parsed back before it is returned,
/// so this never hands out a link [`uri_parse`] — or another wallet — would refuse.
pub fn uri_format(address: &str, amount: Option<&str>, asset: Option<&str>, memo: Option<&str>) -> Result<String> {
    let address = parse_recipient(address).map_err(|e| format!("address: {e}"))?;
    let given = |v: Option<&str>| v.filter(|s| !s.is_empty()).map(str::to_string);
    let uri = PaymentUri { address, amount: given(amount), asset: given(asset), memo: given(memo) }.format();
    PaymentUri::parse(&uri).map_err(|e| e.to_string())?;
    Ok(uri)
}

// ------------------------------------------------------------------ notes as the clients see them

/// A note this wallet owns, as the clients store it. `note` is the 112-byte plaintext (hex) so a
/// client never has to know the note layout; `amount`/`asset`/`time`/`from` repeat the fields a
/// UI shows.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct OwnedNote {
    pub index: u64,
    pub note: String,
    pub cm: String,
    pub nf: String,
    pub amount: String,
    pub asset: u32,
    pub time: u32,
    pub from: String,
    pub height: u64,
    #[serde(default)]
    pub spent: bool,
    #[serde(default)]
    pub pending: Option<u32>,
    /// The memo the sender sealed with this note (spec 2026-09-26 §2.3), `null` for none — and
    /// for every note on a chain whose envelopes carry no memo. `#[serde(default)]` so a note a
    /// client stored before the memo existed still loads.
    #[serde(default)]
    pub memo: Option<String>,
}

impl OwnedNote {
    fn plaintext(&self) -> Result<Note> {
        let bytes = hex::decode(&self.note).map_err(|_| "note is not hex")?;
        Note::from_bytes(&bytes).ok_or_else(|| "note is not 112 bytes".to_string())
    }

    pub fn units(&self) -> u64 {
        self.amount.parse().unwrap_or(0)
    }

    /// Whether this note can be an input: unspent, not held by a pending submission, and worth
    /// something (a zero-value change note is a real leaf that buys nothing).
    pub fn is_spendable(&self) -> bool {
        !self.spent && self.pending.is_none() && self.units() > 0
    }
}

/// A note this wallet created for someone else — history only.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct SentRow {
    pub index: u64,
    pub to_pk: String,
    pub amount: String,
    pub asset: u32,
    pub time: u32,
    pub height: u64,
    /// The memo this wallet sealed with the note, `null` for none. `#[serde(default)]` like
    /// [`OwnedNote::memo`].
    #[serde(default)]
    pub memo: Option<String>,
    /// The note's creator (`Note::from`), 64 hex — VK-751. In [`ScanResult::sent`] it is always
    /// this wallet's own `pk`; in [`ScanResult::sent_unverified`] one of [`FIXED_CREATORS`]. A
    /// client checks it again before it stores the row. `#[serde(default)]` so a row a client
    /// stored before the field existed still loads (as the empty string, which matches nothing).
    #[serde(default)]
    pub from: String,
}

fn owned_note(w: &Wallet, index: u64, height: u64, cm: Word8, note: Note) -> OwnedNote {
    OwnedNote {
        index,
        note: hex::encode(note.to_bytes()),
        cm: word8_to_hex(&cm),
        nf: word8_to_hex(&w.vk.nullifier(&cm)),
        amount: note.amount.to_string(),
        asset: note.asset,
        time: note.time,
        from: word8_to_hex(&note.from),
        height,
        spent: false,
        pending: None,
        memo: None,
    }
}

// ------------------------------------------------------------------ scanning

/// One row of `rand_getCommitments`, as the node serves it.
#[derive(Deserialize)]
pub struct CommitmentRow {
    pub index: u64,
    pub cm: String,
    pub height: u64,
    pub envelope: EnvelopeHex,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct EnvelopeHex {
    pub kem_ct: String,
    pub to_receiver: String,
    pub to_sender: String,
    pub body: String,
}

impl EnvelopeHex {
    fn decode(&self) -> Result<Envelope> {
        let f = |s: &str, name: &str| hex::decode(s).map_err(|_| format!("envelope.{name} is not hex"));
        Ok(Envelope {
            kem_ct: f(&self.kem_ct, "kem_ct")?,
            to_receiver: f(&self.to_receiver, "to_receiver")?,
            to_sender: f(&self.to_sender, "to_sender")?,
            body: f(&self.body, "body")?,
        })
    }
}

/// The creators the chain itself writes into a note (VK-751): a `from` that is one of these names
/// no sender inside the pool. Zero is a bridge deposit or its fee note, a faucet mint, a genesis
/// allocation and a staking withdrawal; then an RPL mint (`rpl-mint`), a program payout
/// (`rpl2-pay`) and a perp payout (`rpl3-pay`).
pub const FIXED_CREATORS: [Word8; 4] = [
    [0; 8],
    randprotocol_core::ledger::tokens::MINT_FROM,
    PROGRAM_FROM,
    randprotocol_core::ledger::perps::PERP_FROM,
];

/// What one leaf turned out to be for this wallet. Mirrors `randprotocol_client::wallet::classify`:
/// an envelope that opens is not proof of ownership (anyone can seal to a public address), so a
/// received note is only kept when its `pk` is this wallet's.
///
/// **Nor is the sender part opening proof of having sent it (VK-751, audit v14).** It opens under
/// the *viewing* key, which is handed out — to the prover of every delegated proof, to an auditor,
/// to a node it is imported into — and whoever holds it can seal a note of their own under it.
/// What they cannot choose is the note's creator: the bundle guest commits every output with
/// `from = pk_self`, the spender's own `pk`. So, with `pk_self` this wallet's:
///
/// * `note.from == pk_self` — [`Found::Sent`];
/// * `note.from` one of [`FIXED_CREATORS`] — [`Found::SentUnverified`]: a relayed deposit, a mint
///   or a payout is sealed under the *submitter's* key with a constant creator, so the row may be
///   this key's own doing, and an ovk holder can mint its own token and seal it the same way. It
///   is reported apart and never as Sent;
/// * anything else that opens — [`Found::Skipped`].
pub enum Found {
    /// A note this wallet owns, with the memo its sender sealed, if any.
    Received(Note, Option<String>),
    /// A note this wallet sent — its creator is this wallet — with the memo it sealed, if any.
    Sent(Note, Option<String>),
    /// A note sealed under this wallet's key whose creator is a chain constant: not known to be
    /// this wallet's doing.
    SentUnverified(Note, Option<String>),
    Skipped,
}

pub fn classify(w: &Wallet, cm: Word8, envelope: &Envelope) -> Found {
    let env = envelope_from_core(envelope);
    let pk_self = w.vk.pk();
    // The memo opens under the same transaction key the note did; a legacy body, an empty field
    // or a malformed one is `None` (a malformed memo never costs the payee the note).
    // Every KEM scheme's receiver key (issue #217): a note sent to this wallet's `rand2` or `rand3`
    // address opens here as one sent to its `rand1` address does.
    if let Some((key, note)) = w.scan_keys.open_as_receiver(envelope, cm) {
        if note.pk == pk_self {
            return Found::Received(note, env.memo(cm, &key));
        }
    }
    // The sender part opens through `ovk`, the same for every scheme.
    if let Some((key, note)) = w.scan_keys.open_as_sender(envelope, cm) {
        if note.from == pk_self {
            return Found::Sent(note, env.memo(cm, &key));
        }
        if FIXED_CREATORS.contains(&note.from) {
            return Found::SentUnverified(note, env.memo(cm, &key));
        }
    }
    Found::Skipped
}

#[derive(Serialize, Default)]
pub struct ScanResult {
    pub received: Vec<OwnedNote>,
    /// Notes this wallet sent: each one's `from` is this wallet's `pk`.
    pub sent: Vec<SentRow>,
    /// Notes sealed under this wallet's key whose creator is a chain constant (VK-751) — "sent,
    /// sender unverified". A separate list, so a client that reads only `sent` never counts one.
    pub sent_unverified: Vec<SentRow>,
    /// One past the highest leaf index in the page, for the client's cursor.
    pub next_index: u64,
    pub rows: usize,
}

/// Trial-decrypt a page of leaves. The client merges the result into its store by leaf index
/// (a leaf offered twice is the same note) and advances its cursor to `next_index`.
pub fn scan_page(w: &Wallet, rows: &[CommitmentRow]) -> Result<ScanResult> {
    let mut out = ScanResult::default();
    for r in rows {
        let cm = word8_from_hex(&r.cm).ok_or("cm is not 64 hex characters")?;
        let env = r.envelope.decode()?;
        let sent_row = |note: &Note, memo: Option<String>| SentRow {
            index: r.index,
            to_pk: word8_to_hex(&note.pk),
            amount: note.amount.to_string(),
            asset: note.asset,
            time: note.time,
            height: r.height,
            memo,
            from: word8_to_hex(&note.from),
        };
        match classify(w, cm, &env) {
            Found::Received(note, memo) => {
                out.received.push(OwnedNote { memo, ..owned_note(w, r.index, r.height, cm, note) })
            }
            Found::Sent(note, memo) => out.sent.push(sent_row(&note, memo)),
            Found::SentUnverified(note, memo) => out.sent_unverified.push(sent_row(&note, memo)),
            Found::Skipped => {}
        }
        out.next_index = out.next_index.max(r.index + 1);
    }
    out.rows = rows.len();
    Ok(out)
}

/// The deposit note a committed `bridge_attest` appended for this wallet, rebuilt from the public
/// fields `rand_getTransaction` renders (a hostile relayer can publish a garbage envelope; the
/// chain's own rendering of the note cannot lie). `None` unless the action is a deposit to this
/// wallet whose commitment matches.
///
/// `amount` is read with `amount_field`, which takes **a decimal string** (chain 14's rendering
/// of every RPC amount, node I3) **or a JSON number** (an older node's). Before the chain-14 port
/// this read `as_u64()` alone, which returns `None` on a string — so every bridge deposit rebuild
/// would have silently failed against a chain-14 node. `asset_index` and `time` stay JSON numbers:
/// they are an index and a height, not money, and the node still renders them as numbers.
pub fn rebuilt_deposit(w: &Wallet, action: &Value) -> Option<OwnedNote> {
    if action["kind"].as_str()? != "bridge_attest" {
        return None;
    }
    // v0.6.8 (`bridge.fees`): the depositor's note is `deposit_amount` — the gross the guardians
    // signed less the chain's fee; `amount` is that gross. A node older than v0.6.8 renders no
    // `deposit_amount`, and there the gross is the note's value.
    let amount_field = if action["deposit_amount"].is_string() { "deposit_amount" } else { "amount" };
    rebuilt_public_note(w, action, [0; 8], "asset_index", "commitment", amount_field)
}

/// The treasury's fee note of a `bridge_attest` or `bridge_burn` on a chain with `bridge.fees`
/// (v0.6.8), when THIS wallet is the genesis fee recipient (`fee_recipient`, from
/// `rand_getBridgeState.fees.recipient`). A fee note has no envelope — every word is public in the
/// action's `fee_note` — so the treasury finds it only by rebuilding it here; it is checked
/// against the commitment the node rendered, so a lying node only makes a note go unfound.
pub fn rebuilt_fee_note(w: &Wallet, action: &Value, fee_recipient: Option<&str>) -> Option<OwnedNote> {
    // The bridge fee recipient is ML-KEM-768 at every height (`genesis::check_bridge`, fixed-width
    // `BridgeFees::commit_bytes`), so `parse`, never `parse_any`.
    let recipient = ShieldedAddress::parse(fee_recipient?.trim()).ok()?;
    if recipient.pk != w.vk.pk() {
        return None;
    }
    let f = action.get("fee_note").filter(|f| f.is_object())?;
    let note = Note {
        pk: recipient.pk,
        from: [0; 8],
        amount: amount_field(&f["amount"])?,
        asset: u32::try_from(f["asset"].as_u64()?).ok()?,
        time: u32::try_from(f["time"].as_u64()?).ok()?,
        r: word8_from_hex(f["r"].as_str()?)?,
    };
    let cm = note.commitment();
    if word8_to_hex(&cm) != f["commitment"].as_str()? {
        return None;
    }
    Some(owned_note(w, UNKNOWN_LEAF, 0, cm, note))
}

/// A chain-computed note to this wallet, rebuilt from the public fields the node renders — a
/// bridge deposit's (`from` zero, `asset_index`, `commitment`) or an RPL-2 payout's (`from`
/// [`PROGRAM_FROM`], `asset`, `cm`). `None` unless the recipient is this wallet and the
/// commitment the node rendered is the one these fields hash to.
fn rebuilt_public_note(w: &Wallet, v: &Value, from: Word8, asset_field: &str, cm_field: &str, amount_name: &str) -> Option<OwnedNote> {
    // A deposit's or a payout's recipient may be any scheme's address (issue #217).
    let recipient = parse_recipient(v["recipient"].as_str()?).ok()?;
    if recipient.pk != w.vk.pk() {
        return None;
    }
    let note = Note {
        pk: recipient.pk,
        from,
        amount: amount_field(&v[amount_name])?,
        asset: u32::try_from(v[asset_field].as_u64()?).ok()?,
        time: u32::try_from(v["time"].as_u64()?).ok()?,
        r: word8_from_hex(v["r"].as_str()?)?,
    };
    let cm = note.commitment();
    if word8_to_hex(&cm) != v[cm_field].as_str()? {
        return None;
    }
    // The leaf index is not in the action; the client fills it in when the leaf with this
    // commitment turns up in a commitments page.
    Some(owned_note(w, u64::MAX, 0, cm, note))
}

/// Every chain-computed note a committed action created for this wallet, rebuilt from the public
/// fields `rand_getTransaction` renders: a `bridge_attest`'s one deposit ([`rebuilt_deposit`]),
/// or the notes an RPL-2 `invoke` paid out — `transition.pays` then `transition.mints`, each
/// `{asset, amount, recipient, time, r, cm}` with `time` the bundle's and the commitment
/// `program_state::payout_commitment` (`from` = [`PROGRAM_FROM`]). Empty for any other action,
/// and for one that pays somebody else.
///
/// A payout note the wallet asked for itself is also found the ordinary way — `prove_invoke`
/// seals its envelope to this wallet's own address, and the node serves it as a leaf like any
/// other — so this is the belt to that pair of braces: a program paying this wallet from
/// somebody else's invoke, whose envelope the payer sealed however they liked.
/// What a burn of `amount` to `to_chain`/`token` leaves in the chain's treasury under v0.6.8's
/// `bridge.fees` — `⌊amount · burn_bps / 10⁴⌋` rounded down to the backing's release unit, the
/// ledger's own `bridge_fee` — and what the source contract releases (`amount − fee`). Read from a
/// `rand_getBridgeState` reply: `fee` is 0 on a chain without the group (or a backing it does not
/// list), so `release == amount`. Upstream's `burn_fee_quote`.
pub fn bridge_fee_quote(state: &Value, to_chain: u16, token: &[u8; 32], amount: u64) -> (u64, u64) {
    let bps = state["fees"]["burn_bps"].as_u64().and_then(|b| u16::try_from(b).ok());
    let unit = state["assets"].as_array().and_then(|rows| {
        rows.iter().find_map(|row| {
            let chain = row["chain"].as_u64()?;
            let t = hex32(row["token"].as_str()?, "token").ok()?;
            let decimals = u8::try_from(row["decimals"].as_u64()?).ok()?;
            (chain == to_chain as u64 && &t == token).then(|| randprotocol_core::ledger::tokens::release_unit(decimals))
        })
    });
    let fee = match (bps, unit) {
        (Some(bps), Some(unit)) => randprotocol_core::ledger::bridge_notes::bridge_fee(amount, bps, unit),
        _ => 0,
    };
    (fee, amount - fee)
}

pub fn rebuilt_notes(w: &Wallet, action: &Value) -> Vec<OwnedNote> {
    rebuilt_notes_with(w, action, None)
}

/// [`rebuilt_notes`], plus the treasury's fee notes ([`rebuilt_fee_note`]) when `fee_recipient`
/// (the chain's `bridge.fees.recipient`) is this wallet: a deposit's and a burn's.
pub fn rebuilt_notes_with(w: &Wallet, action: &Value, fee_recipient: Option<&str>) -> Vec<OwnedNote> {
    match action["kind"].as_str() {
        Some("bridge_attest") => rebuilt_deposit(w, action).into_iter().chain(rebuilt_fee_note(w, action, fee_recipient)).collect(),
        Some("bridge_burn") => rebuilt_fee_note(w, action, fee_recipient).into_iter().collect(),
        Some("invoke") => {
            let t = &action["transition"];
            let list = |name: &str| t[name].as_array().cloned().unwrap_or_default();
            list("pays")
                .iter()
                .chain(list("mints").iter())
                .filter_map(|p| rebuilt_public_note(w, p, PROGRAM_FROM, "asset", "cm", "amount"))
                .collect()
        }
        _ => Vec::new(),
    }
}

/// The `pending` bookkeeping a client applies after a scan: a note held by a submission clears
/// once its nullifier appeared (`spent`) or the chain has read past the last height the bundle
/// could still be admitted at.
pub fn pending_cleared(note: &OwnedNote, read_through: u64) -> bool {
    pending_cleared_within(note, read_through, TIME_WINDOW)
}

/// [`pending_cleared`] under the chain's own window: `rand_getLimits.proof_window_blocks` (fullnode
/// #118 — 1024 on chain 20; absent, the ledger's 256). Clamped to [256, 4096], as the fullnode
/// wallet clamps it: a node claiming less cannot release a note early (an early release only
/// fails safe — the chain refuses the second spend — but shows a spend that will fail), and one
/// claiming more can hold a note back by at most 4096 blocks.
pub fn proof_window(claimed: Option<u64>) -> u64 {
    claimed.unwrap_or(TIME_WINDOW).clamp(TIME_WINDOW, 4096)
}

pub fn pending_cleared_within(note: &OwnedNote, read_through: u64, window: u64) -> bool {
    let window = proof_window(Some(window));
    match note.pending {
        Some(time) => note.spent || read_through > time as u64 + window,
        None => false,
    }
}

// ------------------------------------------------------------------ coin selection

#[derive(Serialize, Debug)]
pub struct Selection {
    pub chosen: Vec<OwnedNote>,
    pub need: String,
    pub change: String,
}

/// Sum note amounts with an overflow check: two adversarial-looking `u64` amounts must never wrap
/// silently into a smaller, plausible-looking total. Every running total this crate builds from
/// note amounts goes through this (or an inline `checked_add` for a total that must bail out of a
/// loop early rather than finish the fold).
fn checked_sum<I: IntoIterator<Item = u64>>(units: I) -> Result<u64> {
    units.into_iter().try_fold(0u64, |acc, u| acc.checked_add(u)).ok_or_else(|| "amounts overflow".to_string())
}

/// Spendable notes of `asset`, largest first; ties keep their original relative order (the sort is
/// stable). The one place "which notes could this group spend" is decided, so `select_inputs`,
/// `select_groups` (and through it `plan_transfer`, `plan_burn`) and `max_sendable` cannot drift
/// apart on the rule. Mirrors `NoteStore::spendable_of`, which `Plan::select` calls once per group.
fn spendable_of(notes: &[OwnedNote], asset: u32) -> Vec<&OwnedNote> {
    let mut v: Vec<&OwnedNote> = notes.iter().filter(|n| n.is_spendable() && n.asset == asset).collect();
    v.sort_by_key(|n| std::cmp::Reverse(n.units()));
    v
}

/// An amount of `asset` as a user reads it. RAND has nine decimals and a name; a token's units are
/// the token's own and this crate does not know its decimals (the registry does, and a UI that has
/// read `rand_getTokens` can re-render), so they are printed bare and named by index.
///
/// Upstream's `SelectError` is asset-neutral for the same reason (`"insufficient balance: {have}
/// units"`). Before chain 14 every selection was RAND, so this crate printed "RAND" unconditionally
/// and 500 units of asset 1 read as `0.0000005 RAND`; now that a token really can be transferred,
/// that would be a lie on every RPL error path.
fn amount_of(asset: u32, units: u64) -> String {
    if asset == 0 {
        format!("{} RAND", format_amount(units))
    } else {
        format!("{units} units of asset {asset}")
    }
}

/// Largest-first, at most [`BUNDLE_INPUTS`] notes of one asset (a group has two input slots).
/// Mirrors `randprotocol_client::wallet::select_inputs`, including its two errors.
pub fn select_inputs(notes: &[OwnedNote], asset: u32, need: u64) -> Result<Selection> {
    let sorted = spendable_of(notes, asset);
    let have = checked_sum(sorted.iter().map(|n| n.units()))?;
    if have < need {
        return bad(format!(
            "insufficient balance: have {}, need {}",
            amount_of(asset, have),
            amount_of(asset, need)
        ));
    }
    let mut chosen = Vec::new();
    let mut sum = 0u64;
    for n in sorted.iter().take(BUNDLE_INPUTS) {
        if sum >= need {
            break;
        }
        sum = sum.checked_add(n.units()).ok_or_else(|| "amounts overflow".to_string())?;
        chosen.push((*n).clone());
    }
    if sum < need {
        return bad(format!(
            "need more than two notes; the largest two hold {} — consolidate first by sending to your own address",
            amount_of(asset, sum)
        ));
    }
    // Guarded already by `sum >= need` above (so this never actually fails) — checked anyway,
    // defence in depth for money arithmetic.
    let change = sum.checked_sub(need).ok_or_else(|| "amounts overflow".to_string())?;
    Ok(Selection { chosen, need: need.to_string(), change: change.to_string() })
}

// ------------------------------------------------------------------ the two groups of one bundle

/// What one group of a bundle's inputs must cover — the guest's balance equation for that group
/// (spec §3.3): `in0 + in1 = out0 + out1 + burn_a` in the asset's slots and
/// `in2 + in3 = out2 + out3 + fee + burn_r` in RAND's. Upstream's `bundle_need`, checked.
fn bundle_need(amount: u64, fee: u64, burn: u64) -> Result<u64> {
    amount
        .checked_add(fee)
        .and_then(|n| n.checked_add(burn))
        .ok_or_else(|| "amount + fee + burn overflows".to_string())
}

/// The notes each of a bundle's two groups spends, largest-first and at most two per group —
/// upstream's `Plan::select`, note-picking half, line for line including its three refusals.
///
/// Slots 0–1 carry `asset` and slots 2–3 carry RAND. A bundle whose asset *is* RAND (`asset == 0`)
/// keeps the old shape: value and fee both from slots 2–3, slots 0–1 dummies, so `a_notes` is
/// empty and the RAND group covers `amount + fee + burn_r`.
///
/// The fee is RAND, always: a token bundle whose wallet holds no spendable RAND is refused here,
/// with the reason, before anything is proved ([`NO_SPENDABLE_RAND`]).
fn select_groups(
    notes: &[OwnedNote],
    asset: u32,
    amount: u64,
    fee: u64,
    burn_a: u64,
    burn_r: u64,
) -> Result<(Vec<OwnedNote>, Vec<OwnedNote>)> {
    if asset == 0 {
        // RAND is burned through `burn_r` only; the ledger refuses a RAND `burn_a`
        // (`NonCanonicalRandBurn`), so a plan that asked for one is this wallet's bug. Upstream's
        // line, kept as defence in depth — but it is NOT the evidence that this crate cannot build
        // such a bundle, and no test reaches it. That evidence is structural: `BundlePlan` has
        // exactly two construction sites (`build_transfer_unproven`, which always passes
        // `burn_a: 0`, and `build_burn_unproven`, which refuses `asset == 0` outright), so no
        // caller can ask for a RAND `burn_a` at all.
        if burn_a != 0 {
            return bad("a RAND burn goes through burn_r, never burn_a");
        }
        let need = bundle_need(amount, fee, burn_r)?;
        return Ok((Vec::new(), select_inputs(notes, 0, need)?.chosen));
    }
    let need_a = bundle_need(amount, 0, burn_a)?;
    if need_a == 0 {
        return bad(format!("a bundle of asset {asset} that neither pays nor burns any of it"));
    }
    let need_r = bundle_need(0, fee, burn_r)?;
    let a_notes = select_inputs(notes, asset, need_a)?.chosen;
    let r_notes = select_rand_fee(notes, need_r)?;
    Ok((a_notes, r_notes))
}

/// The RAND notes of a token bundle's slots 2–3, and the two refusals a wallet without spendable
/// RAND gets. Shared by [`select_groups`] and [`max_sendable`], so the "max" button and the plan
/// behind it can never disagree about whether the fee is payable.
fn select_rand_fee(notes: &[OwnedNote], need_r: u64) -> Result<Vec<OwnedNote>> {
    if spendable_of(notes, 0).is_empty() && need_r > 0 {
        // RAND held back by a submission that has not committed is not spendable yet, but it is
        // not missing either: say which, so the answer is "wait", not "go and get some".
        let pending =
            checked_sum(notes.iter().filter(|n| n.asset == 0 && !n.spent && n.pending.is_some()).map(|n| n.units()))?;
        if pending > 0 {
            return bad(NO_SPENDABLE_RAND_PENDING.replacen("{}", &format_amount(pending), 1));
        }
        return bad(NO_SPENDABLE_RAND);
    }
    Ok(select_inputs(notes, 0, need_r).map_err(|e| format!("the RAND fee: {e}"))?.chosen)
}

/// The asset change (slots 0–1), upstream's `Plan::change_a`. Zero for a RAND bundle, whose change
/// is all [`change_r_of`]. `a_sum` is what the asset group's notes hold.
fn change_a_of(asset: u32, a_sum: u64, amount: u64, burn_a: u64) -> Result<u64> {
    if asset == 0 {
        return Ok(0);
    }
    a_sum
        .checked_sub(bundle_need(amount, 0, burn_a)?)
        .ok_or_else(|| "the chosen notes do not cover the amount and the burn".to_string())
}

/// The RAND change (slots 2–3), upstream's `Plan::change_r`. A RAND bundle pays its `amount` from
/// here too; a token bundle pays only the fee and any RAND burn.
fn change_r_of(asset: u32, r_sum: u64, amount: u64, fee: u64, burn_r: u64) -> Result<u64> {
    let paid_here = if asset == 0 { amount } else { 0 };
    r_sum
        .checked_sub(bundle_need(paid_here, fee, burn_r)?)
        .ok_or_else(|| "the chosen RAND notes do not cover the fee".to_string())
}

/// What a client needs to build one transfer or one burn: which notes each of the bundle's two
/// groups spends and what its numbers come out to, before it ever fetches a witness or opens the
/// prover.
///
/// One shape for both, because since chain 14 they are one bundle with the same two groups:
///
/// * `inputs` are the notes of `asset` (slots 0–1) and `change` is what comes back as a note of
///   `asset`. When `asset` is RAND there is no separate asset group — value and fee share slots
///   2–3 — so `inputs` are the RAND notes and `change` is the RAND change, exactly as before.
/// * `fee_inputs` are the RAND notes that pay the fee from slots 2–3 and `fee_change` is their
///   change. Both are empty/`"0"` for a RAND bundle.
/// * `need` is what `inputs` had to cover: `amount + fee` for RAND, `amount` (or, for a burn, the
///   burned amount) for a token.
/// * `proofs` is 1 — one hidden-asset bundle, one proof, for a transfer and a burn alike — and is
///   reported rather than assumed so a client never hard-codes it.
#[derive(Serialize, Debug)]
pub struct TransferPlan {
    pub inputs: Vec<OwnedNote>,
    pub fee_inputs: Vec<OwnedNote>,
    pub need: String,
    pub change: String,
    pub fee_change: String,
    pub fee: String,
    pub proofs: u8,
}

/// Plan a transfer of `asset` (0 = RAND, ≥ 1 = an RPL or bridged token): pick both groups' notes
/// and compute both changes. Mirrors `Plan::select` with
/// `Spend { asset, to: Some((dest, amount)), fee, burn_a: 0, burn_r: 0 }` — which is what
/// `rand send` builds — so a wallet and the CLI select the same notes for the same transfer.
///
/// A token transfer IS admitted on chain 14 (the hidden-asset bundle: nobody without a key can
/// tell which asset moved), and its fee is RAND from the same proof's slots 2–3.
pub fn plan_transfer(notes: &[OwnedNote], asset: u32, amount: u64, fee: u64) -> Result<TransferPlan> {
    if amount == 0 {
        return bad("amount must be greater than zero");
    }
    if fee < gas::BUNDLE_BASE {
        return bad(format!(
            "fee must be at least {} RAND (the bundle floor)",
            format_amount(gas::BUNDLE_BASE)
        ));
    }
    group_plan(notes, asset, amount, fee, 0, 0, 1)
}

/// The body [`plan_transfer`], [`plan_burn`] and [`plan_invoke`] share: select both groups, then
/// derive both changes with the same arithmetic `BundlePlan` uses when it builds the real bundle.
/// `burn_r` is RAND burned from slots 2–3 beside the fee — zero for a transfer and a bridge burn,
/// an invoke's RAND deposit (`docs/program-state.md`: `burn_r` is what goes into the vault).
fn group_plan(
    notes: &[OwnedNote],
    asset: u32,
    amount: u64,
    fee: u64,
    burn_a: u64,
    burn_r: u64,
    proofs: u8,
) -> Result<TransferPlan> {
    let (a_notes, r_notes) = select_groups(notes, asset, amount, fee, burn_a, burn_r)?;
    let a_sum = checked_sum(a_notes.iter().map(|n| n.units()))?;
    let r_sum = checked_sum(r_notes.iter().map(|n| n.units()))?;
    let change_a = change_a_of(asset, a_sum, amount, burn_a)?;
    let change_r = change_r_of(asset, r_sum, amount, fee, burn_r)?;
    // What `inputs` had to cover, which is the asset group's need for a token and the RAND
    // group's for RAND — the one number a client compares its balance against.
    let need = if asset == 0 { bundle_need(amount, fee, burn_r)? } else { bundle_need(amount, 0, burn_a)? };
    // For RAND the one group is the RAND group, so its notes are `inputs` and `fee_inputs` is
    // empty: the fee comes out of the very notes `inputs` names, as it always did.
    let (inputs, fee_inputs) = if asset == 0 { (r_notes, Vec::new()) } else { (a_notes, r_notes) };
    let (change, fee_change) = if asset == 0 { (change_r, 0) } else { (change_a, change_r) };
    Ok(TransferPlan {
        inputs,
        fee_inputs,
        need: need.to_string(),
        change: change.to_string(),
        fee_change: fee_change.to_string(),
        fee: fee.to_string(),
        proofs,
    })
}

/// The largest amount one bundle can send, for a client's "max" button.
///
/// * RAND: the sum of the [`BUNDLE_INPUTS`] largest spendable RAND notes minus `fee`, floored at
///   zero rather than erroring (a wallet that cannot cover the fee can still be shown "0").
/// * A token: the sum of the two largest spendable notes *of that token*, with no fee subtracted —
///   the fee is RAND and comes from the other group — except that a wallet whose RAND cannot cover
///   the fee can send none of it at all, which is `"0"` and a `reason`.
///
/// `inputs` is how many notes of `asset` that sum used (0, 1 or `BUNDLE_INPUTS`); `fee_inputs` is
/// how many RAND notes would pay the fee (always 0 for RAND, whose fee comes out of `inputs`).
#[derive(Serialize, Debug)]
pub struct MaxSendable {
    pub amount: String,
    pub fee: String,
    pub inputs: usize,
    pub fee_inputs: usize,
    /// Why `amount` is `"0"` when it is not simply that the wallet is empty — today, only that
    /// the RAND fee cannot be paid. `null` otherwise.
    pub reason: Option<String>,
}

pub fn max_sendable(notes: &[OwnedNote], asset: u32, fee: u64) -> Result<MaxSendable> {
    let candidates: Vec<&OwnedNote> = spendable_of(notes, asset).into_iter().take(BUNDLE_INPUTS).collect();
    let sum = checked_sum(candidates.iter().map(|n| n.units()))?;
    if asset == 0 {
        return Ok(MaxSendable {
            amount: sum.saturating_sub(fee).to_string(),
            fee: fee.to_string(),
            inputs: candidates.len(),
            fee_inputs: 0,
            reason: None,
        });
    }
    // The fee is RAND, from the same proof's slots 2–3: ask the very selection `plan_transfer`
    // will, so "max" and "plan" cannot disagree about whether the fee is payable at all.
    let (amount, fee_inputs, reason) = match select_rand_fee(notes, fee) {
        Ok(rand) => (sum, rand.len(), None),
        Err(e) => (0, 0, Some(e)),
    };
    Ok(MaxSendable {
        amount: amount.to_string(),
        fee: fee.to_string(),
        inputs: if reason.is_some() { 0 } else { candidates.len() },
        fee_inputs,
        reason,
    })
}

// ------------------------------------------------------------------ planning a bridge burn

/// Plan a burn of `amount` units of the bridged asset `asset`, paying `fee` in RAND.
///
/// Since chain 14 a `BridgeBurn` is **one** hidden-asset bundle, exactly like a token transfer:
/// the token is spent from slots 0–1 and destroyed there (`burn_a == amount`,
/// `burn_asset == asset`), the RAND fee is paid from slots 2–3 of the same proof
/// (`burn_r == 0`). So this is [`plan_transfer`]'s own selection with the amount moved from the
/// payment to the burn — upstream's
/// `Spend { asset, to: None, fee, burn_a: amount, burn_r: 0 }` — and it returns the same
/// [`TransferPlan`] shape, with `proofs: 1`.
///
/// The refusals are `submit_burn`'s own, in its order: RAND is not a bridged asset, and a burn of
/// zero moves nothing. The fee floor is this crate's (see [`plan_transfer`], which does the same
/// for `gas::BUNDLE_BASE`): a burn under [`gas::BRIDGE_BURN_FEE`] is refused by the ledger
/// outright (`TxError::FeeTooLow`), and finding that out costs a bundle proof.
///
/// `relayer_fee` is not planned here: it is a *portion* of `amount` carved out on the far side,
/// so it changes nothing this wallet has to select notes for. [`prove_burn`] holds it to
/// `relayer_fee <= amount`, as `submit_burn` does.
pub fn plan_burn(notes: &[OwnedNote], asset: u32, amount: u64, fee: u64) -> Result<TransferPlan> {
    if asset == 0 {
        return bad(RAND_NOT_BRIDGED);
    }
    if amount == 0 {
        return bad("a burn of zero moves nothing");
    }
    if fee < gas::BRIDGE_BURN_FEE {
        return bad(format!(
            "fee must be at least {} RAND (the bridge burn floor)",
            format_amount(gas::BRIDGE_BURN_FEE)
        ));
    }
    // A burn pays nobody inside the pool: `amount = 0`, `burn_a = amount`.
    group_plan(notes, asset, 0, fee, amount, 0, 1)
}

// ------------------------------------------------------------------ planning an RPL-2 invoke

/// Plan the one bundle an RPL-2 `Invoke` rides (`docs/program-state.md`): it pays `fee` in RAND
/// and burns what the program takes in — `burn_r` RAND into the vault, and/or `burn_a` of the
/// token `burn_asset` (deposited or destroyed, which the transition's `inflow` says and this
/// planner need not know). Upstream's `Plan::select` for
/// `Spend { asset: burn_asset or 0, to: None, fee, burn_a, burn_r }`, the shape
/// `submit_bound_invoke` builds.
///
/// The same [`TransferPlan`] as a burn's: with a token burn, `inputs` are notes of `burn_asset`
/// (slots 0–1, covering `burn_a`) and `fee_inputs` RAND notes (slots 2–3, covering
/// `fee + burn_r`); without one (`burn_a == 0`) the bundle's asset is RAND, `inputs` are the RAND
/// notes covering `fee + burn_r` and `fee_inputs` is empty — exactly [`plan_transfer`]'s RAND
/// shape, so a client hands the two lists to `prove_invoke` as it hands them to `prove_transfer`.
/// A wallet with no spendable RAND is refused with [`NO_SPENDABLE_RAND`].
///
/// The refusals before selection are the ledger's cheap ones (`check_burn_shape` and the
/// `Invoke` arm): RAND goes in through `burn_r`, never as `burn_a` of asset 0, and an invoke
/// that burns nothing and pays nothing is still a call, so nothing here refuses an all-zero burn.
pub fn plan_invoke(notes: &[OwnedNote], burn_r: u64, burn_asset: u32, burn_a: u64, fee: u64) -> Result<TransferPlan> {
    if burn_a != 0 && burn_asset == 0 {
        return bad(RAND_NOT_BURN_A);
    }
    if fee < gas::BUNDLE_BASE {
        return bad(format!(
            "fee must be at least {} RAND (the bundle floor)",
            format_amount(gas::BUNDLE_BASE)
        ));
    }
    let asset = if burn_a != 0 { burn_asset } else { 0 };
    group_plan(notes, asset, 0, fee, burn_a, burn_r, 1)
}

// ------------------------------------------------------------ building one hidden-asset bundle

/// One input of a bundle as the client hands it over: an owned note plus the witness
/// `rand_getWitness` returned for its leaf (32 sibling levels, leaf first).
#[derive(Deserialize)]
pub struct ProveInput {
    pub note: OwnedNote,
    pub path: Vec<String>,
}

/// One input slot of a bundle as the prover takes it: the note's plaintext, the witness path for
/// its leaf (32 sibling levels, leaf first) and its leaf index. A bundle has [`BUNDLE_SLOTS`] of
/// these — the slots a group does not fill are dummies.
type Slot = (Note, [Word8; DEPTH], u32);

/// A fresh random word: a blinding `r`. Upstream's `fresh_word`.
fn fresh_word() -> Word8 {
    SpendKey::random().0
}

fn default_profile() -> String {
    "production".into()
}

/// `ProveRequest`/`BurnRequest`'s amount fields are typed `String` (so a JSON number is already
/// refused at deserialization, before this runs) — this enforces the same `^[0-9]{1,20}$` shape
/// [`amount_param`] does, for one rule across both amount-parsing paths in the crate.
fn parse_units(s: &str, what: &str) -> Result<u64> {
    if !is_decimal_digits(s) {
        return bad(format!("{what} must be a decimal string of units"));
    }
    s.parse::<u64>().map_err(|_| format!("{what} is out of range"))
}

fn parse_path(levels: &[String]) -> Result<[Word8; DEPTH]> {
    if levels.len() != DEPTH {
        return bad(format!("witness path has {} levels, expected {DEPTH}", levels.len()));
    }
    let mut path = [[0u32; 8]; DEPTH];
    for (slot, s) in path.iter_mut().zip(levels) {
        *slot = word8_from_hex(s).ok_or("witness level is not 64 hex characters")?;
    }
    Ok(path)
}

fn profile_from_str(s: &str) -> Result<FriProfile> {
    match s {
        "production" => Ok(FriProfile::Production),
        "test" => Ok(FriProfile::Test),
        other => bad(format!("unknown FRI profile {other:?}; use \"production\" or \"test\"")),
    }
}

/// Who an output slot pays. Upstream's `Payee`.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Payee {
    /// Someone else (or this wallet by its address): a payment.
    To(ShieldedAddress),
    /// This wallet: change.
    Me,
    /// Nobody: a zero-value dummy whose envelope is sealed to a throwaway key, so it opens to no
    /// one, **the sender included**. A dummy slot must be indistinguishable from a used one, and a
    /// slot this wallet could open would say which slots were real.
    Nobody,
}

/// One hidden-asset bundle as this wallet plans it, before any proof: the notes each group spends,
/// what each output slot pays, and the bundle's four public words. Upstream's `Plan`.
///
/// Slots 0–1 (in and out) carry a **private** asset `A` — a witness word the chain never sees —
/// and slots 2–3 carry RAND and pay the fee. A bundle whose asset is RAND itself (`A = 0`) keeps
/// the pre-chain-14 shape: the value and the fee both in slots 2–3, slots 0–1 dummies.
///
/// The one difference from upstream's `Plan` is that each note arrives with the Merkle path the
/// client fetched for it: this crate does no I/O, so `prepare_bundle`'s anchor-and-witness fetch is
/// the caller's and the paths ride in the request.
struct BundlePlan {
    asset: u32,
    /// Slots 0–1: the notes of `asset`. Empty when `asset` is RAND.
    a_slots: Vec<Slot>,
    /// Slots 2–3: the RAND notes.
    r_slots: Vec<Slot>,
    /// The payment, if the bundle pays anyone: the recipient and the amount, in `asset`. `None`
    /// for a burn, which pays nobody inside the pool.
    to: Option<(ShieldedAddress, u64)>,
    fee: u64,
    /// Burned from the asset's slots (`asset` must then be a token).
    burn_a: u64,
    /// RAND burned from slots 2–3: an RPL-2 invoke's deposit into the program's vault
    /// ([`build_invoke_unproven`]); 0 for a transfer and a bridge burn. This crate builds no `Bond`.
    burn_r: u64,
    /// The memo sealed with the payment slot, `""` for none — never with change or a dummy.
    memo: String,
}

impl BundlePlan {
    fn amount(&self) -> u64 {
        self.to.as_ref().map_or(0, |(_, a)| *a)
    }

    fn a_sum(&self) -> Result<u64> {
        checked_sum(self.a_slots.iter().map(|(n, _, _)| n.amount))
    }

    fn r_sum(&self) -> Result<u64> {
        checked_sum(self.r_slots.iter().map(|(n, _, _)| n.amount))
    }

    /// The asset change (slots 0–1), through the very arithmetic `plan_transfer` reported.
    fn change_a(&self) -> Result<u64> {
        change_a_of(self.asset, self.a_sum()?, self.amount(), self.burn_a)
    }

    /// The RAND change (slots 2–3), through the very arithmetic `plan_transfer` reported.
    fn change_r(&self) -> Result<u64> {
        change_r_of(self.asset, self.r_sum()?, self.amount(), self.fee, self.burn_r)
    }

    /// What each output slot pays, and how much — upstream's `Plan::outputs`, the one place the
    /// slot layout is decided:
    ///
    /// * a RAND bundle is `[nobody, nobody, pay, change_r]`;
    /// * a token bundle is `[pay, change_a, change_r, nobody]`.
    ///
    /// A zero amount is a dummy sealed to nobody, **a change of exactly zero included** — a
    /// zero-value note is worth nothing to keep, and a slot that looked different when a change
    /// happened to be zero would leak that fact.
    fn outputs(&self) -> Result<[(Payee, u64); BUNDLE_SLOTS]> {
        let pay = |amount: u64| match &self.to {
            Some((dest, _)) if amount > 0 => (Payee::To(dest.clone()), amount),
            _ => (Payee::Nobody, 0),
        };
        let mine = |amount: u64| if amount > 0 { (Payee::Me, amount) } else { (Payee::Nobody, 0) };
        Ok(if self.asset == 0 {
            [(Payee::Nobody, 0), (Payee::Nobody, 0), pay(self.amount()), mine(self.change_r()?)]
        } else {
            [pay(self.amount()), mine(self.change_a()?), mine(self.change_r()?), (Payee::Nobody, 0)]
        })
    }

    /// The slot the payment sits in — 2 for a RAND bundle, 0 for a token's — or `None` when the
    /// bundle **pays nobody**, which is every burn (`to: None`). The `None` arm is what makes
    /// [`payment_of`] structurally unable to hand a client a dummy slot's disclosure key: slot 0
    /// of a burn is a `Payee::Nobody` output sealed to a throwaway key, and a method that
    /// answered `0` there would name it as the payment.
    ///
    /// Keyed on `self.to`, never on `self.asset` alone: the asset decides *which* slot pays, the
    /// destination decides *whether* one does.
    fn payment_slot(&self) -> Option<usize> {
        self.to.as_ref()?;
        Some(if self.asset == 0 { A_SLOTS } else { 0 })
    }
}

/// The payment's slot, its per-transaction disclosure key and its commitment — all three `None`
/// for a bundle that pays nobody.
///
/// The one place a result's payment scalars are derived, so a `ProveResult` and a `BurnResult`
/// cannot disagree about which slot the payment is in, and so no caller has to remember to apply
/// an index to the right one of three four-wide arrays. That remembering is exactly the bug these
/// scalars exist to remove: on chain 13 the payment was always index 0, and all three shipped
/// clients read `tx_keys[0]`/`commitments[0]`; on chain 14 index 0 of a RAND transfer is a
/// zero-value dummy sealed to a throwaway key, so the old read returns a receipt that opens
/// nothing.
fn payment_of(plan: &BundlePlan, prepared: &Prepared) -> (Option<usize>, Option<String>, Option<String>) {
    match plan.payment_slot() {
        None => (None, None, None),
        Some(k) => (
            Some(k),
            Some(hex::encode(prepared.tx_keys[k].0)),
            Some(word8_to_hex(&prepared.bundle.commitments[k])),
        ),
    }
}

/// A planned bundle with its witness built, its outputs chosen and its envelopes sealed — every
/// field of the bundle but its proof, which is left empty. Upstream's `Prepared`.
///
/// A bundle is proved only once the whole transaction around it exists: its proof carries
/// [`Transaction::binding`] as its public input segment, and the binding covers every field of the
/// transaction except the proof — the action, the four envelopes, the chain id. So the wallet
/// builds the transaction from this first, takes its binding, and then proves
/// ([`prove_transaction`]).
struct Prepared {
    /// The bundle, `proof` empty.
    bundle: Bundle,
    /// The guest's private inputs (`hidden::hidden_bundle_inputs`).
    words: Vec<u32>,
    /// The digest this wallet computed from its own plaintext, which the proof must publish.
    expected: Word8,
    /// One fresh per-transaction key per envelope, in slot order.
    tx_keys: [TxKey; BUNDLE_SLOTS],
    change_a: u64,
    change_r: u64,
    /// The chain's bundle guest ([`chain_guests`]) — the program this bundle is proved with.
    guest: Word8,
    /// The chain runs split authorisation (fullnode spec 2026-09-28 §4.1): `guest` is bundle guest
    /// v3, `words` carries the viewing key `nk` and `salt` **instead of the spend key**, `expected`
    /// is the v3 digest, and the transaction needs a second proof — the auth proof, made by this
    /// wallet over its spend key and `salt`, publishing `auth_commit` ([`prove_auth_locally`]).
    v3: bool,
    /// 256 fresh random bits, drawn for this bundle alone: a repeated salt repeats `auth_commit`
    /// and links two transactions to one wallet, and no guest can tell. Zero when not `v3`.
    salt: Word8,
    /// `auth::auth_commit(nk, salt)` — the bundle's `auth_commit`, which the auth proof must
    /// publish and the v3 digest folds in. Zero when not `v3`.
    auth_commit: Word8,
    /// What this transaction's bindings bind (BIND-1): every proof of it is made over them.
    domain: BindingDomain,
}

/// The witness carries a long-term secret — `nk` on v3, the spend key on v1/v2 — and `salt` is what
/// keeps `auth_commit` unlinkable, so both are wiped when the bundle is dropped, on every path, the
/// error returns included (upstream's `Drop for Prepared`). A copy the prover took is its to wipe.
impl Drop for Prepared {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.words.zeroize();
        self.salt.zeroize();
    }
}

/// Build one hidden-asset bundle from a plan, the anchor and the bundle's `time` — upstream's
/// `build_bundle`, line for line.
///
/// Every slot the plan does not fill is a dummy: a zero-value input under this wallet's own key
/// carrying that slot's asset (`hidden::slot_asset`), and a zero-value output to a throwaway key,
/// **each with a fresh blinding** — two identical dummies would repeat a nullifier or a commitment
/// and taint the proof (spec §3.3), and a repeated one across transactions would be refused as
/// spent. Every output envelope is sealed under its own fresh transaction key.
///
/// `guests` is the chain's ([`chain_guests`]). On bundle guest v3 (split authorisation) the bundle
/// draws a fresh salt, carries `auth_commit = H(AUTH, nk, salt)`, and its witness is the v3 one —
/// `nk` and the salt, **never the spend key** — with the v3 digest expected; on every other guest
/// the bundle is what it always was, `auth_commit` zero.
fn build_bundle(
    w: &Wallet,
    plan: &BundlePlan,
    format: EnvelopeFormat,
    anchor: Word8,
    time: u32,
    guests: &ChainGuests,
    domain: BindingDomain,
) -> Result<Prepared> {
    let pk_self = w.vk.pk();
    let asset = plan.asset;
    // The guest stages every input under this wallet's key, and asserts on one that is not; the
    // callers (`group_slots`) already refuse a foreign note, so this is defence in depth.
    let slot_input = |k: usize, spent: Option<&Slot>| -> Result<Slot> {
        match spent {
            Some(s) => {
                if s.0.pk != pk_self {
                    return bad("a note in this bundle is not owned by this wallet's key");
                }
                Ok(*s)
            }
            None => Ok((Note::new(pk_self, [0; 8], 0, hidden::slot_asset(k, asset), time), [[0u32; 8]; DEPTH], 0)),
        }
    };
    let inputs: [Slot; BUNDLE_SLOTS] = [
        slot_input(0, plan.a_slots.first())?,
        slot_input(1, plan.a_slots.get(1))?,
        slot_input(2, plan.r_slots.first())?,
        slot_input(3, plan.r_slots.get(1))?,
    ];

    let mut outs = [HiddenOutput { pk: [0; 8], amount: 0, r: [0; 8] }; BUNDLE_SLOTS];
    let mut envelopes: Vec<Envelope> = Vec::with_capacity(BUNDLE_SLOTS);
    let mut commitments = [[0u32; 8]; BUNDLE_SLOTS];
    let mut keys: Vec<TxKey> = Vec::with_capacity(BUNDLE_SLOTS);
    for (k, (payee, amount)) in plan.outputs()?.into_iter().enumerate() {
        // The throwaway key a dummy is sealed to — and owned by — exists only for this call and is
        // dropped with it, so nobody, this wallet included, can ever open that envelope.
        let nobody = matches!(payee, Payee::Nobody).then(Wallet::generate);
        let pk = match (&payee, &nobody) {
            (Payee::To(dest), _) => dest.pk,
            (Payee::Me, _) => pk_self,
            (Payee::Nobody, Some(t)) => t.vk.pk(),
            (Payee::Nobody, None) => return bad("a throwaway key for every dummy (wallet bug)"),
        };
        outs[k] = HiddenOutput { pk, amount, r: fresh_word() };
        // The guest commits every output with `from = pk_self`, its slot's asset and the bundle's
        // time, so the note the wallet seals is derived from the witness rather than restated.
        let note = outs[k].note(k, pk_self, asset, time);
        commitments[k] = note.commitment();
        let key = TxKey::random();
        // Every output in the chain's one envelope format, so all four are the same size; only the
        // payment carries the memo (change and dummies seal an empty field).
        let sealed = match (&payee, &nobody) {
            (Payee::To(dest), _) => seal_note_as(format, &w.vk, dest, &note, &key, &plan.memo),
            (Payee::Me, _) => seal_note_as(format, &w.vk, &w.address, &note, &key, ""),
            (Payee::Nobody, Some(t)) => seal_note_as(format, &t.vk, &t.address, &note, &key, ""),
            (Payee::Nobody, None) => return bad("a throwaway key for every dummy (wallet bug)"),
        };
        envelopes.push(sealed.map_err(|e| format!("sealing output {k}'s envelope: {e}"))?);
        keys.push(key);
    }
    let nullifiers: [Word8; BUNDLE_SLOTS] = std::array::from_fn(|k| w.vk.nullifier(&inputs[k].0.commitment()));
    // The ledger refuses a repeated nullifier or commitment and the guest taints on one; with a
    // fresh blinding per slot neither can happen, so one here is a bug worth stopping on before a
    // proof is paid for.
    for i in 0..BUNDLE_SLOTS {
        for j in i + 1..BUNDLE_SLOTS {
            if nullifiers[i] == nullifiers[j] || commitments[i] == commitments[j] {
                return bad(format!("slots {i} and {j} repeat a nullifier or a commitment (wallet bug)"));
            }
        }
    }
    // A burn is a public boundary, so it names its asset; everything else publishes 0, which the
    // ledger requires of every non-burning action (`TxError::UnsupportedAsset`).
    let burn_asset = if plan.burn_a != 0 { asset } else { 0 };
    let digest_input = HiddenDigestInput {
        anchor,
        nullifiers,
        commitments,
        fee: plan.fee,
        burn_a: plan.burn_a,
        burn_r: plan.burn_r,
        burn_asset,
        time,
    };
    let (salt, auth_commit, expected, words) = if guests.v3 {
        // Fresh for every bundle, never derived from anything: a repeated salt repeats
        // `auth_commit` and links the two transactions to one wallet (fullnode spec §4.1).
        let salt = fresh_word();
        let auth_commit = randprotocol_zkvm::auth::auth_commit(&w.vk.nk, &salt);
        let expected = hidden::hidden_bundle_digest_v3(&HiddenDigestInputV3 { base: digest_input, auth_commit });
        // The v3 witness: `nk` where v1/v2 hold the spend key, the salt appended. No word of it
        // is the spend key's, which is what lets it go to a prover that must not be able to spend.
        let words = hidden::hidden_bundle_inputs_v3(
            &w.vk, &salt, &inputs, &outs, anchor, plan.fee, plan.burn_a, plan.burn_r, asset, time,
        );
        (salt, auth_commit, expected, words)
    } else {
        let expected = hidden::hidden_bundle_digest(&digest_input);
        let words = hidden::hidden_bundle_inputs(
            &w.sk, &inputs, &outs, anchor, plan.fee, plan.burn_a, plan.burn_r, asset, time,
        );
        ([0; 8], [0; 8], expected, words)
    };
    let envelopes: [Envelope; BUNDLE_SLOTS] =
        envelopes.try_into().map_err(|_| "a bundle has four envelopes".to_string())?;
    let tx_keys: [TxKey; BUNDLE_SLOTS] =
        keys.try_into().map_err(|_| "a bundle has four transaction keys".to_string())?;
    let bundle = Bundle {
        anchor,
        nullifiers,
        commitments,
        fee: plan.fee,
        burn_a: plan.burn_a,
        burn_r: plan.burn_r,
        burn_asset,
        time,
        envelopes,
        proof: Vec::new(),
        // Set before the transaction around it exists, so the binding both proofs are made over
        // covers it. Zero on a chain without genesis `hc_auth`, which that chain requires.
        auth_commit,
        auth_proof: Vec::new(),
    };
    Ok(Prepared {
        bundle,
        words,
        expected,
        tx_keys,
        change_a: plan.change_a()?,
        change_r: plan.change_r()?,
        guest: guests.hc,
        v3: guests.v3,
        salt,
        auth_commit,
        domain,
    })
}

/// Make the auth proof (split authorisation) **on this device** — always here, never on a prover,
/// because its witness is the spend key. Tier 10: seconds natively, and small enough for wasm32.
/// Upstream's `prove_auth_locally`, with its check that the `c` the proof publishes is the
/// bundle's `auth_commit` (both computed from this wallet's own `nk` and salt, so a mismatch is a
/// bug here, caught before a bundle proof is paid for).
fn prove_auth_locally(
    prepared: &Prepared,
    sk: &SpendKey,
    binding: &[u32; TX_BINDING_WORDS],
    profile: FriProfile,
) -> Result<Vec<u8>> {
    let (proof, c, _tier) = prove_auth(profile, sk, &prepared.salt, binding, Backend::Cpu)
        .map_err(|e| format!("proving the spend authorisation failed: {e}"))?;
    if c != prepared.auth_commit {
        return bad("the auth proof published a commitment this bundle does not carry; refusing to submit (wallet bug)");
    }
    Ok(proof)
}

/// Put `tx`'s auth proof in place, made over `tx`'s own binding — a no-op on a chain without
/// split authorisation. The binding blanks both proofs ([`Transaction::binding`]), so it is the
/// same before and after, and the bundle proof made next (here or on a prover) is bound to the
/// same words. Returns the auth proof's size, 0 for none.
fn authorise(tx: &mut Transaction, prepared: &Prepared, sk: &SpendKey, profile: FriProfile) -> Result<usize> {
    if !prepared.v3 {
        return Ok(0);
    }
    let binding: [u32; TX_BINDING_WORDS] = tx.binding(&prepared.domain);
    let auth = prove_auth_locally(prepared, sk, &binding, profile)?;
    let bytes = auth.len();
    tx.bundle.as_mut().ok_or("a shielded transaction has a bundle")?.auth_proof = auth;
    debug_assert_eq!(tx.binding(&prepared.domain), binding, "filling the auth proof in never moves the binding");
    Ok(bytes)
}

/// Prove `tx`'s one bundle against `tx`'s own binding, in place — upstream's `prove_transaction`.
///
/// **The order is load-bearing.** The binding is taken with the proof still empty, because a proof
/// cannot commit to itself: `Transaction::binding` blanks every proof byte string before hashing,
/// so filling the proof in afterwards cannot move it (asserted here in a debug build, as upstream
/// does). Prove first and bind afterwards and the proof would be made over a binding the chain
/// never recomputes.
///
/// This is the slow call — a tier-14 hidden-asset bundle proof takes on the order of a minute and a
/// half on a laptop CPU and peaks at [`PROVER_PEAK_MEMORY_BYTES`], so a client runs it off the UI
/// thread and never two at once. Returns the tier and the proof's size.
///
/// The proof is made with the chain's bundle guest (`prepared.guest`, from [`chain_guests`]), so a
/// chain whose genesis pins the v2 guest gets a v2 proof and a split-authorisation chain a v3 one.
/// There the auth proof is made first ([`authorise`]: seconds, so a failure costs no bundle proof),
/// over the same binding, from `sk` — the one place the spend key is used.
fn prove_transaction(tx: &mut Transaction, prepared: &Prepared, sk: &SpendKey, profile: FriProfile) -> Result<(u8, usize)> {
    authorise(tx, prepared, sk, profile)?;
    let binding: [u32; TX_BINDING_WORDS] = tx.binding(&prepared.domain);
    let (proof, digest, tier) = prove_bundle_for(&prepared.guest, profile, &prepared.words, &binding, Backend::Cpu)
        .map_err(|e| format!("proving failed: {e}"))?;
    // The guest taints its digest instead of failing when a witness violates the relation, so a
    // proof that does not publish the digest this wallet computed from its own plaintext is a bug
    // here, not something the node could explain.
    if digest != prepared.expected {
        return bad("the proof published a digest this wallet did not build; refusing to submit (wallet bug)");
    }
    let proof_bytes = proof.len();
    tx.bundle.as_mut().ok_or("a shielded transaction has a bundle")?.proof = proof;
    debug_assert_eq!(tx.binding(&prepared.domain), binding, "filling the proof in never moves the binding");
    Ok((tier, proof_bytes))
}

/// The `(note, path, leaf index)` slots one group of a bundle spends, with each note checked to be
/// this wallet's, of that group's asset, and worth something. Returns the slots, the leaf indices
/// and the total the notes hold.
fn group_slots(w: &Wallet, inputs: &[ProveInput], asset: u32) -> Result<(Vec<Slot>, Vec<u64>, u64)> {
    if inputs.len() > BUNDLE_INPUTS {
        return bad(format!("a group of a bundle spends one or two notes, not {}", inputs.len()));
    }
    let pk_self = w.vk.pk();
    let mut slots = Vec::with_capacity(BUNDLE_INPUTS);
    let mut spent = Vec::new();
    let mut sum = 0u64;
    for input in inputs {
        let note = input.note.plaintext()?;
        if note.pk != pk_self {
            return bad(format!("note at leaf {} is not owned by this wallet", input.note.index));
        }
        if note.asset != asset {
            return bad(format!(
                "note at leaf {} holds asset {}, but this group spends asset {asset}",
                input.note.index, note.asset
            ));
        }
        if note.amount == 0 {
            return bad(format!("note at leaf {} is worth nothing", input.note.index));
        }
        let index = u32::try_from(input.note.index).map_err(|_| "leaf index does not fit 32 bits")?;
        slots.push((note, parse_path(&input.path)?, index));
        spent.push(input.note.index);
        sum = sum.checked_add(note.amount).ok_or("input amounts overflow")?;
    }
    Ok((slots, spent, sum))
}

// ------------------------------------------------------------------ proving a transfer

#[derive(Deserialize)]
pub struct ProveRequest {
    pub spend_key: String,
    pub chain_id: u64,
    /// The chain's genesis hash, 64 hex — required on every chain that binds it (BIND-1,
    /// [`binding_domain_of`]), ignored on the chain-id-bound chains 14–19.
    #[serde(default)]
    pub genesis: Option<String>,
    /// Recipient address: `rand1…`, or a `rand2…` / `rand3…` one (issue #217, [`parse_recipient`]).
    pub to: String,
    /// Units of `asset`, decimal string.
    pub amount: String,
    /// RAND units, decimal string. The floor for a transfer is `gas::BUNDLE_BASE`.
    pub fee: String,
    /// The asset being transferred: 0 (RAND) or a registry index. **Optional, defaulting to 0**,
    /// so a request shaped as the pre-chain-14 clients send it is still a RAND transfer.
    #[serde(default)]
    pub asset: u32,
    /// The head anchor: `rand_getAnchor` with no height.
    pub anchor_height: u64,
    pub anchor_root: String,
    /// One or two notes of `asset` (slots 0–1 for a token, slots 2–3 for RAND); the witness roots
    /// must equal `anchor_root`.
    pub inputs: Vec<ProveInput>,
    /// One or two RAND notes for the fee (slots 2–3), when `asset >= 1`. **Optional and empty for
    /// a RAND transfer**, whose fee comes out of `inputs`.
    #[serde(default)]
    pub fee_inputs: Vec<ProveInput>,
    /// `"production"` (chain 14) or `"test"`.
    #[serde(default = "default_profile")]
    pub profile: String,
    /// The memo sealed with the payment (spec 2026-09-26 §2.3), `""` (the default) for none.
    /// Only the payee's output carries it; change and dummies carry an empty field.
    #[serde(default)]
    pub memo: String,
    /// The chain's `envelope_bytes`, from `rand_getLimits` — `null` (the default) on a chain that
    /// does not declare it, which seals the legacy envelope and carries no memo.
    #[serde(default)]
    pub envelope_bytes: Option<u32>,
    /// The chain's bundle guest, `rand_status.hc_bundle` (64 hex); a guest this build does not
    /// carry is refused before anything is built. Absent **together with `hc_auth`** means the
    /// guests of the chain this build's defaults describe ([`chain_guests`]).
    #[serde(default)]
    pub hc_bundle: Option<String>,
    /// The chain's auth guest, `rand_status.hc_auth` (64 hex, or `null` on a chain without split
    /// authorisation). Bundle guest v3 needs it, equal to this build's auth guest; a v1/v2 guest
    /// beside one, or v3 without one, is refused before anything is proved ([`chain_guests`]).
    #[serde(default)]
    pub hc_auth: Option<String>,
    /// The chain's `bundle_gas_limit`, from `rand_getLimits` (constraint set 8, spec 2026-09-28
    /// §4.3): the gas every bundle proof on a chain with a `gas` section must declare, exactly.
    /// `null` (the default) is a chain without the section, or a node that predates the field.
    /// A value other than this build's guest ceiling is refused before anything is built
    /// ([`check_bundle_gas_limit`]).
    #[serde(default)]
    pub bundle_gas_limit: Option<u64>,
}

#[derive(Serialize)]
pub struct ProveResult {
    /// `bincode(Transaction)` as hex — the parameter of `rand_sendTransaction`.
    pub tx_hex: String,
    /// The transaction hash the node will report.
    pub hash: String,
    pub time: u32,
    pub asset: u32,
    /// Units of `asset`.
    pub amount: String,
    /// Change in units of `asset`, back to this wallet. For a RAND transfer this is the RAND
    /// change, exactly as before.
    pub change: String,
    /// RAND change from the fee slots when `asset` is a token; `"0"` when `asset` is RAND, whose
    /// change is `change`.
    pub fee_change: String,
    pub fee: String,
    pub tier: u8,
    pub proof_bytes: usize,
    /// The auth proof's size (split authorisation: the transaction's second proof, made on this
    /// device over the spend key); 0 on a chain without it. `tx_bytes` counts both proofs.
    pub auth_proof_bytes: usize,
    pub tx_bytes: usize,
    /// One per slot, in slot order.
    pub nullifiers: [String; BUNDLE_SLOTS],
    pub commitments: [String; BUNDLE_SLOTS],
    /// The per-slot disclosure keys, in slot order — the honest picture of the bundle. The dummy
    /// slots' keys open envelopes sealed to a throwaway key and are worth nothing to anybody.
    /// **A client wanting "the key for this payment" reads [`ProveResult::payment_tx_key`]**, not
    /// an index into this array.
    pub tx_keys: [String; BUNDLE_SLOTS],
    /// Which slot the payment sits in: 2 for a RAND transfer, 0 for a token's. Never `null` on a
    /// transfer (which always pays someone); `null` on a burn, which pays nobody.
    pub payment_slot: Option<usize>,
    /// **The disclosure key of the note that pays the recipient** — `tx_keys[payment_slot]`,
    /// resolved here so no client has to. Handing it out discloses exactly the payment and
    /// nothing else (randscan.org opens it). `null` when the bundle pays nobody.
    pub payment_tx_key: Option<String>,
    /// **The commitment of the note that pays the recipient** — `commitments[payment_slot]`,
    /// resolved here likewise. The leaf a receipt points at. `null` when nobody is paid.
    pub payment_commitment: Option<String>,
    /// Leaf indices of the notes this bundle spends — the asset group's, then the RAND group's —
    /// for the client to mark `pending`.
    pub spent_indices: Vec<u64>,
    /// 1. One hidden-asset bundle, one proof.
    pub proofs: u8,
}

/// The chain ids of every public chain whose genesis carries no `envelope_bytes` (fullnode issue
/// #64): chains 14–17, every chain that ran a build able to seal the memo form. Chains before 14
/// are retired and their data deleted fleet-wide, so nothing admits a transaction for them; chain
/// 18 is cut with `envelope_bytes` 1860, so it is not here. The same list as
/// `randprotocol_client::LEGACY_ENVELOPE_CHAIN_IDS`; every chain cut without the field is added
/// here, and to the shells' copies (`ui/lib/memo.js`, iOS `SendLinkRules`, Android `Memo`), which
/// gate their memo fields on it and read this build's list from `version`.
pub const LEGACY_ENVELOPE_CHAIN_IDS: &[u64] = &[14, 15, 16, 17];

/// The envelope format for a transaction on `chain_id` given the node's `envelope_bytes` claim
/// (issue #64). `rand_getLimits` is the node's word and nothing in it is authenticated. On a chain
/// whose genesis sets no `envelope_bytes` the ledger still admits any envelope up to 2 048 bytes,
/// so a node — or anything between this wallet and it — answering `1860` there would have this
/// wallet seal every output at 1 860 bytes among everyone else's 1 348: a permanent, public tag on
/// each of its transactions. The node cannot serve its genesis file, so the claim cannot be
/// checked against it; instead the memo form is refused outright on every id in
/// [`LEGACY_ENVELOPE_CHAIN_IDS`], whatever the node says. The chain id is the one thing a lying
/// node cannot move: it is bound into the transaction, and a transaction carrying the wrong one is
/// refused `WrongChain` by the real chain — no admission, so no tag. The reverse lie (a memo chain
/// answered as legacy) only gets the transaction refused `EnvelopeSize`: a nuisance, not a leak.
pub fn envelope_format_on(chain_id: u64, envelope_bytes: Option<u32>) -> EnvelopeFormat {
    if LEGACY_ENVELOPE_CHAIN_IDS.contains(&chain_id) {
        return EnvelopeFormat::Legacy;
    }
    EnvelopeFormat::for_chain(envelope_bytes)
}

/// Constraint set 8 (spec 2026-09-28 §4.3): under a `gas` section every bundle proof must declare
/// the chain's `bundle_gas_limit` as its `GAS_LIMIT`, exactly, or the ledger refuses it
/// (`TxError::BundleGasLimit`, permanent). This build's bundle guest declares its header ceiling,
/// `gas::bundle_gas_limit_pin()` = `gas_max(14, 0, 0)` = 22 527 (constraint set 11; 20 479 under set 9) — the prover's default and the one
/// value genesis accepts. A chain naming any other value runs a bundle guest this wallet does not
/// have: refused here, before a proof is paid for. `None` is a chain without the section (or a node
/// that predates the field), on which no limit is checked.
pub fn check_bundle_gas_limit(bundle_gas_limit: Option<u64>) -> Result<()> {
    let ours = gas::bundle_gas_limit_pin();
    match bundle_gas_limit {
        Some(b) if b != ours => bad(format!(
            "this chain pins every bundle at {b} gas, but this wallet's bundle guest declares {ours}; update the wallet"
        )),
        _ => Ok(()),
    }
}

/// The envelope format a transaction on `chain_id` is sealed in (spec 2026-09-26 §2.4), from the
/// chain's `envelope_bytes` (`rand_getLimits`; `None` on a chain that does not declare it) through
/// [`envelope_format_on`]'s issue-#64 pin, and the memo checked against it — both before any
/// witness is built or proof paid for. A legacy envelope has no room for a memo, so a non-empty one
/// is refused rather than silently dropped.
fn envelope_format_for(chain_id: u64, envelope_bytes: Option<u32>, memo: &str) -> Result<EnvelopeFormat> {
    let format = envelope_format_on(chain_id, envelope_bytes);
    if !memo.is_empty() && format == EnvelopeFormat::Legacy {
        if EnvelopeFormat::for_chain(envelope_bytes) == EnvelopeFormat::Memo {
            return bad(format!(
                "chain {chain_id} carries no memo: its genesis sets no envelope size, whatever the node claims \
                 (send again with an empty memo)"
            ));
        }
        return bad("this chain carries no memo: its envelopes predate it (send again with an empty memo)");
    }
    if memo.len() > MEMO_TEXT_MAX_BYTES {
        return bad(format!("memo is {} bytes, at most {MEMO_TEXT_MAX_BYTES}", memo.len()));
    }
    Ok(format)
}

/// Everything [`prove_transfer`] does except the proof: parse, check, select the slots, build the
/// bundle and assemble the transaction with its proof empty. Split out so the shape the ledger
/// checks — the slot layout, the burn words, the fee — is testable in milliseconds rather than the
/// ~100 s a real proof costs.
struct TransferBuild {
    plan: BundlePlan,
    prepared: Prepared,
    /// The transaction, its bundle's proof still empty. [`prove_transaction`] fills it in.
    tx: Transaction,
    asset: u32,
    amount: u64,
    fee: u64,
    time: u32,
    spent_indices: Vec<u64>,
    profile: FriProfile,
    proofs: u8,
}

fn build_transfer_unproven(req: &ProveRequest, guests: &ChainGuests) -> Result<(Wallet, TransferBuild)> {
    let w = Wallet::from_hex(&req.spend_key)?;
    // Any KEM scheme's address (issue #217); before the chain's KEM height the node refuses a
    // `rand2` / `rand3` payee, after the proof — the clients warn before they send to one.
    let dest = parse_recipient(&req.to).map_err(|e| format!("recipient: {e}"))?;
    let amount = parse_units(&req.amount, "amount")?;
    let fee = parse_units(&req.fee, "fee")?;
    if amount == 0 {
        return bad("amount must be greater than zero");
    }
    if fee < gas::BUNDLE_BASE {
        return bad(format!("fee {} is below the bundle floor {}", fee, gas::BUNDLE_BASE));
    }
    if req.inputs.is_empty() {
        return bad("a bundle spends one or two notes");
    }
    let root = word8_from_hex(&req.anchor_root).ok_or("anchor_root is not 64 hex characters")?;
    let time = u32::try_from(req.anchor_height).map_err(|_| "anchor height does not fit a bundle's time field")?;
    let profile = profile_from_str(&req.profile)?;
    let format = envelope_format_for(req.chain_id, req.envelope_bytes, &req.memo)?;
    check_bundle_gas_limit(req.bundle_gas_limit)?;

    // Which group `inputs` belongs to is what `asset` decides — the whole difference between the
    // two shapes, and the reason a request with neither new field is still a RAND transfer.
    let (a_slots, a_spent, a_held, r_slots, r_spent, r_held) = if req.asset == 0 {
        if !req.fee_inputs.is_empty() {
            return bad(
                "a RAND transfer pays its fee out of the notes in `inputs`; `fee_inputs` names the RAND notes of \
                 a transfer of a token",
            );
        }
        let (r, spent, held) = group_slots(&w, &req.inputs, 0)?;
        (Vec::new(), Vec::new(), 0u64, r, spent, held)
    } else {
        if req.fee_inputs.is_empty() {
            return bad(format!(
                "a transfer of asset {} pays its fee in RAND: name one or two RAND notes in `fee_inputs`",
                req.asset
            ));
        }
        let (a, a_spent, a_held) = group_slots(&w, &req.inputs, req.asset)?;
        let (r, r_spent, r_held) = group_slots(&w, &req.fee_inputs, 0)?;
        (a, a_spent, a_held, r, r_spent, r_held)
    };

    // The guest's balance equation per group, checked here so a shortfall costs no proof.
    if req.asset == 0 {
        let need = bundle_need(amount, fee, 0)?;
        if r_held < need {
            return bad(format!(
                "inputs hold {}, but amount + fee is {}",
                amount_of(0, r_held),
                amount_of(0, need)
            ));
        }
    } else {
        if a_held < amount {
            return bad(format!(
                "the notes of asset {} hold {a_held} units, but the transfer is {amount}",
                req.asset
            ));
        }
        if r_held < fee {
            return bad(format!(
                "the RAND notes hold {}, but the fee is {}",
                amount_of(0, r_held),
                amount_of(0, fee)
            ));
        }
    }

    let plan = BundlePlan {
        asset: req.asset,
        a_slots,
        r_slots,
        to: Some((dest, amount)),
        fee,
        burn_a: 0,
        burn_r: 0,
        memo: req.memo.clone(),
    };
    let prepared = build_bundle(&w, &plan, format, root, time, guests, binding_domain_of(req.chain_id, req.genesis.as_deref())?)?;
    // The whole transaction first, its bundle's proofs empty; then the proofs, bound to it.
    let tx = Transaction::shielded(req.chain_id, prepared.bundle.clone(), Action::None);
    let spent_indices = a_spent.into_iter().chain(r_spent).collect();
    Ok((
        w,
        TransferBuild { plan, prepared, tx, asset: req.asset, amount, fee, time, spent_indices, profile, proofs: 1 },
    ))
}

/// Build, prove and encode a plain shielded transfer (`Action::None`) of RAND or of any registry
/// token. Since chain 14 both are the same transaction: one hidden-asset bundle whose asset is a
/// witness word the chain never sees, so nobody without a key can tell which moved.
///
/// This is the slow call — see `prove_transaction`. Nothing is submitted.
pub fn prove_transfer(req: &ProveRequest) -> Result<ProveResult> {
    let guests = chain_guests(req.hc_bundle.as_deref(), req.hc_auth.as_deref())?;
    let (w, mut b) = build_transfer_unproven(req, &guests)?;
    let (tier, proof_bytes) = prove_transaction(&mut b.tx, &b.prepared, &w.sk, b.profile)?;
    Ok(transfer_result(&transfer_scalars(&b), &b.tx, tier, proof_bytes))
}

/// The per-slot arrays of a built bundle, as hex, in slot order: nullifiers, commitments and the
/// per-transaction disclosure keys.
fn slot_hex(prepared: &Prepared) -> ([String; BUNDLE_SLOTS], [String; BUNDLE_SLOTS], [String; BUNDLE_SLOTS]) {
    let bundle = &prepared.bundle;
    (
        std::array::from_fn(|k| word8_to_hex(&bundle.nullifiers[k])),
        std::array::from_fn(|k| word8_to_hex(&bundle.commitments[k])),
        std::array::from_fn(|k| hex::encode(prepared.tx_keys[k].0)),
    )
}

/// Everything a [`ProveResult`] says that the proof does not decide, taken from a transfer's build.
/// [`prove_transfer`] and [`finish_proof`] both assemble their result from this, so a delegated
/// proof and a local one cannot answer differently.
fn transfer_scalars(b: &TransferBuild) -> PendingScalars {
    let (nullifiers, commitments, tx_keys) = slot_hex(&b.prepared);
    let (payment_slot, payment_tx_key, payment_commitment) = payment_of(&b.plan, &b.prepared);
    let (change, fee_change) =
        if b.asset == 0 { (b.prepared.change_r, 0) } else { (b.prepared.change_a, b.prepared.change_r) };
    PendingScalars {
        time: b.time,
        asset: b.asset,
        amount: b.amount.to_string(),
        change: change.to_string(),
        fee_change: fee_change.to_string(),
        fee: b.fee.to_string(),
        nullifiers,
        commitments,
        tx_keys,
        payment_slot,
        payment_tx_key,
        payment_commitment,
        spent_indices: b.spent_indices.clone(),
        proofs: b.proofs,
        relayer_fee: None,
        to_chain: None,
        token: None,
        to: None,
        invoke: None,
    }
}

/// A [`ProveResult`] from a transfer's scalars and its proved transaction.
fn transfer_result(s: &PendingScalars, tx: &Transaction, tier: u8, proof_bytes: usize) -> ProveResult {
    let encoded = tx.encode();
    ProveResult {
        hash: tx.hash().to_hex(),
        tx_bytes: encoded.len(),
        tx_hex: hex::encode(encoded),
        time: s.time,
        asset: s.asset,
        amount: s.amount.clone(),
        change: s.change.clone(),
        fee_change: s.fee_change.clone(),
        fee: s.fee.clone(),
        tier,
        proof_bytes,
        auth_proof_bytes: auth_proof_bytes_of(tx),
        nullifiers: s.nullifiers.clone(),
        commitments: s.commitments.clone(),
        tx_keys: s.tx_keys.clone(),
        payment_slot: s.payment_slot,
        payment_tx_key: s.payment_tx_key.clone(),
        payment_commitment: s.payment_commitment.clone(),
        spent_indices: s.spent_indices.clone(),
        proofs: s.proofs,
    }
}

/// The size of the auth proof `tx` carries, 0 for none (a chain without split authorisation).
fn auth_proof_bytes_of(tx: &Transaction) -> usize {
    tx.bundle.as_ref().map_or(0, |b| b.auth_proof.len())
}

// ------------------------------------------------------------------ proving a bridge burn

/// What [`prove_burn`] takes. Mirrors [`ProveRequest`] wherever a burn allows; the differences are,
/// in full:
///
/// - no `to` shielded address — a burn pays nobody inside the pool. The destination lives in
///   `to_chain`/`to`, which are the *far* chain's, not this one's;
/// - `token` and `to` are 64 hex characters of **plain bytes** (`Action::BridgeBurn`'s fields are
///   `[u8; 32]`), not `Word8`s — do not read either with `word8_from_hex`, which is little-endian
///   word by word. Upstream parses the same strings with `randprotocol_client::hex32`, which is
///   `hex::decode` into `[u8; 32]`, and `parse_bytes32` matches it;
/// - `asset`, `amount` and `relayer_fee` are the burn's own, all in units of `asset`;
/// - `inputs` are notes of `asset` (slots 0–1, where the burn destroys them) and `fee_inputs` are
///   RAND notes (slots 2–3, which pay the fee), one or two of each, all witnessed against the same
///   `anchor_root` — **one bundle, one proof**, unlike chain 13's two.
#[derive(Deserialize)]
pub struct BurnRequest {
    pub spend_key: String,
    pub chain_id: u64,
    /// The chain's genesis hash, 64 hex — required on every chain that binds it (BIND-1,
    /// [`binding_domain_of`]), ignored on the chain-id-bound chains 14–19.
    #[serde(default)]
    pub genesis: Option<String>,
    /// The registry index of the bridged token being burned. Never 0: see [`RAND_NOT_BRIDGED`].
    pub asset: u32,
    /// Units of `asset`, decimal string. The bundle burns exactly this through `burn_a`.
    pub amount: String,
    /// Units of `asset`, decimal string: the portion of `amount` the relayer keeps on the far
    /// side. A portion, never an addition — the release contract pays out `amount` in total, so
    /// burning `amount + relayer_fee` would strand the difference there forever.
    pub relayer_fee: String,
    /// The destination chain's bridge id (2, 3, 4 are the EVM/TVM chains; 5 is Solana).
    pub to_chain: u16,
    /// **New on chain 14.** The source-chain coin being redeemed, 32 plain bytes as 64 hex
    /// characters. One bridged token has several backings (zUSD is seven), so a burn names the coin
    /// it redeems and `(to_chain, token)` must be one of that asset's backings — otherwise the
    /// ledger refuses it `NotABacking`.
    pub token: String,
    /// The 32-byte recipient on `to_chain`, 64 hex characters of plain bytes (an EVM address is its
    /// 20 bytes left-padded with 12 zeros).
    pub to: String,
    /// RAND units, decimal string. The floor is `gas::BRIDGE_BURN_FEE`.
    pub fee: String,
    /// The head anchor: `rand_getAnchor` with no height.
    pub anchor_height: u64,
    pub anchor_root: String,
    /// One or two notes of `asset`; the witness roots must equal `anchor_root`.
    pub inputs: Vec<ProveInput>,
    /// One or two RAND notes for the fee; the witness roots must equal `anchor_root`.
    pub fee_inputs: Vec<ProveInput>,
    /// `"production"` (chain 14) or `"test"`.
    #[serde(default = "default_profile")]
    pub profile: String,
    /// The chain's `envelope_bytes`, from `rand_getLimits`, exactly as [`ProveRequest`]'s: a burn
    /// carries no memo, but its change and dummy outputs must still be the size the chain
    /// requires. `null` (the default) seals the legacy envelope.
    #[serde(default)]
    pub envelope_bytes: Option<u32>,
    /// The chain's bundle guest, exactly as [`ProveRequest`]'s.
    #[serde(default)]
    pub hc_bundle: Option<String>,
    /// The chain's auth guest, exactly as [`ProveRequest`]'s.
    #[serde(default)]
    pub hc_auth: Option<String>,
    /// The chain's `bundle_gas_limit`, exactly as [`ProveRequest`]'s.
    #[serde(default)]
    pub bundle_gas_limit: Option<u64>,
}

/// What [`prove_burn`] returns. One bundle, so every array is slot-ordered exactly as
/// [`ProveResult`]'s: slots 0–1 are the token's, slots 2–3 the RAND fee's.
#[derive(Serialize)]
pub struct BurnResult {
    /// `bincode(Transaction)` as hex — the parameter of `rand_sendTransaction`.
    pub tx_hex: String,
    pub hash: String,
    pub time: u32,
    pub asset: u32,
    /// Units of `asset`.
    pub amount: String,
    pub relayer_fee: String,
    pub to_chain: u16,
    /// The redeemed coin, normalized (lower case, no `0x`).
    pub token: String,
    /// The recipient on `to_chain`, normalized (lower case, no `0x`).
    pub to: String,
    /// Change in units of `asset`, back to this wallet.
    pub change: String,
    /// The RAND fee the bundle paid.
    pub fee: String,
    /// Change in RAND units, back to this wallet.
    pub fee_change: String,
    pub tier: u8,
    pub proof_bytes: usize,
    /// The auth proof's size, exactly as [`ProveResult`]'s.
    pub auth_proof_bytes: usize,
    pub tx_bytes: usize,
    pub nullifiers: [String; BUNDLE_SLOTS],
    pub commitments: [String; BUNDLE_SLOTS],
    pub tx_keys: [String; BUNDLE_SLOTS],
    /// **Always `null`**, and so are the two below: a burn pays nobody inside the pool — its
    /// destination is `to_chain`/`to` on the far side — so there is no payment note to disclose.
    /// The three fields are present, and present as `null`, so a client can read the same shape
    /// off a transfer and a burn rather than branching on which call it made.
    pub payment_slot: Option<usize>,
    pub payment_tx_key: Option<String>,
    pub payment_commitment: Option<String>,
    /// Leaf indices of every note this transaction spends — the token group's, then the RAND
    /// group's — for the client to mark `pending`.
    pub spent_indices: Vec<u64>,
    /// 1. Chain 13 proved a burn twice; chain 14 proves it once.
    pub proofs: u8,
}

/// 32 bytes of plain hex — `Action::BridgeBurn`'s `token` and `to` — exactly as
/// `randprotocol_client::hex32` reads the same strings off the `rand bridge-burn` flags. A `0x`
/// prefix and upper case are accepted and normalized away; the byte order is never touched.
fn parse_bytes32(s: &str, what: &str) -> Result<[u8; 32]> {
    let s = s.trim();
    let bytes = hex::decode(s.strip_prefix("0x").unwrap_or(s)).map_err(|_| format!("{what} is not hex"))?;
    bytes.try_into().map_err(|v: Vec<u8>| format!("{what} must be 32 bytes (64 hex characters), got {}", v.len()))
}

/// A burn's one bundle, built and sealed but not proved, with everything the action needs.
struct BurnBuild {
    plan: BundlePlan,
    prepared: Prepared,
    /// The transaction, its bundle's proof still empty.
    tx: Transaction,
    asset: u32,
    amount: u64,
    relayer_fee: u64,
    fee: u64,
    token: [u8; 32],
    to: [u8; 32],
    time: u32,
    spent_indices: Vec<u64>,
    profile: FriProfile,
    proofs: u8,
}

/// Everything [`prove_burn`] does except the proof. Split out so the shape the ledger checks is
/// testable in milliseconds rather than minutes.
///
/// Mirrors `randprotocol_client::wallet::submit_burn_with`: the three refusals before anything is
/// built, then `Spend { asset, to: None, fee, burn_a: amount, burn_r: 0 }` — one bundle that spends
/// the token in slots 0–1 and burns exactly `amount` of it, paying the RAND fee from slots 2–3.
///
/// Deliberately *not* restated here, because the bridge owns them and only the chain can answer
/// them: that the chain has a bridge and a token registry at all, that `asset` is a bridged token,
/// that `(to_chain, token)` backs it, that the coin is holding enough and that `amount` is a whole
/// number of its release unit. Those are [`burn_is_possible`], which takes a
/// `rand_getBridgeState` reply the client fetched — run it before calling this, as `submit_burn`
/// does, or a typo costs a proof for a transaction the chain refuses outright.
fn build_burn_unproven(req: &BurnRequest, guests: &ChainGuests) -> Result<(Wallet, BurnBuild)> {
    let w = Wallet::from_hex(&req.spend_key)?;
    let amount = parse_units(&req.amount, "amount")?;
    let relayer_fee = parse_units(&req.relayer_fee, "relayer_fee")?;
    let fee = parse_units(&req.fee, "fee")?;
    let token = parse_bytes32(&req.token, "token")?;
    let to = parse_bytes32(&req.to, "to")?;
    // `submit_burn`'s three, in its order and its words.
    if req.asset == 0 {
        return bad(RAND_NOT_BRIDGED);
    }
    if amount == 0 {
        return bad("a burn of zero moves nothing");
    }
    if relayer_fee > amount {
        return bad(format!("the relayer fee {relayer_fee} is more than the {amount} being burned"));
    }
    // This crate's own, matching `plan_burn` and `prove_transfer`: under the floor the ledger
    // refuses the transaction outright (`TxError::FeeTooLow`), after a proof.
    if fee < gas::BRIDGE_BURN_FEE {
        return bad(format!("fee {} is below the bridge burn floor {}", fee, gas::BRIDGE_BURN_FEE));
    }
    if req.inputs.is_empty() {
        return bad(format!("a burn spends one or two notes of asset {}", req.asset));
    }
    if req.fee_inputs.is_empty() {
        return bad("a burn pays its fee in RAND: name one or two RAND notes in `fee_inputs`");
    }
    let root = word8_from_hex(&req.anchor_root).ok_or("anchor_root is not 64 hex characters")?;
    let time = u32::try_from(req.anchor_height).map_err(|_| "anchor height does not fit a bundle's time field")?;
    let profile = profile_from_str(&req.profile)?;
    // A burn pays nobody in the pool, so it carries no memo; its change and dummies still follow
    // the chain's envelope format.
    let format = envelope_format_for(req.chain_id, req.envelope_bytes, "")?;
    check_bundle_gas_limit(req.bundle_gas_limit)?;

    let (a_slots, a_spent, a_held) = group_slots(&w, &req.inputs, req.asset)?;
    let (r_slots, r_spent, r_held) = group_slots(&w, &req.fee_inputs, 0)?;
    if a_held < amount {
        return bad(format!("the notes of asset {} hold {a_held} units, but the burn is {amount}", req.asset));
    }
    if r_held < fee {
        return bad(format!("the RAND notes hold {}, but the fee is {}", amount_of(0, r_held), amount_of(0, fee)));
    }

    // A burn pays nobody inside the pool: `to: None`, and the amount moves to `burn_a`.
    let plan =
        BundlePlan { asset: req.asset, a_slots, r_slots, to: None, fee, burn_a: amount, burn_r: 0, memo: String::new() };
    let prepared = build_bundle(&w, &plan, format, root, time, guests, binding_domain_of(req.chain_id, req.genesis.as_deref())?)?;
    let action = Action::BridgeBurn {
        asset: req.asset,
        amount,
        relayer_fee,
        to_chain: req.to_chain,
        token,
        to,
    };
    let tx = Transaction::shielded(req.chain_id, prepared.bundle.clone(), action);
    let spent_indices = a_spent.into_iter().chain(r_spent).collect();
    Ok((
        w,
        BurnBuild {
            plan,
            prepared,
            tx,
            asset: req.asset,
            amount,
            relayer_fee,
            fee,
            token,
            to,
            time,
            spent_indices,
            profile,
            proofs: 1,
        },
    ))
}

/// Build, prove and encode a bridge withdrawal (`Action::BridgeBurn`).
///
/// **One bundle and one proof** since chain 14 (the hidden-asset bundle, spec §3.7): the token is
/// spent from slots 0–1 and destroyed there, the RAND fee is paid from slots 2–3 of the same proof.
/// Chain 13's two-bundle burn — and its doubled cost — is gone. Nothing is submitted.
pub fn prove_burn(req: &BurnRequest) -> Result<BurnResult> {
    let guests = chain_guests(req.hc_bundle.as_deref(), req.hc_auth.as_deref())?;
    let (w, mut b) = build_burn_unproven(req, &guests)?;
    let (tier, proof_bytes) = prove_transaction(&mut b.tx, &b.prepared, &w.sk, b.profile)?;
    burn_result(&burn_scalars(&b, req.to_chain), &b.tx, tier, proof_bytes)
}

/// [`transfer_scalars`] for a burn: the same slot arrays, plus the far side's destination.
fn burn_scalars(b: &BurnBuild, to_chain: u16) -> PendingScalars {
    let (nullifiers, commitments, tx_keys) = slot_hex(&b.prepared);
    // A burn's plan has `to: None`, so all three come back `None` — structurally, not by a literal
    // written here that a later edit could get wrong.
    let (payment_slot, payment_tx_key, payment_commitment) = payment_of(&b.plan, &b.prepared);
    PendingScalars {
        time: b.time,
        asset: b.asset,
        amount: b.amount.to_string(),
        change: b.prepared.change_a.to_string(),
        fee_change: b.prepared.change_r.to_string(),
        fee: b.fee.to_string(),
        nullifiers,
        commitments,
        tx_keys,
        payment_slot,
        payment_tx_key,
        payment_commitment,
        spent_indices: b.spent_indices.clone(),
        proofs: b.proofs,
        relayer_fee: Some(b.relayer_fee.to_string()),
        to_chain: Some(to_chain),
        token: Some(hex::encode(b.token)),
        to: Some(hex::encode(b.to)),
        invoke: None,
    }
}

/// A [`BurnResult`] from a burn's scalars and its proved transaction. Fails only on scalars that
/// lack a burn's four fields — a `Pending` that says `"burn"` but was not built as one.
fn burn_result(s: &PendingScalars, tx: &Transaction, tier: u8, proof_bytes: usize) -> Result<BurnResult> {
    let missing = |what: &str| format!("the pending burn has no {what}");
    let encoded = tx.encode();
    Ok(BurnResult {
        hash: tx.hash().to_hex(),
        tx_bytes: encoded.len(),
        tx_hex: hex::encode(encoded),
        time: s.time,
        asset: s.asset,
        amount: s.amount.clone(),
        relayer_fee: s.relayer_fee.clone().ok_or_else(|| missing("relayer_fee"))?,
        to_chain: s.to_chain.ok_or_else(|| missing("to_chain"))?,
        token: s.token.clone().ok_or_else(|| missing("token"))?,
        to: s.to.clone().ok_or_else(|| missing("to"))?,
        change: s.change.clone(),
        fee: s.fee.clone(),
        fee_change: s.fee_change.clone(),
        tier,
        proof_bytes,
        auth_proof_bytes: auth_proof_bytes_of(tx),
        nullifiers: s.nullifiers.clone(),
        commitments: s.commitments.clone(),
        tx_keys: s.tx_keys.clone(),
        payment_slot: s.payment_slot,
        payment_tx_key: s.payment_tx_key.clone(),
        payment_commitment: s.payment_commitment.clone(),
        spent_indices: s.spent_indices.clone(),
        proofs: s.proofs,
    })
}

// ------------------------------------------------------------------ RPL-2: invoking a program
//
// An `Invoke` (fullnode `docs/program-state.md`; spec 2026-09-30) is a call whose proof vouches
// for one declared state transition of a program — the cells it read with the values it read,
// the cells it writes, what the bundle burns into the program's vault, and the notes the vault
// pays out or the program mints. The wallet's order is the fullnode client's
// (`randprotocol_client::wallet::submit_bound_invoke`), and every step of it is here because
// each later step is bound to the earlier ones:
//
//   1. the bundle's notes are chosen and its `time` fixed (the anchor height, as for a transfer);
//   2. the payout notes are sealed AGAINST THAT TIME — the chain stamps a payout note with the
//      bundle's `time` (`program_state::payout_commitment`), so a note sealed before the time
//      was known would not be the note the chain appends;
//   3. the transaction is assembled with both proofs empty and its `call_binding` taken — it
//      covers the transition, the payout notes, their envelopes and the fee bundle;
//   4. the call proof is made over `public ‖ call_binding ‖ context` (`executor::prove_invoke`),
//      where `context` is the transition's words with the bundle's three burn fields, and put
//      into the action (the call binding blanks it, so it does not move);
//   5. the auth proof and the bundle proof are made over the whole (`prove_transaction`), here
//      or — the bundle's — on a paired prover (`prepare_invoke` + `finish_proof`).
//
// What the dapp sends (durian.market's `lib/rand/types.ts`, `InvokeRequest`) is the program,
// its private inputs, the cells and the amounts; the wallet adds itself as every payout's
// recipient, the program's code and public input it fetched from the node, the notes and the
// fee. Nothing here does I/O.

/// The pending kind of an invoke waiting for its bundle proof ([`Pending::kind`]).
pub const INVOKE_KIND: &str = "invoke";

/// A cell as this crate's JSON carries it — the node's own rendering (`rand_getProgramCell`):
/// key and value, 64 hex characters each (a `Word8`, little-endian word by word).
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct CellHex {
    pub key: String,
    pub value: String,
}

fn word8_param(s: &str, what: &str) -> Result<Word8> {
    let h = s.trim();
    word8_from_hex(h.strip_prefix("0x").unwrap_or(h)).ok_or_else(|| format!("{what} is not 64 hex characters"))
}

fn cell_from_hex(c: &CellHex, what: &str) -> Result<Cell> {
    Ok(Cell { key: word8_param(&c.key, &format!("{what} key"))?, value: word8_param(&c.value, &format!("{what} value"))? })
}

fn cell_to_hex(c: &Cell) -> CellHex {
    CellHex { key: word8_to_hex(&c.key), value: word8_to_hex(&c.value) }
}

fn zero_string() -> String {
    "0".into()
}

fn inflow_none() -> String {
    "none".into()
}

/// What the bundle burns into the program (`docs/program-state.md`, "what comes in"), as the
/// dapp declares it: `rand` is the bundle's `burn_r` (RAND into the vault), `asset`/`amount` its
/// `burn_asset`/`burn_a`, and `kind` says what that token is to the program — `"deposit"` (into
/// the vault) or `"burn"` (destroyed; the program's own token) — or `"none"` when `amount` is 0.
/// Amounts are decimal strings of base units, as everywhere in this crate.
#[derive(Clone, Debug, Deserialize)]
pub struct InflowRequest {
    #[serde(default = "zero_string")]
    pub rand: String,
    #[serde(default)]
    pub asset: u32,
    #[serde(default = "zero_string")]
    pub amount: String,
    #[serde(default = "inflow_none")]
    pub kind: String,
}

/// One note the transition asks the chain to create for this wallet: the asset and the amount.
/// The recipient is always this wallet (the dapp contract), the blinding and envelope are drawn
/// when the bundle's time is known.
#[derive(Clone, Debug, Deserialize)]
pub struct PayoutAsk {
    pub asset: u32,
    pub amount: String,
}

/// A program's code as `rand_getProgramCode` serves it.
#[derive(Clone, Debug, Deserialize)]
pub struct ProgramCode {
    pub base_pc: u32,
    pub words: Vec<u32>,
}

/// The program, its inputs and the transition — what [`dry_run_invoke`] takes, and what
/// `prove_invoke`/`prepare_invoke` take beside the notes and the fee.
#[derive(Clone, Debug, Deserialize)]
pub struct TransitionRequest {
    /// The program id, 64 hex.
    pub program: String,
    /// `rand_getProgramCode`'s `{base_pc, words}`; checked to hash to `program` with
    /// `public_hex`, so a node serving other code is refused before anything is proved.
    pub program_code: ProgramCode,
    /// `rand_getProgramPublic`'s hex string — the deploy-time public words, 8 hex digits a word,
    /// little-endian — `""` (the default) for a program without a public input.
    #[serde(default)]
    pub public_hex: String,
    /// The guest's private input words (durian's `inputs`; word 0 is the method).
    #[serde(default)]
    pub private_inputs: Vec<u32>,
    #[serde(default)]
    pub reads: Vec<CellHex>,
    #[serde(default)]
    pub writes: Vec<CellHex>,
    pub inflow: InflowRequest,
    #[serde(default)]
    pub pays: Vec<PayoutAsk>,
    #[serde(default)]
    pub mints: Vec<PayoutAsk>,
}

/// [`TransitionRequest`] parsed and held to the ledger's cheap shape rules, in the ledger's
/// order, before a note is chosen or a proof paid for.
struct InvokeCall {
    id: ProgramId,
    program: Program,
    public: Vec<u32>,
    private_inputs: Vec<u32>,
    reads: Vec<Cell>,
    writes: Vec<Cell>,
    inflow: Inflow,
    burn_r: u64,
    burn_asset: u32,
    burn_a: u64,
    pays: Vec<(u32, u64)>,
    mints: Vec<(u32, u64)>,
}

/// `rand_getProgramPublic`'s string into words: 4 little-endian bytes a word.
fn words_from_le_hex(s: &str) -> Result<Vec<u32>> {
    let s = s.trim();
    let bytes = hex::decode(s.strip_prefix("0x").unwrap_or(s)).map_err(|_| "public_hex is not hex")?;
    if !bytes.len().is_multiple_of(4) {
        return bad(format!("public_hex is {} bytes, not whole words", bytes.len()));
    }
    Ok(bytes.chunks_exact(4).map(|c| u32::from_le_bytes(c.try_into().expect("4 bytes"))).collect())
}

fn parse_call(t: &TransitionRequest) -> Result<InvokeCall> {
    let id = ProgramId::from_hex(t.program.trim()).map_err(|_| "program is not a 64-hex program id".to_string())?;
    if !t.program_code.base_pc.is_multiple_of(4) {
        return bad("program_code.base_pc is not word-aligned");
    }
    let public = words_from_le_hex(&t.public_hex)?;
    // The id commits to the code and the public input (`program_id_with_public`): a node serving
    // any other code or constants would have this wallet prove — and pay for — a call the chain
    // refuses, or one that does something else. Upstream's `load_call_program` check.
    let served = program_id_with_public(t.program_code.base_pc, &t.program_code.words, &public);
    if served != id {
        return bad(format!(
            "the node served code ({} words) and a public input ({} words) that do not hash to program {}; not proving against them",
            t.program_code.words.len(),
            public.len(),
            id.to_hex()
        ));
    }
    let program = Program { base_pc: t.program_code.base_pc, words: t.program_code.words.clone() };
    let cells = |list: &[CellHex], what: &str| -> Result<Vec<Cell>> {
        list.iter().map(|c| cell_from_hex(c, what)).collect()
    };
    let reads = cells(&t.reads, "reads")?;
    let writes = cells(&t.writes, "writes")?;
    // The ledger's shape rules (`program_state::validate`, steps 1 and 3), so a transition it
    // would refuse in a microsecond costs no proof.
    if reads.len() > MAX_READS || writes.len() > MAX_WRITES {
        return bad(format!("a transition reads at most {MAX_READS} cells and writes at most {MAX_WRITES}"));
    }
    let ascending = |cells: &[Cell]| cells.windows(2).all(|w| w[0].key < w[1].key);
    if !ascending(&reads) || !ascending(&writes) {
        return bad("cell keys must be strictly ascending");
    }
    let payouts = |list: &[PayoutAsk], what: &str| -> Result<Vec<(u32, u64)>> {
        list.iter()
            .map(|p| {
                let amount = parse_units(&p.amount, &format!("{what} amount"))?;
                if amount == 0 {
                    return bad("a payout of zero creates nothing; the chain refuses it");
                }
                if amount >= randprotocol_core::notes::MAX_NOTE_VALUE {
                    return bad(format!("a payout of {amount} is not a note value"));
                }
                Ok((p.asset, amount))
            })
            .collect()
    };
    let pays = payouts(&t.pays, "pays")?;
    let mints = payouts(&t.mints, "mints")?;
    if pays.len() + mints.len() > MAX_PAYOUTS {
        return bad(format!("a transition creates at most {MAX_PAYOUTS} notes (pays and mints together)"));
    }
    let burn_r = parse_units(&t.inflow.rand, "inflow.rand")?;
    let burn_a = parse_units(&t.inflow.amount, "inflow.amount")?;
    let inflow = match t.inflow.kind.as_str() {
        "none" => Inflow::None,
        "deposit" => Inflow::Deposit,
        "burn" => Inflow::Burn,
        other => return bad(format!("inflow.kind must be none, deposit or burn, not {other:?}")),
    };
    if (burn_a == 0) != matches!(inflow, Inflow::None) {
        return bad("the inflow is `none` exactly when the bundle burns no token (inflow.amount == 0)");
    }
    if burn_a != 0 && t.inflow.asset == 0 {
        return bad(RAND_NOT_BURN_A);
    }
    let burn_asset = if burn_a != 0 { t.inflow.asset } else { 0 };
    let context_words = CONTEXT_HEADER_WORDS + 16 * (reads.len() + writes.len()) + 3 * (pays.len() + mints.len());
    if !program_state::segment_fits(public.len(), context_words) {
        return bad(format!(
            "the transition's context is {context_words} words, which does not fit beside this program's {}-word public \
             input and the 8 binding words in one public table (the segment rule): fewer cells or payouts",
            public.len()
        ));
    }
    Ok(InvokeCall {
        id,
        program,
        public,
        private_inputs: t.private_inputs.clone(),
        reads,
        writes,
        inflow,
        burn_r,
        burn_asset,
        burn_a,
        pays,
        mints,
    })
}

impl InvokeCall {
    /// The context words of this transition with the payouts not yet sealed: `Transition::context`
    /// reads only each payout's asset and amount, never its recipient, blinding or envelope, so a
    /// probe with those blank is the very words the proof will commit to.
    fn probe_context(&self, me: &ShieldedAddress) -> Vec<u32> {
        let blank = |(asset, amount): &(u32, u64)| Payout {
            asset: *asset,
            amount: *amount,
            recipient: me.clone(),
            r: [0; 8],
            envelope: Envelope { kem_ct: vec![], to_receiver: vec![], to_sender: vec![], body: vec![] },
        };
        let probe = Transition {
            reads: self.reads.clone(),
            writes: self.writes.clone(),
            inflow: self.inflow,
            pays: self.pays.iter().map(blank).collect(),
            mints: self.mints.iter().map(blank).collect(),
        };
        probe.context(self.burn_r, self.burn_asset, self.burn_a)
    }
}

/// What [`dry_run_invoke`] answers: the tier the call will prove at, the exact gas it spends,
/// the limit it declares by default and the header's ceiling, the hash-table heights, and how
/// many context words the transition is. A client prices the fee from these
/// (`rand_estimateFee {"kind":"invoke", "tier", "gas", "bytes", "created_cells"}`) before the
/// proof exists — the fee is in the bundle, which is in the call binding the proof commits to,
/// so it has to be fixed first.
#[derive(Serialize, Deserialize, Debug)]
pub struct InvokeDryRun {
    pub tier: u8,
    pub gas: u64,
    /// The `GAS_LIMIT` to declare under a `gas` section: the exact gas rounded up to the next
    /// quarter-tier bucket (upstream's `gas_bucket`), capped at `gas_max`. Under no section a
    /// client proves at the header's ceiling (`gas_limit: null` to `prove_invoke`).
    pub gas_limit: u64,
    pub gas_max: u64,
    pub keccak_log_height: u8,
    pub sha256_log_height: u8,
    pub context_words: usize,
}

/// Spec 2026-09-28 §5, §9: the `GAS_LIMIT` a call declares by default — the dry run's exact gas
/// rounded up to the next multiple of `2^(tier−2)`, capped at the header's ceiling. Upstream's
/// `gas_bucket`, verbatim.
pub fn gas_bucket(exact: u64, tier: u8, ceiling: u64) -> u64 {
    let step = 1u64 << tier.saturating_sub(2).min(62);
    exact.div_ceil(step).saturating_mul(step).min(ceiling)
}

/// Run the program on the transition in the emulator, no proving: the tier, the gas and the
/// heights the proof will have (`executor::dry_run_call` over the REAL context words — the guest
/// branches on them — with eight zero words standing in for the binding, which the guest never
/// reads). A transition the program does not accept has no run, so no proof, and is refused here
/// with the emulator's reason. The recipient of every payout is this wallet, whose address is
/// not in the context, so no key is needed.
pub fn dry_run_invoke(t: &TransitionRequest) -> Result<InvokeDryRun> {
    let call = parse_call(t)?;
    let me = ShieldedAddress { pk: [0; 8], kem_ek: vec![] };
    let context = call.probe_context(&me);
    let segment = program_state::invoke_segment(&call.public, &[0; TX_BINDING_WORDS], &context);
    let run = executor::dry_run_call(&call.program, &call.private_inputs, &segment)
        .map_err(|e| format!("the program does not accept this transition: {e}"))?;
    let gas_max = gas::gas_max(run.tier, run.keccak_log_height, run.sha256_log_height);
    Ok(InvokeDryRun {
        tier: run.tier,
        gas: run.gas,
        gas_limit: gas_bucket(run.gas, run.tier, gas_max),
        gas_max,
        keccak_log_height: run.keccak_log_height,
        sha256_log_height: run.sha256_log_height,
        context_words: context.len(),
    })
}

/// A payout as the results render it: the note's public fields, the commitment the chain will
/// append (`program_state::payout_commitment`, at the bundle's time) and the envelope this
/// wallet sealed to itself. `recipient` is always this wallet's address.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct PayoutHex {
    pub asset: u32,
    pub amount: String,
    pub recipient: String,
    pub r: String,
    pub cm: String,
    pub envelope: EnvelopeHex,
}

/// The transition as sent, with its payout notes — what a client shows and keeps with the
/// submission. Round-trips through [`transition_from_hex`].
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransitionHex {
    pub reads: Vec<CellHex>,
    pub writes: Vec<CellHex>,
    /// `"none"`, `"deposit"` or `"burn"`.
    pub inflow: String,
    pub pays: Vec<PayoutHex>,
    pub mints: Vec<PayoutHex>,
}

fn envelope_hex(e: &Envelope) -> EnvelopeHex {
    EnvelopeHex {
        kem_ct: hex::encode(&e.kem_ct),
        to_receiver: hex::encode(&e.to_receiver),
        to_sender: hex::encode(&e.to_sender),
        body: hex::encode(&e.body),
    }
}

/// The note a payout is: what the chain computes from the payout's public fields and the
/// bundle's `time` (`payout_commitment`, the same function through this build's executor).
fn payout_note(p: &Payout, time: u32) -> Note {
    Note { pk: p.recipient.pk, from: PROGRAM_FROM, amount: p.amount, asset: p.asset, time, r: p.r }
}

fn transition_hex(t: &Transition, time: u32) -> TransitionHex {
    let payouts = |list: &[Payout]| {
        list.iter()
            .map(|p| PayoutHex {
                asset: p.asset,
                amount: p.amount.to_string(),
                recipient: p.recipient.to_string(),
                r: word8_to_hex(&p.r),
                cm: word8_to_hex(&payout_note(p, time).commitment()),
                envelope: envelope_hex(&p.envelope),
            })
            .collect()
    };
    TransitionHex {
        reads: t.reads.iter().map(cell_to_hex).collect(),
        writes: t.writes.iter().map(cell_to_hex).collect(),
        inflow: match t.inflow {
            Inflow::None => "none",
            Inflow::Deposit => "deposit",
            Inflow::Burn => "burn",
        }
        .into(),
        pays: payouts(&t.pays),
        mints: payouts(&t.mints),
    }
}

/// [`transition_hex`] read back: the transition as the chain's type, for a test to compare with
/// the one inside the transaction, and for anything that keeps the JSON rather than `tx_hex`.
pub fn transition_from_hex(t: &TransitionHex) -> Result<Transition> {
    let cells = |list: &[CellHex], what: &str| -> Result<Vec<Cell>> { list.iter().map(|c| cell_from_hex(c, what)).collect() };
    let payouts = |list: &[PayoutHex], what: &str| -> Result<Vec<Payout>> {
        list.iter()
            .map(|p| {
                Ok(Payout {
                    asset: p.asset,
                    amount: parse_units(&p.amount, &format!("{what} amount"))?,
                    recipient: parse_recipient(&p.recipient).map_err(|e| format!("{what} recipient: {e}"))?,
                    r: word8_param(&p.r, &format!("{what} r"))?,
                    envelope: p.envelope.decode()?,
                })
            })
            .collect()
    };
    Ok(Transition {
        reads: cells(&t.reads, "reads")?,
        writes: cells(&t.writes, "writes")?,
        inflow: match t.inflow.as_str() {
            "none" => Inflow::None,
            "deposit" => Inflow::Deposit,
            "burn" => Inflow::Burn,
            other => return bad(format!("inflow must be none, deposit or burn, not {other:?}")),
        },
        pays: payouts(&t.pays, "pays")?,
        mints: payouts(&t.mints, "mints")?,
    })
}

/// What [`prove_invoke`] takes: the transition and the program ([`TransitionRequest`], flattened),
/// the notes the bundle spends, the fee, and the chain's parameters exactly as [`BurnRequest`]
/// carries them.
#[derive(Deserialize)]
pub struct InvokeRequest {
    pub spend_key: String,
    pub chain_id: u64,
    /// The chain's genesis hash, 64 hex — required on every chain that binds it (BIND-1,
    /// [`binding_domain_of`]), ignored on the chain-id-bound chains 14–19.
    #[serde(default)]
    pub genesis: Option<String>,
    #[serde(flatten)]
    pub call: TransitionRequest,
    /// RAND units, decimal string: a call's fee for the tier plus `cell_fee` per cell created
    /// (`rand_estimateFee {"kind":"invoke"}`), fixed before the proof exists.
    pub fee: String,
    /// The tier to prove the call at — the dry run's, so the proof cannot come out at a tier the
    /// fee was not priced for. `null` lets the prover pick.
    #[serde(default)]
    pub tier: Option<u8>,
    /// The `GAS_LIMIT` the call proof declares ([`InvokeDryRun::gas_limit`] under a `gas`
    /// section); `null` declares the header's ceiling.
    #[serde(default)]
    pub gas_limit: Option<u64>,
    /// The head anchor: `rand_getAnchor` with no height. Its height is the bundle's `time`, which
    /// every payout note is stamped with.
    pub anchor_height: u64,
    pub anchor_root: String,
    /// [`plan_invoke`]'s `inputs`: notes of the burned token (slots 0–1) when the bundle burns
    /// one, else the RAND notes (slots 2–3) — [`ProveRequest`]'s rule, by the bundle's asset.
    pub inputs: Vec<ProveInput>,
    /// [`plan_invoke`]'s `fee_inputs`: the RAND notes when the bundle burns a token; empty
    /// otherwise.
    #[serde(default)]
    pub fee_inputs: Vec<ProveInput>,
    #[serde(default = "default_profile")]
    pub profile: String,
    #[serde(default)]
    pub envelope_bytes: Option<u32>,
    #[serde(default)]
    pub hc_bundle: Option<String>,
    #[serde(default)]
    pub hc_auth: Option<String>,
    #[serde(default)]
    pub bundle_gas_limit: Option<u64>,
    /// The chain's proof cap (`rand_getLimits.max_proof_bytes`); a call proof over it would be
    /// refused, so it is checked before the bundle is proved. Absent means the vendored
    /// `gas::MAX_PROOF_BYTES`.
    #[serde(default)]
    pub max_proof_bytes: Option<u32>,
}

/// What [`prove_invoke`] returns. The bundle's arrays are slot-ordered as [`BurnResult`]'s, and
/// an invoke pays nobody inside the pool through its bundle (its payouts are chain-computed
/// notes, in `transition`), so the three `payment_*` fields are present and `null`.
#[derive(Serialize)]
pub struct InvokeResult {
    pub tx_hex: String,
    pub hash: String,
    pub time: u32,
    pub program: String,
    /// The bundle's asset: `burn_asset` when it burns a token, else 0.
    pub asset: u32,
    pub burn_r: String,
    pub burn_asset: u32,
    pub burn_a: String,
    /// Change in units of `asset` (the RAND change when `asset` is 0, as a transfer's).
    pub change: String,
    pub fee: String,
    /// RAND change from the fee slots when `asset` is a token; `"0"` when `asset` is RAND.
    pub fee_change: String,
    /// The bundle proof's tier and size.
    pub tier: u8,
    pub proof_bytes: usize,
    pub auth_proof_bytes: usize,
    /// The call proof's tier, size and the program's eight output words.
    pub call_tier: u8,
    pub call_proof_bytes: usize,
    pub outputs: [u32; 8],
    pub tx_bytes: usize,
    pub nullifiers: [String; BUNDLE_SLOTS],
    pub commitments: [String; BUNDLE_SLOTS],
    pub tx_keys: [String; BUNDLE_SLOTS],
    pub payment_slot: Option<usize>,
    pub payment_tx_key: Option<String>,
    pub payment_commitment: Option<String>,
    pub spent_indices: Vec<u64>,
    pub proofs: u8,
    /// The transition as sent, its payout notes sealed.
    pub transition: TransitionHex,
    /// The payout notes as this wallet will own them (leaf index unknown until they are scanned,
    /// as [`rebuilt_deposit`]'s), pays then mints — for a client's pending record.
    pub payouts: Vec<OwnedNote>,
}

/// The leaf index of a payout note before the chain has placed it: 2^53 − 1, the largest integer a
/// JavaScript client carries exactly. A payout's `OwnedNote` rides inside `pending` through the
/// client and back into [`finish_proof`]; `u64::MAX` came back from a browser as the float
/// `1.8446744073709552e19`, which serde refuses as a `u64`, so a delegated invoke failed after all
/// three proofs were made (durian.market devnet, 2026-10-01). No tree reaches this index.
pub const UNKNOWN_LEAF: u64 = (1 << 53) - 1;

/// Everything an invoke's results say that its proofs do not decide — [`PendingScalars`]'s
/// invoke half, `null` on a transfer and a burn.
#[derive(Clone, Serialize, Deserialize)]
pub struct InvokeScalars {
    pub program: String,
    pub burn_r: String,
    pub burn_asset: u32,
    pub burn_a: String,
    pub call_tier: u8,
    pub call_proof_bytes: usize,
    pub outputs: [u32; 8],
    pub transition: TransitionHex,
    pub payouts: Vec<OwnedNote>,
}

/// An invoke's one bundle, built and sealed, its transition sealed against the bundle's time, and
/// the transaction assembled — the call proof made by [`bind_invoke`], the other two by
/// [`prove_transaction`].
struct InvokeBuild {
    plan: BundlePlan,
    prepared: Prepared,
    /// The transaction: `Action::Invoke` with its proof empty until [`bind_invoke`], its bundle's
    /// proofs empty until proved.
    tx: Transaction,
    call: InvokeCall,
    /// The transition inside `tx`, kept for the results.
    transition: Transition,
    fee: u64,
    time: u32,
    spent_indices: Vec<u64>,
    profile: FriProfile,
    tier: Option<u8>,
    gas_limit: Option<u64>,
    cap: usize,
    call_tier: u8,
    call_proof_bytes: usize,
    outputs: [u32; 8],
}

/// The payout notes, sealed against the bundle's `time` — upstream's `seal_transition`: one
/// fresh blinding and one fresh transaction key each, the envelope sealed to this wallet's own
/// address (the dapp contract: every payout is the wallet's).
fn seal_payouts(w: &Wallet, asks: &[(u32, u64)], time: u32, format: EnvelopeFormat) -> Result<Vec<Payout>> {
    asks.iter()
        .map(|(asset, amount)| {
            let note = Note::new(w.vk.pk(), PROGRAM_FROM, *amount, *asset, time);
            let envelope = seal_note_as(format, &w.vk, &w.address, &note, &TxKey::random(), "")
                .map_err(|e| format!("sealing the payout envelope: {e}"))?;
            Ok(Payout { asset: *asset, amount: *amount, recipient: w.address.clone(), r: note.r, envelope })
        })
        .collect()
}

/// Everything [`prove_invoke`] does before any proof: parse and check the call, select the
/// slots, build the bundle (which fixes `time`), seal the payouts against that time, assemble the
/// transaction with every proof empty. Mirrors `submit_bound_invoke`'s `Spend` —
/// `{ asset: burn_asset or 0, to: None, fee, burn_a, burn_r }` — and its refusals.
fn build_invoke_unproven(req: &InvokeRequest, guests: &ChainGuests) -> Result<(Wallet, InvokeBuild)> {
    let w = Wallet::from_hex(&req.spend_key)?;
    let call = parse_call(&req.call)?;
    let fee = parse_units(&req.fee, "fee")?;
    if fee < gas::BUNDLE_BASE {
        return bad(format!("fee {} is below the bundle floor {}", fee, gas::BUNDLE_BASE));
    }
    if let Some(t) = req.tier {
        if !randprotocol_zkvm::machine::TIERS.contains(&(t as usize)) {
            return bad(format!("tier {t} is not one of {:?}", randprotocol_zkvm::machine::TIERS));
        }
    }
    if req.inputs.is_empty() {
        return bad("a bundle spends one or two notes");
    }
    let root = word8_from_hex(&req.anchor_root).ok_or("anchor_root is not 64 hex characters")?;
    let time = u32::try_from(req.anchor_height).map_err(|_| "anchor height does not fit a bundle's time field")?;
    let profile = profile_from_str(&req.profile)?;
    // No memo: the bundle pays nobody; its change and dummies follow the chain's format, and so
    // do the payout envelopes.
    let format = envelope_format_for(req.chain_id, req.envelope_bytes, "")?;
    check_bundle_gas_limit(req.bundle_gas_limit)?;
    let asset = if call.burn_a != 0 { call.burn_asset } else { 0 };
    let need_r = bundle_need(0, fee, call.burn_r)?;
    let (a_slots, a_spent, r_slots, r_spent) = if asset == 0 {
        if !req.fee_inputs.is_empty() {
            return bad("an invoke that burns no token pays out of the RAND notes in `inputs`; `fee_inputs` names the RAND notes of one that burns a token");
        }
        let (r, spent, held) = group_slots(&w, &req.inputs, 0)?;
        if held < need_r {
            return bad(format!("inputs hold {}, but fee + RAND deposit is {}", amount_of(0, held), amount_of(0, need_r)));
        }
        (Vec::new(), Vec::new(), r, spent)
    } else {
        if req.fee_inputs.is_empty() {
            return bad(format!("an invoke that burns asset {asset} pays its fee in RAND: name one or two RAND notes in `fee_inputs`"));
        }
        let (a, a_spent, a_held) = group_slots(&w, &req.inputs, asset)?;
        let (r, r_spent, r_held) = group_slots(&w, &req.fee_inputs, 0)?;
        if a_held < call.burn_a {
            return bad(format!("the notes of asset {asset} hold {a_held} units, but the deposit is {}", call.burn_a));
        }
        if r_held < need_r {
            return bad(format!("the RAND notes hold {}, but fee + RAND deposit is {}", amount_of(0, r_held), amount_of(0, need_r)));
        }
        (a, a_spent, r, r_spent)
    };
    let plan = BundlePlan {
        asset,
        a_slots,
        r_slots,
        to: None,
        fee,
        burn_a: call.burn_a,
        burn_r: call.burn_r,
        memo: String::new(),
    };
    // The bundle first: it fixes `time`, which every payout note below is stamped with.
    let prepared = build_bundle(&w, &plan, format, root, time, guests, binding_domain_of(req.chain_id, req.genesis.as_deref())?)?;
    let transition = Transition {
        reads: call.reads.clone(),
        writes: call.writes.clone(),
        inflow: call.inflow,
        pays: seal_payouts(&w, &call.pays, time, format)?,
        mints: seal_payouts(&w, &call.mints, time, format)?,
    };
    // The chain refuses a payout commitment that repeats one of the bundle's four or another
    // payout's; with fresh blindings it cannot happen, so it is a bug worth stopping on here.
    let mut seen: Vec<Word8> = prepared.bundle.commitments.to_vec();
    for p in transition.payouts() {
        let cm = payout_note(p, time).commitment();
        if seen.contains(&cm) {
            return bad("a payout repeats a commitment (wallet bug)");
        }
        seen.push(cm);
    }
    let action = Action::Invoke { program: call.id, proof: Vec::new(), input_envelope: None, transition: transition.clone() };
    let tx = Transaction::shielded(req.chain_id, prepared.bundle.clone(), action);
    let spent_indices = a_spent.into_iter().chain(r_spent).collect();
    Ok((
        w,
        InvokeBuild {
            plan,
            prepared,
            tx,
            call,
            transition,
            fee,
            time,
            spent_indices,
            profile,
            tier: req.tier,
            gas_limit: req.gas_limit,
            cap: req.max_proof_bytes.map_or(gas::MAX_PROOF_BYTES, |c| c as usize),
            call_tier: 0,
            call_proof_bytes: 0,
            outputs: [0; 8],
        },
    ))
}

/// Prove the call over the transaction's own `call_binding` and the transition's context, and
/// put the proof into the action — upstream's `bind_call` for an `Invoke`. The call binding
/// blanks the call proof and the bundle proof, so filling the call proof in cannot move it, and
/// the bundle's binding, taken next, then covers the finished call.
///
/// This is the call's own proving cost — durian.market's program proves at tier 12 — and it runs
/// wherever this crate does: natively in seconds, in wasm32 in minutes. A proof over the chain's
/// cap is refused here, before a bundle proof is paid for.
fn bind_invoke(b: &mut InvokeBuild) -> Result<()> {
    let binding = b.tx.call_binding(&b.prepared.domain);
    let bundle = b.tx.bundle.as_ref().ok_or("a shielded transaction has a bundle")?;
    let context = b.transition.context(bundle.burn_r, bundle.burn_asset, bundle.burn_a);
    let salt = executor::fresh_call_salt();
    let (proof, outputs, tier) = executor::prove_invoke(
        b.profile,
        &b.call.program,
        &b.call.private_inputs,
        &b.call.public,
        &binding,
        &context,
        salt,
        b.tier,
        b.gas_limit,
    )
    .map_err(|e| format!("proving the call failed: {e}"))?;
    if proof.len() > b.cap {
        return bad(format!(
            "the call proof is {} bytes, over this chain's {}-byte cap (max_proof_bytes); it would be refused, so nothing was built",
            proof.len(),
            b.cap
        ));
    }
    b.call_tier = tier;
    b.call_proof_bytes = proof.len();
    b.outputs = outputs;
    match &mut b.tx.action {
        Action::Invoke { proof: p, .. } => *p = proof,
        _ => return bad("a call binding for an action that is not an invoke (wallet bug)"),
    }
    debug_assert_eq!(b.tx.call_binding(&b.prepared.domain), binding, "filling the call proof in never moves the call binding");
    Ok(())
}

/// Build, prove and encode an RPL-2 `Invoke`: the call proof, then the auth proof and the bundle
/// proof, all here. The slow call, three times over (see `prove_transaction`). Nothing is
/// submitted.
pub fn prove_invoke(req: &InvokeRequest) -> Result<InvokeResult> {
    let guests = chain_guests(req.hc_bundle.as_deref(), req.hc_auth.as_deref())?;
    let (w, mut b) = build_invoke_unproven(req, &guests)?;
    bind_invoke(&mut b)?;
    let (tier, proof_bytes) = prove_transaction(&mut b.tx, &b.prepared, &w.sk, b.profile)?;
    invoke_result(&invoke_scalars(&w, &b), &b.tx, tier, proof_bytes)
}

/// [`transfer_scalars`] for an invoke: the same slot arrays, `null` payment fields (a burn's
/// reasoning: the bundle pays nobody), and the invoke's own half.
fn invoke_scalars(w: &Wallet, b: &InvokeBuild) -> PendingScalars {
    let (nullifiers, commitments, tx_keys) = slot_hex(&b.prepared);
    let (payment_slot, payment_tx_key, payment_commitment) = payment_of(&b.plan, &b.prepared);
    let (change, fee_change) =
        if b.plan.asset == 0 { (b.prepared.change_r, 0) } else { (b.prepared.change_a, b.prepared.change_r) };
    let payouts = b
        .transition
        .payouts()
        .map(|p| {
            let note = payout_note(p, b.time);
            owned_note(w, UNKNOWN_LEAF, 0, note.commitment(), note)
        })
        .collect();
    PendingScalars {
        time: b.time,
        asset: b.plan.asset,
        amount: "0".into(),
        change: change.to_string(),
        fee_change: fee_change.to_string(),
        fee: b.fee.to_string(),
        nullifiers,
        commitments,
        tx_keys,
        payment_slot,
        payment_tx_key,
        payment_commitment,
        spent_indices: b.spent_indices.clone(),
        proofs: 1,
        relayer_fee: None,
        to_chain: None,
        token: None,
        to: None,
        invoke: Some(InvokeScalars {
            program: b.call.id.to_hex(),
            burn_r: b.call.burn_r.to_string(),
            burn_asset: b.call.burn_asset,
            burn_a: b.call.burn_a.to_string(),
            call_tier: b.call_tier,
            call_proof_bytes: b.call_proof_bytes,
            outputs: b.outputs,
            transition: transition_hex(&b.transition, b.time),
            payouts,
        }),
    }
}

/// An [`InvokeResult`] from an invoke's scalars and its proved transaction. Fails only on scalars
/// without the invoke half — a `Pending` that says `"invoke"` but was not built as one.
fn invoke_result(s: &PendingScalars, tx: &Transaction, tier: u8, proof_bytes: usize) -> Result<InvokeResult> {
    let i = s.invoke.as_ref().ok_or("the pending invoke has no transition")?;
    let encoded = tx.encode();
    Ok(InvokeResult {
        hash: tx.hash().to_hex(),
        tx_bytes: encoded.len(),
        tx_hex: hex::encode(encoded),
        time: s.time,
        program: i.program.clone(),
        asset: s.asset,
        burn_r: i.burn_r.clone(),
        burn_asset: i.burn_asset,
        burn_a: i.burn_a.clone(),
        change: s.change.clone(),
        fee: s.fee.clone(),
        fee_change: s.fee_change.clone(),
        tier,
        proof_bytes,
        auth_proof_bytes: auth_proof_bytes_of(tx),
        call_tier: i.call_tier,
        call_proof_bytes: i.call_proof_bytes,
        outputs: i.outputs,
        nullifiers: s.nullifiers.clone(),
        commitments: s.commitments.clone(),
        tx_keys: s.tx_keys.clone(),
        payment_slot: s.payment_slot,
        payment_tx_key: s.payment_tx_key.clone(),
        payment_commitment: s.payment_commitment.clone(),
        spent_indices: s.spent_indices.clone(),
        proofs: s.proofs,
        transition: i.transition.clone(),
        payouts: i.payouts.clone(),
    })
}

// ------------------------------------------------------------------ delegated proving (light client)

/// The refusal for a spend-key witness bound for a prover that is not the owner's own — upstream's
/// `randprotocol_client::prover::NOT_OWN`, in this wallet's words. Only a chain **without** split
/// authorisation has such a witness; on a v3 chain no spend-key job exists to send.
pub const NOT_OWN: &str = "this chain's bundle witness carries the spend key; only a prover paired as your own \
     (a link made with `rand-prover pair --own`) may receive it";

/// What a prover that is not the owner's own learns from a viewing-key job — upstream's
/// `VIEWING_KEY_WARNING`, as the sentence every shell shows before such a pairing is saved.
/// Reported by `version` as `prover_history_warning`, so the four shells say the same thing.
pub const PROVER_HISTORY_WARNING: &str = "This prover will be able to read this wallet's whole history — every payment \
     received and sent, before and after today. It cannot spend. To keep your history private, run your own.";

/// The prover a light client hands its proof to: what it read off a pairing (`rand-prover`'s
/// ML-KEM-768 encapsulation key and the bearer token it issued) plus the chain's bundle guest.
#[derive(Deserialize)]
pub struct ProverTarget {
    /// The prover's ML-KEM-768 encapsulation key, hex (1 184 bytes).
    pub kem_ek: String,
    /// The pairing's bearer token, 64 hex characters. Sealed inside the job, never sent in clear.
    pub token: String,
    /// `"viewing_key"` or `"spend_key"`. **Optional, and never a choice**: the kind follows the
    /// chain's bundle guest — v3 (split authorisation) takes the viewing key `nk`, v1/v2 the spend
    /// key — and a request naming the other one is refused rather than obeyed. Absent (the
    /// default) means "whatever this chain's guest takes".
    #[serde(default)]
    pub witness_kind: Option<String>,
    /// The chain's bundle guest, `rand_status.hc_bundle` (64 hex). Absent means the request's own
    /// `hc_bundle`; two that disagree are refused.
    #[serde(default)]
    pub hc_bundle: Option<String>,
    /// The pairing link carried `own=1`: the user says this prover is a machine of theirs. Only
    /// such a prover may be sent a **spend-key** witness ([`NOT_OWN`]); a viewing-key witness
    /// (every job on a split-authorisation chain) may go to any paired prover. Absent is `false`.
    #[serde(default)]
    pub own: bool,
    /// The prover's `prover_info.fee`, passed through as it answered: `null` (the default) or
    /// `{amount, address}`. **This build pays no prover fee**: a prover quoting one is refused
    /// here, before anything is built ([`refuse_prover_fee`]) — it would refuse the unpaid job
    /// itself (`-32006`), after the wallet had made its auth proof for nothing.
    #[serde(default)]
    pub fee: Value,
}

/// What `prepare_transfer` takes: a [`ProveRequest`], flattened, plus the prover and the chain's
/// proof-size cap (`rand_getLimits.max_proof_bytes`; absent means the vendored
/// `gas::MAX_PROOF_BYTES`).
#[derive(Deserialize)]
pub struct PrepareTransferRequest {
    #[serde(flatten)]
    pub req: ProveRequest,
    pub prover: ProverTarget,
    #[serde(default)]
    pub max_proof_bytes: Option<u32>,
}

/// [`PrepareTransferRequest`] for a bridge burn.
#[derive(Deserialize)]
pub struct PrepareBurnRequest {
    #[serde(flatten)]
    pub req: BurnRequest,
    pub prover: ProverTarget,
    #[serde(default)]
    pub max_proof_bytes: Option<u32>,
}

/// [`PrepareTransferRequest`] for an RPL-2 invoke. `max_proof_bytes` is [`InvokeRequest`]'s own
/// (the call proof is held to it here, the bundle proof in `finish_proof`).
#[derive(Deserialize)]
pub struct PrepareInvokeRequest {
    #[serde(flatten)]
    pub req: InvokeRequest,
    pub prover: ProverTarget,
}

/// A transaction waiting for its proof. **No spend key, no witness**: everything here is either
/// public once the transaction is submitted, or a one-time reply key that opens only this job's
/// reply. It is everything [`finish_proof`] needs to produce the result `prove_transfer` or
/// `prove_burn` would have, so a client may store it while the prover works.
///
/// On a split-authorisation chain the transaction already carries its **auth proof** — made on
/// this device by `prepare_*`, from the spend key, before the job was sealed — so `tx_hex` is
/// about 2.8 MB of hex at the production profile (a 1.36 MB proof) where it was some 15 kB.
#[derive(Clone, Serialize, Deserialize)]
pub struct Pending {
    /// `"transfer"`, `"burn"` or `"invoke"` ([`INVOKE_KIND`]).
    pub kind: String,
    /// `bincode(Transaction)` as hex, its bundle's proof empty (and, on a split-authorisation
    /// chain, its auth proof already in place).
    pub tx_hex: String,
    /// The digest this wallet computed from its own plaintext, which the proof must publish.
    pub expected: String,
    /// The job's one-time reply key, hex.
    pub reply_key: String,
    pub max_proof_bytes: u32,
    /// `"production"` or `"test"`: the FRI profile the proof is verified under.
    pub profile: String,
    /// The bundle guest the proof is verified against, 64 hex.
    pub hc_bundle: String,
    /// What the prover was sent: `"viewing_key"` (a split-authorisation chain: `nk` and a salt —
    /// it can read this wallet's history and cannot spend) or `"spend_key"` (an older chain, and
    /// then only to a prover paired as the owner's own). For a screen to say; nothing checks it.
    #[serde(default)]
    pub witness_kind: String,
    /// The genesis hash this transaction's bindings bind (BIND-1), 64 hex; absent on a chain-id
    /// bound chain (14–19). `finish_proof` verifies the prover's proof over the same binding.
    #[serde(default)]
    pub genesis: Option<String>,
    pub scalars: PendingScalars,
}

/// Every field of a [`ProveResult`] or [`BurnResult`] the proof does not decide, as the result
/// spells it. The last four are a burn's and `null` on a transfer.
#[derive(Clone, Serialize, Deserialize)]
pub struct PendingScalars {
    pub time: u32,
    pub asset: u32,
    pub amount: String,
    pub change: String,
    pub fee_change: String,
    pub fee: String,
    pub nullifiers: [String; BUNDLE_SLOTS],
    pub commitments: [String; BUNDLE_SLOTS],
    pub tx_keys: [String; BUNDLE_SLOTS],
    pub payment_slot: Option<usize>,
    pub payment_tx_key: Option<String>,
    pub payment_commitment: Option<String>,
    pub spent_indices: Vec<u64>,
    pub proofs: u8,
    pub relayer_fee: Option<String>,
    pub to_chain: Option<u16>,
    pub token: Option<String>,
    pub to: Option<String>,
    /// An invoke's half ([`InvokeScalars`]), `null` on a transfer and a burn. `#[serde(default)]`
    /// so a `pending` a client stored before invokes existed still loads.
    #[serde(default)]
    pub invoke: Option<InvokeScalars>,
}

/// What `prepare_*` returns: the sealed job for `prover_submit`, and the pending transaction the
/// client keeps until the reply arrives.
#[derive(Serialize)]
pub struct PrepareResult {
    /// The sealed job, hex — the parameter of the prover's `prover_submit`.
    pub sealed_hex: String,
    pub pending: Pending,
    /// The digest the proof must publish (also `pending.expected`).
    pub expected: String,
}

/// What `finish_proof` takes: the pending transaction and the prover's sealed reply (hex).
#[derive(Deserialize)]
pub struct FinishRequest {
    pub pending: Pending,
    pub reply_hex: String,
}

/// The tier every bundle proof is made and verified at: the vendored executor's private
/// `BUNDLE_TIER` (`randprotocol-zkvm/src/executor.rs`), which `decode_and_check` pins for every
/// bundle proof. `finish_proof` refuses a reply claiming any other, so the `tier` it reports is
/// the verified one, never the prover's word.
const BUNDLE_PROOF_TIER: u8 = 14;

fn profile_name(p: FriProfile) -> &'static str {
    match p {
        FriProfile::Test => "test",
        FriProfile::Production => "production",
    }
}

fn hex32(s: &str, what: &str) -> Result<[u8; 32]> {
    let bytes = hex::decode(s.trim()).map_err(|_| format!("{what} is not hex"))?;
    bytes.try_into().map_err(|v: Vec<u8>| format!("{what} must be 32 bytes (64 hex characters), got {}", v.len()))
}

/// A [`ProverTarget`] checked: the key's length, the token, the witness kind, the fee and the
/// chain's guests, all before anything is built.
struct Target {
    kem_ek: Vec<u8>,
    token: [u8; 32],
    guests: ChainGuests,
    /// What this chain's guest takes, and so what the job carries: never chosen by the caller.
    kind: WitnessKind,
}

/// A chain's two guests as this build resolved them: the bundle guest to prove with and whether
/// it is v3 — split authorisation, where the bundle's witness carries `nk` and a salt and the
/// transaction carries an auth proof beside the bundle's.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ChainGuests {
    hc: Word8,
    v3: bool,
}

/// The guests a chain pins — its `rand_status.hc_bundle` and `hc_auth` — refused unless this build
/// can prove for them: upstream's `chain_bundle_guest`, without the I/O (the client read
/// `rand_status` and passes both fields in). A proof of another guest would publish the right
/// digest and still be refused by every validator, a minute and a half later.
///
/// * **Both absent** is the chain this build's defaults describe ([`DEFAULT_CHAIN_ID`]): bundle
///   guest v3 and this build's auth guest.
/// * **v3** needs `hc_auth`, equal to this build's auth guest. `null`, or another digest, is a
///   chain this wallet cannot authorise a spend on (or a node lying about one): refused.
/// * **v1/v2 beside an `hc_auth`** is no genesis any build cuts — every `hc_auth` chain runs
///   bundle guest v3 — so the node is misconfigured or lying: refused.
fn chain_guests(hc_bundle: Option<&str>, hc_auth: Option<&str>) -> Result<ChainGuests> {
    let v3 = ZkExecutor::hc_hidden_bundle_v3();
    let (Some(named), auth) = (hc_bundle, hc_auth) else {
        // No `hc_bundle`: the default chain's guest, v3 — and an `hc_auth` named beside it is held
        // to this build's like any other.
        return match hc_auth {
            None => Ok(ChainGuests { hc: v3, v3: true }),
            Some(_) => chain_guests(Some(&word8_to_hex(&v3)), hc_auth),
        };
    };
    let hc = word8_from_hex(named.trim()).ok_or("hc_bundle is not 64 hex characters")?;
    if ZkExecutor::bundle_program_for(&hc).is_none() {
        return bad(format!("this build does not carry the chain's bundle guest {}: update the wallet", word8_to_hex(&hc)));
    }
    if hc != v3 {
        if auth.is_some() {
            return bad(format!(
                "this chain names an auth guest but a v1/v2 bundle guest ({}); the node is misconfigured or lying — \
                 refusing to prove",
                word8_to_hex(&hc)
            ));
        }
        return Ok(ChainGuests { hc, v3: false });
    }
    let ours = ZkExecutor::hc_auth();
    match auth {
        None => bad(format!(
            "this chain's bundle guest is v3 (split authorisation) but the node names no auth guest (rand_status has \
             no hc_auth); this wallet carries {} — refusing to prove a bundle it cannot authorise",
            word8_to_hex(&ours)
        )),
        Some(a) => {
            let theirs = word8_from_hex(a.trim()).ok_or("hc_auth is not 64 hex characters")?;
            if theirs != ours {
                return bad(format!(
                    "this chain's auth guest is {}; this wallet carries {} — refusing to prove a v3 bundle it cannot \
                     authorise; update the wallet",
                    word8_to_hex(&theirs),
                    word8_to_hex(&ours)
                ));
            }
            Ok(ChainGuests { hc, v3: true })
        }
    }
}

/// `prover_info.fee` as the prover answered it, refused unless it charges nothing. Upstream's
/// `parse_fee` reading: `null` is no fee; otherwise `{amount, address}` with the amount a decimal
/// string of base units and the address a `rand1…` one; a zero amount is no fee. A quote that does
/// not parse is an error, **never read as "free"** — the prover would refuse every job that did
/// not pay it.
///
/// The fullnode wallet pays such a fee from a bundle slot, under a cap (`--max-prover-fee`). This
/// build does not: paying it changes which notes a transfer selects (a RAND transfer needs a
/// second group of RAND notes for it) and so the plan every shell shows before it proves.
fn refuse_prover_fee(fee: &Value) -> Result<()> {
    if fee.is_null() {
        return Ok(());
    }
    let unreadable = |why: &str| format!("the prover quotes a fee this wallet cannot read ({why}); not sending it a job");
    let amount = fee.get("amount").and_then(Value::as_str).ok_or_else(|| unreadable("no amount string"))?;
    if !is_decimal_digits(amount) {
        return Err(unreadable("the amount is not a decimal string of base units"));
    }
    let amount: u64 = amount.parse().map_err(|_| unreadable("the amount does not fit 64 bits"))?;
    let address = fee.get("address").and_then(Value::as_str).ok_or_else(|| unreadable("no address"))?;
    parse_recipient(address).map_err(|e| unreadable(&format!("the address: {e}")))?;
    if amount == 0 {
        return Ok(());
    }
    bad(format!(
        "this prover charges {} RAND per proof, and this version of the wallet does not pay a prover's fee: pair a \
         prover that charges nothing, or prove on this device",
        format_amount(amount)
    ))
}

/// `request_hc`/`request_auth` are the flattened request's own `hc_bundle` and `hc_auth`: the
/// prover's `hc_bundle` wins when only it is given, the request's when only it is, and two that
/// disagree are refused rather than guessed between.
///
/// The witness kind is decided here and nowhere else, from the chain's guest: **viewing key on
/// v3, spend key otherwise**. A spend-key witness goes only to a prover paired as the owner's own;
/// a request that names a kind is held to the chain's.
fn check_target(t: &ProverTarget, request_hc: Option<&String>, request_auth: Option<&str>) -> Result<Target> {
    let kem_ek = hex::decode(t.kem_ek.trim()).map_err(|_| "the prover's kem_ek is not hex".to_string())?;
    if kem_ek.len() != KEM_EK_BYTES {
        return bad(format!("the prover's kem_ek is {} bytes, expected {KEM_EK_BYTES}", kem_ek.len()));
    }
    let token = hex32(&t.token, "the prover's token")?;
    let named = match (&t.hc_bundle, request_hc) {
        (Some(a), Some(b)) if a.trim().to_ascii_lowercase() != b.trim().to_ascii_lowercase() => {
            return bad("prover.hc_bundle and hc_bundle name different bundle guests")
        }
        (Some(a), _) => Some(a.as_str()),
        (None, b) => b.map(String::as_str),
    };
    let guests = chain_guests(named, request_auth)?;
    let kind = if guests.v3 { WitnessKind::ViewingKey } else { WitnessKind::SpendKey };
    if let Some(asked) = t.witness_kind.as_deref() {
        match WitnessKind::parse(asked) {
            Some(k) if k == kind => {}
            Some(WitnessKind::SpendKey) => {
                return bad(
                    "witness_kind \"spend_key\" on a split-authorisation chain: its bundle guest (v3) takes the viewing \
                     key, and this wallet never sends the spend key there",
                )
            }
            Some(WitnessKind::ViewingKey) => {
                return bad(
                    "witness_kind \"viewing_key\" on a chain without split authorisation: its bundle guest takes the \
                     spend key, so a viewing-key witness cannot prove a spend there",
                )
            }
            None => return bad(format!("unknown witness_kind {asked:?}; use \"viewing_key\" or \"spend_key\"")),
        }
    }
    if kind == WitnessKind::SpendKey && !t.own {
        return bad(NOT_OWN);
    }
    refuse_prover_fee(&t.fee)?;
    Ok(Target { kem_ek, token, guests, kind })
}

/// Seal the job for `tx` to the prover and write the pending transaction. `words` is the witness;
/// it moves into the job, which zeroizes it when dropped here.
#[allow(clippy::too_many_arguments)]
fn seal_pending(
    kind: &str,
    target: &Target,
    domain: &BindingDomain,
    tx: &Transaction,
    words: Vec<u32>,
    expected: &Word8,
    profile: FriProfile,
    max_proof_bytes: Option<u32>,
    scalars: PendingScalars,
) -> Result<PrepareResult> {
    // The witness is the width its guest reads — 1 212 words of `nk ‖ … ‖ salt` for v3, 1 204 of
    // `sk ‖ …` otherwise — so a job labelled "viewing_key" can never be carrying the other one.
    let want = ZkExecutor::bundle_input_words(&target.guests.hc);
    if words.len() != want {
        return bad(format!("a witness of {} words for a guest that reads {want} (wallet bug)", words.len()));
    }
    let reply_key = fresh_reply_key();
    let sealed = {
        let job = ProveJob {
            version: WIRE_VERSION,
            token: target.token,
            witness_kind: target.kind,
            hc_bundle: target.guests.hc,
            profile: profile_name(profile).to_string(),
            binding: tx.binding(domain),
            inputs: words,
            reply_key,
        };
        seal_job(&target.kem_ek, &job).map_err(|e| format!("sealing the job to the prover (kem_ek): {e}"))?
        // `job` — the witness, the token, the reply key — is zeroized here.
    };
    let expected = word8_to_hex(expected);
    Ok(PrepareResult {
        sealed_hex: hex::encode(sealed),
        pending: Pending {
            kind: kind.to_string(),
            tx_hex: hex::encode(tx.encode()),
            expected: expected.clone(),
            reply_key: hex::encode(reply_key),
            max_proof_bytes: max_proof_bytes.unwrap_or(gas::MAX_PROOF_BYTES as u32),
            profile: profile_name(profile).to_string(),
            hc_bundle: word8_to_hex(&target.guests.hc),
            witness_kind: target.kind.as_str().to_string(),
            genesis: domain.genesis().map(|g| hex::encode(g.0)),
            scalars,
        },
        expected,
    })
}

/// Build a transfer exactly as [`prove_transfer`] does and seal its witness to a prover instead of
/// proving it here. The returned `pending` carries no spend key and no witness; hand
/// `sealed_hex` to the prover's `prover_submit` and its reply to [`finish_proof`].
///
/// On a split-authorisation chain this **makes the auth proof here first** (tier 10 — seconds
/// natively), from the spend key, which therefore never leaves the device: the job that goes out
/// carries the viewing key `nk` and the bundle's salt, which can prove the bundle and read this
/// wallet's history, and can authorise nothing.
pub fn prepare_transfer(r: &PrepareTransferRequest) -> Result<PrepareResult> {
    let target = check_target(&r.prover, r.req.hc_bundle.as_ref(), r.req.hc_auth.as_deref())?;
    let (w, mut b) = build_transfer_unproven(&r.req, &target.guests)?;
    prepare_transfer_with(&w, &mut b, &target, r.max_proof_bytes)
}

fn prepare_transfer_with(
    w: &Wallet,
    b: &mut TransferBuild,
    target: &Target,
    max_proof_bytes: Option<u32>,
) -> Result<PrepareResult> {
    authorise(&mut b.tx, &b.prepared, &w.sk, b.profile)?;
    let words = std::mem::take(&mut b.prepared.words);
    let scalars = transfer_scalars(b);
    seal_pending("transfer", target, &b.prepared.domain, &b.tx, words, &b.prepared.expected, b.profile, max_proof_bytes, scalars)
}

/// [`prepare_transfer`] for a bridge burn: [`prove_burn`]'s build, sealed to a prover.
pub fn prepare_burn(r: &PrepareBurnRequest) -> Result<PrepareResult> {
    let target = check_target(&r.prover, r.req.hc_bundle.as_ref(), r.req.hc_auth.as_deref())?;
    let (w, mut b) = build_burn_unproven(&r.req, &target.guests)?;
    authorise(&mut b.tx, &b.prepared, &w.sk, b.profile)?;
    let words = std::mem::take(&mut b.prepared.words);
    let scalars = burn_scalars(&b, r.req.to_chain);
    seal_pending("burn", &target, &b.prepared.domain, &b.tx, words, &b.prepared.expected, b.profile, r.max_proof_bytes, scalars)
}

/// [`prepare_transfer`] for an RPL-2 invoke: [`prove_invoke`]'s build, its **call proof made
/// here** (over the transaction's call binding — it has to exist before the bundle's binding is
/// final, and its witness is the program's private inputs, which a bundle prover has no job for),
/// its auth proof made here, and its bundle witness sealed to the prover. `pending.tx_hex` carries
/// the call proof and the auth proof; `finish_proof` adds the bundle's.
pub fn prepare_invoke(r: &PrepareInvokeRequest) -> Result<PrepareResult> {
    let target = check_target(&r.prover, r.req.hc_bundle.as_ref(), r.req.hc_auth.as_deref())?;
    let (w, mut b) = build_invoke_unproven(&r.req, &target.guests)?;
    bind_invoke(&mut b)?;
    authorise(&mut b.tx, &b.prepared, &w.sk, b.profile)?;
    let words = std::mem::take(&mut b.prepared.words);
    let scalars = invoke_scalars(&w, &b);
    seal_pending(INVOKE_KIND, &target, &b.prepared.domain, &b.tx, words, &b.prepared.expected, b.profile, r.req.max_proof_bytes, scalars)
}

/// The pending transaction's auth fields against its guest, before any reply is opened: a v3
/// transaction carries an auth proof that publishes its own `auth_commit` (a decode — the proof
/// was made and checked on this device by `prepare_*`), and any other carries neither. A pending
/// that lost its auth proof would be refused `AuthMissing` by every validator after the prover had
/// done its work.
fn check_pending_auth(exec: &ZkExecutor, hc: &Word8, bundle: &Bundle) -> Result<()> {
    if *hc != ZkExecutor::hc_hidden_bundle_v3() {
        if !bundle.auth_proof.is_empty() || bundle.auth_commit != [0; 8] {
            return bad("the pending transaction carries an auth proof, but its bundle guest takes none");
        }
        return Ok(());
    }
    if bundle.auth_proof.is_empty() {
        return bad("the pending transaction carries no auth proof, which its bundle guest (v3) needs");
    }
    let c = exec
        .auth_proof_digest(&bundle.auth_proof)
        .map_err(|e| format!("the pending transaction's auth proof does not decode: {e}"))?;
    if c != bundle.auth_commit {
        return bad("the pending transaction's auth proof publishes a commitment its bundle does not carry");
    }
    Ok(())
}

/// Open the prover's reply, check it, put the proof into the pending transaction and assemble the
/// result `prove_transfer` or `prove_burn` would have returned (by `pending.kind`).
///
/// The checks run in the order the fullnode wallet's remote arm runs them
/// (`randprotocol_client::prover`): the reply opens under this job's key; the proof is within the
/// chain's `max_proof_bytes`; the digest **read off the proof** is the one this wallet built; the
/// digest the reply claims is that one; and the proof verifies against the chain's bundle guest
/// and this transaction's binding. Only then is it used.
pub fn finish_proof(r: &FinishRequest) -> Result<Value> {
    let p = &r.pending;
    if p.kind != "transfer" && p.kind != "burn" && p.kind != INVOKE_KIND {
        return bad(format!("unknown pending kind {:?}; expected \"transfer\", \"burn\" or \"invoke\"", p.kind));
    }
    let reply_key = hex32(&p.reply_key, "pending.reply_key")?;
    let expected = word8_from_hex(&p.expected).ok_or("pending.expected is not 64 hex characters")?;
    let hc = word8_from_hex(&p.hc_bundle).ok_or("pending.hc_bundle is not 64 hex characters")?;
    let profile = profile_from_str(&p.profile)?;
    let mut tx = Transaction::decode(&hex::decode(&p.tx_hex).map_err(|_| "pending.tx_hex is not hex")?)
        .map_err(|e| format!("pending.tx_hex is not a transaction: {e}"))?;
    // The binding the job was sealed over: the pending's own record of it, held to the
    // transaction's chain id exactly as the build was (a chain-id-bound chain has no genesis here).
    let domain = binding_domain_of(tx.chain_id, p.genesis.as_deref())?;
    let exec = ZkExecutor::new(profile);
    {
        let bundle = tx.bundle.as_ref().ok_or("the pending transaction has no bundle")?;
        if !bundle.proof.is_empty() {
            return bad("the pending transaction already carries a proof");
        }
        check_pending_auth(&exec, &hc, bundle)?;
    }
    // An invoke's call proof was made by `prepare_invoke` before the job was sealed and sits
    // inside the call binding the bundle proof commits to; a pending that lost it is refused by
    // every validator after the prover's work.
    match (&p.kind[..], &tx.action) {
        (INVOKE_KIND, Action::Invoke { proof, .. }) if proof.is_empty() => {
            return bad("the pending invoke carries no call proof")
        }
        (INVOKE_KIND, Action::Invoke { .. }) => {}
        (INVOKE_KIND, _) => return bad("the pending transaction is not an invoke"),
        (_, Action::Invoke { .. }) => return bad("the pending transaction is an invoke, but its kind says otherwise"),
        _ => {}
    }
    let sealed = hex::decode(r.reply_hex.trim()).map_err(|_| "the prover's reply is not hex".to_string())?;

    let reply = open_reply(&reply_key, &sealed).map_err(|e| format!("the prover's reply does not open: {e}"))?;
    if reply.proof.len() > p.max_proof_bytes as usize {
        return bad(format!(
            "the prover's bundle proof is {} bytes, over this chain's {}-byte cap (max_proof_bytes); not using it",
            reply.proof.len(),
            p.max_proof_bytes
        ));
    }
    // Keyed by the chain's guest: the heights a proof must declare are that guest's, exactly as
    // the ledger reads them (`ConfidentialExecutor::bundle_proof_digest`).
    let published = exec
        .bundle_proof_digest(&hc, &reply.proof)
        .map_err(|e| format!("the prover's proof does not decode as a bundle proof, so its digest cannot be read: {e}"))?;
    if published != expected {
        return bad(format!(
            "the proof published a digest this wallet did not build ({} for {}); not using it",
            word8_to_hex(&published),
            word8_to_hex(&expected)
        ));
    }
    if reply.digest != published {
        return bad(format!(
            "the prover claimed digest {} but its proof publishes {}; not using it",
            word8_to_hex(&reply.digest),
            word8_to_hex(&published)
        ));
    }
    if reply.tier != BUNDLE_PROOF_TIER {
        return bad(format!(
            "the prover reported tier {}, but a bundle proof is tier {BUNDLE_PROOF_TIER}; not using it",
            reply.tier
        ));
    }
    // Constraint set 8: the limit the proof declares (`pv::GAS`) must be the chain's pin, which is
    // this build's guest ceiling — a prover declaring anything else made a proof every validator
    // refuses (`BundleGasLimit`). A decode, so it is read before the verify is paid for.
    let declared = exec
        .bundle_gas_limit(&reply.proof)
        .map_err(|e| format!("the prover's proof does not decode as a bundle proof, so its gas limit cannot be read: {e}"))?;
    check_bundle_gas_limit(declared).map_err(|e| format!("the prover's proof: {e}"))?;
    let binding: [u32; TX_BINDING_WORDS] = tx.binding(&domain);
    exec.verify_bundle(&hc, &reply.proof, &binding).map_err(|e| format!("the proof does not verify: {e}"))?;

    let proof_bytes = reply.proof.len();
    tx.bundle.as_mut().ok_or("the pending transaction has no bundle")?.proof = reply.proof;
    debug_assert_eq!(tx.binding(&domain), binding, "filling the proof in never moves the binding");
    let ser = |v: &dyn erased::Ser| v.to_value();
    Ok(match &p.kind[..] {
        "transfer" => ser(&transfer_result(&p.scalars, &tx, reply.tier, proof_bytes)),
        INVOKE_KIND => ser(&invoke_result(&p.scalars, &tx, reply.tier, proof_bytes)?),
        _ => ser(&burn_result(&p.scalars, &tx, reply.tier, proof_bytes)?),
    })
}

// ------------------------------------------------- what only the chain knows about a burn

/// The four facts about the chain a burn needs before any proving — upstream's `burn_is_possible`
/// (`randprotocol_client::wallet`), ported whole, with the one `rand_getBridgeState` reply the
/// caller already fetched handed in as a parameter instead of read here (this crate does no I/O).
///
/// None of them is something a wallet can know locally, and getting any of them wrong costs a
/// bundle proof — a minute and a half of a laptop — for a transaction the ledger refuses outright:
/// `Bridge(Disabled)` for a chain with no bridge, `Bridge(UnknownAsset)` for an index nothing was
/// registered under, `NotABacking` for a coin that does not back it, `NotReleasable` for an amount
/// or fee that is not a whole release unit, and `InsufficientBacking` for a coin that does back it
/// but is not holding enough.
///
/// **A client must call this before [`prove_burn`].** The `locked` check is the one the zUSD
/// amendment added (spec §12): one bridged token is backed by several coins, so a burn may be well
/// within the token's supply and still more than the chain it names is holding.
///
/// Deliberately not the rest of `BridgeState::check_burn` — the recipient must be shaped for the
/// destination chain — which is the bridge's own policy and stays stated in one place.
pub fn burn_is_possible(
    bridge_state: &Value,
    asset: u32,
    to_chain: u16,
    token: &[u8; 32],
    amount: u64,
    relayer_fee: u64,
) -> Result<()> {
    if bridge_state["enabled"] != Value::Bool(true) {
        return bad("this chain has no bridge, so there is nothing to burn to");
    }
    let rows = bridge_state["assets"].as_array().ok_or("bridge state has no asset registry")?;
    let of_asset: Vec<&Value> = rows.iter().filter(|r| r["index"].as_u64() == Some(asset as u64)).collect();
    if of_asset.is_empty() {
        let known: Vec<String> = rows.iter().filter_map(|r| r["index"].as_u64()).map(|i| i.to_string()).collect();
        return bad(format!(
            "asset {asset} is not in this chain's registry, so no note of it was ever deposited{}",
            if known.is_empty() {
                " (the registry is empty)".to_string()
            } else {
                format!(" (registered: {})", known.join(", "))
            }
        ));
    }
    let hex_token = hex::encode(token);
    let Some(backing) = of_asset
        .iter()
        .find(|r| r["chain"].as_u64() == Some(to_chain as u64) && r["token"].as_str() == Some(hex_token.as_str()))
    else {
        let coins: Vec<String> = of_asset
            .iter()
            .filter_map(|r| Some(format!("chain {} token {}", r["chain"].as_u64()?, r["token"].as_str()?)))
            .collect();
        return bad(format!(
            "coin {hex_token} on chain {to_chain} does not back asset {asset}; its backings are: {}",
            coins.join(", ")
        ));
    };
    // The release unit, from the coin's own declared decimals. Derived through the chain's own
    // `tokens::release_unit` rather than by a second `10^(8-d)` written here, so the wallet and the
    // ledger can never disagree about what a whole unit is.
    let decimals = backing["decimals"].as_u64().ok_or("an asset row without the coin's decimals")?;
    let decimals = u8::try_from(decimals).map_err(|_| "an asset row whose decimals is not a byte")?;
    let unit = randprotocol_core::ledger::tokens::release_unit(decimals);
    if !amount.is_multiple_of(unit) || !relayer_fee.is_multiple_of(unit) {
        return bad(format!(
            "{hex_token} on chain {to_chain} has {decimals} decimals: \
             the amount and the relayer fee must be multiples of {unit}"
        ));
    }
    // `amount_field`, not `as_u64`: the node renders every amount as a decimal string since chain
    // 14, and an older one as a number. Both are read here, exactly as upstream does.
    let locked = amount_field(&backing["locked"]).ok_or("an asset row without a locked amount")?;
    if amount > locked {
        return bad(format!(
            "only {locked} is locked in that coin on chain {to_chain}; choose another backing or a smaller amount"
        ));
    }
    Ok(())
}

/// A `u64` off the wire: a decimal string since chain 14, a JSON number on an older node. Upstream's
/// `randprotocol_client::amount_field`, verbatim — the one place this crate reads a *node-rendered*
/// amount, as opposed to a parameter of its own API (which is always a string, see [`amount_param`]).
fn amount_field(v: &Value) -> Option<u64> {
    match v {
        Value::Number(n) => n.as_u64(),
        Value::String(s) => s.parse().ok(),
        _ => None,
    }
}

// ------------------------------------------------------------------ opening (for receipts)

/// Open one envelope with a per-transaction key — what a recipient (or randscan.org) does with
/// the key a sender hands over. That key is [`ProveResult::payment_tx_key`], and the commitment to
/// pass alongside it is [`ProveResult::payment_commitment`]; **never `tx_keys[0]`**, which on a
/// chain-14 RAND transfer is a zero-value dummy sealed to a throwaway key and opens nothing.
/// Returns the note or `None`.
pub fn open_with_tx_key(cm_hex: &str, envelope: &EnvelopeHex, tx_key_hex: &str) -> Result<Option<Value>> {
    let cm = word8_from_hex(cm_hex).ok_or("cm is not 64 hex characters")?;
    let key: [u8; 32] = hex::decode(tx_key_hex.trim())
        .map_err(|_| "tx key is not hex")?
        .try_into()
        .map_err(|_| "tx key must be 32 bytes")?;
    let env = envelope_from_core(&envelope.decode()?);
    let key = TxKey(key);
    Ok(env.open_with_tx_key(cm, &key).map(|n| {
        json!({
            "pk": word8_to_hex(&n.pk), "from": word8_to_hex(&n.from),
            "amount": n.amount.to_string(), "asset": n.asset, "time": n.time,
            "cm": word8_to_hex(&n.commitment()),
            // The memo sealed with the note, `null` for none: whoever holds the key reads it.
            "memo": env.memo(cm, &key),
        })
    }))
}

// ------------------------------------------------------------------ a fixture for client smoke tests

/// A complete, valid `prove_transfer` request against a two-leaf tree built in memory.
///
/// * `asset == 0`: a fresh sender holding 2 RAND at **leaf 0** and 3 RAND at **leaf 1** pays 1 RAND
///   to a fresh recipient, spending both notes — so slots 2-3 are both real and slots 0-1 are both
///   dummies.
/// * `asset >= 1`: a fresh sender holding 500 units of that token at **leaf 0** and 3 RAND at
///   **leaf 1** pays 100 of the token, with the RAND note paying the fee from slots 2-3.
///
/// Lets every client exercise the whole proving path (and time it on its own hardware) without a
/// node. Never used for a real transfer: the anchor exists on no chain.
///
/// The leaves are laid out so a caller can rebuild the very tree they were witnessed against from
/// the request alone — every leaf index is in the request and they are 0 and 1 — which is what
/// `examples/prove_fixture.rs` relies on to put the proved transaction in front of
/// `Ledger::validate`.
/// The chain the fixture requests are built for: 19, the last chain-id-bound chain (BIND-1), so a
/// fixture needs no genesis hash and proves the same bundle whatever this build's default is.
pub const FIXTURE_CHAIN_ID: u64 = 19;

pub fn fixture_prove_request(profile: &str, asset: u32) -> Result<Value> {
    use randprotocol_core::notes::FullTree;
    profile_from_str(profile)?;
    let sender = Wallet::generate();
    let recipient = Wallet::generate();
    let exec = randprotocol_zkvm::executor::ZkExecutor::new(FriProfile::Test);
    let rand_note = Note::new(sender.vk.pk(), [0; 8], 3 * UNITS_PER_RAND, 0, 1);
    if asset == 0 {
        // Both leaves are the sender's own and both are spent, so appending `inputs` in leaf-index
        // order reproduces `anchor_root` exactly — which is what `prove_fixture` needs to reach
        // `Ledger::validate`, and what the token and burn fixtures below already did.
        let second = Note::new(sender.vk.pk(), [0; 8], 2 * UNITS_PER_RAND, 0, 1);
        let tree = FullTree::new(vec![second.commitment(), rand_note.commitment()], &exec);
        let path = |i: u64| -> Result<Vec<String>> {
            Ok(tree.path(i).ok_or("fixture tree")?.iter().map(word8_to_hex).collect())
        };
        return Ok(json!({
            "spend_key": sender.spend_key_hex(),
            "chain_id": FIXTURE_CHAIN_ID,
            "to": recipient.address.to_string(),
            "asset": 0,
            "amount": UNITS_PER_RAND.to_string(),
            "fee": gas::BUNDLE_BASE.to_string(),
            "anchor_height": 40,
            "anchor_root": word8_to_hex(&tree.root()),
            "inputs": [
                { "note": owned_note(&sender, 0, 1, second.commitment(), second), "path": path(0)? },
                { "note": owned_note(&sender, 1, 1, rand_note.commitment(), rand_note), "path": path(1)? },
            ],
            "fee_inputs": [],
            "profile": profile,
        }));
    }
    let token_note = Note::new(sender.vk.pk(), [0; 8], FIXTURE_TOKEN_HELD, asset, 1);
    let tree = FullTree::new(vec![token_note.commitment(), rand_note.commitment()], &exec);
    let path = |i: u64| -> Result<Vec<String>> { Ok(tree.path(i).ok_or("fixture tree")?.iter().map(word8_to_hex).collect()) };
    Ok(json!({
        "spend_key": sender.spend_key_hex(),
        "chain_id": FIXTURE_CHAIN_ID,
        "to": recipient.address.to_string(),
        "asset": asset,
        "amount": FIXTURE_TOKEN_SENT.to_string(),
        "fee": gas::BUNDLE_BASE.to_string(),
        "anchor_height": 40,
        "anchor_root": word8_to_hex(&tree.root()),
        "inputs": [{ "note": owned_note(&sender, 0, 1, token_note.commitment(), token_note), "path": path(0)? }],
        "fee_inputs": [{ "note": owned_note(&sender, 1, 1, rand_note.commitment(), rand_note), "path": path(1)? }],
        "profile": profile,
    }))
}

/// The fixture burn's bridged asset, destination chain, redeemed coin and recipient. An EVM chain
/// (2) and a 20-byte address left-padded to 32, because that is the one recipient shape
/// `BridgeState::check_burn` screens for; the asset index is the first one a registry ever hands
/// out (`FIRST_TOKEN_INDEX`).
const FIXTURE_BURN_ASSET: u32 = 1;
const FIXTURE_BURN_TO_CHAIN: u16 = 2;
const FIXTURE_BURN_AMOUNT: u64 = 400;
const FIXTURE_BURN_RELAYER_FEE: u64 = 100;
/// The coin the fixture burn redeems. Asymmetric on purpose: a `token` that scrambled under a
/// per-word byte reversal would still round-trip if every four-byte group were uniform.
const FIXTURE_BURN_TOKEN: [u8; 32] = [
    0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff, 0x01, 0x02, 0x03, 0x04, 0x05,
    0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11, 0x12,
];
/// What the token fixtures hold and move, in the token's own units.
const FIXTURE_TOKEN_HELD: u64 = 500;
const FIXTURE_TOKEN_SENT: u64 = 100;

/// A complete, valid [`prove_burn`] request against a two-leaf tree built in memory: a fresh
/// wallet holding 500 units of the bridged token at index 1 (leaf 0) and 3 RAND (leaf 1), burning
/// 400 of the token to an EVM chain, 100 of which pays the relayer there, and paying
/// `BRIDGE_BURN_FEE` out of the RAND note.
///
/// Lets a client exercise the whole burn path — and time **one** proof on its own hardware —
/// without a node. Never used for a real burn: the anchor exists on no chain, and neither does the
/// token.
///
/// The two leaves are laid out so a caller can rebuild the very tree they were witnessed against
/// from the request alone: leaf indices are 0 and 1 and both notes are in the request, so appending
/// `inputs` then `fee_inputs` in leaf-index order reproduces `anchor_root`. The `prove_fixture`
/// example relies on exactly that to put the proved transaction in front of `Ledger::validate`.
pub fn fixture_burn_request(profile: &str) -> Result<Value> {
    use randprotocol_core::notes::FullTree;
    profile_from_str(profile)?;
    let sender = Wallet::generate();
    let exec = randprotocol_zkvm::executor::ZkExecutor::new(FriProfile::Test);
    let asset_note = Note::new(sender.vk.pk(), [0; 8], FIXTURE_TOKEN_HELD, FIXTURE_BURN_ASSET, 1);
    let rand_note = Note::new(sender.vk.pk(), [0; 8], 3 * UNITS_PER_RAND, 0, 1);
    let tree = FullTree::new(vec![asset_note.commitment(), rand_note.commitment()], &exec);
    let path = |i: u64| -> Result<Vec<String>> {
        Ok(tree.path(i).ok_or("fixture tree")?.iter().map(word8_to_hex).collect())
    };
    // A 20-byte EVM address left-padded with twelve zero bytes, as `check_burn` requires of
    // chains 2, 3 and 4.
    let mut to = [0u8; 32];
    to[12..].copy_from_slice(&[0x11u8; 20]);
    Ok(json!({
        "spend_key": sender.spend_key_hex(),
        "chain_id": FIXTURE_CHAIN_ID,
        "asset": FIXTURE_BURN_ASSET,
        "amount": FIXTURE_BURN_AMOUNT.to_string(),
        "relayer_fee": FIXTURE_BURN_RELAYER_FEE.to_string(),
        "to_chain": FIXTURE_BURN_TO_CHAIN,
        "token": hex::encode(FIXTURE_BURN_TOKEN),
        "to": hex::encode(to),
        "fee": gas::BRIDGE_BURN_FEE.to_string(),
        "anchor_height": 40,
        "anchor_root": word8_to_hex(&tree.root()),
        "inputs": [{ "note": owned_note(&sender, 0, 1, asset_note.commitment(), asset_note), "path": path(0)? }],
        "fee_inputs": [{ "note": owned_note(&sender, 1, 1, rand_note.commitment(), rand_note), "path": path(1)? }],
        "profile": profile,
    }))
}

// ------------------------------------------------------------------ the JSON entry point

/// Chain and fee constants every client needs, so none of them hard-codes a number.
pub fn constants() -> Value {
    json!({
        "version": VERSION,
        "chain_build": CHAIN_BUILD,
        "default_chain_id": DEFAULT_CHAIN_ID,
        "default_rpc_url": DEFAULT_RPC_URL,
        // Only a test build names its endpoint set (the shells' default set is otherwise their own,
        // `https://rpc.randprotocol.org`): a devnet build must not reach the public node.
        "default_rpc_urls": if option_env!("RAND_WALLET_RPC_URL").is_some() { json!([DEFAULT_RPC_URL]) } else { Value::Null },
        "explorer_url": EXPLORER_URL,
        "rpc_namespace": RPC_NAMESPACE,
        "address_hrp": ADDRESS_HRP,
        // Every prefix a recipient may carry (issue #217): `rand1` ML-KEM-768 (the wallet's own,
        // `address_hrp`), `rand2` ML-KEM-1024, `rand3` X25519 + ML-KEM-1024.
        "address_prefixes": randprotocol_core::notes::ADDRESS_PREFIXES,
        "token_symbol": "RAND",
        "token_decimals": 9,
        "units_per_rand": UNITS_PER_RAND.to_string(),
        "bundle_base_fee": gas::BUNDLE_BASE.to_string(),
        // Two notes per group (slots 0-1 for the private asset, 2-3 for RAND), four slots in all.
        "bundle_inputs": BUNDLE_INPUTS,
        "bundle_slots": BUNDLE_SLOTS,
        "bundle_asset_slots": A_SLOTS,
        // Chain 14's hidden-asset bundle admits a shielded transfer of ANY asset: `plan_transfer`,
        // `max_sendable` and `prove_transfer` all take an `asset`, and the fee is always RAND from
        // slots 2-3 of the same proof. (`false` on chain 13, where the ledger refused it.)
        "rpl_transfer": true,
        "bridge_burn": true,
        "bridge_burn_fee": gas::BRIDGE_BURN_FEE.to_string(),
        // A burn is ONE bundle and ONE proof since chain 14; it was two on chain 13. A client
        // budgeting proving time reads this rather than assuming either number.
        "bridge_burn_proofs": 1,
        "transfer_proofs": 1,
        "faucet_max_units": FAUCET_MAX_UNITS.to_string(),
        "time_window": TIME_WINDOW,
        "anchor_window": randprotocol_core::ledger::ANCHOR_WINDOW,
        "tree_depth": DEPTH,
        // The guests of the chain these defaults describe: bundle guest v3 and the auth guest
        // (split authorisation, fullnode v0.6.3). `prove_*`/`prepare_*` take the connected chain's
        // own — `rand_status.hc_bundle` and `.hc_auth` — and refuse a pair this build cannot prove
        // for (`chain_guests`); both absent means these two.
        "hc_bundle": word8_to_hex(&ZkExecutor::hc_hidden_bundle_v3()),
        "hc_auth": word8_to_hex(&ZkExecutor::hc_auth()),
        // Every bundle guest this build can prove for, by the `hc_bundle` a genesis pins.
        "hc_bundles": ZkExecutor::known_hc_bundles().iter().map(word8_to_hex).collect::<Vec<_>>(),
        // A transaction on a split-authorisation chain carries two proofs: the bundle's, and the
        // auth proof this device always makes itself (tier 10, from the spend key).
        "split_authorisation": true,
        // Constraint set 8: the gas every bundle proof this build makes declares — the one value a
        // chain's genesis `gas.bundle_gas_limit` may name for this guest (`check_bundle_gas_limit`).
        "bundle_gas_limit": gas::bundle_gas_limit_pin(),
        // Issue #64: the chains whose genesis sets no envelope size, on which a node's memo claim
        // is never believed; the shells hide their memo fields there (`envelope_format_on`).
        "legacy_envelope_chain_ids": LEGACY_ENVELOPE_CHAIN_IDS,
        // The delegated-proving job wire this build seals and opens (randprotocol-prover); a
        // client pairs only with a prover that speaks the same version.
        "prover_wire": randprotocol_prover::wire::WIRE_VERSION,
        // What a paired prover is sent, by chain: the viewing key on a split-authorisation chain
        // (any paired prover), the spend key on an older one (the owner's own prover only).
        "prover_witness_kinds": [WitnessKind::ViewingKey.as_str(), WitnessKind::SpendKey.as_str()],
        // What a prover that is not the owner's own learns — the sentence every shell shows
        // before it saves such a pairing.
        "prover_history_warning": PROVER_HISTORY_WARNING,
        // The prover every client can enable in one step (never by itself): its name, URL, pinned
        // fingerprint and pairing link, or `null` if the built-in link ever failed its own pins.
        "trusted_prover_pool": trusted_prover_pool(),
        "prover_peak_memory_bytes": PROVER_PEAK_MEMORY_BYTES,
        // RPL-2 (`docs/program-state.md`): this build can plan, prove and delegate an `Invoke`
        // (`plan_invoke`, `dry_run_invoke`, `prove_invoke`, `prepare_invoke`), with the
        // transition's limits and the `from` word of a payout note, for a client's own checks.
        "rpl2_invoke": true,
        "invoke_max_reads": MAX_READS,
        "invoke_max_writes": MAX_WRITES,
        "invoke_max_payouts": MAX_PAYOUTS,
        "program_from": word8_to_hex(&PROGRAM_FROM),
    })
}

/// `msauth_check`/`msauth_sign`'s `expected_recipients`: absent or null is the empty list.
fn expected_recipients_param(params: &Value) -> Result<Vec<String>> {
    match params.get("expected_recipients") {
        None | Some(Value::Null) => Ok(vec![]),
        Some(v) => serde_json::from_value(v.clone()).map_err(|_| "expected_recipients must be a list of addresses".to_string()),
    }
}

fn str_param<'a>(p: &'a Value, name: &str) -> Result<&'a str> {
    p.get(name).and_then(Value::as_str).ok_or_else(|| format!("missing string parameter {name:?}"))
}

// ---------------------------------------------------------------------------------------------
// The wire rule this crate follows for every numeric parameter and field, matching the fullnode's
// own chain-14 RPC convention: AMOUNTS of value (units of RAND, or any other asset) are decimal
// strings of digits, because a JavaScript `number` cannot carry a `u64` past 2^53 without silently
// losing precision and money must never round; HEIGHTS, leaf INDICES and COUNTS are ordinary JSON
// numbers, because they are small, plain and every language already has a natural integer type for
// them. `amount_param` and `index_param` are the two — and only two — ways this crate reads either
// kind out of a JSON params object; nothing else in `dispatch` should hand-roll a third.
// ---------------------------------------------------------------------------------------------

/// Whether `s` is exactly `^[0-9]{1,20}$` — ASCII digits only, no sign, no whitespace, no
/// fractional part, 1 to 20 characters (`u64::MAX` is 20 digits, so nothing shorter can ever
/// overflow and nothing this crate needs to parse is longer).
fn is_decimal_digits(s: &str) -> bool {
    !s.is_empty() && s.len() <= 20 && s.bytes().all(|b| b.is_ascii_digit())
}

/// AMOUNTS: a JSON string matching `^[0-9]{1,20}$`, parsed as `u64` (out of range is still an
/// error, since 20 digits alone does not guarantee the value fits). A JSON number is refused
/// outright, never coerced — a JavaScript caller that already lost precision past 2^53 must not be
/// able to hand that loss to us as a bare number silently rounded; requiring a string moves the
/// precision boundary out to `u64::MAX` where `parse` catches the rest. Used for every amount of
/// value this crate reads: `need`, `amount`, `fee`, `units` — never for a height, index or count
/// (see [`index_param`]).
fn amount_param(p: &Value, name: &str) -> Result<u64> {
    match p.get(name) {
        Some(Value::String(s)) => {
            if !is_decimal_digits(s) {
                return bad(format!("{name} must be a decimal string of ASCII digits"));
            }
            s.parse::<u64>().map_err(|_| format!("{name} is out of range"))
        }
        Some(_) => bad("amounts must be decimal strings"),
        None => bad(format!("missing parameter {name:?}")),
    }
}

/// The largest integer a JavaScript `number` can represent exactly (`Number.MAX_SAFE_INTEGER`,
/// 2^53 − 1). A JS caller cannot have produced anything larger as a JSON *number* without already
/// having lost precision, so [`index_param`] refuses a bare number above this rather than trust a
/// value that may not be the one the caller meant.
const JS_MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// HEIGHTS, leaf INDICES and COUNTS: a JSON number that is a non-negative integer no larger than
/// [`JS_MAX_SAFE_INTEGER`] (negative, fractional, or too large — `as_u64()` already rejects the
/// first two; the bound catches the third), or — for robustness, since a non-JavaScript caller
/// (Swift, Java, the desktop app's own Rust) may reasonably send an exact value beyond 2^53 and a
/// digit string carries it exactly either way — a JSON string of `^[0-9]{1,20}$` over the *full*
/// `u64` range (no 2^53 cap on the string form, since a string never lost precision to begin with).
/// Used for `read_through`, `asset`, and any other index/height/count parameter; never for money
/// (see [`amount_param`]).
fn index_param(p: &Value, name: &str) -> Result<u64> {
    match p.get(name) {
        Some(Value::Number(n)) => {
            let v = n.as_u64().ok_or_else(|| format!("{name} must be a non-negative integer"))?;
            if v > JS_MAX_SAFE_INTEGER {
                return bad(format!("{name} is above 2^53 - 1; send it as a decimal string instead"));
            }
            Ok(v)
        }
        Some(Value::String(s)) => {
            if !is_decimal_digits(s) {
                return bad(format!("{name} must be a non-negative integer or a decimal string of digits"));
            }
            s.parse::<u64>().map_err(|_| format!("{name} is out of range"))
        }
        Some(_) => bad(format!("{name} must be a non-negative integer")),
        None => bad(format!("missing parameter {name:?}")),
    }
}

/// `asset` is a COUNT (a small registry index, never money), always a JSON number here — every
/// asset index fits comfortably under [`JS_MAX_SAFE_INTEGER`] (u32::MAX is ~4.29e9, `2^53 - 1` is
/// ~9.007e15), so unlike [`index_param`] a digit-string form buys nothing and is refused, keeping
/// exactly one accepted shape. Absent means the default, asset 0; anything else that is not a
/// whole number fitting `u32` is refused outright — critically, an oversized `u64` is refused
/// rather than truncated: `as u32` on 2^32 silently wraps to 0 (i.e. RAND), which would have let a
/// client's typo or a hostile page redirect an RPL call onto the native asset.
fn asset_param(p: &Value) -> Result<u32> {
    match p.get("asset") {
        None => Ok(0),
        Some(Value::Number(n)) => {
            n.as_u64().and_then(|v| u32::try_from(v).ok()).ok_or_else(|| "asset must be a non-negative integer".to_string())
        }
        Some(_) => bad("asset must be a non-negative integer"),
    }
}

/// Dispatch one call. `params` is a JSON object. Every client binding (C, JNI, wasm) is a thin
/// wrapper around this, so the three of them cannot drift.
///
/// Methods:
/// - `version` `{}` → constants, among them `trusted_prover_pool` `{name, members: [{name, url,
///   fingerprint, link, own: false}]}` — the RandProtocol provers, each with its own key: a job to
///   one is sealed to that member's key from its `link`, and the member must answer with that
///   `fingerprint`
/// - `keygen` `{}` → wallet info for a fresh key
/// - `wallet_info` `{spend_key}` → `{spend_key, viewing_key, pk, address, key_file}`
/// - `import_key` `{input}` (64 hex, a key file or a 24-word recovery phrase) → wallet info
/// - `recovery_phrase` `{spend_key}` → `{phrase}`: the spend key as 24 words ([`recovery`])
/// - `signer_recovery` `{input, scheme?}` (a `rand-node keygen` file, 64 hex or 24 words) →
///   `{phrase, scheme, address, public_key, key_file}`; `scheme` is required unless the input is a
///   file, and `key_file` is what `rand-node` reads
/// - `parse_address` `{address}` → `{valid, pk, error, scheme, prefix}`: any KEM scheme's address
///   (`rand1` / `rand2` / `rand3`, issue #217), its prefix agreeing with its key
/// - `kem_address` `{spend_key, scheme}` → `{address, scheme, prefix, fingerprint}`: this wallet's
///   address under `scheme` (`ml-kem-768`, `ml-kem-1024`, `x25519-ml-kem-1024` or `hybrid`).
///   Shown only on request: the wallet's address is `wallet_info`'s `rand1` one
/// - `address_fingerprint` `{address}` → `{fingerprint}` (`"1WCV-YC8F-47BY-5RZY"`, display only)
/// - `uri_parse` `{uri}` → `{address, amount, asset, memo, fingerprint}`; absent parameters are
///   `null`, `amount` is the display decimal as written, `fingerprint` is recomputed
/// - `uri_format` `{address, amount?, asset?, memo?}` → `{uri}`; all strings, empty = absent
/// - `scan_page` `{spend_key, rows: [getCommitments rows]}` → `{received, sent, sent_unverified,
///   next_index, rows}`; every received note and sent row carries `memo` (a string, or `null` for
///   none), and every sent row `from`, the note's creator: this wallet's `pk` in `sent`, a chain
///   constant in `sent_unverified` (VK-751 — see [`classify`])
/// - `rebuilt_deposit` `{spend_key, action}` → owned note or null
/// - `rebuilt_notes` `{spend_key, action}` → owned notes (an array): a `bridge_attest`'s deposit,
///   or every note an RPL-2 `invoke` paid out to this wallet, from the action's public fields
/// - `pending_cleared` `{note, read_through}` → bool; `read_through` is a block height (a JSON
///   number, or a digit string for a non-JS caller — never an amount)
/// - `select_inputs` `{notes, asset?, need}` → `{chosen, need, change}`
/// - `plan_transfer` `{notes, asset?, amount, fee}` → `{inputs, fee_inputs, need, change,
///   fee_change, fee, proofs}`; `asset` defaults to 0 (RAND), where `fee_inputs` is empty and
///   `fee_change` is `"0"` because the fee comes out of `inputs`. For `asset >= 1`, `inputs` are
///   notes of the token and `fee_inputs` are the RAND notes paying the fee from slots 2–3 of the
///   same proof; a wallet with no spendable RAND is refused with [`NO_SPENDABLE_RAND`]
/// - `max_sendable` `{notes, asset?, fee}` → `{amount, fee, inputs, fee_inputs, reason}`; the
///   largest one-bundle send, floored at zero. RAND subtracts the fee; a token does not (the fee
///   is RAND), but answers `"0"` with a `reason` when the RAND fee cannot be paid
/// - `plan_burn` `{notes, asset, amount, fee?}` → the same shape as `plan_transfer`, `proofs: 1`:
///   `inputs` are notes of `asset` (which the bundle burns) and `fee_inputs` are RAND notes.
///   `fee` defaults to `gas::BRIDGE_BURN_FEE`, which `version` reports as `bridge_burn_fee`;
///   `asset == 0` fails with [`RAND_NOT_BRIDGED`]
/// - `plan_invoke` `{notes, burn_r?, burn_asset?, burn_a?, fee}` → the same shape as `plan_burn`:
///   the one bundle an RPL-2 invoke rides, burning `burn_r` RAND and/or `burn_a` of `burn_asset`
///   into the program beside the fee. With a token burn `inputs` are its notes and `fee_inputs`
///   the RAND notes; without one `inputs` are the RAND notes and `fee_inputs` is empty (the RAND
///   transfer shape). Amounts are decimal strings; `burn_a` of asset 0 fails with [`RAND_NOT_BURN_A`]
/// - `dry_run_invoke` `{program, program_code: {base_pc, words}, public_hex?, private_inputs?,
///   reads?, writes?, inflow: {rand?, asset?, amount?, kind?}, pays?, mints?}` → `{tier, gas,
///   gas_limit, gas_max, keccak_log_height, sha256_log_height, context_words}` (fast — the
///   emulator, no proof): what a client prices the fee from (`rand_estimateFee
///   {"kind":"invoke", tier, gas: gas_limit, bytes, created_cells}`) and pins the proof to. The
///   program's code is checked to hash to `program`; a transition the program refuses, or the
///   ledger's cheap shape rules refuse, is an error naming why
/// - `prove_invoke` `{…InvokeRequest}` → InvokeResult (slow — the call proof, the auth proof and
///   the bundle proof, all here): the dry run's fields plus `fee`, `tier?` (the dry run's),
///   `gas_limit?` (its `gas_limit` under a `gas` section, else `null`), the anchor, `inputs` and
///   `fee_inputs` from `plan_invoke`, `profile`, `envelope_bytes`, `hc_bundle`, `hc_auth`,
///   `bundle_gas_limit` and `max_proof_bytes` as `prove_burn`'s. The result carries the
///   transition as sent (`transition`, with each payout's `cm` and envelope), the payout notes as
///   this wallet will own them (`payouts`), the program's `outputs`, and the bundle's slot arrays
///   with `payment_*` null
/// - `burn_is_possible` `{bridge_state, asset, to_chain, token, amount, relayer_fee}` → `true`, or
///   an error naming what the chain would refuse. `bridge_state` is a whole `rand_getBridgeState`
///   reply the client fetched. **Call this before `prove_burn`** — it is the only thing standing
///   between a typo and a wasted proof
/// - `prove_burn` `{…BurnRequest}` → BurnResult (slow — one bundle proof, and the auth proof)
/// - `prove_transfer` `{…ProveRequest}` → ProveResult (slow — one bundle proof, and on a
///   split-authorisation chain the auth proof before it, a few seconds). `hc_bundle` and `hc_auth`
///   (both default `null`) are the chain's guests, from `rand_status`: bundle guest v3 needs
///   `hc_auth` equal to this build's (`version.hc_auth`), a v1/v2 guest beside an `hc_auth` is
///   refused, and both absent means the default chain's. The reply's `auth_proof_bytes` is the
///   auth proof's size (0 for none). `memo` (default
///   `""`) is sealed with the payment only; `envelope_bytes` (default `null`) is the chain's, from
///   `rand_getLimits` — `null` seals the legacy envelope and refuses a non-empty memo up front,
///   and so does any value on a chain id in [`LEGACY_ENVELOPE_CHAIN_IDS`] (issue #64);
///   `bundle_gas_limit` (default `null`) is the chain's, from `rand_getLimits` — a value other
///   than this build's guest ceiling (`version.bundle_gas_limit`) is refused before building
/// - `prepare_transfer` `{…ProveRequest, prover: {kem_ek, token, own?, fee?, witness_kind?,
///   hc_bundle?}, max_proof_bytes?}` → `{sealed_hex, pending, expected}` (no bundle proof; on a
///   split-authorisation chain the **auth proof is made here**, a few seconds natively). The
///   transfer `prove_transfer` would build, its witness sealed to a paired prover (ML-KEM-768
///   `kem_ek`, the pairing's `token`) for `prover_submit`. What the witness carries follows the
///   chain's guest and is never the caller's choice: on bundle guest v3 the **viewing key** `nk`
///   and a salt — it may go to any paired prover, which can then read this wallet's history and
///   cannot spend — and on a v1/v2 guest the **spend key**, which goes only to a prover with
///   `own: true` (the pairing link's `own=1`). `witness_kind`, if named, must be that kind.
///   `fee` is the prover's `prover_info.fee` as it answered: anything but `null` or a zero amount
///   is refused — this build pays no prover fee. `hc_bundle` is the chain's
///   `rand_status.hc_bundle`; `max_proof_bytes` is `rand_getLimits`' (default
///   `gas::MAX_PROOF_BYTES`). `pending` carries **no spend key and no witness** — a client may
///   store it while the prover works; it names `witness_kind`, what the prover was sent
/// - `prepare_burn` `{…BurnRequest, prover, max_proof_bytes?}` → the same, for a burn
/// - `prepare_invoke` `{…InvokeRequest, prover}` → the same, for an RPL-2 invoke, with the call
///   proof and the auth proof **made here** (the call proof's witness is the program's private
///   inputs, which no bundle prover has a job for) and only the bundle proof sealed to the
///   prover; `pending.kind` is `"invoke"` and `pending.scalars.invoke` carries the transition
/// - `chain_guests` `{hc_bundle?, hc_auth?}` → `{hc_bundle, hc_auth, split_authorisation,
///   witness_kind}` (instant): the check `prove_*`/`prepare_*` make of a chain's two guests, on
///   its own — so a client can refuse a chain this build cannot prove for, and learn which
///   witness a paired prover would be sent (`"viewing_key"` or `"spend_key"`), before it fetches
///   a witness or builds anything. Errors exactly as they do
/// - `finish_proof` `{pending, reply_hex}` → the ProveResult or BurnResult `prove_transfer` /
///   `prove_burn` would have returned (by `pending.kind`), once the prover's sealed reply opens
///   under the job's key, its proof is within `max_proof_bytes`, publishes the digest this wallet
///   built, and verifies here against the chain's guest and the transaction's binding
/// - `parse_prover_link` `{link}` → `{kem_ek, url, token, own, fingerprint}`: a `rand-prover`
///   pairing link parsed by the vendored `PairingLink::parse` (`kem_ek` and `token` hex, `own` a
///   bool, `fingerprint` the prover key's 16-character Crockford form). The URL is returned as the
///   link carries it — the caller applies its own URL rule
/// - `prover_fingerprint` `{kem_ek}` → the fingerprint string of a prover's key (hex, 1 184 bytes)
/// - `open_with_tx_key` `{cm, envelope, tx_key}` → note (with its `memo`, or `null`) or null. `cm`/`tx_key` are
///   `payment_commitment`/`payment_tx_key` from a `prove_transfer` reply — never index 0 of the
///   four-wide arrays, which on a RAND transfer is a dummy slot
/// - `format_amount` `{units}` → `"1.5"`; `parse_amount` `{text}` → units string
/// - `msauth_check` `{proposal, policy, expected_recipients?}` → the checked summary (fullnode
///   `check_proposal_expecting`; `expected_recipients` are `rand1…` or `rand1…:AMOUNT` texts the
///   crate parses, absent or empty meaning no payee named): each output's `owner_fingerprint`,
///   `to_account`, `amount` (string), `asset`, `memo`, `matches` (`"<address fp> (<amount> RAND)"`
///   or null) and `needs_payee`; `recipients_checked`; `expected` (`[{entry, fingerprint}]`, each
///   entry's owner fingerprint or null); `fee`/`burns` (strings), `expires_at`,
///   `signing_message` (hex), `policy_fingerprint`, `lines` (verbatim) and the proposal's
///   `chain_id`/`genesis`/`binding_domain`. A proposal paying anyone else, or leaving a named payee
///   unpaid or off its amount, is refused in the crate's sentence. No RPC: the caller compares
///   `expires_at` with its node's head (refuse at `head + 16 >= expires_at`)
/// - `msauth_verify_share` `{proposal, policy, share}` → `true` when `share` (`i:hex`) verifies
/// - `msauth_policy_info` `{policy}` → `{fingerprint, threshold, signers, address, policy_hash}`
/// - `msauth_signer_import` `{input, policy?}` → `{seed, public_key, address, index}`: a `rand-node
///   keygen` file or 64 hex; a file whose `public_key`/`address` is not its seed's is refused; with
///   `policy`, a key outside it is refused ("this key is not one of the policy's signers"), and
///   `index` is its position (null without a policy)
/// - `msauth_sign` `{proposal, policy, seed, expected_recipients}` → `"i:hex"`: every `msauth_check`
///   check through the crate's `sign_expecting` (the payee check included), then the deterministic
///   Dilithium2 share. `expected_recipients` absent or empty while any output pays someone (not
///   change, amount > 0) is refused: "no expected recipient given: the payee was NOT checked".
///   `seed` (64 hex) is wiped here after use; the caller wipes its own copy
/// - `fixture_prove_request` `{profile?, asset?}` → a valid `prove_transfer` request for smoke
///   tests: a RAND transfer at `asset: 0` (the default), a token transfer at `asset >= 1`
/// - `fixture_burn_request` `{profile?}` → a valid `prove_burn` request for smoke tests
pub fn dispatch(method: &str, params: &Value) -> Result<Value> {
    let ser = |v: &dyn erased::Ser| v.to_value();
    match method {
        "version" => Ok(constants()),
        "keygen" => Ok(ser(&wallet_info(&Wallet::generate()))),
        "wallet_info" => Ok(ser(&wallet_info(&Wallet::from_hex(str_param(params, "spend_key")?)?))),
        "import_key" => {
            let sk = spend_key_from_input(str_param(params, "input")?)?;
            Ok(ser(&wallet_info(&Wallet::from_hex(&sk)?)))
        }
        "recovery_phrase" => recovery::wallet_phrase(str_param(params, "spend_key")?),
        "signer_recovery" => recovery::signer_recovery(str_param(params, "input")?, params.get("scheme").and_then(Value::as_str)),
        "parse_address" => Ok(ser(&parse_address(str_param(params, "address")?))),
        "kem_address" => {
            let w = Wallet::from_hex(str_param(params, "spend_key")?)?;
            Ok(kem_address(&w, scheme_of_name(str_param(params, "scheme")?)?))
        }
        "address_fingerprint" => Ok(json!({ "fingerprint": address_fingerprint(str_param(params, "address")?)? })),
        "uri_parse" => uri_parse(str_param(params, "uri")?),
        "uri_format" => {
            let opt = |name: &str| -> Result<Option<&str>> {
                match params.get(name) {
                    None | Some(Value::Null) => Ok(None),
                    Some(Value::String(s)) => Ok(Some(s.as_str())),
                    Some(_) => bad(format!("{name} must be a string")),
                }
            };
            let uri = uri_format(str_param(params, "address")?, opt("amount")?, opt("asset")?, opt("memo")?)?;
            Ok(json!({ "uri": uri }))
        }
        "scan_page" => {
            let w = Wallet::from_hex(str_param(params, "spend_key")?)?;
            let rows: Vec<CommitmentRow> =
                serde_json::from_value(params.get("rows").cloned().unwrap_or(Value::Array(vec![]))).map_err(|e| format!("rows: {e}"))?;
            Ok(ser(&scan_page(&w, &rows)?))
        }
        "rebuilt_deposit" => {
            let w = Wallet::from_hex(str_param(params, "spend_key")?)?;
            let action = params.get("action").cloned().unwrap_or(Value::Null);
            Ok(rebuilt_deposit(&w, &action).map(|n| serde_json::to_value(n).unwrap()).unwrap_or(Value::Null))
        }
        "rebuilt_notes" => {
            let w = Wallet::from_hex(str_param(params, "spend_key")?)?;
            let action = params.get("action").cloned().unwrap_or(Value::Null);
            let fee_recipient = params.get("fee_recipient").and_then(Value::as_str);
            Ok(ser(&rebuilt_notes_with(&w, &action, fee_recipient)))
        }
        "pending_cleared" => {
            let note: OwnedNote = serde_json::from_value(params.get("note").cloned().unwrap_or(Value::Null)).map_err(|e| format!("note: {e}"))?;
            // `read_through` is a block height, not an amount of value: a JSON number, as every
            // caller today already sends it.
            // `window`: the chain's `proof_window_blocks` (optional; absent is the ledger's 256).
            let window = proof_window(params.get("window").and_then(Value::as_u64));
            Ok(Value::Bool(pending_cleared_within(&note, index_param(params, "read_through")?, window)))
        }
        "select_inputs" => {
            let notes: Vec<OwnedNote> =
                serde_json::from_value(params.get("notes").cloned().unwrap_or(Value::Array(vec![]))).map_err(|e| format!("notes: {e}"))?;
            Ok(ser(&select_inputs(&notes, asset_param(params)?, amount_param(params, "need")?)?))
        }
        "plan_transfer" => {
            let notes: Vec<OwnedNote> =
                serde_json::from_value(params.get("notes").cloned().unwrap_or(Value::Array(vec![]))).map_err(|e| format!("notes: {e}"))?;
            let asset = asset_param(params)?;
            let amount = amount_param(params, "amount")?;
            let fee = amount_param(params, "fee")?;
            Ok(ser(&plan_transfer(&notes, asset, amount, fee)?))
        }
        "max_sendable" => {
            let notes: Vec<OwnedNote> =
                serde_json::from_value(params.get("notes").cloned().unwrap_or(Value::Array(vec![]))).map_err(|e| format!("notes: {e}"))?;
            let asset = asset_param(params)?;
            let fee = amount_param(params, "fee")?;
            Ok(ser(&max_sendable(&notes, asset, fee)?))
        }
        "plan_burn" => {
            let notes: Vec<OwnedNote> =
                serde_json::from_value(params.get("notes").cloned().unwrap_or(Value::Array(vec![]))).map_err(|e| format!("notes: {e}"))?;
            let asset = asset_param(params)?;
            let amount = amount_param(params, "amount")?;
            // Absent (or an explicit JSON null, which a JS caller's optional field turns into)
            // means the chain's own floor, so no client hard-codes 0.01 RAND.
            let fee = match params.get("fee") {
                None | Some(Value::Null) => gas::BRIDGE_BURN_FEE,
                Some(_) => amount_param(params, "fee")?,
            };
            Ok(ser(&plan_burn(&notes, asset, amount, fee)?))
        }
        "bridge_fee_quote" => {
            let state = params.get("bridge_state").cloned().unwrap_or(Value::Null);
            let to_chain = u16::try_from(params["to_chain"].as_u64().ok_or("to_chain must be a number")?).map_err(|_| "to_chain is out of range".to_string())?;
            let token = hex32(str_param(params, "token")?.trim_start_matches("0x"), "token")?;
            let amount = amount_param(params, "amount")?;
            let (fee, release) = bridge_fee_quote(&state, to_chain, &token, amount);
            Ok(json!({ "fee": fee.to_string(), "release": release.to_string() }))
        }
        "burn_is_possible" => {
            let state = params.get("bridge_state").cloned().unwrap_or(Value::Null);
            let asset = asset_param(params)?;
            let to_chain = u16::try_from(index_param(params, "to_chain")?)
                .map_err(|_| "to_chain must fit 16 bits".to_string())?;
            let token = parse_bytes32(str_param(params, "token")?, "token")?;
            let amount = amount_param(params, "amount")?;
            let relayer_fee = amount_param(params, "relayer_fee")?;
            burn_is_possible(&state, asset, to_chain, &token, amount, relayer_fee)?;
            Ok(Value::Bool(true))
        }
        "prove_burn" => {
            let req: BurnRequest = serde_json::from_value(params.clone()).map_err(|e| format!("request: {e}"))?;
            Ok(ser(&prove_burn(&req)?))
        }
        "prove_transfer" => {
            let req: ProveRequest = serde_json::from_value(params.clone()).map_err(|e| format!("request: {e}"))?;
            Ok(ser(&prove_transfer(&req)?))
        }
        "chain_guests" => {
            let opt = |name: &str| -> Result<Option<&str>> {
                match params.get(name) {
                    None | Some(Value::Null) => Ok(None),
                    Some(Value::String(s)) => Ok(Some(s.as_str())),
                    Some(_) => bad(format!("{name} must be a string of 64 hex characters, or null")),
                }
            };
            Ok(chain_guests_json(&chain_guests(opt("hc_bundle")?, opt("hc_auth")?)?))
        }
        "prepare_transfer" => {
            let req: PrepareTransferRequest = serde_json::from_value(params.clone()).map_err(|e| format!("request: {e}"))?;
            Ok(ser(&prepare_transfer(&req)?))
        }
        "prepare_burn" => {
            let req: PrepareBurnRequest = serde_json::from_value(params.clone()).map_err(|e| format!("request: {e}"))?;
            Ok(ser(&prepare_burn(&req)?))
        }
        "plan_invoke" => {
            let notes: Vec<OwnedNote> =
                serde_json::from_value(params.get("notes").cloned().unwrap_or(Value::Array(vec![]))).map_err(|e| format!("notes: {e}"))?;
            // Each burn is optional and absent means none: an invoke may deposit nothing.
            let optional = |name: &str| -> Result<u64> {
                match params.get(name) {
                    None | Some(Value::Null) => Ok(0),
                    Some(_) => amount_param(params, name),
                }
            };
            let burn_r = optional("burn_r")?;
            let burn_a = optional("burn_a")?;
            let burn_asset = match params.get("burn_asset") {
                None | Some(Value::Null) => 0,
                Some(Value::Number(n)) => n
                    .as_u64()
                    .and_then(|v| u32::try_from(v).ok())
                    .ok_or_else(|| "burn_asset must be a non-negative integer".to_string())?,
                Some(_) => return bad("burn_asset must be a non-negative integer"),
            };
            let fee = amount_param(params, "fee")?;
            Ok(ser(&plan_invoke(&notes, burn_r, burn_asset, burn_a, fee)?))
        }
        "dry_run_invoke" => {
            let req: TransitionRequest = serde_json::from_value(params.clone()).map_err(|e| format!("request: {e}"))?;
            Ok(ser(&dry_run_invoke(&req)?))
        }
        "prove_invoke" => {
            let req: InvokeRequest = serde_json::from_value(params.clone()).map_err(|e| format!("request: {e}"))?;
            Ok(ser(&prove_invoke(&req)?))
        }
        "prepare_invoke" => {
            let req: PrepareInvokeRequest = serde_json::from_value(params.clone()).map_err(|e| format!("request: {e}"))?;
            Ok(ser(&prepare_invoke(&req)?))
        }
        "finish_proof" => {
            let req: FinishRequest = serde_json::from_value(params.clone()).map_err(|e| format!("request: {e}"))?;
            finish_proof(&req)
        }
        "parse_prover_link" => parse_prover_link(str_param(params, "link")?),
        "prover_fingerprint" => {
            let ek = hex::decode(str_param(params, "kem_ek")?.trim()).map_err(|_| "kem_ek is not hex".to_string())?;
            if ek.len() != KEM_EK_BYTES {
                return bad(format!("kem_ek is {} bytes, expected {KEM_EK_BYTES}", ek.len()));
            }
            Ok(Value::String(randprotocol_prover::key::fingerprint_of(&ek).to_string()))
        }
        "open_with_tx_key" => {
            let env: EnvelopeHex = serde_json::from_value(params.get("envelope").cloned().unwrap_or(Value::Null)).map_err(|e| format!("envelope: {e}"))?;
            Ok(open_with_tx_key(str_param(params, "cm")?, &env, str_param(params, "tx_key")?)?.unwrap_or(Value::Null))
        }
        "fixture_prove_request" => Ok(fixture_prove_request(
            params.get("profile").and_then(Value::as_str).unwrap_or("test"),
            asset_param(params)?,
        )?),
        "fixture_burn_request" => Ok(fixture_burn_request(params.get("profile").and_then(Value::as_str).unwrap_or("test"))?),
        "format_amount" => Ok(Value::String(format_amount(amount_param(params, "units")?))),
        "parse_amount" => Ok(Value::String(parse_amount(str_param(params, "text")?).map_err(|e| e.to_string())?.to_string())),
        // Private multisig signing (msauth.rs).
        "msauth_check" => msauth::check(str_param(params, "proposal")?, str_param(params, "policy")?, &expected_recipients_param(params)?),
        "msauth_sign" => msauth::sign(
            str_param(params, "proposal")?,
            str_param(params, "policy")?,
            str_param(params, "seed")?,
            &expected_recipients_param(params)?,
        ),
        "msauth_signer_import" => msauth::signer_import(str_param(params, "input")?, params.get("policy").and_then(Value::as_str)),
        "msauth_verify_share" => msauth::verify_share(str_param(params, "proposal")?, str_param(params, "policy")?, str_param(params, "share")?),
        "msauth_policy_info" => msauth::policy_info(str_param(params, "policy")?),
        other => bad(format!("unknown method {other:?}")),
    }
}

/// `chain_guests`' reply: what this build will do on a chain with those guests.
fn chain_guests_json(g: &ChainGuests) -> Value {
    let kind = if g.v3 { WitnessKind::ViewingKey } else { WitnessKind::SpendKey };
    json!({
        "hc_bundle": word8_to_hex(&g.hc),
        "hc_auth": g.v3.then(|| word8_to_hex(&ZkExecutor::hc_auth())),
        "split_authorisation": g.v3,
        "witness_kind": kind.as_str(),
    })
}

/// `parse_prover_link`: the vendored parser, so no client re-implements base58 or the fingerprint.
fn parse_prover_link(link: &str) -> Result<Value> {
    let l = randprotocol_prover::pairing::PairingLink::parse(link.trim())?;
    Ok(json!({
        "kem_ek": hex::encode(&l.kem_ek),
        "url": l.url,
        "token": hex::encode(l.token),
        "own": l.own,
        "fingerprint": l.fingerprint().to_string(),
    }))
}

/// The string form of [`dispatch`] the bindings expose: `params_json` is a JSON object; the
/// reply is always a JSON object, `{"ok":true,"value":…}` or `{"ok":false,"error":"…"}`. A
/// panic inside the prover is caught and reported the same way rather than unwinding into a
/// foreign runtime.
pub fn call(method: &str, params_json: &str) -> String {
    let params: Value = if params_json.trim().is_empty() {
        json!({})
    } else {
        match serde_json::from_str(params_json) {
            Ok(v) => v,
            Err(e) => return json!({ "ok": false, "error": format!("params is not JSON: {e}") }).to_string(),
        }
    };
    let outcome = std::panic::catch_unwind(|| dispatch(method, &params));
    let reply = match outcome {
        Ok(Ok(v)) => json!({ "ok": true, "value": v }),
        Ok(Err(e)) => json!({ "ok": false, "error": e }),
        Err(p) => {
            let msg = p
                .downcast_ref::<String>()
                .cloned()
                .or_else(|| p.downcast_ref::<&str>().map(|s| s.to_string()))
                .unwrap_or_else(|| "panic".into());
            json!({ "ok": false, "error": format!("internal error: {msg}") })
        }
    };
    reply.to_string()
}

mod erased {
    use serde_json::Value;
    pub trait Ser {
        fn to_value(&self) -> Value;
    }
    impl<T: serde::Serialize> Ser for T {
        fn to_value(&self) -> Value {
            serde_json::to_value(self).expect("serializable")
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The chain these tests build transactions for: 19, chain-id bound (BIND-1's list), so a
    /// request needs no genesis. The genesis-bound path (every chain after 19, the default 20)
    /// has its own tests below.
    const TEST_CHAIN_ID: u64 = 19;


    #[test]
    fn the_chain_id_bound_chains_are_the_vendored_clients_list() {
        let src = include_str!("../../../vendor/fullnode/crates/randprotocol-client/src/lib.rs");
        let line = src.lines().find(|l| l.contains("pub const CHAIN_ID_BINDING_CHAIN_IDS")).expect("the vendored client names the list");
        let list: Vec<u64> = line[line.rfind("&[").unwrap() + 2..line.rfind(']').unwrap()]
            .split(',').map(|n| n.trim().parse().unwrap()).collect();
        assert_eq!(CHAIN_ID_BINDING_CHAIN_IDS, &list[..], "BIND-1's list moved upstream: follow it");
    }

    #[test]
    fn a_chain_after_19_binds_its_genesis_and_says_so_when_none_is_given() {
        assert_eq!(binding_domain_of(19, None).unwrap(), BindingDomain::ChainId);
        assert_eq!(binding_domain_of(14, Some("zz")).unwrap(), BindingDomain::ChainId, "ignored on a chain-id chain");
        let err = binding_domain_of(20, None).unwrap_err();
        assert!(err.contains("must carry `genesis`"), "{err}");
        let g = "ab".repeat(32);
        assert_eq!(binding_domain_of(20, Some(&g)).unwrap(), BindingDomain::Genesis(Hash([0xab; 32])));
        assert!(binding_domain_of(20, Some("abcd")).is_err());
    }
    use randprotocol_zkvm::address::seal_note;

    fn wallet(n: u32) -> Wallet {
        Wallet::from_spend_key(SpendKey([n; 8]))
    }

    /// [`build_transfer_unproven`] with the guests the request itself names, as `prove_transfer`
    /// resolves them — both absent is the default chain's (bundle guest v3).
    fn transfer_unproven(req: &ProveRequest) -> Result<(Wallet, TransferBuild)> {
        build_transfer_unproven(req, &chain_guests(req.hc_bundle.as_deref(), req.hc_auth.as_deref())?)
    }

    /// [`build_burn_unproven`] likewise.
    fn burn_unproven(req: &BurnRequest) -> Result<(Wallet, BurnBuild)> {
        build_burn_unproven(req, &chain_guests(req.hc_bundle.as_deref(), req.hc_auth.as_deref())?)
    }

    /// A minimal `OwnedNote` for coin-selection tests: no real note bytes, commitment or
    /// nullifier, because `select_inputs`/`plan_transfer`/`max_sendable` never look at them.
    fn owned(index: u64, asset: u32, amount: u64) -> OwnedNote {
        OwnedNote {
            index,
            note: String::new(),
            cm: String::new(),
            nf: String::new(),
            amount: amount.to_string(),
            asset,
            time: 1,
            from: String::new(),
            height: 1,
            spent: false,
            pending: None,
            memo: None,
        }
    }

    #[test]
    fn keys_and_addresses_roundtrip() {
        let w = wallet(7);
        let info = wallet_info(&w);
        assert_eq!(info.spend_key.len(), 64);
        assert_eq!(info.viewing_key.len(), 64);
        assert!(info.address.starts_with(ADDRESS_HRP));
        // `rand1` + base58(32-byte pk || 1184-byte ML-KEM encapsulation key). base58 of 1216
        // bytes is 1661 characters unless the leading bytes are small, so the length is pinned
        // per key rather than in general.
        assert_eq!(info.address.len(), 1666);
        assert!(parse_address(&info.address).valid);
        assert!(!parse_address("rand1nope").valid);
        assert_eq!(Wallet::from_hex(&info.spend_key).unwrap().address.to_string(), info.address);
        assert_eq!(spend_key_from_input(&info.key_file).unwrap(), info.spend_key);
        assert_eq!(spend_key_from_input(&format!("0x{}", info.spend_key.to_uppercase())).unwrap(), info.spend_key);
        assert!(spend_key_from_input("zz").is_err());
        // The viewing key is what randscan derives from the same spend key.
        let nk = randprotocol_zkvm::notes::hash(randprotocol_zkvm::notes::domain::NK, &w.sk.0);
        assert_eq!(info.viewing_key, word8_to_hex(&nk));
    }

    fn sealed_row(sender: &Wallet, to: &Wallet, amount: u64, index: u64) -> (CommitmentRow, TxKey) {
        let note = Note::new(to.vk.pk(), sender.vk.pk(), amount, 0, 3);
        let key = TxKey::random();
        let env = seal_note(&sender.vk, &to.address, &note, &key).unwrap();
        let row = CommitmentRow {
            index,
            cm: word8_to_hex(&note.commitment()),
            height: 9,
            envelope: EnvelopeHex {
                kem_ct: hex::encode(&env.kem_ct),
                to_receiver: hex::encode(&env.to_receiver),
                to_sender: hex::encode(&env.to_sender),
                body: hex::encode(&env.body),
            },
        };
        (row, key)
    }

    #[test]
    fn scan_page_finds_received_and_sent_and_ignores_strangers() {
        let alice = wallet(1);
        let bob = wallet(2);
        let carol = wallet(3);
        let (r1, key1) = sealed_row(&alice, &bob, 1_500_000_000, 10);
        let (r2, _) = sealed_row(&carol, &alice, 7, 11);
        let (r3, _) = sealed_row(&carol, &bob, 9, 12);
        let rows = vec![r1, r2, r3];

        let bob_scan = scan_page(&bob, &rows).unwrap();
        assert_eq!(bob_scan.received.len(), 2);
        assert_eq!(bob_scan.sent.len(), 0);
        assert_eq!(bob_scan.received[0].amount, "1500000000");
        assert_eq!(bob_scan.received[0].index, 10);
        assert_eq!(bob_scan.received[0].from, word8_to_hex(&alice.vk.pk()));
        assert_eq!(bob_scan.next_index, 13);
        assert!(bob_scan.received.iter().all(|n| n.is_spendable()));

        let alice_scan = scan_page(&alice, &rows).unwrap();
        assert_eq!(alice_scan.received.len(), 1);
        assert_eq!(alice_scan.received[0].amount, "7");
        assert_eq!(alice_scan.sent.len(), 1);
        assert_eq!(alice_scan.sent[0].to_pk, word8_to_hex(&bob.vk.pk()));

        // The per-transaction key opens exactly that payment.
        let opened = open_with_tx_key(&rows[0].cm, &rows[0].envelope, &hex::encode(key1.0)).unwrap().unwrap();
        assert_eq!(opened["amount"], "1500000000");
        assert!(open_with_tx_key(&rows[1].cm, &rows[1].envelope, &hex::encode(key1.0)).unwrap().is_none());
    }

    /// [`sealed_row`] for a note whose creator (`from`) is chosen by the caller: `sealer`'s
    /// viewing key seals it, which is all the sender part opening says.
    fn sealed_row_from(sealer: &Wallet, to: &Wallet, from: Word8, amount: u64, index: u64, memo: &str) -> CommitmentRow {
        let note = Note::new(to.vk.pk(), from, amount, 0, 3);
        let env = seal_note_as(EnvelopeFormat::Memo, &sealer.vk, &to.address, &note, &TxKey::random(), memo).unwrap();
        CommitmentRow {
            index,
            cm: word8_to_hex(&note.commitment()),
            height: 9,
            envelope: EnvelopeHex {
                kem_ct: hex::encode(&env.kem_ct),
                to_receiver: hex::encode(&env.to_receiver),
                to_sender: hex::encode(&env.to_sender),
                body: hex::encode(&env.body),
            },
        }
    }

    /// VK-751: a holder of the victim's viewing key seals a note of its own under it. The note's
    /// creator is the planter (the guest commits `from = pk_self` for whoever spends), so the
    /// victim's scan must not file the planter's payee, amount and memo as a payment it sent.
    #[test]
    fn scan_page_does_not_file_a_note_planted_under_the_viewing_key_as_sent() {
        let victim = wallet(1);
        let planter = wallet(2);
        let payee = wallet(3);
        // Everything the planter needs of the victim is the viewing key: a wallet with the
        // victim's `vk` seals exactly as the victim's own would.
        let planted = sealed_row_from(&victim, &payee, planter.vk.pk(), 123_456_789, 10, "invoice 42");
        let real = sealed_row_from(&victim, &payee, victim.vk.pk(), 5, 11, "rent");
        let scan = scan_page(&victim, &[planted, real]).unwrap();
        assert_eq!(scan.sent.len(), 1, "exactly the victim's own payment is sent");
        assert_eq!((scan.sent[0].index, scan.sent[0].amount.as_str(), scan.sent[0].memo.as_deref()), (11, "5", Some("rent")));
        assert_eq!(scan.sent[0].from, word8_to_hex(&victim.vk.pk()));
        assert!(scan.sent_unverified.is_empty());
        assert_eq!(scan.next_index, 12, "the cursor still passes the planted leaf");
        // The payee is unaffected: both notes are its own, whoever created them.
        assert_eq!(scan_page(&payee, &[sealed_row_from(&victim, &payee, planter.vk.pk(), 1, 10, "")]).unwrap().received.len(), 1);
    }

    /// VK-751: a chain-fixed creator (a relayed deposit, a mint, a program or perp payout) under
    /// this wallet's key is reported apart — never in `sent` — and any other creator is dropped.
    #[test]
    fn scan_page_reports_a_chain_fixed_creator_apart_and_never_as_sent() {
        let relayer = wallet(1);
        let payee = wallet(2);
        let rows: Vec<CommitmentRow> = FIXED_CREATORS
            .iter()
            .enumerate()
            .map(|(i, from)| sealed_row_from(&relayer, &payee, *from, 7 + i as u64, 20 + i as u64, ""))
            .chain(std::iter::once(sealed_row_from(&relayer, &payee, [9; 8], 1, 30, "")))
            .collect();
        let scan = scan_page(&relayer, &rows).unwrap();
        assert!(scan.sent.is_empty(), "none is a payment this wallet is known to have sent");
        assert_eq!(scan.sent_unverified.iter().map(|s| s.index).collect::<Vec<_>>(), vec![20, 21, 22, 23]);
        for (row, from) in scan.sent_unverified.iter().zip(FIXED_CREATORS.iter()) {
            assert_eq!(row.from, word8_to_hex(from));
        }
        // The tags are the chain's, readable in a hex dump.
        assert_eq!(&word8_to_hex(&FIXED_CREATORS[1])[..16], hex::encode(b"rpl-mint"));
        assert_eq!(&word8_to_hex(&FIXED_CREATORS[2])[..16], hex::encode(b"rpl2-pay"));
        assert_eq!(&word8_to_hex(&FIXED_CREATORS[3])[..16], hex::encode(b"rpl3-pay"));
    }

    #[test]
    fn selection_is_largest_first_and_at_most_two() {
        let w = wallet(4);
        let mk = |index: u64, amount: u64| {
            let note = Note::new(w.vk.pk(), w.vk.pk(), amount, 0, 1);
            owned_note(&w, index, 1, note.commitment(), note)
        };
        let notes = vec![mk(0, 5), mk(1, 50), mk(2, 20), mk(3, 0)];
        let s = select_inputs(&notes, 0, 60).unwrap();
        assert_eq!(s.chosen.iter().map(|n| n.index).collect::<Vec<_>>(), vec![1, 2]);
        assert_eq!(s.change, "10");
        let s = select_inputs(&notes, 0, 40).unwrap();
        assert_eq!(s.chosen.len(), 1);
        assert!(select_inputs(&notes, 0, 72).unwrap_err().contains("consolidate"));
        assert!(select_inputs(&notes, 0, 100).unwrap_err().contains("insufficient"));
        let mut held = notes.clone();
        held[1].pending = Some(3);
        // With the 50 held back only 25 units remain: not enough at all, so the error is
        // "insufficient" rather than "consolidate".
        assert!(select_inputs(&held, 0, 60).unwrap_err().contains("insufficient"));
        assert_eq!(select_inputs(&held, 0, 25).unwrap().chosen.len(), 2);
        assert!(pending_cleared(&held[1], 3 + TIME_WINDOW + 1));
        assert!(!pending_cleared(&held[1], 3 + TIME_WINDOW));
    }

    #[test]
    fn plan_transfer_selects_inputs_and_computes_change() {
        let notes = vec![owned(0, 0, 5_000_000_000), owned(1, 0, 2_000_000_000)];
        let plan = plan_transfer(&notes, 0, 1_000_000_000, gas::BUNDLE_BASE).unwrap();
        // The largest note alone covers amount + fee, so only one input is chosen.
        assert_eq!(plan.inputs.iter().map(|n| n.index).collect::<Vec<_>>(), vec![0]);
        assert_eq!(plan.need, (1_000_000_000 + gas::BUNDLE_BASE).to_string());
        assert_eq!(plan.change, (5_000_000_000 - 1_000_000_000 - gas::BUNDLE_BASE).to_string());
        assert_eq!(plan.fee, gas::BUNDLE_BASE.to_string());
        assert_eq!(plan.proofs, 1);
    }

    #[test]
    fn plan_transfer_exact_amount_has_zero_change() {
        let fee = gas::BUNDLE_BASE;
        let amount = 2_000_000_000u64;
        let notes = vec![owned(0, 0, amount + fee)];
        let plan = plan_transfer(&notes, 0, amount, fee).unwrap();
        assert_eq!(plan.change, "0");
        assert_eq!(plan.inputs.len(), 1);
    }

    /// Chain 14 admits a token transfer. What it still refuses is one that cannot pay its RAND
    /// fee — and the refusal names the fee, not the token.
    #[test]
    fn plan_transfer_admits_a_token_and_names_the_fee_when_it_cannot_be_paid() {
        let notes = vec![owned(0, 1, 10), owned(1, 0, 5_000_000_000)];
        let plan = plan_transfer(&notes, 1, 5, gas::BUNDLE_BASE).unwrap();
        assert_eq!(plan.inputs.iter().map(|n| n.index).collect::<Vec<_>>(), vec![0]);
        assert_eq!(plan.fee_inputs.iter().map(|n| n.index).collect::<Vec<_>>(), vec![1]);
        assert_eq!(plan.need, "5", "a token group's need is the amount; the fee is the other group's");
        assert_eq!(plan.change, "5");
        assert_eq!(plan.fee_change, (5_000_000_000u64 - gas::BUNDLE_BASE).to_string());
        assert_eq!(plan.proofs, 1);

        assert_eq!(plan_transfer(&[owned(0, 1, 10)], 1, 5, gas::BUNDLE_BASE).unwrap_err(), NO_SPENDABLE_RAND);
    }

    #[test]
    fn plan_transfer_refuses_zero_amount() {
        let err = plan_transfer(&[], 0, 0, gas::BUNDLE_BASE).unwrap_err();
        assert_eq!(err, "amount must be greater than zero");
    }

    #[test]
    fn plan_transfer_refuses_fee_below_the_bundle_floor() {
        let err = plan_transfer(&[], 0, 1, gas::BUNDLE_BASE - 1).unwrap_err();
        assert!(err.contains("RAND"), "{err}");
        assert!(err.contains("0.001"), "{err}");
    }

    #[test]
    fn plan_transfer_amount_plus_fee_overflow_is_an_error_not_a_panic() {
        let err = plan_transfer(&[], 0, u64::MAX, gas::BUNDLE_BASE).unwrap_err();
        assert!(err.contains("overflow"), "{err}");
    }

    #[test]
    fn plan_transfer_insufficient_balance_still_says_rand() {
        let notes = vec![owned(0, 0, 100)];
        let err = plan_transfer(&notes, 0, 1_000_000_000, gas::BUNDLE_BASE).unwrap_err();
        assert!(err.contains("insufficient"), "{err}");
        assert!(err.contains("RAND"), "{err}");
    }

    #[test]
    fn plan_transfer_three_notes_whose_two_largest_do_not_cover_says_consolidate() {
        let notes = vec![owned(0, 0, 1_000_000_000), owned(1, 0, 1_000_000_000), owned(2, 0, 1_000_000_000)];
        // Total (3 RAND) covers amount + fee, but the two largest (2 RAND) alone do not.
        let err = plan_transfer(&notes, 0, 2_000_000_000, gas::BUNDLE_BASE).unwrap_err();
        assert!(err.contains("consolidate"), "{err}");
    }

    #[test]
    fn max_sendable_with_two_notes() {
        let notes = vec![owned(0, 0, 5_000_000_000), owned(1, 0, 3_000_000_000)];
        let r = max_sendable(&notes, 0, gas::BUNDLE_BASE).unwrap();
        assert_eq!(r.amount, (8_000_000_000u64 - gas::BUNDLE_BASE).to_string());
        assert_eq!(r.fee, gas::BUNDLE_BASE.to_string());
        assert_eq!(r.inputs, 2);
    }

    #[test]
    fn max_sendable_with_one_note() {
        let notes = vec![owned(0, 0, 5_000_000_000)];
        let r = max_sendable(&notes, 0, gas::BUNDLE_BASE).unwrap();
        assert_eq!(r.amount, (5_000_000_000u64 - gas::BUNDLE_BASE).to_string());
        assert_eq!(r.inputs, 1);
    }

    #[test]
    fn max_sendable_with_five_notes_uses_the_two_largest() {
        let notes: Vec<OwnedNote> = (0..5).map(|i| owned(i, 0, (i + 1) * 1_000_000_000)).collect();
        // Amounts 1..5 RAND; the two largest are 4 and 5 RAND.
        let r = max_sendable(&notes, 0, gas::BUNDLE_BASE).unwrap();
        assert_eq!(r.amount, (9_000_000_000u64 - gas::BUNDLE_BASE).to_string());
        assert_eq!(r.inputs, 2);
    }

    #[test]
    fn max_sendable_ignores_spent_and_pending_notes() {
        let mut notes = vec![owned(0, 0, 5_000_000_000), owned(1, 0, 4_000_000_000), owned(2, 0, 3_000_000_000)];
        notes[0].spent = true;
        notes[1].pending = Some(3);
        let r = max_sendable(&notes, 0, gas::BUNDLE_BASE).unwrap();
        // Only the 3 RAND note is still spendable.
        assert_eq!(r.amount, (3_000_000_000u64 - gas::BUNDLE_BASE).to_string());
        assert_eq!(r.inputs, 1);
    }

    #[test]
    fn max_sendable_below_the_fee_floors_at_zero_not_an_error() {
        let notes = vec![owned(0, 0, 100)];
        let r = max_sendable(&notes, 0, gas::BUNDLE_BASE).unwrap();
        assert_eq!(r.amount, "0");
    }

    /// A token's max is its two largest notes, with no fee subtracted (the fee is RAND) — and
    /// `"0"` plus a `reason` when the RAND fee cannot be paid at all.
    #[test]
    fn max_sendable_for_a_token_does_not_subtract_the_rand_fee() {
        let notes = vec![owned(0, 1, 500), owned(1, 1, 300), owned(2, 1, 100), owned(3, 0, 5_000_000_000)];
        let r = max_sendable(&notes, 1, gas::BUNDLE_BASE).unwrap();
        assert_eq!(r.amount, "800", "the two largest token notes, whole");
        assert_eq!(r.inputs, 2);
        assert_eq!(r.fee_inputs, 1);
        assert!(r.reason.is_none());

        let r = max_sendable(&notes[..3], 1, gas::BUNDLE_BASE).unwrap();
        assert_eq!(r.amount, "0");
        assert_eq!(r.inputs, 0);
        assert_eq!(r.reason.as_deref(), Some(NO_SPENDABLE_RAND));

        // A RAND max is unchanged: the two largest, minus the fee, and no reason.
        let r = max_sendable(&notes, 0, gas::BUNDLE_BASE).unwrap();
        assert_eq!(r.amount, (5_000_000_000u64 - gas::BUNDLE_BASE).to_string());
        assert_eq!(r.fee_inputs, 0);
        assert!(r.reason.is_none());
    }

    // ------------------------------------------------------------------ the two-bundle burn

    /// A burn selects both of its bundle's groups against one note list, and each sees only its
    /// own asset: slots 0-1 take notes of the token covering `amount` (which the bundle burns) and
    /// slots 2-3 take RAND notes covering `fee`. Mirrors `Plan::select` with
    /// `Spend { asset, to: None, fee, burn_a: amount, burn_r: 0 }`.
    #[test]
    fn plan_burn_picks_fee_notes_separately() {
        let notes = vec![
            owned(0, 1, 500),               // asset 1
            owned(1, 0, 5_000_000_000),     // RAND
            owned(2, 1, 300),               // asset 1
            owned(3, 0, 2_000_000_000),     // RAND
            owned(4, 2, 9_999),             // another asset entirely
        ];
        let plan = plan_burn(&notes, 1, 600, gas::BRIDGE_BURN_FEE).unwrap();
        // Largest-first within each asset: 500 then 300 covers 600; the 5 RAND note alone covers
        // the fee.
        assert_eq!(plan.inputs.iter().map(|n| n.index).collect::<Vec<_>>(), vec![0, 2]);
        assert_eq!(plan.fee_inputs.iter().map(|n| n.index).collect::<Vec<_>>(), vec![1]);
        assert!(plan.inputs.iter().all(|n| n.asset == 1), "the asset bundle holds only asset 1");
        assert!(plan.fee_inputs.iter().all(|n| n.asset == 0), "the fee bundle holds only RAND");
        assert_eq!(plan.change, "200", "800 of asset 1 chosen, 600 burned");
        assert_eq!(plan.need, "600", "the token group's need is what the burn destroys");
        assert_eq!(plan.fee_change, (5_000_000_000u64 - gas::BRIDGE_BURN_FEE).to_string());
        assert_eq!(plan.fee, gas::BRIDGE_BURN_FEE.to_string());
        assert_eq!(plan.proofs, 1, "one hidden-asset bundle, one proof");
    }

    /// A wallet can hold plenty of the token and still not be able to burn it: the fee is always
    /// RAND, from slots 2-3 of the same proof. The refusal has to say which of the two is missing.
    #[test]
    fn plan_burn_without_rand_for_fee_says_so() {
        let notes = vec![owned(0, 1, 5_000)];
        // No RAND at all: upstream's own sentence, which names the fee and RAND.
        let err = plan_burn(&notes, 1, 400, gas::BRIDGE_BURN_FEE).unwrap_err();
        assert_eq!(err, NO_SPENDABLE_RAND);
        assert!(err.contains("RAND") && err.contains("fee"), "{err}");

        // Some RAND, but not enough: the selection's own message, labelled as the fee's.
        let thin = vec![owned(0, 1, 5_000), owned(1, 0, 5)];
        let err = plan_burn(&thin, 1, 400, gas::BRIDGE_BURN_FEE).unwrap_err();
        assert!(err.starts_with("the RAND fee: "), "{err}");
        assert!(err.contains("insufficient"), "{err}");

        // And RAND held by a pending submission says "wait", not "go and get some".
        let mut held = vec![owned(0, 1, 5_000), owned(1, 0, 5_000_000_000)];
        held[1].pending = Some(3);
        let err = plan_burn(&held, 1, 400, gas::BRIDGE_BURN_FEE).unwrap_err();
        assert!(err.contains("held by a pending submission"), "{err}");
        assert!(err.contains("5 RAND"), "{err}");
    }

    #[test]
    fn plan_burn_refuses_asset_zero() {
        let notes = vec![owned(0, 0, 5_000_000_000)];
        let err = plan_burn(&notes, 0, 400, gas::BRIDGE_BURN_FEE).unwrap_err();
        assert_eq!(err, RAND_NOT_BRIDGED);
        assert!(err.contains("RAND"), "{err}");
        assert!(err.contains("not a bridged asset"), "{err}");
    }

    #[test]
    fn plan_burn_refuses_zero_amount_and_an_underpaying_fee() {
        let notes = vec![owned(0, 1, 500), owned(1, 0, 5_000_000_000)];
        assert_eq!(plan_burn(&notes, 1, 0, gas::BRIDGE_BURN_FEE).unwrap_err(), "a burn of zero moves nothing");
        let err = plan_burn(&notes, 1, 400, gas::BRIDGE_BURN_FEE - 1).unwrap_err();
        assert!(err.contains("RAND"), "{err}");
        assert!(err.contains("0.01"), "{err}");
    }

    /// The asset side gets `plan_transfer`'s own consolidate-first refusal, named with the asset
    /// it was selecting for — a bundle spends two notes, so no amount of dust adds up to a third.
    #[test]
    fn plan_burn_three_asset_notes_whose_two_largest_do_not_cover_says_consolidate() {
        let notes = vec![owned(0, 1, 100), owned(1, 1, 100), owned(2, 1, 100), owned(3, 0, 5_000_000_000)];
        let err = plan_burn(&notes, 1, 250, gas::BRIDGE_BURN_FEE).unwrap_err();
        assert!(err.contains("consolidate"), "{err}");
        assert!(err.contains("asset 1"), "{err}");
    }

    /// The shape the ledger checks, without paying for a proof: ONE bundle whose slots 0–1 hold
    /// the token and burn exactly `amount` of it (`burn_a == amount`, `burn_asset == asset`),
    /// whose slots 2–3 hold RAND and pay at least `BRIDGE_BURN_FEE` (`burn_r == 0`). Plus
    /// `check_bundle`'s own rule — all four nullifiers and all four commitments pairwise distinct —
    /// and the fact that a burn addresses no note to anybody else.
    #[test]
    fn a_burn_has_the_ledger_shape() {
        let req: BurnRequest = serde_json::from_value(fixture_burn_request("test").unwrap()).unwrap();
        let amount: u64 = req.amount.parse().unwrap();
        let (w, b) = burn_unproven(&req).unwrap();
        let bundle = b.tx.bundle.as_ref().expect("a burn carries a bundle");

        assert_eq!(b.proofs, 1, "chain 14 proves a burn once");
        assert_eq!(bundle.burn_a, amount, "a burn destroys exactly what the outbound message sends");
        assert_eq!(bundle.burn_r, 0, "a token burn never burns RAND");
        assert_eq!(bundle.burn_asset, req.asset, "a burn is a public boundary, so it names its asset");
        assert!(bundle.fee >= gas::BRIDGE_BURN_FEE, "{} < {}", bundle.fee, gas::BRIDGE_BURN_FEE);
        assert_eq!(bundle.fee, req.fee.parse::<u64>().unwrap());
        assert_eq!(u64::from(bundle.time), req.anchor_height);

        // `check_bundle`: four distinct nullifiers, four distinct commitments, dummies included.
        for i in 0..BUNDLE_SLOTS {
            for j in (i + 1)..BUNDLE_SLOTS {
                assert_ne!(bundle.nullifiers[i], bundle.nullifiers[j], "nullifiers {i} and {j} collide");
                assert_ne!(bundle.commitments[i], bundle.commitments[j], "commitments {i} and {j} collide");
            }
        }

        // A burn pays nobody inside the pool: slot 0 pays nobody, slots 1 and 2 are this wallet's
        // change in the two assets, slot 3 is a dummy. Exactly two of the four open for the sender.
        assert_eq!(b.prepared.change_a, FIXTURE_TOKEN_HELD - amount);
        assert_eq!(b.prepared.change_r, 3 * UNITS_PER_RAND - bundle.fee);
        assert_eq!(b.to[..12], [0u8; 12], "an EVM recipient is left-padded");
        assert_eq!(b.relayer_fee, req.relayer_fee.parse::<u64>().unwrap());
        assert!(b.relayer_fee <= amount, "the relayer fee is a portion of the amount");
        assert_eq!(b.spent_indices, vec![0, 1], "the token group's inputs first, then the RAND group's");

        let rows: Vec<CommitmentRow> = (0..BUNDLE_SLOTS)
            .map(|k| CommitmentRow {
                index: k as u64,
                cm: word8_to_hex(&bundle.commitments[k]),
                height: 41,
                envelope: EnvelopeHex {
                    kem_ct: hex::encode(&bundle.envelopes[k].kem_ct),
                    to_receiver: hex::encode(&bundle.envelopes[k].to_receiver),
                    to_sender: hex::encode(&bundle.envelopes[k].to_sender),
                    body: hex::encode(&bundle.envelopes[k].body),
                },
            })
            .collect();
        let scan = scan_page(&w, &rows).unwrap();
        assert_eq!(scan.received.len(), 2, "only the two change notes come back to this wallet");
        assert_eq!(scan.received.iter().filter(|n| n.asset == req.asset).count(), 1);
        assert_eq!(scan.received.iter().filter(|n| n.asset == 0).count(), 1);
        assert!(scan.sent.is_empty(), "a burn addresses no note to anybody else");
    }

    /// Chain 13's `Action::BridgeBurn` carried the burning bundle inside it (`asset_bundle`) and
    /// the transaction's own bundle paid the fee. Chain 14 has neither: there is exactly one
    /// bundle, it is the transaction's own, and the action is the five plain words plus `token`.
    #[test]
    fn a_burn_carries_one_bundle_and_an_action_of_plain_words() {
        let req: BurnRequest = serde_json::from_value(fixture_burn_request("test").unwrap()).unwrap();
        let amount: u64 = req.amount.parse().unwrap();
        let (_w, b) = burn_unproven(&req).unwrap();

        assert_eq!(b.tx.chain_id, TEST_CHAIN_ID);
        let bundle = b.tx.bundle.as_ref().expect("a burn carries a bundle");
        assert_eq!(bundle.nullifiers.len(), BUNDLE_SLOTS, "four nullifiers, not two bundles' worth");
        assert!(bundle.proof.is_empty(), "the proof is made after the transaction exists, over its binding");

        let Action::BridgeBurn { asset, amount: act_amount, relayer_fee, to_chain, token, to } = &b.tx.action else {
            panic!("a bridge burn")
        };
        assert_eq!(*asset, req.asset);
        assert_eq!(*act_amount, amount, "the action's amount is the bundle's burn_a word");
        assert_eq!(*act_amount, bundle.burn_a);
        assert_eq!(*relayer_fee, req.relayer_fee.parse::<u64>().unwrap());
        assert_eq!(*to_chain, req.to_chain);
        assert_eq!(hex::encode(token), req.token, "`token` is plain bytes, carried through unchanged");
        assert_eq!(hex::encode(to), req.to, "`to` is plain bytes, carried through unchanged");
    }

    /// `to` and `token` keep the byte order they were written in, pinned on values that can tell.
    ///
    /// A value whose every four-byte group is uniform — the old fixture's twelve `0x00` then twenty
    /// `0x11` — is *invariant under a per-word byte reversal*: it round-trips identically whether or
    /// not something between the hex string and the action permutes bytes within a four-byte word,
    /// which is the class of mistake a refactor through a word-oriented decoder (`word8_from_hex`)
    /// would introduce. Only an asymmetric value can fail, so both assertions here use one.
    #[test]
    fn to_and_token_keep_their_byte_order_through_parsing_and_into_the_action() {
        let mut want = [0u8; 32];
        want[12..].copy_from_slice(&[
            0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e, 0x0f, 0x10, 0x11,
            0x12, 0x13, 0x14,
        ]);
        let hexed = "0000000000000000000000000102030405060708090a0b0c0d0e0f1011121314";
        assert_eq!(hexed.len(), 64);
        assert_eq!(parse_bytes32(hexed, "to").unwrap(), want, "the bytes come out in the order they were written");
        // The same string `0x`-prefixed and upper-cased is the same bytes, still in order.
        assert_eq!(
            parse_bytes32("0x0000000000000000000000000102030405060708090A0B0C0D0E0F1011121314", "to").unwrap(),
            want,
            "a 0x prefix and upper case are cosmetic"
        );

        // And the order survives all the way onto the action the chain reads — for both fields.
        let mut req = fixture_burn_request("test").unwrap();
        req["to"] = json!(hexed);
        let req: BurnRequest = serde_json::from_value(req).unwrap();
        let (_w, b) = burn_unproven(&req).unwrap();
        assert_eq!(b.to, want, "no re-ordering between the request and the build");
        assert_eq!(b.token, FIXTURE_BURN_TOKEN, "nor for the coin being redeemed");
        let Action::BridgeBurn { to, token, .. } = &b.tx.action else { panic!("a bridge burn") };
        assert_eq!(*to, want, "nor between the build and the action");
        assert_eq!(to[12], 0x01, "the recipient's first byte, not its word's last");
        assert_eq!(to[31], 0x14, "the recipient's last byte, not its word's first");
        assert_eq!(*token, FIXTURE_BURN_TOKEN);
        assert_eq!(token[0], 0x22, "the coin's first byte, not its word's last");
        assert_eq!(token[31], 0x12, "the coin's last byte, not its word's first");
    }

    /// `prove_burn`'s refusals before anything is built, in `submit_burn`'s own order and words.
    #[test]
    fn prove_burn_refuses_what_could_never_be_admitted_before_building_anything() {
        let base: Value = fixture_burn_request("test").unwrap();
        let attempt = |patch: Value| -> String {
            let mut req = base.clone();
            for (k, v) in patch.as_object().unwrap() {
                req[k] = v.clone();
            }
            let req: BurnRequest = serde_json::from_value(req).unwrap();
            match burn_unproven(&req) {
                Ok(_) => panic!("{patch} should have been refused"),
                Err(e) => e,
            }
        };
        assert_eq!(attempt(json!({ "asset": 0 })), RAND_NOT_BRIDGED);
        assert_eq!(attempt(json!({ "amount": "0" })), "a burn of zero moves nothing");
        let err = attempt(json!({ "relayer_fee": "401" }));
        assert!(err.contains("more than the 400"), "{err}");
        let err = attempt(json!({ "fee": (gas::BRIDGE_BURN_FEE - 1).to_string() }));
        assert!(err.contains("below the bridge burn floor"), "{err}");
        // `to` is plain bytes, never a Word8: a short or non-hex value is refused outright.
        assert!(attempt(json!({ "to": "1122" })).contains("32 bytes"));
        assert!(attempt(json!({ "to": "zz" })).contains("not hex"));
        // A RAND note cannot fund the asset bundle, nor the reverse: the fixture's two inputs
        // swapped over are both refused.
        let swapped = json!({ "inputs": base["fee_inputs"].clone(), "fee_inputs": base["inputs"].clone() });
        assert!(attempt(swapped).contains("holds asset 0, but this group spends asset 1"));
        // `token` is parsed exactly as `to` is, and refused exactly as strictly.
        assert!(attempt(json!({ "token": "1122" })).contains("token must be 32 bytes"));
        assert!(attempt(json!({ "token": "zz" })).contains("token is not hex"));
    }

    /// The fixture is a request `prove_burn` would accept, and `dispatch` carries both new methods
    /// end to end.
    #[test]
    fn dispatch_plan_burn_and_fixture_burn_request_round_trip_json() {
        let notes = json!([
            { "index": 0, "note": "", "cm": "", "nf": "", "amount": "500", "asset": 1,
              "time": 1, "from": "", "height": 1, "spent": false, "pending": null },
            { "index": 1, "note": "", "cm": "", "nf": "", "amount": "5000000000", "asset": 0,
              "time": 1, "from": "", "height": 1, "spent": false, "pending": null },
        ]);
        // `fee` omitted: the chain's own floor, which `version` also reports.
        let params = json!({ "notes": notes, "asset": 1, "amount": "400" });
        let v: Value = serde_json::from_str(&call("plan_burn", &params.to_string())).unwrap();
        assert_eq!(v["ok"], true, "{v}");
        assert_eq!(v["value"]["proofs"], 1, "chain 14 proves a burn once");
        assert_eq!(v["value"]["fee"], gas::BRIDGE_BURN_FEE.to_string());
        assert_eq!(v["value"]["need"], "400", "the token group must cover what is burned");
        assert_eq!(v["value"]["change"], "100");
        assert_eq!(v["value"]["fee_change"], (5_000_000_000u64 - gas::BRIDGE_BURN_FEE).to_string());
        assert_eq!(v["value"]["inputs"][0]["index"], 0);
        assert_eq!(v["value"]["fee_inputs"][0]["index"], 1);

        // An explicit fee, as a decimal string; a bare JSON number is refused like every amount.
        let params = json!({ "notes": notes, "asset": 1, "amount": "400", "fee": "20000000" });
        let v: Value = serde_json::from_str(&call("plan_burn", &params.to_string())).unwrap();
        assert_eq!(v["value"]["fee"], "20000000");
        let params = json!({ "notes": notes, "asset": 1, "amount": "400", "fee": 20_000_000u64 });
        let v: Value = serde_json::from_str(&call("plan_burn", &params.to_string())).unwrap();
        assert_eq!(v["ok"], false);
        assert!(v["error"].as_str().unwrap().contains("decimal strings"), "{v}");

        // asset 0 through the JSON door too.
        let params = json!({ "notes": notes, "asset": 0, "amount": "400" });
        let v: Value = serde_json::from_str(&call("plan_burn", &params.to_string())).unwrap();
        assert_eq!(v["ok"], false);
        assert_eq!(v["error"], RAND_NOT_BRIDGED);

        let v: Value = serde_json::from_str(&call("fixture_burn_request", "{}")).unwrap();
        assert_eq!(v["ok"], true, "{v}");
        let req = &v["value"];
        assert_eq!(req["asset"], 1);
        assert_eq!(req["to_chain"], 2);
        assert_eq!(req["to"].as_str().unwrap().len(), 64);
        assert_eq!(req["token"].as_str().unwrap().len(), 64, "chain 14 names the coin being redeemed");
        assert_eq!(req["fee"], gas::BRIDGE_BURN_FEE.to_string());
        assert_eq!(req["inputs"][0]["note"]["asset"], 1);
        assert_eq!(req["fee_inputs"][0]["note"]["asset"], 0);
        assert_eq!(req["inputs"][0]["path"].as_array().unwrap().len(), DEPTH);
        // And it deserializes as the request `prove_burn` takes.
        let _: BurnRequest = serde_json::from_value(req.clone()).unwrap();
    }

    #[test]
    fn version_reports_prover_wire_1() {
        let v: Value = serde_json::from_str(&call("version", "{}")).unwrap();
        assert_eq!(v["value"]["prover_wire"], 1);
        assert_eq!(v["value"]["prover_wire"], randprotocol_prover::wire::WIRE_VERSION);
    }

    #[test]
    fn version_reports_bundle_and_rpl_constants() {
        let v = constants();
        assert_eq!(v["bundle_inputs"], 2);
        assert!(v["bundle_inputs"].is_number());
        assert_eq!(v["bundle_base_fee"], gas::BUNDLE_BASE.to_string());
        assert!(v["bundle_base_fee"].is_string());
        assert_eq!(v["rpl_transfer"], true, "chain 14 admits a shielded transfer of any asset");
        assert!(v["rpl_transfer"].is_boolean());
        assert_eq!(v["bridge_burn"], true);
        assert!(v["bridge_burn"].is_boolean());
        // An amount, so a string, like every other amount this crate reports.
        assert_eq!(v["bridge_burn_fee"], gas::BRIDGE_BURN_FEE.to_string());
        assert!(v["bridge_burn_fee"].is_string());
    }

    /// What upstream's `BRIDGE_BURN_FEE` is today (`core/vendor/fullnode/crates/
    /// randprotocol-core/src/gas.rs`, pinned by that crate's own test): ten bundle bases,
    /// 0.01 RAND. A change here means upstream moved the bridge's charge.
    #[test]
    fn bridge_burn_fee_is_the_documented_value() {
        assert_eq!(gas::BRIDGE_BURN_FEE, 10 * gas::BUNDLE_BASE);
        assert_eq!(gas::BRIDGE_BURN_FEE, 10_000_000);
    }

    /// This is what upstream's `BUNDLE_BASE` actually is today (`core/vendor/fullnode/crates/
    /// randprotocol-core/src/gas.rs`); a change here means upstream moved the floor.
    #[test]
    fn bundle_base_fee_is_the_documented_value() {
        assert_eq!(gas::BUNDLE_BASE, 1_000_000);
    }

    #[test]
    fn dispatch_plan_transfer_and_max_sendable_round_trip_json() {
        let notes = json!([{
            "index": 0, "note": "", "cm": "", "nf": "", "amount": "5000000000", "asset": 0,
            "time": 1, "from": "", "height": 1, "spent": false, "pending": null,
        }]);
        let params = json!({ "notes": notes, "amount": "1000000000", "fee": gas::BUNDLE_BASE.to_string() });
        let v: Value = serde_json::from_str(&call("plan_transfer", &params.to_string())).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["value"]["proofs"], 1);
        assert_eq!(v["value"]["need"], (1_000_000_000u64 + gas::BUNDLE_BASE).to_string());
        assert_eq!(v["value"]["change"], (4_000_000_000u64 - gas::BUNDLE_BASE).to_string());

        let params = json!({ "notes": notes, "fee": gas::BUNDLE_BASE.to_string() });
        let v: Value = serde_json::from_str(&call("max_sendable", &params.to_string())).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["value"]["inputs"], 1);
        assert_eq!(v["value"]["amount"], (5_000_000_000u64 - gas::BUNDLE_BASE).to_string());

        // A token transfer through the same door: admitted on chain 14, with the RAND note the
        // wallet already holds paying the fee from slots 2-3.
        let mixed = json!([
            notes[0].clone(),
            { "index": 1, "note": "", "cm": "", "nf": "", "amount": "500", "asset": 1,
              "time": 1, "from": "", "height": 1, "spent": false, "pending": null },
        ]);
        let rpl_params = json!({ "notes": mixed, "asset": 1, "amount": "100", "fee": gas::BUNDLE_BASE.to_string() });
        let v: Value = serde_json::from_str(&call("plan_transfer", &rpl_params.to_string())).unwrap();
        assert_eq!(v["ok"], true, "{v}");
        assert_eq!(v["value"]["inputs"][0]["asset"], 1);
        assert_eq!(v["value"]["fee_inputs"][0]["asset"], 0);
        assert_eq!(v["value"]["change"], "400");
        assert_eq!(v["value"]["fee_change"], (5_000_000_000u64 - gas::BUNDLE_BASE).to_string());
        assert_eq!(v["value"]["proofs"], 1);

        // With no RAND to pay the fee it is refused, before anything is proved.
        let no_rand = json!({ "notes": [mixed[1].clone()], "asset": 1, "amount": "100", "fee": gas::BUNDLE_BASE.to_string() });
        let v: Value = serde_json::from_str(&call("plan_transfer", &no_rand.to_string())).unwrap();
        assert_eq!(v["ok"], false);
        assert_eq!(v["error"], NO_SPENDABLE_RAND);

        for bad_amount in ["1.5", "-1", "abc"] {
            let params = json!({ "notes": notes, "amount": bad_amount, "fee": gas::BUNDLE_BASE.to_string() });
            let v: Value = serde_json::from_str(&call("plan_transfer", &params.to_string())).unwrap();
            assert_eq!(v["ok"], false, "amount {bad_amount:?} should have been refused");
            assert!(v["error"].as_str().unwrap().contains("digits"), "{v}");
        }
    }

    // ---------------------------------------------------------- checked arithmetic (review fix)

    #[test]
    fn select_inputs_note_sum_overflow_is_an_error_not_a_panic() {
        let notes = vec![owned(0, 0, u64::MAX), owned(1, 0, u64::MAX)];
        let err = select_inputs(&notes, 0, 10).unwrap_err();
        assert!(err.contains("overflow"), "{err}");
    }

    #[test]
    fn plan_transfer_note_sum_overflow_is_an_error_not_a_panic() {
        let notes = vec![owned(0, 0, u64::MAX), owned(1, 0, u64::MAX)];
        let err = plan_transfer(&notes, 0, 10, gas::BUNDLE_BASE).unwrap_err();
        assert!(err.contains("overflow"), "{err}");
    }

    #[test]
    fn max_sendable_note_sum_overflow_is_an_error_not_a_panic() {
        let notes = vec![owned(0, 0, u64::MAX), owned(1, 0, u64::MAX)];
        let err = max_sendable(&notes, 0, gas::BUNDLE_BASE).unwrap_err();
        assert!(err.contains("overflow"), "{err}");
    }

    #[test]
    fn checked_sum_helper_overflows_cleanly() {
        assert_eq!(checked_sum([1u64, 2, 3]).unwrap(), 6);
        assert_eq!(checked_sum(std::iter::empty()).unwrap(), 0);
        assert!(checked_sum([u64::MAX, 1]).is_err());
    }

    // -------------------------------------------------- shared spendable-native helper (review fix)

    #[test]
    fn spendable_of_filters_and_sorts_largest_first_stably() {
        let mut notes = vec![owned(0, 0, 1_000_000_000), owned(1, 1, 9_000_000_000), owned(2, 0, 5_000_000_000), owned(3, 0, 5_000_000_000), owned(4, 0, 0)];
        notes[0].spent = true;
        let out: Vec<u64> = spendable_of(&notes, 0).into_iter().map(|n| n.index).collect();
        // note 0 (spent), note 1 (wrong asset) and note 4 (zero amount) are all excluded; the
        // 5-RAND tie (2 and 3) keeps its original relative order.
        assert_eq!(out, vec![2, 3]);
    }

    // ------------------------------------------------------ consistency property (review fix)

    /// `max_sendable`'s answer and `plan_transfer`'s own selection must never disagree: the largest
    /// amount `max_sendable` reports must be exactly the amount `plan_transfer` can still build a
    /// bundle for (one unit more always fails), and both pick the same notes to spend. A dozen
    /// hand-written wallets: single notes at, above and below the fee, equal-amount and tied notes,
    /// five notes, spent/pending notes mixed in, an empty wallet, a balance landing exactly on the
    /// fee, and a real zero-amount note (never spendable).
    #[test]
    fn max_sendable_and_plan_transfer_agree_on_amount_and_notes() {
        let fee = gas::BUNDLE_BASE;
        let cases: Vec<Vec<OwnedNote>> = vec![
            vec![owned(0, 0, 5_000_000_000)],
            vec![owned(0, 0, fee)],
            vec![owned(0, 0, fee / 2)],
            vec![owned(0, 0, 2_000_000_000), owned(1, 0, 2_000_000_000)],
            vec![owned(0, 0, 5_000_000_000), owned(1, 0, 3_000_000_000)],
            (0..5).map(|i| owned(i, 0, (i + 1) * 1_000_000_000)).collect(),
            vec![
                owned(0, 0, 5_000_000_000),
                owned(1, 0, 5_000_000_000),
                owned(2, 0, 1_000_000_000),
                owned(3, 0, 1_000_000_000),
                owned(4, 0, 1_000_000_000),
            ],
            {
                let mut v = vec![
                    owned(0, 0, 10_000_000_000),
                    owned(1, 0, 9_000_000_000),
                    owned(2, 0, 3_000_000_000),
                    owned(3, 0, 2_000_000_000),
                ];
                v[0].spent = true;
                v[1].pending = Some(3);
                v
            },
            vec![],
            vec![owned(0, 0, fee / 2), owned(1, 0, fee / 2)],
            vec![owned(0, 0, 4_000_000_000), owned(1, 0, 4_000_000_000), owned(2, 0, 1_000_000_000)],
            vec![owned(0, 0, 0), owned(1, 0, 5_000_000_000), owned(2, 0, 3_000_000_000)],
        ];
        assert_eq!(cases.len(), 12, "a dozen hand-written wallets, as asked");

        for (i, notes) in cases.iter().enumerate() {
            let max = max_sendable(notes, 0, fee).unwrap();
            let m: u64 = max.amount.parse().unwrap();
            let expected_indices: Vec<u64> = spendable_of(notes, 0).into_iter().take(BUNDLE_INPUTS).map(|n| n.index).collect();

            if m > 0 {
                let plan = plan_transfer(notes, 0, m, fee).unwrap_or_else(|e| panic!("case {i}: plan_transfer(m={m}) should succeed: {e}"));
                // `m` is defined as the candidates' sum minus fee, so spending exactly `m` always
                // leaves zero change — that is what "the max you can send" means.
                assert_eq!(plan.change, "0", "case {i}");
                assert_eq!(
                    plan.inputs.iter().map(|n| n.index).collect::<Vec<_>>(),
                    expected_indices,
                    "case {i}: plan_transfer and max_sendable disagree on which notes to spend"
                );
                assert!(plan_transfer(notes, 0, m + 1, fee).is_err(), "case {i}: one more unit than max_sendable should fail");
            } else {
                assert!(plan_transfer(notes, 0, 1, fee).is_err(), "case {i}: max_sendable says 0, so even amount 1 should fail");
            }
        }
    }

    // --------------------------------------------------- strict asset/amount parsing (review fix)

    #[test]
    fn asset_param_defaults_absent_to_zero_and_rejects_everything_malformed() {
        assert_eq!(asset_param(&json!({})).unwrap(), 0);
        assert_eq!(asset_param(&json!({"asset": 0})).unwrap(), 0);
        assert_eq!(asset_param(&json!({"asset": 1})).unwrap(), 1);
        assert_eq!(asset_param(&json!({"asset": 4294967295u32})).unwrap(), 4294967295);
        // The truncating-cast bug this replaces: 2^32 must be rejected, never silently read as 0.
        assert!(asset_param(&json!({"asset": 4294967296u64})).is_err());
        assert!(asset_param(&json!({"asset": -1})).is_err());
        assert!(asset_param(&json!({"asset": 1.5})).is_err());
        assert!(asset_param(&json!({"asset": "1"})).is_err());
        assert!(asset_param(&json!({"asset": null})).is_err());
        assert!(asset_param(&json!({"asset": true})).is_err());
    }

    #[test]
    fn amount_param_requires_a_strict_ascii_digit_string() {
        let get = |v: Value| amount_param(&json!({ "amount": v }), "amount");
        assert_eq!(get(json!("5")).unwrap(), 5);
        assert_eq!(get(json!("00000000000000000001")).unwrap(), 1, "leading zeros are still digits");
        assert_eq!(get(json!(u64::MAX.to_string())).unwrap(), u64::MAX);
        assert!(get(json!("+5")).is_err(), "no sign");
        assert!(get(json!(" 5")).is_err(), "no leading whitespace");
        assert!(get(json!("5 ")).is_err(), "no trailing whitespace");
        assert!(get(json!("")).is_err(), "empty is not a number");
        assert!(get(json!("18446744073709551616")).is_err(), "u64::MAX + 1 is out of range");
        let err = get(json!(5)).unwrap_err();
        assert!(err.contains("decimal strings"), "{err}");
        assert!(get(json!(5.0)).is_err(), "a JSON number is refused even when integral");
        assert!(get(json!(null)).is_err());
    }

    #[test]
    fn amount_param_rejects_numbers_for_every_amount_field_across_dispatch() {
        // `need` (select_inputs), `amount`/`fee` (plan_transfer), `fee` (max_sendable) and `units`
        // (format_amount) must all refuse a bare JSON number the same way.
        let notes = json!([]);
        let cases = [
            ("select_inputs", json!({ "notes": notes, "need": 5 })),
            ("plan_transfer", json!({ "notes": notes, "amount": 5, "fee": 1 })),
            ("plan_transfer", json!({ "notes": notes, "amount": "5", "fee": 1 })),
            ("max_sendable", json!({ "notes": notes, "fee": 5 })),
            ("format_amount", json!({ "units": 5 })),
        ];
        for (method, params) in cases {
            let v: Value = serde_json::from_str(&call(method, &params.to_string())).unwrap();
            assert_eq!(v["ok"], false, "{method} should refuse a bare number amount: {params}");
            assert!(v["error"].as_str().unwrap().contains("decimal strings"), "{v}");
        }
    }

    #[test]
    fn index_param_accepts_numbers_and_digit_strings_rejects_the_rest() {
        let get = |v: Value| index_param(&json!({ "n": v }), "n");
        assert_eq!(get(json!(0)).unwrap(), 0);
        assert_eq!(get(json!(12345)).unwrap(), 12345);
        assert_eq!(get(json!("12345")).unwrap(), 12345, "a digit string is also accepted, for non-JS callers");
        assert_eq!(get(json!(JS_MAX_SAFE_INTEGER)).unwrap(), JS_MAX_SAFE_INTEGER);
        // A digit string is not bound by 2^53 - 1: it never lost precision to begin with.
        assert_eq!(get(json!(u64::MAX.to_string())).unwrap(), u64::MAX);
        assert!(get(json!(JS_MAX_SAFE_INTEGER + 1)).is_err(), "above 2^53 - 1 as a bare number is refused");
        assert!(get(json!(-1)).is_err(), "negative");
        assert!(get(json!(1.5)).is_err(), "fractional");
        assert!(get(json!("abc")).is_err(), "not digits");
        assert!(get(json!(null)).is_err());
        assert!(get(json!(true)).is_err());
    }

    #[test]
    fn pending_cleared_dispatch_accepts_read_through_as_number_or_digit_string() {
        let note = json!({
            "index": 0, "note": "", "cm": "", "nf": "", "amount": "5", "asset": 0,
            "time": 1, "from": "", "height": 1, "spent": false, "pending": 3,
        });
        // As a bare JSON number — exactly what ui/engine/wallet.js and the extension send today.
        let v: Value = serde_json::from_str(&call("pending_cleared", &json!({ "note": note, "read_through": 999 }).to_string())).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["value"], true);
        // As a digit string too, for a non-JS caller.
        let v: Value =
            serde_json::from_str(&call("pending_cleared", &json!({ "note": note, "read_through": "999" }).to_string())).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["value"], true);

        for bad in [json!(-1), json!(1.5), json!(9_007_199_254_740_992u64), json!("abc"), json!(null)] {
            let v: Value =
                serde_json::from_str(&call("pending_cleared", &json!({ "note": note, "read_through": bad }).to_string())).unwrap();
            assert_eq!(v["ok"], false, "read_through {bad:?} should have been refused");
        }
    }

    #[test]
    fn version_reports_rand_and_wire_names() {
        let v = constants();
        assert_eq!(v["token_symbol"], "RAND");
        assert_eq!(v["rpc_namespace"], RPC_NAMESPACE);
        assert_eq!(v["address_hrp"], ADDRESS_HRP);
        assert_eq!(RPC_NAMESPACE, "rand");
        assert_eq!(ADDRESS_HRP, "rand1");
        // The wire names come from upstream, not from a second literal here.
        assert_eq!(ADDRESS_HRP, randprotocol_core::notes::ADDRESS_PREFIX);
        assert_eq!(v["default_chain_id"], 22);
        assert!(v.get("units_per_rand").is_some());
    }

    #[test]
    fn user_facing_errors_say_rand() {
        let err = select_inputs(&[], 0, 1).unwrap_err().to_string();
        assert!(err.contains("RAND"), "{err}");
    }

    #[test]
    fn json_entry_point_reports_errors_as_json() {
        let v: Value = serde_json::from_str(&call("version", "{}")).unwrap();
        assert_eq!(v["ok"], true);
        assert_eq!(v["value"]["default_chain_id"], 22);
        assert_eq!(v["value"]["bundle_base_fee"], "1000000");
        let v: Value = serde_json::from_str(&call("wallet_info", r#"{"spend_key":"zz"}"#)).unwrap();
        assert_eq!(v["ok"], false);
        let v: Value = serde_json::from_str(&call("nope", "")).unwrap();
        assert!(v["error"].as_str().unwrap().contains("unknown method"));
        let v: Value = serde_json::from_str(&call("format_amount", r#"{"units":"1500000000"}"#)).unwrap();
        assert_eq!(v["value"], "1.5");
        let v: Value = serde_json::from_str(&call("parse_amount", r#"{"text":"0.25"}"#)).unwrap();
        assert_eq!(v["value"], "250000000");
    }

    /// A ledger shaped like chain 18's — bundle guest v3, the auth guest, the `gas` section with
    /// its bundle pin, 1 860-byte envelopes — holding `leaves` in order, its root recorded as an
    /// anchor and its height at `height`. `Ledger::validate` on it is what a chain-18 node runs.
    fn chain18_ledger(exec: &ZkExecutor, leaves: &[Word8], height: u64) -> randprotocol_core::Ledger {
        let mut ledger =
            randprotocol_core::Ledger::new(TEST_CHAIN_ID, ZkExecutor::hc_hidden_bundle_v3(), Default::default(), exec);
        ledger.set_hc_auth(Some(ZkExecutor::hc_auth()));
        ledger.set_envelope_bytes(Some(randprotocol_core::notes::MEMO_ENVELOPE_BYTES));
        let gas: gas::GasConfig = serde_json::from_value(json!({
            "gas_price": "100", "byte_price": "800", "bundle_gas_limit": gas::bundle_gas_limit_pin(), "metering": "circuit",
        }))
        .unwrap();
        ledger.set_gas(Some(gas));
        for cm in leaves {
            ledger.deposit(*cm, exec).unwrap();
        }
        ledger.record_anchor(1);
        ledger.set_height(height);
        ledger.set_timestamp_ms(1_000_000);
        ledger
    }

    /// The whole send path against a real tree, under the fast FRI profile: a proved transfer that
    /// **a chain-18-shaped ledger admits** — split authorisation (bundle guest v3 and the auth
    /// proof), the gas pins, the memo envelope — through `Ledger::validate`, the function every
    /// node runs on a submitted transaction.
    #[test]
    fn prove_transfer_produces_a_transaction_a_split_authorisation_chain_admits() {
        use randprotocol_core::notes::FullTree;
        let alice = wallet(11);
        let bob = wallet(12);
        let exec = ZkExecutor::new(FriProfile::Test);
        let note = Note::new(alice.vk.pk(), [0; 8], 3_000_000_000, 0, 1);
        let leaves = vec![Note::new([1; 8], [0; 8], 1, 0, 1).commitment(), note.commitment()];
        let tree = FullTree::new(leaves.clone(), &exec);
        let root = tree.root();
        let path = tree.path(1).unwrap();
        let owned = owned_note(&alice, 1, 1, note.commitment(), note);
        let v3 = ZkExecutor::hc_hidden_bundle_v3();
        let req = ProveRequest {
            genesis: None,
            spend_key: alice.spend_key_hex(),
            chain_id: TEST_CHAIN_ID,
            to: bob.address.to_string(),
            asset: 0,
            amount: "1000000000".into(),
            fee: gas::BUNDLE_BASE.to_string(),
            anchor_height: 40,
            anchor_root: word8_to_hex(&root),
            inputs: vec![ProveInput { note: owned, path: path.iter().map(word8_to_hex).collect() }],
            fee_inputs: vec![],
            profile: "test".into(),
            memo: "for the lamp".into(),
            // What a chain-18 node answers: `rand_getLimits` and `rand_status`.
            envelope_bytes: Some(1860),
            hc_bundle: Some(word8_to_hex(&v3)),
            hc_auth: Some(word8_to_hex(&ZkExecutor::hc_auth())),
            bundle_gas_limit: Some(gas::bundle_gas_limit_pin()),
        };
        let res = prove_transfer(&req).unwrap();
        assert_eq!(res.change, (3_000_000_000u64 - 1_000_000_000 - gas::BUNDLE_BASE).to_string());
        assert_eq!(res.fee_change, "0", "a RAND transfer's change is `change`, not `fee_change`");
        assert_eq!(res.spent_indices, vec![1]);
        assert_eq!(res.proofs, 1);
        assert_eq!(res.payment_slot, Some(2), "a RAND transfer pays from slots 2-3");
        let tx = Transaction::decode(&hex::decode(&res.tx_hex).unwrap()).unwrap();
        assert_eq!(tx.hash().to_hex(), res.hash);
        // Whole, first: what a chain-18 node does with it.
        let ledger = chain18_ledger(&exec, &leaves, 40);
        assert!(ledger.is_anchor(&root));
        ledger.validate(&tx, &exec).expect("a chain-18-shaped ledger admits the transaction");
        let bundle = tx.bundle.as_ref().unwrap();
        assert_eq!(bundle.anchor, root);
        assert_eq!(bundle.time, 40);
        assert_eq!(bundle.burn_asset, 0);
        // Bob's wallet opens the payment envelope (slot 2); Alice's opens the change (slot 3).
        let rows: Vec<CommitmentRow> = (2..4)
            .map(|i| CommitmentRow {
                index: 100 + i as u64,
                cm: word8_to_hex(&bundle.commitments[i]),
                height: 41,
                envelope: EnvelopeHex {
                    kem_ct: hex::encode(&bundle.envelopes[i].kem_ct),
                    to_receiver: hex::encode(&bundle.envelopes[i].to_receiver),
                    to_sender: hex::encode(&bundle.envelopes[i].to_sender),
                    body: hex::encode(&bundle.envelopes[i].body),
                },
            })
            .collect();
        let bob_scan = scan_page(&bob, &rows).unwrap();
        assert_eq!(bob_scan.received.len(), 1);
        assert_eq!(bob_scan.received[0].amount, "1000000000");
        assert_eq!(bob_scan.received[0].memo.as_deref(), Some("for the lamp"));
        let alice_scan = scan_page(&alice, &rows).unwrap();
        assert_eq!(alice_scan.received.len(), 1);
        assert_eq!(alice_scan.received[0].amount, res.change);
        assert_eq!(alice_scan.sent.len(), 1);

        // Split authorisation, field by field, as the ledger reads it: the bundle carries the
        // commitment to this wallet's `nk` and a fresh salt, the auth proof publishes exactly
        // that commitment and verifies against the auth guest and THIS transaction's binding, and
        // the bundle proof publishes the v3 digest — the one with the commitment folded in.
        let binding = tx.binding(&BindingDomain::ChainId);
        assert_ne!(bundle.auth_commit, [0; 8], "a v3 bundle carries its auth commitment");
        assert_eq!(res.auth_proof_bytes, bundle.auth_proof.len());
        assert!(res.auth_proof_bytes > 0, "and its auth proof");
        assert_eq!(exec.auth_proof_digest(&bundle.auth_proof).unwrap(), bundle.auth_commit);
        assert_eq!(exec.verify_auth(&ZkExecutor::hc_auth(), &bundle.auth_proof, &binding).unwrap(), bundle.auth_commit);
        assert_eq!(exec.auth_gas_limit(&bundle.auth_proof).unwrap(), Some(gas::auth_gas_limit_pin()));
        let recomputed = exec.bundle_digest_v3(&bundle.digest_input());
        assert_eq!(exec.bundle_proof_digest(&v3, &bundle.proof).unwrap(), recomputed);
        assert_ne!(recomputed, exec.bundle_digest(&bundle.digest_input()), "not the v1 digest");
        exec.verify_bundle(&v3, &bundle.proof, &binding).unwrap();
        assert_eq!(exec.bundle_gas_limit(&bundle.proof).unwrap(), Some(gas::bundle_gas_limit_pin()));
        // The same transaction without its auth proof is what a wallet built on the pre-rebase
        // fullnode (`d742a9b`) could at best have sent: refused, by name.
        let mut bare = tx.clone();
        bare.bundle.as_mut().unwrap().auth_proof.clear();
        let refused = format!("{:?}", ledger.validate(&bare, &exec).unwrap_err());
        assert!(refused.contains("AuthMissing"), "{refused}");

        // Through the scalars, which is what a client reads: the key and the commitment that
        // name the payment, on a really-proved transaction.
        assert_eq!(res.payment_commitment.as_deref(), Some(rows[0].cm.as_str()));
        let opened = open_with_tx_key(
            res.payment_commitment.as_deref().unwrap(),
            &rows[0].envelope,
            res.payment_tx_key.as_deref().unwrap(),
        )
        .unwrap()
        .expect("payment_tx_key opens payment_commitment's envelope");
        assert_eq!(opened["amount"], "1000000000");
        assert_eq!(res.payment_tx_key.as_deref(), Some(res.tx_keys[2].as_str()), "the scalar is the array at the slot");
    }

    /// Mirrors exactly the param shapes `ui/engine/wallet.js`'s `core` binding (its `call(...)`
    /// wrappers, `wallet.js:214-226`) and `ui/engine/backend-wasm.js`'s `select_inputs` call site
    /// (`:1002-1003`) send today (read-only source inspection — nothing there was changed). If a
    /// future core change ever breaks one of these shapes, it fails here in `cargo test`, not in
    /// a browser.
    mod js_engine_contract {
        use super::*;

        #[test]
        fn wallet_info_import_key_and_parse_address() {
            // wallet.js:216 `walletInfo: (spend_key) => call('wallet_info', { spend_key })`
            let sk = wallet(31).spend_key_hex();
            let v: Value = serde_json::from_str(&call("wallet_info", &json!({ "spend_key": sk }).to_string())).unwrap();
            assert_eq!(v["ok"], true);
            assert_eq!(v["value"]["spend_key"], sk);

            // wallet.js:217 `importKey: (input) => call('import_key', { input })`
            let v: Value = serde_json::from_str(&call("import_key", &json!({ "input": sk }).to_string())).unwrap();
            assert_eq!(v["ok"], true);

            // wallet.js:218 `parseAddress: (address) => call('parse_address', { address })`
            let addr = wallet_info(&wallet(31)).address;
            let v: Value = serde_json::from_str(&call("parse_address", &json!({ "address": addr }).to_string())).unwrap();
            assert_eq!(v["ok"], true);
            assert_eq!(v["value"]["valid"], true);
        }

        #[test]
        fn scan_page_shape() {
            // wallet.js:219 `scanPage: (spend_key, rows) => call('scan_page', { spend_key, rows })`;
            // `rows` are node `rand_getCommitments` rows — `index`/`height` are JSON numbers,
            // everything else hex strings.
            let sender = wallet(32);
            let receiver = wallet(33);
            let (row, _) = sealed_row(&sender, &receiver, 1_000_000_000, 5);
            let params = json!({
                "spend_key": receiver.spend_key_hex(),
                "rows": [{
                    "index": row.index, "cm": row.cm, "height": row.height,
                    "envelope": {
                        "kem_ct": row.envelope.kem_ct, "to_receiver": row.envelope.to_receiver,
                        "to_sender": row.envelope.to_sender, "body": row.envelope.body,
                    },
                }],
            });
            let v: Value = serde_json::from_str(&call("scan_page", &params.to_string())).unwrap();
            assert_eq!(v["ok"], true);
            assert_eq!(v["value"]["received"][0]["amount"], "1000000000");
            assert_eq!(v["value"]["next_index"], 6);
        }

        #[test]
        fn select_inputs_shape() {
            // wallet.js:222 `selectInputs: (notes, need, asset = 0) => call('select_inputs',
            // { notes, need: String(need), asset })` and backend-wasm.js:1003
            // `c.selectInputs(st.notes || [], need.toString(), 0)`: `need` a decimal string,
            // `asset` a bare number.
            let notes = json!([{
                "index": 0, "note": "", "cm": "", "nf": "", "amount": "5000000000", "asset": 0,
                "time": 1, "from": "", "height": 1, "spent": false, "pending": null,
            }]);
            let params = json!({ "notes": notes, "need": "1000000000", "asset": 0 });
            let v: Value = serde_json::from_str(&call("select_inputs", &params.to_string())).unwrap();
            assert_eq!(v["ok"], true);
            assert_eq!(v["value"]["chosen"][0]["amount"], "5000000000");
        }

        #[test]
        fn pending_cleared_shape() {
            // wallet.js:221 `pendingCleared: (note, read_through) => call('pending_cleared',
            // { note, read_through })`, called with `read_through = st.scanned_height - 1`
            // (`wallet.js:716,718`) — a bare JSON number, never a string.
            let note = json!({
                "index": 0, "note": "", "cm": "", "nf": "", "amount": "1", "asset": 0,
                "time": 1, "from": "", "height": 1, "spent": false, "pending": 3,
            });
            let params = json!({ "note": note, "read_through": 999 });
            let v: Value = serde_json::from_str(&call("pending_cleared", &params.to_string())).unwrap();
            assert_eq!(v["ok"], true);
            assert_eq!(v["value"], true);
        }

        #[test]
        fn format_amount_and_parse_amount_shape() {
            // wallet.js:225 `formatAmount: (units) => call('format_amount', { units: String(units) })`
            // wallet.js:226 `parseAmount: (text) => call('parse_amount', { text })`
            let v: Value = serde_json::from_str(&call("format_amount", &json!({ "units": "1500000000" }).to_string())).unwrap();
            assert_eq!(v["value"], "1.5");
            let v: Value = serde_json::from_str(&call("parse_amount", &json!({ "text": "1.5" }).to_string())).unwrap();
            assert_eq!(v["value"], "1500000000");
        }

        #[test]
        fn prove_transfer_and_prove_burn_shapes() {
            // wallet.js `send()`: `c.proveTransfer({ spend_key, chain_id, to, asset, amount, fee,
            // anchor_height, anchor_root, inputs, fee_inputs, profile, memo, envelope_bytes })` —
            // `memo` a string (`''` for none), `envelope_bytes` a JSON number from
            // `rand_getLimits`, or `null` on a chain (or an older node) that reports none.
            // Built key by key from the JS side's names, not by patching a Rust fixture, so a
            // renamed or re-typed field on either side fails here.
            let env_len = |e: &Envelope| e.kem_ct.len() + e.to_receiver.len() + e.to_sender.len() + e.body.len();
            let f = fixture_prove_request("test", 0).unwrap();
            let js = |memo: &str, envelope_bytes: Value| json!({
                "spend_key": f["spend_key"], "chain_id": f["chain_id"], "to": f["to"],
                "asset": 0, "amount": f["amount"], "fee": f["fee"],
                "anchor_height": f["anchor_height"], "anchor_root": f["anchor_root"],
                "inputs": f["inputs"], "fee_inputs": [], "profile": "test",
                "memo": memo, "envelope_bytes": envelope_bytes,
            });
            let req: ProveRequest = serde_json::from_value(js("coffee", json!(1860))).unwrap();
            assert_eq!((req.memo.as_str(), req.envelope_bytes), ("coffee", Some(1860)));
            let (_w, b) = transfer_unproven(&req).unwrap();
            assert!(b.prepared.bundle.envelopes.iter().all(|e| env_len(e) == 1860));
            // A node without `envelope_bytes`: JS sends `null` and `''`, the legacy envelope.
            let req: ProveRequest = serde_json::from_value(js("", Value::Null)).unwrap();
            assert_eq!((req.memo.as_str(), req.envelope_bytes), ("", None));
            let (_w, b) = transfer_unproven(&req).unwrap();
            // The legacy envelope: kem_ct 1 088 + 60 + 60 + a body of the note alone (12 + 112 + 16).
            assert!(b.prepared.bundle.envelopes.iter().all(|e| env_len(e) == 1348));

            // wallet.js `burn()`: `c.proveBurn({ …, envelope_bytes })` — no memo on a burn.
            let mut burn = fixture_burn_request("test").unwrap();
            burn["envelope_bytes"] = json!(1860);
            let req: BurnRequest = serde_json::from_value(burn).unwrap();
            assert_eq!(req.envelope_bytes, Some(1860));
        }

        #[test]
        fn rebuilt_deposit_shape() {
            // wallet.js:220 `rebuiltDeposit: (spend_key, action) => call('rebuilt_deposit',
            // { spend_key, action })`, where `action` is a raw node block-action object
            // (`wallet.js:389-393`, straight from `rand_getBlockByHeight`) — NOT a wallet-core
            // parameter this crate defines the shape of. Its `amount`/`asset_index`/`time` fields
            // are read here as JSON numbers (`rebuilt_deposit`'s `action["amount"].as_u64()`,
            // `lib.rs`), which is the node's own rendering, mirrored as-is.
            let w = wallet(34);
            let note = Note::new(w.vk.pk(), [0; 8], 2_000_000_000, 0, 7);
            let cm = note.commitment();
            let action = json!({
                "kind": "bridge_attest",
                "recipient": w.address.to_string(),
                "amount": note.amount,
                "asset_index": note.asset,
                "time": note.time,
                "r": word8_to_hex(&note.r),
                "commitment": word8_to_hex(&cm),
            });
            let params = json!({ "spend_key": w.spend_key_hex(), "action": action });
            let v: Value = serde_json::from_str(&call("rebuilt_deposit", &params.to_string())).unwrap();
            assert_eq!(v["ok"], true);
            assert_eq!(v["value"]["amount"], "2000000000");
            assert_eq!(v["value"]["asset"], 0);
        }
    }

    // ================================================================= chain 14: the hidden bundle
    //
    // Every test below runs on the *unproven* build split (`build_transfer_unproven` /
    // `build_burn_unproven`), so the whole module finishes in milliseconds rather than paying for
    // a ~100 s tier-14 proof per assertion. The three real proofs live in
    // `examples/prove_fixture.rs`, which puts each one in front of `Ledger::validate`.
    mod hidden_bundle_shape {
        use super::*;

        /// The slot layout a plan produced, as a row of labels — the readable form of upstream's
        /// `Plan::outputs`. `(Payee, amount)` is what the builder consumes, so reading it back is
        /// reading exactly the decision the bundle was built from.
        fn layout(plan: &BundlePlan) -> Vec<String> {
            plan.outputs()
                .unwrap()
                .iter()
                .map(|(payee, amount)| match payee {
                    Payee::To(_) => format!("pay {amount}"),
                    Payee::Me => format!("mine {amount}"),
                    Payee::Nobody => "nobody".to_string(),
                })
                .collect()
        }

        /// Who can actually open each output envelope, which is the layout's observable half: a
        /// dummy is sealed to a throwaway key, so neither the sender nor the recipient sees it.
        fn openers(w: &Wallet, to: &ShieldedAddress, b: &Bundle) -> Vec<&'static str> {
            (0..BUNDLE_SLOTS)
                .map(|k| {
                    let cm = b.commitments[k];
                    let env = EnvelopeHex {
                        kem_ct: hex::encode(&b.envelopes[k].kem_ct),
                        to_receiver: hex::encode(&b.envelopes[k].to_receiver),
                        to_sender: hex::encode(&b.envelopes[k].to_sender),
                        body: hex::encode(&b.envelopes[k].body),
                    }
                    .decode()
                    .unwrap();
                    match classify(w, cm, &env) {
                        Found::Received(..) => "mine",
                        // A note this wallet *sent*: the payment, addressed to somebody else.
                        Found::Sent(n, _) if n.pk == to.pk => "pay",
                        Found::Sent(..) => "sent-elsewhere",
                        Found::SentUnverified(..) => "sent-unverified",
                        Found::Skipped => "nobody",
                    }
                })
                .collect()
        }

        /// A RAND transfer's four output slots are `[nobody, nobody, pay, change_r]` (upstream
        /// `Plan::outputs`' asset-0 arm) and it burns nothing at all.
        #[test]
        fn a_rand_transfer_pays_from_slots_two_and_three() {
            let req: ProveRequest = serde_json::from_value(fixture_prove_request("test", 0).unwrap()).unwrap();
            let amount: u64 = req.amount.parse().unwrap();
            let (w, build) = transfer_unproven(&req).unwrap();
            let dest = ShieldedAddress::parse(&req.to).unwrap();
            let b = build.tx.bundle.as_ref().unwrap();

            assert_eq!(b.burn_a, 0, "a transfer burns nothing");
            assert_eq!(b.burn_r, 0);
            assert_eq!(b.burn_asset, 0, "a non-burning action must publish burn_asset == 0");
            assert_eq!(b.fee, req.fee.parse::<u64>().unwrap());
            assert_eq!(b.nullifiers.len(), BUNDLE_SLOTS);
            assert_eq!(b.envelopes.len(), BUNDLE_SLOTS);
            assert!(matches!(build.tx.action, Action::None));

            let change = 5 * UNITS_PER_RAND - amount - b.fee;
            assert_eq!(
                layout(&build.plan),
                vec!["nobody".to_string(), "nobody".into(), format!("pay {amount}"), format!("mine {change}")],
                "upstream Plan::outputs' asset-0 arm"
            );
            assert_eq!(openers(&w, &dest, b), vec!["nobody", "nobody", "pay", "mine"]);
            assert_eq!(build.plan.payment_slot(), Some(2));
            assert_eq!(build.spent_indices, vec![0, 1], "both RAND notes, in leaf order");
        }

        /// A token transfer's four output slots are `[pay, change_a, change_r, nobody]`: the token
        /// in slots 0–1, the RAND fee and its change in slots 2–3, one proof.
        #[test]
        fn a_token_transfer_pays_from_slots_zero_and_one_and_fees_from_two_and_three() {
            let req: ProveRequest = serde_json::from_value(fixture_prove_request("test", 1).unwrap()).unwrap();
            assert_eq!(req.asset, 1);
            assert!(!req.fee_inputs.is_empty(), "a token transfer names RAND notes for its fee");
            let amount: u64 = req.amount.parse().unwrap();
            let (w, build) = transfer_unproven(&req).unwrap();
            let dest = ShieldedAddress::parse(&req.to).unwrap();
            let b = build.tx.bundle.as_ref().unwrap();

            assert_eq!(b.burn_a, 0);
            assert_eq!(b.burn_r, 0);
            assert_eq!(b.burn_asset, 0, "a token transfer is not a burn");
            assert_eq!(b.fee, req.fee.parse::<u64>().unwrap(), "the fee is always RAND");
            assert_eq!(
                layout(&build.plan),
                vec![
                    format!("pay {amount}"),
                    format!("mine {}", FIXTURE_TOKEN_HELD - amount),
                    format!("mine {}", 3 * UNITS_PER_RAND - b.fee),
                    "nobody".to_string(),
                ],
                "upstream Plan::outputs' token arm: the fee and its change are slots 2-3"
            );
            assert_eq!(openers(&w, &dest, b), vec!["pay", "mine", "mine", "nobody"]);
            assert_eq!(build.plan.payment_slot(), Some(0));
            assert_eq!(A_SLOTS, 2);
            assert_eq!(build.proofs, 1, "one hidden bundle, one proof");
        }

        /// The fee is always RAND (spec §3.9): a wallet holding plenty of the token and no
        /// spendable RAND is refused before anything is proved, in upstream's own words.
        #[test]
        fn a_token_transfer_without_rand_is_refused_before_proving() {
            let notes = vec![owned(0, 1, 5_000)];
            let err = plan_transfer(&notes, 1, 400, gas::BUNDLE_BASE).unwrap_err();
            assert_eq!(err, NO_SPENDABLE_RAND);
            assert!(err.contains("a transfer pays its fee in RAND"), "{err}");
        }

        /// A burn is ONE bundle now: `burn_a == amount`, `burn_r == 0`, `burn_asset == asset`, and
        /// the action carries `token` byte for byte.
        #[test]
        fn a_burn_is_one_bundle_carrying_the_token_byte_exact() {
            let req: BurnRequest = serde_json::from_value(fixture_burn_request("test").unwrap()).unwrap();
            let amount: u64 = req.amount.parse().unwrap();
            let (_w, build) = burn_unproven(&req).unwrap();
            let b = build.tx.bundle.as_ref().unwrap();

            assert_eq!(build.proofs, 1, "chain 14 proves a burn once");
            assert_eq!(b.burn_a, amount);
            assert_eq!(b.burn_r, 0);
            assert_eq!(b.burn_asset, req.asset);
            assert!(b.fee >= gas::BRIDGE_BURN_FEE);

            let Action::BridgeBurn { asset, amount: act, relayer_fee, to_chain, token, to } = &build.tx.action else {
                panic!("a bridge burn")
            };
            assert_eq!(*asset, req.asset);
            assert_eq!(*act, amount);
            assert_eq!(*relayer_fee, req.relayer_fee.parse::<u64>().unwrap());
            assert_eq!(*to_chain, req.to_chain);
            assert_eq!(hex::encode(token), req.token, "token is plain bytes, carried through unchanged");
            assert_eq!(hex::encode(to), req.to);
        }

        /// `token` is parsed exactly as `to` is — plain bytes, `hex::decode` — pinned on an
        /// asymmetric value that a per-word byte reversal would visibly scramble.
        #[test]
        fn token_keeps_its_byte_order() {
            let hexed = "0102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20";
            let want: [u8; 32] = std::array::from_fn(|i| (i + 1) as u8);
            assert_eq!(parse_bytes32(hexed, "token").unwrap(), want);
            let mut req = fixture_burn_request("test").unwrap();
            req["token"] = json!(hexed);
            let req: BurnRequest = serde_json::from_value(req).unwrap();
            let (_w, build) = burn_unproven(&req).unwrap();
            let Action::BridgeBurn { token, .. } = &build.tx.action else { panic!("a burn") };
            assert_eq!(*token, want);
            assert_eq!(token[0], 0x01, "the token's first byte, not its word's last");
            assert_eq!(token[31], 0x20);
        }

        /// The one hard backward-compatibility rule: a `prove_transfer` request shaped exactly as
        /// today's JS, Swift and Java callers send it — no `asset`, no `fee_inputs` — still proves
        /// a RAND transfer.
        #[test]
        fn a_legacy_shaped_prove_transfer_request_is_still_accepted() {
            let mut req = fixture_prove_request("test", 0).unwrap();
            let obj = req.as_object_mut().unwrap();
            obj.remove("asset");
            obj.remove("fee_inputs");
            assert!(obj.get("asset").is_none() && obj.get("fee_inputs").is_none());
            let req: ProveRequest = serde_json::from_value(req).unwrap();
            assert_eq!(req.asset, 0, "asset defaults to RAND");
            assert!(req.fee_inputs.is_empty());
            let (w, build) = transfer_unproven(&req).unwrap();
            let dest = ShieldedAddress::parse(&req.to).unwrap();
            let b = build.tx.bundle.as_ref().unwrap();
            assert_eq!(b.burn_asset, 0);
            assert_eq!(openers(&w, &dest, b), vec!["nobody", "nobody", "pay", "mine"]);

            // And the same through the JSON door, which is how the JS, Swift and Java callers
            // reach it: `plan_transfer` and `select_inputs` with no `asset` at all.
            let notes = json!([{
                "index": 0, "note": "", "cm": "", "nf": "", "amount": "5000000000", "asset": 0,
                "time": 1, "from": "", "height": 1, "spent": false, "pending": null,
            }]);
            let params = json!({ "notes": notes, "amount": "1000000000", "fee": gas::BUNDLE_BASE.to_string() });
            let v: Value = serde_json::from_str(&call("plan_transfer", &params.to_string())).unwrap();
            assert_eq!(v["ok"], true, "{v}");
            assert_eq!(v["value"]["need"], (1_000_000_000u64 + gas::BUNDLE_BASE).to_string());
            assert_eq!(v["value"]["fee_inputs"].as_array().unwrap().len(), 0);
            assert_eq!(v["value"]["fee_change"], "0");
        }

        /// Chain 14 renders every RPC amount as a decimal string, `bridge_attest`'s included.
        #[test]
        fn rebuilt_deposit_reads_a_string_amount() {
            let w = wallet(41);
            let note = Note::new(w.vk.pk(), [0; 8], 2_000_000_000, 1, 7);
            let action = json!({
                "kind": "bridge_attest",
                "recipient": w.address.to_string(),
                "amount": note.amount.to_string(),
                "asset_index": note.asset,
                "time": note.time,
                "r": word8_to_hex(&note.r),
                "commitment": word8_to_hex(&note.commitment()),
            });
            let got = rebuilt_deposit(&w, &action).expect("a string amount is chain 14's shape");
            assert_eq!(got.amount, "2000000000");
            assert_eq!(got.asset, 1);
        }

        /// v0.6.8 `bridge.fees`: the depositor's note is `deposit_amount` (gross less the fee), and
        /// the treasury — only the treasury — rebuilds the fee note of a deposit and of a burn.
        #[test]
        fn a_fee_chain_deposit_is_net_and_the_treasury_rebuilds_its_fee_notes() {
            let user = wallet(41);
            let treasury = wallet(42);
            let net = Note::new(user.vk.pk(), [0; 8], 21_978_000, 1, 7);
            let fee = Note::new(treasury.vk.pk(), [0; 8], 22_000, 1, 7);
            let fee_json = json!({ "amount": "22000", "asset": 1, "time": 7, "r": word8_to_hex(&fee.r), "commitment": word8_to_hex(&fee.commitment()) });
            let attest = json!({
                "kind": "bridge_attest", "recipient": user.address.to_string(),
                "amount": "22000000", "deposit_amount": "21978000", "asset_index": 1, "time": 7,
                "r": word8_to_hex(&net.r), "commitment": word8_to_hex(&net.commitment()), "fee_note": fee_json,
            });
            let got = rebuilt_deposit(&user, &attest).expect("the net note hashes to the rendered commitment");
            assert_eq!(got.amount, "21978000");
            let mut gross = attest.clone();
            gross.as_object_mut().unwrap().remove("deposit_amount");
            assert!(rebuilt_deposit(&user, &gross).is_none(), "the gross does not hash to the net note: never placed");

            let t = treasury.address.to_string();
            let mine = rebuilt_notes_with(&treasury, &attest, Some(&t));
            assert_eq!(mine.len(), 1, "the treasury gets the fee note, not the deposit");
            assert_eq!(mine[0].amount, "22000");
            assert!(rebuilt_notes_with(&user, &attest, Some(&t)).iter().all(|n| n.amount == "21978000"), "a user who is not the treasury gets only its deposit");
            assert!(rebuilt_notes_with(&treasury, &attest, None).is_empty(), "no recipient named, no fee note");

            let burn = json!({ "kind": "bridge_burn", "asset": 1, "amount": "22000000", "release_amount": "21978000", "fee_note": fee_json });
            assert_eq!(rebuilt_notes_with(&treasury, &burn, Some(&t)).len(), 1);
            assert!(rebuilt_notes_with(&user, &burn, Some(&t)).is_empty());
            let mut lying = burn.clone();
            lying["fee_note"]["amount"] = json!("99999");
            assert!(rebuilt_notes_with(&treasury, &lying, Some(&t)).is_empty(), "a fee note that does not hash to its commitment is not believed");
        }

        /// `plan_transfer` and `max_sendable` must agree for a token too, not only for RAND.
        #[test]
        fn plan_and_max_agree_for_a_token() {
            let fee = gas::BUNDLE_BASE;
            let cases: Vec<Vec<OwnedNote>> = vec![
                vec![owned(0, 1, 500), owned(1, 0, 5_000_000_000)],
                vec![owned(0, 1, 500), owned(1, 1, 300), owned(2, 0, 5_000_000_000)],
                vec![owned(0, 1, 100), owned(1, 1, 100), owned(2, 1, 100), owned(3, 0, 5_000_000_000)],
                vec![owned(0, 1, 500)],
                vec![owned(0, 0, 5_000_000_000)],
            ];
            for (i, notes) in cases.iter().enumerate() {
                let max = max_sendable(notes, 1, fee).unwrap();
                let m: u64 = max.amount.parse().unwrap();
                if m > 0 {
                    let plan = plan_transfer(notes, 1, m, fee).unwrap_or_else(|e| panic!("case {i}: {e}"));
                    assert_eq!(plan.change, "0", "case {i}");
                    assert!(plan_transfer(notes, 1, m + 1, fee).is_err(), "case {i}: one unit more must fail");
                    assert!(!plan.fee_inputs.is_empty(), "case {i}: a token transfer names RAND fee notes");
                    assert_eq!(plan.proofs, 1);
                } else {
                    assert!(plan_transfer(notes, 1, 1, fee).is_err(), "case {i}");
                    // A zero max has exactly two causes, and they are distinguishable: no RAND to
                    // pay the fee (which says so) or simply no notes of the token (which does not).
                    let no_rand = spendable_of(notes, 0).is_empty();
                    assert_eq!(max.reason.is_some(), no_rand, "case {i}: a fee-blocked max says why");
                    if !no_rand {
                        assert!(spendable_of(notes, 1).is_empty(), "case {i}: otherwise the max would be positive");
                    }
                }
            }
        }

        /// Every amount addition on a money path is checked, on both groups.
        #[test]
        fn every_amount_addition_is_checked() {
            let notes = vec![owned(0, 1, u64::MAX), owned(1, 1, u64::MAX), owned(2, 0, 5_000_000_000)];
            assert!(plan_transfer(&notes, 1, 10, gas::BUNDLE_BASE).unwrap_err().contains("overflow"));
            assert!(max_sendable(&notes, 1, gas::BUNDLE_BASE).unwrap_err().contains("overflow"));
            let rand = vec![owned(0, 1, 5), owned(1, 0, u64::MAX), owned(2, 0, u64::MAX)];
            assert!(plan_transfer(&rand, 1, 1, gas::BUNDLE_BASE).unwrap_err().contains("overflow"));
            assert!(plan_burn(&notes, 1, 10, gas::BRIDGE_BURN_FEE).unwrap_err().contains("overflow"));
        }

        /// The payment scalars, on both layouts: they name the slot the recipient's note really
        /// sits in, they agree with the four-wide arrays at that index, and the key **opens the
        /// payment envelope** — which is the property a client actually needs and the one an index
        /// applied to the wrong array silently breaks.
        #[test]
        fn the_payment_scalars_name_the_slot_that_pays_and_the_key_opens_it() {
            for (asset, want_slot) in [(0u32, 2usize), (1, 0)] {
                let req: ProveRequest =
                    serde_json::from_value(fixture_prove_request("test", asset).unwrap()).unwrap();
                let amount: u64 = req.amount.parse().unwrap();
                let (_w, build) = transfer_unproven(&req).unwrap();
                let bundle = build.tx.bundle.as_ref().unwrap();

                assert_eq!(build.plan.payment_slot(), Some(want_slot), "asset {asset}");
                let (slot, key, cm) = payment_of(&build.plan, &build.prepared);
                assert_eq!(slot, Some(want_slot));
                // The scalars are exactly the arrays at that index — the arrays stay the honest
                // picture, the scalars save every client from applying the index itself.
                assert_eq!(key.as_deref(), Some(hex::encode(build.prepared.tx_keys[want_slot].0).as_str()));
                assert_eq!(cm.as_deref(), Some(word8_to_hex(&bundle.commitments[want_slot]).as_str()));

                // And the key really opens the recipient's note, for the right amount and asset.
                let env = EnvelopeHex {
                    kem_ct: hex::encode(&bundle.envelopes[want_slot].kem_ct),
                    to_receiver: hex::encode(&bundle.envelopes[want_slot].to_receiver),
                    to_sender: hex::encode(&bundle.envelopes[want_slot].to_sender),
                    body: hex::encode(&bundle.envelopes[want_slot].body),
                };
                let opened = open_with_tx_key(&cm.unwrap(), &env, &key.unwrap())
                    .unwrap()
                    .unwrap_or_else(|| panic!("asset {asset}: the payment key must open the payment"));
                assert_eq!(opened["amount"], amount.to_string(), "asset {asset}");
                assert_eq!(opened["asset"], asset, "asset {asset}");
                let dest = ShieldedAddress::parse(&req.to).unwrap();
                assert_eq!(opened["pk"], word8_to_hex(&dest.pk), "asset {asset}: it is the recipient's note");

                // The old chain-13 read is now a dummy for a RAND transfer, which is the whole
                // reason these scalars exist.
                if asset == 0 {
                    let dummy = EnvelopeHex {
                        kem_ct: hex::encode(&bundle.envelopes[0].kem_ct),
                        to_receiver: hex::encode(&bundle.envelopes[0].to_receiver),
                        to_sender: hex::encode(&bundle.envelopes[0].to_sender),
                        body: hex::encode(&bundle.envelopes[0].body),
                    };
                    let cm0 = word8_to_hex(&bundle.commitments[0]);
                    let key0 = hex::encode(build.prepared.tx_keys[0].0);
                    let note = open_with_tx_key(&cm0, &dummy, &key0).unwrap();
                    assert_eq!(
                        note.map(|n| n["amount"].clone()),
                        Some(json!("0")),
                        "slot 0 of a RAND transfer is a zero-value dummy, not the payment"
                    );
                }
            }
        }

        /// A burn pays nobody inside the pool, so there is no payment note to disclose: the slot
        /// is `None` structurally (from `to: None`, not from a literal), and all three result
        /// fields serialise as JSON `null`.
        #[test]
        fn a_burn_has_no_payment_to_disclose() {
            let req: BurnRequest = serde_json::from_value(fixture_burn_request("test").unwrap()).unwrap();
            let (_w, b) = burn_unproven(&req).unwrap();
            assert_eq!(b.plan.payment_slot(), None, "a burn pays nobody");
            assert_eq!(payment_of(&b.plan, &b.prepared), (None, None, None));

            // And on the wire. Built by hand rather than by proving, so this stays a millisecond
            // test: the three fields are the only ones a burn's payment could reach.
            let v = serde_json::to_value(BurnResult {
                tx_hex: String::new(),
                hash: String::new(),
                time: 0,
                asset: 1,
                amount: "400".into(),
                relayer_fee: "100".into(),
                to_chain: 2,
                token: String::new(),
                to: String::new(),
                change: "100".into(),
                fee: "10000000".into(),
                fee_change: "0".into(),
                tier: 14,
                proof_bytes: 0,
                auth_proof_bytes: 0,
                tx_bytes: 0,
                nullifiers: std::array::from_fn(|_| String::new()),
                commitments: std::array::from_fn(|_| String::new()),
                tx_keys: std::array::from_fn(|_| String::new()),
                payment_slot: None,
                payment_tx_key: None,
                payment_commitment: None,
                spent_indices: vec![0, 1],
                proofs: 1,
            })
            .unwrap();
            for k in ["payment_slot", "payment_tx_key", "payment_commitment"] {
                assert!(v[k].is_null(), "{k} must be JSON null on a burn, got {}", v[k]);
                assert!(v.get(k).is_some(), "{k} must be PRESENT, so a client reads one shape");
            }
        }

        /// The same note handed in twice would nullify one leaf in two slots — a bundle spending
        /// the same money twice. The guest taints on it and the ledger refuses it
        /// (`DuplicateNullifierInBundle`), so upstream's `build_bundle` stops on it before a proof
        /// is paid for, and so does this one.
        #[test]
        fn one_note_in_two_slots_is_refused_before_proving() {
            let mut req = fixture_prove_request("test", 0).unwrap();
            let first = req["inputs"][0].clone();
            req["inputs"] = json!([first.clone(), first]);
            let req: ProveRequest = serde_json::from_value(req).unwrap();
            let e = match transfer_unproven(&req) {
                Ok(_) => panic!("one note in two slots should have been refused"),
                Err(e) => e,
            };
            assert!(e.contains("repeat a nullifier or a commitment"), "{e}");

            // And across the two groups of a token bundle, where the notes are of different assets
            // and so cannot be the same leaf, the four slots are still pairwise distinct.
            let req: ProveRequest = serde_json::from_value(fixture_prove_request("test", 1).unwrap()).unwrap();
            let (_w, b) = transfer_unproven(&req).unwrap();
            let bundle = b.tx.bundle.as_ref().unwrap();
            for i in 0..BUNDLE_SLOTS {
                for j in (i + 1)..BUNDLE_SLOTS {
                    assert_ne!(bundle.nullifiers[i], bundle.nullifiers[j], "slots {i} and {j}");
                    assert_ne!(bundle.commitments[i], bundle.commitments[j], "slots {i} and {j}");
                }
            }
        }

        /// A `rand_getBridgeState` reply as chain 14 renders it: one row per backing, `locked` a
        /// decimal string, `decimals` the source coin's own.
        fn bridge_state(rows: Value) -> Value {
            json!({ "enabled": true, "assets": rows })
        }

        fn backing(index: u32, chain: u16, token: &str, decimals: u64, locked: &str) -> Value {
            json!({ "index": index, "chain": chain, "token": token, "decimals": decimals, "locked": locked })
        }

        /// Upstream's `burn_is_possible`, ported whole: the five things only the chain knows, each
        /// of which would otherwise cost a proof to discover. One bridged token, several backings.
        #[test]
        fn burn_is_possible_screens_what_only_the_chain_knows() {
            let usdt_eth = "22".repeat(32);
            let usdc_eth = "33".repeat(32);
            let usdt_tron = "44".repeat(32);
            let eth = decode(&usdt_eth);
            let state = bridge_state(json!([
                backing(1, 2, &usdt_eth, 6, "1000000000"),
                backing(1, 2, &usdc_eth, 6, "500"),
                backing(1, 4, &usdt_tron, 6, "700000000"),
            ]));

            // 6 decimals => a release unit of 10^(8-6) = 100. A whole number of them, within what
            // that one coin is holding, is possible.
            assert!(burn_is_possible(&state, 1, 2, &eth, 400, 100).is_ok());

            // Not a whole release unit — neither the amount nor the relayer fee.
            let e = burn_is_possible(&state, 1, 2, &eth, 450, 100).unwrap_err();
            assert!(e.contains("multiples of 100"), "{e}");
            let e = burn_is_possible(&state, 1, 2, &eth, 400, 50).unwrap_err();
            assert!(e.contains("multiples of 100"), "{e}");

            // More than THAT coin is holding, even though the token's other backings would cover
            // it — the far side would refuse to release it.
            let e = burn_is_possible(&state, 1, 2, &decode(&usdc_eth), 1000, 0).unwrap_err();
            assert!(e.contains("only 500 is locked"), "{e}");

            // A coin that backs nothing, and one that backs a different chain's row.
            let e = burn_is_possible(&state, 1, 2, &decode(&"99".repeat(32)), 400, 100).unwrap_err();
            assert!(e.contains("does not back asset 1"), "{e}");
            let e = burn_is_possible(&state, 1, 5, &eth, 400, 100).unwrap_err();
            assert!(e.contains("does not back asset 1"), "{e}");

            // An index nothing was registered under, and a chain with no bridge at all.
            let e = burn_is_possible(&state, 7, 2, &eth, 400, 100).unwrap_err();
            assert!(e.contains("not in this chain's registry") && e.contains("registered: 1"), "{e}");
            let e = burn_is_possible(&json!({ "enabled": false }), 1, 2, &eth, 400, 100).unwrap_err();
            assert!(e.contains("no bridge"), "{e}");

            // A pre-chain-14 node renders `locked` as a number; both are read.
            let older = bridge_state(json!([json!({
                "index": 1, "chain": 2, "token": usdt_eth, "decimals": 6, "locked": 1_000_000_000u64,
            })]));
            assert!(burn_is_possible(&older, 1, 2, &eth, 400, 100).is_ok());
        }

        fn decode(s: &str) -> [u8; 32] {
            parse_bytes32(s, "token").unwrap()
        }

        /// The dispatch door: amounts are strings, `to_chain` and `asset` are numbers, `token` is
        /// 64 hex characters of plain bytes.
        #[test]
        fn dispatch_burn_is_possible_round_trips_json() {
            let token = "22".repeat(32);
            let state = bridge_state(json!([backing(1, 2, &token, 8, "5000")]));
            let params = json!({
                "bridge_state": state, "asset": 1, "to_chain": 2, "token": token,
                "amount": "400", "relayer_fee": "100",
            });
            let v: Value = serde_json::from_str(&call("burn_is_possible", &params.to_string())).unwrap();
            assert_eq!(v["ok"], true, "{v}");
            assert_eq!(v["value"], true);

            let mut over = params.clone();
            over["amount"] = json!("6000");
            let v: Value = serde_json::from_str(&call("burn_is_possible", &over.to_string())).unwrap();
            assert_eq!(v["ok"], false);
            assert!(v["error"].as_str().unwrap().contains("only 5000 is locked"), "{v}");

            // An amount sent as a bare JSON number is refused like every other amount.
            let mut numeric = params.clone();
            numeric["amount"] = json!(400);
            let v: Value = serde_json::from_str(&call("burn_is_possible", &numeric.to_string())).unwrap();
            assert_eq!(v["ok"], false);
            assert!(v["error"].as_str().unwrap().contains("decimal strings"), "{v}");
        }

        /// The vendored private multisig signer checks link into the core (fullnode 9b01492).
        #[test]
        fn the_vendored_msig_crate_is_linked() {
            assert_eq!(randprotocol_msig::POLICY_VERSION, 1);
            assert_eq!(randprotocol_msig::SIG_BYTES, 2420);
            assert_eq!(randprotocol_msig::PK_BYTES, 1312);
        }

        /// `version` reports the chain-14 bundle's constants, on a build aimed at chain 19.
        #[test]
        fn version_reports_chain_fourteen() {
            let v = constants();
            assert_eq!(v["default_chain_id"], 22);
            assert_eq!(v["chain_build"], "1ba0708");
            assert_eq!(v["rpl_transfer"], true);
            assert_eq!(v["bridge_burn"], true);
            assert_eq!(v["bridge_burn_proofs"], 1);
            assert_eq!(v["transfer_proofs"], 1);
            assert_eq!(v["bridge_burn_fee"], gas::BRIDGE_BURN_FEE.to_string());
            assert_eq!(v["bundle_slots"], BUNDLE_SLOTS);
            assert_eq!(v["bundle_asset_slots"], A_SLOTS);
            assert_eq!(v["bundle_inputs"], BUNDLE_INPUTS, "still two notes per group");
            // The guests chain 22 pins in its genesis (constraint set 11, fullnode PR #194's
            // `guest_provenance.rs`): bundle guest v3 and the auth guest. A vendored build that
            // assembled either differently could prove nothing that chain accepts. (Set 9, chains
            // 18–21: `60af094a…3fce` and `1e4e347f…39c1`.)
            assert_eq!(v["hc_bundle"], "00782b22b1efdf6bbc4d9001b27baa28c03e75732090c6ccd494ddd1365c141e");
            assert_eq!(v["hc_auth"], "8373994c200819c899236f822f0315efea213b3506a1df0785544a6c90a46078");
            assert_eq!(v["hc_bundles"].as_array().unwrap().len(), 3);
            assert!(v["hc_bundles"].as_array().unwrap().contains(&v["hc_bundle"]));
            assert_eq!(v["split_authorisation"], true);
            assert_eq!(v["prover_witness_kinds"], json!(["viewing_key", "spend_key"]));
            assert_eq!(v["prover_history_warning"], PROVER_HISTORY_WARNING);
        }
    }

    // ================================================================= KEM address kinds
    //
    // Fullnode issue #217: `rand1` ML-KEM-768 (the wallet's own and default address, unchanged),
    // `rand2` ML-KEM-1024 and `rand3` X25519 + ML-KEM-1024. A recipient, a contact and a link may
    // be any of the three; the scan opens notes sent to every one of this wallet's addresses.
    mod kem_addresses {
        use super::*;
        use randprotocol_core::notes::{EnvelopeFormat, MEMO_ENVELOPE_BYTES};
        use randprotocol_zkvm::address::{open_memo, seal_note_as};

        /// fullnode `crates/randprotocol-core/tests/vectors/address-sharing.json`, `kem_addresses`:
        /// spend key `[7; 8]`, one row per scheme, in `KemScheme::ALL` order.
        fn vectors() -> Vec<Value> {
            let v: Value = serde_json::from_str(include_str!(
                "../../../vendor/fullnode/crates/randprotocol-core/tests/vectors/address-sharing.json"
            ))
            .unwrap();
            let rows = v["kem_addresses"].as_array().unwrap().clone();
            assert_eq!(rows.len(), 3);
            rows
        }

        fn env_len(e: &Envelope) -> usize {
            e.kem_ct.len() + e.to_receiver.len() + e.to_sender.len() + e.body.len()
        }

        fn row_of(index: u64, cm: Word8, env: &Envelope) -> CommitmentRow {
            CommitmentRow {
                index,
                cm: word8_to_hex(&cm),
                height: 9,
                envelope: EnvelopeHex {
                    kem_ct: hex::encode(&env.kem_ct),
                    to_receiver: hex::encode(&env.to_receiver),
                    to_sender: hex::encode(&env.to_sender),
                    body: hex::encode(&env.body),
                },
            }
        }

        #[test]
        fn every_vector_parses_formats_and_fingerprints_under_its_own_prefix() {
            for (row, scheme) in vectors().iter().zip(KemScheme::ALL) {
                let text = row["address"].as_str().unwrap();
                let name = row["scheme"].as_str().unwrap();
                assert_eq!(name, scheme_name(scheme));
                assert_eq!(scheme_of_name(name).unwrap(), scheme);
                assert_eq!(row["prefix"].as_str().unwrap(), scheme.address_prefix());
                // parse_address: valid, with its scheme and prefix.
                let v = dispatch("parse_address", &json!({ "address": text })).unwrap();
                assert_eq!(v["valid"], true, "{name}: {v}");
                assert_eq!(v["scheme"], name);
                assert_eq!(v["prefix"], scheme.address_prefix());
                assert!(v["error"].is_null());
                // The fingerprint is the vector's, recomputed by the core.
                let fp = dispatch("address_fingerprint", &json!({ "address": text })).unwrap();
                assert_eq!(fp["fingerprint"], row["fingerprint"], "{name}");
                // A link to it round-trips, bare and with fields.
                let bare = dispatch("uri_format", &json!({ "address": text })).unwrap();
                assert_eq!(bare["uri"], format!("randpay:{text}"));
                let u = dispatch("uri_format", &json!({ "address": text, "amount": "1", "memo": "hi" })).unwrap();
                let p = dispatch("uri_parse", &json!({ "uri": u["uri"] })).unwrap();
                assert_eq!(p["address"], text);
                assert_eq!(p["fingerprint"], row["fingerprint"]);
                assert_eq!((p["amount"].as_str(), p["memo"].as_str()), (Some("1"), Some("hi")));
                // The wallet's own address under the scheme is the vector's.
                let sk = row["spend_key"].as_str().unwrap();
                let k = dispatch("kem_address", &json!({ "spend_key": sk, "scheme": name })).unwrap();
                assert_eq!(k["address"], text, "{name}");
                assert_eq!(k["prefix"], scheme.address_prefix());
                assert_eq!(k["scheme"], name);
                assert_eq!(k["fingerprint"], row["fingerprint"]);
            }
            let hybrid = &vectors()[2];
            let k = dispatch("kem_address", &json!({ "spend_key": hybrid["spend_key"], "scheme": "hybrid" })).unwrap();
            assert_eq!(k["address"], hybrid["address"], "`hybrid` is the CLI's name for x25519-ml-kem-1024");
            let e = dispatch("kem_address", &json!({ "spend_key": hybrid["spend_key"], "scheme": "ml-kem-512" })).unwrap_err();
            assert!(e.contains("not a KEM scheme"), "{e}");
        }

        /// The default stays `rand1`, byte for byte: `wallet_info`'s address is the ML-KEM-768 one,
        /// and `version` still names `rand1` as the address prefix.
        #[test]
        fn the_wallets_address_is_still_rand1() {
            let row = &vectors()[0];
            let v = dispatch("wallet_info", &json!({ "spend_key": row["spend_key"] })).unwrap();
            assert_eq!(v["address"], row["address"]);
            assert!(v["address"].as_str().unwrap().starts_with("rand1"));
            let c = constants();
            assert_eq!(c["address_hrp"], "rand1");
            assert_eq!(c["address_prefixes"], json!(["rand1", "rand2", "rand3"]));
        }

        /// A prefix that disagrees with its key is refused everywhere an address is read: `rand1`
        /// with an ML-KEM-1024 key, `rand2` with a hybrid one, and so on — never read as the other.
        #[test]
        fn a_prefix_that_disagrees_with_its_key_is_refused() {
            let rows = vectors();
            for (named, _) in KemScheme::ALL.iter().zip(&rows) {
                for (key, row) in KemScheme::ALL.iter().zip(&rows) {
                    if named == key {
                        continue;
                    }
                    let text = row["address"].as_str().unwrap().replacen(key.address_prefix(), named.address_prefix(), 1);
                    let v = parse_address(&text);
                    assert!(!v.valid, "{named} prefix on a {key} key");
                    let e = v.error.unwrap();
                    assert!(e.contains(&format!("prefix {}", named.address_prefix())) && e.contains(key.address_prefix()), "{e}");
                    assert!(dispatch("address_fingerprint", &json!({ "address": text })).is_err());
                    assert!(dispatch("uri_format", &json!({ "address": text })).is_err());
                    assert!(dispatch("uri_parse", &json!({ "uri": format!("randpay:{text}") })).is_err());
                }
            }
            // A short rand2 / rand3 body names its scheme's length.
            let e = parse_address("rand2abc").error.unwrap();
            assert!(e.contains("rand2") && e.contains("ML-KEM-1024"), "{e}");
            assert!(!parse_address("rand4abc").valid);
            assert_eq!(parse_address("rand4abc").error.unwrap(), "shielded address must start with rand1");
        }

        /// The receiving half: a note sent to this wallet's `rand2` or `rand3` address is found by
        /// `scan_page` as one sent to its `rand1` address is, with its memo; a stranger opens none
        /// of them; and the sender finds its own payment to a `rand3` address as sent.
        #[test]
        fn scan_finds_notes_sent_to_every_address_of_this_wallet() {
            let me = wallet(31);
            let payer = wallet(32);
            let stranger = wallet(33);
            let mut rows = Vec::new();
            for (i, scheme) in KemScheme::ALL.into_iter().enumerate() {
                let to = me.address_for(scheme);
                assert!(to.to_string().starts_with(scheme.address_prefix()));
                let note = Note::new(me.vk.pk(), payer.vk.pk(), 100 + i as u64, 0, 3);
                let e = seal_note_as(EnvelopeFormat::Memo, &payer.vk, &to, &note, &TxKey::random(), "for you").unwrap();
                assert_eq!(env_len(&e), MEMO_ENVELOPE_BYTES + scheme.envelope_overhead(), "{scheme}");
                rows.push(row_of(i as u64, note.commitment(), &e));
            }
            let mine = scan_page(&me, &rows).unwrap();
            assert_eq!(mine.received.len(), 3);
            for (i, n) in mine.received.iter().enumerate() {
                assert_eq!((n.index, n.amount.as_str(), n.memo.as_deref()), (i as u64, (100 + i).to_string().as_str(), Some("for you")));
            }
            let theirs = scan_page(&payer, &rows).unwrap();
            assert_eq!((theirs.received.len(), theirs.sent.len()), (0, 3), "the payer sees its payments as sent");
            let nobody = scan_page(&stranger, &rows).unwrap();
            assert_eq!((nobody.received.len(), nobody.sent.len(), nobody.sent_unverified.len()), (0, 0, 0));
        }

        /// The sending half, without the proof: a transfer to a `rand3` address seals the payment
        /// in the hybrid envelope (513 bytes longer) and every other output in the chain's own, and
        /// the payee's scan opens it with the memo. Whether the chain admits it is the node's rule.
        #[test]
        fn a_transfer_to_a_rand2_or_rand3_address_seals_the_payment_to_its_scheme() {
            for scheme in [KemScheme::MlKem1024, KemScheme::XWingMlKem1024] {
                let payee = wallet(34);
                let mut req = fixture_prove_request("test", 0).unwrap();
                req["memo"] = json!("rent");
                req["envelope_bytes"] = json!(1860);
                req["to"] = json!(payee.address_for(scheme).to_string());
                let req: ProveRequest = serde_json::from_value(req).unwrap();
                let (_w, b) = transfer_unproven(&req).unwrap();
                let bundle = &b.prepared.bundle;
                let pay = b.plan.payment_slot().unwrap();
                for (k, e) in bundle.envelopes.iter().enumerate() {
                    let want = 1860 + if k == pay { scheme.envelope_overhead() } else { 0 };
                    assert_eq!(env_len(e), want, "{scheme} slot {k}");
                }
                assert_eq!(open_memo(&bundle.envelopes[pay], bundle.commitments[pay], &b.prepared.tx_keys[pay]).as_deref(), Some("rent"));
                let found = scan_page(&payee, &[row_of(5, bundle.commitments[pay], &bundle.envelopes[pay])]).unwrap();
                assert_eq!(found.received.len(), 1, "{scheme}");
                assert_eq!(found.received[0].memo.as_deref(), Some("rent"));
            }
        }
    }

    // ================================================================= address sharing and memo
    //
    // Spec 2026-09-26 (fullnode `docs/superpowers/specs/2026-09-26-address-sharing-and-memo-design.md`)
    // §2 and §3.3: the fingerprint, the `randpay:` link, a memo on send and memos in scans — all
    // fullnode's own code, reached through `dispatch`.
    mod address_sharing {
        use super::*;
        use randprotocol_core::notes::{EnvelopeFormat, MEMO_ENVELOPE_BYTES};
        use randprotocol_zkvm::address::{open_memo, seal_note_as};

        /// The spec's Appendix A address (fullnode `crates/randprotocol-core/tests/vectors/
        /// address-sharing.json`, `fingerprints[0]`): a throwaway key, never used.
        const SEED_ADDRESS: &str = "rand18pdYjYn3mQ32Hzc7kzf8cwVK3UyNJpiEEnjHm2zSpGYY2uyRskgaDmDd9LDuUHbLjqo7EfguCcudiPnXorA1B16Cfbt9y815cDMaDXLp7WjWnmdhBqeJS8PZF6fGa4TUsxqBRm5ihqaR1AknXm9p7zXBSziZdwJgsALuS4X4NVStM3bkANWScfpdhyKftjCx4QJo6GyY9UKhE3HKi7TZVYCQY73WZSkY7XpBjQ9GRYaHpnuGvg5Yro2nQqQVkFVABf1KsTAo18uM9UgxLxjaQzJiHpBpT9r4MeTGXhiqWFFeg7yPiL25sN3WmoRuYBJxfsAwfE52y4qEGzp5sDvjfE5gKJG7rzydwpcECWxD8Gi3FdEqXT9WgFf6g9vEtuARoewEi41zBWK6ScXbVDPpEEEFptFNd6LxaGXDq74rrLtfch6mARA1R6zpwXpxE4XZUDV4F1FTLZ31NgAbvBse2FJdDR5657WdoM9zCLuwH9hBhzCNiuNmt9eyspeWBAYNcU7n8JwQK1s3EgfJaeutUyyfV2A5nUng7v4mSwoYbmHc7u31TrwxqDaynXWZZF5EhcpxXJm98gkR19ybBmpnoeyH1eWkmeo6mPmfic55euA4VuhzMhjJ2SPjrQME54yuZsGmHvz2CrN9GJfQUXzdjxmYf9CRS8s634i1n7bPqx76NUN8dCp2WfspmfNdSSeCK8TCaKp71WYMzD7KFsCkxbSEPzLYWd17GYGgrWecP8caYC1My36w8Pbqyez1GDatW7hnMi4VznDNBaz3K6NS82djJVSXAv6J7qvFZ4zr2FpD4mvrELW9jaSdeH6KtZj1FS7uVmzcjKip2MYKnxrzj7ynkrtNbxQyDHt5bPoXSgoPfWqJBjijdTAPVwvmxofQoXZvhhJupcRB6Z9fpfCjHPoE4LCRM1tif7jhg3bnxhrefyfjtCQs1L9ZfC2pHqgZXdFxeZBWGZL7uEmzZ3d7A7d9mPNH6j4AwFXobNc6f6u912w8LtHemSLeNPVwiHZLdGY7ppxiJaao8Dr82ZSh9LGvF9f7p2CRYh9gdEyy86N3U3p1zQ8usSsrzE1nUVAwV5uUxFQBv7t2acdX6kLs4ZPe2k57szeCnQDv7iyQpbfMh79L61n6bMvrPLZ1njAZrD2uj6i4cUUdbhV82b6xKUpzB75iExZPoQGo9yqeD3kF8rRLLbs2rRZatvi7nACnY33ijPcmeUyjSvBPvkn5wHyfcfsX7rNWowA7EoJA8ik2NmkjumxRvpbZss9dMDJnVYMxHUSyDaKBna1Q3V64Q34n87c3PLAwzEfx8xJcfzdsvzCcWjyBEk1DcY7DQ18N5E4k97gou9rHuugrzddvRkyPzgTtBCuB2ZiAxsDNYF8H7QZN7ouDsqGT6u5XcV1w58pGUSm4GY2idEh53bXLyFrUFqb3H2gmswBw2mG4heNLVuJGmCSZ6m5nab9Apya9ruuSaYdBro9d9ra1PAMufm7de5vzwHiRJeEKTmm2YioywpqmiCKhxrDwhM1eFuE4ozMK39T1UJX8zTe1qU9vSQ6jdaoqrKPNvnCeVtMKHj9c8vG7J7Sm8m6bkXEyhCfoW7NeuKwVFwrwukk3pm7EpLCRrcKL3gyfZzch4jMdxFHUPJQsk6Qhv6T2Djprc";

        /// The legacy envelope: `kem_ct` 1 088 + `to_receiver` 60 + `to_sender` 60 + a body of the
        /// note alone (12 + 112 + 16).
        const LEGACY_ENVELOPE_BYTES: usize = 1348;

        fn env_len(e: &Envelope) -> usize {
            e.kem_ct.len() + e.to_receiver.len() + e.to_sender.len() + e.body.len()
        }

        fn row_of(index: u64, cm: Word8, env: &Envelope) -> CommitmentRow {
            CommitmentRow {
                index,
                cm: word8_to_hex(&cm),
                height: 9,
                envelope: EnvelopeHex {
                    kem_ct: hex::encode(&env.kem_ct),
                    to_receiver: hex::encode(&env.to_receiver),
                    to_sender: hex::encode(&env.to_sender),
                    body: hex::encode(&env.body),
                },
            }
        }

        #[test]
        fn fingerprint_and_links_through_dispatch() {
            let a = SEED_ADDRESS;
            let v = dispatch("address_fingerprint", &json!({"address": a})).unwrap();
            assert_eq!(v["fingerprint"], "1WCV-YC8F-47BY-5RZY");
            let u = dispatch("uri_format", &json!({"address": a, "amount": "1.5", "memo": "hi"})).unwrap();
            let p = dispatch("uri_parse", &json!({"uri": u["uri"]})).unwrap();
            assert_eq!((p["amount"].as_str(), p["memo"].as_str()), (Some("1.5"), Some("hi")));
            assert!(dispatch("uri_parse", &json!({"uri": "randpay:rand1x"})).is_err());
        }

        /// `uri_parse` answers every field, absent ones as `null`, and the fingerprint of the
        /// address it carries (recomputed, never read off the link); a bare address is a link.
        #[test]
        fn uri_parse_names_every_field_and_the_fingerprint() {
            let p = dispatch("uri_parse", &json!({"uri": format!("randpay:{SEED_ADDRESS}")})).unwrap();
            assert_eq!(p["address"], SEED_ADDRESS);
            assert_eq!(p["fingerprint"], "1WCV-YC8F-47BY-5RZY");
            assert!(p["amount"].is_null() && p["asset"].is_null() && p["memo"].is_null(), "{p}");
            let u = dispatch("uri_format", &json!({"address": SEED_ADDRESS})).unwrap();
            assert_eq!(u["uri"], format!("randpay:{SEED_ADDRESS}"));
            let u = dispatch("uri_format", &json!({"address": SEED_ADDRESS, "asset": "1", "memo": "a b&c"})).unwrap();
            assert_eq!(u["uri"], format!("randpay:{SEED_ADDRESS}?asset=1&memo=a%20b%26c"));
            let p = dispatch("uri_parse", &json!({"uri": u["uri"]})).unwrap();
            assert_eq!((p["asset"].as_str(), p["memo"].as_str()), (Some("1"), Some("a b&c")));
        }

        /// `uri_format` never hands out a link `uri_parse` would refuse.
        #[test]
        fn uri_format_refuses_what_parse_refuses() {
            assert!(dispatch("uri_format", &json!({"address": "rand1x"})).is_err());
            assert!(dispatch("uri_format", &json!({"address": SEED_ADDRESS, "amount": "0"})).is_err());
            assert!(dispatch("uri_format", &json!({"address": SEED_ADDRESS, "amount": "1."})).is_err());
            assert!(dispatch("uri_format", &json!({"address": SEED_ADDRESS, "memo": "x".repeat(511)})).is_err());
            assert!(dispatch("uri_format", &json!({"address": SEED_ADDRESS, "memo": "x".repeat(510)})).is_ok());
            assert!(dispatch("address_fingerprint", &json!({"address": "rand1x"})).is_err());
            assert!(dispatch("uri_parse", &json!({"uri": format!("bitcoin:{SEED_ADDRESS}")})).is_err());
        }

        /// The sealing step of `prove_transfer`, without the proof: the four envelopes of a RAND
        /// transfer built with the chain's `envelope_bytes` and a memo.
        fn seal_outputs_for(envelope_bytes: Option<u32>, memo: &str) -> Result<(ProveRequest, TransferBuild)> {
            let mut req = fixture_prove_request("test", 0).unwrap();
            req["memo"] = json!(memo);
            req["envelope_bytes"] = json!(envelope_bytes);
            let req: ProveRequest = serde_json::from_value(req).unwrap();
            let (_w, b) = transfer_unproven(&req)?;
            Ok((req, b))
        }

        #[test]
        fn a_memo_chain_seals_every_output_at_1860_bytes_and_only_the_payment_carries_the_memo() {
            assert_eq!(MEMO_ENVELOPE_BYTES, 1860);
            let (_req, b) = seal_outputs_for(Some(1860), "coffee").unwrap();
            let bundle = &b.prepared.bundle;
            for (k, e) in bundle.envelopes.iter().enumerate() {
                assert_eq!(env_len(e), 1860, "slot {k}");
            }
            let pay = b.plan.payment_slot().unwrap();
            for k in 0..BUNDLE_SLOTS {
                let memo = open_memo(&bundle.envelopes[k], bundle.commitments[k], &b.prepared.tx_keys[k]);
                assert_eq!(memo.as_deref(), if k == pay { Some("coffee") } else { None }, "slot {k}");
            }
            // The receipt path reads the memo with the payment's key.
            let (_, key, cm) = payment_of(&b.plan, &b.prepared);
            let e = &bundle.envelopes[pay];
            let hexed = row_of(0, bundle.commitments[pay], e).envelope;
            let opened = open_with_tx_key(&cm.unwrap(), &hexed, &key.unwrap()).unwrap().unwrap();
            assert_eq!(opened["memo"], "coffee");
        }

        #[test]
        fn a_memo_chain_without_a_memo_is_still_uniform() {
            let (_req, b) = seal_outputs_for(Some(1860), "").unwrap();
            assert!(b.prepared.bundle.envelopes.iter().all(|e| env_len(e) == 1860));
        }

        #[test]
        fn a_legacy_chain_seals_1348_bytes_and_refuses_a_memo_before_proving() {
            let (_req, b) = seal_outputs_for(None, "").unwrap();
            assert!(b.prepared.bundle.envelopes.iter().all(|e| env_len(e) == LEGACY_ENVELOPE_BYTES));
            let e = seal_outputs_for(None, "hi").err().expect("a memo on a legacy chain is refused");
            assert!(e.contains("no memo"), "{e}");
            // An absent `envelope_bytes` and `memo` is the pre-memo request shape: legacy, no memo.
            let req: ProveRequest = serde_json::from_value(fixture_prove_request("test", 0).unwrap()).unwrap();
            assert_eq!(req.envelope_bytes, None);
            assert_eq!(req.memo, "");
        }

        /// Issue #64: `envelope_bytes` is the node's word, and nothing in `rand_getLimits` is
        /// authenticated. On a chain whose genesis sets no `envelope_bytes` the ledger still admits
        /// any envelope up to 2 048 bytes, so a node answering 1860 there would have this wallet
        /// seal 1 860-byte envelopes among everyone else's 1 348 — a permanent public tag on each
        /// of its transactions. Every such chain (14–17) is pinned legacy whatever the node says;
        /// the chain id is the one input the node cannot move, since it is bound into the
        /// transaction. Chain 18 is cut with `envelope_bytes` 1860, so there the claim stands.
        #[test]
        fn a_node_claiming_the_memo_format_on_a_pinned_chain_is_not_believed() {
            assert_eq!(LEGACY_ENVELOPE_CHAIN_IDS, &[14, 15, 16, 17]);
            for chain in LEGACY_ENVELOPE_CHAIN_IDS {
                assert_eq!(envelope_format_on(*chain, Some(1860)), EnvelopeFormat::Legacy, "chain {chain}");
                let (_req, b) = seal_outputs_on(*chain, Some(1860), "").unwrap();
                assert!(b.prepared.bundle.envelopes.iter().all(|e| env_len(e) == LEGACY_ENVELOPE_BYTES), "chain {chain}");
                let e = seal_outputs_on(*chain, Some(1860), "hi").err().expect("a memo on a pinned chain is refused");
                assert!(e.contains("no memo") && e.contains(&chain.to_string()), "{e}");
            }
            // Chain 18 declares the memo envelope in its genesis: the node's claim is taken.
            assert_eq!(envelope_format_on(18, Some(1860)), EnvelopeFormat::Memo);
            assert_eq!(envelope_format_on(18, None), EnvelopeFormat::Legacy);
            let (_req, b) = seal_outputs_on(18, Some(1860), "coffee").unwrap();
            assert!(b.prepared.bundle.envelopes.iter().all(|e| env_len(e) == 1860));
            // A burn on a pinned chain seals legacy too, whatever the node claimed.
            let mut req = fixture_burn_request("test").unwrap();
            req["chain_id"] = json!(15);
            req["envelope_bytes"] = json!(1860);
            let req: BurnRequest = serde_json::from_value(req).unwrap();
            let (_w, b) = burn_unproven(&req).unwrap();
            assert!(b.prepared.bundle.envelopes.iter().all(|e| env_len(e) == LEGACY_ENVELOPE_BYTES));
            // The list is published for the shells, which gate their memo fields on it.
            assert_eq!(constants()["legacy_envelope_chain_ids"], json!([14, 15, 16, 17]));
        }

        /// [`seal_outputs_for`] on a chosen chain id.
        fn seal_outputs_on(chain_id: u64, envelope_bytes: Option<u32>, memo: &str) -> Result<(ProveRequest, TransferBuild)> {
            let mut req = fixture_prove_request("test", 0).unwrap();
            req["chain_id"] = json!(chain_id);
            req["memo"] = json!(memo);
            req["envelope_bytes"] = json!(envelope_bytes);
            let req: ProveRequest = serde_json::from_value(req).unwrap();
            let (_w, b) = transfer_unproven(&req)?;
            Ok((req, b))
        }

        /// Constraint set 8 (spec 2026-09-28 §4.3): under a `gas` section every bundle proof must
        /// declare the chain's `bundle_gas_limit` exactly, and this wallet's guest declares its
        /// header ceiling, 22 527 under constraint set 11. A chain pinning any other value runs a guest this build does not
        /// have — refused before a proof is paid for, on both request shapes and the prover path.
        #[test]
        fn a_chain_pinning_another_bundle_gas_limit_is_refused_before_building() {
            assert_eq!(gas::bundle_gas_limit_pin(), 22_527);
            assert_eq!(constants()["bundle_gas_limit"], 22_527);
            let refused = |e: String| {
                assert!(e.contains("16383") && e.contains("22527") && e.contains("update the wallet"), "{e}");
            };
            let mut req = fixture_prove_request("test", 0).unwrap();
            req["bundle_gas_limit"] = json!(16_383);
            let r: ProveRequest = serde_json::from_value(req.clone()).unwrap();
            refused(transfer_unproven(&r).err().unwrap());
            req["prover"] = json!({ "kem_ek": hex::encode(randprotocol_prover::key::ProverKey::from_seed([7u8; 64]).kem_ek()), "token": hex::encode([9u8; 32]) });
            let r: PrepareTransferRequest = serde_json::from_value(req.clone()).unwrap();
            refused(prepare_transfer(&r).err().unwrap());
            req["bundle_gas_limit"] = json!(22_527);
            let r: ProveRequest = serde_json::from_value(req.clone()).unwrap();
            assert!(transfer_unproven(&r).is_ok(), "the pin itself");
            req["bundle_gas_limit"] = Value::Null;
            let r: ProveRequest = serde_json::from_value(req).unwrap();
            assert!(transfer_unproven(&r).is_ok(), "a chain without a gas section names none");
            let mut burn = fixture_burn_request("test").unwrap();
            burn["bundle_gas_limit"] = json!(16_383);
            let r: BurnRequest = serde_json::from_value(burn).unwrap();
            refused(burn_unproven(&r).err().unwrap());
        }

        #[test]
        fn a_memo_over_510_bytes_is_refused_before_proving() {
            let e = seal_outputs_for(Some(1860), &"x".repeat(511)).err().expect("too long");
            assert!(e.contains("510"), "{e}");
            assert!(seal_outputs_for(Some(1860), &"x".repeat(510)).is_ok());
        }

        /// A burn seals change and dummies only, but on a memo chain they must be 1 860 bytes too.
        #[test]
        fn a_burn_follows_the_chain_envelope_format() {
            let mut req = fixture_burn_request("test").unwrap();
            req["envelope_bytes"] = json!(1860);
            let req: BurnRequest = serde_json::from_value(req).unwrap();
            let (_w, b) = burn_unproven(&req).unwrap();
            assert!(b.prepared.bundle.envelopes.iter().all(|e| env_len(e) == 1860));
            let req: BurnRequest = serde_json::from_value(fixture_burn_request("test").unwrap()).unwrap();
            let (_w, b) = burn_unproven(&req).unwrap();
            assert!(b.prepared.bundle.envelopes.iter().all(|e| env_len(e) == LEGACY_ENVELOPE_BYTES));
        }

        /// A scan returns the memo on both sides — the payee's received note and the sender's
        /// sent row — and `null` for a memo-less or legacy output.
        #[test]
        fn scan_page_returns_memos_on_received_and_sent() {
            let alice = wallet(1);
            let bob = wallet(2);
            let n1 = Note::new(bob.vk.pk(), alice.vk.pk(), 5, 0, 3);
            let e1 = seal_note_as(EnvelopeFormat::Memo, &alice.vk, &bob.address, &n1, &TxKey::random(), "coffee").unwrap();
            let n2 = Note::new(bob.vk.pk(), alice.vk.pk(), 6, 0, 3);
            let e2 = seal_note_as(EnvelopeFormat::Memo, &alice.vk, &bob.address, &n2, &TxKey::random(), "").unwrap();
            let n3 = Note::new(bob.vk.pk(), alice.vk.pk(), 7, 0, 3);
            let e3 = seal_note(&alice.vk, &bob.address, &n3, &TxKey::random()).unwrap();
            let rows = vec![row_of(0, n1.commitment(), &e1), row_of(1, n2.commitment(), &e2), row_of(2, n3.commitment(), &e3)];

            let bob_scan = scan_page(&bob, &rows).unwrap();
            let memos: Vec<_> = bob_scan.received.iter().map(|n| n.memo.clone()).collect();
            assert_eq!(memos, vec![Some("coffee".to_string()), None, None]);
            let alice_scan = scan_page(&alice, &rows).unwrap();
            let memos: Vec<_> = alice_scan.sent.iter().map(|s| s.memo.clone()).collect();
            assert_eq!(memos, vec![Some("coffee".to_string()), None, None]);

            // Through the JSON entry point, `memo` is a field of every row.
            let v = dispatch("scan_page", &json!({"spend_key": bob.spend_key_hex(), "rows": [
                serde_json::to_value(&rows[0].envelope).map(|e| json!({"index": 0, "cm": rows[0].cm, "height": 9, "envelope": e})).unwrap(),
                serde_json::to_value(&rows[2].envelope).map(|e| json!({"index": 2, "cm": rows[2].cm, "height": 9, "envelope": e})).unwrap(),
            ]})).unwrap();
            assert_eq!(v["received"][0]["memo"], "coffee");
            assert!(v["received"][1]["memo"].is_null());
        }

        /// A note stored by a client before the memo existed still deserializes.
        #[test]
        fn an_owned_note_without_a_memo_field_still_loads() {
            let mut v = serde_json::to_value(owned(3, 0, 9)).unwrap();
            v.as_object_mut().unwrap().remove("memo");
            let n: OwnedNote = serde_json::from_value(v).unwrap();
            assert_eq!(n.memo, None);
        }
    }

    /// Split authorisation (fullnode v0.6.3, the chain-17 fork every later chain keeps): which
    /// guests a chain names, and what this wallet then builds.
    mod split_authorisation {
        use super::*;

        fn hex_of(w: &Word8) -> String {
            word8_to_hex(w)
        }

        /// `chain_guests` is upstream's `chain_bundle_guest` without the I/O: every pair of
        /// `rand_status.hc_bundle` / `hc_auth` a node can answer, and what this wallet makes of it.
        #[test]
        fn a_chain_is_proved_for_only_when_both_its_guests_are_this_builds() {
            let v1 = ZkExecutor::hc_hidden_bundle();
            let v2 = ZkExecutor::hc_hidden_bundle_v2();
            let v3 = ZkExecutor::hc_hidden_bundle_v3();
            let auth = ZkExecutor::hc_auth();
            // The default chain's pair, named or not.
            assert_eq!(chain_guests(None, None).unwrap(), ChainGuests { hc: v3, v3: true });
            assert_eq!(chain_guests(Some(&hex_of(&v3)), Some(&hex_of(&auth))).unwrap(), ChainGuests { hc: v3, v3: true });
            assert_eq!(chain_guests(None, Some(&hex_of(&auth))).unwrap(), ChainGuests { hc: v3, v3: true });
            // A chain without split authorisation: v1 or v2, and no auth guest.
            assert_eq!(chain_guests(Some(&hex_of(&v1)), None).unwrap(), ChainGuests { hc: v1, v3: false });
            assert_eq!(chain_guests(Some(&hex_of(&v2)), None).unwrap(), ChainGuests { hc: v2, v3: false });
            // v3 whose auth guest the node does not name: a spend this wallet cannot authorise.
            let e = chain_guests(Some(&hex_of(&v3)), None).unwrap_err();
            assert!(e.contains("names no auth guest") && e.contains(&hex_of(&auth)), "{e}");
            // v3 beside a foreign auth guest.
            let foreign = hex_of(&[7u32; 8]);
            let e = chain_guests(Some(&hex_of(&v3)), Some(&foreign)).unwrap_err();
            assert!(e.contains(&foreign) && e.contains("update the wallet"), "{e}");
            assert!(chain_guests(None, Some(&foreign)).is_err(), "the default guest is held to the same rule");
            // The reverse: an auth guest beside a v1/v2 bundle guest is no genesis any build cuts.
            for old in [v1, v2] {
                let e = chain_guests(Some(&hex_of(&old)), Some(&hex_of(&auth))).unwrap_err();
                assert!(e.contains("misconfigured or lying"), "{e}");
            }
            // A guest this build does not carry, and digests that are not digests.
            assert!(chain_guests(Some(&hex_of(&[5u32; 8])), None).unwrap_err().contains("bundle guest"));
            assert!(chain_guests(Some("zz"), None).unwrap_err().contains("hc_bundle"));
            assert!(chain_guests(Some(&hex_of(&v3)), Some("zz")).unwrap_err().contains("hc_auth"));
        }

        /// `chain_guests` through `dispatch`, as a shell asks it before building anything: the
        /// chain's guests as `rand_status` spells them (hex, or `null`), and the witness a paired
        /// prover would be sent.
        #[test]
        fn dispatch_chain_guests_names_the_witness_a_prover_would_be_sent() {
            let v2 = hex_of(&ZkExecutor::hc_hidden_bundle_v2());
            let v3 = hex_of(&ZkExecutor::hc_hidden_bundle_v3());
            let auth = hex_of(&ZkExecutor::hc_auth());
            let want_v3 = json!({ "hc_bundle": v3, "hc_auth": auth, "split_authorisation": true, "witness_kind": "viewing_key" });
            assert_eq!(dispatch("chain_guests", &json!({ "hc_bundle": v3, "hc_auth": auth })).unwrap(), want_v3);
            assert_eq!(dispatch("chain_guests", &json!({})).unwrap(), want_v3, "both absent: the default chain's");
            assert_eq!(dispatch("chain_guests", &json!({ "hc_bundle": null, "hc_auth": null })).unwrap(), want_v3);
            assert_eq!(
                dispatch("chain_guests", &json!({ "hc_bundle": v2, "hc_auth": null })).unwrap(),
                json!({ "hc_bundle": v2, "hc_auth": null, "split_authorisation": false, "witness_kind": "spend_key" })
            );
            let e = dispatch("chain_guests", &json!({ "hc_bundle": v3, "hc_auth": null })).unwrap_err();
            assert!(e.contains("names no auth guest"), "{e}");
            let e = dispatch("chain_guests", &json!({ "hc_bundle": v2, "hc_auth": auth })).unwrap_err();
            assert!(e.contains("misconfigured or lying"), "{e}");
            let e = dispatch("chain_guests", &json!({ "hc_bundle": 7 })).unwrap_err();
            assert!(e.contains("hc_bundle must be a string"), "{e}");
        }

        /// The refusals reach the two slow calls before anything is built — through `dispatch`,
        /// as a shell calls them — so none of them costs a proof.
        #[test]
        fn prove_transfer_and_prove_burn_refuse_a_chain_they_cannot_authorise_before_building() {
            let v3 = hex_of(&ZkExecutor::hc_hidden_bundle_v3());
            let v2 = hex_of(&ZkExecutor::hc_hidden_bundle_v2());
            let auth = hex_of(&ZkExecutor::hc_auth());
            for fixture in [fixture_prove_request("test", 0).unwrap(), fixture_burn_request("test").unwrap()] {
                let method = if fixture.get("to_chain").is_some() { "prove_burn" } else { "prove_transfer" };
                let with = |hc: Value, a: Value| {
                    let mut v = fixture.clone();
                    v["hc_bundle"] = hc;
                    v["hc_auth"] = a;
                    dispatch(method, &v)
                };
                let e = with(json!(v3), Value::Null).unwrap_err();
                assert!(e.contains("names no auth guest"), "{method}: {e}");
                let e = with(json!(v3), json!(hex_of(&[9u32; 8]))).unwrap_err();
                assert!(e.contains("update the wallet"), "{method}: {e}");
                let e = with(json!(v2), json!(auth)).unwrap_err();
                assert!(e.contains("misconfigured or lying"), "{method}: {e}");
                let e = with(json!(hex_of(&[5u32; 8])), Value::Null).unwrap_err();
                assert!(e.contains("bundle guest"), "{method}: {e}");
                let e = with(json!("zz"), Value::Null).unwrap_err();
                assert!(e.contains("hc_bundle"), "{method}: {e}");
            }
        }

        /// What a v3 bundle is before any proof: a fresh salt, the commitment to `nk` and that
        /// salt on the bundle, the v3 digest expected, and a witness of `nk ‖ … ‖ salt` in which
        /// the spend key does not appear.
        #[test]
        fn a_v3_bundle_commits_to_nk_and_a_fresh_salt_and_its_witness_holds_no_spend_key() {
            use randprotocol_zkvm::hidden::hidden_input_v3;
            let req: ProveRequest = serde_json::from_value(fixture_prove_request("test", 0).unwrap()).unwrap();
            let (w, b) = transfer_unproven(&req).unwrap();
            let p = &b.prepared;
            assert!(p.v3);
            assert_eq!(p.guest, ZkExecutor::hc_hidden_bundle_v3());
            assert_ne!(p.salt, [0; 8]);
            assert_eq!(p.auth_commit, randprotocol_zkvm::auth::auth_commit(&w.vk.nk, &p.salt));
            let bundle = b.tx.bundle.as_ref().unwrap();
            assert_eq!(bundle.auth_commit, p.auth_commit, "the bundle carries it, inside the binding");
            assert!(bundle.auth_proof.is_empty() && bundle.proof.is_empty(), "nothing is proved yet");
            use randprotocol_core::confidential::ConfidentialExecutor;
            assert_eq!(p.expected, ZkExecutor::new(FriProfile::Test).bundle_digest_v3(&bundle.digest_input()));
            // The witness: 1 212 words, `nk` first, the salt last.
            assert_eq!(p.words.len(), hidden_input_v3::COUNT);
            assert_eq!(p.words.len(), 1212);
            assert_eq!(p.words[hidden_input_v3::NK..hidden_input_v3::NK + 8], w.vk.nk);
            assert_eq!(p.words[hidden_input_v3::SALT..], p.salt);
            assert!(!p.words.windows(8).any(|win| win == w.sk.0), "the spend key is in the v3 witness");
            // A second bundle for the same request draws another salt: a repeated one would
            // repeat `auth_commit` and link the two transactions to one wallet.
            let (_w, again) = transfer_unproven(&req).unwrap();
            assert_ne!(again.prepared.salt, p.salt);
            assert_ne!(again.prepared.auth_commit, p.auth_commit);

            // A chain without split authorisation keeps the old bundle: the spend-key witness,
            // the v1 digest, no commitment.
            let mut v = fixture_prove_request("test", 0).unwrap();
            v["hc_bundle"] = json!(hex_of(&ZkExecutor::hc_hidden_bundle_v2()));
            let old: ProveRequest = serde_json::from_value(v).unwrap();
            let (w, b) = transfer_unproven(&old).unwrap();
            assert!(!b.prepared.v3);
            assert_eq!(b.prepared.words.len(), randprotocol_zkvm::hidden::hidden_input::COUNT);
            assert_eq!(b.prepared.words[..8], w.sk.0);
            assert_eq!(b.tx.bundle.as_ref().unwrap().auth_commit, [0; 8]);
            assert_eq!(b.prepared.salt, [0; 8]);
        }

        /// The auth proof alone — tier 10, a second or so at the test profile: made over the
        /// transaction's binding, it publishes the bundle's commitment, verifies against the auth
        /// guest, and is refused under any other transaction's binding.
        #[test]
        fn the_auth_proof_is_made_here_over_this_transactions_binding() {
            use randprotocol_core::confidential::ConfidentialExecutor;
            let req: ProveRequest = serde_json::from_value(fixture_prove_request("test", 0).unwrap()).unwrap();
            let (w, mut b) = transfer_unproven(&req).unwrap();
            let before = b.tx.binding(&BindingDomain::ChainId);
            let bytes = authorise(&mut b.tx, &b.prepared, &w.sk, FriProfile::Test).unwrap();
            let bundle = b.tx.bundle.as_ref().unwrap();
            assert_eq!(bytes, bundle.auth_proof.len());
            assert!(bytes > 0);
            assert_eq!(b.tx.binding(&BindingDomain::ChainId), before, "the auth proof is outside the binding it is made over");
            let exec = ZkExecutor::new(FriProfile::Test);
            assert_eq!(exec.auth_proof_digest(&bundle.auth_proof).unwrap(), bundle.auth_commit);
            assert_eq!(exec.verify_auth(&ZkExecutor::hc_auth(), &bundle.auth_proof, &before).unwrap(), bundle.auth_commit);
            assert_eq!(exec.auth_gas_limit(&bundle.auth_proof).unwrap(), Some(gas::auth_gas_limit_pin()));
            let mut other = before;
            other[0] ^= 1;
            assert!(exec.verify_auth(&ZkExecutor::hc_auth(), &bundle.auth_proof, &other).is_err());
            // Another wallet's key cannot make this bundle's auth proof: the `c` it publishes is
            // over its own `nk`.
            let (_w2, mut b2) = transfer_unproven(&req).unwrap();
            let e = authorise(&mut b2.tx, &b2.prepared, &wallet(99).sk, FriProfile::Test).unwrap_err();
            assert!(e.contains("commitment this bundle does not carry"), "{e}");
            // A chain without split authorisation gets no auth proof at all.
            let mut v = fixture_prove_request("test", 0).unwrap();
            v["hc_bundle"] = json!(hex_of(&ZkExecutor::hc_hidden_bundle_v2()));
            let old: ProveRequest = serde_json::from_value(v).unwrap();
            let (w, mut b) = transfer_unproven(&old).unwrap();
            assert_eq!(authorise(&mut b.tx, &b.prepared, &w.sk, FriProfile::Test).unwrap(), 0);
            assert!(b.tx.bundle.as_ref().unwrap().auth_proof.is_empty());
        }
    }

    /// Delegated proving: the proof split for a light client (`prepare_*` builds, authorises and
    /// seals, a prover proves, `finish_proof` checks and assembles). Phase 2 — on a
    /// split-authorisation chain the job carries the viewing key, never the spend key.
    mod delegated {
        use super::*;
        use randprotocol_prover::key::ProverKey;
        use randprotocol_prover::wire::{open_job, seal_reply, ProveReply, WitnessKind};
        use randprotocol_zkvm::hidden::{hidden_input, hidden_input_v3};

        fn prover_key() -> ProverKey {
            ProverKey::from_seed([7u8; 64])
        }

        /// A pairing that is NOT the owner's own — what a shared or third-party prover is.
        fn target(ek: &[u8]) -> Value {
            json!({ "kem_ek": hex::encode(ek), "token": hex::encode([9u8; 32]) })
        }

        /// A pairing made from an `own=1` link.
        fn own_target(ek: &[u8]) -> Value {
            json!({ "kem_ek": hex::encode(ek), "token": hex::encode([9u8; 32]), "own": true })
        }

        fn transfer_request(prover: Value) -> (Value, PrepareTransferRequest) {
            let mut v = fixture_prove_request("test", 0).unwrap();
            v["prover"] = prover;
            let r = serde_json::from_value(v.clone()).unwrap();
            (v, r)
        }

        /// The same transfer on a chain WITHOUT split authorisation (bundle guest v2, no auth
        /// guest): the spend-key witness.
        fn old_chain_transfer_request(prover: Value) -> (Value, PrepareTransferRequest) {
            let mut v = fixture_prove_request("test", 0).unwrap();
            v["hc_bundle"] = json!(word8_to_hex(&ZkExecutor::hc_hidden_bundle_v2()));
            v["prover"] = prover;
            let r = serde_json::from_value(v.clone()).unwrap();
            (v, r)
        }

        fn burn_request(prover: Value) -> PrepareBurnRequest {
            let mut v = fixture_burn_request("test").unwrap();
            v["prover"] = prover;
            serde_json::from_value(v).unwrap()
        }

        fn reply_key(p: &Pending) -> [u8; 32] {
            hex::decode(&p.reply_key).unwrap().try_into().unwrap()
        }

        /// The job a split-authorisation chain's prover gets — **any** paired prover, own or not
        /// — and the pending record the client keeps: the viewing key goes out, the spend key
        /// goes nowhere, and the transaction already carries the auth proof made here.
        #[test]
        fn prepare_transfer_seals_a_viewing_key_job_and_nothing_carries_the_spend_key() {
            let key = prover_key();
            let (v, r) = transfer_request(target(key.kem_ek()));
            assert!(!r.prover.own, "not the owner's own prover");
            let out = prepare_transfer(&r).unwrap();
            let job = open_job(key.dk(), &hex::decode(&out.sealed_hex).unwrap()).unwrap();
            assert_eq!(job.witness_kind, WitnessKind::ViewingKey);
            assert_eq!(job.inputs.len(), 1212);
            assert_eq!(job.inputs.len(), hidden_input_v3::COUNT);
            assert_eq!(job.hc_bundle, ZkExecutor::hc_hidden_bundle_v3());
            assert_eq!(job.profile, "test");
            assert_eq!(job.token, [9u8; 32]);
            assert_eq!(hex::encode(job.reply_key), out.pending.reply_key);
            assert_eq!(out.pending.kind, "transfer");
            assert_eq!(out.pending.witness_kind, "viewing_key");
            assert_eq!(out.expected, out.pending.expected);
            assert_eq!(out.pending.hc_bundle, word8_to_hex(&ZkExecutor::hc_hidden_bundle_v3()));

            // The witness: `nk` where the spend key used to be, and no eight consecutive words of
            // it are the spend key's.
            let sender = Wallet::from_hex(v["spend_key"].as_str().unwrap()).unwrap();
            assert_eq!(job.inputs[hidden_input_v3::NK..hidden_input_v3::NK + 8], sender.vk.nk);
            assert!(!job.inputs.windows(8).any(|w| w == sender.sk.0), "the job carries the spend key");

            // The pending transaction: the bundle proof still to come, the auth proof in place —
            // made over the very binding the job names, and publishing the bundle's commitment.
            let tx = Transaction::decode(&hex::decode(&out.pending.tx_hex).unwrap()).unwrap();
            let bundle = tx.bundle.as_ref().unwrap();
            assert!(bundle.proof.is_empty(), "pending carries the transaction without its bundle proof");
            assert_eq!(job.binding, tx.binding(&BindingDomain::ChainId), "the job proves this very transaction");
            let exec = ZkExecutor::new(FriProfile::Test);
            assert_eq!(exec.verify_auth(&ZkExecutor::hc_auth(), &bundle.auth_proof, &tx.binding(&BindingDomain::ChainId)).unwrap(), bundle.auth_commit);
            assert_eq!(bundle.auth_commit, randprotocol_zkvm::auth::auth_commit(&sender.vk.nk, &job.inputs[hidden_input_v3::SALT..].try_into().unwrap()));

            // Neither key is in what the client stores: not the spend key, and not the viewing
            // key either (the prover has it; a session record need not).
            let s = serde_json::to_string(&out.pending).unwrap();
            let sk = v["spend_key"].as_str().unwrap();
            let nk = sender.viewing_key_hex();
            assert!(!s.contains(sk), "pending carries the spend key");
            assert!(!s.contains(&sk[..16]), "pending carries a piece of the spend key");
            assert!(!s.contains(&nk) && !s.contains(&nk[..16]), "pending carries the viewing key");
            assert!(!s.contains("spend_key\":") && !s.contains("inputs") && !s.contains("words"), "{}", &s[..200]);
            // The whole reply a client gets, through `dispatch`, carries no spend key either.
            let whole = dispatch("prepare_transfer", &v).unwrap();
            let whole = serde_json::to_string(&whole["pending"]).unwrap();
            assert!(!whole.contains(sk) && !whole.contains("spend_key\":"));
        }

        #[test]
        fn prepare_burn_seals_a_burn_and_pending_names_its_destination() {
            let key = prover_key();
            let r = burn_request(target(key.kem_ek()));
            let out = prepare_burn(&r).unwrap();
            let job = open_job(key.dk(), &hex::decode(&out.sealed_hex).unwrap()).unwrap();
            assert_eq!(job.inputs.len(), 1212);
            assert_eq!(job.witness_kind, WitnessKind::ViewingKey);
            let sender = Wallet::from_hex(&r.req.spend_key).unwrap();
            assert!(!job.inputs.windows(8).any(|w| w == sender.sk.0), "the job carries the spend key");
            assert_eq!(out.pending.kind, "burn");
            assert_eq!(out.pending.scalars.to_chain, Some(FIXTURE_BURN_TO_CHAIN));
            assert_eq!(out.pending.scalars.token.as_deref(), Some(hex::encode(FIXTURE_BURN_TOKEN).as_str()));
            assert_eq!(out.pending.scalars.payment_slot, None, "a burn pays nobody");
            let tx = Transaction::decode(&hex::decode(&out.pending.tx_hex).unwrap()).unwrap();
            assert!(matches!(tx.action, Action::BridgeBurn { .. }));
            assert_eq!(job.binding, tx.binding(&BindingDomain::ChainId));
            assert!(!tx.bundle.as_ref().unwrap().auth_proof.is_empty(), "a burn is authorised here too");
            assert!(!serde_json::to_string(&out.pending).unwrap().contains(&r.req.spend_key));
        }

        /// The witness kind is the chain's, never the caller's: a request naming the other one is
        /// refused, on both kinds of chain, for a transfer and a burn.
        #[test]
        fn the_witness_kind_follows_the_chains_guest_and_a_request_naming_another_is_refused() {
            let key = prover_key();
            // A split-authorisation chain: the viewing key, named or not…
            let mut t = target(key.kem_ek());
            t["witness_kind"] = json!("viewing_key");
            let (_, r) = transfer_request(t);
            let out = prepare_transfer(&r).unwrap();
            assert_eq!(out.pending.witness_kind, "viewing_key");
            // …and never the spend key, even to the owner's own prover, even when asked.
            for t in [target(key.kem_ek()), own_target(key.kem_ek())] {
                let mut t = t;
                t["witness_kind"] = json!("spend_key");
                let (_, r) = transfer_request(t.clone());
                let e = prepare_transfer(&r).err().unwrap();
                assert!(e.contains("never sends the spend key"), "{e}");
                let e = prepare_burn(&burn_request(t)).err().unwrap();
                assert!(e.contains("never sends the spend key"), "{e}");
            }
            let mut t = target(key.kem_ek());
            t["witness_kind"] = json!("both");
            let (_, r) = transfer_request(t);
            assert!(prepare_transfer(&r).err().unwrap().contains("witness_kind"));
            // A chain without split authorisation: a viewing-key witness cannot prove there.
            let mut t = own_target(key.kem_ek());
            t["witness_kind"] = json!("viewing_key");
            let (_, r) = old_chain_transfer_request(t);
            let e = prepare_transfer(&r).err().unwrap();
            assert!(e.contains("without split authorisation"), "{e}");
        }

        /// A spend-key job — the only job a chain without split authorisation has — goes to a
        /// prover paired as the owner's own and to no other. The core holds that line itself now;
        /// before Phase 2 only the shells did.
        #[test]
        fn a_spend_key_job_goes_only_to_the_owners_own_prover() {
            let key = prover_key();
            let (_, r) = old_chain_transfer_request(target(key.kem_ek()));
            assert_eq!(prepare_transfer(&r).err().unwrap(), NOT_OWN);
            let mut t = target(key.kem_ek());
            t["own"] = json!(false);
            let (_, r) = old_chain_transfer_request(t);
            assert_eq!(prepare_transfer(&r).err().unwrap(), NOT_OWN);
            // Own: the v1/v2 job exactly as Phase 1 sealed it.
            let (v, r) = old_chain_transfer_request(own_target(key.kem_ek()));
            let out = prepare_transfer(&r).unwrap();
            let job = open_job(key.dk(), &hex::decode(&out.sealed_hex).unwrap()).unwrap();
            assert_eq!(job.witness_kind, WitnessKind::SpendKey);
            assert_eq!(job.inputs.len(), hidden_input::COUNT);
            assert_eq!(job.inputs.len(), 1204);
            assert_eq!(out.pending.witness_kind, "spend_key");
            let sender = Wallet::from_hex(v["spend_key"].as_str().unwrap()).unwrap();
            assert_eq!(job.inputs[..8], sender.sk.0);
            let tx = Transaction::decode(&hex::decode(&out.pending.tx_hex).unwrap()).unwrap();
            let bundle = tx.bundle.as_ref().unwrap();
            assert!(bundle.auth_proof.is_empty() && bundle.auth_commit == [0; 8], "no auth fields on such a chain");
            assert!(!serde_json::to_string(&out.pending).unwrap().contains(v["spend_key"].as_str().unwrap()));
        }

        /// This build pays no prover fee: a prover that quotes one is refused before anything is
        /// built, and a quote that does not parse is never read as "free".
        #[test]
        fn a_prover_that_quotes_a_fee_is_refused_before_anything_is_built() {
            let key = prover_key();
            let address = wallet(55).address.to_string();
            let with_fee = |fee: Value| {
                let mut t = target(key.kem_ek());
                t["fee"] = fee;
                let (_, r) = transfer_request(t.clone());
                (prepare_transfer(&r).map(|_| ()), prepare_burn(&burn_request(t)).map(|_| ()))
            };
            // No fee: `null`, absent, or an amount of zero.
            assert_eq!(with_fee(Value::Null), (Ok(()), Ok(())));
            assert_eq!(with_fee(json!({ "amount": "0", "address": address })), (Ok(()), Ok(())));
            // A fee, as `prover_info` spells it: refused, with the amount, for both kinds of job.
            let (t, b) = with_fee(json!({ "amount": "250000000", "address": address }));
            for e in [t.unwrap_err(), b.unwrap_err()] {
                assert!(e.contains("0.25 RAND") && e.contains("does not pay a prover's fee"), "{e}");
            }
            // A quote this wallet cannot read is refused too.
            for odd in [
                json!({ "amount": 250000000u64, "address": address }),
                json!({ "amount": "1e9", "address": address }),
                json!({ "amount": "250000000" }),
                json!({ "amount": "250000000", "address": "rand1nope" }),
                json!("0.25"),
                json!(true),
            ] {
                let (t, _) = with_fee(odd.clone());
                assert!(t.unwrap_err().contains("cannot read"), "{odd}");
            }
        }

        #[test]
        fn prepare_refuses_a_bad_kem_ek() {
            let key = prover_key();
            let (_, r) = transfer_request(json!({ "kem_ek": "zz", "token": hex::encode([9u8; 32]) }));
            assert!(prepare_transfer(&r).err().unwrap().contains("kem_ek"));
            let (_, r) = transfer_request(json!({ "kem_ek": hex::encode([1u8; 10]), "token": hex::encode([9u8; 32]) }));
            let e = prepare_transfer(&r).err().unwrap();
            assert!(e.contains("kem_ek") && e.contains("1184"), "{e}");
            // The right length but not a valid ML-KEM-768 key (every coefficient 0xfff > q).
            let (_, r) = transfer_request(json!({ "kem_ek": hex::encode([0xffu8; 1184]), "token": hex::encode([9u8; 32]) }));
            assert!(prepare_transfer(&r).is_err());
            // A token that is not 32 bytes, and a bundle guest this build does not carry.
            let (_, r) = transfer_request(json!({ "kem_ek": hex::encode(key.kem_ek()), "token": "abcd" }));
            assert!(prepare_transfer(&r).err().unwrap().contains("token"));
            let mut t = target(key.kem_ek());
            t["hc_bundle"] = json!(word8_to_hex(&[5u32; 8]));
            let (_, r) = transfer_request(t);
            assert!(prepare_transfer(&r).err().unwrap().contains("bundle guest"));
        }

        #[test]
        fn prepare_carries_the_chains_bundle_guest() {
            let key = prover_key();
            let v2 = ZkExecutor::hc_hidden_bundle_v2();
            let mut t = own_target(key.kem_ek());
            t["hc_bundle"] = json!(word8_to_hex(&v2));
            let (_, r) = transfer_request(t);
            let out = prepare_transfer(&r).unwrap();
            let job = open_job(key.dk(), &hex::decode(&out.sealed_hex).unwrap()).unwrap();
            assert_eq!(job.hc_bundle, v2);
            assert_eq!(out.pending.hc_bundle, word8_to_hex(&v2));
        }

        #[test]
        fn prepare_takes_the_requests_own_hc_bundle_and_refuses_two_that_disagree() {
            let key = prover_key();
            let v2 = ZkExecutor::hc_hidden_bundle_v2();
            // Only the request names it (the prover target does not): the job carries it.
            let (mut v, _) = transfer_request(own_target(key.kem_ek()));
            v["hc_bundle"] = json!(word8_to_hex(&v2));
            let r: PrepareTransferRequest = serde_json::from_value(v.clone()).unwrap();
            let out = prepare_transfer(&r).unwrap();
            let job = open_job(key.dk(), &hex::decode(&out.sealed_hex).unwrap()).unwrap();
            assert_eq!(job.hc_bundle, v2);
            // Both, and they disagree: refused rather than guessed between.
            v["prover"]["hc_bundle"] = json!(word8_to_hex(&ZkExecutor::hc_hidden_bundle()));
            let r: PrepareTransferRequest = serde_json::from_value(v).unwrap();
            assert!(prepare_transfer(&r).err().unwrap().contains("different bundle guests"));
            // The request's `hc_auth` reaches the delegated path as it does the local one.
            let (mut v, _) = transfer_request(target(key.kem_ek()));
            v["hc_bundle"] = json!(word8_to_hex(&ZkExecutor::hc_hidden_bundle_v3()));
            v["hc_auth"] = Value::Null;
            let r: PrepareTransferRequest = serde_json::from_value(v.clone()).unwrap();
            assert!(prepare_transfer(&r).err().unwrap().contains("names no auth guest"));
            v["hc_auth"] = json!(word8_to_hex(&ZkExecutor::hc_auth()));
            let r: PrepareTransferRequest = serde_json::from_value(v).unwrap();
            prepare_transfer(&r).unwrap();
        }

        /// One real Test-profile proof for the v2 guest through `prove_transfer`: it verifies
        /// against v2 and not against v1, so the request's guest reached the prover.
        #[test]
        #[ignore = "one real Test-profile bundle proof (~100 s); run with --ignored"]
        fn prove_transfer_proves_with_the_requests_guest() {
            let v2 = ZkExecutor::hc_hidden_bundle_v2();
            let mut v = fixture_prove_request("test", 0).unwrap();
            v["hc_bundle"] = json!(word8_to_hex(&v2));
            let req: ProveRequest = serde_json::from_value(v).unwrap();
            let out = prove_transfer(&req).unwrap();
            assert_eq!(out.auth_proof_bytes, 0, "a chain without split authorisation has no auth proof");
            let tx = Transaction::decode(&hex::decode(&out.tx_hex).unwrap()).unwrap();
            let bundle = tx.bundle.as_ref().unwrap();
            let exec = ZkExecutor::new(FriProfile::Test);
            exec.verify_bundle(&v2, &bundle.proof, &tx.binding(&BindingDomain::ChainId)).unwrap();
            assert!(exec.verify_bundle(&ZkExecutor::hc_hidden_bundle(), &bundle.proof, &tx.binding(&BindingDomain::ChainId)).is_err());
        }

        /// The pinned pool: every member's link parses, names that member's pinned URL and key and is
        /// nobody's own — a member re-keyed or moved without its entry changed fails HERE, loudly, by
        /// name — and reaches a client through `version`. The shared key of wallet 0.6.8 is nowhere.
        #[test]
        fn every_pool_member_is_pinned_to_its_own_link_and_reported() {
            let d: Value = serde_json::from_str(TRUSTED_PROVER_POOL_JSON).unwrap();
            let raw = d["members"].as_array().unwrap();
            assert!(raw.len() >= 2, "a pool of one is the shared key again");
            for m in raw {
                let checked = trusted_member(m).unwrap_or_else(|e| panic!("{e}"));
                // The same link through the method a shell reads it with, byte for byte.
                let parsed = dispatch("parse_prover_link", &json!({ "link": m["link"] })).unwrap();
                assert_eq!(parsed["fingerprint"], m["fingerprint"], "member {}", m["name"]);
                assert_eq!(parsed["url"], m["url"], "member {}", m["name"]);
                assert_eq!(parsed["own"], false);
                assert_eq!(dispatch("prover_fingerprint", &json!({ "kem_ek": parsed["kem_ek"] })).unwrap(), m["fingerprint"]);
                assert_ne!(checked["fingerprint"], "RGTF-7HKJ-XZFV-GQ1J", "the 0.6.8 shared key");
                assert!(checked["url"].as_str().unwrap().starts_with("https://prover.randprotocol.org/m/"));
            }
            let mut fps: Vec<&str> = raw.iter().map(|m| m["fingerprint"].as_str().unwrap()).collect();
            fps.sort();
            fps.dedup();
            assert_eq!(fps.len(), raw.len(), "two members share a key");
            let pool = trusted_prover_pool().unwrap();
            assert_eq!(pool["members"].as_array().unwrap().len(), raw.len(), "a member was dropped");
            assert_eq!(constants()["trusted_prover_pool"], pool);
            assert!(constants().get("trusted_prover").is_none(), "the single shared prover is still reported");
            assert!(!TRUSTED_PROVER_POOL_JSON.contains("RGTF-7HKJ-XZFV-GQ1J"));
            let v: Value = serde_json::from_str(&call("version", "{}")).unwrap();
            assert_eq!(v["value"]["trusted_prover_pool"]["members"][0]["fingerprint"], raw[0]["fingerprint"]);
        }

        /// One member edited without its fingerprint is refused by name, and only it: the rest of
        /// the pool still reports.
        #[test]
        fn a_member_whose_link_and_fingerprint_disagree_is_refused_by_name() {
            let d: Value = serde_json::from_str(TRUSTED_PROVER_POOL_JSON).unwrap();
            let mut m = d["members"][0].clone();
            m["fingerprint"] = json!("ZZZZ-ZZZZ-ZZZZ-ZZZZ");
            let err = trusted_member(&m).unwrap_err().to_string();
            assert!(err.contains(m["name"].as_str().unwrap()) && err.contains("pinned fingerprint"), "{err}");
            let mut moved = d["members"][1].clone();
            moved["url"] = json!("https://elsewhere.example");
            assert!(trusted_member(&moved).unwrap_err().to_string().contains("pinned URL"));
        }

        #[test]
        fn parse_prover_link_reads_the_vendored_link_and_its_fingerprint() {
            use randprotocol_prover::pairing::PairingLink;
            let key = prover_key();
            let link = PairingLink { kem_ek: key.kem_ek().to_vec(), url: "http://127.0.0.1:8546".into(), token: [3u8; 32], own: true };
            let v = dispatch("parse_prover_link", &json!({ "link": link.format() })).unwrap();
            assert_eq!(v["kem_ek"], hex::encode(key.kem_ek()));
            assert_eq!(v["url"], "http://127.0.0.1:8546");
            assert_eq!(v["token"], hex::encode([3u8; 32]));
            assert_eq!(v["own"], true);
            assert_eq!(v["fingerprint"], key.fingerprint().to_string());
            let fp = dispatch("prover_fingerprint", &json!({ "kem_ek": hex::encode(key.kem_ek()) })).unwrap();
            assert_eq!(fp, v["fingerprint"]);
            // Not own by default; malformed links and keys are refused.
            let link = PairingLink { own: false, ..link };
            assert_eq!(dispatch("parse_prover_link", &json!({ "link": link.format() })).unwrap()["own"], false);
            assert!(dispatch("parse_prover_link", &json!({ "link": "https://example.com" })).is_err());
            assert!(dispatch("prover_fingerprint", &json!({ "kem_ek": "abcd" })).err().unwrap().contains("1184"));
            // A pinned vector, shared with the JS integration test (web/wallet/test): 1 184 bytes
            // of 0x07. Not a valid ML-KEM key — the link parser checks only the length.
            let fp = dispatch("prover_fingerprint", &json!({ "kem_ek": "07".repeat(1184) })).unwrap();
            assert_eq!(fp, "Z254-BQX0-VPMT-8YJR");
        }

        #[test]
        fn prepare_defaults_max_proof_bytes_to_the_vendored_cap() {
            let key = prover_key();
            let (_, r) = transfer_request(target(key.kem_ek()));
            assert!(r.max_proof_bytes.is_none());
            assert_eq!(prepare_transfer(&r).unwrap().pending.max_proof_bytes as usize, gas::MAX_PROOF_BYTES);
            assert_eq!(prepare_burn(&burn_request(target(key.kem_ek()))).unwrap().pending.max_proof_bytes as usize, gas::MAX_PROOF_BYTES);
            let (mut v, _) = transfer_request(target(key.kem_ek()));
            v["max_proof_bytes"] = json!(1_500_000);
            let r: PrepareTransferRequest = serde_json::from_value(v).unwrap();
            assert_eq!(prepare_transfer(&r).unwrap().pending.max_proof_bytes, 1_500_000);
        }

        #[test]
        fn finish_proof_refuses_a_foreign_or_malformed_reply() {
            let key = prover_key();
            let (_, r) = transfer_request(target(key.kem_ek()));
            let pending = prepare_transfer(&r).unwrap().pending;
            let rk = reply_key(&pending);
            let expected = word8_from_hex(&pending.expected).unwrap();
            let finish = |p: &Pending, reply: Vec<u8>| finish_proof(&FinishRequest { pending: p.clone(), reply_hex: hex::encode(reply) });

            // A proof that is not one: refused where its digest is read. (The digest comparisons
            // need a real proof; the ignored round trip below covers them.)
            let mut wrong = expected;
            wrong[0] ^= 1;
            let e = finish(&pending, seal_reply(&rk, &ProveReply { proof: vec![0; 64], digest: wrong, tier: 14 })).err().unwrap();
            assert!(e.contains("does not decode as a bundle proof"), "{e}");
            // A pending that already carries a proof is refused before any reply is opened.
            let mut proved = pending.clone();
            let mut tx = Transaction::decode(&hex::decode(&proved.tx_hex).unwrap()).unwrap();
            tx.bundle.as_mut().unwrap().proof = vec![1];
            proved.tx_hex = hex::encode(tx.encode());
            let e = finish(&proved, vec![]).err().unwrap();
            assert!(e.contains("already carries a proof"), "{e}");
            // Sealed under another key.
            let e = finish(&pending, seal_reply(&[3u8; 32], &ProveReply { proof: vec![0; 64], digest: expected, tier: 14 }))
                .err()
                .unwrap();
            assert!(e.contains("does not open"), "{e}");
            // Not hex at all.
            let e = finish_proof(&FinishRequest { pending: pending.clone(), reply_hex: "zz".into() }).err().unwrap();
            assert!(e.contains("hex"), "{e}");
            // One byte over the cap, the right digest: refused on its size, before anything decodes it.
            let over = vec![0u8; pending.max_proof_bytes as usize + 1];
            let e = finish(&pending, seal_reply(&rk, &ProveReply { proof: over, digest: expected, tier: 14 })).err().unwrap();
            assert!(e.contains("bytes") && e.contains(&pending.max_proof_bytes.to_string()), "{e}");
            assert!(!e.contains("digest") && !e.contains("verify"), "the size cap comes first: {e}");
            // A pending of a kind this build does not assemble.
            let mut odd = pending.clone();
            odd.kind = "swap".into();
            let e = finish(&odd, seal_reply(&rk, &ProveReply { proof: vec![0; 64], digest: expected, tier: 14 })).err().unwrap();
            assert!(e.contains("kind"), "{e}");
        }

        /// A v3 pending transaction must still carry the auth proof `prepare_*` made, publishing
        /// its own commitment — checked before the prover's reply is opened, so a record that
        /// lost it (or had it swapped) never reaches a node as a transaction it refuses.
        #[test]
        fn finish_proof_refuses_a_pending_transaction_whose_auth_proof_is_gone_or_foreign() {
            let key = prover_key();
            let (_, r) = transfer_request(target(key.kem_ek()));
            let pending = prepare_transfer(&r).unwrap().pending;
            let rk = reply_key(&pending);
            let expected = word8_from_hex(&pending.expected).unwrap();
            let reply = || hex::encode(seal_reply(&rk, &ProveReply { proof: vec![0; 64], digest: expected, tier: 14 }));
            let with_tx = |edit: &dyn Fn(&mut Bundle)| {
                let mut p = pending.clone();
                let mut tx = Transaction::decode(&hex::decode(&p.tx_hex).unwrap()).unwrap();
                edit(tx.bundle.as_mut().unwrap());
                p.tx_hex = hex::encode(tx.encode());
                finish_proof(&FinishRequest { pending: p, reply_hex: reply() }).err().unwrap()
            };
            let e = with_tx(&|b| b.auth_proof.clear());
            assert!(e.contains("carries no auth proof"), "{e}");
            let e = with_tx(&|b| b.auth_proof = vec![0; 64]);
            assert!(e.contains("auth proof does not decode"), "{e}");
            // Another bundle's (real) auth proof: it decodes, and publishes another commitment.
            let (_, r2) = transfer_request(target(key.kem_ek()));
            let other = prepare_transfer(&r2).unwrap().pending;
            let other_tx = Transaction::decode(&hex::decode(&other.tx_hex).unwrap()).unwrap();
            let foreign = other_tx.bundle.unwrap().auth_proof;
            let e = with_tx(&|b| b.auth_proof = foreign.clone());
            assert!(e.contains("publishes a commitment its bundle does not carry"), "{e}");
            // The untouched pending gets past these checks, to the reply (which is not a proof).
            let e = finish_proof(&FinishRequest { pending: pending.clone(), reply_hex: reply() }).err().unwrap();
            assert!(e.contains("does not decode as a bundle proof"), "{e}");
            // And a pre-v3 pending must carry no auth fields at all.
            let (_, old) = old_chain_transfer_request(own_target(key.kem_ek()));
            let old = prepare_transfer(&old).unwrap().pending;
            let mut p = old.clone();
            let mut tx = Transaction::decode(&hex::decode(&p.tx_hex).unwrap()).unwrap();
            tx.bundle.as_mut().unwrap().auth_proof = foreign;
            p.tx_hex = hex::encode(tx.encode());
            let rk = reply_key(&old);
            let reply = hex::encode(seal_reply(&rk, &ProveReply { proof: vec![0; 64], digest: [0; 8], tier: 14 }));
            let e = finish_proof(&FinishRequest { pending: p, reply_hex: reply }).err().unwrap();
            assert!(e.contains("its bundle guest takes none"), "{e}");
        }

        /// The one real proof: made here on the build's own **viewing-key** witness, exactly as a
        /// prover that holds no spend key makes it, sealed as that prover seals it, and handed to
        /// `finish_proof` — whose result must be `prove_transfer`'s own assembly over the same
        /// build and proofs, field for field, and a transaction a chain-18-shaped ledger admits.
        #[test]
        #[ignore = "one real Test-profile bundle proof (~100 s); run with --ignored"]
        fn finish_proof_matches_prove_transfer_field_for_field() {
            let key = prover_key();
            let (_, r) = transfer_request(target(key.kem_ek()));
            let target = check_target(&r.prover, None, None).unwrap();
            assert_eq!(target.kind, WitnessKind::ViewingKey);
            let (w, mut b) = build_transfer_unproven(&r.req, &target.guests).unwrap();
            let out = prepare_transfer_with(&w, &mut b, &target, r.max_proof_bytes).unwrap();
            assert!(b.prepared.words.is_empty(), "the witness moved into the job, which zeroizes it");
            // The prover's side: nothing but the opened job.
            let job = open_job(key.dk(), &hex::decode(&out.sealed_hex).unwrap()).unwrap();
            let binding = b.tx.binding(&BindingDomain::ChainId);
            assert_eq!(job.binding, binding);
            let (proof, digest, tier) =
                prove_bundle_for(&job.hc_bundle, FriProfile::Test, &job.inputs, &job.binding, Backend::Cpu).unwrap();
            assert_eq!(word8_to_hex(&digest), out.expected);

            // `prove_transfer`'s path: `prove_transaction` fills both proofs in (the auth proof is
            // already in `b.tx`, from the prepare), then the result is assembled from the scalars.
            let proof_bytes = proof.len();
            b.tx.bundle.as_mut().unwrap().proof = proof.clone();
            let want = serde_json::to_value(transfer_result(&transfer_scalars(&b), &b.tx, tier, proof_bytes)).unwrap();
            assert!(want["auth_proof_bytes"].as_u64().unwrap() > 0);

            let rk = reply_key(&out.pending);
            let finish = |p: &Pending, reply: &ProveReply| {
                finish_proof(&FinishRequest { pending: p.clone(), reply_hex: hex::encode(seal_reply(&rk, reply)) })
            };
            // Constraint set 8: the proof declares the bundle guest's ceiling, the chain's pin.
            assert_eq!(ZkExecutor::new(FriProfile::Test).bundle_gas_limit(&proof).unwrap(), Some(gas::bundle_gas_limit_pin()));
            let good = ProveReply { proof: proof.clone(), digest, tier };
            let got = finish(&out.pending, &good).unwrap();
            assert_eq!(got, want);
            // Through `dispatch`, as a client calls it.
            let via = dispatch(
                "finish_proof",
                &json!({ "pending": out.pending, "reply_hex": hex::encode(seal_reply(&rk, &good)) }),
            )
            .unwrap();
            assert_eq!(via, want);
            // What came out is a transaction a split-authorisation chain admits: the fixture's two
            // leaves are the whole tree, at indices 0 and 1.
            let exec = ZkExecutor::new(FriProfile::Test);
            let mut leaves: Vec<(u64, Word8)> =
                r.req.inputs.iter().map(|i| (i.note.index, word8_from_hex(&i.note.cm).unwrap())).collect();
            leaves.sort_by_key(|(i, _)| *i);
            let leaves: Vec<Word8> = leaves.into_iter().map(|(_, cm)| cm).collect();
            let mut ledger = chain18_ledger(&exec, &leaves, r.req.anchor_height);
            // The fixture seals the legacy envelope (it names no `envelope_bytes`).
            ledger.set_envelope_bytes(None);
            let done = Transaction::decode(&hex::decode(got["tx_hex"].as_str().unwrap()).unwrap()).unwrap();
            ledger.validate(&done, &exec).expect("the delegated transaction is admitted");

            // A real proof whose reply claims another digest.
            let mut lie = digest;
            lie[3] ^= 1;
            let e = finish(&out.pending, &ProveReply { proof: proof.clone(), digest: lie, tier }).err().unwrap();
            assert!(e.contains("claimed digest"), "{e}");
            // A real proof whose published digest is not the one this pending expects.
            let mut other_expected = out.pending.clone();
            let mut exp = word8_from_hex(&other_expected.expected).unwrap();
            exp[5] ^= 1;
            other_expected.expected = word8_to_hex(&exp);
            let e = finish(&other_expected, &good).err().unwrap();
            assert!(e.contains("did not build"), "{e}");
            // A reply claiming a tier other than the pinned bundle tier, before any verify.
            assert_eq!(tier, BUNDLE_PROOF_TIER);
            let e = finish(&out.pending, &ProveReply { proof: proof.clone(), digest, tier: 13 }).err().unwrap();
            assert!(e.contains("tier 13"), "{e}");
            // The same proof against another transaction (the chain id moved): the digest still
            // matches — it covers the bundle, not the chain — so only the verify refuses it.
            // The fixture's chain is chain-id bound (14–19); the next one binds its genesis
            // (BIND-1), so the moved pending names one, as a pending for that chain always does —
            // without it `finish_proof` refuses before the verify, which is not what is tested here.
            let mut other = out.pending.clone();
            let mut tx = Transaction::decode(&hex::decode(&other.tx_hex).unwrap()).unwrap();
            tx.chain_id += 1;
            other.tx_hex = hex::encode(tx.encode());
            if !CHAIN_ID_BINDING_CHAIN_IDS.contains(&tx.chain_id) {
                other.genesis = Some(hex::encode([0x5a; 32]));
            }
            let e = finish(&other, &good).err().unwrap();
            assert!(e.contains("does not verify"), "{e}");
            // And BIND-1 still holds: the same move without a genesis is refused before any verify.
            if !CHAIN_ID_BINDING_CHAIN_IDS.contains(&tx.chain_id) {
                let mut bare = other.clone();
                bare.genesis = None;
                let e = finish(&bare, &good).err().unwrap();
                assert!(e.contains("BIND-1"), "{e}");
            }
        }
    }

    /// RPL-2: planning, proving and delegating an `Invoke`, and what the chain does with it.
    mod rpl2 {
        use super::*;
        use randprotocol_core::confidential::{ConfidentialError, StubExecutor};
        use randprotocol_core::ledger::program_state::payout_commitment;
        use randprotocol_core::ledger::tokens::{MintAuthority, TokenRegistry};
        use randprotocol_core::ProgramRecord;
        use randprotocol_core::notes::FullTree;
        use randprotocol_core::program::CallOutcome;
        use randprotocol_core::types::{CoveredBundle, DeclaredShape};
        use randprotocol_prover::key::ProverKey;
        use randprotocol_prover::wire::{open_job, seal_reply, ProveReply};
        use randprotocol_zkvm::guests;

        const REG_FEE: u64 = 1_000_000_000;
        const CELL_FEE: u64 = 10_000_000;
        /// Generous: a call at tier 10 or 12 and a cell, whatever the gas section prices.
        const FEE: u64 = 2_000_000_000;

        fn key(n: u32) -> Word8 {
            [n, 0, 0, 0, 0, 0, 0, 0]
        }

        fn cell_hex(k: u32, v: u32) -> CellHex {
            CellHex { key: word8_to_hex(&key(k)), value: word8_to_hex(&[v, 0, 0, 0, 0, 0, 0, 0]) }
        }

        fn counter() -> (Program, ProgramId) {
            let p = guests::rpl2_counter();
            (p.clone(), program_id_with_public(p.base_pc, &p.words, &[]))
        }

        /// The counter's transition — `from` → `from + 1` in cell 1 — with whatever burns and
        /// payouts the test adds: the counter checks the counts of reads and writes and the
        /// value, nothing else (`guests::rpl2_counter`'s doc), so it stands in for a program
        /// that takes deposits and pays out.
        fn request(from: u32, inflow: Value, pays: Value, mints: Value) -> Value {
            let (p, id) = counter();
            json!({
                "program": id.to_hex(),
                "program_code": { "base_pc": p.base_pc, "words": p.words },
                "public_hex": "",
                "private_inputs": [],
                "reads": [cell_hex(1, from)],
                "writes": [cell_hex(1, from + 1)],
                "inflow": inflow,
                "pays": pays,
                "mints": mints,
            })
        }

        #[test]
        fn plan_invoke_burns_a_token_and_rand_in_one_bundle() {
            let notes = vec![owned(0, 1, 500), owned(1, 0, 3_000_000_000), owned(2, 1, 20)];
            // A token deposit AND a RAND deposit beside the fee: the token from slots 0–1, the
            // fee and the RAND burn from slots 2–3.
            let plan = plan_invoke(&notes, 1_000_000_000, 1, 200, gas::BUNDLE_BASE).unwrap();
            assert_eq!(plan.inputs.iter().map(|n| n.index).collect::<Vec<_>>(), vec![0]);
            assert_eq!(plan.fee_inputs.iter().map(|n| n.index).collect::<Vec<_>>(), vec![1]);
            assert_eq!(plan.need, "200");
            assert_eq!(plan.change, "300");
            assert_eq!(plan.fee_change, (3_000_000_000u64 - 1_000_000_000 - gas::BUNDLE_BASE).to_string());
            assert_eq!(plan.proofs, 1);
            // RAND alone: `plan_transfer`'s RAND shape, the deposit beside the fee.
            let plan = plan_invoke(&notes, 1_000_000_000, 0, 0, gas::BUNDLE_BASE).unwrap();
            assert_eq!(plan.inputs.iter().map(|n| n.index).collect::<Vec<_>>(), vec![1]);
            assert!(plan.fee_inputs.is_empty());
            assert_eq!(plan.need, (1_000_000_000 + gas::BUNDLE_BASE).to_string());
            assert_eq!(plan.change, (3_000_000_000u64 - 1_000_000_000 - gas::BUNDLE_BASE).to_string());
            assert_eq!(plan.fee_change, "0");
            // Nothing burned: a call that only reads and writes still pays its fee.
            let plan = plan_invoke(&notes, 0, 0, 0, gas::BUNDLE_BASE).unwrap();
            assert_eq!(plan.need, gas::BUNDLE_BASE.to_string());
            // The refusals: RAND as `burn_a`, a fee under the floor, no RAND for the fee.
            assert_eq!(plan_invoke(&notes, 0, 0, 5, gas::BUNDLE_BASE).unwrap_err(), RAND_NOT_BURN_A);
            assert!(plan_invoke(&notes, 0, 1, 5, gas::BUNDLE_BASE - 1).unwrap_err().contains("bundle floor"));
            assert_eq!(plan_invoke(&[owned(0, 1, 500)], 0, 1, 5, gas::BUNDLE_BASE).unwrap_err(), NO_SPENDABLE_RAND);
            // Through `dispatch`, amounts as strings, the burns optional.
            let v = dispatch(
                "plan_invoke",
                &json!({ "notes": notes, "burn_r": "1000000000", "burn_asset": 1, "burn_a": "200", "fee": gas::BUNDLE_BASE.to_string() }),
            )
            .unwrap();
            assert_eq!(v["change"], "300");
            let v = dispatch("plan_invoke", &json!({ "notes": notes, "fee": gas::BUNDLE_BASE.to_string() })).unwrap();
            assert_eq!(v["need"], gas::BUNDLE_BASE.to_string());
            assert!(dispatch("plan_invoke", &json!({ "notes": notes, "burn_a": 5, "fee": "1000000" })).is_err(), "a number is not an amount");
        }

        #[test]
        fn dry_run_says_the_tier_and_refuses_a_transition_the_program_does_not_accept() {
            let ok: TransitionRequest = serde_json::from_value(request(41, json!({}), json!([]), json!([]))).unwrap();
            let run = dry_run_invoke(&ok).unwrap();
            assert_eq!(run.context_words, CONTEXT_HEADER_WORDS + 32);
            assert!(randprotocol_zkvm::machine::TIERS.contains(&(run.tier as usize)));
            assert!(run.gas > 0 && run.gas <= run.gas_limit && run.gas_limit <= run.gas_max);
            // 41 → 43 is not a step: no run, so no proof, said before anything is built.
            let mut bad = request(41, json!({}), json!([]), json!([]));
            bad["writes"] = json!([cell_hex(1, 43)]);
            let e = dispatch("dry_run_invoke", &bad).unwrap_err();
            assert!(e.contains("does not accept"), "{e}");
            // The cheap shape rules, in the ledger's words, before the emulator runs.
            let mut two = request(41, json!({}), json!([]), json!([]));
            two["reads"] = json!([cell_hex(2, 0), cell_hex(1, 41)]);
            assert!(dispatch("dry_run_invoke", &two).unwrap_err().contains("strictly ascending"));
            let mut rand = request(41, json!({ "rand": "0", "asset": 0, "amount": "5", "kind": "deposit" }), json!([]), json!([]));
            assert_eq!(dispatch("dry_run_invoke", &rand).unwrap_err(), RAND_NOT_BURN_A);
            rand["inflow"] = json!({ "asset": 1, "amount": "5", "kind": "none" });
            assert!(dispatch("dry_run_invoke", &rand).unwrap_err().contains("inflow"));
            let mut zero = request(41, json!({}), json!([{ "asset": 0, "amount": "0" }]), json!([]));
            assert!(dispatch("dry_run_invoke", &zero).unwrap_err().contains("payout of zero"));
            zero["pays"] = json!((0..5).map(|_| json!({ "asset": 0, "amount": "1" })).collect::<Vec<_>>());
            assert!(dispatch("dry_run_invoke", &zero).unwrap_err().contains("at most 4"));
            // A node serving other code for the id is caught before anything is proved.
            let mut forged = request(41, json!({}), json!([]), json!([]));
            forged["program_code"]["words"][0] = json!(0x13);
            assert!(dispatch("dry_run_invoke", &forged).unwrap_err().contains("do not hash to program"));
        }

        /// The executor a deploy under a stub bundle proof goes through: the zkVM's own code
        /// commitment (`check_program` — the record the invoke's proof is checked against) and
        /// its hashes, the stub's bundle verification. A test's way of deploying a program into
        /// a ledger without proving a bundle for it.
        struct DeployExec<'a>(&'a ZkExecutor);

        impl ConfidentialExecutor for DeployExec<'_> {
            fn check_program(&self, base_pc: u32, words: &[u32]) -> std::result::Result<Vec<u8>, ConfidentialError> {
                self.0.check_program(base_pc, words)
            }
            fn verify_call(&self, program: &ProgramRecord, proof: &[u8]) -> std::result::Result<CallOutcome, ConfidentialError> {
                self.0.verify_call(program, proof)
            }
            fn public_digest(&self, words: &[u32]) -> Word8 {
                self.0.public_digest(words)
            }
            fn node_hash(&self, left: &Word8, right: &Word8) -> Word8 {
                self.0.node_hash(left, right)
            }
            fn hash_domain(&self, domain: u32, msg: &[u32]) -> Word8 {
                self.0.hash_domain(domain, msg)
            }
            fn note_commitment(&self, pk: &Word8, from: &Word8, amount: u64, asset: u32, time: u32, r: &Word8) -> Word8 {
                self.0.note_commitment(pk, from, amount, asset, time, r)
            }
            fn bundle_digest(&self, input: &randprotocol_core::notes::BundleDigestInput) -> Word8 {
                StubExecutor.bundle_digest(input)
            }
            fn bundle_digest_v3(&self, input: &randprotocol_core::notes::BundleDigestInput) -> Word8 {
                StubExecutor.bundle_digest_v3(input)
            }
            fn bundle_proof_digest(&self, hc: &Word8, proof: &[u8]) -> std::result::Result<Word8, ConfidentialError> {
                StubExecutor.bundle_proof_digest(hc, proof)
            }
            fn auth_proof_digest(&self, proof: &[u8]) -> std::result::Result<Word8, ConfidentialError> {
                StubExecutor.auth_proof_digest(proof)
            }
            fn verify_auth(&self, hc: &Word8, proof: &[u8], binding: &[u32; TX_BINDING_WORDS]) -> std::result::Result<Word8, ConfidentialError> {
                StubExecutor.verify_auth(hc, proof, binding)
            }
            // Constraint set 9 (fullnode e34117be): the auth proof's shape and the msauth key, the
            // wrapped executor's (a deploy proves no multisig authorisation; none is called).
            fn auth_header(&self, proof: &[u8]) -> std::result::Result<(randprotocol_core::confidential::AuthShape, Word8, Option<u64>), ConfidentialError> {
                self.0.auth_header(proof)
            }
            fn warm_auth_multisig(&self) {
                self.0.warm_auth_multisig()
            }
            fn auth_multisig_key_ready(&self) -> bool {
                self.0.auth_multisig_key_ready()
            }
            fn install_msauth_vk(&self, blob: &[u8]) -> std::result::Result<(), String> {
                // The trait's, not ZkExecutor's inherent method of the same name (a typed error).
                ConfidentialExecutor::install_msauth_vk(self.0, blob)
            }
            fn enable_auth_multisig(&self) {
                self.0.enable_auth_multisig()
            }
            fn build_msauth_key(&self) -> std::result::Result<(), String> {
                self.0.build_msauth_key()
            }
            fn verify_bundle(&self, hc: &Word8, proof: &[u8], binding: &[u32; TX_BINDING_WORDS]) -> std::result::Result<(), ConfidentialError> {
                StubExecutor.verify_bundle(hc, proof, binding)
            }
            fn aggregate_program_digest(&self, shape: &DeclaredShape) -> std::result::Result<[u64; 4], ConfidentialError> {
                StubExecutor.aggregate_program_digest(shape)
            }
            fn verify_aggregate(&self, shape: &DeclaredShape, covered: &[CoveredBundle], proof: &[u8], binding: &[u32; 8]) -> std::result::Result<Vec<[u32; 8]>, ConfidentialError> {
                StubExecutor.verify_aggregate(shape, covered, proof, binding)
            }
        }

        /// A stub-proved bundle for the set-up transactions, `program_state.rs`'s own `bundle`:
        /// the ledger's newest anchor, dummy nullifiers and commitments, tiny envelopes.
        fn stub_bundle(l: &randprotocol_core::Ledger, seed: u32, fee: u64) -> Bundle {
            let env = || Envelope { kem_ct: vec![1; 8], to_receiver: vec![], to_sender: vec![], body: vec![2; 8] };
            let mut b = Bundle {
                anchor: l.anchors().back().expect("an anchor").1,
                nullifiers: [[seed; 8], [seed + 1; 8], [seed + 2; 8], [seed + 3; 8]],
                commitments: [[seed + 4; 8], [seed + 5; 8], [seed + 6; 8], [seed + 7; 8]],
                fee,
                burn_a: 0,
                burn_r: 0,
                burn_asset: 0,
                time: l.height() as u32,
                envelopes: [env(), env(), env(), env()],
                proof: vec![],
                auth_commit: [0; 8],
                auth_proof: Vec::new(),
            };
            let d = StubExecutor.bundle_digest(&b.digest_input());
            b.proof = StubExecutor::make_bundle_proof(&ZkExecutor::hc_hidden_bundle_v3(), &d, &[0; 8]);
            b
        }

        /// A chain-18-shaped ledger with a `program_state` section, the counter deployed and two
        /// of its own tokens registered (1: what the wallet deposits, 2: what the program mints)
        /// — `program_state.rs`'s `ledger_with`, on this crate's `chain18_ledger`. The wallet's
        /// leaves go in first and the anchor is recorded over them, so the tree the wallet
        /// witnessed against is one the ledger still accepts after the set-up transactions
        /// appended theirs.
        fn rpl2_ledger(exec: &ZkExecutor, leaves: &[Word8], height: u64) -> (randprotocol_core::Ledger, ProgramId) {
            let (program, id) = counter();
            let proposer = randprotocol_core::crypto::Keypair::from_seed([1; 32]).unwrap();
            let entry = randprotocol_core::ledger::ValidatorEntry {
                public_key: proposer.public_key().clone(),
                stake: 10,
                pending: Vec::new(),
                rewards: 0,
                payout: ShieldedAddress { pk: [1; 8], kem_ek: vec![2; 32] },
                nonce: 0,
                activation_epoch: 0,
            };
            let mut l = randprotocol_core::Ledger::new(
                TEST_CHAIN_ID,
                ZkExecutor::hc_hidden_bundle_v3(),
                [(proposer.address(), entry)].into_iter().collect(),
                exec,
            );
            l.set_tokens(Some(TokenRegistry::new(REG_FEE)));
            l.set_program_state(Some(program_state::ProgramState::from_config(&program_state::ProgramStateConfig { cell_fee: CELL_FEE, refuse_panics: false, reference_block_window: 0 })));
            l.set_genesis_supply(1_000_000_000_000, 10);
            for cm in leaves {
                l.deposit(*cm, exec).unwrap();
            }
            l.record_anchor(1);
            l.set_height(height);
            l.set_timestamp_ms(1_000_000);
            let deploy_exec = DeployExec(exec);
            let deploy = Action::Deploy { base_pc: program.base_pc, words: program.words.clone(), public: vec![] };
            let fee = gas::fee_floor(&deploy);
            let tx = StubExecutor::bound(Transaction::shielded(TEST_CHAIN_ID, stub_bundle(&l, 900, fee), deploy));
            l.apply_tx(&tx, &proposer.address(), &deploy_exec).expect("the counter deploys");
            assert_eq!(l.program(&id).map(|r| r.words.len()), Some(program.words.len()));
            for seed in [910u32, 920] {
                let register = Action::RegisterToken {
                    name: "Durian".into(),
                    symbol: "DUR".into(),
                    decimals: 6,
                    authority: MintAuthority::Program(id),
                    initial: None,
                    salt: [seed as u8; 32],
                    index: l.tokens().unwrap().next_index(),
                };
                let tx = StubExecutor::bound(Transaction::shielded(TEST_CHAIN_ID, stub_bundle(&l, seed, gas::BUNDLE_BASE + REG_FEE), register));
                l.apply_tx(&tx, &proposer.address(), &deploy_exec).expect("the program's token registers");
            }
            assert_eq!(l.tokens().unwrap().next_index(), 3, "tokens 1 and 2 are the program's");
            // Now the chain-18 shape the wallet proves for: split authorisation, the gas pins,
            // the memo envelope.
            l.set_hc_auth(Some(ZkExecutor::hc_auth()));
            l.set_envelope_bytes(Some(randprotocol_core::notes::MEMO_ENVELOPE_BYTES));
            let gas: gas::GasConfig = serde_json::from_value(json!({
                "gas_price": "100", "byte_price": "800", "bundle_gas_limit": gas::bundle_gas_limit_pin(), "metering": "circuit",
            }))
            .unwrap();
            l.set_gas(Some(gas));
            (l, id)
        }

        /// The whole invoke, delegated, against a real tree and a ledger with the section — the
        /// one path a browser wallet takes: `prepare_invoke` makes the call proof and the auth
        /// proof here and seals the bundle's viewing-key witness; a prover proves the bundle;
        /// `finish_proof` checks the reply and assembles the result; the chain admits and
        /// applies the transaction — the vault credited, the cell written, the payout notes
        /// appended at the bundle's time — and the wallet finds its payout notes both ways.
        #[test]
        fn an_invoke_burns_a_token_and_rand_and_the_chain_pays_out_at_the_bundles_time() {
            let alice = wallet(31);
            let exec = ZkExecutor::new(FriProfile::Test);
            let token = Note::new(alice.vk.pk(), [0; 8], 500, 1, 1);
            let rand = Note::new(alice.vk.pk(), [0; 8], 3_000_000_000, 0, 1);
            let leaves = vec![token.commitment(), rand.commitment()];
            let tree = FullTree::new(leaves.clone(), &exec);
            let root = tree.root();
            let path = |i: u64| -> Vec<String> { tree.path(i).unwrap().iter().map(word8_to_hex).collect() };
            let notes = vec![owned_note(&alice, 0, 1, token.commitment(), token), owned_note(&alice, 1, 1, rand.commitment(), rand)];
            let (ledger, id) = rpl2_ledger(&exec, &leaves, 40);

            // What the dapp sends: a deposit of 200 of token 1 and 1 RAND, 10 RAND paid back out
            // of the vault, 40 of token 2 minted — the counter ignores all of it and steps the absent cell (zero) to 1.
            let plan = plan_invoke(&notes, 1_000_000_000, 1, 200, FEE).unwrap();
            let call = request(
                0,
                json!({ "rand": "1000000000", "asset": 1, "amount": "200", "kind": "deposit" }),
                json!([{ "asset": 0, "amount": "10" }]),
                json!([{ "asset": 2, "amount": "40" }]),
            );
            let run: InvokeDryRun = serde_json::from_value(dispatch("dry_run_invoke", &call).unwrap()).unwrap();
            let prover = ProverKey::from_seed([7u8; 64]);
            let mut req = call.clone();
            for (k, v) in [
                ("spend_key", json!(alice.spend_key_hex())),
                ("chain_id", json!(TEST_CHAIN_ID)),
                ("fee", json!(FEE.to_string())),
                ("tier", json!(run.tier)),
                ("gas_limit", json!(run.gas_limit)),
                ("anchor_height", json!(40)),
                ("anchor_root", json!(word8_to_hex(&root))),
                ("inputs", json!(plan.inputs.iter().map(|n| json!({ "note": n, "path": path(n.index) })).collect::<Vec<_>>())),
                ("fee_inputs", json!(plan.fee_inputs.iter().map(|n| json!({ "note": n, "path": path(n.index) })).collect::<Vec<_>>())),
                ("profile", json!("test")),
                ("envelope_bytes", json!(1860)),
                ("hc_bundle", json!(word8_to_hex(&ZkExecutor::hc_hidden_bundle_v3()))),
                ("hc_auth", json!(word8_to_hex(&ZkExecutor::hc_auth()))),
                ("bundle_gas_limit", json!(gas::bundle_gas_limit_pin())),
                ("prover", json!({ "kem_ek": hex::encode(prover.kem_ek()), "token": hex::encode([9u8; 32]) })),
            ] {
                req[k] = v;
            }
            let out: PrepareResult = {
                let r: PrepareInvokeRequest = serde_json::from_value(req.clone()).unwrap();
                prepare_invoke(&r).unwrap()
            };
            assert_eq!(out.pending.kind, INVOKE_KIND);
            assert_eq!(out.pending.witness_kind, "viewing_key");
            let pending_tx = Transaction::decode(&hex::decode(&out.pending.tx_hex).unwrap()).unwrap();
            let Action::Invoke { proof: call_proof, transition, program, .. } = &pending_tx.action else { panic!("an invoke") };
            assert_eq!(*program, id);
            assert!(!call_proof.is_empty(), "the call proof is made before the job is sealed");
            assert!(!pending_tx.bundle.as_ref().unwrap().auth_proof.is_empty(), "and so is the auth proof");
            let bundle = pending_tx.bundle.as_ref().unwrap();
            assert_eq!((bundle.burn_r, bundle.burn_asset, bundle.burn_a, bundle.time, bundle.fee), (1_000_000_000, 1, 200, 40, FEE));
            let i = out.pending.scalars.invoke.as_ref().expect("the invoke half");
            assert_eq!((i.call_tier, i.outputs[0]), (run.tier, 1));
            assert_eq!(out.pending.scalars.payment_slot, None);

            // The payout notes: sealed against the bundle's time, their commitments the very
            // words the chain computes (`payout_commitment` through the chain's executor), each
            // named in the transition as sent, and every one this wallet's.
            let mut payouts = Vec::new();
            for (p, hex) in transition.payouts().zip(i.transition.pays.iter().chain(&i.transition.mints)) {
                let cm = payout_commitment(p, bundle.time, &exec);
                assert_eq!(word8_to_hex(&cm), hex.cm);
                assert_eq!(p.recipient, alice.address);
                assert_eq!(p.envelope, hex.envelope.decode().unwrap());
                payouts.push((cm, p.envelope.clone()));
            }
            assert_eq!(payouts.len(), 2);
            assert_eq!(i.payouts.iter().map(|n| n.cm.as_str()).collect::<Vec<_>>(), [word8_to_hex(&payouts[0].0), word8_to_hex(&payouts[1].0)]);
            assert_eq!(i.payouts.iter().map(|n| (n.asset, n.amount.as_str(), n.time)).collect::<Vec<_>>(), [(0, "10", 40), (2, "40", 40)]);
            assert_eq!(i.payouts[0].from, word8_to_hex(&PROGRAM_FROM));
            // The transition JSON round-trips to the transition inside the transaction.
            assert_eq!(&transition_from_hex(&i.transition).unwrap(), transition);
            assert_eq!(serde_json::from_value::<TransitionHex>(serde_json::to_value(&i.transition).unwrap()).unwrap(), i.transition);

            // The prover: the opened job, a bundle proof, a sealed reply.
            let job = open_job(prover.dk(), &hex::decode(&out.sealed_hex).unwrap()).unwrap();
            assert_eq!(job.binding, pending_tx.binding(&BindingDomain::ChainId));
            let (proof, digest, tier) = prove_bundle_for(&job.hc_bundle, FriProfile::Test, &job.inputs, &job.binding, Backend::Cpu).unwrap();
            assert_eq!(word8_to_hex(&digest), out.expected);
            let rk: [u8; 32] = hex::decode(&out.pending.reply_key).unwrap().try_into().unwrap();
            let reply = ProveReply { proof, digest, tier };
            let got = dispatch("finish_proof", &json!({ "pending": out.pending, "reply_hex": hex::encode(seal_reply(&rk, &reply)) })).unwrap();
            assert_eq!(got["program"], id.to_hex());
            assert_eq!((got["burn_r"].as_str(), got["burn_asset"].as_u64(), got["burn_a"].as_str()), (Some("1000000000"), Some(1), Some("200")));
            assert_eq!((got["change"].as_str(), got["fee_change"].as_str()), (Some("300"), Some((3_000_000_000u64 - 1_000_000_000 - FEE).to_string().as_str())));
            assert_eq!(got["spent_indices"], json!([0, 1]));
            assert_eq!(got["outputs"][0], 1);
            assert!(got["payment_slot"].is_null());
            // A pending whose call proof went missing is refused before the reply is opened.
            let mut stripped = pending_tx.clone();
            if let Action::Invoke { proof, .. } = &mut stripped.action { proof.clear() }
            let mut lost = out.pending.clone();
            lost.tx_hex = hex::encode(stripped.encode());
            let e = dispatch("finish_proof", &json!({ "pending": lost, "reply_hex": hex::encode(seal_reply(&rk, &reply)) })).unwrap_err();
            assert!(e.contains("no call proof"), "{e}");

            // The chain: admitted whole, then applied — the counter stepped, the vault holds
            // what came in less what went out, the program's token minted, and the two payout
            // notes appended after the bundle's four.
            let tx = Transaction::decode(&hex::decode(got["tx_hex"].as_str().unwrap()).unwrap()).unwrap();
            assert_eq!(tx.hash().to_hex(), got["hash"]);
            let mut ledger = ledger;
            ledger.validate(&tx, &exec).expect("a chain with the program_state section admits the invoke");
            let before = ledger.next_index();
            let mut expected_tree = ledger.tree().clone();
            let proposer = randprotocol_core::crypto::Keypair::from_seed([1; 32]).unwrap();
            let receipt = ledger.apply_tx(&tx, &proposer.address(), &exec).expect("and applies it").expect("a call's receipt");
            assert_eq!(receipt.outputs[0], 1);
            let state = ledger.program_state().unwrap();
            assert_eq!(state.cell(&id, &key(1)), [1, 0, 0, 0, 0, 0, 0, 0]);
            assert_eq!(state.vault(&id, 0), 1_000_000_000 - 10, "RAND in, the payout out");
            assert_eq!(state.vault(&id, 1), 200, "the token deposited");
            assert_eq!(ledger.tokens().unwrap().get(2).unwrap().total_supply, 40, "the mint");
            assert_eq!(ledger.next_index(), before + 4 + 2);
            let mut expected_leaves: Vec<Word8> = tx.bundle.as_ref().unwrap().commitments.to_vec();
            expected_leaves.extend(payouts.iter().map(|(cm, _)| *cm));
            for cm in &expected_leaves {
                expected_tree.append(*cm, &exec);
            }
            assert_eq!(ledger.tree().root(), expected_tree.root(), "the bundle's four, then pays, then mints");
            // The same transaction again: refused — its nullifiers are spent (checked before the read).
            let e = format!("{:?}", ledger.validate(&tx, &exec).unwrap_err());
            assert!(e.contains("Spent") || e.contains("StaleRead"), "{e}");

            // The wallet finds its payouts as the node serves them — leaves with the envelopes
            // this wallet sealed — and from the transaction's public fields alone.
            let rows: Vec<CommitmentRow> = payouts
                .iter()
                .enumerate()
                .map(|(k, (cm, e))| CommitmentRow { index: before + 4 + k as u64, cm: word8_to_hex(cm), height: 41, envelope: envelope_hex(e) })
                .collect();
            let scan = scan_page(&alice, &rows).unwrap();
            assert_eq!(scan.received.iter().map(|n| (n.asset, n.amount.as_str(), n.from.as_str())).collect::<Vec<_>>(),
                [(0, "10", word8_to_hex(&PROGRAM_FROM).as_str()), (2, "40", word8_to_hex(&PROGRAM_FROM).as_str())]);
            let rendered = json!({
                "kind": "invoke", "program": id.to_hex(),
                "transition": {
                    "pays": i.transition.pays.iter().map(|p| json!({ "asset": p.asset, "amount": p.amount, "recipient": p.recipient, "time": 40, "r": p.r, "cm": p.cm })).collect::<Vec<_>>(),
                    "mints": i.transition.mints.iter().map(|p| json!({ "asset": p.asset, "amount": p.amount, "recipient": p.recipient, "time": 40, "r": p.r, "cm": p.cm })).collect::<Vec<_>>(),
                },
            });
            let rebuilt = dispatch("rebuilt_notes", &json!({ "spend_key": alice.spend_key_hex(), "action": rendered })).unwrap();
            assert_eq!(rebuilt.as_array().unwrap().len(), 2);
            assert_eq!(rebuilt[0]["cm"], scan.received[0].cm);
            assert_eq!(rebuilt[1]["cm"], scan.received[1].cm);
            let stranger = dispatch("rebuilt_notes", &json!({ "spend_key": wallet(32).spend_key_hex(), "action": rendered })).unwrap();
            assert_eq!(stranger, json!([]));
        }

        #[test]
        fn prove_invoke_refuses_what_could_never_be_admitted_before_building_anything() {
            let alice = wallet(33);
            let base = |inflow: Value, inputs: Value, fee_inputs: Value| {
                let mut v = request(41, inflow, json!([]), json!([]));
                for (k, val) in [
                    ("spend_key", json!(alice.spend_key_hex())),
                    ("chain_id", json!(TEST_CHAIN_ID)),
                    ("fee", json!(FEE.to_string())),
                    ("anchor_height", json!(40)),
                    ("anchor_root", json!(word8_to_hex(&[0; 8]))),
                    ("inputs", inputs),
                    ("fee_inputs", fee_inputs),
                    ("profile", json!("test")),
                ] {
                    v[k] = val;
                }
                v
            };
            let err = |v: Value| dispatch("prove_invoke", &v).unwrap_err();
            assert!(err(base(json!({}), json!([]), json!([]))).contains("one or two notes"));
            let mut low = base(json!({}), json!([]), json!([]));
            low["fee"] = json!("1");
            assert!(err(low).contains("bundle floor"));
            let mut tier = base(json!({}), json!([]), json!([]));
            tier["tier"] = json!(11);
            assert!(err(tier).contains("tier 11"));
            // A RAND-only invoke names its RAND notes in `inputs`, as a RAND transfer does.
            let rand = Note::new(alice.vk.pk(), [0; 8], 3_000_000_000, 0, 1);
            let note = owned_note(&alice, 1, 1, rand.commitment(), rand);
            let one = json!([{ "note": note, "path": vec![word8_to_hex(&[0; 8]); DEPTH] }]);
            assert!(err(base(json!({}), one.clone(), one.clone())).contains("burns no token"));
            // A token deposit needs RAND notes for the fee, and enough of the token.
            let token = json!({ "rand": "0", "asset": 1, "amount": "200", "kind": "deposit" });
            assert!(err(base(token.clone(), one.clone(), json!([]))).contains("fee_inputs"));
            let e = err(base(token, one.clone(), one));
            assert!(e.contains("holds asset 0"), "{e}");
        }

        #[test]
        fn version_reports_the_invoke_and_its_limits() {
            let v = constants();
            assert_eq!(v["rpl2_invoke"], true);
            assert_eq!(v["invoke_max_reads"], 8);
            assert_eq!(v["invoke_max_writes"], 8);
            assert_eq!(v["invoke_max_payouts"], 4);
            assert_eq!(v["program_from"], word8_to_hex(&PROGRAM_FROM));
        }
    }
}

/// Behaviour pinned by `cargo llvm-cov` gap-filling (2026-10-11): refusals and small pure
/// helpers that the proving tests do not reach. Nothing here proves anything, so it is fast.
#[cfg(test)]
mod gap_tests {
    use super::*;
    use randprotocol_prover::pairing::PairingLink;

    /// The reply of `call` as JSON.
    fn reply(method: &str, params: Value) -> Value {
        serde_json::from_str(&call(method, &params.to_string())).expect("call replies with JSON")
    }

    /// The `error` of a refused call (panics if it succeeded).
    fn refused(method: &str, params: Value) -> String {
        let r = reply(method, params);
        assert_eq!(r["ok"], false, "{method} should have been refused: {r}");
        r["error"].as_str().expect("error is a string").to_string()
    }

    /// The `value` of a successful call.
    fn value(method: &str, params: Value) -> Value {
        let r = reply(method, params);
        assert_eq!(r["ok"], true, "{method} failed: {r}");
        r["value"].clone()
    }

    fn stub(index: u64, asset: u32, amount: u64) -> Value {
        json!({
            "index": index, "note": "", "cm": "", "nf": "", "amount": amount.to_string(), "asset": asset,
            "time": 1, "from": "", "height": 1, "spent": false,
        })
    }

    // ---------------------------------------------------------------- the build-time chain id

    #[test]
    fn parse_chain_id_reads_decimal_digits() {
        assert_eq!(parse_chain_id("0"), 0);
        assert_eq!(parse_chain_id("20"), 20);
        assert_eq!(parse_chain_id("18446744073709551615"), u64::MAX);
    }

    #[test]
    #[should_panic(expected = "RAND_WALLET_CHAIN_ID is empty")]
    fn parse_chain_id_refuses_empty() {
        parse_chain_id("");
    }

    #[test]
    #[should_panic(expected = "is not a decimal number")]
    fn parse_chain_id_refuses_non_digits() {
        parse_chain_id("2o");
    }

    // ---------------------------------------------------------------- the trusted prover pool

    fn link(url: &str, own: bool, key_fill: u8) -> String {
        PairingLink { kem_ek: vec![key_fill; KEM_EK_BYTES], url: url.into(), token: [9; 32], own }.format()
    }

    fn fingerprint_of_fill(fill: u8) -> String {
        randprotocol_prover::key::fingerprint_of(&vec![fill; KEM_EK_BYTES]).to_string()
    }

    #[test]
    fn a_pool_member_is_checked_against_its_pinned_url_and_key() {
        let good = json!({
            "name": "m", "url": "https://p.example", "fingerprint": fingerprint_of_fill(1),
            "link": link("https://p.example", false, 1),
        });
        let m = trusted_member(&good).unwrap();
        assert_eq!(m["own"], false);
        assert_eq!(m["name"], "m");

        let mut missing = good.clone();
        missing["fingerprint"] = json!("");
        assert!(trusted_member(&missing).unwrap_err().contains("is missing its name, url, fingerprint or link"));

        let mut wrong_key = good.clone();
        wrong_key["fingerprint"] = json!(fingerprint_of_fill(2));
        assert!(trusted_member(&wrong_key).unwrap_err().contains("but the pinned fingerprint is"));

        let mut wrong_url = good.clone();
        wrong_url["url"] = json!("https://other.example");
        assert!(trusted_member(&wrong_url).unwrap_err().contains("but the pinned URL is https://other.example"));

        let mut own = good.clone();
        own["link"] = json!(link("https://p.example", true, 1));
        assert!(trusted_member(&own).unwrap_err().contains("marked own=1"));

        let mut junk = good.clone();
        junk["link"] = json!("randprover:nonsense");
        assert!(trusted_member(&junk).unwrap_err().contains("the link does not parse"));
    }

    // ---------------------------------------------------------------- keys

    #[test]
    fn a_key_file_is_accepted_only_at_version_2_with_a_spend_key() {
        let sk = "AB".repeat(32);
        let ok = json!({ "version": 2, "spend_key": sk }).to_string();
        assert_eq!(spend_key_from_input(&ok).unwrap(), "ab".repeat(32), "lower-cased");
        assert_eq!(spend_key_from_input(&format!("  {}  ", "cd".repeat(32))).unwrap(), "cd".repeat(32));
        let v1 = json!({ "version": 1, "spend_key": sk }).to_string();
        assert_eq!(spend_key_from_input(&v1).unwrap_err(), "key file must be version 2");
        let none = json!({ "version": 2 }).to_string();
        assert_eq!(spend_key_from_input(&none).unwrap_err(), "key file has no spend_key");
        let short = json!({ "version": 2, "spend_key": "abcd" }).to_string();
        assert_eq!(spend_key_from_input(&short).unwrap_err(), "spend_key must be 64 hex characters");
        assert!(spend_key_from_input("{not json").unwrap_err().starts_with("not a key file"));
    }

    // ---------------------------------------------------------------- rebuilt notes, pending

    #[test]
    fn rebuilding_notes_from_an_unrelated_action_finds_nothing() {
        let w = Wallet::from_spend_key(SpendKey([3; 8]));
        assert!(rebuilt_deposit(&w, &json!({ "kind": "transfer" })).is_none());
        assert!(rebuilt_deposit(&w, &Value::Null).is_none());
        assert!(rebuilt_notes(&w, &json!({ "kind": "transfer" })).is_empty());
        assert!(rebuilt_notes(&w, &Value::Null).is_empty());
        assert_eq!(value("rebuilt_deposit", json!({ "spend_key": w.spend_key_hex(), "action": { "kind": "x" } })), Value::Null);
        assert_eq!(value("rebuilt_notes", json!({ "spend_key": w.spend_key_hex(), "action": { "kind": "x" } })), json!([]));
    }

    /// Fullnode v0.8.0's new kinds (perps, tags 34–39; multisig, 40–43; `set_rand_price`, 44) and
    /// the aggregate's new `layout` reach the walk as plain block actions: none is a deposit, and
    /// none may make the core refuse the walk.
    #[test]
    fn the_v080_action_kinds_rebuild_nothing() {
        let w = Wallet::from_spend_key(SpendKey([3; 8]));
        for kind in [
            "perp_deposit", "perp_order", "perp_cancel", "perp_withdraw", "perp_oracle", "perp_state_proof",
            "create_multisig", "multisig_deposit", "multisig_rotate", "set_rand_price", "aggregate",
        ] {
            let action = json!({ "kind": kind, "layout": "tree", "payout_total": "0", "recipient": w.address.to_string() });
            assert!(rebuilt_deposit(&w, &action).is_none(), "{kind}");
            assert!(rebuilt_notes_with(&w, &action, Some(&w.address.to_string())).is_empty(), "{kind}");
        }
    }

    #[test]
    fn a_bridge_attest_to_somebody_else_is_not_ours() {
        let me = Wallet::from_spend_key(SpendKey([3; 8]));
        let them = Wallet::from_spend_key(SpendKey([4; 8]));
        let action = json!({
            "kind": "bridge_attest", "amount": "5", "asset_index": 1, "time": 1,
            "recipient": them.address.to_string(), "r": word8_to_hex(&[1; 8]), "commitment": "00",
        });
        assert!(rebuilt_deposit(&me, &action).is_none());
        // A recipient that is not an address at all is the same answer, not a panic.
        let junk = json!({ "kind": "bridge_attest", "recipient": "nope" });
        assert!(rebuilt_deposit(&me, &junk).is_none());
    }

    #[test]
    fn a_note_with_no_pending_hold_is_never_cleared() {
        let mut n: OwnedNote = serde_json::from_value(stub(0, 0, 1)).unwrap();
        assert!(!pending_cleared_within(&n, u64::MAX, 256));
        n.pending = Some(100);
        assert!(!pending_cleared_within(&n, 100 + 256, 256), "the window is inclusive of its last block");
        assert!(pending_cleared_within(&n, 100 + 257, 256));
        n.spent = true;
        assert!(pending_cleared_within(&n, 0, 256), "a spent note clears at once");
    }

    #[test]
    fn the_proof_window_is_clamped_to_256_through_4096() {
        assert_eq!(proof_window(None), 256);
        assert_eq!(proof_window(Some(1)), 256, "a node cannot shorten it");
        assert_eq!(proof_window(Some(1024)), 1024);
        assert_eq!(proof_window(Some(1_000_000)), 4096, "nor lengthen it past 4096");
    }

    // ---------------------------------------------------------------- bridge fee quote

    fn bridge_state(bps: Value, decimals: u8, token: &[u8; 32], chain: u16) -> Value {
        json!({
            "fees": { "burn_bps": bps },
            "assets": [{ "chain": chain, "token": hex::encode(token), "decimals": decimals }],
        })
    }

    #[test]
    fn the_bridge_fee_is_bps_of_the_amount_rounded_down_to_the_release_unit() {
        let token = [0xab; 32];
        // 123_456_789 * 25 bps = 308_641 (floor); the coin has 4 decimals, so its release unit is
        // 10^(8-4) = 10_000, and the fee is 300_000.
        let state = bridge_state(json!(25), 4, &token, 2);
        assert_eq!(bridge_fee_quote(&state, 2, &token, 123_456_789), (300_000, 123_156_789));
        // A coin with 8 decimals has a unit of 1: no rounding beyond the floor.
        let state = bridge_state(json!(25), 8, &token, 2);
        assert_eq!(bridge_fee_quote(&state, 2, &token, 123_456_789), (308_641, 123_148_148));
        // A tiny amount's fee rounds to zero and the whole amount is released.
        assert_eq!(bridge_fee_quote(&state, 2, &token, 100), (0, 100));
    }

    #[test]
    fn a_quote_with_anything_unknown_is_free_rather_than_wrong() {
        let token = [0xab; 32];
        let state = bridge_state(json!(25), 8, &token, 2);
        // another destination chain, another token, no state, no bps, bps out of u16, no row
        assert_eq!(bridge_fee_quote(&state, 3, &token, 1_000_000), (0, 1_000_000));
        assert_eq!(bridge_fee_quote(&state, 2, &[0xcd; 32], 1_000_000), (0, 1_000_000));
        assert_eq!(bridge_fee_quote(&Value::Null, 2, &token, 1_000_000), (0, 1_000_000));
        assert_eq!(bridge_fee_quote(&bridge_state(Value::Null, 8, &token, 2), 2, &token, 1_000_000), (0, 1_000_000));
        assert_eq!(bridge_fee_quote(&bridge_state(json!(70_000), 8, &token, 2), 2, &token, 1_000_000), (0, 1_000_000));
        let mut no_rows = state.clone();
        no_rows["assets"] = json!([]);
        assert_eq!(bridge_fee_quote(&no_rows, 2, &token, 1_000_000), (0, 1_000_000));
    }

    #[test]
    fn bridge_fee_quote_through_dispatch_takes_a_0x_token_and_string_amounts() {
        let token = [0xab; 32];
        let v = value("bridge_fee_quote", json!({
            "bridge_state": bridge_state(json!(25), 4, &token, 2),
            "to_chain": 2,
            "token": format!("0x{}", hex::encode(token)),
            "amount": "123456789",
        }));
        assert_eq!(v, json!({ "fee": "300000", "release": "123156789" }));
        let base = json!({ "bridge_state": Value::Null, "to_chain": 2, "token": hex::encode(token), "amount": "10" });
        let mut bad_chain = base.clone();
        bad_chain["to_chain"] = json!("2");
        assert_eq!(refused("bridge_fee_quote", bad_chain), "to_chain must be a number");
        let mut big_chain = base.clone();
        big_chain["to_chain"] = json!(70_000);
        assert_eq!(refused("bridge_fee_quote", big_chain), "to_chain is out of range");
        let mut bad_token = base.clone();
        bad_token["token"] = json!("abcd");
        assert!(refused("bridge_fee_quote", bad_token).contains("token"));
        let mut number_amount = base;
        number_amount["amount"] = json!(10);
        assert!(refused("bridge_fee_quote", number_amount).contains("amount"));
    }

    // ---------------------------------------------------------------- the string entry point

    #[test]
    fn call_reports_bad_params_unknown_methods_and_missing_parameters_as_json() {
        let r: Value = serde_json::from_str(&call("version", "{nope")).unwrap();
        assert_eq!(r["ok"], false);
        assert!(r["error"].as_str().unwrap().starts_with("params is not JSON"));
        assert!(refused("no_such_method", json!({})).contains("unknown method \"no_such_method\""));
        assert_eq!(refused("wallet_info", json!({})), "missing string parameter \"spend_key\"");
        assert_eq!(refused("format_amount", json!({})), "missing parameter \"units\"");
        // blank params mean `{}`
        let r: Value = serde_json::from_str(&call("version", "  \n")).unwrap();
        assert_eq!(r["ok"], true);
    }

    #[test]
    fn uri_format_optional_fields_must_be_strings_or_null() {
        let w = Wallet::from_spend_key(SpendKey([5; 8]));
        let addr = w.address.to_string();
        assert_eq!(refused("uri_format", json!({ "address": addr, "amount": 5 })), "amount must be a string");
        assert_eq!(refused("uri_format", json!({ "address": addr, "memo": ["x"] })), "memo must be a string");
        let v = value("uri_format", json!({ "address": addr, "amount": null, "asset": null, "memo": null }));
        assert!(v["uri"].as_str().unwrap().contains(&addr), "{v}");
    }

    #[test]
    fn chain_guests_takes_strings_or_null_only() {
        let msg = refused("chain_guests", json!({ "hc_bundle": 5 }));
        assert!(msg.contains("hc_bundle must be a string of 64 hex characters, or null"), "{msg}");
        let msg = refused("chain_guests", json!({ "hc_auth": ["x"] }));
        assert!(msg.contains("hc_auth must be a string"), "{msg}");
        let v = value("chain_guests", json!({ "hc_bundle": null, "hc_auth": null }));
        assert_eq!(v["split_authorisation"], true, "absent guests are this build's own (bundle guest v3)");
        assert!(v["hc_auth"].is_string());
    }

    // ---------------------------------------------------------------- prover links

    #[test]
    fn a_prover_link_parses_to_its_parts_and_names_its_key() {
        let l = PairingLink { kem_ek: vec![7; KEM_EK_BYTES], url: "https://prover.example:9000/p".into(), token: [0x11; 32], own: true };
        let v = value("parse_prover_link", json!({ "link": format!("  {}  ", l.format()) }));
        assert_eq!(v["kem_ek"], hex::encode(vec![7u8; KEM_EK_BYTES]));
        assert_eq!(v["url"], "https://prover.example:9000/p");
        assert_eq!(v["token"], "11".repeat(32));
        assert_eq!(v["own"], true);
        assert_eq!(v["fingerprint"], fingerprint_of_fill(7));
        // …and the same key's fingerprint through `prover_fingerprint`
        assert_eq!(value("prover_fingerprint", json!({ "kem_ek": hex::encode(vec![7u8; KEM_EK_BYTES]) })), json!(fingerprint_of_fill(7)));
        assert_ne!(fingerprint_of_fill(7), fingerprint_of_fill(8));
        // four groups of four Crockford characters
        let fp = fingerprint_of_fill(7);
        assert_eq!(fp.split('-').map(str::len).collect::<Vec<_>>(), vec![4, 4, 4, 4]);
    }

    #[test]
    fn a_bad_prover_link_or_key_is_refused_with_the_reason() {
        assert!(refused("parse_prover_link", json!({ "link": "https://not-a-link" })).contains("not a randprover: link"));
        assert!(refused("parse_prover_link", json!({ "link": "randprover:abc" })).contains("no ?url"));
        assert_eq!(refused("prover_fingerprint", json!({ "kem_ek": "zz" })), "kem_ek is not hex");
        assert_eq!(
            refused("prover_fingerprint", json!({ "kem_ek": "abcd" })),
            format!("kem_ek is 2 bytes, expected {KEM_EK_BYTES}")
        );
    }

    // ---------------------------------------------------------------- plan_invoke through dispatch

    #[test]
    fn plan_invoke_reads_its_optional_burns_and_refuses_what_is_not_a_number() {
        let notes = json!([stub(0, 0, 3_000_000_000)]);
        let fee = gas::BUNDLE_BASE.to_string();
        // nothing deposited: a RAND bundle that only pays the fee
        let plan = value("plan_invoke", json!({ "notes": notes, "fee": fee, "burn_r": null, "burn_a": null, "burn_asset": null }));
        assert_eq!(plan["need"], fee);
        assert_eq!(plan["inputs"].as_array().unwrap().len(), 1);
        // a token deposit with a RAND note for the fee
        let notes2 = json!([stub(0, 1, 500), stub(1, 0, 3_000_000_000)]);
        let plan = value("plan_invoke", json!({ "notes": notes2, "fee": fee, "burn_a": "200", "burn_asset": 1 }));
        assert_eq!(plan["need"], "200");
        assert_eq!(plan["change"], "300");
        // errors
        assert_eq!(
            refused("plan_invoke", json!({ "notes": notes, "fee": fee, "burn_asset": "1" })),
            "burn_asset must be a non-negative integer"
        );
        assert_eq!(
            refused("plan_invoke", json!({ "notes": notes, "fee": fee, "burn_asset": -1 })),
            "burn_asset must be a non-negative integer"
        );
        assert_eq!(
            refused("plan_invoke", json!({ "notes": notes, "fee": fee, "burn_asset": 4_294_967_296u64 })),
            "burn_asset must be a non-negative integer"
        );
        assert_eq!(refused("plan_invoke", json!({ "notes": notes, "fee": fee, "burn_a": "5" })), RAND_NOT_BURN_A);
        assert!(refused("plan_invoke", json!({ "notes": notes, "fee": "1" })).contains("at least"));
        assert_eq!(refused("plan_invoke", json!({ "notes": notes, "fee": fee, "burn_r": 5 })), "amounts must be decimal strings");
        assert!(refused("plan_invoke", json!({ "notes": "x", "fee": fee })).starts_with("notes:"));
    }

    // ---------------------------------------------------------------- prove_transfer refusals

    /// Mutate the RAND (or token) fixture and expect the build to be refused with `needle`
    /// before any proof is paid for.
    fn transfer_refusal(asset: u32, edit: impl FnOnce(&mut Value), needle: &str) {
        let mut req = fixture_prove_request("test", asset).unwrap();
        edit(&mut req);
        let msg = refused("prove_transfer", req);
        assert!(msg.contains(needle), "wanted {needle:?} in {msg:?}");
    }

    #[test]
    fn prove_transfer_refuses_a_malformed_request_before_proving() {
        transfer_refusal(0, |r| r["amount"] = json!("0"), "amount must be greater than zero");
        transfer_refusal(0, |r| r["fee"] = json!("1"), "is below the bundle floor");
        transfer_refusal(0, |r| r["inputs"] = json!([]), "a bundle spends one or two notes");
        transfer_refusal(0, |r| r["anchor_root"] = json!("zz"), "anchor_root is not 64 hex characters");
        transfer_refusal(0, |r| r["anchor_height"] = json!(u64::MAX), "anchor height does not fit");
        transfer_refusal(0, |r| r["profile"] = json!("fast"), "unknown FRI profile");
        transfer_refusal(0, |r| r["amount"] = json!("1.5"), "amount must be a decimal string of units");
        transfer_refusal(0, |r| r["amount"] = json!("99999999999999999999"), "amount is out of range");
        transfer_refusal(0, |r| r["to"] = json!("rand1nope"), "recipient:");
        transfer_refusal(0, |r| r["bundle_gas_limit"] = json!(1), "update the wallet");
        transfer_refusal(0, |r| r["memo"] = json!("hi"), "memo");
    }

    #[test]
    fn prove_transfer_refuses_inputs_that_do_not_fit_the_groups() {
        // a RAND transfer pays its own fee: fee_inputs is for tokens
        transfer_refusal(
            0,
            |r| r["fee_inputs"] = r["inputs"].clone(),
            "a RAND transfer pays its fee out of the notes in `inputs`",
        );
        // a token transfer must name RAND notes for the fee
        transfer_refusal(1, |r| r["fee_inputs"] = json!([]), "pays its fee in RAND");
        // three notes in a group
        transfer_refusal(
            0,
            |r| {
                let n = r["inputs"][0].clone();
                r["inputs"] = json!([n.clone(), n.clone(), n]);
            },
            "spends one or two notes, not 3",
        );
        // the notes must be this wallet's
        transfer_refusal(
            0,
            |r| r["spend_key"] = json!(Wallet::from_spend_key(SpendKey([9; 8])).spend_key_hex()),
            "is not owned by this wallet",
        );
        // of the group's asset: the RAND note offered as the token input
        transfer_refusal(
            1,
            |r| r["inputs"] = r["fee_inputs"].clone(),
            "holds asset 0, but this group spends asset 1",
        );
    }

    #[test]
    fn prove_transfer_refuses_a_shortfall_before_proving() {
        transfer_refusal(0, |r| r["amount"] = json!("900000000000"), "inputs hold");
        transfer_refusal(1, |r| r["amount"] = json!("900000000000"), "hold");
        transfer_refusal(1, |r| r["fee"] = json!("900000000000"), "the RAND notes hold");
    }

    // ---------------------------------------------------------------- prove_burn refusals

    fn burn_refusal(edit: impl FnOnce(&mut Value), needle: &str) {
        let mut req = fixture_burn_request("test").unwrap();
        edit(&mut req);
        let msg = refused("prove_burn", req);
        assert!(msg.contains(needle), "wanted {needle:?} in {msg:?}");
    }

    #[test]
    fn prove_burn_refuses_a_malformed_request_before_proving() {
        burn_refusal(|r| r["fee_inputs"] = json!([]), "a burn pays its fee in RAND");
        burn_refusal(|r| r["inputs"] = json!([]), "a burn spends one or two notes of asset");
        burn_refusal(|r| r["anchor_root"] = json!("zz"), "anchor_root is not 64 hex characters");
        burn_refusal(|r| r["anchor_height"] = json!(u64::MAX), "anchor height does not fit");
        burn_refusal(|r| r["profile"] = json!("fast"), "unknown FRI profile");
        burn_refusal(|r| r["bundle_gas_limit"] = json!(1), "update the wallet");
        burn_refusal(|r| r["amount"] = json!("900000000000"), "but the burn is");
        burn_refusal(|r| r["fee"] = json!("900000000000"), "the RAND notes hold");
    }

    // ---------------------------------------------------------------- finish_proof refusals

    #[test]
    fn finish_proof_refuses_a_request_that_is_not_a_pending_transaction() {
        let msg = refused("finish_proof", json!({ "pending": { "kind": "swap" }, "reply_hex": "" }));
        assert!(msg.starts_with("request:"), "{msg}");
        let msg = refused("finish_proof", json!({}));
        assert!(msg.starts_with("request:"), "{msg}");
    }
}
