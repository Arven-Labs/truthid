//! Núcleo de um cliente Arweave standalone (Etapa 1 da migração de storage,
//! ver `project/ROADMAP.md`) — gera/importa wallet, monta e assina
//! transações formato 2, submete e lê de volta contra qualquer node/gateway
//! Arweave via HTTP direto (sem bundler/serviço terceiro, ver decisão de
//! arquitetura no plano da Etapa 1). Etapa 2: `publish_manifest`/
//! `publish_vault_entry` integram o Vault por-entrada (`vault_publish` em
//! `lib.rs`) — o CID publicado no `VaultRegistry` aponta pra um manifesto
//! pequeno, cada entrada vira um blob próprio. Documentos anexados também
//! publicam aqui via `publish_document` — o upload em chunks
//! (`submit_chunk`, `POST /chunk`) cobre conteúdo de qualquer tamanho, não
//! só entradas pequenas.

mod checkpoint;
mod deep_hash;
mod merkle;
mod transaction;
mod wallet;

use serde::{Deserialize, Serialize};
use transaction::ArweaveTransaction;
use wallet::ArweaveJwk;

pub(crate) const ARWEAVE_DEFAULT_NODE: &str = "https://arweave.net";

#[derive(Serialize)]
pub struct TxStatus {
    pub confirmed: bool,
    pub block_height: Option<u64>,
    pub number_of_confirmations: Option<u64>,
}

/// Resumo de uma transação da wallet, devolvido por `arweave_wallet_transactions`
/// (histórico — Etapa do dashboard único, P67). `block_height`/`block_timestamp`
/// ficam `None` pra tx ainda não minerada (o GraphQL devolve `block: null`).
#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct ArweaveTxSummary {
    pub id: String,
    pub block_height: Option<u64>,
    pub block_timestamp: Option<u64>,
    pub fee_ar: String,
    pub quantity_ar: String,
    pub recipient: Option<String>,
    pub app_name: Option<String>,
    pub content_type: Option<String>,
}

#[derive(Deserialize)]
struct GraphQlEnvelope {
    data: Option<GraphQlData>,
}

#[derive(Deserialize)]
struct GraphQlData {
    transactions: GraphQlTransactions,
}

#[derive(Deserialize)]
struct GraphQlTransactions {
    edges: Vec<GraphQlEdge>,
}

#[derive(Deserialize)]
struct GraphQlEdge {
    node: GraphQlNode,
}

#[derive(Deserialize)]
struct GraphQlNode {
    id: String,
    tags: Vec<GraphQlTag>,
    block: Option<GraphQlBlock>,
    fee: GraphQlAmount,
    quantity: GraphQlAmount,
    recipient: Option<String>,
}

#[derive(Deserialize)]
struct GraphQlTag {
    name: String,
    value: String,
}

#[derive(Deserialize)]
struct GraphQlBlock {
    height: Option<u64>,
    timestamp: Option<u64>,
}

#[derive(Deserialize)]
struct GraphQlAmount {
    ar: String,
}

impl From<GraphQlNode> for ArweaveTxSummary {
    fn from(node: GraphQlNode) -> Self {
        let find_tag = |name: &str| {
            node.tags
                .iter()
                .find(|t| t.name == name)
                .map(|t| t.value.clone())
        };
        ArweaveTxSummary {
            app_name: find_tag("App-Name"),
            content_type: find_tag("Content-Type"),
            id: node.id,
            block_height: node.block.as_ref().and_then(|b| b.height),
            block_timestamp: node.block.as_ref().and_then(|b| b.timestamp),
            fee_ar: node.fee.ar,
            quantity_ar: node.quantity.ar,
            recipient: node.recipient.filter(|r| !r.is_empty()),
        }
    }
}

/// Mesmo timeout que `ipfs::fetch_from_gateway` usa pro mesmo motivo — sem
/// isso, um node/gateway Arweave sem resposta trava qualquer comando
/// `arweave_*` indefinidamente, sem forma de a UI se recuperar.
const HTTP_TIMEOUT_SECS: u64 = 15;

fn http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(HTTP_TIMEOUT_SECS))
        .build()
        .expect("configuração estática de client HTTP nunca falha")
}

/// `GET /price/{bytes}` — reward estimado em winston pra publicar `bytes`.
pub(crate) async fn get_price(
    client: &reqwest::Client,
    node_url: &str,
    bytes: usize,
) -> Result<String, String> {
    let url = format!("{}/price/{}", node_url.trim_end_matches('/'), bytes);
    let res = client.get(&url).send().await.map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err(format!("GET /price retornou {}", res.status()));
    }
    res.text().await.map_err(|e| e.to_string())
}

/// `GET /tx_anchor` — anchor recente pra usar como `last_tx`, evita replay.
pub(crate) async fn get_tx_anchor(
    client: &reqwest::Client,
    node_url: &str,
) -> Result<String, String> {
    let url = format!("{}/tx_anchor", node_url.trim_end_matches('/'));
    let res = client.get(&url).send().await.map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err(format!("GET /tx_anchor retornou {}", res.status()));
    }
    res.text().await.map_err(|e| e.to_string())
}

/// `POST /tx` — submete a transação assinada, com `data` inline no corpo
/// JSON. Cobre conteúdo que cabe em 1 chunk (256 KiB) — dados maiores
/// exigiriam upload em chunks via `POST /chunk`, fora de escopo desta etapa
/// (ver risco #5 do plano).
pub(crate) async fn submit_transaction(
    client: &reqwest::Client,
    node_url: &str,
    tx: &ArweaveTransaction,
) -> Result<(), String> {
    let url = format!("{}/tx", node_url.trim_end_matches('/'));
    let body = tx.to_wire_json();
    let res = client
        .post(&url)
        .json(&body)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        let status = res.status();
        let text = res.text().await.unwrap_or_default();
        return Err(format!("POST /tx retornou {status}: {text}"));
    }
    Ok(())
}

/// `POST /tx` sem `data` inline (`to_wire_json_no_data`) — usado quando o
/// conteúdo é maior que 1 chunk e será enviado via `POST /chunk` separados.
pub(crate) async fn submit_transaction_no_data(
    client: &reqwest::Client,
    node_url: &str,
    tx: &ArweaveTransaction,
) -> Result<(), String> {
    let url = format!("{}/tx", node_url.trim_end_matches('/'));
    let body = tx.to_wire_json_no_data();
    let res = client
        .post(&url)
        .json(&body)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        let status = res.status();
        let text = res.text().await.unwrap_or_default();
        return Err(format!("POST /tx (sem data inline) retornou {status}: {text}"));
    }
    Ok(())
}

/// `POST /chunk` — submete um chunk de conteúdo + sua prova de inclusão
/// (`data_path`) na árvore de merkle da tx. `offset`/`data_size` sempre como
/// string JSON (nunca número), confirmado contra a doc oficial e
/// `Transaction.getChunk()` de `arweave-js`. Resposta de sucesso é texto
/// puro `"OK"`, não JSON — só lê o corpo no caminho de erro.
pub(crate) async fn submit_chunk(
    client: &reqwest::Client,
    node_url: &str,
    data_root: &str,
    data_size: &str,
    proof: &merkle::Proof,
    chunk_bytes: &[u8],
) -> Result<(), String> {
    let url = format!("{}/chunk", node_url.trim_end_matches('/'));
    let body = serde_json::json!({
        "data_root": data_root,
        "data_size": data_size,
        "data_path": transaction::b64url_encode(&proof.proof),
        "chunk": transaction::b64url_encode(chunk_bytes),
        "offset": proof.offset.to_string(),
    });
    let res = client
        .post(&url)
        .json(&body)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        let status = res.status();
        let text = res.text().await.unwrap_or_default();
        return Err(format!("POST /chunk retornou {status}: {text}"));
    }
    Ok(())
}

/// `GET /tx/{id}/status` — 200 = confirmada (corpo tem `block_height` e
/// `number_of_confirmations`); 202/404 = ainda pendente/não encontrada.
/// Qualquer outro status (5xx, etc.) é um erro real do node, não "ainda
/// pendente" — devolve `Err` em vez de mascarar como `confirmed: false`
/// (achado de `/code-review`: um node fora do ar ficava indistinguível de
/// uma tx genuinamente não minerada ainda).
pub(crate) async fn get_tx_status(
    client: &reqwest::Client,
    node_url: &str,
    tx_id: &str,
) -> Result<TxStatus, String> {
    let url = format!("{}/tx/{}/status", node_url.trim_end_matches('/'), tx_id);
    let res = client.get(&url).send().await.map_err(|e| e.to_string())?;

    match res.status() {
        reqwest::StatusCode::OK => {
            let json: serde_json::Value = res.json().await.map_err(|e| e.to_string())?;
            Ok(TxStatus {
                confirmed: true,
                block_height: json["block_height"].as_u64(),
                number_of_confirmations: json["number_of_confirmations"].as_u64(),
            })
        }
        reqwest::StatusCode::ACCEPTED | reqwest::StatusCode::NOT_FOUND => Ok(TxStatus {
            confirmed: false,
            block_height: None,
            number_of_confirmations: None,
        }),
        other => Err(format!("GET /tx/{{id}}/status retornou {other}")),
    }
}

/// `GET /{id}` — lê o conteúdo bruto publicado numa tx.
pub(crate) async fn fetch_data(
    client: &reqwest::Client,
    node_url: &str,
    tx_id: &str,
) -> Result<Vec<u8>, String> {
    let url = format!("{}/{}", node_url.trim_end_matches('/'), tx_id);
    let res = client.get(&url).send().await.map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err(format!("GET /{{id}} retornou {}", res.status()));
    }
    res.bytes()
        .await
        .map(|b| b.to_vec())
        .map_err(|e| e.to_string())
}

/// A cada quantos chunks confirmados o checkpoint é regravado em disco —
/// salvar em CADA chunk (era o comportamento antigo) significa milhares de
/// `create_dir_all`+`fs::write` num arquivo grande (~4000 chunks pra 1GB),
/// custo real sem benefício proporcional: reenviar até `CHECKPOINT_SAVE_INTERVAL
/// - 1` chunks já aceitos pelo node numa segunda falha é barato (POST /chunk
/// é idempotente pro mesmo conteúdo+prova) comparado ao I/O evitado (achado
/// do `/code-review`, Sessão 195).
const CHECKPOINT_SAVE_INTERVAL: usize = 16;

/// Envia os chunks a partir de `cp.next_chunk_index` (0 numa publicação
/// nova, > 0 ao retomar uma que falhou no meio) — salva o checkpoint a cada
/// `CHECKPOINT_SAVE_INTERVAL` chunks confirmados (e sempre no último), não a
/// cada chunk, pra uma segunda falha retomar perto do ponto certo sem regravar
/// o arquivo de checkpoint a cada requisição.
async fn submit_remaining_chunks(
    client: &reqwest::Client,
    node_url: &str,
    cp: &mut checkpoint::PublishCheckpoint,
    chunks: &[merkle::Chunk],
    proofs: &[merkle::Proof],
    content: &[u8],
    data_root_bytes: &[u8],
) -> Result<(), String> {
    let total = cp.total_chunks;
    for i in cp.next_chunk_index..total {
        let chunk = &chunks[i];
        let proof = &proofs[i];
        // Sanity check local antes de gastar a requisição — ArLocal não
        // valida a prova que o cliente manda, então esse é o único jeito de
        // pegar um bug sutil em `generate_proofs` antes de mainnet (mesmo
        // padrão de `verify_transaction_signature` acima).
        if merkle::validate_path(data_root_bytes, proof.offset as i64, 0, content.len(), &proof.proof)
            .is_none()
        {
            return Err(format!(
                "tx {} publicada, prova de merkle inválida localmente pro chunk {i}/{total} — não enviado (retomável, publique de novo com o mesmo conteúdo)",
                cp.tx_id
            ));
        }

        let bytes = &content[chunk.min_byte_range..chunk.max_byte_range];
        submit_chunk(client, node_url, &cp.data_root, &cp.data_size, proof, bytes)
            .await
            .map_err(|e| {
                format!(
                    "tx {} publicada, chunk {i}/{total} falhou: {e} (retomável, publique de novo com o mesmo conteúdo)",
                    cp.tx_id
                )
            })?;

        cp.next_chunk_index = i + 1;
        if cp.next_chunk_index.is_multiple_of(CHECKPOINT_SAVE_INTERVAL) || cp.next_chunk_index == total {
            checkpoint::save(cp)?;
        }
    }
    Ok(())
}

/// Só chamado quando `chunks.len() > 1` — confere se existe um checkpoint
/// utilizável (mesma wallet/node/conteúdo de uma tentativa anterior que
/// falhou no meio) e, se sim, retoma o envio dos chunks restantes. Devolve
/// `Ok(None)` se não havia checkpoint nenhum (segue como publicação nova);
/// um checkpoint que existe mas não bate é descartado antes de devolver
/// `None`, pelo mesmo motivo.
async fn try_resume(
    client: &reqwest::Client,
    node_url: &str,
    jwk: &ArweaveJwk,
    content: &[u8],
    chunks: &[merkle::Chunk],
    proofs: &[merkle::Proof],
    data_root: &[u8; 32],
) -> Result<Option<String>, String> {
    let content_hash = checkpoint::content_hash_hex(content);
    let Some(mut cp) = checkpoint::load(&content_hash) else {
        return Ok(None);
    };

    let wallet_addr = wallet::wallet_address(jwk)?;
    let recomputed_root = if content.is_empty() {
        String::new()
    } else {
        transaction::b64url_encode(data_root)
    };
    let matches = cp.wallet_address == wallet_addr
        && cp.node_url == node_url
        && cp.total_chunks == chunks.len()
        && recomputed_root == cp.data_root;

    if !matches {
        // Checkpoint existe mas não bate (conteúdo mudou desde a tentativa
        // que falhou, wallet/node diferente, ou contagem de chunks
        // divergente) — descarta e segue como publicação nova.
        checkpoint::clear(&content_hash)?;
        return Ok(None);
    }

    let data_root_bytes = transaction::b64url_decode(&cp.data_root)?;
    submit_remaining_chunks(client, node_url, &mut cp, chunks, proofs, content, &data_root_bytes).await?;
    checkpoint::clear(&content_hash)?;
    Ok(Some(cp.tx_id))
}

/// Orquestrador de ponta a ponta — preço, anchor, monta, assina, submete.
/// Devolve o tx_id. Equivalente ao `pin_vault` de `ipfs.rs`. Publica inline
/// (`POST /tx` com `data`) se o conteúdo cabe em 1 chunk (≤256KiB); caso
/// contrário, submete a tx sem `data` e faz upload em chunks reais via
/// `POST /chunk`, sequencialmente (ver `arlocal_tests` — upload concorrente
/// corrompe a ordem de remontagem no ArLocal, que deriva o offset por ordem
/// de chegada em vez de usar o `offset` que o cliente envia).
///
/// Caminho multi-chunk tem checkpoint/resume (ver `checkpoint.rs`): se uma
/// chamada anterior com o mesmo conteúdo+wallet+node falhou no meio do envio
/// de chunks, retoma a partir do chunk que faltou em vez de assinar/submeter
/// uma tx nova (que desperdiçaria o reward já comprometido pela tx anterior,
/// deixando-a presa on-chain incompleta pra sempre). O caminho single-shot
/// nunca toca o checkpoint — é uma única requisição, atômica o bastante.
pub(crate) async fn publish(
    client: &reqwest::Client,
    node_url: &str,
    jwk: &ArweaveJwk,
    content: &[u8],
    tags: &[(String, String)],
) -> Result<String, String> {
    let (chunks, proofs, data_root) = merkle::chunk_data_for_upload(content);

    if chunks.len() > 1 {
        if let Some(tx_id) =
            try_resume(client, node_url, jwk, content, &chunks, &proofs, &data_root).await?
        {
            return Ok(tx_id);
        }
    }

    let private_key = wallet::jwk_to_private_key(jwk)?;
    let reward = get_price(client, node_url, content.len()).await?;

    // Checagem de saldo antes de qualquer chamada que muta estado (assinar,
    // submeter) — sem isso, uma wallet sem fundos só descobre isso como um
    // "POST /tx retornou 400" cru lá na frente, exatamente o que esta
    // checagem existe pra evitar (ver doc de `get_wallet_balance`).
    let wallet_addr = wallet::wallet_address(jwk)?;
    let balance = get_wallet_balance(client, node_url, &wallet_addr).await?;
    // winston cabe em u128 (o supply total do Arweave é ~6,6e19; u128 vai a ~3,4e38)
    let balance_n: u128 = balance
        .trim()
        .parse()
        .map_err(|_| format!("saldo retornado pelo node não é um inteiro válido: {balance}"))?;
    let reward_n: u128 = reward
        .trim()
        .parse()
        .map_err(|_| format!("reward retornado pelo node não é um inteiro válido: {reward}"))?;
    if balance_n < reward_n {
        return Err(format!("saldo insuficiente: precisa de {reward} winston, tem {balance} winston"));
    }

    let last_tx = get_tx_anchor(client, node_url).await?;

    let mut tx = transaction::build_transaction(content, tags, &reward, &last_tx, &jwk.n);
    transaction::sign_transaction(&mut tx, &private_key)?;

    // Sanity check local antes de gastar uma requisição de rede: garante que
    // a tx não foi corrompida entre assinar e submeter.
    if !transaction::verify_transaction_signature(&tx, &jwk.e)? {
        return Err("assinatura da tx falhou na verificação local antes do submit".to_string());
    }

    if chunks.len() <= 1 {
        submit_transaction(client, node_url, &tx).await?;
        return Ok(tx.id.clone());
    }

    submit_transaction_no_data(client, node_url, &tx).await?;

    let mut cp = checkpoint::PublishCheckpoint {
        wallet_address: wallet::wallet_address(jwk)?,
        content_hash: checkpoint::content_hash_hex(content),
        tx_id: tx.id.clone(),
        data_root: tx.data_root.clone(),
        data_size: tx.data_size.clone(),
        node_url: node_url.to_string(),
        total_chunks: chunks.len(),
        next_chunk_index: 0,
    };
    checkpoint::save(&cp)?;

    let data_root_bytes = transaction::b64url_decode(&tx.data_root)?;
    submit_remaining_chunks(client, node_url, &mut cp, &chunks, &proofs, content, &data_root_bytes).await?;
    checkpoint::clear(&cp.content_hash)?;

    Ok(tx.id.clone())
}

