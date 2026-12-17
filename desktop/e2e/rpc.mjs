// RPC de mentira da Base (o `rpc` do `openApp`). Responde por MÉTODO e, no `eth_call`, por NOME de função decodificado pelos ABIs de
// `src/config/contracts.ts`: o mundo tem uma identidade só, então o contrato (`to`) e os argumentos não são conferidos (a menos que a
// função do mundo queira, como `isDeviceActive`). O Multicall3 (`aggregate3` e `getEthBalance`) é desempacotado, porque o wagmi
// empacota as leituras nele (medido no CI: 33 `eth_call`, todos via multicall).
//
// Regra de ouro: o que NÃO tem resposta vira ERRO JSON-RPC (ou `success: false` num item de multicall com `allowFailure`) e entra em
// `semResposta`. Nunca `0x`: o viem lê `0x` como "função inexistente" e a tela mostraria um estado que o contrato não produz.

import { decodeFunctionData, encodeFunctionResult, keccak256, multicall3Abi, numberToHex, parseTransaction } from "viem";

// Fora do mundo de propósito: o viem pede `eth_fillTransaction` primeiro e, sem suporte, monta a transação por `eth_getTransactionCount`,
// `eth_getBlockByNumber`, `eth_maxPriorityFeePerGas` e `eth_estimateGas` (medido no CI). Responder "método não existe" NÃO entra em
// `semResposta`. Limite: se o RPC real da Base suportar `fillTransaction`, o caminho de produção é o outro; a calldata enviada é a mesma.
const NAO_SUPORTADOS = new Set(["eth_fillTransaction"]);

const hex = (n, byte) => `0x${byte.repeat(n)}`;
const BLOCO = {
  number: numberToHex(1_000_000n),
  hash: hex(32, "11"),
  parentHash: hex(32, "22"),
  timestamp: "0x6a000000",
  baseFeePerGas: "0x3b9aca00",
  gasLimit: "0x1c9c380",
  gasUsed: "0x0",
  miner: hex(20, "00"),
  nonce: "0x0000000000000000",
  difficulty: "0x0",
  extraData: "0x",
  logsBloom: hex(256, "00"),
  sha3Uncles: hex(32, "33"),
  stateRoot: hex(32, "44"),
  receiptsRoot: hex(32, "55"),
  transactionsRoot: hex(32, "66"),
  size: "0x1",
  uncles: [],
  transactions: [],
};

/**
 * @param {{ abis: readonly (readonly object[])[], mundo: {
 *   saldoWei: bigint,
 *   leituras: Record<string, (args: readonly unknown[]) => unknown>,
 *   escritas?: Record<string, (args: readonly unknown[]) => void>,
 *   enviadas?: { to: string, funcao: string, args: readonly unknown[] }[],
 * } }} cfg
 * @returns {{ rpc: (method: string, params: unknown[]) => Promise<unknown>, semResposta: Set<string>, mundo: object }}
 */
