# Recovering a wallet or a signer key

A Rand key is 32 random bytes. The wallet can show it as **24 English words** and take the words back.
Nothing else is needed to restore it: no server, no account, no earlier device.

## Two different keys, two different phrases

| | what it controls | where its words are |
|---|---|---|
| **Wallet** | your RAND and tokens (your `rand1…` address) | Settings → Show recovery phrase (all apps) |
| **Signer key** | your vote in a multisig, such as the treasury | Settings → Manage multisig signers → Back up or restore a signer key (desktop, browser extension, web wallet) |

The wallet's words do **not** restore a signer key. Someone with one wallet and two signer keys
writes down three phrases, and labels each one.

## Back up

1. Write the 24 words on paper, in order. Do not photograph them or paste them into a chat, a
   mail or a cloud note: whoever reads them has the key.
2. For a signer key also write its **signature scheme** (for example `ml-dsa-65`) and the first and
   last characters of its **signer address**. The words do not record either.
3. Test it before relying on it: restore from the paper on another device, or in a second browser
   profile, and compare the address.
4. Keep a second paper copy in another place.

Existing wallets need nothing new: the words are the key you already have, so the address, the
balance and the history stay the same, and the old 64-character key and `wallet.key.json` still work.

## Restore

- **Wallet:** choose *I already have a wallet* (*Import wallet*) and type the words. Upper or lower case, numbering,
  line breaks and the first four letters of each word are all accepted. The wallet then rescans the
  chain for its notes.
- **Signer key:** open *Back up or restore a signer key*, type the words, choose the scheme, and
  **compare the address**. Every valid set of 24 words makes *some* key, so the wrong phrase or the wrong scheme
  gives a wrong address rather than an error. Then copy the key file, save it, `chmod 600` it, and
  `rand-node` reads it as before.

If a word is misread the app says which position is not in the word list. If all the words are valid but do
not belong together (two swapped, one misread as another), the checksum catches 255 of 256 such mistakes.

## What it cannot do

- Bring back a key nobody wrote down. If the device and every copy are gone, the key is gone.
- Replace a lost signer. In a 5-of-6 account each lost key must be replaced by a `multisig rotate`
  **while five signers can still sign**. With two keys lost the account is locked for good. One
  person holding two of the six keys should therefore not keep both, or both phrases, in one place.

## Why this is post-quantum

The words are the 256-bit secret itself, in BIP-39's alphabet with its 8-bit checksum. The backup
involves no elliptic-curve or RSA step and no ciphertext, so there is nothing to record today and
break later. The best known quantum attack on a random 256-bit secret is Grover search, about 2^128
steps. The keys derived from the secret are lattice keys: ML-KEM-768 for receiving, and
ML-DSA-65 (FIPS 204), or round-3 Dilithium2 on chain 22, for signing.

Only BIP-39's *encoding* is used, not its PBKDF2 seed derivation. A BIP-39 tool's "entropy" field shows the
64-character key for the same words, so the backup does not depend on this software. The same words
typed into a Bitcoin or Ethereum wallet open an unrelated, empty account there; do not do it, since it
exposes the key to that software.
