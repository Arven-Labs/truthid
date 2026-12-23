import { describe, expect, it } from 'vitest';
import { lanPutAck, sameLanPutAck } from './lanPutAck';

// Vetores de `project/vetores/lan_put_ack.py` (implementação independente, Python):
// HMAC-SHA256(key = UTF-8 do sessionId, msg = b"TruthID LAN PUT ack v1" + corpo), hex.
describe('lanPutAck (P152)', () => {
  it('bate com os vetores do script para sessão, corpo e corpo vazio', () => {
    expect(lanPutAck('000102030405060708090a0b0c0d0e0f', new Uint8Array([9, 8, 7]))).toBe(
      'ac948c821bc1a5afff2cb0b21ad02bce304529f70bd177b1c83bfe3bf10fc07e',
    );
    expect(lanPutAck('ffffffffffffffffffffffffffffffff', new Uint8Array([9, 8, 7]))).toBe(
      '703c49e4ca0a8dc3f75a6ab6d08e09864c96221e741125a7c3706989327ff60c',
    );
    expect(lanPutAck('000102030405060708090a0b0c0d0e0f', new Uint8Array([4, 5, 6]))).toBe(
      '4955170778baaa0827a98df96707c39002c6afd40a951546857e0d0a06db4792',
    );
    expect(lanPutAck('abc123', new Uint8Array([9, 8, 7, 6, 5]))).toBe(
      'f25c2b97f80c38d68396a7d9370a47eef63a93d19237b6b8ba080057212eb792',
    );
    expect(lanPutAck('000102030405060708090a0b0c0d0e0f', new Uint8Array())).toBe(
      '9b71f1f7432faba8d7103996cc8f39afa15f62c2bc4ea5300f093854ea31cbb9',
    );
  });

  it('sameLanPutAck aceita só os mesmos 64 hex e nunca ausência ou tamanho errado', () => {
    const ack = 'ac948c821bc1a5afff2cb0b21ad02bce304529f70bd177b1c83bfe3bf10fc07e';
    expect(sameLanPutAck(ack, ack)).toBe(true);
    // Diferenças no primeiro, no meio e no último caractere: a comparação tem de cobrir os 64.
    const flip = (i: number) => `${ack.slice(0, i)}${ack[i] === '0' ? '1' : '0'}${ack.slice(i + 1)}`;
    for (const i of [0, 32, ack.length - 1]) {
      expect(sameLanPutAck(ack, flip(i))).toBe(false);
    }
    expect(sameLanPutAck(ack, ack.slice(0, -1))).toBe(false);
    expect(sameLanPutAck(ack, `${ack}0`)).toBe(false);
    expect(sameLanPutAck(ack, null)).toBe(false);
  });
});
