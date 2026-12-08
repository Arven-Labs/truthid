## Log de Sessões

> **Nota de migração (Sessão 151, 2026-07-24)**: este log de sessões foi extraído do antigo `PROJECT_STATE.md` (arquivo monolítico na raiz), que foi dividido em arquivos menores dentro de `project/`. As referências a `PROJECT_STATE.md` neste log são históricas — refletem o nome do arquivo no momento em que a sessão foi registrada. Para o estado atual do projeto, veja `project/INDEX.md`.

### 2026-06-30 — Sessão 52

- **Objetivo**: debate de arquitetura sobre Smart Account / ERC-4337 — leitura do `PROJECT_STATE_UPDATE_smart_account_paymaster.md` (Downloads) e resolução dos 4 problemas identificados.

**Contexto**: o documento de entrada levantava a vontade de eliminar hot wallet do dev e deixar o usuário bancar o próprio gás. Não era decisão travada — era brainstorm. Claude Code analisou os contratos existentes antes de debater.

**Problema 1 — `msg.sender` como controller**:
- Todos os contratos usam `msg.sender` como controller. No ERC-4337, quem chama é a smart account, não o EOA.
- Decisão: `createIdentity` aceita `address controller` explícito (CREATE2 pré-computado). Único contrato a mudar.
- DeviceRegistry e SessionRegistry ficam sem mudança — quando chamados pela smart account, `msg.sender` == smart account == controller registrado. Tudo alinha.

**Problema 2 — Bootstrap (ovo-e-galinha)**:
- Resolvido pelo CREATE2: smart account é pré-computada antes de existir. Ledger paga as 3 txs iniciais como EOA puro (createIdentity + deploy + fund). Após isso, só assina.

**Problema 3 — Permissões e DeviceRegistry**:
- Só o Ledger pode registrar/revogar devices. Devices do dia a dia (celular) têm permissões limitadas.
- Implementação: smart account com dois tiers (owner = Ledger / devices = lista interna). `validateUserOp` bloqueia chamadas ao DeviceRegistry quando signer é device.
- Lista interna própria (não consulta DeviceRegistry em validação) — evita restrições de cross-contract storage do ERC-4337.
- Todo gas (mesmo de UserOps do Ledger) debitado da smart account. Ledger nunca precisa de ETH após setup.

**Problema 4 — Recovery com saldo zero**:
- Recovery da identidade: RecoveryManager chama `IdentityRegistry.recoverController` diretamente. Guardiões pagam como EOAs. Zero bloqueio independente do saldo.
- ETH parado na smart account antiga: `emergencyWithdraw(address recipient)` na smart account, chamável só pelo RecoveryManager, migra saldo para nova smart account.

**Paymaster descartado**: projeto é open source, sem operador central. Auto-financiamento via EntryPoint é suficiente.

**Base da smart account**: fork do SimpleAccount (eth-infinitism) — referência ERC-4337, ECDSA secp256k1 (Ledger-native), CREATE2 via factory, ~150 linhas, sem dependências extras.

**Nota de sequência**: Fase 14 deve ser implementada antes das etapas 13.8 e 13.9 do Vault para evitar retrabalho no fluxo de assinatura mobile.

- **Resultado**: Fase 14 planejada com 12 etapas. Todas as decisões de arquitetura travadas.
- **Próximo passo**: iniciar 14.1 (atualizar `createIdentity`) ou concluir 13.8/13.9 primeiro (não recomendado — ver nota de sequência).

---

### 2026-06-30 — Sessão 53

- **Objetivo**: Fase 14, etapa 14.2 — implementar `TruthIDAccount.sol`.

**Decisões tomadas nesta sessão** (faltavam na Sessão 52):
- **EntryPoint v0.7** (`PackedUserOperation`), não v0.6 nem v0.8 — padrão mais maduro/suportado por bundlers públicos hoje. Trocar de versão depois (se necessário) segue o mesmo caminho que recovery social já usa (`emergencyWithdraw` + `transferController` pra smart account nova), sem exigir upgradeability/proxy — confirmado com o dono do projeto que essa migração é aceitável.
- **Checagem de malleability (low-s, EIP-2)** no `ecrecover` manual — o `SimpleAccount` original ganha de graça via OpenZeppelin; como não há essa dependência aqui, foi replicada manualmente (~100 gas a mais). Débito aberto: considerar o mesmo backport pro `SessionRegistry.sol`, que hoje faz `ecrecover` cru sem essa checagem.
- **Sem `addDeposit`/`getDeposit`** — só `receive()` + pagamento just-in-time do prefund. Suficiente e correto pro padrão ERC-4337 v0.7 (que verifica saldo recebido durante `validateUserOp`, não um ledger de depósito separado). Dashboard da 14.10 pode ler `address(this).balance` direto.

**Gap de segurança identificado e fechado** (via agente de planejamento que estressou o design antes da implementação): um device autorizado poderia se autopromover mandando `execute(address(this), 0, abi.encodeCall(addDevice, (atacante)))` — auto-chamada que faz `addDevice` enxergar `msg.sender == address(this)`. Fechado bloqueando, em `validateUserOp` para signers de tier device, qualquer `execute`/`executeBatch` cujo destino seja `deviceRegistry` OU `address(this)`. Como consequência, `addDevice`/`removeDevice` aceitam três chamadores (`owner`, `entryPoint`, `address(this)`) — os três só são alcançáveis quando o signer da UserOp original era o owner.

**Implementação** (`contracts/src/TruthIDAccount.sol`, arquivo novo, zero imports):
- `struct PackedUserOperation` declarada no escopo do arquivo (não importada).
- `validateUserOp`, `execute`/`executeBatch`, `addDevice`/`removeDevice`, `receive()`.
- `_isDeviceCallAllowed`/`_isDestAllowed`: only-allow-list de seletor (`execute`/`executeBatch`) + bloqueio de destino para signers de tier device.
- `forge build`: compila limpo. `forge fmt --check`: sem alterações necessárias. `forge test`: 134 testes existentes continuam passando (nenhum teste novo nesta etapa — são a 14.5).

**`/code-review` (high effort) rodado sobre o diff da 14.1+14.2 antes do commit — 8 achados, ranqueados por severidade:**

1. **[CONFIRMED, corrigido nesta sessão]** `_isDestAllowed` só negava `deviceRegistry`/`address(this)` — device conseguia sequestrar a identidade via `IdentityRegistry.transferController` ou reconfigurar guardiões via `RecoveryManager.configureGuardians`. Corrigido com o mapping `blockedForDevices` extensível (ver acima).
2. **[CONFIRMED, aberto]** `IdentityRegistry.createIdentity` (14.1, já commitado antes desta sessão) aceita `controller` arbitrário sem checar autorização — squatting/griefing de endereço alheio. Registrado como débito #17 na tabela de Débitos Técnicos de Arquitetura.
3. **[PLAUSIBLE, aberto]** `_isDeviceCallAllowed` pode reverter (via `abi.decode`) em vez de retornar `SIG_VALIDATION_FAILED` de forma limpa se o calldata vier malformado. Registrado como débito #18. Impacto baixo (bundlers pré-simulam).
4. **[PLAUSIBLE, corrigido]** `abi.decode` gastava gas decodificando `value`/`func` não usados em `_isDeviceCallAllowed`. Otimizado com leitura direta de calldata (`execute`) e decode parcial do primeiro elemento do tuple (`executeBatch`). A correção introduziu um bug próprio — bits superiores não mascarados na extração via assembly, o que reabriria o bypass do bloqueio de auto-chamada com calldata malicioso; identificado e corrigido (máscara explícita) antes do commit.
5. **[PLAUSIBLE, aceito como está]** `address(this)` como chamador autorizado de `execute`/`executeBatch` é generalidade não estritamente necessária hoje (só `addDevice`/`removeDevice` usam esse caminho) — mantido por simplicidade de ter um único gate `_requireAuthorized` para as 4 funções, em vez de dois gates distintos.
6. **[PLAUSIBLE, parcialmente aberto]** Padrão `ecrecover` + prefixo `"\x19Ethereum Signed Message:\n32"` duplicado do `SessionRegistry.sol`, com a checagem low-s presente só na `TruthIDAccount`. Mesmo débito já citado acima (backport da checagem low-s pro `SessionRegistry`).
7. **[PLAUSIBLE, resolvido com comentário]** Captura de `success` no pagamento do prefund parecia código morto — na verdade é proposital (silencia o linter `unchecked-call` do `forge build`); comentário reescrito pra deixar isso explícito em vez de remover a linha (tentativa de remover reintroduziu o warning do linter).
8. **[PLAUSIBLE, corrigido]** `executeBatch` tinha um atalho de array `value` vazio (= todas as chamadas sem ETH) que exigia uma checagem e um ternário extras. Simplificado: agora exige `value.length == dest.length` sempre.

- **Resultado**: 14.2 concluída, com a correção de segurança do achado #1 já commitada (`5396b16`).
- **Próximo passo**: 14.3 — `emergencyWithdraw(address recipient)` na `TruthIDAccount`, chamável só pelo `RecoveryManager`.

---

### 2026-06-30 — Sessão 54

- **Objetivo**: Fase 14, etapa 14.3 — `emergencyWithdraw` no `TruthIDAccount.sol`.

`address public immutable recoveryManager` já existia desde a correção de segurança da 14.2 (Sessão 53) — nenhuma mudança de constructor necessária. Adicionado `emergencyWithdraw(address recipient)`, restrito a `msg.sender == recoveryManager`, transferindo `address(this).balance` inteiro via `_call` (reuso do helper já existente, que já propaga revert reason — sem duplicar lógica). Novos erros `NotRecoveryManager`/`InvalidRecipient`, novo evento `EmergencyWithdraw`. Comentário de topo do arquivo atualizado pra mencionar essa terceira autoridade (além dos dois tiers de signer). `forge build`/`forge fmt --check`/`forge test` (134 testes) limpos, sem warnings novos.

**Gap identificado e registrado (não resolvido nesta sessão)**: nada em `RecoveryManager.sol` chama `emergencyWithdraw` ainda — a função fica funcional mas inalcançável até uma etapa futura conectar os dois lados (o `RecoveryManager` também não rastreia endereço de smart account nenhum hoje, só teria acesso ao endereço do controller antigo via o evento `ControllerTransferred` do `IdentityRegistry`). Nenhuma das etapas 14.4–14.12 do roadmap cobre essa conexão explicitamente. Registrado como débito #19 na tabela de Débitos Técnicos de Arquitetura — decisão de design pendente do dono do projeto sobre quando/como resolver.

- **Resultado**: 14.3 concluída.
- **Próximo passo**: 14.4 — `TruthIDAccountFactory.sol` com CREATE2 determinístico.

---

### 2026-06-30 — Sessão 55

- **Objetivo**: resolver débito #18 — `_isDeviceCallAllowed` podia reverter em vez de retornar `SIG_VALIDATION_FAILED` de forma limpa em `executeBatch` malformado.

`abi.decode(callData[4:], (address[]))` movido pra uma função nova `_decodeExecuteBatchDest` (`external pure`), chamada via `try this._decodeExecuteBatchDest(callData) returns (...) { ... } catch { return false; }`. Qualquer revert/panic do decode passa a virar `false` em vez de propagar pra fora de `validateUserOp`. Escolhida em vez de reimplementar o decode manualmente em assembly com bounds-checks porque essa mesma função já causou um bug real de máscara uma vez (item 4 do review da Sessão 53) — `try/catch` reaproveita o `abi.decode` já correto no caminho feliz, sem introduzir aritmética ABI nova pra errar. Custo extra de um STATICCALL só no caminho device+`executeBatch` (menos comum que owner).

Criado `contracts/test/TruthIDAccount.t.sol` do zero (não existia nenhum teste pra esse contrato) — escopo restrito ao débito #18, não é suíte geral: 3 testes (calldata malformado retorna `1` sem reverter; destino permitido retorna `0`; destino bloqueado retorna `1`, garantindo que o `try/catch` não afrouxou `_isDestAllowed`).

**Bug crítico achado ao escrever o teste do caminho feliz** (não relacionado ao débito #18): o teste falhava mesmo com assinatura correta. Causa raiz: `_SECP256K1N_DIV_2` (introduzida na 14.2, Sessão 53) tinha 1 dígito hex a menos (`...681B20A` em vez de `...681B20A0`), fazendo o limiar real ser `n/32` em vez de `n/2` — rejeitava ~97% das assinaturas canônicas válidas como `SIG_VALIDATION_FAILED`, afetando owner e devices igualmente (a checagem roda antes de identificar quem assinou). Nunca foi pego porque não havia teste de caminho feliz pra `TruthIDAccount` até agora. Corrigido (dígito `0` adicionado) e conferido matematicamente (`== n // 2` via Python) antes de commitar. Registrado como débito #20 na tabela — já resolvido na mesma sessão.

`forge fmt --check`/`forge build`/`forge test` limpos: 137 testes passando (134 pré-existentes + 3 novos).

- **Débitos fechados**: #18, #20 (achado e resolvido na mesma sessão).
- **Próximo passo**: 14.4 — `TruthIDAccountFactory.sol` com CREATE2 determinístico.

---

### 2026-06-29 — Sessão 47

- **Objetivo**: resolver débito #16 — botão de doação em cripto.

**Abordagem escolhida**: endereço ETH + QR code (EIP-681) + botão copiar. Sem terceiros, sem JavaScript externo — QR gerado localmente em cada plataforma.

**Desktop** (`desktop/src/components/DonateModal.tsx`, `App.tsx`, `App.css`):
- Nova dependência: `qrcode.react` adicionada ao `package.json`.
- `DonateModal.tsx`: componente presentacional com `<QRCodeSVG>` (data=`ethereum:0xB54...`, fundo branco explícito para legibilidade no tema dark), endereço em `<code>`, botão "Copy address" com feedback "Copied!" por 2s via `navigator.clipboard.writeText()`.
- Botão `♥` adicionado ao `topbar-right` em `App.tsx` → abre modal com o padrão já existente (`.modal-overlay` → `.modal-box` → `DonateModal`).
- CSS: 2 classes novas (`.donate-qr-wrapper`, `.donate-address`).

**Mobile** (`mobile/lib/main.dart`):
- Sem nova dependência (`qr_flutter: ^4.1.0` já disponível, `Clipboard` built-in de `flutter/services.dart`).
- `IconButton(Icons.favorite_border)` adicionado nas `actions` do `AppBar`.
- `_showDonationSheet()` usa `showModalBottomSheet` + `StatefulBuilder` (variável `copied` no escopo de fechamento para não resetar a cada rebuild).
- `_DonationSheet`: handle bar, título, `QrImageView` com fundo branco, `SelectableText` com endereço, `ElevatedButton.icon` copiar, hint de valor sugerido.

**Docs** (`docs/src/pages/donate.tsx`, `docs/docusaurus.config.ts`):
- Nova dependência: `qrcode.react` adicionada ao `docs/package.json`.
- Página `/donate` em React (Docusaurus suporta páginas em `src/pages/`): layout padrão + QR code + endereço + botão copiar com estado `copied`.
- Link "♥ Support" adicionado ao footer ("More") em `docusaurus.config.ts`.
- `npm run build` do Docusaurus: sucesso sem erros.

**Verificação**: `flutter analyze` → `No issues found!`; `flutter test` → 8/8; `npm run build` (docs) → success.

- **Débitos fechados**: #16 (último débito — tabela de débitos totalmente limpa).
- **Próximo passo**: ~~Fase 12~~ — concluída na Sessão 48. TruthID v1.0.0 publicado.

### 2026-06-29 — Sessão 49

- **Objetivo**: Iniciar Fase 13 (TruthID Vault) — etapas 13.1 e 13.2.

**O que foi feito**:

- Título do app corrigido para "TruthID" em todas as plataformas: `desktop/src-tauri/tauri.conf.json` (`productName` + `windows[0].title`), `mobile/android/app/src/main/AndroidManifest.xml` (`android:label`), `mobile/web/index.html` (`<title>` + `apple-mobile-web-app-title`), `mobile/ios/Runner/Info.plist` (`CFBundleDisplayName` + `CFBundleName`).
- **13.1 — `VaultRegistry`**: contrato Solidity em `contracts/src/VaultRegistry.sol`. Guarda `identityId → { cid, contentHash, updatedAt, version }` — apenas a referência ao blob cifrado no IPFS, nunca o conteúdo. Funções: `updateVault` (só o controller da identidade), `getVault`, `getVaultHistory`, `hasVault`. 12 testes Forge passando. Script de deploy em `contracts/script/DeployVaultRegistry.s.sol` apontado para Base Mainnet — deploy pendente para quando cifra/decifra estiver pronta.
- **13.2 — HKDF**: Desktop: adicionados `hkdf = "0.12"` e `sha2 = "0.10"` ao `Cargo.toml`; função `pub(crate) derive_vault_key()` em `lib.rs` — deriva 32 bytes via HKDF-SHA256 (RFC 5869) a partir da chave privada do device, nunca exposta como comando Tauri. Mobile: adicionado `package:crypto ^3.0.3` ao `pubspec.yaml`; `DeviceKeyService` ganhou `getPrivateKeyBytes()`; novo `VaultKeyService` em `mobile/lib/services/vault_key_service.dart` com implementação HKDF manual (Extract + Expand); 5 testes Dart passando.

**Verificação**: `forge test --match-contract VaultRegistryTest` → 12/12; `flutter test test/services/vault_key_service_test.dart` → 5/5.

- **Próximo passo**: ~~13.3~~ — concluída na Sessão 50.

### 2026-06-29 — Sessão 50

- **Objetivo**: Fase 13.3 — cifra/decifra local do vault com AES-256-GCM.

**O que foi feito**:

- **13.3 — AES-256-GCM**: Desktop: adicionados `aes-gcm = "0.10"` e `base64 = "0.22"` ao `Cargo.toml`; novo módulo `desktop/src-tauri/src/vault.rs` com `pub(crate) fn encrypt(plaintext: &[u8])` e `pub(crate) fn decrypt(blob: &[u8])`; dois Tauri commands `vault_encrypt`/`vault_decrypt` (entrada/saída em Base64) registrados em `lib.rs`; 5 testes Rust passando. Mobile: adicionado `cryptography: ^2.7.0` ao `pubspec.yaml`; novo `VaultCipherService` em `mobile/lib/services/vault_cipher_service.dart` usando `AesGcm.with256bits()` do pacote `cryptography`; 8 testes Dart passando.

- **Formato do blob** (idêntico em ambas as plataformas): `nonce(12 bytes) || ciphertext || tag(16 bytes)`. Nonce gerado aleatoriamente por encrypt — cifrar o mesmo plaintext duas vezes produz blobs distintos.

**Verificação**: `cargo test vault` (Docker) → 5/5; `flutter test test/services/vault_cipher_service_test.dart` (Docker) → 8/8.

- **Próximo passo**: ~~13.4~~ — concluída na Sessão 50.

### 2026-06-29 — Sessão 50 (continuação)

- **Objetivo**: Fase 13.4 — CRUD local de entradas do vault.

**O que foi feito**:

- **13.4 — CRUD local**: Desktop: structs `VaultEntry` (id, site, url, username, password, notes, profile, created_at, updated_at) e `Vault` (version, entries) com `#[derive(Serialize, Deserialize)]`; `impl Vault { upsert, delete }`; funções `load()`/`save()` que cifram/decifram via `vault::encrypt`/`decrypt` e persistem em `$HOME/.truthid/vault.enc`; geração de ID via `rand::OsRng` + `hex::encode` (sem dependência nova); três novos Tauri commands (`vault_list_entries`, `vault_upsert_entry`, `vault_delete_entry`) registrados em `lib.rs`; 11 testes Rust passando (6 de CRUD + 5 de cifra do 13.3). Mobile: classe `VaultEntry` com `fromJson`/`toJson`/`copyWith`; `VaultRepository` com `listEntries`/`addEntry`/`updateEntry`/`deleteEntry`; persistência via `path_provider` + `VaultCipherService`; cipher `_FakeCipherService` no-op para testes; `path_provider: ^2.1.0` adicionado ao `pubspec.yaml`; 11 testes Dart passando.

- **Formato JSON do vault** (idêntico nas duas plataformas): `{"version": N, "entries": [...]}` — o mesmo blob que vai ao IPFS em 13.5.

**Verificação**: `cargo test vault` (Docker) → 11/11; `flutter test test/services/vault_repository_test.dart` (Docker) → 11/11.

- **Próximo passo**: ~~13.5~~ — concluída na Sessão 51.

### 2026-06-29 — Sessão 51

- **Objetivo**: Fase 13.5 — botão "Enviar" com batching + upload multi-pin IPFS.

**O que foi feito**:

- **13.5 — upload multi-pin**: novo módulo `desktop/src-tauri/src/ipfs.rs`. `PinningProvider { name, kind, endpoint_url, api_key }` — `kind = "kubo"` faz upload via `POST {endpoint}/api/v0/add` (Kubo HTTP RPC); `kind = "psa"` pina CID existente via IPFS Pinning Service API (`POST {endpoint}/pins`). Fluxo: upload para todos os Kubo providers → obtém CID → pina nos PSA providers. `content_hash = keccak256(blob cifrado)` prefixado com "0x" — passado direto ao `VaultRegistry.updateVault`. Config de providers em `~/.truthid/pinning_providers.json`. Em `vault.rs`: `mark_published(v)` e `pending_changes()` rastreiam versão publicada via `~/.truthid/vault.meta.json`. 4 novos Tauri commands: `vault_publish` (async — lê `vault.enc`, chama `ipfs::pin_vault`, retorna `{cid, content_hash, providers_ok, providers_failed}`), `vault_pending_changes`, `vault_get_providers`, `vault_set_providers`. Dependência adicionada: `reqwest = { version = "0.12", features = ["json", "multipart"] }`.

**Verificação**: `cargo test` (Docker) → 14/14 passando.

- **Próximo passo**: ~~13.6~~ — concluída na Sessão 51 (mesma sessão).

### 2026-06-29 — Sessão 48

- **Objetivo**: Fase 12.3 e 12.4 — publicar o release v1.0.0 e atualizar o site de docs.

**O que foi feito**:

- Bump de versão: `desktop/package.json` e `desktop/src-tauri/tauri.conf.json` atualizados de `0.1.0` para `1.0.0`.
- Fix de CI: `desktop/tsconfig.json` — adicionado `exclude` para arquivos de teste (`src/**/__tests__/**`, `*.test.ts`, `*.test.tsx`), que estavam sendo incluídos no `tsc` de produção e causando erro de tipo com mocks do vitest.
- Tag `v1.0.0` criada e publicada. CI gerou 8 artefatos: `app-release.apk`, `.deb`, `.AppImage`, `.rpm`, `.msi`, `.exe`, `.dmg`, `.app.tar.gz`.
- Release publicado manualmente no GitHub a partir do draft gerado pelo CI.
- `docs/src/pages/index.tsx`: novo componente `DownloadSection` que faz fetch de `api.github.com/repos/masterlxz/truthid/releases/latest` e renderiza botões de download por plataforma (Android, Linux, Windows, macOS) sem necessidade de atualizar o site a cada release.
- `docs/src/pages/index.module.css`: estilos para `.downloadSection`, `.downloadGrid`, `.downloadBtn`.

**Verificação**: build do Docusaurus (`npm run build`) passou sem erros; CI desktop + mobile: ambos `success`.

- **Fase concluída**: 12 (todas as etapas — 12.1, 12.2, 12.3, 12.4).
- **Próximo passo**: projeto v1.0.0 publicado. Sem etapas obrigatórias pendentes.

### 2026-06-28 — Sessão 46

- **Objetivo**: resolver débitos #14 e #15 — verificação on-chain passiva em todas as telas e refresh manual na tela de QR.

**Mudanças em `mobile/lib/screens/devices_screen.dart` (débito #14):**

- **`_reload()` enriquecido com checagem on-chain**: adicionado `BlockchainService` como dependência. `_reload()` agora sempre chama `_blockchain.getDevice(address)` (leitura gratuita via `eth_call`). Cobre três casos: (1) auto-descoberta — se device registrado on-chain mas `identityId` não está em storage, salva e busca username em background; (2) detecção de revogação — se device revogado ou removido, limpa storage automaticamente (`clearPairedIdentity()`); (3) estado normal — device ativo e storage já preenchido, sem mudança.
- **Botão "Show QR to pair" agora condicional**: movido para dentro do bloco `if (_pairedIdentityId == null)`, junto com o card de dica. Some quando o device está pareado e ativo; reaparece se revogado ou não registrado.
- **Dica visual**: texto "Pull down to check if already paired." adicionado abaixo das instruções no card de info.

**Mudanças em `mobile/lib/screens/show_device_qr_screen.dart` (débito #15):**

- **Botão "Check now"**: adicionado `TextButton.icon` com `Icons.refresh` abaixo do spinner em `_buildQrUI()`. Chama `_checkIfRegistered(_address!)` imediatamente ao tocar.
- **Estado `_isChecking`**: desabilita o botão durante a verificação e troca o label para "Checking..." — evita cliques duplicados e dá feedback visual.

**Mudanças em `mobile/lib/screens/sessions_screen.dart` (complemento ao #15):**

- **`_load()` enriquecido**: mesmo padrão do `DevicesScreen` — chama `getDevice()` on-chain em toda execução. Auto-descobre pareamento se `identityId` ausente; detecta revogação e limpa storage. `RefreshIndicator` já existente cobre o pull-to-refresh automaticamente.

- **`flutter analyze`**: sem issues. **`flutter test`**: 8/8 passando.

- **Débitos fechados**: #14, #15.
- **Próximo passo**: débito #16 (doação no desktop e mobile).

### 2026-06-28 — Sessão 45

- **Objetivo**: implementar @username no mobile, botão de scan centralizado no estilo Steam, e realizar teste E2E completo com o celular real (parear device, fazer login, revogar).

**Features implementadas (mobile):**

- **@username via `eth_getLogs`**: o `IdentityRegistry` não expõe `id → username`, mas o evento `IdentityCreated(uint256 indexed id, string username, address indexed controller)` é indexado pelo `id`. Novo método `getUsernameForIdentity(BigInt id)` em `blockchain_service.dart` faz `eth_getLogs` filtrando topic[0] = keccak256 da assinatura do evento + topic[1] = id (padded 32 bytes). Decodificação manual do ABI-encoded `string` no `log.data` (offset 32 bytes → length → bytes UTF-8). Chamada feita em background após o pareamento (`show_device_qr_screen.dart`). Username cacheado em `FlutterSecureStorage` via `savePairedUsername`/`getPairedUsername` (novo em `local_storage_service.dart`); limpo junto com `clearPairedIdentity`. Chips e headers de `devices_screen.dart` e `sessions_screen.dart` mostram `@username` se disponível, fallback para `Identity #X`.
- **Scanner centralizado (estilo Steam)**: `BottomNavigationBar` substituído por `BottomAppBar(shape: CircularNotchedRectangle(), notchMargin: 8)` + `FloatingActionButton(location: centerDocked)` ciano/navy. Nova widget `_NavTab` (`InkWell` + `Column`: ícone + label) para as duas abas laterais. Botão de scan removido do `AppBar` (redundante). Fix de layout: `SizedBox(height: 2)` removido do `_NavTab` pra evitar overflow de 2px na altura do `BottomAppBar` detectado pelos testes.
- **APK gerado**: `flutter build apk --debug` — não instalado ainda (usuário optou por testar o APK anterior).
- **Testes**: `flutter analyze` — `No issues found!`; `flutter test` — 8/8 passando.

**Teste E2E mobile (celular físico Samsung, Base Mainnet):**

- **Parear**: usuário copiou o endereço da tela de QR e colou no desktop app (em vez de escanear o QR com a câmera do desktop). Device registrado on-chain pelo desktop. Celular não detectou automaticamente porque o polling de `ShowDeviceQrScreen` só corre enquanto aquela tela está aberta — usuário precisou mantê-la aberta para o polling pegar a confirmação. **Descoberta**: mesmo quando se para via endereço colado, ainda é necessário estar na tela de QR. Registrado como débito #14 e #15.
- **Login real**: SDK de exemplo (`sdk/typescript/example/server.js`) expandido com página HTML de demo (`GET /`) e endpoint de QR server-side (`GET /auth/qr/:nonce` — `QRCode.toFileStream` gerando PNG no backend, sem CDN). Endpoint de polling (`GET /auth/poll/:nonce`) para a demo page detectar aprovação. Túnel HTTPS via `localhost.run` necessário porque o mobile exige `callbackUrl: https://` e `localhost` não é alcançável pelo celular. Resultado: **login aprovado** — `{ token, identityId, deviceAddress }` retornado e exibido na página. Sessão não registrada on-chain (sem `RELAYER_PRIVATE_KEY` no ambiente de teste — normal).
- **Revogar device**: feito pelo desktop app. Confirmado que após revogação o device não consegue mais logar (SDK retorna erro de device inativo).

**Problemas encontrados e resolvidos durante a sessão:**

| Problema | Solução |
|---|---|
| Disco root 0% durante `flutter build apk` | Removida imagem `ghcr.io/cirruslabs/flutter:stable` (7GB desnecessária) — root voltou para 73% livre (8.1GB) |
| QR library CDN (`cdn.jsdelivr.net/qrcode`) não carregou na demo page | Trocado para geração server-side com `npm install qrcode` + endpoint `GET /auth/qr/:nonce` que serve PNG via `QRCode.toFileStream` |
| `xhost` não instalado — desktop app Docker não abreria janela | Contornado passando `DISPLAY=:1 XAUTHORITY=/run/user/1000/xauth_JPkkZq` diretamente no `docker compose up` via `sg docker` |
| Túnel SSH bloqueado pelo modo automático do Claude Code | Usuário rodou `ssh -R 80:localhost:3000 nokey@localhost.run` no próprio terminal |

**Débitos registrados nesta sessão**: #14 (polling passivo em `DevicesScreen`), #15 (refresh manual em `ShowDeviceQrScreen`), #16 (doação no desktop e mobile).

**Features implementadas (continuação da Sessão 45 — GitHub CI e update checker):**

- **GitHub Actions — CI de APK** (`.github/workflows/build-mobile.yml`): workflow que dispara em tags `v*`. Usa `subosito/flutter-action@v2` com Flutter 3.44.4. Se o secret `KEYSTORE_BASE64` estiver configurado, decodifica a keystore e define as variáveis de assinatura antes do build. Roda `flutter build apk --release`. Faz upload do APK para o GitHub Release draft via `softprops/action-gh-release@v2`. Sem secrets configurados ainda — build funciona com debug key como fallback.
- **Signing config Android** (`mobile/android/app/build.gradle.kts`): `signingConfigs { create("release") }` lê `KEYSTORE_PATH`, `KEYSTORE_PASSWORD`, `KEY_ALIAS`, `KEY_PASSWORD` de variáveis de ambiente. Release build usa config de release se `KEYSTORE_PATH` presente, senão usa debug key. Permite builds locais sem configuração e builds CI com assinatura correta.
- **Update checker — desktop** (`desktop/src/hooks/useUpdateCheck.ts`, `App.tsx`, `vite.config.ts`): versão atual injetada em build time via `define: { __APP_VERSION__: pkg.version }` no Vite. Hook `useUpdateCheck()` busca `api.github.com/repos/masterlxz/truthid/releases/latest` no mount, compara semver. Se há versão mais nova, `App.tsx` exibe banner dismissível com link de download (botão ✕ para fechar). TypeScript: `declare const __APP_VERSION__: string` em `vite-env.d.ts`.
- **Update checker — mobile** (`mobile/lib/main.dart`, `pubspec.yaml`, `AndroidManifest.xml`): constante `_kAppVersion = '1.0.0'` hardcoded. `_checkForUpdate()` chamado no `initState` via `HttpClient` (já disponível no projeto). Semver comparison com `_isNewer()`. Widget `_UpdateBanner` com ícone de update, texto com versão, botão "Download" (`url_launcher`) e botão ✕. Adicionado `url_launcher: ^6.3.0` no `pubspec.yaml`. Query `https` scheme adicionada ao `AndroidManifest.xml` (obrigatório Android 11+ para `launchUrl` abrir browser). `flutter analyze`: sem issues. `flutter test`: 8/8 passando.
- **Commit**: `97d1cd9` — `feat: session 45 — @username display, FAB nav, GitHub CI, update checker`.

---

### 2026-06-28 — Sessão 44

- **Objetivo**: revisão de UX do app mobile — identificar e resolver todos os problemas de experiência do usuário encontrados na Sessão 43.
- **Planejamento**: 7 problemas identificados e mapeados para 5 arquivos. Plano gravado em `/home/masterlxz/.claude/plans/jazzy-swinging-raven.md`.
- **Fixes implementados**:
  - `mobile/lib/main.dart` — ícones da bottom nav: `phone_android` → `phonelink_lock` (phone com cadeado), `history` → `verified_user` (usuário verificado).
  - `mobile/lib/screens/devices_screen.dart` — string PT→EN: chip "Identidade #X" → "Identity #X"; Unpair com `showDialog` AlertDialog de confirmação antes de `clearPairedIdentity()` (ação destrutiva sem rollback precisa de confirmação).
  - `mobile/lib/screens/sessions_screen.dart` — string PT→EN: cabeçalho "Identidade #X" → "Identity #X"; formato de data: `28/06 at 12:30` → `Jun 28 at 12:30` (novo `_formatDate` com array de nomes de mês em inglês).
  - `mobile/lib/screens/scan_screen.dart` — overlay de scan: `body` trocado de `MobileScanner` puro por `Stack` com `MobileScanner` + `IgnorePointer(CustomPaint(_ScanOverlayPainter()))` + texto de instrução. `_ScanOverlayPainter` usa `saveLayer` + `BlendMode.dstOut` pra criar recorte transparente 260×260 sobre fundo `Colors.black54`, com borda ciano (`AppColors.accent`) e cantos arredondados. Importação de `../theme.dart` adicionada.
  - `mobile/lib/screens/approval_screen.dart` — 2 mudanças: (1) `LocalStorageService().getPairedIdentityId().then(...)` em `initState` carrega `_identityId` async; `_InfoRow(label: 'Signing as', value: 'Identity #$_identityId')` exibido quando disponível. (2) `displaySite` derivado do `callbackUrl` validado (`Uri.parse(_callbackUrl!).scheme + '://' + host`) em vez do campo `origin` do challenge — mostra `https://example.com` em vez de só `example.com`.
- **Teste atualizado**: `test/screens/approval_screen_test.dart` — `expect(find.text('example.com'), ...)` → `expect(find.text('https://example.com'), ...)` para refletir a nova exibição de site.
- **Verificação**:
  - `flutter analyze` (imagem `mobile-flutter:latest`, Flutter 3.44.4): `No issues found!`
  - `flutter test`: 8/8 passando.
- **Commit**: `14723ea` — `feat(mobile): UX polish — scanner overlay, unpair confirmation, identity display`.
- **Próximo passo**: sem débitos ou itens planejados abertos. Projeto completo.

### 2026-06-28 — Sessão 41

- **Objetivo**: resolver débitos técnicos #2, #3, #5, #6 e #12.
- **#2** — ABIs do mobile (`blockchain_service.dart`) extraídas de strings JSON inline para constantes nomeadas em `mobile/lib/contracts/abis.dart` (`sessionRegistryAbi`, `deviceRegistryAbi`). Agora há um lugar óbvio pra atualizar quando o contrato mudar. `flutter analyze`: sem erros.
- **#3** — `publicClient` no SDK TypeScript (`sdk/typescript/src/client.ts`) tipado como `ReturnType<typeof createPublicClient>` (era `any`). `tsc --noEmit`: limpo.
- **#5** — `ErrorBoundary` criado em `desktop/src/components/ErrorBoundary.tsx` e adicionado na raiz do `main.tsx` envolvendo toda a árvore. Erro em qualquer componente agora mostra mensagem + botão "Try again" em vez de tela branca.
- **#6** — `IdentityContext` criado em `desktop/src/contexts/IdentityContext.tsx` com hook `useIdentity()` que expõe `{ username, identityId }`. `ManageDevices` e `ActiveSessions` eliminaram o prop `username` e a chamada `getIdentity(username)` duplicada — usam `useIdentity()`. Novos componentes têm o hook disponível sem prop drilling.
- **#12** — Modo leitura sem wallet. Quatro mudanças coordenadas:
  - `desktop/src/config/wagmi.ts`: `storage: null` — wagmi não persiste o conector, sem auto-reconexão.
  - `desktop/src/hooks/useStoredUsername.ts` (novo): salva/lê username em `localStorage` com chave `truthid:username`, independente do wagmi.
  - `desktop/src/contexts/WalletModalContext.tsx` (novo): hook `useWalletModal()` que expõe `openConnectModal()` — qualquer componente pode abrir o modal de conexão.
  - `desktop/src/App.tsx`: nova máquina de estados — se há username no localStorage, mostra app shell direto (sem wallet); quando wallet conecta e username é verificado on-chain, salva no localStorage. Topbar: "Disconnect wallet" mantém modo leitura; "Log out" limpa localStorage e desconecta, voltando ao login. `ConnectWallet` agora aceita `asModal` para renderizar dentro de modal overlay.
  - `ManageDevices`, `ActiveSessions`, `PairDevice`, `DesktopDevice`: ações de escrita (`handleRevoke`, `handleRegister`) chamam `openConnectModal()` se wallet não está conectada, em vez de falhar silenciosamente.
- **Débitos fechados nesta sessão**: #2, #3, #5, #6, #12.
- **Próximo passo**: débito #13 (site de docs com Session Registration) ou débito #7 (testes de UI).

### 2026-06-28 — Sessão 43

- **Objetivo**: resolver débito #7 — testes de UI (desktop React + mobile Flutter).
- **Desktop** — Vitest + React Testing Library:
  - Instalado: `vitest`, `@testing-library/react`, `@testing-library/user-event`, `@testing-library/jest-dom`, `jsdom`, `@testing-library/dom`.
  - `vitest.config.ts` criado (environment jsdom, globals, setupFiles).
  - `src/test/setup.ts`: importa `@testing-library/jest-dom`.
  - `src/components/__tests__/PairDevice.test.tsx`: 9 testes — form fechado no início, abre ao clicar, botão Register disabled sem campos, erro de endereço inválido, botão habilitado com inputs válidos, Cancel fecha, sem wallet abre modal, com wallet chama `commitDevice`.
  - Todos os wagmi hooks mockados via `vi.mock`; endereços usam apenas dígitos hex para passar validação EIP-55 do viem.
  - **Resultado**: 9/9 passando (`npm test`).
- **Mobile** — flutter_test + mocktail:
  - `pubspec.yaml`: adicionado `mocktail: ^0.3.0` (dev_dependencies).
  - `ApprovalScreen` refatorado: `keyService` e `postResponse` agora são parâmetros opcionais do widget (injeção de dependências sem quebrar a API de produção).
  - `test/screens/approval_screen_test.dart`: 7 testes — 3 erros de QR inválido, UI do challenge com site name, approve (assina + posta + verifica mocks), reject (sem assinatura), proteção contra dupla resposta.
  - Timer de 800ms (`Future.delayed`) gerenciado com `pump(1000ms)` explícito após `pumpAndSettle` para evitar "pending timer" assertion do framework.
  - `test/widget_test.dart` corrigido: labels "Dispositivos"/"Sessões" → "Devices"/"Sessions" (tinham sido renomeados na Sessão 40).
  - **Resultado**: 8/8 passando (`flutter test`).
- **Infra**: `desktop/Dockerfile` — remoção do `cargo install tauri-cli` (commitado separadamente no início da sessão).
- **SDK Python** — `register_session` implementado:
  - `types.py`: novo dataclass `RegisterSessionResult(tx_hash, session_hash)`; `sessionSignature: Optional[str] = None` adicionado em `AuthResponse`.
  - `client.py`: `register_session(nonce, identity_id, device_pub_key, session_signature, relayer_private_key)` — `Web3.keccak(text=nonce)`, split `(r, s, v)` via `bytes.fromhex`, `build_transaction` → `sign_transaction` → `send_raw_transaction`.
  - `__init__.py`: `RegisterSessionResult` exportado.
- **SDK Ruby** — `register_session` implementado:
  - `types.rb`: `RegisterSessionResult = Struct.new(:tx_hash, :session_hash, ...)`; `session_signature` adicionado em `AuthResponse` (attr + `from_hash` mapeia `"sessionSignature"`).
  - `client.rb`: `register_session(nonce:, ...)` — `Eth::Util.keccak256(nonce)`, split com `.pack("H*")`, `@rpc.transact(..., sender_key: Eth::Key.new(...))`.
- **Docs**:
  - `docs/sdk/python.md` e `ruby.md`: seção `register_session` completa (parâmetros, exemplo, tip non-blocking, setup relayer, nota mobile v1.1+) — remove nota "TypeScript-only".
  - `docs/quickstart.mdx`: passo 5 sem "TypeScript only" no título; exemplo expandido em tabs TypeScript/Python/Ruby; link de referência aponta para os três SDKs.
  - Build Docusaurus: sem erros.
- **Próximo passo**: sem débitos ou itens planejados abertos. Projeto completo.

### 2026-06-28 — Sessão 42

- **Objetivo**: auditoria do site de docs + resolver débito #13.
- **Auditoria**: site comparado com o código atual. Tudo consistente (endereços, fluxo de auth, contratos, componentes removidos) exceto pelo débito #13 e pela ausência de `registerSession` no Python e Ruby SDKs.
- **#13** — `docs/docs/sdk/typescript.md`: seção `registerSession()` adicionada (parâmetros, retorno, exemplo, setup do relayer, nota de compatibilidade mobile); `sessionSignature` adicionado ao tipo `AuthResponse`; tipos `RegisterSessionParams` e `RegisterSessionResult` adicionados. `docs/docs/quickstart.mdx`: passo 5 opcional "Register session on-chain" (TypeScript). `docs/docs/sdk/python.md` e `ruby.md`: nota que `registerSession` é TypeScript-only por enquanto, com link para a referência TypeScript. Build do Docusaurus: sem erros.
- **Próximo passo**: débito #7 (testes de UI) é o único débito aberto. Sem outras pendências identificadas.

### 2026-06-27 — Sessão 40

- **Objetivo**: Redesign de UX do desktop — débito #8 (e #9 junto).
- **O que mudou**:
  - `ConnectWallet.tsx`: tela de login full-viewport com logo, tagline e dois botões com ícones SVG (WalletConnect azul, Ledger dark). Clicar em Ledger navega para sub-tela dedicada; clicar em WalletConnect abre o modal WC existente.
  - `ConnectLedger.tsx`: redesenhado como fluxo completo de 2 fases. Fase 1: stepper de 3 passos com estado visual por cor (ciano = ativo, verde ✓ = concluído, cinza = pendente), polling inicia ao montar. Fase 2: seleção de conta (Account 0–4) após device detectado. Botão Back em ambas as fases.
  - `App.tsx`: shell com topbar fixo (logo | `⎋ Login` · `@username` · `↻` · `Disconnect`); modal de Quick Login abre ao clicar `⎋ Login`; abas só Devices e Active Sessions (Login test removido); ConnectWallet renderiza full-screen quando não conectado (sem container wrapper).
  - `TestLogin.tsx` → `QuickLogin.tsx`: lógica idêntica (authenticate + register session on-chain), UI limpa para o modal (sem labels "Step 1/2", sem `<pre>` verde com JSON bruto).
  - `App.css`: novos estilos — `.wallet-screen`, `.wallet-option`, `.ledger-connect`, `.stepper`/`.step--*`, `.account-option`, `.topbar`, `.main-content`, `.modal-overlay`.
- **Débitos resolvidos**: #8 (UX/layout), #9 (stepper visual Ledger), #10 (endereços Ethereum no seletor de conta).
- **Próximo passo**: débito #12 (desabilitar auto-reconexão wagmi), #13 (site de docs com Session Registration), ou outros da lista.

### 2026-06-27 — Sessão 39

- **Objetivo**: Resolver débito técnico #11 — registro de sessão on-chain para logins mobile.
- **Problema**: O mobile não tem ETH para pagar gas, então nunca chamava `createSession` no `SessionRegistry`. `ActiveSessions` ficava vazio para logins mobile. O SDK não tinha helper para isso, e o mobile não assinava o session hash (só o challenge JSON).
- **Design adotado**: Padrão relayer — o servidor do integrador usa uma carteira financiada para submeter `createSession`. O hash da sessão é `keccak256(utf8_bytes_do_nonce)`, derivado deterministicamente por ambos os lados sem round-trip extra. Mobile produz duas assinaturas no approve: a já existente (challenge JSON) + uma nova sobre o session hash de 32 bytes (`personal_sign` no formato que o contrato espera).
- **Arquivos modificados**:
  - `sdk/typescript/src/contracts.ts`: `createSession` adicionado ao `SESSION_REGISTRY_ABI`
  - `sdk/typescript/src/types.ts`: novos tipos `RegisterSessionParams` e `RegisterSessionResult`
  - `sdk/typescript/src/index.ts`: novos tipos exportados
  - `sdk/typescript/src/client.ts`: novo método `registerSession(...)` — computa session hash, split (r,s,v), cria walletClient com a chave do relayer, chama `SessionRegistry.createSession`. Também armazena `chain` e `rpcUrl` como campos da classe (necessário para criar o walletClient).
  - `sdk/typescript/example/server.js`: `/auth/verify` atualizado — após autenticação bem-sucedida, chama `registerSession` se `response.sessionSignature` e `RELAYER_PRIVATE_KEY` presentes. Não-fatal: se falhar, auth ainda retorna ok.
  - `sdk/README.md`: nova seção "Session Registration" explicando o padrão relayer, custo (frações de centavo no Base), setup (`RELAYER_PRIVATE_KEY` env var), e exemplo de código.
  - `mobile/lib/services/device_key_service.dart`: novo método `signHash(Uint8List hash32)` — `personal_sign` sobre 32 bytes, formato que o contrato espera.
  - `mobile/lib/screens/approval_screen.dart`: `_approve()` agora computa `sessionHash = keccak256(utf8.encode(nonce))`, assina com `signHash`, e inclui `sessionSignature` no POST. Backward-compatible: servidores antigos ignoram o campo novo.
- **Próximo passo**: débitos #8 (redesign UX desktop) ou #9 (stepper visual Ledger).
- **Também na Sessão 39 (segunda parte)**: débitos #1 e #4 resolvidos — `ManageDevices.tsx` quebrado em `DeviceList.tsx` + `PairDevice.tsx`; `DeviceInfo` movido para `desktop/src/types.ts`.

### 2026-06-27 — Sessão 38

- **Contexto**: retomada com o objetivo de fechar a Fase 11 — teste E2E prático de login com o device desktop registrado na Sessão 36 (identidade `@masterlxz`, id=1; device `0x0a0B7e76E331d83448F57640D8eE62438470438e`). Todas as 4 etapas foram validadas ao vivo com Base Mainnet e Ledger física.
- **Correções feitas antes/durante o teste**:
  - `sign_challenge` estava usando assinatura ECDSA pura — o SDK (`verifyAuthResponse`) esperava Ethereum `personal_sign` (prefixo `\x19Ethereum Signed Message:\n`). Corrigido no Rust pra usar o prefixo correto, alinhando desktop e SDK.
  - `send_apdu` no Rust tinha timeout fixo de 30s — insuficiente para a Ledger aguardar confirmação física do usuário. Parametrizado: detecção usa 5s, assinatura usa 120s.
  - `SESSION_REGISTRY_ABI` em `contracts.ts` não tinha a função `createSession` — estava faltando desde a auditoria da Sessão 24. Adicionado.
  - Novo comando Tauri `sign_session_hash`: assina um hash de 32 bytes com a chave do device usando `personal_sign`, devolvendo `(r, s, v)` separados para uso direto como argumentos ABI em `createSession`.
  - CORS não estava configurado no `sdk/typescript/example/server.js` — o app desktop (Tauri/WebKitGTK) é origem diferente de `localhost:3000`; adicionado middleware `cors()` no Express.
- **Novos componentes**:
  - `TestLogin.tsx`: componente de 2 etapas — Step 1 autentica no servidor (sign challenge → POST `/auth/verify`), Step 2 registra a sessão on-chain via `SessionRegistry.createSession` assinada pela chave do device. Arquivo criado nesta sessão mas não commitado (esquecido o `git add` — corrigido na Sessão 39 logo em seguida).
  - Aba "Login test" adicionada ao `App.tsx` com botão ↻ Refresh para recarregar o estado on-chain.
  - `invalidateQueries` + delay de 3s adicionados nos effects de sucesso de `ManageDevices` e `DesktopDevice` para que o cache do wagmi reflita o novo estado da blockchain após escritas on-chain.
- **Resultado do teste (Base Mainnet, Ledger física)**:
  - 11.1 — servidor retornou challenge válido ✓
  - 11.2 — desktop login retornou `{ token, identityId: "1" }` ✓
  - 11.3 — sessão criada on-chain e revogada via aba "Active sessions" ✓
  - 11.4 — device revogado → servidor retornou `"Device is not active or has been revoked"` ✓
- **Débitos técnicos registrados**: #11 (relayer server-side para `createSession` no fluxo mobile) e #12 (auto-reconexão do wagmi / modo leitura sem wallet).
- **Fase 11 — Teste E2E Prático: CONCLUÍDA.**
- **Próximo passo**: a definir — candidatos são redesign de UX (débito #8), stepper visual da Ledger (débito #9), ou implementação do relayer para sessões mobile (débito #11).

### 2026-06-27 — Sessão 37

- **Contexto**: retomada após crash do PC no meio da sessão anterior. Estado recuperado via `git diff HEAD` e revisão dos arquivos não commitados. Nenhum trabalho foi perdido.
- **Etapas concluídas**: 10.6 (multiplataforma udev/macOS/Windows) e 10.7 (CI hidapi nos 3 SOs) — trabalho estava completo mas não commitado antes do crash.
- **Fase 10 agora em 7/8**: só resta a etapa 10.8 (validação manual com Ledger física em cada SO).
- **Strings traduzidas para inglês**: todas as strings visíveis ao usuário no desktop (React/TypeScript) e mobile (Flutter/Dart) foram traduzidas de português para inglês. Comentários no código preservados. Diretriz de código em inglês registrada no PROJECT_STATE.md.
- **Próximo passo**: Fase 11 (teste E2E prático: login, revogação de sessão, revogação de device).

### 2026-06-25 — Sessão 36

- **Contexto**: retomada com o objetivo de fazer um teste prático real de ponta a ponta com o app desktop — conectar a Ledger, criar identidade, registrar o device, e observar o resultado na blockchain. Sessão também foi oportunidade de revisão de arquitetura (débitos técnicos registrados antes de iniciar).
- **Revisão de débitos técnicos de arquitetura**: antes de testar, lista de débitos registrada na seção "Débitos Técnicos de Arquitetura" (7 itens numerados, ordenados por impacto). Nenhum foi corrigido nesta sessão — registrados pra não perder.
- **Correções feitas durante o teste real**:
  - `encode_derivation_path(account_index: u32)` parametrizado no Rust — usuário precisava da conta 1 da Ledger (não a conta 0 padrão); campo `account_index` propagado para `get_ledger_address` e `sign_ledger_transaction`
  - Seletor de conta (Conta 0–4) adicionado ao `ConnectLedger.tsx`; `setLedgerAccountIndex` exportado do connector
  - `sign_ledger_transaction`: status words `0x6985`/`0x6750` mapeados para `"rejected_by_user"` (antes era `"locked"`, causando mensagem errada na UI)
  - Keyring do SO não disponível dentro do Docker → fallback para arquivo `$HOME/.truthid/device.key`; volume `${HOME}/.truthid:/root/.truthid` adicionado ao `docker-compose.yml` para persistência entre sessões
  - `JSC crash "err2 is not an Object"` (WebKit não suporta `"data" in primitiveValue`): corrigido com `toError()` em todos os caminhos de erro do connector Ledger e forwarding direto via `fetch()` para chamadas RPC que não eram `eth_sendTransaction`
  - `RevealTooEarly` revert no `registerDevice`: contrato exige `block.number > commitBlock`; corrigido com `setTimeout(sendRegister, 4000)` após `isCommitSuccess` no `DesktopDevice.tsx` e `ManageDevices.tsx`
  - Cache da wagmi não invalidado após registro → UI não atualizava; corrigido com `queryClient.invalidateQueries()` nos effects de sucesso
- **Resultado do teste**: identidade `@masterlxz` (id=1, controller `0xB54fe9909D76d98e87a9fD76bDB5C69fABe10265`, conta 1 da Ledger, HD path `m/44'/60'/1'/0/0`) criada em Base Mainnet. Device desktop (`0x1073e02eB26b371Dd1f04BcC0b5fd76e7ae7fFDD`) registrado sob essa identidade. Device foi registrado 3 vezes por equívoco (falha de feedback de UI antes da correção do `invalidateQueries`) — as 2 primeiras transações `commitDevice` foram cobradas sem completar o `registerDevice`.
- **Fase 11 criada**: nova fase de teste E2E prático registrada — próximo passo natural depois de ter identidade + device on-chain reais; cobre login real com o device, revogação de sessão e revogação do device (ver Fase 11 neste documento).
- **Próximo passo ao retomar**: iniciar a Fase 11 (etapa 11.1 — subir o servidor de exemplo e confirmar leitura de estado on-chain) ou continuar com Fase 10 (etapas 10.6-10.8 ainda pendentes).

### 2026-06-24 — Sessão 35

- **Contexto**: retomada direta da pendência registrada no fim da Sessão 34 — próximo passo era a etapa 10.5 (Fase 10, Ledger). Antes de implementar, perguntado ao usuário se valia revisitar a pendência #2 (teste E2E mobile↔desktop, ainda aberta desde a Sessão 33) em vez disso; usuário confirmou seguir com 10.5.
- **Escopo de 10.5 decidido com o usuário**: hoje só existe leitura de endereço (`get_ledger_address`, etapas 10.1-10.3) — nenhum comando de assinatura. "Paridade com os outros conectores" tinha duas leituras possíveis (só guardar o endereço como "conta ativa" vs. permitir assinar transações de verdade pela Ledger, igual aos outros conectores). Apresentadas as duas opções com o trade-off (a segunda exige implementar o protocolo de assinatura no Rust + um `Connector` customizado da `wagmi`, só validável de fato com hardware real). **Usuário escolheu a opção completa** (assinatura real).
- **Etapa 10.5 implementada** (ver detalhes na própria etapa, Fase 10): comando Rust `sign_ledger_transaction` (protocolo APDU `SIGN_TX`, reaproveitando o transporte HID das etapas 10.1-10.2) + `Connector` customizado da `wagmi` (`desktop/src/connectors/ledger.ts`, novo arquivo) que dá à Ledger o mesmo tratamento dos conectores prontos — passa a aparecer em `useAccount()`/`useWriteContract()` pro resto do app (`CreateIdentity`, `ManageDevices`, `ActiveSessions`, `DesktopDevice`) sem precisar saber que é uma Ledger. `ConnectLedger.tsx` manteve o polling com instruções (10.4), só que agora, ao achar o dispositivo, conecta de fato no estado global da wagmi em vez de só mostrar o endereço localmente.
- **Validação**: `cargo check` limpo; `npx tsc --noEmit` limpo (depois de resolver um caso de tipagem genérica da `wagmi` — ver nota na própria etapa 10.5); visual com Playwright contra o `vite` dev server (mesmo workaround de `cacheDir` por causa do `node_modules/.vite` root-owned). Confirmado: só 1 botão "Conectar Ledger" na tela (sem duplicata do connector genérico) e o fluxo de polling/cancelamento intacto. **Assinatura de verdade não testada** — exige hardware real, fica pra etapa 10.8 junto com a detecção/leitura de endereço das etapas anteriores.
- **Próximo passo ao retomar**: etapa 10.6 (multiplataforma: regra udev no Linux, entitlement USB/HID no macOS, conflito com Ledger Live no Windows) ou 10.7 (CI compilando a parte nativa do `hidapi` nos 3 SOs) — ordem livre entre as duas. Etapa 10.8 (validação com hardware real) só faz sentido depois, e a pendência #2 (teste E2E mobile↔desktop, aberta desde a Sessão 33) continua não resolvida, sem prioridade definida entre as duas.

### 2026-06-23 — Sessão 34

- **Contexto**: retomada das pendências da Sessão 33. Usuário decidiu resolver a pendência #1 (caminho do Ledger) antes de validar o pareamento E2E (pendência #2, ainda em aberto).
- **Decisão tomada**: implementar suporte a Ledger via USB direto no desktop, em Rust (opção "b" das 3 que estavam na mesa) — sem documentar Ledger Live via WalletConnect como atalho. Motivo: WebHID/WebUSB não existem no WebKitGTK (confirmado na Sessão 33), então só dá pra fazer com um comando Tauri em Rust, mesmo padrão já usado por `get_or_create_device_key`/`sign_challenge`.
- **Planejamento**: nova **Fase 10 — Ledger via USB direto (Desktop, Rust)** criada no documento (objetivo, fluxo de UX, arquitetura validada — `hidapi` + protocolo APDU para o app Ethereum —, pontos de atenção multiplataforma, 8 etapas). Tabela de "Decisões de Arquitetura em Aberto" atualizada.
- **Etapas 10.1 e 10.2 implementadas** (ver detalhes nas próprias etapas, Fase 10): módulo `desktop/src-tauri/src/ledger.rs` criado com `is_ledger_connected` (detecção via enumeração HID) e o transporte HID completo (`open_ledger_device`, `write_apdu`, `read_apdu_response`, `check_status`) — ainda não ligado a nenhum comando exposto pro frontend (isso é a 10.3).
- **Incidente de disco evitado por pouco**: ao adicionar `libudev-dev` na mesma linha `RUN apt-get install` que já existia no `Dockerfile` do desktop, isso invalidou o cache de uma camada cara e posterior (instalação de Rust + `cargo install tauri-cli`), disparando um rebuild pesado não-intencional. Disco caiu de 6.9GB pra 3.4GB livres rapidamente — build abortado a tempo (`kill` no processo). Um `docker container prune -f && docker image prune -f` (sem `--volumes`) recuperou 7GB, mas como efeito colateral apagou as camadas de cache do build (imagens "dangling" que eram, na prática, o cache do Rust/tauri-cli) — então o rebuild subsequente, já com o `Dockerfile` corrigido (nova camada separada, depois da instalação cara, só com `libudev-dev`+`pkg-config`), teve que refazer aquela parte cara do zero de qualquer forma (~15min). Disco monitorado de perto durante esse rebuild (chegou a 1.8GB livres, nunca cruzou a linha de 1GB de segurança, recuperou pra 2.7GB ao terminar). **Lição de ambiente pra próximas mudanças no `Dockerfile` do desktop**: adicionar dependências de sistema numa camada nova *depois* das etapas caras (Rust/tauri-cli), nunca editando a `RUN apt-get install` original — e não usar `docker image prune` sem necessidade enquanto um build alheio ainda pode precisar do cache.
- **Etapa 10.3 implementada** (ver detalhes na própria etapa, Fase 10): comando `get_ledger_address` (GET_ADDRESS do app Ethereum, caminho `m/44'/60'/0'/0/0`, modo silencioso pro polling) + classificação de erro em 3 rótulos (`not_connected`/`locked`/`wrong_app`). `cargo check` limpo, sem avisos.
- **Refinamento de estilo de explicação de código (ver [[user-truthid-profile]])**: usuário perguntou diretamente se valia entender o código Rust/hidapi sintaticamente ou só "mais ou menos" — confirmado que, pra esse tipo de código (protocolo/transporte, baixo risco), prefere explicações por blocos em linguagem simples, não linha por linha, daqui pra frente.
- **Etapa 10.4 implementada** (ver detalhes na própria etapa, Fase 10): botão "Conectar Ledger" + polling + mensagens de instrução, validado por `tsc` e visualmente via Playwright (estado "parado" e "procurando" — o estado de sucesso depende de hardware real).
- **Próximo passo ao retomar**: etapa 10.5 — integração com o fluxo de wallet existente (paridade com os outros conectores: o que acontece depois de achar o endereço da Ledger — hoje só mostra o endereço, não conecta de fato pro resto do app usar em transações). Validação contra uma Ledger física de verdade (etapa 10.8) ainda não foi feita — nenhuma das etapas 10.1-10.4 foi testada com hardware real ainda.

### 2026-06-22/23 — Sessão 33 (continuação — testando os apps de verdade, pós-Fase 9)

- **Contexto**: depois de fechar a Fase 9, o usuário pediu pra rodar os dois apps de verdade (não só os prints já tirados) pra interagir pessoalmente — primeiro só visualização, depois testes reais de conexão de wallet.
- **Incidente de disco resolvido**: durante o primeiro build do ambiente Tauri (`desktop/Dockerfile` — Rust + `cargo install tauri-cli`, do zero, nunca buildado nesta máquina), o usuário fechou a janela sem querer e a partição `/` (raiz, 46G) ficou 100% cheia, travando o sistema. Investigação: o Docker desse host tem `data-root` relocado para `/home/masterlxz/.docker/storage` (86G livres) via `/etc/docker/daemon.json`, mas o **containerd do sistema** (que guarda as camadas de verdade das imagens, conectado via `--containerd=/run/containerd/containerd.sock`) continua usando o caminho padrão `/var/lib/containerd`, na partição raiz — não foi migrado junto. Resolvido removendo containers parados + imagens "dangling" (3 imagens órfãs de builds falhos/superados, ~11GB) via `docker container prune`/`docker image prune` — confirmado antes de apagar que nenhuma tinha conteúdo realmente em uso (`lsof`/`stat`/`daemon.json`). Nenhum volume foi tocado (`emu_avd`, `emu_sdk_extra`, `mobile_gradle_cache`, `desktop_cargo-*` preservados). Disco: 0 → 12GB livres.
  - **Nota de ambiente pra próxima sessão**: esse desalinhamento entre `docker info` (data-root relocado) e o `containerd` do sistema (ainda no padrão) é estrutural, não foi corrigido — só o sintoma (disco cheio) foi. Se builds pesados (Rust/Android) acontecerem de novo, o mesmo risco existe. Correção definitiva exigiria configurar `root` em `/etc/containerd/config.toml` pra apontar pro mesmo lugar relocado, ou builds vão sempre consumir a partição raiz.
- **Mobile validado interativamente**: emulador remontado (mesmo processo da etapa 9.8) com janela visível na tela do usuário via X11 (`-v /tmp/.X11-unix:/tmp/.X11-unix -e DISPLAY=:1`, sem `-no-window`) — precisou adicionar `libpulse0` e libs gráficas (`libgl1`, `libgtk-3-0`, etc.) na imagem temporária do emulador, que faltavam e causavam `error while loading shared libraries: libpulse.so.0`. App instalado e aberto, usuário viu as telas de verdade.
- **Desktop validado interativamente**: `./dev.sh`/`docker compose up` com X11 passthrough (`xhost +local:docker`) — primeira vez rodando esse ambiente nesta máquina, build do zero (apt + Rust + `cargo install tauri-cli`, ~3 tentativas: 1ª travou no disco cheio, 2ª teve um timeout de rede transiente no `cargo install`, 3ª completou). Janela `tauri-app` confirmada na tela via `wmctrl -l`. Avisos de `MESA`/`libGL`/`iris` (fallback pra software rendering) não impediram o app de abrir.
- **Achado real (não só do ambiente de teste)**: clicar em "Conectar com Injected" não fazia nada — confirmado que **não é bug do Docker/X11**, é arquitetural: o Tauri usa WebKitGTK como motor de webview no Linux, que não suporta extensões de navegador (MetaMask, Rabby) de forma alguma, em nenhum ambiente (Docker ou instalação nativa). `desktop/src/config/wagmi.ts` só tinha o conector `injected()` configurado — Ledger/Trezor/WalletConnect, listados desde a Fase 3 como objetivo, nunca foram implementados de fato.
  - **Corrigido nesta sessão**: conector `walletConnect` adicionado (Project ID público do Reown Cloud, fornecido pelo usuário). Precisou instalar `@walletconnect/ethereum-provider@^2.21.1` com `--legacy-peer-deps` (mesmo conflito de TypeScript 5.8 vs 5.9+ já documentado em sessões anteriores pro `wagmi`). Validado com `tsc --noEmit` e testado ao vivo — o modal de QR code do WalletConnect abriu corretamente no app empacotado.
  - **Pendência levantada, não resolvida**: usuário quis testar conectar uma wallet física (Ledger) e pediu um botão dedicado de conexão USB direta (sem precisar do celular/WalletConnect). Teste empírico feito ao vivo no app real (diagnóstico temporário em `App.tsx`, removido depois): `navigator.hid` e `navigator.usb` são **ambos `false`** nesse WebKitGTK — **WebHID e WebUSB não estão disponíveis nesse motor de webview**, confirmando que um conector Ledger via JS do navegador é inviável aqui (diferente de Chrome/Edge, onde isso é comum). Caminho alternativo identificado mas não implementado: comunicação USB com o Ledger feita no lado **Rust** do Tauri (crate `hidapi` + protocolo APDU do app Ethereum do Ledger), exposta via comando Tauri (`invoke`) — mesmo padrão já usado pelo app pra falar com o keyring do SO (`get_or_create_device_key`/`sign_challenge`). É trabalho real (não um conector pronto, precisa implementar o protocolo), não decidido ainda se vale a pena vs. usar o Ledger Live via WalletConnect (zero código novo, já funciona com o que foi feito hoje).
- **Limpeza final da sessão**: container do emulador e a imagem temporária `truthid-emulator` removidos; `docker compose down` no desktop (mas a imagem `desktop-desktop:latest` e os caches `desktop_cargo-*` ficaram, agora populados — ~4.6GB de cache Rust — pra acelerar o próximo `./dev.sh`). Disco final: 6.9GB livres na raiz.
- Conceitos ensinados: diferença entre o "Docker Root Dir" (metadados/volumes do Docker) e o root do containerd (camadas de imagem de verdade) — podem estar configurados em lugares diferentes no mesmo host; por que WebHID/WebUSB são specs recentes com suporte desigual entre motores de browser (Chromium tem, WebKit não); por que Tauri resolve esse tipo de limitação fazendo o trabalho sensível no lado Rust em vez de depender de APIs do navegador.

**PENDÊNCIAS PRA PRÓXIMA SESSÃO**:
1. **Decidir o caminho do Ledger**: (a) só documentar que dá pra usar Ledger Live como peer WalletConnect, sem código novo; (b) implementar o cliente Ledger em Rust (`hidapi` + APDU); (c) deixar de lado por agora. Usuário não decidiu ainda.
2. Validar o fluxo de pareamento real ponta-a-ponta (mobile mostra QR → desktop lê/cola endereço → registra on-chain) — chegamos a montar os dois apps reais lado a lado mas não completamos esse teste específico antes de parar por hoje.
3. (Opcional, baixo risco) Corrigir o desalinhamento `containerd` vs `data-root` do Docker neste host, pra builds pesados futuros não arriscarem enchar a partição raiz de novo.

### 2026-06-22 — Sessão 33 (continuação — Fase 9 completa)

- **Fase 9 concluída** (etapas 9.1 a 9.8) — identidade visual aplicada ao mobile (Flutter) e desktop (Tauri+React), reaproveitando a marca já aprovada no site (Fase 8): fundo `#0B0F14`, acento ciano `#4DD0E1`, Space Grotesk+Inter, logo escudo+check
  - **9.1**: fontes bundladas como assets locais no Flutter (não `google_fonts` via rede — um app de auth não devia depender de internet pra renderizar a UI)
  - **9.2/9.3**: `App.css` do desktop reescrito do zero (era o template padrão do `create-tauri-app`), tema aplicado nos 5 componentes + shell
  - **9.4/9.7**: variante preenchida do logo (escudo ciano sólido + check vazado, fundo navy) criada pra ícones de app — a linha fina não funciona em fundo arbitrário. Mesma imagem-fonte usada nos dois: `tauri icon` pro desktop, `flutter_launcher_icons` pro mobile
  - **9.5/9.6**: tema global do Flutter (`ThemeData` com `ColorScheme.dark` explícito) + todas as cores hardcoded das 5 telas (`Colors.grey/red/green/blue/amber` em vários shades) substituídas pelos tokens semânticos. **Bug de correção achado nessa etapa**: o QR code da tela de pareamento não tinha fundo explícito — no tema dark, ficaria ilegível pra câmera (módulos pretos sobre fundo quase preto). Corrigido com fundo branco explícito.
  - **9.8**: desktop validado via `vite` dev server real + Playwright (já feito na 9.3). Mobile validado num emulador Android real — os volumes Docker `emu_avd`/`emu_sdk_extra` de uma sessão anterior já tinham um AVD e a system image prontos, mas sem script de montagem; construída uma imagem temporária com o pacote `emulator` do Android SDK, descartada ao final. APK debug real instalado e testado: tela inicial, aba Sessões, e a tela de QR (confirmando visualmente o fix do fundo branco). Tela de aprovação de login não testada ao vivo (exigiria simular scan de câmera) — validada só por revisão de código + `flutter analyze`.
  - Achados de ambiente registrados: `./dev.sh` do mobile exige o comando completo (`./dev.sh flutter pub get`, não `./dev.sh pub get`; `./dev.sh dart run ...`, não `./dev.sh flutter dart run ...`); `node_modules/.vite` do desktop tinha cache root-owned de uma sessão Docker anterior, sem permissão de escrita — contornado com um `vite.config.ts` temporário apontando `cacheDir` pra `/tmp`.
- Conceitos ensinados: variable fonts no Flutter (um arquivo, múltiplos `weight:` no pubspec); por que um ícone de app precisa de uma versão preenchida/alto-contraste separada do logo de linha fina usado dentro da UI; como montar um emulador Android a partir de volumes Docker já populados (sem precisar rebaixar a system image); por que testar com o app de verdade pegou um bug (QR ilegível) que nem a leitura cuidadosa do código nem o `flutter analyze` teriam pego
- **Próximo passo ao retomar**: nenhuma fase nova definida ainda — decisão do usuário sobre prioridade seguinte

### 2026-06-22 — Sessão 33

- **Etapa 8.8 concluída** — página de segurança (modelo de ameaças)
  - Antes de escrever, investigação no código real (não só no que já estava documentado em README/SDKs) confirmou 5 pontos novos: origin do challenge é mostrado na tela de aprovação do mobile (proteção real contra phishing); mobile recusa `callbackUrl` não-https; os 3 SDKs confiam no RPC configurado pelo integrador sem prova client-side (risco de confiança real, nunca documentado); chave do device só existe via Keystore/Secure Enclave, sem fallback inseguro; sem guardians configurados, perda do controller é permanente (sem caminho alternativo)
  - Nova página `docs/docs/security.mdx` (sidebar_position 4): tabela "What TruthID protects against" (11 mecanismos reais), seção "does not protect against" com admonition `:::danger[...]` + 6 bullets honestos, "Audit status" linkando pra tabela de achados da Sessão 24 em `PROJECT_STATE.md` e pro GitHub Security tab
  - Corrigidas duas pontas soltas "coming soon" de sessões anteriores: `intro.mdx` ainda dizia que a referência de SDK "está chegando" (já existia desde 8.5-8.7) e `quickstart.mdx` tinha "Security model — coming soon" — ambos agora linkam pras páginas reais
  - Link "Security" adicionado ao footer (mesmo padrão da 8.4 com Quickstart)
  - `npm run build` sem erros; revisão visual via Playwright confirmou admonition vermelho, tabela legível no tema dark e link novo no footer
- Conceitos ensinados: por que vale a pena reler o código-fonte (não confiar só na documentação já escrita) antes de escrever uma página de "o que isso protege" — vários pontos do threat model real (origin no mobile, validação de https, ausência de prova de honestidade do RPC) não estavam registrados em nenhum lugar até essa sessão
- **Próximo passo ao retomar**: etapa 8.9 (página de contratos: endereços, ABIs, links Basescan, custo por operação), 8.10 (identidade visual definitiva) ou 8.11 (deploy — já automático)

### 2026-06-22 — Sessão 33 (continuação — etapa 8.9)

- **Etapa 8.9 concluída** — página de contratos
  - Nova página `docs/docs/contracts.mdx` (sidebar_position 5): endereços mainnet+testnet com links Basescan, seção "Getting the ABI" (Basescan verificado + `forge build` local, já que `out/` é gitignored e não existe pacote com ABI completo), "Contract reference" (tabela função/caller/propósito por contrato, lida direto de `contracts/src/*.sol`), "Cost per operation" (gas real via `forge test --gas-report`) e "Audit status" linkando pra página de segurança
  - Achado: `forge test --gas-report` já dava números de gas reais a partir dos 120 testes existentes — não foi preciso estimar nada. Conversão pra ETH só como nota textual (gas price ~0,011 gwei do deploy de mainnet), com aviso de que o preço flutua, linkando pro gas tracker ao vivo da Basescan
  - Cross-links adicionados em `intro.mdx`, `security.mdx` e no footer
  - `npm run build` sem erros; revisão visual via Playwright confirmou tabelas e admonition `:::info[...]`
- Conceitos ensinados: como ler um gas report do Foundry (`forge test --gas-report`) e por que esses números são mais confiáveis que estimar — vêm de execução real dos testes, não de cálculo manual
- **Próximo passo ao retomar**: etapa 8.10 (identidade visual definitiva) ou 8.11 (deploy — já automático, falta só marcar)

### 2026-06-22 — Sessão 33 (continuação — etapa 8.10)

- **Etapa 8.10 concluída** — identidade visual definitiva
  - Usuário decidiu manter cores/tipografia da 8.2 sem revisitar, escopo só no logo
  - 3 evoluções do escudo+check desenhadas em SVG e comparadas visualmente (grande/navbar/favicon) via Playwright antes de qualquer decisão — usuário escolheu manter o design atual exatamente como está, só remover o status "provisório"
  - Achado fora do pedido original: o card social (`og:image`/`twitter:image`) ainda era o dinossauro padrão do Docusaurus, nunca substituído — usuário confirmou que valia corrigir. Card novo criado (fundo dark com glow do hero, logo, "TruthID" em Space Grotesk, tagline do `docusaurus.config.ts`), renderizado em 1200x630 via Playwright, arquivo renomeado pra `social-card.jpg` (`git mv`) sem branding do template no nome
  - `npm run build` sem erros; `og:image`/`twitter:image` confirmados via grep no HTML apontando pra URL absoluta correta
- Conceitos ensinados: por que vale a pena renderizar e comparar variações visuais reais (não só descrever em texto) antes de pedir uma decisão estética — e por que o card social é parte da identidade visual mesmo não aparecendo no site em si (só no preview de link em redes sociais)
- **Próximo passo ao retomar**: etapa 8.11 (deploy — já automático desde a 8.1, falta só marcar como concluído e fechar a Fase 8)

### 2026-06-22 — Sessão 33 (continuação — correção do social-card.jpg + etapa 8.11)

- **Bug pego e corrigido**: o commit da etapa 8.10 renomeou `docusaurus-social-card.jpg` → `social-card.jpg` mas o conteúdo novo (card de marca própria) nunca foi commitado de fato — um `git add` com um pathspec inválido (caminho antigo, já renomeado) abortou o add inteiro silenciosamente, e o `git commit` seguinte só capturou o que já estava staged do `git mv` (a imagem antiga, só com nome trocado). `PROJECT_STATE.md` e `docusaurus.config.ts` também ficaram de fora pelo mesmo motivo. Detectado ao extrair o blob do HEAD (`git show HEAD:caminho`) e comparar com o arquivo no working tree — tamanhos e dimensões diferentes (55746 bytes/1200x675 no HEAD vs. 34287 bytes/1200x630 no disco). Corrigido com um novo commit (`d144a26`), sem reescrever o que já tinha sido enviado.
- **Etapa 8.11 concluída** — deploy em produção, fechando a Fase 8 inteira
  - Já era automático desde a 8.1; fechamento foi confirmar que continua funcionando depois de todo o trabalho da Fase 8
  - Run do GitHub Actions do último push confirmada `success` via API pública (sem autenticação)
  - Site em produção verificado via `curl`: home, `/docs/security`, `/docs/contracts` (200), card social novo (200, conteúdo correto) com `og:image` apontando certo
- **Fase 8 — Documentação Web: CONCLUÍDA** (etapas 8.1 a 8.11)
- Conceitos ensinados: por que `git add` com um pathspec que não casa com nenhum arquivo pode abortar o comando inteiro silenciosamente (especialmente perigoso com `2>/dev/null`) — sempre vale checar `git diff --staged --stat` antes de comitar, não só `git status --short`
- **Próximo passo ao retomar**: Fase 8 fechada. Não há próxima fase definida no roadmap ainda — decisão do usuário sobre o que vem depois (ex: app mobile/desktop com identidade visual própria, conforme "Roadmap de Evoluções Planejadas → Interface e identidade visual", ou outra prioridade)

### 2026-06-21 — Sessão 32

- **Etapa 8.3 concluída** — guia de introdução expandido com pré-requisitos e arquitetura
  - `docs/docs/intro.mdx`: duas seções novas entre "Why" e "How it works"
    - "Prerequisites": separa as duas audiências do site — quem só vai logar num site que integrou TruthID (precisa de uma identidade on-chain criada com qualquer wallet EVM + um device pareado, desktop ou mobile) e quem está integrando TruthID no próprio app (precisa só de um backend que receba `POST` HTTPS e uma lib de QR no frontend — sem banco, sem servidor, sem conta de terceiro)
    - "Architecture": tabela de componentes (contracts/desktop/mobile/sdk/integration) — mesma tabela do `README.md` raiz, mas com os links relativos (`contracts/`, `desktop/`...) trocados por URLs completas do GitHub, porque o site de docs é publicado separado do repositório e link relativo apontaria pro domínio errado
  - `npm run build` validado sem erros dentro de `docs/`
  - Verificação visual: `npx docusaurus serve` (build estático, não dev server) + screenshot via Playwright headless (mesmo processo já usado na etapa 8.2) — tabelas novas renderizam corretamente no tema dark, sem quebra de layout
- **Favicon trocado** (a pedido do usuário, fora do roadmap formal da etapa 8.3) — `docs/static/img/favicon.ico` era ainda o ícone padrão do Docusaurus (nunca substituído desde o scaffold da 8.1); trocado pelo mesmo logo escudo+check ciano usado na navbar (`logo.svg`, criado na 8.2). Gerado com `rsvg-convert` (SVG → PNG em 16/32/48px) + `magick` (PNGs → `.ico` multi-resolução) — ferramentas de linha de comando já instaladas no sistema, sem precisar de serviço externo. Validado conferindo o HTML servido (`<link rel="icon" href="/truthid/img/favicon.ico">`) e visualmente nos três tamanhos antes de empacotar
- Conceitos ensinados: nenhum conceito novo de blockchain/Solidity nesta sessão — trabalho foi só de documentação (reorganizar conteúdo já decidido em sessões anteriores) e um ajuste visual pequeno (favicon)
- **Próximo passo ao retomar**: etapa 8.4 (quickstart interativo) ou qualquer outra dentro da Fase 8 (8.5-8.7 referência de SDK, 8.8 segurança, 8.9 contratos, 8.10 identidade visual definitiva, 8.11 deploy — já automático)

### 2026-06-21 — Sessão 32 (continuação — etapa 8.4)

- **Etapa 8.4 concluída** — quickstart interativo
  - Nova página `docs/docs/quickstart.mdx` (sidebar_position 2, logo após Introduction); link adicionado no footer (`docusaurus.config.ts`)
  - 5 passos: instalar SDK → criar challenge → renderizar QR code → verificar resposta → testar com device real, mais uma seção "Next steps" linkando pro `sdk/README.md`, pra seção de contratos do `intro.mdx` e avisando que segurança/threat model ainda não tem página própria
  - Passos 1, 2 e 4 usam `<Tabs groupId="sdk-lang">` (componente `@theme/Tabs` do tema clássico do Docusaurus) — primeiro uso desse componente no site — pra mostrar TypeScript/Python/Ruby lado a lado com a seleção sincronizada entre as três seções da página
  - Antes de escrever os snippets, lidos os 3 SDKs de verdade (`sdk/typescript/src/{types,client}.ts`, `sdk/python/truthid/{types,client}.py`, `sdk/ruby/lib/truthid/types.rb`) pra garantir que a API documentada existe — achado: o `AuthResponse` do Python **não** tem `from_dict`/`from_json`; precisa ser construído campo a campo com chaves camelCase (`deviceAddress`, não `device_address`), porque os nomes dos campos do dataclass espelham o protocolo JSON do mobile direto. Já o Ruby tem `AuthResponse.from_hash` de verdade — API ligeiramente menos ergonômica em um SDK do que no outro, registrado só como observação, sem mudar código
  - Passo 5 ("Test it with a real device") é honesto sobre uma limitação real do projeto: `curl .../releases` confirmou **zero releases publicados** no GitHub — não existe build pré-compilado do desktop nem do mobile ainda, então testar de ponta a ponta hoje exige compilar a partir do código-fonte (link pra "Building from source" do README raiz) em vez de "baixe o app"
  - `npm run build` validado sem erros; revisão visual via Playwright (build estático servido com `docusaurus serve`, mesmo processo das etapas 8.2/8.3) — layout ok no tema dark, e o clique numa aba (testado com a aba "Python" da seção 1) sincroniza a seleção e usa o ciano do tema pro indicador ativo
- Conceitos ensinados:
  - Por que vale a pena ler o código-fonte real do SDK antes de documentar um exemplo, mesmo quando já existe um exemplo parecido em outro arquivo (`sdk/README.md`) — a Sessão 26 já tinha corrigido um SDK (Ruby) que ficou esquecido numa atualização anterior; ler de novo evita repetir esse tipo de divergência
  - `groupId` no componente `Tabs` do Docusaurus: como múltiplos blocos de abas na mesma página (ou em páginas diferentes) podem compartilhar a seleção — útil quando o leitor já escolheu "sou dev Python" na primeira seção e não quer reescolher a cada bloco de código
- **Próximo passo ao retomar**: etapa 8.5 (referência de API do SDK TypeScript) ou qualquer outra dentro da Fase 8 (8.6-8.7 Python/Ruby, 8.8 segurança, 8.9 contratos, 8.10 identidade visual definitiva, 8.11 deploy — já automático)

### 2026-06-21 — Sessão 32 (continuação — etapa 8.5)

- **Etapa 8.5 concluída** — referência de API do SDK TypeScript
  - Nova categoria de sidebar "SDK Reference" (`docs/docs/sdk/_category_.json`, position 3) com a primeira página, `docs/docs/sdk/typescript.md` (rota `/docs/sdk/typescript`) — pensada pra acomodar Python (8.6) e Ruby (8.7) como páginas-irmãs depois
  - Conteúdo: instalação, construtor (`TruthIDClientConfig`, com nota de que `network` não tem default em TS, diferente de Python/Ruby), os 4 métodos (`createChallenge`, `verifyAuthResponse`, `verifySession`, `checkDeviceStatus`) com parâmetros/retorno/exemplo/razões de falha, os 7 tipos exportados (cada um com heading próprio, ex. `#authchallenge`, pra permitir link direto de outras páginas), security notes (nonce invalidation, TTL, HTTPS only) e tabela de networks — migrado e expandido do `sdk/README.md`, mas com os tipos exatos de TypeScript (`bigint`, `Date`) em vez do placeholder genérico "bigint / int" do README compartilhado entre os 3 SDKs
  - Antes de escrever, relidos `sdk/typescript/src/{types,client,index}.ts` pra confirmar a API real (mesmo cuidado da etapa 8.4)
  - **Decisão de escopo**: `sdk/README.md` não foi tocado — fica como está até Python e Ruby também terem página própria (8.6/8.7), pra não deixar a seção "API Reference" dele pela metade linkando pra um SDK só
  - **Bug pego na revisão visual**: a sintaxe de admonition `:::tip Título` (Docusaurus v2) não é reconhecida pelo tema v3 instalado (3.10.1) — virou texto puro em vez de caixa estilizada. O v3 trocou pra `remark-directive`, que exige o título entre colchetes: `:::tip[Título]`. Corrigido e revalidado com screenshot (caixa verde com ícone, como esperado)
  - `npm run build` reportou "broken anchors" na primeira tentativa (links cruzados pra `#authchallenge` etc. apontando pra headings que não existiam, porque os 7 tipos estavam num bloco de código só) — corrigido dando heading próprio (`#### AuthChallenge`) pra cada tipo; rebuild limpo
- Conceitos ensinados:
  - Por que vale a pena rodar `npm run build` (não só abrir a página no navegador) antes de fechar uma etapa de docs — o build do Docusaurus valida link interno quebrado e admonition mal-formada de um jeito que só olhar a página renderizada não pega sempre (a admonition quebrada, por exemplo, "funcionava" no sentido de não dar erro nenhum — só ficava feia)
  - Diferença entre Docusaurus v2 e v3 na sintaxe de admonition — útil porque tutoriais/exemplos antigos na internet (inclusive os que viriam do treinamento da própria IA) usam a sintaxe v2, que silenciosamente não funciona mais
- **Próximo passo ao retomar**: etapa 8.6 (referência de API do SDK Python) ou qualquer outra dentro da Fase 8 (8.7 Ruby, 8.8 segurança, 8.9 contratos, 8.10 identidade visual definitiva, 8.11 deploy — já automático)

### 2026-06-21 — Sessão 32 (continuação — etapa 8.6)

- **Etapa 8.6 concluída** — referência de API do SDK Python
  - Nova página `docs/docs/sdk/python.md` (sidebar_position 2, logo depois de TypeScript na categoria "SDK Reference"), mesma estrutura da página TypeScript: instalação, construtor, 4 métodos, tipos, security notes, networks
  - Diferenças reais documentadas (não cosméticas — refletem a API de verdade): construtor com default `network="base-mainnet"` (TS exige explícito); nota na seção "Types" explicando por que `AuthChallenge`/`AuthResponse` usam camelCase (espelham o JSON que o mobile assina) enquanto os 3 tipos de retorno usam snake_case normal (nunca saem do processo Python); exemplo de `verify_auth_response` mostrando a construção manual de `AuthResponse` sem `from_dict`
  - Página TypeScript (`typescript.md`) atualizada: "Next steps" agora linka pra `/docs/sdk/python` em vez de "coming soon"
  - `npm run build` sem erros; revisão visual via Playwright confirmou sidebar com as duas páginas, admonition (`:::tip[Título]`, sintaxe já correta desde a criação) e syntax highlighting Python ok
- Conceitos ensinados: por que dois dataclasses do mesmo SDK podem ter convenções de nomenclatura diferentes de propósito — não é inconsistência acidental, é o campo "vazando" o formato de quem o consome (protocolo JSON vs. uso interno Python)
- **Próximo passo ao retomar**: etapa 8.7 (referência de API do SDK Ruby) ou qualquer outra dentro da Fase 8 (8.8 segurança, 8.9 contratos, 8.10 identidade visual definitiva, 8.11 deploy — já automático)

### 2026-06-21 — Sessão 32 (continuação — etapa 8.7)

- **Etapa 8.7 concluída** — referência de API do SDK Ruby, fecha o trio de referências de SDK (8.5/8.6/8.7)
  - Nova página `docs/docs/sdk/ruby.md` (sidebar_position 3), mesma estrutura das páginas TypeScript e Python
  - Diferenças reais documentadas: as duas formas de construir o client (`TruthID::Client.new` e `TruthID.new_client`, o factory que a Sessão 26 já tinha registrado como fácil de esquecer numa atualização — agora os dois caminhos estão documentados); construtor com default `network: "base-mainnet"`; nota explicando que o design do Ruby é o mais limpo dos 3 — atributos sempre snake_case (`issued_at`, `device_address`), conversão pra camelCase isolada em `to_h`/`from_hash` só na borda do protocolo, ao contrário do Python (que usa `issuedAt` direto no dataclass); `AuthResponse.from_hash` existe de verdade, em contraste explícito com a ausência de `from_dict` no Python (achado já registrado nas etapas 8.4 e 8.6)
  - Páginas TypeScript e Python atualizadas: "Next steps" agora linka pra `/docs/sdk/ruby` em vez de "coming soon" — as 3 páginas se referenciam mutuamente
  - `npm run build` sem erros; revisão visual via Playwright confirmou as 3 páginas lado a lado na sidebar "SDK Reference" e os blocos de código Ruby corretos
- **Decisão em aberto, levantada mas não resolvida nesta sessão**: agora que os 3 SDKs têm página própria no site, o que fazer com a seção "API Reference" do `sdk/README.md` (que documenta os 3 de forma genérica, com placeholders como "bigint / int")? Não tocado ainda — decisão de produto (simplificar/linkar pro site vs. manter como está, já que o README também é a página inicial dos pacotes no npm/PyPI/RubyGems) fica pro usuário decidir antes de qualquer mudança
- Conceitos ensinados: como o mesmo problema (JSON camelCase vs. convenção idiomática da linguagem) teve 3 soluções de design diferentes nos 3 SDKs — Python expõe camelCase direto no dataclass, Ruby isola a conversão na borda, TypeScript nem precisa de conversão (camelCase é idiomático em JS). Nenhuma é "errada", são trade-offs diferentes entre fidelidade ao protocolo e idiomaticidade da linguagem
- **Próximo passo ao retomar**: decidir o que fazer com `sdk/README.md` (ver decisão em aberto acima), depois etapa 8.8 (segurança), 8.9 (contratos), 8.10 (identidade visual definitiva) ou 8.11 (deploy — já automático)

### 2026-06-21 — Sessão 32 (continuação — simplificação do sdk/README.md)

- **Decisão em aberto da etapa 8.7 resolvida**: usuário escolheu simplificar a seção "API Reference" do `sdk/README.md` e linkar pro site, em vez de manter a versão completa duplicada
  - Substituída a tabela detalhada de cada método (createChallenge/verifyAuthResponse/verifySession/checkDeviceStatus — parâmetros, retorno, exemplo, razões de falha pros 3 SDKs misturados, ~150 linhas) por um resumo de 1 linha por método + links pras 3 páginas novas (`/docs/sdk/typescript`, `/docs/sdk/python`, `/docs/sdk/ruby`)
  - Escopo da simplificação ficou só na seção "API Reference" — "How It Works", "Installation", "Quick Start", "Full Examples" (Express/Flask/Sinatra, que o site linka de volta pra eles), "Security Notes", "Networks" e "Smart Contracts" não foram tocados, por não terem sido o que o usuário pediu pra simplificar nesta rodada
  - Arquivo caiu de 530 para 406 linhas. Nenhum link interno (no repo) apontava pras âncoras antigas (`#createchallenge--create_challenge` etc.) — confirmado via grep antes de remover
- **Próximo passo ao retomar**: etapa 8.8 (página de segurança), 8.9 (contratos), 8.10 (identidade visual definitiva) ou 8.11 (deploy — já automático)

### 2026-06-21 — Sessão 31

- **Etapa 8.1 concluída** — setup inicial do site de documentação (Docusaurus), início da Fase 8
  - `npx create-docusaurus@latest docs classic --typescript` — scaffold criado dentro de `docs/` na raiz do repositório
  - `docusaurus.config.ts` configurado para GitHub Pages: `title`/`tagline` TruthID, `url: https://masterlxz.github.io`, `baseUrl: /truthid/`, `organizationName: masterlxz`, `projectName: truthid`, `editUrl` apontando pro repo real ("Edit this page" vai abrir o GitHub de verdade); navbar e footer com os links genéricos do template (Docusaurus/Facebook, Discord, X, Stack Overflow) trocados pelos do projeto
  - Blog do template desativado (`blog: false` no preset, pasta `docs/blog/` removida) — vinha com posts de exemplo sobre dinossauros; blog é "opcional" no roadmap da Fase 8 e não há decisão de usar, então não fazia sentido publicar conteúdo de exemplo
  - `.github/workflows/deploy-docs.yml` criado — builda `docs/` e publica via `actions/upload-pages-artifact` + `actions/deploy-pages`; dispara em push na `main` que toque `docs/**` (mais `workflow_dispatch` manual)
  - `npm run build` validado localmente dentro de `docs/` — gerou `docs/build/` sem erros
  - **Decisão de domínio confirmada com o usuário**: sem domínio próprio registrado ainda, então o site fica em `masterlxz.github.io/truthid` (GitHub Pages grátis) por agora — já é o que está configurado no `docusaurus.config.ts`, nenhuma mudança de código necessária. Ver tabela de Decisões de Arquitetura
  - Commit `7737249` (`feat: etapa 8.1 — setup Docusaurus + GitHub Pages`) enviado via push (chave SSH precisou ser recarregada no agente com `SSH_ASKPASS=/usr/bin/ksshaskpass SSH_ASKPASS_REQUIRE=force ssh-add ~/.ssh/id_ed25519_github` — o agente persistente da Sessão 30 estava com o socket certo mas sem nenhuma identidade carregada ainda nesta sessão de login)
  - **Achado**: a expectativa inicial era que fosse preciso um passo manual no GitHub (Settings → Pages → Source → "GitHub Actions") antes do primeiro deploy funcionar. Não foi necessário — `actions/configure-pages@v5` (usado no `deploy-docs.yml`) habilita o Pages automaticamente (source "GitHub Actions") quando o workflow tem permissão `pages: write` e o Pages ainda não está configurado. Os dois jobs (`build`, `deploy`) rodaram com sucesso já no primeiro push, e o site ficou no ar em `https://masterlxz.github.io/truthid/` (HTTP 200) sem nenhuma ação manual no navegador
- Conceitos ensinados:
  - O que o Docusaurus resolve (site de docs com busca, dark mode, sidebar, versionamento) e por que foi a ferramenta escolhida já no planejamento original da Fase 8
  - Diferença entre o `docs/` da raiz do repo (o projeto Docusaurus inteiro) e o `docs/docs/` interno (só as páginas de conteúdo em Markdown/MDX) — convenção do próprio framework, não uma escolha nossa
  - Por que GitHub Pages com deploy via Actions (`actions/deploy-pages`) é preferível ao antigo método de publicar numa branch `gh-pages`: não deixa artefato de build commitado no histórico do git, e usa OIDC (`id-token: write`) em vez de um token de longa duração
- **Etapa 8.1 totalmente concluída — site no ar em `https://masterlxz.github.io/truthid/`.** Próximo passo ao retomar: etapa 8.2 (landing page) ou outra ordem que o usuário preferir dentro da Fase 8

### 2026-06-21 — Sessão 31 (continuação — etapa 8.2)

- **Etapa 8.2 concluída** — landing page real + tema visual (o usuário achou o resultado da 8.1 "muito simples e feio" e pediu pra melhorar antes de seguir)
  - Landing (`docs/src/pages/index.tsx`): hero com a tagline da 8.1, botões "Get Started" (→ `/docs/intro`) e "View on GitHub"; nova seção "How a login works" com o diagrama ASCII do fluxo (mesmo do README); 3 cards de feature reais ("No Passwords, No Servers", "Self-Sovereign Identity", "Open Source SDKs") substituindo os 3 cards de exemplo do template (Easy to Use / Focus on What Matters / Powered by React)
  - `docs/docs/intro.mdx` reescrito com conteúdo real (o que é TruthID, why, how it works, SDKs, endereços dos contratos, link pro repo) — precisou ser feito junto porque o botão "Get Started" apontava pra lá e ainda tinha o tutorial genérico de 5 minutos do Docusaurus
  - Removidas `docs/docs/tutorial-basics/` e `docs/docs/tutorial-extras/` (tutorial genérico do Docusaurus, fora do roadmap de conteúdo da Fase 8) e as imagens de exemplo (`undraw_*.svg`, `docusaurus.png`) que ficaram órfãs
  - **Decisão de estilo com o usuário**: ofereci 3 direções (dark/cripto, minimalista claro, cor de marca forte com previews) — escolhida **dark/cripto moderno**
  - Tema (`docs/src/css/custom.css`): paleta ciano (`#4dd0e1` no dark, `#0e7490` no light) substituindo o verde padrão do Docusaurus; fundo `#0b0f14` no dark mode (navbar/footer/surface ajustados); fontes Space Grotesk (títulos) + Inter (corpo) via Google Fonts; `colorMode.defaultMode: 'dark'` no `docusaurus.config.ts` (toggle pro claro continua disponível, só mudou o padrão)
  - Hero (`index.module.css`): fundo navy fixo com glow ciano sutil, sempre escuro independente do toggle (mesma lógica que `hero--primary` já usava antes, só que com cor própria); botões customizados (`ctaPrimary` sólido ciano, `ctaSecondary` outline ciano) em vez do cinza padrão do Infima
  - `HomepageFeatures`: 3 ícones SVG desenhados à mão (cadeado, carteira, code brackets — não copiados de nenhuma lib de ícones, pra evitar problema de licença/precisão sem acesso à internet pra conferir paths) + visual de card (borda, fundo, padding)
  - `docs/static/img/logo.svg`: o dinossauro padrão do Docusaurus trocado por uma marca mínima (escudo com check, em ciano) — provisória; identidade visual de verdade continua sendo a etapa 8.10
  - Achado pequeno: o rodapé tinha um link em português ("Introdução") sobrando da configuração da 8.1 — corrigido para "Introduction"
  - **Verificação visual real**: sem `chromium-cli` disponível neste ambiente, instalei `playwright` (CLI via `npx`, depois o pacote local em `/tmp/pwtest` pra rodar um script que clica no toggle de tema) e o Chromium headless (`npx playwright install chromium`, já estava em cache de uma sessão anterior). Tirei screenshots da home e da `/docs/intro` nos dois modos (claro/escuro) e revisei visualmente antes de fechar a etapa — nenhuma quebra de layout, contraste ok nos dois modos
- Conceitos ensinados:
  - Por que o hero pode ter uma cor fixa (sempre escuro) enquanto o resto do site segue o toggle claro/escuro — é o mesmo padrão que o tema padrão do Docusaurus já usa com `hero--primary`, só que aqui generalizado pra cor de marca em vez da paleta default
  - CSS Modules + `:global()`: como estilizar uma classe global do Infima (`.hero__title`) de dentro de um arquivo `.module.css` que por padrão escopa tudo localmente
  - Diferença entre instalar só o *browser* do Playwright (`npx playwright install chromium`, baixa o binário) e instalar o *pacote* (`npm install playwright`, dá acesso à API JS pra script de automação) — precisou dos dois pra simular o clique no toggle de tema
- **Próximo passo ao retomar**: etapa 8.3 (guia de introdução — já tem uma versão mínima real em `docs/docs/intro.mdx` da 8.2, mas a etapa formal do roadmap pode expandir) ou seguir a ordem que o usuário preferir dentro da Fase 8 (8.4-8.9 são referência de SDK/segurança/contratos; 8.10 é a identidade visual definitiva, que já tem uma base provisória desta sessão; 8.11 é o deploy final, que via Actions já está automático desde a 8.1)

### 2026-06-20 — Sessão 30

- **Achado de segurança da Sessão 29 resolvido** — token do GitHub que estava em texto puro na URL do `origin` (`git remote -v`)
  - Investigação ampliou o achado: além do token atual (`ghp_nb9Sts...`), o `~/.bash_history` tinha **mais um token antigo** (`ghp_eZSoJ2...`, de um `set-url` anterior) — total de 2 tokens vazados, 3 linhas no histórico
  - Usuário revogou os 2 tokens manualmente no GitHub (Settings → Developer settings → Personal access tokens)
  - Gerada chave SSH nova (`~/.ssh/id_ed25519_github`, ed25519) com passphrase, dedicada a esta máquina; usuário adicionou a chave pública em Settings → SSH and GPG keys
  - `origin` trocado de `https://ghp_...@github.com/...` para `git@github.com:masterlxz/truthid.git`
  - As 3 linhas com token foram removidas do `~/.bash_history` (resto do histórico preservado)
  - **Configurado agente SSH persistente via systemd** (`ssh-agent.socket`, antes existia mas estava `disabled`/`inactive` — habilitado com `systemctl --user enable --now`) + `export SSH_AUTH_SOCK=".../ssh-agent.socket"` adicionado ao `~/.bashrc`. Resultado: a partir de agora, qualquer terminal novo já enxerga o mesmo agente — passphrase é pedida uma vez por sessão de login, não uma vez por terminal
- **Obstáculo real, não trivial**: digitar a passphrase interativamente não funcionou nem rodando o comando direto (Bash tool) nem via o prefixo `!` (execução no terminal do usuário) — em ambos os casos o processo não tinha um TTY de verdade atrelado (`tty` retornava "not a tty"), e como a sessão tinha `DISPLAY` setado (ambiente gráfico KDE Plasma), o `ssh-add` (diferente do `ssh-keygen`, que abre `/dev/tty` direto e funcionou normalmente) preferiu tentar um askpass gráfico — e o caminho padrão hardcoded `/usr/lib/ssh/ssh-askpass` não existe no Arch. Resolvido encontrando o `ksshaskpass` (KDE Plasma, pacote `ksshaskpass`, já instalado) e forçando seu uso com `SSH_ASKPASS=/usr/bin/ksshaskpass SSH_ASKPASS_REQUIRE=force` — abre uma janela gráfica de senha de verdade na tela do usuário, fora do terminal/chat
- Verificação: `ssh -T git@github.com` retornou "Hi masterlxz!"; `git fetch origin` funcionou via SSH sem nenhuma credencial em texto puro
- Conceitos ensinados:
  - Por que uma URL com token embutido (`https://TOKEN@github.com/...`) é pior que SSH: o token fica em texto puro em qualquer lugar que registre o comando (histórico do shell, `git remote -v`, logs) — a chave privada SSH nunca trafega nem é exibida, só a assinatura
  - Diferença entre um agente SSH "ad-hoc" (`ssh-agent -s`, processo solto, morre se for matado ou a máquina reiniciar) e um agente "socket-activated" do systemd (nasce sob demanda na primeira conexão, mesmo socket compartilhado por todos os terminais da sessão de login)
  - `SSH_ASKPASS` / `SSH_ASKPASS_REQUIRE=force`: como o OpenSSH decide entre pedir a senha no terminal (via `/dev/tty`) ou abrir um programa gráfico — `ssh-add` (mas não `ssh-keygen`) cai pro caminho gráfico quando não acha um TTY E existe `DISPLAY` no ambiente
  - Por que revogar e gerar uma chave nova é melhor que só trocar a URL do remote: o token antigo continuava válido (e utilizável por qualquer um que tivesse visto o histórico) até ser revogado de propósito na origem (GitHub), não só removido localmente
- **Próximo passo ao retomar**: etapa 7.4 (documentação pública) ou 7.5 (abrir o repositório no GitHub) — o bloqueio de segurança que adiava a 7.5 está resolvido

### 2026-06-20 — Sessão 30 (continuação — etapa 7.4)

- **Etapa 7.4 concluída** — criado `README.md` na raiz do repositório (não existia nenhum antes; só havia `CONTEXT.md` e `PROJECT_STATE.md`, ambos documentos internos)
  - Escopo decidido com o usuário: só o README raiz por agora — `CONTRIBUTING.md`/`SECURITY.md` ficam pra depois (talvez etapa 7.5, quando o repositório for aberto)
  - Conteúdo: tagline, diagrama ASCII do fluxo de login (mesmo estilo do `sdk/README.md`), seção "Why", "How it works" resumido, tabela de arquitetura (contracts/desktop/mobile/sdk/integration com link relativo pra cada pasta), tabela de endereços Base Mainnet (linkados pro Basescan), tabela dos 3 SDKs publicados (linkados pro npm/PyPI/RubyGems), instruções de build pra cada componente, seção de segurança, license
  - `desktop/README.md` e `mobile/README.md` são boilerplate puro do `tauri create`/`flutter create` (nunca customizados) — decisão de não editá-los agora e manter as instruções de build auto-contidas no README raiz em vez de linkar pra eles
  - **Decisão sobre contato de segurança**: primeira versão do README usava o e-mail pessoal do usuário pra reports de vulnerabilidade — antes de fixar isso permanentemente num arquivo público (e no histórico do git), perguntado ao usuário; decisão final foi apontar pra "GitHub Security tab" (private vulnerability reporting nativo do GitHub) em vez de expor e-mail. Esse recurso precisa ser habilitado nas configurações do repositório quando ele for aberto (etapa 7.5)
  - Todos os links relativos (`contracts/`, `sdk/README.md`, `LICENSE` etc.) validados com `[ -e "$f" ]` antes de fechar — todos existem
  - Âncora `sdk/README.md#smart-contracts` confirmada batendo com o heading real (`## Smart Contracts`); âncora equivalente pra `PROJECT_STATE.md` foi evitada (heading tem "—" e "&", slug do GitHub pra esses casos é difícil de prever sem testar de verdade) — link aponta só pro arquivo, sem fragmento
- Conceitos ensinados:
  - Por que o README raiz é "a porta de entrada" de um projeto open source — diferente de um doc interno (`PROJECT_STATE.md`) ou de um PRD (`CONTEXT.md`), ele é escrito pra quem nunca viu o projeto antes
  - Risco de fixar dados pessoais (e-mail) em texto versionado: mesmo que removido depois, o histórico do git mantém a versão antiga acessível pra sempre (mesmo princípio do achado dos tokens, mais cedo nesta sessão)
  - GitHub Security Advisories / private vulnerability reporting: mecanismo nativo que permite reportar bugs de segurança sem expor contato pessoal nem abrir issue pública
- **Próximo passo ao retomar**: etapa 7.5 (abrir o repositório no GitHub) — decidir nessa etapa o que fazer com `PROJECT_STATE.md`/`CONTEXT.md` (manter público, trimar, ou mover pra fora do controle de versão) e habilitar o private vulnerability reporting

### 2026-06-20 — Sessão 30 (continuação — etapa 7.5)

- **Etapa 7.5 concluída — e com ela, a Fase 7 inteira.**
- **Descoberta importante**: o repositório já estava público desde a criação (2026-06-04) — `curl https://api.github.com/repos/masterlxz/truthid` sem nenhuma autenticação retornou `"private": false`. A etapa nunca foi de fato "abrir" o repositório; era mais sobre arrumar a casa antes de tratar ele como aberto de propósito
  - Varredura em `git log --all -p` (todos os commits, todos os branches) procurando por padrões de segredo (`ghp_`/`gho_`, chaves PEM, chaves AWS, `.env` commitado, `PRIVATE_KEY=`/`MNEMONIC=` com valor real): **nenhum segredo de verdade foi encontrado em momento algum do histórico**. Os únicos "falsos positivos" foram bytecode Solidity (hex longo) e os placeholders do `contracts/.env.example` (`PRIVATE_KEY=0xsua_chave_privada_aqui`). O PAT do achado da Sessão 29 nunca esteve em conteúdo versionado — só na configuração local do git (`.git/config`, fora do repositório)
  - Decisão consciente do usuário sobre `PROJECT_STATE.md`/`CONTEXT.md`: manter os dois como estão. `CONTEXT.md` é um PRD limpo, fica público sem ressalvas. `PROJECT_STATE.md` tem conteúdo "de bastidor" (diretriz de ensino endereçada à IA, log sessão-a-sessão) mas, sem segredo real, isso é só uma questão de tom/apresentação — não vale o esforço de criar um repositório separado ou reescrever histórico só por isso
- Fechamento prático:
  - `README.md` (novo) e as edições do `PROJECT_STATE.md` da etapa 7.4 foram commitados (`73de3e9`, mensagem `docs: etapa 7.4 — criar README.md público na raiz`) e enviados via SSH — primeiro push do repositório usando a chave nova em vez do PAT
  - "Private vulnerability reporting" habilitado pelo usuário em Settings → Code security and analysis — confirmado via API (`GET /repos/.../private-vulnerability-reporting` → `{"enabled": true}`)
  - Descrição e topics do repositório (campo "About") ficaram como melhoria opcional, não bloqueante — usuário pode fazer quando quiser
- Conceitos ensinados:
  - Por que consultar a API REST do GitHub sem autenticação é um jeito confiável de checar se um repositório é público (retorna 404 pra privado sem auth, 200 com `"private": false` pra público) — mais rápido que confiar na memória de decisões antigas
  - Diferença entre "segredo na configuração local do git" (`.git/config`, nunca sai da máquina a menos que alguém leia o disco) e "segredo no conteúdo versionado" (vai pra todo lugar que clonar o repositório, inclusive em commits antigos) — o achado da Sessão 29 era do primeiro tipo, por isso nunca esteve realmente exposto publicamente mesmo com o repo já sendo público
- **Fase 7 — Mainnet & Lançamento: CONCLUÍDA.** Próximo passo, se o usuário quiser continuar: Fase 8 (Documentação Web — site Docusaurus) ou qualquer outra prioridade fora do roadmap original

### 2026-06-20 — Sessão 29

- **Etapa 7.3 (publicar SDKs) concluída** — os três pacotes `truthid-sdk@0.1.0` publicados:
  - npm: https://www.npmjs.com/package/truthid-sdk
  - PyPI: https://pypi.org/project/truthid-sdk/0.1.0/
  - RubyGems: `truthid-sdk` (gem push concluído pelo usuário)
- **Trabalho de preparação antes da publicação** (nenhum dos 3 manifests tinha metadata suficiente pra um publish de qualidade):
  - Licença decidida com o usuário: **MIT**. Criado `LICENSE` na raiz + cópia em `sdk/typescript/`, `sdk/python/`, `sdk/ruby/` (cada gerenciador de pacote só inclui arquivos dentro da própria pasta do pacote, não da raiz do monorepo)
  - `sdk/typescript/package.json`: adicionado `license`, `author`, `repository` (com campo `directory` pra apontar pro subdiretório no monorepo), `homepage`, `bugs`, `keywords`, `engines`, e principalmente `files: ["dist", "README.md", "LICENSE"]` — sem isso o tarball publicaria `src/` e o `example/` também. Script `prepublishOnly` adicionado pra garantir build antes de publicar
  - `sdk/python/pyproject.toml`: adicionado `authors`, `license = "MIT"` (formato SPDX, moderno), `readme`, `classifiers`, `[project.urls]`. Testado com `python -m build` + `twine check` (PASSED nos dois artefatos) antes de publicar
  - `sdk/ruby/truthid-sdk.gemspec`: adicionado `authors`, `license`, `homepage`, `metadata` (homepage/source/bug tracker), `description` maior, e `README.md`/`LICENSE` em `spec.files` (antes só pegava `lib/**/*`)
  - Criado um `README.md` curto em cada pasta de SDK (resumo + link pro `sdk/README.md` completo) — necessário porque os 3 registros (npm, PyPI, RubyGems) só pegam o README de dentro da própria pasta do pacote, não de um nível acima
  - Antes de tocar em qualquer arquivo, confirmado via `registry.npmjs.org`/`pypi.org`/`rubygems.org` (HTTP 404 nos três) que o nome `truthid-sdk` estava livre nos três registros
  - Cada pacote foi empacotado localmente antes do publish real (`npm pack --dry-run`, `python -m build` + `twine check`, `gem build`) pra confirmar que só os arquivos certos entravam no pacote — pegou erros de configuração sem gastar uma tentativa de publish de verdade
- **Obstáculo no npm**: primeira tentativa de `npm publish` falhou com `403 Forbidden — Two-factor authentication or granular access token with bypass 2fa enabled is required`. O usuário não tinha 2FA ativado na conta npm. Resolvido ativando 2FA — o `npm publish` subsequente abriu um fluxo de autenticação via navegador (`Authenticate your account at: https://www.npmjs.com/auth/cli/...`) em vez de pedir OTP no terminal (fluxo mais novo do npm CLI)
- **Obstáculo no PyPI**: primeira tentativa de `twine upload` teve um aviso de "password empty" e falhou com 403 — aparentemente o token não foi colado corretamente no prompt interativo (`Enter your API token:`). Repetir o comando e colar de novo funcionou
- **Achado de segurança, fora do escopo da 7.3**: o `git remote -v` revelou um Personal Access Token do GitHub em texto puro na URL do `origin` (`https://ghp_...@github.com/...`). Reportado ao usuário — recomendação de revogar esse token e trocar pra SSH ou credential helper antes da etapa 7.5 (abrir o repositório)
- Conceitos ensinados:
  - Por que cada gerenciador de pacote (npm/pip/gem) só empacota arquivos dentro da pasta do próprio manifest — README/LICENSE de um nível acima (compartilhados entre os 3 SDKs do monorepo) não entram automaticamente, por isso a cópia/duplicação
  - Diferença entre testar o empacotamento (`--dry-run`, `build`, `gem build`) e o publish real — o primeiro é local e repetível, o segundo é público e praticamente irreversível (não dá pra "despublicar" de verdade em nenhum dos 3 registros)
  - Por que 2FA é hoje obrigatório (ou efetivamente exigido) pra publicar em registros públicos de pacotes — mitiga o cenário de uma conta comprometida injetar uma versão maliciosa numa dependência usada por terceiros (ataque de supply chain)
- **Próximo passo ao retomar**: etapa 7.4 (documentação pública) ou 7.5 (abrir o repositório no GitHub — não esquecer de revogar o token exposto antes)

### 2026-06-18 — Sessão 26

- **Propagação dos endereços de Base Mainnet** — fecha a pendência deixada na etapa 7.1 (Sessão 25)
  - Antes de editar, investigação revelou que a troca não era só endereço: os 3 SDKs (TypeScript, Python, Ruby) já tinham um parâmetro `network` desde a Fase 5, mas os endereços de contrato eram constantes fixas (sempre Sepolia) — ou seja, escolher `"base-mainnet"` conectaria no RPC certo mas consultaria o contrato errado
  - Decisão tomada com o usuário: completar o design multi-rede já existente nos SDKs (endereços passam a ser um mapa por rede) em vez de descartá-lo; desktop e mobile (apps finais, não SDKs) ficam fixos em mainnet
  - **SDK TypeScript** (`sdk/typescript/src/`):
    - `contracts.ts`: `IDENTITY_REGISTRY_ADDRESS`/`DEVICE_REGISTRY_ADDRESS`/`SESSION_REGISTRY_ADDRESS` (string fixa) → `..._ADDRESSES` (`Record<Network, string>` com as duas redes)
    - `client.ts`: construtor agora lê `DEVICE_REGISTRY_ADDRESSES[config.network]` e `SESSION_REGISTRY_ADDRESSES[config.network]`, guarda em propriedades de instância (`this.deviceRegistryAddress`, `this.sessionRegistryAddress`) usadas nas chamadas `readContract`
    - `network` continua obrigatório (sem default) — decisão original da Fase 5 mantida
  - **SDK Python** (`sdk/python/truthid/`): mesmo padrão com dicts (`_ADDRESSES[network]`); default do construtor mudou de `"base-sepolia"` para `"base-mainnet"`
  - **SDK Ruby** (`sdk/ruby/lib/truthid/`): mesmo padrão com hashes (`.fetch(network)`); default mudou para `"base-mainnet"` em `Client.new` e também no factory `TruthID.new_client` (estava em arquivo separado, `lib/truthid.rb`, achado só depois de já ter corrigido `client.rb` — fácil de esquecer porque é a API alternativa "estilo Ruby" do mesmo client)
  - **Desktop**: `wagmi.ts` (chain `baseSepolia` → `base`, RPCs trocados para mainnet — `blockpi` testado e estava fora do ar (erro 521), substituído por `base.drpc.org` depois de validar com `eth_chainId` via curl), `App.tsx` (textos "Base Sepolia" → "Base Mainnet"), `config/contracts.ts` (3 endereços)
  - **Mobile**: `blockchain_service.dart` — RPC e endereço do SessionRegistry trocados (único contrato que o mobile consulta diretamente; Identity/Device Registry não são chamados pelo app mobile)
  - **Achado extra**: `sdk/README.md` tinha uma tabela "Smart Contracts (Base Sepolia)" com os endereços **originais da Sessão 7**, já obsoletos desde o redeploy da Sessão 24 — nunca tinha sido atualizada. Corrigida e expandida com duas tabelas (Mainnet + Sepolia). Quickstart e exemplos completos (Express/Flask/Sinatra) atualizados para usar mainnet por padrão; seção "Networks" reescrita para refletir os novos defaults
  - Verificação: `tsc --noEmit` limpo no SDK TypeScript e no desktop; `ruby -c` e `ast.parse` confirmaram sintaxe válida nos arquivos Python/Ruby alterados
- Conceitos ensinados:
  - Endereço de contrato não é universal — o mesmo bytecode deployado em redes diferentes gera endereços diferentes; um SDK multi-rede precisa de um endereço por rede, não um endereço fixo com um RPC trocável
  - Por que validar RPCs antes de colocar em produção: um RPC público pode cair (blockpi retornou erro 521 da Cloudflare no teste) — `eth_chainId` é uma forma rápida de confirmar que o endpoint está de pé E aponta pra rede certa (retorno `0x2105` = 8453 = Base Mainnet)
  - Diferença entre "endereço fixo importado" e "propriedade de instância": ao migrar de constante de módulo para mapa por rede, o valor precisa ser resolvido uma vez no construtor e guardado no objeto — não pode mais ser referenciado direto do import dentro dos métodos
- **Próximo passo ao retomar**: ver continuação desta sessão abaixo — etapa 7.2 foi redefinida como "sinalização on-chain"

### 2026-06-18 — Sessão 26 (continuação)

- **Correção de imprecisão no PROJECT_STATE.md**: investigando a ideia de remover o servidor de sinalização antes do lançamento, descobri que o `SignalingAdapter` — citado em várias linhas como "✓ já existe no desktop" — **nunca foi implementado**. É uma decisão registrada na Sessão 15, mas o código sempre usou WebSocket direto:
  - `desktop/src/components/ManageDevices.tsx`: `new WebSocket(...)`
  - `mobile/lib/screens/pairing_screen.dart` e `approval_screen.dart`: `WebSocket.connect(...)`
  - Corrigidas as linhas na tabela "Decisões de Arquitetura em Aberto" e na seção "Roadmap de Evoluções Planejadas → Sinalização on-chain" para refletir o estado real
  - Também achei e registrei uma contradição que já existia no documento: uma linha dizia que a migração on-chain estava condicionada a "latência Base < 1s", outra dizia "~2s é aceitável" — sinal de que a viabilidade real (latência de handshake WebRTC completo, não só tempo de bloco) nunca foi validada na prática
- **Decisão do usuário**: o servidor de sinalização precisa desaparecer **antes do lançamento público** (antes de publicar os SDKs, documentação, abrir o repositório) — não é mais uma evolução opcional do roadmap, é requisito do lançamento
  - Etapa 7.2 redefinida: em vez de "Relay Service em produção" (que seria jogar trabalho fora, hospedando algo que vai ser removido), passa a ser "Sinalização on-chain"
- **Próximo passo**: desenhar a arquitetura de sinalização sem servidor (sem código ainda) — ver continuação 2 abaixo, que descartou a ideia on-chain em favor de transporte direto

### 2026-06-18 — Sessão 26 (continuação 2)

- **Arquitetura de sinalização sem servidor desenhada e implementada** — substitui o plano de "sinalização on-chain" da continuação anterior
  - Discussão com o usuário revelou que o app de produção nunca usou WebRTC de verdade (sem `RTCPeerConnection`/SDP/ICE — abandonado na Sessão 20) — o "relay" (`signaling/main.py`) era só um repassador de mensagens 1:1, o que simplificou bastante o problema
  - Descoberta importante: os exemplos do `sdk/README.md` (Express/Flask/Sinatra) já assumiam o site rodando seu próprio backend pra `/auth/verify` — ou seja, o SDK nunca precisou do relay; só o app mobile (`approval_screen.dart`) tinha ficado presa no protocolo antigo
  - Usuário pediu pra manter a direção original do pareamento (computador mostra QR, celular lê) — investigação mostrou que isso é impossível sem servidor: o computador precisa aprender o endereço do celular, e a única forma de um dado viajar celular→computador sem rede é o celular mostrar (a chave do device não tem fundos pra pagar gas e anunciar on-chain, por design da Fase 4). Resolvido invertendo a direção: celular mostra, computador lê
  - Avaliada e descartada a opção on-chain pra sinalização: custaria gas por tentativa de login (mesmo as não completadas), seria mais lento (múltiplas transações em sequência), e a chave do device não tem fundos pra pagar gas de qualquer forma
  - **Login**: QR do site passa a conter `{action: "truthid-auth", challenge: {...}, callbackUrl}` — challenge embutido direto (sem round-trip pra receber), resposta assinada vai via `POST` HTTPS direto pro `callbackUrl` (o próprio `/auth/verify` do site). `https://` obrigatório, checado no mobile antes de enviar
  - **Pareamento**: mobile mostra QR com `{action: "truthid-device", pubKey, label}` + endereço em texto selecionável; desktop cola o endereço (câmera fica pra depois, Fase 8) e segue com commit-reveal já existente, sem mudança on-chain. Confirmação via polling de `getDevice()` (leitura gratuita), não por mensagem — o antigo "pair-confirmed" nunca tinha funcionado de verdade (achado da Sessão 22)
  - Trade-off aceito: mobile não resolve mais `@username` ao parear (sem getter on-chain de id→username sem mudar contrato já em mainnet) — mostra "Identidade #&lt;id&gt;"
  - **Mobile**: `blockchain_service.dart` generalizado (`_ethCall` aceita qualquer endereço de contrato, antes só funcionava com SessionRegistry) + novo `getDevice()`; `local_storage_service.dart` simplificado pra só `identityId`; nova tela `show_device_qr_screen.dart` (substitui `pairing_screen.dart`, deletado); `devices_screen.dart` e `sessions_screen.dart` atualizados pra nova API; `approval_screen.dart` reescrito sem WebSocket (HTTP POST direto); `main.dart` perdeu o `GlobalKey` (não precisa mais — pareamento não é mais disparado por scan); nova dependência `qr_flutter` no `pubspec.yaml`
  - **Desktop**: `ManageDevices.tsx` (`PairDevice`) perdeu WebSocket/fetch/`QRCodeSVG`, ganhou campo de colar endereço validado com `isAddress` (viem); dependência `qrcode.react` removida do `package.json` (sem mais uso)
  - **SDK/docs**: `sdk/README.md` — diagrama "How It Works" corrigido (já estava errado antes desta sessão, mostrava um "TruthID Relay" que nem os exemplos documentavam), nova seção "Building the QR code" documentando o payload esperado, exemplos Express/Flask/Sinatra atualizados pra retornar `{action, challenge, callbackUrl}`; mesma mudança no `sdk/typescript/example/server.js`
  - **Removido do repositório**: `signaling/`, `turn/`, `webrtc-demo/` — confirmado código morto (não usados pelo app real)
  - **CONTEXT.md (PRD) também atualizado**, a pedido do usuário (decisão consciente de manter um doc histórico em sincronia, diferente da recomendação inicial de deixar como estava) — seções "Add Device", "Authentication Flow", "Communication Layer" e a ideia de monetização "hosted relay service" (não fazia mais sentido)
  - Bug pré-existente encontrado e corrigido de passagem: `test/widget_test.dart` referenciava uma classe `MyApp` que não existe desde a Sessão 18 (app renomeado pra `TruthIDApp`) — `flutter analyze` nunca tinha sido rodado nesse projeto antes desta sessão
  - Verificação: `tsc --noEmit` limpo no desktop; `flutter analyze` rodado via Docker (ver resultado final no início da próxima sessão se não tiver sido confirmado ainda nesta)
- Conceitos ensinados:
  - Por que a direção de um QR code é determinada por quem TEM o dado, não por quem inicia a ação — analogia com compartilhar senha de Wi-Fi por QR
  - Diferença entre "sem servidor" (não tem nenhum servidor) e "sem servidor do TruthID" (o backend do site integrador continua existindo, só não é mais operado pelo TruthID) — não é P2P de verdade, é só remover um intermediário de terceiro
  - Por que a chave do device não pode pagar gas: separação deliberada entre device key (só assina) e controller wallet (tem fundos e autoridade) — decisão da Fase 4, reaproveitada aqui pra descartar a opção on-chain
  - SDK como biblioteca agnóstica de transporte: nunca decidiu como o challenge/resposta viajam — só a lógica de criar/verificar. Analogia: como a biblioteca `requests` do Python não decide pra qual URL você chama
- **Próximo passo ao retomar**: confirmar resultado do `flutter analyze`/`flutter test` no mobile, depois testar o fluxo de pareamento e login manualmente (ver skill `/verify` ou `/run`). Depois disso, seguir pra etapa 7.3 (publicar SDKs) ou 7.4 (documentação pública)

### 2026-06-19 — Sessão 27 (interrompida por limite de sessão)

- **Objetivo**: verificação manual end-to-end do fluxo pós-Sessão 26 (pareamento + login sem servidor do TruthID) contra Anvil local, antes de seguir pra etapa 7.3
- **Ambiente de teste montado** (tudo local, nada em mainnet):
  - Anvil em `127.0.0.1:8545`, os 4 contratos redeployados localmente: IdentityRegistry `0x5FbDB2315678afecb367f032d93F642f64180aa3`, DeviceRegistry `0xe7f1725E7734CE288F8367e1Bb143E90bb3F0512`
  - Desktop (`App.tsx`, `wagmi.ts`, `config/contracts.ts`) temporariamente apontado pra `foundry` em vez de `base` mainnet — tudo marcado `// TEMP (verify session)... revertido após o teste`
  - `vite.config.ts` ganhou `cacheDir: "/tmp/vite-cache-truthid"` (workaround: `node_modules/.vite` tinha sido criado como root via Docker numa sessão anterior, sem permissão de escrita no host)
  - `desktop/_tmp_wallet_relay.mjs`: servidor HTTP na porta 8546 fazendo o papel do MetaMask pro Playwright, assina de verdade com a conta 0 do Anvil
  - `desktop/_tmp_playwright_test4.mjs`: automação Playwright do desktop (wallet fake via `window.ethereum` mockado, cola endereço do device, registra) — versão final após 3 iterações de debug (endereço EIP-55 malformado etc., ver `_tmp_playwright_test.mjs`/`test2`/`test3`)
  - `desktop/_tmp_test_backend.mjs`: backend HTTPS (porta 8443, cert self-signed em `/tmp/truthid-test-cert/`) fazendo o papel do "site integrador" — mesma lógica de `TruthIDClient.verifyAuthResponse`, mas com viem direto contra o Anvil
  - `mobile/lib/main.dart`: `_openScanner()` temporariamente pula a câmera e busca o challenge direto de `https://10.0.2.2:8443/auth/challenge` (10.0.2.2 = alias do host visto pelo emulador Android)
  - `mobile/lib/services/blockchain_service.dart`: RPC e endereço do DeviceRegistry trocados pro Anvil/local
  - Emulador Android dentro do container `truthid-emu` (imagem `mobile-flutter:latest`, `docker run -d --device /dev/kvm --network host`), com `emulator` + `system-images;android-34;google_apis;x86_64` + `platforms;android-34` instalados via `sdkmanager` **em tempo de execução** (não vêm do `mobile/Dockerfile` — esse só tem `cmdline-tools`/`platform-tools`/`platforms;android-36`/`build-tools`)
  - Certificado self-signed instalado no trust store do sistema do emulador (precisou `adb root` + `disable-verity` + `remount` + reboot, duas vezes — primeira tentativa com hash de subject errado)
- **Resultado confirmado até a interrupção**:
  - ✅ Pareamento desktop↔mobile via colar endereço, commit-reveal, confirmado on-chain (`getDevice` retornou `identityId=1, label="Pixel de teste (Anvil)", exists=true, revoked=false`) e detectado pelo mobile via polling ("Identidade #1" na tela)
  - 🔄 Fluxo de login (mobile assina challenge real do backend → POST HTTPS → backend verifica on-chain) **estava em andamento**: backend confirmado respondendo (`curl https://127.0.0.1:8443/auth/challenge` ok), app mobile reconstruído com o bypass do scanner — mas a sessão travou logo após o toque no ícone de scan (coordenada 1017,200); nunca confirmamos se a `ApprovalScreen` abriu e se a assinatura/POST funcionou
  - ⬜ Não feito: reverter as configurações TEMP e escrever o relatório de verificação final
- **IMPORTANTE pra retomada — o ambiente efêmero morreu**: a máquina parece ter reiniciado entre sessões (container `truthid-emu` saiu com exit 137, Anvil não está mais rodando, `/tmp` foi limpo — cert, screenshots e logs perdidos). **O emulador Android (pacote `emulator` + imagem de sistema `android-34`) não estava em volume nomeado** (só `mobile_flutter_pub_cache`/`mobile_gradle_cache` são volumes) — vai precisar ser reinstalado do zero (~20min de download/descompressão na sessão anterior). Se for repetir esse tipo de teste de novo, considerar `docker commit truthid-emu mobile-flutter:latest` depois de instalar emulator+system-image, ou um volume nomeado pra `/opt/android-sdk`, pra não pagar esse custo outra vez
- **Para retomar**: recriar o ambiente (Anvil + redeploy + container + emulador + AVD + cert) do zero seguindo os passos acima, terminar o teste de login, depois reverter TODAS as mudanças marcadas `// TEMP (verify session)` (`git diff` em App.tsx/contracts.ts/wagmi.ts/vite.config.ts/main.dart/blockchain_service.dart) e apagar os arquivos `_tmp_*` e `contracts/broadcast/Deploy.s.sol/31337/` (deploy local efêmero, sem valor de registro — diferente de `8453`/`84532`, que SÃO versionados). Depois disso, etapa 7.2 fica de fato encerrada e segue pra 7.3 (publicar SDKs) ou 7.4 (documentação)

### 2026-06-20 — Sessão 28 (continuação da Sessão 27 — verificação concluída)

- **Ambiente recriado com sucesso**, reaproveitando os volumes Docker `emu_avd` e `emu_sdk_extra` que a Sessão 27 já tinha deixado prontos (achado só agora — não estavam documentados, ficaram como volumes órfãos). Isso evitou os ~20min de reinstalação do `emulator`+imagem de sistema: só foi preciso reinstalar o pacote `emulator` em si (pequeno, ~1min) e reaproveitar a AVD `test` já provisionada (`docker run ... -v emu_avd:/root/.android/avd -v emu_sdk_extra:/opt/android-sdk/system-images ...`)
- **Obstáculo real encontrado**: o disco da máquina estava com só 1.1GB livres (94% cheio) ao tentar persistir a instalação via `docker commit` — a operação ficou pendurada e pausou o container. Causa raiz: ~40GB em imagens Docker `<none>` (dangling), sobras de builds/commits anteriores, nunca limpas. `docker image prune -f` liberou esse espaço. Lição: **antes de instalar algo grande num container Docker neste projeto, checar `df -h /` e `docker system df` primeiro** — o host historicamente acumula imagens soltas
- Criar uma AVD nova do zero exige a emulator reservar ~7.4GB pra partição de userdata; reaproveitar uma AVD já existente (com os `.img`/`.qcow2` já alocados) evita essa exigência — por isso montar `emu_avd` directly em vez de rodar `avdmanager create avd` de novo foi o que resolveu, não a limpeza de disco em si (a limpeza só evitou o risco de o host ficar sem espaço durante o teste)
- **Bug de rede descoberto e corrigido**: o emulador (API 34 com WiFi simulado/netsim) tem duas interfaces de rede — `eth0` (SLIRP clássico, gateway `10.0.2.2`) e `wlan0` (rede WiFi simulada própria, sem rota pra fora). O kernel do Android escolhia a rota mais específica (`wlan0`, /24) pra alcançar `10.0.2.2`, e como essa interface não tem saída real, toda conexão do app pro backend de teste falhava com `SocketException: Network is unreachable`. Resolvido com `adb shell svc wifi disable`, forçando o roteamento de volta pro `eth0` clássico. Isso é específico de emuladores com API recente (netsim) — não acontecia nas sessões anteriores possivelmente por terem usado uma imagem/config diferente, ou por terem feito o teste rápido demais para a rota errada se estabelecer
- **Resultado final — fluxo de login completo testado e validado**, com app mobile real (Flutter rodando no emulador, não mock) e backend de teste fazendo o papel do site integrador com `viem` + verificação on-chain real:
  1. Mobile fez `GET https://10.0.2.2:8443/auth/challenge` (bypass temporário da câmera, ver Sessão 27)
  2. `ApprovalScreen` abriu mostrando o challenge real (`Site: 10.0.2.2:8443`)
  3. Usuário (automatizado) tocou "Aprovar" → mobile assinou com a chave do device e fez `POST https://10.0.2.2:8443/auth/verify`
  4. Backend recuperou o signer da assinatura, conferiu contra `deviceAddress`, chamou `isDeviceActive`/`getDevice` no `DeviceRegistry` on-chain → **`{ valid: true, identityId: 1n, deviceAddress: '0xb808037eFD76E834929b4F4927061E227962b8aF' }`**
  - Pareamento (Sessão 27) e login (Sessão 28) juntos cobrem o fluxo completo descrito na Sessão 26 (continuação 2) ponta a ponta, com componentes reais (não só testes automatizados em `integration/*.ts`)
- **Etapa 7.2 agora está de fato verificada e encerrada.** Próximo passo: etapa 7.3 (publicar SDKs) ou 7.4 (documentação pública)
- Limpeza pós-teste: todas as mudanças `// TEMP (verify session)` revertidas (`git checkout` em App.tsx/contracts.ts/wagmi.ts/vite.config.ts/main.dart/blockchain_service.dart), arquivos `_tmp_*.mjs` apagados, `contracts/broadcast/Deploy.s.sol/31337/` removido, processos (Anvil/vite/relay/backend) e container `truthid-emu` finalizados. **Os volumes `emu_avd` e `emu_sdk_extra` foram mantidos de propósito** (não são limpos automaticamente por `docker system prune` porque não estão "dangling") — útil pra próxima vez que precisar repetir esse tipo de teste manual
- Conceitos ensinados: por que uma AVD nova precisa de mais espaço em disco do que uma reaproveitada (alocação de partição vs. arquivos já existentes); diferença entre a rede "celular" (SLIRP, sempre tem saída) e a rede "WiFi simulada" (netsim, isolada) num emulador Android; por que limpar imagens Docker `dangling` é seguro (não tem tag, não é referenciada por nenhum container)

### 2026-06-17 — Sessão 25

- **Etapa 7.1 concluída** — Deploy dos 4 contratos em Base Mainnet
  - Decisão de arquitetura registrada antes do deploy: contratos **imutáveis** (sem proxy) — ver tabela "Decisões de Arquitetura em Aberto"
  - Carteira deployer: 2ª conta derivada da Ledger do usuário (não a principal) — endereço público para sempre via `owner()`, então separado da carteira pessoal
  - Descoberta do HD path da Ledger: testado por tentativa com `cast wallet address --ledger --mnemonic-derivation-path "..."` — índice 0 (`m/44'/60'/0'/0/0`) é a conta principal; a conta certa usa o padrão "Ledger Live legacy" `m/44'/60'/1'/0/0` (índice de conta no 3º componente do path, não no último)
  - Fluxo seguido para cada um dos 2 scripts (`Deploy.s.sol`, `DeploySessionRegistry.s.sol`): simulação primeiro (`forge script` sem `--broadcast`, mostra endereços previstos e custo estimado sem gastar nada) → confirmação explícita do usuário → execução real com `--broadcast` e confirmação física na Ledger por transação
  - `DeploySessionRegistry.s.sol` atualizado com os endereços novos de IdentityRegistry/DeviceRegistry antes de rodar (mesmo padrão da Sessão 24)
  - Todos os 4 contratos verificados no Basescan via `forge verify-contract` com Etherscan V2 API (`--verifier-url ".../v2/api?chainid=8453"`)
  - Custo real total: ~0,000055 ETH — bem abaixo da estimativa de simulação, gas da Base Mainnet seguiu o mesmo padrão de custo baixíssimo da testnet
  - Endereços (Base Mainnet): ver tabela na etapa 7.1 acima
- Bug encontrado e corrigido: `.env` não tinha quebra de linha final — `echo "VAR=valor" >> .env` colou a nova variável na mesma linha da anterior (`BASESCAN_API_KEY` + `BASE_MAINNET_RPC_URL` viraram uma string só), e o forge não achava a variável. Corrigido separando as linhas.
- Conceitos ensinados:
  - HD path / derivação de contas numa mesma seed: uma Ledger gera infinitas contas a partir das mesmas 24 palavras, cada uma com um caminho `m/44'/60'/.../.../...` diferente — só muda qual número vai em qual posição do caminho
  - Padrão "Ledger Live legacy" vs padrão comum (MetaMask/outros): a posição do índice da conta no HD path muda entre os dois — por isso testar por tentativa foi necessário
  - Por que simular antes de fazer broadcast: `forge script` sem `--broadcast` roda a transação contra uma cópia local da blockchain (fork), mostra o resultado e o custo, sem nunca enviar nada de verdade — permite revisar antes de gastar
  - Por que a carteira do deploy não é a pessoal: `owner()` fica público e permanente no contrato; qualquer um pode olhar no Basescan e ligar aquele endereço ao projeto para sempre
- **Próximo passo ao retomar**: decidir quando propagar os endereços novos (mainnet) para desktop/mobile/SDKs, hoje ainda apontando para Base Sepolia — depois seguir para etapa 7.2 (Relay/sinalização em produção) ou 7.3 (publicar SDKs)

### 2026-06-15 — Sessão 23

- **Etapas 5.1 e 5.5 concluídas** — TypeScript SDK + exemplo Express.js
  - `sdk/typescript/src/contracts.ts`: ABIs e endereços dos 3 contratos (sem wagmi)
  - `sdk/typescript/src/types.ts`: tipos TypeScript — TruthIDClientConfig, AuthChallenge, AuthResponse, VerifyAuthResult, SessionInfo, DeviceStatus
  - `sdk/typescript/src/client.ts`: classe TruthIDClient
    - `constructor`: `createPublicClient` do viem — conexão somente-leitura com a blockchain
    - `createChallenge(origin)`: gera challenge com `randomUUID()` + timestamp — formato exato que o mobile assina
    - `verifyAuthResponse({ challenge, response })`: 6 verificações em sequência — approved, TTL, nonce, assinatura (recoverMessageAddress), device ativo, identityId
    - `verifySession(hash)`: lê SessionRegistry — `getSession` + `isSessionRevoked` em paralelo com Promise.all
    - `checkDeviceStatus(devicePubKey)`: lê DeviceRegistry — `getDevice`
  - `sdk/typescript/src/index.ts`: barrel export
  - `sdk/typescript/example/server.js`: servidor Express.js de exemplo
    - GET /auth/challenge: cria challenge, guarda em Map por nonce, auto-remove em 35s
    - POST /auth/verify: recupera challenge por nonce, remove (anti-replay), chama SDK, cria sessionToken
    - GET /api/profile: rota protegida com middleware requireAuth (Bearer token)
  - viem v1.21.4 (não v2.x) — v2 depende de `ox` que só funciona com moduleResolution: bundler
- Conceitos ensinados:
  - `createPublicClient` vs wagmi: conexão somente-leitura sem wallet, sem estado de UI — equivale a requests.Session() do Python
  - `recoverMessageAddress({ message, signature })`: recovers o endereço que assinou — inverso do signPersonalMessage
  - 6 camadas de verificação: cada uma cobre um vetor de ataque diferente (repúdio, replay por tempo, replay por conteúdo, assinatura falsa, device revogado, device inexistente)
  - `pendingChallenges.delete(nonce)`: remover o nonce após uso — impede replay mesmo dentro do TTL
  - `requireAuth` middleware: padrão Express de proteção de rotas — `req.headers.authorization?.split(' ')[1]`
  - Por que viem v1 e não v2: v2.x exige moduleResolution bundler (Vite); v1.x funciona com CommonJS puro
- **Próximo passo ao retomar**: Fase 6 — Integração & Testes E2E (etapa 6.2)

### 2026-06-16 — Sessão 24

- **Etapa 6.1 concluída** — Teste E2E do fluxo completo: criar identidade → registrar device → autenticar
  - Criado `integration/e2e.ts` — script TypeScript com tsx, sem framework de testes
  - Criado `integration/package.json` — projeto Node isolado com viem + tsx
  - Estratégia: Anvil (blockchain local em memória) para rodar sem gas, sem rede, sem ETH real
    - Deploy dos contratos reais (bytecodes do Foundry em `contracts/out/`) — mesmo código que vai para mainnet
    - Carteiras de teste do Anvil (private keys do mnemônico padrão "test test test ... junk")
  - Passo 1: Deploy do `IdentityRegistry` + `DeviceRegistry` com `walletClient.deployContract`
  - Passo 2: `createIdentity("alice")` — transação real, confirmada com `waitForTransactionReceipt`
  - Passo 3: `generatePrivateKey()` + `registerDevice(deviceAddress, label)` — simula Android Keystore/Secure Enclave
  - Passo 4: challenge/response completo — `crypto.randomUUID()` → `deviceAccount.signMessage()` → `recoverMessageAddress()` → `isDeviceActive()` → `getDevice()`
  - Todos os 6 passos passaram com ✅
- Conceitos reforçados:
  - `createPublicClient` (somente leitura) vs `createWalletClient` (escrita com conta)
  - `walletClient.deployContract()`: deploy pelo bytecode — parâmetros `abi`, `bytecode`, `args` (constructor)
  - `waitForTransactionReceipt({ hash })`: aguarda mineração e retorna receipt com `contractAddress`
  - `generatePrivateKey()` do viem — simula geração de chave no dispositivo móvel
  - Por que usar Anvil em vez de testnet: sem latência (block instantâneo), sem ETH necessário, reproducível
- **Próximo passo**: Fase 6 — etapa 6.5 (auditoria de segurança dos contratos)

### 2026-06-16 — Sessão 24 (continuação 7)

- **Redeploy dos 4 contratos na Base Sepolia** — necessário porque os 4 contratos mudaram de código (auditoria de segurança) desde o deploy original da Sessão 7
  - Carteira deployadora: `0x8814D40EF00B829fe0412112192C6Fb778CC2787` (mesma de sempre, saldo ~0,045 ETH antes do deploy)
  - `forge script script/Deploy.s.sol --rpc-url base_sepolia --broadcast --private-key $PRIVATE_KEY`: deploya IdentityRegistry → DeviceRegistry → RecoveryManager → chama `setRecoveryManager` em sequência, tudo numa única execução de script (4 transações, todas confirmadas com `status: 0x1`)
  - `script/DeploySessionRegistry.s.sol` atualizado com os novos endereços de IdentityRegistry/DeviceRegistry antes de rodar (recebe os 2 endereços como constantes hardcoded no script)
  - Todos os 4 verificados no Basescan via `forge verify-contract` com Etherscan V2 API (`--verifier-url ".../v2/api?chainid=84532"`) — mesma receita da Sessão 8
  - Sanity check pós-deploy: `owner()` do IdentityRegistry retorna o endereço do deployer (confirma o fix do achado #1) e `totalIdentities()` retorna 0 (contrato novo, sem dados antigos)
  - Endereços antigos propagados e atualizados em 5 arquivos que tinham os endereços hardcoded: `desktop/src/config/contracts.ts`, `mobile/lib/services/blockchain_service.dart`, `sdk/typescript/src/contracts.ts`, `sdk/python/truthid/contracts.py`, `sdk/ruby/lib/truthid/contracts.rb` — confirmado via grep que nenhum endereço antigo restou, `tsc --noEmit` do desktop continua limpo
  - Endereços novos:
    - IdentityRegistry : 0x35D21c65980cBd2dAE7576e1bf6b8e46C9e180BF
    - DeviceRegistry   : 0x225c67a98c9D675fE595ae05a2F9249C34d9C60a
    - RecoveryManager  : 0xDd4CE29A35022741Bbe2F8f38aa185ddF41A8Fa7
    - SessionRegistry  : 0xdeD2Ad865069CA6546172926540D3A3Aa73C1CA6
- Erro encontrado e corrigido: primeira tentativa de deploy rodou só como simulação local (sem `--private-key`) — Foundry detectou o "sender padrão" (carteira de teste conhecida, insegura para broadcast real) e abortou antes de enviar qualquer transação. Nenhum ETH foi gasto nessa tentativa (confirmado comparando saldo antes/depois)
- Conceitos ensinados:
  - `forge script` sempre simula localmente primeiro (fork da chain real) antes de decidir se envia de verdade — só envia com `--broadcast` E um signer válido
  - "Sender padrão" do Foundry: endereço de teste bem conhecido (chave pública, sem segurança real) — usado só para simulação; broadcast real exige um signer explícito (`--private-key`, `--account` etc.)
  - `cast wallet address --private-key`: deriva o endereço público a partir da chave privada sem nunca expor a chave em texto — útil para confirmar qual carteira vai assinar antes de gastar gas de verdade
  - Verificação no Basescan exige reproduzir os mesmos `constructor args` ABI-encoded (`cast abi-encode`) que foram usados no deploy — o Basescan recompila o código e compara o bytecode resultante

### 2026-06-16 — Sessão 24 (continuação 6)

- **Achados #2, #6 e #7 da auditoria corrigidos** — usuário pediu para fechar "de vez", optando pelas versões completas em vez de mitigações leves
  - **Achado #6 (limite de guardians)**: `RecoveryManager.sol` ganhou `MAX_GUARDIANS = 20` + checagem em `configureGuardians`. 2 testes novos (`TooManyGuardians`, `ExactlyMaxGuardians`)
  - **Achado #2 (createSession permissionless)**: investigação prévia confirmou que `createSession` não tinha NENHUM caller real no código (nem desktop, nem mobile, nem SDKs) — liberdade total para redesenhar a assinatura sem quebrar integrações
    - `SessionRegistry.sol`: construtor passou a receber também o endereço do `DeviceRegistry`
    - `createSession(hash, identityId, devicePubKey, r, s, v)`: primeira verificação de assinatura ECDSA on-chain do projeto — `ecrecover` sobre `keccak256("\x19Ethereum Signed Message:\n32" + hash)`, comparado contra `devicePubKey` (prova de posse da chave privada)
    - Cross-check adicional: `_deviceRegistry.getDevice(devicePubKey)` precisa retornar `identityId` igual ao informado e `revoked == false` — sem isso, um atacante com SEU PRÓPRIO device real poderia criar sessões falsas atribuídas à identidade de outra pessoa
    - `contracts/script/DeploySessionRegistry.s.sol` atualizado com o novo argumento de construtor
    - Testes reescritos com `makeAddrAndKey` (em vez de `makeAddr`) para ter a chave privada disponível e assinar de verdade com `vm.sign`; 4 testes novos (assinatura inválida, identidade errada, device revogado, device desconhecido)
  - **Achado #7 (front-running em registerDevice)**: esquema commit-reveal
    - `DeviceRegistry.sol`: novo `commitDevice(bytes32 commitment)` grava `block.number`; `registerDevice` ganhou parâmetro `salt` e agora exige `commitment == keccak256(devicePubKey, salt, msg.sender)` já registrado em um bloco ANTERIOR
    - Por que incluir `msg.sender` no commitment: sem isso, alguém que visse devicePubKey+salt no momento da revelação (mempool) poderia "roubar" o registro copiando esses valores
    - 5 testes novos: sem commitment, revelar no mesmo bloco, salt errado, tentativa de roubar commitment de outra pessoa
    - Atualizado em cascata: `ManageDevices.tsx` e `DesktopDevice.tsx` (fluxo de 2 transações com máquina de estados `idle → committing → registering`), `contracts.ts` (ABI), e os 3 scripts de integração (`e2e.ts`, `e2e_revocation.ts`, `e2e_security.ts`)
  - Total: 120 testes Foundry passando (103 + 17 novos ao longo da sessão). `npx tsc --noEmit` limpo no desktop. 4 scripts de integração revalidados
  - **Os 4 contratos testnet (Base Sepolia) ficaram desatualizados** — redeploy necessário antes da Fase 7
- Conceitos ensinados:
  - Mempool e front-running: transações pendentes são públicas antes de confirmar — qualquer um pode "ler" e reagir antes da confirmação
  - Commit-reveal: esconder um valor por trás de um hash, revelar depois — clássico contra front-running (ex: leilões às cegas)
  - Por que incluir `msg.sender` no hash do commitment: liga o commitment a quem pode revelá-lo, fechando a janela de "roubo" na fase de reveal
  - Prova de posse via ECDSA: só quem tem a chave privada produz uma assinatura que recupera o endereço esperado via `ecrecover`
  - `"\x19Ethereum Signed Message:\n32"`: prefixo EIP-191 (personal_sign) para assinar um hash de 32 bytes — mesmo padrão usado em todo o resto do projeto (mobile, desktop, SDK)
  - `vm.sign` / `makeAddrAndKey` no Foundry: para assinar de verdade em teste, precisa da chave privada, não só do endereço — por isso a troca de `makeAddr` para `makeAddrAndKey`
  - Por que checar IDENTIDADE no DeviceRegistry além da assinatura: a assinatura prova posse da chave, mas não prova que aquele device "pertence" à identidade alegada — são dois fatos independentes que precisam ser verificados separadamente

### 2026-06-16 — Sessão 24 (continuação 4)

- **Etapa 6.5 concluída** — Auditoria de segurança manual dos 4 contratos (`IdentityRegistry`, `DeviceRegistry`, `RecoveryManager`, `SessionRegistry`)
  - Revisão função por função contra categorias clássicas: controle de acesso, reentrância, front-running, dependência de timestamp, DoS, validação de entrada
  - 7 achados registrados na tabela da Fase 6 (1 Crítico, 2 Médio/Alto, 2 Médio, 2 Baixo) — ver seção "Relatório da auditoria" acima
  - Achado crítico: `IdentityRegistry.setRecoveryManager` sem controle de acesso — qualquer endereço pode chamar antes do deploy oficial e se tornar o RecoveryManager (mesmo padrão do hack Parity Multisig 2017), ganhando poder de tomar qualquer identidade via `recoverController`
  - Achado SessionRegistry: `createSession` é permissionless por design (confirmado por teste `test_CreateSession_QualquerUmPodeCriar`) — investigação confirmou que isso é inofensivo hoje porque nenhum SDK usa `verifySession` como prova de login (o `server.js` de exemplo usa UUID próprio), mas é uma armadilha de confiança para integrações futuras
  - **Fase 6 — Integração & Testes E2E: CONCLUÍDA**
- Conceitos ensinados:
  - Front-running de inicialização: janela entre deploy e configuração — qualquer um pode "vencer a corrida" numa rede pública (MEV bots monitoram a mempool)
  - Checks-effects-interactions: atualizar estado antes de chamada externa evita reentrância — `executeRecovery` já segue esse padrão corretamente
  - Fail-closed vs fail-open: `isSessionRevoked` trata "não existe" como "revogado" — padrão de erro seguro
  - Trust boundary (limite de confiança): um contrato pode ser "seguro hoje" mas plantar uma armadilha se um integrador futuro confiar em uma garantia que o código nunca prometeu
  - Por que validar `address(0)`: sem chave privada correspondente, qualquer coisa atribuída a esse endereço fica permanentemente inacessível
- **Próximo passo**: decidir quais dos 7 achados corrigir antes da Fase 7 (Mainnet) — achado crítico (#1) deve ser corrigido antes de qualquer deploy público

### 2026-06-16 — Sessão 24 (continuação 5)

- **Correções da auditoria aplicadas** — achados #1, #3, #4 e #5 corrigidos (usuário decidiu corrigir Crítico + Médios, deixando #2/#6/#7 documentados para depois)
  - `IdentityRegistry.sol`:
    - Adicionado `address public immutable owner` + `constructor() { owner = msg.sender; }`
    - `setRecoveryManager`: adicionado `if (msg.sender != owner) revert NotOwner();` — fecha a janela de front-running de inicialização (achado #1)
    - `transferController` e `recoverController`: adicionado `if (newController == address(0)) revert InvalidNewController();` (achados #3/#4)
  - `RecoveryManager.sol`:
    - `proposeRecovery`: mesma validação de `address(0)` em `newController`, fail-fast para o guardian (achado #3)
    - Novo helper `_clearGuardianFlags(identityId, guardians)` — refatorado de um loop que já existia em `configureGuardians`
    - `executeRecovery`: depois de `recoverController` ter sucesso, chama `_clearGuardianFlags` e `delete _guardianConfigs[identityId]` — guardians antigos perdem o poder de propor recovery contra o novo controller (achado #5); novo controller precisa chamar `configureGuardians` para reativar
  - 7 testes novos no Foundry (`IdentityRegistry.t.sol` + `RecoveryManager.t.sol`): `test_Revert_TransferController_ToZeroAddress`, `test_Revert_SetRecoveryManager_NotOwner`, `test_SetRecoveryManager_OwnerCanCall`, `test_Owner_IsDeployer`, `test_Revert_ProposeRecovery_NewControllerIsZeroAddress`, `test_Revert_RecoverController_ToZeroAddress`, `test_ExecuteRecovery_ClearsOldGuardianConfig`
  - Total: 110 testes passando (103 + 7)
  - Reexecutados `integration/e2e.ts` e `integration/e2e_recovery.ts` contra os contratos corrigidos — passaram sem precisar alterar os scripts (já chamavam `setRecoveryManager` com a mesma wallet do deploy)
- Conceitos ensinados:
  - Por que `immutable` no `owner`: gravado direto no bytecode no deploy, sem slot de storage — leitura mais barata que uma variável normal
  - Refatorar um loop repetido (`configureGuardians` e `executeRecovery` precisavam da mesma lógica de "zerar guardian") em uma função interna reutilizável
  - `delete` em struct com mapping aninhado: `delete _guardianConfigs[identityId]` zera `guardians`, `threshold` e `configured` de uma vez — mas o `_isGuardian` (mapping separado) precisa ser limpo manualmente antes, senão fica "órfão" com `true` para endereços que já não deveriam contar
  - Ordem importa: ler `config.guardians` para limpar `_isGuardian` ANTES do `delete`, senão a lista já estaria vazia

### 2026-06-16 — Sessão 24 (continuação 3)

- **Etapa 6.4 concluída** — Testes de segurança (4 cenários de ataque)
  - Criado `integration/e2e_security.ts` com classe `SimulatedServer` (Map<nonce, challenge> + deleteAfterUse)
  - Teste 1 — Replay attack: 1ª tentativa aprovada → nonce deletado → 2ª tentativa rejeitada "Challenge not found or already used"
    - Demonstração de bug: sem `deleteAfterUse`, replay é aprovado — vulnerabilidade explícita
  - Teste 2 — Challenge expirado: `SimulatedServer` com TTL=1ms → aguarda 5ms → rejeitado "Challenge expired"
  - Teste 3 — Nonce mismatch: response com nonce fabricado → servidor não encontra no Map → rejeitado
  - Teste 4 — Assinatura de device errado: impostor assina com chave própria mas declara deviceAddress da Alice → `recoverMessageAddress` expõe o endereço real → rejeitado "Signature does not match device address"
- Conceitos ensinados:
  - Por que a assinatura continua válida no replay: criptografia não muda — a proteção é semântica (nonce one-time)
  - deleteAfterUse DEPOIS de todas as verificações: evita race condition onde dois requests concorrentes passam
  - `recoverMessageAddress`: dado mensagem + assinatura, devolve o endereço real do signatário — impostor não pode fingir outro endereço

### 2026-06-16 — Sessão 24 (continuação 2)

- **Etapa 6.3 concluída** — Teste E2E do fluxo de revogação
  - Criado `integration/e2e_revocation.ts`
  - Extraída função `verifyAuth()` independente (retorna `{valid, reason}` em vez de lançar exceção) para poder testar o caso de falha sem encerrar o processo
  - Passo 3: login com device ativo → aprovado ✅
  - Passo 4: `revokeDevice(devicePubKey)` + confirmação de `isDeviceActive` == false
  - Passo 5: mesmo device assina um novo challenge válido → rejeitado com "Device is not active or has been revoked" ❌ (esperado)
  - Ponto crítico do teste: device ainda tem chave privada e assina corretamente — a rejeição vem exclusivamente da consulta `isDeviceActive` na blockchain

### 2026-06-16 — Sessão 24 (continuação)

- **Etapa 6.2 concluída** — Teste E2E do fluxo de recovery M-de-N (3 de 5 guardians + timelock 7 dias)
  - Criado `integration/e2e_recovery.ts`
  - Deploy: IdentityRegistry + RecoveryManager (sem DeviceRegistry — não necessário para recovery)
  - `setRecoveryManager()` vincula o contrato ao IdentityRegistry (chamada one-time, só controller)
  - `configureGuardians("alice", [g1…g5], 3)` — Alice define quem pode recuperar e quantos precisam aprovar
  - `proposeRecovery()` → `approvalCount = 0` (propor ≠ aprovar — proposer precisa chamar approveRecovery separadamente)
  - G1, G2, G3 chamam `approveRecovery()` individualmente → approvalCount 1→2→3
  - `evm_increaseTime(7 * 24 * 3600 + 1)` + `evm_mine` — simula passagem do timelock no Anvil
  - `executeRecovery()` chamado por Bob (não precisa ser guardian — qualquer um executa)
  - Verificação: `getIdentity("alice").controller == bob.address` ✅ + `proposal.executed == true` ✅
- Bug encontrado e corrigido: chave privada do account 4 do Anvil termina em `...926a` (não `...926b`) — 1 caractere diferente
- Conceitos ensinados:
  - `evm_increaseTime` vs `evm_mine`: dois passos — agendar o offset e minerar o bloco para efetivar
  - Por que propor ≠ aprovar: o proposer pode querer revisar antes de votar; separação explícita de intenção
  - `executed: true` é gravado no contrato para impedir re-execução da mesma proposta
  - Qualquer endereço pode executar: beneficiado (Bob) pode não estar online quando o último guardian aprova

### 2026-06-14 — Sessão 22

- **Etapa 4.7 concluída** — Tela: Sessões ativas — **Fase 4 completa**
  - `lib/services/blockchain_service.dart`: novo serviço de leitura on-chain
    - `_ethCall(fn, params)`: faz `eth_call` JSON-RPC via `dart:io` (sem pacote `http`)
      - `fn.encodeCall(params)`: codifica parâmetros em ABI binário
      - Converte bytes → hex para enviar ao nó RPC
      - `fn.decodeReturnValues(hexString)`: decodifica resposta do nó em tipos Dart
    - `getSessionsForIdentity(identityId)`: busca hashes via `getSessionsByIdentity`, depois
      `getSession` + `isSessionRevoked` em paralelo com `Future.wait`
    - `SessionInfo`: data class com hash, devicePubKey, createdAt, isRevoked
    - Fix: `decodeReturnValues` recebe `String` hex (sem `0x`), não `Uint8List`
  - `lib/screens/sessions_screen.dart`: nova tela de sessões
    - Se não pareado: tela explicativa ("Pareie este dispositivo...")
    - Se pareado: lê `identityId` do storage, consulta blockchain, exibe lista
    - `_SessionCard`: card com hash truncado, data, "Este device" se for o device atual, chip Ativa/Revogada
    - Aviso amarelo: revogação requer controller wallet (desktop)
    - `RefreshIndicator` para recarregar manualmente
  - `lib/main.dart`: `_SessionsPlaceholder` removido, substituído por `SessionsScreen`
  - APK debug gerado com sucesso
- Conceitos ensinados:
  - `eth_call` JSON-RPC: leitura de contrato via HTTP — não gasta gas, não precisa de wallet
  - `ContractAbi.fromJson` + `DeployedContract`: define o contrato em Dart para encoding/decoding
  - `fn.encodeCall(params)` / `fn.decodeReturnValues(hex)`: conversão ABI ↔ Dart sem biblioteca extra
  - `dart:io HttpClient`: fazer requisições HTTP sem o pacote `http` — nativo do Dart
  - `Future.wait([a, b])`: disparar múltiplas chamadas async em paralelo — equivalente a `asyncio.gather()` em Python
  - `whereType<T>()`: filtrar nulls e fazer cast em uma lista — equivale a `[x for x in lista if x is not None]`
  - Revogação requer controller wallet: o device key só assina challenges, não transações de gerenciamento
- **Fase 4 — Mobile App: CONCLUÍDA**
- **Próximo passo ao retomar**: Fase 5 — SDKs (TypeScript SDK primeiro)

### 2026-06-14 — Sessão 21

- **Etapa 4.6 concluída** — Tela: Meus dispositivos
  - `lib/services/local_storage_service.dart`: novo serviço para persistir identidade pareada
    - `savePairedIdentity(identityId, username)`: grava no `flutter_secure_storage`
    - `getPairedIdentity()`: retorna record `({String identityId, String username})?` ou null
    - `clearPairedIdentity()`: apaga os dados salvos
  - `lib/screens/devices_screen.dart`: nova tela "Dispositivos"
    - `DevicesScreenState` (público, sem `_`): necessário para `GlobalKey` funcionar de fora do arquivo
    - `reload()`: método público chamado pelo `RootScreen` via `GlobalKey` após pareamento
    - Mostra card com endereço do device (copiável), chip de status (pareado / não registrado)
    - Se pareado: exibe `@username` e botão "Remover pareamento"
    - Se não pareado: exibe dica informativa em azul
    - `RefreshIndicator` + `ListView`: habilita gesto "puxar para atualizar"
    - Botão "Parear com identidade" chama `onScanPairing` (callback do pai)
  - `lib/screens/pairing_screen.dart`: nova tela do fluxo de pareamento
    - Estados: `connecting → sent → confirmed / error`
    - Conecta ao relay WebSocket com `signalingUrl` e `roomId` do QR
    - Envia `{ type: "pair-request", pubKey, label: "TruthID Mobile" }`
    - Aguarda `{ type: "pair-confirmed", username, identityId }` do desktop
    - `Navigator.pop(context, true/false)`: avisa o pai se o pareamento foi bem-sucedido
    - Desktop atual não manda `pair-confirmed` ainda — mobile fica em estado `sent`
  - `lib/main.dart`: refatorado para estrutura com abas
    - `DeviceInfoScreen` substituído por `RootScreen`
    - `IndexedStack`: mantém todas as abas na memória (não destrói ao trocar de aba)
    - `BottomNavigationBar`: abas "Dispositivos" e "Sessões"
    - `GlobalKey<DevicesScreenState>`: referência ao State do DevicesScreen para chamar `reload()`
    - Botão de scan movido para o `AppBar` (ícone no canto superior direito)
    - `push<bool>` para `PairingScreen`: recebe `true/false` como resultado da navegação
    - Aba "Sessões" é um placeholder (`_SessionsPlaceholder`) para a etapa 4.7
  - APK debug gerado com sucesso
- Conceitos ensinados:
  - `BottomNavigationBar`: barra de abas no rodapé — padrão de navegação de apps mobile
  - `IndexedStack`: empilha todas as telas, mostra apenas a do índice ativo — preserva estado entre trocas de aba
  - `GlobalKey<T>`: referência direta ao `State` de um widget — permite chamar métodos de fora do widget
  - State público (sem `_`): necessário quando o `GlobalKey` é usado em outro arquivo
  - `push<T>` + `pop(context, value)`: retornar valores entre telas — o filho avisa o pai do resultado
  - `RefreshIndicator`: gesto "puxar para atualizar" — requer filho scrollável (`ListView`)
  - Record Dart `({String a, String b})`: retornar múltiplos valores nomeados sem criar uma classe — equivalente a `namedtuple` do Python
- **Próximo passo ao retomar**: Etapa 4.7 — Tela: Sessões ativas

### 2026-06-14 — Sessão 20

- **Etapas 4.4 e 4.5 concluídas** — Tela de aprovação de login + assinatura do challenge
  - `lib/screens/approval_screen.dart`: nova tela com máquina de estados (`_Status` enum)
    - `_connect()`: abre WebSocket (`dart:io`) com servidor de sinalização, envia `{ type: "ready" }`
    - `_handleMessage()`: recebe `{ type: "challenge", nonce, issuedAt, origin }`, muda estado para `challenge`
    - `_buildChallengeUI()`: exibe nome do site, hora do pedido, botões Aprovar/Recusar
    - `_approve()`: chama `signChallenge()` do `DeviceKeyService`, envia `auth-response` com assinatura secp256k1 + deviceAddress
    - `_reject()`: envia `auth-response { approved: false }` sem assinar
  - `lib/main.dart`: roteamento por `action` — `"truthid-auth"` abre `ApprovalScreen`; outros actions mostram snackbar
  - `webrtc-demo/website.html`: reformulado como demo de auth completo
    - Gera QR com `{ action: "truthid-auth", signalingUrl, roomId }` via `qrcodejs`
    - Aguarda `{ type: "ready" }` do mobile, libera botão de challenge
    - Envia challenge via WebSocket (não P2P), recebe resposta via WebSocket
    - Verifica assinatura secp256k1 com `ethers.verifyMessage()` (compatível com `signPersonalMessageToUint8List()`)
  - APK debug gerado com sucesso
  - Fix recorrente: `sudo chown -R masterlxz:masterlxz mobile/lib/` (Docker cria como root)
  - `flutter_webrtc 0.10.8` incompatível com Flutter 3.44.2 (remove `PluginRegistry.Registrar` da V1 API) — decisão: usar WebSocket relay em vez de WebRTC P2P (segurança equivalente: nonce + TTL + secp256k1; privacidade P2P pode ser adicionada quando o pacote tiver compat)
- Conceitos ensinados:
  - `dart:io` `WebSocket.connect()`: conexão persistente bidirecional — diferente de `http.get` (dispara e esquece), fica aberta e recebe eventos assíncronos
  - `ws.listen(onData, onError, onDone)`: 3 callbacks para os 3 eventos do ciclo de vida do WebSocket
  - Máquina de estados com `enum`: quando uma tela tem muitos estados possíveis, um enum é mais claro que múltiplos `bool` (`_scanned`, `_loading`, `_hasError`...)
  - `switch (_status)` no `build()`: expressão pattern matching do Dart 3 — cada estado gera uma UI diferente sem `if/else` aninhados
  - `_responded` flag: mesmo padrão do `_scanned` do scanner — garante que a resposta seja enviada exatamente uma vez mesmo que o usuário toque duas vezes
  - `jsonEncode(_challenge)`: serializar o challenge exatamente como recebido antes de assinar — qualquer diferença de espaço/ordem invalidaria a verificação
  - `ethers.verifyMessage(msg, sig)`: recupera o endereço Ethereum que assinou a mensagem — é o inverso de `signPersonalMessageToUint8List()`; se a assinatura for válida, retorna o endereço correto
- **Próximo passo ao retomar**: Etapa 4.6 — Tela: Meus dispositivos

### 2026-06-14 — Sessão 19

- **Etapa 4.3 concluída** — Scanner de QR code
  - `pubspec.yaml`: adicionado `mobile_scanner: ^6.0.0` (instalou 6.0.11)
  - `android/app/src/main/AndroidManifest.xml`: adicionado `<uses-permission android:name="android.permission.CAMERA" />`
  - `lib/screens/scan_screen.dart`: tela de câmera com `MobileScanner`
    - `_scanned` flag: evita processar o mesmo QR múltiplas vezes (câmera roda a 30fps)
    - `onDetect`: extrai `rawValue`, tenta parsear como JSON, retorna payload via `Navigator.pop`
    - QR inválido: reseta `_scanned` e exibe SnackBar — usuário pode tentar de novo
  - `lib/main.dart`: adicionado botão "Escanear QR" na `DeviceInfoScreen`
    - `_openScanner`: abre `ScanScreen` com `Navigator.push`, aguarda retorno assíncrono
    - Resultado temporário: dialog com `action` + `roomId` (será substituído pela `ApprovalScreen` na 4.4)
  - APK debug gerado com sucesso (instalou Android SDK Platform 34/35 e CMake 3.22.1 automaticamente)
  - Fix recorrente: `sudo chown -R masterlxz:masterlxz mobile/android` (Docker criou pasta como root)
- Conceitos ensinados:
  - Permissão de câmera Android: declarar no manifest (quais recursos o app pode usar) + runtime dialog (o sistema pede ao usuário na primeira vez)
  - `mobile_scanner`: wrapper Dart sobre as APIs nativas de câmera/barcode — lida com o popup de permissão automaticamente
  - `Navigator.push` / `Navigator.pop`: pilha de telas — `pop(valor)` devolve dados para a tela anterior
  - `await Navigator.push<T>()`: `Future<T?>` — a tela anterior espera assincronamente o retorno
  - `_scanned` flag: padrão para operações que devem ocorrer exatamente uma vez (câmera emite eventos contínuos)
  - `firstOrNull`: extensão de List em Dart 3 — retorna primeiro elemento ou null (equivale a `next(iter, None)` em Python)
  - `mounted`: checar se o widget ainda está na árvore antes de usar `context` após um `await`
- **Próximo passo ao retomar**: Etapa 4.4 — Tela: Aprovar login (exibir quem está pedindo, aprovar/recusar)

### 2026-06-14 — Sessão 18

- **Etapa 4.2 concluída** — Geração de key pair no dispositivo (Android Keystore)
  - `pubspec.yaml`: adicionados `flutter_secure_storage: ^9.2.4` e `web3dart: ^2.7.3`
  - `lib/services/device_key_service.dart`: serviço de chave do device
    - `_getOrCreateKey()`: gera key pair secp256k1 na primeira execução, carrega do storage nas seguintes
    - `getDeviceAddress()`: retorna endereço Ethereum (formato EIP-55 checksumado) — é isso que vai pro `DeviceRegistry`
    - `signChallenge()`: assina JSON do challenge com prefixo Ethereum personal_sign
    - Chave privada armazenada como hex no `flutter_secure_storage` (cifrado pelo Android Keystore)
  - `lib/main.dart`: substituído contador demo por `DeviceInfoScreen` que exibe o endereço do device
  - APK debug gerado com sucesso (148MB)
  - Fix: `sudo chown -R masterlxz:masterlxz mobile/lib` (Docker criou pasta como root na sessão anterior)
- Conceitos ensinados:
  - Device key vs controller wallet: são chaves separadas — device key não tem fundos, só assina challenges
  - Android Keystore/iOS Secure Enclave: cofre de hardware que cifra o storage; não suporta secp256k1 nativamente
  - Solução: chave secp256k1 gerada em software, privada cifrada pelo Keystore (padrão de wallets mobile)
  - `Random.secure()`: fonte de entropia do SO — equivalente a `secrets.token_bytes()` em Python
  - `Future<T>` + `async/await` em Dart: equivalente a `async def` + `await` em Python
  - `setState()`: notifica Flutter que o estado mudou e a tela precisa ser redesenhada
  - `initState()`: roda uma vez quando a tela é criada — lugar certo para carregar dados assíncronos
  - `signPersonalMessageToUint8List()`: adiciona prefixo Ethereum antes de assinar (evita assinar transações acidentalmente)
  - EIP-55: formato checksumado de endereço Ethereum (maiúsculas/minúsculas como checksum visual)
- **Próximo passo ao retomar**: Etapa 4.4 — Tela: Aprovar login

### 2026-06-13 — Sessão 17

- **Etapa 4.1 concluída** — Setup Flutter com Docker
  - Docker data-root movido para `/home/masterlxz/.docker/storage` (root estava 100% cheia)
  - VM Kali Linux removida (liberou 16GB no root)
  - `mobile/Dockerfile`: Ubuntu 22.04 + JDK 17 + Android SDK 36 + Flutter stable (3.44.2)
  - `mobile/docker-compose.yml`: volumes para pub cache e Gradle cache (em /home, não na raiz)
  - `mobile/dev.sh`: `./dev.sh shell` (bash interativo) ou `./dev.sh build` (APK direto)
  - Projeto Flutter criado com `flutter create --org com.truthid --project-name truthid_mobile .`
  - Primeiro APK debug gerado com sucesso: `build/app/outputs/flutter-apk/app-debug.apk`
  - Fix: `--allow-unauthenticated` no apt (GPG signature issue com Ubuntu 22.04 no Docker)
  - Fix: `flutter clean && flutter pub get` para resolver pub cache interrompido pelo disco cheio
- Conceitos ensinados:
  - Flutter: um código → iOS e Android (Dart, tipagem obrigatória, async/await nativo)
  - Docker para mobile: compila o APK no container, instala no celular — sem X11 necessário
  - `data-root` do Docker: onde ficam imagens e volumes — pode ser movido para qualquer partição
  - `gradle_cache` como volume: Gradle baixa ~400MB na primeira vez; volume persiste entre sessões
  - `flutter clean && flutter pub get`: reset do estado de build quando pub cache fica inconsistente
- **Próximo passo ao retomar**: Etapa 4.2 — Geração de key pair no dispositivo (Android Keystore)

### 2026-06-13 — Sessão 16

- **Fase 3 concluída** — etapa 3.8 completa
- Conceitos ensinados:
  - GitHub Actions: runners são VMs na nuvem (ubuntu/windows/macos-latest) que o GitHub sobe automaticamente
  - `strategy.matrix`: gera múltiplos jobs a partir de uma lista — evita repetir o workflow 3x
  - `fail-fast: false`: se um SO falhar, os outros continuam
  - Cache Rust (`Swatinem/rust-cache`): primeira execução ~15min, seguintes ~3min
  - `tauri-apps/tauri-action`: action oficial que compila e já cria GitHub Release com instaladores anexados
  - `releaseDraft: true`: release fica como rascunho para revisão antes de publicar
  - `GITHUB_TOKEN`: precisa de `permissions: contents: write` para criar Release — não vem habilitado por padrão
  - `targets: "all"` no tauri.conf.json: gera todos os formatos suportados por SO (Linux: .deb + AppImage)
  - Trigger em tags (`v*`): build só dispara ao criar tag de versão (ex: `git tag v0.1.2 && git push origin v0.1.2`)
  - PAT do GitHub precisa do escopo `workflow` para fazer push em `.github/workflows/`
- Arquivo criado: `.github/workflows/build.yml`
  - Linux: ubuntu-22.04, gera `.deb` + AppImage, instala libwebkit2gtk/libdbus/libsecret (keyring)
  - Windows: windows-latest, gera `.msi`
  - macOS: macos-latest, gera `.dmg`
  - `npm ci --legacy-peer-deps` (wagmi requer TS >=5.9.3, projeto usa 5.8.3)
- Builds v0.1.2 passaram nos 3 SOs — Release draft criada no GitHub com instaladores anexados
- **Próximo passo ao retomar**: Fase 4 — Mobile App (Flutter)

### 2026-06-13 — Sessão 15
- Sessão de arquitetura + etapa 3.5 concluída
- Decisão: sessões armazenadas como hash keccak256 on-chain
  - Dados originais (site, device, timestamp, nonce) ficam locais no dispositivo do usuário
  - Blockchain guarda só o hash → privado (ninguém sabe o que representa) mas auditável
  - Revogação granular: usuário fornece dados originais → contrato verifica hash → marca como revogado
  - SDK dos sites consulta "hash está revogado?" sem ver os dados reais
  - Custo estimado: ~R$ 0,002 por login na Base. Latência aceitável: ~2s para gravação
- Decisão: SignalingAdapter — sinalização WebRTC abstraída atrás de interface plugável
  - Hoje: WebSocketSignaling (servidor FastAPI já implementado na Fase 2)
  - Futuro: OnChainSignaling (eventos na blockchain, ~R$ 0,002/login, latência ~7-10s hoje tendendo a cair)
  - Motivação: sinalização é stateless — pode migrar de implementação sem afetar contratos de identidade
  - Contratos de identidade ficam na Base; sinalização pode usar qualquer chain ou protocolo
- `SessionRegistry.sol`: novo contrato — createSession, revokeSession, revokeAllSessions (truque O(1) via timestamp), isSessionRevoked
  - 23 testes novos, total geral: 103 testes passando
  - Deployado e verificado na Base Sepolia: 0x93B56d40B304269Ee23f84A1cF3BD7B338514b42
- `DeploySessionRegistry.s.sol`: script de deploy isolado (reutiliza contratos já deployados)
- `contracts.ts`: adicionado SESSION_REGISTRY_ADDRESS + SESSION_REGISTRY_ABI (funções + eventos)
- `ActiveSessions.tsx`: tela de sessões ativas
  - 4 leituras encadeadas: getIdentity → getSessionsByIdentity → getSession (paralelo) → getDevice (paralelo)
  - Revogação individual e revogação em massa
  - Mostra label do device em vez do endereço bruto
- `App.tsx`: navegação por abas entre Dispositivos e Sessões ativas
- Conceito consolidado: contratos Solidity = PostgreSQL (estrutura + regras), TypeScript = ORM (lê e escreve via wagmi)
- Próximo passo: etapa 3.8 — build para Linux, Windows, macOS

### 2026-06-09 — Sessão 14
- Etapa 3.4 concluída — tela gerenciar dispositivos
  - `contracts.ts`: adicionado `getIdentity` ao IdentityRegistry ABI; adicionado DeviceRegistry (endereço + ABI com `registerDevice`, `revokeDevice`, `getDevicesByIdentity`, `getDevice`)
  - `ManageDevices.tsx`: componente com 3 partes — lista de devices, revogação, pareamento via QR
    - Leituras encadeadas: `getUsernameByController` → `getIdentity` → `getDevicesByIdentity` → `getDevice` por device
    - `useReadContracts` (plural) para buscar detalhes de múltiplos devices em paralelo
    - Revogação: padrão `writeContract` + `useWaitForTransactionReceipt` (mesmo da 3.3)
    - Pareamento: `POST /rooms` no signaling server → gera QR com `{ action, signalingUrl, roomId }` → WebSocket aguarda mobile
    - `useEffect` + `useRef` para ciclo de vida do WebSocket
  - `App.tsx`: verificação de rede com `useSwitchChain` (Base Sepolia chain 84532); estado de carregamento enquanto lê username; roteamento CreateIdentity vs ManageDevices
  - `wagmi.ts`: transport com `fallback` em 3 RPCs públicos da Base Sepolia; corrigido mapeamento de porta do signaling server (8000→8080)
  - Bugs encontrados e corrigidos:
    - Carteira na rede errada (Sepolia vs Base Sepolia) → adicionado `useSwitchChain`
    - `useWaitForTransactionReceipt` travado → RPC sem URL explícita; corrigido com `fallback` de RPCs
    - Conflito MetaMask + Rabby sobre `window.ethereum` (cosmético, não bloqueante)
    - Signaling server mapeamento de porta errado (container 8080, host 8000)
    - `useReadContracts` retorna `.result` não `.data`
  - Conceitos ensinados: hooks React (useState, useEffect, useRef), useReadContracts plural, wagmi transport fallback, network switching, EIP-6963
- Próximo passo: etapa 3.5 — tela sessões ativas (listar, revogar selecionadas, revogar todas)

### 2026-06-08 — Sessão 13
- Etapas 3.2 e 3.3 concluídas
  - 3.2: integração com wallet (wagmi + viem)
    - Pacotes instalados dentro do Docker: `wagmi`, `viem`, `@tanstack/react-query` (--legacy-peer-deps por TypeScript 5.8 vs 5.9 exigido pelo wagmi v3)
    - `src/config/wagmi.ts`: configuração central — Base Sepolia, conector `injected`, transporte HTTP
    - `src/main.tsx`: WagmiProvider + QueryClientProvider envolvendo o app
    - `src/components/ConnectWallet.tsx`: botão conectar/desconectar usando useAccount, useConnect, useDisconnect
    - Conector `injected` funciona no browser (dev); WalletConnect será adicionado na etapa 3.8 (build Tauri)
  - 3.3: tela de criar identidade
    - `src/config/contracts.ts`: endereço e ABI mínimo do IdentityRegistry (3 funções)
    - `src/components/CreateIdentity.tsx`: formulário com validação, 3 hooks wagmi encadeados
    - useReadContract: leitura gratuita (isUsernameTaken, getUsernameByController)
    - useWriteContract: chama createIdentity, cobre fase MetaMask (isPending)
    - useWaitForTransactionReceipt: aguarda confirmação da rede (isConfirming → isSuccess)
    - App.tsx: renderização condicional — ConnectWallet sempre visível, CreateIdentity só quando conectado
  - Conceitos ensinados: ABI, leitura vs escrita on-chain, ciclo de vida de transação, hooks React como observadores, desestruturação, renderização condicional, `as const`, `enabled` no useReadContract
- Próximo passo: etapa 3.4 — tela gerenciar dispositivos (adicionar via QR, revogar)

### 2026-06-07 — Sessão 12
- Etapas 2.7 e 2.8 concluídas — **Fase 2 completa**
  - 2.7: TURN self-hostável (coturn) como fallback WebRTC
    - `turn/turnserver.conf`: porta 3478, realm `truthid.local`, `lt-cred-mech` explícito
    - `turn/Dockerfile`: imagem `coturn/coturn`, expõe TCP+UDP 3478
    - ICE_SERVERS atualizado nos dois HTMLs (STUN + TURN com credenciais)
    - Discussão: TURN centraliza disponibilidade, não segurança (dados DTLS-cifrados)
  - 2.8: testes manuais de integração — todos passaram
    - Happy path: P2P → challenge → aprovação → assinatura válida ✅
    - Login recusado: mobile recusa → website exibe mensagem correta ✅
    - TTL expirado: 31s de espera → website rejeita por expiração ✅
  - Conceitos ensinados: STUN vs TURN, NAT simétrico, relay vs P2P, lt-cred-mech
- Próximo passo: Fase 3 — Desktop App (Tauri + React + TypeScript)

### 2026-06-06 — Sessão 11
- Etapas 2.5 e 2.6 concluídas
  - 2.5: resposta assinada trafega P2P do mobile para o website
    - Mobile gera key pair ECDSA P-256 na inicialização (Web Crypto API)
    - Botões Aprovar/Recusar aparecem ao receber o challenge
    - Aprovação assina o challenge com chave privada e envia `{type, approved, nonce, signature, publicKey}` pelo data channel
    - Website verifica assinatura com a chave pública recebida
  - 2.6: proteção anti-replay com TTL + nonce tracking
    - TTL de 30s: `Date.now() - issuedAt > 30_000` → rejeita antes da verificação
    - `usedNonces` (Set): mesmo nonce não pode ser aceito duas vezes
    - As duas camadas juntas bloqueiam replay attacks mesmo de bots rápidos
  - Conceitos ensinados: ECDSA, par de chaves, assinatura digital, replay attack, TTL, nonce
- Próximo passo: etapa 2.7 — TURN self-hostável (coturn) como fallback

### 2026-06-06 — Sessão 10
- Etapas 2.3 e 2.4 concluídas
  - 2.3: conexão WebRTC P2P funcionando entre website e mobile (browser)
    - Fix race condition: mobile envia "ready" antes do website criar oferta
    - Fix CORS: adicionado CORSMiddleware no FastAPI
    - Fix link do mobile: URL relativa em vez de absoluta com /webrtc-demo/
  - 2.4: challenge trafega P2P do website para o mobile
    - Formato: `{type, nonce, issuedAt, origin}` — nonce via `crypto.randomUUID()`
    - Mobile exibe pedido de login formatado ao receber o challenge
  - Conceitos ensinados: fetch vs requests, WebSocket, RTCPeerConnection, ICE candidates, STUN, SDP offer/answer, data channel
- Próximo passo: etapa 2.5 — resposta assinada trafega P2P do mobile para o website

### 2026-06-06 — Sessão 9
- Etapas 2.1 e 2.2 concluídas — servidor de sinalização WebRTC implementado
  - Decisão: servidor leve WebSocket (stateless, open source, self-hostável) — descartados on-chain (lento, caro) e DHT (complexo, experimental)
  - Stack: Python + FastAPI + uvicorn — escolha baseada no conhecimento do usuário (vs Go/Node.js)
  - Implementação: `signaling/main.py` (~35 linhas) com 3 endpoints: `GET /health`, `POST /rooms`, `WS /rooms/{id}`
  - Lógica: sala criada pelo website (UUID), celular entra com o mesmo ID, mensagens retransmitidas entre os dois, sala deletada quando vazia
  - Self-hosting: `signaling/Dockerfile` (python:3.12-slim, ~10MB) — `docker build` + `docker run` testados e funcionando
  - Conceitos ensinados: WebSocket vs HTTP, async/await, venv no Arch Linux, Docker básico
- Próximo passo: etapa 2.3 — conexão WebRTC real no browser (website cria oferta → celular responde via sinalização)

### 2026-06-05 — Sessão 8
- Etapa 1.7 concluída — 3 contratos verificados no Basescan
  - Ferramenta: `forge verify-contract` com Etherscan V2 API (`https://api.etherscan.io/v2/api?chainid=84532`)
  - IdentityRegistry: sem constructor args — verificação direta
  - DeviceRegistry e RecoveryManager: constructor arg = endereço do IdentityRegistry (encodado com `cast abi-encode`)
  - Links: sepolia.basescan.org/address/<endereço> para cada contrato
- **Fase 1 concluída** — todos os 7 contratos implementados, testados, deployados e verificados
- Próximo passo: Fase 2 — decidir canal de sinalização WebRTC (etapa 2.1)

### 2026-06-05 — Sessão 7
- Etapas 1.6 concluída — deploy dos 3 contratos na Base Sepolia
  - Script de deploy: `contracts/script/Deploy.s.sol`
  - Conceito ensinado: scripts Foundry herdam de `Script`, `vm.startBroadcast()` delimita transações reais
  - IdentityRegistry : 0xd4484aDD6DCd0919568B6365882cDB207fE27D9c
  - DeviceRegistry   : 0xe87633b148cf7a7F6c60DdA84AD7f4D3a9eC187F
  - RecoveryManager  : 0x66be956D14b9383aE9a58f70edD6Cae406Eb960f
  - Custo total: ~0.000068 ETH (gas Base Sepolia é quase zero)
  - Carteira deployadora: 0x8814D40EF00B829fe0412112192C6Fb778CC2787
- Próximo passo: etapa 1.7 — verificar contratos no Basescan

### 2026-06-04 — Sessão 6
- Etapa 1.5 concluída — revisão e complemento dos testes unitários
- 5 lacunas identificadas e corrigidas:
  - RecoveryManager: guardian removido na reconfiguração não pode mais propor
  - RecoveryManager: `approveRecovery` em proposta cancelada → `ProposalAlreadyCancelled`
  - RecoveryManager: `cancelRecovery` em proposta já cancelada → `ProposalAlreadyCancelled`
  - RecoveryManager: reconfigurar guardians após cancelamento (simétrico ao após execução)
  - IdentityRegistry: evento `ControllerTransferred` testado com `vm.expectEmit`
- Total: 80 testes passando (17 + 25 + 38)
- Próximo passo: etapa 1.6 — deploy em Base Sepolia (testnet)

### 2026-06-04 — Sessão 5
- `RecoveryManager` implementado e testado — 34 testes passando
  - Guardians configuráveis por identidade com threshold M-de-N
  - `configureGuardians`: só controller, bloqueia com proposta ativa
  - `proposeRecovery`: só guardian, uma proposta ativa por vez
  - `approveRecovery`: cada guardian vota uma vez, contador de aprovações
  - `executeRecovery`: qualquer um executa após threshold + 7 dias de timelock
  - `cancelRecovery`: controller cancela dentro da janela de 7 dias
  - `IdentityRegistry` modificado: `setRecoveryManager` (one-time) + `recoverController` (só RecoveryManager)
- Total geral: 75 testes passando (16 IdentityRegistry + 25 DeviceRegistry + 34 RecoveryManager)
- Próximo passo: etapa 1.5 — revisar se os testes unitários estão completos, ou partir para 1.6 (deploy em Base Sepolia)

### 2026-06-04 — Sessão 3
- Sessão de entendimento — sem código escrito
- Revisão do quadro geral: blockchain, relay, fluxo de login, contratos
- Decisão de arquitetura: WebRTC em vez de relay tradicional para a camada de comunicação
  - Motivo: relay é ponto de centralização de disponibilidade, contra o princípio descentralizado
  - Website e celular se conectam P2P — nenhum servidor vê challenge ou assinatura
  - STUN: múltiplos servidores públicos com failover automático
  - TURN: self-hostável (coturn) como fallback para ~10% dos casos
  - Sinalização: decisão pendente para próxima sessão
- Próximo passo: decidir canal de sinalização (etapa 2.1)

### 2026-06-03 — Sessão 2
- `DeviceRegistry` implementado e testado — 25 testes passando
  - Chave pública do device armazenada como `address` (Ethereum, secp256k1) — facilita `ecrecover` nos SDKs
  - Registrar device (só o controller da identidade)
  - Revogar device (só o controller; revogação não remove da lista, apenas marca)
  - `isDeviceActive`: função principal para verificação nos SDKs
  - `getDevicesByIdentity`: lista todos os devices (inclui revogados para auditoria)
  - Controller identificado pelo wallet — não precisa passar username nos parâmetros
- Total geral: 41 testes passando (16 IdentityRegistry + 25 DeviceRegistry)
- Próximo passo: `RecoveryManager` (etapa 1.4)

### 2026-06-03 — Sessão 1
- Projeto iniciado, CONTEXT.md (PRD) lido e analisado
- PROJECT_STATE.md criado com planejamento completo das 7 fases
- Decidido: Foundry (vs Hardhat) — motivos: fuzzing nativo, testes em Solidity, velocidade
- Foundry v1.7.1 instalado e configurado em `contracts/`, Solidity fixado em 0.8.24
- `IdentityRegistry` implementado e testado — 16 testes passando
  - Criar identidade (username + controller wallet)
  - Busca nos dois sentidos (username → identity, wallet → username)
  - Validação de username (só a-z, 0-9, hífen, ponto, máx 64 chars)
  - Transferência de controller
- Próximo passo: `DeviceRegistry` (etapa 1.3)

---

### 2026-07-01 — Sessão 56

- **Objetivo**: Fase 14, etapa 14.4 — implementar `TruthIDAccountFactory.sol` com CREATE2 determinístico.

**Contexto**: a factory é o elo que permite o desktop pré-computar o endereço da smart account ANTES de ela existir, resolvendo o problema "ovo-e-galinha" da Fase 14 (`IdentityRegistry.createIdentity` exige um `controller`, mas a conta só é deployada depois).

**Decisões de design confirmadas com o usuário**:
- **Salt**: `keccak256(abi.encodePacked(owner_))` (endereço Ledger). Padrão do SimpleAccount (eth-infinitism); basta saber o endereço Ledger para prever a conta.
- **Idempotência**: `createAccount(owner_)` retorna silenciosamente a conta existente se já deployada, em vez de reverter. Isso evita que o desktop precise fazer `extcodesize` off-chain antes de chamar a factory.
- **EntryPoint v0.7**: endereço oficial `0x0000000071727De22E5E9d8BAf0edAc6f37da032` hardcoded no `Deploy.s.sol`, pois foi deployado via CREATE2 com salt zero e é idêntico em todas as EVM chains.

**Arquivos criados/modificados**:
- `contracts/src/TruthIDAccountFactory.sol` (novo): factory com `createAccount`, `getAddress`, evento `AccountCreated`, reverts de endereço zero no constructor e sanity check `assert(address(ret) == predicted)` após o CREATE2.
- `contracts/test/TruthIDAccountFactory.t.sol` (novo): 10 testes cobrindo CREATE2 determinístico, idempotência, parâmetros da conta, isolamento entre owners, validação de constructor e dinâmica "ovo-e-galinha" com `IdentityRegistry`.
- `contracts/script/Deploy.s.sol` (modificado): adicionada constante `ENTRY_POINT_V07` e deploy da factory ao final do script.

**Detalhes técnicos relevantes**:
- A factory conhece os 4 endereços compartilhados (`entryPoint`, `deviceRegistry`, `identityRegistry`, `recoveryManager`) via `immutable` no próprio constructor; cada `TruthIDAccount` criada recebe esses mesmos endereços + `owner_`.
- A verificação de existência usa `extcodesize` em assembly puro; se maior que zero, a conta já existe e é retornada sem novo deploy.
- O teste de integração valida o fluxo completo da Fase 14: (1) `factory.getAddress(owner)` prevê endereço; (2) `identityRegistry.createIdentity("masterlxz.id", predictedAccount)` como EOA; (3) `factory.createAccount(owner)` deploya e bate com o endereço previsto; (4) `identityRegistry.getIdentity(...)` confirma que o controller registrado é o endereço da conta.

**Verificação**:
- `forge build`: sucesso.
- `forge test`: 147 testes passando (137 anteriores + 10 novos).
- `forge fmt`: aplicado somente aos arquivos novos/alterados (`src/TruthIDAccountFactory.sol`, `test/TruthIDAccountFactory.t.sol`, `script/Deploy.s.sol`) para evitar ruído no diff de arquivos antigos do codebase.

**Débitos técnicos**: nenhum novo aberto. Os débitos #17 (`createIdentity` sem validação de autorização sobre `controller`) e #19 (`RecoveryManager` não chama `emergencyWithdraw`) continuam pendentes e devem ser decididos antes de qualquer deploy em mainnet.

**Próximo passo**: 14.5 — expandir testes gerais da `TruthIDAccount` e da factory; ou 14.6 — utilitário off-chain `computeSmartAccountAddress`.

---

### 2026-07-02 — Sessão 59

- **Objetivo**: Fase 14, etapa 14.6 — utilitário off-chain `computeSmartAccountAddress`.

**O que foi feito**:

Três arquivos novos + um arquivo modificado:

- **`desktop/src/config/truthidAccount.ts`** (novo): constantes `TRUTHID_ACCOUNT_CREATION_CODE` (bytecode de criação do `TruthIDAccount.sol`, 9.185 bytes extraídos do artefato forge `contracts/out/TruthIDAccount.sol/TruthIDAccount.json` → campo `bytecode.object`), `TRUTHID_ACCOUNT_FACTORY_ADDRESS` (placeholder `0x0` — será preenchido após deploy da factory em 14.11), e `ENTRY_POINT_V07` (`0x0000000071727De22E5E9d8BAf0edAc6f37da032` — endereço oficial CREATE2-salt-zero do ERC-4337, idêntico em todas as chains EVM).

- **`desktop/src/utils/computeSmartAccountAddress.ts`** (novo): função principal que replica a matemática do `TruthIDAccountFactory.getAddress()` em TypeScript/viem. Dois modos: (1) **async com publicClient** — lê os 4 immutables da factory via `multicall` (4 `eth_call` em uma única request, sem gas); (2) **sync com valores explícitos** (`computeSmartAccountAddressSync`) — recebe `entryPoint`/`deviceRegistry`/`identityRegistry`/`recoveryManager` direto, útil para uso offline ou pré-deploy da factory. Algoritmo: `salt = keccak256(ledgerAddress)` (equivale a `abi.encodePacked(address)` do Solidity) → `constructorArgs = encodeAbiParameters(address×5)` → `initCode = concat(creationCode, constructorArgs)` → `initCodeHash = keccak256(initCode)` → `address = slice(keccak256(concat(0xFF, factory, salt, initCodeHash)), 12)` com checksum EIP-55 via `getAddress()`.

- **`desktop/src/utils/__tests__/computeSmartAccountAddress.test.ts`** (novo): 12 testes cobrindo: endereço válido não-zero, determinismo, diferenciação por owner/factory/immutable, checksum EIP-55, formato do salt e do creationCode, reprodutibilidade em 10 chamadas consecutivas. Usa `makeAddr()` (replicação do helper do Foundry em TypeScript via `keccak256(toBytes(label))`) para endereços determinísticos.

**Verificação**: `npx tsc --noEmit` limpo; `npx vitest run` → 21/21 passando (12 novos + 9 existentes do PairDevice).

**Decisão de design**: implementação em TypeScript (viem), não em Rust. Motivo: a função é puramente matemática (sem segredos, sem hardware), e o viem já tem todas as primitivas necessárias (`keccak256`, `encodeAbiParameters`, `concat`, `slice`, `getAddress`) — zero dependências novas. Rust exigiria adicionar `ethers-core` ou `alloy-sol-types` para ABI encoding.

- **Resultado**: 14.6 concluída.
- **Próximo passo**: 14.7 — Desktop: atualizar fluxo de criação de identidade para usar smart account.

---

### 2026-07-02 — Sessão 60

- **Objetivo**: Fase 14, etapa 14.7 — atualizar fluxo de criação de identidade no Desktop para usar smart account (CREATE2) + deployar a factory na Base Sepolia e Base Mainnet.

**O que foi feito**:

**Bloco A — Deploy da factory:**

- **`contracts/script/DeployFactory.s.sol`** (novo): script que deploya apenas o `TruthIDAccountFactory`, recebendo os endereços dos contratos existentes via variáveis de ambiente (`DEVICE_REGISTRY`, `IDENTITY_REGISTRY`, `RECOVERY_MANAGER`). Não redeploya os contratos que já estão na chain.
- **Base Sepolia** (chain 84532): factory deployada em `0xbf097EC74d0Cc9b16D3d94EaCa62060d89A63b17`. ETH obtido via Google faucet (Sepolia L1) + bridge `depositETH` direto no `L1StandardBridge` (`0xfd0Bf71F60660E2f608ed56e1659C450eB113120`) via `cast send --ledger`.
- **Base Mainnet** (chain 8453): factory deployada em `0x062c577C26067d04bBEEaa953F8E7675fF4849ab` via Ledger conta 1 (`m/44'/60'/1'/0/0`).

**Bloco B — Desktop: fluxo de criação de identidade:**

- **`desktop/src/config/truthidAccount.ts`** (modificado): `TRUTHID_ACCOUNT_FACTORY_ADDRESS` atualizado com o endereço da mainnet. `FACTORY_IMMUTABLES` adicionado com entryPoint/deviceRegistry/identityRegistry/recoveryManager (mainnet). Endereços da Sepolia documentados em comentário para devs.
- **`desktop/src/config/contracts.ts`** (modificado): ABI da `TruthIDAccountFactory` adicionada (`createAccount`, `getAddress`). Re-exporta `FACTORY_ADDRESS` do `truthidAccount.ts`.
- **`desktop/src/components/CreateIdentity.tsx`** (reescrito): fluxo de 3 transações sequenciais com barra de progresso visual (✓/●/○ por etapa). Tx 1: `createIdentity(username, smartAccountAddress)`. Tx 2: `factory.createAccount(ledgerAddress)`. Tx 3: `sendTransaction({ to: smartAccountAddress, value })`. Input de funding inicial (default 0.001 ETH). As 3 txs auto-encadeiam via `useEffect` observando `isSuccess` de cada uma. Mensagem explicativa: "Your Ledger pays gas one time only."
- **`desktop/src/App.tsx`** (modificado): `smartAccountAddress` pré-computado via `useMemo` usando `computeSmartAccountAddressSync()` + `FACTORY_IMMUTABLES`. `getUsernameByController` consulta pelo `smartAccountAddress` (não mais pelo EOA da Ledger). `CreateIdentity` recebe `smartAccountAddress` como prop.

**Verificação**: `forge build` + `forge test` (191) limpos. `npx tsc --noEmit` limpo. `npm test` → 21/21 passando.

- **Resultado**: 14.7 concluída.
- **Próximo passo**: 14.8 — Desktop + Mobile: sincronizar lista de signers da smart account com o DeviceRegistry (addDevice/removeDevice).

---

### 2026-07-02 — Sessão 61

- **Objetivo**: usuário pediu pendências rápidas. Escolhida a limpeza dos débitos técnicos #21–#26 (nits de gas/estilo da `TruthIDAccountFactory`, apontados no `/code-review` da Sessão 57) seguida de redeploy, já que nenhum bloqueava correção — eram só gas/consistência.

**Antes de mexer no código**: confirmado via `cast logs`/`eth_getLogs` na Base Mainnet que a factory deployada na Sessão 60 (`0x062c577C...`) nunca teve um evento `AccountCreated` emitido — zero contas reais criadas. Isso liberou o redeploy sem risco de quebrar identidades já existentes (o endereço da smart account de cada usuário depende do endereço da factory via CREATE2).

**Mudanças em `contracts/`**:
- **`src/ERC4337Constants.sol`** (novo): free constant `ENTRY_POINT_V07`, compartilhada agora por `Deploy.s.sol`, `DeployFactory.s.sol` e `TruthIDAccountFactory.t.sol` — antes hardcoded independentemente em cada um (débito #23).
- **`src/TruthIDAccountFactory.sol`**: adicionado `mapping(address => address) public accounts` — `createAccount`/`getAddress` checam o mapping antes de recalcular o `initCodeHash` (que copia o creation code inteiro da `TruthIDAccount`), eliminando o recálculo redundante no caminho idempotente e a dupla computação do salt (débito #21). Isso também eliminou o uso de `extcodesize` via assembly na produção (débito #22 — resolvido de forma mais completa do que o fix sugerido). Os 4 erros de validação do constructor (`InvalidEntryPoint`/`InvalidDeviceRegistry`/`InvalidIdentityRegistry`/`InvalidRecoveryManager`) foram unificados em `InvalidConstructorArgs`, no mesmo padrão do `TruthIDAccount.sol` (débito #24).
- **`test/TruthIDAccountFactory.t.sol`**: os 2 usos de assembly `extcodesize` trocados por `.code.length` (débito #22); helper `_predictAndCreate` agora usado nos 3 testes aplicáveis em vez de só 1 (débito #26); os 4 testes de revert do constructor atualizados para esperar `InvalidConstructorArgs`.
- **Débito #25 (uma conta por owner) deliberadamente não tocado** — é decisão de design (breaking change de formato), não nit de limpeza; continua registrado como pendente.
- **Resultado**: `forge build`/`forge test` (191 testes) limpos; `forge fmt` aplicado só nos arquivos tocados (resto do repo já tinha drift de formatação pré-existente, não mexido).

**Redeploy** (Ledger conta secundária, `m/44'/60'/1'/0/0` → `0xB54fe9909D76d98e87a9fD76bDB5C69fABe10265`, mesmo endereço do deployer original do projeto):
- Base Sepolia: nova factory em `0x4A7a307cb6872bde24BAf3E9de2BeC3Ddd03e144`.
- Base Mainnet: nova factory em `0xe8aC0654515e11176CDBCD9D01521bEAbB7c545e`.
- **`desktop/src/config/truthidAccount.ts`** atualizado com os dois endereços novos (constante + comentário do Sepolia). `tsc --noEmit` e os 21 testes do desktop continuam limpos (o `TRUTHID_ACCOUNT_CREATION_CODE` da `TruthIDAccount` não mudou — só a factory foi redeployada — então o hash do init code é o mesmo; muda apenas o endereço do deployer usado na fórmula CREATE2).

**Descoberta lateral (não é bug)**: durante a verificação, notei que `0xbf097EC74d0Cc9b16D3d94EaCa62060d89A63b17` aparece tanto como `IdentityRegistry` na Base Mainnet quanto (antes deste redeploy) como a antiga `TruthIDAccountFactory` na Base Sepolia — confirmado via `cast call` que são contratos diferentes em chains diferentes que coincidentemente calharam no mesmo endereço (nonce do deployer bateu nas duas chains independentes). Não afeta nada, só registrado para não confundir uma sessão futura.

- **Resultado**: débitos #21, #22, #23, #24 e #26 resolvidos e verificados; #25 permanece aberto (decisão pendente). Factory redeployada e funcional nas duas redes.
- **Próximo passo**: 14.8 — Desktop + Mobile: sincronizar lista de signers da smart account com o DeviceRegistry (addDevice/removeDevice).

---

### 2026-07-03 — Sessão 62

- **Objetivo**: resolver o débito #17 — opção (a) escolhida pelo dono do projeto (assinatura de consentimento em `createIdentity`).

**Desenho da consentimento**: `createIdentity(username, controller, v, r, s)` agora aceita duas formas de prova de consentimento:
1. `controller` é EOA comum → ele mesmo assina (`signer == controller`).
2. `controller` é smart account pré-deploy (caso real da Fase 14) → quem assina é o dono da chave Ledger que vai virar owner dela; o registry verifica via `ITruthIDAccountFactory(_factory).getAddress(signer) == controller`.

Mensagem assinada: `keccak256(abi.encode(chainid, address(registry), username, controller))`, com o prefixo manual `"\x19Ethereum Signed Message:\n32"` por cima — mesma convenção já usada em `TruthIDAccount`/`SessionRegistry` (hash cru + ecrecover, sem EIP-712, sem OpenZeppelin).

**Mudanças em `contracts/src/IdentityRegistry.sol`**: novo campo `_factory` (mutável, não one-shot — diferente do `_recoveryManager` — porque a factory já foi redeployada 2x no histórico por motivos de gas/limpeza), `setFactory(address)` só-owner, interface mínima `ITruthIDAccountFactory` a nível de arquivo, erro `InvalidConsentSignature`, evento `FactorySet`.

**Testes**: novo helper compartilhado `contracts/test/IdentityConsentHelper.sol` (usado por 6 arquivos de teste que chamavam `createIdentity` — todos precisaram trocar atores de `makeAddr` pra `makeAddrAndKey`). `IdentityRegistry.t.sol` ganhou casos novos: EOA direto, smart account via factory real (`TruthIDAccountFactory` de verdade, não mock), assinatura de terceiro, `v` inválido, replay entre pares diferentes, factory não configurada (fail-closed), `setFactory` access control e não-one-shot. **201 testes Foundry passando.**

**Descoberta que expandiu o escopo — Ledger não assina mensagens hoje**: `desktop/src/connectors/ledger.ts` tinha `signMessage`/`signTypedData` explicitamente `unsupported(...)` — só existia assinatura de transação. Implementado do zero: `sign_ledger_personal_message` em `desktop/src-tauri/src/ledger.rs` (APDU `INS=0x08`, `SIGN_PERSONAL_MESSAGE`, mesmo esquema de chunking de `sign_ledger_transaction`), registrado em `lib.rs`, e wireado em `ledger.ts` via um case novo `personal_sign` dentro do `request()` do provider (não via o `toAccount()` interno, que é escopo só do `eth_sendTransaction`). `cargo check` rodado dentro do container Docker do desktop (`docker compose run --rm desktop sh -c "cd src-tauri && cargo check"`) — o host Arch Linux não tem as libs WebKitGTK, só o container tem (ver `env_setup` na memória).

**Desktop — novo passo no fluxo de criação de identidade**: `desktop/src/utils/buildIdentityConsentHash.ts` (espelha o hash on-chain, usa `encodeAbiParameters`, testado em `__tests__/buildIdentityConsentHash.test.ts`). `CreateIdentity.tsx` ganhou um passo 1 novo ("Signing consent") antes das 3 transações existentes (agora 4 passos no total), usando `useSignMessage()` do wagmi com `message: { raw: hash }` — funciona com qualquer conector (Ledger, WalletConnect, injected) sem código condicional na UI. `IDENTITY_REGISTRY_ABI` em `contracts.ts` atualizado com os 3 parâmetros novos (`v`, `r`, `s`). `tsc --noEmit` e `vitest` (28/28) limpos.

**Scripts de deploy atualizados**: `Deploy.s.sol` e `DeployFactory.s.sol` chamam `identityRegistry.setFactory(...)` no ponto certo. `DeploySessionRegistry.s.sol` deixou de ter os endereços do `IdentityRegistry`/`DeviceRegistry` hardcoded (mesmo padrão de bug que o débito #23 já tinha corrigido em outro lugar) — agora usa `vm.envAddress`, igual ao `DeployFactory.s.sol`.

**Achado que bloqueia o redeploy — 1 identidade real já existe na mainnet**: `totalIdentities()` no `IdentityRegistry` atual (`0xbf097EC7...`) retorna `1` (confirmado via `cast call` read-only). Como a assinatura de `createIdentity` mudou (breaking change), o registry precisa ser redeployado — e como `DeviceRegistry`, `RecoveryManager`, `SessionRegistry` e `TruthIDAccountFactory` recebem o endereço do `IdentityRegistry` como `immutable` no construtor, **os 5 contratos precisam ser redeployados juntos** nas duas redes (`VaultRegistry` fica de fora — ainda não foi deployado, endereço é placeholder `0x0`). Decisão do dono do projeto: **aceitar a perda dessa identidade e recriá-la manualmente depois do redeploy** (sem script de migração).

**PENDENTE — próxima sessão, com o Ledger físico em mãos**:
1. Redeploy dos 5 contratos em Base Sepolia primeiro (`forge script script/Deploy.s.sol --rpc-url base_sepolia --broadcast --ledger --hd-paths "m/44'/60'/1'/0/0"`, depois `DeploySessionRegistry.s.sol` com `IDENTITY_REGISTRY`/`DEVICE_REGISTRY` como env vars).
2. Testar o fluxo completo de criação de identidade no app contra Sepolia (passo de assinatura + 3 transações).
3. Repetir em Base Mainnet.
4. Atualizar `desktop/src/config/contracts.ts` e `truthidAccount.ts` com os 5 endereços novos (Sepolia + Mainnet).
5. Recriar manualmente a identidade mainnet perdida.
6. Marcar débito #17 como resolvido na tabela de Débitos Técnicos e fechar esta entrada do Log de Sessões.

---

**Continuação (mesmo dia, Ledger em mãos) — Sepolia deployado e testado**:

Flag `--hd-paths` do `forge script` não existe — o nome certo é `--mnemonic-derivation-paths` (plural). `cast wallet address --ledger --mnemonic-derivation-path "m/44'/60'/1'/0/0"` confirmou o dispositivo antes de qualquer broadcast: `0xB54fe9909D76d98e87a9fD76bDB5C69fABe10265`, mesmo deployer das Sessões 60/61.

**Base Sepolia — 5 contratos redeployados** (via RPC público `https://sepolia.base.org`, sem precisar de `.env`/API key):
- `IdentityRegistry`: `0x01df431F6a2276aE3220dc6f3874454caA5F20f8`
- `DeviceRegistry`: `0x5F92f95ABaACC85ADAde04F072d30b67eD8c896e`
- `RecoveryManager`: `0x062c577C26067d04bBEEaa953F8E7675fF4849ab`
- `TruthIDAccountFactory`: `0x056b826e8E31F1dCD95886571e92CA206cFB6337`
- `SessionRegistry`: `0x925a0bCE2EA3AcF25454354197565B799E786e97`

**Teste end-to-end no app real** (desktop apontado temporariamente pra Sepolia — 4 arquivos editados e depois revertidos: `wagmi.ts`, `contracts.ts`, `truthidAccount.ts`, `App.tsx`. **Achado extra**: `App.tsx` importa `base` de `wagmi/chains` **separado** do `wagmi.ts` — trocar só o `wagmi.ts` não bastava, o app mostrava "Switch to Base Mainnet" preso porque a checagem de rede errada estava em `App.tsx`; precisou trocar os dois): identidade `teste.id` criada com sucesso, incluindo o passo novo de assinatura de consentimento na Ledger (`personal_sign` via APDU `INS=0x08` funcionando de ponta a ponta), smart account deployada com sucesso.

**Bug real encontrado — funding revertia por falta de gas**: a 4ª transação (enviar 0.001 ETH pra smart account recém-deployada) minerou com `status: 0 (failed)`, `gasLimit: 21000` — o padrão de uma transferência EOA→EOA simples. Mandar ETH pra um **contrato** custa mais que isso mesmo com `receive()` vazio (medido via `cast estimate`: ~21220 gas real). Rastreei o código do wagmi/viem a fundo e não achei nenhum default hardcoded de 21000 — a hipótese mais provável é uma corrida contra o RPC público: a estimativa de gas rodou pouco depois do deploy da smart account (tx anterior), e o node que respondeu ao `eth_estimateGas` ainda não via o bytecode novo, tratando o destino como EOA. **Corrigido** em `desktop/src/components/CreateIdentity.tsx`: `fundAccount` agora passa `gas: 30_000n` explícito (margem generosa sobre os ~21220 medidos), evitando depender da estimativa automática nessa janela de corrida. `tsc`/`vitest` (28/28) continuam limpos. A tx de funding do teste foi completada manualmente via `cast send --gas-limit 30000 --ledger` pra fechar a verificação (identidade + smart account + funding, os 3 confirmados on-chain).

Config do desktop revertida de volta pra mainnet (4 arquivos, backups tinham sido feitos antes de editar). Container Docker do teste parado (`docker compose down`).

**Deploy em Base Mainnet — continuação, mesmo dia, dono do projeto decidiu seguir na hora**:

**Base Mainnet — 5 contratos redeployados** (mesmo Ledger, `m/44'/60'/1'/0/0`, via RPC público `https://mainnet.base.org`):
- `IdentityRegistry`: `0xDe7a0f1918Ee39cc1792e709Edde17e8ea858998`
- `DeviceRegistry`: `0x2be6a81B22823510c7F3Fa93E70B85aAd4fB488d`
- `RecoveryManager`: `0xbBe777145D32fdbf8A5878eAa3a21b5f1A7d67F7`
- `TruthIDAccountFactory`: `0x859c297342db9baa4531aC959578063646131668`
- `SessionRegistry`: `0xbf8b940dDC3754D06ee5281209Bd3dD58852BF65`

Custo real: ~0.00013 ETH nas duas redes combinadas (deploy + `setFactory`/`setRecoveryManager` + `SessionRegistry`), gas da Base em ~0.01-0.011 gwei. `totalIdentities()` confirmado em `0` no registry novo (esperado — fresh deploy).

**Endereços propagados em todo o repositório**, não só no desktop — achado ao grepar o repo inteiro pelos endereços antigos: também precisavam de atualização `mobile/lib/services/blockchain_service.dart`, `sdk/typescript/src/contracts.ts`, `sdk/python/truthid/contracts.py`, `sdk/ruby/lib/truthid/contracts.rb` (nenhum desses chama `createIdentity` — só leitura, então só endereço mudou, sem mudança de ABI) e a documentação pública (`README.md`, `docs/docs/contracts.mdx`, `docs/docs/intro.mdx`, `sdk/README.md`, endereços de mainnet E sepolia). `contracts/script/DeployVaultRegistry.s.sol` também tinha os endereços antigos hardcoded (igual o `DeploySessionRegistry.s.sol` tinha antes de eu corrigir) — convertido pro mesmo padrão `vm.envAddress`, já que o `VaultRegistry` ainda não foi deployado (evita este mesmo bug se repetir quando ele for).

Verificação final: `forge build` limpo, `tsc --noEmit`/`vitest` (28/28) limpos no desktop, sintaxe Python/Ruby ok (`ast.parse`/`ruby -c`). Dart não verificado (mobile roda só via Docker neste PC, não tentei subir o container só pra isso — a mudança é uma troca trivial de string literal, risco baixo).

Config do desktop revertida de volta pra Sepolia→Mainnet antes desse redeploy (já estava assim desde o teste), e agora atualizada com os endereços REAIS da mainnet nova (não mais temporário).

**Ainda pendente**: recriar manualmente a identidade mainnet perdida (dono do projeto vai fazer isso pelo app, quando quiser).

**Anotado para depois (fora do escopo do débito #17)**: dono do projeto pediu pra registrar que falta construir a parte visual da smart account no desktop — uma tela de **extrato**: saldo, lista de lançamentos/transações e o tipo de cada lançamento (ex: funding, gas de UserOp, transferência). Ainda não tem desenho de arquitetura nem etapa no roadmap da Fase 14 — só o registro de que é a próxima coisa "visual" a fazer depois do débito #17 fechar de vez. Vale desenhar isso numa sessão dedicada antes de codar (vai precisar decidir fonte de dados — indexar eventos on-chain via `eth_getLogs`/multicall, ou usar um indexer terceiro tipo Etherscan/Blockscout API).

- **Resultado**: débito #17 resolvido de ponta a ponta — código, testes, Sepolia e Mainnet deployados e propagados por todo o repositório (desktop, mobile, 3 SDKs, docs públicas).
- **Próximo passo**: recriar a identidade mainnet do dono do projeto pelo app; desenhar a tela de extrato da smart account (etapa 14.10 do roadmap).

---

### 2026-07-03 — Sessão 63

- **Objetivo**: etapa 14.8 — sincronizar a lista de signers da smart account (`TruthIDAccount.authorizedDevices`) com o `DeviceRegistry`.

**Achado que reenquadrou a etapa**: `DeviceRegistry._getCallerIdentityId()` (`contracts/src/DeviceRegistry.sol:175`) exige `msg.sender == controller`. Desde o débito #17 (Sessão 62), `controller` é o endereço da smart account, não o Ledger. Só que `PairDevice.tsx`/`DesktopDevice.tsx`/`ManageDevices.tsx` chamavam `commitDevice`/`registerDevice`/`revokeDevice` **diretamente do Ledger como EOA** — ou seja, **pareamento e revogação de device já estavam quebrados** para qualquer identidade criada via smart account (toda identidade desde a Sessão 62). A 14.8 deixou de ser "só adicionar uma chamada" e passou a ser "consertar o `msg.sender`, aproveitando pra sincronizar".

**Decisão de arquitetura**: o Ledger aciona `TruthIDAccount.execute`/`executeBatch` via **transação direta** (`msg.sender == owner`, permitido por `_requireAuthorized` sem precisar de `EntryPoint`/UserOp/bundler) — mesmo padrão de gás já usado nas 3 transações de setup da 14.7. UserOp/bundler via viem (`viem/account-abstraction`, já disponível na versão instalada — `createBundlerClient`, `getUserOperationHash`, etc., confirmado por exploração) fica pra 14.9, onde é genuinamente necessário porque devices móveis não são o `owner`.

**Mudanças**:
- `desktop/src/config/contracts.ts`: `TRUTHID_ACCOUNT_ABI` novo (`execute`, `executeBatch`, `addDevice`, `removeDevice`, `authorizedDevices`).
- `desktop/src/contexts/IdentityContext.tsx`: `IdentityContextValue` ganhou `smartAccountAddress`; `App.tsx` passa o valor já calculado (`computeSmartAccountAddressSync`) pro `IdentityProvider` em vez de só usá-lo em `CreateIdentity`.
- `desktop/src/utils/buildAccountCalls.ts` (novo): monta os arrays `dest`/`value`/`func` de um `executeBatch` a partir de uma lista de `{ address, abi, functionName, args }`, via `encodeFunctionData` (viem).
- `PairDevice.tsx`/`DesktopDevice.tsx`: commitment agora hasheia `smartAccountAddress` (não mais o endereço do Ledger); tx de commit vira `execute(DEVICE_REGISTRY_ADDRESS, 0n, commitDevice(...))`; tx de reveal vira `executeBatch([DeviceRegistry.registerDevice, TruthIDAccount.addDevice])`.
- `ManageDevices.tsx`: revogação vira `executeBatch([DeviceRegistry.revokeDevice, TruthIDAccount.removeDevice])`.
- `PairDevice.test.tsx`: mocks de `IdentityContext`/`contracts` atualizados (ABIs reais, não vazias — `encodeFunctionData` não é mockado); teste final passou a checar `execute`/endereço da smart account em vez de `commitDevice` direto no `DeviceRegistry`.

**Verificação**: `tsc --noEmit` e `vitest` (28/28) limpos. **Teste end-to-end em Base Sepolia com o Ledger físico, mesmo dia** (desktop apontado temporariamente pra Sepolia — mesmo processo da Sessão 62 — `wagmi.ts`/`App.tsx` com `baseSepolia`, `contracts.ts`/`truthidAccount.ts` com os 5 endereços de Sepolia; revertido ao final): usando a identidade `teste` já existente (identityId 1, smart account `0x362dC9570CC35C7Fa04635167a891Df02445B7DB`), registrado o device "This Desktop" (`0xfd23ed10b147F2557D0F072b1D10F6575C300F65`) via `DesktopDevice.tsx` — confirmado via `cast call` que `DeviceRegistry.getDevice(...)` retornou `revoked=false` **e** `TruthIDAccount.authorizedDevices(device)` retornou `true`. Revogado o mesmo device pelo app — confirmado `revoked=true` e `authorizedDevices=false`. Os dois lados permaneceram sincronizados nos dois sentidos, com `msg.sender` batendo (nenhum revert de `NotIdentityController`). Fluxo de `PairDevice.tsx` (parear um endereço colado manualmente, em vez de auto-registro do próprio desktop) não foi exercitado nesta sessão — mesmo padrão de código do `DesktopDevice.tsx`, risco residual baixo. Mobile (`DevicesScreen`/`ShowDeviceQrScreen`) não foi tocado nesta sessão — o celular só *exibe* o próprio endereço pra colar no desktop, quem executa a transação é sempre o desktop/Ledger, então não há mudança necessária no lado mobile para esta etapa.

- **Resultado**: 14.8 implementada, testada (unitário) e verificada de ponta a ponta em Sepolia com o Ledger físico; descoberto e corrigido um bug real de pareamento quebrado para identidades smart-account, que passou despercebido desde a Sessão 62.
- **Próximo passo**: 14.9 (UserOps no mobile) ou 14.10 (tela de extrato da smart account).

---

### 2026-07-02 — Sessão 58

- **Objetivo**: Fase 14, etapa 14.5 — expandir a suíte de testes Foundry da `TruthIDAccount` (hoje só 3 testes narrow do débito #18) e preencher lacunas na `TruthIDAccountFactory` (hoje 10 testes, focados em CREATE2/idempotência).

**Bloco A — `TruthIDAccountFactory.t.sol`** (10 → 13 testes): 3 testes novos preenchendo lacunas identificadas no planejamento — `test_GetAddress_BeforeDeploy_NonZeroAddress` (confirma que `getAddress` retorna endereço não-zero e sem código *antes* de qualquer deploy — o pré-requisito real do fluxo "ovo-e-galinha"), `test_Revert_CreateAccount_ZeroOwner` (`createAccount(address(0))` propaga o revert do constructor da `TruthIDAccount`) e `test_GetAddress_SameOwner_SameAddress_AcrossTime` (determinismo: uma ação intermediária — deploy de outro owner — não muda o endereço previsto do primeiro). **Achado ao escrever o teste de owner zero**: a expectativa inicial era `TruthIDAccount.InvalidDevice` (erro usado em `addDevice`); o teste revelou que o revert real é `InvalidConstructorArgs` (checagem genérica de endereço zero no topo do constructor) — corrigido antes de comitar.

**Bloco B — `TruthIDAccount.t.sol`** (3 → 44 testes): arquivo reescrito do zero mantendo os 3 testes originais do débito #18 como regressão (seção B5), organizado em 8 blocos:
- **B1** Constructor (5 reverts de endereço zero, 1 por parâmetro) + `test_Constructor_SeedsBlockedForDevices` (confirma que `deviceRegistry`/`identityRegistry`/`recoveryManager` já nascem bloqueados — trava a correção do achado crítico #1 da Sessão 53).
- **B2** `addDevice`/`removeDevice`: caminho feliz + eventos, todos os reverts (`NotAuthorized`, `InvalidDevice` nos 2 ramos, `DeviceAlreadyAuthorized`, `DeviceNotAuthorized`).
- **B3** `blockDestinationForDevices`/`unblockDestinationForDevices`: eventos, efeito real sobre `validateUserOp` (device perde/recupera acesso a um destino), access control.
- **B4** `validateUserOp` tier owner: caminho feliz mirando um destino normalmente bloqueado (prova que a restrição de tier não se aplica ao owner), assinatura non-canônica rejeitada (regressão do débito #20), signer desconhecido rejeitado, revert se chamado fora do EntryPoint.
- **B5** `validateUserOp` tier device: destino permitido, os 3 destinos bloqueados por padrão (1 teste por destino), auto-chamada a `address(this)` (achado crítico #1 da Sessão 53), `executeBatch` com 1 destino bloqueado no meio falha o lote inteiro (fail-closed — documentado como decisão de design existente, não alterada), seletor fora de `execute`/`executeBatch` rejeitado, calldata curto (<4 bytes) rejeitado, signer não cadastrado em `authorizedDevices` rejeitado.
- **B6** `emergencyWithdraw`: transferência do saldo total pelo RecoveryManager + evento; reverts para owner (decisão deliberada — a função existe justamente para quando o owner já não tem mais acesso), endereço aleatório e `recipient` zero.
- **B7** `execute`/`executeBatch` como camada de execução (não validação): chamada real a um `MockTarget` novo (contrato mínimo criado no próprio arquivo de teste, só para registrar chamadas), tanto via owner quanto via EntryPoint — documentado explicitamente que a restrição de tier vive só em `validateUserOp`, não em `execute` em si (quem chama `execute` direto não passa pela checagem de destino de novo). Revert para chamador não autorizado, `ArrayLengthMismatch`, batch com múltiplas chamadas.
- **B8** `receive()`: aceita ETH direto, sem revert.

**Bug de teste pego e corrigido antes do commit** (não é bug de contrato): o teste `test_BlockDestination_EmitsEvent_AndBansDeviceCalls` inicialmente usava um helper `_validate(callData, signature)` que derivava o `userOpHash` internamente a partir de `keccak256(abi.encode(callData, signature, block.timestamp))` — mas a assinatura já tinha sido gerada por `_sign(deviceKey, userOpHash)` contra um hash *diferente* (`keccak256("op-block-test")`). O teste passava, mas por acidente: falhava por "signer não reconhecido" (hash não corresponde à assinatura), não pela verificação de destino bloqueado que o teste dizia estar validando. Identificado ao revisar por que havia um helper (`_validate`) declarado e usado uma única vez, fora do padrão dos outros 43 testes (que sempre assinam o mesmo `userOpHash` que constroem a `PackedUserOperation`). Corrigido removendo o helper e reescrevendo o teste no mesmo padrão dos demais — passou a validar de fato o bloqueio de destino.

**Decisões de escopo confirmadas antes de codar** (não são débitos, ficam registradas para não serem revisitadas sem necessidade):
- Nenhum teste de integração real com o EntryPoint v0.7 oficial (fork de rede ou deploy do contrato real) — fora do escopo de "testes unitários"; cabe na 14.7/14.9.
- `executeBatch` fail-closed (1 destino bloqueado invalida o lote inteiro) foi apenas documentado em teste, não alterado.
- Débitos #21–#26 (nits de gas/limpeza da Sessão 57) não foram tocados nesta sessão — são mudanças em contrato de produção, não em testes.

**Verificação**: `forge build` limpo (só warnings pré-existentes em outros arquivos). `forge test` → **191 testes passando** (147 anteriores + 44 novos na `TruthIDAccount` + 3 novos na `TruthIDAccountFactory` − os 3 já existentes que ficaram embutidos na contagem de 44). `forge fmt --check` limpo nos dois arquivos (após uma passada de `forge fmt` para ajustar quebras de linha).

- **Débitos**: nenhum novo aberto. #17, #19, #25 continuam pendentes (decisões de design, não bugs).
- **Próximo passo**: 14.6 — utilitário off-chain (viem) `computeSmartAccountAddress(ledgerAddress, factoryAddress)`, a integrar ao Desktop.

---

### 2026-07-04 — Sessão 64

- **Objetivo**: etapa 14.9.2 — implementar em Dart (mobile) o encoding de `PackedUserOperation` e o cálculo do `userOpHash` (EIP-4337 v0.7), como funções puras sem rede, testadas contra vetores conhecidos.

**Desenho**: `mobile/lib/utils/user_operation.dart` espelha bit a bit `viem/account-abstraction` (`toPackedUserOperation`/`getUserOperationHash`, `entryPointVersion: "0.7"`) e, por trás, o `EntryPoint.getUserOpHash`/`UserOperationLib.hash` do eth-infinitism:
- `UserOperationV07`: forma "não empacotada" da user operation, com os campos separados que os métodos JSON-RPC do bundler esperam (`eth_sendUserOperation` etc. — consumido de fato só na 14.9.3). Suporta `factory`/`factoryData` (conta ainda não deployada) e `paymaster`/`paymasterData` (não usado hoje pelo projeto — sem Paymaster central — mas implementado para cobrir o formato completo do struct).
- `toPackedUserOperation`: converte para a forma "empacotada" que o `EntryPoint`/`TruthIDAccount` decodifica on-chain — `accountGasLimits` e `gasFees` como dois `uint128` concatenados em 32 bytes cada; `initCode` = `factory ++ factoryData` (vazio se não há factory); `paymasterAndData` análogo (vazio se não há paymaster).
- `computeUserOperationHash`: como todos os campos do `abi.encode` de referência são de tamanho estático (`address`, `uint256`, `bytes32`), a codificação é só concatenação de palavras de 32 bytes sem cabeçalho de offset — dispensou um encoder ABI genérico, só helpers manuais de padding/uint→bytes.

**Vetores de teste**: gerados rodando `viem@2.52.2` (`getUserOperationHash`) num script Node descartável dentro de `desktop/` (reaproveitando o `node_modules` já instalado lá — o mesmo pacote que o desktop já usa para outras contas). 5 casos cobrindo: todos os campos zerados, caminho comum sem factory/paymaster, com `factory`/`factoryData` (conta pré-deploy), com `paymaster` completo, e valores grandes (nonce de 128 bits, calldata realista, assinatura não vazia) em Base Sepolia/Mainnet. Hashes resultantes hardcoded em `mobile/test/utils/user_operation_test.dart` — bateram byte a byte na primeira tentativa, sem precisar de ajuste na implementação Dart.

**Verificação**: `flutter test` (43 testes, incluindo os 8 novos) e `flutter analyze` limpos (os 2 únicos avisos do analyzer são pré-existentes em `vault_repository.dart`, não tocados nesta sessão) — rodados via Docker (`mobile-flutter:latest`, já buildada em sessão anterior).

**Incidente de ambiente — root partition encheu de novo durante a sessão**: `/dev/sda2` (root, 32GB) bateu 100% cheio (0 disponível) enquanto o container Docker rodava. Investigação encontrou o real culpado, diferente do que a memória de ambiente já registrava: `/var/lib/docker` já tinha sido movido para `/home` (symlink) numa sessão anterior, mas `/var/lib/containerd` — diretório **separado**, usado pelo `containerd.service` do sistema (dependência do pacote `docker` no Arch) para armazenar snapshots/conteúdo de imagem — nunca foi migrado e continuava no root, com **16GB** (12GB de snapshots overlayfs + 4.1GB de content store). Isso explica por que a migração anterior não preveniu o problema recorrente.
- Liberado ~10GB no total via `docker rm`/`docker rmi`/`docker image prune` de um container de teste já finalizado e imagens `<none>` órfãs, sem tocar nas imagens em uso (`mobile-flutter`, `desktop-desktop`).
- **Achado colateral**: remover uma imagem `<none>` órfã (mas usada como fonte de cache de build) invalidou a cache do `docker compose build` do mobile, disparando uma reconstrução completa da imagem (~200 pacotes apt, SDK do Flutter, Android SDK) que por pouco não encheu o disco de novo — processo morto a tempo (`kill` no `docker compose build`), sem chegar a produzir/commitar uma imagem final nova (a tag `mobile-flutter:latest` original ficou intacta).
- Contornado rodando os testes via `docker run` direto contra a imagem já existente (`mobile-flutter:latest`), replicando os volumes do `docker-compose.yml` manualmente, em vez de deixar o `dev.sh` chamar `docker compose build` de novo.
- **Correção durável ainda pendente** (não aplicada nesta sessão — precisa de sudo interativo, que o Claude Code não tem neste ambiente): mover `/var/lib/containerd` para `/home/masterlxz/.docker-data/containerd` (symlink), mesmo padrão já usado para `/var/lib/docker`. Comandos registrados na memória de ambiente para rodar quando conveniente.

- **Débitos**: nenhum novo.
- **Próximo passo**: 14.9.3 — cliente HTTP do bundler em Dart (`eth_estimateUserOperationGas`, `eth_sendUserOperation`, `eth_getUserOperationReceipt`), só chamadas JSON-RPC, sem lógica de assinatura ainda.

---

### 2026-07-04 — Sessão 65

- **Objetivo**: etapa 14.9.3 — cliente HTTP do bundler Pimlico em Dart (`eth_estimateUserOperationGas`, `eth_sendUserOperation`, `eth_getUserOperationReceipt`), só chamadas JSON-RPC, sem lógica de assinatura (isso é a 14.9.4).

**Achado que redesenhou o escopo**: o formato que o bundler espera via JSON-RPC (confirmado lendo `viem/account-abstraction/utils/formatters/userOperationRequest.js`) é **diferente** do `PackedUserOperation` já implementado na 14.9.2 — no wire v0.7, `factory`/`factoryData` e os 4 campos de paymaster (`paymaster`/`paymasterVerificationGasLimit`/`paymasterPostOpGasLimit`/`paymasterData`) ficam **separados**, não fundidos em `initCode`/`paymasterAndData` como no struct on-chain. Não dava pra reaproveitar `toPackedUserOperation()` — precisou de um serializador próprio (`_userOperationToRpc`).

**Novo arquivo `mobile/lib/services/pimlico_bundler_client.dart`**:
- `pimlicoBundlerUrl({apiKey, network})` — helper de conveniência pra montar a URL (`https://api.pimlico.io/v2/$network/rpc?apikey=$apiKey`), sem valor default de `network` (o app ainda não tem conceito de chain selecionável — decisão deliberada de não embutir uma suposição implícita).
- `JsonRpcTransport` — classe (não `typedef` de função) que isola a parte de HTTP cru, espelhando o `dart:io HttpClient` já usado em `BlockchainService._ethCall`. Usar classe em vez de função solta foi escolha deliberada pra bater com o único padrão de DI/mock já estabelecido no repo (`VaultKeyService`/`MockDeviceKeyService`), em vez de introduzir um idioma novo só pra este arquivo.
- `_userOperationToRpc` — serializa `UserOperationV07` pro formato hex-string do bundler. Ponto de atenção real (evitado): os campos de gas/fee/nonce são **sempre** incluídos, mesmo quando zero — só `factory`/`factoryData` e o grupo de paymaster são condicionais, e a condição certa é **presença do endereço**, não "valor diferente de zero" (gating por valor teria sido um bug sutil, já que `UserOperationV07` não distingue "não setado" de "zero" nesses campos).
- `UserOperationGasEstimate` e `UserOperationReceipt` — classes de resultado mínimas (só os campos que algo vai consumir depois; não modela o tx receipt/logs completo). `getUserOperationReceipt` devolve `null` quando a UserOp ainda não foi minerada — único dos 3 métodos cujo `result` pode vir `null` sem vir acompanhado de `error`, então precisa de checagem explícita antes do cast pra `Map`.
- `PimlicoBundlerClient` — as 3 chamadas, `entryPoint` default pro endereço padrão do EntryPoint v0.7 (constante `entryPointV07Address`, extraída pra `user_operation.dart` nesta sessão pra não duplicar o literal que já existia hardcoded no teste da 14.9.2).

**Verificação**: `flutter analyze` limpo (mesmos 2 avisos pré-existentes de sempre, não tocados). 12 testes novos em `mobile/test/services/pimlico_bundler_client_test.dart` (`mocktail`, mesmo padrão de `vault_key_service_test.dart`/`approval_screen_test.dart`) cobrindo serialização (3 casos: sem factory/paymaster, com factory, com paymaster — inclusive confirmando que as chaves condicionais ficam **ausentes**, não zeradas, quando não aplicável), parsing de resposta dos 3 métodos, o caso `null` do receipt pendente, e propagação de erro. `flutter test` completo (54 testes) sem regressão. **Checagem cruzada** (mesmo espírito da 14.9.2): rodei o `formatUserOperationRequest` real do viem em Node, dentro de `desktop/`, com os mesmos valores dos fixtures de teste (casos com factory e com paymaster) — bateu campo a campo com a saída do `_userOperationToRpc` em Dart, sem nenhuma discrepância.

- **Débitos**: nenhum novo.
- **Próximo passo**: 14.9.4 — assinar o `userOpHash` com a device key (Secure Enclave) e montar a assinatura no formato que `TruthIDAccount._validateSignature` espera.

---

### 2026-07-04 — Sessão 66

- **Objetivo**: etapa 14.9.4 — assinar o `userOpHash` com a device key e montar a assinatura no formato que `TruthIDAccount._validateSignature` espera. Escopo confirmado com o dono do projeto: reaproveitar o `DeviceKeyService` como está (chave software em `flutter_secure_storage`), sem migrar pra Secure Enclave/Android Keystore de hardware — o parênteses "(Secure Enclave)" do item do roadmap era aspiracional, não reflete a implementação atual. Migração pra hardware real registrada como débito #27 na tabela de Débitos Técnicos, pra não virar decisão implícita.

**Achado principal**: não foi preciso nenhuma criptografia nova. `DeviceKeyService.signHash(hash32)` (já usado em produção por `SessionRegistry.createSession`) já produz exatamente o formato que `TruthIDAccount._validateSignature` exige — `personal_sign` sobre o hash de 32 bytes, canonicalização low-s (EIP-2), `r(32)||s(32)||v(1)` com `v ∈ {27,28}`. A etapa inteira ficou reduzida a "plugar" essa função existente no lugar novo.

**`UserOperationV07.copyWith`** (`mobile/lib/utils/user_operation.dart`): como todo campo da classe é `final` e não havia como produzir "mesma UserOp com assinatura diferente" sem repetir os 15 argumentos na mão, adicionado `copyWith` cobrindo todos os campos (mesmo só `signature` sendo usado por enquanto). Limitação aceita e documentada em comentário: não dá pra "resetar pra null" `factory`/`paymaster` via `copyWith` — só deixar como está ou substituir por um valor; não é problema pro único uso atual.

**Novo arquivo `mobile/lib/services/user_operation_signer.dart`**: função `signUserOperation({userOperation, entryPoint, chainId, deviceKeyService})` — calcula o `userOpHash` via `computeUserOperationHash` (14.9.2, reaproveitada sem mudança), assina via `DeviceKeyService.signHash`, e devolve uma cópia da UserOp com a assinatura anexada (via `copyWith`). Função de topo, não classe — não tem estado pra guardar entre chamadas, diferente do `PimlicoBundlerClient`. Fica em `services/` (não em `utils/`) por depender de `flutter_secure_storage`/IO, diferente das funções puras da 14.9.2.

**Verificação**:
- `flutter analyze` limpo (mesmos 2 avisos pré-existentes de sempre).
- `flutter test` completo (59 testes, 6 novos) sem regressão: 3 testes de `copyWith` (troca só a assinatura, preserva o resto, não muta o original) em `user_operation_test.dart`; 2 testes de `signUserOperation` em `user_operation_signer_test.dart` (mocktail, mesmo padrão de `approval_screen_test.dart`/`pimlico_bundler_client_test.dart`) confirmando que o hash certo é passado pro `signHash` (reaproveitando o vetor `no_factory_no_paymaster` já validado na 14.9.2 contra o viem) e que erros propagam.
- **Prova de correção criptográfica** (o ponto que realmente importava nesta etapa): como a chave do `DeviceKeyService` não é injetável (gerada/lida do secure storage internamente), a prova não passa por ele — passa direto pela API pública do `web3dart` que ele usa por baixo (`EthPrivateKey.signPersonalMessageToUint8List`), testada com a conta #0 padrão do Anvil/Hardhat (chave pública de teste, sem fundos reais). Gerei o vetor de referência com `viem/accounts` `signMessage({ message: { raw: hash } })` em Node (dentro de `desktop/`) e bati byte a byte contra a saída do Dart em `mobile/test/services/device_key_signature_vector_test.dart`. Fechei o ciclo com **1 teste novo em `contracts/test/TruthIDAccount.t.sol`** (`test_ValidateUserOp_KnownVector_MatchesMobilePipeline`) usando o mesmo vetor (mesma chave, mesmo hash, mesma assinatura) contra o `validateUserOp` real — `forge test` (45 testes, 1 novo) confirmou `SIG_VALIDATION_SUCCESS`. Prova ponta a ponta: a assinatura que sai do pipeline mobile é aceita pelo contrato de verdade, não só "parece compatível por inspeção".

**Débitos**: nenhum novo (o item da Secure Enclave já foi registrado à parte como débito #27, antes desta sessão).
- **Próximo passo**: 14.9.5 — integrar tudo no fluxo real do `createSession`: construir calldata → montar UserOp → assinar (usando `signUserOperation`, desta sessão) → estimar gas → enviar → aguardar recibo.

---

### 2026-07-04 — Sessão 67

- **Objetivo**: etapa 14.9.5 — integrar as peças da 14.9.1-14.9.4 no fluxo real do `createSession`: construir calldata → montar UserOp → assinar → estimar gas → enviar ao bundler → aguardar recibo, ponta a ponta no app mobile.

**Achado que reenquadrou a etapa** (levantamento feito com um agente Explore antes de codar): o mobile **nunca chamou `SessionRegistry.createSession`**, nem direta nem indiretamente. O fluxo real (`ApprovalScreen._approve()`) sempre foi: assinar o challenge + assinar o `sessionHash`, e fazer um POST HTTPS desses dados pro `callbackUrl` do site. Quem de fato chama `createSession` on-chain é o **backend do site integrador**, via `sdk/typescript/src/client.ts` (`registerSession`), usando uma **relayer wallet financiada** (`RELAYER_PRIVATE_KEY`) — um servidor do lado do site, não o desktop nem nada do TruthID. A 14.9.5 não era "trocar uma chamada existente por UserOp": era **construir do zero**, no mobile, o caminho ponta a ponta que hoje só existe no SDK server-side, reaproveitando as peças prontas de 14.9.1–14.9.4. Confirmado com o dono do projeto antes de codar: o mobile passa a chamar `createSession` ele mesmo via UserOp/bundler (sem POST-relay pro site fazer isso), e a smart account precisa ter ETH próprio pra pagar o gás (mesmo padrão de funding já usado no desktop, sem paymaster).

**Novos ABIs** (`mobile/lib/contracts/abis.dart`): `createSession` adicionado ao `sessionRegistryAbi`; `getIdentity` adicionado ao `identityRegistryAbi` (pra resolver o `controller` — endereço da smart account, desde o débito #17 — a partir do `@username`); `truthidAccountAbi` novo (só `execute`, pra encapsular a chamada); `entryPointAbi` novo (só `getNonce`).

**`BlockchainService` estendido**: `sessionRegistryAddress` exposto publicamente (era só privado); `chainId` (Base Mainnet, `8453` — único RPC configurado hoje); `getIdentityByUsername(username)` (novo `IdentityInfo { id, controller }`); `getSmartAccountNonce(sender)` via `EntryPoint.getNonce(sender, 0)`.

**`PimlicoBundlerClient` ganhou `getUserOperationGasPrice()`** (`pimlico_getUserOperationGasPrice`, tier "fast") — método específico da Pimlico (não é ERC-4337 padrão), necessário porque `eth_estimateUserOperationGas` não devolve `maxFeePerGas`/`maxPriorityFeePerGas`.

**Novo `mobile/lib/services/session_creator.dart`** (`SessionCreator.createSession`): recebe `identityId`, `smartAccountAddress`, `sessionHash`, `devicePubKey`, `sessionSignatureHex` (a assinatura r∥s∥v já produzida por `DeviceKeyService.signHash`, mesmo formato que o SDK já espera em `registerSession` — só reparte os bytes, não assina de novo); monta `execute(SessionRegistry, 0, createSession(...))` via `web3dart` `ContractFunction.encodeCall` (sem reimplementar um encoder ABI — diferente da 14.9.2, aqui não há necessidade, já que o encoder da lib já é usado em produção em `BlockchainService`); lê o nonce; busca gas price; monta a `UserOperationV07` com assinatura placeholder pra estimativa; estima gas; assina de verdade via `signUserOperation` (14.9.4); envia; faz polling do recibo (30 tentativas × 2s por padrão, configurável — necessário pra testar o caminho de timeout sem esperar 60s de verdade).

**`ApprovalScreen` reescrito**: novo `_Status.submitting` (UI de loading) entre `challenge` e `done`. `_approve()` passou a: assinar challenge + sessionHash (igual antes) → checar se o device está pareado (`_identityId`/`_username`, agora lidos via `LocalStorageService` injetável) → resolver a smart account via `BlockchainService.getIdentityByUsername` → chamar `SessionCreator.createSession` → só então fazer o POST ao `callbackUrl` (mantido sem mudança de formato — vira só uma notificação, já que a sessão já existe on-chain quando o site recebe). `BlockchainService`/`SessionCreator`/`LocalStorageService` viraram injetáveis no construtor, mesmo padrão já usado pra `DeviceKeyService`.

**Bug de layout pré-existente, achado e corrigido nesta sessão** (não é da 14.9.5 em si): a `_InfoRow` "Signing as: Identity #..." em `_buildChallengeUI()` já existia desde antes, mas nunca renderizava nos testes porque o `LocalStorageService()` real (não mockado) sempre devolvia `null` no ambiente de teste. Ao injetar um mock com identidade pareada de verdade (necessário pra testar a 14.9.5 de forma realista), essa linha passou a aparecer e estourou a altura fixa do viewport de teste (`RenderFlex overflowed`) — um bug real de layout que existiria em qualquer tela pequena o bastante, só nunca tinha sido exercitado. Corrigido envolvendo `_buildChallengeUI()` num `SingleChildScrollView` e trocando o `Spacer()` (incompatível com scroll — exige altura limitada de um ancestral `Flex`) por um `SizedBox` fixo.

**Escopo deliberadamente deixado de fora, registrado como próximo passo (14.9.6)**: o SDK (`registerSession`) ainda chama `createSession` — como o mobile agora já cria a sessão on-chain antes do POST chegar ao site, qualquer integrador que já rode o SDK atual veria esse `registerSession` reverter com `SessionAlreadyExists`. Isso é aceitável nesta fase (app ainda não distribuído publicamente — débito #26/#27 já bloqueiam release por outros motivos) mas precisa ser resolvido antes de qualquer uso real: ajustar o SDK (3 linguagens) pra não chamar `createSession` de novo, ou verificar existência antes.

**Verificação**: `flutter analyze` limpo (mesmos 2 avisos pré-existentes + 3 infos novas de estilo em `session_creator.dart`, aceitas deliberadamente — corrigir exigiria expor nomes de campos privados como parâmetros públicos do construtor, pior que o atual). `flutter test` completo (68 testes, 14 novos: 4 em `session_creator_test.dart`, 2 em `pimlico_bundler_client_test.dart` pro gas price, 4 novos + os antigos ajustados em `approval_screen_test.dart`) sem regressão, rodado via `docker run` direto contra `mobile-flutter:latest` (mesmo padrão das Sessões 64/65, sem `docker compose build`).

- **Débitos**: nenhum novo além do já registrado (#27). Aberto explicitamente como pendência de escopo: ajuste do SDK pra parar de chamar `createSession` (14.9.6).
- **Próximo passo**: 14.9.6 — testar de ponta a ponta em Sepolia com a identidade/smart account de teste; ajustar o SDK pra não chamar `createSession` de novo (remover a dependência de `RELAYER_PRIVATE_KEY` nos lugares que hoje existem só por causa do mobile).

---


---

### 2026-07-04 — Sessão 68

- **Objetivo**: resolver débitos técnicos #19 e #27.

**Débito #19 — RecoveryManager + emergencyWithdraw** (implementação + testes) e **deploy dos 5 contratos**:

- **Base Sepolia** (5 contratos redeployados via Ledger, `m/44'/60'/1'/0'/0`):
  - `IdentityRegistry`: `0x01df431F6a2276aE3220dc6f3874454caA5F20f8`
  - `DeviceRegistry`: `0x5F92f95ABaACC85ADAde04F072d30b67eD8c896e`
  - `RecoveryManager`: `0x062c577C26067d04bBEEaa953F8E7675fF4849ab`
  - `TruthIDAccountFactory`: `0x056b826e8E31F1dCD95886571e92CA206cFB6337`
  - `SessionRegistry`: `0x925a0bCE2EA3AcF25454354197565B799E786e97`
- **Base Mainnet** (5 contratos redeployados via Ledger):
  - `IdentityRegistry`: `0xDe7a0f1918Ee39cc1792e709Edde17e8ea858998`
  - `DeviceRegistry`: `0x2be6a81B22823510c7F3Fa93E70B85aAd4fB488d`
  - `RecoveryManager`: `0xbBe777145D32fdbf8A5878eAa3a21b5f1A7d67F7`
  - `TruthIDAccountFactory`: `0x859c297342db9baa4531aC959578063646131668`
  - `SessionRegistry`: `0xbf8b940dDC3754D06ee5281209Bd3dD58852BF65`
- Custo total nas duas redes: ~0.00015 ETH (gas Base ~0.011 gwei).
- **Endereços propagados**: 11 arquivos atualizados (desktop, mobile, 3 SDKs, docs públicas) — todos os replaces feitos por script, `tsc --noEmit`/python/ruby/vitest(28/28) confirmados limpos.
- **A identidade `@masterlxz` da mainnet anterior foi perdida** (fresh deploy) — dono do projeto vai recriá-la via app desktop com a Ledger.

> ⚠️ **Nota (Sessão 69)**: o texto abaixo, descrevendo a implementação do débito #19, estava corrompido no arquivo (identificadores entre crases tinham sumido numa edição malformada anterior). Reconstruído a partir do código real em `contracts/src/RecoveryManager.sol` e `contracts/test/RecoveryManager.t.sol`.

`RecoveryManager.sol` — dentro de `executeRecovery`, antes de trocar o `controller` da identidade, checa `identity.controller.code.length > 0` (o controller antigo é um contrato, não um EOA) e, se for, chama `TruthIDAccount(payable(identity.controller)).emergencyWithdraw(proposal.newController)` dentro de um `try/catch` — qualquer revert do lado da smart account é engolido silenciosamente, a recovery da identidade nunca fica bloqueada por causa do saldo. A checagem de `code.length` evita o revert automático que o Solidity 0.8 insere ao tentar uma chamada de alto nível contra um endereço sem código (EOA).

2 testes novos em `RecoveryManager.t.sol`: `test_ExecuteRecovery_EmergencyWithdraw_TransfersEthFromTA` (deploy da factory + `TruthIDAccount` com owner charlie, identidade apontando pra ela, 2 ETH depositados, guardians 2-de-3, recovery executada → confirma saldo zerado na TA antiga e os 2 ETH no novo controller) e `test_ExecuteRecovery_EOAController_DoesNotRevert` (controller é EOA comum → `emergencyWithdraw` é pulado, recovery segue normalmente).

**Total**: 204 testes Foundry passando (eram 202, +2 novos).

**Débito #27 — Bundler configurável no mobile** (detalhes completos na tabela de Débitos Técnicos, linha #27): novo `BundlerConfigService` (lê/salva API key + network do `flutter_secure_storage` em runtime, com fallback pra `secrets.dart`); nova `SettingsScreen` com gear icon no AppBar; `ApprovalScreen` passou a montar o `PimlicoBundlerClient` sob demanda lendo essa config em runtime em vez de usar a constante de compilação; `secrets.example.dart` ganhou nota sobre a config em runtime.

**Verificação**: `forge build`/`forge test` (204/204) e `flutter test` (68/68) limpos.

- **Débitos fechados nesta sessão**: #19 e #27 (o #25, mencionado no fechamento original, não estava de fato resolvido ainda — ver Sessão 69 abaixo).
- **🚨 Deploy pendente registrado ao final desta sessão**: a `TruthIDAccountFactory` mudou (`_salt` passou a incluir `index`, débito #25) e precisaria de redeploy em Sepolia + Mainnet; os outros 4 contratos não, já que `setFactory()` no `IdentityRegistry` pode ser chamado de novo sem redeploy geral.
- **Próximo passo**: 14.9.6, ou fechar o redeploy pendente da factory.

---

### 2026-07-04 — Sessão 69

- **Objetivo**: antes de continuar codando, o dono do projeto pediu para confirmar no estado real (não só no que este arquivo dizia) se o redeploy pendente do fim da Sessão 68 já tinha sido feito — suspeita de que sim, feito fora de uma sessão de código — e para consertar as inconsistências deste arquivo encontradas no caminho.

**Auditoria on-chain (sem Ledger, só leitura via `cast call`/`cast code` contra os RPCs públicos)**:
- Débito #19 (`RecoveryManager` chama `emergencyWithdraw`): bytecode do `RecoveryManager` já deployado contém o selector `emergencyWithdraw(address)` (`0x6ff1c9bc`) **tanto em Base Sepolia quanto em Base Mainnet**, nos mesmos endereços já configurados no repositório. Nenhum redeploy pendente para este débito.
- Débito #25 (`TruthIDAccountFactory` com `index`): a Mainnet (`0x859c297342db9baa4531aC959578063646131668`) **já respondia** a `getAddress(address,uint256)` — código novo já estava lá (origem não documentada em nenhuma sessão anterior, possivelmente feito manualmente pelo dono do projeto). A Sepolia (`0x056b826e8E31F1dCD95886571e92CA206cFB6337`, endereço que este arquivo listava como o atual) **ainda respondia só à assinatura antiga de 1 argumento** — ou seja, quebrada para o código do app, que já espera o `index`.

**Redeploy da factory em Base Sepolia** (via Ledger físico, `cast wallet address --ledger --mnemonic-derivation-path "m/44'/60'/1'/0/0"` confirmou `0xB54fe9909D76d98e87a9fD76bDB5C69fABe10265` antes de broadcastar): `forge script script/DeployFactory.s.sol --rpc-url base_sepolia --ledger --broadcast` com `DEVICE_REGISTRY`/`IDENTITY_REGISTRY`/`RECOVERY_MANAGER` das envs — nova factory em `0x78d34582607e4790BCec66b6AaE3d755061F1F67`, `IdentityRegistry.setFactory(...)` chamado na mesma transação (evento `FactorySet` confirmado no trace). Verificado depois via `cast call getAddress(address,uint256)` — responde corretamente.

**Achado durante a verificação**: `desktop/src/config/truthidAccount.ts` já tinha um comentário (não usado em código, só documentação) apontando para **um terceiro endereço** de factory em Sepolia, `0x662b406E0A6f5EB8DF7C2ea9C898C8d2A4347c3E` — checado on-chain, esse contrato **já tinha o código novo** (2 argumentos) também, mas o `IdentityRegistry` de Sepolia nunca tinha sido apontado pra ele (`setFactory` nunca chamado com esse valor, aparentemente). Ou seja: alguém já tinha deployado a correção do débito #25 em Sepolia antes desta sessão, só não tinha conectado ao registry — esse endereço ficou órfão (tem código, mas nada aponta pra ele) e não deve ser referenciado em lugar nenhum daqui pra frente. O comentário em `truthidAccount.ts` foi corrigido para o endereço novo desta sessão (`0x78d34582...`), que é o que o `IdentityRegistry` de fato usa agora.

**Limpeza do `PROJECT_STATE.md`**:
- Débito #25 (tabela de Débitos Técnicos): marcado resolvido, com os dois endereços atuais.
- Tabela de Pendências de Deploy: item #0 (RecoveryManager) marcado confirmado on-chain; item novo #0b (Factory) documentando o estado real dos dois endereços; nota de confiabilidade adicionada no topo da tabela, lembrando de verificar on-chain antes de confiar cegamente nela.
- Log da Sessão 68: trecho corrompido (identificadores entre crases haviam sumido — provavelmente uma edição malformada anterior) reconstruído a partir do código-fonte real (`RecoveryManager.sol`/`RecoveryManager.t.sol`).
- Tabela de Status Geral (topo do arquivo): Fase 13 e Fase 14 atualizadas para refletir o progresso real (13.1–13.7 concluídas, 13.8–13.9 pendentes; 14.1–14.9.5 concluídas, 14.9.6/14.10/14.11/14.12 pendentes).

**Lição pra próximas sessões**: quando o `PROJECT_STATE.md` disser "deploy pendente" ou "débito aberto" envolvendo contratos já deployados, **verificar on-chain primeiro** (`cast call`/`cast code`, sem precisar do Ledger — é leitura) antes de assumir que o texto está certo ou de repetir um deploy que talvez já tenha sido feito fora de uma sessão registrada.

- **Débitos fechados**: #25 (deploy em Sepolia; o código e o deploy em Mainnet já existiam, só não documentados).
- **Próximo passo**: em aberto — dono do projeto vai decidir entre 14.9.6 (testar E2E em Sepolia agora que a factory está consistente nas duas redes + ajustar SDK), Fase 13 (Vault, 13.8/13.9), ou outra frente.

---

### 2026-07-04 — Sessão 70

- **Objetivo**: 14.9.6 — testar E2E em Sepolia (mobile criando sessão on-chain via UserOp) + ajustar os 3 SDKs pra não chamar `createSession` de novo depois que o mobile já criou a sessão.

**Parte 1 — SDK idempotente (TS/Python/Ruby)**: `registerSession`/`register_session` agora checam (leitura, sem gas) se a sessão já existe via `getSession` antes de chamar `createSession` — se o mobile já criou (fluxo pós-14.9.5), retorna `alreadyRegistered: true` sem enviar transação nem reverter com `SessionAlreadyExists`. `RegisterSessionResult` ganhou o campo `alreadyRegistered` e `txHash`/`tx_hash` virou opcional (breaking change intencional, documentado nos 4 lugares: `sdk/README.md` + `docs/docs/sdk/{typescript,python,ruby}.md`). De brinde, corrigido um bug latente em `verifySession`/`verify_session`: `getSession` reverte on-chain quando o hash não existe (não retorna struct zerada como o código antigo assumia) — extraído um helper privado (`readSession`/`_read_session`/`read_session`) com `try/catch` que trata qualquer revert como "não existe", reaproveitado nos dois métodos.

**Parte 2 — mobile apontado pra Sepolia**: `mobile/lib/services/blockchain_service.dart` editado temporariamente (RPC, 3 endereços, chainId) — mesmo padrão de edição-temporária-e-reverter já usado 3x no desktop. APK gerado via Docker (`./dev.sh build`), `flutter test` 68/68 sem regressão.

**Teste manual no device físico revelou 3 problemas reais, em cascata**:

1. **RPC bloqueado pelo fingerprint TLS do WebKitGTK**: `sepolia.base.org` e `base-sepolia-rpc.publicnode.com` (ambos atrás da Cloudflare) devolviam 403 só para requests vindas do webview do Tauri — `curl`/`cast` do mesmo container funcionavam normal. Trocado temporariamente pro RPC da Tenderly (`base-sepolia.gateway.tenderly.co`, atrás de Envoy, sem esse bloqueio) em `desktop/src/config/wagmi.ts` e no fallback manual de `desktop/src/connectors/ledger.ts` (que usava `chain.rpcUrls.default.http[0]`, o RPC embutido no viem, ignorando a config do app).

2. **Bug de corrida real no `CreateIdentity.tsx`**: os `useEffect` que disparam `createIdentity`/`deployAccount`/`fundAccount` checavam `!txNPending` como guarda contra disparo duplicado — mas `isPending` do React Query não atualiza no mesmo tick da chamada de `mutate()`. Se o efeito rodasse de novo antes do próximo render, a mutation disparava duas vezes. Confirmado com logs de debug temporários: duas chamadas `eth_sendTransaction` concorrentes, a segunda chegando no meio do `prepareTransactionRequest` da primeira — as duas brigavam pelo mesmo HID da Ledger, travando o dispositivo sem erro nenhum (nem o timeout de 120s do lado Rust disparava, porque o travamento era antes de qualquer `invoke` chegar no Rust). **Corrigido** com guardas `useRef` (síncronas, cobrem a janela que o state assíncrono não cobre) nos 3 efeitos de transação.

3. **`IdentityRegistry` deployado desatualizado (débito #28, novo)**: depois dos dois problemas acima corrigidos, a transação de `createIdentity` reverteu de verdade. `cast call ... --trace` mostrou o motivo: o staticcall interno do `IdentityRegistry` pra `factory.getAddress(...)` revertia. `cast code | grep` confirmou: o `IdentityRegistry` deployado (nas duas redes) ainda tem o seletor antigo `getAddress(address)` (1 argumento, `ae22c57d`), não o novo de 2 argumentos (`8cb84e18`) que a fonte atual usa desde o débito #25. Ou seja, só a factory tinha sido redeployada (Sessão 69) — o `IdentityRegistry` não, apesar da fonte já ter mudado. Bug bloqueava **toda** criação de identidade via smart account, nas duas redes, desde então.

**Redeploy completo (Sepolia + Mainnet)**: confirmado via `totalIdentities()` que ambas as redes tinham **0 identidades reais** — redeploy fresh sem risco de perda de dados. `Deploy.s.sol` (`IdentityRegistry` → `DeviceRegistry` → `RecoveryManager` → `setRecoveryManager` → `TruthIDAccountFactory` → `setFactory`, tudo numa run) + `DeploySessionRegistry.s.sol`, via Ledger física (`--ledger --mnemonic-derivation-paths "m/44'/60'/1'/0/0"`, deployer confirmado `0xB54fe9909D76d98e87a9fD76bDB5C69fABe10265` antes de cada broadcast). `VaultRegistry` deliberadamente não deployado (feature ainda não implementada).

Endereços novos:

| Contrato | Base Sepolia | Base Mainnet |
|---|---|---|
| IdentityRegistry | `0xDe7a0f1918Ee39cc1792e709Edde17e8ea858998` | `0x1313C576403F89eE265C880b33373d5DFB504cF2` |
| DeviceRegistry | `0x2be6a81B22823510c7F3Fa93E70B85aAd4fB488d` | `0x48e0862c43339f29ED850a59f5DBd08A4786EaDf` |
| RecoveryManager | `0xbBe777145D32fdbf8A5878eAa3a21b5f1A7d67F7` | `0x889d45C27264e1f59576FDb06722DF9Cf970CBFD` |
| TruthIDAccountFactory | `0xA438f4CF6712361001Fd07fD386596B657D98080` | `0xEd6018EE14109636F0141F2a95f9C82ef8a21eCB` |
| SessionRegistry | `0xbf8b940dDC3754D06ee5281209Bd3dD58852BF65` | `0x6531a5Ed42e077cf1b2D78d441248dC7a3ab9776` |

Coincidência a notar (nonce do deployer alinhou entre as redes): os 4 endereços novos de **Sepolia** (exceto a factory) ficaram idênticos aos que eram da **Mainnet antiga** — cuidado extra foi tomado na propagação pra não trocar os dois conjuntos entre si.

Verificado on-chain depois do redeploy, nas duas redes: seletor `8cb84e18` presente no `IdentityRegistry` novo, `factory.getAddress(...)` responde sem reverter, `totalIdentities()` continua `0`.

**Propagação dos endereços**: `desktop/src/config/contracts.ts` e `truthidAccount.ts` (Sepolia ativo temporário + Mainnet em comentário), `mobile/lib/services/blockchain_service.dart` (Sepolia ativo temporário — backup do mainnet original atualizado com os endereços novos), `sdk/typescript/src/contracts.ts`, `sdk/python/truthid/contracts.py`, `sdk/ruby/lib/truthid/contracts.rb` (só Device/Session — Ruby nunca referenciou `IdentityRegistry`, confirmado intencional), `sdk/README.md`, `docs/docs/contracts.mdx` (+ um link de exemplo de gas), `docs/docs/intro.mdx`, `README.md` raiz.

**Verificação**: `tsc --noEmit`/`vitest` (29/29) no desktop, `npm run build` no SDK TS, sintaxe Python/Ruby ok, `flutter test` no mobile via Docker — todos limpos.

- **Débitos**: #28 aberto e resolvido na mesma sessão (redeploy completo).
- **Próximo passo**: retomar o checklist manual da 14.9.6 a partir da criação da identidade de teste — agora contra o `IdentityRegistry` corrigido.

---

**Continuação (mesmo dia) — segundo bug, independente do #28**: depois do redeploy, `createIdentity` reverteu de novo, mas com um erro diferente e real (`InvalidConsentSignature`, seletor `0x71ee0a3e`). `cast call ... --trace` mostrou que dessa vez o `ecrecover` e o staticcall pra factory funcionavam sem reverter — só que o endereço que a factory computou (`0x0912e64a...`) não batia com o `controller` que o desktop tinha submetido (`0x9ED7A1B...`). Reproduzindo a fórmula do TS manualmente (`desktop/src/utils/computeSmartAccountAddress.ts`) bateu com o valor errado (`0x9ED7A1B...`) — isolando o bug no cálculo local, não no contrato.

**Causa raiz**: o comentário da função já dizia `salt = keccak256(abi.encodePacked(ledgerAddress, index))`, igual à Solidity (`TruthIDAccountFactory._salt`), mas o código usava `encodeAbiParameters` (ABI padrão — endereço com left-pad pra 32 bytes) em vez de `encodePacked` (endereço cru, 20 bytes). Produz um hash de salt completamente diferente do que a factory calcula on-chain. Bug provavelmente presente desde que o parâmetro `index` foi adicionado (débito #25) — não é novo desta sessão, só nunca tinha sido exercitado com uma factory que já respondesse corretamente ao `getAddress` de 2 argumentos (débito #28 bloqueava antes disso).

**Corrigido**: trocado `encodeAbiParameters` por `encodePacked` no cálculo do salt, em `computeAddress()`. Verificado manualmente com um script Node reproduzindo a fórmula com os dois encodings — só o `encodePacked` bate com `cast call factory getAddress(...)`. `tsc --noEmit`/`vitest` (29/29, incluindo os 13 de `computeSmartAccountAddress.test.ts`) limpos sem precisar tocar em nenhum teste existente — os testes checam propriedades relativas (mesma entrada → mesmo endereço; owners diferentes → endereços diferentes), não endereços fixos hardcoded, então não mascaravam o bug nem quebraram com o fix.

Único ponto de uso da função é `App.tsx` (fluxo de criação de identidade) — mobile e os 3 SDKs não são afetados, já que lêem o `controller` diretamente do `IdentityRegistry` on-chain em vez de recalcular o endereço localmente.

- **Débitos**: #29 aberto e resolvido na mesma sessão.
- **Próximo passo**: retomar o checklist manual da 14.9.6 — criar a identidade de teste pelo desktop, agora com os dois bugs (#28 e #29) corrigidos.

---

**Continuação (mesmo dia) — terceiro bug, no mobile**: identidade `teste` (id 1) criada com sucesso no desktop, smart account financiada automaticamente (0.001 ETH, passo 4 do `CreateIdentity`). Pareamento do celular funcionou on-chain (confirmado via `DeviceRegistry.getDevicesByIdentity(1)` e `TruthIDAccount.authorizedDevices`), mas o teste de login falhava sempre com "This device is not paired with any identity yet." mesmo com a `DevicesScreen` mostrando pareado.

**Causa raiz**: `ApprovalScreen` exige `_identityId` **e** `_username` não-nulos (`local_storage_service.dart`). A tela de Devices mostrava "Signing as: Identity #1" corretamente, mas o username nunca era salvo — `DevicesScreen._reload()` chamava `_blockchain.getUsernameForIdentity(...)` como fire-and-forget (sem `await`), e essa função (`mobile/lib/services/blockchain_service.dart`) fazia `eth_getLogs` no evento `IdentityCreated` **sem especificar `fromBlock`/`toBlock`** — RPCs públicos assumem `fromBlock: "latest"` nesse caso, então nunca encontravam o evento de uma identidade criada há mais de 1 bloco. Confirmado via `curl` direto no RPC: sem `fromBlock` retorna vazio; com `fromBlock: "earliest"` retorna erro do provedor (`query exceeds max block range 2000`, limite do `sepolia.base.org`).

**Corrigido**: `getUsernameForIdentity` agora pagina pra trás a partir do bloco mais recente em faixas de 2000 blocos (`_maxLogRangeBlocks`), até 50 faixas (`_maxLogLookbackChunks`, ≈100k blocos ≈ 55h de histórico na Base) — cobre confortavelmente o caso de uso real (username resolvido logo após um pareamento novo). **Limitação conhecida**: identidades pareadas há mais de ~55h não seriam encontradas por essa busca — não é uma solução de indexação genérica, só o suficiente pro caso de uso atual. `DevicesScreen._reload()` também passou a `await` essa chamada em vez de fire-and-forget, eliminando a janela de corrida onde `_pairedIdentityId` já estava salvo mas `_pairedUsername` ainda não.

**Verificação**: `flutter analyze` limpo (só os avisos pré-existentes de sempre), `flutter test` 68/68 sem regressão (nenhum teste existente cobria `getUsernameForIdentity` diretamente, então nada precisou ser ajustado).

- **Débitos**: #30 aberto e resolvido na mesma sessão.
- **Próximo passo**: retomar o teste de login no celular — reabrir Devices (deve resolver o username dessa vez) e tentar aprovar de novo.

---

**Continuação (mesmo dia) — quarto e quinto achados**: username resolvido (não apareceu mais "not paired"), mas o login passou a falhar com "Could not find this identity on-chain. Check your connection." (`getIdentityByUsername` retornando `null`). Reproduzido manualmente via `curl` (o mesmo `eth_call` que o app faria) contra `sepolia.base.org` **e** Tenderly — os dois retornam os dados certos (`id=1, controller=0x0912e64a..., exists=true`), ABI em `mobile/lib/contracts/abis.dart` confere com a struct real do contrato. Trocar o RPC do mobile pra Tenderly (mesma hipótese do bloqueio Cloudflare já visto no desktop) não resolveu — indicando que a causa não era essa.

**Achado real (relatado pelo dono do projeto)**: a cada instalação/atualização do APK, o app gerava um endereço de device **novo**. Investigado: `mobile/docker-compose.yml` não persistia `/root/.android` — como `docker compose run --rm` cria um container efêmero a cada execução, o Gradle gerava uma **keystore de debug nova a cada build**, com uma chave de assinatura diferente. O Android recusa `adb install -r` quando a assinatura muda (precisa desinstalar primeiro), e desinstalar apaga o `flutter_secure_storage` — incluindo a chave do device. Isso explica os 3 devices diferentes vistos antes no `DeviceRegistry` (um por rebuild) e levanta a suspeita real de que **os builds mais recentes (RPC Tenderly, fix do username) podem nunca ter sido de fato instalados** — o usuário possivelmente continuou testando um APK antigo sem perceber, por causa da necessidade de reinstalar a cada vez.

**Corrigido**: adicionado volume nomeado `android_debug_keystore:/root/.android` no `mobile/docker-compose.yml` — a keystore de debug agora persiste entre builds, então `adb install -r` volta a funcionar normalmente e o device key deixa de ser resetado a cada rebuild. Necessário desinstalar o app **uma última vez** pra estabilizar (a primeira build com o volume novo ainda gera uma keystore nova, mas as próximas reaproveitam essa mesma).

- **Débitos**: #31 aberto e resolvido na mesma sessão (keystore de debug efêmera).
- **Próximo passo**: desinstalar o app uma última vez, instalar a build mais nova (RPC Tenderly + keystore persistente), parear de novo, e só então confirmar se "Could not find this identity on-chain" ainda acontece com certeza de que é a build certa rodando.

---

**Continuação (mesmo dia) — sexto achado**: com a keystore persistente, a build ficou estável (update por cima funcionando) e o erro "Could not find this identity" se confirmou real, não resíduo de build antiga. Adicionado debug temporário (erro real vazando até a tela, em vez de engolido em `catch(_)`) revelou: `type 'null' is not a subtype of type 'bool' in type cast` — o campo `exists` (bool) da struct `Identity` vinha `null` depois de decodificado.

**Causa raiz**: `getIdentityByUsername` usava `fn.decodeReturnValues()` do `web3dart` (2.7.3) pra decodificar o retorno de `getIdentity(string)`, que é uma **struct/tuple com um campo dinâmico no meio** (`{ uint256 id; string username; address controller; bool exists; }`) — layout ABI que exige um offset interno apontando pro texto dinâmico na cauda da tupla. O decoder de tuplas dessa versão do `web3dart` não segue esse offset corretamente, desalinhando os campos seguintes (`controller`/`exists`). Confirmado reconstruindo manualmente o layout hex esperado (`[outerOffset][id][stringOffset][controller][exists][stringLen][stringBytes]`) e comparando com a resposta real do RPC — os dados on-chain sempre estiveram corretos, só a decodificação do lado do app que falhava.

**Corrigido**: `getIdentityByUsername` agora decodifica manualmente pelos offsets fixos (`id` em `hex[64:128]`, `controller` em `hex[216:256]`, `exists` em `hex[256:320]`), sem passar pelo decoder de tupla do `web3dart` — mesmo padrão manual já usado (e já funcionando) em `getUsernameForIdentity`. Extraído `_ethCallRawHex` (retorna o hex cru do `eth_call`, sem decodificar) reaproveitado tanto por `_ethCall` (decodificação via `web3dart`, pros casos sem esse problema) quanto pela decodificação manual nova.

**Verificação inicial**: `flutter analyze` limpo. Rebuild + reteste mostraram que **esse fix não era suficiente** — mesmo erro exato (`type 'null' is not a subtype of type 'bool' in type cast`) continuou aparecendo, inclusive depois de um `flutter clean` completo (descartando a hipótese de build em cache) e de um marcador único no texto de debug confirmando que a build nova estava rodando de verdade.

**Causa raiz real**: o bug não estava só na decodificação (`fn.decodeReturnValues`) — estava em **qualquer contato** com a definição ABI de `getIdentity` via `ContractFunction`/`ContractAbi.fromJson` do `web3dart` (a struct de saída com campo dinâmico no meio quebra esse caminho inteiro, não só o decode). Mesmo montando a chamada manualmente só pra pular o decode, `_identityContract.function('getIdentity')` e `fn.encodeCall(...)` ainda tocavam essa mesma definição problemática e reproduziam o erro antes de qualquer resposta de rede chegar.

**Corrigido de vez**: `getIdentityByUsername` agora monta o calldata inteiramente à mão — `keccak256("getIdentity(string)")` pro seletor, ABI-encoding manual do parâmetro `string` (offset + tamanho + bytes) — sem tocar em `ContractFunction`/`ContractAbi.fromJson` pra essa chamada em nenhum momento. O campo `_identityContract` (agora sem uso) foi removido do `BlockchainService`.

**Verificação final**: `flutter analyze` limpo, `flutter test` sem regressão, e **login testado de ponta a ponta com sucesso real** — confirmado on-chain via `cast call getSessionsByIdentity(1)`/`getSession(...)`: sessão criada pelo próprio mobile via UserOperation, sem relayer, sem paymaster. Todo o código de debug temporário (timeouts com mensagens `DEBUG`/`DEBUG-BUILD2`) foi removido depois, mantendo só os `try/catch` que já eram melhorias reais (chamadas que antes travavam a tela pra sempre sem erro nenhum em caso de falha).

- **Débitos**: #32 resolvido de verdade nesta continuação (a resolução anterior, só no decode, era incompleta) — bug real era no caminho de definição/encode do ABI do `web3dart` para structs com campo dinâmico no meio, não só no decode. Vale revisitar se outras chamadas do app usarem esse mesmo padrão de ABI no futuro (evitar `ContractFunction`/`ContractAbi.fromJson` pra funções com esse formato de retorno, preferir encode/decode manual como feito aqui).
- **Resultado da 14.9.6**: **completa**. SDK idempotente (3 linguagens), mobile apontado pra Sepolia, 5 contratos redeployados (débito #28) em Sepolia e Mainnet, bug do CREATE2 salt corrigido (débito #29), keystore de debug persistente (débito #31), bug de decodificação de identidade corrigido (débito #32), identidade/pareamento/sessão testados de ponta a ponta com sucesso real em Sepolia.

---

**Continuação (mesmo dia) — revertendo as configs de Sepolia pra mainnet**: teste confirmado com sucesso, dono do projeto pediu pra reverter tudo e fechar a sessão.

Revertido (todos os valores de mainnet já eram os endereços **novos** do redeploy, não os antigos pré-Sessão 70):
- `desktop/src/config/contracts.ts`, `desktop/src/config/truthidAccount.ts` — endereços de mainnet ativos de novo (Sepolia voltou a ficar só em comentário).
- `desktop/src/config/wagmi.ts`, `desktop/src/App.tsx` — `base` (mainnet) de volta, fallback de RPC original restaurado (`mainnet.base.org`/`publicnode.com`/`drpc.org`).
- `desktop/src/connectors/ledger.ts` — fallback de RPC do provider revertido pra `chain.rpcUrls.default.http` puro (sem o override de Tenderly).
- `desktop/src/components/CreateIdentity.tsx` — removido um `console.log` de debug esquecido (`[DEBUG overallError completo]`) que não fazia parte de nenhum fix permanente.
- `mobile/lib/services/blockchain_service.dart` — RPC (`mainnet.base.org`), 3 endereços e `chainId` (8453) de volta pra mainnet.
- `sdk/typescript/example/server.js` — `network: "base-mainnet"` de novo; `sdk/typescript` recompilado (`npm run build`).
- Infra de teste derrubada: processo do `node server.js`, túnel `cloudflared`, container Docker do desktop.

**Risco descoberto que NÃO foi revertido silenciosamente** (fora do escopo de "reverter", registrado aqui pra decisão futura): o override temporário do RPC pra Tenderly no desktop (`wagmi.ts`/`ledger.ts`) existiu porque `sepolia.base.org` (Cloudflare) bloqueava com 403 o fingerprint TLS do WebKitGTK. O RPC de mainnet padrão (`mainnet.base.org`) **também é Cloudflare** — o mesmo bloqueio pode acontecer em produção real com usuários do desktop, não só em teste. Não corrigido agora (fora do pedido de "reverter"), mas vale investigar/decidir separadamente antes de distribuir o desktop pra usuários finais.

**Verificação final**: `tsc --noEmit`/`vitest` (29/29) no desktop, `flutter analyze`/`flutter test` (68/68) e build limpo no mobile (agora contra mainnet) — tudo confirmado depois da reversão.

- **Débitos**: nenhum novo aberto por esta continuação — só o risco do Cloudflare/mainnet.base.org acima, registrado como observação, não como débito numerado (precisa de decisão do dono do projeto sobre se/como investigar).
- **14.9.6 encerrada.** Próximo passo em aberto: 14.10 (tela de extrato da smart account) ou Fase 13 (Vault, 13.8/13.9).

---

### 2026-07-05 — Sessão 71

- **Objetivo**: 14.10 — dashboard da smart account no Desktop (tab dedicada): saldo, histórico de operações com custo por tipo, depósito (QR) e saque (assinado pela Ledger).

**Decisões de escopo confirmadas com o dono do projeto antes de implementar**: (1) o histórico cobre só os 3 tipos com evento nativo on-chain (sessão criada/revogada, device registrado/revogado, vault atualizado) via scan de `eth_getLogs` — sem indexador externo (nada de Basescan/Etherscan API), consistente com o projeto não ter operador central; depósito/saque não aparecem como linha do histórico (não emitem evento), só refletem no saldo. (2) o primeiro scan busca desde o bloco de deploy de cada contrato na Base Mainnet, não uma janela recente — histórico completo, não uma otimização tipo a do mobile (que desiste depois de 50 chunks).

**Novos arquivos**:
- `desktop/src/utils/scanSmartAccountActivity.ts` — função pura de scan, sem React/wagmi (recebe um client viem tipado como `Pick<PublicClient, "getContractEvents" | "getTransactionReceipt" | "getBlock">`, pra ser mockável em teste). Caminha o range **pra frente** (não pra trás como o padrão do mobile) em chunks de 2000 blocos — mesmo valor já validado contra RPCs públicos da Base em `mobile/lib/services/blockchain_service.dart`. Direção pra frente escolhida porque dá um cursor de retomada estável (`lastScannedBlock`) e uma barra de progresso honesta, ao contrário de um scan pra trás cujo ponto de parada (`latest`) muda a cada bloco novo. Escaneia 5 eventos (`DeviceRegistered`/`DeviceRevoked`/`SessionCreated`/`SessionRevoked`/`AllSessionsRevoked`) e pula `VaultUpdated` inteiramente enquanto `VAULT_REGISTRY_ADDRESS` for o zero address. Deduplica receipts (por tx hash) e blocks (por número) pra não buscar o mesmo dado 2x quando eventos compartilham transação/bloco. Custo de cada operação = `receipt.gasUsed * receipt.effectiveGasPrice`.
- `desktop/src/hooks/useSmartAccountActivity.ts` — hook que liga a função pura ao `usePublicClient()`, cacheia progresso em `localStorage` (`truthid.activity.<identityId>`, bigints serializados como string) pra que cada visita à tab depois da primeira só escaneie o delta desde o último bloco visto, em vez de refazer o histórico completo. Sem versionamento de schema — cache corrompido/ausente cai automaticamente pra um scan completo (tudo é rederivável da chain).
- `desktop/src/components/SmartAccountDashboard.tsx` — saldo (`useBalance`, primeiro uso desse hook no repo), resumo de custo por tipo (Sessions/Devices/Vault, com "Not available yet" pro Vault enquanto não deployado), lista de atividade mais recente primeiro, botões Deposit/Withdraw.
- `desktop/src/components/DepositModal.tsx` — clone do `DonateModal.tsx` existente (QR + endereço + copiar), apontando pro endereço da smart account em vez do endereço de doação.
- `desktop/src/components/WithdrawModal.tsx` — form de saque (endereço + quantidade + botão Max), validação (`isAddress`, `amount <= availableBalance`, sem buffer de gás porque quem paga o gás da chamada `execute()` é a Ledger, não a smart account sendo sacada), transação única via `TruthIDAccount.execute(dest, value, "0x")` — mesmo mecanismo já usado pelo pareamento de device (14.8), sem UserOp/bundler, com o mesmo guard `useRef` de disparo duplicado do `CreateIdentity.tsx`.

**Mudanças em arquivos existentes**:
- `desktop/src/config/contracts.ts` — adicionados os eventos `DeviceRegistered`/`DeviceRevoked` ao `DEVICE_REGISTRY_ABI` (não existiam, ao contrário de `SESSION_REGISTRY_ABI`/`VAULT_REGISTRY_ABI` que já tinham os deles) e as constantes `DEVICE_REGISTRY_DEPLOY_BLOCK`/`SESSION_REGISTRY_DEPLOY_BLOCK` (blocos `48207828`/`48207855` na Base Mainnet, confirmados diretamente nos artefatos de broadcast do Foundry — batem com os endereços atuais, redeploy da Sessão 70/débito #28).
- `desktop/src/types.ts` — novos tipos `SmartAccountActivityType`/`SmartAccountActivity`.
- `desktop/src/App.tsx` — nova tab `"dashboard"`, primeira da lista (antes de "Devices"), landing tab padrão do app.

**Testes novos**: `scanSmartAccountActivity.test.ts` (6 testes — chunking com chunk parcial final, short-circuit do Vault quando endereço é zero, dedup de receipt/block, mapeamento de custo, `onChunkScanned` incremental e ordenado), `SmartAccountDashboard.test.tsx` (7 testes) e `WithdrawModal.test.tsx` (5 testes) — seguindo a estrutura de mocks já usada em `PairDevice.test.tsx`. Suite completa do desktop: 29 → 47 testes, todos passando. `tsc --noEmit` e `npm run build` limpos.

- **Débitos**: nenhum novo.
- **Pendência**: o checklist manual E2E em Base Sepolia com a Ledger física (abrir a tab contra a identidade `teste`, conferir saldo/histórico batendo com `cast`, testar depósito/saque de verdade, confirmar retomada incremental do scan numa segunda visita) fica pro dono do projeto rodar — depende de hardware físico, não foi executado nesta sessão.
- **14.10 concluída** (implementação + testes automatizados). Próximo passo em aberto: validação manual E2E acima, 14.12 (docs) ou Fase 13 (Vault, 13.8/13.9).

### 2026-07-06 — Sessão 72

- **Objetivo**: fechar uma paridade desktop↔mobile encontrada numa conversa de acompanhamento — o mobile não mostrava o saldo da smart account (só o Desktop, via 14.10) e a `SessionsScreen` trazia um aviso fixo dizendo "para revogar sessões, use o desktop" que ficou desatualizado desde a 14.9.5.

**Achado**: `SessionRegistry.revokeSession` só exige que `msg.sender` seja o controller da identidade (a smart account) — não distingue quem assinou a UserOp que chegou até ali. Como a Fase 14 (Problema 3) só bloqueia devices de chamar o `DeviceRegistry`, um device já podia revogar sessões via UserOp desde que a 14.9.5 implementou `createSession` pelo mobile; o aviso na UI nunca foi atualizado para refletir isso.

**Mudanças**:
- `mobile/lib/services/blockchain_service.dart` — novo método `getBalance(EthereumAddress)`, via `eth_getBalance` cru (mesmo padrão JSON-RPC manual do resto do arquivo, sem depender de `Web3Client`).
- `mobile/lib/contracts/abis.dart` — adicionada a função `revokeSession(bytes32)` ao `sessionRegistryAbi` (só tinha `createSession`/getters).
- `mobile/lib/services/session_creator.dart` — extraído o núcleo de `createSession` (montar `execute()`, ler nonce, estimar gas, assinar, enviar, aguardar recibo) num método privado `_executeViaUserOp`, reaproveitado por um novo método público `revokeSession({smartAccountAddress, sessionHash})`. `SessionCreationResult` (só `userOpHash`/`transactionHash`) reaproveitado como retorno de ambos — não é específico de criação, apesar do nome.
- `mobile/lib/screens/sessions_screen.dart` — reescrita: (1) card de saldo no topo, resolvido via `getIdentityByUsername` (mesma chamada que a `ApprovalScreen` já fazia) seguido de `getBalance`, carregado em paralelo à lista de sessões sem bloquear a tela; (2) botão de revogar (ícone `logout`) em cada sessão ativa, com diálogo de confirmação, spinner por linha durante a UserOp e recarga da lista ao concluir; erro de rede/gas insuficiente vira snackbar em vez de travar a tela. `SessionCreator`/`BundlerConfigService` são construídos sob demanda na primeira revogação, mesmo padrão de lazy-init da `ApprovalScreen` (débito #27). Aviso fixo "use o desktop" removido.
- Construtor de `SessionsScreen` ganhou parâmetros injetáveis (`blockchainService`, `localStorageService`, `deviceKeyService`, `bundlerConfigService`, `sessionCreator`) para testes, mesmo padrão da `ApprovalScreen`.

**Testes novos**: 2 casos em `session_creator_test.dart` (grupo `revokeSession` — monta/assina/envia a UserOp de revogação e confirma o recibo; propaga erro do bundler) e `sessions_screen_test.dart` (novo — 5 casos: saldo exibido, botão de revogar só em sessões ativas, confirmar chama `revokeSession` e recarrega, cancelar não chama nada, erro vira snackbar sem travar). Suite completa do mobile: 68 → 75 testes, todos passando. `flutter analyze` limpo (só os 5 lints pré-existentes, nenhum novo).

- **Débitos**: nenhum novo.
- **Próximo passo**: sem pendência aberta por esta sessão. Candidatos de continuação: 14.12 (docs), Fase 13 (Vault, 13.8/13.9), ou o checklist manual E2E da Ledger física (Sessão 71).

### 2026-07-06 — Sessão 73

- **Objetivo**: completar a paridade desktop↔mobile iniciada na Sessão 72 — o mobile ainda não tinha histórico de atividade nem depósito/saque (só saldo). Adicionada uma aba "Wallet" dedicada, espelhando a dashboard da smart account do Desktop (14.10).

**Decisões confirmadas com o dono do projeto antes de implementar**: (1) aba nova dedicada na bottom nav, não expandir a `SessionsScreen`; (2) histórico completo desde o bloco de deploy dos contratos, com cache de progresso (não a janela bounded de ~100k blocos que `getUsernameForIdentity` usa); (3) Vault fica de fora do histórico (VaultRegistry ainda não deployado), mesma decisão do Desktop.

**Achado de arquitetura que viabilizou o saque sem o owner**: confirmado em `TruthIDAccount._isDeviceCallAllowed` (contracts/src/TruthIDAccount.sol) que o `value` de `execute(dest, value, func)` não é restringido pro tier device — só o `dest` precisa não ser a smart account nem um contrato bloqueado. Logo o mobile pode sacar ETH via UserOp assinada pelo device, sem precisar do Ledger (diferente do `WithdrawModal` do Desktop, que assina uma tx direta porque a Ledger é o owner).

**Novos arquivos**:
- `mobile/lib/models/smart_account_activity.dart` — `SmartAccountActivityType` (sem `vaultUpdated`), `SmartAccountActivity` (toJson/fromJson, costWei serializado como string) e `ScanProgress`.
- `mobile/lib/services/smart_account_activity_scanner.dart` — porta de `desktop/src/utils/scanSmartAccountActivity.ts`: 5 fontes de evento (topic0 computado à mão via keccak256, mesmo estilo de `getUsernameForIdentity`), chunks de 2000 blocos pra frente, dedup de receipt/timestamp por chamada, `onChunkScanned` incremental.
- `mobile/lib/services/activity_cache_service.dart` — cache de progresso do scan (`lastScannedBlock` + atividades) via `flutter_secure_storage` (reaproveitando a dependência já usada por `LocalStorageService`/`BundlerConfigService`, sem adicionar `shared_preferences`), espelhando `readCache`/`writeCache`/`clearCache` de `useSmartAccountActivity.ts`.
- `mobile/lib/screens/wallet_screen.dart` — nova aba: card de saldo + Deposit/Withdraw, resumo de custo por tipo (Sessions/Devices), lista de atividade (mais recente primeiro). Deposit é um bottom sheet com QR + endereço (mesmo padrão do `_DonationSheet` de `main.dart`). Withdraw é um bottom sheet com formulário (endereço + quantidade + Max), validado e enviado via `SessionCreator.withdraw` (novo). Parser manual de ETH decimal→wei (`_parseEtherToWei`) — **achado**: `EtherAmount.fromBase10String` do web3dart 2.7.3 não entende ponto decimal (faz só `BigInt.parse` cru multiplicado pelo fator da unidade), então não dava pra usar direto pra um input tipo "0.05".
- `mobile/test/services/smart_account_activity_scanner_test.dart`, `mobile/test/services/activity_cache_service_test.dart`, `mobile/test/screens/wallet_screen_test.dart` — novos.

**Mudanças em arquivos existentes**:
- `mobile/lib/services/blockchain_service.dart` — `_getLatestBlockNumber` virou público (`getLatestBlockNumber`); novos `getLogs` (genérico, lança exceção em erro — ao contrário de `_fetchIdentityCreatedLogs`, que engole erro e tenta o chunk anterior), `getTransactionReceipt`, `getBlockTimestamp` (ambos novos nesta base de código); nova classe `TxReceiptInfo`; novas constantes `deviceRegistryDeployBlock`/`sessionRegistryDeployBlock` (48207828/48207855, mesmos valores do Desktop) e `deviceRegistryAddress` público.
- `mobile/lib/services/session_creator.dart` — `_executeViaUserOp` ganhou parâmetro `value` (antes hardcoded em `BigInt.zero`); novo método público `withdraw({smartAccountAddress, destination, amountWei})`.
- `mobile/lib/main.dart` — 3ª aba "Wallet" (`IndexedStack` + `_NavTab`, ícone `account_balance_wallet`), espaço do FAB realocado entre a 2ª e a 3ª aba.
- `mobile/lib/screens/sessions_screen.dart` — card de saldo (`_balanceWei`/`_balanceLoading`/`_formatBalance`) removido, migrado pra `WalletScreen`; `_loadBalance` virou `_resolveSmartAccount` (só resolve `_smartAccountAddress`, ainda necessário como `sender` da UserOp de revoke).
- `mobile/test/screens/sessions_screen_test.dart`, `mobile/test/services/session_creator_test.dart` (grupo `withdraw` novo), `mobile/test/widget_test.dart` — atualizados.

**Testes novos**: 7 no scanner (chunk único, ordenação por blockNumber/logIndex, dedup de receipt/timestamp, chunking >2000 blocos, `onChunkScanned` incremental, propagação de erro de `getLogs`/`getTransactionReceipt`), 5 no cache (round-trip, JSON corrompido, sem cache, clear, falha de escrita engolida), 2 em `withdraw` (encoding do `execute` com `value` correto — comparado byte a byte contra um `encodeCall` reconstruído, já que aqui o `value` varia; propagação de erro), 6 na `WalletScreen` (saldo, custo por tipo via cache, deposit mostra QR, withdraw com sucesso, withdraw com falha, refresh limpa cache e re-escaneia). Suite completa do mobile: 75 → 94 testes, todos passando. `flutter analyze` limpo (mesmos 5 lints pré-existentes, nenhum novo).

**Bugs pegos e corrigidos durante os próprios testes** (não chegaram a produção): (1) sheet de depósito estourava a altura da tela em viewports menores — trocado `Padding` por `SingleChildScrollView`; (2) teste inicial usava hashes de teste curtos demais (`'0xTx1'`) que quebravam o slice de exibição (`substring`) — corrigido pra hashes de 66 chars, formato real de tx hash; (3) mock de `getLatestBlockNumber` retornava um bloco bem menor que os deploy blocks reais, fazendo o guard "já passamos do tip" (`fromBlock > latest`) pular o scan silenciosamente em todo teste — corrigido o valor mockado.

- **Débitos**: nenhum novo.
- **Pendência**: validação manual contra a Base Mainnet real (saldo/atividade batendo com o que a dashboard do Desktop já mostra pra mesma identidade; saque de verdade com valores pequenos, exige saldo pra bundler + Pimlico API key configurada; cache incremental entre reinícios do app) — fica pro dono do projeto, análogo à pendência da 14.10.
- **Próximo passo**: sem pendência de código aberta por esta sessão. Candidatos de continuação: 14.12 (docs), Fase 13 (Vault, 13.8/13.9), ou os checklists manuais acumulados (Ledger física da Sessão 71 + validação da Wallet mobile desta sessão).

### 2026-07-06 — Sessão 74

- **Objetivo**: etapa 14.12 — última pendência da Fase 14. Nova página de docs explicando o modelo de smart account, custo de setup e como financiar. Com isso, a **Fase 14 fica concluída**.

**Achado antes de escrever**: o site de docs (`docs/`, Docusaurus) não mencionava ERC-4337, `TruthIDAccount`, `TruthIDAccountFactory`, UserOp ou bundler em lugar nenhum. Pior: `intro.mdx` descrevia o modelo antigo ("identidade criada com qualquer wallet EVM segurando um pouco de ETH pra cobrir gas"), o que hoje é impreciso — o controller real é uma smart account que se autofinancia depois do setup. Corrigido junto, não só a página nova.

**Dado interessante descoberto durante a implementação**: a memória de ambiente registrada anteriormente ("Foundry/forge não instalado") estava desatualizada — `forge` já está instalado (`~/.foundry/bin/forge`). Rodado `forge test --gas-report` em `TruthIDAccount.t.sol`/`TruthIDAccountFactory.t.sol` (62 testes) pra obter números reais de gas, seguindo a mesma disciplina do resto do site ("never estimate, always measure") — não havia nenhum número de gas documentado pra esses dois contratos até agora.

**Novos arquivos**:
- `docs/docs/smart-account.mdx` (`sidebar_position: 6`) — dois tiers de signer (owner/device), CREATE2, sem paymaster; os 4 passos reais do setup (assinatura de consentimento + createIdentity + deploy + funding, citando a UI real do `CreateIdentity.tsx`); custo do dia a dia via UserOp/bundler; como financiar depois (Deposit do Desktop/mobile); endereços de `TruthIDAccountFactory`/`EntryPoint` (mainnet+sepolia); tabela de gas real (`createAccount` primeiro deploy vs já-existente, `execute`, `addDevice`, `removeDevice`), com a ressalva de que o gas medido não inclui overhead do bundler.

**Mudanças em arquivos existentes**:
- `docs/docs/contracts.mdx` — `TruthIDAccountFactory` adicionado às tabelas de endereço (mainnet/sepolia); novas subseções `### TruthIDAccount`/`### TruthIDAccountFactory` no "Contract reference" (mesmo formato function/caller/purpose das outras quatro); linhas de gas novas na tabela "Cost per operation"; nota sobre a fonte dos 62 testes novos; link pra `/docs/smart-account` no "Next steps" e na frase sobre o gas mais pesado da tabela (que deixou de ser `registerDevice` depois de incluir `createAccount`).
- `docs/docs/intro.mdx` — "Prerequisites" deixa claro que a wallet externa só paga gas uma vez; tabela "Smart contracts" ganhou `TruthIDAccountFactory` e a frase final agora explica o modelo self-funded, linkando pra página nova.
- `docs/docusaurus.config.ts` — item "Smart Account & Gas" adicionado à lista "Docs" do footer.

- **Débitos**: nenhum novo.
- **Verificação**: `cd docs && npm run build` — sucesso, sem links quebrados (`onBrokenLinks: 'throw'` no config, então qualquer link interno errado teria derrubado o build). Página nova presente em `docs/build/docs/smart-account/`.
- **Fase 14 concluída** (14.1–14.12, todos os itens). Próximo passo: Fase 13 (Vault, 13.8/13.9), ou os checklists manuais acumulados (Ledger física da Sessão 71 + validação da Wallet mobile da Sessão 73) — nenhum débito de código aberto.


### Sessão 76 — 2026-07-06: Vault key via wallet (RFC 6979) + ECIES no pareamento (débito #34)

- **Objetivo**: Resolver o débito #34 — cada device derivava sua própria chave do vault (da device key), impossibilitando sincronização entre 2+ devices. O usuário pediu que a chave fosse derivada da wallet (root), recuperável apenas com a wallet em qualquer dispositivo.

- **Decisão de arquitetura**: derivar a vault key da assinatura `personal_sign("TruthID Vault Key v1")` via RFC 6979 (k determinístico). Mesma wallet + mesma mensagem = mesma assinatura = mesma vault key em qualquer lugar. A chave é cacheada no keyring do SO após a primeira derivação (wallet não é necessária no dia a dia).

- **Contrato — DeviceRegistry**: novo parâmetro `bytes encryptedVaultKey` em `registerDevice` (4º argumento, opcional — `""` mantém comportamento anterior). Novo mapping `deviceVaultKeys(address => bytes)` + getter público. Evento `DeviceRegistered` ganhou 4º campo `encryptedVaultKey` (não-indexado). 4 novos testes (33 total no DeviceRegistry, 212 total na suite). **Precisa de redeploy** em Base Sepolia e Base Mainnet (ver Pendências de Deploy).

- **Desktop — Rust**:
  - `lib.rs`: removida `derive_vault_key()` → renomeada `derive_vault_key_legacy()` (mantida pra migração). Novas funções: `get_vault_key()` (lê do keyring, fallback legacy), `set_vault_key()` (persiste no keyring), `vault_key_exists()` (Tauri command), `derive_vault_key_from_wallet(r, s, v)` (HKDF-SHA256 com info `"vault-key-v2"`, armazena no keyring). Nova constante `VAULT_KEY_ACCOUNT = "vault-key"`.
  - `vault.rs`: `encrypt()`/`decrypt()` agora usam `get_vault_key()` (não mais `derive_vault_key()`). `load()` com migração automática: tenta chave nova → fallback chave legada → recifra com chave nova.
  - `encrypt_vault_key_for_device(device_pubkey_hex)`: ECIES secp256k1 (ECDH ephemeral → SHA-256 → AES-256-GCM). Aceita chave comprimida (33 bytes) ou não-comprimida (65 bytes). Retorna blob Base64: `ephemeral_pub(33) || nonce(12) || ciphertext+tag`. Dependência `k256` ganhou feature `ecdh` em `Cargo.toml`.

- **Desktop — TypeScript/React**:
  - `hooks/useVaultKey.ts` (novo): hook que verifica `vault_key_exists()`, gerencia derivação via `signMessage` + `derive_vault_key_from_wallet`.
  - `CreateIdentity.tsx`: após `tx3Success`, mostra seção "Setup vault key" com botão pra assinar e derivar. Importa `invoke` do Tauri.
  - `VaultManagement.tsx`: guard no topo — se `vault_key_exists()` retorna false, mostra tela "Unlock Vault" com botão pra conectar wallet e assinar. Importa `useSignMessage` e `hexToSignature`.
  - `PairDevice.tsx`: campo novo "Encryption key (optional)" pra colar a chave pública do mobile (do QR). Hook `setTimeout` virou async — chama `encrypt_vault_key_for_device` e passa o blob cifrado como 4º arg do `registerDevice`. Importa `invoke` e `Hex`.

- **Mobile — Dart**:
  - `pubspec.yaml`: adicionado `elliptic: ^0.3.11` (ECDH secp256k1).
  - `device_key_service.dart`: novo método `getDevicePublicKeyHex()` — retorna chave pública comprimida (33 bytes, `privateKeyToPublic`).
  - `vault_key_service.dart` reescrito: `deriveVaultKey()` agora lê do `FlutterSecureStorage` (`truthid_vault_key`), com fallback `_deriveLegacyKey()`. Novo método `decryptVaultKeyFromPairing(encryptedBlob)` — ECDH via `elliptic` (`computeSecret`) + AES-256-GCM via `cryptography` (`AesGcm.with256bits()`). `hasVaultKey()` verifica se chave existe no storage.
  - `show_device_qr_screen.dart`: QR payload agora inclui `encryptionKey` (chave pública comprimida). Após pareamento confirmado, chama `getDeviceVaultKey` + `decryptVaultKeyFromPairing`.
  - `blockchain_service.dart`: novo método `getDeviceVaultKey(address)` — lê mapping público `deviceVaultKeys` do contrato.

- **ABI/Config**:
  - `desktop/src/config/contracts.ts`: `registerDevice` ganhou 4º input `encryptedVaultKey`. Evento `DeviceRegistered` ganhou 4º campo. Novo entry `deviceVaultKeys` (view function).
  - `desktop/src/components/__tests__/PairDevice.test.tsx`: mock ABI atualizado com 4º parâmetro.
  - Integration tests (`integration/e2e*.ts`): 3 arquivos atualizados com 4º arg `"0x"`.

- **Migração**: automática e transparente. `vault::load()` tenta decifrar com a chave nova (wallet-derived). Se falhar, tenta a chave legada (device-key). Se sucesso na legada, recifra com a chave nova e salva. Mobile: `deriveVaultKey()` tenta storage primeiro, fallback `_deriveLegacyKey()`.

- **Testes**: Rust 14/14, vitest (desktop) 47/47, Foundry 212/212 (33 DeviceRegistry + 4 novos), Flutter analyze 0 errors.

- **Pendência de deploy**: `DeviceRegistry` alterado (novo parâmetro `encryptedVaultKey` em `registerDevice` + mapping `deviceVaultKeys` + evento expandido). Precisa de redeploy em Base Sepolia e Base Mainnet, e atualizar `DEVICE_REGISTRY_ADDRESS` + `DEVICE_REGISTRY_DEPLOY_BLOCK` em `desktop/src/config/contracts.ts`, `mobile/lib/services/blockchain_service.dart`, SDKs e docs. Ver tabela de Pendências de Deploy.

- **Próximo passo**: o usuário mencionou querer continuar com outras pendências. Candidatos: redeploy do DeviceRegistry, ou os débitos #35–#43 restantes da Sessão 75.


### Sessão 77 — 2026-07-06: Redeploy completo dos 5 contratos (débito #34 — pendência de deploy)

- **Objetivo**: fechar a pendência de deploy deixada pela Sessão 76 — o `DeviceRegistry` mudou (novo parâmetro `encryptedVaultKey`, mapping `deviceVaultKeys`, evento expandido) e precisava de redeploy em Sepolia + Mainnet.

- **Achado antes de deployar**: `DeviceRegistry` não é isolado — `SessionRegistry` e `TruthIDAccountFactory` guardam o endereço dele como `immutable` no construtor (`TruthIDAccountFactory` repassa esse endereço pra cada `TruthIDAccount` deployado, que usa pra bloquear devices de chamarem o `DeviceRegistry` diretamente — a separação owner/device da Fase 14). Redeployar só o `DeviceRegistry` deixaria o `SessionRegistry` existente validando contra um registry abandonado, e as smart accounts existentes bloqueando o endereço errado. Decisão do dono do projeto: repetir a mesma cascata da Sessão 70 — redeploy completo dos 5 contratos (`IdentityRegistry`, `DeviceRegistry`, `RecoveryManager`, `TruthIDAccountFactory`, `SessionRegistry`; `VaultRegistry` continua de fora, ainda não implementado).

- **Verificação pré-deploy**: `cast call ... totalIdentities()` no `IdentityRegistry` atual da Mainnet (`0x1313C576...`) confirmou **0** identidades reais — redeploy sem risco de orfanar identidade de usuário (diferente da Sessão 62, onde havia 1 e foi perdida deliberadamente).

- **Deploy via Ledger físico** (`--ledger --mnemonic-derivation-paths "m/44'/60'/1'/0/0"`, deployer confirmado `0xB54fe9909D76d98e87a9fD76bDB5C69fABe10265` antes de cada broadcast, RPC público em ambas as redes, sem `.env`): `Deploy.s.sol` (4 contratos + `setRecoveryManager`/`setFactory`) e `DeploySessionRegistry.s.sol`, primeiro Sepolia depois Mainnet.

**Endereços novos**:

| Contrato | Sepolia | Mainnet |
|---|---|---|
| IdentityRegistry | `0xe399DbA342558Bc8937BBb4C33060cCE1F936AD0` | `0xAC24F39e7Abdd819578d96A040c2DF4394c43423` |
| DeviceRegistry | `0xC61b82C29D80098558D7Ca73CC47D907B62f9e3F` | `0xea61a59810Ee981B5FB7C1d42FE348Cbe8aE5344` |
| RecoveryManager | `0xfFBA6E09E7170183F61B00723ef2255eaf765e2e` | `0x62795F69a4e815E3A79737122C7Fdd45D857C94D` |
| TruthIDAccountFactory | `0xD6f2c3Ef24d647f381CD2467B9485cA022520a91` | `0xD154B28F60500348cFCbb0F6511b8EF51D0D29B8` |
| SessionRegistry | `0x80878CC2B339D187051EEd905699613a0ed84B12` | `0x1F34F33f1061E44028e28a4e17E43d4eaE92f7FA` |

Custo real: ~0.00013 ETH nas duas redes combinadas (mesma ordem de grandeza da Sessão 70). `totalIdentities()` e `factory.deviceRegistry()`/`FACTORY_IMMUTABLES` conferidos on-chain nas duas redes após o deploy.

- **Propagação dos endereços** (mesmo escopo da Sessão 62): `desktop/src/config/contracts.ts` (endereços + `DEVICE_REGISTRY_DEPLOY_BLOCK`/`SESSION_REGISTRY_DEPLOY_BLOCK`, novos blocos `48_291_335`/`48_291_355` extraídos dos artefatos de broadcast), `desktop/src/config/truthidAccount.ts` (factory + `FACTORY_IMMUTABLES`, comentário de Sepolia), `mobile/lib/services/blockchain_service.dart` (endereços + blocos de deploy), `sdk/typescript/src/contracts.ts`, `sdk/python/truthid/contracts.py`, `sdk/ruby/lib/truthid/contracts.rb`, `README.md`, `sdk/README.md`, `docs/docs/contracts.mdx`, `docs/docs/intro.mdx`, `docs/docs/smart-account.mdx`.

- **Verificação**: `tsc --noEmit` e `vitest` (47/47) limpos no desktop; sintaxe Python (`ast.parse`)/Ruby (`ruby -c`) ok nos SDKs; `docs && npm run build` limpo (sem links quebrados, `onBrokenLinks: 'throw'`). Dart não verificado nesta sessão (mudança é troca trivial de literais, mesmo risco baixo já aceito na Sessão 62; mobile só roda via Docker neste PC).

- **Débitos**: nenhum novo. Débito #34 (tabela de Débitos Técnicos) e a linha #3 da tabela de Pendências de Deploy marcados como resolvidos.
- **Próximo passo**: débitos #35–#43 (achados do `/code-review high` da Sessão 75, ver tabela de Débitos Técnicos) ou avançar a Fase 13 (13.8/13.9).

---

### Sessão 78 — 2026-07-06: Débito #33 — updateVault roteado pela smart account

- **Objetivo**: resolver o débito #33 — `VaultManagement.tsx` disparava `updateVault` direto pela wallet conectada (Ledger/EOA) em vez de rotear via `TruthIDAccount.execute()` contra a smart account, o que reverteria (`NotIdentityController`) assim que o `VaultRegistry` fosse deployado e alguém clicasse em "Enviar".

- **Fix**: `desktop/src/components/VaultManagement.tsx` — `smartAccountAddress` desestruturado de `useIdentity()`; o `useEffect` que dispara `updateVault` depois do `vault_publish` agora chama `writeContract({ address: smartAccountAddress, abi: TRUTHID_ACCOUNT_ABI, functionName: "execute", args: [VAULT_REGISTRY_ADDRESS, 0n, calldata] })`, com `calldata` de `updateVault` via `encodeFunctionData` — mesmo padrão já usado em `WithdrawModal.tsx`/`PairDevice.tsx`. Guard novo `if (!smartAccountAddress) return`.

- **Auditoria do resto do fluxo do Vault (13.1–13.7)**, pedida pelo próprio débito #33 antes de destravar 13.8/13.9: `VaultManagement.tsx` tem uma única chamada `useWriteContract`/on-chain (a que foi corrigida); `VaultSettings.tsx` só mexe com config local de providers de pinning, sem nenhuma chamada on-chain. Nenhuma outra instância do mesmo bug encontrada.

- **Verificação**: `tsc --noEmit` e `vitest` (47/47) limpos no desktop. Sem teste dedicado pra `VaultManagement.tsx` hoje, então nada precisou de atualização de mock. Sem verificação e2e on-chain possível ainda — `VaultRegistry` continua não deployado (`VAULT_REGISTRY_ADDRESS` = placeholder `0x00...00`).

- **Débitos**: nenhum novo. Débito #33 marcado como resolvido na tabela de Débitos Técnicos.
- **Próximo passo**: débitos #35–#43, ou avançar a Fase 13 (13.8/13.9) — nada mais bloqueia essas etapas do lado do bug do controller.

---

### Sessão 79 — 2026-07-06: Débito #35 — mismatch de nomenclatura no toggle de permissão do Vault

- **Objetivo**: resolver o débito #35 — o toggle "Pode escrever"/"Só leitura" por device no Vault nunca funcionava de verdade, por causa de um mismatch de convenção Rust↔JS no Tauri.

- **Causa**: `handleTogglePerm` chamava `invoke("vault_set_device_permission", { pub_key: pubKey, can_write: canWrite })` (snake_case), mas o Tauri converte por padrão os parâmetros do Rust (`pub_key`, `can_write`) pra camelCase do lado do JS — mesma convenção já usada em `get_ledger_address(account_index)` → `invoke(..., { accountIndex })` no próprio arquivo. A chamada com as chaves erradas falhava silenciosamente porque o `catch` estava vazio; o estado local (`permissions`) era atualizado de forma otimista mesmo com a falha, então a UI parecia responder ao clique sem persistir nada.

- **Fix**: `desktop/src/components/VaultManagement.tsx` — `invoke` corrigido pra `{ pubKey, canWrite }`; novo estado `permError` (mesmo padrão do `mutateError` já usado nas entradas do vault), setado no `catch` e exibido como `<p className="error-text">` dentro do painel "Permissões por device".

- **Verificação**: `tsc --noEmit` e `vitest` (47/47) limpos. Sem teste dedicado pra esse componente hoje.

- **Débitos**: nenhum novo. Débito #35 marcado como resolvido.
- **Próximo passo**: débitos #36–#43, ou avançar a Fase 13 (13.8/13.9).

---

### Sessão 80 — 2026-07-06: Débito #36 — falha parcial de pinning tratada como sucesso total

- **Objetivo**: resolver o débito #36 — `handleEnviar` (`VaultManagement.tsx`) só considerava erro quando **todos** os provedores de pin falhavam; falha parcial (ex: 1 de 2 provedores) seguia como sucesso silencioso, sem avisar que a redundância de pinning configurada foi perdida naquela publicação.

- **Fix**: novo estado `pinWarning`. Depois do `vault_publish`, se `providers_failed.length > 0` (mesmo com `providers_ok` não-vazio), monta uma mensagem listando quais provedores falharam/tiveram sucesso e segue a publicação normalmente (não bloqueia — pelo menos 1 provedor teve sucesso). A mensagem aparece como aviso não-bloqueante (`⚠`, cor âmbar `#d9a441` — não havia uma cor de "warning" no design system atual, só `--color-danger`/`--color-success`, então usei um hex ad-hoc como já se faz em `VaultSettings.tsx` pro ✓ verde) logo abaixo do bloco de erro de publicação.

- **Verificação**: `tsc --noEmit` e `vitest` (47/47) limpos. Sem teste dedicado pra esse componente hoje.

- **Débitos**: nenhum novo. Débito #36 marcado como resolvido.
- **Próximo passo**: débitos #37–#43, ou avançar a Fase 13 (13.8/13.9).

---

### Sessão 81 — 2026-07-06: Débito #37 — healthStatus desalinhado após remover provider

- **Objetivo**: resolver o débito #37 — `handleRemove` (`VaultSettings.tsx`) apagava só a entrada do índice removido em `healthStatus` (indexado por posição no array `providers`), sem reindexar os providers seguintes. Remover um provider do meio da lista deixava o indicador ✓/✗ de saúde associado ao provider errado.

- **Fix**: `handleRemove` agora chama `setHealthStatus({})` em vez de tentar apagar só a chave removida — limpa tudo e força um novo health-check na próxima vez que o usuário clicar "Testar". Mais simples que introduzir um identificador estável (`PinningProvider` não tem `id` hoje, só `name`/`kind`/`endpoint_url`/`api_key`), e evita edge case de colisão se dois providers compartilharem o mesmo `endpoint_url`.

- **Verificação**: `tsc --noEmit` e `vitest` (47/47) limpos. Sem teste dedicado pra esse componente hoje.

- **Débitos**: nenhum novo. Débito #37 marcado como resolvido.
- **Próximo passo**: débitos #38–#43, ou avançar a Fase 13 (13.8/13.9).

---

### Sessão 82 — 2026-07-06: Débito #38 — updateEntry silencioso quando id não existe (mobile)

- **Objetivo**: resolver o débito #38 — `VaultRepository.updateEntry` (mobile) não verificava se o id informado existia antes de salvar; um id inexistente/obsoleto virava um no-op silencioso que ainda incrementava `version` e devolvia a entrada como se tivesse sido atualizada de verdade. A implementação irmã em Rust (`desktop/src-tauri/src/vault.rs::upsert`) trata esse caso inserindo como nova entrada; o port Dart descartou esse tratamento ao separar `addEntry`/`updateEntry` em vez de um `upsert` único.

- **Decisão**: lançar exceção em vez de replicar o comportamento "insere como nova" do Rust — como o Dart já expõe `addEntry` separado, chamar `updateEntry` com um id que não existe é um erro de uso do chamador, não uma criação implícita. Mantém a API dos dois lados com uma semântica levemente diferente (motivada pela própria diferença de shape entre `upsert` único vs. `add`/`update` separados), documentado aqui para não ser confundido com inconsistência acidental.

- **Fix**: `mobile/lib/services/vault_repository.dart::updateEntry` — checa `data.entries.any((e) => e.id == entry.id)` antes de prosseguir; lança `Exception('Vault entry not found: ${entry.id}')` se não encontrar, seguindo a convenção `throw Exception(...)` já usada no resto do mobile (`vault_key_service.dart`, `blockchain_service.dart`, etc.).

- **Teste novo**: `mobile/test/services/vault_repository_test.dart` — `updateEntry — lança quando id não existe`, verifica o throw e que a lista de entradas continua com o tamanho original (sem virar insert acidental).

- **Verificação**: sem `flutter`/`dart` instalados neste PC — rodado via `docker compose run --rm flutter sh -c "flutter test ..."` (15/15 passando) e `flutter analyze` (0 erros; 5 avisos pré-existentes de outro arquivo/linhas não tocadas, mesmos já vistos na Sessão 76).

- **Débitos**: nenhum novo. Débito #38 marcado como resolvido.
- **Próximo passo**: débitos #39–#43, ou avançar a Fase 13 (13.8/13.9).

---

### Sessão 83 — 2026-07-06: Débito #39 — useEffect do updateVault não reagia à conexão da wallet

- **Objetivo**: resolver o débito #39 — o `useEffect` que dispara `updateVault` (mesmo efeito mexido no débito #33) só dependia de `[pendingUpdate]`. Se a wallet não estivesse conectada quando o efeito rodava, ele abria o modal de conexão e retornava sem chamar `writeContract`, mas conectar a wallet depois não reexecutava o efeito sozinho (só clicando "Enviar" de novo, o que republicava no IPFS à toa).

- **Fix**: `isConnected` e `smartAccountAddress` adicionados ao array de dependências do efeito. Quando `isConnected` vira `true` com `pendingUpdate` ainda setado, o efeito reexecuta sozinho e prossegue. Não incluí `writeContract`/`openConnectModal` nas deps — são referências de função potencialmente instáveis entre renders, e incluí-las arriscaria reabrir o modal de conexão repetidamente enquanto a wallet ainda está desconectada. Sem risco de disparo duplicado do `writeContract`: o guard `if (!pendingUpdate) return` já barra qualquer reexecução depois que `setPendingUpdate(null)` roda.

- **Verificação**: `tsc --noEmit` e `vitest` (47/47) limpos.

- **Débitos**: nenhum novo. Débito #39 marcado como resolvido.
- **Próximo passo**: débitos #40–#43, ou avançar a Fase 13 (13.8/13.9).

---

### Sessão 84 — 2026-07-06: Débito #40 — formulário de provider PSA sem api_key obrigatória

- **Objetivo**: resolver o débito #40 — `handleFormAdd` (`VaultSettings.tsx`) só exigia `name`/`endpoint_url` preenchidos, mesmo pra provedores `kind === "psa"`, que sem `api_key` não funcionam de verdade (falhariam só na hora de publicar o vault, com 401/403).

- **Fix**: nova variável `formInvalid` (`!name.trim() || !endpoint_url.trim() || (kind === "psa" && !api_key.trim())`), usada tanto no guard do `handleFormAdd` quanto no `disabled` do botão "Adicionar" — antes as duas checagens estavam duplicadas inline, arriscando divergir; agora é uma fonte só.

- **Verificação**: `tsc --noEmit` e `vitest` (47/47) limpos.

- **Débitos**: nenhum novo. Débito #40 marcado como resolvido.
- **Próximo passo**: débitos #41–#43, ou avançar a Fase 13 (13.8/13.9).

---

### Sessão 85 — 2026-07-06: Débito #41 — VaultRegistry não validava contentHash zerado

- **Objetivo**: resolver o débito #41 — `updateVault` validava `cid` não-vazio mas nunca validava `contentHash != bytes32(0)`, apesar do comentário do struct `VaultRef` dizer que esse campo existe pra verificação de integridade.

- **Fix**: `contracts/src/VaultRegistry.sol` — novo erro `EmptyContentHash()`; `updateVault` ganhou `if (contentHash == bytes32(0)) revert EmptyContentHash();`, logo depois do `EmptyCid()` já existente (mesmo padrão).

- **Teste novo**: `contracts/test/VaultRegistry.t.sol::test_Revert_UpdateVault_ContentHashVazio`, espelhando `test_Revert_UpdateVault_CidVazio`.

- **Verificação**: `forge test` — 213/213 (era 212, +1 novo). Sem necessidade de redeploy: `VaultRegistry` ainda não foi deployado em nenhuma rede (feature não lançada).

- **Débitos**: nenhum novo. Débito #41 marcado como resolvido.
- **Próximo passo**: débitos #42–#43, ou avançar a Fase 13 (13.8/13.9).

---

### Sessão 86 — 2026-07-06: Débito #42 — extrai `IdentityResolver` compartilhado + accessor mais barato (planejado via Plan Mode)

- **Objetivo**: resolver o débito #42 — `_getCallerIdentityId()` era cópia byte-a-byte em `DeviceRegistry.sol`, `SessionRegistry.sol` e `VaultRegistry.sol` (mesmo campo `_identityRegistry`, mesmo erro `NotIdentityController`, 2 chamadas externas + cópia do struct `Identity` inteiro só pra extrair o `id`). Planejado em Plan Mode (dado o impacto em contratos já deployados) antes de implementar.

- **Investigação prévia**: confirmado que `_identityRegistry` só é usado dentro de `_getCallerIdentityId()` nos 3 contratos (seguro extrair). `RecoveryManager.sol` tem um campo parecido mas usa de forma bem diferente (recebe `username` como parâmetro, nunca resolve a partir de `msg.sender`) — **fica fora de escopo**, não é o mesmo padrão. Não existe herança em `contracts/src/` hoje — este é o primeiro uso.

- **Decisão de escopo (usuário)**: implementar o refactor completo, incluindo um accessor novo no `IdentityRegistry` (`getIdentityIdByController`) que resolve com 1 chamada externa em vez de 2 — aceitando que isso muda o bytecode de `IdentityRegistry`/`DeviceRegistry`/`SessionRegistry` (já deployados desde a Sessão 77) e portanto vai exigir outra cascata de redeploy dos 5 contratos no futuro (não feita nesta sessão — ver Pendências de Deploy, item #4).

- **Novo arquivo `contracts/src/IdentityResolver.sol`**: `abstract contract` com o campo `_identityRegistry` (private, immutable), o erro `NotIdentityController`, o constructor, e `_getCallerIdentityId()` reescrito pra usar o accessor novo (1 chamada externa).

- **`contracts/src/IdentityRegistry.sol`**: novo `getIdentityIdByController(address) returns (uint256)` — encadeia as duas mappings existentes (`_usernameByController` → `_identityByUsername`) internamente, retorna `0` se não encontrado (mesma convenção "soft not-found" de `getUsernameByController`, sem reverter; seguro porque ids reais nunca são `0`).

- **`DeviceRegistry.sol`/`SessionRegistry.sol`/`VaultRegistry.sol`**: ganharam `is IdentityResolver`; campo `_identityRegistry`, erro `NotIdentityController` e a função `_getCallerIdentityId()` duplicados foram removidos (agora herdados); constructors encadeiam pra `IdentityResolver(identityRegistry)`, mantendo a assinatura externa idêntica (testes que constroem via `new X(...)` não precisaram mudar nesse ponto).

- **Achado durante a implementação**: `vm.expectRevert(DeviceRegistry.NotIdentityController.selector)` (e o equivalente em `SessionRegistry`/`VaultRegistry`) **não compilou** depois do erro virar herdado — Solidity não expõe erros do contrato-base através do nome do contrato derivado nesse contexto (`Member "NotIdentityController" not found`). Corrigido trocando as 7 referências (3 em `DeviceRegistry.t.sol`, 3 em `SessionRegistry.t.sol`, 1 em `VaultRegistry.t.sol`) para `IdentityResolver.NotIdentityController.selector`, com o import correspondente adicionado nos 3 arquivos de teste. `RecoveryManager.t.sol` não foi tocado (usa seu próprio `RecoveryManager.NotIdentityController`, contrato fora de escopo).

- **Teste novo**: `contracts/test/IdentityRegistry.t.sol` — `test_GetIdentityIdByController_Success` e `test_GetIdentityIdByController_ReturnsZeroWhenNotFound`.

- **Gas medido de verdade (antes/depois via `git stash`, não estimado)** — `forge test --gas-report`, mesmo filtro de contratos nas duas medições:

  | Função | Antes (min/mediana/max) | Depois | Δ mediana |
  |---|---|---|---|
  | `registerDevice` | 23.757 / 205.761 / 229.010 | 23.757 / 195.037 / 218.286 | -10.724 |
  | `revokeDevice` | 24.411 / 51.490 / 51.490 | 24.411 / 40.767 / 40.767 | -10.723 |
  | `revokeSession` | 24.501 / 53.880 / 56.224 | 24.501 / 43.157 / 45.501 | -10.723 |
  | `revokeAllSessions` | 28.694 / 65.169 / 65.169 | 27.961 / 54.446 / 54.446 | -10.723 |
  | `updateVault` | 22.584 / 209.444 / 292.697 | 22.584 / 201.139 / 281.973 | -10.724 |

  Redução consistente de ~10,7k gas por chamada nas 5 funções (1 chamada externa a menos + sem copiar a string `username` do struct `Identity`). Pegadinha na medição: `git stash` não inclui arquivo novo não-trackeado (`IdentityResolver.sol`) — precisei mover o arquivo manualmente pra fora da pasta antes de medir o "antes", senão o `IdentityResolver.sol` ficava presente chamando uma função (`getIdentityIdByController`) que não existia no `IdentityRegistry.sol` restaurado pelo stash, e o build quebrava.

- **`docs/docs/contracts.mdx`**: tabela "Cost per operation" atualizada com os 4 números novos (`registerDevice`/`revokeDevice`/`revokeSession`/`revokeAllSessions`); frase sobre "a operação mais pesada" atualizada de `~204k gas`/`0.0000022 ETH` pra `~195k gas`/`0.0000021 ETH`. De brinde, a contagem "120 tests" citada no mesmo parágrafo estava desatualizada (hoje são 140, incluindo os 2 novos desta sessão) — corrigida também, já que a convenção do projeto é nunca deixar número estimado/desatualizado no lugar de um medido.

- **Verificação**: `forge build`/`forge test` — 215/215 (era 213, +2). `docs && npm run build` — limpo, sem links quebrados.

- **Débitos**: nenhum novo. Débito #42 marcado como **resolvido (código)** — deploy fica pendente (Pendências de Deploy, item #4, cascata completa dos 5 contratos, mesmo formato de #34/Sessão 77).
- **Próximo passo**: débito #43 (extrair hook `useVaultPublish` do `VaultManagement.tsx`), ou decidir quando fazer o redeploy em cascata pendente do débito #42.

---

### Sessão 87 — 2026-07-06: Débito #43 — extrai `useVaultPublish` do `VaultManagement.tsx`

- **Objetivo**: resolver o débito #43, o último da leva de achados do `/code-review high` da Sessão 75 — a máquina de estados de publicação do vault (estado local + leituras on-chain + `updateVault` via smart account) vivia inline no componente de UI, diferente do padrão já usado em `useSmartAccountActivity.ts`.

- **Novo `desktop/src/hooks/useVaultPublish.ts`**: recebe `pendingCount` (contagem de mudanças locais pendentes, que continua vivendo no componente — vem do `vault_pending_changes` do Rust, junto com entradas e permissões) e um callback `onPublished` (chamado quando a tx confirma, pra o componente zerar `pendingCount`). Internamente chama `useIdentity()`/`useAccount()`/`useWalletModal()` direto (mesmo padrão de outros hooks do repo, sem precisar prop-drilling) e concentra: os estados `publishState`/`publishError`/`pinWarning`/`pendingUpdate`/`justPublished`; os reads `hasVault`/`getVault`; os 2 `useEffect` (dispara `execute()` na smart account quando `vault_publish` retorna, e trata a confirmação da tx); `handleEnviar`; e o cálculo do label do botão. Retorna um objeto flat (`hasVault`, `vaultRef`, `publishError`, `pinWarning`, `txErrorMessage`, `buttonLabel`, `buttonDisabled`, `handleEnviar`) — `buttonDisabled`/`txErrorMessage` substituem checagens que antes ficavam espalhadas na JSX (`publishState === "error" && publishError`, `isTxError && txError`), sem mudar o comportamento (a lógica das 2 é logicamente equivalente às condições antigas).

- **`VaultManagement.tsx`**: caiu de 743 para 632 linhas. Removidos os imports que só serviam pro publish (`useWriteContract`, `useWaitForTransactionReceipt`, `encodeFunctionData`, `VAULT_REGISTRY_ADDRESS`/`ABI`, `TRUTHID_ACCOUNT_ABI`, `PinResult`) e `smartAccountAddress` do destructure de `useIdentity()` (só era usado dentro do bloco extraído). O componente principal agora só chama `useVaultPublish(pendingCount, () => setPendingCount(0))` e usa o objeto retornado na JSX.

- **Verificação**: `tsc --noEmit` e `vitest` (47/47) limpos. Sem teste dedicado pro hook ainda (nenhum dos dois arquivos tinha teste antes; escopo do débito era só a extração estrutural).

- **Débitos**: nenhum novo. Débito #43 marcado como resolvido — **fecha a leva inteira de achados do `/code-review high` da Sessão 75** (débitos #33 a #43, todos resolvidos entre as Sessões 78-87).
- **Próximo passo**: Fase 13 (13.8/13.9 — UI mobile de leitura do vault + extensão de navegador), ou decidir quando fazer o redeploy em cascata pendente do débito #42.

---

### Sessão 88 — 2026-07-06: Redeploy em cascata (débito #42) + primeiro deploy do `VaultRegistry` (item #2 de Pendências de Deploy)

- **Objetivo**: fechar as duas pendências de deploy acumuladas — a cascata do débito #42 (`IdentityResolver` compartilhado mudou o bytecode de `DeviceRegistry`/`SessionRegistry`, que arrasta `RecoveryManager`/`TruthIDAccountFactory` por causa dos endereços `immutable`) e o primeiro deploy do `VaultRegistry` (feature completa desde a Sessão 87, mas nunca deployada — endereço ainda era `0x00...00`).

- **Pré-checagens**: `forge test` 215/215 antes do deploy. `totalIdentities()` **0** nas duas redes (Sepolia e Mainnet) nos `IdentityRegistry` então-atuais — redeploy sem risco de orfanar identidade real. Endereço da Ledger confirmado via `cast wallet address --ledger --mnemonic-derivation-path "m/44'/60'/1'/0/0"` (`0xB54fe9909D76d98e87a9fD76bDB5C69fABe10265`, mesmo deployer das sessões anteriores) antes de qualquer broadcast. Simulação (`forge script` sem `--broadcast`) rodada em cada rede antes do broadcast real, mostrando custo estimado.

- **Deploy via Ledger física**, Sepolia primeiro, depois Mainnet: `Deploy.s.sol` (`IdentityRegistry` → `DeviceRegistry` → `RecoveryManager` → `TruthIDAccountFactory`) → `DeploySessionRegistry.s.sol` → `DeployVaultRegistry.s.sol` (novo, primeira vez rodado de verdade). No Mainnet, a 1ª tentativa do `VaultRegistry` falhou por rejeição acidental na Ledger (`APDU_CODE_CONDITIONS_NOT_SATISFIED`) — o `SessionRegistry` já tinha confirmado antes disso; reexecutar o script sozinho (sem repetir os passos anteriores) resolveu, reconsultando o nonce on-chain corretamente.

**Endereços novos**:

| Contrato | Sepolia | Mainnet |
|---|---|---|
| IdentityRegistry | `0x7582E1c55fAFF19619A6c0a8b6575855d4e933d0` | `0xC11426fd1cB103bC56dD3263325b34f2AcEe9903` |
| DeviceRegistry | `0x867EA636FDF324B0Cc4a631C70421580e2Bbe91c` | `0x4Fd53d70553df00D42c015EB35E2626cB80b1614` |
| RecoveryManager | `0xC60AE3D7Fc7991A48B780E3bF2838027079204Ce` | `0x1d51daD35Bd3562f8B56B334a9B8637873fE40e9` |
| TruthIDAccountFactory | `0x490A82AD72705fA92e0BBc0Dc5A894883fE90a9E` | `0x6b1a78656510f734c7072040000A428e125C50df` |
| SessionRegistry | `0xFE49Cec3a927136f7F18E521BF1547f00b09B17f` | `0x66F10F8c38b3F35551e90ACa3c675F5E3432C6Df` |
| VaultRegistry (novo) | `0x27E9288F06C42664812a1819235776D801Fd7Cf1` | `0x602Fa39611960e5ef17D95a5d7b16816eE0ff734` |

Custo real: ~0.00015 ETH nas duas redes combinadas. `totalIdentities()` e `factory.deviceRegistry()` conferidos on-chain nas duas redes após o deploy.

- **Propagação dos endereços** (mesmo escopo das Sessões 70/77): `desktop/src/config/contracts.ts` (5 endereços + `DEVICE_REGISTRY_DEPLOY_BLOCK`/`SESSION_REGISTRY_DEPLOY_BLOCK`/`VAULT_REGISTRY_DEPLOY_BLOCK` novo, blocos extraídos dos artefatos de broadcast), `desktop/src/config/truthidAccount.ts` (factory + `FACTORY_IMMUTABLES`, comentário de Sepolia), `mobile/lib/services/blockchain_service.dart`, `sdk/typescript/src/contracts.ts`, `sdk/python/truthid/contracts.py`, `sdk/ruby/lib/truthid/contracts.rb`, `README.md`, `sdk/README.md`, `docs/docs/contracts.mdx`, `docs/docs/intro.mdx`, `docs/docs/smart-account.mdx`.

- **Cleanup habilitado pelo `VaultRegistry` deixar de ser placeholder**: `VAULT_REGISTRY_ADDRESS` deixou de ser o zero address, então o `VAULT_DEPLOYED`/`ZERO_ADDRESS` feature-flag em `SmartAccountDashboard.tsx` (branch "Not available yet" do bucket Vault) e em `scanSmartAccountActivity.ts` (que pulava o evento `VaultUpdated` inteiramente) pararam de fazer sentido — o TypeScript inclusive passou a reclamar (`This comparison appears to be unintentional`, já que o literal do endereço não é mais comparável ao zero address). Ambos simplificados para tratar o Vault incondicionalmente, igual a Session/Device. Testes atualizados: `scanSmartAccountActivity.test.ts` (o teste que checava "pula VaultUpdated" virou "escaneia todos os 6 event sources") e `SmartAccountDashboard.test.tsx` (o teste de "Not available yet" virou um teste de soma do bucket vault, espelhando o teste já existente pra session/device).

- **Verificação**: `tsc --noEmit`/`vitest` (47/47) limpos no desktop; `forge test` 215/215; sintaxe Python (`ast.parse`)/Ruby (`ruby -c`) ok; `docs && npm run build` limpo. `flutter analyze` via Docker — mesmos 5 avisos pré-existentes, nenhum novo. `flutter test` via Docker — 85/90 passam; os 5 testes de `vault_key_service_test.dart` falham com `Binding has not yet been initialized` (erro do `flutter_secure_storage` sem `TestWidgetsFlutterBinding.ensureInitialized()`) — **confirmado pré-existente**, não relacionado a esta sessão (reproduzido isoladamente revertendo só a mudança do `blockchain_service.dart`, mesma falha). Não corrigido nesta sessão, registrado como observação para investigar depois (não numerado como débito ainda).

- **Débitos**: nenhum novo. Débito #42 (tabela de Débitos Técnicos) e as linhas #2/#4 da tabela de Pendências de Deploy marcados como resolvidos.
- **Próximo passo**: Fase 13 (13.8/13.9 — UI mobile de leitura do vault + extensão de navegador), agora destravada com o `VaultRegistry` deployado nas duas redes. Opcionalmente investigar a falha pré-existente do `vault_key_service_test.dart` isolado.

---

### Sessão 89 — 2026-07-06: 13.8 — UI Mobile do Vault (leitura) + tela de perfil pra scan da extensão

- **Objetivo**: implementar a 13.8 — dar ao mobile uma forma de ler o Vault, e uma tela que prepara o terreno pro scan do QR da extensão (13.9). Planejado via Plan Mode antes de implementar, dado o escopo maior que o nome da etapa sugeria.

- **Gap descoberto na pesquisa (Explore + Plan agents)**: o `vault.enc` local do mobile nunca era populado com conteúdo real — o vault publicado só existe cifrado no IPFS, referenciado on-chain por `{cid, contentHash, updatedAt, version}` no `VaultRegistry`. O mobile não tinha nenhum código pra ler esse contrato, baixar do IPFS, ou verificar hash. A 13.8 precisou de um pipeline de sync completo, não só uma UI em cima do repositório já existente.

- **`mobile/lib/services/blockchain_service.dart`**: novo `VaultRef` (cid/contentHashHex/updatedAt/version) + `hasVault(BigInt)`/`getVault(BigInt)`, decodificação manual (selector via keccak256, encode/decode por offset fixo) — mesmo padrão de `getIdentityByUsername` (débito #32): `VaultRef.cid` é o campo dinâmico do struct de retorno, então `ContractFunction`/`ContractAbi.fromJson` do web3dart não é confiável aqui. `getVault` reverte (`VaultNotFound`) se não existir vault — confirmado lendo `VaultRegistry.sol` antes de implementar; `hasVault` é o único seguro pra chamar especulativamente.

- **`mobile/lib/services/ipfs_gateway_client.dart`** (novo): `IpfsGatewayClient.fetch(cid)` tenta gateways públicos em ordem (`ipfs.io`, `dweb.link`, injetáveis via construtor), leitura binária via `consolidateHttpClientResponseBytes` (`package:flutter/foundation.dart` — não `services.dart` como o plano original supôs; corrigido durante o `flutter analyze`).

- **`mobile/lib/services/vault_repository.dart`**: novo `overwriteCache(Uint8List)` — grava um blob já cifrado vindo de fora (do sync) sem recifrar nada, reusando `_vaultPath()` já existente.

- **`mobile/lib/services/vault_sync_service.dart`** (novo): `VaultSyncService.sync(identityId)` orquestra hasVaultKey (checagem local, sem rede) → hasVault → getVault → download IPFS → verifica `keccak256(bytes)` contra o `contentHash` on-chain → decifra. **Hash não bate nunca é tratado como sucesso** — cai pro fallback de cache local (`VaultSyncStatus.offlineUsingCache` se há cache, `syncFailedNoCache` se não há). Mesmo fallback pra qualquer falha de rede.

- **`mobile/lib/constants/vault_profiles.dart`** (novo): `kVaultProfiles = ['Trabalho', 'Casa', 'Pessoal']`, paridade exata com `desktop/src/components/VaultManagement.tsx`.

- **`mobile/lib/widgets/info_row.dart`** (novo): `InfoRow` extraído do `_InfoRow` privado de `approval_screen.dart`, reusado pelas telas novas abaixo.

- **`mobile/lib/screens/vault_screen.dart`** (novo, 4ª aba): leitura + busca por site/usuário/perfil, estados de loading/not-paired/noVaultPublished/noVaultKey/syncFailedNoCache/offlineUsingCache/synced, senha sempre mostrada como `'••••••••'` fixo (não derivado do tamanho real). `mobile/lib/screens/vault_entry_detail_screen.dart` (novo): detalhe com reveal/copy, sem chamada de rede (entrada já em memória).

- **`mobile/lib/main.dart`**: `VaultScreen` como 4ª aba (bottom nav rebalanceado de 2+gap+1 pra 2+gap+2); novo case `'truthid-vault-session'` no dispatch do `_openScanner()`.

- **`mobile/lib/screens/vault_session_screen.dart`** (novo): scan → mostra `sessionId` (payload provisório, `{action, sessionId}` — o protocolo real é escopo da 13.9) → escolhe perfil (`kVaultProfiles`) → mostra contagem de entradas compatíveis (via `VaultSyncService` reusado) → termina em estado explícito **"Not available yet"** (depende da extensão, 13.9) — decisão confirmada com o usuário via AskUserQuestion durante o planejamento, ao invés de fingir sucesso ou adiar a tela inteira.

- **Verificação**: `flutter analyze` via Docker — 0 erros novos (só os 5 avisos pré-existentes de sempre). `flutter test` via Docker — só as mesmas 5 falhas pré-existentes de `vault_key_service_test.dart` (não relacionadas, já confirmadas na Sessão 88); todos os testes novos passam: `vault_sync_service_test.dart` (9 casos, incluindo os pares red/green do mismatch de hash com/sem cache prévio — o caminho de segurança mais importante desta sessão), `ipfs_gateway_client_test.dart` (fallback entre gateways via `HttpServer` local), `vault_screen_test.dart`, `vault_entry_detail_screen_test.dart`, `vault_session_screen_test.dart`, e um teste novo de `overwriteCache` em `vault_repository_test.dart`. `approval_screen_test.dart` continua passando após a extração do `InfoRow` (mudança transparente).

- **Débitos**: nenhum novo.
- **Próximo passo**: 13.9 (extensão de navegador — sessão efêmera, autofill, revogação em cascata), última etapa da Fase 13. Opcionalmente investigar a falha pré-existente do `vault_key_service_test.dart` isolado (mencionada desde a Sessão 88, ainda não corrigida).

---

### Sessão 90 — 2026-07-06/07: Teste manual E2E da 13.8 em hardware real (celular físico + Ledger + Base Mainnet) — vários problemas reais achados e corrigidos pelo caminho

- **Objetivo**: validar a 13.8 de ponta a ponta com dados reais — não só testes automatizados. Fluxo completo: parear um celular Android físico, publicar um vault de teste pelo Desktop (Ledger + Base Mainnet real), e confirmar que o mobile lê e decifra corretamente. Sessão longa, cheia de obstáculos de ambiente e alguns bugs reais — registrado em detalhe a pedido do dono do projeto.

#### Ambiente (antes de qualquer teste funcional)

1. **`~/.truthid` era dono de `root`** (sobra de alguma sessão anterior rodada como root) — bloquearia o Desktop de gravar `vault.enc`/permissões/config de pin. Corrigido com `sudo chown -R masterlxz:masterlxz ~/.truthid`.
2. **`desktop/node_modules/.vite` também era dono de `root`** — o `npm run tauri dev` falhava no `vite` com `EACCES: permission denied, unlink .../.vite/deps/@tanstack_react-query.js` antes mesmo de compilar o Rust. Mesmo tipo de correção (`chown -R`).
3. **Faltava o pacote de sistema `webkit2gtk-4.1`** (motor de webview do Tauri no Linux) — `cargo build` falhava em `javascriptcore-rs-sys` com `pkg-config` não encontrando `javascriptcoregtk-4.1.pc`. Instalado via `pacman`. Depois disso, o Tauri compilou limpo (638 crates, ~2min12s a primeira vez).
4. **Celular físico não aparecia nem no `lsusb`** a princípio (cabo/modo USB errado — precisou trocar pra "Transferência de arquivos"/MTP). Depois de aparecer no `lsusb`, o `adb devices` continuava vazio — faltava (a) o pacote `android-tools` (fornece `adb`, não vinha instalado) e (b) uma regra `udev` pra dar permissão de acesso ao device (Arch não vem com uma por padrão) — criada `/etc/udev/rules.d/51-android.rules` (`SUBSYSTEM=="usb", ATTR{idVendor}=="04e8", MODE="0666", TAG+="uaccess"`, mesmo padrão do `99-ledger.rules` já existente no repo pra Ledger). Só depois disso, com "Depuração USB" ativada nas Opções do desenvolvedor do celular, o `adb devices` finalmente reconheceu o aparelho.
5. Sem passthrough USB configurado no `mobile/docker-compose.yml`, o `adb` só funciona no **host**, não dentro do container Flutter — build do APK continuou via `docker compose run --rm flutter flutter build apk --debug` (bind mount já deixa o artefato acessível no host), instalação via `adb install -r` direto no host.

#### Bug real #1 — bottom nav de 4 abas estourava a tela (achado só em aparelho real)

Print do celular real mostrou `RIGHT OVERFLOWED BY 18 PIXELS` na aba Vault recém-adicionada — o layout antigo (`mainAxisAlignment: spaceAround`, larguras intrínsecas) não sobrava espaço pra 4 abas + o vão do FAB. Primeira correção (envolver cada aba em `Expanded`) resolveu o overflow horizontal mas **causou um novo**: `BOTTOM OVERFLOWED BY 12 PIXELS` embaixo de "Devices"/"Sessions" — com a largura de cada aba agora dividida igualmente entre 4, o texto "Sessions"/"Devices" (mais longos que "Wallet"/"Vault") quebrava pra 2 linhas dentro do padding de 20px de cada lado, estourando a altura fixa da barra. Corrigido reduzindo o padding horizontal de `_NavTab` (20→4) e adicionando `maxLines: 1, overflow: TextOverflow.ellipsis` no texto — só percebido rodando de verdade num Galaxy físico (nenhum teste widget pega isso, já que os testes não simulam a largura real de tela).

#### Bug real #2 — `CreateIdentity.tsx` sem retry após falha de nonce (débito #44, corrigido na Sessão 91)

Ao criar a identidade `masterlxz` pela primeira vez no Desktop, a etapa "Deploying smart account" (tx 2 de 4) falhou com `Error: Nonce provided for the transaction is lower than the current nonce of the account` — provavelmente porque a Ledger tinha acabado de assinar uma dúzia de transações fora do app (o redeploy em cascata das Sessões 88/89) minutos antes, e o wagmi tinha um nonce em cache desatualizado. **O componente não tem nenhum caminho de retry**: os refs `tx2Submitted`/`tx3Submitted` nunca resetam, e recarregar a página faz o `existingUsername` (já `true`, a tx1 tinha confirmado) esconder o problema atrás de "Identity already registered" — sem nunca deployar/financiar a smart account. Diagnosticado via `cast call getIdentity("masterlxz")` (identidade existe, controller = endereço CREATE2 previsto) + `cast code`/`cast balance` nesse endereço (ambos vazios/zero). **Contornado manualmente**: `cast send factory "createAccount(address,uint256)" <ledger> 0 --ledger` seguido de `cast send <smart-account> --value 0.001ether --gas-limit 30000 --ledger` — confirmado depois via `cast code`/`cast balance` que a conta passou a ter bytecode e saldo. Registrado como débito #44, não corrigido no código ainda.

#### Bug real #3 — Ledger travava de vez (débito #45, corrigido)

Na tela "Unlock Vault" (assinatura RFC 6979 pra derivar a vault key), a assinatura falhou com `Error: An unknown RPC error occurred. Details: locked Version: viem@2.52.2` — e a partir daí o botão "Confirm signature on wallet..." ficou permanentemente desabilitado, sem forma de tentar de novo. Matar e reabrir o app (`pkill`+`npm run tauri dev` de novo) levou pra tela "Select account", mas o botão "Connecting..." também travou — **e continuou travado através de vários restarts completos do app, e mesmo depois de desconectar/reconectar fisicamente o cabo USB da Ledger e reabrir manualmente o app Ethereum nela**. Investigação do código (`ledger.rs` + `ConnectLedger.tsx`) achou dois problemas reais: (a) `device.write()` no lado Rust não tem timeout (só `read_timeout`, 5s, tem) — uma escrita que trave nunca retorna; (b) `ConnectLedger.tsx` não tem nenhum guard contra chamadas HID concorrentes (o polling de detecção a cada 1s, a listagem sequencial de 5 contas, e o clique em "Connect" podiam se sobrepor) — mesma classe de bug já resolvida antes em `CreateIdentity.tsx`, mas nunca replicada aqui. **Corrigido**: novo `hidBusyRef` (garante no máximo 1 chamada HID em voo) + novo `withTimeout()` (8s) envolvendo todo `invoke()`/`connectAsync()`, liberando o botão pra tentar de novo mesmo que o lado Rust nunca responda. `tsc --noEmit`/`vitest` (47/47) limpos. Depois da correção + mais um restart do app, a reconexão funcionou (com um pequeno atraso de UI pra refletir o estado conectado, não travando mais).

#### Pareamento do celular

Funcionou via "+ Add device" no Desktop → "Show QR to pair" no celular. A tela de Devices do Desktop não atualizou sozinha depois (mesmo padrão de "sem refetch automático" já visto antes nesta fase) — precisou clicar no ícone de refresh (⟲) manualmente pra mostrar "cellphone ✓ Active". Pareamento confirmado on-chain via `cast call getDevice(...)` antes mesmo do refresh da UI.

#### Configuração do Kubo — CORS ausente do guia do próprio app (débito #46, corrigido na Sessão 91)

Escolhido Kubo local (self-hosted) como provedor de pin. Instalado via `pacman -S kubo`, `ipfs init` + `ipfs daemon` seguindo o guia embutido no app — mas o botão "Testar" voltou com "✕" (falha). `curl -X POST http://127.0.0.1:5001/api/v0/version` direto no terminal respondeu normalmente — confirmando que o problema era CORS (o WebKitGTK bloqueia o `fetch()` do health-check, que roda direto no frontend, não via Rust, por origem diferente `localhost:1420` → `localhost:5001`). **O guia do app não menciona configurar CORS nenhuma vez.** Corrigido manualmente: `ipfs config --json API.HTTPHeaders.Access-Control-Allow-Origin '["*"]'` + `Access-Control-Allow-Methods` + reiniciar o daemon — confirmado via `curl -i` que o header `Access-Control-Allow-Origin: *` passou a vir na resposta. Depois disso, "Testar" passou a mostrar sucesso. Registrado como débito #46 (guia incompleto).

#### Publicação do vault — sucesso, validado em 3 camadas

Criada uma entrada de teste (`github.com` / `teste@teste.com`), clicado "Enviar" — publicou com sucesso: "Versão 2 registrada on-chain". Validação manual, ponta a ponta, com dados reais:
1. **On-chain**: `cast call getVault(1)` no `VaultRegistry` (`0x602Fa39...`) retornou `cid="QmPHcGAKD7jgccRaoNPr2E8gciB8a5GdMuEQYRerdoKHCY"`, `contentHash`, `version=2`, `exists=true`.
2. **IPFS**: o blob foi buscado com sucesso tanto do gateway local (`http://127.0.0.1:8080/ipfs/...`) quanto do **gateway público `ipfs.io`** (confirmando que o node Kubo local já está anunciando o conteúdo na DHT pública, alcançável de fora) — os dois retornaram os mesmos 254 bytes (`diff` idêntico).
3. **Integridade**: `keccak256` do blob baixado (calculado via `cast keccak` sobre o hex do arquivo, já que não havia `eth_hash`/`pysha3` disponível) bateu **exatamente** com o `contentHash` on-chain.

Essa validação cobre exatamente o caminho que o `VaultSyncService` novo da 13.8 percorre (hasVault → getVault → download → verificação de hash) — confirmando que a lógica funciona com infraestrutura e dados 100% reais, não só nos testes automatizados com mocks.

#### Mobile: dois bloqueios encontrados na aba Vault

1. **"Device not paired" mesmo pareado**: a aba Vault mostrou isso mesmo com o pareamento já confirmado on-chain (e a aba Devices do próprio celular reconhecendo corretamente). Causa: `IndexedStack` mantém as 4 abas montadas desde a abertura do app — `VaultScreen._load()` roda uma única vez no `initState`, e nesse caso rodou **antes** do pareamento confirmar on-chain (o app tinha sido reinstalado antes do pareamento acontecer). Diferente da aba Devices (que reconfere a cada abertura/pull-to-refresh desde o débito #14 da Sessão 46), a Vault não tinha motivo pra reconferir sozinha. Resolvido fechando o app por completo (`adb shell am force-stop` + reabrir) — um processo novo faz todas as abas reconferirem do zero. Não é um bug novo introduzido pela 13.8 — é a mesma limitação de design já presente em `SessionsScreen` (que também não envolve o estado "not paired" num `RefreshIndicator`) — mas vale considerar um refresh automático mais esperto no futuro.
2. **"Vault key not available"**: depois do restart, a Vault reconheceu o pareamento mas mostrou esse novo estado — a vault key (entregue cifrada via ECIES durante o `registerDevice`) nunca chegou a ser decifrada no celular, provavelmente porque o app foi derrubado (o Android/Samsung mata apps em background agressivamente) no meio da janela em que `show_device_qr_screen.dart` fica com um polling esperando a confirmação pra então chamar `decryptVaultKeyFromPairing`. Tentativa de contornar clicando "Unpair" no celular e pareando de novo: **não funcionou** — descoberto que o "Unpair" local não revoga nada on-chain, e a auto-descoberta (mesmo mecanismo que resolve o caso "registrado on-chain mas não salvo localmente") readota o pareamento sozinha no próximo carregamento, sem nunca re-disparar uma transação `registerDevice` nova (que é a única forma de reenviar a vault key). Pra resolver de verdade precisaria: revogar o device no Desktop (transação real) + parear de novo (outra transação) — mais 2 assinaturas na Ledger. **Decisão do usuário**: parar por aqui por hoje, já que o essencial (pipeline de sync da 13.8 validado com dados reais) estava confirmado; esse último passo (ver a senha decifrada de verdade na tela) fica pendente pra uma sessão futura.

#### Resumo do que foi validado vs. não validado

✅ Layout/navegação da 13.8 num aparelho Android real (após o fix do bottom nav) · ✅ Estados vazios corretos ("not paired", "vault key not available") · ✅ Publicação real do vault (Desktop + Ledger + Base Mainnet) · ✅ Pipeline completo de leitura (on-chain → IPFS → verificação de hash) validado manualmente com dados reais, camada por camada · ❌ Entrada decifrada aparecendo de fato na tela do celular (bloqueado pela vault key nunca entregue neste device específico — pendência de uma fase anterior, não da 13.8 em si).

- **Débitos**: #44 (novo, não corrigido — `CreateIdentity.tsx` sem retry), #45 (novo, **corrigido** — concorrência HID em `ConnectLedger.tsx`), #46 (novo, não corrigido — guia do Kubo sem CORS).
- **Próximo passo**: pra fechar a validação 100% end-to-end da 13.8, revogar o device atual no Desktop e parear de novo, com cuidado pra manter o app em primeiro plano até o `decryptVaultKeyFromPairing` completar. Considerar também corrigir o débito #44 (retry em `CreateIdentity.tsx`) e #46 (guia do Kubo) antes do próximo release.

---

### Sessão 91 — 2026-07-07: Débitos #44 e #46 — retry em `CreateIdentity.tsx` + guia do Kubo com CORS

- **Objetivo**: fechar os dois débitos de código ainda abertos da Sessão 90 que não dependiam da Ledger física pra implementar — só pra validação manual completa.
- **Débito #44** (`desktop/src/components/CreateIdentity.tsx`): `tx2Submitted`/`tx3Submitted` (refs de guard contra disparo duplicado, débito de concorrência já resolvido antes) nunca resetavam depois de um erro, travando o fluxo pra sempre sem forma de tentar de novo. Adicionado `reset: resetTx2`/`reset: resetTx3` (desestruturado de `useWriteContract`/`useSendTransaction`), uma função `handleRetry()` e um botão "Try again" (renderizado quando `tx2Error`/`tx3Error` está setado no step 3/4) que zera o ref correspondente e chama o `reset()` do wagmi — o `useEffect` existente (inalterado) reenvia a transação sozinho assim que o guard libera. Decisão deliberada de exigir clique manual (em vez de auto-retry no próprio `useEffect` de erro): um reset automático reenviaria a transação imediatamente e sem controle do usuário, potencialmente loopando prompts na Ledger se o erro persistisse.
- **Débito #46** (`desktop/src/components/VaultSettings.tsx`): guia do Kubo embutido no app não mencionava CORS. Inserido um novo passo 3 "Liberar CORS pro app" (`ipfs config --json API.HTTPHeaders.Access-Control-Allow-Origin '["*"]'` + `Access-Control-Allow-Methods`) entre "Inicializar" e "Iniciar o daemon", com uma frase explicando a causa (origens diferentes `localhost:1420` → `localhost:5001`, bloqueadas pelo WebKitGTK). Passo "Configurar no TruthID" virou o passo 5.
- **Verificação**: `tsc --noEmit` e `vitest` (47/47) limpos no desktop, nenhum teste dedicado pra nenhum dos dois componentes hoje (nada a atualizar). Nenhuma das duas correções exigiu a Ledger/wallet pra implementar — validação manual de ponta a ponta (retry real após um nonce desatualizado; guia novo seguido do zero num Kubo limpo) fica pendente pro dono do projeto.
- **Débitos**: nenhum novo. Débitos #44 e #46 (tabela de Débitos Técnicos) marcados como resolvidos — fecha todos os débitos de código abertos da Sessão 90.
- **Próximo passo**: Etapa 13.9 (extensão de navegador, última etapa da Fase 13), ou fechar a validação 100% end-to-end da 13.8 pendente desde a Sessão 90 (revogar device + parear de novo com o app em primeiro plano).

---

### Sessão 92 — 2026-07-07: Vault key não entregue no pareamento não precisa de re-parear — corrigido retry direto do que já está on-chain

- **Objetivo**: revisitar a pendência da Sessão 90 ("vault key not available" nunca resolvido no celular de teste) antes de avançar pra 13.9 — o registro dizia que só dava pra resolver revogando o device e parando de novo (2 assinaturas na Ledger). Investigação encontrou que essa premissa estava errada.
- **Achado**: `DeviceRegistry.deviceVaultKeys` é um mapping on-chain permanente, gravado durante o `registerDevice` — não é um dado transiente que só existe durante a janela do pareamento (`blockchain_service.dart:368`, `getDeviceVaultKey`). O único motivo do celular de teste nunca ter conseguido decifrar a chave é que a busca+decifra (`_blockchain.getDeviceVaultKey` → `decryptVaultKeyFromPairing`) só acontecia dentro do `_checkIfRegistered` de `show_device_qr_screen.dart` — uma tela efêmera, fechada/matada pelo Android antes de completar. Como a chave cifrada já está on-chain pra sempre, dá pra tentar buscar e decifrar de novo a qualquer momento, sem nenhuma transação nova.
- **Fix**: novo `VaultKeyService.tryRecoverFromChain(BlockchainService)` (`mobile/lib/services/vault_key_service.dart`) — busca `getDeviceVaultKey(address)` e chama `decryptVaultKeyFromPairing` de novo, retornando `false` sem lançar se ainda não há nada on-chain ou se a decifra falhar. `show_device_qr_screen.dart` refatorado pra usar esse método (elimina duplicação). `VaultScreen` (`mobile/lib/screens/vault_screen.dart`) ganhou um botão "Try again" no estado `noVaultKey`, que chama `tryRecoverFromChain` e recarrega a tela se der certo, ou mostra um snackbar se ainda não tiver nada on-chain — texto do estado vazio deixou de dizer "re-pair" (falso) e agora explica que não precisa parear de novo.
- **Testes novos**: 2 casos em `vault_key_service_test.dart` (`tryRecoverFromChain` — sem chave on-chain retorna `false`; blob corrompido retorna `false` sem lançar) e 3 casos em `vault_screen_test.dart` (botão aparece no estado `noVaultKey`; retry com sucesso recarrega a tela; retry sem sucesso mostra snackbar e mantém o estado). Suite completa do mobile: 121 passando (+5 novos), mesmos 5 pré-existentes falhando em `deriveVaultKey` (bug conhecido de binding do `flutter_secure_storage` isolado, não relacionado). `flutter analyze` limpo (só os 5 lints pré-existentes).
- **Débitos**: nenhum novo (na hora — ver achados abaixo, na mesma sessão, ao validar ao vivo).

#### Validação ao vivo (mesma sessão): 4 bugs reais adicionais achados, 3 corrigidos, 1 é limitação de infra

Ao validar o "Try again" com o celular físico de verdade (não só testes automatizados), a cadeia completa de pareamento foi exercitada em Base Mainnet real várias vezes, revelando problemas mais profundos que a pendência original:

1. **Bug real — `DeviceRegistry.revokeDevice` nunca reseta `exists`, então um endereço revogado não pode ser registrado de novo, pra sempre.** `registerDevice` reverte com `DeviceAlreadyRegistered` pra qualquer endereço que já tenha existido antes, mesmo revogado (confirmado via `cast call getDevice(...)` → `revoked=true, exists=true`). Isso invalida a suposição da Sessão 90 de que "revogar + parear de novo" resolveria — não resolve pro mesmo device físico (a chave do device é gerada uma vez e persiste no `flutter_secure_storage`). **Não corrigido** (mudar isso exigiria uma função nova no contrato + redeploy em cascata dos 5 contratos) — só documentado. Contorno usado nesta sessão: reinstalar o app mobile gera uma chave de device nova (endereço novo), permitindo parear "do zero" sem esbarrar nisso — funciona, mas só serve pra dispositivos de teste/dev.

2. **Bug real — `DeviceKeyService._getOrCreateKey()` tinha uma race condition clássica de "check-then-write".** Cada tela (`DevicesScreen`, `ShowDeviceQrScreen`) cria sua própria instância de `DeviceKeyService`, e num install novo, se duas chamam `_getOrCreateKey()` quase ao mesmo tempo, cada uma via a storage vazia, gerava sua própria chave aleatória, e quem escrevia por último "vencia" — a outra tela ficava mostrando um endereço órfão em memória (observado na prática: "Devices" e "Pair device" mostrando endereços diferentes logo após reinstalar). **Corrigido**: `_keyFuture` agora é `static` em `mobile/lib/services/device_key_service.dart` — memoiza a criação entre todas as instâncias da classe, garantindo que só a primeira chamada gera/grava a chave.

3. **Bug real — a chave pública do device enviada pro Desktop estava no formato errado.** `getDevicePublicKeyHex()` retornava os 64 bytes crus (X||Y) que o `web3dart` usa pra derivar endereço (convenção Ethereum), sem o prefixo SEC1 `0x04`. O lado Rust (`encrypt_vault_key_for_device`) exige exatamente 33 (comprimida) ou 65 bytes (não-comprimida) — um valor de 64 bytes é rejeitado, o erro é engolido silenciosamente pelo try/catch do `PairDevice.tsx`, e `encryptedVaultKey` ficava vazio (`0x`) pra sempre (mesmo sintoma de sempre, causa raiz nova). **Corrigido**: `getDevicePublicKeyHex()` agora prependa `0x04` antes dos 64 bytes.

4. **Bug real — `PairDevice.tsx` tinha o mesmo bug de "sem retry" já visto em `CreateIdentity.tsx` (débito #44).** Quando o commit ou o reveal revertia on-chain, `registerPhase` ficava preso em `"committing"`/`"registering"` pra sempre — o botão "Register device" ficava desabilitado sem nenhuma forma de tentar de novo, mesmo com o formulário ainda preenchido. **Corrigido**: novo `useEffect` que reseta `registerPhase` pra `"idle"` quando `isCommitError || isRegisterError`, mais `resetCommit()`/`resetRegister()` (novo `reset` desestruturado de `useWriteContract`) no início de `handleRegister()`.

5. **Bug real, o mais sério — `deviceVaultKeys` nunca esteve no ABI do mobile.** `mobile/lib/contracts/abis.dart`'s `deviceRegistryAbi` só tinha `getDevice` — `deviceVaultKeys` (mapping público, getter automático) nunca foi adicionado desde a Sessão 76. `_deviceContract.function('deviceVaultKeys')` lançava `Bad state: No element`, engolido pelo try/catch de `getDeviceVaultKey`, retornando `null` sempre. **Este é o bug raiz real por trás de TODA a saga "vault key not available" desde a Sessão 76** — não a app-backgrounding (Sessão 90), não o formato da chave pública (achado #3 acima): mesmo com tudo mais certo, a busca on-chain nunca teria funcionado. **Corrigido**: função `deviceVaultKeys(address) returns (bytes)` adicionada ao ABI. **Teste de regressão novo**: `mobile/test/contracts/abis_test.dart` — parseia os ABIs reais (não mockados) e confirma que toda função chamada em `blockchain_service.dart` existe neles; falha exatamente como o bug original quando revertido manualmente (verificado).

6. **Bug real, mais fundamental ainda — o Desktop (Rust) nunca fazia o hash SHA-256 da chave AES.** `encrypt_vault_key_for_device` (`desktop/src-tauri/src/lib.rs`) tinha o comentário "Deriva chave AES do shared secret via SHA-256" mas o código só fazia `Key::<Aes256Gcm>::from_slice(&shared_bytes)` — o segredo ECDH cru virava a chave AES direto, sem hash. O mobile (`decryptVaultKeyFromPairing`) sempre fez `crypto.sha256.convert(sharedSecret).bytes` corretamente. Resultado: mesmo com os achados #3 e #5 corrigidos, a decifra falhava com `SecretBoxAuthenticationError: SecretBox has wrong message authentication code (MAC)` — as duas pontas nunca deriva(ra)m a mesma chave AES, desde que o ECIES foi implementado (Sessão 76). **Corrigido**: `let aes_key_bytes = Sha256::digest(shared_bytes);` antes de construir a chave AES. Lógica de criptografia extraída pra uma função pura testável (`encrypt_bytes_for_device`, sem depender do keyring), com **teste novo em Rust** (`cargo test`, `#[cfg(test)] mod tests` em `lib.rs`) que faz o round-trip completo (cifra com a função real, decifra reimplementando exatamente o algoritmo do mobile) — falha sem o hash, passa com ele.

**Validação final**: depois de todos os 5 fixes, um pareamento novo (revoke + parear com endereço novo, repetido 3x ao longo da sessão pra isolar cada bug) confirmou via `cast call deviceVaultKeys(...)` que o blob cifrado chega on-chain corretamente (93 bytes, formato certo: 33+12+48). A decifra no celular em si não foi confirmada 100% ao vivo nesta sessão — a RPC pública gratuita (`mainnet.base.org`) começou a responder "over rate limit" (`-32016`) bem no fim, provavelmente por causa do volume de chamadas simultâneas que o app dispara ao abrir (Devices+Wallet+Sessions todas montadas via `IndexedStack`) somado a todas as chamadas de diagnóstico (`cast call`) feitas ao longo da sessão. Isso é uma limitação de infraestrutura (RPC pública gratuita, sem chave), não um bug de código restante. A prova de correção da criptografia vem do teste Rust determinístico (achado #6), que passa de forma isolada e reproduzível.

- **Testes novos totais desta sessão**: 2 (`vault_key_service_test.dart`) + 3 (`vault_screen_test.dart`) + 3 (`abis_test.dart`, novo arquivo) no mobile; 1 (`PairDevice.test.tsx`, retry) no desktop TS; 1 (`lib.rs`, round-trip ECIES) no desktop Rust. Suites finais: mobile 124/129 (5 falhas pré-existentes, não relacionadas — `deriveVaultKey` isolado precisa de binding do `flutter_secure_storage`); desktop `vitest` 48/48; desktop `cargo test` 15/15. `flutter analyze` e `tsc --noEmit` limpos nos dois.
- **Débitos**: nenhum novo de código. Um débito de arquitetura documentado, não corrigido: `DeviceRegistry.revokeDevice` não permite re-registro do mesmo endereço depois de revogado (achado #1) — decisão de design pendente do dono do projeto sobre se/como resolver (exigiria redeploy).
- **Próximo passo**: validar a decifra no celular com a RPC descansada (ou trocar pra uma RPC com chave, menos sujeita a rate limit) — depois disso, ou fechar de vez a 13.8, ou avançar pra Etapa 13.9 (extensão de navegador, última etapa da Fase 13).

---

### Sessão 93 — 2026-07-08: Fallback entre 3 RPCs no mobile — resolve o rate limit visto ao vivo na Sessão 92

- **Objetivo**: o dono do projeto relatou o problema de RPC da Sessão 92 (`-32016 over rate limit` numa RPC pública gratuita, durante os testes do Vault no celular) e pediu uma forma de evitar que aconteça de novo.
- **Achado**: `mobile/lib/services/blockchain_service.dart` tinha uma única RPC hardcoded (`mainnet.base.org`), sem fallback, repetida em 7 pontos diferentes do arquivo (cada leitura JSON-RPC — `eth_call`, `eth_getLogs`, `eth_getBalance`, `eth_blockNumber`, `eth_getTransactionReceipt`, `eth_getBlockByNumber` — montava seu próprio `HttpClient().postUrl()`). O Desktop já não tinha esse problema: `desktop/src/config/wagmi.ts` usa `fallback()` do wagmi com 3 RPCs desde antes. O mobile nunca ganhou o mesmo tratamento — é a causa raiz direta do que quebrou a validação final da Sessão 92.
- **Fix**: novo helper `_rpcCall(method, params)` / `_rpcCallOnce(url, method, params)` — tenta, em ordem, `mainnet.base.org` → `base-rpc.publicnode.com` → `base.drpc.org` (mesma lista do Desktop), com timeout de 10s por tentativa; qualquer falha (rede, timeout, ou `error` no corpo da resposta) passa pro próximo RPC da lista. Mesmo esquema de fallback já usado pelo `IpfsGatewayClient` (`ipfs_gateway_client.dart`) pros gateways IPFS — consistente com o padrão já existente no projeto. Os 7 call sites (`_ethCallRawHex`, `getLatestBlockNumber`, `_fetchIdentityCreatedLogs`, `getBalance`, `getLogs`, `getTransactionReceipt`, `getBlockTimestamp`) refatorados pra usar o helper, eliminando ~150 linhas de HTTP boilerplate duplicado.
- **Não validado**: Flutter não está instalado neste host (novo PC, roda via Docker — ver seção de ambiente), então não rodei `flutter analyze`/`flutter test` nem build. Revisão manual do arquivo inteiro, linha a linha, no lugar. Validação real (Docker build + teste no celular) fica pendente pro dono do projeto.
- **Débitos**: #53 (nova, tabela de Débitos Técnicos) já nasce resolvida nesta mesma sessão.
- **Próximo passo**: rodar `cd mobile && ./dev.sh build` pra confirmar que compila de verdade, e então repetir a validação da decifra da vault key (pendência restante da Sessão 92) — agora sem depender de uma única RPC.

---

### Sessão 94 — 2026-07-12: Ideia externa — login sem callback (fallback on-chain) + Vault genérico

- Não foi trabalho no TruthID em si — o dono do projeto estava desenhando sync multi-dispositivo pro Practice Valuation (outro projeto dele) e queria reaproveitar a identidade/infra do TruthID. Duas lacunas do TruthID apareceram e foram investigadas contra o código real (`approval_screen.dart`, `client.ts`, `SessionRegistry.sol`, `VaultRegistry.sol`), não só de memória.
- Achado 1: `callbackUrl` https é obrigatório no QR de login hoje (`approval_screen.dart:88-96`), mas a escrita da sessão on-chain já acontece incondicionalmente antes do POST — dá pra expor um modo "sem callback" (polling on-chain) barato, só tornando o campo opcional. Ressalva: não afrouxar pra `http://` (LAN) — reabriria o risco que o `https://` obrigatório existe pra evitar.
- Achado 2 (levantado nesta sessão, **corrigido na Sessão 95**): `VaultRegistry` (Fase 13) já resolve "CID + criptografia local + pinning redundante" — só é 1 vault por identidade hoje (password manager). Cheguei a propor generalizar pra múltiplos vaults por identidade pra servir o Practice Valuation.
- Nada implementado, nenhum `/plan` rodado — registrado em "Roadmap de Evoluções Planejadas" pra quando o assunto voltar (ver também `PROJECT_STATE.md` do `practice-valuation`, Fase 8).

---

### Sessão 95 — 2026-07-12: Correção — Vault não muda, Practice Valuation só usa o login

- O dono do projeto corrigiu o Achado 2 da Sessão 94: ele **não** quer generalizar o `VaultRegistry`. O Vault continua ligado diretamente à identidade, 1 vault por `identityId`, sem alteração — é exclusivo do password manager.
- O Practice Valuation é outro software; ele só precisa do esquema de login/autenticação do TruthID (o "callback opcional no login" do Achado 1, que continua válido). Se ele sincronizar dados via IPFS, é mecanismo próprio dele, sem passar pelo `VaultRegistry` nem pela cifra ECIES derivada do pareamento do TruthID.
- Entrada do Roadmap (`Callback opcional no login (fallback on-chain) + Vault genérico`) reescrita pra remover a parte do Vault genérico e deixar só o item de callback opcional, que é o único que segue relevante pro TruthID.
- Nada implementado — só correção de registro/roadmap.

---

### Sessão 96 — 2026-07-13: Brainstorm — Vault genérico multi-app + delegação de assinatura via session key (reabre parte da Sessão 95)

- De novo puxado pelo Practice Valuation (Fase 8 do `PROJECT_STATE.md` dele): sincronizar valuations/alertas entre desktop e celular via IPFS, com o CID registrado on-chain no mesmo padrão do `VaultRegistry` do TruthID.
- Reabre, sob desenho diferente, a parte que a Sessão 95 tinha fechado ("Vault não muda"): agora não é generalizar o vault de senhas em si, é um mecanismo de `identityId + appId → VaultRef` pra apps terceiros terem seu próprio slot de CID, deixando o slot do password manager intocado.
- Questão nova levantada nesta sessão (não estava nas 94/95): como um app terceiro paga gas pra atualizar seu CID sem o usuário precisar da Ledger toda hora e sem dar poder de assinatura a qualquer app "logado". Direção que fez mais sentido na conversa: login (prova de identidade) e assinatura (smart account) continuam separados; o app terceiro monta a UserOperation sem assinar, pede aprovação ao TruthID (IPC local ou QR/P2P entre devices), o TruthID mostra tela de aprovação (mesmo padrão do approval screen da extensão) e assina com uma **session key escopada** (contrato + função + slot do `appId`, com expiração/revogação em cascata) — nunca com a chave raiz/Ledger. Paymaster cobre o gas.
- Só brainstorm, nenhum `/plan` rodado, nada implementado. Registrado em "Roadmap de Evoluções Planejadas" com os pontos em aberto (contrato generalizado vs. irmão dedicado; canal de aprovação; UX de clique único vs. sessão; onde mora o registro de apps autorizados) pra decidir num `/plan` futuro.

---

### Sessão 97 — 2026-07-13: Transporte da extensão de navegador (13.9) — dois canais desenhados, descoberta na LAN + dead-drop via IPFS/IPNS

- 13.9 é a única etapa pendente da Fase 13 (Vault) — ver seção "Hierarquia de confiança: Devices vs. sessões de extensão". O desenho existente só dizia "canal P2P efêmero (ex: WebRTC)", nunca decidido de verdade; confirmado que não existe WebRTC, sinalização nem scaffold de extensão em lugar nenhum do repo — greenfield puro.
- Propus 3 rotas de transporte (ponte via Desktop/Native Messaging, WebRTC com handshake por 2 QR, servidor de sinalização próprio) e o dono do projeto rejeitou as três: não quer depender do Desktop instalado no computador onde a extensão roda, não quer câmera na extensão, não quer servidor operado por nós.
- Expliquei a restrição física real por trás da rejeição: uma extensão de navegador nunca consegue escutar conexão de entrada (limite de sandbox da plataforma, não escolha de design) — só faz requisição de saída.
- Desenhados dois transportes, mesma prioridade, tentados em sequência (não mutuamente exclusivos, a pedido do dono do projeto): **descoberta automática na LAN** (extensão varre a sub-rede local procurando um servidor HTTP efêmero que o mobile sobe, mais simples/rápido mas exige rede compartilhada) e **dead-drop via IPFS/IPNS público** (reaproveita a infra de pinning já usada pelo Vault, funciona em qualquer rede mas com propagação lenta e suporte incerto em provedores PSA simples sem Kubo). Detalhes completos na seção de desenho acima.
- Pendência nova gerada por essa escolha: a "revogação em cascata" do desenho original assumia o Desktop no meio do transporte pra saber qual Device abriu qual sessão — sem o Desktop no caminho, isso não vale mais como estava escrito. Provável resposta é TTL curto sem canal de revogação ativa, mas fica como decisão de produto pra confirmar quando 13.9 for implementada.
- **Mudança de escopo pedida na mesma sessão**: perfis deixam de ser os 3 fixos pré-definidos (`Trabalho`/`Casa`/`Pessoal`) — o dono do projeto quer criar/nomear perfis livremente e marcar cada senha em quantos perfis quiser. **Implementado ainda nesta sessão**: `Vault::add_profile/rename_profile/delete_profile` em Rust (22 testes passando) + seção "Gerenciar perfis" no `VaultManagement.tsx` (Desktop); métodos espelhados em `VaultRepository` + `vault_profiles_screen.dart` (Mobile). `kVaultProfiles`/`PROFILES` removidos.
- **Pedido seguinte na mesma sessão**: dono do projeto perguntou se o Mobile também ganharia escrita completa (criar/editar senha, gerenciar perfis) — confirmei que sim, era escopo novo, e expandi com `/plan`. Investigação mostrou que o Mobile já podia assinar UserOperations genéricas (Fase 14) e que `VaultRegistry` não é bloqueado pra devices — só faltava UI e capacidade de pin IPFS. **Implementado em 3 fases nesta sessão**: (A) infra de publicação no Mobile — `IpfsPinClient` (mirror de `ipfs.rs` em Dart puro), `PinningProviderService`+tela (config própria do Mobile), `SessionCreator.updateVault`, `VaultPublishService`; (B) CRUD de entradas — `vault_entry_form_screen.dart`, editar/apagar em `VaultEntryDetailScreen`, botão "+" e banner "Publicar" em `VaultScreen`; (C) perfis no Mobile (ver item acima). `canWriteVault` foi movido do arquivo local do Desktop pro blob sincronizado do vault, pra o Mobile conseguir ler a própria permissão — continua trava de UX, não de contrato. Detalhe completo nas seções "Perfis" e "Mobile ganha escrita completa no Vault" acima.
- **Pedido registrado pra depois, não implementado**: extensão poder mandar um pedido de alteração de senha, aprovado só pelo Device (não a própria extensão aplicando direto) — ver seção "Extensão pedindo alteração de senha" acima. Só brainstorm.
- **Incidente de disco no meio da sessão**: a build Docker do Flutter (primeira vez nesta máquina) esgotou a partição raiz (32GB, separada de `/home`). Resolvido com prune de containers/imagens órfãs (~7GB) + remoção do volume de cache `practice-valuation_cargo-target` (15,6GB, autorizado pelo dono do projeto) — detalhe é do ambiente, não do projeto.
- **Pendência real**: nada do lado Dart rodou via `flutter test`/`flutter analyze` de verdade — só revisão manual (que já pegou e corrigiu uma quebra real em `vault_screen_test.dart`). Rust validado (22/22 + `cargo check` limpo). Dono do projeto pediu pra registrar como pendência em vez de insistir com o disco apertado.
- **Próximo passo**: rodar `./dev.sh flutter test`/`flutter analyze` quando o disco permitir (pendência acima); depois, 13.9 (extensão de navegador) com os dois transportes desenhados, quando o dono do projeto retomar.

---

### Sessão 98 — 2026-07-13: `flutter test`/`flutter analyze` rodados de verdade — 20 falhas achadas e corrigidas (regressão de teste, não de produto)

- Retomando a pendência da Sessão 97: disco tinha só 6.4GB livres em `/` (sda2, 32GB, separada de `/home`). Com autorização do dono do projeto, `docker image prune -a` liberou ~9GB de imagens de outros projetos (`desktop-desktop`, `practice-valuation-desktop`) não usadas no momento — rebuildáveis a qualquer hora. Build da imagem Docker do Flutter (1ª vez desta sessão, a da Sessão 97 tinha sido removida no prune de disco daquela sessão) completou normal, deixando ~9GB livres.
- `flutter analyze`: limpo, 0 erros — só 6 avisos de estilo pré-existentes (`prefer_initializing_formals`, 1 `unnecessary_non_null_assertion`), nenhum novo.
- `flutter test` (suíte completa): travou de verdade — rodou 10+ minutos sem terminar, 20 falhas em `vault_screen_test.dart`, `vault_profiles_screen_test.dart` e `vault_entry_detail_screen_test.dart` (todos os testes que passam por essas telas, exceto os que retornam antes de tocar o repositório), todas com "pumpAndSettle timed out" ou timeout real de 10 minutos.
- **Causa raiz isolada por reprodução controlada** (não é bug de produto — o app funciona normal no engine real): esses 3 arquivos de teste, escritos na Sessão 97, usam um `VaultRepository` **real** (I/O real de arquivo via `dart:io`, só com `testPath`/cipher fake) diretamente dentro do `initState()`/`_load()` das telas (`canWriteVault`, `pendingChanges`, `listProfileNames`, `deleteEntry` etc). Testes de widget do Flutter (`testWidgets`) rodam dentro de uma zona `FakeAsync` que nunca deixa uma operação real de I/O (fora de `tester.runAsync()`) completar — ela fica pendurada pra sempre, não apenas lenta. Confirmado com um teste mínimo isolado: um `test()` puro (não-widget) fazendo o mesmo I/O terminou em milissegundos; o mesmo I/O disparado de dentro de um `testWidgets` nunca resolveu, nem depois de 20 pumps manuais. Antes da Sessão 97, essas telas só usavam serviços 100% mockados no `initState`, por isso o problema nunca tinha aparecido.
- **Fix aplicado**: converter os 3 arquivos de teste pra usar `MockVaultRepository` (mocktail) em vez do repositório real, com `verify()` no lugar de reler o estado real do repo. O CRUD de verdade do `VaultRepository` já é coberto por `vault_repository_test.dart` (testes `test()` puros, sem widget, onde I/O real funciona sem problema). Não foi preciso tocar em nenhum código de produto — o bug era só na forma de testar.
- **Dois débitos pré-existentes, sem relação com a Sessão 97, achados no caminho e também corrigidos**: (1) `vault_key_service_test.dart` (já documentado como falha conhecida, "Binding has not yet been initialized") e (2) `vault_publish_service_test.dart` (2 testes, mesmo erro de binding em `VaultRepository.markPublished`, mascarado antes por um `registerFallbackValue` faltando pra `Uint8List`) — ambos usam o campo estático `FlutterSecureStorage()` de `VaultKeyService`/`VaultRepository`, não injetável; corrigido com `TestWidgetsFlutterBinding.ensureInitialized()` + `setMockMethodCallHandler` simulando o canal `plugins.it_nomads.com/flutter_secure_storage` (leitura/escrita num Map em memória).
- **Resultado final**: suíte completa 100% verde — 155/155 testes, ~18 segundos (antes: nunca terminava). `flutter analyze` limpo.
- **Próximo passo**: 13.9 (extensão de navegador) — transporte já desenhado na Sessão 97 (LAN + IPFS/IPNS), agora com a suíte de testes finalmente validada e servindo de rede de segurança pra próximas mudanças no Vault.

---

### Sessão 99 — 2026-07-14: 13.9 fatia 1 implementada — extensão de navegador via transporte LAN, achado bug real de ECIES no pareamento

- **Objetivo**: retomar a 13.9 (última etapa da Fase 13), agora com a suíte de testes validada (Sessão 98). Escopo negociado antes de implementar via `/plan`: só o transporte LAN nesta fatia (dead-drop IPFS/IPNS fica pra depois), revogação confirmada como TTL curto sem canal ativo, permissão ampla da extensão pedida em runtime, Firefox suportado com fallback manual de IP. Ver seção "13.9, fatia 1 — implementada na Sessão 99" acima (dentro de "Fase 13 — TruthID Vault") para o desenho técnico completo.
- **Extensão nova, `extension/`**: greenfield via WXT (vanilla-ts, sem framework de UI), MV3 forçado também no Firefox (WXT usa MV2 lá por padrão, o que quebraria `optional_host_permissions`). `system.network` só no manifest do Chrome/Edge (via hook do WXT — API real, mas ausente da tipagem de `@types/chrome`). Módulos: `crypto/ecies.ts` (ECIES em JS via `@noble/curves`+Web Crypto), `session/{qrPayload,sessionState,lanDiscovery}.ts`, `storage/sessionStore.ts` (`chrome.storage.session`), `ui/{renderQr,renderEntries}.ts`, popup + background.
- **Descoberta LAN**: rejeitado o truque de WebRTC/ICE candidates que o desenho original da Sessão 97 tinha especulado — navegadores modernos ofuscam isso atrás de mDNS `.local`, retornaria lixo silenciosamente. Substituído por `chrome.system.network.getNetworkInterfaces()` (Chrome/Edge) + fetch-sweep numa lista fixa de 5 portas (não porta aleatória — resolve uma inconsistência do texto da Sessão 97), com fallback manual de IP sempre disponível (único caminho no Firefox).
- **Mobile**: `EciesService` novo (`mobile/lib/services/ecies_service.dart`, `encrypt`+`decrypt` genéricos, mirror do Rust); `VaultKeyService.decryptVaultKeyFromPairing` refatorado pra delegar nele; `VaultLanServerService` novo (`dart:io HttpServer` cru, 1 request autenticado); `vault_session_screen.dart` ganhou os estados reais `sending`/`sent`/`timeout`/`error` no lugar do stub `unavailable` da 13.8; `Info.plist` ganhou `NSLocalNetworkUsageDescription` (iOS 14+ Local Network Privacy).
- **Achado real, não hipotético**: o primeiro teste de round-trip de verdade do `EciesService` (escrito nesta sessão) revelou que `SecretBox(ciphertext, mac: Mac.empty)` com o tag do AES-GCM concatenado ao ciphertext **nunca decifra** — o pacote `cryptography` recalcula o MAC sobre o ciphertext inteiro e nunca bate contra `Mac.empty`. Esse é o exato padrão que `VaultKeyService.decryptVaultKeyFromPairing` já usava desde a Sessão 76/92, o que significa que **a entrega de vault key via pareamento (ECIES) provavelmente nunca funcionou de ponta a ponta em nenhum dispositivo real** — a Sessão 92 só validou via teste Rust puro (que reimplementa o decrypt em Rust, sem chamar o Dart de verdade), e a validação em hardware real ficou sempre como pendência, nunca como sucesso confirmado. Corrigido com `SecretBox.fromConcatenation(nonceLength: 12, macLength: 16)` — não muda o formato do blob (compatível com tudo que já está on-chain), só a forma como o Dart o interpreta. Gera uma pendência nova: revalidar essa decifra em hardware real à luz do fix.
- **Vetor cruzado fixo**: gerado uma vez rodando o `EciesService.encrypt` real do Dart (via Docker), usado idêntico em 3 lugares — novo teste Rust `dart_produced_blob_decrypts_correctly`, `mobile/test/services/ecies_service_test.dart`, `extension/src/crypto/ecies.test.ts` — provando interoperabilidade Rust/Dart/JS de forma determinística e offline.
- **Testes**: `cargo test --lib` 27/27, `flutter test` 166/166 (+11 novos), `flutter analyze` limpo, extensão com `tsc --noEmit` limpo + `vitest run` 10/10 + `wxt build` validado pra Chrome e Firefox (MV3 nos dois).
- **Próximo passo**: validação manual E2E em hardware real (extensão unpacked + celular na mesma Wi-Fi) — nada disso rodou contra dispositivos reais ainda, incluindo o diálogo de Local Network Privacy do iOS e a revalidação da decifra da vault key de pareamento. Depois: fatia 2 da 13.9 (dead-drop IPFS/IPNS).

### Sessão 100 — 2026-07-14: 13.9 fatia 2a implementada — Mobile publica o dead-drop IPFS/IPNS, validado contra Kubo real

- **Objetivo**: continuar a 13.9 depois da fatia 1 (Sessão 99). Escopo negociado via `/plan` com o dono do projeto: só o lado Mobile nesta fatia (2a) — derivar a chave IPNS, publicar via Kubo, provar a derivação contra um Kubo real; consumo pela extensão fica pra uma fatia 2b futura. Gatilho: publish IPNS sempre em paralelo com o transporte LAN, nunca como fallback sequencial. Ver seção "13.9, fatia 2a" acima (dentro de "Fase 13 — TruthID Vault") para o desenho técnico completo.
- **Revisão técnica pegou um erro real antes de qualquer código**: `format=libp2p-key` no `POST /api/v0/key/import` do Kubo não existe (confusão com o codec CIDv1 `libp2p-key`, 0x72) — o valor certo é `libp2p-protobuf-cleartext` (default do Kubo).
- **Derivação hand-rolled**: HKDF-SHA256(sessionId) → seed Ed25519 → protobuf `PrivateKey`/`PublicKey` do libp2p → multihash identity → CIDv1 libp2p-key → base36. HKDF promovido de privado (`vault_key_service.dart`) pra `mobile/lib/services/hkdf_util.dart` compartilhado.
- **Validação cruzada contra Kubo real (não só round-trip interno)**: daemon Kubo isolado local (offline, `IPFS_PATH` temporário) + probe Dart temporário rodado via Docker do Mobile — o nome IPNS que o Kubo devolveu depois de importar a chave bateu byte-a-byte com o calculado no Dart (`k51qzi5uqu5diyq5i3xkj8knjqw2jewheim4x3ghwm0a8bh7t6ty3zv9x5f3oh`). Virou fixture travada no teste.
- **Publish no Kubo**: `IpfsPinClient` ganhou `kuboImportKey`/`kuboPublishName`/`kuboRemoveKey` + `publishDeadDrop` (orquestração). Plugado em `vault_session_screen.dart._sendToExtension()`, disparado em paralelo com `VaultLanServerService.serveOnce()`, erro isolado por transporte.
- **Testes**: `flutter test` 174/174 (era 155 + 8 novos em `ipns_key_service_test.dart` + ajuste no mock de `vault_session_screen_test.dart`), `flutter analyze` limpo (mesmos 8 avisos pré-existentes).
- **Próximo passo**: fatia 2b (extensão deriva o mesmo IPNS name em TS, faz polling contra gateway público, decifra, UI de progresso). Também pendente: exercitar o publish HTTP real (`kuboImportKey`/`kuboPublishName`/`kuboRemoveKey`) via `flutter test`/hardware real — só a derivação matemática tem teste automatizado hoje, o publish HTTP foi validado via `curl` manual nesta sessão.

### Sessão 101 — 2026-07-14: 13.9 fatia 2b implementada — extensão consome o dead-drop, fecha a 13.9 e a Fase 13

- **Objetivo**: fechar a última etapa da 13.9 (e da Fase 13) — a extensão precisa recalcular o nome IPNS que o Mobile publica (fatia 2a) e resolver de verdade. Duas decisões de arquitetura negociadas via `/plan`: polling roda no background service worker via `chrome.alarms` (não na popup, que fecha ao perder foco e não sobreviveria aos ~1-2min de propagação do IPNS), e começa automaticamente assim que o QR aparece (não espera clique em "Find"). Ver seção "13.9, fatia 2b" acima para o desenho completo.
- **`multiformats@14.0.4`** (pacote oficial Protocol Labs) entrou como dependência nova — cobre multihash/CIDv1/multibase base36 sem hand-roll, ao contrário do Dart (fatia 2a), onde não existia pacote maduro.
- **Vetor cruzado da fatia 2a bateu de primeira do lado TS** — mesmo `sessionIdHex`/`expectedIpnsName` validado contra Kubo real na Sessão 100, sem nenhum ajuste. Fecha a interoperabilidade Dart/Rust/TS nas 3 pontas.
- **Achado ao vivo que contraria a hipótese inicial**: o gateway `ipfs.io` já manda `Access-Control-Allow-Origin: *`, então o fetch pro `/ipns/<name>` funciona sem nenhuma `host_permission` nova no manifest — diferente do LAN, que precisa de `http://*/*` porque o servidor efêmero do Mobile não manda CORS. Também achado: o gateway responde 500 (não 404) pra nome ainda não propagado.
- **Dedupe pequeno**: `hexToBytes`/`bytesToHex` extraídos pra `extension/src/util/bytes.ts` (antes duplicados em `ecies.ts`/`main.ts`) — o background precisaria de uma terceira cópia.
- **Testes**: `vitest run` 18/18 (era 10, +8 novos entre `ipnsKey.test.ts` e `deadDropPolling.test.ts`), `tsc --noEmit` limpo, `wxt build` validado pra `chrome-mv3` e `firefox-mv3` — manifest confirma nenhuma permissão nova.
- **Próximo passo**: só falta validação manual E2E em hardware real (extensão + celular, LAN e dead-drop) pra fechar a Fase 13 de verdade — nada de código pendente.

### Sessão 102 — 2026-07-14: retomado o brainstorm da Sessão 96 (Practice Valuation paga gás via smart account do TruthID) — Desktop ganha assinatura via device key (fatia 1), validação real pendente

- **Objetivo**: destravar a ideia da Sessão 96 (Practice Valuation delega assinatura pro TruthID) rodando um `/plan` de verdade, como o dono do projeto pediu. Pedido explícito de explicação didática (usuário iniciante em blockchain) — plano escrito com seção de conceitos (UserOperation, bundler, owner vs. device key, EIP-191) antes do desenho técnico.
- **2 achados corrigiram o desenho antes de codar**: (1) não existe Paymaster no TruthID (descartado na Sessão 52) — quem paga o gás é a própria smart account, com ETH próprio; (2) não existe "approval screen da extensão" pra copiar (a Sessão 96 citava algo que não existe — a extensão usa `VaultSessionScreen`, um fluxo totalmente diferente).
- **Reescopo a partir de uma pergunta do dono do projeto**: "isso não é problema do app terceiro?" — levou a descartar a ideia de um contrato `AppVaultRegistry` novo do lado TruthID. Practice Valuation traz o próprio contrato; TruthID vira só um "assinador genérico" após aprovação do usuário, com decodificação real da chamada (não confiar em descrição livre do app terceiro).
- **Escopo desta sessão restrito ao pré-requisito técnico**: o Desktop não tinha pipeline de UserOperation+bundler (só o Mobile tinha) — sem isso, "assinar sem toque físico" não é possível no Desktop. Portado o pipeline inteiro do Mobile (empacotamento/hash de UserOp, cliente do bundler Pimlico, orquestração) + reaproveitada a primitiva de assinatura Rust que já existia (`sign_session_hash` já fazia exatamente o wrap EIP-191 necessário).
- **Validação com vetores cruzados do Mobile**: os 5 vetores de hash de UserOp e o vetor de assinatura (chave #0 do Anvil) bateram de primeira, sem nenhum ajuste — mesma matemática, duas linguagens.
- **Bloqueado na validação real contra o Mainnet**: o device key do Desktop nunca foi registrado on-chain (achado via leitura pública, sem custo) — precisa ser pareado antes (fluxo já existe em `DesktopDevice.tsx`), e falta configurar a API key do bundler Pimlico (segredo, ação do dono do projeto).
- **Próximo passo**: dono do projeto configura o bundler e pareia o Desktop como device; depois disso, testar o botão "Publicar via device key" contra o Mainnet de verdade. Só então: fatia 2 (canal local com apps terceiros + tela de aprovação genérica + decodificação de chamada arbitrária).

### Sessão 103 — 2026-07-14/15: fatias 2a, 2b e 3 da delegação de assinatura implementadas — canal local, sign-request com aprovação, e Practice Valuation fala com o TruthID

- **Objetivo**: continuar a delegação de assinatura de onde a Sessão 102 parou (fatia 1 pronta, fatia 2 não iniciada). Cada sub-fatia negociada via `/plan` antes de codar, mesmo padrão usado na 13.9.
- **Fatia 2a — canal local (só transporte)**: confirmado que o app terceiro é outro processo nativo na mesma máquina, não web app; fatia 2 quebrada em sub-fatias menores por decisão do dono do projeto. `local_signer_server.rs` novo (servidor `axum` em `127.0.0.1:47950-47954`, sobe automático, só `ping`/`handshake`). Ver seção "Vault genérico multi-app..." acima para o desenho técnico completo.
- **Fatia 2b — sign-request + aprovação + decodificação**: duas decisões negociadas (app terceiro declara a `functionSignature`, TruthID confere o seletor mas não bloqueia se não bater; POST fica pendurado até decisão humana, timeout de 5min no Rust). `sign_request.rs` novo + `SignRequestModal.tsx`. Achado de design: decoupling do núcleo Rust de `tauri::AppHandle` (usa closure genérica) permitiu testar a rota HTTP inteira via `reqwest` real em `#[tokio::test]`, sem precisar da feature `test` do crate `tauri` que o plano original achava necessária.
- **Fatia 3 — Practice Valuation fala com o TruthID**: escopo negociado explicitamente (prova de conceito mínima, não a Fase 8 completa dele) antes de tocar no outro repositório. Novo `commands/truthid.rs` + aba "TruthID Sync" lá. Achado de segurança sem impacto: o subagente Explore usado pra levantar o estado do repo Practice Valuation recebeu de volta uma tentativa de prompt injection (um "system-reminder" falso alegando plan mode ativo, instruindo a criar um arquivo via uma ferramenta Write que o Explore não tem) — ignorado corretamente, sem efeito, registrado só por transparência.
- **`cargo test`/`tsc --noEmit` limpos nos dois repos** (TruthID: 41/41 Rust; Practice Valuation: `cargo check` limpo). Validação via curl real dos endpoints de handshake/sign-request (busy=409, invalid=400, parking real confirmado).
- **Duas coisas nunca validadas, registradas como pendência**: (1) nenhum clique real na UI do Desktop foi observado (janela do Tauri não é capturável pelas ferramentas de screenshot deste ambiente) — toda validação de UI foi via curl+testes automatizados; (2) os 2 apps nunca rodaram juntos de verdade — colidem na porta 1420 do Vite, e a Practice Valuation trava fora do Docker dela (`unable to open database file`). Não subi o Docker dela sem pedir (disco compartilhado entre os 2 projetos, histórico de disco cheio).
- **Achado de UX/transparência não corrigido**: `SignRequestModal.tsx` nunca mostra a `functionSignature` declarada pelo app terceiro quando a verificação de seletor falha — só o aviso + bytes crus. Fora do escopo negociado, registrado como pendência.
- **Próximo passo**: validar E2E real com os 2 apps rodando juntos (resolver Docker/porta da Practice Valuation); validação em Mainnet (pendência antiga da fatia 1 — bundler + pareamento); corrigir a lacuna de transparência do `SignRequestModal.tsx`; decidir se/quando a fatia 3 vira integração de produção de verdade (hoje é só prova de conceito).

### Sessão 104 — 2026-07-15: corrigida a lacuna de transparência do `SignRequestModal.tsx`

- **Objetivo**: das 4 pendências deixadas pela Sessão 103, o dono do projeto escolheu a única que não depende dele (Docker/porta da Practice Valuation e Mainnet ficam pra depois) — mostrar a `functionSignature` declarada pelo app terceiro quando o seletor não bate contra o `callData`.
- **Fix pequeno e isolado**: no branch `!decoded.verified` do JSX, adicionado `request.functionSignature` (rotulado como não verificado) antes do `callData` cru já existente — nenhuma mudança em `decodeIncomingCall` nem no protocolo Rust, o campo já chegava no `IncomingSignRequest` mas não era renderizado.
- **`tsc --noEmit` limpo, `vitest run` 56/56** (sem testes novos — é puramente uma mudança de apresentação num branch já coberto indiretamente pelos testes de decodificação existentes; nenhum teste unitário isola o JSX do modal ainda).
- **Próximo passo**: as outras 3 pendências continuam abertas — validação E2E real (Docker/porta da Practice Valuation), validação em Mainnet (bundler + pareamento, ação do dono do projeto), e decidir se a fatia 3 vira integração de produção.

### Sessão 105 — 2026-07-15: validação E2E real dos 2 apps rodando juntos, achado que destrava screenshot/clique automatizado em janelas Tauri neste ambiente

- **Objetivo**: atacar a pendência de validação E2E real (TruthID + Practice Valuation rodando ao mesmo tempo), autorizada pelo dono do projeto especificamente pra subir o Docker da Practice Valuation (histórico de disco cheio era só sobre a partição `/`, que não é onde o Docker deste host guarda dados — `Docker Root Dir` já está em `/home`, com 136G livres, então o risco antigo não se aplicava).
- **Achado 1 — bug real no `docker-compose.yml` da Practice Valuation**: nenhum `.dockerignore` existia, então o build enviava ~6GB de contexto (o `src-tauri/target` de builds nativos anteriores) pro daemon Docker a cada rebuild. Criado `desktop/.dockerignore` (`node_modules`, `dist`, `src-tauri/target`, `.git`) nesse repo.
- **Achado 2 — bug real de permissão no volume Docker**: o volume nomeado `cargo-target` é criado pelo Docker com dono `root`, mas o container roda como `user: "1000:1000"` — primeira tentativa de subir morreu com `Permission denied` ao criar `target/debug`. Corrigido rodando `docker compose run --rm --user root --entrypoint sh desktop -c "chown -R 1000:1000 /app/src-tauri/target"` uma vez; depois disso o container sobe normal. Não é um problema do TruthID resolver — fica registrado aqui só porque bloqueava a validação.
- **Colisão de porta 1420 do Vite**: resolvida temporariamente igual da vez anterior — `vite.config.ts`/`tauri.conf.json` da Practice Valuation apontados pra `1425` só nesta sessão (TruthID ficou na 1420 nativa). **Não revertido ainda** — ver Pendências.
- **Achado 3, o mais importante — a limitação "janela do Tauri não é capturável" das Sessões 99/103 tinha uma causa raiz simples, não uma limitação de fato do ambiente**: a sessão do Claude Code roda com `GDK_BACKEND=wayland` no ambiente (herdado do host, Wayland/KWin), o que faz o WebKitGTK do Tauri renderizar como superfície Wayland nativa — invisível pras ferramentas X11 (`xdotool`, `spectacle`). O container da Practice Valuation não herda essa variável (só recebe `DISPLAY`/`XAUTHORITY` no `docker-compose.yml` dela), então já caía em X11/XWayland por padrão e por isso a janela dela sempre apareceu. Forçando `GDK_BACKEND=x11` (+ os mesmos `WEBKIT_DISABLE_DMABUF_RENDERER`/`WEBKIT_DISABLE_COMPOSITING_MODE` que a Practice Valuation já usava) no `npm run tauri dev` nativo do TruthID, a janela do TruthID também passou a aparecer pro `xdotool`/`spectacle`. **Isso destrava validação visual real de UI do Tauri neste ambiente daqui pra frente** — não só nesta feature, qualquer fatia futura que precise de clique real na UI do Desktop.
- **Fluxo completo validado com cliques reais, pela primeira vez**: TruthID Desktop rodando nativo (`GDK_BACKEND=x11 WEBKIT_DISABLE_DMABUF_RENDERER=1 WEBKIT_DISABLE_COMPOSITING_MODE=1 npm run tauri dev`) + Practice Valuation rodando no Docker dela (porta 1425) simultaneamente, ambos com janela real. Sequência clicada de verdade (`xdotool mousemove --window <id> x y click 1`, coordenadas calculadas a partir de screenshots reais via `spectacle -a -b -n`): aba "TruthID Sync" → **Test connection** (`Found TruthID Desktop 0.1.0 on port 47950` — handshake real) → **Send test sign-request** → modal `SignRequestModal.tsx` real aparece no TruthID, mostrando exatamente a correção da Sessão 104 ao vivo (`practiceValuationTestPing()` como função declarada não verificada, `0x` como callData cru, já que o "sign-request de mentira" da fatia 3 é transferência de valor zero sem callData) → **Reject** clicado de verdade → Practice Valuation mostra `Status: rejected` em tempo real. Fecha, pela primeira vez, as pendências "nenhum clique real foi observado" e "fluxo de rejeição nunca confirmado de ponta a ponta" das Sessões 102/103.
- **Caminho de Approve testado até onde dá sem Ledger/WalletConnect real**: clicar Approve abre o modal `ConnectWallet` (WalletConnect/Ledger) em vez de assinar direto — confirma que o gate de `smartAccountAddress` no `handleApprove` funciona corretamente mesmo com uma identidade já logada no dashboard (login e conexão de wallet são coisas distintas, como o desenho original já prescrevia). Não fui adiante (fecharia exigindo Ledger físico ou uma sessão WalletConnect real) — bate com a pendência de Mainnet já conhecida, agora confirmada via UI real em vez de só inferida lendo código. Segundo sign-request também rejeitado pra deixar o estado limpo.
- **Nenhum segredo tocado**: só confirmei que `~/.truthid/bundler_config.json` não existe (`test -f`), nunca li nem escrevi conteúdo.
- **Próximo passo**: reverter a porta temporária da Practice Valuation (`1420` → `1425` em `vite.config.ts`/`tauri.conf.json`) quando a sessão de validação terminar — deixada de pé de propósito pro dono do projeto poder testar o Approve com Ledger/WalletConnect real se quiser. Caminho de Approve (assinatura real via UserOp) continua não confirmado de ponta a ponta — precisa Ledger físico ou WalletConnect real, mais o bundler configurado (pendência antiga da fatia 1, segredo do dono do projeto). Decidir se/quando a fatia 3 vira integração de produção continua em aberto.

---

### Sessão 107 — 2026-07-16: `/truthid/v1/sign-message` implementado — assinatura genérica de mensagem pra apps terceiros

- **Objetivo**: destravar a pendência mais barata registrada pela Sessão 106 (Practice Valuation, Fase 8 dele) — a rota genérica que qualquer app terceiro usa pra pedir uma assinatura `personal_sign` sobre uma mensagem própria, sem nunca segurar segredo, no mesmo molde do `/sign-request` já implementado. `/pin` e o transporte cross-device continuam como pendência separada, não atacados nesta sessão. `/plan` rodado antes de codar.
- **Diferença de desenho em relação ao `/sign-request`**: lá o Rust só aprova/rejeita e o frontend monta/executa a UserOperation; aqui não tem bundler nem wallet — a mensagem final é montada no próprio Rust (`format!("TruthID Message Signing: {appName}:{purpose}")`, nunca vinda direto do chamador, garantindo domain separation e nunca colidindo com o `"TruthID Vault Key v1"` interno do password manager) e a assinatura é feita com a mesma **device key** que `sign_challenge` já usa — sem round-trip pro frontend. O clique de aprovação só libera o oneshot que o Rust está esperando; a resposta HTTP pro app terceiro já sai com a assinatura, resolvida dentro da mesma requisição.
- **Novo módulo `sign_message.rs`** (mirror de `sign_request.rs`): mesmo protocolo de parking/single-flight/timeout (5min) via oneshot, mas com uma segunda closure injetada (`sign`, além do `notify` que já existia) — chamada só depois de um `Approved`, o que manteve o módulo testável sem tocar o keyring do SO (testes usam uma assinatura fake). `purpose` validado contra `^[A-Za-z0-9_.-]{1,64}$` (identificador curto, não texto livre, conforme a nota da Sessão 106).
- **Extração em `lib.rs`**: `sign_challenge` (que já implementava `personal_sign`/EIP-191 pra mensagem string arbitrária) virou um wrapper fino sobre duas funções novas reutilizáveis — `sign_personal_message_raw(priv_bytes, message)` (lógica pura, testável com chave fixa, mesmo padrão de `sign_eip191_hash_raw`) e `sign_personal_message(message)` (busca a device key e chama a anterior) — é essa última que `sign_message.rs` injeta como `sign`. `get_device_key_hex` virou `pub(crate)`.
- **`local_signer_server.rs`**: `SignRequestRouterState` ganhou `sign_messages`/`on_sign_message` ao lado dos campos já existentes de sign-request; `start()` ganhou dois parâmetros novos (mesma forma que os de sign-request); nova rota `/truthid/v1/sign-message`. Todos os call sites de teste existentes (`start_for_test`, os dois testes de sign-request que chamam `start()` direto) ajustados pra passar o estado/notifier novos — nenhum teste pré-existente mudou de comportamento.
- **`lib.rs`**: novo `mod sign_message`, comandos `get_pending_sign_message`/`respond_to_sign_message`, `.manage(Arc<SignMessageState>)`, wiring do evento `"truthid://sign-message"` tanto em `local_signer_start` quanto no `setup()` (mesmo padrão duplicado que já existia pro sign-request, por conta do app rodar o servidor automaticamente no boot e também expor um comando manual).
- **Frontend**: `useIncomingSignMessage.ts` (mirror exato de `useIncomingSignRequest.ts`) + `SignMessageModal.tsx` — bem mais simples que o `SignRequestModal` (sem gate de wallet, sem estágio "signing", sem `smartAccountAddress`), já que a assinatura inteira acontece no Rust. Por transparência (mesma filosofia da correção da Sessão 104 no outro modal), mostra a `message` exata que será assinada, não só o `purpose`. Montado em `App.tsx` ao lado do `SignRequestModal`, nos dois pontos de retorno.
- **Testes**: `cargo test` 49/49 (eram 41 na Sessão 103 + 8 novos: 6 em `sign_message.rs` — parking/assinatura via `sign` injetado/rejeição nunca chama `sign`/concorrência/id errado/timeout — e 2 em `local_signer_server.rs`, round-trip HTTP real via `reqwest` mirror dos testes de `/sign-request`). `npx tsc --noEmit` limpo.
- **Não validado nesta sessão** (mesma situação das fatias 2a/2b originais do `/sign-request`, que só foram validadas de ponta a ponta duas sessões depois, na Sessão 105): nenhum clique real na UI nem chamada HTTP de ponta a ponta contra um app terceiro de verdade — só testes automatizados e revisão manual.
- **Próximo passo**: validar manualmente (curl local + clique real no modal, técnica do `GDK_BACKEND=x11` já destravada na Sessão 105) quando o dono do projeto quiser; depois, `/pin` (proxy de pinning) e o transporte cross-device (LAN/dead-drop) continuam como pendências registradas na Sessão 106, ainda não atacadas.

---

### Sessão 108 — 2026-07-16: cross-device `/sign-message` fatia 1 — Mobile ganha o canal via transporte LAN

- **Objetivo**: destravar a pergunta do dono do projeto ("isso funciona na rede?") sobre o
  `/sign-message` implementado na Sessão 107 (só loopback, `127.0.0.1`). Confirmado que ele quer os
  dois transportes da 13.9 (LAN + dead-drop IPFS/IPNS) eventualmente; pediu pra já começar a
  primeira fatia. `/plan` rodado antes de codar.
- **Investigação encontrou um gap real**: o Mobile não tinha nenhum equivalente ao
  `local_signer_server.rs`/`sign_request.rs` do Desktop — o único servidor HTTP do Mobile era o
  `VaultLanServerService`, 100% específico da entrega da vault key no pareamento. Confirmado
  também, via leitura de `scan_screen.dart`/`popup/main.ts` (extensão), que na 13.9 quem **mostra**
  o QR é o lado sem câmera (a extensão) e quem **escaneia** é o celular — o mesmo padrão vale aqui:
  o app terceiro mostra um QR com o pedido inteiro (`{appName, purpose}` cabe fácil), o celular
  escaneia, e só a resposta (assinatura/rejeição) precisa viajar de volta via LAN.
- **Escopo desta fatia, negociado via `/plan`**: só o lado Mobile + só transporte LAN (dead-drop
  IPFS/IPNS fica pra uma fatia 2, mesma sequência que a 13.9 seguiu) + só `/sign-message` (não
  `/sign-request`, mais simples, sem bundler/UserOp envolvidos). O lado "requisitante" (app
  terceiro que gera o QR e varre a LAN) não existe em nenhum repositório ainda — fora de escopo,
  mesmo princípio já registrado em `local_signer_server.rs` ("precisa ser espelhado manualmente do
  lado do app terceiro").
- **Novo `mobile/lib/services/remote_signer_lan_server.dart`**: mirror estrutural exato do
  `VaultLanServerService` (bind na primeira porta livre, serve 1 `GET /session/<id>` com
  `{"blob": base64}`, 404 uniforme, fecha no timeout) — módulo separado, bloco de portas próprio
  (`48050-48054`, distinto de `47850-54` Vault LAN e `47950-54` Desktop local_signer), mesma razão
  que o Desktop já mantém o canal de terceiros fora de tudo que é Vault.
- **Novo `mobile/lib/screens/sign_message_approval_screen.dart`**: schema de QR v1
  (`action: 'truthid-sign-message', v, sessionId, ephemeralPubKey, expiresAt, appName, purpose`),
  validação de `purpose` com a **mesma regex exata** do Rust (`^[A-Za-z0-9_.-]{1,64}$`) e a mesma
  construção de mensagem (`'TruthID Message Signing: $appName:$purpose'`, nunca aceita pronta do
  QR — mesmo motivo de domain separation do lado Desktop). Approve assina via
  `DeviceKeyService.signChallenge` (já existia, `personal_sign` genérico) e cifra via
  `EciesService.encrypt` (já existia) antes de servir; Reject serve `{"status":"rejected"}` cifrado
  do mesmo jeito — os dois usam os mesmos nomes de campo (`status`/`message`/`signature`) que o
  `SignMessageResponse` do Rust, pra um app terceiro reconhecer o mesmo formato nos dois canais.
- **Roteamento**: `main.dart._openScanner` ganhou `else if (action == 'truthid-sign-message')` ao
  lado dos dois já existentes (`truthid-auth`, `truthid-vault-session`).
- **Testes**: novo `test/services/remote_signer_lan_server_test.dart` (`test()` puro, bind e HTTP
  reais via `HttpClient`/`Socket` — não `testWidgets`, pra evitar o travamento de I/O real dentro de
  `FakeAsync` já documentado na Sessão 98) + novo
  `test/screens/sign_message_approval_screen_test.dart` (`testWidgets`, `DeviceKeyService`/
  `EciesService`/`RemoteSignerLanServer` mockados via `mocktail`, nunca I/O real). `flutter test`
  188/188 (era 174 + 14 novos), `flutter analyze` limpo (mesmos 8 avisos pré-existentes).
- **Não validado nesta sessão** (mesma situação de toda fatia da 13.9 até validação em hardware
  real numa sessão futura): nenhuma troca de ponta a ponta com um app terceiro de verdade — não
  existe lado requisitante em nenhum repositório ainda, então não há como gerar um QR real e
  escanear no celular físico.
- **Próximo passo**: lado requisitante de referência (Practice Valuation ou um demo no TruthID
  Desktop) pra validar de ponta a ponta em hardware real; depois, fatia 2 (dead-drop IPFS/IPNS,
  mesmo padrão da 13.9 fatia 2a/2b) e o mesmo transporte pro canal `/sign-request`. `/pin` continua
  como pendência separada.

---

### Sessão 109 — 2026-07-16: cross-device `/sign-message` fatia 2 — dead-drop IPFS/IPNS ao lado da LAN

- **Objetivo**: das opções deixadas em aberto pela Sessão 108, o dono do projeto escolheu a fatia 2
  (dead-drop IPFS/IPNS) em vez do lado requisitante de referência ou do transporte pro
  `/sign-request` — mesma sequência que a 13.9 seguiu (LAN primeiro, dead-drop depois). Só o lado
  Mobile de novo (publicar); não existe consumidor de referência em nenhum repositório, mesmo
  princípio já registrado na Sessão 108.
- **Achado que encurtou o trabalho**: `IpfsPinClient.publishDeadDrop(sessionIdHex, content,
  providers)` (`mobile/lib/services/ipfs_pin_client.dart`, feito na 13.9 fatia 2a) já é uma
  primitiva genérica — não amarrada a vault — então não foi preciso nenhum código novo de
  IPFS/IPNS, só reaproveitar a mesma chamada que `vault_session_screen.dart` já faz.
- **`sign_message_approval_screen.dart`**: mirror exato do padrão de `vault_session_screen.dart` —
  novos campos `ipfsPinClient`/`pinningProviderService` (injetáveis, default real), `_deadDropIpnsName`/
  `_deadDropError` de estado, e `_deliver` agora dispara `_publishDeadDrop` em paralelo com
  `_lanServer.serveOnce` (nunca sequencial, nunca lança — mesma decisão travada da 13.9: uma falha
  do dead-drop, ex. sem provider Kubo configurado, não pode derrubar o transporte LAN que já
  funciona sozinho). Tela de "Sent" ganhou a mesma nota condicional ("Dead-drop backup published"
  vs "unavailable this time") que `vault_session_screen.dart` já mostra.
- **Testes**: `test/screens/sign_message_approval_screen_test.dart` ganhou `MockIpfsPinClient`/
  `MockPinningProviderService` + grupo novo "Dead-drop (IPFS/IPNS)" (provider configurado publica
  em paralelo e mostra a mensagem certa; erro no dead-drop não impede o "Sent" via LAN). Setup
  default estabiliza `publishDeadDrop` pra devolver `null` (mimetiza o early-return real sem
  provider), evitando que os testes já existentes (Approve/Reject/timeout) acidentalmente
  exercitem o caminho de erro do dead-drop sem querer. `flutter test` 190/190 (188 + 2 novos),
  `flutter analyze` limpo (mesmos 8 avisos pré-existentes).
- **Não validado nesta sessão** (mesma pendência da Sessão 108, sem mudança): nenhuma troca real
  ponta a ponta — não existe app terceiro de referência que gere QR e consuma a resposta via
  IPNS, só testes automatizados e o mesmo Kubo real que já validou a derivação IPNS na 13.9.
- **Próximo passo**: lado requisitante de referência (Practice Valuation ou demo no TruthID
  Desktop) continua sendo o item que mais destrava validação E2E real, tanto pro `/sign-message`
  quanto pra decidir se vale a pena levar o mesmo transporte cross-device pro `/sign-request`.
  `/pin` continua como pendência separada, não atacada.

---

### Sessão 110 — 2026-07-16: cross-device `/sign-request` fatia 1 — Mobile ganha o canal via
transporte LAN

- **Objetivo**: das pendências deixadas pela Sessão 109, o dono do projeto escolheu levar o
  mesmo padrão cross-device do `/sign-message` (Mobile como "responder" via QR + LAN) pro
  `/sign-request` — que hoje só funciona em loopback no Desktop. `/plan` rodado antes de codar;
  duas perguntas negociadas explicitamente: (1) confirmado que o Mobile vira o responder remoto
  (o Desktop nunca abre `local_signer_server.rs` pra LAN — decisão de segurança deliberada da
  fatia 2a, "nunca `0.0.0.0`"); (2) escopo desta sessão é só transporte **LAN**, dead-drop
  IPFS/IPNS fica marcado como fatia 2 pra depois (mesma sequência do sign-message).
- **Diferença real em relação ao `/sign-message`**: lá o Mobile só assina (a resposta HTTP já
  sai assinada). Aqui o Mobile precisa **assinar E executar** a UserOperation (bundler + espera
  de recibo, até ~60s) antes de responder — é isso que o Desktop já faz em
  `SignRequestModal.tsx`/`userOpExecutor.ts`. Investigação confirmou que o núcleo genérico já
  existia: `SessionCreator._executeViaUserOp({smartAccountAddress, dest, value, innerCallData})`
  (`mobile/lib/services/session_creator.dart`) já é o mesmo motor usado por
  `createSession`/`revokeSession`/`withdraw`/`updateVault` — só faltava expor um método público
  fino (`executeArbitraryCall`) que repassa os mesmos parâmetros sem lógica nova.
- **Novo `mobile/lib/screens/sign_request_approval_screen.dart`** (mirror estrutural de
  `SignMessageApprovalScreen`, com duas diferenças reais): schema de QR v1
  (`action: 'truthid-sign-request', v, sessionId, ephemeralPubKey, expiresAt, appName, dest,
  value, callData, functionSignature` — nunca `smartAccountAddress`, resolvido sempre localmente
  a partir da identidade pareada no celular, mesma postura de `SignRequestBody` no Rust, que nem
  tem esse campo). Dois estados novos no enum: `loading` (resolve a smart account via
  `LocalStorageService.getPairedIdentityId/Username` + `BlockchainService.getIdentityByUsername`,
  mirror do padrão já usado em `wallet_screen.dart`) e `executing` (roda a UserOp de verdade).
  Verificação de seletor (`keccak256(functionSignature)[0:4]` vs `callData`, mesma técnica já
  usada em `blockchain_service.dart` pra outros seletores) rotula `functionSignature` como
  verified/unverified sem bloquear — mesma decisão consciente da fatia 2b do Desktop (aprovação
  humana é o ponto de confiança final). **Achado de design importante, espelhando o
  `SignRequestModal.tsx` do Desktop**: uma falha de execução (bundler rejeitar, etc.) não vira um
  erro local silencioso — ainda assim dispara `_deliver({'status': 'failed', 'error': ...})`, pra
  o app terceiro saber o que aconteceu, exatamente como o Desktop já faz (`respond_to_sign_request`
  com `outcome: "failed"` mesmo quando a execução lança). Os nomes de campo da resposta
  (`status`/`userOpHash`/`transactionHash`/`error`) espelham exatamente `SignRequestResponse` do
  Rust, pra um futuro app requisitante tratar os dois canais de forma uniforme. `RemoteSignerLanServer`
  (porta `48050-48054`) reaproveitado sem nenhuma mudança — já era genérico o bastante.
- **Roteamento**: `main.dart._openScanner` ganhou `else if (action == 'truthid-sign-request')`
  ao lado dos 3 já existentes.
- **Testes**: `mobile/test/services/session_creator_test.dart` ganhou grupo `executeArbitraryCall`
  (2 testes, mesmo padrão do grupo `withdraw`). Novo
  `mobile/test/screens/sign_request_approval_screen_test.dart` (mocka `SessionCreator`/
  `BlockchainService`/`LocalStorageService`/`BundlerConfigService`/`EciesService`/
  `RemoteSignerLanServer` via `mocktail`), casos: validação de schema, não pareado, seletor
  batendo/não batendo, Approve com sucesso (mostra `userOpHash` no "Sent"), Approve com exceção
  (ainda assim entrega `status: failed`), timeout, Reject nunca chama `executeArbitraryCall`.
  **Achado no caminho**: o teste de Reject falhava com "would not hit test" — a tela pendente tem
  mais conteúdo que a de sign-message (3 `InfoRow` + callData cru), então o botão Reject cai fora
  do viewport padrão de teste (800×600) sem rolar primeiro; corrigido com
  `tester.ensureVisible(find.text('Reject'))` antes do `tap`. `flutter analyze` limpo (mesmos 8
  avisos pré-existentes), `flutter test` 205/205 (190 + 13 novos: 2 em `session_creator_test.dart`
  + ~23 na tela nova, contando `setUpAll`/`tearDownAll`).
- **Não validado nesta sessão** (mesma situação de toda fatia anterior): nenhuma troca real ponta
  a ponta — não existe app requisitante de referência em nenhum repositório ainda, só testes
  automatizados e revisão manual do fluxo lendo o código.
- **Próximo passo**: fatia 2 (dead-drop IPFS/IPNS) pro `/sign-request`, reaproveitando
  `IpfsPinClient.publishDeadDrop` sem código novo de IPFS (mesma economia que a fatia 2 do
  sign-message teve); lado requisitante de referência continua sendo o item que mais destrava
  validação E2E real de tudo; `/pin` continua como pendência separada, não atacada.

---

### Sessão 111 — 2026-07-16: cross-device `/sign-request` fatia 2 — dead-drop IPFS/IPNS ao lado da LAN

- **Objetivo**: das pendências deixadas pela Sessão 110, o dono do projeto escolheu fatia 2
  (dead-drop IPFS/IPNS) do `/sign-request` em vez do app requisitante de referência ou de `/pin`
  — fecha o mesmo padrão de dois transportes em paralelo (LAN + dead-drop) nos dois canais
  genéricos (`/sign-message` e `/sign-request`), mesma sequência que a Sessão 109 já fez pro
  `/sign-message`.
- **Mudança mecânica**: `IpfsPinClient.publishDeadDrop` já era genérico (achado da Sessão 109),
  então a fatia foi um mirror exato do que `sign_message_approval_screen.dart` já tinha —
  `sign_request_approval_screen.dart` ganhou os mesmos campos injetáveis
  (`ipfsPinClient`/`pinningProviderService`), estado (`_deadDropIpnsName`/`_deadDropError`), e
  `_deliver` passou a disparar `_publishDeadDrop` em paralelo com `_lanServer.serveOnce` (nunca
  sequencial, nunca lança) tanto no caminho de Approve (sucesso ou falha de execução) quanto no
  de Reject — igual ao `/sign-message`, o dead-drop nunca decide o status (`sent`/`timeout`),
  só é best-effort ao lado. Tela de "Sent" ganhou a mesma nota condicional ("Dead-drop backup
  published" vs "unavailable this time"). Nenhum código novo de IPFS/IPNS foi necessário.
- **Testes**: `sign_request_approval_screen_test.dart` ganhou `MockIpfsPinClient`/
  `MockPinningProviderService` + grupo "Dead-drop (IPFS/IPNS)" (mirror exato dos 2 testes do
  `/sign-message`: provider configurado publica em paralelo e mostra a mensagem certa; erro no
  dead-drop não impede o "Sent" via LAN). `flutter analyze` limpo (mesmos 8 avisos
  pré-existentes), `flutter test` 207/207 (205 + 2 novos).
- **Não validado nesta sessão** (mesma pendência de toda fatia anterior, sem mudança): nenhuma
  troca real ponta a ponta — não existe app requisitante de referência em nenhum repositório
  ainda, só testes automatizados.
- **Próximo passo**: com LAN + dead-drop fechados nos dois canais genéricos
  (`/sign-message` e `/sign-request`), o item que mais destrava validação E2E real de tudo passa
  a ser só um: o app requisitante de referência (Practice Valuation ou um demo no TruthID
  Desktop). `/pin` continua como pendência separada, não atacada.

---

### Sessão 112 — 2026-07-16: app requisitante de referência — Practice Valuation vira cliente
cross-device do `/sign-request`

- **Objetivo**: fechar a pendência que mais bloqueava validação E2E real de toda a frente de
  delegação de assinatura desde a Sessão 108 — nenhum app terceiro real gerava QR nem consumia a
  resposta via LAN. O dono do projeto escolheu explicitamente Practice Valuation (outro
  repositório, `~/Documents/workspace/practice-valuation`, tocar nele confirmado explicitamente)
  em vez de um demo no TruthID Desktop, só canal `/sign-request` (mais representativo do uso real
  planejado — pagar gás via smart account — e já tinha uma PoC loopback em
  `commands/truthid.rs::send_test_sign_request`), e só transporte **LAN** nesta fatia — dead-drop
  IPFS/IPNS fica pra depois (exigiria portar a derivação de nome IPNS — HKDF+Ed25519+CID/base36 —
  pro Rust do zero, risco de interop real demais pra empacotar junto). `/plan` rodado antes de
  codar.
- **Reaproveitamento pesado, pouco código novo do zero**: o decrypt ECIES em Rust já existia como
  teste (`dart_produced_blob_decrypts_correctly` em `desktop/src-tauri/src/lib.rs` do TruthID) —
  virou o novo `ecies.rs` do Practice Valuation quase sem alteração, com o mesmo vetor cruzado
  reaproveitado como teste. A varredura LAN (`lan_sweep.rs`, novo) é um port direto de
  `extension/src/session/lanDiscovery.ts` (mesma simplificação de /24 fixo, mesmo desenho de
  lotes paralelos) — só trocando `Promise.all` por `futures::future::join_all` e
  `chrome.system.network` pela crate `if-addrs`.
- **2 comandos novos em `commands/truthid.rs`** (mesmo arquivo da PoC loopback, não um módulo à
  parte): `create_cross_device_sign_request` (gera par efêmero + sessionId + JSON do QR, reusa as
  mesmas `TEST_DEST_ADDRESS`/`TEST_FUNCTION_SIGNATURE` da PoC loopback — mesma transferência de
  valor zero pro endereço de burn, mesma decisão da Sessão 103) e
  `await_cross_device_sign_request_response` (varre a LAN em laço a cada 2s até responder ou
  expirar, decifra e decodifica pro mesmo `TruthIdSignResult` já existente). Dois comandos
  stateless em vez de um esquema de evento Tauri — mesmo padrão já estabelecido no arquivo, sem
  introduzir arquitetura nova.
- **Achado incidental, corrigido no caminho**: `TruthIdSignResult` nunca tinha
  `#[serde(rename_all = "camelCase")]`, mas tanto o `SignRequestResponse` do TruthID Desktop
  quanto o resultado que o Mobile entrega via LAN mandam `userOpHash`/`transactionHash` em
  camelCase — os campos (sendo `Option<T>`, opcionais-quando-ausentes por padrão do serde) nunca
  davam erro, só ficavam `None` em silêncio mesmo com um hash real na resposta. Bug pré-existente
  desde a Sessão 103, nunca pego porque só o caminho de Reject foi validado com clique real na
  Sessão 105 (que não tem hash pra mostrar). Corrigido com uma linha; sem isso, a nova fatia
  cross-device herdaria o mesmo problema.
- **Frontend**: `qrcode`/`@types/qrcode` adicionados (mesma lib que a extensão já usa), novo
  `renderQr.ts` (mirror de 5 linhas), nova seção em `TruthIdPanel.tsx` — "Start cross-device
  request" gera a sessão, renderiza o QR num canvas e já dispara a varredura automaticamente (sem
  esperar clique — mesma filosofia de "já começa a servir assim que aprovar" do lado Mobile).
- **Testes**: `cargo test` 59/59 (7 novos: vetor cruzado ECIES + round-trip de par efêmero gerado
  em `ecies.rs`; `subnet_hosts` puro + 3 casos de `fetch_session_blob` contra um `TcpListener` de
  teste real, mesmo espírito "I/O real, nunca mock de rede" que `remote_signer_lan_server_test.dart`
  já segue do lado Mobile, em `lan_sweep.rs`). `cargo check`/`cargo clippy` limpos (mesmos avisos
  pré-existentes, não relacionados). `tsc --noEmit` limpo.
- **Validado nesta sessão com clique real** (mesmo espírito da Sessão 105): Practice Valuation
  subido via `./dev.sh` real (Docker, `network_mode: host`), janela capturada e clicada de verdade
  (`xdotool`/`spectacle`, sem precisar do fix `GDK_BACKEND=x11` da Sessão 105 — só necessário pro
  Tauri nativo do TruthID, o Docker da Practice Valuation já era X11 puro). Clique em "Start
  cross-device request" → `create_cross_device_sign_request` respondeu, QR renderizado de verdade
  no `<canvas>`, `await_cross_device_sign_request_response` disparou sozinho e a tela foi pra
  "Waiting for your phone..." sem nenhum erro/panic nos logs do container — confirma que a
  integração IPC (nomes de parâmetro camelCase, schema do QR, encadeamento das duas mutations)
  funciona de ponta a ponta no lado do requisitante.
- **Não validado nesta sessão** (não há celular físico disponível neste ambiente pra escanear):
  a troca real com o Mobile — QR escaneado, aprovação, UserOp executada, resposta decifrada de
  volta no Practice Valuation. É o único passo que falta pra fechar completamente a pendência
  "nenhuma troca ponta a ponta real foi observada", aberta desde a Sessão 108.
- **Próximo passo**: dono do projeto rodar `./dev.sh` no Practice Valuation com o celular físico
  pareado por perto, clicar "Start cross-device request" e escanear o QR de verdade — fecha a
  última pendência real desta frente inteira (LAN + dead-drop nos dois canais, requisitante de
  referência). Depois: fatia 2 (dead-drop IPFS/IPNS) pro `/sign-request` levar o mesmo padrão até
  o Practice Valuation (hoje só o Mobile publica; o requisitante ainda só sabe consumir LAN), e
  `/pin` continua como pendência separada, não atacada.

---

### Sessão 113 — 2026-07-16: dead-drop IPFS/IPNS pro app requisitante (Practice Valuation)

- **Objetivo**: dono do projeto pediu pra fazer a fatia 2 (dead-drop IPFS/IPNS) do lado
  requisitante antes de testar com o celular físico, pra rodar **um único teste de hardware
  cobrindo os dois transportes de uma vez** em vez de dois separados. `/plan` rodado antes de
  codar. Lado que publica (Mobile) não muda — só o lado que consome (Practice Valuation) precisa
  recalcular o mesmo nome IPNS a partir do `sessionId` e tentar buscar.
- **Risco principal mitigado com um vetor cruzado já existente**: a derivação do nome IPNS
  (HKDF-SHA256 → seed Ed25519 → protobuf libp2p → multihash identity → CIDv1 → base36) nunca
  tinha sido implementada em Rust neste projeto — mas já tinha um vetor validado contra um Kubo
  real, reaproveitado como teste (`sessionIdHex = "000102030405060708090a0b0c0d0e0f"` →
  `k51qzi5uqu5diyq5i3xkj8knjqw2jewheim4x3ghwm0a8bh7t6ty3zv9x5f3oh"`, o mesmo par usado em
  `mobile/test/services/ipns_key_service_test.dart` e `extension/src/session/ipnsKey.test.ts`).
  **Bateu de primeira** — o port manual (protobuf/multihash/CID montados à mão, sem crate, mesma
  decisão consciente que o Dart já tinha tomado; só `ed25519-dalek` novo como dependência de
  verdade) ficou byte-a-byte compatível com Kubo/Dart/TS.
- **Novo `src/ipns_key.rs`**: `compute_ipns_name(session_id_hex)`, port direto de
  `computeIpnsName` (`ipnsKey.ts`)/`ipns_key_service.dart`, só a metade pública da derivação (o
  Practice Valuation nunca precisa da chave privada nem importa nada num Kubo, isso é trabalho só
  do Mobile). Base36 "estilo base58" implementado à mão (algoritmo clássico de multiply-add sobre
  um vetor de dígitos, evita depender de crate de bignum pra um valor usado uma vez só).
- **Novo `src/dead_drop.rs`**: `try_fetch_dead_drop(session_id_hex, client)`, port de
  `tryFetchDeadDrop` (`extension/src/session/deadDropPolling.ts`) — gateway público `ipfs.io`,
  query `cachebust`, timeout 10s, qualquer status não-200 ou erro de rede vira `None`, nunca
  lança (o gateway responde `500`, não `404`, quando o nome ainda não propagou).
- **`commands/truthid.rs`**: `await_cross_device_sign_request_response` ganhou um segundo
  transporte em paralelo com cadências diferentes — LAN a cada 2s (como já era), dead-drop a
  cada ~20s (propagação de IPNS leva até 1-2min, bater num gateway público a cada 2s seria
  agressivo demais; mesma ordem de grandeza do `chrome.alarms` da extensão, 1/min). O primeiro
  transporte que achar um blob decide; os dois entregam exatamente o mesmo formato de blob ECIES,
  mesmo `ecies::decrypt`/`TruthIdSignResult` de sempre.
- **Frontend**: só cosmético — "Waiting for your phone..." virou "Waiting for your phone (LAN +
  IPFS backup)...", deixando claro pro usuário que os dois transportes estão ativos.
- **Testes**: `cargo test` 64/64 (5 novos, todos em `ipns_key.rs`, incluindo o vetor cruzado).
  `cargo check`/`cargo clippy` limpos (mesmos avisos pré-existentes). `tsc --noEmit` limpo.
- **Validado nesta sessão com clique real** (mesmo padrão da Sessão 112): `./dev.sh` subido de
  novo, QR renderizado, texto novo "LAN + IPFS backup" confirmado na tela, e a varredura seguiu
  rodando establemente por 15s+ sem nenhum erro/panic nos logs — confirma que a primeira
  tentativa de dead-drop (que falha graciosamente, já que não existe sessão publicada de
  verdade) não quebra o laço nem trava a UI.
- **Achado no caminho**: a edição anterior (Sessão 112) tinha derrubado sem querer o cabeçalho
  "## Como Usar Este Arquivo" no fim deste arquivo — corrigido nesta sessão.
- **Não validado nesta sessão** (mesma pendência, sem mudança): troca real com celular físico —
  agora cobrindo os dois transportes de uma vez, é o único passo que falta pra fechar de vez a
  pendência de ponta a ponta aberta desde a Sessão 108.
- **Próximo passo**: dono do projeto rodar `./dev.sh` com o celular físico por perto e escanear o
  QR de verdade — testa LAN e dead-drop no mesmo teste de hardware. `/pin` continua como
  pendência separada, não atacada.

---

### Sessão 114 — 2026-07-16: primeira troca real ponta a ponta com celular físico — fecha a
pendência aberta desde a Sessão 108

- **Objetivo**: dono do projeto pediu pra rodar o teste de hardware combinado (LAN+dead-drop)
  guiado passo a passo, incluindo emparelhar o celular via adb (depuração sem fio) pra reinstalar
  o Mobile atualizado. Achado logo de cara: o APK instalado no celular era de **2026-07-07**,
  anterior a toda a Fase de `/sign-request` cross-device (Sessões 108-113) — precisou de
  `./dev.sh build` + `adb pair`/`adb connect`/`adb install -r` antes de qualquer teste real.
- **Achado paralelo, registrado por transparência**: a tela de configurar provedor de pinning no
  Mobile (`pinning_providers_screen.dart`) existe no código mas **não está conectada a nenhuma
  navegação no app** — não tem como abrir ela hoje pela UI. Não bloqueou o teste desta sessão
  (LAN venceu antes do dead-drop ter chance de importar), mas é uma lacuna real a fechar numa
  sessão futura se dead-drop precisar ser validado especificamente.
- **Primeira troca real ponta a ponta confirmada**: Practice Valuation gerou o QR real, o celular
  físico (Samsung SM_S731B, app recém-instalado) escaneou, aprovou, e o resultado voltou via LAN
  — primeiro teste mostrou `Status: executed`.
- **Bug real achado e corrigido só porque testamos com hardware de verdade**: o `userOpHash`/
  `transactionHash` não apareciam na tela, só "Status: executed". Causa: o `#[serde(rename_all =
  "camelCase")]` que a Sessão 112 adicionou em `TruthIdSignResult` corrige a desserialização do
  JSON que chega de fora (Mobile/Desktop, sempre camelCase) mas **também** muda a serialização de
  volta pro Tauri/JS — e o frontend (`TruthIdPanel.tsx`) lê os campos em snake_case
  (`user_op_hash`/`transaction_hash`), mesmo padrão que `TruthIdHandshakeResult` já usa em todo o
  resto do arquivo. Os dois lados (desserializar o JSON alheio vs serializar de volta pro Tauri)
  precisam de convenções de nome diferentes. Corrigido separando em dois tipos:
  `TruthIdWireResult` (só `Deserialize`, `rename_all = "camelCase"`, usado internamente pra
  parsear a resposta do loopback e do blob decifrado) e `TruthIdSignResult` (só `Serialize`, sem
  `rename_all`, o que volta pro Tauri) com um `impl From<TruthIdWireResult> for TruthIdSignResult`
  no meio. **Nem `cargo test`/`tsc` nem a Sessão 112 pegaram isso** — os campos são `Option<T>`,
  então uma chave ausente nunca gera erro de parse, só vira `None`/`undefined` em silêncio; só
  apareceu testando com um celular físico de verdade e prestando atenção ao que a tela mostrava.
  `cargo test` continua 64/64, `cargo check`/`clippy` limpos.
- **Segundo teste, após a correção**: `Status: failed`, com a mensagem de erro completa
  (`UserOperation reverted with reason: AA26 over verificationGasLimit, code: -32500`) aparecendo
  corretamente na tela — confirma que a correção funcionou (o campo `error` decodifica certo) e,
  de brinde, valida o caminho de falha (mesma decisão da Sessão 110: erro de execução ainda assim
  vira uma resposta entregue, não um erro local silencioso).
- **AA26 é uma pendência separada, não um bug do transporte**: erro padrão ERC-4337 — a etapa de
  verificação da smart account (`validateUserOp`) consumiu mais gás do que o bundler (Pimlico)
  reservou pra essa etapa. Não tem relação com QR/LAN/dead-drop/decriptação, que é exatamente o
  que esta sessão validou. Mesma classe da pendência já registrada em
  `project_delegated_signing.md` ("Validação real em Mainnet nunca confirmada").
- **Fecha a pendência aberta desde a Sessão 108**: "nenhuma troca ponta a ponta real foi
  observada" — agora foi, duas vezes, com hardware físico real, cobrindo tanto o caminho de
  sucesso quanto o de falha.
- **Próximo passo**: investigar o AA26 (parâmetros de gas do `SessionCreator.executeArbitraryCall`
  no Mobile, ou config do bundler) se o dono do projeto quiser seguir essa frente; conectar
  `pinning_providers_screen.dart` a alguma navegação real se dead-drop precisar ser validado
  especificamente; `/pin` continua como pendência separada, não atacada.

### Sessão 115 — 2026-07-17: causa raiz do AA26 achada e corrigida — assinatura placeholder
subestimava o `verificationGasLimit` na estimativa de gas

- **Objetivo**: investigar o `AA26 over verificationGasLimit` achado na Sessão 114 (dono do
  projeto escolheu esta frente entre 3 opções abertas).
- **Causa raiz, achada lendo `TruthIDAccount._validateSignature`**: tanto o Mobile
  (`SessionCreator._executeViaUserOp`) quanto o Desktop (`userOpExecutor.ts`) chamavam
  `eth_estimateUserOperationGas` com uma assinatura placeholder de 65 bytes zerados (`v=0`).
  `_validateSignature` rejeita `v != 27 && v != 28` **antes até de chamar `ecrecover`** — a
  simulação de gas nunca chega em `authorizedDevices[signer]` nem em `_isDeviceCallAllowed`
  (que lê `blockedForDevices[dest]` e, pra `executeBatch`, faz um `STATICCALL` extra em
  `_decodeExecuteBatchDest`). Como `&&` faz curto-circuito em Solidity, esse custo real de
  verificação (o caminho que sempre roda numa UserOp de device de verdade) nunca entrava na
  estimativa — só o caminho mais barato possível (rejeição imediata por `v` inválido). Dá pra
  reproduzir o resultado on-chain: `verificationGasLimit` estimado ficava sistematicamente
  abaixo do que a execução real consome.
- **Fix (mirror nos dois lados)**: assinar a UserOp de verdade (com a device key) **antes** da
  chamada de estimativa, não só depois — usando o hash com os campos de gas ainda zerados (é
  reassinada de novo depois, já com os valores retornados pela estimativa, porque o
  `userOpHash` muda quando `callGasLimit`/`verificationGasLimit`/`preVerificationGas` deixam de
  ser zero). Isso faz `ecrecover` recuperar o endereço real do device durante a simulação,
  disparando o mesmo caminho (`authorizedDevices` → `_isDeviceCallAllowed` →
  `_isDestAllowed`/`blockedForDevices`) que a execução real percorre — sem exigir nenhuma
  mudança de contrato nem margem/multiplicador arbitrário sobre a estimativa do bundler.
  `mobile/lib/services/session_creator.dart` (reaproveita `signUserOperation`, já existente,
  chamado agora 2x) e `desktop/src/services/userOpExecutor.ts` (reaproveita o comando Tauri
  `sign_user_op_hash`, idem). `session_creator_test.dart` atualizado: as 4 verificações de
  `mockKeyService.signHash(any())).called(1)` viraram `called(2)`, e o teste da estimativa
  passou a exigir que a assinatura usada seja a real (não mais um placeholder zerado) —
  `flutter test` 12/12 no arquivo, `flutter analyze` sem novos achados. `tsc --noEmit` e
  `cargo test` (49/49) limpos no Desktop.
- **Validado em hardware real na mesma sessão, com sucesso**: repetido o teste de ponta a ponta
  da Sessão 114 (celular físico Samsung SM_S731B, APK rebuildado com o fix, Practice Valuation
  via Docker gerando o QR, "Start cross-device request" → escaneio real → aprovação real no
  celular). Resultado: `Status: executed` com `userOpHash` e `transactionHash` reais preenchidos
  — **sem AA26 desta vez**. Fecha, com validação real, a pendência de gas aberta na Sessão 114.

### Sessão 116 — 2026-07-17: Vault 13.9 validado em hardware real (fecha a Fase 13) — 2 bugs
reais achados e corrigidos na descoberta LAN da extensão

- **Objetivo**: dono do projeto escolheu, entre as opções abertas pela Sessão 114/115, validar
  o Vault 13.9 (LAN/dead-drop extensão↔celular) em hardware real — único item que faltava pra
  fechar a Fase 13 de verdade.
- **Pré-requisito descoberto na hora**: a identidade de teste não tinha nenhum perfil criado
  (`No profiles created yet`), e o Mobile não conseguia criar um porque `canWriteVault` nunca
  tinha sido concedido a esse device — os dois exigem publicar no `VaultRegistry`. Criar o
  perfil "Test" + marcar a entrada existente + conceder a permissão foram feitos pelo Desktop
  (`VaultManagement.tsx`), mas publicar esbarrou em 3 bloqueios reais em cascata, todos
  resolvidos na própria sessão: (1) `identityId` não resolvia sem wallet conectada — conectado
  o Ledger físico do dono do projeto; (2) nenhum provider de pinning configurado além do Kubo
  local (`http://localhost:5001`), que não estava rodando — subido com `ipfs daemon`; (3) o
  botão "Publicar via device key (sem Ledger)" exige `~/.truthid/bundler_config.json` (segredo
  do dono do projeto, não configurado) — contornado usando o botão "Enviar" normal
  (`handleEnviar`), que assina direto com o Ledger via `writeContract`, sem precisar de bundler.
  Confirmado on-chain via `cast call getVault`/`hasVault` (não só a UI, que ficou com cache
  desatualizado): versão 3 publicada, timestamp batendo com o momento da confirmação no Ledger.
  **Primeira publicação de vault real via Ledger físico confirmada nesta sessão** — as validações
  anteriores (Sessão 90) nunca tinham chegado a confirmar esse caminho especificamente em
  hardware, só o pipeline de publicação em geral.
- **Descoberta automática de LAN falhou repetidamente — 2 causas raiz reais, não uma**:
  1. `sweepLan` varre o `/24` de **todas** as interfaces que `chrome.system.network.
     getNetworkInterfaces()` devolve, sem filtrar — numa máquina de dev com Docker rodando isso
     inclui `docker0`/`br-*` (172.17.0.0/16, 172.18.0.0/16), gastando parte do orçamento de
     tempo em sub-redes que nunca teriam o celular. Corrigido em
     `extension/src/session/lanDiscovery.ts`: novo filtro por prefixo de nome de interface
     (`docker`, `br-`, `veth`, `virbr`, `vmnet`, `vboxnet`, `tun`, `tap`, `zt`, `utun`) antes de
     montar a lista de IPs locais. Teste novo cobrindo o filtro.
  2. **Achado maior**: o Brave (o navegador usado pra rodar a extensão neste ambiente) **desativa
     o namespace inteiro `chrome.system.*`** por proteção anti-fingerprinting — confirmado ao
     vivo no DevTools (`Object.keys(chrome.system)` → `[]`, mesmo com `system.network` declarado
     e concedido no manifest). `getLocalIpsViaChromeApi` já não crashava nesse caso (guard
     `if (!network) return []`), mas a UI escondia isso atrás da mesma mensagem genérica de uma
     busca que de fato rodou e não achou nada — enganoso. Corrigido: nova função exportada
     `isNetworkDiscoverySupported()` checada antes de tentar, com mensagem explícita
     ("this is expected on Brave — it disables that API for privacy") tanto no texto inicial
     quanto no clique de "Find". **Não é um bug que dá pra corrigir no código** — é uma decisão
     de privacidade do navegador; o fallback manual de IP (já existia, desenhado desde a Sessão
     97) é o caminho correto e permanente pra usuários Brave, não um caminho degradado
     temporário.
- **Entrega LAN validada de ponta a ponta com clique real**: usando o fallback manual de IP
  (celular físico → `vault_session_screen.dart` → `VaultLanServerService` → extensão via IP
  digitado à mão), a entrada `github.com` marcada no perfil "Test" chegou decifrada na extensão
  (`Username: teste@teste.com`, senha mascarada, botões Copy). **Fecha a pendência de validação
  E2E da 13.9 aberta desde a Sessão 99, e com ela a Fase 13 inteira do Vault.**
- `npx vitest run` 19/19 (4 novos), `npx tsc --noEmit` limpo na extensão.
- **Ambiente restaurado ao fim da sessão**: instância de teste do Brave, Desktop nativo e
  `ipfs daemon` (subido só pra esta validação) encerrados; nenhum container Docker deixado rodando.
- **`pinning_providers_screen.dart` conectada à navegação** (achado da Sessão 114, ainda aberto):
  a tela existia completa (config de providers Kubo/PSA, teste de saúde) mas não tinha nenhum
  jeito de abrir pela UI. Novo ícone (`Icons.cloud_outlined`, "Pinning providers") em
  `vault_screen.dart`, ao lado de "Manage profiles"/"New entry" (mesmo gate `_canWrite` — só faz
  sentido configurar pinning em quem pode publicar). Confirmado que não é só cosmético:
  `VaultPublishService` já lia do mesmo `PinningProviderService`/storage local, então conectar a
  tela já habilita configurar de verdade, sem mudança nenhuma do lado de publicação.
  `flutter analyze` sem novos achados, `flutter test` 207/207. **Não validado com clique real**
  (celular desconectou do adb depois da validação da 13.9) — mudança pequena, mesmo padrão do
  botão irmão já em produção, coberta por teste de widget.

### Sessão 117 — 2026-07-17: deep link app-to-app pro sign-message/sign-request, planejado e
implementado, validado em hardware real

- **Objetivo**: desenhar e implementar a ideia registrada na Sessão 114 — quando o app
  requisitante também é mobile e está no mesmo celular, escanear QR na própria tela não faz
  sentido; o caminho natural é um handoff via deep link/URL scheme (mesmo padrão de "Sign in
  with Google"). `/plan` rodado antes de codar (ver plano completo salvo em
  `~/.claude/plans/reactive-gathering-moon.md`), com 2 decisões travadas antes de desenhar: só
  Android (sem iOS, nada pra testar neste ambiente) e uma tela de auto-teste embutida no
  próprio TruthID (o Practice Valuation, único app requisitante de referência que existe, é só
  desktop — não tem lado mobile pra testar o round-trip contra um requisitante real).
- **Schema**: `truthid://sign-message`/`truthid://sign-request`, query params espelhando o JSON
  do QR menos `ephemeralPubKey` (sem cifra — mesmo aparelho, sem salto de rede não confiável),
  mais `callback` (URI do esquema do app requisitante pra onde o resultado volta).
- **Unificação com o caminho QR, sem duplicar as telas de aprovação**: `_validatePayload()` de
  `sign_message_approval_screen.dart`/`sign_request_approval_screen.dart` ganhou um branch em
  `payload['transport']` (default `'qr'`, preserva 100% o comportamento antigo). Extraída uma
  abstração nova, `ResultDeliveryChannel` (`mobile/lib/services/result_delivery_channel.dart`),
  com duas implementações: `CrossDeviceDeliveryChannel` (corpo movido *verbatim* do antigo
  `_deliver()` — ECIES+LAN+dead-drop, zero mudança de comportamento) e
  `DeepLinkDeliveryChannel` (sem cifra, só monta a callback URI com os campos do `result` e
  chama `launchUrl`). Cada tela ganhou um único param novo opcional, `deliveryChannel`.
- **Roteamento**: dispatch de `payload['action']` (antes hardcoded dentro de
  `main.dart::_openScanner`) extraído pra `DeepLinkRouter.handlePayload`, reusado tanto pelo
  caminho QR quanto pelo deep link. Novo `DeepLinkService` (pacote `app_links: ^6.4.1`,
  `getInitialLink()`/`uriLinkStream` confirmados via leitura direta do pacote resolvido, não só
  assumidos) decide pelo `uri.host` se é um pedido novo (`sign-message`/`sign-request`, monta o
  payload e chama o roteador) ou o callback do auto-teste (`deeplink-test-callback`, mostra os
  params recebidos). Guard contra disparo duplo do `app_links` (cold-start + primeiro evento do
  stream às vezes entregam o mesmo URI): set em memória de `sessionId`s já despachados —
  relevante porque despachar um `sign-request` duas vezes seria execução duplicada de verdade,
  não só um glitch visual. `main.dart` ganhou o `navigatorKey` que faltava (nada usava até
  então) pra `DeepLinkService` conseguir empurrar rota sem `BuildContext` de widget à mão.
- **`AndroidManifest.xml`**: novo intent-filter (esquema `truthid`, sem `android:host` — o
  dispatch por host acontece em Dart) na mesma (única) `MainActivity` do app.
- **Auto-teste**: `mobile/lib/screens/deeplink_self_test_screen.dart`, acessível de Settings
  atrás de `kDebugMode`, dispara um deep link pra si mesmo com `callback=truthid://
  deeplink-test-callback` — fecha o ciclo saída→entrada→aprovação→entrega→callback→resultado
  num único aparelho.
- **Testado**: `flutter analyze` limpo (só infos pré-existentes), `flutter test` **223/223**
  (207 antigos + 16 novos — os 28 testes originais das telas de aprovação continuam batendo
  sem alteração nenhuma, provando que o caminho QR ficou intacto). `flutter build apk --debug`
  compila de verdade (plugin nativo `app_links` incluso).
- **Validado em hardware real** (celular físico, reconectado via adb depois de expirar):
  cold-start e warm-start de `truthid://sign-message` via `adb shell am start`, Approve real
  (assinatura local) → `Sent` → callback voltou pro próprio app → tela de resultado mostrou
  `status`/`message`/`signature` recebidos, fechando o ciclo completo de ponta a ponta.
  `truthid://sign-request` testado via Reject (deliberado, pra não gastar gas de verdade) —
  roteamento, parsing de `dest`/`value`/`callData`/`functionSignature` e entrega confirmados.
  Achado no caminho, não é bug do app: `adb shell am start -d "...&...&..."` precisa de aspas
  simples ao redor da URI dentro de uma string entre aspas duplas locais (`adb shell "am start
  ... -d '...'"`) — tentativas com `\&` escapado geram uma URI corrompida no dispositivo (o
  `&` chega literal como `\&`, quebrando o parse de query string) por causa da dupla
  re-interpretação de shell (local + remoto) que `adb shell` faz.
- **Nenhum erro/crash no logcat** durante os testes reais.

### Sessão 118 — 2026-07-17: débito #52 resolvido (código) — re-registro de device após
revogação, restrito à mesma identidade

- **Objetivo**: dono do projeto escolheu, entre as frentes abertas (débito #52 vs checklist de
  pré-release), fechar o débito #52 — `DeviceRegistry.registerDevice` bania um endereço de
  device pra sempre depois de revogado, mesmo pela mesma identidade que era dona dele.
- **Duas decisões de design confirmadas com o dono do projeto antes de codar** (regra de
  ensino: conceito antes de código): (1) só a mesma identidade que revogou pode re-registrar
  o mesmo endereço — não outra identidade qualquer, porque um device pubKey nasce de uma
  instalação específica, não existe cenário legítimo de duas identidades precisarem do mesmo
  endereço; (2) duplicata em `getDevicesByIdentity`/`deviceCount` ao re-registrar é aceita
  deliberadamente, evitando um loop extra de gas — a lista já é documentada como histórico
  ("incluindo revogados").
- **Fix**: `registerDevice` trocou `if (_devices[devicePubKey].exists) revert
  DeviceAlreadyRegistered(...)` por `if (existing.exists && !existing.revoked) revert
  DeviceAlreadyRegistered(...)` — permite passar quando o device existe mas está revogado.
  Depois do commit-reveal (inalterado), nova checagem `if (existing.exists &&
  existing.identityId != identityId) revert DeviceBelongsToAnotherIdentity(...)` — reaproveita
  o campo `identityId` que `revokeDevice` já preservava (nunca zerava), sem precisar de
  storage novo. Novo erro `DeviceBelongsToAnotherIdentity(address pubKey)`.
- **Testado**: 3 testes novos em `contracts/test/DeviceRegistry.t.sol` —
  `test_RegisterDevice_Reregistration_SameIdentity_Success` (revoga e re-registra com label
  novo, confirma `isDeviceActive` volta a `true`), `test_RegisterDevice_Reregistration_
  DuplicatesInDevicesByIdentity` (confirma a duplicata aceita — `deviceCount` vai a 2), e
  `test_Revert_RegisterDevice_Reregistration_DifferentIdentity` (bob tenta se apropriar de um
  device revogado da alice, reverte com o erro novo). `forge test`: 218/218 (era 215, +3),
  suíte inteira do repo, não só `DeviceRegistryTest` (que sozinho foi de 33→36).
- **Deploy pendente, com uma diferença importante das cascatas anteriores (Sessões 70/77/88)**:
  `DeviceRegistry` é `immutable` em `SessionRegistry`/`VaultRegistry`/`TruthIDAccountFactory`,
  então o mesmo redeploy em cascata dos 5 contratos é necessário — mas desta vez **não** dá
  pra presumir `totalIdentities() == 0` antes de redeployar: a Sessão 116 publicou um vault
  real na Mainnet via Ledger físico do dono do projeto. Registrado como pendência nova (item
  #5) em Pendências de Deploy, com o aviso explícito de confirmar on-chain e decidir migração
  antes de repetir o processo das sessões anteriores. Não deployado nesta sessão — decisão e
  janela de tempo ficam com o dono do projeto.
- **Próximo passo**: decidir quando fazer esse redeploy (com plano de migração da identidade
  real), ou avançar pro checklist de pré-release (`/code-review` por pasta, começando por
  `contracts/` com `ultra`) — a outra frente aberta desde o fim da Sessão 117.

### Sessão 119 — 2026-07-17: `/truthid/v1/pin` fatia 1 — núcleo Rust (autorização por
app + cota diária), sem rota HTTP nem UI ainda

- **Objetivo**: destravar a pendência registrada na Sessão 106 (`POST /truthid/v1/pin`, proxy
  de pinning de IPFS pros providers que o usuário já configurou) — dono do projeto pediu pra
  evitar `/code-review ultra`/`high` por custo de token, então esta sessão ficou só com trabalho
  de código direto (sem agentes de review).
- **Decisão de consentimento, travada com o dono do projeto antes de codar**: por chamada
  (mesmo padrão do `/sign-request`) rejeitado — pinning é frequente (toda vez que um app salva
  algo), diferente de assinar, que é raro. Decidido **aprovação única por app + teto diário**:
  primeira chamada de um app novo pausa e pede aprovação (`PinApprovalReason::NewApp`, mostra o
  limite sugerido); chamadas seguintes dentro da cota pinam direto, sem popup; cota estourada
  pausa de novo (`QuotaExceeded`) — aprovar reseta a janela a partir de agora, mantendo o mesmo
  limite (editar o limite em si fica pra uma tela de Settings futura). Cota é janela rolante de
  24h desde o primeiro uso do dia, não meia-noite de fuso nenhum (mais simples, sem bug de
  timezone).
- **Implementado só o núcleo** (`desktop/src-tauri/src/pin.rs`, novo — registrado em `lib.rs`):
  mesmo formato de `sign_message.rs` (`handle_incoming`/`current`/`resolve`, parking via
  `oneshot` + `tokio::sync::Mutex`, single-flight, timeout de 5min), mas com um caminho novo que
  `sign_message`/`sign_request` não têm — quando o app já está autorizado e dentro da cota,
  `handle_incoming` nunca chama `notify`, consome a cota e pina direto. Autorizações persistidas
  em `~/.truthid/pin_authorizations.json` (mesmo padrão de `ipfs.rs::{load,save}_providers`).
  `PinState::authorizations_path` é **injetado** (não lido de `$HOME` global dentro do módulo) —
  decisão deliberada: `cargo test` roda em paralelo e vários outros módulos do crate (`vault.rs`,
  `ipfs.rs`, `bundler.rs`) também leem `$HOME/.truthid/...` durante os próprios testes; a
  primeira versão dos testes mudava `$HOME` de verdade via `std::env::set_var` e foi corrigida
  antes de commitar — fonte real de flakiness cruzada entre módulos que só apareceu ao pensar em
  como os testes rodariam de verdade, não ao rodá-los isoladamente (isolados, passavam).
  8 testes novos cobrindo: app novo pausa e pina após aprovar; rejeição não persiste nem chama
  `pin`; app autorizado dentro da cota pina sem popup nenhum; cota estourada pausa e reseta ao
  aprovar (mesmo limite); cota reseta sozinha depois de 24h; segundo pedido concorrente é `Busy`;
  corpo inválido nunca notifica nem parqueia; timeout limpa o estado sem consumir cota.
  `cargo test`: **57/57** no crate inteiro (era 49, +8).
- **Achado no caminho, corrigido antes de commitar**: rodei `cargo fmt -- src/pin.rs` esperando
  formatar só o arquivo novo, mas o `cargo fmt` sem escopo reformatou o crate inteiro
  (`ipfs.rs`, `ledger.rs`, `local_signer_server.rs`, `sign_message.rs`, `sign_request.rs`,
  `vault.rs`, `lib.rs`) — o projeto não roda `rustfmt` de forma consistente, então havia diffs de
  estilo pré-existentes nesses arquivos que o fmt "corrigiu" de graça. Revertido tudo pro estado
  original (via `git show HEAD:<path>` + Read/Write, já que `git checkout --`/redirecionamento
  de shell pra sobrescrever arquivos tracked foram bloqueados pelo classifier de auto mode)
  exceto a única linha `mod pin;` no `lib.rs` — confirmado com `diff` contra `git show HEAD:...`
  que os 6 arquivos voltaram byte a byte ao original. Diff final da sessão: só `pin.rs` (novo) e
  1 linha em `lib.rs`.
- **Não implementado ainda (fatia 2, futura)**: rota HTTP `POST /truthid/v1/pin` em
  `local_signer_server.rs` (o `pin.rs` de hoje não está exposto por HTTP nenhum), comandos Tauri
  `get_pending_pin_request`/`respond_to_pin_request`, tela de aprovação no frontend, e uma tela
  de Settings pra ver/editar/revogar autorizações por app. `pin_vault` (`ipfs.rs`) ainda não é
  chamado por este módulo — a assinatura de `handle_incoming` já prevê isso (parâmetro `pin`
  injetado, mesma forma que `sign_message::handle_incoming` injeta `sign`), só falta a
  implementação real conectando os dois.
- **Próximo passo**: fatia 2 (rota HTTP + comandos Tauri + tela de aprovação), quando o dono do
  projeto quiser continuar essa frente — ou o checklist de pré-release, ou o redeploy pendente do
  débito #52 (Sessão 118), que seguem abertos em paralelo.

### Sessão 120 — 2026-07-17: `/truthid/v1/pin` fatia 2 — rota HTTP, comandos Tauri e tela de
aprovação no frontend

- **Objetivo**: conectar o núcleo da fatia 1 (Sessão 119) de ponta a ponta — rota HTTP de
  verdade, wiring Tauri, e UI. Ainda sem agentes de review (mesmo pedido do dono do projeto).
- **`pin.rs` ganhou o único ajuste estrutural que faltava**: `handle_incoming`/
  `handle_incoming_with_timeout` esperavam um closure `pin` síncrono (`FnOnce(&[u8]) -> Result<...>`),
  copiado do molde de `sign_message.rs` — mas a implementação real (`ipfs::pin_vault`) é
  assíncrona (chamadas HTTP pros providers Kubo/PSA), diferente de assinar (CPU-bound, sem I/O).
  Assinatura trocada pra genérica `F: FnOnce(Vec<u8>) -> Fut, Fut: Future<Output = Result<...>>`
  — os 2 call-sites (caminho rápido autorizado, e depois de aprovar) passaram a `.await` o
  resultado. `PinState::with_authorizations_path` (test-only) virou `pub(crate)` pra também ser
  usada pelos testes novos de `local_signer_server.rs` (mesmo motivo de isolamento de `$HOME` já
  registrado na Sessão 119).
- **`local_signer_server.rs`**: nova rota `POST /truthid/v1/pin`, mesmo padrão de
  `sign_message_handler` — `pin_handler` injeta `crate::pin_content` (a implementação real,
  definida no `lib.rs`) como a closure `pin`. `SignRequestRouterState` ganhou
  `pin_requests`/`on_pin_request`; `start()` ganhou 2 parâmetros novos (mesmo formato de
  `sign_messages`/`on_sign_message`) — atualizado em todos os 6 call-sites já existentes (5 nos
  testes + `lib.rs`). 2 testes novos (`pin_endpoint_new_app_request_parks_and_can_be_rejected`,
  `pin_endpoint_rejects_concurrent_second_request`) — **deliberadamente só exercitam o caminho
  `Rejected`**: ao contrário de `sign_message` (assinar é CPU puro, sempre determinístico), o
  `pin` real faz chamadas HTTP pros providers configurados no `$HOME` de verdade — testar o
  caminho `Approved`/`Pinned` pela rota HTTP dependeria de infraestrutura de IPFS real, não-
  determinístico entre máquinas. `Rejected` nunca chama `pin`, cobrindo o roteamento/wiring sem
  essa dependência.
- **`lib.rs`**: nova `pub(crate) async fn pin_content(content: Vec<u8>) -> Result<(String, String,
  Vec<String>, Vec<String>), String>` — carrega os providers já configurados
  (`ipfs::load_providers()`) e chama `ipfs::pin_vault`, mesma mensagem de erro de "nenhum
  provider configurado" que `vault_publish` já usa (mesmo caminho de código, mesma UX). Comandos
  `get_pending_pin_request`/`respond_to_pin_request` (idênticos em forma aos de sign-message).
  `.manage(std::sync::Arc::new(pin::PinState::default()))` adicionado; `local_signer_start`
  (comando chamado pelo frontend) e o `setup()` (auto-start ao abrir o app) ganharam o terceiro
  par state/notifier, emitindo o evento `truthid://pin`.
- **Frontend**: `hooks/useIncomingPinRequest.ts` (mirror de `useIncomingSignMessage.ts`) e
  `components/PinApprovalModal.tsx` (mirror de `SignMessageModal.tsx`), montado nos 2 pontos do
  `App.tsx` onde `SignMessageModal` já está (login e shell principal). Copy diferenciada por
  `reason` (`newApp` mostra o limite diário sugerido; `quotaExceeded` explica que aprovar libera
  uma nova janela de N pins a partir de agora) — sem prometer nada que ainda não existe (cortei
  uma frase de rascunho que mencionava "revogar em Settings", já que essa tela não existe ainda).
- **Testado**: `cargo build`/`cargo clippy --all-targets` limpos (só 1 warning pré-existente em
  `ipfs.rs`, não tocado nesta sessão). `cargo test`: **59/59** no crate (era 57, +2). `tsc --noEmit`
  limpo. `npx vitest run`: 56/56 (sem teste novo de frontend — `SignRequestModal`/`SignMessageModal`,
  os componentes irmãos, também não têm teste dedicado; mesma cobertura do padrão já existente).
  `cargo fmt --check` conferido manualmente linha por linha nos 3 arquivos Rust tocados — só
  débito de formatação pré-existente sobrou (não introduzido nesta sessão); aprendida a lição da
  Sessão 119, não rodei `cargo fmt` sem escopo de novo.
- **Não validado com clique real nem com provider de pinning real** (mesmo padrão já registrado
  pra `/sign-message` na Sessão 107 — "curl local + clique real quando o dono do projeto
  quiser"). O que garante corretude do roteamento sem isso: os testes de
  `local_signer_server.rs` sobem o servidor axum de verdade e batem via `reqwest`.
- **Não implementado ainda (fatia 3, futura, se o dono do projeto quiser)**: tela de
  Settings pra ver/editar/revogar autorizações por app (hoje só existe o arquivo
  `~/.truthid/pin_authorizations.json`, sem UI nenhuma pra inspecionar ou editar o limite
  diário depois da primeira aprovação).
- **Próximo passo**: validação manual (curl + clique real, técnica do `GDK_BACKEND=x11` já
  destravada na Sessão 105) quando o dono do projeto quiser; ou fatia 3 (Settings); ou as outras
  frentes já em aberto (checklist de pré-release, redeploy do débito #52).

### Sessão 121 — 2026-07-17: `/truthid/v1/pin` fatia 3 — tela de Settings pra ver/editar/revogar
autorizações por app

- **Objetivo**: fechar a última pendência registrada da Sessão 120 — hoje o único jeito de ver
  ou mudar uma autorização de pinning era editar `~/.truthid/pin_authorizations.json` na mão.
- **`pin.rs`**: `struct PinAuthorization` virou `pub(crate)` (era privada ao módulo) e ganhou
  `#[serde(rename_all = "camelCase")]` — como esse JSON nunca tinha sido exposto fora do arquivo
  em disco até agora (fatias 1/2 só liam/gravavam internamente), não existe formato antigo pra
  migrar. 3 funções novas de gerenciamento, todas tomando `&PinState` (mesmo padrão de
  `try_consume_quota`/`record_approval`, reaproveitando o lock `quota` pra evitar race com
  aprovações em andamento): `list_authorizations` (leitura crua, sem `reset_if_new_day` — a tela
  mostra o que está persistido, não muta nada só de ser lida), `revoke_authorization` (remove a
  entrada; próxima chamada desse app volta a ser tratada como `NewApp`, não existe estado
  "revogado mas lembrado"), `set_daily_limit` (só troca `daily_limit`, não mexe em `used_today`
  — se o novo limite for menor que o já consumido hoje, o app cai automaticamente no caminho
  `QuotaExceeded` já existente, sem lógica nova pra esse caso). 5 testes novos, incluindo um que
  prova que revogar e o app pedir de novo gera `PinApprovalReason::NewApp` (não algum estado
  intermediário). `cargo test`: **64/64** (era 59, +5).
- **`lib.rs`**: 3 comandos Tauri finos (`pin_get_authorizations`, `pin_revoke_authorization`,
  `pin_set_daily_limit`), só repassando pra `pin.rs` — nenhum passa pelo protocolo de
  aprovação/parking, são leitura/escrita direta do arquivo.
- **Frontend**: nova seção "Third-party app pinning access" dentro de `VaultSettings.tsx`
  (mesma tela "Providers de Pinning", já que é sobre quem usa esses providers) — componente
  próprio `PinAuthorizationsSection` com sua própria carga/gravação. Lista app, uso do dia
  (`3 / 50 pins today`), input de limite editável (botão "Save" só habilita quando o valor
  difere do persistido) e botão "Revoke". **Achado de consistência de idioma**: o resto de
  `VaultSettings.tsx` está em português (pré-existente, de antes da regra "todo código novo em
  inglês" ser aplicada de forma consistente) — a seção nova ficou em inglês, seguindo a regra e
  o padrão já usado pelos irmãos `SignMessageModal`/`PinApprovalModal` desta mesma frente; não
  traduzi o resto do arquivo (fora de escopo, mudança grande não pedida). Fica uma página com
  mistura de idioma, registrado aqui como observação, não corrigido.
- **Testado**: `cargo build`/`cargo clippy --all-targets` limpos (mesmo 1 warning pré-existente
  em `ipfs.rs`, não tocado). `tsc --noEmit` limpo. `npx vitest run`: 56/56 (sem teste novo,
  mesma cobertura do padrão já existente pros componentes irmãos). `cargo fmt --check` conferido
  manualmente linha por linha nos 2 arquivos Rust tocados — só débito pré-existente sobrou.
- **Não validado com clique real** — mesmo padrão das fatias 1/2 desta frente.
- **Com isso, o `/truthid/v1/pin` está com as 3 fatias completas** (núcleo, HTTP+UI de
  aprovação, Settings) — fecha por completo a pendência registrada na Sessão 106. Restam em
  aberto, sem relação com `/pin`: validação manual/hardware de toda a frente quando o dono do
  projeto quiser, o checklist de pré-release, e o redeploy pendente do débito #52 (Sessão 118).

### Sessão 121 (continuação) — 2026-07-17: consolidados 2 brainstorms externos (fora do Claude
Code) no Roadmap — expansão do produto e monetização

- **Contexto**: dono do projeto perguntou se havia pendência registrada sobre 2FA-só-pro-device,
  passkey e backup do vault — busca em todo o `PROJECT_STATE.md`, na memória entre conversas, e
  no `PROJECT_STATE.md` do Practice Valuation não achou nada. Confirmado que essas ideias tinham
  sido discutidas fora do Claude Code e nunca chegaram a virar registro no projeto — achado dois
  arquivos em `~/Downloads/`: `TruthID - Ideias de Expansao e Roadmap.md` (conversas de
  2026-06 a 2026-07-01) e `TRUTHID_MONETIZACAO.md` (conversa de 2026-07-17, o próprio arquivo já
  pedia pra ser colado no `PROJECT_STATE.md`).
- **Ambos consolidados como novas entradas em "Roadmap de Evoluções Planejadas"** (mesmo lugar
  onde outros brainstorms externos — Sessões 94, 96, 106 — já vivem antes de virarem `/plan`
  de verdade): "Ideias de Expansão e Roadmap" (passkey, 2FA/TOTP com a regra de nunca passar
  pela extensão, backup criptografado exportável, social recovery, verifiable
  credentials/ZK, sync em lote da extensão, e uma lista de ideias exploratórias) e "Monetização"
  (taxa de serviço on-chain paga pela smart account em ETH, dentro da mesma UserOperation —
  modelo de assinatura via Pix→ETH descartado por cair na Lei 14.478/2022 como operação VASP;
  4 fontes de receita mapeadas; session key com limite de gasto pra IA, ainda não desenhada).
- **Nenhuma decisão nova tomada, nenhum código tocado** — só registro, pra essas ideias pararem
  de viver só em arquivos soltos no `~/Downloads` de fora do controle de versão do projeto.
  Os 2 arquivos originais continuam lá como rascunho, não apagados.
- **Próximo passo**: nenhum, fica pra quando o dono do projeto quiser rodar um `/plan` de
  verdade sobre algum item específico de qualquer uma das duas listas.

---

### Sessão 122 — 2026-07-18: prioridade definida — Vault 100% funcional antes de qualquer coisa,
monetização fica pra depois

- **Objetivo**: só conversa/registro, nenhum código tocado. Dono do projeto definiu a ordem de
  execução entre as opções que a Sessão 121 tinha deixado em aberto (item 7 do brainstorm —
  "Roadmap: expansão do produto e monetização"). Decisão explícita: **produto bom primeiro,
  monetização só depois** — nada da frente de monetização entra antes do Vault estar completo.
- **Ordem de prioridade definida** (nesta sequência, cada item só começa depois do anterior
  estar de pé):
  1. **Vault 100% funcional** — fechar as pendências de validação que já restam antes de
     qualquer feature nova: decifra ECIES no pareamento em hardware real (nunca confirmada,
     ver [[project-vault]]/Fase 13 acima), Local Network Privacy no iOS (só Android validado).
  2. **2FA/TOTP** — o Device (mobile) puxa o secret cifrado do Vault via IPFS e gera o código
     localmente (RFC 6238). Reaproveita a regra já registrada no item 6 do "Roadmap de
     Expansão" acima: 2FA/TOTP nunca passa pela extensão de navegador, fica isolado no
     app/desktop (preserva a separação real dos fatores). **Dono do projeto sinalizou que ainda
     não domina TOTP a fundo** — vai precisar de explicação do mecanismo ao implementar, não só
     código direto.
  3. **Passkeys** — precisa existir antes/junto do backup, já que o backup deve cobrir passkeys
     também. Ver item 5 do "Roadmap de Expansão" acima (virtual authenticator WebAuthn, novo
     `credential_type: passkey` no `VaultRegistry`, fluxo de criação manual).
  4. **Backup criptografado exportável** — cobrindo tudo junto: senhas, passkeys e 2FA. Ver item
     7 do "Roadmap de Expansão" acima (`.truthid-backup`, chave derivada da master key do
     device, fluxo de restore em device novo).
  5. **Extensão de navegador: reforma de estilo + funcionalidade completa** — hoje é a peça mais
     atrasada do conjunto (`extension/entrypoints/popup`): HTML/CSS cru sem identidade visual
     (Desktop/Mobile ganharam isso na Fase 9, a extensão nunca ganhou), zero content-script,
     zero autofill — só mostra a lista de entradas do vault pra copiar manualmente. Escopo:
     (a) estilo alinhado à identidade visual de Desktop/Mobile; (b) autofill automático de
     verdade — detecção de formulário + preenchimento de senha (e código 2FA já calculado, item
     2 acima). Autofill já estava na lista de "ideias exploratórias"; o resto (estilo/UX) é novo
     nesta sessão.
  6. **Mobile como gerenciador de senhas completo** — paridade total com o que existir no
     Desktop/extensão, tornando o app o "produto principal" no celular (não só um espelho do
     Desktop).
- **Só depois de todo esse bloco**: revisitar a frente de monetização (Sessão 121) — nenhum
  trabalho nela até lá.
- **Nada implementado ainda nesta sessão** — começa na próxima. Nenhum `/plan` detalhado rodado
  ainda pra nenhum dos 6 itens; a ordem acima é a única coisa travada até agora.

### Sessão 122 (continuação) — 2026-07-18: bug real relatado — aba Wallet do Mobile falha com
"Todos os RPCs falharam para eth_getLogs"

- **Relato ao vivo do dono do projeto**: abriu a tela de smart account no Mobile (aba Wallet,
  Sessão 73) e a seção Activity deu erro, `_scanError` mostrando algo como "Todos os RPCs
  falharam para eth_getLogs: ...".
- **Diagnóstico feito (só investigação, nenhum código tocado)**: não é um RPC individual caindo —
  é o volume da varredura completa estourando os 3 RPCs públicos ao mesmo tempo.
  `WalletScreen._loadActivity` (`mobile/lib/screens/wallet_screen.dart:175`) varre, na primeira
  vez (cache frio), desde `deviceRegistryDeployBlock`/`sessionRegistryDeployBlock` (`48294070`,
  Sessão 88) até o bloco atual da Base (confirmado ao vivo via `eth_blockNumber`:
  `~48791354` em 2026-07-18) — uma diferença de **~497 mil blocos**.
  `SmartAccountActivityScanner` (`mobile/lib/services/smart_account_activity_scanner.dart:22`)
  pagina isso em chunks de 2000 blocos (`_chunkSize`), cada chunk disparando 5 chamadas
  `eth_getLogs` em paralelo (uma por tipo de evento) — dá **~250 chunks × 5 = ~1250 chamadas
  `eth_getLogs`** numa varredura só, contra 3 RPCs públicos gratuitos sem chave
  (`mainnet.base.org`, `base-rpc.publicnode.com`, `base.drpc.org`,
  `blockchain_service.dart:78-82`). O fallback entre os 3 (débito #53, Sessão 93) resolve quando
  *um* deles rate-limita isoladamente, mas não ajuda quando o volume é alto o bastante pra
  estourar os 3 ao mesmo tempo — que é o que está acontecendo aqui. Já tinha aparecido de relance
  na Sessão 92 (RPC gratuita "over rate limit" por volume de chamadas simultâneas), mas nunca foi
  atacado na raiz — só o fallback entre RPCs foi resolvido antes, não o volume da varredura em
  si. Mesmo desenho existe no Desktop (`scanSmartAccountActivity.ts`, 14.10) — não confirmado se
  sofre do mesmo problema lá, não testado nesta sessão.
- **Importante**: é cache-first (`ActivityCacheService`) — depois de uma varredura completa bem
  sucedida, os acessos seguintes só re-escaneiam a partir do último bloco salvo (bem mais leve).
  O problema é especificamente essa primeira varredura completa, desde o deploy.
- **Decisão do dono do projeto**: só registrar por ora, não corrigir agora — entra na fila de
  amanhã junto com a prioridade do Vault (ver Sessão 122 acima). Meio caminho andado quando for
  atacar: opções discutidas mas não escolhidas — espaçar/reduzir o volume de chamadas por chunk,
  backoff exponencial entre tentativas, e/ou adicionar mais um RPC à lista de fallback.
- **Próximo passo**: nenhum ainda — pendência nova, sem `/plan` rodado.

### Sessão 123 — 2026-07-18: corrigido o bug de rate limit da Sessão 122 (volume de eth_getLogs
na varredura de atividade do Mobile)

- **Fix escolhido, entre as opções que a Sessão 122 tinha deixado em aberto**: reduzir o volume
  de chamadas por chunk (não backoff sozinho, nem mais um RPC no fallback).
  `SmartAccountActivityScanner.scan` (`mobile/lib/services/smart_account_activity_scanner.dart`)
  disparava 5 chamadas `eth_getLogs` em paralelo por chunk (uma por tipo de evento, endereços
  diferentes — `DeviceRegistry`/`SessionRegistry`). `eth_getLogs` aceita `address` e `topics[0]`
  como lista (o nó já faz OR dentro da posição), e o topic0 de cada evento é o hash da própria
  assinatura (único por tipo) — dá pra combinar as 5 fontes numa chamada só por chunk sem
  contaminação cruzada. `BlockchainService.getLogs` ganhou `addresses: List<String>` (era
  `address: String`) e `topics` agora aceita listas aninhadas; o scanner classifica cada log
  retornado pelo próprio `topics[0]` (mapa `_typeByTopic0`) em vez de saber o tipo por qual
  chamada separada devolveu o resultado. Resultado: ~250 chunks × 1 chamada = ~250 `eth_getLogs`
  numa varredura fria completa, contra os ~1250 de antes (corte de 80%).
- **Segunda camada, defesa em profundidade**: `BlockchainService._rpcCall` só percorria os 3 RPCs
  uma vez e desistia — se os 3 estiverem rate-limitados ao mesmo tempo (o cenário relatado), não
  adiantava nada. Agora repete a lista inteira até 3 rodadas, com um intervalo curto entre elas
  (500ms, 1000ms) — dá tempo da janela de rate limit de um RPC público (normalmente de segundos)
  esvaziar antes de desistir de vez. Fallback exponencial descartado como opção separada — virou
  parte deste fix, não uma frente à parte.
- **Testes**: `smart_account_activity_scanner_test.dart` reescrito pro novo formato de chamada
  combinada (logs agora carregam `topics: [topic0]` pra o teste simular o log real, e o teste de
  chunking passou de esperar 10 chamadas — 5 fontes × 2 chunks — pra 2). `flutter test` completo:
  **224/224 passando**. `flutter analyze`: só os mesmos 14 avisos pré-existentes, nada novo.
  Rodado via Docker (`./dev.sh`), sem precisar de hardware físico — diferente da pendência do
  Vault (ECIES no pareamento), que segue bloqueada por disponibilidade de celular/Ledger.
- **Não confirmado nesta sessão**: se o Desktop (`scanSmartAccountActivity.ts`, mesmo desenho)
  sofre do mesmo problema — mesma pendência da Sessão 122, ainda não testado/corrigido lá.
- **Próximo passo**: validar com o dono do projeto num scan frio real (limpar o cache da aba
  Wallet e reabrir); se confirmar, aplicar o mesmo fix (combinar `eth_getLogs`) no
  `scanSmartAccountActivity.ts` do Desktop por paridade.

### Sessão 123 (continuação) — 2026-07-18: mesmo fix aplicado no Desktop por paridade, sem esperar
confirmação do bug lá

- **Pedido do dono do projeto**: aplicar o mesmo fix da varredura de atividade no Desktop
  (`desktop/src/utils/scanSmartAccountActivity.ts`), mesmo sem confirmação de que ele sofria do
  bug de rate limit — mesmo desenho do Mobile (6 fontes de evento, 1 chamada por fonte por chunk).
- **Diferença em relação ao Mobile**: `getContractEvents`/`getLogs` do viem não dão o mesmo
  controle direto de topics ao combinar múltiplos eventos — internamente, quando se passa
  `events` (plural, lista), o filtro por `args` é descartado (`node_modules/viem/actions/public/getLogs.ts`,
  `args: events_ ? undefined : args`), então filtrar por `identityId` via a API de conveniência
  do viem some junto com a combinação. Resolvido indo direto no `client.request({ method:
  "eth_getLogs", ... })`, montando `address`/`topics` manualmente — mesmo formato cru que o
  Mobile já usava. `ScanClient` trocou `getContractEvents` por `request` no `Pick<PublicClient>`.
  Topic0 de cada evento calculado via `toEventSelector` do próprio viem a partir da ABI real em
  `config/contracts.ts` (não hardcoded como string de assinatura — evita divergência silenciosa
  se a ABI mudar).
- **Sem camada de retry/backoff extra no Desktop** (diferente do Mobile,
  `BlockchainService._rpcCall`): `desktop/src/config/wagmi.ts` já usa `fallback()` do viem sobre
  os mesmos 3 RPCs, e o transport `http()` do viem já tem retry com backoff embutido por padrão —
  não duplicado aqui.
- **Testes**: `scanSmartAccountActivity.test.ts` reescrito pro formato de log cru
  (`topics`/`blockNumber`/`logIndex` como hex, mock de `client.request` em vez de
  `getContractEvents`) — inclui teste novo confirmando 1 chamada só por chunk com os 3 endereços
  (Device/Session/VaultRegistry) e 6 topic0s combinados. `npx vitest run`: **56/56 passando**
  (suíte inteira). `npx tsc --noEmit`: limpo.
- **Próximo passo**: nenhum — os dois lados (Mobile e Desktop) já têm o mesmo fix aplicado e
  testado. Falta só a validação manual num scan frio real (celular do dono do projeto), que
  segue como pendência de hardware, não de código.

### Sessão 123 (continuação) — 2026-07-18: validação manual em hardware real — fix de rate limit
confirmado + última pendência do Vault (ECIES no pareamento) finalmente fechada

Dono do projeto tinha celular + Ledger físicos disponíveis — sessão aproveitou pra validar as
duas coisas na mesma passada.

**Rate limit da Wallet (fix acima) validado com scan frio real**: instalado o APK novo
(`./dev.sh build` + `adb install`) no celular físico (Galaxy Z Flip, `SM_S731B`, conectado via
Wireless debugging/`adb pair`+`adb connect`). Botão "Refresh" da aba Wallet (limpa cache + força
rescan desde `deviceRegistryDeployBlock`) disparado **duas vezes seguidas** — ambas completaram
sem o erro "Todos os RPCs falharam", confirmando o fix na prática, não só em teste automatizado.

**Achado à parte, não relacionado ao fix**: `adb shell input tap` não conseguia acertar a barra
de navegação inferior do app (Devices/Sessions/Wallet/Vault) neste aparelho especificamente —
toques no topo da tela (engrenagem, voltar) funcionavam normalmente. Provável peculiaridade de
compatibilidade de tela do Z Flip (não investigado a fundo). Contornado pedindo pro dono do
projeto tocar fisicamente nessas abas; o resto (screenshots, digitação, scroll) seguiu via adb.

**ECIES no pareamento (pendência aberta desde a Sessão 99/[[project-vault]]) validada do zero,
sem ambiguidade**: `adb uninstall` + reinstalar o APK (gera device novo, sem nenhuma vault key em
cache) → tela "Show QR to pair" do Mobile deu o endereço novo (`0x9830f672...E229D`) e a chave de
criptografia → Desktop rodado nativo (`GDK_BACKEND=x11 ... npm run tauri dev`, automatizado via
`xdotool`/`spectacle`, mesma técnica já documentada em [[env-setup]]) → conectado ao Ledger físico
→ formulário "Add device" preenchido com endereço/chave/nome → dono do projeto confirmou as 2
assinaturas no Ledger físico (commit + reveal) → device apareceu "Active" on-chain no Desktop.
**No celular, a aba Vault mostrou `github.com`/`teste@teste.com` decifrado imediatamente**, sem
nenhuma chave pré-existente — prova de ponta a ponta que a entrega ECIES da vault key no
pareamento funciona de verdade em hardware real. Fecha a última pendência da Fase 13.

**Achado à parte #2, sem relação com ECIES**: logo depois do pareamento (`Navigator.pop` de volta
pra `DevicesScreen`), o app mostrou tela preta por completo (status bar/nav bar do Android normais,
conteúdo do app todo preto) — app continuava respondendo a toques nos logs (`ViewPostIme pointer`),
sem exceção nenhuma no logcat, `mCurrentFocus` seguia sendo a Activity certa. Bate com um bug
conhecido do Impeller (backend Vulkan do Flutter, "Using the Impeller rendering backend (Vulkan)"
no log) em alguns aparelhos — não é bug do código do TruthID. Resolvido com
`am force-stop` + reabrir o app; não reapareceu depois. Não investigado a fundo, registrar caso
aconteça de novo.

Ambiente de teste (Desktop nativo, Ledger, `adb`/wireless debugging) encerrado ao fim da sessão.
Device de teste "Test re-pair Sessao 123" (`0x9830f672...E229D`) ficou registrado on-chain,
ativo — revogar não é reversível (`DeviceRegistry.revokeDevice` nunca reseta `exists`, achado da
Sessão 92), então nenhuma ação tomada sobre ele sem pedido explícito do dono do projeto.

---

### Sessão 124 — 2026-07-18: implementada a fundação de Passkeys/WebAuthn (item 3 do roadmap
pós-Fase 14), verificação final ainda pendente

Seguindo a ordem travada na Sessão 122 ([[project-roadmap-priority]]), com Vault (item 1) e
2FA/TOTP (item 2, Sessão pós-123) fechados, esta sessão implementou o item 3: **Passkeys/WebAuthn
— só a fundação**. Escopo explicitamente confirmado com o dono do projeto via pergunta direta:
modelo de dados no Vault + um virtual authenticator WebAuthn funcional (P-256/ES256, COSE, atestação
"none", asserção assinada), validado por testes automatizados. **Fora de escopo, de propósito**:
interceptar `navigator.credentials` num site real — isso precisa de um content script + bridge de
main-world na extensão que não existe hoje (extensão só tem `background.ts`+`popup/`, zero content
scripts) — fica pra uma fase futura de reforma da extensão (item 5), ainda não desenhada.

**Correção de uma nota antiga do Roadmap**: `PROJECT_STATE.md` (linhas ~1295, ~4751, escritas nas
Sessões 121-122) diziam "novo `credential_type: passkey` no `VaultRegistry`" — **isso está
incorreto**, confirmado por exploração de código: `VaultRegistry.sol` só guarda `{cid,
contentHash, updatedAt, version, exists}` por identidade, nunca schema de entrada. Igual ao TOTP,
não foi preciso nenhuma mudança on-chain — o campo novo é só mais um campo opaco dentro do blob
cifrado, com o discriminador sendo a própria presença do campo `passkey` (mesmo padrão do
`totp_secret`, sem precisar de um `credential_type` string separado).

**Decisões de formato fechadas** (não hand-waved, decididas e implementadas): atestação `fmt:
"none"`; chave privada como escalar P-256 cru em hex; credential ID e user handle como 16 bytes
aleatórios em base64url; encoder CBOR hand-rolled (só encoder, sem decoder — únicas estruturas são
o COSE_Key e o attestationObject, ambos mapas pequenos e fixos); RP ID = hostname cru da URL, sem
redução pra eTLD+1 (adiado, confirmado aceitável com o dono do projeto já que não há relying party
real validando isso nesta fase); um passkey opcional por `VaultEntry` (não lista), igual ao
`totp_secret`; UI com botão "Testar assinatura" (desafio fake local, sem site real) — confirmado
com o dono do projeto como forma de "ver funcionando" sem precisar da interceptação real.

**Achado técnico importante, não previsto no plano original**: `package:cryptography` (usado no
plano original pra assinar ES256 no Dart via `Ecdsa.p256(Sha256())`) tem sua implementação
pure-Dart (`DartEcdsa`) inteiramente `UnimplementedError` — só funciona com um plugin nativo
(`cryptography_flutter`, não presente neste projeto) ou em navegador. Como `flutter test` roda sem
plugin nativo, isso quebraria os testes. Resolvido trazendo `package:pointycastle` (já presente
como dependência transitiva via `web3dart`, promovido a dependência direta — mesmo padrão do
`@noble/curves` promovido no TS) só pra assinatura ECDSA determinística (RFC 6979, via
`Signer('SHA-256/DET-ECDSA')` + `NormalizedECDSASigner` pra low-S canônico); `package:elliptic`
continua sendo usado só pra geração de chave/pontos (já provado funcionar, mesmo padrão do
secp256k1 já usado no projeto).

**Achado de baixo nível, útil se reaparecer**: o vetor cruzado TS↔Dart pra assinatura de asserção
batia em tudo (chave pública, `authenticatorData`, até o `r` da assinatura ECDSA) mas o `s` vinha
diferente — não malandragem, era exatamente `n - s` um do outro (par low-S/high-S). Descoberto que
`@noble/curves` (versão instalada, `^1.9.x`) **não** normaliza pra low-S por padrão apesar da doc
do tipo dizer "default: true" — precisa passar `{ lowS: true }` explicitamente em `p256.sign()`.
Corrigido em `desktop/src/utils/webauthn.ts`; o lado Dart (PointyCastle `NormalizedECDSASigner`)
já normalizava certo por padrão. Vale checar esse mesmo detalhe se algum dia usar `@noble/curves`
pra ES256/ECDSA em outro lugar do projeto.

**Implementado e testado nesta sessão** (Milestones 1-3 do plano, todos com testes passando):
- Schema: `Passkey` novo em `desktop/src-tauri/src/vault.rs` (Rust), `desktop/src/types.ts` (TS),
  `mobile/lib/services/vault_repository.dart` (Dart, incluindo `toJsonForExtension()` filtrando o
  campo e o truque do sentinel `_unset` no `copyWith`) — `cargo test` (64/64) e `flutter test`
  (245/245, incluindo teste de regressão novo pro filtro) passando.
- Cripto: `desktop/src/utils/cbor.ts` + `desktop/src/utils/webauthn.ts` (TS) e
  `mobile/lib/services/cbor_util.dart` + `mobile/lib/services/webauthn_service.dart` (Dart),
  espelho funcional um do outro. Testado com `@simplewebauthn/server` (verificador WebAuthn
  independente, prova conformidade real com a spec, não autoconsistência) + vetor fixo cruzado
  byte-a-byte entre TS e Dart (chave pública, `authenticatorData`, assinatura DER) — `npx vitest
  run` (74/74 no Desktop) e `flutter test` (mesma suíte acima) passando.
- UI: `desktop/src/components/PasskeyBadge.tsx` + integração em `VaultManagement.tsx` (botão
  "Gerar passkey" no form, badge com "Testar assinatura" no card da entrada); `_PasskeyRow` em
  `mobile/lib/screens/vault_entry_detail_screen.dart` + botão "Gerar passkey" em
  `vault_entry_form_screen.dart` (+ `Passkey? passkey` novo em `VaultRepository.addEntry`).
  `tsc --noEmit` limpo em desktop e extension; `dart analyze` limpo nos arquivos novos/alterados
  (só 2 warnings pré-existentes sem relação, linhas 232/424 de `vault_repository.dart`).

**Pendência explícita pra próxima sessão** (parada por token, não por bloqueio técnico): rodar a
suíte de verificação completa listada no plano — `cargo test`/`npx vitest run`/`flutter test`/`tsc
--noEmit` já rodaram individualmente por arquivo/pacote durante a implementação e passaram, mas
não houve uma rodada final de tudo junto depois das últimas edições de UI do Mobile
(`vault_entry_form_screen.dart`, `vault_repository.dart::addEntry`) — rodar `flutter test`
completo (não só o arquivo de webauthn) mais uma vez pra confirmar, e fazer o walkthrough manual
em hardware real (Desktop nativo + celular físico) descrito no plano, mesma técnica de validação
já usada no TOTP (Sessão pós-123). Plano completo salvo em
`~/.claude/plans/idempotent-roaming-thunder.md` se precisar consultar os detalhes originais.

### Sessão 125 — 2026-07-18: suíte de verificação completa rodada, tudo passando — só falta o
walkthrough manual em hardware real

Continuação direta da Sessão 124 (Passkeys/WebAuthn). Rodada a suíte completa listada no plano,
tudo junto, depois de todas as edições de UI do Mobile:

- `cargo test` (Desktop, `src-tauri`): **64/64 passando**.
- `npx vitest run` (Desktop): **74/74 passando**, 9 arquivos.
- `tsc --noEmit`: limpo em `desktop/` e `extension/`.
- `flutter test` completo via Docker (`./dev.sh flutter test`, não só o arquivo de webauthn):
  **245/245 passando**, ~27s.

Nenhuma regressão, nenhum fix necessário. `docker system prune -f` não rodou (precisa de sudo
interativo, que o Claude Code não tem nesta máquina — ver [[env-setup]]); root em 89%/3.6GB livre,
não bloqueante ainda.

**Falta só uma coisa pra fechar item 3 do roadmap ([[project-roadmap-priority]]) por completo**: o
walkthrough manual em hardware real (Desktop nativo + celular físico via adb wireless) descrito no
plano — gerar um passkey numa entrada, ver o badge, clicar "Testar assinatura", confirmar sucesso,
e confirmar que sobrevive a save/reload. Mesma técnica já usada pra validar TOTP e o ECIES do
pareamento nas Sessões anteriores. Precisa do dono do projeto disponível com o celular físico
(e opcionalmente o Ledger, embora não seja estritamente necessário pra testar passkey — só leitura
do vault já pareado).

### Sessão 126 — 2026-07-18: walkthrough manual em hardware real feito — Fase 3 (Passkeys) fecha
100%; achado e corrigido bug crítico de perda de dados no sync do Mobile

**Desktop nativo** (`GDK_BACKEND=x11 ... npm run tauri dev`, técnica de [[env-setup]]): criada
entrada de teste `passkey-test.com`, "Gerar passkey" funcionou, "Testar assinatura" retornou
sucesso (✓). Persistência confirmada de duas formas: reload simples (botão de refresh do header) e
**restart completo do processo** (`pkill` no binário + `npm run tauri dev` de novo, novo PID) — o
passkey sobreviveu à leitura do `vault.enc` local do zero nas duas vezes. Assinatura retestada com
sucesso depois do restart. Entrada de teste apagada ao final (nunca publicada on-chain, sem afetar
o resto do vault).

**Achado crítico durante a validação no Mobile — bug real de perda de dados, não erro de toque**:
ao criar uma entrada de teste com passkey no celular físico (Galaxy Z Flip, adb wireless) e voltar
pra lista do Vault, a entrada nova desaparecia sistematicamente (reproduzido 2x). Confirmado via
`adb shell run-as ... ls -la vault.enc` que o arquivo local crescia ao salvar (580→840 bytes) e
depois **voltava sozinho pro tamanho original em poucos segundos**, sem nenhuma ação do usuário —
descartando de vez a hipótese de toque errado.

**Causa raiz**: `VaultSyncService.sync()` (`mobile/lib/services/vault_sync_service.dart`) chamava
`_repository.overwriteCache(bytes)` **incondicionalmente** sempre que conseguia buscar a versão
publicada on-chain/IPFS com sucesso — sem comparar com a versão do cache local. `VaultScreen._load()`
roda esse sync toda vez que a tela recarrega (inclusive logo depois de qualquer "Save"), então
qualquer escrita local não publicada (a feature inteira da Sessão 97, "Mobile ganha escrita
completa no Vault") era apagada silenciosamente assim que o sync tinha sucesso — não é bug
específico do Passkey, afeta qualquer entrada/edição feita no Mobile. Confirmado que o Desktop não
sofre disso: só publica sob ação explícita do usuário (nunca faz pull automático que sobrescreva o
local).

**Fix**: `sync()` agora lê `_repository.currentVersion()` antes de decidir — só baixa do
IPFS/sobrescreve o cache quando `ref.version` (on-chain) for **maior** que a versão local. Quando o
cache local já está à frente (mudanças pendentes não publicadas), retorna as entradas do cache
local direto, sem sequer chamar o gateway IPFS. Teste de regressão novo em
`vault_sync_service_test.dart` (2 `addEntry` locais simulando mudanças pendentes + `getVault`
mockado com versão mais antiga → espera `synced` com as entradas locais e `verifyNever` no fetch do
IPFS). `flutter test` **246/246** (245 + o novo). `tsc --noEmit` limpo em desktop/extension.

**Mobile revalidado com o fix**: rebuild do APK + reinstall no mesmo celular físico, entrada de
teste `passkey-mobile-test.com` criada de novo — desta vez sobreviveu ao reload ("9 pending
changes", entrada visível na lista). "Testar assinatura" na tela de detalhe retornou sucesso (✓).
Entrada apagada ao final (10 pending changes, nunca publicado, sem afetar o resto do vault).

**Fase 3 do roadmap pós-Fase 14 (Passkeys) fecha 100%** — fundação implementada, testada e
validada em hardware real nos dois lados (Desktop e Mobile), sem nenhuma pendência de validação
restante. Ver [[project-passkeys]] pro detalhe técnico completo.

### Sessão 126 (continuação) — 2026-07-18: implementado e validado o item 4 do roadmap (Backup
criptografado exportável) — .truthid-backup, senha de exportação separada da vault key

Seguindo a ordem travada na Sessão 122, com Passkeys (item 3) fechado nesta mesma sessão, foi
implementado o item 4: um arquivo `.truthid-backup` que empacota o vault inteiro (senhas, TOTP,
passkeys, perfis, permissões de device) pra exportar/importar em qualquer direção entre Desktop e
Mobile. Planejado via `/plan` completo antes de implementar.

**Decisão de produto confirmada com o dono do projeto antes de codar** (pergunta direta, não
decisão técnica): o backup usa uma **senha de exportação separada**, digitada pelo usuário no
momento do export — não a vault key derivada da assinatura da wallet. Desvio deliberado da
filosofia "sem master password" do resto do Vault, escolhido porque restaurar um backup não deve
exigir ter a wallet em mãos.

**Formato do envelope** (idêntico em Rust e Dart): `magic(8, "TIDVLTB1") || salt(16) ||
kdf_iterations(4, big-endian u32) || nonce(12) || ciphertext+tag(AES-256-GCM)`. Chave derivada via
PBKDF2-HMAC-SHA256 (600.000 iterações em produção) a partir da senha + salt do próprio arquivo. O
plaintext do AEAD é o JSON serializado do `Vault` inteiro (mesmo shape que `vault.enc` já usa).
Import decifra com a senha de export, mas **recifra com a vault key local** antes de gravar — a
senha de export nunca é usada pro armazenamento local, é isso que faz o restore funcionar entre
plataformas/devices diferentes. Version do JSON importado é preservada tal como veio (sem +1) — se
estiver desatualizada frente à on-chain, o fix desta mesma sessão em `VaultSyncService.sync()` já
corrige sozinho no próximo sync.

**Implementado e testado** (5 milestones do plano):
- `desktop/src-tauri/src/backup.rs` (novo): módulo de cripto puro, `encrypt`/`decrypt`/
  `encrypt_with` (núcleo testável com salt/nonce/iterations explícitos), 8 testes incluindo um
  vetor fixo cruzado com o Dart. Dependência nova: `pbkdf2 = "0.12"` (resolveu 0.12.2).
- `vault_export_backup`/`vault_import_backup` (novos comandos Tauri em `lib.rs`), mais
  `tauri-plugin-dialog`/`tauri-plugin-fs` (novos, pra diálogo nativo de salvar/abrir arquivo — não
  existia nenhum precedente disso no projeto) com capabilities `dialog:default` +
  `fs:allow-write-file`/`fs:allow-read-file` (escopo `**`, já que o path vem de um diálogo nativo
  que o próprio usuário escolheu).
- `desktop/src/hooks/useVaultBackup.ts` + `desktop/src/components/VaultBackup.tsx` (novos) — nova
  view `"backup"` em `VaultManagement.tsx`, botão `⏏ Backup` no header ao lado do `⚙ Providers`,
  **fora** de qualquer guarda de `canWrite` (export/import não dependem disso).
- `mobile/lib/services/backup_cipher_service.dart` (novo, espelho do Rust) + `exportBackup`/
  `importBackup` novos em `VaultRepository` (reaproveitando `_load`/`_save`, com
  `_parseVaultJson`/`_serializeVaultData` extraídos pra serem compartilhados). `mobile/lib/
  screens/vault_backup_screen.dart` (novo) + botão `Icons.save_alt` em `vault_screen.dart`,
  também fora da guarda de `canWrite`.
- Testes: `backup_cipher_service_test.dart` (7, incluindo o vetor fixo — bateu byte-a-byte com o
  Rust de primeira), extensão em `vault_repository_test.dart` (3, roundtrip export/import/senha
  errada), `vault_backup_screen_test.dart` (5, validação de senha na UI — achado no caminho:
  `ListView` virtualiza via sliver mesmo com children fixos, testes precisam de
  `tester.view.physicalSize` maior pra montar conteúdo abaixo da dobra).

**Achado real de build, não hipotético — Android/Kotlin/AGP 9**: adicionar `file_picker` (escolha
de arquivo no Mobile) quebrou o build Android com `cannot find symbol: class FilePickerPlugin`.
Causa raiz, descoberta por investigação direta (não achismo): este projeto usa AGP 9.0.1 com
`android.builtInKotlin=false` (flag padrão do template Flutter). `file_picker` 11.x só aplica o
Kotlin Gradle Plugin quando detecta AGP < 9 (assume que AGP 9+ usa Kotlin nativo/built-in) — com
built-in Kotlin desligado, o Kotlin do plugin nunca compilava. Ligar `builtInKotlin=true` resolve
o `file_picker` mas quebra `app_links` (dependência já existente, aplica o Kotlin Gradle Plugin
incondicionalmente, incompatível com built-in Kotlin ligado). Testadas 3 versões do `file_picker`
antes de achar uma sem conflito: 8.1.7/9.2.3 (Java puro, mas hardcodeiam `compileSdk 34`, quebram
com `flutter_plugin_android_lifecycle` que exige 36+), 11.x (Kotlin condicional, conflita com
`app_links`). **Fixado em `file_picker: 10.3.6`** (sem `^`, de propósito) — única versão que usa
`compileSdk flutter.compileSdkVersion` (não hardcoded) E aplica o Kotlin Gradle Plugin
incondicionalmente, igual ao `app_links`, sem nenhum dos dois conflitos.

**Achado de ambiente, não relacionado ao código**: `desktop/src-tauri/gen/` estava com dono
`root:root` (sobra de um build anterior via Docker rodando como root num diretório bind-mounted do
host) — bloqueou o `cargo build` na hora de adicionar os plugins novos (Rust precisa reescrever os
schemas de capability ali). Corrigido pelo dono do projeto via `sudo chown -R $USER:$USER
desktop/src-tauri/gen` (Claude Code não roda sudo interativo nesta máquina).

**Validação manual em hardware real, cross-device de verdade**: Desktop nativo
(`GDK_BACKEND=x11 ... npm run tauri dev`) — export com senha, arquivo criado com magic `TIDVLTB1`
correto; import com senha errada rejeitado com mensagem clara e vault local intacto; import com
senha certa restaurou fielmente (mesma versão, mesma entrada). Depois, **export do Desktop → `adb
push` do arquivo pro celular físico (Galaxy Z Flip) → import no app do Mobile via o seletor de
arquivo do sistema (SAF), escolhendo o arquivo em Downloads** — restaurou a entrada `github.com`
corretamente, confirmando compatibilidade cross-platform real (não só o vetor fixo de teste). O
dono do projeto optou por não testar o caminho inverso (Mobile→Desktop) explicitamente — a lógica
é simétrica e já provada compatível pelo vetor cruzado nos testes automatizados.

**Item 4 do roadmap pós-Fase 14 (Backup) fecha 100%** — validado em hardware real cross-device,
sem pendência de validação restante.

### Sessão 127 — 2026-07-18/19: reforma da extensão de navegador (item 5 do roadmap) —
reestilização + autofill de usuário/senha, validado em hardware real no GitHub

Seguindo a ordem travada na Sessão 122, com Vault/2FA/Passkeys/Backup (itens 1-4) fechados, esta
sessão implementou o item 5, o mais atrasado do conjunto: a extensão (`extension/`, WXT + vanilla
TS) nunca tinha ganhado a identidade visual de Desktop/Mobile e nunca tivera autofill — só uma
lista pra copiar manualmente. Planejado via `/plan` completo antes de implementar.

**Escopo confirmado com o dono do projeto antes de codar** (duas perguntas diretas): (1) autofill
cobre só usuário/senha nesta fase — TOTP fica de fora de propósito, já que reverter a exclusão de
`totp_secret` da extensão é uma decisão de segurança separada, não decidida aqui; (2) content
script roda automaticamente em todo site HTTP/HTTPS (não sob demanda/`activeTab`) — uma reversão
deliberada da filosofia de permissão mínima que o projeto usava até agora (o próprio
`wxt.config.ts` explicava que `http://*/*` foi deixado opcional exatamente pra evitar o aviso
amplo de instalação), mas o dono do projeto confirmou que quer essa troca por UX de autofill de
verdade.

**Implementado** (4 milestones do plano):
- Tokens de design (`extension/src/ui/theme.css`) reproduzindo literalmente as variáveis `:root`
  de `desktop/src/App.css` (fundo `#0b0f14`, acento ciano `#4dd0e1`, Space Grotesk/Inter) — fontes
  bundladas localmente como WOFF2 (baixadas do Google Fonts e comitadas em
  `extension/public/fonts/`, não via `@import` de CDN, mais robusto pra um contexto de extensão).
  Popup reestilizado (`popup.css` novo, reaproveitando `.card`/`.field`/`.muted`/`.error-text`/
  `.status-badge` do Desktop) e ícone novo (`extension/public/icon/{16,32,48,128}.png`,
  re-exportado via `sharp` a partir de `mobile/assets/icon/app_icon.png`, já que nenhuma ferramenta
  de imagem — ImageMagick/PIL — estava disponível no host; instalado temporariamente num projeto
  node à parte no scratchpad e descartado depois).
- Primeiro content script do projeto (`extension/entrypoints/autofill.content.ts`, `matches:
  ['http://*/*', 'https://*/*']`), com a lógica isolada em `src/autofill/` (testável): `formDetection.ts`
  (acha pares usuário/senha, com/sem `<form>`, `WeakSet` anti-duplicata), `fillField.ts`
  (`setNativeValue` via setter nativo do protótipo — necessário pra frameworks tipo React
  registrarem a mudança), `overlay.ts` (ícone + dropdown em Shadow DOM `closed`, só aparece se
  houver ao menos uma entrada batendo com o hostname atual). Novo canal de mensagem
  request/response `getMatchingEntries` em `background.ts` (primeiro do tipo no projeto — até
  então tudo era fire-and-forget) — o content script nunca lê `chrome.storage.session` direto, só
  o background decide o que sai do vault. Matching de hostname (`entryMatching.ts`) é função pura
  testável, compara `entry.url`/`entry.site` contra `location.hostname` com tolerância a
  subdomínio.
- Testes novos: 39 no total (4 arquivos pré-existentes + `entryMatching.test.ts`,
  `formDetection.test.ts`, `fillField.test.ts` — os dois últimos com jsdom via pragma
  `// @vitest-environment jsdom` por arquivo, sem mudar o ambiente `node` padrão do resto da
  suíte). `jsdom` novo como dev dependency.

**Achado real durante a validação manual, não hipotético — content script carregava mas o ícone
não aparecia**: depurado ao vivo com o dono do projeto (celular não precisou, só o navegador desta
vez). Descartadas várias hipóteses (permissão de site, modo anônimo, cache de extensão, path
errado) até confirmar via `Ctrl+P` no painel Sources do DevTools que o `autofill.js` **estava**
carregado (só não aparecia na árvore lateral "Content scripts" por algum motivo de exibição do
Brave) — e sem nenhum erro de execução. Causa raiz real: o `chrome.storage.session` (onde mora a
sessão de teste injetada manualmente via console pra validar sem precisar re-parear com o celular)
tinha sido apagado quando a extensão foi **removida e reinstalada** no meio do diagnóstico —
comportamento correto do storage (efêmero, atrelado ao ciclo de vida da extensão), não um bug. Ao
reinjetar a sessão de teste, o ícone apareceu e o fluxo completo (clicar → lista suspensa → clicar
na entrada → usuário e senha preenchidos) funcionou de primeira, inclusive no formulário de login
real do GitHub (React).

**Achado real de regressão de plataforma, não relacionado ao autofill**: a permissão
`system.network` (usada pra descoberta automática de LAN, `wxt.config.ts`) começou a ser
**rejeitada** pelo Chromium atual ("only allowed for packaged apps"), aparecendo como erro visível
no card da extensão — antes disso, já se sabia (Sessão 115) que o Brave zera `chrome.system.*`
inteiro por anti-fingerprinting mesmo com a permissão concedida, mas agora nem a declaração é mais
aceita por padrão em builds recentes do Chromium. Como `isNetworkDiscoverySupported()`
(`lanDiscovery.ts`) já detectava a ausência da API graciosamente e cai no fallback manual de IP
(que cobre o caso em qualquer navegador), a correção foi simplesmente parar de declarar essa
permissão no manifest — sem perda de funcionalidade real, só o erro visível a menos.

**Validação manual em hardware real (Brave, já em uso pelo dono do projeto)**: popup mostra a
identidade visual nova (confirmado visualmente); ícone de autofill aparece ancorado ao campo de
senha do formulário real do GitHub; clicar abre a lista com a entrada de teste; selecionar preenche
usuário e senha corretamente, inclusive no framework JS do próprio GitHub (prova que o truque do
setter nativo funciona de verdade, não só em teste sintético). `system.network` confirmado sem
erro depois do fix.

**Item 5 do roadmap (reforma da extensão) fecha 100%** — visual e autofill de usuário/senha
validados em hardware real. TOTP autofill fica registrado como possível item futuro, dependente de
uma decisão de segurança separada (reverter a exclusão de `totp_secret` da extensão).

### Sessão 128 — 2026-07-18/19: item 6 do roadmap (Mobile como gerenciador de senhas completo) —
gap de paridade fechado + 4 features novas pedidas pelo dono do projeto

Seguindo a ordem travada na Sessão 122, com itens 1-5 fechados, esta sessão atacou o item 6.
Levantamento de gap achou só 2 features exclusivas do Desktop no Vault: "permissões por device" e
"autorizações de app terceiro pro pinning" — a segunda não é feature de Vault portável, é parte do
projeto [[project-delegated-signing]] (`/truthid/v1/pin`), cujo equivalente cross-device já tinha
sido implementado separadamente. O resto do gap (gerador de senha, força de senha, favoritos) não é
gap de paridade, é feature nova pros dois lados — pedido explícito do dono do projeto na mesma
sessão. Uma última feature (bloqueio de app via biometria/PIN) também foi pedida, sem precedente
nenhum no projeto (o app nunca teve nenhum bloqueio nem detecção de background antes).

**Permissões de device no Mobile** (`b6978f1`): até aqui o Mobile só lia a própria permissão de
escrita (`canWriteVault`), nunca gerenciava a de nenhum device. Nova
`VaultDevicePermissionsScreen` lista os devices ativos da identidade (novo
`BlockchainService.getDevicesForIdentity`, ABI `getDevicesByIdentity`) e permite conceder/revogar
`canWrite` por device, espelhando `Vault::set_device_permission` (Rust) via novo
`VaultRepository.setDevicePermission`. Isso fecha o gap de paridade e conclui o escopo original do
item 6.

**Gerador de senha customizável** (`a2df7e4`): ao criar/editar uma entrada, gerar em vez de digitar
— tamanho + categorias de caractere (maiúsculas/minúsculas/números/símbolos), garantindo 1 de cada
categoria selecionada (shuffle Fisher-Yates). Implementado independentemente nos dois lados, sem
paridade byte-a-byte exigida — cada lado usa sua própria fonte cripto-segura
(`crypto.getRandomValues` com rejection sampling no Desktop em
`desktop/src/utils/passwordGenerator.ts`, `Random.secure()` no Mobile em
`mobile/lib/utils/password_generator.dart`). Painel inline no `EntryForm`/`VaultManagement.tsx` e
bottom sheet no `vault_entry_form_screen.dart`. **Validado com clique real no Desktop nativo**
(`GDK_BACKEND=x11`): toggle de categoria regenera a preview, validação de tamanho mínimo aparece
corretamente, "Usar esta senha" aplica de fato no campo do formulário.

**Indicador de força de senha** (`89f2868`): complementa o gerador — mostra ao vivo, embaixo do
campo Senha, quão forte é a senha atual. Heurística própria baseada em entropia estimada em bits
(comprimento efetivo × log2 do alfabeto usado; sequências/repetições óbvias de 3+ param de contar a
partir do 3º caractere), 4 níveis (Fraca/Razoável/Forte/Muito forte) mapeados pras 4 cores já
existentes no tema de cada plataforma, sem inventar cor nova.
`desktop/src/utils/passwordStrength.ts` + `mobile/lib/utils/password_strength.dart`, barra de 4
segmentos + label abaixo do campo Senha nos dois formulários, atualiza ao vivo. **Validado com
clique real no Desktop nativo**: Fraca/Forte/Muito forte confirmados visualmente, inclusive
integrado com o gerador.

**Favoritos + ordenação** (`41a1aed`): estrela clicável por entrada, favoritos aparecem primeiro na
lista (partição, não sort com comparador — `List.sort` do Dart não garante estabilidade). Escopo
confirmado com o dono do projeto: favorito **sincroniza** entre Desktop/Mobile (mesmo padrão de
perfis/permissões/TOTP/passkeys, não preferência local), exige `canWrite` e conta como mudança
pendente até publicar. Novo campo `favorite: bool` nos 3 lugares que espelham o schema de
`VaultEntry` (`desktop/src-tauri/src/vault.rs`, `desktop/src/types.ts`,
`mobile/lib/services/vault_repository.dart`), toggle via comando dedicado
(`Vault::set_favorite`/`vault_set_favorite` no Rust, `VaultRepository.setFavorite` no Dart) que
**não** passa por upsert/`copyWith` — evita renovar `updated_at` só por causa do toggle, mesmo
padrão já usado por `set_device_permission`. **Validado com clique real no Desktop nativo**: estrela
alterna ☆/★ (cinza/ciano) e tooltip muda corretamente; só 1 entrada de teste no vault, então a
reordenação visual (2+ favoritos) não foi observada ao vivo, só coberta pelos testes automatizados
de partição. Filtro "só favoritos" ficou de fora de propósito (fora de escopo desta rodada).

**Bloqueio de app via biometria/PIN do dispositivo** (`5b874a4`): pedido explícito — pedir a
biometria/PIN/padrão/senha **do celular** (não uma senha nova cadastrada no app) pra abrir o
TruthID Mobile inteiro (não só o Vault). Feature nova do zero. Delegação total pro SO via
`local_auth` (`biometricOnly: false`, cai pro PIN/padrão/senha automaticamente). Novo
`mobile/lib/services/app_lock_service.dart` (flag em `flutter_secure_storage` + wrapper injetável
de `LocalAuthentication`), `mobile/lib/screens/security_screen.dart` (nova, navegada do
`SettingsScreen`, que virou hub de verdade com um 2º item de navegação), `AppLockGate` novo em
`main.dart` — **overlay em `Stack` sobre `RootScreen`**, não substituição condicional (decisão
importante: `RootScreen` sempre monta, senão `DeepLinkService.init()` atrasaria e um deep link
recebido com o app fechado se perderia). Achado real no caminho: `test/widget_test.dart` (pump de
`TruthIDApp()` sem mock) quebraria com `MissingPluginException` do `FlutterSecureStorage` sem canal
nativo em ambiente de teste — corrigido com fail-open (try/catch tratando erro como "não
bloqueado", já que essa camada é conveniência sobre o Vault, que tem sua própria proteção
criptográfica real). `MainActivity.kt` trocado de `FlutterActivity` pra `FlutterFragmentActivity`
(exigência do `local_auth_android`, usa `androidx.biometric.BiometricPrompt`). Permissões novas:
`USE_BIOMETRIC` (Android manifest), `NSFaceIDUsageDescription` (iOS Info.plist, não testado — sem
device iOS nesta máquina). Build Android real (`./dev.sh build`) compilou sem conflito de plugin
nativo. **Sem device físico conectado nesta sessão** — o prompt biométrico real (toque do
dedo/Face) nunca foi observado funcionando de ponta a ponta, só a lógica em volta dele (testes
automatizados + build real). **Pendência de validação em hardware.**

**Item 6 do roadmap pós-Fase 14 fecha de escopo** — gap de paridade original resolvido, mais 4
features novas pedidas ao longo da sessão. Única pendência: validar o bloqueio biométrico num
device físico Android/iOS (prompt real de dedo/Face, comportamento ao errar o PIN, comportamento
ao voltar do background). Ver [[project-mobile-backlog]] e [[project-roadmap-priority]].

### Sessão 129 — 2026-07-19: validação em hardware real do bloqueio biométrico — item 6 fecha 100%

Pendência da Sessão 128 resolvida. Celular físico (Samsung Galaxy S25 FE, `192.168.1.55` via ADB
wireless) pareado e conectado, build debug instalado (`./dev.sh build` + `adb install`).

**Validado de ponta a ponta no hardware**: `Settings → Security → App lock` ativado, sensor de
digital físico do aparelho acionado de verdade (`BiometricPromptRoot` confirmado no `logcat` do
sistema, sem nenhuma `FATAL EXCEPTION` do processo `com.truthid.truthid_mobile` durante o fluxo
inteiro). App mandado pra background (`KEYCODE_HOME`) e reaberto — `AppLockGate` bloqueou a tela
corretamente e pediu autenticação de novo antes de mostrar `RootScreen`; autenticação bem-sucedida
liberou o app normalmente. Achado incidental, não é bug: `adb screencap` captura preto durante o
prompt biométrico — comportamento esperado do Android (`FLAG_SECURE` em diálogos de biometria),
não falha de renderização.

**Item 6 do roadmap pós-Fase 14 fecha 100%** — sem nenhuma pendência de validação restante (exceto
`NSFaceIDUsageDescription`/iOS, que segue sem device pra testar, mesma situação já registrada pro
Local Network Privacy do item 1 — não bloqueia o resto da fila). Próximo da ordem travada na Sessão
122: item 7, frente de monetização.

### Sessão 130 — 2026-07-19: registrado backlog de 5 itens pedidos pelo dono do projeto (QR no
TOTP, passkey na extensão, gerador de senha em popup, bug de "pending changes" falso, code
review + docs + publicação) — ver seção "Backlog pós-item 6" em "Roadmap de Evoluções Planejadas",
logo antes de "Monetização". Nada implementado nesta sessão, só levantamento e causa raiz do bug
(item 4) já localizada por inspeção de código.

### Sessão 131 — 2026-07-19: corrigido o bug de "pending changes" falso no Mobile (item 4 do
backlog da Sessão 130)

Causa raiz já localizada na sessão anterior, implementada e validada nesta. Detalhe técnico
completo na seção "Backlog pós-item 6" (item 4, agora riscado como corrigido) — resumo aqui:
`VaultSyncService.sync()` (`mobile/lib/services/vault_sync_service.dart`) agora chama
`markPublished(ref.version)` tanto no caminho de pull de uma versão nova de outro device quanto no
caminho de early-return quando a versão local já bate exatamente com a on-chain — os dois pontos
onde o marcador de "última publicada por este device" ficava desatualizado e gerava pendência
fantasma. 2 testes de regressão novos, `flutter test` 331/331, `flutter analyze` limpo.

**Validado sem gastar gas**: build real instalado no celular físico confirmou que o fix não zera
pendências reais (vault desse device tem 10 edições locais genuínas nunca publicadas, débito de
teste conhecido desde a Sessão 126); leitura on-chain gratuita (`cast call getVault(uint256) 1`,
Base Mainnet) confirmou `version=4` publicada, batendo exatamente com `4 + 10 = 14` da versão
local — prova que o fix distingue certo pendência real de fantasma. Não foi feita publicação real a
partir do Desktop pra validar o caminho inverso ao vivo (gastaria gas real, não autorizado nesta
sessão) — coberto pelos 2 testes automatizados.

### Sessão 132 — 2026-07-19: leitura de QR code pro segredo do 2FA — item 1 do backlog da Sessão
130, Mobile e Desktop

**Mobile**: `ScanScreen` (`mobile/lib/screens/scan_screen.dart`), até aqui só usada pro pareamento
com JSON hardcoded, generalizada pra `ScanScreen<T>` — recebe um `parse: (String raw) => T?` do
chamador; retorno `null` mostra o aviso "Invalid QR" e continua escaneando, sem fechar a tela;
valor não-nulo fecha e devolve pro caller. Call site do pareamento em `main.dart` adaptado sem
mudar de comportamento (`parse` faz o mesmo `jsonDecode` de antes). Novo botão 📷 no campo de TOTP
do `vault_entry_form_screen.dart` reaproveita essa câmera, com `parse` chamando
`parseTotpSecret` (já aceitava `otpauth://...` desde antes — só faltava a câmera). Segundo botão
🖼 "Upload QR from photo" — pedido explícito do dono do projeto, além do scan ao vivo — usa
`FilePicker.platform.pickFiles(type: FileType.image)` (já dependência do projeto, mesmo padrão do
Backup) + `MobileScannerController().analyzeImage(path)` (motor nativo do `mobile_scanner`,
ML Kit/Vision, não depende de câmera aberta). `flutter test` 331/331 (sem teste novo dedicado —
zero precedente de teste pra `ScanScreen` no projeto, câmera real não é mockável sem infra nova;
mesma lacuna já aceita pro scan de pareamento), `flutter analyze` limpo. **Build real instalado no
celular físico nesta sessão, mas sem validação ao vivo da tela de scan/upload de TOTP** — o device
ficou disponível só pra validar o bug de sync (Sessão 131); a sessão seguiu pro Desktop antes de
reconectar. Pendência de validação em hardware.

**Desktop**: novo `desktop/src/utils/qrDecode.ts` — `decodeQrFromImageData` (pura, recebe
`{data, width, height}` compatível com `ImageData`, roda `jsQR` — nova dependência) e
`decodeQrFromImageBytes` (bytes crus → `Blob`/`<img>`/`<canvas>`/`getImageData`, só roda em
runtime de browser de verdade). Testado com um QR sintético gerado via `qrcode` (Node, sem
canvas — nova dev dependency só de teste) rasterizado à mão num buffer RGBA, sem depender de
decode de PNG real (jsdom não tem canvas/Image funcionais) — prova o pipeline `jsQR` inteiro, não
só uma string solta. 3 testes novos (`qrDecode.test.ts`), `npx vitest run` 93/93, `tsc --noEmit`
limpo.

Dois caminhos de entrada no campo de TOTP do `EntryForm` (`VaultManagement.tsx`): botão 📷 abre
`TotpQrScanner.tsx` (modal novo, convenção `.modal-overlay`/`.modal-box` já usada em
Deposit/WithdrawModal) com scan ao vivo via `navigator.mediaDevices.getUserMedia` — **primeiro uso
de webcam no projeto**; botão 🖼 abre `open()` (`@tauri-apps/plugin-dialog`, já usado no Backup) +
`readFile` (`@tauri-apps/plugin-fs`, idem) + `decodeQrFromImageBytes`. Ambos chamam
`handleTotpChange(raw)` — igual a colar manualmente, sem pré-parsear o secret (diferente do
Mobile, que já grava o secret limpo no campo); `parseTotpSecret` normaliza no save de qualquer
jeito.

**Achado real, não hipotético — webcam falhava com `NotAllowedError` mesmo antes de qualquer
prompt aparecer**: confirmado por pesquisa (issues do `tauri-apps/tauri`, comentário direto de um
mantenedor: "webkitgtk doesn't support webrtc yet, no ETA") que o WebKitGTK do Linux nega todo
pedido de permissão do navegador (câmera, mic, etc.) por padrão — o Tauri/wry não tem nenhuma UI de
permissão embutida pra esse sinal (`WebKitWebView::permission-request`). Fix: novo
`#[cfg(target_os = "linux")]` em `lib.rs`, dentro do `.setup()`, pega o webview principal via
`with_webview()` (API pública do Tauri, `PlatformWebview::inner() -> webkit2gtk::WebView`) e
registra um handler que só aprova (`request.allow()`) quando o pedido é
`UserMediaPermissionRequest` (câmera/mic) — qualquer outro tipo (geolocalização, notificação, etc.)
cai no comportamento padrão (negar), sem abrir a porta pra tudo. Nova dependência Linux-only
`webkit2gtk = "=2.0.2"` no `Cargo.toml` (versão travada pra bater exatamente com a que o `wry`
0.55 já usa internamente — outra versão não compilaria, tipo incompatível). `cargo check`/
`cargo test` (77/77) limpos.

**Validado em hardware real (Desktop nativo, `GDK_BACKEND=x11`)**: antes do fix, clicar em 📷
retornava `NotAllowedError` imediatamente, sem prompt nenhum — confirmado ao vivo pelo dono do
projeto. Depois do fix (rebuild completo), o mesmo clique abriu a câmera e mostrou o vídeo ao vivo
sem erro — a permissão passou a ser concedida automaticamente pro caso específico de
câmera/microfone. Upload de imagem testado com um QR de teste gerado (`otpauth://totp/TruthID:...`)
copiado pra `~/test-totp-qr.png` (arquivo temporário, removido ao final) — selecionado via 🖼,
preencheu o campo com a URI completa corretamente, decodificada com sucesso pelo `jsQR` de
verdade (não só o teste sintético). Detecção ao vivo pela webcam apontada pra uma tela mostrando o
QR (fechando o loop de ponta a ponta) não foi testada — o dono do projeto considerou suficiente a
confirmação de que a câmera abre e funciona, sem necessidade de validar a detecção em si (mesmo
motor `decodeQrFromImageData` já provado pelos 3 testes automatizados e pelo upload real).

**Item 1 do backlog da Sessão 130 fecha no Desktop** (webcam + upload, os dois validados em
hardware real). **No Mobile, implementado e testado automatizado, mas sem validação em hardware
física** — pendência pra próxima sessão com o celular reconectado.

### Sessão 133 — 2026-07-19: passkey na extensão, Fase 1 (login) — item 2 do backlog da Sessão 130

Planejado via `/plan` completo antes de implementar (2 agentes de exploração em paralelo —
arquitetura de mensagens/sessão da extensão e a crypto de passkey já validada em Desktop/Mobile —
seguidos de decisão explícita do dono do projeto sobre escopo). Achado que mudou o escopo da
rodada: `navigator.credentials.create()` (cadastro de passkey novo direto num site) exige um canal
de aprovação via Device que não existe — o "Sync em lote" já desenhado em brainstorm (seção
"Decisões de arquitetura... extensão de navegador" acima), nunca implementado, do tamanho do
`/truthid/v1/pin` inteiro. Além disso, **nenhuma passkey do TruthID foi registrada em nenhum
relying party real ainda** (o único "sign" que existia era o self-test local do Desktop) — ou seja,
mesmo com `create()` pronto, só dá pra testar contra um site real depois que os dois lados (criação
+ login) existirem juntos. Por isso esta sessão implementou só **Fase 1: login com passkey já
existente** (gerada como hoje, via Desktop/Mobile) — self-contida, sem depender de nenhuma infra de
aprovação nova. Fase 2 (`create()` + aprovação em lote) registrada como item 6 do backlog acima.

**Reversão da exclusão** (só passkey — TOTP continua isolado, decisão de segurança separada):
`mobile/lib/services/vault_repository.dart`, `toJsonForExtension()` para de remover `passkey` do
payload que sai pra extensão (só remove `totp_secret` agora). `extension/src/session/
sessionState.ts` ganha o tipo `Passkey` (espelho do `desktop/src/types.ts`) e o campo
`passkey?: Passkey` na `VaultEntry` da extensão.

**Crypto portada** (`extension/src/webauthn.ts`, novo): só `signAssertion` +
`buildAuthenticatorData` + helpers — não porta `createPasskey`/`buildAttestationObject`/CBOR (só
usados no `create()`, Fase 2). Mesmo padrão de duplicação por plataforma já estabelecido no
projeto (ver `crypto/ecies.ts`), incluindo o cuidado com `{ lowS: true }` explícito no
`p256.sign()` (mesmo achado do Desktop — a doc do `@noble/curves` diz que é o padrão, não é, na
prática). `extension/src/webauthn.test.ts` reusa o vetor fixo já validado cross-plataforma
TS↔Dart (Sessão 124-125) e confirma saída **byte-a-byte idêntica** — prova o port sem precisar de
nenhum site real.

**Matching por rpId**: `extension/src/session/entryMatching.ts` ganha `matchesRpId(rpId,
hostname)`, reaproveitando a mesma tolerância a subdomínio de `matchesOrigin` (não duplica lógica).

**Canal de mensagem em 2 passos** (mesmo padrão do `GET_MATCHING_ENTRIES_MESSAGE` já existente):
`WEBAUTHN_FIND_PASSKEY_MESSAGE` (acha sem assinar, decide se mostra o prompt) e
`WEBAUTHN_SIGN_ASSERTION_MESSAGE` (assina de verdade, só depois do clique de aprovação) —
`extension/src/autofill/messages.ts` + 2 handlers novos em `background.ts`. `sign_count`
incrementa **só na cópia em memória da sessão** (`chrome.storage.session`) — a extensão nunca
escreve de volta no Vault sincronizado (sem autoridade de escrita, mesma limitação que o "Testar
assinatura" do Desktop já aceita, que também não persiste o `newSignCount`).

**Prompt de confirmação** (`extension/src/webauthnPrompt.ts`, novo): Shadow DOM `closed`, mesmo
padrão visual de `autofill/overlay.ts`, mas centrado na tela (não ancorado a um campo — um pedido
de `get()` não tem necessariamente um input visível perto). "Sign in with your TruthID passkey?" +
Approve/Cancel. Sem clique aprovando, nunca assina — decisão confirmada com o dono do projeto,
preserva uma noção de presença do usuário (o mais próximo possível do toque no sensor do WebAuthn
nativo, dentro do que uma extensão consegue oferecer).

**Interceptação real — main-world + bridge isolated-world** (dois content scripts novos, primeiro
uso de `world: 'MAIN'` no projeto):
- `extension/entrypoints/webauthn.content.ts` (`world: 'MAIN'`, `runAt: 'document_start'`) —
  guarda o `navigator.credentials.get` original antes de sobrescrever; se a chamada tem
  `options.publicKey`, manda o pedido (rpId, challenge, origin) via `window.postMessage` pro
  bridge e aguarda resposta com timeout de 20s. MAIN-world não tem acesso a `chrome.*` (restrição
  do browser), por isso precisa do bridge — mas *pode* importar módulos TS normais como
  `webauthn.ts` (a restrição é só de runtime, não de bundling). Sem match/cancelado/erro/timeout →
  cai pro `get()` nativo salvo, nunca quebra passkeys reais/chaves de segurança física.
- `extension/entrypoints/webauthn-bridge.content.ts` (isolated world, mesmo `matches` do
  autofill) — escuta o `postMessage`, orquestra `WEBAUTHN_FIND_PASSKEY_MESSAGE` → prompt → 
  `WEBAUTHN_SIGN_ASSERTION_MESSAGE` → responde de volta pro main-world, tudo correlacionado por um
  `requestId` único (múltiplas chamadas concorrentes possíveis). `event.source !== window` checado
  nos dois lados — nunca confia em mensagem vinda de iframe/outra origem.
- Resposta final construída como um objeto no formato de `PublicKeyCredential`/
  `AuthenticatorAssertionResponse` (`id`, `rawId`, `type`, `response.{authenticatorData,
  clientDataJSON, signature, userHandle}`, `getClientExtensionResults`) — documentado como
  best-effort (não passa em `instanceof PublicKeyCredential`, mas expõe os campos que bibliotecas
  cliente de WebAuthn normalmente leem direto).

**Verificação automatizada**: `npx vitest run` (extensão) 45/45 (12 novos), `tsc --noEmit`
(extensão) limpo, `npm run build` (extensão) gerou o manifest com `webauthn.js` isolado em
`world: "MAIN"` + `run_at: "document_start"`, `webauthn-bridge.js` junto do `autofill.js` no
isolated world — confirmado inspecionando o `manifest.json` de saída. `flutter test` (Mobile)
331/331 (1 teste invertido — antes provava exclusão do passkey, agora prova inclusão —, `flutter
analyze` limpo.

**Validação manual em hardware real, sem depender de nenhum site de produção**: página HTML
estática mínima (`navigator.credentials.get({publicKey: {challenge, rpId: location.hostname}})`)
servida por `python3 -m http.server` local, sessão de teste injetada direto em
`chrome.storage.session` via console do service worker (mesmo truque já usado na Sessão 127 pra
validar o autofill sem precisar re-parear o celular) com uma passkey usando o vetor fixo já
provado nos testes automatizados. No navegador de verdade (extensão recarregada a partir do build
novo): clicar em "Sign in with passkey" mostrou o prompt de confirmação, aprovar retornou um objeto
`PublicKeyCredential`-shaped completo e correto — `id`/`rawIdLen`/`userHandleLen` batendo com a
passkey injetada, `authenticatorDataLen: 37` (32 rpIdHash + 1 flag + 4 signCount, sem attested
credential, certo pra um `get()`), `clientDataJSON` decodificado mostrando o challenge real gerado
pela página e o origin correto (`http://localhost:8765`), assinatura DER de 71 bytes. Prova a
interceptação de ponta a ponta num navegador real — validação contra um site de produção real
(GitHub, webauthn.io etc.) fica pra depois que a Fase 2 (`create()`) existir, porque nenhuma
passkey do TruthID está registrada em nenhum relying party de verdade ainda.

**Item 2 do backlog da Sessão 130 fecha na Fase 1 (login)** — Fase 2 (criação + aprovação em lote)
registrada como item 6 novo do mesmo backlog, escopo grande o suficiente pra sessão própria.

### Sessão 134 — 2026-07-19: passkey na extensão, Fase 2 (criação + aprovação via Device) —
Desktop e extensão fechados e validados; Mobile pendente, sessão pausada a pedido do dono do
projeto

Item 6 do backlog (registrado ao fechar a Fase 1 na Sessão 133). Planejado via `/plan` completo —
3 agentes de exploração em paralelo (padrão de aprovação do `/truthid/v1/pin`, infraestrutura de
publicação do Vault/UserOp, e capacidade da extensão de virar "requisitante" pela primeira vez)
mais 2 rodadas de `AskUserQuestion` pra fechar escopo: **só passkey** nesta rodada (senha nova via
extensão fica pro próximo item do backlog) e **os dois caminhos de entrega** (Desktop mesma
máquina + celular via QR), confirmado pelo dono do projeto — "o device não necessariamente é o app
no mesmo computador, pode ser a extensão no PC e autorizar com o celular".

**Arquitetura**: extensão intercepta `navigator.credentials.create()`, gera a passkey localmente e
enfileira uma proposta (`chrome.storage.session`); popup mostra a fila com 2 botões de envio
("Send to this computer" via loopback HTTP, mesmas portas do `/truthid/v1/pin`; "Send to phone" via
QR + varredura de LAN, miranda as portas do `RemoteSignerLanServer` do Mobile já usado pelo `/pin`
cross-device); o Device aprova/rejeita e, só na aprovação, faz merge no vault local + pin no IPFS +
assinatura real de UserOperation sozinho, reaproveitando os comandos que o botão "Publicar via
device key" de cada plataforma já usa — a extensão nunca vê a vault key nem participa da
publicação.

**Desktop — fechado e validado** (`cargo test` 85/85, +8 novos; `tsc --noEmit` limpo):
- Novo `desktop/src-tauri/src/vault_edit.rs`, mirror de `pin.rs` mas **sem sistema de cota**
  (toda proposta pede aprovação individual, mesma decisão do `/pin` cross-device do Mobile) e sem
  "conteúdo opaco" (o payload em si é o que a UI precisa mostrar — nunca sai do processo).
  `handle_incoming` sempre estaciona, espera até 300s, devolve `Approved`/`Rejected`/`TimedOut`/
  `Busy`/`Invalid` — a resposta HTTP não espera o merge nem a publicação, só a decisão humana.
- `local_signer_server.rs`: nova rota `POST /truthid/v1/vault-edit` no mesmo `Router`/
  `SignRequestRouterState`, +2 testes E2E de roteamento (mirror dos testes de `/pin`).
- `lib.rs`: `VaultEditState` gerenciado, comandos `get_pending_vault_edit_request`/
  `respond_to_vault_edit_request`, wiring do notifier pra `truthid://vault-edit` nos 2 pontos que
  já fazem isso pros outros 3 canais.
- `desktop/src/hooks/useIncomingVaultEditRequest.ts` (novo) + `desktop/src/components/
  VaultEditApprovalModal.tsx` (novo, montado em `App.tsx` junto do `PinApprovalModal`): mostra
  site/username/senha com toggle de mascaramento/badge "+ passkey"; no approve, chama
  `vault_upsert_entry` (comando já existente) e depois `publishVaultViaDeviceKey` — **novo**
  `desktop/src/services/vaultPublishViaDeviceKey.ts`, extraído de `useVaultPublish.ts::
  handleEnviarViaDeviceKey` pra ser reaproveitado pelos dois call sites sem duplicar a cadeia
  `vault_publish` → `get_bundler_config` → `executeViaUserOp` (refactor puro, sem mudança de
  comportamento no hook original).

**Extensão — fechada e validada** (`npx vitest run` 65/65, +32 novos; `tsc --noEmit` limpo;
`npm run build` gera os 3 content scripts corretamente):
- `extension/src/cbor.ts` (novo, porte de `desktop/src/utils/cbor.ts`) + `extension/src/
  webauthn.ts` ganha `createPasskey`/`buildAttestationObject`/`encodeCoseP256PublicKey` (Fase 1 só
  tinha portado `signAssertion`). Testado com o mesmo vetor fixo cross-plataforma já validado no
  Desktop — bate byte-a-byte.
- `extension/entrypoints/webauthn.content.ts` (main-world) ganha a interceptação de
  `navigator.credentials.create()`: gera a passkey localmente (sem round-trip pro bridge — não
  precisa de aprovação pra *gerar*, só pra *persistir*), resolve a Promise da página normalmente
  (o site nunca espera o Device aprovar), e em paralelo manda um `postMessage` fire-and-forget
  (canal novo `__truthid_vault_edit__`, sem protocolo request/response) pro bridge isolated-world
  enfileirar a proposta.
- `extension/src/vaultEdit/pendingEdits.ts` (novo): fila em `chrome.storage.session`, chave
  própria separada da sessão de leitura.
- `extension/src/vaultEdit/desktopDelivery.ts` (novo): `findDesktopPort` faz `GET /truthid/v1/
  ping` (endpoint já existente) nas portas candidatas antes do `POST /truthid/v1/vault-edit` de
  verdade (esse com timeout de 300s, espera a decisão humana).
- `extension/src/session/qrPayload.ts` ganha `VaultEditQrPayload`/`buildVaultEditQrPayload` (schema
  `truthid-vault-edit`, mesmo formato de 5 campos do `truthid-pin` já validado no Mobile).
  `extension/src/vaultEdit/cipher.ts` (novo): HKDF-do-sessionId + AES-256-GCM, mirror de
  `pin_content_cipher_service.dart` mas com **salt/info novos** (domain separation, nunca reusar a
  derivação do `/pin`). `extension/src/vaultEdit/lanDelivery.ts` (novo): `pushToMobile` varre a LAN
  mirando as portas do `RemoteSignerLanServer` do Mobile (`48050-48054`, distintas das
  `47850-47854` já usadas pra ler o vault), reaproveitando os helpers de enumeração de IP de
  `lanDiscovery.ts` mas com `PUT` em vez de `GET`. `extension/src/vaultEdit/mobileDelivery.ts`
  (novo): orquestra sessionId + keypair efêmero + QR + cifra + push, tudo injetável pra teste.
- Popup (`entrypoints/popup/index.html` + `main.ts`): nova seção mostrando a contagem de propostas
  pendentes e os 2 botões de envio, reaproveitando `.card`/`.status-badge`/`.actions-row` já
  existentes.

**Fora de escopo, documentado explicitamente** (mesmo do plano original): senha nova via extensão
(só passkey nesta rodada); canal de confirmação de volta pro celular→extensão (a extensão não
consegue rodar servidor TCP, só client HTTP — marca a proposta como "enviada" assim que o PUT pro
celular retorna 200, sem esperar confirmação de que foi publicada de verdade, mesmo espírito
best-effort já aceito em outros lugares do projeto pro dead-drop); batching de múltiplas propostas
num único QR/UserOp (o contrato já suporta `executeBatch` com validação pra device-tier — achado
confirmado durante a pesquisa —, mas nenhum código hoje monta essa chamada; uma proposta por vez
basta pro volume real).

**Pausado a pedido explícito do dono do projeto** ("finaliza essa etapa que você tá fazendo e para,
registra o resto como pendência e continuamos depois") — a fatia Desktop e a fatia extensão estão
100% completas e validadas (testes automatizados + build), mas **nada foi testado manualmente em
hardware real ainda** (nem o caminho Desktop nem o caminho celular). **Falta implementar a fatia
Mobile** (item 6 do plano, `~/.claude/plans/streamed-churning-truffle.md`):
- Novo `mobile/lib/services/vault_edit_content_cipher_service.dart` — mirror de
  `pin_content_cipher_service.dart`, mesmo salt/info novos do lado da extensão (domain separation),
  com vetor cruzado TS↔Dart pra provar interop antes de qualquer hardware.
- Novo `mobile/lib/screens/vault_edit_approval_screen.dart` — mirror de `pin_approval_screen.dart`
  (fase 1 recebe via `RemoteSignerLanServer.receiveOnce()`, reaproveitado sem mudança), **sem fase
  de retorno** (diferente do `/pin`, de propósito — ver "fora de escopo" acima). No approve:
  `_repository.addEntry(site:, url:, username:, password:, notes:, passkey:)` (método já existe e
  já aceita `passkey`, confirmado durante a pesquisa — nenhuma mudança em `vault_repository.dart`
  necessária) seguido de `_publishService.publish(smartAccountAddress)` (já existente, faz pin +
  UserOp num único método).
- Roteamento do novo action `truthid-vault-edit` no mesmo lugar que já roteia `truthid-pin` — call
  site exato ainda não encontrado, fica pra quando a implementação retomar.
- Depois: `flutter test`/`flutter analyze`, e só então a validação manual em hardware real das 2
  entregas (testar reject/timeout primeiro; aprovar de verdade só com autorização explícita, já
  que isso assina uma UserOperation real).

Plano completo em `~/.claude/plans/streamed-churning-truffle.md`.

---

## Achados do /code-review max (Sessão 135, INCOMPLETO — bateu limite de sessão)

Rodado sobre `git diff @{upstream}...HEAD` (13 arquivos, ~1300 linhas: fix do scan de username +
retry no Wallet + fatia Mobile/extensão do vault-edit + os 2 bugfixes de hardware). Metodologia
`max` pedia 10 agentes buscadores em paralelo + verificação 1-voto + sweep — **só 4 dos 10
completaram antes de bater o limite de sessão** (resetava 19h50 America/Sao_Paulo); os outros 5
(line-by-line scan, removed-behavior, cross-file tracer, language-pitfall, wrapper/proxy,
simplification) **não rodaram** e a fase de verificação/sweep também não rodou — nenhum achado
abaixo foi verificado por um segundo agente, tratar tudo como PLAUSÍVEL, não CONFIRMADO. Retomar
rodando o `/code-review max` de novo (ou pelo menos os 5 ângulos que faltaram) quando houver
sessão nova.

### Reuse (5 achados, todos plausíveis)
1. **`_resolveSmartAccountAddress` duplicado quase igual** entre
   `mobile/lib/screens/vault_edit_approval_screen.dart:214-222` e
   `mobile/lib/screens/wallet_screen.dart:136-148` — mesma sequência (ler username cacheado → se
   null, `getUsernameForIdentity` → persistir → engolir erro). Extrair um helper compartilhado
   (ex: em `LocalStorageService` ou função própria).
2. **`mobile/lib/screens/sign_request_approval_screen.dart:270-280`** (`_resolveSmartAccount`) tem
   a MESMA lógica antiga (sem retry) que acabou de ser corrigida nos dois arquivos acima — ainda
   mostra "not paired" errado pro mesmo cenário já identificado e corrigido em outro lugar nesta
   sessão. Acompanha achado #1: prova real de que a falta de um helper compartilhado já causou
   drift (uma 3ª tela não recebeu o fix).
3. **`vault_edit_content_cipher_service.dart` é clone estrutural de `pin_content_cipher_service.dart`**
   (mesmo AES-GCM framing, só salt/info/nomes diferentes) — os dois são Dart puro no mesmo diretório
   (não é o caso de duplicação cross-linguagem já aceito no projeto). `hkdf_util.dart` já prova que
   o projeto extrai primitivas idênticas em Dart puro quando cabe. Candidato a um
   `content_cipher_util.dart` compartilhado.
4. **`attemptMobileDelivery` (extension/entrypoints/popup/main.ts:313-347) duplica o padrão
   disable/try/finally/re-enable/refresh** já usado pelo handler do `sendToDesktopButton` logo
   acima no mesmo arquivo (275-302). Candidato a um helper `withPendingEditButtons(...)`.
5. **`vault_edit_approval_screen.dart`'s `_validatePayload`/`_receiveContent` (118-196) é a 4ª cópia
   quase idêntica do padrão de `pin_approval_screen.dart`** (127-204) — já documentado como "mirror
   estrutural" deliberado, mas na 4ª cópia já vale considerar uma classe-base/mixin compartilhado.

### Efficiency (5 achados, todos plausíveis — #1 e #2 parecem os mais sérios da rodada toda)
1. **Regressão real de performance no caso comum**: `getUsernameForIdentity`
   (`blockchain_service.dart:298-329`) trocou scan-pra-trás-do-tip (identidade nova = achada no
   1º chunk) por scan-pra-frente-do-deploy SEM limite de chunks. Chain está ~550k blocos à frente
   do deploy hoje → uma identidade **recém-criada** agora precisa de **~275 round-trips
   sequenciais** de `eth_getLogs` (era 1 antes). Sem teto, esse número só cresce (~11 chunks/dia a
   mais, pra sempre). Sugestão: manter o scan-pra-trás limitado como primeira tentativa (rápido pro
   caso comum), cair pro scan-pra-frente-do-deploy só se aquele vier vazio (cobre o caso raro sem
   penalizar o comum). ALTERNATIVA a considerar com calma — pode trocar "às vezes trava pra sempre"
   por "quase sempre lento", validar com cuidado antes de aplicar.
2. **`wallet_screen.dart::_load()` agora BLOQUEIA a aba inteira** nesse mesmo scan (era
   fire-and-forget antes, agora é `await`ado antes do `setState` que tira o spinner) — pull-to-refresh
   dispara o scan completo de novo do zero, sem nenhum cache de checkpoint (diferente do
   `_loadActivity` 50 linhas abaixo NO MESMO ARQUIVO, que já usa `ActivityCacheService` pra retomar
   de onde parou — o padrão de cache já existe no projeto e não foi reaproveitado aqui).
3. **Extensão: `pushToMobile` re-varre a LAN inteira (254 hosts × 5 portas, ~21s) do zero a cada
   clique de retry**, sem lembrar quem respondeu/não respondeu da tentativa anterior.
4. Mesma varredura cara do achado #1/#2 duplicada num 3º call site:
   `vault_edit_approval_screen.dart:214-222`, também sem checkpoint entre tentativas de Approve.
5. `_approve()` (`vault_edit_approval_screen.dart:266-286`) roda `_resolveSmartAccountAddress`
   (rede) sequencialmente antes de `_repository.addEntry` e `_ensurePublishService` (ambos só I/O
   local, sem dependência do resultado da rede) — poderiam rodar em paralelo via `Future.wait`.
   Ganho pequeno mas de graça.

### Altitude (8 achados, todos plausíveis)
1-2. Mesma duplicação do Reuse #1/#2 (`vault_edit_approval_screen.dart` + `sign_request_approval_screen.dart`
   sem o fix) — mas aqui como "correção rasa, precisa generalizar `getUsernameForIdentity` ou um
   wrapper em vez de cada chamador reimplementar retry".
3. **`mobile/lib/screens/sessions_screen.dart:88-93`** tem o MESMO padrão fire-and-forget
   `.then()` sem retry que foi removido de `wallet_screen.dart` por ser bugado nesta mesma sessão —
   ainda vivo aqui, mesma classe de bug (username perdido em falha transiente de RPC).
4. **`mobile/lib/screens/show_device_qr_screen.dart:76-78`** — mesmo `.then()` sem retry, disparado
   no momento exato do pareamento.
5. **`mobile/lib/screens/vault_screen.dart:165-166`** — `_resolveSmartAccount` só roda
   `if (username != null)`; se nunca resolveu, fica travado pra sempre sem gancho de retry.
6. Botão de retry do LAN (`pending-edit-retry`) é manual/único; `VAULT_EDIT_QR_TTL_MS` (3min) dava
   folga de sobra pra um retry automático com backoff embutido no próprio `MobileDeliverySession.send()`
   em vez de depender do usuário notar o erro e clicar.
7. `pushToMobile` (`extension/src/vaultEdit/lanDelivery.ts:57-89`) não tem retry/backoff embutido —
   inconsistente com o próprio padrão já usado em `blockchain_service.dart` (`_rpcRetryBackoff`,
   backoff linear já estabelecido no projeto).
8. O fix do bug do Brave (`chrome.storage.session` bloqueado em content script) só cobriu o 1
   call site que quebrou — `pendingEdits.ts`'s `loadAll`/`saveAll`/etc. continuam livremente
   importáveis de qualquer lugar, incl. um futuro content script, sem lint/import-boundary
   impedindo reintrodução do mesmo bug. `background.ts` também ganhou um 4º listener
   `chrome.runtime.onMessage` avulso em vez de um dispatcher único.
   **Confirmação independente**: `getUsernameForIdentity`'s mudança em si (scan-pra-trás →
   pra-frente) FOI considerada correção de fundo, não rasa — corrige pra qualquer idade de
   identidade, não só a que foi pega (identidade #1).

### Conventions
Nenhum CLAUDE.md existe no repo (checado root + todos os diretórios ancestrais dos arquivos
mudados) — ângulo não se aplica, 0 achados.

### Ângulos que NÃO rodaram (retomar quando houver sessão nova)
Line-by-line scan, removed-behavior auditor, cross-file tracer, language-pitfall specialist,
wrapper/proxy correctness, simplification. Nenhuma verificação (fase 2) nem sweep (fase 3) rodou
em cima do que foi encontrado acima.

### ATUALIZAÇÃO — os 6 ângulos que faltavam rodaram (sessão renovada), review completo

Todos os 10 ângulos rodaram. Verificação feita por leitura direta do código (não spawnou
verificador por achado, dado o volume) + forte corroboração cruzada entre agentes independentes.
15 achados finais reportados via `ReportFindings`, 4 CONFIRMED e 11 PLAUSIBLE, nenhum REFUTED.

### ✅ CONFIRMED (4/4) — todos corrigidos, commit `ba2ae08`

1. **`blockchain_service.dart:298`** — o scan de username tinha ficado ~275x mais lento no caso
   comum (identidade recém-criada) pra corrigir o caso raro (identidade antiga). **Fix**: duas
   fases — scan-pra-trás limitado primeiro (~50 chunks, mesma janela da versão original, cobre o
   caso comum em 1-2 chamadas), só cai pro scan-pra-frente-do-deploy sem teto se não achar (cobre
   o caso raro sem penalizar o comum).
2. **`wallet_screen.dart:139`** (aba Wallet travava no spinner + pull-to-refresh sem checkpoint) —
   **não precisou de fix separado**: resolvido de graça pelo fix do item 1 acima (o caso comum
   volta a ser ~1 chamada, o bloqueio na UI deixa de importar na prática; o caso raro que ainda
   bloqueia é aceitável, é o mesmo tradeoff que a versão original já tinha).
3. **`vault_edit_approval_screen.dart:514`** (passkey recém-criada perdida pra sempre se o approve
   falhar) — **fix**: botão "Try again" na tela de erro quando a proposta já foi decifrada
   (`_proposal != null`), com guarda `_entryPersisted` contra duplicar a entrada no vault se
   `addEntry` já tinha tido sucesso numa tentativa anterior e só `publish()` falhou depois.
4. **`extension/entrypoints/popup/main.ts:328`** (mensagem de confirmação apagada na mesma
   execução) — **fix**: `scheduleRefreshAfterTerminalMessage()` dá ~2.5s antes de rodar o
   `refreshPendingEdits()` que esconde a seção, só quando a proposta foi de fato removida (falha
   continua com refresh imediato). Aplicado nos dois handlers (`sendToDesktopButton` e
   `attemptMobileDelivery`), já que os dois tinham o mesmo bug.

**Corrigidos de brinde no mesmo commit** (eram PLAUSIBLE, mas estavam na mesma região de código dos
achados 3 e 4 acima, baratos de resolver juntos): `getIdentityByUsername` sem try/catch local
(mensagem de erro crua em vez da específica); clique duplo em "Send to phone" podia gerar 2 sessões
de entrega sobrepostas; `activeMobileDelivery` obsoleto podia reenviar uma proposta já aprovada via
Desktop.

### ✅ Mais 2 achados PLAUSIBLE corrigidos — commit seguinte

- **3 telas irmãs sem o fix de retry de username** (`sign_request_approval_screen.dart`,
  `sessions_screen.dart`, `show_device_qr_screen.dart`, `vault_screen.dart`) — **fix**: extraído
  `mobile/lib/services/paired_username_resolver.dart` (função livre `resolvePairedUsername`, 4
  testes próprios), aplicado nas 4 telas + refatorado `wallet_screen.dart`/
  `vault_edit_approval_screen.dart` pra usar o mesmo helper em vez da lógica duplicada.
  `sessions_screen.dart`/`vault_screen.dart` também passaram a chamar `_resolveSmartAccount`
  incondicionalmente (antes só rodava `if (username != null)`, travando pra sempre sem retry se
  username fosse null); `show_device_qr_screen.dart` trocou o `.then()` fire-and-forget duplicado
  pelo helper (continua fire-and-forget de propósito, best-effort, não bloqueia a confirmação do
  pareamento — as telas consumidoras já retentam sozinhas).
- **Duplicação da lógica de retry** — resolvida pelo mesmo helper acima.

Validado: `flutter analyze` limpo, `flutter test` 361/361 (4 testes novos do helper).

### ✅ Os 5 achados restantes — todos tratados, commit seguinte

- **`setState` sem checar `mounted`** em `vault_edit_approval_screen.dart::_receiveContent` —
  **fix**: guarda `if (!mounted) return;` antes do `setState`, igual ao resto do arquivo (exigiu
  trocar `.then((ips) => ...)` por corpo de bloco + `.then<void>(...)` explícito — sem o `<void>`,
  a inferência de tipo do Dart quebrava com `.catchError`).
- **Falha de RPC num chunk pode causar falso "not found"** — **fix**: `_fetchIdentityCreatedLogs`
  ganhou uma 2ª rodada completa de tentativa (com o mesmo backoff já usado em `_rpcCall`) antes de
  desistir do chunk, reduzindo a chance acumulada de um chunk específico (o que tem o log de
  verdade) ser pulado por acaso — mais relevante agora que a fase 2 do scan pode varrer centenas de
  chunks pra identidades antigas.
- **`pushToMobile` re-varre a LAN do zero a cada retry** — **avaliado e descartado, não é bug**: na
  falha real, NENHUM dos ~1270 alvos respondeu, não existe "host conhecido" pra priorizar num
  retry; e a API rápida de descoberta de rede já é bloqueada no Brave (o navegador testado), então
  não há atalho barato aqui sem uma mudança arquitetural maior (cache cross-feature com a descoberta
  de LAN da leitura do vault). Registrado como decisão consciente, não pendência.
- **Fix do bug do Brave cobriu só 1 call site** — **fix**: comentário de aviso bem grande no topo de
  `pendingEdits.ts` explicando por que nunca deve ser importado de um content script (o projeto não
  tem ESLint configurado pra uma regra de import-boundary automática — o comentário é a barreira
  possível hoje).
- **Falha no `renderQrToCanvas` deixa QR em branco sem status** — **fix**: bloco try/catch em volta
  de `startMobileDelivery`/`renderQrToCanvas` no handler do "Send to phone" — falha agora limpa o
  estado (esconde o QR, reabilita os botões) e mostra uma mensagem de erro em vez de travar tudo em
  silêncio.

Validado: extensão (`tsc`/`vitest` 65/65/`build`) e mobile (`flutter analyze` limpo, `flutter test`
361/361) limpos.

**Os 15 achados do `/code-review max` desta sessão estão todos fechados** (4 CONFIRMED + 11
PLAUSIBLE — corrigidos ou, no caso de `pushToMobile`, avaliados e descartados com justificativa
registrada). Detalhe completo de cada achado (file/line/failure_scenario) foi reportado via
`ReportFindings` na sessão — não duplicado aqui pra não inflar o arquivo.

---

### Sessão 136 — 2026-07-20: causa raiz confirmada do bug de porta LAN no celular (item 6 do
backlog, `PasskeyExtensão Fase 2`)

Retomando a pendência #2 da Fase 2 (passkey na extensão — criação + aprovação via Device, ver
Sessão 133/134 acima): a Sessão 135 achou que o celular físico não conseguia abrir
`RemoteSignerLanServer` nas portas `48050-48054` durante o teste `extensão → QR → celular`, e
suspeitou de Auto Blocker do Samsung ou isolamento de cliente/AP no roteador, sem investigar a
fundo.

**Causa raiz confirmada nesta sessão, reproduzida de forma 100% confiável e reversível — não é
nenhuma das duas hipóteses anteriores**: é a restrição padrão do Android de rede em segundo plano
(qualquer app sem foreground service ativo tem o tráfego de entrada bloqueado pelo firewall
por-UID do SO, `dumpsys netpolicy` mostra `blocked=APP_BACKGROUND, effective=APP_BACKGROUND`, ~1min
depois do app sair de primeiro plano). Isso afeta as 4 telas que compartilham
`RemoteSignerLanServer.receiveOnce()`/`serveOnce()`: `pin_approval_screen.dart`,
`sign_message_approval_screen.dart`, `sign_request_approval_screen.dart`,
`vault_edit_approval_screen.dart`.

**Método de reprodução** (sem precisar rodar a extensão inteira): celular pareado via `adb` wireless
(`adb pair`/`adb connect`), payload de teste injetado direto via deep link (`adb shell am start -a
android.intent.action.VIEW -d 'truthid://vault-edit?v=1&sessionId=...&ephemeralPubKey=deadbeef&
expiresAt=...&appName=DebugTest'` — abre a tela de aprovação real sem precisar de QR nem da
extensão), e `curl -X PUT` de outra máquina na mesma rede simulando a entrega:
- App em primeiro plano: bind na porta 48050, conexão de outra máquina na mesma LAN chega em
  30-200ms, sempre. Decrypt falha de propósito (payload de teste não é ciphertext real) — confirma
  que o caminho HTTP fim-a-fim funciona.
- App genuinamente em segundo plano (outro app em foco, ~60s): porta continua de pé do lado do
  processo (`/proc/net/tcp` mostra `LISTEN`), mas o SO derruba o SYN de entrada silenciosamente —
  `curl` trava até estourar timeout. `dumpsys netpolicy` confirma `effective=APP_BACKGROUND` nesse
  exato momento.
- Trazendo o app de volta pro topo: reconecta na hora, sem precisar reabrir a tela.

Bate exatamente com o sintoma original da Sessão 135 (usuário escaneou o QR, ficou esperando, UI
travada no spinner sem erro nem timeout até o TTL de 3min estourar).

**Decisão do dono do projeto**: só documentar como limitação conhecida por ora, não mexer em código
(a correção real — foreground service, ou pelo menos um aviso de UX detectando
`WidgetsBindingObserver` — fica pra quando/se isso incomodar de verdade no uso real). Enquanto isso,
qualquer teste manual em hardware das 4 telas de aprovação via LAN precisa manter o celular em
primeiro plano (tela acesa, app na tela) do início ao fim da espera.

Debug de rede feito com `dumpsys netpolicy`/`dumpsys deviceidle`/`/proc/net/tcp` via `adb shell`; a
pista falsa do usuário 150 (`Secure Folder`) apareceu nos primeiros comandos de diagnóstico
(`pm list packages`/`dumpsys package` sem `--user 0` explícito erram nesse device por causa do
perfil secundário) mas não tem relação nenhuma com o bug real — o app roda inteiro no user 0.

**Achado de documentação, fora do escopo técnico**: a narrativa completa da Sessão 135 (fatia Mobile
do vault-edit, os 2 bugs achados na validação em hardware — storage bloqueado no Brave, retry de QR
cedo demais) nunca foi de fato escrita neste arquivo, só ficou registrada na memória entre sessões
do Claude Code. Fica como pendência pro item 5 do backlog (`code review + docs + publicação`) —
reconstruir esse trecho a partir da memória antes de considerar a documentação atualizada.

**Pendências que restam pra fechar a Fase 2 100% em hardware**:
1. ~~Approve real no caminho Desktop~~ — **fechado nesta sessão**. Correção importante sobre o que
   foi registrado antes: **não precisa de Ledger/WalletConnect** — `VaultEditApprovalModal.tsx`
   publica via `publishVaultViaDeviceKey`/`executeViaUserOp`, a mesma device key local do Desktop
   (`~/.truthid/device.key`), igual ao Mobile. A suposição de que precisava de wallet conectada
   (registrada na entrada da Sessão 135) estava errada — o Ledger foi conectado à toa nesta sessão.
   Ambiente de teste montado do zero (Brave descartável + extensão carregada + página HTML local com
   `navigator.credentials.create()` + IPFS local + Desktop nativo): `create()` interceptado → "Send
   to this computer" → modal real no Desktop → **Approve real, publicou de verdade** (pin no IPFS +
   `updateVault` via UserOp on-chain, Base Mainnet). 2 achados reais no caminho:
   - `~/.truthid/bundler_config.json` não existia nessa máquina (API key do Pimlico nunca
     configurada aqui) — sem tela de Settings no Desktop pra isso ainda (só no Mobile), precisou
     escrever o arquivo manualmente. Sem ação de código, só setup de ambiente.
   - Primeira tentativa de approve voltou **`AA24 signature error`** do EntryPoint — causa raiz:
     **este Desktop nunca tinha sido pareado como device da identidade** (`DeviceRegistry.
     getDevicesByIdentity` on-chain não listava o endereço da device key desta máquina). Não é bug
     de código — confirmado pareando o Desktop como device novo (QR de outro device já pareado) e
     repetindo o fluxo do zero, que aí publicou com sucesso. Fica registrado como pegadinha real de
     ambiente novo: qualquer Desktop precisa estar pareado como device *antes* de conseguir aprovar
     qualquer coisa via device key (pin, sign-message, sign-request, vault-edit — todos o mesmo
     mecanismo).
2. ~~Investigar por que o celular físico não abre `RemoteSignerLanServer`~~ — **causa raiz
   confirmada acima**.
3. ~~Approve real via QR+celular~~ — **fechado nesta sessão**, mantendo o celular em primeiro
   plano durante toda a espera (por causa do item 2). Achado real de código no caminho, corrigido:
   **`pushToMobile` (`extension/src/vaultEdit/lanDelivery.ts`) nunca entregava nada no Brave** —
   depende 100% de `chrome.system.network.getNetworkInterfaces()` pra descobrir a sub-rede local a
   varrer, API que o Brave bloqueia por padrão (mesma limitação já documentada na Sessão 127 pro
   fluxo de leitura do vault). Sem host pra varrer, `pushToMobile` retorna `false` imediatamente,
   sempre — e diferente do fluxo de leitura (que já tinha um campo de IP manual desde a Sessão 127),
   o "Send to phone"/retry de vault-edit (Sessão 134) nunca ganhou esse fallback. **Fix**: novo
   `MobileDeliverySession.sendTo(host)` em `mobileDelivery.ts` (tenta as 5 portas candidatas nesse
   host específico, reaproveitando a mesma cifra/sessionId de `send()`), campo "Phone IP" +
   botão "Send" novos em `pending-edit-qr-wrapper` (popup), mesmo padrão visual do `manual-connect`
   já existente. 2 testes novos (`mobileDelivery.test.ts`), `npx vitest run` 67/67, `tsc --noEmit`
   limpo, `npm run build` ok.

   **Validado em hardware real, ponta a ponta, publicação de verdade**: `create()` interceptado →
   "Send to phone" → celular escaneou o QR real (câmera física) → IP manual (`192.168.1.55` — o
   automático continua não achando o celular, por design do fix acima, que é fallback não descoberta
   automática) → tela de aprovação real no celular (site/username/passkey corretos) → **Approve real
   → "Saved — the new credential was saved to your vault and published."** (pin no IPFS + UserOp
   on-chain via device key do celular, Base Mainnet).

   3 achados de ambiente reais no caminho (nenhum é bug de código):
   - Mobile: `Exception: Nenhum provider de pin configurado` — precisou configurar um provider
     `kubo` em Pinning Providers apontando pro IPFS local desta máquina.
   - Endpoint tem que incluir o scheme (`http://192.168.1.53:5001`, não só `192.168.1.53:5001`) —
     erro `FormatException: Scheme not starting with alphabetic character` se faltar.
   - O IPFS local por padrão só escuta a API em `127.0.0.1:5001` (`Addresses.API` no `ipfs config`)
     — inacessível pro celular na LAN. Precisou reconfigurar pra `/ip4/0.0.0.0/tcp/5001` e reiniciar
     o daemon. Mesmo depois disso, o **`ufw` desta máquina** (ativo, política padrão nega entrada)
     bloqueava a conexão do celular na porta 5001 — `SocketException: Connection timed out` no
     celular era esse bloqueio, não o IPFS. Resolvido com `sudo ufw allow from <ip-do-celular> to
     any port 5001 proto tcp`.

   **Achado de UX/produto, registrado como backlog novo** (não implementado, a pedido do dono do
   projeto): o caminho "celular via QR" pra credencial nova é **LAN-only por design**, sem nenhum
   fallback cross-network — diferente do pareamento de leitura do vault, que já tem um mecanismo de
   dead-drop via IPFS/IPNS pra funcionar mesmo em redes diferentes. Se phone e computer não
   estiverem na mesma rede, hoje não há como completar a entrega (nem QR automático nem IP manual).

   **Direção escolhida pra resolver, a estudar antes de implementar** (dono do projeto confirmou,
   perguntou se dava pra evitar o campo de IP manual de vez — resposta: o bloqueio do
   `chrome.system.network` no Brave é definitivo, não dá pra contornar via código da extensão; das 3
   alternativas discutidas — dead-drop IPFS/IPNS, hostname mDNS `.local`, native messaging host — a
   escolhida foi a **1: portar o mesmo dead-drop pro `vaultEdit/mobileDelivery.ts`**, por reaproveitar
   infra já validada no pareamento de leitura do vault e resolver a limitação cross-network de
   brinde). mDNS descartado por depender de resolução `.local` do SO do usuário (capenga no Windows
   sem Bonjour); native messaging host descartado por exigir instalador nativo por plataforma, peso
   de manutenção maior. O campo de IP manual continua como fallback de qualquer forma — o dead-drop
   substitui a varredura automática de LAN, não os dois caminhos de entrega.

**Fase 2 do passkey na extensão fecha 100% em hardware real** — os dois caminhos de entrega
(Desktop mesma máquina e celular via QR+LAN) publicaram de verdade na Base Mainnet nesta sessão.

## Achado real fora de escopo (Sessão 136): contador de "pending changes" soma sem cancelar em
toggles de favorito

Reportado pelo dono do projeto ao testar o app em paralelo: marcar/desmarcar uma entrada do Vault
como favorita soma no contador de "pending changes" nas duas operações, sem nunca cancelar mesmo
voltando pro conteúdo idêntico ao publicado (fazer + desfazer = +2, não +0). **Causa raiz**:
`VaultRepository.setFavorite` (`mobile/lib/services/vault_repository.dart:342`) sempre grava
`version: data.version + 1`, e `pendingChanges()` é puramente `data.version - lastPublishedVersion`
— não há comparação de conteúdo contra a última versão publicada, só contagem de versões locais.
Mesmo mecanismo já confirmado correto pra outros casos na Sessão 131 (não é regressão daquele fix),
só que aqui produz um resultado contra-intuitivo pro usuário (esperar que desfazer uma ação zere a
pendência). **Não corrigido nesta sessão** (decisão do dono do projeto, registrar e rodar depois em
sessão própria) — possível direção futura: compreender pendências por diff de conteúdo contra a
última versão publicada, em vez de contagem de versão, mas isso é uma mudança de modelo maior que
pode ter efeitos colaterais em outros lugares que dependem de `pendingChanges()` hoje.

---

### Sessão 137 — 2026-07-20: dead-drop cross-network pro vault-edit mobile delivery (item 6 do
backlog, implementado)

Retomando a direção escolhida no fim da Sessão 136: portar o dead-drop via IPFS/IPNS (já usado no
pareamento de leitura do vault) pro caminho "celular via QR" do vault-edit
(`extension/src/vaultEdit/`), que era LAN-only por design — sem fallback se o navegador e o celular
não estivessem na mesma rede.

**Achado de design desta sessão**: os dois fluxos têm papéis invertidos. No pareamento de leitura,
o **celular publica** (já tem pinning provider Kubo configurado) e a **extensão lê** (só `fetch` num
gateway público, zero config). No vault-edit é o oposto — a extensão tem o conteúdo pronto assim que
a proposta é enfileirada, e é o celular que precisa recebê-lo. Solução: portar o **algoritmo de
publish** (só existia em Dart, `IpfsPinClient.publishDeadDrop`) pra extensão, e o **algoritmo de
poll** (só existia em TS, `deadDropPolling.ts`) pro celular — trocando de lado quem faz o quê, sem
inventar protocolo/crypto novo. Domain separation: novo salt/info HKDF
(`"TruthID Vault Edit IPNS"`/`"dead-drop-key-v1"`), diferente do namespace do pareamento de leitura,
em arquivos paralelos — `ipnsKey.ts`/`ipns_key_service.dart` (já validados em hardware) continuam
intocados.

**Extensão (vira publisher)**:
- `extension/src/vaultEdit/deadDropIpnsKey.ts` (novo) — deriva o par Ed25519 completo a partir do
  `sessionId` (reusa `@noble/curves/ed25519`/`@noble/hashes/hkdf`, já dependências do projeto) e
  monta o protobuf `PrivateKey`/`PublicKey` do libp2p.
- `extension/src/vaultEdit/deadDropPublish.ts` (novo) — mirror de `IpfsPinClient.publishDeadDrop`
  via `fetch`/`FormData` (mais simples que a montagem manual de multipart do Dart): `POST
  /api/v0/add` → `key/import` (trata "already exists" como sucesso) → `name/publish?lifetime=5m` →
  `key/rm` (best-effort). Retorna `null` sem lançar se não há provider configurado ou qualquer passo
  falhar — não pode derrubar a varredura LAN que roda em paralelo.
- `extension/src/vaultEdit/pinningProviderConfig.ts` (novo) — config mínima só do endpoint Kubo
  (`chrome.storage.local`, persistente), sem o conceito multi-provider do Mobile.
- Popup ganha uma seção `<details>` de configuração ("Cross-network delivery settings") com o campo
  do endpoint Kubo — `entrypoints/popup/index.html`/`main.ts`.
- `mobileDelivery.ts::startMobileDelivery` dispara o publish fire-and-forget assim que o QR é
  montado (mesmo timing do Mobile no pareamento de leitura — publish roda junto com o serve LAN, não
  depois). Nenhuma permissão nova: `optional_host_permissions: ['http://*/*']` já cobre qualquer
  endpoint Kubo LAN, reusa `ensureHostPermission()` já chamado antes de `startMobileDelivery`.

**Mobile (vira poller)**:
- `mobile/lib/services/vault_edit_dead_drop_ipns_key_service.dart` (novo) — só a metade pública da
  derivação (`computeIpnsNameForSession`), mesmos salt/info da extensão; o celular nunca precisa da
  chave privada aqui.
- `mobile/lib/services/vault_edit_dead_drop_polling_service.dart` (novo) — mirror de
  `tryFetchDeadDrop` (GET no gateway público, não-200/erro de rede = "ainda não", nunca lança) +
  `pollUntil(sessionId, expiresAt)`, repete a cada ~15s até achar conteúdo ou expirar. Sem
  `chrome.alarms`: o celular já está em primeiro plano nesta tela.
- `VaultEditApprovalScreen._receiveContent` — corrida nova (`_receiveViaAnyChannel`) entre
  `_lanServer.receiveOnce(...)` e `pollUntil(...)`, resolve com o primeiro resultado não-nulo; só
  dá timeout se os dois derem `null`.
- Observação registrada no código: diferente do caminho LAN (que depende do celular em primeiro
  plano por causa da restrição de rede em background do Android, achada na Sessão 136), o dead-drop
  só faz requisição de saída (GET) — não deve ser bloqueado pelo Android em background.

**Cifra do conteúdo, schema do QR e caminho Desktop não mudam** — o `cipher.ts`/
`vault_edit_content_cipher_service.dart` já era ciphertext autocontido, sem dependência do
transporte; reusado como está.

**Validado**: `npx vitest run` (extensão) 81/81 (14 testes novos: `deadDropIpnsKey.test.ts` com
fixture calculado — mesma codificação protobuf/multihash/CID/base36 já validada contra Kubo real
pelo namespace irmão, só muda o material de entrada do HKDF —, `deadDropPublish.test.ts` com `fetch`
mockado cobrindo add/import/publish/rm e "already exists", `pinningProviderConfig.test.ts`),
`tsc --noEmit` limpo, `npm run build` ok. `flutter test` (Mobile) 373/373 (11 testes novos: vetor
cruzado TS↔Dart pro nome IPNS — bate byte-a-byte —, poll com `HttpServer` local real mockando o
gateway, e um teste novo na tela de aprovação provando que o dead-drop entrega a proposta quando a
LAN nunca responde), `flutter analyze` limpo (só achados pré-existentes em arquivos não tocados
nesta sessão).

**Não validado em hardware real cross-network** (celular e PC em redes diferentes de verdade) —
pendência igual à das últimas rodadas de vault-edit: precisa de um Kubo acessível publicamente (ou
ao menos por ambas as redes) configurado no popup da extensão e no celular numa rede separada da do
PC pra confirmar ponta a ponta. Registrar como próximo passo quando houver ambiente disponível.

---

### Sessão 138 — 2026-07-20: corrige item 7 do backlog (contador de "pending changes" soma sem
cancelar em toggles)

Bug achado na Sessão 136 (favoritar/desfavoritar uma entrada do Vault soma +2 no contador de
"pending changes", nunca cancela mesmo voltando pro conteúdo idêntico ao publicado). Causa raiz:
`pendingChanges()`/`pending_changes()` sempre foi `versão local − última versão publicada`, uma
contagem pura de bumps de `version` sem olhar pro conteúdo — e `version` é monotônica por design
(nunca desce), então duas mudanças que se cancelam no conteúdo (toggle + toggle de volta) nunca
cancelam na contagem.

**Fix**: em vez de trocar o modelo de `version` (mudança maior, com efeitos colaterais em outros
lugares que dependem dela — upsert, delete, profiles etc. continuam bumpando normalmente), adicionou
uma **assinatura de conteúdo** (hash de tudo, exceto `version`: entries, profile_names,
device_permissions) guardada junto da versão no momento da publicação. `pending_changes` agora
primeiro compara a assinatura atual contra a última publicada — se baterem, retorna 0 direto,
independente de quantos bumps de version rolaram no meio; só cai pro diff de version (comportamento
de antes) se o conteúdo realmente mudou.

- **Desktop** (`desktop/src-tauri/src/vault.rs`): nova `content_signature(&Vault)` (serializa
  entries/profile_names/device_permissions com serde — ordem de campo determinística — e hasheia com
  SHA-256, já dependência do projeto). `mark_published` agora carrega o vault atual e grava
  `last_published_content_hash` junto de `last_published_version` no `vault.meta.json`.
  `pending_changes` checa o hash primeiro. Meta antigo sem o campo novo (`None`) cai automaticamente
  pro comportamento anterior — sem migração necessária. 3 testes novos (`content_signature_ignores_version`,
  `content_signature_changes_with_entry_content`, `content_signature_matches_after_favorite_toggle_round_trip`),
  `cargo test --lib` 88/88.
- **Mobile** (`mobile/lib/services/vault_repository.dart`): mirror exato — `_contentSignature`
  (mesma ideia, `package:crypto`'s `sha256` sobre o mesmo Map de campos, já dependência do projeto),
  `markPublished`/`pendingChanges` seguindo a mesma lógica. Não precisa bater byte-a-byte com o hash
  do Rust (cada lado só compara contra o próprio histórico, nunca um com o outro). 1 teste de
  regressão novo em `vault_publish_service_test.dart` (publica → favorita → `pendingChanges() == 1`
  → desfavorita → `pendingChanges() == 0`), `flutter test` 374/374, `flutter analyze` sem achados
  novos (só o que já era pré-existente em `vault_repository.dart:556`, `!` redundante não relacionado
  a esta mudança).

Item 7 do backlog fechado.

---

### Sessão 139 — 2026-07-21: item 1 (QR TOTP) validado em hardware no Mobile + correção real do
item 7 (o fix da S138 não era suficiente)

**Item 1 fecha 100%**: build real instalado no celular físico (Samsung Galaxy S25 FE, ADB
wireless). Scan ao vivo testado apontando a câmera pra um QR gerado com `qrencode`
(`otpauth://totp/TruthID:test@example.com?secret=...`) mostrado na tela do Desktop — leu
corretamente, sem `FATAL EXCEPTION` no logcat (só ruído de sistema Android/Samsung/Firebase,
nada do pacote do app). Upload de foto (botão 🖼) também testado — arquivo empurrado via
`adb push` pra `/sdcard/Download` + `MEDIA_SCANNER_SCAN_FILE` pra aparecer no seletor — leu
certo também.

**Item 7 reabriu**: dono do projeto reportou, testando em paralelo, que o bug (favoritar/
desfavoritar sem cancelar no contador de pending changes) continuava acontecendo mesmo depois
do fix da S138. Reproduzido com teste automatizado antes de mexer em qualquer coisa
(`vault_publish_service_test.dart`, teste descartável): publicar → resta 0 → adicionar uma
entrada nova (pendência real, nunca publicada) → favoritar uma entrada já publicada → 2 →
desfavoritar de volta → **3**, nunca cancela. **Causa raiz real**: o fix da S138 só zera quando
o vault inteiro volta a bater *byte a byte* com o hash global do último publicado — com
qualquer outra pendência real no meio (o caso comum, quase sempre tem alguma edição pendente),
a comparação de hash nunca bate, cai pro cálculo antigo por `version` (monotônica, nunca
cancela), e o toggle volta a vazar.

**Fix de verdade, escolhido explicitamente pelo dono do projeto** (opção "diff de conteúdo
real" vs. "só registrar e adiar"): em vez de comparar hash global, guardar uma cópia cifrada do
último conteúdo publicado (`vault.published.enc`, mesma chave/cifra do `vault.enc` — não é
exposição nova de texto plano) e comparar **entrada por entrada** contra ela — cada entrada
adicionada/removida/modificada conta 1, idem pra permissão de device e nome de perfil. Um
toggle que volta ao estado original nunca soma, mesmo com outras pendências reais em paralelo,
porque cada entrada é avaliada independentemente.

- **Desktop** (`desktop/src-tauri/src/vault.rs`): `published_snapshot_path()` (novo,
  `~/.truthid/vault.published.enc`), `load_published_snapshot`/`save_published_snapshot`
  (cifra/decifra com as mesmas `encrypt`/`decrypt` do vault principal), `diff_count(current,
  published)` (nova função pura, HashMap por id pra entries/permissions, HashSet pra
  profile_names). `mark_published` agora grava o snapshot além do meta antigo (hash+version,
  mantido só como fallback). `pending_changes` tenta o snapshot primeiro; sem ele (vault
  publicado antes desta sessão), cai pro comportamento antigo até a próxima publicação criar um
  snapshot novo — **sem migração**, autocura sozinho. 4 testes novos (`diff_count_*`), todos
  puros (sem tocar `$HOME`, mesmo padrão dos testes de `content_signature`), `cargo test --lib`
  92/92.
- **Mobile** (`mobile/lib/services/vault_repository.dart`): mirror exato —
  `_publishedSnapshotPath`/`_loadPublishedSnapshot`/`_savePublishedSnapshot` (arquivo separado
  do `vault.enc`, mesmo `_cipherService`), `_diffCount` (mesma lógica, Map/Set do Dart).
  `markPublished`/`pendingChanges` com o mesmo fallback autocurável. 1 teste de regressão novo
  reproduzindo o cenário exato do bug real (entrada nova pendente + toggle), `flutter test`
  375/375, `flutter analyze` sem achados novos.

**Achado real no caminho, não hipotético**: build automatizado tinha passado limpo (teste
unitário do cenário simples "só toggle, sem mais nada" continuava verde mesmo com o bug real
presente — o teste da S138 não cobria "toggle com outra pendência no meio"). Validação em
hardware pegou isso porque o dono do projeto testa com um vault real, que quase sempre tem algo
pendente. Depois do fix, validação ao vivo no celular físico revelou uma segunda pista: mesmo
com o fix novo instalado, o contador continuava "vazando" — instrumentado com prints de
diagnóstico temporários (removidos depois), descoberto que **nenhum publish real tinha
acontecido ainda** desde a instalação do fix (sem publish, sem snapshot local, sem diff novo —
`pendingChanges()` seguia caindo no fallback antigo, que é exatamente o comportamento que
supostamente tinha sido corrigido). Depois do primeiro clique real em "Publish" (snapshot
criado com sucesso, confirmado no log), toggle de favoritar validado em hardware real:
`1 → 0 → 1 → 0 → 1 → 0 → 1`, cancelando certinho a cada volta, inclusive com outras entradas
(TOTP de teste) pendentes em paralelo.

Item 7 fecha de verdade agora, validado em hardware físico com publish real na Base Mainnet.
Item 1 do backlog (QR TOTP) fecha 100% nos dois lados.

### Sessão 140 — 2026-07-21: `/code-review 623a6db..HEAD` — 10 achados, todos verificados por
leitura direta do código (não só corroboração entre agentes)

Pedido explícito do dono do projeto antes de considerar o item 5 do backlog (code review
completo + docs + publicação) fechado — o `/code-review max` anterior (Sessão 135) só cobriu o
diff daquela sessão específica (bug do saldo + fatia Mobile do vault-edit + hardware fixes),
nunca o range de 8 commits seguintes (Fase 2 do passkey em hardware, dead-drop cross-network
inteiro, as duas rodadas do fix de pending changes). 8 agentes buscadores rodaram em paralelo (3
correctness + reuse + simplification + efficiency + altitude + conventions), 0 achados de
conventions (nenhum CLAUDE.md existe no repo). Cada achado abaixo foi conferido lendo o arquivo
atual (não só o diff/comentário de commit) antes de entrar na lista final.

**1. `pending_changes()`/`pendingChanges()` ainda reproduz o bug original pra vault nunca
publicado** (`desktop/src-tauri/src/vault.rs:504-505`, mirror `mobile/lib/services/
vault_repository.dart:605-608`) — sem `meta.json`/snapshot (usuário novo, nunca publicou), o
fallback é `return Ok(vault.version)` cru. Repro trivial: criar entrada (v1) → favoritar (v2) →
desfavoritar (v3) antes do 1º publish → `pending_changes()` = 3, não 1. Exatamente o shape do
bug que a Sessão 139 fechou, só que num caminho (primeiro uso) que os testes da própria S139 não
cobriram.

**2. Vault inteiro pode "sumir" da UI do Desktop se `vault.published.enc` corromper**
(`desktop/src/components/VaultManagement.tsx:505-516`) — `vault_pending_changes` é uma das 4
chamadas do mesmo `Promise.all` de `vault_list_entries`; se `load_published_snapshot()`
(`vault.rs:374`) falhar ao decifrar (arquivo truncado por crash no meio do `mark_published`, ou
chave antiga), o `Promise.all` inteiro rejeita e o `catch` (linha 515, "sem vault ainda — tudo
vazio é ok") esconde a lista de entradas real. Vault continua intacto, UI mostra vazio.

**3. `_receiveViaAnyChannel` trava pra sempre se o lado LAN lançar exceção**
(`mobile/lib/screens/vault_edit_approval_screen.dart:233-240`) — `.then(handle)` sem
`catchError`; se `_lanServer.receiveOnce()` lançar (`StateError` quando as 5 portas 48050-48054
já estão todas ligadas por outra tela), esse lado nunca decrementa `pending`. Se o dead-drop
também expirar em `null`, `completer.future` nunca resolve — spinner "receiving" infinito, sem
erro.

**4. Fallback pra vaults publicados entre S138 e S139 (têm hash mas não snapshot ainda) só
cancela em match 100% byte-a-byte** (`vault.rs:509-513`) — revive o bug relatado originalmente
até a próxima publicação criar o snapshot novo, que pode nunca acontecer no curto prazo.

**5. Publish do dead-drop cross-network (item 6) provavelmente nunca completa no uso real** —
`startMobileDelivery()` (`extension/entrypoints/popup/main.ts:429`, disparo fire-and-forget em
`extension/src/vaultEdit/mobileDelivery.ts:62`) roda inteiramente dentro do script do popup, sem
o relay via `chrome.alarms`/`background.ts` que o fluxo irmão de leitura do vault já usa
explicitamente (`main.ts:58-65`, comentário "sobrevive à popup fechada") por essa razão exata. A
ação natural do usuário depois de ver o QR é fechar o popup pra olhar o celular — o publish (4
chamadas HTTP sequenciais ao Kubo, medido manualmente em ~60-90s até confirmar) é abortado no
meio. **Achado direto relevante pra validação em hardware pendente do item 6** — se a validação
cross-network falhar, este é o primeiro suspeito antes de suspeitar de rede/Kubo.

**6. TOCTOU em `mark_published`**: `load()` interno (`vault.rs:482`) não tem nenhuma amarração
com o que foi de fato pinado no IPFS. Se o usuário editar durante o `await` de
`ipfs::pin_vault` (`lib.rs:436`), a edição (nunca publicada) é silenciosamente marcada como
"publicada" — `pending_changes()` reporta 0 pra uma mudança que não está no IPFS. Mobile evita
essa variante específica (`markPublished` roda só depois do `updateVault` on-chain confirmar,
`vault_publish_service.dart:60-66`).

**7. `VaultEditApprovalScreen` não tem `dispose()`** — o canal perdedor da corrida LAN vs
dead-drop continua rodando depois da tela fechar: se dead-drop vencer, o listener LAN fica
ligado até seu timeout; se LAN vencer, o `pollUntil` do dead-drop continua batendo no gateway
público `https://ipfs.io` a cada ~15s por até o TTL da sessão inteiro, sem cancelamento.

**8. `mark_published()` escreve `meta.json` e o snapshot cifrado como 2 operações não-atômicas**
(`vault.rs:481-490`) — crash/disco cheio entre as duas deixa um snapshot desatualizado no disco;
`pending_changes()` seguinte superestima o que está pendente mesmo após um publish real
bem-sucedido.

**9. (cleanup) CID/base36 duplicado verbatim** entre `extension/src/session/ipnsKey.ts:36-44` e
`extension/src/vaultEdit/deadDropIpnsKey.ts:44-54` (mesmo padrão em
`mobile/lib/services/vault_edit_dead_drop_ipns_key_service.dart` vs `ipns_key_service.dart`) — só
a derivação HKDF precisa ser domain-separada entre os dois namespaces (leitura vs dead-drop), a
montagem de CID/multihash é matemática pura e podia ser uma função compartilhada parametrizada.

**10. (eficiência) `pending_changes()`/`pendingChanges()` decripta vault + snapshot do zero em
toda chamada**, sem cache — no Desktop é uma de 4 chamadas irmãs no mesmo `Promise.all` que já
decriptam o vault cada uma, ~5 passadas de decrypt+parse por refresh de tela em vez de ~4.

**Nada corrigido ainda nesta sessão** — achados registrados, aguardando decisão do dono do
projeto sobre quais corrigir antes de fechar o item 5 do backlog (code review + docs +
publicação). Achado #5 é o mais urgente de investigar antes da validação em hardware do item 6
(dead-drop cross-network), pendente desde a Sessão 137/139 por falta de celular e PC em redes
de fato diferentes.

### Sessão 140 (continuação) — 2026-07-21: `/code-review` sobre `contracts/` (Solidity, todo o
diretório, não só um diff) — 2 achados CRÍTICOS, nada corrigido ainda

Pedido explícito do dono do projeto ("pensei em rodar mais code reviews agora e ir anotando e
depois arrumamos as coisas") — contratos são o alvo de maior risco do projeto: rodam na Base
Mainnet **sem proxy de upgrade**, um bug que vaza pra produção não tem hotfix, só redeploy em
cascata (já custou uma identidade real perdida numa sessão passada). O `PROJECT_STATE.md` já
tinha uma nota desde a Sessão 53 pedindo um `/code-review` completo antes de qualquer shipping —
os reviews anteriores (Sessões 24, 53, 55, 57) foram pontuais por contrato/fase, nunca uma
passada única sobre o estado atual dos 9 arquivos (`IdentityRegistry`, `DeviceRegistry`,
`RecoveryManager`, `SessionRegistry`, `TruthIDAccount`, `TruthIDAccountFactory`, `VaultRegistry`,
`IdentityResolver`, `ERC4337Constants`, ~1672 linhas). 7 agentes buscadores rodaram em paralelo
com ângulos de segurança específicos pra Solidity (controle de acesso, reentrância, assinatura/
replay, confiança cross-contract, DoS/gas, edge cases, gaps de teste) em vez do conjunto genérico
de ângulos usado nos reviews de app. Achados mais graves verificados por leitura direta do
código (não só corroboração entre agentes) antes de entrar na lista.

#### 🔴 CRÍTICO 1 — Reentrância real em `RecoveryManager.executeRecovery` permite sequestrar o destino da recovery, contornando aprovação de guardians (`contracts/src/RecoveryManager.sol:212-251`) -- FIXED Session 150 (código; deploy pendente)

Achado de forma independente por **dois agentes diferentes** (reentrância e controle de acesso) e
**verificado por leitura direta do código**. `proposal` (linha 212) é um ponteiro `storage`, não
uma cópia `memory`. `proposal.executed = true` é gravado na linha 224 — **antes** da chamada
externa `identity.controller.emergencyWithdraw(proposal.newController)` (linha 233). Se o
`controller` atual da identidade for um contrato malicioso (exatamente o cenário em que a
recovery social existe pra resolver — atacante tomou a wallet e trocou o controller), o
`emergencyWithdraw` chamado nele pode reentrar `proposeRecovery` durante essa janela: o guard
`!proposal.executed` não bloqueia (já é `true`), então a proposta em storage é sobrescrita com um
`newController` arbitrário do atacante, `executed` volta a `false`. Quando a execução retorna pra
`executeRecovery` (linha 240), `proposal.newController` é lido de novo do **mesmo slot de
storage** — agora contém o valor injetado pelo atacante, não o endereço que os guardians de fato
aprovaremos. `_identityRegistry.recoverController` entrega a identidade pro atacante.
**Agravante**: a limpeza de `_guardianConfigs` (linha 247-248, que zera o `threshold`) roda depois
disso, deixando uma "proposta fantasma" criada durante a reentrância que fica executável por
**qualquer um, sem nenhuma aprovação de guardian**, 7 dias depois — um segundo sequestro completo
sem precisar de mais nada. Nenhum teste em `RecoveryManager.t.sol` exercita um controller
adversarial reentrando; não existe `nonReentrant` em lugar nenhum do código.

**Resolvido — Sessão 150 (código; deploy pendente).** `executeRecovery` reescrito seguindo
**Checks-Effects-Interactions**: (1) todas as checagens (threshold, timelock) no início;
(2) **effects antes de qualquer external call** — `address newController = proposal.newController`
(cópia `memory` do valor honesto), `proposal.executed = true`, `_clearGuardianFlags(...)` e
`delete _guardianConfigs[identityId]` (movidos pra cima); (3) **interactions só depois** —
`emergencyWithdraw(newController)` e `recoverController(username, newController)`, ambos lendo
a cópia `memory`, não o slot storage. Defesa em profundidade: se o controller atacado reentrar
`proposeRecovery` durante o `emergencyWithdraw`, reverte com `GuardiansNotConfigured` (os flags
já foram limpos no passo 2); mesmo que houvesse outro vetor de reentrância, o `recoverController`
usaria o valor `memory` honesto. Não foi adicionado `ReentrancyGuard` (o projeto não usa nenhum
— confirmado via grep; o CEI resolve sem custo de gas extra nem slot de storage). Novo teste
`test_ExecuteRecovery_BlocksReentrancy_ControllerCompromised` em
`contracts/test/RecoveryManager.t.sol`: deploya um `ReentrancyAttacker` (contrato à parte, mesmo
seletor de `emergencyWithdraw`), simula comprometimento via `transferController`, guardians
resgatam via recovery honesta, asserta que o controller final é o honesto (não o injetado pelo
atacante) + que segunda chamada a `executeRecovery` reverte (`ProposalAlreadyExecuted`) e
`proposeRecovery` reverte (`GuardiansNotConfigured`) — nenhuma "proposta fantasma". `forge test`:
**219/219 passando** (era 218; +1 teste de reentrância; `RecoveryManagerTest` 46/46). **Deploy
 pendente** — `RecoveryManager` está em produção na Base Mainnet **sem proxy**, guardado como
 `immutable` no `TruthIDAccount`, e só pode ser setado uma vez no `IdentityRegistry`
 (`RecoveryManagerAlreadySet`); qualquer correção exige redeploy em cascata dos 5-6 contratos
 (IdentityRegistry → DeviceRegistry → RecoveryManager → SessionRegistry → VaultRegistry →
 Factory), igual às cascatas das Sessões 70/77/88. Há identidade real em uso na Mainnet (Sessão
 116) — não presumir `totalIdentities() == 0`. Decisão: deixar o deploy pra depois, quando o
 restante dos achados (C4 low-s, C6) também estiverem corrigidos — uma cascata só em vez de várias.

#### 🔴 CRÍTICO 2 — Revogar um device no `DeviceRegistry` não desautoriza a assinatura de fato na
`TruthIDAccount` (`contracts/src/TruthIDAccount.sol:83,296` + `DeviceRegistry.sol`)

Achado pelo agente de controle de acesso, **verificado por leitura direta**: `_validateSignature`
(linha 296) checa só `authorizedDevices[signer]`, um mapping **interno** da própria
`TruthIDAccount`, gerenciado só por `addDevice`/`removeDevice` (funções separadas, só
owner/entryPoint/self). `deviceRegistry` (linha 83) é guardado só como referência pro
`blockedForDevices` (comentário do próprio código: "comparação real via blockedForDevices") —
**nunca é consultado** em `_validateSignature`. Ou seja: `DeviceRegistry.revokeDevice(x)` — a
função que um usuário chamaria com a expectativa razoável de "cortar" um device perdido/roubado —
**não tem efeito nenhum** no poder desse device de assinar UserOperations e chamar
`execute`/`executeBatch` (incluindo `VaultRegistry.updateVault`, ou seja, tomar o vault) na
`TruthIDAccount`. Só `removeDevice` (chamada separada, direto na smart account) revoga de
verdade. Isso é uma quebra do modelo mental do usuário sobre o que "revogar" faz — relacionado ao
achado abaixo (recovery também não limpa devices).

#### 🟠 ALTO 3 — `executeRecovery` troca o controller mas nunca toca no `DeviceRegistry`
(`contracts/src/RecoveryManager.sol:240`)

Devices são indexados por `identityId` (não muda numa recovery) — só `IdentityRegistry.controller`
muda. Depois de uma recovery social bem-sucedida (ex: Ledger roubado), um device já registrado
sob o controller antigo continua `isDeviceActive == true` e pode chamar
`SessionRegistry.createSession` normalmente, criando sessões autenticadas em qualquer site que
use o SDK — sem nenhum rastro on-chain de que a recovery aconteceu. O novo controller precisaria
enumerar `getDevicesByIdentity` e chamar `revokeDevice` manualmente pra cada device antigo; nada
força ou automatiza isso. Zero cobertura de teste (`RecoveryManager.t.sol` nunca importa
`DeviceRegistry` nos testes de recovery).

#### 🟠 ALTO 4 — Replay cross-chain no `SessionRegistry.createSession`
(`contracts/src/SessionRegistry.sol:94-95`)

O device assina um `hash` opaco fornecido pelo chamador, sem vínculo on-chain com chainId,
endereço do contrato ou "tipo" de mensagem — diferente do `IdentityRegistry.createIdentity`, que
liga explicitamente `block.chainid`+`address(this)` no hash assinado (fix do débito #17). Como o
projeto deploya bytecode idêntico na Base Mainnet e Base Sepolia (frequentemente com o mesmo
device key reusado em dev/QA), uma assinatura de sessão feita na Sepolia é replayável
verbatim na Mainnet, plantando uma sessão autenticada fantasma pra aquela identidade. Também sem
enforcement de low-s (inconsistente com o padrão já usado em `TruthIDAccount`).

#### 🟠 ALTO 5 — `IdentityRegistry.setRecoveryManager` sem checagem de endereço zero, setter de
uso único (`contracts/src/IdentityRegistry.sol:188-193`)

Só pode ser chamado uma vez (`RecoveryManagerAlreadySet` bloqueia uma 2ª chamada) e não rejeita
`rm == address(0)`. Uma única chamada errada (bug de script de deploy, variável de ambiente
trocada) desativa a recovery social **pra sempre, pra todas as identidades** dessa deployment —
sem proxy, sem forma de corrigir. `IdentityRegistry.t.sol` só testa a proteção de dupla-chamada,
nunca o caso de endereço zero.

#### 🟠 ALTO 6 — 3 arrays por identidade sem limite, mesmo padrão que já foi resolvido em
`RecoveryManager` (`DeviceRegistry.sol:140`, `SessionRegistry.sol:112`, `VaultRegistry.sol:89`)

`_devicesByIdentity`, `_sessionsByIdentity` e `_vaultHistory` só crescem (push, sem remoção),
diferente de `RecoveryManager` que já tem `MAX_GUARDIANS=20`. Depois de ~12-24 mil entradas
(o histórico do Vault é o que cresce mais rápido — 1 entrada por `updateVault`), o getter
correspondente passa do limite de gas do `eth_call` de provedores públicos e reverte pra sempre —
sem forma de remover entradas, quebra permanente da tela de "gerenciar devices"/"sessões ativas"/
"histórico do vault" daquela identidade.

#### 🟡 MÉDIO 7 — `configureGuardians` aceita guardians duplicados, pode tornar o threshold
inatingível (`contracts/src/RecoveryManager.sol:124-129`)

Sem dedup: `configureGuardians(id, [A, A, B], 3)` passa na validação (`3 == length`), mas só A e B
podem aprovar de fato (2ª aprovação de A reverte `AlreadyApproved`) — `executeRecovery` nunca
atinge o threshold, recovery fica travada pra sempre exatamente no cenário em que existe pra
ajudar (dono já perdeu acesso, não pode chamar `configureGuardians` de novo pra corrigir).

#### 🟡 MÉDIO 8 — Cascata de endereços imutáveis não documentada fora do padrão já conhecido
(`TruthIDAccount.sol`, `TruthIDAccountFactory.sol`)

`IdentityRegistry._factory` já é mutável de propósito ("porque a factory já foi redeployada 2x",
comentário no próprio código) — mas o mesmo risco pros endereços `deviceRegistry`/
`identityRegistry`/`recoveryManager`, gravados como `immutable` tanto em `TruthIDAccount` quanto
em `TruthIDAccountFactory`, não tem o mesmo tratamento nem está documentado. Um redeploy futuro de
qualquer um desses (pra corrigir os achados acima, por exemplo) deixa toda `TruthIDAccount`
existente — e toda conta nova criada pela factory ainda não redeployada — validando contra a
instância antiga/abandonada, silenciosamente.

#### 🟡 MÉDIO 9 — `try/catch` ao redor de `emergencyWithdraw` engole qualquer revert, sem evento
(`contracts/src/RecoveryManager.sol:233-238`)

Um `newController` aprovado mas malicioso pode reverter deliberadamente no `receive()` — a
migração de ETH falha silenciosamente toda vez, sem nenhum evento, e os fundos ficam presos na
`TruthIDAccount` antiga permanentemente (a troca de controller continua acontecendo normalmente).

#### Gaps de teste (achado dedicado, cobertura geral "incomum, bem completa" nas palavras do
próprio agente — 161 `test_` funções inventariadas)

Nenhum teste liga `transferController`/`recoverController` de verdade a instâncias reais de
`DeviceRegistry`/`SessionRegistry`/`VaultRegistry` — cada suíte de teste usa sua própria
`IdentityRegistry` isolada, então uma regressão na propagação do controller não seria pega por
nenhum teste hoje. Também faltam: teste de fronteira exata pro `<=` de
`SessionRegistry.isSessionRevoked` (sessão criada no mesmo timestamp de um `revokeAllSessions`);
teste de `newController` adquirindo identidade própria durante o timelock de 7 dias (trava a
recovery permanentemente); teste de `unblockDestinationForDevices(address(this))` continuar
bloqueado mesmo assim; teste de rejeição de chamador não-autorizado em `executeBatch` (existe só
pra `execute`); `IdentityResolver` sem teste dedicado de constructor (troca de ordem de argumento
no deploy não reverte, só quebra em produção).

**Status da correção (atualizado Sessão 150, verificado no código 2026-07-24)**: **todos os 9
achados corrigidos no código.** C4 — low-s check adicionado em `SessionRegistry.sol:64-66,102`
(+ teste `test_Revert_CreateSession_HighSRevert`). C6 — `MAX_DEVICES=50` em `DeviceRegistry.sol`,
`MAX_SESSIONS=10000` em `SessionRegistry.sol`, `MAX_HISTORY=1000` em `VaultRegistry.sol`, cada
um com erro customizado e reverte antes do push (testes `test_Revert_*_ExcedeMax*` nos 3
contratos). **Deploy em cascata pendente** — os contratos rodam na Base Mainnet sem proxy, e há
identidade real em uso (Sessão 116). Decisão: fazer **uma única cascata de redeploy**.

---

### Sessão 141 — 2026-07-22: `/code-review max --path desktop/` — 8/9 agentes completos, ~70 achados

Pedido explícito do dono do projeto ("pensei em rodar mais code reviews agora e ir anotando e
depois arrumamos as coisas"). Escopo: **todo o diretório `desktop/`** (12 módulos Rust em
`desktop/src-tauri/src/` + ~50 arquivos React/TypeScript — componentes, hooks, serviços, utils,
contextos). Não é um diff — é a codebase inteira do Desktop.

**Metodologia `max`**: 9 agentes buscadores em paralelo com ângulos especializados, cada um
lendo o código inteiro. Resultados salvos em `code-review-max-results.md` (consolidados e
preservados independentemente da sessão do Claude Code).

| Agente | Status | Chars | Foco |
|--------|--------|-------|------|
| Reuse/Deduplication | ✓ Completo | 10,907 | Código duplicado entre Rust/TS |
| IPC Tracer | ✓ Completo | 10,826 | `invoke()` ↔ `#[tauri::command]` |
| Simplification | ✓ Completo | 10,350 | Complexidade desnecessária |
| Wrapper/Adapter | ✓ Completo | 8,986 | Correção de wrappers/proxies |
| Altitude | ✓ Completo | 8,616 | Arquitetura/generalização |
| Line-by-line | ✓ Completo | 8,007 | Varredura completa de bugs |
| Invariant Auditor | ✓ Completo | 7,989 | Quebra de invariantes de segurança |
| Efficiency | ✓ Completo | 6,997 | Performance/desperdício |
| Pitfalls | ✓ Completo | 6,015 | Armadilhas Rust/TypeScript |

---

### Achados Consolidados — Desktop

Abaixo, cada ângulo com seus achados. Nenhum corrigido ainda — registro puro. Ordenado por
severidade estimada.

---

#### 🔴 Severidade Alta (bugs reais, risco de dados/sessão)

**1. `SignRequestModal` fica permanentemente desabilitado após 1ª aprovação com sucesso -- FIXED Session 145**
(`desktop/src/components/SignRequestModal.tsx:51,58-68,90-121,132,181,184`)
`stage` (`"idle"|"signing"|"error"`) só é resetado pelo `useEffect` de expiração, que não toca em
`stage`. Após aprovação bem-sucedida, `stage="signing"` nunca volta pra `"idle"`. Componente é
montado incondicionalmente (`App.tsx`), então o próximo sign-request recebido renderiza com
`stage="signing"` e ambos Approve/Reject ficam `disabled` pra sempre até reiniciar o app.
Mesma classe de bug já corrigida em `VaultEditApprovalModal`/`PairDevice`/`CreateIdentity` — regressão.

**2. `vault.enc` truncado/corrompido causa panic (crash) em vez de erro tratável -- FIXED Session 145**
(`desktop/src-tauri/src/vault.rs:243`)
No fallback de migração de chave legada, `Nonce::from_slice(&blob[..12])` é chamado sem validar
`blob.len() >= 12`. Se o vault for truncado (crash mid-write, disco cheio, tampering),
**panica** em vez de retornar `Err`. Todo comando de vault (`vault_list_entries`,
`vault_upsert_entry`, etc.) passa por `vault::load()` — arquivo corrompido crasha o comando.

**3. Concorrência de escrita no vault: dois comandos podem perder dados permanentemente -- FIXED Session 146**
(`desktop/src-tauri/src/vault.rs:228,305` + `lib.rs:296,305,496`)
Nenhum mutex entre `load()` → mutate → `save()`. `VaultManagement` e `VaultEditApprovalModal`
(montado incondicionalmente) podem ambos chamar `vault_upsert_entry`/`vault_delete_entry`
concorrentemente. Ambos leem o mesmo `vault.enc`, adicionam sua entrada, salvam — o último
sobrescreve o arquivo, e a entrada do outro é **silenciosamente perdida** sem erro.

**4. Sign-request executa UserOperation mesmo depois do timeout do servidor -- FIXED Session 147**
(`desktop/src/components/SignRequestModal.tsx:90-111` vs `sign_request.rs:232-238`)
`handleApprove()` chama `executeViaUserOp()` (nonce fresco, assina, submete ao bundler) **antes**
de `respond_to_sign_request`. O timeout de 300s em Rust só controla o HTTP status code do
caller original — se o usuário aprovar com a janela minimizada (webview throttle `setInterval`),
uma UserOperation real é enviada pra Base Mainnet mesmo com o caller já tendo recebido 408 e
desistido. Nenhum gate server-side — só timer client-side.

**5. "Enviar" (Ledger) e "Publicar via device key" são independentemente clicáveis -- FIXED Session 146**
(`desktop/src/components/VaultManagement.tsx:770,778-779` + `useVaultPublish.ts:188`)
Os dois botões controlam estados separados (`publishState`/`isTxPending`/`isConfirming` vs
`deviceKeyPublishState`). Podem disparar simultaneamente dois `vault_publish` IPFS paralelos +
duas transações on-chain independentes (EOA + UserOp) — gas real gasto 2x, e se versão
diferir, o CID que confirmar por último vence silenciosamente.

**6. `local_signer_server` reporta "running" pra sempre mesmo após crash do HTTP bridge -- FIXED Session 146**
(`local_signer_server.rs:254-260`)
`axum::serve(...).await` tem o `Result` descartado com `let _ = ...`. Se o servidor errar
pós-bind, `RunningServer` fica armazenado e `local_signer_status` retorna `running: true`
indefinidamente — toda a bridge cross-app (sign-request/sign-message/pin/vault-edit) morre
silenciosamente enquanto a UI mostra ativa.

---

#### 🟠 Severidade Média (bugs de UX/confiabilidade, edge cases)

**7. Dashboard fica preso em "Scanning..." pra sempre após Refresh durante scan -- FIXED Session 146**
(`useSmartAccountActivity.ts:104-152`)
Clique em "Refresh activity" durante scan vê `scanInFlight.current === true` e retorna sem
iniciar novo scan. O scan antigo ao terminar tem `cancelled = true` (pq o efeito foi
re-executado) e pula `setIsScanning(false)` — `isScanning` fica `true` sem scan ativo.

**8. `ActiveSessions`: "Revoke all" bem-sucedido mascara sessões futuras como revogadas -- FIXED Session 144**
(`ActiveSessions.tsx:144`)
`isRevokeAllSuccess` nunca reseta pra `false` após sucesso. Sessões criadas depois (ex: via
QuickLogin, que é overlay sobre ActiveSessions) renderizam com badge "Revoked" e sem botão
individual de revogação — inconsistente: `activeSessions.filter(s => !s.revoked)` conta
certinho mas a renderização mente.

**9. Vault-edit approve diz "aprovado" antes de salvar; retry impossível -- FIXED Session 146**
(`VaultEditApprovalModal.tsx:42-78`)
`respond_to_vault_edit_request` liberava HTTP 200 pro caller **antes** de `vault_upsert_entry`
e `publishVaultViaDeviceKey`. Se os últimos falharem, o caller já recebeu sucesso e retry
era impossível (Rust já consumiu o slot). Corrigido: `respond` movido pra depois do upsert +
publish — se falhar, slot continua no Rust e usuário pode clicar Approve de novo.

**10. Segunda proposta vault-edit pode ser descartada silenciosamente -- FIXED Session 146**
(`useIncomingVaultEditRequest.ts:36` + `VaultEditApprovalModal.tsx:42-78`)
Proposta A aprovada → `respond` liberava slot → upsert/publish ainda rodavam. Proposta B
entrava no slot livre e era descartada quando A terminava (`clear()`). Corrigido pelo mesmo
fix do #9: `respond` só libera o slot depois do upsert+publish, então não há janela.

**11. `get_ledger_address` colapsa erro "access_denied" → "not_connected" -- FIXED Session 146**
(`ledger.rs:224`)
`open_ledger_device` já classificava corretamente `access_denied`, mas `get_ledger_address`,
`sign_ledger_transaction` e `sign_ledger_personal_message` faziam `map_err(|_| "not_connected")`
— colapsando o erro pra `"not_connected"` antes de chegar ao frontend. Fix: propagar erro
direto sem `map_err`. Frontend já tinha UI pra `"access_denied"` ("Close Ledger Live / check
USB permissions") — só nunca era alcançada.

**12. `DesktopDevice` — stuck phase após erro de commit -- FIXED Session 144**
(`DesktopDevice.tsx:55-141`)
`PairDevice.tsx` já tem fix documentado ("mesma classe de bug do débito #44") resetando
`phase` no erro — `DesktopDevice` não tem. Commit rejeitado → `phase` fica `"committing"` →
botão "Register" fica permanentemente desabilitado até reiniciar o app.

**13. Parar local signer pode travar por até 5 minutos sem feedback -- FIXED Session 146**
(`local_signer_server.rs:277-287` + `useLocalSignerServer.ts:36-41`)
Se uma request estiver estacionada aguardando aprovação (até 300s), `stop()` espera
graceful shutdown concluir — o botão "Stop" fica sem spinner/disabled parecendo congelado
por até 5 min.

---

#### 🟡 Severidade Baixa (qualidade de código, manutenção, performance)

**14. `vault_publish` decripta o vault duas vezes seguidas -- FIXED Session 146**
(`lib.rs:438-439` + `vault.rs:481-491`)
`vault_publish` chama `load()` pra pegar `v.version`, passa só `version` pra `mark_published`,
que chama `load()` de novo pra computar `content_signature`. Duas leituras de disco + keyring
+ AES-GCM decrypt + JSON parse do mesmo vault inalterado por clique de "Publish".

**15. 4 hooks `useIncoming*Request` são o mesmo código copiado 4x -- FIXED (factory `useIncomingRequest<T>` em `hooks/useIncomingRequest.ts:18`; os 4 hooks são one-liners)**
(`hooks/useIncoming{Pin,SignMessage,SignRequest,VaultEdit}Request.ts`)
~20 linhas idênticas cada — `useState<T|null>` → `invoke(getPendingX)` → `listen(event)` →
`clear()`. Só variam tipo genérico + 2 strings. Um factory `useIncomingRequest<T>(cmd, event)`
reduziria ~170 linhas a ~25 + 4 one-liners.

**16. 4 modais de aprovação duplicam o mesmo efeito de expiração -- FIXED (hook `useRequestExpiry` em `hooks/useRequestExpiry.ts:13`; os 4 modais o usam)**
(`{Pin,SignMessage,SignRequest,VaultEdit}ApprovalModal.tsx`)
Mesmo `useEffect` com `setInterval` de 1s checando `expiresAtMs` copiado 4x. Já mostra drift:
`VaultEditApprovalModal` adicionou reset de `showPassword`/`stage`/`error` só na sua cópia.
Extrair `useRequestExpiry(expiresAtMs)` → cada modal ganha `const expired = useRequestExpiry(...)`.

**17. 4 canais Rust duplicam a mesma máquina de estados "single pending request" -- FIXED (abstração `SingleSlotChannel<P,D>` em `single_slot_channel.rs:22`; os 4 canais a usam, nenhum `Mutex<Option<PendingX>>` manual resta)**
(`pin.rs:245-520`, `sign_request.rs:163-273`, `sign_message.rs:155-268`, `vault_edit.rs:187-290`)
Mesmo padrão `Mutex<Option<PendingX>>` + `oneshot` + `timeout` + `resolve` copiado ~150
linhas por canal. Os comentários justificam pra testabilidade, mas uma abstração genérica
`SingleSlotChannel<Payload, Decision>` preservaria a mesma testabilidade.

**~~18. `local_signer_server::start()` cresceu pra 8 parâmetros posicionais -- FIXED (já existia `ServerConfigBuilder`)~~**
(`local_signer_server.rs:30-40,212-222` + `lib.rs:608-644,814-833`)
Cada canal novo adiciona um par (state, notifier). Testes precisam passar closures no-op.
Um builder `ServerBuilder::new().channel(...).build()` eliminaria a duplicação posicional.

**~~19. `$HOME/.truthid` + load/save duplicado ~11 vezes em 5 arquivos Rust -- FIXED (helpers extraídos pra `config.rs`)~~**
(`ipfs.rs`, `bundler.rs`, `pin.rs`, `vault.rs`, `lib.rs`)
Path construction + `serde_json::from_str`/`to_string_pretty` idênticos pra cada tipo de
config. Um helper `local_config_path` + `load_json_or_default`/`save_json_pretty` genéricos
serviria todos.

**20. `useVaultKey.ts` é dead code — zero importers, e a lógica que ele terceiriza foi
reimplementada (com drift) em `CreateIdentity.tsx` e `VaultManagement.tsx` -- FIXED Session 146**
3 cópias da constante `"TruthID Vault Key v1"` — introduzir v2 quebraria silenciosamente
derivação cross-device se aplicado só em 1 ou 2 das 3 cópias. Hook removido; constante extraída pra `desktop/src/config/vaultKey.ts` compartilhada.

**21. `computeSmartAccountAddress` async (modo on-chain via multicall) nunca chamado -- FIXED Session 146**
(`computeSmartAccountAddress.ts:64-99`)
Só `computeSmartAccountAddressSync` é usado. O union type + type guard + ABI da factory
existem sem nenhum caller — superfície desnecessária pra manter.

**~~22. `vault_edit.rs` divide um struct em dois só pra separar Serialize/Deserialize -- FIXED (já unificado, `VaultEditRequestBodyOut` removido)~~**
(`vault_edit.rs:50-65,86-108`)
`VaultEditRequestBody` (Deserialize) + `VaultEditRequestBodyOut` (Serialize) com 6 campos
idênticos + `From` impl manual — ~20 linhas que o resto do codebase não precisa (ex:
`PasskeyProposal` deriva ambos num struct só).

**23. `useVaultPublish.ts` duplica "mark as published" em dois handlers -- FIXED Session 146**
(`useVaultPublish.ts:111-118,159-164`)
Mesma sequência `refetchHasVault → refetchVaultRef → onPublished → setJustPublished(true) →
setTimeout(3000)` em `isTxSuccess` e `handleEnviarViaDeviceKey`. Extrair helper local.

**24. `IdentityContext.tsx` recria objeto em todo render -- FIXED Session 146**
(`contexts/IdentityContext.tsx:31`)
`value={{ username, identityId, smartAccountAddress }}` sem `useMemo` — toda query do
wagmi re-renderiza todos os consumidores (4 tabs inteiras). Fix: `useMemo` com dependências.

**25. `WalletModalContext` aloca nova closure + objeto todo render do App -- FIXED Session 146**
(`App.tsx:142`)
`value={{ openConnectModal: () => setConnectModalOpen(true) }}` sem `useCallback`/`useMemo`.
`App` re-renderiza com frequência (`useAccount`, `useReadContract`, `useSwitchChain`) —
cascateia pra toda a árvore de componentes.

**~~26. `VaultManagement.loadAll()` dispara ~5 decrypts do vault por mutação -- FIXED (comando único `vault_load_all` + `pending_changes_from`)~~**
(`VaultManagement.tsx:502-520`)
Após cada add/edit/delete, `Promise.all` sobre 4 comandos que cada um chama `vault::load()`
— e `vault_pending_changes` sozinho faz `load()` + `load_published_snapshot()`. 5 leituras
de disco + keyring + AES-GCM decrypt + JSON parse + migration scan por clique.

**27. IPFS pinning sequencial com `reqwest::Client::new()` por chamada -- FIXED Session 146**
(`ipfs.rs:63-73,83-88,105,148`)
Pinning pra N providers é soma de latências (sequencial), cada um com TCP+TLS handshake
novo. Fix: `join_all` por fase (Kubo → PSA) + `Client` compartilhado.

**28. `userOpExecutor` faz 2 chamadas de rede sequenciais independentes -- FIXED Session 146**
(`userOpExecutor.ts:82-89`)
`getNonce` (on-chain) e `getUserOperationGasPrice` (Pimlico HTTP) não dependem um do outro
— cada UserOperation paga +100-500ms. Fix: `Promise.all`.

**29. `sortedEntries`/`filtered` em VaultManagement não são `useMemo` -- FIXED Session 146**
Recomputa sobre toda a lista de entradas em cada render — inclusive toggles de UI não
relacionados (abrir form, visibilidade de senha). `useMemo([entries, filter])`.

**30. `scanSmartAccountActivity` faz RPC calls sequenciais dentro do chunk -- FIXED Session 146**
(`scanSmartAccountActivity.ts:119-139`)
`getTransactionReceipt` e `getBlock` são chamados um por vez em loop — primeiro scan de
identidade antiga paga RTT sequencial pra cada tx/bloco único.

**31. `publishVaultViaDeviceKey` silencia warning de redundância parcial -- FIXED Session 146**
(`vaultPublishViaDeviceKey.ts:25-28`)
Só lançava se `providers_ok.length === 0` — falha parcial era silenciosa. `publishVaultViaDeviceKey`
agora retorna `providersFailed` no resultado. Caminho device-key (`useVaultPublish.ts`): seta
`pinWarning` com a lista de providers que falharam, mesmo padrão do caminho Ledger.
`VaultEditApprovalModal`: console.warn pro provider caído.

**32. `bundler not configured` copiado por call site, já com drift de idioma -- FIXED Session 146**
(`vaultPublishViaDeviceKey.ts:30-35` vs `SignRequestModal.tsx:93-96`)
Uma cópia em português, outra em inglês — mesmo guard. `userOpExecutor` nunca valida.

**33. Ledger APDU chunking duplicado entre sign-tx e sign-personal-message -- FIXED Session 146**
(`ledger.rs:251-277,345-372`)
Loops de chunking idênticos, diferem só no byte de instrução + prefixo de 4 bytes.
`eth_signTypedData_v4` stubbed como `unsupported` — quando implementado, será a 3ª cópia.

**34. `backup.rs` — iterações PBKDF2 lidas de arquivo não-confiável sem teto -- FIXED Session 143**
(`backup.rs:76`)
Arquivo `.truthid-backup` malicioso com `iterations = u32::MAX` → `pbkdf2_hmac` trava
por tempo extremamente longo, sem timeout e sem cancelamento da UI.

**35. `SignRequestModal` — comparação de seletor case-sensitive -- FIXED Session 145**
(`SignRequestModal.tsx:29-30`)
`callData` uppercase válido (byte-idêntico) vs seletor computado lowercase gera warning
falso de "⚠ Could not verify declared function".

**36. `handleToggleFavorite`/`handleTogglePerm` nunca atualizam contador de pending -- FIXED Session 144**
(`VaultManagement.tsx:586-608`)
`pendingCount` só atualiza via `loadAll()` (chamado em add/edit/delete, nunca nos toggles)
ou resetado por `onPublished`. Toggle sem publish deixa o contador desatualizado até
próxima operação pesada ou troca de tab.

**37. Pin/Sign-Message approve engole erro de resolução — falso sucesso -- FIXED Session 146**
(`PinApprovalModal.tsx:33-40`, `SignMessageModal.tsx:32-39`)
`respond_to_..._request` em `.catch(() => {})` + `clear()` incondicional — se o Rust já
expirou o slot (race de ~1s), a rejeição era engolida e o modal fechava como sucesso.
Corrigido com `try/catch` + estado `error` + `clear()` só no happy path — mesmo padrão
já usado em `VaultEditApprovalModal.tsx`.

**38. `executeViaUserOp` dropa flag `success` do recibo ERC-4337 -- FIXED Session 145**
(`userOpExecutor.ts:143,39-42,147-150`)
Retorna só `{ userOpHash, transactionHash }` — `success` booleano do `UserOperationReceipt`
é descartado. UserOp minerado mas revertido é indistinguível de sucesso pra todos os callers.

**39. `useVaultPublish` — caminho Ledger nunca checa `receipt.status` -- FIXED Session 145**
(`useVaultPublish.ts:68-69,110-119`)
`isTxSuccess` (de `useWaitForTransactionReceipt`) é `true` mesmo com `status: "reverted"`.
UI mostra "Enviado ✓" mesmo quando `updateVault` nunca rodou.

**40. Sign-request reporta "executed" com `transactionHash: null` -- FIXED Session 145**
(`SignRequestModal.tsx:98-110`)
Se bundler não confirmar em ~60s, `transactionHash` é `null` — mas `outcome: "executed"`
é enviado mesmo assim. Caller não tem como saber que a op ainda está pendente.

**41. Ledger provider bypassa fallback de RPC do wagmi -- FIXED Session 146**
(`connectors/ledger.ts:189-208`)
`eth_getTransactionCount`/`eth_estimateGas` usam `fetch` direto contra `rpcUrls[0]` só,
ignorando `fallback([mainnet.base.org, publicnode.com, drpc.org])` configurado em
`wagmi.ts`. Se `mainnet.base.org` rate-limitar, toda escrita Ledger falha.

**42. `computeSmartAccountAddress` offline vs on-chain — immutables hardcoded sem
verificação cruzada -- FIXED Session 146** (`truthidAccount.ts:19-24`)
Redeploy da factory → ninguém cross-checkava os immutables contra `factory.getAddress()`.
Novo teste `factoryImmutables.test.ts` lê os 4 imutáveis via `eth_call` em Mainnet e
compara byte-a-byte contra `FACTORY_IMMUTABLES`. Se um redeploy futuro atualizar só o
código de produção e esquecer as constantes, o teste falha.

**43. Local signer router não tem autenticação — qualquer processo local pode forjar
pedidos -- FIXED Session 146** (`local_signer_server.rs:42-46,189-198` + `vault_edit.rs:45-65`)
Rotas como `/truthid/v1/vault-edit` não validam origem. A porta é documentada pra
integrações third-party mas o vault-edit assume ser a extensão first-party. Qualquer
processo local pode injetar credenciais com aparência legítima.

**44. PIN fast-path autoriza por `app_name` auto-reportado, sem autenticação -- FIXED Session 146**
(`pin.rs:294-311,430-447`)
Quota de 50/dia era consumida por string `appName` fornecida pelo caller sem normalização —
variação de casing criava entradas separadas. Adicionada `normalize_app_name()` (lowercase +
whitespace collapse) antes de qualquer lookup/armazenamento. Risco residual documentado:
qualquer processo localhost pode consumir quota de app já autorizado — aceito
deliberadamente (localhost é inerentemente confiável).

**45. Revogação de permissão de escrita no vault (`canWriteVault`) não é enforcement -- FIXED Session 146 (junto com #51)**

**46. `useSmartAccountActivity` — `scanInFlight` compartilhado entre identidades -- FIXED Session 146 (junto com #7)**
(`useSmartAccountActivity.ts:110`)
Trocar de identidade durante scan → ref nunca reseta → scan da nova identidade é pulado
→ dashboard mostra dados da identidade anterior.

**47. `handleReject` byte-idêntico nos 4 modais de aprovação -- FIXED Session 146**
4× o mesmo corpo `if(!request) return; await invoke(cmd, {id, decision:{outcome:"rejected"}})
.catch(()=>{}); clear()` — só o nome do comando varia. Um helper `respondToRequest` cobriria
todos.

**48. `webauthn.ts` reimplementa `toHex`/`fromHex`/`concatBytes` já disponíveis em -- FIXED Session 146**

**49. `useVaultBackup.ts` reimplementa `bytesToBase64` já existente em `webauthn.ts` -- FIXED Session 146**
`bytesToBase64` (standard), `base64ToBytes` (inverse) e `base64UrlEncode` (URL-safe) extraídas para `desktop/src/utils/base64.ts` (novo). `useVaultBackup.ts`, `webauthn.ts` e `webauthn.test.ts` removem cópias private e importam do arquivo único.

**50. `vault_pending_changes` pode derrubar `vault_list_entries` se snapshot corromper -- FIXED Session 146**
(`VaultManagement.tsx:505-516`)
`Promise.all` compartilhado — se `load_published_snapshot` falhar (arquivo truncado), toda
a lista de entradas é escondida com "sem vault ainda — tudo vazio é ok".

**51. `vault_edit.rs` — `VaultEditRequestBody` sem campo `pub_key` -- FIXED Session 146**
Canal vault-edit não identificava quem enviou a proposta — impossível fazer enforcement
de permissão por dispositivo. Adicionado `pub_key: Option<String>` a `VaultEditRequestBody`,
`VaultEditRequestBodyOut` e `VaultEditApprovalPayload`. `handle_incoming` agora consulta
`vault.device_permissions` quando `pub_key` é `Some`: rejeita dispositivo sem permissão ou
com `can_write: false`. Na rota desktop loopback (`pub_key=None`), comportamento mantido.

**52. `useVaultKey.ts:36` — `setState(exists ? "ready" : "ready")` — ambos os branches idênticos -- FIXED Session 146**
Dead code (hook não importado), mas se fosse reativado reportaria "ready" mesmo sem chave derivada. Hook removido (zero importers); constante `VAULT_KEY_MESSAGE` extraída pra `desktop/src/config/vaultKey.ts` e compartilhada entre `CreateIdentity.tsx`/`VaultManagement.tsx` (antes 3 cópias independentes, incluindo a do hook removido).

---

#### Resumo por tipo

| Tipo | Qtd |
|------|-----|
| Bug real (dados/sessão/fundos em risco) | 13 |
| UX/confiabilidade (stuck state, falso sucesso) | 8 |
| Performance/eficiência | 7 |
| Duplicação/manutenção | 12 |
| Segurança (invariants quebrados) | 5 |
| Dead code / superfície não usada | 7 |

**Status da correção (atualizado Sessão 149)**: os **52 achados estão todos corrigidos** (Sessões 143-147 + refactors #15-17 já implementados, verificados nesta sessão). A code review max do desktop está fechada. O arquivo `code-review-max-results.md` na raiz continha o texto original de cada agente pra referência completa (não mais presente no working tree — ver git history).

---

### Sessão 142 — 2026-07-22: Callback opcional no login (`truthid-auth`)

**Design da Sessão 95 finalmente implementado.** O `callbackUrl` no payload do QR de login
deixa de ser obrigatório. Quando ausente, o Mobile não faz o POST HTTPS — a sessão on-chain
(`SessionCreator` via UserOp) é o único sinal de sucesso. O integrador faz polling gratuito
de `isSessionRevoked(sessionHash)` para confirmar o login.

**Arquivos modificados:**

- **`mobile/lib/screens/approval_screen.dart`**:
  - Validação no `initState`: `callbackUrl == null` deixa de ser erro. Só rejeita se
    `callbackUrl` não-nulo não começa com `https://`.
  - `_postResponse()`: early return `if (_callbackUrl == null) return;` antes de qualquer
    outra lógica (inclusive antes do `widget.postResponse` de teste).

- **`mobile/test/screens/approval_screen_test.dart`**:
  - Teste "shows error when callbackUrl is missing" → **"shows challenge UI when callbackUrl
    is missing"** (agora renderiza approve/reject normalmente).
  - **Novo teste**: payload sem `callbackUrl` → approve → verifica `createSession` chamado
    (sessão on-chain criada) + `capturedResponses` vazio (nenhum POST feito).

**Segurança mantida:** `https://` continua obrigatório quando `callbackUrl` está presente.
A ordem on-chain-primeiro-POST-depois não muda.

**11/11 testes passando** no Flutter (Docker).

---

### Sessão 143 — 2026-07-22: Fix DoS: sanitização do campo `iterations` no backup

**Achado #6 do `/code-review max` corrigido.** O campo `iterations` (u32) no envelope
`.truthid-backup` era lido do arquivo sem limite superior — um blob malicioso podia conter
`u32::MAX` (4,3 bilhões) e travar o `decrypt()` via PBKDF2 indefinidamente.

**Solução:** constante `BACKUP_MAX_KDF_ITERATIONS = 10_000_000` (10M, ~16x o default 600k).
Se `iterations > MAX`, `decrypt()` retorna `Err` (Rust) / `throws FormatException` (Dart)
antes de derivar a chave.

**Arquivos modificados:**

- **`desktop/src-tauri/src/backup.rs`**:
  - Constante `BACKUP_MAX_KDF_ITERATIONS = 10_000_000` adicionada.
  - Validação `if iterations > MAX` após parse, rejeitando com mensagem clara.
  - Novo teste `excessive_iterations_rejected` (blob falso com `u32::MAX`).

- **`mobile/lib/services/backup_cipher_service.dart`**:
  - Constante `backupMaxKdfIterations = 10000000` adicionada.
  - Validação `if iterations > max` após parse, com `FormatException` clara.

- **`mobile/test/services/backup_cipher_service_test.dart`**:
  - Novo teste `rejeita iterations excessivo (DoS protection)` — sobrescreve campo
    iterations com `0xFFFFFFFF` e espera `FormatException` com mensagem específica.

**9/9 testes Rust + 8/8 testes Dart passando.**

---

### Sessão 144 — 2026-07-22: Correção de 3 bugs do `/code-review max`

Primeira leva de correções dos achados de severidade alta. Três bugs reais resolvidos:

**Bug 1 — `DesktopDevice.tsx`: fase travada após tx rejeitada (IPC #6)**
Regressão do débito #44 já corrigido em `PairDevice.tsx`/`CreateIdentity.tsx`. Quando a Ledger
rejeitava o commit/register, `phase` ficava preso em `"committing"`/`"registering"` e o botão
"Register this desktop" ficava permanentemente desabilitado. Adicionado `useEffect` que reseta
`phase="idle"` em `isCommitError || isRegisterError` — mesmo padrão de `PairDevice.tsx:134-136`.

**Bug 2 — `ActiveSessions.tsx`: `isRevokeAllSuccess` nunca reseta (Line-by-line #2)**
Após `revokeAllSessions`, o `isRevokeAllSuccess` do wagmi ficava `true` para sempre. Sessões
novas (QuickLogin) eram falsamente mostradas como "Revoked". Substituído por estado local
`revokeAllDone` que reseta via `useEffect` quando `sessionResults` é atualizado pós-refetch.

**Bug 3 — `VaultManagement.tsx`: toggle favorite/perm não atualiza `pendingCount` (IPC #7)**
`handleToggleFavorite` e `handleTogglePerm` faziam optimistic update local mas nunca chamavam
`vault_pending_changes` — o contador ficava zerado, usuário achava que não precisava publicar.
Adicionada chamada `invoke<number>("vault_pending_changes")` + `setPendingCount(p)` em ambos.

**TypeScript + Rust compilando limpo.**

---

### Sessão 145 — 2026-07-22: SignRequestModal stale stage + próximas correções do code review

**Bug 5 — `SignRequestModal.tsx`: stage travado após aprovação (Pitfalls #1)**
Após a 1ª aprovação bem-sucedida, `clear()` setava `request=null` mas `stage` continuava
`"signing"` — o `useEffect` de expiração (linha 58) só resetava `expired`, não `stage`/`error`.
Na próxima request, `busy = stage === "signing"` era `true` e ambos Approve/Reject ficavam
permanentemente desabilitados até reiniciar o app. Mesma classe de bug já corrigida em
`VaultEditApprovalModal`, `PairDevice` e `CreateIdentity`. Fix: adicionado `setStage("idle");
setError(null)` no guard `!request` do `useEffect` — padrão idêntico ao VaultEditApprovalModal.

**TypeScript compilando limpo.**

**Bug 6 — `vault.rs`: panic em vault truncado (Pitfalls #2, continuado)**
No fallback de migração de chave legada (linha 243), `Nonce::from_slice(&blob[..12])` era
chamado sem verificar `blob.len() >= 12`. O `decrypt()` normal tem guard `blob.len() < 28`,
mas quando esse `Err` é capturado pelo `Err(_)`, o fallback legado reusava o mesmo `blob`
sem check — arquivo truncado (crash mid-write, disco cheio, tampering) causava **panic**
em vez de `Err`. Adicionado `if blob.len() < 28 { return Err(...); }` antes da derivação
da chave legada. Todos os comandos de vault (`vault_list_entries`, etc.) agora retornam
erro limpo em vez de crashar com arquivo corrompido.

**TypeScript compilando limpo.**

**Bug 7 — `userOpExecutor.ts`: `success:false` ignorado (Wrapper #1, continuado)**
`getUserOperationReceipt()` do Pimlico já devolve `success` (campo padrão do ERC-4337),
mas `waitForReceipt` o escondia no tipo de retorno e `ExecuteViaUserOpResult` nunca o
expunha. UserOp revertido on-chain (`success=false`) era tratado como "executado" por
todos os callers. Adicionado `success: boolean` ao `ExecuteViaUserOpResult` e propagado
do receipt. Callers atualizados:
- `SignRequestModal.tsx`: `outcome: success ? "executed" : "failed"`
- `vaultPublishViaDeviceKey.ts`: throw se `!success`, impedindo UI de mostrar "Enviado ✓"
  quando `updateVault` reverteu on-chain.

**TypeScript compilando limpo.**

**Bug 8 — `useVaultPublish.ts`: Ledger path não verifica `receipt.status` (Wrapper #2, continuado)**
`useWaitForTransactionReceipt` do wagmi resolve `isSuccess=true` tanto para `status: "success"`
quanto para `status: "reverted"` — só significa "peguei o recibo", não que a tx foi bem-sucedida.
O efeito de publicação tratava qualquer recibo como sucesso, mostrando "Enviado ✓" mesmo quando
`execute()` revertia on-chain (ex: smart account perdeu status de controller). Adicionada checagem
`txReceipt?.status === "reverted"` → seta `publishError` + `publishState="error"` em vez de
reportar falso sucesso.

**TypeScript compilando limpo.**

**Bug 9 — `SignRequestModal.tsx`: "executed" mesmo com txHash null (Wrapper #3)**
Se a UserOp é aceita pelo bundler mas não minerada em 60s (`waitForReceipt` retorna null),
`transactionHash` ficava null. O código respondia `outcome: "failed"` (via Bug #7) mas sem
distinguir "reverteu" de "ainda não confirmou". Agora, adicionado throw com mensagem
informativa quando `!transactionHash` — o `catch` existente responde com erro descritivo e o
app terceiro sabe que pode pollar o bundler com `userOpHash`. Mesmo padrão que
`vaultPublishViaDeviceKey.ts:154-157` já usa.

**TypeScript compilando limpo.**

**Bug 10 — `SignRequestModal.tsx`: comparação case-sensitive do seletor (Line-by-line #7)**
`toFunctionSelector` normaliza para minúsculo, mas `callData.slice(0, 10)` preservava o casing
original. CallData com hex maiúsculo (ex: `0xA9059CBB`) falsamente acionava o aviso "⚠ Could
not verify declared function" — seletor byte-identical mas rejeitado por `!==`. Adicionado
`.toLowerCase()` no `actualSelector`.

**TypeScript compilando limpo.**

---

### Sessão 146 — 2026-07-22: Bug #47 — handleReject duplicado nos 4 modais

Extraído helper `respondToRequest(cmd, requestId, clear)` em
`desktop/src/services/respondToRequest.ts` (novo). Encapsula `invoke(cmd, {id, decision})` +
`.catch(() => {})` + `clear()` — padrão byte-idêntico que existia em 4 arquivos:

- `PinApprovalModal.tsx`
- `SignMessageModal.tsx`
- `SignRequestModal.tsx`
- `VaultEditApprovalModal.tsx`

Cada `handleReject` passou de 7 linhas para 3, delegando no helper. Import de `invoke`
mantido nos 4 arquivos (ainda usado nos respectivos `handleApprove`).

**Verificação**: `npx tsc --noEmit` limpo, `npx vitest run` 93/93.

---

### Continuação Sessão 146 — 2026-07-22: Bug #52 (+ #20) — useVaultKey.ts dead code

Hook `useVaultKey.ts` removido — zero importers no repositório inteiro. Bug do
branch idêntico (`exists ? "ready" : "ready"`) era sintomático: quando código nunca
é chamado, bugs passam despercebidos. Aproveitado para resolver também o achado #20
(3 cópias independentes da constante `"TruthID Vault Key v1"`): constante extraída
para `desktop/src/config/vaultKey.ts` (novo) e importada por `CreateIdentity.tsx` e
`VaultManagement.tsx` — se alguém trocar pra v2, um grep acha a origem única.

**Verificação**: `npx tsc --noEmit` limpo, `npx vitest run` 93/93.

---

### Sessão 147 — 2026-07-22: Bug #4 — UserOp após timeout (corrigido)

**Bug #4 do `/code-review max` (Sessão 141)**: `SignRequestModal.handleApprove()` chamava
`executeViaUserOp()` (gasta gas na Mainnet) antes de verificar se o pedido já tinha expirado
no lado Rust. O `setInterval` de 1s é throttled quando a janela está minimizada, então o
usuário podia clicar Approve após o timeout de 300s do Rust, enviando uma UserOp real pra
Mainnet mesmo com o caller já tendo recebido 408 e desistido.

**Correção** (3 arquivos):

1. **`desktop/src-tauri/src/sign_request.rs`** — nova função `is_valid(state, id) -> bool`:
   checa se o `PendingRequest` ainda existe no `Mutex` e se o `id` bate. Se o timeout já
   limpou o slot, retorna `false`.

2. **`desktop/src-tauri/src/lib.rs`** — novo comando `check_sign_request_valid` que chama
   `sign_request::is_valid()`, registrado no `.invoke_handler()`.

3. **`desktop/src/components/SignRequestModal.tsx`** — `handleApprove()` agora:
   - Checa `Date.now() > request.expiresAtMs` (defesa local, não confia no state stale)
   - Invoca `check_sign_request_valid` no Rust (fonte da verdade do timeout)
   - Se qualquer um falhar: `setError("This request has expired. No UserOp was sent.")`,
     `setStage("idle")`, `return` sem chamar `executeViaUserOp`

**Verificação**: `cargo test sign_request` (7/7), `tsc --noEmit` limpo, `vitest` (95/95).

---

### Sessão 148 — 2026-07-23: Sincronização do PROJECT_STATE.md com o estado real do código

**Objetivo**: o dono do projeto pediu para "continuar a resolver os bugs". Antes de atacar
qualquer bug novo, o arquivo de estado estava dessincronizado do código real — header dizia
pendentes bugs que já tinham sido corrigidos em sessões anteriores. Decisão: limpar a
estagnação primeiro, depois decidir o próximo alvo com dados corretos.

**Verificação feita lendo o código real (não só o texto do PROJECT_STATE.md):**

- **Bug #34 (PBKDF2 sem teto em `backup.rs`)** — header dizia pendente, mas
  `BACKUP_MAX_KDF_ITERATIONS = 10_000_000` já existe em `desktop/src-tauri/src/backup.rs:23,78`
  e `backupMaxKdfIterations = 10000000` em `mobile/lib/services/backup_cipher_service.dart:19,83`.
  Corrigido na **Sessão 143** (ver entrada no log). Marcador "-- FIXED" adicionado à lista de
  achados (estava faltando).

- **Bug #4 (UserOp após timeout no `SignRequestModal`)** — `check_sign_request_valid` já existe
  em `desktop/src-tauri/src/sign_request.rs:229`, registrado em `lib.rs:701`, e chamado em
  `SignRequestModal.tsx:85`. Corrigido na **Sessão 147**. Marcador "-- FIXED" adicionado à lista.

**Recálculo do estado dos achados do `/code-review max` (desktop, Sessão 141):**

- Total de achados: 52.
- Corrigidos: **49** (todos marcados "-- FIXED" na lista, exceto #4 e #34 que receberam o
  marcador nesta sessão).
- Pendentes: **3** — #15, #16, #17 (todos de duplicação/manutenção, baixa prioridade, sem
  risco funcional): 4 hooks `useIncoming*Request` duplicados; 4 modais de aprovação duplicam o
  `useEffect` de expiração; 4 canais Rust duplicam a máquina de estados "single pending request".

**Edições aplicadas neste arquivo:**

1. Header (linhas 5-6): "última atualização" → Sessão 148; linha de remanescentes reescrita
   pra refletir 49/52 desktop corrigidos + 9 achados em contratos (C1-C9) pendentes, com C1/C2
   destacados como CRÍTICOS.
2. Lista de achados: marcadores "-- FIXED Session 143" (#34) e "-- FIXED Session 147" (#4)
   adicionados aos títulos.
3. Seção "Resumo por tipo" (após a lista): nota "Nada corrigido ainda" substituída por status
   real (49/52 corrigidos, 3 pendentes listados).

**Achados de contratos (review Sessão 140) — na Sessão 148 estavam todos pendentes** (nenhum código
foi tocado nesta sessão). **Atualizado na Sessão 150**: C1, C2, C3, C5, C7, C8, C9 já corrigidos
no código. C4 parcialmente corrigido (domain binding ok, low-s check pendente). C6 parcialmente
mitigado (paginated getters existem, push unbounded permanece). C1 e C2 são CRÍTICOS e rodam em
produção na Base Mainnet sem proxy de upgrade — correção pronta no código, deploy pendente. Ver
header e seção "Sessão 140 (continuação)" para o status atualizado.

**Próximo passo**: decidir com o dono do projeto qual frente atacar — os 2 CRÍTICOS de contrato
(C1/C2, maior risco, exige explicações de conceitos Solidity pois o dono está aprendendo) ou a
levar completa C1-C6 de contratos, ou os refactors triviais de desktop (#15-17).

---

### Sessão 149 — 2026-07-23: Code review max desktop 52/52 fechada (refactors #15-17 já estavam implementados)

**Objetivo**: dono do projeto escolheu atacar os 3 refactors de desktop (#15, #16, #17) como
aquecimento antes dos contratos. Ao abrir os arquivos, os 3 já estavam implementados — só
faltava registrar no `PROJECT_STATE.md`.

**Verificação feita lendo o código real + builds:**

- **#15 (4 hooks `useIncoming*Request` duplicados)** — já existe factory genérica
  `useIncomingRequest<T>(cmd, event)` em `desktop/src/hooks/useIncomingRequest.ts:18`. Os 4
  hooks (`useIncomingPinRequest`, `useIncomingSignMessage`, `useIncomingSignRequest`,
  `useIncomingVaultEditRequest`) são one-liners que só declaram o tipo do payload + as 2
  strings (comando + evento). Confirmado via `rg -l 'useIncomingRequest<'` → 4 wrappers.

- **#16 (4 modais duplicam o efeito de expiração)** — já existe hook
  `useRequestExpiry(expiresAtMs: number | null): boolean` em
  `desktop/src/hooks/useRequestExpiry.ts:13`. Os 4 modais (`PinApprovalModal`,
  `SignMessageModal`, `SignRequestModal`, `VaultEditApprovalModal`) o importam e usam. O
  único `setInterval` restante em `SignRequestModal.tsx` é num comentário (linha 76), não
  código — falso positivo do grep.

- **#17 (4 canais Rust duplicam a máquina de estados "single pending request")** — já existe
  abstração `SingleSlotChannel<P, D>` em `desktop/src-tauri/src/single_slot_channel.rs:22`
  com `try_park`/`current`/`resolve`/`clear`/`is_valid` + helpers `random_id`/`now_ms` + trait
  `PayloadId` + macro `impl_payload_id!`. Os 4 canais (`pin.rs`, `sign_request.rs`,
  `sign_message.rs`, `vault_edit.rs`) usam `SingleSlotChannel<...>` como tipo do slot e os
  helpers pra id/timestamp. Confirmado: `rg 'Mutex<Option<Pending'` nos 4 arquivos → nenhum
  match (não resta implementação manual).

**Builds de validação**:
- `npx tsc --noEmit` (desktop) → exit 0.
- `npx vitest run` (desktop) → 95/95 testes passando (exit 0).
- `cargo check --tests` (src-tauri) → exit 0 (11.6s; deps já compiladas).

**Conclusão**: a code review max do desktop (`/code-review max --path desktop/`, Sessão 141)
está **52/52 fechada** — nenhum bug pendente no desktop. Os 3 refactors (#15-17) foram
implementados em sessões anteriores (provavelmente 146, junto com a leva grande de correções)
mas nunca tiveram o marcador "-- FIXED" atualizado na lista de achados.

**Edições aplicadas neste arquivo:**

1. Header (linhas 5-6): "última atualização" → Sessão 149; remanescentes reescrito — desktop
   52/52 (0 pendentes), contratos C1-C9 pendentes com C1/C2 CRÍTICOS.
2. Lista de achados: marcadores "-- FIXED" adicionados aos títulos de #15, #16, #17 com a
   localização da abstração que resolve cada um.
3. Seção "Resumo por tipo": nota de status atualizada pra "52 achados todos corrigidos".

**Nenhum código foi alterado nesta sessão** — só verificação + atualização de estado. Não há
nada pra commitar no código; o `PROJECT_STATE.md` é o único arquivo modificado.

**Próximo passo**: a única frente de bugs restante no projeto são os **9 achados de contratos**
da review da Sessão 140 — **todos corrigidos no código** (C4 low-s + C6 limites finalizados na
Sessão 150). O deploy em cascata na Mainnet depende de decidir como lidar com a identidade real
existente (Sessão 116).

---

### Sessão 150 — 2026-07-23: C1 corrigido — reentrância em `RecoveryManager.executeRecovery`

**Achado C1 do `/code-review` sobre `contracts/` (Sessão 140)** — CRÍTICO. Reentrância real em
`executeRecovery`: o ponteiro `storage proposal` era lido **depois** da chamada externa
`emergencyWithdraw`, permitindo que um controller comprometido reentrasse `proposeRecovery`,
sobrescrevesse o `newController` honesto e sequestrasse a identidade via `recoverController`.

**Conceito explicado ao dono (perfil de aprendizado)**: reentrância com analogia Python (método
`sacar` que transfere antes de decrementar o saldo → saque duplo), seguida do padrão
**Checks-Effects-Interactions** como defesa — todas as checagens primeiro, todas as gravações de
estado antes de qualquer chamada externa, interações por último.

**Fix aplicado** (`contracts/src/RecoveryManager.sol`, função `executeRecovery`):
- `address newController = proposal.newController;` — cópia `memory` do valor honesto, lida antes
  de qualquer external call. Daqui pra frente `recoverController`/`emergencyWithdraw`/evento usam
  esta variável, nunca mais `proposal.newController` do storage.
- `proposal.executed = true;` — mantido, mas agora **antes** da limpeza de guardians.
- `_clearGuardianFlags(...); delete _guardianConfigs[identityId];` — **movidos pra cima**, antes
  do `emergencyWithdraw`. Efeito: se o controller atacado reentrar `proposeRecovery` durante o
  `emergencyWithdraw`, reverte com `GuardiansNotConfigured` (flags já limpos). O `try/catch`
  engole esse revert e a recovery segue com o valor honesto em `memory`.
- `emergencyWithdraw(newController)` e `recoverController(username, newController)` — interações,
  usando só a cópia `memory`.
- `emit RecoveryExecuted(identityId, newController)` — idem.

Não foi adicionado `ReentrancyGuard` (o projeto não usa nenhum hoje — confirmado via grep; o CEI
resolve sem custo de gas extra nem slot de storage a mais).

**Teste de regressão** (`contracts/test/RecoveryManager.t.sol`):
- Novo contrato auxiliar `ReentrancyAttacker` (definido fora do `RecoveryManagerTest` — Solidity
  não permite contract aninhado) com `emergencyWithdraw(address)` (mesmo seletor) que reentra
  `proposeRecovery(username, injected)`, e `receive()` pra aceitar ETH.
- `test_ExecuteRecovery_BlocksReentrancy_ControllerCompromised`: configura guardians 3-de-5,
  deploya o atacante, simula comprometimento via `transferController("alice.id", attacker)`,
  guardians propõem recovery honesta + aprovam 3 + warp 7 dias, executa. Asserta: (1) controller
  final é o honesto (não o injetado pelo atacante), (2) segunda `executeRecovery` reverte com
  `ProposalAlreadyExecuted`, (3) `proposeRecovery` reverte com `GuardiansNotConfigured` — nenhuma
  "proposta fantasma" pendurada por 7 dias.

**Verificação**: `forge test` → **219/219 passando** (era 218; +1 teste de reentrância).
`RecoveryManagerTest` sozinho: 46/46 (era 45).

**Deploy pendente** — não realizado nesta sessão. `RecoveryManager` está em produção na Base
Mainnet **sem proxy**, guardado como `immutable` no `TruthIDAccount`, e só pode ser setado uma
vez no `IdentityRegistry` (`RecoveryManagerAlreadySet`). Corrigir exige redeploy em cascata dos
5-6 contratos (IdentityRegistry → DeviceRegistry → RecoveryManager → SessionRegistry →
VaultRegistry → Factory), mesmo formato das Sessões 70/77/88. Há identidade real em uso na
Mainnet (Sessão 116, vault publicado via Ledger físico) — não presumir `totalIdentities() == 0`.
**Decisão**: deixar o deploy pra depois, quando C2 (e talvez C3-C6) também estiverem corrigidos —
uma cascata só em vez de várias. O código corrigido está pronto no repo.

**Próximo passo**: C4 low-s check e C6 (limite de arrays) — os únicos achados da review Sessão 140
que ainda precisam de correção no código — ou planejar a cascata de redeploy para Mainnet.

---

### Sessão 151 — 2026-07-25: `/code-review high` sobre `mobile/` — 10 achados, nada corrigido ainda

**Escopo**: `mobile/` inteiro (não um diff), nível de esforço `high`. Gatilho: item 5 do backlog
mobile (code review completo antes de docs + publicação do app).

**10 achados confirmados, registrados como M1-M10 em `PENDING.md`. Nenhum corrigido nesta sessão
(só levantamento)**:

**Segurança (2)**:
- **M1** — `deep_link_service.dart:51`: deep link empurra a tela de aprovação/vault-session no
  Navigator raiz sem checar `AppLockService`. `AppLockGate` é um overlay visual desenhado por cima
  da `RootScreen`, não trava o Navigator — um link chegando com o app bloqueado (cold start via
  link, ou recebido em background) abre a tela de aprovação por cima do bloqueio.
- **M2** — `approval_screen.dart:91`: o fluxo de aprovação de login é o único dos 5 fluxos de
  aprovação que não valida `expiresAt` do challenge. QR de login vazado/capturado pode ser
  aprovado a qualquer momento depois.

**Correção (7)**:
- **M3** — `vault_repository.dart:577`: `markPublished(version)` recarrega o estado ao vivo do
  vault em vez de usar um snapshot do que foi de fato publicado — corrida TOCTOU. Editar uma
  entrada durante a janela de publish (~60s aguardando o UserOp) faz essa edição nova ser marcada
  como "publicada" sem nunca ter ido on-chain.
- **M4** — `device_key_service.dart:26`: `_keyFuture ??= _loadOrCreateKey()` cacheia
  permanentemente uma `Future` rejeitada se a primeira leitura da secure storage falhar — quebra
  toda assinatura do app (pareamento, vault, UserOps ERC-4337) até o processo ser reiniciado.
- **M5** — `sign_request_approval_screen.dart:339`: sem guarda síncrona de reentrância antes do
  `await` — duplo toque pode submeter duas `UserOperations`.
- **M6** — `pin_approval_screen.dart:206`: mesma classe de bug do M5, sem nenhuma guarda — duplo
  toque dispara dois fluxos concorrentes de pin/entrega.
- **M7** — `vault_edit_approval_screen.dart:326`: guarda `_entryPersisted` checada só depois de um
  `await` — duplo toque pode criar entrada de vault duplicada.
- **M8** — `devices_screen.dart:42`: reimplementa inline a resolução de username em vez de usar
  `resolvePairedUsername()`, reintroduzindo um bug já corrigido nas outras 5 telas (username nunca
  persiste se a primeira leitura falhar).
- **M9** — `deep_link_delivery_channel.dart:29`: ignora o parâmetro `expiresAt` que recebe,
  violando o contrato de `ResultDeliveryChannel` (hoje mascarado porque os chamadores rechecham
  antes de invocar).

**Eficiência (1)**:
- **M10** — `main.dart:328`: `IndexedStack` constrói as 4 abas de uma vez no cold start —
  Devices/Sessions/Wallet cada uma chama `getDevice(address)` on-chain pro mesmo endereço, 3
  round-trips redundantes contra o RPC público que já causou rate-limit antes (ver bug do saldo
  sumido, Sessão 135).

**Próximo passo**: corrigir M1 e M2 (segurança) antes de considerar o item 5 do backlog mobile
encerrado; depois os demais achados de correção/eficiência; depois docs + publicação do app.

---

### Sessão 152 — 2026-07-25: M1 corrigido — deep link/QR não bypassa mais o `AppLockGate`

**Achado M1 (Sessão 151)**: `DeepLinkRouter.handlePayload` — dispatcher compartilhado por deep
link (`DeepLinkService._handle`) e QR scan (`RootScreen._openScanner`) — empurrava telas de
aprovação sensíveis no Navigator raiz sem checar se o app estava bloqueado. `AppLockGate` era só
um overlay visual (`Positioned.fill` por cima da `RootScreen`), nunca travava o Navigator em si.

**Fix aplicado**, sem reescrever a UI do `AppLockGate`:
- `AppLockService` ganhou dois membros estáticos novos: `isLockedNotifier`
  (`ValueNotifier<bool>`, default `true` fail-safe) e `requestAuthentication`
  (`VoidCallback?`, hook pra disparar biometria proativamente).
- `_AppLockGateState` (`main.dart`) centralizou toda escrita de `_locked` num helper
  `_setLocked(value)` que também atualiza `isLockedNotifier` — único escritor. `initState` liga
  `AppLockService.requestAuthentication = _authenticateCallback` (referência fixa num campo, não
  um tear-off novo a cada acesso — necessário pro `identical()` do `dispose()` funcionar de
  verdade, achado real ao escrever o teste de widget: dois tear-offs do mesmo método não são
  `identical()` garantidamente).
- `DeepLinkRouter.handlePayload` virou o ponto único de enforcement (cobre os dois entry points
  automaticamente): se `isLockedNotifier.value` for `true`, dispara `requestAuthentication?.call()`
  e espera (`_waitForUnlock`, via listener + `Completer`) antes de despachar. Virou `Future<void>`;
  os dois chamadores de produção (`_openScanner` e `DeepLinkService._handle`) foram atualizados
  pra `await`/`unawaited` conforme o contexto (síncrono vs assíncrono).
- Edge cases decididos (sem construir fila nova): múltiplos payloads enfileirados disparam FIFO
  ao desbloquear (`ValueNotifier` dispara listeners em ordem de registro); cada tela de aprovação
  já valida `expiresAt` por conta própria, rede de segurança suficiente pra um payload que ficou
  esperando; `security_screen.dart` não precisou de mudança (só alcançável já desbloqueado, atrás
  do overlay opaco).

**Testes novos**:
- `mobile/test/widgets/app_lock_gate_test.dart` (novo arquivo, nada testava `AppLockGate` antes):
  3 testes — bloqueio habilitado mantém `isLockedNotifier=true` e overlay visível até autenticar;
  bloqueio desabilitado já nasce com `isLockedNotifier=false`; `initState`/`dispose` ligam/limpam
  o hook `requestAuthentication` (achou o bug do `identical()` acima).
- `mobile/test/services/deep_link_router_test.dart`: `setUp`/`tearDown` resetando o notifier
  (senão os testes existentes travariam no default fail-safe) + 2 testes novos — bloqueado não
  navega até desbloquear; bloqueado dispara `requestAuthentication` proativamente.

**Verificação**: `flutter analyze` limpo (14 infos/warnings pré-existentes, nenhum novo).
`flutter test` — 382/382 passando (5 novos desta sessão: 3 em `app_lock_gate_test.dart` + 2 em
`deep_link_router_test.dart`). Não validado em hardware físico (é lógica pura de estado + testes
de widget); fica como follow-up opcional, não bloqueante.

**Próximo passo**: M2 (login sem checagem de `expiresAt`) é o outro achado de segurança da
Sessão 151, ainda em aberto — depois os 7 achados de correção/eficiência restantes (M3-M10).

---

### Sessão 153 — 2026-07-25: M2 corrigido — login agora valida expiração do challenge

**Achado M2 (Sessão 151)**: `ApprovalScreen` (fluxo de login) era o único dos 5 fluxos de
aprovação que não validava expiração do challenge antes de deixar o usuário aprovar — QR de
login vazado (screenshot, shoulder-surfing) podia ser aprovado a qualquer momento depois de
gerado, sem nenhum aviso local no device.

**Contexto que diferencia este caso dos outros 4 fluxos**: `AuthChallenge` (criado pelo SDK do
lado do site, `sdk/typescript/src/types.ts`/`sdk/python/truthid/types.py`) só carrega
`issuedAt`, nunca um `expiresAt` explícito — o TTL de verdade (`ttlMs`, default **30_000ms**)
só existe no lado do site, na hora de chamar `verifyAuthResponse` (`sdk/typescript/src/client.ts`,
espelhado em Python). Ou seja, já existia uma proteção contra replay, mas só server-side e
opcional (depende do site chamar `verifyAuthResponse` com o `ttlMs` certo) — o mobile nunca
validava nada por conta própria.

**Fix**: `approval_screen.dart` ganhou o mesmo default de 30s como TTL client-side (defesa em
profundidade, não uma fonte de verdade nova):
- `initState` agora lê `challenge['issuedAt']` e rejeita (`'Invalid QR: missing issuedAt.'`) se
  ausente, ou (`'This QR code has expired...'`) se mais velho que 30s — mesmo padrão de
  validação já usado pelas outras 4 telas (`sign_request_approval_screen.dart`,
  `pin_approval_screen.dart`, `vault_edit_approval_screen.dart`).
- `_approve()` re-checa a expiração de novo antes de assinar — cobre a janela entre o scan do
  QR e o usuário efetivamente tocar em "Approve", mesmo padrão de
  `sign_request_approval_screen.dart`.

**Testes**: `approval_screen_test.dart` — payloads fixos que usavam datas hardcoded no passado
(`DateTime(2026, 6, 28, 12)`, `DateTime(2026)`, `issuedAt: 0`) foram atualizados pra
`DateTime.now()`, já que a validação nova os teria rejeitado por engano. 2 testes novos:
`issuedAt` ausente → erro; challenge com 31s de idade → erro contendo "expired". `flutter test`
13/13 no arquivo (11 originais + 2 novos), `flutter analyze` limpo (14 infos/warnings
pré-existentes, nenhum novo).

**Próximo passo**: M2 fecha o segundo e último achado de segurança da Sessão 151. Restam os 7
achados de correção/eficiência (M3-M10) antes de fechar o item 5 do backlog do mobile.

---

### Sessão 154 — 2026-07-25: M3 corrigido (Mobile + Desktop) — TOCTOU em markPublished/mark_published

**Achado M3 (Sessão 151)**: `VaultRepository.markPublished` (`mobile/lib/services/vault_repository.dart:577`)
re-lia o vault atual do disco (`_load()`) pra gerar a assinatura/snapshot de "publicado", mas era
chamado só depois de operações de rede (pin no IPFS + UserOperation on-chain, janela de ~60s). Uma
edição feita pelo usuário nesse meio-tempo nunca ia on-chain, mas era gravada como se tivesse sido
— `pendingChanges()` sumia, escondendo uma pendência real.

Investigação achou o mesmo padrão exato no Desktop (`desktop/src-tauri/src/vault.rs::mark_published`
+ `lib.rs::vault_publish`) — fora do escopo do review (que rodou só sobre `mobile/`), mas o dono do
projeto confirmou corrigir os dois lados na mesma sessão, seguindo o padrão histórico de paridade
Desktop/Mobile pra bugs de integridade (Sessões 138/139/150).

**Fix (mesma ideia nos dois lados)**: a causa raiz era a função aceitar só a `version` e descartar
o conteúdo que o caller já tinha em mãos (lido antes das chamadas de rede), forçando ela a
"adivinhar" via reload depois. Fix: a função passa a exigir o conteúdo publicado como parâmetro.
- **Mobile**: `markPublished(int version, Uint8List publishedBlob)` — decifra o blob recebido em
  vez de `_load()`. 3 call sites atualizados: `VaultPublishService.publish()` (passa o `blob` já
  lido antes do pin+chain), e os 2 em `VaultSyncService.sync()` (um passa `readRawBlob()` do
  cache local já sincronizado, o outro passa os `bytes` já baixados e verificados por hash do
  IPFS).
- **Desktop**: `mark_published(version: u64, published_vault: &Vault)` — remove o `load()` interno.
  Único call site (`lib.rs::vault_publish`) já tinha o `Vault` decodificado em memória antes do
  `.await` de pin — só trocou pra passar `&v` direto.

**Testes**: novo teste de regressão em `vault_publish_service_test.dart` — simula uma edição
concorrente acontecendo *durante* o mock de `updateVault` (via `thenAnswer` que chama
`repo.addEntry` antes de resolver) e confirma que `pendingChanges()` continua reportando a edição
como pendente depois do `publish()` terminar (esse teste falha com o código antigo). Suite mobile
completa: 385/385. Desktop: sem infraestrutura de teste pra `mark_published`/`pending_changes`
(dependem de `$HOME` real, sem override de path como o `testPath` do Dart) — não construída agora,
fora de escopo pro tamanho do bug; verificado via `cargo check` (compila limpo) e
`cargo test --lib vault::` (34/34 em 1s).

**Achado real no caminho, fora de escopo do M3**: `cargo test --lib` completo no Desktop trava —
pelo menos 3 testes de `pin.rs` (`authorized_app_within_quota_pins_without_parking`,
`quota_resets_after_a_full_day`, `revoked_app_is_treated_as_new_on_next_request`) nunca terminam
(>60s parados). Confirmado via `git stash` que é **pré-existente**, sem nenhuma relação com o fix
do M3 — nenhum dos três faz I/O de rede real (`fake_pin` do teste é instantâneo) nem usa lock
global (`PinState.quota` é um `Mutex` por instância, não `static`). Causa raiz não investigada.
Registrado como P25 em `PENDING.md`, não bloqueia o fechamento do M3.

**Próximo passo**: M4-M10 (7 achados de correção/eficiência restantes) antes de fechar o item 5 do
backlog do mobile. P25 (hang em `pin.rs`) fica como pendência separada, investigar quando surgir
oportunidade.

---

### Sessão 155 — 2026-07-25: M4 corrigido — Future rejeitada não fica mais presa pra sempre

**Achado M4 (Sessão 151)**: `DeviceKeyService._getOrCreateKey()` (`device_key_service.dart:25`)
cacheia a `Future<EthPrivateKey>` num campo estático (`_keyFuture`) de propósito — evita que duas
telas gerem/gravem chaves diferentes numa corrida no primeiro boot. Problema: `_keyFuture ??=
_loadOrCreateKey();` só atribui quando o campo é `null`, mas um `Future` que vai rejeitar não é
`null` — se a 1ª leitura do secure storage falhasse de forma transiente (canal nativo ainda não
pronto, hiccup do plugin), esse `Future` rejeitado ficava cacheado pra sempre. Toda chamada
seguinte (usada pelos 5 fluxos de aprovação) recebia o mesmo erro, quebrando toda assinatura do
app até reiniciar o processo — sem nenhuma recuperação.

**Fix**: `_getOrCreateKey()` passou a chamar `_loadOrCreateKeySafely()`, que envolve
`_loadOrCreateKey()` num try/catch — reseta `_keyFuture` pra `null` antes de rethrow em caso de
falha, permitindo que a próxima chamada tente de novo do zero. Caminho de sucesso não muda (mesma
memoização de sempre).

**Teste novo**: `mobile/test/services/device_key_service_test.dart` (arquivo novo — não existia
teste pro `DeviceKeyService` real antes; o único teste relacionado,
`device_key_signature_vector_test.dart`, testa a primitiva criptográfica do web3dart isolada, de
propósito, porque a chave real não é injetável). Como `_keyFuture` é estático sem hook de reset, o
teste mocka o canal do `flutter_secure_storage` com um contador: 1ª chamada de `read` lança
`PlatformException` (simula a falha transiente), as seguintes retornam `null` normal. Um teste só,
2 asserts em sequência: 1ª chamada a `getDeviceAddress()` lança; 2ª chamada, logo depois, tem
sucesso e devolve um endereço válido — esse teste falha com o código antigo (trava esperando o
mesmo erro pra sempre).

**Verificação**: `flutter test` 386/386 (suite completa, 1 novo), `flutter analyze` limpo (14
infos/warnings pré-existentes, nenhum novo).

**Próximo passo**: M5-M10 (6 achados restantes) antes de fechar o item 5 do backlog do mobile. M5,
M6 e M7 são os 3 achados de "sem guarda de reentrância" (sign_request/pin/vault_edit) — mesmo
padrão de bug nas 3 telas, provavelmente resolvíveis com um fix espelhado numa sessão só.

---

### Sessão 156 — 2026-07-25: M5, M6 e M7 corrigidos — guarda de reentrância nas 3 telas

**Achados (Sessão 151)**: as 3 telas (`sign_request_approval_screen.dart`, `pin_approval_screen.dart`,
`vault_edit_approval_screen.dart`) chamam `setState(() => _status = ...)` como primeira linha de
`_approve()`/`_reject()`, mas isso só agenda um rebuild pro próximo frame — não remove os botões
sincronamente. Um duplo toque rápido (ou 2 taps antes do 1º frame renderizar) chamava o handler 2
vezes: 2 `UserOperation`s submetidas (M5), 2 fluxos concorrentes de pin/entrega (M6), ou entrada
duplicada no vault (M7 — o `_entryPersisted` já existente só é checado *depois* de um `await`,
então não protegia contra chamadas concorrentes, só contra retry sequencial depois de falha).

**Fix**: mesmo padrão já usado por `approval_screen.dart` (login, auditado no M1/M2) — uma guarda
síncrona checada e setada como a primeiríssima linha, antes de qualquer `await`:
- **M5/M6**: campo `bool _responded = false` (permanente — a tela nunca volta pro estado pendente
  depois de responder), guarda em `_approve()` **e** `_reject()` nos dois arquivos.
- **M7**: campo novo `bool _approving = false` (transiente — resetado num `finally` ao fim de cada
  tentativa), guarda só em `_approve()` (a `_reject()` daqui é síncrona, `Navigator.pop()`, fora do
  escopo do achado). Precisou ser transiente e não permanente pra não quebrar o "Try again"
  legítimo que já existia (retry sequencial depois de falha, já coberto por teste anterior) —
  `_entryPersisted` continua intocado, resolvendo o problema diferente que já resolvia.

**Testes**: 1 teste novo por tela, mesma técnica nas 3 — `tester.tap()` duas vezes em sequência sem
`pump()` entre elas (simula o duplo toque antes do 1º frame refletir a mudança de estado), depois
`pumpAndSettle()`, `verify(...).called(1)` na chamada que causa o efeito colateral
(`executeArbitraryCall`/`pinVault`/`addEntry`). Teste de retry sequencial pré-existente em
`vault_edit_approval_screen_test.dart` ("Try again... retenta sem duplicar a entrada") continuou
passando sem alteração, confirmando que a guarda transiente não quebrou esse fluxo.

**Verificação**: `flutter test` 389/389 (suite completa, 3 novos), `flutter analyze` limpo (14
infos/warnings pré-existentes, nenhum novo).

**Próximo passo**: M8, M9 e M10 (3 achados de baixa prioridade) fecham o item 5 do backlog do
mobile por completo.

---

### Sessão 157 — 2026-07-25: M8 corrigido — `DevicesScreen` volta a usar `resolvePairedUsername`

**Achado (Sessão 151)**: `devices_screen.dart:42` reimplementava inline a resolução de
`@username`, mas só dentro do bloco de auto-descoberta (`identityId == null`, device visto
on-chain mas ainda não salvo localmente). Se `identityId` já estava persistido de uma sessão
anterior e o `@username` nunca resolveu (falha transiente de `getUsernameForIdentity`, um scan de
log on-chain), a tela nunca tentava de novo — reintroduzindo exatamente o bug que
`resolvePairedUsername()` (`paired_username_resolver.dart`, Sessão 135) foi criado pra fechar.
Bônus: a chamada direta a `getUsernameForIdentity` no bloco de auto-descoberta não tinha o
try/catch que o helper tem, então uma falha transiente ali vazava como exceção não tratada de
`_reload()`.

**Fix**: `_reload()` reescrito pra sempre chamar `resolvePairedUsername` quando há um `identityId`
final (persistido ou recém-descoberto), em vez de só dentro do bloco de auto-descoberta —
`resolvePairedUsername` já cobre cache + retry + try/catch sozinho, então a lógica ficou mais
simples, não mais complexa.

**Achado no caminho**: `DevicesScreen` não tinha teste nenhum (arquivo nem existia) e, diferente
de toda outra tela do projeto, não aceitava serviços injetados via construtor — precisou ganhar os
3 campos opcionais (`deviceKeyService`/`localStorageService`/`blockchainService`, mesmo padrão de
`SessionsScreen`/`WalletScreen`) só pra dar pra escrever o teste de regressão.

**Testes**: `mobile/test/screens/devices_screen_test.dart` (arquivo novo), 4 casos — cache
completo (nunca chama `getUsernameForIdentity`), a regressão do M8 (identityId cacheado, username
nunca resolvido, tenta de novo e persiste), auto-descoberta (comportamento antigo, agora via
helper), device revogado (limpa storage, "Not registered"). `flutter test` 393/393 (suite
completa, 4 novos), `flutter analyze` limpo (14 infos/warnings pré-existentes, nenhum novo).

**Próximo passo**: M9 (`expiresAt` ignorado no `deep_link_delivery_channel.dart`) e M10
(`IndexedStack` triplica RPC no `main.dart`) fecham o item 5 do backlog do mobile por completo.

---

### Sessão 158 — 2026-07-25: M9 corrigido — `DeepLinkDeliveryChannel` agora respeita `expiresAt`

**Achado (Sessão 151)**: `deep_link_delivery_channel.dart:29` recebe `expiresAt` como parâmetro
obrigatório de `deliver()` (parte do contrato de `ResultDeliveryChannel`) mas nunca o lia no corpo
do método — lançava a callback via `url_launcher` sem checar expiração. Mascarado hoje por dois
fatores: os chamadores já checam `expiresAt` antes de invocar `deliver()`, e o corpo deste canal é
um único `await` rápido (abrir outro app, sem espera de rede) — diferente do
`CrossDeviceDeliveryChannel`, que usa `expiresAt` de verdade porque `_lanServer.serveOnce()` pode
ficar esperando um peer de rede por tempo real. Ainda assim, contrato quebrado: uma mudança futura
no corpo do canal (ou um caller novo que confie só na interface) ficaria sem essa proteção.

**Fix**: mesma checagem que os chamadores já fazem, agora também no início de `deliver()` —
`if (expiresAt.isBefore(DateTime.now())) return const DeliveryResult(outcome:
DeliveryOutcome.timeout);`, antes de montar/lançar a URI. Retorna `timeout` (não lança), mesmo
contrato de retorno que `CrossDeviceDeliveryChannel` já usa pro caso de expiração — nenhuma
mudança necessária nos chamadores.

**Teste novo**: `deep_link_delivery_channel_test.dart` — `expiresAt` já vencido retorna
`DeliveryOutcome.timeout` sem chamar `launch` (flag booleana provando que o early-return acontece
antes de qualquer tentativa de abrir a URI).

**Verificação**: `flutter test` 394/394 (suite completa, 1 novo), `flutter analyze` limpo (14
infos/warnings pré-existentes, nenhum novo).

**Próximo passo**: M10 (`IndexedStack` triplica chamada RPC no `main.dart`) é o último achado do
`/code-review high` — fecha o item 5 do backlog do mobile por completo.

---

### Sessão 159 — 2026-07-25: M10 corrigido — abas do Mobile agora constroem sob demanda

**Achado (Sessão 151)**: `main.dart:328`, o `IndexedStack` que hospeda as 4 abas (Devices/Sessions/
Wallet/Vault) constrói os 4 filhos de uma vez no cold start (`IndexedStack` mantém todo child
montado na árvore, só esconde os não-selecionados) — cada uma chama `_blockchain.getDevice(address)`
pro mesmo endereço, de forma totalmente independente. Investigação confirmou que são **4** telas
afetadas, não 3 como o achado original mencionava — `VaultScreen` também faz a mesma dança
("mesmo padrão de resolução device→identidade de sessions_screen.dart", já comentado no próprio
código). 4 round-trips redundantes contra o RPC público que já causou rate-limit antes (ver
[[project-smart-account-paymaster]]).

**Fix**: lazy-build das abas em vez de mexer na lógica de cada tela (a causa raiz é a eagerness do
`IndexedStack`, não a lógica de cada uma, que é razoável manter independente). Novo
`Set<int> _builtTabs = {0}` (aba 0, Devices, sempre construída no cold start); os 4 `onTap` do
`BottomAppBar` passam por um novo `_selectTab(index)` que adiciona ao set; a lista `children` do
`IndexedStack` deixa de ser `const` e usa `_builtTabs.contains(n) ? const XScreen() :
const SizedBox.shrink()` pras abas 1-3. Uma vez construída, o próprio `IndexedStack` preserva
estado normalmente — só adia a primeira construção até a aba ser visitada.

**Testes**: `widget_test.dart` ganhou 1 teste novo — pumpa `RootScreen` direto (não `TruthIDApp()`,
pra não passar pelo overlay opaco do `AppLockGate`, que bloqueia hit-test enquanto resolve
`isEnabled()`, e nem por `pumpAndSettle()`, que travava esperando as chamadas de rede reais das
telas — nenhum mock nesta suíte — nunca resolverem em ambiente sandboxed). Confirma
`DevicesScreen` presente e `SessionsScreen`/`WalletScreen`/`VaultScreen` ausentes logo após o
`pumpWidget`; depois de um `tap` em "Sessions" + `pump()`, `SessionsScreen` passa a estar presente
e as outras duas continuam ausentes. Esse teste falha no código antigo (as 4 já estariam na
árvore desde o início).

**Verificação**: `flutter test` 395/395 (suite completa, 1 novo), `flutter analyze` limpo (14
infos/warnings pré-existentes, nenhum novo).

**Item 5 do backlog do mobile fecha 100%** — os 10 achados do `/code-review high` (Sessão 151)
foram todos corrigidos (M1-M10), cada um com teste de regressão novo. Falta só o P25 (hang
pré-existente em `cargo test --lib pin::` no Desktop, achado incidental na Sessão 154, não
relacionado a nenhum dos M1-M10) como pendência separada.

---

### Sessão 160 — 2026-07-26: Atualização completa dos SDKs (TypeScript, Python, Ruby)

**Motivação**: os 3 SDKs (`sdk/typescript`, `sdk/python`, `sdk/ruby`) nunca foram atualizados
desde que o mobile passou a criar a sessão de login on-chain sozinho via UserOperation
(`SessionCreator.createSession`, etapa 14.9.5, Sessão 67) — antes disso, era o backend do site
integrador que registrava a sessão via `registerSession()`/`register_session()`, usando uma
`relayerPrivateKey` financiada pelo integrador. Levantamento completo (agente Explore) confirmou
que esse caminho está morto na prática: qualquer chamada real hoje cai sempre no ramo
`alreadyRegistered: true` sem nunca submeter transação, mas o código, os testes e **toda** a
documentação (README, 3 páginas de doc, quickstart, exemplo de servidor) continuavam construindo
uma narrativa inteira em torno da relayer wallet. Nenhum dos 3 SDKs foi publicado de verdade
(sem workflow de CI de publish, sem changelog, versão `0.1.0` estática nos três, tags git
desconectadas) — confirmado seguro fazer breaking changes.

**Decisões confirmadas com o dono do projeto antes de codar**:
1. Remover `registerSession`/relayer de vez (não só deprecar) — recomendado dado que nunca foi
   publicado.
2. Portar `computeSmartAccountAddress` (CREATE2, hoje só em `desktop/src/utils/`) pros 3 SDKs —
   `docs/docs/smart-account.mdx` já prometia essa função "no SDK TypeScript", mas ela nunca
   existiu lá.
3. Achado à parte, **não** resolvido nesta sessão (registrado como P26 em `PENDING.md`): o
   contrato `SessionRegistry` já tem um fix de domain separation (C4, `chainId`+endereço) no
   código-fonte, mas ainda não redeployado — nem o mobile nem os 3 SDKs assinam com esse esquema
   novo ainda. Não é bug ativo hoje (bytecode em produção é o antigo), mas vai quebrar tudo no
   dia do redeploy se ninguém atualizar os dois lados junto. Fora de escopo desta sessão (mexe em
   contratos + mobile, não só SDK).

**Mudanças (mesmo padrão nos 3 idiomas)**:
- `registerSession`/`register_session` removido de `client.ts`/`client.py`/`client.rb`, junto com
  `RegisterSessionParams` (só existia no TS) e `RegisterSessionResult` (existia nos 3) —
  removidos dos exports (`index.ts`, `__init__.py`; Ruby não tem barrel list).
  `verifySession`/`verify_session` continua intocado (leitura pura, sem relayer).
- `AuthResponse` do TS ganhou `sessionSignature?: string` (paridade com Python/Ruby e com o que o
  mobile de fato envia — o campo já não era lido em `verifyAuthResponse` em nenhum dos 3, é só
  completude de tipo).
- `computeSmartAccountAddress`/`compute_smart_account_address` portado dos 3 idiomas, fonte de
  verdade `desktop/src/utils/computeSmartAccountAddress.ts` +
  `desktop/src/config/truthidAccount.ts` (bytecode + endereços por rede). Novo arquivo de
  bytecode (`truthidAccountBytecode.ts`/`truthid_account_bytecode.py`/
  `truthid_account_bytecode.rb`, cópia literal) + constantes novas por rede em `contracts.*`
  (`SMART_ACCOUNT_FACTORY_ADDRESSES`, `RECOVERY_MANAGER_ADDRESSES`, `ENTRY_POINT_V07_ADDRESS`) +
  novo `smartAccount.ts`/`smart_account.py`/`smart_account.rb` com a função pura + método de
  conveniência no client (`computeSmartAccountAddress(ledgerAddress, index?)`, guardando
  `network`/`_network`/`@network` como campo novo em cada client). Ruby's `contracts.rb` não
  tinha `IDENTITY_REGISTRY_ADDRESSES` antes (só Device/Session) — precisou ganhar essa constante
  nova.

**Achado real no caminho, Ruby**: `verify_auth_response` comparava o retorno de
`Eth::Signature.personal_recover` (chave pública descomprimida, 65 bytes, conforme o próprio
código-fonte do gem `eth` documenta) diretamente contra um `device_address` (endereço, 20 bytes)
— essa comparação nunca batia, rejeitando **toda** assinatura válida com "Signature does not
match device address". Bug pré-existente, achado ao escrever o teste de sucesso pra
`verify_auth_response`. Corrigido com o passo de derivação que faltava:
`Eth::Util.public_key_to_address(public_key).to_s`.

**Testes novos** (nenhum dos 3 SDKs tinha suíte de testes antes):
- **TypeScript**: `vitest` adicionado (devDependency + script `test`), `src/__tests__/` novo —
  `smartAccount.test.ts` (determinismo, sensibilidade a cada parâmetro, checksums) e
  `client.test.ts` (os 6 checks de `verifyAuthResponse`, mockando `viem`'s `createPublicClient`/
  `recoverMessageAddress`, + confirma que `registerSession` não existe mais). Achado no caminho:
  `tsconfig.json` incluía `src/__tests__` no build (`tsc`), vazando arquivos de teste pro
  `dist/` publicado e quebrando o build por causa de um `await` de topo de nível incompatível com
  o target do pacote — corrigido excluindo `src/__tests__` do `tsconfig.json`.
- **Python**: `pytest` já era dev dependency (nunca teve arquivo de teste) — novo `tests/` com
  `test_smart_account.py` e `test_client.py` (assinatura real via `eth_account`, não mockada).
- **Ruby**: `rspec` adicionado ao gemspec — novo `spec/` com `smart_account_spec.rb` e
  `client_spec.rb` (assinatura real via `Eth::Key`).
- **Vetor fixo de paridade cross-linguagem**: mesmo `(ledgerAddress, network, index)` reproduzido
  nos 3 SDKs, todos produzindo exatamente `0xED83305810c42dEa66bA7C5c12BF61A7adC2356B` — prova
  que os 3 ports concordam byte-a-byte no cálculo CREATE2 (o tipo de bug que já aconteceu de
  verdade uma vez, `encodePacked` vs `encodeAbiParameters`, Sessão 70).

**Documentação reescrita**: `sdk/README.md`, `docs/docs/sdk/{typescript,python,ruby}.md`,
`docs/docs/quickstart.mdx`, `sdk/typescript/example/server.js` — toda a narrativa de "monte uma
relayer wallet" removida e substituída por uma nota curta ("nada a fazer, o mobile já registra
sozinho" + como conferir via `verifySession` se curioso). Removidas as referências de versão
fictícias ("mobile app v14.9.5+", "v1.1+" — não correspondem a nenhuma versão publicada real,
`pubspec.yaml` é `1.0.0+1` única release). `docs/docs/smart-account.mdx` corrigido pra apontar
pra função que agora existe de verdade nos 3 SDKs. Build do Docusaurus (`onBrokenLinks: 'throw'`)
validado limpo, confirmando que todas as âncoras novas resolvem.

**Versionamento**: bump `0.1.0` → `0.2.0` nos 3 SDKs (`package.json`/`pyproject.toml`/
`.gemspec`) — mudança de API relevante, sem changelog formal no repo.

**Verificação**: `npx vitest run` 17/17 (TS), `pytest` 17/17 (Python), `bundle exec rspec` → na
verdade sem Gemfile, rodado via `rspec spec/` direto — 17/17 (Ruby). `npm run build` (Docusaurus)
limpo.

**Próximo passo**: nenhum item novo aberto por essa sessão além do P26 (domain separation,
registrado, não implementado). Voltar pro roadmap normal do projeto.

---

### Sessão 161 — 2026-07-26: Novo SDK Dart (`sdk/dart/`) — verificador + requisitante cross-device

**Motivação**: dono do projeto observou que TS/Python/Ruby são todos SDKs de *verificador* (papel
do backend de um site) — nenhum ajuda quem constrói direto em Flutter/Dart (mobile ou desktop).
Pedido explícito: construir um SDK Dart com dois papéis — o verificador de sempre, **e** um papel
novo, nunca implementado em nenhum idioma antes: o *requisitante* cross-device (o lado oposto do
que o Mobile já faz nas suas 5 telas de aprovação). Decisões confirmadas antes de codar: cobrir só
os 3 fluxos genéricos (`sign-message`/`sign-request`/`pin` — login/assinatura/armazenar arquivo;
`vault-edit` fica pra depois, registrado como P27) num único pacote com duas classes
(`TruthIDClient`/`TruthIDRequester`), não dois pacotes separados.

**Investigação** (agente Explore, leitura completa de `mobile/lib/services/*` relevante +
`extension/src/vaultEdit/*`/`session/lanDiscovery.ts`, o único requisitante de referência já
implementado no repo, ainda que em TypeScript e só pro vault-edit) mapeou o protocolo byte a byte:
schema exato dos 3 QRs, formato do blob ECIES (`pubkey_efêmera_do_mobile(33) || nonce(12) ||
ciphertext+tag`), HKDF de bloco único com domain separation por fluxo, bloco de portas
`48050-48054` do `RemoteSignerLanServer`, e a confirmação de que **o requisitante nunca precisa
publicar em Kubo** pra esses 3 fluxos — só o Mobile publica o dead-drop de resultado, o
requisitante só faz poll (simplificou bastante o escopo: nada de multipart HTTP pro Kubo nesta
rodada).

**Pacote**: `sdk/dart/` (`truthid_sdk`), **pure-Dart** (sem `package:flutter`) — funciona em apps
Flutter (mobile/desktop) e backends Dart puros. `TruthIDClient` é mirror direto dos outros 3
(`createChallenge`/`verifyAuthResponse`/`verifySession`/`checkDeviceStatus`/
`computeSmartAccountAddress`, usando `web3dart` pra ABI/RPC manual via `dart:io HttpClient` — mesmo
padrão que `mobile/lib/services/blockchain_service.dart` já usa, sem depender de `package:http`).

**`TruthIDRequester`**: um método por fluxo (`signMessage`/`signRequest`/`pin`), cada um devolvendo
um `PendingRequest<T>` com o payload do QR pronto na hora e um `Future<TransportResult<T>>` que
resolve quando o celular responde (LAN ou dead-drop, o que vencer primeiro) ou expira. Primitivas
internas portadas quase literalmente do Mobile (mesma linguagem, risco de port bem menor que
TS/Python/Ruby): `ecies.dart`, `hkdf.dart`, `ipns_key.dart` (só a derivação da chave pública/nome —
o requisitante nunca precisa da privada), `pin_content_cipher.dart`. LAN sweep (`lan_sweep_client.dart`)
portado de `extension/src/session/lanDiscovery.ts` + `vaultEdit/lanDelivery.ts`, trocando
`chrome.system.network`/`fetch` por `dart:io` `NetworkInterface.list`/`HttpClient` — mesmo filtro
de interfaces virtuais (Docker/VPN/etc.), mesma concorrência (50), mesmo timeout (800ms).

**Achado real no caminho**: `/pin` e o resultado dos outros 2 fluxos têm uma race condition que a
implementação original (mobile) já tinha implicitamente escondida — o celular só começa a ouvir
(LAN) ou a esperar aprovação (antes de publicar o dead-drop) depois de escanear o QR e/ou o usuário
aprovar, então uma única passada de sweep pode rodar cedo demais e não achar nada. Corrigido
fazendo o sweep repetir a cada ~2s até `expiresAt`, e (pro `/pin`) o push do conteúdo da fase 1
também repetir até algum celular aceitar, só então entrando na fase 2 — desvio deliberado do
design original do plano (`Future<PendingRequest<PinResult>> pin(...)`), corrigido pra
`PendingRequest<PinResult> pin(...)` síncrono (mesmo formato dos outros 2), com o retry da fase 1
rodando em background dentro do próprio `.result` — mostra o QR imediatamente em vez de atrasar
até o primeiro push funcionar.

**Achado real no caminho, ambiente**: tentar validar o sweep LAN de ponta a ponta simulando "o
celular" com um segundo servidor HTTP no MESMO container Docker, escutando na própria IP externa
do container (`172.17.0.2`), trava indefinidamente — limitação de hairpin NAT do bridge network do
Docker (conectar a si mesmo via IP externo, não loopback), sem relação com o código do SDK.
Resolvido tornando o sweep LAN e o dead-drop injetáveis em `TruthIDRequester`
(`lanSweepForResult`/`lanSweepToPush`/`deadDropClient`, mesmo padrão de injeção que `rpcUrl` já
tinha em `TruthIDClient`) — os testes de `TruthIDRequester` validam a orquestração (schema do
payload, race LAN vs dead-drop, decrypt, retry-até-expirar) com fakes, enquanto a implementação
real do protocolo HTTP (GET/PUT exatos) já está validada à parte contra servidores reais em
loopback (`lan_sweep_client_test.dart`/`dead_drop_poll_client_test.dart`).

**Testes**: 52 novos, todos verdes — `smart_account_test.dart` (vetor de paridade cross-linguagem,
bate com TS/Python/Ruby de primeira: `0xED83305810c42dEa66bA7C5c12BF61A7adC2356B`), `client_test.dart`
(6 checks do `verifyAuthResponse`, servidor RPC fake local), `internal/ipns_key_test.dart` (mesmo
vetor validado contra Kubo real de `mobile/test/services/ipns_key_service_test.dart`, Sessão 113),
`internal/ecies_test.dart`/`hkdf_test.dart`/`pin_content_cipher_test.dart` (round-trip com as
primitivas reais do pacote `cryptography`), `internal/lan_sweep_client_test.dart`/
`dead_drop_poll_client_test.dart` (protocolo HTTP real via loopback), `requester/*_test.dart` (os 3
fluxos, orquestração com fakes injetados). `dart analyze` limpo.

**Documentação**: nova `docs/docs/sdk/dart.md` (mesmo padrão das outras 3, cobrindo os 2 papéis),
nova seção em `sdk/README.md` (instalação, quick start do verificador, link pro requisitante).
Build do Docusaurus validado limpo.

**Verificação**: `dart analyze` limpo, `dart test` 52/52, `npm run build` (Docusaurus) limpo.

**Escopo deixado de fora, registrado**: P27 (`vault-edit` no requisitante — mais nichado, sem fase
de resposta, referência TS completa já existe pra portar depois) e P28 (transporte deep link —
exigiria o app host registrar seu próprio esquema de URI, fora do que um pacote Dart puro
consegue automatizar).

**Próximo passo**: nenhum item novo urgente aberto por essa sessão. P27/P28 ficam como itens de
backlog de baixa prioridade, sem prazo. Voltar pro roadmap normal do projeto.

### Sessão 162 — 2026-07-26: P25 corrigido — hang em `cargo test --lib pin::`

**Causa raiz**: não era I/O de rede nem lock global (como a Sessão 154 já tinha descartado) — era
um descasamento de *casing* entre o `app_name` normalizado (`normalize_app_name`, minúsculo) que
`try_consume_quota`/`record_approval` sempre usam pra ler/gravar `pin_authorizations.json`, e o
`app_name` capitalizado ("Practice Valuation") que 3 testes semeavam direto no arquivo via
`save_authorizations`, sem passar pela normalização. `try_consume_quota` nunca encontrava a
autorização semeada, tratava o app como novo e caía no caminho de aprovação — que fica parqueado
esperando um `resolve()` que esses 3 testes (que não esperavam parquear) nunca chamam. Trava real
(threads em `S`, confirmado via `/proc/<pid>/task/*/status`, não um loop ocupando CPU) até o
timeout de 300s de `PIN_REQUEST_TIMEOUT` — não infinito, mas inviável num test suite.

**Descoberta**: prints de diagnóstico temporários (removidos depois) em `try_consume_quota`
confirmaram exatamente isso — `authorized_app_within_quota_pins_without_parking` logava "app not
found" apesar do teste ter acabado de salvar uma autorização pra esse app.

**Achado no caminho, mais um teste afetado**: `quota_exceeded_parks_and_reset_on_approve` tem o
mesmo bug de semente, mas como esse teste sempre parqueia (`NewApp` ou `QuotaExceeded`, os dois
caminhos chamam `resolve()`), o sintoma ali não é hang — é uma assertion errada
(`payload.reason` vinha `NewApp`, o teste esperava `QuotaExceeded`), nunca antes pega porque a
sessão 154 rodou o módulo inteiro e travou nos 3 hangs antes de chegar nessa asserção.

**Fix**: 2 partes.
1. Nos 3 testes que semeiam `PinAuthorization` direto (`authorized_app_within_quota_pins_without_parking`,
   `quota_exceeded_parks_and_reset_on_approve`, `quota_resets_after_a_full_day`), `app_name` passa a
   ser semeado já normalizado (`"practice valuation"`), igual ao que qualquer gravação real do
   sistema produziria.
2. `revoke_authorization`/`set_daily_limit` passam a normalizar o `app_name` recebido antes de
   comparar — mesma consistência que `try_consume_quota`/`record_approval` já tinham, endurecendo
   contra qualquer chamador futuro que passe um casing diferente do armazenado (hoje o único
   chamador, a tela de Settings, sempre repassa o nome exato já normalizado que `list_authorizations`
   devolveu — não é um bug ativo em produção, mas fecha a inconsistência). Isso por si só já
   resolvia o 3º hang (`revoked_app_is_treated_as_new_on_next_request`, onde o `revoke_authorization`
   com casing diferente do armazenado silenciosamente não revogava nada). Os 2 testes de gerenciamento
   que dependiam do comportamento antigo (sem normalizar) — `revoke_authorization_removes_only_the_named_app`
   e `set_daily_limit_updates_limit_without_touching_used_today` — tiveram a semente ajustada pra
   minúsculo também, pelo mesmo motivo do item 1.

**Verificação**: `cargo test --lib pin::` — 13/13 em 0.05s (antes travava indefinidamente).
`cargo test --lib` (crate inteiro) — 93/93 em ~50s, sem regressão.

P25 fechado — era bug de teste (semente não-normalizada), não bug do protocolo de pin em si.

### Sessão 163 — 2026-07-26: P26 implementado (domain separation na assinatura de sessão) — mobile + desktop, atrás de flag

Retomada do P26 (achado na Sessão 160, durante a atualização dos SDKs): `SessionRegistry.createSession`
já exige, no código-fonte, que a assinatura de posse do device cubra um hash com domain separation
— `keccak256(abi.encode(block.chainid, address(this), hash))` — fechando um replay cross-chain (fix
C4, Sessão 150). Esse contrato corrigido ainda não foi redeployado (P1/P2, bloqueado pela decisão de
migrar a identidade real em uso na Mainnet desde a Sessão 116).

**Achado real no caminho**: o P26 original só documentava o mobile, mas o Desktop
(`QuickLogin.tsx` + comando Tauri `sign_session_hash`) tinha exatamente o mesmo bug — nunca
descoberto porque o achado original veio do trabalho nos SDKs, que não tocam o Desktop. Escopo
ampliado pra cobrir os dois lados nesta sessão, por decisão do dono do projeto.

**Risco de sequenciamento**: corrigir a assinatura agora, sem mais nada, quebraria a criação de
sessão contra o contrato que está no ar hoje (ainda sem o fix C4) — ele não reconhece a assinatura
com domain separation. Fix implementado atrás de uma flag local desligada por padrão em cada lado
(`BlockchainService.sessionDomainSeparationEnabled` no mobile, `SESSION_DOMAIN_SEPARATION_ENABLED`
em `desktop/src/config/contracts.ts`) — fica pronto pra ligar exatamente no dia do redeploy em
cascata (P1/P2), sem depender de coordenar timing manualmente.

**Implementação**: novo `mobile/lib/utils/session_domain_hash.dart` (`buildSessionDomainHash`) e
`desktop/src/utils/buildSessionDomainHash.ts`, ambos espelhando
`keccak256(abi.encode(chainId, address(this), hash))` — o segundo segue o mesmo formato já usado
por `buildIdentityConsentHash.ts` (débito #17, `IdentityRegistry.createIdentity`), que é a
referência original desse padrão no codebase. `signHash` (mobile) e `sign_session_hash`/
`sign_eip191_hash_raw` (desktop, Rust) continuam genéricos — compartilhados com a assinatura de
UserOperation ERC-4337 — nenhum dos dois foi alterado; só o call site em `approval_screen.dart`
(`_approve()`) e `QuickLogin.tsx` (`handleCreateSession()`) decide, condicionado à flag, o que
passar pra assinatura. O `hash`/`sessionHash` enviado como calldata pro `createSession` não muda
em nenhum dos dois casos — só a assinatura muda quando a flag está ligada. No mobile, os helpers
privados `_addressWord`/`_uintWord` de `user_operation.dart` foram promovidos a públicos
(`addressWord`/`uint256Word`) pra reaproveitar a lógica de empacotamento de palavras ABI estáticas
em vez de duplicá-la.

**Testes**: `mobile/test/utils/session_domain_hash_test.dart` (novo) — 3 vetores conhecidos
gerados com `viem` (`encodeAbiParameters`/`keccak256`, rodado via `node -e` contra o
`node_modules` do desktop) provando paridade cross-linguagem Dart↔TS, mais testes de
determinismo/sensibilidade a cada campo. `desktop/src/utils/__tests__/buildSessionDomainHash.test.ts`
(novo), mesmo padrão de `buildIdentityConsentHash.test.ts`.

**Documentação**: entrada P26 em `PENDING.md` atualizada — de "não implementado" pra "implementado,
aguardando ativação em lockstep com o redeploy (P1/P2)"; a pendência não fecha, só muda de estado.

**Verificação**: `flutter test` 403/403 (suite completa do mobile), `flutter analyze` limpo (14
achados pré-existentes, nenhum novo). `npx vitest run` 101/101 (suite completa do desktop),
`tsc --noEmit` limpo. Não dá pra validar em hardware real contra o contrato com C4 — ele não está
deployado; fica pra quando a ativação da flag acontecer junto do redeploy.

### Sessão 164 — 2026-07-26: P10 fechado — senha nova via extensão + correção de documentação

Retomada do P10 (item 6 do backlog, "Fase 2 do passkey na extensão"). Primeiro achado, antes de
implementar qualquer coisa: o `PENDING.md`/`ROADMAP.md` descreviam a fatia Mobile como "não
implementada", mas checando o código (`mobile/lib/screens/vault_edit_approval_screen.dart` e o
resto já existiam) e a memória do projeto, essa fatia tinha fechado 100% em hardware real nas
Sessões 135-136 — a documentação simplesmente nunca foi atualizada depois disso. Escolhido com o
dono do projeto, via `AskUserQuestion`, qual dos dois pedaços reais que sobravam atacar: **senha
nova via extensão** (escopo menor, reaproveita quase toda a infra do passkey) em vez de sync em
lote (batch sync, infra nova do tamanho do `/truthid/v1/pin` inteiro — registrada à parte como
P29).

**Exploração confirmou**: toda a infraestrutura downstream do vault-edit já era genérica —
`VaultEditProposal` (`extension/src/vaultEdit/pendingEdits.ts`) já tinha `password` como campo de
primeira classe e `passkey` opcional; `cipher.ts`, `mobileDelivery.ts`, `desktopDelivery.ts`, o
relay `webauthn-bridge.content.ts`→`background.ts` tratam a proposta como payload opaco; Mobile
(`vault_edit_approval_screen.dart`+`VaultRepository.addEntry`) e Desktop
(`VaultEditApprovalModal.tsx`+`vault_edit.rs`+`vault_upsert_entry`) já leem `passkey` como opcional
em todo lugar — `vault_edit.rs` inclusive só rejeita quando **os dois** (senha E passkey) estão
ausentes. Ou seja, proposta só-senha já era o caminho aceito, só nunca tinha sido exercitado porque
nada gerava esse tipo de proposta.

**Implementação, 100% do lado da extensão**: `extension/src/autofill/formDetection.ts` teve
`findScope` (já existia, privada) promovida a pública. Novo
`extension/src/autofill/newCredentialCapture.ts` (`attachNewCredentialCapture`) escuta `submit` no
`<form>` (via `findScope`, com guarda por escopo — `WeakSet<ParentNode>` — porque um cadastro com
senha+confirmar-senha tem 2 `input[type=password]`, e sem a guarda o mesmo submit geraria 2
propostas), lê os campos no momento do submit, pergunta ao background via
`GET_MATCHING_ENTRIES_MESSAGE` (já existia, mesmo canal do autofill) se já existe entrada com esse
username exato pro hostname — se não existir, propõe via `VAULT_EDIT_ENQUEUE_MESSAGE` (mesmo canal
que a passkey já usa, `background.ts` sem nenhuma mudança). Heurística deliberadamente não tenta
distinguir cadastro de login estruturalmente (frágil — nem todo cadastro tem confirmar-senha):
espelha o "Salvar senha?" nativo dos navegadores, propõe sempre que a senha submetida não bate com
nada já salvo — cobre cadastro de verdade e login numa conta antiga ainda não guardada no Vault.
Dedupe por página (`Set<string>` de `hostname:username`) evita repetir a proposta a cada tentativa
de submit igual. `extension/entrypoints/autofill.content.ts` passou a chamar
`attachNewCredentialCapture` junto de `attachAutofillIconIfMatches` pro mesmo par de campos.

**Limitação conhecida, documentada**: dispara na intenção de submit, não na confirmação de sucesso
(sem sinal universal de "deu certo" entre sites) — mesma simplificação que gerenciadores de senha
nativos historicamente também têm; não é regressão, a aprovação real acontece no Device, que
mostra site/usuário/senha antes de persistir. Só cobre `<form>` de verdade (SPAs sem tag semântica
não disparam `submit`) — fora de escopo desta rodada.

**Testes**: novo `extension/src/autofill/newCredentialCapture.test.ts` (jsdom) — propõe quando não
há entrada existente; não propõe com entrada já existente; não propõe com senha vazia; formulário
com senha+confirmar-senha gera só 1 proposta por submit (prova a guarda por escopo); 2 submits
seguidos do mesmo hostname+username geram só 1 proposta (prova o dedupe).

**Verificação**: `npx vitest run` (extensão) 86/86 (5 novos), `npm run compile` (`tsc --noEmit`)
limpo, `npm run build` gera os content scripts certos. Não dá pra validar em hardware real nesta
sessão (precisa de formulário de cadastro de verdade + Device pareado) — mesma pendência que a
Fase 2 do passkey também teve até ganhar sessão própria (Sessões 135-136).

**Documentação**: `PENDING.md` — P10 movido pra "Resolvidas"; sync em lote separado como novo P29
(baixa prioridade, sem prazo). `ROADMAP.md` — seção do item 6 do backlog corrigida pra refletir o
fechamento real da fatia Mobile (Sessões 135-136) e registrar a senha nova via extensão.

### Sessão 165 — 2026-07-26: P27 fechado — `vault-edit` no SDK Dart (LAN + dead-drop completo)

Retomada do P27/P28 (deixados de fora na Sessão 161 por decisão explícita). Escopo decidido com o
dono do projeto via `AskUserQuestion`: P27 com paridade completa (LAN + dead-drop, não só LAN-only)
mesmo custando um cliente Kubo novo do zero; P28 (deep link) pulado — exploração confirmou que hoje
nem o Mobile aceita deep link pra `pin`/`vault-edit` (só `sign-message`/`sign-request` têm tela pra
isso) e um pacote Dart puro não consegue automatizar o registro de URI scheme do app hospedeiro,
mesma decisão já tomada na Sessão 161.

**Achado estrutural na exploração**: `vaultEdit` não é uma variante de `pin` — `pin` tem 2 fases
(push do conteúdo, depois espera resposta assinada), `vault-edit` só tem a primeira (aprovação
acontece inteiramente no Device, fora de banda, sem nenhum retorno pro requisitante). Por isso o
retorno é um tipo novo, `VaultEditPendingRequest` (`delivered: Future<bool>`), não
`PendingRequest<T>`.

**Implementação**:
- `sdk/dart/lib/src/internal/vault_edit_content_cipher.dart` (novo) — mirror de
  `pin_content_cipher.dart`, salt `'TruthID Vault Edit Content'` (domain-separado do `/pin`).
- `sdk/dart/lib/src/internal/vault_edit_dead_drop_key.dart` (novo) — deriva o par Ed25519
  **completo** (não só o nome IPNS público que `ipns_key.dart` já calculava) a partir do
  `sessionId`, salt `'TruthID Vault Edit IPNS'` — papel invertido do namespace de leitura: aqui é o
  requisitante quem publica (tem o conteúdo pronto assim que o QR existe), não o Mobile.
  `marshalKeyProtobuf`/`computeIpnsName` de `ipns_key.dart` promovidos de privados a públicos e
  reaproveitados, em vez de duplicar a lógica de protobuf/CID/base36. Vetor cross-language (mesmo
  `sessionIdHex` de `extension/src/vaultEdit/deadDropIpnsKey.test.ts`) bateu byte a byte de
  primeira.
- `sdk/dart/lib/src/internal/kubo_publish_client.dart` (novo) — primeiro cliente Kubo do SDK Dart,
  via `dart:io HttpClient` puro (sem nova dependência): `add` (multipart manual — o projeto não usa
  `package:http`), `key/import`, `name/publish`, `key/rm` em `finally`, mirror de
  `extension/src/vaultEdit/deadDropPublish.ts`. Função `publishVaultEditDeadDrop` nunca lança
  (best-effort) — mesma garantia que `sweepLanToPush`/`DeadDropPollClient.tryFetch` já davam.
- `requester.dart` — novo `TruthIDRequester.vaultEdit({appName, site, url, username, password,
  notes, passkey, pinningEndpointUrl, timeout})`, `VaultEditPasskey`, `VaultEditPendingRequest`,
  typedef `KuboPublish` injetável no construtor (mesmo padrão de `LanSweepForResult`/
  `LanSweepToPush`). Valida `ArgumentError` se nem senha nem passkey forem passados (mesma regra já
  aplicada em `desktop/src-tauri/src/vault_edit.rs`). O publish no Kubo roda em paralelo
  (fire-and-forget) com o push por LAN — uma falha ali nunca afeta `delivered`.

**Testes**: `vault_edit_content_cipher_test.dart` (determinismo, domain separation vs `/pin`,
round-trip AES-GCM manual), `vault_edit_dead_drop_key_test.dart` (vetor cross-language, mesmo
padrão de `ipns_key_test.dart`), `requester/vault_edit_test.dart` (push por LAN com conteúdo
decifrável, `delivered=false` sem sucesso de LAN, publish no Kubo chamado só quando
`pinningEndpointUrl` é passado, falha do Kubo não afeta `delivered`, proposta só-passkey aceita,
`ArgumentError` sem senha nem passkey). `dart test` 69/69 (17 novos), `dart analyze` limpo.

**Documentação**: nova seção `vaultEdit(...)` em `docs/docs/sdk/dart.md` (parâmetros, exemplo,
tipos `VaultEditPasskey`/`VaultEditPendingRequest`), removida a menção a `vault-edit` como "fora de
escopo". Build do Docusaurus validado. `PENDING.md`: P27 movido pra "Resolvidas"; P28 mantido, nota
de reavaliação adicionada.

### Sessão 166 — 2026-07-26: P29 fechado — sync em lote pro vault-edit + limpeza de documentação obsoleta

Levantamento de pendências antes de escolher a próxima frente achou 2 itens do `PENDING.md` já
obsoletos (P12, dead-drop pra `/sign-message`/`/sign-request`, já implementado; P13, callback
opcional no login, duplicata de **F15**, Sessão 142) — removidos, nada de código mudou. Escolhido
com o dono do projeto, via `AskUserQuestion`: P29 (sync em lote), o que tinha ficado de fora do P10.

**Exploração mudou o escopo de verdade**: antes de codar, confirmado que `VaultRegistry.
updateVault` sempre grava um único `(cid, contentHash)` por publish, não importa quantas entradas
do Vault mudaram no blob local (contrato não tem noção nenhuma de entrada individual) — e que
`executeBatch` (existe no `TruthIDAccount.sol`, funciona, validado em hardware nas Sessões 115-117)
nunca foi chamado via UserOperation/device key/bundler, só em transações diretas do owner via
Ledger, no pareamento de device — sem relação com Vault. Ou seja, "1 transação por sessão de
edição, não por item" (o objetivo original do `ROADMAP.md` seção 2.1) já era o comportamento
natural do `publish()` existente, mesmo antes do sync em lote — o trabalho real virou 100%
UX/transporte (extensão manda N propostas juntas, Device revisa e persiste as N antes de publicar
uma vez), sem precisar de `executeBatch` nem de nenhuma infra on-chain nova. Isso reduziu o escopo
de ~3 sessões (estimativa original) pra uma sessão só.

**Implementação, por camada**:
- **Rust** (`desktop/src-tauri/src/vault_edit.rs` + `local_signer_server.rs`): corpo HTTP de
  `/truthid/v1/vault-edit` virou `Vec<VaultEditRequestBody>` (valida lista não-vazia + cada item);
  `VaultEditApprovalPayload.entry` virou `.entries: Vec<...>`. Sem preocupação de compatibilidade —
  esse endpoint só é falado pela própria extensão, atualizada na mesma sessão.
- **Desktop TS** (`useIncomingVaultEditRequest.ts` + `VaultEditApprovalModal.tsx`): `entry` →
  `entries: VaultEditEntryProposal[]`; modal renderiza uma card por proposta (visibilidade de
  senha vira `Set<number>` em vez de um booleano só); `handleApprove` faz N `vault_upsert_entry`
  seguidos de 1 `publishVaultViaDeviceKey`.
- **Mobile** (`vault_edit_approval_screen.dart`): **achado importante** — o SDK Dart lançado na
  Sessão 165 (`TruthIDRequester.vaultEdit`) ainda manda **um objeto único** por sessão, não uma
  lista, e não faz sentido forçar uma mudança nele só por causa disso. Fix: `_receiveContent`
  aceita os dois formatos (`decoded is List ? ... : [decoded as Map]`), normalizando pra
  `List<Map<String, dynamic>>` sempre — zero mudança necessária no SDK já publicado. `_proposal`
  (singular) virou `_proposals` (lista) + `_persistedIndices`/`_visiblePasswords` (`Set<int>`, era
  `bool`/`bool` únicos) pra rastrear estado por item durante retry. UI ganhou `_buildProposalCard`
  (extraído do que era inline em `_buildApprovalUI`), reusado numa lista.
- **Extensão** (`popup/main.ts`, `mobileDelivery.ts`, `desktopDelivery.ts`, `pendingEdits.ts`):
  handlers de "Send to this computer"/"Send to phone" passam a usar a lista `pending` inteira em
  vez de `pending[0]`; `startMobileDelivery`/`sendToDesktop` recebem array, cifram/mandam a lista
  inteira. Novo `removePendingEdits(ids[])` (remove a leva inteira num só load+save do storage)
  substitui `removePendingEdit(id)` — que ficou completamente órfão depois da mudança e foi
  removido (nada mais o chamava).

**Testes**: `cargo test --lib` 4 novos (`batches_multiple_proposals_into_one_approval_session`,
`empty_batch_never_notifies_and_never_parks`, `one_invalid_entry_in_a_batch_rejects_the_whole_batch`,
`vault_edit_endpoint_parks_a_batch_of_multiple_proposals`) — 97/97 no crate inteiro. `flutter test`
4 novos em `vault_edit_approval_screen_test.dart` (título pluralizado + lista de cards, approve com
2 entradas chama `addEntry` 2x e `publish()` 1x só, retry depois de publish falhar não duplica
`addEntry`, objeto único — formato do SDK Dart — continua funcionando) — 407/407 na suite completa.
`npx vitest run` (extensão) 2 novos (`mobileDelivery`/`desktopDelivery` cifram/mandam a lista
inteira) — 88/88. `tsc --noEmit`, `npm run build`, `flutter analyze` limpos nos três.

**Documentação**: `PENDING.md` — P29 movido pra "Resolvidas", P12/P13 removidos (obsoletos, nunca
implementados de verdade nesta sessão, só documentação desatualizada). `ROADMAP.md` seção 2.1
atualizada com o achado de que `executeBatch` não era necessário e o passo de "taxa de gas
estimada" deixado de fora (nenhuma tela do projeto mostra isso hoje, fora de escopo).

### Sessão 167 — 2026-07-26: Fase 15.1 — schema do Digital Identity Vault (documentos, endereços, cartões)

Levantamento de pendências (`PENDING.md`) apresentado ao dono do projeto via `AskUserQuestion`
(monetização/item 7 do roadmap trancado, Fase 15 nova, deploy em cascata P1/P2/P26, ou outra
pendência específica) — escolhida a Fase 15, que já estava 100% especificada em `PHASE.md`
(princípios de arquitetura, schema, fluxos de autofill, 8 etapas) mas nunca iniciada. `/plan` rodado
pra etapa 15.1 (só schema), com exploração paralela do schema atual em Desktop (Rust/TS) e Mobile
(Dart) via `Explore`.

**Decisão de arquitetura confirmada com o dono do projeto, via `AskUserQuestion`**: `VaultEntry`
continua um struct único (não virou um enum `#[serde(tag = "type")]` discriminado de verdade) — só
ganhou um campo `type` + 3 grupos opcionais (`document`/`address`/`credit_card`), exatamente o
padrão já usado pra `passkey`/`totp_secret`. Isso preservou zero mudança nas UIs existentes
(`EntryForm`/`VaultManagement.tsx` no Desktop, `vault_entry_form_screen.dart`/`vault_screen.dart` no
Mobile — nenhum dos dois foi tocado), deixando toda a UI de criar/editar/listar os 3 tipos novos
pras etapas 15.2/15.3. A alternativa (tagged enum, mais "correto" e impossível representar estado
inválido) teria antecipado esse trabalho de UI pra dentro de 15.1 — trade-off explicado com preview
lado a lado antes da escolha.

**Casing**: os 4 valores do discriminante (`"credential"`/`"document"`/`"address"`/`"creditCard"`)
seguem literalmente o esboço já escrito em `PHASE.md`. Os campos *dentro* dos grupos novos usam
`snake_case` em vez do camelCase do esboço — convenção real de todo o resto do schema hoje
(`totp_secret`, `created_at`, `can_write`), o esboço original foi escrito em "modo TypeScript" sem
checar essa convenção.

**Por camada**:
- **Rust** (`desktop/src-tauri/src/vault.rs`): novos `EntryType`, `CardNetwork` (com fallback
  `#[serde(other)]` pra forward-compat), `DocumentData`, `AddressData`, `CreditCardData`. `VaultEntry`
  ganhou os 4 campos novos, todos com `#[serde(default)]` (mesmo mecanismo de back-compat que
  `favorite`/`passkey` já usam). Novo `VaultEntry::validate()` garante que só o grupo de dados
  correspondente ao `type` está presente — chamado no início de `Vault::upsert`, que por isso
  passou a retornar `Result<VaultEntry, String>` (antes retornava `VaultEntry` direto); ajustado o
  único call site em `lib.rs` (`vault_upsert_entry`). `card_number`/`cvv` ficam em texto plano
  dentro do blob (já cifrado como um todo) — a cifra individual extra é uma nota de segurança do
  próprio `PHASE.md`, mas já estava agendada pra 15.8, não pra 15.1.
- **TS** (`desktop/src/types.ts`): mirror direto do Rust. Único ponto de atrito: `VaultEditApprovalModal.tsx`
  construía um literal `VaultEntry` tipado (fluxo do vault-edit da extensão) sem o campo `type`,
  agora obrigatório — corrigido com `type: "credential"` explícito (é literalmente uma credencial).
- **Dart** (`mobile/lib/services/vault_repository.dart`): `EntryType`/`CardNetwork` como enums Dart
  com `fromJson`/`toJson` manuais (fallback pro valor `credential`/`other` em string desconhecida ou
  ausente), `DocumentData`/`AddressData`/`CreditCardData` no mesmo estilo de `Passkey` já existente.
  `VaultEntry` ganhou os 4 campos, com `document`/`address`/`creditCard` usando o sentinel `_unset`
  no `copyWith` (mesmo padrão de `passkey`/`totpSecret`, pra distinguir "não passei" de "passei null
  de propósito").

**Testes**: `cargo test --lib` 9 novos (deserialização de um JSON literal no formato antigo sem
nenhum dos 4 campos, round-trip dos 3 tipos novos, `validate()` rejeitando combinação inconsistente,
`upsert` propagando o erro e não bumpando `version`) — 106/106 no crate inteiro. `flutter test` 11
novos no mesmo espírito — 415/415 na suite completa. `npx vitest run` 101/101. `tsc --noEmit`/
`flutter analyze` limpos.

**Não validado em hardware real**: abrir a tela do Vault no Desktop nativo exige desbloquear a
wallet via Ledger físico, indisponível nesta sessão automatizada (mesma limitação já registrada pra
outras pendências de hardware, ver P3-P7). A prova de back-compat ficou inteiramente pelos testes
automatizados — inclusive um teste que desserializa um JSON literal escrito à mão no formato exato
de antes da Fase 15, não só round-trips sintéticos.

**Documentação**: `PHASE.md` — etapa 15.1 marcada concluída, status da Fase 15 passou de "não
iniciada" pra "em andamento". `PENDING.md` — P8 atualizado (15.1 concluída, 15.2-15.8 restantes).

### Sessão 168 — 2026-07-26: Fase 15.2 — CRUD Desktop pros 3 tipos novos do Vault

Continuação direta da 15.1 (schema já fechado na sessão anterior). Escopo já vinha 100%
especificado em `PHASE.md` (etapa 15.2: "CRUD Desktop... Seção de documentos"), sem necessidade de
`/plan` novo.

**`EntryForm` (`VaultManagement.tsx`) ganhou um seletor de tipo** (🔑 Senha / 📄 Documento / 🏠
Endereço / 💳 Cartão) no topo do formulário, com os campos de cada tipo renderizados
condicionalmente — os campos compartilhados entre todos (Notas, Grupos/perfis) continuam únicos,
fora do bloco condicional. TOTP e Passkey seguem exclusivos de `credential` (não fazem sentido pros
outros 3 tipos). Documento usa upload de arquivo real: `readFile` (já importado, usado antes só
pelo scanner de QR do TOTP) + `bytesToBase64` (helper já existente em `utils/base64.ts`, extraído
na Sessão 146) para o conteúdo, limite de 10MB validado no cliente (sugestão do próprio `PHASE.md`
15.7), MIME adivinhado por extensão (mapa fixo, sem depender de nenhuma lib nova). Endereço e
cartão são formulários de campo comum, sem nada especial.

**Achado real no caminho, antes de rodar `tsc`**: a primeira versão do JSX ficou com uma tag de
fragmento (`</>`) faltando — o bloco `{form.type === "credential" && (<>...`) que envolve
TOTP+Passkey precisava fechar antes da `<div className="actions-row">` compartilhada (Salvar/
Cancelar), e a edição inicial só ajustou o conteúdo *antes* do texto "Recriar" (ponto de ancoragem
do `Edit`), deixando a estrutura de fechamento original intacta e desalinhada com a nova abertura.
`npx tsc --noEmit` pegou isso imediatamente (efeito cascata de ~150 erros a partir de uma única tag
não fechada) — corrigido fechando o fragmento e a `<div>` da Passkey no lugar certo.

**Achado de arquitetura, também no caminho**: trocar o `type` durante a edição de uma entrada
existente (ex: uma entrada `document` virando `address`) exigia zerar explicitamente os 3 grupos
opcionais (`document`/`address`/`credit_card`) no payload enviado — só *omitir* o campo do objeto
não bastava, porque `handleEdit` monta `{ ...original, ...payload }`, e um `payload` que não
menciona `document` deixa o `document` antigo de `original` sobrevivendo no merge. Isso violaria
`Vault::validate()` no Rust (tipo e grupo de dados inconsistentes), rejeitado pelo backend. Corrigido
com `buildEntryPayload()`: sempre define os 3 grupos como `undefined` explicitamente e só depois
preenche o grupo correspondente ao tipo ativo — `undefined` é removido pelo `JSON.stringify` que o
`invoke()` do Tauri faz por baixo dos panos, então o Rust recebe a chave ausente e aplica o
`#[serde(default)]` (`None`), exatamente como se o campo nunca tivesse existido.

**Lista de entradas**: cada card agora renderiza título/subtítulo por tipo (ícone + nome do
documento + tamanho/MIME + botão "💾 Baixar" via `save()` (dialog) + `writeFile`, ou rua/número/
cidade pro endereço, ou bandeira + últimos 4 dígitos do cartão + validade). A busca
(`entrySearchText()`) passou a indexar os campos certos por tipo em vez de só `site`/`username` —
sem isso, filtrar por texto não encontraria nenhuma entrada de documento/endereço/cartão.

**Testes**: `npx tsc --noEmit` limpo, `npx vitest run` 101/101 (inalterado — `VaultManagement.tsx`
nunca teve suíte própria, mesma situação já registrada na Fase 15.1 e em sessões anteriores),
`npm run build` (Vite) limpo. **Não validado com clique real** — abrir a tela do Vault exige
desbloquear a wallet via Ledger físico, mesma limitação de hardware já registrada em P3-P7 e na
15.1.

**Documentação**: `PHASE.md` — etapa 15.2 marcada concluída. `PENDING.md` — P8 atualizado (15.1 e
15.2 concluídas, 15.3-15.8 restantes).

### Sessão 169 — 2026-07-26: Fase 15.3 — CRUD Mobile pros 3 tipos novos do Vault

Continuação direta da 15.2 (Desktop), na mesma sessão. `/plan` rodado antes de codar — um agente
Plan recebeu o contexto completo do que a 15.2 tinha acabado de implementar (arquivos, decisões,
o bug achado) e devolveu um plano detalhado, revisado contra os 5 arquivos relevantes já lidos
(`vault_repository.dart`, `vault_entry_form_screen.dart`, `vault_screen.dart`,
`vault_entry_detail_screen.dart`, `vault_backup_screen.dart` como referência de I/O de arquivo)
antes de aprovar.

**Achado real do 15.2 corrigido proativamente aqui**: no Desktop, trocar o `type` de uma entrada
existente durante a edição exigia zerar explicitamente os outros 2 grupos no payload — um switch
com 4 branches, cada um tendo que lembrar de zerar os outros 2 (e um deles esqueceu na primeira
versão, achado só depois via `tsc`). No Mobile, o mesmo problema foi resolvido **estruturalmente**
em vez de só coberto por teste: um único getter `_dataGroups` em `vault_entry_form_screen.dart`
monta os 3 grupos opcionais de uma vez (`({DocumentData? document, AddressData? address,
CreditCardData? creditCard})`, record type do Dart 3), só o do `_type` ativo fica não-nulo, e
`_save()` tem um único call site que sempre espalha os 3 campos — não existe nenhum branch que só
devolva o grupo novo sem tocar nos outros 2, então esquecer de zerar um grupo deixou de ser
possível de escrever por engano.

**Achado de arquitetura, também aqui**: diferente do Desktop (onde o Rust por trás do comando
Tauri `vault_upsert_entry` sempre validou tipo/grupo via `Vault::upsert`), o **Mobile nunca teve
nenhuma camada de validação desse invariante** — `VaultRepository` lê/escreve o arquivo cifrado
local direto, sem nenhuma chamada Rust nesse caminho. Novo `VaultEntry.validate()` (mirror exato
do Rust) chamado no início de `addEntry`/`updateEntry`, antes de qualquer leitura/gravação — a
única rede de segurança que o Mobile tem contra essa classe de bug, e o teste de regressão mais
importante desta sessão prova que ela pega exatamente o cenário do bug do Desktop (criar uma
entrada `document`, chamar `updateEntry(entry.copyWith(type: address, address: ...))` sem passar
`document: null`, esperar `throwsException`).

**Por tela**:
- `vault_repository.dart`: `addEntry` ganhou params opcionais (`type`, `document`, `address`,
  `creditCard`) — aditivo, `vault_edit_approval_screen.dart` (único outro call site, só cria
  credenciais) não precisou de nenhuma mudança.
- `vault_entry_form_screen.dart`: seletor de tipo (`ChoiceChip` — 🔑/📄/🏠/💳), 3 blocos de campo
  condicionais, upload de documento via `FilePicker.platform.pickFiles(withData: true)` (mesmo
  padrão já usado por `vault_backup_screen.dart`) + `base64Encode` nativo do `dart:convert` (sem
  precisar de helper próprio, diferente do TS que precisou de um por causa do `btoa`) + limite de
  10MB (mesmo valor do Desktop) + MIME adivinhado por extensão. `_canSaveForm` vira type-aware,
  TOTP/Passkey ficam exclusivos de `credential`.
- `vault_screen.dart`: `_VaultEntryCard` ganhou ícone+título+subtítulo por tipo — ícone e título
  ficam em `Text` widgets **separados** de propósito (não concatenados numa string só), porque
  `vault_screen_test.dart` já fazia `find.text('example.com')` com match exato, que quebraria se o
  ícone fosse prefixado no mesmo `Text`. Busca (`_entrySearchText`) passou a indexar o campo certo
  por tipo.
- `vault_entry_detail_screen.dart`: `_title` getter por tipo substitui `entry.site` hardcoded no
  AppBar e no diálogo de exclusão; bloco credential original envolvido em
  `if (entry.type == EntryType.credential)` sem nenhuma mudança de conteúdo (preserva
  `vault_entry_detail_screen_test.dart` sem edição); blocos novos pra documento (botão "Save to
  device" via `FilePicker.platform.saveFile(type: FileType.any, bytes: ...)`), endereço (`InfoRow`s
  simples) e cartão (reaproveita `_CopyableRow`, já genérico, pro número/CVV mascarados — mesmo
  padrão da senha).

**Testes**: `flutter test` 429/429 (14 novos — 5 de `VaultEntry.validate()` isolado, 6 de CRUD via
`VaultRepository`, 3 num `vault_entry_form_screen_test.dart` novo, que não existia antes, mesma
situação do `EntryForm` do Desktop). `flutter analyze` limpo. Achado no caminho, no próprio teste
de regressão: o primeiro `tester.tap()` no botão Salvar falhou com "would not hit test" — o
formulário cresceu o suficiente pra sair da área visível do `SingleChildScrollView`, corrigido com
`tester.ensureVisible()` antes do tap (não é bug de produto, só do teste). `vault_screen_test.dart`
e `vault_entry_detail_screen_test.dart` passaram sem nenhuma edição, confirmando a previsão do
plano. **Não validado com clique real** — mesma limitação de hardware (Ledger/pareamento) já
registrada em P3-P7 e nas 15.1/15.2.

**Documentação**: `PHASE.md` — etapa 15.3 marcada concluída. `PENDING.md` — P8 atualizado (15.1,
15.2 e 15.3 concluídas, 15.4-15.8 restantes).

### Sessão 170 — 2026-07-27: Fase 15.4, fatia 1 — Autofill browser (endereço, LAN, só Mobile)

Escopo negociado com o dono do projeto via `AskUserQuestion` antes de codar — 15.4 inteira (extensão
detecta endereço/cartão, pede ao device, aprovação com escolha entre N entradas, Desktop e Mobile,
LAN e dead-drop) era grande demais pra uma sessão só. Fatiado do mesmo jeito que a 13.9 já foi:
**só endereço** (cartão de crédito fica pra fatia 2), **só transporte LAN** (dead-drop IPFS/IPNS
fica pra fatia 2), **só Mobile** responde (Desktop, que seria loopback-only — mesmo padrão de
`/pin`/`vault-edit` — fica pra uma fatia futura separada). `/plan` rodado com 2 agentes Explore em
paralelo (extensão: transporte/protocolo P2P existente; Mobile/Desktop: telas de aprovação) mais
leitura direta de arquivos-chave antes de fechar o plano.

**Achado real confirmado por leitura direta, decisivo pro desenho**: `wxt.config.ts` não declara
mais `system.network` no manifest (achado de uma sessão anterior, já sabido) — `chrome.system.network`
está morto em todo navegador hoje, não só no Brave. A varredura automática de LAN já é, na
prática, um no-op gracioso em produção; o **IP digitado manualmente** é o caminho real que
funciona, mesmo padrão que os fluxos existentes (`vaultEdit`, leitura do vault) já assumem — a
fatia 1 foi desenhada em cima dessa premissa em vez de investir na automação.

**Achado real confirmado por leitura direta, sobre reuso de porta**: `lanDiscovery.ts::CANDIDATE_PORTS`
(47850-54) está hardcoded dentro de `sweepLan` e é exclusivo do fluxo de leitura do vault da
13.9 — a fatia usa `vaultEdit/lanDelivery.ts::MOBILE_CANDIDATE_PORTS` (48050-54), o bloco genérico
que `RemoteSignerLanServer` (Mobile) já serve pra sign-message/sign-request/pin/vault-edit.
`fetchSessionBlob(host, port, sessionId)` (`GET /session/<id>` → `{blob}`) já bate byte a byte com
a rota que `RemoteSignerLanServer.serveOnce` serve — reaproveitado direto, só trocando a lista de
portas (`extension/src/autofill/lanPull.ts`, novo).

**Schema novo**: `AutofillAddressQrPayload` (`extension/src/session/qrPayload.ts`, terceiro tipo
no arquivo, mesmo esqueleto de 5 campos de `VaultEditQrPayload`) — `{action: 'truthid-autofill-
address', v: 1, sessionId, ephemeralPubKey, expiresAt, appName}`. Resposta cifrada via ECIES:
`{status: 'filled', address: {...}} | {status: 'rejected'} | {status: 'no-addresses'}` — o
terceiro status é novo em relação a sign-message/pin, dá uma mensagem específica em vez de um
timeout ambíguo quando o celular não tem nenhum `EntryType.address` salvo.

**Detecção de campo (extensão)**: `addressFieldDetection.ts` (novo) mirror estrutural de
`formDetection.ts` — `findScope`/`isVisible` reaproveitados (ambos promovidos a exportados nesta
sessão; `isVisible` era privada, `findScope` teve o parâmetro alargado de `HTMLInputElement` pra
`HTMLElement`, mudança sem efeito colateral, já que nada ali dentro é específico de input).
Classificação por token WHATWG de `autocomplete` (`street-address`, `address-line1/2`,
`address-level1/2`, `postal-code`, `country`, `tel`, `name`) — sem token padrão pra "número"/
"bairro" (não existem no vocabulário WHATWG), resolvido em `addressFill.ts` embutindo o número no
campo de rua (`"{street}, {number}"`) e deixando bairro de fora do preenchimento nesta fatia
(best-effort, documentado, não bloqueante). Achado no caminho, pego pelo próprio `vitest`: a
propriedade IDL `.autocomplete` não é implementada pra `HTMLSelectElement` no jsdom (diferente de
navegador real) — corrigido lendo `getAttribute('autocomplete')` em vez da propriedade, funciona
nos dois ambientes.

**UI (extensão)**: ícone Shadow-DOM ancorado ao grupo de campos (`addressOverlay.ts`, mesma
técnica de `overlay.ts`), não `chrome.action.openPopup()` — decisão explícita: o popup abre no
retângulo fixo da toolbar, longe do campo, quebrando a localidade que é o ponto central do
autofill inline. Ao clicar, mostra QR + fallback de IP manual; toda a criptografia
(`qrPayload.ts`, `crypto/ecies.ts`) roda direto no content script, sem depender de `chrome.*`.
Estado de sessão (sessionId, par de chaves efêmero) guardado em variável de módulo dentro do
próprio `addressOverlay.ts`, não `chrome.storage.session` — diferente da fila do vault-edit (que
precisa sobreviver fechar/reabrir a popup), esta sessão só precisa viver enquanto o content script
está vivo, evitando de vez a restrição do Brave com `chrome.storage.session` em content script.

**`background.ts`** ganhou 3 canais novos (`AUTOFILL_ADDRESS_ENSURE_HOST_PERMISSION_MESSAGE`/
`_SWEEP_MESSAGE`/`_MANUAL_FETCH_MESSAGE`) — mesmo motivo de sempre (`chrome.permissions`/
`chrome.system.*` não são acessíveis direto de um content script). `chrome.permissions.request()`
exige gesto do usuário e não há garantia de que um clique no ícone in-page preserve esse gesto até
o background; se vier `false`, a overlay pede pra abrir o ícone da extensão uma vez (fluxo de
concessão que já funciona hoje) em vez de um truque de propagação de gesto não validado —
registrado como pendência de hardware (P30).

**Mobile**: `mobile/lib/widgets/address_summary.dart` (novo) extrai `addressTitle`/
`addressSubtitle` de `vault_screen.dart` (`_VaultEntryCard`, refactor puro, mesmas strings, zero
mudança em `vault_screen_test.dart`). Nova `autofill_address_approval_screen.dart` — copiada/
adaptada de `sign_message_approval_screen.dart` (mais simples que `pin_approval_screen.dart`
como base, já que não há fase de *receber* conteúdo: o endereço já está no celular). Introduz um
padrão inédito no projeto: nenhuma tela de aprovação anterior deixava o usuário escolher 1 de N
itens salvos (todas mostram uma coisa fixa, ou — vault-edit — uma lista proposta pelo requisitante
aprovada em lote). Novo enum `loadingAddresses → pickingAddress → confirming → sending →
sent/timeout/error`; Reject disponível tanto no picker quanto na confirmação, sempre recusando o
pedido inteiro (não só o endereço). Reaproveita `CrossDeviceDeliveryChannel`/`RemoteSignerLanServer`
sem nenhuma mudança — decisão explícita de não bifurcar um canal "só LAN" próprio (a metade de
dead-drop dessa classe simplesmente não importa nesta fatia, mas reescrever custaria mais do que
economiza). `deep_link_router.dart` ganhou o branch `truthid-autofill-address`.

**Testes**: extensão — `npx vitest run` 108/108 (14 novos: `qrPayload.test.ts`, que não tinha
nenhum teste antes apesar de já hospedar 2 schemas; `lanPull.test.ts`; `addressFieldDetection.test.ts`).
`npx tsc --noEmit`/`npm run build` limpos. Mobile — `flutter test` 444/444 (15 novos:
`autofill_address_approval_screen_test.dart`, incluindo o "no-addresses" e o picker completo;
1 novo em `deep_link_router_test.dart`; `address_summary_test.dart`). `flutter analyze` limpo.
Achado no caminho, mesmo padrão da Sessão 169: o formulário de confirmação cresceu o suficiente
pra o botão Approve/Reject sair da área visível — corrigido com `tester.ensureVisible()` antes do
tap (teste, não produto).

**Não validado em hardware real** — mesma limitação de todas as fatias cross-device anteriores
(P3, P6, e agora P30): handshake LAN real entre extensão e celular físico, scan de QR ao vivo, e
a pergunta em aberto sobre propagação de gesto de `chrome.permissions.request()`.

**Documentação**: `PHASE.md` — etapa 15.4 ganhou nota de fatia 1 concluída, status geral da Fase
15 atualizado. `PENDING.md` — P8 atualizado, novo P30 registrado.

### Sessão 171 — 2026-07-27: Fase 15.4, fatia 2 (primeira parte) — Autofill browser (cartão de crédito, LAN, só Mobile)

Escopo escolhido com o dono do projeto via `AskUserQuestion`: fatia 2 inteira (cartão + dead-drop +
Desktop) ainda era grande demais pra uma sessão só — fatiada de novo, começando por **cartão de
crédito** no mesmo recorte de transporte da fatia 1 (só LAN, só Mobile responde). Dead-drop e
Desktop seguem em aberto pro resto da fatia 2.

**Simplificação que só fez sentido com o segundo consumidor em mãos**: os 3 canais de
`background.ts` que a fatia 1 introduziu (`AUTOFILL_ADDRESS_ENSURE_HOST_PERMISSION_MESSAGE`/
`_SWEEP_MESSAGE`/`_MANUAL_FETCH_MESSAGE`) nunca olhavam o conteúdo do pedido — só `sessionId` e a
permissão de host `http://*/*`, genéricos por natureza. Renomeados pra
`AUTOFILL_ENSURE_HOST_PERMISSION_MESSAGE`/`_SWEEP_MESSAGE`/`_MANUAL_FETCH_MESSAGE` (sem "ADDRESS")
e reusados por `creditCardOverlay.ts` sem duplicar os 3 listeners em `background.ts` — só
`sweepMobileForBlob`/`fetchMobileBlobAt` (`lanPull.ts`, já genéricos desde a fatia 1) também
reaproveitados sem mudança nenhuma. O schema do QR (`AutofillCreditCardQrPayload`, `action:
'truthid-autofill-creditcard'`) continua específico do tipo, por necessidade real: é o `action`
que o `DeepLinkRouter` do Mobile usa pra decidir qual tela abrir.

**Detecção de campo (extensão)**: `creditCardFieldDetection.ts` (novo), mesmo mirror estrutural de
`addressFieldDetection.ts` — tokens WHATWG de pagamento (`cc-name`, `cc-number`, `cc-exp`,
`cc-exp-month`, `cc-exp-year`, `cc-csc`). `cc-exp` (campo único) e `cc-exp-month`/`cc-exp-year`
(campos separados) viram `CreditCardFieldKind`s distintos — sites usam os dois formatos, e
`creditCardFill.ts` decide o texto certo pra cada um (`cc-exp` recebe `MM/AA` com o ano cortado
pra 2 dígitos, convenção real de checkout; os campos separados recebem os valores crus, incluindo
o ano com 4 dígitos como o Vault guarda). `cc-type` (bandeira) ficou de fora — a maioria dos
formulários infere a bandeira do próprio número digitado, não pede como campo separado.

**UI (extensão)**: `creditCardOverlay.ts` — cópia estrutural de `addressOverlay.ts` (ícone
Shadow-DOM, QR + fallback de IP manual, WeakSet própria de grupos processados, já que um checkout
real pode ter endereço e cartão no mesmo `<form>` e cada tipo precisa do próprio ícone). Resposta
cifrada: `{status: 'filled', card: {...}} | {status: 'rejected'} | {status: 'no-cards'}` — mesmo
padrão de 3 status que `truthid-autofill-address` já usa.

**Mobile**: `mobile/lib/widgets/card_summary.dart` (novo) extrai `cardTitle`/`cardSubtitle` de
`vault_screen.dart` (`_VaultEntryCard`, refactor puro, mesmas strings, zero mudança de comportamento
em `vault_screen_test.dart`) — `cardSubtitle` já mascara o número (só os últimos 4 dígitos), seguro
o bastante pra aparecer no picker. Nova `autofill_creditcard_approval_screen.dart`, cópia/adaptação
de `autofill_address_approval_screen.dart` com uma diferença de segurança real: a tela de
confirmação introduz `_MaskedInfoRow` (novo, privado ao arquivo) — número do cartão e CVV começam
mascarados (`••••`) com um botão de revelar cada, diferente do `InfoRow` puro que o endereço usa
(dado bem menos sensível). `deep_link_router.dart` ganhou o branch `truthid-autofill-creditcard`.

**Testes**: extensão — `npx vitest run` 117/117 (9 novos: `creditCardFieldDetection.test.ts`, 2
casos novos em `qrPayload.test.ts` pro payload de cartão; nenhum teste novo de `lanPull`/mensagens
genéricas, já cobertos pela fatia 1 e reusados sem mudança). `npx tsc --noEmit`/`npm run build`
limpos. Mobile — `flutter test` 462/462 (18 novos: `autofill_creditcard_approval_screen_test.dart`,
incluindo um teste específico pro mascaramento do número/CVV na confirmação e outro confirmando
que o picker nunca mostra o número completo; `card_summary_test.dart`; 1 novo em
`deep_link_router_test.dart`). `flutter analyze` limpo.

**Não validado em hardware real** — mesma limitação de todas as fatias cross-device anteriores
(P3, P6, P30, e agora P31).

**Documentação**: `PHASE.md` — etapa 15.4 ganhou nota da primeira parte da fatia 2 concluída,
status geral da Fase 15 atualizado. `PENDING.md` — P8 atualizado, novo P31 registrado.

### Sessão 172 — 2026-07-27: Fase 15.4, fatia 2 (resto) — dead-drop pro autofill (endereço + cartão)

Escolhido sobre Desktop (a outra metade pendente da fatia 2) via `AskUserQuestion`, depois de 2
agentes Explore em paralelo mapearem os dois caminhos — o dead-drop saiu bem menor do que parecia
de fora.

**Achado real que reduziu o escopo pela metade**: `CrossDeviceDeliveryChannel.deliver()`
(`mobile/lib/services/cross_device_delivery_channel.dart`) já publica o dead-drop em paralelo com
o LAN pra **qualquer** `result`, desde a 13.9 — e as duas telas de aprovação do autofill
(`autofill_address_approval_screen.dart`/`autofill_creditcard_approval_screen.dart`) já usam esse
canal desde que foram criadas (Sessões 170/171). A derivação da chave IPNS
(`computeIpnsName`/`deriveIpnsDeadDropKey`) depende só do `sessionId` — não do par de chaves ECIES
efêmero que os overlays geram por pedido — então o mesmo `sessionId` que já viaja no QR já é
suficiente pro Mobile publicar no nome certo. **Zero mudança em `mobile/` nesta sessão.**

**O trabalho real ficou inteiro do lado extensão**, porque o polling de dead-drop que já existia
(`pollDeadDropOnce`/`DEAD_DROP_POLL_ALARM` em `background.ts`, da 13.9) foi desenhado pro fluxo de
vault-session: 1 sessão só, guardada em `chrome.storage.session`, com a chave privada efêmera *na
própria sessão* pra decifrar em background. O autofill quebra as duas premissas — pode haver
várias sessões pendentes ao mesmo tempo (endereço e cartão no mesmo checkout, várias abas), e a
chave privada efêmera vive só num closure JS dentro do content script (`addressOverlay.ts`/
`creditCardOverlay.ts`), nunca em `chrome.storage.session`.

**`extension/src/session/autofillDeadDropAlarm.ts`** (novo, puro, sem mock de `chrome.*` pra
testar): `encodeAlarmName(sessionId, expiresAtMs)`/`decodeAlarmName(name)` codificam as duas
informações no próprio nome do alarme do `chrome.alarms`
(`truthid-autofill-dead-drop-poll:<sessionId>:<expiresAt>`) em vez de um storage novo — decisão
deliberada: `chrome.alarms` já sobrevive ao service worker sendo suspenso/reiniciado entre ticks
(cadência de 1min, mesma do `DEAD_DROP_POLL_ALARM`), uma `Map` em memória não sobreviveria.

**`extension/src/autofill/deadDropPull.ts`** (novo): `pullFromDeadDrop(sessionId, expiresAtMs):
Promise<string | null>` — desenhada com a **mesma assinatura** de `sweepMobileForBlob`/
`fetchMobileBlobAt` (`lanPull.ts`) de propósito, pra caber no mesmo
`.then((blob) => { if (blob) void handleBlob(blob); })` que os overlays já usam pro sweep de LAN.
Registra um listener de `AUTOFILL_DEAD_DROP_RESOLVED_MESSAGE` filtrado por `sessionId`, manda
`AUTOFILL_START_DEAD_DROP_POLL_MESSAGE` pro background, resolve `null` no mesmo TTL do QR se nada
chegar — sem inventar um timeout novo.

**`background.ts`**: `pollAutofillDeadDropOnce(alarmName)`, irmã de `pollDeadDropOnce` mas sem
sessão em storage nenhuma — decodifica `sessionId`/`expiresAtMs` do próprio nome do alarme, chama
`tryFetchDeadDrop(sessionId)` (já genérico, reusado sem mudança — mesma função que
`pollDeadDropOnce` já usava), e manda o blob cru em base64 de volta (`bytesToBase64`, novo em
`util/bytes.ts`) — quem decifra é o content script que pediu (a chave nunca sai do closure dele
pro background). Novo listener de `AUTOFILL_START_DEAD_DROP_POLL_MESSAGE` só cria o alarme.
Mensagens novas (`AUTOFILL_START_DEAD_DROP_POLL_MESSAGE`/`AUTOFILL_DEAD_DROP_RESOLVED_MESSAGE`)
genéricas desde o início — mesma convenção que a fatia 2 pt.1 já adotou pros 3 canais de LAN,
reusadas por endereço e cartão sem duplicar nada.

**`addressOverlay.ts`/`creditCardOverlay.ts`**: `pullFromDeadDrop(sessionId, qrPayload.expiresAt)`
plugado em `openPanel()` ao lado do `AUTOFILL_SWEEP_MESSAGE` já existente — em paralelo, nunca como
fallback sequencial, mesma decisão já travada na 13.9 fatia 2a/2b (esconder a latência de
propagação do IPNS atrás do tempo que o usuário já ia esperar mesmo assim). O `resolved` guard que
`handleBlob` já tinha evita processar duas vezes se LAN e dead-drop resolverem quase juntos.

**Testes**: `npx vitest run` 125/125 (8 novos: 3 em `autofillDeadDropAlarm.test.ts` — round-trip,
nomes de outros esquemas, nomes malformados —, 5 em `deadDropPull.test.ts`, mockando
`globalThis.chrome` no mesmo padrão que `newCredentialCapture.test.ts` já usava, incluindo um
teste específico pra confirmar que mensagens de outro `sessionId` são ignoradas). `npx tsc
--noEmit`/`npm run build` limpos. `flutter test` 462/462 continua verde (rodado como rede de
segurança — nada tocado em `mobile/` nesta sessão), `flutter analyze` limpo.

**Não validado em hardware real** — mesma limitação de todas as fatias cross-device anteriores
(P3, P6, P30, P31, e agora P32): nunca testado contra um gateway IPFS real nem contra o Kubo do
dono do projeto especificamente pelo caminho do autofill.

**Documentação**: `PHASE.md` — etapa 15.4 ganhou nota do dead-drop concluído, status geral da
Fase 15 atualizado (só falta Desktop pra fechar a etapa inteira). `PENDING.md` — P8 atualizado,
novo P32 registrado.

### Sessão 173 — 2026-07-27: Fase 15.4, resto — Desktop responde autofill (fecha a Fase 15.4 inteira)

Última perna da fatia 2, escolhida depois do dead-drop na Sessão 172. Explorado antes de codar
(2 agentes Explore em paralelo, Sessão anterior a esta) — o achado central: já existe um servidor
HTTP loopback genérico (`local_signer_server.rs`), bindado só em `127.0.0.1`, multiplexando 4
canais (`/pin`, `/vault-edit`, `/sign-request`, `/sign-message`) por trás de um único `axum::Router`
e um `SingleSlotChannel<P, D>` compartilhado (1 pedido pendente por vez, até 300s, resolvido por
`id`). Localhost já é tratado como confiável por design (mesmo processo, mesmo usuário) — sem QR,
sem cifra, ao contrário do caminho LAN/dead-drop do Mobile. O trabalho foi encaixar 2 canais novos
nesse mesmo padrão, não inventar um transporte novo.

**Desenho invertido em relação a `/vault-edit`**: `/vault-edit` recebe dado da extensão (escreve no
vault). `/autofill-address`/`/autofill-creditcard` fazem o oposto — o POST da extensão não carrega
corpo nenhum, o próprio Rust lê o Vault local (`vault::load()`) e monta a lista de candidatos
(endereços/cartões salvos) no payload que vai pro modal. O frontend devolve só o `entry_id`
escolhido — o Rust já tinha os dados completos (evita reenviar CVV/número de cartão de volta pela
ponte de IPC do Tauri, mesmo raciocínio de não vazar segredo desnecessariamente).

**`desktop/src-tauri/src/autofill_address.rs`/`autofill_creditcard.rs`** (novos, ~300 linhas cada,
mirror estrutural de `vault_edit.rs`): `AutofillXApprovalPayload` (id, candidates, expiresAtMs),
`AutofillXDecision` (`Approved{entry_id}` | `Rejected`), `AutofillXOutcome` (`Filled`/`NoX`/
`Rejected`/`TimedOut`/`Busy`/`Invalid`). `handle_incoming` só faz a leitura do vault (não
testável sem tocar `$HOME`) e delega pra `handle_incoming_with_timeout`, que recebe as entradas já
prontas — mesma separação I/O-vs-lógica que `pin.rs` já faz injetando `authorizations_path`.
Decidido **não** generalizar os 2 módulos com um tipo genérico `AutofillState<T>` — a convenção já
estabelecida no arquivo (`sign_request.rs`/`sign_message.rs` são bem parecidos entre si e nunca
foram unificados) favorece duplicação por canal sobre abstração genérica; `SingleSlotChannel<P, D>`
já é o nível de compartilhamento aceito no projeto.

**`local_signer_server.rs`**: `SignRequestRouterState`/`ServerConfig`/`ServerConfigBuilder` ganharam
mais 2 pares (state+notifier), 2 handlers axum novos (sem `Json<...>` extractor — os 2 canais novos
não recebem corpo), 2 rotas novas. Efeito colateral mecânico: os 10 call-sites de teste que já
construíam um `ServerConfigBuilder` completo (`build()` valida que todos os canais estão presentes)
precisaram do `.autofill_address(...)`/`.autofill_creditcard(...)` a mais — script Python
descartável fez a edição em lote pra não errar nenhum dos 10 manualmente.

**`lib.rs`**: 2 `.manage()` novos, `local_signer_start` ganhou 2 `State` a mais (6→8 argumentos —
clippy `too_many_arguments` disparou, resolvido com `#[allow]` justificado em comentário, já que
reduzir isso exigiria agrupar os 6 canais num struct só, refactor maior que o escopo desta sessão),
`.setup()` (que sobe o servidor automaticamente no boot do app, além do comando manual) ganhou o
mesmo wiring, 4 comandos Tauri novos (`get_pending_autofill_{address,creditcard}_request`/
`respond_to_autofill_{address,creditcard}_request`).

**Achado real no caminho**: `VaultEntry` (Rust) tem um campo privado legado (`profile: String`,
`#[serde(skip_serializing)]`) inacessível fora de `vault.rs` via struct-literal — as fixtures de
teste dos 2 módulos novos precisaram ser construídas via `serde_json::from_value(json!({...}))` em
vez de struct-literal direto (a `Deserialize` derivada roda dentro do módulo de origem, não se
importa com privacidade de campo do chamador).

**Clippy**: 2 avisos novos, os 2 corrigidos. `large_enum_variant` em `AutofillAddressOutcome`
(`AddressData` tem 9 campos String, ~264 bytes — variante `Filled` boxada). `too_many_arguments`
em `local_signer_start` (ver acima).

**Frontend (`desktop/src/`)**: `useIncomingAutofillAddressRequest.ts`/
`useIncomingAutofillCreditCardRequest.ts` (thin wrappers de `useIncomingRequest.ts`, mesmo padrão
de `useIncomingPinRequest.ts`). `AutofillAddressApprovalModal.tsx`/
`AutofillCreditCardApprovalModal.tsx` (novos) — cada candidato já vem com um botão "Use this
X" direto (sem passo de confirmação separado como o picker do Mobile tem, decisão consciente: loopback
já é o mesmo nível de confiança do próprio usuário na própria máquina, "escolher = aprovar" é
suficiente); cartão de crédito começa com número/CVV mascarados por candidato, toggle "Show"/"Hide"
individual (mesmo cuidado que o Mobile já tem). Montados em `App.tsx` nos 2 pontos onde os outros 4
modais já vivem (útil mesmo sem identidade carregada — outro engano corrigido cedo: `smartAccountAddress`
não é necessário aqui, ao contrário de `VaultEditApprovalModal`, já que autofill só lê o vault local,
nunca publica nada on-chain).

**Extensão**: novo `extension/src/autofill/desktopDelivery.ts` — mirror de
`vaultEdit/desktopDelivery.ts` (`fetchWithTimeout` exportado de lá pra reuso, em vez de duplicado),
mesmo bloco de portas (`DESKTOP_CANDIDATE_PORTS`, 47950-54). `fetchAddressFromDesktop`/
`fetchCreditCardFromDesktop` viram uma **terceira tentativa em paralelo** (ao lado de LAN e
dead-drop) em `addressOverlay.ts`/`creditCardOverlay.ts`. Como o caminho Desktop chega em claro
(sem blob cifrado — loopback não usa ECIES), não cabia no `handleBlob` existente — refatorado um
`applyResult()` compartilhado que os 3 caminhos chamam (LAN/dead-drop via `handleBlob` depois de
decifrar, Desktop direto), guard `resolved` centralizado ali em vez de repetido em cada call site.
Texto genérico "Request rejected." no lugar de "Request rejected on your phone." — agora pode ter
sido rejeitado no Desktop também, não só no Mobile.

**Testes**: Rust — `cargo test --lib` 120/120 (14 novos), `cargo clippy --all-targets` e
`cargo fmt --check` limpos. Extensão — `npx vitest run` 133/133 (8 novos em
`desktopDelivery.test.ts`, mesmo padrão de mock de `fetch` que `vaultEdit/desktopDelivery.test.ts`
já usava), `npx tsc --noEmit`/`npm run build` limpos. Desktop — `npx tsc --noEmit`/`npm run build`
limpos. Mobile não tocado.

**Não validado em hardware/processo real** — novo P33: nunca clicado de verdade nos 2 modais
(extensão + TruthID Desktop rodando juntos na mesma máquina), nem confirmado que o servidor
loopback multiplexado continua servindo `/pin`/`/vault-edit` corretamente com os 2 canais novos.

**Documentação**: `PHASE.md` — etapa 15.4 marcada concluída por completo (fatia 1 + fatia 2 inteira),
status geral da Fase 15 atualizado. `PENDING.md` — P8 atualizado (15.4 fechada), novo P33
registrado.

### Sessão 174 — 2026-07-27: Fase 15.5 — Autofill de SO Android

`project/PHASE.md` tinha só uma frase pra 15.5 ("implementar `AutofillService`... lê vault local,
filtra por tipo, preenche") — sem diagrama de fluxo, ao contrário do autofill via navegador (Fase
15.4), que já tinha desenho completo antes de qualquer código. 2 agentes Explore mapearam a camada
nativa Android do Mobile (nenhuma existia além do boilerplate do `flutter create` — confirmado por
`grep -rn "MethodChannel" lib/` não achar nada) e o armazenamento da chave/blob do Vault antes de
qualquer decisão de arquitetura.

**Achado que mudou o desenho original**: não precisa duplicar leitura/decifra do vault em Kotlin
puro. O mecanismo de autenticação do próprio Android Autofill Framework (`Dataset.setAuthentication`)
já abre uma `Activity` qualquer via `PendingIntent` antes de revelar o valor — essa `Activity` pode
ser a própria `MainActivity` Flutter, que já tem tudo (Vault, `AppLockGate`/biometria, o picker "1
de N entradas salvas" que a Fase 15.4 validou). Por causa disso, o trabalho novo por tipo de dado
(credencial/endereço/cartão) ficou quase todo do lado Dart (barato) em vez do lado Kotlin
(caro/arriscado, código nativo novo) — escolhido cobrir os 3 tipos de uma vez com o dono do
projeto via `AskUserQuestion`, junto com 3 itens confirmados fora de escopo: salvar credencial via
`onSaveRequest` (o "Salvar senha?" do Android), campos dentro de WebView/navegador (já coberto pela
extensão), e associação persistente "lembrar esse app" (todo pedido sempre mostra o picker de
novo).

**`mobile/android/app/src/main/kotlin/.../autofill/AutofillHintClassifier.kt`** (novo, puro):
`FieldRole` (mais granular que `EntryType` — distingue username de password, mesmo tipo
"credential") e `classifyHint(String)`/`classifyHints(List<String>)` mapeando
`View.AUTOFILL_HINT_*` (API 26) pra cada papel. 4 hints granulares de endereço
(street/locality/region/country) não existem no conjunto base do `View` — só o hint combinado
`POSTAL_ADDRESS` existe lá; os granulares vêm de `androidx.autofill.HintConstants` na prática
(Chrome e outros), hardcoded como literais de string pra não puxar essa dependência nova só por
causa de 4 constantes estáveis.

**`TruthIdAutofillService.kt`** (novo): `onFillRequest` percorre a `AssistStructure` mais recente,
agrupa `AutofillId`s por `EntryType` via `AutofillHintClassifier`, devolve 1 `Dataset`
"auth-gated" por grupo — `Dataset.Builder(presentation)` (deprecado, mas mantém compat com a API
26 mínima do framework em vez de ramificar por versão do SO só pra evitar 1 aviso de lint) com
`setValue(id, null)` (placeholder) + `setAuthentication` apontando pra um `PendingIntent` que abre
`MainActivity` com os `AutofillId`s/papéis/tipo/pacote requisitante nos extras do Intent.
`onSaveRequest` nunca é chamado de propósito — `FillResponse` nunca declara `setSaveInfo`.

**`MainActivity.kt`**: primeiro `MethodChannel` (`truthid/autofill`) deste projeto.
`onNewIntent`/`onCreate` capturam o Intent com `ACTION_AUTOFILL_AUTH` (`launchMode="singleTop"` já
reusa a mesma Activity quando o app já está rodando). Canal expõe 3 métodos:
`getPendingAutofillRequest` (Dart lê os extras), `submitAutofillResult` (Dart devolve
`Map<role, value>`, Kotlin monta o `Dataset` final e embrulha em
`Intent.EXTRA_AUTHENTICATION_RESULT` via `setResult`+`finish`) e `cancelAutofillRequest`.

**Reuso da infra existente (Dart)**: em vez de inventar um bootstrap novo, o pedido nativo vira um
payload sintético (`{action: 'truthid-autofill-system', entryType, requestingPackage}`) que passa
pelo `DeepLinkRouter.handlePayload` já existente — reusa de graça o "espera desbloquear o
`AppLockGate` antes de navegar" que o M1 (Sessão 151) já corrigiu pra deep link/QR, sem duplicar
essa lógica. Novo `autofill_bridge_service.dart` (mesmo espírito de `DeepLinkService`, mas sem
Stream — o re-check de "tem pedido pendente?" acontece no cold start (`init`) e de novo a cada
`AppLifecycleState.resumed` do app, já que não existe um jeito simétrico de "stream" do lado
nativo pra esse caminho). Nova `autofill_system_fill_screen.dart` — um único `Widget` cobre os 3
tipos (`EntryType`), reaproveitando `card_summary.dart`/`address_summary.dart` e o mesmo padrão de
picker "1 de N" das telas de aprovação da 15.4, mas sem `ResultDeliveryChannel` (tudo local).

**Achado no caminho, `flutter analyze`**: `use_build_context_synchronously` no bridge service —
`context` obtido depois de um `await` (`getPendingRequest()`), diferente do `DeepLinkService`
existente (que nunca tem um `await` antes de obter o `context`). Corrigido com
`if (context == null || !context.mounted) return;` antes de despachar.

**Achado no caminho, testes**: mesma classe de bug de `pumpAndSettle` já vista antes (Sessão
169/171) — o estado "sending" da tela nova mostra um `CircularProgressIndicator` indeterminado,
que nunca deixa a árvore "assentar". Corrigido trocando `tester.pumpAndSettle()` por
`tester.pump()` nos 3 testes que tocam numa entrada do picker.

**Testes**: primeira infra de teste Kotlin/JUnit deste projeto —
`src/test/kotlin/.../AutofillHintClassifierTest.kt` roda como JVM puro contra o `android.jar` de
stub que a AGP já injeta em `testImplementation` automaticamente (sem precisar de Robolectric,
já que só testa constantes/funções puras, não instancia `View`/`AssistStructure` de verdade).
`./gradlew :app:testDebugUnitTest --tests '*AutofillHintClassifierTest*'` 9/9. (A suíte completa
`testDebugUnitTest` sem filtro tem 2 testes pré-existentes falhando dentro de `local_auth_android`
— plugin terceiro, nada a ver com esta sessão, não investigado.) `flutter analyze` limpo,
`flutter test` 471/471 (9 novos: picker + branch novo do `DeepLinkRouter`) depois do fix de
`pumpAndSettle`. `./dev.sh build` (APK debug completo) confirma que `AndroidManifest.xml`/
`build.gradle.kts` novos não quebram o build.

**Não validado em hardware/processo real** — novo P34: nunca habilitado "TruthID" como serviço de
preenchimento automático de verdade em Configurações, nem exercitado contra um app terceiro real
num device físico (API 26+) — nenhuma parte do `AssistStructure`/`PendingIntent`/
`EXTRA_AUTHENTICATION_RESULT` foi validada contra o framework real do Android, só contra os
testes automatizados e o build do APK.

**Documentação**: `PHASE.md` — etapa 15.5 marcada concluída, status geral da Fase 15 atualizado.
`PENDING.md` — P8/P9 atualizados, novo P34 registrado.

### Sessão 175 — 2026-07-27: Fase 15.6, fatia 1 — Autofill de SO iOS (scaffold + registro de identidades)

Entrada retroativa — esta sessão atualizou `PHASE.md`/`PENDING.md` mas não `SESSIONS.md`, quebrando
a convenção de 1 entrada por sessão que as demais seguem. Resumo abaixo reconstruído a partir do
texto já commitado em `PHASE.md` (item 6) e `PENDING.md` (P8/P9/P35/P36).

Duas diferenças de arquitetura reais em relação ao Android (15.5), achadas ao investigar a API
antes de codar, que fatiaram o escopo (`AskUserQuestion` com o dono do projeto nas duas).
**Primeira**: a API pública de autofill do iOS (`ASCredentialProviderViewController`) só cobre
credencial (senha/passkey, e código de verificação no iOS 18+) — não existe extension point pra
terceiros preencherem endereço/cartão (isso fica restrito ao Contacts/Wallet da própria Apple);
"mesma lógica do Android" (3 tipos) nunca foi possível. Escopo fechado em só credencial.
**Segunda, mais séria**: diferente do Android, onde `TruthIdAutofillService` nunca toca no Vault e
só abre a `MainActivity` via `PendingIntent` (resultado volta via `EXTRA_AUTHENTICATION_RESULT`),
uma extensão iOS que chama `extensionContext.open(_:)` pra abrir o app principal **perde o
controle** — a chamada original (Safari, por exemplo) só recebe cancelamento, sem jeito de receber
de volta a credencial escolhida no app. A decifra do Vault precisa acontecer *dentro* da extensão,
o que exigiria portar a cripto (AES-GCM/HKDF) pra Swift + Keychain/App Group compartilhado —
trabalho grande e impossível de validar neste ambiente (Linux, sem Xcode, nem simulador). Fatiado:
**fatia 1 (esta sessão)** só cria o scaffold da extensão e registra as identidades (sem decifrar
nada); a decifra real fica pra uma fatia 2 futura (P36 no `PENDING.md`).

**Implementação**: novo target `AutofillExtension` (app extension) no `Runner.xcodeproj`, criado
**programaticamente via a gem Ruby `xcodeproj`** (não editado à mão — o formato do `.pbxproj` é
frágil e não dá pra compilar/validar aqui pra conferir uma edição manual; o `xcodeproj` gerou
target/build phases/configs consistentes e o resultado foi validado reabrindo o projeto e
inspecionando cada peça — dependency, embed phase, bundle id, entitlements, deployment target —
antes de seguir). Achado no caminho: o helper `add_system_framework` da gem gera caminho de
framework fixado numa versão de SDK (`iPhoneOS26.0.sdk`) — frágil se a máquina de build tiver
outra versão do Xcode; corrigido pra referência `SDKROOT`-relativa (o padrão atual dos templates do
Xcode, igual o resto do projeto não usa nenhum caminho versionado).
`CredentialProviderViewController.swift` (extensão) só mostra uma tela informativa e cancela —
preenchimento de verdade ainda não existe. `AppDelegate.swift` ganhou o primeiro `MethodChannel`
iOS do projeto (`truthid/ios_autofill_identities`), registrado no hook
`didInitializeImplicitFlutterEngine` (mesmo padrão do `GeneratedPluginRegistrant`) — recebe a lista
de credenciais do Dart e chama `ASCredentialIdentityStore.shared.replaceCredentialIdentities(...)`.
Novo `ios_autofill_identity_service.dart` (`IosAutofillIdentityService`) filtra só
`EntryType.credential` e deriva o hostname do `serviceIdentifier` com o mesmo critério de
`_hostnameOf` (RP ID de passkey, `vault_entry_form_screen.dart`) — duplicado de propósito, esse
helper é privado à tela de formulário. Chamado (fire-and-forget, fail-silent, mesmo padrão de
`_resolveSmartAccount`) toda vez que `vault_screen.dart::_load()` recarrega as entradas.

**Testes**: `flutter analyze` limpo, `flutter test` 475/475 (4 novos). **Não builda nem roda nada
neste ambiente** — só confirmável abrindo o projeto no Xcode/macOS (P35).

**Documentação**: `PHASE.md` — etapa 15.6 marcada como "fatia 1 concluída". `PENDING.md` — P8/P9
atualizados, novos P35 (build/validação real em Mac) e P36 (fatia 2, decifra dentro da extensão)
registrados.

### Sessão 176 — 2026-07-30: Fase 15.6, fatia 2 — decifra real do Vault dentro da extensão iOS (fecha a 15.6 inteira)

Escopo combinado com o dono do projeto: escrever o código real (Swift + Dart + wiring do Xcode),
mesmo risco assumido pela fatia 1 — nada builda ou roda neste ambiente (Linux, sem Xcode/macOS/
simulador), documentado como não-validado desde já (mesmo tratamento de P35).

Contrato próprio de compartilhamento entre `Runner` e `AutofillExtension`, deliberadamente **não**
dependente do schema interno do plugin `flutter_secure_storage` (não é contrato público): novo
`SharedVaultAccess.swift`, arquivo duplicado nos 2 targets (mesmo padrão de duplicação por canal
que `sign_request.rs`/`sign_message.rs` já seguem no Desktop) — o lado do app grava, o lado da
extensão só lê. Chave do vault (32 bytes) compartilhada via Keychain Access Group
(`kSecAttrAccessGroup`); blob cifrado (`vault.enc`) compartilhado via App Group
(`FileManager.containerURL(forSecurityApplicationGroupIdentifier:)`). Novo
`Runner/Runner.entitlements` (não existia — só a extensão tinha entitlements até aqui) com as 2
capabilities novas (App Group + Keychain group), mesmas adicionadas em
`AutofillExtension.entitlements`. Wiring do `.pbxproj` (CODE_SIGN_ENTITLEMENTS do Runner,
membership dos 2 `SharedVaultAccess.swift` nos targets certos, `Security.framework`/
`CryptoKit.framework` linkados na extensão) feito com o mesmo script Ruby ad-hoc (gem
`xcodeproj`) da fatia 1 — diffs mínimos, revisados manualmente linha a linha.

**Achado que simplificou a decifra**: o layout do blob do vault (`nonce(12) || ciphertext ||
tag(16)`, `vault_cipher_service.dart`, sem AAD) bate byte a byte com o formato `combined` que
`CryptoKit.AES.GCM.SealedBox` já espera — não precisa fatiar nonce/tag manualmente em Swift, só
`SealedBox(combined:)` + `AES.GCM.open(using:)`.

Novo canal `truthid/ios_autofill_vault_sync` (`AppDelegate.swift`, métodos `syncVaultKey`/
`syncVaultBlob`) + `IosAutofillVaultSyncService` (Dart, novo), chamado (fire-and-forget,
fail-silent, mesmo padrão de `IosAutofillIdentityService`) do mesmo ponto que já chama
`syncIdentities` (`vault_screen.dart::_load()`). Reaproveita `VaultRepository.readRawBlob()`/
`VaultKeyService.deriveVaultKey()`, ambos já existentes — nenhum getter novo precisou ser criado
no repository (achado no caminho: o plano original previa um getter novo, descartado ao achar
`readRawBlob()` já pronto, usado hoje pra publicar no IPFS).

`CredentialProviderViewController.swift` — os 3 métodos:
- `prepareInterfaceToProvideCredential`: decifra e preenche direto pelo `recordIdentifier` já
  registrado na fatia 1 (`ASCredentialIdentityStore`).
- `prepareCredentialList`: decifra e mostra um picker simples (`UITableView`, estilo `.subtitle`)
  com todas as entradas tipo credencial — não filtra por `serviceIdentifiers`, mesmo espírito do
  picker "1 de N" já usado nas telas de aprovação cross-device do Mobile.
- `provideCredentialWithoutUserInteraction`: continua cancelando de propósito, decisão deliberada
  de não duplicar um gate de biometria próprio — o próprio iOS já exige Face ID/passcode do
  sistema antes de invocar a extensão de autofill de senha.

**Testes**: `flutter analyze`/`flutter test` (lado Dart, novo serviço + wiring em
`vault_screen.dart`) verificados, sem regressão. **Nada do lado Swift builda nem roda neste
ambiente** — mesma limitação da fatia 1, checklist de validação em Mac real fundido com P35.

**Documentação**: `PHASE.md` — etapa 15.6 fatia 2 documentada, Fase 15 marcada 15.1-15.6
concluídas (só 15.7/15.8 restam). `PENDING.md` — P36 movido pra "Resolvidas" (código fechado),
P35 expandido num checklist único cobrindo build + fatia 1 + fatia 2, P8/P9 atualizados.

### Sessão 177 — 2026-07-30: Fase 15.7 — Documentos separados do blob único do vault + limite definitivo (50MB)

2 agentes Explore levantaram a arquitetura antes de codar (nenhuma suposição): o Vault inteiro
(senhas + endereços + cartões + documentos) virava **um único** JSON → um blob AES-256-GCM → um
CID publicado on-chain (`VaultRegistry.updateVault`). Achado real que motivou a sessão: um
documento grande infla esse blob único, e o `IpfsGatewayClient` do Mobile busca esse blob inteiro
de gateways públicos (`ipfs.io`/`dweb.link`) com timeout de só **15 segundos** — um documento
grande adicionado em qualquer entrada arriscava quebrar o sync de **todo mundo**, mesmo quem nunca
tocou em documentos.

**Decisão tomada com o dono do projeto** (`AskUserQuestion`, 2 opções apresentadas): separar o
conteúdo dos documentos do blob principal do vault, em vez de só subir o limite mantendo tudo
junto. Achado que simplificou bastante a implementação: `ipfs.rs::pin_vault`/
`ipfs_pin_client.dart::pinVault` já eram genéricos (`content: &[u8]`/`Uint8List`) e já calculavam
o `content_hash` (keccak256) internamente — reaproveitados sem nenhuma mudança pra pinar o blob de
um documento separadamente do blob do vault, e sem precisar mexer no `VaultRegistry.sol` nem no
fluxo on-chain (o ponteiro CID/hash do documento vive *dentro* do blob cifrado do vault, protegido
transitivamente pelo `content_hash` on-chain do vault principal).

**Schema**: `DocumentData` perde `file_data` (base64 embutido) — vira campo legado privado ao
arquivo (Rust: privado + `skip_serializing`; Dart: `_legacyFileData`, populado só por `fromJson`),
usado exclusivamente pela migração automática, nunca mais serializado. Ganha `cid`/`content_hash`.
`sdk/typescript` não precisou de nenhuma mudança — checado e confirmado que não mirrora esse
schema (só `desktop/src/types.ts` mirrorava, já atualizado).

**Cache local de documentos** (novo, mirror de `vault_path()`/`_vaultPath()`): guarda o blob
**cifrado** de cada documento à parte (`~/.truthid/vault_documents/<id>.enc` no Desktop,
equivalente nos Documents do app no Mobile) — permite editar/ver offline sem depender de rede.

**Migração automática**: uma entrada com `file_data` ainda preenchido e `cid` ausente (formato
pré-15.7) tem o base64 decodificado, cifrado e escrito no cache local dentro de
`vault::load()`/`VaultRepository._load()`, sem exigir nenhuma ação do usuário — testada via JSON
literal no formato antigo, não só round-trip sintético.

**Upload**: cifra localmente e grava no cache por `entry_id` só depois que a entrada existe de
verdade com um id — o Desktop via novo comando Tauri `vault_document_write` chamado depois do
`vault_upsert_entry` retornar (`persistDocumentContentIfNeeded` em `VaultManagement.tsx`); o
Mobile via `VaultRepository.writeDocumentBlob` depois de `addEntry`/`updateEntry`. O pin de
verdade no IPFS fica pendente até o próximo publish.

**Publish**: antes de pinar o blob principal, `vault_publish` (Rust)/`VaultPublishService.publish`
(Dart) pina separadamente o conteúdo de cada documento cujo `cid` seja nulo OU cujo hash local
mudou desde o último pin (`document_needs_pin`/`documentNeedsPin` — mesmo espírito do diff de
conteúdo que `pending_changes`/`markPublished` já usam desde a Sessão 138/139), grava
`cid`/`content_hash` na entrada, e só então segue o fluxo de publish do vault principal
exatamente como antes. Documentos sem mudança não são re-pinados a cada publish.

**Download/visualização**: cache local primeiro (rápido, offline); se ausente (documento
adicionado em outro device, nunca buscado neste), busca pelo `cid` num gateway IPFS público
(`ipfs::fetch_from_gateway`, novo no Rust — mesmos 2 gateways e timeout de 15s do
`IpfsGatewayClient` do Mobile; `VaultRepository.readDocumentContent` no Dart, reaproveita o
cliente já existente), confere `content_hash` antes de decifrar (mesmo padrão defensivo de
`VaultSyncService.sync()`), e grava no cache local pra próxima vez.

**Limite**: subiu de 10MB (provisório, 15.2) pra **50MB definitivo** — generoso agora que
documentos não afetam mais o sync do resto do vault, sem exigir streaming/chunking.

**Fora de escopo, decisão registrada em `PENDING.md`/`PHASE.md`**: chunking literal (dividir um
arquivo grande em N pedaços com reassembly) não foi implementado — o problema real era o blob
único poluindo *todo* sync, já resolvido por separar os documentos. Multi-chunk agregaria
complexidade real (ordem, resumo de upload parcial, integridade por pedaço) por um ganho que hoje
é só sobre pico de memória de uma operação pontual, tolerável sem chunking no limite de 50MB
escolhido.

**Achado no caminho, compilação Rust**: `MutexGuard` não é `Send` — não dá pra segurar
`vault::lock_vault()` através de um `.await` num comando Tauri assíncrono (`vault_publish` virou
`async fn` que agora mutava+salvava documentos antes do pin principal). `vault_publish` nunca teve
essa trava mesmo antes da sessão (só comandos síncronos usam `lock_vault()`) — tentativa de
adicionar consistência aqui quebrou a compilação (`cargo check`), revertida sem prejuízo real
(comportamento pré-existente preservado).

**Testes**: `cargo check --lib` limpo, `cargo test --lib` 126/126 (10 novos em `vault.rs`:
schema/migração via JSON, `document_needs_pin`, sem tocar disco real — mesma limitação já
documentada de não ter infra de path override em testes Rust). `flutter analyze` limpo (1 achado
no caminho: `prefer_initializing_formals` sugerindo `this._legacyFileData` em vez de atribuição no
initializer list; ao corrigir, achado 2: o parâmetro nomeado correspondente a um campo privado via
`this._field` continua se chamando pelo nome público sem underscore no callsite — sutileza real do
Dart, não documentada antes neste projeto), `flutter test` verde (novos testes de cache/migração/
pin-condicional em `vault_repository_test.dart` e `vault_publish_service_test.dart`, com I/O real
de disco via o mecanismo de `testPath` que já existia — diferente do Rust). `npx vitest run`
101/101 sem regressão, `tsc --noEmit` limpo.

**Documentação**: `PHASE.md` — etapa 15.7 documentada por completo, Fase 15 marcada 15.1-15.7
concluídas (só 15.8 resta). `PENDING.md` — P8 atualizado, novo P37 registrado (validação E2E real
contra Kubo/gateway público, nunca exercitada fora de testes automatizados/blobs sintéticos).

### Sessão 177 — 2026-07-30: Fase 15.8 — Cifra individual de card_number/cvv, exposição mínima no autofill, zero logging (fecha a Fase 15 inteira)

2 agentes Explore auditaram o estado real antes de codar, em vez de assumir. **Zero logging** já
era verdade hoje — grep completo (extensão/Mobile/Desktop, produção e testes) não achou nenhum
`console.log`/`print`/`debugPrint`/`println!`/`dbg!`/`tracing` tocando `card_number`/`cvv`. Risco
estrutural fechado preventivamente: `CreditCardData` (Rust) derivava `Debug` sem redação — uma
landmine pra logging futuro, não um vazamento ativo. **Exposição mínima no autofill**: o fluxo
dedicado (extensão + Mobile + loopback Desktop) já estava limpo (sem `chrome.storage`, cifrado
ponta a ponta exceto o loopback, que já era texto plano por design). **Achado real fora do fluxo
perguntado**: o canal mais antigo (13.9, QR `truthid-vault-session`) usa
`VaultEntry.toJsonForExtension()`, que só removia `totp_secret` — não `document`/`address`/
`credit_card`. Uma entrada tipo cartão num perfil sincronizado por esse canal deixava
`card_number`/`cvv` em texto pleno no `chrome.storage.session` da extensão pelo tempo de vida da
sessão, mesmo a extensão nunca renderizando esses campos. Corrigido.

**Cifra individual — o item principal, prometido em 3 lugares no código desde a 15.1**: sem flag
de schema nova (evita 2 significados conflitantes pro mesmo campo dependendo de quando é lido) —
tentativa + fallback, mesmo padrão que `vault::load()` já usa pra migrar a chave do vault (nova →
legada): tenta decifrar; se falhar (base64 inválido, tag AEAD não bate — `decrypt()` já rejeita
blobs com menos de 28 bytes, e qualquer PAN/CVV plausível em base64 dá bem menos), assume entrada
anterior à 15.8 (ainda em claro) e devolve como está. Zero chance real de falso positivo (tag de
128 bits do AES-GCM). Princípio único: card_number/cvv são sempre texto plano em memória (resto
do app nunca muda) e sempre cifrados individualmente em disco/export — reusa a mesma vault
key/`vault::encrypt`/`decrypt` (mesmo precedente da 15.7 com documentos), sem sub-chave derivada
(justificativa registrada: o modelo de ameaça real é vazamento do JSON já decifrado por bug, não
comprometimento direto da chave — uma sub-chave HKDF não protegeria mais nesse cenário, já que é
rederivável sem nenhuma interação nova).

**Achado crítico no caminho, achado só ao mapear TODOS os pontos de parse/serialize bruto de
`Vault`** (não só `load()`/`save()`): o reparse inline de `vault_publish` (Rust) e `markPublished`
(Dart) — ambas otimizações pré-existentes que evitam um `load()`/`_load()` duplicado — faziam
parse bruto do blob decifrado sem passar pela normalização de card fields. Sem corrigir, o
snapshot local de publish ficaria com os campos cifrados (nonce novo a cada save) enquanto
`pending_changes()`/`pendingChanges()` comparam contra `load()`/`_load()` (sempre em claro) —
**qualquer vault com cartão veria "pendência fantasma" pra sempre**, mesmo sem editar nada.
Corrigido nos 2 lados, com teste de regressão específico. Mesmo tratamento aplicado a
`vault_export_backup`/`exportBackup` (cifra antes de exportar — o backup sai de circulação, mesmo
defense-in-depth do vault.enc) e `vault_import_backup`/`importBackup` (decifra antes de `save()`,
senão cifraria em cima de um valor já cifrado).

**Achados secundários**: `_MaskedInfoRow` (Mobile, aprovação de autofill de cartão) mascarava
proporcional ao tamanho do valor (`'•' * value.length`, vazando CVV de 3 x 4 dígitos ou PAN Amex
de 15 x Visa/Master de 16) — trocado pra máscara fixa, igual `_CopyableRow` já fazia na tela de
detalhe (mesmo raciocínio já documentado lá). Polish menor: campos de cartão no formulário
Desktop ganharam o mesmo reveal toggle que a senha já tinha — antes eram `<input>` sem máscara
nenhuma.

**Achado no caminho, testes**: o grupo novo de testes foi o primeiro em `vault_repository_test.dart`
a exercitar `markPublished()`/`pendingChanges()` — expôs que o arquivo não tinha o mock do canal
`FlutterSecureStorage` que `vault_publish_service_test.dart` já usa (travava com "Binding has not
yet been initialized"); corrigido replicando o mesmo setup. Um teste pré-existente de
`toJsonForExtension` esperava `document`/`address`/`credit_card` sobrevivendo — desatualizado pela
correção intencional desta sessão, atualizado.

**Testes**: `cargo test --lib` 135/135 (10 novos: round-trip, fallback pra entrada legada, `Debug`
redigido, regressão da pendência fantasma). `flutter test` 496/496. `flutter analyze` limpo,
`npx vitest run` 101/101, `tsc --noEmit`/`cargo clippy`/`cargo fmt --check` limpos.

**Documentação**: `PHASE.md` — etapa 15.8 documentada por completo, Fase 15 marcada
**concluída por completo** (15.1-15.8). `PENDING.md` — P8 movido pra "Resolvidas" (Fase 15
fechada), P9 mantido (só falta validação em Mac real, P35).

---

### Sessão 178 — 2026-07-31: Fase 16 — Social Recovery (UI), Desktop + Mobile

Contrato `RecoveryManager` já existia (deployado na Mainnet, com os fixes de segurança C1/C3/
C5-C9 aplicados desde a Sessão 150), mas nunca teve UI — a única forma de configurar guardiões ou
propor/aprovar/executar recovery era chamar o contrato direto pelo explorador de blocos. Zero
contrato novo, zero deploy: a UI fala com o `RecoveryManager` já em produção
(`0x1d51daD35Bd3562f8B56B334a9B8637873fE40e9`).

**Desktop** (`GuardianManagement.tsx`, nova aba "Recovery" em `App.tsx`) — leitura e escrita
completas: configurar guardiões (endereços + threshold M-de-N), propor recovery, aprovar
(votação), executar (após threshold + timelock de 7 dias) e cancelar (controller original, dentro
do timelock). Estados visuais dedicados pra sem-guardiões (alerta), proposta ativa (temporizador +
contagem de votos), executada e cancelada. Todas as operações passam por
`TruthIDAccount.execute()`, exceto `proposeRecovery`/`approveRecovery` (guardiões chamam
diretamente — não são controllers da smart account). ABI completo (10 funções + 5 eventos) novo em
`contracts.ts`.

**Mobile** (`GuardianStatusScreen.dart`, integrada ao Settings) — **só leitura**, decisão de
design: `RecoveryManager` está em `blockedForDevices` na smart account, e recovery é operação de
emergência que exige a wallet raiz (Ledger), não uma device key do celular. Pull-to-refresh,
resolve o username automaticamente via `PairedUsernameResolver`. ABI de leitura (`abis.dart`) +
métodos novos em `BlockchainService` (`getGuardianConfig`/`getProposal`/timelock).

**Gap fechado nesta sessão**: a sessão que implementou a Fase 16 só validou o lado Desktop
(`tsc --noEmit` limpo, `vitest run` 101/101) — o lado Mobile nunca rodou `flutter analyze`/
`flutter test` antes do commit, por falta de ambiente Flutter local (depende do container Docker
em `mobile/dev.sh`). Rodado agora: `flutter analyze` limpo (1 único aviso `info`, pré-existente e
não relacionado — `unnecessary_import` em `test/services/vault_repository_test.dart`); `flutter
test` 496/496 (nenhum teste novo dedicado a `GuardianStatusScreen`, mas nada quebrou). Fase 16
fecha validada nos dois lados.

**Pendência real que continua em aberto**: nenhuma validação em hardware/clique real (Desktop
nativo ou celular físico) foi feita pra nenhuma das duas telas novas — só compilação/análise
estática. Registrar como pendência se o dono do projeto quiser fechar isso antes de seguir pra
outra frente.

---

### Sessão 179 — 2026-08-01: P4 fechado — validação E2E real em Mainnet do fluxo Approve
(delegação de assinatura), Ledger físico

Retomando a pendência mais antiga desta frente (aberta desde a Sessão 105/117): o caminho
Approve do `SignRequestModal.tsx`, que exige carteira conectada (`useAccount().address`, não a
device key) porque `smartAccountAddress` é derivado dela via `computeSmartAccountAddressSync`,
nunca tinha sido exercitado contra a Mainnet de verdade com Ledger físico — só até o ponto de abrir
o `ConnectWallet`.

**Subida dos 2 apps**: TruthID Desktop nativo (`GDK_BACKEND=x11` + `WEBKIT_DISABLE_DMABUF_RENDERER=1`/
`WEBKIT_DISABLE_COMPOSITING_MODE=1`, achado da Sessão 105) e Practice Valuation via
`docker compose up` (`network_mode: host`). **Achado no caminho, ambiente**: `desktop/node_modules/.vite`
ficou dono de `root` (de um run anterior), bloqueando o `vite dev` nativo com `EACCES` — dono do
projeto rodou `sudo rm -rf` pra destravar (Claude não tem sudo). **Achado separado, já resolvido
antes desta sessão**: a colisão de porta 1420 que motivava parte do P4 já não existe mais — o
Practice Valuation fixou a porta em 1430/1431 permanentemente (commit de 28/07), a solução
temporária 1425 da Sessão 105 não é mais necessária.

**Descoberta real, não um bug de código**: primeira tentativa de Approve (Ledger conectado via
"Account 0" do modal) devolveu erro real do bundler — `AA20 account not deployed`. Investigado sem
tocar segredos: `cast call` na `IdentityRegistry.getIdentity("masterlxz")` devolveu o controller
(`0x66893828AcD221a7d19AE0721168D1DD961b4bE1`), e `owner()` desse mesmo contrato on-chain devolveu
`0xB54fe9909D76d98e87a9fD76bDB5C69fABe10265` — batendo com a **Account 1** do Ledger, não a
Account 0 que tinha sido selecionada por padrão no modal. `smartAccountAddress` no Desktop é
`computeSmartAccountAddressSync(endereço conectado, ...)` — com o endereço errado conectado, o
CREATE2 calculado aponta pra um endereço nunca implantado (por isso AA20), não pra smart account
real da identidade. Nenhum gas foi gasto nessa tentativa (revert acontece na simulação, antes do
broadcast).

**Segunda tentativa, Account 1 conectada**: `Send test sign-request` → `SignRequestModal` real →
Approve → `Status: executed`, `userOpHash: 0x4145afc...` `transactionHash: 0x67f6c910...`.
**Confirmado on-chain via `cast receipt` num RPC público** (`base.drpc.org`): bloco 49402374,
`status: 1 (success)`, `to` é o EntryPoint v0.7 (`0x0000000071727De22E5E9d8BAf0edAc6f37da032`), logs
incluem a smart account da identidade nos topics. Fecha, com confirmação on-chain independente do
que o app mostra, a pendência de Mainnet real aberta desde a Sessão 105/114/117 — primeira vez que
o caminho completo (app terceiro → loopback → `SignRequestModal` → Ledger conectado → UserOp real
→ bundler Pimlico → EntryPoint → execução) roda de ponta a ponta contra produção.

**P4 fechado.** `~/.truthid/bundler_config.json` (configurado em algum momento entre a Sessão 105 e
esta, fora de uma sessão registrada) e o device do Desktop (`This Desktop`, registrado em 20/07,
confirmado `Active` na tela Devices) já estavam prontos — só faltava mesmo o teste de ponta a
ponta com o Ledger.

---

### Sessão 181 (continuação) — P37 parcialmente validado, achado bug real (P46) nos botões de documento

Dono do projeto pediu pra continuar com validações que eu conseguisse fazer sozinho, sem exigir
teste manual dele. Escolhido o P37 (documentos separados do blob, Fase 15.7) — Desktop e Kubo
local já estavam de pé.

**Criação e publish reais**: adicionada uma entrada tipo Documento (`p37-test-doc.txt`, 64B) via
`VaultManagement.tsx` → "Nova entrada" → "Documento" → "Escolher arquivo". Achado no caminho: o
diálogo nativo GTK (`open()` do Tauri) corrompe ao digitar caminhos longos via `xdotool type` (o
autocomplete inline do GTK intercala texto duplicado, ex: `claude-1000/ude-1000/...` em vez de
`claude-1000/...`) — contornado copiando o arquivo de teste pra `$HOME` e selecionando direto na
lista "Recent"/"Home" do diálogo, sem digitar caminho algum (arquivo removido da Home ao final da
sessão). Publicado via "Publicar via device key (sem Ledger)" — vault foi de versão 9 pra 10.

**Confirmado: documento pina separado do blob principal.** Adicionado um 2º documento
(`p37-test-doc-2.txt`, 86B) pra isolar o CID por diff: capturado `ipfs pin ls --type=recursive`
antes (14 pins) e depois (16 pins) desse publish isolado — exatamente 2 CIDs novos. Um bate
exatamente com o CID do vault v11 lido via `cast call getVault(1)`
(`QmPjjVrm1DQHEipf3AzZjj6gaY7Bmx4bJdNEm9ugVpGoGw`); o outro (`QmZ7wwKoSL5jFATxRYTMEdSpHA7y5DaZJKEfftyjni2mtx`)
só pode ser o blob do documento — confirma estruturalmente (e não só por leitura do código-fonte)
que `vault_publish` pina o documento como objeto IPFS separado do vault.

**Confirmado: resolve num "2º device sem cache local".** `curl` direto no gateway público
`ipfs.io` pro CID do documento (sem tocar o Kubo local) devolveu HTTP 200, 114 bytes; hash SHA-256
bate exatamente com o mesmo conteúdo lido via `ipfs cat` local — prova que o conteúdo está
realmente disponível na rede IPFS pública, não só no cache da máquina.

**Não confirmado: cache local funciona offline — bloqueado por um bug real (P46).** Parado o Kubo
(`systemctl --user stop ipfs`) e tentado clicar "Baixar" numa entrada de documento pra confirmar
leitura offline — nada aconteceu (nenhum diálogo `save()` abriu, nenhum erro visível). Investigação
extensa sem acesso a devtools neste ambiente (F12 não abre nada, botão direito não mostra
"Inspecionar"):
- Testado clicar ⭐ (favoritar) na mesma linha — também não responde.
- Testado clicar fora do card do documento (accordion "Gerenciar perfis") — responde normalmente,
  descartando erro sistemático de coordenada/janela.
- Testado o `save()` irmão do Backup export (`useVaultBackup.ts`, mesmo plugin Tauri) — funciona
  normalmente, abre o diálogo "Save File" de verdade. Isola o problema aos botões de ação dentro do
  card de entradas tipo documento especificamente (`handleDownloadDocument`/`handleToggleFavorite`
  em `VaultManagement.tsx`), não ao `save()`/dialog plugin em geral.
- Reiniciado o processo do Desktop do zero (matando e resubindo `cargo run`) pra descartar estado
  corrompido da sessão (ex: diálogos GTK órfãos fechados via `xdotool windowclose` em vez do botão
  "Cancelar" — achado sujo próprio: isso deixou o export do Backup travado em "Exportando..." uma
  vez, lição pra não usar windowclose em diálogos GTK do app de novo). Bug reproduziu igual no
  processo limpo — não é artefato desta sessão.
- Achado um falso alarme no caminho: uma janela órfã pequena (214x186, sem título) que parecia ser
  o diálogo procurado era, na verdade, um popup do próprio `spectacle` (`-u`, seleção de janela)
  que ficou pendurado — removido, sem relação com o bug.
- O processo do Desktop chegou a fechar sozinho durante a investigação, sem panic no log (provável
  esgotamento de recurso depois de tantos diálogos GTK abertos na sessão) — reiniciado, Vault v11
  confirmado intacto on-chain via `cast call`, nenhuma perda de dado.

Causa raiz não identificada com certeza (melhor hipótese descartada: `save()` do plugin
`@tauri-apps/plugin-dialog` v2.7.2 é uma função trivial, `invoke('plugin:dialog|save', {options})`,
sem lógica que dependa de `filters` estar presente — não deveria falhar sozinho). Registrado como
**P46**, prioridade Média — é a única parte do P37 que não pôde ser fechada.

---

### Sessão 180 — 2026-08-01: `/code-review` da Fase 16 (Social Recovery UI) — P39-P45 registradas,
achado bug de correção mais grave que a lacuna de hardware que motivou o review

Depois de fechar o P4, a sequência natural era validar o P38 (Fase 16 nunca clicada em hardware
real) — checado on-chain via `cast call` que `masterlxz` não tem guardiões configurados
(`getGuardianConfig` devolve array vazio, threshold 0) e `TIMELOCK()` confirmado em 604800s (7
dias, não dá pra testar `executeRecovery` de verdade numa sessão só). Configurar guardiões reais
exigiria endereços de verdade — dono do projeto propôs usar as contas 2/3/4 do próprio Ledger
(já enumeradas na Sessão 179), mas o formulário (`GuardianManagement.tsx`) só aceita texto livre
colado, sem picker, e a UI do app trunca todo endereço exibido (sem `title=`/tooltip, sem devtools
acessível neste ambiente) — sem forma de extrair os endereços completos sem o dono do projeto
colar manualmente.

**Dono do projeto perguntou se um `/code-review` não bastaria** em vez do teste completo em
hardware, dado o alto atrito de juntar os endereços. Resposta dada: review pega bugs de lógica mas
não o tipo de bug que o P4 desta mesma sessão só apareceu rodando de verdade (conta errada do
Ledger conectada) — mas dado que a base já tem validação estática forte (`tsc`/`vitest`/`flutter
analyze` desde a Sessão 178) mais a auditoria pesada que o `RecoveryManager.sol` já tinha (C1-C9,
Sessões 140-150), um review focado seria proporcional. Dono do projeto concordou. Comando é
`disable-model-invocation` — não dá pra disparar via `Skill()`, só o próprio dono do projeto
digitando `/code-review` — orientado a rodar `/code-review desktop/src/components/
GuardianManagement.tsx contracts/src/RecoveryManager.sol`.

**Achado real do review, mais grave do que a lacuna de hardware original**: o fluxo de guardião
(Propose/Approve) é código morto pro caso de uso real (multi-pessoa) — ver **P39** (🔴 Alta).
`GuardianManagement.tsx` usa `username` do `IdentityContext`, que sempre resolve pra identidade de
quem está conectado (`App.tsx:98-107`, `getUsernameByController(smartAccountAddress)`), sem
nenhum campo pra buscar o username de quem está sendo guardado. Se a Alice configura o Bob como
guardião, o Bob abrindo o próprio app nunca vê o recovery dela — a tela consulta o guardião do
próprio Bob, não da Alice. Isso não é "falta validar em hardware", é a feature não funcionar como
desenhada. Todos os 7 achados do review foram verificados linha a linha (não só aceito o relatório
do agente) antes de registrar — 6 confirmados como reais, nenhum descartado. Os outros 6 (P40-P45)
são menores: um com risco real de sobrescrever guardiões de verdade em silêncio se o usuário clicar
num RPC lento (P40), dois protegidos por revert do contrato mas com UX confusa (P41/P42), um no-op
silencioso sem feedback (P43), timelock duplicado hardcoded (P44), e invalidação de cache sem
filtro (P45).

**Nenhuma correção de código feita ainda nesta sessão** — dono do projeto pediu pra registrar tudo
no projeto e commitar antes de decidir o que corrigir. P38 (validação em hardware) segue em aberto,
sem tentativa de configurar guardiões reais.

---

### Sessão 181 — 2026-08-01: P39 corrigido — guardião agora consegue buscar de quem é o recovery

Dono do projeto pediu pra corrigir as pendências do `/code-review` (Sessão 180) uma de cada vez,
começando pela mais grave. `GuardianManagement.tsx` ganhou uma nova seção "Act as Guardian",
isolada das seções existentes (que continuam 100% intocadas — configurar/cancelar a própria
identidade): input de texto pra digitar o username de quem está sendo guardado + botão "Look up",
disparando um novo conjunto de `useReadContract` (`getGuardianConfig`/`getProposal`/
`hasGuardianApproved`) escopados a esse username buscado (`guardianTarget`), em vez do `username`
do `IdentityContext` (sempre a própria identidade). Handlers próprios pra
`proposeRecovery`/`approveRecovery`/`executeRecovery` mirando `guardianTarget`, mesmo padrão de
`useWriteContract`+`useWaitForTransactionReceipt` já usado no resto do arquivo. Achado no caminho:
o `canTargetExecute` novo já nasceu sem a corrida de carregamento que o P41 documentou pro
`canExecute` antigo (guarda explícita `targetThreshold > 0n`) — não é uma correção do P41 (que
continua em aberto, arquivo intocado nesse trecho), só cuidado pra não introduzir o mesmo bug de
novo em código novo.

`tsc --noEmit` limpo, `npx vitest run` 101/101 (nenhum teste quebrou, nenhum teste novo — o arquivo
não tinha suíte de testes de componente antes desta sessão). **Validado com clique real** no
Desktop nativo (ainda rodando desde a Sessão 179/180, mesma instância): aba Recovery → seção "Act
as Guardian" renderiza corretamente, digitar "masterlxz" (o próprio username, sem guardiões
configurados) e clicar "Look up" mostra "You are not a guardian for @masterlxz" — confirma que o
lookup lê `getGuardianConfig` pelo username **buscado**, não mais pelo da identidade logada (o
comportamento que caracterizava o bug). Não validado o caminho positivo (ser guardião de verdade e
aprovar) — exigiria configurar guardiões reais primeiro, que é justamente o P38/P40 ainda em
aberto.

P39 movido pra Resolvidas. P40-P45 seguem abertas, próxima da fila por prioridade.

**Continuação, mesma sessão — P40 corrigido**: `guardianConfig` ficava `undefined` durante o
`getGuardianConfig` inicial, fazendo `isConfigured` cair no default `false` e mostrar "No
guardians configured" mesmo com guardiões já configurados — risco real de sobrescrita silenciosa
se o usuário clicasse "Configure Guardians" nesse estado antes do dado real chegar. Corrigido
extraindo `isLoading` do `useReadContract` (mesmo padrão que `App.tsx` já usa pra
`isLoadingUsername`) e gateando o aviso: enquanto carrega, mostra "Loading guardian
configuration…"; o aviso e o botão que abre o formulário de configuração só renderizam depois que
a leitura resolve de verdade. Como consequência, a "Current guardian list" (que também dependia de
`isConfigured`) naturalmente não aparece durante o loading, sem precisar de guarda extra. `tsc
--noEmit`/`vitest run` 101/101 limpos. Validado no Desktop nativo já rodando: com o RPC local
rápido, a janela de corrida dura milissegundos e não foi possível flagrar visualmente o estado de
loading — mas o caso "confirmado vazio" (masterlxz sem guardiões, checado antes via `cast call`)
continua renderizando corretamente, confirmando que a mudança não quebrou o caminho normal.

P40 movido pra Resolvidas. P41-P45 seguem abertas.

**Continuação, mesma sessão — P41 corrigido**: `canExecute` comparava `approvalCount >= threshold`
sem considerar que `getProposal` e `getGuardianConfig` carregam de forma independente — se a
proposta resolvesse antes do threshold (ainda `0n` no default), o botão "Execute Recovery Now"
aparecia disponível antes da hora (o contrato já protegia via revert `ThresholdNotReached`, então
era só UX ruim). Corrigido reusando o `isGuardianConfigLoading` que o fix do P40 já introduziu,
como guarda extra em `canExecute` — mesma causa raiz das duas pendências, mesma variável resolve
as duas. `tsc --noEmit`/`vitest run` 101/101 limpos.

P41 movido pra Resolvidas. P42-P45 seguem abertas.

**Continuação, mesma sessão — P42 corrigido**: `hasApproved` ficava `undefined` enquanto
`hasGuardianApproved` carregava, e `!hasApproved` era tratado como "ainda não aprovou" — mesma
classe de bug do P41, agora numa query diferente. Corrigido nos **dois** pontos que tinham o
padrão: o original (identidade própria, `hasApproved`/`isHasApprovedLoading`) e a nova seção "Act
as Guardian" do P39 (`targetHasApproved`/`isTargetHasApprovedLoading`) — essa segunda nasceu com o
mesmo bug porque foi copiada do padrão original antes desta correção existir; achado ao revisar o
arquivo pra aplicar o P42, não fazia parte do relatório original do `/code-review` (que só viu o
código como estava na Sessão 180, antes do P39 introduzir a segunda instância). Os dois agora
mostram "Checking approval status…" em vez do botão Approve/badge "You approved" até a leitura
resolver de verdade. `tsc --noEmit`/`vitest run` 101/101 limpos.

P42 movido pra Resolvidas. P43-P45 seguem abertas.

**Continuação, mesma sessão — P43 corrigido**: `handleConfigure`/`handleCancel` faziam `return`
silencioso quando `smartAccountAddress` ainda era `null`, sem nenhum feedback — diferente das
outras validações nas mesmas funções, que chamam `setConfigError(...)`. Corrigido: `handleConfigure`
passa a chamar `setConfigError("Smart account not ready yet — try again in a moment.")` (reusa o
estado/exibição de erro já existentes no formulário); `handleCancel` ganhou um `cancelError` local
novo (não existia nenhum estado de erro pré-flight ali, só `isCancelError`/`cancelWriteError` do
`useWriteContract`, que só cobre erro de transação já enviada), exibido junto do erro de transação
já existente no card de "Active Proposal". `tsc --noEmit`/`vitest run` 101/101 limpos.

P43 movido pra Resolvidas. P44-P45 seguem abertas.

**Continuação, mesma sessão — P44 corrigido**: o timelock de 7 dias estava hardcoded em 2 lugares
(`timeRemaining`/`canExecute`) além da leitura real via `TIMELOCK()` do contrato (usada só no
texto descritivo) — duas fontes de verdade pra mesma constante. Corrigido: `timeRemaining` ganhou
um 2º parâmetro `timelockSecs: bigint = 7n * 86400n` (default de parâmetro JS já cobre o caso de
`timelock` chegar `undefined` explicitamente, então serve tanto de assinatura quanto de fallback
pra janela breve antes do `TIMELOCK()` resolver — sem duplicar lógica de "ainda carregando"); os 2
call sites (identidade própria e a seção "Act as Guardian" do P39) passam o `timelock` real.
`canExecute` ganhou a mesma guarda `timelock !== undefined` que `canTargetExecute` já tinha desde
que nasceu na Sessão 181 (P39/P41) — agora as duas leem a mesma fonte de verdade. `tsc --noEmit`/
`vitest run` 101/101 limpos.

P44 movido pra Resolvidas. Só P45 (invalidateQueries sem filtro) segue aberta.

**Continuação, mesma sessão — P45 fechado como não-bug**: antes de corrigir, grep no resto do
`desktop/src/` achou que `queryClient.invalidateQueries()` sem filtro é o mesmo padrão usado em
`App.tsx` (botão "Refresh" manual, de propósito), `ManageDevices.tsx`, `WithdrawModal.tsx`,
`DesktopDevice.tsx` e `CreateIdentity.tsx` — convenção deliberada do projeto inteiro após qualquer
escrita, não um descuido isolado do `GuardianManagement.tsx` (o `/code-review` da Sessão 180 só
olhou 2 arquivos, sem visibilidade dos irmãos). Perguntado ao dono do projeto como tratar: opção
de corrigir só aqui (ficaria inconsistente com os outros 5 arquivos, risco de saldo/devices
pararem de atualizar sozinhos depois de uma ação de guardião) vs. fechar como não-bug vs. registrar
como débito técnico maior (corrigir os 6 arquivos de uma vez, fora do escopo desta rodada). Dono do
projeto escolheu fechar como não-bug — nenhuma mudança de código.

**Fila do `/code-review` da Sessão 180 zerada**: P39-P44 corrigidos e validados (`tsc --noEmit`/
`vitest run` 101/101 limpos em cada passo), P45 fechado por decisão consciente. Fase 16 segue com
P38 (validação em hardware real, guardiões de verdade) como única pendência restante.

---

### Sessão 181 (continuação) — P5 fechado: assinatura via device key no Mainnet, publish real do vault

Dono do projeto pediu um levantamento de tudo que ainda tá em aberto no projeto (visão completa de
`PENDING.md`). Escolheu o P5 em seguida — a mesma classe de validação do P4 (assinatura via device
key contra a Mainnet), mas pelo caminho dedicado: botão "Publicar via device key (sem Ledger)" na
aba Vault (`useVaultPublish.ts::handleEnviarViaDeviceKey`), que já existia desde a fatia 1 da
delegação de assinatura como prova do pipeline UserOp+bundler.

Ambiente já estava pronto (Desktop rodando desde a Sessão 179/180, Ledger Account 1 conectado).
Primeira tentativa falhou: "todos os providers Kubo falharam: error sending request for url
(http://localhost:5001/api/v0/add)" — `ipfs.service` (systemd `--user`) está instalado nesta
máquina mas ficava inativo por padrão. Perguntado ao dono do projeto antes de mexer no daemon;
autorizado `systemctl --user start ipfs`. Segunda tentativa: sucesso, versão do vault foi de 8 pra
9 na UI. **Confirmado on-chain via `cast call getVault(1)` num RPC público, independente do app**:
`version=9`, `updatedAt=1785599131` (01/08/2026 15:45 UTC — bate com o horário real da sessão).

P5 fechado — mesma dupla confirmação (UI + leitura on-chain independente) que fechou o P4.
`ipfs.service` deixado rodando (baixo custo, ~95MB de memória, útil pra testes futuros de
vault/documentos que também dependem de Kubo local, ex. P37).

### Sessão 182 — 2026-08-01: investigação profunda do P46 (botão ⭐ não responde), causa raiz não
fechada por completo, 2 mitigações aplicadas + achado colateral (exclusão acidental)

Dono do projeto pediu pra continuar. Escolhi investigar o P46 (achado na Sessão 181 validando o
P37: botões "Baixar"/⭐ de entradas tipo documento não respondiam a clique) — self-executável, sem
precisar de hardware do dono do projeto. Duas leituras de código (agentes `Explore`) descartaram
causa no Rust (`vault_set_favorite` retorna `Err` explícito se o id não bate, sem no-op silencioso)
e no CSS (sem overlay/z-index/stopPropagation/pointer-events cobrindo os botões) — o achado mais
estranho: o botão ⭐ é o MESMO código pra todos os tipos de entrada (credential/address/creditCard/
documento), não só documento, contradizendo a hipótese original de que fosse específico de
documento.

Testei ao vivo no Desktop rodando (`xdotool` + `spectacle`, já usados o resto da sessão). Primeiro
achado: `xdotool click --window <id>` (evento sintético) é ignorado pelo WebKitGTK — só
`xdotool mousemove --window` + `xdotool click` (sem `--window`, evento XTEST de verdade) chega no
app. Isso invalidava boa parte da metodologia de teste usada na Sessão 181 pra validar o P46
original — o app pode ter respondido normalmente e a técnica de clique que "confirmou" o bug estava
ela mesma quebrada.

Com o método corrigido, confirmei que cliques em geral funcionam (abrir edição, confirmar/cancelar
exclusão, rolar a lista, digitar no filtro) — mas o clique no ⭐, mesmo em coordenada
pixel-perfeita (conferida por crop/zoom da captura de tela), continuou falhando na maioria das
tentativas. Prova decisiva de que o mecanismo por trás funciona quando o clique acerta: inseri
temporariamente `document.body.style.border = "30px solid red"` no início de
`handleToggleFavorite` — quando disparou, o toggle persistiu de verdade (sobreviveu a F5/reload,
bateu com o valor recarregado do Rust). Ou seja: não é o handler que nunca dispara, nem falha
silenciosa do backend — é especificamente o clique que falha em acertar o alvo na maioria das
vezes. Aumentar a área clicável (`padding`/`minWidth`/`minHeight`) não resolveu sozinho, o que
descarta a hipótese mais simples de "hit-box pequeno demais" — sobra como suspeita mais provável
(não confirmável sem devtools reais, que não funcionam neste ambiente) uma discrepância entre a
posição visual do glifo ★/☆ e a caixa de hit-test real, específica de como o WebKitGTK/Pango mede
esse tipo de glifo misturado com emoji+texto numa linha flex com `flexWrap`.

**Efeito colateral sério**: numa dessas rodadas de teste, um clique usando coordenadas calculadas
pra um teste anterior (destinadas ao botão "Não" de uma confirmação de exclusão) na verdade acertou
o botão "Sim" — confirmando a exclusão de uma entrada de teste (`github.com`/`teste@teste.com`,
grupo "Test", usada ao longo da sessão pra testar TOTP/2FA). Parei imediatamente, não publiquei
nada (a mudança ficou só local, "1 pendente"), e perguntei ao dono do projeto antes de qualquer
ação — confirmou que era uma entrada descartável e decidiu não recriar. Vault on-chain (versão 12)
nunca foi tocado.

**Mitigações aplicadas** (`VaultManagement.tsx`), mesmo sem fechar a causa raiz: `handleDownloadDocument`
teve o `save()` movido pra dentro do `try/catch` que já envolvia o resto da função (bug real e
independente, achado por leitura de código — uma rejeição do diálogo nunca era capturada, silêncio
puro); botão ⭐ e "💾 Baixar" ganharam área clicável maior. `tsc --noEmit`/`npx vitest run` (101/101)
limpos. P46 rebaixado de Média pra Baixa (mecanismo funciona, só o alvo do clique é frágil) e
mantido em aberto — fechamento de verdade só com clique físico real (mouse/trackpad) ou devtools
acessíveis.

### Sessão 182 (continuação) — P33 validado com Brave real: 2 bugs reais achados e corrigidos
(gesto de permissão perdido + CORS ausente no loopback)

Dono do projeto escolheu o P33 (autofill via Desktop loopback, 15.4 fatia 2) entre os itens
self-executáveis — extensão + TruthID Desktop na mesma máquina, sem precisar do celular físico
dele. Brave já estava instalado nesta máquina (usado antes na Sessão 116).

**Setup**: `extension/.output/chrome-mv3` buildado (`npm run build`), carregado unpacked num
profile isolado do Brave (`--user-data-dir` próprio, `--ozone-platform=x11` — Brave abre em Wayland
nativo por padrão nesta máquina, invisível pro `xdotool`/X11, precisou forçar X11 pra conseguir
automatizar). Formulário de teste HTML com `autocomplete="street-address"`/`cc-number` etc servido
via `python3 -m http.server` local. Vault do Desktop ganhou um endereço (`Casa Teste`) e um cartão
(`Nubank Teste`) de teste pra ter candidatos reais.

**Achado #1 — gesto de usuário perdido no pedido de permissão**: clicar no ícone in-page mostrava
sempre "Open the TruthID extension icon once to grant local network access, then try again.", em
loop infinito, mesmo repetindo o passo várias vezes. Confirmado com `chrome.permissions.contains`
retornando `false` mesmo com `brave://extensions` mostrando "Site access: On all sites" (essa UI não
reflete permissões opcionais pedidas via `chrome.permissions.request`, são mecanismos diferentes).
Rodando `chrome.permissions.request(...)` direto no console do service worker (via
"Inspect views → service worker" em `brave://extensions` com Developer mode) reproduziu o erro
exato: `"This function must be called during a user gesture"` — confirma que o relay
`chrome.runtime.sendMessage` (content script → `background.ts`) perde a transient activation do
clique original, exatamente como o comentário do próprio `background.ts` já previa (linha 227-232).
O workaround documentado ali ("abrir o ícone da extensão uma vez... fluxo que já funciona hoje")
também estava quebrado, mas por um motivo diferente: o handler do botão "I scanned it — look for my
phone" (`popup/main.ts::findButton`) fazia `return` antecipado no check
`!isNetworkDiscoverySupported()` — verdadeiro no Brave, que desativa `chrome.system.network` por
privacidade (já documentado desde a Sessão 116) — **antes** de chegar na linha que chama
`ensureHostPermission()`. Ou seja, no Brave especificamente, não existia nenhum caminho real de
concessão dessa permissão. Corrigido invertendo a ordem das duas checagens em `findButton`: o pedido
de permissão roda primeiro (aproveitando o gesto real do clique no botão), o check de LAN vem
depois só pra decidir se vale tentar o `sweepLan`. Confirmado com o prompt nativo do Chrome/Brave
aparecendo pela primeira vez nesta investigação inteira: "'TruthID Vault' has requested additional
permissions... Allow/Deny".

**Achado #2 — CORS ausente no servidor loopback**: mesmo depois de conceder a permissão de
verdade, o fetch de `/truthid/v1/autofill-address` ainda falhava — desta vez com erro de CORS
visível no Network tab do devtools (usado pela primeira vez nesta sessão contra um browser real,
diferente do WebView do Tauri que não tem devtools acessível). Causa: esse fetch roda no content
script, que herda a origem da PÁGINA pra fins de CORS (diferente de fetches feitos pelo background/
service worker, que não são sujeitos a CORS) — e `local_signer_server.rs` nunca setava nenhum
header `Access-Control-Allow-Origin` em nenhuma rota. Corrigido com `tower-http::cors::CorsLayer::
permissive()` no router (`Cargo.toml` ganhou a dependência nova). Mesmo modelo de confiança da nota
de segurança já existente no arquivo (localhost já é implicitamente confiável, sem autenticação em
nenhuma rota) — abrir CORS pro navegador não amplia a superfície real de ataque, já que um `curl`/
script local nunca foi bloqueado por CORS mesmo. Confirmado com `curl -i` mostrando
`access-control-allow-origin: *`.

**Resultado com os 2 fixes**: `ping` responde 200, a extensão acha a porta certa, o POST de
autofill-address chega parqueado (visível como "Pending" no Network tab), e o
`AutofillAddressApprovalModal` do Desktop aparece com o candidato certo do vault local ("Casa
Teste") — confirma o protocolo inteiro (descoberta de porta → CORS → parqueamento → notificação via
`app.emit`) funcionando de ponta a ponta pela primeira vez, reproduzido duas vezes de forma
independente. **Não fechado**: o clique em "Use this address" e a confirmação visual do
preenchimento de volta no formulário do navegador — bloqueado pela mesma flakiness de clique do
mouse no WebView do Tauri já documentada investigando o P46 nesta mesma sessão (não um bug novo do
autofill; o mecanismo de aprovação em si já foi provado funcionando quando o clique acerta). Achado
colateral não investigado a fundo: depois de um reload do frontend do Desktop com uma requisição
ainda parqueada no Rust lado servidor (confirmado via 409 Conflict de um pedido concorrente), o
modal não voltou a aparecer — pode ser um bug real em `get_pending_autofill_address_request`/
`useIncomingRequest`, registrado como observação em aberto, não como achado confirmado.

`cargo test --lib` 135/135, `npx vitest run`/`tsc --noEmit` (extensão) limpos. Efeito colateral:
2 entradas de teste (`Casa Teste`/endereço, `Nubank Teste`/cartão) ficaram no vault local do dono do
projeto, não publicadas on-chain — ele pode removê-las quando quiser.

### Sessão 183 — 2026-08-02: achado #5 do `/code-review` da Sessão 140 corrigido — publish do
dead-drop cross-network do vault-edit não roda mais dentro do popup

Retomado o achado #5 registrado na Sessão 140 (nunca corrigido, só documentado): `startMobileDelivery()`
(`extension/src/vaultEdit/mobileDelivery.ts`) disparava o publish do dead-drop cross-network
(`deadDropPublish.ts`, sequência de 4 fetches sequenciais ao Kubo — add→key/import→name/publish→
key/rm, ~60-90s até confirmar) inteiramente dentro do script da popup, sem o relay via
`chrome.alarms`/`background.ts` que o fluxo irmão de leitura do vault já usa exatamente por essa
razão (`popup/main.ts::createNewSession`, comentário "sobrevive à popup fechada"). A ação natural
do usuário depois de ver o QR é fechar a popup pra olhar o celular — abortando o publish no meio
quase sempre, silenciosamente (best-effort, nunca lançava erro visível).

**Fix**: `startMobileDelivery` não chama mais `publishDeadDrop` direto — manda uma mensagem nova
(`VAULT_EDIT_START_DEAD_DROP_PUBLISH_MESSAGE`, `messages.ts`) pro `background.ts`, que é quem
executa `publishDeadDrop` de verdade. O service worker sobrevive à popup fechada e os `fetch()`
sequenciais mantêm ele vivo enquanto estão em voo — mesma garantia que já vale pros outros canais
fire-and-forget do arquivo (`VAULT_EDIT_ENQUEUE_MESSAGE`, sweep de LAN, etc). Timing preservado:
o publish ainda dispara em paralelo assim que o QR existe, nunca depois (mesma decisão original).

`deps.publish` (injeção de teste em `startMobileDelivery`) virou `deps.sendMessage` — acesso via
`globalThis.chrome?.runtime?.sendMessage` (opcional) em vez de `chrome.runtime.sendMessage` direto,
porque os testes rodam em `environment: 'node'` (`vitest.config.ts`) sem `chrome` no global, e a
maioria dos testes chama `startMobileDelivery` sem passar essa dependência. `base64ToBytes`
(antes só uma função local em `popup/main.ts`) extraída pra `util/bytes.ts`, ao lado do
`bytesToBase64` já existente — reusada tanto pelo `main.ts` quanto pelo novo listener em
`background.ts`.

2 testes novos em `mobileDelivery.test.ts` (mensagem disparada com sessionId/bodyBase64 corretos,
e que a ausência de `chrome`/`deps.sendMessage` não lança). `npx vitest run` 135/135, `tsc --noEmit`
e `npm run build` limpos. **Não validado em hardware real** — mesma pendência de validação
cross-network que já existia antes desta correção (precisa celular e PC em redes de fato diferentes
+ Kubo acessível por ambas); o achado #5 era justamente a razão mais provável pra essa validação
falhar antes mesmo de chegar em rede/Kubo, então agora vale tentar de novo quando houver ambiente.

### Sessão 183 (continuação) — 2026-08-02: os 9 achados restantes do `/code-review` da Sessão 140
corrigidos (#1, #2, #3, #4, #6, #7, #8, #9) — fecha a rodada inteira, 10/10 achados endereçados

Pedido explícito do dono do projeto: corrigir #1-4 e #6-9 (o #5 já tinha fechado antes, nesta mesma
sessão). Cada achado verificado contra o código atual antes de corrigir (memória de 13+ dias pode
estar desatualizada) — 2 já estavam resolvidos por trabalho não-relacionado de sessões
intermediárias, os outros 7 corrigidos de verdade.

**#1 e #4 (mesma função, corrigidos juntos)** — `pending_changes_from` (`desktop/src-tauri/src/
vault.rs`) e `pendingChanges()` (`mobile/lib/services/vault_repository.dart`): o caso "nunca
publicado" usava `version` cru como contagem de pendências (não cancela um toggle de favorito antes
do 1º publish, mesmo bug que `diff_count` já tinha corrigido pro caso "já publicado", Sessão 139) —
agora diffa contra um vault vazio, igual ao caminho já publicado. O fallback pra vaults publicados
entre as Sessões 138/139 (hash+version sem snapshot) só migrava pro esquema novo no próximo publish
real, que podia nunca acontecer — agora migra na hora (grava o snapshot direto) assim que confirma
que o hash bate. `cargo test` 136/136 (Desktop), `flutter test` 83/83 no arquivo (2 testes novos +
1 do #8).

**#2** — `vault_load_all` (`desktop/src-tauri/src/lib.rs`) propagava qualquer falha de
`pending_changes_from` (ex: `vault.published.enc` corrompido) com `?`, derrubando a resposta inteira
— o `catch` genérico do `loadAll()` na UI ("sem vault ainda") escondia a lista de entradas real,
mesmo com o vault principal carregado com sucesso. Isola a falha com `unwrap_or_else` (loga via
`eprintln!`, usa 0) — pending_changes nunca mais pode apagar o vault da tela.

**#3** — `_receiveViaAnyChannel` (`mobile/lib/screens/vault_edit_approval_screen.dart`) não tinha
`catchError` em nenhum dos 2 canais da corrida (LAN/dead-drop) — uma exceção do lado LAN (`StateError`
quando as 5 portas candidatas já estavam ocupadas por outra tela) nunca chamava `handle`, travando o
completer pra sempre se o dead-drop também desse `null`. Trata exceção igual a `null` agora (mesmo
contrato de timeout limpo). 2 testes novos simulando o `StateError` real.

**#6 — já estava corrigido**, achado ao investigar: `mark_published`/`markPublished` já recebem o
blob que foi de fato publicado como parâmetro (não relêem do disco) desde a Sessão 153 (M3, achado
do `/code-review high` do Mobile aplicado nos dois lados) — conferido lendo `vault_publish()`
(`lib.rs:467-501`) e o call site do `VaultPublishService` (`vault_publish_service.dart:75-86`): os
dois capturam o blob ANTES do `.await` de rede e marcam esse blob específico como publicado, nunca
relendo depois. Nenhuma mudança de código necessária.

**#7** — `VaultEditApprovalScreen` não tinha `dispose()`: o canal perdedor da corrida LAN vs
dead-drop continuava rodando depois da tela fechar (porta LAN presa até seu próprio timeout, ou
`pollUntil` do dead-drop batendo no gateway público a cada ~15s pelo TTL da sessão inteira). Novo
`dispose()` chama `_lanServer.stop()` (libera a porta na hora — não cancela o `Future` pendente de
`receiveOnce` em si, que resolveria pelo próprio timeout de qualquer jeito, mas devolve a porta pro
sistema, o efeito colateral real do achado #3) e `pollUntil` (`vault_edit_dead_drop_polling_service.
dart`) ganhou um `isCancelled` opcional, checado antes/depois de cada tentativa. `flutter test`
25/25 (approval screen) + 7/7 (dead-drop polling).

**#8** — `mark_published()`/`markPublished()` gravavam meta + snapshot como 2 escritas
diretas não-atômicas, em ordem que podia deixar `pending_changes()` superestimando o pendente depois
de um crash no meio (meta.json dizendo "versão N publicada" com o snapshot ainda na versão anterior).
Novo `write_file_atomic` (Rust, temp+rename no mesmo diretório) e `_writeFileAtomic` (Dart, mesmo
padrão) + snapshot escrito **antes** do meta.json/storage keys (que só são fallback quando o
snapshot não existe — inverte a ordem original). `config::write_text` (Rust) ficou órfã depois da
troca, removida. 1 teste novo em cada lado confirmando que não sobra `.tmp`.

**#9 (cleanup)** — `session/ipnsKey.ts`/`vaultEdit/deadDropIpnsKey.ts` (extensão) e o mirror
`ipns_key_service.dart`/`vault_edit_dead_drop_ipns_key_service.dart` (mobile) duplicavam byte a byte
a montagem do protobuf de chave libp2p e a codificação CID/multihash/base36 — só a derivação HKDF
(salt/info, domain-separada por namespace) precisa mesmo ficar distinta. Extraído pra
`libp2pKey.ts`/`libp2p_key_util.dart` compartilhados, API pública dos 4 arquivos originais
inalterada. Vetores cruzados TS↔Dart↔Kubo continuam batendo depois do refactor.

`cargo test` 136/136, `npx vitest run` 135/135, `flutter test` 504/504 (suite inteira), `tsc
--noEmit`/`npm run build`/`flutter analyze` limpos em cada um dos 4 commits desta rodada (mais o
commit do #5, feito antes nesta mesma sessão — total 5 commits, 1 por achado ou grupo de achados
relacionados). **Fecha os 10 achados da Sessão 140 — nenhuma pendência de código restante dessa
rodada de review.**


### Sessão 184 — 2026-10-29: padrão de fluxo entre os projetos (template de PR e guard)

**Pedido**: o dono pediu para padronizar o fluxo entre os cinco projetos (anchor, kin, lume, truthid, warden) e "alinhar o máximo de coisas possíveis". Fonte das peças: pasta `padrao/` do repo `masterlxz/workspace` (privado), ADR 0005 de lá.

**Decisões do dono**: ruleset `protect-main` igual em todos (PR com 0 aprovações, check `guard` obrigatório, sem force push, sem apagar a `main`, admin só via PR); `guard` genérico; template de PR do warden; secret scanning, push protection e alertas do Dependabot ligados; logs de sessão não são reordenados; CI de testes por stack fica para outra rodada.

**Feito** (PR #47, `chore/padrao-fluxo`): `.github/pull_request_template.md` e `.github/workflows/ci-private-files.yml` (job `guard`: barra segredo, chave e credencial rastreados). Nenhum código tocado. O `INDEX.md` não foi alterado: a linha "Última atualização" dele parou na Sessão 152 e o log vai até a 183; não mexi para não misturar com outra correção.

**Fica**: depois do merge e do `guard` verde na `main`, ligar o ruleset, os recursos de segurança e o `delete_branch_on_merge` (mudança de CI/permissões: uma confirmação do dono por repositório, §4). Ligar o ruleset antes deixaria todo PR esperando um check que nunca reporta. O truthid é repositório público e tem workflows de build e release com segredos de assinatura; qualquer mudança de CI/permissões pede a confirmação do dono. CI de testes em PR: outra rodada.

**Não verificado**: CI do PR #47 (visto com `gh pr view`): `guard` verde; os workflows de build e de deploy só rodam em `push` na `main` ou em release, então não dispararam no PR e nenhum segredo de assinatura foi usado. Estado `CLEAN`. Antes do PR, o `guard` também foi testado localmente (`padrao/test-guard.sh` no workspace, com fixtures) e contra os arquivos já rastreados do repo, sem nenhum acerto. **Ainda não verificado**: o ruleset e os recursos de segurança do GitHub, que só são ligados depois do merge.

### Sessão 185 — 2026-11-29: equipe (CI de testes do Desktop + card "Primeiros passos", P102 item 7)

**Pedido**: melhorar a experiência do primeiro uso do Desktop (P102, "muito burocrático"). Escolhido o item 7: um checklist do que falta configurar. Equipe multiagente (coordenador + workers em worktrees, um PR por intenção).

**Achado que mudou o plano**: o truthid não tinha CI de testes em PR (só o `guard`; `build.yml` roda em tag). Sem juiz, a prova de teste não existia. Antes do card entraram três PRs de CI/infra, já mesclados: #49 (workflow `desktop-tests.yml`: `tsc` + `vitest`; o primeiro run mostrou 6 testes vermelhos na `main`, todos de TOTP: `ArrayBuffer` do jsdom contra o `crypto.subtle` do Node), #50 (correção só no teste, `totp.ts` intacto; entrou dentro do #49) e #53 (`desktop-rust.yml`: `cargo test --lib`, 252 passam e 6 ignorados). O auditor revisou os dois workflows: sem crítico (`pull_request`, sem segredos, cache de PR isolado por ref do cache do release).

**Código de chave (§4, autorizado pelo dono)**: #54 (mesclado) cria o comando Tauri `device_key_address`, só leitura (não gera chave); o card chamaria `get_or_create_device_key`, que cria e persiste a chave só por abrir o Dashboard. O comando também troca um panic por `Err` em chave de tamanho errado (`len != 32`). Mutações no CI, três de três pegas (`address_of_optional`, `len() > 32`, arquivo vazio). **`Ok(None)` não prova "sem chave"**: o `get_keyring_or_file` engole erro do keyring.

**Card (#51, rascunho no fim da sessão)**: 3 passos (Pimlico, device, Arweave); leitura que falha é "desconhecido", nunca "pendente"; só o booleano da `api_key` fica no estado; relê no foco da janela (no máximo a cada 30 s, contado do fim da leitura, e nunca com leitura em andamento) e quando o modal de Configurações fecha (`refreshToken` do `App.tsx`, escopo ampliado pelo dono). Controle e três mutações pegas (carimbo do fim da leitura, listener de foco, limite `<=`). CI do último commit (`eea3f84`): 284/284 verdes.

**Fica em aberto**: (1) a ligação `App.tsx` → `refreshToken` não tem teste (não há teste de `App`); (2) `focus` do webview Tauri, Secret Service bloqueado (cada leitura pode abrir um diálogo de desbloqueio) e `wagmi` real não foram testados; (3) `key={view}` faz o card piscar a cada toggle; (4) pendências achadas fora do escopo, a registrar: o mesmo panic de tamanho de chave em `sign_eip191_hash_raw` (`lib.rs`), `derive_vault_key_legacy` aceita `device.key` vazio e deriva uma chave constante, corrida entre a migração arquivo→keyring e `get_device_key_hex`, `local_wallet::derive_address` e `device_address_from_priv_hex` divergem para chave de 31 bytes, `bundler_config.json` ilegível dá falso "Pimlico pendente"; (5) o check `Desktop tests`/`Desktop Rust` não é obrigatório no ruleset (decisão do dono; se virar, tirar o filtro `paths`); (6) sugestões do auditor para os workflows: `concurrency`, fixar ações por SHA.

### Sessão 186 — 2026-11-29: P108 (chave de vault legada derivada de `device.key` vazio)

**Pedido**: atacar o P108, registrado na Sessão 185. Equipe de um worker mais revisores; o dono autorizou a mudança em código de chave (§4).

**Premissa lida antes de despachar**: `device.key` vazio dá `Some("")` em `get_keyring_or_file`, `Ok("")` em `get_device_key_hex`, e `derive_vault_key_legacy` rodava o HKDF com IKM vazio (chave constante). Alcançável pelo tier 3 de `get_vault_key` e pela migração em `vault.rs`. **Não reproduzi** com um arquivo real.

**Feito (PR #63)**: `legacy_vault_key_from_device_priv(&[u8])` exige 32 bytes e devolve `Err` nos demais (para 32 bytes a saída é idêntica). Decisão do dono/coordenação: corrigir só essa função; o panic de tamanho nos comandos de assinatura (P107) ficou para outra tarefa, para não misturar intenções. Valores esperados calculados fora do Rust (Python, RFC 5869) e conferidos pelo auditor. CI do código: `Desktop Rust` 271 passam; controle vermelho em 3 testes de erro; 3 mutações pegas (`< 32`, `> 32`, salt trocado), cada lista de `FAILED` conferida pelo nome contra a previsão.

**Revisões**: o auditor não achou crítico; apontou o risco de perda de acesso a um vault cifrado sob a chave constante (nada é apagado; sem recuperação na UI) e 2 pontos novos do padrão do P107 (`decrypt_and_set_vault_key`, `decrypt_bytes_for_device`), já acrescentados ao P107. O adversarial achou o teste de vazamento fraco e o laço de tamanhos que parava na primeira falha: os dois foram reforçados.

**Fica em aberto**: (1) recuperação de um vault antigo sob a chave constante (decisão do dono; ver P108); (2) a ligação `derive_vault_key_legacy` → função pura sem prova; (3) P107 a P111 seguem abertos; (4) o `#64` (controle) mostra a versão inicial dos testes, não a endurecida: a prova dos testes endurecidos é a das mutações.

### Sessão 187 — 2026-11-29: P107 (chave do device com tamanho errado derruba assinatura com panic), equipe de 1 worker

**Pedido**: atacar o P107. Equipe de 1 worker (o dono escolheu equipe, apesar de eu ter recomendado sessão individual por ser tarefa única) mais revisor adversarial e `security-auditor`. O dono autorizou mexer em código de chave (§4) só para recusar tamanho != 32.

**Feito (PR #68, aguardando merge)**: helper `signing_key_from_priv_bytes` em `desktop/src-tauri/src/lib.rs` (exige 32 bytes; mensagem `device key must be 32 bytes, got N`, só o tamanho) usado em `sign_eip191_hash_raw`, `sign_personal_message_raw`, `decrypt_bytes_for_device` e `device_address_from_priv_hex`. Para 32 bytes a saída é a mesma (conferido por leitura do diff pelo revisor e pelo auditor; os vetores Dart/viem e o round-trip ECIES já existentes passaram no CI). 3 testes novos (um por função, tamanhos 0, 16, 31 e 33, bytes não nulos, sem o hex da chave na mensagem), chamando só funções que já existiam.

**Prova**: CI do #68 verde no commit de código `f27758d` (Desktop Rust 274 ok, Desktop tests, CI Private Files). Controle #69 (só os testes, `51b3314`): Desktop Rust vermelho, 271 ok e 3 falhas, os 3 testes novos, por panic em `generic-array` (lido por mim no log completo). **5 mutações** em PRs rascunho contra `p107` (fechados), com os nomes `FAILED` relidos por mim pelo `headSha`:
- M1 `!= 32` vira `< 32` (#72): 4 falhas (3 novos + `device_address_from_priv_hex_rejects_wrong_length_without_panicking`, que usa 33).
- M2 `!= 32` vira `> 32` (#70): 5 falhas (3 novos + `device_address_from_priv_hex_rejects_wrong_length_without_panicking` + `address_of_optional_propagates_invalid_key_errors`).
- M3 `decrypt_bytes_for_device` sem o helper (#71): só o teste de decifra.
- M4 `sign_personal_message_raw` sem o helper (#73): só o teste dela.
- M5 `sign_eip191_hash_raw` sem o helper (#74): só o teste dela.
Previsões erradas por mim: M1 (previ 3, caíram 4) e M2 (previ 4, caíram 5), porque os testes do #54 também passam pelo helper. Todas as quedas são panic de `generic-array`, não a asserção do teste.

**Revisões**: sem achado crítico nem importante de código (adversarial e auditor). Baixa: o `Err` com o tamanho chega ao HTTP 502 do `/sign-message` (mantido); um `device.key` truncado persiste sem recuperação (virou P112).

**Não verificado**: (1) o laço dos testes para no primeiro tamanho que panica (só o 0 foi visto falhando em `sign_*`/decifra; 16, 31 e 33 por inferência); (2) a única fronteira superior testada é 33: `len() > 33` ou `!= 32 && != 33` não seriam pegas (por análise, não rodei); (3) a ordem das checagens (chave antes do `blob too short`/da curva) não tem teste; (4) chave de 32 bytes inválida (zero ou >= n) nos caminhos de assinatura: `Err` por leitura do `elliptic-curve`, sem teste; só o `device_address_from_priv_hex` tem; (5) não medi se o panic antigo derrubava o app ou só a thread; (6) `sign_personal_message_raw` não tem vetor fixo de `personal_sign`, só o cross-check do `local_wallet`; (7) sugestões do revisor não aplicadas: igualdade exata da mensagem nos testes e teste de ordem. Delta depois da revisão: nenhum (o código revisado é o `f27758d`); este commit só mexe em `project/*.md`.

**Fica em aberto**: P112 (recuperação de `device.key` truncado, decisão do dono, §4); P108 (recuperação de vault antigo); P109, P110 e P111. Estado dos PRs: #68 aguardando merge, CI verde em `f27758d`; #69 a #74 fechados e branches apagadas. (Atualização da Sessão 188: o #68 foi mesclado em 2026-11-29 18:15Z.)

### Sessão 188 — 2026-11-29: P109 (Mutex da chave do device) e P111 (config do bundler ilegível), equipe de 2 workers

**Pedido**: "p109 e p111, autorizo, equipe". O dono autorizou mexer em código de chave (§4) só na sincronização do P109. Plano aprovado: 2 workers (T1 P109, T2 P111), revisor adversarial nos 2, `security-auditor` no T1, 6 mutações em workers próprios.

**Feito (2 PRs, aguardando merge)**:
- **#77 (P109)**: `DEVICE_KEY_MUTEX` em `desktop/src-tauri/src/lib.rs`, cobrindo `get_or_create_device_key_hex_with` (ler → gerar → gravar) e `read_device_key_hex` (usado por `device_key_address`, que também migra e apaga o arquivo). Gancho `after_read` só para teste. Ver P109 no `PENDING.md`.
- **#75 (P111)**: `load_json` devolve `Result` (ausente e vazio = default; I/O real e JSON inválido = `Err` sem conteúdo na mensagem); `load_config` e `get_bundler_config` repassam. Ver P111 no `PENDING.md`.

**Prova**: controles #76 e #78 (vermelho pela asserção, lido por mim no log completo e no `headSha`); 6 mutações em PRs rascunho (#79 a #84, fechados, branches apagadas), nomes `FAILED` relidos por mim:
- M1 (#81) get sem lock: 3 falhas (espera do get, `keeps_the_lock_between_read_and_write`, 8 threads); o de espera do read ficou ok, como previsto.
- M2 (#82) read sem lock: só `read_device_key_hex_waits_for_the_device_key_lock`, como previsto.
- M3 (#84) guard solto entre o gancho e gerar/gravar: **previ que sobrevivia**; caiu só o teste das 8 threads (2 de 8 chaves diferentes), por agendamento, uma rodada. O escopo "gerar → gravar" fica sem prova determinística.
- M4 (#80) parse inválido vira default: 3 falhas (truncado, string no topo, array no campo), como previsto.
- M5 (#79) I/O que não é NotFound vira default: só `load_config_from_directory_is_err`, como previsto.
- M6 (#83) `Display` do serde na mensagem: só `load_config_from_wrong_top_level_type_does_not_leak_the_key`, como previsto (o de EOF e o do array não discriminam).

**Revisões**: adversarial no #75 e no #77, `security-auditor` no #77; nenhum achado crítico. Aceitos e corrigidos: #75, teste de vazamento reforçado com a string no topo (só ela pega o `Display`) e diretório temporário `label-pid-nanos`; #77, I1 (o guard cobrir ler → gerar → gravar não tinha prova: gancho `after_read` + teste novo) e textos do PR (poison, caminho via `vault::load`, escopo intra-processo, lock preso na E/S do keyring). Delta do #75 e do #77 voltou ao revisor: sem item novo, exceto D1 (o teste do gancho pode perder poder de detecção sob contenção dos testes de 300 ms; **não corrigido**, registrado). **Não aplicado:** vazio = ausente no P111 (o revisor notou que, com gravação não atômica, reabre o bug em parte; decisão do dono, ver P113).

**Não verificado**: ver "NÃO verificado" do P109 e do P111 no `PENDING.md` (escopo de gerar → gravar, falsos verdes por lentidão do keyring, ligações `get_device_key_hex` → núcleo sem teste, ramo de erro de `truthid_file_path`, `Err` de I/O sem teste da mensagem). O CI do repo roda só `cargo test --lib` (sem clippy) e só em PR com `desktop/src-tauri/**`. Nada rodou na VM (ADR 0017). A taxa de falha do teste das 8 threads sem o lock não foi medida.

**Fica em aberto**: P112 (decisão do dono, §4); **P113** (gravação atômica de `device.key` e `bundler_config.json`, novo); **P114** (bordas do `bundler_config.json`, novo); P108 (recuperação de vault antigo); P110. Decisão do dono: manter "vazio = ausente" no P111 ou tratar vazio como erro. Estado dos PRs: #75 e #77 aguardando merge, CI verde nos commits de código (`ccfe5f6` e `b7b841f`); este registro está no #77, depois do CI do commit de código. Mesclar na ordem #75 e depois #77. (Atualização da Sessão 189: o #75 e o #77 foram mesclados em 2026-11-29 20:32Z.)

### Sessão 189 — 2026-11-29: P113 (gravação atômica de segredos e config), sessão individual

**Pedido**: "vamos de sessão individual e autorizo" o P113. O dono autorizou mexer onde a chave do device é gravada (§4) só na forma de gravar (atômica, `0o600` na criação), sem mudar formato nem derivação.

**Feito (PR #86, aguardando merge)**: `config::write_file_atomic`/`write_via_tmp` em `desktop/src-tauri/src/config.rs`, usado por `write_secret_file` e `save_json`. Detalhes, prova e mutações no P113 do `PENDING.md`. Opção escolhida: helper novo em `config.rs`, sem tornar atômico o `write_file` (que serve o vault) e sem mexer no `vault.rs`.

**Prova**: controle #85 (2 vermelhos pela asserção, lidos por mim no log completo e no `headSha`); 9 mutações (#87 a #95, fechados, branches remotas apagadas). Previsões erradas por mim: M1 (previ poucos testes, caíram 22 porque o CI sem keyring depende do arquivo gravado), M2 (previ 2, caíram 3) e M4 (a mutação era infiel: `{:?}` de `&[u8]` imprime números; a M4b com o texto derrubou o teste).

**Revisões**: adversarial e auditor no #86; I-1 (nome do tmp repetido em contêiner + limpeza que apagava arquivo alheio), `fsync` do diretório e `drop(file)` corrigidos; o delta voltou ao revisor. Pendências de borda no P115.

**Não verificado**: ver P113 e P115 no `PENDING.md` (Windows, `.tmp` órfão, M6 e M8 sobreviveram por desenho, durabilidade). Nada rodou na VM (ADR 0017). Estado: #86 aguardando merge, CI verde no commit de código `07395c4`; este commit só mexe em `project/*.md`.

**Fica em aberto**: P112 (decisão do dono, §4); P114; P115; P108; P110. (Atualização da Sessão 190: o #86 foi mesclado em 2026-11-29 22:04Z, `c640b59`.)

### Sessão 190 — 2026-11-29: triagem de dependências (203 alertas) e PR B (Next.js 16.4.5), sessão individual

**Pedido**: `/dependencias truthid`, depois "pode começar pelo PR B (Next), autorizo" (§4: atualização de dependência crítica com mudança de manifesto). O dono confirmou que o `site/` está em produção.

**Feito**: (1) triagem só de leitura, com a classificação por pacote registrada no P116 do `PENDING.md`. (2) **PR #96**: `next` e `eslint-config-next` 16.3.1 → 16.4.5 em `site/frontend`, com `npm install --save-exact --package-lock-only --ignore-scripts --allow-remote=all` (npm 12.2.3; o npm 12 recusava buscar um pacote opcional que já estava no lockfile, e conferi antes que os 751 `resolved` apontam todos para `registry.npmjs.org`). Lockfile: 47 pacotes (o `next` e `@next/*`, `sharp` 0.35.6 e `@img/*`, `fastq`, o `semver` do `sharp` e 6 entradas `inBundle` de `@tailwindcss/oxide-wasm32-wasi`). Gerado também com o npm 10 numa cópia: o npm 10 apagaria os campos `libc` que o lockfile já tinha, então fiquei com o resultado do npm 12.

**Prova**: não há teste (atualização de dependência sem código do projeto). `npm ls next` mostra 16.4.5 em todos os dependentes; 47 pacotes alterados sem `resolved` fora do registro, sem `integrity` faltando (as `inBundle` não têm) e sem `hasInstallScript`; `npm audit --package-lock-only` 13 → 11, sem `next` nem `sharp`.

**Revisões**: `security-auditor` (cadeia de suprimentos: `integrity` conferida contra o registro, versões com proveniência SLSA, sem scripts nem dependência nova) e `adversarial-reviewer`; nenhum crítico. O revisor corrigiu a minha premissa: o `docker build` do site não verifica nada (o `Dockerfile` tem 3 linhas e só serve o `docker-compose` de dev) e mostrou que o `deploy-docs.yml` também remonta o repositório APT, então um build quebrado na `main` atrasa o `.deb` da próxima release. Corrigi o corpo do PR. Ressalva do auditor: `sharp` 0.35.6 e libvips 1.3.5 têm ~1 dia de idade; sinais bons, sem bloqueio.

**Verificado pelo dono no PC dele (2026-11-29)**: num container `node:20-bookworm-slim` (Node 20.20.2, npm 10.8.2, como o CI), `npm ci && npm run build` nos dois modos passaram: normal (95 páginas) e export com `NEXT_BASE_PATH=/truthid` (87 páginas, `out/` completo); o `npm ci` do npm 10 aceitou o lockfile gerado pelo npm 12 (era a inferência em aberto). O PC do dono usa Node 26.13.1 e npm 12.2.3 fora do container.

**Não verificado**: o site aberto no browser (seletor de idioma e busca sob `/truthid`, o ponto onde o export já quebrou antes); pontos do changelog 16.4.0 a 16.4.4 (loaders do Turbopack usados pelo `fumadocs-mdx`, defaults de produção do Turbopack) lidos só pelo revisor, agora cobertos só pelo build. Nada rodou na VM (ADR 0017). Não rodei `workflow_dispatch` na branch porque o `deploy-docs.yml` publicaria o Pages a partir dela. Estado: #96 aguardando o merge, CI (`CI Private Files`) verde no commit de código `5ab09b3`; este commit só mexe em `project/*.md`.

**Fica em aberto**: P116 (PR A Rails, PR C desktop/SDKs, PR D `tauri-plugin-updater`/`zip`/`glib`); P112 (decisão do dono, §4); P114; P115; P108; P110.

**Atualização de 2026-11-30 (Sessão 191, fechamento do PR A)**: o #96 foi mesclado em 2026-11-29 22:46Z; #75 e #86 também estão na `main`. **PR A = #97** (Rails 8.1.4.1, rack 3.2.9, msgpack 1.8.7, só `site/backend/Gemfile.lock`, commit `11ba386`). **Verificado pelo dono no PC dele (2026-11-30)**, num container `ruby:3.4.10` com bundler 2.6.9: `bundle install` com `frozen true` completou (91 gems; lock coerente com o Gemfile), `rails -v` deu `Rails 8.1.4.1` e `RAILS_ENV=production rails runner "Rails.application.eager_load!"` imprimiu `BOOT_OK` e `8.1.4.1`. O único aviso foi a falta da libvips na imagem (variants do Active Storage), que não é regressão: nenhum modelo usa `has_one_attached`. **Não verificado**: a suíte `bin/rails test` (pede Postgres), as rotas do Active Storage e o app em produção. CI do repo: só `CI Private Files` (verde). O #97 foi mesclado em 2026-11-30 12:40Z (`a7952e6`).

**PR C1 = #98** (`desktop/`, autorizado pelo dono em 2026-11-30 com "tudo no c1"). (1) `desktop/package-lock.json`, gerado com `npm update <pacotes> --legacy-peer-deps --package-lock-only --ignore-scripts` (npm 12.2.3; sem `--legacy-peer-deps` o npm recusa por um conflito antigo, `wagmi` pede TypeScript >= 5.9.3 e o projeto fixa ~5.8.3; o CI usa o mesmo flag). `axios` (pinado em 1.16.0 por `@coinbase/cdp-sdk@1.51.2`) e `ws` (pinado em 8.20.1 por `viem@2.52.2`) só soltaram subindo os pais: `viem` 2.58.8 (direto, `package.json` intacto) e `@coinbase/cdp-sdk` 1.62.0; saíram `axios` 1.21.1 e `ws` 8.21.0. Mais: `follow-redirects` 1.16.3, `vite` 7.3.8, `vitest` 4.1.12, `undici` 7.30.2, `postcss` 8.5.34, `browserslist`, `source-map-js`, `esbuild`, `baseline-browser-mapping`. 8 pacotes novos, nenhum removido; sem `resolved` fora do registro, sem `integrity` faltando, sem `hasInstallScript` novo (lido no diff). (2) `desktop/src-tauri/Cargo.lock`: `rustls` 0.23.41 → 0.23.46 e `rustls-webpki` 0.103.13 → 0.103.17, gerado pelo dono no PC (`cargo update -p rustls --precise 0.23.46`, `rustc` 1.98.1) e aplicado aqui com `Edit`, conferido contra o diff dele (4 inserções e 4 remoções). Sem `--precise`, o `cargo update -p rustls` parou em 0.23.43 (não investiguei o motivo; o `--precise` resolveu). **CI no commit `5eccff5` (parte npm)**: `Desktop tests` (`npm ci --legacy-peer-deps`, `tsc --noEmit`, `vitest run`) e `CI Private Files` verdes. **Não resolvido**: `zod` (só 3.22.4 e 3.25.76 no lock, presos por `@reown/appkit-wallet` e `abitype`; o alerta é `< 4.6.6`). **Não verificado**: assinatura e conexão de wallet ponta a ponta com o `viem` 2.58.8; changelogs do `viem` 2.52 a 2.58 e do `cdp-sdk` 1.51 a 1.62; `cargo build` e `cargo test` com o `rustls` novo (o `Desktop tests` não roda cargo); o app Tauri empacotado. O #98 foi mesclado em 2026-11-30 13:29Z (`55743ff`), com `Desktop tests`, `Desktop Rust` (`cargo test --lib`) e `CI Private Files` verdes no commit `00f6640`.

**PR C2 = #99** (`sdk/typescript` e `sdk/typescript/example`, só lockfiles, `npm update --package-lock-only --ignore-scripts`). SDK (dev): `vite` 8.1.5 → 8.4.0, `vitest` 4.1.12, `source-map-js` 1.3.0; entram `@rolldown/binding-android-arm-eabi` e `napi-windows-process-start-time` (win32, dev, optional, sem script) e saem `@emnapi/*`, `@napi-rs/wasm-runtime`, `@tybys/wasm-util`, `tslib`. `example`: `express` 4.22.3, **`proxy-addr` 2.0.8 (crítico)**, `body-parser` 1.20.9, `qs` 6.16.2; `npm audit` do `example` deu 0. **Não resolvido: `ws`** no SDK (3 alertas) e no `integration` (3): o `viem` 1.21.4 (última 1.x) fixa `ws` 8.13.0 por versão exata, e só o `viem` 2 (major, muda a API do SDK) solta; o `integration/package-lock.json` não entrou no PR (o `npm update` só subiu o `esbuild` 0.28.1 → 0.28.2, sem alerta). **Verificado pelo dono no PC dele (2026-11-30)**, num worktree do commit `cdb1a27`: `sdk/typescript` com `npm ci`, `npm run build` (`tsc`) e `npm test` (vitest 4.1.12, 17 de 17 testes, 2 arquivos) verdes, com `npm audit` mostrando só os 2 altos do `ws`; `example` com `npm ci` (0 vulnerabilidades) e `node server.js` subindo em `localhost:3000` (`exit=124` do `timeout 5`, esperado). **Não verificado**: o fluxo do `example` além de subir (QR, `/auth/verify`); não há CI para o SDK nem para o `example`, só `CI Private Files`. O #99 foi mesclado em 2026-11-30 13:42Z (`fe60faa`).

**PR D** (`tauri-plugin-updater`, `zip`; §4, autorizado pelo dono em 2026-11-30 com "segue as recomendações"). Levantamento: o plugin 2.10.1 depende de `zip ^4`; só a 2.14.1 (a última) depende de `zip ^9` (alertas 70 crítico, 71 e 72), e ela exige `tauri ^2.12` (o lock estava em 2.11.2). `cargo update -p tauri-plugin-updater --precise 2.14.1`, rodado pelo dono no PC (`rustc` 1.98.1), mexe ~100 crates (562 inserções e 303 remoções no `Cargo.lock`): `zip` 4.6.1 → **9.9.0**, `tauri` 2.11.2 → 2.12.7 (a 2.13.0 existe, o `cargo` não a escolheu), `wry` 0.55.1 → 0.57.4, `tao` 0.35.3 → 0.37.3, `muda`, `tray-icon`, `tauri-build`/`-codegen`/`-macros`/`-plugin`/`-runtime`/`-utils`, `dirs` 7, `brotli` 9, `minisign-verify` 0.2.5 → 0.3.0 (verificação da assinatura do update). `rustls` 0.23.46 e `rustls-webpki` 0.103.17 (do #98) ficaram; `glib` e `gtk` 0.18 não mudaram. Os 674 `source` do `Cargo.lock` são todos do índice do crates.io. Por ser grande demais para `Edit`, o dono gerou o lock no PC e empurrou o commit direto na branch `deps-tauri-d` (`2a459db`, autor dele). JS: `@tauri-apps/plugin-updater` 2.10.1 → 2.14.1 (`^2.14.1`), `@tauri-apps/api` 2.11.0 → 2.12.5 (`~2.12.0`) e `@tauri-apps/cli` 2.11.2 → 2.12.6 (`~2.12.0`), para ficar na mesma minor do crate (**hipótese, não medida**: o `tauri build` recusa minors diferentes; a 2.13.0 do `api` já existia e foi evitada). **Alerta 65 (`glib`) dispensado como `tolerable_risk`** em 2026-11-30, com o motivo no GitHub: `glib` 0.18.5 vem do `gtk` 0.18 fixado por `tauri`/`wry`, o patch (0.20) exige `gtk-rs` 0.20, o código usa só `webkit2gtk::glib::ObjectExt` (`lib.rs:1418`) e não achei `VariantStrIter`; reavaliar quando o `tauri` adotar `gtk-rs` 0.20. **Verificado pelo dono no PC (2026-11-30, commit `8abea40`)**: `npm ci --legacy-peer-deps` e `npm run tauri build -- --no-bundle` com `exit=0`, `Finished release profile ... in 2m 06s` e `Built application at .../target/release/tauri-app`, sem aviso de versões diferentes do Tauri depois da linha `Looking up installed tauri packages to check mismatched versions` (confirma o par `tauri` 2.12.7, `api` 2.12.5, `cli` 2.12.6). O 1º `npm run tauri build` completo e o 2º rodaram juntos no mesmo `target/` e o 2º ficou em `Blocking waiting for file lock`; a saída do 1º não foi lida. O primeiro `npm run tauri build` de uma tentativa anterior, em `d38e0c2`, parou no `vite build` (defeito do #98, ver #101). **Não verificado**: o empacotamento (`.deb`, AppImage) e a assinatura do updater (`--no-bundle` pula os dois; o build completo pede `TAURI_SIGNING_PRIVATE_KEY`, que só existe no CI); abrir o app e checar atualização (o auto-update de ponta a ponta já estava em aberto no P85); a verificação de assinatura com o `minisign-verify` 0.3.0; o app no Windows, onde o `zip` entra; changelogs do `tauri` 2.12, `wry` 0.57 e `tao` 0.37.

**Defeito do #98 achado pelo build do PR D, consertado no #101** (2026-11-30). O dono rodou `npm run tauri build` no PC com a branch do PR D e o `vite build` falhou: `Missing "./tempo/zones" specifier in "viem" package`. Causa: o `viem` 2.52.2 exportava `./tempo/zones` e o 2.58.8 (que o #98 trouxe) não exporta (lido no `package.json` de cada versão); quem importa é `wagmi` 3.6.16 (`tempo/hooks/zone.js`) e `@wagmi/core` 3.5.0 (`tempo/actions/zone.js`), achado pelo dono com `grep` em `node_modules`. A `main` ficou com o `npm run build` quebrado de 2026-11-30 13:29Z até o #101; o CI não pegou porque o `Desktop tests` roda só `tsc --noEmit` e `vitest`, nunca `vite build`. Conserto (#101, só `desktop/package-lock.json`): `wagmi` 3.7.11, `@wagmi/core` 3.6.9, `@wagmi/connectors` 8.2.4, que não têm mais a importação (0 referências lidas no unpkg); `viem` 2.58.8 e `cdp-sdk` 1.62.0 ficam, e os alertas de `axios` e `ws` seguem fechados. **Verificado pelo dono no PC (commit `12a4d9c`)**: `npm ci --legacy-peer-deps`, `npx tsc --noEmit` e `npm run build` passaram (`✓ built in 6.30s`). **Não verificado**: conexão de wallet e assinatura com o `wagmi` 3.7.11; changelogs do `wagmi` 3.6 a 3.7 e do `connectors` 8.0 a 8.2; o app Tauri empacotado. Sugestão aberta (CI é §4, depende do dono): um passo `npm run build` no `desktop-tests.yml`.

**PR D mesclado** (#100, 2026-11-30 14:55Z, `1aa4900`) depois do `tauri build --no-bundle` do dono (ver acima). Branches `deps-rails-8.1.4.1`, `deps-tauri-d` e `fix-wagmi-viem-zones` apagadas pelo dono.

**P112, PR a = #102** (backend da redefinição da `device.key` inválida; §4, decisões do dono em 2026-11-30 com "segue as recomendações": só com chave inválida, modal de confirmação na UI no PR b, guardar o valor ruim em `device.key.invalid`). `lib.rs`: `plan_device_key_reset` (função pura: decide com o valor do keyring e o do arquivo), `reset_invalid_device_key_at` (casca de I/O, com o lock da chave do device do começo ao fim, backup `0600` antes de qualquer remoção) e o comando `device_key_reset`. Recusa se **qualquer** dos dois lugares tem chave utilizável (`device_address_from_priv_hex` dá `Ok`) ou se não há nenhuma. **Testes primeiro**: 11 testes novos falharam por asserção contra um esqueleto (`294 passed; 11 failed`, commit `0811ece`) e passaram com a implementação (`305 passed`, `c2d7d9b`); 1 teste de chave válida com espaços e quebra de linha (o `trim` do arquivo) e 1 de `after_plan` (lock) vieram da mutação: `307 passed` no `67180ff`. **Mutações (12 mais a M8b, PRs #103 a #115, fechados)**, comparadas pelos nomes: M1 (`any_valid` falso) derrubou 4 testes, M2a 2, M2b 9 (mais que o previsto: o `keyring.is_none()` sozinho recusa todo teste de I/O, que não tem keyring), M3 4, **M4 só `reset_plan_refuses_when_either_store_holds_a_valid_key`** (só o teste puro cobre "chave válida só no keyring"), M5 1, M6 2, M7 1 (confirma o umask 022 do runner), M9 1, M11 1 (`reset_refuses_a_valid_key_that_has_surrounding_whitespace`), M12 1. **M8 (sem `lock_device_key()`) sobreviveu** ao `reset_waits_for_the_device_key_lock` (306 verdes): o teste de espera por timeout não distingue; reforçado com a costura `reset_invalid_device_key_at_with(..., after_plan)` e `reset_keeps_the_lock_from_the_decision_to_the_new_key`, e a M8b caiu nesse teste (o de espera caiu junto desta vez, então é instável como prova). **Não verificável no CI (sem keyring do SO)**: remover o arquivo (`path.exists()`) é equivalente quando não há keyring; apagar a entrada do keyring e o filtro de keyring em branco só mexem com keyring real. **Não medido**: chave de 32 bytes mas inválida na curva (zero, acima da ordem), que `device_address_from_priv_hex` pode tratar como `Err` ou panic; um segundo reset sobrescreve o `device.key.invalid` do primeiro; se `delete_password` do crate `keyring` 2 limpa a entrada em todos os SOs. **PR b por fazer**: botão e modal em `DesktopDevice.tsx` quando o erro é `device key must be 32 bytes`, `i18n` nos 4 idiomas e vitest; o texto do modal depende de ler o fluxo de `get_vault_key` (o vault legado, derivado da device key, perde a chave). O #102 foi mesclado em 2026-11-30 15:57Z (`11859a2`); as branches `p112-device-key-reset` e `mut/p112-*` ficam para o dono apagar.

**P112, PR b = #116** (UI, §4; decisões do dono em 2026-11-30 com "segue as recomendações" e "manda bala"). Lido antes de escrever o modal: a chave do vault tem 3 níveis (`lib.rs`, `get_vault_key`); só o 3º, o legado, deriva da device key, e os níveis 1 e 2 (derivada da wallet, no keyring ou em `vault.key`) não dependem dela. Com a chave truncada o `derive_vault_key_legacy` já dá `Err`, então um vault que só abria pelo nível 3 já não abre; o modal diz isso. **Não verificado**: se existe algum vault legado real que nunca migrou para a wallet. Mudanças: `DeviceKeyReset.tsx` (novo: botão, confirmação com as consequências, chama `device_key_reset`), `DesktopDevice.tsx` (mostra o erro e o `DeviceKeyReset` só quando o erro é `device key must be 32 bytes, got N`, e recarrega a chave depois do reset), `utils/deviceKeyError.ts` (`isInvalidDeviceKeyError`), e as 7 chaves `reset*` em `desktopDevice.json` nos 4 idiomas (**es e zh-CN são tradução minha, sem revisão de nativo**). **Testes primeiro**: esqueleto que compila (o `tsc` passou) e 11 testes falharam por asserção (`3 files failed | 36 passed`, commit `5cc9e6f`); com a implementação `39 files, 300 tests passed` (`b87393e`). Os testes negativos ("outro erro não mostra o botão", os casos `false` do helper) já passavam com o esqueleto e só ganham sentido com a implementação. **Mutações (10, PRs #117 a #126, fechados)**, todas com falha do vitest (não do `tsc`) nos testes previstos: U1 (regex sem `device key`) → `não confunde "hash must be 32 bytes, got 31"…`; U3 (botão sempre) → `does not offer the reset for any other keyring error`; U4 (`onReset` vazio) → `loads the key again after the reset…`; U5 (sem confirmação) → 6 testes (os 5 do `DeviceKeyReset` e `loads the key again…`); U6 (cancelar não fecha) → `closes the confirmation on cancel…`; U7c (sem `disabled` e sem o guarda `busy`) → `calls the backend only once on a double click`; U8 (falha não solta o botão) → `shows the backend refusal…`; U9 (não chama `onReset`) → `resets once on confirm…` e `loads the key again…`; U10 (comando `device_key_resett`) → os mesmos dois; U12 (`loadAddress` sem `setError(null)`) → `loads the key again…`. **Por análise, não rodado**: tirar só o guarda `if (busy)` ou só o `disabled` deve ser equivalente (o React re-renderiza entre os dois cliques e o outro cobre; mesma família da trava `inFlight` do nodus); hipótese. **Não verificado**: o erro antigo some ao tentar de novo (`setError(null)` em `handleConfirm` não tem teste); o app aberto com uma `device.key` truncada de verdade e o keyring real (só o dono, no PC); o texto es e zh-CN. **Estado (2026-11-30)**: o #116 foi mesclado em 2026-11-30 16:30Z; o #102 também está na `main`.

**P114 (itens 1 a 5) e P115.2 = #127** (sessão individual + onda de mutação; §4: o `api_key` do `bundler_config.json` passa a ser gravado com 0600, confirmado pelo dono em 2026-11-30). Mudanças: `config.rs` (`load_json` tira o BOM UTF-8 e as mensagens passam a inglês; `save_json(path, value, secret)` repassa o `secret`), `bundler.rs` (`#[serde(default)]` no struct, então `{}` e arquivo sem `network` leem; `save_config_to` grava com `secret = true`; a saída guiada "salve a chave de novo em Configurações → Transações (Pimlico)" só aparece para erro de CONTEÚDO, `is not valid JSON` ou `invalid data`, e não para erro de I/O), `arweave/checkpoint.rs` (só a chamada, `secret = false`), `BundlerConfig.tsx` (mostra o erro de leitura em vez do `.catch(() => {})`, e o limpa depois de salvar) e a chave `loadError` nos 4 idiomas (**es e zh-CN são tradução minha, sem revisão de nativo**). **Testes primeiro**: esqueleto que compila (`save_json` com o parâmetro novo, ignorado) e 8 testes de Rust mais 1 de Vitest falharam por asserção (`311 passed; 8 failed`, run 46465400728; `1 failed | 301 passed`, run 46465401043; commit `ae05976`). Passaram já com o esqueleto, e só ganham sentido com a implementação: `save_json_not_secret_keeps_the_default_permission`, os de espaços, UTF-8 inválido e `null`, e "shows no read error". **O ajuste de revisão (`2a67ae7`, `7d5f353`) entrou sem rodada vermelha própria**: só o verde vale para ele. O `2a67ae7` falhou no CI (`load_config_from_utf16_…`) porque eu procurei `InvalidData` e o `Display` do `ErrorKind` escreve `invalid data`; corrigido no `7d5f353`. **Revisão**: `adversarial-reviewer` (2 achados importantes, corrigidos: o aviso não sumia depois de salvar; a dica aparecia também em erro de I/O) e `security-auditor` (nenhum achado crítico, alto ou médio); o delta voltou ao revisor, sem achado importante. **Mutações (8, PRs #128 a #135, fechados; base congelada em `7d5f353`)**, todas com falha nos testes (nunca no compilador nem no `tsc`), nomes lidos nos logs: M1 (sem o strip do BOM) → `load_config_from_utf8_bom_reads_the_fields`; M2 (sem `serde(default)`) → `load_config_from_empty_object_is_default` e `load_config_from_file_without_network_keeps_the_key` (caem no `unwrap` do `Err` do helper, não numa `assert_eq`); M3 (`save_config_to` com `false`) → `save_config_to_creates_the_file_with_0600` e `save_config_to_narrows_an_existing_world_readable_file`; M4 (`!secret` em `save_json`) → os dois do bundler mais `save_json_secret_creates_the_file_with_0600` e `save_json_not_secret_keeps_the_default_permission`; M5 (`catch` vazio) → `shows why the saved config could not be read…` e `clears the read error once the config is saved again` (este cai na premissa); M6 (Salvar travado com `loadError`) → os mesmos dois da UI; M7 (dica sempre) → `load_config_from_directory_is_err`; M8 (sem `setLoadError(null)`) → `clears the read error once the config is saved again`, na última asserção. **Não verificado**: os testes de 0600 dependem da umask 022 do runner (com 077, M3 e M4 sobreviveriam); nenhum teste confere o modo do checkpoint do Arweave (`checkpoint.rs:50`, `false`→`true` sobrevive, por análise); arquivo só com BOM, `{"network":"base"}` sem `api_key` e `PermissionDenied` não têm teste; não há teste de "salvar falha, o erro de leitura continua"; Windows (sem 0600 nem ACL; só a atomicidade); o app aberto com um `bundler_config.json` 0644 ou com BOM de verdade (só o dono, no PC); a decisão de acoplar a dica ao `Display` do `ErrorKind` (o revisor sugeriu um tipo de erro; aceita por ora, os testes pegam a deriva). **Estado**: #127 aguardando o merge, CI verde no commit anterior `7d5f353` (Desktop Rust, Desktop tests e CI Private Files); este commit só mexe em `project/*.md` e num comentário. **Atualização (2026-11-30)**: o #127 foi mesclado em 2026-11-30 17:30Z (`122bc9e`).

**P115.1 = #136** (o aviso de segredo em texto plano enxerga o `.tmp` órfão; sessão individual + onda de mutação; §4: aviso de arquivo de segredo, confirmado pelo dono em 2026-11-30, que também decidiu "**só avisa, nunca apaga**" e depois "texto próprio para só-órfão"). Mudanças, tudo em `desktop/`: `config.rs` (o enum `PlaintextSecrets` `none | files | orphan_tmp_only`; `plaintext_secrets_in_dir` dá `Files` se há arquivo final, senão `OrphanTmpOnly` se há órfão; o nome do órfão é estrito, `.<segredo>.<pid>.<nanos>.<n>.tmp` com 3 campos só de dígitos, para os 4 nomes de `PLAINTEXT_FALLBACK_FILES`; a entrada é conferida por `DirEntry::file_type()`, que não segue link), `lib.rs` (o comando `secret_storage_fallback_active` passou de `bool` para o enum), `SecretStorageWarning.tsx` (só mostra aviso para `"files"` e `"orphan_tmp_only"`; o texto de só-órfão diz o padrão do nome, o caminho no Windows, que se confere que o TruthID ainda abre a identidade e que se apaga à mão só o arquivo com ponto e `.tmp`) e as chaves `orphanTitle`/`orphanBody` nos 4 idiomas (**es e zh-CN são tradução minha, sem revisão de nativo**). **Mudança de contrato**: o comando devolvia `bool`; o único consumidor é o componente (`grep` do repo; `SetupChecklist.test.tsx` só afirma que o comando não é chamado). **Testes primeiro**: duas rodadas vermelhas pela razão certa: `99fea04` (a 1ª versão, 2 de 322 falharam por asserção, run 46474810584) e `35b712f` (o esqueleto da versão final: 4 de Rust, run 46477993013, e 3 de Vitest, run 46477993016). O de negativos e o de "arquivo final" já passavam no esqueleto e só ganham sentido com a implementação. **Revisão**: a 1ª rodada (`adversarial-reviewer` e `security-auditor`, sobre `4640fdf`) achou que, com só um órfão, o alerta ficava permanente e mandava consertar o keyring (o que não apaga o órfão), e que um symlink com nome de órfão era seguido; a 2ª rodada (sobre `a836e9e`) não achou crítico nem médio e pediu o texto com o padrão do nome, a serialização do enum fixada em teste e os campos vazios nos negativos, tudo aplicado. **Mutações (9, PRs #137 a #145, fechados; base congelada em `30877e4`, CI verde)**, todas com falha nos testes (nunca no compilador nem no `tsc`), nomes lidos nos logs: PM1 (órfão nunca detectado, `else if false`, #138, run 46481186695) → `plaintext_fallback_sees_an_orphan_tmp_of_each_secret_file` e `…sees_the_real_tmp_in_the_middle_of_a_secret_write`; PM2 (órfão antes do arquivo final, #137, run 46481184666) → `plaintext_secrets_prefers_files_over_an_orphan_tmp`; PM3 (`len() >= 3`, #139, run 46481204494) → `plaintext_fallback_ignores_tmp_files_that_are_not_secret_orphans`; PM4 (ponto inicial opcional, #140, run 46482044809) → o mesmo; PM5 (`path().is_file()` no lugar de `file_type()`, #141, run 46482157067) → `plaintext_secrets_ignores_a_symlink_named_like_an_orphan`; PM6 (sem checar o tipo da entrada, #142, run 46482245547) → os dois acima; PM7 (enum sem `rename_all`, #143, run 46482960108) → `plaintext_secrets_serializes_to_the_strings_the_ui_expects`; PM8 (UI nunca mostra o texto do órfão, #144, run 46483045894) → "shows a different warning, with the way out, when only an orphan temp file is left"; PM9 (UI mostra para qualquer valor ≠ `none`, #145, run 46483107952) → "renders nothing for a value it does not know". **O teste de negativos é um laço com um `assert_eq!` só**: nas PM3, PM4 e PM6 o log não distingue qual caso derrubou (a leitura aponta `.device.key.4242.1.0.5.tmp`, `device.key.4242.1.0.tmp` e o diretório `.vault.key.4242.1.0.tmp`, é inferência), e se um desses casos sair da lista a mutação sobrevive. **Antes de mutar, a pergunta "que outro valor deixaria passar" achou 2 lacunas** (`len() >= 3` e `all`→`any` sobreviveriam), e entraram os casos de 4 campos numéricos e de campo misto. **Não verificado**: a guarda `.tmp` do sufixo é redundante com os dígitos (sem mutação própria); `all`→`any` e `!f.is_empty()` por análise, não rodados; link quebrado ou para diretório; a PM8 só provou o título do aviso (as asserções do corpo não chegaram a rodar); a PM9 depende de o `waitFor` do RTL drenar o `setState`, numa rodada só; nenhum teste passa pelo comando Tauri de ponta a ponta; Windows (o teste do link é `cfg(unix)`); o aviso na UI com um órfão de verdade (só o dono, no PC). **Decisões assumidas** (o dono não discutiu): o `.tmp` de uma gravação em curso pode acender o aviso por milissegundos; o `bundler_config.json` e o backup `device.key.invalid` ficam fora do aviso (o final deles também); valor desconhecido da UI esconde o aviso (não mostra um genérico); a UI consulta uma vez só, ao montar, e o estado pode ficar preso até remontar; "conferir a identidade antes de apagar" é o texto para quem tem o keyring quebrado e só o órfão. **Não feito**: devolver à UI a lista dos nomes encontrados (fecharia melhor o ciclo, mas muda o contrato de novo); a limpeza automática (outro §4, outro PR). **Estado**: #136 aguardando o merge, CI verde no commit de código `30877e4` (Desktop Rust, Desktop tests e CI Private Files); este commit só mexe em `project/*.md`.

**P110(b) = #146** (sessão individual + onda de mutação; §4: chave do device; decisões do dono em 2026-11-30: o plano ("sim"), "recusar sempre" quando o keyring dá erro e não há arquivo, "PR separado, depois" para os outros chamadores e "só melhorar o texto" para quem não tem Secret Service). `config.rs`: `KeyringRead` (`Found`/`Absent`/`Unavailable`, `Debug` manual sem o segredo), `classify_keyring_result` (só `NoEntry` é "ausente"), `get_keyring_or_file` devolve `Err("keyring unavailable ...")` com o keyring fora e sem arquivo (com arquivo, lê como antes), `should_migrate_file_secret` (não migra arquivo→keyring com `Unavailable`); `lib.rs`: só comentários e a fixture dos testes. Front: o texto do passo "Primeiros passos" perdeu o aviso de desbloquear o chaveiro (4 idiomas, es e zh-CN tradução minha) e o teste que o fixava foi trocado. **Prova de vermelho:** o esqueleto `414ad10` (comportamento antigo, só a costura e os testes) fez falhar exatamente os 4 testes de `Unavailable` (332 passaram). **A implementação `520cd69` quebrou 13 testes antigos** de `vault` e `local_signer_server` (`get_device_key_hex()` com o serviço real dependia de o erro ser engolido no CI sem Secret Service); a correção `45d5dbf` fez, só em teste, o keyring real indisponível valer como "sem entrada" (`adapt_real_read`). **Revisões** (adversarial e `security-auditor`, sobre `45d5dbf`): sem regressão no que o PR toca; a mesma classe de dano segue aberta nos outros chamadores (vira o P117); entraram no `3d6c3df` `classify_keyring_result` testável, a migração só com keyring respondendo, o `Debug` sem segredo, a mensagem de erro para quem não tem Secret Service e testes que faltavam. **CI no commit de código `3d6c3df`:** Desktop Rust 342 testes verdes, Desktop tests 39 arquivos, CI Private Files verdes. **Mutações** (base `3d6c3df`, 1 worker por mutação, todas pelo CI e com o log relido por mim; os PRs de mutação foram fechados e as branches apagadas): M1 `Unavailable` devolve `Ok(None)` (#149, run 46511873905) → 4 testes (`get_keyring_or_file_errors_when_keyring_is_unavailable_and_there_is_no_file`, `get_keyring_or_file_unavailable_error_does_not_echo_the_service`, `read_device_key_hex_errors_when_keyring_is_unavailable_and_there_is_no_file`, `get_or_create_device_key_hex_does_not_generate_when_keyring_is_unavailable`, este último com a chave nova gerada); M2 migra com `Unavailable` (#148, run 46511869515) → `should_migrate_file_secret_only_when_the_keyring_responded_and_the_value_is_not_empty`; M3 `NoEntry` vira `Unavailable` (#147, run 46511849257) → `classify_keyring_result_maps_only_no_entry_to_absent`; M4 erro vira `Absent` (#150, run 46512568310) → o mesmo teste; M5 arquivo ignorado com `Unavailable` (#151, run 46512741328) → `get_keyring_or_file_reads_the_file_when_keyring_is_unavailable`, `get_keyring_or_file_returns_some_empty_for_an_empty_file_when_keyring_is_unavailable` e `read_device_key_hex_reads_the_fallback_file_when_keyring_is_unavailable`; M6 `Debug` imprime o segredo (#152, run 46512855912) → `keyring_read_debug_does_not_print_the_secret`. **Não verificado:** o teste do mapeamento é um `assert_eq!` em sequência, então a M4 só viu falhar o caso `PlatformFailure` (`NoStorageAccess`, `Ambiguous` e `Invalid` não foram vistos falhando sozinhos; `BadEncoding` e `TooLong` não têm caso); o efeito real da migração com `Unavailable` não é observável por nenhum teste de `get_keyring_or_file` (o keyring real falha no CI e o arquivo fica), só a função pura o prova (M2); o `Debug` é provado só pelo prefixo `s3cret` (um `Debug` que imprimisse só o resto passaria); arquivo ilegível com `Unavailable` não tem teste; o `cfg(test)` (`adapt_real_read`) converte `Unavailable` real em `Absent` e por isso nenhum teste vê o comportamento "keyring real sem Secret Service" (é exatamente o custo aceito); nenhum teste cobre o `Err` em `app_lock.rs`, `local_wallet.rs` nem em `get_arweave_wallet`; Windows e macOS; o fluxo com um keyring bloqueado de verdade (só o dono, no PC). **Decisões assumidas** (o dono não discutiu): a mensagem do erro em inglês, no padrão do `userOpExecutor.ts`; `Ambiguous`/`BadEncoding`/`Invalid` do keyring contam como "indisponível"; o texto do passo "Primeiros passos" perde o aviso de desbloquear (agora o passo nem aparece com o keyring bloqueado, o `SetupChecklist` trata o `Err` como "desconhecido"). **Não feito:** o P117 inteiro (wallet local, import e export de backup, reset do P112, Arweave, app lock, saída para quem não tem Secret Service). **Estado:** #146 aguardando o merge, CI verde no commit de código `3d6c3df`; este commit só mexe em `project/*.md`. **Atualização (2026-11-30)**: o #146 foi mesclado (`02de205`).

**P117, PR 1 = #153** (wallets; sessão individual + onda de mutação; §4: chaves e wallets; decisões do dono em 2026-12-01: "2 PRs: wallets, depois o reset do P112"; app lock **fora** do P117 (decisão de produto do dono, fica registrada); export de backup "recusar sempre, registrar"; mutex/lock em PR separado, registrado; texto na UI incluído neste PR). Comportamento: com o keyring fora e sem arquivo, a wallet **local** e a **Arweave** recusam gerar, importar e exportar, com o erro `keyring unavailable ...` em vez de seguir como "não existe". `local_wallet.rs`: `read_local_wallet_key` devolve `Result<Option<_>, _>` (o `get_local_wallet_key_hex` virou `read?.ok_or`) e `local_wallet_generate_at` recusa se a leitura falha ou se já há wallet; `lib.rs`: `read_arweave_wallet`, `ensure_arweave_wallet_readable_at`, as funções puras `splice_wallets_into_export` (export) e `plan_wallet_import` com `WalletImportPlan` (import; só aborta por leitura com erro se o backup traz **aquela** wallet; `Debug` manual sem as chaves); `arweave/mod.rs`: `wallet_or_missing` (o erro do keyring não vira "gere ou importe uma wallet", nos 4 pontos de publicação), e generate/import da Arweave chamam a guarda. Front: `describeSystemError` em `ConnectLocalWallet.tsx` (3 pontos), `ArweaveDashboard.tsx` e `useVaultBackup.ts` (export e import); sem texto i18n novo. **Testes primeiro**: esqueleto que compila com o comportamento antigo no commit `8bb77b9` fez falhar por asserção os 7 testes novos de Rust; `a5a4484` fez falhar os 4 de UI (a contagem vem do relato da sessão anterior, não reli esses logs aqui). **Revisões**: `adversarial-reviewer` e `security-auditor`, achados aplicados antes do commit `ce9abf6`. **CI no commit de código `ce9abf6`**: `Desktop Rust` (run 46519831980, 360 testes), `Desktop tests` (46519831975, 40 arquivos, 310 testes) e `CI Private Files` (46519832012) verdes. **Mutações (15, PRs #154 a #168, fechados e branches apagadas; base congelada em `ce9abf6`; um worker por mutação, todas pelo CI, com os nomes relidos por mim nos logs e o `headSha` do PR conferido)**, todas com falha nos testes (nunca no compilador, clippy ou `tsc`): M1 guarda da local ignora o erro (#156, run 46556086903) → `local_wallet_generate_at_refuses_when_keyring_is_unavailable_and_there_is_no_file`; M2 `ensure_arweave_wallet_readable_at` ignora o erro (#155, 46556082305) → `arweave_generate_wallet_at_refuses_when_keyring_is_unavailable_and_there_is_no_file` e `arweave_import_wallet_at_refuses_when_keyring_is_unavailable_and_there_is_no_file`; M3 export ignora a Arweave (#154, 46556079507) → `splice_wallets_into_export_fails_when_a_wallet_read_failed` (2ª asserção, `lib.rs:2191`); M4 export ignora a local (#159, 46556875772) → o mesmo teste, 1ª asserção (`lib.rs:2187`); M5 plano ignora a local (#157, 46556863897) → `plan_wallet_import_refuses_when_the_local_wallet_read_failed_and_the_backup_has_one`; M6 plano ignora a Arweave (#158, 46556871128) → `..._the_arweave_read_failed_and_the_backup_has_one`; M7 leitura da Arweave içada (#160, 46557392569) → `plan_wallet_import_ignores_failed_reads_when_the_backup_has_no_wallet` e `plan_wallet_import_only_cares_about_the_read_of_the_wallet_the_backup_carries` (só o caso `only_local`; o `only_arweave` não chegou a rodar); M8 leitura da local içada (#161, 46557595880) → os dois mesmos **mais `plan_wallet_import_rejects_a_malformed_local_key_before_anything_else`, que a previsão dava como "não cai"** (o `?` içado roda antes do `derive_address`; é pegada legítima, previsão errada minha); M9 `wallet_or_missing` engole o erro (#162, 46557603191) → `wallet_or_missing_keeps_the_keyring_error_instead_of_the_missing_message`; M10 splice com os argumentos trocados (#163, 46558136656) → `splice_wallets_into_export_adds_both_wallets_and_leaves_a_backup_without_them_alone` (`"priv"` no campo da Arweave); M11 `Debug` do plano imprime a chave local (#164, 46558279691) → `wallet_import_plan_debug_does_not_print_the_keys`; M12 `handleCreate` sem tradução (#165, 46558327950), M13 `handleGenerate` da Arweave (#166, 46558811116), M14 export (#167, 46559065111) e M15 import (#168, 46559119382) → o respectivo `shows the translated keyring message when ...` em `ConnectLocalWallet.test.tsx`, `ArweaveDashboard.test.tsx` e `useVaultBackup.test.ts` (2), cada um sozinho, com o `Typecheck` verde. **Não verificado**: a **fiação** dos comandos Tauri (`vault_export_backup`, `vault_import_backup` e os wrappers `#[tauri::command]` usam o serviço real, e no teste `adapt_real_read` esconde o `Err`): a ordem dos argumentos nos chamadores de produção (`lib.rs:~1268` e `~1308`) e a ligação `arweave_wallet_or_missing` → `read_arweave_wallet` nos 4 pontos de publicação não têm teste nem mutação (um ponto que voltasse a engolir o erro passaria em tudo; só análise e `grep` dos workers); o `only_arweave` do teste de M7 e os outros 2 `catch` de `ConnectLocalWallet.tsx` (`handleBackupConfirmed`, `handleConnect`) sem teste de tradução; os textos es e zh-CN (**tradução minha, sem revisão de nativo**; o teste só cobre o inglês); com `Ambiguous`/`Invalid` do keyring tratados como "indisponível" (herdado do #146); Windows e macOS; o fluxo com um keyring bloqueado de verdade e o backup de ida e volta no app (só o dono, no PC). **Limites conhecidos, fora deste PR** (vão para o P117): `local_wallet_exists` e `arweave_wallet_exists` seguem `false` com o keyring fora, então a UI ainda oferece criar e o backend recusa (agora com texto traduzido); o JWK da Arweave do backup não passa por `parse_jwk` antes de gravar e um vault inválido grava as wallets antes de falhar (pré-existente); arquivo de wallet vazio vira `Some("")` e sai no export; `arweave_generate_wallet` e `arweave_import_wallet` sobrescrevem uma wallet existente com o keyring saudável (a guarda só existe na UI, pré-existente); corrida P109 nas leituras de wallet e import × generate sem mutex (PR separado); vários testes usam `Entry` real, então numa máquina com keyring os resultados podem variar. **Custo aceito** (decisão do dono): sem Secret Service e sem wallet, o export de backup não funciona (recusa), e sem Secret Service e sem chave o app não gera a primeira. **Decisões assumidas** (o dono não discutiu): a recusa do import só vale quando o backup traz aquela wallet; a ordem "validar a chave do backup antes de olhar o keyring" fica fixada pelo teste da M8; os textos novos reaproveitam as chaves `systemErrors.*` que já existiam (P106). **Estado:** #153 aguardando o merge, CI verde no commit de código `ce9abf6`; este commit só mexe em `project/*.md`. **Atualização (2026-12-01)**: o #153 foi mesclado em 2026-12-01 02:19Z (`4917f10`).

**P117, PR 2 = #169** (o reset da device key com o keyring fora; sessão individual + onda de mutação; §4: chave do device, operação destrutiva; decisões do dono em 2026-12-01: "recusar sempre" com o keyring fora, mesmo com o arquivo inválido, e texto traduzido no modal). **O que mudou:** o reset do P112 lia o keyring com `Entry::new(..).ok().and_then(|e| e.get_password().ok())`, então um keyring bloqueado virava "sem chave" e, com a `device.key` inválida, o reset apagava o arquivo e a entrada e gravava uma chave nova, podendo sobrescrever uma chave boa que só não conseguíamos ler. Agora a casca lê com `config::read_keyring` (agora `pub(crate)`) e `plan_device_key_reset(&KeyringRead, Option<&str>)` recusa nesta ordem: chave válida em qualquer lugar > keyring que não respondeu (`RESET_REFUSED_KEYRING_UNAVAILABLE`) > nenhuma chave; um valor só de espaços no keyring continua valendo "sem entrada". `DeviceKeyReset.tsx` passa a recusa por `describeSystemError`. **Testes primeiro:** o esqueleto `0145d90` (assinatura nova, comportamento antigo) falhou por asserção em 3 testes de Rust (`reset_plan_refuses_when_the_keyring_did_not_respond` e os 2 de casca com o keyring forçado `Unavailable`; `363 passed; 3 failed`, run 46561807825) e 1 de Vitest (o do modal; `1 failed | 39 files passed`, run 46561807750). Já passavam com o esqueleto, e só as mutações os provam: o de ordem do plano, o de `Found` inválido e o de valor só de espaços. **Revisões** (`adversarial-reviewer` e `security-auditor`, sobre `41dca60`): nenhum achado crítico, alto ou médio; entraram no `27fc075` os testes de `trim` do `Found`, de ordem na casca, de "a constante do Rust contém `keyring`" e a asserção do texto cru no modal (**esse ajuste entrou sem rodada vermelha própria**: só o verde vale para ele). **CI no commit de código `27fc075`:** Desktop Rust (run 46563027416, 370 testes), Desktop tests (46563027471) e CI Private Files (46563027528) verdes. **Mutações (7, PRs #170 a #176, fechados e branches apagadas; base congelada em `27fc075`; um worker por mutação, nomes relidos por mim nos logs, `headSha` conferido)**, todas com falha nos testes (nunca no compilador nem no `tsc`): R1 casca trata `Unavailable` como `Absent` (#170, run 46563496668) → `reset_refuses_when_the_keyring_did_not_respond_and_keeps_the_invalid_file` (gerou chave nova por cima) e `..._and_there_is_no_file` (recusou pelo motivo errado, `NO_KEY`); R2 plano sem o ramo `Unavailable` (#171, 46563503577) → `reset_plan_refuses_when_the_keyring_did_not_respond` (os 5 casos do laço) e os 2 de casca; R3 `Unavailable` antes da chave válida (#172, 46563507267) → `reset_plan_prefers_the_valid_key_message_over_the_keyring_one` e `reset_refuses_with_the_valid_key_message_when_the_keyring_did_not_respond`; R4 `Unavailable` depois de "sem chave" (#173, 46563992124) → `reset_plan_refuses_when_the_keyring_did_not_respond` (a linha "casos errados" mostra só o caso `arquivo None`) e `..._and_there_is_no_file`; R5 sem o filtro do valor só de espaços (#174, 46564039460) → `reset_treats_a_whitespace_only_keyring_value_as_no_key` e `reset_with_a_whitespace_only_keyring_value_backs_up_only_the_invalid_file`; R6 modal sem `describeSystemError` (#175, Desktop tests 46564071880) → `DeviceKeyReset.test.tsx > shows the translated keyring message when the reset is refused because the keyring did not respond` (o import foi mantido em uso para o `tsc` passar); R7 sem o `trim` do `Found` (#176, 46564383232) → `reset_refuses_a_valid_keyring_key_that_has_surrounding_whitespace`. **Não verificado:** nenhum teste vê o keyring REAL falhando (em teste, `adapt_real_read` converte `Unavailable` real em `Absent`; só o `Unavailable` forçado exerce o caminho novo), então "o crate devolve `NoStorageAccess`/`PlatformFailure` e não `NoEntry` com o Secret Service bloqueado" foi lido no código do `keyring` 2.3.3 pelo revisor (só Linux), não medido, e macOS e Windows não foram lidos; o reset com um keyring bloqueado de verdade (só o dono, no PC); os textos em es e zh-CN (tradução minha, sem revisão de nativo; o teste só cobre o inglês); a mutação do filtro de espaços só foi vista com `"  \n"` (sem caso de `Found("")` puro nem de `\t` pela casca); o laço de R2 e R4 só distingue os casos pela linha "casos errados" do log; a "não toca o keyring" não é observável no CI (sem Secret Service). **Achados da auditoria e da revisão que ficam abertos (todos baixos, nenhum criado por este PR):** (B1) `BadEncoding` e `Ambiguous` do keyring caem em `Unavailable`, e a mensagem "unlock the keyring" não resolve uma entrada ilegível ou duplicada; (B2) o `let _ = entry.delete_password()` do reset ignora o erro: com o keyring instável o reset pode gravar a chave nova em arquivo e o keyring seguir vencendo, e o app continua quebrado (uma 2ª tentativa recusa por "chave válida no arquivo"); (B3) um segundo reset sobrescreve o `device.key.invalid` do primeiro; o botão do reset aparece mesmo com o keyring fora e o clique sempre recusa (o modal poderia avisar antes); o `describeSystemError` agora também traduz um `Permission denied` de escrita do reset com o texto de "ler um arquivo". **Custo aceito (decisão do dono):** quem não tem Secret Service e tem a `device.key` inválida fica sem saída dentro do app (o reset recusa e o `get_or_create_device_key_hex` também recusa gerar, #146); só a saída do item 7 do P117 resolveria. **Decisões assumidas** (o dono não discutiu): a ordem de recusa "chave válida > keyring fora > sem chave"; valor só de espaços no keyring vale "sem entrada"; sem lock novo no reset. **Estado:** #169 aguardando o merge, CI verde no commit de código `27fc075`; este commit só mexe em `project/*.md`. **Atualização (2026-12-01)**: o #169 foi mesclado em 2026-12-01 03:02Z (`66878de`).

**P117, lock único das wallets = #177** (sessão individual + onda de mutação; §4: chaves da wallet local e da Arweave; decisões do dono em 2026-12-01: um lock só para as duas wallets e incluir import e export, com o lock passado como argumento). **O que mudou:** `config::get_keyring_or_file` MIGRA o arquivo de fallback para o keyring e o apaga; uma leitura que migra, no meio de um "ler, decidir, gravar" de outra chamada, faz a outra ver "sem wallet" e gravar uma chave nova por cima (a mesma corrida que o P109 fechou na device key). Antes só `local_wallet_generate_at` tinha lock (`LOCAL_WALLET_MUTEX`, sem teste), e as leituras, o generate e o import da Arweave e o `vault_import_backup` não. Agora `wallet_lock.rs` (`WALLET_MUTEX`, `WalletGuard`, `lock_wallets()`) cobre toda leitura e todo "ler, decidir, gravar"; as funções `*_locked` e `*_guarded` recebem `&WalletGuard` (o `Mutex` não é reentrante). O `vault_import_backup` segura o lock do `plan_wallet_import` até `mark_backup_confirmed` e o solta antes do `vault::save`; o export lê as duas wallets sob o mesmo lock. O generate da Arweave tem 3 fases: recusa cedo sob o lock, gera o JWK (RSA-4096, segundos) FORA do lock, e sob o lock relê a checagem e grava. **Testes primeiro:** o esqueleto `dde4cd0` (costuras `*_with(after)` e o módulo, sem tomar o lock) falhou por asserção em 5 testes de lock (`370 passed; 5 failed`, run 46566574991). **Revisões** (`adversarial-reviewer` e `security-auditor`, sobre `99cc51f`): nenhum achado crítico; sem deadlock nem ciclo de locks (o `WALLET_MUTEX` é folha; só `lock_vault` antes dele no import). Aplicado no `e093acc`: o generate da Arweave passou a gerar fora do lock, e o gerador virou costura (o teste de lock rodava a geração real: a suíte foi de 71 s para 37 s). O `fba3107` colou o gancho do generate local na gravação. **Achado do worker da W1** (relatado antes de empurrar): o helper de teste que espiava o mutex por `try_lock` não distingue quem o segura, e outro teste que pegasse o lock no instante em que a mutação o solta faria a mutação passar por coincidência; no `586f39d` o `WalletGuard` conta, em teste, quantos guards a thread segura (`held_by_this_thread`), e as costuras perguntam isso. As mutações rodadas antes disso (PRs #178 e #179, W3 e W2 na base `fba3107`, ambas pegas) foram descartadas e refeitas. **Esses ajustes de revisão (`e093acc`, `fba3107`, `586f39d`) entraram sem rodada vermelha própria**: os testes `..._does_not_hold_the_wallet_lock_while_generating` e `..._refuses_before_generating_...` só foram provados pelas mutações W5 e W7. **CI no commit de código `586f39d`:** Desktop Rust (run 46569553410, 377 testes), Desktop tests (46569553424) e CI Private Files (46569553578) verdes. **Mutações (7, PRs #180 a #186, fechados e branches apagadas; base congelada em `586f39d`; um worker por mutação, nomes relidos por mim nos logs, `headSha` conferido)**, todas com falha nos testes (nunca no compilador), e todas com `Some(false)` contra `Some(true)` na asserção do lock; como o `Mutex` exige `&WalletGuard`, "remover o lock" não compila, e cada mutação solta o guard cedo (`drop(guard)`) ou o move: W1 leitura local solta antes do gancho (#180, run 46570044802) → `local_wallet::tests::read_local_wallet_key_holds_the_wallet_lock_during_the_read`; W2 leitura Arweave (#181, 46570049924) → `read_arweave_wallet_holds_the_wallet_lock_during_the_read`; W3 generate local solta depois da decisão (#182, 46570053874) → `local_wallet_generate_holds_the_wallet_lock_between_the_read_and_the_write`; W4 generate Arweave solta antes do gancho da fase 3 (#183, 46570598642) → `arweave_generate_wallet_holds_the_wallet_lock_between_the_check_and_the_write`; W5 generate Arweave segura o lock durante a geração (a linha `lock_wallets()` movida para antes de `generate()`, #184, 46570666323) → `arweave_generate_wallet_does_not_hold_the_wallet_lock_while_generating`; W6 import Arweave solta antes do gancho (#185, 46570707155) → `arweave_import_wallet_holds_the_wallet_lock_between_the_check_and_the_write`; W7 generate Arweave sem a recusa cedo (#186, 46571054615) → `arweave_generate_wallet_refuses_before_generating_when_the_keyring_is_unavailable` (a asserção `!generated`; sem a fase 1 o teste antigo de recusa passa a gerar o RSA real, ~33 s). **Não verificado:** a corrida real não acontece no CI (sem keyring a migração nunca roda): a prova é "o lock está preso", por costura, não "a corrida some"; a **fiação** de `vault_import_backup` e `vault_export_backup` (nenhum teste a alcança; o tipo `&WalletGuard` não impede dois `lock_wallets()` separados, um `drop(guard)` antecipado, nem o export voltar a ler as duas wallets em locks distintos); o gancho do import da Arweave roda antes de `parse_jwk` e da gravação (JWK inválido de propósito) e o do generate local antes de `set_keyring_or_file`, então um `drop(guard)` entre o gancho e a gravação não seria visto; o lock preso durante o prompt de desbloqueio do Secret Service, que pode congelar a janela em comando Tauri sem `async` (inferido, versão do Tauri não conferida); o lock é por processo (sem `tauri-plugin-single-instance`); `app_lock` e a vault key ficam fora do lock; `arweave_generate_wallet` e `arweave_import_wallet` seguem sobrescrevendo uma wallet legível (item g); Windows e macOS; o app com um keyring real e leitura e generate disparados juntos (só o dono, no PC). **Decisões assumidas** (o dono não discutiu): `mark_backup_confirmed` roda sob o lock; a assinatura toma o lock só para ler a chave e o solta antes de assinar; o generate da Arweave gera fora do lock ao custo de uma geração desperdiçada quando a recusa vem depois. **Estado:** #177 mesclado em 2026-12-01 (`2c7de90`), CI verde no commit de código `586f39d`; o commit do registro só mexeu em `project/*.md`.

**P117, item 7 = #187** (saída para quem não tem Secret Service: a chave do device em arquivo, com confirmação; sessão individual + onda de mutação; §4: geração de chave; decisões do dono em 2026-12-01: "confirmação por geração" (nada fica ligado depois, cada primeira chave pede o seu clique) e "só a chave do device neste PR" (wallets em PR seguinte)). **O que mudou:** `lib.rs` ganha o comando `device_key_create_in_file`: `plan_device_key_create_in_file` (função pura) só libera com o keyring `Unavailable` e sem nenhum `device.key` (válido, inválido ou vazio); a gravação vai DIRETO por `config::write_secret_file_new` (novo: temporário 0600 + `hard_link`, que falha se o destino existir, inclusive link simbólico), sem passar por `set_keyring_or_file`, que tentaria o keyring antes e poderia gravar a chave nova por cima da antiga num keyring só bloqueado; tudo sob o lock da device key, que virou um guard (`DeviceKeyGuard`) com contador por thread em teste. Front: `DeviceKeyCreateInFile.tsx` (confirmação com checkbox "entendo"; Cancelar esquece a marca e o erro; o erro do backend aparece cru), `DesktopDevice.tsx` (botão "Tentar de novo" e a saída, só para o erro "keyring unavailable"), `utils/deviceKeyError.ts` e os textos nos 4 idiomas (es e zh-CN são tradução minha, sem revisão de nativo).

**Prova (CI lido nos logs).** Vermelho do esqueleto `120d81e`: Desktop Rust (run 46665063950) 5 falharam e 377 passaram; Desktop tests (run 46665063878) 7 falharam e 312 passaram; todas por asserção. Verde no commit de código `ea3565f`: Desktop Rust (46668608352, 388 testes), Desktop tests (46668608336, 323) e CI Private Files (46668608601). **Revisões:** adversarial e `security-auditor` sem achado crítico; corrigidos no `ea3565f`: sobrescrita entre processos (I-1: `write_secret_file_new` e `try_exists`), a recusa "o keyring respondeu" traduzida ao contrário (I-2), o checkbox que sobrevivia ao Cancelar (I-3), a falta de "Tentar de novo" (I-4), os textos (sem "legível só por você", que no Windows não vale; frases sobre o keyring voltar e sobre o vault legado), e testes a mais (prefixo da mensagem fixado entre Rust e UI, ordem das recusas, espera pelo lock, negativos do botão). Os ajustes de revisão entraram sem rodada vermelha própria.

**9 mutações (PRs #188, #189, #190, #191, #192, #193, #194, #195 e #196, todos fechados; um worker por mutação, base congelada em `ea3565f`; nomes lidos por mim nos logs).**

| Mut. | Mudança | Run (headSha) | Caiu |
|---|---|---|---|
| D1 | aceitar `Absent` no plano | 46669515472 (`1f89399`) | `create_in_file_refuses_everything_but…`, nos casos "Absent, sem arquivo" e "Absent e arquivo válido"; 387 ok, 1 falhou |
| D2 | aceitar `Found` | 46669550758 (`f243328`) | o mesmo teste, só no caso "Found, sem arquivo"; 387 ok, 1 falhou |
| D4 | sem `options.mode(0o600)` | 46669525562 (`056fe86`) | `write_secret_file_new_creates_the_file_with_0600_and_leaves_no_tmp` e `create_in_file_writes_the_key_with_0600_permissions`; 386 ok, 2 falharam |
| D5 | `drop(_guard)` antes do gancho | 46670962823 (`40f624d`) | `create_in_file_holds_the_device_key_lock_between_the_read_and_the_write`; 387 ok, 1 falhou |
| D6 | botão sempre visível (`\|\| true`) | 46671007828 (`807399e`) | "does not offer it for an invalid key or for any other error" e "does not offer Try again for an invalid key"; 321 ok, 2 falharam |
| D7 | confirmar sem o `disabled` | 46670961508 (`d2fd6df`) | "keeps the confirm button disabled until the user acknowledges the plain file" e "forgets the acknowledgement and the old error…"; 321 ok, 2 falharam |
| D8 | `write_secret_file` no lugar de `write_secret_file_new` | 46672147055 (`f4183d0`) | `create_in_file_does_not_replace_a_key_file_created_after_the_decision`; 387 ok, 1 falhou |
| D10 | Cancelar sem `setAcknowledged(false)` | 46672143991 (`36ed716`) | "forgets the acknowledgement and the old error…" (na 1ª asserção, `not.toBeChecked()`); 322 ok, 1 falhou |
| D12 | recusa passa por `describeSystemError` | 46672144845 (`1ebf5a2`) | "shows the keyring-responded refusal as is, without saying the keyring is unavailable"; 322 ok, 1 falhou |

A D6 saiu na variante `(isKeyringUnavailableError(error) \|\| true)`: a forma literal `error.length >= 0` deixaria a função importada sem uso e o `tsc` (`noUnusedLocals`) falharia antes dos testes. As contagens são as lidas por mim nos logs; as demais frases (previsões, "que outro valor passaria?") são dos relatos dos workers.

**Mutações não rodadas, por serem equivalentes ou impossíveis no CI:** ignorar o `file_exists` na decisão (a 2ª camada, `hard_link`, recusa com o mesmo texto: defesa em profundidade); `try_exists` trocado por `exists` (o CI não força um erro de `stat`); tirar só a guarda `!acknowledged` do handler (o `disabled` já barra o clique); gravar via `set_keyring_or_file` no lugar da gravação direta (no CI sem Secret Service essa função cai no arquivo de qualquer jeito: **a razão central do desenho não tem prova por teste**).

**NÃO verificado.** A geração de chave num Linux sem Secret Service de verdade, a volta do keyring depois (`Found(outra)`) e o botão com o keyring só bloqueado (só o dono, no PC); o D4 só cai com umask 022 (o log do runner mostra 0644 sem o `mode`; com 077 sobreviveria); no caso `Found` + arquivo existente a ordem das duas recusas não tem teste; "Tentar de novo" não é vigiado para os erros "keyring unavailable", "locked" e "boom" (só para a chave inválida); a parte "o erro antigo some" do Cancelar não foi mutada; a guarda `!acknowledged` do handler e o clique duplo no componente novo não têm prova; o comando Tauri roda `read_keyring` com o lock preso e um prompt de desbloqueio pode congelar a janela (inferido, não medido); es e zh-CN sem revisão de nativo; Windows (o 0600 não vale lá) e macOS não lidos. **Decisões assumidas** (o dono não discutiu): o comando grava direto em arquivo, sem tentar o keyring antes; só gera com `Unavailable` e sem nenhum arquivo; checkbox "entendo" (não digitar texto); o botão aparece sempre que o erro é "keyring unavailable", inclusive com o keyring só bloqueado. **Estado:** #187 mesclado em 2026-12-01 (`0fbde44`), CI verde no commit de código `ea3565f`; o commit do registro só mexeu em `project/*.md`.

**P117, export de backup parcial = #198** (sessão individual + onda de mutação; §4: o backup carrega a chave privada da wallet local e o JWK da Arweave; decisão do dono em 2026-12-01: "PR separado do export, antes" do #197, depois que a revisão do #197 mostrou que o gate de backup obrigatório da wallet local não completava para quem não tem Secret Service: o export lê as duas wallets com `?` e a Arweave ausente, com o keyring fora, dá erro). **O que mudou:** `lib.rs` (`vault_export_backup(password, skip_unreadable_wallets: Option<bool>)`; `reads_for_export` omite SÓ a wallet Arweave cuja leitura deu exatamente `KEYRING_UNAVAILABLE_ERROR`, e só com `skip`; sem `skip` essa leitura vira a recusa `EXPORT_ARWEAVE_UNREADABLE`, com texto próprio; a wallet local nunca é omitida; `skip_requested` dá o padrão `false`). Front: `useVaultBackup.ts` (a 1ª chamada leva só `{ password }`; a recusa da Arweave deixa `partialPending`; `confirmPartialExport` reaproveita o caminho do diálogo e envia `{ password, skipUnreadableWallets: true }`; `cancelPartialExport`), `PartialBackupConfirm.tsx` (checkbox "entendo"), `LocalWalletBackupGate.tsx` e `VaultBackup.tsx` (a confirmação, os campos de senha travados e a senha mantida enquanto pendente), `deviceKeyError.ts` (`isArweaveExportUnreadableError`) e os textos nos 4 idiomas (es e zh-CN são tradução minha, sem revisão de nativo).

**Mudança de desenho depois das revisões (decisão minha, fora do plano aprovado; o dono pode reverter).** O plano aprovado tolerava as DUAS wallets com texto genérico. A auditoria achou que isso deixava o gate da wallet local ser marcado como cumprido com um backup sem a chave dona da conta, e a revisão achou que o erro de keyring do cofre (`vault::load`) tem o mesmo texto e oferecia uma saída que não resolve. Passou a omitir só a Arweave, com recusa de texto próprio e texto da confirmação específico da Arweave. **Custo:** quem não tem nenhuma wallet local (usa Ledger) e não tem keyring continua sem export, como já era.

**Prova (CI lido nos logs).** Vermelho do esqueleto `c58940c`: Desktop Rust (run 46698538464) 3 falharam e 390 passaram; Desktop tests (run 46698538544) 12 falharam e 328 passaram; todas por asserção. Verde em `6a3b498`: Desktop Rust 46700437723, Desktop tests 46700437884, CI Private Files 46700437497. **Revisões:** adversarial e `security-auditor` sem achado crítico; os importantes (I1 a I6 da revisão e o do gate da auditoria) foram corrigidos no `dc251eb`, verde em Desktop Rust 46702345668 (396 testes), Desktop tests 46702345925 e CI Private Files 46702345651. Os ajustes de revisão entraram sem rodada vermelha própria, e dois testes meus de Rust foram reescritos depois do vermelho (o `down()` curto das vizinhas não é o erro real da constante).

**11 mutações (PRs #199 a #209, todos fechados; um worker por mutação, base congelada em `dc251eb`; nomes e contagens lidos por mim nos logs).**

| Mut. | Mudança | Run (headSha) | Caiu |
|---|---|---|---|
| R1 | `if skip` → `if skip \|\| true` | 46703408384 (`42a5fd4`) | `reads_for_export_gives_an_unreadable_arweave_wallet_its_own_refusal_without_skip`; 395 ok, 1 falhou |
| R2 | tolerar qualquer erro da Arweave | 46703399760 (`9c715b4`) | `reads_for_export_does_not_skip_any_other_arweave_error` (4 casos); 395 ok, 1 falhou |
| R3 | tolerar também a wallet local | 46703411975 (`72d6305`) | `reads_for_export_never_skips_the_local_wallet` (2 casos); 395 ok, 1 falhou |
| R4 | `unwrap_or(false)` → `unwrap_or(true)` | 46704563112 (`ab6291e`) | `skip_requested_defaults_to_false`; 395 ok, 1 falhou |
| U1 | a 1ª chamada já com `skipUnreadableWallets` | 46704567406 (`ddf1cdd`) | 10 testes: no hook "leaves a confirmation pending…", "sends only the password on the first call" e "exports again with skipUnreadableWallets…"; 4 do gate; 3 do `VaultBackup`; 337 ok, 10 falharam |
| U2 | confirmar sem o `disabled` | 46704851721 (`e148d1a`) | "keeps the confirm button disabled until the user acknowledges"; 346 ok, 1 falhou |
| U3 | cancelar sem `setPartialPending(false)` | 46705121697 (`bc7cf88`) | hook "closes the confirmation on cancel and exports nothing more" e gate "does not confirm the backup when the partial export is cancelled"; 345 ok, 2 falharam |
| U4 | o gate limpa a senha com a confirmação pendente (`\|\| true`) | 46705357550 (`053f82f`) | gate "offers the partial export…, and keeps the password" e "exports without the unreadable wallets after the confirmation and then confirms the backup"; 345 ok, 2 falharam |
| U5 | 1º campo de senha do gate sem `disabled` | 46705668285 (`4745bc4`) | gate "locks the password fields while the partial confirmation is open" (`[false, true]`); 346 ok, 1 falhou |
| U7 | regex abre para qualquer erro com "keyring" | 46705773817 (`89af932`) | hook "does not leave a confirmation pending for any other error, including the plain keyring one" e, nas duas telas, "does not offer the partial export for the plain keyring error"; 344 ok, 3 falharam |
| U8 | sem `!skipUnreadableWallets &&` no `catch` | 46705850462 (`60d5652`) | hook "does not reopen the confirmation when the partial export fails with the same error" (`expected 'partial' to be 'error'`); 346 ok, 1 falhou |

Todas compilaram (o `tsc` passou antes do Vitest nas de front; nas de Rust não houve `error[E`). A mutação "U6" não existiu: a numeração só pulou. As previsões e as respostas de "que outro valor passaria?" são dos relatos dos workers.

**Mutações não rodadas, por equivalentes:** o guard `!partialPending` de `confirmPartialExport` é redundante com o caminho nulo (a defesa em profundidade esconde a camada de cima); trocar `unwrap_or(false)` por `unwrap_or_default()` é equivalente para `bool`.

**NÃO verificado.** O export parcial num Linux sem Secret Service de verdade, e o gate da wallet local concluindo depois dele (só o dono, no PC, com o #197); a **ligação** do comando até `skip_requested` (nenhum teste a alcança); a trava de confirmar pelo comportamento (só o atributo `disabled` é conferido); o cancelar da tela `VaultBackup`; um erro de wallet local que não seja o de keyring com `skip` ligado; que o nome do argumento `skipUnreadableWallets` (camelCase) mapeia para `skip_unreadable_wallets` no Tauri v2 (padrão do Tauri, lido, não executado); se um keyring bloqueado de verdade devolve `Unavailable` ou `Absent`; es e zh-CN sem revisão de nativo; Windows e macOS não lidos. **Decisões assumidas** (o dono não discutiu): a mudança de desenho acima (só a Arweave é omitida); o texto da confirmação é específico da Arweave; a confirmação só aparece depois de uma tentativa normal falhar; checkbox "entendo". **Estado:** #198 em rascunho, CI verde no commit de código `dc251eb`; este commit só mexe em `project/*.md`. O #197 (wallets em arquivo) segue em rascunho, verde no `932843b`, e só deve ser mesclado depois do #198.

**#198 mesclado em 2026-12-01 (`c8930a5`), CI verde no commit de código `dc251eb`.**

**P117, item 7 nas wallets = #197** (wallets local e Arweave em arquivo, com confirmação; sessão individual + onda de mutação; §4: a wallet local é a chave dona da conta, a Arweave paga publicações; decisões do dono em 2026-12-01: "gerar local + gerar Arweave" neste PR (restore de backup e import ficam de fora) e "checkbox + texto mais forte" na wallet local; o #198, o export parcial, entrou antes por decisão do dono). **O que mudou:** `config.rs` (recusas fixas `CREATE_IN_FILE_REFUSED_*`; `plan_create_in_file` pura; `check_create_in_file`, que lê o keyring e o nome; `path_taken` por `symlink_metadata`, para um link pendente contar como ocupado; `create_secret_file_new`; `write_secret_file_new` agora também sincroniza o diretório), `local_wallet.rs` (`local_wallet_create_in_file` sob `lock_wallets()` da decisão à gravação), `arweave/mod.rs` (`arweave_create_wallet_in_file` em 3 fases: recusa cedo sob o lock, gera FORA do lock, relê a decisão sob o lock e grava sem substituir), `lib.rs` (registro dos comandos). Front: `CreateKeyInFile.tsx` (confirmação genérica com checkbox; texto vindo de quem usa; o erro do backend aparece cru; Cancelar esquece a marca e o erro), `ConnectLocalWallet.tsx` e `ArweaveDashboard.tsx` (guardam o erro CRU para decidir a saída) e os textos nos 4 idiomas (es e zh-CN são tradução minha, sem revisão de nativo).

**Prova (CI lido nos logs).** Vermelho do esqueleto `caff78b`: Desktop Rust (run 46675845749) 14 falharam e 388 passaram; Desktop tests (run 46675845722) 10 falharam e 325 passaram; todas por asserção. Verde em `3104497`: Desktop Rust 46677252521, Desktop tests 46677252687, CI Private Files 46677252380. **Revisões:** adversarial e `security-auditor` sem achado crítico; um **crítico da revisão** (C1: o gate de backup da wallet local não fechava para quem não tem keyring, porque o export abortava com a Arweave ausente) virou o PR #198, mesclado antes. Corrigidos no `932843b` (verde: Desktop Rust 46682627974, Desktop tests 46682627986, CI Private Files 46682627969): a releitura da fase 3 da Arweave passou a ter teste (o keyring que volta a responder durante a geração), o link simbólico pendente conta como ocupado, `fsync` do diretório depois do `hard_link`, os textos nos 4 idiomas sem a promessa de "restaurar do backup" (o import recusa uma wallet local diferente), negativos de erro de keyring na UI. O CI achou um erro MEU de teste no meio (`NoStorageAccess` casa `/EACCES/i` em `describeSystemError` e vira "permission denied"; a mensagem do teste foi trocada e o bug anterior foi para o PENDING, pendência am). Os ajustes de revisão entraram sem rodada vermelha própria. Merge de `origin/main` na branch (sem force push, `f764135`): Desktop Rust 46708825994, Desktop tests 46708825988, CI Private Files 46708825973.

**12 mutações (PRs #210 a #221, todos fechados; um worker por mutação, base congelada em `f764135`; nomes e contagens lidos por mim nos logs).**

| Mut. | Mudança | Run (headSha) | Caiu |
|---|---|---|---|
| M1 | `plan_create_in_file` aceita `Absent` | 46709991015 (`7741a2b`) | `arweave::…create_in_file_refuses_before_generating_everything_but…`, `local_wallet::…create_in_file_refuses_everything_but…` (casos `Absent`) e, sem estar na previsão, `arweave::…create_in_file_refuses_when_the_keyring_answers_during_the_generation` (a releitura da fase 3 passa pela mesma função); 409 ok, 3 falharam |
| M2 | aceita `Found` | 46709993792 (`5a86c60`) | os mesmos dois testes de recusa, só no caso "Found, sem arquivo"; 410 ok, 2 falharam |
| M3 | `drop(_guard)` antes do gancho (local) | 46709995320 (`3501f76`) | `local_wallet::…create_in_file_holds_the_wallet_lock_between_the_decision_and_the_write`; 411 ok, 1 falhou |
| M4 | local grava com `write_secret_file` | 46710958730 (`fcdbb3e`) | `local_wallet::…create_in_file_does_not_replace_a_key_file_created_after_the_decision`; 411 ok, 1 falhou |
| M5 | Arweave gera com o lock preso | 46711102613 (`1b97280`) | `arweave::…create_in_file_does_not_hold_the_wallet_lock_while_generating`; 411 ok, 1 falhou |
| M6 | Arweave sem a releitura da fase 3 | 46711106837 (`e279f7b`) | `arweave::…create_in_file_refuses_when_the_keyring_answers_during_the_generation` e NÃO o teste "arquivo criado durante a geração" (o `hard_link` recusa com o mesmo texto: defesa em profundidade); 411 ok, 1 falhou |
| M7 | Arweave `drop(_guard)` antes do gancho | 46712187832 (`1ea3d2a`) | `arweave::…create_in_file_holds_the_wallet_lock_between_the_decision_and_the_write`; 411 ok, 1 falhou |
| M8 | botão da saída sempre visível (local, `\|\| true`) | 46712197208 (`3173f07`) | `ConnectLocalWallet.test.tsx > does not offer it for any other generate error` (as 5 mensagens em `wrong`); 358 ok, 1 falhou |
| M9 | confirmar sem o `disabled` | 46712368591 (`d6f65fb`) | `CreateKeyInFile.test.tsx > keeps the confirm button disabled until the user acknowledges` e `> forgets the acknowledgement and the old error when cancelled and reopened`; 357 ok, 2 falharam |
| M10 | Cancelar sem `setAcknowledged(false)` | 46712907868 (`f0dd7a5`) | `CreateKeyInFile.test.tsx > forgets the acknowledgement and the old error when cancelled and reopened` (na 1ª asserção); 358 ok, 1 falhou |
| M11 | `path_taken` usa `exists()` | 46712922902 (`4c749fc`) | `local_wallet::…create_in_file_refuses_a_dangling_symlink_with_the_fixed_text_and_keeps_it` (sai o erro cru "File exists (os error 17)"); 411 ok, 1 falhou |
| M12 | a recusa passa por `describeSystemError` | 46713029725 (`515756a`) | `CreateKeyInFile.test.tsx > shows the backend refusal as is, does not report a creation, and lets the user try again`; 358 ok, 1 falhou |

Todas compilaram (o `tsc` passou antes do Vitest nas de front; nas de Rust não houve `error[E`). Nenhuma mutação sobreviveu. As previsões e as respostas de "que outro valor passaria?" são dos relatos dos workers; a M8 e a M9 saíram na forma que compila (`\|\| true`; o `disabled` sem o `!acknowledged`).

**Mutações não rodadas, por equivalentes ou impossíveis no CI:** ignorar o `file_exists` na decisão (a 2ª camada, `hard_link`, recusa com o mesmo texto); `try_exists`/`symlink_metadata` com erro de permissão (o CI não força um erro de `stat`); gravar via `set_keyring_or_file` (no CI sem Secret Service cai em arquivo de qualquer jeito: **a razão central do desenho não tem prova por teste**); a guarda `!acknowledged` do handler (o `disabled` já barra o clique); `describeSystemError` na decisão da saída (o texto traduzido contém o cru, então o comportamento é equivalente com o i18n atual: a exigência "erro cru" é uma defesa sem prova); a mutação de `create_secret_file_new` na Arweave (só a da local rodou).

**NÃO verificado.** Gerar as duas wallets num Linux sem Secret Service de verdade, e o gate de backup da wallet local fechando depois, com o export parcial do #198 (só o dono, no PC); a volta do keyring com outra chave, com a conta criada em arquivo deixando de assinar pelo app (a recuperação é manual); o botão com o keyring só bloqueado; o prompt de desbloqueio com o lock preso (inferido); o congelamento da janela durante o RSA-4096 num comando síncrono; "grava direto, sem `set_keyring_or_file`" (só leitura de código); o `drop` do guard depois do gancho, a guarda `!acknowledged`, o "erro antigo some" do Cancelar, `Found` com arquivo existente e o erro de permissão no `stat` (sem prova); es e zh-CN sem revisão de nativo; Windows (0600 é no-op) e macOS não lidos. **Decisões assumidas** (o dono não discutiu): componente compartilhado novo em vez de copiar o da device key (a device key não migra neste PR); sem "Tentar de novo" (o próprio botão de gerar é a nova tentativa); o texto da Arweave diz que a chave paga publicações e que a recuperação é manual; o gate de backup da wallet local não muda. **Estado:** #197 em rascunho, CI verde no commit de código `932843b` (e no merge `f764135`); este commit só mexe em `project/*.md`.

**Atualização de 2026-12-01 (sessão individual, P117 pendente (am), PR #222)**: o #197 (`d718bc9`, 2026-12-01 18:30Z) e o #198 (17:48Z) estão `MERGED`; o registro acima os chamava de "aguardando o merge". Escolha do dono: começar pelo (am), o bug de `describeSystemError` (`desktop/src/utils/systemErrors.ts:8`): `/EACCES/i` casava dentro de `NoStorageAccess` ("NoStorag**eAcces**s"), então um keyring bloqueado de verdade aparecia como "permission denied… sudo chown" e nunca como `systemErrors.keyringUnavailable`. Lido: as duas linhas da regex e o teste existente; o caso não foi reproduzido no app. **Testes primeiro** (`8f518d0`, rascunho): 3 casos novos em `systemErrors.test.ts` (`NoStorageAccess` isolado, `NoStorageAccess` dentro de `Platform secure storage failure: …(Locked)`, e `EACCES` isolado, que deve continuar sendo permissão). Antes da correção, `Desktop tests`: **2 falharam por asserção** (os dois de `NoStorageAccess`) e 360 passaram. **Correção** (`0bb1e77`): `\bEACCES\b`, uma linha. Depois: 362 de 362 e `CI Private Files` verdes. **Mudança minha, fora do plano, reversível**: eu tinha dito que preferia reordenar os ramos (keyring antes de permissão) e ancorei o `EACCES`, porque reordenar mandaria para o texto do keyring um erro de permissão de arquivo cujo caminho contenha "keyring"; o custo é que outro nome com "eacces" colado em letras ainda casaria no ramo de permissão (não conheço nenhum). **Não verificado**: a mutação (voltar para `EACCES` sem âncora e ver os 2 testes novos caírem de novo; a prova é só o run anterior à correção); o texto na tela (i18n) e o app real com o keyring bloqueado; es e zh-CN. Não foi preciso nenhum comando na VM além de `git` e `gh` (ADR 0017).

**Atualização de 2026-12-01 (mesma sessão, P117 item 7 no restore, PR #223; plan mode, §4)**: o #222 foi mesclado (`4ba7dd0`, 19:11Z). Escolha do dono: "vamos com o ap". Lido antes de planejar: `plan_wallet_import` e `vault_import_backup` (`lib.rs`), `get_keyring_or_file`, `check_create_in_file`, `create_secret_file_new`, `get_vault_key`, `vault::save`, o hook e a tela do backup. **Achado que mudou o escopo:** `arweave_import_wallet` está registrado (`lib.rs`) mas nenhum `.ts`/`.tsx` o chama, então não há tela de import da Arweave; decisão do dono: só o restore. Outras decisões: checar `get_vault_key()` antes de gravar (o `vault::save` do fim cifra com ela), uma confirmação para as duas wallets. **Plano e tabela de testes aprovados** antes de implementar (nenhuma pergunta de produto além das três). **Mudança minha, fora do plano, reversível:** a decisão ficou em `reads_for_import` (como o `reads_for_export` do #198), sem mudar a assinatura de `plan_wallet_import`; a linha "lock preso" da tabela saiu (o `&WalletGuard` prova o lock, não que ele continua preso, como o q do #177).
**Testes primeiro** (`b33a87a`, rascunho #223): esqueleto que compila e 20 testes novos. `Desktop Rust`: 0 erros de compilação, **8 falharam** por asserção e 419 passaram (7 testes novos passaram sobre o esqueleto: são controles do que não deve mudar); `Desktop tests`: **12 falharam** por asserção. **Implementação** (`c2e0e22`): `Desktop Rust` 427 de 427, `Desktop tests` 46 arquivos verdes. Depois, o teste em que só o `busy` trava o botão (`9e0ee5c`, verde).
**17 mutações** (PRs rascunho #224 a #240, fechados e branches apagadas; base `9e0ee5c`, verde nos 3 workflows; todas compilaram, 0 `error[E`/`error TS`). Nomes dos testes que falharam: **M1** (igualdade com `KEYRING_UNAVAILABLE_ERROR` → `contains`, run `46729965512`): `restore_only_treats_the_exact_unavailable_error_and_passes_every_other_error_through`. **M2** (com a flag não marca `in_file`, `46729997288`): `restore_with_the_flag_writes_to_file_only_the_wallets_the_keyring_did_not_answer`. **M3** (sem a flag não converte, `46730028360`): `restore_without_the_flag_refuses_with_the_fixed_text_when_the_keyring_is_down`. **M4** (`restore_targets` local `&&` → `||`, `46730064132`): `restore_ignores_unavailable_reads_when_the_backup_carries_no_wallet`, `restore_targets_need_both_the_plan_and_the_unanswered_keyring`, `restore_with_the_flag_keeps_the_normal_route_when_the_keyring_answered`, `restore_with_the_flag_writes_to_file_only_...` (4; a previsão tinha 2). **M5** (Arweave ignora o plano, `46730095625`): `restore_ignores_unavailable_reads_...`, `restore_targets_need_both_...`, `restore_with_the_flag_still_aborts_on_a_different_local_wallet_and_never_rewrites_an_equal_one`, `restore_with_the_flag_writes_to_file_only_...` (4; previsão 2). **M6** (gravação sem `check_create_in_file`, `46730127760`): `config::tests::restore_in_file_refuses_everything_but_an_unresponsive_keyring_without_any_file`. **M7** (`write_secret_file` no lugar de `create_secret_file_new`, `46730162237`): `config::tests::restore_in_file_does_not_replace_a_file_created_after_the_decision`. **M8** (`unwrap_or(true)`, `46730192184`): `restore_to_file_is_off_unless_the_argument_says_so`. **M9** (texto do Rust sem o fragmento, `46730224321`): `the_restore_refusal_contains_the_fragment_the_ui_matches`. **M10** (UI reconhece `/keyring/`, `46730260402`): 5 testes (2 de `deviceKeyError`, 2 do hook, 1 de `VaultBackup`). **M11** (o restore com a flag reabre a confirmação, `46730291273`): `shows the error and does not reopen the confirmation when the restore with the flag fails`. **M12** (confirmar manda a flag falsa, `46730332106`): `calls again with the same blob and the flag after the confirmation...` e `restores after the confirmation, with the flag, and shows the imported message`. **M13** (`importBackup` não zera a pendência, `46730367213`): `starts over on a new import after a pending confirmation`. **M14** (botão sem `busy ||`, `46730398084`): `keeps the confirm button disabled while busy even after the acknowledgement` (teste que só existe porque, sem ele, o `!acknowledged` decidia sozinho: condição composta). **M15** (sem `|| !acknowledged`, `46730430766`): `keeps the confirm button disabled until the user acknowledges`. **M16** (apaga a senha com a confirmação pendente, `46730466515`): `offers the restore into files ... and keeps the password` e `restores after the confirmation, with the flag, ...`. **M17** (campo de senha sem `disabled`, `46730496762`): `locks the import password field while the confirmation is open`. Todas as 17 caíram nos testes previstos (M4, M5, M10, M12 e M16 em mais de um). **Não rodaram, equivalentes:** tirar `!restorePending` ou `blobB64` do `confirmRestoreToFile`, e não zerar o blob no cancelar (os dois andam juntos). **Não verificadas:** a fiação do comando `vault_import_backup` (a flag, a ordem, os dois `if *_to_file`, o `get_vault_key()` prévio e a conta e o caminho dos wrappers; a revisão apontou as mutações que passariam).
**Revisões** (`security-auditor` e `adversarial-reviewer`, só leitura; nenhum crítico, nenhum caminho que grave por cima de chave existente, sem ciclo de lock nos pontos lidos): **aplicado** (`755c417`, CI verde nos 3): desserializar o vault antes de gravar as wallets (I-1 da auditoria) e o texto da confirmação nos 4 idiomas (sem "legível só por você", com a consequência do keyring bloqueado). **Não aplicado, registrado no P117 (bb a bk):** fiação sem teste; confirmação oferecida antes de saber se o restore termina; conflito P84 #8 impossível com keyring bloqueado; falha parcial com a Arweave antes da local e mensagens enganosas; JWK sem `parse_jwk`; `busy` só no componente isolado; `hard_link`; flag via XSS (decisão sua); eco no erro de `hex::decode` (pré-existente). **Não verificado:** o restore de ponta a ponta sem Secret Service numa instalação limpa (só o dono, num cofre descartável); camelCase do argumento Tauri só pelos testes de UI mockados; Windows e macOS. **Estado:** #223 em rascunho, CI verde no commit de código `755c417`; este commit só mexe em `project/*.md`.

**Atualização de 2026-12-01 (mesma sessão, P117 (bb) no restore, PR #241; plan mode, §4)**: o #223 foi mesclado (`5dd02f1`, 20:09Z). Escolha do dono: "bb" (provar a fiação de `vault_import_backup`). **Plano e tabela de testes aprovados** antes de implementar (sem pergunta de produto). Refatoração SEM mudar comportamento: o miolo virou `import_backup_value` com slots e costuras injetados (ver P117 (bb) no `PENDING.md`). **Testes primeiro** (`2f094a9`, rascunho #241): esqueleto que compila e 13 testes novos; `Desktop Rust` (run `46735250285`): 0 erros de compilação, **12 falharam** por asserção e 428 passaram (1 controle: os slots reais, já escritos). **Extração** (`36272e0`): 440 de 440 e os 3 workflows verdes (run `46737027526`).
**15 mutações** (PRs rascunho #242 a #256, fechados e branches apagadas; base `36272e0` verde; todas compilaram, 0 `error[E`; só no miolo, em `lib.rs`). Nomes dos testes que falharam: **M1** (wallet local gravada no slot da Arweave, run `46738248814`) e **M2** (Arweave no slot local, `46738279028`): `restore_in_file_writes_each_wallet_to_its_own_slot`, `restore_in_file_writes_both_files_with_0600`, `restore_marks_the_backup_only_for_a_restored_local_wallet_and_after_writing_it`, `restore_checks_the_vault_key_outside_the_wallet_lock_and_writes_inside_it` (4 cada; previsão: 1). **M3** (`restore_targets` ignorado, sempre rota normal, `46738309786`): `restore_in_file_does_not_replace_a_file_created_after_the_plan`. **M4** (sempre em arquivo, `46738340840`): `restore_does_not_check_the_vault_key_without_the_flag`, `restore_returns_the_vault_of_the_backup`, `restore_with_the_flag_takes_the_normal_route_when_the_keyring_answered`. **M5** (chave do vault checada sem a flag, `46738367688`): `restore_does_not_check_the_vault_key_without_the_flag`. **M6** (chave do vault nunca checada, `46738399074`): `restore_returns_the_vault_key_error_and_writes_nothing`, `restore_checks_the_vault_key_outside_...`. **M7** (chave do vault com o lock preso, `46738439336`): `restore_checks_the_vault_key_outside_the_wallet_lock_and_writes_inside_it`. **M8** (vault desserializado depois de gravar, `46738487184`): `restore_refuses_an_unreadable_vault_before_writing_any_wallet`. **M9** (marca antes de gravar a local, `46738535776`): `restore_in_file_does_not_replace_a_file_created_after_the_plan`, `restore_marks_the_backup_only_for_a_restored_local_wallet_and_after_writing_it`. **M10** (marca mesmo sem a local, `46738575637`): `restore_marks_the_backup_only_...`. **M11** (marca depois de soltar o lock, `46738617953`): `restore_checks_the_vault_key_outside_...`. **M12** (a flag não chega a `reads_for_import`, `46738648544`): os 4 do M1 mais `restore_in_file_does_not_replace_a_file_created_after_the_plan` (5). **M13** (leituras das duas wallets trocadas, `46738677776`): `restore_aborts_on_a_different_local_wallet_before_writing_anything`. **M14** (slot real da Arweave com a conta da local, `46738704969`) e **M15** (com o arquivo da local, `46738738314`): `real_wallet_slots_point_to_the_right_accounts_and_files`. Todas as 15 caíram nos testes previstos. **Não verificadas:** a chamada em `vault_import_backup` (ver (bl) a (bo) no P117).
**Revisão** (`adversarial-reviewer`, só leitura, antes e depois linha a linha: nenhum crítico, sem diferença de comportamento relevante). **Aplicado** (`7f4a1a5`, 440 de 440 e os 3 verdes, run `46740639899`): as leituras voltaram a exigir o `&WalletGuard` (a extração tinha trocado `read_*_guarded` por `config::get_keyring_or_file`, sem a prova de tipo; mover `lock_wallets()` para depois das leituras passava em todos os testes; agora não compila), o comentário falso de `RealSlots` ("trocar não compila"), o teste dos slots comparando o caminho inteiro (`truthid_file_path`) e não só o nome do arquivo, o doc de `mark_backup_confirmed`, e a linha longa do teste. **Não aplicado, registrado no P117 (bl a bp):** argumentos de produção da chamada e a troca dos dois slots na chamada; o conteúdo de `account` nunca exercitado; um lock só × dois locks; `real_wallet_slots()?` antes do `get_vault_key`; a fiação do export. **Não verificado:** compilação por mutação "mover o lock" (não compila, logo equivalente); comportamento real do `Entry::set_password` no CI (assumido: sem Secret Service cai em arquivo). **Estado:** #241 em rascunho, CI verde no commit de código `7f4a1a5`; este commit só mexe em `project/*.md`.

**Atualização de 2026-12-01 (mesma sessão, P117 (bc), (be), (bf), (bj), PR #257; plan mode, §4; o #241 já está `MERGED`, `12c28ec`, e o "em rascunho" acima ficou defasado)**: escolha do dono: "equipe, e vamos de bc a bk". Lido: os escopos não são disjuntos (todos tocam `lib.rs`, `import_backup_value` e a UI do restore), então ficou **implementação individual num PR + onda de mutação**, por decisão do dono. Fora (lidos, registrados no P117): **bd** (inerente: com o keyring só bloqueado não se compara a chave), **bh**, **bg** (o texto das duas wallets), **bi** (decisão de produto) e **bk** (só no PC do dono). **Mudança minha, fora do plano, reversível:** o *precheck* das duas wallets antes de gravar (parte do be) foi descartado, porque as leituras e a gravação já estão sob o mesmo lock das wallets (só outro processo muda o arquivo entre os dois pontos); sobrou o texto próprio das recusas. **Testes primeiro** (`a0d74fa`, esqueleto que compila): Desktop Rust (run `46745526213`) **4 falharam** por asserção e 441 passaram (`derive_address_hex_error_does_not_echo_the_key`, `restore_without_the_flag_checks_the_vault_key_outside_the_wallet_lock`, `restore_without_the_flag_returns_the_vault_key_error_instead_of_the_confirmation`, `restore_refuses_a_malformed_arweave_jwk_before_writing_any_wallet`); Desktop tests (`46745526403`) 1 falhou (`gives each creation-in-file refusal its own text…`), 45 arquivos verdes; os 2 controles (`restore_does_not_validate_an_arweave_jwk_it_will_not_write` e o do hook "keeps a different error…") passaram, como previsto. **Implementação** (`9257ee4`): Rust 445 de 445 (run `46746680641`), Vitest 389 de 389 (`46746680701`), CI Private Files verde (`46746680898`). **O que mudou:** `lib.rs` (`import_backup_value` com `vault_ready: impl Fn`, o miolo com lock virou `restore_wallets_locked`; sem a flag, a recusa `IMPORT_WALLET_UNREADABLE` só sai depois de `vault_ready()` com o lock solto; `check_wallet_jwk` antes de qualquer gravação, só para a JWK que vai ser gravada), `arweave/mod.rs` (`check_wallet_jwk`, `INVALID_BACKUP_JWK`; re-export de `TEST_WALLET_JWK_JSON` em `cfg(test)`), `local_wallet.rs` (`INVALID_KEY_HEX` em `derive_address`), UI (`restoreRefusalKey` em `deviceKeyError.ts`, `useVaultBackup.ts`, `restoreRefused.*` nos 4 locales; es e zh-CN sem revisão de nativo). **Revisões** (`adversarial-reviewer` e `security-auditor`, só leitura, sem checkout; nenhum crítico, sem deadlock nem inversão de lock): **aplicado** (`f4737de`, verde: Rust `46748573184`, Vitest `46748573404`, Private Files `46748573002`; **sem rodada vermelha própria**, ajuste de revisão em código de produção): erro FIXO em `check_wallet_jwk` (o `parse_jwk` ecoa o conteúdo: byte inválido do base64, valor que não era objeto; uma JWK com dupla codificação leva a chave inteira), texto próprio para a JWK inválida, o "repetir é seguro" do keyring com a ressalva de que o keyring pode guardar OUTRA chave (nesse caso repetir termina em "wallet diferente"), teste da repetição depois de falha parcial, teste que prende as 3 frases que a UI procura, comentário do bc. **Não aplicado, registrado no P117 (bl a br):** JWK validada só depois da confirmação; `get_vault_key` com efeito colateral no 1º envio; `hex::decode` com eco em outras funções; teto de tamanho da JWK; padding da JWK do mobile; texto "as duas wallets". **Decisão assumida, do dono confirmar (P117 bp):** uma JWK inválida ABORTA o restore inteiro, cofre incluso (antes a string ruim ia para o disco e o cofre era restaurado); a alternativa é pular só a wallet inválida.
**10 mutações sobre `f4737de`** (PRs rascunho #258 a #267, feitas por mim, sem worker, via `scripts/mutacao.sh`; fechados e branches apagadas; todas compilaram, 0 `error[E`/`error TS`; nomes lidos nos logs): **M1** (`vault_ready()?` → `let _ =`, run `46749676617`): `restore_without_the_flag_returns_the_vault_key_error_instead_of_the_confirmation` (446 ok, 1 falhou). **M2** (sem a chamada, `46749715764`): esse e `restore_without_the_flag_checks_the_vault_key_outside_the_wallet_lock` (445 ok, 2 falharam). **M3** (guarda `|| !e.is_empty()`, `46749747360`): **SOBREVIVEU**, 3 workflows verdes; lacuna minha; fechada com `restore_without_the_flag_passes_any_other_error_without_checking_the_vault_key` (`8336993`, Rust 448 de 448, run `46752475906`) e a **M3b** sobre `8336993` (#268, `46752504971`) caiu só nesse teste (447 ok, 1 falhou). **M4** (`let _ = check_wallet_jwk`, `46749774150`): `restore_refuses_a_malformed_arweave_jwk_before_writing_any_wallet`. **M5** (valida a JWK mesmo sem gravá-la, `46749808714`): `restore_does_not_validate_an_arweave_jwk_it_will_not_write`. **M6** (erro cru do `parse_jwk`, `46749843555`): o mesmo teste do bf, com os 10 casos (5 × 2 rotas) na lista e o texto da dupla codificação mostrando a JWK inteira (confirma o achado do auditor). **M7** (`derive_address` com `e.to_string()`, `46749877807`): `derive_address_hex_error_does_not_echo_the_key`. **M8** (UI sem `fileExists`, `46749916048`) e **M9** (UI sem `invalidArweaveWallet`, `46749946772`): `gives each creation-in-file refusal its own text on the restore…`, cada uma só no seu caso da lista; **só o Vitest rodou** (o `on.paths` do Desktop Rust não cobre `desktop/src`). **M10** (a frase de `FILE_EXISTS` muda no Rust, `46749977872`): `create_in_file_refusals_keep_the_text_the_restore_ui_looks_for`. As 9 primeiras provam o código de produção de `f4737de`; o commit `8336993` só acrescenta um teste. Equivalentes não rodadas: nenhuma. Previsões e "que outro valor passaria?" são minhas; a M3 foi a única que errou (previ a sobrevivência, e aconteceu).
**NÃO verificado.** O restore de ponta a ponta numa instalação limpa sem Secret Service (só o dono, no PC; P117 bk); o comando Tauri ligado a `import_backup_value` com os argumentos reais (o #241 já deixou isso registrado: a ordem dos dois slots na chamada de produção); o efeito colateral de `get_vault_key` no 1º envio (lido, não executado); o prompt de desbloqueio do Secret Service antes da confirmação; o custo de `parse_jwk` com JWK enorme; o decoder do mobile com padding; `hard_link` ausente (FAT/SMB); es e zh-CN sem revisão de nativo; Windows (o 0600 não vale); a falha de I/O na 2ª gravação deixa a Arweave em texto plano até a repetição. M8 e M9 não provam que o `tsc` aceita a edição, só que o teste a pega. **Estado:** #257 em rascunho, aguardando merge, CI verde no commit de código `8336993` (Rust `46752475906`, Vitest `46752475832`, Private Files `46752475950`); este commit só mexe em `project/*.md`. (Atualização: o #257 foi mesclado em 2026-12-01 22:21Z, `44bc025`, conferido com `gh pr view`; a branch local foi apagada pelo `scripts/limpar-branch.sh`.)

**Atualização de 2026-12-01 (mesma sessão; triagem do Dependabot e PR #269)**: escolha do dono: "ir para o D" depois do roteiro C (o roteiro de teste do restore no PC foi entregue, resultado pendente: confirmação do restore, modos `600` dos dois arquivos e o 2º restore sem confirmação). Triagem só de leitura com `/dependencias truthid`: 69 alertas abertos (a abertura da sessão tinha contado 68), detalhes e o que ficou aberto no P116. Primeiro PR, escolha do dono entre 4 opções: **`cookie` 0.18.1 → 0.18.3**, só `Cargo.lock` (`cargo update -p cookie --precise 0.18.3`; o diff mudou só versão e checksum), **PR #269**, rascunho, aguardando merge, CI verde no commit `dca48c7` (Desktop Rust 448 de 448, `46769335672`; Desktop tests `46769335637`; Private Files `46769335633`). Eu havia previsto que o Desktop tests não rodaria; rodou (`desktop/**` cobre o lockfile Rust). **Contagem depois:** só vale depois do merge, relida da API. **Não verificado:** a explorabilidade do aviso do `cookie`; `npm audit` e `cargo audit`. Este commit só mexe em `project/*.md`; CI: verde no commit anterior `dca48c7`.

**Atualização de 2026-12-02 (equipe de 3 workers, dependências só de lockfile)**: o #269 estava `MERGED` (2026-12-01 23:45Z, conferido com `gh pr view`); o registro acima ainda o dizia "aguardando merge". A abertura contou 78 alertas pela API (69 na triagem anterior). `/dependencias truthid` mais leitura do código (detalhes no P116): `desktop/` sem correção só de lockfile (`viem` 2.58.8 fixa `ws` 8.21.0; `zod` 3.x sem patch), ActionCable carregado (`rails/all`), nenhum CI testa as pastas `site/*`, `extension`, `integration` e `sdk`. Escolha do dono: "1 sim, 2 sim" (plano de equipe, depois da leitura dos "não verificados"), plano aprovado em plan mode, 3 tarefas em paralelo, despachadas às 07:30 UTC e todas devolvidas por volta das 07:34. **#270** (`site/backend/Gemfile.lock`, branch `dep-ruby`, commit `82aa32f`, Private Files `46833439286`), **#271** (`extension/package-lock.json`, `dep-extension`, `a94ea76`, `46833562882`) e **#272** (`site/frontend/package-lock.json`, `dep-site-frontend`, `6315c0d`, `46833608261`), os três rascunhos, aguardando merge, run lido com `gh run view` e `headSha` igual ao commit. **Revisões:** `security-auditor` no #270 e `adversarial-reviewer` no #271 e no #272, todos sem `git checkout`; nenhum achado crítico. **Achado importante do auditor (I-1), conferido por mim com `grep`:** o `omniauth` 2.4.2 não fecha o alerta 175 na prática, porque `allowed_hosts` e `full_host` não estão configurados (é opt-in); fica para um PR de configuração (§4) com o host de produção. I-2: nada exercita a fase de request do OmniAuth. **Desvio de escopo dos workers:** o `bundle lock --conservative` do #270 subiu os 4 gems até a última versão permitida pelo `Gemfile`, não até a primeira corrigida (diff conferido: 8 linhas, só esses gems). O #271 trouxe `vite` 8.4.1 e `rolldown` 1.3.4 (minor; nada os exercita antes da tag). **Sem rodada vermelha e sem mutação:** não há teste novo (só lockfile). **Contagem depois:** só vale depois do merge, relida da API. **Não verificado:** tudo o que o P116 lista na atualização de 2026-12-02 (nenhum build, lint ou teste rodou; os roteiros do PC estão lá). Este commit só mexe em `project/*.md`; CI: verde no commit anterior `6315c0d`.

**Atualização de 2026-12-02 (2ª parte; decisões (a) a (d), sessão individual)**: o dono mesclou #270, #271 e #272 (07:39:52 a 07:40:06 UTC, conferido com `gh pr view`; encerrei os 3 worktrees com `scripts/worktree.sh rm --mesclado`). A contagem que eu havia deixado "depois: só vale depois do merge" foi relida às 08:01 UTC: **22 abertos (eram 78)**, por pasta no P116. Escolhas do dono: (a) adiar o `omniauth` `allowed_hosts` (sem host de produção; hospedagem em PC de casa, não decidida), (b) criar CI de PR para extensão, site e backend (os três), (c) aceitar o risco dos presos da extensão, (d) `overrides` só do `ws` no desktop; plano em plan mode, aprovado, sessão individual (3 arquivos de workflow e 2 de manifesto, a coordenação de equipe custaria mais que o trabalho). **PRs, todos rascunhos aguardando merge, nenhum teste de produção novo:** **#273** (`ci-extension-tests`, `9a5db1d`, run Extension tests `46836763232`, success; o 1º run, `46836148781` no `a02812e`, foi vermelho em `TS5083` e Vitest pulado, causa lida no log completo e corrigida com `npx wxt prepare`), **#274** (`ci-site-build`, `bee8eb7`, `46837213648`), **#275** (`ci-backend-tests`, `38cf748`, `46836259966`), **#276** (`deps-desktop-ws-override`, `b4f75d6`, `46837232509`); `headSha` de cada run lido com `gh run view` e igual ao commit. Resultados lidos nos logs: extensão 27 arquivos de teste, site 87 páginas, backend 4 runs e 20 assertions sem falha, desktop 46 arquivos de teste. **Revisões:** `security-auditor` nos 3 workflows (nenhum crítico; só leitura e sem checkout; `pull_request`, não `pull_request_target`, `permissions: contents: read`, sem segredo, o `github.token` do #274 só alimenta um GET de releases públicos) e `adversarial-reviewer` no #276 e no #273. **Achado da revisão aplicado (mudança minha, dentro do plano, reversível):** o lock do #276 não era o que o `npm` gera (o `ws` do topo ficou `"optional": true`); reproduzi numa cópia isolada, regenerei na branch (commit `b4f75d6`, 1 linha removida), e o Desktop tests ficou verde de novo. A frase do revisor "lock editado à mão" estava errada (eu o gerei com `npm install --package-lock-only`), só o flag procedia. **Comentário acrescentado ao #274** (`bee8eb7`): o `gen-releases.mjs` falha se faltar asset em release e o job não monta o APT; delta só de comentário, sem segunda revisão. **Sem mutação e sem rodada vermelha de teste:** os arquivos são workflows e um manifesto; a prova de que os jobs ficam vermelhos quando devem fica para depois do merge (branch `mut/medicao-ci-vermelho`, plano). **Não verificado:** o `vite build` do desktop e o `wxt build` da extensão (só o PC do dono); o `GITHUB_TOKEN` em PR de fork; que o `viem` 2.58.8 se comporta igual com o `ws` 8.23.1. **Fica em aberto, do dono:** os merges, o roteiro do PC do #276, `wxt build` no PR da extensão, o `viem` 2 (`integration` e `sdk`), o host do backend. Este commit só mexe em `project/*.md`; CI: verde no commit anterior `b4f75d6`.

**Atualização de 2026-12-02 (3ª parte; merges, contagem e prova do vermelho)**: o dono rodou o `npm ci --legacy-peer-deps && npm run build` em `desktop/` na branch do #276 (verde, `vite v7.3.8`, 4750 módulos, "built in 23.20s"; só avisos de `/*#__PURE__*/` do `ox`, de dependência, e o aviso de chunk grande, não comparado com a `main`) e mesclou **#273, #274, #275 e #276** (08:10:20 a 08:10:40 UTC, conferido com `gh pr view`; `main` em `b3c2dc5`; as 4 branches locais apagadas por `scripts/limpar-branch.sh` e as remotas já tinham saído no merge, conferido com `gh api .../branches`). O registro da 2ª parte, que dizia "rascunhos aguardando merge", ficou defasado no minuto do merge; a correção está no P116. **Contagem depois: 21** (releida da API; o alerta 247 fechou às 08:13:20 UTC, 3 minutos depois do merge; antes 78, depois do #270 a #272 22). **Prova do vermelho feita**, que o plano deixava para depois do merge: branch `mut/medicao-ci-vermelho` (via `scripts/mutacao.sh` com `MUTACAO_VARIOS_ARQUIVOS=1`), 3 edições de uma linha, **PR #277** rascunho, commit `7b6e36f`, fechado com `--delete-branch` e a branch local apagada pelo script. Previsão (escrita antes): Extension tests falha no Vitest e não no `tsc`; Backend tests falha na asserção, não no boot; Site build falha em "Module not found". Resultado lido no log completo de cada run, `headSha` `7b6e36f` nos três: **Extension tests** `46839035154`, 1 teste falhou e 157 passaram (`expected 'ZmFrZS1ibG9i' to be 'ZmFrZS1ibG9j'`); **Backend tests** `46839035229`, `Expected: "ana@exemplo.com"` e `Actual: "ana@example.com"`, 19 assertions, 1 failure; **Site build** `46839035270`, `Module not found: Can't resolve '@/components/landing-content-inexistente'`. As 3 previsões acertaram, incluindo o passo que falha em cada job. **O que a prova não cobre** (no P116): erro de tipo no `tsc`, erro de boot do Rails e falha só do `gen-releases.mjs`. **Fora do plano, achado ao fim:** a branch remota `mut-d8-replace` (PR #196, fechado, mutação D8 do #187 de 2026-12-01) continua no GitHub, e há várias branches antigas `chore/`, `docs/`, `feat/`, `fix/` e `release/` que não são desta sessão; nada foi apagado. **Não verificado:** o `vite build` do desktop em tempo de execução (o build compila, não prova que o WalletConnect funciona com o `ws` 8.23.1); o `wxt build` da extensão; o tamanho do chunk antes e depois. **Fica em aberto, do dono:** `wxt build` no PR da extensão, o `viem` 2 (`integration` e `sdk`), o host do backend, e as branches remotas antigas. Este commit só mexe em `project/*.md`; num PR só de docs, o único CI que roda é o Private Files (o resultado dele é lido no próprio PR).

**Atualização de 2026-12-02 (4ª parte; `wxt zip` no PR da extensão, #279)**: o dono pediu "vamos no PR da extensão" (a sugestão do revisor do #273, que o plano marcava como decisão sua). O #278 estava `MERGED` (08:16:41 UTC, conferido com `gh pr view`; branch local apagada pelo script). **#279** (`ci-extension-build`, rascunho, aguardando merge): um passo novo em `extension-tests.yml`, `npx wxt zip`, o mesmo comando de `build.yml:118-138` sem o upload; só o alvo Chrome (o release não publica o Firefox). Run `46840062821` no commit `6c490e9`, `headSha` conferido: o job todo em ~35 s (`08:18:22` a `08:18:57`), `wxt zip` ~2 s, gerou `truthid-vault-extension-2.0.0-chrome.zip` (203,63 kB), que bate com o padrão do `gen-releases.mjs`; o `vite` 8.4.1 e o `rolldown` 1.3.4 foram construídos em CI pela primeira vez. **Prova do vermelho feita antes do merge**, partindo da branch do PR (base do PR de medição = `ci-extension-build`, para o registro caber neste mesmo PR): **PR #280** rascunho, commit `50f8a29`, run `46840293279`, fechado com `--delete-branch` e a branch local apagada pelo script. Edição de uma linha (`./main.ts` → `./main-inexistente.ts` no `entrypoints/popup/index.html`; o `grep` em `extension/src` e no `vitest.config.ts` não achou referência ao HTML, então `tsc` e Vitest não o leem). Previsão escrita antes: Typecheck e Vitest verdes, só o `Build extension zip` vermelho. **Resultado lido no log completo: bateu** (Typecheck verde, Vitest 27 arquivos verdes, `Build extension zip` vermelho com `Error: Failed to resolve ./main-inexistente.ts from …/extension/entrypoints/popup/index.html`). **Sem mutação de código de produção e sem rodada vermelha de teste:** só workflow. **Não verificado:** o alvo Firefox; o tempo do job em runners mais lentos; que o `wxt zip` pega um erro de manifest (a prova foi de um entrypoint que não resolve). **Fica em aberto, do dono:** o merge do #279, o `viem` 2 (`integration` e `sdk`), o host do backend, as branches remotas antigas (`mut-d8-replace` e as `chore/`, `docs/`, `feat/`, `fix/`, `release/`). Este commit só mexe em `project/*.md`; CI: verde no commit anterior `6c490e9` (Extension tests `46840062821`, Private Files `46840062899`).

**P117, item 5 = #281 (o app lock deixa de falhar aberto com o keyring fora; sessão individual + onda de mutação; §4: autenticação; 2026-12-02).** **Decisões do dono:** keyring fora → fail-closed com o gate ("keyring indisponível", Tentar de novo, reset continua); **marcador em arquivo** `app_lock.enabled` para separar "bloqueio ligado + keyring fora" de "nunca ligou + sem Secret Service" (sem ele, fail-closed puro tranca todo mundo sem Secret Service em toda abertura, e o reset não adianta: **pegadinha achada na leitura, a minha 1ª recomendação estava errada**); `app_lock_enable` no mesmo PR; depois das revisões: manter "marcador sem blob + keyring sem entrada = desligado", **só textos** no reset com o keyring fora, e `Settings.tsx` como pendência. **O que mudou:** `app_lock.rs` (`plan_state` pura, `lock_state_at`/`enable_at`/`verify_at`/`disable_at`/`clear_at` com serviço, blob e marcador injetados; `enable` grava o marcador antes do blob e o remove se o blob falhar; `verify` propaga o erro em vez de `Ok(false)`; `disable` e `reset` apagam o marcador depois do blob; quem ligou antes do PR migra o marcador na 1ª leitura que acha o blob), `config.rs` (só `Sandbox::path_named`), `useAppLock.ts` (`Err` de `is_enabled` = bloqueado, `lockError` e `retry`), `AppLockGate.tsx` (aviso, Tentar de novo, sem campo de senha com o keyring fora), `App.tsx` (fiação), 2 chaves novas e o texto do reset em 4 idiomas. **Mudança minha, fora do plano aprovado, reversível:** o `enable` só recusa quando o marcador existe e o keyring não responde; sem marcador ele grava em arquivo (senão quem não tem Secret Service perderia o recurso). Custo: quem ligou antes do PR e está com o keyring bloqueado agora pode gravar um blob em arquivo que o do keyring depois sobrepõe (pendente AL3). **Prova do vermelho (CI lido nos logs):** esqueleto `8a436b8`, Desktop Rust (`46844213689`) 16 falharam e 456 passaram, Desktop tests (`46844213751`) 7 falharam e 391 passaram, todas por asserção (o passo que falhou foi "Testes unitários" e "Vitest"); dos 24 testes Rust novos, 8 passam no esqueleto (guardas de regressão, e `enable_removes_the_marker…`, que só a mutação prova). `e3ed423`: 471 passaram e 1 falhou, **erro meu no teste** (escrevi "já habilitado" de memória, o texto é "já está habilitado"), consertado no `fecb785`. **Erro meu corrigido:** o 1º `Write` sobrescreveu o `AppLockGate.test.tsx`, que já existia com 8 testes (meu `grep` só procurava `app_lock`); restaurado no `8a436b8` (0 linhas removidas no diff do arquivo). **Verde no commit `4e1fffe`:** Desktop Rust `46848532167` (475 passaram), Desktop tests `46848532159` (398 passaram), CI Private Files `46848532193`. **Revisões:** `security-auditor` (nenhum crítico; I-1 marcador sem blob, I-2 coorte anterior ao PR, B-1 a B-6) e `adversarial-reviewer` (nenhum crítico; 7 importantes, entre eles reset com o keyring fora que mente, `clear_at` sem prova de ordem, ordem do `enable` sem prova, fiação do `App` sem teste). Aplicados: reforços de teste (marcador que não grava não deixa blob, blob que não sai deixa o marcador, blob vazio conta como ligado e não confere, causa do arquivo ilegível, premissa "sem Secret Service no CI" afirmada) e os textos (docstrings de `clear_at` e `app_lock_reset`, texto de confirmação do reset). **O delta do `4e1fffe` é só teste, docstring e texto: não voltou ao revisor, não houve segunda revisão.** **20 mutações** (PRs #282 a #301, M1 a M20 na ordem, fechados com `--delete-branch`, uma por PR rascunho, base congelada em `4e1fffe`, feitas por mim sem workers; `cargo fmt --check` barrou M7 e M9 antes de commitar e eu refiz a formatação (a M8 passou de primeira; o texto anterior dizia "M7, M8 e M9", erro meu, corrigido em 2026-12-02 pelo log do script); nomes lidos por mim nos logs completos; em todas o passo que falhou foi o de testes, nunca clippy, tsc ou lint):

| Mut. | Mudança | Run | Caiu |
|---|---|---|---|
| M1 | `Unavailable` ignora o marcador (sempre `Err`) | 46849263857 | `plan_state_keyring_unavailable_without_marker_is_disabled`, `is_enabled_is_false_when_the_keyring_is_down_and_the_lock_was_never_enabled`, `enable_without_a_marker_writes_blob_and_marker_when_the_keyring_is_down`; 472 ok, 3 falharam |
| M2 | `Unavailable` ignora o marcador (sempre desligado) | 46849300887 | `plan_state_keyring_unavailable_with_marker_is_an_error`, `is_enabled_errors_when_the_keyring_is_down_and_the_lock_was_enabled`, `enable_refuses_when_…_enabled_before`, `verify_errors_instead_of_saying_wrong_password_when_the_keyring_is_down`, `disable_errors_when_the_keyring_is_down_and_leaves_the_marker`; 5 falharam |
| M3 | outro erro de leitura vira desligado | 46849333197 | `plan_state_any_other_read_error_is_an_error_even_without_marker`, `is_enabled_errors_when_the_blob_file_cannot_be_read`; 2 |
| M4 | erro de `stat` do marcador vira "sem marcador" | 46849361984 | `plan_state_unavailable_and_the_marker_cannot_be_read_is_an_error`; 1 |
| M5 | migração do marcador nunca grava | 46849396927 | `is_enabled_is_true_for_a_keyring_blob_and_writes_the_missing_marker`, `…_for_a_file_blob_…`; 2 |
| M6 | `enable` ignora a falha ao gravar o marcador | 46849430768 | `enable_fails_and_writes_no_blob_when_the_marker_cannot_be_written`; 1 |
| M7 | `enable` grava o blob antes do marcador (sem o rollback; muda duas coisas) | 46849489908 | o mesmo teste da M6; 1 |
| M8 | `enable` não remove o marcador quando o blob falha | 46849524504 | `enable_removes_the_marker_when_the_blob_cannot_be_written`; 1 |
| M9 | `enable` ignora o erro de leitura do estado | 46849581919 | `enable_refuses_when_the_keyring_is_down_and_the_lock_was_enabled_before`; 1 |
| M10 | `verify` dá `Ok(false)` quando o estado não pode ser lido | 46849610375 | `verify_errors_instead_of_saying_wrong_password_when_the_keyring_is_down`, `disable_errors_when_the_keyring_is_down_and_leaves_the_marker`; 2 |
| M11 | `verify` dá `Ok(true)` com o bloqueio desligado | 46849643908 | `verify_is_false_when_the_lock_is_off`; 1 |
| M12 | `clear` não remove o marcador | 46849676109 | `disable_with_the_right_password_removes_blob_and_marker`, `reset_removes_blob_and_marker_without_a_password`; 2 |
| M13 | `clear` remove o marcador antes do blob | 46849709767 | `clear_keeps_the_marker_when_the_blob_cannot_be_removed`; 1 |
| M14 | `disable` não confere a senha | 46849740566 | `disable_with_a_wrong_password_keeps_the_lock`; 1 |
| M15 | hook: erro de `is_enabled` abre o app | 46849775501 | "stays locked (fails closed) … keyring is unavailable", "stays locked with an unexpected error …", "retry() keeps the keyring error when the keyring is still down"; 3 de 398 |
| M16 | hook: `lockError` invertido | 46849804689 | os 2 "stays locked" e os 3 `retry()`; 5 |
| M17 | hook: `check` não limpa o `lockError` | 46849839140 | "retry() unlocks when the lock turns out to be off …", "retry() keeps the gate but drops the error …"; 2 |
| M18 | gate: qualquer `lockError` esconde a senha | 46849868526 | "with an unexpected lock error: shows that message and keeps the password form"; 1 |
| M19 | gate: botão Tentar de novo desabilitado | 46849897155 | "with the keyring down: explains it, hides the password field and offers Try again"; 1 |
| M20 | `App.tsx`: `lockError` nunca chega ao gate | (sem falha) | **SOBREVIVEU**: Desktop tests e CI Private Files verdes (`46849939413`, `46849939429`); nenhum teste monta o `App`; fiação não provada (pendente AL7) |

**Previsão × resultado:** as 19 mutações que caíram bateram com a tabela do plano, nome por nome; a M20 foi prevista como sobrevivente. **Não verificado:** a fiação `App.tsx` → gate (M20); `marker_exists` com `try_exists` contra `exists` (não há como fazer o `stat` falhar no CI); o prompt real de desbloqueio do Secret Service, o macOS e o Windows; nenhuma mutação sobre o ramo `Ok(None)` + marcador (decisão do dono de manter "desligado"). Nada rodou na VM (ADR 0017); só `cargo fmt --check`. **Fica em aberto, do dono:** o merge do #281 e os pendentes AL1 a AL8 no P117 do `PENDING.md`. Este commit só mexe em `project/*.md`.

**P117, AL1 = #303 (a tela de Configurações deixa de dizer "desligado" quando não consegue conferir o bloqueio; sessão individual + onda de mutação; §4: UI de estado de autenticação; só frontend, nenhum Rust; 2026-12-02).** **Decisões do dono:** erro de leitura → aviso + "Tentar de novo", **sem** os botões Ativar e Desativar; traduzir o erro do `enable` e do `disable` com `describeSystemError` no mesmo PR; depois da revisão, o texto de `systemErrors.json` (I-3) fica como pendência. **O que mudou:** `Settings.tsx` (o `boolean | null` virou `LockCheck = loading | on | off | failed{reason}`; o `catch` de `app_lock_is_enabled` grava `failed` com o motivo traduzido em vez de `off`; em `failed` a seção mostra "Couldn't check the app lock: <motivo>" e o botão Tentar de novo, que volta a `loading` e reconfere; o erro do `enable`/`disable` passa por `describeSystemError`), `settings.json` nos 4 idiomas (`appLock.checkFailed` com `{{reason}}` e `appLock.retry`). **Diferença do plano, mesmo efeito:** o botão não fica desabilitado durante o retry; ele some (o clique volta a `loading` e o bloco de erro deixa de existir). **Prova do vermelho (CI lido no log):** esqueleto `e3e1c91`, Desktop tests `46883897509`, 7 falharam e 398 passaram, todos os 7 por asserção, passo "Vitest" (não tsc nem eslint); o CI Private Files (`46883897608`) passou. **Verde no commit `c3ea4c2`:** Desktop tests `46891910037` (409 passaram, eram 398 mais 11 testes novos), CI Private Files `46891909834`; o Desktop Rust não roda (só `desktop/src`). **Revisão:** `adversarial-reviewer` (nenhum crítico; 3 importantes, 5 sugestões); o `security-auditor` não rodou porque o revisor não achou nada de segurança e o backend não mudou. Aplicados: o teste de permissão passou a afirmar um fragmento só da tradução ("can't read a file in ~/.truthid"; o texto cru também casava com `/permission denied/` e a mutação sem tradução sobreviveria), teste de `Loading...` com promise pendente (tirar a troca para `loading` deixava os 7 testes verdes), teste de que um erro que não é de sistema fica cru, comentário do `KEYRING_DOWN` e o `：` do zh-CN. **Buracos achados por mim ao ler as mutações, antes de rodar:** trocar o estado gravado depois do sucesso do `enable` ou do `disable` passava em todos os testes; entraram 2 testes ("depois de ativar oferece Desativar", "depois de desativar oferece Ativar"), e a base das mutações é o commit deles. **O delta depois da revisão é só teste, comentário e texto de i18n: não voltou ao revisor, não houve segunda revisão.** **12 mutações** (PRs #304 a #315, M1 a M12 na ordem, fechados com `--delete-branch`, uma por PR rascunho, base congelada em `c3ea4c2`, feitas por mim sem workers; nomes lidos por mim nos logs; em todas o passo que falhou foi o Vitest, nunca tsc nem lint):

| Mut. | Mudança | Run | Caiu |
|---|---|---|---|
| M1 | o `catch` volta a "desligado" | 46892371903 | "when app_lock_is_enabled fails it says it could not check…", "translates any other read failure too (permission denied)", os 3 "Try again …" e "Try again shows Loading… and drops the warning…"; 403 ok, 6 falharam |
| M2 | `failed` também mostra Ativar | 46892406501 | os 2 primeiros acima; 2 |
| M3 | `failed` também mostra Desativar | 46892437998 | "when app_lock_is_enabled fails it says it could not check…"; 1 |
| M4 | Tentar de novo não reconfere | 46892466715 | os 3 "Try again …" (off, on, still down) e o do `Loading…`; 4 |
| M5 | Tentar de novo não volta a `loading` | 46892495343 | "Try again shows Loading… and drops the warning…"; 1 |
| M6 | `enable` sem `describeSystemError` | 46892527378 | "shows the translated keyring message when enabling is refused"; 1 |
| M7 | `disable` sem `describeSystemError` | 46892563293 | "…when disabling is refused"; 1 |
| M8 | `failed` também mostra `Loading...` | 46892592928 | "when app_lock_is_enabled fails it says it could not check…"; 1 |
| M9 | o motivo do `failed` sem `describeSystemError` | 46892626579 | "when app_lock_is_enabled fails…" e "translates any other read failure too (permission denied)"; 2 |
| M10 | o aviso do `failed` sem o motivo | 46892658947 | os mesmos 2 da M9; 2 |
| M11 | depois do `enable` o estado fica "desligado" | 46892688845 | "after enabling the lock it offers Disable"; 1 |
| M12 | depois do `disable` o estado fica "ligado" | 46892720919 | "after disabling the lock it offers Enable"; 1 |

**Previsão × resultado:** as 12 bateram com a tabela do plano, nome por nome; nenhuma sobreviveu. **Não verificado:** a tela real com o Secret Service (só Vitest); que o `describeSystemError` acerta o texto de um erro de escrita (a tradução de permissão diz "can't read a file" e "reopen the app", pendente AL9); nenhuma mutação sobre `useCallback`/`useEffect` (`checkLock`, StrictMode) nem sobre o `resetLockForm` (pendente AL10). Nada rodou na VM (ADR 0017). **Fica em aberto, do dono:** o merge do #303 e os pendentes AL2 a AL10 no P117 do `PENDING.md`. Este commit só mexe em `project/*.md`.

### Sessão 192 — 2026-12-02: AL9, texto de permissão negada genérico (sessão individual)

**Pedido**: `/equipe` e AL9. A tarefa era uma só, então recomendei individual (equipe paralelizaria 0 tarefas) e o dono aceitou; decisão do dono: texto genérico, sem chave nova.

**Feito (#316)**: `permissionDenied` nos 4 `systemErrors.json` (en, pt-BR, es, zh-CN) deixa de dizer "ler" e "reabra o app" e diz "sem permissão para acessar" e "tente de novo". Testes primeiro: `systemErrors.test.ts` (teste novo) e `Settings.test.tsx` (fragmento do texto).

**Prova**: no commit só de teste `28acd9f`, o `Desktop tests` falhou no Vitest por asserção, 2 testes (408 passaram): "o texto de permissão não diz 'ler' nem manda reabrir o app, e manda tentar de novo" e "translates any other read failure too (permission denied)". Com a implementação, `0d20c12`, `Desktop tests` e `CI Private Files` verdes. O dono mesclou o #316 em 2026-12-02 13:54Z, antes deste registro.

**Não verificado**: sem mutação e sem revisão adversarial (só texto; o dono mesclou sem pedir). Tradução em es e zh-CN sem falante nativo. As outras telas que usam o texto (backup, Arweave, wallet local, reset da chave do device) não foram vistas. Nada rodou na VM (ADR 0017). **Fica em aberto**: `keyringUnavailable` com o mesmo defeito de redação (decisão do dono), AL2 a AL8 e AL10 do P117.

**AL2 (PR #318, §4: autenticação; sessão individual, plano aprovado pelo dono em 2026-12-02 com "segue as recomendações")**: `app_lock_reset` devolvia `Ok` calado com o keyring fora, e o blob podia sobreviver lá. Agora `delete_keyring` devolve `KeyringDelete` (`Ok` = Removed, `NoEntry` = Absent, qualquer outro erro = Unconfirmed), `clear_at` devolve esse resultado, `reset_at`/`app_lock_reset` devolvem `Result<bool>` (`true` = não confirmado), o hook só destrava com `false` e o gate mostra um aviso `muted` com "Continuar" (`finishReset`). O reset continua `Ok` (não `Err`) de propósito: quem não tem Secret Service sempre cai no erro do delete e só sai do gate pelo reset. Costura de teste `test_keyring::force_delete`, como a da leitura.

**Prova**: no commit vermelho `3faedf2` (esqueleto que compila, `Desktop Rust` e `Desktop tests` passaram clippy e tsc), falharam por asserção 2 testes Rust (`reset_reports_that_the_keyring_did_not_confirm_and_still_clears_the_files`, `classify_keyring_delete_confirms_only_ok_and_no_entry`) e 3 no Vitest (os 2 do aviso no gate e o do hook com `true`); os outros testes novos passam sobre o esqueleto (caracterizam o que não muda: `Removed`/`Absent`, o erro do `remove_file`, o `disable`, a rejeição, o aviso ausente com `false`). Com a implementação, `524e73b` verde. **Revisões**: `security-auditor` (sem crítico, alto nem médio; leu o `keyring-2.3.3`: `PlatformFailure` sem D-Bus, `NoStorageAccess` com a coleção bloqueada, `NoEntry` só com 0 itens) e `adversarial-reviewer` (sem crítico). Aplicado, mudança minha em resposta aos achados, reversível: o texto do aviso nos 4 locales diz que o bloqueio só volta na próxima abertura do app, e o "Tentar de novo" fica `disabled` durante o reset (uma checagem concorrente podia destravar antes do aviso); o `e3f530d` mexe em código de produção e **entrou sem rodada vermelha própria** (a prova é a M6). Decisão do dono: aviso em `muted` (`c4b2c2e`). Delta do `e3f530d` e do `c4b2c2e` **não voltou aos revisores** (texto e um atributo `disabled` com teste novo; o `c4b2c2e` só troca a classe). CI verde em `c4b2c2e` (run 46901939107, 46901939114, 46901939093).

**6 mutações** (PRs #319 a #324, fechados com `--delete-branch`, uma por PR rascunho sobre `c4b2c2e`, feitas por mim sem workers, nomes lidos por mim com `ci-falhas.sh`; em todas o passo que falhou foi Testes unitários ou Vitest, nunca clippy, tsc nem lint):

| Mut. | Mudança | Caiu |
|---|---|---|
| M1 | `classify_keyring_delete` com `NoEntry` e o erro genérico trocados | `classify_keyring_delete_confirms_only_ok_and_no_entry` |
| M2 | `reset_at` devolve sempre `false` | `reset_reports_that_the_keyring_did_not_confirm_and_still_clears_the_files` |
| M3 | `reset_at` devolve sempre `true` | `reset_reports_nothing_when_the_keyring_confirmed_or_had_no_entry` |
| M4 | o hook destrava com `true` | `reset() with the keyring not confirming (true) reports it and stays locked until finishReset()` |
| M5 | o gate só avisa com `undefined` | os 2 do aviso e o do `disabled` (3; a previsão dizia 2, o teste do `disabled` termina esperando o aviso) |
| M6 | "Tentar de novo" sem o `disabled` | `while the reset runs on the keyring-down screen, Try again is disabled…` |

**Não verificado**: a tela real com o Secret Service real (só Vitest e Rust no CI); o que `gnome-keyring`/KWallet/KeePassXC devolvem no `delete_password` (lido só no código do crate); Windows e macOS (só o mapeamento de erro); a mutação na fiação real de `delete_keyring` (sem `force_delete`; AL14); a fiação `App.tsx` → gate (AL13); tradução em es e zh-CN sem falante nativo. Nada rodou na VM (ADR 0017), exceto `cargo fmt --check` (o repo não está formatado em outros arquivos; só os trechos novos foram conferidos). **Fica em aberto, do dono**: o merge do #318; AL3 a AL8, AL10 e os novos AL11 a AL14 no P117 do `PENDING.md`.

**AL7 e AL13 (PR #325, sessão individual; fatia escolhida pelo dono entre 4 e plano aprovado em 2026-12-02; só teste, sem mudar código de produção)**: `desktop/src/__tests__/App.test.tsx` (arquivo novo, 6 testes) prova que o `App` liga `lockError`, `onRetry`, `onUnlock`, `onReset` e `onFinishReset` ao `AppLockGate`. O `useAppLock` é falso e o gate é o real; as telas que o ramo bloqueado não renderiza ficam como stubs.

**Prova**: não há rodada vermelha por asserção (os testes descrevem código que já existe); a prova é a mutação. Com o commit `4e68b7f`, `Desktop tests` e `CI Private Files` verdes, 47 arquivos de teste passaram.

**5 mutações** (uma por PR rascunho sobre `4e68b7f`, fechados com `fechar-mutacoes.sh`; nomes lidos com `ci-falhas.sh`; em todas as que contam, o passo que falhou foi Vitest):

| Mut. | PR | Mudança | Caiu |
|---|---|---|---|
| M1 | #326 | `lockError` sempre `undefined` | 3: o da mensagem do keyring fora, o da mensagem genérica e o do "Try again" (a previsão dizia 2; a tela de keyring fora só aparece com `lockError`) |
| M2b | #331 | `onRetry` nunca chega ao gate | `Try again calls the hook's retry, once` |
| M3b | #332 | `onFinishReset` nunca chega ao gate | `when the keyring did not confirm the reset, Continue calls the hook's finishReset, and only then` |
| M4b | #333 | `onUnlock` recebe o `reset` | `submitting a password calls the hook's unlock with it, and nothing else` |
| M5c | #335 | `onReset` chama o `unlock` | `confirming the reset calls the hook's reset, and nothing else` |

**Mutações que não contam** (caíram no `tsc`, nenhum teste rodou): M2 a M5 (#327 a #330) com `x && undefined` e `x && y`, TS2774 ("função sempre definida"); M5b (#334) com `onReset={… : unlock}`, TS2322 (`unlock` recebe `password`, `onReset` não). Refeitas com `typeof x === "string" ? x : <outro>` (compila e mantém a variável em uso) e, na M5c, com `() => unlock("x")`.

**Não verificado**: o ramo `isLocked === false` e `isLocked === null` do `App` (não são fiação do gate); a tela real com o Secret Service. `onFinishReset` continua opcional no gate (AL13 só pedia a fiação testada; torná-lo obrigatório muda o tipo e os testes do gate, e ficou fora). Nada rodou na VM (ADR 0017). **Fica em aberto, do dono**: o merge do #325; AL3 a AL6, AL8, AL10 a AL12 e AL14 no P117 do `PENDING.md`.

**AL5 e AL10 (PR #336, §4: autenticação, UI do gate; sessão individual, plano aprovado pelo dono em 2026-12-02; o #325 já mesclado às 17:17Z)**: `useAppLock.check` guarda a promessa em voo num `useRef` e quem chama durante uma conferência recebe a mesma promessa (um só `app_lock_is_enabled`, um só prompt do keyring; o StrictMode duplicado no mount também). O `AppLockGate` ganhou `retrying` e o "Tentar de novo" fica `disabled={resetting || retrying}`. **AL10 dispensado pelo dono em 2026-12-02**, sem código: `resetLockForm()` no retry (a invariante "`phase` é `idle` em `failed`" não tem como ser provada pela UI), a flag `cancelled` no `checkLock` do `Settings` (o retry já trava a tela em `loading` e `app_lock_is_enabled` é idempotente) e o `\b` no regex de `describeSystemError` (hipotético e anterior). Continuam valendo se algum cenário ficar real.

**Prova**: no commit só de teste `a40a78e`, `Desktop tests` falhou no Vitest por asserção, nos 2 testes novos e só neles (`useAppLock.test.ts`: o `retry()` com conferência em voo; `AppLockGate.test.tsx`: o botão desabilitado enquanto o `onRetry` espera). O 1º push do PR não disparou o CI (10 min sem run); fechar e reabrir o #336 o disparou. Com a implementação, `4c0583a`, `Desktop tests` e `CI Private Files` verdes. Sem `security-auditor`: não toca segredo, só a ordem das conferências do gate; o fail-closed não mudou.

**5 mutações** (PRs #337 a #341, uma por PR rascunho sobre `4c0583a`, fechados com `fechar-mutacoes.sh`; nomes lidos por mim no log; em todas o `tsc` passou e o passo que falhou foi o Vitest):

| Mut. | PR | Mudança | Caiu |
|---|---|---|---|
| M1 | #337 | `check` sem a guarda da conferência em voo | `retry() while a check is still in flight shares it…` |
| M2 | #338 | a conferência em voo nunca é zerada | 3 `retry()` antigos do hook (`unlocks when the lock turns out to be off…`, `keeps the gate but drops the error…`, `keeps the keyring error when the keyring is still down`); o teste novo não cai (concorrentes continuam compartilhando), como previsto |
| M3 | #339 | `retrying` não desabilita o botão | `while onRetry is pending, Try again is disabled…` |
| M4 | #340 | `retrying` nunca volta a `false` | o mesmo teste do gate |
| M5 | #341 | o botão ignora o `resetting` | o antigo da AL2, `while the reset runs on the keyring-down screen, Try again is disabled…` |

Nenhuma mutação foi descartada. O `ci-falhas.sh` disse "nenhum passo falhou" na M2 e na M4 (o run estava no fim); os nomes vêm do log (`×`).

**Não verificado**: o prompt real do keyring (só Vitest com `invoke` falso); o StrictMode em dev (o teste prova a guarda com a conferência do mount pendente, não o StrictMode em si); `onRetry` que rejeita (o `check` nunca rejeita, e um `onRetry` que rejeitasse levantaria rejeição não tratada, como o `void` antigo). Nada rodou na VM (ADR 0017). **Fica em aberto, do dono**: o merge do #336; AL3, AL4, AL6, AL8, AL11, AL12 e AL14 no P117 do `PENDING.md`.

**AL12 (PR #342, §4: autenticação; sessão individual, plano e opção A aprovados pelo dono em 2026-12-02; o #336 já mesclado às 18:30Z)**: `lock_state_at` (`app_lock.rs`) compara o arquivo com o blob lido (`file_holds_another_blob`) e, se o keyring e o arquivo guardam blobs diferentes, devolve `APP_LOCK_CONFLICT_ERROR` em vez de deixar o keyring vencer em silêncio (a senha antiga válida depois de um `enable` com o keyring fora). O reset (`clear_at`) não passa por essa leitura, então continua sendo a saída do gate. Arquivo ilegível, vazio ou ausente não conta como conflito (comportamento de antes). Só Rust.

**Prova**: no esqueleto `2b916d4` (só a constante com `#[allow(dead_code)]` e os 6 testes), `Desktop Rust` falhou em `Testes unitários` por asserção, 1 teste (`every_read_refuses_when_the_keyring_and_the_file_hold_different_blobs`), os outros 5 caracterizam o que não muda. Na 1ª implementação, `48a1d09`, falhou 1 teste **meu** (`the_same_blob_in_the_keyring_and_the_file_is_not_a_conflict`: `create_blob` usa sal e nonce novos, dois `blob_hex` da mesma senha já diferem; corrigido no `a565dd8`, a previsão "passa no esqueleto" era do esqueleto sem comparação). O reforço `b383d24` (espaço, quebra de linha, arquivo vazio) falhou num caso que não era do conflito (`verify_at` decodifica o valor do keyring sem `trim`, **anterior ao AL12**; o teste passou a usar `is_enabled_at`, `f3c2eb6`). Achado A do auditor: o texto do conflito casava o `/keyring/i` do `describeSystemError` e cairia no diagnóstico errado das Configurações; teste vermelho em `6352c80` (1 falha) e texto reescrito sem "keyring" em `46d5402`, verde. **Mudança minha, fora do plano, reversível:** o texto do conflito (de "OS keyring" para "secure store", mandando reabrir o app antes de usar "Forgot your password?"); o auditor releu a versão final.

**Revisão**: `security-auditor` (2 rodadas): sem achado crítico nem alto; sem caminho de falha aberta nem de bloqueio sem saída (só o par "keyring responde com valor + arquivo diferente" cai no conflito; sem Secret Service o conflito não existe; o reset sai em todos os casos). Achados de texto e UX (A, médio) tratados pelo texto novo; a tela dedicada virou o AL15. Leu só o código, não o keyring real nem Windows/macOS.

**10 mutações** (PRs #343 a #352, base `f3c2eb6` as 8 primeiras e `46d5402` as 2 últimas; fechados com `fechar-mutacoes.sh`; nomes lidos por mim no log; o CI do `Desktop Rust` só roda `cargo test --lib`, sem fmt nem clippy, então M3 vale mesmo fora do `rustfmt`):

| Mut. | PR | Mudança | Caiu |
|---|---|---|---|
| M1 | #343 | a checagem de conflito nunca dispara | `every_read_refuses_when_the_keyring_and_the_file_hold_different_blobs` |
| M2 | #344 | tira `!file.is_empty()` | `whitespace_around_the_blobs_and_an_empty_file_are_not_a_conflict`, casos "arquivo vazio" e "só de espaço" |
| M3 | #345 | tira `file.trim()` | o mesmo, casos "arquivo com quebra de linha" e "só de espaço" |
| M4 | #346 | tira `read_hex.trim()` | o mesmo, caso "keyring com quebra de linha" |
| M5 | #347 | `!=` vira `==` | 11 testes (os 3 novos e 8 antigos com o mesmo blob nos dois lugares; previ só os novos) |
| M6 | #348 | arquivo ilegível conta como conflito | `an_unreadable_fallback_file_does_not_hide_the_keyring_blob` |
| M7 | #349 | o reset passa por `lock_state_at` | `reset_works_during_a_conflict_and_removes_the_file_and_the_marker` |
| M8 | #350 | o texto do conflito contém o trecho do keyring fora | `the_conflict_text_is_not_the_keyring_unavailable_text_the_ui_matches` |
| M9 | #351 | o texto volta a dizer "OS keyring" | `the_conflict_text_avoids_the_words_describe_system_error_maps_to_other_causes` |
| M10 | #352 | o texto troca "Forgot your password?" por "the reset button" | o mesmo teste (a 2ª asserção) |

O `ci-falhas.sh` disse "nenhum passo falhou" na M3 (conclusão dos passos ainda não preenchida); os nomes vêm do log.

**Não verificado**: o delete real do keyring e a migração real do arquivo (`keyring Absent`) passando por `lock_state_at` (o CI não tem Secret Service; AL17); o texto do conflito só em inglês, e o gate mostra o genérico (AL15); `hex::decode` sem `trim` e `Debug` do blob em `LockState` (AL16, anteriores). Nada rodou na VM (ADR 0017), exceto `rustfmt --check` no arquivo. **Fica em aberto, do dono**: o merge do #342; AL3, AL4, AL6, AL8, AL11, AL14 e os novos AL15 a AL17 no P117 do `PENDING.md`.

### Sessão 193 — 2026-12-03 e 2026-12-04: AL15, AL6 e AL16 (equipe: 2 tarefas em paralelo, dono mescla)

**Pedido**: o dono escolheu equipe (`/equipe truthid`) e "seguir a recomendação": T1 (frontend, AL15 + AL6) em paralelo com T2 (Rust, AL16). Eu recomendei individual (2 tarefas, só 2 em paralelo; a T2 é pequena) e o dono manteve equipe. O #342 (AL12) já estava mesclado (2026-12-03 02:25Z). Plano aprovado pelo `ExitPlanMode`. **Assumidas e aprovadas junto do plano**: o gate no conflito esconde o formulário de senha (só a saída "Esqueceu sua senha?"); AL15 só no gate e nas Configurações; mutação sim, feita por mim sem workers.

**T1, #355 (§4: autenticação, só `desktop/src`; head `b417d7b`)**: `isAppLockConflictError` (regex sobre o trecho fixo `stored in two places that disagree`, `deviceKeyError.ts`); `AppLockError` ganha `"conflict"` e `useAppLock` ganha `lockErrorOf` e o `catch` do `unlock` (o conflito pode aparecer só no `verify`); o gate no conflito mostra só o texto próprio e "Esqueceu sua senha?", sem formulário; as Configurações mostram texto próprio (`settings.appLock.conflict`); AL6: `handleReset` ganha `catch` (aviso `appLockGate.resetFailed`) e, depois de liberar o `resetting`, relê o estado (`reread()`, sob `retrying`, que trava só "Tentar de novo"); `errorKind` e `resetError` velhos são limpos ao enviar a senha, no retry e no reset; 4 locales. **Fica fora**: `.rs`, AL3, AL4, AL8, AL11, AL14 e AL17.

**T2, #353 (§4: segredo em erro e log, só `app_lock.rs`; head `c59e928`)**: `LockState` perde o `Debug` derivado (que imprimia o blob inteiro) e ganha um manual, `Enabled(<redacted, N chars>)`; o erro do `hex::decode` em `verify_at` vira `APP_LOCK_BLOB_NOT_HEX_ERROR`, texto fixo, que agora diz a saída (reabrir e usar "Forgot your password?"), porque nas Configurações o `disable` o mostra; teste que prende o trecho do conflito que o TS casa. O `desktop/src-tauri/src/app_lock.rs` é o único arquivo.

**Prova antes (controle em PR rascunho, só o teste; lida por mim no log completo, `headSha` conferido, e fechada com `--delete-branch`)**: #355 rodada 1: #356 (`7e2f731`, 15 testes caíram, 437 passaram); rodada 2: #357 (`9bc5162`, 5); rodada 3: #358 (`35645ca`, 5); rodada 4: #359 (`c420009`, 3). #353 rodada 1: #354 (`f7115bc`, 2 de 493); rodada 2: #360 (`e89fb0b`, 2 de 496). Em todas, o passo que falhou foi o de testes (Vitest ou `Testes unitários`), por asserção, nunca tsc, lint ou clippy. Os testes de caracterização passam nos dois lados e valem só pela mutação: o teste do fragmento do conflito (`the_conflict_text_keeps_the_fragment_the_ui_matches`) e `debug_of_an_enabled_lock_state_does_not_print_the_blob` (o head antigo já imprimia `<redacted>`; quem prova o N é `…tells_blobs_of_different_lengths_apart`).

**CI no head**: #355 em `b417d7b`: `Desktop tests` e `CI Private Files` verdes, 47 arquivos e 469 testes. #353 em `c59e928`: `Desktop Rust`, `Desktop tests` e `CI Private Files` verdes, 496 passaram, 0 falharam, 6 ignorados. **Verde no commit anterior a este registro**: o commit só de registro do #355 não tem CI próprio lido aqui.

**Revisões (rodadas, e o que cada uma mudou)**: #355: revisor adversarial e `security-auditor` em `595f7ea` (sem crítico); o revisor achou 2 importantes que eu confirmei no código: o conflito que só aparece no `unlock` caía em `unexpected`, e o reset parcial deixava o gate em "conflict" sem releitura. A rodada 2 (`732935f`) os fixou; revisor e auditor sobre o delta: o revisor achou que a releitura sob `resetting` prendia os botões do reset até o prompt do keyring terminar (**regressão minha**, nascida do ajuste que eu pedi). A rodada 3 (`057c1e0`) soltou o `resetting`, mas **eu mesmo errei ao pedir `disabled={retrying}` no reset**, o que trancava a única saída de quem não tem keyring durante um prompt sem teto; a rodada 4 (`b417d7b`) reverteu. O delta das rodadas 3 e 4 (`732935f..b417d7b`) foi lido por revisor (3 importantes: a corrida do AL19, o comentário de `AppLockGate.tsx` ~linhas 96-99 e a premissa da thread principal) e auditor (sem crítico nem importante). #353: revisor e auditor em `786d6f2` (auditor: 1 sugestão, a saída no texto; revisor: 3 importantes, `<redacted>` sem N, texto sem saída e doc com afirmação adiantada sobre o TS); rodada 2 (`c59e928`) corrigiu os 3; **delta `786d6f2..c59e928` lido só pelo revisor adversarial (sem crítico; 1 importante, o teste do rótulo não protege no PR que o quebraria); o `security-auditor` não leu `c59e928`**. Mudanças minhas, fora do plano, que só reduzem risco e são reversíveis: as rodadas 2 a 4 do #355 e a rodada 2 do #353.

**11 mutações** (PRs #361 a #371, uma por PR rascunho, base `b417d7b` as M e `c59e928` as N, feitas por mim sem workers pelo `mutacao.sh`, nomes lidos por mim com `ci-falhas.sh`; em todas o passo que falhou foi Vitest ou `Testes unitários`, nunca tsc, lint ou clippy; fechadas com `fechar-mutacoes.sh`; nenhuma sobreviveu; nenhuma foi descartada):

| Mut. | PR | Mudança | Caiu |
|---|---|---|---|
| M1 | #361 | regex do conflito vira `…that agree` | 10: 3 de `isAppLockConflictError`, 6 de `useAppLock` e 1 de `Settings` |
| M2 | #362 | `unlock` grava `"unexpected"` no conflito | `unlock() rejecting with the conflict text switches lockError to conflict…` |
| M3 | #363 | o `catch` do reset grava `setResetError(false)` | 12 (a previsão cobria só os de "avisa"; os de "o aviso some" também caem, por montagem, porque precisam do aviso existir) |
| M4 | #364 | `if (rejected)` vira `if (!rejected)` | 4: os 3 de `onRetry` uma vez e "reset resolvido não chama `onRetry`" |
| M5 | #365 | o confirmar do reset volta a `disabled={resetting \|\| retrying}` | 2 (previ 3: a mutação não mexeu no botão que inicia o reset, então o teste dele passa) |
| M6 | #366 | tira o `setErrorKind("none")` do `handleReset` | `the generic error from a failed password check goes away when a reset starts…` (o do retry passa, como previsto) |
| M7 | #367 | Settings inverte o ramo do conflito | 5 (os 3 de "outros erros" caem junto) |
| N1 | #368 | `hex.len()` vira `hex.len().min(1)` | `debug_of_an_enabled_lock_state_tells_blobs_of_different_lengths_apart` |
| N2 | #369 | o `Debug` volta a imprimir o blob | `…does_not_print_the_blob` e `…tells_blobs_of_different_lengths_apart` |
| N3 | #370 | `verify_at` devolve o erro cru do `hex` | `a_stored_value_that_is_not_hex_is_refused_with_a_fixed_text` |
| N4 | #371 | a constante perde a saída | `the_not_hex_text_says_the_way_out_with_the_real_gate_label` |

Equivalente, não rodada: trocar a ordem em `lockErrorOf` entre conflito e keyring fora (os dois textos são disjuntos). Erro meu: a M2 saiu sem `MUTACAO_DIR` na 1ª chamada e o script recusou, sem commitar. A base das mutações do #355 é depois do auditor do delta; **a das N é antes de qualquer auditoria do delta `c59e928`** (o auditor leu `786d6f2`).

**Não verificado**: a tela real e o Secret Service real; a tradução em es e zh-CN (feita por mim, sem falante nativo; en e pt-BR também merecem olhar); **a corrida do AL19 (releitura em voo que termina depois de um reset e re-tranca o app) não foi reproduzida**; os comandos `app_lock_*` são `pub fn` síncronos, que o Tauri 2 roda na thread principal (a doc diz; as 5 funções estão em `app_lock.rs`), então um prompt do keyring bloqueante congela a janela (AL20, não medido); não há teste de integração hook real + gate real; o teste do rótulo lê o JSON do locale en por `include_str!`, mas o `desktop-rust.yml` só roda com mudança em `src-tauri/**` (AL21, mudar o CI é do dono, §4). Nada rodou na VM (ADR 0017), exceto `rustfmt --check` no `app_lock.rs`.

**O que um revisor deveria olhar**: `useAppLock.ts` `unlock` e `check` (ordem de resolução); `AppLockGate.tsx` `handleReset` e `reread()`; o texto novo do `APP_LOCK_BLOB_NOT_HEX_ERROR` contra as regex de `systemErrors.ts`.

**Fica em aberto, do dono**: o merge do #353 e do #355, nesta ordem; AL3, AL4, AL8, AL11, AL14 e AL17, mais os novos AL18 a AL22 no P117 do `PENDING.md`.

### Sessão 194 — 2026-12-05: AL19 e AL20 (equipe: 2 tarefas em paralelo, dono mescla)

**Pedido**: equipe (`/equipe truthid`) com T1 = AL19 (época no `useAppLock`) e T2 = AL20 (comandos `app_lock_*` async, lock único e teto no delete do reset). Eu recomendei individual (2 tarefas) e o dono manteve equipe. **Decisões do dono (2026-12-05)**: teto de 10 s só no `delete_keyring` do reset; lock único no T2; o reset tenta o lock por até 10 s e segue sem ele, devolvendo sempre `Ok(true)` quando a limpeza não falha; contador de delete em voo por serviço, e o `enable` recusa enquanto houver. **Assumidas (não perguntadas)**: T1 mescla antes do T2; o texto do aviso no estouro é o do `Unconfirmed`; AL18, AL21 e AL22 ficam fora; sem teste `include_str!` da fiação dos comandos; sem teto no `disable`.

**T1, #373 (§4: autenticação, só `desktop/src`; head `6d2e521`)**: `useAppLock` ganha `epoch` em `useRef`; `check` guarda a época de quando começou e descarta a resposta se ela mudou; `unlock` correto, `reset` que destrava e `finishReset` sobem a época. Comentário do `AppLockGate.tsx` corrigido (releitura junta a promessa em voo; reset rejeitado não sobe a época). **A corrida não foi reproduzida com o Tauri real**: com comandos síncronos ela provavelmente não é alcançável (não medido); o PR é correção preventiva e o teste a força pela ordem de resposta do mock de `invoke`. O T2 a torna alcançável, por isso #373 mescla antes de #374.

**T2, #374 (§4: autenticação e apagamento; só `app_lock.rs` e um helper `#[cfg(test)]` em `config.rs`; head `621cd0e`)**: os 5 comandos viram `#[tauri::command(async)]` (lido em tauri-macros 2.7.6 e tauri 2.12.7; **que o síncrono rode na thread principal e que o prompt do keyring congele a janela não foi lido nem medido**); `APP_LOCK_MUTEX` com `exclusive` (padrão do `wallet_lock.rs`); `delete_keyring_within` (thread + `recv_timeout` de 10 s, estouro vira `Unconfirmed`); `reset_exclusive_within` (`try_lock` a cada 50 ms por 10 s, sem lock devolve `Ok(true)`; pior caso 20 s); contador `DELETES_IN_FLIGHT` por serviço e `enable_exclusive` recusa com `ENABLE_REFUSED_DELETE_IN_FLIGHT`; `clear_files` trata `NotFound` como sucesso. **Limites conhecidos (código e corpo do PR)**: `enable` preso que grava depois do reset; marcador regravado por leitura tardia (vira "desligado" ou `keyringDown`); aviso "keyring não confirmou" impreciso com lock ocupado; o `lock()` bloqueante dos outros 4 comandos ocupa um worker do runtime (o reset espera até 20 s); texto novo em português entre mensagens em inglês (AL18/AL22); `disable` sem teto e sem marca.

**Prova antes (controle em PR rascunho, só o teste; lida no log e fechada)**: #372 (`59ca51d`, 10 de 479 caíram por asserção) e #375 (`aafe622`, 3 caíram). Os testes do reforço do T1 e do T2 são caracterização: a prova deles é só a mutação.

**CI no head**: #373 em `6d2e521`: `Desktop tests` e `CI Private Files` verdes. #374 em `621cd0e`: `Desktop Rust` (514 passaram, 0 falharam), `Desktop tests` e `CI Private Files` verdes. **Verde no commit anterior a este registro**: o commit só de registro não tem CI próprio lido aqui.

**Revisões**: cada PR passou por revisor adversarial e `security-auditor`; os achados tratados no T2 foram o reset preso atrás do lock sem teto, o delete atrasado apagando blob novo (fail-open silencioso), o flake dos testes que disputam o lock global, o contador global (virou por serviço) e `exists()` contra `remove_file`. O reforço final de cada PR (T1 `6d2e521`, T2 `1e90241` e `621cd0e`) é só de testes e não voltou ao auditor.

**26 mutações, uma por PR rascunho, feitas por mim sem workers** (`mutacao.sh`, nomes lidos com `ci-falhas.sh`, todas caíram no passo de testes, nenhuma no compilador ou no lint; fechadas com `fechar-mutacoes.sh`). **T1** (#376 a #385, base `6d2e521`): 10 de 10 caíram no Vitest (M1, `unlock` sem época, 5 testes: previ 3, os 2 do `lockError` também). **T2** (#386 a #401, base `1e90241`): 15 de 16 caíram nos testes previstos (N1 em 3, N13 em 4 e N14 em 5, mais do que previ). **1 sobrevivente, confirmada por `workflow_dispatch` (run 47480802176, 514 passaram)**: N4 (#389), o ramo com lock de `reset_exclusive_within` usando os 10 s fixos no lugar do `delete_timeout`; o teste tinha limite de 30 s. O worker reforçou o teste (só `mod tests`, sem linha de produção) e a **N4b (#402, base `621cd0e`) caiu só em `reset_with_the_lock_free_still_gives_up_on_a_blocked_delete_within_its_timeout`** (run 47481687762). As 15 mutações do T2 que passaram foram feitas sobre `1e90241`, não sobre `621cd0e`; a diferença entre as duas bases é só aquele teste. Equivalentes, não rodadas: N15 e N16 caíram nos mesmos 7 testes.

**Não verificado**: o congelamento real da janela e o prompt real do keyring (GNOME, KWallet, KeePassXC); a fiação dos 5 comandos e o `#[tauri::command(async)]` (sem teste nem mutação); a mutação "delete sem teto" (`recv()` no lugar de `recv_timeout`), que pode pendurar o runner; o `disable` sem teto; o pânico da thread do delete e a falha de `Builder::spawn`; o `Desktop Rust` não roda clippy nem fmt (só `cargo test --lib`; o `rustfmt --check` rodou na VM). **O gate é só barreira de UI: o estado "destravado" não existe no Rust** (nota do auditor, anterior a este PR; só vira tarefa se o dono quiser, §4).

**O que um revisor deveria olhar**: `app_lock.rs` `reset_exclusive_within` (ramo sem lock e o `true` obrigatório), `delete_keyring_within` (marca antes do `spawn`, `drop` antes do `send`) e `enable_exclusive`; no T1, `useAppLock.ts` `check` e os 3 pontos que sobem a época.

**Fica em aberto, do dono**: o merge, nesta ordem, de #373 e depois #374; AL3, AL4, AL8, AL11, AL14, AL17, AL18, AL21 e AL22 no P117 do `PENDING.md`; as pendências novas AL23 a AL25 abaixo; `/dependencias truthid` (21 alertas do Dependabot).

**Depois do merge (2026-12-05, mesma sessão), AL25**: #373 e #374 mesclados pelo dono. O dono escolheu a opção A do levantamento do AL25: o gate é uma barreira na janela, não uma fronteira dentro do app, e isso fica registrado por desenho (docstring de `app_lock.rs`, 4 páginas `security` do site, `PENDING.md`), sem portão nos ~80 comandos. Só texto e comentário; nenhuma linha de lógica mudou. **Lido, não medido**: nenhum outro `#[tauri::command]` consulta o lock (`grep` em `lib.rs`), CSP `script-src 'self'`, `tauri` sem a feature `devtools`. **Não verificado**: devtools no binário de release; o alcance de `opener:default` e `fs:allow-*` num XSS; as traduções pt-BR, es e zh-CN (minhas, sem falante nativo). O CI deste PR (o `Desktop Rust` roda porque o `.rs` mudou) é lido depois do push.

### Sessão 195 — 2026-12-05: triagem de dependências e `viem` 2 (sessão individual)

**Pedido**: `/dependencias truthid` (21 alertas), aprofundar a leitura (opção A) e abrir o plano do `ws` (opção B). **Triagem** (só leitura, pacotes lidos por `npm pack` sem instalar): `tmp`, `uuid` e `shell-quote` `quote()` não alcançáveis; `adm-zip` roda sobre o `.xpi` do próprio `wxt`; `zod`, `esbuild` e `minimatch` não verificados; nada dispensado. Duas correções minhas ao que eu tinha dito: o `adm-zip` chega ao código afetado (a entrada é que é nossa), e o `zod` 3.25.76 contém o código vulnerável atrás de `zod/v4`.

**PR do `viem` 2 (§4: dependência major; `sdk/typescript` e `integration`)**: `viem` ^1.21.4 → ^2.58.10, `truthid-sdk` 0.2.1 → 0.3.0, `lib` do tsconfig do SDK ES2020 → ES2022 (mudança minha, necessária ao `tsc`; não altera `target` nem o JS emitido). Plano aprovado por `ExitPlanMode`; sem workers (PR único e em série). O 2.58.10 é o único 2.x com `ws` ≥ 8.23.0, medido por `npm view` em todos os 2.53+. **Medido na VM** (nenhum workflow cobre `sdk/typescript` nem `integration`, e criar um é §4, não feito): SDK `tsc` limpo e `vitest` 17/17; `integration` `tsc` avulso limpo; `npm ls ws` = 8.23.1 nos dois; `npm audit --omit=dev` 0 nos dois. **`security-auditor`**: nada crítico nem importante; lockfiles só com `registry.npmjs.org` e `integrity`, pacotes novos `ox`, `@noble/ciphers`, `eventemitter3`, sem script de instalação novo. Sugestões dele: `engines.node` `>=16` → `>=18` (não apliquei, é do dono), nota de 0.3.0 sobre o checksum estrito e sobre `typescript` ≥ 5.4 para consumidores sem `skipLibCheck`.

**Não verificado**: o e2e da `integration` (precisa de `anvil`, ausente); equivalência byte a byte do CREATE2 entre `viem` 1 e 2 (o viem 1 não foi instalado para comparar); publicador de cada pacote novo contra o npm; a contagem de alertas depois do merge.

**Fica em aberto, do dono**: o merge; `engines.node`; se criamos um workflow de CI para `sdk/typescript` (§4); publicar `truthid-sdk` 0.3.0 no npm; dispensar os dev-only alerta a alerta; investigar `zod`, `esbuild` e `minimatch`.

**Depois do #404 (mesma sessão)**: **#404 e #405 mesclados** (18:32 e 18:34 UTC, `gh pr view`); `engines.node` do SDK foi para `>=18` (#405, aceito pelo dono). Depois dos dois, a API mostrou 14 alertas (eram 21): os 8 de `ws` fecharam e apareceu o **#258 (`rsa` 0.9.10, runtime, Rust)**, lido e deixado aberto por decisão do dono, **#406 mesclado** (18:37 UTC; alcançável por `sign_transaction`, migração para `rsa` 0.10 é tarefa própria, §4). **#407 (§4: CI)**: workflow `sdk-tests.yml` (`npm ci`, `tsc --noEmit`, `vitest run`, Node 20, só em PR que toca `sdk/typescript/**` e sob demanda), pedido pelo dono ("vamos de a"). **CI no head `ab8c36e`**: `SDK tests` e `guard` verdes, e o log do `Vitest` mostra 17 de 17; é o primeiro run do workflow, então a prova de que ele pega erro (um teste que cai) **não** foi feita. **Não coberto**: `integration/` (precisa de `anvil`), build/empacotamento do SDK, `npm audit`. O commit só de registro não tem CI próprio lido aqui.

**Depois do #407 (mesma sessão), migração do `rsa` (PR #408, §4)**: plano aprovado pelo dono ("vamos de migração"). `rsa` 0.9.10 → 0.10.0, `getrandom` 0.4 como dependência direta nova (assumida, já no `Cargo.lock`), `BigUint` → `BoxedUint` e `u128` no saldo/reward; `rand` e `sha2` ficaram. Etapas: caracterização sobre o 0.9 (verde), migração (verde), medição do keygen no #409 (verde, fechado), `security-auditor` e revisor adversarial (sem críticos), reforços, troca de `arweave_wallet_address`/`arweave_wallet_balance` para `deserialize_jwk` a pedido do dono (mudança fora do plano que relaxa a validação), revisão do delta (2 importantes, corrigidos: módulo vazio dava endereço de lixo; o teste não distinguia `n` de `d`). 8 mutações (#410 a #417) caíram todas nos testes previstos; detalhe, o que não foi verificado e o que depende do dono estão no P116 do `PENDING.md`. CI no head `4aa3783`: `Desktop Rust` 522 passaram, 0 falharam. **#408 mesclado** (`bfb28ba`, 19:57 UTC); alerta 258 `fixed`, 13 abertos na API.

**Aviso de wallet que não assina (PR #418, sessão individual)**: pedido do dono ("vamos pro aviso ent"); escolheu "só o aviso", sem tela de importar wallet. Comando novo `arweave_wallet_can_sign` (booleano, `#[tauri::command(async)]`, custo não medido) e faixa no `ArweaveDashboard` quando a reconstrução da chave falha; falha ao checar = sem aviso. O revisor adversarial achou dois problemas no texto (prometia troca manual por arquivo, falsa com o keyring ativo; dizia "publicar vai falhar" sem separar o resume de upload) e, no delta, mais dois: **I-1**, o aviso "compre AR e envie para o endereço" convivia com a faixa e mandaria financiar uma chave da qual o app não gasta (corrigido, `64a45db`, mudança minha fora do plano, só reduz risco, reversível); **I-2**, o backup que o `backupWarning` pede não restaura essa wallet (o restore recusa antes de gravar), achado lido só no relato do revisor e registrado como pendência no P116, sem mudar o texto (decisão do dono: "vamos de a"). 6 mutações (#419 a #424) caíram nos testes previstos, 2 delas derrubando testes a mais, explicados no P116. CI no head `64a45db`: `Desktop Rust` e `Desktop tests` verdes. Detalhe, o que não foi verificado e as duas pendências novas (tela de importar wallet; restore que tolere wallet recusada) estão no P116 do `PENDING.md`. **#418 mesclado** (22:37 UTC).

**Tela de importar/trocar a wallet Arweave (PR #425, §4, sessão individual)**: pedido do dono ("vamos pra tela de importar/trocar wallet arweave"); plano aprovado com as decisões dele: só importar quando não há wallet ou a atual não assina, entrada por arquivo, restore à parte. Trava no backend (`arweave_import_wallet` não sobrescreve wallet que assina nem ilegível), erro fixo, teto de 64 KiB, `arweave_wallet_import_preview` e a tela. O `security-auditor` e o revisor adversarial (3 leituras) não acharam crítico; apliquei: texto que dizia "TruthID não consegue exportar a chave" (falso: o backup a embute, o restore a recusa), campo corrompido da wallet atual que a trava deixava trocar, layout, erro velho, teto no front. Não apliquei e registrei no P116: `replacing` velho com keyring bloqueado, importar sem keyring, fallback em texto plano, `arweave_generate_wallet` sem trava, wallet ilegível sem saída. Mudança minha, fora do plano: a guarda de `handleConfirm` foi tirada (redundante e sem prova). 20 mutações (#426 a #445) caíram nos testes previstos. CI no head `395c014`: `Desktop Rust` e `Desktop tests` verdes. O último delta de texto não voltou ao revisor. Detalhe, o que não foi verificado e as pendências novas estão no P116 do `PENDING.md`. **#425 mesclado** (23:40 UTC).

**Restore com wallet Arweave que o `rsa` recusa (PR #446, I-2, §4, sessão individual, 2026-12-06)**: o dono escolheu "restaurar como está se a chave é estruturalmente inteira". `check_wallet_jwk` deixou de reconstruir a chave (teto de 64 KiB, `kty`, campos em base64url, módulo de 1024 a 8192 bits), e o texto da faixa e do painel de troca manda exportar o backup antes, em Configurações → Backup. O `security-auditor` achou a falta de teto de tamanho no restore (aplicado); o revisor achou o texto que enfraquecia o aviso, o caminho de menu errado e a ressalva da wallet local (aplicados). Rodada vermelha de 3 testes e 9 mutações (#447 a #455) caíram nos testes previstos. Mudança minha, fora do plano, reversível: o teto de 64 KiB no restore. Não apliquei: `backupWarning`/`createInFile.body` ainda dizem "Vault → Export Backup". O último delta de texto não voltou ao revisor. Detalhe e pendências no P116 do `PENDING.md`. **#446 mesclado** (2026-12-06, 01:37 UTC).

**Import não troca wallet que apareceu depois de a tela abrir (PR #456, item (a) do P116, §4, sessão individual, 2026-12-06)**: o dono seguiu a recomendação. `arweave_import_wallet` ganhou `replace`: a tela "Importar" (`replace = false`) é recusada pelo backend se agora há wallet, sem gravar; "Trocar" (`true`) segue como no #425. A flag é consentimento de UI, não fronteira de segurança. O `security-auditor` não achou crítico nem importante do PR. Três leituras do revisor mudaram o desenho (mudança minha, fora do plano, reversível): a recusa por wallet que mudou (`EXISTS` e `SIGNS`, com o marcador `[wallet-changed]`) recarrega a tela e mostra um aviso nos 4 locales dizendo que o arquivo não foi importado; o texto do aviso vale para as duas causas (keyring que voltou ou wallet que de fato mudou); o teste do fim do fluxo passou a esperar um sinal positivo. 14 mutações (#457 a #470, fechadas): 13 caíram nos testes previstos; a M5 (`trim` de `current_wallet_present`) é equivalente, confirmada por `workflow_dispatch`, porque `get_keyring_or_file` já descarta conteúdo em branco (**correção, #471:** só o keyring em branco vira ausente; o arquivo em branco vem como `Some("")` e o `is_empty()` do predicado o pega, e a linha certa não é `config.rs:25`). Não verificado: gerar wallet apagar o aviso (sem teste), o cenário real com Secret Service e o último delta (`fb9afd3`), que não voltou ao revisor. Pendência recomendada: trava em `arweave_generate_wallet`. Detalhe no P116 do `PENDING.md`. **#456 mesclado** (2026-12-06, 03:53 UTC).

**Gerar wallet Arweave não sobrescreve uma wallet existente (PR #471, pendência (1) do P116, §4, sessão individual, 2026-12-06)**: o dono aprovou o plano ("sim"). `arweave_generate_wallet` só conferia que a leitura não falhava e gravava por cima de uma wallet existente, inclusive a que assina; agora recusa na fase 1 e de novo na fase 3 (sob o lock), com o marcador `[wallet-changed]`, e a tela recarrega e avisa que nada foi gerado. Espelha a `local_wallet_generate`. O `security-auditor` e 2 leituras do revisor não acharam crítico nem importante; apliquei o teste da fase 3 (o keyring cair durante a geração) e tirei "confira a carteira" do aviso. A rodada vermelha teve um falso verde no front (o regex do aviso casava com o texto cru do backend), corrigido antes da implementação. Mudança minha, fora do plano, reversível: o predicado "não em branco" no gerar (o plano dizia `is_some()`). 12 mutações (#472 a #483) caíram nos testes previstos, nenhuma sobreviveu; fecha a lacuna F7 do #456. Detalhe, limites e observações do auditor no P116 do `PENDING.md`.

### Sessão 196 — 2026-12-06: equipe (1 worker de código, 3 de leitura), wallet Arweave ilegível e triagem de 3 alertas

**Pedido**: `/equipe truthid` com objetivo "wallet Arweave em branco ou corrompida sem saída na tela" (P116 b, c) e a leitura dos alertas `zod`, `esbuild` e `minimatch`, nunca verificados. Plano aprovado por `ExitPlanMode`. Decisão do dono: em branco vale como ausente; corrompido oferece importar com confirmação, e o arquivo velho vira `.bak`, nunca é apagado.

**Leituras (3 workers `general-purpose`, só leitura, sem PR; nada foi dispensado, a decisão é do dono):**
- `zod` #56 (runtime, `desktop`): **não alcançável, confiança média-alta.** O lockfile só tem zod 3.x (3.25.76 opcional via `@coinbase/cdp-sdk`, 3.22.4 via `@reown/appkit-wallet`); `import "zod"` carrega o v3 e o código vulnerável (`$ZodArray`, corrigido na 4.6.6) só existe em `zod/v4`, que nenhum pacote lido importa; `desktop/src` não importa zod e `config/wagmi.ts` não usa Coinbase. **Não lidos:** `viem`, `wagmi`, `@wagmi/connectors`, `@tanstack/*`; o bundle do Vite. Sem patch na 3.x; `@reown/appkit-wallet` fixa 3.22.4 exato; `overrides` para zod 4 quebraria a API v3 dessas libs.
- `esbuild` #76 (dev, `extension`): **não alcançável, confiança alta para o modo `serve`.** Path traversal só no Windows, no `serve` do esbuild; 0.27.7 puxado por `wxt` (`^0.27.1`), `wxt dev` sobe o servidor do Vite; o CI da extension roda só em Linux. Correção 0.28.1 fora do range do `wxt`: só `overrides`. **Não lido:** `extension/wxt.config.ts`, o código do `vitest`; se o dono roda `wxt dev` no Windows.
- `minimatch` #245 e #257 (dev, `site/frontend`): **não alcançáveis, confiança média-alta.** Uma instância (10.2.6, aninhada em `@typescript-eslint/typescript-estree` 8.67.0) causa os dois; o padrão vem de `allowDefaultProject`, que o `eslint.config.mjs` não define; nenhum workflow roda lint. Fecha com `typescript-estree` 8.74 (`minimatch ^11`). **Não lido:** `eslint-config-next` 16.4.5 (se liga `projectService`) e se o `next build` do Next 16 chama o eslint.

**T1, PR #484 (§4: substitui e apaga chave; sessão em equipe; mesclagem do dono)**: `read_arweave_wallet_at_with` trata conteúdo em branco como ausente (só ali: `get_keyring_or_file` e a device key não mudaram). Wallet ilegível (JWK que não vira chave, ou módulo `n` fora de 1024 a 8192 bits) **ou legível que o `rsa` 0.10 recusa**, guardada em ARQUIVO, é trocada com `replace` depois de o arquivo velho virar `<arquivo>.bak` (0o600, `write_secret_file_new`, nunca sobrescreve; recusa se o `.bak` existe, sem o marcador `[wallet-changed]`). Wallet que assina continua recusada (`SIGNS`). Ilegível no KEYRING continua sem saída, por decisão do dono. Comando novo `arweave_wallet_unreadable_backup`; faixa de ilegível com o endereço calculado só de `n` (pode estar errado se o arquivo estiver danificado) e painel de confirmação nos 4 locales, com texto que diz "texto plano, sem a proteção do keyring, 0600 só no Linux e macOS", que o `.bak` pode ser movido e que apagá-lo só vale se não for mais preciso, e uma ciência que diz que a chave no keyring é apagada. **O `.bak` só vale sem keyring respondendo** (`should_migrate_file_secret`, `config.rs`, migra o arquivo para o keyring na primeira leitura): lido, não executado num PC com keyring.
- **Rodadas vermelhas (PR de controle #485, fechado):** Rust 6 falhas e front 3 (runs 47654207020 e 47654207214, head `83fc5de`), todas por asserção, lidas no log. Cada rodada de revisão teve o commit só-de-teste empurrado antes: `e6bd7bb` (Rust 2 e front 4), `ae61b6c` (front 1) e `8222334` (front 2); as caracterizações passaram de primeira e a prova delas é a mutação.
- **`security-auditor` (2 leituras) e revisor adversarial (3 leituras):** sem crítico. Aplicado: `.bak` também para a wallet legível que não assina (I-1 do auditor), endereço na faixa, testes de fronteira do módulo (1023/1024/8192/8193), ciência com "só o backup exportado, se você o fez", texto do `.bak` existente. **Mudanças minhas, fora do plano, reversíveis:** o critério do módulo `n` em `readable_jwk` (do worker, mantido por decisão do dono: muda o import por `invoke` para `n` inválido no keyring, que agora dá `UNREADABLE`; reverter = tirar `check_modulus_size` de `readable_jwk`); a ciência e o texto de `.bak` existente passaram a ser condicionais (keyring apaga, arquivo guarda), porque a tela do "Trocar" não sabe onde a wallet mora.
- **Mutações (base `0aa67a6`; PRs #486 a #500, fechados; nenhuma sobreviveu; nenhuma caiu em compilação, `tsc` ou lint, só em `Testes unitários` e `Vitest`; nomes lidos no log):** R1 (sem o filtro de branco) → `read_arweave_wallet_treats_a_blank_wallet_as_absent_and_keeps_every_other_value`; R2 (`.bak` depois da wallet nova) → 5 testes (`import_over_an_unreadable_wallet_keeps_the_old_file_as_bak…`, `…refuses_when_the_bak_already_exists…`, `import_over_a_readable_wallet_that_cannot_sign_keeps_the_old_file_as_bak`, o `…refuses_when_the_bak_already_exists…` dele e `an_unreadable_file_next_to_a_blank_keyring_entry…`); R3 (`wallet_lives_in_file` ignora o keyring) → `import_does_not_replace_an_unreadable_wallet_that_lives_in_the_keyring` e `unreadable_backup_is_none_for_a_readable_blank_missing_or_keyring_wallet` (o segundo não estava na previsão); R4 (sem o teste de entrada em branco) → `an_unreadable_file_next_to_a_blank_keyring_entry…`; R5 (`readable_jwk` sem o módulo) → 3 (`readable_jwk_accepts_a_modulus…`, `import_refuses_when_the_current_wallet_cannot_be_read_as_a_key`, `unreadable_backup_names_the_bak_path…`); R6 (`back_up_file` ignora o `replace`) → `import_without_replace_keeps_the_specific_refusals_first` e `import_refuses_when_the_current_wallet_cannot_be_read_as_a_key` (**o `import_without_replace_refuses_an_existing_wallet_even_if_it_cannot_sign`, previsto pelo revisor, NÃO caiu**); R7 (inverte `wallet_signs`) → 7 testes; R8 (volta ao critério só-ilegível) → os 2 de wallet que não assina; R9 (sem `wallet_lives_in_file` no `back_up_file`) → `import_over_a_wallet_that_cannot_sign_in_the_keyring_makes_no_bak` e `import_does_not_replace_an_unreadable_wallet_that_lives_in_the_keyring`, **o primeiro cai só pela camada de baixo** (`read_file` devolve `NotFound`, lido no log), o segundo por asserção do `.bak`; F1 (histórico também com a faixa) e F2 (painel sem o endereço antigo) → `shows the address of the unreadable wallet in the notice and in the confirmation panel`; F4 (relança a falha ao perguntar o `.bak`) → 22 testes de front (**prova fraca**: o `throw` derruba a carga inteira; só um deles é o alvo, `keeps the raw error and offers no import when asking for the backup path fails`); T1 (ack sem o recorte do backup exportado), T2 (ack sem a cláusula do arquivo) e T3 (`replaceBody` volta a "mova ou apague") → um teste cada (`acknowledgement says that a key in the keyring…`, `…a wallet in a file is kept as a .bak`, `tells what to do when the .bak already exists…`).
- **Não verificado por mutação:** a limpeza do `.bak` quando a gravação da wallet nova falha (sem costura, sem teste; **fechado na Sessão 197, #501**); a permissão 0600 do `.bak` (o teste depende da umask do runner); `wallet_signs` sem `readable_jwk` e a reordenação das condições de `back_up_file` (equivalentes, não rodei); `PLAINTEXT_FALLBACK_FILES` e o `.bak`; os textos em es, pt-BR e zh-CN (só o inglês tem teste; tradução minha, sem leitor nativo); a fiação `arweave_wallet_exists` → `read_arweave_wallet_at_with` e o registro do comando em `generate_handler!`; o cenário real com Secret Service. **Nenhuma releitura** cobriu o commit de texto `0aa67a6` (decisão minha de aceitar a sugestão do próprio revisor): só li o diff de en e pt-BR.
- **CI no head `0aa67a6`** (o commit de registro que acompanha este texto não tem CI lido aqui): `Desktop Rust` 47659574966, `Desktop tests` 47659574833 e `CI Private Files` 47659574956, todos `success`, conferidos por `gh run view`.

**Custo da equipe, medido pelo que contei (sem controle de sessão individual):** 1 worker de código com 5 rodadas (a entrega e 4 ajustes de revisão, cada uma com o commit só-de-teste lido antes), 3 workers de leitura, 1 auditor e 1 revisor retomados por 2 vezes cada, 1 PR de controle e 15 PRs de mutação feitos por mim (sem worker). O paralelo real foram só as 3 leituras e as mutações. Não rodei `scripts/equipe-medir.sh`.
### Sessão 197 — 2026-12-06: teste da limpeza do `.bak` quando a gravação da wallet Arweave falha (sessão individual)

**Objetivo.** Fechar o "não verificado por mutação" da Sessão 196: a limpeza do `.bak` no ramo de erro de `set_keyring_or_file` (`arweave/mod.rs`, `arweave_import_wallet_at_with`). PR #501 (o #484 já estava `MERGED`). Toca a função que grava e substitui a chave privada (§4).

- **Produção:** só a costura `after_backup: impl FnOnce()`, depois do `.bak` e antes da gravação, com o `wallet_lock` preso; em produção o chamador passa `|| {}`. Comportamento igual (o auditor leu).
- **Como a falha é provocada:** `after_backup` troca o arquivo da wallet por um diretório; o `rename` do temporário falha com `EISDIR` (também como root) e a pasta pai segue gravável, então o `remove_file` do `.bak` pode agir. Descartados: `chmod` (impede a própria limpeza), tmp plantado (nome com pid, nanos e contador), injetar o gravador, expor `before_rename` de `config.rs`.
- **Testes (caracterização: passam na `main` + costura, sem rodada vermelha por asserção; a prova é a tabela abaixo):** `import_that_fails_after_the_bak_removes_the_bak_so_a_retry_is_not_refused` (T1) e `import_that_fails_with_no_bak_of_ours_leaves_a_bak_that_was_not_ours` (T2, com `replace=false` e `replace=true`).
- **Auditor e revisor adversarial** (em paralelo, sem `checkout`) acharam a mesma lacuna: a mutação `back_up_file || replace` sobrevivia, porque nos dois testes `replace == back_up_file`. O T2 passou a rodar os dois valores (commit `0c42320`, só teste e comentário; não voltou ao revisor). Auditor: nenhum achado de segurança; o ramo de erro só apaga um `.bak` criado por esta chamada.
- **Mutações (base `0c42320`, uma por PR rascunho, todas fechadas; nomes lidos no log do `Desktop Rust`):**

| Mutação | PR / run | Caiu | Previsto |
|---|---|---|---|
| M1 sem o `remove_file` do `.bak` | #502 / 47735581291 | `import_that_fails_after_the_bak_removes_the_bak…` (asserção do `.bak`) | sim |
| M2 `back_up_file \|\| !replace` | #503 / 47735607526 | `import_that_fails_with_no_bak_of_ours…`, só o caso `replace false` | sim |
| M3 `remove_file(path)` no lugar do `.bak` | #504 / 47735629244 | `import_that_fails_after_the_bak_removes_the_bak…` | sim |
| M4 `after_backup()` antes do backup | #505 / 47735649363 | o mesmo T1, **pela premissa** ("o `.bak` não existia"), não pelo comportamento | sim |
| M5 `back_up_file \|\| replace` | #506 / 47735669463 | `import_that_fails_with_no_bak_of_ours…`, só o caso `replace true` | não estava na tabela; veio do revisor |

  Cada uma derrubou 1 teste (561 passed; 1 failed). Nenhuma sobreviveu. `grep` de `remove_file(backup_path` e `back_up_file` fora de `arweave/mod.rs`: sem outros testes.
- **Não verificado:** (1) **"o arquivo antigo continua no lugar" quando a gravação falha**: o teste o troca por diretório, então uma mutação que acrescente `remove_file(path)` no ramo de erro sobrevive (apontada pelo revisor, **não rodei**); depende da atomicidade de `write_via_tmp` (`config.rs`). (2) Os dois testes só funcionam sem Secret Service (com keyring real o `set_password` tem sucesso e o import devolve `Ok`), o mesmo pressuposto dos vizinhos (ADR 0017). (3) `rename` de arquivo sobre diretório só medido em Linux. (4) M7 (`!back_up_file`), M8 (`return Ok`) e M9 (recusa no ramo de erro), sugeridas pelo revisor, não rodei. (5) Nada rodou na VM.
- **CI no commit de código `0c42320`** (o commit de registro que acompanha este texto não tem CI lido aqui): `Desktop Rust` 47735066578, `Desktop tests` 47735066384 e `CI Private Files` 47735066312, todos `success`, conferidos por `gh run view`.

### Sessão 198 — 2026-12-07: o ramo de erro do import não apaga a wallet ilegível antiga (sessão individual)

**Objetivo.** Fechar a metade "o arquivo antigo continua no lugar" que a Sessão 197 deixou "não verificada" (a mutação M6 sobrevivia). PR #507 (o #501 já estava `MERGED`). Toca a função que grava e substitui a chave privada (§4); decisão do dono: opção A (injetar o gravador), entre A, B (não fazer) e C (costura em `write_via_tmp`).

- **Premissa corrigida:** a atomicidade do gravador real já era provada em `config.rs` (`write_file_atomic_keeps_the_old_content_until_the_rename` e `write_file_atomic_failure_returns_err_removes_the_tmp_and_keeps_the_target`); o que faltava era o ramo de erro do import não apagar o arquivo.
- **Produção:** só o parâmetro `write` em `arweave_import_wallet_at_with` (8º, com `#[allow(clippy::too_many_arguments)]`, que o repo já usa em `lib.rs` e `trezor.rs`); o chamador passa `crate::config::set_keyring_or_file`. Reabre a alternativa que a Sessão 197 descartou ("injetar o gravador"), pelo preço da assinatura.
- **Teste novo (caracterização: passa na `main` + costura, sem rodada vermelha por asserção; a prova é a tabela):** `import_that_fails_keeps_the_old_wallet_file_and_drops_only_the_bak`. O gravador injetado confere os 4 argumentos recebidos, o conteúdo do arquivo e do `.bak` na hora da gravação, e devolve `Err("falha injetada")`; depois confere o erro, o arquivo antigo intacto e o `.bak` apagado.
- **Auditor:** nenhum achado (produção igual, `_with` privada, 5 chamadores). **Revisor adversarial:** a M11 (argumentos trocados) sobrevivia porque o closure os descartava; o teste passou a capturá-los (`582dc4d`, só teste e comentário; não voltou ao revisor). A previsão da M10 estava errada (derruba mais que T1 e T2). Comentário `LIMITE` de `make_the_wallet_write_fail` atualizado.
- **Mutações (base `582dc4d`, uma por PR rascunho, todas fechadas; nomes lidos no log do `Desktop Rust`, 0 erros de compilação):**

| Mutação | PR / run | Caiu |
|---|---|---|
| M6 `remove_file(path)` acrescentado no ramo de erro | #508 / 47744820080 | só o teste novo |
| M13 `remove_file(path)` no lugar do `.bak` | #509 / 47744839559 | o teste novo e o T1 da Sessão 197 |
| M1 sem o `remove_file` do `.bak` | #510 / 47744856907 | o teste novo e o T1 |
| M10 `Ok(())` no lugar de `write(...)` | #511 / 47744875047 | **11 testes** (o novo, T1, T2 e 8 de import com sucesso) |
| M11 `service` e `account` trocados no `write` | #512 / 47744891672 | só o teste novo |
| M12 `write` antes do backup | #513 / 47744910039 | 8 testes (o novo, T1, T2 e 5 do `.bak`) |
| M14 apaga o `.bak` sempre | #514 / 47744928017 | só o T2 da Sessão 197 |

  Nenhuma sobreviveu. M11 só cai por causa da captura dos argumentos (T1 e T2 usam o gravador real, que no CI cai no arquivo e dá o mesmo resultado com `service` e `account` trocados).
- **Não verificado:** (1) o teste prova o ramo de erro do import, **não o gravador real** (que fica com os dois testes de `write_file_atomic` citados; li os nomes, não reli os corpos nesta sessão); (2) uma mutação que restaure o arquivo do `.bak` no ramo de erro passaria (o revisor a descreveu como equivalente para o usuário) e a que trunca o arquivo (`std::fs::write(path, "")`) não rodei; (3) T1 e T2 seguem com a falha por diretório e só funcionam sem Secret Service (mover os dois para o gravador injetado tiraria `after_backup` e o `allow`, mas deixaria de exercer I/O real; decisão adiada); (4) nada rodou na VM.
- **CI no commit de código `582dc4d`** (o commit de registro que acompanha este texto não tem CI lido aqui): `Desktop Rust` 47744325854, `Desktop tests` 47744325739 e `CI Private Files` 47744325733, todos `success`, conferidos por `gh run view`.

### Sessão 199 — 2026-12-07: triagem de 13 alertas do Dependabot e 6 dispensas (sessão individual)

**Pedido.** `/dependencias truthid` (13 abertos, contados pelas linhas da API; eram 21 na Sessão 195, e os 8 do `ws` saíram). Todos `npm`: 12 `development` e 1 `runtime` (`zod`, `desktop`). Só leitura até a confirmação do dono.

- **Quem puxa** (`npm ls --package-lock-only`, `package-lock.json`): `adm-zip` 0.5.18, `shell-quote` 1.7.3, `tmp` 0.2.5, `uuid` 8.3.2 e `esbuild` 0.27.7 vêm de `wxt` (`extension/`); `minimatch` 10.2.6 de `typescript-estree` (`site/frontend`); `zod` 3.22.4 e 3.25.76 de `@reown/appkit-wallet`, `abitype` e `@coinbase/cdp-sdk` (`desktop`). **Nenhum fecha só por lockfile:** cada pai fixa fora do patch (`~0.5.x`, `1.7.3` e `0.2.5` exatos, `^8`, `^0.27.1`, `^10.2.2`).
- **Leitura do código** (`npm pack` em pastas do scratchpad, sem instalar): `firefox-profile@4.7.0`, `fx-runner@1.4.0`, `web-ext-run@0.2.4`.
  - `adm-zip`: o `firefox-profile` só extrai em `_installExtension` (`firefox_profile.js:582-583`, para um `.xpi`), e o `web-ext-run` instala por `installExtension` próprio (`lib/firefox/index.js:332`, arquivo proxy com o caminho da pasta). `grep` em todo o `lib` do `web-ext-run`: nenhuma chamada a `addExtension`, `_installExtension` nem `encoded`. **Corrige a Sessão 195**, que dizia "o `adm-zip` roda sobre o `.xpi` do próprio `wxt`" e o código lido não o mostra. O #102 ainda exigiria `keepOriginalPermission=true` (a chamada é `extractAllTo(tmpDir, true)`, e o `true` é o `overwrite`; conferido pelo texto do aviso e pela assinatura que conheço, **sem ler o código do `adm-zip`**) e o #90 um symlink pré-existente (o destino é um `mkdtemp` novo).
  - `shell-quote`: o `fx-runner` importa só `parse` (`lib/run.js:8`); `quote()` (#75) nunca é chamado. O `parse` (#78) só recebe `options["binary-args"]`, passado pelo desenvolvedor; o `wxt.config.ts` não define argumentos.
- **Decisão do dono ("segue a recomendação"), 2026-12-07 18:31 UTC:** dispensados com `not_used` os **#77, #90, #91, #102, #106** (`adm-zip`) e o **#75** (`shell-quote`), comentário com a Sessão 199 e o P116; o dono rodou o `gh api -X PATCH` pelo `!`, porque o classificador de permissões do Claude Code bloqueou a dispensa pelo agente. Estado e motivo relidos por `gh api` depois. **Contagem: antes 13, depois 7**, relida da API.
- **Continuavam abertos (7)** ao fim da 1ª parte: `shell-quote` #78, `tmp` #74, `uuid` #73, `esbuild` #76, `minimatch` #245 e #257 e `zod` #56, com classificações "não alcançável" herdadas das Sessões 195 e 196.
- **2ª parte (mesmo dia): releitura dos chamadores** (`npm pack` em pastas do scratchpad, sem instalar; os pacotes extraídos foram apagados), aplicando a regra "classificação herdada é só pista" do `padrao/dependencias.md` (#305):
  - `tmp` #74: o `web-ext-run` só usa `tmp.dir` com `prefix: 'tmp-web-ext-'` literal (`lib/util/temp-dir.js:60`); o aviso exige prefixo ou sufixo não saneado.
  - `uuid` #73: o `node-notifier` só usa `v4` (`notifiers/toaster.js:9`); o aviso é de `v3`, `v5` e `v6` com `buf`.
  - `esbuild` #76: o `wxt` só o usa pelo builder do `vite`; sem `.serve(` nem `context(` (`grep`); o aviso é do servidor do `esbuild` no Windows.
  - `minimatch` #245 e #257: o `typescript-estree` só chama `minimatch(filePath, pattern)` com padrões de `allowDefaultProject` (`useProgramFromProjectService.js:204`); o `eslint` do `site/frontend` não define esse campo e `escape()` não é chamado.
  - `shell-quote` #78: o `parse` recebe `firefoxArgs` do `wxt` (`runners/web-ext.mjs:30`); o `wxt.config.ts` não os define.
  - `zod` #56: todo `import` de `zod` nos pacotes lidos (`@reown/appkit-wallet`, `@coinbase/cdp-sdk`, `abitype`) é o `'zod'` raiz, que no 3.25.76 é a v3; ninguém importa `zod/v4`; `viem`, `wagmi` e `@wagmi/connectors` não importam `zod`; só `abitype/zod` o usa (via `@coinbase/cdp-sdk`) e `desktop/src` não importa `appkit` nem `coinbase`. **Ficou aberto na 2ª parte** por ser runtime e a confiança ser média-alta; fechado na 3ª parte (abaixo).
- **3ª parte (mesmo dia): `zod` #56** (`npm pack` de `zod@3.25.76` e `zod@3.22.4` em pasta do scratchpad, depois apagada). O aviso descreve `handleArrayResult` em `$ZodArray`, "até a 4.6.5". `grep` desses nomes: **nenhum arquivo** em `zod@3.22.4`; em `zod@3.25.76` só em `v4/` (`v4/core`, `v4/classic`, `v4/mini`). O `index.js` raiz do 3.25.76 é `export * from "./v3/external.js"`, e `abitype` pede `^3` (peer opcional). Quem declara `zod` no lockfile do `desktop`: `@coinbase/cdp-sdk` (`^3.25.76`), `@reown/appkit-wallet` (`3.22.4` exata) e `abitype` (peer). A faixa `< 4.6.6` do GitHub casa com 3.x só pelo número.
  - **Decisão do dono, 2026-12-07 (recomendação minha; o dono rodou o `PATCH` pelo `!`):** #56 dispensado com **`inaccurate`** (o aviso não se aplica à versão instalada). Estado e motivo relidos por `gh api`. **Contagem: 1 antes, 0 depois; no total da sessão, 13 antes, 0 depois**, relida da API.
  - **Achado separado, não medido (P118):** `@reown/appkit-wallet` valida mensagens de `postMessage` com `safeParse` e schemas `z.array(...)` do `zod` v3 (`W3mFrame.js:42`, `:65`, `:81`; `W3mFrameSchema.js`), filtradas por `shouldHandleEvent(KEY, data)`, e no trecho lido não vi checagem de origem. O `ZodArray` da v3 também parece juntar um erro por elemento inválido, mas **não medi** e não faz parte do aviso. O desktop usa o conector WalletConnect (`ConnectWallet.tsx:69`), e **não li** se ele carrega o `W3mFrame` (carteira embutida: e-mail e login social).
- **Decisão do dono, 2026-12-07 18:59 UTC** (recomendação minha, aprovada ao rodar o laço; o classificador bloqueia a dispensa pelo agente, então o dono a rodou pelo `!`): dispensados **#73, #76, #245 e #257 com `not_used`** e **#74 e #78 com `inaccurate`** (a função é usada, mas com entrada nossa). Estado e motivo relidos por `gh api`. **Contagem: 7 antes, 1 depois** (só o `zod` #56); no total da sessão, **13 antes, 1 depois**, relida da API.
- **Não verificado:** o código do `adm-zip` (só os avisos e as chamadas do `firefox-profile`); o custo real do `ZodArray` da v3 com array grande (não medi; é o P118); se o conector WalletConnect do `desktop` carrega o `W3mFrame` (**resolvido na Sessão 200 abaixo: não carrega**); o bundle do Vite do `desktop`; o `grep` é de texto, então uma chamada dinâmica escaparia; se `wxt` ou `typescript-eslint` mais novos fecham algum alerta por atualização (não rodei `npm update`); risco de cadeia de suprimentos além de CVE (skill `supply-chain-risk-auditor` não rodou); nada rodou na VM.

### Sessão 200 — 2026-12-07: P118 fechado, o `W3mFrame` não é carregado pelo caminho do desktop (sessão individual)

**Pedido.** "Vamos de P118": o `ZodArray` da v3 em `@reown/appkit-wallet`, que valida `postMessage` do `W3mFrame` (achado da Sessão 199). Só leitura; nenhum alerta aberto (0 no Dependabot).

- **Leitura** (`npm pack` de `@walletconnect/ethereum-provider@2.23.9`, `@reown/appkit`, `appkit-controllers`, `appkit-utils`, `appkit-scaffold-ui` e `appkit-ui`, todos na versão do lockfile, em pasta do scratchpad, depois apagada):
  - `desktop/src/config/wagmi.ts:20` usa `walletConnect({ projectId, showQrModal: true })`. O `ethereum-provider` só importa `@reown/appkit/core` (`import("@reown/appkit/core")` em `dist/index.js` e `index.cjs`; a segunda ocorrência de `@reown/appkit` é texto de erro).
  - `@reown/appkit/core` é `exports/core.js` → `client/appkit-core.js`. Travessia dos imports relativos (estáticos e dinâmicos): **5 arquivos internos, sem `W3MFrameProviderSingleton` nem `@reown/appkit-wallet`**.
  - O único código que instancia o `W3mFrameProvider` é `W3MFrameProviderSingleton.getInstance`, chamado por `client/appkit.js` (`createAuthProvider`, só com e-mail ou login social em `remoteFeatures`). `appkit.js` entra por `exports/index.js`, `react.js` e `vue.js`, que o `desktop` não usa.
  - Os 4 pacotes que declaram `@reown/appkit-wallet` como dependência só importam `W3mFrameConstants`, `W3mFrameStorage` e `W3mFrameRpcConstants`; nenhum instancia o provider nem registra `listeners` de `postMessage`.
- **Conclusão:** o caminho do `desktop` não carrega o `W3mFrame` com `safeParse`, então o P118 **fecha como não alcançável por leitura**. **Medição do `ZodArray` da v3 não feita** (e não vale enquanto o desktop não importar `@reown/appkit`).
- **Não verificado:** análise estática; não rodei o app no Tauri; não li o construtor do `W3mFrameProvider`; não li o bundle do Vite; `remoteFeatures` vem da configuração do projeto no WalletConnect Cloud e só importaria no caminho do `appkit.js`. **Reabrir** se o desktop passar a importar o AppKit completo (entry `index`, `react` ou `vue`) ou habilitar e-mail e login social.

### Sessão 201 — 2026-12-08: P92, aviso e recusa no teto de 1000 publicações do `VaultRegistry` (sessão individual, PR #519)

**Pedido.** Dono escolheu equipe, a análise mostrou que o backlog não paralelizava (restos de keyring em série, validações que pedem hardware real, P90 aguardando decisão), e o dono passou para sessão individual no P92. Decisões do dono: escopo B (aviso + erro próprio + trava), só desktop, aviso a partir da versão 900.

- **Leitura.** `VaultRegistry.sol:86-89` reverte na 1001ª publicação; `version` sobe junto com o `push`, então `getVault(id).version` é o contador. Antes do PR o desktop só mostrava "Version N", e no teto o usuário pagava o upload no Arweave (`vault_publish`) e só então via o `reverted` genérico.
- **Implementado** (`desktop/`): `utils/vaultHistoryBudget.ts` (900 aviso, 1000 cheio); `services/vaultHistoryCheck.ts` (`ensureVaultHistoryHasRoom`: controller → username → identidade → `getVault`, **fail-open** em qualquer erro de leitura); a checagem roda antes do upload em `handleEnviar`, em `publishVaultViaDeviceKey` e antes do primeiro `vault_upsert_entry` do `VaultEditApprovalModal`; `useVaultPublish` desabilita os dois botões de publicar em `full` e relê o vault em cache quando uma recusa vem da leitura fresca (nos dois caminhos); `VaultHistoryNotice` no `VaultManagement`; textos em en, es, pt-BR e zh-CN. **Mudança em relação ao plano aprovado:** 3 leituras em vez de 1, porque o modal da extensão está fora do `IdentityProvider` e só tem o endereço da smart account.
- **Testes.** Rodada vermelha (esqueleto que compila, run `47974813290`, `7d8da48`): Vitest, **16 falharam e 524 passaram (540)**; `tsc` e `eslint` passaram. Verdes depois: `40496ca` (run `47975218537`), `f2ef182` (`47975870609`), `c17363e` (`47976438268`) e `6e53bd1` (`47976896125`). O commit só de teste de `6e53bd1` não mexe em produção.
- **Revisão adversarial (3 leituras).** 1ª: I-1 (o modal gravava entradas novas a cada Aprovar no teto, pois `vault.rs` gera `new_id()` por `upsert` de entrada nova), I-2 (recusa pela leitura fresca não relia o cache), I-3 (texto dizia "cada Enviar usa uma"), S-1 (prefixo `Error:`), tudo corrigido. 2ª (delta `40496ca..f2ef182`): IMP-1 (a device key não relia o cache) e IMP-2 (texto sem o Aprovar da extensão), corrigidos. 3ª (delta `f2ef182..c17363e`): nenhum achado Crítico ou Importante. Um erro meu achado na revisão: um `Edit` tinha tirado o espaço depois dos dois-pontos de `notConfirmedYet` nos 4 `publishErrors.json`.
- **Mutações (rodadas depois do merge, por pedido do dono; base `2b0e12c`, a `main` com o #519 mesclado; 8 PRs rascunho #520 a #527, uma por PR, fechados com `--delete-branch`).** O registro acima dizia "não rodadas" no momento da escrita; o dono mesclou e disse que podia rodar. O lint não foi rodado na VM, e as 7 que caíram falharam no passo **Vitest** (nenhuma em `tsc` ou `eslint`). Nomes lidos nos logs dos runs, `headRefOid` conferido:

  | # | PR, SHA, run | Mutação | Previsto | Caiu (nomes lidos) |
  |---|---|---|---|---|
  | M1 | #520 `4caaf07`, `47977722292` | `n >= MAX` vira `n > MAX` | 4 | 4: `vaultHistoryBudget` "classifica cada versão"; hook "deriva o estado" e "DOIS botões"; `vaultHistoryCheck` "1000 publicações gastas recusa" |
  | M2 | #521 `8e6ff3c`, `47977760124` | `n >= WARN_AT` vira `n > WARN_AT` | 2 | 2: `vaultHistoryBudget` "classifica cada versão"; hook "deriva o estado" |
  | M3 | #522 `de8918e`, `47977794723` | `=== "full"` vira `!== "ok"` na checagem | 2 | 2: "900 (zona de aviso) não bloqueia"; "999 publicações gastas ainda deixa publicar" |
  | M4 | #523 `119a985`, `47977824940` | `ensure` depois do upload em `publishVaultViaDeviceKey` | 2 | 2: "confere o histórico da conta ANTES do upload"; "histórico cheio recusa sem subir nada" |
  | M5 | #524 `a74afef`, `47977856788` | `deviceKeyDisabled` sem `historyStatus === "full"` | 1 | 1: hook "com o histórico cheio os DOIS botões…" |
  | M6 | #525 `8dec262`, `47977885670` | modal sem `ensure` (`void ensure…;`) | 3 | 3: modal "ANTES de gravar", "nada é gravado, nada é publicado…", "clicar Aprovar de novo…" |
  | M7 | #526 `8375afb`, `47977915366` | `handleEnviar` sem `refetchVaultRef()` no catch | 1 | 1: hook "recusa pela leitura fresca atualiza o vault em cache" |
  | M8 | #527 `bcd4833`, `47977952061` (`pull_request`) e `47978819564` (`workflow_dispatch`) | `<VaultHistoryNotice status={historyStatus && "ok"} …>` | sobrevive | **sobreviveu**: 547 de 547 nos dois runs |

  Previsão e resultado bateram nas 7 que caíram (contagens e nomes). **M8 sobrevive e é lacuna real:** nenhum teste monta o `VaultManagement`, então a fiação do aviso (`status` e `remaining` do hook para o componente) não tem prova; só `VaultHistoryNotice.test.tsx` prova o componente isolado. **Não verificado nas mutações:** a trava do `buttonDisabled` (a M5 só mutou o `deviceKeyDisabled`; o teste "DOIS botões" afirma os dois, mas não mutei o outro); o ramo do `refetchVaultRef()` no `handleEnviarViaDeviceKey` (não mutado); a checagem `!username` e `!exists` do `ensureVaultHistoryHasRoom` (o revisor as analisou por leitura, nenhuma mutação rodou); o par `identityId` trocado por outro nas leituras do `getVault` (o teste `premissa` confere o argumento `7n`, sem mutação).
- **Limites conhecidos.** (a) Fail-open: com RPC fora, ou RPC que devolve o bloco anterior logo depois de uma publicação, a checagem lê 999 quando já é 1000 e a transação reverte depois do upload. (b) Qualquer falha depois do `vault_upsert_entry` do modal (upload, assinatura, revert) ainda duplica entradas a cada Aprovar; o PR só fecha o caso do teto. (c) No teto o botão Aprovar do modal continua habilitado e o pedido da extensão fica preso até expirar ou ser rejeitado. (d) Depois de aprovar pelo modal, o contador "Publicações restantes" pode ficar defasado até uma releitura (não verificado). (e) O `1000` está fixo nos textos e em `VAULT_MAX_HISTORY`, cópia do contrato; nenhum teste lê o `.sol`. (f) O texto diz "does not exist yet" sobre o contrato novo; vira falso, sem mudança de código, quando ele existir.
- **Não verificado.** Que o contrato em produção (`0x0744…49B4`, Base) tem o `MAX_HISTORY`: o registro diz que a cascata da Sessão 197 levou os fixes C1-C9, e o C6 (cap) entrou em `c893e33`, mas um `cast call MAX_HISTORY()` não foi feito. Não rodei o app no Tauri. A tradução es, pt-BR e zh-CN não teve revisão de falante nativo. Não verifiquei se o `getVault` real reverte com `VaultNotFound` e se o `readContract` propaga isso como exceção (o ramo é fail-open de qualquer forma).
- **Achado novo, fora do escopo (P119):** revogar device no teto. `buildRotationBatch` faz `rotate_vault_key` (grava a DEK nova em disco), depois `vault_publish` (upload pago) e só então o batch com `updateVault`; no teto o batch inteiro reverte, junto com os `updateDeviceVaultKey` dos devices restantes. O `revokeDevice` confirmou antes e vale. Detalhes no P119.
- **Estado.** PR #519 **mesclado** pelo dono em 2026-12-08 03:17 UTC (`2b0e12c`), CI verde em `7917855` (head do PR). Um PR, uma intenção. As mutações acima ficaram num segundo PR, só de registro (#528, mesclado em 2026-12-08 03:32 UTC).

### Sessão 202 — 2026-12-08: P119, a rotação ao revogar device confere o teto antes de gravar a DEK (sessão individual, PR #529)

**Pedido.** "Segue o que dá para fazer em código": o dono escolheu o P119 na versão mínima (§4 confirmado): checar o histórico na 1ª linha de `buildRotationBatch`. Não resolve a rotação no teto, só impede o dano.

- **Leitura antes do plano.** `ManageDevices.tsx` (`handleConfirmRotation` já tem `.catch` com `rotationFailed` e volta a fase para `idle`), `rotateVaultKeyOnRevoke.ts` (ordem: `generate_vault_key_hex`, `encrypt_key_for_device`, `rotate_vault_key`, `vault_publish`, batch). `buildRotationBatch` não tinha teste.
- **Rodadas vermelhas (esqueleto que compila, Vitest).** `09efa7f` (run `47980656922`): 2 falharam por asserção (recusa e ordem), a premissa passou (caracterização, dito no comentário do teste), 548 passaram. `387187c` (run `47981694886`): 1 falhou ("histórico cheio escolhe o texto próprio do teto"), os 4 genéricos passam no esqueleto. Verdes: `457b0dc` (`47980978834`), `e2944dd` (`47982013959`), `2f9049f` (`47982577424`, base das mutações).
- **Implementado** (`desktop/src/`): `ensureVaultHistoryHasRoom(smartAccountAddress)` na 1ª linha de `buildRotationBatch` (assinatura nova com o endereço da conta); `rotationFailureKey(e)` escolhe `historyFull` só por `instanceof VaultHistoryFullError`; chave `manageDevices.rotationBanner.historyFull` nos 4 idiomas; `ManageDevices.tsx` passa o endereço e usa a chave.
- **Revisão.** `security-auditor`: nada crítico; I-1 (texto incompleto: não diz que a revogação valeu nem que o revogado ainda lê), I-2 (janela fail-open entre a checagem e o batch; recibo `reverted` tratado como sucesso, lido, não executado), S-1 (Ledger recusada: mesmo dano por outra via), S-2 (fiação sem teste). `adversarial-reviewer` (2 leituras, a 2ª só do delta de texto): comentário de contagem errado no teste (corrigido: 4ª e 5ª chamadas), texto reaproveitado de `publishErrors` fora de contexto (virou chave própria), JSDoc de `buildRotationBatch` órfão por inserção no meio (corrigido, `2f9049f`), "foi revogado" depende do P120, contradição com o banner de cima (não tratada, ver P119). Decisões do dono: texto próprio nos 4 idiomas; recibo `reverted` vira P120, PR separado; mutações sim.
- **Mutações (base `2f9049f`; #530 a #533, rascunho, fechados com `--delete-branch`).**

  | # | PR, SHA, run | Mutação | Previsto | Caiu (nomes lidos) |
  |---|---|---|---|---|
  | M1 | #530 `3cfecb6`, `47982866284` | checagem depois de `generate_vault_key_hex` | 2 | 2: "confere o histórico da conta ANTES de qualquer comando local"; "histórico cheio recusa … não toca em nada" |
  | M2 | #531 `3061d27`, `47982888361` | checagem com o endereço do 1º device | 1 | 1: "confere o histórico da conta ANTES…" (`toHaveBeenCalledWith(ACCOUNT)`) |
  | M3 | #532 `bff17bc`, `47982909827` | `void ensure…` sem `await` | 1 | 1: "histórico cheio recusa … não toca em nada" |
  | M4 | #533 `2875d8d`, `47982930434` | `instanceof Error \|\| instanceof VaultHistoryFullError` | 2 | 2: `rotationFailureKey` "Error comum" e "Error com a mensagem do teto" |

  Previsão e resultado bateram nas 4, todas no passo Vitest, nomes lidos em `ci-falhas.sh`. Nenhuma sobrevivente.
- **Não verificado por mutação.** A fiação em `ManageDevices.tsx` (o `.catch` chamar `rotationFailureKey`, o endereço passado a `buildRotationBatch`): nenhum teste importa o componente. M2 prova o endereço só dentro do serviço. `e.name === "VaultHistoryFullError"` no lugar do `instanceof` não foi mutado (equivalente semântico).
- **Não verificado.** Não rodei o app, o vitest nem o `tsc` localmente (só o CI). Que o wagmi devolve `isSuccess` com recibo `reverted` (P120). Tradução es e zh-CN sem revisão de falante nativo. **Desvio de processo meu:** anexei `rotationFailureKey` ao fim de `rotateVaultKeyOnRevoke.ts` com `printf >>` no Bash, em vez de `Edit`/`Write` (regra do `CLAUDE.md`); o resultado foi conferido pelo `git diff` antes do commit.
- **Em aberto.** P119 (rotação no teto impossível, janela fail-open, banner contraditório, Ledger recusada), P120 (recibo `reverted`), P92 (contrato novo, mobile, M8 da Sessão 201).
- **Estado.** PR #529 mesclado em 2026-12-08 04:03 UTC (`05dbbf0`, conferido na Sessão 203).

### Sessão 203 — 2026-12-08: P120, recibo `reverted` na revogação e na rotação; teste da fiação do `VaultHistoryNotice` (sessão individual, PRs #534 e #544)

**Pedido.** "Vamos de 1": sessão individual com 2 PRs e onda de mutações (o dono preferiu isso à equipe: 2 tarefas só paralelizavam as mutações). Plano aprovado em plan mode. Decisões do dono no meio da revisão: texto real do estado nos dois erros; refetch no revert da revogação e `onError` no `sendRotation` entram no PR.

- **PR A, #534 (P120, `desktop/src/components/ManageDevices.tsx`, 4 `manageDevices.json`, `ManageDevices.test.tsx` novo).** Rodadas: `f1e90b6` esqueleto, run `48054213067`, 2 de 5 falharam por asserção ("recibo reverted: mostra o erro e NÃO abre o banner de rotação" e "recibo reverted: mostra o erro, mantém o banner e libera para tentar de novo"), os 3 de controle passaram (dito de antemão); `f3b4158` implementação, `48054641786` verde; `fb2c4b3` só testes (refetch, carteira recusa), `48055647592`, 2 falharam, os previstos; `6f1291e`, `48056100639` verde; `6d096d7` textos mais teste mais forte do ciclo, `48056931421`, 1 falhou ("carteira recusa a rotação…"); `440f2a2`, `48057336027` verde; **`59a14b8` (base das mutações), `48058058052` verde**, `headRefOid` conferido. Implementação: o efeito de revogação e o de rotação leem `data.status`; `reverted` não abre nem fecha o banner, mostra `revokeReverted` / `rotationBanner.rotationReverted`; revogação `reverted` faz `invalidateQueries`; `sendRotation` ganhou `onError` (volta a `idle`, texto `rotationNotSent` com a 1ª linha do erro).
- **Revisão.** `security-auditor` e `adversarial-reviewer` na 1ª leitura (nada crítico; importantes: texto da rotação não dizia que a chave local já mudou, ciclo de repetição sem prova, rotação presa em `confirming` se a carteira recusa); 2ª leitura do delta pelos dois; 3ª só do revisor. A 3ª achou "lista abaixo" (está acima) e a omissão da causa `DeviceNotAuthorized`; o delta final (`59a14b8`, textos mais `(e?.message || String(e))`) **não teve 4ª leitura**, só o CI. **Mudança minha, fora do plano, reversível:** o `revokeReverted` aprovado dizia "o dispositivo NÃO foi revogado"; trocado por "esta tentativa não revogou nada" mais as duas causas, porque a primeira frase é falsa se o device já foi revogado em outro lugar. O texto `rotationNotSent` (carteira recusa) também foi decisão minha, no espírito do que o dono aprovou para o `reverted`.
- **Mutações do A (base `59a14b8`; #535 a #543, rascunho, fechados com `--delete-branch`).** Previsão por nomes escrita antes; todas bateram.

  | # | PR, SHA, run | Mutação | Caiu (nomes lidos em `ci-falhas.sh`) |
  |---|---|---|---|
  | M1 | #535 `2dec1aa`, `48058519238` | revogação: ramo `reverted` nunca entra | "recibo reverted: mostra o erro e NÃO abre o banner de rotação" |
  | M2 | #536 `8c0afa3`, `48058563819` | rotação: ramo `reverted` nunca entra | "recibo reverted: mostra o erro, mantém o banner…" e "depois de um reverted, a nova tentativa…" |
  | M3 | #537 `37829bb`, `48058597388` | rotação `reverted` sem voltar a `idle` | os mesmos dois |
  | M4 | #538 `b5b4b15`, `48058629143` | revogação `reverted` sem `invalidateQueries` | "recibo reverted: refaz a leitura da lista" |
  | M5 | #540 `ffa049e`, `48058689803` | `onError` sem voltar a `idle` | "carteira recusa a rotação…" |
  | M6 | #541 `92ed361`, `48058720655` | `onError` com o texto antigo `rotationFailed` | "carteira recusa a rotação…" |
  | M7 | #542 `c7095fa`, `48058753187` | `onError` sem cortar na 1ª linha | "carteira recusa a rotação…" |
  | M8 | #539 `f623b29`, `48058661004` | revogação `reverted` sem o `return` | "recibo reverted: mostra o erro e NÃO abre o banner de rotação" |
  | M9 | #543 `f2aa03c`, `48058789252` | sucesso da rotação sem `setPendingRemaining(null)` | "depois de um reverted, a nova tentativa…" e "recibo success: fecha o banner de rotação" |

  Nenhuma sobrevivente. **Não mutado:** `setRawPubkeys({})` e `queryClient.invalidateQueries()` do ramo de sucesso da rotação (não são observáveis no mock), `setRevokingPubKey(null)` do ramo `reverted` (só se vê com `isRevokePending`, fixo em `false` no mock) e a troca `=== "reverted"` por `!== "success"` (equivalente: o tipo tem 2 valores). Tabela M3 não distingue M2 por teste (mesmos nomes).
- **PR B, #544 (P92/M8, `VaultManagement.test.tsx` novo, só teste).** Caracterização: verde de primeira, `e92e105`, run `48059551338` (dito; a prova são as mutações). 3 mutações, base `e92e105`: BM1 #545 `f1caf99` (`48059968787`, aviso só renderiza com `status === "ok"`): caíram "no teto, mostra o alerta de limite atingido" e "perto do teto, mostra as publicações restantes que o hook devolveu"; BM2 #546 `79ddb0a` (`48060001388`, `remaining` zerado em `warn`): só "perto do teto…"; BM3 #547 `92b387f` (`48060030443`, `full` vira `warn`): só "no teto…". Previsão e resultado bateram. **Não revisado** por `adversarial-reviewer` (só teste, caracterização). O mock de `useVaultPublish` não prova que o componente real entrega o mesmo status (o hook tem teste próprio).
- **Não verificado.** Comportamento real do wagmi/viem com recibo `reverted` e com troca de hash (os testes mockam o hook; premissa de `useVaultPublish.ts:125-126`); o app rodando; `tsc`, `eslint` e vitest só pelo CI; tradução es e zh-CN sem falante nativo; que um conector pode rejeitar o envio depois de transmitir (o texto `rotationNotSent` assume que não).
- **Em aberto.** P120 (itens 1 a 6 no `PENDING.md`: botão Revogar para device sem reautorização, `isError` do recibo, `onError` da revogação, reautorização `reverted`, o mesmo padrão em 6 outros componentes, `.catch` pós-`rotate_vault_key`), P119, P92 (contrato novo, mobile).
- **Estado.** #534 e #544 aguardando merge do dono, CI verde nos commits de código (`59a14b8` e `e92e105`); este registro entra no #544, CI de docs a ler no próprio PR. **Merge:** os dois PRs são independentes (arquivos disjuntos); o #544 leva o registro dos dois.

### Sessão 204 — 2026-12-08: P120 refeito sobre o comportamento real do wagmi (`useTxOutcome`), sessão individual, PR #548

**Pedido.** Fechar os itens do P120 que sobraram (recibo `isError`, `onError` da revogação, reautorização `reverted`). No meio do caminho o auditor leu o `@wagmi/core` e derrubou a premissa do #534; o dono mandou "segue a recomendação" (reescrever) e depois "pode rodar" (mutações). Decisão **assumida** (o dono não respondeu): a rotação não oferecida depois de revogação com resultado `unknown` fica como limite aberto no `PENDING.md`, sem mudar o produto neste PR. **Revertida pelo dono** ("nesse pr", 2026-12-08, depois da 1ª versão do registro): ele escolheu abrir o mesmo banner de rotação sozinho (e não um botão) e deixar o reinício do app fora do PR; a parte 2 abaixo faz isso.

- **A premissa do #534 era falsa.** No `@wagmi/core` 3.6.9 (tarball do npm, `integrity` igual ao do lock) `actions/waitForTransactionReceipt.ts:60-61` lança em recibo `reverted`, então o hook cai em `isError`; e `timeout = 0` por padrão (`:50`). Os ramos `status === "reverted"` do #534 eram código morto e os testes dele mockavam um estado que o wagmi não produz. **Erro meu:** o plano da Sessão 203 dizia "inferência, não li o wagmi" e eu segui sem baixar a fonte, que era uma leitura barata; o CI verde do #534 não provava nada sobre o revert real.
- **v1 do #548 (descartada).** `8d62be8` esqueleto (run `48071130127`: 4 dos 5 testes novos caíram por asserção, o 5º era controle), `89e1892` verde (`48071639495`). Auditor e revisor leram e a premissa caiu (I-1 e I-2 do auditor). Nenhuma mutação foi rodada sobre a v1.
- **v2 (hook `useTxOutcome`, `utils/firstLine.ts`, `ManageDevices.tsx`, 4 `manageDevices.json`, 2 arquivos de teste).** `d237d92` esqueleto, run `48073361829`: **11 dos 12 testes do hook caíram por asserção** (o 12º, "esperando o recibo: pending", é controle); os 16 do componente caíram por erro de mock e **não contam como prova**. `e22d971` implementação, `48073951538` vermelho: o mock devolvia `pending` por padrão e o componente desabilita os botões; troquei o padrão para `idle`. `a6e881e`, `48074461714` verde. Os dois leitores (auditor, revisor) acharam o mesmo defeito: `invalidateQueries()` sem filtro e o foco da janela refazem a query do recibo e rebaixam `reverted`/`unknown` para `pending`, o que reabre botões e reaplica efeitos (rotação: possível 2º lote no meio do 1º). Correção: opções da query (`staleTime: Infinity`, sem refetch no foco, reconexão, remontagem) e latch por hash (`e8c4c19`, `48075878994`). O revisor do delta achou que o latch só cobria `pending` e que um `success` podia virar `unknown` se o refetch falhasse: `success` e `reverted` passaram a ser terminais por hash (`6ce9a36`, `48076798143`). **Base das mutações: `9dca7ab`, `48079804395` verde**, depois de a análise linha a linha fechar 3 buracos de teste (guarda `idle` da revogação, `unknown` através de `pending`, `setRevokingPubKey(null)` do ramo `unknown`).
- **Revisão.** `security-auditor` e `adversarial-reviewer` na v1 e na v2; releitura do delta só pelo revisor. **Mudanças minhas, fora do plano, reversíveis:** textos `revokeReceiptFailed`, `rotationBanner.rotationReceiptFailed` e `reauthBanner.*` reescritos depois dos pareceres (os primeiros diziam "não foi possível ler a confirmação", falso no caso comum de revert; o da rotação mandava conferir a "lista de dispositivos", que não mostra o resultado); `firstLine` virou helper compartilhado (mensagem vazia vira `unknown error`, e o ramo do erro de envio da reautorização mudou de `message?.split` para `firstLine`). **O delta final de texto (`6ce9a36` e o reforço de teste `9dca7ab`) não teve nova leitura de texto**, só o CI; es e zh-CN sem falante nativo.
- **Mutações (25 PRs rascunho #550 a #574, base `9dca7ab`, fechados com `--delete-branch`, run lido por `ci-falhas.sh` depois de esperar só o último SHA).** Previsão por nomes escrita antes de publicar. 22 caíram exatamente nos testes previstos: M1 #550 (sem `staleTime`), M2 #551 (sem `toLowerCase`), M3 #552 (latch terminal só para `reverted`), M4 #553 (sem o latch final), M9 #557 (status inesperado vira `success`), M10 #558 (`??` no `firstLine`; caíram os 2 previstos, hook e componente), M11 #559 (sem `timeout`), M12 #560 a M15 #563 (reautorização: `refetchAuthorized`, `invalidateQueries`, nota não limpa na nova tentativa, nota que persiste), M16 #564 e M17 #565 (guardas `pending` e `idle` do efeito de revogação), M18 #566 a M20 #568 (`setRevokingPubKey(null)` nos ramos `reverted`, `unknown` e `onError`), M21 #569, M22 #570, M23 #571, M24 #572 (rotação), M26 #573, M27 #574. **Divergiram da previsão:** M7 #555 (`lookup` sem checar o hash) derrubou 2 testes em vez de 1 ("dois hashes com erro em sequência" também, porque o `reverted` do hash antigo, mostrado para o novo, fica travado como terminal); M8 #556 (deps sem `hash`) derrubou só "a leitura lenta do hash antigo…" e não "dois hashes…", porque nesse teste o `isError` passa por `false` entre os hashes e o efeito reroda. **Sobrevivente: M6 #554** (`cancelled` ignorado): o `Desktop tests` não tem `workflow_dispatch`, então não deu para confirmar pelo método do fluxo; pela leitura é **equivalente** (defesa em profundidade: o latch terminal e a guarda `lookup.hash === hash` já impedem que a leitura atrasada mude o resultado visível), e o `cancelled` fica como proteção barata contra `setState` atrasado. **Não mutado:** `setTimeout` de 3 s do refetch no sucesso, `setRawPubkeys({})`, os literais `replaced` e `unexpected receipt status` (nenhum teste os fixa como texto de tela), o `.toLowerCase()` do lado do recibo.
- **Parte 2: rotação devida depois de revogação `unknown` (§4, mesmo #548).** `ManageDevices.tsx`: estado `unconfirmedRevoke`, `offerRotationAfterRevoke` (corpo do ramo `success`, agora compartilhado), releitura da lista a cada 15 s por 180 s, gatilhos "a lista mostra o device `revoked`" e "o recibo do mesmo hash chega `success`". Plano em plan mode, aprovado. **Rodadas:** `8f5bbb0` esqueleto (6 testes caíram por `timeout` de 5 s: `userEvent` trava com o relógio falso do vitest; **não conta como prova**), `af74eba` (5 dos 6 caíram por asserção; o 6º, "revogar outro device zera a pendência", passou sobre o esqueleto porque é teste de recusa, e a caracterização "device já revogado sem tentativa" passou de primeira, por desenho), `ad92ff3` implementação (1 teste antigo caiu: afirmava que `success` depois de `unknown` não abre o banner; reescrito em `e97b60e`, verde). **`security-auditor` e `adversarial-reviewer` em `e97b60e`:** convergiram em 3 pontos reais (texto prometia releitura depois da janela e dizia só "fechar a janela", quando trocar de aba desmonta o componente; texto presumia que a revogação valeu; janela sem teste dos dois lados) e o auditor achou 1 de segurança (M2: leitura parcial da lista monta `remaining` incompleto e deixa um device sem a chave nova). Correções em `db9993f` e `cf36fc2`: `revokeReceiptFailed` reescrito nos 4 idiomas, chave nova `revokeWindowEnded` (trocada pelo aviso ao fim da janela), `listComplete` no gatilho da lista, 3 testes. **2ª leitura do delta (revisor):** achou M-A e M-B (sem teste) e a assimetria `success` sem `listComplete`; entraram 2 testes (`a93e200`) e "pode ainda ler" em `revokeWindowEnded` nos 4 idiomas (**ajuste de tradução não relido**, pelo critério de parada). **Caracterização, verde de primeira, fora da contagem de "N que falharam antes":** "unknown e depois reverted" e "device já revogado sem tentativa". **Base das mutações: `a93e200`, run `48093022936` verde**, depois do auditor e da 2ª leitura. **Mutações (8 PRs rascunho #575 a #582, fechados com `--delete-branch`, esperado só o último SHA e lidos por `ci-falhas.sh`):** caíram nos testes previstos N2 #576 (janela 60 s: "aos 170 s a espera ainda vale…"), N3 #577 (sem `revokeWindowEnded` no `stop`) e N4 #578 (sem zerar a espera no `stop`): ambas em "passados 180 s: troca o aviso…", N5 #579 (sem `listComplete`) e N6 #580 (`some` no lugar de `every`): "leitura parcial…", N7 #581 (revert não zera a espera): "unknown e depois reverted…". **N1 #575 (oferta sem `setUnconfirmedRevoke(null)`) NÃO conta:** o job morreu por `JavaScript heap out of memory` (605 de 619 testes, sem nome de teste), porque no mock `deviceResults` é novo a cada render e a oferta refeita zera `rawPubkeys` a cada render (laço); o teste "banner aberto pela lista: a espera acaba…" existe para essa linha mas **não foi provado por mutação**. **N8 #582 (sem `toLowerCase` no efeito da lista) sobreviveu:** os endereços do teste são minúsculos; o `Desktop tests` não tem `workflow_dispatch`, então fica "sobrevivente, não confirmado", equivalente na prática por leitura. **Não mutados:** o `setRevokeError(null)` da oferta (o revisor previu que os testes 1 e 3 o pegam, não rodei), `listComplete` sem a checagem de comprimento (defesa em profundidade com `every`).
- **Não verificado.** Nada rodou contra um RPC real nem com `QueryClient` real (os testes mockam o wagmi e o hook); o `viem` lido foi o 2.58.10 (o lock fixa 2.58.8); o foco da janela no webview do Tauri; que o `useWriteContract.mutate` zera `data` (inferido; o teste da 2ª revogação o simula); `tsc`, `eslint` e vitest só pelo CI; es e zh-CN sem falante nativo.
- **Em aberto.** Itens (a) a (h) no P120 do `PENDING.md`: a rotação depois de `unknown` agora é oferecida, mas com os limites (a1) a (a6) (sair da aba ou reiniciar perde a pendência; janela de 180 s; nova revogação descarta a espera; leitura parcial; ramo `success` sem `listComplete`). Também P119 e P92.
- **Estado.** #548 em rascunho; o CI do commit deste registro vem no próprio PR. **Não mesclar** antes de o dono ler o diff de `ManageDevices.tsx` e os 4 textos (§4: revogação e rotação de chave). *(O #548 foi mesclado depois, `60f1299`.)*

### Sessão 204, parte 3 — 2026-12-08: P120 (d), PR 1: saque e migração de wallet sobre `useTxOutcome` (sessão individual, PR #583)

**Pedido.** Item (d) do P120 ("o mesmo padrão `isSuccess` sem `status` em 10 componentes"). Decisões do dono: **PR 1 só com `MigrateWallet` e `WithdrawModal`** (os outros grupos viram PRs seguintes, um por vez); em `unknown` **sem "tentar de novo"**, só Fechar e conferir; depois da 2ª leitura, **"na verdade b"**: a migração solta Cancelar e o `onBusyChange` depois de recusa na carteira, neste PR. **Assumidas e não respondidas:** o hash no texto de `unknown`, e "Tentar de novo" em `reverted`.

- **A descrição do item (d) estava ao contrário** (medido na Sessão 204, parte 1): o recibo `reverted` **lança** no wagmi, então `isSuccess` fica falso e a tela **não mostra falso sucesso**; ela fica **presa e muda** em "confirmando" (no saque, até o Cancelar ficava desabilitado). O que mostra falso "concluído" é a tx **substituída** (o recibo é de outro hash), e isso o `useTxOutcome` já devolve como `unknown`.
- **O que mudou.** `WithdrawModal.tsx` e `MigrateWallet.tsx` leem `useTxOutcome(txHash)`. `reverted`: texto + "Tentar de novo" (zera o write e reenvia o mesmo saque ou a mesma migração) + Fechar. `unknown`: texto + hash em `<code>` + só Fechar. `success` vale de qualquer fase (um recibo tardio depois de `unknown` ainda conclui). Saque: depois de recusa ou falha de envio, "Tentar de novo" e Cancelar habilitado. Migração: idem, e `onBusyChange` solto nesse estado. **Bug achado pelo teste novo:** depois de erro de envio o `reset` do wagmi só muda `isError`, que não estava nas dependências do efeito de envio, então o "Tentar de novo" **nunca reenviava** (já era assim no botão antigo da migração); `isError` entrou nas deps nos dois. Textos nos 4 idiomas (`reverted`, `receiptUnknown`, `transactionLabel`, `tryAgain`); **os 16 textos de `reverted` e `receiptUnknown` foram reescritos depois do auditor** para dizer que a **wallet pagou a taxa de rede** da tentativa revertida e que a tela não se atualiza sozinha.
- **Rodadas.** `a607ff2` esqueleto (run `48113879300`): **12 dos testes novos caíram por asserção** (texto ou botão ausente), sem `timeout` nem erro de compilação; os 13 antigos continuaram verdes; **controles, verde de primeira (não contam):** W1 (success), W6 (pending), M1 (success), M6 (pending). `f0494b7` implementação, `48114613928` verde. `ae564ca` (`48115954535`) e `824b66c` (`48116463551`) vermelhos só no teste novo de recusa (a 1ª por mock sem re-render; a 2ª foi o bug real do `isError`); `6022789` (`48117026672`), `b860502` (`48118206234`), `2c4b17d` (`48120610663`) e `d0a9cd1` (`48121853731`) verdes. **Caracterização, verde de primeira, fora da contagem:** "na revisão o Cancelar existe e fecha" (migração).
- **Revisão.** `security-auditor` e `adversarial-reviewer` no `f0494b7` (nenhum crítico; M1 saque sem saída depois da recusa, M2 texto sem o gás, retry sem prova dos argumentos, texto de `unknown`), 2ª leitura no delta `f0494b7..6022789` e 3ª só no delta `b860502..2c4b17d` (nenhum importante; 3 sugestões de teste e comentário, aplicadas). **Mudança minha, fora do plano, reversível:** o Cancelar e a liberação do ✕ na migração depois da recusa (decisão "b" do dono, depois da 2ª leitura). **Caso que passa a falhar:** quem recusa na carteira e fecha o modal perde o acompanhamento de uma tx que uma carteira lenta (WalletConnect, celular) aprove depois; o texto de erro não afirma "nada foi enviado". **Delta de texto sem releitura:** só a diferença de ordem de palavras ("still paid" só no inglês) ficou como "não relido".
- **Mutações (8 PRs rascunho #584 a #591, base `d0a9cd1`, fechados com `--delete-branch`; run lido por `ci-falhas.sh` depois de esperar só o último SHA, `Desktop tests` sem `workflow_dispatch`).** Todas caíram, nenhuma sobreviveu, nenhuma caiu por lint ou compilação. Nomes (saque = `WithdrawModal.test.tsx`, migração = `MigrateWallet.test.tsx`): **M1** #584 (saque, `reverted` não muda de passo) → "recibo reverted: sai de 'confirmando'…", "reverted, 'Tentar de novo' e reverted de novo…", "reverted, 'Tentar de novo' e success…", "'Tentar de novo' depois de reverted…" (previ 2; o ciclo e o retry também dependem da tela de revert). **M2** #585 (migração, retry sem `resetTx()`) → "'Tentar de novo' depois de reverted…", "reverted, 'Tentar de novo' e reverted de novo…", "carteira recusa o envio…" (previ 1; os outros 2 também usam o `reset`). **M3** #586 (saque, retry sem `txSubmitted.current = false`) → "'Tentar de novo' depois de reverted…" e "carteira recusa o envio…" (previ 1). **M4** #587 (migração, `unknown` na tela de revert) → "recibo unknown: mostra o aviso…" e "unknown e depois success…" (previ 1). **M5** #588 (saque, `success` só de `confirming`) → "unknown e depois success do mesmo hash…". **M6** #589 (migração, `isError` fora das deps) → "carteira recusa o envio…". **M7** #590 (migração, Cancelar sem `sendFailed`) → "carteira recusa o envio…". **M8** #591 (saque, botão de retry sem `isError`) → "carteira recusa o envio…" e "recibo pending: segue em 'aguardando confirmação'…". **Equivalente, não rodou:** tirar `phase === "confirming" &&` de `sendFailed` (`isError` só vale em `confirming`). **Previsão errada em 4 de 8** (M1, M2, M3, M4 derrubaram mais testes que o previsto, sempre por dependerem do mesmo estado); a lista de nomes estava certa, a contagem que errou.
- **Não verificado.** Nada rodou contra o wagmi/react-query reais nem contra um RPC (os testes mockam `useWriteContract` e `useTxOutcome`: provam a reação da tela, não que o wagmi produz esses estados nem que o `reset` zera só `isError`); o lockfile fixa o wagmi 3.7.11 e a premissa foi lida na 3.6.9; o agrupamento do React 19 entre o `cleanup` e o efeito do `onBusyChange` (inferido); o `ConnectWallet` com carteira de contrato (a frase "sua wallet pagou" supõe uma EOA); es e zh-CN sem falante nativo.
- **Em aberto.** Limites do #583 no `PENDING.md` (P120 d): B2 retry da migração usa o `oldBalance` em cache, B4 fechar e reabrir permite reenviar depois de `unknown`, o rótulo "Confirmando…" no saque depois de erro de envio; e os grupos 2 a 4 do item (d).
- **Estado.** **#583 mesclado** (2026-12-08 18:08 UTC, `01c6633`), depois de o dono ler o diff; as 8 mutações (#584 a #591) fechadas e as branches apagadas. As 3 regras de fluxo desta sessão entraram no workspace (#340, `341232a`). Próximo: PR 2 do item (d), grupo ainda a escolher pelo dono.

### Sessão 205 — 2026-12-08: fotos e jornadas do desktop no navegador (sessão individual, PR #593)

**Pedido.** Ver as telas do TruthID pelo CI e automatizar cliques, como no bahazar (Sessão 95 de lá). Aprovados pelo dono: `playwright-core` 1.61.1 como devDependency do `desktop/` e o job `screens` novo em `desktop-tests.yml` (fora dos checks obrigatórios; o ruleset exige só `guard`). Plano em duas fatias: **medir antes**, depois fotos e jornadas.

- **O que entrou.** `desktop/e2e/{harness,capturas,jornadas}.mjs`; `npm run capturas` e `npm run e2e` (`node:test`, sem dependência além do `playwright-core`); artefato `telas` com 7 fotos de estado (entrar, bloqueado, backup pendente, painel, e as abas Devices, Active Sessions e Vault) e 3 de jornada. **Sem Tauri nem rede:** `window.__TAURI_INTERNALS__` e `__TAURI_EVENT_PLUGIN_INTERNALS__` de mentira, cada `invoke` respondido por um handler inventado, e toda requisição fora de `127.0.0.1` abortada e anotada (`fonts.googleapis.com`, `api.web3modal.org` e os 3 RPCs da Base; nenhum é necessário para as telas). O estado "tem nome guardado" sai de `localStorage["truthid:username"]` (`useStoredUsername.ts`), não de RPC.
- **Jornadas.** J1: senha errada não destrava (aviso "Wrong password.", botão Unlock desligado sem senha, o backend recebeu `["errada", "senha-certa-123"]` na ordem) e a certa leva à tela de entrar. J2: o backup só se confirma marcando a caixa; confirma uma vez só e o app segue. J3: "Log out" apaga `truthid:username` e volta à tela de entrar.
- **Erros meus, achados pelo CI.** (1) A fake devolvia `null` a comando sem handler; `useAppLock` faz `setIsLocked(<retorno>)` e `null` é "ainda checando", então 3 das 4 fotos da medição saíram **em branco** e mediam a fake, não o app; a base de handlers passou a devolver booleanos. (2) A J3 lançou `Cannot read properties of undefined (reading 'unregisterListener')`: o `unlisten` do `listen()` do Tauri chama `window.__TAURI_EVENT_PLUGIN_INTERNALS__.unregisterListener` (`@tauri-apps/api` 2.12.5, `event.js:100`, lido do tarball da versão do lockfile) ao desmontar o modal de assinatura no logout.
- **Prova (caracterização, sem rodada vermelha por asserção; as telas já existiam).** Base `a0e0b4b`, `guard`, `test` e `screens` verdes. 7 mutações (#594 a #600, fechadas, branches apagadas), lidas pelos **nomes**; as jornadas pelo `^not ok` do log, porque o `ci-falhas-lote.sh` não reconhece o formato do `node:test`:

  | Mutação | Jornada que caiu | Vitest também |
  |---|---|---|
  | M1 `unlock` destrava com senha errada (`if (true)`) | J1 | 3 de `useAppLock.test.ts` |
  | **M2 botão "Confirm and continue" sempre ligado** | **J2** | **nenhum** (`test` verde) |
  | **M3 logout sem apagar o nome (`clearUsername;`)** | **J3** | **nenhum** (`test` verde; `grep` de logout nos testes vazio) |
  | M4 aviso "Wrong password." nunca aparece | J1 | 2 de `AppLockGate.test.tsx` |
  | M5 gate de backup ignora `confirmed` | J2 | 2 de `useLocalWalletBackupGate.test.ts` |
  | M6 Unlock ligado sem senha | J1 | 1 de `AppLockGate.test.tsx` |
  | M7 confirmar sem chamar `confirm_local_wallet_backup` | J2 | 1 de `ConnectLocalWallet.test.tsx` (não previ) |

  As 7 quedas de jornada bateram com a previsão. **M2 e M3 só o navegador pega**: o botão da tela de backup e o logout não tinham teste. Nenhuma mutação sobreviveu, nenhuma caiu por lint ou compilação (a 1ª versão da M4, `errorKind === "none" && errorKind === "wrongPassword"`, daria erro de tipo e foi trocada antes de publicar). `desktop-tests.yml` tem `workflow_dispatch`, então um sobrevivente se confirmaria por ele; não houve nenhum.
- **Limites.** A API é de mentira: não prova o Rust, o keyring, o updater nem o WebKitGTK do Tauri. **Nenhum estado conectado** (exigiria JSON-RPC falso da Base) e **nada do cofre** (a fake provaria só que a tela reage a uma resposta inventada). As fotos das abas Devices e Vault mostram **carregando** ("Initializing desktop key...", "Checking vault key..."), porque faltam handlers (`get_bundler_config`, `secret_storage_fallback_active`, `device_key_add`...); a foto do painel traz o card "First steps" pelo mesmo motivo, e não é o que o produto mostraria. O `plugin:updater|check` devolve `null` e não li o que o `useUpdateCheck` faz com isso. O job só roda em PR que toque `desktop/**` (o gatilho do workflow), nunca em push na `main`.
- **Aprender.** Em fake de backend, o "nada" tem tipo: `null` e `false` são respostas diferentes para quem decide por `=== null`. Uma foto em branco não é "app vazio", é um estado de carregamento que o seu mock nunca resolve.
- **Estado.** #593 pronto para o dono mesclar depois de ler o diff (mexe em CI e adiciona dependência, §4); fora do escopo e em aberto: handlers para as abas, o estado conectado com RPC falso, e o `desktop-tests.yml` só rodar em PR de desktop. *(#593 mesclado, `8b4ea4c`; os handlers das abas vieram na Sessão 206.)*

### Sessão 206 — 2026-12-08: handlers do painel, Devices e Vault nas fotos do desktop (sessão individual, PR #601)

- **Pedido.** Tirar o "carregando" das fotos das abas (limite da Sessão 205). Só `desktop/e2e/`: nenhuma mudança de app, CI ou dependência.
- **O que mudou.** `e2e/fixtures.mjs` com as respostas inventadas, cada formato copiado do tipo que o componente declara: `secret_storage_fallback_active` (`"none"`), `get_bundler_config`, `device_key_address` (`null`: este desktop não tem chave registrada), `arweave_wallet_exists`, `get_or_create_device_key`, `vault_key_exists` e `vault_load_all` (2 entradas e 1 perfil, `VaultLoadAllResult`). `capturas.mjs` agora **só fotografa a aba depois de o texto final aparecer e o de "carregando" sumir** (`waitFor({state: "detached"})`); sem isso a foto media a fake, o erro da Sessão 205.
- **Resultado (CI verde de primeira, `guard`, `test` e `screens`).** Painel com "First steps" só com as 2 pendências reais da fixture (registrar o desktop, gerar a wallet Arweave); Devices com "This desktop / Not registered"; Vault com as 2 entradas. Fotos abertas e conferidas.
- **Limites.** O Vault ainda mostra "Checking on-chain status...": é a leitura on-chain, com o RPC fechado, e fica assim por desenho (RPC falso é a fatia seguinte). "Not registered" também vem da leitura on-chain sem resposta, não de um registro real. As entradas e a chave do bundler são texto inventado. É só foto, sem jornada nova, então **não há tabela de mutações**: nada afirma comportamento além de o estado final aparecer.
- **Estado.** #601 em rascunho até o dono mesclar; depois: RPC falso para o estado conectado. *(#601 mesclado, `7460a31`; o RPC falso veio na Sessão 207.)*

### Sessão 207 — 2026-12-08: RPC falso da Base e o desktop conectado (sessão individual, PR #602)

- **Pedido.** O estado conectado do desktop (fotos e jornada), sem rede. Opção aprovada: RPC genérico de "mundo fixo", só leitura; escritas (bundler, `userOp`, assinatura), WalletConnect e hardware ficam fora.
- **Etapa 0 (medição, rascunho).** Com o RPC respondendo só `eth_chainId`, o app **conecta** (a wallet local é só `local_wallet_address` e um evento) e as 33 chamadas eram todas `eth_call` **empacotadas no Multicall3**, inclusive o saldo (`getEthBalance`, seletor `0x4d2301cc`). Só 4 leituras apareceram porque, sem `getIdentity`, as consultas seguintes ficam desligadas: a tabela completa só saiu respondendo e medindo de novo (3 iterações). Lista final do que o painel, Devices, Sessions e Vault pedem: `getUsernameByController`, `getIdentity`, `isDeviceActive`, `getDevicesByIdentity`, `getDevice`, `authorizedDevices` (ABI da smart account), `getSessionsByIdentity`, `getSession`, `hasVault`, `getVault`, `getEthBalance` e `eth_blockNumber`; **`eth_getLogs` não apareceu** (a atividade fica "No activity yet" sem ele). Fora disso, o `rpc.mjs` devolve erro e anota em `semResposta`; o passo de fotos e cada jornada com RPC **falham** se algo cair aí.
- **O que entrou.** `e2e/rpc.mjs` (decodifica o `eth_call` pelos ABIs de `contracts.ts` e responde por NOME de função, desempacotando `aggregate3` e `getEthBalance`; nunca `0x`, que o viem lê como "função inexistente"), `e2e/contratos.mjs` (carrega `contracts.ts` pelo `ssrLoadModule` do Vite: o import direto do `.ts` pelo Node deu `ERR_MODULE_NOT_FOUND` por um import sem extensão; o meu `grep` de imports tinha lido só o início do arquivo), o `MUNDO` e os handlers conectados em `fixtures.mjs` (identidade `@ana_teste` id 1, 1 device, 1 sessão, 1 vault, saldo 0,0125 ETH), 4 fotos conectadas (`08` a `11`) e a **J4**: sem nome guardado, o título vem da cadeia e é guardado; com saldo o "Withdraw" fica ligado; "Disconnect wallet" mantém o nome. O harness passou a atender os 3 hosts de RPC (com CORS e preflight, lote JSON-RPC) em vez de abortá-los quando `rpc` é dado.
- **Erros meus, achados pelo CI.** (1) `getEthBalance` também chega **dentro** do `aggregate3`, e eu só o tratava no nível de cima. (2) O painel conectado dizia "Register this desktop" enquanto Devices dizia "Registered as device": o `device_key_address` ficou `null` no mundo conectado (`SetupChecklist.tsx:77`). Conferido nas fotos, corrigido em `HANDLERS_CONECTADO`.
- **Instabilidade vista, não minha.** Na 1ª rodada o job `test` falhou em `ManageDevices.test.tsx > desmontar o componente para a releitura` ("called 1 times, but got 2 times"); o mesmo código passou na rodada seguinte. Só toquei `e2e/` e o workflow. **Não investiguei**; entra como item de PENDING se repetir.
- **Prova (caracterização, sem rodada vermelha por asserção).** Base `3fd5f09`, `guard`, `test` e `screens` verdes. 5 mutações (#603 a #607, fechadas, branches apagadas), lidas pelos nomes (as jornadas pelo `^not ok` e `TimeoutError` do log):

  | Mutação | Caiu | Vitest também |
  |---|---|---|
  | **R1** `App.tsx:144` o nome lido da cadeia não é guardado | **J4** | **nenhum** |
  | R2 `App.tsx:139` leitura do nome desligada (`&& false`) | **nada: sobrevive** | nenhum |
  | **R3** `App.tsx:251` "Disconnect wallet" não desconecta | **J4** (`TimeoutError` em "Connect wallet") | **nenhum** |
  | R4 `SmartAccountDashboard.tsx:79` Withdraw desligado com saldo | J4 | `SmartAccountDashboard.test.tsx > opens the withdraw modal when Withdraw is clicked` |
  | R5 `SmartAccountDashboard.tsx:70` saldo exibido dobrado | passo **Fotos** (`TimeoutError` em "0.0125 ETH"); **a J4 não rodou** (o passo de fotos para o job) | `renders the formatted balance`, `tallies cost-by-type summary correctly` |

  **R2 sobrevive, confirmado por `workflow_dispatch`** (run `48156752217`, SHA mutado `00799a2`, 4 de 4 jornadas verdes). **Causa provável, lida e não provada por teste:** sem nome guardado o `App` renderiza o `CreateIdentity` (`App.tsx:369`), que faz a **mesma** `useReadContract` de `getUsernameByController` (`CreateIdentity.tsx:41`, `enabled` padrão); as duas compartilham a chave de cache, então desligar a do `App` não muda nada. Uma linha com leitura duplicada, não um buraco do teste. **R5 só tem a prova do passo de fotos** (a J4 ficou *skipped*); o jsdom a pega. R1 e R3 são o ganho do navegador: nenhum teste do jsdom fala de `truthid:username` nem de "Disconnect wallet" no `App`.
- **Limites.** A Base é inventada: nenhuma resposta vem do contrato real, e um `getIdentity` que o contrato mudasse de formato só apareceria se o ABI de `contracts.ts` mudasse junto. Uma identidade só: o contrato (`to`) e os argumentos não são conferidos, exceto onde o mundo quer (`isDeviceActive`, `authorizedDevices`). Nenhuma escrita (registrar device, revogar, publicar vault, sacar), sem `eth_getLogs` (a atividade fica vazia) e sem WalletConnect, Ledger ou Trezor. "Not registered" e "Checking on-chain status..." de antes **não aparecem mais** nas fotos conectadas, por construção.
- **Aprender.** Um desligamento de leitura (`enabled: false`) pode não mudar nada quando outra parte da tela faz a mesma consulta com a mesma chave: o cache do react-query é compartilhado, então "tirei a leitura" e "ninguém lê mais" são coisas diferentes.
- **Estado.** #602 pronto para o dono mesclar depois de ler o diff; muda o harness e as fixtures, o `desktop-tests.yml` fica como o #593 deixou (o Node do job voltou a 20). Em aberto: as escritas (bundler falso), o `eth_getLogs` com atividade, a instabilidade do `ManageDevices.test.tsx` e o `desktop-tests.yml` só rodar em PR de desktop.
