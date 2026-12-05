use rsa::traits::{PrivateKeyParts, PublicKeyParts};
use rsa::{BoxedUint, PrivateKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Wallet Arweave no formato JWK (RFC 7517), RSA-PSS 4096 bits — mesmo formato
/// usado por `arweave-js`/ArConnect. Todos os campos são base64url sem padding.
#[derive(Serialize, Deserialize, Clone)]
pub(crate) struct ArweaveJwk {
    pub kty: String,
    pub n: String,
    pub e: String,
    pub d: String,
    pub p: String,
    pub q: String,
    pub dp: String,
    pub dq: String,
    pub qi: String,
}

/// `Debug` manual em vez de `derive` — a struct carrega o material privado
/// completo da chave (`d`, `p`, `q`, `dp`, `dq`, `qi`); um `derive(Debug)`
/// vazaria tudo isso pro primeiro `{:?}`/log/painic message que passar por
/// aqui. Só o prefixo do modulus público (`n`) aparece, o suficiente pra
/// identificar a wallet em testes sem arriscar a chave privada.
impl std::fmt::Debug for ArweaveJwk {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ArweaveJwk")
            .field("kty", &self.kty)
            .field("n", &format!("{}...", self.n.get(..12).unwrap_or(&self.n)))
            .field("d", &"[redacted]")
            .field("p", &"[redacted]")
            .field("q", &"[redacted]")
            .finish()
    }
}

fn b64url_encode(bytes: &[u8]) -> String {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
    URL_SAFE_NO_PAD.encode(bytes)
}

fn b64url_decode(s: &str) -> Result<Vec<u8>, String> {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
    URL_SAFE_NO_PAD.decode(s).map_err(|e| e.to_string())
}

/// `BoxedUint` -> base64url com os bytes big-endian MÍNIMOS (sem zero à
/// esquerda), como o JWK exige. `to_be_bytes()` tem largura fixa e deixaria
/// zeros à esquerda: o endereço da wallet é o SHA-256 dos bytes de `n`, então
/// um zero a mais mudaria o endereço.
pub(crate) fn uint_to_b64url(n: &BoxedUint) -> String {
    b64url_encode(&n.to_be_bytes_trimmed_vartime())
}

/// base64url -> `BoxedUint` (entrada pública, por isso a variante `vartime`).
pub(crate) fn uint_from_b64url(s: &str) -> Result<BoxedUint, String> {
    Ok(BoxedUint::from_be_slice_vartime(&b64url_decode(s)?))
}

/// Gera uma wallet RSA-4096 nova. Lento (segundos, não-determinístico em
/// tempo — geração de primos é probabilística) — chamar sempre a partir de
/// uma thread bloqueante (`tokio::task::spawn_blocking`), nunca direto na
/// runtime async.
pub(crate) fn generate_jwk() -> Result<ArweaveJwk, String> {
    // RNG do sistema (getrandom): o `rsa` 0.10 pede `rand_core` 0.10, que o
    // `rand` 0.8 do resto do app não implementa.
    let mut rng = getrandom::SysRng;
    let key = PrivateKey::new(&mut rng, 4096).map_err(|e| e.to_string())?;
    jwk_from_private_key(&key)
}

/// Serializa uma chave RSA de 2 primos no formato JWK (bytes big-endian
/// mínimos, sem zero à esquerda: o endereço da wallet é o SHA-256 de `n`).
/// Separada de `generate_jwk` pra poder ser testada sem gerar uma chave nova.
pub(crate) fn jwk_from_private_key(key: &PrivateKey) -> Result<ArweaveJwk, String> {
    let primes = key.primes();
    if primes.len() != 2 {
        return Err("chave RSA sem exatamente 2 primos".to_string());
    }
    let p = primes[0].as_ref();
    let q = primes[1].as_ref();
    let dp = key.dp().ok_or("dp ausente na chave")?;
    let dq = key.dq().ok_or("dq ausente na chave")?;
    // `qinv` vem na forma de Montgomery; `retrieve()` devolve o valor comum.
    let qi = key.qinv().ok_or("qinv ausente na chave")?.retrieve();

    Ok(ArweaveJwk {
        kty: "RSA".to_string(),
        n: uint_to_b64url(key.n().as_ref()),
        e: uint_to_b64url(key.e()),
        d: uint_to_b64url(key.d()),
        p: uint_to_b64url(p),
        q: uint_to_b64url(q),
        dp: uint_to_b64url(dp),
        dq: uint_to_b64url(dq),
        qi: uint_to_b64url(&qi),
    })
}

