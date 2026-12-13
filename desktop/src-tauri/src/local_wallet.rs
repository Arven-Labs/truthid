use k256::ecdsa::{RecoveryId, Signature, SigningKey};
use k256::elliptic_curve::Generate;
use sha3::{Digest, Keccak256};

use crate::wallet_lock::{lock_wallets, WalletGuard};

/// Wallet local embutida (P78, pedaço 1) — permite criar uma identidade
/// TruthID sem Ledger/Trezor/WalletConnect: gera e guarda uma chave
/// secp256k1 só neste device, usada como `owner` da smart account. Espelha
/// a custódia já usada por `get_arweave_wallet`/`get_device_key_hex` em
/// `lib.rs` (keyring do SO com fallback em arquivo `0o600`) e a assinatura
/// já usada por `sign_ledger_transaction`/`sign_ledger_personal_message`
/// (`ledger.rs`), só que a assinatura acontece direto aqui em vez de via
/// HID/USB — não há hardware, a chave privada é local.
pub(crate) const LOCAL_WALLET_ACCOUNT: &str = "local-wallet-private-key";

// O lock das wallets (`crate::wallet_lock`, P117) cobre toda leitura e todo
// "ler, decidir, gravar" da wallet local e da Arweave. Antes só o generate
// tinha um lock próprio (`LOCAL_WALLET_MUTEX`, achado real P84 #6: duplo
// clique gerava duas chaves); as leituras, que migram o arquivo para o keyring
// e o apagam, ficavam de fora.

pub(crate) fn local_wallet_key_path() -> Result<std::path::PathBuf, String> {
    crate::config::truthid_file_path("local_wallet.key")
}

fn local_wallet_backup_confirmed_path() -> Result<std::path::PathBuf, String> {
    crate::config::truthid_file_path("local_wallet_backup_confirmed")
}

/// Lê a chave privada da wallet local (hex) do keyring do SO, com fallback
/// em arquivo — via `config::get_keyring_or_file` (P84 #9: mesma extração
/// usada por `get_arweave_wallet`/`get_app_lock_blob_hex`/`get_device_key_hex`,
/// dedup do padrão keyring→arquivo→trata vazio como ausente, achado real do
/// P71). Diferente da device key (`get_device_key_hex`), NÃO gera uma chave
/// nova automaticamente — essa chave só nasce de uma ação explícita do
/// usuário (`local_wallet_generate`).
pub(crate) fn get_local_wallet_key_hex() -> Result<String, String> {
    read_local_wallet_key()?
        .ok_or_else(|| "nenhuma wallet local encontrada — gere uma primeiro".to_string())
}

/// Lê a wallet local sem confundir "ausente" com "keyring fora" (P117):
/// `Ok(None)` é "o keyring respondeu que não há chave e não há arquivo";
/// `Err` inclui o keyring que não respondeu. Quem decide por "existe ou não"
/// (gerar, importar, exportar) usa esta, não `get_local_wallet_key_hex().is_ok()`.
pub(crate) fn read_local_wallet_key() -> Result<Option<String>, String> {
    let path = local_wallet_key_path()?;
    read_local_wallet_key_at_with(crate::SERVICE, LOCAL_WALLET_ACCOUNT, &path, || {})
}

/// Leitura para quem JÁ segura o lock das wallets (import e export de backup):
/// o `&WalletGuard` é a prova, e o lock não é tomado de novo (o `Mutex` não é
/// reentrante).
pub(crate) fn read_local_wallet_key_guarded(
    guard: &WalletGuard,
) -> Result<Option<String>, String> {
    let path = local_wallet_key_path()?;
    read_local_wallet_key_locked(guard, crate::SERVICE, LOCAL_WALLET_ACCOUNT, &path)
}

pub(crate) fn read_local_wallet_key_locked(
    _guard: &WalletGuard,
    service: &str,
    account: &str,
    path: &std::path::Path,
) -> Result<Option<String>, String> {
    // P123 (13): `get_keyring_or_file` só apara o valor lido do ARQUIVO; o do keyring
    // volta como está, e espaço ou quebra de linha nas pontas viraria `INVALID_KEY_HEX`.
    // Aparar aqui, e não lá, deixa o app lock, a device key e a wallet Arweave como estão.
    crate::config::get_keyring_or_file(service, account, path)
        .map(|stored| stored.map(|hex| { let _ = hex.trim(); hex }))
}

/// Lê com o lock das wallets preso. `after_read` roda depois da leitura e
/// antes de soltar o lock: é a costura que deixa um teste observar o lock por
/// dentro, sem depender de tempo. Em produção é `|| {}`.
fn read_local_wallet_key_at_with(
    service: &str,
    account: &str,
    path: &std::path::Path,
    after_read: impl FnOnce(),
) -> Result<Option<String>, String> {
    let guard = lock_wallets();
    let out = read_local_wallet_key_locked(&guard, service, account, path);
    after_read();
    out
}

/// Erro fixo de uma chave que não é hex: o `hex::decode` ecoa o caractere
/// inválido, e a UI mostraria um pedaço da chave (P117, bj).
pub(crate) const INVALID_KEY_HEX: &str = "the local wallet key is not valid hex";

/// Deriva o endereço Ethereum a partir de uma chave privada hex — mesma
/// lógica já usada em `get_or_create_device_key` (`lib.rs`): keccak256 da
/// chave pública não comprimida (sem o prefixo `0x04`), últimos 20 bytes.
/// Extraída aqui como função pura testável com uma chave conhecida.
pub(crate) fn derive_address(priv_hex: &str) -> Result<String, String> {
    let priv_bytes = hex::decode(priv_hex).map_err(|_| INVALID_KEY_HEX.to_string())?;
    let signing_key = wallet_signing_key(&priv_bytes)?;
    let pub_point = signing_key.verifying_key().to_sec1_point(false);
    let pub_bytes = pub_point.as_bytes();
    let hash = Keccak256::digest(&pub_bytes[1..]);
    Ok(format!("0x{}", hex::encode(&hash[12..])))
}

/// Monta a chave de assinatura da wallet local a partir dos bytes crus.
///
/// Recusa tudo que não tem 32 bytes ANTES do `from_slice`: ele completa com zeros
/// à esquerda uma entrada de 24 a 31 bytes (`MIN_SIZE`), e uma chave truncada no
/// fim viraria OUTRA chave, com outro endereço, sem erro (P123, item 2). O texto é
/// fixo e só traz o tamanho. Não é o da chave do device (`signing_key_from_priv_bytes`,
/// `lib.rs`), que a UI casa para abrir o botão de redefinir (`deviceKeyError.ts`).
fn wallet_signing_key(priv_bytes: &[u8]) -> Result<SigningKey, String> {
    if priv_bytes.len() != 32 {
        return Err(format!(
            "the local wallet key must be 32 bytes, got {}",
            priv_bytes.len()
        ));
    }
    SigningKey::from_slice(priv_bytes).map_err(|e| e.to_string())
}

