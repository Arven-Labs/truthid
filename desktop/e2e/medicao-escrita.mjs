// MEDIÇÃO, não teste (etapa 0 das escritas). Abre o desktop conectado, vai a "Active Sessions" e clica em "Revoke" (wagmi + wallet local),
// com o RPC de `rpc.mjs` e respostas GENÉRICAS para o que o envio de uma transação costuma pedir (gás, nonce, taxas, bloco, recibo).
// IMPRIME cada método JSON-RPC (contagem e os parâmetros da 1ª chamada, cortados) e cada `invoke` com os argumentos. Só texto inventado:
// a assinatura devolvida pelo "Rust" é um valor fixo sem chave por trás. Resultado: a tabela do que a fake de escrita precisa responder.
// Nunca falha por causa do que mediu (só por exceção da página).
//
// Uso: `npm run build` e `CAPTURAS_DIR=<pasta> node e2e/medicao-escrita.mjs`.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { carregarContratos } from "./contratos.mjs";
import { ENDERECO_WALLET, HANDLERS_COFRE, HANDLERS_CONECTADO, HANDLERS_SHELL, MUNDO } from "./fixtures.mjs";
import { HANDLERS_BASE, launchBrowser, openApp, serveDist } from "./harness.mjs";
import { criarRpc } from "./rpc.mjs";

const saida = process.env.CAPTURAS_DIR ?? path.join(os.tmpdir(), "telas");
fs.mkdirSync(saida, { recursive: true });

const h = (n, byte) => `0x${byte.repeat(n)}`;
const HASH_TX = h(32, "ab");
const BLOCO = {
  number: "0xf4240",
  hash: h(32, "11"),
  parentHash: h(32, "22"),
  timestamp: "0x6a000000",
  baseFeePerGas: "0x3b9aca00",
  gasLimit: "0x1c9c380",
  gasUsed: "0x0",
  miner: h(20, "00"),
  nonce: "0x0000000000000000",
  difficulty: "0x0",
  extraData: "0x",
  logsBloom: h(256, "00"),
  sha3Uncles: h(32, "33"),
  stateRoot: h(32, "44"),
  receiptsRoot: h(32, "55"),
  transactionsRoot: h(32, "66"),
  size: "0x1",
  uncles: [],
  transactions: [],
};
const RECIBO = {
  transactionHash: HASH_TX,
  transactionIndex: "0x0",
  blockHash: h(32, "11"),
  blockNumber: "0xf4241",
  from: ENDERECO_WALLET,
  to: h(20, "99"),
  cumulativeGasUsed: "0x5208",
  gasUsed: "0x5208",
  contractAddress: null,
  logs: [],
  logsBloom: h(256, "00"),
  status: "0x1",
  effectiveGasPrice: "0x3b9aca00",
  type: "0x2",
};
// Respostas genéricas, SÓ para medir: servem para o fluxo andar e mostrar o que o app pede.
const GENERICAS = {
  eth_estimateGas: "0x30d40",
  eth_getTransactionCount: "0x0",
  eth_gasPrice: "0x3b9aca00",
  eth_maxPriorityFeePerGas: "0xf4240",
  eth_feeHistory: { oldestBlock: "0xf423f", baseFeePerGas: ["0x3b9aca00", "0x3b9aca00"], gasUsedRatio: [0.5], reward: [["0xf4240"]] },
  eth_getBlockByNumber: BLOCO,
  eth_sendRawTransaction: HASH_TX,
  eth_getTransactionReceipt: RECIBO,
};

const contratos = await carregarContratos();
const abis = Object.entries(contratos).filter(([chave]) => chave.endsWith("_ABI")).map(([, abi]) => abi);
const base = criarRpc({ abis, mundo: MUNDO });
const rpc = async (method, params) => (method in GENERICAS ? GENERICAS[method] : base.rpc(method, params));

const app = await serveDist();
const browser = await launchBrowser();
const falhas = [];
try {
  const handlers = {
    ...HANDLERS_BASE,
    ...HANDLERS_SHELL,
    ...HANDLERS_COFRE,
    ...HANDLERS_CONECTADO,
    // r (32 bytes) + s (32 bytes) + v (1 byte, 27 = 0x1b), o formato de `parseRsvSignature`. Valor fixo, sem chave por trás.
    sign_local_wallet_transaction: `0x${"11".repeat(32)}${"22".repeat(32)}1b`,
  };
  const sessao = await openApp(browser, app, { handlers, semente: {}, rpc });
  const { page } = sessao;
  await page.getByText("0.0125 ETH").waitFor({ timeout: 15000 });
  await page.getByRole("button", { name: "Active Sessions", exact: true }).click();
  await page.getByText("Revoke all (1)").waitFor({ timeout: 15000 });
  const antes = sessao.chamadasRpc.length;
  const invokesAntes = sessao.chamadas.length;
  await page.screenshot({ path: path.join(saida, "escrita-0-antes.png"), fullPage: true });
  await page.getByRole("button", { name: "Revoke", exact: true }).click();
  await page.waitForTimeout(5000);
  await page.screenshot({ path: path.join(saida, "escrita-1-depois.png"), fullPage: true });

  const metodos = new Map();
  for (const { method, params } of sessao.chamadasRpc.slice(antes)) {
    const item = metodos.get(method) ?? { n: 0, amostra: JSON.stringify(params).slice(0, 220) };
    item.n += 1;
    metodos.set(method, item);
  }
  console.log(`métodos JSON-RPC DEPOIS do clique em Revoke:\n${[...metodos].map(([m, { n, amostra }]) => `  ${n}x ${m} ${amostra}`).join("\n") || "  (nenhum)"}`);
  console.log(`invoke DEPOIS do clique:\n${sessao.chamadas.slice(invokesAntes).map(({ cmd, args }) => `  ${cmd} ${JSON.stringify(args).slice(0, 200)}`).join("\n") || "  (nenhum)"}`);
  console.log(`SEM RESPOSTA no RPC falso: ${[...base.semResposta].join(" | ") || "(nenhuma)"}`);
  console.log(`texto da tela: ${(await page.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 400)}`);
  console.log(`exceções da página: ${sessao.excecoes.length}${sessao.excecoes.map((e) => `\n  - ${e}`).join("")}`);
  if (sessao.excecoes.length > 0) falhas.push("exceção da página");
  await sessao.close();
} finally {
  await browser.close();
  await app.stop();
}
if (falhas.length > 0) process.exit(1);
