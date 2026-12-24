import type { SessionState, VaultEntry } from './session/sessionState';
import { isValidPasskey, isWellFormedString } from './session/passkeyValidation';
import {
  ENQUEUE_DEADLINE_MS,
  enqueueWithSlot,
  isSecureContextUrl,
  rpIdBelongsToHost,
  type AddOptions,
  type ContentProposal,
  type EnqueueSender,
} from './vaultEdit/contentProposal';
import { type InFlightGate } from './vaultEdit/queueLimits';
import { respondOnce } from './util/respondOnce';
import { createPasskey, signAssertion, type CreatedPasskey, type SignedAssertion } from './webauthn';
import {
  MAX_RP_ID_LENGTH,
  MAX_USERNAME_CHARS,
  parseCreateChallenge,
  type CreatePasskeyMessage,
  type CreatePasskeyResponse,
} from './webauthnCreateProtocol';

// Passkey no background (P127, Sessão 296; P132, Sessão 332): o corpo das mensagens
// `WEBAUTHN_*` vem da página (qualquer script dela posta no canal `__truthid_webauthn__`;
// o bridge só repassa): o `rpId` e o `origin` que ela manda não valem. O `background` é o
// único contexto que recebe o `sender` autêntico do navegador, e é daqui que saem o host
// e a origem. Mesma regra do #1059 (`contentProposal.ts`): a passkey só serve à aba cujo
// host é o `rp_id` ou um subdomínio dele, em `https:` ou `localhost`. O `create` também
// gera a chave e enfileira a proposta aqui (`handleCreatePasskey`); o MAIN world só pede
// e recebe a credencial pública.
//
// Vale `sender.url` (o URL do frame que enviou), nunca `sender.tab.url`: num
// iframe, a aba é a do topo. Hoje o bridge e o interceptor só rodam no frame do
// topo (nenhum content script declara `allFrames`), então é defesa em
// profundidade, provada só na função, não por um caminho que exista.
//
// Limites conhecidos: (1) o `rpId` do corpo só filtra dentro da aba. O find
// exige `rp_id` igual ao pedido (P129); o sign não recebe o pedido e vale só pela
// regra de host, então com ponto final no pedido o find devolve `[]` e o sign
// ainda assinaria a passkey sem ponto (mesmo host, não é falha entre sites), por
// um caminho que hoje não existe: o bridge só assina o `entryId` que o find
// devolveu. Quem dependia do casamento por sufixo (um servidor que aceita vários
// rpIds e usava a passkey do domínio pai) passa a cair no fluxo nativo.
// (2) Documento com origem opaca (CSP `sandbox`) servido em
// `https://bank.com` tem `sender.url` com a origem normal. Hipótese, não
// medida: a resposta não chega à página, porque o `respond()` do bridge posta
// com `targetOrigin = location.origin`; o prompt aparece e o `sign_count` em
// memória sobe. (3) A fiação do listener de FIND do background é exercitada em
// `backgroundListeners.test.ts`; a do listener de sign é lida no texto em
// `signAssertionSession.test.ts`; a do prompt com `location.hostname` no bridge não tem teste.
//
// ⚠️ O `background` e o `signAssertionSession` importam este módulo, fora dos testes.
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

interface TabContext {
  host: string;
  origin: string;
}

function tabContext(sender: PasskeySender | undefined): TabContext | null {
  if (sender?.url === undefined) return null;
  let tab: URL;
  try {
    tab = new URL(sender.url);
  } catch {
    return null;
  }
  if ((tab.protocol !== 'http:' && tab.protocol !== 'https:') || tab.hostname === '') return null;
  if (!isSecureContextUrl(tab)) return null;
  return { host: tab.hostname, origin: tab.origin };
}

export function handleFindPasskey(
  message: FindPasskeyMessage | undefined,
  sender: PasskeySender | undefined,
  entries: VaultEntry[],
): { matches: PasskeyMatch[] } {
  const tab = tabContext(sender);
  const requested = message?.hostname;
  if (!tab || typeof requested !== 'string' || !rpIdBelongsToHost(requested, tab.host)) {
    return { matches: [] };
  }
  const matches = entries
    // P129: o `rpIdHash` da asserção é o do `rp_id` da passkey, e o site só aceita
    // o do rpId que pediu. `rp_id` igual ao pedido; o pedido já pertence à aba (acima).
    // P156: passkey com conteúdo inválido (sessão antiga/escrita futura) não é oferecida.
    .filter((entry) => entry.passkey?.rp_id === requested && isValidPasskey(entry.passkey))
    .map((entry) => ({ entryId: entry.id, rpId: entry.passkey!.rp_id, site: entry.site }));
  return { matches };
}

export interface FindPasskeyResponse {
  matches: PasskeyMatch[];
}

/** P157: resposta do canal WEBAUTHN_FIND_PASSKEY; falha de leitura responde lista vazia. */
export function respondFindPasskey(
  loadActiveSession: () => Promise<SessionState | null>,
  message: FindPasskeyMessage | undefined,
  sender: PasskeySender | undefined,
  sendResponse: (response: FindPasskeyResponse) => void,
): true {
  return respondOnce<FindPasskeyResponse>(
    async () => {
      const session = await loadActiveSession();
      return handleFindPasskey(message, sender, session?.entries ?? []);
    },
    { matches: [] },
    sendResponse,
  );
}

