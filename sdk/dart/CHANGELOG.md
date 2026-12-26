## 0.1.2

- Security: `verifyAuthResponse` now rejects a challenge whose `issuedAt` is more than `ttlMs` in the future (`Challenge issuedAt is in the future`). Before, such a challenge did not expire until the clock caught up with it.
- Security: LAN `pin` and `vaultEdit` now only count a delivery when the phone app answers the `PUT` with the `X-TruthID-Ack` header (HMAC-SHA256 of the body keyed by the UTF-8 bytes of the `sessionId`, no KDF). Any other machine on the network answering `200` no longer sets `delivered: true` or makes the extension clear its pending proposal. Requires TruthID app 2.2.12 or later. With TruthID app 2.2.11, the phone can still receive and show the content while `pin` times out and `vaultEdit` reports `delivered: false`; apps older than 2.2.11 answer 404 to the token path and do not receive it. LAN `PUT` bodies (ciphertext) are capped at 50 MiB, the product's document limit; `pin` refuses plaintext whose encrypted form would exceed the cap (50 MiB - 28 bytes) before sweeping the LAN. Each LAN `PUT` keeps the existing 800 ms request budget, so large content can still time out as before.
- Security: LAN requests no longer put the `sessionId` in the URL. For `pin` and `vaultEdit` the content key is derived from it, so anyone listening on the local network, or answering on a scanned port, could decrypt the content. Affects 0.1.0 and 0.1.1. Updating does not protect content already sent: if you did not trust that network, rotate the passwords and passkeys it carried. LAN delivery now requires TruthID app 2.2.11 or later (2.2.12 or later for the receipt ack above). With an older app, `pin` fails after the timeout, `signMessage` and `signRequest` only get an answer if the phone has a Kubo provider configured, and `vaultEdit` reports `delivered: false` even if the proposal arrives through `pinningEndpointUrl`.
- Security: `vaultEdit` no longer puts the `sessionId` in the name of the Kubo key used by the dead-drop. The content key is derived from that `sessionId`, so the Kubo node (or anyone reading plain `http://` traffic to it) could decrypt the proposals. Affects 0.1.0 and 0.1.1 when `pinningEndpointUrl` is set. Updating does not protect proposals already sent: if you did not trust that node or network, rotate the passwords and passkeys they carried.

## 0.1.1

- Fix: `TRUTHID_ACCOUNT_CREATION_CODE` was stale since before the C8 fix (registries stopped being `immutable`) — the cascade migration only updated addresses in `FACTORY_IMMUTABLES`, not this bytecode blob. Any locally-computed smart account address (`computeSmartAccountAddress`) was wrong. Recompiled from the real `TruthIDAccount.sol` artifact and validated against the on-chain factory.

## 0.1.0

- Initial release.
- `TruthIDClient` — verifier role: generate a login challenge, verify the signed response from the phone.
- `TruthIDRequester` — cross-device requester role: `signMessage`, `signRequest`, `pin`, `vaultEdit` over the same LAN/dead-drop transport the mobile app uses.
