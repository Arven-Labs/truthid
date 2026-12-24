import { base64UrlDecode } from '../src/util/bytes';
import { CREATE_CONFIRMATION_TIMEOUT_MS, requestCreatePasskey, type WindowLike } from '../src/webauthnCreate';
import { WEBAUTHN_CHANNEL } from '../src/webauthnCreateProtocol';

// P132 (Sessão 332): o `create()` de passkey não gera mais a chave aqui no MAIN
// world. O pedido `action:'create'` vai pelo canal `__truthid_webauthn__` ao
// bridge, que repassa ao background (`src/webauthnCreate.ts` tem o pedido e a
// resposta tipados; `CREATE_CONFIRMATION_TIMEOUT_MS` é o prazo no MAIN). Só a
// credencial pública volta; o site espera até esse prazo antes do `create` nativo
// quando o pedido é recusado ou não chega: bridge ainda não carregado
// (`document_idle` contra o `document_start` deste script), background lento ou
// com a fila de gravação ocupada, listener da página que engole a resposta, origem opaca.

// Intercepta `navigator.credentials.get()` de verdade na página (Sessão
// 132) — precisa rodar no main-world (o mesmo contexto JS da página, não o
// isolated world padrão de content script) porque só assim consegue
// sobrescrever o método antes de qualquer script da própria página chamá-lo.
// Primeiro uso de `world: 'MAIN'` no projeto. Não tem acesso a `chrome.*`
// aqui (restrição do main-world) — tudo que precisa de uma API de extensão
// passa por `window.postMessage` até `webauthn-bridge.content.ts` (isolated
// world, mesma aba), que fala com o background pelos canais normais.
const CHANNEL = WEBAUTHN_CHANNEL;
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

      // P132 (Sessão 332): o MAIN world não gera mais a passkey; pede ao bridge,
      // que repassa ao background (chave privada nunca entra neste realm). Só a
      // credencial pública volta; falha, prazo ou resposta recusada caem no
      // `create` nativo, como antes. `originalCreate` fica FORA dos `try` para o
      // nativo não ser chamado duas vezes se ele mesmo lançar (achado da revisão).
      let created: Awaited<ReturnType<typeof requestCreatePasskey>>;
      try {
        created = await requestCreatePasskey(
          window as unknown as WindowLike,
          {
            rpId: publicKey.rp?.id,
            userName: publicKey.user?.name,
            challenge: toUint8Array(publicKey.challenge as BufferSource),
          },
          {
            requestId: crypto.randomUUID(),
            targetOrigin: location.origin,
            timeoutMs: CREATE_CONFIRMATION_TIMEOUT_MS,
          },
        );
      } catch {
        return originalCreate(options);
      }
      if (created === null) throw new Error('sem passkey');

      try {
        return {
          id: created.credentialIdB64,
          type: 'public-key',
          rawId: toArrayBuffer(base64UrlDecode(created.credentialIdB64)),
          response: {
            clientDataJSON: toArrayBuffer(new TextEncoder().encode(created.clientDataJSON)),
            attestationObject: toArrayBuffer(created.attestationObject),
          },
          getClientExtensionResults: () => ({}),
        };
      } catch {
        return originalCreate(options);
      }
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
