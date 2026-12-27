use keyring::Entry;
use std::path::{Path, PathBuf};

/// Retorna o diretório `.truthid` do usuário, criando-o se não existir.
///
/// Ordem: `$HOME` → (só no Windows) `%USERPROFILE%` → `/tmp` (Docker, CI).
/// No Windows o `HOME` normalmente não existe, e antes disso tudo caía em
/// `\tmp\.truthid` na raiz do disco, fora do perfil do usuário (P95, achado
/// da revisão de segurança do winget-pkgs). Se o diretório novo ainda não
/// existe e o antigo sim, ele é movido pra lá uma vez só.
pub(crate) fn truthid_dir() -> Result<PathBuf, String> {
    let dir = resolve_truthid_dir(
        std::env::var("HOME").ok(),
        std::env::var("USERPROFILE").ok(),
        cfg!(windows),
    );
    if cfg!(windows) {
        migrate_legacy_tmp_dir(&dir, &Path::new("/tmp").join(".truthid"));
    }
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn resolve_truthid_dir(home: Option<String>, userprofile: Option<String>, windows: bool) -> PathBuf {
    let non_empty = |v: Option<String>| v.filter(|s| !s.trim().is_empty());
    let base = non_empty(home)
        .or_else(|| if windows { non_empty(userprofile) } else { None })
        .unwrap_or_else(|| "/tmp".to_string());
    Path::new(&base).join(".truthid")
}

/// Move `legacy` pra `dir` se `dir` ainda não existe. Só renomeia (nunca
/// apaga nem sobrescreve): se falhar ou `dir` já existir, deixa tudo como
/// está — os dados antigos não se perdem.
fn migrate_legacy_tmp_dir(dir: &Path, legacy: &Path) {
    if dir == legacy || dir.exists() || !legacy.is_dir() {
        return;
    }
    if let Some(parent) = dir.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let _ = std::fs::rename(legacy, dir);
}

/// Retorna o caminho completo para um arquivo dentro de `$HOME/.truthid/`.
/// Ex: `truthid_file_path("device.key")` → `$HOME/.truthid/device.key`
pub(crate) fn truthid_file_path(name: &str) -> Result<PathBuf, String> {
    truthid_dir().map(|d| d.join(name))
}

/// Lê todo o conteúdo de um arquivo binário.
pub(crate) fn read_file(path: &Path) -> Result<Vec<u8>, String> {
    std::fs::read(path).map_err(|e| e.to_string())
}

/// Escreve dados binários em um arquivo, criando o diretório pai se necessário.
pub(crate) fn write_file(path: &Path, data: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    std::fs::write(path, data).map_err(|e| e.to_string())
}

/// Como `write_file`, mas atômico (`write_file_atomic`) e com permissão 0o600
/// (leitura/escrita só pro dono) no Unix, já na criação do arquivo. Usado
/// pelos arquivos cifrados do vault (`vault.rs`) e pelos fallbacks de segredo
/// em texto plano que só existem quando o keyring do SO não está disponível
/// (`device.key`, `vault.key`, `arweave_wallet.json`). Sem isso, o arquivo sai
/// com o umask padrão do sistema (tipicamente 0o644, mundo-legível). No
/// Windows é no-op — ACL de arquivo é outro mecanismo, fora de escopo; por
/// isso o fallback em texto plano é sinalizado ao usuário
/// (`plaintext_secrets_state`).
pub(crate) fn write_secret_file(path: &Path, data: &[u8]) -> Result<(), String> {
    write_file_atomic(path, data, true)
}

/// Como `write_secret_file`, mas NUNCA substitui um destino que já exista
/// (P117, item 7): grava o temporário (0o600 na criação) e o publica com
/// `hard_link`, que falha com `AlreadyExists` se o destino existir, inclusive
/// um link simbólico. Com dois processos ou um arquivo criado entre a decisão
/// e a gravação, a segunda gravação perde em vez de apagar a chave da primeira.
/// O temporário é sempre apagado depois.
pub(crate) fn write_secret_file_new(path: &Path, data: &[u8]) -> Result<(), String> {
    use std::io::Write;

    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = atomic_tmp_path(path);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&tmp).map_err(|e| e.to_string())?;
    let result = (|| -> Result<(), String> {
        file.write_all(data).map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        std::fs::hard_link(&tmp, path).map_err(|e| e.to_string())
    })();
    drop(file);
    let _ = std::fs::remove_file(&tmp);
    // Persiste a entrada do diretório (como `write_via_tmp`): sem isso, depois
    // de uma queda de energia a chave recém-criada pode não existir e o endereço
    // já foi mostrado. Falhar aqui não desfaz a gravação.
    #[cfg(unix)]
    {
        if result.is_ok() {
            if let Some(dir) = path
                .parent()
                .and_then(|parent| std::fs::File::open(parent).ok())
            {
                let _ = dir.sync_all();
            }
        }
    }
    result
}

/// Nome do temporário de `write_file_atomic`: no mesmo diretório do destino
/// (o `rename` só é atômico dentro do mesmo sistema de arquivos), oculto, com
/// o pid, a hora e um contador, para duas gravações do mesmo caminho não
/// colidirem, nem entre threads, nem entre processos, nem depois de um
/// reinício com o mesmo pid (em contêiner o pid costuma ser 1 e o contador
/// recomeça em 0: sem a hora, a primeira gravação bateria no temporário que um
/// crash anterior deixou).
fn atomic_tmp_path(path: &Path) -> PathBuf {
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".to_string());
    let n = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    path.with_file_name(format!(".{name}.{}.{nanos}.{n}.tmp", std::process::id()))
}

/// Grava `data` em `path` sem deixar o arquivo truncado se o processo morrer
/// no meio (P113). `secret` grava com permissão 0o600 no Unix, já na criação;
/// com `secret = false` o arquivo novo sai com a permissão padrão (a de um
/// destino que já existia não é preservada: o `rename` troca o arquivo).
/// Um link simbólico no destino é substituído por um arquivo comum, em vez de
/// ter o alvo regravado. Se o processo morrer entre criar e renomear, sobra um
/// `.<nome>.….tmp`; o de um segredo da lista do aviso acende
/// `plaintext_secrets_state` (P115.1, com texto próprio na UI), mas nada o
/// apaga.
pub(crate) fn write_file_atomic(path: &Path, data: &[u8], secret: bool) -> Result<(), String> {
    write_file_atomic_with(path, data, secret, |_| {})
}

/// Núcleo de `write_file_atomic`. `before_rename` recebe o caminho do
/// temporário e roda depois de gravá-lo e antes do `rename`: é a costura que
/// deixa um teste observar o estado do meio (destino antigo, temporário novo).
/// Em produção é `|_| {}`.
fn write_file_atomic_with(
    path: &Path,
    data: &[u8],
    secret: bool,
    before_rename: impl FnOnce(&Path),
) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    write_via_tmp(path, &atomic_tmp_path(path), data, secret, before_rename)
}

