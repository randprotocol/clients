//! `call(method, paramsJson) -> replyJson`, see `wallet_core::call`. Built with
//! `wasm-pack build --target web` (scripts/build-wasm.sh); the extension loads it in a Web Worker
//! so a bundle proof never blocks the UI.

use wasm_bindgen::prelude::*;

#[wasm_bindgen(start)]
pub fn start() {
    console_error_panic_hook::set_once();
}

#[wasm_bindgen]
pub fn call(method: &str, params_json: &str) -> String {
    wallet_core::call(method, params_json)
}

#[wasm_bindgen]
pub fn version() -> String {
    wallet_core::VERSION.to_string()
}

// The binding is plain Rust on the host (wasm-bindgen only generates glue on wasm32), so its
// surface is tested natively; the glue itself is exercised by the browser tests under web/.
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_is_the_cores() {
        assert_eq!(version(), wallet_core::VERSION);
        assert!(!version().is_empty());
    }

    #[test]
    fn call_is_the_cores_call() {
        let reply = call("format_amount", r#"{"units":"1500000000"}"#);
        assert_eq!(reply, wallet_core::call("format_amount", r#"{"units":"1500000000"}"#));
        let v: serde_json::Value = serde_json::from_str(&reply).unwrap();
        assert_eq!(v, serde_json::json!({ "ok": true, "value": "1.5" }));
    }

    #[test]
    fn call_reports_errors_as_json_replies() {
        let v: serde_json::Value = serde_json::from_str(&call("nope", "{}")).unwrap();
        assert_eq!(v["ok"], false);
        assert!(v["error"].as_str().unwrap().contains("unknown method"), "{v}");
        let v: serde_json::Value = serde_json::from_str(&call("version", "{")).unwrap();
        assert!(v["error"].as_str().unwrap().contains("params is not JSON"), "{v}");
    }

    /// Fullnode issue #217 through the wasm binding the extensions load: every KEM scheme's
    /// address (fullnode `address-sharing.json`, `kem_addresses`) parses with its scheme and
    /// formats into a `randpay:` link, and a prefix that disagrees with its key is refused.
    #[test]
    fn every_kem_schemes_address_parses_and_formats_through_the_binding() {
        let v: serde_json::Value = serde_json::from_str(include_str!(
            "../../../vendor/fullnode/crates/randprotocol-core/tests/vectors/address-sharing.json"
        ))
        .unwrap();
        let rows = v["kem_addresses"].as_array().unwrap();
        assert_eq!(rows.len(), 3);
        for row in rows {
            let text = row["address"].as_str().unwrap();
            let params = serde_json::json!({ "address": text }).to_string();
            let p: serde_json::Value = serde_json::from_str(&call("parse_address", &params)).unwrap();
            assert_eq!(p["value"]["valid"], true, "{p}");
            assert_eq!(p["value"]["scheme"], row["scheme"]);
            assert_eq!(p["value"]["prefix"], row["prefix"]);
            let u: serde_json::Value = serde_json::from_str(&call("uri_format", &params)).unwrap();
            assert_eq!(u["value"]["uri"], format!("randpay:{text}"));
            let k: serde_json::Value = serde_json::from_str(&call(
                "kem_address",
                &serde_json::json!({ "spend_key": row["spend_key"], "scheme": row["scheme"] }).to_string(),
            ))
            .unwrap();
            assert_eq!(k["value"]["address"], text);
        }
        let rand2 = rows[1]["address"].as_str().unwrap().replacen("rand2", "rand3", 1);
        let p: serde_json::Value =
            serde_json::from_str(&call("parse_address", &serde_json::json!({ "address": rand2 }).to_string())).unwrap();
        assert_eq!(p["value"]["valid"], false);
        assert!(p["value"]["error"].as_str().unwrap().contains("prefix rand3"), "{p}");
    }

    #[test]
    fn start_installs_the_panic_hook_without_panicking() {
        start();
        start(); // idempotent: set_once may be called again
    }
}
