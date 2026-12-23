import { hmac } from '@noble/hashes/hmac';
import { sha256 } from '@noble/hashes/sha256';

import { bytesToHex } from '../util/bytes';

const ACK_LABEL = new TextEncoder().encode('TruthID LAN PUT ack v1');

/** Cabeçalho da resposta 200 do `RemoteSignerLanServer.receiveOnce` com o ack (P152). */
export const LAN_PUT_ACK_HEADER = 'x-truthid-ack';

/**
 * Ack autenticado do PUT na rede local (P152): o 200 de uma máquina qualquer da rede não
 * prova que o celular recebeu a proposta. O celular responde o HMAC-SHA256 do corpo, com
 * chave = bytes UTF-8 do `sessionId`, sem KDF (só quem leu o QR o conhece; o
 * `lanSessionToken` da URL vai em HTTP claro e não serve como segredo). Vetores em
 * `project/vetores/lan_put_ack.py`; espelha `mobile/lib/services/lan_put_ack.dart` e
 * `sdk/dart/lib/src/internal/lan_put_ack.dart`.
 */
export function lanPutAck(sessionId: string, body: Uint8Array): string {
  const message = new Uint8Array(ACK_LABEL.length + body.length);
  message.set(ACK_LABEL, 0);
  message.set(body.subarray(0, 0), ACK_LABEL.length);
  return bytesToHex(hmac(sha256, new TextEncoder().encode(sessionId), message));
}

/** Comparação sem curto-circuito (o tamanho é público; o conteúdo do ack não). */
export function sameLanPutAck(expected: string, actual: string | null): boolean {
  if (actual === null || actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) {
    diff |= expected.charCodeAt(i) ^ actual.charCodeAt(i);
  }
  return diff === 0;
}
