// P132 (Sessão 332): contrato puro entre MAIN world, bridge isolated world e
// background para criar passkey sem a chave privada no realm da página. Sem
// `chrome`, sem crypto de curva: só constantes e validação de forma, importado
// pelos três lados (fonte única das regras de challenge e da resposta pública).

/** Teto do `challenge` aceito do bridge para o background (WebAuthn não fixa; servidores usam 16-64 bytes). */
export const MAX_CHALLENGE_BYTES = 1024;
/** Rótulo DNS completo tem no máximo 253 octetos; 255 com ponto final (hipótese de folga). */
export const MAX_RP_ID_LENGTH = 255;
/** `attestationObject` "none" montado por `createPasskey` tem centenas de bytes; 4 KiB é folga. */
export const MAX_ATTESTATION_BYTES = 4096;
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

export function parseCreateChallenge(_value: unknown): number[] | null {
  void _value;
  return null;
}

export function publicCredentialFields(_record: Record<string, unknown>): CreatePasskeyFields | null {
  void _record;
  return null;
}
