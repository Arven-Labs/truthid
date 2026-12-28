import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import type { Address } from "viem";
import {
  useIncomingVaultEditRequest,
  type IncomingVaultEditRequest,
  type VaultEditEntryProposal,
} from "../hooks/useIncomingVaultEditRequest";
import { useRequestExpiry } from "../hooks/useRequestExpiry";
import { publishVaultViaDeviceKey } from "../services/vaultPublishViaDeviceKey";
import { ensureVaultHistoryHasRoom } from "../services/vaultHistoryCheck";
import { respondToRequest } from "../services/respondToRequest";
import type { VaultEntry } from "../types";

// Os 5 campos que a proposta grava por cima da entrada atual, com o rótulo de cada um.
const PROPOSED_FIELDS = [
  ["site", "vaultEditApprovalModal.fieldSite"],
  ["url", "vaultEditApprovalModal.fieldUrl"],
  ["username", "vaultEditApprovalModal.fieldUsername"],
  ["password", "vaultEditApprovalModal.fieldPassword"],
  ["notes", "vaultEditApprovalModal.fieldNotes"],
] as const;

// Nomes de campo e a data: o estado da tela não guarda nenhum valor lido do cofre.
type Difference =
  | "gone"
  | { labels: (typeof PROPOSED_FIELDS)[number][1][]; updatedAt: number };

function difference(proposal: VaultEditEntryProposal, existing: VaultEntry | undefined): Difference {
  if (!existing) return "gone";
  return {
    labels: PROPOSED_FIELDS.filter(([field]) => proposal[field] !== existing[field]).map(
      ([, label]) => label,
    ),
    updatedAt: existing.updated_at,
  };
}

/**
 * Aprovação de /truthid/v1/vault-edit — propostas de credencial nova vindas
 * da extensão de navegador (item 6 do roadmap, Sessão 134). Ao contrário do
 * /pin, toda proposta pede aprovação (sem cota) e o merge+publicação
 * acontece aqui mesmo, no clique — reaproveitando os 2 comandos que o botão
 * "Publicar via device key" (VaultManagement.tsx) já usa.
 */
