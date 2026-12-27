//! Recovery phrases: a 32-byte secret as 24 English words, and back.
//!
//! The words are BIP-39's encoding of the secret itself (256 bits of entropy and an 8-bit SHA-256
//! checksum) — *not* BIP-39's seed derivation: no PBKDF2, no passphrase, no derivation path. So a
//! phrase exists for every key already in use, writing one down changes no address, and any BIP-39
//! tool that shows "entropy" turns the words back into the 64 hex characters without this wallet.
//!
//! Post-quantum: the phrase is the 256-bit secret in another alphabet. Nothing here is encrypted to
//! an elliptic-curve or RSA key, so there is no ciphertext to harvest; guessing it with Grover's
//! algorithm still takes about 2^128 steps.
//!
//! No error repeats a word: it names the position, because an error may be shown, logged or pasted.
use crate::{bad, Result};
use bip39::{Language, Mnemonic};
use randprotocol_core::crypto::SigScheme;
use randprotocol_core::Keypair;
use serde_json::{json, Value};
use zeroize::{Zeroize, Zeroizing};

/// Words in a phrase: 32 bytes and the checksum.
pub const PHRASE_WORDS: usize = 24;
pub const PHRASE_CHECKSUM: &str = "these 24 words do not belong together: check each word and their order";

/// The 24 words of a 32-byte secret, separated by single spaces.
pub fn phrase_of(secret: &[u8; 32]) -> Zeroizing<String> {
    let m = Mnemonic::from_entropy_in(Language::English, secret).expect("32 bytes is a BIP-39 length");
    Zeroizing::new(m.words().collect::<Vec<_>>().join(" "))
}

/// Whether `input` is meant as a phrase: it has more than one word and is not JSON. (64 hex
/// characters are one word.)
pub fn looks_like_phrase(input: &str) -> bool {
    let s = input.trim();
    !s.starts_with('{') && s.chars().any(char::is_alphabetic) && s.split_whitespace().nth(1).is_some()
}

/// The secret 24 words stand for. Lenient about how people write them down — case, line breaks,
/// commas, "1." numbering, and the first four letters of a word (which are unique in the list) —
/// and strict about the rest: the count, every word, and the checksum.
pub fn secret_of(phrase: &str) -> Result<Zeroizing<[u8; 32]>> {
    let lower = Zeroizing::new(phrase.to_lowercase());
    let typed: Vec<&str> = lower
        .split(|c: char| c.is_whitespace() || c == ',' || c == ';')
        .map(|w| w.trim_start_matches(|c: char| c.is_ascii_digit()).trim_matches(|c: char| !c.is_alphanumeric()))
        .filter(|w| !w.is_empty())
        .collect();
    if typed.len() != PHRASE_WORDS {
        return bad(format!("a recovery phrase is 24 words; this has {}", typed.len()));
    }
    let list = Language::English.word_list();
    let mut words: Vec<&'static str> = Vec::with_capacity(PHRASE_WORDS);
    for (i, w) in typed.iter().enumerate() {
        let hit = list.iter().find(|l| *l == w).or_else(|| if w.len() == 4 { list.iter().find(|l| l.starts_with(w)) } else { None });
        match hit {
            Some(l) => words.push(l),
            None => return bad(format!("word {} is not a recovery phrase word", i + 1)),
        }
    }
    let joined = Zeroizing::new(words.join(" "));
    let m = Mnemonic::parse_in_normalized(Language::English, &joined).map_err(|_| PHRASE_CHECKSUM.to_string())?;
    let mut entropy = m.to_entropy();
    let out = Zeroizing::new(<[u8; 32]>::try_from(&entropy[..]).expect("24 words are 32 bytes"));
    entropy.zeroize();
    Ok(out)
}

fn secret_from_hex(s: &str) -> Option<Zeroizing<[u8; 32]>> {
    let mut out = Zeroizing::new([0u8; 32]);
    hex::decode_to_slice(s.trim().trim_start_matches("0x"), &mut out[..]).ok()?;
    Some(out)
}

/// `recovery_phrase`: a spend key's words.
pub fn wallet_phrase(spend_key_hex: &str) -> Result<Value> {
    let secret = secret_from_hex(spend_key_hex).ok_or("a spend key is 64 hex characters")?;
    Ok(json!({ "phrase": phrase_of(&secret).as_str() }))
}

/// `rand-node keygen`'s file (node `keyfile.rs`), in its field order, so a restored file is the
/// original byte for byte.
#[derive(serde::Serialize)]
struct SignerKeyFile<'a> {
    seed: String,
    address: &'a str,
    public_key: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    scheme: Option<String>,
}

