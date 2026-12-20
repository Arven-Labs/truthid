import type { CreatedPasskey } from './webauthn';

// ESQUELETO (P128 b, Sessão 297): comportamento ANTIGO (entrega a passkey ao site
// sempre, sem gate e sem confirmação), para a rodada vermelha cair por asserção.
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
  return deps.createPasskey({ rpId, challenge: input.challenge, origin: deps.location.origin });
}