/// `GET /wallet/{address}/balance` — saldo em winston. Usado antes de
/// publicar de verdade pra dar um erro claro de saldo insuficiente em vez de
/// deixar isso aparecer só como um "POST /tx retornou 400" cru lá na frente
/// (ver `arweave_wallet_balance`, comando exposto à UI).
pub(crate) async fn get_wallet_balance(
    client: &reqwest::Client,
    node_url: &str,
    address: &str,
) -> Result<String, String> {
    let url = format!(
        "{}/wallet/{}/balance",
        node_url.trim_end_matches('/'),
        address
    );
    let res = client.get(&url).send().await.map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err(format!("GET /wallet/{{address}}/balance retornou {}", res.status()));
    }
    res.text().await.map_err(|e| e.to_string())
}

const WALLET_TRANSACTIONS_QUERY: &str = r#"
    query($owner: String!, $first: Int!) {
      transactions(owners: [$owner], first: $first) {
        edges {
          node {
            id
            tags { name value }
            block { height timestamp }
            fee { ar }
            quantity { ar }
            recipient
          }
        }
      }
    }
"#;

/// `POST /graphql` — histórico de transações da wallet (comando exposto à UI
/// como `arweave_wallet_transactions`). v1 sem paginação: só a página mais
/// recente (`first` itens). Sem SLA documentado pro GraphQL público do
/// gateway — chamador deve tratar falha como não-bloqueante (erro + retry
/// manual), não retry automático.
pub(crate) async fn fetch_wallet_transactions(
    client: &reqwest::Client,
    node_url: &str,
    address: &str,
    first: u32,
) -> Result<Vec<ArweaveTxSummary>, String> {
    let url = format!("{}/graphql", node_url.trim_end_matches('/'));
    let body = serde_json::json!({
        "query": WALLET_TRANSACTIONS_QUERY,
        "variables": { "owner": address, "first": first },
    });
    let res = client
        .post(&url)
        .json(&body)
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !res.status().is_success() {
        return Err(format!("POST /graphql retornou {}", res.status()));
    }
    let envelope: GraphQlEnvelope = res.json().await.map_err(|e| e.to_string())?;
    let edges = envelope
        .data
        .map(|d| d.transactions.edges)
        .unwrap_or_default();
    Ok(edges.into_iter().map(|e| e.node.into()).collect())
}

/// Núcleo compartilhado de `publish_manifest_with_jwk`/
/// `publish_vault_entry_with_jwk`/`publish_pinned_content_with_jwk` — mesmas
/// tags genéricas, mesmo formato de resultado (`ar://` + `keccak256`). As
/// funções públicas existem separadas (em vez de uma só reexportada) porque
/// representam conceitos diferentes pro chamador e já têm uma divergência
/// futura conhecida: o `/pin` de apps terceiros deve ganhar uma tag de app
/// de origem que o vault não precisa (achado do `/code-review`, Sessão
/// 195 — eram cópias idênticas até aqui).
async fn publish_generic_content_with_jwk(
    client: &reqwest::Client,
    node_url: &str,
    jwk: &ArweaveJwk,
    content: &[u8],
) -> Result<crate::PublishResult, String> {
    let tags = vec![
        ("Content-Type".to_string(), "application/octet-stream".to_string()),
        ("App-Name".to_string(), "TruthID".to_string()),
    ];
    let tx_id = publish(client, node_url, jwk, content, &tags).await?;
    Ok(crate::PublishResult {
        cid: format!("ar://{tx_id}"),
        content_hash: crate::ipfs::keccak256_hex(content),
        providers_ok: vec!["arweave".to_string()],
        providers_failed: vec![],
    })
}

/// Vault por-entrada (manifesto + blob por entrada) — sem tocar o
/// keyring/arquivo local, então é diretamente testável (ex.: contra ArLocal
/// com um JWK gerado na hora, ver `arlocal_tests`). Devolve o mesmo formato
/// de sempre: `cid` prefixado `"ar://"` (ponteiro auto-descritivo — um `cid`
/// sem esse prefixo continua significando "busca no IPFS", sem exigir
/// migração de dado nem mudança no `VaultRegistry`, que só guarda uma
/// string opaca), `content_hash` calculado igual (`keccak256`, independente
/// de backend). `publish_manifest_with_jwk`/`publish_vault_entry_with_jwk`
/// delegam pro mesmo core (`publish_generic_content_with_jwk`) — mantidas
/// como funções nomeadas separadas (não um alias uma da outra) pra poderem
/// divergir de tag no futuro sem afetar quem chama, mesmo precedente de
/// `publish_pinned_content_with_jwk`.
pub(crate) async fn publish_manifest_with_jwk(
    client: &reqwest::Client,
    node_url: &str,
    jwk: &ArweaveJwk,
    content: &[u8],
) -> Result<crate::PublishResult, String> {
    publish_generic_content_with_jwk(client, node_url, jwk, content).await
}

/// Ponto de entrada real do `vault_publish` — carrega a wallet local (erro
/// claro se ausente, sem fallback pro IPFS: corte direto, mesmo padrão já
/// usado na rotação de DEK) e delega pro core acima.
pub(crate) async fn publish_manifest(content: &[u8]) -> Result<crate::PublishResult, String> {
    let json = arweave_wallet_or_missing(
        "nenhuma wallet Arweave configurada — gere ou importe uma antes de publicar o vault",
    )?;
    let jwk = wallet::deserialize_jwk(&json)?;
    publish_manifest_with_jwk(&http_client(), ARWEAVE_DEFAULT_NODE, &jwk, content).await
}

pub(crate) async fn publish_vault_entry_with_jwk(
    client: &reqwest::Client,
    node_url: &str,
    jwk: &ArweaveJwk,
    content: &[u8],
) -> Result<crate::PublishResult, String> {
    publish_generic_content_with_jwk(client, node_url, jwk, content).await
}

pub(crate) async fn publish_vault_entry(content: &[u8]) -> Result<crate::PublishResult, String> {
    let json = arweave_wallet_or_missing(
        "nenhuma wallet Arweave configurada — gere ou importe uma antes de publicar o vault",
    )?;
    let jwk = wallet::deserialize_jwk(&json)?;
    publish_vault_entry_with_jwk(&http_client(), ARWEAVE_DEFAULT_NODE, &jwk, content).await
}

/// Mesmo papel que `publish_manifest_with_jwk`, mas para documentos
/// anexados — carrega `file_name`/`mime_type` reais (`DocumentData` em
/// `vault.rs`) como tags Arweave em vez das tags genéricas do blob
/// principal (facilita indexação externa via GraphQL, sem custo extra).
pub(crate) async fn publish_document_with_jwk(
    client: &reqwest::Client,
    node_url: &str,
    jwk: &ArweaveJwk,
    content: &[u8],
    file_name: &str,
    mime_type: &str,
) -> Result<crate::PublishResult, String> {
    let tags = vec![
        ("Content-Type".to_string(), mime_type.to_string()),
        ("App-Name".to_string(), "TruthID".to_string()),
        ("File-Name".to_string(), file_name.to_string()),
    ];
    let tx_id = publish(client, node_url, jwk, content, &tags).await?;
    Ok(crate::PublishResult {
        cid: format!("ar://{tx_id}"),
        content_hash: crate::ipfs::keccak256_hex(content),
        providers_ok: vec!["arweave".to_string()],
        providers_failed: vec![],
    })
}

/// Ponto de entrada real do `vault_publish` para documentos anexados —
/// mesmo padrão de `publish_manifest` (carrega a wallet local, erro claro
/// se ausente, sem fallback pro IPFS).
pub(crate) async fn publish_document(
    content: &[u8],
    file_name: &str,
    mime_type: &str,
) -> Result<crate::PublishResult, String> {
    let json = arweave_wallet_or_missing(
        "nenhuma wallet Arweave configurada — gere ou importe uma antes de publicar documentos",
    )?;
    let jwk = wallet::deserialize_jwk(&json)?;
    publish_document_with_jwk(&http_client(), ARWEAVE_DEFAULT_NODE, &jwk, content, file_name, mime_type).await
}

/// Mesmo papel que `publish_manifest_with_jwk`, mas para o conteúdo
/// arbitrário que apps terceiros enviam via `/truthid/v1/pin` — mesmas tags
/// genéricas do manifesto (sem tag de app de origem por ora).
pub(crate) async fn publish_pinned_content_with_jwk(
    client: &reqwest::Client,
    node_url: &str,
    jwk: &ArweaveJwk,
    content: &[u8],
) -> Result<crate::PublishResult, String> {
    publish_generic_content_with_jwk(client, node_url, jwk, content).await
}

/// Ponto de entrada real do canal `/truthid/v1/pin` (apps terceiros) —
/// mesmo padrão de `publish_manifest`/`publish_document` (carrega a
/// wallet local, erro claro se ausente, sem fallback pro IPFS: corte
/// direto).
pub(crate) async fn publish_pinned_content(content: &[u8]) -> Result<crate::PublishResult, String> {
    let json = arweave_wallet_or_missing(
        "nenhuma wallet Arweave configurada — gere ou importe uma antes de usar o /pin",
    )?;
    let jwk = wallet::deserialize_jwk(&json)?;
    publish_pinned_content_with_jwk(&http_client(), ARWEAVE_DEFAULT_NODE, &jwk, content).await
}

// ---------------------------------------------------------------------------
// Tauri commands — validação manual isolada (sem integração com o Vault)
// ---------------------------------------------------------------------------

/// "Sem wallet" e "keyring fora" são erros diferentes (P117): o segundo não
/// pode virar a mensagem de "gere ou importe uma", que mandaria criar outra
/// por cima da que o keyring pode estar guardando.
fn wallet_or_missing(
    read: Result<Option<String>, String>,
    missing_message: &str,
) -> Result<String, String> {
    read?.ok_or_else(|| missing_message.to_string())
}

fn arweave_wallet_or_missing(missing_message: &str) -> Result<String, String> {
    wallet_or_missing(crate::read_arweave_wallet(), missing_message)
}

#[tauri::command]
pub fn arweave_generate_wallet() -> Result<String, String> {
    let path = crate::arweave_wallet_path()?;
    arweave_generate_wallet_at(crate::SERVICE, crate::ARWEAVE_WALLET_ACCOUNT, &path)
}

fn arweave_generate_wallet_at(
    service: &str,
    account: &str,
    path: &std::path::Path,
) -> Result<String, String> {
    arweave_generate_wallet_at_with(service, account, path, generate_wallet_json, || {})
}

/// Gera a wallet Arweave em arquivo (0600), por escolha explícita da pessoa,
/// quando o keyring não responde e não existe nenhum arquivo (P117, item 7).
/// Grava DIRETO em arquivo, sem `set_keyring_or_file`.
#[tauri::command]
pub fn arweave_create_wallet_in_file() -> Result<String, String> {
    let path = crate::arweave_wallet_path()?;
    arweave_create_wallet_in_file_at_with(
        crate::SERVICE,
        crate::ARWEAVE_WALLET_ACCOUNT,
        &path,
        generate_wallet_json,
        || {},
    )
}

/// Miolo de `arweave_create_wallet_in_file`, em três fases como o generate: (1)
/// sob o lock, recusa cedo (antes de gerar, que leva segundos); (2) gera FORA do
/// lock (não trava assinaturas nem publicações); (3) sob o lock outra vez,
/// decide de novo (outro processo pode ter criado o arquivo no intervalo) e grava
/// sem substituir. `generate` e `after_check` são costuras de teste: em produção
/// são `generate_wallet_json` e `|| {}`.
fn arweave_create_wallet_in_file_at_with(
    service: &str,
    account: &str,
    path: &std::path::Path,
    generate: impl FnOnce() -> Result<(String, String), String>,
    after_check: impl FnOnce(),
) -> Result<String, String> {
    {
        let _guard = crate::wallet_lock::lock_wallets();
        crate::config::check_create_in_file(service, account, path)?;
    }
    let (json, address) = generate()?;
    let _guard = crate::wallet_lock::lock_wallets();
    crate::config::check_create_in_file(service, account, path)?;
    after_check();
    crate::config::create_secret_file_new(path, json.as_bytes())?;
    Ok(address)
}

/// Gera um JWK novo e devolve `(json, endereço)`. Lento (segundos, RSA-4096):
/// roda FORA do lock das wallets.
fn generate_wallet_json() -> Result<(String, String), String> {
    let jwk = wallet::generate_jwk()?;
    let address = wallet::wallet_address(&jwk)?;
    let json = serde_json::to_string(&jwk).map_err(|e| e.to_string())?;
    Ok((json, address))
}

/// Gerar nunca grava por cima de uma wallet: a tela só oferece "Gerar" sem
/// wallet, então uma wallet presente aqui é estado que a tela não mostrava
/// (keyring bloqueado ao abrir, outra janela). Quem quer trocar usa o import
/// com `replace`. Em branco não conta (não há chave a perder; é o mesmo
/// predicado do import).
fn refuse_generate_over_existing(current: Option<&str>) -> Result<(), String> {
    if current_wallet_present(current).is_some() {
        return Err(GENERATE_REFUSED_WALLET_EXISTS.to_string());
    }
    Ok(())
}

/// Miolo de `arweave_generate_wallet_at`, em fases para não segurar o lock das
/// wallets durante a geração (que bloquearia assinaturas e publicações por
/// segundos): (1) sob o lock, recusa cedo se a leitura falha (keyring fora) ou
/// se já há wallet; (2) gera FORA do lock; (3) sob o lock outra vez, relê e
/// decide de novo (outra janela pode ter criado a wallet no intervalo) e grava.
/// `generate` e `after_check` são costuras de teste: o gerador é trocado por um
/// falso rápido, e `after_check` roda na fase 3, depois da checagem e antes da
/// gravação, com o lock preso. Em produção são `generate_wallet_json` e `|| {}`.
fn arweave_generate_wallet_at_with(
    service: &str,
    account: &str,
    path: &std::path::Path,
    generate: impl FnOnce() -> Result<(String, String), String>,
    after_check: impl FnOnce(),
) -> Result<String, String> {
    let current = crate::read_arweave_wallet_at_with(service, account, path, || {})?;
    refuse_generate_over_existing(current.as_deref())?;
    let (json, address) = generate()?;
    let guard = crate::wallet_lock::lock_wallets();
    let current = crate::read_arweave_wallet_locked(&guard, service, account, path)?;
    refuse_generate_over_existing(current.as_deref())?;
    after_check();
    crate::config::set_keyring_or_file(service, account, path, &json)?;
    Ok(address)
}

/// Importa a wallet escolhida na tela: grava só quando não há wallet ou a atual
/// não assina (`check_current_wallet_replaceable`), e só troca uma wallet que
/// existe se `replace` for `true` (o fluxo "Trocar" da tela, com aviso e
/// ciência). Com `replace` e a atual EM ARQUIVO que não assina (ilegível ou não), o
/// arquivo antigo é guardado como `<arquivo>.bak` antes de a nova ser gravada
/// (recusa se o `.bak` já existe). `async`: a reconstrução de 4096 bits (a da JWK nova e a da atual)
/// não roda na thread principal.
#[tauri::command(async)]
pub fn arweave_import_wallet(jwk_json: String, replace: bool) -> Result<String, String> {
    let path = crate::arweave_wallet_path()?;
    arweave_import_wallet_at(crate::SERVICE, crate::ARWEAVE_WALLET_ACCOUNT, &path, &jwk_json, replace)
}

fn arweave_import_wallet_at(
    service: &str,
    account: &str,
    path: &std::path::Path,
    jwk_json: &str,
    replace: bool,
) -> Result<String, String> {
    arweave_import_wallet_at_with(
        service,
        account,
        path,
        jwk_json,
        replace,
        || {},
        || {},
        crate::config::set_keyring_or_file,
    )
}

/// Miolo de `arweave_import_wallet_at`; ver `arweave_generate_wallet_at_with`.
/// `after_backup` é outra costura de teste: roda depois do `.bak` (se houve) e
/// antes da gravação da wallet nova, com o lock preso, para o teste fazer a
/// gravação falhar. `write` é o gravador da wallet nova: um teste o troca por um
/// que falha SEM tocar no arquivo antigo, para provar o que o ramo de erro faz
/// com ele. Em produção são `|| {}` e `crate::config::set_keyring_or_file`.
#[allow(clippy::too_many_arguments)]
fn arweave_import_wallet_at_with(
    service: &str,
    account: &str,
    path: &std::path::Path,
    jwk_json: &str,
    replace: bool,
    after_check: impl FnOnce(),
    after_backup: impl FnOnce(),
    write: impl FnOnce(&str, &str, &std::path::Path, &str) -> Result<(), String>,
) -> Result<String, String> {
    let guard = crate::wallet_lock::lock_wallets();
    let current = crate::read_arweave_wallet_locked(&guard, service, account, path)?;
    after_check();
    let address = check_import_jwk(jwk_json)?;
    // Wallet que mora no ARQUIVO, a pessoa confirmou trocar (`replace`) e ela NÃO
    // assina (ilegível, ou legível e o `rsa` recusa reconstruir a chave): o arquivo
    // antigo vira `.bak` antes de a nova ser gravada. A que assina nunca entra
    // aqui (a recusa `SIGNS` vale logo abaixo). Sem `replace`, ou com a wallet no
    // keyring (não há arquivo a guardar), vale a recusa de sempre.
    let back_up_file = replace
        && wallet_lives_in_file(service, account, path)
        && current_wallet_present(current.as_deref()).is_some_and(|c| !wallet_signs(c));
    if !back_up_file {
        // A regra "nunca sobrescrever wallet que assina" mora aqui, onde a
        // gravação mora: o comando é alcançável por qualquer `invoke` da webview.
        check_current_wallet_replaceable(current.as_deref())?;
    }
    // `replace` diz qual fluxo a tela mostrou. "Importar" (`false`) não tem aviso
    // nem ciência de que a chave atual será apagada: se agora há uma wallet
    // (causa conhecida: o keyring estava bloqueado quando a tela abriu e
    // `arweave_wallet_exists` deu `false`; um restore ou outra instância dariam o
    // mesmo), não a troca. "Trocar" (`true`) passa, e "Importar" também passa
    // onde não há chave a perder (sem wallet, ou em branco). Limite: `true` não
    // prende QUAL wallet a pessoa viu (a atual pode ter virado outra que também
    // não assina). NÃO é fronteira de segurança: quem controla o `invoke` passa
    // `true`; a que vale é a checagem acima.
    if current_wallet_present(current.as_deref()).is_some() && !replace {
        return Err(IMPORT_REFUSED_WALLET_EXISTS.to_string());
    }
    if back_up_file {
        back_up_unreadable_wallet_file(path)?;
    }
    after_backup();
    if let Err(e) = write(service, account, path, jwk_json) {
        // A gravação falhou e o arquivo antigo continua no lugar: sem apagar o
        // `.bak`, a nova tentativa seria recusada por ele.
        if back_up_file {
            let _ = std::fs::remove_file(backup_path(path));
            let _ = std::fs::remove_file(path);
        }
        return Err(e);
    }
    Ok(address)
}

