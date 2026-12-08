import { useEffect, useState } from "react";
import { usePublicClient, useWaitForTransactionReceipt } from "wagmi";
import { firstLine } from "../utils/firstLine";

export type TxOutcome = {
  status: "idle" | "pending" | "success" | "reverted" | "unknown";
  /** Só em `unknown`: 1ª linha do erro, para o texto da tela. */
  error?: string;
};

// O wagmi passa `timeout = 0` (espera para sempre) se ninguém definir: uma transação
// descartada deixava a tela em "confirmando" sem saída. Com prazo, vira `isError`.
const RECEIPT_TIMEOUT_MS = 180_000;

type Lookup = { hash: string; outcome: TxOutcome };

/**
 * Resultado de uma transação já enviada, em 5 estados, sem as armadilhas do
 * `useWaitForTransactionReceipt` (wagmi 3.6.9, lido na fonte):
 *  - recibo `reverted` LANÇA (`actions/waitForTransactionReceipt.ts`), então chega como
 *    `isError`, não como `isSuccess` com `data.status`. Aqui o recibo é relido para
 *    separar "reverteu" de "não deu para ler";
 *  - transação substituída por reuso de nonce resolve com o recibo da OUTRA transação:
 *    vira `unknown`, nunca `success`.
 */
export function useTxOutcome(hash?: `0x${string}`): TxOutcome {
  const publicClient = usePublicClient();
  const wait = useWaitForTransactionReceipt({
    hash,
    timeout: RECEIPT_TIMEOUT_MS,
    query: { retry: false },
  });
  const [lookup, setLookup] = useState<Lookup | null>(null);

  useEffect(() => {
    if (!hash || !wait.isError) return;
    let cancelled = false;
    const fallback = firstLine(wait.error);
    const read = publicClient
      ? publicClient.getTransactionReceipt({ hash })
      : Promise.reject(new Error("no public client"));
    read
      .then(
        (receipt): TxOutcome => ({ status: receipt.status === "reverted" ? "reverted" : "success" }),
        (): TxOutcome => ({ status: "unknown", error: fallback }),
      )
      .then((outcome) => {
        if (!cancelled) setLookup({ hash, outcome });
      });
    return () => {
      cancelled = true;
    };
  }, [hash, wait.isError]);

  if (!hash) return { status: "idle" };
  if (wait.isSuccess && wait.data) {
    if (wait.data.transactionHash.toLowerCase() !== hash.toLowerCase()) {
      return { status: "unknown", error: "replaced" };
    }
    return { status: wait.data.status === "reverted" ? "reverted" : "success" };
  }
  if (wait.isError && lookup?.hash === hash) return lookup.outcome;
  return { status: "pending" };
}
