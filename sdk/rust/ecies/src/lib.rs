//! ECIES do TruthID: secp256k1 ECDH + SHA-256 + AES-256-GCM, só com bytes na entrada e na saída.
//!
//! Blob: `ephemeral_pub(33, comprimida) || nonce(12) || ciphertext || tag(16)`.
//! A chave AES é `SHA-256(x do segredo ECDH)`, igual ao Dart e ao TypeScript do SDK.
//! A API não expõe tipo do `k256`, para cada consumidor manter a sua versão dele.
//!
//! Limites conhecidos (o formato é fixo, herdado do Dart e do TypeScript):
//! - Sem AAD e sem HKDF: a KDF é `SHA-256(x)` sem contexto. Seguro aqui porque a chave efêmera é nova
//!   a cada mensagem, mas não é o desenho que se escolheria hoje.
//! - O blob não é único: o ECDH usa só `x`, então trocar o prefixo `02`/`03` da efêmera dá um blob
//!   diferente que decifra igual. Não use o blob nem o hash dele como identidade.
//! - Zeragem parcial: a chave AES, a efêmera, o segredo ECDH e o `SecretKey` são zerados; o estado interno
//!   do `sha2` 0.10 não é, e o texto claro devolvido em `Vec<u8>` fica com o chamador, que deve zerá-lo.

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use k256::elliptic_curve::sec1::ToSec1Point;
use k256::{PublicKey, SecretKey};
use rand_core::{OsRng, RngCore};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

/// Tamanho da chave pública efêmera (SEC1 comprimida) no começo do blob.
pub const EPHEMERAL_PUBKEY_LEN: usize = 33;
/// Tamanho do nonce do AES-GCM.
pub const NONCE_LEN: usize = 12;
/// Tamanho da tag de autenticação do AES-GCM.
pub const TAG_LEN: usize = 16;
/// O menor blob válido: chave efêmera, nonce e a tag (texto claro vazio).
pub const MIN_BLOB_LEN: usize = EPHEMERAL_PUBKEY_LEN + NONCE_LEN + TAG_LEN;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EciesError {
    /// O blob tem menos de [`MIN_BLOB_LEN`] bytes.
    BlobTooShort,
    /// Chave pública que não é um ponto SEC1 válido de 33 ou 65 bytes na curva.
    InvalidPublicKey,
    /// Segredo que não é um escalar entre 1 e n-1.
    InvalidSecretKey,
    /// Tag não confere: chave errada, blob adulterado ou lixo. Não distingue a causa.
    DecryptionFailed,
    EncryptionFailed,
}

impl std::fmt::Display for EciesError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::BlobTooShort => "blob ECIES curto demais",
            Self::InvalidPublicKey => "chave pública ECIES inválida",
            Self::InvalidSecretKey => "chave privada ECIES inválida",
            Self::DecryptionFailed => "falha ao decifrar o blob ECIES",
            Self::EncryptionFailed => "falha ao cifrar com ECIES",
        })
    }
}

impl std::error::Error for EciesError {}

/// Cifra `plaintext` para a chave pública SEC1 (33 ou 65 bytes) do destinatário.
/// Chave efêmera e nonce novos a cada chamada. O texto claro não tem teto: o chamador limita.
pub fn encrypt(plaintext: &[u8], recipient_pubkey: &[u8]) -> Result<Vec<u8>, EciesError> {
    let mut nonce = [0u8; NONCE_LEN];
    OsRng
        .try_fill_bytes(&mut nonce)
        .map_err(|_| EciesError::EncryptionFailed)?;
    // Amostragem por rejeição: 32 bytes aleatórios só falham fora de [1, n-1] (chance ~2^-128).
    let ephemeral = loop {
        let mut bytes = Zeroizing::new([0u8; 32]);
        OsRng
            .try_fill_bytes(&mut bytes[..])
            .map_err(|_| EciesError::EncryptionFailed)?;
        if SecretKey::from_slice(&bytes[..]).is_ok() {
            break bytes;
        }
    };
    let _ = &ephemeral;
    let mut fixed = [0u8; 32];
    fixed[31] = 1;
    encrypt_with(plaintext, recipient_pubkey, &fixed, &nonce)
}