export function criarRpc({ abis, mundo }) {
  const semResposta = new Set();
  const recibos = new Map(); // hash da transação -> { to, from }

  /** `eth_sendRawTransaction`: decodifica a tx pelos ABIs, aplica o efeito no mundo e devolve o hash (keccak da tx crua, como a rede). */
  function enviar(raw) {
    const tx = parseTransaction(raw);
    const decodificado = aplicar(tx.data);
    mundo.enviadas.push({ to: tx.to, funcao: decodificado.functionName, args: decodificado.args ?? [] });
    const hash = keccak256(raw);
    recibos.set(hash, { to: tx.to });
    return hash;
  }

  /**
   * Aplica a escrita no mundo pelo nome da função (e argumentos decodificados). `TruthIDAccount.execute`/`executeBatch`
   * são transparentes como no contrato real: desempacotam a chamada interna (`func`) e aplicam a escrita de dentro
   * (o contrato faz CALL a `dest`); a tx registrada em `enviadas` continua sendo a externa.
   * Limite do fake: não confere `dest`, `to`, código do alvo nem autorização (quem chama) — as jornadas que dependem
   * disso precisam conferir `to`, `dest`, `value` e a calldata interna em `enviadas` (como J5/J6).
   */
  function aplicar(data) {
    for (const abi of abis) {
      let decodificado;
      try {
        decodificado = decodeFunctionData({ abi, data });
      } catch {
        continue;
      }
      const args = decodificado.args ?? [];
      if (decodificado.functionName === "execute") {
        aplicar(args[2]);
        return decodificado;
      }
      if (decodificado.functionName === "executeBatch") {
        for (const func of args[2]) aplicar(func);
        return decodificado;
      }
      const escrita = mundo.escritas?.[decodificado.functionName];
      if (!escrita) {
        semResposta.add(`eth_sendRawTransaction ${decodificado.functionName}`);
        throw new Error(`sem escrita para ${decodificado.functionName}`);
      }
      escrita(args);
      return decodificado;
    }
    semResposta.add(`eth_sendRawTransaction seletor ${String(data).slice(0, 10)}`);
    throw new Error(`seletor ${String(data).slice(0, 10)} não está em nenhum ABI`);
  }

  function recibo(hash) {
    const enviado = recibos.get(hash);
    if (!enviado) return null; // transação desconhecida: "ainda não minerada", como a rede devolve
    return {
      transactionHash: hash,
      transactionIndex: "0x0",
      blockHash: BLOCO.hash,
      blockNumber: numberToHex(1_000_001n),
      from: "0x2222222222222222222222222222222222222222",
      to: enviado.to,
      cumulativeGasUsed: "0x5208",
      gasUsed: "0x5208",
      contractAddress: null,
      logs: [],
      logsBloom: hex(256, "00"),
      status: "0x1",
      effectiveGasPrice: "0x3b9aca00",
      type: "0x2",
    };
  }

  /** Devolve o retorno ABI-codificado de uma chamada de contrato do mundo, ou lança. */
  function chamar(data) {
    // `getEthBalance` do Multicall3 chega também DENTRO de um `aggregate3` (o `useBalance` do wagmi), não só no nível de cima.
    if (String(data).startsWith("0x4d2301cc")) {
      return encodeFunctionResult({ abi: multicall3Abi, functionName: "getEthBalance", result: mundo.saldoWei });
    }
    for (const abi of abis) {
      let decodificado;
      try {
        decodificado = decodeFunctionData({ abi, data });
      } catch {
        continue;
      }
      const leitura = mundo.leituras[decodificado.functionName];
      if (!leitura) {
        semResposta.add(`eth_call ${decodificado.functionName}`);
        throw new Error(`sem resposta para ${decodificado.functionName}`);
      }
      return encodeFunctionResult({ abi, functionName: decodificado.functionName, result: leitura(decodificado.args ?? []) });
    }
    semResposta.add(`eth_call seletor ${String(data).slice(0, 10)}`);
    throw new Error(`seletor ${String(data).slice(0, 10)} não está em nenhum ABI`);
  }

  function chamarMulticall(data) {
    const decodificado = decodeFunctionData({ abi: multicall3Abi, data });
    if (decodificado.functionName === "getEthBalance") {
      return encodeFunctionResult({ abi: multicall3Abi, functionName: "getEthBalance", result: mundo.saldoWei });
    }
    if (decodificado.functionName !== "aggregate3") {
      semResposta.add(`multicall ${decodificado.functionName}`);
      throw new Error(`Multicall3.${decodificado.functionName} sem resposta`);
    }
    const resultados = decodificado.args[0].map((c) => {
      try {
        return { success: true, returnData: chamar(c.callData) };
      } catch (e) {
        if (!c.allowFailure) throw e;
        return { success: false, returnData: "0x" };
      }
    });
    return encodeFunctionResult({ abi: multicall3Abi, functionName: "aggregate3", result: resultados });
  }

  async function rpc(method, params) {
    switch (method) {
      case "eth_chainId":
        return "0x2105"; // Base = 8453
      case "eth_blockNumber":
        return numberToHex(1_000_000n);
      case "eth_getBalance":
        return numberToHex(mundo.saldoWei);
      case "eth_getLogs":
        return []; // sem atividade na smart account
      case "eth_getTransactionCount":
        return numberToHex(BigInt(mundo.enviadas?.length ?? 0)); // o nonce da wallet local é o número de transações que ela mandou
      case "eth_getBlockByNumber":
        return BLOCO;
      case "eth_maxPriorityFeePerGas":
        return "0xf4240";
      case "eth_gasPrice":
        return "0x3b9aca00";
      case "eth_estimateGas":
        return "0x30d40";
      case "eth_sendRawTransaction":
        return enviar(params[0]);
      case "eth_getTransactionReceipt":
        return recibo(params[0]);
      case "eth_call": {
        const { data } = params[0] ?? {};
        return String(data).startsWith("0x82ad56cb") || String(data).startsWith("0x4d2301cc") ? chamarMulticall(data) : chamar(data);
      }
      default:
        if (NAO_SUPORTADOS.has(method)) throw Object.assign(new Error(`método ${method} não existe`), { code: -32601 });
        semResposta.add(method);
        throw new Error(`método ${method} sem resposta`);
    }
  }

  return { rpc, semResposta, mundo };
}
