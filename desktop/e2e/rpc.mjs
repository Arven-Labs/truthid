// RPC de mentira da Base (o `rpc` do `openApp`). Responde por MÉTODO e, no `eth_call`, por NOME de função decodificado pelos ABIs de
// `src/config/contracts.ts`: o mundo tem uma identidade só, então o contrato (`to`) e os argumentos não são conferidos (a menos que a
// função do mundo queira, como `isDeviceActive`). O Multicall3 (`aggregate3` e `getEthBalance`) é desempacotado, porque o wagmi
// empacota as leituras nele (medido no CI: 33 `eth_call`, todos via multicall).
//
// Regra de ouro: o que NÃO tem resposta vira ERRO JSON-RPC (ou `success: false` num item de multicall com `allowFailure`) e entra em
// `semResposta`. Nunca `0x`: o viem lê `0x` como "função inexistente" e a tela mostraria um estado que o contrato não produz.

import { decodeFunctionData, encodeFunctionResult, multicall3Abi, numberToHex } from "viem";

/**
 * @param {{ abis: readonly (readonly object[])[], mundo: { saldoWei: bigint, leituras: Record<string, (args: readonly unknown[]) => unknown> } }} cfg
 * @returns {{ rpc: (method: string, params: unknown[]) => Promise<unknown>, semResposta: Set<string> }}
 */
export function criarRpc({ abis, mundo }) {
  const semResposta = new Set();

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
      case "eth_call": {
        const { data } = params[0] ?? {};
        return String(data).startsWith("0x82ad56cb") || String(data).startsWith("0x4d2301cc") ? chamarMulticall(data) : chamar(data);
      }
      default:
        semResposta.add(method);
        throw new Error(`método ${method} sem resposta`);
    }
  }

  return { rpc, semResposta };
}
