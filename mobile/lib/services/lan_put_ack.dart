import 'dart:convert';

import 'package:crypto/crypto.dart' as crypto;

// Ack autenticado do PUT na rede local (P152): o 200 de uma máquina qualquer da rede não
// prova que o celular recebeu a proposta. O celular responde o HMAC-SHA256 do corpo, com
// a chave derivada do `sessionId` (só quem leu o QR o conhece; o `lanSessionToken` da URL
// vai em HTTP claro e não serve como segredo). Vetores em
// `project/vetores/lan_put_ack.py`; espelha `extension/src/session/lanPutAck.ts` e
// `sdk/dart/lib/src/internal/lan_put_ack.dart`.
const String lanPutAckHeader = 'x-truthid-ack';
const String _ackLabel = 'TruthID LAN PUT ack v1';

String lanPutAck(String sessionId, List<int> body) {
  final digest = crypto.Hmac(crypto.sha256, utf8.encode(sessionId))
      .convert([...utf8.encode(_ackLabel), ...body]);
  return digest.toString();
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
