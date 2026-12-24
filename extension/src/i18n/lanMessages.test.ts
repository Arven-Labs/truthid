import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import en from '../../public/_locales/en/messages.json';
import es from '../../public/_locales/es/messages.json';
import pt from '../../public/_locales/pt/messages.json';
import zhCN from '../../public/_locales/zh_CN/messages.json';

// P143: um celular sem a v2.2.11 responde 404 ao código, então os quatro avisos de falha da
// entrega pela rede local escolhidos pelo dono lembram de atualizar o app.
const EXPECTED = {
  en: {
    statusCouldNotFindPhone:
      "Couldn't find your phone automatically. Enter its IP manually below, or wait — a backup delivery is still trying in the background (can take a couple of minutes). Make sure the TruthID app on your phone is up to date.",
    statusCouldNotReachPhone:
      "Couldn't reach your phone at that address. Make sure the TruthID app on your phone is up to date.",
    pendingStatusCouldNotReachPhoneRetry:
      "Couldn't reach your phone on the local network — scan the QR, then try again. Make sure the TruthID app on your phone is up to date.",
  },
  pt: {
    statusCouldNotFindPhone:
      'Não foi possível encontrar seu celular automaticamente. Informe o IP manualmente abaixo, ou aguarde — uma entrega de backup ainda está sendo tentada em segundo plano (pode levar alguns minutos). Confira se o app TruthID no seu celular está atualizado.',
    statusCouldNotReachPhone:
      'Não foi possível alcançar seu celular nesse endereço. Confira se o app TruthID no seu celular está atualizado.',
    pendingStatusCouldNotReachPhoneRetry:
      'Não foi possível alcançar seu celular na rede local — escaneie o QR e tente de novo. Confira se o app TruthID no seu celular está atualizado.',
  },
  es: {
    statusCouldNotFindPhone:
      'No se pudo encontrar tu teléfono automáticamente. Ingresa su IP manualmente abajo, o espera — una entrega de respaldo todavía se está intentando en segundo plano (puede tardar un par de minutos). Asegúrate de que la app TruthID de tu teléfono esté actualizada.',
    statusCouldNotReachPhone:
      'No se pudo contactar tu teléfono en esa dirección. Asegúrate de que la app TruthID de tu teléfono esté actualizada.',
    pendingStatusCouldNotReachPhoneRetry:
      'No se pudo contactar tu teléfono en la red local — escanea el QR y vuelve a intentarlo. Asegúrate de que la app TruthID de tu teléfono esté actualizada.',
  },
  zh_CN: {
    statusCouldNotFindPhone:
      '未能自动找到您的手机。请在下方手动输入其 IP，或等待 — 备用发送仍在后台尝试（可能需要几分钟）。请确认手机上的 TruthID 应用已是最新版本。',
    statusCouldNotReachPhone: '无法连接到该地址的手机。请确认手机上的 TruthID 应用已是最新版本。',
    pendingStatusCouldNotReachPhoneRetry:
      '无法在局域网中连接到您的手机 — 请扫描二维码后重试。请确认手机上的 TruthID 应用已是最新版本。',
  },
};

const LOCALES = { en, pt, es, zh_CN: zhCN };

describe('mensagens de falha da rede local (P143)', () => {
  for (const locale of Object.keys(EXPECTED) as Array<keyof typeof EXPECTED>) {
    it(`${locale}: as três mensagens lembram de atualizar o app`, () => {
      const messages = LOCALES[locale];
      expect({
        statusCouldNotFindPhone: messages.statusCouldNotFindPhone.message,
        statusCouldNotReachPhone: messages.statusCouldNotReachPhone.message,
        pendingStatusCouldNotReachPhoneRetry: messages.pendingStatusCouldNotReachPhoneRetry.message,
      }).toEqual(EXPECTED[locale]);
    });
  }

  // Os overlays têm o texto fixo no código; o teste lê o arquivo (não roda o overlay).
  for (const file of ['addressOverlay.ts', 'creditCardOverlay.ts']) {
    it(`${file}: os dois avisos de IP sem resposta lembram de atualizar o app`, () => {
      const source = readFileSync(fileURLToPath(new URL(`../autofill/${file}`, import.meta.url)), 'utf8');
      const full =
        "'No response from that address — check the IP and try again. Make sure the TruthID app on your phone is up to date.'";
      expect(source.split('No response from that address').length - 1).toBe(2);
      expect(source.split(full).length - 1).toBe(2);
    });
  }
});

// P154: quando a resposta recebida não pode ser lida (base64, decrypt ou JSON), o popup mostra
// um texto que vale para todas as causas — não afirma "decrypt" nem manda atualizar o app.
const EXPECTED_UNREADABLE = {
  en: "Received an answer, but couldn't read it.",
  pt: 'Recebemos uma resposta, mas não foi possível lê-la.',
  es: 'Se recibió una respuesta, pero no se pudo leer.',
  zh_CN: '已收到响应，但无法读取。',
};

describe('mensagem de resposta ilegível da rede local (P154)', () => {
  for (const locale of Object.keys(EXPECTED_UNREADABLE) as Array<keyof typeof EXPECTED_UNREADABLE>) {
    it(`${locale}: statusUnreadableAnswer tem a redação escolhida`, () => {
      expect(
        (LOCALES[locale] as Record<string, { message?: string } | undefined>).statusUnreadableAnswer
          ?.message,
      ).toBe(EXPECTED_UNREADABLE[locale]);
    });
  }
});
