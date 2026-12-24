import { decideCreate } from '../src/passkeyCreate';
import { requestStore, STORE_CONFIRMATION_TIMEOUT_MS, type WindowLike } from '../src/vaultEdit/storeRequest';
import { base64UrlDecode } from '../src/util/bytes';
import { createPasskey } from '../src/webauthn';

// Canal de enfileiramento de propostas (Sessão 134, item 6 do roadmap), separado do
// canal de login (CHANNEL abaixo): ver `src/vaultEdit/storeRequest.ts` (o pedido, a
// espera da confirmação e o prazo, `STORE_CONFIRMATION_TIMEOUT_MS`) e
// `src/vaultEdit/bridgeRelay.ts` (o lado do bridge). O site espera até esse prazo
// antes do `create` nativo quando a confirmação não chega: bridge ainda não carregado
// (`document_idle` contra o `document_start` deste script), background lento ou com a
// fila de gravação ocupada, listener da página que engole a resposta, origem opaca.

// Intercepta `navigator.credentials.get()` de verdade na página (Sessão
// 132) — precisa rodar no main-world (o mesmo contexto JS da página, não o
// isolated world padrão de content script) porque só assim consegue
// sobrescrever o método antes de qualquer script da própria página chamá-lo.
// Primeiro uso de `world: 'MAIN'` no projeto. Não tem acesso a `chrome.*`
// aqui (restrição do main-world) — tudo que precisa de uma API de extensão
// passa por `window.postMessage` até `webauthn-bridge.content.ts` (isolated
// world, mesma aba), que fala com o background pelos canais normais.
const CHANNEL = '__truthid_webauthn__';
// Tempo suficiente pro usuário ver o prompt de confirmação e clicar — não
// trava pra sempre se o bridge nunca responder (ex: service worker morto).
const RESPONSE_TIMEOUT_MS = 20000;

interface BridgeResponse {
  channel: typeof CHANNEL;
  direction: 'response';
  requestId: string;
  result: 'signed' | 'no-match' | 'declined' | 'error' | 'timeout';
  credentialIdB64?: string;
  userHandleB64?: string;
  authenticatorData?: Uint8Array;
  clientDataJSON?: string;
  signatureDer?: Uint8Array;
}

function toUint8Array(source: BufferSource): Uint8Array {
  return source instanceof ArrayBuffer
    ? new Uint8Array(source)
    : new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function askBridge(rpId: string, challenge: Uint8Array): Promise<BridgeResponse> {
  const requestId = crypto.randomUUID();

  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      window.removeEventListener('message', onMessage);
      resolve({ channel: CHANNEL, direction: 'response', requestId, result: 'timeout' });
    }, RESPONSE_TIMEOUT_MS);

    function onMessage(event: MessageEvent): void {
      // Só a própria página (webauthn-bridge.content.ts, mesmo frame) fala
      // nesse canal — nunca confia em mensagem vinda de iframe/outra origem.
      if (event.source !== window) return;
      const data = event.data as Partial<BridgeResponse> | undefined;
      if (data?.channel !== CHANNEL || data.direction !== 'response' || data.requestId !== requestId) return;
      clearTimeout(timeout);
      window.removeEventListener('message', onMessage);
      resolve(data as BridgeResponse);
    }
    window.addEventListener('message', onMessage);

    window.postMessage(
      { channel: CHANNEL, direction: 'request', requestId, rpId, origin: location.origin, challenge },
      location.origin,
    );
  });
}

export default defineContentScript({
  matches: ['http://*/*', 'https://*/*'],
  world: 'MAIN',
  runAt: 'document_start',
  main() {
    const originalGet = navigator.credentials.get.bind(navigator.credentials);
    const originalCreate = navigator.credentials.create.bind(navigator.credentials);

    navigator.credentials.create = (async (options?: CredentialCreationOptions) => {
      const publicKey = options?.publicKey;
      if (!publicKey) return originalCreate(options);

      // Gera a passkey localmente — não precisa de aprovação do Device pra
      // *gerar* (só pra *persistir*): o site não espera o usuário aprovar em outro
      // dispositivo. P128 b (Sessão 297): mas só recebe a credencial depois de o
      // background confirmar que a proposta ficou gravada na fila (e de o filtro
      // do #1059 aceitá-la); senão `decideCreate` devolve `null` e roda o `create`
      // nativo. A regra e os testes moram em `src/passkeyCreate.ts` (aqui só a
      // fiação, sem teste).
      const passkey = await decideCreate(
        {
          rpId: publicKey.rp?.id,
          userName: publicKey.user?.name,
          challenge: toUint8Array(publicKey.challenge as BufferSource),
        },
        {
          createPasskey,
          requestStore: (proposal) =>
            requestStore(window as unknown as WindowLike, proposal, {
              requestId: crypto.randomUUID(),
              targetOrigin: location.origin,
              timeoutMs: STORE_CONFIRMATION_TIMEOUT_MS,
            }),
          location: { href: location.href, origin: location.origin, hostname: location.hostname },
        },
      );
      if (passkey === null) return originalCreate(options);

      return {
        id: passkey.credentialIdB64,
        type: 'public-key',
        rawId: toArrayBuffer(base64UrlDecode(passkey.credentialIdB64)),
        response: {
          clientDataJSON: toArrayBuffer(new TextEncoder().encode(passkey.clientDataJSON)),
          attestationObject: toArrayBuffer(passkey.attestationObject),
        },
        getClientExtensionResults: () => ({}),
      };
    }) as typeof navigator.credentials.create;

    navigator.credentials.get = (async (options?: CredentialRequestOptions) => {
      const publicKey = options?.publicKey;
      if (!publicKey) return originalGet(options);

      const rpId = publicKey.rpId ?? location.hostname;
      const challenge = toUint8Array(publicKey.challenge as BufferSource);
      const response = await askBridge(rpId, challenge);

      if (
        response.result !== 'signed' ||
        !response.credentialIdB64 ||
        !response.userHandleB64 ||
        !response.authenticatorData ||
        !response.clientDataJSON ||
        !response.signatureDer
      ) {
        // Sem passkey TruthID pro site, usuário cancelou, erro, ou timeout
        // — cai pro `get` nativo do navegador. Nunca quebra sites que usam
        // passkeys de verdade/chaves de segurança físicas.
        return originalGet(options);
      }

      // Objeto no formato de PublicKeyCredential/AuthenticatorAssertionResponse
      // — best-effort, não é uma instância nativa de verdade (não passa em
      // `instanceof PublicKeyCredential`), mas expõe os mesmos campos que a
      // maioria das bibliotecas cliente de WebAuthn lê diretamente.
      return {
        id: response.credentialIdB64,
        type: 'public-key',
        rawId: toArrayBuffer(base64UrlDecode(response.credentialIdB64)),
        response: {
          authenticatorData: toArrayBuffer(response.authenticatorData),
          clientDataJSON: toArrayBuffer(new TextEncoder().encode(response.clientDataJSON)),
          signature: toArrayBuffer(response.signatureDer),
          userHandle: toArrayBuffer(base64UrlDecode(response.userHandleB64)),
        },
        getClientExtensionResults: () => ({}),
      };
    }) as typeof navigator.credentials.get;
  },
});
