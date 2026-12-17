use crate::config::{delete_keyring, KeyringDelete};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Mutex, MutexGuard, TryLockError};
use std::time::{Duration, Instant};

/// Bloqueio opcional do app por senha própria do TruthID — pedido direto do
/// dono do projeto (não integração com biometria/PIN do SO: pesquisado, não
/// existe hoje um plugin Tauri maduro cobrindo Windows Hello/Touch ID/Linux
/// de forma uniforme, e nem daria pra validar nesta máquina, que é Linux).
/// Mesmo espírito do bloqueio do Mobile (`AppLockService`/`SecurityScreen`),
/// mas aqui a senha é o próprio mecanismo, não um delegado do SO.
///
/// Reaproveita `backup::encrypt`/`backup::decrypt` (PBKDF2-HMAC-SHA256 +
/// AES-256-GCM, já testado no backup exportável do Vault) em vez de escrever
/// hash-and-compare novo: a senha cifra um marcador fixo conhecido;
/// "verificar a senha" é só tentar decifrar — o tag de autenticação do GCM
/// já rejeita senha errada sozinho.
///
/// LIMITE POR DESENHO (AL25, decisão do dono em 2026-12-05): é uma barreira na
/// janela, não uma fronteira dentro do app. O estado "destravado" mora só no
/// frontend (`useAppLock`); nenhum outro comando Tauri consulta o lock. Ele
/// segura quem está no teclado de uma sessão do SO já aberta; NÃO segura código
/// que rode como o usuário do SO (lê o keyring e os arquivos sem passar pelo
/// app) nem código injetado no webview (chama `invoke` direto). Contra o
/// segundo, a defesa é a CSP (`script-src 'self'`) e a ausência de devtools no
/// release (lido em `tauri.conf.json` e `Cargo.toml`, não medido no binário).
/// Um portão nos comandos sensíveis seria outra tarefa §4, e só ganharia contra
/// o webview comprometido.
const APP_LOCK_ACCOUNT: &str = "app-lock-verifier";
const APP_LOCK_MARKER: &[u8] = b"TRUTHID_APP_LOCK_V1";

/// Erro de `lock_state_at` quando o keyring e o arquivo guardam blobs DIFERENTES
/// (AL12). Texto próprio e fixo: a UI decide a tela pelo texto, e ele não pode
/// conter o trecho que `isKeyringUnavailableError` procura nem as palavras que o
/// `describeSystemError` troca por um diagnóstico de keyring fora ou de permissão
/// (testes `the_conflict_text_*`). Por isso não diz "keyring". O reset mora no
/// gate, não nas Configurações: o texto manda reabrir o app antes. O TS (AL15,
/// PR #355) passa a reconhecer o conflito pelo trecho `stored in two places that
/// disagree`; mudar o trecho exige mudar lá e o teste
/// `the_conflict_text_keeps_the_fragment_the_ui_matches`.
const APP_LOCK_CONFLICT_ERROR: &str = "the app lock is stored in two places that disagree (the \
secure store and the fallback file hold different values), so it cannot tell which password is \
current. Close and reopen the app and use \"Forgot your password?\" to remove the app lock, then \
turn it on again";

/// Erro de `verify_at` quando o valor guardado não é hex. Texto fixo, sem o valor:
/// o erro do `hex::decode` cita o caractere ruim e a posição, e o valor vem do
/// keyring ou do arquivo (AL16). Como o texto de `APP_LOCK_CONFLICT_ERROR`, não
/// pode conter as palavras que o `describeSystemError` troca por outro
/// diagnóstico (teste `the_not_hex_text_*`). Diz também a saída (o reset no gate,
/// como o conflito), porque nas Configurações o `disable` mostra este texto.
const APP_LOCK_BLOB_NOT_HEX_ERROR: &str = "the stored app lock value is not valid hex; close and \
reopen the app and use \"Forgot your password?\" to remove the app lock, then turn it on again";

fn app_lock_blob_path() -> Result<PathBuf, String> {
    crate::config::truthid_file_path("app_lock.enc")
}

fn app_lock_enabled_marker_path() -> Result<PathBuf, String> {
    crate::config::truthid_file_path("app_lock.enabled")
}

/// Núcleo puro testável — opera só sobre o blob recebido, sem tocar
/// keyring/arquivo (mesmo princípio de `backup::encrypt_with` e das funções
/// puras de `local_wallet.rs`, ex. `derive_address`/`eip191_digest`).
fn create_blob(password: &str) -> Result<Vec<u8>, String> {
    crate::backup::encrypt(APP_LOCK_MARKER, password)
}

fn verify_blob(blob: &[u8], password: &str) -> bool {
    match crate::backup::decrypt(blob, password) {
        Ok(plaintext) => plaintext == APP_LOCK_MARKER,
        Err(_) => false,
    }
}

#[derive(PartialEq)]
enum LockState {
    /// Há um blob cifrado (hex).
    Enabled(String),
    Disabled,
}

/// `Debug` manual: o derivado imprimiria o blob inteiro (só o `assert_eq!` dos
/// testes o usa hoje, mas qualquer `{:?}` novo o vazaria). Imprime o comprimento
/// para que um `assert_eq!` entre blobs diferentes não mostre os dois lados
/// iguais; o blob cifrado tem estrutura de tamanho fixo, então a contagem não
/// vaza conteúdo.
impl std::fmt::Debug for LockState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            LockState::Enabled(hex) => write!(f, "Enabled(<redacted, {} chars>)", hex.len()),
            LockState::Disabled => f.write_str("Disabled"),
        }
    }
}

/// Decide o estado do bloqueio (P117, item 5). Função pura.
///
/// `read` é o resultado de `config::get_keyring_or_file`: `Err` com
/// `KEYRING_UNAVAILABLE_ERROR` quer dizer "o keyring não respondeu e não há
/// arquivo", o que NÃO prova que o bloqueio está desligado. Sem Secret Service
/// isso vale para todo mundo, inclusive quem nunca ligou o bloqueio; o
/// marcador (`app_lock.enabled`, gravado no `enable`) separa os dois casos:
/// com marcador o bloqueio foi ligado e não dá para conferi-lo (`Err`, falha
/// fechado); sem marcador ele nunca foi ligado. Qualquer outro `Err` (arquivo
/// ilegível) também vira `Err`: "não consegui olhar" não é "desligado".
fn plan_state(
    read: Result<Option<String>, String>,
    marker_exists: Result<bool, String>,
) -> Result<LockState, String> {
    match read {
        Ok(Some(hex)) => Ok(LockState::Enabled(hex)),
        Ok(None) => Ok(LockState::Disabled),
        Err(e) if e == crate::config::KEYRING_UNAVAILABLE_ERROR => {
            if marker_exists? {
                Err(e)
            } else {
                Ok(LockState::Disabled)
            }
        }
        Err(e) => Err(e),
    }
}

/// `try_exists` e não `exists`: um erro de permissão no `stat` não pode virar
/// "sem marcador" (seria abrir o app sem olhar).
fn marker_exists(marker: &Path) -> Result<bool, String> {
    marker.try_exists().map_err(|e| e.to_string())
}

fn write_marker(marker: &Path) -> Result<(), String> {
    crate::config::write_secret_file(marker, b"")
}

fn remove_marker(marker: &Path) -> Result<(), String> {
    match std::fs::remove_file(marker) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e.to_string()),
        _ => Ok(()),
    }
}

/// Lê o blob cifrado (hex) do keyring do SO, com fallback em arquivo — via
/// `config::get_keyring_or_file` (P84 #9: mesma extração usada por
/// `local_wallet::get_local_wallet_key_hex`/`get_arweave_wallet`, dedup do
/// padrão keyring→arquivo→trata vazio como ausente, achado real do P71).
/// Quando acha o blob e falta o marcador (bloqueio ligado antes do marcador
/// existir), grava o marcador: a migração acontece na primeira leitura.
///
/// AL12: o blob lido vem do keyring quando ele responde, e o keyring vence o
/// arquivo. Se o arquivo guarda OUTRO blob (um `enable` com o keyring fora gravou
/// a senha nova em arquivo, e o keyring voltou com a antiga), não dá para saber
/// qual senha vale: falha fechado (`APP_LOCK_CONFLICT_ERROR`), e o reset, que
/// não passa por aqui, limpa os dois.
fn lock_state_at(service: &str, blob: &Path, marker: &Path) -> Result<LockState, String> {
    let read = crate::config::get_keyring_or_file(service, APP_LOCK_ACCOUNT, blob);
    let state = plan_state(read, marker_exists(marker))?;
    if let LockState::Enabled(hex) = &state {
        if file_holds_another_blob(blob, hex) {
            return Err(APP_LOCK_CONFLICT_ERROR.to_string());
        }
    }
    if matches!(state, LockState::Enabled(_)) && !marker.exists() {
        // Melhor esforço: sem o marcador o estado desta leitura continua certo.
        let _ = write_marker(marker);
    }
    Ok(state)
}

/// `true` quando o arquivo existe, tem conteúdo e esse conteúdo difere do blob
/// lido. Arquivo ilegível ou vazio não conta: o blob lido continua valendo, como
/// antes do AL12 (não é uma leitura nova que endurece, só o desacordo que recusa).
fn file_holds_another_blob(blob: &Path, read_hex: &str) -> bool {
    std::fs::read_to_string(blob).is_ok_and(|file| {
        let file = file.trim();
        !file.is_empty() && file != read_hex.trim()
    })
}

fn is_enabled_at(service: &str, blob: &Path, marker: &Path) -> Result<bool, String> {
    Ok(matches!(
        lock_state_at(service, blob, marker)?,
        LockState::Enabled(_)
    ))
}

/// Habilita o bloqueio com uma senha nova. Recusa se já houver um habilitado
/// — mesmo princípio anti-overwrite-silencioso de `local_wallet_generate`
/// (trocar a senha exige desabilitar com a senha atual primeiro).
fn enable_at(service: &str, blob: &Path, marker: &Path, password: &str) -> Result<(), String> {
    if let LockState::Enabled(_) = lock_state_at(service, blob, marker)? {
        return Err("bloqueio do app já está habilitado".to_string());
    }
    let encrypted = create_blob(password)?;
    // Marcador primeiro: se o blob falhar, o marcador sai de novo; o contrário
    // deixaria um bloqueio ligado sem marcador.
    write_marker(marker)?;
    if let Err(e) =
        crate::config::set_keyring_or_file(service, APP_LOCK_ACCOUNT, blob, &hex::encode(encrypted))
    {
        let _ = remove_marker(marker);
        return Err(e);
    }
    Ok(())
}

/// Verifica uma senha contra o blob armazenado. Senha errada retorna
/// `Ok(false)`, não `Err` — é uma resposta de UI esperada, não uma exceção.
fn verify_at(service: &str, blob: &Path, marker: &Path, password: &str) -> Result<bool, String> {
    let hex_blob = match lock_state_at(service, blob, marker)? {
        LockState::Enabled(h) => h,
        LockState::Disabled => return Ok(false),
    };
    // Sem o erro do `hex`: ele cita o caractere ruim e a posição (AL16).
    let decoded = hex::decode(hex_blob).map_err(|_| APP_LOCK_BLOB_NOT_HEX_ERROR.to_string())?;
    Ok(verify_blob(&decoded, password))
}

/// Remove o blob e, por último, o marcador: se a remoção do arquivo do blob
/// falhar, o marcador fica. O erro do `delete_password` NÃO aborta (quem não
/// tem Secret Service precisa poder resetar, e nele o blob mora no arquivo):
/// devolve o resultado, e `Unconfirmed` quer dizer que um blob pode ter
/// sobrevivido no keyring e o bloqueio voltar quando ele responder.
fn clear_at(service: &str, blob: &Path, marker: &Path) -> Result<KeyringDelete, String> {
    let deleted = delete_keyring(service, APP_LOCK_ACCOUNT);
    clear_files(blob, marker)?;
    Ok(deleted)
}

