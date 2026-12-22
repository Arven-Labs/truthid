import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleManualFetch, sweepMobileForBlob } from '../autofill/lanPull';
import { pushToMobile, putSessionContent } from '../vaultEdit/lanDelivery';
import { startMobileDelivery } from '../vaultEdit/mobileDelivery';
import { fetchSessionBlob, sweepLan } from './lanDiscovery';

// P143: na rede local a URL leva o código derivado, nunca o `sessionId` (dele sai a chave
// do conteúdo). O código vai aqui como literal (`project/vetores/lan_session_token.py`):
// chamar `lanSessionToken()` deixaria uma derivação errada passar.
const SESSION_ID = '000102030405060708090a0b0c0d0e0f';
const TOKEN = '2ad01f1172ac73eb4b207ce7583569ab';
const HOST = '192.168.1.42';
const MOBILE_PORTS = [48050, 48051, 48052, 48053, 48054];

function stubFetch(answer: () => Promise<Response>) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  vi.stubGlobal('fetch', async (url: unknown, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return answer();
  });
  return calls;
}

const notFound = async () => new Response(null, { status: 404 });
const serverError = async () => new Response(null, { status: 500 });
const emptyOk = async () => new Response('{}', { status: 200 });
const networkError = async (): Promise<Response> => {
  throw new TypeError('network error');
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('GET na rede local', () => {
  it('404: um pedido só, ao código, e devolve null', async () => {
    const calls = stubFetch(notFound);
    const blob = await fetchSessionBlob(HOST, 47850, SESSION_ID);
    expect(blob).toBeNull();
    expect(calls.map((c) => c.url)).toEqual([`http://${HOST}:47850/session/${TOKEN}`]);
  });

  it('erro de rede: um pedido só, ao código, e devolve null', async () => {
    const calls = stubFetch(networkError);
    const blob = await fetchSessionBlob(HOST, 47850, SESSION_ID);
    expect(blob).toBeNull();
    expect(calls.map((c) => c.url)).toEqual([`http://${HOST}:47850/session/${TOKEN}`]);
  });

  it('500, ou 200 sem blob: um pedido só, ao código', async () => {
    for (const answer of [serverError, emptyOk]) {
      const calls = stubFetch(answer);
      const blob = await fetchSessionBlob(HOST, 47850, SESSION_ID);
      expect(blob).toBeNull();
      expect(calls.map((c) => c.url)).toEqual([`http://${HOST}:47850/session/${TOKEN}`]);
    }
  });

  it('200: devolve o blob pedido pelo código', async () => {
    const calls = stubFetch(async () => new Response(JSON.stringify({ blob: 'AQID' }), { status: 200 }));
    const blob = await fetchSessionBlob(HOST, 47850, SESSION_ID);
    expect(blob).toBe('AQID');
    expect(calls.map((c) => c.url)).toEqual([`http://${HOST}:47850/session/${TOKEN}`]);
  });

  it('IP manual do autofill: as cinco portas, todas pelo código', async () => {
    const calls = stubFetch(notFound);
    const blob = await handleManualFetch({ host: HOST, sessionId: SESSION_ID });
    expect(blob).toBeNull();
    expect(calls.map((c) => c.url)).toEqual(
      MOBILE_PORTS.map((port) => `http://${HOST}:${port}/session/${TOKEN}`),
    );
  });
});

describe('PUT na rede local', () => {
  const body = new Uint8Array([9, 8, 7]);

  it('404: um PUT só, ao código, e devolve false', async () => {
    const calls = stubFetch(notFound);
    const ok = await putSessionContent(HOST, 48050, SESSION_ID, body);
    expect(ok).toBe(false);
    expect(calls.map((c) => c.url)).toEqual([`http://${HOST}:48050/session/${TOKEN}/content`]);
  });

  it('erro de rede: um PUT só, ao código, e devolve false', async () => {
    const calls = stubFetch(networkError);
    const ok = await putSessionContent(HOST, 48050, SESSION_ID, body);
    expect(ok).toBe(false);
    expect(calls.map((c) => c.url)).toEqual([`http://${HOST}:48050/session/${TOKEN}/content`]);
  });

  it('500: um PUT só, ao código, e devolve false', async () => {
    const calls = stubFetch(serverError);
    const ok = await putSessionContent(HOST, 48050, SESSION_ID, body);
    expect(ok).toBe(false);
    expect(calls.map((c) => c.url)).toEqual([`http://${HOST}:48050/session/${TOKEN}/content`]);
  });

  it('200: manda o corpo por PUT e devolve true', async () => {
    const calls = stubFetch(async () => new Response(null, { status: 200 }));
    const ok = await putSessionContent(HOST, 48050, SESSION_ID, body);
    expect(ok).toBe(true);
    expect(calls.map((c) => c.url)).toEqual([`http://${HOST}:48050/session/${TOKEN}/content`]);
    expect(calls[0].init?.method).toBe('PUT');
    const sent = new Uint8Array(await (calls[0].init?.body as Blob).arrayBuffer());
    expect(Array.from(sent)).toEqual([9, 8, 7]);
  });

  it('"Send to phone" por IP manual: nenhuma das cinco URLs leva o sessionId', async () => {
    const calls = stubFetch(notFound);
    const delivery = startMobileDelivery([]);
    const ok = await delivery.sendTo(HOST);
    expect(ok).toBe(false);
    const sessionId = delivery.qrPayload.sessionId;
    expect(sessionId).toMatch(/^[0-9a-f]{32}$/);
    expect(calls).toHaveLength(MOBILE_PORTS.length);
    expect(calls.filter((c) => c.url.includes(sessionId))).toEqual([]);
    const shape = /^http:\/\/192\.168\.1\.42:4805[0-4]\/session\/[0-9a-f]{32}\/content$/;
    expect(calls.filter((c) => !shape.test(c.url))).toEqual([]);
  });
});

// As varreduras vão a 254 máquinas: com o cliente real (sem `fetchAt`/`putAt` injetado), são
// 254 x 5 pedidos, todos ao código.
describe('varreduras da rede local', () => {
  const getLocalIps = async () => ['192.168.1.42'];
  const TOTAL = 254 * 5;
  const toToken = new RegExp(`^http://192\\.168\\.1\\.\\d+:\\d+/session/${TOKEN}(/content)?$`);

  const sweeps: Array<[string, () => Promise<unknown>]> = [
    ['leitura do cofre', () => sweepLan(SESSION_ID, { getLocalIps })],
    ['autofill', () => sweepMobileForBlob(SESSION_ID, { getLocalIps })],
    ['envio ao celular', () => pushToMobile(SESSION_ID, new Uint8Array([1]), { getLocalIps })],
  ];

  for (const [name, sweep] of sweeps) {
    it(`${name}: nenhum pedido sai fora do caminho do código`, async () => {
      const calls = stubFetch(notFound);
      await sweep();
      expect(calls).toHaveLength(TOTAL);
      expect(calls.filter((c) => !toToken.test(c.url))).toEqual([]);
    });
  }
});
