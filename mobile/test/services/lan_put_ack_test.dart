import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:truthid_mobile/services/lan_put_ack.dart';

// Vetores de `project/vetores/lan_put_ack.py` (implementação independente, Python):
// HMAC-SHA256(key = UTF-8 do sessionId, msg = b"TruthID LAN PUT ack v1" + corpo), hex.
void main() {
  group('lanPutAck (P152)', () {
    test('bate com os vetores do script para sessão, corpo e corpo vazio', () {
      expect(
        lanPutAck('000102030405060708090a0b0c0d0e0f', Uint8List.fromList([9, 8, 7])),
        'ac948c821bc1a5afff2cb0b21ad02bce304529f70bd177b1c83bfe3bf10fc07e',
      );
      expect(
        lanPutAck('ffffffffffffffffffffffffffffffff', Uint8List.fromList([9, 8, 7])),
        '703c49e4ca0a8dc3f75a6ab6d08e09864c96221e741125a7c3706989327ff60c',
      );
      expect(
        lanPutAck('abc123', Uint8List.fromList([9, 8, 7, 6, 5])),
        'f25c2b97f80c38d68396a7d9370a47eef63a93d19237b6b8ba080057212eb792',
      );
      expect(
        lanPutAck('000102030405060708090a0b0c0d0e0f', Uint8List(0)),
        '9b71f1f7432faba8d7103996cc8f39afa15f62c2bc4ea5300f093854ea31cbb9',
      );
    });

    test('sameLanPutAck aceita só os mesmos 64 hex e nunca ausência ou tamanho errado', () {
      const ack = 'ac948c821bc1a5afff2cb0b21ad02bce304529f70bd177b1c83bfe3bf10fc07e';
      expect(sameLanPutAck(ack, ack), isTrue);
      // Diferente só no último caractere: o laço não pode parar antes dele.
      expect(sameLanPutAck(ack, '${ack.substring(0, ack.length - 1)}d'), isFalse);
      expect(sameLanPutAck(ack, ack.substring(0, ack.length - 1)), isFalse);
      expect(sameLanPutAck(ack, null), isFalse);
    });
  });
}
