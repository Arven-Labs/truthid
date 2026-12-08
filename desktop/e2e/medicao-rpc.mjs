// MEDIÇÃO, não teste (etapa 0 do RPC falso). Abre o desktop CONECTADO (wallet local, nome guardado) e visita as 4 abas, com o RPC da Base
// respondendo pelo `rpc.mjs` e o mundo de `fixtures.mjs`; o que não tem resposta vira erro JSON-RPC e aparece em "sem resposta". IMPRIME o que o app perguntou à Base: cada método, e para `eth_call` o
// contrato e a função (pelo seletor, dos ABIs de `src/config/contracts.ts`), desempacotando o Multicall3. Só nomes e contagens.
// Resultado: a tabela de respostas que a fatia seguinte precisa. Nunca falha por causa do que mediu (só por exceção da página).
//
// Uso: `npm run build` e `CAPTURAS_DIR=<pasta> node e2e/medicao-rpc.mjs`.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { decodeFunctionData, multicall3Abi, toFunctionSelector } from "viem";

import { carregarContratos } from "./contratos.mjs";
import { HANDLERS_COFRE, HANDLERS_CONECTADO, HANDLERS_SHELL, MUNDO } from "./fixtures.mjs";
import { HANDLERS_BASE, launchBrowser, openApp, serveDist } from "./harness.mjs";
import { criarRpc } from "./rpc.mjs";

const saida = process.env.CAPTURAS_DIR ?? path.join(os.tmpdir(), "telas");
fs.mkdirSync(saida, { recursive: true });

// seletor -> "Contrato.funcao", e endereço -> nome do contrato, tudo dos exports de `contracts.ts` (`X_ADDRESS` e `X_ABI`).
const contratos = await carregarContratos();
const funcoes = new Map();
const nomes = new Map([["0xca11bde05977b3631167028862be2a173976ca11", "Multicall3"]]);
for (const [chave, valor] of Object.entries(contratos)) {
  if (chave.endsWith("_ADDRESS")) nomes.set(String(valor).toLowerCase(), chave.replace(/_ADDRESS$/, ""));
}
for (const [chave, abi] of Object.entries(contratos)) {
  if (!chave.endsWith("_ABI")) continue;
  for (const item of abi) {
    if (item.type === "function") funcoes.set(toFunctionSelector(item), `${chave.replace(/_ABI$/, "")}.${item.name}`);
  }
}

const rotuloCall = (to, data) => {
  const seletor = String(data).slice(0, 10);
  return `${nomes.get(String(to).toLowerCase()) ?? to} ${funcoes.get(seletor) ?? `seletor ${seletor}`}`;
};

function contar(sessao) {
  const metodos = new Map();
  const calls = new Map();
  const somar = (mapa, chave) => mapa.set(chave, (mapa.get(chave) ?? 0) + 1);
  for (const { method, params } of sessao.chamadasRpc) {
    somar(metodos, method);
    if (method !== "eth_call") continue;
    const { to, data } = params[0] ?? {};
    if (data?.startsWith("0x82ad56cb")) {
      // Multicall3.aggregate3(Call3[]): lista as chamadas de dentro
      const [lista] = decodeFunctionData({ abi: multicall3Abi, data }).args;
      for (const c of lista) somar(calls, `(multicall) ${rotuloCall(c.target, c.callData)}`);
    } else {
      somar(calls, rotuloCall(to, data));
    }
  }
  return { metodos, calls };
}

const app = await serveDist();
const browser = await launchBrowser();
const falhas = [];
try {
  const handlers = {
    ...HANDLERS_BASE,
    ...HANDLERS_SHELL,
    ...HANDLERS_COFRE,
    ...HANDLERS_CONECTADO,
  };
  const abis = Object.entries(contratos).filter(([chave]) => chave.endsWith("_ABI")).map(([, abi]) => abi);
  const { rpc, semResposta } = criarRpc({ abis, mundo: MUNDO });
  const sessao = await openApp(browser, app, { handlers, semente: { "truthid:username": "ana_teste" }, rpc });
  const { page } = sessao;
  await page.getByText("Smart Account Dashboard").first().waitFor({ timeout: 15000 });
  await page.waitForTimeout(2000);
  await page.screenshot({ path: path.join(saida, "rpc-00-painel.png"), fullPage: true });
  for (const [idx, aba] of [["01", "Devices"], ["02", "Active Sessions"], ["03", "Vault"]]) {
    await page.getByRole("button", { name: aba, exact: true }).click();
    await page.waitForTimeout(2500);
    await page.screenshot({ path: path.join(saida, `rpc-${idx}-${aba.toLowerCase().replace(/ /g, "-")}.png`), fullPage: true });
  }

  const { metodos, calls } = contar(sessao);
  const lista = (mapa) => [...mapa].map(([k, n]) => `  ${n}x ${k}`).join("\n") || "  (nenhum)";
  console.log(`conectado: ${await page.getByRole("button", { name: /Disconnect wallet/i }).count() > 0 ? "sim" : "NÃO (sem botão 'Disconnect wallet')"}`);
  console.log(`métodos JSON-RPC:\n${lista(metodos)}`);
  console.log(`eth_call (contrato e função, multicall desempacotado):\n${lista(calls)}`);
  console.log(`SEM RESPOSTA no RPC falso: ${[...semResposta].join(" | ") || "(nenhuma)"}`);
  console.log(`invoke sem handler: ${[...sessao.semHandler].join(" ") || "(nenhum)"}`);
  console.log(`externos bloqueados: ${[...sessao.externos.keys()].join(" ") || "(nenhum)"}`);
  console.log(`exceções da página: ${sessao.excecoes.length}${sessao.excecoes.map((e) => `\n  - ${e}`).join("")}`);
  if (sessao.excecoes.length > 0) falhas.push("exceção da página");
  await sessao.close();
} finally {
  await browser.close();
  await app.stop();
}
if (falhas.length > 0) process.exit(1);
