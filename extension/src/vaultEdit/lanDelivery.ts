import { getLocalIpsViaChromeApi, subnetHosts } from '../session/lanDiscovery';
import { LAN_PUT_ACK_HEADER, lanPutAck, sameLanPutAck } from '../session/lanPutAck';
import { lanSessionToken } from '../session/lanSessionToken';

// Portas do `RemoteSignerLanServer` do Mobile — bloco próprio, distinto de
// 47850..47854 (LAN de leitura do vault, `lanDiscovery.ts` acima) e
// 47950..47954 (loopback do Desktop, `desktopDelivery.ts`). Cross-
// referência: `mobile/lib/services/remote_signer_lan_server.dart::
// candidatePorts`.
export const MOBILE_CANDIDATE_PORTS = [48050, 48051, 48052, 48053, 48054];

const DEFAULT_CONCURRENCY = 50;
const DEFAULT_TIMEOUT_MS = 800;

/**
 * Teto do corpo do PUT (P152): 50 MiB, o mesmo limite de conteúdo grande do
 * produto. Espelha `RemoteSignerLanServer.maxPutBodyBytes`
 * (`mobile/lib/services/remote_signer_lan_server.dart`) e
 * `maxLanPutBodyBytes` do SDK Dart. Acima disso nem sai pedido: a proposta
 * fica na fila e o usuário vê a falha.
 */
export const MAX_LAN_PUT_BODY_BYTES = 50 * 1024 * 1024;

/**
 * Taxa mínima assumida para o upload do PUT (0,5 MiB/s ≈ 4 Mbps): o prazo
 * cresce com o corpo (`800 ms + bytes/512`) para que um corpo grande não
 * seja abortado no meio por causa do orçamento de descoberta de 800 ms.
 */
export const MIN_UPLOAD_RATE_BYTES_PER_MS = 512;

export function lanPutBodyFits(bodyLength: number): boolean {
  return bodyLength <= MAX_LAN_PUT_BODY_BYTES;
}

export function lanUploadTimeoutMs(
  bodyLength: number,
  baseMs: number = DEFAULT_TIMEOUT_MS,
): number {
  return baseMs + Math.ceil(bodyLength / MIN_UPLOAD_RATE_BYTES_PER_MS);
}

/**
 * PUT `/session/<lanSessionToken>/content` num host:porta — espelha
 * `RemoteSignerLanServer.receiveOnce()` (Dart), que espera exatamente essa
 * rota/verbo e responde 200 com o ack no cabeçalho `X-TruthID-Ack` assim que
 * recebe o corpo inteiro (não espera a aprovação humana — essa só acontece
 * depois, na tela do celular). O ack é o HMAC-SHA256 do corpo com a chave =
 * bytes UTF-8 do `sessionId` (P152): um 200 de qualquer outra máquina da rede
 * não conta como entrega. Corpo que não cabe em [MAX_LAN_PUT_BODY_BYTES] nem
 * é enviado; o timeout cresce com o corpo ([lanUploadTimeoutMs]). Retorna
 * `true` só em 200 com o ack certo, nunca lança.
 */
export async function putSessionContent(
  host: string,
  port: number,
  sessionId: string,
  body: Uint8Array,
  timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<boolean> {
  if (!lanPutBodyFits(body.length)) return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), lanUploadTimeoutMs(body.length, timeoutMs));
  try {
    const response = await fetch(`http://${host}:${port}/session/${lanSessionToken(sessionId)}/content`, {
      method: 'PUT',
      body: new Blob([body as unknown as BlobPart]),
      signal: controller.signal,
    });
    if (response.status !== 200) return false;
    return sameLanPutAck(lanPutAck(sessionId, body), response.headers.get(LAN_PUT_ACK_HEADER));
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export interface LanPushOptions {
  getLocalIps?: () => Promise<string[]>;
  putAt?: typeof putSessionContent;
  concurrency?: number;
}

/**
 * Varre o(s) /24 dos IPs locais × `MOBILE_CANDIDATE_PORTS`, tentando
 * empurrar `body` (já cifrado) pro `RemoteSignerLanServer` do celular —
 * mesma estratégia de `sweepLan` (`session/lanDiscovery.ts`), mas invertida
 * (PUT em vez de GET, sai assim que alguém aceita em vez de assim que
 * alguém devolve algo). Não reaproveita `sweepLan` diretamente porque o
 * contrato de retorno é diferente (bool de sucesso, não um blob).
 */
export async function pushToMobile(
  sessionId: string,
  body: Uint8Array,
  options: LanPushOptions = {},
): Promise<boolean> {
  const getLocalIps = options.getLocalIps ?? getLocalIpsViaChromeApi;
  const putAt = options.putAt ?? putSessionContent;
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;

  const localIps = await getLocalIps();
  if (localIps.length === 0) return false;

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
      batch.map(({ host, port }) => putAt(host, port, sessionId, body)),
    );
    if (results.some((ok) => ok)) return true;
  }

  return false;
}
