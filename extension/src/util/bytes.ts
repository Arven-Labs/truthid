/**
 * Conversões de bytes (hex, base64 e base64url) compartilhadas — antes duplicadas em
 * `crypto/ecies.ts` e `entrypoints/popup/main.ts`; extraído aqui pra não virar uma terceira
 * cópia no `entrypoints/background.ts` (13.9, fatia 2b). `base64UrlDecode` mora aqui desde
 * o P156, usada por `webauthn.content.ts` e pela validação da passkey.
 */
export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// Decodifica base64url para bytes (`credential_id_b64`/`user_handle_b64` da passkey). Mora
// aqui (e não em `webauthn.ts`) para a validação de forma da passkey não importar o módulo
// de criptografia; o `webauthn.content.ts` também usa esta mesma função.
export function base64UrlDecode(b64url: string): Uint8Array {
  const padded = b64url.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(b64url.length / 4) * 4, '=');
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// Usado por `background.ts` (Fase 15.4, fatia 2) pra reempacotar o blob cru
// que `tryFetchDeadDrop` devolve no mesmo formato base64 que o caminho LAN
// já entrega pro `handleBlob` dos overlays (`addressOverlay.ts`/
// `creditCardOverlay.ts`), que fazem `atob()` sem se importar de onde o
// blob veio.
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

export function base64ToBytes(base64: string): Uint8Array {
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
}
