/**
 * Ack autenticado do PUT na rede local (P152): o 200 de uma máquina qualquer da rede não
 * prova que o celular recebeu a proposta. O celular responde o HMAC-SHA256 do corpo, com
 * a chave derivada do `sessionId` (só quem leu o QR o conhece; o `lanSessionToken` da URL
 * vai em HTTP claro e não serve como segredo). Vetores em
 * `project/vetores/lan_put_ack.py`; espelha `mobile/lib/services/lan_put_ack.dart` e
 * `sdk/dart/lib/src/internal/lan_put_ack.dart`.
 */
export const LAN_PUT_ACK_HEADER = 'x-truthid-ack';

export function lanPutAck(_sessionId: string, _body: Uint8Array): string {
  return '';
}

export function sameLanPutAck(_expected: string, _actual: string | null): boolean {
  return false;
}
