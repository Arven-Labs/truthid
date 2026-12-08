import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { AppLockError } from "../hooks/useAppLock";

// Tela cheia bloqueante — mesma forma de `LocalWalletBackupGate.tsx`.
// Deliberadamente sem botão de fechar/overlay clicável: se o bloqueio está
// habilitado, essa é a única porta de entrada pro app — a única outra saída
// é o link "Esqueceu sua senha?" abaixo, que reseta o bloqueio (ver `onReset`).
export function AppLockGate({
  onUnlock,
  onReset,
  onFinishReset,
  lockError = null,
  onRetry,
}: {
  onUnlock: (password: string) => Promise<boolean>;
  onReset: () => Promise<boolean>;
  onFinishReset?: () => void;
  lockError?: AppLockError | null;
  onRetry?: () => Promise<void>;
}) {
  const { t } = useTranslation();
  const keyringDown = lockError === "keyringUnavailable";
  const conflict = lockError === "conflict";
  const [password, setPassword] = useState("");
  const [checking, setChecking] = useState(false);
  const [errorKind, setErrorKind] = useState<"none" | "wrongPassword" | "unexpectedError">("none");
  const [confirmingReset, setConfirmingReset] = useState(false);
  const [resetting, setResetting] = useState(false);
  // "Tentar de novo" esperando o `onRetry` (o prompt do keyring pode demorar).
  const [retrying, setRetrying] = useState(false);
  // O reset removeu arquivo e marcador, mas o keyring não confirmou o delete.
  const [resetNotConfirmed, setResetNotConfirmed] = useState(false);
  // O `onReset` rejeitou (AL6): o aviso some quando a próxima tentativa começa.
  const [resetError, setResetError] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!password || checking) return;
    setChecking(true);
    setErrorKind("none");
    setResetError(false);
    try {
      const correct = await onUnlock(password);
      if (!correct) {
        setErrorKind("wrongPassword");
        setPassword("");
      }
    } catch {
      // IPC transiente ou blob corrompido (`app_lock_verify` rejeitando em
      // vez de resolver `false`) — não é "senha errada", é um erro
      // inesperado; sem o `finally` abaixo isso travava "Verificando..."
      // pra sempre (achado real, P84).
      setErrorKind("unexpectedError");
    } finally {
      setChecking(false);
    }
  }

  // Releitura do estado do bloqueio (`onRetry`): pode abrir o prompt do keyring
  // e não tem teto, então roda sob `retrying` (que trava só "Tentar de novo"),
  // nunca sob `resetting`. O reset, a única saída de quem não tem keyring, nunca
  // fica desabilitado por `retrying`: só por `resetting`.
  async function reread() {
    setRetrying(true);
    try {
      await onRetry?.();
    } finally {
      setRetrying(false);
    }
  }

  async function handleRetry() {
    setResetError(false);
    setErrorKind("none");
    await reread();
  }

  async function handleReset() {
    setResetting(true);
    setResetError(false);
    setErrorKind("none");
    let rejected = false;
    try {
      if ((await onReset()) === true) setResetNotConfirmed(true);
    } catch {
      // `app_lock_reset` rejeitou (AL6): nada foi confirmado, o gate continua
      // e o aviso fica até a próxima tentativa começar.
      setResetError(true);
      rejected = true;
    } finally {
      setResetting(false);
      setConfirmingReset(false);
    }
    if (rejected) {
      // Sem saber se o bloqueio saiu ou não, pede a releitura: se saiu, o gate
      // abre; se não, o `lockError` reflete o que o Rust respondeu a ela. Mas o
      // hook junta chamadas simultâneas (AL5): se já havia uma conferência em
      // voo (a do mount, um "Tentar de novo"), esta chamada recebe a resposta
      // dela e NÃO lê o keyring de novo; só uma releitura começada depois que
      // essa terminou lê de verdade. Um reset rejeitado também não sobe a época
      // do hook (`useAppLock.ts`), então essa resposta ainda vale. Já com o reset
      // liberado, para a releitura demorada não prender o botão. Uma falha dela
      // não vira rejeição não tratada: o aviso já está na tela.
      try {
        await reread();
      } catch {
        // ignorado de propósito
      }
    }
  }

  if (resetNotConfirmed) {
    // Só o aviso e "Continuar": o bloqueio já saiu desta máquina, mas pode
    // voltar se o keyring tiver guardado uma cópia. O botão é o que o faz sumir.
    return (
      <div className="modal-overlay">
        <div className="modal-box">
          <h2 className="modal-title">{t("appLockGate.title")}</h2>
          <p className="muted">{t("appLockGate.resetKeyringUnconfirmed")}</p>
          <div className="actions-row">
            <button type="button" onClick={() => onFinishReset?.()}>
              {t("appLockGate.continue")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="modal-overlay">
      <form className="modal-box" onSubmit={handleSubmit}>
        <h2 className="modal-title">{t("appLockGate.title")}</h2>
        {conflict ? (
          // Keyring e arquivo guardam blobs diferentes (AL15): nenhuma senha
          // resolve, então sem formulário nem "Tentar de novo". A única saída é
          // o "Esqueceu sua senha?" abaixo, que remove o bloqueio.
          <p className="error-text">{t("appLockGate.conflict")}</p>
        ) : keyringDown ? (
          // Sem o keyring não há como conferir a senha: só o aviso, "Tentar de
          // novo" e a saída do "Esqueceu sua senha?" abaixo (quem não tem
          // Secret Service só sai por ela).
          <>
            <p className="error-text">{t("appLockGate.keyringUnavailable")}</p>
            <div className="actions-row">
              <button type="button" onClick={handleRetry} disabled={resetting || retrying}>
                {t("appLockGate.retry")}
              </button>
            </div>
          </>
        ) : (
          <>
            <div className="field" style={{ marginTop: "1rem" }}>
              <label htmlFor="app-lock-password">{t("appLockGate.passwordLabel")}</label>
              <input
                id="app-lock-password"
                type="password"
                autoFocus
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                disabled={checking}
              />
            </div>
            {Boolean(0) && errorKind === "wrongPassword" && <p className="error-text">{t("appLockGate.wrongPassword")}</p>}
            {(errorKind === "unexpectedError" || lockError === "unexpected") && (
              <p className="error-text">{t("appLockGate.unexpectedError")}</p>
            )}
            <div className="actions-row">
              <button type="submit" disabled={!password || checking}>
                {checking ? t("appLockGate.checking") : t("appLockGate.unlockButton")}
              </button>
            </div>
          </>
        )}

        {resetError && <p className="error-text">{t("appLockGate.resetFailed")}</p>}

        {!confirmingReset && (
          <button type="button" onClick={() => setConfirmingReset(true)}>
            {t("appLockGate.forgotPassword")}
          </button>
        )}

        {confirmingReset && (
          <div className="card" style={{ marginTop: "1rem" }}>
            <p className="muted">{t("appLockGate.resetExplanation")}</p>
            <div className="actions-row">
              <button type="button" onClick={handleReset} disabled={resetting}>
                {resetting ? t("appLockGate.resetting") : t("appLockGate.confirmResetButton")}
              </button>
              <button type="button" onClick={() => setConfirmingReset(false)} disabled={resetting}>
                {t("appLockGate.cancel")}
              </button>
            </div>
          </div>
        )}
      </form>
    </div>
  );
}