/// Prefixa e hasheia uma mensagem no formato EIP-191 `personal_sign`
/// (`keccak256("\x19Ethereum Signed Message:\n{len}" + message)`) — mesma
/// fórmula de `sign_eip191_hash_raw`/`sign_personal_message_raw` em
/// `lib.rs`, mas recebendo bytes crus já decodificados de hex em vez de uma
/// `&str` UTF-8: o `personal_sign` do provider EIP-1193 recebe a mensagem
/// já em hex vinda da viem, seja o hash de 32 bytes do consentimento de
/// `createIdentity` ou a string `VAULT_KEY_MESSAGE` (que a viem também
/// hex-codifica antes de chamar `personal_sign` quando `message` é passado
/// como string simples).
fn eip191_digest(message: &[u8]) -> [u8; 32] {
    let prefix = format!("\x19Ethereum Signed Message:\n{}", message.len());
    let mut prefixed = Vec::with_capacity(prefix.len() + message.len());
    prefixed.extend_from_slice(prefix.as_bytes());
    prefixed.extend_from_slice(message);
    Keccak256::digest(&prefixed).into()
}

fn sign_digest_recoverable(
    priv_bytes: &[u8],
    digest: &[u8; 32],
) -> Result<(Signature, RecoveryId), String> {
    let signing_key = wallet_signing_key(priv_bytes)?;
    Ok(signing_key.sign_prehash_recoverable(digest))
}

fn hex_bytes(s: &str) -> Result<Vec<u8>, String> {
    hex::decode(s.trim_start_matches("0x")).map_err(|e| e.to_string())
}

fn format_combined_signature(signature: Signature, recovery_id: RecoveryId) -> String {
    let v = recovery_id.to_byte() + 27u8;
    format!("0x{}{:02x}", hex::encode(signature.to_bytes()), v)
}

/// Assina `digest` com a chave guardada (hex) e devolve a assinatura combinada.
///
/// A chave é decodificada aqui, e não por `hex_bytes`, para o erro ser o texto fixo
/// `INVALID_KEY_HEX`: o `Display` do `FromHexError` traz o caractere inválido e a
/// posição, e isso não pode chegar à tela (P123, item 10). Mantém o `trim` do `0x`
/// que `hex_bytes` sempre fez, para trocar o texto não mudar quem assina.
fn sign_with_key_hex(key_hex: &str, digest: &[u8; 32]) -> Result<String, String> {
    let priv_bytes =
        hex::decode(key_hex.trim_start_matches("0x")).map_err(|_| INVALID_KEY_HEX.to_string())?;
    let (signature, recovery_id) = sign_digest_recoverable(&priv_bytes, digest)?;
    Ok(format_combined_signature(signature, recovery_id))
}

/// Hash que se assina de uma transação já serializada em RLP: `keccak256` cru, SEM o
/// prefixo EIP-191 (esse é só do `personal_sign`; com ele a assinatura não valeria
/// on-chain).
fn transaction_digest(unsigned_tx: &[u8]) -> [u8; 32] {
    Keccak256::digest(unsigned_tx).into()
}

/// Miolo de `sign_local_wallet_transaction` com a chave injetada, para os testes não
/// dependerem do keyring global. O `hex_bytes` fica em `sign_local_wallet_transaction_with`,
/// antes de ler a chave (a ordem dos erros não muda).
fn sign_transaction_with_key_hex(key_hex: &str, unsigned_tx: &[u8]) -> Result<String, String> {
    sign_with_key_hex(key_hex, &transaction_digest(unsigned_tx))
}

/// Miolo de `sign_local_wallet_personal_message`, com a chave injetada.
fn sign_personal_message_with_key_hex(key_hex: &str, message: &[u8]) -> Result<String, String> {
    sign_with_key_hex(key_hex, &eip191_digest(message))
}

/// Gera uma chave secp256k1 nova, salva na custódia local e retorna o
/// endereço Ethereum derivado. Erro se já existir uma wallet local — gerar
/// de novo sobrescreveria silenciosamente uma identidade já controlada por
/// essa chave (mesma classe do bug generate→overwrite documentado pra
/// wallet Arweave, P70/P71).
#[tauri::command]
pub fn local_wallet_generate() -> Result<String, String> {
    let path = local_wallet_key_path()?;
    local_wallet_generate_at(crate::SERVICE, LOCAL_WALLET_ACCOUNT, &path)
}

/// Núcleo de `local_wallet_generate` com serviço, conta e caminho injetados,
/// para os testes não tocarem o keyring real nem `~/.truthid`.
fn local_wallet_generate_at(
    service: &str,
    account: &str,
    path: &std::path::Path,
) -> Result<String, String> {
    local_wallet_generate_at_with(service, account, path, || {})
}

/// Miolo de `local_wallet_generate_at`. `after_read` roda depois que a leitura
/// disse "sem chave" e a chave nova foi gerada, imediatamente antes da
/// gravação, ainda com o lock preso: costura para um teste observá-lo. Em
/// produção é `|| {}`.
fn local_wallet_generate_at_with(
    service: &str,
    account: &str,
    path: &std::path::Path,
    after_read: impl FnOnce(),
) -> Result<String, String> {
    let guard = lock_wallets();
    // P117: `?` e não `.ok()`: com o keyring fora a chave pode existir, e gerar
    // outra a esconderia.
    if read_local_wallet_key_locked(&guard, service, account, path)?.is_some() {
        return Err("já existe uma wallet local neste device".to_string());
    }
    let signing_key = SigningKey::generate();
    let priv_hex = hex::encode(signing_key.to_bytes());
    let address = derive_address(&priv_hex)?;
    // O gancho fica colado na gravação: soltar o lock em qualquer ponto entre a
    // leitura e aqui seria visto.
    after_read();
    crate::config::set_keyring_or_file(service, account, path, &priv_hex)?;
    Ok(address)
}

/// Gera a wallet local em arquivo (0600), por escolha explícita da pessoa,
/// quando o keyring não responde e não existe nenhum arquivo (P117, item 7).
/// Grava DIRETO em arquivo, sem `set_keyring_or_file` (que tentaria o keyring
/// antes: num keyring só bloqueado ele poderia aceitar e trocar a chave dona da
/// conta sem a pessoa ter escolhido o arquivo).
#[tauri::command]
pub fn local_wallet_create_in_file() -> Result<String, String> {
    let path = local_wallet_key_path()?;
    local_wallet_create_in_file_at_with(crate::SERVICE, LOCAL_WALLET_ACCOUNT, &path, || {})
}

