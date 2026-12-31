//! Provider Arweave do Vault (P87): cada entrada vira um blob cifrado próprio
//! no Arweave e o ponteiro on-chain aponta pra um manifesto pequeno
//! (`entryId -> {cid, contentHash, updatedAt}`).
//!
//! O corpo de `publish` veio de `vault_publish` em `lib.rs` quando a abstração
//! de provider foi criada.

use super::VaultStorageProvider;
use crate::{arweave, vault};

pub(crate) struct ArweaveProvider;

/// Grava só o ponteiro de um documento recém-enviado, sobre o cofre como está
/// no disco agora: a cópia da publicação é anterior ao upload. Não grava se a
/// entrada sumiu ou se o arquivo foi trocado nesse meio-tempo. Sem cópia local
/// (ou sem conseguir lê-la) grava: o envio já foi pago, e a próxima publicação
/// confere o hash.
fn record_pin(
    entry_id: &str,
    pinned: &crate::PublishResult,
    read_blob: &impl Fn(&str) -> Result<Option<Vec<u8>>, String>,
    load: &impl Fn() -> Result<vault::Vault, String>,
    save: &impl Fn(&vault::Vault) -> Result<(), String>,
) -> Result<(), String> {
    let _guard = vault::lock_vault();
    let replaced = matches!(
        read_blob(entry_id),
        Ok(Some(blob)) if vault::document_needs_pin(&blob, Some(&pinned.content_hash))
    );
    if replaced {
        return Ok(());
    }
    let mut current = load()?;
    let Some(doc) = current
        .entries
        .iter_mut()
        .find(|e| e.id == entry_id)
        .and_then(|e| e.document.as_mut())
    else {
        return Ok(());
    };
    doc.cid = Some(pinned.cid.clone());
    doc.content_hash = Some(pinned.content_hash.clone());
    save(&current)
}

/// Grava o manifesto local e só então faz o upload dele (pago): se a
/// gravação falhar, o upload do manifesto não acontece (as entradas já
/// enviadas antes continuam pagas nesta tentativa); se o upload falhar depois,
/// o manifesto local já fica gravado para o próximo publish.
async fn publish_manifest_after_save<S, U, F>(
    save: S,
    upload: U,
) -> Result<crate::PublishResult, String>
where
    S: FnOnce() -> Result<(), String>,
    U: FnOnce() -> F,
    F: std::future::Future<Output = Result<crate::PublishResult, String>>,
{
    let result = upload().await?;
    save()?;
    Ok(result)
}

/// Refs do último manifesto que se pode reaproveitar: a entrada ainda existe
/// no cofre e o blob em cache ainda bate com [matches]. Refs de entrada
/// apagada ou de tentativa que não virou publicação ficam de fora.
fn verified_entry_refs(
    entries: &[vault::VaultEntry],
    last: Option<vault::VaultManifest>,
    matches: impl Fn(&str, &vault::VaultEntry, &str) -> Result<bool, String>,
) -> Result<std::collections::HashMap<String, vault::ManifestEntryRef>, String> {
    let mut refs = std::collections::HashMap::new();
    let Some(last) = last else {
        return Ok(refs);
    };
    let by_id: std::collections::HashMap<&str, &vault::VaultEntry> =
        entries.iter().map(|e| (e.id.as_str(), e)).collect();
    for (id, entry_ref) in last.entries {
        let Some(entry) = by_id.get(id.as_str()) else {
            continue;
        };
        if matches(&id, entry, &entry_ref.content_hash)? {
            refs.insert(id, entry_ref);
        }
    }
    Ok(refs)
}

