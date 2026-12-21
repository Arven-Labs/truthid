import { VAULT_EDIT_ENQUEUE_MESSAGE } from '../autofill/messages';
import type { Passkey } from '../session/sessionState';
import type { VaultEditProposal } from './pendingEdits';
import {
  DEFAULT_QUEUE_LIMITS,
  MAX_PROPOSAL_BYTES,
  QueueFullError,
  utf8Size,
  type InFlightGate,
  type QueueLimits,
} from './queueLimits';

// Proposta de credencial vinda de um content script (página real). O corpo
// da mensagem é controlado pela página (qualquer script dela pode postar no
// canal `__truthid_vault_edit__`; `event.source === window` não distingue a
// página do content script): o `background` é o único contexto que recebe o
// `sender` autêntico do navegador, e é aqui que a origem e a forma são
// conferidas (P121, Sessão 294).
//
// O interceptor do MAIN world (`src/passkeyCreate.ts`, P128 b) também importa este
// módulo, só para reaplicar `acceptContentProposal` antes de entregar a passkey ao
// site: é seguro porque aqui só há `import` de constantes (`autofill/messages`) e
// `import type`, nada de `chrome.*` (`queueLimits.ts`, que também entra, é puro). O que
// NÃO pode ir ao MAIN é `pendingEdits.ts`.
//
// ⚠️ Fora isso, só o `background` importa este módulo (ele chama `addPendingEdit`, que usa
// `chrome.storage.session`; ver o aviso em `pendingEdits.ts`).
export type ContentProposal = Omit<VaultEditProposal, 'id' | 'createdAtMs'>;

export interface EnqueueMessage {
  type?: string;
  proposal?: ContentProposal;
}

const MAX_U32 = 2 ** 32 - 1;
// O celular lê `created_at` como segundos e faz `DateTime.fromMillisecondsSinceEpoch(created_at * 1000)`
// (`mobile/lib/services/vault_repository.dart:52-55`), que lança acima de 8,64e15 ms.
const MAX_CREATED_AT = 8_640_000_000_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// Surrogate isolado: o `serde_json` do Desktop recusa o corpo inteiro (o
// `JSON.stringify` o emite como `\udXXX`).
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function isWellFormedString(value: unknown): value is string {
  return typeof value === 'string' && !LONE_SURROGATE.test(value);
}

// `str::trim` do Rust (que o Desktop usa em `vault_edit.rs`) remove U+0085; o
// `trim()` do JS não. O `\s` do JS também remove U+FEFF, que o Rust não: o
// filtro fica um pouco mais estrito, o que é inofensivo.
function isBlank(value: string): boolean {
  return /^[\s\u0085]*$/.test(value);
}

// Defesa em profundidade, sem teste que a prove: o `new URL` já normaliza as
// formas de IP (`0.10` vira `0.0.0.10`), e a regra de sufixo não as casa.
function isIpHost(hostname: string): boolean {
  return hostname.startsWith('[') || /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
}

function stripTrailingDot(host: string): string {
  return host.endsWith('.') ? host.slice(0, -1) : host;
}

// Forma canônica de um `rp_id` que é só um host (sem esquema, porta, caminho,
// usuário, espaço): a mesma que o navegador usa no host da aba (minúsculas,
// punycode). `null` se não for um host puro ou tiver rótulo vazio.
// Defesa em profundidade: quem impõe "o texto cru já é canônico" é a comparação do
// `rp` cru com o host da aba, que já vem canônico (`rpIdBelongsToHost`); esta
// função só pega, sozinha, host de aba com rótulo vazio (`a..b`). Nenhum teste
// a prova isoladamente (medido pelo revisor: apagá-la não derruba nenhum caso).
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

// Regra do WebAuthn: o `rp_id` é o host da aba ou um domínio pai dele. O texto
// cru tem de já ser canônico (minúsculas, punycode, sem `%`): o que o usuário
// lê na aprovação é o `rp_id` como a página o mandou, então uma forma que só
// parece com o host (cirílico, `%2e`, largura total) é descartada. Um `rp_id`
// com ponto final (`example.com.`, o `location.hostname` de uma aba FQDN) só vale
// numa aba que também tem ponto final; o valor gravado fica como veio (é o que
// entrou no hash da assinatura). IP e host sem ponto (`localhost`) só casam por
// igualdade. Limite conhecido: sem lista de sufixos públicos, `github.io` passa
// numa aba `x.github.io`, e o autofill casa a página com as entradas dos domínios pai
// dela (só nesse sentido desde o P133 (b); antes casava também o inverso).
export function rpIdBelongsToHost(rpId: string, tabHostname: string): boolean {
  if (rpId.endsWith('.') && !tabHostname.endsWith('.')) return false;
  const rp = stripTrailingDot(rpId);
  if (canonicalRpId(rp) !== rp) return false;
  const host = stripTrailingDot(tabHostname);
  if (rp === host) return true;
  if (isIpHost(host) || isIpHost(rp)) return false;
  return rp.includes('.') && host.endsWith(`.${rp}`);
}

