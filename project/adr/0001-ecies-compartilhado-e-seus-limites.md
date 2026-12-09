# 0001: ECIES compartilhado (`truthid-ecies`) e seus limites

**Data:** 2026-12-09

## Contexto
O ECIES do TruthID (secp256k1 ECDH, chave AES = `SHA-256(x)`, AES-256-GCM, blob `efêmera(33) || nonce(12) || ct || tag(16)`) existia em 3 cópias Rust (warden `crypto.rs`, desktop `lib.rs`, anchor `ecies.rs`), além do Dart e do TypeScript do SDK. A Sessão 76 já mostrou o custo: uma cópia que não aplicava o SHA-256 nunca decifrou o que o mobile cifrava (débito #48, só achado na Sessão 92).

## Decisão
Uma só implementação Rust, o crate `truthid-ecies` em `sdk/rust/ecies` (PR #646), com API só de bytes (`encrypt(&[u8], &[u8])`, `decrypt(&[u8], &[u8; 32])`) e `EciesError` próprio. Nenhum tipo do `k256` na assinatura, para warden (k256 0.14), anchor e desktop (0.13) migrarem cada um no seu tempo. O formato é o do Dart e do TS e **não muda**.

Migração em PRs separados, um por repo: desktop, warden, anchor (só `decrypt`). **Desktop migrado** (Sessão 213, PR #672): dependência por `path`, com o volume do `docker-compose.yml` para o contêiner de dev. O desktop passou também ao `k256` 0.14 (Sessão 215, PR #700): a árvore dele tem um só `k256`, o mesmo do crate.

## Alternativas
- **Crate `ecies` do crates.io (0.2.16):** descartado. Deriva a chave por HKDF-SHA256 sobre (efêmera ‖ ponto) e usa nonce de 16 bytes por padrão: não lê os blobs atuais, e trocar a KDF quebraria Dart, TS e blobs gravados.
- **Manter as 3 cópias:** descartado pelo histórico do #48; qualquer correção teria de ser feita 3 vezes.
- **Repo e crate à parte:** descartado por ora; o SDK do truthid já é o dono do formato e não há 2ª implementação que justifique outro repo.
- **Melhorar o esquema (HKDF, AAD):** fora de escopo; exige versão nova do formato nos 3 SDKs e migração dos blobs.

## Consequências
- Uma correção vale para os 3 consumidores; os testes trazem o blob real do Dart e os valores congelados do warden.
- Até anchor e desktop subirem para `k256` 0.14, a árvore deles terá duas versões do `k256`.
- **Limites do formato (não do crate):** sem AAD e sem HKDF (KDF sem contexto, seguro só porque a efêmera é nova a cada mensagem); o blob não é único, pois o ECDH usa só `x` e trocar o prefixo `02`/`03` da efêmera (`P` por `-P`) dá outro blob que decifra igual. Não use o blob nem o hash dele como identidade, chave de deduplicação ou proteção de replay; os consumidores ainda precisam ser conferidos por isso. O blob também não autentica o remetente nem se liga a um contexto.
- Zeragem parcial: chave AES, efêmera, segredo ECDH e `SecretKey` são zerados; o estado interno do `sha2` 0.10 e o texto claro devolvido ficam com o chamador.
- **Não verificado:** interoperabilidade com o Dart quando o `x` do ECDH começa em `0x00` (~1 em 256 pares; o Rust usa sempre 32 bytes preenchidos); `Zeroizing` (nenhum teste mede memória).
- Supervisão: `security-auditor` interno e `cargo audit` no CI (#657). Não houve auditoria de terceiros.