/// Monta os refs do manifesto: reaproveita os verificados por
/// [verified_entry_refs] e envia (pago) o que falta. Devolve o mapa completo
/// pro manifesto desta publicação.
async fn publish_entries<M, W, U, F>(
    entries: &[vault::VaultEntry],
    last: Option<vault::VaultManifest>,
    matches: M,
    write: W,
    upload: U,
) -> Result<std::collections::HashMap<String, vault::ManifestEntryRef>, String>
where
    M: Fn(&str, &vault::VaultEntry, &str) -> Result<bool, String>,
    W: Fn(&str, &vault::VaultEntry) -> Result<Vec<u8>, String>,
    U: Fn(Vec<u8>) -> F,
    F: std::future::Future<Output = Result<crate::PublishResult, String>>,
{
    let mut entry_refs = verified_entry_refs(entries, last, matches)?;
    for entry in entries {
        if entry_refs.contains_key(&entry.id) {
            continue;
        }
        let blob = write(&entry.id, entry)?;
        let result = upload(blob).await?;
        entry_refs.insert(
            entry.id.clone(),
            vault::ManifestEntryRef {
                cid: result.cid,
                content_hash: result.content_hash,
                updated_at: entry.updated_at,
            },
        );
    }
    Ok(entry_refs)
}

/// Envia os documentos que mudaram e guarda o ponteiro de cada um, na cópia
/// `v` (o que esta publicação enviou) e no cofre em disco.
async fn pin_documents<U, F>(
    v: &mut vault::Vault,
    read_blob: impl Fn(&str) -> Result<Option<Vec<u8>>, String>,
    upload: U,
    load: impl Fn() -> Result<vault::Vault, String>,
    save: impl Fn(&vault::Vault) -> Result<(), String>,
) -> Result<(), String>
where
    U: Fn(Vec<u8>, String, String) -> F,
    F: std::future::Future<Output = Result<crate::PublishResult, String>>,
{
    for i in 0..v.entries.len() {
        let entry_id = v.entries[i].id.clone();
        let Some(doc) = &v.entries[i].document else {
            continue;
        };
        let Some(local_blob) = read_blob(&entry_id)? else {
            continue;
        };
        if !vault::document_needs_pin(&local_blob, doc.content_hash.as_deref()) {
            continue;
        }
        let file_name = doc.file_name.clone();
        let mime_type = doc.mime_type.clone();
        let result = upload(local_blob, file_name, mime_type).await?;
        let doc = v.entries[i].document.as_mut().expect("checked above");
        doc.cid = Some(result.cid.clone());
        doc.content_hash = Some(result.content_hash.clone());
        // Grava logo após cada documento pra não perder o CID de um publish
        // já pago em AR real se um documento seguinte falhar no meio do loop
        // (o AR gasto no anterior já está on-chain de qualquer forma).
        record_pin(&entry_id, &result, &read_blob, &load, &save)?;
    }
    Ok(())
}

