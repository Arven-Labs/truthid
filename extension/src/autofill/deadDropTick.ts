import { decodeAlarmName } from '../session/autofillDeadDropAlarm';
import { bytesToBase64 } from '../util/bytes';
import { AUTOFILL_DEAD_DROP_RESOLVED_MESSAGE } from './messages';

export interface DeadDropTickDeps {
  fetchDeadDrop: (sessionId: string) => Promise<Uint8Array | null>;
  clearAlarm: (name: string) => void;
  sendToTab: (tabId: number, message: unknown) => Promise<unknown> | void;
  now: () => number;
}

/**
 * P138 (esqueleto): miolo de `pollAutofillDeadDropOnce` (`entrypoints/background.ts`), fora do
 * `chrome` para ser testável. Repete o comportamento de hoje: alarme que não decodifica é
 * ignorado (não é limpo).
 */
export async function pollAutofillDeadDropOnce(
  alarmName: string,
  deps: DeadDropTickDeps,
): Promise<void> {
  const decoded = decodeAlarmName(alarmName);
  if (!decoded) return;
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
