Fluxo de login por QR (challenge no QR + POST direto ao `callbackUrl`):

```
Website (backend)               QR code (frontend)             Mobile App                  Blockchain
   |                                 |                             |                          |
   |-- createChallenge(origin) ------|                             |                          |
   |   (SDK, sem rede; TTL 30 s) --->|                             |                          |
   |                                 |-- {action:"truthid-auth",   |                          |
   |                                 |    challenge, callbackUrl} ->| (QR escaneado)           |
   |                                 |                             |                          |
   |                                 |                             |-- assina JSON do ------->|
   |                                 |                             |   challenge (device key) |
   |                                 |                             |-- assina sessionHash --->|
   |                                 |                             |   keccak256(nonce)       |
   |                                 |                             |-- createSession (UserOp)->|
   |<-------------- POST {callbackUrl} (HTTPS, direto) -----------|                          |
   |   AuthResponse: {approved, nonce, signature, deviceAddress,  |                          |
   |                  sessionSignature}                            |                          |
   |-- verifyAuthResponse (SDK): assinatura contra o challenge ---->                          |
   |   + device ativo on-chain; o integrador confere o TTL e      |                          |
   |   apaga o nonce antes de aceitar (uso único é do chamador)   |                          |
   |                                                              |                          |
   LOGIN OK                                                        |                          |
```

**Limite conhecido (P121 / ADR 0002):** a aprovação no celular não é amarrada ao navegador que iniciou o login. O QR entre aparelhos está só como prova de conceito/legado e não resiste a phishing por relay de QR (login CSRF): um atacante pode servir o QR real de um site legítimo numa página-isca e o navegador dele entra como a pessoa que aprova. A tela mostra o host do `callbackUrl` (ou `origin` quando não há `callbackUrl`; `callbackUrl` inválido ou sem host vira erro antes da aprovação), e conferir o `origin` não fecha o relay. Ver `project/adr/0002-relay-de-qr-no-login-e-caminho-de-fechamento.md`.
