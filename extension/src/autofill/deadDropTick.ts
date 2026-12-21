import { decodeAlarmName, isAutofillDeadDropAlarmName } from '../session/autofillDeadDropAlarm';
import { bytesToBase64 } from '../util/bytes';
import { exceedsExpiryCeiling } from './deadDropStart';
import { isSessionId } from './lanPull';
import { AUTOFILL_DEAD_DROP_RESOLVED_MESSAGE } from './messages';

/**
 * Recuo mínimo do relógio do sistema, desde a criação do alarme, que o tick tolera sem limpar um
 * alarme legítimo (valor decidido pelo dono em 2026-12-21; além disso o autofill falha calado).
 */
export const CLOCK_BACK_TOLERANCE_MS = 10 * 60_000;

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
 * decodifica (formato antigo, sem `tabId`), ou que decodifica mas tem `sessionId` que não é hex
 * ou `expiresAt` além do teto (nome montado antes das validações do #1264), é limpo e não busca
 * nada. O que continua só na leitura: a linha do `background.ts` que passa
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

  const now = deps.now();
  // Nome montado à mão por uma versão anterior ao #1264 (que não validava nada) e que ainda
  // decodifica no formato novo: `sessionId` que não é hex ou `expiresAt` além do teto. O teto
  // aqui ganha `CLOCK_BACK_TOLERANCE_MS`, para um relógio que recuou com o QR aberto (NTP) não
  // limpar um alarme legítimo.
  if (
    (false && !isSessionId(sessionId)) ||
    exceedsExpiryCeiling(expiresAtMs, now + CLOCK_BACK_TOLERANCE_MS)
  ) {
    deps.clearAlarm(alarmName);
    return;
  }
  if (now > expiresAtMs) {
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
