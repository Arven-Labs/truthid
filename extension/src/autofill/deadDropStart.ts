import { encodeAlarmName } from '../session/autofillDeadDropAlarm';
import { AUTOFILL_ADDRESS_QR_TTL_MS, AUTOFILL_CREDITCARD_QR_TTL_MS } from '../session/qrPayload';
import { isSessionId } from './lanPull';
import { AUTOFILL_START_DEAD_DROP_POLL_MESSAGE } from './messages';

export interface StartDeadDropPollMessage {
  type?: unknown;
  sessionId?: unknown;
  expiresAt?: unknown;
}

// Os emissores desta mensagem são os overlays de endereço e de cartão: o QR de cada um vive o
// seu TTL (`qrPayload.ts`). A folga só é usada se o relógio do sistema recuar entre montar o QR e
// o background receber a mensagem (o atraso da mensagem só diminui `expiresAt - now`).
const MAX_QR_TTL_MS = Math.max(AUTOFILL_ADDRESS_QR_TTL_MS, AUTOFILL_CREDITCARD_QR_TTL_MS);
const EXPIRY_SLACK_MS = 60_000;

/**
 * P138: `true` se `expiresAt` passa do teto de um alarme legítimo (`now` + o maior TTL de QR de
 * autofill + 1 min). Vale na criação (aqui) e, com uma tolerância maior a relógio recuado, no
 * tick (`deadDropTick.ts`): um alarme legítimo nasce abaixo do teto e, com o relógio andando para
 * a frente, o tempo só o afasta dele; se o relógio recuar, o tick tolera até a margem dele.
 */
export function exceedsExpiryCeiling(expiresAt: number, now: number): boolean {
  return expiresAt > now + MAX_QR_TTL_MS + EXPIRY_SLACK_MS;
}

/**
 * P135: miolo do handler de `AUTOFILL_START_DEAD_DROP_POLL` (`entrypoints/background.ts`), fora
 * do `chrome` para ser testável. `sessionId` e `expiresAt` vêm do corpo (da página, com
 * renderer comprometido) e o nome do alarme carrega os dois: só `sessionId` de 32 hex e um
 * `expiresAt` inteiro, ainda no futuro e até o maior TTL de QR de autofill + 1 min viram alarme
 * (1 GET por minuto no gateway). Recusado: não cria nada e devolve `false`, sem resposta ao
 * remetente. O que continua só na leitura: a linha do `background.ts` que passa
 * `sender.tab?.id` (trocá-la por outro campo, como `sender.frameId`, dá 0 no frame principal,
 * passa na validação e o blob se perde), `chrome.alarms.create` e `Date.now()` (um `now` errado,
 * no futuro ou atrasado além da folga, recusaria todo pedido legítimo).
 */
export function handleStartDeadDropPoll(
  message: StartDeadDropPollMessage | undefined,
  tabId: unknown,
  createAlarm: (name: string) => void,
  now: number,
): boolean {
  if (message?.type !== AUTOFILL_START_DEAD_DROP_POLL_MESSAGE) return false;
  // P138: o resultado volta por `tabs.sendMessage(tabId)`; sem aba (`sender.tab` ausente) não há para quem entregar.
  if (typeof tabId !== 'number' || !Number.isSafeInteger(tabId) || tabId < 0) return false;
  const { sessionId, expiresAt } = message;
  if (!isSessionId(sessionId)) return false;
  if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt)) return false;
  if (expiresAt <= now || exceedsExpiryCeiling(expiresAt, now)) return false;

  createAlarm(encodeAlarmName(sessionId, expiresAt, tabId * 0));
  return true;
}