/// Grava em `tmp` (criado com `create_new`, nunca sobre um arquivo que já
/// exista) e faz o `rename` para `path`. Só apaga `tmp` se foi ele que o
/// criou: se o `create_new` falha porque o nome já existe, o arquivo é de
/// outro e fica como está. As mensagens de erro vêm do SO e não trazem o
/// conteúdo gravado.
fn write_via_tmp(
    path: &Path,
    tmp: &Path,
    data: &[u8],
    secret: bool,
    before_rename: impl FnOnce(&Path),
) -> Result<(), String> {
    use std::io::Write;

    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    // 0o600 já na criação: não há instante em que o segredo exista com a
    // permissão padrão (um `chmod` depois da escrita deixaria essa janela).
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        if secret {
            options.mode(0o600);
        }
    }
    #[cfg(not(unix))]
    let _ = secret;
    let mut file = options.open(tmp).map_err(|e| e.to_string())?;
    // A partir daqui o temporário é nosso: qualquer falha o apaga.
    let result = (move || -> Result<(), String> {
        file.write_all(data).map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
        // Fecha o arquivo antes do rename (no Windows renomear um arquivo
        // ainda aberto pode falhar).
        drop(file);
        before_rename(tmp);
        std::fs::rename(tmp, path).map_err(|e| e.to_string())?;
        // Persiste a entrada do diretório: sem isso, depois de uma queda de
        // energia um arquivo recém-criado (device.key) pode não existir, e o
        // app geraria outra chave. Falhar aqui não desfaz a gravação.
        #[cfg(unix)]
        {
            if let Some(dir) = path
                .parent()
                .and_then(|parent| std::fs::File::open(parent).ok())
            {
                let _ = dir.sync_all();
            }
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(tmp);
    }
    result
}

/// Lê o conteúdo de um arquivo de texto.
pub(crate) fn read_text(path: &Path) -> Result<String, String> {
    std::fs::read_to_string(path).map_err(|e| e.to_string())
}

/// Lê e desserializa um arquivo JSON. Arquivo ausente ou vazio (só espaços
/// também) vira `Ok(T::default())`; erro de I/O que não seja "não existe"
/// (permissão, caminho que é diretório, texto que não é UTF-8) e JSON
/// inválido viram `Err`, pra o chamador não confundir "ilegível" com
/// "nunca configurado" e sobrescrever ou ignorar dados do usuário.
///
/// A mensagem de erro nunca traz o conteúdo do arquivo (pode ter segredo,
/// ex.: a `api_key` do bundler): só o nome do arquivo e a categoria do erro.
/// Do `serde_json::Error` usa só categoria, linha e coluna, e não o
/// `Display`, que nos erros de tipo ecoa o valor lido (`invalid type:
/// string "..."`).
pub(crate) fn load_json<T: serde::de::DeserializeOwned + Default>(
    path: &Path,
) -> Result<T, String> {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".to_string());
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(T::default()),
        Err(e) => return Err(format!("cannot read {name} ({})", e.kind())),
    };
    // Editores do Windows gravam UTF-8 com BOM (U+FEFF); `trim` e o serde não
    // o aceitam (P114.1).
    let raw = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
    if raw.trim().is_empty() {
        return Ok(T::default());
    }
    serde_json::from_str(raw).map_err(|e| {
        format!(
            "{name} is not valid JSON ({:?}, line {}, column {})",
            e.classify(),
            e.line(),
            e.column()
        )
    })
}

/// Serializa um valor como JSON pretty-printed e salva no arquivo, de forma
/// atômica. `secret = true` grava com 0o600 (o JSON tem segredo, ex.: `api_key`).
pub(crate) fn save_json<T: serde::Serialize + ?Sized>(
    path: &Path,
    value: &T,
    secret: bool,
) -> Result<(), String> {
    let json = serde_json::to_string_pretty(value).map_err(|e| e.to_string())?;
    write_file_atomic(path, json.as_bytes(), secret)
}

/// Arquivos em texto plano que só existem quando o keyring do SO falhou
/// (fallback de `set_keyring_or_file`). `app_lock.enc` fica de fora: é um
/// blob já cifrado, não um segredo em claro.
const PLAINTEXT_FALLBACK_FILES: [&str; 4] = [
    "device.key",
    "vault.key",
    "arweave_wallet.json",
    "local_wallet.key",
];

/// O que o aviso de segredo em texto plano encontrou (P95). A UI diz coisas
/// diferentes: "o keyring falhou" (arquivo final) não serve para quem só tem
/// um `.tmp` órfão, que nenhum conserto do keyring apaga (P115.1).
#[derive(serde::Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum PlaintextSecrets {
    /// Nenhum segredo em texto plano.
    None,
    /// Algum segredo está em arquivo de texto plano em vez do keyring do SO.
    Files,
    /// Só sobrou o temporário de uma gravação interrompida, com o segredo em claro.
    OrphanTmpOnly,
}

/// Diz a `~/.truthid` o que há de segredo em texto plano. Só lê; nada é apagado.
pub(crate) fn plaintext_secrets_state() -> PlaintextSecrets {
    let Ok(dir) = truthid_dir() else {
        return PlaintextSecrets::None;
    };
    plaintext_secrets_in_dir(&dir)
}

fn plaintext_secrets_in_dir(dir: &Path) -> PlaintextSecrets {
    if PLAINTEXT_FALLBACK_FILES
        .iter()
        .any(|name| dir.join(name).is_file())
    {
        PlaintextSecrets::Files
    } else if has_orphan_secret_tmp(dir) {
        PlaintextSecrets::OrphanTmpOnly
    } else {
        PlaintextSecrets::None
    }
}

/// `true` se `name` é o temporário de `write_file_atomic` de um dos segredos:
/// `.<segredo>.<pid>.<nanos>.<n>.tmp`, com os três campos só de dígitos (ver
/// `atomic_tmp_path`). É o que sobra se o processo morre entre criar o
/// temporário e o `rename` (P115.1). Estrito de propósito: o backup do reset
/// (`.device.key.invalid.….tmp`) e outros nomes parecidos não contam.
fn is_orphan_secret_tmp(name: &str) -> bool {
    let Some(rest) = name.strip_prefix('.') else {
        return false;
    };
    PLAINTEXT_FALLBACK_FILES.iter().any(|secret| {
        rest.strip_prefix(secret)
            .and_then(|after| after.strip_prefix('.'))
            .and_then(|after| after.strip_suffix(".tmp"))
            .is_some_and(is_pid_nanos_counter)
    })
}

/// `<pid>.<nanos>.<n>`: exatamente três campos, cada um só de dígitos.
fn is_pid_nanos_counter(middle: &str) -> bool {
    let fields: Vec<&str> = middle.split('.').collect();
    fields.len() == 3
        && fields
            .iter()
            .all(|f| !f.is_empty() && f.bytes().all(|b| b.is_ascii_digit()))
}

/// Só lê o diretório; nada é apagado. Um diretório ilegível conta como "sem
/// órfão" (o aviso é um auxílio, não pode falhar a abertura do app). Usa o
/// tipo da entrada, que não segue link simbólico: o temporário de
/// `write_file_atomic` nasce com `create_new` e nunca é um link.
fn has_orphan_secret_tmp(dir: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    entries.flatten().any(|entry| {
        entry.file_name().to_str().is_some_and(is_orphan_secret_tmp)
            && entry.file_type().is_ok_and(|t| t.is_file())
    })
}

/// Resultado de consultar uma entrada do keyring do SO (P110b).
#[derive(Clone, PartialEq)]
pub(crate) enum KeyringRead {
    /// A entrada existe (pode ser vazia).
    Found(String),
    /// O keyring respondeu que a entrada não existe (`NoEntry`).
    Absent,
    /// O keyring não respondeu: bloqueado, sem Secret Service, erro de
    /// plataforma. Não prova que a chave não existe.
    Unavailable,
}

// `Debug` manual: `Found` carrega o segredo, que não pode sair num `{:?}`.
impl std::fmt::Debug for KeyringRead {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            KeyringRead::Found(_) => f.write_str("Found(<redacted>)"),
            KeyringRead::Absent => f.write_str("Absent"),
            KeyringRead::Unavailable => f.write_str("Unavailable"),
        }
    }
}

/// Só `NoEntry` quer dizer "a entrada não existe". Qualquer outro erro
/// (`PlatformFailure`, `NoStorageAccess`, `Ambiguous`, ...) é "o keyring não
/// respondeu" e não prova que não há segredo.
fn classify_keyring_result(result: Result<String, keyring::Error>) -> KeyringRead {
    match result {
        Ok(value) => KeyringRead::Found(value),
        Err(keyring::Error::NoEntry) => KeyringRead::Absent,
        Err(_) => KeyringRead::Unavailable,
    }
}

pub(crate) fn read_keyring(service: &str, account: &str) -> KeyringRead {
    #[cfg(test)]
    if let Some(forced) = test_keyring::forced(service) {
        return forced;
    }
    adapt_real_read(classify_keyring_result(
        Entry::new(service, account).and_then(|e| e.get_password()),
    ))
}

/// Resultado de apagar uma entrada do keyring do SO (P117, AL2).
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum KeyringDelete {
    /// O keyring apagou a entrada.
    Removed,
    /// O keyring respondeu que a entrada não existe (`NoEntry`): nada a apagar.
    Absent,
    /// O keyring não respondeu (bloqueado, sem Secret Service): uma entrada
    /// pode ter sobrevivido lá.
    Unconfirmed,
}

/// Só `Ok` e `NoEntry` confirmam; qualquer outro erro é "não confirmado".
fn classify_keyring_delete(result: Result<(), keyring::Error>) -> KeyringDelete {
    match result {
        Ok(()) => KeyringDelete::Removed,
        Err(keyring::Error::NoEntry) => KeyringDelete::Absent,
        Err(_) => KeyringDelete::Unconfirmed,
    }
}

