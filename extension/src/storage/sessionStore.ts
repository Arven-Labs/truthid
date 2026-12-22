import { isExpired, type SessionState } from '../session/sessionState';

/**
 * Wrapper fino sobre `chrome.storage.session` — em-memória, nunca gravado em
 * disco, sobrevive à suspensão do service worker MV3 (ao contrário de uma
 * variável de módulo comum, que se perde quando o worker é suspenso por
 * inatividade). É onde a chave privada efêmera e as entradas decifradas
 * vivem enquanto a sessão dura.
 */
const STORAGE_KEY = 'truthid_vault_session';

export async function saveSession(state: SessionState): Promise<void> {
  await chrome.storage.session.set({ [STORAGE_KEY]: state });
}

export async function loadSession(): Promise<SessionState | null> {
  const result = await chrome.storage.session.get(STORAGE_KEY);
  return (result[STORAGE_KEY] as SessionState | undefined) ?? null;
}

/**
 * P147: leitura de quem USA o cofre. Sessão vencida vale como ausente, mesmo que o alarme ainda
 * não a tenha apagado (ou que uma gravação tardia a tenha devolvido). Não apaga: entre ler e
 * apagar, o popup pode gravar uma sessão nova.
 */
export async function loadActiveSession(
  now: () => number = Date.now,
): Promise<SessionState | null> {
  const session = await loadSession();
  // O relógio é lido depois: vencer durante a leitura também recusa.
  return session && !isExpired(session, now()) ? session : null;
}

export async function clearSession(): Promise<void> {
  await chrome.storage.session.remove(STORAGE_KEY);
}

/**
 * P151: o que o alarme de vencimento faz. Só apaga sessão vencida, porque o popup pode já ter
 * gravado a nova; a que ainda vale tem o alarme rearmado (disparo adiantado não a deixa sem
 * limpeza). Sem sessão não remove nada. Leitura que falha apaga. Entre ler e apagar ainda há
 * uma janela, muito menor que a de antes.
 */
export async function expireStoredSession(
  rearm: (when: number) => void,
  now: () => number = Date.now,
): Promise<void> {
  const session = await loadSession().catch(() => undefined);
  if (session === null) return;
  // `>` e não `!isExpired`: sem prazo legível, apaga.
  if (session && session.expiresAt > now()) return rearm(session.expiresAt);
  await clearSession();
}
