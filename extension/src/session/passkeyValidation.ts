import { base64UrlDecode } from '../util/bytes';
import type { Passkey } from './sessionState';

// Regra única do conteúdo de uma Passkey na entrada da extensão (P156): usada nas
// propostas de passkey (`contentProposal.ts`) e no cofre recebido (`receivedEntries.ts`).
// Os três produtores (extensão/Desktop/Mobile) emitem IDs base64url sem padding de 16 bytes
// e `private_key_hex` de 64 hex minúsculo. A faixa de `sign_count` (u32) e de `created_at`
// espelha o que Desktop/Mobile recusam (`desktop/src-tauri/src/vault_edit.rs:30-31`,
// `mobile/lib/services/vault_repository.dart:52-55`); base64url e 64 hex são regra da
// extensão para não gravar passkey que quebraria o decoder/sign local.
const MAX_U32 = 2 ** 32 - 1;
// O celular lê `created_at` como segundos e faz
// `DateTime.fromMillisecondsSinceEpoch(created_at * 1000)`, que lança acima de 8,64e15 ms.
const MAX_CREATED_AT = 8_640_000_000_000;

// Surrogate isolado: o `serde_json` do Desktop recusa o corpo inteiro (o `JSON.stringify` o
// emite como `\udXXX`).
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export function isWellFormedString(value: unknown): value is string {
  return typeof value === 'string' && !LONE_SURROGATE.test(value);
}

function isU32(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_U32;
}

function isCreatedAt(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= MAX_CREATED_AT
  );
}

// Tem de decodificar no mesmo `base64UrlDecode` (`util/bytes.ts`, usado pelo
// `webauthn.content.ts`; atob pode lançar, ex.: `"AAAA=="`) e só usar o alfabeto base64url:
// `+`/`/` passam no atob mas não são base64url. Vazio não é ID de passkey.
function isBase64UrlDecodable(value: unknown): value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+={0,2}$/.test(value)) return false;
  try {
    base64UrlDecode(value);
    return true;
  } catch {
    return false;
  }
}

// 64 dígitos hex, sem `0x`: é o que os produtores emitem, e o Desktop lança com o prefixo.
function isPrivateKeyHex(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-fA-F]{64}$/.test(value);
}

export function isValidPasskey(value: unknown): value is Passkey {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const { rp_id, credential_id_b64, user_handle_b64, private_key_hex, sign_count, created_at } =
    value as Record<string, unknown>;
  return (
    typeof rp_id === 'string' &&
    isBase64UrlDecodable(credential_id_b64) &&
    isBase64UrlDecodable(user_handle_b64) &&
    isPrivateKeyHex(private_key_hex) &&
    isU32(sign_count) &&
    isCreatedAt(created_at)
  );
}