/// `signer_recovery`: a signer key (treasury, validator, private multisig) as its words AND as the
/// key file `rand-node` reads, from any one of the file, the 64-hex seed or the words.
///
/// A seed alone does not say its scheme, and one seed is a different key under each, so `scheme` is
/// required unless the input is a file, which records it (absent there means Dilithium2, as
/// `rand-node` reads it). The caller shows `address` and `scheme` for the owner to compare: every
/// valid phrase derives *some* key, the wrong phrase included.
pub fn signer_recovery(input: &str, scheme: Option<&str>) -> Result<Value> {
    let shape = "a signer key is a rand-node keygen file, 64 hex characters or a 24-word recovery phrase";
    let named = |s: &str| s.parse::<SigScheme>().map_err(|_| format!("unknown signature scheme: {}", s.chars().take(32).collect::<String>()));
    let input = input.trim_start_matches('\u{feff}').trim();
    let asked = scheme.map(named).transpose()?;
    let (secret, scheme, file) = if input.starts_with('{') {
        let v: Value = serde_json::from_str(input).map_err(|_| shape)?;
        let secret = v["seed"].as_str().and_then(secret_from_hex).ok_or(shape)?;
        let own = match v.get("scheme") {
            None | Some(Value::Null) => SigScheme::Dilithium2,
            Some(s) => named(s.as_str().ok_or(shape)?)?,
        };
        if asked.is_some_and(|a| a != own) {
            return bad(format!("this key file is a {own} key"));
        }
        (secret, own, Some(v))
    } else {
        let secret = if looks_like_phrase(input) { secret_of(input)? } else { secret_from_hex(input).ok_or(shape)? };
        (secret, asked.ok_or("name the signature scheme: a phrase does not record it")?, None)
    };
    let kp = Keypair::from_seed_with(scheme, *secret).map_err(|e| format!("the signer seed: {e}"))?;
    let (public_key, address) = (kp.public_key().to_hex(), kp.address().to_base58());
    if let Some(v) = file {
        if v["public_key"].as_str().is_some_and(|c| !c.trim().eq_ignore_ascii_case(&public_key)) {
            return bad("the key file's public_key is not the one its seed derives");
        }
        if v["address"].as_str().is_some_and(|a| a.trim() != address) {
            return bad("the key file's address is not the one its seed derives");
        }
    }
    let key_file = SignerKeyFile {
        seed: hex::encode(&secret[..]),
        address: &address,
        public_key: &public_key,
        scheme: (!scheme.is_legacy()).then(|| scheme.to_string()),
    };
    Ok(json!({
        "phrase": phrase_of(&secret).as_str(),
        "scheme": scheme.to_string(),
        "address": address,
        "public_key": public_key,
        "key_file": serde_json::to_string_pretty(&key_file).map_err(|e| e.to_string())?,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dispatch;

    /// The 256-bit English vectors of BIP-39's reference set (trezor/python-mnemonic vectors.json).
    const VECTORS: [(&str, &str); 4] = [
        ("0000000000000000000000000000000000000000000000000000000000000000", "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art"),
        ("7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f", "legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth title"),
        ("8080808080808080808080808080808080808080808080808080808080808080", "letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic bless"),
        ("ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff", "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo vote"),
    ];

    fn call(m: &str, p: Value) -> Result<Value> { dispatch(m, &p) }

    #[test]
    fn the_words_are_bip39s_in_both_directions() {
        for (hex_, words) in VECTORS {
            let e: [u8; 32] = hex::decode(hex_).unwrap().try_into().unwrap();
            assert_eq!(phrase_of(&e).as_str(), words);
            assert_eq!(*secret_of(words).unwrap(), e);
        }
    }

    #[test]
    fn a_phrase_restores_the_same_wallet_as_its_key() {
        for _ in 0..4 {
            let w = call("keygen", json!({})).unwrap();
            let p = call("recovery_phrase", json!({ "spend_key": w["spend_key"] })).unwrap();
            let back = call("import_key", json!({ "input": p["phrase"] })).unwrap();
            assert_eq!(back, w, "same spend key, viewing key, pk and address");
        }
    }

    #[test]
    fn a_phrase_may_be_written_the_way_people_write_it() {
        let (_, words) = VECTORS[2];
        let want = secret_of(words).unwrap();
        let numbered: String = words.split(' ').enumerate().map(|(i, w)| format!("{}. {}\n", i + 1, w.to_uppercase())).collect();
        let tight: String = words.split(' ').enumerate().map(|(i, w)| format!("{}.{w}, ", i + 1)).collect();
        let short: Vec<String> = words.split(' ').map(|w| w.chars().take(4).collect()).collect();
        for s in [numbered, tight, short.join("  "), format!("\n\t{words}  ")] {
            assert_eq!(secret_of(&s).unwrap(), want, "{s}");
        }
    }

    #[test]
    fn a_wrong_phrase_is_refused_without_repeating_a_word() {
        let (_, words) = VECTORS[2];
        let e = secret_of(&words.replacen("cage", "kage", 1)).unwrap_err();
        assert_eq!(e, "word 3 is not a recovery phrase word");
        assert_eq!(secret_of("letter advice").unwrap_err(), "a recovery phrase is 24 words; this has 2");
        assert_eq!(secret_of(&words.replacen("letter advice", "advice letter", 1)).unwrap_err(), PHRASE_CHECKSUM);
        assert_eq!(secret_of(&words.replacen("bless", "zoo", 1)).unwrap_err(), PHRASE_CHECKSUM);
        assert_eq!(call("import_key", json!({ "input": "letter advice cage" })).unwrap_err(), "a recovery phrase is 24 words; this has 3");
    }

    #[test]
    fn the_old_imports_still_work() {
        let w = call("keygen", json!({})).unwrap();
        for input in [w["spend_key"].clone(), w["key_file"].clone()] {
            assert_eq!(call("import_key", json!({ "input": input })).unwrap(), w);
        }
    }

    #[test]
    fn a_signer_key_round_trips_file_phrase_file_under_every_scheme() {
        for scheme in SigScheme::ALL {
            let kp = Keypair::from_seed_with(scheme, [0x42; 32]).unwrap();
            let name = scheme.to_string();
            let a = call("signer_recovery", json!({ "input": "42".repeat(32), "scheme": name })).unwrap();
            assert_eq!(a["public_key"], json!(kp.public_key().to_hex()));
            assert_eq!(a["address"], json!(kp.address().to_base58()));
            let file: Value = serde_json::from_str(a["key_file"].as_str().unwrap()).unwrap();
            assert_eq!(file.get("scheme").is_none(), scheme == SigScheme::Dilithium2, "rand-node's own rule");
            // byte for byte what `rand-node keygen` writes (node `keyfile.rs`): its field order, two
            // spaces, no final newline, and no scheme for Dilithium2
            let tag = if scheme == SigScheme::Dilithium2 { String::new() } else { format!(",\n  \"scheme\": \"{name}\"") };
            let node = format!("{{\n  \"seed\": \"{}\",\n  \"address\": \"{}\",\n  \"public_key\": \"{}\"{tag}\n}}", "42".repeat(32), kp.address().to_base58(), kp.public_key().to_hex());
            assert_eq!(a["key_file"], json!(node));
            // the file needs no scheme named; the phrase does, and gives back the identical file
            let b = call("signer_recovery", json!({ "input": a["key_file"] })).unwrap();
            let c = call("signer_recovery", json!({ "input": a["phrase"], "scheme": name })).unwrap();
            assert_eq!((&b, &c), (&a, &a));
        }
    }

    #[test]
    fn a_signer_phrase_needs_its_scheme_and_a_mixed_up_file_is_refused() {
        let p = VECTORS[2].1;
        assert_eq!(call("signer_recovery", json!({ "input": p })).unwrap_err(), "name the signature scheme: a phrase does not record it");
        assert!(call("signer_recovery", json!({ "input": p, "scheme": "rsa" })).unwrap_err().starts_with("unknown signature scheme"));
        let a = call("signer_recovery", json!({ "input": p, "scheme": "ml-dsa-65" })).unwrap();
        let mut f: Value = serde_json::from_str(a["key_file"].as_str().unwrap()).unwrap();
        assert_eq!(call("signer_recovery", json!({ "input": f.to_string(), "scheme": "ml-dsa-87" })).unwrap_err(), "this key file is a ml-dsa-65 key");
        f["seed"] = json!("11".repeat(32));
        let e = call("signer_recovery", json!({ "input": f.to_string() })).unwrap_err();
        assert_eq!(e, "the key file's public_key is not the one its seed derives");
    }

    #[test]
    fn a_multisig_signer_imports_from_its_phrase() {
        let by_hex = call("msauth_signer_import", json!({ "input": VECTORS[2].0 })).unwrap();
        let by_words = call("msauth_signer_import", json!({ "input": VECTORS[2].1 })).unwrap();
        assert_eq!(by_hex, by_words);
    }
}
