import { describe, expect, it, vi } from 'vitest';
import {
  fetchMobileBlobAt,
  handleManualFetch,
  isManualLanHost,
  isSessionId,
  respondAutofillBlob,
  sweepMobileForBlob,
} from './lanPull';
import { MOBILE_CANDIDATE_PORTS } from '../vaultEdit/lanDelivery';

// P134: o `sessionId` de `randomSessionId()` (`session/qrPayload.ts`): 32 hex minúsculos.
const SESSION_ID = '0123456789abcdef0123456789abcdef';

describe('sweepMobileForBlob', () => {
  it('null quando não há IPs locais', async () => {
    const blob = await sweepMobileForBlob(SESSION_ID, {
      getLocalIps: async () => [],
    });
    expect(blob).toBeNull();
  });

  it('devolve o primeiro blob encontrado', async () => {
    const fetchAt = vi.fn(async (host: string) =>
      host === '192.168.1.42' ? 'ZmFrZS1ibG9i' : null,
    );
    const blob = await sweepMobileForBlob(SESSION_ID, {
      getLocalIps: async () => ['192.168.1.1'],
      fetchAt,
      concurrency: 10,
    });
    expect(blob).toBe('ZmFrZS1ibG9i');
    expect(fetchAt).toHaveBeenCalled();
  });

  it('null quando ninguém responde', async () => {
    const blob = await sweepMobileForBlob(SESSION_ID, {
      getLocalIps: async () => ['10.0.0.1'],
      fetchAt: async () => null,
      concurrency: 300,
    });
    expect(blob).toBeNull();
  });

  it('varre exatamente MOBILE_CANDIDATE_PORTS por host, não o bloco vault-only', async () => {
    const seenPorts: number[] = [];
    const fetchAt = vi.fn(async (_host: string, port: number) => {
      seenPorts.push(port);
      return null;
    });
    await sweepMobileForBlob(SESSION_ID, {
      getLocalIps: async () => ['10.0.0.1'],
      fetchAt,
    });
    expect(seenPorts.length).toBeGreaterThan(0);
    // 254 hosts do /24 x MOBILE_CANDIDATE_PORTS, mas basta confirmar que só
    // as portas certas foram usadas (nunca as de leitura do vault).
    for (const port of new Set(seenPorts)) {
      expect(MOBILE_CANDIDATE_PORTS).toContain(port);
    }
  });
});

describe('fetchMobileBlobAt', () => {
  it('tenta cada porta candidata até achar uma resposta', async () => {
    const attemptedPorts: number[] = [];
    const fetchAt = vi.fn(async (_host: string, port: number) => {
      attemptedPorts.push(port);
      return port === MOBILE_CANDIDATE_PORTS[2] ? 'ZmFrZS1ibG9i' : null;
    });

    const blob = await fetchMobileBlobAt('192.168.1.42', 'abc123', fetchAt);

    expect(blob).toBe('ZmFrZS1ibG9i');
    expect(attemptedPorts).toEqual(MOBILE_CANDIDATE_PORTS.slice(0, 3));
  });

  it('null quando nenhuma porta responde', async () => {
    const blob = await fetchMobileBlobAt('192.168.1.42', 'abc123', async () => null);
    expect(blob).toBeNull();
  });
});

// P134: o corpo de `AUTOFILL_MANUAL_FETCH` vem do content script (e, com renderer
// comprometido, de qualquer página); `host` entra cru na URL de `fetchSessionBlob`
// (`lanDiscovery.ts`) e o `sessionId` vira o código do caminho (P143).

