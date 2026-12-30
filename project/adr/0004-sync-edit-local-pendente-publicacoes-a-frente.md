# 0004: Sincronização não sobrescreve em silêncio edição local com publicações à frente (P169)

**Data:** 2026-12-29
**Estado:** implementada no #1705 (Sessão 367, 2026-12-30); ver "Implementação" no fim.

## Contexto
No celular, dois contadores governam o `VaultSyncService.sync` (`mobile/lib/services/vault_sync_service.dart`):
- `ref.version` (`VaultRef.version`): contador de **publicações** on-chain, incrementado a cada publicação no `VaultRegistry`;
- `localVersion` (`VaultRepository.currentVersion()` / `data.version` no `vault.enc`): contador de **edições** do vault deste aparelho, incrementado a cada edição, publicada ou não.

Os dois não são comparáveis, como já anotava o código (`vault_sync_service.dart:163-168`). `pendingChanges()` (`vault_repository.dart:1151-1190`) conta mudanças reais contra o último snapshot publicado; `lastSyncedChainVersion()` (`:1137-1146`) guarda a última `ref.version` que este device puxou.

Ponto aberto do P169: quando há pendência local (`pending > 0`, device com escrita) e o contador de publicações está à frente do de edições (`ref.version > localVersion`), `chainAhead` é `false` (exige `pending == 0 || readOnly`) e a condição `ref.version <= localVersion && !chainAhead` também é falsa; o fluxo segue para o download e a aplicação da chain por cima do cache local. Antes, ele guarda uma cópia em `vault.enc.before-sync` (`keepCopyOfLocalVault`, `vault_repository.dart:730-737`), mas nenhuma tela lê essa cópia e a próxima troca a sobrescreve. Resultado: a edição local pendente some sem aviso; o app mostra o cofre do outro aparelho como se tivesse sincronizado.

Há também a exceção do device somente leitura (`readOnly`, P105): um device somente leitura com pendência (que ele não pode publicar) continua puxando a chain. O item do PENDING registra ainda que, com pendência e contadores empatados, somente leitura não baixa aquela publicação. A decisão abaixo fala de edição local pendente sem distinguir; o plano de implementação precisa confirmar o que fazer com o device somente leitura e com o aviso nesse caso.

## Decisão
Decisão do dono em 2026-12-29 (Sessão 364):

1. Quando o contador de publicações estiver à frente de uma edição local pendente, **não sobrescrever em silêncio**: a sincronização **preserva a edição local** (o `vault.enc` deste aparelho continua com a edição) e **avisa**.
2. A publicação que está na chain não substitui a edição local nesse caso enquanto o conflito não for resolvido; a cópia `vault.enc.before-sync` deixa de ser o único lugar onde a edição sobrevive e não é a resposta ao usuário.
3. O aviso precisa aparecer para a pessoa e dizer que há uma edição local preservada e uma publicação mais nova que não foi aplicada. O texto, o lugar na tela (a definir no plano) e o caminho para resolver (por exemplo publicar a edição local ou descartá-la conscientemente) são decisão do plano de implementação, em todos os idiomas suportados.
4. A implementação é mudança de cofre §4: exige plano, reprodução em teste que falha antes (contador de publicações à frente + pendência local > 0), revisão do `security-auditor` e do `adversarial-reviewer`, mutações e validação no contêiner do celular.

## Alternativas descartadas
- **Manter o comportamento atual (chain por cima, só com `vault.enc.before-sync`):** descartado. Perde a edição local sem aviso; a cópia não é lida por tela nenhuma e some na próxima troca.
- **Preservar a edição local sem avisar (bloquear a aplicação da chain em silêncio):** descartado. A pessoa acharia que sincronizou e continuaria vendo dados velhos sem saber por quê; a decisão pede aviso.
- **Mesclar as duas versões automaticamente:** fora desta decisão. Não há merge por entrada no celular hoje e ele pode criar conflitos de campo; preservar a edição local e avisar é o caminho mínimo que não perde dado.

## Consequências
- A edição local pendente deixa de ser perdida em silêncio pelo caminho em que a chain está à frente; o usuário fica sabendo do conflito e decide com o texto da tela.
- Enquanto o conflito não for resolvido, o aparelho não recebe a publicação do outro aparelho; isso é visível no aviso e precisa de teste que fixe o estado (a chain não é aplicada enquanto houver edição local pendente no conflito).
- O caso do device somente leitura com pendência (P105) e o empate de contadores continuam como estão no PENDING até o plano definir se a decisão os alcança; não mudam por este ADR.
- Implementação no P169 (`project/PENDING.md`) e no #1705 (Sessão 367); ver abaixo.

## Implementação (Sessão 367, #1705, 2026-12-30)

- **Critério e efeito:** `VaultSyncService.sync` devolve `_syncedFromCache(ref, localConflict: true)` quando `pending > 0 && !readOnly && ref.version > localVersion` — sem `fetch`, sem trocar `vault.enc`, sem `keepCopyOfLocalVault`/`before-sync`, sem `markPublished`/`setLastSyncedChainVersion`. `VaultSyncOutcome.localConflict` (padrão `false`) carrega o sinal.
- **Somente leitura (P105):** continua puxando a chain (guarda `readOnly`, com teste próprio para `ref.version > localVersion`); empate de contadores segue como estava, como este ADR previa.
- **Aviso:** banner na `VaultScreen` (`warningBg`/`warning`) com `vaultLocalConflictNotice` nos 6 ARBs ("A newer vault publication was not applied because this device has local changes. Your local changes were kept.") e, só quando o botão Publicar está disponível (`_canWrite`, pendência e histórico não cheio), `vaultLocalConflictPublishHint` ("Publishing your local changes will replace the newer publication, including any entries, profiles, or permissions changed in it."). O aviso fica enquanto houver pendência local (sobrevive a novas edições que empatem/ultrapassem o contador, a fallback offline e a falha de leitura de permissão/pendência), some ao publicar com sucesso ou quando `pendingChanges()` zera. A `VaultSessionScreen` mostra `vaultLocalConflictNotice` quando `outcome.localConflict` é true. Texto/UX escolhidos pelo Dev conforme delegação do dono (Sessão 367).
- **Caminho de resolução:** botão Publicar existente; publicar substitui a publicação mais nova (entradas, perfis e permissões) — sem botão de descartar as edições locais nesta fatia.
- **Limites decididos/registrados:** sem descarte, com histórico cheio (1000) o conflito não tem saída pelo app; o estado de conflito não persiste entre reinícios do app (reabrir já no empate não avisa, como este ADR deixava); `ref.version <= localVersion` com pendência e publicação mais nova que `lastSyncedChainVersion` segue sem aviso (fora da condição literal deste ADR, registrado no P169); publicar não reconfere a chain antes (risco pré-existente "Publicar não confere", P169).
- **Prova:** rodada vermelha `ddc24a4` (3 testes caíram por asserção), verde `34cc3f9`/`c428156`/`3b51063`; `security-auditor` e `adversarial-reviewer` no diff e em 3 deltas (último sem crítico/importante); 15 mutações (#1706 a #1720) derrubadas nos testes previstos.
