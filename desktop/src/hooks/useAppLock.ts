import { useCallback, useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { isAppLockConflictError, isKeyringUnavailableError } from "../utils/deviceKeyError";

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
export type AppLockError = "keyringUnavailable" | "conflict" | "unexpected";

// Cada erro tem texto fixo no Rust. O do conflito (AL15) não contém o trecho de
// "keyring fora" (teste `the_conflict_text_is_not_the_keyring_unavailable_text_
// the_ui_matches`, app_lock.rs), então a ordem aqui não troca um pelo outro; o
// resto cai em "unexpected".
function lockErrorOf(message: string): AppLockError {
  if (isAppLockConflictError(message)) return "conflict";
  if (isKeyringUnavailableError(message)) return "keyringUnavailable";
  return "unexpected";
}

export function useAppLock() {
  const [isLocked, setIsLocked] = useState<boolean | null>(null);
  const [lockError, setLockError] = useState<AppLockError | null>(null);

  // Uma conferência por vez (AL5): `app_lock_is_enabled` pode abrir um prompt
  // de desbloqueio do keyring, e duas chamadas juntas (o StrictMode duplica o
  // efeito do mount em dev; dois cliques em "Tentar de novo") abririam dois.
  // Quem chama enquanto há uma em voo recebe a mesma promessa e o mesmo
  // resultado; terminada, a próxima chamada lê o keyring de novo.
  const inFlight = useRef<Promise<void> | null>(null);

  // Época do destravamento (AL19): sobe quando um `unlock` acerta a senha, um
  // `reset` destrava ou o `finishReset` roda. Uma conferência guarda a época em
  // que começou; se ela mudou quando a resposta chega, a resposta é de antes do
  // destravamento e é descartada, para não re-trancar o app que o usuário acabou
  // de abrir (nem trocar o `lockError`). Quem decide é a época, não "há uma em
  // voo": a `inFlight` só junta chamadas simultâneas (AL5) e não sabe disso.
  const epoch = useRef(0);

  const check = useCallback((): Promise<void> => {
    if (inFlight.current) return inFlight.current;
    const startedAt = epoch.current;
    const run = (async () => {
      try {
        const enabled = await invoke<boolean>("app_lock_is_enabled");
        if (epoch.current !== startedAt) return;
        setIsLocked(enabled);
        setLockError(null);
      } catch (e) {
        if (epoch.current !== startedAt) return;
        setIsLocked(true);
        setLockError(lockErrorOf(String(e)));
      }
    })().finally(() => {
      inFlight.current = null;
    });
    inFlight.current = run;
    return run;
  }, []);

  useEffect(() => {
    void check();
  }, [check]);

  const retry = check;

  const unlock = useCallback(async (password: string) => {
    try {
      const correct = await invoke<boolean>("app_lock_verify", { password });
      if (correct) {
        epoch.current += 1;
        setIsLocked(false);
      }
      return correct;
    } catch (e) {
      // O conflito (AL15) pode só aparecer aqui, ao verificar a senha: troca o
      // `lockError` para o gate sair do formulário. Outros erros não mexem nele;
      // todos continuam subindo para o gate.
      if (isAppLockConflictError(String(e))) setLockError("conflict");
      throw e;
    }
  }, []);

  // Único jeito de sair do AppLockGate sem a senha — pra quem esqueceu a
  // senha ou tem o blob armazenado corrompido. Sem confirmação de senha (não
  // há uma pra checar); só remove o gate, não afeta Vault/identidade.
  //
  // Devolve `true` quando o keyring não confirmou o delete (AL2): o bloqueio
  // pode voltar, então NÃO destrava aqui; a tela avisa e chama `finishReset`.
  const reset = useCallback(async (): Promise<boolean> => {
    const resetResult = await invoke<boolean>("app_lock_reset").catch((e) => {
      epoch.current += 1;
      throw e;
    });
    const keyringUnconfirmed = resetResult === true;
    if (!keyringUnconfirmed) {
      epoch.current += 1;
      setIsLocked(false);
    }
    return keyringUnconfirmed;
  }, []);

  const finishReset = useCallback(() => {
    epoch.current += 1;
    setIsLocked(false);
  }, []);

  return { isLocked, lockError, retry, unlock, reset, finishReset };
}
