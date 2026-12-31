use aes_gcm::{
    aead::{Aead, AeadCore, KeyInit, OsRng},
    Aes256Gcm, Key, Nonce,
};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::PathBuf;
use std::sync::Mutex;

use crate::{derive_vault_key_legacy, get_current_vault_key_strict, get_vault_key, set_vault_key};

// ---------------------------------------------------------------------------
// Tipos de dados
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug)]
pub(crate) struct VaultEntry {
    pub id: String,
    pub site: String,
    pub url: String,
    pub username: String,
    pub password: String,
    pub notes: String,
    /// Lista de grupos a que esta entrada pertence (ex: ["Trabalho", "Casa"]).
    #[serde(default)]
    pub profiles: Vec<String>,
    /// Campo legado — só lido na desserialização para migração. Nunca
    /// escrito de propósito (por isso `pub(crate)` em vez de privado: outros
    /// módulos como `bitwarden_import` precisam do literal de struct
    /// completo, mas continuam sempre passando `String::new()` aqui).
    #[serde(default, skip_serializing)]
    pub(crate) profile: String,
    /// Segredo TOTP (RFC 6238) em base32, se o usuário configurou 2FA pra essa
    /// entrada. Cálculo do código acontece em TS/Dart, não no Rust — este
    /// campo nunca deve ser incluído no payload enviado à extensão de
    /// navegador (ver vault_session_screen.dart no Mobile).
    #[serde(default)]
    pub totp_secret: Option<String>,
    /// Credencial WebAuthn (passkey) da entrada, se o usuário gerou uma. Só
    /// existe (Some) se o usuário clicou em "Gerar passkey" — a chave privada
    /// nunca é manipulada aqui, só armazenada como bytes opacos; toda a
    /// cerimônia WebAuthn (keygen, CBOR/COSE, atestação, assinatura) acontece
    /// em TS/Dart, nunca no Rust (mesma regra do totp_secret). Este campo
    /// nunca deve ser incluído no payload enviado à extensão de navegador.
    #[serde(default)]
    pub passkey: Option<Passkey>,
    /// Favorito — sincroniza entre devices como qualquer outro campo do
    /// Vault (não é preferência local). Trocado via `Vault::set_favorite`,
    /// não via `upsert`, pra não renovar `updated_at` só por causa do toggle.
    #[serde(default)]
    pub favorite: bool,
    /// Discriminante de tipo (Fase 15). Ausente em blobs antigos → default
    /// `Credential`, que é o único tipo que existia antes desta mudança —
    /// mesmo mecanismo de back-compat que `favorite`/`passkey` já usam.
    #[serde(default)]
    pub r#type: EntryType,
    /// Presente só se `type == Document`. Ver `VaultEntry::validate`.
    #[serde(default)]
    pub document: Option<DocumentData>,
    /// Presente só se `type == Address`. Ver `VaultEntry::validate`.
    #[serde(default)]
    pub address: Option<AddressData>,
    /// Presente só se `type == CreditCard`. Cifra individual extra de
    /// `card_number`/`cvv` fica pra 15.8 (revisão de segurança) — por ora
    /// os dois viajam em texto plano dentro do blob, que já é cifrado como
    /// um todo (AES-256-GCM).
    #[serde(default)]
    pub credit_card: Option<CreditCardData>,
    pub created_at: u64,
    pub updated_at: u64,
}

