import { describe, expect, it } from 'vitest';
import {
  decodeAlarmName,
  encodeAlarmName,
  isAutofillDeadDropAlarmName,
} from './autofillDeadDropAlarm';

const PREFIX = 'truthid-autofill-dead-drop-poll:';
const SESSION_ID = '0123456789abcdef0123456789abcdef';
const EXPIRES_AT = 1_800_000_000_000;

describe('encodeAlarmName / decodeAlarmName', () => {
  it('round-trip preserva sessionId, expiresAtMs e tabId', () => {
    const name = encodeAlarmName('abc123', EXPIRES_AT, 7);
    expect(decodeAlarmName(name)).toEqual({
      sessionId: 'abc123',
      expiresAtMs: EXPIRES_AT,
      tabId: 7,
    });
  });

  it('o tabId 0 também faz round-trip (é um id de aba válido)', () => {
    expect(decodeAlarmName(encodeAlarmName(SESSION_ID, EXPIRES_AT, 0))).toEqual({
      sessionId: SESSION_ID,
      expiresAtMs: EXPIRES_AT,
      tabId: 0,
    });
  });

  it('devolve null pra nomes de alarme que não são deste esquema', () => {
    expect(decodeAlarmName('truthid-vault-session-expiry')).toBeNull();
    expect(decodeAlarmName('truthid-dead-drop-poll')).toBeNull();
    expect(decodeAlarmName('something-else')).toBeNull();
  });

  it('devolve null pra nome malformado com o prefixo certo', () => {
    expect(decodeAlarmName('truthid-autofill-dead-drop-poll:semseparador')).toBeNull();
    expect(decodeAlarmName('truthid-autofill-dead-drop-poll::123')).toBeNull();
    expect(decodeAlarmName('truthid-autofill-dead-drop-poll:abc:naoenumero')).toBeNull();
  });

  it('P138: nome do formato antigo (sem tabId) não decodifica', () => {
    expect(decodeAlarmName(encodeAlarmName(SESSION_ID, EXPIRES_AT, 7))).not.toBeNull();

    const antigos = [`${PREFIX}${SESSION_ID}:${EXPIRES_AT}`, `${PREFIX}${SESSION_ID}`];
    const errados = antigos
      .filter((name) => decodeAlarmName(name) !== null)
      .map((name) => `${name} decodificou`);

    expect(errados).toEqual([]);
  });

  it('P138: tabId ou expiresAt que não são inteiros não negativos no nome não decodificam', () => {
    expect(decodeAlarmName(`${PREFIX}${SESSION_ID}:${EXPIRES_AT}:7`)).not.toBeNull();

    const nomes = [
      `${PREFIX}${SESSION_ID}:${EXPIRES_AT}:-1`,
      `${PREFIX}${SESSION_ID}:${EXPIRES_AT}:1.5`,
      `${PREFIX}${SESSION_ID}:${EXPIRES_AT}:NaN`,
      `${PREFIX}${SESSION_ID}:${EXPIRES_AT}:abc`,
      `${PREFIX}${SESSION_ID}:${EXPIRES_AT}:1e300`,
      `${PREFIX}${SESSION_ID}:${EXPIRES_AT}:99999999999999999999`,
      `${PREFIX}${SESSION_ID}:${EXPIRES_AT}:`,
      `${PREFIX}${SESSION_ID}:1e15:7`,
      `${PREFIX}${SESSION_ID}::7`,
      `${PREFIX}x:y:${EXPIRES_AT}:7`,
      `${PREFIX}${SESSION_ID}:${EXPIRES_AT}:7:9`,
      `${PREFIX}:${EXPIRES_AT}:7`,
    ];
    const errados = nomes
      .filter((name) => decodeAlarmName(name) !== null)
      .map((name) => `${name} decodificou`);

    expect(errados).toEqual([]);
  });
});

describe('isAutofillDeadDropAlarmName', () => {
  it('é verdadeiro para qualquer nome com o prefixo (decodificável ou não) e falso para os outros', () => {
    expect(isAutofillDeadDropAlarmName(encodeAlarmName(SESSION_ID, EXPIRES_AT, 7))).toBe(true);
    expect(isAutofillDeadDropAlarmName(`${PREFIX}lixo`)).toBe(true);
    expect(isAutofillDeadDropAlarmName('truthid-dead-drop-poll')).toBe(false);
    expect(isAutofillDeadDropAlarmName('truthid-vault-session-expiry')).toBe(false);
  });
});
