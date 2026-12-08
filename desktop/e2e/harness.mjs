// O que as fotos e a medição precisam: a página compilada (`desktop/dist`) servida de uma pasta, um navegador sem janela, um backend
// Tauri de mentira e a REDE FECHADA. Não há `tauri-driver`: o `invoke` da página é respondido por quem chama, com dados inventados,
// então o que se prova é a tela e o que ela pede, não o Rust, o keyring nem o WebKitGTK por trás.
// Modelo: `nodus/desktop/e2e/harness.mjs` (que tem como modelo `warden/desktop/e2e/harness.mjs`).
//
// Toda requisição para fora de 127.0.0.1 é ABORTADA e anotada (`externos`): o CI fica hermético (o app não pode depender do
// WalletConnect nem do RPC da Base) e a lista diz o que o app tenta alcançar.
//
// Precisa, uma vez: `npm run build` (gera `dist`) e um Chrome ou Chromium (`npx playwright-core install --with-deps chromium`).

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const raiz = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(raiz, "dist");

const TIPOS = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".wasm": "application/wasm",
};

/** Serve `desktop/dist` numa porta livre; `stop()` fecha. */
export async function serveDist() {
  if (!fs.existsSync(path.join(distDir, "index.html"))) {
    throw new Error(`Não há build em ${distDir}. Rode \`npm run build\` em desktop/ antes.`);
  }
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const arquivo = path.join(distDir, path.normalize(decodeURIComponent(url.pathname)));
    const existe = arquivo.startsWith(distDir) && fs.existsSync(arquivo) && fs.statSync(arquivo).isFile();
    const servido = existe ? arquivo : path.join(distDir, "index.html");
    res.writeHead(200, { "content-type": TIPOS[path.extname(servido)] ?? "application/octet-stream" });
    fs.createReadStream(servido).pipe(res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    stop: () => new Promise((resolve) => server.close(resolve)),
  };
}

export async function launchBrowser() {
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  const tentativas = executablePath ? [{ executablePath }] : [{}, { channel: "chrome" }];
  let ultimo;
  for (const opcoes of tentativas) {
    try {
      return await chromium.launch(opcoes);
    } catch (err) {
      ultimo = err;
    }
  }
  throw new Error(
    `Não há navegador para dirigir. Instale com \`npx playwright-core install chromium\` ou aponte PLAYWRIGHT_CHROMIUM_EXECUTABLE. (${ultimo})`,
  );
}

/**
 * Um app sem bloqueio e sem carteira local. `null` NÃO serve de "nada": `useAppLock` faz `setIsLocked(<o que o invoke devolve>)` e
 * `isLocked === null` é "ainda checando" (tela em branco). Foi o erro da 1ª rodada da medição.
 */
export const HANDLERS_BASE = {
  app_lock_is_enabled: false,
  local_wallet_exists: false,
  local_wallet_backup_confirmed: false,
};

/** O backend de mentira dentro da página: a forma que `@tauri-apps/api` procura, com todo `invoke` entregue ao Node. */
const BACKEND = `(() => {
  window.__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
    invoke: async (cmd, args) => {
      const result = await window.__truthid_invoke(cmd, args ?? {});
      if (result && result.__error !== undefined) throw result.__error;
      return result;
    },
    transformCallback: () => 0,
    unregisterCallback: () => {},
    convertFileSrc: (p) => p,
  };
  // \`listen()\` devolve um unlisten que chama isto (@tauri-apps/api 2.12.5, event.js:100); sem ele, desmontar um componente que escuta
  // lança exceção (foi o que a J3, o logout, mostrou).
  window.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: () => {} };
})();`;

// Os 3 RPCs da Base de `src/config/wagmi.ts` (transporte `fallback`). Só esses são atendidos por `rpc`; qualquer outro host segue abortado.
const RPC_HOSTS = new Set(["mainnet.base.org", "base-rpc.publicnode.com", "base.drpc.org"]);
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type",
};

/**
 * Atende uma requisição JSON-RPC (objeto ou lote) com `rpc(method, params)`. Uma exceção do `rpc` vira erro JSON-RPC (-32000) para
 * aquele pedido: NUNCA `0x`, que o viem lê como "função inexistente" e esconde a falta de resposta.
 */
async function responderRpc(route, rpc, chamadasRpc) {
  if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: CORS });
  const corpo = JSON.parse(route.request().postData() ?? "null");
  const um = async (req) => {
    chamadasRpc.push({ method: req.method, params: req.params ?? [] });
    try {
      return { jsonrpc: "2.0", id: req.id, result: await rpc(req.method, req.params ?? []) };
    } catch (e) {
      return { jsonrpc: "2.0", id: req.id, error: { code: e?.code ?? -32000, message: String(e?.message ?? e) } };
    }
  };
  const resposta = Array.isArray(corpo) ? await Promise.all(corpo.map(um)) : await um(corpo);
  return route.fulfill({ status: 200, headers: { ...CORS, "content-type": "application/json" }, body: JSON.stringify(resposta) });
}

/**
 * Abre a página com `handlers` respondendo o backend: nome do comando para um valor ou função dos argumentos. Para um erro como o do
 * Rust, o handler devolve `{ __error: <valor> }`. Comando sem handler devolve `null` e entra em `semHandler`.
 * `semente` é o conteúdo do `localStorage` antes do app abrir (chave para texto). Devolve a página e tudo que foi anotado:
 * `invokes` (comando para contagem), `semHandler` (os que ninguém tratou), `externos` (hosts bloqueados, com contagem), `excecoes`
 * (`pageerror`) e `errosDeConsole` (só as primeiras 5 mensagens, cortadas).
 */
export async function openApp(browser, app, { handlers = {}, semente = {}, rpc = null } = {}) {
  const context = await browser.newContext({ locale: "en-US", viewport: { width: 1100, height: 800 } });
  const chamadasRpc = []; // cada requisição JSON-RPC da página à Base ({ method, params }), na ordem
  const invokes = new Map();
  const chamadas = []; // cada invoke com os argumentos que a página mandou, na ordem
  const semHandler = new Set();
  const externos = new Map();
  const excecoes = [];
  const errosDeConsole = [];

  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === "127.0.0.1") return route.continue();
    if (rpc && RPC_HOSTS.has(url.hostname)) return responderRpc(route, rpc, chamadasRpc);
    externos.set(url.host, (externos.get(url.host) ?? 0) + 1);
    return route.abort();
  });
  await context.addInitScript(BACKEND);
  await context.addInitScript((itens) => {
    for (const [chave, valor] of Object.entries(itens)) localStorage.setItem(chave, valor);
  }, { "truthid:language": "en", ...semente }); // idioma fixo: as fotos e os textos das jornadas não dependem do navegador

  const page = await context.newPage();
  page.on("pageerror", (err) => excecoes.push(String(err.message).slice(0, 200)));
  page.on("console", (msg) => {
    if (msg.type() === "error" && errosDeConsole.length < 5) errosDeConsole.push(msg.text().slice(0, 200));
  });
  await page.exposeFunction("__truthid_invoke", async (cmd, args) => {
    invokes.set(cmd, (invokes.get(cmd) ?? 0) + 1);
    chamadas.push({ cmd, args });
    const handler = handlers[cmd];
    if (handler === undefined) {
      semHandler.add(cmd);
      return null;
    }
    return typeof handler === "function" ? handler(args) : handler;
  });
  await page.goto(app.url);
  return { page, invokes, chamadas, chamadasRpc, semHandler, externos, excecoes, errosDeConsole, close: () => context.close() };
}
