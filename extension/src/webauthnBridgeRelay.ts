// P132 (Sessão 332): relay do bridge isolated world para o `create()` de passkey:
// ponte `window.postMessage` -> `chrome.runtime.sendMessage` -> background ->
// resposta só com os campos públicos. Módulo puro (deps injetadas), importado só
// pelo entrypoint do bridge (o MAIN não carrega `MAX_PROPOSAL_BYTES` nem o relay).
import { WEBAUTHN_CREATE_PASSKEY_MESSAGE } from './autofill/messages';
import { isWellFormedString } from './session/passkeyValidation';
import { MAX_PROPOSAL_BYTES } from './vaultEdit/queueLimits';
import {
  MAX_REQUEST_ID_LENGTH,
  MAX_RP_ID_LENGTH,
  WEBAUTHN_CHANNEL,
  parseCreateChallenge,
  publicCredentialFields,
} from './webauthnCreateProtocol';

export interface RelayCreateDeps {
  send: (message: Record<string, unknown>) => Promise<unknown>;
  post: (response: Record<string, unknown>) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * bridge -> background -> MAIN. Só aceita pedido `action:'create'` com `requestId`
 * válido; pré-filtra tipos e tetos (rpId/userName/challenge) antes de copiar para a
 * mensagem de runtime (o background revalida como autoridade). `null` em rpId/userName
 * conta como ausente (mesma semântica do background/`??` antigo). O `challenge` vai em
 * `number[]` porque `chrome.runtime.sendMessage` serializa como JSON no Chrome. A
 * resposta ao MAIN leva só os campos públicos whitelisted, nunca a chave privada.
 */
export async function relayCreateRequest(data: unknown, deps: RelayCreateDeps): Promise<void> {
  if (!isRecord(data)) return;
  if (data.channel !== WEBAUTHN_CHANNEL || data.direction !== 'request' || data.action !== 'create') return;
  const requestId = data.requestId;
  if (typeof requestId !== 'string' || requestId.length === 0 || requestId.length > MAX_REQUEST_ID_LENGTH) {
    return;
  }

  const post = (body: Record<string, unknown>): void => {
    try {
      deps.post({
        channel: WEBAUTHN_CHANNEL,
        direction: 'response',
        action: 'create',
        requestId,
        ...body,
      });
    } catch {
      // Sem janela para responder: o MAIN cai no prazo e usa o `create` nativo.
    }
  };
  const refused = (): void => post({ result: 'refused' });

  const rpId = data.rpId === null ? undefined : data.rpId;
  if (rpId !== undefined && (typeof rpId !== 'string' || rpId.length === 0 || rpId.length > MAX_RP_ID_LENGTH)) {
    refused();
    return;
  }
  const userName = data.userName === null ? undefined : data.userName;
  if (
    userName !== undefined &&
    (typeof userName !== 'string' || userName.length > MAX_PROPOSAL_BYTES || !isWellFormedString(userName))
  ) {
    refused();
    return;
  }
  const challenge = parseCreateChallenge(data.challenge);
  if (challenge === null) {
    refused();
    return;
  }

  const message: Record<string, unknown> = {
    type: WEBAUTHN_CREATE_PASSKEY_MESSAGE,
    challenge,
  };
  if (rpId !== undefined) message.rpId = rpId;
  if (userName !== undefined) message.userName = userName;

  let response: unknown;
  try {
    // `async () => ...` transforma exceção síncrona do `send` em rejeição tratada.
    response = await (async () => deps.send(message))();
  } catch {
    refused();
    return;
  }
  if (!isRecord(response) || response.ok !== true) {
    refused();
    return;
  }
  const fields = publicCredentialFields(response);
  if (fields === null) {
    refused();
    return;
  }
  post({
    result: 'created',
    credentialIdB64: fields.credentialIdB64,
    clientDataJSON: fields.clientDataJSON,
    attestationObject: fields.attestationObject,
  });
}
