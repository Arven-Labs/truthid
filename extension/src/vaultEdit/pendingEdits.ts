import type { Passkey } from '../session/sessionState';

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
// por eles — ver `entrypoints/background.ts` e `entrypoints/webauthn-bridge.
// content.ts`. `listPendingEdits`/`removePendingEdits` são seguros só em
// contextos de extensão de verdade (popup, background) — nunca em content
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

export async function listPendingEdits(): Promise<VaultEditProposal[]> {
  return loadAll();
}

export async function addPendingEdit(
  entry: Omit<VaultEditProposal, 'id' | 'createdAtMs'>,
): Promise<VaultEditProposal> {
  const proposal: VaultEditProposal = {
    ...entry,
    id: crypto.randomUUID(),
    createdAtMs: Date.now(),
  };
  // Uma única proposta por entrada editada (a última vence): o celular recusa
  // o lote inteiro quando um `targetEntryId` não vazio se repete, e a fila é
  // apagada assim que o PUT devolve 200, antes da aprovação. Criações (sem
  // `targetEntryId`, ou vazio) nunca colidem, como na normalização do celular.
  const targetId = proposal.targetEntryId;
  const proposals = (await loadAll()).filter(
    (p) => !targetId || p.targetEntryId?.trim() !== targetId.trim(),
  );
  proposals.push(proposal);
  await saveAll(proposals);
  return proposal;
}

// Sync em lote (P29): remove todas as propostas de uma leva enviada de uma
// vez (mesmo com 1 item só) depois de um envio bem-sucedido — único jeito
// de remover propostas do storage desde o P29, substitui o antigo
// `removePendingEdit(id)` de item único.
export async function removePendingEdits(ids: string[]): Promise<void> {
  const idSet = new Set(ids);
  const proposals = await loadAll();
  await saveAll(proposals.filter((p) => !idSet.has(p.id)));
}