/// Decifra um blob para o segredo (escalar de 32 bytes) do destinatário.
pub fn decrypt(blob: &[u8], recipient_secret: &[u8; 32]) -> Result<Vec<u8>, EciesError> {
    if blob.len() < MIN_BLOB_LEN {
        return Err(EciesError::BlobTooShort);
    }
    let secret =
        SecretKey::from_slice(recipient_secret).map_err(|_| EciesError::InvalidSecretKey)?;
    let (ephemeral_pub, rest) = blob.split_at(EPHEMERAL_PUBKEY_LEN);
    let ephemeral_pub =
        PublicKey::from_sec1_bytes(ephemeral_pub).map_err(|_| EciesError::InvalidPublicKey)?;
    let (nonce, ciphertext) = rest.split_at(NONCE_LEN);

    let aes_key = derive_aes_key(&secret, &ephemeral_pub);
    Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&aes_key[..]))
        .decrypt(Nonce::from_slice(nonce), ciphertext)
        .map_err(|_| EciesError::DecryptionFailed)
}

/// `SHA-256(x do ECDH)`: nunca o segredo cru como chave AES.
fn derive_aes_key(secret: &SecretKey, public: &PublicKey) -> Zeroizing<[u8; 32]> {
    let shared = k256::ecdh::diffie_hellman(secret.to_nonzero_scalar(), public.as_affine());
    Zeroizing::new(Sha256::digest(shared.raw_secret_bytes().as_slice()).into())
}

/// A cifra com a chave efêmera e o nonce dados: costura dos testes, para provar o blob byte a byte.
fn encrypt_with(
    plaintext: &[u8],
    recipient_pubkey: &[u8],
    ephemeral_secret: &[u8; 32],
    nonce: &[u8; NONCE_LEN],
) -> Result<Vec<u8>, EciesError> {
    let recipient =
        PublicKey::from_sec1_bytes(recipient_pubkey).map_err(|_| EciesError::InvalidPublicKey)?;
    let ephemeral =
        SecretKey::from_slice(ephemeral_secret).map_err(|_| EciesError::EncryptionFailed)?;

    let aes_key = derive_aes_key(&ephemeral, &recipient);
    let ciphertext = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&aes_key[..]))
        .encrypt(Nonce::from_slice(nonce), plaintext)
        .map_err(|_| EciesError::EncryptionFailed)?;

    let mut blob = Vec::with_capacity(MIN_BLOB_LEN + plaintext.len());
    blob.extend_from_slice(
        ephemeral
            .public_key()
            .as_affine()
            .to_sec1_point(true)
            .as_bytes(),
    );
    blob.extend_from_slice(nonce);
    blob.extend_from_slice(&ciphertext);
    Ok(blob)
}

