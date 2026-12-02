// The three kinds of shielded address (fullnode issue #217, `docs/pq-schemes.md`): the prefix
// names the key's KEM scheme, and the core checks that the two agree (`parse_address`, which is
// `ShieldedAddress::parse_any`).
//
//   rand1  ML-KEM-768             every address issued so far, and this wallet's own — the one it
//                                 shows, shares and defaults to everywhere
//   rand2  ML-KEM-1024            a recipient, a contact or a link may name one; the wallet also
//   rand3  X25519 + ML-KEM-1024   has one of each, shown only on request (Receive)
//
// A chain admits notes to a rand2 / rand3 address only from its KEM activation height. Chain 22
// has none scheduled, so until a network upgrade the node refuses such a payment. This module only
// recognises the text; it never decides that an address is valid — that is the core's.
// Importable under plain Node.

/** Every prefix, in scheme order. */
export const ADDRESS_PREFIXES = Object.freeze(['rand1', 'rand2', 'rand3']);

/** The wallet's own address kinds, for the Receive screen's "other address formats" choice. The
 *  scheme names are the core's (`kem_address`), the labels technical names nobody translates. */
export const ADDRESS_KINDS = Object.freeze([
  Object.freeze({ scheme: 'ml-kem-768', prefix: 'rand1', label: 'rand1 · ML-KEM-768' }),
  Object.freeze({ scheme: 'ml-kem-1024', prefix: 'rand2', label: 'rand2 · ML-KEM-1024' }),
  Object.freeze({ scheme: 'x25519-ml-kem-1024', prefix: 'rand3', label: 'rand3 · X25519 + ML-KEM-1024' }),
]);

/**
 * Whether `text` starts like an address of any kind, in any case — the test the send field uses to
 * tell an address from a contact name, and the contact-name rule uses to keep a name from ever
 * looking like one (the CLI's `ADDRESS_PREFIXES` rule).
 */
export function looksLikeAddress(text) {
  return /^rand[123]/i.test(String(text ?? '').trim());
}

/**
 * `'rand2'` or `'rand3'` when `address` is one of the newer kinds the chain admits only after a
 * network upgrade, else `null` (a rand1 address, or anything else). Case-sensitive, as the core's
 * parser is.
 */
export function newKemPrefix(address) {
  const m = /^rand([23])/.exec(String(address ?? '').trim());
  return m ? `rand${m[1]}` : null;
}