/// Só desserializa e confere `kty` — sem reconstruir a chave RSA. Usado no
/// caminho de publish (`publish_manifest`/`publish_vault_entry`/
/// `publish_document`/`publish_pinned_content` em `mod.rs`), que já reconstrói a chave logo em
/// seguida via `jwk_to_private_key` pra assinar; usar `parse_jwk` (que
/// reconstrói e descarta) ali faria a mesma reconstrução RSA-4096 duas vezes
/// seguidas no mesmo call chain, à toa (achado do `/code-review`, Sessão
/// 195). A validação completa continua acontecendo — só que uma vez, dentro
/// de `jwk_to_private_key`, antes de qualquer chamada de rede.
pub(crate) fn deserialize_jwk(json: &str) -> Result<ArweaveJwk, String> {
    let jwk: ArweaveJwk =
        serde_json::from_str(json).map_err(|e| format!("JWK inválido: {e}"))?;
    if jwk.kty != "RSA" {
        return Err(format!("kty inesperado (esperado RSA): {}", jwk.kty));
    }
    Ok(jwk)
}

/// Desserializa e valida completamente (reconstrói a chave privada e
/// descarta) — usado onde vale falhar rápido num JWK malformado/inconsistente
/// sem chegar a assinar nada (import de wallet, comandos de leitura que não
/// vão publicar). Ver `deserialize_jwk` pro caminho de publish, que evita
/// essa reconstrução redundante.
pub(crate) fn parse_jwk(json: &str) -> Result<ArweaveJwk, String> {
    let jwk = deserialize_jwk(json)?;
    // Validação de round-trip: reconstrói a chave privada — falha aqui pega
    // JWKs malformados ou com componentes inconsistentes antes de qualquer uso.
    jwk_to_private_key(&jwk)?;
    Ok(jwk)
}

/// Reconstrói a `PrivateKey` a partir dos componentes do JWK. Os campos
/// CRT (`dp`/`dq`/`qi`) não são necessários pra reconstrução — `rsa` os
/// recalcula sozinha a partir de n/e/d/primos — mas são mantidos no JWK por
/// compatibilidade com o formato padrão (RFC 7517 / arweave-js).
pub(crate) fn jwk_to_private_key(jwk: &ArweaveJwk) -> Result<PrivateKey, String> {
    let n = uint_from_b64url(&jwk.n)?;
    let e = uint_from_b64url(&jwk.e)?;
    let d = uint_from_b64url(&jwk.d)?;
    let p = uint_from_b64url(&jwk.p)?;
    let q = uint_from_b64url(&jwk.q)?;

    let key = PrivateKey::from_components(n, e, d, vec![p, q]).map_err(|e| e.to_string())?;
    key.validate().map_err(|e| e.to_string())?;
    Ok(key)
}

/// Os cinco campos que a reconstrução lê (`n`, `e`, `d`, `p`, `q`) estão todos
/// presentes e são base64url válido? Só pega erro de SINTAXE (campo ausente,
/// vazio ou que não decodifica): um valor adulterado que continue em base64url
/// (um caractere trocado em `d`) passa, e `jwk_to_private_key` o recusa como
/// recusa uma chave inteira que o `rsa` 0.10 acha estrita demais. Separar esses
/// dois exigiria checar `p*q == n`; não está feito (limite registrado no PR).
pub(crate) fn key_fields_decode(jwk: &ArweaveJwk) -> bool {
    [&jwk.n, &jwk.e, &jwk.d, &jwk.p, &jwk.q]
        .iter()
        .all(|s| !s.is_empty() && b64url_decode(s).is_ok())
}