impl VaultEntry {
    /// Garante que só o grupo de dados correspondente ao `type` está
    /// presente — evita representar um estado inconsistente (ex: uma
    /// entrada "address" carregando também dados de cartão). Chamado no
    /// início de `Vault::upsert`.
    pub(crate) fn validate(&self) -> Result<(), String> {
        let (document, address, credit_card) = (
            self.document.is_some(),
            self.address.is_some(),
            self.credit_card.is_some(),
        );
        let ok = match self.r#type {
            EntryType::Credential => !document && !address && !credit_card,
            EntryType::Document => document && !address && !credit_card,
            EntryType::Address => !document && address && !credit_card,
            EntryType::CreditCard => !document && !address && credit_card,
        };
        if ok {
            Ok(())
        } else {
            Err(format!(
                "vault entry type {:?} doesn't match its data groups (document={document}, address={address}, credit_card={credit_card})",
                self.r#type
            ))
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum EntryType {
    #[default]
    Credential,
    Document,
    Address,
    CreditCard,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub(crate) struct DocumentData {
    pub name: String,
    pub file_name: String,
    /// Campo legado (pré-Fase 15.7) — conteúdo em base64 embutido direto no
    /// blob do vault. Inflava o sync de TODO o vault por causa de qualquer
    /// documento grande, mesmo pra edições não relacionadas (ver
    /// project/PHASE.md, 15.7). Só existe pra migração automática em
    /// `load()`; nunca mais escrito (privado + `skip_serializing`) — o
    /// conteúdo agora vive cifrado à parte (`vault_documents/<id>.enc`),
    /// referenciado por `cid`/`content_hash` abaixo.
    #[serde(default, skip_serializing)]
    file_data: String,
    pub file_size_bytes: u64,
    pub mime_type: String,
    /// CID do blob cifrado do documento no IPFS — `None` até o próximo
    /// publish pinar o conteúdo (ver `vault_publish` em `lib.rs`).
    #[serde(default)]
    pub cid: Option<String>,
    /// keccak256 (hex, prefixo "0x") do blob cifrado do documento — mesmo
    /// padrão de verificação que o vault principal já usa antes de decifrar
    /// um blob baixado do IPFS. Também usado localmente pra decidir se o
    /// documento mudou desde o último pin (`document_needs_pin`).
    #[serde(default)]
    pub content_hash: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub(crate) struct AddressData {
    pub label: String,
    pub full_name: String,
    pub street: String,
    pub number: String,
    #[serde(default)]
    pub complement: Option<String>,
    pub neighborhood: String,
    pub city: String,
    pub state: String,
    pub zip_code: String,
    pub country: String,
    #[serde(default)]
    pub phone: Option<String>,
}

#[derive(Serialize, Deserialize, Clone)]
pub(crate) struct CreditCardData {
    pub label: String,
    pub card_holder_name: String,
    /// Cifrado individualmente (Fase 15.8) na representação em disco
    /// (`vault::save`; o backup exportado o leva em claro, P168) — em memória, sempre em claro
    /// (pós `vault::load()`/migrações), igual ao resto do app já espera.
    /// Ver `encrypt_card_field`/`try_decrypt_card_field`.
    pub card_number: String,
    pub expiry_month: String,
    pub expiry_year: String,
    /// Idem `card_number`.
    pub cvv: String,
    #[serde(default)]
    pub bank: Option<String>,
    pub card_network: CardNetwork,
}

/// `Debug` customizado (Fase 15.8) — redige `card_number`/`cvv` mesmo que
/// algum código futuro chame `dbg!`/`tracing::debug!("{:?}", ...)` numa
/// `CreditCardData`/`VaultEntry` por engano. Auditoria confirmou que nada
/// faz isso hoje (zero logging real), mas o `derive(Debug)` automático não
/// tinha essa proteção — landmine fechada preventivamente.
impl std::fmt::Debug for CreditCardData {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CreditCardData")
            .field("label", &self.label)
            .field("card_holder_name", &self.card_holder_name)
            .field("card_number", &"[redacted]")
            .field("expiry_month", &self.expiry_month)
            .field("expiry_year", &self.expiry_year)
            .field("cvv", &"[redacted]")
            .field("bank", &self.bank)
            .field("card_network", &self.card_network)
            .finish()
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum CardNetwork {
    Visa,
    Mastercard,
    Amex,
    Elo,
    Hipercard,
    #[serde(other)]
    Other,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub(crate) struct Passkey {
    pub rp_id: String,
    pub credential_id_b64: String,
    pub user_handle_b64: String,
    pub private_key_hex: String,
    pub sign_count: u32,
    pub created_at: u64,
}

/// Permissão de escrita no vault por device (`pub_key` = endereço do device).
/// Concedida só pelo controller (Desktop/Ledger) — devices nunca concedem a
/// si mesmos nem a outros. Trava de UX, não é imposta pelo contrato (não há
/// terceiros desconfiados — ver VaultRegistry.sol e project/INDEX.md, 13.7).
#[derive(Serialize, Deserialize, Clone, Debug)]
pub(crate) struct DeviceVaultPermission {
    pub pub_key: String,
    pub can_write: bool,
}

// ---------------------------------------------------------------------------
// Manifesto remoto (Arweave) — Vault por-entrada
// ---------------------------------------------------------------------------
//
// O CID publicado on-chain (`VaultRegistry`) passa a apontar pra este
// manifesto pequeno em vez do vault inteiro — cada entrada vira um blob
// cifrado próprio, só republicado quando ela muda de verdade (generaliza o
// padrão que os documentos já usam desde a Fase 15.7, `DocumentData::cid`/
// `content_hash`). Formato local em disco (`vault.enc`) não muda — só a
// camada de publicação/sync remota (ver `vault_publish` em `lib.rs`).

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ManifestEntryRef {
    pub cid: String,
    pub content_hash: String,
    pub updated_at: u64,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VaultManifest {
    /// Versão do esquema do manifesto em si (sempre 1 por enquanto) —
    /// independente de `vault_version`.
    pub version: u64,
    /// Espelha `Vault::version` no momento da publicação, pra um leitor
    /// reconstruir o vault local com a versão certa sem precisar adivinhar.
    pub vault_version: u64,
    pub entries: std::collections::HashMap<String, ManifestEntryRef>,
    #[serde(default)]
    pub profile_names: Vec<String>,
    #[serde(default)]
    pub device_permissions: Vec<DeviceVaultPermission>,
}

/// Tipo de mudança de uma entrada desde o último baseline (snapshot
/// publicado) — usado por `vault_publish` (lib.rs) pra saber quais blobs de
/// entrada precisam de uma publicação nova.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum EntryDiffKind {
    Added,
    Modified,
    Removed,
}

#[derive(Serialize, Deserialize, Clone, Default, Debug)]
pub(crate) struct Vault {
    pub version: u64,
    pub entries: Vec<VaultEntry>,
    /// Nomes de perfis criados pelo usuário (ex: ["Trabalho", "Banco"]). Livre,
    /// não é mais uma lista fixa — ver project/INDEX.md, Sessão 97.
    #[serde(default)]
    pub profile_names: Vec<String>,
    /// Permissões de escrita por device — movido do arquivo local
    /// `vault_permissions.json` (Sessão 97) pra viajar dentro do blob
    /// sincronizado, permitindo o Mobile ler sua própria permissão.
    #[serde(default)]
    pub device_permissions: Vec<DeviceVaultPermission>,
}

/// Recusa de `upsert_expecting`. A tela procura este texto para mostrar o aviso
/// traduzido.
pub(crate) const ENTRY_CHANGED: &str = "vault entry changed since it was opened";

impl Vault {
    // Cria (id vazio) ou atualiza (id existente) uma entrada.
    // Incrementa version e atualiza updated_at em qualquer caso.
    pub(crate) fn upsert(&mut self, mut entry: VaultEntry) -> Result<VaultEntry, String> {
        entry.validate()?;

        let now = now_secs();
        self.version += 1;

        if entry.id.is_empty() {
            // Nova entrada
            entry.id = new_id();
            entry.created_at = now;
            entry.updated_at = now;
            self.entries.push(entry.clone());
        } else if let Some(existing) = self.entries.iter_mut().find(|e| e.id == entry.id) {
            // Atualização: preserva created_at, renova updated_at
            entry.created_at = existing.created_at;
            entry.updated_at = later_than(existing.updated_at, now);
            // O ponteiro do documento é o do disco, nunca o do formulário, que
            // pode ser anterior à publicação. Quem o apaga, ao trocar o
            // arquivo, é `forget_document_pointer`.
            if let (Some(new), Some(old)) = (entry.document.as_mut(), existing.document.as_ref()) {
                new.cid = old.cid.clone();
                new.content_hash = old.content_hash.clone();
            }
            *existing = entry.clone();
        } else {
            // id fornecido mas não encontrado — trata como nova entrada com esse id
            entry.created_at = now;
            entry.updated_at = now;
            self.entries.push(entry.clone());
        }

        Ok(entry)
    }

    /// `upsert` que recusa (`ENTRY_CHANGED`) se a entrada no cofre não tem mais
    /// o `updated_at` que quem edita viu, ou não existe mais. Sem data esperada
    /// (`None`), sobrescreve sem checar.
    pub(crate) fn upsert_expecting(
        &mut self,
        entry: VaultEntry,
        expected_updated_at: Option<u64>,
    ) -> Result<VaultEntry, String> {
        if let Some(expected) = expected_updated_at {
            let current = self.entries.iter().find(|e| e.id == entry.id);
            if current.map(|e| e.updated_at) != Some(expected) {
                return Err(ENTRY_CHANGED.to_string());
            }
        }
        self.upsert(entry)
    }

    /// Esquece o ponteiro do documento de uma entrada: o arquivo local acabou de
    /// ser gravado e o enviado antes já não é ele. `false` se não havia o que
    /// esquecer.
    pub(crate) fn forget_document_pointer(&mut self, id: &str) -> bool {
        let Some(document) = self
            .entries
            .iter_mut()
            .find(|e| e.id == id)
            .and_then(|e| e.document.as_mut())
        else {
            return false;
        };
        let had_pointer = document.cid.is_some() || document.content_hash.is_some();
        document.cid = None;
        document.content_hash = None;
        had_pointer
    }

    // Remove entrada pelo id. Retorna true se encontrou e removeu.
    pub(crate) fn delete(&mut self, id: &str) -> bool {
        let before = self.entries.len();
        self.entries.retain(|e| e.id != id);
        let removed = self.entries.len() < before;
        if removed {
            self.version += 1;
        }
        removed
    }

    // Cria um novo perfil (nome livre, sem duplicatas). No-op se já existir.
    pub(crate) fn add_profile(&mut self, name: &str) {
        if !self.profile_names.iter().any(|p| p == name) {
            self.profile_names.push(name.to_string());
            self.version += 1;
        }
    }

    // Renomeia um perfil na lista e em cascata em todas as entradas que o usam.
    // Retorna false se `old` não existir na lista.
    pub(crate) fn rename_profile(&mut self, old: &str, new: &str) -> bool {
        let Some(slot) = self.profile_names.iter_mut().find(|p| p.as_str() == old) else {
            return false;
        };
        *slot = new.to_string();
        let now = now_secs();
        for entry in &mut self.entries {
            for p in &mut entry.profiles {
                if p == old {
                    *p = new.to_string();
                    entry.updated_at = later_than(entry.updated_at, now);
                }
            }
        }
        self.version += 1;
        true
    }

    // Remove um perfil da lista e limpa essa tag de todas as entradas que a usam.
    // Retorna false se `name` não existir na lista.
    pub(crate) fn delete_profile(&mut self, name: &str) -> bool {
        let before = self.profile_names.len();
        self.profile_names.retain(|p| p != name);
        if self.profile_names.len() == before {
            return false;
        }
        let now = now_secs();
        for entry in &mut self.entries {
            let tags = entry.profiles.len();
            entry.profiles.retain(|p| p != name);
            if entry.profiles.len() != tags {
                entry.updated_at = later_than(entry.updated_at, now);
            }
        }
        self.version += 1;
        true
    }

    // Marca/desmarca uma entrada como favorita. No-op (sem bump de version)
    // se o id não existir. Mesmo padrão de set_device_permission: mexe só no
    // campo alvo, não passa por upsert (preserva updated_at).
    pub(crate) fn set_favorite(&mut self, id: &str, favorite: bool) -> bool {
        let Some(entry) = self.entries.iter_mut().find(|e| e.id == id) else {
            return false;
        };
        entry.favorite = favorite;
        self.version += 1;
        true
    }

    // Concede/revoga permissão de escrita a um device (find-or-insert).
    pub(crate) fn set_device_permission(&mut self, pub_key: &str, can_write: bool) {
        if let Some(p) = self
            .device_permissions
            .iter_mut()
            .find(|p| p.pub_key == pub_key)
        {
            p.can_write = can_write;
        } else {
            self.device_permissions.push(DeviceVaultPermission {
                pub_key: pub_key.to_string(),
                can_write,
            });
        }
        self.version += 1;
    }
}

// ---------------------------------------------------------------------------
// Helpers internos
// ---------------------------------------------------------------------------

fn new_id() -> String {
    let mut bytes = [0u8; 16];
    rand::rngs::OsRng.fill_bytes(&mut bytes);
    hex::encode(bytes)
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

/// O `updated_at` de uma alteração: sempre maior que o anterior, porque as datas
/// são em segundos e `upsert_expecting` as compara.
fn later_than(previous: u64, now: u64) -> u64 {
    now.max(previous.saturating_add(1))
}

// ---------------------------------------------------------------------------
// I/O em disco
// ---------------------------------------------------------------------------

/// Mutex serializando todas as operações de load→mutate→save no vault. Sem
/// esta trava, duas chamadas concorrentes (ex: `vault_upsert_entry` + `vault_set_favorite`)
/// perdem dados: ambas leem o mesmo `vault.enc`, modificam suas cópias em
/// memória, e a última `save()` sobrescreve a mudança da outra (bug #3).
static VAULT_MUTEX: Mutex<()> = Mutex::new(());

/// Adquire a trava do vault. Comandos de mutação chamam isso no início para
/// garantir exclusão mútua entre load→mutate→save. Comandos de leitura podem
/// pular (race de leitura não perde dados).
pub(crate) fn lock_vault() -> VaultGuard {
    let guard = VAULT_MUTEX
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    #[cfg(test)]
    {
        VAULT_HELD.with(|held| held.set(held.get() + 1));
        VAULT_TAKEN.with(|taken| taken.set(taken.get() + 1));
    }
    VaultGuard(guard)
}

/// Prova de que `VAULT_MUTEX` está preso. Solta ao sair de escopo.
#[must_use]
pub(crate) struct VaultGuard(#[allow(dead_code)] std::sync::MutexGuard<'static, ()>);

// Só em teste, mesmo padrão de `wallet_lock.rs`: a pergunta é "esta thread
// segura a trava?", que `try_lock` não responde com testes em paralelo.
#[cfg(test)]
thread_local! {
    static VAULT_HELD: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
    static VAULT_TAKEN: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
}

#[cfg(test)]
impl Drop for VaultGuard {
    fn drop(&mut self) {
        VAULT_HELD.with(|held| held.set(held.get() - 1));
    }
}

/// Só em teste: o número da tomada da trava que esta thread segura agora, para
/// conferir que duas operações correram sob a MESMA tomada.
#[cfg(test)]
pub(crate) fn vault_lock_held_by_this_thread() -> Option<u32> {
    VAULT_HELD
        .with(|held| held.get() > 0)
        .then(|| VAULT_TAKEN.with(|taken| taken.get()))
}

/// Trava das operações longas que não podem se cruzar: publicar e rotacionar a
/// chave. Separada de `VAULT_MUTEX` porque atravessa `await`s de rede; usar a
/// mesma congelaria a edição durante o upload.
static PUBLISH_MUTEX: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Roda `work` segurando a trava de publicação até ele terminar. Sem ela, uma
/// rotação no meio de um publish faz o manifesto sair sob a chave nova apontando
/// para blobs da antiga, e essas entradas nunca são reenviadas. Não aninhar: a
/// trava não é reentrante.
pub(crate) async fn with_publish_lock<T>(work: impl std::future::Future<Output = T>) -> T {
    let _guard = PUBLISH_MUTEX.lock().await;
    work.await
}

pub(crate) fn vault_path() -> Result<PathBuf, String> {
    crate::config::truthid_file_path("vault.enc")
}

// Lê o arquivo cifrado e desserializa o vault.
// Se o arquivo não existe ainda, retorna Vault::default() (primeiro uso).
//
// Migração automática: se o vault foi cifrado com a chave antiga (device-key,
// "vault-key-v1"), ele é decifrado com a chave legada e recifrado com a chave
// nova (wallet-signature, "vault-key-v2") — transparente pro usuário.
pub(crate) fn load() -> Result<Vault, String> {
    load_from(&vault_path()?, get_vault_key, derive_vault_key_legacy)
}

/// Miolo de `load()` com o arquivo do cofre e as chaves injetados, para o teste exercer a
/// migração sem o keyring. Continuam reais a leitura de `vault_permissions.json` e a
/// gravação de documento embutido antigo. A chave legada só é pedida se a atual não abrir
/// o arquivo (calculá-la pode criar o `device.key`).
fn load_from(
    path: &std::path::Path,
    current_key: impl FnMut() -> Result<[u8; 32], String>,
    legacy_key: impl FnOnce() -> Result<[u8; 32], String>,
) -> Result<Vault, String> {
    load_from_with(path, current_key, legacy_key, |id, raw| {
        write_document_blob(id, raw).map(|_| ())
    })
}

pub(crate) const INVALID_ENTRY_ID: &str = "invalid vault entry id";

/// Valida o id de entrada antes de usá-lo em nome de arquivo
/// (`vault_documents/<id>.enc`, `vault_entries/<id>.enc`). O app gera 16
/// bytes aleatórios em hex (32 chars); aceitar só `[A-Za-z0-9._-]` (sem `.`/`..`;
/// fixtures de teste continuam válidos) barra `..`, separadores e NUL —
/// path traversal por id vindo de backup (P160.10/P169).
fn is_windows_reserved_name(entry_id: &str) -> bool {
    let base = entry_id.split('.').next().unwrap_or(entry_id).to_ascii_uppercase();
    matches!(base.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((base.starts_with("COM") || base.starts_with("LPT"))
            && base.len() == 4
            && base.as_bytes()[3].is_ascii_digit())
}

pub(crate) fn validate_entry_id(entry_id: &str) -> Result<(), String> {
    let ok = !entry_id.is_empty()
        && entry_id.len() <= 128
        && entry_id != "."
        && entry_id != ".."
        && !is_windows_reserved_name(entry_id)
        && entry_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'));
    if ok {
        Ok(())
    } else {
        Err(INVALID_ENTRY_ID.to_string())
    }
}

/// Migração (Fase 15.7): documento antigo guardava o conteúdo em base64
/// embutido direto no blob do vault (`file_data`). Uma entrada com `file_data`
/// preenchido e `cid` ausente escreve o conteúdo no cache local de documentos
/// e limpa `file_data` (o `cid` fica `None` para o próximo `vault_publish`
/// pinar como blob separado). P160.10/P169: usada pelo `load()`; o restore
/// usa `prepare_legacy_document_writes` + `DocumentRestoreTxn` para poder
/// desfazer. `write_document` é injetável para o teste. Se a gravação falhar,
/// devolve o erro sem limpar o `file_data` daquela entrada (o cofre/backup
/// mantém a única cópia do documento).
fn validate_entry_ids(vault: &Vault) -> Result<(), String> {
    let mut seen = std::collections::HashSet::new();
    for entry in &vault.entries {
        validate_entry_id(&entry.id)?;
        if !seen.insert(entry.id.to_ascii_lowercase()) {
            return Err("duplicate vault entry id".to_string());
        }
    }
    Ok(())
}

pub(crate) fn migrate_legacy_documents_with(
    vault: &mut Vault,
    mut write_document: impl FnMut(&str, &[u8]) -> Result<(), String>,
) -> Result<(), String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    // Valida todos os ids (e unicidade sem caixa) antes da 1ª escrita: um
    // backup com id inválido/duplicado não pode deixar blobs parciais nem
    // escapar de `vault_documents/`.
    validate_entry_ids(vault)?;
    for entry in &mut vault.entries {
        let entry_id = entry.id.clone();
        if let Some(doc) = &mut entry.document {
            if !doc.file_data.is_empty() && doc.cid.is_none() {
                if let Ok(raw) = STANDARD.decode(&doc.file_data) {
                    // P160/P169: se a gravação falhar, o load/restore falha e o
                    // `vault.enc`/backup fica intacto com o `file_data`.
                    write_document(&entry_id, &raw)?;
                }
                doc.file_data = String::new();
            }
        }
    }
    Ok(())
}

/// Um blob já cifrado que o restore vai publicar em
/// `vault_documents/<entry_id>.enc`.
pub(crate) struct DocumentWrite {
    entry_id: String,
    blob: Vec<u8>,
}

struct AppliedDocument {
    final_path: PathBuf,
    backup_path: Option<PathBuf>,
}

fn combine_error(primary: String, rollback: Result<(), String>) -> String {
    match rollback {
        Ok(()) => primary,
        Err(rb) => format!("{primary} (document rollback failed: {rb})"),
    }
}

/// Transação de blobs de documento do restore (P160.10/P169): escreve os
/// novos em `.restore-new-*`, move os antigos para `.restore-old-*` e só
/// apaga os backups em `commit()`. `rollback()` (ou o `Drop` sem commit)
/// devolve os blobs antigos. Assim um restore que falha depois (wallet,
/// `vault::save`) não sobrescreve o documento que o cofre existente lê.
pub(crate) struct DocumentRestoreTxn {
    applied: Vec<AppliedDocument>,
    finished: bool,
}

impl DocumentRestoreTxn {
    pub(crate) fn empty() -> Self {
        Self {
            applied: Vec::new(),
            finished: true,
        }
    }

    pub(crate) fn apply(
        dir: &std::path::Path,
        writes: Vec<DocumentWrite>,
    ) -> Result<Self, String> {
        if writes.is_empty() {
            return Ok(Self::empty());
        }
        let mut seen = std::collections::HashSet::new();
        for write in &writes {
            validate_entry_id(&write.entry_id)?;
            if !seen.insert(write.entry_id.to_ascii_lowercase()) {
                return Err("duplicate vault entry id".to_string());
            }
        }
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        static RESTORE_SEQ: std::sync::atomic::AtomicU64 =
            std::sync::atomic::AtomicU64::new(0);
        let seq = RESTORE_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tag = format!("{}-{}-{}", std::process::id(), nanos, seq);

        let mut staged: Vec<(String, PathBuf)> = Vec::new();
        for (i, write) in writes.into_iter().enumerate() {
            let stage = dir.join(format!(".{}.restore-new-{}-{}", write.entry_id, tag, i));
            if let Err(e) = crate::config::write_secret_file(&stage, &write.blob) {
                for (_, path) in &staged {
                    let _ = std::fs::remove_file(path);
                }
                return Err(e);
            }
            staged.push((write.entry_id, stage));
        }

        let mut txn = Self {
            applied: Vec::new(),
            finished: false,
        };
        for (i, (entry_id, stage)) in staged.iter().enumerate() {
            let cleanup_remaining = || {
                for (_, rest) in staged.iter().skip(i) {
                    let _ = std::fs::remove_file(rest);
                }
            };
            let final_path = dir.join(format!("{entry_id}.enc"));
            let exists = match std::fs::symlink_metadata(&final_path) {
                Ok(meta) if meta.is_file() => true,
                Ok(_) => {
                    cleanup_remaining();
                    let rb = txn.rollback();
                    return Err(combine_error(
                        "document cache path is not a file".to_string(),
                        rb,
                    ));
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
                Err(e) => {
                    cleanup_remaining();
                    let rb = txn.rollback();
                    return Err(combine_error(e.to_string(), rb));
                }
            };
            let backup_path = if exists {
                let backup =
                    dir.join(format!(".{}.enc.restore-old-{}-{}", entry_id, tag, i));
                match std::fs::symlink_metadata(&backup) {
                    Err(ref e) if e.kind() == std::io::ErrorKind::NotFound => {}
                    Ok(_) => {
                        cleanup_remaining();
                        let rb = txn.rollback();
                        return Err(combine_error(
                            "document restore backup already exists".to_string(),
                            rb,
                        ));
                    }
                    Err(e) => {
                        cleanup_remaining();
                        let rb = txn.rollback();
                        return Err(combine_error(e.to_string(), rb));
                    }
                }
                if let Err(e) = std::fs::rename(&final_path, &backup) {
                    cleanup_remaining();
                    let rb = txn.rollback();
                    return Err(combine_error(e.to_string(), rb));
                }
                Some(backup)
            } else {
                None
            };
            if let Err(e) = std::fs::rename(stage, &final_path) {
                let mut message = e.to_string();
                if let Some(backup) = &backup_path {
                    if let Err(re) = std::fs::rename(backup, &final_path) {
                        message = format!("{message} (restore backup failed: {re})");
                    }
                }
                cleanup_remaining();
                let rb = txn.rollback();
                return Err(combine_error(message, rb));
            }
            txn.applied.push(AppliedDocument {
                final_path,
                backup_path,
            });
        }
        Ok(txn)
    }

    pub(crate) fn rollback(&mut self) -> Result<(), String> {
        let mut errors = Vec::new();
        for doc in self.applied.drain(..).rev() {
            if let Err(e) = std::fs::remove_file(&doc.final_path) {
                if e.kind() != std::io::ErrorKind::NotFound {
                    errors.push(format!("remove {}: {e}", doc.final_path.display()));
                }
            }
            if let Some(backup) = doc.backup_path {
                if let Err(e) = std::fs::rename(&backup, &doc.final_path) {
                    errors.push(format!("restore {}: {e}", backup.display()));
                }
            }
        }
        self.finished = true;
        if errors.is_empty() {
            Ok(())
        } else {
            Err(errors.join("; "))
        }
    }

    pub(crate) fn commit(mut self) {
        for doc in self.applied.drain(..) {
            if let Some(backup) = doc.backup_path {
                let _ = std::fs::remove_file(backup);
            }
        }
        self.finished = true;
    }
}

impl Drop for DocumentRestoreTxn {
    fn drop(&mut self) {
        if !self.finished && !self.applied.is_empty() {
            let _ = self.rollback();
        }
    }
}

fn collect_legacy_raw(vault: &Vault) -> Result<Vec<(String, Vec<u8>)>, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    validate_entry_ids(vault)?;
    let mut raw_docs = Vec::new();
    for entry in &vault.entries {
        let Some(doc) = &entry.document else {
            continue;
        };
        if doc.file_data.is_empty() || doc.cid.is_some() {
            continue;
        }
        if let Ok(raw) = STANDARD.decode(&doc.file_data) {
            raw_docs.push((entry.id.clone(), raw));
        }
    }
    Ok(raw_docs)
}

fn encrypt_legacy_raw(
    raw_docs: Vec<(String, Vec<u8>)>,
    key: &[u8; 32],
) -> Result<Vec<DocumentWrite>, String> {
    raw_docs
        .into_iter()
        .map(|(entry_id, raw)| {
            let blob = encrypt_with_key(&raw, key)?;
            Ok(DocumentWrite { entry_id, blob })
        })
        .collect()
}

/// Cifra os documentos legados com a chave do vault (uso do restore real).
pub(crate) fn prepare_legacy_document_writes(
    vault: &Vault,
) -> Result<Vec<DocumentWrite>, String> {
    let raw_docs = collect_legacy_raw(vault)?;
    if raw_docs.is_empty() {
        return Ok(Vec::new());
    }
    let key = get_vault_key()?;
    encrypt_legacy_raw(raw_docs, &key)
}

/// Como `prepare_legacy_document_writes`, com a chave injetada no teste.
pub(crate) fn legacy_document_writes_with_key(
    vault: &Vault,
    key: &[u8; 32],
) -> Result<Vec<DocumentWrite>, String> {
    encrypt_legacy_raw(collect_legacy_raw(vault)?, key)
}

pub(crate) fn clear_legacy_file_data(vault: &mut Vault) {
    for entry in &mut vault.entries {
        if let Some(doc) = &mut entry.document {
            if !doc.file_data.is_empty() && doc.cid.is_none() {
                doc.file_data = String::new();
            }
        }
    }
}

pub(crate) fn documents_dir() -> Result<PathBuf, String> {
    crate::config::truthid_file_path("vault_documents")
}

/// Como `load_from`, com a gravação do documento legado injetada (o teste injeta uma que
/// falha sem tocar no `$HOME` real).
fn load_from_with(
    path: &std::path::Path,
    mut current_key: impl FnMut() -> Result<[u8; 32], String>,
    legacy_key: impl FnOnce() -> Result<[u8; 32], String>,
    mut write_document: impl FnMut(&str, &[u8]) -> Result<(), String>,
) -> Result<Vault, String> {
    if !path.exists() {
        return Ok(Vault::default());
    }
    let blob = crate::config::read_file(path)?;

    // Tenta decifrar com a chave nova (wallet-derived). Os campos de cartão são abertos
    // depois com a MESMA chave do arquivo: reler poderia trazer outra (keyring oscilando).
    let opened = current_key().and_then(|k| decrypt_with_key(&blob, &k).map(|json| (json, k)));
    let (json, file_key) = match opened {
        Ok(opened) => opened,
        Err(_) => {
            // Fallback: tenta chave legada (device-key) para migração
            if blob.len() < 28 {
                return Err("vault decrypt failed — blob corrupted or wrong key".to_string());
            }
            let legacy_key = legacy_key()?;
            let key = Key::<Aes256Gcm>::from_slice(&legacy_key);
            let cipher = Aes256Gcm::new(key);
            let nonce = Nonce::from_slice(&blob[..12]);
            let legacy_json = cipher
                .decrypt(nonce, &blob[12..])
                .map_err(|_| "vault decrypt failed — blob corrupted or wrong key".to_string())?;

            // Migração: recifra com a chave nova
            let new_key = current_key()
                .map_err(|_| "vault unlocked with legacy key but new key not found — connect wallet to migrate".to_string())?;
            let legacy_json = rewrap_card_fields(legacy_json, &legacy_key, &new_key)?;
            let new_cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&new_key));
            let new_nonce = Aes256Gcm::generate_nonce(&mut OsRng);
            let new_ciphertext = new_cipher
                .encrypt(&new_nonce, legacy_json.as_slice())
                .map_err(|_| "vault re-encrypt during migration failed".to_string())?;
            let mut new_blob = Vec::with_capacity(12 + new_ciphertext.len());
            new_blob.extend_from_slice(&new_nonce);
            new_blob.extend_from_slice(&new_ciphertext);
            crate::config::write_secret_file(path, &new_blob)?;

            (legacy_json, new_key)
        }
    };

    let mut vault: Vault = serde_json::from_slice(&json).map_err(|e| e.to_string())?;
    // Migração: vaults antigos tinham campo "profile" (string única) em vez de "profiles".
    for entry in &mut vault.entries {
        if entry.profiles.is_empty() && !entry.profile.is_empty() {
            entry.profiles = vec![std::mem::take(&mut entry.profile)];
        }
    }
    // Migração: vaults antigos não tinham profile_names — backfill a partir da
    // união das tags já em uso nas entradas (ver project/INDEX.md, Sessão 97).
    if vault.profile_names.is_empty() {
        let mut seen = Vec::new();
        for entry in &vault.entries {
            for p in &entry.profiles {
                if !seen.contains(p) {
                    seen.push(p.clone());
                }
            }
        }
        vault.profile_names = seen;
    }
    // Migração: canWriteVault morava num arquivo local separado
    // (~/.truthid/vault_permissions.json) — backfill único de lá pro campo
    // embutido no vault, pra o Mobile conseguir ler (ver project/INDEX.md,
    // Sessão 97). Best-effort: arquivo ausente ou corrompido só resulta em
    // lista vazia, não é erro fatal.
    if vault.device_permissions.is_empty() {
        let legacy_path =
            crate::config::truthid_file_path("vault_permissions.json").unwrap_or_default();
        if legacy_path.exists() {
            if let Ok(raw) = crate::config::read_text(&legacy_path) {
                if let Ok(legacy) = serde_json::from_str::<Vec<DeviceVaultPermission>>(&raw) {
                    vault.device_permissions = legacy;
                }
            }
        }
    }
    // Migração (Fase 15.7): documentos antigos guardavam o conteúdo embutido
    // em `file_data`; o helper escreve no cache local e limpa o campo.
    migrate_legacy_documents_with(&mut vault, &mut write_document)?;
    // Fase 15.8: decifra card_number/cvv — em memória, o resto do app
    // sempre vê texto plano (fallback automático pra entradas anteriores à
    // 15.8, ainda em claro no disco).
    decrypt_card_fields_with(&mut vault, &mut || Ok(file_key));
    Ok(vault)
}

/// P170: número e CVV têm uma camada própria de cifra dentro do arquivo, que a migração
/// também precisa trocar. Só mexe no campo que abre com a chave legada; o resto (texto em
/// claro antigo, outra chave) fica como está. Trabalha no `Value` para não perder campo que
/// a struct não conhece.
fn rewrap_card_fields(
    json: Vec<u8>,
    legacy_key: &[u8; 32],
    new_key: &[u8; 32],
) -> Result<Vec<u8>, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    let mut value: serde_json::Value = serde_json::from_slice(&json).map_err(|e| e.to_string())?;
    let mut changed = false;
    let entries = value.get_mut("entries").and_then(|e| e.as_array_mut());
    for entry in entries.into_iter().flatten() {
        let Some(card) = entry.get_mut("credit_card") else {
            continue;
        };
        for name in ["card_number", "cvv"] {
            let Some(field) = card.get_mut(name) else {
                continue;
            };
            let opened = field
                .as_str()
                .and_then(|text| STANDARD.decode(text).ok())
                .and_then(|blob| decrypt_with_key(&blob, legacy_key).ok());
            if let Some(plain) = opened {
                *field = STANDARD.encode(encrypt_with_key(&plain, new_key)?).into();
                changed = true;
            }
        }
    }
    if !changed {
        return Ok(json);
    }
    serde_json::to_vec(&value).map_err(|e| e.to_string())
}

// ---------------------------------------------------------------------------
// Cache local de documentos (Fase 15.7)
// ---------------------------------------------------------------------------

// Diretório onde o conteúdo cifrado de cada documento vive localmente, à
// parte do blob principal do vault — só um CID/hash aponta pra cá de dentro
// do vault.enc (ver `DocumentData::cid`/`content_hash`). Motivo: um
// documento grande não deve inflar o blob que é sincronizado a cada edição
// não relacionada (ver project/PHASE.md, 15.7).
fn document_path(entry_id: &str) -> Result<PathBuf, String> {
    validate_entry_id(entry_id)?;
    crate::config::truthid_file_path(&format!("vault_documents/{entry_id}.enc"))
}

/// Lê o blob cifrado do documento de uma entrada, se existir localmente.
/// `None` se essa entrada nunca teve conteúdo salvo neste device (ex:
/// documento adicionado em outro device, ainda não buscado por CID).
pub(crate) fn read_document_blob(entry_id: &str) -> Result<Option<Vec<u8>>, String> {
    let path = document_path(entry_id)?;
    // `exists()` daria `false` também num erro de permissão ou de disco.
    if !path.try_exists().map_err(|e| e.to_string())? {
        return Ok(None);
    }
    Ok(Some(crate::config::read_file(&path)?))
}

/// Cifra e grava o conteúdo em claro de um documento no cache local.
/// Retorna o blob cifrado (evita reler do disco pra computar o hash na hora
/// de pinar).
pub(crate) fn write_document_blob(entry_id: &str, plaintext: &[u8]) -> Result<Vec<u8>, String> {
    let blob = encrypt(plaintext)?;
    let path = document_path(entry_id)?;
    crate::config::write_secret_file(&path, &blob)?;
    Ok(blob)
}

/// Grava um blob **já cifrado** no cache local, sem recifrar — usado ao
/// buscar o conteúdo de um documento por CID (já vem cifrado do IPFS, ver
/// `vault_document_read` em `lib.rs`).
pub(crate) fn cache_document_blob_raw(entry_id: &str, encrypted: &[u8]) -> Result<(), String> {
    let path = document_path(entry_id)?;
    crate::config::write_secret_file(&path, encrypted)
}

/// Prefixo do erro de documento que não deu para obter; o nome dele vem depois.
/// A tela reconhece o prefixo (`services/rotateVaultKeyOnRevoke.ts`).
pub(crate) const DOCUMENT_UNAVAILABLE: &str = "DOCUMENT_UNAVAILABLE:";

/// Documento publicado cujo conteúdo não está neste computador.
pub(crate) struct MissingDocument {
    pub entry_id: String,
    pub name: String,
    pub cid: String,
    pub content_hash: Option<String>,
}

fn unavailable_error(name: &str) -> String {
    format!("{DOCUMENT_UNAVAILABLE}{name}")
}

fn document_label(document: &DocumentData) -> &str {
    if document.name.is_empty() {
        &document.file_name
    } else {
        &document.name
    }
}

/// Documentos já publicados (têm `cid`) sem cópia local. Os que nunca foram
/// publicados não têm de onde ser baixados.
pub(crate) fn missing_documents(
    vault: &Vault,
    has_local: impl Fn(&str) -> Result<bool, String>,
) -> Result<Vec<MissingDocument>, String> {
    let mut missing = Vec::new();
    for entry in &vault.entries {
        let Some(document) = &entry.document else {
            continue;
        };
        let Some(cid) = &document.cid else {
            continue;
        };
        if has_local(&entry.id)? {
            continue;
        }
        missing.push(MissingDocument {
            entry_id: entry.id.clone(),
            name: document_label(document).to_string(),
            cid: cid.clone(),
            content_hash: document.content_hash.clone(),
        });
    }
    Ok(missing)
}

/// Se o que foi baixado para `document` ainda pode ir para o cache: a entrada
/// continua apontando para o mesmo conteúdo e não apareceu cópia local. Entre a
/// lista e a gravação a pessoa pode ter anexado outro arquivo.
fn still_missing(vault: &Vault, document: &MissingDocument, has_local: bool) -> bool {
    !has_local
        && vault.entries.iter().any(|entry| {
            entry.id == document.entry_id
                && entry.document.as_ref().is_some_and(|d| {
                    d.cid.as_ref() == Some(&document.cid) && d.content_hash == document.content_hash
                })
        })
}

/// Grava no cache um documento baixado, se [`still_missing`]. Só na thread
/// principal: conferir e gravar não podem cruzar com uma edição.
pub(crate) fn cache_if_still_missing(
    document: &MissingDocument,
    blob: &[u8],
) -> Result<(), String> {
    let has_local = read_document_blob(&document.entry_id)?.is_some();
    if still_missing(&load()?, document, has_local) {
        cache_document_blob_raw(&document.entry_id, blob)?;
    }
    Ok(())
}

/// Baixa e guarda os documentos que faltam, antes de a rotação trocar a chave.
/// Qualquer um que não baixe, não confira com o hash publicado ou não decifre
/// com a chave atual interrompe: outro aparelho pode ainda abri-lo com a chave
/// que a rotação lhe tiraria. Sem o hash publicado, decifrar só prova que o que
/// veio é deste cofre, não que é deste documento.
pub(crate) async fn prefetch_documents<Fetch, Store>(
    missing: Vec<MissingDocument>,
    fetch: impl Fn(String) -> Fetch,
    decrypts: impl Fn(&[u8]) -> bool,
    store: impl Fn(MissingDocument, Vec<u8>) -> Store,
) -> Result<(), String>
where
    Fetch: std::future::Future<Output = Result<Vec<u8>, String>>,
    Store: std::future::Future<Output = Result<(), String>>,
{
    for document in missing {
        let blob = fetch(document.cid.clone()).await.map_err(|e| {
            eprintln!("could not download a document before the key rotation: {e}");
            unavailable_error(&document.name)
        })?;
        let corrupted = document
            .content_hash
            .as_ref()
            .is_some_and(|expected| crate::ipfs::keccak256_hex(&blob) != *expected);
        if corrupted || !decrypts(&blob) {
            return Err(unavailable_error(&document.name));
        }
        store(document, blob).await?;
    }
    Ok(())
}

/// Os documentos que a rotação recifra, já decifrados. Recusa se um publicado
/// estiver sem cópia local, ou se a cópia não decifrar: trocar a chave o
/// perderia.
fn documents_to_reencrypt(
    vault: &Vault,
    read: impl Fn(&str) -> Result<Option<Vec<u8>>, String>,
    decrypt: impl Fn(&[u8]) -> Result<Vec<u8>, String>,
) -> Result<Vec<(String, Vec<u8>)>, String> {
    let mut documents = Vec::new();
    for entry in &vault.entries {
        let Some(document) = &entry.document else {
            continue;
        };
        match read(&entry.id)? {
            Some(blob) => {
                let plaintext =
                    decrypt(&blob).map_err(|_| unavailable_error(document_label(document)))?;
                documents.push((entry.id.clone(), plaintext));
            }
            None if document.cid.is_some() => {
                return Err(unavailable_error(document_label(document)));
            }
            None => {}
        }
    }
    Ok(documents)
}

/// Todo documento ainda sem envio tem cópia local? Sem ela, o conteúdo de um
/// documento do formato antigo pode existir só na memória desta leitura.
pub(crate) fn unpinned_documents_are_cached(
    vault: &Vault,
    cached: impl Fn(&str) -> bool,
) -> bool {
    vault
        .entries
        .iter()
        .filter(|e| matches!(&e.document, Some(d) if d.cid.is_none()))
        .all(|e| cached(&e.id))
}

/// Decide se o conteúdo local de um documento precisa ser (re)pinado — `true`
/// se nunca foi pinado (`stored_hash` é `None`) ou se o hash do blob local
/// não bate com o último hash pinado. Evita rechamar `pin_vault` (rede) numa
/// publicação onde só outra entrada do vault mudou.
pub(crate) fn document_needs_pin(local_blob: &[u8], stored_hash: Option<&str>) -> bool {
    match stored_hash {
        None => true,
        Some(hash) => crate::ipfs::keccak256_hex(local_blob) != hash,
    }
}

// ---------------------------------------------------------------------------
// Cache local de entradas (Vault por-entrada) — espelha o cache de
// documentos acima, uma entrada por vez.
// ---------------------------------------------------------------------------

fn entry_blob_path(entry_id: &str) -> Result<PathBuf, String> {
    validate_entry_id(entry_id)?;
    crate::config::truthid_file_path(&format!("vault_entries/{entry_id}.enc"))
}

/// Cifra uma entrada individual (mesma cifra individual extra de
/// `card_number`/`cvv` que o vault inteiro já aplica em `save()`, ver
/// `entry_with_encrypted_card_fields`) e grava no cache local. Retorna o
/// blob cifrado, pra publicar sem reler do disco.
///
/// Sem contraparte de leitura por CID no Desktop hoje (`read_entry_blob`/
/// `cache_entry_blob_raw` como o Mobile tem) — o Desktop nunca busca o vault
/// remoto por CID, nem no formato legado (onboarding de device novo depende
/// de cópia transmitida no pareamento, gap pré-existente e fora de escopo
/// aqui). Só entra quando/se esse comando for construído.
pub(crate) fn write_entry_blob(entry_id: &str, entry: &VaultEntry) -> Result<Vec<u8>, String> {
    let blob = encrypt_entry(entry)?;
    let path = entry_blob_path(entry_id)?;
    crate::config::write_secret_file(&path, &blob)?;
    Ok(blob)
}

/// Confere se o blob cifrado em cache para [entry_id] é o que [content_hash]
/// descreve (mesmo keccak256) e ainda decifra exatamente para [entry]. O
/// publish usa isto para só reaproveitar a ref do último manifesto quando ela
/// corresponde ao cofre atual (um manifesto salvo numa tentativa que falhou
/// não ressuscita entrada apagada/revertida).
pub(crate) fn entry_blob_matches_ref(
    entry_id: &str,
    entry: &VaultEntry,
    content_hash: &str,
) -> Result<bool, String> {
    let path = entry_blob_path(entry_id)?;
    let blob = match std::fs::read(&path) {
        Ok(blob) => blob,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => return Err(e.to_string()),
    };
    entry_blob_bytes_match_ref(&blob, entry, content_hash)
}

fn entry_blob_bytes_match_ref(
    blob: &[u8],
    entry: &VaultEntry,
    content_hash: &str,
) -> Result<bool, String> {
    if !crate::ipfs::keccak256_hex(blob).eq_ignore_ascii_case(content_hash) {
        return Ok(false);
    }
    let json = match decrypt(blob) {
        Ok(json) => json,
        Err(_) => return Ok(false),
    };
    let cached: VaultEntry = match serde_json::from_slice(&json) {
        Ok(entry) => entry,
        Err(_) => return Ok(false),
    };
    let mut wrapped = Vault::default();
    wrapped.entries.push(cached);
    decrypt_card_fields_in_place(&mut wrapped);
    let cached = &wrapped.entries[0];
    Ok(serde_json::to_vec(entry).unwrap_or_default()
        == serde_json::to_vec(cached).unwrap_or_default())
}

// Serializa o vault, cifra e escreve em disco. Fase 15.8: card_number/cvv
// são cifrados individualmente numa cópia antes de serializar — o `&Vault`
// do caller nunca é mutado, continua em claro depois desta chamada.
pub(crate) fn save(vault: &Vault) -> Result<(), String> {
    let for_disk = vault_with_encrypted_card_fields(vault)?;
    let json = serde_json::to_vec(&for_disk).map_err(|e| e.to_string())?;
    let blob = encrypt(&json)?;
    let path = vault_path()?;
    crate::config::write_secret_file(&path, &blob)
}

// ---------------------------------------------------------------------------
// Cifra / decifra — formato: nonce(12) || ciphertext+tag(n+16)
// ---------------------------------------------------------------------------

// Núcleo puro (sem keyring) — extraído pra rotação de DEK poder cifrar sob
// uma chave que ainda não é a ativa, e pra ser testável sem tocar em
// keyring/filesystem (mesmo motivo de encrypt_bytes_for_device em lib.rs).
fn encrypt_with_key(plaintext: &[u8], key_bytes: &[u8; 32]) -> Result<Vec<u8>, String> {
    let key = Key::<Aes256Gcm>::from_slice(key_bytes);
    let cipher = Aes256Gcm::new(key);

    let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
    let ciphertext = cipher
        .encrypt(&nonce, plaintext)
        .map_err(|_| "vault encrypt failed".to_string())?;

    let mut blob = Vec::with_capacity(12 + ciphertext.len());
    blob.extend_from_slice(&nonce);
    blob.extend_from_slice(&ciphertext);
    Ok(blob)
}

fn decrypt_with_key(blob: &[u8], key_bytes: &[u8; 32]) -> Result<Vec<u8>, String> {
    if blob.len() < 28 {
        return Err("vault blob too short".to_string());
    }
    let key = Key::<Aes256Gcm>::from_slice(key_bytes);
    let cipher = Aes256Gcm::new(key);

    let nonce = Nonce::from_slice(&blob[..12]);
    cipher
        .decrypt(nonce, &blob[12..])
        .map_err(|_| "vault decrypt failed — blob corrupted or wrong key".to_string())
}

/// Texto fixo da recusa de `derive_vault_key_from_wallet` (P123 11c1). Não promete uma saída
/// ("assine com a wallet certa"): depois de uma rotação a chave guardada é aleatória e
/// nenhuma wallet a recria. Diz "o cofre e a chave não foram mudados" e não "nada foi mudado":
/// para calcular a chave legada o app pode gerar um `device.key` antes da recusa.
pub(crate) const DERIVED_KEY_DOES_NOT_OPEN_VAULT: &str = "the key derived from this wallet does not open the vault stored on this computer; the vault and its key were not changed";

/// Gravar `new_key` como vault key (e apagar o `vault.key`) deixa o `vault.enc` legível?
/// Sem cofre, ou com um arquivo pequeno demais para ser um cofre cifrado (nunca abriria,
/// e recusar travaria a derivação para sempre): sim. Se a chave nova o abre: sim (mesma
/// wallet). Se só a LEGADA (device) o abre: sim, é a migração do `load`. Senão: não, e quem
/// chama não grava nada. A chave legada só é calculada se a nova não abriu (calculá-la pode
/// gerar um `device.key`).
pub(crate) fn key_may_replace_stored(
    blob: Option<&[u8]>,
    new_key: &[u8; 32],
    legacy_key: impl FnOnce() -> Option<[u8; 32]>,
) -> bool {
    let Some(blob) = blob else {
        return true;
    };
    // `decrypt_with_key` recusa abaixo de 28 bytes (nonce de 12 + tag de 16).
    if blob.len() < 28 {
        return true;
    }
    decrypt_with_key(blob, new_key).is_ok()
        || legacy_key().is_some_and(|legacy| decrypt_with_key(blob, &legacy).is_ok())
}

pub(crate) fn encrypt(plaintext: &[u8]) -> Result<Vec<u8>, String> {
    encrypt_with_key(plaintext, &get_vault_key()?)
}

pub(crate) fn decrypt(blob: &[u8]) -> Result<Vec<u8>, String> {
    decrypt_with_key(blob, &get_vault_key()?)
}

// ---------------------------------------------------------------------------
// Rotação de DEK — chamada a partir de uma revogação de device (lib.rs)
// ---------------------------------------------------------------------------

/// Gera uma DEK nova (32 bytes aleatórios), pra rotação. Só gera — não troca
/// a chave ativa nem re-cifra nada (isso é `rotate_vault_key`, que recebe o
/// resultado desta função como parâmetro).
pub(crate) fn generate_vault_key() -> [u8; 32] {
    let mut key = [0u8; 32];
    rand::rngs::OsRng.fill_bytes(&mut key);
    key
}

/// Núcleo puro da rotação: recebe o vault já carregado (campos de cartão em
/// claro, como `load()` sempre devolve) e os documentos já decifrados,
/// devolve os bytes já cifrados sob a chave nova — vault.enc pronto pra
/// gravar e cada documento pronto pra gravar. Não toca em keyring nem
/// filesystem, só transforma bytes — testável sem tocar no vault de verdade
/// em disco (mesmo motivo de `vault_with_encrypted_card_fields` ser pura).
fn rotate_vault_key_bytes(
    vault: &Vault,
    documents: &[(String, Vec<u8>)],
    new_key: &[u8; 32],
) -> Result<(Vec<u8>, Vec<(String, Vec<u8>)>), String> {
    let for_disk = vault_with_encrypted_card_fields_with_key(vault, new_key)?;
    let json = serde_json::to_vec(&for_disk).map_err(|e| e.to_string())?;
    let vault_blob = encrypt_with_key(&json, new_key)?;

    let mut new_documents = Vec::with_capacity(documents.len());
    for (entry_id, plaintext) in documents {
        new_documents.push((entry_id.clone(), encrypt_with_key(plaintext, new_key)?));
    }

    Ok((vault_blob, new_documents))
}

/// Troca a chave ativa, regrava o cofre e os documentos sob ela e só então
/// descarta o baseline de publicação.
///
/// Se o cofre não é regravado, o `vault.enc` antigo está intacto (o `rename` é
/// o último passo que pode falhar) e o baseline fica. `previous` volta a ser a
/// chave ativa, a não ser que haja prova de que deixou de abrir o arquivo do
/// disco: restaurar nesse caso o trancaria.
///
/// `previous = None` quer dizer que a leitura estrita não devolveu chave, e
/// nada é gravado de volta. Sem chave guardada, o JSON do cofre abre pela chave
/// legada do `load()`, que também troca a chave dos campos de cartão (P170), mas
/// os documentos não têm esse caminho. Com chave guardada e o keyring sem
/// responder, a legada não abre o cofre.
///
/// Depois de regravado o cofre, a chave nova fica, e o baseline é descartado
/// mesmo que um documento falhe: ele está cifrado com a chave antiga, e mantê-lo
/// faria a publicação dar erro.
///
/// Não cobre queda do processo no meio:
/// - entre a troca da chave e a gravação do cofre, ele fica na chave antiga,
///   que já foi sobrescrita: ilegível neste computador;
/// - durante os documentos, parte deles fica na chave antiga;
/// - antes do descarte, sobra um baseline ilegível.
///
/// Se a volta da chave falhar, o erro devolvido é o da gravação, e o da volta só
/// sai no stderr. A volta também pode "dar certo" sem valer, se cair no arquivo
/// `vault.key` com o keyring ainda respondendo a chave nova.
fn commit_rotated_key(
    new_key: &[u8; 32],
    previous: Option<[u8; 32]>,
    mut set_key: impl FnMut(&[u8; 32]) -> Result<(), String>,
    opens_current_vault: impl FnOnce(&[u8; 32]) -> bool,
    write_vault: impl FnOnce() -> Result<(), String>,
    write_documents: impl FnOnce() -> Result<(), String>,
    discard_baseline: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    set_key(new_key)?;
    if let Err(write_error) = write_vault() {
        if let Some(old_key) = previous.filter(opens_current_vault) {
            if let Err(e) = set_key(&old_key) {
                eprintln!("could not restore the previous vault key: {e}");
            }
        }
        return Err(write_error);
    }
    let documents = write_documents();
    let discarded = discard_baseline();
    documents.and(discarded)
}

/// Se o `vault.enc` em `path` ainda abre com `key`. Arquivo que não se consegue
/// ler conta como "abre": não há prova de que a chave não serve.
fn may_open_with(path: &std::path::Path, key: &[u8; 32]) -> bool {
    std::fs::read(path).map_or(true, |blob| decrypt_with_key(&blob, key).is_ok())
}

/// Gera uma DEK nova e re-cifra tudo que hoje usa `get_vault_key()` sob ela:
/// o vault principal, campos de cartão e cada blob de documento por
/// entrada. Não publica nada on-chain nem distribui a chave pra outros
/// devices — isso é responsabilidade de quem chama (ver `lib.rs`, disparado
/// depois de uma `revokeDevice` bem-sucedida).
///
/// Ordem importa: lê e decifra tudo com a chave ATUAL (`load()`/`decrypt()`,
/// que usam `get_vault_key()`) e só troca a chave ativa (`set_vault_key`)
/// depois que a transformação pura (`rotate_vault_key_bytes`) já calculou os
/// bytes novos — trocar cedo demais faria qualquer leitura concorrente da
/// chave tentar decifrar dados antigos com a chave nova.
pub(crate) fn rotate_vault_key(new_key: &[u8; 32]) -> Result<(), String> {
    let vault = load()?; // decifra vault + campos de cartão com a chave atual

    let documents = documents_to_reencrypt(&vault, read_document_blob, decrypt)?;

    let (vault_blob, new_documents) = rotate_vault_key_bytes(&vault, &documents, new_key)?;

    // Lida depois do `load()`, que já deixou o cofre sob a chave guardada, se
    // houver uma.
    let previous = get_current_vault_key_strict().ok();
    let path = vault_path()?;

    // O baseline só fica inválido quando o cofre foi de fato regravado sob a
    // chave nova. Descartar antes (P94) deixava uma falha de set_vault_key ou da
    // gravação sem rotação e sem baseline: o próximo publish republicaria o
    // vault inteiro, pago, sem nada ter mudado.
    commit_rotated_key(
        new_key,
        previous,
        set_vault_key,
        |key| may_open_with(&path, key),
        || crate::config::write_secret_file(&path, &vault_blob),
        || {
            for (entry_id, blob) in new_documents {
                let doc_path = document_path(&entry_id)?;
                crate::config::write_secret_file(&doc_path, &blob)?;
            }
            Ok(())
        },
        discard_publish_baseline,
    )
}

fn entries_dir() -> Result<PathBuf, String> {
    crate::config::truthid_file_path("vault_entries")
}

/// Descarta tudo que registra "o que já foi publicado": `vault.meta.json`,
/// `vault.published.enc`, `vault.manifest.enc` e o cache `vault_entries/`.
///
/// Chamado por `rotate_vault_key`. O snapshot, o manifesto e as entradas em
/// cache são cifrados com a vault key; depois da rotação ficam ilegíveis, e
/// `vault_publish` (via `load_last_manifest`) propagava o erro de decifra
/// em vez de publicar. Os três são caches
/// re-deriváveis, então o certo é descartá-los — e o baseline vazio faz toda
/// entrada virar "Added", que é a republicação completa que uma rotação
/// exige (todo blob mudou de bytes).
///
/// O `vault.meta.json` sai junto de propósito: sem snapshot,
/// `pending_changes_from` cai nele, vê o hash do conteúdo batendo, responde
/// "0 pendentes" e ainda regrava o snapshot com a chave nova — o publish
/// seguinte não veria nada mudado e publicaria um manifesto sem entradas.
pub(crate) fn discard_publish_baseline() -> Result<(), String> {
    discard_publish_baseline_at(
        &[meta_path()?, published_snapshot_path()?, manifest_cache_path()?],
        &entries_dir()?,
    )
}

fn discard_publish_baseline_at(files: &[PathBuf], entries_dir: &std::path::Path) -> Result<(), String> {
    for file in files {
        match std::fs::remove_file(file) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e.to_string()),
        }
    }
    match std::fs::remove_dir_all(entries_dir) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.to_string()),
    }
}

// ---------------------------------------------------------------------------
// Cifra individual de card_number/cvv (Fase 15.8)
// ---------------------------------------------------------------------------
//
// Princípio único: card_number/cvv são SEMPRE texto plano na representação
// em memória (o resto do app nunca muda) e SEMPRE cifrados individualmente
// na representação em disco (vault.enc). O backup exportado os leva em
// claro dentro do envelope cifrado por senha (P168, ADR 0003). A
// fronteira entre as duas é só nos pontos de parse/serialize bruto de
// Vault — ver decrypt_card_fields_in_place (usado em load() e no reparse
// inline de vault_publish) e vault_with_encrypted_card_fields (usado em
// save()). Reusa a mesma vault key/cifra de
// encrypt()/decrypt() (mesmo precedente da 15.7 com documentos) — sem
// sub-chave derivada, ver justificativa em project/PHASE.md, 15.8.

fn encrypt_card_field(value: &str) -> Result<String, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    Ok(STANDARD.encode(encrypt(value.as_bytes())?))
}

