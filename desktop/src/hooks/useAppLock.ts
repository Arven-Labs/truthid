import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isKeyringUnavailableError } from "../utils/deviceKeyError";

// Bloqueio opcional do app por senha própria do TruthID — espelha
// `useLocalWalletBackupGate.ts`. `isLocked` começa `null` (ainda checando)
// pra `App.tsx` evitar mostrar a tela normal por um instante antes do check
// assíncrono resolver. Uma vez desbloqueado nesta sessão, fica desbloqueado
// até o app fechar — não persiste em lugar nenhum, é "senha pra ENTRAR no
// app", não uma re-checagem constante.
//
// Falha fechado (P117, item 5): se `app_lock_is_enabled` não consegue dizer
// (keyring fora com o bloqueio ligado, arquivo ilegível), o app continua
// trancado e `lockError` diz por quê. "Desligado" só vem de um `Ok(false)`.
export type AppLockError = "keyringUnavailable" | "unexpected";

export function useAppLock() {
  const [isLocked, setIsLocked] = useState<boolean | null>(null);
  const [lockError, setLockError] = useState<AppLockError | null>(null);

  const check = useCallback(async () => {
    try {
      setIsLocked(await invoke<boolean>("app_lock_is_enabled"));
      setLockError(null);
    } catch (e) {
      setIsLocked(true);
      setLockError(isKeyringUnavailableError(String(e)) ? "keyringUnavailable" : "unexpected");
    }
  }, []);

  useEffect(() => {
    void check();
  }, [check]);

  const retry = check;

  const unlock = useCallback(async (password: string) => {
    const correct = await invoke<boolean>("app_lock_verify", { password });
    if (correct) setIsLocked(false);
    return correct;
  }, []);

  // Único jeito de sair do AppLockGate sem a senha — pra quem esqueceu a
  // senha ou tem o blob armazenado corrompido. Sem confirmação de senha (não
  // há uma pra checar); só remove o gate, não afeta Vault/identidade.
  //
  // Devolve `true` quando o keyring não confirmou o delete (AL2): o bloqueio
  // pode voltar, então NÃO destrava aqui; a tela avisa e chama `finishReset`.
  const reset = useCallback(async (): Promise<boolean> => {
    const keyringUnconfirmed = (await invoke<boolean>("app_lock_reset")) === true;
    if (!keyringUnconfirmed) setIsLocked(false);
    return keyringUnconfirmed;
  }, []);

  const finishReset = useCallback(() => setIsLocked(false), []);

  return { isLocked, lockError, retry, unlock, reset, finishReset };
}