export function VaultEditApprovalModal({
  smartAccountAddress,
  onVaultChanged,
}: {
  smartAccountAddress?: Address | null;
  onVaultChanged?: () => void;
}) {
  const { t } = useTranslation();
  const { request, clear } = useIncomingVaultEditRequest();
  // Sync em lote (P29): visibilidade de senha é por item, não mais um único
  // booleano — um Set dos índices que o usuário revelou.
  const [visiblePasswords, setVisiblePasswords] = useState<Set<number>>(new Set());
  const [stage, setStage] = useState<"idle" | "publishing" | "error">("idle");
  const [error, setError] = useState<string | null>(null);
  const expired = useRequestExpiry(request?.expiresAtMs ?? null);
  // Comparação das edições com o cofre; `differences: null` = não deu para ler.
  const [comparison, setComparison] = useState<{
    request: IncomingVaultEditRequest;
    differences: (Difference | null)[] | null;
  } | null>(null);
  const [rereadCount, setRereadCount] = useState(0);
  // Propostas deste pedido que já foram gravadas no cofre.
  const [saved, setSaved] = useState<{ request: IncomingVaultEditRequest; indexes: Set<number> } | null>(null);

  // Quando o pedido muda (novo ou cancelado), reseta o estado do modal.
  useEffect(() => {
    if (!request) { setVisiblePasswords(new Set()); setStage("idle"); setError(null); setComparison(null); setSaved(null); }
  }, [request]);

  // A extensão manda os 5 campos como os conhecia: antes de aprovar, a pessoa
  // vê quais vão substituir os do cofre. A gravação relê o cofre por conta própria.
  useEffect(() => {
    if (!request?.entries.some((p) => p.targetEntryId)) return;
    let discarded = false;
    invoke<{ entries: VaultEntry[] }>("vault_load_all")
      .then((loaded) => {
        const byId = new Map(loaded.entries.map((e) => [e.id, e]));
        const differences = request.entries.map((p) =>
          p.targetEntryId ? difference(p, byId.get(p.targetEntryId)) : null,
        );
        if (!discarded) setComparison({ request, differences });
      })
      .catch(() => {
        if (!discarded) setComparison({ request, differences: null });
      });
    return () => { discarded = true; };
  }, [request, rereadCount]);

  function togglePasswordVisible(index: number) {
    setVisiblePasswords((prev) => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  }

  if (!request) return null;

  // Compara de novo com o cofre; Aprovar espera.
  function reread() {
    setComparison(null);
    setRereadCount((n) => n + 1);
  }

  async function handleApprove() {
    if (!request) return;
    if (!smartAccountAddress) {
      setError(t("vaultEditApprovalModal.cannotPublishNoIdentity"));
      setStage("error");
      return;
    }
    setStage("publishing");
    setError(null);
    const written = new Set(saved?.request === request ? saved.indexes : []);
    try {
      // Sync em lote (P29): persiste cada proposta localmente primeiro, e só
      // publica UMA vez no fim — reaproveita exatamente o mesmo caminho de
      // publish de sempre, só que cobrindo N entradas em vez de 1.
      //
      // P92: com o histórico on-chain cheio a publicação é recusada, e o upsert
      // abaixo grava entrada NOVA (id vazio) a cada clique em Aprovar. Recusa
      // antes de gravar qualquer coisa. A checagem também roda dentro de
      // `publishVaultViaDeviceKey` (protege o upload): as duas são de propósito.
      await ensureVaultHistoryHasRoom(smartAccountAddress);

      // P121: `vault_upsert_entry` troca a entrada INTEIRA (`Vault::upsert`), e
      // a extensão só conhece site/url/usuário/senha/notas. Para editar uma
      // entrada existente, lê o cofre uma vez (antes de gravar qualquer coisa:
      // se a leitura falhar, nada é gravado) e mescla por cima da entrada
      // atual, preservando TOTP, perfis, favorito, passkey e tipo (as datas
      // quem renova é o `Vault::upsert`).
      const hasEdits = request.entries.some((p) => p.targetEntryId);
      const existingById = new Map<string, VaultEntry>();
      if (hasEdits) {
        const loaded = await invoke<{ entries: VaultEntry[] }>("vault_load_all");
        for (const existing of loaded.entries) existingById.set(existing.id, existing);
      }

      // O que a tela mostrou ainda vale? Confere tudo antes da 1ª gravação. Sem
      // comparação (a leitura para mostrar falhou), segue como antes.
      const shown = comparison?.request === request ? comparison.differences : null;
      const changed = request.entries.some((proposal, index) => {
        const seen = shown?.[index];
        if (!proposal.targetEntryId || !seen) return false;
        const now = existingById.get(proposal.targetEntryId)?.updated_at;
        return now !== (seen === "gone" ? undefined : seen.updatedAt);
      });
      if (changed) {
        setError(t("vaultEditApprovalModal.changedWhileOpen"));
        setStage("error");
        reread();
        return;
      }

      // A aba Cofre fica fora deste modal: avisa que o cofre mudou, mesmo que o
      // lote falhe no meio, e de novo depois de publicar (zera os pendentes).
      try {
        for (const [index, proposal] of request.entries.entries()) {
          const existing = proposal.targetEntryId
            ? existingById.get(proposal.targetEntryId)
            : undefined;
          const edited = {
            site: proposal.site,
            url: proposal.url,
            username: proposal.username,
            password: proposal.password,
            notes: proposal.notes,
          };
          const entry: VaultEntry = existing
            ? { ...existing, ...edited, passkey: proposal.passkey ?? existing.passkey }
            : {
                id: proposal.targetEntryId ?? "",
                ...edited,
                profiles: [],
                passkey: proposal.passkey,
                favorite: false,
                type: "credential",
                created_at: 0,
                updated_at: 0,
              };
          await invoke<VaultEntry>("vault_upsert_entry", { entry });
          written.add(index);
        }
      } finally {
        onVaultChanged?.();
      }
      await publishVaultViaDeviceKey(smartAccountAddress);
      onVaultChanged?.();

      // Só responde ao Rust depois que o vault foi salvo e publicado.
      // Se algo falhar aqui, o slot do Rust continua pendente — o
      // usuário pode clicar Approve de novo (#9). E nenhuma segunda
      // proposta entra entre o respond e o upsert (#10).
      await invoke("respond_to_vault_edit_request", {
        id: request.id,
        decision: { outcome: "approved" },
      });

      clear();
    } catch (e) {
      setError(String(e));
      setStage("error");
      // O lote pode ter gravado em parte: compara de novo.
      setSaved({ request, indexes: written });
      reread();
    }
  }

  async function handleReject() {
    if (!request) return;
    respondToRequest("respond_to_vault_edit_request", request.id, clear);
  }

  const { entries } = request;
  const edits = entries.some((p) => p.targetEntryId);
  const title = edits
    ? t("vaultEditApprovalModal.titleEdit")
    : t("vaultEditApprovalModal.title", { count: entries.length });
  const compared = comparison?.request === request ? comparison : null;
  const comparing = !compared && edits;

  function comparisonText(index: number): string | null {
    if (!compared) return null;
    if (!compared.differences) {
      return entries[index].targetEntryId ? t("vaultEditApprovalModal.compareFailed") : null;
    }
    const found = compared.differences[index];
    if (!found || found === "gone") return null;
    if (found.labels.length > 0 && !(saved?.request === request && saved.indexes.has(index))) {
      return t("vaultEditApprovalModal.willReplace", {
        fields: found.labels.map((label) => t(label)).join(t("vaultEditApprovalModal.listSeparator")),
      });
    }
    if (saved?.request === request && saved.indexes.has(index)) {
      return t("vaultEditApprovalModal.alreadySaved");
    }
    return entries[index].passkey ? null : t("vaultEditApprovalModal.noChange");
  }

  return (
    <div className="modal-overlay">
      <div className="modal-box">
        <div className="modal-header">
          <h2 className="modal-title">{title}</h2>
        </div>

        <div className="card">
          <p>
            {edits
              ? t("vaultEditApprovalModal.descriptionEdit")
              : t("vaultEditApprovalModal.description", { count: entries.length })}
          </p>

          {entries.map((entry, index) => (
            <div
              key={index}
              className="card"
              style={{ marginTop: "0.75rem", background: "var(--bg-alt, transparent)" }}
            >
              <div className="field">
                <label>{t("vaultEditApprovalModal.fieldSite")}</label>
                <input value={entry.site} readOnly />
              </div>
              <p
                className={compared?.differences?.[index] === "gone" ? undefined : "muted"}
                style={{ marginTop: "0.35rem", marginBottom: 0 }}
              >
                {!entry.targetEntryId
                  ? t("vaultEditApprovalModal.newEntry")
                  : compared?.differences?.[index] === "gone"
                    ? t("vaultEditApprovalModal.entryGone")
                    : t("vaultEditApprovalModal.updatingExistingEntry")}
              </p>
              {comparisonText(index) && (
                <p style={{ marginTop: "0.35rem", marginBottom: 0 }}>{comparisonText(index)}</p>
              )}
              {entry.username && (
                <div className="field" style={{ marginTop: "0.5rem" }}>
                  <label>{t("vaultEditApprovalModal.fieldUsername")}</label>
                  <input value={entry.username} readOnly />
                </div>
              )}
              {entry.password && (
                <div className="field" style={{ marginTop: "0.5rem" }}>
                  <label>{t("vaultEditApprovalModal.fieldPassword")}</label>
                  <div style={{ display: "flex", gap: "0.4rem" }}>
                    <input
                      style={{ flex: 1 }}
                      type={visiblePasswords.has(index) ? "text" : "password"}
                      value={entry.password}
                      readOnly
                    />
                    <button type="button" onClick={() => togglePasswordVisible(index)}>
                      {visiblePasswords.has(index)
                        ? t("vaultEditApprovalModal.hide")
                        : t("vaultEditApprovalModal.show")}
                    </button>
                  </div>
                </div>
              )}
              {entry.passkey && (
                <p className="muted" style={{ marginTop: "0.5rem" }}>
                  {t("vaultEditApprovalModal.newPasskeyFor", { rpId: entry.passkey.rp_id })}
                </p>
              )}
            </div>
          ))}

          {expired && <p className="error-text">{t("vaultEditApprovalModal.requestExpired")}</p>}
          {error && <p className="error-text">{error}</p>}

          <div className="actions-row" style={{ marginTop: "0.75rem" }}>
            <button onClick={handleApprove} disabled={expired || comparing || stage === "publishing"}>
              {stage === "publishing"
                ? t("vaultEditApprovalModal.publishing")
                : t("vaultEditApprovalModal.approve")}
            </button>
            <button
              onClick={handleReject}
              className="topbar-btn-danger"
              disabled={stage === "publishing"}
            >
              {t("vaultEditApprovalModal.reject")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