// Variante pura (chave explícita) — usada pela rotação de DEK pra cifrar sob
// a chave nova antes dela virar a chave ativa.
fn encrypt_card_field_with_key(value: &str, key: &[u8; 32]) -> Result<String, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    Ok(STANDARD.encode(encrypt_with_key(value.as_bytes(), key)?))
}

// Para os testes de restore em `lib.rs` montarem um campo cifrado com uma
// chave qualquer (P168).
#[cfg(test)]
pub(crate) fn encrypt_card_field_for_test(value: &str, key: &[u8; 32]) -> String {
    encrypt_card_field_with_key(value, key).expect("cifrar o campo de teste")
}

/// Tenta decifrar um campo individualmente cifrado. Se falhar por qualquer
/// motivo (base64 inválido, blob curto demais, tag AEAD não bate), assume
/// que é uma entrada anterior à 15.8 (ainda em texto plano) e devolve o
/// valor como está — mesmo padrão de fallback que `load()` já usa pra
/// migrar a chave do vault (nova → legada), aqui pro formato do campo.
fn try_decrypt_card_field(value: &str) -> String {
    try_decrypt_card_field_with(value, &mut get_vault_key)
}

fn try_decrypt_card_field_with(
    value: &str,
    read_key: &mut impl FnMut() -> Result<[u8; 32], String>,
) -> String {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    let Ok(blob) = STANDARD.decode(value) else {
        return value.to_string();
    };
    match read_key().and_then(|k| decrypt_with_key(&blob, &k)) {
        Ok(plain) => String::from_utf8(plain).unwrap_or_else(|_| value.to_string()),
        Err(_) => value.to_string(),
    }
}

/// Menor campo cifrado possível: nonce(12) + tag(16). Um número de cartão ou CVV em
/// claro, lido como base64, não chega a isso.
const MIN_ENCRYPTED_CARD_FIELD_LEN: usize = 28;

/// P168: num cofre vindo de um backup, abre o número e o CVV que parecem cifrados, numa
/// passagem e com uma leitura da chave. P171: o que a chave atual não abre é tentado com
/// a chave legada deste computador (backup antigo feito antes de "Unlock vault"), pedida
/// só nesse caso. Os que nenhuma das duas decifra ficam vazios, e a função devolve `true`:
/// quem chama decide se aceita. Não obter a chave atual é erro, e não "não decifrou"; o
/// mesmo vale para a legada quando o keyring não responde (outra falha dela deixa o campo
/// ilegível). `key_source_ok` recusa antes de esvaziar quando a chave atual pode ser o
/// fallback de um keyring que não respondeu.
pub(crate) fn open_backup_card_fields(
    vault: &mut Vault,
    mut read_key: impl FnMut() -> Result<[u8; 32], String>,
    mut legacy_key: impl FnMut() -> Result<[u8; 32], String>,
    key_source_ok: impl Fn() -> Result<(), String>,
) -> Result<bool, String> {
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    let mut key: Option<[u8; 32]> = None;
    let mut legacy: Option<Result<[u8; 32], String>> = None;
    let mut blanked = false;
    for card in vault.entries.iter_mut().filter_map(|e| e.credit_card.as_mut()) {
        for field in [&mut card.card_number, &mut card.cvv] {
            let Ok(blob) = STANDARD.decode(field.as_str()) else {
                continue;
            };
            if blob.len() < MIN_ENCRYPTED_CARD_FIELD_LEN {
                continue;
            }
            let current = match key {
                Some(k) => k,
                None => *key.insert(read_key()?),
            };
            let opened = match decrypt_with_key(&blob, &current) {
                Ok(plain) => Some(plain),
                Err(_) => match legacy.get_or_insert_with(&mut legacy_key) {
                    Ok(old) => decrypt_with_key(&blob, old).ok(),
                    // A chave antiga pode estar no keyring que não respondeu: esvaziar
                    // perderia um campo que ela abriria.
                    Err(e) if e == crate::config::KEYRING_UNAVAILABLE_ERROR => {
                        return Err(e.clone());
                    }
                    Err(_) => None,
                },
            };
            match opened {
                Some(plain) => {
                    *field = String::from_utf8(plain)
                        .map_err(|_| "backup file has invalid vault contents".to_string())?;
                }
                None => {
                    key_source_ok()?;
                    field.clear();
                    blanked = true;
                }
            }
        }
    }
    Ok(blanked)
}

/// Decifra card_number/cvv de toda entrada tipo cartão, em memória. Chamado
/// por `load()` e pelo reparse inline de `vault_publish` (lib.rs) — este
/// último é crítico pra corretude, não só consistência: sem essa
/// normalização ali, o snapshot local de publish ficaria com os campos
/// cifrados (nonce novo a cada save) enquanto `pending_changes()` compara
/// contra `load()` (sempre em claro) — qualquer vault com cartão veria
/// "pendência fantasma" pra sempre.
pub(crate) fn decrypt_card_fields_in_place(vault: &mut Vault) {
    decrypt_card_fields_with(vault, &mut get_vault_key);
}