pub(crate) fn delete_keyring(service: &str, account: &str) -> KeyringDelete {
    #[cfg(test)]
    if let Some(forced) = test_keyring::forced_delete(service) {
        return forced;
    }
    classify_keyring_delete(Entry::new(service, account).and_then(|e| e.delete_password()))
}

/// Em produção, a leitura real vale como veio.
#[cfg(not(test))]
fn adapt_real_read(read: KeyringRead) -> KeyringRead {
    read
}

/// Só em teste: os testes que usam o serviço real (vault, signer) rodam no CI
/// sem Secret Service e contam com "sem entrada" para gerar a chave em
/// arquivo. O caminho "indisponível" é provado com `test_keyring::force` e o
/// mapeamento de erros, com `classify_keyring_result`.
#[cfg(test)]
fn adapt_real_read(read: KeyringRead) -> KeyringRead {
    if read == KeyringRead::Unavailable {
        KeyringRead::Absent
    } else {
        read
    }
}

/// Recusas fixas da saída "criar a chave em arquivo" das wallets (P117, item
/// 7); testes e UI as comparam por igualdade.
pub(crate) const CREATE_IN_FILE_REFUSED_KEYRING_RESPONDED: &str =
    "key creation in a file refused: the OS keyring responded, so use the normal flow";
pub(crate) const CREATE_IN_FILE_REFUSED_FILE_EXISTS: &str =
    "key creation in a file refused: a key file already exists";

/// Decide se uma chave pode ser criada em arquivo (P117, item 7). Função pura.
/// Só vale com o keyring SEM responder (`Unavailable`) e sem nenhum arquivo
/// (válido, inválido ou vazio): com o keyring respondendo o caminho é o normal,
/// e com arquivo criar por cima o destruiria.
fn plan_create_in_file(keyring: &KeyringRead, file_exists: bool) -> Result<(), String> {
    if *keyring != KeyringRead::Unavailable {
        return Err(CREATE_IN_FILE_REFUSED_KEYRING_RESPONDED.to_string());
    }
    if file_exists {
        return Err(CREATE_IN_FILE_REFUSED_FILE_EXISTS.to_string());
    }
    Ok(())
}

/// O nome já está ocupado? `symlink_metadata` e não `exists`: um link simbólico
/// pendente conta como ocupado (o `hard_link` o recusa, e `exists` o daria como
/// livre). Um erro que não seja "não existe" (permissão no `stat`) não vira
/// "livre".
fn path_taken(path: &Path) -> Result<bool, String> {
    match std::fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.to_string()),
    }
}

/// Lê o keyring e o arquivo e aplica `plan_create_in_file`. O chamador segura o
/// lock da wallet.
pub(crate) fn check_create_in_file(
    service: &str,
    account: &str,
    path: &Path,
) -> Result<(), String> {
    let keyring = read_keyring(service, account);
    plan_create_in_file(&keyring, path_taken(path)?)
}

/// Grava a chave nova SEM substituir um arquivo que já exista (o lock só vale
/// dentro do processo: outro processo pode ter criado o arquivo depois da
/// decisão). Se a gravação falha e o nome está ocupado, a recusa é a de "arquivo
/// existe".
pub(crate) fn create_secret_file_new(path: &Path, data: &[u8]) -> Result<(), String> {
    write_secret_file_new(path, data).map_err(|e| match path_taken(path) {
        Ok(true) => CREATE_IN_FILE_REFUSED_FILE_EXISTS.to_string(),
        _ => e,
    })
}

/// Restaura um segredo de wallet (o restore de backup, P117 item 7) direto em
/// arquivo 0600, por escolha explícita da pessoa. Só com o lock das wallets
/// preso (`&WalletGuard` é a prova). Decide de novo sob o lock (keyring sem
/// responder e sem nenhum arquivo) e grava SEM substituir. `after_check` é a
/// costura de teste, entre a decisão e a gravação; em produção é `|| {}`.
/// Grava DIRETO em arquivo, sem `set_keyring_or_file` (que tentaria o keyring
/// antes: num keyring só bloqueado ele poderia aceitar e trocar uma chave que a
/// leitura não conseguiu ver).
pub(crate) fn restore_secret_in_file_locked(
    _guard: &crate::wallet_lock::WalletGuard,
    service: &str,
    account: &str,
    path: &Path,
    data: &str,
    after_check: impl FnOnce(),
) -> Result<(), String> {
    check_create_in_file(service, account, path)?;
    after_check();
    create_secret_file_new(path, data.as_bytes())
}

pub(crate) const KEYRING_UNAVAILABLE_ERROR: &str = "keyring unavailable and no fallback file found: the OS \
keyring did not respond. Unlock it and try again; if this system has no keyring (no Secret \
Service on Linux), install one";

/// Só migra o arquivo para o keyring se o keyring respondeu: com
/// `Unavailable` um `set_password` bem-sucedido poderia sobrescrever uma
/// entrada que a leitura não conseguiu ver (P110b, achado da auditoria).
fn should_migrate_file_secret(keyring: &KeyringRead, value: &str) -> bool {
    !value.is_empty() && *keyring != KeyringRead::Unavailable
}

/// Só em teste: força o que `read_keyring` devolve para um serviço de
/// keyring, para os testes não dependerem do keyring de quem os roda (o CI
/// não tem Secret Service). Chaveado pelo nome do serviço, que cada teste
/// escolhe único; vale também para as threads que o teste dispara.
#[cfg(test)]
pub(crate) mod test_keyring {
    use super::KeyringRead;
    use std::collections::HashMap;
    use std::sync::{Mutex, OnceLock};

