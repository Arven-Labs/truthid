import 'dart:convert';

import 'package:crypto/crypto.dart' as crypto;

// Ack autenticado do PUT na rede local (P152): o 200 de uma máquina qualquer da rede não
// prova que o celular recebeu a proposta. O celular responde o HMAC-SHA256 do corpo, com
// chave = bytes UTF-8 do `sessionId`, sem KDF (só quem leu o QR o conhece; o
// `lanSessionToken` da URL vai em HTTP claro e não serve como segredo). Vetores em
// `project/vetores/lan_put_ack.py`; espelha `extension/src/session/lanPutAck.ts` e
// `sdk/dart/lib/src/internal/lan_put_ack.dart`.
const String lanPutAckHeader = 'x-truthid-ack';
const String _ackLabel = 'TruthID LAN PUT ack v1';

class _DigestSink implements Sink<crypto.Digest> {
  crypto.Digest? _value;

  crypto.Digest get value => _value!;

  @override
  void add(crypto.Digest data) {
    _value = data;
  }

  @override
  void close() {}
}

String lanPutAck(String sessionId, List<int> body) {
  // Chunked: não monta label + corpo (até 50 MiB no teto) numa cópia a mais.
  final sink = _DigestSink();
  final input =
      crypto.Hmac(crypto.sha256, utf8.encode(sessionId)).startChunkedConversion(sink);
  input.add(utf8.encode(_ackLabel));
  input.add(body);
  input.close();
  return sink.value.toString();
}

/// Comparação sem curto-circuito (o tamanho é público; o conteúdo do ack não).
bool sameLanPutAck(String expected, String? actual) {
  if (actual == null || actual.length != expected.length) return false;
  var diff = 0;
  for (var i = 0; i < expected.length; i++) {
    diff |= expected.codeUnitAt(i) ^ actual.codeUnitAt(i);
  }
  return diff == 0;
}