/// Endereço da wallet: SHA-256 do modulus `n` (bytes crus, não da string
/// base64url), codificado em base64url sem padding — mesma derivação usada
/// por `arweave-js`.
pub(crate) fn wallet_address(jwk: &ArweaveJwk) -> Result<String, String> {
    let n_bytes = b64url_decode(&jwk.n)?;
    let digest = Sha256::digest(&n_bytes);
    Ok(b64url_encode(&digest))
}

// JWK RSA-4096 real, gerada uma única vez via `generate_jwk()` e versionada
// aqui — evita gerar uma chave 4096 nova a cada `cargo test` (keygen é lento
// e não-determinístico em tempo). Mesmo padrão do vetor ECIES fixo em
// `lib.rs`. Usada também por `transaction.rs` nos próprios testes.
#[cfg(test)]
pub(crate) const TEST_WALLET_JWK_JSON: &str = include_str!("test_fixtures/test_wallet.json");

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_fixed_test_wallet() {
        let jwk = parse_jwk(TEST_WALLET_JWK_JSON).expect("fixture deve ser válida");
        assert_eq!(jwk.kty, "RSA");
    }

    #[test]
    fn wallet_address_is_deterministic() {
        let jwk = parse_jwk(TEST_WALLET_JWK_JSON).unwrap();
        let addr1 = wallet_address(&jwk).unwrap();
        let addr2 = wallet_address(&jwk).unwrap();
        assert_eq!(addr1, addr2);
        // endereço Arweave = 32 bytes base64url sem padding = 43 chars
        assert_eq!(addr1.len(), 43);
    }

    #[test]
    fn parse_jwk_rejects_malformed_json() {
        let err = parse_jwk("{not json").unwrap_err();
        assert!(err.contains("JWK inválido"));
    }

    #[test]
    fn parse_jwk_rejects_wrong_kty() {
        let mut jwk: serde_json::Value = serde_json::from_str(TEST_WALLET_JWK_JSON).unwrap();
        jwk["kty"] = serde_json::Value::String("EC".to_string());
        let err = parse_jwk(&jwk.to_string()).unwrap_err();
        assert!(err.contains("kty inesperado"));
    }

    #[test]
    fn round_trip_serialize_parse() {
        let jwk = parse_jwk(TEST_WALLET_JWK_JSON).unwrap();
        let serialized = serde_json::to_string(&jwk).unwrap();
        let reparsed = parse_jwk(&serialized).unwrap();
        assert_eq!(jwk.n, reparsed.n);
        assert_eq!(jwk.d, reparsed.d);
    }

    // Os helpers de bytes do JWK usam o menor número de bytes: nada de zero à
    // esquerda (muda o endereço da wallet) e o valor volta igual na ida e volta.
    #[test]
    fn uint_helpers_use_minimal_big_endian_bytes() {
        assert_eq!(uint_to_b64url(&BoxedUint::from(1u64)), "AQ");
        assert_eq!(uint_to_b64url(&BoxedUint::from(0x0100u64)), "AQA");
        // "AAAB" decodifica para [0, 0, 1]: o zero à esquerda não sobrevive
        let from_padded = uint_from_b64url("AAAB").unwrap();
        assert_eq!(uint_to_b64url(&from_padded), "AQ");
        assert_eq!(uint_to_b64url(&uint_from_b64url("AQ").unwrap()), "AQ");
        // valor de mais de um limb (10 bytes, com zeros no meio): zero à
        // esquerda sai, os do meio ficam. [0,0,1,0,0,0,0,0,0,0,0,7] -> [1,0,0,0,0,0,0,0,0,7]
        let multi_limb = uint_from_b64url("AAABAAAAAAAAAAAH").unwrap();
        assert_eq!(uint_to_b64url(&multi_limb), "AQAAAAAAAAAABw");
        // 2^64: nove bytes [1,0,0,0,0,0,0,0,0]
        assert_eq!(uint_to_b64url(&uint_from_b64url("AQAAAAAAAAAA").unwrap()), "AQAAAAAAAAAA");
    }

    // Endereço da fixture calculado FORA do código (SHA-256 dos bytes de `n`,
    // base64url sem padding; python3 hashlib sobre o JWK versionado).
    #[test]
    fn fixture_wallet_address_is_fixed() {
        let jwk = parse_jwk(TEST_WALLET_JWK_JSON).unwrap();
        assert_eq!(
            wallet_address(&jwk).unwrap(),
            "zwYLZnytErQAb0-taJUwVav55JiiE1kVgPBsn2pcnHQ"
        );
    }

    // Caracterização da serialização: JWK -> chave -> JWK devolve os 8 campos
    // da fixture byte a byte (n, e, d, p, q, dp, dq, qi), sem zero à esquerda.
    // Cobre o que `generate_jwk` (ignorado no CI) faz com a chave gerada.
    #[test]
    fn private_key_serializes_back_to_the_fixture_jwk() {
        assert_jwk_round_trips(TEST_WALLET_JWK_JSON);
    }

    // JWK gerada por OUTRA ferramenta (OpenSSL 4.1.1, `genpkey -algorithm RSA
    // -pkeyopt rsa_keygen_bits:4096`, campos extraídos do DER; `p*q == n` e
    // `d < n` conferidos fora do código): o `rsa` 0.10 recusa primos
    // desbalanceados e `d >= n`, então uma wallet que ele aceita de fora é o
    // caso que importa. Endereço calculado fora do código (SHA-256 de `n`).
    #[test]
    fn wallet_generated_by_openssl_is_accepted_and_round_trips() {
        assert_jwk_round_trips(OPENSSL_WALLET_JWK_JSON);
        let jwk = parse_jwk(OPENSSL_WALLET_JWK_JSON).unwrap();
        assert_eq!(
            wallet_address(&jwk).unwrap(),
            "MKlL2qeWeTLETIOggOO9sAiHXv2Fxw47suGVIkzM6pM"
        );
    }

    const OPENSSL_WALLET_JWK_JSON: &str = include_str!("test_fixtures/test_wallet_openssl.json");

    /// JWK -> chave -> JWK devolve os 8 campos iguais, e a lista de campos
    /// diferentes aparece na mensagem de erro.
    fn assert_jwk_round_trips(json: &str) {
        let original = parse_jwk(json).unwrap();
        let key = jwk_to_private_key(&original).unwrap();
        let back = jwk_from_private_key(&key).unwrap();
        let mismatched: Vec<&str> = [
            ("n", &original.n, &back.n),
            ("e", &original.e, &back.e),
            ("d", &original.d, &back.d),
            ("p", &original.p, &back.p),
            ("q", &original.q, &back.q),
            ("dp", &original.dp, &back.dp),
            ("dq", &original.dq, &back.dq),
            ("qi", &original.qi, &back.qi),
        ]
        .iter()
        .filter(|(_, a, b)| a != b)
        .map(|(nome, _, _)| *nome)
        .collect();
        assert!(mismatched.is_empty(), "campos diferentes: {mismatched:?}");
    }

    // Lento (segundos) e com tempo não-determinístico — não roda no
    // `cargo test` do dia a dia, só manualmente / CI dedicado.
    #[test]
    #[ignore]
    fn generate_jwk_produces_valid_wallet() {
        let jwk = generate_jwk().expect("geração deve funcionar");
        let addr = wallet_address(&jwk).expect("endereço deve ser derivável");
        assert_eq!(addr.len(), 43);
        jwk_to_private_key(&jwk).expect("chave deve reconstruir");
    }
}
