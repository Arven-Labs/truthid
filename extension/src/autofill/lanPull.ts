import { fetchSessionBlob, getLocalIpsViaChromeApi, subnetHosts } from '../session/lanDiscovery';
import { respondOnce } from '../util/respondOnce';
import { MOBILE_CANDIDATE_PORTS } from '../vaultEdit/lanDelivery';

const DEFAULT_CONCURRENCY = 50;

export interface LanPullOptions {
  getLocalIps?: () => Promise<string[]>;
  fetchAt?: typeof fetchSessionBlob;
  concurrency?: number;
}

/**
 * Varre o(s) /24 dos IPs locais × `MOBILE_CANDIDATE_PORTS` (48050-48054, o
 * `RemoteSignerLanServer` genérico do Mobile — não o bloco 47850-47854,
 * exclusivo da leitura do vault da 13.9), procurando a resposta cifrada do
 * pedido de autofill. Mesma estratégia de `sweepLan`
 * (`session/lanDiscovery.ts`), mas com a lista de portas certa pra este
 * fluxo — não dá pra reaproveitar `sweepLan` direto porque ele tem
 * `CANDIDATE_PORTS` hardcoded dentro do próprio loop (mesmo padrão que
 * `vaultEdit/lanDelivery.ts::pushToMobile` já usa pro sentido contrário,
 * PUT em vez de GET).
 */
export async function sweepMobileForBlob(
  sessionId: string,
  options: LanPullOptions = {},
): Promise<string | null> {
  // P134: o `sessionId` vem do corpo da mensagem (`background.ts`, handler de SWEEP).
  if (!isSessionId(sessionId)) return null;

  const getLocalIps = options.getLocalIps ?? getLocalIpsViaChromeApi;
  const fetchAt = options.fetchAt ?? fetchSessionBlob;
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;

  const localIps = await getLocalIps();
  if (localIps.length === 0) return null;

  const seenHosts = new Set<string>();
  const targets: Array<{ host: string; port: number }> = [];
  for (const ip of localIps) {
    for (const host of subnetHosts(ip)) {
      if (seenHosts.has(host)) continue;
      seenHosts.add(host);
      for (const port of MOBILE_CANDIDATE_PORTS) {
        targets.push({ host, port });
      }
    }
  }

  for (let i = 0; i < targets.length; i += concurrency) {
    const batch = targets.slice(i, i + concurrency);
    const results = await Promise.all(
      batch.map(({ host, port }) => fetchAt(host, port, sessionId)),
    );
    const hit = results.find((r): r is string => r !== null);
    if (hit) return hit;
  }

  return null;
}

/**
 * Fallback de IP manual — tenta um único host em todas as
 * `MOBILE_CANDIDATE_PORTS`, já que o usuário não sabe (nem precisa saber)
 * em qual porta específica o `RemoteSignerLanServer` acabou subindo (a
 * primeira livre da lista).
 *
 * Não valida `host` nem `sessionId`: quem recebe esses valores de uma mensagem chama
 * `handleManualFetch` (P134), nunca esta função direto.
 */
export async function fetchMobileBlobAt(
  host: string,
  sessionId: string,
  fetchAt: typeof fetchSessionBlob = fetchSessionBlob,
): Promise<string | null> {
  for (const port of MOBILE_CANDIDATE_PORTS) {
    const blob = await fetchAt(host, port, sessionId);
    if (blob) return blob;
  }
  return null;
}

// Quatro octetos decimais na forma canônica. Sem zero à esquerda: o parser WHATWG de URL lê
// octal (medido no Node 26: `010.0.0.1` vira `8.0.0.1` e `172.017.0.1` vira `172.15.0.1`, fora de
// 172.16/12); Chrome e Firefox reais não foram medidos. `$` sem a flag `m` só casa no fim do
// texto, então `\n` final recusa.
const IPV4_CANONICO = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;

/**
 * P134: o `host` do IP manual vem do corpo da mensagem (do content script, e com renderer
 * comprometido de qualquer página) e entra cru no host de `http://${host}:${porta}/session/...`
 * (`session/lanDiscovery.ts`, `fetchSessionBlob`). Só vale um IPv4 literal de rede local:
 * 10/8, 127/8, 172.16/12, 192.168/16 e 169.254/16. Recusa nome de host (`celular.local`),
 * IPv6, porta, caminho, `@`, espaço e a faixa 100.64/10 (VPN/CGNAT), por decisão do dono.
 * Não normaliza: o `trim()` é do overlay.
 */
export function isManualLanHost(host: unknown): host is string {
  if (typeof host !== 'string') return false;
  const match = IPV4_CANONICO.exec(host);
  if (!match) return false;
  const [a, b, c, d] = [match[1], match[2], match[3], match[4]].map(Number);
  if ([a, b, c, d].some((octet) => octet > 255)) return false;
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254)
  );
}

// `randomSessionId()` (`session/qrPayload.ts`): 16 bytes em 32 caracteres hex minúsculos.
const SESSION_ID = /^[0-9a-f]{32}$/;

/** P134: o `sessionId` também vem do corpo; só a forma do `randomSessionId()` é aceita. */
export function isSessionId(id: unknown): id is string {
  return typeof id === 'string' && SESSION_ID.test(id);
}

/**
 * P134: miolo do handler de `AUTOFILL_MANUAL_FETCH` (`entrypoints/background.ts`), fora do
 * `chrome` para ser testável. Host ou `sessionId` recusado: não faz GET e devolve `null`
 * (o overlay mostra "No response from that address"). A fiação do listener é exercitada
 * em `backgroundListeners.test.ts`; o fallback `{ blob: null }` de `respondAutofillBlob`
 * é coberto em `lanPull.test.ts`.
 */
export async function handleManualFetch(
  message: { host?: unknown; sessionId?: unknown },
  fetchAt: typeof fetchSessionBlob = fetchSessionBlob,
): Promise<string | null> {
  if (!isManualLanHost(message.host) || !isSessionId(message.sessionId)) return null;
  return fetchMobileBlobAt(message.host, message.sessionId, fetchAt);
}

export interface AutofillBlobResponse {
  blob: string | null;
}

/** P157: resposta dos canais AUTOFILL_SWEEP e AUTOFILL_MANUAL_FETCH; falha responde null. */
export function respondAutofillBlob(
  work: () => Promise<string | null>,
  sendResponse: (response: AutofillBlobResponse) => void,
): true {
  return respondOnce<AutofillBlobResponse>(
    async () => {
      await work();
      return { blob: null };
    },
    { blob: null },
    sendResponse,
  );
}