/// O arquivo de backup de uma wallet ilegível: o arquivo da wallet mais `.bak`.
fn backup_path(path: &std::path::Path) -> std::path::PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(".bak");
    std::path::PathBuf::from(name)
}

/// A wallet atual está no ARQUIVO? Mesma regra de `get_keyring_or_file`: o keyring
/// só vale com uma entrada que não seja em branco; sem ela, o valor lido vem do
/// arquivo. Com o lock das wallets preso (o chamador).
fn wallet_lives_in_file(service: &str, account: &str, path: &std::path::Path) -> bool {
    let in_keyring = matches!(
        crate::config::read_keyring(service, account),
        crate::config::KeyringRead::Found(ref value) if !value.trim().is_empty()
    );
    !in_keyring && path.exists()
}

/// Guarda os bytes do arquivo de wallet que não assina em `<arquivo>.bak` (0o600, pelo
/// mesmo helper de segredo que grava a wallet) e recusa se o `.bak` já existe,
/// inclusive um link simbólico: nunca sobrescreve. O arquivo original fica onde
/// está; quem grava a wallet nova o substitui (ou o apaga, se ela vai para o
/// keyring). Bytes crus, não o texto aparado que a leitura devolve.
fn back_up_unreadable_wallet_file(path: &std::path::Path) -> Result<(), String> {
    let backup = backup_path(path);
    match std::fs::symlink_metadata(&backup) {
        Ok(_) => return Err(IMPORT_REFUSED_BACKUP_EXISTS.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.to_string()),
    }
    let bytes = crate::config::read_file(path)?;
    crate::config::write_secret_file_new(&backup, &bytes)
}

/// Teto da JWK importada. Uma RSA-4096 em JWK tem ~3 KB; 64 KiB deixa folga
/// para formatação e recusa um arquivo escolhido por engano antes de parsear.
pub(crate) const MAX_IMPORT_JWK_BYTES: usize = 64 * 1024;

// Erros fixos da importação: os de `parse_jwk` ecoam pedaço da entrada (ver
// `INVALID_BACKUP_JWK`) e a tela mostra o texto cru.
pub(crate) const IMPORT_JWK_TOO_LARGE: &str = "the wallet file is too large to be an Arweave key";
pub(crate) const INVALID_IMPORT_JWK: &str =
    "this file is not an Arweave wallet key that TruthID can sign with";
// As recusas que começam por `[wallet-changed]` (`SIGNS`, `EXISTS` e, mais
// abaixo, `GENERATE_REFUSED_WALLET_EXISTS`) dizem que a wallet atual NÃO é a que
// a tela mostrou (ficou velha): a tela (`WALLET_CHANGED_MARKER`, exportado por
// `ArweaveWalletImport.tsx` e casado também por `ArweaveDashboard.tsx` no
// "Gerar") casa só esse marcador, recarrega e avisa. `UNREADABLE` fica de fora
// de propósito: a tela de "Trocar" também o dispara quando NÃO ficou velha
// (wallet ilegível), e o aviso de "mudou" seria falso. Um teste prende o
// marcador nas três e a ausência dele em `UNREADABLE` e em `BACKUP_EXISTS`.
pub(crate) const IMPORT_REFUSED_WALLET_SIGNS: &str =
    "[wallet-changed] the current Arweave wallet can sign, so it is not replaced";
pub(crate) const IMPORT_REFUSED_WALLET_UNREADABLE: &str =
    "the current Arweave wallet could not be read as a key, so it is not replaced";
pub(crate) const IMPORT_REFUSED_WALLET_EXISTS: &str =
    "[wallet-changed] a wallet already exists on this device, so it was not replaced";
// Trocar uma wallet em arquivo que não assina (ilegível ou não) guarda o arquivo
// antigo como `<arquivo>.bak` e nunca sobrescreve um `.bak` que já exista. SEM o
// marcador: a tela não está velha (o `.bak` está lá porque alguém o deixou), e o
// aviso de "mudou" seria falso.
pub(crate) const IMPORT_REFUSED_BACKUP_EXISTS: &str =
    "a backup of the current wallet already exists next to it (same name plus .bak), so it is not replaced; move that backup away first";
// Gerar por cima de uma wallet que a tela não mostrava (keyring bloqueado ao
// abrir): mesma família das duas acima, com a tela em `ArweaveDashboard.tsx`.
pub(crate) const GENERATE_REFUSED_WALLET_EXISTS: &str =
    "[wallet-changed] a wallet already exists on this device, so a new one was not generated";

/// Valida a JWK escolhida e devolve o endereço dela, sem gravar nada. Exige o
/// mesmo que o publicar: a chave tem de reconstruir (`parse_jwk`), senão a
/// wallet importada nasceria sem poder assinar. Erros fixos, sem eco da entrada.
fn check_import_jwk(jwk_json: &str) -> Result<String, String> {
    if jwk_json.len() > MAX_IMPORT_JWK_BYTES {
        return Err(IMPORT_JWK_TOO_LARGE.to_string());
    }
    let jwk = wallet::parse_jwk(jwk_json).map_err(|_| INVALID_IMPORT_JWK.to_string())?;
    wallet::wallet_address(&jwk).map_err(|_| INVALID_IMPORT_JWK.to_string())
}

/// Mostra o endereço da wallet que a pessoa escolheu ANTES de gravar: na troca,
/// a chave antiga some sem cópia. `async`: reconstruir 4096 bits fora da thread
/// principal (convenção do `app_lock.rs`).
#[tauri::command(async)]
pub fn arweave_wallet_import_preview(jwk_json: String) -> Result<String, String> {
    check_import_jwk(&jwk_json)
}

/// A wallet atual, se houver chave a perder: ausente e em branco (só espaços)
/// são "nada". Uma só definição para a trava de "assina/ilegível" e para a de
/// `replace`, para não divergirem.
fn current_wallet_present(current: Option<&str>) -> Option<&str> {
    current.filter(|c| !c.trim().is_empty())
}

/// A wallet atual como JWK, ou `None` se a tela não a lê como chave: JSON que não
/// desserializa como RSA, campo da chave (`n`, `e`, `d`, `p`, `q`) ausente, vazio
/// ou que não decodifica, ou módulo `n` fora de 1024 a 8192 bits (aí o endereço
/// também falha). Uma só definição de "ilegível" para a recusa do import, para o
/// `.bak` e para a pergunta da tela.
fn readable_jwk(current: &str) -> Option<wallet::ArweaveJwk> {
    let jwk = wallet::deserialize_jwk(current).ok()?;
    (wallet::key_fields_decode(&jwk) && check_modulus_size(&jwk).is_ok()).then_some(jwk)
}

/// A wallet atual assina: lê como chave (`readable_jwk`) e o `rsa` a reconstrói.
/// Reconstruir 4096 bits custa (por isso o import chama `wallet_lives_in_file`,
/// barato, antes).
fn wallet_signs(current: &str) -> bool {
    readable_jwk(current).is_some_and(|jwk| wallet::jwk_to_private_key(&jwk).is_ok())
}

/// Só uma wallet ausente (ou em branco) ou uma JWK de RSA com os cinco campos
/// da chave presentes e em base64url que o `rsa` recusa reconstruir pode ser
/// substituída. JSON que não desserializa, ou campo ausente, vazio ou que não
/// decodifica, ou módulo de tamanho inválido (`readable_jwk`), recusa
/// (fail-closed): "não li" não é "não assina", e pode haver chave recuperável à
/// mão. Limite: valor adulterado que continua em base64url é tratado como "não
/// assina" (ver `wallet::key_fields_decode`). A recusa por "ilegível" vale para
/// quem chama sem `replace`, ou com a ilegível no keyring; com `replace` e a
/// wallet que não assina (ilegível ou não) em arquivo, `arweave_import_wallet_at_with`
/// a troca guardando o `.bak` e nem chega a chamar esta função.
pub(crate) fn check_current_wallet_replaceable(current: Option<&str>) -> Result<(), String> {
    let Some(current) = current_wallet_present(current) else {
        return Ok(());
    };
    let Some(jwk) = readable_jwk(current) else {
        return Err(IMPORT_REFUSED_WALLET_UNREADABLE.to_string());
    };
    if wallet::jwk_to_private_key(&jwk).is_ok() {
        Err(IMPORT_REFUSED_WALLET_SIGNS.to_string())
    } else {
        Ok(())
    }
}

/// Pergunta da tela quando a wallet existe: ela é ilegível e, se for trocada pelo
/// import, o arquivo antigo fica onde? Devolve o caminho do `.bak` (texto) só se
/// a wallet existe (não em branco), não é lida como chave (`readable_jwk`) e mora
/// no ARQUIVO. `None` para qualquer outro caso: legível, em branco, ausente, ou
/// ilegível no keyring (o import não a troca: não há arquivo a guardar, e gravar o
/// conteúdo do keyring em texto plano seria decisão de produto). Leitura com o lock
/// das wallets, como o import.
fn arweave_wallet_unreadable_backup_at(
    service: &str,
    account: &str,
    path: &std::path::Path,
) -> Result<Option<String>, String> {
    let guard = crate::wallet_lock::lock_wallets();
    let current = crate::read_arweave_wallet_locked(&guard, service, account, path)?;
    let Some(current) = current_wallet_present(current.as_deref()) else {
        return Ok(None);
    };
    if readable_jwk(current).is_some() || !wallet_lives_in_file(service, account, path) {
        return Ok(None);
    }
    Ok(Some(backup_path(path).display().to_string()))
}

#[tauri::command]
pub fn arweave_wallet_unreadable_backup() -> Result<Option<String>, String> {
    let path = crate::arweave_wallet_path()?;
    arweave_wallet_unreadable_backup_at(crate::SERVICE, crate::ARWEAVE_WALLET_ACCOUNT, &path)
}

/// Erro fixo de uma JWK de backup inválida. Os erros de `parse_jwk` ecoam o
/// conteúdo (o `base64` diz o byte inválido, o `serde_json` o valor que não era
/// objeto, e uma JWK com dupla codificação JSON levaria a chave inteira), e a UI
/// mostra o texto cru.
pub(crate) const INVALID_BACKUP_JWK: &str =
    "the Arweave wallet in this backup is not a valid key, so nothing was restored";

/// Valida a ESTRUTURA de uma JWK sem reconstruir a chave: o restore de backup a
/// chama antes de gravar a wallet (P117, bf). São quatro checagens: teto de
/// `MAX_IMPORT_JWK_BYTES` no texto inteiro, `deserialize_jwk` (JSON de RSA),
/// `key_fields_decode` (os cinco campos em base64url, como em
/// `check_current_wallet_replaceable`) e `check_modulus_size` (como o dashboard).
/// Não reconstruir é proposital (I-2 do P116): um backup é o que o aparelho
/// tinha, e uma chave que o `rsa` 0.10 recusa (a pré-condição dos testes é
/// `d = n` e `d = "AQ"`; outras causas não foram medidas) é guardada como está;
/// a tela de importar a substitui. O restore é, por isso, mais rígido que cada
/// um dos outros dois: tudo o que ele grava é trocável pela tela. O erro é fixo
/// e não carrega pedaço da entrada.
pub(crate) fn check_wallet_jwk(jwk_json: &str) -> Result<(), String> {
    let fixed = || INVALID_BACKUP_JWK.to_string();
    // Sem o teto, `d`, `p` ou `q` de vários MB seriam gravados e lidos a cada
    // abertura do dashboard (`arweave_wallet_can_sign` reconstrói a chave).
    if jwk_json.len() > MAX_IMPORT_JWK_BYTES {
        return Err(fixed());
    }
    let jwk = wallet::deserialize_jwk(jwk_json).map_err(|_| fixed())?;
    if !wallet::key_fields_decode(&jwk) {
        return Err(fixed());
    }
    check_modulus_size(&jwk).map_err(|_| fixed())
}

/// O módulo `n` precisa ter entre 1024 e 8192 bits (os mesmos limites do
/// `PublicKey::new` do `rsa`). Uma só régua para o dashboard e para o restore.
fn check_modulus_size(jwk: &wallet::ArweaveJwk) -> Result<(), String> {
    let n_bits = wallet::uint_from_b64url(&jwk.n)?.bit_width_vartime();
    if (1024..=8192).contains(&n_bits) {
        Ok(())
    } else {
        Err("JWK da wallet Arweave com módulo de tamanho inválido".to_string())
    }
}

/// A JWK RSA-4096 fixa dos testes, para os de `lib.rs` (o módulo `wallet` é privado).
#[cfg(test)]
pub(crate) use wallet::TEST_WALLET_JWK_JSON;

/// `false` também para uma wallet em branco (`read_arweave_wallet` a devolve como
/// ausente). Uma wallet que existe mas não é lida como chave continua `true`: a
/// tela pergunta o resto a `arweave_wallet_unreadable_backup`.
#[tauri::command]
pub fn arweave_wallet_exists() -> Result<bool, String> {
    Ok(crate::get_arweave_wallet().is_ok())
}

/// Endereço da wallet a partir do JWK, SEM reconstruir a chave privada: ele só
/// depende de `n`. Assim uma wallet que a reconstrução recusa (o `rsa` 0.10 é
/// mais estrito que o 0.9: primos desbalanceados, `d >= n`) ainda mostra o
/// endereço e o saldo no dashboard, em vez de um erro cru da crate. Publicar
/// continua recusado em `jwk_to_private_key`. Como `wallet_address` só faz
/// SHA-256 de `n`, um `n` vazio ou truncado daria um "endereço" que não
/// pertence a nenhuma chave: o módulo precisa ter entre 1024 e 8192 bits (os
/// mesmos limites do `PublicKey::new` do `rsa`).
fn wallet_address_from_json(json: &str) -> Result<String, String> {
    let jwk = wallet::deserialize_jwk(json)?;
    check_modulus_size(&jwk)?;
    wallet::wallet_address(&jwk)
}

#[tauri::command]
pub fn arweave_wallet_address() -> Result<String, String> {
    wallet_address_from_json(&crate::get_arweave_wallet()?)
}

/// `true` se a wallet reconstrói a chave privada, que é o que `publish` exige
/// (`jwk_to_private_key`). O endereço e o saldo não exigem (ver
/// `wallet_address_from_json`), então uma wallet que o `rsa` recusa aparece
/// normal no dashboard e só falha ao publicar; a tela usa isto para avisar.
/// Devolve só o booleano: o texto do erro da crate não sai daqui. Um JSON que
/// nem é uma wallet RSA é `Err` (entrada inválida), não `false`.
pub(crate) fn wallet_can_sign_from_json(json: &str) -> Result<bool, String> {
    let jwk = wallet::deserialize_jwk(json)?;
    Ok(wallet::jwk_to_private_key(&jwk).is_ok())
}

// `async`: a reconstrução (4096 bits, com `validate()`) não roda na thread
// principal (mesma convenção do `app_lock.rs`). Custo não medido.
#[tauri::command(async)]
pub fn arweave_wallet_can_sign() -> Result<bool, String> {
    wallet_can_sign_from_json(&crate::get_arweave_wallet()?)
}

/// Saldo em winston da wallet local, contra `ARWEAVE_DEFAULT_NODE`. Usado
/// pela UI (Etapa 2) pra mostrar se dá pra publicar antes do usuário tentar.
#[tauri::command]
pub async fn arweave_wallet_balance() -> Result<String, String> {
    let address = wallet_address_from_json(&crate::get_arweave_wallet()?)?;
    get_wallet_balance(&http_client(), ARWEAVE_DEFAULT_NODE, &address).await
}

/// Histórico de transações da wallet local, contra `ARWEAVE_DEFAULT_NODE`.
/// Usado pela visão Arweave do dashboard único (P67).
#[tauri::command]
pub async fn arweave_wallet_transactions(
    address: String,
    first: u32,
) -> Result<Vec<ArweaveTxSummary>, String> {
    fetch_wallet_transactions(&http_client(), ARWEAVE_DEFAULT_NODE, &address, first).await
}

/// `node_url` vazio usa `ARWEAVE_DEFAULT_NODE` — o caller (devtools/UI de
/// validação manual) pode apontar pra um node local (ex: ArLocal) passando a
/// URL explicitamente.
fn resolve_node_url(node_url: &str) -> &str {
    if node_url.is_empty() {
        ARWEAVE_DEFAULT_NODE
    } else {
        node_url
    }
}

