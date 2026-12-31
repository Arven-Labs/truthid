use hkdf::Hkdf;
use k256::ecdsa::SigningKey;
use k256::elliptic_curve::Generate;
use keyring::Entry;
use serde::Serialize;
use sha2::Sha256;
use sha3::{Digest, Keccak256};

mod app_lock;
mod arweave;
mod autofill_address;
mod autofill_creditcard;
mod backup;
mod bitwarden_import;
mod bundler;
mod config;
mod ipfs;
mod ledger;
mod trezor;
mod local_wallet;
mod local_signer_server;
mod pin;
mod sign_message;
mod sign_request;
mod single_slot_channel;
mod storage;
mod vault;
mod vault_edit;
mod wallet_lock;

const SERVICE: &str = "truthid";
const ACCOUNT: &str = "device-private-key";
const VAULT_KEY_ACCOUNT: &str = "vault-key";

/// Caminho de fallback quando o keyring do SO não está disponível (ex: Docker).
/// Usa $HOME/.truthid/device.key — montado como volume no compose para persistir.
fn fallback_key_path() -> Result<std::path::PathBuf, String> {
    crate::config::truthid_file_path("device.key")
}

/// Lê a chave privada do keyring ou do arquivo de fallback (via
/// `config::get_keyring_or_file` — P84 #9, mesma extração de
/// `get_arweave_wallet`/`local_wallet::get_local_wallet_key_hex`/
/// `app_lock::get_app_lock_blob_hex`; ganha de brinde o mesmo cuidado do P71
/// de tratar uma entrada de keyring vazia como ausente, que esta função não
/// tinha antes da unificação).
/// Gera e salva uma nova chave se nenhuma existir.
pub(crate) fn get_device_key_hex() -> Result<String, String> {
    let path = fallback_key_path()?;
    get_or_create_device_key_hex_at(SERVICE, ACCOUNT, &path)
}

// Mesmo padrão de WALLET_MUTEX/lock_wallets (`wallet_lock.rs`) e
// VAULT_MUTEX/lock_vault (`vault.rs`). Serializa toda leitura da chave do
// device (P109): `config::get_keyring_or_file` MIGRA o `device.key` para o
// keyring e apaga o arquivo; uma leitura que migra enquanto outra já viu "sem
// chave" faria a segunda gerar e gravar uma chave nova por cima da migrada.
static DEVICE_KEY_MUTEX: std::sync::Mutex<()> = std::sync::Mutex::new(());

// Só em teste: quantos `DeviceKeyGuard` ESTA thread segura agora. Pergunta
// "a minha thread segura o lock aqui?" em vez de espiar o mutex de fora
// (`try_lock` não distingue quem o segura; mesmo padrão de `wallet_lock.rs`).
#[cfg(test)]
thread_local! {
    static DEVICE_KEY_HELD_BY_THIS_THREAD: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
}

/// Prova de que `DEVICE_KEY_MUTEX` está preso. Solta o lock ao sair de escopo.
struct DeviceKeyGuard(#[allow(dead_code)] std::sync::MutexGuard<'static, ()>);

fn lock_device_key() -> DeviceKeyGuard {
    let guard = DEVICE_KEY_MUTEX
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    #[cfg(test)]
    DEVICE_KEY_HELD_BY_THIS_THREAD.with(|held| held.set(held.get() + 1));
    DeviceKeyGuard(guard)
}

#[cfg(test)]
impl Drop for DeviceKeyGuard {
    fn drop(&mut self) {
        DEVICE_KEY_HELD_BY_THIS_THREAD.with(|held| held.set(held.get() - 1));
    }
}

/// Só em teste: esta thread segura o lock da device key agora?
#[cfg(test)]
fn device_key_held_by_this_thread() -> bool {
    DEVICE_KEY_HELD_BY_THIS_THREAD.with(|held| held.get() > 0)
}

/// Núcleo de `get_device_key_hex` com serviço, conta e caminho injetados, pra
/// os testes não tocarem a entrada real do keyring de quem os roda. Lê a
/// chave e, se não houver, gera e grava uma nova.
///
/// Segura `lock_device_key()` do "ler" ao "gravar": sem isso, duas chamadas
/// podiam ambas ver "sem chave" e gerar chaves diferentes, a última gravação
/// vencendo. Não chama nenhuma outra função que tome o mesmo lock (o `Mutex`
/// não é reentrante).
fn get_or_create_device_key_hex_at(
    service: &str,
    account: &str,
    path: &std::path::Path,
) -> Result<String, String> {
    get_or_create_device_key_hex_with(service, account, path, || {})
}

/// Miolo de `get_or_create_device_key_hex_at`. `after_read` roda depois que a
/// leitura devolveu "sem chave" e antes de gerar a nova, ainda com o lock
/// preso: é a costura que deixa um teste observar isso. Em produção é
/// `|| {}`.
fn get_or_create_device_key_hex_with(
    service: &str,
    account: &str,
    path: &std::path::Path,
    after_read: impl FnOnce(),
) -> Result<String, String> {
    let _guard = lock_device_key();
    if let Some(hex) = crate::config::get_keyring_or_file(service, account, path)? {
        return Ok(hex);
    }
    after_read();

    // Gera nova chave secp256k1
    let signing_key = SigningKey::generate();
    let hex = hex::encode(signing_key.to_bytes());
    crate::config::set_keyring_or_file(service, account, path, &hex)?;
    Ok(hex)
}

/// Diz se algum segredo (chave do device, do vault, wallet) está em arquivo de
/// texto plano porque o keyring do SO falhou — a UI mostra um aviso (P95).
/// Devolve `"none"`, `"files"` (arquivo final em texto plano) ou
/// `"orphan_tmp_only"` (só o `.tmp` de uma gravação interrompida, P115.1).
#[tauri::command]
fn secret_storage_fallback_active() -> config::PlaintextSecrets {
    crate::config::plaintext_secrets_state()
}

/// Deriva a chave de criptografia do vault a partir da chave privada do device
/// (esquema antigo, pré-Fase 13.8). Mantida apenas para migração de vaults
/// existentes — novos vaults usam `derive_vault_key_from_wallet`.
///
/// Usa HKDF-SHA256 (RFC 5869). A chave privada do device é o IKM; o resultado
/// é uma chave AES-256 de 32 bytes usada apenas para cifrar o vault — nunca
/// para assinar nada. Isolamento por propósito: mudar `info` geraria uma chave
/// completamente diferente, mesmo com o mesmo device.
///
/// Devolve `Err` se a chave do device não tiver 32 bytes (inclusive vazia):
/// com IKM vazio o HKDF derivaria uma chave constante e pública (P108).
pub(crate) fn derive_vault_key_legacy() -> Result<[u8; 32], String> {
    legacy_vault_key_from_device_priv_hex(&get_device_key_hex()?)
}

/// Miolo de `derive_vault_key_legacy` com a chave guardada injetada, para o teste exercer
/// o decode sem tocar o keyring do SO (P123 11b).
fn legacy_vault_key_from_device_priv_hex(priv_hex: &str) -> Result<[u8; 32], String> {
    let priv_bytes = decode_device_key_hex(priv_hex)?;
    legacy_vault_key_from_device_priv(&priv_bytes)
}

/// Parte pura de `derive_vault_key_legacy`: HKDF-SHA256 sobre os bytes da
/// chave privada do device (salt `TruthID`, info `vault-key-v1`).
///
/// Recusa chave que não tenha 32 bytes. Um `device.key` vazio (que
/// `get_device_key_hex` devolve como `Ok("")` sem gerar chave) daria IKM vazio
/// e, com salt e info fixos no código, uma chave AES constante e pública. A
/// mensagem de erro traz só o tamanho, nunca bytes da chave. Só o tamanho é
/// checado: não valida a curva.
fn legacy_vault_key_from_device_priv(priv_bytes: &[u8]) -> Result<[u8; 32], String> {
    if priv_bytes.len() != 32 {
        return Err(format!("device key must be 32 bytes, got {}", priv_bytes.len()));
    }
    let hk = Hkdf::<Sha256>::new(Some(b"TruthID"), priv_bytes);
    let mut okm = [0u8; 32];
    hk.expand(b"vault-key-v1", &mut okm)
        .map_err(|_| "HKDF expand failed".to_string())?;
    Ok(okm)
}

/// Texto fixo quando a vault key guardada (keyring ou `vault.key`) não é hex. O erro cru do
/// `hex` ecoa o caractere inválido e a posição (`Invalid character 'g' at position 5`), e a
/// tela o mostra no export/import de backup e no pareamento de device (P123 11c).
pub(crate) const INVALID_VAULT_KEY_HEX: &str = "the vault key is not valid hex";

/// Decodifica a vault key guardada. Não-hex é erro (e quem chama ABORTA: cair para o próximo
/// nível entregaria uma chave que nunca decifra o cofre); hex de tamanho diferente de 32
/// bytes é `None` (quem chama tenta o próximo nível, como sempre fez).
fn decode_vault_key_hex(stored: &str) -> Result<Option<[u8; 32]>, String> {
    let bytes = hex::decode(stored).map_err(|_| INVALID_VAULT_KEY_HEX.to_string())?;
    Ok(<[u8; 32]>::try_from(bytes.as_slice()).ok())
}

/// Lê a chave do vault do keyring do SO.
/// Se nenhuma chave foi derivada da wallet ainda, usa a chave legada
/// (device-key) como fallback temporário — a migração acontece no próximo
/// `load()` quando a wallet assinar.
pub(crate) fn get_vault_key() -> Result<[u8; 32], String> {
    // 1. Tenta keyring do SO (chave nova, wallet-derived)
    if let Ok(entry) = Entry::new(SERVICE, VAULT_KEY_ACCOUNT) {
        if let Ok(hex) = entry.get_password() {
            if let Some(key) = decode_vault_key_hex(&hex)? {
                return Ok(key);
            }
        }
    }

    // 2. Fallback: arquivo ($HOME/.truthid/vault.key)
    let path = vault_key_path()?;
    if path.exists() {
        let hex = crate::config::read_text(&path)?;
        if let Some(key) = decode_vault_key_hex(hex.trim())? {
            crate::config::migrate_file_to_keyring(SERVICE, VAULT_KEY_ACCOUNT, &path, hex.trim());
            return Ok(key);
        }
    }

    // 3. Fallback legacy: chave derivada do device (pré-migração)
    //    Mantém compatibilidade com vaults existentes e testes unitários
    //    que não passaram pelo fluxo de assinatura da wallet.
    derive_vault_key_legacy()
}

fn vault_key_path() -> Result<std::path::PathBuf, String> {
    crate::config::truthid_file_path("vault.key")
}

/// Igual a `get_vault_key()`, mas sem o fallback legado (tier 3). Usada
/// sempre que a chave vai ser entregue a OUTRO device (ECIES) ou usada pra
/// decidir o que está publicado — nesses casos, cair silenciosamente pra
/// chave legada (derivada da device key, não da wallet) entrega uma chave
/// que nunca vai bater com o conteúdo real do vault, sem nenhum erro visível
/// até a decifra falhar do outro lado. Achado real (P54, Sessão 205):
/// evidência forte de que `get_vault_key()` caiu pro tier 3 durante o
/// pareamento de um device, num contexto em que o keyring do SO não estava
/// acessível (arquivo de fallback `vault.key` criado na mesma data, dono
/// diferente do usuário normal — sinal de sessão/processo diferente).
pub(crate) fn get_current_vault_key_strict() -> Result<[u8; 32], String> {
    if let Ok(entry) = Entry::new(SERVICE, VAULT_KEY_ACCOUNT) {
        if let Ok(hex) = entry.get_password() {
            if let Some(key) = decode_vault_key_hex(&hex)? {
                return Ok(key);
            }
        }
    }

    let path = vault_key_path()?;
    if path.exists() {
        let hex = crate::config::read_text(&path)?;
        if let Some(key) = decode_vault_key_hex(hex.trim())? {
            return Ok(key);
        }
    }

    Err("no wallet-derived vault key available (only the legacy device-key-derived fallback) — connect the wallet and derive it before sharing with another device".to_string())
}

pub(crate) fn set_vault_key(key: &[u8; 32]) -> Result<(), String> {
    let hex_key = hex::encode(key);
    let path = vault_key_path()?;
    crate::config::set_keyring_or_file(SERVICE, VAULT_KEY_ACCOUNT, &path, &hex_key)
}

const ARWEAVE_WALLET_ACCOUNT: &str = "arweave-wallet";

fn arweave_wallet_path() -> Result<std::path::PathBuf, String> {
    crate::config::truthid_file_path("arweave_wallet.json")
}

/// Lê a wallet Arweave (JWK JSON) do keyring do SO, com fallback em arquivo
/// — via `config::get_keyring_or_file` (P84 #9, mesma extração de
/// `get_device_key_hex`/`local_wallet::get_local_wallet_key_hex`/
/// `app_lock::get_app_lock_blob_hex`, incluindo o mesmo cuidado do P71 de
/// tratar uma entrada de keyring vazia — achada de verdade nesta máquina,
/// Sessão 222 — como ausente). Diferente da vault key, não há fallback
/// legado: erro explícito se nenhuma wallet foi gerada/importada ainda
/// (`arweave_wallet_exists`/`arweave_publish` checam isso antes de agir).
pub(crate) fn get_arweave_wallet() -> Result<String, String> {
    read_arweave_wallet()?
        .ok_or_else(|| "nenhuma wallet Arweave encontrada — gere ou importe uma primeiro".to_string())
}

/// Lê a wallet Arweave sem confundir "ausente" com "keyring fora" (P117):
/// `Ok(None)` é "o keyring respondeu que não há chave e não há arquivo"; `Err`
/// inclui o keyring que não respondeu.
pub(crate) fn read_arweave_wallet() -> Result<Option<String>, String> {
    let path = arweave_wallet_path()?;
    read_arweave_wallet_at_with(SERVICE, ARWEAVE_WALLET_ACCOUNT, &path, || {})
}

/// Leitura para quem JÁ segura o lock das wallets (import e export de backup):
/// o `&WalletGuard` é a prova, e o lock não é tomado de novo (o `Mutex` não é
/// reentrante).
pub(crate) fn read_arweave_wallet_guarded(
    guard: &wallet_lock::WalletGuard,
) -> Result<Option<String>, String> {
    let path = arweave_wallet_path()?;
    read_arweave_wallet_locked(guard, SERVICE, ARWEAVE_WALLET_ACCOUNT, &path)
}

pub(crate) fn read_arweave_wallet_locked(
    _guard: &wallet_lock::WalletGuard,
    service: &str,
    account: &str,
    path: &std::path::Path,
) -> Result<Option<String>, String> {
    crate::config::get_keyring_or_file(service, account, path)
}

/// Lê com o lock das wallets preso (a leitura migra o arquivo para o keyring e
/// o apaga, P117). `after_read` roda depois da leitura e antes de soltar o
/// lock: costura para um teste observá-lo por dentro. Em produção é `|| {}`.
///
/// Wallet em branco (só espaços) volta como `None`: não há chave nenhuma, e
/// `Some("")` fazia `arweave_wallet_exists` dizer "existe" e a tela mostrar só o
/// erro do endereço, sem oferecer gerar nem importar. O filtro é só da wallet
/// Arweave e só desta leitura: `get_keyring_or_file` continua devolvendo
/// `Some("")` (a chave do device e os outros segredos decidem isso à parte,
/// P110b/P117), e o export e o restore de backup leem por
/// `read_arweave_wallet_locked`/`read_arweave_wallet_guarded`, sem o filtro.
pub(crate) fn read_arweave_wallet_at_with(
    service: &str,
    account: &str,
    path: &std::path::Path,
    after_read: impl FnOnce(),
) -> Result<Option<String>, String> {
    let guard = wallet_lock::lock_wallets();
    let out = read_arweave_wallet_locked(&guard, service, account, path)
        .map(|wallet| wallet.filter(|w| !w.trim().is_empty()));
    after_read();
    out
}

/// A vault key guardada serve? Espelha os níveis 1 e 2 de `get_vault_key` (keyring, depois
/// `vault.key`), sem o legado: keyring de 32 bytes → sim; não-hex → NÃO (o `get_vault_key`
/// abortaria, e a tela precisa oferecer o desbloqueio, que sobrescreve o valor ruim); hex de
/// outro tamanho ou vazio → tenta o arquivo, como ele faz. O arquivo só é lido se o keyring
/// não decidiu (`read_file` devolve `None` se ele não existe e `Err` se não dá para ler).
fn stored_vault_key_is_usable(
    keyring: Option<&str>,
    read_file: impl FnOnce() -> Result<Option<String>, String>,
) -> Result<bool, String> {
    if let Some(stored) = keyring {
        match decode_vault_key_hex(stored) {
            Ok(Some(_)) => return Ok(true),
            Err(_) => return Ok(false),
            Ok(None) => {}
        }
    }
    Ok(match read_file()? {
        Some(text) => matches!(decode_vault_key_hex(text.trim()), Ok(Some(_))),
        None => false,
    })
}

/// Verifica se há uma vault key guardada que sirva (P123 11c1): keyring ou `vault.key`.
#[tauri::command]
fn vault_key_exists() -> Result<bool, String> {
    let keyring = Entry::new(SERVICE, VAULT_KEY_ACCOUNT)
        .ok()
        .and_then(|entry| entry.get_password().ok());
    stored_vault_key_is_usable(keyring.as_deref(), || {
        let path = vault_key_path()?;
        if !path.exists() {
            return Ok(None);
        }
        // Existe, mas pode não ser legível (ex.: sobra de root em ~/.truthid):
        // melhor falhar aqui com o erro real do que "Permission denied" no meio
        // do uso — a UI traduz (P102 item 4).
        crate::config::read_text(&path).map(Some)
    })
}

/// Deriva a chave AES-256 do vault a partir de uma assinatura ECDSA da wallet.
///
/// A wallet (Ledger, MetaMask, etc.) assina a mensagem fixa
/// `"TruthID Vault Key v1"` via `personal_sign`. Como carteiras modernas usam
/// RFC 6979 (k determinístico), a mesma wallet + mesma mensagem produz sempre
/// a mesma assinatura — permitindo re-derivar a chave do vault em qualquer
/// dispositivo, sem armazenar nada.
///
/// Parâmetros:
/// - `r`, `s`: componentes da assinatura (hex, com prefixo 0x)
/// - `v`: recovery id (0 ou 1, convertido pelo frontend a partir do v do eip-191)
///
/// A chave resultante é armazenada no keyring do SO para uso futuro
/// (não é necessário re-conectar a wallet no dia a dia).
#[tauri::command]
fn derive_vault_key_from_wallet(r: String, s: String, v: u8) -> Result<(), String> {
    let r_bytes = hex::decode(r.trim_start_matches("0x")).map_err(|e| e.to_string())?;
    let s_bytes = hex::decode(s.trim_start_matches("0x")).map_err(|e| e.to_string())?;

    if r_bytes.len() != 32 || s_bytes.len() != 32 {
        return Err("r and s must each be 32 bytes".to_string());
    }

    // Concatena r || s || v como IKM para o HKDF
    let mut ikm = Vec::with_capacity(65);
    ikm.extend_from_slice(&r_bytes);
    ikm.extend_from_slice(&s_bytes);
    ikm.push(v);

    // Deriva chave AES-256 via HKDF-SHA256
    // info="vault-key-v2" é diferente de "vault-key-v1" (legacy, device-key-based)
    // para garantir isolamento criptográfico entre os dois esquemas.
    let hk = Hkdf::<Sha256>::new(Some(b"TruthID"), &ikm);
    let mut okm = [0u8; 32];
    hk.expand(b"vault-key-v2", &mut okm)
        .map_err(|_| "HKDF expand failed".to_string())?;

    // P123 11c1: gravar por cima da vault key guardada (e apagar o `vault.key`) só se o cofre
    // continua legível. Depois de uma revogação a chave guardada é aleatória e nenhuma wallet
    // a recria. A recusa não toca keyring nem arquivo.
    let vault_path = vault::vault_path()?;
    let blob = if vault_path.exists() {
        Some(crate::config::read_file(&vault_path)?)
    } else {
        None
    };
    if !vault::key_may_replace_stored(blob.as_deref(), &okm, || derive_vault_key_legacy().ok()) {
        return Err(vault::DERIVED_KEY_DOES_NOT_OPEN_VAULT.to_string());
    }

    set_vault_key(&okm)
}

/// Retorna o endereço Ethereum da chave pública deste desktop.
/// Gera e persiste a chave se ainda não existir.
#[tauri::command]
fn get_or_create_device_key() -> Result<String, String> {
    let priv_hex = get_device_key_hex()?;
    device_address_from_priv_hex(&priv_hex)
}

/// Monta a `SigningKey` a partir dos bytes da chave privada do device.
///
/// No `k256` 0.13, `SigningKey::from_bytes(x.into())` panicava (generic-array)
/// quando `x` não tinha 32 bytes; um `device.key` truncado ou corrompido virava
/// panic em vez de `Err`. Esta função recusa o tamanho errado antes. A mensagem
/// de erro traz só o tamanho, nunca bytes da chave. `from_slice` (0.14) só
/// recusa o que fica fora de 24 a 32 bytes: de 24 a 31 ele completa com zeros à
/// esquerda e devolve OUTRA chave, então a guarda de 32 bytes é necessária aqui
/// (a wallet local tem a sua, em `local_wallet.rs`). O texto abaixo é o que o app
/// sempre devolveu. Para 32 bytes o resultado é o mesmo de antes.
fn signing_key_from_priv_bytes(priv_bytes: &[u8]) -> Result<SigningKey, String> {
    if priv_bytes.len() != 32 {
        return Err(format!("device key must be 32 bytes, got {}", priv_bytes.len()));
    }
    SigningKey::from_slice(priv_bytes).map_err(|e| e.to_string())
}

/// Erro fixo de uma chave do device guardada que não é hex (P123, item 11).
/// A UI casa este texto em `deviceKeyError.ts` para abrir o botão de redefinir.
pub(crate) const INVALID_DEVICE_KEY_HEX: &str = "the device key is not valid hex";

/// Decodifica o hex da chave do device guardada. O `FromHexError` do `hex` ecoa o
/// caractere inválido e a posição (`Invalid character 'g' at position 62`), e a tela
/// mostra o erro: por isso o texto é fixo. Apara as pontas: `get_keyring_or_file` devolve o
/// valor do keyring sem `trim` (só o arquivo é aparado), e `"<hex>\n"` válido virava "não é
/// hex", abria o redefinir e o reset (que apara) recusava. Só as pontas; espaço dentro continua
/// sendo caractere inválido. Também tira o BOM (U+FEFF, que o `trim` não remove: não é
/// `White_Space`) e UM prefixo `0x`/`0X`, nessa ordem, porque o endereço, o reset e a
/// assinatura precisam concordar com `decrypt_bytes_for_device`, que já aceitava `0x`; sem
/// isso uma chave válida com `0x` ou BOM travava o app e liberava o reset, que a trocaria
/// (P123 11a). Os bytes decodificados são os mesmos; `0x0x…` continua recusado.
fn decode_device_key_hex(priv_hex: &str) -> Result<Vec<u8>, String> {
    let trimmed = priv_hex.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    let digits = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    hex::decode(digits).map_err(|_| INVALID_DEVICE_KEY_HEX.to_string())
}

/// Deriva o endereço Ethereum (`0x` + 40 hex minúsculos) de uma chave privada
/// secp256k1 em hex. Função pura (sem I/O de keyring), extraída de
/// `get_or_create_device_key` pra ser compartilhada com `device_key_address`
/// e testável com uma chave conhecida.
fn device_address_from_priv_hex(priv_hex: &str) -> Result<String, String> {
    let priv_bytes = decode_device_key_hex(priv_hex)?;
    let signing_key = signing_key_from_priv_bytes(&priv_bytes)?;

    // Chave pública não-comprimida: 0x04 + X (32 bytes) + Y (32 bytes) = 65 bytes
    let pub_point = signing_key.verifying_key().to_sec1_point(false);
    let pub_bytes = pub_point.as_bytes();

    // Endereço Ethereum = últimos 20 bytes do keccak256(pubkey sem o prefixo 0x04)
    let hash = Keccak256::digest(&pub_bytes[1..]);
    let address = format!("0x{}", hex::encode(&hash[12..]));

    Ok(address)
}

/// Retorna o endereço Ethereum do device deste desktop, ou `None` se nenhuma
/// chave foi encontrada.
///
/// Keyring bloqueado ou D-Bus fora, sem arquivo de fallback, dá `Err`
/// ("keyring unavailable", P110b), não `None`: `None` só sai quando o keyring
/// respondeu que não há entrada. `get_or_create_device_key` também recusa
/// nesse caso, em vez de gerar outra chave por cima da que pode estar lá.
///
/// "Só leitura" aqui significa "não gera chave": diferente de
/// `get_or_create_device_key`, este comando nunca cria nem persiste uma chave
/// nova. Não é "sem efeito colateral algum":
/// - `fallback_key_path` chega a `config::truthid_dir`, que faz
///   `create_dir_all` de `~/.truthid` (e, no Windows, `migrate_legacy_tmp_dir`
///   move o diretório legado de `/tmp/.truthid` pra lá, uma vez): o diretório
///   é criado e o legado migrado mesmo quando não há chave.
/// - `config::get_keyring_or_file`, se achar a chave no arquivo de fallback,
///   tenta MIGRAR o arquivo pro keyring e o apaga: `migrate_file_to_keyring` só
///   apaga o arquivo (via `migrate_file_secret`) depois de reler o valor do
///   keyring e conferir que é idêntico. Essa migração agora espera o lock da
///   chave do device (`DEVICE_KEY_MUTEX`, neste arquivo), o mesmo de
///   `get_device_key_hex`.
///
/// Essas duas escritas são herdadas de `get_device_key_hex` e as mesmas que
/// qualquer outra leitura da chave já faz.
#[tauri::command]
fn device_key_address() -> Result<Option<String>, String> {
    address_of_optional(read_existing_device_key_hex()?)
}

/// Costura de `device_key_address`: converte a chave lida (se houver) no
/// endereço. Função pura, testável sem tocar o keyring.
fn address_of_optional(priv_hex: Option<String>) -> Result<Option<String>, String> {
    match priv_hex {
        None => Ok(None),
        Some(hex) => device_address_from_priv_hex(&hex).map(Some),
    }
}

/// Lê a chave privada do device sem gerá-la (ver `device_key_address`).
/// Devolve `Err` se o arquivo de fallback existe mas está vazio.
fn read_existing_device_key_hex() -> Result<Option<String>, String> {
    let path = fallback_key_path()?;
    read_device_key_hex(SERVICE, ACCOUNT, &path)
}

/// Núcleo de `read_existing_device_key_hex` com serviço, conta e caminho
/// injetados, pra os testes não tocarem a entrada real do keyring de quem os
/// roda.
///
/// Devolve `Ok(None)` se não há chave em lugar nenhum, e nunca gera nem grava
/// uma. Um arquivo de fallback que existe mas está vazio (ou só espaços) é
/// `Err`, não `None`: `get_keyring_or_file` devolve `Some("")` nesse caso
/// (o ramo do arquivo faz o `trim` e não filtra vazio; o do keyring já
/// descarta valor em branco) e `get_device_key_hex` o trata como chave
/// presente (não gera), então dizer "sem chave, será criada" seria falso.
///
/// Também segura `lock_device_key()`: apesar de "só ler", `get_keyring_or_file`
/// migra o arquivo para o keyring e o apaga, o que não pode acontecer no meio
/// de `get_or_create_device_key_hex_at`. Não chama outra função que tome o lock.
fn read_device_key_hex(
    service: &str,
    account: &str,
    path: &std::path::Path,
) -> Result<Option<String>, String> {
    let _guard = lock_device_key();
    match crate::config::get_keyring_or_file(service, account, path)? {
        None => Ok(None),
        Some(hex) if hex.is_empty() => {
            Err("device key file exists but is empty".to_string())
        }
        Some(hex) => Ok(Some(hex)),
    }
}

/// Recusas fixas de `reset_invalid_device_key_at` (P112); testes e UI as
/// comparam por igualdade.
const RESET_REFUSED_VALID_KEY: &str = "device key reset refused: a valid device key exists";
const RESET_REFUSED_NO_KEY: &str = "device key reset refused: no device key found";
const RESET_REFUSED_KEYRING_UNAVAILABLE: &str = "device key reset refused: the OS keyring did not respond, so a valid key may still be stored there. Unlock the keyring and try again";

/// Decide se a chave do device pode ser redefinida (P112), olhando o valor do
/// keyring e o do arquivo de fallback. Função pura: não lê nem grava nada.
///
/// Recusa, nesta ordem: se QUALQUER lugar tem uma chave utilizável (gerar outra
/// no lugar de uma chave recuperável trocaria a identidade do device sem
/// necessidade); se o keyring não respondeu (`Unavailable`: a chave pode estar
/// lá, então "sem chave" seria falso e a nova a sobrescreveria); e se nenhum
/// dos dois lugares tem valor (não há o que redefinir). Nos demais
/// casos devolve o texto do backup do que vai ser descartado, uma linha por
/// lugar (`keyring: <valor>`, `file: <valor>`), nessa ordem.
///
/// "Utilizável" é o mesmo critério que trava o app hoje:
/// `device_address_from_priv_hex` devolve `Ok`.
fn plan_device_key_reset(
    keyring: &crate::config::KeyringRead,
    file: Option<&str>,
) -> Result<String, String> {
    let unavailable = *keyring == crate::config::KeyringRead::Unavailable;
    let keyring = match keyring {
        crate::config::KeyringRead::Found(value) => Some(value.as_str()),
        crate::config::KeyringRead::Absent | crate::config::KeyringRead::Unavailable => None,
    };
    let any_valid = [keyring, file]
        .into_iter()
        .flatten()
        .any(|value| device_address_from_priv_hex(value).is_ok());
    if any_valid {
        return Err(RESET_REFUSED_VALID_KEY.to_string());
    }
    // Com o keyring fora, "sem chave" seria falso: ela pode estar lá, e gravar
    // uma nova por cima a destruiria (P117).
    if unavailable {
        return Err(RESET_REFUSED_KEYRING_UNAVAILABLE.to_string());
    }
    if keyring.is_none() && file.is_none() {
        return Err(RESET_REFUSED_NO_KEY.to_string());
    }
    let mut backup = String::new();
    if let Some(value) = keyring {
        backup.push_str(&format!("keyring: {value}\n"));
    }
    if let Some(value) = file {
        backup.push_str(&format!("file: {value}\n"));
    }
    Ok(backup)
}

/// Redefine uma device key INVÁLIDA (P112) e devolve o endereço da nova.
///
/// Só age se `plan_device_key_reset` permitir; com chave válida em qualquer um
/// dos dois lugares recusa e não toca em nada. O valor descartado vai para
/// `<arquivo>.invalid` (0600) ANTES de qualquer remoção: se o backup falhar,
/// nada se perde. Depois apaga o arquivo e a entrada do keyring (senão o
/// keyring ruim continuaria vencendo a chave nova em
/// `config::get_keyring_or_file`) e grava uma chave nova.
///
/// Segura `lock_device_key()` do começo ao fim, como `get_or_create`: sem isso
/// uma leitura concorrente poderia gerar outra chave no meio da troca.
fn reset_invalid_device_key_at(
    service: &str,
    account: &str,
    path: &std::path::Path,
) -> Result<String, String> {
    reset_invalid_device_key_at_with(service, account, path, || {})
}

/// Miolo de `reset_invalid_device_key_at`. `after_plan` roda depois que a
/// decisão permitiu a redefinição e antes de qualquer escrita, ainda com o
/// lock preso: é a costura que deixa um teste observar o lock por dentro, sem
/// depender de tempo. Em produção é `|| {}`.
fn reset_invalid_device_key_at_with(
    service: &str,
    account: &str,
    path: &std::path::Path,
    after_plan: impl FnOnce(),
) -> Result<String, String> {
    let _guard = lock_device_key();

    // Um valor só de espaços vale "sem entrada", como o filtro de antes.
    let keyring_read = match crate::config::read_keyring(service, account) {
        crate::config::KeyringRead::Found(value) if value.trim().is_empty() => {
            crate::config::KeyringRead::Absent
        }
        crate::config::KeyringRead::Found(value) => {
            crate::config::KeyringRead::Found(value.trim().to_string())
        }
        other => other,
    };
    let file_value = if path.exists() {
        Some(
            std::fs::read_to_string(path)
                .map_err(|e| e.to_string())?
                .trim()
                .to_string(),
        )
    } else {
        None
    };

    let backup = plan_device_key_reset(&keyring_read, file_value.as_deref())?;
    after_plan();

    let file_name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "device.key".to_string());
    let backup_path = path.with_file_name(format!("{file_name}.invalid"));
    crate::config::write_secret_file(&backup_path, backup.as_bytes())?;

    if path.exists() {
        std::fs::remove_file(path).map_err(|e| e.to_string())?;
    }
    if let Ok(entry) = Entry::new(service, account) {
        let _ = entry.delete_password();
    }

    let signing_key = SigningKey::generate();
    let hex = hex::encode(signing_key.to_bytes());
    crate::config::set_keyring_or_file(service, account, path, &hex)?;
    device_address_from_priv_hex(&hex)
}

/// Recusas fixas de `device_key_create_in_file_at_with` (P117, item 7); testes
/// e UI as comparam por igualdade.
const CREATE_REFUSED_KEYRING_RESPONDED: &str = "device key creation refused: the OS keyring responded, so use the normal flow";
const CREATE_REFUSED_FILE_EXISTS: &str = "device key creation refused: a device key file already exists";

/// Decide se a chave do device pode ser criada em arquivo (P117, item 7).
/// Função pura. Só vale com o keyring SEM responder (`Unavailable`) e sem
/// nenhum `device.key`, válido ou não: com o keyring respondendo, o caminho é
/// o normal (`get_or_create_device_key`); com arquivo, criar por cima o
/// destruiria (o arquivo inválido tem a saída do P112, o reset).
fn plan_device_key_create_in_file(
    keyring: &crate::config::KeyringRead,
    file_exists: bool,
) -> Result<(), String> {
    if *keyring != crate::config::KeyringRead::Unavailable {
        return Err(CREATE_REFUSED_KEYRING_RESPONDED.to_string());
    }
    if file_exists {
        return Err(CREATE_REFUSED_FILE_EXISTS.to_string());
    }
    Ok(())
}

/// Gera a PRIMEIRA chave do device em arquivo (0600), para quem não tem
/// keyring (P117, item 7), e devolve o endereço dela.
///
/// Grava DIRETO em arquivo, sem `set_keyring_or_file`: aquela função tenta o
/// keyring antes, e um keyring só bloqueado pode aceitar o `set_password` e
/// guardar a chave nova por cima da antiga, sem a pessoa ter escolhido o
/// arquivo. Segura `lock_device_key()` da leitura à gravação, como o
/// `get_or_create`. `after_read` roda depois da decisão e antes de gerar, com o
/// lock preso: é a costura dos testes; em produção é `|| {}`.
fn device_key_create_in_file_at_with(
    service: &str,
    account: &str,
    path: &std::path::Path,
    after_read: impl FnOnce(),
) -> Result<String, String> {
    let _guard = lock_device_key();
    let keyring = crate::config::read_keyring(service, account);
    // `try_exists`: um erro de permissão no `stat` não vira "não existe".
    let file_exists = path.try_exists().map_err(|e| e.to_string())?;
    plan_device_key_create_in_file(&keyring, file_exists)?;
    after_read();

    let signing_key = SigningKey::generate();
    let hex = hex::encode(signing_key.to_bytes());
    // Sem substituir: o lock só vale dentro do processo, e outro processo (ou
    // um arquivo criado depois da decisão) não pode ter a chave apagada.
    crate::config::write_secret_file_new(path, hex.as_bytes()).map_err(|e| {
        if path.exists() {
            CREATE_REFUSED_FILE_EXISTS.to_string()
        } else {
            e
        }
    })?;
    device_address_from_priv_hex(&hex)
}

/// Cria a chave do device em arquivo, por escolha explícita da pessoa, quando o
/// keyring não responde e não existe nenhuma chave (P117, item 7).
#[tauri::command]
fn device_key_create_in_file() -> Result<String, String> {
    let path = fallback_key_path()?;
    device_key_create_in_file_at_with(SERVICE, ACCOUNT, &path, || {})
}

/// Redefine a chave do device quando ela está inválida (P112). Recusa se
/// existir uma chave utilizável. Devolve o endereço da chave nova, que precisa
/// ser registrada de novo no `DeviceRegistry`.
#[tauri::command]
fn device_key_reset() -> Result<String, String> {
    let path = fallback_key_path()?;
    reset_invalid_device_key_at(SERVICE, ACCOUNT, &path)
}

/// Assina um hash de 32 bytes já pronto com o prefixo EIP-191 personal_sign
/// (keccak256("\x19Ethereum Signed Message:\n32" + hash)) — o mesmo
/// procedimento que `TruthIDAccount._validateSignature` espera pra
/// reconhecer a device key, seja o hash de uma sessão (`SessionRegistry`)
/// ou de uma UserOperation ERC-4337. Função pura (sem I/O de keyring), pra
/// poder ser testada com uma chave conhecida sem tocar o keyring do SO —
/// `sign_session_hash`/`sign_user_op_hash` (comandos Tauri) só buscam a
/// device key e formatam a saída.
fn sign_eip191_hash_raw(
    priv_bytes: &[u8],
    hash_bytes: &[u8],
) -> Result<(k256::ecdsa::Signature, k256::ecdsa::RecoveryId), String> {
    if hash_bytes.len() != 32 {
        return Err(format!("hash must be 32 bytes, got {}", hash_bytes.len()));
    }
    let signing_key = signing_key_from_priv_bytes(priv_bytes)?;

    let prefix = b"\x19Ethereum Signed Message:\n32";
    let mut msg = Vec::with_capacity(prefix.len() + 32);
    msg.extend_from_slice(prefix);
    msg.extend_from_slice(hash_bytes);
    let digest = Keccak256::digest(&msg);

    Ok(signing_key.sign_prehash_recoverable(&digest))
}

/// Signs a 32-byte session hash for on-chain createSession.
/// The contract verifies: ecrecover(keccak256("\x19Ethereum Signed Message:\n32" + hash), v, r, s) == devicePubKey
/// Returns (r, s, v) as separate values so the caller can pass them as distinct ABI arguments.
#[tauri::command]
fn sign_session_hash(hash: String) -> Result<(String, String, u8), String> {
    sign_session_hash_with(&hash, get_device_key_hex)
}

/// Miolo de `sign_session_hash` com o LEITOR da chave guardada injetado (P123 11b). O hash é
/// decodificado ANTES de ler a chave, como sempre foi: com hash inválido o keyring nem é aberto
/// (`get_device_key_hex` pega o mutex e GERA uma chave se não houver), e o erro é o do hash.
/// Por isso recebe o leitor, e não a chave: passar `&get_device_key_hex()?` como argumento
/// leria o keyring antes de o miolo ver o hash.
fn sign_session_hash_with(
    hash: &str,
    read_priv_hex: impl FnOnce() -> Result<String, String>,
) -> Result<(String, String, u8), String> {
    let hash_bytes =
        hex::decode(hash.trim_start_matches("0x")).map_err(|e| format!("invalid hash hex: {e}"))?;
    let priv_bytes = decode_device_key_hex(&read_priv_hex()?)?;
    let (signature, recovery_id) = sign_eip191_hash_raw(&priv_bytes, &hash_bytes)?;

    let sig_bytes = signature.to_bytes();
    let r = format!("0x{}", hex::encode(&sig_bytes[..32]));
    let s = format!("0x{}", hex::encode(&sig_bytes[32..]));
    let v = recovery_id.to_byte() + 27u8;

    Ok((r, s, v))
}

/// Assina o hash de uma UserOperation ERC-4337 v0.7 com a device key — mesmo
/// procedimento de `sign_session_hash`, hash de aplicação diferente (dá ao
/// Desktop a mesma capacidade que o Mobile já tem via
/// `DeviceKeyService.signHash`, ver `mobile/lib/services/user_operation_signer.dart`).
/// Devolve a assinatura já concatenada em 65 bytes hex (r||s||v), formato
/// que o campo `signature` da UserOp espera direto, sem re-split do lado TS.
#[tauri::command]
fn sign_user_op_hash(hash: String) -> Result<String, String> {
    sign_user_op_hash_with(&hash, get_device_key_hex)
}

/// Miolo de `sign_user_op_hash` com o leitor da chave injetado (P123 11b); mesma ordem de
/// `sign_session_hash_with`: hash primeiro, keyring depois.
fn sign_user_op_hash_with(
    hash: &str,
    read_priv_hex: impl FnOnce() -> Result<String, String>,
) -> Result<String, String> {
    let hash_bytes =
        hex::decode(hash.trim_start_matches("0x")).map_err(|e| format!("invalid hash hex: {e}"))?;
    let priv_bytes = decode_device_key_hex(&read_priv_hex()?)?;
    let (signature, recovery_id) = sign_eip191_hash_raw(&priv_bytes, &hash_bytes)?;

    let v = recovery_id.to_byte() + 27u8;
    Ok(format!("0x{}{:02x}", hex::encode(signature.to_bytes()), v))
}

/// Lista todas as entradas do vault local (decifrado em memória).
#[tauri::command]
fn vault_list_entries() -> Result<Vec<vault::VaultEntry>, String> {
    Ok(vault::load()?.entries)
}

/// Cria ou atualiza uma entrada do vault.
/// Se `entry.id` estiver vazio, gera um novo id. Persiste em disco.
/// `expected_updated_at` é o `updated_at` que a tela viu ao abrir o formulário:
/// se a entrada mudou desde então, nada é gravado.
#[tauri::command]
fn vault_upsert_entry(
    entry: vault::VaultEntry,
    expected_updated_at: Option<u64>,
) -> Result<vault::VaultEntry, String> {
    let _guard = vault::lock_vault();
    let mut v = vault::load()?;
    let saved = v.upsert_expecting(entry, expected_updated_at)?;
    vault::save(&v)?;
    Ok(saved)
}

/// Remove uma entrada do vault pelo id. Persiste em disco.
#[tauri::command]
fn vault_delete_entry(id: String) -> Result<(), String> {
    let _guard = vault::lock_vault();
    let mut v = vault::load()?;
    v.delete(&id);
    vault::save(&v)
}

/// Lista os nomes de perfis criados pelo usuário.
#[tauri::command]
fn vault_list_profiles() -> Result<Vec<String>, String> {
    Ok(vault::load()?.profile_names)
}

/// Carrega o vault uma única vez e retorna tudo que a UI precisa
/// (entries, permissions, profiles, pending_changes) — elimina 4
/// decripts redundantes que `loadAll()` fazia antes (bug #26).
#[derive(Serialize)]
struct VaultLoadAllResult {
    entries: Vec<vault::VaultEntry>,
    permissions: Vec<vault::DeviceVaultPermission>,
    profiles: Vec<String>,
    pending_changes: u64,
}

#[tauri::command]
fn vault_load_all() -> Result<VaultLoadAllResult, String> {
    let vault = vault::load()?;
    // Achado #2 do /code-review (Sessão 140): antes, uma falha em
    // `pending_changes_from` (ex: `vault.published.enc` corrompido/truncado,
    // ou cifrado com uma chave antiga) propagava com `?` e derrubava a
    // resposta inteira — o catch genérico do `loadAll()` na UI ("sem vault
    // ainda — tudo vazio é ok") escondia a lista de entradas real, mesmo com
    // o vault principal já carregado com sucesso na linha acima. Contagem de
    // pendências é só um dado auxiliar pra UI — nunca deve poder apagar o
    // vault da tela.
    let pending_changes = vault::pending_changes_from(&vault).unwrap_or_else(|e| {
        eprintln!("vault_load_all: pending_changes_from falhou, usando 0: {e}");
        0
    });
    Ok(VaultLoadAllResult {
        pending_changes,
        entries: vault.entries,
        permissions: vault.device_permissions,
        profiles: vault.profile_names,
    })
}

/// Cria um novo perfil (nome livre). Persiste em disco.
#[tauri::command]
fn vault_add_profile(name: String) -> Result<(), String> {
    let _guard = vault::lock_vault();
    let mut v = vault::load()?;
    v.add_profile(&name);
    vault::save(&v)
}

/// Renomeia um perfil e atualiza em cascata as entradas que o usam. Persiste em disco.
#[tauri::command]
fn vault_rename_profile(old_name: String, new_name: String) -> Result<(), String> {
    let _guard = vault::lock_vault();
    let mut v = vault::load()?;
    v.rename_profile(&old_name, &new_name);
    vault::save(&v)
}

/// Remove um perfil e limpa a tag das entradas que o usam. Persiste em disco.
#[tauri::command]
fn vault_delete_profile(name: String) -> Result<(), String> {
    let _guard = vault::lock_vault();
    let mut v = vault::load()?;
    v.delete_profile(&name);
    vault::save(&v)
}

/// Cifra a chave do vault com a chave pública de um device (ECIES secp256k1)
/// para compartilhamento durante o pareamento.
///
/// Recebe a chave pública não-comprimida do device (hex, 130 chars = 65 bytes)
/// e retorna o blob cifrado em Base64:
///   ephemeral_pubkey(33 bytes comprimida) || nonce(12) || ciphertext+tag
///
/// O device destino usa sua chave privada para fazer ECDH com a ephemeral_pubkey,
/// derivar a mesma chave AES e decifrar a vault_key.
#[tauri::command]
fn encrypt_vault_key_for_device(device_pubkey_hex: String) -> Result<String, String> {
    let vault_key = get_current_vault_key_strict()?;
    encrypt_bytes_for_device(&vault_key, &device_pubkey_hex)
}

/// Igual a `encrypt_vault_key_for_device`, mas cifra uma chave explícita em
/// vez de ler `get_vault_key()` — usada pela rotação de DEK: a chave nova
/// ainda não foi commitada localmente (keyring/disco) no momento em que
/// precisamos cifrá-la pra cada device restante, então não dá pra depender
/// de `get_current_vault_key_strict()` encontrá-la.
#[tauri::command]
fn encrypt_key_for_device(key_hex: String, device_pubkey_hex: String) -> Result<String, String> {
    let key_bytes = hex::decode(key_hex.trim_start_matches("0x")).map_err(|e| e.to_string())?;
    if key_bytes.len() != 32 {
        return Err("key must be 32 bytes".to_string());
    }
    encrypt_bytes_for_device(&key_bytes, &device_pubkey_hex)
}

/// Gera uma chave AES-256 aleatória nova, sem persistir nada — usada como
/// primeiro passo da rotação de DEK no lado TS, que precisa cifrar a chave
/// nova pra cada device restante (`encrypt_key_for_device`) ANTES de
/// commitá-la localmente (`rotate_vault_key`, chamado só depois que todas as
/// cifras ECIES tiverem sucesso — ver nota em `rotate_vault_key`).
#[tauri::command]
fn generate_vault_key_hex() -> String {
    hex::encode(vault::generate_vault_key())
}

/// Os 3 textos fixos de uma chave de criptografia do APARELHO (a que se cola na tela de pareamento)
/// recusada por `encrypt_bytes_for_device`: não é hex, tamanho errado, fora da curva. A tela decide a
/// causa "chave do aparelho inválida" por estes textos (`isDevicePubkeyInvalidError`, P123 11c5 a'2);
/// um teste do front os lê daqui, então mudar um deles sem mudar a regex derruba o teste.
/// O erro cru do `hex` muda de texto conforme o defeito (`Invalid character 'g' at position 5`, `Odd
/// number of digits`) e com a versão do crate; a tela precisa de uma frase estável para reconhecer a causa.
pub(crate) const INVALID_DEVICE_PUBKEY_HEX: &str = "the device encryption key is not valid hex";
pub(crate) const DEVICE_PUBKEY_LENGTH_ERROR: &str =
    "device_pubkey must be 33-byte (compressed) or 65-byte (uncompressed) secp256k1 key";
pub(crate) const INVALID_DEVICE_PUBKEY_POINT: &str = "invalid public key";

// Lógica pura (sem keyring/filesystem) extraída de encrypt_vault_key_for_device
// pra poder testar o round-trip ECIES sem precisar mockar get_vault_key().
fn encrypt_bytes_for_device(vault_key: &[u8], device_pubkey_hex: &str) -> Result<String, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use truthid_ecies::EciesError;

    let pubkey_hex = device_pubkey_hex.trim_start_matches("0x");
    let pubkey_bytes =
        hex::decode(pubkey_hex).map_err(|_| INVALID_DEVICE_PUBKEY_HEX.to_string())?;

    if pubkey_bytes.len() != 33 && pubkey_bytes.len() != 65 {
        return Err(DEVICE_PUBKEY_LENGTH_ERROR.to_string());
    }

    // A cifra (ECDH, SHA-256 da chave AES, AES-256-GCM, formato do blob) vive em `truthid-ecies`
    // (ADR 0001). Aqui ficam só o hex, o base64 e o texto dos erros.
    let blob = truthid_ecies::encrypt(vault_key, &pubkey_bytes).map_err(|e| match e {
        EciesError::InvalidPublicKey => INVALID_DEVICE_PUBKEY_POINT.to_string(),
        _ => "ECIES encrypt failed".to_string(),
    })?;

    Ok(STANDARD.encode(blob))
}

// Lado inverso de `encrypt_bytes_for_device` — decifra um blob ECIES
// endereçado a este device com a própria chave privada. Extraído do que já
// era reimplementado inline nos testes de round-trip (ver `mod tests`) pra
// virar uma função de verdade: a rotação de DEK precisa que um device que
// NÃO iniciou a revogação consiga receber a chave nova redistribuída por
// quem revogou (antes desta função, o Desktop só sabia enviar, nunca
// receber — o mobile já tinha essa capacidade via
// `EciesService.decrypt`/`decryptVaultKeyFromPairing`).
fn decrypt_bytes_for_device(blob_b64: &str, device_priv_hex: &str) -> Result<Vec<u8>, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use truthid_ecies::EciesError;
    use zeroize::Zeroizing;

    let blob = STANDARD.decode(blob_b64).map_err(|e| e.to_string())?;

    // Os bytes da chave privada (e a cópia de 32 bytes) são zerados ao sair da função.
    // O helper já tira BOM, espaço e UM `0x`/`0X`; um `trim_start_matches("0x")` antes dele
    // aceitava aqui chaves que o endereço, a assinatura e o reset recusam (P123 11a).
    let priv_bytes = Zeroizing::new(decode_device_key_hex(device_priv_hex)?);
    // Valida tamanho e escalar com o texto de erro que o desktop já tinha; o crate repete a
    // checagem do escalar, mas a conversão para `[u8; 32]` só cabe depois desta.
    signing_key_from_priv_bytes(&priv_bytes)?;
    let secret: Zeroizing<[u8; 32]> = Zeroizing::new(
        priv_bytes
            .as_slice()
            .try_into()
            .map_err(|_| "device key must be 32 bytes".to_string())?,
    );

    truthid_ecies::decrypt(&blob, &secret).map_err(|e| match e {
        EciesError::BlobTooShort => "blob too short for ECIES format".to_string(),
        EciesError::InvalidPublicKey => "invalid ephemeral public key".to_string(),
        // `InvalidSecretKey` não chega aqui: `signing_key_from_priv_bytes` já recusou o escalar.
        _ => "ECIES decrypt failed".to_string(),
    })
}

/// Decifra um blob ECIES endereçado a este device (chave privada via
/// `get_device_key_hex()`) e substitui a vault key local pela decifrada.
/// Usado quando outro device redistribui uma DEK nova depois de revogar
/// alguém — mesmo formato de blob que `encrypt_vault_key_for_device` produz,
/// só no sentido inverso. Não re-lê nada on-chain: quem chama já obteve o
/// blob (ex: de `deviceVaultKeys` via leitura pública, gratuita).
#[tauri::command]
fn decrypt_and_set_vault_key(blob_b64: String) -> Result<(), String> {
    let priv_hex = get_device_key_hex()?;
    let plaintext = decrypt_bytes_for_device(&blob_b64, &priv_hex)?;
    if plaintext.len() != 32 {
        return Err("decrypted vault key must be 32 bytes".to_string());
    }
    let mut key = [0u8; 32];
    key.copy_from_slice(&plaintext);
    set_vault_key(&key)
}

/// Gera uma DEK nova, re-cifra o vault local inteiro sob ela
/// (`vault::rotate_vault_key` — vault principal, campos de cartão e blobs de
/// documento) e devolve a chave nova em hex. Quem chama (frontend) usa esse
/// valor pra cifrar via `encrypt_vault_key_for_device` para cada device que
/// permanece ativo, chama `updateDeviceVaultKey` on-chain pra cada um, e só
/// então publica o vault re-cifrado (`vault_publish`) — esta função só cuida
/// da parte local, não toca em rede nem em contrato.
/// Commita localmente (keyring + `vault.enc` + documentos) uma chave nova
/// já conhecida — `new_key_hex` vem de `generate_vault_key_hex()`, gerada
/// ANTES desta chamada e já cifrada via `encrypt_key_for_device` pra cada
/// device restante. Ordem importa (achado real, P54/Sessão 205): a versão
/// anterior desta função gerava a chave nova E já commitava localmente
/// antes de tentar cifrar pra cada device — se a cifra falhasse no meio
/// (como sempre falhava, bug separado do endereço vs. chave pública crua),
/// o Desktop já tinha rotacionado local e ficava dessincronizado do que
/// estava publicado on-chain, sem nenhuma transação ter sido enviada. Agora
/// quem chama só invoca isto depois que TODAS as cifras ECIES pros devices
/// restantes já tiverem sucesso.
#[tauri::command]
async fn rotate_vault_key(app: tauri::AppHandle, new_key_hex: String) -> Result<(), String> {
    let bytes = hex::decode(new_key_hex.trim_start_matches("0x")).map_err(|e| e.to_string())?;
    if bytes.len() != 32 {
        return Err("new key must be 32 bytes".to_string());
    }
    let mut new_key = [0u8; 32];
    new_key.copy_from_slice(&bytes);
    // Espera a publicação em andamento terminar; a troca em si volta para a
    // thread principal. Os comandos síncronos, inclusive os que gravam o cofre,
    // rodam nela: assim nenhum cruza com a rotação, e fechar a janela só é
    // atendido depois. Lido no `wry` 0.57.4 para Linux
    // (`webkitgtk/web_context.rs`) e Windows (`webview2/mod.rs`); no macOS não.
    // Os documentos publicados sem cópia local são baixados antes (P160.11): só
    // o remoto, na chave antiga, deixaria de abrir depois da troca.
    vault::with_publish_lock(async move {
        let missing = on_main_thread(app.clone(), missing_documents).await?;
        let main = app.clone();
        vault::prefetch_documents(
            missing,
            fetch_document,
            |blob| vault::decrypt(blob).is_ok(),
            move |document, blob| cache_on_main_thread(main.clone(), document, blob),
        )
        .await?;
        on_main_thread(app, move || vault::rotate_vault_key(&new_key)).await
    })
    .await
}

/// Só na thread principal: `load()` pode gravar.
fn missing_documents() -> Result<Vec<vault::MissingDocument>, String> {
    vault::missing_documents(&vault::load()?, |id| {
        Ok(vault::read_document_blob(id)?.is_some())
    })
}

/// O que veio da rede só entra no cache depois de reconferido na thread
/// principal: durante o download a pessoa pode ter anexado outro arquivo.
async fn cache_on_main_thread(
    app: tauri::AppHandle,
    document: vault::MissingDocument,
    blob: Vec<u8>,
) -> Result<(), String> {
    on_main_thread(app, move || vault::cache_if_still_missing(&document, &blob)).await
}

/// Roda `work` na thread principal e espera o resultado.
async fn on_main_thread<T: Send + 'static>(
    app: tauri::AppHandle,
    work: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let (done, result) = tokio::sync::oneshot::channel();
    app.run_on_main_thread(move || {
        // Só falha se quem esperava desistiu.
        let _ = done.send(work());
    })
    .map_err(|e| e.to_string())?;
    result.await.map_err(|e| e.to_string())?
}

/// Cifra dados com AES-256-GCM usando a chave do vault.
/// Entrada: plaintext em Base64. Saída: blob cifrado em Base64 (nonce+cipher+tag).
#[tauri::command]
fn vault_encrypt(plaintext_b64: String) -> Result<String, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    let plaintext = STANDARD.decode(&plaintext_b64).map_err(|e| e.to_string())?;
    let blob = vault::encrypt(&plaintext)?;
    Ok(STANDARD.encode(blob))
}

/// Resultado de uma publicação de storage (Arweave ou IPFS legado): CID/ponteiro
/// obtido, hash do conteúdo (pro contrato) e listas de providers que tiveram
/// sucesso ou falha — nome/campos genéricos porque é compartilhado por
/// `arweave::publish_manifest*`/`publish_vault_entry*`/`publish_document*`/`publish_pinned_content*`.
#[derive(Serialize, serde::Deserialize, Debug)]
pub(crate) struct PublishResult {
    pub cid: String,
    pub content_hash: String,
    pub providers_ok: Vec<String>,
    pub providers_failed: Vec<String>,
}

/// Publica o vault local e retorna o CID (ponteiro) e o content hash
/// (keccak256) para o frontend registrar no VaultRegistry.
///
/// Fase 15.7: antes de publicar o blob principal, publica separadamente cada
/// documento (cache local cifrado) que ainda não tem `cid` ou cujo conteúdo
/// local mudou desde a última publicação — o blob do vault carrega só o
/// ponteiro (`cid`/`content_hash`), nunca o conteúdo do documento em si,
/// então documentos grandes não inflam o sync de edições não relacionadas
/// (ver project/PHASE.md, 15.7).
///
/// Vault por-entrada: generaliza o mesmo princípio dos documentos pra todas
/// as entradas. O CID que vai pro `VaultRegistry` não aponta mais pro vault
/// inteiro — aponta pra um manifesto pequeno (`entryId -> cid/contentHash`).
/// O publish só reaproveita a ref do último manifesto quando a entrada ainda
/// existe no cofre e o blob em cache bate com a ref e com a entrada atual
/// (`entry_blob_matches_ref`); o que não verifica ganha um blob novo no
/// Arweave, e entrada removida só sai do mapa de refs. Isso também É a
/// migração pra quem nunca publicou nesse esquema — sem manifesto anterior,
/// toda entrada é publicada uma vez só (lazy upgrade, mesmo precedente da
/// migração IPFS->Arweave, sem script de migração em massa).
///
/// Etapa 2 da migração de storage (ver `project/ROADMAP.md`): documentos e
/// entradas vão pro Arweave (upload em chunks cobre os até 50MB permitidos
/// nos documentos). Exige wallet Arweave configurada e financiada — sem
/// fallback pro IPFS, corte direto. `cid`s Arweave saem prefixados
/// `"ar://"`; `cid`s IPFS (vaults/documentos publicados antes da migração
/// pro Arweave) continuam sem prefixo — ver dispatch em
/// `vault_document_read`.
#[tauri::command]
async fn vault_publish() -> Result<PublishResult, String> {
    let path = vault::vault_path()?;
    if !path.exists() {
        return Err(
            "vault ainda não existe — adicione ao menos uma entrada antes de publicar".to_string(),
        );
    }

    vault::with_publish_lock(publish_current_vault()).await
}

/// Carrega o cofre e publica. Só chamar com a trava de publicação: o `load()`
/// vem depois dela para quem esperou uma rotação ler o cofre novo.
async fn publish_current_vault() -> Result<PublishResult, String> {
    use storage::VaultStorageProvider as _;

    // Grava antes dos uploads o que o `load()` migra: enquanto o `vault.enc`
    // tiver documento embutido, cada leitura recifra a cópia local, e o
    // arquivo enviado deixaria de bater com ela (envio pago duas vezes). Sem
    // cópia local esta gravação é pulada, para não descartar o único conteúdo.
    // P160/P169: falha na gravação do documento legado faz o `load()` falhar
    // com o `file_data` intacto no `vault.enc`.
    let mut v = {
        let _guard = vault::lock_vault();
        let v = vault::load()?;
        let cached = |id: &str| matches!(vault::read_document_blob(id), Ok(Some(_)));
        if vault::unpinned_documents_are_cached(&v, cached) {
            vault::save(&v)?;
        }
        v
    };
    // Único provider por enquanto; a escolha por identidade entra com o Git.
    storage::ArweaveProvider.publish(&mut v).await
}

/// Cifra e grava localmente o conteúdo (em claro, Base64) do documento de
/// uma entrada — o envio de verdade só acontece no próximo `vault_publish`
/// (Fase 15.7). Chamado pela UI depois de salvar a entrada. O ponteiro do
/// arquivo anterior é apagado na mesma tomada da trava.
#[tauri::command]
fn vault_document_write(entry_id: String, content_b64: String) -> Result<(), String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    let plaintext = STANDARD.decode(&content_b64).map_err(|e| e.to_string())?;
    let _guard = vault::lock_vault();
    // Lido antes da gravação: a migração do `load()` regravaria o arquivo.
    let mut v = vault::load()?;
    vault::write_document_blob(&entry_id, &plaintext)?;
    if v.forget_document_pointer(&entry_id) {
        vault::save(&v)?;
    }
    Ok(())
}

/// Prazo de conexão e de silêncio no download de um documento. O download segura
/// a trava de publicação, então há também um teto total e um de tamanho.
const DOCUMENT_IDLE_TIMEOUT_SECS: u64 = 30;
const DOCUMENT_TOTAL_TIMEOUT_SECS: u64 = 600;
/// O app aceita documentos de até 50 MB; sobra para a cifra e para folga.
const DOCUMENT_MAX_BYTES: usize = 64 * 1024 * 1024;

fn document_client(idle: std::time::Duration) -> reqwest::Client {
    reqwest::Client::builder()
        .connect_timeout(idle)
        .read_timeout(idle)
        .timeout(std::time::Duration::from_secs(DOCUMENT_TOTAL_TIMEOUT_SECS))
        .build()
        .expect("configuração estática de client HTTP nunca falha")
}

/// GET que desiste se o corpo passar de `max` bytes.
async fn fetch_limited(client: &reqwest::Client, url: &str, max: usize) -> Result<Vec<u8>, String> {
    let mut response = client.get(url).send().await.map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err(format!("GET retornou {}", response.status()));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|e| e.to_string())? {
        if body.len() + chunk.len() > max {
            return Err("o documento passa do tamanho máximo".to_string());
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

/// Baixa o blob cifrado de um documento. Quem chama confere o hash.
async fn fetch_document(cid: String) -> Result<Vec<u8>, String> {
    let client = document_client(std::time::Duration::from_secs(DOCUMENT_IDLE_TIMEOUT_SECS));
    match storage::PointerKind::of(&cid) {
        storage::PointerKind::Arweave => {
            let txid = cid
                .strip_prefix(storage::pointer::ARWEAVE_PREFIX)
                .unwrap_or(&cid);
            let url = format!("{}/{txid}", arweave::ARWEAVE_DEFAULT_NODE);
            fetch_limited(&client, &url, DOCUMENT_MAX_BYTES).await
        }
        storage::PointerKind::LegacyIpfs => {
            let mut errors = Vec::new();
            for gateway in ipfs::GATEWAYS {
                let url = format!("{gateway}{cid}");
                match fetch_limited(&client, &url, DOCUMENT_MAX_BYTES).await {
                    Ok(blob) => return Ok(blob),
                    Err(e) => errors.push(format!("{gateway}: {e}")),
                }
            }
            Err(format!(
                "todos os gateways IPFS falharam: {}",
                errors.join("; ")
            ))
        }
        // Documento de vault Git mora no repo, não num CID remoto.
        storage::PointerKind::Git => {
            Err("documento sem conteúdo local e o ponteiro é do tipo Git — \
             sincronize o repositório antes de abrir"
                .to_string())
        }
    }
}

/// Lê o conteúdo (em claro, Base64) do documento de uma entrada — cache
/// local primeiro (rápido, offline); se ausente (documento adicionado em
/// outro device e nunca buscado aqui), busca pelo `cid` — Arweave se
/// prefixado `"ar://"` (Etapa 2), IPFS caso contrário (gateway público) —,
/// confere `content_hash` antes de decifrar (mesmo padrão defensivo do
/// `VaultSyncService.sync()` no Mobile), e grava no cache local pra próxima
/// vez.
#[tauri::command]
async fn vault_document_read(
    app: tauri::AppHandle,
    entry_id: String,
    cid: Option<String>,
    content_hash: Option<String>,
) -> Result<String, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};

    if let Some(blob) = vault::read_document_blob(&entry_id)? {
        return Ok(STANDARD.encode(vault::decrypt(&blob)?));
    }
    let cid = cid.ok_or_else(|| {
        "documento sem conteúdo local e sem cid — nunca foi publicado".to_string()
    })?;
    let fetched = fetch_document(cid.clone()).await?;
    if let Some(expected) = &content_hash {
        let actual = ipfs::keccak256_hex(&fetched);
        if &actual != expected {
            return Err("hash do documento não bate — blob corrompido ou adulterado".to_string());
        }
    }
    // Decifra antes de guardar: uma cópia que não abre travaria a rotação, e a
    // baixada sob a chave antiga apagaria a que a rotação acabou de recifrar.
    let plaintext = vault::decrypt(&fetched)?;
    let document = vault::MissingDocument {
        entry_id,
        name: String::new(),
        cid,
        content_hash,
    };
    // Guardar é conveniência: o documento já decifrado é devolvido de todo modo.
    if let Err(e) = cache_on_main_thread(app, document, fetched).await {
        eprintln!("could not cache a downloaded document: {e}");
    }
    Ok(STANDARD.encode(plaintext))
}

/// Quantas edições locais ainda não foram publicadas no IPFS.
/// 0 = vault está em sync com o último "Enviar".
#[tauri::command]
fn vault_pending_changes() -> Result<u64, String> {
    vault::pending_changes()
}

/// Retorna a config do bundler Pimlico (chave de API + rede) usada pra
/// assinar/enviar UserOperations via device key.
#[tauri::command]
fn get_bundler_config() -> Result<bundler::BundlerConfig, String> {
    bundler::load_config()
}

/// Salva a config do bundler Pimlico.
#[tauri::command]
fn save_bundler_config(config: bundler::BundlerConfig) -> Result<(), String> {
    bundler::save_config(&config)
}

/// Retorna a permissão canWriteVault de cada device — mora dentro do próprio
/// vault desde a Sessão 97 (antes era um arquivo local separado), pra viajar
/// no blob sincronizado e o Mobile conseguir ler a própria permissão.
#[tauri::command]
fn vault_get_device_permissions() -> Result<Vec<vault::DeviceVaultPermission>, String> {
    Ok(vault::load()?.device_permissions)
}

/// Define ou atualiza a permissão canWriteVault de um device (por pubKey).
/// Persiste em disco.
#[tauri::command]
fn vault_set_device_permission(pub_key: String, can_write: bool) -> Result<(), String> {
    let _guard = vault::lock_vault();
    let mut v = vault::load()?;
    v.set_device_permission(&pub_key, can_write);
    vault::save(&v)
}

/// Marca/desmarca uma entrada como favorita. Comando dedicado (não
/// vault_upsert_entry) pra não renovar updated_at só por causa do toggle —
/// mesmo motivo de vault_set_device_permission.
#[tauri::command]
fn vault_set_favorite(id: String, favorite: bool) -> Result<(), String> {
    let _guard = vault::lock_vault();
    let mut v = vault::load()?;
    if !v.set_favorite(&id, favorite) {
        return Err(format!("vault entry not found: {id}"));
    }
    vault::save(&v)
}

/// Decifra um blob gerado por vault_encrypt.
/// Entrada: blob em Base64. Saída: plaintext em Base64.
#[tauri::command]
fn vault_decrypt(blob_b64: String) -> Result<String, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    let blob = STANDARD.decode(&blob_b64).map_err(|e| e.to_string())?;
    let plaintext = vault::decrypt(&blob)?;
    Ok(STANDARD.encode(plaintext))
}

/// Insere a wallet Arweave local (JWK JSON, string opaca) como campo extra
/// no ENVELOPE do backup — nunca no struct `Vault` em si (que é o mesmo
/// tipo publicado no Arweave e sincronizado entre devices pareados; um
/// campo lá vazaria a chave privada pro ledger público e pro canal de
/// pareamento). `wallet_json` é `None` quando não há wallet local — nesse
/// caso o Value não é alterado, backups continuam idênticos aos de antes
/// desta mudança.
fn splice_arweave_wallet_into_export(
    mut vault_value: serde_json::Value,
    wallet_json: Option<String>,
) -> serde_json::Value {
    if let Some(w) = wallet_json {
        if let serde_json::Value::Object(map) = &mut vault_value {
            map.insert("arweave_wallet_jwk".to_string(), serde_json::Value::String(w));
        }
    }
    vault_value
}

/// Lado inverso de `splice_arweave_wallet_into_export`: extrai
/// "arweave_wallet_jwk" do envelope de um backup, se presente — backups
/// antigos (de antes desta mudança) simplesmente não têm a chave, `None`
/// sem erro.
fn extract_arweave_wallet_from_import(vault_value: &serde_json::Value) -> Option<String> {
    vault_value
        .get("arweave_wallet_jwk")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
}

/// Mesmo padrão de `splice_arweave_wallet_into_export`, agora pra chave
/// privada (hex) da wallet local (P78, pedaço 1) — também fora do struct
/// `Vault` tipado, pelo mesmo motivo: não vazar pro schema publicado
/// on-chain/sincronizado entre devices pareados. Essa chave é o único jeito
/// de controlar a identidade até uma eventual migração pra outra wallet, daí
/// o backup ser o único mecanismo de recuperação (ver o gate de backup
/// obrigatório no frontend, `LocalWalletBackupGate.tsx`).
fn splice_local_wallet_into_export(
    mut vault_value: serde_json::Value,
    wallet_priv_hex: Option<String>,
) -> serde_json::Value {
    if let Some(k) = wallet_priv_hex {
        if let serde_json::Value::Object(map) = &mut vault_value {
            map.insert("local_wallet_private_key".to_string(), serde_json::Value::String(k));
        }
    }
    vault_value
}

fn extract_local_wallet_from_import(vault_value: &serde_json::Value) -> Option<String> {
    vault_value
        .get("local_wallet_private_key")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
}

/// Insere as wallets no envelope do backup. Uma leitura que deu `Err` (keyring
/// fora) aborta o export: omitir a wallet em silêncio gera um backup que
/// parece completo e não é (P117). `Ok(None)` (sem wallet) não altera o valor.
///
/// A ordem dos dois parâmetros de wallet (local, arweave) é a mesma de
/// `plan_wallet_import`; os tipos são idênticos, e trocá-los num chamador
/// compila e poria a chave privada local no campo da Arweave do backup.
fn splice_wallets_into_export(
    vault_value: serde_json::Value,
    local_wallet_priv_hex: Result<Option<String>, String>,
    arweave_wallet: Result<Option<String>, String>,
) -> Result<serde_json::Value, String> {
    let value = splice_arweave_wallet_into_export(vault_value, arweave_wallet?);
    Ok(splice_local_wallet_into_export(value, local_wallet_priv_hex?))
}

/// Recusa do export quando a wallet Arweave não pôde ser lida porque o keyring
/// não respondeu (P117, export parcial). Texto próprio: a UI só oferece o export
/// parcial para ESTE erro (o erro de keyring do cofre ou da wallet local, que
/// tem outro texto, não ganha a saída: ali o export parcial não resolveria).
const EXPORT_ARWEAVE_UNREADABLE: &str = "backup export refused: the Arweave wallet could not be read because the OS keyring did not respond";

/// Export parcial (P117). A wallet LOCAL nunca é omitida: ela é a chave dona da
/// conta, e um backup sem ela, dado como cumprido pelo gate, perderia a
/// identidade em silêncio. A wallet Arweave, se a leitura deu EXATAMENTE "keyring
/// fora e sem arquivo", vira `EXPORT_ARWEAVE_UNREADABLE` (recusa com texto
/// próprio) ou, com `skip`, "sem wallet Arweave" e o export segue sem ela.
/// Qualquer outro erro da Arweave continua passando (uma wallet que EXISTE e
/// não pôde ser lida não pode ser omitida em silêncio).
fn reads_for_export(
    local: Result<Option<String>, String>,
    arweave: Result<Option<String>, String>,
    skip: bool,
) -> (Result<Option<String>, String>, Result<Option<String>, String>) {
    let arweave = match arweave {
        Err(e) if e == config::KEYRING_UNAVAILABLE_ERROR => {
            if skip {
                Ok(None)
            } else {
                Err(EXPORT_ARWEAVE_UNREADABLE.to_string())
            }
        }
        other => other,
    };
    (local, arweave)
}

/// O argumento `skipUnreadableWallets` do comando: ausente vale `false`.
fn skip_requested(arg: Option<bool>) -> bool {
    arg.unwrap_or(false)
}

/// Texto fixo: depois de gravar a chave do backup no lugar da inválida, a leitura seguinte
/// ainda devolveu outra coisa (o keyring aceitou a leitura e recusou a gravação). Sem eco
/// de valor. (P123, itens 7 e 8.)
const IMPORT_LOCAL_WALLET_NOT_APPLIED: &str = "backup restore refused: the OS keyring kept the invalid local wallet key, so the key in this backup was not applied";

/// Texto fixo: na hora de gravar, o que está guardado (keyring ou arquivo) não é a chave
/// truncada que o plano usou nem a do backup. Cobre outra chave (por exemplo uma wallet
/// criada em arquivo), um arquivo ilegível e o keyring que mudou de estado, e só diz que a
/// chave LOCAL não foi gravada: a wallet Arweave do backup pode já ter sido. Algumas dessas
/// causas já existiam antes do restore e se repetem. (P123, itens 7 e 8.)
const IMPORT_LOCAL_WALLET_CHANGED: &str = "backup restore refused: the local wallet key on this device is not one this backup can replace (another key, an unreadable wallet file, or the OS keyring changed state), so the local wallet key was not written";

/// Texto fixo: a chave foi gravada, mas a releitura não conseguiu confirmá-la. Vale para
/// qualquer causa (keyring sem resposta na releitura, erro de leitura). (P123, 7 e 8.)
const IMPORT_LOCAL_WALLET_NOT_CONFIRMED: &str = "backup restore refused: the local wallet key was written but could not be read back to confirm it; check the wallet and try again";

/// Recusa do restore quando uma wallet que o backup traz não pôde ser lida
/// porque o keyring não respondeu e não há arquivo (P117, item 7). Texto
/// próprio: a UI só oferece "restaurar as wallets em arquivo" para ESTE erro.
const IMPORT_WALLET_UNREADABLE: &str = "backup restore refused: a wallet in this backup could not be restored because the OS keyring did not respond and no wallet file exists";

/// Quais wallets o restore grava direto em arquivo (as que o keyring não
/// respondeu), decidido por `reads_for_import`.
#[derive(Debug, Default, PartialEq, Clone, Copy)]
struct ImportInFile {
    local: bool,
    arweave: bool,
}

/// Prepara as leituras das wallets para `plan_wallet_import` (P117, item 7).
/// Só o erro EXATO de "keyring fora e sem arquivo" é tratado; qualquer outro
/// (I/O, permissão) passa como veio. Sem `to_file` ele vira
/// `IMPORT_WALLET_UNREADABLE` (a UI abre a confirmação por esse texto; o plano
/// só o devolve se o backup traz a wallet). Com `to_file` vira `Ok(None)` e a
/// wallet fica marcada para ir direto para arquivo.
fn reads_for_import(
    local: Result<Option<String>, String>,
    arweave: Result<Option<String>, String>,
    to_file: bool,
) -> (Result<Option<String>, String>, Result<Option<String>, String>, ImportInFile) {
    let convert = |read: Result<Option<String>, String>| match read {
        Err(e) if e == config::KEYRING_UNAVAILABLE_ERROR => {
            if to_file {
                (Ok(None), true)
            } else {
                (Err(IMPORT_WALLET_UNREADABLE.to_string()), false)
            }
        }
        other => (other, false),
    };
    let (local, local_in_file) = convert(local);
    let (arweave, arweave_in_file) = convert(arweave);
    (local, arweave, ImportInFile { local: local_in_file, arweave: arweave_in_file })
}

/// (local em arquivo, Arweave em arquivo): só a wallet que o plano grava E cujo
/// keyring não respondeu. Uma wallet que o plano não grava nunca é tocada.
fn restore_targets(plan: &WalletImportPlan, in_file: ImportInFile) -> (bool, bool) {
    (
        in_file.local && plan.local_to_set.is_some(),
        in_file.arweave && plan.arweave_to_set.is_some(),
    )
}

/// O argumento `restoreWalletsToFile` do comando: ausente vale `false`.
fn restore_to_file_requested(arg: Option<bool>) -> bool {
    arg.unwrap_or(false)
}

/// P168: erro se o keyring não respondeu e não há arquivo, caso em que a chave tentada é
/// o fallback e "não decifrou" não prova nada sobre o campo.
fn ensure_vault_key_source(
    service: &str,
    account: &str,
    file: &std::path::Path,
) -> Result<(), String> {
    config::get_keyring_or_file(service, account, file).map(|_| ())
}

/// O argumento `blankUnreadableCards` do comando: ausente vale `false`.
fn blank_cards_requested(arg: Option<bool>) -> bool {
    arg.unwrap_or(false)
}

/// Onde uma wallet vive: serviço e conta do keyring e o arquivo de fallback.
/// Injetável para o miolo do restore ser testável com `Sandbox` (P117, bb).
struct WalletSlot {
    service: String,
    account: String,
    path: std::path::PathBuf,
}

/// Os dois slots de produção, com campos nomeados (e não uma tupla), para a
/// construção em `real_wallet_slots` não trocar um pelo outro. A CHAMADA de
/// `import_backup_value` recebe os dois como argumentos do mesmo tipo: passá-los
/// trocados compila e nenhum teste o pega (pendente do #241).
struct RealSlots {
    local: WalletSlot,
    arweave: WalletSlot,
}

/// Os slots de produção.
fn real_wallet_slots() -> Result<RealSlots, String> {
    Ok(RealSlots {
        local: WalletSlot {
            service: SERVICE.to_string(),
            account: local_wallet::LOCAL_WALLET_ACCOUNT.to_string(),
            path: local_wallet::local_wallet_key_path()?,
        },
        arweave: WalletSlot {
            service: SERVICE.to_string(),
            account: ARWEAVE_WALLET_ACCOUNT.to_string(),
            path: arweave_wallet_path()?,
        },
    })
}

/// Grava uma wallet restaurada do backup. Só com o lock das wallets preso
/// (`&WalletGuard` é a prova). `in_file` (só depois da confirmação na tela, e só
/// quando o keyring não respondeu) grava direto em arquivo 0600 sem substituir;
/// senão é o caminho normal, keyring primeiro.
fn write_restored_wallet(
    guard: &wallet_lock::WalletGuard,
    slot: &WalletSlot,
    secret: &str,
    in_file: bool,
) -> Result<(), String> {
    if in_file {
        config::restore_secret_in_file_locked(
            guard,
            &slot.service,
            &slot.account,
            &slot.path,
            secret,
            || {},
        )
    } else {
        config::set_keyring_or_file(&slot.service, &slot.account, &slot.path, secret)
    }
}

/// Troca a chave local guardada (inválida, já comprovada igual à do backup) pela do backup.
/// Só com o lock das wallets preso (`&WalletGuard` é a prova).
///
/// Keyring sem resposta: a chave truncada está no arquivo, e o keyring pode guardar OUTRA
/// chave que a leitura não viu. Grava só o arquivo (escrita atômica, 0600) e não toca no
/// keyring: nada se perde, e o arquivo já era texto plano. Keyring que respondeu: grava
/// como no restore normal e RELÊ; se a leitura não devolve a chave do backup (o keyring
/// aceitou a leitura e recusou a gravação, e a antiga continua valendo), recusa com texto
/// fixo, sem marcar o backup como confirmado.
fn replace_invalid_local_wallet(
    _guard: &wallet_lock::WalletGuard,
    slot: &WalletSlot,
    priv_hex: &str,
) -> Result<(), String> {
    // Limite: a conferência vale dentro deste processo (lock das wallets). Outra instância do
    // app ou outro programa que grave a chave local entre ela e o `set` tem a gravação
    // sobrescrita (keyring) ou apagada (arquivo): não há trava entre processos, a mesma
    // janela de todo `set_keyring_or_file`.
    //
    // O estado é conferido de novo aqui, na hora de gravar: o keyring pode ter mudado entre
    // a leitura do plano e esta (prompt cancelado e aceito, outra instância do app), e o
    // `set` apaga o arquivo e sobrescreve o keyring. Todo valor guardado tem de ser a chave
    // do backup ou a forma truncada dela; qualquer outro é uma chave que o plano não viu.
    let is_backups = |v: &str| v == priv_hex || zero_padded_key_matches(v, priv_hex);
    let file = match std::fs::read_to_string(&slot.path) {
        Ok(text) => Some(text.trim().to_string()).filter(|t| !t.is_empty()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
        Err(_) => return Err(IMPORT_LOCAL_WALLET_CHANGED.to_string()),
    };
    if file.as_deref().is_some_and(|f| !is_backups(f)) {
        return Err(IMPORT_LOCAL_WALLET_CHANGED.to_string());
    }
    match config::read_keyring(&slot.service, &slot.account) {
        // Sem resposta: só o arquivo, e só se ele é a forma truncada (o que o plano leu do
        // arquivo). Sem arquivo, ou com a chave inteira já nele, o plano leu a truncada do
        // KEYRING, que venceria a leitura seguinte, e gravar o arquivo diria Ok sem aplicar.
        config::KeyringRead::Unavailable => {
            if file.as_deref().is_none_or(|f| f == priv_hex) {
                return Err(IMPORT_LOCAL_WALLET_CHANGED.to_string());
            }
            return config::write_secret_file(&slot.path, priv_hex.as_bytes());
        }
        config::KeyringRead::Found(v) if !v.trim().is_empty() && !is_backups(v.trim()) => {
            return Err(IMPORT_LOCAL_WALLET_CHANGED.to_string());
        }
        _ => {}
    }
    config::set_keyring_or_file(&slot.service, &slot.account, &slot.path, priv_hex)?;
    match config::get_keyring_or_file(&slot.service, &slot.account, &slot.path) {
        Ok(Some(stored)) if stored == priv_hex => Ok(()),
        Ok(Some(_)) => Err(IMPORT_LOCAL_WALLET_NOT_APPLIED.to_string()),
        _ => Err(IMPORT_LOCAL_WALLET_NOT_CONFIRMED.to_string()),
    }
}

/// O que a pessoa já aceitou na tela para este restore.
struct RestoreConsent {
    /// Grava em arquivo a wallet que o keyring não respondeu (P117, item 7).
    wallets_to_file: bool,
    /// Deixa vazios o número e o CVV de cartão que não decifram (P168).
    blank_unreadable_cards: bool,
}

#[cfg(test)]
impl From<bool> for RestoreConsent {
    fn from(wallets_to_file: bool) -> Self {
        RestoreConsent {
            wallets_to_file,
            blank_unreadable_cards: false,
        }
    }
}

/// Recusa do restore quando um cartão do backup parece cifrado e não decifra com a
/// chave do cofre deste device (P168). Texto próprio: a UI só oferece "restaurar sem
/// eles" para ESTE erro.
const IMPORT_CARDS_UNREADABLE: &str = "backup restore refused: a card in this backup could not be read with the vault key of this device";

/// O cofre como ele vai dentro do envelope do backup.
fn backup_vault_value(v: &vault::Vault) -> Result<serde_json::Value, String> {
    // P168 (ADR 0003): número e CVV vão em claro dentro do envelope, que é cifrado pela
    // senha do backup. Cifrados com a chave do cofre, não voltariam depois de ela mudar.
    serde_json::to_value(v).map_err(|e| e.to_string())
}

/// O miolo de `vault_import_backup`: tudo menos decifrar o blob e o
/// `vault::save`. Os slots das wallets e as três costuras entram por argumento
/// para o teste provar a ORDEM e o LOCK (P117, bb): `vault_ready` (em produção,
/// `get_vault_key`), `mark_backup_confirmed` e `after_plan` (`|| {}`).
///
/// Ordem: (1) com `to_file`, a chave do vault é checada ANTES de gravar qualquer
/// coisa, porque o `vault::save` do fim precisa dela e sem ela as wallets já
/// estariam em texto plano com o restore falhando; fica FORA do lock das wallets
/// de propósito (`get_vault_key` pode tomar o lock da chave do device, e a ordem
/// documentada é nunca tomá-lo com o das wallets preso). (2) O vault do backup é
/// desserializado ANTES de gravar qualquer wallet: um backup autêntico que esta
/// versão não lê falharia depois das chaves já estarem em texto plano. (3) O lock
/// das wallets vale da leitura (que decide) até a gravação: sem ele um
/// `local_wallet_generate` podia rodar no meio e o import o sobrescrevia.
///
/// (4) Sem a flag, quando o resultado seria `IMPORT_WALLET_UNREADABLE`, a chave do
/// vault também é checada (P117, bc), já com o lock das wallets solto: a UI só
/// pode oferecer "restaurar em arquivo" se o restore puder terminar. Efeito
/// colateral conhecido: `get_vault_key` pode migrar `vault.key` para o keyring ou
/// criar a chave do device, mesmo que a pessoa cancele a confirmação.
///
/// (5) Antes de gravar qualquer wallet, número e CVV cifrados de um backup antigo
/// são abertos com a chave do vault (P168), lida direto de `get_vault_key`, fora da
/// costura `vault_ready`: o mesmo efeito colateral do (4) vale aqui. O que ela não abre
/// é tentado com a chave legada do device (P171), o que também pode criar ou migrar a
/// chave do device, mesmo que o import seja recusado; keyring mudo nessa leitura é erro.
/// Sem o aceite (`blank_unreadable_cards`), campo que não abre recusa o import.
///
/// Detecta ANTES de mutar qualquer coisa: se este device já tem uma wallet local
/// e o backup carrega uma diferente, aborta o import inteiro (P84 #8); valida o
/// formato da chave importada (P84 #7). A decisão está em `plan_wallet_import`,
/// que trata o keyring fora como erro e não como "wallet ausente" (P117).
#[cfg(test)]
fn import_backup_value(
    value: &serde_json::Value,
    consent: impl Into<RestoreConsent>,
    local: &WalletSlot,
    arweave: &WalletSlot,
    vault_ready: impl Fn() -> Result<(), String>,
    mark_backup_confirmed: impl FnOnce() -> Result<(), String>,
    after_plan: impl FnOnce(),
) -> Result<vault::Vault, String> {
    let (vault, txn) = import_backup_value_with(
        value,
        consent,
        local,
        arweave,
        vault_ready,
        mark_backup_confirmed,
        after_plan,
        |v| vault::prepare_legacy_document_writes(v),
        |writes| {
            let dir = vault::documents_dir()?;
            vault::DocumentRestoreTxn::apply(&dir, writes)
        },
    )?;
    txn.commit();
    Ok(vault)
}

fn import_backup_value_with(
    value: &serde_json::Value,
    consent: impl Into<RestoreConsent>,
    local: &WalletSlot,
    arweave: &WalletSlot,
    vault_ready: impl Fn() -> Result<(), String>,
    mark_backup_confirmed: impl FnOnce() -> Result<(), String>,
    after_plan: impl FnOnce(),
    prepare_docs: impl FnOnce(&vault::Vault) -> Result<Vec<vault::DocumentWrite>, String>,
    apply_docs: impl FnOnce(Vec<vault::DocumentWrite>) -> Result<vault::DocumentRestoreTxn, String>,
) -> Result<(vault::Vault, vault::DocumentRestoreTxn), String> {
    let RestoreConsent {
        wallets_to_file: to_file,
        blank_unreadable_cards,
    } = consent.into();
    if to_file {
        vault_ready()?;
    }
    let mut imported: vault::Vault = serde_json::from_value(value.clone())
        .map_err(|_| "backup file has invalid vault contents".to_string())?;
    // P168: backup antigo leva card_number/cvv cifrados com a chave do cofre do export. Se
    // nem a dele nem a legada (P171) abrem, o valor cifrado viraria o número. Recusado ANTES
    // de gravar qualquer coisa (as wallets são gravadas logo abaixo). Os campos saem daqui
    // em texto claro, que é o que save() espera.
    let key_source_ok = || {
        ensure_vault_key_source(
            SERVICE,
            VAULT_KEY_ACCOUNT,
            &config::truthid_file_path("vault.key")?,
        )
    };
    if vault::open_backup_card_fields(
        &mut imported,
        get_vault_key,
        derive_vault_key_legacy,
        key_source_ok,
    )? && !blank_unreadable_cards
    {
        return Err(IMPORT_CARDS_UNREADABLE.to_string());
    }
    // P160.10/P169: valida ids e prepara (cifra em memória) os documentos
    // legados antes do lock das wallets (get_vault_key não pode ser chamado
    // com o lock das wallets preso). A escrita em disco só acontece dentro de
    // `restore_wallets_locked`, depois da validação do plano das wallets.
    let pending_docs = prepare_docs(&imported)?;
    let apply_documents = move || -> Result<vault::DocumentRestoreTxn, String> {
        if pending_docs.is_empty() {
            Ok(vault::DocumentRestoreTxn::empty())
        } else {
            apply_docs(pending_docs)
        }
    };
    let txn = match restore_wallets_locked(
        value,
        to_file,
        local,
        arweave,
        mark_backup_confirmed,
        after_plan,
        apply_documents,
    ) {
        // P117 (bc): a recusa que a UI transforma em "restaurar em arquivo" só
        // vale se o restore puder terminar, e o `vault::save` do fim precisa da
        // chave do vault. Checada AQUI, com o lock das wallets já solto (a ordem
        // é nunca tomar o da chave do device com ele preso); se falta, o erro do
        // cofre vem no lugar da confirmação.
        Err(e) if e == IMPORT_WALLET_UNREADABLE => {
            vault_ready()?;
            return Err(e);
        }
        other => other?,
    };
    Ok((imported, txn))
}

/// A parte de `import_backup_value_with` que roda com o lock das wallets preso:
/// leituras, plano, migração dos documentos legados e gravação das wallets.
/// O lock é solto ao retornar. A transação de documentos volta para o caller
/// fazer `commit`/`rollback` em volta do `vault::save`.
fn restore_wallets_locked(
    value: &serde_json::Value,
    to_file: bool,
    local: &WalletSlot,
    arweave: &WalletSlot,
    mark_backup_confirmed: impl FnOnce() -> Result<(), String>,
    after_plan: impl FnOnce(),
    apply_documents: impl FnOnce() -> Result<vault::DocumentRestoreTxn, String>,
) -> Result<vault::DocumentRestoreTxn, String> {
    let wallets = wallet_lock::lock_wallets();
    let (existing_local, existing_arweave, in_file) = reads_for_import(
        local_wallet::read_local_wallet_key_locked(
            &wallets,
            &local.service,
            &local.account,
            &local.path,
        ),
        read_arweave_wallet_locked(&wallets, &arweave.service, &arweave.account, &arweave.path),
        to_file,
    );
    // Com uma chave local já guardada, o plano só a troca quando ela é inválida e bate
    // com a do backup (P123, itens 7 e 8): a gravação é outra (ver
    // `replace_invalid_local_wallet`).
    let had_local = matches!(existing_local, Ok(Some(_)));
    let plan = plan_wallet_import(value, existing_local, existing_arweave)?;
    // P117 (bf): a JWK que vai para o disco é validada ANTES de gravar
    // qualquer wallet (uma JWK que o restore não grava, porque já existe uma
    // aqui, não é lida).
    if let Some(wallet_json) = &plan.arweave_to_set {
        arweave::check_wallet_jwk(wallet_json)?;
    }
    let (local_to_file, arweave_to_file) = restore_targets(&plan, in_file);
    after_plan();

    // P160.10/P169: depois da validação do plano e antes de qualquer wallet,
    // aplica a transação de blobs de documento. Recusa de wallet não toca no
    // cache; falha aqui aborta sem gravar wallet; falha de wallet desfaz a
    // transação.
    let mut txn = apply_documents()?;
    let write_result: Result<(), String> = (|| {
        if let Some(wallet_json) = &plan.arweave_to_set {
            write_restored_wallet(&wallets, arweave, wallet_json, arweave_to_file)?;
        }
        if let Some(priv_hex) = &plan.local_to_set {
            if had_local {
                replace_invalid_local_wallet(&wallets, local, priv_hex)?;
            } else {
                write_restored_wallet(&wallets, local, priv_hex, local_to_file)?;
            }
            // Importar um backup já prova que existe cópia em outro lugar —
            // não reexibir o gate de backup obrigatório depois de uma
            // restauração.
            mark_backup_confirmed()?;
        }
        Ok(())
    })();
    if let Err(e) = write_result {
        if let Err(rb) = txn.rollback() {
            return Err(format!("{e} (document rollback failed: {rb})"));
        }
        return Err(e);
    }
    Ok(txn)
}

/// Grava o cofre restaurado e fecha a transação dos documentos legados: em
/// sucesso (`Ok`) descarta os blobs antigos e limpa `file_data` na memória; em
/// falha do save desfaz os blobs migrados (o `vault.enc` existente e o cache
/// de documentos que ele referencia ficam como estavam).
fn save_restored_vault(
    imported: &mut vault::Vault,
    mut txn: vault::DocumentRestoreTxn,
    save: impl FnOnce(&vault::Vault) -> Result<(), String>,
) -> Result<(), String> {
    match save(imported) {
        Ok(()) => {
            txn.commit();
            vault::clear_legacy_file_data(imported);
            Ok(())
        }
        Err(e) => {
            if let Err(rb) = txn.rollback() {
                return Err(format!("{e} (document rollback failed: {rb})"));
            }
            Err(e)
        }
    }
}

/// O que `vault_import_backup` grava depois de decidido, antes de gravar.
/// Carrega chave privada e JWK: `Debug` manual, sem os valores (como
/// `KeyringRead`).
#[derive(PartialEq)]
struct WalletImportPlan {
    arweave_to_set: Option<String>,
    local_to_set: Option<String>,
}

impl std::fmt::Debug for WalletImportPlan {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("WalletImportPlan")
            .field("arweave_to_set", &self.arweave_to_set.as_ref().map(|_| "<redacted>"))
            .field("local_to_set", &self.local_to_set.as_ref().map(|_| "<redacted>"))
            .finish()
    }
}

/// Decide, sem I/O, o que o import faz com as wallets do backup, a partir do
/// que já existe neste device. Uma leitura com `Err` (keyring fora) só aborta
/// se o backup traz a wallet correspondente: sem ela não há o que decidir. Com
/// a leitura em `Err`, gravar a do backup poderia sobrescrever a do keyring (P117).
fn plan_wallet_import(
    value: &serde_json::Value,
    existing_local: Result<Option<String>, String>,
    existing_arweave: Result<Option<String>, String>,
) -> Result<WalletImportPlan, String> {
    let mut plan = WalletImportPlan {
        arweave_to_set: None,
        local_to_set: None,
    };

    if let Some(imported_priv_hex) = extract_local_wallet_from_import(value) {
        local_wallet::derive_address(&imported_priv_hex)?;
        match existing_local? {
            Some(existing_hex) => {
                // P123 (7 e 8): a chave guardada é a do backup com os zeros à esquerda
                // cortados (24 a 31 bytes): é a MESMA chave, só inválida, então o backup a
                // repõe inteira. Qualquer outra chave inválida segue abortando abaixo.
                if zero_padded_key_matches(&existing_hex, &imported_priv_hex) {
                    plan.local_to_set = Some(imported_priv_hex);
                } else if local_wallet_keys_conflict(&imported_priv_hex, &existing_hex)? {
                    return Err(
                        "este backup foi criado com uma wallet local diferente da já configurada neste device — import abortado"
                            .to_string(),
                    );
                }
            }
            None => plan.local_to_set = Some(imported_priv_hex),
        }
    }

    if let Some(wallet_json) = extract_arweave_wallet_from_import(value) {
        if existing_arweave?.is_none() {
            plan.arweave_to_set = Some(wallet_json);
        }
    }

    Ok(plan)
}

/// `true` se `existing_priv_hex` tem de 24 a 31 bytes e, completada com zeros à esquerda
/// até 32, deriva o MESMO endereço que `imported_priv_hex`. Mesmo endereço quer dizer a
/// mesma chave privada, então trocar a guardada pela do backup não perde nada. Qualquer
/// outra coisa (hex inválido, outro tamanho, outro endereço) é `false`. Não devolve nem
/// escreve nenhum valor da chave.
fn zero_padded_key_matches(existing_priv_hex: &str, imported_priv_hex: &str) -> bool {
    let Ok(existing) = hex::decode(existing_priv_hex) else {
        return false;
    };
    if !(24..32).contains(&existing.len()) {
        return false;
    }
    let padded = format!("{}{}", "00".repeat(32 - existing.len()), hex::encode(&existing));
    match (
        local_wallet::derive_address(&padded),
        local_wallet::derive_address(imported_priv_hex),
    ) {
        (Ok(stored), Ok(imported)) => stored == imported,
        _ => false,
    }
}

/// Retorna true se as duas chaves hex derivam endereços diferentes — usado
/// por `vault_import_backup` pra abortar o import inteiro em vez de deixar
/// o vault (identidade nova) dessincronizado da chave de assinatura (ainda
/// a identidade antiga, mantida em silêncio). P84 #8.
fn local_wallet_keys_conflict(a_priv_hex: &str, b_priv_hex: &str) -> Result<bool, String> {
    Ok(local_wallet::derive_address(a_priv_hex)? != local_wallet::derive_address(b_priv_hex)?)
}

/// Serializa o vault local inteiro e cifra com uma senha de export (PBKDF2 +
/// AES-256-GCM), independente da vault key derivada da wallet. Retorna o
/// blob completo (magic+salt+iterations+nonce+ciphertext) em Base64 — o
/// frontend só grava esses bytes no arquivo escolhido pelo usuário.
///
/// Se houver uma wallet Arweave local, ela viaja embutida no mesmo backup
/// (ver `splice_arweave_wallet_into_export`) — é a única forma de
/// recuperá-la numa reinstalação/troca de device, já que ela não tem
/// nenhum vínculo com a wallet Ethereum/identidade (achado real, Sessão
/// 221: wallet órfã depois de reinstalar, saldo perdido por não ter
/// backup nenhum).
#[tauri::command]
fn vault_export_backup(
    password: String,
    skip_unreadable_wallets: Option<bool>,
) -> Result<String, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    let v = vault::load()?;
    let value = backup_vault_value(&v)?;
    // P117: as duas leituras com o lock das wallets preso, para um generate ou
    // uma migração no meio não mostrar uma wallet e esconder a outra.
    let (local, arweave) = {
        let wallets = wallet_lock::lock_wallets();
        (
            local_wallet::read_local_wallet_key_guarded(&wallets),
            read_arweave_wallet_guarded(&wallets),
        )
    };
    let (local, arweave) =
        reads_for_export(local, arweave, skip_requested(skip_unreadable_wallets));
    let value = splice_wallets_into_export(value, local, arweave)?;
    let json = serde_json::to_vec(&value).map_err(|e| e.to_string())?;
    let blob = backup::encrypt(&json, &password)?;
    Ok(STANDARD.encode(blob))
}

/// Decifra um blob de backup (Base64) com a senha de export e sobrescreve o
/// vault local, recifrando com a vault key deste device — a senha de export
/// nunca é usada pro armazenamento local. Não altera a `version` do JSON
/// importado (ver VaultSyncService.sync() no Mobile, que corrige sozinho se
/// a versão importada estiver desatualizada frente à on-chain).
///
/// Se o backup carrega uma wallet Arweave embutida e este device ainda não
/// tem nenhuma, ela é restaurada — mas nunca sobrescrevendo uma wallet
/// local já existente (poderia estar fundada; é a mesma classe do bug real
/// que motivou isso, só que no sentido import→overwrite em vez de
/// generate→overwrite).
///
/// `restore_wallets_to_file` (ausente vale `false`; a UI só o liga depois da
/// confirmação) grava em arquivo 0600 a wallet que o keyring não respondeu e
/// que ainda não tem arquivo (P117, item 7). Sem ele, essa wallet recusa o
/// restore com `IMPORT_WALLET_UNREADABLE`.
///
/// `blank_unreadable_cards` (ausente vale `false`; a UI só o liga depois da
/// confirmação) restaura com número e CVV vazios os cartões que não decifram. Sem
/// ele o restore recusa com `IMPORT_CARDS_UNREADABLE` (P168).
#[tauri::command]
fn vault_import_backup(
    blob_b64: String,
    password: String,
    restore_wallets_to_file: Option<bool>,
    blank_unreadable_cards: Option<bool>,
) -> Result<(), String> {
    let _guard = vault::lock_vault();
    let consent = RestoreConsent {
        wallets_to_file: restore_to_file_requested(restore_wallets_to_file),
        blank_unreadable_cards: blank_cards_requested(blank_unreadable_cards),
    };
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    let blob = STANDARD.decode(&blob_b64).map_err(|e| e.to_string())?;
    let json = backup::decrypt(&blob, &password)?;
    let value: serde_json::Value = serde_json::from_slice(&json)
        .map_err(|_| "backup file has invalid vault contents".to_string())?;

    // A decisão, a ordem e o lock das wallets estão em `import_backup_value`
    // (testado com os slots injetados); aqui só entram os argumentos de
    // produção. O lock das wallets é solto ANTES do `vault::save` para ficar
    // preso o mínimo (a ordem global, quando os dois são tomados, é
    // `lock_vault` e depois o das wallets).
    let slots = real_wallet_slots()?;
    let (mut imported, txn) = import_backup_value_with(
        &value,
        consent,
        &slots.local,
        &slots.arweave,
        || get_vault_key().map(|_| ()),
        local_wallet::mark_backup_confirmed,
        || {},
        |v| vault::prepare_legacy_document_writes(v),
        |writes| {
            let dir = vault::documents_dir()?;
            vault::DocumentRestoreTxn::apply(&dir, writes)
        },
    )?;

    save_restored_vault(&mut imported, txn, |v| vault::save(v))
}

/// Núcleo puro de `personal_sign`/EIP-191 pra uma mensagem string arbitrária —
/// separado de `sign_personal_message` pra ser testável com uma chave fixa,
/// sem tocar keyring (mesmo padrão de `sign_eip191_hash_raw`, que já isola a
/// primitiva de assinatura pré-hash da leitura da device key).
pub(crate) fn sign_personal_message_raw(
    priv_bytes: &[u8],
    message: &str,
) -> Result<String, String> {
    let signing_key = signing_key_from_priv_bytes(priv_bytes)?;

    // Ethereum personal_sign format: keccak256("\x19Ethereum Signed Message:\n{len}{message}")
    // Matches what viem's recoverMessageAddress() expects on the server side.
    let msg_bytes = message.as_bytes();
    let prefix = format!("\x19Ethereum Signed Message:\n{}", msg_bytes.len());
    let mut prefixed = Vec::with_capacity(prefix.len() + msg_bytes.len());
    prefixed.extend_from_slice(prefix.as_bytes());
    prefixed.extend_from_slice(msg_bytes);
    let hash = Keccak256::digest(&prefixed);

    let (signature, recovery_id) = signing_key.sign_prehash_recoverable(&hash);

    // v = 27 ou 28 (convenção Ethereum)
    let v = recovery_id.to_byte() + 27u8;
    Ok(format!("0x{}{:02x}", hex::encode(signature.to_bytes()), v))
}

/// Assina uma mensagem arbitrária com a device key deste desktop. Usada pelo
/// comando `sign_challenge` e injetada em `sign_message::handle_incoming` como
/// a closure `sign` do canal `/truthid/v1/sign-message`.
pub(crate) fn sign_personal_message(message: &str) -> Result<String, String> {
    sign_personal_message_with_key_hex(&get_device_key_hex()?, message)
}

/// Miolo de `sign_personal_message` com a chave guardada injetada (P123 11b).
fn sign_personal_message_with_key_hex(priv_hex: &str, message: &str) -> Result<String, String> {
    let priv_bytes = decode_device_key_hex(priv_hex)?;
    sign_personal_message_raw(&priv_bytes, message)
}

/// Signs a challenge with this desktop's private key.
/// Returns the signature in Ethereum format: 0x + r (32 bytes) + s (32 bytes) + v (1 byte).
#[tauri::command]
fn sign_challenge(challenge: String) -> Result<String, String> {
    sign_personal_message(&challenge)
}

/// Publica `content` no Arweave via a wallet local — injetada em
/// `pin::handle_incoming` como a closure `pin` do canal `/truthid/v1/pin`.
/// Mesmo corte direto sem fallback pro IPFS do resto da migração de storage
/// (ver `arweave::publish_pinned_content`): erro claro se a wallet não
/// estiver configurada.
pub(crate) async fn pin_content(
    content: Vec<u8>,
) -> Result<(String, String, Vec<String>, Vec<String>), String> {
    let result = arweave::publish_pinned_content(&content).await?;
    Ok((
        result.cid,
        result.content_hash,
        result.providers_ok,
        result.providers_failed,
    ))
}

// 1 State por canal do local signer server é a convenção já estabelecida
// (sign-request/sign-message/pin/vault-edit) — os 2 canais de autofill desta
// fase levaram a contagem de 6 pra 8 argumentos. Reduzir isso exigiria
// agrupar todos os States num único struct compartilhado, um refactor de
// arquitetura maior que tocaria os 6 canais existentes só por causa de um
// lint; aceito deliberadamente por ora.
#[allow(clippy::too_many_arguments)]
#[tauri::command]
async fn local_signer_start(
    app: tauri::AppHandle,
    state: tauri::State<'_, local_signer_server::LocalSignerServerState>,
    sign_requests: tauri::State<'_, std::sync::Arc<sign_request::SignRequestState>>,
    sign_messages: tauri::State<'_, std::sync::Arc<sign_message::SignMessageState>>,
    pin_requests: tauri::State<'_, std::sync::Arc<pin::PinState>>,
    vault_edit_requests: tauri::State<'_, std::sync::Arc<vault_edit::VaultEditState>>,
    autofill_address_requests: tauri::State<
        '_,
        std::sync::Arc<autofill_address::AutofillAddressState>,
    >,
    autofill_creditcard_requests: tauri::State<
        '_,
        std::sync::Arc<autofill_creditcard::AutofillCreditCardState>,
    >,
) -> Result<local_signer_server::LocalSignerStatus, String> {
    use tauri::Emitter;
    let sign_request_app = app.clone();
    let sign_message_app = app.clone();
    let pin_app = app.clone();
    let vault_edit_app = app.clone();
    let autofill_address_app = app.clone();
    let autofill_creditcard_app = app.clone();
    let sign_request_state = sign_requests.inner().clone();
    let sign_message_state = sign_messages.inner().clone();
    let pin_state = pin_requests.inner().clone();
    let vault_edit_state = vault_edit_requests.inner().clone();
    let autofill_address_state = autofill_address_requests.inner().clone();
    let autofill_creditcard_state = autofill_creditcard_requests.inner().clone();
    let config = local_signer_server::ServerConfigBuilder::new()
        .sign_request(sign_request_state, move |payload| {
            let _ = sign_request_app.emit("truthid://sign-request", payload);
        })
        .sign_message(sign_message_state, move |payload| {
            let _ = sign_message_app.emit("truthid://sign-message", payload);
        })
        .pin(pin_state, move |payload| {
            let _ = pin_app.emit("truthid://pin", payload);
        })
        .vault_edit(vault_edit_state, move |payload| {
            let _ = vault_edit_app.emit("truthid://vault-edit", payload);
        })
        .autofill_address(autofill_address_state, move |payload| {
            let _ = autofill_address_app.emit("truthid://autofill-address", payload);
        })
        .autofill_creditcard(autofill_creditcard_state, move |payload| {
            let _ = autofill_creditcard_app.emit("truthid://autofill-creditcard", payload);
        })
        .build()?;
    local_signer_server::start(&state, config).await
}

#[tauri::command]
async fn local_signer_stop(
    state: tauri::State<'_, local_signer_server::LocalSignerServerState>,
) -> Result<local_signer_server::LocalSignerStatus, String> {
    Ok(local_signer_server::stop(&state).await)
}

#[tauri::command]
async fn local_signer_status(
    state: tauri::State<'_, local_signer_server::LocalSignerServerState>,
) -> Result<local_signer_server::LocalSignerStatus, String> {
    Ok(local_signer_server::status(&state).await)
}

#[tauri::command]
async fn get_pending_sign_request(
    state: tauri::State<'_, std::sync::Arc<sign_request::SignRequestState>>,
) -> Result<Option<sign_request::SignRequestPayload>, String> {
    Ok(sign_request::current(state.inner()).await)
}

#[tauri::command]
async fn respond_to_sign_request(
    id: String,
    decision: sign_request::SignRequestDecision,
    state: tauri::State<'_, std::sync::Arc<sign_request::SignRequestState>>,
) -> Result<(), String> {
    sign_request::resolve(state.inner(), &id, decision).await
}

/// Retorna true se o pedido de assinatura ainda está pendente (não expirou).
/// O frontend consulta isso antes de chamar executeViaUserOp, que gasta gas.
#[tauri::command]
async fn check_sign_request_valid(
    id: String,
    state: tauri::State<'_, std::sync::Arc<sign_request::SignRequestState>>,
) -> Result<bool, String> {
    Ok(sign_request::is_valid(state.inner(), &id).await)
}

#[tauri::command]
async fn get_pending_sign_message(
    state: tauri::State<'_, std::sync::Arc<sign_message::SignMessageState>>,
) -> Result<Option<sign_message::SignMessagePayload>, String> {
    Ok(sign_message::current(state.inner()).await)
}

#[tauri::command]
async fn respond_to_sign_message(
    id: String,
    decision: sign_message::SignMessageDecision,
    state: tauri::State<'_, std::sync::Arc<sign_message::SignMessageState>>,
) -> Result<(), String> {
    sign_message::resolve(state.inner(), &id, decision).await
}

#[tauri::command]
async fn get_pending_pin_request(
    state: tauri::State<'_, std::sync::Arc<pin::PinState>>,
) -> Result<Option<pin::PinApprovalPayload>, String> {
    Ok(pin::current(state.inner()).await)
}

#[tauri::command]
async fn respond_to_pin_request(
    id: String,
    decision: pin::PinDecision,
    state: tauri::State<'_, std::sync::Arc<pin::PinState>>,
) -> Result<(), String> {
    pin::resolve(state.inner(), &id, decision).await
}

#[tauri::command]
async fn get_pending_vault_edit_request(
    state: tauri::State<'_, std::sync::Arc<vault_edit::VaultEditState>>,
) -> Result<Option<vault_edit::VaultEditApprovalPayload>, String> {
    Ok(vault_edit::current(state.inner()).await)
}

#[tauri::command]
async fn respond_to_vault_edit_request(
    id: String,
    decision: vault_edit::VaultEditDecision,
    state: tauri::State<'_, std::sync::Arc<vault_edit::VaultEditState>>,
) -> Result<(), String> {
    vault_edit::resolve(state.inner(), &id, decision).await
}

#[tauri::command]
async fn get_pending_autofill_address_request(
    state: tauri::State<'_, std::sync::Arc<autofill_address::AutofillAddressState>>,
) -> Result<Option<autofill_address::AutofillAddressApprovalPayload>, String> {
    Ok(autofill_address::current(state.inner()).await)
}

#[tauri::command]
async fn respond_to_autofill_address_request(
    id: String,
    decision: autofill_address::AutofillAddressDecision,
    state: tauri::State<'_, std::sync::Arc<autofill_address::AutofillAddressState>>,
) -> Result<(), String> {
    autofill_address::resolve(state.inner(), &id, decision).await
}

#[tauri::command]
async fn get_pending_autofill_creditcard_request(
    state: tauri::State<'_, std::sync::Arc<autofill_creditcard::AutofillCreditCardState>>,
) -> Result<Option<autofill_creditcard::AutofillCreditCardApprovalPayload>, String> {
    Ok(autofill_creditcard::current(state.inner()).await)
}

#[tauri::command]
async fn respond_to_autofill_creditcard_request(
    id: String,
    decision: autofill_creditcard::AutofillCreditCardDecision,
    state: tauri::State<'_, std::sync::Arc<autofill_creditcard::AutofillCreditCardState>>,
) -> Result<(), String> {
    autofill_creditcard::resolve(state.inner(), &id, decision).await
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_fs::init())
        .plugin(tauri_plugin_process::init())
        .manage(local_signer_server::LocalSignerServerState::default())
        .manage(std::sync::Arc::new(
            sign_request::SignRequestState::default(),
        ))
        .manage(std::sync::Arc::new(
            sign_message::SignMessageState::default(),
        ))
        .manage(std::sync::Arc::new(pin::PinState::default()))
        .manage(std::sync::Arc::new(vault_edit::VaultEditState::default()))
        .manage(std::sync::Arc::new(
            autofill_address::AutofillAddressState::default(),
        ))
        .manage(std::sync::Arc::new(
            autofill_creditcard::AutofillCreditCardState::default(),
        ))
        .setup(|app| {
            // AppHandle (não State) porque a closure/future precisa ser 'static
            // pra rodar em tauri::async_runtime::spawn — um State<'_, T> tomado
            // aqui ficaria preso ao lifetime do `app` desta closure de setup.
            use tauri::{Emitter, Manager};

            // Auto-update (checar + baixar + instalar) — `#[cfg(desktop)]`
            // porque tauri-plugin-updater não builda pra alvo mobile (nem
            // faz sentido lá, atualização é sempre via loja); este projeto
            // não builda alvo mobile hoje (gen/ só tem schemas), mas o guard
            // é o recomendado pela doc oficial do plugin, sem custo nenhum.
            #[cfg(desktop)]
            app.handle()
                .plugin(tauri_plugin_updater::Builder::new().build())?;

            // Linux (WebKitGTK) nega todo pedido de permissão do navegador por
            // padrão — sem isso, getUserMedia (scan de QR via webcam) sempre
            // falha com NotAllowedError, mesmo com o usuário nunca tendo visto
            // um prompt. Escopado só pra UserMediaPermissionRequest (câmera/
            // microfone) — qualquer outro tipo (geolocalização, notificação,
            // etc.) devolve `false` e cai no comportamento padrão (negar),
            // sem abrir a porta pra tudo. Ver project/INDEX.md, "QR no TOTP".
            #[cfg(target_os = "linux")]
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.with_webview(|webview| {
                    use webkit2gtk::{
                        glib::ObjectExt, PermissionRequestExt, UserMediaPermissionRequest,
                        WebViewExt,
                    };
                    webview.inner().connect_permission_request(|_, request| {
                        if request.is::<UserMediaPermissionRequest>() {
                            request.allow();
                            true
                        } else {
                            false
                        }
                    });
                });
            }

            let handle = app.handle().clone();
            let notify_handle = handle.clone();
            let notify_handle_message = handle.clone();
            let notify_handle_pin = handle.clone();
            let notify_handle_vault_edit = handle.clone();
            let notify_handle_autofill_address = handle.clone();
            let notify_handle_autofill_creditcard = handle.clone();
            tauri::async_runtime::spawn(async move {
                let state = handle.state::<local_signer_server::LocalSignerServerState>();
                let sign_request_state = handle
                    .state::<std::sync::Arc<sign_request::SignRequestState>>()
                    .inner()
                    .clone();
                let sign_message_state = handle
                    .state::<std::sync::Arc<sign_message::SignMessageState>>()
                    .inner()
                    .clone();
                let pin_state = handle
                    .state::<std::sync::Arc<pin::PinState>>()
                    .inner()
                    .clone();
                let vault_edit_state = handle
                    .state::<std::sync::Arc<vault_edit::VaultEditState>>()
                    .inner()
                    .clone();
                let autofill_address_state = handle
                    .state::<std::sync::Arc<autofill_address::AutofillAddressState>>()
                    .inner()
                    .clone();
                let autofill_creditcard_state = handle
                    .state::<std::sync::Arc<autofill_creditcard::AutofillCreditCardState>>()
                    .inner()
                    .clone();
                let config = local_signer_server::ServerConfigBuilder::new()
                    .sign_request(sign_request_state, move |payload| {
                        let _ = notify_handle.emit("truthid://sign-request", payload);
                    })
                    .sign_message(sign_message_state, move |payload| {
                        let _ = notify_handle_message.emit("truthid://sign-message", payload);
                    })
                    .pin(pin_state, move |payload| {
                        let _ = notify_handle_pin.emit("truthid://pin", payload);
                    })
                    .vault_edit(vault_edit_state, move |payload| {
                        let _ = notify_handle_vault_edit.emit("truthid://vault-edit", payload);
                    })
                    .autofill_address(autofill_address_state, move |payload| {
                        let _ = notify_handle_autofill_address
                            .emit("truthid://autofill-address", payload);
                    })
                    .autofill_creditcard(autofill_creditcard_state, move |payload| {
                        let _ = notify_handle_autofill_creditcard
                            .emit("truthid://autofill-creditcard", payload);
                    })
                    .build()
                    .expect("ServerConfig should build");
                let result = local_signer_server::start(&state, config).await;
                if let Err(e) = result {
                    eprintln!("failed to start local signer server: {e}");
                }
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            secret_storage_fallback_active,
            get_or_create_device_key,
            device_key_address,
            device_key_reset,
            device_key_create_in_file,
            sign_challenge,
            sign_session_hash,
            sign_user_op_hash,
            get_bundler_config,
            save_bundler_config,
            vault_key_exists,
            derive_vault_key_from_wallet,
            encrypt_vault_key_for_device,
            encrypt_key_for_device,
            generate_vault_key_hex,
            decrypt_and_set_vault_key,
            rotate_vault_key,
            vault_list_entries,
            vault_upsert_entry,
            vault_delete_entry,
            vault_list_profiles,
            vault_load_all,
            vault_add_profile,
            vault_rename_profile,
            vault_delete_profile,
            vault_encrypt,
            vault_decrypt,
            vault_export_backup,
            vault_import_backup,
            vault_publish,
            vault_document_write,
            vault_document_read,
            vault_pending_changes,
            vault_get_device_permissions,
            vault_set_device_permission,
            vault_set_favorite,
            local_signer_start,
            local_signer_stop,
            local_signer_status,
            get_pending_sign_request,
            respond_to_sign_request,
            check_sign_request_valid,
            get_pending_sign_message,
            respond_to_sign_message,
            get_pending_pin_request,
            respond_to_pin_request,
            get_pending_vault_edit_request,
            respond_to_vault_edit_request,
            get_pending_autofill_address_request,
            respond_to_autofill_address_request,
            get_pending_autofill_creditcard_request,
            respond_to_autofill_creditcard_request,
            ledger::is_ledger_connected,
            ledger::get_ledger_address,
            ledger::sign_ledger_transaction,
            ledger::sign_ledger_personal_message,
            trezor::is_trezor_connected,
            trezor::get_trezor_address,
            trezor::sign_trezor_transaction,
            trezor::sign_trezor_personal_message,
            local_wallet::local_wallet_generate,
            local_wallet::local_wallet_create_in_file,
            local_wallet::local_wallet_exists,
            local_wallet::local_wallet_address,
            local_wallet::sign_local_wallet_transaction,
            local_wallet::sign_local_wallet_personal_message,
            local_wallet::local_wallet_backup_confirmed,
            local_wallet::confirm_local_wallet_backup,
            app_lock::app_lock_is_enabled,
            app_lock::app_lock_enable,
            app_lock::app_lock_verify,
            app_lock::app_lock_disable,
            app_lock::app_lock_reset,
            arweave::arweave_generate_wallet,
            arweave::arweave_create_wallet_in_file,
            arweave::arweave_import_wallet,
            arweave::arweave_wallet_import_preview,
            arweave::arweave_wallet_exists,
            arweave::arweave_wallet_unreadable_backup,
            arweave::arweave_wallet_address,
            arweave::arweave_wallet_can_sign,
            arweave::arweave_wallet_balance,
            arweave::arweave_wallet_transactions,
            arweave::arweave_publish,
            arweave::arweave_get_status,
            arweave::arweave_fetch,
            bitwarden_import::bitwarden_decrypt_export,
            bitwarden_import::bitwarden_parse_export
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Key};
    use k256::ecdsa::SigningKey;
    use k256::elliptic_curve::ecdh::diffie_hellman;
    use k256::elliptic_curve::sec1::FromSec1Point;
    use k256::PublicKey;

    /// Corpo de uma função de `lib.rs`, sem comentários, espaços nem vírgula
    /// final. Os comandos mexem no cofre real, então a fiação é lida no texto.
    fn lib_function_body(signature: &str) -> String {
        let source = include_str!("lib.rs");
        let body = &source[source.find(signature).expect("função em lib.rs")..];
        body[..body.find("\n}").expect("fim da função")]
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .flat_map(str::split_whitespace)
            .collect::<String>()
            .replace(",)", ")")
    }

    #[test]
    fn publish_runs_entirely_under_the_publish_lock() {
        let body = lib_function_body("fn vault_publish(");
        assert!(
            body.contains("vault::with_publish_lock(publish_current_vault()).await"),
            "{body}"
        );
        assert!(!body.contains("vault::load()"), "{body}");
        let loader = lib_function_body("fn publish_current_vault(");
        assert!(loader.contains("vault::load()"), "{loader}");
        assert!(
            loader.contains(
                "let_guard=vault::lock_vault();letv=vault::load()?;\
                 letcached=|id:&str|matches!(vault::read_document_blob(id),Ok(Some(_)));\
                 ifvault::unpinned_documents_are_cached(&v,cached){vault::save(&v)?;}v};"
            ),
            "{loader}"
        );
        assert_eq!(loader.matches("vault::save(").count(), 1, "{loader}");
    }

    // P160.10/P169: a fiação do restore com a transação de documento legado.
    // O comportamento da transação/save é exercitado pelos testes injetados;
    // aqui fica o texto que escolhe o prepare real, o diretório real e a ordem
    // save → commit/rollback.
    #[test]
    fn restore_wiring_uses_the_document_transaction_and_commits_after_save() {
        let command = lib_function_body("fn vault_import_backup(");
        assert!(command.contains("import_backup_value_with("), "{command}");
        assert!(
            command.contains("vault::prepare_legacy_document_writes(v)"),
            "{command}"
        );
        assert!(
            command.contains("vault::DocumentRestoreTxn::apply(&dir,writes)"),
            "{command}"
        );
        assert!(
            command.contains("save_restored_vault(&mutimported,txn,|v|vault::save(v))"),
            "{command}"
        );
        let save = lib_function_body("fn save_restored_vault(");
        assert!(save.contains("matchsave(imported)"), "{save}");
        assert!(save.contains("txn.commit()"), "{save}");
        assert!(save.contains("txn.rollback()"), "{save}");
        let save_at = save.find("matchsave(imported)").unwrap();
        let commit_at = save.find("txn.commit()").unwrap();
        let rollback_at = save.find("txn.rollback()").unwrap();
        assert!(save_at < commit_at && save_at < rollback_at, "{save}");
    }

    // A publicação grava o ponteiro de um documento fora da thread principal:
    // todo comando que carrega, muda e grava o cofre precisa da trava.
    #[test]
    fn setting_a_device_permission_takes_the_vault_lock() {
        let body = lib_function_body("fn vault_set_device_permission(");
        assert!(
            body.contains("let_guard=vault::lock_vault();letmutv=vault::load()?;"),
            "{body}"
        );
    }

    // P160.23: a data que a tela viu chega até o cofre.
    #[test]
    fn upserting_an_entry_passes_the_expected_date_under_the_vault_lock() {
        let body = lib_function_body("fn vault_upsert_entry(");
        assert!(body.contains("expected_updated_at:Option<u64>"), "{body}");
        assert!(
            body.contains(
                "let_guard=vault::lock_vault();letmutv=vault::load()?;\
                 letsaved=v.upsert_expecting(entry,expected_updated_at)?;"
            ),
            "{body}"
        );
    }

    // P160.10: gravar o arquivo novo apaga o ponteiro do antigo, sob a trava.
    #[test]
    fn writing_a_document_forgets_the_old_pointer_under_the_vault_lock() {
        let body = lib_function_body("fn vault_document_write(");
        assert!(
            body.contains(
                "let_guard=vault::lock_vault();letmutv=vault::load()?;\
                 vault::write_document_blob(&entry_id,&plaintext)?;\
                 ifv.forget_document_pointer(&entry_id){vault::save(&v)?;}Ok(())"
            ),
            "{body}"
        );
    }

    #[test]
    fn rotation_waits_for_publish_then_runs_on_the_main_thread() {
        let body = lib_function_body("fn rotate_vault_key(");
        assert!(body.contains("vault::with_publish_lock(async"), "{body}");
        assert!(
            body.contains("on_main_thread(app,move||vault::rotate_vault_key(&new_key)).await"),
            "{body}"
        );
        let helper = lib_function_body("fn on_main_thread<");
        // O `work()` tem de rodar DENTRO da closure, não só o envio do resultado.
        assert!(
            helper.contains("app.run_on_main_thread(move||{let_=done.send(work());})"),
            "{helper}"
        );
    }

    // P160.11: os documentos que faltam são listados na thread principal,
    // baixados fora dela e só então a chave é trocada, tudo sob a mesma trava.
    #[test]
    fn rotation_downloads_missing_documents_before_changing_the_key() {
        let body = lib_function_body("fn rotate_vault_key(");
        let position = |needle: &str| {
            body.find(needle)
                .unwrap_or_else(|| panic!("falta {needle} em {body}"))
        };
        let lock = position("vault::with_publish_lock(async");
        let list = position("on_main_thread(app.clone(),missing_documents).await?");
        let download = position("vault::prefetch_documents(missing,fetch_document,");
        let rotate = position("vault::rotate_vault_key(&new_key)");
        assert!(
            lock < list && list < download && download < rotate,
            "{body}"
        );
        position("vault::decrypt(blob).is_ok()");
        position("cache_on_main_thread(main.clone(),document,blob)");

        let lister = lib_function_body("fn missing_documents(");
        assert!(lister.contains("vault::load()"), "{lister}");
        assert!(lister.contains("vault::missing_documents("), "{lister}");
        let store = lib_function_body("fn cache_on_main_thread(");
        assert!(
            store.contains(
                "on_main_thread(app,move||vault::cache_if_still_missing(&document,&blob)).await"
            ),
            "{store}"
        );
    }

    // Abrir um documento durante a rotação não pode gravar o blob da chave antiga
    // por cima do recifrado, nem guardar o que não abre.
    #[test]
    fn opening_a_document_caches_only_what_decrypts_and_is_still_missing() {
        let body = lib_function_body("fn vault_document_read(");
        let position = |needle: &str| {
            body.find(needle)
                .unwrap_or_else(|| panic!("falta {needle} em {body}"))
        };
        let decrypt = position("vault::decrypt(&fetched)?");
        let cache = position("cache_on_main_thread(app,document,fetched).await");
        assert!(decrypt < cache, "{body}");
        // Nenhum guardar antes de decifrar, com quaisquer argumentos.
        assert!(decrypt < position("cache_on_main_thread("), "{body}");
        assert!(!body.contains("cache_document_blob_raw"), "{body}");
    }

    /// Servidor de um pedido só, que responde `body`.
    fn serve_once(body: &'static str) -> String {
        use std::io::{Read, Write};

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let _ = socket.read(&mut [0u8; 1024]);
            let _ = write!(
                socket,
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
        });
        url
    }

    #[tokio::test]
    async fn a_document_download_stops_above_the_size_limit() {
        let client = document_client(std::time::Duration::from_secs(5));

        let within = fetch_limited(&client, &serve_once("0123456789"), 10).await;
        assert_eq!(within, Ok(b"0123456789".to_vec()));
        let above = fetch_limited(&client, &serve_once("0123456789"), 9).await;
        assert!(above.is_err(), "{above:?}");
    }

    #[tokio::test]
    async fn a_stalled_document_download_gives_up() {
        use std::time::Duration;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            // Aceita e nunca responde.
            let _socket = listener.accept().await.unwrap();
            std::future::pending::<()>().await;
        });

        let client = document_client(Duration::from_millis(200));
        let fetch = fetch_limited(&client, &url, DOCUMENT_MAX_BYTES);
        let result = tokio::time::timeout(Duration::from_secs(3), fetch).await;
        server.abort();

        assert!(
            matches!(result, Ok(Err(_))),
            "o download ficou preso ou devolveu dados"
        );
    }

    // Round-trip completo: cifra com encrypt_bytes_for_device (lado Desktop) e
    // decifra reimplementando exatamente o que decryptVaultKeyFromPairing faz
    // no mobile (ECDH + SHA-256 + AES-256-GCM). Existe pra pegar exatamente o
    // bug achado na Sessão 92: a chave AES era o segredo ECDH cru, sem o hash
    // SHA-256 que o mobile sempre esperou — toda vault key entregue via
    // pareamento falhava a decifra com erro de MAC, mesmo com o blob correto
    // on-chain. Sem este teste, o mesmo bug pode voltar (ex: alguém "otimiza"
    // e remove o Sha256::digest de novo) sem que `cargo test` reclame.
    #[test]
    fn encrypt_bytes_for_device_round_trips_with_mobile_side_decryption() {
        let device_priv = SigningKey::generate();
        let device_pub_hex = hex::encode(
            device_priv
                .verifying_key()
                .to_sec1_point(false) // uncompressed, 65 bytes — mesmo formato que o mobile envia
                .as_bytes(),
        );
        let vault_key = b"0123456789abcdef0123456789abcdef"; // 32 bytes fake vault key

        let blob_b64 = encrypt_bytes_for_device(vault_key, &format!("0x{device_pub_hex}"))
            .expect("encryption should succeed");

        use base64::{engine::general_purpose::STANDARD, Engine as _};
        let blob = STANDARD.decode(blob_b64).expect("valid base64");

        let ephemeral_pub_bytes = &blob[0..33];
        let nonce_bytes = &blob[33..45];
        let ciphertext = &blob[45..];

        let point = k256::Sec1Point::from_bytes(ephemeral_pub_bytes).expect("valid point");
        let ephemeral_pub = PublicKey::from_sec1_point(&point).unwrap();

        let shared = diffie_hellman(device_priv.as_nonzero_scalar(), ephemeral_pub.as_affine());
        let aes_key_bytes = Sha256::digest(shared.raw_secret_bytes());
        let aes_key = Key::<Aes256Gcm>::from_slice(&aes_key_bytes);
        let cipher = Aes256Gcm::new(aes_key);

        let plaintext = cipher
            .decrypt(nonce_bytes.into(), ciphertext)
            .expect("decryption should succeed with matching SHA-256-derived key");

        assert_eq!(plaintext, vault_key);
    }

    // Vetor cruzado fixo, gerado uma vez rodando o EciesService.encrypt real
    // do Dart (mobile/tool/gen_ecies_vector.dart, descartado depois de gerar
    // este vetor) contra uma chave privada de teste determinística
    // (SHA-256("truthid-ecies-fixed-test-vector-v1")). O mesmo trio
    // {recipientPrivateKeyHex, blobBase64, expectedPlaintextHex} também é
    // usado em `mobile/test/services/ecies_service_test.dart` e em
    // `extension/src/crypto/ecies.test.ts` — os três decifram o mesmo blob e
    // conferem o mesmo plaintext, provando interoperabilidade determinística
    // entre Rust, Dart e JS sem precisar de dois dispositivos reais (fecha o
    // sentido que o teste acima não cobre: o mobile agora também cifra, não
    // só decifra). Achado no caminho, ao gerar este vetor: o
    // `decryptVaultKeyFromPairing` do Dart usava `SecretBox(ciphertext, mac:
    // Mac.empty)` com o tag já concatenado ao ciphertext — o pacote
    // `cryptography` recalcula o MAC sobre o `cipherText` inteiro e nunca
    // bate contra `Mac.empty`, então essa chamada sempre lançava erro de MAC
    // em runtime real. Corrigido no Dart pra usar `SecretBox.fromConcatenation`.
    // A Sessão 92 nunca pegou isso porque o teste Rust de lá reimplementa o
    // decrypt em Rust puro, sem nunca chamar o código Dart de verdade.
    #[test]
    fn dart_produced_blob_decrypts_correctly() {
        let recipient_priv_hex = "ebea44b99557c83965e6152a1393a5c6d74fe114f0a626f51bb2349e815136b2";
        let blob_b64 = "AqQAXxG3rw53DVihUXbTzqHcENoLZGbHFsnNHPFvZduk0FF00QwiZMLWLCs8q19CzAj4kYiWXr1jUTn0tUxh1ibNVbwPQiCSBZAJdH1eqE86qT1Na5ytsA==";
        let expected_plaintext_hex = "747275746869642d7661756c742d656e7472792d66697874757265";

        use base64::{engine::general_purpose::STANDARD, Engine as _};
        let recipient_priv_bytes = hex::decode(recipient_priv_hex).expect("valid hex");
        let recipient_priv =
            SigningKey::from_slice(&recipient_priv_bytes).expect("valid private key");

        let blob = STANDARD.decode(blob_b64).expect("valid base64");
        let ephemeral_pub_bytes = &blob[0..33];
        let nonce_bytes = &blob[33..45];
        let ciphertext = &blob[45..];

        let point = k256::Sec1Point::from_bytes(ephemeral_pub_bytes).expect("valid point");
        let ephemeral_pub = PublicKey::from_sec1_point(&point).unwrap();

        let shared = diffie_hellman(
            recipient_priv.as_nonzero_scalar(),
            ephemeral_pub.as_affine(),
        );
        let aes_key_bytes = Sha256::digest(shared.raw_secret_bytes());
        let aes_key = Key::<Aes256Gcm>::from_slice(&aes_key_bytes);
        let cipher = Aes256Gcm::new(aes_key);

        let plaintext = cipher
            .decrypt(nonce_bytes.into(), ciphertext)
            .expect("Rust should decrypt a blob produced by the real Dart EciesService.encrypt");

        assert_eq!(hex::encode(&plaintext), expected_plaintext_hex);
    }

    // decrypt_bytes_for_device é o lado inverso de encrypt_bytes_for_device,
    // extraído pra rotação de DEK (device que não iniciou a revogação
    // precisa conseguir receber a chave nova redistribuída). Round-trip
    // completo: cifra e decifra com a mesma primitiva, os dois lados agora
    // são funções reais, não reimplementação inline de teste.
    #[test]
    fn decrypt_bytes_for_device_round_trips_with_encrypt_bytes_for_device() {
        let device_priv = SigningKey::generate();
        let device_priv_hex = hex::encode(device_priv.to_bytes());
        let device_pub_hex = hex::encode(device_priv.verifying_key().to_sec1_point(false).as_bytes());

        let vault_key = b"0123456789abcdef0123456789abcdef"; // 32 bytes fake vault key
        let blob_b64 = encrypt_bytes_for_device(vault_key, &format!("0x{device_pub_hex}"))
            .expect("encryption should succeed");

        let plaintext = decrypt_bytes_for_device(&blob_b64, &device_priv_hex)
            .expect("decryption should succeed with matching private key");

        assert_eq!(plaintext, vault_key);
    }

    // Mesmo vetor cruzado do teste dart_produced_blob_decrypts_correctly
    // acima, agora contra a função real (não a reimplementação inline) —
    // prova que decrypt_bytes_for_device também decifra corretamente um
    // blob produzido pelo EciesService.encrypt real do Dart.
    #[test]
    fn decrypt_bytes_for_device_decrypts_dart_produced_blob() {
        let recipient_priv_hex = "ebea44b99557c83965e6152a1393a5c6d74fe114f0a626f51bb2349e815136b2";
        let blob_b64 = "AqQAXxG3rw53DVihUXbTzqHcENoLZGbHFsnNHPFvZduk0FF00QwiZMLWLCs8q19CzAj4kYiWXr1jUTn0tUxh1ibNVbwPQiCSBZAJdH1eqE86qT1Na5ytsA==";
        let expected_plaintext_hex = "747275746869642d7661756c742d656e7472792d66697874757265";

        let plaintext = decrypt_bytes_for_device(blob_b64, recipient_priv_hex)
            .expect("should decrypt a blob produced by the real Dart EciesService.encrypt");

        assert_eq!(hex::encode(&plaintext), expected_plaintext_hex);
    }

    // --- Caracterização dos adaptadores ECIES (ADR 0001: o miolo vai para `truthid-ecies`). ---
    // Fixam formato de entrada e texto de erro que o desktop já tem, antes da migração: o texto
    // esperado foi copiado do código de `encrypt_bytes_for_device` e `decrypt_bytes_for_device`.

    const ECIES_PUBKEY_LEN_ERR: &str =
        "device_pubkey must be 33-byte (compressed) or 65-byte (uncompressed) secp256k1 key";
    const ECIES_PLAINTEXT: &[u8] = b"0123456789abcdef0123456789abcdef";

    /// (chave privada em hex, pública não comprimida em hex, pública comprimida em hex)
    fn ecies_device() -> (String, String, String) {
        let key = SigningKey::generate();
        (
            hex::encode(key.to_bytes()),
            hex::encode(key.verifying_key().to_sec1_point(false).as_bytes()),
            hex::encode(key.verifying_key().to_sec1_point(true).as_bytes()),
        )
    }

    fn ecies_b64(bytes: &[u8]) -> String {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        STANDARD.encode(bytes)
    }

    fn ecies_unb64(text: &str) -> Vec<u8> {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        STANDARD.decode(text).expect("base64 padrão")
    }

    /// Premissa dos testes de recusa: a mesma entrada, sem o defeito, cifra e decifra.
    fn ecies_valid_blob(priv_hex: &str, pub_hex: &str) -> String {
        let blob = encrypt_bytes_for_device(ECIES_PLAINTEXT, pub_hex).expect("premissa: cifra");
        assert_eq!(
            decrypt_bytes_for_device(&blob, priv_hex).expect("premissa: decifra"),
            ECIES_PLAINTEXT
        );
        blob
    }

    /// Uma chave pública comprimida (33 bytes) com prefixo válido, mas fora da curva.
    fn ecies_off_curve_compressed() -> Vec<u8> {
        (0u8..=255)
            .map(|x| {
                let mut key = vec![0u8; 33];
                key[0] = 0x02;
                key[32] = x;
                key
            })
            .find(|key| {
                let point = k256::Sec1Point::from_bytes(key).expect("prefixo 02 de 33 bytes");
                PublicKey::from_sec1_point(&point).into_option().is_none()
            })
            .expect("algum x pequeno não tem y na curva")
    }

    #[test]
    fn encrypt_bytes_for_device_accepts_0x_bare_and_compressed_public_keys() {
        let (priv_hex, uncompressed, compressed) = ecies_device();
        let cases = [
            ("65 bytes com 0x", format!("0x{uncompressed}")),
            ("65 bytes sem 0x", uncompressed.clone()),
            ("33 bytes sem 0x", compressed.clone()),
            ("33 bytes com 0x", format!("0x{compressed}")),
        ];

        let mut errors = Vec::new();
        for (name, pub_hex) in &cases {
            let outcome = encrypt_bytes_for_device(ECIES_PLAINTEXT, pub_hex)
                .and_then(|blob| decrypt_bytes_for_device(&blob, &priv_hex));
            if outcome.as_deref() != Ok(ECIES_PLAINTEXT) {
                errors.push(format!("{name}: {outcome:?}"));
            }
        }
        assert!(errors.is_empty(), "{errors:#?}");
    }

    #[test]
    fn encrypt_bytes_for_device_output_is_canonical_standard_base64() {
        let (_, uncompressed, _) = ecies_device();

        // 200 cifras: com o alfabeto errado (URL_SAFE) algum blob traria `-` ou `_`.
        let mut errors = Vec::new();
        for i in 0..200 {
            let blob = encrypt_bytes_for_device(ECIES_PLAINTEXT, &uncompressed).unwrap();
            if ecies_b64(&ecies_unb64(&blob)) != blob {
                errors.push(format!("cifra {i}: {blob}"));
            }
        }
        assert!(errors.is_empty(), "{errors:#?}");
    }

    #[test]
    fn encrypt_bytes_for_device_refuses_public_keys_of_the_wrong_length() {
        let (priv_hex, uncompressed, compressed) = ecies_device();
        ecies_valid_blob(&priv_hex, &uncompressed);
        let (comp, unc) = (hex::decode(&compressed).unwrap(), hex::decode(&uncompressed).unwrap());
        let cases = [
            ("vazia", vec![]),
            ("32 bytes", comp[..32].to_vec()),
            ("34 bytes", [comp.clone(), vec![0u8]].concat()),
            ("64 bytes", unc[..64].to_vec()),
            ("66 bytes", [unc.clone(), vec![0u8]].concat()),
        ];

        let mut errors = Vec::new();
        for (name, key) in &cases {
            let outcome = encrypt_bytes_for_device(ECIES_PLAINTEXT, &hex::encode(key));
            if outcome != Err(ECIES_PUBKEY_LEN_ERR.to_string()) {
                errors.push(format!("{name}: {outcome:?}"));
            }
        }
        assert!(errors.is_empty(), "{errors:#?}");
    }

    #[test]
    fn encrypt_bytes_for_device_refuses_off_curve_and_non_hex_public_keys() {
        let (priv_hex, uncompressed, _) = ecies_device();
        ecies_valid_blob(&priv_hex, &uncompressed);

        assert_eq!(
            encrypt_bytes_for_device(ECIES_PLAINTEXT, &hex::encode(ecies_off_curve_compressed())),
            Err("invalid public key".to_string())
        );
        assert!(encrypt_bytes_for_device(ECIES_PLAINTEXT, "zz").is_err());
    }

    // P123 11c5 (a'2): a chave de criptografia do aparelho que não é hex volta com texto fixo, sem eco
    // do caractere nem da posição (o `hex` 0.4.3 dizia `Invalid character 'g' at position 5`,
    // `Odd number of digits`). "zz": caractere inválido; "abc": tamanho ímpar; "é": fora do ASCII;
    // "0xzz": o prefixo sai e sobra lixo; "ab c d": 6 bytes com espaço DENTRO. A premissa: a mesma
    // chave sem o defeito cifra.
    #[test]
    fn device_public_key_that_is_not_hex_is_refused_with_the_fixed_text() {
        let (priv_hex, uncompressed, _) = ecies_device();
        ecies_valid_blob(&priv_hex, &uncompressed);

        let mut errados: Vec<String> = Vec::new();
        for ruim in ["zz", "abc", "é", "0xzz", "ab c d"] {
            let got = encrypt_bytes_for_device(ECIES_PLAINTEXT, ruim);
            if got != Err(INVALID_DEVICE_PUBKEY_HEX.to_string()) {
                errados.push(format!("{ruim:?} -> {got:?}"));
            }
        }
        // Hex válido de outro tamanho (e o campo só com "0x") segue no erro de tamanho, como antes.
        for curto in ["ab", "0x", ""] {
            let got = encrypt_bytes_for_device(ECIES_PLAINTEXT, curto);
            if got != Err(DEVICE_PUBKEY_LENGTH_ERROR.to_string()) {
                errados.push(format!("{curto:?} -> {got:?}"));
            }
        }
        assert!(errados.is_empty(), "{errados:#?}");
    }

    // Os 3 textos que a tela procura (`isDevicePubkeyInvalidError`): a frase inteira de cada um, copiada
    // do código. O teste do front os lê do `lib.rs`; este fixa o valor deste lado.
    #[test]
    fn device_public_key_error_texts_are_the_fixed_ones_the_screen_matches() {
        assert_eq!(
            INVALID_DEVICE_PUBKEY_HEX,
            "the device encryption key is not valid hex"
        );
        assert_eq!(
            DEVICE_PUBKEY_LENGTH_ERROR,
            "device_pubkey must be 33-byte (compressed) or 65-byte (uncompressed) secp256k1 key"
        );
        assert_eq!(INVALID_DEVICE_PUBKEY_POINT, "invalid public key");
    }

    #[test]
    fn decrypt_bytes_for_device_accepts_a_0x_prefixed_private_key() {
        let (priv_hex, uncompressed, _) = ecies_device();
        let blob = ecies_valid_blob(&priv_hex, &uncompressed);

        let plaintext = decrypt_bytes_for_device(&blob, &format!("0x{priv_hex}"));

        assert_eq!(plaintext.as_deref(), Ok(ECIES_PLAINTEXT));
    }

    // P123 11a (auditor): o `decrypt` tirava TODOS os `0x` do começo antes do helper e aceitava
    // chaves que o endereço, a assinatura e o reset recusam (`0x0x<k>`, `0x <k>`,
    // `0x\u{feff}<k>`, `0x0X<k>`). Agora só o helper decide: um `0x`/`0X`, BOM e espaço nas pontas.
    #[test]
    fn decrypt_bytes_for_device_agrees_with_the_helper_on_0x_and_bom() {
        let (priv_hex, uncompressed, _) = ecies_device();
        let blob = ecies_valid_blob(&priv_hex, &uncompressed);
        let aceitas = [
            priv_hex.clone(),
            format!("0x{priv_hex}"),
            format!("0X{priv_hex}"),
            format!("\u{feff}0x{priv_hex}\n"),
        ];
        let recusadas = [
            format!("0x0x{priv_hex}"),
            format!("0x {priv_hex}"),
            format!("0x\u{feff}{priv_hex}"),
            format!("0x0X{priv_hex}"),
        ];
        let mut errados: Vec<String> = Vec::new();
        for key in &aceitas {
            let out = decrypt_bytes_for_device(&blob, key);
            if out.as_deref() != Ok(ECIES_PLAINTEXT) {
                errados.push(format!("devia aceitar {key:?} -> {out:?}"));
            }
        }
        for key in &recusadas {
            let out = decrypt_bytes_for_device(&blob, key);
            if out.is_ok() || out != Err(INVALID_DEVICE_KEY_HEX.to_string()) {
                errados.push(format!("devia recusar {key:?} -> {out:?}"));
            }
        }
        assert!(errados.is_empty(), "{errados:#?}");
    }

    #[test]
    fn decrypt_bytes_for_device_refuses_input_that_is_not_base64() {
        let (priv_hex, uncompressed, _) = ecies_device();
        ecies_valid_blob(&priv_hex, &uncompressed);

        assert!(decrypt_bytes_for_device("***not base64***", &priv_hex).is_err());
    }

    #[test]
    fn decrypt_bytes_for_device_refuses_a_blob_shorter_than_the_minimum() {
        let (priv_hex, uncompressed, _) = ecies_device();
        let valid = ecies_unb64(&ecies_valid_blob(&priv_hex, &uncompressed));
        assert!(valid.len() >= 33 + 12 + 16);

        let mut errors = Vec::new();
        for len in [0, 33, 45, 60] {
            let outcome = decrypt_bytes_for_device(&ecies_b64(&valid[..len]), &priv_hex);
            if outcome != Err("blob too short for ECIES format".to_string()) {
                errors.push(format!("len {len}: {outcome:?}"));
            }
        }
        assert!(errors.is_empty(), "{errors:#?}");
    }

    #[test]
    fn decrypt_bytes_for_device_refuses_a_private_key_that_is_not_a_valid_32_byte_scalar() {
        let (priv_hex, uncompressed, _) = ecies_device();
        let blob = ecies_valid_blob(&priv_hex, &uncompressed);

        let mut errors = Vec::new();
        for len in [31usize, 33] {
            let outcome = decrypt_bytes_for_device(&blob, &"ab".repeat(len));
            if outcome != Err(format!("device key must be 32 bytes, got {len}")) {
                errors.push(format!("len {len}: {outcome:?}"));
            }
        }
        // 32 zeros: tamanho certo, mas zero não é chave.
        if decrypt_bytes_for_device(&blob, &"00".repeat(32)).is_ok() {
            errors.push("32 zeros foi aceito".to_string());
        }
        assert!(errors.is_empty(), "{errors:#?}");
    }

    #[test]
    fn decrypt_bytes_for_device_refuses_the_wrong_key_and_any_tampered_region() {
        let (priv_hex, uncompressed, _) = ecies_device();
        let (other_priv_hex, _, _) = ecies_device();
        let valid = ecies_unb64(&ecies_valid_blob(&priv_hex, &uncompressed));

        let mut errors = Vec::new();
        let outcome = decrypt_bytes_for_device(&ecies_b64(&valid), &other_priv_hex);
        if outcome != Err("ECIES decrypt failed".to_string()) {
            errors.push(format!("chave errada: {outcome:?}"));
        }
        // nonce (byte 33), ciphertext (byte 45) e tag (último byte).
        for index in [33, 45, valid.len() - 1] {
            let mut tampered = valid.clone();
            tampered[index] ^= 0x01;
            let outcome = decrypt_bytes_for_device(&ecies_b64(&tampered), &priv_hex);
            if outcome != Err("ECIES decrypt failed".to_string()) {
                errors.push(format!("byte {index}: {outcome:?}"));
            }
        }
        assert!(errors.is_empty(), "{errors:#?}");
    }

    #[test]
    fn decrypt_bytes_for_device_refuses_an_off_curve_ephemeral_key() {
        let (priv_hex, uncompressed, _) = ecies_device();
        let mut blob = ecies_unb64(&ecies_valid_blob(&priv_hex, &uncompressed));
        blob[..33].copy_from_slice(&ecies_off_curve_compressed());

        assert_eq!(
            decrypt_bytes_for_device(&ecies_b64(&blob), &priv_hex),
            Err("invalid ephemeral public key".to_string())
        );
    }

    // Vetor cruzado fixo, o mesmo de
    // `mobile/test/services/device_key_signature_vector_test.dart` (chave
    // #0 padrão do Anvil/Hardhat, pública, sem fundos reais) — prova que
    // `sign_eip191_hash_raw` (usada por `sign_session_hash` e
    // `sign_user_op_hash`) produz byte a byte a mesma assinatura que
    // `EthPrivateKey.signPersonalMessageToUint8List` no Dart (que por sua
    // vez já bate com `viem`'s `signMessage`) pro mesmo par (chave, hash).
    #[test]
    fn sign_eip191_hash_raw_matches_known_vector_from_dart_and_viem() {
        let priv_bytes =
            hex::decode("ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80")
                .expect("valid hex");
        let hash_bytes = Keccak256::digest(b"truthid-14.9.4-known-signature-vector");

        let (signature, recovery_id) =
            sign_eip191_hash_raw(&priv_bytes, &hash_bytes).expect("signing should succeed");
        let v = recovery_id.to_byte() + 27u8;
        let sig_hex = format!("0x{}{:02x}", hex::encode(signature.to_bytes()), v);

        assert_eq!(
            sig_hex,
            "0xc957aeb33d6e8289d733442cf9b44fbafc6c1c07fbb71eef974c724cc087dea\
e0a4be53c6a97b8f41e53559d6327017adcf62341fc176583751ab61f1020f85\
51c"
        );
    }

    // Achado real, Sessão 221: a wallet Arweave (JWK) nunca entrava no
    // backup exportável do Vault — reinstalar o app/trocar de device
    // gerava uma wallet nova do zero, órfã de qualquer saldo já enviado
    // pra wallet antiga, sem nenhuma forma de recuperação. Estes testes
    // cobrem a lógica pura de inserir/extrair a chave do envelope do
    // backup (sem tocar $HOME/keyring reais, mesma convenção já usada no
    // resto do arquivo) — o round-trip completo dos comandos
    // vault_export_backup/vault_import_backup (que tocam estado global de
    // verdade) é validado manualmente, não em cargo test.
    #[test]
    fn splice_arweave_wallet_into_export_adds_field_when_wallet_present() {
        let value =
            serde_json::json!({"version": 1, "entries": [], "profile_names": [], "device_permissions": []});
        let spliced = splice_arweave_wallet_into_export(value, Some("fake-jwk-json".to_string()));
        assert_eq!(spliced["arweave_wallet_jwk"], "fake-jwk-json");
    }

    #[test]
    fn splice_arweave_wallet_into_export_is_noop_when_no_wallet() {
        let value =
            serde_json::json!({"version": 1, "entries": [], "profile_names": [], "device_permissions": []});
        let spliced = splice_arweave_wallet_into_export(value.clone(), None);
        assert_eq!(spliced, value);
        assert!(spliced.get("arweave_wallet_jwk").is_none());
    }

    #[test]
    fn extract_arweave_wallet_from_import_reads_field_when_present() {
        let value = serde_json::json!({"version": 1, "arweave_wallet_jwk": "fake-jwk-json"});
        assert_eq!(
            extract_arweave_wallet_from_import(&value),
            Some("fake-jwk-json".to_string())
        );
    }

    #[test]
    fn extract_arweave_wallet_from_import_returns_none_for_old_format_backup() {
        // Simula um backup gerado antes desta mudança — sem o campo extra.
        let value =
            serde_json::json!({"version": 1, "entries": [], "profile_names": [], "device_permissions": []});
        assert_eq!(extract_arweave_wallet_from_import(&value), None);
    }

    #[test]
    fn splice_then_extract_round_trips() {
        let value = serde_json::json!({"version": 1});
        let spliced =
            splice_arweave_wallet_into_export(value, Some("round-trip-jwk".to_string()));
        assert_eq!(
            extract_arweave_wallet_from_import(&spliced),
            Some("round-trip-jwk".to_string())
        );
    }

    // Mesmo padrão dos testes acima, agora pra chave privada (hex) da wallet
    // local (P78, pedaço 1) embutida no backup exportável.
    #[test]
    fn splice_local_wallet_into_export_adds_field_when_wallet_present() {
        let value =
            serde_json::json!({"version": 1, "entries": [], "profile_names": [], "device_permissions": []});
        let spliced = splice_local_wallet_into_export(value, Some("fake-priv-hex".to_string()));
        assert_eq!(spliced["local_wallet_private_key"], "fake-priv-hex");
    }

    #[test]
    fn splice_local_wallet_into_export_is_noop_when_no_wallet() {
        let value =
            serde_json::json!({"version": 1, "entries": [], "profile_names": [], "device_permissions": []});
        let spliced = splice_local_wallet_into_export(value.clone(), None);
        assert_eq!(spliced, value);
        assert!(spliced.get("local_wallet_private_key").is_none());
    }

    #[test]
    fn extract_local_wallet_from_import_reads_field_when_present() {
        let value = serde_json::json!({"version": 1, "local_wallet_private_key": "fake-priv-hex"});
        assert_eq!(
            extract_local_wallet_from_import(&value),
            Some("fake-priv-hex".to_string())
        );
    }

    #[test]
    fn extract_local_wallet_from_import_returns_none_for_old_format_backup() {
        let value =
            serde_json::json!({"version": 1, "entries": [], "profile_names": [], "device_permissions": []});
        assert_eq!(extract_local_wallet_from_import(&value), None);
    }

    #[test]
    fn splice_then_extract_round_trips_local_wallet() {
        let value = serde_json::json!({"version": 1});
        let spliced =
            splice_local_wallet_into_export(value, Some("round-trip-priv-hex".to_string()));
        assert_eq!(
            extract_local_wallet_from_import(&spliced),
            Some("round-trip-priv-hex".to_string())
        );
    }

    // P84 #8 — duas chaves arbitrárias válidas (não precisa de vetor
    // "conhecido" tipo Anvil, `derive_address_matches_known_vector` em
    // `local_wallet.rs` já cobre isso), construídas por repetição pra evitar
    // erro de contagem de caracteres hex.
    #[test]
    fn local_wallet_keys_conflict_returns_false_for_same_key() {
        let key_a = "11".repeat(32);
        assert_eq!(local_wallet_keys_conflict(&key_a, &key_a), Ok(false));
    }

    #[test]
    fn local_wallet_keys_conflict_returns_true_for_different_keys() {
        let key_a = "11".repeat(32);
        let key_b = "22".repeat(32);
        assert_eq!(local_wallet_keys_conflict(&key_a, &key_b), Ok(true));
    }

    // P117: o que o import faz com as wallets do backup. As leituras vêm
    // prontas (`Result<Option<_>>`), então estes testes não tocam o keyring.
    const KEYRING_DOWN: &str = "keyring unavailable and no fallback file found";

    fn backup_with(local: Option<&str>, arweave: Option<&str>) -> serde_json::Value {
        let mut v = serde_json::json!({"version": 1});
        if let Some(l) = local {
            v["local_wallet_private_key"] = serde_json::Value::String(l.to_string());
        }
        if let Some(a) = arweave {
            v["arweave_wallet_jwk"] = serde_json::Value::String(a.to_string());
        }
        v
    }

    fn down() -> Result<Option<String>, String> {
        Err(KEYRING_DOWN.to_string())
    }

    #[test]
    fn plan_wallet_import_refuses_when_the_local_wallet_read_failed_and_the_backup_has_one() {
        let key = "11".repeat(32);
        let out = plan_wallet_import(&backup_with(Some(&key), None), down(), Ok(None));
        assert_eq!(out, Err(KEYRING_DOWN.to_string()));
    }

    #[test]
    fn plan_wallet_import_refuses_when_the_arweave_read_failed_and_the_backup_has_one() {
        let out = plan_wallet_import(&backup_with(None, Some("{\"kty\":\"RSA\"}")), Ok(None), down());
        assert_eq!(out, Err(KEYRING_DOWN.to_string()));
    }

    // Sem wallet no backup não há o que decidir: a leitura que falhou não
    // aborta o import (o resto do vault segue o seu caminho).
    #[test]
    fn plan_wallet_import_ignores_failed_reads_when_the_backup_has_no_wallet() {
        let out = plan_wallet_import(&backup_with(None, None), down(), down());
        assert_eq!(
            out,
            Ok(WalletImportPlan { arweave_to_set: None, local_to_set: None })
        );
    }

    // A leitura da Arweave que falhou não atrapalha um backup que só traz a
    // wallet local, e o inverso.
    #[test]
    fn plan_wallet_import_only_cares_about_the_read_of_the_wallet_the_backup_carries() {
        let key = "11".repeat(32);
        let only_local = plan_wallet_import(&backup_with(Some(&key), None), Ok(None), down());
        assert_eq!(
            only_local,
            Ok(WalletImportPlan { arweave_to_set: None, local_to_set: Some(key) })
        );
        let only_arweave =
            plan_wallet_import(&backup_with(None, Some("jwk")), down(), Ok(None));
        assert_eq!(
            only_arweave,
            Ok(WalletImportPlan { arweave_to_set: Some("jwk".to_string()), local_to_set: None })
        );
    }

    #[test]
    fn plan_wallet_import_restores_both_wallets_when_none_exists_here() {
        let key = "11".repeat(32);
        let out = plan_wallet_import(&backup_with(Some(&key), Some("jwk")), Ok(None), Ok(None));
        assert_eq!(
            out,
            Ok(WalletImportPlan {
                arweave_to_set: Some("jwk".to_string()),
                local_to_set: Some(key)
            })
        );
    }

    #[test]
    fn plan_wallet_import_keeps_the_existing_wallets() {
        let key = "11".repeat(32);
        let out = plan_wallet_import(
            &backup_with(Some(&key), Some("jwk-from-backup")),
            Ok(Some(key.clone())),
            Ok(Some("jwk-here".to_string())),
        );
        assert_eq!(
            out,
            Ok(WalletImportPlan { arweave_to_set: None, local_to_set: None })
        );
    }

    #[test]
    fn plan_wallet_import_aborts_when_the_backup_has_a_different_local_wallet() {
        let out = plan_wallet_import(
            &backup_with(Some(&"11".repeat(32)), None),
            Ok(Some("22".repeat(32))),
            Ok(None),
        );
        assert!(out.as_ref().is_err_and(|e| e.contains("import abortado")), "veio {out:?}");
    }

    #[test]
    fn plan_wallet_import_rejects_a_malformed_local_key_before_anything_else() {
        let out = plan_wallet_import(&backup_with(Some("not_hex"), None), down(), Ok(None));
        assert!(out.is_err());
        assert_ne!(out, Err(KEYRING_DOWN.to_string()), "deveria falhar pela chave, não pelo keyring");
    }

    // P123 (7 e 8): chave guardada de 24 a 31 bytes = a do backup sem os zeros à esquerda.
    // `key_without_zeros(n)` é a guardada (n bytes `11`); `key_with_zeros(n)` é a do backup
    // (os `32 - n` bytes de zeros à esquerda e os mesmos n bytes). Valores construídos por
    // repetição para não errar a contagem de caracteres hex.
    fn key_without_zeros(n: usize) -> String {
        "11".repeat(n)
    }

    fn key_with_zeros(n: usize) -> String {
        format!("{}{}", "00".repeat(32 - n), "11".repeat(n))
    }

    #[test]
    fn plan_wallet_import_replaces_a_local_key_that_lost_its_leading_zeros() {
        let wrong: Vec<String> = (24..=31)
            .filter_map(|n| {
                let imported = key_with_zeros(n);
                let out = plan_wallet_import(
                    &backup_with(Some(&imported), None),
                    Ok(Some(key_without_zeros(n))),
                    Ok(None),
                );
                let expected =
                    Ok(WalletImportPlan { arweave_to_set: None, local_to_set: Some(imported) });
                (out != expected).then(|| format!("{n} bytes: {out:?}"))
            })
            .collect();
        assert!(wrong.is_empty(), "casos errados: {wrong:#?}");
    }

    // Tudo que a regra nova NÃO cobre continua abortando com o erro de hoje (o de
    // `derive_address` da chave guardada): tamanho fora de 24 a 31, hex inválido, outro
    // endereço depois de completar, e backup sem zeros à esquerda (a guardada completada
    // daria outra chave). Caracterização, verde de primeira.
    #[test]
    fn plan_wallet_import_keeps_aborting_for_an_invalid_local_key_that_is_not_the_backups() {
        let cases: Vec<(String, String, String)> = vec![
            ("23 bytes".into(), key_with_zeros(23), key_without_zeros(23)),
            ("33 bytes".into(), "11".repeat(32), key_without_zeros(33)),
            ("16 bytes".into(), key_with_zeros(24), key_without_zeros(16)),
            ("hex inválido".into(), "11".repeat(32), "zz".repeat(31)),
            ("outro endereço".into(), key_with_zeros(31), "22".repeat(31)),
            ("backup sem zeros".into(), "11".repeat(32), key_without_zeros(31)),
        ];
        let wrong: Vec<String> = cases
            .iter()
            .filter_map(|(label, imported, existing)| {
                let out = plan_wallet_import(
                    &backup_with(Some(imported), None),
                    Ok(Some(existing.clone())),
                    Ok(None),
                );
                let expected = Err(local_wallet::derive_address(existing).unwrap_err());
                (out != expected).then(|| format!("{label}: {out:?}"))
            })
            .collect();
        assert!(wrong.is_empty(), "casos errados: {wrong:#?}");
    }

    // O helper sozinho: tabela com o limite exato (23 fora, 24 e 31 dentro, 32 e 33 fora).
    #[test]
    fn zero_padded_key_matches_only_for_24_to_31_bytes_with_the_same_address() {
        let valid_32 = "11".repeat(32);
        let cases: Vec<(String, String, String, bool)> = vec![
            ("23 bytes".into(), key_without_zeros(23), key_with_zeros(23), false),
            ("24 bytes".into(), key_without_zeros(24), key_with_zeros(24), true),
            ("31 bytes".into(), key_without_zeros(31), key_with_zeros(31), true),
            ("32 bytes iguais".into(), valid_32.clone(), valid_32.clone(), false),
            ("33 bytes".into(), key_without_zeros(33), valid_32.clone(), false),
            ("hex inválido".into(), "zz".repeat(31), key_with_zeros(31), false),
            ("outro endereço".into(), "22".repeat(31), key_with_zeros(31), false),
            ("backup inválido".into(), key_without_zeros(31), "zz".repeat(32), false),
        ];
        let wrong: Vec<String> = cases
            .iter()
            .filter_map(|(label, existing, imported, expected)| {
                let got = zero_padded_key_matches(existing, imported);
                (got != *expected).then(|| format!("{label}: {got}"))
            })
            .collect();
        assert!(wrong.is_empty(), "casos errados: {wrong:#?}");
    }

    // P117 (ap): restaurar o backup com o keyring fora. A decisão é pura: as
    // leituras passam por `reads_for_import` (que consome a flag e a recusa de
    // texto próprio) e depois por `plan_wallet_import`; `restore_targets` diz
    // quais wallets vão direto para arquivo. O erro REAL de "keyring fora e sem
    // arquivo" é `real_down()` (o `down()` das vizinhas é só um prefixo dele).
    fn import_chain(
        backup: &serde_json::Value,
        local: Result<Option<String>, String>,
        arweave: Result<Option<String>, String>,
        to_file: bool,
    ) -> (Result<WalletImportPlan, String>, (bool, bool)) {
        let (local, arweave, in_file) = reads_for_import(local, arweave, to_file);
        let plan = plan_wallet_import(backup, local, arweave);
        let targets = match &plan {
            Ok(p) => restore_targets(p, in_file),
            Err(_) => (false, false),
        };
        (plan, targets)
    }

    fn plan_of(local: Option<&str>, arweave: Option<&str>) -> WalletImportPlan {
        WalletImportPlan {
            arweave_to_set: arweave.map(str::to_string),
            local_to_set: local.map(str::to_string),
        }
    }

    // Sem a flag, a wallet do backup cuja leitura deu "keyring fora e sem arquivo"
    // recusa com o texto PRÓPRIO (é por ele que a UI abre a confirmação).
    #[test]
    fn restore_without_the_flag_refuses_with_the_fixed_text_when_the_keyring_is_down() {
        let key = "11".repeat(32);
        let cases = [
            (
                "local",
                backup_with(Some(&key), None),
                real_down(),
                Ok(None),
            ),
            (
                "arweave",
                backup_with(None, Some("jwk")),
                Ok(None),
                real_down(),
            ),
            (
                "as duas",
                backup_with(Some(&key), Some("jwk")),
                real_down(),
                real_down(),
            ),
        ];
        let mut wrong = Vec::new();
        for (name, backup, local, arweave) in cases {
            let (plan, targets) = import_chain(&backup, local, arweave, false);
            if plan != Err(IMPORT_WALLET_UNREADABLE.to_string()) || targets != (false, false) {
                wrong.push(format!("{name}: {plan:?} {targets:?}"));
            }
        }
        assert!(wrong.is_empty(), "casos errados: {wrong:#?}");
    }

    // Com a flag, a wallet que o keyring não respondeu vira "gravar em arquivo";
    // a decisão é POR wallet.
    #[test]
    fn restore_with_the_flag_writes_to_file_only_the_wallets_the_keyring_did_not_answer() {
        let key = "11".repeat(32);
        let both = backup_with(Some(&key), Some("jwk"));
        let cases = [
            (
                "local fora, arweave Ok(None)",
                backup_with(Some(&key), Some("jwk")),
                real_down(),
                Ok(None),
                plan_of(Some(&key), Some("jwk")),
                (true, false),
            ),
            (
                "arweave fora, local Ok(None)",
                both.clone(),
                Ok(None),
                real_down(),
                plan_of(Some(&key), Some("jwk")),
                (false, true),
            ),
            (
                "as duas fora",
                both.clone(),
                real_down(),
                real_down(),
                plan_of(Some(&key), Some("jwk")),
                (true, true),
            ),
            (
                "só a local no backup, local fora",
                backup_with(Some(&key), None),
                real_down(),
                real_down(),
                plan_of(Some(&key), None),
                (true, false),
            ),
            (
                "só a arweave no backup, arweave fora",
                backup_with(None, Some("jwk")),
                real_down(),
                real_down(),
                plan_of(None, Some("jwk")),
                (false, true),
            ),
        ];
        let mut wrong = Vec::new();
        for (name, backup, local, arweave, want_plan, want_targets) in cases {
            let (plan, targets) = import_chain(&backup, local, arweave, true);
            if plan != Ok(want_plan) || targets != want_targets {
                wrong.push(format!("{name}: {plan:?} {targets:?}"));
            }
        }
        assert!(wrong.is_empty(), "casos errados: {wrong:#?}");
    }

    // O keyring respondeu (`Ok(None)`): caminho normal, nada vai para arquivo
    // por conta da flag.
    #[test]
    fn restore_with_the_flag_keeps_the_normal_route_when_the_keyring_answered() {
        let key = "11".repeat(32);
        let (plan, targets) = import_chain(
            &backup_with(Some(&key), Some("jwk")),
            Ok(None),
            Ok(None),
            true,
        );
        assert_eq!(plan, Ok(plan_of(Some(&key), Some("jwk"))));
        assert_eq!(targets, (false, false));
    }

    // Só o erro EXATO de "keyring fora e sem arquivo" é tratado: texto parecido
    // (o prefixo, o texto com sobra) e erros de I/O seguem recusando como vieram,
    // com a flag ligada ou não, e nunca com o texto próprio.
    #[test]
    fn restore_only_treats_the_exact_unavailable_error_and_passes_every_other_error_through() {
        let key = "11".repeat(32);
        let near = format!("{} (extra)", config::KEYRING_UNAVAILABLE_ERROR);
        let errors = [
            KEYRING_DOWN.to_string(),
            near,
            "Permission denied (os error 13)".to_string(),
        ];
        let mut wrong = Vec::new();
        for to_file in [false, true] {
            for e in &errors {
                let (plan, targets) = import_chain(
                    &backup_with(Some(&key), None),
                    Err(e.clone()),
                    Ok(None),
                    to_file,
                );
                if plan != Err(e.clone()) || targets != (false, false) {
                    wrong.push(format!("to_file={to_file} {e:?}: {plan:?} {targets:?}"));
                }
            }
        }
        assert!(wrong.is_empty(), "casos errados: {wrong:#?}");
    }

    // A flag não pula nada além da leitura: wallet local diferente ainda aborta
    // (inclusive com a Arweave fora), e a que já existe e é igual não é regravada.
    #[test]
    fn restore_with_the_flag_still_aborts_on_a_different_local_wallet_and_never_rewrites_an_equal_one() {
        let key = "11".repeat(32);
        let (conflict, targets) = import_chain(
            &backup_with(Some(&key), Some("jwk")),
            Ok(Some("22".repeat(32))),
            real_down(),
            true,
        );
        assert!(
            conflict.as_ref().is_err_and(|e| e.contains("import abortado")),
            "veio {conflict:?}"
        );
        assert_eq!(targets, (false, false));

        let (equal, targets) = import_chain(
            &backup_with(Some(&key), None),
            Ok(Some(key.clone())),
            real_down(),
            true,
        );
        assert_eq!(equal, Ok(plan_of(None, None)));
        assert_eq!(targets, (false, false));
    }

    // Backup sem wallet: a leitura que falhou não aborta nem grava nada, com ou
    // sem a flag (o resto do vault segue o seu caminho).
    #[test]
    fn restore_ignores_unavailable_reads_when_the_backup_carries_no_wallet() {
        for to_file in [false, true] {
            let (plan, targets) =
                import_chain(&backup_with(None, None), real_down(), real_down(), to_file);
            assert_eq!(plan, Ok(plan_of(None, None)), "to_file={to_file}");
            assert_eq!(targets, (false, false), "to_file={to_file}");
        }
    }

    // A chave local malformada é recusada pela validação, não pelo keyring nem
    // pela flag (a validação vem antes de qualquer leitura).
    #[test]
    fn restore_with_the_flag_still_rejects_a_malformed_local_key() {
        let (plan, targets) =
            import_chain(&backup_with(Some("not_hex"), None), real_down(), Ok(None), true);
        assert!(plan.is_err(), "veio {plan:?}");
        assert_ne!(plan, Err(IMPORT_WALLET_UNREADABLE.to_string()));
        assert_eq!(targets, (false, false));
    }

    // Só quando o plano grava a wallet E o keyring não respondeu ela vai para
    // arquivo: uma wallet que o plano não grava (já existe) nunca é tocada.
    #[test]
    fn restore_targets_need_both_the_plan_and_the_unanswered_keyring() {
        let all = ImportInFile { local: true, arweave: true };
        let none = ImportInFile::default();
        let both = plan_of(Some("k"), Some("j"));
        assert_eq!(restore_targets(&both, all), (true, true));
        assert_eq!(restore_targets(&both, none), (false, false));
        assert_eq!(restore_targets(&plan_of(None, None), all), (false, false));
        assert_eq!(restore_targets(&plan_of(Some("k"), None), all), (true, false));
        assert_eq!(restore_targets(&plan_of(None, Some("j")), all), (false, true));
    }

    #[test]
    fn restore_to_file_is_off_unless_the_argument_says_so() {
        assert!(!restore_to_file_requested(None));
        assert!(!restore_to_file_requested(Some(false)));
        assert!(restore_to_file_requested(Some(true)));
    }

    // A UI (deviceKeyError.ts) decide pelo fragmento deste texto.
    #[test]
    fn the_restore_refusal_contains_the_fragment_the_ui_matches() {
        assert!(
            IMPORT_WALLET_UNREADABLE.contains("a wallet in this backup could not be restored"),
            "a UI (deviceKeyError.ts) procura este fragmento"
        );
    }

    // P117 (bb): o miolo do restore (`import_backup_value`) com os dois slots
    // injetados (um `Sandbox` por wallet: serviço único, leitura forçada, arquivo
    // próprio). Os conteúdos (chave hex × JWK) são diferentes de propósito: um slot
    // trocado não passa por coincidência.
    use crate::config::test_keyring::Sandbox;
    use std::cell::Cell;

    const BB_LOCAL_KEY_FILL: &str = "11";
    // Uma JWK de verdade: o restore a valida antes de gravar (P117, bf).
    const BB_JWK: &str = crate::arweave::TEST_WALLET_JWK_JSON;

    fn bb_key() -> String {
        BB_LOCAL_KEY_FILL.repeat(32)
    }

    fn bb_vault(local: Option<&str>, arweave: Option<&str>) -> serde_json::Value {
        let mut v = backup_with(local, arweave);
        v["entries"] = serde_json::json!([]);
        v["version"] = serde_json::json!(7);
        v["profile_names"] = serde_json::json!(["Trabalho"]);
        v
    }

    fn slot(sb: &Sandbox, account: &str) -> WalletSlot {
        WalletSlot {
            service: sb.service.clone(),
            account: account.to_string(),
            path: sb.path(),
        }
    }

    fn ok() -> Result<(), String> {
        Ok(())
    }

    // --- P168: cartão no backup ---
    // O backup antigo leva card_number/cvv cifrados com a chave do cofre do momento do
    // export; o novo os leva em claro dentro do envelope. O restore é o de produção.

    const P168_OTHER_KEY: [u8; 32] = [0xB2u8; 32];

    fn card_entry(id: &str, number: &str, cvv: &str) -> serde_json::Value {
        serde_json::json!({
            "id": id,
            "site": "", "url": "", "username": "", "password": "", "notes": "",
            "type": "creditCard",
            "credit_card": {
                "label": "Nubank",
                "card_holder_name": "Fabio Junior",
                "card_number": number,
                "expiry_month": "12",
                "expiry_year": "2030",
                "cvv": cvv,
                "card_network": "visa",
            },
            "created_at": 0,
            "updated_at": 0,
        })
    }

    /// Premissa: a chave deste device existe e não é `P168_OTHER_KEY`.
    fn device_vault_key() -> [u8; 32] {
        let key = get_vault_key().expect("premissa: há chave do cofre");
        assert_ne!(key, P168_OTHER_KEY, "premissa: as chaves são diferentes");
        key
    }

    fn card_encrypted_with(id: &str, key: &[u8; 32]) -> serde_json::Value {
        card_entry(
            id,
            &vault::encrypt_card_field_for_test("4111111111111111", key),
            &vault::encrypt_card_field_for_test("123", key),
        )
    }

    fn card_fields(vault: &vault::Vault) -> Vec<(String, String)> {
        vault
            .entries
            .iter()
            .filter_map(|e| e.credit_card.as_ref())
            .map(|c| (c.card_number.clone(), c.cvv.clone()))
            .collect()
    }

    fn pair(number: &str, cvv: &str) -> (String, String) {
        (number.to_string(), cvv.to_string())
    }

    /// Restaura um backup com estes cartões e as duas wallets; as wallets iriam para os
    /// arquivos das sandboxes.
    fn restore_cards(
        entries: Vec<serde_json::Value>,
        blank_unreadable_cards: bool,
        name: &str,
    ) -> (Result<vault::Vault, String>, Sandbox, Sandbox, bool) {
        let mut backup = bb_vault(Some(&bb_key()), Some(BB_JWK));
        backup["entries"] = serde_json::Value::Array(entries);
        let l = Sandbox::new(&format!("{name}-l"), config::KeyringRead::Unavailable);
        let a = Sandbox::new(&format!("{name}-a"), config::KeyringRead::Unavailable);
        let marked = Cell::new(false);

        let out = import_backup_value(
            &backup,
            RestoreConsent {
                wallets_to_file: true,
                blank_unreadable_cards,
            },
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            ok,
            || {
                marked.set(true);
                Ok(())
            },
            || {},
        );
        (out, l, a, marked.get())
    }

    fn backup_document_entry(
        id: &str,
        file_data: &str,
        cid: Option<&str>,
    ) -> serde_json::Value {
        let mut doc = serde_json::json!({
            "name": "RG",
            "file_name": "rg.pdf",
            "file_data": file_data,
            "file_size_bytes": 5,
            "mime_type": "application/pdf",
        });
        if let Some(cid) = cid {
            doc["cid"] = serde_json::json!(cid);
            doc["content_hash"] = serde_json::json!("0xdef");
        }
        serde_json::json!({
            "id": id,
            "site": "", "url": "", "username": "", "password": "", "notes": "",
            "profiles": [],
            "type": "document",
            "document": doc,
            "created_at": 0,
            "updated_at": 0,
        })
    }

    fn backup_credential_entry(id: &str) -> serde_json::Value {
        serde_json::json!({
            "id": id,
            "site": "x.com",
            "url": "",
            "username": "u",
            "password": "p",
            "notes": "",
            "profiles": [],
            "type": "credential",
            "created_at": 0,
            "updated_at": 0,
        })
    }

    const P169_TEST_KEY: [u8; 32] = [0x42; 32];

    fn p169_root(name: &str) -> std::path::PathBuf {
        let root = std::env::temp_dir().join(format!(
            "truthid_p169_{name}_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();
        root
    }

    fn file_names(dir: &std::path::Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[allow(clippy::type_complexity)]
    fn restore_with_documents(
        entries: Vec<serde_json::Value>,
        blank_unreadable_cards: bool,
        name: &str,
        jwk: Option<&str>,
        after_plan: impl FnOnce(&Sandbox, &Sandbox),
        prepare: impl FnOnce(&vault::Vault) -> Result<Vec<vault::DocumentWrite>, String>,
        apply_docs: impl FnOnce(Vec<vault::DocumentWrite>) -> Result<vault::DocumentRestoreTxn, String>,
    ) -> (
        Result<(vault::Vault, vault::DocumentRestoreTxn), String>,
        Sandbox,
        Sandbox,
        bool,
    ) {
        let mut backup = bb_vault(Some(&bb_key()), jwk);
        backup["entries"] = serde_json::Value::Array(entries);
        let l = Sandbox::new(&format!("{name}-l"), config::KeyringRead::Unavailable);
        let a = Sandbox::new(&format!("{name}-a"), config::KeyringRead::Unavailable);
        let marked = Cell::new(false);
        let out = import_backup_value_with(
            &backup,
            RestoreConsent {
                wallets_to_file: true,
                blank_unreadable_cards,
            },
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            ok,
            || {
                marked.set(true);
                Ok(())
            },
            || after_plan(&l, &a),
            prepare,
            apply_docs,
        );
        (out, l, a, marked.get())
    }

    // P160.10/P169: backup pré-15.7 com documento embutido em `file_data`
    // migra para a transação antes do save, substituindo o blob antigo só
    // quando o restore conclui.
    #[test]
    fn restore_migrates_a_legacy_document_blob_and_transaction_commits() {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        let root = p169_root("migra");
        let docs_dir = root.join("vault_documents");
        std::fs::create_dir_all(&docs_dir).unwrap();
        let old_blob = b"blob antigo do cofre atual".to_vec();
        std::fs::write(docs_dir.join("doc1.enc"), &old_blob).unwrap();
        let content = b"conteudo legado do RG";
        let file_data = STANDARD.encode(content);

        let (out, l, a, marked) = restore_with_documents(
            vec![backup_document_entry("doc1", &file_data, None)],
            false,
            "p169-migra",
            Some(BB_JWK),
            |_, _| {},
            |v| vault::legacy_document_writes_with_key(v, &P169_TEST_KEY),
            |writes| vault::DocumentRestoreTxn::apply(&docs_dir, writes),
        );

        let (mut restored, txn) = out.expect("restore com documento legado devia passar");
        let new_blob = std::fs::read(docs_dir.join("doc1.enc")).unwrap();
        assert_ne!(new_blob, old_blob, "blob novo não foi aplicado");
        let names = file_names(&docs_dir);
        assert_eq!(names.len(), 2, "{names:?}");
        assert!(names.contains(&"doc1.enc".to_string()), "{names:?}");
        assert!(
            names.iter().any(|n| n.starts_with(".doc1.enc.restore-old-")),
            "backup do blob antigo devia existir até o commit: {names:?}"
        );
        assert!(save_restored_vault(&mut restored, txn, |_| Ok(())).is_ok());
        assert_eq!(file_names(&docs_dir), vec!["doc1.enc".to_string()]);
        assert_eq!(std::fs::read(docs_dir.join("doc1.enc")).unwrap(), new_blob);
        let doc = restored.entries[0].document.as_ref().unwrap();
        assert_eq!(doc.cid, None);
        assert!(l.path().exists() && a.path().exists() && marked);
    }

    #[test]
    fn restore_invalid_entry_id_is_rejected_before_wallets_and_writes() {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        let root = p169_root("id-invalido");
        let docs_dir = root.join("vault_documents");
        std::fs::create_dir_all(&docs_dir).unwrap();
        // `../vault` a partir de root/vault_documents aponta para este arquivo:
        // se a validação de id falhasse, a escrita o sobrescreveria.
        let sentinel = root.join("vault.enc");
        std::fs::write(&sentinel, b"cofre existente intacto").unwrap();
        let file_data = STANDARD.encode(b"conteudo");
        let mut apply_calls = 0;

        let (out, l, a, marked) = restore_with_documents(
            vec![
                backup_document_entry("doc1", &file_data, None),
                backup_document_entry("../vault", &file_data, None),
            ],
            false,
            "p169-id-invalido",
            Some(BB_JWK),
            |_, _| {},
            |v| vault::legacy_document_writes_with_key(v, &P169_TEST_KEY),
            |writes| {
                apply_calls += 1;
                vault::DocumentRestoreTxn::apply(&docs_dir, writes)
            },
        );

        assert_eq!(out.err(), Some(vault::INVALID_ENTRY_ID.to_string()));
        assert_eq!(apply_calls, 0, "aplicou transação antes de validar todos os ids");
        assert_eq!(std::fs::read(&sentinel).unwrap(), b"cofre existente intacto");
        assert!(file_names(&docs_dir).is_empty());
        assert!(!l.path().exists() && !a.path().exists() && !marked);
    }

    #[test]
    fn restore_invalid_id_in_credential_entry_is_rejected_before_wallets() {
        let root = p169_root("id-invalido-cred");
        let docs_dir = root.join("vault_documents");
        std::fs::create_dir_all(&docs_dir).unwrap();
        let mut apply_calls = 0;

        let (out, l, a, marked) = restore_with_documents(
            vec![backup_credential_entry("../x")],
            false,
            "p169-id-invalido-cred",
            Some(BB_JWK),
            |_, _| {},
            |v| vault::legacy_document_writes_with_key(v, &P169_TEST_KEY),
            |writes| {
                apply_calls += 1;
                vault::DocumentRestoreTxn::apply(&docs_dir, writes)
            },
        );

        assert_eq!(out.err(), Some(vault::INVALID_ENTRY_ID.to_string()));
        assert_eq!(apply_calls, 0);
        assert!(file_names(&docs_dir).is_empty());
        assert!(!l.path().exists() && !a.path().exists() && !marked);
    }

    #[test]
    fn restore_wallet_write_failure_rolls_back_document_transaction() {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        use crate::config::CREATE_IN_FILE_REFUSED_FILE_EXISTS;
        let root = p169_root("wallet-falha");
        let docs_dir = root.join("vault_documents");
        std::fs::create_dir_all(&docs_dir).unwrap();
        let old_blob = b"blob do cofre atual".to_vec();
        std::fs::write(docs_dir.join("doc1.enc"), &old_blob).unwrap();
        let file_data = STANDARD.encode(b"conteudo legado do RG");

        let (out, l, _a, marked) = restore_with_documents(
            vec![backup_document_entry("doc1", &file_data, None)],
            false,
            "p169-wallet-falha",
            Some(BB_JWK),
            |l, _a| {
                std::fs::write(l.path(), "do-outro-processo").unwrap();
            },
            |v| vault::legacy_document_writes_with_key(v, &P169_TEST_KEY),
            |writes| vault::DocumentRestoreTxn::apply(&docs_dir, writes),
        );

        assert_eq!(
            out.err(),
            Some(CREATE_IN_FILE_REFUSED_FILE_EXISTS.to_string())
        );
        assert_eq!(std::fs::read(docs_dir.join("doc1.enc")).unwrap(), old_blob);
        assert_eq!(file_names(&docs_dir), vec!["doc1.enc".to_string()]);
        assert_eq!(
            std::fs::read_to_string(l.path()).unwrap(),
            "do-outro-processo"
        );
        assert!(!marked, "marcou o backup confirmado apesar de a wallet falhar");
    }

    #[test]
    fn restore_refused_card_does_not_reach_document_apply() {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        device_vault_key();
        let root = p169_root("cartao");
        let docs_dir = root.join("vault_documents");
        std::fs::create_dir_all(&docs_dir).unwrap();
        let file_data = STANDARD.encode(b"conteudo legado do RG");
        let mut apply_calls = 0;

        let (out, l, a, marked) = restore_with_documents(
            vec![
                card_encrypted_with("card1", &P168_OTHER_KEY),
                backup_document_entry("doc1", &file_data, None),
            ],
            false,
            "p169-cartao",
            Some(BB_JWK),
            |_, _| {},
            |v| vault::legacy_document_writes_with_key(v, &P169_TEST_KEY),
            |writes| {
                apply_calls += 1;
                vault::DocumentRestoreTxn::apply(&docs_dir, writes)
            },
        );

        assert_eq!(out.err(), Some(IMPORT_CARDS_UNREADABLE.to_string()));
        assert_eq!(apply_calls, 0);
        assert!(file_names(&docs_dir).is_empty());
        assert!(!l.path().exists() && !a.path().exists() && !marked);
    }

    #[test]
    fn restore_refused_wallet_plan_does_not_touch_existing_document_blob() {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        let root = p169_root("plano-recusa");
        let docs_dir = root.join("vault_documents");
        std::fs::create_dir_all(&docs_dir).unwrap();
        let old_blob = b"blob do cofre atual".to_vec();
        std::fs::write(docs_dir.join("doc1.enc"), &old_blob).unwrap();
        let bad_jwk = bb_jwk_with("d", serde_json::json!("==segredo=="));
        let file_data = STANDARD.encode(b"conteudo legado do RG");
        let mut apply_calls = 0;

        let (out, l, a, marked) = restore_with_documents(
            vec![backup_document_entry("doc1", &file_data, None)],
            false,
            "p169-recusa",
            Some(bad_jwk.as_str()),
            |_, _| {},
            |v| vault::legacy_document_writes_with_key(v, &P169_TEST_KEY),
            |writes| {
                apply_calls += 1;
                vault::DocumentRestoreTxn::apply(&docs_dir, writes)
            },
        );

        assert_eq!(out.err(), Some(arweave::INVALID_BACKUP_JWK.to_string()));
        assert_eq!(apply_calls, 0, "aplicou documentos antes de validar a wallet");
        assert_eq!(std::fs::read(docs_dir.join("doc1.enc")).unwrap(), old_blob);
        assert_eq!(file_names(&docs_dir), vec!["doc1.enc".to_string()]);
        assert!(!l.path().exists() && !a.path().exists() && !marked);
    }

    #[test]
    fn restore_save_failure_rolls_back_existing_document_blob() {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        let root = p169_root("save-falha");
        let docs_dir = root.join("vault_documents");
        std::fs::create_dir_all(&docs_dir).unwrap();
        let old_blob = b"blob do cofre atual".to_vec();
        std::fs::write(docs_dir.join("doc1.enc"), &old_blob).unwrap();
        let file_data = STANDARD.encode(b"conteudo legado do RG");

        let (out, l, a, marked) = restore_with_documents(
            vec![backup_document_entry("doc1", &file_data, None)],
            false,
            "p169-save-falha",
            Some(BB_JWK),
            |_, _| {},
            |v| vault::legacy_document_writes_with_key(v, &P169_TEST_KEY),
            |writes| vault::DocumentRestoreTxn::apply(&docs_dir, writes),
        );

        let (mut imported, txn) = out.expect("restore devia preparar a transação");
        assert_ne!(
            std::fs::read(docs_dir.join("doc1.enc")).unwrap(),
            old_blob,
            "blob novo devia estar aplicado antes do save"
        );
        assert_eq!(
            save_restored_vault(&mut imported, txn, |_| Err("disk full".to_string())),
            Err("disk full".to_string())
        );
        assert_eq!(std::fs::read(docs_dir.join("doc1.enc")).unwrap(), old_blob);
        assert_eq!(file_names(&docs_dir), vec!["doc1.enc".to_string()]);
        assert!(l.path().exists() && a.path().exists() && marked);
    }

    #[test]
    fn restore_save_failure_reports_rollback_failure_when_old_blob_restore_fails() {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        let root = p169_root("save-rollback-falha");
        let docs_dir = root.join("vault_documents");
        std::fs::create_dir_all(&docs_dir).unwrap();
        std::fs::write(docs_dir.join("doc1.enc"), b"blob do cofre atual").unwrap();
        let file_data = STANDARD.encode(b"conteudo legado do RG");

        let (out, _l, _a, _marked) = restore_with_documents(
            vec![backup_document_entry("doc1", &file_data, None)],
            false,
            "p169-save-rollback-falha",
            Some(BB_JWK),
            |_, _| {},
            |v| vault::legacy_document_writes_with_key(v, &P169_TEST_KEY),
            |writes| vault::DocumentRestoreTxn::apply(&docs_dir, writes),
        );
        let (mut imported, txn) = out.expect("restore devia preparar a transação");
        // Troca o blob novo por diretório: rollback não consegue remover nem
        // devolver o backup antigo ao caminho final.
        std::fs::remove_file(docs_dir.join("doc1.enc")).unwrap();
        std::fs::create_dir(docs_dir.join("doc1.enc")).unwrap();

        let err = save_restored_vault(&mut imported, txn, |_| Err("disk full".to_string()))
            .err()
            .expect("save devia falhar");
        assert!(
            err.starts_with("disk full (document rollback failed: "),
            "{err}"
        );
        let names = file_names(&docs_dir);
        let backup = names
            .iter()
            .find(|n| n.starts_with(".doc1.enc.restore-old-"))
            .unwrap_or_else(|| panic!("backup antigo devia sobrar no disco: {names:?}"));
        assert_eq!(
            std::fs::read(docs_dir.join(backup)).unwrap(),
            b"blob do cofre atual"
        );
    }

    #[test]
    fn restore_wallet_failure_reports_document_rollback_failure() {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        use crate::config::CREATE_IN_FILE_REFUSED_FILE_EXISTS;
        let root = p169_root("wallet-rollback-falha");
        let docs_dir = root.join("vault_documents");
        std::fs::create_dir_all(&docs_dir).unwrap();
        std::fs::write(docs_dir.join("doc1.enc"), b"blob do cofre atual").unwrap();
        let file_data = STANDARD.encode(b"conteudo legado do RG");

        let (out, _l, _a, _marked) = restore_with_documents(
            vec![backup_document_entry("doc1", &file_data, None)],
            false,
            "p169-wallet-rollback-falha",
            Some(BB_JWK),
            |l, _a| {
                std::fs::write(l.path(), "do-outro-processo").unwrap();
            },
            |v| vault::legacy_document_writes_with_key(v, &P169_TEST_KEY),
            |writes| {
                let txn = vault::DocumentRestoreTxn::apply(&docs_dir, writes)?;
                std::fs::remove_file(docs_dir.join("doc1.enc")).unwrap();
                std::fs::create_dir(docs_dir.join("doc1.enc")).unwrap();
                Ok(txn)
            },
        );

        let err = out.err().expect("restore devia falhar na wallet");
        assert!(
            err.starts_with(CREATE_IN_FILE_REFUSED_FILE_EXISTS),
            "{err}"
        );
        assert!(err.contains("document rollback failed"), "{err}");
    }

    #[test]
    fn restore_save_failure_removes_new_blob_when_none_existed() {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        let root = p169_root("save-falha-novo");
        let docs_dir = root.join("vault_documents");
        let file_data = STANDARD.encode(b"conteudo legado do RG");

        let (out, _l, _a, _marked) = restore_with_documents(
            vec![backup_document_entry("doc1", &file_data, None)],
            false,
            "p169-save-falha-novo",
            Some(BB_JWK),
            |_, _| {},
            |v| vault::legacy_document_writes_with_key(v, &P169_TEST_KEY),
            |writes| vault::DocumentRestoreTxn::apply(&docs_dir, writes),
        );

        let (mut imported, txn) = out.expect("restore devia preparar a transação");
        assert_eq!(
            save_restored_vault(&mut imported, txn, |_| Err("disk full".to_string())),
            Err("disk full".to_string())
        );
        assert!(file_names(&docs_dir).is_empty());
    }

    #[test]
    fn restore_apply_failure_aborts_before_wallets() {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        let root = p169_root("apply-falha");
        let docs_dir = root.join("vault_documents");
        std::fs::create_dir_all(&docs_dir).unwrap();
        let file_data = STANDARD.encode(b"conteudo legado do RG");

        let (out, l, a, marked) = restore_with_documents(
            vec![backup_document_entry("doc1", &file_data, None)],
            false,
            "p169-apply-falha",
            Some(BB_JWK),
            |_, _| {},
            |v| vault::legacy_document_writes_with_key(v, &P169_TEST_KEY),
            |_writes| Err("disk full".to_string()),
        );

        assert_eq!(out.err(), Some("disk full".to_string()));
        assert!(file_names(&docs_dir).is_empty());
        assert!(!l.path().exists() && !a.path().exists() && !marked);
    }

    #[test]
    fn restore_does_not_migrate_document_that_already_has_cid() {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        let root = p169_root("cid");
        let docs_dir = root.join("vault_documents");
        std::fs::create_dir_all(&docs_dir).unwrap();
        let file_data = STANDARD.encode(b"nao deveria ser escrito");
        let apply_calls = Cell::new(0);

        let (out, l, a, marked) = restore_with_documents(
            vec![backup_document_entry("doc1", &file_data, Some("bafyalready"))],
            false,
            "p169-cid",
            Some(BB_JWK),
            |_, _| {},
            |v| vault::legacy_document_writes_with_key(v, &P169_TEST_KEY),
            |_writes| {
                apply_calls.set(apply_calls.get() + 1);
                Ok(vault::DocumentRestoreTxn::empty())
            },
        );

        let (_restored, txn) = out.expect("restore sem documento a migrar devia passar");
        txn.commit();
        assert_eq!(apply_calls.get(), 0);
        assert!(file_names(&docs_dir).is_empty());
        assert!(l.path().exists() && a.path().exists() && marked);
    }

    #[test]
    fn restore_skips_invalid_base64_legacy_document() {
        let root = p169_root("b64");
        let docs_dir = root.join("vault_documents");
        std::fs::create_dir_all(&docs_dir).unwrap();
        let apply_calls = Cell::new(0);

        let (out, l, a, marked) = restore_with_documents(
            vec![backup_document_entry("doc1", "%%%nao-e-base64%%%", None)],
            false,
            "p169-b64",
            Some(BB_JWK),
            |_, _| {},
            |v| vault::legacy_document_writes_with_key(v, &P169_TEST_KEY),
            |_writes| {
                apply_calls.set(apply_calls.get() + 1);
                Ok(vault::DocumentRestoreTxn::empty())
            },
        );

        let (_restored, txn) = out.expect("restore com base64 inválido devia passar");
        txn.commit();
        assert_eq!(apply_calls.get(), 0);
        assert!(file_names(&docs_dir).is_empty());
        assert!(l.path().exists() && a.path().exists() && marked);
    }

    #[test]
    fn backup_carries_the_card_number_and_cvv_in_clear_inside_the_envelope() {
        let mut plain = bb_vault(None, None);
        plain["entries"] = serde_json::json!([card_entry("card1", "4111111111111111", "123")]);
        let v: vault::Vault = serde_json::from_value(plain).expect("cofre de teste");

        let out = backup_vault_value(&v).expect("montar o backup");

        assert_eq!(out["entries"][0]["credit_card"]["card_number"], "4111111111111111");
        assert_eq!(out["entries"][0]["credit_card"]["cvv"], "123");
    }

    #[test]
    fn restore_refuses_a_card_from_another_vault_key_before_writing_anything() {
        device_vault_key();

        let (out, l, a, marked) = restore_cards(
            vec![card_encrypted_with("card1", &P168_OTHER_KEY)],
            false,
            "p168-refuse",
        );

        assert_eq!(out.err(), Some(IMPORT_CARDS_UNREADABLE.to_string()));
        // A UI abre a confirmação por este trecho (`utils/deviceKeyError.ts`).
        assert!(IMPORT_CARDS_UNREADABLE.contains("a card in this backup could not be read"));
        assert!(!l.path().exists(), "gravou a wallet local apesar da recusa");
        assert!(!a.path().exists(), "gravou a wallet Arweave apesar da recusa");
        assert!(!marked, "marcou o backup como confirmado apesar da recusa");
    }

    #[test]
    fn restore_with_consent_blanks_only_the_fields_that_do_not_decrypt() {
        let device_key = device_vault_key();
        let mixed = card_entry(
            "card3",
            &vault::encrypt_card_field_for_test("5555444433331111", &P168_OTHER_KEY),
            "987",
        );

        let (out, l, a, marked) = restore_cards(
            vec![
                card_encrypted_with("card1", &P168_OTHER_KEY),
                card_encrypted_with("card2", &device_key),
                mixed,
            ],
            true,
            "p168-blank",
        );

        let restored = out.expect("o restore com o aceite falhou");
        assert_eq!(
            card_fields(&restored),
            vec![pair("", ""), pair("4111111111111111", "123"), pair("", "987")]
        );
        assert_eq!(restored.entries[0].credit_card.as_ref().map(|c| c.label.as_str()), Some("Nubank"));
        assert!(l.path().exists() && a.path().exists() && marked, "as wallets não foram restauradas");
    }

    #[test]
    fn restore_with_the_same_vault_key_returns_the_card_in_clear() {
        let device_key = device_vault_key();

        let (out, ..) = restore_cards(
            vec![card_encrypted_with("card1", &device_key)],
            false,
            "p168-same",
        );

        let restored = out.expect("o restore com a mesma chave falhou");
        assert_eq!(card_fields(&restored), vec![pair("4111111111111111", "123")]);
    }

    fn vault_with_cards(entries: Vec<serde_json::Value>) -> vault::Vault {
        let mut backup = bb_vault(None, None);
        backup["entries"] = serde_json::Value::Array(entries);
        serde_json::from_value(backup).expect("cofre do teste")
    }

    // A chave é lida uma vez, e os campos já saem abertos com ela: uma 2ª leitura que
    // falhasse deixaria o texto cifrado no lugar do número.
    #[test]
    fn backup_cards_are_opened_with_a_single_read_of_the_vault_key() {
        let key = device_vault_key();
        let mut v = vault_with_cards(vec![
            card_encrypted_with("card1", &key),
            card_encrypted_with("card2", &key),
        ]);
        let reads = Cell::new(0);

        let out = vault::open_backup_card_fields(
            &mut v,
            || {
                reads.set(reads.get() + 1);
                if reads.get() == 1 {
                    Ok(key)
                } else {
                    Err("keyring travou".to_string())
                }
            },
            || Err("sem chave antiga".to_string()),
            // Tudo abriu: a origem da chave nem é consultada.
            || Err("keyring mudo".to_string()),
        );

        assert_eq!(out, Ok(false));
        assert_eq!(reads.get(), 1);
        assert_eq!(
            card_fields(&v),
            vec![pair("4111111111111111", "123"), pair("4111111111111111", "123")]
        );
    }

    #[test]
    fn a_failure_to_get_the_vault_key_is_an_error_and_blanks_nothing() {
        let entry = card_encrypted_with("card1", &P168_OTHER_KEY);
        let mut v = vault_with_cards(vec![entry]);
        let before = card_fields(&v);

        let out = vault::open_backup_card_fields(
            &mut v,
            || Err("keyring travou".to_string()),
            || Err("sem chave antiga".to_string()),
            || Ok(()),
        );

        assert_eq!(out, Err("keyring travou".to_string()));
        assert_eq!(card_fields(&v), before);
    }

    #[test]
    fn a_card_is_not_called_unreadable_when_the_key_may_be_the_fallback() {
        let key = device_vault_key();
        let mut v = vault_with_cards(vec![card_encrypted_with("card1", &P168_OTHER_KEY)]);
        let before = card_fields(&v);

        let out = vault::open_backup_card_fields(
            &mut v,
            || Ok(key),
            || Err("sem chave antiga".to_string()),
            || Err("keyring mudo".to_string()),
        );

        assert_eq!(out, Err("keyring mudo".to_string()));
        assert_eq!(card_fields(&v), before);
    }

    #[test]
    fn a_silent_keyring_without_a_key_file_does_not_vouch_for_the_vault_key() {
        let silent = Sandbox::new("p168-mudo", config::KeyringRead::Unavailable);
        let check = |s: &Sandbox| ensure_vault_key_source(&s.service, "vault-key", &s.path());

        assert_eq!(
            check(&silent),
            Err(config::KEYRING_UNAVAILABLE_ERROR.to_string())
        );
        std::fs::write(silent.path(), "ab".repeat(32)).expect("gravar a chave em arquivo");
        assert_eq!(check(&silent), Ok(()));

        let answered = Sandbox::new("p168-sem-entrada", config::KeyringRead::Absent);
        assert_eq!(check(&answered), Ok(()));
    }

    #[test]
    fn blanking_the_cards_is_off_unless_the_argument_says_so() {
        assert!(!blank_cards_requested(None));
        assert!(!blank_cards_requested(Some(false)));
        assert!(blank_cards_requested(Some(true)));
    }

    // 28 bytes (nonce + tag) é o menor campo cifrado possível; abaixo disso é texto.
    #[test]
    fn restore_treats_a_card_field_as_encrypted_from_28_bytes_on() {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        device_vault_key();
        let short = STANDARD.encode([7u8; 27]);
        let long = STANDARD.encode([7u8; 28]);

        let (out, ..) = restore_cards(vec![card_entry("card1", &short, "123")], false, "p168-27");
        let restored = out.expect("27 bytes não é um campo cifrado");
        assert_eq!(card_fields(&restored), vec![pair(&short, "123")]);

        let (out, ..) = restore_cards(vec![card_entry("card1", "4111111111111111", &long)], false, "p168-28");
        assert_eq!(out.err(), Some(IMPORT_CARDS_UNREADABLE.to_string()));
    }

    #[test]
    fn restore_in_file_writes_each_wallet_to_its_own_slot() {
        let l = Sandbox::new("bb-slots-l", config::KeyringRead::Unavailable);
        let a = Sandbox::new("bb-slots-a", config::KeyringRead::Unavailable);

        let out = import_backup_value(
            &bb_vault(Some(&bb_key()), Some(BB_JWK)),
            true,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            ok,
            ok,
            || {},
        );

        assert!(out.is_ok(), "esperava Ok, veio {:?}", out.err());
        assert_eq!(std::fs::read_to_string(l.path()).unwrap_or_default(), bb_key());
        assert_eq!(std::fs::read_to_string(a.path()).unwrap_or_default(), BB_JWK);
    }

    #[cfg(unix)]
    #[test]
    fn restore_in_file_writes_both_files_with_0600() {
        use std::os::unix::fs::PermissionsExt;
        let l = Sandbox::new("bb-0600-l", config::KeyringRead::Unavailable);
        let a = Sandbox::new("bb-0600-a", config::KeyringRead::Unavailable);

        let out = import_backup_value(
            &bb_vault(Some(&bb_key()), Some(BB_JWK)),
            true,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            ok,
            ok,
            || {},
        );

        assert!(out.is_ok(), "esperava Ok, veio {:?}", out.err());
        let modes: Vec<Option<u32>> = [l.path(), a.path()]
            .iter()
            .map(|p| std::fs::metadata(p).ok().map(|m| m.permissions().mode() & 0o777))
            .collect();
        assert_eq!(modes, vec![Some(0o600), Some(0o600)]);
    }

    #[test]
    fn restore_without_the_flag_refuses_with_the_fixed_text_and_writes_nothing() {
        let l = Sandbox::new("bb-noflag-l", config::KeyringRead::Unavailable);
        let a = Sandbox::new("bb-noflag-a", config::KeyringRead::Unavailable);

        let out = import_backup_value(
            &bb_vault(Some(&bb_key()), Some(BB_JWK)),
            false,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            ok,
            ok,
            || {},
        );

        assert_eq!(out.err(), Some(IMPORT_WALLET_UNREADABLE.to_string()));
        assert!(!l.path().exists() && !a.path().exists(), "gravou sem a flag");
    }

    // O keyring respondeu (`Absent`): a flag não muda a rota, que é a normal
    // (`set_keyring_or_file`). A rota "em arquivo" recusaria aqui ("keyring
    // respondeu"), então um `Ok` prova que não foi ela.
    #[test]
    fn restore_with_the_flag_takes_the_normal_route_when_the_keyring_answered() {
        let l = Sandbox::new("bb-absent-l", config::KeyringRead::Absent);
        let a = Sandbox::new("bb-absent-a", config::KeyringRead::Absent);

        let out = import_backup_value(
            &bb_vault(Some(&bb_key()), Some(BB_JWK)),
            true,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            ok,
            ok,
            || {},
        );

        assert!(out.is_ok(), "esperava Ok, veio {:?}", out.err());
    }

    // No CI as duas rotas gravam o mesmo arquivo; só um arquivo criado entre o
    // plano e a gravação as distingue (a normal o substitui, a "em arquivo"
    // recusa). Vale para as duas wallets e nenhuma conclui o restore.
    #[test]
    fn restore_in_file_does_not_replace_a_file_created_after_the_plan() {
        use crate::config::CREATE_IN_FILE_REFUSED_FILE_EXISTS;
        let mut wrong = Vec::new();
        for race_on_local in [true, false] {
            let l = Sandbox::new("bb-race-l", config::KeyringRead::Unavailable);
            let a = Sandbox::new("bb-race-a", config::KeyringRead::Unavailable);
            let raced = if race_on_local { l.path() } else { a.path() };
            let marked = Cell::new(false);

            let out = import_backup_value(
                &bb_vault(Some(&bb_key()), Some(BB_JWK)),
                true,
                &slot(&l, "local"),
                &slot(&a, "arweave"),
                ok,
                || {
                    marked.set(true);
                    Ok(())
                },
                || std::fs::write(&raced, "do-outro-processo").unwrap(),
            );

            let kept = std::fs::read_to_string(&raced).unwrap_or_default();
            if out.err() != Some(CREATE_IN_FILE_REFUSED_FILE_EXISTS.to_string())
                || kept != "do-outro-processo"
                || marked.get()
            {
                wrong.push(format!(
                    "corrida na local={race_on_local}: arquivo {kept:?}, mark={}",
                    marked.get()
                ));
            }
        }
        assert!(wrong.is_empty(), "casos errados: {wrong:#?}");
    }

    // Wallet local diferente já existe: aborta antes de gravar QUALQUER wallet
    // (inclusive a Arweave, que viria antes da local na gravação).
    #[test]
    fn restore_aborts_on_a_different_local_wallet_before_writing_anything() {
        let l = Sandbox::new("bb-conflict-l", config::KeyringRead::Found("22".repeat(32)));
        let a = Sandbox::new("bb-conflict-a", config::KeyringRead::Unavailable);

        let out = import_backup_value(
            &bb_vault(Some(&bb_key()), Some(BB_JWK)),
            true,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            ok,
            ok,
            || {},
        );

        assert!(
            out.as_ref().err().is_some_and(|e| e.contains("import abortado")),
            "veio {:?}",
            out.err()
        );
        assert!(!a.path().exists() && !l.path().exists(), "gravou antes de abortar");
    }

    // P123 (7 e 8), ponta a ponta do restore: a chave guardada (31 bytes, os zeros à esquerda
    // cortados) é a do backup, então o restore a repõe inteira e marca o backup como
    // confirmado. A gravação sem keyring cai em arquivo (os testes só rodam no CI, sem
    // Secret Service), então é o arquivo que se lê. O `after_plan` força o keyring a devolver
    // a chave do backup, simulando um keyring que ACEITOU a gravação: depois de gravar, o
    // restore relê e só segue se a leitura devolve a chave importada.
    #[test]
    fn restore_replaces_a_stored_local_key_that_lost_its_leading_zeros() {
        let l = Sandbox::new("p123-7-l", config::KeyringRead::Found(key_without_zeros(31)));
        let a = Sandbox::new("p123-7-a", config::KeyringRead::Unavailable);
        let imported = key_with_zeros(31);
        let marked = Cell::new(false);

        let out = import_backup_value(
            &bb_vault(Some(&imported), None),
            false,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            ok,
            || {
                marked.set(true);
                Ok(())
            },
            || {
                config::test_keyring::force(&l.service, config::KeyringRead::Found(imported.clone()))
            },
        );

        assert!(out.is_ok(), "esperava Ok, veio {:?}", out.err());
        assert_eq!(std::fs::read_to_string(l.path()).unwrap_or_default(), imported);
        assert!(marked.get(), "não marcou o backup como confirmado");
    }

    // Achado 2 do auditor: o keyring responde na leitura mas recusa a gravação (aqui, o
    // `Found` forçado continua devolvendo a chave truncada depois). O restore não pode dizer
    // Ok nem marcar o backup como confirmado: a chave antiga continuaria valendo.
    #[test]
    fn restore_fails_when_the_keyring_keeps_returning_the_old_invalid_key() {
        let l = Sandbox::new("p123-7-keep-l", config::KeyringRead::Found(key_without_zeros(31)));
        let a = Sandbox::new("p123-7-keep-a", config::KeyringRead::Unavailable);
        let marked = Cell::new(false);

        let out = import_backup_value(
            &bb_vault(Some(&key_with_zeros(31)), None),
            false,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            ok,
            || {
                marked.set(true);
                Ok(())
            },
            || {},
        );

        assert_eq!(out.err(), Some(IMPORT_LOCAL_WALLET_NOT_APPLIED.to_string()));
        assert!(!marked.get(), "marcou o backup como confirmado sem aplicar a chave");
    }

    // Achado 1 do auditor: com o keyring sem responder, a chave truncada está só no arquivo.
    // Trocar o arquivo (escrita atômica, 0600) não perde nada e não toca no keyring, onde
    // pode haver outra chave que a leitura não viu. O que a leitura devolve depois é o
    // arquivo. Caracterização no CI (sem Secret Service o `set_password` real sempre falha e
    // cai no mesmo arquivo): a garantia "não tenta o keyring" só se prova por leitura.
    #[test]
    fn restore_replaces_a_truncated_local_file_when_the_keyring_does_not_respond() {
        let l = Sandbox::new("p123-7-down-l", config::KeyringRead::Unavailable);
        let a = Sandbox::new("p123-7-down-a", config::KeyringRead::Unavailable);
        std::fs::write(l.path(), key_without_zeros(31)).unwrap();
        let imported = key_with_zeros(31);
        let marked = Cell::new(false);

        let out = import_backup_value(
            &bb_vault(Some(&imported), None),
            false,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            ok,
            || {
                marked.set(true);
                Ok(())
            },
            || {},
        );

        assert!(out.is_ok(), "esperava Ok, veio {:?}", out.err());
        assert_eq!(std::fs::read_to_string(l.path()).unwrap_or_default(), imported);
        assert!(marked.get(), "não marcou o backup como confirmado");
    }

    // Uma chave guardada inválida que NÃO é a do backup segue abortando antes de gravar
    // e sem marcar o backup (caracterização, verde de primeira).
    #[test]
    fn restore_keeps_aborting_when_the_stored_invalid_key_is_not_the_backups() {
        let l = Sandbox::new("p123-7-no-l", config::KeyringRead::Found("22".repeat(31)));
        let a = Sandbox::new("p123-7-no-a", config::KeyringRead::Unavailable);
        let marked = Cell::new(false);

        let out = import_backup_value(
            &bb_vault(Some(&key_with_zeros(31)), None),
            false,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            ok,
            || {
                marked.set(true);
                Ok(())
            },
            || {},
        );

        assert_eq!(out.err(), Some(local_wallet::derive_address(&"22".repeat(31)).unwrap_err()));
        assert!(!l.path().exists(), "gravou antes de abortar");
        assert!(!marked.get(), "marcou o backup mesmo abortando");
    }

    // 2ª auditoria (A1): o plano viu o keyring `Unavailable` e o arquivo truncado; na hora de
    // gravar o keyring responde com OUTRA chave. Não pode gravar (o `set` a apagaria).
    #[test]
    fn restore_refuses_when_the_keyring_now_holds_another_key() {
        let l = Sandbox::new("p123-7-a1-l", config::KeyringRead::Unavailable);
        let a = Sandbox::new("p123-7-a1-a", config::KeyringRead::Unavailable);
        std::fs::write(l.path(), key_without_zeros(31)).unwrap();
        let marked = Cell::new(false);

        let out = import_backup_value(
            &bb_vault(Some(&key_with_zeros(31)), None),
            false,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            ok,
            || {
                marked.set(true);
                Ok(())
            },
            || config::test_keyring::force(&l.service, config::KeyringRead::Found("22".repeat(32))),
        );

        assert_eq!(out.err(), Some(IMPORT_LOCAL_WALLET_CHANGED.to_string()));
        assert_eq!(std::fs::read_to_string(l.path()).unwrap(), key_without_zeros(31));
        assert!(!marked.get(), "marcou o backup mesmo recusando");
    }

    // 2ª auditoria (A2): o keyring guarda a truncada e existe um arquivo com OUTRA chave
    // (uma wallet criada em arquivo enquanto o keyring estava fora). O `set` apagaria o
    // arquivo: recusa e o arquivo fica.
    #[test]
    fn restore_refuses_when_a_different_key_sits_in_the_file() {
        let l = Sandbox::new("p123-7-a2-l", config::KeyringRead::Found(key_without_zeros(31)));
        let a = Sandbox::new("p123-7-a2-a", config::KeyringRead::Unavailable);
        std::fs::write(l.path(), "33".repeat(32)).unwrap();

        let out = import_backup_value(
            &bb_vault(Some(&key_with_zeros(31)), None),
            false,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            ok,
            || Ok(()),
            || {},
        );

        assert_eq!(out.err(), Some(IMPORT_LOCAL_WALLET_CHANGED.to_string()));
        assert_eq!(std::fs::read_to_string(l.path()).unwrap(), "33".repeat(32));
    }

    // 2ª auditoria (A3): o plano viu a truncada no keyring e na hora de gravar o keyring não
    // responde e não há arquivo: gravar só o arquivo deixaria a truncada vencendo a leitura.
    #[test]
    fn restore_refuses_when_the_keyring_stops_answering_and_there_is_no_file() {
        let l = Sandbox::new("p123-7-a3-l", config::KeyringRead::Found(key_without_zeros(31)));
        let a = Sandbox::new("p123-7-a3-a", config::KeyringRead::Unavailable);
        let marked = Cell::new(false);

        let out = import_backup_value(
            &bb_vault(Some(&key_with_zeros(31)), None),
            false,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            ok,
            || {
                marked.set(true);
                Ok(())
            },
            || config::test_keyring::force(&l.service, config::KeyringRead::Unavailable),
        );

        assert_eq!(out.err(), Some(IMPORT_LOCAL_WALLET_CHANGED.to_string()));
        assert!(!l.path().exists(), "gravou o arquivo sem poder conferir o keyring");
        assert!(!marked.get(), "marcou o backup mesmo recusando");
    }

    // 3ª auditoria (M1): o plano viu a truncada no KEYRING; o arquivo já tem a chave inteira
    // (de um restore anterior com o keyring fora); na gravação o keyring não responde.
    // Gravar o arquivo de novo diria Ok com a truncada ainda vencendo a leitura.
    #[test]
    fn restore_refuses_when_the_plan_saw_the_keyring_and_the_file_already_has_the_backups_key() {
        let l = Sandbox::new("p123-7-m1-l", config::KeyringRead::Found(key_without_zeros(31)));
        let a = Sandbox::new("p123-7-m1-a", config::KeyringRead::Unavailable);
        let imported = key_with_zeros(31);
        std::fs::write(l.path(), &imported).unwrap();
        let marked = Cell::new(false);

        let out = import_backup_value(
            &bb_vault(Some(&imported), None),
            false,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            ok,
            || {
                marked.set(true);
                Ok(())
            },
            || config::test_keyring::force(&l.service, config::KeyringRead::Unavailable),
        );

        assert_eq!(out.err(), Some(IMPORT_LOCAL_WALLET_CHANGED.to_string()));
        assert!(!marked.get(), "marcou o backup mesmo recusando");
    }

    // 3ª auditoria (B): keyring só com espaços conta como vazio (como o plano o lê).
    #[test]
    fn restore_treats_a_whitespace_only_keyring_value_as_empty() {
        let l = Sandbox::new("p123-7-ws-l", config::KeyringRead::Found(key_without_zeros(31)));
        let a = Sandbox::new("p123-7-ws-a", config::KeyringRead::Unavailable);
        let imported = key_with_zeros(31);

        let out = import_backup_value(
            &bb_vault(Some(&imported), None),
            false,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            ok,
            || Ok(()),
            || {
                config::test_keyring::force(&l.service, config::KeyringRead::Found("  ".into()));
            },
        );

        assert!(out.is_ok(), "esperava Ok, veio {:?}", out.err());
        assert_eq!(std::fs::read_to_string(l.path()).unwrap_or_default(), imported);
    }

    // 2ª auditoria (teste): keyring `Absent` e arquivo truncado. Sem o `Found` forçado, só a
    // releitura feita DEPOIS da gravação devolve a chave nova (no CI o `set` cai em arquivo):
    // a mutação "relê antes de gravar" cai aqui.
    #[test]
    fn restore_confirms_the_key_by_reading_it_after_writing() {
        let l = Sandbox::new("p123-7-read-l", config::KeyringRead::Absent);
        let a = Sandbox::new("p123-7-read-a", config::KeyringRead::Unavailable);
        std::fs::write(l.path(), key_without_zeros(31)).unwrap();
        let imported = key_with_zeros(31);

        let out = import_backup_value(
            &bb_vault(Some(&imported), None),
            false,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            ok,
            || Ok(()),
            || {},
        );

        assert!(out.is_ok(), "esperava Ok, veio {:?}", out.err());
        assert_eq!(std::fs::read_to_string(l.path()).unwrap_or_default(), imported);
    }

    // A chave do vault é checada ANTES de gravar: se falta, nada vai para arquivo.
    #[test]
    fn restore_returns_the_vault_key_error_and_writes_nothing() {
        let l = Sandbox::new("bb-vk-l", config::KeyringRead::Unavailable);
        let a = Sandbox::new("bb-vk-a", config::KeyringRead::Unavailable);

        let out = import_backup_value(
            &bb_vault(Some(&bb_key()), Some(BB_JWK)),
            true,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            || Err("no vault key".to_string()),
            ok,
            || {},
        );

        assert_eq!(out.err(), Some("no vault key".to_string()));
        assert!(!l.path().exists() && !a.path().exists(), "gravou sem a chave do vault");
    }

    #[test]
    fn restore_does_not_check_the_vault_key_without_the_flag() {
        let l = Sandbox::new("bb-novk-l", config::KeyringRead::Absent);
        let a = Sandbox::new("bb-novk-a", config::KeyringRead::Absent);
        let called = Cell::new(false);

        let out = import_backup_value(
            &bb_vault(Some(&bb_key()), Some(BB_JWK)),
            false,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            || {
                called.set(true);
                Ok(())
            },
            ok,
            || {},
        );

        assert!(out.is_ok(), "esperava Ok, veio {:?}", out.err());
        assert!(!called.get(), "checou a chave do vault sem a flag");
    }

    // P117 (bc): sem a flag, a confirmação "restaurar em arquivo" só pode abrir se
    // o restore puder terminar. Sem a chave do vault (o `vault::save` do fim a
    // exige) o erro do cofre vem no lugar da confirmação, e nada é gravado.
    #[test]
    fn restore_without_the_flag_returns_the_vault_key_error_instead_of_the_confirmation() {
        let l = Sandbox::new("bc-novk-l", config::KeyringRead::Unavailable);
        let a = Sandbox::new("bc-novk-a", config::KeyringRead::Unavailable);

        let out = import_backup_value(
            &bb_vault(Some(&bb_key()), Some(BB_JWK)),
            false,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            || Err("no vault key".to_string()),
            ok,
            || {},
        );

        assert_eq!(out.err(), Some("no vault key".to_string()));
        assert!(!l.path().exists() && !a.path().exists(), "gravou algo");
    }

    // Só a recusa `IMPORT_WALLET_UNREADABLE` dispara a checagem da chave do vault:
    // qualquer outro erro do restore (aqui, a wallet local diferente) passa como
    // veio e `vault_ready` nem roda, mesmo com a chave do vault faltando.
    #[test]
    fn restore_without_the_flag_passes_any_other_error_without_checking_the_vault_key() {
        let l = Sandbox::new("bc-other-l", config::KeyringRead::Found("22".repeat(32)));
        let a = Sandbox::new("bc-other-a", config::KeyringRead::Absent);
        let called = Cell::new(false);

        let out = import_backup_value(
            &bb_vault(Some(&bb_key()), Some(BB_JWK)),
            false,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            || {
                called.set(true);
                Err("no vault key".to_string())
            },
            ok,
            || {},
        );

        assert!(
            out.as_ref().err().is_some_and(|e| e.contains("import abortado")),
            "veio {:?}",
            out.err()
        );
        assert!(!called.get(), "checou a chave do vault para um erro que não é o UNREADABLE");
    }

    // Com a chave do vault disponível, a confirmação abre como antes, e a checagem
    // roda SEM o lock das wallets (mesma ordem de lock do caminho com a flag).
    #[test]
    fn restore_without_the_flag_checks_the_vault_key_outside_the_wallet_lock() {
        let l = Sandbox::new("bc-lock-l", config::KeyringRead::Unavailable);
        let a = Sandbox::new("bc-lock-a", config::KeyringRead::Unavailable);
        let ready_held = Cell::new(None);

        let out = import_backup_value(
            &bb_vault(Some(&bb_key()), Some(BB_JWK)),
            false,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            || {
                ready_held.set(Some(crate::wallet_lock::held_by_this_thread()));
                Ok(())
            },
            ok,
            || {},
        );

        assert_eq!(out.err(), Some(IMPORT_WALLET_UNREADABLE.to_string()));
        assert_eq!(ready_held.get(), Some(false), "chave do vault: None = não checou, true = lock preso");
    }

    // P117 (bf): a JWK do backup é validada ANTES de gravar qualquer wallet, nas
    // duas rotas (em arquivo e normal). Casos: JSON quebrado, JWK sem campos,
    // base64 inválido num campo e dupla codificação. Uma JWK com os campos todos
    // em base64url mas componentes inconsistentes (`d = n`) NÃO é recusada
    // aqui: é uma chave que o `rsa` 0.10 recusa reconstruir, e o restore a guarda
    // como está (I-2 do P116; ver `restore_keeps_an_arweave_jwk_the_rsa_refuses…`).
    #[test]
    fn restore_refuses_a_malformed_arweave_jwk_before_writing_any_wallet() {
        // Os erros de `deserialize_jwk` e do base64 ecoam o conteúdo (byte
        // inválido, o valor que não era objeto): a recusa do restore é um texto
        // fixo.
        let mut bad_base64: serde_json::Value =
            serde_json::from_str(BB_JWK).expect("fixture é JSON");
        bad_base64["d"] = serde_json::json!("==segredo==");
        let double_encoded = serde_json::Value::String(BB_JWK.to_string()).to_string();
        let bad = [
            ("json quebrado", "{not json".to_string()),
            ("sem campos", "{\"kty\":\"RSA\"}".to_string()),
            ("base64 inválido num campo privado", bad_base64.to_string()),
            ("dupla codificação JSON", double_encoded),
        ];
        let mut wrong = Vec::new();
        for (name, jwk) in &bad {
            for (to_file, read) in [(true, config::KeyringRead::Unavailable), (false, config::KeyringRead::Absent)] {
                let l = Sandbox::new("bf-bad-l", read.clone());
                let a = Sandbox::new("bf-bad-a", read);
                let marked = Cell::new(false);
                let out = import_backup_value(
                    &bb_vault(Some(&bb_key()), Some(jwk.as_str())),
                    to_file,
                    &slot(&l, "local"),
                    &slot(&a, "arweave"),
                    ok,
                    || {
                        marked.set(true);
                        Ok(())
                    },
                    || {},
                );
                if out.as_ref().err().map(String::as_str) != Some(arweave::INVALID_BACKUP_JWK)
                    || l.path().exists()
                    || a.path().exists()
                    || marked.get()
                {
                    wrong.push(format!(
                        "{name}, to_file={to_file}: erro={:?} local={} arweave={} mark={}",
                        out.as_ref().err(),
                        l.path().exists(),
                        a.path().exists(),
                        marked.get()
                    ));
                }
            }
        }
        assert!(wrong.is_empty(), "casos errados: {wrong:#?}");
    }

    // ---- I-2 do P116: restore de wallet Arweave que o `rsa` 0.10 recusa ----

    fn bb_jwk_with(field: &str, value: serde_json::Value) -> String {
        let mut v: serde_json::Value = serde_json::from_str(BB_JWK).expect("fixture é JSON");
        v[field] = value;
        v.to_string()
    }

    /// `n` com EXATAMENTE `bits` bits (o bit mais alto ligado), em base64url
    /// canônico.
    fn modulus_with_bits(bits: usize) -> serde_json::Value {
        use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
        let mut bytes = vec![0xFFu8; bits.div_ceil(8)];
        bytes[0] = 1u8 << ((bits - 1) % 8);
        serde_json::json!(URL_SAFE_NO_PAD.encode(bytes))
    }

    /// Roda o restore de um backup com `jwk` num aparelho sem wallets.
    /// Devolve o resultado, os sandboxes (local e Arweave) e se a wallet local
    /// foi marcada como confirmada.
    fn restore_arweave_jwk(
        jwk: &str,
        to_file: bool,
        read: config::KeyringRead,
    ) -> (Result<vault::Vault, String>, Sandbox, Sandbox, bool) {
        let l = Sandbox::new("i2-l", read.clone());
        let a = Sandbox::new("i2-a", read);
        let marked = Cell::new(false);
        let out = import_backup_value(
            &bb_vault(Some(&bb_key()), Some(jwk)),
            to_file,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            ok,
            || {
                marked.set(true);
                Ok(())
            },
            || {},
        );
        let marked = marked.get();
        (out, l, a, marked)
    }

    /// As duas rotas do restore: em arquivo (keyring fora) e normal.
    fn both_routes() -> [(bool, config::KeyringRead); 2] {
        [
            (true, config::KeyringRead::Unavailable),
            (false, config::KeyringRead::Absent),
        ]
    }

    // I-2: uma JWK inteira (campos em base64url, módulo na faixa) que o `rsa`
    // 0.10 recusa reconstruir é um fato do backup: o restore a grava COMO ESTÁ,
    // nas duas rotas, e o resto do backup (cofre e wallet local) volta. Antes
    // abortava o backup inteiro.
    #[test]
    fn restore_keeps_an_arweave_jwk_the_rsa_refuses_but_whose_structure_is_intact() {
        let cases = [
            ("d = n", bb_jwk_with("d", serde_json::from_str::<serde_json::Value>(BB_JWK).unwrap()["n"].clone())),
            ("d = AQ", bb_jwk_with("d", serde_json::json!("AQ"))),
        ];
        let mut wrong = Vec::new();
        for (name, jwk) in &cases {
            assert_eq!(
                arweave::wallet_can_sign_from_json(jwk),
                Ok(false),
                "{name}: a JWK de teste devia ser recusada pela reconstrução"
            );
            for (to_file, read) in both_routes() {
                let (out, l, a, marked) = restore_arweave_jwk(jwk, to_file, read);
                let stored = std::fs::read_to_string(a.path()).unwrap_or_default();
                let local = std::fs::read_to_string(l.path()).unwrap_or_default();
                if out.is_err() || stored != *jwk || local != bb_key() || !marked {
                    wrong.push(format!(
                        "{name}, to_file={to_file}: erro={:?} jwk_igual={} local_igual={} mark={marked}",
                        out.as_ref().err(),
                        stored == *jwk,
                        local == bb_key()
                    ));
                }
            }
        }
        assert!(wrong.is_empty(), "casos errados: {wrong:#?}");
    }

    // A wallet restaurada tem saída pela tela de importar: a trava do import
    // (#425) a considera "não assina", não "ilegível".
    #[test]
    fn a_restored_unsigned_arweave_wallet_can_be_replaced_by_the_import_screen() {
        let jwk = bb_jwk_with("d", serde_json::json!("AQ"));
        let (out, _l, a, _marked) = restore_arweave_jwk(&jwk, true, config::KeyringRead::Unavailable);
        assert!(out.is_ok(), "o restore devia terminar, veio {:?}", out.err());
        let stored = std::fs::read_to_string(a.path()).unwrap();

        assert_eq!(arweave::check_current_wallet_replaceable(Some(&stored)), Ok(()));
    }

    // A recusa sintática continua: campo que não decodifica ou vazio, nas duas
    // rotas, com texto fixo (sem eco do campo) e nada gravado.
    #[test]
    fn restore_refuses_an_arweave_jwk_whose_key_fields_do_not_decode() {
        let mut cases: Vec<(String, String)> = ["n", "e", "d", "p", "q"]
            .iter()
            .map(|f| (format!("{f} = !!!"), bb_jwk_with(f, serde_json::json!("!!!"))))
            .collect();
        cases.push(("p vazio".to_string(), bb_jwk_with("p", serde_json::json!(""))));
        cases.push(("n vazio".to_string(), bb_jwk_with("n", serde_json::json!(""))));
        cases.push(("kty EC".to_string(), bb_jwk_with("kty", serde_json::json!("EC"))));
        let mut wrong = Vec::new();
        for (name, jwk) in &cases {
            for (to_file, read) in both_routes() {
                let (out, l, a, marked) = restore_arweave_jwk(jwk, to_file, read);
                if out.as_ref().err().map(String::as_str) != Some(arweave::INVALID_BACKUP_JWK)
                    || l.path().exists()
                    || a.path().exists()
                    || marked
                {
                    wrong.push(format!(
                        "{name}, to_file={to_file}: erro={:?} local={} arweave={} mark={marked}",
                        out.as_ref().err(),
                        l.path().exists(),
                        a.path().exists()
                    ));
                }
            }
        }
        assert!(wrong.is_empty(), "casos errados: {wrong:#?}");
    }

    // Teto de tamanho do texto da JWK no restore: exatamente no teto restaura,
    // um byte acima recusa com o texto fixo e sem gravar nada. O excesso vai num
    // campo extra (`pad`), que o serde ignora, para os campos da chave ficarem
    // iguais nos dois casos.
    #[test]
    fn restore_caps_the_size_of_the_arweave_jwk_text() {
        let cap = arweave::MAX_IMPORT_JWK_BYTES;
        let padded = |total: usize| {
            let base = bb_jwk_with("pad", serde_json::json!(""));
            let fill = total - base.len();
            bb_jwk_with("pad", serde_json::json!("a".repeat(fill)))
        };
        let at_cap = padded(cap);
        let above_cap = padded(cap + 1);
        assert_eq!((at_cap.len(), above_cap.len()), (cap, cap + 1), "montagem do teste");

        let (out, _l, a, _marked) =
            restore_arweave_jwk(&at_cap, true, config::KeyringRead::Unavailable);
        assert!(out.is_ok(), "no teto devia restaurar, veio {:?}", out.err());
        assert_eq!(std::fs::read_to_string(a.path()).unwrap_or_default(), at_cap);

        for (to_file, read) in both_routes() {
            let (out, l, a, marked) = restore_arweave_jwk(&above_cap, to_file, read);
            assert_eq!(out.err(), Some(arweave::INVALID_BACKUP_JWK.to_string()));
            assert!(!l.path().exists() && !a.path().exists() && !marked, "to_file={to_file}");
        }
    }

    // Limites do módulo (1024..=8192 bits), nos dois lados de cada fronteira.
    #[test]
    fn restore_checks_the_modulus_size_limits_of_the_arweave_jwk() {
        let cases = [(1023usize, false), (1024, true), (8192, true), (8193, false)];
        let mut wrong = Vec::new();
        for (bits, accepted) in cases {
            let jwk = bb_jwk_with("n", modulus_with_bits(bits));
            let (out, _l, a, _marked) =
                restore_arweave_jwk(&jwk, true, config::KeyringRead::Unavailable);
            let ok_now = out.is_ok() && std::fs::read_to_string(a.path()).unwrap_or_default() == jwk;
            let refused_now = out.as_ref().err().map(String::as_str)
                == Some(arweave::INVALID_BACKUP_JWK)
                && !a.path().exists();
            if (accepted && !ok_now) || (!accepted && !refused_now) {
                wrong.push(format!("{bits} bits (esperado aceitar={accepted}): {:?}", out.err()));
            }
        }
        assert!(wrong.is_empty(), "casos errados: {wrong:#?}");
    }

    // P117 (be): o texto "repetir é seguro" da UI. Uma falha no meio (a Arweave
    // gravada, a local recusada porque o arquivo apareceu depois do plano, aqui
    // com a MESMA chave) e a repetição termina sem substituir nada.
    #[test]
    fn restore_repeated_after_a_partial_run_finishes_without_replacing_anything() {
        use crate::config::CREATE_IN_FILE_REFUSED_FILE_EXISTS;
        let l = Sandbox::new("be-rep-l", config::KeyringRead::Unavailable);
        let a = Sandbox::new("be-rep-a", config::KeyringRead::Unavailable);
        let local_path = l.path();

        let first = import_backup_value(
            &bb_vault(Some(&bb_key()), Some(BB_JWK)),
            true,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            ok,
            ok,
            || std::fs::write(&local_path, bb_key()).unwrap(),
        );
        assert_eq!(first.err(), Some(CREATE_IN_FILE_REFUSED_FILE_EXISTS.to_string()));
        assert_eq!(std::fs::read_to_string(a.path()).unwrap_or_default(), BB_JWK);

        let second = import_backup_value(
            &bb_vault(Some(&bb_key()), Some(BB_JWK)),
            true,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            ok,
            ok,
            || {},
        );
        assert!(second.is_ok(), "a repetição deveria terminar, veio {:?}", second.err());
        assert_eq!(std::fs::read_to_string(l.path()).unwrap_or_default(), bb_key());
        assert_eq!(std::fs::read_to_string(a.path()).unwrap_or_default(), BB_JWK);
    }

    // A UI (`restoreRefusalKey`, deviceKeyError.ts) procura estas frases: se a
    // constante mudar, o restore volta a mostrar "keyring indisponível".
    #[test]
    fn create_in_file_refusals_keep_the_text_the_restore_ui_looks_for() {
        assert_eq!(
            crate::config::CREATE_IN_FILE_REFUSED_KEYRING_RESPONDED,
            "key creation in a file refused: the OS keyring responded, so use the normal flow"
        );
        assert_eq!(
            crate::config::CREATE_IN_FILE_REFUSED_FILE_EXISTS,
            "key creation in a file refused: a key file already exists"
        );
        assert_eq!(
            arweave::INVALID_BACKUP_JWK,
            "the Arweave wallet in this backup is not a valid key, so nothing was restored"
        );
    }

    // Controle: uma JWK que o restore NÃO vai gravar (já existe uma wallet Arweave
    // aqui) não é validada, e o restore segue (só a local é gravada).
    #[test]
    fn restore_does_not_validate_an_arweave_jwk_it_will_not_write() {
        let l = Sandbox::new("bf-skip-l", config::KeyringRead::Absent);
        let a = Sandbox::new("bf-skip-a", config::KeyringRead::Found("do-device".to_string()));

        let out = import_backup_value(
            &bb_vault(Some(&bb_key()), Some("{not json")),
            false,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            ok,
            ok,
            || {},
        );

        assert!(out.is_ok(), "esperava Ok, veio {:?}", out.err());
        assert_eq!(std::fs::read_to_string(l.path()).unwrap_or_default(), bb_key());
    }

    // Ordem dos locks: a chave do vault é checada SEM o lock das wallets (o
    // `get_vault_key` pode tomar o lock da chave do device, e a ordem documentada
    // é nunca tomá-lo com o das wallets preso); o plano, a gravação e a marca do
    // backup rodam COM ele. `None` se o gancho não rodar.
    #[test]
    fn restore_checks_the_vault_key_outside_the_wallet_lock_and_writes_inside_it() {
        let l = Sandbox::new("bb-lock-l", config::KeyringRead::Unavailable);
        let a = Sandbox::new("bb-lock-a", config::KeyringRead::Unavailable);
        let ready_held = Cell::new(None);
        let plan_held = Cell::new(None);
        let mark_held = Cell::new(None);

        let out = import_backup_value(
            &bb_vault(Some(&bb_key()), Some(BB_JWK)),
            true,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            || {
                ready_held.set(Some(crate::wallet_lock::held_by_this_thread()));
                Ok(())
            },
            || {
                mark_held.set(Some(crate::wallet_lock::held_by_this_thread()));
                Ok(())
            },
            || plan_held.set(Some(crate::wallet_lock::held_by_this_thread())),
        );

        assert!(out.is_ok(), "esperava Ok, veio {:?}", out.err());
        assert_eq!(
            (ready_held.get(), plan_held.get(), mark_held.get()),
            (Some(false), Some(true), Some(true)),
            "(chave do vault, depois do plano, marca do backup): preso ou solto"
        );
    }

    // O vault do backup é lido ANTES de gravar qualquer wallet: um backup que esta
    // versão não lê não pode deixar chave em texto plano (achado do #223).
    #[test]
    fn restore_refuses_an_unreadable_vault_before_writing_any_wallet() {
        let l = Sandbox::new("bb-badvault-l", config::KeyringRead::Unavailable);
        let a = Sandbox::new("bb-badvault-a", config::KeyringRead::Unavailable);
        // Sem `entries`: não desserializa como `Vault`, mas traz as duas wallets.
        let mut broken = backup_with(Some(&bb_key()), Some(BB_JWK));
        broken["version"] = serde_json::json!(7);

        let out = import_backup_value(
            &broken,
            true,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            ok,
            ok,
            || {},
        );

        assert_eq!(out.err(), Some("backup file has invalid vault contents".to_string()));
        assert!(!l.path().exists() && !a.path().exists(), "gravou com o vault ilegível");
    }

    // O gate de backup só é dispensado quando a wallet LOCAL foi restaurada, e
    // depois de gravá-la.
    #[test]
    fn restore_marks_the_backup_only_for_a_restored_local_wallet_and_after_writing_it() {
        let l = Sandbox::new("bb-mark-l", config::KeyringRead::Unavailable);
        let a = Sandbox::new("bb-mark-a", config::KeyringRead::Unavailable);
        let local_written_when_marked = Cell::new(None);
        let local_path = l.path();

        let both = import_backup_value(
            &bb_vault(Some(&bb_key()), Some(BB_JWK)),
            true,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            ok,
            || {
                local_written_when_marked.set(Some(local_path.exists()));
                Ok(())
            },
            || {},
        );
        assert!(both.is_ok(), "esperava Ok, veio {:?}", both.err());
        assert_eq!(local_written_when_marked.get(), Some(true), "marcou antes de gravar a local");

        let l2 = Sandbox::new("bb-mark2-l", config::KeyringRead::Unavailable);
        let a2 = Sandbox::new("bb-mark2-a", config::KeyringRead::Unavailable);
        let marked = Cell::new(false);
        let only_arweave = import_backup_value(
            &bb_vault(None, Some(BB_JWK)),
            true,
            &slot(&l2, "local"),
            &slot(&a2, "arweave"),
            ok,
            || {
                marked.set(true);
                Ok(())
            },
            || {},
        );
        assert!(only_arweave.is_ok(), "esperava Ok, veio {:?}", only_arweave.err());
        assert!(!marked.get(), "marcou o backup sem restaurar a wallet local");
    }

    #[test]
    fn restore_returns_the_vault_of_the_backup() {
        let l = Sandbox::new("bb-ret-l", config::KeyringRead::Absent);
        let a = Sandbox::new("bb-ret-a", config::KeyringRead::Absent);

        let out = import_backup_value(
            &bb_vault(Some(&bb_key()), Some(BB_JWK)),
            false,
            &slot(&l, "local"),
            &slot(&a, "arweave"),
            ok,
            ok,
            || {},
        );

        let vault = out.expect("esperava o vault do backup");
        assert_eq!((vault.version, vault.profile_names), (7, vec!["Trabalho".to_string()]));
    }

    // Os slots de PRODUÇÃO (valores lidos do código: `local_wallet.key` em
    // `local_wallet.rs`, `arweave_wallet.json` em `lib.rs`): trocar a conta ou o
    // arquivo de uma wallet pela da outra não derruba nenhum outro teste.
    #[test]
    fn real_wallet_slots_point_to_the_right_accounts_and_files() {
        let s = real_wallet_slots().expect("slots de produção");

        let shown = |w: &WalletSlot| (w.service.clone(), w.account.clone(), w.path.clone());
        assert_eq!(
            shown(&s.local),
            (
                SERVICE.to_string(),
                "local-wallet-private-key".to_string(),
                config::truthid_file_path("local_wallet.key").expect("caminho")
            )
        );
        assert_eq!(
            shown(&s.arweave),
            (
                SERVICE.to_string(),
                "arweave-wallet".to_string(),
                config::truthid_file_path("arweave_wallet.json").expect("caminho")
            )
        );
    }

    // P117: o export não pode omitir a wallet em silêncio.
    #[test]
    fn splice_wallets_into_export_fails_when_a_wallet_read_failed() {
        let base = serde_json::json!({"version": 1});
        // (local, arweave): a leitura que falhou é a do argumento certo.
        assert_eq!(
            splice_wallets_into_export(base.clone(), down(), Ok(None)),
            Err(KEYRING_DOWN.to_string())
        );
        assert_eq!(
            splice_wallets_into_export(base, Ok(None), down()),
            Err(KEYRING_DOWN.to_string())
        );
    }

    // P117: export parcial. Só a wallet ARWEAVE pode ser omitida, só com `skip` e
    // só para o erro EXATO de "keyring fora e sem arquivo"; a local nunca.
    fn ok_some(v: &str) -> Result<Option<String>, String> {
        Ok(Some(v.to_string()))
    }

    // O erro REAL de "keyring fora e sem arquivo" (`down()` das vizinhas é só o
    // prefixo: o export parcial decide pelo texto inteiro da constante).
    fn real_down() -> Result<Option<String>, String> {
        Err(config::KEYRING_UNAVAILABLE_ERROR.to_string())
    }

    fn arweave_unreadable() -> Result<Option<String>, String> {
        Err(EXPORT_ARWEAVE_UNREADABLE.to_string())
    }

    // Sem `skip`, a Arweave ilegível vira a recusa com texto PRÓPRIO (é por ela
    // que a UI oferece o export parcial); a local passa como veio.
    #[test]
    fn reads_for_export_gives_an_unreadable_arweave_wallet_its_own_refusal_without_skip() {
        let key = "11".repeat(32);
        let cases = [
            ("só a arweave fora", ok_some(&key), real_down(), ok_some(&key), arweave_unreadable()),
            ("as duas fora", real_down(), real_down(), real_down(), arweave_unreadable()),
        ];
        let mut wrong = Vec::new();
        for (name, local, arweave, want_local, want_arweave) in cases {
            let (l, a) = reads_for_export(local, arweave, false);
            if l != want_local || a != want_arweave {
                wrong.push(format!("{name}: {l:?} {a:?}"));
            }
        }
        assert!(wrong.is_empty(), "casos errados: {wrong:#?}");
    }

    // Com `skip`, só a Arweave ilegível some; a local legível entra.
    #[test]
    fn reads_for_export_skips_an_unreadable_arweave_wallet_with_skip() {
        let key = "11".repeat(32);
        let (l, a) = reads_for_export(ok_some(&key), real_down(), true);
        assert_eq!((l, a), (ok_some(&key), Ok(None)));
    }

    // A wallet LOCAL é a chave dona da conta: nunca é omitida, nem com `skip`. O
    // erro dela passa como veio (o gate não pode ser dado como cumprido com um
    // backup sem ela).
    #[test]
    fn reads_for_export_never_skips_the_local_wallet() {
        let jwk = "{\"kty\":\"RSA\"}";
        let cases = [
            ("local fora, arweave legível", real_down(), ok_some(jwk), real_down(), ok_some(jwk)),
            ("as duas fora", real_down(), real_down(), real_down(), Ok(None)),
        ];
        let mut wrong = Vec::new();
        for (name, local, arweave, want_local, want_arweave) in cases {
            let (l, a) = reads_for_export(local, arweave, true);
            if l != want_local || a != want_arweave {
                wrong.push(format!("{name}: {l:?} {a:?}"));
            }
        }
        assert!(wrong.is_empty(), "casos errados: {wrong:#?}");
    }

    // Qualquer outro erro da Arweave (permissão, texto parecido) é problema de
    // uma wallet que pode EXISTIR: omiti-la em silêncio geraria um backup que
    // parece completo.
    #[test]
    fn reads_for_export_does_not_skip_any_other_arweave_error() {
        let cases = [
            ("permissão", Err("Permission denied (os error 13)".to_string())),
            (
                "texto parecido",
                Err(format!("{} (outro)", config::KEYRING_UNAVAILABLE_ERROR)),
            ),
        ];
        let mut wrong = Vec::new();
        for skip in [false, true] {
            for (name, arweave) in cases.clone() {
                let (l, a) = reads_for_export(Ok(None), arweave.clone(), skip);
                if l != Ok(None) || a != arweave {
                    wrong.push(format!("{name} (skip={skip}): {l:?} {a:?}"));
                }
            }
        }
        assert!(wrong.is_empty(), "casos errados: {wrong:#?}");
    }

    // Uma wallet lida de arquivo entra, com ou sem `skip`.
    #[test]
    fn reads_for_export_keeps_a_wallet_read_from_a_file() {
        let key = "44".repeat(32);
        let jwk = "{\"kty\":\"RSA\"}";
        for skip in [false, true] {
            let (l, a) = reads_for_export(ok_some(&key), ok_some(jwk), skip);
            assert_eq!((l, a), (ok_some(&key), ok_some(jwk)), "skip={skip}");
        }
    }

    // O argumento ausente vale `false`: sem `skip` o comando se comporta como antes.
    #[test]
    fn skip_requested_defaults_to_false() {
        assert_eq!(
            [skip_requested(None), skip_requested(Some(false)), skip_requested(Some(true))],
            [false, false, true]
        );
    }

    // A UI abre o export parcial por este fragmento do erro (`deviceKeyError.ts`):
    // se o texto mudar, este teste cai.
    #[test]
    fn the_arweave_unreadable_refusal_contains_the_text_the_ui_matches() {
        assert!(
            EXPORT_ARWEAVE_UNREADABLE.contains("the Arweave wallet could not be read"),
            "a UI (deviceKeyError.ts) procura este fragmento"
        );
    }

    // O export parcial inclui a wallet do arquivo e deixa de fora a que o keyring
    // não respondeu: o backup resultante traz só a local.
    #[test]
    fn partial_export_keeps_the_local_wallet_and_leaves_out_the_arweave_one() {
        let key = "33".repeat(32);
        let base = serde_json::json!({"version": 1});
        let (local, arweave) = reads_for_export(ok_some(&key), real_down(), true);
        let out = splice_wallets_into_export(base, local, arweave);
        let exported = out.expect("o export parcial devia dar certo");
        assert_eq!(extract_local_wallet_from_import(&exported), Some(key));
        assert_eq!(extract_arweave_wallet_from_import(&exported), None);
    }

    #[test]
    fn wallet_import_plan_debug_does_not_print_the_keys() {
        let plan = WalletImportPlan {
            arweave_to_set: Some("jwk-s3cret".to_string()),
            local_to_set: Some("priv-s3cret".to_string()),
        };
        let shown = format!("{plan:?}");
        assert!(!shown.contains("s3cret"), "o Debug vazou: {shown}");
    }

    #[test]
    fn splice_wallets_into_export_adds_both_wallets_and_leaves_a_backup_without_them_alone() {
        let base = serde_json::json!({"version": 1});
        let full = splice_wallets_into_export(
            base.clone(),
            Ok(Some("priv".to_string())),
            Ok(Some("jwk".to_string())),
        )
        .unwrap();
        assert_eq!(full["arweave_wallet_jwk"], "jwk");
        assert_eq!(full["local_wallet_private_key"], "priv");
        assert_eq!(splice_wallets_into_export(base.clone(), Ok(None), Ok(None)), Ok(base));
    }

    #[test]
    fn local_wallet_keys_conflict_propagates_malformed_hex_error() {
        let key_a = "11".repeat(32);
        assert!(local_wallet_keys_conflict("not_hex", &key_a).is_err());
    }

    // Chave #0 padrão do Anvil/Hardhat (pública, sem fundos reais) e o
    // endereço dela, lidos de `KNOWN_PRIV_HEX`/`KNOWN_ADDRESS` no `mod tests`
    // de `local_wallet.rs` (mesmo vetor de
    // `sign_eip191_hash_raw_matches_known_vector_from_dart_and_viem`, acima).
    // O endereço é de fonte externa ao código derivador (documentação do
    // Hardhat/Anvil), não calculado por `device_address_from_priv_hex`.
    const KNOWN_PRIV_HEX: &str = "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
    const KNOWN_ADDRESS: &str = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";

    // Ambiente isolado pros testes de `read_device_key_hex`: serviço de
    // keyring único e diretório temporário único, pra nunca tocar a entrada
    // real ("truthid"/"device-private-key") nem `~/.truthid/device.key` de quem
    // roda os testes. O `Drop` limpa mesmo se uma asserção falhar. Só usa
    // std: o nome único vem de pid + relógio.
    //
    // P124: a gravação recusa o keyring (`KeyringWrite::Refuse`), como o
    // `Sandbox`; no Windows e no macOS o keyring real aceita, e os testes que
    // esperam o fallback em arquivo caíam. Com isso o fixture não cria entrada
    // real no keyring do SO, e o `Drop` só limpa o diretório e a costura.
    struct DeviceKeyFixture {
        service: String,
        dir: std::path::PathBuf,
    }

    impl DeviceKeyFixture {
        fn new(label: &str) -> Self {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let unique = format!("{label}-{}-{nanos}", std::process::id());
            let dir = std::env::temp_dir().join(format!("truthid_device_key_{unique}"));
            std::fs::create_dir_all(&dir).unwrap();
            let service = format!("truthid-test-{unique}");
            // O CI não tem Secret Service: sem isto a leitura do keyring daria
            // "indisponível" (P110b) em vez de "sem entrada". Os testes de
            // "indisponível" trocam isto por `KeyringRead::Unavailable`.
            config::test_keyring::force(&service, config::KeyringRead::Absent);
            config::test_keyring::force_write(
                &service,
                config::test_keyring::KeyringWrite::Refuse,
            );
            Self { service, dir }
        }

        fn path(&self) -> std::path::PathBuf {
            self.dir.join("device.key")
        }

        fn keyring_has_entry(&self) -> bool {
            matches!(
                config::test_keyring::forced(&self.service),
                Some(config::KeyringRead::Found(_))
            )
        }
    }

    impl Drop for DeviceKeyFixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
            config::test_keyring::clear(&self.service);
        }
    }

    // P124: premissa dos testes com o fixture, em qualquer sistema. Sem isto a
    // gravação em `set_keyring_or_file` usa o `Entry` real: no CI Linux não há
    // Secret Service e ela cai em arquivo, mas no Windows e no macOS o keyring
    // real aceita e os testes que esperam o arquivo caem.
    #[test]
    fn device_key_fixture_refuses_keyring_writes_by_default() {
        let fx = DeviceKeyFixture::new("fixture-write-default");
        assert_eq!(
            config::test_keyring::forced_write(&fx.service),
            Some(config::test_keyring::KeyringWrite::Refuse)
        );
    }

    #[test]
    fn read_device_key_hex_returns_none_when_no_key_exists() {
        let fx = DeviceKeyFixture::new("none");
        assert_eq!(read_device_key_hex(&fx.service, ACCOUNT, &fx.path()), Ok(None));
    }

    // Limitação: a leitura é forçada a `Absent` pelo fixture, então
    // `keyring_has_entry` (que lê a mesma costura) é falso por construção e só
    // a metade do arquivo prova algo; uma gravação real no keyring do SO não é
    // observada aqui, e o teste não depende de qual backend o CI usa.
    #[test]
    fn read_device_key_hex_does_not_create_the_key() {
        let fx = DeviceKeyFixture::new("nocreate");
        let _ = read_device_key_hex(&fx.service, ACCOUNT, &fx.path());
        assert!(!fx.path().exists(), "leitura não pode gravar o arquivo");
        assert!(!fx.keyring_has_entry(), "leitura não pode gravar no keyring");
    }

    #[test]
    fn read_device_key_hex_returns_trimmed_content_of_the_fallback_file() {
        let fx = DeviceKeyFixture::new("file");
        std::fs::write(fx.path(), format!("  {KNOWN_PRIV_HEX}\n")).unwrap();
        assert_eq!(
            read_device_key_hex(&fx.service, ACCOUNT, &fx.path()),
            Ok(Some(KNOWN_PRIV_HEX.to_string()))
        );
    }

    // Decisão: arquivo existente mas vazio é erro, não "ausente". Um `None`
    // diria "o device não tem chave, será criada", e isso é falso:
    // `get_device_key_hex` não gera chave nesse caso (`get_keyring_or_file`
    // devolve `Some("")`), então o próximo
    // `get_or_create_device_key` também não criaria nada.
    #[test]
    fn read_device_key_hex_errors_on_empty_fallback_file() {
        let fx = DeviceKeyFixture::new("empty");
        std::fs::write(fx.path(), "").unwrap();
        assert_eq!(
            read_device_key_hex(&fx.service, ACCOUNT, &fx.path()),
            Err("device key file exists but is empty".to_string())
        );
    }

    // O `trim` que torna "só espaços" igual a "vazio" é de
    // `config::get_keyring_or_file`; aqui se fixa o resultado
    // visível: mesmo erro do arquivo vazio, e o arquivo não é tocado.
    #[test]
    fn read_device_key_hex_treats_whitespace_only_fallback_file_as_empty_and_leaves_it_alone() {
        let fx = DeviceKeyFixture::new("blank");
        std::fs::write(fx.path(), "  \n\t ").unwrap();
        assert_eq!(
            read_device_key_hex(&fx.service, ACCOUNT, &fx.path()),
            Err("device key file exists but is empty".to_string())
        );
        assert_eq!(std::fs::read_to_string(fx.path()).unwrap(), "  \n\t ");
    }

    // P110b: keyring que não responde (bloqueado, sem Secret Service) não prova
    // "sem chave". Ler devolve `Err`, não `None`.
    #[test]
    fn read_device_key_hex_errors_when_keyring_is_unavailable_and_there_is_no_file() {
        let fx = DeviceKeyFixture::new("kr-down-read");
        config::test_keyring::force(&fx.service, config::KeyringRead::Unavailable);
        let out = read_device_key_hex(&fx.service, ACCOUNT, &fx.path());
        assert!(
            out.as_ref().is_err_and(|e| e.contains("keyring unavailable")),
            "esperava Err com 'keyring unavailable', veio {out:?}"
        );
    }

    #[test]
    fn read_device_key_hex_reads_the_fallback_file_when_keyring_is_unavailable() {
        let fx = DeviceKeyFixture::new("kr-down-file");
        config::test_keyring::force(&fx.service, config::KeyringRead::Unavailable);
        std::fs::write(fx.path(), KNOWN_PRIV_HEX).unwrap();
        assert_eq!(
            read_device_key_hex(&fx.service, ACCOUNT, &fx.path()),
            Ok(Some(KNOWN_PRIV_HEX.to_string()))
        );
    }

    // O ponto do P110b: com o keyring fora e sem arquivo, a chave existente
    // pode estar dentro dele. Gerar outra a esconderia e a gravaria em texto
    // plano. Nem o gancho "depois da leitura" pode rodar (ele marca o ponto de
    // gerar), e nenhum arquivo nasce.
    #[test]
    fn get_or_create_device_key_hex_does_not_generate_when_keyring_is_unavailable() {
        let fx = DeviceKeyFixture::new("kr-down-create");
        config::test_keyring::force(&fx.service, config::KeyringRead::Unavailable);
        let mut reached_generation = false;
        let out = get_or_create_device_key_hex_with(&fx.service, ACCOUNT, &fx.path(), || {
            reached_generation = true;
        });
        assert!(
            out.as_ref().is_err_and(|e| e.contains("keyring unavailable")),
            "esperava Err com 'keyring unavailable', veio {out:?}"
        );
        assert!(!reached_generation, "chegou a gerar uma chave nova");
        assert!(!fx.path().exists(), "gravou device.key");
    }

    // Controle: com o keyring respondendo "sem entrada" e sem arquivo, gerar
    // continua valendo (primeiro uso).
    #[test]
    fn get_or_create_device_key_hex_still_generates_when_keyring_says_no_entry() {
        let fx = DeviceKeyFixture::new("kr-absent-create");
        let mut reached_generation = false;
        let out = get_or_create_device_key_hex_with(&fx.service, ACCOUNT, &fx.path(), || {
            reached_generation = true;
        });
        assert!(out.is_ok(), "esperava Ok, veio {out:?}");
        assert!(reached_generation);
    }

    // P123 (1): nada provava que a chave do device é gerada com aleatoriedade; uma chave fixa
    // (`[1; 32]`) passava em todos os testes. Três primeiros usos em sandboxes distintas (serviço
    // de keyring e pasta próprios) têm de dar três chaves diferentes, e cada uma tem de ser a que
    // ficou gravada. Limite: prova que as chaves diferem, não que a fonte de entropia é boa.
    #[test]
    fn get_or_create_device_key_hex_generates_a_different_key_per_first_use() {
        let keys: Vec<String> = ["rand-a", "rand-b", "rand-c"]
            .iter()
            .map(|label| {
                let fx = DeviceKeyFixture::new(label);
                let key = get_or_create_device_key_hex_at(&fx.service, ACCOUNT, &fx.path())
                    .unwrap_or_else(|e| panic!("{label}: esperava Ok, veio {e}"));
                assert_eq!(key.len(), 64, "{label}: 32 bytes em hex, veio {key:?}");
                assert_eq!(
                    read_device_key_hex(&fx.service, ACCOUNT, &fx.path()),
                    Ok(Some(key.clone())),
                    "{label}: a chave devolvida não é a gravada"
                );
                key
            })
            .collect();
        assert!(
            keys[0] != keys[1] && keys[0] != keys[2] && keys[1] != keys[2],
            "três primeiros usos deram chaves repetidas: {keys:?}"
        );
    }

    // P109: prova que `call` toma `lock_device_key()`. A thread principal
    // segura o guard; `call` roda noutra thread e avisa por canal quando
    // termina. Enquanto o guard está preso o canal tem de continuar vazio (o
    // `Timeout` é conferido pelo valor, não só `is_err`: uma thread que
    // panicasse derrubaria o canal e daria `Disconnected`, que não prova
    // espera). Solto o guard, `call` tem de terminar; devolve o resultado dela.
    fn assert_waits_for_device_key_lock<T: Send + std::fmt::Debug + 'static>(
        what: &str,
        call: impl FnOnce() -> T + Send + 'static,
    ) -> T {
        let guard = lock_device_key();
        let (tx, rx) = std::sync::mpsc::channel();
        let handle = std::thread::spawn(move || {
            let _ = tx.send(call());
        });
        assert_eq!(
            rx.recv_timeout(std::time::Duration::from_millis(300))
                .map(|_| ()),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout),
            "{what} terminou com `lock_device_key()` preso: não está tomando o lock"
        );
        drop(guard);
        let out = rx
            .recv_timeout(std::time::Duration::from_secs(10))
            .unwrap_or_else(|e| panic!("{what} não terminou depois de soltar o lock: {e:?}"));
        handle.join().unwrap();
        out
    }

    #[test]
    fn get_or_create_device_key_hex_waits_for_the_device_key_lock() {
        let fx = DeviceKeyFixture::new("lockget");
        let (service, path) = (fx.service.clone(), fx.path());
        let out = assert_waits_for_device_key_lock("get_or_create_device_key_hex_at", move || {
            get_or_create_device_key_hex_at(&service, ACCOUNT, &path)
        });
        assert_eq!(out.unwrap().len(), 64);
    }

    #[test]
    fn read_device_key_hex_waits_for_the_device_key_lock() {
        let fx = DeviceKeyFixture::new("lockread");
        std::fs::write(fx.path(), KNOWN_PRIV_HEX).unwrap();
        let (service, path) = (fx.service.clone(), fx.path());
        let out = assert_waits_for_device_key_lock("read_device_key_hex", move || {
            read_device_key_hex(&service, ACCOUNT, &path)
        });
        assert_eq!(out, Ok(Some(KNOWN_PRIV_HEX.to_string())));
    }

    // O guard tem de cobrir "ler -> gerar -> gravar", não só a entrada: o
    // `after_read` roda depois da leitura devolver `None` e antes de gerar, e
    // observa o lock da mesma thread. O `Mutex` do std não é reentrante, então
    // `try_lock` com o guard preso dá `WouldBlock` sem travar. Conferido por
    // `WouldBlock` (e não `is_err`): um mutex envenenado também dá `Err`.
    // Outros testes deste módulo seguram o mesmo lock por instantes (os de
    // espera, por 300 ms) e dariam `WouldBlock` mesmo com o nosso guard solto;
    // por isso o hook tenta por até 500 ms e só conclui "preso por nós" se o
    // lock nunca ficar livre (se o nosso guard foi solto, ele fica livre assim
    // que os outros soltam). `observed` começa `None`: se o hook não rodar, o
    // teste falha.
    #[test]
    fn get_or_create_device_key_hex_keeps_the_lock_between_read_and_write() {
        let fx = DeviceKeyFixture::new("lockspan");
        let mut observed = None;
        let out = get_or_create_device_key_hex_with(&fx.service, ACCOUNT, &fx.path(), || {
            let lock_was_free = (0..50).any(|_| {
                let held = matches!(
                    DEVICE_KEY_MUTEX.try_lock(),
                    Err(std::sync::TryLockError::WouldBlock)
                );
                if held {
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
                !held
            });
            observed = Some(!lock_was_free);
        });
        assert_eq!(
            observed,
            Some(true),
            "o `after_read` não rodou, ou o lock já estava solto depois da leitura"
        );
        assert_eq!(out.unwrap().len(), 64);
    }

    // Teste de resultado, não de prova: pode passar mesmo sem o lock (a corrida
    // depende do agendamento e de o keyring do ambiente funcionar). Fixa o que
    // o lock garante: chamadas simultâneas sem chave prévia devolvem todas a
    // mesma chave.
    #[test]
    fn concurrent_get_or_create_device_key_hex_returns_the_same_key() {
        const THREADS: usize = 8;
        let fx = DeviceKeyFixture::new("concurrent");
        let barrier = std::sync::Arc::new(std::sync::Barrier::new(THREADS));
        let handles: Vec<_> = (0..THREADS)
            .map(|_| {
                let (service, path) = (fx.service.clone(), fx.path());
                let barrier = std::sync::Arc::clone(&barrier);
                std::thread::spawn(move || {
                    barrier.wait();
                    get_or_create_device_key_hex_at(&service, ACCOUNT, &path)
                })
            })
            .collect();
        let keys: Vec<String> = handles
            .into_iter()
            .map(|h| h.join().unwrap().unwrap())
            .collect();
        assert_eq!(keys[0].len(), 64);
        let distinct = keys.iter().filter(|k| *k != &keys[0]).count();
        assert_eq!(
            distinct, 0,
            "{distinct} de {THREADS} chamadas devolveram chave diferente da primeira"
        );
    }

    // P117, item 7: criar a 1ª chave do device em arquivo, por escolha da
    // pessoa, quando o keyring não responde. O keyring é forçado por
    // `test_keyring::force` (o `Unavailable` real vira `Absent` em teste).
    #[test]
    fn create_in_file_writes_a_valid_key_file_when_the_keyring_did_not_respond() {
        let fx = DeviceKeyFixture::new("create-ok");
        config::test_keyring::force(&fx.service, config::KeyringRead::Unavailable);

        let out = device_key_create_in_file_at_with(&fx.service, ACCOUNT, &fx.path(), || {});

        assert!(out.is_ok(), "esperava Ok, veio {out:?}");
        let written = std::fs::read_to_string(fx.path()).unwrap_or_default();
        assert_eq!(written.trim().len(), 64, "o arquivo tem de ter a chave em hex");
        assert_eq!(
            device_address_from_priv_hex(written.trim()),
            out,
            "o endereço devolvido tem de ser o da chave gravada"
        );
    }

    #[cfg(unix)]
    #[test]
    fn create_in_file_writes_the_key_with_0600_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let fx = DeviceKeyFixture::new("create-0600");
        config::test_keyring::force(&fx.service, config::KeyringRead::Unavailable);

        let out = device_key_create_in_file_at_with(&fx.service, ACCOUNT, &fx.path(), || {});

        assert!(out.is_ok(), "esperava Ok, veio {out:?}");
        let mode = std::fs::metadata(fx.path()).map(|m| m.permissions().mode() & 0o777);
        assert_eq!(mode.ok(), Some(0o600));
    }

    // Depois de criada, a chave volta pela leitura normal enquanto o keyring
    // segue fora: é a chave do endereço devolvido.
    #[test]
    fn create_in_file_key_is_read_back_while_the_keyring_is_still_down() {
        let fx = DeviceKeyFixture::new("create-readback");
        config::test_keyring::force(&fx.service, config::KeyringRead::Unavailable);

        let created = device_key_create_in_file_at_with(&fx.service, ACCOUNT, &fx.path(), || {});
        assert!(created.is_ok(), "esperava Ok, veio {created:?}");

        let read = read_device_key_hex(&fx.service, ACCOUNT, &fx.path());
        let read_address = read.and_then(address_of_optional).ok().flatten();
        assert_eq!(Some(created.unwrap()), read_address);
    }

    // Recusas, uma por caso, com o valor mais próximo do permitido que viola UMA
    // regra. O `assert` fica dentro do laço e acumula os casos que falham. O
    // texto da recusa é conferido: um caso que cai por outro motivo não prova a
    // regra que parece provar.
    #[test]
    fn create_in_file_refuses_everything_but_an_unresponsive_keyring_without_any_key_file() {
        let invalid_short = "ab".repeat(16);
        let invalid_not_hex = "zz".repeat(32);
        let cases: [(&str, config::KeyringRead, Option<&str>, &str); 7] = [
            (
                "keyring Absent e arquivo válido (a ordem das recusas)",
                config::KeyringRead::Absent,
                Some(KNOWN_PRIV_HEX),
                CREATE_REFUSED_KEYRING_RESPONDED,
            ),
            (
                "keyring Absent, sem arquivo",
                config::KeyringRead::Absent,
                None,
                CREATE_REFUSED_KEYRING_RESPONDED,
            ),
            (
                "keyring Found, sem arquivo",
                config::KeyringRead::Found(KNOWN_PRIV_HEX.to_string()),
                None,
                CREATE_REFUSED_KEYRING_RESPONDED,
            ),
            (
                "keyring fora, arquivo válido",
                config::KeyringRead::Unavailable,
                Some(KNOWN_PRIV_HEX),
                CREATE_REFUSED_FILE_EXISTS,
            ),
            (
                "keyring fora, arquivo curto",
                config::KeyringRead::Unavailable,
                Some(invalid_short.as_str()),
                CREATE_REFUSED_FILE_EXISTS,
            ),
            (
                "keyring fora, arquivo não hex",
                config::KeyringRead::Unavailable,
                Some(invalid_not_hex.as_str()),
                CREATE_REFUSED_FILE_EXISTS,
            ),
            (
                "keyring fora, arquivo vazio",
                config::KeyringRead::Unavailable,
                Some(""),
                CREATE_REFUSED_FILE_EXISTS,
            ),
        ];
        let mut wrong = Vec::new();
        for (name, keyring, file, expected) in cases {
            let fx = DeviceKeyFixture::new("create-refuse");
            config::test_keyring::force(&fx.service, keyring);
            if let Some(content) = file {
                std::fs::write(fx.path(), content).unwrap();
            }

            let out = device_key_create_in_file_at_with(&fx.service, ACCOUNT, &fx.path(), || {});

            let after = std::fs::read_to_string(fx.path()).ok();
            let unchanged = after.as_deref() == file;
            if out != Err(expected.to_string()) || !unchanged {
                wrong.push(format!("{name}: {out:?}, arquivo depois: {after:?}"));
            }
        }
        assert!(wrong.is_empty(), "casos errados: {wrong:#?}");
    }

    // Revisão do #187: outro processo (o lock é só do processo) cria o
    // `device.key` depois da decisão e antes da gravação. A chave dele tem de
    // sobreviver e o comando recusa, em vez de substituí-la.
    #[test]
    fn create_in_file_does_not_replace_a_key_file_created_after_the_decision() {
        let fx = DeviceKeyFixture::new("create-race");
        config::test_keyring::force(&fx.service, config::KeyringRead::Unavailable);
        let path = fx.path();

        let out = device_key_create_in_file_at_with(&fx.service, ACCOUNT, &path, || {
            std::fs::write(&path, KNOWN_PRIV_HEX).unwrap();
        });

        assert_eq!(out, Err(CREATE_REFUSED_FILE_EXISTS.to_string()));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), KNOWN_PRIV_HEX);
    }

    // O prefixo que a UI procura (`isKeyringUnavailableError`) é o da mensagem
    // real do backend: se alguém a mudar, este teste cai.
    #[test]
    fn the_keyring_unavailable_message_starts_with_the_text_the_ui_matches() {
        assert!(
            config::KEYRING_UNAVAILABLE_ERROR
                .starts_with("keyring unavailable and no fallback file found"),
            "a UI (deviceKeyError.ts) procura este prefixo"
        );
    }

    // P109: o comando espera o lock da device key (prova de espera por tempo,
    // camada extra; a posição exata do lock é a do teste do contador).
    #[test]
    fn create_in_file_waits_for_the_device_key_lock() {
        let fx = DeviceKeyFixture::new("create-waits");
        config::test_keyring::force(&fx.service, config::KeyringRead::Unavailable);
        let (service, path) = (fx.service.clone(), fx.path());
        let out = assert_waits_for_device_key_lock("device_key_create_in_file_at_with", move || {
            device_key_create_in_file_at_with(&service, ACCOUNT, &path, || {})
        });
        assert!(out.is_ok(), "esperava Ok, veio {out:?}");
    }

    // P117 + lição do #177: o lock é da device key do começo ao fim, conferido
    // por "esta thread segura o guard?" (não por `try_lock`, que não diz quem o
    // segura). `observed` começa `None`: se o gancho não rodar, o teste falha.
    #[test]
    fn create_in_file_holds_the_device_key_lock_between_the_read_and_the_write() {
        let fx = DeviceKeyFixture::new("create-lock");
        config::test_keyring::force(&fx.service, config::KeyringRead::Unavailable);
        let mut observed = None;

        let out = device_key_create_in_file_at_with(&fx.service, ACCOUNT, &fx.path(), || {
            observed = Some(device_key_held_by_this_thread());
        });

        assert_eq!(
            observed,
            Some(true),
            "o gancho não rodou, ou esta thread já tinha soltado o lock da device key"
        );
        assert!(out.is_ok(), "esperava Ok, veio {out:?}");
    }

    // P112: decisão pura de redefinir a chave do device. Sem keyring nem
    // arquivo: roda igual em qualquer CI.
    #[test]
    fn reset_plan_refuses_when_there_is_no_key_anywhere() {
        assert_eq!(
            plan_device_key_reset(&config::KeyringRead::Absent, None),
            Err(RESET_REFUSED_NO_KEY.to_string())
        );
    }

    // P117: o keyring que não respondeu não é "sem chave" (pode estar só
    // bloqueado e guardar uma chave boa), qualquer que seja o arquivo. Negativos
    // em laço: o `assert` fica dentro, acumulando os casos que falham.
    #[test]
    fn reset_plan_refuses_when_the_keyring_did_not_respond() {
        let files: [Option<String>; 5] = [
            None,
            Some("ab".repeat(31)),
            Some("ab".repeat(16)),
            Some("zz".repeat(32)),
            Some(String::new()),
        ];
        let mut wrong = Vec::new();
        for file in &files {
            let got = plan_device_key_reset(&config::KeyringRead::Unavailable, file.as_deref());
            if got != Err(RESET_REFUSED_KEYRING_UNAVAILABLE.to_string()) {
                wrong.push(format!("arquivo {file:?} -> {got:?}"));
            }
        }
        assert!(wrong.is_empty(), "casos errados: {wrong:?}");
    }

    // Ordem da recusa: com o keyring fora e uma chave boa no arquivo, o motivo
    // verdadeiro é "já existe chave válida" (nada a redefinir).
    #[test]
    fn reset_plan_prefers_the_valid_key_message_over_the_keyring_one() {
        assert_eq!(
            plan_device_key_reset(&config::KeyringRead::Unavailable, Some(KNOWN_PRIV_HEX)),
            Err(RESET_REFUSED_VALID_KEY.to_string())
        );
    }

    // Uma chave boa em QUALQUER um dos dois lugares impede a redefinição, mesmo
    // que o outro lugar tenha lixo: gerar outra destruiria uma chave recuperável.
    #[test]
    fn reset_plan_refuses_when_either_store_holds_a_valid_key() {
        let bad = "ab".repeat(31);
        let cases: [(Option<&str>, Option<&str>); 4] = [
            (Some(KNOWN_PRIV_HEX), None),
            (None, Some(KNOWN_PRIV_HEX)),
            (Some(bad.as_str()), Some(KNOWN_PRIV_HEX)),
            (Some(KNOWN_PRIV_HEX), Some(bad.as_str())),
        ];
        for (keyring, file) in cases {
            let read = keyring.map_or(config::KeyringRead::Absent, |v| {
                config::KeyringRead::Found(v.to_string())
            });
            assert_eq!(
                plan_device_key_reset(&read, file),
                Err(RESET_REFUSED_VALID_KEY.to_string()),
                "keyring={keyring:?} file={file:?}"
            );
        }
    }

    // Todo formato inválido que trava o app hoje: 16, 31 e 33 bytes, 64
    // caracteres que não são hexadecimais e arquivo vazio.
    #[test]
    fn reset_plan_accepts_every_shape_of_invalid_value_and_describes_it_for_the_backup() {
        let shapes = [
            "ab".repeat(16),
            "ab".repeat(31),
            "ab".repeat(33),
            "zz".repeat(32),
            String::new(),
        ];
        for bad in shapes {
            assert_eq!(
                plan_device_key_reset(&config::KeyringRead::Absent, Some(bad.as_str())),
                Ok(format!("file: {bad}\n")),
                "arquivo com {bad:?}"
            );
            assert_eq!(
                plan_device_key_reset(&config::KeyringRead::Found(bad.clone()), None),
                Ok(format!("keyring: {bad}\n")),
                "keyring com {bad:?}"
            );
        }
    }

    #[test]
    fn reset_plan_backs_up_both_stores_when_both_are_invalid() {
        assert_eq!(
            plan_device_key_reset(&config::KeyringRead::Found("abab".to_string()), Some("cdcd")),
            Ok("keyring: abab\nfile: cdcd\n".to_string())
        );
    }

    // P117: a casca com o keyring forçado a não responder. O arquivo de
    // fallback inválido NÃO pode ser descartado: a chave boa pode estar no
    // keyring bloqueado, e gravar uma nova por cima a destruiria.
    #[test]
    fn reset_refuses_when_the_keyring_did_not_respond_and_keeps_the_invalid_file() {
        let fx = DeviceKeyFixture::new("resetunavail");
        config::test_keyring::force(&fx.service, config::KeyringRead::Unavailable);
        let bad = "ab".repeat(31);
        std::fs::write(fx.path(), &bad).unwrap();
        assert_eq!(
            reset_invalid_device_key_at(&fx.service, ACCOUNT, &fx.path()),
            Err(RESET_REFUSED_KEYRING_UNAVAILABLE.to_string())
        );
        assert_eq!(std::fs::read_to_string(fx.path()).unwrap(), bad);
        assert!(!fx.dir.join("device.key.invalid").exists());
    }

    #[test]
    fn reset_refuses_when_the_keyring_did_not_respond_and_there_is_no_file() {
        let fx = DeviceKeyFixture::new("resetunavailnone");
        config::test_keyring::force(&fx.service, config::KeyringRead::Unavailable);
        assert_eq!(
            reset_invalid_device_key_at(&fx.service, ACCOUNT, &fx.path()),
            Err(RESET_REFUSED_KEYRING_UNAVAILABLE.to_string())
        );
        assert!(!fx.path().exists());
        assert!(!fx.dir.join("device.key.invalid").exists());
    }

    // Só o que o keyring RESPONDEU conta. A leitura é forçada (`Found`) e a
    // gravação recusa o keyring (costura do fixture, P124), então a chave nova
    // cai no arquivo de fallback em qualquer sistema e é de lá que o teste a
    // lê. A remoção da entrada no reset ainda usa o `Entry` real, sob o serviço
    // único deste teste (não há entrada real a apagar).
    #[test]
    fn reset_replaces_an_invalid_key_found_in_the_keyring_and_backs_it_up() {
        let fx = DeviceKeyFixture::new("resetfound");
        let bad = "ab".repeat(31);
        config::test_keyring::force(&fx.service, config::KeyringRead::Found(bad.clone()));
        let address = reset_invalid_device_key_at(&fx.service, ACCOUNT, &fx.path()).unwrap();
        assert_eq!(
            std::fs::read_to_string(fx.dir.join("device.key.invalid")).unwrap(),
            format!("keyring: {bad}\n")
        );
        let written = std::fs::read_to_string(fx.path()).unwrap();
        assert_eq!(device_address_from_priv_hex(written.trim()).unwrap(), address);
    }

    // Um valor só de espaços no keyring vale "sem entrada" (como o filtro de
    // antes): sem arquivo, não há chave a redefinir.
    #[test]
    fn reset_treats_a_whitespace_only_keyring_value_as_no_key() {
        let fx = DeviceKeyFixture::new("resetblank");
        config::test_keyring::force(&fx.service, config::KeyringRead::Found("  \n".to_string()));
        assert_eq!(
            reset_invalid_device_key_at(&fx.service, ACCOUNT, &fx.path()),
            Err(RESET_REFUSED_NO_KEY.to_string())
        );
        assert!(!fx.path().exists());
        assert!(!fx.dir.join("device.key.invalid").exists());
    }

    // Revisão do #169: o `trim` do `Found`. Uma chave VÁLIDA no keyring com
    // quebra de linha tem de ser reconhecida como válida; sem o `trim` o reset a
    // trataria como lixo e a destruiria.
    #[test]
    fn reset_refuses_a_valid_keyring_key_that_has_surrounding_whitespace() {
        let fx = DeviceKeyFixture::new("resetkrspace");
        config::test_keyring::force(
            &fx.service,
            config::KeyringRead::Found(format!("  {KNOWN_PRIV_HEX}\n")),
        );
        assert_eq!(
            reset_invalid_device_key_at(&fx.service, ACCOUNT, &fx.path()),
            Err(RESET_REFUSED_VALID_KEY.to_string())
        );
        assert!(!fx.path().exists());
        assert!(!fx.dir.join("device.key.invalid").exists());
    }

    // Valor só de espaços no keyring E arquivo inválido: o reset segue, e o
    // backup traz só o arquivo (a entrada em branco não é "chave").
    #[test]
    fn reset_with_a_whitespace_only_keyring_value_backs_up_only_the_invalid_file() {
        let fx = DeviceKeyFixture::new("resetblankfile");
        config::test_keyring::force(&fx.service, config::KeyringRead::Found("  \n".to_string()));
        let bad = "ab".repeat(31);
        std::fs::write(fx.path(), &bad).unwrap();
        reset_invalid_device_key_at(&fx.service, ACCOUNT, &fx.path()).unwrap();
        assert_eq!(
            std::fs::read_to_string(fx.dir.join("device.key.invalid")).unwrap(),
            format!("file: {bad}\n")
        );
    }

    // Ordem na casca: com o keyring fora e uma chave boa no arquivo, o motivo é
    // "já existe chave válida", e o arquivo não é tocado.
    #[test]
    fn reset_refuses_with_the_valid_key_message_when_the_keyring_did_not_respond() {
        let fx = DeviceKeyFixture::new("resetunavailvalid");
        config::test_keyring::force(&fx.service, config::KeyringRead::Unavailable);
        std::fs::write(fx.path(), KNOWN_PRIV_HEX).unwrap();
        assert_eq!(
            reset_invalid_device_key_at(&fx.service, ACCOUNT, &fx.path()),
            Err(RESET_REFUSED_VALID_KEY.to_string())
        );
        assert_eq!(std::fs::read_to_string(fx.path()).unwrap(), KNOWN_PRIV_HEX);
        assert!(!fx.dir.join("device.key.invalid").exists());
    }

    // P117: a leitura da wallet Arweave segura o lock das wallets, porque
    // `get_keyring_or_file` migra o arquivo e o apaga. O gancho roda ainda com o
    // lock preso; `observed` começa `None`, então o teste falha se não rodar.
    #[test]
    fn read_arweave_wallet_holds_the_wallet_lock_during_the_read() {
        let sb = config::test_keyring::Sandbox::new("aw-lock-read", config::KeyringRead::Absent);
        let mut observed = None;
        let out = read_arweave_wallet_at_with(&sb.service, ARWEAVE_WALLET_ACCOUNT, &sb.path(), || {
            observed = Some(crate::wallet_lock::held_by_this_thread())
        });
        assert_eq!(
            observed,
            Some(true),
            "o `after_read` não rodou, ou o lock das wallets não estava preso"
        );
        assert_eq!(out, Ok(None));
    }

    // Wallet em branco = sem wallet: `arweave_wallet_exists` é `get_arweave_wallet`
    // `.is_ok()`, e esta leitura é a dela. Antes, um arquivo em branco voltava
    // `Some("")` ("existe") e o endereço falhava. Só a wallet Arweave muda: o
    // `Some("")` de `get_keyring_or_file` para os outros segredos fica (teste
    // `get_keyring_or_file_returns_some_empty_for_an_empty_file_when_keyring_is_unavailable`
    // em `config.rs`). Os dois últimos casos não são em branco e voltam como eram.
    #[test]
    fn read_arweave_wallet_treats_a_blank_wallet_as_absent_and_keeps_every_other_value() {
        let cases: Vec<(config::KeyringRead, Option<&str>, Option<&str>)> = vec![
            (config::KeyringRead::Absent, Some(""), None),
            (config::KeyringRead::Absent, Some("  \n"), None),
            (config::KeyringRead::Found("  ".to_string()), Some("\n"), None),
            (config::KeyringRead::Found("   ".to_string()), None, None),
            (config::KeyringRead::Absent, None, None),
            (config::KeyringRead::Absent, Some("não é json"), Some("não é json")),
            (
                config::KeyringRead::Found("do keyring".to_string()),
                Some(""),
                Some("do keyring"),
            ),
        ];
        let mut wrong = Vec::new();
        for (keyring, file, expected) in cases {
            let sb = config::test_keyring::Sandbox::new("aw-read-blank", keyring.clone());
            if let Some(content) = file {
                std::fs::write(sb.path(), content).unwrap();
            }
            let out = read_arweave_wallet_at_with(&sb.service, ARWEAVE_WALLET_ACCOUNT, &sb.path(), || {});
            if out != Ok(expected.map(str::to_string)) {
                wrong.push(format!("keyring {keyring:?}, arquivo {file:?} -> {out:?}, esperava {expected:?}"));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    // A tradução do modal só dispara se o texto do Rust contiver "keyring"
    // (regex de `describeSystemError`); o teste de Vitest copia o texto à mão.
    #[test]
    fn reset_keyring_refusal_mentions_the_keyring_for_the_ui_translation() {
        assert!(RESET_REFUSED_KEYRING_UNAVAILABLE
            .to_lowercase()
            .contains("keyring"));
    }

    // P112: a casca de I/O, só com o arquivo (o keyring do CI pode não existir).
    #[test]
    fn reset_replaces_a_truncated_key_with_a_new_valid_one() {
        let fx = DeviceKeyFixture::new("resetok");
        let bad = "ab".repeat(31);
        std::fs::write(fx.path(), &bad).unwrap();
        let address = reset_invalid_device_key_at(&fx.service, ACCOUNT, &fx.path()).unwrap();
        let stored = read_device_key_hex(&fx.service, ACCOUNT, &fx.path())
            .unwrap()
            .unwrap();
        assert_ne!(stored, bad, "a chave ruim continua no lugar");
        assert_eq!(device_address_from_priv_hex(&stored).unwrap(), address);
    }

    #[test]
    fn reset_keeps_the_invalid_value_in_a_backup_file() {
        let fx = DeviceKeyFixture::new("resetbackup");
        let bad = "ab".repeat(31);
        std::fs::write(fx.path(), &bad).unwrap();
        reset_invalid_device_key_at(&fx.service, ACCOUNT, &fx.path()).unwrap();
        assert_eq!(
            std::fs::read_to_string(fx.dir.join("device.key.invalid")).unwrap(),
            format!("file: {bad}\n")
        );
    }

    #[cfg(unix)]
    #[test]
    fn reset_backup_file_is_private_to_the_owner() {
        use std::os::unix::fs::PermissionsExt;
        let fx = DeviceKeyFixture::new("resetmode");
        std::fs::write(fx.path(), "ab".repeat(31)).unwrap();
        reset_invalid_device_key_at(&fx.service, ACCOUNT, &fx.path()).unwrap();
        let mode = std::fs::metadata(fx.dir.join("device.key.invalid"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
    }

    #[test]
    fn reset_refuses_a_valid_key_and_touches_nothing() {
        let fx = DeviceKeyFixture::new("resetvalid");
        std::fs::write(fx.path(), KNOWN_PRIV_HEX).unwrap();
        assert_eq!(
            reset_invalid_device_key_at(&fx.service, ACCOUNT, &fx.path()),
            Err(RESET_REFUSED_VALID_KEY.to_string())
        );
        assert_eq!(std::fs::read_to_string(fx.path()).unwrap(), KNOWN_PRIV_HEX);
        assert!(!fx.dir.join("device.key.invalid").exists());
    }

    // Arquivo real termina em quebra de linha e espaços; o `trim` na leitura é
    // o que impede o reset de tratar uma chave VÁLIDA como lixo e destruí-la.
    #[test]
    fn reset_refuses_a_valid_key_that_has_surrounding_whitespace() {
        let fx = DeviceKeyFixture::new("resetspace");
        let content = format!("  {KNOWN_PRIV_HEX}\n");
        std::fs::write(fx.path(), &content).unwrap();
        assert_eq!(
            reset_invalid_device_key_at(&fx.service, ACCOUNT, &fx.path()),
            Err(RESET_REFUSED_VALID_KEY.to_string())
        );
        assert_eq!(std::fs::read_to_string(fx.path()).unwrap(), content);
    }

    #[test]
    fn reset_refuses_when_there_is_no_key_and_creates_nothing() {
        let fx = DeviceKeyFixture::new("resetnone");
        assert_eq!(
            reset_invalid_device_key_at(&fx.service, ACCOUNT, &fx.path()),
            Err(RESET_REFUSED_NO_KEY.to_string())
        );
        assert!(!fx.path().exists());
        assert!(!fx.dir.join("device.key.invalid").exists());
        assert!(!fx.keyring_has_entry());
    }

    // Idempotência: depois de redefinir, a chave nova é válida, então uma
    // segunda chamada recusa e NÃO troca a identidade outra vez.
    #[test]
    fn reset_twice_refuses_the_second_time_and_keeps_the_new_key() {
        let fx = DeviceKeyFixture::new("resettwice");
        std::fs::write(fx.path(), "ab".repeat(31)).unwrap();
        reset_invalid_device_key_at(&fx.service, ACCOUNT, &fx.path()).unwrap();
        let first = read_device_key_hex(&fx.service, ACCOUNT, &fx.path())
            .unwrap()
            .unwrap();
        assert_eq!(
            reset_invalid_device_key_at(&fx.service, ACCOUNT, &fx.path()),
            Err(RESET_REFUSED_VALID_KEY.to_string())
        );
        let second = read_device_key_hex(&fx.service, ACCOUNT, &fx.path())
            .unwrap()
            .unwrap();
        assert_eq!(first, second);
    }

    // O guard tem de cobrir da leitura até a chave nova gravada. O gancho
    // `after_plan` roda depois da decisão e antes de qualquer escrita; `try_lock`
    // com o guard preso dá `WouldBlock` (conferido pelo valor, não `is_err`: um
    // mutex envenenado também dá `Err`). Outros testes seguram o lock por
    // instantes, então o gancho tenta por até 500 ms e só conclui "preso por nós"
    // se o lock nunca ficar livre. `observed` começa `None`: se o gancho não
    // rodar, o teste falha. Não depende de tempo de keyring, ao contrário do
    // teste de espera abaixo, que a mutação sem lock (M8) não derrubou.
    #[test]
    fn reset_keeps_the_lock_from_the_decision_to_the_new_key() {
        let fx = DeviceKeyFixture::new("resetspan");
        std::fs::write(fx.path(), "ab".repeat(31)).unwrap();
        let mut observed = None;
        let out = reset_invalid_device_key_at_with(&fx.service, ACCOUNT, &fx.path(), || {
            let lock_was_free = (0..50).any(|_| {
                let held = matches!(
                    DEVICE_KEY_MUTEX.try_lock(),
                    Err(std::sync::TryLockError::WouldBlock)
                );
                if held {
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
                !held
            });
            observed = Some(!lock_was_free);
        });
        assert_eq!(
            observed,
            Some(true),
            "o `after_plan` não rodou, ou o lock já estava solto depois da decisão"
        );
        assert!(out.is_ok(), "{out:?}");
    }

    #[test]
    fn reset_waits_for_the_device_key_lock() {
        let fx = DeviceKeyFixture::new("resetlock");
        std::fs::write(fx.path(), "ab".repeat(31)).unwrap();
        let (service, path) = (fx.service.clone(), fx.path());
        let out = assert_waits_for_device_key_lock("reset_invalid_device_key_at", move || {
            reset_invalid_device_key_at(&service, ACCOUNT, &path)
        });
        assert!(out.is_ok(), "{out:?}");
    }

    // Costura de `device_key_address`: a perna de leitura
    // (`read_existing_device_key_hex`) usa o keyring e o HOME reais e não é
    // testada; a conversão leitura -> endereço, sim.
    #[test]
    fn address_of_optional_maps_none_to_none() {
        assert_eq!(address_of_optional(None), Ok(None));
    }

    #[test]
    fn address_of_optional_maps_known_key_to_known_address() {
        assert_eq!(
            address_of_optional(Some(KNOWN_PRIV_HEX.to_string())),
            Ok(Some(KNOWN_ADDRESS.to_string()))
        );
    }

    #[test]
    fn address_of_optional_propagates_invalid_key_errors() {
        assert!(address_of_optional(Some("zz".to_string())).is_err());
        assert!(address_of_optional(Some("11".repeat(31))).is_err());
    }

    // Encadeia `read_device_key_hex` (caminho e serviço injetados) com
    // `address_of_optional`, as duas pernas de `device_key_address`. O próprio
    // `device_key_address` (a ordem do `?`, `fallback_key_path`, as constantes
    // `SERVICE`/`ACCOUNT`) lê o keyring e o HOME reais e continua sem teste.
    #[test]
    fn address_of_the_fallback_file_key_matches_known_vector() {
        let fx = DeviceKeyFixture::new("chain");
        std::fs::write(fx.path(), KNOWN_PRIV_HEX).unwrap();
        let hex = read_device_key_hex(&fx.service, ACCOUNT, &fx.path()).unwrap();
        assert_eq!(
            address_of_optional(hex),
            Ok(Some(KNOWN_ADDRESS.to_string()))
        );
    }

    #[test]
    fn device_address_from_priv_hex_matches_known_vector() {
        assert_eq!(device_address_from_priv_hex(KNOWN_PRIV_HEX).unwrap(), KNOWN_ADDRESS);
    }

    // `get_or_create_device_key` agora só chama `device_address_from_priv_hex`
    // (chamada de uma linha, que lê o keyring real e por isso não é testada
    // aqui). O que o refator podia mudar é a derivação: este teste guarda uma
    // cópia da derivação inline original (main, `lib.rs`
    // `get_or_create_device_key`) e exige a mesma saída em chaves aleatórias.
    #[test]
    fn device_address_from_priv_hex_matches_the_original_inline_derivation() {
        for _ in 0..8 {
            let priv_hex = hex::encode(SigningKey::generate().to_bytes());

            let priv_bytes = hex::decode(&priv_hex).unwrap();
            let signing_key = SigningKey::from_slice(&priv_bytes).unwrap();
            let pub_point = signing_key.verifying_key().to_sec1_point(false);
            let hash = Keccak256::digest(&pub_point.as_bytes()[1..]);
            let original = format!("0x{}", hex::encode(&hash[12..]));

            assert_eq!(device_address_from_priv_hex(&priv_hex).unwrap(), original);
        }
    }

    #[test]
    fn device_address_from_priv_hex_rejects_non_hex() {
        assert!(device_address_from_priv_hex("not_hex").is_err());
        // P123 11a: `0x` + hex válido é a mesma chave e passa (ver
        // `device_address_from_priv_hex_accepts_a_0x_prefix_and_a_bom`); `0x` + não-hex não.
        assert!(device_address_from_priv_hex("0xnot_hex").is_err());
        assert!(device_address_from_priv_hex(&format!("0x0x{KNOWN_PRIV_HEX}")).is_err());
    }

    // Antes desta função a derivação usava `.as_slice().into()` direto, que
    // panica (em vez de devolver `Err`) se a chave não tem 32 bytes; um
    // `device.key` truncado ou corrompido derrubaria o comando. 31 bytes
    // também tem que falhar: `SigningKey::from_slice` aceitaria com
    // zero-padding (ver `local_wallet::derive_address` e o teste dela,
    // `derive_address_rejects_wrong_length_key`) e daria o endereço de uma
    // chave com a qual `sign_eip191_hash_raw` (que usa `from_bytes`, exige 32
    // bytes) não assina.
    #[test]
    fn device_address_from_priv_hex_rejects_wrong_length_without_panicking() {
        assert!(device_address_from_priv_hex(&"11".repeat(16)).is_err());
        assert!(device_address_from_priv_hex(&"11".repeat(31)).is_err());
        assert!(device_address_from_priv_hex(&"11".repeat(33)).is_err());
        assert!(device_address_from_priv_hex("").is_err());
    }

    #[test]
    fn device_address_from_priv_hex_rejects_the_zero_key() {
        assert!(device_address_from_priv_hex(&"00".repeat(32)).is_err());
    }

    // P108: `legacy_vault_key_from_device_priv` é a parte pura de
    // `derive_vault_key_legacy` (que lê o keyring e o HOME reais e por isso
    // não é testada aqui; a chamada dela à função pura é uma linha sem prova).

    // Valor esperado calculado de forma independente das crates Rust:
    // HKDF-SHA256 (RFC 5869) com `hmac`/`hashlib` do Python, salt `TruthID`,
    // info `vault-key-v1`, L=32, IKM = `KNOWN_PRIV_HEX` decodificada.
    #[test]
    fn legacy_vault_key_from_device_priv_matches_independent_vector() {
        let ikm = hex::decode(KNOWN_PRIV_HEX).unwrap();
        let key = legacy_vault_key_from_device_priv(&ikm).unwrap();
        assert_eq!(
            hex::encode(key),
            "5202d0ce0288347c647a0ed355e6163c1f7e4197b02587361db414bf2b6099ce"
        );
    }

    #[test]
    fn legacy_vault_key_from_device_priv_rejects_empty_key() {
        assert!(
            legacy_vault_key_from_device_priv(&[]).is_err(),
            "IKM vazio não pode derivar uma chave (o código antigo derivava uma chave constante e pública)"
        );
    }

    // Coleta todos os tamanhos aceitos por engano (em vez de parar no
    // primeiro). 64 = o hex de 32 bytes passado sem decodificar.
    #[test]
    fn legacy_vault_key_from_device_priv_rejects_wrong_length_keys() {
        let aceitos: Vec<usize> = [0usize, 1, 16, 31, 33, 64]
            .into_iter()
            .filter(|&len| legacy_vault_key_from_device_priv(&vec![0x11; len]).is_ok())
            .collect();
        assert!(aceitos.is_empty(), "tamanhos aceitos por engano: {aceitos:?}");
    }

    // 32 bytes de zeros: o HKDF não rejeita e esta função não valida a curva
    // (zero não é escalar secp256k1 válido). É o comportamento atual e não é
    // objetivo mudar: só o tamanho é checado.
    #[test]
    fn legacy_vault_key_from_device_priv_accepts_32_zero_bytes() {
        assert!(legacy_vault_key_from_device_priv(&[0u8; 32]).is_ok());
    }

    // A mensagem de erro não pode carregar byte da chave, só o tamanho: a
    // mensagem inteira é fixada (pega prefixo ou `{:?}` da chave) e o hex da
    // chave também é negado.
    #[test]
    fn legacy_vault_key_from_device_priv_error_does_not_leak_key_bytes() {
        let ikm = hex::decode(KNOWN_PRIV_HEX).unwrap()[..31].to_vec();
        let err = legacy_vault_key_from_device_priv(&ikm).expect_err("31 bytes tem que falhar");
        assert_eq!(err, "device key must be 32 bytes, got 31");
        assert!(!err.contains(&hex::encode(&ikm)));
    }

    // P123 (11c1): `vault_key_exists` dizia "existe" para qualquer valor guardado, então com a
    // vault key inválida a tela nunca oferecia o desbloqueio e o cofre ficava com o erro fixo
    // do #842. O miolo agora responde "o `get_vault_key` devolveria uma chave?". A linha que lê
    // o keyring e o arquivo reais (a chamada fina) não é exercida aqui: limite 11c6.
    #[test]
    fn stored_vault_key_is_usable_only_when_get_vault_key_would_return_a_key() {
        let v = "ab".repeat(32);
        let curta = "ab".repeat(31);
        let com_quebra = format!("{v}\n");
        let com_bom = format!("\u{feff}{v}");
        let aparado = format!(" {v} \n");
        let casos: [(&str, Option<&str>, Option<&str>, bool); 14] = [
            ("keyring válido", Some(&v), None, true),
            ("keyring válido vence arquivo lixo", Some(&v), Some("zz"), true),
            ("keyring de 31 bytes cai para o arquivo válido", Some(&curta), Some(&v), true),
            ("keyring vazio cai para o arquivo válido", Some(""), Some(&v), true),
            ("sem keyring, arquivo válido", None, Some(&v), true),
            ("sem keyring, arquivo com quebra de linha", None, Some(&com_quebra), true),
            ("sem keyring, arquivo com espaço e quebra nas pontas", None, Some(&aparado), true),
            ("keyring não-hex aborta mesmo com arquivo válido", Some("zz"), Some(&v), false),
            ("keyring com quebra de linha aborta", Some(&com_quebra), Some(&v), false),
            ("keyring com BOM aborta", Some(&com_bom), Some(&v), false),
            ("keyring de 31 bytes, sem arquivo", Some(&curta), None, false),
            ("arquivo não-hex", None, Some("zz"), false),
            ("arquivo de 31 bytes", None, Some(&curta), false),
            ("nada guardado", None, None, false),
        ];
        let mut errados: Vec<String> = Vec::new();
        for (nome, keyring, arquivo, esperado) in casos {
            let out = stored_vault_key_is_usable(keyring, || Ok(arquivo.map(str::to_string)));
            if out != Ok(esperado) {
                errados.push(format!("{nome}: {out:?}, esperado {esperado}"));
            }
        }
        assert!(errados.is_empty(), "{errados:#?}");
    }

    // O arquivo só é lido quando o keyring não decidiu (como o `get_vault_key`, e como o
    // `vault_key_exists` de antes, que com o keyring ok nem resolvia o caminho do arquivo), e o
    // erro de leitura do arquivo (permissão, P102 item 4) continua subindo.
    #[test]
    fn stored_vault_key_is_usable_reads_the_file_only_when_the_keyring_did_not_decide() {
        let v = "ab".repeat(32);
        let leituras = std::cell::Cell::new(0u32);
        let mut errados: Vec<String> = Vec::new();
        // (keyring, o arquivo deve ser lido?)
        for (keyring, lido) in [
            (Some(v.as_str()), false),
            (Some("zz"), false),
            (None, true),
            (Some(""), true),
            (Some("abab"), true),
        ] {
            leituras.set(0);
            let _ = stored_vault_key_is_usable(keyring, || {
                leituras.set(leituras.get() + 1);
                Ok(None)
            });
            if (leituras.get() == 1) != lido {
                errados.push(format!("keyring {keyring:?}: {} leitura(s), esperado lido={lido}", leituras.get()));
            }
        }
        let negado = || Err::<Option<String>, String>("Permission denied (os error 13)".to_string());
        if stored_vault_key_is_usable(None, negado) != Err("Permission denied (os error 13)".to_string()) {
            errados.push("sem keyring, arquivo ilegível: o erro não subiu".to_string());
        }
        if stored_vault_key_is_usable(Some(v.as_str()), negado) != Ok(true) {
            errados.push("keyring válido: o erro do arquivo não devia importar".to_string());
        }
        assert!(errados.is_empty(), "{errados:#?}");
    }

    // P123 (11c): a vault key guardada (keyring ou `vault.key`) também passava pelo `hex::decode`
    // com `e.to_string()`, e o cofre mostrava `Invalid character 'g' at position 5`. O helper
    // devolve texto fixo, sem caractere nem posição. Não-hex é erro; hex de outro tamanho é
    // `None` (quem chama tenta o próximo nível). As 4 chamadas finas (keyring e arquivo reais)
    // não são exercidas aqui: limite 11c2.
    #[test]
    fn vault_key_hex_that_is_not_hex_is_refused_with_the_fixed_text() {
        assert_eq!(INVALID_VAULT_KEY_HEX, "the vault key is not valid hex");
        let longa = "g".repeat(64);
        let valida = "ab".repeat(32);
        let com_espaco = format!(" {valida}");
        let com_quebra = format!("{valida}\n");
        let com_bom = format!("\u{feff}{valida}");
        // "zz": caractere inválido; "abc": tamanho ímpar; "ab cd": espaço DENTRO; "0x00" e
        // "0X00": o prefixo não é aceito na vault key (só na device key, #822); a longa: 32
        // bytes de lixo; e a chave válida com espaço, `\n` ou BOM nas pontas: o helper NÃO
        // apara (quem apara é a chamada do arquivo; a do keyring não, e abortar ali é o
        // comportamento de hoje).
        let mut errados: Vec<String> = Vec::new();
        for ruim in [
            "zz",
            "abc",
            "ab cd",
            "0x00",
            "0X00",
            "é",
            longa.as_str(),
            com_espaco.as_str(),
            com_quebra.as_str(),
            com_bom.as_str(),
        ] {
            let out = decode_vault_key_hex(ruim);
            if out != Err(INVALID_VAULT_KEY_HEX.to_string()) {
                errados.push(format!("{ruim:?} -> {out:?}"));
            }
        }
        assert!(errados.is_empty(), "{errados:#?}");
    }

    // Caracterização (verde de primeira): o que o helper aceita não muda.
    #[test]
    fn vault_key_hex_of_32_bytes_is_the_key_and_any_other_size_is_none() {
        let bytes: Vec<u8> = (0u8..32).collect();
        let mut esperada = [0u8; 32];
        esperada.copy_from_slice(&bytes);
        let mut errados: Vec<String> = Vec::new();
        for (entrada, esperado) in [
            (hex::encode(&bytes), Ok(Some(esperada))),
            (hex::encode_upper(&bytes), Ok(Some(esperada))),
            (hex::encode(&bytes[..31]), Ok(None)),
            ("00".repeat(33), Ok(None)),
            (String::new(), Ok(None)),
        ] {
            let out = decode_vault_key_hex(&entrada);
            if out != esperado {
                errados.push(format!("{entrada:?} -> {out:?}"));
            }
        }
        assert!(errados.is_empty(), "{errados:#?}");
    }

    // P123 (11): o `FromHexError` do `hex` 0.4.3 ecoa `Invalid character 'g' at position 5`,
    // e a UI mostrava isso para uma device key guardada inválida. O texto é fixo (a UI o
    // casa em `deviceKeyError.ts` para abrir o redefinir) e não carrega caractere nem posição.
    // `0xzz` e o tamanho ímpar entram porque o erro do `hex` de cada um é outro.
    // `ac09  74` (2 espaços, tamanho par) prova que só o espaço NAS PONTAS é aparado: o de
    // dentro continua sendo caractere inválido.
    const NOT_HEX_DEVICE_KEYS: [&str; 6] = [
        "zz",
        "abc",
        "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ffgg",
        "0xzz",
        "ac09 74",
        "ac09  74",
    ];

    #[test]
    fn decode_device_key_hex_refuses_a_non_hex_key_with_a_fixed_text() {
        let errados: Vec<String> = NOT_HEX_DEVICE_KEYS
            .iter()
            .filter_map(|bad| {
                let out = decode_device_key_hex(bad);
                (out != Err(INVALID_DEVICE_KEY_HEX.to_string()))
                    .then(|| format!("{bad:?} -> {out:?}"))
            })
            .collect();
        assert!(errados.is_empty(), "{errados:#?}");
    }

    // Auditoria do #813: o keyring devolve o valor SEM `trim` (`config.rs`, `Found`), então uma
    // chave válida com `\n` ou espaço nas pontas virava "não é hex", abria o redefinir e o
    // reset (que apara) recusava por haver chave válida. A leitura apara as pontas.
    #[test]
    fn decode_device_key_hex_ignores_whitespace_around_a_valid_key() {
        let esperado = hex::decode(KNOWN_PRIV_HEX).unwrap();
        let errados: Vec<String> = [
            format!("{KNOWN_PRIV_HEX}\n"),
            format!(" {KNOWN_PRIV_HEX}"),
            format!("\t{KNOWN_PRIV_HEX} \r\n"),
        ]
        .iter()
        .filter_map(|guardada| {
            let out = decode_device_key_hex(guardada);
            (out != Ok(esperado.clone())).then(|| format!("{guardada:?} -> {out:?}"))
        })
        .collect();
        assert!(errados.is_empty(), "{errados:#?}");
    }

    #[test]
    fn device_address_from_priv_hex_accepts_a_valid_key_with_surrounding_whitespace() {
        let errados: Vec<String> = [format!("{KNOWN_PRIV_HEX}\n"), format!("  {KNOWN_PRIV_HEX}")]
            .iter()
            .filter_map(|guardada| {
                let out = device_address_from_priv_hex(guardada);
                (out != Ok(KNOWN_ADDRESS.to_string())).then(|| format!("{guardada:?} -> {out:?}"))
            })
            .collect();
        assert!(errados.is_empty(), "{errados:#?}");
    }

    // A UI abre o redefinir por este texto (`INVALID_DEVICE_KEY` em `deviceKeyError.ts`). Os
    // testes acima comparam com a própria constante, então trocar o texto dela passaria em
    // todos: este prende o literal que a regex do front procura.
    #[test]
    fn the_invalid_device_key_hex_text_is_the_one_the_ui_matches() {
        assert_eq!(INVALID_DEVICE_KEY_HEX, "the device key is not valid hex");
    }

    // P123 11a: uma chave VÁLIDA guardada com `0x`/`0X` ou com BOM (U+FEFF, que o `trim` não
    // tira) travava o app e liberava o reset, que a trocaria. Os mesmos 32 bytes decodificam.
    fn valid_key_in_odd_formats() -> Vec<String> {
        let k = KNOWN_PRIV_HEX;
        vec![
            format!("0x{k}"),
            format!("0X{k}"),
            format!("\u{feff}{k}"),
            format!("\u{feff}0x{k}"),
            format!("\n0x{k}\n"),
            format!("0x{k} "),
            format!(" \u{feff}0X{k}\r\n"),
        ]
    }

    #[test]
    fn decode_device_key_hex_accepts_a_0x_prefix_and_a_bom() {
        let esperado = hex::decode(KNOWN_PRIV_HEX).unwrap();
        let errados: Vec<String> = valid_key_in_odd_formats()
            .iter()
            .filter_map(|guardada| {
                let out = decode_device_key_hex(guardada);
                (out != Ok(esperado.clone())).then(|| format!("{guardada:?} -> {out:?}"))
            })
            .collect();
        assert!(errados.is_empty(), "{errados:#?}");
    }

    // Cada recusa tem um irmão aceito ao lado (o mesmo valor sem o defeito), para provar
    // que o que recusa é o defeito e não o formato.
    #[test]
    fn decode_device_key_hex_still_refuses_what_is_not_a_single_0x_prefix() {
        let k = KNOWN_PRIV_HEX;
        // (`0x` sozinho e tamanho errado com hex válido dão `Ok` aqui: quem recusa é o
        // `signing_key_from_priv_bytes`, não este helper.)
        let recusadas = [
            format!("0x0x{k}"),
            format!("x{k}"),
            format!("0x{}\u{feff}{}", &k[..32], &k[32..]),
            format!("0x{}", &k[..63]),
            format!("0x{} {}", &k[..32], &k[32..]),
        ];
        let errados: Vec<String> = recusadas
            .iter()
            .filter_map(|bad| {
                let out = decode_device_key_hex(bad);
                (out != Err(INVALID_DEVICE_KEY_HEX.to_string()))
                    .then(|| format!("{bad:?} -> {out:?}"))
            })
            .collect();
        assert!(errados.is_empty(), "{errados:#?}");
        assert!(decode_device_key_hex(&format!("0x{k}")).is_ok());
    }

    #[test]
    fn device_address_from_priv_hex_accepts_a_0x_prefix_and_a_bom() {
        let errados: Vec<String> = valid_key_in_odd_formats()
            .iter()
            .filter_map(|guardada| {
                let out = device_address_from_priv_hex(guardada);
                (out != Ok(KNOWN_ADDRESS.to_string())).then(|| format!("{guardada:?} -> {out:?}"))
            })
            .collect();
        assert!(errados.is_empty(), "{errados:#?}");
    }

    // O reset só pode trocar uma chave que o app NÃO lê: `0x`/BOM válidos contam como utilizáveis,
    // em qualquer um dos dois lugares, com o outro cheio de lixo.
    #[test]
    fn reset_plan_refuses_when_a_store_holds_a_valid_key_with_a_0x_prefix_or_a_bom() {
        let bad = "ab".repeat(31);
        let errados: Vec<String> = valid_key_in_odd_formats()
            .iter()
            .flat_map(|odd| {
                let no_keyring = plan_device_key_reset(
                    &config::KeyringRead::Found(odd.clone()),
                    Some(bad.as_str()),
                );
                let no_arquivo = plan_device_key_reset(
                    &config::KeyringRead::Found(bad.clone()),
                    Some(odd.as_str()),
                );
                [("keyring", no_keyring), ("arquivo", no_arquivo)]
                    .into_iter()
                    .filter(|(_, got)| *got != Err(RESET_REFUSED_VALID_KEY.to_string()))
                    .map(|(onde, got)| format!("{onde} {odd:?} -> {got:?}"))
                    .collect::<Vec<_>>()
            })
            .collect();
        assert!(errados.is_empty(), "{errados:#?}");
    }

    // P123 11b: os 4 pontos que leem a device key guardada e a decodificam (derivação legada
    // do vault e os 3 assinadores) tinham o `decode_device_key_hex` provado só por leitura:
    // a M8 da Sessão 231 voltou um deles ao erro cru e nada caiu. Estes testes exercem os
    // MIOLOS, com a chave injetada. Limite: a linha que lê `get_device_key_hex()` e chama o
    // miolo (o chamador fino) continua sem teste, inclusive a ORDEM nos comandos de hash: um
    // comando que lesse `get_device_key_hex()` antes e passasse `move || k` voltaria ao defeito
    // do 1º commit do #830 com o CI verde. Qualquer `fn() -> Result<String, String>`
    // entraria no lugar.
    const KNOWN_VECTOR_SIG: &str = "0xc957aeb33d6e8289d733442cf9b44fbafc6c1c07fbb71eef974c724cc087dea\
e0a4be53c6a97b8f41e53559d6327017adcf62341fc176583751ab61f1020f85\
51c";

    // Leitor injetado no lugar de `get_device_key_hex`: devolve a chave guardada dada.
    fn key_reader(guardada: &str) -> impl FnOnce() -> Result<String, String> + '_ {
        move || Ok(guardada.to_string())
    }

    fn known_vector_hash() -> String {
        format!(
            "0x{}",
            hex::encode(Keccak256::digest(b"truthid-14.9.4-known-signature-vector"))
        )
    }

    // Caracterização (verde de primeira): as saídas com a chave conhecida em hex puro.
    #[test]
    fn device_key_signers_match_the_known_vector_with_the_plain_hex_key() {
        let hash = known_vector_hash();
        let user_op = sign_user_op_hash_with(&hash, key_reader(KNOWN_PRIV_HEX));
        assert_eq!(user_op.as_deref(), Ok(KNOWN_VECTOR_SIG));

        let (r, s, v) = sign_session_hash_with(&hash, key_reader(KNOWN_PRIV_HEX)).unwrap();
        let juntos = format!("{r}{}{v:02x}", s.trim_start_matches("0x"));
        // `v` da sessão é 27/28 (`1b`/`1c`), o mesmo byte que o final da UserOp.
        assert_eq!(juntos, KNOWN_VECTOR_SIG);
    }

    #[test]
    fn device_key_signers_accept_a_0x_prefix_a_bom_and_whitespace_like_the_plain_key() {
        let hash = known_vector_hash();
        let plain_user_op = sign_user_op_hash_with(&hash, key_reader(KNOWN_PRIV_HEX)).unwrap();
        let plain_session = sign_session_hash_with(&hash, key_reader(KNOWN_PRIV_HEX)).unwrap();
        let plain_personal = sign_personal_message_with_key_hex(KNOWN_PRIV_HEX, "mensagem").unwrap();
        let plain_legacy = legacy_vault_key_from_device_priv_hex(KNOWN_PRIV_HEX).unwrap();

        let mut errados: Vec<String> = Vec::new();
        for guardada in valid_key_in_odd_formats() {
            if sign_user_op_hash_with(&hash, key_reader(&guardada)).as_ref() != Ok(&plain_user_op) {
                errados.push(format!("user_op {guardada:?}"));
            }
            if sign_session_hash_with(&hash, key_reader(&guardada)).as_ref() != Ok(&plain_session) {
                errados.push(format!("session {guardada:?}"));
            }
            if sign_personal_message_with_key_hex(&guardada, "mensagem").as_ref()
                != Ok(&plain_personal)
            {
                errados.push(format!("personal {guardada:?}"));
            }
            if legacy_vault_key_from_device_priv_hex(&guardada).as_ref() != Ok(&plain_legacy) {
                errados.push(format!("legacy {guardada:?}"));
            }
        }
        assert!(errados.is_empty(), "{errados:#?}");
    }

    #[test]
    fn device_key_signers_refuse_a_non_hex_key_with_the_fixed_text() {
        let hash = known_vector_hash();
        let esperado = Err(INVALID_DEVICE_KEY_HEX.to_string());
        let mut errados: Vec<String> = Vec::new();
        for ruim in NOT_HEX_DEVICE_KEYS {
            if sign_user_op_hash_with(&hash, key_reader(ruim)) != esperado {
                errados.push(format!("user_op {ruim:?}"));
            }
            if sign_session_hash_with(&hash, key_reader(ruim)).map(|_| ()) != Err(INVALID_DEVICE_KEY_HEX.to_string())
            {
                errados.push(format!("session {ruim:?}"));
            }
            if sign_personal_message_with_key_hex(ruim, "mensagem") != esperado {
                errados.push(format!("personal {ruim:?}"));
            }
            if legacy_vault_key_from_device_priv_hex(ruim) != Err(INVALID_DEVICE_KEY_HEX.to_string())
            {
                errados.push(format!("legacy {ruim:?}"));
            }
        }
        assert!(errados.is_empty(), "{errados:#?}");
    }

    // Os miolos de `personal_sign` e da vault key legada não têm vetor fixo aqui; o oráculo é o
    // núcleo cru (`sign_personal_message_raw` só tem, em `lib.rs`, o teste de tamanho errado; a
    // saída dele é conferida de forma indireta pelos testes de `local_wallet`, e
    // `legacy_vault_key_from_device_priv` tem vetor independente). Sem isto, um miolo que assina
    // OUTRA mensagem (ou a apara), ou deriva de outra chave, passaria: os testes acima só
    // comparam o miolo com ele mesmo. Duas chaves, para um miolo que fixe os bytes não passar.
    #[test]
    fn device_key_personal_and_legacy_miolos_agree_with_their_raw_cores() {
        let outra_chave = "22".repeat(32);
        let mut errados: Vec<String> = Vec::new();
        for chave in [KNOWN_PRIV_HEX, outra_chave.as_str()] {
            let bytes = hex::decode(chave).unwrap();
            for mensagem in ["mensagem", "", "outra mensagem com acentuação", " msg\n"] {
                let miolo = sign_personal_message_with_key_hex(chave, mensagem);
                let cru = sign_personal_message_raw(&bytes, mensagem);
                if miolo != cru || miolo.is_err() {
                    errados.push(format!("personal {chave:?} {mensagem:?}: {miolo:?} != {cru:?}"));
                }
            }
            let miolo = legacy_vault_key_from_device_priv_hex(chave);
            if miolo != legacy_vault_key_from_device_priv(&bytes) || miolo.is_err() {
                errados.push(format!("legacy {chave:?}: {miolo:?}"));
            }
        }
        assert!(errados.is_empty(), "{errados:#?}");
    }

    // O hash é decodificado ANTES de o keyring ser lido, como sempre foi: com hash inválido o
    // leitor nem é chamado (o `get_device_key_hex` real pega o mutex e GERA uma chave se não
    // houver), e o erro é o do hash, mesmo com chave inválida. Auditor do #830: a 1ª versão
    // passava `&get_device_key_hex()?` como argumento e lia o keyring primeiro.
    #[test]
    fn device_key_signers_report_a_bad_hash_before_reading_the_key() {
        let leituras = std::cell::Cell::new(0u32);
        let leitor = |chave: &'static str| {
            let leituras = &leituras;
            move || {
                leituras.set(leituras.get() + 1);
                Ok::<String, String>(chave.to_string())
            }
        };
        let mut errados: Vec<String> = Vec::new();
        for chave in ["zz", KNOWN_PRIV_HEX] {
            let user_op = sign_user_op_hash_with("zz", leitor(chave));
            let session = sign_session_hash_with("zz", leitor(chave)).map(|_| String::new());
            for (nome, out) in [("user_op", user_op), ("session", session)] {
                if !out.as_ref().is_err_and(|e| e.starts_with("invalid hash hex")) {
                    errados.push(format!("{nome} chave={chave:?} -> {out:?}"));
                }
            }
        }
        if leituras.get() != 0 {
            errados.push(format!("o keyring foi lido {} vez(es) com hash inválido", leituras.get()));
        }
        // Controle: com hash válido o leitor é chamado (exatamente uma vez por assinatura).
        let hash = known_vector_hash();
        let _ = sign_user_op_hash_with(&hash, leitor(KNOWN_PRIV_HEX));
        let _ = sign_session_hash_with(&hash, leitor(KNOWN_PRIV_HEX));
        if leituras.get() != 2 {
            errados.push(format!("com hash válido o leitor foi chamado {} vez(es), não 2", leituras.get()));
        }
        assert!(errados.is_empty(), "{errados:#?}");
    }

    #[test]
    fn decode_device_key_hex_decodes_a_valid_key_unchanged() {
        assert_eq!(
            decode_device_key_hex(KNOWN_PRIV_HEX).unwrap(),
            hex::decode(KNOWN_PRIV_HEX).unwrap()
        );
    }

    // O caminho que a tela usa (`device_key_address`): o texto fixo chega até ela.
    #[test]
    fn device_address_from_priv_hex_refuses_a_non_hex_key_with_the_fixed_text() {
        let errados: Vec<String> = NOT_HEX_DEVICE_KEYS
            .iter()
            .filter_map(|bad| {
                let out = device_address_from_priv_hex(bad);
                (out != Err(INVALID_DEVICE_KEY_HEX.to_string()))
                    .then(|| format!("{bad:?} -> {out:?}"))
            })
            .collect();
        assert!(errados.is_empty(), "{errados:#?}");
    }

    // O blob só precisa ser base64 válido: o hex da chave é lido logo depois.
    #[test]
    fn decrypt_bytes_for_device_refuses_a_non_hex_device_key_with_the_fixed_text() {
        let errados: Vec<String> = ["zz", "abc", "0xzz", "0xac09 74"]
            .iter()
            .filter_map(|bad| {
                let out = decrypt_bytes_for_device("AAAA", bad);
                (out != Err(INVALID_DEVICE_KEY_HEX.to_string()))
                    .then(|| format!("{bad:?} -> {out:?}"))
            })
            .collect();
        assert!(errados.is_empty(), "{errados:#?}");
    }

    // P107: `SigningKey::from_bytes(x.into())` panica (generic-array) quando a
    // chave não tem 32 bytes; um `device.key` truncado ou corrompido virava
    // panic em vez de `Err`. Os três testes abaixo chamam as funções que já
    // existiam (`sign_eip191_hash_raw`, `sign_personal_message_raw`,
    // `decrypt_bytes_for_device`), com tamanhos menores (0, 16, 31) e maior
    // (33) que 32. Cada tamanho é conferido e as falhas são coletadas para o
    // fim (não para na primeira). Os vetores de 32 bytes que provam "mesma
    // saída para chave válida" são os que já existem neste módulo:
    // `sign_eip191_hash_raw_matches_known_vector_from_dart_and_viem`,
    // `decrypt_bytes_for_device_round_trips_with_encrypt_bytes_for_device` e
    // `decrypt_bytes_for_device_decrypts_dart_produced_blob`.
    const WRONG_LEN_KEY_SIZES: [usize; 4] = [0, 16, 31, 33];

    // Bytes não nulos e diferentes entre si, para o hex da chave não aparecer
    // por acaso dentro da mensagem de erro.
    fn wrong_len_key(len: usize) -> Vec<u8> {
        (0..len).map(|i| 0xA1u8.wrapping_add(i as u8)).collect()
    }

    // `None` se o resultado é o `Err` esperado (traz `got <len>` e `32`, sem o
    // hex da chave); `Some(motivo)` caso contrário. O hex vazio (chave de 0
    // bytes) está contido em qualquer texto, então não entra na checagem de
    // vazamento.
    fn wrong_len_key_problem(
        len: usize,
        key_hex: &str,
        result: Result<(), String>,
    ) -> Option<String> {
        let err = match result {
            Ok(()) => return Some(format!("{len} bytes: aceitou a chave")),
            Err(err) => err,
        };
        let mut problems = Vec::new();
        if !err.contains(&format!("got {len}")) {
            problems.push("falta `got <len>`");
        }
        if !err.contains("32") {
            problems.push("falta `32`");
        }
        if !key_hex.is_empty() && err.contains(key_hex) {
            problems.push("a mensagem traz o hex da chave");
        }
        if problems.is_empty() {
            None
        } else {
            Some(format!("{len} bytes: {} (erro: {err:?})", problems.join("; ")))
        }
    }

    #[test]
    fn sign_eip191_hash_raw_rejects_wrong_length_key_without_panicking() {
        let falhas: Vec<String> = WRONG_LEN_KEY_SIZES
            .into_iter()
            .filter_map(|len| {
                let key = wrong_len_key(len);
                let result = sign_eip191_hash_raw(&key, &[0u8; 32]).map(|_| ());
                wrong_len_key_problem(len, &hex::encode(&key), result)
            })
            .collect();
        assert!(falhas.is_empty(), "falhas: {falhas:#?}");
    }

    #[test]
    fn sign_personal_message_raw_rejects_wrong_length_key_without_panicking() {
        let falhas: Vec<String> = WRONG_LEN_KEY_SIZES
            .into_iter()
            .filter_map(|len| {
                let key = wrong_len_key(len);
                let result = sign_personal_message_raw(&key, "msg").map(|_| ());
                wrong_len_key_problem(len, &hex::encode(&key), result)
            })
            .collect();
        assert!(falhas.is_empty(), "falhas: {falhas:#?}");
    }

    // O blob tem 70 bytes (>= 33 + 12 + 16), então passa o `blob too short`; o
    // conteúdo é qualquer, porque a checagem da chave vem antes da curva.
    #[test]
    fn decrypt_bytes_for_device_rejects_wrong_length_key_without_panicking() {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        let blob_b64 = STANDARD.encode([0x02u8; 70]);

        let falhas: Vec<String> = WRONG_LEN_KEY_SIZES
            .into_iter()
            .filter_map(|len| {
                let key_hex = hex::encode(wrong_len_key(len));
                let result = decrypt_bytes_for_device(&blob_b64, &key_hex).map(|_| ());
                wrong_len_key_problem(len, &key_hex, result)
            })
            .collect();
        assert!(falhas.is_empty(), "falhas: {falhas:#?}");
    }
}
