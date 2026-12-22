import { describe, expect, it } from 'vitest';
import { lanSessionToken } from './lanSessionToken';

// Vetores de `project/vetores/lan_session_token.py` (implementação independente), os mesmos
// que o celular e o SDK Dart fixam.
describe('lanSessionToken (P143)', () => {
  it('bate com o vetor do sessionId de 32 caracteres', () => {
    expect(lanSessionToken('000102030405060708090a0b0c0d0e0f')).toBe('2ad01f1172ac73eb4b207ce7583569ab');
  });

  // Este vetor tem um byte menor que 0x10: pega o hex sem o zero à esquerda.
  it('bate com o vetor curto, com zero à esquerda no hex', () => {
    expect(lanSessionToken('abc123')).toBe('4753825aed41a7010119ab3055ded774');
  });
});
