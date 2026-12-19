use std::collections::HashSet;
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::single_slot_channel::{self, SingleSlotChannel};
use crate::vault;

/// Tempo que um POST /truthid/v1/vault-edit fica pendurado esperando o
/// usuário aprovar/rejeitar antes de devolver 408 — mesmo valor de
/// `pin::PIN_REQUEST_TIMEOUT`. Diferente do `/pin`, aqui **todo** pedido
/// estaciona (sem cota/caminho rápido) — cada proposta de credencial nova
/// pede aprovação individual, mesma decisão já tomada no `/pin` cross-device
/// do Mobile (`pin_approval_screen.dart`: "sem sistema de cota/autorização
/// persistente... cada pedido cross-device pede aprovação individual").
pub const VAULT_EDIT_REQUEST_TIMEOUT: Duration = Duration::from_secs(300);

// ---------------------------------------------------------------------------
// Tipos do protocolo HTTP
// ---------------------------------------------------------------------------

/// Espelho de `vault::Passkey` — campo a campo, mesmo formato JSON (`rename_all`
/// não entra aqui, os dois usam snake_case cru, igual o resto do vault).
#[derive(Deserialize, Serialize, Clone, Debug)]
pub struct PasskeyProposal {
    pub rp_id: String,
    pub credential_id_b64: String,
    pub user_handle_b64: String,
    pub private_key_hex: String,
    pub sign_count: u32,
    pub created_at: u64,
}

/// Corpo do POST — uma proposta de `VaultEntry` ainda sem `id` (o Device
/// decide o id na hora do merge, via `vault::Vault::upsert`). Sem
/// `app_name`: ao contrário do `/pin` (app terceiro qualquer), este canal só
/// é falado pela própria extensão TruthID, então não há "quem está pedindo"
/// pra mostrar na aprovação — só "o que está sendo proposto".
///
/// `pub_key` identifica o device que originou a proposta (endereço do
/// desktop local ou do mobile no caminho cross-device). Opcional: na rota
/// desktop loopback (localhost), pode vir `None` — o próprio Desktop é
/// controller, sempre tem permissão de escrita.
#[derive(Deserialize, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct VaultEditRequestBody {
    #[serde(default)]
    pub site: String,
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub notes: String,
    #[serde(default)]
    pub passkey: Option<PasskeyProposal>,
    #[serde(default)]
    pub pub_key: Option<String>,
    /// Preenchido só quando a proposta edita uma `VaultEntry` já existente
    /// (originada do formulário "Edit" da própria popup da extensão, não da
    /// captura de formulário/passkey). `vault::Vault::upsert` já é keyed por
    /// id — passar esse valor adiante em vez de `""` é o suficiente pra
    /// atualizar em vez de sempre criar (ver `handleApprove` no
    /// `VaultEditApprovalModal.tsx`).
    #[serde(default)]
    pub target_entry_id: Option<String>,
}

/// O que vai pro evento Tauri e pro comando get_pending_vault_edit_request.
/// Ao contrário de `pin::PinApprovalPayload` (conteúdo opaco, o TruthID nunca
/// precisa inspecionar o blob cifrado), aqui o payload inteiro É o que a UI
/// precisa mostrar (site/username/senha mascarada/badge de passkey) — nunca
/// sai do processo, é só IPC interno do Tauri.
///
/// `entries` — sync em lote (P29): uma sessão de aprovação cobre 1+
/// credenciais propostas juntas pela extensão (1 QR/POST, 1 review, 1
/// publish no fim) em vez de uma por sessão. `pub_key` fica no nível do lote
/// (não por entrada) — todas as entradas de uma mesma sessão vêm sempre do
/// mesmo device requisitante.
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct VaultEditApprovalPayload {
    pub id: String,
    pub entries: Vec<VaultEditRequestBody>,
    pub expires_at_ms: i64,
    pub pub_key: Option<String>,
}

