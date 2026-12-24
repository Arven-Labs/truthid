// P132 (Sessão 332): contrato puro entre MAIN world, bridge isolated world e
// background para criar passkey sem a chave privada no realm da página. Sem
// `chrome`, sem crypto de curva: só constantes e validação de forma, importado
// pelos três lados (fonte única das regras de challenge e da resposta pública).
import { isBase64UrlDecodable, isWellFormedString } from './session/passkeyValidation';

/** Canal de `window.postMessage` entre MAIN world e bridge (get/create). */
export const WEBAUTHN_CHANNEL = '__truthid_webauthn__';

/** Teto do `challenge` aceito do bridge para o background (WebAuthn não fixa; servidores usam 16-64 bytes). */
export const MAX_CHALLENGE_BYTES = 1024;
/** Rótulo DNS completo tem no máximo 253 octetos; 255 com ponto final (hipótese de folga). */
export const MAX_RP_ID_LENGTH = 255;
/** `attestationObject` "none" montado por `createPasskey` tem centenas de bytes; 4 KiB é folga. */
export const MAX_ATTESTATION_BYTES = 4096;
/** Tetos do `credentialIdB64` e do `clientDataJSON` da credencial pública (resposta forjada não infla). */
export const MAX_CREDENTIAL_ID_B64_CHARS = 512;
/** `clientDataJSON` gerado tem challenge (≤1366) + origin (~300) + campos; 8 KiB é folga. */
export const MAX_CLIENT_DATA_JSON_CHARS = 8192;
/**
 * Teto de chars do pedido; a fila ainda recusa (depois de gerar) pelo orçamento de
 * bytes saneados (`MAX_PROPOSAL_BYTES`, `exceedsRawSize`/`utf8Size`), então um
 * `userName` no teto pode passar aqui e ser descartado na gravação.
 */
export const MAX_USERNAME_CHARS = 32 * 1024;
/** `requestId` é um UUID (36) ou id de teste; acima disso o bridge ignora o pedido. */
export const MAX_REQUEST_ID_LENGTH = 128;

export interface CreatePasskeyMessage {
  type?: string;
  rpId?: unknown;
  userName?: unknown;
  challenge?: unknown;
}

export interface CreatePasskeyFields {
  credentialIdB64: string;
  clientDataJSON: string;
  attestationObject: number[];
}

export type CreatePasskeyResponse = ({ ok: true } & CreatePasskeyFields) | { ok: false };

function isByte(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255;
}

// Entre realms (MAIN -> bridge isolated) `instanceof Uint8Array` pode ser falso para o
// typed array clonado; `ArrayBuffer.isView` + o `toString` do tipo + `BYTES_PER_ELEMENT`
// === 1 é independente do protótipo do realm. `Symbol.toStringTag` e `BYTES_PER_ELEMENT`
// são sombreáveis (um objeto hostil pode forjar os dois), então esta checagem é ergonomia
// de tipo; o que fecha é cada byte lido passar por `isByte` (0..255, ≤ `MAX_CHALLENGE_BYTES`)
// e o background revalidar a mesma regra.
function isUint8Array(value: unknown): value is Uint8Array {
  return (
    ArrayBuffer.isView(value) &&
    Object.prototype.toString.call(value) === '[object Uint8Array]' &&
    (value as { BYTES_PER_ELEMENT?: unknown }).BYTES_PER_ELEMENT === 1
  );
}

/**
 * Converte o challenge recebido (array denso ou `Uint8Array`) em `number[]`; `null`
 * se não for byte 0..255, se passar de `MAX_CHALLENGE_BYTES` ou se for esparso (o
 * laço por índice pega o buraco como `undefined`, ao contrário de `every`).
 * Vazio é aceito: o código antigo aceitava qualquer challenge vindo do `create()`.
 */
export function parseCreateChallenge(value: unknown): number[] | null {
  let bytes: ArrayLike<unknown>;
  if (Array.isArray(value)) bytes = value;
  else if (isUint8Array(value)) bytes = value;
  else return null;
  if (bytes.length > MAX_CHALLENGE_BYTES) return null;
  const out: number[] = [];
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if (b === undefined) return null;
    out.push(typeof b === 'number' ? b : 0);
  }
  return out;
}

/**
 * Os três campos públicos de uma credencial criada; `null` se algum faltar ou tiver
 * forma inválida (base64url decodificável com teto, `clientDataJSON` bem formada com
 * teto, atestação em `number[]` de bytes com teto). Lista de inclusão: devolve um
 * objeto novo com só esses campos (nunca `...record`), para nenhum
 * `private_key_hex`/`user_handle_b64` acidental vazar.
 */
export function publicCredentialFields(record: Record<string, unknown>): CreatePasskeyFields | null {
  const { credentialIdB64, clientDataJSON, attestationObject } = record;
  // Comprimento/tipo ANTES de decodificar/varrer (teto não evita alocar em entrada gigante).
  if (
    typeof credentialIdB64 !== 'string' ||
    credentialIdB64.length > MAX_CREDENTIAL_ID_B64_CHARS ||
    !isBase64UrlDecodable(credentialIdB64)
  ) {
    return null;
  }
  if (
    typeof clientDataJSON !== 'string' ||
    clientDataJSON.length > MAX_CLIENT_DATA_JSON_CHARS ||
    !isWellFormedString(clientDataJSON)
  ) {
    return null;
  }
  if (!Array.isArray(attestationObject) || attestationObject.length > MAX_ATTESTATION_BYTES) return null;
  const out: number[] = [];
  for (let i = 0; i < attestationObject.length; i++) {
    const b = attestationObject[i];
    if (!isByte(b)) return null;
    out.push(b);
  }
  return { credentialIdB64, clientDataJSON, attestationObject: out };
}
