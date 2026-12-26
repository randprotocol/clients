# addons.mozilla.org listing — Rand Wallet

The listing text, the permission justifications, the privacy answers and the notes for the
reviewer are all in [`docs/store/README.md`](../docs/store/README.md), §4, with the other
stores': one document, so that what the four listings say about the wallet cannot drift apart.

The file to upload is `rand-wallet-firefox-<version>.zip`, built by `firefox/pack.sh` and
attached to every [release](https://github.com/randprotocol/clients/releases/latest).

## Version 0.8.11

A wallet's key can be written down as a 24-word recovery phrase and restored from it; creating a
wallet shows the words and asks for three of them back. A multisig signer's key file can be turned
into 24 words and back. Everything happens on the device. The permissions, the hosts and the content
scripts are the same as in 0.8.8. This version includes the 0.8.10 changes below, which had no release of
their own.

## Version 0.8.10

For Rand testnet chain 22: the wallet core vendors fullnode v0.8.10 (node-side forks at chain 22
blocks 900 000 and 1 000 000). The wallet reads the new `rand2…`/`rand3…` address kinds and can show
its own on request; the network accepts payments to them only after an upgrade, and the wallet says
so before sending. The `rand1…` address, keys and notes are the same. The permissions, the hosts and
the content scripts are the same as in 0.8.8.

## Version 0.8.8

For Rand testnet chain 22: the wallet core vendors fullnode v0.8.8 (the open validator mint, a
node-side rule from chain 22 block 140 000). Nothing changes for the wallet's users: the same
addresses, keys and notes. The permissions, the hosts and the content scripts are the same as in
0.8.7.

## Version 0.8.7

For Rand testnet chain 22 (fullnode v0.8.7, constraint set 11): every address and key moves, so the
wallet rescans and shows its new chain-22 address. Sites can ask for an origin-bound key
(`deriveKey`, used by durian.market's perps), and the audit v14 fixes to the note store, sends and
history are in. The permissions, the hosts and the content scripts are the same as in 0.8.3.

## Version 0.8.3

A bundle proof made in the wallet is about 40% faster (its core vendors fullnode `97bcf4b`, the
v0.8.3 batch), and a send that loses its connection after the node read it is no longer repeated on
another node. The permissions, the hosts and the content scripts are the same as in 0.8.2.

## Version 0.8.2

`window.rand` gains `withdraw`, a bridge burn that randbridge.org asks for and the wallet shows in its
own approval window; the wallet proves and sends it on the user's approval. The site learns the hash
of the transaction it asked for and the phase names while it works, and nothing else. The permissions,
the hosts and the content scripts are the same as in 0.8.1.
