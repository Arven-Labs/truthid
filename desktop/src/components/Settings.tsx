import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { LanguageSelector } from "./LanguageSelector";
import { MigrateWallet } from "./MigrateWallet";
import { BundlerConfig } from "./BundlerConfig";
import { VaultBackup } from "./VaultBackup";
import { BitwardenImport } from "./BitwardenImport";
import { GuardianManagement } from "./GuardianManagement";
import { SecretStorageWarning } from "./SecretStorageWarning";
import { describeSystemError } from "../utils/systemErrors";
import { isAppLockConflictError } from "../utils/deviceKeyError";
import type { CheckState } from "../hooks/useUpdateCheck";

type LockPhase = "idle" | "enabling" | "disabling";

// O que a tela sabe do bloqueio: "não sei" (`failed`) é um estado próprio, não
// "desligado" — senão um erro de leitura mostra "Ativar" com o bloqueio ligado.
type LockCheck =
  | { kind: "loading" }
  | { kind: "on" }
  | { kind: "off" }
  // Keyring e arquivo guardam blobs diferentes (AL15): texto próprio no lugar do
  // erro cru. O reset mora no gate, ao reabrir o app.
  | { kind: "conflict" }
  | { kind: "failed"; reason: string };

// Tela de Configurações (⚙) — reúne o que antes estava espalhado (idioma no
// topbar, migrar wallet no dashboard) mais o bloqueio do app por senha,
// pedido direto do dono do projeto. Backup, import do Bitwarden e Recovery
// (antes uma aba própria / botões no Vault) viraram seções recolhíveis aqui
// — pedido do dono do projeto pra reduzir a poluição visual do Vault e do
// menu principal.
export function Settings({
  onClose,
  onMigrationBusyChange,
  onVaultChanged,
  updater,
}: {
  onClose: () => void;
  onMigrationBusyChange?: (busy: boolean) => void;
  onVaultChanged?: () => void;
  // Estado da checagem de atualização (vem do App, dono do hook). Opcional:
  // sem ele a seção "Atualizações" não aparece.
  updater?: {
    checkState: CheckState;
    checkError: string | null;
    updateVersion: string | null;
    checkNow: () => Promise<void>;
  };
}) {
  const { t } = useTranslation();

  const [lockCheck, setLockCheck] = useState<LockCheck>({ kind: "loading" });
  const [phase, setPhase] = useState<LockPhase>("idle");
  const [password, setPassword] = useState("");
  const [passwordConfirm, setPasswordConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [backupOpen, setBackupOpen] = useState(false);
  const [bitwardenOpen, setBitwardenOpen] = useState(false);
  const [recoveryOpen, setRecoveryOpen] = useState(false);

  const checkLock = useCallback(() => {
    invoke<boolean>("app_lock_is_enabled")
      .then((enabled) => setLockCheck({ kind: enabled ? "on" : "off" }))
      .catch((e) =>
        setLockCheck(
          !isAppLockConflictError(String(e))
            ? { kind: "conflict" }
            : { kind: "failed", reason: describeSystemError(String(e)) },
        ),
      );
  }, []);

  useEffect(() => {
    checkLock();
  }, [checkLock]);

  function resetLockForm() {
    setPhase("idle");
    setPassword("");
    setPasswordConfirm("");
    setError(null);
  }

  async function handleEnable() {
    setBusy(true);
    setError(null);
    try {
      await invoke("app_lock_enable", { password });
      setLockCheck({ kind: "on" });
      resetLockForm();
    } catch (e) {
      setError(describeSystemError(String(e)));
    } finally {
      setBusy(false);
    }
  }

  async function handleDisable() {
    setBusy(true);
    setError(null);
    try {
      await invoke("app_lock_disable", { password });
      setLockCheck({ kind: "off" });
      resetLockForm();
    } catch (e) {
      setError(describeSystemError(String(e)));
    } finally {
      setBusy(false);
    }
  }

  const enableInvalid = !password.trim() || password !== passwordConfirm;

  return (
    <div>
      <h2 style={{ marginTop: 0 }}>{t("settings.title")}</h2>

      <SecretStorageWarning />

      <div className="card">
        <h3 style={{ marginTop: 0 }}>{t("settings.language.title")}</h3>
        <LanguageSelector />
      </div>

      <div className="card">
        <h3 style={{ marginTop: 0 }}>{t("settings.wallet.title")}</h3>
        <MigrateWallet onClose={onClose} onBusyChange={onMigrationBusyChange} />
      </div>

      {updater && (
        <div className="card">
          <h3 style={{ marginTop: 0 }}>{t("settings.updates.title")}</h3>
          {updater.checkState === "checking" && <p className="muted">{t("settings.updates.checking")}</p>}
          {updater.checkState === "upToDate" && <p className="muted">{t("settings.updates.upToDate")}</p>}
          {updater.updateVersion && updater.checkState !== "checking" && (
            <p className="muted">{t("settings.updates.available", { version: updater.updateVersion })}</p>
          )}
          {updater.checkState === "failed" && (
            <p className="error-text">{t("settings.updates.failed", { reason: updater.checkError })}</p>
          )}
          <div className="actions-row">
            <button onClick={() => void updater.checkNow()} disabled={updater.checkState === "checking"}>
              {t("settings.updates.checkNow")}
            </button>
            {updater.checkState === "failed" && (
              <a
                href="https://github.com/masterlxz/truthid/releases/latest"
                target="_blank"
                rel="noreferrer"
                className="update-banner-link"
              >
                {t("settings.updates.downloadManually")}
              </a>
            )}
          </div>
        </div>
      )}

      <div className="card">
        <h3 style={{ marginTop: 0 }}>{t("settings.bundler.title")}</h3>
        <BundlerConfig />
      </div>

      <div className="card">
        <h3 style={{ marginTop: 0 }}>{t("settings.appLock.title")}</h3>
        <p className="muted" style={{ lineHeight: "1.5" }}>{t("settings.appLock.explanation")}</p>

        {lockCheck.kind === "loading" && <p className="muted">{t("settings.appLock.loading")}</p>}

        {(lockCheck.kind === "failed" || lockCheck.kind === "conflict") && (
          // Não sei se está ligado: nenhum botão de ativar/desativar (a tela
          // ofereceria uma ação sem saber qual), só reconferir. O reset mora no
          // gate; aqui o app já foi aberto.
          <>
            <p className="error-text">
              {lockCheck.kind === "conflict"
                ? t("settings.appLock.conflict")
                : t("settings.appLock.checkFailed", { reason: lockCheck.reason })}
            </p>
            <button
              onClick={() => {
                setLockCheck({ kind: "loading" });
                checkLock();
              }}
            >
              {t("settings.appLock.retry")}
            </button>
          </>
        )}

        {lockCheck.kind === "off" && phase === "idle" && (
          <button onClick={() => setPhase("enabling")}>{t("settings.appLock.enableButton")}</button>
        )}

        {lockCheck.kind === "on" && phase === "idle" && (
          <button onClick={() => setPhase("disabling")}>{t("settings.appLock.disableButton")}</button>
        )}

        {phase === "enabling" && (
          <>
            <div className="field" style={{ marginTop: "0.5rem" }}>
              <label htmlFor="settings-app-lock-new-password">{t("settings.appLock.newPasswordLabel")}</label>
              <input
                id="settings-app-lock-new-password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={busy}
              />
            </div>
            <div className="field" style={{ marginTop: "0.5rem" }}>
              <label htmlFor="settings-app-lock-confirm-password">{t("settings.appLock.confirmPasswordLabel")}</label>
              <input
                id="settings-app-lock-confirm-password"
                type="password"
                value={passwordConfirm}
                onChange={(e) => setPasswordConfirm(e.target.value)}
                disabled={busy}
              />
            </div>
            {error && <p className="error-text">{error}</p>}
            <div className="actions-row">
              <button onClick={handleEnable} disabled={enableInvalid || busy}>
                {busy ? t("settings.appLock.saving") : t("settings.appLock.confirmEnableButton")}
              </button>
              <button type="button" onClick={resetLockForm} disabled={busy}>
                {t("settings.appLock.cancel")}
              </button>
            </div>
          </>
        )}

        {phase === "disabling" && (
          <>
            <div className="field" style={{ marginTop: "0.5rem" }}>
              <label htmlFor="settings-app-lock-current-password">{t("settings.appLock.currentPasswordLabel")}</label>
              <input
                id="settings-app-lock-current-password"
                type="password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={busy}
              />
            </div>
            {error && <p className="error-text">{error}</p>}
            <div className="actions-row">
              <button onClick={handleDisable} disabled={!password || busy}>
                {busy ? t("settings.appLock.saving") : t("settings.appLock.confirmDisableButton")}
              </button>
              <button type="button" onClick={resetLockForm} disabled={busy}>
                {t("settings.appLock.cancel")}
              </button>
            </div>
          </>
        )}
      </div>

      {/* Backup, import do Bitwarden e Recovery — recolhidos por padrão, já
          que são usados com pouca frequência (ver comentário no topo). */}
      <div style={{ marginBottom: "0.75rem" }}>
        <button
          onClick={() => setBackupOpen((v) => !v)}
          style={{ borderColor: "var(--color-border)", color: "var(--color-text-muted)", fontSize: "0.9em", padding: "0.4em 1em" }}
        >
          {backupOpen ? "▼" : "▶"} {t("settings.backup.title")}
        </button>
        {backupOpen && (
          <div style={{ marginTop: "0.75rem" }}>
            <VaultBackup onImported={onVaultChanged} />
          </div>
        )}
      </div>

      <div style={{ marginBottom: "0.75rem" }}>
        <button
          onClick={() => setBitwardenOpen((v) => !v)}
          style={{ borderColor: "var(--color-border)", color: "var(--color-text-muted)", fontSize: "0.9em", padding: "0.4em 1em" }}
        >
          {bitwardenOpen ? "▼" : "▶"} {t("settings.bitwardenImport.title")}
        </button>
        {bitwardenOpen && (
          <div style={{ marginTop: "0.75rem" }}>
            <BitwardenImport onImported={() => onVaultChanged?.()} />
          </div>
        )}
      </div>

      <div>
        <button
          onClick={() => setRecoveryOpen((v) => !v)}
          style={{ borderColor: "var(--color-border)", color: "var(--color-text-muted)", fontSize: "0.9em", padding: "0.4em 1em" }}
        >
          {recoveryOpen ? "▼" : "▶"} {t("settings.recovery.title")}
        </button>
        {recoveryOpen && (
          <div style={{ marginTop: "0.75rem" }}>
            <GuardianManagement />
          </div>
        )}
      </div>
    </div>
  );
}
