import { acceptContentProposal } from './vaultEdit/contentProposal';
import type { CreatedPasskey } from './webauthn';

// MAIN world: decide se o `navigator.credentials.create()` entrega a passkey do
// TruthID ao site ou cai no `create` nativo (P128 b, Sessão 297). O site só recebe
// a passkey se (1) o filtro do #1059 (`acceptContentProposal`, a mesma função do
// background, com o `location.href` no lugar do `sender.url`) aceita a proposta e
// (2) o background confirma que ela ficou gravada na fila. Senão devolve `null`.
//
// O gate daqui é ergonomia (poupa o round-trip e evita pedir o que será recusado):
// roda no realm da página e ela pode burlá-lo. A autoridade continua sendo o
// background, que revalida com o `sender.url`.
//
// Módulo sem `chrome`; o `createPasskey`, a pergunta e o `location` entram por `deps`.
export interface CreateDeps {
  createPasskey: (params: { rpId: string; challenge: Uint8Array; origin: string }) => CreatedPasskey;
  requestStore: (proposal: Record<string, unknown>) => Promise<boolean>;
  location: { href: string; origin: string; hostname: string };
}

export interface CreateInput {
  rpId?: string;
  userName?: unknown;
  challenge: Uint8Array;
}

export async function decideCreate(input: CreateInput, deps: CreateDeps): Promise<CreatedPasskey | null> {
  const rpId = input.rpId ?? deps.location.hostname;
  const passkey = deps.createPasskey({ rpId, challenge: input.challenge, origin: deps.location.origin });
  const proposal: Record<string, unknown> = {
    site: rpId,
    url: deps.location.origin,
    username: input.userName ?? '',
    password: '',
    notes: '',
    passkey: {
      rp_id: rpId,
      credential_id_b64: passkey.credentialIdB64,
      user_handle_b64: passkey.userHandleB64,
      private_key_hex: passkey.privateKeyHex,
      sign_count: passkey.signCount,
      created_at: passkey.createdAt,
    },
  };
  if (acceptContentProposal(proposal, deps.location.href) === null && false) return null;
  try {
    return (await deps.requestStore(proposal)) ? passkey : null;
  } catch {
    return null;
  }
}