fn decrypt_card_fields_with(
    vault: &mut Vault,
    read_key: &mut impl FnMut() -> Result<[u8; 32], String>,
) {
    for entry in &mut vault.entries {
        if let Some(card) = &mut entry.credit_card {
            card.card_number = try_decrypt_card_field_with(&card.card_number, read_key);
            card.cvv = try_decrypt_card_field_with(&card.cvv, read_key);
        }
    }
}

/// Cifra card_number/cvv individualmente numa CÓPIA do vault, pra
/// serialização em disco — nunca muta o `&Vault` do caller.
pub(crate) fn vault_with_encrypted_card_fields(vault: &Vault) -> Result<Vault, String> {
    let mut copy = vault.clone();
    for entry in &mut copy.entries {
        if let Some(card) = &mut entry.credit_card {
            card.card_number = encrypt_card_field(&card.card_number)?;
            card.cvv = encrypt_card_field(&card.cvv)?;
        }
    }
    Ok(copy)
}

// Variante pura (chave explícita) — mesmo motivo de encrypt_card_field_with_key.
fn vault_with_encrypted_card_fields_with_key(vault: &Vault, key: &[u8; 32]) -> Result<Vault, String> {
    let mut copy = vault.clone();
    for entry in &mut copy.entries {
        if let Some(card) = &mut entry.credit_card {
            card.card_number = encrypt_card_field_with_key(&card.card_number, key)?;
            card.cvv = encrypt_card_field_with_key(&card.cvv, key)?;
        }
    }
    Ok(copy)
}

// ---------------------------------------------------------------------------
// Cifra / decifra por entrada (Vault por-entrada) e do manifesto
// ---------------------------------------------------------------------------

/// Prefixo mágico ASCII "TIDM1" — só em blobs de manifesto, nunca em blobs
/// de entrada nem no vault legado inteiro. Permite a um leitor decidir "isso
/// é um manifesto ou o vault inteiro (formato antigo)?" só olhando os
/// primeiros bytes, sem gastar uma decifra.
pub(crate) const MANIFEST_MAGIC: &[u8; 5] = b"TIDM1";

/// Sem contraparte de leitura (`decrypt_manifest`) no Desktop hoje — mesmo
/// motivo de `write_entry_blob`: o Desktop nunca busca o vault remoto por
/// CID. Entra junto quando/se esse comando for construído (o Mobile já tem
/// o equivalente, `VaultRepository.tryDecodeManifest`, usado no sync real).
pub(crate) fn encrypt_manifest(manifest: &VaultManifest) -> Result<Vec<u8>, String> {
    let json = serde_json::to_vec(manifest).map_err(|e| e.to_string())?;
    let mut blob = encrypt(&json)?;
    let mut out = Vec::with_capacity(MANIFEST_MAGIC.len() + blob.len());
    out.extend_from_slice(MANIFEST_MAGIC);
    out.append(&mut blob);
    Ok(out)
}

// Cifra uma entrada numa CÓPIA (mesma cifra individual extra de
// card_number/cvv que vault_with_encrypted_card_fields já aplica ao vault
// inteiro) — nunca muta a `&VaultEntry` do caller.
fn entry_with_encrypted_card_fields(entry: &VaultEntry) -> Result<VaultEntry, String> {
    let mut copy = entry.clone();
    if let Some(card) = &mut copy.credit_card {
        card.card_number = encrypt_card_field(&card.card_number)?;
        card.cvv = encrypt_card_field(&card.cvv)?;
    }
    Ok(copy)
}

/// Sem contraparte de leitura (`decrypt_entry`) no Desktop hoje, mesmo
/// motivo de `encrypt_manifest`/`write_entry_blob`.
pub(crate) fn encrypt_entry(entry: &VaultEntry) -> Result<Vec<u8>, String> {
    let for_disk = entry_with_encrypted_card_fields(entry)?;
    let json = serde_json::to_vec(&for_disk).map_err(|e| e.to_string())?;
    encrypt(&json)
}

// ---------------------------------------------------------------------------
// Publicação — rastreia versão publicada vs. versão local
// ---------------------------------------------------------------------------

fn meta_path() -> Result<PathBuf, String> {
    crate::config::truthid_file_path("vault.meta.json")
}

fn published_snapshot_path() -> Result<PathBuf, String> {
    crate::config::truthid_file_path("vault.published.enc")
}

// Cópia cifrada (mesma chave do vault.enc) do conteúdo publicado pela última
// vez — usada por `pending_changes` pra diffar entrada por entrada, em vez
// de só comparar hash global. Retorna None se ainda não existe (vault nunca
// publicado desde que este mecanismo foi introduzido, Sessão 139).
fn load_published_snapshot() -> Result<Option<Vault>, String> {
    let path = published_snapshot_path()?;
    if !path.exists() {
        return Ok(None);
    }
    let blob = crate::config::read_file(&path)?;
    let json = decrypt(&blob)?;
    let vault: Vault = serde_json::from_slice(&json).map_err(|e| e.to_string())?;
    Ok(Some(vault))
}

fn save_published_snapshot(vault: &Vault) -> Result<(), String> {
    let json = serde_json::to_vec(vault).map_err(|e| e.to_string())?;
    let blob = encrypt(&json)?;
    let path = published_snapshot_path()?;
    crate::config::write_secret_file(&path, &blob)
}

/// Conta mudanças reais de conteúdo entre o vault atual e o último snapshot
/// publicado — cada entrada adicionada/removida/modificada conta 1, idem pra
/// permissão de device e nome de perfil. Achado da Sessão 139: o diff por
/// hash global (Sessão 138) só zera quando o vault volta 100% idêntico ao
/// publicado — com qualquer outra pendência real no meio (ex: uma entrada
/// nova ainda não publicada), o toggle de favorito voltava a "vazar" porque
/// caía no diff por `version`, que é monotônica e nunca cancela. Diff por
/// entrada resolve isso pra qualquer combinação, sem depender de `version`.
/// Extraído de `diff_count` (entradas adicionadas/modificadas/removidas por
/// id) — devolve os ids + tipo de mudança em vez de só contar. Reaproveitado
/// por `diff_count` (que soma `.len()`, comportamento/assinatura pública
/// inalterados).
fn diff_entries_detailed(current: &Vault, published: &Vault) -> Vec<(String, EntryDiffKind)> {
    use std::collections::HashMap;

    let published_by_id: HashMap<&str, &VaultEntry> = published
        .entries
        .iter()
        .map(|e| (e.id.as_str(), e))
        .collect();
    let current_by_id: HashMap<&str, &VaultEntry> =
        current.entries.iter().map(|e| (e.id.as_str(), e)).collect();

    let mut result = Vec::new();
    for (id, entry) in &current_by_id {
        match published_by_id.get(id) {
            None => result.push((id.to_string(), EntryDiffKind::Added)),
            Some(prev) => {
                if serde_json::to_vec(entry).unwrap_or_default()
                    != serde_json::to_vec(prev).unwrap_or_default()
                {
                    result.push((id.to_string(), EntryDiffKind::Modified));
                }
            }
        }
    }
    for id in published_by_id.keys() {
        if !current_by_id.contains_key(id) {
            result.push((id.to_string(), EntryDiffKind::Removed));
        }
    }
    result
}

fn diff_count(current: &Vault, published: &Vault) -> u64 {
    use std::collections::{HashMap, HashSet};

    let mut count = diff_entries_detailed(current, published).len() as u64;

    let published_perms: HashMap<String, bool> = published
        .device_permissions
        .iter()
        .map(|p| (p.pub_key.to_lowercase(), p.can_write))
        .collect();
    let current_perms: HashMap<String, bool> = current
        .device_permissions
        .iter()
        .map(|p| (p.pub_key.to_lowercase(), p.can_write))
        .collect();
    for (key, can_write) in &current_perms {
        match published_perms.get(key) {
            None => count += 1,
            Some(prev) if prev != can_write => count += 1,
            _ => {}
        }
    }
    for key in published_perms.keys() {
        if !current_perms.contains_key(key) {
            count += 1;
        }
    }

    let published_profiles: HashSet<&String> = published.profile_names.iter().collect();
    let current_profiles: HashSet<&String> = current.profile_names.iter().collect();
    count += current_profiles.difference(&published_profiles).count() as u64;
    count += published_profiles.difference(&current_profiles).count() as u64;

    count
}

/// Assinatura do conteúdo do vault (tudo, exceto `version`) — usada por
/// `pending_changes` pra distinguir "conteúdo diferente do publicado" de "só
/// a versão local subiu". Achado da Sessão 136: favoritar+desfavoritar bumpa
/// version duas vezes mas devolve o conteúdo exato de antes (`set_favorite`
/// preserva `updated_at` de propósito), e a versão sozinha nunca "cancela".
/// Serialização de struct é determinística (ordem de campo fixa do serde),
/// então o hash é estável pro mesmo conteúdo.
fn content_signature(vault: &Vault) -> String {
    #[derive(Serialize)]
    struct Signable<'a> {
        entries: &'a [VaultEntry],
        profile_names: &'a [String],
        device_permissions: &'a [DeviceVaultPermission],
    }
    let signable = Signable {
        entries: &vault.entries,
        profile_names: &vault.profile_names,
        device_permissions: &vault.device_permissions,
    };
    let json = serde_json::to_vec(&signable).unwrap_or_default();
    hex::encode(Sha256::digest(&json))
}

/// Persiste a versão + assinatura de conteúdo do vault que acabou de ser
/// publicado no IPFS, e um snapshot cifrado do conteúdo pra diff futuro
/// (`diff_count`). O meta antigo (hash+version) continua sendo escrito só
/// como fallback pra vaults que ainda não tiverem o snapshot novo (ver
/// `pending_changes`).
///
/// Recebe o vault que foi de fato publicado (em vez de reler do disco) —
/// achado da Sessão 153 (M3, mesmo TOCTOU achado no Mobile pelo
/// `/code-review high`): entre o `vault_publish` ler o blob e chamar isto
/// aqui existe um `.await` de rede (pin no IPFS); reler o disco depois
/// capturava qualquer edição feita nesse meio-tempo como se já tivesse sido
/// publicada.
pub(crate) fn mark_published(version: u64, published_vault: &Vault) -> Result<(), String> {
    // Achado #8 do /code-review (Sessão 140): o snapshot vai primeiro, de
    // propósito. `pending_changes_from` sempre prefere o snapshot quando ele
    // existe (o meta.json só é olhado como fallback pra vaults sem snapshot
    // ainda) — se o processo morrer entre as duas escritas, gravar o
    // snapshot primeiro garante que o diff por entrada já reflete a
    // publicação real mesmo com o meta.json ainda desatualizado (que nesse
    // ponto já é irrelevante, o snapshot ganha). Na ordem antiga (meta
    // primeiro), o mesmo crash deixava `pending_changes()` comparando contra
    // um snapshot velho e superestimando o que ainda faltava publicar, com o
    // meta.json (nunca mais olhado depois que um snapshot existe) mentindo
    // "já publicado" sem efeito nenhum.
    save_published_snapshot(published_vault)?;

    let path = meta_path()?;
    let meta = serde_json::json!({
        "last_published_version": version,
        "last_published_content_hash": content_signature(published_vault),
    });
    crate::config::write_secret_file(
        &path,
        serde_json::to_string(&meta).map_err(|e| e.to_string())?.as_bytes(),
    )
}

/// Retorna quantas mudanças de conteúdo o vault local tem em relação ao
/// último publicado no IPFS. 0 = nada pendente.
pub(crate) fn pending_changes() -> Result<u64, String> {
    pending_changes_from(&load()?)
}

/// Mesmo que `pending_changes()`, mas recebe o vault já carregado —
/// evita um reload+decrypt redundante quando o caller já tem o vault
/// em memória (ex: `vault_load_all`).
pub(crate) fn pending_changes_from(vault: &Vault) -> Result<u64, String> {
    if let Some(snapshot) = load_published_snapshot()? {
        return Ok(diff_count(vault, &snapshot));
    }
    let path = meta_path()?;
    if !path.exists() {
        // Achado #1 do /code-review (Sessão 140): nunca publicado, nem no
        // esquema antigo — não existe baseline nenhum, então `vault.version`
        // cru reproduzia o mesmo bug que `diff_count` (Sessão 139) já tinha
        // corrigido pro caso "já publicado ao menos uma vez": version é
        // monotônica e não cancela um toggle (favoritar+desfavoritar, por
        // exemplo) antes do primeiro publish. O baseline correto pra "nunca
        // publicado" é um vault vazio — `diff_count` já sabe comparar contra
        // isso sem depender de `version`.
        return Ok(diff_count(vault, &Vault::default()));
    }
    // Fallback pra vaults publicados entre as Sessões 138 e 139 (hash+version
    // no meta.json, mas sem snapshot local ainda pra diff por entrada).
    let raw = crate::config::read_text(&path)?;
    let val: serde_json::Value = serde_json::from_str(&raw).map_err(|e| e.to_string())?;
    if val["last_published_content_hash"].as_str() == Some(content_signature(vault).as_str()) {
        // Achado #4 do /code-review (Sessão 140): sem isto, este branch podia
        // nunca migrar pro esquema novo até o próximo publish de verdade
        // (que pode não acontecer tão cedo) — toda chamada repetia o mesmo
        // fallback impreciso indefinidamente. O conteúdo atual bate byte a
        // byte com o que foi publicado da última vez, então já sabemos
        // exatamente o que gravar como snapshot — migra na hora. Best-effort
        // (`let _`): uma falha de escrita aqui não pode quebrar uma leitura
        // que já tem a resposta certa (0).
        let _ = save_published_snapshot(vault);
        return Ok(0);
    }
    let last = val["last_published_version"].as_u64().unwrap_or(0);
    Ok(vault.version.saturating_sub(last))
}

fn manifest_cache_path() -> Result<PathBuf, String> {
    crate::config::truthid_file_path("vault.manifest.enc")
}

/// Último manifesto conhecido deste device: aplicado no sync ou montado
/// para publicação (publish). No publish é salvo antes do upload do
/// manifesto, então pode refletir um envio que ainda não virou publicação
/// on-chain; o marcador de "publicado" é o snapshot (`mark_published`).
/// Baseline pra diffar contra o manifesto remoto novo (sync); o publish só
/// reaproveita uma ref depois de `entry_blob_matches_ref` contra o cofre.
pub(crate) fn load_last_manifest() -> Result<Option<VaultManifest>, String> {
    let path = manifest_cache_path()?;
    if !path.exists() {
        return Ok(None);
    }
    let blob = crate::config::read_file(&path)?;
    let json = decrypt(&blob)?;
    Ok(Some(
        serde_json::from_slice(&json).map_err(|e| e.to_string())?,
    ))
}

pub(crate) fn save_last_manifest(manifest: &VaultManifest) -> Result<(), String> {
    let json = serde_json::to_vec(manifest).map_err(|e| e.to_string())?;
    let blob = encrypt(&json)?;
    let path = manifest_cache_path()?;
    crate::config::write_secret_file(&path, &blob)
}

pub(crate) fn build_manifest(
    vault: &Vault,
    entry_refs: &std::collections::HashMap<String, ManifestEntryRef>,
) -> VaultManifest {
    VaultManifest {
        version: 1,
        vault_version: vault.version,
        entries: entry_refs.clone(),
        profile_names: vault.profile_names.clone(),
        device_permissions: vault.device_permissions.clone(),
    }
}

