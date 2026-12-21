import { decodeAlarmName, isAutofillDeadDropAlarmName } from '../session/autofillDeadDropAlarm';
import { bytesToBase64 } from '../util/bytes';
import { AUTOFILL_DEAD_DROP_RESOLVED_MESSAGE } from './messages';

export interface DeadDropTickDeps {
  fetchDeadDrop: (sessionId: string) => Promise<Uint8Array | null>;
  clearAlarm: (name: string) => void;
  sendToTab: (tabId: number, message: unknown) => Promise<unknown> | void;
  now: () => number;
}

/**
 * P138: miolo de `pollAutofillDeadDropOnce` (`entrypoints/background.ts`), fora do `chrome` para
 * ser testável. O resultado vai só à aba que pediu (`tabs.sendMessage`): o `runtime.sendMessage`
 * que havia aqui não alcança content scripts (medido, P138). Alarme com o prefixo que não
 * decodifica (formato antigo, sem `tabId`, ou criado antes da validação do P135) é limpo e não
 * busca nada. O que continua só na leitura: a linha do `background.ts` que passa
 * `chrome.alarms.clear`, `chrome.tabs.sendMessage` e `Date.now`.
 */
export async function pollAutofillDeadDropOnce(
  alarmName: string,
  deps: DeadDropTickDeps,
): Promise<void> {
  if (!isAutofillDeadDropAlarmName(alarmName)) return;
  const decoded = decodeAlarmName(alarmName);
  if (!decoded) {
    deps.clearAlarm(alarmName);
    return;
  }
  const { sessionId, expiresAtMs, tabId } = decoded;

  if (deps.now() > expiresAtMs) {
    deps.clearAlarm(alarmName);
    return;
  }

  const blob = await deps.fetchDeadDrop(sessionId);
  if (!blob) return;

  deps.clearAlarm(alarmName);
  try {
    await deps.sendToTab(tabId, {
      type: AUTOFILL_DEAD_DROP_RESOLVED_MESSAGE,
      sessionId,
      blob: bytesToBase64(blob),
    });
  } catch {
    // aba fechada ou sem content script: o blob se perde, como hoje.
  }
}