    fn forced_map() -> &'static Mutex<HashMap<String, KeyringRead>> {
        static MAP: OnceLock<Mutex<HashMap<String, KeyringRead>>> = OnceLock::new();
        MAP.get_or_init(|| Mutex::new(HashMap::new()))
    }

    pub(crate) fn force(service: &str, read: KeyringRead) {
        forced_map()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(service.to_string(), read);
    }

    pub(crate) fn forced(service: &str) -> Option<KeyringRead> {
        forced_map()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(service)
            .cloned()
    }

    /// O que a GRAVAÇÃO no keyring (`set_password`) faz para um serviço de teste
    /// (P124). Sem isto a gravação usa o `Entry` real: no CI Linux não há Secret
    /// Service e ela falha (o segredo cai em arquivo), mas no Windows e no macOS
    /// o keyring real aceita e os testes que esperam o arquivo caem.
    #[derive(Clone, Copy, Debug, PartialEq)]
    pub(crate) enum KeyringWrite {
        /// O keyring recusa: o segredo cai em arquivo (o que o CI Linux faz).
        Refuse,
        /// O keyring aceita: nada vai para arquivo, e a releitura que confere a
        /// migração é presumida (não há armazenamento de verdade por trás).
        Accept,
    }

    fn forced_write_map() -> &'static Mutex<HashMap<String, KeyringWrite>> {
        static MAP: OnceLock<Mutex<HashMap<String, KeyringWrite>>> = OnceLock::new();
        MAP.get_or_init(|| Mutex::new(HashMap::new()))
    }

    pub(crate) fn force_write(service: &str, write: KeyringWrite) {
        forced_write_map()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(service.to_string(), write);
    }

    pub(crate) fn forced_write(service: &str) -> Option<KeyringWrite> {
        forced_write_map()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(service)
            .copied()
    }

    fn forced_delete_map() -> &'static Mutex<HashMap<String, super::KeyringDelete>> {
        static MAP: OnceLock<Mutex<HashMap<String, super::KeyringDelete>>> = OnceLock::new();
        MAP.get_or_init(|| Mutex::new(HashMap::new()))
    }

    /// Força o que `delete_keyring` devolve para um serviço (sem isto o delete
    /// usa o `Entry` real, que no CI não tem Secret Service).
    pub(crate) fn force_delete(service: &str, result: super::KeyringDelete) {
        forced_delete_map()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(service.to_string(), result);
    }

    /// Se há portão para o serviço (`block_delete`), espera aqui até o teste
    /// soltá-lo, SEM segurar o mapa: o teste ainda precisa usar os outros
    /// serviços (e `clear`) enquanto esta thread está parada.
    pub(crate) fn forced_delete(service: &str) -> Option<super::KeyringDelete> {
        let result = forced_delete_map()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(service)
            .copied()?;
        let gate = delete_gates()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(service)
            .cloned();
        if let Some(gate) = gate {
            // `Err` (o `Sender` foi largado) também solta: um teste que entra
            // em pânico não deixa a thread presa.
            let _ = gate.lock().unwrap_or_else(|e| e.into_inner()).recv();
        }
        Some(result)
    }

    type DeleteGate = std::sync::Arc<Mutex<std::sync::mpsc::Receiver<()>>>;

    fn delete_gates() -> &'static Mutex<HashMap<String, DeleteGate>> {
        static MAP: OnceLock<Mutex<HashMap<String, DeleteGate>>> = OnceLock::new();
        MAP.get_or_init(|| Mutex::new(HashMap::new()))
    }

    /// Como `force_delete`, mas o delete só devolve `result` depois que o teste
    /// solta o portão: enviar `()` no `Sender` devolvido ou largá-lo. Simula o
    /// prompt do keyring que ninguém responde (AL20). Um `service` próprio por
    /// teste: o mapa é global e os testes rodam em paralelo.
    pub(crate) fn block_delete(
        service: &str,
        result: super::KeyringDelete,
    ) -> std::sync::mpsc::Sender<()> {
        force_delete(service, result);
        let (release, gate) = std::sync::mpsc::channel();
        delete_gates()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(service.to_string(), std::sync::Arc::new(Mutex::new(gate)));
        release
    }

    pub(crate) fn clear(service: &str) {
        forced_map()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(service);
        forced_write_map()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(service);
        forced_delete_map()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(service);
        delete_gates()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(service);
    }

    /// Ambiente isolado para os testes de segredo: serviço de keyring único,
    /// com o resultado da LEITURA forçado, e diretório temporário único para o
    /// arquivo de fallback. Não toca o `~/.truthid` nem a entrada real do
    /// usuário no serviço padrão. A gravação (`set_keyring_or_file`) e a
    /// migração recusam o keyring (`KeyringWrite::Refuse`) e caem em arquivo,
    /// que é o que os testes assumem, em qualquer sistema (P124). O teste que
    /// quer o keyring aceitando chama `force_write(.., Accept)`; o `Accept` NÃO
    /// guarda o valor (uma releitura depois dele vê o que `read` forçou, não o
    /// que foi gravado) e a conferência da migração é presumida. **Limite:** só
    /// a gravação e a migração têm costura. Ainda usam o keyring real: o
    /// `delete_keyring` sem `force_delete` e os `Entry` de produção em `lib.rs`.
    pub(crate) struct Sandbox {
        pub(crate) service: String,
        dir: std::path::PathBuf,
    }

    impl Sandbox {
        pub(crate) fn new(label: &str, read: KeyringRead) -> Self {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let unique = format!("{label}-{}-{nanos}", std::process::id());
            let dir = std::env::temp_dir().join(format!("truthid_sandbox_{unique}"));
            std::fs::create_dir_all(&dir).unwrap();
            let service = format!("truthid-test-{unique}");
            force(&service, read);
            force_write(&service, KeyringWrite::Refuse);
            Self { service, dir }
        }

        pub(crate) fn path(&self) -> std::path::PathBuf {
            self.dir.join("secret.key")
        }

        /// Outro caminho dentro do mesmo diretório temporário (ex.: o marcador
        /// do app lock, que mora ao lado do arquivo do segredo).
        pub(crate) fn path_named(&self, name: &str) -> std::path::PathBuf {
            self.dir.join(name)
        }
    }

    impl Drop for Sandbox {
        fn drop(&mut self) {
            clear(&self.service);
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }
}

/// Lê um segredo de texto (chave hex, blob cifrado, JSON) do keyring do SO,
/// com fallback em arquivo — padrão repetido em `get_device_key_hex`
/// (`lib.rs`), `get_arweave_wallet` (`lib.rs`), `get_local_wallet_key_hex`
/// (`local_wallet.rs`) e `get_app_lock_blob_hex` (`app_lock.rs`) antes desta
/// extração (achado de reuso, P84 #9). Retorna `Ok(None)` quando não há
/// segredo em nenhum dos dois lugares — cabe a cada chamador decidir a
/// mensagem de "não encontrado" (elas variam: "gere uma primeiro", "bloqueio
/// não está habilitado", etc). Um erro de I/O real lendo o arquivo de
/// fallback ainda propaga como `Err`, não vira `None` silenciosamente. O mesmo
/// vale para o keyring que não responde (bloqueado, sem Secret Service) sem
/// arquivo de fallback (P110b): `Err`, porque `None` diria "sem segredo".
///
/// Trata uma entrada de keyring vazia como "não existe" (achado real, P71):
/// `entry.get_password()` só falha (`Err`) se a entrada não existir — uma
/// entrada vazia é um `Ok` "válido" do ponto de vista do keyring, que antes
/// mascarava por completo o fallback em arquivo se não filtrada aqui.
pub(crate) fn get_keyring_or_file(
    service: &str,
    account: &str,
    path: &Path,
) -> Result<Option<String>, String> {
    let keyring = read_keyring(service, account);
    if let KeyringRead::Found(value) = &keyring {
        if !value.trim().is_empty() {
            return Ok(Some(value.clone()));
        }
    }

    if path.exists() {
        let value = read_text(path)?.trim().to_string();
        // Keyring voltou a funcionar: sobe o segredo pra lá e apaga o texto
        // plano (senão o aviso de P95 nunca some e a chave segue exposta).
        if should_migrate_file_secret(&keyring, &value) {
            migrate_file_to_keyring(service, account, path, &value);
        }
        return Ok(Some(value));
    }

    // P110b: keyring que não respondeu e sem arquivo não prova "sem segredo":
    // a chave pode estar dentro dele. Quem gera (device key) não pode gerar
    // outra por cima. Sem eco do serviço nem do valor.
    if keyring == KeyringRead::Unavailable {
        return Err(KEYRING_UNAVAILABLE_ERROR.to_string());
    }

    Ok(None)
}

/// Tenta mover um segredo do arquivo de fallback pro keyring do SO. Só apaga
/// o arquivo depois de reler o valor do keyring e conferir que é idêntico;
/// qualquer falha deixa o arquivo como está (nada se perde).
pub(crate) fn migrate_file_to_keyring(service: &str, account: &str, path: &Path, value: &str) {
    migrate_file_secret(path, value, || {
        #[cfg(test)]
        if let Some(forced) = test_keyring::forced_write(service) {
            return forced == test_keyring::KeyringWrite::Accept;
        }
        let Ok(entry) = Entry::new(service, account) else {
            return false;
        };
        entry.set_password(value).is_ok() && entry.get_password().is_ok_and(|v| v == value)
    });
}

fn migrate_file_secret(path: &Path, value: &str, store_and_verify: impl FnOnce() -> bool) {
    if !value.is_empty() && store_and_verify() {
        let _ = std::fs::remove_file(path);
    }
}

/// `true` se o keyring do SO guardou o valor. Em teste, `test_keyring::force_write`
/// decide no lugar do `Entry` real (P124).
fn keyring_set_password(service: &str, account: &str, value: &str) -> bool {
    #[cfg(test)]
    if let Some(forced) = test_keyring::forced_write(service) {
        return forced == test_keyring::KeyringWrite::Accept;
    }
    Entry::new(service, account)
        .and_then(|e| e.set_password(value))
        .is_ok()
}