// ---------------------------------------------------------------------------
// Testes
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    // --- P123 11c1: a derivação só sobrescreve a vault key se o cofre continua legível ---
    // Depois de uma revogação a DEK guardada é ALEATÓRIA (`generate_vault_key`): nenhuma
    // wallet a recria, então derivar por cima dela destruiria o cofre. Blobs reais (cifrados
    // com `encrypt_with_key`); o chamador fino (ler o `vault.enc`, passar o legado) não é
    // exercido aqui: limite 11c7.
    #[test]
    fn key_may_replace_stored_only_when_the_vault_stays_readable() {
        let derivada = [1u8; 32];
        let legada = [2u8; 32];
        let aleatoria = [3u8; 32];
        let com_derivada = encrypt_with_key(b"cofre", &derivada).unwrap();
        let com_legada = encrypt_with_key(b"cofre", &legada).unwrap();
        let com_aleatoria = encrypt_with_key(b"cofre", &aleatoria).unwrap();
        let curto = vec![0u8; 27];
        let limite = vec![0u8; 28];
        let casos: [(&str, Option<&[u8]>, Option<[u8; 32]>, bool); 7] = [
            ("sem cofre", None, Some(legada), true),
            ("a chave derivada abre", Some(&com_derivada), Some(legada), true),
            ("só a legada abre (migração)", Some(&com_legada), Some(legada), true),
            ("cofre da DEK aleatória, legada disponível", Some(&com_aleatoria), Some(legada), false),
            ("cofre da DEK aleatória, sem legada", Some(&com_aleatoria), None, false),
            ("arquivo de 27 bytes não é um cofre", Some(&curto), None, true),
            ("28 bytes já é tamanho de cofre (e não abre)", Some(&limite), None, false),
        ];
        let mut errados: Vec<String> = Vec::new();
        for (nome, blob, legacy, esperado) in casos {
            let out = key_may_replace_stored(blob, &derivada, || legacy);
            if out != esperado {
                errados.push(format!("{nome}: {out}, esperado {esperado}"));
            }
        }
        assert!(errados.is_empty(), "{errados:#?}");
    }

    // A chave legada só é calculada se a derivada não abriu o cofre.
    #[test]
    fn key_may_replace_stored_computes_the_legacy_key_only_when_the_derived_one_fails() {
        let derivada = [1u8; 32];
        let blob_derivada = encrypt_with_key(b"cofre", &derivada).unwrap();
        let blob_outra = encrypt_with_key(b"cofre", &[3u8; 32]).unwrap();
        let curto = [0u8; 27];
        let calculos = std::cell::Cell::new(0u32);
        let legada = || {
            calculos.set(calculos.get() + 1);
            None
        };
        let mut errados: Vec<String> = Vec::new();
        for (nome, blob, esperado) in [
            ("sem cofre", None, 0),
            ("a derivada abre", Some(blob_derivada.as_slice()), 0),
            ("arquivo curto", Some(curto.as_slice()), 0),
            ("a derivada não abre", Some(blob_outra.as_slice()), 1),
        ] {
            calculos.set(0);
            let _ = key_may_replace_stored(blob, &derivada, legada);
            if calculos.get() != esperado {
                errados.push(format!("{nome}: legada calculada {}x, esperado {esperado}", calculos.get()));
            }
        }
        assert!(errados.is_empty(), "{errados:#?}");
    }

    // --- gravação em disco (P115.5) ---
    // Vigia por texto, não por comportamento: as funções que gravam calculam o
    // caminho a partir de `$HOME`, que os testes não mudam. O que o gravador
    // faz (atômico, 0600) é testado em `config.rs`. É rede contra erro
    // acidental neste arquivo: não vê um apelido por `use` nem gravação feita
    // em outro módulo.

    #[test]
    fn production_writes_go_through_the_atomic_secret_writer() {
        const OTHER_WRITERS: [&str; 7] = [
            "write_file(",
            "fs::write(",
            "fs::copy(",
            "File::create(",
            "OpenOptions",
            "write_file_atomic(",
            "save_json(",
        ];
        let (production, _) = include_str!("vault.rs")
            .split_once("\nmod tests {")
            .expect("o módulo de testes marca o fim do código de produção");

        let direct: Vec<String> = production
            .lines()
            .enumerate()
            .filter(|(_, l)| !l.trim_start().starts_with("//"))
            .filter(|(_, l)| OTHER_WRITERS.iter().any(|w| l.contains(w)))
            .map(|(i, l)| format!("{}: {}", i + 1, l.trim()))
            .collect();
        assert!(direct.is_empty(), "gravação direta em vault.rs: {direct:#?}");

        // 10 originais + o stage do restore de documento legado (P160.10/P169).
        assert_eq!(production.matches("config::write_secret_file(").count(), 11);
    }

    #[tokio::test]
    async fn the_publish_lock_is_held_until_the_work_ends() {
        use std::time::Duration;
        use tokio::sync::oneshot;

        let (entered, inside) = oneshot::channel();
        let (release, released) = oneshot::channel::<()>();
        let first = tokio::spawn(with_publish_lock(async move {
            entered.send(()).unwrap();
            released.await.unwrap();
        }));
        inside.await.unwrap();

        let second = tokio::time::timeout(Duration::from_millis(50), with_publish_lock(async {}));
        assert!(
            second.await.is_err(),
            "o segundo trabalho rodou junto com o primeiro"
        );

        release.send(()).unwrap();
        first.await.unwrap();
        let third = tokio::time::timeout(Duration::from_secs(5), with_publish_lock(async {}));
        assert!(third.await.is_ok(), "a trava não voltou depois do trabalho");
    }

    // --- rotação: a chave antiga volta se o cofre não for regravado ---

    const NEW_KEY: [u8; 32] = [2u8; 32];
    const OLD_KEY: [u8; 32] = [1u8; 32];

    /// Uma rotação com o resultado de cada passo escolhido pelo teste.
    struct Rotation {
        previous: Option<[u8; 32]>,
        previous_opens_vault: bool,
        refused: Option<[u8; 32]>,
        vault: Result<(), String>,
        documents: Result<(), String>,
        discard: Result<(), String>,
    }

    impl Default for Rotation {
        fn default() -> Self {
            Rotation {
                previous: Some(OLD_KEY),
                previous_opens_vault: true,
                refused: None,
                vault: Ok(()),
                documents: Ok(()),
                discard: Ok(()),
            }
        }
    }

    /// Devolve o resultado e os passos que rodaram, em ordem.
    fn run_commit(r: Rotation) -> (Result<(), String>, Vec<&'static str>) {
        let steps = std::cell::RefCell::new(Vec::new());
        let step = |name: &'static str| steps.borrow_mut().push(name);
        let result = commit_rotated_key(
            &NEW_KEY,
            r.previous,
            |key| {
                let old = *key == OLD_KEY;
                if r.refused == Some(*key) {
                    step(if old { "refused:old" } else { "refused:new" });
                    return Err("keyring refused".to_string());
                }
                step(if old { "key:old" } else { "key:new" });
                Ok(())
            },
            |_| {
                step("opens");
                r.previous_opens_vault
            },
            || {
                step("vault");
                r.vault
            },
            || {
                step("documents");
                r.documents
            },
            || {
                step("discard");
                r.discard
            },
        );
        (result, steps.into_inner())
    }

    fn disk_full() -> Result<(), String> {
        Err("disk full".to_string())
    }

    #[test]
    fn rotation_discards_the_baseline_only_after_vault_and_documents() {
        let (result, steps) = run_commit(Rotation::default());
        assert_eq!(result, Ok(()));
        assert_eq!(steps, ["key:new", "vault", "documents", "discard"]);
    }

    #[test]
    fn rotation_restores_the_old_key_and_keeps_the_baseline_when_the_vault_write_fails() {
        let (result, steps) = run_commit(Rotation {
            vault: disk_full(),
            ..Default::default()
        });
        assert_eq!(result, disk_full());
        assert_eq!(steps, ["key:new", "vault", "opens", "key:old"]);
    }

    #[test]
    fn rotation_keeps_the_new_key_when_the_old_one_no_longer_opens_the_vault() {
        let (result, steps) = run_commit(Rotation {
            vault: disk_full(),
            previous_opens_vault: false,
            ..Default::default()
        });
        assert_eq!(result, disk_full());
        assert_eq!(steps, ["key:new", "vault", "opens"]);
    }

    #[test]
    fn rotation_stores_nothing_back_when_no_key_was_stored() {
        let (result, steps) = run_commit(Rotation {
            previous: None,
            vault: disk_full(),
            ..Default::default()
        });
        assert_eq!(result, disk_full());
        assert_eq!(steps, ["key:new", "vault"]);
    }

    #[test]
    fn rotation_touches_nothing_when_the_new_key_is_refused() {
        let (result, steps) = run_commit(Rotation {
            refused: Some(NEW_KEY),
            ..Default::default()
        });
        assert_eq!(result, Err("keyring refused".to_string()));
        assert_eq!(steps, ["refused:new"]);
    }

    #[test]
    fn rotation_reports_the_write_error_when_the_restore_also_fails() {
        let (result, steps) = run_commit(Rotation {
            vault: disk_full(),
            refused: Some(OLD_KEY),
            ..Default::default()
        });
        assert_eq!(result, disk_full());
        assert_eq!(steps, ["key:new", "vault", "opens", "refused:old"]);
    }

    #[test]
    fn rotation_discards_the_baseline_even_when_a_document_fails() {
        let (result, steps) = run_commit(Rotation {
            documents: disk_full(),
            discard: Err("denied".to_string()),
            ..Default::default()
        });
        assert_eq!(result, disk_full());
        assert_eq!(steps, ["key:new", "vault", "documents", "discard"]);
    }

    #[test]
    fn rotation_keeps_the_new_key_when_only_the_discard_fails() {
        let (result, steps) = run_commit(Rotation {
            discard: Err("denied".to_string()),
            ..Default::default()
        });
        assert_eq!(result, Err("denied".to_string()));
        assert_eq!(steps, ["key:new", "vault", "documents", "discard"]);
    }

    #[test]
    fn a_vault_file_is_only_opened_by_its_own_key() {
        let dir = std::env::temp_dir().join("truthid_vault_may_open_with");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("vault.enc");
        // Sem arquivo não dá para afirmar que a chave não serve.
        assert!(may_open_with(&path, &OLD_KEY));

        std::fs::write(&path, encrypt_with_key(b"vault", &OLD_KEY).unwrap()).unwrap();
        assert!(may_open_with(&path, &OLD_KEY));
        assert!(!may_open_with(&path, &NEW_KEY));
    }

    // --- testes de cifra (13.3) ---

    #[test]
    fn roundtrip_empty() {
        let blob = encrypt(b"").unwrap();
        let plain = decrypt(&blob).unwrap();
        assert_eq!(plain, b"");
    }

    #[test]
    fn roundtrip_json() {
        let original = br#"{"site":"github.com","user":"fab","password":"s3cr3t"}"#;
        let blob = encrypt(original).unwrap();
        let plain = decrypt(&blob).unwrap();
        assert_eq!(plain, original);
    }

    #[test]
    fn different_nonce_each_call() {
        let blob1 = encrypt(b"same").unwrap();
        let blob2 = encrypt(b"same").unwrap();
        assert_ne!(blob1, blob2);
        assert_eq!(decrypt(&blob1).unwrap(), b"same");
        assert_eq!(decrypt(&blob2).unwrap(), b"same");
    }

    #[test]
    fn tampered_blob_fails() {
        let mut blob = encrypt(b"sensitive").unwrap();
        blob[15] ^= 0xFF;
        assert!(decrypt(&blob).is_err());
    }

    #[test]
    fn blob_too_short_fails() {
        assert!(decrypt(&[0u8; 10]).is_err());
    }

    // --- testes de rotação de DEK (núcleo puro, sem tocar em disco/keyring
    // real — rotate_vault_key_bytes existe justamente pra isso ser possível.
    // rotate_vault_key em si, que chama load()/save() de verdade, não é
    // testada aqui de propósito: tocaria o vault real do dev machine, mesma
    // razão de load()/save() não terem teste unitário direto hoje) ---

    #[test]
    fn rotate_vault_key_bytes_new_key_decrypts_to_same_vault() {
        let mut vault = Vault::default();
        vault.entries.push(make_entry("id1", "github.com"));
        let old_key = [1u8; 32];
        let new_key = [2u8; 32];

        let (vault_blob, _docs) = rotate_vault_key_bytes(&vault, &[], &new_key).unwrap();

        let plain = decrypt_with_key(&vault_blob, &new_key).unwrap();
        let roundtripped: Vault = serde_json::from_slice(&plain).unwrap();
        assert_eq!(roundtripped.entries.len(), 1);
        assert_eq!(roundtripped.entries[0].site, "github.com");

        // A chave antiga não decifra mais o blob novo.
        assert!(decrypt_with_key(&vault_blob, &old_key).is_err());
    }

    #[test]
    fn rotate_vault_key_bytes_reencrypts_documents() {
        let vault = Vault::default();
        let new_key = [3u8; 32];
        let documents = vec![("doc1".to_string(), b"conteudo do documento".to_vec())];

        let (_vault_blob, new_documents) =
            rotate_vault_key_bytes(&vault, &documents, &new_key).unwrap();

        assert_eq!(new_documents.len(), 1);
        assert_eq!(new_documents[0].0, "doc1");
        let plain = decrypt_with_key(&new_documents[0].1, &new_key).unwrap();
        assert_eq!(plain, b"conteudo do documento");
    }

    #[test]
    fn rotate_vault_key_bytes_reencrypts_card_fields_under_new_key() {
        use base64::{engine::general_purpose::STANDARD, Engine as _};

        let mut vault = Vault::default();
        vault.entries.push(make_credit_card_entry("id1"));
        let new_key = [4u8; 32];

        let (vault_blob, _docs) = rotate_vault_key_bytes(&vault, &[], &new_key).unwrap();

        let plain = decrypt_with_key(&vault_blob, &new_key).unwrap();
        let roundtripped: Vault = serde_json::from_slice(&plain).unwrap();
        let stored_number = &roundtripped.entries[0].credit_card.as_ref().unwrap().card_number;
        // No disco, card_number fica cifrado individualmente sob a chave
        // nova — não em claro.
        assert_ne!(stored_number, "4111111111111111");

        // E decifra de volta corretamente só com a chave nova (não com
        // qualquer outra) — prova que a rotação também cobriu os campos de
        // cartão, não só o corpo principal do vault.
        let field_blob = STANDARD.decode(stored_number).unwrap();
        let field_plain = decrypt_with_key(&field_blob, &new_key).unwrap();
        assert_eq!(String::from_utf8(field_plain).unwrap(), "4111111111111111");
        assert!(decrypt_with_key(&field_blob, &[9u8; 32]).is_err());
    }

    // --- baseline de publicação após rotação (P89) ---
    // Sem tocar em `$HOME` nem no keyring (mesma regra dos testes acima):
    // `discard_publish_baseline_at` recebe os caminhos explícitos.

    #[test]
    fn snapshot_cifrado_com_chave_antiga_nao_decifra_com_a_nova() {
        // É o motivo de `discard_publish_baseline` existir: depois da
        // rotação, snapshot/manifesto na chave antiga viram erro de decifra
        // em `load_last_manifest`/`load_published_snapshot`.
        let old_key = [1u8; 32];
        let new_key = [2u8; 32];
        let snapshot = serde_json::to_vec(&Vault::default()).unwrap();
        let blob = encrypt_with_key(&snapshot, &old_key).unwrap();

        assert!(decrypt_with_key(&blob, &old_key).is_ok());
        assert!(decrypt_with_key(&blob, &new_key).is_err());
    }

    #[test]
    fn discard_publish_baseline_at_remove_meta_snapshot_manifesto_e_cache_de_entradas() {
        let dir = std::env::temp_dir().join("truthid_vault_discard_baseline_removes_all");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("vault_entries")).unwrap();
        let meta = dir.join("vault.meta.json");
        let snapshot = dir.join("vault.published.enc");
        let manifest = dir.join("vault.manifest.enc");
        let entries = dir.join("vault_entries");
        for f in [&meta, &snapshot, &manifest, &entries.join("a.enc"), &entries.join("b.enc")] {
            std::fs::write(f, b"x").unwrap();
        }

        discard_publish_baseline_at(&[meta.clone(), snapshot.clone(), manifest.clone()], &entries)
            .unwrap();

        assert!(!meta.exists());
        assert!(!snapshot.exists());
        assert!(!manifest.exists());
        assert!(!entries.exists());
    }

    #[test]
    fn discard_publish_baseline_at_nao_toca_no_vault_nem_nos_documentos() {
        let dir = std::env::temp_dir().join("truthid_vault_discard_baseline_keeps_vault");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("vault_documents")).unwrap();
        std::fs::write(dir.join("vault.enc"), b"vault").unwrap();
        std::fs::write(dir.join("vault_documents/a.enc"), b"doc").unwrap();
        std::fs::write(dir.join("vault.published.enc"), b"snap").unwrap();

        discard_publish_baseline_at(
            &[dir.join("vault.published.enc")],
            &dir.join("vault_entries"),
        )
        .unwrap();

        assert_eq!(std::fs::read(dir.join("vault.enc")).unwrap(), b"vault");
        assert_eq!(std::fs::read(dir.join("vault_documents/a.enc")).unwrap(), b"doc");
    }

    #[test]
    fn discard_publish_baseline_at_e_idempotente_quando_nada_existe() {
        let dir = std::env::temp_dir().join("truthid_vault_discard_baseline_idempotent");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        // Vault nunca publicado: nenhum dos arquivos existe — não é erro.
        discard_publish_baseline_at(
            &[dir.join("vault.meta.json"), dir.join("vault.published.enc")],
            &dir.join("vault_entries"),
        )
        .unwrap();
    }

    // --- testes de CRUD in-memory (13.4) ---

    fn make_entry(id: &str, site: &str) -> VaultEntry {
        VaultEntry {
            id: id.to_string(),
            site: site.to_string(),
            url: String::new(),
            username: "user".to_string(),
            password: "pass".to_string(),
            notes: String::new(),
            profiles: vec![],
            profile: String::new(),
            totp_secret: None,
            passkey: None,
            favorite: false,
            r#type: EntryType::Credential,
            document: None,
            address: None,
            credit_card: None,
            created_at: 0,
            updated_at: 0,
        }
    }

    #[test]
    fn upsert_new_entry_generates_id_and_timestamps() {
        let mut vault = Vault::default();
        let entry = make_entry("", "github.com");
        let saved = vault.upsert(entry).unwrap();

        assert!(!saved.id.is_empty(), "id deve ser gerado");
        assert!(saved.created_at > 0);
        assert!(saved.updated_at > 0);
        assert_eq!(vault.entries.len(), 1);
        assert_eq!(vault.version, 1);
    }

    // ── P160.23: um formulário antigo não grava por cima ────────────────────

    fn vault_with_entry_dated(updated_at: u64) -> (Vault, VaultEntry) {
        let mut vault = Vault::default();
        vault.upsert(make_entry("", "github.com")).unwrap();
        vault.entries[0].updated_at = updated_at;
        let entry = vault.entries[0].clone();
        (vault, entry)
    }

    #[test]
    fn upsert_expecting_saves_when_the_date_matches() {
        let (mut vault, mut edit) = vault_with_entry_dated(5000);
        edit.password = "nova".to_string();

        vault.upsert_expecting(edit, Some(5000)).unwrap();

        assert_eq!(vault.entries[0].password, "nova");
    }

    #[test]
    fn upsert_expecting_refuses_a_stale_date_and_changes_nothing() {
        let (mut vault, mut edit) = vault_with_entry_dated(5000);
        edit.password = "antiga".to_string();
        let version = vault.version;

        let result = vault.upsert_expecting(edit, Some(4000));

        assert_eq!(result.err().as_deref(), Some(ENTRY_CHANGED));
        assert_eq!(vault.entries[0].password, "pass");
        assert_eq!(vault.entries[0].updated_at, 5000);
        assert_eq!(vault.version, version);
    }

    #[test]
    fn upsert_expecting_refuses_an_entry_that_is_gone() {
        let (mut vault, edit) = vault_with_entry_dated(5000);
        vault.delete(&edit.id);
        assert!(vault.entries.is_empty(), "premissa: apagada");

        let result = vault.upsert_expecting(edit, Some(5000));

        assert_eq!(result.err().as_deref(), Some(ENTRY_CHANGED));
        assert!(vault.entries.is_empty());
    }

    #[test]
    fn upsert_expecting_without_a_date_overwrites_as_before() {
        let (mut vault, mut edit) = vault_with_entry_dated(5000);
        edit.password = "nova".to_string();
        edit.updated_at = 1;

        vault.upsert_expecting(edit, None).unwrap();

        assert_eq!(vault.entries[0].password, "nova");
    }

    // Datas em segundos: duas gravações no mesmo segundo não podem parecer iguais.
    #[test]
    fn an_update_always_moves_the_date_forward() {
        let (mut vault, edit) = vault_with_entry_dated(9_999_999_999);

        let saved = vault.upsert(edit).unwrap();

        assert_eq!(saved.updated_at, 10_000_000_000);
        assert_eq!(vault.entries[0].updated_at, 10_000_000_000);
    }

    #[test]
    fn an_update_of_the_largest_date_does_not_overflow() {
        let (mut vault, edit) = vault_with_entry_dated(u64::MAX);

        let saved = vault.upsert(edit).unwrap();

        assert_eq!(saved.updated_at, u64::MAX);
    }

    fn vault_with_a_tagged_and_an_untagged_entry() -> Vault {
        let mut vault = Vault::default();
        vault.add_profile("Trabalho");
        let mut tagged = make_entry("", "github.com");
        tagged.profiles = vec!["Trabalho".to_string()];
        vault.upsert(tagged).unwrap();
        vault.upsert(make_entry("", "gitlab.com")).unwrap();
        // Data no futuro: só `later_than` a faz avançar; `now` a faria voltar.
        for entry in &mut vault.entries {
            entry.updated_at = 9_999_999_999;
        }
        vault
    }

    #[test]
    fn renaming_a_profile_renews_the_date_of_the_entries_it_changes() {
        let mut vault = vault_with_a_tagged_and_an_untagged_entry();

        assert!(vault.rename_profile("Trabalho", "Emprego"));

        assert_eq!(vault.entries[0].profiles, vec!["Emprego".to_string()]);
        assert_eq!(vault.entries[0].updated_at, 10_000_000_000, "a alterada");
        assert_eq!(vault.entries[1].updated_at, 9_999_999_999, "a não alterada");
    }

    #[test]
    fn deleting_a_profile_renews_the_date_of_the_entries_it_changes() {
        let mut vault = vault_with_a_tagged_and_an_untagged_entry();

        assert!(vault.delete_profile("Trabalho"));

        assert!(vault.entries[0].profiles.is_empty());
        assert_eq!(vault.entries[0].updated_at, 10_000_000_000, "a alterada");
        assert_eq!(vault.entries[1].updated_at, 9_999_999_999, "a não alterada");
    }

    #[test]
    fn an_update_of_an_old_entry_is_dated_now() {
        let (mut vault, edit) = vault_with_entry_dated(100);
        let before = now_secs();

        let saved = vault.upsert(edit).unwrap();

        assert!(saved.updated_at >= before, "{}", saved.updated_at);
    }

    #[test]
    fn upsert_existing_id_updates_and_preserves_created_at() {
        let mut vault = Vault::default();
        let first = vault.upsert(make_entry("", "github.com")).unwrap();
        let created_at = first.created_at;

        // Aguarda 1s para updated_at ser diferente (timestamps em segundos)
        std::thread::sleep(std::time::Duration::from_secs(1));

        let mut updated = first.clone();
        updated.site = "gitlab.com".to_string();
        let saved = vault.upsert(updated).unwrap();

        assert_eq!(saved.id, first.id);
        assert_eq!(
            saved.created_at, created_at,
            "created_at deve ser preservado"
        );
        assert!(
            saved.updated_at > created_at,
            "updated_at deve ser renovado"
        );
        assert_eq!(saved.site, "gitlab.com");
        assert_eq!(vault.entries.len(), 1);
        assert_eq!(vault.version, 2);
    }

    fn document_form(id: &str, pointer: Option<(&str, &str)>) -> VaultEntry {
        let mut entry = make_entry(id, "Contrato");
        entry.r#type = EntryType::Document;
        entry.document = Some(
            serde_json::from_value(serde_json::json!({
                "name": "Contrato", "file_name": "c.pdf", "file_size_bytes": 3,
                "mime_type": "application/pdf",
                "cid": pointer.map(|p| p.0), "content_hash": pointer.map(|p| p.1),
            }))
            .expect("documento de teste"),
        );
        entry
    }

    fn pointer_of(vault: &Vault) -> (Option<&str>, Option<&str>) {
        let document = vault.entries[0].document.as_ref().expect("documento");
        (document.cid.as_deref(), document.content_hash.as_deref())
    }

    // P160.10: publicar só grava a migração se nenhum documento sem envio
    // depender do que está só na memória.
    #[test]
    fn a_document_without_pointer_or_local_copy_is_not_cached() {
        let mut vault = Vault::default();
        vault.upsert(make_entry("", "github.com")).unwrap();
        assert!(unpinned_documents_are_cached(&vault, |_| false));
        vault
            .upsert(document_form("", Some(("ar://a", "0xaa"))))
            .unwrap();
        assert!(unpinned_documents_are_cached(&vault, |_| false));
        let pending = vault.upsert(document_form("", None)).unwrap();
        assert!(!unpinned_documents_are_cached(&vault, |_| false));
        assert!(unpinned_documents_are_cached(&vault, |id| id == pending.id));
    }

    // P160.10: um formulário aberto antes da publicação não apaga o ponteiro.
    #[test]
    fn upsert_without_a_document_pointer_keeps_the_published_one() {
        let mut vault = Vault::default();
        let saved = vault
            .upsert(document_form("", Some(("ar://a", "0xaa"))))
            .unwrap();
        let after = vault.upsert(document_form(&saved.id, None)).unwrap();

        assert_eq!(pointer_of(&vault), (Some("ar://a"), Some("0xaa")));
        let returned = after.document.expect("documento");
        assert_eq!(returned.cid.as_deref(), Some("ar://a"));
    }

    #[test]
    fn upsert_ignores_a_stale_document_pointer_from_the_form() {
        let mut vault = Vault::default();
        let saved = vault
            .upsert(document_form("", Some(("ar://b", "0xbb"))))
            .unwrap();
        vault
            .upsert(document_form(&saved.id, Some(("ar://a", "0xaa"))))
            .unwrap();
        assert_eq!(pointer_of(&vault), (Some("ar://b"), Some("0xbb")));

        // Arquivo trocado: o disco já não tem ponteiro e o formulário velho
        // não o devolve.
        assert!(vault.forget_document_pointer(&saved.id));
        vault
            .upsert(document_form(&saved.id, Some(("ar://a", "0xaa"))))
            .unwrap();
        assert_eq!(pointer_of(&vault), (None, None));
    }

    #[test]
    fn forgetting_a_pointer_reports_whether_there_was_one() {
        let mut vault = Vault::default();
        let login = vault.upsert(make_entry("", "github.com")).unwrap();
        let unpinned = vault.upsert(document_form("", None)).unwrap();
        assert!(!vault.forget_document_pointer("sumiu"));
        assert!(!vault.forget_document_pointer(&login.id));
        assert!(!vault.forget_document_pointer(&unpinned.id));
        // Um só dos dois campos já é um ponteiro a esquecer.
        for partial in [(Some("ar://a"), None), (None, Some("0xaa"))] {
            let document = vault.entries[1].document.as_mut().expect("documento");
            document.cid = partial.0.map(str::to_string);
            document.content_hash = partial.1.map(str::to_string);
            assert!(vault.forget_document_pointer(&unpinned.id));
            assert_eq!(vault.entries[1].document.as_ref().unwrap().cid, None);
            assert_eq!(vault.entries[1].document.as_ref().unwrap().content_hash, None);
        }
    }

    #[test]
    fn upsert_unknown_id_creates_new_entry_with_that_id() {
        let mut vault = Vault::default();
        let entry = make_entry("custom-id-abc", "example.com");
        let saved = vault.upsert(entry).unwrap();

        assert_eq!(saved.id, "custom-id-abc");
        assert_eq!(vault.entries.len(), 1);
    }

    #[test]
    fn delete_existing_entry_returns_true() {
        let mut vault = Vault::default();
        let entry = vault.upsert(make_entry("", "github.com")).unwrap();
        let removed = vault.delete(&entry.id);

        assert!(removed);
        assert!(vault.entries.is_empty());
        assert_eq!(vault.version, 2); // 1 do upsert + 1 do delete
    }

    #[test]
    fn delete_nonexistent_id_returns_false() {
        let mut vault = Vault::default();
        let removed = vault.delete("id-inexistente");
        assert!(!removed);
        assert_eq!(vault.version, 0); // version não muda
    }

    #[test]
    fn multiple_entries_preserved() {
        let mut vault = Vault::default();
        let a = vault.upsert(make_entry("", "github.com")).unwrap();
        let b = vault.upsert(make_entry("", "google.com")).unwrap();
        vault.upsert(make_entry("", "notion.so")).unwrap();

        assert_eq!(vault.entries.len(), 3);

        vault.delete(&b.id);
        assert_eq!(vault.entries.len(), 2);
        assert!(vault.entries.iter().any(|e| e.id == a.id));
        assert!(!vault.entries.iter().any(|e| e.id == b.id));
    }

    // --- testes de perfis nomeados (Sessão 97) ---

    #[test]
    fn add_profile_appends_new_name() {
        let mut vault = Vault::default();
        vault.add_profile("Trabalho");
        assert_eq!(vault.profile_names, vec!["Trabalho"]);
        assert_eq!(vault.version, 1);
    }

    #[test]
    fn add_profile_is_noop_for_duplicate() {
        let mut vault = Vault::default();
        vault.add_profile("Trabalho");
        vault.add_profile("Trabalho");
        assert_eq!(vault.profile_names, vec!["Trabalho"]);
        assert_eq!(
            vault.version, 1,
            "segunda chamada não deve incrementar version"
        );
    }

    #[test]
    fn rename_profile_updates_list_and_cascades_into_entries() {
        let mut vault = Vault::default();
        vault.add_profile("Trabalho");
        let mut entry = make_entry("", "github.com");
        entry.profiles = vec!["Trabalho".to_string(), "Pessoal".to_string()];
        vault.upsert(entry).unwrap();

        let ok = vault.rename_profile("Trabalho", "Banco");

        assert!(ok);
        assert_eq!(vault.profile_names, vec!["Banco"]);
        assert_eq!(
            vault.entries[0].profiles,
            vec!["Banco".to_string(), "Pessoal".to_string()]
        );
    }

    #[test]
    fn rename_profile_unknown_returns_false() {
        let mut vault = Vault::default();
        assert!(!vault.rename_profile("Inexistente", "Novo"));
    }

    #[test]
    fn delete_profile_removes_from_list_and_entries() {
        let mut vault = Vault::default();
        vault.add_profile("Trabalho");
        let mut entry = make_entry("", "github.com");
        entry.profiles = vec!["Trabalho".to_string(), "Pessoal".to_string()];
        vault.upsert(entry).unwrap();

        let ok = vault.delete_profile("Trabalho");

        assert!(ok);
        assert!(vault.profile_names.is_empty());
        assert_eq!(vault.entries[0].profiles, vec!["Pessoal".to_string()]);
    }

    #[test]
    fn delete_profile_unknown_returns_false() {
        let mut vault = Vault::default();
        assert!(!vault.delete_profile("Inexistente"));
    }

    #[test]
    fn load_backfills_profile_names_from_existing_entry_tags() {
        // Simula um vault antigo serializado sem o campo "profile_names".
        let mut vault = Vault::default();
        let mut a = make_entry("", "github.com");
        a.profiles = vec!["Trabalho".to_string()];
        vault.upsert(a).unwrap();
        let mut b = make_entry("", "google.com");
        b.profiles = vec!["Trabalho".to_string(), "Casa".to_string()];
        vault.upsert(b).unwrap();
        vault.profile_names = vec![]; // como um vault serializado antes desta mudança

        let json = serde_json::to_vec(&vault).unwrap();
        let mut reparsed: Vault = serde_json::from_slice(&json).unwrap();
        // reaplica a mesma lógica de backfill que load() roda após desserializar
        if reparsed.profile_names.is_empty() {
            let mut seen = Vec::new();
            for entry in &reparsed.entries {
                for p in &entry.profiles {
                    if !seen.contains(p) {
                        seen.push(p.clone());
                    }
                }
            }
            reparsed.profile_names = seen;
        }

        assert_eq!(
            reparsed.profile_names,
            vec!["Trabalho".to_string(), "Casa".to_string()]
        );
    }

    // --- testes de favoritos ---

    #[test]
    fn set_favorite_marks_existing_entry() {
        let mut vault = Vault::default();
        vault.entries.push(make_entry("id1", "github.com"));

        let found = vault.set_favorite("id1", true);

        assert!(found);
        assert!(vault.entries[0].favorite);
        assert_eq!(vault.version, 1);
    }

    #[test]
    fn set_favorite_unmarks_existing_entry() {
        let mut vault = Vault::default();
        vault.entries.push(make_entry("id1", "github.com"));
        vault.set_favorite("id1", true);
        vault.set_favorite("id1", false);

        assert!(!vault.entries[0].favorite);
        assert_eq!(vault.version, 2);
    }

    #[test]
    fn set_favorite_preserves_other_fields_including_updated_at() {
        let mut vault = Vault::default();
        let mut entry = make_entry("id1", "github.com");
        entry.updated_at = 12345;
        vault.entries.push(entry);

        vault.set_favorite("id1", true);

        assert_eq!(
            vault.entries[0].updated_at, 12345,
            "updated_at não deve mudar só por favoritar"
        );
        assert_eq!(vault.entries[0].site, "github.com");
    }

    #[test]
    fn set_favorite_only_affects_the_targeted_entry() {
        let mut vault = Vault::default();
        vault.entries.push(make_entry("id1", "github.com"));
        vault.entries.push(make_entry("id2", "gitlab.com"));

        vault.set_favorite("id1", true);

        assert!(vault.entries[0].favorite);
        assert!(!vault.entries[1].favorite);
    }

    #[test]
    fn set_favorite_unknown_id_is_noop() {
        let mut vault = Vault::default();
        vault.entries.push(make_entry("id1", "github.com"));

        let found = vault.set_favorite("does-not-exist", true);

        assert!(!found);
        assert_eq!(vault.version, 0, "id inexistente não deve bumpar version");
    }

    // --- testes de content_signature / pending_changes (Sessão 138, item 7) ---

    #[test]
    fn content_signature_ignores_version() {
        let mut vault = Vault::default();
        vault.entries.push(make_entry("id1", "github.com"));
        let sig_before = content_signature(&vault);
        vault.version += 5; // simula bumps de version sem mudar conteúdo
        assert_eq!(content_signature(&vault), sig_before);
    }

    #[test]
    fn content_signature_changes_with_entry_content() {
        let mut vault = Vault::default();
        vault.entries.push(make_entry("id1", "github.com"));
        let sig_before = content_signature(&vault);
        vault.set_favorite("id1", true);
        assert_ne!(content_signature(&vault), sig_before);
    }

    #[test]
    fn content_signature_matches_after_favorite_toggle_round_trip() {
        // Achado da Sessão 136: favoritar+desfavoritar bumpa version duas
        // vezes, mas o conteúdo final é idêntico ao original — a assinatura
        // precisa "cancelar" mesmo a version não cancelando.
        let mut vault = Vault::default();
        vault.entries.push(make_entry("id1", "github.com"));
        let sig_before = content_signature(&vault);

        vault.set_favorite("id1", true);
        vault.set_favorite("id1", false);

        assert_eq!(vault.version, 2);
        assert_eq!(content_signature(&vault), sig_before);
    }

    // --- testes de diff_count (Sessão 139, achado: toggle não cancelava com
    // outra pendência real no meio) ---

    #[test]
    fn diff_count_zero_for_identical_vaults() {
        let mut vault = Vault::default();
        vault.entries.push(make_entry("id1", "github.com"));
        let published = Vault {
            version: vault.version,
            entries: vault.entries.clone(),
            profile_names: vault.profile_names.clone(),
            device_permissions: vault.device_permissions.clone(),
        };
        assert_eq!(diff_count(&vault, &published), 0);
    }

    #[test]
    fn diff_count_counts_new_entry() {
        let published = Vault::default();
        let mut current = Vault::default();
        current.entries.push(make_entry("id1", "github.com"));
        assert_eq!(diff_count(&current, &published), 1);
    }

    #[test]
    fn diff_count_toggle_cancels_even_with_other_pending_entry() {
        // Reprodução exata do bug real: uma entrada nova (pendência real,
        // nunca publicada) + favoritar/desfavoritar outra entrada já
        // publicada. O diff por entrada não deve contar o toggle, só a
        // entrada nova de fato pendente.
        let mut published = Vault::default();
        published.entries.push(make_entry("id1", "github.com"));

        let mut current = Vault {
            version: published.version,
            entries: published.entries.clone(),
            profile_names: published.profile_names.clone(),
            device_permissions: published.device_permissions.clone(),
        };
        current.entries.push(make_entry("id2", "b.com")); // pendência real
        assert_eq!(diff_count(&current, &published), 1);

        current.set_favorite("id1", true);
        assert_eq!(diff_count(&current, &published), 2);

        current.set_favorite("id1", false);
        assert_eq!(
            diff_count(&current, &published),
            1,
            "toggle deveria cancelar, sobrando só a entrada nova"
        );
    }

    #[test]
    fn diff_count_counts_removed_entry_and_permission_change() {
        let mut published = Vault::default();
        published.entries.push(make_entry("id1", "github.com"));
        published.device_permissions.push(DeviceVaultPermission {
            pub_key: "0xABC".to_string(),
            can_write: false,
        });

        let mut current = Vault::default();
        current.device_permissions.push(DeviceVaultPermission {
            pub_key: "0xabc".to_string(), // mesma chave, case diferente
            can_write: true,              // mudou
        });

        // entrada removida (1) + permissão mudou (1)
        assert_eq!(diff_count(&current, &published), 2);
    }

    // --- testes de permissão de escrita por device (Sessão 97) ---

    #[test]
    fn set_device_permission_inserts_new() {
        let mut vault = Vault::default();
        vault.set_device_permission("0xabc", true);

        assert_eq!(vault.device_permissions.len(), 1);
        assert_eq!(vault.device_permissions[0].pub_key, "0xabc");
        assert!(vault.device_permissions[0].can_write);
        assert_eq!(vault.version, 1);
    }

    #[test]
    fn set_device_permission_updates_existing() {
        let mut vault = Vault::default();
        vault.set_device_permission("0xabc", true);
        vault.set_device_permission("0xabc", false);

        assert_eq!(vault.device_permissions.len(), 1);
        assert!(!vault.device_permissions[0].can_write);
        assert_eq!(vault.version, 2);
    }

    #[test]
    fn set_device_permission_preserves_other_devices() {
        let mut vault = Vault::default();
        vault.set_device_permission("0xaaa", true);
        vault.set_device_permission("0xbbb", false);

        assert_eq!(vault.device_permissions.len(), 2);
        assert!(vault
            .device_permissions
            .iter()
            .any(|p| p.pub_key == "0xaaa" && p.can_write));
        assert!(vault
            .device_permissions
            .iter()
            .any(|p| p.pub_key == "0xbbb" && !p.can_write));
    }

    #[test]
    fn load_backfills_device_permissions_from_legacy_file() {
        // Simula o arquivo legado ~/.truthid/vault_permissions.json existindo
        // com permissões de uma versão anterior à Sessão 97.
        let legacy = vec![DeviceVaultPermission {
            pub_key: "0xaaa".to_string(),
            can_write: true,
        }];
        let json = serde_json::to_string(&legacy).unwrap();
        let mut vault = Vault::default();
        assert!(vault.device_permissions.is_empty());

        // Reaplica a mesma lógica de backfill que load() roda (sem tocar no
        // HOME real do processo de teste).
        if vault.device_permissions.is_empty() {
            if let Ok(parsed) = serde_json::from_str::<Vec<DeviceVaultPermission>>(&json) {
                vault.device_permissions = parsed;
            }
        }

        assert_eq!(vault.device_permissions.len(), 1);
        assert_eq!(vault.device_permissions[0].pub_key, "0xaaa");
    }

    // --- testes de schema Fase 15.1 (documentos/endereços/cartões) ---

    fn make_document_entry(id: &str) -> VaultEntry {
        let mut entry = make_entry(id, "");
        entry.r#type = EntryType::Document;
        entry.document = Some(DocumentData {
            name: "RG".to_string(),
            file_name: "rg.pdf".to_string(),
            file_data: String::new(),
            file_size_bytes: 12345,
            mime_type: "application/pdf".to_string(),
            cid: None,
            content_hash: None,
        });
        entry
    }

    fn make_address_entry(id: &str) -> VaultEntry {
        let mut entry = make_entry(id, "");
        entry.r#type = EntryType::Address;
        entry.address = Some(AddressData {
            label: "Casa".to_string(),
            full_name: "Fabio Junior".to_string(),
            street: "Rua X".to_string(),
            number: "123".to_string(),
            complement: None,
            neighborhood: "Centro".to_string(),
            city: "São Paulo".to_string(),
            state: "SP".to_string(),
            zip_code: "01000-000".to_string(),
            country: "BR".to_string(),
            phone: None,
        });
        entry
    }

    fn make_credit_card_entry(id: &str) -> VaultEntry {
        let mut entry = make_entry(id, "");
        entry.r#type = EntryType::CreditCard;
        entry.credit_card = Some(CreditCardData {
            label: "Nubank".to_string(),
            card_holder_name: "Fabio Junior".to_string(),
            card_number: "4111111111111111".to_string(),
            expiry_month: "12".to_string(),
            expiry_year: "2030".to_string(),
            cvv: "123".to_string(),
            bank: None,
            card_network: CardNetwork::Visa,
        });
        entry
    }

    #[test]
    fn old_blob_without_type_deserializes_as_credential() {
        // Formato antigo (pré-Fase 15): nenhum dos 4 campos novos existe no JSON.
        let old_json = br#"{
            "id": "id1",
            "site": "github.com",
            "url": "",
            "username": "user",
            "password": "pass",
            "notes": "",
            "profiles": [],
            "created_at": 0,
            "updated_at": 0
        }"#;
        let entry: VaultEntry = serde_json::from_slice(old_json).unwrap();

        assert_eq!(entry.r#type, EntryType::Credential);
        assert!(entry.document.is_none());
        assert!(entry.address.is_none());
        assert!(entry.credit_card.is_none());
        assert!(entry.validate().is_ok());
    }

    #[test]
    fn document_entry_round_trips_through_json() {
        let entry = make_document_entry("id1");
        let json = serde_json::to_vec(&entry).unwrap();
        let reparsed: VaultEntry = serde_json::from_slice(&json).unwrap();

        assert_eq!(reparsed.r#type, EntryType::Document);
        assert_eq!(reparsed.document.unwrap().name, "RG");
        assert!(reparsed.address.is_none());
        assert!(reparsed.credit_card.is_none());
    }

    #[test]
    fn address_entry_round_trips_through_json() {
        let entry = make_address_entry("id1");
        let json = serde_json::to_vec(&entry).unwrap();
        let reparsed: VaultEntry = serde_json::from_slice(&json).unwrap();

        assert_eq!(reparsed.r#type, EntryType::Address);
        assert_eq!(reparsed.address.unwrap().city, "São Paulo");
        assert!(reparsed.document.is_none());
        assert!(reparsed.credit_card.is_none());
    }

    #[test]
    fn credit_card_entry_round_trips_through_json() {
        let entry = make_credit_card_entry("id1");
        let json = serde_json::to_vec(&entry).unwrap();
        let reparsed: VaultEntry = serde_json::from_slice(&json).unwrap();

        assert_eq!(reparsed.r#type, EntryType::CreditCard);
        let card = reparsed.credit_card.unwrap();
        assert_eq!(card.card_number, "4111111111111111");
        assert_eq!(card.card_network, CardNetwork::Visa);
        assert!(reparsed.document.is_none());
        assert!(reparsed.address.is_none());
    }

    #[test]
    fn unknown_card_network_falls_back_to_other() {
        // Forward-compat: um valor de card_network desconhecido (ex: uma
        // bandeira nova adicionada por uma versão futura) não deve quebrar a
        // desserialização numa versão antiga do app.
        let json = br#""some_future_network""#;
        let network: CardNetwork = serde_json::from_slice(json).unwrap();
        assert_eq!(network, CardNetwork::Other);
    }

    #[test]
    fn validate_rejects_mismatched_type_and_data_group() {
        let mut entry = make_address_entry("id1");
        // Corrompe o invariante: type=Address mas carrega dados de cartão também.
        entry.credit_card = Some(CreditCardData {
            label: "x".to_string(),
            card_holder_name: "x".to_string(),
            card_number: "x".to_string(),
            expiry_month: "x".to_string(),
            expiry_year: "x".to_string(),
            cvv: "x".to_string(),
            bank: None,
            card_network: CardNetwork::Other,
        });

        assert!(entry.validate().is_err());
    }

    #[test]
    fn validate_rejects_type_without_its_data_group() {
        let mut entry = make_document_entry("id1");
        entry.document = None; // type=Document mas sem os dados do documento

        assert!(entry.validate().is_err());
    }

    // Contrato que obriga o chamador a mandar a entrada COMPLETA: `upsert` com
    // id existente troca a entrada inteira, e o que não vier (TOTP, perfis,
    // favorito, passkey) volta ao default. É por isso que o modal de aprovação
    // de /vault-edit lê a entrada atual e a mescla antes de gravar (P121).
    // Caracterização: verde de primeira, nenhum código de produção mudou.
    #[test]
    fn upsert_with_existing_id_replaces_the_whole_entry() {
        let mut vault = Vault::default();
        let mut full = make_entry("", "github.com");
        full.totp_secret = Some("JBSWY3DPEHPK3PXP".to_string());
        full.profiles = vec!["Trabalho".to_string()];
        full.favorite = true;
        let saved = vault.upsert(full).unwrap();

        // Premissa: a entrada gravada tem mesmo os campos que vão se perder.
        assert_eq!(saved.totp_secret.as_deref(), Some("JBSWY3DPEHPK3PXP"));
        assert!(saved.favorite);

        let mut only_basic_fields = make_entry(&saved.id, "github.com");
        only_basic_fields.password = "new".to_string();
        let after = vault.upsert(only_basic_fields).unwrap();

        assert_eq!(after.password, "new");
        assert_eq!(after.totp_secret, None);
        assert!(after.profiles.is_empty());
        assert!(!after.favorite);
        assert_eq!(vault.entries.len(), 1);
        assert_eq!(vault.entries[0].totp_secret, None);
    }

    #[test]
    fn upsert_rejects_invalid_entry_and_does_not_bump_version() {
        let mut vault = Vault::default();
        let mut invalid = make_address_entry("");
        invalid.address = None; // inválido: type=Address sem dados de endereço

        let result = vault.upsert(invalid);

        assert!(result.is_err());
        assert_eq!(vault.version, 0, "upsert inválido não deve bumpar version");
        assert!(vault.entries.is_empty());
    }

    #[test]
    fn upsert_accepts_each_new_entry_type() {
        let mut vault = Vault::default();
        vault.upsert(make_document_entry("")).unwrap();
        vault.upsert(make_address_entry("")).unwrap();
        vault.upsert(make_credit_card_entry("")).unwrap();

        assert_eq!(vault.entries.len(), 3);
        assert_eq!(vault.entries[0].r#type, EntryType::Document);
        assert_eq!(vault.entries[1].r#type, EntryType::Address);
        assert_eq!(vault.entries[2].r#type, EntryType::CreditCard);
    }

    // --- testes de schema/cache Fase 15.7 (documentos separados do blob) ---
    //
    // Nota: `read_document_blob`/`write_document_blob` tocam disco real via
    // `crate::config::truthid_file_path` — mesma limitação já documentada
    // pro resto do módulo (sem infra de path override em testes, ver Sessão
    // 154). Os testes abaixo cobrem só a lógica pura (schema/migração via
    // JSON, `document_needs_pin`), sem escrever no disco real.

    #[test]
    fn document_data_new_format_has_no_content_embedded() {
        let entry = make_document_entry("id1");
        let json = serde_json::to_vec(&entry).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&json).unwrap();
        assert!(
            value["document"].get("file_data").is_none(),
            "file_data não deve aparecer no JSON serializado (skip_serializing)"
        );
    }

    #[test]
    fn document_entry_round_trips_cid_and_content_hash() {
        let mut entry = make_document_entry("id1");
        entry.document.as_mut().unwrap().cid = Some("bafy123".to_string());
        entry.document.as_mut().unwrap().content_hash = Some("0xabc".to_string());

        let json = serde_json::to_vec(&entry).unwrap();
        let reparsed: VaultEntry = serde_json::from_slice(&json).unwrap();

        let doc = reparsed.document.unwrap();
        assert_eq!(doc.cid, Some("bafy123".to_string()));
        assert_eq!(doc.content_hash, Some("0xabc".to_string()));
    }

    #[test]
    fn old_format_document_json_migrates_schema_on_deserialize() {
        // Formato antigo (pré-Fase 15.7): file_data embutido, sem cid/content_hash.
        let old_json = br#"{
            "id": "id1",
            "site": "",
            "url": "",
            "username": "user",
            "password": "pass",
            "notes": "",
            "profiles": [],
            "type": "document",
            "document": {
                "name": "RG",
                "file_name": "rg.pdf",
                "file_data": "aGVsbG8=",
                "file_size_bytes": 5,
                "mime_type": "application/pdf"
            },
            "created_at": 0,
            "updated_at": 0
        }"#;
        let entry: VaultEntry = serde_json::from_slice(old_json).unwrap();
        let doc = entry.document.unwrap();

        // cid/content_hash ausentes no JSON antigo -> None, sinaliza "ainda
        // não migrado/pinado" pro próximo load()/vault_publish.
        assert_eq!(doc.cid, None);
        assert_eq!(doc.content_hash, None);
        // file_data é lido (via serde default) só pra load() migrar — não é
        // exposto publicamente, mas o campo existe internamente até load()
        // rodar a migração (testada separadamente via write_document_blob
        // não tocar disco aqui).
    }

    fn write_legacy_document_vault(
        label: &str,
        file_key: &[u8; 32],
    ) -> (std::path::PathBuf, &'static [u8]) {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        let content: &'static [u8] = b"conteudo legado do RG";
        let json = serde_json::json!({
            "version": 1,
            "entries": [{
                "id": "doc1",
                "site": "",
                "url": "",
                "username": "",
                "password": "",
                "notes": "",
                "profiles": [],
                "type": "document",
                "document": {
                    "name": "RG",
                    "file_name": "rg.pdf",
                    "file_data": STANDARD.encode(content),
                    "file_size_bytes": content.len(),
                    "mime_type": "application/pdf"
                },
                "created_at": 0,
                "updated_at": 0
            }],
            "profile_names": [],
            "device_permissions": []
        });
        let dir = std::env::temp_dir().join(format!(
            "truthid_p160_docmig_{label}_{}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("vault.enc");
        let blob = encrypt_with_key(&serde_json::to_vec(&json).unwrap(), file_key).unwrap();
        std::fs::write(&path, blob).unwrap();
        (path, content)
    }

    #[test]
    fn legacy_document_migration_fails_load_when_write_fails_and_keeps_the_vault() {
        let (path, _) = write_legacy_document_vault("fail", &NEW);
        let before = std::fs::read(&path).unwrap();
        let mut calls = 0;

        let result = load_from_with(&path, || Ok(NEW), || Ok(LEGACY), |_id, _raw| {
            calls += 1;
            Err("disk full".to_string())
        });

        assert_eq!(result.err().unwrap(), "disk full");
        assert_eq!(calls, 1);
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }

    #[test]
    fn legacy_document_migration_writes_the_blob_and_clears_file_data() {
        let (path, content) = write_legacy_document_vault("ok", &NEW);
        let mut written: Vec<(String, Vec<u8>)> = Vec::new();

        let vault = load_from_with(&path, || Ok(NEW), || Ok(LEGACY), |id, raw| {
            written.push((id.to_string(), raw.to_vec()));
            Ok(())
        })
        .unwrap();

        assert_eq!(written, vec![("doc1".to_string(), content.to_vec())]);
        let doc = vault.entries[0].document.as_ref().unwrap();
        assert!(doc.file_data.is_empty());
        assert_eq!(doc.cid, None);
    }

    #[test]
    fn legacy_key_migration_with_document_write_failure_keeps_file_data_under_new_key() {
        let (path, content) = write_legacy_document_vault("legacykey", &LEGACY);

        let result =
            load_from_with(&path, || Ok(NEW), || Ok(LEGACY), |_id, _raw| {
                Err("disk full".to_string())
            });

        assert_eq!(result.err().unwrap(), "disk full");
        let stored = stored_json(&path, &NEW);
        let file_data = stored["entries"][0]["document"]["file_data"]
            .as_str()
            .unwrap();
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        assert_eq!(STANDARD.decode(file_data).unwrap(), content.to_vec());
    }

    fn p169_tmp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "truthid_p160_p169_{name}_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn names_in(dir: &std::path::Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    fn legacy_doc_entry(id: &str, content: &[u8]) -> serde_json::Value {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        serde_json::json!({
            "id": id,
            "site": "", "url": "", "username": "", "password": "", "notes": "",
            "profiles": [],
            "type": "document",
            "document": {
                "name": "RG",
                "file_name": "rg.pdf",
                "file_data": STANDARD.encode(content),
                "file_size_bytes": content.len(),
                "mime_type": "application/pdf",
            },
            "created_at": 0,
            "updated_at": 0,
        })
    }

    fn legacy_doc_vault(entries: Vec<serde_json::Value>) -> Vault {
        serde_json::from_value(serde_json::json!({
            "version": 1,
            "entries": entries,
            "profile_names": [],
            "device_permissions": [],
        }))
        .unwrap()
    }

    #[test]
    fn document_paths_reject_unsafe_entry_ids() {
        let long_ok = "a".repeat(128);
        let long_bad = "a".repeat(129);
        let rejected = [
            "",
            ".",
            "..",
            "../vault",
            "../vault.entries/x",
            "a/b",
            "a\\b",
            "a\0b",
            "doc 1",
            "CON",
            "con.txt",
            "PRN",
            "AUX",
            "COM1",
            "LPT9",
            "NUL",
            long_bad.as_str(),
        ];
        let accepted = [
            "doc1",
            "e-example.com",
            "abc_123-X",
            "com10",
            "CONSOLE",
            long_ok.as_str(),
        ];
        let mut wrong = Vec::new();
        for bad in rejected {
            if document_path(bad).err() != Some(INVALID_ENTRY_ID.to_string()) {
                wrong.push(format!("document_path aceitou {bad:?}"));
            }
            if entry_blob_path(bad).err() != Some(INVALID_ENTRY_ID.to_string()) {
                wrong.push(format!("entry_blob_path aceitou {bad:?}"));
            }
        }
        for good in accepted {
            if let Err(e) = document_path(good) {
                wrong.push(format!("document_path recusou {good:?}: {e}"));
            }
            if let Err(e) = entry_blob_path(good) {
                wrong.push(format!("entry_blob_path recusou {good:?}: {e}"));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    fn credential_entry_json(id: &str) -> serde_json::Value {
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

    #[test]
    fn legacy_document_migration_validates_ids_of_entries_without_document() {
        let mut vault = legacy_doc_vault(vec![credential_entry_json("../x")]);
        let mut written: Vec<(String, Vec<u8>)> = Vec::new();
        let out = migrate_legacy_documents_with(&mut vault, |id, raw| {
            written.push((id.to_string(), raw.to_vec()));
            Ok(())
        });
        assert_eq!(out, Err(INVALID_ENTRY_ID.to_string()));
        assert!(written.is_empty());

        let vault = legacy_doc_vault(vec![credential_entry_json("../x")]);
        assert_eq!(
            legacy_document_writes_with_key(&vault, &NEW).err(),
            Some(INVALID_ENTRY_ID.to_string())
        );
    }

    #[test]
    fn combine_error_appends_rollback_failure_and_keeps_primary() {
        assert_eq!(
            combine_error("disk full".to_string(), Ok(())),
            "disk full"
        );
        assert_eq!(
            combine_error("disk full".to_string(), Err("sem permissão".to_string())),
            "disk full (document rollback failed: sem permissão)"
        );
    }

    #[test]
    fn migration_rejects_case_insensitive_duplicate_id_in_entries_without_document() {
        let mut vault = legacy_doc_vault(vec![
            credential_entry_json("doc1"),
            credential_entry_json("DOC1"),
        ]);
        let out = migrate_legacy_documents_with(&mut vault, |_id, _raw| Ok(()));
        assert_eq!(out, Err("duplicate vault entry id".to_string()));
        let vault = legacy_doc_vault(vec![
            credential_entry_json("doc1"),
            credential_entry_json("DOC1"),
        ]);
        assert_eq!(
            legacy_document_writes_with_key(&vault, &NEW).err(),
            Some("duplicate vault entry id".to_string())
        );
    }

    #[test]
    fn document_restore_txn_rejects_case_insensitive_duplicate_id() {
        let dir = p169_tmp_dir("txn_dup");
        let writes = vec![
            DocumentWrite {
                entry_id: "Doc1".to_string(),
                blob: vec![1],
            },
            DocumentWrite {
                entry_id: "doc1".to_string(),
                blob: vec![2],
            },
        ];
        assert_eq!(
            DocumentRestoreTxn::apply(&dir, writes).err(),
            Some("duplicate vault entry id".to_string())
        );
        assert!(names_in(&dir).is_empty());
    }

    #[test]
    fn document_restore_txn_rolls_back_first_doc_when_second_apply_fails() {
        let dir = p169_tmp_dir("txn_parcial");
        let old_blob = b"blob antigo do doc1".to_vec();
        std::fs::write(dir.join("doc1.enc"), &old_blob).unwrap();
        std::fs::create_dir(dir.join("doc2.enc")).unwrap();
        let vault = legacy_doc_vault(vec![
            legacy_doc_entry("doc1", b"conteudo novo 1"),
            legacy_doc_entry("doc2", b"conteudo novo 2"),
        ]);
        let writes = legacy_document_writes_with_key(&vault, &NEW).unwrap();

        let err = DocumentRestoreTxn::apply(&dir, writes)
            .err()
            .expect("doc2.enc é diretório e deve falhar");
        assert_eq!(err, "document cache path is not a file");
        assert_eq!(std::fs::read(dir.join("doc1.enc")).unwrap(), old_blob);
        assert_eq!(names_in(&dir), vec!["doc1.enc".to_string(), "doc2.enc".to_string()]);
    }

    #[test]
    fn legacy_document_migration_rejects_unsafe_id_before_any_write() {
        let mut vault = legacy_doc_vault(vec![
            legacy_doc_entry("doc1", b"um"),
            legacy_doc_entry("../vault", b"dois"),
        ]);
        let mut written: Vec<(String, Vec<u8>)> = Vec::new();

        let out = migrate_legacy_documents_with(&mut vault, |id, raw| {
            written.push((id.to_string(), raw.to_vec()));
            Ok(())
        });

        assert_eq!(out, Err(INVALID_ENTRY_ID.to_string()));
        assert!(written.is_empty(), "escreveu antes de validar todos os ids");
    }

    #[test]
    fn legacy_document_writes_with_key_rejects_unsafe_id() {
        let vault = legacy_doc_vault(vec![legacy_doc_entry("../vault", b"x")]);
        assert_eq!(
            legacy_document_writes_with_key(&vault, &NEW).err(),
            Some(INVALID_ENTRY_ID.to_string())
        );
    }

    #[test]
    fn document_restore_txn_rolls_back_previous_blob_and_cleans_hidden_files() {
        let dir = p169_tmp_dir("txn_rollback");
        let old_blob = b"blob antigo do cofre".to_vec();
        std::fs::write(dir.join("doc1.enc"), &old_blob).unwrap();
        let vault = legacy_doc_vault(vec![legacy_doc_entry("doc1", b"conteudo novo")]);
        let writes = legacy_document_writes_with_key(&vault, &NEW).unwrap();

        let mut txn = DocumentRestoreTxn::apply(&dir, writes).unwrap();
        let new_blob = std::fs::read(dir.join("doc1.enc")).unwrap();
        assert_ne!(new_blob, old_blob);
        assert_eq!(
            decrypt_with_key(&new_blob, &NEW).unwrap(),
            b"conteudo novo"
        );
        let applied_names = names_in(&dir);
        assert_eq!(applied_names.len(), 2, "{applied_names:?}");
        assert!(applied_names.contains(&"doc1.enc".to_string()));
        assert!(
            applied_names
                .iter()
                .any(|n| n.starts_with(".doc1.enc.restore-old-")),
            "{applied_names:?}"
        );

        txn.rollback().unwrap();
        assert_eq!(std::fs::read(dir.join("doc1.enc")).unwrap(), old_blob);
        assert_eq!(names_in(&dir), vec!["doc1.enc".to_string()]);
    }

    #[test]
    fn document_restore_txn_commit_replaces_blob_and_removes_backup() {
        let dir = p169_tmp_dir("txn_commit");
        std::fs::write(dir.join("doc1.enc"), b"blob antigo do cofre").unwrap();
        let vault = legacy_doc_vault(vec![legacy_doc_entry("doc1", b"conteudo novo")]);
        let writes = legacy_document_writes_with_key(&vault, &NEW).unwrap();

        let txn = DocumentRestoreTxn::apply(&dir, writes).unwrap();
        txn.commit();

        assert_eq!(names_in(&dir), vec!["doc1.enc".to_string()]);
        let blob = std::fs::read(dir.join("doc1.enc")).unwrap();
        assert_eq!(decrypt_with_key(&blob, &NEW).unwrap(), b"conteudo novo");
    }

    #[test]
    fn document_restore_txn_rollback_removes_new_blob() {
        let dir = p169_tmp_dir("txn_novo_rollback");
        let vault = legacy_doc_vault(vec![legacy_doc_entry("doc1", b"conteudo novo")]);
        let writes = legacy_document_writes_with_key(&vault, &NEW).unwrap();

        let mut txn = DocumentRestoreTxn::apply(&dir, writes).unwrap();
        assert_eq!(names_in(&dir), vec!["doc1.enc".to_string()]);
        txn.rollback().unwrap();
        assert!(names_in(&dir).is_empty());
    }

    #[cfg(unix)]
    #[test]
    fn document_restore_txn_rejects_dangling_symlink_at_final_path() {
        let dir = p169_tmp_dir("txn_symlink");
        std::os::unix::fs::symlink("/alvo-que-nao-existe", dir.join("doc1.enc")).unwrap();
        let vault = legacy_doc_vault(vec![legacy_doc_entry("doc1", b"conteudo novo")]);
        let writes = legacy_document_writes_with_key(&vault, &NEW).unwrap();

        let err = DocumentRestoreTxn::apply(&dir, writes)
            .err()
            .expect("symlink pendente deve ser recusado");
        assert_eq!(err, "document cache path is not a file");
        let meta = std::fs::symlink_metadata(dir.join("doc1.enc")).unwrap();
        assert!(meta.file_type().is_symlink());
        assert_eq!(names_in(&dir), vec!["doc1.enc".to_string()]);
    }

    #[test]
    fn document_needs_pin_true_when_never_pinned() {
        assert!(document_needs_pin(b"conteudo", None));
    }

    #[test]
    fn document_needs_pin_false_when_content_unchanged() {
        let blob = b"conteudo cifrado fake";
        let hash = crate::ipfs::keccak256_hex(blob);
        assert!(!document_needs_pin(blob, Some(&hash)));
    }

    #[test]
    fn document_needs_pin_true_when_content_changed() {
        let old_blob = b"conteudo antigo";
        let new_blob = b"conteudo novo, diferente";
        let old_hash = crate::ipfs::keccak256_hex(old_blob);
        assert!(document_needs_pin(new_blob, Some(&old_hash)));
    }

    // --- testes de cifra individual de card_number/cvv (Fase 15.8) ---

    #[test]
    fn encrypt_then_decrypt_card_field_round_trips() {
        let ciphertext = encrypt_card_field("4111111111111111").unwrap();
        assert_ne!(ciphertext, "4111111111111111");
        assert_eq!(try_decrypt_card_field(&ciphertext), "4111111111111111");
    }

    #[test]
    fn try_decrypt_card_field_falls_back_to_plaintext_for_legacy_value() {
        // Entrada anterior à 15.8: valor nunca foi cifrado, não é base64
        // válido de um blob AES-GCM (curto demais, ou simplesmente não é
        // o formato certo) — deve voltar como está, sem erro.
        assert_eq!(
            try_decrypt_card_field("4111111111111111"),
            "4111111111111111"
        );
        assert_eq!(try_decrypt_card_field("123"), "123");
        assert_eq!(try_decrypt_card_field(""), "");
    }

    // P170: a migração da chave legada (device) para a nova (wallet).
    const LEGACY: [u8; 32] = [1u8; 32];
    const NEW: [u8; 32] = [2u8; 32];
    const THIRD: [u8; 32] = [3u8; 32];

    fn sealed_field(value: &str, key: &[u8; 32]) -> String {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        STANDARD.encode(encrypt_with_key(value.as_bytes(), key).unwrap())
    }

    /// Grava um cofre com um cartão, o arquivo cifrado por `file_key` e os dois campos
    /// como recebidos.
    fn write_card_vault(
        label: &str,
        file_key: &[u8; 32],
        number: &str,
        cvv: &str,
    ) -> std::path::PathBuf {
        let mut vault = Vault::default();
        let mut entry = make_credit_card_entry("id1");
        let card = entry.credit_card.as_mut().unwrap();
        card.card_number = number.to_string();
        card.cvv = cvv.to_string();
        vault.entries.push(entry);
        let dir = std::env::temp_dir().join(format!("truthid_p170_{label}_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("vault.enc");
        let json = serde_json::to_vec(&vault).unwrap();
        std::fs::write(&path, encrypt_with_key(&json, file_key).unwrap()).unwrap();
        path
    }

    fn card_of(vault: &Vault) -> (String, String) {
        let card = vault.entries[0].credit_card.as_ref().unwrap();
        (card.card_number.clone(), card.cvv.clone())
    }

    fn pair(number: &str, cvv: &str) -> (String, String) {
        (number.to_string(), cvv.to_string())
    }

    #[test]
    fn migrating_from_the_legacy_key_keeps_the_card_number_and_cvv_readable() {
        let path = write_card_vault(
            "readable",
            &LEGACY,
            &sealed_field("4111111111111111", &LEGACY),
            &sealed_field("123", &LEGACY),
        );

        let vault = load_from(&path, || Ok(NEW), || Ok(LEGACY)).unwrap();

        assert_eq!(card_of(&vault), pair("4111111111111111", "123"));
    }

    #[test]
    fn migrating_from_the_legacy_key_leaves_the_card_fields_under_the_new_key_on_disk() {
        let path = write_card_vault(
            "on_disk",
            &LEGACY,
            &sealed_field("4111111111111111", &LEGACY),
            &sealed_field("123", &LEGACY),
        );

        load_from(&path, || Ok(NEW), || Ok(LEGACY)).unwrap();

        // Lê o arquivo cru: um campo gravado em claro também seria lido por `load_from`.
        let stored = stored_json(&path, &NEW);
        for (name, plain) in [("card_number", "4111111111111111"), ("cvv", "123")] {
            let field = stored["entries"][0]["credit_card"][name].as_str().unwrap();
            assert_eq!(opened_field(field, &NEW), plain);
        }
    }

    fn stored_json(path: &std::path::Path, key: &[u8; 32]) -> serde_json::Value {
        let blob = std::fs::read(path).unwrap();
        serde_json::from_slice(&decrypt_with_key(&blob, key).unwrap()).unwrap()
    }

    fn opened_field(field: &str, key: &[u8; 32]) -> String {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        let blob = STANDARD.decode(field).unwrap();
        String::from_utf8(decrypt_with_key(&blob, key).unwrap()).unwrap()
    }

    #[test]
    fn migrating_reseals_every_card_and_keeps_fields_the_struct_does_not_write() {
        let path = write_card_vault("many", &LEGACY, "1", "2");
        let mut json = stored_json(&path, &LEGACY);
        let mut card = json["entries"][0].clone();
        card["credit_card"]["card_number"] = sealed_field("4111111111111111", &LEGACY).into();
        card["credit_card"]["cvv"] = sealed_field("123", &LEGACY).into();
        card["profile"] = "Trabalho".into();
        card["profiles"] = serde_json::json!([]);
        let mut other = card.clone();
        other["id"] = "id2".into();
        let mut no_card = card.clone();
        no_card["id"] = "id0".into();
        no_card["credit_card"] = serde_json::Value::Null;
        json["entries"] = serde_json::json!([no_card, card, other]);
        let bytes = serde_json::to_vec(&json).unwrap();
        std::fs::write(&path, encrypt_with_key(&bytes, &LEGACY).unwrap()).unwrap();

        let vault = load_from(&path, || Ok(NEW), || Ok(LEGACY)).unwrap();

        for entry in &vault.entries[1..] {
            let card = entry.credit_card.as_ref().unwrap();
            assert_eq!(card.card_number, "4111111111111111");
            assert_eq!(card.cvv, "123");
        }
        // `profile` é `skip_serializing`: só sobrevive se a troca não passar pela struct.
        assert_eq!(vault.entries[1].profiles, vec!["Trabalho".to_string()]);
    }

    /// Uma chave que responde `NEW` nas primeiras `good` leituras e outra depois.
    fn key_that_changes_after(good: usize) -> impl FnMut() -> Result<[u8; 32], String> {
        let mut reads = 0;
        move || {
            reads += 1;
            Ok(if reads <= good { NEW } else { THIRD })
        }
    }

    #[test]
    fn card_fields_are_opened_with_the_key_that_opened_the_file() {
        let path = write_card_vault(
            "same_key_open",
            &NEW,
            &sealed_field("4111111111111111", &NEW),
            &sealed_field("123", &NEW),
        );

        let vault = load_from(&path, key_that_changes_after(1), || Ok(LEGACY)).unwrap();

        assert_eq!(card_of(&vault), pair("4111111111111111", "123"));
    }

    #[test]
    fn card_fields_are_opened_with_the_key_the_file_was_migrated_to() {
        let path = write_card_vault(
            "same_key_migration",
            &LEGACY,
            &sealed_field("4111111111111111", &LEGACY),
            &sealed_field("123", &LEGACY),
        );

        // 1ª leitura: tentativa de abrir; 2ª: a chave para a qual migra.
        let vault = load_from(&path, key_that_changes_after(2), || Ok(LEGACY)).unwrap();

        assert_eq!(card_of(&vault), pair("4111111111111111", "123"));
    }

    #[test]
    fn migrating_keeps_a_card_stored_in_plain_text() {
        let path = write_card_vault("plain", &LEGACY, "4111111111111111", "123");

        let vault = load_from(&path, || Ok(NEW), || Ok(LEGACY)).unwrap();

        assert_eq!(card_of(&vault), pair("4111111111111111", "123"));
    }

    #[test]
    fn migrating_keeps_a_card_field_sealed_with_a_third_key_as_it_is() {
        let foreign = sealed_field("4111111111111111", &THIRD);
        let path = write_card_vault("third", &LEGACY, &foreign, "123");

        let vault = load_from(&path, || Ok(NEW), || Ok(LEGACY)).unwrap();

        assert_eq!(card_of(&vault), pair(&foreign, "123"));
    }

    #[test]
    fn loading_with_the_current_key_neither_asks_for_the_legacy_key_nor_rewrites() {
        let path = write_card_vault("current", &NEW, &sealed_field("4111111111111111", &NEW), "123");
        let before = std::fs::read(&path).unwrap();

        let vault = load_from(&path, || Ok(NEW), || panic!("chave legada pedida à toa")).unwrap();

        assert_eq!(card_of(&vault), pair("4111111111111111", "123"));
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }

    #[test]
    fn migrating_without_the_new_key_fails_and_leaves_the_file_alone() {
        let path = write_card_vault("no_key", &LEGACY, &sealed_field("123", &LEGACY), "123");
        let before = std::fs::read(&path).unwrap();

        let result = load_from(&path, || Err("sem chave".to_string()), || Ok(LEGACY));

        assert!(result.err().unwrap().contains("new key not found"));
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }

    // P171: backup antigo, feito com a chave legada deste computador, restaurado depois.
    fn backup_vault(number: &str, cvv: &str) -> Vault {
        let mut vault = Vault::default();
        let mut entry = make_credit_card_entry("id1");
        let card = entry.credit_card.as_mut().unwrap();
        card.card_number = number.to_string();
        card.cvv = cvv.to_string();
        vault.entries.push(entry);
        vault
    }

    #[test]
    fn restore_opens_card_fields_sealed_with_the_legacy_key_of_this_computer() {
        let mut vault = backup_vault(
            &sealed_field("4111111111111111", &LEGACY),
            &sealed_field("123", &LEGACY),
        );
        let mut legacy_reads = 0;

        let blanked = open_backup_card_fields(
            &mut vault,
            || Ok(NEW),
            || {
                legacy_reads += 1;
                Ok(LEGACY)
            },
            || Ok(()),
        );

        assert_eq!(blanked, Ok(false));
        assert_eq!(card_of(&vault), pair("4111111111111111", "123"));
        assert_eq!(legacy_reads, 1);
    }

    #[test]
    fn restore_does_not_ask_for_the_legacy_key_when_the_current_one_opens() {
        let mut vault = backup_vault(&sealed_field("4111111111111111", &NEW), "123");

        let blanked = open_backup_card_fields(
            &mut vault,
            || Ok(NEW),
            || panic!("chave legada pedida à toa"),
            || Ok(()),
        );

        assert_eq!(blanked, Ok(false));
        assert_eq!(card_of(&vault), pair("4111111111111111", "123"));
    }

    #[test]
    fn a_field_the_legacy_key_opens_does_not_depend_on_the_key_source() {
        let mut vault = backup_vault(&sealed_field("4111111111111111", &LEGACY), "123");

        let blanked = open_backup_card_fields(
            &mut vault,
            || Ok(NEW),
            || Ok(LEGACY),
            || Err("keyring mudo".to_string()),
        );

        assert_eq!(blanked, Ok(false));
        assert_eq!(card_of(&vault), pair("4111111111111111", "123"));
    }

    #[test]
    fn a_field_neither_key_opens_is_still_blanked() {
        let mut vault = backup_vault(&sealed_field("4111111111111111", &THIRD), "123");

        let blanked =
            open_backup_card_fields(&mut vault, || Ok(NEW), || Ok(LEGACY), || Ok(()));

        assert_eq!(blanked, Ok(true));
        assert_eq!(card_of(&vault), pair("", "123"));
    }

    // Escolha do dono: keyring mudo na chave antiga é erro, e não "ilegível".
    #[test]
    fn a_silent_keyring_for_the_legacy_key_is_an_error_and_blanks_nothing() {
        let mut vault = backup_vault(&sealed_field("4111111111111111", &LEGACY), "123");
        let before = card_of(&vault);

        let out = open_backup_card_fields(
            &mut vault,
            || Ok(NEW),
            || Err(crate::config::KEYRING_UNAVAILABLE_ERROR.to_string()),
            || Ok(()),
        );

        assert_eq!(out, Err(crate::config::KEYRING_UNAVAILABLE_ERROR.to_string()));
        assert_eq!(card_of(&vault), before);
    }

    #[test]
    fn restore_opens_a_field_of_each_key_in_the_same_card() {
        let mut vault = backup_vault(
            &sealed_field("4111111111111111", &LEGACY),
            &sealed_field("123", &NEW),
        );

        let blanked = open_backup_card_fields(&mut vault, || Ok(NEW), || Ok(LEGACY), || Ok(()));

        assert_eq!(blanked, Ok(false));
        assert_eq!(card_of(&vault), pair("4111111111111111", "123"));
    }

    #[test]
    fn a_legacy_key_that_cannot_be_derived_leaves_the_field_unreadable() {
        let mut vault = backup_vault(&sealed_field("4111111111111111", &LEGACY), "123");

        let blanked = open_backup_card_fields(
            &mut vault,
            || Ok(NEW),
            || Err("sem device key".to_string()),
            || Ok(()),
        );

        assert_eq!(blanked, Ok(true));
        assert_eq!(card_of(&vault), pair("", "123"));
    }

    #[test]
    fn decrypt_card_fields_in_place_decrypts_encrypted_entry() {
        let mut vault = Vault::default();
        let mut entry = make_credit_card_entry("id1");
        let card = entry.credit_card.as_mut().unwrap();
        card.card_number = encrypt_card_field(&card.card_number).unwrap();
        card.cvv = encrypt_card_field(&card.cvv).unwrap();
        vault.entries.push(entry);

        decrypt_card_fields_in_place(&mut vault);

        let card = vault.entries[0].credit_card.as_ref().unwrap();
        assert_eq!(card.card_number, "4111111111111111");
        assert_eq!(card.cvv, "123");
    }

    #[test]
    fn decrypt_card_fields_in_place_is_noop_for_legacy_plaintext_entry() {
        let mut vault = Vault::default();
        vault.entries.push(make_credit_card_entry("id1")); // já em claro

        decrypt_card_fields_in_place(&mut vault);

        let card = vault.entries[0].credit_card.as_ref().unwrap();
        assert_eq!(card.card_number, "4111111111111111");
        assert_eq!(card.cvv, "123");
    }

    #[test]
    fn decrypt_card_fields_in_place_ignores_non_credit_card_entries() {
        let mut vault = Vault::default();
        vault.entries.push(make_entry("id1", "github.com"));

        decrypt_card_fields_in_place(&mut vault); // não deve panicar nem mudar nada

        assert!(vault.entries[0].credit_card.is_none());
    }

    #[test]
    fn vault_with_encrypted_card_fields_does_not_mutate_original() {
        let mut vault = Vault::default();
        vault.entries.push(make_credit_card_entry("id1"));

        let for_disk = vault_with_encrypted_card_fields(&vault).unwrap();

        // Original continua em claro (save() não deve mutar o vault do caller).
        assert_eq!(
            vault.entries[0].credit_card.as_ref().unwrap().card_number,
            "4111111111111111"
        );
        // Cópia pra disco está cifrada.
        assert_ne!(
            for_disk.entries[0]
                .credit_card
                .as_ref()
                .unwrap()
                .card_number,
            "4111111111111111"
        );
    }

    #[test]
    fn encrypt_then_decrypt_whole_vault_round_trips() {
        let mut vault = Vault::default();
        vault.entries.push(make_credit_card_entry("id1"));

        let mut for_disk = vault_with_encrypted_card_fields(&vault).unwrap();
        decrypt_card_fields_in_place(&mut for_disk);

        let card = for_disk.entries[0].credit_card.as_ref().unwrap();
        assert_eq!(card.card_number, "4111111111111111");
        assert_eq!(card.cvv, "123");
    }

    // --- testes de manifesto/entrada (Vault por-entrada) ---

    #[test]
    fn manifest_encrypt_decrypt_round_trips() {
        let mut entries = std::collections::HashMap::new();
        entries.insert(
            "id1".to_string(),
            ManifestEntryRef {
                cid: "ar://tx1".to_string(),
                content_hash: "0xabc".to_string(),
                updated_at: 123,
            },
        );
        let manifest = VaultManifest {
            version: 1,
            vault_version: 7,
            entries,
            profile_names: vec!["Trabalho".to_string()],
            device_permissions: vec![DeviceVaultPermission {
                pub_key: "0xabc".to_string(),
                can_write: true,
            }],
        };

        let blob = encrypt_manifest(&manifest).unwrap();
        assert!(blob.starts_with(MANIFEST_MAGIC), "blob deve começar com o magic prefix");

        // Sem `decrypt_manifest` no Desktop ainda (ver comentário de
        // `encrypt_manifest`) — verifica o formato direto com os primitivos
        // já usados em produção (`decrypt` + parse), mesmo papel que o
        // `tryDecodeManifest` do Mobile cumpre do lado dele.
        let json = decrypt(&blob[MANIFEST_MAGIC.len()..]).unwrap();
        let decoded: VaultManifest = serde_json::from_slice(&json).unwrap();
        assert_eq!(decoded.version, 1);
        assert_eq!(decoded.vault_version, 7);
        assert_eq!(decoded.entries["id1"].cid, "ar://tx1");
        assert_eq!(decoded.entries["id1"].content_hash, "0xabc");
        assert_eq!(decoded.profile_names, vec!["Trabalho".to_string()]);
        assert_eq!(decoded.device_permissions[0].pub_key, "0xabc");
    }

    #[test]
    fn entry_encrypt_decrypt_round_trips_including_credit_card() {
        let entry = make_credit_card_entry("id1");

        let blob = encrypt_entry(&entry).unwrap();
        // Em disco/rede, card_number/cvv nunca aparecem em claro — mesma
        // garantia que vault_with_encrypted_card_fields já dá pro vault
        // inteiro, agora por entrada.
        assert!(!blob.windows(16).any(|w| w == b"4111111111111111"));

        // Sem `decrypt_entry` no Desktop ainda (ver comentário de
        // `encrypt_entry`) — mesmo raciocínio do teste do manifesto acima.
        let json = decrypt(&blob).unwrap();
        let mut decoded: VaultEntry = serde_json::from_slice(&json).unwrap();
        let card = decoded.credit_card.as_mut().unwrap();
        card.card_number = try_decrypt_card_field(&card.card_number);
        card.cvv = try_decrypt_card_field(&card.cvv);

        assert_eq!(decoded.id, "id1");
        let card = decoded.credit_card.unwrap();
        assert_eq!(card.card_number, "4111111111111111");
        assert_eq!(card.cvv, "123");
    }

    #[test]
    fn entry_encrypt_decrypt_round_trips_plain_credential() {
        let entry = make_entry("id2", "github.com");
        let blob = encrypt_entry(&entry).unwrap();
        let json = decrypt(&blob).unwrap();
        let decoded: VaultEntry = serde_json::from_slice(&json).unwrap();
        assert_eq!(decoded.id, "id2");
        assert_eq!(decoded.site, "github.com");
    }

    #[test]
    fn entry_blob_matches_ref_requires_hash_and_same_content() {
        let entry = make_credit_card_entry("id1");
        let blob = encrypt_entry(&entry).unwrap();
        let hash = crate::ipfs::keccak256_hex(&blob);
        assert!(entry_blob_bytes_match_ref(&blob, &entry, &hash).unwrap());
        assert!(!entry_blob_bytes_match_ref(&blob, &entry, "0xdead").unwrap());
        let mut changed = entry.clone();
        changed.password = "outra".to_string();
        assert!(!entry_blob_bytes_match_ref(&blob, &changed, &hash).unwrap());
        assert!(entry_blob_bytes_match_ref(&blob, &entry, &hash.to_uppercase()).unwrap());
        let corrupt = [1u8, 2, 3];
        let corrupt_hash = crate::ipfs::keccak256_hex(&corrupt);
        assert!(!entry_blob_bytes_match_ref(&corrupt, &entry, &corrupt_hash).unwrap());
    }

    // --- testes de diff_entries_detailed (Vault por-entrada) ---
    // Mesmos cenários de regressão já cobertos por diff_count, agora
    // confirmando os ids/tipo de mudança devolvidos (não só a contagem).

    #[test]
    fn diff_entries_detailed_reports_added_modified_removed() {
        let mut published = Vault::default();
        published.entries.push(make_entry("id1", "github.com"));
        published.entries.push(make_entry("id2", "gitlab.com"));

        let mut current = Vault::default();
        let mut modified = make_entry("id1", "github.com");
        modified.username = "changed".to_string();
        current.entries.push(modified);
        current.entries.push(make_entry("id3", "new.com"));
        // id2 não está em current — removida.

        let mut result = diff_entries_detailed(&current, &published);
        result.sort_by(|a, b| a.0.cmp(&b.0));
        assert_eq!(
            result,
            vec![
                ("id1".to_string(), EntryDiffKind::Modified),
                ("id2".to_string(), EntryDiffKind::Removed),
                ("id3".to_string(), EntryDiffKind::Added),
            ]
        );
    }

    #[test]
    fn diff_entries_detailed_favorite_toggle_produces_no_phantom_diff() {
        let mut published = Vault::default();
        published.entries.push(make_entry("id1", "github.com"));
        let mut current = Vault {
            version: published.version,
            entries: published.entries.clone(),
            profile_names: published.profile_names.clone(),
            device_permissions: published.device_permissions.clone(),
        };

        current.set_favorite("id1", true);
        current.set_favorite("id1", false);

        assert!(
            diff_entries_detailed(&current, &published).is_empty(),
            "toggle deveria cancelar, sem diff nenhum"
        );
    }

    #[test]
    fn diff_entries_detailed_against_empty_baseline_treats_everything_as_added() {
        // Mesmo baseline vazio (Vault::default()) de quem nunca publicou —
        // primeira publicação nesse esquema: toda entrada aparece como "nova"
        // (migração lazy, sem script de migração em massa).
        let mut current = Vault::default();
        current.entries.push(make_entry("id1", "github.com"));
        current.entries.push(make_entry("id2", "gitlab.com"));

        let mut result = diff_entries_detailed(&current, &Vault::default());
        result.sort_by(|a, b| a.0.cmp(&b.0));
        assert_eq!(
            result,
            vec![
                ("id1".to_string(), EntryDiffKind::Added),
                ("id2".to_string(), EntryDiffKind::Added),
            ]
        );
    }

    #[test]
    fn credit_card_data_debug_redacts_number_and_cvv() {
        let entry = make_credit_card_entry("id1");
        let debug_output = format!("{:?}", entry.credit_card.unwrap());

        assert!(!debug_output.contains("4111111111111111"));
        assert!(!debug_output.contains("123"));
        assert!(debug_output.contains("[redacted]"));
        // Outros campos continuam visíveis — não é uma redação cega.
        assert!(debug_output.contains("Nubank"));
        assert!(debug_output.contains("Fabio Junior"));
    }

    // --- teste de regressão: pending_changes não deve "vazar" por causa da
    // cifra individual (achado crítico da 15.8 — ver decrypt_card_fields_in_place) ---

    #[test]
    fn diff_count_zero_for_identical_vaults_with_credit_card_entry() {
        let mut vault = Vault::default();
        vault.entries.push(make_credit_card_entry("id1"));
        let published = Vault {
            version: vault.version,
            entries: vault.entries.clone(),
            profile_names: vault.profile_names.clone(),
            device_permissions: vault.device_permissions.clone(),
        };

        // Simula o ciclo save()→load() (cifra pro disco, decifra de volta)
        // que aconteceria de verdade num publish — ambos os lados devem
        // continuar batendo depois, sem diferença fantasma.
        let mut round_tripped = vault_with_encrypted_card_fields(&vault).unwrap();
        decrypt_card_fields_in_place(&mut round_tripped);

        assert_eq!(diff_count(&round_tripped, &published), 0);
    }

    // --- P160.11: documento sem cópia local na rotação da chave ---

    fn published_document(id: &str, content: &[u8]) -> VaultEntry {
        let mut entry = make_document_entry(id);
        let doc = entry.document.as_mut().expect("é documento");
        doc.cid = Some(format!("ar://{id}"));
        doc.content_hash = Some(crate::ipfs::keccak256_hex(content));
        entry
    }

    fn missing(id: &str, content_hash: Option<String>) -> MissingDocument {
        MissingDocument {
            entry_id: id.to_string(),
            name: "RG".to_string(),
            cid: format!("ar://{id}"),
            content_hash,
        }
    }

    /// Roda o pré-download com um "gateway" que devolve `served` para todos e
    /// anota os ids gravados.
    async fn prefetch(
        documents: Vec<MissingDocument>,
        served: Result<&'static [u8], &'static str>,
        decrypts: bool,
    ) -> (Result<(), String>, Vec<String>) {
        let stored = std::cell::RefCell::new(Vec::new());
        let result = prefetch_documents(
            documents,
            |_cid| async move { served.map(<[u8]>::to_vec).map_err(str::to_string) },
            |_| decrypts,
            |document, blob| {
                // O que se grava é o que veio da rede.
                assert_eq!(Ok(blob.as_slice()), served.map_err(|_| ()));
                stored.borrow_mut().push(document.entry_id);
                std::future::ready(Ok(()))
            },
        )
        .await;
        (result, stored.into_inner())
    }

    const UNAVAILABLE_RG: &str = "DOCUMENT_UNAVAILABLE:RG";

    #[test]
    fn missing_documents_lists_only_published_documents_without_a_local_copy() {
        let mut vault = Vault::default();
        vault.entries.push(published_document("sem-copia", b"a"));
        vault.entries.push(published_document("com-copia", b"b"));
        vault.entries.push(make_document_entry("nunca-publicado"));
        vault.entries.push(make_entry("senha", "github.com"));

        let found = missing_documents(&vault, |id| Ok(id == "com-copia")).unwrap();

        let found: Vec<_> = found
            .iter()
            .map(|d| (d.entry_id.as_str(), d.name.as_str(), d.cid.as_str()))
            .collect();
        assert_eq!(found, [("sem-copia", "RG", "ar://sem-copia")]);
    }

    #[test]
    fn missing_documents_uses_the_file_name_when_the_name_is_empty() {
        let mut vault = Vault::default();
        let mut entry = published_document("a", b"a");
        entry.document.as_mut().unwrap().name = String::new();
        vault.entries.push(entry);

        let found = missing_documents(&vault, |_| Ok(false)).unwrap();

        let names: Vec<_> = found.iter().map(|d| d.name.as_str()).collect();
        assert_eq!(names, ["rg.pdf"]);
    }

    #[tokio::test]
    async fn prefetch_caches_a_downloaded_document() {
        let hash = crate::ipfs::keccak256_hex(b"cifrado");
        let (result, stored) = prefetch(vec![missing("a", Some(hash))], Ok(b"cifrado"), true).await;

        assert_eq!(result, Ok(()));
        assert_eq!(stored, ["a"]);
    }

    #[tokio::test]
    async fn prefetch_accepts_a_document_without_a_stored_hash_that_decrypts() {
        let (result, stored) = prefetch(vec![missing("a", None)], Ok(b"cifrado"), true).await;

        assert_eq!(result, Ok(()));
        assert_eq!(stored, ["a"]);
    }

    #[tokio::test]
    async fn prefetch_stores_every_document() {
        let both = vec![missing("a", None), missing("b", None)];
        let (result, stored) = prefetch(both, Ok(b"cifrado"), true).await;

        assert_eq!(result, Ok(()));
        assert_eq!(stored, ["a", "b"]);
    }

    #[tokio::test]
    async fn prefetch_fails_with_the_name_when_the_download_fails() {
        let (result, stored) = prefetch(vec![missing("a", None)], Err("sem rede"), true).await;

        assert_eq!(result, Err(UNAVAILABLE_RG.to_string()));
        assert!(stored.is_empty());
    }

    #[tokio::test]
    async fn prefetch_rejects_a_blob_whose_hash_does_not_match() {
        let hash = crate::ipfs::keccak256_hex(b"cifrado");
        let (result, stored) =
            prefetch(vec![missing("a", Some(hash))], Ok(b"outra coisa"), true).await;

        assert_eq!(result, Err(UNAVAILABLE_RG.to_string()));
        assert!(stored.is_empty());
    }

    // Outro aparelho pode ainda abrir: a rotação não decide sozinha que se perdeu.
    #[tokio::test]
    async fn prefetch_refuses_a_verified_blob_that_does_not_decrypt() {
        let hash = crate::ipfs::keccak256_hex(b"cifrado");
        let (result, stored) =
            prefetch(vec![missing("a", Some(hash))], Ok(b"cifrado"), false).await;

        assert_eq!(result, Err(UNAVAILABLE_RG.to_string()));
        assert!(stored.is_empty());
    }

    #[test]
    fn a_downloaded_blob_is_only_cached_while_the_entry_is_the_same() {
        let mut vault = Vault::default();
        vault.entries.push(published_document("a", b"a"));
        let hash = crate::ipfs::keccak256_hex(b"a");
        let document = missing("a", Some(hash.clone()));

        assert!(still_missing(&vault, &document, false));
        assert!(
            !still_missing(&vault, &document, true),
            "a cópia local anexada durante o download seria sobrescrita"
        );
        assert!(!still_missing(&vault, &missing("b", Some(hash)), false));
        assert!(!still_missing(&vault, &missing("a", None), false));
        vault.entries[0].document.as_mut().unwrap().cid = Some("ar://outro".to_string());
        assert!(!still_missing(&vault, &document, false));
    }

    // Por texto, como a ligação dos comandos: `load()` e o disco são do usuário real.
    #[test]
    fn caching_a_download_reads_the_vault_and_the_disk_again() {
        // No Windows o checkout vem com CRLF.
        let source = include_str!("vault.rs").replace("\r\n", "\n");
        let start = source
            .find("pub(crate) fn cache_if_still_missing(")
            .unwrap();
        let body = &source[start..];
        let body: String = body[..body.find("\n}\n").unwrap()]
            .split_whitespace()
            .collect();

        assert!(
            body.contains("has_local=read_document_blob(&document.entry_id)?.is_some()"),
            "{body}"
        );
        assert!(
            body.contains("still_missing(&load()?,document,has_local)"),
            "{body}"
        );
    }

    #[test]
    fn rotation_refuses_a_published_document_without_a_local_copy() {
        let mut vault = Vault::default();
        vault.entries.push(published_document("a", b"a"));

        let result = documents_to_reencrypt(&vault, |_| Ok(None), |b| Ok(b.to_vec()));

        assert_eq!(result, Err(UNAVAILABLE_RG.to_string()));
    }

    #[test]
    fn rotation_names_the_document_whose_local_copy_does_not_decrypt() {
        let mut vault = Vault::default();
        vault.entries.push(published_document("a", b"a"));

        let result = documents_to_reencrypt(
            &vault,
            |_| Ok(Some(b"lixo".to_vec())),
            |_| Err("chave errada".to_string()),
        );

        assert_eq!(result, Err(UNAVAILABLE_RG.to_string()));
    }

    #[test]
    fn rotation_skips_never_published_documents() {
        let mut vault = Vault::default();
        vault.entries.push(published_document("com-copia", b"b"));
        vault.entries.push(make_document_entry("nunca-publicado"));

        let result = documents_to_reencrypt(
            &vault,
            |id| Ok((id == "com-copia").then(|| b"claro".to_vec())),
            |b| Ok(b.to_vec()),
        );

        assert_eq!(
            result,
            Ok(vec![("com-copia".to_string(), b"claro".to_vec())])
        );
    }
}