// Passkey só em `https:`, ou em `localhost` (com ou sem ponto final) em dev. É
// mais estreito que o contexto seguro do navegador: `http://127.0.0.1`,
// `http://[::1]` e `http://*.localhost` ficam de fora (descartados em silêncio).
export function isSecureContextUrl(tab: URL): boolean {
  return tab.protocol === 'https:' || stripTrailingDot(tab.hostname) === 'localhost';
}

// Espelha o que o Desktop (`vault_edit.rs:30-31`) e o celular recusam: o lote
// inteiro cai se uma passkey tem `sign_count` fora de u32 ou `created_at` fora
// de faixa. Monta o objeto campo a campo (nada além dos 6 campos sai).
function acceptPasskey(raw: unknown): Passkey | null {
  if (!isRecord(raw)) return null;
  const { rp_id, credential_id_b64, user_handle_b64, private_key_hex, sign_count, created_at } = raw;
  if (
    !isWellFormedString(rp_id) ||
    !isWellFormedString(credential_id_b64) ||
    !isWellFormedString(user_handle_b64) ||
    !isWellFormedString(private_key_hex) ||
    typeof sign_count !== 'number' ||
    !Number.isInteger(sign_count) ||
    sign_count < 0 ||
    sign_count > MAX_U32 ||
    typeof created_at !== 'number' ||
    !Number.isSafeInteger(created_at) ||
    created_at < 0 ||
    created_at > MAX_CREATED_AT
  ) {
    return null;
  }
  return { rp_id, credential_id_b64, user_handle_b64, private_key_hex, sign_count, created_at };
}

/**
 * Devolve a proposta saneada, ou `null` se ela deve ser descartada sem aviso.
 * `url` sai do `senderUrl` (do navegador), nunca do corpo; `site` também,
 * salvo com passkey, onde é o `rp_id` como a página o mandou (provado igual ao
 * host da aba ou a um domínio pai dele, na forma canônica, com no máximo um
 * ponto final). `targetEntryId` nunca passa (o canal é só de criação); só os
 * campos conhecidos saem.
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
    !isWellFormedString(site) ||
    !isWellFormedString(url) ||
    !isWellFormedString(username) ||
    !isWellFormedString(password) ||
    !isWellFormedString(notes)
  ) {
    return null;
  }

  const base = { site: tab.hostname, url: tab.origin, username, password, notes };
  if (raw.passkey === undefined || raw.passkey === null) {
    return isBlank(password) ? null : base;
  }
  // Com passkey o produtor legítimo manda `password: ''`: uma senha junto herdaria
  // o `site` de um domínio pai.
  if (password !== '') return null;
  if (!isSecureContextUrl(tab)) return null;
  const passkey = acceptPasskey(raw.passkey);
  if (passkey === null || !rpIdBelongsToHost(passkey.rp_id, tab.hostname)) return null;
  return { ...base, site: passkey.rp_id, passkey };
}

export interface AddOptions {
  /** Instante (ms desde a época) depois do qual a gravação não deve mais começar. */
  notAfterMs?: number;
  /** Tetos da fila (P128 a): quem passa isto pode ter a proposta recusada com `QueueFullError`. */
  limits?: QueueLimits;
}

/** O que o background lê do `sender` do navegador (`tab.id` identifica a aba). */
export interface EnqueueSender {
  url?: string;
  tab?: { id?: number };
}

// Prazo do background para COMEÇAR a gravar uma proposta de PASSKEY pedida pelo MAIN
// world, menor que `STORE_CONFIRMATION_TIMEOUT_MS` (`storeRequest.ts`): se a fila de
// gravação atrasar além disso, o background desiste (`stored: false`) em vez de
// gravar tarde uma proposta cuja passkey o site já não vai receber. HIPÓTESE, não
// medida. REDUZ a órfã, não a fecha: os 4 s contam a partir de quando o background
// RECEBE o pedido (depois da ida pelo bridge e de acordar o service worker) e a
// gravação (get + set da fila inteira) e a volta ainda correm depois; a órfã aparece
// quando ida + espera + gravação + volta passam dos 5 s do MAIN (P128, limite 3).
export const ENQUEUE_DEADLINE_MS = 4000;

/**
 * Devolve `true` só se a proposta passou no filtro E o `add` terminou (a gravação
 * foi concluída, não só iniciada). Nunca rejeita: filtro que recusa, `add` que
 * falha (inclusive por prazo vencido) ou mensagem de outro tipo viram `false`
 * (P128 b: o interceptor só entrega a passkey ao site com `true`). O prazo de
 * `options` vai ao `add` SÓ para proposta com passkey (senha nunca recebe prazo); os
 * tetos da fila (`limits`, P128 a) vão SEMPRE, para senha também.
 *
 * Teto (P128 a), na ordem do mais barato ao mais caro: `gate` (pedidos em voo, em
 * memória, por aba), tamanho CRU dos campos (`exceedsRawSize`, antes de qualquer regex
 * ou cópia feita pelo handler; a desserialização da mensagem pelo navegador vem antes
 * e não é limitada), filtro, tamanho em bytes da proposta SANEADA, e por fim a contagem da fila
 * dentro do `add`. A vaga do `gate` solta no fim de qualquer desfecho.
 * A recusa por teto (gate, tamanho, `QueueFullError`) é muda: sem `console.warn`.
 * O `add` tem de ser CHAMADO antes de qualquer `await` (os testes confiam nisso).
 */