/// Miolo de `local_wallet_create_in_file`. Segura o lock das wallets da decisão
/// à gravação. `after_read` roda depois da decisão e da geração, colado na
/// gravação, com o lock preso: costura de teste; em produção é `|| {}`.
fn local_wallet_create_in_file_at_with(
    service: &str,
    account: &str,
    path: &std::path::Path,
    after_read: impl FnOnce(),
) -> Result<String, String> {
    let _guard = lock_wallets();
    crate::config::check_create_in_file(service, account, path)?;
    let signing_key = SigningKey::generate();
    let priv_hex = hex::encode(signing_key.to_bytes());
    let address = derive_address(&priv_hex)?;
    after_read();
    crate::config::create_secret_file_new(path, priv_hex.as_bytes())?;
    Ok(address)
}

#[tauri::command]
pub fn local_wallet_exists() -> Result<bool, String> {
    Ok(get_local_wallet_key_hex().is_ok())
}

#[tauri::command]
pub fn local_wallet_address() -> Result<String, String> {
    derive_address(&get_local_wallet_key_hex()?)
}

/// Assina o hash cru de uma transação (já serializada em RLP pelo lado TS
/// via `serializeTransaction` da viem) com a chave privada local — SEM
/// prefixo EIP-191, é o mesmo hash que qualquer transação EIP-1559 já usa.
/// Retorna a assinatura combinada `"0x"+r+s+v(27/28)`, mesmo formato que
/// `sign_ledger_transaction`/`sign_trezor_transaction` já devolvem — o lado
/// TS reaproveita o mesmo parser sem mudança.
#[tauri::command]
pub fn sign_local_wallet_transaction(unsigned_tx_hex: String) -> Result<String, String> {
    sign_local_wallet_transaction_with(&unsigned_tx_hex, get_local_wallet_key_hex)
}

/// Miolo de `sign_local_wallet_transaction` com o leitor da chave injetado, para os
/// testes provarem a fiação (qual miolo, e a ordem: o hex da entrada é decodificado ANTES
/// de ler a chave) sem o keyring global. Em produção o leitor é `get_local_wallet_key_hex`.
fn sign_local_wallet_transaction_with(
    unsigned_tx_hex: &str,
    read_key: impl FnOnce() -> Result<String, String>,
) -> Result<String, String> {
    let unsigned_tx = hex_bytes(unsigned_tx_hex)?;
    sign_transaction_with_key_hex(&read_key()?, &unsigned_tx)
}

/// Assina uma mensagem via `personal_sign` (EIP-191) com a chave privada
/// local — usado pelo consentimento de `createIdentity` e pela derivação da
/// vault key (`VAULT_KEY_MESSAGE`).
#[tauri::command]
pub fn sign_local_wallet_personal_message(message_hex: String) -> Result<String, String> {
    sign_local_wallet_personal_message_with(&message_hex, get_local_wallet_key_hex)
}

/// Miolo de `sign_local_wallet_personal_message`, com o leitor da chave injetado
/// (mesmo motivo de `sign_local_wallet_transaction_with`).
fn sign_local_wallet_personal_message_with(
    message_hex: &str,
    read_key: impl FnOnce() -> Result<String, String>,
) -> Result<String, String> {
    let message = hex_bytes(message_hex)?;
    sign_personal_message_with_key_hex(&read_key()?, &message)
}

/// Se o backup do vault já foi exportado (ou restaurado de um backup
/// existente) desde que a wallet local foi criada — usado pelo gate
/// bloqueante em `App.tsx` (`useLocalWalletBackupGate`).
#[tauri::command]
pub fn local_wallet_backup_confirmed() -> Result<bool, String> {
    Ok(local_wallet_backup_confirmed_path()?.exists())
}

#[tauri::command]
pub fn confirm_local_wallet_backup() -> Result<(), String> {
    let path = local_wallet_backup_confirmed_path()?;
    crate::config::write_file(&path, b"confirmed")
}

/// Marca o backup como confirmado sem passar pelo comando Tauri — chamado
/// internamente pelo restore de backup (`import_backup_value`, `lib.rs`, que o
/// recebe por argumento) quando a chave da wallet local é restaurada: importar um backup já prova que
/// existe cópia em outro lugar, não faz sentido reexibir o gate depois de
/// uma restauração.
pub(crate) fn mark_backup_confirmed() -> Result<(), String> {
    confirm_local_wallet_backup()
}

#[cfg(test)]
mod tests {
    use super::*;

    // Chave #0 padrão do Anvil/Hardhat (pública, sem fundos reais) — mesmo
    // vetor já usado em `lib.rs::sign_eip191_hash_raw_matches_known_vector_from_dart_and_viem`,
    // pra manter consistência entre os testes do projeto.
    const KNOWN_PRIV_HEX: &str = "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
    const KNOWN_ADDRESS: &str = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";

    use crate::config::{test_keyring::Sandbox, KeyringRead};

    // P117: com o keyring fora e sem arquivo, a chave existente pode estar
    // dentro dele. Gerar outra a esconderia (e a gravaria em texto plano).
    #[test]
    fn local_wallet_generate_at_refuses_when_keyring_is_unavailable_and_there_is_no_file() {
        let sb = Sandbox::new("lw-down", KeyringRead::Unavailable);
        let out = local_wallet_generate_at(&sb.service, LOCAL_WALLET_ACCOUNT, &sb.path());
        assert!(
            out.as_ref().is_err_and(|e| e.contains("keyring unavailable")),
            "esperava Err com 'keyring unavailable', veio {out:?}"
        );
        assert!(!sb.path().exists(), "gravou local_wallet.key");
    }

    #[test]
    fn local_wallet_generate_at_refuses_when_a_wallet_already_exists() {
        // `Unavailable` com arquivo: lê o arquivo e não tenta migrar para o
        // keyring (numa máquina com keyring, `Absent` migraria e apagaria o
        // arquivo, e a asserção final quebraria).
        let sb = Sandbox::new("lw-exists", KeyringRead::Unavailable);
        std::fs::write(sb.path(), KNOWN_PRIV_HEX).unwrap();
        let out = local_wallet_generate_at(&sb.service, LOCAL_WALLET_ACCOUNT, &sb.path());
        assert_eq!(out, Err("já existe uma wallet local neste device".to_string()));
        assert_eq!(std::fs::read_to_string(sb.path()).unwrap(), KNOWN_PRIV_HEX);
    }

    // Controle: keyring que respondeu "sem entrada" e sem arquivo é o primeiro
    // uso, e gerar continua valendo.
    #[test]
    fn local_wallet_generate_at_generates_when_keyring_says_no_entry() {
        let sb = Sandbox::new("lw-absent", KeyringRead::Absent);
        let out = local_wallet_generate_at(&sb.service, LOCAL_WALLET_ACCOUNT, &sb.path());
        assert!(
            out.as_ref().is_ok_and(|a| a.starts_with("0x")),
            "esperava um endereço, veio {out:?}"
        );
    }

