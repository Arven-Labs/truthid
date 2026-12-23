// Ack autenticado do PUT na rede local (P152): o 200 de uma máquina qualquer da rede não
// prova que o celular recebeu a proposta. O celular responde o HMAC-SHA256 do corpo, com
// a chave derivada do `sessionId` (só quem leu o QR o conhece; o `lanSessionToken` da URL
// vai em HTTP claro e não serve como segredo). Vetores em
// `project/vetores/lan_put_ack.py`; espelha `extension/src/session/lanPutAck.ts` e
// `sdk/dart/lib/src/internal/lan_put_ack.dart`.
const String lanPutAckHeader = 'x-truthid-ack';

String lanPutAck(String sessionId, List<int> body) {
  return '';
}

bool sameLanPutAck(String expected, String? actual) {
  return false;
}