/// Grava um segredo de texto no keyring do SO; se o keyring não estiver
/// disponível (ex: Docker, daemon fora do ar), grava em arquivo com
/// `write_secret_file` (permissão 0o600). Par de `get_keyring_or_file`, mesma
/// extração (P84 #9).
pub(crate) fn set_keyring_or_file(
    service: &str,
    account: &str,
    path: &Path,
    value: &str,
) -> Result<(), String> {
    let saved = keyring_set_password(service, account, value);

    if !saved {
        write_secret_file(path, value.as_bytes())?;
    } else if path.exists() {
        // Sobra de um fallback anterior: o keyring agora tem o valor novo.
        let _ = std::fs::remove_file(path);
    }

    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_truthid_dir_prefers_home_then_userprofile_on_windows_only() {
        let some = |s: &str| Some(s.to_string());
        assert_eq!(
            resolve_truthid_dir(some("/h"), some("C:/u"), true),
            Path::new("/h").join(".truthid")
        );
        assert_eq!(
            resolve_truthid_dir(None, some("C:/u"), true),
            Path::new("C:/u").join(".truthid")
        );
        assert_eq!(
            resolve_truthid_dir(some(" "), some("C:/u"), true),
            Path::new("C:/u").join(".truthid")
        );
        // Fora do Windows, USERPROFILE é ignorado.
        assert_eq!(
            resolve_truthid_dir(None, some("C:/u"), false),
            Path::new("/tmp").join(".truthid")
        );
        assert_eq!(
            resolve_truthid_dir(None, None, true),
            Path::new("/tmp").join(".truthid")
        );
    }

    #[test]
    fn migrate_legacy_moves_once_and_never_overwrites() {
        let root = std::env::temp_dir().join("truthid_config_migrate_test");
        let _ = std::fs::remove_dir_all(&root);
        let legacy = root.join("legacy");
        let dir = root.join("profile").join(".truthid");
        std::fs::create_dir_all(&legacy).unwrap();
        std::fs::write(legacy.join("vault.enc"), b"data").unwrap();

        migrate_legacy_tmp_dir(&dir, &legacy);
        assert_eq!(std::fs::read(dir.join("vault.enc")).unwrap(), b"data");
        assert!(!legacy.exists());

        // Diretório novo já existe: um legado recriado não sobrescreve nada.
        std::fs::create_dir_all(&legacy).unwrap();
        std::fs::write(legacy.join("vault.enc"), b"other").unwrap();
        migrate_legacy_tmp_dir(&dir, &legacy);
        assert_eq!(std::fs::read(dir.join("vault.enc")).unwrap(), b"data");
        assert!(legacy.exists());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn migrate_file_secret_deletes_only_after_verified_store() {
        let dir = std::env::temp_dir().join("truthid_config_migrate_secret_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("vault.key");
        std::fs::write(&file, b"abc").unwrap();

        migrate_file_secret(&file, "abc", || false);
        assert!(file.exists(), "keyring falhou: arquivo deve ficar");

        migrate_file_secret(&file, "", || true);
        assert!(file.exists(), "valor vazio nunca migra");

        migrate_file_secret(&file, "abc", || true);
        assert!(!file.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    // P110b: `get_keyring_or_file` com o resultado do keyring forçado. Serviço
    // e diretório únicos por teste; o arquivo de fallback fica num diretório
    // próprio.
    struct KeyringFixture {
        service: String,
        dir: PathBuf,
    }

    impl KeyringFixture {
        fn new(label: &str, read: KeyringRead) -> Self {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let unique = format!("{label}-{}-{nanos}", std::process::id());
            let dir = std::env::temp_dir().join(format!("truthid_config_keyring_{unique}"));
            std::fs::create_dir_all(&dir).unwrap();
            let service = format!("truthid-test-{unique}");
            test_keyring::force(&service, read);
            Self { service, dir }
        }

        fn path(&self) -> PathBuf {
            self.dir.join("secret.key")
        }

        fn get(&self) -> Result<Option<String>, String> {
            get_keyring_or_file(&self.service, "acct", &self.path())
        }
    }

    impl Drop for KeyringFixture {
        fn drop(&mut self) {
            test_keyring::clear(&self.service);
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    #[test]
    fn get_keyring_or_file_returns_the_keyring_value_when_found() {
        let fx = KeyringFixture::new("found", KeyringRead::Found("k1".into()));
        assert_eq!(fx.get(), Ok(Some("k1".to_string())));
    }

    #[test]
    fn get_keyring_or_file_returns_none_when_keyring_has_no_entry_and_no_file() {
        let fx = KeyringFixture::new("absent", KeyringRead::Absent);
        assert_eq!(fx.get(), Ok(None));
    }

    #[test]
    fn get_keyring_or_file_treats_a_blank_keyring_entry_as_absent() {
        let fx = KeyringFixture::new("blank", KeyringRead::Found("  ".into()));
        assert_eq!(fx.get(), Ok(None));
    }

    #[test]
    fn get_keyring_or_file_errors_when_keyring_is_unavailable_and_there_is_no_file() {
        let fx = KeyringFixture::new("down", KeyringRead::Unavailable);
        let out = fx.get();
        assert!(
            out.as_ref().is_err_and(|e| e.contains("keyring unavailable")),
            "esperava Err com 'keyring unavailable', veio {out:?}"
        );
    }

    #[test]
    fn get_keyring_or_file_reads_the_file_when_keyring_is_unavailable() {
        let fx = KeyringFixture::new("down-file", KeyringRead::Unavailable);
        std::fs::write(fx.path(), " abc \n").unwrap();
        assert_eq!(fx.get(), Ok(Some("abc".to_string())));
    }

    #[test]
    fn get_keyring_or_file_reads_the_file_when_keyring_has_no_entry() {
        let fx = KeyringFixture::new("absent-file", KeyringRead::Absent);
        std::fs::write(fx.path(), "abc").unwrap();
        assert_eq!(fx.get(), Ok(Some("abc".to_string())));
    }

    #[test]
    fn get_keyring_or_file_prefers_the_keyring_over_the_file() {
        let fx = KeyringFixture::new("found-file", KeyringRead::Found("from-keyring".into()));
        std::fs::write(fx.path(), "from-file").unwrap();
        assert_eq!(fx.get(), Ok(Some("from-keyring".to_string())));
    }

    #[test]
    fn get_keyring_or_file_falls_back_to_the_file_when_the_keyring_entry_is_blank() {
        let fx = KeyringFixture::new("blank-file", KeyringRead::Found("  ".into()));
        std::fs::write(fx.path(), "from-file").unwrap();
        assert_eq!(fx.get(), Ok(Some("from-file".to_string())));
    }

    // Arquivo vazio com keyring fora: o `Some("")` continua sendo decidido
    // pelo chamador (`read_device_key_hex` o transforma em `Err`).
    #[test]
    fn get_keyring_or_file_returns_some_empty_for_an_empty_file_when_keyring_is_unavailable() {
        let fx = KeyringFixture::new("down-empty", KeyringRead::Unavailable);
        std::fs::write(fx.path(), "").unwrap();
        assert_eq!(fx.get(), Ok(Some(String::new())));
    }

    // O mapeamento de produção (sem o gancho de teste): só `NoEntry` é "sem
    // entrada"; qualquer outro erro é "indisponível".
    #[test]
    fn classify_keyring_result_maps_only_no_entry_to_absent() {
        assert_eq!(
            classify_keyring_result(Ok("v".to_string())),
            KeyringRead::Found("v".to_string())
        );
        assert_eq!(
            classify_keyring_result(Err(keyring::Error::NoEntry)),
            KeyringRead::Absent
        );
        assert_eq!(
            classify_keyring_result(Err(keyring::Error::PlatformFailure("dbus down".into()))),
            KeyringRead::Unavailable
        );
        assert_eq!(
            classify_keyring_result(Err(keyring::Error::NoStorageAccess("locked".into()))),
            KeyringRead::Unavailable
        );
        assert_eq!(
            classify_keyring_result(Err(keyring::Error::Ambiguous(vec![]))),
            KeyringRead::Unavailable
        );
        assert_eq!(
            classify_keyring_result(Err(keyring::Error::Invalid("a".into(), "b".into()))),
            KeyringRead::Unavailable
        );
    }

    // Só `Ok` e `NoEntry` confirmam o delete (AL2); qualquer outro erro é
    // "não confirmado". Os casos são coletados para o log mostrar cada um.
    #[test]
    fn classify_keyring_delete_confirms_only_ok_and_no_entry() {
        let casos: Vec<(&str, Result<(), keyring::Error>, KeyringDelete)> = vec![
            ("ok", Ok(()), KeyringDelete::Removed),
            (
                "no_entry",
                Err(keyring::Error::NoEntry),
                KeyringDelete::Absent,
            ),
            (
                "platform_failure",
                Err(keyring::Error::PlatformFailure("dbus down".into())),
                KeyringDelete::Unconfirmed,
            ),
            (
                "no_storage_access",
                Err(keyring::Error::NoStorageAccess("locked".into())),
                KeyringDelete::Unconfirmed,
            ),
            (
                "ambiguous",
                Err(keyring::Error::Ambiguous(vec![])),
                KeyringDelete::Unconfirmed,
            ),
            (
                "invalid",
                Err(keyring::Error::Invalid("a".into(), "b".into())),
                KeyringDelete::Unconfirmed,
            ),
        ];
        let errados: Vec<String> = casos
            .into_iter()
            .filter_map(|(nome, entrada, esperado)| {
                let obtido = classify_keyring_delete(entrada);
                (obtido != esperado).then(|| format!("{nome}: esperado {esperado:?}, veio {obtido:?}"))
            })
            .collect();
        assert!(errados.is_empty(), "{errados:#?}");
    }

    #[test]
    fn should_migrate_file_secret_only_when_the_keyring_responded_and_the_value_is_not_empty() {
        let found = KeyringRead::Found("x".into());
        assert!(should_migrate_file_secret(&KeyringRead::Absent, "abc"));
        assert!(should_migrate_file_secret(&found, "abc"));
        assert!(!should_migrate_file_secret(&KeyringRead::Unavailable, "abc"));
        assert!(!should_migrate_file_secret(&KeyringRead::Absent, ""));
    }

    // ── P124: costura de GRAVAÇÃO do keyring ────────────────────────────────

    use super::test_keyring::{KeyringWrite, Sandbox};

    /// Premissa dos outros testes de segredo: a gravação cai em arquivo, no
    /// Linux do CI (sem Secret Service) e também no Windows e no macOS.
    #[test]
    fn sandbox_refuses_keyring_writes_by_default() {
        let sb = Sandbox::new("w-default", KeyringRead::Absent);
        assert_eq!(
            test_keyring::forced_write(&sb.service),
            Some(KeyringWrite::Refuse)
        );
    }

    #[test]
    fn a_refused_keyring_write_lands_in_the_fallback_file() {
        let sb = Sandbox::new("w-refuse", KeyringRead::Absent);
        set_keyring_or_file(&sb.service, "acct", &sb.path(), "s3gredo").unwrap();
        assert_eq!(std::fs::read_to_string(sb.path()).unwrap(), "s3gredo");
    }

    #[test]
    fn an_accepted_keyring_write_leaves_no_fallback_file() {
        let sb = Sandbox::new("w-accept", KeyringRead::Absent);
        test_keyring::force_write(&sb.service, KeyringWrite::Accept);
        set_keyring_or_file(&sb.service, "acct", &sb.path(), "s3gredo").unwrap();
        assert!(
            !sb.path().exists(),
            "o keyring aceitou: não devia haver arquivo"
        );
    }

    #[test]
    fn an_accepted_keyring_write_removes_a_leftover_fallback_file() {
        let sb = Sandbox::new("w-leftover", KeyringRead::Absent);
        write_secret_file(&sb.path(), b"velho").unwrap();
        assert!(sb.path().exists(), "premissa: a sobra existe antes");
        test_keyring::force_write(&sb.service, KeyringWrite::Accept);
        set_keyring_or_file(&sb.service, "acct", &sb.path(), "novo").unwrap();
        assert!(
            !sb.path().exists(),
            "a sobra de um fallback anterior devia sumir"
        );
    }

    #[test]
    fn a_refused_keyring_write_keeps_the_file_when_the_read_tries_to_migrate_it() {
        let sb = Sandbox::new("w-mig-refuse", KeyringRead::Absent);
        write_secret_file(&sb.path(), b"abc").unwrap();
        let got = get_keyring_or_file(&sb.service, "acct", &sb.path());
        assert_eq!(got, Ok(Some("abc".to_string())));
        assert!(
            sb.path().exists(),
            "o keyring recusou: o arquivo não pode sumir"
        );
    }

    #[test]
    fn an_accepted_keyring_write_lets_the_read_migrate_the_file_away() {
        let sb = Sandbox::new("w-mig-accept", KeyringRead::Absent);
        write_secret_file(&sb.path(), b"abc").unwrap();
        assert!(sb.path().exists(), "premissa: o arquivo existe antes");
        test_keyring::force_write(&sb.service, KeyringWrite::Accept);
        let got = get_keyring_or_file(&sb.service, "acct", &sb.path());
        assert_eq!(got, Ok(Some("abc".to_string())));
        assert!(
            !sb.path().exists(),
            "o keyring aceitou: o arquivo devia ser apagado"
        );
    }

    #[test]
    fn keyring_read_debug_does_not_print_the_secret() {
        let shown = format!("{:?}", KeyringRead::Found("s3cret-value".into()));
        assert!(!shown.contains("s3cret"), "o Debug vazou o segredo: {shown}");
    }

    // O erro não pode carregar o conteúdo do arquivo nem o nome do serviço.
    #[test]
    fn get_keyring_or_file_unavailable_error_does_not_echo_the_service() {
        let fx = KeyringFixture::new("down-echo", KeyringRead::Unavailable);
        let err = fx.get().unwrap_err();
        assert!(!err.contains(&fx.service), "o erro ecoou o serviço: {err}");
    }

    #[test]
    fn plaintext_fallback_detects_only_secret_files() {
        let dir = std::env::temp_dir().join("truthid_config_plaintext_fallback_test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        assert_eq!(plaintext_secrets_in_dir(&dir), PlaintextSecrets::None);

        // Blob já cifrado não conta como segredo em claro.
        std::fs::write(dir.join("app_lock.enc"), b"x").unwrap();
        assert_eq!(plaintext_secrets_in_dir(&dir), PlaintextSecrets::None);

        std::fs::write(dir.join("vault.key"), b"x").unwrap();
        assert_eq!(plaintext_secrets_in_dir(&dir), PlaintextSecrets::Files);
        let _ = std::fs::remove_dir_all(&dir);
    }

    // As strings que cruzam para a UI (`SecretStorageWarning.tsx`): renomear uma
    // variante faria a UI esconder, em silêncio, um aviso verdadeiro.
    #[test]
    fn plaintext_secrets_serializes_to_the_strings_the_ui_expects() {
        let json = |v: PlaintextSecrets| serde_json::to_string(&v).unwrap();
        assert_eq!(json(PlaintextSecrets::None), "\"none\"");
        assert_eq!(json(PlaintextSecrets::Files), "\"files\"");
        assert_eq!(json(PlaintextSecrets::OrphanTmpOnly), "\"orphan_tmp_only\"");
    }

    // O arquivo final decide o texto do aviso: se ele existe, o aviso é o de
    // "keyring indisponível", mesmo que também haja um órfão.
    #[test]
    fn plaintext_secrets_prefers_files_over_an_orphan_tmp() {
        let dir = atomic_test_dir("orphan-and-final");
        std::fs::write(dir.join("device.key"), b"x").unwrap();
        std::fs::write(dir.join(".vault.key.4242.1.0.tmp"), b"x").unwrap();

        assert_eq!(plaintext_secrets_in_dir(&dir), PlaintextSecrets::Files);
        std::fs::remove_dir_all(&dir).ok();
    }

    // P115.1: o `.tmp` que sobra de uma queda entre criar e renomear tem o
    // segredo em claro e precisa acender o mesmo aviso do arquivo final.
    #[test]
    fn plaintext_fallback_sees_an_orphan_tmp_of_each_secret_file() {
        let mut missed = Vec::new();
        for name in PLAINTEXT_FALLBACK_FILES {
            let dir = atomic_test_dir(&format!("orphan-{name}"));
            std::fs::write(
                dir.join(format!(".{name}.4242.1700000000000000000.0.tmp")),
                b"x",
            )
            .unwrap();
            if plaintext_secrets_in_dir(&dir) != PlaintextSecrets::OrphanTmpOnly {
                missed.push(name);
            }
            std::fs::remove_dir_all(&dir).ok();
        }
        assert!(missed.is_empty(), "órfão não detectado para: {missed:?}");
    }

    // Só o que é de fato um temporário de segredo acende o aviso.
    #[test]
    fn plaintext_fallback_ignores_tmp_files_that_are_not_secret_orphans() {
        let dir = atomic_test_dir("orphan-negatives");
        for not_a_secret_tmp in [
            // temporário do checkpoint do Arweave (não é segredo)
            ".arweave_checkpoint_abc.json.4242.1.0.tmp",
            // temporário do `bundler_config.json` (fora da lista do aviso)
            ".bundler_config.json.4242.1.0.tmp",
            // nome do segredo seguido de outro texto, não de `.`
            ".device.keyx.4242.1.0.tmp",
            // sem o ponto inicial
            "device.key.4242.1.0.tmp",
            // não termina em `.tmp`
            ".device.key.4242.1.0.bak",
            // o miolo não é `<pid>.<nanos>.<n>` (3 números): o backup do reset
            // (`device.key.invalid`) e outros nomes parecidos
            ".device.key.invalid.4242.1.0.tmp",
            ".device.key.tmp",
            ".device.key.4242.1.tmp",
            ".device.key.a.b.c.tmp",
            // quatro campos numéricos, ou um só deles não numérico
            ".device.key.4242.1.0.5.tmp",
            ".device.key.4242.1.x.tmp",
            // campo vazio entre os pontos
            ".device.key..1.0.tmp",
            ".device.key.4242.1..tmp",
            // blob já cifrado, fora da lista de propósito
            ".app_lock.enc.4242.1.0.tmp",
        ] {
            std::fs::write(dir.join(not_a_secret_tmp), b"x").unwrap();
        }
        // diretório com cara de órfão
        std::fs::create_dir(dir.join(".vault.key.4242.1.0.tmp")).unwrap();

        assert_eq!(plaintext_secrets_in_dir(&dir), PlaintextSecrets::None);
        std::fs::remove_dir_all(&dir).ok();
    }

    // Um link simbólico com nome de órfão não é um temporário de
    // `write_file_atomic` (ele cria com `create_new`, que nunca segue link) e
    // seguir o link pode travar o `stat` num mount morto.
    #[test]
    #[cfg(unix)]
    fn plaintext_secrets_ignores_a_symlink_named_like_an_orphan() {
        let dir = atomic_test_dir("orphan-symlink");
        let target = dir.join("alvo.txt");
        std::fs::write(&target, b"x").unwrap();
        std::os::unix::fs::symlink(&target, dir.join(".device.key.4242.1.0.tmp")).unwrap();

        assert_eq!(plaintext_secrets_in_dir(&dir), PlaintextSecrets::None);
        std::fs::remove_dir_all(&dir).ok();
    }

    // Liga o detector ao nome que `write_file_atomic` realmente usa: no meio
    // da gravação o temporário existe e o arquivo final ainda não.
    #[test]
    fn plaintext_fallback_sees_the_real_tmp_in_the_middle_of_a_secret_write() {
        let dir = atomic_test_dir("orphan-real-tmp");
        let path = dir.join("device.key");
        assert_eq!(plaintext_secrets_in_dir(&dir), PlaintextSecrets::None);

        let mut seen_in_the_middle = None;
        write_file_atomic_with(&path, b"top-secret", true, |_tmp| {
            seen_in_the_middle = Some(plaintext_secrets_in_dir(&dir));
        })
        .unwrap();

        assert_eq!(seen_in_the_middle, Some(PlaintextSecrets::OrphanTmpOnly));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    #[cfg(unix)]
    fn write_secret_file_sets_0600_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join("truthid_config_write_secret_file_test");
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("write_secret_file_sets_0600_permissions.secret");

        write_secret_file(&path, b"top-secret").unwrap();

        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        assert_eq!(std::fs::read(&path).unwrap(), b"top-secret");

        std::fs::remove_file(&path).ok();
    }

    // --- write_secret_file_new (P117, item 7) ---

    fn dir_entries(dir: &Path) -> Vec<String> {
        let mut names: Vec<String> = std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[cfg(unix)]
    #[test]
    fn write_secret_file_new_creates_the_file_with_0600_and_leaves_no_tmp() {
        use std::os::unix::fs::PermissionsExt;
        let dir = atomic_test_dir("new-creates");
        let path = dir.join("device.key");

        let out = write_secret_file_new(&path, b"top-secret");

        assert_eq!(out, Ok(()));
        assert_eq!(std::fs::read(&path).unwrap(), b"top-secret");
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        assert_eq!(dir_entries(&dir), vec!["device.key".to_string()]);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn write_secret_file_new_never_replaces_an_existing_file() {
        let dir = atomic_test_dir("new-exists");
        let path = dir.join("device.key");
        std::fs::write(&path, b"first").unwrap();

        let out = write_secret_file_new(&path, b"second");

        assert!(out.is_err(), "esperava Err, veio {out:?}");
        assert_eq!(std::fs::read(&path).unwrap(), b"first");
        assert_eq!(dir_entries(&dir), vec!["device.key".to_string()], "sobrou temporário");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn write_secret_file_new_refuses_a_dangling_symlink_and_keeps_it() {
        let dir = atomic_test_dir("new-symlink");
        let path = dir.join("device.key");
        std::os::unix::fs::symlink(dir.join("nowhere"), &path).unwrap();

        let out = write_secret_file_new(&path, b"second");

        assert!(out.is_err(), "esperava Err, veio {out:?}");
        assert!(
            std::fs::symlink_metadata(&path).unwrap().file_type().is_symlink(),
            "o link simbólico foi substituído"
        );
        assert!(!dir.join("nowhere").exists(), "o alvo do link foi criado");
        std::fs::remove_dir_all(&dir).ok();
    }

    // --- write_file_atomic (P113) ---

    // Diretório próprio por teste (label + pid + nanos): testes em paralelo e
    // execuções repetidas não se pisam. Os testes limpam no fim.
    fn atomic_test_dir(label: &str) -> PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "truthid_atomic_{label}-{}-{nanos}",
            std::process::id()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn stray_tmp_files(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.ends_with(".tmp"))
            .collect()
    }

    // O destino é um diretório (com um arquivo dentro, para conferir que
    // nada dele é tocado): o `rename` de um arquivo por cima de um diretório
    // falha. Devolve o diretório do teste, o destino e o erro.
    fn failing_atomic_write(label: &str, data: &[u8]) -> (PathBuf, PathBuf, String) {
        let dir = atomic_test_dir(label);
        let target = dir.join("target");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("marker"), b"intacto").unwrap();
        let err = write_file_atomic(&target, data, true).unwrap_err();
        (dir, target, err)
    }

    #[test]
    fn write_file_atomic_creates_then_overwrites_without_a_stray_tmp() {
        let dir = atomic_test_dir("overwrite");
        let path = dir.join("f.bin");

        write_file_atomic(&path, b"first", false).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"first");
        write_file_atomic(&path, b"second", false).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"second");

        assert_eq!(stray_tmp_files(&dir), Vec::<String>::new());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn write_file_atomic_keeps_the_old_content_until_the_rename() {
        let dir = atomic_test_dir("keeps-old");
        let path = dir.join("f.bin");
        std::fs::write(&path, b"old").unwrap();

        let mut seen = None;
        write_file_atomic_with(&path, b"new", false, |tmp| {
            seen = Some((std::fs::read(&path).ok(), std::fs::read(tmp).ok()));
        })
        .unwrap();

        assert_eq!(
            seen,
            Some((Some(b"old".to_vec()), Some(b"new".to_vec()))),
            "no meio da gravação o destino deve ter o conteúdo antigo e o temporário o novo"
        );
        assert_eq!(std::fs::read(&path).unwrap(), b"new");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    #[cfg(unix)]
    fn write_file_atomic_creates_the_secret_tmp_with_0600() {
        use std::os::unix::fs::PermissionsExt;
        let dir = atomic_test_dir("tmp-mode");
        let path = dir.join("secret.key");

        let mut tmp_mode = None;
        write_file_atomic_with(&path, b"top-secret", true, |tmp| {
            tmp_mode = std::fs::metadata(tmp)
                .ok()
                .map(|m| m.permissions().mode() & 0o777);
        })
        .unwrap();

        assert_eq!(
            tmp_mode,
            Some(0o600),
            "o temporário do segredo deve existir com 0600 antes do rename"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn write_file_atomic_failure_returns_err_removes_the_tmp_and_keeps_the_target() {
        let (dir, target, _err) = failing_atomic_write("fail-cleanup", b"qualquer");

        assert_eq!(stray_tmp_files(&dir), Vec::<String>::new());
        assert_eq!(std::fs::read(target.join("marker")).unwrap(), b"intacto");
        std::fs::remove_dir_all(&dir).ok();
    }

    // Revisão do #86 (I-1): se o nome do temporário já existe (sobra de um
    // crash com o mesmo pid, outro processo no mesmo volume), o `create_new`
    // falha e o arquivo que está lá não é nosso: não pode ser apagado.
    #[test]
    fn write_via_tmp_does_not_delete_a_tmp_it_did_not_create() {
        let dir = atomic_test_dir("foreign-tmp");
        let path = dir.join("f.bin");
        let foreign = dir.join(".f.bin.tmp-de-outro");
        std::fs::write(&foreign, b"de outro").unwrap();

        let result = write_via_tmp(&path, &foreign, b"novo", false, |_| {});

        assert!(result.is_err(), "o temporário já existia: deve recusar");
        assert_eq!(std::fs::read(&foreign).unwrap(), b"de outro");
        assert!(!path.exists());
        std::fs::remove_dir_all(&dir).ok();
    }

    // Revisão do #86: um destino que já existia com permissão larga sai 0600
    // (o rename troca o arquivo; antes o chmod fazia o mesmo no lugar).
    #[test]
    #[cfg(unix)]
    fn write_secret_file_narrows_an_existing_world_readable_target() {
        use std::os::unix::fs::PermissionsExt;
        let dir = atomic_test_dir("narrow");
        let path = dir.join("device.key");
        std::fs::write(&path, b"antigo").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();

        write_secret_file(&path, b"novo").unwrap();

        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        assert_eq!(std::fs::read(&path).unwrap(), b"novo");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn write_file_atomic_error_message_does_not_leak_the_data() {
        let (dir, _target, err) = failing_atomic_write("fail-message", b"SEGREDO-123");

        assert!(!err.is_empty());
        assert!(
            !err.contains("SEGREDO-123"),
            "a mensagem vazou o conteúdo: {err}"
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn save_json_roundtrips_and_leaves_no_tmp() {
        let dir = atomic_test_dir("save-json");
        let path = dir.join("cfg.json");

        let first = serde_json::json!({"api_key": "pk_x", "network": "base"});
        let second = serde_json::json!({"api_key": "pk_y", "network": "base"});
        save_json(&path, &first, false).unwrap();
        save_json(&path, &second, false).unwrap();

        let read: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(read, second);
        assert_eq!(stray_tmp_files(&dir), Vec::<String>::new());
        std::fs::remove_dir_all(&dir).ok();
    }

    // P115.2: `secret = true` grava 0600 já na criação.
    #[test]
    #[cfg(unix)]
    fn save_json_secret_creates_the_file_with_0600() {
        use std::os::unix::fs::PermissionsExt;
        let dir = atomic_test_dir("save-json-secret");
        let path = dir.join("cfg.json");

        save_json(&path, &serde_json::json!({"api_key": "pk_x"}), true).unwrap();

        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        std::fs::remove_dir_all(&dir).ok();
    }

    // `secret = false` (o checkpoint do Arweave) segue a permissão padrão do
    // processo: a mesma de um arquivo criado com `std::fs::write` ao lado
    // (não fixa 0644: depende da umask de quem roda).
    #[test]
    #[cfg(unix)]
    fn save_json_not_secret_keeps_the_default_permission() {
        use std::os::unix::fs::PermissionsExt;
        let dir = atomic_test_dir("save-json-plain");
        let reference = dir.join("reference.txt");
        std::fs::write(&reference, b"x").unwrap();
        let expected = std::fs::metadata(&reference).unwrap().permissions().mode() & 0o777;
        let path = dir.join("cfg.json");

        save_json(&path, &serde_json::json!({"n": 1}), false).unwrap();

        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, expected);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn atomic_tmp_path_is_different_on_every_call() {
        let path = Path::new("/x/device.key");
        let a = atomic_tmp_path(path);
        let b = atomic_tmp_path(path);

        assert_ne!(a, b);
        assert_eq!(
            a.parent(),
            path.parent(),
            "o temporário fica no mesmo diretório"
        );
    }

    // P117 (ap): restaurar uma wallet do backup direto em arquivo. O keyring é
    // forçado pelo `Sandbox`; o lock das wallets é preso pelo próprio teste.
    #[test]
    fn restore_in_file_writes_exactly_the_data_when_the_keyring_did_not_respond() {
        let sb = test_keyring::Sandbox::new("cfg-rif-ok", KeyringRead::Unavailable);
        let guard = crate::wallet_lock::lock_wallets();

        let out = restore_secret_in_file_locked(
            &guard,
            &sb.service,
            "acct",
            &sb.path(),
            "the-restored-secret",
            || {},
        );

        assert_eq!(out, Ok(()));
        assert_eq!(std::fs::read_to_string(sb.path()).unwrap(), "the-restored-secret");
    }

    #[cfg(unix)]
    #[test]
    fn restore_in_file_writes_with_0600_and_leaves_no_tmp() {
        use std::os::unix::fs::PermissionsExt;
        let sb = test_keyring::Sandbox::new("cfg-rif-0600", KeyringRead::Unavailable);
        let guard = crate::wallet_lock::lock_wallets();

        let out =
            restore_secret_in_file_locked(&guard, &sb.service, "acct", &sb.path(), "s", || {});

        assert_eq!(out, Ok(()));
        let mode = std::fs::metadata(sb.path()).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
        let dir = sb.path().parent().unwrap().to_path_buf();
        assert_eq!(dir_entries(&dir), vec!["secret.key".to_string()], "sobrou temporário");
    }

    // Só vale com o keyring SEM responder e sem nenhum arquivo; o texto da
    // recusa é conferido (um caso que cai por outro motivo não prova a regra).
    #[test]
    fn restore_in_file_refuses_everything_but_an_unresponsive_keyring_without_any_file() {
        let cases: [(&str, KeyringRead, Option<&str>, &str); 6] = [
            (
                "keyring Absent, sem arquivo",
                KeyringRead::Absent,
                None,
                CREATE_IN_FILE_REFUSED_KEYRING_RESPONDED,
            ),
            (
                "keyring Found, sem arquivo",
                KeyringRead::Found("outra".to_string()),
                None,
                CREATE_IN_FILE_REFUSED_KEYRING_RESPONDED,
            ),
            (
                "keyring Absent e arquivo (a ordem das recusas)",
                KeyringRead::Absent,
                Some("antigo"),
                CREATE_IN_FILE_REFUSED_KEYRING_RESPONDED,
            ),
            (
                "keyring fora, arquivo com valor",
                KeyringRead::Unavailable,
                Some("antigo"),
                CREATE_IN_FILE_REFUSED_FILE_EXISTS,
            ),
            (
                "keyring fora, arquivo vazio",
                KeyringRead::Unavailable,
                Some(""),
                CREATE_IN_FILE_REFUSED_FILE_EXISTS,
            ),
            (
                "keyring fora, arquivo só com espaço",
                KeyringRead::Unavailable,
                Some("  \n"),
                CREATE_IN_FILE_REFUSED_FILE_EXISTS,
            ),
        ];
        let mut wrong = Vec::new();
        for (name, keyring, file, expected) in cases {
            let sb = test_keyring::Sandbox::new("cfg-rif-refuse", keyring);
            if let Some(content) = file {
                std::fs::write(sb.path(), content).unwrap();
            }
            let guard = crate::wallet_lock::lock_wallets();

            let out =
                restore_secret_in_file_locked(&guard, &sb.service, "acct", &sb.path(), "novo", || {});

            let after = std::fs::read_to_string(sb.path()).ok();
            if out != Err(expected.to_string()) || after.as_deref() != file {
                wrong.push(format!("{name}: {out:?}, arquivo depois: {after:?}"));
            }
        }
        assert!(wrong.is_empty(), "casos errados: {wrong:#?}");
    }

    // Outro processo (o lock é só do processo) cria o arquivo depois da decisão
    // e antes da gravação: o dele sobrevive e a recusa tem o texto fixo.
    #[test]
    fn restore_in_file_does_not_replace_a_file_created_after_the_decision() {
        let sb = test_keyring::Sandbox::new("cfg-rif-race", KeyringRead::Unavailable);
        let path = sb.path();
        let guard = crate::wallet_lock::lock_wallets();

        let out = restore_secret_in_file_locked(&guard, &sb.service, "acct", &path, "novo", || {
            std::fs::write(&path, "do-outro-processo").unwrap()
        });

        assert_eq!(out, Err(CREATE_IN_FILE_REFUSED_FILE_EXISTS.to_string()));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "do-outro-processo");
    }

    // Um link simbólico pendente conta como arquivo existente e fica.
    #[cfg(unix)]
    #[test]
    fn restore_in_file_refuses_a_dangling_symlink_and_keeps_it() {
        let sb = test_keyring::Sandbox::new("cfg-rif-symlink", KeyringRead::Unavailable);
        let target = sb.path().with_file_name("nowhere");
        std::os::unix::fs::symlink(&target, sb.path()).unwrap();
        let guard = crate::wallet_lock::lock_wallets();

        let out =
            restore_secret_in_file_locked(&guard, &sb.service, "acct", &sb.path(), "novo", || {});

        assert_eq!(out, Err(CREATE_IN_FILE_REFUSED_FILE_EXISTS.to_string()));
        assert!(std::fs::symlink_metadata(sb.path()).unwrap().file_type().is_symlink());
        assert!(!target.exists(), "o alvo do link foi criado");
    }
}