single_slot_channel::impl_payload_id!(VaultEditApprovalPayload);

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase", tag = "outcome")]
pub enum VaultEditDecision {
    Approved,
    Rejected,
}

pub enum VaultEditOutcome {
    Approved { id: String },
    Rejected,
    TimedOut,
    Busy,
    Invalid(String),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultEditResponse {
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl VaultEditOutcome {
    pub fn into_response(self) -> (axum::http::StatusCode, VaultEditResponse) {
        use axum::http::StatusCode;
        match self {
            VaultEditOutcome::Approved { id } => (
                StatusCode::OK,
                VaultEditResponse {
                    status: "approved",
                    id: Some(id),
                    error: None,
                },
            ),
            VaultEditOutcome::Rejected => (
                StatusCode::FORBIDDEN,
                VaultEditResponse {
                    status: "rejected",
                    id: None,
                    error: None,
                },
            ),
            VaultEditOutcome::TimedOut => (
                StatusCode::REQUEST_TIMEOUT,
                VaultEditResponse {
                    status: "timeout",
                    id: None,
                    error: None,
                },
            ),
            VaultEditOutcome::Busy => (
                StatusCode::CONFLICT,
                VaultEditResponse {
                    status: "busy",
                    id: None,
                    error: Some("another vault edit request is already pending".to_string()),
                },
            ),
            VaultEditOutcome::Invalid(error) => (
                StatusCode::BAD_REQUEST,
                VaultEditResponse {
                    status: "invalid",
                    id: None,
                    error: Some(error),
                },
            ),
        }
    }
}

// ---------------------------------------------------------------------------
// Núcleo do protocolo
// ---------------------------------------------------------------------------

/// Tipo público do slot — determinado por SingleSlotChannel.
pub type VaultEditState = SingleSlotChannel<VaultEditApprovalPayload, VaultEditDecision>;

/// Núcleo do protocolo — sem dependência de tauri::AppHandle, mesmo espírito
/// de pin::handle_incoming. Ao contrário do `/pin`, a resposta HTTP **não
/// espera o merge nem a publicação** — só confirma que o usuário aprovou; o
/// merge no vault local + pin no IPFS + assinatura da UserOperation rodam
/// depois, no clique do modal de aprovação (fora deste módulo, porque
/// dependem do fluxo de bundler que só existe em TS).
pub async fn handle_incoming(
    state: &VaultEditState,
    body: Vec<VaultEditRequestBody>,
    notify: impl FnOnce(&VaultEditApprovalPayload),
) -> VaultEditOutcome {
    handle_incoming_with_timeout(
        state,
        body,
        notify,
        VAULT_EDIT_REQUEST_TIMEOUT,
        real_known_ids,
    )
    .await
}

/// Ids das entradas do cofre local, lidos de verdade (`$HOME/.truthid`).
fn real_known_ids() -> Result<HashSet<String>, String> {
    Ok(vault::load()?.entries.into_iter().map(|e| e.id).collect())
}

/// Alvo de edição de uma proposta: ausente e `""` são criação (como no modal
/// e na extensão); a comparação é exata, sem trim nem caixa.
fn target_of(entry: &VaultEditRequestBody) -> Option<&str> {
    entry.target_entry_id.as_deref().filter(|t| !t.is_empty())
}

/// Recusa o lote cujo alvo se repete (`duplicate target entry in batch`).
/// Não lê o cofre: roda antes de qualquer I/O. Os textos não citam o id.
fn check_repeated_target(body: &[VaultEditRequestBody]) -> Result<(), String> {
    let mut prev: Option<&str> = None;
    for target in body.iter().filter_map(target_of) {
        if prev == Some(target) {
            return Err("duplicate target entry in batch".to_string());
        }
        prev = Some(target);
    }
    Ok(())
}

/// Recusa o lote cujo alvo se repete ou aponta uma entrada que não existe
/// (`target entry not found in vault`). O repetido vence o inexistente. No
/// handler o repetido já saiu antes (`check_repeated_target`); a chamada aqui
/// mantém o contrato desta função verificável sozinha.
fn check_targets(body: &[VaultEditRequestBody], known_ids: &HashSet<String>) -> Result<(), String> {
    check_repeated_target(body)?;
    if body
        .iter()
        .filter_map(target_of)
        .any(|target| !known_ids.contains(target))
    {
        return Err("target entry not found in vault".to_string());
    }
    Ok(())
}

async fn handle_incoming_with_timeout(
    state: &VaultEditState,
    body: Vec<VaultEditRequestBody>,
    notify: impl FnOnce(&VaultEditApprovalPayload),
    timeout: Duration,
    load_known_ids: impl FnOnce() -> Result<HashSet<String>, String>,
) -> VaultEditOutcome {
    if body.is_empty() {
        return VaultEditOutcome::Invalid(
            "at least one credential proposal is required".to_string(),
        );
    }
    for entry in &body {
        if entry.site.trim().is_empty() {
            return VaultEditOutcome::Invalid("site is required".to_string());
        }
        if entry.password.trim().is_empty() && entry.passkey.is_none() {
            return VaultEditOutcome::Invalid(
                "at least one of password or passkey is required".to_string(),
            );
        }
    }

    // P121: alvo de edição repetido é recusado antes de estacionar (só
    // depende do próprio pedido, não lê o cofre, não revela nada dele).
    if let Err(text) = check_repeated_target(&body) {
        return VaultEditOutcome::Invalid(text);
    }

    // Se algum entry identifica um dispositivo (pub_key), verifica permissão
    // de escrita (canWriteVault) contra o vault local antes de estacionar —
    // mesma checagem de antes, agora repetida por entrada (uma sessão em
    // lote sempre vem do mesmo device requisitante, mas cada entrada carrega
    // seu próprio campo desde o formato de antes do P29).
    for entry in &body {
        if let Some(ref pub_key) = entry.pub_key {
            let v = match vault::load() {
                Ok(v) => v,
                Err(e) => {
                    return VaultEditOutcome::Invalid(format!("vault permission check failed: {e}"))
                }
            };
            let perm = v.device_permissions.iter().find(|p| &p.pub_key == pub_key);
            match perm {
                None => {
                    return VaultEditOutcome::Invalid(
                        format!("device {pub_key} has no vault permission — ask the identity controller to grant write access"),
                    );
                }
                Some(p) if !p.can_write => {
                    return VaultEditOutcome::Invalid(
                        "device does not have write permission for this vault".to_string(),
                    );
                }
                _ => {} // tem permissão de escrita, segue
            }
        }
    }

    // P121: alvo inexistente no cofre local é recusado antes de estacionar,
    // DEPOIS da permissão por `pub_key`: quem declara um device sem permissão
    // recebe o mesmo erro de antes e não descobre se um id existe. Limite: sem
    // `pub_key` a rota é tratada como o próprio Desktop (sem autenticação, CORS
    // aberto) e `target entry not found` revela, a quem chuta um id, que ele
    // não existe; a defesa é o id ter 128 bits aleatórios. Nenhum teste prende
    // essa ordem (o laço de `pub_key` chama `vault::load()` de verdade). Só um lote
    // com alvo (não vazio) lê o cofre. O Desktop confere na chegada; se a
    // entrada sumir entre estacionar e aprovar, o modal grava como antes
    // (o celular confere de novo na aprovação, o Desktop não).
    if body.iter().any(|e| target_of(e).is_some()) {
        let known_ids = match load_known_ids() {
            Ok(ids) => ids,
            Err(e) => return VaultEditOutcome::Invalid(format!("vault read failed: {e}")),
        };
        if let Err(text) = check_targets(&body, &known_ids) {
            return VaultEditOutcome::Invalid(text);
        }
    }

    let (payload, rx) = {
        let pub_key = body.first().and_then(|e| e.pub_key.clone());

        let payload = VaultEditApprovalPayload {
            id: single_slot_channel::random_id(),
            entries: body,
            expires_at_ms: single_slot_channel::now_ms() + timeout.as_millis() as i64,
            pub_key,
        };
        match state.try_park(payload).await {
            Ok(ok) => ok,
            Err(()) => return VaultEditOutcome::Busy,
        }
    };

    notify(&payload);

    match tokio::time::timeout(timeout, rx).await {
        Ok(Ok(VaultEditDecision::Approved)) => VaultEditOutcome::Approved { id: payload.id },
        Ok(Ok(VaultEditDecision::Rejected)) => VaultEditOutcome::Rejected,
        Ok(Err(_)) => {
            VaultEditOutcome::Invalid("frontend disconnected before responding".to_string())
        }
        Err(_) => {
            state.clear().await;
            VaultEditOutcome::TimedOut
        }
    }
}

/// Usado por get_pending_vault_edit_request.
pub async fn current(state: &VaultEditState) -> Option<VaultEditApprovalPayload> {
    state.current().await
}

/// Usado por respond_to_vault_edit_request, depois do usuário aprovar/rejeitar.
pub async fn resolve(
    state: &VaultEditState,
    id: &str,
    decision: VaultEditDecision,
) -> Result<(), String> {
    state.resolve(id, decision).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    fn body(site: &str) -> VaultEditRequestBody {
        VaultEditRequestBody {
            site: site.to_string(),
            url: String::new(),
            username: "user".to_string(),
            password: "hunter2".to_string(),
            notes: String::new(),
            passkey: None,
            pub_key: None,
            target_entry_id: None,
        }
    }

    #[test]
    fn target_entry_id_deserializes_from_camel_case() {
        let json = r#"{"site":"example.com","username":"user","password":"hunter2","targetEntryId":"existing-id"}"#;
        let parsed: VaultEditRequestBody = serde_json::from_str(json).unwrap();
        assert_eq!(parsed.target_entry_id, Some("existing-id".to_string()));
    }

    #[test]
    fn target_entry_id_defaults_to_none_when_absent() {
        let json = r#"{"site":"example.com","username":"user","password":"hunter2"}"#;
        let parsed: VaultEditRequestBody = serde_json::from_str(json).unwrap();
        assert_eq!(parsed.target_entry_id, None);
    }

    async fn wait_for_pending(state: &VaultEditState) -> VaultEditApprovalPayload {
        loop {
            if let Some(payload) = current(state).await {
                return payload;
            }
            tokio::task::yield_now().await;
        }
    }

    #[tokio::test]
    async fn approve_returns_approved_with_id() {
        let state = Arc::new(VaultEditState::default());
        let state_bg = state.clone();
        let handle = tokio::spawn(async move {
            handle_incoming(&state_bg, vec![body("example.com")], |_| {}).await
        });

        let payload = wait_for_pending(&state).await;
        assert_eq!(payload.entries.len(), 1);
        assert_eq!(payload.entries[0].site, "example.com");

        resolve(&state, &payload.id, VaultEditDecision::Approved)
            .await
            .expect("resolve should succeed");

        let outcome = handle.await.expect("task should not panic");
        match outcome {
            VaultEditOutcome::Approved { id } => assert_eq!(id, payload.id),
            _ => panic!("expected Approved"),
        }
    }

    #[tokio::test]
    async fn batches_multiple_proposals_into_one_approval_session() {
        let state = Arc::new(VaultEditState::default());
        let state_bg = state.clone();
        let handle = tokio::spawn(async move {
            handle_incoming(
                &state_bg,
                vec![body("one.com"), body("two.com"), body("three.com")],
                |_| {},
            )
            .await
        });

        let payload = wait_for_pending(&state).await;
        assert_eq!(payload.entries.len(), 3);
        assert_eq!(
            payload
                .entries
                .iter()
                .map(|e| e.site.as_str())
                .collect::<Vec<_>>(),
            vec!["one.com", "two.com", "three.com"],
        );

        resolve(&state, &payload.id, VaultEditDecision::Approved)
            .await
            .expect("resolve should succeed");
        handle.await.expect("task should not panic");
    }

    #[tokio::test]
    async fn reject_returns_rejected() {
        let state = Arc::new(VaultEditState::default());
        let state_bg = state.clone();
        let handle = tokio::spawn(async move {
            handle_incoming(&state_bg, vec![body("example.com")], |_| {}).await
        });

        let payload = wait_for_pending(&state).await;
        resolve(&state, &payload.id, VaultEditDecision::Rejected)
            .await
            .expect("resolve should succeed");

        let outcome = handle.await.expect("task should not panic");
        assert!(matches!(outcome, VaultEditOutcome::Rejected));
    }

    #[tokio::test]
    async fn concurrent_second_pending_request_is_busy() {
        let state = Arc::new(VaultEditState::default());
        let state_bg = state.clone();
        let handle =
            tokio::spawn(
                async move { handle_incoming(&state_bg, vec![body("one.com")], |_| {}).await },
            );

        let payload = wait_for_pending(&state).await;

        let second = handle_incoming(&state, vec![body("two.com")], |_| {}).await;
        assert!(matches!(second, VaultEditOutcome::Busy));

        resolve(&state, &payload.id, VaultEditDecision::Rejected)
            .await
            .expect("resolve should succeed");
        handle.await.expect("task should not panic");
    }

    #[tokio::test]
    async fn empty_batch_never_notifies_and_never_parks() {
        let state = VaultEditState::default();

        let mut notified = false;
        let outcome = handle_incoming(&state, vec![], |_| notified = true).await;
        assert!(matches!(outcome, VaultEditOutcome::Invalid(_)));
        assert!(!notified);
        assert!(current(&state).await.is_none());
    }

    #[tokio::test]
    async fn invalid_body_never_notifies_and_never_parks() {
        let state = VaultEditState::default();

        let mut notified = false;
        let outcome = handle_incoming(&state, vec![body("")], |_| notified = true).await;
        assert!(matches!(outcome, VaultEditOutcome::Invalid(_)));
        assert!(!notified);
        assert!(current(&state).await.is_none());

        let mut no_secret = body("example.com");
        no_secret.password = String::new();
        no_secret.passkey = None;
        let outcome = handle_incoming(&state, vec![no_secret], |_| notified = true).await;
        assert!(matches!(outcome, VaultEditOutcome::Invalid(_)));
        assert!(!notified);
    }

    #[tokio::test]
    async fn one_invalid_entry_in_a_batch_rejects_the_whole_batch() {
        let state = VaultEditState::default();

        let mut notified = false;
        let mut no_secret = body("two.com");
        no_secret.password = String::new();
        no_secret.passkey = None;
        let outcome = handle_incoming(&state, vec![body("one.com"), no_secret], |_| {
            notified = true
        })
        .await;

        assert!(matches!(outcome, VaultEditOutcome::Invalid(_)));
        assert!(!notified);
        assert!(current(&state).await.is_none());
    }

    #[tokio::test]
    async fn passkey_only_body_is_valid_without_password() {
        let state = Arc::new(VaultEditState::default());
        let mut b = body("example.com");
        b.password = String::new();
        b.passkey = Some(PasskeyProposal {
            rp_id: "example.com".to_string(),
            credential_id_b64: "AAAA".to_string(),
            user_handle_b64: "BBBB".to_string(),
            private_key_hex: "00".repeat(32),
            sign_count: 0,
            created_at: 0,
        });

        let state_bg = state.clone();
        let handle = tokio::spawn(async move { handle_incoming(&state_bg, vec![b], |_| {}).await });

        let payload = wait_for_pending(&state).await;
        assert!(payload.entries[0].passkey.is_some());

        resolve(&state, &payload.id, VaultEditDecision::Rejected)
            .await
            .expect("resolve should succeed");
        handle.await.expect("task should not panic");
    }

    #[tokio::test]
    async fn timeout_returns_timed_out_and_clears_pending_state() {
        let state = VaultEditState::default();

        let outcome = handle_incoming_with_timeout(
            &state,
            vec![body("example.com")],
            |_| {},
            Duration::from_millis(50),
            no_vault_read,
        )
        .await;

        assert!(matches!(outcome, VaultEditOutcome::TimedOut));
        assert!(current(&state).await.is_none());
    }

    // --- alvo repetido ou inexistente (P121) -------------------------------

    fn to(id: Option<&str>) -> VaultEditRequestBody {
        let mut b = body("example.com");
        b.target_entry_id = id.map(str::to_string);
        b
    }

    fn known(ids: &[&str]) -> HashSet<String> {
        ids.iter().map(|s| s.to_string()).collect()
    }

    const DUPLICATE: &str = "duplicate target entry in batch";
    const NOT_FOUND: &str = "target entry not found in vault";

    /// Carregador que não pode ser chamado: prova que o cofre não é lido.
    fn no_vault_read() -> Result<HashSet<String>, String> {
        panic!("o cofre não devia ser lido neste cenário");
    }

    #[test]
    fn check_targets_refuses_a_repeated_target() {
        let r = check_targets(&[to(Some("e1")), to(Some("e1"))], &known(&["e1"]));
        assert_eq!(r, Err(DUPLICATE.to_string()));
    }

    #[test]
    fn check_targets_accepts_distinct_known_targets() {
        let r = check_targets(&[to(Some("e1")), to(Some("e2"))], &known(&["e1", "e2"]));
        assert_eq!(r, Ok(()));
    }

    #[test]
    fn check_targets_refuses_an_unknown_target() {
        let r = check_targets(&[to(Some("e1"))], &known(&[]));
        assert_eq!(r, Err(NOT_FOUND.to_string()));
    }

    #[test]
    fn check_targets_lets_creations_coexist_without_reading_known_ids() {
        let batch = [to(None), to(Some("")), to(Some("")), to(None)];
        assert_eq!(check_targets(&batch, &known(&[])), Ok(()));
    }

    #[test]
    fn check_targets_compares_exactly_without_trim_or_case() {
        // `e1`, `E1` e `e1 ` são ids diferentes: no lote e no conjunto conhecido
        // os três coexistem sem repetição e sem "inexistente".
        let ok = check_targets(
            &[to(Some("e1")), to(Some("E1")), to(Some("e1 "))],
            &known(&["e1", "E1", "e1 "]),
        );
        assert_eq!(
            ok,
            Ok(()),
            "alvos que só diferem em caixa/espaço não se repetem"
        );

        let unknown = check_targets(&[to(Some("E1"))], &known(&["e1"]));
        assert_eq!(unknown, Err(NOT_FOUND.to_string()), "E1 não casa com e1");

        let padded = check_targets(&[to(Some("e1 "))], &known(&["e1"]));
        assert_eq!(padded, Err(NOT_FOUND.to_string()), "`e1 ` não casa com e1");
    }

    #[test]
    fn check_targets_treats_a_blank_target_as_a_target_not_a_creation() {
        // Só `""` é criação: `" "` é um alvo (o modal e o celular também o
        // tratam como alvo) e, não existindo, é recusado.
        let r = check_targets(&[to(Some(" "))], &known(&[]));
        assert_eq!(r, Err(NOT_FOUND.to_string()));
    }

    #[test]
    fn check_targets_refuses_a_batch_with_one_known_and_one_unknown_target() {
        let r = check_targets(&[to(Some("e1")), to(Some("e2"))], &known(&["e1"]));
        assert_eq!(r, Err(NOT_FOUND.to_string()));
    }

    #[test]
    fn check_targets_refuses_a_non_adjacent_repeated_target() {
        let batch = [to(Some("e1")), to(Some("e2")), to(Some("e1"))];
        assert_eq!(
            check_targets(&batch, &known(&["e1", "e2"])),
            Err(DUPLICATE.to_string())
        );
    }

    #[test]
    fn check_targets_reports_the_repeat_before_the_unknown() {
        let r = check_targets(&[to(Some("x")), to(Some("x"))], &known(&[]));
        assert_eq!(r, Err(DUPLICATE.to_string()));
    }

    async fn run_with(
        state: &VaultEditState,
        batch: Vec<VaultEditRequestBody>,
        loader: impl FnOnce() -> Result<HashSet<String>, String>,
        notified: &mut bool,
    ) -> VaultEditOutcome {
        handle_incoming_with_timeout(
            state,
            batch,
            |_| *notified = true,
            Duration::from_millis(50),
            loader,
        )
        .await
    }

    fn invalid_text(outcome: VaultEditOutcome) -> String {
        match outcome {
            VaultEditOutcome::Invalid(text) => text,
            _ => panic!("expected Invalid"),
        }
    }

    #[tokio::test]
    async fn a_repeated_target_is_refused_before_reading_the_vault() {
        let state = VaultEditState::default();
        let mut notified = false;
        let outcome = run_with(
            &state,
            vec![to(Some("e1")), to(Some("e1"))],
            no_vault_read,
            &mut notified,
        )
        .await;

        assert_eq!(invalid_text(outcome), DUPLICATE);
        assert!(!notified);
        assert!(current(&state).await.is_none());
    }

    #[tokio::test]
    async fn a_batch_of_creations_never_reads_the_vault() {
        let state = VaultEditState::default();
        let mut notified = false;
        let outcome = run_with(
            &state,
            vec![to(None), to(Some(""))],
            no_vault_read,
            &mut notified,
        )
        .await;

        // Sem aprovação o pedido expira (50 ms): chegou a estacionar e notificar.
        assert!(matches!(outcome, VaultEditOutcome::TimedOut));
        assert!(notified);
    }

    #[tokio::test]
    async fn an_unknown_target_is_refused_and_never_parks() {
        let state = VaultEditState::default();
        let mut notified = false;
        let outcome = run_with(
            &state,
            vec![to(Some("e1"))],
            || Ok(known(&[])),
            &mut notified,
        )
        .await;

        assert_eq!(invalid_text(outcome), NOT_FOUND);
        assert!(!notified);
        assert!(current(&state).await.is_none());
    }

    #[tokio::test]
    async fn a_creation_next_to_an_unknown_target_is_still_refused() {
        // Lote misto: a criação não pode esconder o alvo inexistente.
        let state = VaultEditState::default();
        let mut notified = false;
        let outcome = run_with(
            &state,
            vec![to(None), to(Some("x"))],
            || Ok(known(&[])),
            &mut notified,
        )
        .await;

        assert_eq!(invalid_text(outcome), NOT_FOUND);
        assert!(!notified);
        assert!(current(&state).await.is_none());
    }

    #[tokio::test]
    async fn a_known_target_parks_for_approval() {
        let state = VaultEditState::default();
        let mut notified = false;
        let outcome = run_with(
            &state,
            vec![to(Some("e1"))],
            || Ok(known(&["e1"])),
            &mut notified,
        )
        .await;

        assert!(matches!(outcome, VaultEditOutcome::TimedOut));
        assert!(notified);
    }

    #[tokio::test]
    async fn a_vault_read_error_is_refused_with_its_cause_and_never_parks() {
        let state = VaultEditState::default();
        let mut notified = false;
        let outcome = run_with(
            &state,
            vec![to(Some("e1"))],
            || Err("boom".to_string()),
            &mut notified,
        )
        .await;

        assert_eq!(invalid_text(outcome), "vault read failed: boom");
        assert!(!notified);
        assert!(current(&state).await.is_none());
    }
}
