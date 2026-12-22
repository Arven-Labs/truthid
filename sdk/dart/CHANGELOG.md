## Unreleased

- Security: LAN requests no longer put the `sessionId` in the URL. LAN delivery now requires TruthID app 2.2.11 or later. With an older app, `pin` and `vaultEdit` without `pinningEndpointUrl` fail after the timeout.
- Security: `vaultEdit` no longer puts the `sessionId` in the name of the Kubo key used by the dead-drop. The content key is derived from that `sessionId`, so the Kubo node (or anyone reading plain `http://` traffic to it) could decrypt the proposals. Affects 0.1.0 and 0.1.1 when `pinningEndpointUrl` is set. Updating does not protect proposals already sent: if you did not trust that node or network, rotate the passwords and passkeys they carried.

## 0.1.1

- Fix: `TRUTHID_ACCOUNT_CREATION_CODE` was stale since before the C8 fix (registries stopped being `immutable`) — the cascade migration only updated addresses in `FACTORY_IMMUTABLES`, not this bytecode blob. Any locally-computed smart account address (`computeSmartAccountAddress`) was wrong. Recompiled from the real `TruthIDAccount.sol` artifact and validated against the on-chain factory.

## 0.1.0

- Initial release.
- `TruthIDClient` — verifier role: generate a login challenge, verify the signed response from the phone.
- `TruthIDRequester` — cross-device requester role: `signMessage`, `signRequest`, `pin`, `vaultEdit` over the same LAN/dead-drop transport the mobile app uses.