    // P117, item 7: criar a wallet local em arquivo, por escolha da pessoa,
    // quando o keyring não responde. O keyring é forçado pelo `Sandbox`.
    #[test]
    fn create_in_file_writes_a_valid_key_file_when_the_keyring_did_not_respond() {
        let sb = Sandbox::new("lw-cif-ok", KeyringRead::Unavailable);

        let out = local_wallet_create_in_file_at_with(
            &sb.service,
            LOCAL_WALLET_ACCOUNT,
            &sb.path(),
            || {},
        );

        assert!(out.is_ok(), "esperava Ok, veio {out:?}");
        let written = std::fs::read_to_string(sb.path()).unwrap_or_default();
        assert_eq!(written.trim().len(), 64, "o arquivo tem de ter a chave em hex");
        assert_eq!(
            derive_address(written.trim()),
            out,
            "o endereço devolvido tem de ser o da chave gravada"
        );
    }

    #[cfg(unix)]
    #[test]
    fn create_in_file_writes_the_key_with_0600_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let sb = Sandbox::new("lw-cif-0600", KeyringRead::Unavailable);

        let out = local_wallet_create_in_file_at_with(
            &sb.service,
            LOCAL_WALLET_ACCOUNT,
            &sb.path(),
            || {},
        );

        assert!(out.is_ok(), "esperava Ok, veio {out:?}");
        let mode = std::fs::metadata(sb.path()).map(|m| m.permissions().mode() & 0o777);
        assert_eq!(mode.ok(), Some(0o600));
    }

    // Depois de criada, a chave volta pela leitura normal enquanto o keyring
    // segue fora, e é a do endereço devolvido.
    #[test]
    fn create_in_file_key_is_read_back_while_the_keyring_is_still_down() {
        let sb = Sandbox::new("lw-cif-readback", KeyringRead::Unavailable);

        let created = local_wallet_create_in_file_at_with(
            &sb.service,
            LOCAL_WALLET_ACCOUNT,
            &sb.path(),
            || {},
        );
        assert!(created.is_ok(), "esperava Ok, veio {created:?}");

        let read = read_local_wallet_key_at_with(
            &sb.service,
            LOCAL_WALLET_ACCOUNT,
            &sb.path(),
            || {},
        );
        let read_address = read
            .and_then(|hex| hex.map(|h| derive_address(&h)).transpose())
            .ok()
            .flatten();
        assert_eq!(created.ok(), read_address);
    }

    // Recusas, uma por caso, com o valor mais próximo do permitido que viola UMA
    // regra; o `assert` fica dentro do laço e acumula os casos que falham, e o
    // texto da recusa é conferido (um caso que cai por outro motivo não prova a
    // regra que parece provar).
    #[test]
    fn create_in_file_refuses_everything_but_an_unresponsive_keyring_without_any_key_file() {
        use crate::config::{CREATE_IN_FILE_REFUSED_FILE_EXISTS, CREATE_IN_FILE_REFUSED_KEYRING_RESPONDED};
        let invalid_short = "ab".repeat(16);
        let invalid_not_hex = "zz".repeat(32);
        let cases: [(&str, KeyringRead, Option<&str>, &str); 7] = [
            (
                "keyring Absent e arquivo válido (a ordem das recusas)",
                KeyringRead::Absent,
                Some(KNOWN_PRIV_HEX),
                CREATE_IN_FILE_REFUSED_KEYRING_RESPONDED,
            ),
            (
                "keyring Absent, sem arquivo",
                KeyringRead::Absent,
                None,
                CREATE_IN_FILE_REFUSED_KEYRING_RESPONDED,
            ),
            (
                "keyring Found, sem arquivo",
                KeyringRead::Found(KNOWN_PRIV_HEX.to_string()),
                None,
                CREATE_IN_FILE_REFUSED_KEYRING_RESPONDED,
            ),
            (
                "keyring fora, arquivo válido",
                KeyringRead::Unavailable,
                Some(KNOWN_PRIV_HEX),
                CREATE_IN_FILE_REFUSED_FILE_EXISTS,
            ),
            (
                "keyring fora, arquivo curto",
                KeyringRead::Unavailable,
                Some(invalid_short.as_str()),
                CREATE_IN_FILE_REFUSED_FILE_EXISTS,
            ),
            (
                "keyring fora, arquivo não hex",
                KeyringRead::Unavailable,
                Some(invalid_not_hex.as_str()),
                CREATE_IN_FILE_REFUSED_FILE_EXISTS,
            ),
            (
                "keyring fora, arquivo vazio",
                KeyringRead::Unavailable,
                Some(""),
                CREATE_IN_FILE_REFUSED_FILE_EXISTS,
            ),
        ];
        let mut wrong = Vec::new();
        for (name, keyring, file, expected) in cases {
            let sb = Sandbox::new("lw-cif-refuse", keyring);
            if let Some(content) = file {
                std::fs::write(sb.path(), content).unwrap();
            }

            let out = local_wallet_create_in_file_at_with(
                &sb.service,
                LOCAL_WALLET_ACCOUNT,
                &sb.path(),
                || {},
            );

            let after = std::fs::read_to_string(sb.path()).ok();
            if out != Err(expected.to_string()) || after.as_deref() != file {
                wrong.push(format!("{name}: {out:?}, arquivo depois: {after:?}"));
            }
        }
        assert!(wrong.is_empty(), "casos errados: {wrong:#?}");
    }

    // Outro processo (o lock é só do processo) cria o arquivo depois da decisão
    // e antes da gravação: a chave dele sobrevive e o comando recusa.
    #[test]
    fn create_in_file_does_not_replace_a_key_file_created_after_the_decision() {
        use crate::config::CREATE_IN_FILE_REFUSED_FILE_EXISTS;
        let sb = Sandbox::new("lw-cif-race", KeyringRead::Unavailable);
        let path = sb.path();

        let out = local_wallet_create_in_file_at_with(
            &sb.service,
            LOCAL_WALLET_ACCOUNT,
            &path,
            || std::fs::write(&path, KNOWN_PRIV_HEX).unwrap(),
        );

        assert_eq!(out, Err(CREATE_IN_FILE_REFUSED_FILE_EXISTS.to_string()));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), KNOWN_PRIV_HEX);
    }

    // Auditoria do #197 (B2): um link simbólico pendente no caminho conta como
    // arquivo existente (o `hard_link` o recusa e `exists` o daria como livre):
    // a recusa tem o texto fixo e o link fica.
    #[cfg(unix)]
    #[test]
    fn create_in_file_refuses_a_dangling_symlink_with_the_fixed_text_and_keeps_it() {
        use crate::config::CREATE_IN_FILE_REFUSED_FILE_EXISTS;
        let sb = Sandbox::new("lw-cif-symlink", KeyringRead::Unavailable);
        let target = sb.path().with_file_name("nowhere");
        std::os::unix::fs::symlink(&target, sb.path()).unwrap();

        let out = local_wallet_create_in_file_at_with(
            &sb.service,
            LOCAL_WALLET_ACCOUNT,
            &sb.path(),
            || {},
        );

        assert_eq!(out, Err(CREATE_IN_FILE_REFUSED_FILE_EXISTS.to_string()));
        assert!(
            std::fs::symlink_metadata(sb.path()).unwrap().file_type().is_symlink(),
            "o link simbólico foi substituído"
        );
        assert!(!target.exists(), "o alvo do link foi criado");
    }

    // Lição do #177: o lock é da wallet do começo ao fim, conferido por "esta
    // thread segura o guard?" (não por `try_lock`). `observed` começa `None`.
    #[test]
    fn create_in_file_holds_the_wallet_lock_between_the_decision_and_the_write() {
        let sb = Sandbox::new("lw-cif-lock", KeyringRead::Unavailable);
        let mut observed = None;

        let out = local_wallet_create_in_file_at_with(
            &sb.service,
            LOCAL_WALLET_ACCOUNT,
            &sb.path(),
            || observed = Some(crate::wallet_lock::held_by_this_thread()),
        );

        assert_eq!(
            observed,
            Some(true),
            "o gancho não rodou, ou esta thread já tinha soltado o lock das wallets"
        );
        assert!(out.is_ok(), "esperava Ok, veio {out:?}");
    }

    // P117: o lock das wallets (`wallet_lock`) tem de estar preso durante a
    // leitura, porque `get_keyring_or_file` migra o arquivo e o apaga. O gancho
    // roda ainda com o lock preso; `observed` começa `None`, então o teste
    // falha se o gancho não rodar.
    #[test]
    fn read_local_wallet_key_holds_the_wallet_lock_during_the_read() {
        let sb = Sandbox::new("lw-lock-read", KeyringRead::Absent);
        let mut observed = None;
        let out = read_local_wallet_key_at_with(
            &sb.service,
            LOCAL_WALLET_ACCOUNT,
            &sb.path(),
            || observed = Some(crate::wallet_lock::held_by_this_thread()),
        );
        assert_eq!(
            observed,
            Some(true),
            "o `after_read` não rodou, ou o lock das wallets não estava preso"
        );
        assert_eq!(out, Ok(None));
    }

    // O lock vale do "ler" ao "gravar": entre os dois, uma leitura que migra
    // não pode apagar o arquivo nem outra chamada gerar uma chave diferente.
    #[test]
    fn local_wallet_generate_holds_the_wallet_lock_between_the_read_and_the_write() {
        let sb = Sandbox::new("lw-lock-gen", KeyringRead::Absent);
        let mut observed = None;
        let out = local_wallet_generate_at_with(
            &sb.service,
            LOCAL_WALLET_ACCOUNT,
            &sb.path(),
            || observed = Some(crate::wallet_lock::held_by_this_thread()),
        );
        assert_eq!(
            observed,
            Some(true),
            "o `after_read` não rodou, ou o lock das wallets não estava preso"
        );
        assert!(out.is_ok(), "{out:?}");
    }

    // P123 (13): `get_keyring_or_file` devolve o valor do keyring sem `trim` (só o
    // arquivo é aparado), então uma chave guardada com espaço ou quebra de linha nas
    // pontas chegava intacta ao `hex::decode`. A leitura da wallet local apara.
    #[test]
    fn read_local_wallet_key_trims_the_value_the_keyring_returns() {
        let guardados = [
            format!("{KNOWN_PRIV_HEX}\n"),
            format!("{KNOWN_PRIV_HEX}\r\n"),
            format!(" {KNOWN_PRIV_HEX}"),
            format!("\t{KNOWN_PRIV_HEX} \n"),
        ];
        let mut errados = Vec::new();
        for (i, guardado) in guardados.iter().enumerate() {
            let sb = Sandbox::new(&format!("lw-trim-{i}"), KeyringRead::Found(guardado.clone()));
            let out =
                read_local_wallet_key_at_with(&sb.service, LOCAL_WALLET_ACCOUNT, &sb.path(), || {});
            if out != Ok(Some(KNOWN_PRIV_HEX.to_string())) {
                errados.push(format!("{guardado:?} -> {out:?}"));
            }
        }
        assert!(errados.is_empty(), "{errados:#?}");
    }

    // O sintoma de verdade: a chave com `\n` no fim derivava `INVALID_KEY_HEX` e a
    // tela da chave inválida abria para uma chave que tem todos os bytes.
    #[test]
    fn a_keyring_key_with_a_trailing_newline_still_derives_its_address() {
        let sb = Sandbox::new(
            "lw-trim-derive",
            KeyringRead::Found(format!("{KNOWN_PRIV_HEX}\n")),
        );
        let lida = read_local_wallet_key_at_with(&sb.service, LOCAL_WALLET_ACCOUNT, &sb.path(), || {})
            .unwrap()
            .expect("o keyring tem a chave");
        assert_eq!(derive_address(&lida), Ok(KNOWN_ADDRESS.to_string()));
    }

    // Caracterização (verde de primeira): a chave limpa passa igual, e um valor em
    // branco no keyring continua contando como ausente (`config.rs`, `trim().is_empty()`).
    #[test]
    fn read_local_wallet_key_keeps_a_clean_key_and_treats_a_blank_keyring_as_absent() {
        let limpa = Sandbox::new("lw-trim-clean", KeyringRead::Found(KNOWN_PRIV_HEX.into()));
        let out =
            read_local_wallet_key_at_with(&limpa.service, LOCAL_WALLET_ACCOUNT, &limpa.path(), || {});
        assert_eq!(out, Ok(Some(KNOWN_PRIV_HEX.to_string())));

        let branco = Sandbox::new("lw-trim-blank", KeyringRead::Found("  \n".into()));
        let out =
            read_local_wallet_key_at_with(&branco.service, LOCAL_WALLET_ACCOUNT, &branco.path(), || {});
        assert_eq!(out, Ok(None));
    }

    #[test]
    fn derive_address_matches_known_vector() {
        assert_eq!(derive_address(KNOWN_PRIV_HEX).unwrap(), KNOWN_ADDRESS);
    }

    #[test]
    fn derive_address_rejects_invalid_hex() {
        assert!(derive_address("not_hex").is_err());
    }

    // P117 (bj): o erro do `hex::decode` ecoa o caractere inválido ("Invalid
    // character 'Q' at position 3") e a UI o mostra: um pedaço da chave não deve
    // aparecer. O texto é fixo. Dois casos: caractere fora do alfabeto e tamanho
    // ímpar (que também não ecoa nada, mas tem de dar o mesmo texto).
    #[test]
    fn derive_address_hex_error_does_not_echo_the_key() {
        let mut wrong = Vec::new();
        for bad in ["11Q1", "111"] {
            let out = derive_address(bad);
            if out != Err(INVALID_KEY_HEX.to_string()) {
                wrong.push(format!("{bad}: {out:?}"));
            }
        }
        assert!(wrong.is_empty(), "casos errados: {wrong:#?}");
    }

    // P84 #7: antes disso, uma chave hex válida mas de tamanho errado
    // panicava (`GenericArray`'s `.into()` fazia `assert_eq!` no tamanho)
    // em vez de retornar `Err`. 16 bytes e 40 bytes ficam fora do intervalo
    // 24..32 que `from_slice` aceita com zero-padding, então já eram recusados
    // por ele; de 24 a 31 só a guarda de `wallet_signing_key` recusa (P123 item
    // 2, `derive_address_rejects_keys_that_from_slice_would_zero_pad`).
    // Construído por repetição pra não depender de contar caracteres hex à mão.
    #[test]
    fn derive_address_rejects_wrong_length_key() {
        let too_short = "11".repeat(16); // 16 bytes
        assert!(derive_address(&too_short).is_err());

        let too_long = format!("{KNOWN_PRIV_HEX}{}", "11".repeat(8)); // 32+8=40 bytes
        assert!(derive_address(&too_long).is_err());
    }

    // Cross-checa `eip191_digest`+`sign_digest_recoverable` (opera sobre
    // bytes crus) contra `crate::sign_personal_message_raw` (já validada em
    // `lib.rs` contra vetores reais do Dart/viem, opera sobre `&str` UTF-8)
    // — pro mesmo texto, os dois caminhos precisam produzir exatamente a
    // mesma assinatura combinada, já que "TruthID Vault Key v1" como string
    // e seus bytes UTF-8 crus representam a mesma mensagem.
    #[test]
    fn eip191_digest_matches_sign_personal_message_raw_for_same_text() {
        let priv_bytes = hex::decode(KNOWN_PRIV_HEX).unwrap();
        let message = "TruthID Vault Key v1";

        let expected = crate::sign_personal_message_raw(&priv_bytes, message).unwrap();

        let digest = eip191_digest(message.as_bytes());
        let (signature, recovery_id) = sign_digest_recoverable(&priv_bytes, &digest).unwrap();
        let actual = format_combined_signature(signature, recovery_id);

        assert_eq!(actual, expected);
    }

    // P84 #7: mesmo cuidado de `derive_address_rejects_wrong_length_key`,
    // agora pro outro call-site de `SigningKey::from_slice`.
    #[test]
    fn sign_digest_recoverable_rejects_wrong_length_key() {
        let priv_bytes = hex::decode(KNOWN_PRIV_HEX).unwrap();
        let digest = eip191_digest(b"wrong length key check");

        assert!(sign_digest_recoverable(&priv_bytes[..16], &digest).is_err());
    }

    // P123 (2): `from_slice` (0.14) completa com zeros à esquerda uma chave de 24 a
    // 31 bytes (`MIN_SIZE = 24`), então um arquivo truncado no fim virava OUTRA chave,
    // com outro endereço, sem erro. `0x11` repetido é escalar válido em qualquer
    // tamanho: só a guarda de tamanho pode recusar. 33 é o vizinho de cima (o
    // `from_slice` o recusa, mas com outro texto). O texto esperado é escrito aqui,
    // não lido do código: é ele que a UI não pode confundir com o da chave do device.
    const WRONG_SIZES: [usize; 9] = [24, 25, 26, 27, 28, 29, 30, 31, 33];

    fn wrong_size_text(n: usize) -> String {
        format!("the local wallet key must be 32 bytes, got {n}")
    }

    #[test]
    fn derive_address_rejects_keys_that_from_slice_would_zero_pad() {
        let wrong: Vec<String> = WRONG_SIZES
            .iter()
            .filter_map(|&n| {
                let out = derive_address(&"11".repeat(n));
                (out != Err(wrong_size_text(n))).then(|| format!("{n} bytes: {out:?}"))
            })
            .collect();
        assert!(wrong.is_empty(), "casos errados: {wrong:#?}");
    }

    #[test]
    fn sign_digest_recoverable_rejects_keys_that_from_slice_would_zero_pad() {
        let digest = eip191_digest(b"zero padded key check");
        let wrong: Vec<String> = WRONG_SIZES
            .iter()
            .filter_map(
                |&n| match sign_digest_recoverable(&vec![0x11u8; n], &digest) {
                    Err(e) if e == wrong_size_text(n) => None,
                    Err(e) => Some(format!("{n} bytes: erro diferente: {e}")),
                    Ok(_) => Some(format!("{n} bytes: aceitou")),
                },
            )
            .collect();
        assert!(wrong.is_empty(), "casos errados: {wrong:#?}");
    }

    // O texto é fixo e só traz o tamanho: sem bytes da chave e sem o texto da
    // chave do device, que a UI casa para abrir o botão de redefinir
    // (`deviceKeyError.ts`, `INVALID_DEVICE_KEY`). Os tamanhos incluem os que o
    // `from_slice` já recusava (16 e 40), porque a guarda vem antes dele.
    #[test]
    fn wallet_key_size_error_is_fixed_and_not_the_device_key_text() {
        let digest = eip191_digest(b"size error text check");
        let mut wrong: Vec<String> = Vec::new();
        for n in [16usize, 24, 31, 33, 40] {
            let errors = [
                ("derive_address", derive_address(&"7e".repeat(n)).err()),
                (
                    "sign_digest_recoverable",
                    sign_digest_recoverable(&vec![0x7eu8; n], &digest).err(),
                ),
            ];
            for (name, err) in errors {
                let Some(err) = err else {
                    wrong.push(format!("{name} {n} bytes: aceitou"));
                    continue;
                };
                if err != wrong_size_text(n) {
                    wrong.push(format!("{name} {n} bytes: texto {err:?}"));
                }
                if err.contains("device key must be 32 bytes") || err.contains("7e") {
                    wrong.push(format!(
                        "{name} {n} bytes: texto da UI do device ou eco: {err:?}"
                    ));
                }
            }
        }
        assert!(wrong.is_empty(), "casos errados: {wrong:#?}");
    }

    // P123 (10): `hex_bytes` devolvia `e.to_string()` do `FromHexError`, que no `hex`
    // 0.4.3 é `Invalid character 'Q' at position 2`: uma chave guardada inválida vazava
    // o caractere e a posição ao assinar. O texto tem de ser o fixo de `derive_address`.
    // O texto esperado é o da constante: a igualdade exata é o que esconde o eco.
    #[test]
    fn sign_with_key_hex_hides_the_invalid_key_character() {
        let digest = eip191_digest(b"invalid key text check");
        let cases = [
            "11Q1".to_string(),
            "111".to_string(),
            "zz".repeat(32),
            format!("0x{}", "zz".repeat(32)),
        ];
        let wrong: Vec<String> = cases
            .iter()
            .filter_map(|key| {
                let out = sign_with_key_hex(key, &digest);
                (out != Err(INVALID_KEY_HEX.to_string())).then(|| format!("{key:?}: {out:?}"))
            })
            .collect();
        assert!(wrong.is_empty(), "casos errados: {wrong:#?}");
    }

    // Caracterização (verde de primeira): a chave de teste conhecida assina igual à
    // `crate::sign_personal_message_raw` (`lib.rs`, validada contra vetores do Dart/viem),
    // uma implementação independente: comparar com a própria função não provaria nada.
    #[test]
    fn sign_with_key_hex_matches_sign_personal_message_raw_for_a_valid_key() {
        let priv_bytes = hex::decode(KNOWN_PRIV_HEX).unwrap();
        let message = "TruthID Vault Key v1";
        let expected = crate::sign_personal_message_raw(&priv_bytes, message).unwrap();
        let digest = eip191_digest(message.as_bytes());

        assert_eq!(sign_with_key_hex(KNOWN_PRIV_HEX, &digest), Ok(expected));
    }

    // Caracterização: o `trim` do `0x` da chave continua como era (trocar o texto do
    // erro não pode mudar quem assina).
    #[test]
    fn sign_with_key_hex_accepts_a_0x_prefixed_key() {
        let priv_bytes = hex::decode(KNOWN_PRIV_HEX).unwrap();
        let message = "TruthID Vault Key v1";
        let expected = crate::sign_personal_message_raw(&priv_bytes, message).unwrap();
        let digest = eip191_digest(message.as_bytes());

        let prefixed = format!("0x{KNOWN_PRIV_HEX}");
        assert_eq!(sign_with_key_hex(&prefixed, &digest), Ok(expected));
    }

    // Caracterização: o caminho novo passa pela guarda de 32 bytes do item 2.
    #[test]
    fn sign_with_key_hex_refuses_a_key_of_the_wrong_size() {
        let digest = eip191_digest(b"wrong size key check");
        let wrong: Vec<String> = WRONG_SIZES
            .iter()
            .filter_map(|&n| {
                let out = sign_with_key_hex(&"11".repeat(n), &digest);
                (out != Err(wrong_size_text(n))).then(|| format!("{n} bytes: {out:?}"))
            })
            .collect();
        assert!(wrong.is_empty(), "casos errados: {wrong:#?}");
    }

    // P123 (12): o digest da transação e a fiação dos dois comandos de assinatura não
    // tinham teste (os comandos leem o keyring global). Os vetores do keccak256 são os
    // públicos de "" e "abc"; o de vazio sozinho deixaria passar um digest constante.
    #[test]
    fn transaction_digest_is_the_plain_keccak256_of_the_bytes() {
        let cases: [(&[u8], &str); 2] = [
            (
                b"",
                "c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470",
            ),
            (
                b"abc",
                "4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45",
            ),
        ];
        let wrong: Vec<String> = cases
            .iter()
            .filter_map(|(input, expected)| {
                let got = hex::encode(transaction_digest(input));
                (got != *expected).then(|| format!("{input:?}: {got} em vez de {expected}"))
            })
            .collect();
        assert!(wrong.is_empty(), "casos errados: {wrong:#?}");
    }

    // A transação não leva o prefixo EIP-191: com ele a assinatura não valeria on-chain.
    #[test]
    fn transaction_digest_has_no_eip191_prefix() {
        assert_ne!(transaction_digest(b"abc"), eip191_digest(b"abc"));
    }

    // O esperado sai de `Keccak256` direto, e não de `transaction_digest`: comparar com a
    // própria função não provaria nada. A assinatura é determinística (RFC 6979).
    #[test]
    fn sign_transaction_with_key_hex_signs_the_plain_keccak_of_the_transaction() {
        let tx = b"\x02unsigned eip-1559 transaction bytes";
        let plain: [u8; 32] = Keccak256::digest(tx).into();
        let expected = sign_with_key_hex(KNOWN_PRIV_HEX, &plain);
        assert!(expected.is_ok(), "premissa: a chave conhecida assina");

        assert_eq!(sign_transaction_with_key_hex(KNOWN_PRIV_HEX, tx), expected);
    }

    // Caracterização (verde de primeira): a mensagem assina igual à implementação
    // independente de `lib.rs`.
    #[test]
    fn sign_personal_message_with_key_hex_matches_sign_personal_message_raw() {
        let priv_bytes = hex::decode(KNOWN_PRIV_HEX).unwrap();
        let message = "TruthID Vault Key v1";
        let expected = crate::sign_personal_message_raw(&priv_bytes, message).unwrap();

        assert_eq!(
            sign_personal_message_with_key_hex(KNOWN_PRIV_HEX, message.as_bytes()),
            Ok(expected)
        );
    }

    // Caracterização: os mesmos bytes assinados como transação e como mensagem dão
    // assinaturas diferentes (cada comando usa o seu digest).
    #[test]
    fn the_same_bytes_signed_as_transaction_and_as_message_differ() {
        let bytes = b"same bytes";
        let as_tx = sign_transaction_with_key_hex(KNOWN_PRIV_HEX, bytes);
        let as_message = sign_personal_message_with_key_hex(KNOWN_PRIV_HEX, bytes);

        assert!(
            as_tx.is_ok() && as_message.is_ok(),
            "premissa: as duas assinam"
        );
        assert_ne!(as_tx, as_message);
    }

    // P123 (12a): a fiação dos dois comandos (qual miolo chamam; hex da entrada antes da
    // leitura da chave). Caracterização, verde de primeira: o código já se comportava
    // assim; a prova é a tabela de mutações. Os esperados saem de `Keccak256` direto e de
    // `crate::sign_personal_message_raw` (`lib.rs`), não dos miolos sob teste.
    #[test]
    fn the_transaction_command_signs_the_plain_keccak_with_the_key_it_reads() {
        let tx = b"\x02unsigned eip-1559 transaction bytes";
        let plain: [u8; 32] = Keccak256::digest(tx).into();
        let expected = sign_with_key_hex(KNOWN_PRIV_HEX, &plain);
        assert!(expected.is_ok(), "premissa: a chave conhecida assina");

        // Com o `0x` que o `serializeTransaction` da viem devolve (`localWallet.ts:19-21`).
        let with_0x = format!("0x{}", hex::encode(tx));
        let out = sign_local_wallet_transaction_with(&with_0x, || Ok(KNOWN_PRIV_HEX.to_string()));

        assert_eq!(out, expected);
    }

    #[test]
    fn the_message_command_signs_the_eip191_digest_with_the_key_it_reads() {
        let priv_bytes = hex::decode(KNOWN_PRIV_HEX).unwrap();
        let message = "TruthID Vault Key v1";
        let expected = crate::sign_personal_message_raw(&priv_bytes, message).unwrap();

        // Com `0x`, como o provider EIP-1193 entrega a mensagem (`localWallet.ts:29-31`).
        let with_0x = format!("0x{}", hex::encode(message));
        let out =
            sign_local_wallet_personal_message_with(&with_0x, || Ok(KNOWN_PRIV_HEX.to_string()));

        assert_eq!(out, Ok(expected));
    }

    // Ordem: com a entrada inválida E o leitor falhando, o erro é o do hex e o leitor nem
    // é chamado (hoje o hex é decodificado antes de ler a chave).
    #[test]
    fn the_commands_decode_the_input_hex_before_reading_the_key() {
        let hex_error = hex_bytes("zz").unwrap_err();
        let read_calls = std::cell::Cell::new(0);
        let reader = || {
            read_calls.set(read_calls.get() + 1);
            Err("keyring fora".to_string())
        };

        let tx = sign_local_wallet_transaction_with("zz", reader);
        let message = sign_local_wallet_personal_message_with("zz", reader);

        assert_eq!(tx, Err(hex_error.clone()), "transação");
        assert_eq!(message, Err(hex_error), "mensagem");
        assert_eq!(read_calls.get(), 0, "o leitor da chave foi chamado");
    }

    // Com a entrada válida, o erro do leitor chega ao chamador sem ser trocado.
    #[test]
    fn the_commands_return_the_key_reader_error_unchanged() {
        let reader = || Err("keyring fora".to_string());

        let tx = sign_local_wallet_transaction_with("abcd", reader);
        let message = sign_local_wallet_personal_message_with("abcd", reader);

        assert_eq!(tx, Err("keyring fora".to_string()), "transação");
        assert_eq!(message, Err("keyring fora".to_string()), "mensagem");
    }

    #[test]
    fn sign_digest_recoverable_produces_valid_recovery_id() {
        let priv_bytes = hex::decode(KNOWN_PRIV_HEX).unwrap();
        let digest = eip191_digest(b"some arbitrary message");

        let (_, recovery_id) = sign_digest_recoverable(&priv_bytes, &digest).unwrap();

        assert!(recovery_id.to_byte() == 0 || recovery_id.to_byte() == 1);
    }

    #[test]
    fn sign_digest_recoverable_signature_recovers_to_known_address() {
        use k256::ecdsa::signature::hazmat::PrehashVerifier;

        let priv_bytes = hex::decode(KNOWN_PRIV_HEX).unwrap();
        let digest = eip191_digest(b"round trip check");

        let (signature, _) = sign_digest_recoverable(&priv_bytes, &digest).unwrap();
        let signing_key = SigningKey::from_slice(&priv_bytes).unwrap();
        let verifying_key = signing_key.verifying_key();

        assert!(verifying_key.verify_prehash(&digest, &signature).is_ok());
    }

    #[test]
    fn format_combined_signature_has_expected_shape() {
        let priv_bytes = hex::decode(KNOWN_PRIV_HEX).unwrap();
        let digest = eip191_digest(b"format check");
        let (signature, recovery_id) = sign_digest_recoverable(&priv_bytes, &digest).unwrap();

        let combined = format_combined_signature(signature, recovery_id);

        assert!(combined.starts_with("0x"));
        assert_eq!(combined.len(), 2 + 64 + 64 + 2);
        let v = u8::from_str_radix(&combined[130..132], 16).unwrap();
        assert!(v == 27 || v == 28);
    }

    // Auditor do #700 (1g): o vetor literal é uma assinatura só e pode não exercer
    // a inversão do `recovery_id` quando o `s` bruto é alto. Aqui 64 digests: cada
    // assinatura tem de recuperar a chave pública (logo o endereço) de `KNOWN_PRIV_HEX`,
    // o que só acontece se o `v` (0 ou 1) estiver certo; e os dois valores de `v` aparecem.
    #[test]
    fn local_wallet_signatures_recover_to_the_known_address() {
        use k256::ecdsa::VerifyingKey;

        let priv_bytes = hex::decode(KNOWN_PRIV_HEX).unwrap();
        let mut errados = Vec::new();
        let mut vistos = [false; 2];
        for i in 0u8..64 {
            let digest = eip191_digest(&[i]);
            let (signature, recovery_id) = sign_digest_recoverable(&priv_bytes, &digest).unwrap();
            vistos[usize::from(recovery_id.to_byte())] = true;
            let recovered =
                VerifyingKey::recover_from_prehash(&digest, &signature, recovery_id).unwrap();
            let point = recovered.to_sec1_point(false);
            let hash = Keccak256::digest(&point.as_bytes()[1..]);
            let address = format!("0x{}", hex::encode(&hash[12..]));
            if address != KNOWN_ADDRESS {
                errados.push(format!("digest {i}: recuperou {address}"));
            }
        }
        assert!(errados.is_empty(), "{errados:#?}");
        assert_eq!(vistos, [true, true], "os 64 digests devem exercer v=0 e v=1");
    }

    // Caracterização da subida do `k256` 0.13 -> 0.14: o caminho da wallet local
    // (`eip191_digest` + `sign_digest_recoverable` + `format_combined_signature`)
    // contra o MESMO vetor literal de Dart/viem que `lib.rs` já prende em
    // `sign_eip191_hash_raw_matches_known_vector_from_dart_and_viem`. O digest de
    // uma mensagem de 32 bytes (o hash) é o do prefixo `\n32` desse vetor. O
    // `eip191_digest_matches_sign_personal_message_raw_for_same_text` acima só
    // compara dois caminhos que dependem do mesmo `k256`; este compara com bytes fixos.
    #[test]
    fn local_wallet_signature_matches_known_dart_viem_vector() {
        let priv_bytes = hex::decode(KNOWN_PRIV_HEX).unwrap();
        let hash = Keccak256::digest(b"truthid-14.9.4-known-signature-vector");

        let digest = eip191_digest(&hash);
        let (signature, recovery_id) = sign_digest_recoverable(&priv_bytes, &digest).unwrap();

        assert_eq!(
            format_combined_signature(signature, recovery_id),
            "0xc957aeb33d6e8289d733442cf9b44fbafc6c1c07fbb71eef974c724cc087dea\
e0a4be53c6a97b8f41e53559d6327017adcf62341fc176583751ab61f1020f85\
51c"
        );
    }
}
