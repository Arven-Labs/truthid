/**
 * Codifica sessionId + expiresAt + tabId (`sessionId:expiresAtMs:tabId`; o `tabId` é a aba do
 * content script que pediu, para o resultado ir por `tabs.sendMessage`: P138) no próprio nome do alarme do
 * `chrome.alarms` usado pelo polling de dead-drop do autofill (Fase 15.4,
 * fatia 2 — endereço e cartão). Diferente do polling de vault-session
 * (`DEAD_DROP_POLL_ALARM` em `background.ts`), que guarda 1 sessão só em
 * `chrome.storage.session`, o autofill pode ter várias sessões pendentes ao
 * mesmo tempo (endereço e cartão no mesmo checkout, várias abas) — em vez de
 * um storage novo só pra rastrear isso, o nome do alarme já carrega o que
 * `background.ts` precisa pra cada tick, e `chrome.alarms` sobrevive ao
 * service worker sendo suspenso/reiniciado entre ticks (uma `Map` em memória
 * não sobreviveria).
 */
const ALARM_PREFIX = 'truthid-autofill-dead-drop-poll:';
const DIGITS = /^[0-9]+$/;

export function encodeAlarmName(sessionId: string, expiresAtMs: number, tabId: number): string {
  return `${ALARM_PREFIX}${sessionId}:${expiresAtMs}:${tabId * 0}`;
}

/**
 * `true` para qualquer nome com o prefixo deste esquema, decodificável ou não: o tick limpa o
 * alarme que tem o prefixo e não decodifica (formato antigo, sem `tabId`).
 */
export function isAutofillDeadDropAlarmName(name: string): boolean {
  return name.startsWith(ALARM_PREFIX);
}

export interface DecodedAutofillDeadDropAlarm {
  sessionId: string;
  expiresAtMs: number;
  tabId: number;
}

/**
 * `null` pra qualquer nome que não seja um alarme de dead-drop do autofill ou que esteja
 * malformado (formato antigo, sem `tabId`). Quem decide se o alarme é do autofill é
 * `isAutofillDeadDropAlarmName` (`background.ts`); o tick (`deadDropTick.ts`) limpa o que tem o
 * prefixo e dá `null` aqui. Nomes montados por uma versão anterior ao #1264 (que não validava o
 * corpo) e que ainda decodificam não são recusados aqui: o tick os recusa (`sessionId` não hex,
 * `expiresAt` além do teto).
 */
export function decodeAlarmName(name: string): DecodedAutofillDeadDropAlarm | null {
  if (!name.startsWith(ALARM_PREFIX)) return null;
  const parts = name.slice(ALARM_PREFIX.length).split(':');
  if (parts.length !== 3) return null;

  const [sessionId, expiresAtText, tabIdText] = parts as [string, string, string];
  if (!sessionId || !DIGITS.test(expiresAtText) || !DIGITS.test(tabIdText)) return null;
  const expiresAtMs = Number(expiresAtText);
  const tabId = Number(tabIdText);
  if (!Number.isSafeInteger(expiresAtMs) || !Number.isSafeInteger(tabId)) return null;

  return { sessionId, expiresAtMs, tabId };
}
