import { useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { save, open } from "@tauri-apps/plugin-dialog";
import { writeFile, readFile } from "@tauri-apps/plugin-fs";
import { bytesToBase64, base64ToBytes } from "../utils/base64";
import i18n from "../i18n";
import { describeSystemError } from "../utils/systemErrors";
import {
  isArweaveExportUnreadableError,
  isRestoreCardsUnreadableError,
  isRestoreWalletUnreadableError,
  restoreRefusalKey,
} from "../utils/deviceKeyError";

// Export/import de um backup criptografado do vault inteiro (senhas, TOTP,
// passkeys, perfis, permissões de device), item 4 do roadmap pós-Fase 14.
// Cifrado com uma senha de exportação separada (PBKDF2+AES-256-GCM, ver
// backup.rs) — não é a vault key derivada da wallet, de propósito: restaurar
// não deve exigir ter a wallet em mãos.
// Resultado de um export: "partial" = falhou com "keyring fora e sem arquivo" e
// ficou uma confirmação pendente (P117); "cancelled" = a pessoa fechou o diálogo.
export type ExportResult = "done" | "partial" | "error" | "cancelled";

// Resultado de um restore: "pending" = recusou e ficou uma confirmação pendente,
// para restaurar as wallets em arquivo (P117) ou sem número e CVV (P168).
export type ImportResult = "done" | "pending" | "error" | "cancelled";

// O que a pessoa já aceitou neste restore; um envio novo começa sem nada.
type RestoreConsent = { wallets: boolean; cards: boolean };
const NO_CONSENT: RestoreConsent = { wallets: false, cards: false };

export function useVaultBackup(onImported?: () => void) {
  const [exportState, setExportState] = useState<"idle" | "exporting" | "done" | "error">("idle");
  const [exportError, setExportError] = useState<string | null>(null);
  // Confirmação do export parcial pendente e o caminho já escolhido no diálogo.
  const [partialPending, setPartialPending] = useState(false);
  const pendingPathRef = useRef<string | null>(null);
  const [importState, setImportState] = useState<"idle" | "importing" | "done" | "error">("idle");
  const [importError, setImportError] = useState<string | null>(null);
  // Confirmação do restore em arquivo pendente e o arquivo já lido (P117).
  const [restorePending, setRestorePending] = useState(false);
  const pendingBlobRef = useRef<string | null>(null);
  // Restore sem os cartões ilegíveis pendente (P168) e o aceite já dado.
  const [cardsPending, setCardsPending] = useState(false);
  const consentRef = useRef<RestoreConsent>(NO_CONSENT);

  // Grava o backup em `path`. Com `skipUnreadableWallets` o backend exporta sem
  // as wallets que o keyring não respondeu (só depois da confirmação).
  async function exportTo(
    path: string,
    password: string,
    skipUnreadableWallets: boolean,
  ): Promise<ExportResult> {
    try {
      const args = skipUnreadableWallets ? { password, skipUnreadableWallets: true } : { password };
      const blobB64 = await invoke<string>("vault_export_backup", args);
      await writeFile(path, base64ToBytes(blobB64));
      pendingPathRef.current = null;
      setPartialPending(false);
      setExportState("done");
      return "done";
    } catch (e) {
      const raw = String(e);
      setExportError(describeSystemError(raw));
      setExportState("error");
      // Wallet Arweave ilegível (keyring fora) no 1º export: deixa a confirmação
      // pendente (P117); no export parcial o mesmo erro não reabre a confirmação.
      if (!skipUnreadableWallets && isArweaveExportUnreadableError(raw)) {
        pendingPathRef.current = path;
        setPartialPending(true);
        return "partial";
      }
      pendingPathRef.current = null;
      setPartialPending(false);
      return "error";
    }
  }

  async function exportBackup(password: string): Promise<ExportResult> {
    setExportError(null);
    pendingPathRef.current = null;
    setPartialPending(false);
    setExportState("exporting");
    try {
      const path = await save({
        defaultPath: "vault-backup.truthid-backup",
        filters: [{ name: "TruthID Backup", extensions: ["truthid-backup"] }],
      });
      if (!path) {
        setExportState("idle");
        return "cancelled";
      }
      return await exportTo(path, password, false);
    } catch (e) {
      setExportError(describeSystemError(String(e)));
      setExportState("error");
      return "error";
    }
  }

  // Confirmação do export parcial: reaproveita o caminho já escolhido no
  // diálogo (não pergunta de novo) e exporta sem as wallets ilegíveis.
  async function confirmPartialExport(password: string): Promise<ExportResult> {
    const path = pendingPathRef.current;
    // Só vale com a confirmação pendente: uma chamada "do nada" não exporta.
    if (!partialPending || !path) return "error";
    setExportError(null);
    setExportState("exporting");
    return exportTo(path, password, true);
  }

  function cancelPartialExport() {
    pendingPathRef.current = null;
    setPartialPending(false);
  }

  function clearPending() {
    pendingBlobRef.current = null;
    consentRef.current = NO_CONSENT;
    setRestorePending(false);
    setCardsPending(false);
  }

  // Chama o restore com o que a pessoa já aceitou: `wallets` grava em arquivo as
  // wallets que o keyring não respondeu, `cards` deixa vazios o número e o CVV que
  // não decifram (P168). A recusa de texto próprio, enquanto não aceita, deixa a
  // confirmação pendente sem mostrar erro: a pergunta já é a mensagem.
  async function restore(
    blobB64: string,
    password: string,
    consent: RestoreConsent,
  ): Promise<ImportResult> {
    try {
      await invoke("vault_import_backup", {
        blobB64,
        password,
        ...(consent.wallets && { restoreWalletsToFile: true }),
        ...(consent.cards && { blankUnreadableCards: true }),
      });
      clearPending();
      setImportState("done");
      onImported?.();
      return "done";
    } catch (e) {
      const raw = String(e);
      const needsCards = !consent.cards && isRestoreCardsUnreadableError(raw);
      const needsWallets = !consent.wallets && isRestoreWalletUnreadableError(raw);
      if (needsCards || needsWallets) {
        pendingBlobRef.current = blobB64;
        consentRef.current = consent;
        setCardsPending(needsCards);
        setRestorePending(needsWallets);
        setImportState("idle");
        return "pending";
      }
      clearPending();
      // As recusas fixas de "criar em arquivo" têm texto próprio aqui (P117, be):
      // `describeSystemError` mostraria a do keyring como "keyring indisponível".
      const refusal = restoreRefusalKey(raw);
      setImportError(
        refusal ? i18n.t(`vaultBackup.restoreRefused.${refusal}`) : describeSystemError(raw),
      );
      setImportState("error");
      return "error";
    }
  }

  async function importBackup(password: string): Promise<ImportResult> {
    setImportError(null);
    clearPending();
    setImportState("importing");
    try {
      const path = await open({
        multiple: false,
        filters: [{ name: "TruthID Backup", extensions: ["truthid-backup"] }],
      });
      if (!path || Array.isArray(path)) {
        setImportState("idle");
        return "cancelled";
      }
      const bytes = await readFile(path);
      return await restore(bytesToBase64(bytes), password, NO_CONSENT);
    } catch (e) {
      setImportError(describeSystemError(String(e)));
      setImportState("error");
      return "error";
    }
  }

  // Confirmação do restore em arquivo: reaproveita o arquivo já lido (não
  // pergunta de novo) e pede ao backend que grave em arquivo as wallets que o
  // keyring não respondeu.
  async function confirmRestoreToFile(password: string): Promise<ImportResult> {
    const blobB64 = pendingBlobRef.current;
    // Só vale com a confirmação pendente: uma chamada "do nada" não restaura.
    if (!restorePending || !blobB64) return "error";
    setImportError(null);
    setImportState("importing");
    return restore(blobB64, password, { ...consentRef.current, wallets: true });
  }

  // Mesma regra, para o número e o CVV que não decifram.
  async function confirmRestoreBlankCards(password: string): Promise<ImportResult> {
    const blobB64 = pendingBlobRef.current;
    if (!cardsPending || !blobB64) return "error";
    setImportError(null);
    setImportState("importing");
    return restore(blobB64, password, { ...consentRef.current, cards: true });
  }

  return {
    cardsPending,
    confirmRestoreBlankCards,
    cancelRestoreBlankCards: clearPending,
    exportState,
    exportError,
    exportBackup,
    partialPending,
    confirmPartialExport,
    cancelPartialExport,
    importState,
    importError,
    importBackup,
    restorePending,
    confirmRestoreToFile,
    cancelRestoreToFile: clearPending,
  };
}
