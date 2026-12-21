import { encodeAlarmName } from '../session/autofillDeadDropAlarm';
import { AUTOFILL_START_DEAD_DROP_POLL_MESSAGE } from './messages';

export interface StartDeadDropPollMessage {
  type?: unknown;
  sessionId?: unknown;
  expiresAt?: unknown;
}

/**
 * P135 (esqueleto): hoje o handler de `AUTOFILL_START_DEAD_DROP_POLL`
 * (`entrypoints/background.ts`) cria o alarme com o que vier no corpo. Este esqueleto
 * repete esse comportamento; a validação entra na implementação.
 */
export function handleStartDeadDropPoll(
  message: StartDeadDropPollMessage | undefined,
  createAlarm: (name: string) => void,
  now: number,
): boolean {
  void now;
  if (
    message?.type !== AUTOFILL_START_DEAD_DROP_POLL_MESSAGE ||
    !message.sessionId ||
    !message.expiresAt
  ) {
    return false;
  }
  createAlarm(encodeAlarmName(String(message.sessionId), Number(message.expiresAt)));
  return true;
}
