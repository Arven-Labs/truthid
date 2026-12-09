# truthid-ecies

A única implementação Rust do ECIES do TruthID: ECDH secp256k1, chave AES = `SHA-256(x do segredo ECDH)` e AES-256-GCM. Só bytes na entrada e na saída; nenhum tipo do `k256` aparece na API, para cada consumidor manter a sua versão dele.

```rust
let blob = truthid_ecies::encrypt(b"segredo", &recipient_pubkey_sec1)?; // 33 ou 65 bytes
let plaintext = truthid_ecies::decrypt(&blob, &recipient_secret)?;      // [u8; 32]
```

## Formato do blob

`ephemeral_pub (33, SEC1 comprimida) || nonce (12) || ciphertext || tag (16)`. Mínimo válido: 61 bytes. Chave efêmera e nonce novos a cada `encrypt`. É o mesmo formato do Dart (`sdk/dart/lib/src/internal/ecies.dart`) e do TypeScript; os testes trazem um blob real do Dart e os valores congelados do warden.

## O que fica com o chamador

Hex, `0x` e base64; geração do par de chaves; limite de tamanho do texto claro (o crate não tem teto); zerar o texto claro devolvido por `decrypt`.

## Limites conhecidos

O formato é fixo (mudar quebraria o Dart, o TS e os blobs gravados):

- **Sem AAD e sem HKDF.** A KDF é `SHA-256(x)` sem contexto. Seguro aqui porque a efêmera é nova a cada mensagem, mas não é o desenho que se escolheria hoje. O blob também não é ligado ao destinatário nem ao contexto.
- **O blob não é único.** O ECDH usa só `x`, então trocar o prefixo `02`/`03` da efêmera (`P` por `-P`) dá outro blob que decifra igual. O conteúdo continua autenticado, mas não use o blob nem o hash dele como identidade, chave de deduplicação ou proteção de replay.
- **Zeragem parcial.** A chave AES, a efêmera, o segredo ECDH e o `SecretKey` são zerados. O estado interno do `sha2` 0.10 não é.
- **Não autentica o remetente:** quem tem a pública do destinatário cifra.
- **Não verificado:** interoperabilidade com o Dart quando o `x` do ECDH começa com byte `0x00` (cerca de 1 em 256 pares). O Rust usa sempre 32 bytes com zeros à esquerda; os vetores dos testes têm um único `x`.
- Garantia que o crate dá: decifra o que o Dart, o TS e as cópias Rust atuais produzem, e recusa blob truncado, adulterado (exceto o prefixo acima), com ponto fora da curva ou com a chave errada. Não é "auditado por terceiros": só pelo `security-auditor` interno e pelas bibliotecas RustCrypto.

## Consumidores

Previstos: truthid desktop, warden e anchor (PRs seguintes, um por repo).
