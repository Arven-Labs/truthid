// MEDIÇÃO, não teste (fatia 0 do plano das telas do truthid). Abre o desktop compilado em 4 estados, com a rede fechada e o Tauri de
// mentira, e IMPRIME o que o app fez: cada comando `invoke` pedido (com contagem), cada host externo que tentou alcançar (bloqueado),
// exceções da página e os primeiros erros de console. Tira uma foto de cada estado. Só imprime nomes de comando, hosts e contagens.
// Nunca falha por causa do que mediu: o resultado diz o tamanho do trabalho das fatias seguintes (quais comandos precisam de handler).
//
// Os 4 estados: A padrão (todo comando devolve null), B nome guardado (`truthid:username`, chave de `useStoredUsername.ts`), C bloqueio por
// senha ligado (`app_lock_is_enabled` = true), D carteira local sem backup confirmado (`local_wallet_exists` = true e
// `local_wallet_backup_confirmed` = false). Os nomes dos comandos vêm de `hooks/useAppLock.ts` e `hooks/useLocalWalletBackupGate.ts`.
//
// Uso: `npm run build` e `CAPTURAS_DIR=<pasta> node e2e/medicao.mjs` (sem a variável, grava em `<tmp do sistema>/telas`).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { launchBrowser, openApp, serveDist } from "./harness.mjs";

const saida = process.env.CAPTURAS_DIR ?? path.join(os.tmpdir(), "telas");
fs.mkdirSync(saida, { recursive: true });

const NOME_GUARDADO = { "truthid:username": "ana_teste" };

// Um app sem bloqueio e sem carteira local. `null` NÃO serve de "nada": `useAppLock` faz `setIsLocked(<o que o invoke devolve>)` e
// `isLocked === null` é "ainda checando" (tela em branco), então a 1ª rodada dos estados A, B e D media a fake, não o app.
const BASE = { app_lock_is_enabled: false, local_wallet_exists: false, local_wallet_backup_confirmed: false };

const CENARIOS = [
  { id: "A-padrao", handlers: {}, semente: {} },
  { id: "B-nome-guardado", handlers: {}, semente: NOME_GUARDADO },
  { id: "C-bloqueio-senha", handlers: { app_lock_is_enabled: true }, semente: {} },
  { id: "D-bloqueio-backup", handlers: { local_wallet_exists: true, local_wallet_backup_confirmed: false }, semente: {} },
].map((c) => ({ ...c, handlers: { ...BASE, ...c.handlers } }));

const app = await serveDist();
const browser = await launchBrowser();
try {
  for (const { id, handlers, semente } of CENARIOS) {
    const sessao = await openApp(browser, app, { handlers, semente });
    await sessao.page.waitForLoadState("networkidle");
    await sessao.page.waitForTimeout(2000); // medição: deixa efeitos assíncronos do app dispararem; as jornadas esperam por texto
    await sessao.page.screenshot({ path: path.join(saida, `${id}.png`), fullPage: true });

    const lista = (mapa) => [...mapa].map(([chave, n]) => `${chave}=${n}`).join(" ") || "(nenhum)";
    console.log(`\n== ${id}`);
    console.log(`invoke: ${lista(sessao.invokes)}`);
    console.log(`sem handler: ${[...sessao.semHandler].join(" ") || "(nenhum)"}`);
    console.log(`externos bloqueados: ${lista(sessao.externos)}`);
    console.log(`exceções da página: ${sessao.excecoes.length}${sessao.excecoes.map((e) => `\n  - ${e}`).join("")}`);
    console.log(`erros de console (até 5): ${sessao.errosDeConsole.length}${sessao.errosDeConsole.map((e) => `\n  - ${e}`).join("")}`);
    await sessao.close();
  }
} finally {
  await browser.close();
  await app.stop();
}
