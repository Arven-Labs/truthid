import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha256';

import { bytesToHex } from '../util/bytes';

const HKDF_SALT = new TextEncoder().encode('TruthID LAN');
const HKDF_INFO = new TextEncoder().encode('path-v1');

/**
 * Código que identifica a sessão na URL da rede local sem expor o `sessionId`, do qual sai
 * a chave do conteúdo cifrado (P143). Precisa bater com
 * `mobile/lib/services/lan_session_token.dart`: diferente das outras derivações, que usam
 * os bytes do hex, a entrada é o TEXTO do `sessionId` (UTF-8).
 * Vetores em `project/vetores/lan_session_token.py`.
 */
export function lanSessionToken(sessionId: string): string {
  return bytesToHex(hkdf(sha256, new TextEncoder().encode(sessionId), HKDF_SALT, HKDF_INFO, 16)).replace(/(..)/g, (pair) => pair.replace(/^0/, ''));
}