describe('isManualLanHost (P134)', () => {
  it('aceita IPv4 privado ou local, exato', () => {
    const aceitos = [
      '192.168.1.42',
      '192.168.43.7',
      '10.0.0.5',
      '172.16.0.1',
      '172.31.255.254',
      '169.254.1.1',
      '127.0.0.1',
    ];
    const errados = aceitos.filter((h) => !isManualLanHost(h));
    expect(errados, `deviam ser aceitos: ${JSON.stringify(errados)}`).toEqual([]);
  });

  it('recusa IPv4 fora das faixas privadas, nos dois lados dos limites', () => {
    const recusados = [
      '172.15.0.1',
      '172.32.0.1',
      '192.169.1.1',
      '192.167.1.1',
      '11.0.0.1',
      '9.0.0.1',
      '8.8.8.8',
      '100.64.0.1',
      '169.253.1.1',
      '169.255.0.0',
      '126.255.255.255',
      '128.0.0.1',
      '0.0.0.0',
    ];
    const errados = recusados.filter((h) => isManualLanHost(h));
    expect(errados, `deviam ser recusados: ${JSON.stringify(errados)}`).toEqual([]);
  });

  it('recusa octeto acima de 255 mesmo quando a faixa é privada', () => {
    // `256.0.0.1` já cai pela faixa (a = 256); estes têm a faixa certa e só o teto os recusa.
    const recusados = [
      '10.0.0.256',
      '10.0.0.999',
      '10.256.0.1',
      '192.168.1.256',
      '192.168.256.1',
      '172.16.300.1',
      '127.999.0.1',
      '169.254.0.256',
    ];
    const errados = recusados.filter((h) => isManualLanHost(h));
    expect(errados, `deviam ser recusados: ${JSON.stringify(errados)}`).toEqual([]);
  });

  it('recusa zero à esquerda em cada um dos quatro octetos', () => {
    // `172.017.0.1` e `172.016.0.1` passariam por `Number()` na faixa 16..31, mas o parser de URL
    // lê octal (`172.017.0.1` vira `172.15.0.1`, fora de 172.16/12): o 2º octeto é o explorável.
    const recusados = [
      '010.0.0.1',
      '10.00.0.1',
      '10.0.00.1',
      '10.0.0.01',
      '172.016.0.1',
      '172.017.0.1',
      '192.168.001.1',
      '192.168.1.010',
    ];
    const errados = recusados.filter((h) => isManualLanHost(h));
    expect(errados, `deviam ser recusados: ${JSON.stringify(errados)}`).toEqual([]);
  });

  it('recusa nome de host', () => {
    const recusados = ['evil.com', 'celular.local', 'localhost'];
    const errados = recusados.filter((h) => isManualLanHost(h));
    expect(errados, `deviam ser recusados: ${JSON.stringify(errados)}`).toEqual([]);
  });

  it('recusa o que muda a URL (porta, caminho, consulta, usuário, fragmento, espaço)', () => {
    const recusados = [
      '192.168.1.42:48050',
      '192.168.1.42/x',
      '192.168.1.42?',
      'user@192.168.1.42',
      '192.168.1.42#',
      ' 192.168.1.42',
      '192.168.1.42 ',
      '192.168.1.42\n',
      'evil.com/192.168.1.42',
      '192.168.1.42.evil.com',
    ];
    const errados = recusados.filter((h) => isManualLanHost(h));
    expect(errados, `deviam ser recusados: ${JSON.stringify(errados)}`).toEqual([]);
  });

  it('recusa forma não canônica, IPv6, vazio e o que não é texto', () => {
    const recusados: unknown[] = [
      '010.0.0.1',
      '192.168.001.1',
      '256.0.0.1',
      '192.168.1',
      '192.168.1.1.1',
      '0x7f.0.0.1',
      '::1',
      '[::1]',
      '',
      undefined,
      null,
      3232235778,
      // O `RegExp` converte o argumento para texto: sem o `typeof`, um array passaria.
      ['192.168.1.42'],
    ];
    const errados = recusados.filter((h) => isManualLanHost(h));
    expect(errados, `deviam ser recusados: ${JSON.stringify(errados)}`).toEqual([]);
  });
});

describe('isSessionId (P134)', () => {
  it('aceita só os 32 hex minúsculos que randomSessionId gera', () => {
    expect(isSessionId(SESSION_ID)).toBe(true);
  });

  it('recusa tamanho errado, maiúscula, caminho, consulta e o que não é texto', () => {
    const recusados: unknown[] = [
      SESSION_ID.slice(0, 31),
      `${SESSION_ID}0`,
      SESSION_ID.toUpperCase(),
      '../../0123456789abcdef0123456789abcdef',
      `${SESSION_ID}?a=b`,
      `${SESSION_ID}/x`,
      `x${SESSION_ID.slice(1)}`,
      'abc123',
      '',
      undefined,
      12345,
      [SESSION_ID],
    ];
    const errados = recusados.filter((s) => isSessionId(s));
    expect(errados, `deviam ser recusados: ${JSON.stringify(errados)}`).toEqual([]);
  });
});