#[tauri::command]
pub async fn arweave_publish(
    node_url: String,
    content: Vec<u8>,
    tags: Vec<(String, String)>,
) -> Result<String, String> {
    let json = crate::get_arweave_wallet()?;
    let jwk = wallet::deserialize_jwk(&json)?;
    let client = http_client();
    publish(&client, resolve_node_url(&node_url), &jwk, &content, &tags).await
}

#[tauri::command]
pub async fn arweave_get_status(node_url: String, tx_id: String) -> Result<TxStatus, String> {
    let client = http_client();
    get_tx_status(&client, resolve_node_url(&node_url), &tx_id).await
}

#[tauri::command]
pub async fn arweave_fetch(node_url: String, tx_id: String) -> Result<Vec<u8>, String> {
    let client = http_client();
    fetch_data(&client, resolve_node_url(&node_url), &tx_id).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{test_keyring::Sandbox, KeyringRead};

    const KEYRING_DOWN: &str = "keyring unavailable and no fallback file found";

    const FIXTURE_ADDRESS: &str = "zwYLZnytErQAb0-taJUwVav55JiiE1kVgPBsn2pcnHQ";

    fn fixture_with(campo: &str, valor: &str) -> String {
        let mut v: serde_json::Value = serde_json::from_str(TEST_WALLET_JWK_JSON).unwrap();
        v[campo] = serde_json::Value::String(valor.to_string());
        v.to_string()
    }

    // O endereço só depende de `n`: uma JWK que a reconstrução da chave recusa
    // ainda dá o endereço. `d = "AQ"` (d = 1) é inconsistente com `n` e `e` e
    // diferente de `n`, então uma função que lesse `d` no lugar de `n` erraria
    // o endereço; a recusa vale no `rsa` 0.9 e no 0.10.
    #[test]
    fn wallet_address_does_not_need_a_reconstructable_key() {
        let json = fixture_with("d", "AQ");

        assert!(wallet::parse_jwk(&json).is_err(), "a chave adulterada deve ser recusada");
        assert_eq!(wallet_address_from_json(&json).unwrap(), FIXTURE_ADDRESS);
    }

    // O aviso do dashboard: uma wallet que o endereço aceita mas a reconstrução
    // da chave recusa (`d = 1`) não assina, e o comando diz isso. `d` diferente
    // de `n` prova que a decisão vem da reconstrução e não do endereço.
    #[test]
    fn wallet_can_sign_is_true_for_a_good_wallet_and_false_when_the_key_cannot_be_rebuilt() {
        assert_eq!(wallet_can_sign_from_json(TEST_WALLET_JWK_JSON), Ok(true));

        let json = fixture_with("d", "AQ");
        assert!(wallet::parse_jwk(&json).is_err(), "a chave adulterada deve ser recusada");
        assert_eq!(wallet_address_from_json(&json).unwrap(), FIXTURE_ADDRESS);
        assert_eq!(wallet_can_sign_from_json(&json), Ok(false));
    }

    // JSON que não é uma wallet RSA não é "wallet que não assina": é entrada
    // inválida, e o comando devolve erro (a tela não mostra aviso nesse caso).
    #[test]
    fn wallet_can_sign_is_an_error_for_input_that_is_not_a_wallet() {
        assert!(wallet_can_sign_from_json(r#"{"kty":"EC"}"#).is_err());
        assert!(wallet_can_sign_from_json("não é json").is_err());
        let json = fixture_with("kty", "EC");
        assert!(wallet_can_sign_from_json(&json).is_err());
    }

    // Sem reconstruir a chave, o endereço ainda tem de recusar o que não é uma
    // wallet: `n` vazio daria o SHA-256 da string vazia como "endereço".
    #[test]
    fn wallet_address_refuses_a_missing_or_truncated_modulus_and_a_wrong_kty() {
        assert_eq!(wallet_address_from_json(TEST_WALLET_JWK_JSON).unwrap(), FIXTURE_ADDRESS);
        for (campo, valor) in [("n", ""), ("n", "AQAB"), ("kty", "EC")] {
            let json = fixture_with(campo, valor);
            assert!(
                wallet_address_from_json(&json).is_err(),
                "{campo}={valor:?} devia ser recusado"
            );
        }
    }

    // P117: gerar ou importar com o keyring fora grava por cima da wallet que
    // pode estar nele (e que paga as publicações).
    #[test]
    fn arweave_generate_wallet_at_refuses_when_keyring_is_unavailable_and_there_is_no_file() {
        let sb = Sandbox::new("aw-gen-down", KeyringRead::Unavailable);
        let out = arweave_generate_wallet_at(&sb.service, crate::ARWEAVE_WALLET_ACCOUNT, &sb.path());
        assert!(
            out.as_ref().is_err_and(|e| e.contains("keyring unavailable")),
            "esperava Err com 'keyring unavailable', veio {out:?}"
        );
        assert!(!sb.path().exists(), "gravou arweave_wallet.json");
    }

    // O JWK abaixo é inválido de propósito: o que prova a guarda é o erro ser o
    // do keyring e não o de `parse_jwk` (a guarda vem antes). A asserção do
    // arquivo não prova nada aqui, porque o parse aborta antes de gravar.
    #[test]
    fn arweave_import_wallet_at_refuses_when_keyring_is_unavailable_and_there_is_no_file() {
        let sb = Sandbox::new("aw-imp-down", KeyringRead::Unavailable);
        let out = arweave_import_wallet_at(
            &sb.service,
            crate::ARWEAVE_WALLET_ACCOUNT,
            &sb.path(),
            "{\"kty\":\"RSA\"}",
            false,
        );
        assert!(
            out.as_ref().is_err_and(|e| e.contains("keyring unavailable")),
            "esperava Err com 'keyring unavailable', veio {out:?}"
        );
        assert!(!sb.path().exists(), "gravou arweave_wallet.json");
    }

    // P117: o lock das wallets vale da checagem de leitura até a gravação. O
    // gancho roda ainda com o lock preso; `observed` começa `None`, então o
    // teste falha se o gancho não rodar.
    // A geração do JWK (RSA-4096, segundos) é trocada por um falso rápido: o teste
    // não paga a geração real.
    fn fake_generated_wallet() -> Result<(String, String), String> {
        Ok(("{\"fake\":true}".to_string(), "fake-address".to_string()))
    }

    // P117, item 7: criar a wallet Arweave em arquivo, por escolha da pessoa,
    // quando o keyring não responde. O gerador é o falso (sem RSA real).
    #[test]
    fn create_in_file_writes_the_generated_wallet_when_the_keyring_did_not_respond() {
        let sb = Sandbox::new("aw-cif-ok", KeyringRead::Unavailable);

        let out = arweave_create_wallet_in_file_at_with(
            &sb.service,
            crate::ARWEAVE_WALLET_ACCOUNT,
            &sb.path(),
            fake_generated_wallet,
            || {},
        );

        assert_eq!(out, Ok("fake-address".to_string()));
        assert_eq!(
            std::fs::read_to_string(sb.path()).unwrap_or_default(),
            "{\"fake\":true}"
        );
    }

    #[cfg(unix)]
    #[test]
    fn create_in_file_writes_the_wallet_with_0600_permissions() {
        use std::os::unix::fs::PermissionsExt;
        let sb = Sandbox::new("aw-cif-0600", KeyringRead::Unavailable);

        let out = arweave_create_wallet_in_file_at_with(
            &sb.service,
            crate::ARWEAVE_WALLET_ACCOUNT,
            &sb.path(),
            fake_generated_wallet,
            || {},
        );

        assert!(out.is_ok(), "esperava Ok, veio {out:?}");
        let mode = std::fs::metadata(sb.path()).map(|m| m.permissions().mode() & 0o777);
        assert_eq!(mode.ok(), Some(0o600));
    }

    #[test]
    fn create_in_file_wallet_is_read_back_while_the_keyring_is_still_down() {
        let sb = Sandbox::new("aw-cif-readback", KeyringRead::Unavailable);

        let created = arweave_create_wallet_in_file_at_with(
            &sb.service,
            crate::ARWEAVE_WALLET_ACCOUNT,
            &sb.path(),
            fake_generated_wallet,
            || {},
        );
        assert!(created.is_ok(), "esperava Ok, veio {created:?}");

        let read = crate::read_arweave_wallet_at_with(
            &sb.service,
            crate::ARWEAVE_WALLET_ACCOUNT,
            &sb.path(),
            || {},
        );
        assert_eq!(read, Ok(Some("{\"fake\":true}".to_string())));
    }

    // Recusas, uma por caso, ANTES de gerar: o gerador (RSA-4096 de verdade em
    // produção) não pode ser chamado. O `assert` fica dentro do laço e acumula
    // os casos que falham; o texto da recusa é conferido.
    #[test]
    fn create_in_file_refuses_before_generating_everything_but_an_unresponsive_keyring_without_a_file() {
        use crate::config::{CREATE_IN_FILE_REFUSED_FILE_EXISTS, CREATE_IN_FILE_REFUSED_KEYRING_RESPONDED};
        let cases: [(&str, KeyringRead, Option<&str>, &str); 6] = [
            (
                "keyring Absent e arquivo existente (a ordem das recusas)",
                KeyringRead::Absent,
                Some("{\"kty\":\"RSA\"}"),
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
                KeyringRead::Found("{\"kty\":\"RSA\"}".to_string()),
                None,
                CREATE_IN_FILE_REFUSED_KEYRING_RESPONDED,
            ),
            (
                "keyring fora, arquivo com JWK",
                KeyringRead::Unavailable,
                Some("{\"kty\":\"RSA\"}"),
                CREATE_IN_FILE_REFUSED_FILE_EXISTS,
            ),
            (
                "keyring fora, arquivo não JSON",
                KeyringRead::Unavailable,
                Some("not json"),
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
            let sb = Sandbox::new("aw-cif-refuse", keyring);
            if let Some(content) = file {
                std::fs::write(sb.path(), content).unwrap();
            }
            let mut generated = false;

            let out = arweave_create_wallet_in_file_at_with(
                &sb.service,
                crate::ARWEAVE_WALLET_ACCOUNT,
                &sb.path(),
                || {
                    generated = true;
                    fake_generated_wallet()
                },
                || {},
            );

            let after = std::fs::read_to_string(sb.path()).ok();
            if out != Err(expected.to_string()) || generated || after.as_deref() != file {
                wrong.push(format!(
                    "{name}: {out:?}, gerou: {generated}, arquivo depois: {after:?}"
                ));
            }
        }
        assert!(wrong.is_empty(), "casos errados: {wrong:#?}");
    }

    // Outro processo cria o arquivo DURANTE a geração (segundos): a decisão é
    // relida sob o lock na fase 3 e a chave dele sobrevive.
    #[test]
    fn create_in_file_does_not_replace_a_wallet_created_during_the_generation() {
        use crate::config::CREATE_IN_FILE_REFUSED_FILE_EXISTS;
        let sb = Sandbox::new("aw-cif-race-gen", KeyringRead::Unavailable);
        let path = sb.path();

        let out = arweave_create_wallet_in_file_at_with(
            &sb.service,
            crate::ARWEAVE_WALLET_ACCOUNT,
            &path,
            || {
                std::fs::write(&path, "{\"theirs\":true}").unwrap();
                fake_generated_wallet()
            },
            || {},
        );

        assert_eq!(out, Err(CREATE_IN_FILE_REFUSED_FILE_EXISTS.to_string()));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"theirs\":true}");
    }

    // Revisão do #197 (I1): o keyring volta a responder DURANTE a geração. Só a
    // releitura da decisão na fase 3 pega isto: sem ela a wallet seria gravada em
    // arquivo com o keyring respondendo (o `hard_link` não vê o keyring).
    #[test]
    fn create_in_file_refuses_when_the_keyring_answers_during_the_generation() {
        use crate::config::CREATE_IN_FILE_REFUSED_KEYRING_RESPONDED;
        let sb = Sandbox::new("aw-cif-keyring-back", KeyringRead::Unavailable);
        let service = sb.service.clone();

        let out = arweave_create_wallet_in_file_at_with(
            &sb.service,
            crate::ARWEAVE_WALLET_ACCOUNT,
            &sb.path(),
            || {
                crate::config::test_keyring::force(&service, KeyringRead::Absent);
                fake_generated_wallet()
            },
            || {},
        );

        assert_eq!(out, Err(CREATE_IN_FILE_REFUSED_KEYRING_RESPONDED.to_string()));
        assert!(!sb.path().exists(), "gravou a wallet com o keyring respondendo");
    }

    // Outro processo cria o arquivo entre a releitura da fase 3 e a gravação: a
    // gravação não substitui.
    #[test]
    fn create_in_file_does_not_replace_a_wallet_created_after_the_decision() {
        use crate::config::CREATE_IN_FILE_REFUSED_FILE_EXISTS;
        let sb = Sandbox::new("aw-cif-race-write", KeyringRead::Unavailable);
        let path = sb.path();

        let out = arweave_create_wallet_in_file_at_with(
            &sb.service,
            crate::ARWEAVE_WALLET_ACCOUNT,
            &path,
            fake_generated_wallet,
            || std::fs::write(&path, "{\"theirs\":true}").unwrap(),
        );

        assert_eq!(out, Err(CREATE_IN_FILE_REFUSED_FILE_EXISTS.to_string()));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{\"theirs\":true}");
    }

    #[test]
    fn create_in_file_does_not_hold_the_wallet_lock_while_generating() {
        let sb = Sandbox::new("aw-cif-lock-slow", KeyringRead::Unavailable);
        let mut observed = None;

        let out = arweave_create_wallet_in_file_at_with(
            &sb.service,
            crate::ARWEAVE_WALLET_ACCOUNT,
            &sb.path(),
            || {
                observed = Some(!crate::wallet_lock::held_by_this_thread());
                fake_generated_wallet()
            },
            || {},
        );

        assert_eq!(
            observed,
            Some(true),
            "o gerador não rodou, ou o lock das wallets ficou preso durante a geração"
        );
        assert!(out.is_ok(), "{out:?}");
    }

    #[test]
    fn create_in_file_holds_the_wallet_lock_between_the_decision_and_the_write() {
        let sb = Sandbox::new("aw-cif-lock", KeyringRead::Unavailable);
        let mut observed = None;

        let out = arweave_create_wallet_in_file_at_with(
            &sb.service,
            crate::ARWEAVE_WALLET_ACCOUNT,
            &sb.path(),
            fake_generated_wallet,
            || observed = Some(crate::wallet_lock::held_by_this_thread()),
        );

        assert_eq!(
            observed,
            Some(true),
            "o gancho não rodou, ou esta thread já tinha soltado o lock das wallets"
        );
        assert!(out.is_ok(), "{out:?}");
    }

    #[test]
    fn arweave_generate_wallet_holds_the_wallet_lock_between_the_check_and_the_write() {
        let sb = Sandbox::new("aw-lock-gen", KeyringRead::Absent);
        let mut observed = None;
        let out = arweave_generate_wallet_at_with(
            &sb.service,
            crate::ARWEAVE_WALLET_ACCOUNT,
            &sb.path(),
            fake_generated_wallet,
            || observed = Some(crate::wallet_lock::held_by_this_thread()),
        );
        assert_eq!(
            observed,
            Some(true),
            "o `after_check` não rodou, ou o lock das wallets não estava preso"
        );
        assert_eq!(out, Ok("fake-address".to_string()));
    }

    // A geração lenta roda FORA do lock: senão assinaturas e publicações
    // esperariam segundos. `observed` começa `None`: o teste falha se o gerador
    // não rodar.
    #[test]
    fn arweave_generate_wallet_does_not_hold_the_wallet_lock_while_generating() {
        let sb = Sandbox::new("aw-lock-slow", KeyringRead::Absent);
        let mut observed = None;
        let out = arweave_generate_wallet_at_with(
            &sb.service,
            crate::ARWEAVE_WALLET_ACCOUNT,
            &sb.path(),
            || {
                observed = Some(!crate::wallet_lock::held_by_this_thread());
                fake_generated_wallet()
            },
            || {},
        );
        assert_eq!(
            observed,
            Some(true),
            "o gerador não rodou, ou o lock das wallets ficou preso durante a geração"
        );
        assert!(out.is_ok(), "{out:?}");
    }

    // Recusa cedo, antes da geração lenta: com o keyring fora e sem arquivo o
    // gerador nem roda (um JWK gerado à toa custa segundos).
    #[test]
    fn arweave_generate_wallet_refuses_before_generating_when_the_keyring_is_unavailable() {
        let sb = Sandbox::new("aw-lock-early", KeyringRead::Unavailable);
        let mut generated = false;
        let out = arweave_generate_wallet_at_with(
            &sb.service,
            crate::ARWEAVE_WALLET_ACCOUNT,
            &sb.path(),
            || {
                generated = true;
                fake_generated_wallet()
            },
            || {},
        );
        assert!(
            out.as_ref().is_err_and(|e| e.contains("keyring unavailable")),
            "esperava Err com 'keyring unavailable', veio {out:?}"
        );
        assert!(!generated, "gerou o JWK antes de recusar");
    }

    // ---- Gerar por cima de uma wallet existente (pendência (1) do P116) ----
    //
    // Mesma montagem do import: `Unavailable` + a wallet atual no arquivo do
    // sandbox (a leitura cai no arquivo). A tela mostrou "Gerar" com o keyring
    // bloqueado; quando a pessoa clica o keyring responde e há wallet.

    /// Roda o generate com um gerador falso e diz se ele chegou a rodar.
    fn generate_into(sb: &Sandbox, ran: &mut bool) -> Result<String, String> {
        arweave_generate_wallet_at_with(
            &sb.service,
            crate::ARWEAVE_WALLET_ACCOUNT,
            &sb.path(),
            || {
                *ran = true;
                fake_generated_wallet()
            },
            || {},
        )
    }

    #[test]
    fn generate_refuses_an_existing_wallet_before_generating() {
        let signs = TEST_WALLET_JWK_JSON.to_string();
        let cannot_sign = fixture_with("d", "AQ");
        let mut wrong = Vec::new();
        for (name, current) in [
            ("assina", signs.as_str()),
            ("não assina", cannot_sign.as_str()),
            ("ilegível", "isto não é json"),
        ] {
            let sb = sandbox_with_current_wallet("aw-gen-exists", current);
            let mut ran = false;
            let out = generate_into(&sb, &mut ran);
            let kept = std::fs::read_to_string(sb.path()).unwrap();
            if out != Err(GENERATE_REFUSED_WALLET_EXISTS.to_string()) || kept != current || ran {
                wrong.push(format!("{name}: out={out:?} intacto={} gerou={ran}", kept == current));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    // Outra janela ou processo cria a wallet durante a geração lenta (que roda
    // fora do lock): a checagem sob o lock, logo antes de gravar, a recusa.
    #[test]
    fn generate_refuses_a_wallet_that_appears_during_the_generation() {
        let sb = Sandbox::new("aw-gen-appears", KeyringRead::Absent);
        let path = sb.path();
        let out = arweave_generate_wallet_at_with(
            &sb.service,
            crate::ARWEAVE_WALLET_ACCOUNT,
            &path,
            || {
                std::fs::write(&path, TEST_WALLET_JWK_JSON).unwrap();
                fake_generated_wallet()
            },
            || {},
        );

        assert_eq!(out, Err(GENERATE_REFUSED_WALLET_EXISTS.to_string()));
        assert_eq!(std::fs::read_to_string(&path).unwrap(), TEST_WALLET_JWK_JSON);
    }

    // O keyring cai DURANTE a geração lenta: a releitura da fase 3 falha, e a
    // geração é descartada sem gravar. Se esse erro virasse "sem wallet", a
    // gravação cairia em arquivo e esconderia a wallet que está no keyring.
    #[test]
    fn generate_refuses_when_the_keyring_goes_down_during_the_generation() {
        let sb = Sandbox::new("aw-gen-down-mid", KeyringRead::Absent);
        let service = sb.service.clone();
        let out = arweave_generate_wallet_at_with(
            &sb.service,
            crate::ARWEAVE_WALLET_ACCOUNT,
            &sb.path(),
            || {
                crate::config::test_keyring::force(&service, KeyringRead::Unavailable);
                fake_generated_wallet()
            },
            || {},
        );

        assert!(
            out.as_ref().is_err_and(|e| e.contains("keyring unavailable")),
            "esperava Err com 'keyring unavailable', veio {out:?}"
        );
        assert!(!sb.path().exists(), "gravou arweave_wallet.json");
    }

    // Guarda de sobre-bloqueio: sem wallet, ou com um arquivo em branco (não há
    // chave a perder), o generate grava como sempre.
    #[test]
    fn generate_writes_when_there_is_no_wallet_or_a_blank_one() {
        let sb = Sandbox::new("aw-gen-none", KeyringRead::Absent);
        let mut ran = false;
        assert_eq!(generate_into(&sb, &mut ran), Ok("fake-address".to_string()));
        assert!(ran);
        assert_eq!(std::fs::read_to_string(sb.path()).unwrap(), "{\"fake\":true}");

        let sb = sandbox_with_current_wallet("aw-gen-blank", "  \n");
        let mut ran = false;
        assert_eq!(generate_into(&sb, &mut ran), Ok("fake-address".to_string()));
        assert_eq!(std::fs::read_to_string(sb.path()).unwrap(), "{\"fake\":true}");
    }

    // ---- Importar wallet pela tela (PR #425) ----
    //
    // Cenários com a wallet atual usam `KeyringRead::Unavailable` e a wallet no
    // arquivo do sandbox: a leitura cai no arquivo e, sem Secret Service no CI,
    // a gravação também (ver `Sandbox`), então o conteúdo do arquivo é o que a
    // importação deixou. A mesma wallet da fixture em outra formatação
    // (`pretty`) é a "wallet nova": é válida para o `parse_jwk` e tem bytes
    // diferentes, então uma troca indevida muda o arquivo.

    fn pretty(json: &str) -> String {
        let v: serde_json::Value = serde_json::from_str(json).unwrap();
        serde_json::to_string_pretty(&v).unwrap()
    }

    fn sandbox_with_current_wallet(label: &str, current: &str) -> Sandbox {
        let sb = Sandbox::new(label, KeyringRead::Unavailable);
        std::fs::write(sb.path(), current).unwrap();
        sb
    }

    /// O fluxo "Trocar" da tela (`replace = true`): a pessoa viu o aviso e deu a
    /// ciência.
    fn import_into(sb: &Sandbox, jwk_json: &str) -> Result<String, String> {
        import_into_as(sb, jwk_json, true)
    }

    fn import_into_as(sb: &Sandbox, jwk_json: &str, replace: bool) -> Result<String, String> {
        arweave_import_wallet_at(
            &sb.service,
            crate::ARWEAVE_WALLET_ACCOUNT,
            &sb.path(),
            jwk_json,
            replace,
        )
    }

    // Item (a) do P116: a tela mostrou "Importar" (sem aviso nem ciência) com o
    // keyring bloqueado; quando a pessoa confirma o keyring já responde e há uma
    // wallet que não assina. Sem `replace`, o backend não a troca.
    #[test]
    fn import_without_replace_refuses_an_existing_wallet_even_if_it_cannot_sign() {
        let current = fixture_with("d", "AQ");
        let sb = sandbox_with_current_wallet("aw-imp-norepl", &current);

        let out = import_into_as(&sb, &pretty(TEST_WALLET_JWK_JSON), false);

        assert_eq!(out, Err(IMPORT_REFUSED_WALLET_EXISTS.to_string()));
        assert_eq!(std::fs::read_to_string(sb.path()).unwrap(), current);
    }

    // A recusa específica ("assina", "ilegível") vem antes da genérica
    // ("existe"): o texto diz o que de fato impede.
    #[test]
    fn import_without_replace_keeps_the_specific_refusals_first() {
        let mut wrong = Vec::new();
        for (current, expected) in [
            (TEST_WALLET_JWK_JSON, IMPORT_REFUSED_WALLET_SIGNS),
            ("não é json", IMPORT_REFUSED_WALLET_UNREADABLE),
        ] {
            let sb = sandbox_with_current_wallet("aw-imp-norepl-order", current);
            let out = import_into_as(&sb, &pretty(TEST_WALLET_JWK_JSON), false);
            let kept = std::fs::read_to_string(sb.path()).unwrap();
            if out != Err(expected.to_string()) || kept != current {
                wrong.push(format!("{current:.30} -> {out:?}, arquivo {kept:.30}"));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    // "Importar" continua funcionando onde não há nada a perder: sem wallet, e
    // com um arquivo em branco.
    #[test]
    fn import_without_replace_writes_when_there_is_no_wallet_or_a_blank_one() {
        let new = pretty(TEST_WALLET_JWK_JSON);

        let sb = Sandbox::new("aw-imp-norepl-none", KeyringRead::Absent);
        assert_eq!(import_into_as(&sb, &new, false), Ok(FIXTURE_ADDRESS.to_string()));
        assert_eq!(std::fs::read_to_string(sb.path()).unwrap(), new);

        let sb = sandbox_with_current_wallet("aw-imp-norepl-blank", "  \n");
        assert_eq!(import_into_as(&sb, &new, false), Ok(FIXTURE_ADDRESS.to_string()));
        assert_eq!(std::fs::read_to_string(sb.path()).unwrap(), new);
    }

    // A wallet NOVA é validada antes da recusa por "já existe": um arquivo
    // inválido continua dando o erro dele, não o de `replace`.
    #[test]
    fn import_without_replace_validates_the_new_wallet_before_refusing_for_an_existing_one() {
        let current = fixture_with("d", "AQ");
        let sb = sandbox_with_current_wallet("aw-imp-norepl-bad-new", &current);

        let out = import_into_as(&sb, "não é json", false);

        assert_eq!(out, Err(INVALID_IMPORT_JWK.to_string()));
        assert_eq!(std::fs::read_to_string(sb.path()).unwrap(), current);
    }

    // A tela (`ArweaveWalletImport.tsx` e `ArweaveDashboard.tsx`) casa o marcador
    // `[wallet-changed]` para recarregar a wallet e avisar: se uma constante o
    // perder, o painel volta a ficar preso. `UNREADABLE` NÃO o leva (a tela pode
    // não estar velha). O nome do teste é do #456 e ficou.
    #[test]
    fn the_stale_screen_refusals_keep_the_marker_the_import_screen_looks_for() {
        let mut wrong = Vec::new();
        for (name, text, has_marker) in [
            ("EXISTS", IMPORT_REFUSED_WALLET_EXISTS, true),
            ("SIGNS", IMPORT_REFUSED_WALLET_SIGNS, true),
            ("GENERATE", GENERATE_REFUSED_WALLET_EXISTS, true),
            ("UNREADABLE", IMPORT_REFUSED_WALLET_UNREADABLE, false),
            // A tela não está velha: o `.bak` já existe porque a pessoa o deixou lá.
            ("BACKUP_EXISTS", IMPORT_REFUSED_BACKUP_EXISTS, false),
        ] {
            if text.starts_with("[wallet-changed]") != has_marker {
                wrong.push(format!("{name}: {text}"));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    #[test]
    fn import_writes_the_wallet_when_there_is_none_and_returns_its_address() {
        let sb = Sandbox::new("aw-imp-new", KeyringRead::Absent);

        let out = import_into(&sb, TEST_WALLET_JWK_JSON);

        assert_eq!(out, Ok(FIXTURE_ADDRESS.to_string()));
        assert_eq!(std::fs::read_to_string(sb.path()).unwrap(), TEST_WALLET_JWK_JSON);
    }

    #[test]
    fn import_refuses_to_replace_a_wallet_that_can_sign_and_leaves_it_intact() {
        let sb = sandbox_with_current_wallet("aw-imp-signs", TEST_WALLET_JWK_JSON);

        let out = import_into(&sb, &pretty(TEST_WALLET_JWK_JSON));

        assert_eq!(out, Err(IMPORT_REFUSED_WALLET_SIGNS.to_string()));
        assert_eq!(std::fs::read_to_string(sb.path()).unwrap(), TEST_WALLET_JWK_JSON);
        assert!(!bak_of(&sb).exists(), "a wallet que assina não vai para `.bak`");
    }

    #[test]
    fn import_replaces_a_wallet_that_cannot_sign() {
        let current = fixture_with("d", "AQ");
        let sb = sandbox_with_current_wallet("aw-imp-cannot", &current);
        let new = pretty(TEST_WALLET_JWK_JSON);

        let out = import_into(&sb, &new);

        assert_eq!(out, Ok(FIXTURE_ADDRESS.to_string()));
        assert_eq!(std::fs::read_to_string(sb.path()).unwrap(), new);
    }

    // O `.bak` que o import cria ao trocar uma wallet ilegível: o nome do arquivo
    // da wallet mais `.bak`. Escrito à mão aqui, de propósito, e não pelo helper
    // de produção.
    fn bak_of(sb: &Sandbox) -> std::path::PathBuf {
        std::path::PathBuf::from(format!("{}.bak", sb.path().display()))
    }

    // Wallets que a tela não lê como chave: o JSON não é uma RSA, um dos cinco
    // campos da chave não decodifica ou o módulo `n` decodifica mas não tem 1024 a
    // 8192 bits (o endereço também recusa). O primeiro e o terceiro têm a mesma
    // coisa, o terceiro com espaços e quebra de linha em volta: o `.bak` guarda os
    // bytes do arquivo, não o texto aparado que a leitura devolve.
    fn unreadable_wallets() -> Vec<String> {
        let mut cases = vec![
            "não é json".to_string(),
            r#"{"kty":"EC"}"#.to_string(),
            " não é json \n".to_string(),
        ];
        // JSON de RSA com campo corrompido: a reconstrução também dá `Err` neles,
        // mas a chave pode estar recuperável à mão.
        cases.extend(["n", "e", "d", "q"].iter().map(|campo| fixture_with(campo, "!!!")));
        cases.push(fixture_with("p", ""));
        cases.push(fixture_with("n", "AQAB"));
        cases
    }

    // Fail-closed: "não consegui ler a atual como chave" não é "a atual não
    // assina"; pode haver uma chave recuperável à mão. Sem `replace` (a tela não
    // mostrou o aviso nem a ciência) nada muda e não nasce `.bak`.
    #[test]
    fn import_refuses_when_the_current_wallet_cannot_be_read_as_a_key() {
        let mut wrong = Vec::new();
        for current in unreadable_wallets() {
            let sb = sandbox_with_current_wallet("aw-imp-unreadable", &current);
            let out = import_into_as(&sb, &pretty(TEST_WALLET_JWK_JSON), false);
            let kept = std::fs::read_to_string(sb.path()).unwrap();
            if out != Err(IMPORT_REFUSED_WALLET_UNREADABLE.to_string())
                || kept != current
                || bak_of(&sb).exists()
            {
                wrong.push(format!(
                    "{current:.40} -> {out:?}, arquivo {kept:.40}, bak {}",
                    bak_of(&sb).exists()
                ));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    // Com `replace` (a tela mostrou o aviso e a pessoa deu a ciência) a wallet
    // ilegível que está no ARQUIVO é trocada: o arquivo antigo fica como `.bak`,
    // byte a byte, e a nova é gravada no lugar.
    #[test]
    fn import_over_an_unreadable_wallet_keeps_the_old_file_as_bak_and_writes_the_new_one() {
        let new = pretty(TEST_WALLET_JWK_JSON);
        let short = |s: &Option<String>| s.as_deref().map(|v| v.chars().take(40).collect::<String>());
        let mut wrong = Vec::new();
        for current in unreadable_wallets() {
            let sb = sandbox_with_current_wallet("aw-imp-bak", &current);
            let out = import_into(&sb, &new);
            let bak = std::fs::read_to_string(bak_of(&sb)).ok();
            let main = std::fs::read_to_string(sb.path()).ok();
            if out != Ok(FIXTURE_ADDRESS.to_string())
                || bak.as_deref() != Some(current.as_str())
                || main.as_deref() != Some(new.as_str())
            {
                wrong.push(format!(
                    "{current:.40} -> {out:?}, bak {:?}, arquivo {:?}",
                    short(&bak),
                    short(&main)
                ));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    // O `.bak` guarda uma chave possivelmente recuperável: 0o600 mesmo quando o
    // arquivo original não era (o `.bak` é gravado pelo helper de segredo, não
    // herda a permissão).
    #[cfg(unix)]
    #[test]
    fn the_bak_of_an_unreadable_wallet_is_0600_even_if_the_original_file_was_not() {
        use std::os::unix::fs::PermissionsExt;
        let sb = sandbox_with_current_wallet("aw-imp-bak-0600", "não é json");
        std::fs::set_permissions(sb.path(), std::fs::Permissions::from_mode(0o644)).unwrap();

        let out = import_into(&sb, &pretty(TEST_WALLET_JWK_JSON));

        assert_eq!(out, Ok(FIXTURE_ADDRESS.to_string()));
        let mode = std::fs::metadata(bak_of(&sb)).map(|m| m.permissions().mode() & 0o777);
        assert_eq!(mode.ok(), Some(0o600));
    }

    // `.bak` que já existe nunca é sobrescrito: a troca é recusada e nada muda. A
    // 1ª troca (válida) faz o `.bak` existir; a 2ª encontra outra wallet ilegível.
    #[test]
    fn import_over_an_unreadable_wallet_refuses_when_the_bak_already_exists_and_changes_nothing() {
        let first = "não é json";
        let second = r#"{"kty":"EC"}"#;
        let new = pretty(TEST_WALLET_JWK_JSON);
        let sb = sandbox_with_current_wallet("aw-imp-bak-exists", first);
        assert_eq!(import_into(&sb, &new), Ok(FIXTURE_ADDRESS.to_string()));
        assert_eq!(std::fs::read_to_string(bak_of(&sb)).unwrap(), first);
        std::fs::write(sb.path(), second).unwrap();

        let out = import_into(&sb, &new);

        assert_eq!(out, Err(IMPORT_REFUSED_BACKUP_EXISTS.to_string()));
        assert_eq!(std::fs::read_to_string(sb.path()).unwrap(), second);
        assert_eq!(std::fs::read_to_string(bak_of(&sb)).unwrap(), first);
    }

    // Faz a gravação da wallet nova falhar de verdade: troca o arquivo da wallet
    // por um diretório, e o `rename` do temporário por cima dele falha (EISDIR,
    // também como root). A pasta pai continua gravável, então o `remove_file` do
    // `.bak` pode agir (com `chmod` na pasta ele também falharia, e o teste não
    // distinguiria a limpeza de nada). Roda dentro de `after_backup`.
    // LIMITE: o arquivo velho some (virou diretório), então estes testes NÃO provam
    // que o ramo de erro o preserva: isso é de
    // `import_that_fails_keeps_the_old_wallet_file_and_drops_only_the_bak`. Que o
    // gravador real deixe o destino intacto quando falha é de
    // `write_file_atomic_keeps_the_old_content_until_the_rename` (config.rs).
    fn make_the_wallet_write_fail(sb: &Sandbox) {
        let _ = std::fs::remove_file(sb.path());
        std::fs::create_dir(sb.path()).unwrap();
        std::fs::write(sb.path().join("ocupado"), "x").unwrap();
    }

    // O erro da gravação vem do SO; as recusas do import são textos fixos. Um erro
    // que seja uma delas quer dizer que o import parou ANTES da gravação.
    fn is_an_import_refusal(e: &str) -> bool {
        [
            IMPORT_REFUSED_WALLET_SIGNS,
            IMPORT_REFUSED_WALLET_UNREADABLE,
            IMPORT_REFUSED_WALLET_EXISTS,
            IMPORT_REFUSED_BACKUP_EXISTS,
            INVALID_IMPORT_JWK,
            IMPORT_JWK_TOO_LARGE,
        ]
        .contains(&e)
    }

    // A gravação da wallet nova falha DEPOIS de o arquivo velho virar `.bak`: o
    // `.bak` é apagado, senão a nova tentativa seria recusada por ele. A 2ª
    // tentativa (o arquivo velho de volta, a gravação funcionando) prova isso.
    #[test]
    fn import_that_fails_after_the_bak_removes_the_bak_so_a_retry_is_not_refused() {
        let old = "não é json";
        let new = pretty(TEST_WALLET_JWK_JSON);
        let sb = sandbox_with_current_wallet("aw-imp-bak-cleanup", old);
        let mut bak_before_the_write = None;

        let out = arweave_import_wallet_at_with(
            &sb.service,
            crate::ARWEAVE_WALLET_ACCOUNT,
            &sb.path(),
            &new,
            true,
            || {},
            || {
                bak_before_the_write = std::fs::read_to_string(bak_of(&sb)).ok();
                make_the_wallet_write_fail(&sb);
            },
            crate::config::set_keyring_or_file,
        );

        assert_eq!(
            bak_before_the_write.as_deref(),
            Some(old),
            "a premissa caiu: o `.bak` não existia quando a gravação ia começar"
        );
        assert!(
            matches!(&out, Err(e) if !is_an_import_refusal(e)),
            "a gravação deveria ter falhado, não o import ter sido recusado: {out:?}"
        );
        assert!(
            !bak_of(&sb).exists(),
            "a gravação falhou e o `.bak` ficou, então a nova tentativa seria recusada"
        );
        std::fs::remove_dir_all(sb.path()).unwrap();
        std::fs::write(sb.path(), old).unwrap();
        assert_eq!(import_into(&sb, &new), Ok(FIXTURE_ADDRESS.to_string()));
        assert_eq!(std::fs::read_to_string(bak_of(&sb)).unwrap(), old);
    }

    // Sem wallet para guardar, um `.bak` que já está lá não é nosso: quando a
    // gravação falha, ele continua intacto. Vale para "Importar" (`replace = false`)
    // e para "Trocar" sem wallet (`replace = true`, mas `back_up_file` falso): é o
    // 2º caso que separa a limpeza de `replace` da de `back_up_file`.
    #[test]
    fn import_that_fails_with_no_bak_of_ours_leaves_a_bak_that_was_not_ours() {
        let theirs = "deixado pela pessoa";
        let new = pretty(TEST_WALLET_JWK_JSON);
        let mut wrong = Vec::new();
        for replace in [false, true] {
            // `Absent`, não `Unavailable`: sem arquivo, o keyring fora recusa o
            // import antes da gravação (teste "refuses_when_keyring_is_unavailable").
            let sb = Sandbox::new("aw-imp-bak-foreign", KeyringRead::Absent);
            std::fs::write(bak_of(&sb), theirs).unwrap();
            let mut write_was_next = false;

            let out = arweave_import_wallet_at_with(
                &sb.service,
                crate::ARWEAVE_WALLET_ACCOUNT,
                &sb.path(),
                &new,
                replace,
                || {},
                || {
                    write_was_next = true;
                    make_the_wallet_write_fail(&sb);
                },
                crate::config::set_keyring_or_file,
            );

            let bak = std::fs::read_to_string(bak_of(&sb)).ok();
            let failed_on_the_write = matches!(&out, Err(e) if !is_an_import_refusal(e));
            if !write_was_next || !failed_on_the_write || bak.as_deref() != Some(theirs) {
                wrong.push(format!(
                    "replace {replace}: gravação era a próxima {write_was_next}, \
                     falhou na gravação {failed_on_the_write} ({out:?}), .bak {bak:?}"
                ));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    // A gravação falha sem tocar no arquivo antigo (o gravador é injetado): o ramo
    // de erro apaga o `.bak`, mas NÃO a wallet ilegível da pessoa, que continua no
    // lugar com o conteúdo de antes. É o que `make_the_wallet_write_fail` não
    // prova (lá o arquivo vira diretório). Se o gravador real deixa o destino
    // intacto quando falha, é coisa dos testes de `write_file_atomic` (config.rs).
    #[test]
    fn import_that_fails_keeps_the_old_wallet_file_and_drops_only_the_bak() {
        let old = "não é json";
        let new = pretty(TEST_WALLET_JWK_JSON);
        let sb = sandbox_with_current_wallet("aw-imp-old-kept", old);
        let mut seen_in_the_write = None;
        let mut seen_args = None;

        let out = arweave_import_wallet_at_with(
            &sb.service,
            crate::ARWEAVE_WALLET_ACCOUNT,
            &sb.path(),
            &new,
            true,
            || {},
            || {},
            |s, a, path, j| {
                seen_args = Some((
                    s.to_string(),
                    a.to_string(),
                    path.to_path_buf(),
                    j.to_string(),
                ));
                seen_in_the_write = Some((
                    std::fs::read_to_string(path).ok(),
                    std::fs::read_to_string(bak_of(&sb)).ok(),
                ));
                Err("falha injetada".to_string())
            },
        );

        assert_eq!(
            seen_args,
            Some((
                sb.service.clone(),
                crate::ARWEAVE_WALLET_ACCOUNT.to_string(),
                sb.path(),
                new.clone()
            )),
            "o gravador recebeu argumentos diferentes dos do import"
        );
        assert_eq!(
            seen_in_the_write,
            Some((Some(old.to_string()), Some(old.to_string()))),
            "a premissa caiu: na hora da gravação o arquivo e o `.bak` deviam ter o conteúdo velho"
        );
        assert_eq!(out, Err("falha injetada".to_string()));
        assert_eq!(
            std::fs::read_to_string(sb.path()).ok().as_deref(),
            Some(old),
            "a gravação falhou e o arquivo da wallet antiga não está mais lá"
        );
        assert!(!bak_of(&sb).exists(), "o `.bak` devia ter sido apagado");
    }

    // Wallet ilegível que está no KEYRING não vira `.bak` (não há arquivo a
    // guardar): a recusa de sempre, nada gravado. Com um arquivo ao lado, quem
    // vale é o keyring (a leitura o prefere), e o arquivo não é tocado.
    #[test]
    fn import_does_not_replace_an_unreadable_wallet_that_lives_in_the_keyring() {
        let mut wrong = Vec::new();
        for leftover in [None, Some("lixo antigo")] {
            let sb = Sandbox::new("aw-imp-keyring-bad", KeyringRead::Found("não é json".to_string()));
            if let Some(content) = leftover {
                std::fs::write(sb.path(), content).unwrap();
            }
            let out = import_into(&sb, &pretty(TEST_WALLET_JWK_JSON));
            let file = std::fs::read_to_string(sb.path()).ok();
            if out != Err(IMPORT_REFUSED_WALLET_UNREADABLE.to_string())
                || file.as_deref() != leftover
                || bak_of(&sb).exists()
            {
                wrong.push(format!(
                    "arquivo ao lado {leftover:?} -> {out:?}, arquivo {file:?}, bak {}",
                    bak_of(&sb).exists()
                ));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    // O que a tela pergunta antes de oferecer a troca: "esta wallet é ilegível e,
    // se for trocada, onde fica o arquivo antigo?". Devolve o caminho do `.bak`.
    #[test]
    fn unreadable_backup_names_the_bak_path_for_an_unreadable_wallet_in_a_file() {
        let mut wrong = Vec::new();
        for current in unreadable_wallets() {
            let sb = sandbox_with_current_wallet("aw-unreadable", &current);
            let out = arweave_wallet_unreadable_backup_at(
                &sb.service,
                crate::ARWEAVE_WALLET_ACCOUNT,
                &sb.path(),
            );
            let expected = Ok(Some(bak_of(&sb).display().to_string()));
            if out != expected {
                wrong.push(format!("{current:.40} -> {out:?}, esperava {expected:?}"));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    // A tela só mostra a faixa de "ilegível" para o que o import trocaria com
    // `.bak`: wallet legível (assina, ou não assina mas os campos decodificam),
    // em branco ou ausente não entram, nem a ilegível que está no keyring.
    #[test]
    fn unreadable_backup_is_none_for_a_readable_blank_missing_or_keyring_wallet() {
        let mut wrong = Vec::new();
        let mut check = |label: &str, sb: Sandbox| {
            let out = arweave_wallet_unreadable_backup_at(
                &sb.service,
                crate::ARWEAVE_WALLET_ACCOUNT,
                &sb.path(),
            );
            if out != Ok(None) {
                wrong.push(format!("{label} -> {out:?}"));
            }
        };
        for (label, current) in [
            ("assina", TEST_WALLET_JWK_JSON.to_string()),
            ("não assina, campos decodificam", fixture_with("d", "AQ")),
            ("valor adulterado em base64url", fixture_with("d", "AA")),
            ("em branco", "  \n".to_string()),
        ] {
            check(label, sandbox_with_current_wallet("aw-unreadable-none", &current));
        }
        check("ausente", Sandbox::new("aw-unreadable-absent", KeyringRead::Absent));
        for leftover in [None, Some("lixo antigo")] {
            let sb = Sandbox::new("aw-unreadable-keyring", KeyringRead::Found("não é json".to_string()));
            if let Some(content) = leftover {
                std::fs::write(sb.path(), content).unwrap();
            }
            check(&format!("ilegível no keyring, arquivo ao lado {leftover:?}"), sb);
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    // A parte "endereço com erro" do problema: em branco ou corrompida, a tela não
    // consegue mostrar o endereço. (Caracterização: já é assim antes e depois.)
    #[test]
    fn a_blank_or_corrupt_wallet_has_no_address() {
        let mut wrong = Vec::new();
        let cases = [
            "".to_string(),
            "  \n".to_string(),
            "não é json".to_string(),
            r#"{"kty":"EC"}"#.to_string(),
            fixture_with("n", "!!!"),
            fixture_with("n", "AQAB"),
        ];
        for json in &cases {
            if wallet_address_from_json(json).is_ok() {
                wrong.push(format!("{json:.40} deu endereço"));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    // `n` com exatamente `bits` bits significativos: o byte de cima só tem o bit
    // `(bits - 1) % 8` ligado, e os outros bytes são 0xFF.
    fn modulus_of_bits(bits: usize) -> String {
        use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
        let mut bytes = vec![0xFFu8; bits.div_ceil(8)];
        bytes[0] = 1u8 << ((bits - 1) % 8);
        URL_SAFE_NO_PAD.encode(bytes)
    }

    // A fronteira do módulo (`check_modulus_size`, 1024 a 8192 bits) que decide
    // "ilegível": os dois limites dentro e o vizinho de cada um fora. O resto da
    // JWK é a da fixture, então só `n` decide.
    #[test]
    fn readable_jwk_accepts_a_modulus_from_1024_to_8192_bits_and_refuses_the_neighbours() {
        let mut wrong = Vec::new();
        for (bits, readable) in [(1023usize, false), (1024, true), (8192, true), (8193, false)] {
            let json = fixture_with("n", &modulus_of_bits(bits));
            if readable_jwk(&json).is_some() != readable {
                wrong.push(format!("n de {bits} bits: esperava legível = {readable}"));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    // Entrada do keyring em BRANCO (`Found("  ")`) não conta como "no keyring": a
    // leitura cai no arquivo, e a wallet ilegível mora nele. A tela pergunta, e o
    // import troca guardando o `.bak`.
    #[test]
    fn an_unreadable_file_next_to_a_blank_keyring_entry_lives_in_the_file_and_gets_the_bak() {
        let current = "não é json";
        let new = pretty(TEST_WALLET_JWK_JSON);
        let sb = Sandbox::new("aw-blank-keyring", KeyringRead::Found("  ".to_string()));
        std::fs::write(sb.path(), current).unwrap();

        let asked = arweave_wallet_unreadable_backup_at(
            &sb.service,
            crate::ARWEAVE_WALLET_ACCOUNT,
            &sb.path(),
        );
        assert_eq!(asked, Ok(Some(bak_of(&sb).display().to_string())));

        let out = import_into(&sb, &new);
        assert_eq!(out, Ok(FIXTURE_ADDRESS.to_string()));
        assert_eq!(std::fs::read_to_string(bak_of(&sb)).unwrap(), current);
        assert_eq!(std::fs::read_to_string(sb.path()).unwrap(), new);
    }

    // Wallets que a tela lê (os campos decodificam, o módulo é válido) e que o
    // `rsa` recusa reconstruir: `d = 1` e `d` adulterado em base64url, a 3ª com
    // espaço e quebra de linha em volta (o `.bak` guarda os bytes do arquivo).
    fn non_signing_wallets() -> Vec<String> {
        vec![
            fixture_with("d", "AQ"),
            fixture_with("d", "AA"),
            format!(" {}\n", fixture_with("d", "AQ")),
        ]
    }

    // Regra "o arquivo antigo nunca some": a wallet legível que NÃO assina, e que
    // mora em arquivo, também vai para o `.bak` antes de a nova ser gravada.
    #[test]
    fn import_over_a_readable_wallet_that_cannot_sign_keeps_the_old_file_as_bak() {
        let new = pretty(TEST_WALLET_JWK_JSON);
        let mut wrong = Vec::new();
        for current in non_signing_wallets() {
            let sb = sandbox_with_current_wallet("aw-imp-nosign-bak", &current);
            let out = import_into(&sb, &new);
            let bak = std::fs::read_to_string(bak_of(&sb)).ok();
            let main = std::fs::read_to_string(sb.path()).ok();
            if out != Ok(FIXTURE_ADDRESS.to_string())
                || bak.as_deref() != Some(current.as_str())
                || main.as_deref() != Some(new.as_str())
            {
                wrong.push(format!(
                    "{current:.40} -> {out:?}, bak existe {}, arquivo é o novo {}",
                    bak.is_some(),
                    main.as_deref() == Some(new.as_str())
                ));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    // `.bak` que já existe nunca é sobrescrito, também para a que não assina. A 1ª
    // troca (válida) faz o `.bak` existir.
    #[test]
    fn import_over_a_wallet_that_cannot_sign_refuses_when_the_bak_already_exists_and_changes_nothing() {
        let first = fixture_with("d", "AQ");
        let second = fixture_with("d", "AA");
        let new = pretty(TEST_WALLET_JWK_JSON);
        let sb = sandbox_with_current_wallet("aw-imp-nosign-bak-exists", &first);
        assert_eq!(import_into(&sb, &new), Ok(FIXTURE_ADDRESS.to_string()));
        assert_eq!(std::fs::read_to_string(bak_of(&sb)).unwrap(), first);
        std::fs::write(sb.path(), &second).unwrap();

        let out = import_into(&sb, &new);

        assert_eq!(out, Err(IMPORT_REFUSED_BACKUP_EXISTS.to_string()));
        assert_eq!(std::fs::read_to_string(sb.path()).unwrap(), second);
        assert_eq!(std::fs::read_to_string(bak_of(&sb)).unwrap(), first);
    }

    // No KEYRING não há arquivo a guardar: a que não assina é trocada como sempre
    // (a chave antiga some), sem `.bak`. É o que o texto da tela diz para esse caso.
    #[test]
    fn import_over_a_wallet_that_cannot_sign_in_the_keyring_makes_no_bak() {
        let sb = Sandbox::new(
            "aw-imp-nosign-keyring",
            KeyringRead::Found(fixture_with("d", "AQ")),
        );
        let new = pretty(TEST_WALLET_JWK_JSON);

        let out = import_into(&sb, &new);

        assert_eq!(out, Ok(FIXTURE_ADDRESS.to_string()));
        assert!(!bak_of(&sb).exists(), "wallet no keyring não gera `.bak`");
    }

    // Limite conhecido, fixado de propósito: um valor adulterado que continua
    // em base64url (aqui `d = "AA"`) é indistinguível, por sintaxe, de uma chave
    // inteira que o `rsa` recusa; só `p*q == n` os separaria. Se alguém passar a
    // recusá-lo, este teste muda junto com o PR.
    #[test]
    fn import_replaces_a_wallet_whose_fields_decode_even_if_the_values_look_tampered() {
        let sb = sandbox_with_current_wallet("aw-imp-tampered", &fixture_with("d", "AA"));
        let new = pretty(TEST_WALLET_JWK_JSON);

        let out = import_into(&sb, &new);

        assert_eq!(out, Ok(FIXTURE_ADDRESS.to_string()));
        assert_eq!(std::fs::read_to_string(sb.path()).unwrap(), new);
    }

    // Um arquivo só com espaços não guarda chave nenhuma: nada a perder.
    #[test]
    fn import_replaces_a_blank_current_wallet() {
        let sb = sandbox_with_current_wallet("aw-imp-blank", "  \n");
        let new = pretty(TEST_WALLET_JWK_JSON);

        let out = import_into(&sb, &new);

        assert_eq!(out, Ok(FIXTURE_ADDRESS.to_string()));
        assert_eq!(std::fs::read_to_string(sb.path()).unwrap(), new);
        assert!(!bak_of(&sb).exists(), "em branco não é wallet ilegível: não gera `.bak`");
    }

    // O erro é fixo: o de `parse_jwk` ecoa pedaço da entrada. Nada é gravado.
    #[test]
    fn import_refuses_an_invalid_new_wallet_with_a_fixed_error_and_writes_nothing() {
        let cases = [
            fixture_with("d", "AQ"),
            fixture_with("n", ""),
            fixture_with("kty", "EC"),
            r#"{"kty":"EC"}"#.to_string(),
            "não é json".to_string(),
        ];
        let mut wrong = Vec::new();
        for new in &cases {
            let sb = Sandbox::new("aw-imp-bad", KeyringRead::Absent);
            let out = import_into(&sb, new);
            if out != Err(INVALID_IMPORT_JWK.to_string()) || sb.path().exists() {
                wrong.push(format!("{new:.40} -> {out:?}, gravou {}", sb.path().exists()));
            }
        }
        assert!(wrong.is_empty(), "{wrong:#?}");
    }

    // JSON válido com espaços na frente passaria no `parse_jwk`: só o teto o
    // recusa. No limite exato (`>` e não `>=`) ainda importa.
    #[test]
    fn import_refuses_input_above_the_size_cap_but_accepts_it_at_the_cap() {
        let at_cap = format!(
            "{TEST_WALLET_JWK_JSON}{}",
            " ".repeat(MAX_IMPORT_JWK_BYTES - TEST_WALLET_JWK_JSON.len())
        );
        assert_eq!(at_cap.len(), MAX_IMPORT_JWK_BYTES);
        let over_cap = format!("{at_cap} ");

        let sb = Sandbox::new("aw-imp-cap-over", KeyringRead::Absent);
        assert_eq!(import_into(&sb, &over_cap), Err(IMPORT_JWK_TOO_LARGE.to_string()));
        assert!(!sb.path().exists(), "gravou acima do teto");

        let sb = Sandbox::new("aw-imp-cap-at", KeyringRead::Absent);
        assert_eq!(import_into(&sb, &at_cap), Ok(FIXTURE_ADDRESS.to_string()));
    }

    #[test]
    fn import_preview_returns_the_address_and_refuses_a_bad_wallet() {
        // Não grava: a função não recebe caminho nem serviço, então não há
        // onde gravar (nada a conferir no sandbox).
        assert_eq!(
            arweave_wallet_import_preview(TEST_WALLET_JWK_JSON.to_string()),
            Ok(FIXTURE_ADDRESS.to_string())
        );
        assert_eq!(
            arweave_wallet_import_preview(fixture_with("d", "AQ")),
            Err(INVALID_IMPORT_JWK.to_string())
        );
    }

    // O JWK é inválido de propósito: o erro vem DEPOIS do gancho, que é o que se
    // observa.
    #[test]
    fn arweave_import_wallet_holds_the_wallet_lock_between_the_check_and_the_write() {
        let sb = Sandbox::new("aw-lock-imp", KeyringRead::Absent);
        let mut observed = None;
        let _ = arweave_import_wallet_at_with(
            &sb.service,
            crate::ARWEAVE_WALLET_ACCOUNT,
            &sb.path(),
            "{\"kty\":\"RSA\"}",
            false,
            || observed = Some(crate::wallet_lock::held_by_this_thread()),
            || {},
            crate::config::set_keyring_or_file,
        );
        assert_eq!(
            observed,
            Some(true),
            "o `after_check` não rodou, ou o lock das wallets não estava preso"
        );
    }

    #[test]
    fn wallet_or_missing_keeps_the_keyring_error_instead_of_the_missing_message() {
        let out = wallet_or_missing(Err(KEYRING_DOWN.to_string()), "nenhuma wallet");
        assert_eq!(out, Err(KEYRING_DOWN.to_string()));
    }

    #[test]
    fn wallet_or_missing_uses_the_missing_message_only_for_no_wallet() {
        assert_eq!(
            wallet_or_missing(Ok(None), "nenhuma wallet"),
            Err("nenhuma wallet".to_string())
        );
        assert_eq!(wallet_or_missing(Ok(Some("jwk".into())), "x"), Ok("jwk".to_string()));
    }

    #[test]
    fn default_node_is_https() {
        assert!(ARWEAVE_DEFAULT_NODE.starts_with("https://"));
    }
}

// Mock de um node Arweave via axum + TcpListener local (mesmo padrão de
// `local_signer_server.rs`), não ArLocal real — testa o comportamento do
// *cliente* (checkpoint/resume, checagem de saldo) sob falha controlada de
// rede, o que ArLocal não permite simular de forma determinística.
#[cfg(test)]
mod publish_resume_tests {
    use super::*;
    use crate::arweave::wallet::{parse_jwk, wallet_address, TEST_WALLET_JWK_JSON};
    use axum::{extract::State, routing::{get, post}, Router};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::Arc;
    use tokio::net::TcpListener;

    #[derive(Default)]
    struct MockNodeState {
        price_hits: AtomicUsize,
        balance_hits: AtomicUsize,
        anchor_hits: AtomicUsize,
        tx_hits: AtomicUsize,
        chunk_hits: AtomicUsize,
        // Testado por checkpoint_tests_insufficient_balance_never_submits_tx
        // — todos os outros testes desta suíte deixam em `false` (saldo
        // sempre suficiente, não é o que estão testando).
        low_balance: AtomicBool,
        // Saldo acima de `u64::MAX` (1,8e19 winston) e abaixo do supply do
        // Arweave: prova que a checagem de saldo (u128) não o recusa.
        huge_balance: AtomicBool,
    }

    async fn mock_price(State(state): State<Arc<MockNodeState>>) -> String {
        state.price_hits.fetch_add(1, Ordering::SeqCst);
        "1000".to_string()
    }

    // Saldo bem maior que o reward fixo de mock_price por padrão — nunca
    // deve disparar o erro de saldo insuficiente nos testes de
    // checkpoint/resume (que não são sobre a checagem de saldo em si).
    async fn mock_balance(State(state): State<Arc<MockNodeState>>) -> String {
        state.balance_hits.fetch_add(1, Ordering::SeqCst);
        if state.low_balance.load(Ordering::SeqCst) {
            "0".to_string()
        } else if state.huge_balance.load(Ordering::SeqCst) {
            "30000000000000000000".to_string()
        } else {
            "999999999999".to_string()
        }
    }

    async fn mock_anchor(State(state): State<Arc<MockNodeState>>) -> String {
        state.anchor_hits.fetch_add(1, Ordering::SeqCst);
        // Mesmo anchor fixo de teste usado em transaction.rs (32 bytes de
        // 0xAA em base64url) — só precisa decodificar via
        // b64url_decode_lenient, não representar um anchor real.
        "qqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqo".to_string()
    }

    async fn mock_tx(State(state): State<Arc<MockNodeState>>) -> axum::http::StatusCode {
        state.tx_hits.fetch_add(1, Ordering::SeqCst);
        axum::http::StatusCode::OK
    }

    // Falha só a primeira chamada (simula um chunk que falhou por blip de
    // rede) — todas as seguintes (incluindo o retry via resume) sucedem.
    async fn mock_chunk(State(state): State<Arc<MockNodeState>>) -> axum::http::StatusCode {
        let prev = state.chunk_hits.fetch_add(1, Ordering::SeqCst);
        if prev == 0 {
            axum::http::StatusCode::INTERNAL_SERVER_ERROR
        } else {
            axum::http::StatusCode::OK
        }
    }

    async fn start_mock_node() -> (String, Arc<MockNodeState>, tokio::task::JoinHandle<()>) {
        let state = Arc::new(MockNodeState::default());
        let router = Router::new()
            .route("/price/{bytes}", get(mock_price))
            .route("/wallet/{address}/balance", get(mock_balance))
            .route("/tx_anchor", get(mock_anchor))
            .route("/tx", post(mock_tx))
            .route("/chunk", post(mock_chunk))
            .with_state(Arc::clone(&state));

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind deve suceder");
        let addr = listener.local_addr().expect("addr deve resolver");
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        (format!("http://{addr}"), state, handle)
    }

    #[tokio::test]
    async fn multi_chunk_publish_resumes_after_chunk_failure_without_redoing_price_anchor_tx() {
        let (node_url, state, server_handle) = start_mock_node().await;
        let client = http_client();
        let jwk = parse_jwk(TEST_WALLET_JWK_JSON).expect("wallet de teste deve parsear");
        let address = wallet_address(&jwk).expect("endereço deve ser derivável");

        // Mesmo tamanho usado nos testes de multi-chunk existentes: 3 chunks
        // reais (256KiB + ~128KiB + ~128KiB), conteúdo não-uniforme. Byte 0
        // como marcador (0xA1) só pra garantir um hash/checkpoint diferente
        // do outro teste desta suíte que usa o mesmo tamanho — cargo test
        // roda em paralelo e os dois batem no mesmo $HOME/.truthid/ real,
        // então conteúdo idêntico faria os dois competirem pelo mesmo
        // arquivo de checkpoint.
        let size = merkle::MAX_CHUNK_SIZE * 2 + 500;
        let content: Vec<u8> = std::iter::once(0xA1u8)
            .chain((1..size).map(|i| (i % 251) as u8))
            .collect();
        let content_hash = checkpoint::content_hash_hex(&content);

        // Limpa qualquer checkpoint de uma execução anterior desta mesma
        // wallet+conteúdo (determinístico, então pode já existir em disco).
        let _ = checkpoint::clear(&content_hash);

        let first_attempt = publish(&client, &node_url, &jwk, &content, &[]).await;
        assert!(first_attempt.is_err(), "1º chunk falha por design do mock");

        let cp = checkpoint::load(&content_hash).expect("checkpoint deve existir após falha");
        assert_eq!(cp.wallet_address, address);
        assert_eq!(cp.total_chunks, 3);
        assert_eq!(cp.next_chunk_index, 0, "chunk 0 falhou, resume deve começar dele");
        assert_eq!(state.price_hits.load(Ordering::SeqCst), 1);
        assert_eq!(state.balance_hits.load(Ordering::SeqCst), 1);
        assert_eq!(state.anchor_hits.load(Ordering::SeqCst), 1);
        assert_eq!(state.tx_hits.load(Ordering::SeqCst), 1);

        let resumed = publish(&client, &node_url, &jwk, &content, &[])
            .await
            .expect("2ª tentativa deve suceder via resume");
        assert_eq!(resumed, cp.tx_id, "resume deve devolver o mesmo tx_id da tentativa original");

        // Preço/saldo/anchor/tx não foram chamados de novo — resume pula
        // direto pro reenvio dos chunks restantes, sem gastar fundos numa tx
        // nova.
        assert_eq!(state.price_hits.load(Ordering::SeqCst), 1);
        assert_eq!(state.balance_hits.load(Ordering::SeqCst), 1);
        assert_eq!(state.anchor_hits.load(Ordering::SeqCst), 1);
        assert_eq!(state.tx_hits.load(Ordering::SeqCst), 1);
        assert_eq!(state.chunk_hits.load(Ordering::SeqCst), 4, "1 falha + 3 chunks enviados com sucesso");

        assert!(
            checkpoint::load(&content_hash).is_none(),
            "checkpoint deve ser limpo após publish bem-sucedido"
        );

        server_handle.abort();
    }

    #[tokio::test]
    async fn checkpoint_with_mismatched_content_is_discarded_not_resumed() {
        let (node_url, state, server_handle) = start_mock_node().await;
        let client = http_client();
        let jwk = parse_jwk(TEST_WALLET_JWK_JSON).expect("wallet de teste deve parsear");

        // Byte 0 como marcador (0xB2, diferente do outro teste desta
        // suíte) — mesmo motivo do comentário acima: evita colidir no
        // mesmo arquivo de checkpoint real quando os testes rodam em
        // paralelo.
        let size = merkle::MAX_CHUNK_SIZE * 2 + 500;
        let content: Vec<u8> = std::iter::once(0xB2u8)
            .chain((1..size).map(|i| (i % 251) as u8))
            .collect();
        let content_hash = checkpoint::content_hash_hex(&content);
        let _ = checkpoint::clear(&content_hash);

        // Escreve um checkpoint "stale" (dados divergentes de qualquer coisa
        // que este publish() real produziria) diretamente, simulando uma
        // versão antiga do conteúdo que ficou presa numa tentativa anterior.
        checkpoint::save(&checkpoint::PublishCheckpoint {
            wallet_address: wallet_address(&jwk).unwrap(),
            content_hash: content_hash.clone(),
            tx_id: "tx-de-uma-tentativa-antiga".to_string(),
            data_root: "root-que-nao-bate-com-o-conteudo-atual".to_string(),
            data_size: size.to_string(),
            node_url: node_url.clone(),
            total_chunks: 3,
            next_chunk_index: 2,
        })
        .unwrap();

        // `data_root` divergente força o descarte do checkpoint — publish()
        // segue como uma publicação nova (chama /price e /tx_anchor de novo)
        // em vez de tentar resumir com dados que não correspondem ao
        // conteúdo real.
        let result = publish(&client, &node_url, &jwk, &content, &[]).await;
        assert!(result.is_err(), "1º chunk ainda falha por design do mock, mesmo na publicação nova");
        assert_eq!(
            state.price_hits.load(Ordering::SeqCst),
            1,
            "checkpoint divergente deve ser descartado, não usado — precisa recomeçar do zero"
        );
        assert_eq!(state.balance_hits.load(Ordering::SeqCst), 1);

        let cp = checkpoint::load(&content_hash).unwrap();
        assert_ne!(cp.tx_id, "tx-de-uma-tentativa-antiga", "checkpoint velho não pode ter sido reaproveitado");

        checkpoint::clear(&content_hash).unwrap();
        server_handle.abort();
    }

    // 30.000.000.000.000.000.000 winston (3e19) passa de `u64::MAX`: a checagem
    // de saldo usa `u128`, então publica. Também é o caminho feliz single-shot
    // inteiro (assina com o `rsa`, confere a assinatura e posta a tx).
    #[tokio::test]
    async fn balance_above_u64_max_still_publishes() {
        let (node_url, state, server_handle) = start_mock_node().await;
        state.huge_balance.store(true, Ordering::SeqCst);
        let client = http_client();
        let jwk = parse_jwk(TEST_WALLET_JWK_JSON).expect("wallet de teste deve parsear");

        let tx_id = publish(&client, &node_url, &jwk, b"vault blob pequeno", &[])
            .await
            .expect("saldo enorme mas suficiente deve publicar");

        assert!(!tx_id.is_empty());
        assert_eq!(state.balance_hits.load(Ordering::SeqCst), 1);
        assert_eq!(state.tx_hits.load(Ordering::SeqCst), 1, "POST /tx deve ter sido feito");

        server_handle.abort();
    }

    #[tokio::test]
    async fn insufficient_balance_blocks_before_any_mutation() {
        let (node_url, state, server_handle) = start_mock_node().await;
        state.low_balance.store(true, Ordering::SeqCst);
        let client = http_client();
        let jwk = parse_jwk(TEST_WALLET_JWK_JSON).expect("wallet de teste deve parsear");

        // Conteúdo pequeno (single-shot) — a checagem de saldo roda pra
        // qualquer publish(), não só multi-chunk.
        let content = b"vault blob pequeno".to_vec();

        let result = publish(&client, &node_url, &jwk, &content, &[]).await;

        let err = result.expect_err("saldo zero deve falhar");
        assert!(err.contains("saldo insuficiente"), "mensagem devia mencionar saldo insuficiente: {err}");

        // A checagem acontece antes de assinar/submeter — nenhuma tx foi
        // sequer tentada.
        assert_eq!(state.price_hits.load(Ordering::SeqCst), 1);
        assert_eq!(state.balance_hits.load(Ordering::SeqCst), 1);
        assert_eq!(state.anchor_hits.load(Ordering::SeqCst), 0, "não deve buscar anchor após saldo insuficiente");
        assert_eq!(state.tx_hits.load(Ordering::SeqCst), 0, "POST /tx nunca deve ser tentado");

        server_handle.abort();
    }
}

// Mock de node pra get_tx_status especificamente — módulo separado de
// publish_resume_tests porque não precisa de nenhum dos endpoints de
// publish (/price, /tx_anchor, /tx, /chunk), só /tx/{id}/status.
#[cfg(test)]
mod get_tx_status_tests {
    use super::*;
    use axum::{extract::Path, routing::get, Router};
    use tokio::net::TcpListener;

    async fn start_mock_status_node(
        status_code: axum::http::StatusCode,
        body: Option<serde_json::Value>,
    ) -> (String, tokio::task::JoinHandle<()>) {
        async fn handler(
            axum::extract::State((status, body)): axum::extract::State<(
                axum::http::StatusCode,
                Option<serde_json::Value>,
            )>,
            Path(_tx_id): Path<String>,
        ) -> (axum::http::StatusCode, axum::Json<serde_json::Value>) {
            (status, axum::Json(body.unwrap_or(serde_json::Value::Null)))
        }

        let router = Router::new()
            .route("/tx/{tx_id}/status", get(handler))
            .with_state((status_code, body));

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind deve suceder");
        let addr = listener.local_addr().expect("addr deve resolver");
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        (format!("http://{addr}"), handle)
    }

    #[tokio::test]
    async fn status_200_confirmed_with_block_info() {
        let (node_url, handle) = start_mock_status_node(
            axum::http::StatusCode::OK,
            Some(serde_json::json!({"block_height": 42, "number_of_confirmations": 7})),
        )
        .await;

        let status = get_tx_status(&http_client(), &node_url, "abc").await.unwrap();
        assert!(status.confirmed);
        assert_eq!(status.block_height, Some(42));
        assert_eq!(status.number_of_confirmations, Some(7));
        handle.abort();
    }

    #[tokio::test]
    async fn status_202_is_pending_not_error() {
        let (node_url, handle) = start_mock_status_node(axum::http::StatusCode::ACCEPTED, None).await;
        let status = get_tx_status(&http_client(), &node_url, "abc").await.unwrap();
        assert!(!status.confirmed);
        handle.abort();
    }

    #[tokio::test]
    async fn status_404_is_pending_not_error() {
        let (node_url, handle) = start_mock_status_node(axum::http::StatusCode::NOT_FOUND, None).await;
        let status = get_tx_status(&http_client(), &node_url, "abc").await.unwrap();
        assert!(!status.confirmed);
        handle.abort();
    }

    // Regressão: antes do fix, qualquer status != 200 (incluindo 500 real do
    // node) virava confirmed=false silenciosamente, indistinguível de "ainda
    // pendente".
    #[tokio::test]
    async fn status_500_is_an_error_not_pending() {
        let (node_url, handle) =
            start_mock_status_node(axum::http::StatusCode::INTERNAL_SERVER_ERROR, None).await;
        let result = get_tx_status(&http_client(), &node_url, "abc").await;
        assert!(result.is_err(), "500 real do node deve virar Err, não confirmed=false");
        handle.abort();
    }
}

// Mock de node pra fetch_wallet_transactions — mesmo padrão de
// get_tx_status_tests, agora simulando `POST /graphql` (o corpo da
// requisição não é inspecionado, só a resposta é fixa por teste).
#[cfg(test)]
mod arweave_wallet_transactions_tests {
    use super::*;
    use axum::{routing::post, Router};
    use tokio::net::TcpListener;

    async fn start_mock_graphql_node(
        status_code: axum::http::StatusCode,
        body: serde_json::Value,
    ) -> (String, tokio::task::JoinHandle<()>) {
        async fn handler(
            axum::extract::State((status, body)): axum::extract::State<(
                axum::http::StatusCode,
                serde_json::Value,
            )>,
            _req_body: String,
        ) -> (axum::http::StatusCode, axum::Json<serde_json::Value>) {
            (status, axum::Json(body))
        }

        let router = Router::new()
            .route("/graphql", post(handler))
            .with_state((status_code, body));

        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind deve suceder");
        let addr = listener.local_addr().expect("addr deve resolver");
        let handle = tokio::spawn(async move {
            let _ = axum::serve(listener, router).await;
        });
        (format!("http://{addr}"), handle)
    }

    fn node_json(
        id: &str,
        block: serde_json::Value,
        fee_ar: &str,
        quantity_ar: &str,
        recipient: &str,
        tags: serde_json::Value,
    ) -> serde_json::Value {
        serde_json::json!({
            "id": id,
            "tags": tags,
            "block": block,
            "fee": { "ar": fee_ar },
            "quantity": { "ar": quantity_ar },
            "recipient": recipient,
        })
    }

    #[tokio::test]
    async fn parses_full_edges_with_tags_and_block() {
        let body = serde_json::json!({
            "data": {
                "transactions": {
                    "edges": [
                        { "node": node_json(
                            "tx1",
                            serde_json::json!({ "height": 100, "timestamp": 1_700_000_000 }),
                            "0.0001",
                            "0",
                            "",
                            serde_json::json!([
                                { "name": "App-Name", "value": "TruthID" },
                                { "name": "Content-Type", "value": "application/octet-stream" },
                            ]),
                        ) },
                    ]
                }
            }
        });
        let (node_url, handle) =
            start_mock_graphql_node(axum::http::StatusCode::OK, body).await;

        let txs = fetch_wallet_transactions(&http_client(), &node_url, "addr", 25)
            .await
            .unwrap();
        assert_eq!(txs.len(), 1);
        assert_eq!(txs[0].id, "tx1");
        assert_eq!(txs[0].block_height, Some(100));
        assert_eq!(txs[0].block_timestamp, Some(1_700_000_000));
        assert_eq!(txs[0].app_name.as_deref(), Some("TruthID"));
        assert_eq!(txs[0].content_type.as_deref(), Some("application/octet-stream"));
        // recipient vazio ("") vira None — data-only tx não tem destinatário.
        assert_eq!(txs[0].recipient, None);
        handle.abort();
    }

    #[tokio::test]
    async fn null_block_becomes_none_not_error() {
        let body = serde_json::json!({
            "data": {
                "transactions": {
                    "edges": [
                        { "node": node_json(
                            "tx-pending",
                            serde_json::Value::Null,
                            "0.0002",
                            "1.5",
                            "0xRecipient",
                            serde_json::json!([]),
                        ) },
                    ]
                }
            }
        });
        let (node_url, handle) =
            start_mock_graphql_node(axum::http::StatusCode::OK, body).await;

        let txs = fetch_wallet_transactions(&http_client(), &node_url, "addr", 25)
            .await
            .unwrap();
        assert_eq!(txs.len(), 1);
        assert_eq!(txs[0].block_height, None);
        assert_eq!(txs[0].block_timestamp, None);
        assert_eq!(txs[0].quantity_ar, "1.5");
        assert_eq!(txs[0].recipient.as_deref(), Some("0xRecipient"));
        handle.abort();
    }

    #[tokio::test]
    async fn empty_edges_is_ok_empty_vec() {
        let body = serde_json::json!({
            "data": { "transactions": { "edges": [] } }
        });
        let (node_url, handle) =
            start_mock_graphql_node(axum::http::StatusCode::OK, body).await;

        let txs = fetch_wallet_transactions(&http_client(), &node_url, "addr", 25)
            .await
            .unwrap();
        assert!(txs.is_empty());
        handle.abort();
    }

    #[tokio::test]
    async fn non_2xx_is_an_error() {
        let (node_url, handle) = start_mock_graphql_node(
            axum::http::StatusCode::INTERNAL_SERVER_ERROR,
            serde_json::Value::Null,
        )
        .await;

        let result = fetch_wallet_transactions(&http_client(), &node_url, "addr", 25).await;
        assert!(result.is_err(), "500 do node deve virar Err");
        handle.abort();
    }
}

// ---------------------------------------------------------------------------
// Validação de integração contra ArLocal (rede Arweave local de dev) — não
// roda no `cargo test` do dia a dia. Diferente do resto do projeto (que usa
// `tests/*.rs` como binário separado onde há esse padrão), aqui fica inline
// como `#[cfg(test)] mod` igual a todo o resto do crate — não existe
// precedente de `tests/` no projeto, e módulos não-`pub` não seriam
// alcançáveis por um binário de teste externo de qualquer forma.
//
// Como rodar manualmente:
//   1. Instalar e iniciar `arlocal@1.1.20` — a versão mais recente do pacote
//      depende de um fork via git de `avsc`, bloqueado por política
//      anti-supply-chain do npm neste ambiente (`EALLOWGIT`); 1.1.20 é a
//      última faixa que ainda resolve `arbundles` numa versão (`0.6.12`) sem
//      esse fork. Como o range `^0.6.12` do próprio `arlocal` inclui versões
//      mais novas de `arbundles` que reintroduzem o fork, é preciso fixar a
//      versão via override do npm (`overrides: { "arbundles": "0.6.12" }`
//      num `package.json` descartável) — só apontar `arlocal@1.1.20` não
//      basta.
//        npx arlocal@1.1.20
//   2. cargo test --lib arweave::arlocal_tests -- --ignored --nocapture
//
// Validado de fato contra essa versão (Sessão 185): publish + mine + status +
// fetch round-trip passou, prova que a assinatura RSA-PSS de
// `sign_transaction` é aceita por uma implementação real de node Arweave, não
// só pela verificação local. Achado real no caminho: o `last_tx`/anchor
// devolvido pelo ArLocal não é uma codificação base64url canônica (bits
// residuais não-zero no último símbolo) — por isso `signature_data` decodifica
// esse campo especificamente com `b64url_decode_lenient`, não com o decoder
// estrito usado nos campos que o próprio cliente codifica. Risco de salt
// length (PSS estrito da crate `rsa` vs. auto-detect do OpenSSL/Node)
// permanece não totalmente descartado pra mainnet: ArLocal reimplementa a
// validação de assinatura em JS, então não é garantia bit-a-bit do
// comportamento do node oficial escrito em Erlang.
#[cfg(test)]
mod arlocal_tests {
    use super::*;
    use crate::arweave::wallet::{generate_jwk, wallet_address};

    const ARLOCAL_URL: &str = "http://localhost:1984";

    async fn wait_for_arlocal(client: &reqwest::Client) -> Result<(), String> {
        for _ in 0..30 {
            if let Ok(res) = client.get(format!("{ARLOCAL_URL}/info")).send().await {
                if res.status().is_success() {
                    return Ok(());
                }
            }
            tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        }
        Err("ArLocal não respondeu em /info a tempo — está rodando em localhost:1984?".to_string())
    }

    async fn mint(client: &reqwest::Client, address: &str, winston: u64) -> Result<(), String> {
        let url = format!("{ARLOCAL_URL}/mint/{address}/{winston}");
        let res = client.get(&url).send().await.map_err(|e| e.to_string())?;
        if !res.status().is_success() {
            return Err(format!("GET /mint retornou {}", res.status()));
        }
        Ok(())
    }

    async fn mine(client: &reqwest::Client) -> Result<(), String> {
        let url = format!("{ARLOCAL_URL}/mine");
        let res = client.get(&url).send().await.map_err(|e| e.to_string())?;
        if !res.status().is_success() {
            return Err(format!("GET /mine retornou {}", res.status()));
        }
        Ok(())
    }

    /// Fluxo de ponta a ponta: gera wallet, funda via faucet, publica,
    /// minera manualmente, confirma, lê de volta — bytes idênticos aos
    /// originais. É a única validação real de que a assinatura RSA-PSS
    /// produzida por `sign_transaction` é aceita por um node Arweave de
    /// verdade (o round-trip de `verify_transaction_signature` só prova
    /// consistência interna, não aceitação pela rede).
    #[tokio::test]
    #[ignore]
    async fn publish_and_fetch_round_trip_against_arlocal() {
        let client = http_client();
        wait_for_arlocal(&client).await.expect("ArLocal deve estar rodando");

        let jwk = generate_jwk().expect("keygen deve funcionar");
        let address = wallet_address(&jwk).expect("endereço deve ser derivável");

        mint(&client, &address, 1_000_000_000_000)
            .await
            .expect("faucet deve fundar a wallet de teste");

        let content = b"vetor de teste real contra ArLocal".to_vec();
        let tx_id = publish(
            &client,
            ARLOCAL_URL,
            &jwk,
            &content,
            &[("Test".to_string(), "arweave-arlocal".to_string())],
        )
        .await
        .expect("publish deve suceder contra ArLocal");

        mine(&client).await.expect("mineração manual deve suceder");

        let status = get_tx_status(&client, ARLOCAL_URL, &tx_id)
            .await
            .expect("get_tx_status não deve falhar");
        assert!(status.confirmed, "tx deveria estar confirmada após minerar");

        let fetched = fetch_data(&client, ARLOCAL_URL, &tx_id)
            .await
            .expect("fetch_data deve suceder");
        assert_eq!(fetched, content);
    }

    /// Mesma validação de ponta a ponta, mas passando pelo wrapper de
    /// manifesto (`publish_manifest_with_jwk`) em vez de `publish` cru —
    /// confere o formato do `PublishResult` (prefixo `ar://`, `content_hash`
    /// batendo com `ipfs::keccak256_hex`) além do round-trip de bytes.
    /// `publish_vault_entry_with_jwk` delega pro mesmo core genérico, sem
    /// precisar de um teste próprio.
    #[tokio::test]
    #[ignore]
    async fn publish_manifest_round_trip_against_arlocal() {
        let client = http_client();
        wait_for_arlocal(&client).await.expect("ArLocal deve estar rodando");

        let jwk = generate_jwk().expect("keygen deve funcionar");
        let address = wallet_address(&jwk).expect("endereço deve ser derivável");

        mint(&client, &address, 1_000_000_000_000)
            .await
            .expect("faucet deve fundar a wallet de teste");

        let content = b"manifesto de teste contra ArLocal".to_vec();
        let result = publish_manifest_with_jwk(&client, ARLOCAL_URL, &jwk, &content)
            .await
            .expect("publish_manifest_with_jwk deve suceder contra ArLocal");

        assert!(result.cid.starts_with("ar://"), "cid deveria vir prefixado ar://, veio: {}", result.cid);
        assert_eq!(result.content_hash, crate::ipfs::keccak256_hex(&content));
        assert_eq!(result.providers_ok, vec!["arweave".to_string()]);
        assert!(result.providers_failed.is_empty());

        mine(&client).await.expect("mineração manual deve suceder");

        let tx_id = result.cid.strip_prefix("ar://").unwrap();
        let status = get_tx_status(&client, ARLOCAL_URL, tx_id)
            .await
            .expect("get_tx_status não deve falhar");
        assert!(status.confirmed, "tx deveria estar confirmada após minerar");

        let fetched = fetch_data(&client, ARLOCAL_URL, tx_id)
            .await
            .expect("fetch_data deve suceder");
        assert_eq!(fetched, content);
    }

    /// Conteúdo real >256KiB — só isso exercita o caminho novo
    /// (`submit_transaction_no_data` + loop sequencial de `submit_chunk`).
    /// Os dois testes acima só cobrem o caminho inline (`POST /tx` com
    /// `data`), que continua existindo pra conteúdo pequeno. `GET /{id}`
    /// (`fetch_data`, sem mudança) precisa remontar os chunks corretamente
    /// no ArLocal — não é garantido a priori, é o que este teste prova.
    #[tokio::test]
    #[ignore]
    async fn publish_multi_chunk_content_round_trip_against_arlocal() {
        let client = http_client();
        wait_for_arlocal(&client).await.expect("ArLocal deve estar rodando");

        let jwk = generate_jwk().expect("keygen deve funcionar");
        let address = wallet_address(&jwk).expect("endereço deve ser derivável");

        mint(&client, &address, 100_000_000_000_000)
            .await
            .expect("faucet deve fundar a wallet de teste");

        // Mesmo tamanho de cross_checked_multi_chunk_root em merkle.rs: 3
        // chunks reais (256KiB + ~128KiB + ~128KiB rebalanceados), sem
        // trailing vazio. Conteúdo não-uniforme (não é só um byte repetido)
        // pra parecer mais com um documento real.
        let size = merkle::MAX_CHUNK_SIZE * 2 + 500;
        let content: Vec<u8> = (0..size).map(|i| (i % 251) as u8).collect();

        let tx_id = publish(
            &client,
            ARLOCAL_URL,
            &jwk,
            &content,
            &[("Test".to_string(), "arweave-multi-chunk".to_string())],
        )
        .await
        .expect("publish multi-chunk deve suceder contra ArLocal");

        mine(&client).await.expect("mineração manual deve suceder");

        let status = get_tx_status(&client, ARLOCAL_URL, &tx_id)
            .await
            .expect("get_tx_status não deve falhar");
        assert!(status.confirmed, "tx deveria estar confirmada após minerar");

        let fetched = fetch_data(&client, ARLOCAL_URL, &tx_id)
            .await
            .expect("fetch_data deve suceder");
        assert_eq!(fetched.len(), content.len());
        assert_eq!(fetched, content);
    }

    /// Conteúdo múltiplo exato de `MAX_CHUNK_SIZE` (2x) — depois do descarte
    /// do chunk final vazio (achado #1 do plano), sobram exatamente 2 chunks
    /// reais, ainda `> 1` (então ainda toma o caminho em chunks, diferente
    /// do caso de 1x MAX_CHUNK_SIZE que cai no caminho inline). Prova contra
    /// um node real que o descarte não deixa nenhum chunk vazio na fila de
    /// upload nesse caso combinado.
    #[tokio::test]
    #[ignore]
    async fn publish_exact_double_max_chunk_size_round_trip_against_arlocal() {
        let client = http_client();
        wait_for_arlocal(&client).await.expect("ArLocal deve estar rodando");

        let jwk = generate_jwk().expect("keygen deve funcionar");
        let address = wallet_address(&jwk).expect("endereço deve ser derivável");

        mint(&client, &address, 100_000_000_000_000)
            .await
            .expect("faucet deve fundar a wallet de teste");

        let size = merkle::MAX_CHUNK_SIZE * 2;
        let content: Vec<u8> = (0..size).map(|i| (i % 199) as u8).collect();

        let tx_id = publish(
            &client,
            ARLOCAL_URL,
            &jwk,
            &content,
            &[("Test".to_string(), "arweave-exact-double-chunk".to_string())],
        )
        .await
        .expect("publish deve suceder contra ArLocal");

        mine(&client).await.expect("mineração manual deve suceder");

        let status = get_tx_status(&client, ARLOCAL_URL, &tx_id)
            .await
            .expect("get_tx_status não deve falhar");
        assert!(status.confirmed, "tx deveria estar confirmada após minerar");

        let fetched = fetch_data(&client, ARLOCAL_URL, &tx_id)
            .await
            .expect("fetch_data deve suceder");
        assert_eq!(fetched, content);
    }

    /// Mesma validação de `publish_multi_chunk_content_round_trip_against_arlocal`
    /// (conteúdo real >256KiB, exercita o upload em chunks), mas passando pelo
    /// wrapper de documentos (`publish_document_with_jwk`) em vez de `publish`
    /// cru — confere o `PublishResult` (mesmo shape de `publish_manifest_with_jwk`)
    /// além do round-trip de bytes. É o caminho que `vault_publish` agora usa
    /// pra documentos anexados do vault.
    #[tokio::test]
    #[ignore]
    async fn publish_vault_document_round_trip_against_arlocal() {
        let client = http_client();
        wait_for_arlocal(&client).await.expect("ArLocal deve estar rodando");

        let jwk = generate_jwk().expect("keygen deve funcionar");
        let address = wallet_address(&jwk).expect("endereço deve ser derivável");

        mint(&client, &address, 100_000_000_000_000)
            .await
            .expect("faucet deve fundar a wallet de teste");

        let size = merkle::MAX_CHUNK_SIZE * 2 + 500;
        let content: Vec<u8> = (0..size).map(|i| (i % 233) as u8).collect();

        let result = publish_document_with_jwk(
            &client,
            ARLOCAL_URL,
            &jwk,
            &content,
            "comprovante.pdf",
            "application/pdf",
        )
        .await
        .expect("publish_document_with_jwk deve suceder contra ArLocal");

        assert!(result.cid.starts_with("ar://"), "cid deveria vir prefixado ar://, veio: {}", result.cid);
        assert_eq!(result.content_hash, crate::ipfs::keccak256_hex(&content));
        assert_eq!(result.providers_ok, vec!["arweave".to_string()]);
        assert!(result.providers_failed.is_empty());

        mine(&client).await.expect("mineração manual deve suceder");

        let tx_id = result.cid.strip_prefix("ar://").unwrap();
        let status = get_tx_status(&client, ARLOCAL_URL, tx_id)
            .await
            .expect("get_tx_status não deve falhar");
        assert!(status.confirmed, "tx deveria estar confirmada após minerar");

        let fetched = fetch_data(&client, ARLOCAL_URL, tx_id)
            .await
            .expect("fetch_data deve suceder");
        assert_eq!(fetched.len(), content.len());
        assert_eq!(fetched, content);
    }
}