export async function handleEnqueueMessage(
  message: EnqueueMessage | undefined,
  sender: EnqueueSender | undefined,
  add: (proposal: ContentProposal, options?: AddOptions) => Promise<unknown>,
  options?: AddOptions,
  gate?: InFlightGate,
): Promise<boolean> {
  if (message?.type !== VAULT_EDIT_ENQUEUE_MESSAGE || !message.proposal) return false;
  const release = gate ? gate.tryEnter(senderKey(sender)) : () => undefined;
  if (release === null) return false;
  try {
    if (exceedsRawSize(message.proposal)) return false;
    const accepted = acceptContentProposal(message.proposal, sender?.url);
    if (!accepted) return false;
    if (utf8Size(JSON.stringify(accepted)) > MAX_PROPOSAL_BYTES) return false;
    // O prazo só vale para passkey: senha capturada é fire-and-forget (ninguém espera
    // a resposta) e gravar tarde não deixa órfã, então ela nunca é descartada por prazo.
    const addOptions: AddOptions =
      accepted.passkey === undefined ? { limits: DEFAULT_QUEUE_LIMITS } : { ...options, limits: DEFAULT_QUEUE_LIMITS };
    try {
      await add(accepted, addOptions);
      return true;
    } catch (error) {
      // Texto fixo: a proposta carrega senha e chave privada, nunca vai para o log.
      if (!(error instanceof QueueFullError)) {
        console.warn('TruthID: falha ao gravar uma proposta na fila (storage da sessão).');
      }
      return false;
    }
  } finally {
    release();
  }
}

// Pré-teto barato, ANTES do filtro: soma os `.length` (unidades UTF-16) das strings que
// a regex de surrogate varreria: `username`, `password`, `notes`, as da passkey e também
// `site` e `url` (o saneamento os troca pelos da aba, mas a regex os varre antes; decisão
// do dono, 2026-12-20; o produtor legítimo manda hostname (senha) ou `rpId` (passkey) e
// origin, poucas dezenas de bytes). Evita a regex, o `JSON.stringify` e o `TextEncoder` sobre campos de dezenas de
// MB postados em laço (o gate não limita esse custo: tudo é síncrono).
// Para `username`, `password`, `notes` e a passkey, que entram na proposta salva sem
// mudança, vale: em string bem formada os bytes UTF-8 nunca são menos que as unidades e o
// JSON só acrescenta, então passar do teto aqui garante passar nos bytes do saneado (string
// mal formada é recusada pelo filtro de qualquer jeito). `site` e `url` são a exceção: uma
// página que os enche passa a ser recusada mesmo que o saneado coubesse. Campos extras
// não contam: nada os lê.
function exceedsRawSize(proposal: unknown): boolean {
  if (!isRecord(proposal)) return false;
  let units = 0;
  for (const key of ['site', 'url', 'username', 'password', 'notes'] as const) {
    const value = proposal[key];
    if (typeof value === 'string') units += value.length;
  }
  const passkey = proposal.passkey;
  if (isRecord(passkey)) {
    for (const key of ['rp_id', 'credential_id_b64', 'user_handle_b64', 'private_key_hex'] as const) {
      const value = passkey[key];
      if (typeof value === 'string') units += value.length;
    }
  }
  return units > MAX_PROPOSAL_BYTES;
}

// Chave do teto de pedidos em voo: a aba que mandou. Há dois produtores legítimos por
// aba (a captura de senha, pelo content script, e a passkey, pelo bridge): por isso 2.
// Sem aba (não deveria ocorrer: content script sempre tem) cai num balde só.
function senderKey(sender: EnqueueSender | undefined): string {
  const id = sender?.tab?.id;
  return id === undefined ? 'sem-aba' : `tab:${id}`;
}

/**
 * Listener de `chrome.runtime.onMessage` do background. Só responde às mensagens
 * DESTE tipo e devolve `undefined` nas outras: os outros handlers (autofill, login
 * por passkey) respondem de forma assíncrona e a primeira resposta ganha, então uma
 * resposta a todo tipo os derrubaria. `true` mantém o canal aberto para o
 * `sendResponse` assíncrono (não torne o listener `async`).
 */
export function onEnqueueMessage(
  message: EnqueueMessage | undefined,
  sender: EnqueueSender | undefined,
  sendResponse: (response: { stored: boolean }) => void,
  add: (proposal: ContentProposal, options?: AddOptions) => Promise<unknown>,
  gate: InFlightGate,
  now: () => number = Date.now,
): true | undefined {
  if (message?.type !== VAULT_EDIT_ENQUEUE_MESSAGE) return undefined;
  void handleEnqueueMessage(message, sender, add, { notAfterMs: now() + ENQUEUE_DEADLINE_MS }, gate).then((stored) =>
    sendResponse({ stored }),
  );
  return true;
}
