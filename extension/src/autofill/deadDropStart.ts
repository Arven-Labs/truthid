import { encodeAlarmName } from '../session/autofillDeadDropAlarm';
import { SESSION_TTL_MS } from '../session/qrPayload';
import { isSessionId } from './lanPull';
import { AUTOFILL_START_DEAD_DROP_POLL_MESSAGE } from './messages';

export interface StartDeadDropPollMessage {
  type?: unknown;
  sessionId?: unknown;
  expiresAt?: unknown;
}

// Atraso da mensagem entre o content script e o background; o QR vive `SESSION_TTL_MS`.
const EXPIRY_SLACK_MS = 60_000;

/**
 * P135: miolo do handler de `AUTOFILL_START_DEAD_DROP_POLL` (`entrypoints/background.ts`), fora
 * do `chrome` para ser testável. `sessionId` e `expiresAt` vêm do corpo (da página, com
 * renderer comprometido) e o nome do alarme carrega os dois: só `sessionId` de 32 hex e um
 * `expiresAt` inteiro, ainda no futuro e até `SESSION_TTL_MS` + 1 min viram alarme (1 GET por
 * minuto no gateway). Recusado: não cria nada e devolve `false`, sem resposta ao remetente.
 * O que continua só na leitura: a linha do `background.ts` que passa `chrome.alarms.create`.
 */
export function handleStartDeadDropPoll(
  message: StartDeadDropPollMessage | undefined,
  createAlarm: (name: string) => void,
  now: number,
): boolean {
  if (message?.type !== AUTOFILL_START_DEAD_DROP_POLL_MESSAGE) return false;
  const { sessionId, expiresAt } = message;
  if (!isSessionId(sessionId)) return false;
  if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt)) return false;
  if (expiresAt <= now || expiresAt > now + SESSION_TTL_MS + EXPIRY_SLACK_MS) return false;

  createAlarm(encodeAlarmName(sessionId, expiresAt));
  return true;
}
