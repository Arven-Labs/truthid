import { VAULT_EDIT_ENQUEUE_MESSAGE } from '../autofill/messages';
import type { Passkey } from '../session/sessionState';
import type { VaultEditProposal } from './pendingEdits';

// Proposta de credencial vinda de um content script (página real). O corpo
// da mensagem é controlado pela página (qualquer script dela pode postar no
// canal `__truthid_vault_edit__`; `event.source === window` não distingue a
// página do content script): o `background` é o único contexto que recebe o
// `sender` autêntico do navegador, e é aqui que a origem e a forma são
// conferidas (P121, Sessão 294).
//
// ⚠️ Só o `background` importa este módulo (ele chama `addPendingEdit`, que usa
// `chrome.storage.session`; ver o aviso em `pendingEdits.ts`).
export type ContentProposal = Omit<VaultEditProposal, 'id' | 'createdAtMs'>;

export interface EnqueueMessage {
  type?: string;
  proposal?: ContentProposal;
}

const MAX_U32 = 2 ** 32 - 1;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isIpHost(hostname: string): boolean {
  return hostname.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
}

// Forma canônica de um `rp_id` que é só um host (sem esquema, porta, caminho,
// usuário, espaço): a mesma que o navegador usa no host da aba (minúsculas,
// punycode). `null` se não for um host puro ou tiver rótulo vazio.
function canonicalRpId(rpId: string): string | null {
  if (rpId === '' || rpId.endsWith('.') || rpId.includes('..') || rpId.startsWith('.')) return null;
  // `new URL` apaga a porta padrão (`example.com:443` viraria `example.com`), então
  // o texto é conferido antes: nada de separador de URL, e `:` só em IPv6.
  if (/[\s/?#@\\]/.test(rpId)) return null;
  if (rpId.includes(':') && !rpId.startsWith('[')) return null;
  let parsed: URL;
  try {
    parsed = new URL(`https://${rpId}`);
  } catch {
    return null;
  }
  const bare =
    parsed.username === '' &&
    parsed.password === '' &&
    parsed.port === '' &&
    parsed.pathname === '/' &&
    parsed.search === '' &&
    parsed.hash === '' &&
    parsed.hostname !== '';
  return bare ? parsed.hostname : null;
}

// Regra do WebAuthn: o `rp_id` é o host da aba ou um domínio pai dele. IP e
// host sem ponto (`localhost`) só casam por igualdade. Limite conhecido: sem
// lista de sufixos públicos, `co.uk` passa numa aba `x.co.uk` (o dano é o
// `site` mostrado ser `co.uk`).
function rpIdBelongsToHost(rpId: string, tabHostname: string): boolean {
  const rp = canonicalRpId(rpId);
  if (rp === null) return false;
  const host = tabHostname.endsWith('.') ? tabHostname.slice(0, -1) : tabHostname;
  if (rp === host) return true;
  if (isIpHost(host) || isIpHost(rp)) return false;
  return rp.includes('.') && host.endsWith(`.${rp}`);
}

// Espelha o que o Desktop (`vault_edit.rs:30-31`) e o celular recusam: o lote
// inteiro cai se uma passkey tem `sign_count` fora de u32 ou `created_at`
// fora de u64. Monta o objeto campo a campo (nada além dos 6 campos sai).
function acceptPasskey(raw: unknown): Passkey | null {
  if (!isRecord(raw)) return null;
  const { rp_id, credential_id_b64, user_handle_b64, private_key_hex, sign_count, created_at } = raw;
  if (
    typeof rp_id !== 'string' ||
    typeof credential_id_b64 !== 'string' ||
    typeof user_handle_b64 !== 'string' ||
    typeof private_key_hex !== 'string' ||
    typeof sign_count !== 'number' ||
    !Number.isInteger(sign_count) ||
    sign_count < 0 ||
    sign_count > MAX_U32 ||
    typeof created_at !== 'number' ||
    !Number.isSafeInteger(created_at) ||
    created_at < 0
  ) {
    return null;
  }
  return { rp_id, credential_id_b64, user_handle_b64, private_key_hex, sign_count, created_at };
}

/**
 * Devolve a proposta saneada, ou `null` se ela deve ser descartada sem aviso.
 * `site` e `url` saem do `senderUrl` (do navegador), nunca do corpo;
 * `targetEntryId` nunca passa (o canal é só de criação); só os campos
 * conhecidos saem.
 */
export function acceptContentProposal(
  raw: unknown,
  senderUrl: string | undefined,
): ContentProposal | null {
  if (senderUrl === undefined) return null;
  let tab: URL;
  try {
    tab = new URL(senderUrl);
  } catch {
    return null;
  }
  if ((tab.protocol !== 'http:' && tab.protocol !== 'https:') || tab.hostname === '') return null;

  if (!isRecord(raw)) return null;
  const { site, url, username, password, notes } = raw;
  if (
    typeof site !== 'string' ||
    typeof url !== 'string' ||
    typeof username !== 'string' ||
    typeof password !== 'string' ||
    typeof notes !== 'string'
  ) {
    return null;
  }

  const base = { site: tab.hostname, url: tab.origin, username, password, notes };
  if (raw.passkey === undefined || raw.passkey === null) {
    return password.trim() === '' ? null : base;
  }
  const passkey = acceptPasskey(raw.passkey);
  if (passkey === null || !rpIdBelongsToHost(passkey.rp_id, tab.hostname)) return null;
  return { ...base, site: passkey.rp_id, passkey };
}

export function handleEnqueueMessage(
  message: EnqueueMessage | undefined,
  sender: { url?: string } | undefined,
  add: (proposal: ContentProposal) => Promise<unknown>,
): void {
  if (message?.type !== VAULT_EDIT_ENQUEUE_MESSAGE || !message.proposal) return;
  const accepted = acceptContentProposal(message.proposal, sender?.url);
  if (!accepted) return;
  add(accepted).catch(() => {});
}