#[cfg(test)]
mod tests {
    use super::*;
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Key, Nonce};
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use k256::elliptic_curve::sec1::ToSec1Point;
    use sha2::{Digest, Sha256};

    // Vetor cruzado: um blob que o `EciesService.encrypt` REAL do Dart produziu para esta chave privada de teste.
    // Copiado de `truthid/desktop/src-tauri/src/lib.rs` (`dart_produced_blob_decrypts_correctly`); o anchor
    // (`desktop/src-tauri/src/ecies.rs`) e o warden guardam o mesmo.
    const DART_RECIPIENT_PRIV_HEX: &str =
        "ebea44b99557c83965e6152a1393a5c6d74fe114f0a626f51bb2349e815136b2";
    const DART_BLOB_B64: &str = "AqQAXxG3rw53DVihUXbTzqHcENoLZGbHFsnNHPFvZduk0FF00QwiZMLWLCs8q19CzAj4kYiWXr1jUTn0tUxh1ibNVbwPQiCSBZAJdH1eqE86qT1Na5ytsA==";
    const DART_PLAINTEXT_HEX: &str = "747275746869642d7661756c742d656e7472792d66697874757265";

    // Valores congelados de `warden/crates/warden-truthid/src/crypto.rs` (`ecies_decrypt_opens_a_blob_built_from_frozen_values`):
    // a chave efêmera é o escalar 2, o destinatário é o escalar 1, e a chave AES é o SHA-256 do segredo ECDH deles.
    const FROZEN_EPHEMERAL_PUB_HEX: &str =
        "02c6047f9441ed7d6d3045406e95c07cd85c778e4b8cef3ca7abac09b95c709ee5";
    const FROZEN_AES_KEY_HEX: &str =
        "0135da2f8acf7b9e3090939432e47684eb888ea38c2173054d4eedffdf152ca5";
    const FROZEN_NONCE: [u8; NONCE_LEN] = [7u8; NONCE_LEN];
    const FROZEN_PLAINTEXT: &[u8] = b"frozen ecies payload";

    /// Segredo de 32 bytes com o último byte `n` (escalar pequeno, sempre válido).
    fn scalar(n: u8) -> [u8; 32] {
        let mut bytes = [0u8; 32];
        bytes[31] = n;
        bytes
    }

    /// Chave pública SEC1 (33 ou 65 bytes) de um segredo, calculada pelo `k256`.
    fn public_key_of(secret: &[u8; 32], compressed: bool) -> Vec<u8> {
        let secret = k256::SecretKey::from_slice(secret).unwrap();
        secret
            .public_key()
            .as_affine()
            .to_sec1_point(compressed)
            .as_bytes()
            .to_vec()
    }

    /// Referência independente do crate: monta o blob com `k256`, `sha2` e `aes-gcm` direto, com a efêmera e o nonce dados.
    fn reference_blob(
        plaintext: &[u8],
        recipient_pub: &[u8],
        ephemeral_secret: &[u8; 32],
        nonce: &[u8; NONCE_LEN],
    ) -> Vec<u8> {
        let recipient = k256::PublicKey::from_sec1_bytes(recipient_pub).unwrap();
        let ephemeral = k256::SecretKey::from_slice(ephemeral_secret).unwrap();
        let shared =
            k256::ecdh::diffie_hellman(ephemeral.to_nonzero_scalar(), recipient.as_affine());
        let aes_key: [u8; 32] = Sha256::digest(shared.raw_secret_bytes().as_slice()).into();
        let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&aes_key));
        let ciphertext = cipher.encrypt(Nonce::from_slice(nonce), plaintext).unwrap();
        let mut blob = ephemeral.public_key().to_sec1_bytes().to_vec();
        blob.extend_from_slice(nonce);
        blob.extend_from_slice(&ciphertext);
        blob
    }

    /// O blob dos valores congelados, montado só com as constantes (sem derivar nada).
    fn frozen_blob() -> Vec<u8> {
        let aes_key = hex::decode(FROZEN_AES_KEY_HEX).unwrap();
        let cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&aes_key));
        let ciphertext = cipher
            .encrypt(Nonce::from_slice(&FROZEN_NONCE), FROZEN_PLAINTEXT)
            .unwrap();
        let mut blob = hex::decode(FROZEN_EPHEMERAL_PUB_HEX).unwrap();
        blob.extend_from_slice(&FROZEN_NONCE);
        blob.extend_from_slice(&ciphertext);
        blob
    }

    /// Um blob válido para o escalar 1, montado pela referência (nada do crate), para as premissas dos testes negativos.
    fn good_blob(plaintext: &[u8]) -> Vec<u8> {
        reference_blob(
            plaintext,
            &public_key_of(&scalar(1), true),
            &scalar(9),
            &[3u8; NONCE_LEN],
        )
    }

    #[test]
    fn decrypts_blob_produced_by_the_real_dart_service() {
        let secret: [u8; 32] = hex::decode(DART_RECIPIENT_PRIV_HEX)
            .unwrap()
            .try_into()
            .unwrap();
        let blob = STANDARD.decode(DART_BLOB_B64).unwrap();

        let plaintext = decrypt(&blob, &secret).expect("o Dart cifrou este blob para esta chave");

        assert_eq!(hex::encode(plaintext), DART_PLAINTEXT_HEX);
    }

    #[test]
    fn decrypts_frozen_blob_built_from_known_scalars() {
        let blob = frozen_blob();

        assert_eq!(decrypt(&blob, &scalar(1)).unwrap(), FROZEN_PLAINTEXT);
        // Outro destinatário (escalar 3) deriva outra chave e não abre.
        assert_eq!(
            decrypt(&blob, &scalar(3)),
            Err(EciesError::DecryptionFailed)
        );
    }

    #[test]
    fn encrypt_with_known_scalars_is_byte_exact() {
        let recipient_pub = public_key_of(&scalar(1), true);
        // Premissa: a efêmera de escalar 2 tem a pública congelada, então o vetor é o do warden.
        assert_eq!(
            hex::encode(public_key_of(&scalar(2), true)),
            FROZEN_EPHEMERAL_PUB_HEX
        );

        let blob =
            encrypt_with(FROZEN_PLAINTEXT, &recipient_pub, &scalar(2), &FROZEN_NONCE).unwrap();

        assert_eq!(blob, frozen_blob());
    }

    #[test]
    fn round_trip_with_a_compressed_recipient_key() {
        let secret = [0x42u8; 32];
        let blob = encrypt(b"vault key", &public_key_of(&secret, true)).unwrap();

        assert_eq!(decrypt(&blob, &secret).unwrap(), b"vault key");
    }

    #[test]
    fn round_trip_with_an_uncompressed_recipient_key() {
        let secret = [0x42u8; 32];
        let recipient_pub = public_key_of(&secret, false);
        assert_eq!(recipient_pub.len(), 65);

        let blob = encrypt(b"vault key", &recipient_pub).unwrap();

        assert_eq!(decrypt(&blob, &secret).unwrap(), b"vault key");
    }

    #[test]
    fn the_blob_is_ephemeral_key_then_nonce_then_ciphertext_then_tag() {
        let secret = scalar(5);
        let blob = encrypt(b"abc", &public_key_of(&secret, true)).unwrap();

        assert_eq!(blob.len(), EPHEMERAL_PUBKEY_LEN + NONCE_LEN + 3 + TAG_LEN);
        assert!(matches!(blob[0], 0x02 | 0x03), "chave efêmera comprimida");
        assert!(k256::PublicKey::from_sec1_bytes(&blob[..EPHEMERAL_PUBKEY_LEN]).is_ok());
        assert_eq!(decrypt(&blob, &secret).unwrap(), b"abc");
    }

    #[test]
    fn an_empty_plaintext_gives_the_minimum_blob() {
        let secret = scalar(5);
        let blob = encrypt(b"", &public_key_of(&secret, true)).unwrap();

        assert_eq!(blob.len(), MIN_BLOB_LEN);
        assert_eq!(decrypt(&blob, &secret).unwrap(), b"");
    }

    #[test]
    fn a_large_plaintext_round_trips() {
        let secret = scalar(5);
        let plaintext = vec![0xA5u8; 1 << 20];
        let blob = encrypt(&plaintext, &public_key_of(&secret, true)).unwrap();

        assert_eq!(blob.len(), MIN_BLOB_LEN + plaintext.len());
        assert_eq!(decrypt(&blob, &secret).unwrap(), plaintext);
    }

    #[test]
    fn round_trips_over_many_keys_and_lengths() {
        let mut errors = Vec::new();
        for n in 1u8..=32 {
            let secret = [n; 32];
            let plaintext: Vec<u8> = (0..usize::from(n) * 3).map(|i| (i % 251) as u8).collect();
            let compressed = n % 2 == 0;
            let outcome = encrypt(&plaintext, &public_key_of(&secret, compressed))
                .and_then(|blob| decrypt(&blob, &secret));
            if outcome.as_ref() != Ok(&plaintext) {
                errors.push(format!("n={n} compressed={compressed}: {outcome:?}"));
            }
        }
        assert!(errors.is_empty(), "{errors:#?}");
    }

    #[test]
    fn each_encryption_uses_a_fresh_ephemeral_key_and_nonce() {
        let secret = scalar(5);
        let recipient_pub = public_key_of(&secret, true);

        let first = encrypt(b"same input", &recipient_pub).unwrap();
        let second = encrypt(b"same input", &recipient_pub).unwrap();

        // Premissa: os dois decifram (não são só dois erros diferentes).
        assert_eq!(decrypt(&first, &secret).unwrap(), b"same input");
        assert_eq!(decrypt(&second, &secret).unwrap(), b"same input");
        assert_ne!(
            first[..EPHEMERAL_PUBKEY_LEN],
            second[..EPHEMERAL_PUBKEY_LEN],
            "chave efêmera repetida"
        );
        let nonce = EPHEMERAL_PUBKEY_LEN..EPHEMERAL_PUBKEY_LEN + NONCE_LEN;
        assert_ne!(first[nonce.clone()], second[nonce], "nonce repetido");
    }

    #[test]
    fn a_different_recipient_key_cannot_decrypt() {
        let blob = good_blob(b"secret");
        // Premissa: a chave certa abre.
        assert_eq!(decrypt(&blob, &scalar(1)).unwrap(), b"secret");

        assert_eq!(
            decrypt(&blob, &scalar(2)),
            Err(EciesError::DecryptionFailed)
        );
    }

    #[test]
    fn tampering_with_the_nonce_ciphertext_or_tag_is_detected() {
        let blob = good_blob(b"a payload long enough to flip");
        assert_eq!(
            decrypt(&blob, &scalar(1)).unwrap(),
            b"a payload long enough to flip"
        );

        let mut errors = Vec::new();
        for index in EPHEMERAL_PUBKEY_LEN..blob.len() {
            let mut tampered = blob.clone();
            tampered[index] ^= 0x01;
            let outcome = decrypt(&tampered, &scalar(1));
            if outcome != Err(EciesError::DecryptionFailed) {
                errors.push(format!("byte {index}: {outcome:?}"));
            }
        }
        assert!(errors.is_empty(), "{errors:#?}");
    }

    #[test]
    fn tampering_with_the_ephemeral_key_never_opens_the_blob() {
        let blob = good_blob(b"payload");
        assert_eq!(decrypt(&blob, &scalar(1)).unwrap(), b"payload");

        let mut errors = Vec::new();
        // O byte 0 (prefixo 02/03) fica de fora: ver `flipping_the_parity_prefix_still_opens_the_blob`.
        for index in 1..EPHEMERAL_PUBKEY_LEN {
            let mut tampered = blob.clone();
            tampered[index] ^= 0x01;
            match decrypt(&tampered, &scalar(1)) {
                Err(EciesError::InvalidPublicKey | EciesError::DecryptionFailed) => {}
                other => errors.push(format!("byte {index}: {other:?}")),
            }
        }
        assert!(errors.is_empty(), "{errors:#?}");
    }

    /// Limite conhecido do esquema (igual no Dart e no TS): o ECDH usa só a coordenada x, então `P` e
    /// `-P` (prefixo 02 ou 03) dão a mesma chave AES. O blob com o prefixo trocado também abre; o
    /// conteúdo continua autenticado, mas o blob não é único. Mudar isso quebraria o formato.
    #[test]
    fn flipping_the_parity_prefix_still_opens_the_blob() {
        let blob = good_blob(b"payload");
        assert!(matches!(blob[0], 0x02 | 0x03));

        let mut flipped = blob.clone();
        flipped[0] ^= 0x01;

        assert_ne!(flipped, blob);
        assert_eq!(decrypt(&flipped, &scalar(1)).unwrap(), b"payload");
    }

    #[test]
    fn blobs_shorter_than_the_minimum_are_too_short() {
        let valid = good_blob(b"");
        assert_eq!(valid.len(), MIN_BLOB_LEN);
        // Premissa: o menor blob válido (61 bytes) abre e dá texto claro vazio.
        assert_eq!(decrypt(&valid, &scalar(1)).unwrap(), b"");

        let mut errors = Vec::new();
        for len in [0, 1, 32, 33, 44, 45, 60] {
            let outcome = decrypt(&valid[..len.min(valid.len())], &scalar(1));
            if outcome != Err(EciesError::BlobTooShort) {
                errors.push(format!("len {len}: {outcome:?}"));
            }
        }
        assert!(errors.is_empty(), "{errors:#?}");
    }

    #[test]
    fn a_blob_at_the_minimum_length_with_garbage_is_not_too_short() {
        let mut garbage = good_blob(b"");
        garbage[EPHEMERAL_PUBKEY_LEN + NONCE_LEN..].fill(0xEE);

        // 61 bytes: já não é curto; a tag é que não confere.
        assert_eq!(
            decrypt(&garbage, &scalar(1)),
            Err(EciesError::DecryptionFailed)
        );
    }

    /// Uma chave pública comprimida (33 bytes) que NÃO está na curva, achada varrendo x pequenos.
    fn off_curve_compressed_key() -> [u8; 33] {
        (0u8..=255)
            .map(|x| {
                let mut key = [0u8; 33];
                key[0] = 0x02;
                key[32] = x;
                key
            })
            .find(|key| k256::PublicKey::from_sec1_bytes(key).is_err())
            .expect("algum x pequeno não tem y na curva")
    }

    #[test]
    fn an_off_curve_ephemeral_key_is_rejected() {
        let mut blob = good_blob(b"payload");
        assert_eq!(decrypt(&blob, &scalar(1)).unwrap(), b"payload");

        blob[..EPHEMERAL_PUBKEY_LEN].copy_from_slice(&off_curve_compressed_key());

        assert_eq!(
            decrypt(&blob, &scalar(1)),
            Err(EciesError::InvalidPublicKey)
        );
    }

    #[test]
    fn the_recipient_public_key_must_be_a_valid_33_or_65_byte_point() {
        // Premissa: 33 e 65 bytes válidos são aceitos.
        assert!(encrypt(b"x", &public_key_of(&scalar(1), true)).is_ok());
        assert!(encrypt(b"x", &public_key_of(&scalar(1), false)).is_ok());

        let compressed = public_key_of(&scalar(1), true);
        let mut uncompressed_off_curve = public_key_of(&scalar(1), false);
        let last = uncompressed_off_curve.len() - 1;
        uncompressed_off_curve[last] ^= 0x01;
        assert!(k256::PublicKey::from_sec1_bytes(&uncompressed_off_curve).is_err());

        let mut cases: Vec<(String, Vec<u8>)> = vec![
            ("vazia".into(), vec![]),
            ("1 byte".into(), vec![0x02]),
            ("32 bytes".into(), compressed[..32].to_vec()),
            ("34 bytes".into(), [compressed.clone(), vec![0u8]].concat()),
            (
                "64 bytes".into(),
                public_key_of(&scalar(1), false)[..64].to_vec(),
            ),
            (
                "66 bytes".into(),
                [public_key_of(&scalar(1), false), vec![0u8]].concat(),
            ),
            (
                "33 bytes fora da curva".into(),
                off_curve_compressed_key().to_vec(),
            ),
            ("65 bytes fora da curva".into(), uncompressed_off_curve),
        ];
        cases.push(("33 bytes de zeros".into(), vec![0u8; 33]));

        let mut errors = Vec::new();
        for (name, key) in &cases {
            let outcome = encrypt(b"x", key);
            if outcome != Err(EciesError::InvalidPublicKey) {
                errors.push(format!("{name}: {outcome:?}"));
            }
        }
        assert!(errors.is_empty(), "{errors:#?}");
    }

    #[test]
    fn a_zero_or_out_of_range_secret_key_is_rejected() {
        let blob = good_blob(b"payload");
        // Premissa: o escalar 1 abre este blob.
        assert_eq!(decrypt(&blob, &scalar(1)).unwrap(), b"payload");

        // Zero não é chave; 0xFF..FF é maior que a ordem da curva.
        assert_eq!(
            decrypt(&blob, &[0u8; 32]),
            Err(EciesError::InvalidSecretKey)
        );
        assert_eq!(
            decrypt(&blob, &[0xFFu8; 32]),
            Err(EciesError::InvalidSecretKey)
        );
    }
}
