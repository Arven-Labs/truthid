import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useVaultBackup } from "../hooks/useVaultBackup";
import { PartialBackupConfirm } from "./PartialBackupConfirm";
import { RestoreCardsConfirm } from "./RestoreCardsConfirm";
import { RestoreWalletsConfirm } from "./RestoreWalletsConfirm";

// `importOnly` esconde o título e o export, e deixa só o import: a tela da wallet local com
// a chave inválida (P123 9) o usa porque o export copia a chave sem validar (P123 8) e
// geraria um backup que o import recusa.
export function VaultBackup({
  onImported,
  importOnly = false,
}: { onImported?: () => void; importOnly?: boolean } = {}) {
  const { t } = useTranslation();
  const {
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
    cancelRestoreToFile,
    cardsPending,
    confirmRestoreBlankCards,
    cancelRestoreBlankCards,
  } = useVaultBackup(onImported);

  const [exportPassword, setExportPassword] = useState("");
  const [exportPasswordConfirm, setExportPasswordConfirm] = useState("");
  const [importPassword, setImportPassword] = useState("");

  const exportInvalid =
    !exportPassword.trim() || exportPassword !== exportPasswordConfirm;

  function clearExportPasswords() {
    setExportPassword("");
    setExportPasswordConfirm("");
  }

  async function handleExport() {
    const result = await exportBackup(exportPassword);
    // Com a confirmação pendente a senha ainda é necessária: não a apaga.
    if (result !== "partial") clearExportPasswords();
  }

  async function handleConfirmPartial() {
    await confirmPartialExport(exportPassword);
    clearExportPasswords();
  }

  function handleCancelPartial() {
    cancelPartialExport();
    clearExportPasswords();
  }

  function handleImport() {
    if (!importPassword.trim()) return;
    if (!window.confirm(t("vaultBackup.confirmOverwrite"))) {
      return;
    }
    importBackup(importPassword).then((result) => {
      // Com a confirmação pendente a senha ainda é necessária: não a apaga.
      if (result !== "pending") setImportPassword("");
    });
  }

  async function handleConfirmRestore() {
    const result = await confirmRestoreToFile(importPassword);
    if (result !== "pending") setImportPassword("");
  }

  function handleCancelRestore() {
    cancelRestoreToFile();
    setImportPassword("");
  }

  async function handleConfirmBlankCards() {
    const result = await confirmRestoreBlankCards(importPassword);
    // As wallets ainda podem pedir confirmação, e ela precisa da senha.
    if (result !== "pending") setImportPassword("");
  }

  function handleCancelBlankCards() {
    cancelRestoreBlankCards();
    setImportPassword("");
  }

  return (
    <div>
      {!importOnly && (
        <>
          <h2>{t("vaultBackup.title")}</h2>
          <p className="muted" style={{ marginBottom: "1.25rem" }}>
            {t("vaultBackup.descriptionBefore")}
            <code>.truthid-backup</code> {t("vaultBackup.descriptionAfter")}
          </p>
        </>
      )}

      {!importOnly && (
      <div className="card" style={{ marginBottom: "1.5rem" }}>
        <h3 style={{ marginTop: 0 }}>{t("vaultBackup.exportTitle")}</h3>
        <div className="field">
          <label>{t("vaultBackup.exportPasswordLabel")}</label>
          <input
            type="password"
            value={exportPassword}
            onChange={(e) => setExportPassword(e.target.value)}
            disabled={partialPending}
          />
        </div>
        <div className="field" style={{ marginTop: "0.5rem" }}>
          <label>{t("vaultBackup.confirmPasswordLabel")}</label>
          <input
            type="password"
            value={exportPasswordConfirm}
            onChange={(e) => setExportPasswordConfirm(e.target.value)}
            disabled={partialPending}
          />
        </div>
        {exportError && <p className="error-text">{exportError}</p>}
        {partialPending && (
          <PartialBackupConfirm
            onConfirm={handleConfirmPartial}
            onCancel={handleCancelPartial}
            busy={exportState === "exporting"}
          />
        )}
        {exportState === "done" && <p className="muted">{t("vaultBackup.backupSaved")}</p>}
        <div className="actions-row">
          <button
            onClick={handleExport}
            disabled={exportInvalid || exportState === "exporting"}
          >
            {exportState === "exporting" ? t("vaultBackup.exporting") : t("vaultBackup.exportButton")}
          </button>
        </div>
      </div>
      )}

      <div className="card">
        <h3 style={{ marginTop: 0 }}>{t("vaultBackup.importTitle")}</h3>
        <p className="muted" style={{ marginTop: 0 }}>
          {t("vaultBackup.importDescriptionBefore")} <code>.truthid-backup</code>{" "}
          {t("vaultBackup.importDescriptionAfter")}
        </p>
        <div className="field">
          <label>{t("vaultBackup.backupPasswordLabel")}</label>
          <input
            type="password"
            value={importPassword}
            onChange={(e) => setImportPassword(e.target.value)}
            disabled={restorePending || cardsPending}
          />
        </div>
        {importError && <p className="error-text">{importError}</p>}
        {cardsPending && (
          <RestoreCardsConfirm
            onConfirm={handleConfirmBlankCards}
            onCancel={handleCancelBlankCards}
            busy={importState === "importing"}
          />
        )}
        {restorePending && (
          <RestoreWalletsConfirm
            onConfirm={handleConfirmRestore}
            onCancel={handleCancelRestore}
            busy={importState === "importing"}
          />
        )}
        {importState === "done" && <p className="muted">{t("vaultBackup.backupImported")}</p>}
        <div className="actions-row">
          <button
            onClick={handleImport}
            disabled={!importPassword.trim() || importState === "importing"}
            style={{ borderColor: "var(--color-danger)", color: "var(--color-danger)" }}
          >
            {importState === "importing" ? t("vaultBackup.importing") : t("vaultBackup.importButton")}
          </button>
        </div>
      </div>
    </div>
  );
}