/// A parte de `clear_at` que mexe nos arquivos: o blob e, por último, o marcador.
/// Um blob que já não existe (`NotFound`) é sucesso, como no marcador, e sem um
/// `exists()` antes: o reset sem o lock pode correr com a migração de uma leitura
/// tardia, que apaga esse mesmo arquivo entre o `exists()` e o `remove_file`.
fn clear_files(blob: &Path, marker: &Path) -> Result<(), String> {
    if let Err(e) = std::fs::remove_file(blob) {
        if e.kind() != std::io::ErrorKind::NotFound {
            return Err(e.to_string());
        }
    }
    remove_marker(marker)
}

/// Quanto o reset espera o `delete_keyring` (AL20). Só o reset tem teto: ele é a
/// saída do gate e não pode ficar preso num prompt do keyring que ninguém
/// responde. `is_enabled` e `verify` NÃO têm (decisão do dono, 2026-12-05): o
/// prompt de desbloqueio do keyring espera a pessoa de verdade, e um teto o
/// trataria como falha de quem só está demorando a responder.
///
/// O custo no reset: quem demora mais que o teto para responder o prompt do
/// reset cai em `Unconfirmed` (o gate mostra o aviso "não confirmado" e deixa
/// continuar), e o prompt do keyring segue aberto depois de o gate abrir.
const RESET_KEYRING_DELETE_TIMEOUT: Duration = Duration::from_secs(10);

/// Quanto o reset espera o lock dos comandos antes de seguir sem ele (decisão do
/// dono, 2026-12-05). Com o teto do delete, o pior caso do reset é
/// `RESET_LOCK_WAIT` + `RESET_KEYRING_DELETE_TIMEOUT` = 20 s. Ver
/// `reset_exclusive_within`.
const RESET_LOCK_WAIT: Duration = Duration::from_secs(10);

/// Recusa do `enable` enquanto um delete do keyring do reset (já estourado) ainda
/// está em andamento para o mesmo serviço. Texto fixo e sem valores. A UI
/// (Configurações) o mostra por `describeSystemError`, que troca o texto inteiro
/// por um diagnóstico de keyring fora ou de permissão quando acha certas palavras:
/// por isso diz "armazenamento seguro" e não "keyring" (teste
/// `the_delete_in_flight_text_*`). Diz também o que faz a recusa passar.
const ENABLE_REFUSED_DELETE_IN_FLIGHT: &str = "o bloqueio do app não pode ser ligado agora: a \
remoção do bloqueio anterior ainda não terminou no armazenamento seguro do sistema. Responda ou \
cancele o pedido que ele mostrou, ou feche e reabra o app, e tente de novo";

/// Deletes do keyring em andamento, por serviço (AL20). Um contador por serviço e
/// não um booleano global: os testes rodam em paralelo no mesmo processo, e o
/// delete bloqueado de um não pode fazer o `enable` de outro recusar.
static DELETES_IN_FLIGHT: Mutex<BTreeMap<String, usize>> = Mutex::new(BTreeMap::new());

