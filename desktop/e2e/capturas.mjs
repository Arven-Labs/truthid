// Fotos das telas do desktop, para eu (e quem revisa) ver como o app fica sem abrir o Tauri. Mesma rede fechada e Tauri de mentira das
// jornadas. Cada foto é de um estado que existe no produto, alcançado pelo que o app lê (`invoke` e `localStorage`), não por rota.
// Falha se a página lançar exceção; comando sem handler só é listado (a lista diz o tamanho do que a fake ainda não cobre).
//
// Uso: `npm run build` e `CAPTURAS_DIR=<pasta> node e2e/capturas.mjs`.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { HANDLERS_COFRE, HANDLERS_SHELL } from "./fixtures.mjs";
import { HANDLERS_BASE, launchBrowser, openApp, serveDist } from "./harness.mjs";

const saida = process.env.CAPTURAS_DIR ?? path.join(os.tmpdir(), "telas");
fs.mkdirSync(saida, { recursive: true });

const NOME_GUARDADO = { "truthid:username": "ana_teste" };

// `esperar` é o texto que só aparece quando o estado terminou de montar; `abas` são botões do shell clicados em seguida, uma foto cada.
const ESTADOS = [
  { id: "01-entrar", handlers: {}, semente: {}, esperar: "Sign in to your decentralized identity" },
  { id: "02-bloqueado", handlers: { app_lock_is_enabled: true }, semente: {}, esperar: "TruthID is locked" },
  {
    id: "03-backup-pendente",
    handlers: { local_wallet_exists: true, local_wallet_backup_confirmed: false },
    semente: {},
    esperar: "Backup required",
  },
  {
    id: "04-painel",
    handlers: { ...HANDLERS_SHELL, ...HANDLERS_COFRE },
    semente: NOME_GUARDADO,
    esperar: "Smart Account Dashboard",
    // [foto, botão, texto que o estado final mostra, texto de carregando que tem de ter sumido]
    abas: [
      ["05-dispositivos", "Devices", "No devices registered yet.", "Initializing desktop key..."],
      ["06-sessoes", "Active Sessions", null, null],
      ["07-cofre", "Vault", "exemplo.com", "Checking vault key..."],
    ],
  },
];

const app = await serveDist();
const browser = await launchBrowser();
const falhas = [];
try {
  for (const { id, handlers, semente, esperar, abas = [] } of ESTADOS) {
    const sessao = await openApp(browser, app, { handlers: { ...HANDLERS_BASE, ...handlers }, semente });
    const { page } = sessao;
    await page.getByText(esperar).first().waitFor({ timeout: 15000 });
    await page.screenshot({ path: path.join(saida, `${id}.png`), fullPage: true });
    for (const [idAba, nome, final, carregando] of abas) {
      await page.getByRole("button", { name: nome, exact: true }).click();
      // A foto só vale com a aba no estado final: o texto dele apareceu e o de "carregando" sumiu. Sem isso a foto mostra a fake sem handler.
      if (final) await page.getByText(final).first().waitFor({ timeout: 15000 });
      if (carregando) await page.getByText(carregando).waitFor({ state: "detached", timeout: 15000 });
      await page.waitForLoadState("networkidle");
      await page.screenshot({ path: path.join(saida, `${idAba}.png`), fullPage: true });
    }
    if (sessao.excecoes.length > 0) falhas.push(`${id}: exceção da página: ${sessao.excecoes.join(" | ")}`);
    console.log(`${id}: sem handler: ${[...sessao.semHandler].join(" ") || "(nenhum)"}; externos: ${[...sessao.externos.keys()].join(" ") || "(nenhum)"}`);
    await sessao.close();
  }
} finally {
  await browser.close();
  await app.stop();
}
if (falhas.length > 0) {
  console.error(falhas.join("\n"));
  process.exit(1);
}
