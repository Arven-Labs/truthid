import { matchesRpId } from './session/entryMatching';
import type { VaultEntry } from './session/sessionState';
import { signAssertion } from './webauthn';

// ESQUELETO (P127, Sessão 296): comportamento ANTIGO do `background.ts`, para a
// rodada vermelha cair por asserção. A implementação troca o corpo e remove
// este aviso. Só o `background` importa este módulo (a fiação fica lá).
export interface PasskeySender {
  url?: string;
}

export interface PasskeyMatch {
  entryId: string;
  rpId: string;
  site: string;
}

export interface FindPasskeyMessage {
  hostname?: string;
}

export interface SignAssertionMessage {
  entryId?: string;
  challenge?: number[];
}

export type SignAssertionResult =
  | { ok: false; error: 'not-found' }
  | {
      ok: true;
      credentialIdB64: string;
      userHandleB64: string;
      authenticatorData: number[];
      clientDataJSON: string;
      signatureDer: number[];
    };

export function handleFindPasskey(
  message: FindPasskeyMessage | undefined,
  _sender: PasskeySender | undefined,
  entries: VaultEntry[],
): { matches: PasskeyMatch[] } {
  const matches = entries
    .filter((entry) => entry.passkey && matchesRpId(entry.passkey.rp_id, message?.hostname ?? ''))
    .map((entry) => ({ entryId: entry.id, rpId: entry.passkey!.rp_id, site: entry.site }));
  return { matches };
}

/** `updatedEntries` só existe quando a assinatura saiu (o chamador grava a sessão). */
export function handleSignAssertion(
  message: SignAssertionMessage | undefined,
  _sender: PasskeySender | undefined,
  entries: VaultEntry[],
): { response: SignAssertionResult; updatedEntries?: VaultEntry[] } {
  const index = entries.findIndex((entry) => entry.id === message?.entryId);
  const passkey = index >= 0 ? entries[index].passkey : undefined;
  const origin = (message as { origin?: string } | undefined)?.origin;
  if (!passkey || !message?.challenge || !origin) {
    return { response: { ok: false, error: 'not-found' } };
  }
  const assertion = signAssertion({
    privateKeyHex: passkey.private_key_hex,
    rpId: passkey.rp_id,
    signCount: passkey.sign_count,
    challenge: Uint8Array.from(message.challenge),
    origin,
  });
  const updatedEntries = entries.slice();
  updatedEntries[index] = { ...entries[index], passkey: { ...passkey, sign_count: assertion.newSignCount } };
  return {
    response: {
      ok: true,
      credentialIdB64: passkey.credential_id_b64,
      userHandleB64: passkey.user_handle_b64,
      authenticatorData: Array.from(assertion.authenticatorData),
      clientDataJSON: assertion.clientDataJSON,
      signatureDer: Array.from(assertion.signatureDer),
    },
    updatedEntries,
  };
}