fn deletes_in_flight() -> MutexGuard<'static, BTreeMap<String, usize>> {
    DELETES_IN_FLIGHT
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Marca um delete em andamento para um serviço; o `Drop` desmarca (também se a
/// thread do delete entrar em pânico, ou se o `spawn` falhar e o fechamento que
/// carrega a marca for descartado sem rodar).
struct DeleteInFlight {
    service: String,
}

impl DeleteInFlight {
    fn start(service: &str) -> Self {
        *deletes_in_flight().entry(service.to_owned()).or_insert(0) += 1;
        Self {
            service: service.to_owned(),
        }
    }
}

impl Drop for DeleteInFlight {
    fn drop(&mut self) {
        let mut map = deletes_in_flight();
        if let Some(count) = map.get_mut(&self.service) {
            *count -= 1;
            if *count == 0 {
                map.remove(&self.service);
            }
        }
    }
}

/// Há um delete do keyring em andamento para este serviço?
fn delete_in_flight(service: &str) -> bool {
    deletes_in_flight().contains_key(service)
}

/// Só em teste: quantos deletes em voo para o serviço (a marca é um contador).
#[cfg(test)]
fn delete_in_flight_count(service: &str) -> usize {
    deletes_in_flight().get(service).copied().unwrap_or(0)
}

/// `delete_keyring` com teto de espera: roda numa thread e espera o resultado por
/// `timeout`. No estouro (ou se a thread morrer, ou não puder ser criada)
/// devolve `Unconfirmed`, o mesmo resultado de um keyring que não respondeu.
///
/// A thread do estouro NÃO é cancelada (nada aqui a cancela): ela fica
/// abandonada e pode concluir o delete depois. Isso cai no mesmo caso do
/// `Unconfirmed`: o bloqueio pode voltar (se o delete atrasado não concluir, o
/// blob antigo continua no keyring) e a UI avisa antes de destravar.
///
/// Há também o contrário, que o `Unconfirmed` não cobre: se a pessoa ligasse o
/// bloqueio de novo e o delete atrasado concluísse DEPOIS, ele apagaria o blob
/// NOVO (o `enable` grava o blob só no keyring quando este aceita,
/// `config::set_keyring_or_file`, e a leitura seguinte veria "sem entrada e sem
/// arquivo", desligado, com o marcador sobrando). Mitigação: enquanto o delete
/// está em andamento a thread mantém a marca `DeleteInFlight` do serviço, e o
/// `enable_exclusive` recusa (`ENABLE_REFUSED_DELETE_IN_FLIGHT`) até ela cair
/// (a thread terminar, ou o app ser reaberto). Fica sem prova: que o keyring
/// aceitaria o `enable` com o delete pendente (a recusa torna a pergunta
/// desnecessária, e ninguém a mediu), e o delete de OUTRO processo ou do
/// `disable` (`clear_at` não passa por aqui, não tem marca).
fn delete_keyring_within(service: &str, timeout: Duration) -> KeyringDelete {
    let (tx, rx) = mpsc::channel();
    // Marca ANTES do `spawn`. A thread desmarca depois do delete e ANTES do
    // `send`: um `enable` logo depois de um reset normal não pode ver a marca.
    let in_flight = DeleteInFlight::start(service);
    let service = service.to_owned();
    let spawned = std::thread::Builder::new()
        .name("app-lock-keyring-delete".to_string())
        .spawn(move || {
            let deleted = delete_keyring(&service, APP_LOCK_ACCOUNT);
            drop(in_flight);
            // O receptor já pode ter ido embora (estouro): sem ninguém para avisar.
            let _ = tx.send(deleted);
        });
    if spawned.is_err() {
        return KeyringDelete::Unconfirmed;
    }
    rx.recv_timeout(timeout)
        .unwrap_or(KeyringDelete::Unconfirmed)
}

/// `reset_at` com o teto do delete injetável (os testes usam um pequeno).
fn reset_within(
    service: &str,
    blob: &Path,
    marker: &Path,
    timeout: Duration,
) -> Result<bool, String> {
    let deleted = delete_keyring_within(service, timeout);
    clear_files(blob, marker)?;
    Ok(deleted == KeyringDelete::Unconfirmed)
}

/// Só em teste: `reset_within` com o teto de produção. Em produção o teto vem de
/// `reset_exclusive` (o comando), que o passa a `reset_exclusive_within`.
/// `true` = o keyring não confirmou o delete (ou estourou o teto).
#[cfg(test)]
fn reset_at(service: &str, blob: &Path, marker: &Path) -> Result<bool, String> {
    reset_within(service, blob, marker, RESET_KEYRING_DELETE_TIMEOUT)
}

fn disable_at(service: &str, blob: &Path, marker: &Path, password: &str) -> Result<(), String> {
    if !verify_at(service, blob, marker, password)? {
        return Err("senha incorreta".to_string());
    }
    clear_at(service, blob, marker).map(|_| ())
}

// Lock único dos 5 comandos (AL20). Os comandos são `#[tauri::command(async)]`:
// o corpo roda numa thread do runtime (`tokio::spawn`, ver o comentário dos
// comandos, abaixo) e dois comandos podem rodar ao mesmo tempo (lido na fonte:
// tauri-macros 2.7.6 e tauri 2.12.7; não medido, o CI não exercita os comandos).
// Sem este lock,
// `enable`, `disable` e `reset` se intercalariam sobre o blob e o marcador (o
// `enable` grava o marcador e depois o blob; um `reset` no meio deixaria o blob
// sem o marcador), e uma leitura que migra o arquivo para o keyring
// (`config::get_keyring_or_file` apaga o arquivo) correria com a decisão de outra
// chamada. Mesmo padrão de `wallet_lock.rs`.
//
// O `Mutex` não é reentrante: `exclusive` o toma uma vez e as `*_at`, que não o
// tomam, rodam por dentro. Nenhum outro lock é tomado com este preso, e nenhum
// outro lock chama o app lock (conferido por `grep` no AL20: `lock_vault`,
// `lock_device_key` e `lock_wallets` não tocam `app_lock`).
static APP_LOCK_MUTEX: Mutex<()> = Mutex::new(());

// Só em teste: quantos `AppLockGuard` ESTA thread segura agora. Os testes
// perguntam "a minha thread segura o lock neste ponto?" em vez de espiar o mutex
// de fora: `try_lock` não distingue quem o segura, e outro teste em paralelo que
// o pegasse faria uma mutação passar por coincidência.
#[cfg(test)]
thread_local! {
    static HELD_BY_THIS_THREAD: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
}

/// Prova de que `APP_LOCK_MUTEX` está preso. Solta o lock ao sair de escopo.
struct AppLockGuard(#[allow(dead_code)] MutexGuard<'static, ()>);

fn lock_app_lock() -> AppLockGuard {
    let guard = APP_LOCK_MUTEX
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    count_held(guard)
}

fn count_held(guard: MutexGuard<'static, ()>) -> AppLockGuard {
    #[cfg(test)]
    HELD_BY_THIS_THREAD.with(|held| held.set(held.get() + 1));
    AppLockGuard(guard)
}

/// Tenta o lock em laço (`try_lock` a cada `LOCK_POLL`) por até `wait`. `None` =
/// não pegou no prazo. Só o reset usa: os outros quatro comandos esperam o lock
/// sem prazo.
fn lock_app_lock_within(wait: Duration) -> Option<AppLockGuard> {
    let deadline = Instant::now() + wait;
    loop {
        match APP_LOCK_MUTEX.try_lock() {
            Ok(guard) => return Some(count_held(guard)),
            Err(TryLockError::Poisoned(poisoned)) => {
                return Some(count_held(poisoned.into_inner()))
            }
            Err(TryLockError::WouldBlock) => {}
        }
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return None;
        }
        std::thread::sleep(LOCK_POLL.min(left));
    }
}

/// Intervalo entre as tentativas de `lock_app_lock_within`.
const LOCK_POLL: Duration = Duration::from_millis(50);

#[cfg(test)]
impl Drop for AppLockGuard {
    fn drop(&mut self) {
        HELD_BY_THIS_THREAD.with(|held| held.set(held.get() - 1));
    }
}

/// Só em teste: esta thread segura o lock do app lock agora?
#[cfg(test)]
fn held_by_this_thread() -> bool {
    HELD_BY_THIS_THREAD.with(|held| held.get() > 0)
}

/// Roda `op` com o lock preso. `after` roda depois de `op` e ainda com o lock
/// preso: é a costura que deixa um teste observá-lo por dentro. Em produção é
/// `|| {}`.
fn exclusive<T>(op: impl FnOnce() -> T, after: impl FnOnce()) -> T {
    let _guard = lock_app_lock();
    let out = op();
    after();
    out
}

fn is_enabled_exclusive(
    service: &str,
    blob: &Path,
    marker: &Path,
    after: impl FnOnce(),
) -> Result<bool, String> {
    exclusive(|| is_enabled_at(service, blob, marker), after)
}

fn enable_exclusive(
    service: &str,
    blob: &Path,
    marker: &Path,
    password: &str,
    after: impl FnOnce(),
) -> Result<(), String> {
    exclusive(
        || {
            // Dentro do lock; a checagem fica aqui e não em `enable_at`, que é pura
            // e só recebe caminhos. Recusa antes de gravar qualquer coisa.
            if delete_in_flight(service) {
                return Err(ENABLE_REFUSED_DELETE_IN_FLIGHT.to_string());
            }
            enable_at(service, blob, marker, password)
        },
        after,
    )
}

fn verify_exclusive(
    service: &str,
    blob: &Path,
    marker: &Path,
    password: &str,
    after: impl FnOnce(),
) -> Result<bool, String> {
    exclusive(|| verify_at(service, blob, marker, password), after)
}

fn disable_exclusive(
    service: &str,
    blob: &Path,
    marker: &Path,
    password: &str,
    after: impl FnOnce(),
) -> Result<(), String> {
    exclusive(|| disable_at(service, blob, marker, password), after)
}

fn reset_exclusive(
    service: &str,
    blob: &Path,
    marker: &Path,
    lock_wait: Duration,
    after: impl FnOnce(),
) -> Result<bool, String> {
    reset_exclusive_within(
        service,
        blob,
        marker,
        lock_wait,
        RESET_KEYRING_DELETE_TIMEOUT,
        after,
    )
}

/// O reset tenta o lock por até `lock_wait` e, se não o pegar, segue SEM ele (o
/// reset é a saída do gate e não pode ficar preso atrás de uma leitura parada num
/// prompt do keyring). Decisão do dono, 2026-12-05.
///
/// - Pegou o lock: como os outros comandos (delete com teto `delete_timeout`,
///   apaga blob e marcador), e devolve o que o delete diz (`true` só se não
///   confirmou).
/// - Não pegou no prazo: roda `reset_within` (delete com teto + `clear_files`) sem
///   o lock e devolve SEMPRE `Ok(true)` quando a limpeza não falha, mesmo que o
///   delete confirme (se `clear_files` falha devolve `Err`, e o gate mostra
///   `resetFailed`). Quem segura o lock (uma leitura ou um `enable` preso) pode
///   terminar depois e regravar o marcador ou o blob (a migração do arquivo para o
///   keyring em `config::get_keyring_or_file`): cai no mesmo caso do
///   `Unconfirmed`, o bloqueio pode voltar, e a UI avisa antes de destravar. Por
///   isso o `true` é obrigatório.
///
/// Pior caso: `lock_wait` + `delete_timeout` = 20 s em produção. `after` roda no
/// fim nos dois caminhos (sem o lock no segundo; é a costura dos testes).
///
/// LIMITES CONHECIDOS do ramo sem lock (achados do `security-auditor`, aceitos
/// pelo dono em 2026-12-05; nenhum destrava alguém):
/// - Um `enable` já preso num prompt do keyring pode gravar o blob DEPOIS do reset
///   (o `true` cobre o "bloqueio volta"). E um reset sem lock iniciado DURANTE um
///   `enable` preso pode fazer o delete tardio ou o `clear_files` apagar o blob
///   novo: perde-se um bloqueio recém pedido (a pessoa liga de novo).
/// - Um marcador pode ser regravado por uma leitura tardia
///   (`lock_state_at`, migração). Com o keyring respondendo isso vira "desligado"
///   (sem blob, o marcador não vale). Com o keyring indisponível depois, o gate
///   trava em `keyringDown` (marcador sem blob legível) até outro reset.
/// - O aviso "o keyring não confirmou" é impreciso no caso lock ocupado + delete
///   confirmado; a orientação (o bloqueio pode voltar) serve igual.
fn reset_exclusive_within(
    service: &str,
    blob: &Path,
    marker: &Path,
    lock_wait: Duration,
    delete_timeout: Duration,
    after: impl FnOnce(),
) -> Result<bool, String> {
    let Some(_guard) = lock_app_lock_within(lock_wait) else {
        let out = reset_within(service, blob, marker, delete_timeout).map(|_| true);
        after();
        return out;
    };
    let out = reset_within(service, blob, marker, delete_timeout);
    after();
    out
}

fn paths() -> Result<(PathBuf, PathBuf), String> {
    Ok((app_lock_blob_path()?, app_lock_enabled_marker_path()?))
}

// Os 5 comandos são `#[tauri::command(async)]` (AL20): o corpo não roda inline no
// tratador do IPC. Lido em tauri-macros 2.7.6 (`command/wrapper.rs`, `body_async`,
// linhas 355-390) e tauri 2.12.7 (`ipc/mod.rs`, `respond_async_serialized_inner`,
// linhas 371-388): a macro embrulha a chamada em `async move { ... }` e o
// `async_runtime::spawn` (`tokio::spawn`) a roda numa thread do runtime; o
// `body_blocking` (comando síncrono comum, linha 398) chama a função direto. Que o
// tratador do IPC rode na thread principal (e que um prompt do keyring congele a
// janela) NÃO foi lido nem medido: é o que a doc do Tauri diz, e o CI não o
// exercita. Cada comando toma o lock (`*_exclusive`) e só então chama a `*_at`.
#[tauri::command(async)]
pub fn app_lock_is_enabled() -> Result<bool, String> {
    let (blob, marker) = paths()?;
    is_enabled_exclusive(crate::SERVICE, &blob, &marker, || {})
}

#[tauri::command(async)]
pub fn app_lock_enable(password: String) -> Result<(), String> {
    let (blob, marker) = paths()?;
    enable_exclusive(crate::SERVICE, &blob, &marker, &password, || {})
}

#[tauri::command(async)]
pub fn app_lock_verify(password: String) -> Result<bool, String> {
    let (blob, marker) = paths()?;
    verify_exclusive(crate::SERVICE, &blob, &marker, &password, || {})
}

/// Desabilita o bloqueio — exige a senha atual: diferente do Mobile (onde o
/// próprio SO já barrou a entrada no app antes de chegar nas Configurações),
/// aqui a senha é o único gate, então desabilitar sem confirmá-la anularia a
/// proteção sem nenhuma fricção.
#[tauri::command(async)]
pub fn app_lock_disable(password: String) -> Result<(), String> {
    let (blob, marker) = paths()?;
    disable_exclusive(crate::SERVICE, &blob, &marker, &password, || {})
}

/// Reseta o bloqueio sem exigir a senha atual — único jeito de recuperar
/// acesso ao app se a senha foi esquecida ou o blob armazenado está
/// corrompido (`app_lock_verify` rejeitando em vez de resolver `false`).
/// Sem confirmação criptográfica por design: não há senha alternativa pra
/// checar. Só remove o gate de abertura do app — não toca no Vault nem em
/// nenhuma outra credencial. Devolve `true` quando o keyring não confirmou o
/// delete: o blob guardado nele pode ter sobrevivido e o bloqueio voltar quando
/// o keyring responder (ver `clear_at`); a UI avisa antes de destravar. O delete
/// espera no máximo `RESET_KEYRING_DELETE_TIMEOUT`: no estouro também devolve
/// `true` (ver `delete_keyring_within`). O lock dos comandos também tem prazo
/// (`RESET_LOCK_WAIT`): sem ele o reset segue e devolve `true` quando a limpeza
/// não falha (ver `reset_exclusive_within`, com os limites conhecidos). Pior caso:
/// 20 s. O comando passa `RESET_LOCK_WAIT` e `reset_exclusive` passa
/// `RESET_KEYRING_DELETE_TIMEOUT`; esta ligação o CI não exercita.
#[tauri::command(async)]
pub fn app_lock_reset() -> Result<bool, String> {
    let (blob, marker) = paths()?;
    reset_exclusive(crate::SERVICE, &blob, &marker, RESET_LOCK_WAIT, || {})
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::test_keyring::{block_delete, force, force_delete, Sandbox};
    use crate::config::{KeyringRead, KEYRING_UNAVAILABLE_ERROR};
    use std::sync::{mpsc, Arc, Mutex};
    use std::time::{Duration, Instant};

    #[test]
    fn verify_blob_accepts_correct_password() {
        let blob = create_blob("hunter2").unwrap();
        assert!(verify_blob(&blob, "hunter2"));
    }

    #[test]
    fn verify_blob_rejects_wrong_password() {
        let blob = create_blob("correct-password").unwrap();
        assert!(!verify_blob(&blob, "wrong-password"));
    }

    #[test]
    fn verify_blob_rejects_garbage() {
        assert!(!verify_blob(b"not a valid backup blob", "anything"));
    }

    #[test]
    fn different_passwords_produce_non_interchangeable_blobs() {
        let blob_a = create_blob("password-a").unwrap();
        assert!(!verify_blob(&blob_a, "password-b"));
    }

    // ── plan_state (função pura) ────────────────────────────────────────────

    fn unavailable() -> Result<Option<String>, String> {
        Err(KEYRING_UNAVAILABLE_ERROR.to_string())
    }

    #[test]
    fn plan_state_keyring_unavailable_with_marker_is_an_error() {
        assert_eq!(
            plan_state(unavailable(), Ok(true)),
            Err(KEYRING_UNAVAILABLE_ERROR.to_string())
        );
    }

    #[test]
    fn plan_state_keyring_unavailable_without_marker_is_disabled() {
        assert_eq!(
            plan_state(unavailable(), Ok(false)),
            Ok(LockState::Disabled)
        );
    }

    #[test]
    fn plan_state_any_other_read_error_is_an_error_even_without_marker() {
        assert_eq!(
            plan_state(
                Err("Permission denied (os error 13)".to_string()),
                Ok(false)
            ),
            Err("Permission denied (os error 13)".to_string())
        );
    }

    #[test]
    fn plan_state_a_found_blob_is_enabled_whatever_the_marker_says() {
        // O marcador nem é consultado: um erro ao olhá-lo não muda o estado.
        assert_eq!(
            plan_state(Ok(Some("aa".to_string())), Err("stat failed".to_string())),
            Ok(LockState::Enabled("aa".to_string()))
        );
    }

    #[test]
    fn plan_state_no_blob_is_disabled_even_with_a_stale_marker() {
        assert_eq!(plan_state(Ok(None), Ok(true)), Ok(LockState::Disabled));
    }

    #[test]
    fn plan_state_unavailable_and_the_marker_cannot_be_read_is_an_error() {
        assert_eq!(
            plan_state(unavailable(), Err("stat failed".to_string())),
            Err("stat failed".to_string())
        );
    }

    #[test]
    fn keyring_unavailable_error_carries_the_fragment_the_ui_matches() {
        // `isKeyringUnavailableError` (deviceKeyError.ts) procura este trecho.
        assert!(
            KEYRING_UNAVAILABLE_ERROR.contains("keyring unavailable and no fallback file found")
        );
    }

    // ── comandos, com serviço, blob e marcador injetados ────────────────────

    fn lock(label: &str, read: KeyringRead) -> (Sandbox, PathBuf, PathBuf) {
        let sb = Sandbox::new(label, read);
        let blob = sb.path();
        let marker = sb.path_named("app_lock.enabled");
        (sb, blob, marker)
    }

    /// O bloqueio foi ligado com o keyring respondendo; depois o blob some do
    /// alcance (mora num keyring que não responde mais) e só o marcador resta.
    fn enabled_then_keyring_goes_down(label: &str) -> (Sandbox, PathBuf, PathBuf) {
        let (sb, blob, marker) = lock(label, KeyringRead::Absent);
        enable_at(&sb.service, &blob, &marker, "hunter2").unwrap();
        assert!(marker.exists(), "o enable deve gravar o marcador");
        // No CI não há Secret Service, então o blob cai em arquivo; se um dia
        // houver, esta premissa falha alto em vez de o teste passar sem provar.
        assert!(blob.exists(), "o blob deve ter caído em arquivo");
        std::fs::remove_file(&blob).unwrap();
        force(&sb.service, KeyringRead::Unavailable);
        (sb, blob, marker)
    }

    #[test]
    fn is_enabled_errors_when_the_keyring_is_down_and_the_lock_was_enabled() {
        let (sb, blob, marker) = enabled_then_keyring_goes_down("is-enabled-down");
        assert_eq!(
            is_enabled_at(&sb.service, &blob, &marker),
            Err(KEYRING_UNAVAILABLE_ERROR.to_string())
        );
    }

    #[test]
    fn is_enabled_is_false_when_the_keyring_is_down_and_the_lock_was_never_enabled() {
        let (sb, blob, marker) = lock("is-enabled-never", KeyringRead::Unavailable);
        assert_eq!(is_enabled_at(&sb.service, &blob, &marker), Ok(false));
    }

    #[test]
    fn is_enabled_is_false_when_the_keyring_answers_no_entry_even_with_a_stale_marker() {
        let (sb, blob, marker) = lock("is-enabled-stale", KeyringRead::Absent);
        std::fs::write(&marker, b"").unwrap();
        assert_eq!(is_enabled_at(&sb.service, &blob, &marker), Ok(false));
    }

    #[test]
    fn is_enabled_is_true_for_a_keyring_blob_and_writes_the_missing_marker() {
        let (sb, blob, marker) = lock("is-enabled-found", KeyringRead::Found("aa".to_string()));
        assert!(!marker.exists());
        assert_eq!(is_enabled_at(&sb.service, &blob, &marker), Ok(true));
        assert!(
            marker.exists(),
            "quem ligou antes do marcador migra na leitura"
        );
    }

    #[test]
    fn is_enabled_is_true_for_a_file_blob_and_writes_the_missing_marker() {
        let (sb, blob, marker) = lock("is-enabled-file", KeyringRead::Unavailable);
        std::fs::write(&blob, "aa").unwrap();
        assert!(!marker.exists());
        assert_eq!(is_enabled_at(&sb.service, &blob, &marker), Ok(true));
        assert!(marker.exists());
    }

    #[test]
    fn is_enabled_errors_when_the_blob_file_cannot_be_read() {
        // Um diretório no lugar do arquivo: `exists()` é verdadeiro e a leitura falha.
        let (sb, blob, marker) = lock("is-enabled-unreadable", KeyringRead::Absent);
        std::fs::create_dir(&blob).unwrap();
        let err = is_enabled_at(&sb.service, &blob, &marker).unwrap_err();
        assert_ne!(err, KEYRING_UNAVAILABLE_ERROR);
        // O texto do SO varia (Unix: "Is a directory (os error 21)", Windows:
        // "Access is denied. (os error 5)"); o que o teste fixa é que o erro de
        // I/O do SO sobe como `Err`, e não vira "sem blob"/marcador.
        assert!(
            err.contains("os error"),
            "causa esperada: erro de I/O do SO ao ler o diretório, veio {err}"
        );
        assert!(!marker.exists(), "leitura com erro não grava o marcador");
    }

    #[test]
    fn an_empty_blob_file_counts_as_enabled_and_never_verifies() {
        // `get_keyring_or_file` devolve `Some("")` para arquivo vazio: o estado
        // é "ligado" (não abre sem senha) e nenhuma senha confere; só o reset sai.
        let (sb, blob, marker) = lock("empty-blob", KeyringRead::Unavailable);
        std::fs::write(&blob, "").unwrap();
        assert_eq!(is_enabled_at(&sb.service, &blob, &marker), Ok(true));
        assert_eq!(
            verify_at(&sb.service, &blob, &marker, "anything"),
            Ok(false)
        );
    }

    #[test]
    fn enable_refuses_when_the_keyring_is_down_and_the_lock_was_enabled_before() {
        let (sb, blob, marker) = enabled_then_keyring_goes_down("enable-down");
        assert_eq!(
            enable_at(&sb.service, &blob, &marker, "other-password"),
            Err(KEYRING_UNAVAILABLE_ERROR.to_string())
        );
        assert!(!blob.exists(), "a recusa não grava um blob novo");
    }

    #[test]
    fn enable_without_a_marker_writes_blob_and_marker_when_the_keyring_is_down() {
        let (sb, blob, marker) = lock("enable-no-secret-service", KeyringRead::Unavailable);
        enable_at(&sb.service, &blob, &marker, "hunter2").unwrap();
        assert!(marker.exists());
        assert!(blob.exists());
        force(&sb.service, KeyringRead::Absent);
        assert_eq!(verify_at(&sb.service, &blob, &marker, "hunter2"), Ok(true));
    }

    #[test]
    fn enable_twice_is_refused_as_already_enabled() {
        let (sb, blob, marker) = lock("enable-twice", KeyringRead::Absent);
        enable_at(&sb.service, &blob, &marker, "hunter2").unwrap();
        assert!(marker.exists());
        let err = enable_at(&sb.service, &blob, &marker, "again").unwrap_err();
        assert_eq!(err, "bloqueio do app já está habilitado");
    }

    #[test]
    fn enable_removes_the_marker_when_the_blob_cannot_be_written() {
        let (sb, _blob, marker) = lock("enable-write-fails", KeyringRead::Absent);
        // O pai do blob é um arquivo comum: a gravação falha.
        let file_as_parent = sb.path_named("not-a-dir");
        std::fs::write(&file_as_parent, b"x").unwrap();
        let blob = file_as_parent.join("app_lock.enc");
        assert!(enable_at(&sb.service, &blob, &marker, "hunter2").is_err());
        assert!(!marker.exists(), "sem blob não pode sobrar marcador");
    }

    #[test]
    fn enable_fails_and_writes_no_blob_when_the_marker_cannot_be_written() {
        // O pai do marcador é um arquivo comum: o marcador não grava e o blob,
        // que seria gravável, não pode ter sido gravado antes (ordem marcador→blob).
        let (sb, blob, _marker) = lock("enable-marker-fails", KeyringRead::Absent);
        let file_as_parent = sb.path_named("not-a-dir");
        std::fs::write(&file_as_parent, b"x").unwrap();
        let marker = file_as_parent.join("app_lock.enabled");
        assert!(enable_at(&sb.service, &blob, &marker, "hunter2").is_err());
        assert!(!blob.exists(), "sem marcador não pode sobrar blob");
    }

    #[test]
    fn verify_errors_instead_of_saying_wrong_password_when_the_keyring_is_down() {
        let (sb, blob, marker) = enabled_then_keyring_goes_down("verify-down");
        assert_eq!(
            verify_at(&sb.service, &blob, &marker, "hunter2"),
            Err(KEYRING_UNAVAILABLE_ERROR.to_string())
        );
    }

    #[test]
    fn verify_separates_the_right_password_from_a_wrong_one() {
        let (sb, blob, marker) = lock("verify-passwords", KeyringRead::Absent);
        enable_at(&sb.service, &blob, &marker, "hunter2").unwrap();
        assert!(marker.exists());
        assert_eq!(verify_at(&sb.service, &blob, &marker, "hunter2"), Ok(true));
        assert_eq!(verify_at(&sb.service, &blob, &marker, "wrong"), Ok(false));
    }

    #[test]
    fn verify_is_false_when_the_lock_is_off() {
        let (sb, blob, marker) = lock("verify-off", KeyringRead::Absent);
        assert_eq!(
            verify_at(&sb.service, &blob, &marker, "anything"),
            Ok(false)
        );
    }

    #[test]
    fn disable_with_the_right_password_removes_blob_and_marker() {
        let (sb, blob, marker) = lock("disable-ok", KeyringRead::Absent);
        enable_at(&sb.service, &blob, &marker, "hunter2").unwrap();
        assert!(marker.exists());
        disable_at(&sb.service, &blob, &marker, "hunter2").unwrap();
        assert!(!blob.exists());
        assert!(!marker.exists());
        assert_eq!(is_enabled_at(&sb.service, &blob, &marker), Ok(false));
    }

    #[test]
    fn disable_with_a_wrong_password_keeps_the_lock() {
        let (sb, blob, marker) = lock("disable-wrong", KeyringRead::Absent);
        enable_at(&sb.service, &blob, &marker, "hunter2").unwrap();
        assert!(marker.exists());
        let err = disable_at(&sb.service, &blob, &marker, "wrong").unwrap_err();
        assert!(err.contains("senha incorreta"), "{err}");
        assert!(marker.exists());
        assert_eq!(verify_at(&sb.service, &blob, &marker, "hunter2"), Ok(true));
    }

    #[test]
    fn disable_errors_when_the_keyring_is_down_and_leaves_the_marker() {
        let (sb, blob, marker) = enabled_then_keyring_goes_down("disable-down");
        assert_eq!(
            disable_at(&sb.service, &blob, &marker, "hunter2"),
            Err(KEYRING_UNAVAILABLE_ERROR.to_string())
        );
        assert!(marker.exists());
    }

    #[test]
    fn clear_keeps_the_marker_when_the_blob_cannot_be_removed() {
        // Um diretório no lugar do blob: o `remove_file` falha. O marcador só
        // sai depois do blob, então fica (estado coerente, o reset pode repetir).
        let (sb, blob, marker) = lock("clear-blob-fails", KeyringRead::Absent);
        std::fs::write(&marker, b"").unwrap();
        std::fs::create_dir(&blob).unwrap();
        assert!(clear_at(&sb.service, &blob, &marker).is_err());
        assert!(marker.exists());
    }

    #[test]
    fn reset_removes_blob_and_marker_without_a_password() {
        let (sb, blob, marker) = lock("reset", KeyringRead::Absent);
        enable_at(&sb.service, &blob, &marker, "hunter2").unwrap();
        assert!(marker.exists());
        clear_at(&sb.service, &blob, &marker).unwrap();
        assert!(!blob.exists());
        assert!(!marker.exists());
        assert_eq!(is_enabled_at(&sb.service, &blob, &marker), Ok(false));
    }

    // ── reset e o delete do keyring (AL2) ───────────────────────────────────

    /// Liga o bloqueio (o blob cai em arquivo, como no CI) e devolve o ambiente
    /// com o resultado do delete do keyring forçado.
    fn enabled_with_forced_delete(
        label: &str,
        deleted: KeyringDelete,
    ) -> (Sandbox, PathBuf, PathBuf) {
        let (sb, blob, marker) = lock(label, KeyringRead::Absent);
        force_delete(&sb.service, deleted);
        enable_at(&sb.service, &blob, &marker, "hunter2").unwrap();
        assert!(blob.exists(), "o blob deve ter caído em arquivo");
        assert!(marker.exists(), "o enable deve gravar o marcador");
        (sb, blob, marker)
    }

    #[test]
    fn reset_reports_that_the_keyring_did_not_confirm_and_still_clears_the_files() {
        let (sb, blob, marker) =
            enabled_with_forced_delete("reset-unconfirmed", KeyringDelete::Unconfirmed);
        assert_eq!(reset_at(&sb.service, &blob, &marker), Ok(true));
        // Quem não tem keyring só sai do gate pelo reset: arquivo e marcador saem.
        assert!(!blob.exists());
        assert!(!marker.exists());
        assert_eq!(is_enabled_at(&sb.service, &blob, &marker), Ok(false));
    }

    #[test]
    fn reset_reports_nothing_when_the_keyring_confirmed_or_had_no_entry() {
        let errados: Vec<String> = [
            ("removed", KeyringDelete::Removed),
            ("absent", KeyringDelete::Absent),
        ]
        .into_iter()
        .filter_map(|(nome, deleted)| {
            // Uma fixture nova por volta: nada herdado da anterior.
            let (sb, blob, marker) = enabled_with_forced_delete(&format!("reset-{nome}"), deleted);
            let reported = reset_at(&sb.service, &blob, &marker);
            let clean = !blob.exists() && !marker.exists();
            (reported != Ok(false) || !clean)
                .then(|| format!("{nome}: veio {reported:?}, arquivos limpos: {clean}"))
        })
        .collect();
        assert!(errados.is_empty(), "{errados:#?}");
    }

    #[test]
    fn reset_still_errors_when_the_blob_cannot_be_removed_and_the_keyring_is_unconfirmed() {
        // Um diretório no lugar do blob: o `remove_file` falha e o erro vence o
        // sinal do keyring; o marcador fica (o reset pode repetir).
        let (sb, blob, marker) = lock("reset-blob-fails", KeyringRead::Absent);
        force_delete(&sb.service, KeyringDelete::Unconfirmed);
        std::fs::write(&marker, b"").unwrap();
        std::fs::create_dir(&blob).unwrap();
        assert!(reset_at(&sb.service, &blob, &marker).is_err());
        assert!(marker.exists());
    }

    #[test]
    fn disable_ignores_an_unconfirmed_keyring_delete_for_now() {
        // Fora do escopo do AL2: o `disable` continua devolvendo `Ok(())`.
        let (sb, blob, marker) =
            enabled_with_forced_delete("disable-unconfirmed", KeyringDelete::Unconfirmed);
        assert_eq!(disable_at(&sb.service, &blob, &marker, "hunter2"), Ok(()));
        assert!(!blob.exists());
        assert!(!marker.exists());
    }

    // ── teto do delete do keyring no reset (AL20) ───────────────────────────

    /// Teto dos testes; o de produção é `RESET_KEYRING_DELETE_TIMEOUT` (10 s).
    const TEST_TIMEOUT: Duration = Duration::from_millis(200);

    /// Prazo do lock nos testes que NÃO querem estourá-lo. O `APP_LOCK_MUTEX` é
    /// global e outros testes (PBKDF2 em debug) o seguram por um bom tempo: com
    /// 200 ms um teste de "lock livre" cairia no ramo sem lock por azar.
    const LONG_LOCK_WAIT: Duration = Duration::from_secs(60);

    #[test]
    fn reset_gives_up_on_a_blocked_keyring_delete_within_the_timeout_and_clears_the_files() {
        let (sb, blob, marker) =
            enabled_with_forced_delete("reset-blocked", KeyringDelete::Removed);
        // O delete bloqueado, se concluísse, diria `Removed` (confirmado): um
        // `Ok(true)` só pode vir do teto, e não do que o delete devolve.
        let release = block_delete(&sb.service, KeyringDelete::Removed);
        let (service, blob_t, marker_t) = (sb.service.clone(), blob.clone(), marker.clone());
        let (tx, rx) = mpsc::channel();
        let handle = std::thread::spawn(move || {
            let started = Instant::now();
            let out = reset_within(&service, &blob_t, &marker_t, TEST_TIMEOUT);
            let _ = tx.send((out, started.elapsed()));
        });
        let got = rx.recv_timeout(TEST_TIMEOUT * 5);
        // Lido antes de soltar o delete: a limpeza não pode ter esperado por ele.
        let files_gone = (!blob.exists(), !marker.exists());
        // Solta a thread bloqueada antes de qualquer asserção que possa falhar.
        drop(release);
        handle.join().unwrap();

        let (out, elapsed) =
            got.expect("o reset não voltou em 5x o teto: o delete bloqueado o prendeu");
        assert_eq!(out, Ok(true));
        // Veio do teto, não de uma thread que morreu (isso desconectaria o canal
        // na hora e também daria `Unconfirmed`).
        assert!(
            elapsed >= TEST_TIMEOUT,
            "voltou em {elapsed:?}, antes do teto"
        );
        assert_eq!(files_gone, (true, true));
    }

    #[test]
    fn reset_with_a_timeout_still_reports_a_delete_that_answers_in_time() {
        // Controle: um delete que responde dentro do teto continua valendo como
        // hoje (confirmado = `false`, não confirmado = `true`), sem esperar o teto.
        let teto = Duration::from_secs(5);
        let errados: Vec<String> = [
            ("removed", KeyringDelete::Removed, Ok(false)),
            ("absent", KeyringDelete::Absent, Ok(false)),
            ("unconfirmed", KeyringDelete::Unconfirmed, Ok(true)),
        ]
        .into_iter()
        .filter_map(|(nome, deleted, esperado)| {
            // Uma fixture nova por volta: nada herdado da anterior.
            let (sb, blob, marker) =
                enabled_with_forced_delete(&format!("reset-in-time-{nome}"), deleted);
            let started = Instant::now();
            let reported = reset_within(&sb.service, &blob, &marker, teto);
            let elapsed = started.elapsed();
            let clean = !blob.exists() && !marker.exists();
            // A marca de delete em voo cai antes de a thread avisar o resultado:
            // um `enable` logo depois de um reset normal não pode vê-la.
            let still_in_flight = delete_in_flight(&sb.service);
            (reported != esperado || elapsed >= teto / 2 || !clean || still_in_flight).then(|| {
                format!(
                    "{nome}: veio {reported:?} em {elapsed:?}, arquivos limpos: {clean}, delete em voo: {still_in_flight}"
                )
            })
        })
        .collect();
        assert!(errados.is_empty(), "{errados:#?}");
    }

    // ── lock único dos comandos (AL20) ──────────────────────────────────────

    fn probe<'a>(
        name: &'static str,
        seen: &'a std::cell::RefCell<Vec<(&'static str, bool)>>,
    ) -> impl FnOnce() + 'a {
        move || seen.borrow_mut().push((name, held_by_this_thread()))
    }

    #[test]
    fn every_command_runs_with_the_app_lock_held_by_its_own_thread() {
        let (sb, blob, marker) = lock("lock-held", KeyringRead::Absent);
        force_delete(&sb.service, KeyringDelete::Removed);
        let (s, b, m) = (&sb.service, &blob, &marker);
        let seen = std::cell::RefCell::new(Vec::new());
        let before = held_by_this_thread();
        // Em sequência no mesmo ambiente: cada comando acha o estado que o
        // anterior deixou, e o resultado esperado confere que o caminho chegou
        // até a operação (não só até a recusa).
        let outcomes = [
            (
                "is_enabled",
                format!(
                    "{:?}",
                    is_enabled_exclusive(s, b, m, probe("is_enabled", &seen))
                ),
                "Ok(false)",
            ),
            (
                "enable",
                format!(
                    "{:?}",
                    enable_exclusive(s, b, m, "hunter2", probe("enable", &seen))
                ),
                "Ok(())",
            ),
            (
                "verify",
                format!(
                    "{:?}",
                    verify_exclusive(s, b, m, "hunter2", probe("verify", &seen))
                ),
                "Ok(true)",
            ),
            (
                "disable",
                format!(
                    "{:?}",
                    disable_exclusive(s, b, m, "hunter2", probe("disable", &seen))
                ),
                "Ok(())",
            ),
            (
                "reset",
                format!(
                    "{:?}",
                    reset_exclusive(s, b, m, LONG_LOCK_WAIT, probe("reset", &seen))
                ),
                "Ok(false)",
            ),
        ];
        let after = held_by_this_thread();

        let mut errados: Vec<String> = outcomes
            .iter()
            .filter(|(_, got, want)| got != want)
            .map(|(nome, got, want)| format!("{nome}: veio {got}, esperava {want}"))
            .collect();
        let seen = seen.borrow();
        if seen.len() != 5 {
            errados.push(format!("a costura rodou {} vezes, esperava 5", seen.len()));
        }
        errados.extend(
            seen.iter()
                .filter(|(_, held)| !held)
                .map(|(nome, _)| format!("{nome}: a thread não segurava o lock dentro do comando")),
        );
        if before || after {
            errados.push(format!("fora dos comandos: antes {before}, depois {after}"));
        }
        assert!(errados.is_empty(), "{errados:#?}");
    }

    #[test]
    fn a_command_waits_while_another_one_holds_the_app_lock() {
        let (sb, blob, marker) = lock("lock-order", KeyringRead::Absent);
        force_delete(&sb.service, KeyringDelete::Removed);
        let log: Arc<Mutex<Vec<&'static str>>> = Arc::new(Mutex::new(Vec::new()));
        let (inside_tx, inside_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let (b_in_tx, b_in_rx) = mpsc::channel::<()>();

        // A (`enable`) segura o lock dentro da costura até o teste soltá-la.
        let a = {
            let (s, b, m, log) = (
                sb.service.clone(),
                blob.clone(),
                marker.clone(),
                log.clone(),
            );
            std::thread::spawn(move || {
                enable_exclusive(&s, &b, &m, "hunter2", || {
                    log.lock().unwrap().push("a-in");
                    inside_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                    log.lock().unwrap().push("a-out");
                })
            })
        };
        inside_rx
            .recv_timeout(LONG_LOCK_WAIT)
            .expect("A não chegou à seção crítica");

        // B (`reset`) começa com A dentro: tem de esperar.
        let b = {
            let (s, b, m, log) = (
                sb.service.clone(),
                blob.clone(),
                marker.clone(),
                log.clone(),
            );
            std::thread::spawn(move || {
                reset_exclusive(&s, &b, &m, LONG_LOCK_WAIT, || {
                    log.lock().unwrap().push("b-in");
                    let _ = b_in_tx.send(());
                })
            })
        };
        let b_entered_while_a_was_inside = b_in_rx.recv_timeout(Duration::from_millis(300)).is_ok();
        release_tx.send(()).unwrap();
        let a_out = a.join().unwrap();
        let b_out = b.join().unwrap();

        assert!(
            !b_entered_while_a_was_inside,
            "B entrou na seção crítica com A ainda dentro"
        );
        assert_eq!(*log.lock().unwrap(), ["a-in", "a-out", "b-in"]);
        assert_eq!(a_out, Ok(()));
        assert_eq!(b_out, Ok(false));
        // O reset veio depois do enable: não sobra nada.
        assert!(!blob.exists());
        assert!(!marker.exists());
    }

    // ── reset com o lock ocupado e `enable` com delete em voo (AL20) ────────

    /// Espera `done` ficar verdadeiro por até 5 s, sem depender de um `sleep` fixo.
    fn wait_until(mut done: impl FnMut() -> bool) -> bool {
        let deadline = Instant::now() + Duration::from_secs(5);
        while Instant::now() < deadline {
            if done() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        done()
    }

    #[test]
    fn reset_runs_without_the_lock_and_reports_unconfirmed_when_the_lock_stays_busy() {
        let (sb, blob, marker) =
            enabled_with_forced_delete("reset-lock-busy", KeyringDelete::Removed);
        let lock_wait = TEST_TIMEOUT;
        let (inside_tx, inside_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        // A segura o lock dentro da costura até o teste soltá-la.
        let a = std::thread::spawn(move || {
            exclusive(
                || (),
                || {
                    inside_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                },
            )
        });
        inside_rx
            .recv_timeout(LONG_LOCK_WAIT)
            .expect("A não chegou à seção crítica");

        // O delete forçado confirmaria (`Removed`): um `Ok(true)` só pode vir do
        // prazo do lock, e não do que o delete devolve.
        let (service, blob_t, marker_t) = (sb.service.clone(), blob.clone(), marker.clone());
        let (tx, rx) = mpsc::channel();
        let b = std::thread::spawn(move || {
            let started = Instant::now();
            let mut held_inside = None;
            let out = reset_exclusive_within(
                &service,
                &blob_t,
                &marker_t,
                lock_wait,
                TEST_TIMEOUT,
                || {
                    held_inside = Some(held_by_this_thread());
                },
            );
            let _ = tx.send((out, held_inside, started.elapsed()));
        });
        // Limite largo (10 s): o reset sem lock volta em ~200 ms; só quem espera o
        // lock sem prazo estoura, e aí `release_tx` abaixo ainda solta a thread.
        let got = rx.recv_timeout(Duration::from_secs(10));
        // Lido com A ainda dentro: o reset apagou os arquivos sem o lock.
        let files_gone_while_busy = (!blob.exists(), !marker.exists());
        // Solta A antes de qualquer asserção que possa falhar.
        release_tx.send(()).unwrap();
        a.join().unwrap();
        b.join().unwrap();
        let files_gone_after = (!blob.exists(), !marker.exists());

        let (out, held_inside, elapsed) =
            got.expect("o reset não voltou em 10 s: continua esperando pelo lock");
        let mut errados: Vec<String> = Vec::new();
        if out != Ok(true) {
            errados.push(format!("devolveu {out:?}, esperava Ok(true)"));
        }
        if held_inside != Some(false) {
            errados.push(format!("segurava o lock dentro do reset: {held_inside:?}"));
        }
        if elapsed < lock_wait {
            errados.push(format!("voltou em {elapsed:?}, antes do prazo do lock"));
        }
        if files_gone_while_busy != (true, true) || files_gone_after != (true, true) {
            errados.push(format!(
                "arquivos apagados (blob, marcador): com A dentro {files_gone_while_busy:?}, depois {files_gone_after:?}"
            ));
        }
        assert!(errados.is_empty(), "{errados:#?}");
    }

    #[test]
    fn reset_with_the_lock_free_takes_it_and_reports_a_confirmed_delete() {
        // Controle: sem disputa, o reset segura o lock e o `Removed` continua
        // valendo como `Ok(false)`.
        let (sb, blob, marker) =
            enabled_with_forced_delete("reset-lock-free", KeyringDelete::Removed);
        let mut held_inside = None;
        // Prazo longo: sem disputa o lock vem na hora; com 200 ms, outro teste
        // lento segurando o lock global faria este cair no ramo sem lock.
        let out = reset_exclusive_within(
            &sb.service,
            &blob,
            &marker,
            LONG_LOCK_WAIT,
            TEST_TIMEOUT,
            || {
                held_inside = Some(held_by_this_thread());
            },
        );
        let mut errados: Vec<String> = Vec::new();
        if out != Ok(false) {
            errados.push(format!("devolveu {out:?}, esperava Ok(false)"));
        }
        if held_inside != Some(true) {
            errados.push(format!("segurava o lock dentro do reset: {held_inside:?}"));
        }
        if blob.exists() || marker.exists() {
            errados.push("o reset não apagou o blob e o marcador".to_string());
        }
        assert!(errados.is_empty(), "{errados:#?}");
    }

    #[test]
    fn enable_is_refused_while_a_timed_out_reset_delete_is_still_in_flight() {
        let (sb, blob, marker) =
            enabled_with_forced_delete("enable-in-flight", KeyringDelete::Removed);
        let release = block_delete(&sb.service, KeyringDelete::Removed);
        // O reset estoura (o delete está parado no portão) e limpa os arquivos.
        let reset = reset_within(&sb.service, &blob, &marker, TEST_TIMEOUT);
        let refused = enable_exclusive(&sb.service, &blob, &marker, "again", || {});
        let written_by_the_refused = (blob.exists(), marker.exists());
        // Solta o delete e espera a thread terminar: a marca cai antes de ela avisar.
        drop(release);
        let drained = wait_until(|| !delete_in_flight(&sb.service));
        let enabled_after = enable_exclusive(&sb.service, &blob, &marker, "again", || {});

        let mut errados: Vec<String> = Vec::new();
        if reset != Ok(true) {
            errados.push(format!("o reset devolveu {reset:?}, esperava Ok(true)"));
        }
        if refused != Err(ENABLE_REFUSED_DELETE_IN_FLIGHT.to_string()) {
            errados.push(format!("o enable com delete em voo devolveu {refused:?}"));
        }
        if written_by_the_refused != (false, false) {
            errados.push(format!(
                "o enable recusado gravou (blob, marcador): {written_by_the_refused:?}"
            ));
        }
        if !drained {
            errados.push("a marca de delete em voo não caiu depois de soltar o delete".to_string());
        }
        if enabled_after != Ok(()) {
            errados.push(format!(
                "o enable depois do delete devolveu {enabled_after:?}"
            ));
        }
        assert!(errados.is_empty(), "{errados:#?}");
    }

    #[test]
    fn a_delete_in_flight_for_one_service_does_not_refuse_the_enable_of_another() {
        let (a, blob_a, marker_a) = enabled_with_forced_delete("flight-a", KeyringDelete::Removed);
        let (b, blob_b, marker_b) = lock("flight-b", KeyringRead::Absent);
        let release = block_delete(&a.service, KeyringDelete::Removed);
        let reset_a = reset_within(&a.service, &blob_a, &marker_a, TEST_TIMEOUT);
        // Premissa: o delete de A está em voo.
        let a_in_flight = delete_in_flight(&a.service);
        let refused_a = enable_exclusive(&a.service, &blob_a, &marker_a, "pw", || {});
        let enabled_b = enable_exclusive(&b.service, &blob_b, &marker_b, "pw", || {});
        drop(release);
        let drained = wait_until(|| !delete_in_flight(&a.service));

        let mut errados: Vec<String> = Vec::new();
        if reset_a != Ok(true) || !a_in_flight {
            errados.push(format!(
                "premissa: reset de A {reset_a:?}, em voo {a_in_flight}"
            ));
        }
        if refused_a != Err(ENABLE_REFUSED_DELETE_IN_FLIGHT.to_string()) {
            errados.push(format!("o enable de A devolveu {refused_a:?}"));
        }
        if enabled_b != Ok(()) {
            errados.push(format!("o enable de B devolveu {enabled_b:?}"));
        }
        if !drained {
            errados.push("a marca de A não caiu".to_string());
        }
        assert!(errados.is_empty(), "{errados:#?}");
    }

    #[test]
    fn reset_without_the_lock_still_gives_up_on_a_blocked_delete_within_its_timeout() {
        // O ramo sem lock TAMBÉM tem o teto do delete: lock ocupado por A e delete
        // parado no portão. Os dois prazos são de 200 ms.
        let (sb, blob, marker) =
            enabled_with_forced_delete("reset-lock-and-delete", KeyringDelete::Removed);
        let gate = block_delete(&sb.service, KeyringDelete::Removed);
        let (inside_tx, inside_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let a = std::thread::spawn(move || {
            exclusive(
                || (),
                || {
                    inside_tx.send(()).unwrap();
                    release_rx.recv().unwrap();
                },
            )
        });
        inside_rx
            .recv_timeout(LONG_LOCK_WAIT)
            .expect("A não chegou à seção crítica");

        let (service, blob_t, marker_t) = (sb.service.clone(), blob.clone(), marker.clone());
        let (tx, rx) = mpsc::channel();
        let b = std::thread::spawn(move || {
            let started = Instant::now();
            let out = reset_exclusive_within(
                &service,
                &blob_t,
                &marker_t,
                TEST_TIMEOUT,
                TEST_TIMEOUT,
                || {},
            );
            let _ = tx.send((out, started.elapsed()));
        });
        // Sem o teto no delete, esta espera estoura (o delete só volta quando o
        // teste solta o portão, logo abaixo).
        let got = rx.recv_timeout(Duration::from_secs(5));
        let files_gone_while_busy = (!blob.exists(), !marker.exists());
        // Solta o lock e o delete antes de qualquer asserção que possa falhar.
        release_tx.send(()).unwrap();
        drop(gate);
        a.join().unwrap();
        b.join().unwrap();

        let (out, elapsed) =
            got.expect("o reset sem lock não voltou em 5 s: o delete travado o prendeu");
        let mut errados: Vec<String> = Vec::new();
        if out != Ok(true) {
            errados.push(format!("devolveu {out:?}, esperava Ok(true)"));
        }
        if elapsed < TEST_TIMEOUT * 2 {
            errados.push(format!("voltou em {elapsed:?}, antes dos dois prazos"));
        }
        if files_gone_while_busy != (true, true) {
            errados.push(format!(
                "arquivos apagados (blob, marcador) com o delete ainda parado: {files_gone_while_busy:?}"
            ));
        }
        assert!(errados.is_empty(), "{errados:#?}");
    }

    #[test]
    fn the_in_flight_mark_counts_every_delete_and_not_just_one() {
        let (sb, blob, marker) = enabled_with_forced_delete("flight-count", KeyringDelete::Removed);
        let gate = block_delete(&sb.service, KeyringDelete::Removed);
        // Dois resets estourados no mesmo serviço: as duas threads de delete ficam
        // paradas no mesmo portão, que solta uma por `send`.
        let first = reset_within(&sb.service, &blob, &marker, TEST_TIMEOUT);
        let second = reset_within(&sb.service, &blob, &marker, TEST_TIMEOUT);
        let both_in_flight = delete_in_flight_count(&sb.service);
        gate.send(()).unwrap();
        let one_left = wait_until(|| delete_in_flight_count(&sb.service) == 1);
        let still_in_flight = delete_in_flight(&sb.service);
        gate.send(()).unwrap();
        let drained = wait_until(|| !delete_in_flight(&sb.service));
        drop(gate);

        let mut errados: Vec<String> = Vec::new();
        if first != Ok(true) || second != Ok(true) || both_in_flight != 2 {
            errados.push(format!(
                "premissa: resets {first:?} e {second:?}, deletes em voo {both_in_flight}"
            ));
        }
        if !one_left || !still_in_flight {
            errados.push(format!(
                "depois de soltar um dos dois: contador em 1 {one_left}, em voo {still_in_flight}"
            ));
        }
        if !drained {
            errados.push("depois de soltar o segundo a marca não caiu".to_string());
        }
        assert!(errados.is_empty(), "{errados:#?}");
    }

    #[test]
    fn reset_takes_the_lock_even_after_a_panic_poisoned_it() {
        // Um comando que entra em pânico com o lock preso o envenena; o reset (e os
        // outros) seguem com `into_inner`, como `wallet_lock.rs`.
        //
        // ATENÇÃO: este teste envenena o `APP_LOCK_MUTEX` GLOBAL do binário de
        // testes, para sempre. É inofensivo enquanto todo código usa `into_inner`;
        // com a mutação "`Poisoned` = ocupado", os testes lentos que rodarem DEPOIS
        // dele (ordem de execução) também ficariam esperando o prazo inteiro.
        // Caracterização: passa sobre o código atual, a prova é a mutação.
        let poisoner = std::thread::spawn(|| {
            exclusive::<()>(|| panic!("envenena o lock do app lock de propósito"), || {})
        });
        let panicked = poisoner.join().is_err();
        let poisoned = APP_LOCK_MUTEX.is_poisoned();

        let (sb, blob, marker) =
            enabled_with_forced_delete("reset-poisoned", KeyringDelete::Removed);
        let (service, blob_t, marker_t) = (sb.service.clone(), blob.clone(), marker.clone());
        let (tx, rx) = mpsc::channel();
        // Numa thread e com o limite longo (o lock global também é disputado por
        // testes PBKDF2 de vários segundos): se o `Poisoned` fosse tratado como
        // "ocupado", o reset ficaria os 60 s tentando.
        std::thread::spawn(move || {
            let mut held_inside = None;
            let out = reset_exclusive_within(
                &service,
                &blob_t,
                &marker_t,
                LONG_LOCK_WAIT,
                TEST_TIMEOUT,
                || {
                    held_inside = Some(held_by_this_thread());
                },
            );
            let _ = tx.send((out, held_inside));
        });
        let got = rx.recv_timeout(LONG_LOCK_WAIT);

        let mut errados: Vec<String> = Vec::new();
        if !panicked || !poisoned {
            errados.push(format!(
                "premissa: pânico {panicked}, lock envenenado {poisoned}"
            ));
        }
        match got {
            Ok((out, held_inside)) => {
                if out != Ok(false) {
                    errados.push(format!("devolveu {out:?}, esperava Ok(false)"));
                }
                if held_inside != Some(true) {
                    errados.push(format!("segurava o lock dentro do reset: {held_inside:?}"));
                }
                if blob.exists() || marker.exists() {
                    errados.push("o reset não apagou o blob e o marcador".to_string());
                }
            }
            Err(e) => errados.push(format!("o reset não voltou em 60 s: {e:?}")),
        }
        assert!(errados.is_empty(), "{errados:#?}");
    }

    #[test]
    fn clear_files_accepts_an_absent_blob_and_still_removes_the_marker() {
        // Caracterização: o blob pode já ter sumido (a migração de uma leitura
        // tardia o apaga, ou um reset anterior). Não é erro, e o marcador sai.
        // A corrida em si (reset sem lock x migração) não é testável; o que difere
        // entre `exists()` + `remove_file` e `remove_file` com `NotFound` (o
        // symlink pendente) é, no teste abaixo.
        let (_sb, blob, marker) = lock("clear-absent-blob", KeyringRead::Absent);
        std::fs::write(&marker, b"").unwrap();
        assert!(!blob.exists(), "premissa: o blob não existe");
        assert_eq!(clear_files(&blob, &marker), Ok(()));
        assert!(!marker.exists());
    }

    #[cfg(unix)]
    #[test]
    fn clear_files_removes_a_dangling_symlink_where_the_blob_was() {
        // Caracterização. Um symlink pendente no lugar do blob: `Path::exists()` dá
        // `false` (segue o link e não acha o alvo), então um `if blob.exists()`
        // antes do `remove_file` o deixaria para trás; `remove_file` apaga o link.
        let (_sb, blob, marker) = lock("clear-dangling-link", KeyringRead::Absent);
        std::fs::write(&marker, b"").unwrap();
        std::os::unix::fs::symlink(blob.with_file_name("no-such-target"), &blob).unwrap();
        assert!(
            !blob.exists(),
            "premissa: `exists()` não vê o link pendente"
        );
        assert!(
            std::fs::symlink_metadata(&blob).is_ok(),
            "premissa: o link existe"
        );
        assert_eq!(clear_files(&blob, &marker), Ok(()));
        assert!(
            std::fs::symlink_metadata(&blob).is_err(),
            "o link pendente sobrou"
        );
        assert!(!marker.exists());
    }

    /// Segura o lock do app lock numa thread até o teste soltar (`send(())` ou
    /// largar o `Sender`: largar também solta, e um teste que entra em pânico não
    /// deixa a thread presa). Só volta depois de a thread estar dentro da seção.
    fn hold_app_lock() -> (mpsc::Sender<()>, std::thread::JoinHandle<()>) {
        let (inside_tx, inside_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let handle = std::thread::spawn(move || {
            exclusive(
                || (),
                || {
                    inside_tx.send(()).unwrap();
                    let _ = release_rx.recv();
                },
            )
        });
        inside_rx
            .recv_timeout(LONG_LOCK_WAIT)
            .expect("o holder não chegou à seção crítica");
        (release_tx, handle)
    }

    #[test]
    fn reset_exclusive_does_not_stay_stuck_behind_a_busy_lock() {
        // Caracterização, pelo caminho que o comando usa (`reset_exclusive`): é a
        // regressão que o AL20 existe para impedir (a saída do gate presa atrás de
        // uma leitura parada). O delete forçado é imediato.
        let (sb, blob, marker) =
            enabled_with_forced_delete("reset-cmd-busy", KeyringDelete::Removed);
        let (release, holder) = hold_app_lock();
        let (service, blob_t, marker_t) = (sb.service.clone(), blob.clone(), marker.clone());
        let (tx, rx) = mpsc::channel();
        let b = std::thread::spawn(move || {
            let started = Instant::now();
            let mut held_inside = None;
            let out = reset_exclusive(&service, &blob_t, &marker_t, TEST_TIMEOUT, || {
                held_inside = Some(held_by_this_thread());
            });
            let _ = tx.send((out, held_inside, started.elapsed()));
        });
        let got = rx.recv_timeout(Duration::from_secs(10));
        // Solta o holder antes de qualquer asserção que possa falhar.
        drop(release);
        holder.join().unwrap();
        b.join().unwrap();

        let (out, held_inside, elapsed) =
            got.expect("o reset não voltou em 10 s: ficou preso atrás do lock");
        let mut errados: Vec<String> = Vec::new();
        if out != Ok(true) {
            errados.push(format!("devolveu {out:?}, esperava Ok(true)"));
        }
        if held_inside != Some(false) {
            errados.push(format!("segurava o lock dentro do reset: {held_inside:?}"));
        }
        if elapsed < TEST_TIMEOUT {
            errados.push(format!("voltou em {elapsed:?}, antes do prazo do lock"));
        }
        assert!(errados.is_empty(), "{errados:#?}");
    }

    #[test]
    fn reset_with_the_lock_free_still_gives_up_on_a_blocked_delete_within_its_timeout() {
        // Caracterização: o ramo COM lock também usa o `delete_timeout` recebido.
        // Distingue 200 ms de 10 s sem depender de relógio apertado: uma thread
        // auxiliar solta o portão 2 s DEPOIS de o delete começar (a contagem parte
        // do início do delete, então a espera do lock global não conta). Com o
        // teto de 200 ms o reset estoura com o delete ainda parado (`Ok(true)`);
        // com o teto de produção (10 s) o delete termina aos 2 s com `Removed` e o
        // reset devolveria `Ok(false)`.
        let (sb, blob, marker) =
            enabled_with_forced_delete("reset-free-blocked", KeyringDelete::Removed);
        let gate = block_delete(&sb.service, KeyringDelete::Removed);
        let service_h = sb.service.clone();
        let helper = std::thread::spawn(move || {
            // Espera o delete começar (até 60 s, só para não pendurar se ele nunca
            // começar); só então conta os 2 s e solta o portão.
            let deadline = Instant::now() + LONG_LOCK_WAIT;
            while delete_in_flight_count(&service_h) != 1 && Instant::now() < deadline {
                std::thread::sleep(Duration::from_millis(5));
            }
            std::thread::sleep(Duration::from_secs(2));
            drop(gate);
        });
        let (service, blob_t, marker_t) = (sb.service.clone(), blob.clone(), marker.clone());
        let (tx, rx) = mpsc::channel();
        let b = std::thread::spawn(move || {
            let started = Instant::now();
            let mut held_inside = None;
            let out = reset_exclusive_within(
                &service,
                &blob_t,
                &marker_t,
                LONG_LOCK_WAIT,
                TEST_TIMEOUT,
                || {
                    held_inside = Some(held_by_this_thread());
                },
            );
            let _ = tx.send((out, held_inside, started.elapsed()));
        });
        // Limite largo (30 s), só proteção contra pendurar: o reset também espera o
        // lock GLOBAL, que testes PBKDF2 seguram por vários segundos. A prova é o
        // `Ok(true)` abaixo, não o relógio.
        let got = rx.recv_timeout(Duration::from_secs(30));
        let files_gone = (!blob.exists(), !marker.exists());
        // O auxiliar solta o portão (2 s depois de o delete começar) mesmo se
        // `got` falhou: espera por ele antes de qualquer asserção que possa falhar.
        helper.join().unwrap();
        b.join().unwrap();

        let (out, held_inside, elapsed) =
            got.expect("o reset não voltou em 30 s: o delete travado o prendeu");
        let mut errados: Vec<String> = Vec::new();
        if out != Ok(true) {
            errados.push(format!("devolveu {out:?}, esperava Ok(true)"));
        }
        if held_inside != Some(true) {
            errados.push(format!("não foi o ramo com lock: {held_inside:?}"));
        }
        if elapsed < TEST_TIMEOUT {
            errados.push(format!("voltou em {elapsed:?}, antes do teto do delete"));
        }
        if files_gone != (true, true) {
            errados.push(format!(
                "arquivos apagados (blob, marcador) com o delete ainda parado: {files_gone:?}"
            ));
        }
        assert!(errados.is_empty(), "{errados:#?}");
    }

    #[test]
    fn reset_without_the_lock_reports_a_failed_cleanup_as_an_error() {
        // Caracterização: o ramo sem lock não engole o erro de `clear_files`.
        // Um diretório no lugar do blob: o `remove_file` falha, e o marcador (que só
        // sai depois do blob) fica.
        let (sb, blob, marker) = lock("reset-busy-clear-fails", KeyringRead::Absent);
        force_delete(&sb.service, KeyringDelete::Removed);
        std::fs::write(&marker, b"").unwrap();
        std::fs::create_dir(&blob).unwrap();
        // O erro esperado vem do próprio `remove_file`, não de um texto de memória.
        let expected = std::fs::remove_file(&blob)
            .map_err(|e| e.to_string())
            .expect_err("premissa: remove_file num diretório falha");
        let (release, holder) = hold_app_lock();
        let (service, blob_t, marker_t) = (sb.service.clone(), blob.clone(), marker.clone());
        let (tx, rx) = mpsc::channel();
        let b = std::thread::spawn(move || {
            let mut held_inside = None;
            let out = reset_exclusive_within(
                &service,
                &blob_t,
                &marker_t,
                TEST_TIMEOUT,
                TEST_TIMEOUT,
                || {
                    held_inside = Some(held_by_this_thread());
                },
            );
            let _ = tx.send((out, held_inside));
        });
        let got = rx.recv_timeout(Duration::from_secs(10));
        drop(release);
        holder.join().unwrap();
        b.join().unwrap();

        let (out, held_inside) =
            got.expect("o reset não voltou em 10 s: ficou preso atrás do lock");
        let mut errados: Vec<String> = Vec::new();
        if out != Err(expected.clone()) {
            errados.push(format!("devolveu {out:?}, esperava Err({expected:?})"));
        }
        if held_inside != Some(false) {
            errados.push(format!(
                "premissa: devia ser o ramo sem lock: {held_inside:?}"
            ));
        }
        if !marker.exists() {
            errados.push("o marcador saiu apesar de o blob não sair".to_string());
        }
        if !blob.is_dir() {
            errados.push("o diretório no lugar do blob sumiu".to_string());
        }
        assert!(errados.is_empty(), "{errados:#?}");
    }

    #[test]
    fn the_reset_waits_keep_the_values_the_owner_decided() {
        // Só prende o valor (10 s e 10 s, pior caso 20 s). NÃO prova que o comando
        // `app_lock_reset` passe `RESET_LOCK_WAIT` a `reset_exclusive` (o corpo do
        // comando o CI não exercita), nem que `reset_exclusive` passe
        // `RESET_KEYRING_DELETE_TIMEOUT` ao delete: os testes que o chamam só
        // mostram que o delete tem ALGUM teto, não o valor. A ligação dos valores
        // de produção o CI não exercita.
        assert_eq!(RESET_KEYRING_DELETE_TIMEOUT, Duration::from_secs(10));
        assert_eq!(RESET_LOCK_WAIT, Duration::from_secs(10));
    }

    #[test]
    fn the_delete_in_flight_text_avoids_what_the_ui_maps_to_other_causes() {
        // Nas Configurações o erro do `enable` passa por `describeSystemError`:
        // as palavras abaixo trocariam o texto por "keyring fora" ou "permissão".
        // E os trechos que `deviceKeyError.ts` reconhece não podem aparecer.
        // `DESCRIBE_SYSTEM_ERROR_WORDS` e `ui_fragments` são CÓPIAS dos regex de
        // `systemErrors.ts` e `deviceKeyError.ts`: uma palavra ou um trecho novo lá
        // não é pego por este teste.
        let ui_fragments = [
            "keyring unavailable and no fallback file found",
            "stored in two places that disagree",
            "device key must be 32 bytes",
            "the Arweave wallet could not be read",
            "a wallet in this backup could not be restored",
            "key creation in a file refused",
            "the Arweave wallet in this backup is not a valid key",
        ];
        let mut errados: Vec<String> = words_in(ENABLE_REFUSED_DELETE_IN_FLIGHT)
            .into_iter()
            .map(|palavra| format!("palavra de describeSystemError: {palavra}"))
            .collect();
        errados.extend(
            ui_fragments
                .into_iter()
                .filter(|trecho| ENABLE_REFUSED_DELETE_IN_FLIGHT.contains(trecho))
                .map(|trecho| format!("trecho que a UI reconhece: {trecho}")),
        );
        // E o texto continua dizendo o que faz a recusa passar.
        for parte in ["Responda ou cancele", "reabra o app"] {
            if !ENABLE_REFUSED_DELETE_IN_FLIGHT.contains(parte) {
                errados.push(format!("faltou dizer: {parte}"));
            }
        }
        assert!(errados.is_empty(), "{errados:#?}");
    }

    // ── keyring e arquivo com blobs diferentes (AL12) ───────────────────────

    fn blob_hex(password: &str) -> String {
        hex::encode(create_blob(password).unwrap())
    }

    /// O keyring guarda o blob da senha `keyring_password` e o arquivo, o da
    /// `file_password` (o arquivo é o que um `enable` com o keyring fora gravou).
    /// O marcador existe, como depois de qualquer `enable`.
    fn two_places(
        label: &str,
        keyring_password: &str,
        file_password: &str,
    ) -> (Sandbox, PathBuf, PathBuf) {
        let (sb, blob, marker) = lock(label, KeyringRead::Found(blob_hex(keyring_password)));
        std::fs::write(&blob, blob_hex(file_password)).unwrap();
        std::fs::write(&marker, b"").unwrap();
        (sb, blob, marker)
    }

    #[test]
    fn every_read_refuses_when_the_keyring_and_the_file_hold_different_blobs() {
        let (sb, blob, marker) = two_places("conflict-refuses", "old-password", "new-password");
        let conflict = Err(APP_LOCK_CONFLICT_ERROR.to_string());
        let (s, b, m) = (&sb.service, &blob, &marker);
        // Nenhuma das duas senhas pode abrir o app, nem o `enable` passar por cima.
        let errados: Vec<String> = [
            ("is_enabled", is_enabled_at(s, b, m).map(|_| ())),
            (
                "verify(old)",
                verify_at(s, b, m, "old-password").map(|_| ()),
            ),
            (
                "verify(new)",
                verify_at(s, b, m, "new-password").map(|_| ()),
            ),
            ("enable", enable_at(s, b, m, "another")),
        ]
        .into_iter()
        .filter(|(_, got)| *got != conflict)
        .map(|(nome, got)| format!("{nome}: veio {got:?}"))
        .collect();
        assert!(errados.is_empty(), "{errados:#?}");
    }

    #[test]
    fn the_conflict_text_is_not_the_keyring_unavailable_text_the_ui_matches() {
        assert!(!APP_LOCK_CONFLICT_ERROR.contains("keyring unavailable and no fallback file found"));
        assert_ne!(APP_LOCK_CONFLICT_ERROR, KEYRING_UNAVAILABLE_ERROR);
    }

    #[test]
    fn the_conflict_text_avoids_the_words_describe_system_error_maps_to_other_causes() {
        // `describeSystemError` (systemErrors.ts) troca o texto inteiro por um
        // diagnóstico de keyring fora ou de permissão quando acha uma destas
        // palavras: nas Configurações o conflito apareceria como "o keyring não
        // está disponível", que é falso.
        assert_eq!(words_in(APP_LOCK_CONFLICT_ERROR), Vec::<&str>::new());
        // E o texto continua dizendo a saída: o reset mora no gate.
        assert!(APP_LOCK_CONFLICT_ERROR.contains("Forgot your password?"));
    }

    /// As palavras que `describeSystemError` (systemErrors.ts) troca por um
    /// diagnóstico de keyring fora ou de permissão. A lista copia o regex de lá.
    const DESCRIBE_SYSTEM_ERROR_WORDS: [&str; 11] = [
        "permission denied",
        "os error 13",
        "eacces",
        "secretservice",
        "secret service",
        "org.freedesktop",
        "kwallet",
        "keyring",
        "dbus",
        "platform secure storage",
        "nostorageaccess",
    ];

    fn words_in(text: &str) -> Vec<&'static str> {
        let text = text.to_lowercase();
        DESCRIBE_SYSTEM_ERROR_WORDS
            .into_iter()
            .filter(|palavra| text.contains(palavra))
            .collect()
    }

    #[test]
    fn the_conflict_text_keeps_the_fragment_the_ui_matches() {
        // O TS (AL15, PR #355) passa a reconhecer o conflito, e só ele, por este
        // trecho; mudar o trecho exige mudar lá e este teste. Quebrá-lo entre as
        // linhas com `\` da constante também o quebra, em silêncio.
        assert!(APP_LOCK_CONFLICT_ERROR.contains("stored in two places that disagree"));
    }

    #[test]
    fn the_same_blob_in_the_keyring_and_the_file_is_not_a_conflict() {
        // A sobra do fallback com o mesmo valor (o keyring voltou e o arquivo
        // ainda não foi limpo) continua abrindo normal, com a senha certa. O blob
        // é calculado uma vez: cada `create_blob` usa sal e nonce novos, e dois
        // blobs da mesma senha já são diferentes.
        let same = blob_hex("hunter2");
        let (sb, blob, marker) = lock("conflict-same", KeyringRead::Found(same.clone()));
        std::fs::write(&blob, &same).unwrap();
        std::fs::write(&marker, b"").unwrap();
        assert_eq!(is_enabled_at(&sb.service, &blob, &marker), Ok(true));
        assert_eq!(verify_at(&sb.service, &blob, &marker, "hunter2"), Ok(true));
        assert_eq!(verify_at(&sb.service, &blob, &marker, "wrong"), Ok(false));
    }

    #[test]
    fn whitespace_around_the_blobs_and_an_empty_file_are_not_a_conflict() {
        // (valor do keyring, conteúdo do arquivo): o mesmo blob com espaço ou
        // quebra de linha em volta, e um arquivo vazio ou só de espaço. Usa
        // `is_enabled_at` (a decisão do conflito mora em `lock_state_at`): o
        // `verify_at` ainda decodifica o valor do keyring sem `trim`, o que é
        // anterior ao AL12 e não faz parte desta prova.
        let hex = blob_hex("hunter2");
        let casos = [
            (
                "arquivo com quebra de linha",
                hex.clone(),
                format!("{hex}\n"),
            ),
            (
                "keyring com quebra de linha",
                format!("{hex}\n"),
                hex.clone(),
            ),
            ("arquivo vazio", hex.clone(), String::new()),
            ("arquivo só de espaço", hex.clone(), "  \n".to_string()),
        ];
        // Uma fixture nova por volta: nada herdado da anterior.
        let errados: Vec<String> = casos
            .into_iter()
            .enumerate()
            .filter_map(|(i, (nome, keyring, file))| {
                let (sb, blob, marker) =
                    lock(&format!("conflict-ws-{i}"), KeyringRead::Found(keyring));
                std::fs::write(&blob, file).unwrap();
                std::fs::write(&marker, b"").unwrap();
                let got = is_enabled_at(&sb.service, &blob, &marker);
                (got != Ok(true)).then(|| format!("{nome}: veio {got:?}"))
            })
            .collect();
        assert!(errados.is_empty(), "{errados:#?}");
    }

    #[test]
    fn a_blank_keyring_entry_falls_back_to_the_file_without_a_conflict() {
        let (sb, blob, marker) = lock("conflict-blank", KeyringRead::Found("  ".to_string()));
        std::fs::write(&blob, blob_hex("hunter2")).unwrap();
        std::fs::write(&marker, b"").unwrap();
        assert_eq!(verify_at(&sb.service, &blob, &marker, "hunter2"), Ok(true));
    }

    #[test]
    fn an_unreadable_fallback_file_does_not_hide_the_keyring_blob() {
        // Um diretório no lugar do arquivo: não dá para lê-lo, e o blob do
        // keyring (que vence a leitura) continua valendo como antes do AL12.
        let (sb, blob, marker) = lock(
            "conflict-unreadable",
            KeyringRead::Found(blob_hex("hunter2")),
        );
        std::fs::create_dir(&blob).unwrap();
        std::fs::write(&marker, b"").unwrap();
        assert_eq!(verify_at(&sb.service, &blob, &marker, "hunter2"), Ok(true));
    }

    #[test]
    fn reset_works_during_a_conflict_and_removes_the_file_and_the_marker() {
        // É a saída do gate: o reset não passa pela leitura que recusa.
        let (sb, blob, marker) = two_places("conflict-reset", "old-password", "new-password");
        force_delete(&sb.service, KeyringDelete::Removed);
        assert_eq!(reset_at(&sb.service, &blob, &marker), Ok(false));
        assert!(!blob.exists());
        assert!(!marker.exists());
        // O delete real teria apagado a entrada do keyring; o teste força a leitura.
        force(&sb.service, KeyringRead::Absent);
        assert_eq!(is_enabled_at(&sb.service, &blob, &marker), Ok(false));
    }

    // ── o que um valor ruim do keyring ou do arquivo não pode vazar (AL16) ──

    #[test]
    fn debug_of_an_enabled_lock_state_does_not_print_the_blob() {
        // O `assert_eq!` dos testes e qualquer `{:?}` imprimiriam o blob inteiro.
        let blob = "deadbeefcafe0123456789".to_string();
        let casos = [
            ("Enabled", format!("{:?}", LockState::Enabled(blob.clone()))),
            (
                "Ok(Enabled)",
                format!("{:?}", Ok::<_, String>(LockState::Enabled(blob.clone()))),
            ),
        ];
        let errados: Vec<String> = casos
            .into_iter()
            .filter(|(_, texto)| texto.contains("deadbeef") || !texto.contains("redacted"))
            .map(|(nome, texto)| format!("{nome}: veio {texto}"))
            .collect();
        assert!(errados.is_empty(), "{errados:#?}");
    }

    #[test]
    fn debug_of_an_enabled_lock_state_tells_blobs_of_different_lengths_apart() {
        // Com um texto fixo, o `assert_eq!` entre dois blobs diferentes imprimiria
        // os dois lados iguais. O comprimento não vaza conteúdo: o blob cifrado
        // tem estrutura de tamanho fixo (salt + nonce + marcador + tag).
        let mut textos: Vec<String> = Vec::new();
        let mut errados: Vec<String> = Vec::new();
        for (blob, n) in [("deadbeef", 8), ("cafe0123456789abcdef", 20)] {
            let texto = format!("{:?}", LockState::Enabled(blob.to_string()));
            if texto != format!("Enabled(<redacted, {n} chars>)") || texto.contains(blob) {
                errados.push(format!("blob de {n} chars: veio {texto}"));
            }
            textos.push(texto);
        }
        assert!(errados.is_empty(), "{errados:#?}");
        assert_ne!(textos[0], textos[1]);
    }

    #[test]
    fn debug_of_a_disabled_lock_state_is_its_name() {
        assert_eq!(format!("{:?}", LockState::Disabled), "Disabled");
    }

    #[test]
    fn a_stored_value_that_is_not_hex_is_refused_with_a_fixed_text() {
        let good = blob_hex("hunter2");
        // Premissa: o blob bom abre, então o caminho chega ao `hex::decode` e cada
        // caso abaixo difere dele por um defeito só.
        let (sb, blob, marker) = lock("not-hex-good", KeyringRead::Found(good.clone()));
        assert_eq!(verify_at(&sb.service, &blob, &marker, "hunter2"), Ok(true));

        // Letras maiúsculas: o blob é hex minúsculo e o texto fixo não tem nenhuma.
        let mut bad_in_the_middle = good.clone();
        bad_in_the_middle.replace_range(10..11, "Q");
        let mut bad_at_the_end = good.clone();
        bad_at_the_end.replace_range(good.len() - 1.., "Z");
        let odd_length = format!("{good}a");
        let casos = [
            ("caractere ruim no meio", bad_in_the_middle, Some('Q')),
            ("caractere ruim no fim", bad_at_the_end, Some('Z')),
            ("comprimento ímpar", odd_length, None),
        ];
        // Uma fixture nova por volta: nada herdado da anterior.
        let errados: Vec<String> = casos
            .into_iter()
            .enumerate()
            .filter_map(|(i, (nome, valor, ruim))| {
                let (sb, blob, marker) =
                    lock(&format!("not-hex-{i}"), KeyringRead::Found(valor.clone()));
                let got = verify_at(&sb.service, &blob, &marker, "hunter2");
                let vazou = got
                    .as_ref()
                    .err()
                    .is_some_and(|e| e.contains(&valor) || ruim.is_some_and(|c| e.contains(c)));
                (got != Err(APP_LOCK_BLOB_NOT_HEX_ERROR.to_string()) || vazou)
                    .then(|| format!("{nome}: veio {got:?}"))
            })
            .collect();
        assert!(errados.is_empty(), "{errados:#?}");
    }

    #[test]
    fn the_not_hex_text_avoids_the_words_describe_system_error_maps_to_other_causes() {
        // Nas Configurações o erro do `disable` passa por `describeSystemError`.
        assert_eq!(words_in(APP_LOCK_BLOB_NOT_HEX_ERROR), Vec::<&str>::new());
        assert_ne!(APP_LOCK_BLOB_NOT_HEX_ERROR, KEYRING_UNAVAILABLE_ERROR);
        assert_ne!(APP_LOCK_BLOB_NOT_HEX_ERROR, APP_LOCK_CONFLICT_ERROR);
    }

    #[test]
    fn the_not_hex_text_says_the_way_out_with_the_real_gate_label() {
        // Quem vê este erro nas Configurações (`disable`) precisa de uma saída: o
        // reset mora no gate. O rótulo é lido do locale en, não escrito de cabeça.
        let locale: serde_json::Value =
            serde_json::from_str(include_str!("../../src/i18n/locales/en/appLockGate.json"))
                .unwrap();
        let label = locale["forgotPassword"].as_str().unwrap();
        assert_eq!(label, "Forgot your password?");
        assert!(
            APP_LOCK_BLOB_NOT_HEX_ERROR.contains(label),
            "{APP_LOCK_BLOB_NOT_HEX_ERROR}"
        );
    }

    #[test]
    fn the_not_hex_text_is_not_matched_as_the_conflict_or_the_keyring_down() {
        // A UI reconhece o conflito (AL15) e o keyring fora por trechos; o texto de
        // hex ruim, com a mesma saída do conflito, não pode casar nenhum.
        let errados: Vec<&str> = [
            "stored in two places that disagree",
            "keyring unavailable and no fallback file found",
        ]
        .into_iter()
        .filter(|trecho| APP_LOCK_BLOB_NOT_HEX_ERROR.contains(trecho))
        .collect();
        assert!(errados.is_empty(), "{errados:?}");
    }
}