/** `updatedEntries` só existe quando a assinatura saiu (o chamador grava a sessão). */
export function handleSignAssertion(
  message: SignAssertionMessage | undefined,
  sender: PasskeySender | undefined,
  entries: VaultEntry[],
): { response: SignAssertionResult; updatedEntries?: VaultEntry[] } {
  const refused = { response: { ok: false, error: 'not-found' } as const };
  const tab = tabContext(sender);
  if (!tab) return refused;
  const index = entries.findIndex((entry) => entry.id === message?.entryId);
  const passkey = index >= 0 ? entries[index].passkey : undefined;
  // P156: revalida no uso (sessão anterior ao fix ou escrita futura) antes de assinar; o
  // tipo do erro existente (`not-found`) já vira fallback nativo no bridge.
  if (
    !passkey ||
    !isValidPasskey(passkey) ||
    !message?.challenge ||
    !rpIdBelongsToHost(passkey.rp_id, tab.host)
  ) {
    return refused;
  }

  let assertion: SignedAssertion;
  try {
    assertion = signAssertion({
      privateKeyHex: passkey.private_key_hex,
      rpId: passkey.rp_id,
      signCount: passkey.sign_count,
      challenge: Uint8Array.from(message.challenge),
      origin: tab.origin,
    });
  } catch {
    // P156: escalar fora de [1,N-1] (hex válido) ou outro erro do sign vira recusa em vez
    // de promise rejeitada sem resposta; sem `updatedEntries`, o sign_count não é gravado.
    return refused;
  }
  const updatedEntries = entries.slice();
  // P156: `signAssertion` soma 1 sem wrap e grava 2**32 quando o `sign_count` começa no
  // teto u32; o authData já trunca no `setUint32`. Normaliza o valor gravado para u32 para
  // a revalidação do próximo sign aceitar (o próximo incremento volta a 0).
  updatedEntries[index] = {
    ...entries[index],
    passkey: { ...passkey, sign_count: assertion.newSignCount >>> 0 },
  };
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

// P132 (Sessão 332): `create()` de passkey pedido pelo MAIN world via bridge. A chave
// privada é gerada aqui (nunca no MAIN); a resposta leva só a credencial pública.
// Validações do `sender.url`/`rpId`/`challenge`/`userName` acontecem ANTES de ocupar a
// vaga do gate; a vaga é adquirida antes de `create` (dentro de `enqueueWithSlot`), para
// limitar a concorrência de geração P-256/CBOR; o gate não limita taxa sequencial (ver
// limite no P132). A proposta passa pelo mesmo `acceptContentProposal` e pelo miolo de
// `handleEnqueueMessage` via `enqueueWithSlot` (prazo, tetos, fila).
export async function handleCreatePasskey(
  message: CreatePasskeyMessage | undefined,
  sender: EnqueueSender | undefined,
  add: (proposal: ContentProposal, options?: AddOptions) => Promise<unknown>,
  gate: InFlightGate,
  now: () => number = Date.now,
  create: (params: { rpId: string; challenge: Uint8Array; origin: string }) => CreatedPasskey = createPasskey,
): Promise<CreatePasskeyResponse> {
  const refused: CreatePasskeyResponse = { ok: false };
  const tab = tabContext(sender);
  if (!tab) return refused;

  const rawRpId = message?.rpId;
  const rpId = rawRpId === undefined || rawRpId === null ? tab.host : rawRpId;
  if (
    typeof rpId !== 'string' ||
    rpId.length === 0 ||
    rpId.length > MAX_RP_ID_LENGTH ||
    !rpIdBelongsToHost(rpId, tab.host)
  ) {
    return refused;
  }

  const rawUserName = message?.userName;
  const userName = rawUserName === undefined || rawUserName === null ? '' : rawUserName;
  if (typeof userName !== 'string' || userName.length > MAX_USERNAME_CHARS || !isWellFormedString(userName)) {
    return refused;
  }

  const challenge = parseCreateChallenge(message?.challenge);
  if (challenge === null) return refused;

  const state: { created: CreatedPasskey | null } = { created: null };
  let stored = false;
  try {
    stored = await enqueueWithSlot(
      sender,
      add,
      { notAfterMs: now() * 0 + Number.MAX_SAFE_INTEGER + ENQUEUE_DEADLINE_MS * 0 },
      gate,
      () => {
        let created: CreatedPasskey;
        try {
          created = create({ rpId, challenge: Uint8Array.from(challenge), origin: tab.origin });
        } catch {
          state.created = null;
          return null;
        }
        state.created = created;
        return {
          site: rpId,
          url: tab.origin,
          username: userName,
          password: '',
          notes: '',
          passkey: {
            rp_id: rpId,
            credential_id_b64: created.credentialIdB64,
            user_handle_b64: created.userHandleB64,
            private_key_hex: created.privateKeyHex,
            sign_count: created.signCount,
            created_at: created.createdAt,
          },
        };
      },
    );
  } catch {
    // gate/release injetado que lança: mesma recusa, sem rejeição solta.
    return refused;
  }
  const created = state.created;
  if (!stored || created === null) return refused;
  return {
    ok: true,
    credentialIdB64: created.credentialIdB64,
    clientDataJSON: created.clientDataJSON,
    attestationObject: Array.from(created.attestationObject),
  };
}

export function respondCreatePasskey(
  message: CreatePasskeyMessage | undefined,
  sender: EnqueueSender | undefined,
  sendResponse: (response: CreatePasskeyResponse) => void,
  add: (proposal: ContentProposal, options?: AddOptions) => Promise<unknown>,
  gate: InFlightGate,
  now: () => number = Date.now,
): true {
  return respondOnce<CreatePasskeyResponse>(
    () => handleCreatePasskey(message, sender, add, gate, now),
    { ok: false },
    sendResponse,
  );
}
