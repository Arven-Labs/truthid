import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { handleManualFetch, sweepMobileForBlob } from '../autofill/lanPull';
import {
  MAX_LAN_PUT_BODY_BYTES,
  lanPutBodyFits,
  lanUploadTimeoutMs,
  pushToMobile,
  putSessionContent,
} from '../vaultEdit/lanDelivery';
import { startMobileDelivery } from '../vaultEdit/mobileDelivery';
import { fetchSessionBlob, sweepLan } from './lanDiscovery';

// P143: na rede local a URL leva o código derivado, nunca o `sessionId` (dele sai a chave
// do conteúdo). O código vai aqui como literal (`project/vetores/lan_session_token.py`):
// chamar `lanSessionToken()` deixaria uma derivação errada passar.
const SESSION_ID = '000102030405060708090a0b0c0d0e0f';
const TOKEN = '2ad01f1172ac73eb4b207ce7583569ab';
const HOST = '192.168.1.42';
const MOBILE_PORTS = [48050, 48051, 48052, 48053, 48054];
// P152: acks de `project/vetores/lan_put_ack.py` (HMAC-SHA256 do corpo com a chave do
// sessionId), literais para não depender de `lanPutAck()` no teste.
const ACK_BODY_987 = 'ac948c821bc1a5afff2cb0b21ad02bce304529f70bd177b1c83bfe3bf10fc07e';
const ACK_OTHER_SESSION_BODY_987 = '703c49e4ca0a8dc3f75a6ab6d08e09864c96221e741125a7c3706989327ff60c';
const ACK_EMPTY_BODY = '9b71f1f7432faba8d7103996cc8f39afa15f62c2bc4ea5300f093854ea31cbb9';
const ACK_HEADER = 'X-TruthID-Ack';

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
  vi.useRealTimers();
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

  it('200 com o ack da sessão e do corpo: manda o corpo por PUT e devolve true', async () => {
    const calls = stubFetch(
      async () => new Response(null, { status: 200, headers: { [ACK_HEADER]: ACK_BODY_987 } }),
    );
    const ok = await putSessionContent(HOST, 48050, SESSION_ID, body);
    expect(ok).toBe(true);
    expect(calls.map((c) => c.url)).toEqual([`http://${HOST}:48050/session/${TOKEN}/content`]);
    expect(calls[0].init?.method).toBe('PUT');
    const sent = new Uint8Array(await (calls[0].init?.body as Blob).arrayBuffer());
    expect(Array.from(sent)).toEqual([9, 8, 7]);
  });

  it('200 sem o ack (qualquer máquina da rede): devolve false', async () => {
    const calls = stubFetch(async () => new Response(null, { status: 200 }));
    const ok = await putSessionContent(HOST, 48050, SESSION_ID, body);
    expect(ok).toBe(false);
    expect(calls.map((c) => c.url)).toEqual([`http://${HOST}:48050/session/${TOKEN}/content`]);
  });

  it('200 com o ack de outro corpo ou de outra sessão: devolve false', async () => {
    for (const ack of [ACK_EMPTY_BODY, ACK_OTHER_SESSION_BODY_987]) {
      stubFetch(async () => new Response(null, { status: 200, headers: { [ACK_HEADER]: ack } }));
      expect(await putSessionContent(HOST, 48050, SESSION_ID, body)).toBe(false);
    }
  });

  it('201, 413 ou 500 com o ack certo: devolve false (só 200)', async () => {
    for (const status of [201, 413, 500]) {
      stubFetch(
        async () => new Response(null, { status, headers: { [ACK_HEADER]: ACK_BODY_987 } }),
      );
      expect(await putSessionContent(HOST, 48050, SESSION_ID, body)).toBe(false);
    }
  });

  it('MAX_LAN_PUT_BODY_BYTES fixa 50 MiB e bate com o SDK Dart, o celular e o limite de documento', () => {
    const read = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
    const cap = '50 * 1024 * 1024';
    expect(MAX_LAN_PUT_BODY_BYTES).toBe(50 * 1024 * 1024);
    expect(read('../../../sdk/dart/lib/src/internal/lan_sweep_client.dart')).toContain(
      `maxLanPutBodyBytes = ${cap}`,
    );
    expect(read('../../../mobile/lib/services/remote_signer_lan_server.dart')).toContain(
      `maxPutBodyBytes = ${cap}`,
    );
    expect(read('../../../mobile/lib/screens/vault_entry_form_screen.dart')).toContain(
      `_maxDocumentBytes = ${cap}`,
    );
    expect(read('../../../desktop/src/components/VaultManagement.tsx')).toContain(
      `MAX_DOCUMENT_BYTES = ${cap}`,
    );
  });

  it('lanPutBodyFits e o timeout do upload fecham as bordas em 50 MiB e 512 bytes/ms', () => {
    expect(lanPutBodyFits(50 * 1024 * 1024)).toBe(true);
    expect(lanPutBodyFits(50 * 1024 * 1024 + 1)).toBe(false);
    expect(lanUploadTimeoutMs(0, 800)).toBe(800);
    expect(lanUploadTimeoutMs(512, 800)).toBe(801);
    expect(lanUploadTimeoutMs(512 * 100, 800)).toBe(900);
  });

  it('timeout do PUT cresce com o corpo (não aborta 50 KiB em 800 ms)', async () => {
    vi.useFakeTimers();
    const start = Date.now();
    let abortedAt: number | null = null;
    vi.stubGlobal(
      'fetch',
      (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            abortedAt = Date.now() - start;
            reject(new Error('aborted'));
          });
        }),
    );
    const pending = putSessionContent(HOST, 48050, SESSION_ID, new Uint8Array(512 * 100));
    await vi.advanceTimersByTimeAsync(880);
    expect(abortedAt).toBeNull();
    await vi.advanceTimersByTimeAsync(30);
    expect(abortedAt).toBe(900);
    expect(await pending).toBe(false);
  });

  it('corpo acima de 50 MiB: devolve false sem nenhum pedido', async () => {
    const calls = stubFetch(
      async () => new Response(null, { status: 200, headers: { [ACK_HEADER]: ACK_BODY_987 } }),
    );
    const ok = await putSessionContent(HOST, 48050, SESSION_ID, new Uint8Array(50 * 1024 * 1024 + 1));
    expect(ok).toBe(false);
    expect(calls).toEqual([]);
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