describe('handleManualFetch (P134)', () => {
  it('com host e sessionId válidos, tenta as portas candidatas e devolve o blob', async () => {
    const attemptedPorts: number[] = [];
    const fetchAt = vi.fn(async (_host: string, port: number, _sessionId: string) => {
      attemptedPorts.push(port);
      return port === MOBILE_CANDIDATE_PORTS[1] ? 'ZmFrZS1ibG9i' : null;
    });

    const blob = await handleManualFetch({ host: '192.168.1.42', sessionId: SESSION_ID }, fetchAt);

    expect(blob).toBe('ZmFrZS1ibG9i');
    expect(attemptedPorts).toEqual(MOBILE_CANDIDATE_PORTS.slice(0, 2));
    expect(fetchAt).toHaveBeenCalledWith('192.168.1.42', MOBILE_CANDIDATE_PORTS[0], SESSION_ID);
  });

  it('com host recusado, não chama fetchAt e devolve null', async () => {
    const fetchAt = vi.fn(async () => 'ZmFrZS1ibG9i');
    const hosts = ['8.8.8.8', 'evil.com', '192.168.1.42/x', 'user@192.168.1.42', '100.64.0.1'];

    const respostas = [];
    for (const host of hosts) {
      respostas.push(await handleManualFetch({ host, sessionId: SESSION_ID }, fetchAt));
    }

    expect(respostas).toEqual(hosts.map(() => null));
    expect(fetchAt).not.toHaveBeenCalled();
  });

  it('com sessionId recusado, não chama fetchAt e devolve null', async () => {
    const fetchAt = vi.fn(async () => 'ZmFrZS1ibG9i');
    const ids = ['../../x', 'abc123', `${SESSION_ID}?a=b`, SESSION_ID.toUpperCase(), ''];

    const respostas = [];
    for (const sessionId of ids) {
      respostas.push(await handleManualFetch({ host: '192.168.1.42', sessionId }, fetchAt));
    }

    expect(respostas).toEqual(ids.map(() => null));
    expect(fetchAt).not.toHaveBeenCalled();
  });

  it('sem host ou sem sessionId, não chama fetchAt e devolve null', async () => {
    const fetchAt = vi.fn(async () => 'ZmFrZS1ibG9i');

    const semHost = await handleManualFetch({ sessionId: SESSION_ID }, fetchAt);
    const semId = await handleManualFetch({ host: '192.168.1.42' }, fetchAt);

    expect([semHost, semId]).toEqual([null, null]);
    expect(fetchAt).not.toHaveBeenCalled();
  });
});

describe('sweepMobileForBlob com sessionId recusado (P134)', () => {
  it('não chama fetchAt e devolve null', async () => {
    const fetchAt = vi.fn(async () => 'ZmFrZS1ibG9i');
    const ids = ['../../x', 'abc123', `${SESSION_ID}?a=b`, SESSION_ID.toUpperCase(), ''];

    const respostas = [];
    for (const id of ids) {
      respostas.push(await sweepMobileForBlob(id, { getLocalIps: async () => ['192.168.1.1'], fetchAt }));
    }

    expect(respostas).toEqual(ids.map(() => null));
    expect(fetchAt).not.toHaveBeenCalled();
  });
});

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('respondAutofillBlob (P157)', () => {
  it('work com blob responde { blob } e work com null responde { blob: null } (controles)', async () => {
    const sendBlob = vi.fn();
    expect(respondAutofillBlob(async () => 'ZmFrZS1ibG9p', sendBlob)).toBe(true);
    await settle();
    expect(sendBlob.mock.calls).toEqual([[{ blob: 'ZmFrZS1ibG9p' }]]);

    const sendNull = vi.fn();
    expect(respondAutofillBlob(async () => null, sendNull)).toBe(true);
    await settle();
    expect(sendNull.mock.calls).toEqual([[{ blob: null }]]);
  });

  it('promessa rejeitada vira { blob: null } uma vez', async () => {
    const sendResponse = vi.fn();

    expect(
      respondAutofillBlob(async () => {
        throw new Error('network');
      }, sendResponse),
    ).toBe(true);
    await settle();

    expect(sendResponse.mock.calls).toEqual([[{ blob: null }]]);
  });

  it('lançamento síncrono vira { blob: null } uma vez', async () => {
    const sendResponse = vi.fn();

    expect(
      respondAutofillBlob(() => {
        throw new Error('sync');
      }, sendResponse),
    ).toBe(true);
    await settle();

    expect(sendResponse.mock.calls).toEqual([[{ blob: null }]]);
  });

  it('sendResponse lançando é chamado uma vez só', async () => {
    const sendResponse = vi.fn(() => {
      throw new Error('port');
    });

    expect(respondAutofillBlob(async () => 'ZmFrZS1ibG9p', sendResponse)).toBe(true);
    await settle();

    expect(sendResponse).toHaveBeenCalledTimes(1);
  });
});
