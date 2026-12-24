import type { Passkey } from '../session/sessionState';
import { QueueFullError, type QueueLimits } from './queueLimits';

// Fila de propostas de credencial nova, geradas pela extensão a partir de
// `navigator.credentials.create()` interceptado num site real (Sessão 134,
// item 6 do roadmap). Vive em `chrome.storage.session` — chave própria,
// separada da sessão de leitura do vault (`truthid_vault_session`), efêmera
// (nunca gravada em disco, some quando o navegador fecha ou a extensão é
// recarregada). A extensão nunca tem autoridade de escrita no Vault: cada
// proposta aqui só vira uma entrada de verdade depois que um Device
// (Desktop ou Mobile) aprova via /truthid/v1/vault-edit ou QR+LAN.
//
// ⚠️ NUNCA importe este módulo de um content script (entrypoints/*.content.ts)
// — `chrome.storage.session` não é acessível nesse contexto no Brave
// ("Access to storage is not allowed from this context", achado real,
// Sessão 135: era chamado direto de `webauthn-bridge.content.ts` e falhava
// silenciosamente, nenhuma proposta era enfileirada). Content scripts devem
// mandar `chrome.runtime.sendMessage({ type: VAULT_EDIT_ENQUEUE_MESSAGE, ... })`
// pro background (único contexto com storage liberado) chamar `addPendingEdit`
// por eles — ver `entrypoints/background.ts` (e, na passkey desde o P132, o
// handler `handleCreatePasskey` em `src/webauthnRequest.ts`). `listPendingEdits`/
// `removePendingEdits` são seguros só em contextos de extensão de verdade (popup,
// background) — nunca em content
// script. O projeto não tem ESLint configurado pra uma regra de
// import-boundary automática; este comentário é a única barreira.
const STORAGE_KEY = 'truthid_pending_vault_edits';

export interface VaultEditProposal {
  id: string; // id local da proposta em si (não da futura VaultEntry — o Device decide esse)
  site: string;
  url: string;
  username: string;
  password: string;
  notes: string;
  passkey?: Passkey;
  createdAtMs: number;
  // Preenchido só quando a proposta edita uma VaultEntry já existente (vinda
  // da própria popup, ver ui/entryForm.ts) — o Device faz upsert por esse id
  // em vez de sempre criar uma entrada nova. Ausente/undefined em todo o
  // resto do fluxo (passkey via navigator.credentials.create(), captura de
  // formulário de cadastro), que continua create-only como sempre foi.
  targetEntryId?: string;
}

async function loadAll(): Promise<VaultEditProposal[]> {
  const result = await chrome.storage.session.get(STORAGE_KEY);
  return (result[STORAGE_KEY] as VaultEditProposal[] | undefined) ?? [];
}

async function saveAll(proposals: VaultEditProposal[]): Promise<void> {
  await chrome.storage.session.set({ [STORAGE_KEY]: proposals });
}

// Chave do teto por site: o host sem o ponto final (`a.com.` e `a.com` são o mesmo).
function siteKey(site: string): string {
  return site.endsWith('.') ? site.slice(0, -1) : site;
}

export async function listPendingEdits(): Promise<VaultEditProposal[]> {
  return loadAll();
}

// Leitura, alteração e gravação da fila (`loadAll`/`saveAll`) não são atômicas: duas
// chamadas intercaladas leem a mesma fila e a última gravação apaga a outra, e as
// duas devolvem sucesso (P128 b, Sessão 297: um add de passkey respondia `stored`
// antes de gravar, e o site recebia uma passkey de proposta que sumiu; desde o P132
// o `create` do background espera o `add` antes de responder `ok`).
// Cada escrita espera a anterior DESTE contexto (cadeia de promises); uma que falha
// não trava as seguintes. Limite: a cadeia é por contexto de extensão (o service
// worker e o popup têm cadeias separadas, e o `removePendingEdits`/`addPendingEdit`
// do popup podem intercalar com os do background).
let writeChain: Promise<unknown> = Promise.resolve();

function serialized<T>(operation: () => Promise<T>): Promise<T> {
  const run = writeChain.then(operation);
  writeChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * `options.notAfterMs` (opcional): se, quando chegar a vez desta gravação na cadeia,
 * o instante já passou, rejeita sem gravar. REDUZ a chance de o background gravar
 * tarde uma proposta cuja passkey o site já não vai receber (o MAIN world desistiu
 * e usou o `create` nativo); não a elimina (P128, limite 3). Sem ele (popup e senha
 * capturada), nunca vence.
 *
 * `options.limits` (P128 a): recusa a proposta nova com `QueueFullError`, sem gravar,
 * se a fila já tem `maxPerSite` do mesmo site ou `maxTotal` no total (a conta inclui as
 * da popup: a fila não marca origem). Só o background (passkey e captura de senha)
 * passa `limits`; a popup não.
 */
export function addPendingEdit(
  entry: Omit<VaultEditProposal, 'id' | 'createdAtMs'>,
  options?: { notAfterMs?: number; limits?: QueueLimits },
): Promise<VaultEditProposal> {
  return serialized(async () => {
    if (options?.notAfterMs !== undefined && Date.now() > options.notAfterMs) {
      throw new Error('prazo para gravar a proposta venceu');
    }
    const proposal: VaultEditProposal = {
      ...entry,
      id: crypto.randomUUID(),
      createdAtMs: Date.now(),
    };
    // Uma única proposta por entrada editada (a última vence): o celular recusa
    // o lote inteiro quando um `targetEntryId` não vazio se repete, e a fila é
    // apagada quando o PUT devolve 200 com o ack do celular (`X-TruthID-Ack`,
    // P152), antes da aprovação. Criações (sem
    // `targetEntryId`, ou vazio) nunca colidem, como na normalização do celular.
    const targetId = proposal.targetEntryId;
    const proposals = (await loadAll()).filter(
      (p) => !targetId || p.targetEntryId !== targetId,
    );
    // Teto (P128 a): conta DEPOIS do filtro acima (uma substituição não cresce a fila)
    // e recusa a proposta NOVA sem gravar. Só o background (passkey e captura de senha)
    // passa `limits`; a popup não.
    if (options?.limits) {
      const site = siteKey(proposal.site);
      const doSite = proposals.filter((p) => siteKey(p.site) === site).length;
      if (doSite >= options.limits.maxPerSite || proposals.length >= options.limits.maxTotal) {
        throw new QueueFullError();
      }
    }
    proposals.push(proposal);
    await saveAll(proposals);
    return proposal;
  });
}

// Sync em lote (P29): remove todas as propostas de uma leva enviada de uma
// vez (mesmo com 1 item só) depois de um envio bem-sucedido — único jeito
// de remover propostas do storage desde o P29, substitui o antigo
// `removePendingEdit(id)` de item único.
export function removePendingEdits(ids: string[]): Promise<void> {
  return serialized(async () => {
    const idSet = new Set(ids);
    const proposals = await loadAll();
    await saveAll(proposals.filter((p) => !idSet.has(p.id)));
  });
}