impl VaultStorageProvider for ArweaveProvider {
    async fn publish(&self, v: &mut vault::Vault) -> Result<crate::PublishResult, String> {
        pin_documents(
            v,
            vault::read_document_blob,
            |blob: Vec<u8>, file_name: String, mime_type: String| async move {
                arweave::publish_document(&blob, &file_name, &mime_type).await
            },
            vault::load,
            vault::save,
        )
        .await?;

        let entry_refs = publish_entries(
            &v.entries,
            vault::load_last_manifest()?,
            vault::entry_blob_matches_ref,
            vault::write_entry_blob,
            |blob| async move { arweave::publish_vault_entry(&blob).await },
        )
        .await?;

        let manifest = vault::build_manifest(v, &entry_refs);
        let manifest_blob = vault::encrypt_manifest(&manifest)?;
        let result = publish_manifest_after_save(
            || vault::save_last_manifest(&manifest),
            || arweave::publish_manifest(&manifest_blob),
        )
        .await?;

        // Fase 15.8: normaliza card_number/cvv pra texto plano antes de marcar
        // publicado — crítico pra corretude do diff de pending_changes(), que
        // sempre compara contra load() (também em claro). Sem isso, o snapshot
        // guardaria os campos cifrados (nonce novo a cada save), e qualquer
        // vault com cartão veria "pendência fantasma" pra sempre.
        vault::decrypt_card_fields_in_place(v);
        vault::mark_published(v.version, v)?;
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::cell::{Cell, RefCell};
    use std::collections::HashMap;

    fn document_entry(id: &str) -> serde_json::Value {
        json!({
            "id": id, "site": "Contrato", "url": "", "username": "", "password": "",
            "notes": "", "type": "document", "created_at": 1, "updated_at": 1,
            "document": {
                "name": "Contrato", "file_name": format!("{id}.pdf"),
                "file_size_bytes": 3, "mime_type": "application/pdf"
            }
        })
    }

    /// Cofre "em disco" e cache de documentos, os dois em memória.
    struct Disk {
        vault: RefCell<vault::Vault>,
        blobs: RefCell<HashMap<String, Vec<u8>>>,
        /// Cada leitura ou gravação do cofre feita durante a publicação, com a
        /// tomada da trava em que aconteceu.
        accesses: RefCell<Vec<(&'static str, Option<u32>)>>,
        uploads: RefCell<Vec<(String, String)>>,
        unreadable_blobs: Cell<bool>,
    }

    impl Disk {
        fn with_documents(ids: &[&str]) -> Self {
            let entries: Vec<_> = ids.iter().map(|id| document_entry(id)).collect();
            let vault = serde_json::from_value(json!({ "version": 1, "entries": entries }))
                .expect("cofre de teste");
            let blobs = ids
                .iter()
                .map(|id| (id.to_string(), id.as_bytes().to_vec()))
                .collect();
            Disk {
                vault: RefCell::new(vault),
                blobs: RefCell::new(blobs),
                accesses: RefCell::new(Vec::new()),
                uploads: RefCell::new(Vec::new()),
                unreadable_blobs: Cell::new(false),
            }
        }

        fn record(&self, access: &'static str) {
            let lock = vault::vault_lock_held_by_this_thread();
            self.accesses.borrow_mut().push((access, lock));
        }

        /// Publica a partir da cópia lida agora. `during` roda no meio do
        /// upload de cada documento, com o número dele, e pode fazê-lo falhar.
        async fn pin(
            &self,
            during: impl Fn(&Disk, u32) -> Result<(), String>,
        ) -> (vault::Vault, Result<(), String>) {
            let mut copy = self.vault.borrow().clone();
            let count = Cell::new(0);
            let outcome = pin_documents(
                &mut copy,
                |id| {
                    self.record("blob");
                    if self.unreadable_blobs.get() {
                        return Err("disco".to_string());
                    }
                    Ok(self.blobs.borrow().get(id).cloned())
                },
                |blob, name, mime| {
                    count.set(count.get() + 1);
                    self.uploads.borrow_mut().push((name.clone(), mime));
                    let result = during(self, count.get()).map(|()| crate::PublishResult {
                        cid: format!("ar://{name}"),
                        content_hash: crate::ipfs::keccak256_hex(&blob),
                        providers_ok: vec![],
                        providers_failed: vec![],
                    });
                    async move { result }
                },
                || {
                    self.record("load");
                    Ok(self.vault.borrow().clone())
                },
                |v| {
                    self.record("save");
                    *self.vault.borrow_mut() = v.clone();
                    Ok(())
                },
            )
            .await;
            (copy, outcome)
        }

        fn cid(&self, id: &str) -> Option<String> {
            cid_of(&self.vault.borrow(), id)
        }
    }

    fn cid_of(v: &vault::Vault, id: &str) -> Option<String> {
        let entry = v.entries.iter().find(|e| e.id == id).expect("entrada");
        entry.document.as_ref().expect("documento").cid.clone()
    }

    #[tokio::test]
    async fn a_password_saved_during_the_upload_survives() {
        let disk = Disk::with_documents(&["doc"]);
        let (_, outcome) = disk
            .pin(|disk, _| {
                let mut new = disk.vault.borrow().entries[0].clone();
                new.id = "senha".to_string();
                new.document = None;
                new.password = "nova".to_string();
                disk.vault.borrow_mut().entries.push(new);
                Ok(())
            })
            .await;
        outcome.unwrap();
        let ids: Vec<_> = disk
            .vault
            .borrow()
            .entries
            .iter()
            .map(|e| e.id.clone())
            .collect();
        assert_eq!(ids, ["doc", "senha"]);
        assert_eq!(disk.cid("doc").as_deref(), Some("ar://doc.pdf"));
    }

    #[tokio::test]
    async fn a_rename_during_the_upload_keeps_the_new_name() {
        let disk = Disk::with_documents(&["doc"]);
        let (copy, outcome) = disk
            .pin(|disk, _| {
                disk.vault.borrow_mut().entries[0].site = "Contrato 2026".to_string();
                Ok(())
            })
            .await;
        outcome.unwrap();
        assert_eq!(disk.vault.borrow().entries[0].site, "Contrato 2026");
        assert_eq!(disk.cid("doc").as_deref(), Some("ar://doc.pdf"));
        // A cópia retrata o que subiu: o nome novo aparece depois como pendente.
        assert_eq!(copy.entries[0].site, "Contrato");
    }

    #[tokio::test]
    async fn an_entry_deleted_during_the_upload_stays_deleted() {
        let disk = Disk::with_documents(&["doc"]);
        let (copy, outcome) = disk
            // Como em `vault_delete_entry`: a cópia local do documento fica.
            .pin(|disk, _| {
                disk.vault.borrow_mut().entries.clear();
                Ok(())
            })
            .await;
        outcome.unwrap();
        assert!(disk.vault.borrow().entries.is_empty());
        assert_eq!(cid_of(&copy, "doc").as_deref(), Some("ar://doc.pdf"));
    }

    #[tokio::test]
    async fn a_file_replaced_during_the_upload_does_not_get_the_old_pointer() {
        let disk = Disk::with_documents(&["doc"]);
        let (copy, outcome) = disk
            .pin(|disk, _| {
                disk.blobs
                    .borrow_mut()
                    .insert("doc".to_string(), b"outro".to_vec());
                Ok(())
            })
            .await;
        outcome.unwrap();
        assert_eq!(disk.cid("doc"), None);
        assert_eq!(cid_of(&copy, "doc").as_deref(), Some("ar://doc.pdf"));
    }

    #[tokio::test]
    async fn without_edits_the_pointer_reaches_the_disk_and_the_copy() {
        let disk = Disk::with_documents(&["doc"]);
        let (copy, outcome) = disk.pin(|_, _| Ok(())).await;
        outcome.unwrap();
        assert_eq!(disk.cid("doc").as_deref(), Some("ar://doc.pdf"));
        assert_eq!(cid_of(&copy, "doc").as_deref(), Some("ar://doc.pdf"));
    }

    #[tokio::test]
    async fn a_failing_second_upload_keeps_the_first_pointer() {
        let disk = Disk::with_documents(&["a", "b"]);
        let (_, outcome) = disk
            .pin(|_, n| {
                if n == 2 {
                    Err("sem rede".to_string())
                } else {
                    Ok(())
                }
            })
            .await;
        assert_eq!(outcome.unwrap_err(), "sem rede");
        assert_eq!(disk.cid("a").as_deref(), Some("ar://a.pdf"));
        assert_eq!(disk.cid("b"), None);
    }

    #[tokio::test]
    async fn the_pointer_is_saved_under_the_vault_lock() {
        let disk = Disk::with_documents(&["doc"]);
        let (_, outcome) = disk.pin(|_, _| Ok(())).await;
        outcome.unwrap();
        let accesses = disk.accesses.borrow();
        let names: Vec<_> = accesses.iter().map(|(name, _)| *name).collect();
        // A 1ª leitura do arquivo decide o envio; as três seguintes são a
        // conferência e a gravação, que têm de estar numa só tomada da trava.
        assert_eq!(names, ["blob", "blob", "load", "save"]);
        assert_eq!(accesses[0].1, None);
        assert!(accesses[1].1.is_some(), "{accesses:?}");
        assert_eq!(accesses[2].1, accesses[1].1, "{accesses:?}");
        assert_eq!(accesses[3].1, accesses[1].1, "{accesses:?}");
    }

    #[tokio::test]
    async fn a_missing_local_copy_does_not_discard_the_paid_pointer() {
        let disk = Disk::with_documents(&["doc"]);
        let (_, outcome) = disk
            .pin(|disk, _| {
                disk.blobs.borrow_mut().clear();
                Ok(())
            })
            .await;
        outcome.unwrap();
        assert_eq!(disk.cid("doc").as_deref(), Some("ar://doc.pdf"));
    }

    #[tokio::test]
    async fn an_unreadable_local_copy_does_not_discard_the_paid_pointer() {
        let disk = Disk::with_documents(&["doc"]);
        let (_, outcome) = disk
            .pin(|disk, _| {
                disk.unreadable_blobs.set(true);
                Ok(())
            })
            .await;
        outcome.unwrap();
        assert_eq!(disk.cid("doc").as_deref(), Some("ar://doc.pdf"));
    }

    #[tokio::test]
    async fn a_replaced_file_is_uploaded_again_over_the_old_pointer() {
        let disk = Disk::with_documents(&["doc"]);
        disk.pin(|_, _| Ok(())).await.1.unwrap();
        disk.blobs
            .borrow_mut()
            .insert("doc".to_string(), b"outro".to_vec());
        let (copy, outcome) = disk.pin(|_, _| Ok(())).await;
        outcome.unwrap();
        assert_eq!(disk.uploads.borrow().len(), 2);
        let hash = crate::ipfs::keccak256_hex(b"outro");
        for v in [&copy, &*disk.vault.borrow()] {
            let document = v.entries[0].document.as_ref().expect("documento");
            assert_eq!(document.content_hash.as_deref(), Some(hash.as_str()));
        }
    }

    #[tokio::test]
    async fn publishing_again_uploads_nothing() {
        let disk = Disk::with_documents(&["doc"]);
        let (copy, first) = disk.pin(|_, _| Ok(())).await;
        first.unwrap();
        let hash = crate::ipfs::keccak256_hex(b"doc");
        for v in [&copy, &*disk.vault.borrow()] {
            let document = v.entries[0].document.as_ref().expect("documento");
            assert_eq!(document.content_hash.as_deref(), Some(hash.as_str()));
        }
        let (_, second) = disk.pin(|_, _| Ok(())).await;
        second.unwrap();
        assert_eq!(
            *disk.uploads.borrow(),
            [("doc.pdf".to_string(), "application/pdf".to_string())]
        );
    }

    #[tokio::test]
    async fn the_manifest_is_saved_before_the_paid_upload() {
        use std::rc::Rc;

        let events = Rc::new(RefCell::new(Vec::<&'static str>::new()));
        let save_events = events.clone();
        let upload_events = events.clone();
        let outcome = publish_manifest_after_save(
            move || {
                save_events.borrow_mut().push("save");
                Ok(())
            },
            move || async move {
                upload_events.borrow_mut().push("upload");
                Ok(crate::PublishResult {
                    cid: "ar://manifest".to_string(),
                    content_hash: "0xmanifest".to_string(),
                    providers_ok: vec![],
                    providers_failed: vec![],
                })
            },
        )
        .await;
        outcome.unwrap();
        assert_eq!(*events.borrow(), ["save", "upload"]);
    }

    #[tokio::test]
    async fn a_failed_manifest_save_does_not_pay_for_the_upload() {
        let uploads = Cell::new(0);
        let outcome = publish_manifest_after_save(
            || Err("disco cheio".to_string()),
            || async {
                uploads.set(uploads.get() + 1);
                Ok(crate::PublishResult {
                    cid: "ar://manifest".to_string(),
                    content_hash: "0xmanifest".to_string(),
                    providers_ok: vec![],
                    providers_failed: vec![],
                })
            },
        )
        .await;
        assert_eq!(outcome.unwrap_err(), "disco cheio");
        assert_eq!(uploads.get(), 0);
    }

    #[tokio::test]
    async fn publish_entries_drops_removed_and_stale_refs_and_uploads_the_rest() {
        use std::rc::Rc;

        let entry = |id: &str, updated_at: u64| -> vault::VaultEntry {
            serde_json::from_value(json!({
                "id": id, "site": format!("{id}.com"), "url": "",
                "username": "u", "password": "p", "notes": "",
                "created_at": 1, "updated_at": updated_at
            }))
            .unwrap()
        };
        let entries = vec![entry("verified", 1), entry("stale", 2), entry("new", 3)];
        let mut last_entries = HashMap::new();
        last_entries.insert(
            "verified".to_string(),
            vault::ManifestEntryRef {
                cid: "ar://verified-old".to_string(),
                content_hash: "0xh-verified".to_string(),
                updated_at: 1,
            },
        );
        last_entries.insert(
            "stale".to_string(),
            vault::ManifestEntryRef {
                cid: "ar://stale-old".to_string(),
                content_hash: "0xh-stale-old".to_string(),
                updated_at: 2,
            },
        );
        last_entries.insert(
            "deleted".to_string(),
            vault::ManifestEntryRef {
                cid: "ar://deleted".to_string(),
                content_hash: "0xh-deleted".to_string(),
                updated_at: 1,
            },
        );
        let last = vault::VaultManifest {
            version: 1,
            vault_version: 1,
            entries: last_entries,
            profile_names: vec![],
            device_permissions: vec![],
        };
        let uploads = Rc::new(RefCell::new(Vec::<String>::new()));
        let uploader = uploads.clone();
        let refs = publish_entries(
            &entries,
            Some(last),
            |id, _entry, hash| Ok(id == "verified" && hash == "0xh-verified"),
            |id, _entry| Ok(format!("blob-{id}").into_bytes()),
            move |blob| {
                let uploader = uploader.clone();
                async move {
                    let text = String::from_utf8(blob).unwrap();
                    uploader.borrow_mut().push(text.clone());
                    Ok(crate::PublishResult {
                        cid: format!("ar://{text}"),
                        content_hash: format!("0xh-{text}"),
                        providers_ok: vec![],
                        providers_failed: vec![],
                    })
                }
            },
        )
        .await
        .unwrap();

        assert_eq!(*uploads.borrow(), ["blob-stale", "blob-new"]);
        let mut ids: Vec<_> = refs.keys().cloned().collect();
        ids.sort();
        assert_eq!(ids, ["new", "stale", "verified"]);
        assert_eq!(refs["verified"].cid, "ar://verified-old");
        assert_eq!(refs["verified"].content_hash, "0xh-verified");
        assert_eq!(refs["stale"].cid, "ar://blob-stale");
        assert_eq!(refs["stale"].content_hash, "0xh-blob-stale");
        assert_eq!(refs["new"].cid, "ar://blob-new");
        assert_eq!(refs["new"].updated_at, 3);
    }

    // `publish` liga as peças de verdade; só o texto prova, porque ela fala com
    // o disco e com a rede.
    #[test]
    fn publish_wires_the_real_disk_and_upload_into_pin_documents() {
        let source = include_str!("arweave_provider.rs").replace("\r\n", "\n");
        let start = source.find("async fn publish(&self").expect("publish");
        let body = &source[start..];
        // O corpo inteiro: nenhum `vault::save` pode voltar mais abaixo.
        let body: String = body[..body.find("\n    }\n").expect("fim de publish")]
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .flat_map(str::split_whitespace)
            .collect();
        assert!(
            body.contains(
                "pin_documents(v,vault::read_document_blob,\
                 |blob:Vec<u8>,file_name:String,mime_type:String|asyncmove{\
                 arweave::publish_document(&blob,&file_name,&mime_type).await},\
                 vault::load,vault::save,).await?;"
            ),
            "{body}"
        );
        assert!(!body.contains("vault::save("), "{body}");
        assert!(
            body.contains(
                "publish_entries(&v.entries,vault::load_last_manifest()?,\
                 vault::entry_blob_matches_ref,vault::write_entry_blob,\
                 |blob|asyncmove{arweave::publish_vault_entry(&blob).await},).await?;"
            ),
            "{body}"
        );
        assert!(
            body.contains(
                "publish_manifest_after_save(\
                 ||vault::save_last_manifest(&manifest),\
                 ||arweave::publish_manifest(&manifest_blob),).await?;"
            ),
            "{body}"
        );
    }
}
