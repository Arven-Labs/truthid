import { useEffect, useRef, useState } from "react";
import { usePublicClient, useWaitForTransactionReceipt } from "wagmi";
import { firstLine } from "../utils/firstLine";

export type TxOutcome = {
  status: "idle" | "pending" | "success" | "reverted" | "unknown";
  /** Só em `unknown`: 1ª linha do erro, para o texto da tela. */
  error?: string;
};

// O wagmi passa `timeout = 0` (espera para sempre) se ninguém definir: uma transação
// descartada deixava a tela em "confirmando" sem saída. Com prazo, vira `isError`.
export const RECEIPT_TIMEOUT_MS = 180_000;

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
    // Query de erro é "stale" no padrão do QueryClient: o foco da janela (voltar da carteira) e
    // `invalidateQueries()` sem filtro a refazem, e o refetch põe `status: pending` de novo,
    // com mais 180 s de espera. O resultado de um hash não muda: não há o que reler.
    query: {
      retry: false,
      staleTime: Infinity,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: false,
    },
  });
  const [lookup, setLookup] = useState<Lookup | null>(null);
  // Último resultado final por hash. Mesmo com as opções acima, `invalidateQueries()` refaz a
  // query; o estado final não pode voltar a `pending` (reabriria botões e reaplicaria efeitos).
  const settled = useRef<Lookup | null>(null);

  useEffect(() => {
    if (!hash || !wait.isError) return;
    let cancelled = false;
    const fallback = firstLine(wait.error);
    const read = publicClient
      ? publicClient.getTransactionReceipt({ hash })
      : Promise.reject(new Error("no public client"));
    read
      .then(
        (receipt): TxOutcome => fromReceiptStatus(receipt.status),
        (): TxOutcome => ({ status: "unknown", error: fallback }),
      )
      .then((outcome) => {
        if (cancelled || !cancelled) setLookup({ hash, outcome });
      });
    return () => {
      cancelled = true;
    };
  }, [hash, wait.isError]);

  if (!hash) return { status: "idle" };

  // Sucesso e revert são definitivos para o hash: um refetch que falha (RPC instável) não pode
  // rebaixar "aplicado" para "não sei". Só `unknown` pode ser trocado por um resultado melhor.
  const prior = settled.current?.hash === hash ? settled.current.outcome : null;
  if (prior && (prior.status === "success" || prior.status === "reverted")) return prior;

  let current: TxOutcome = { status: "pending" };
  if (wait.isSuccess && wait.data) {
    current =
      wait.data.transactionHash.toLowerCase() !== hash.toLowerCase()
        ? { status: "unknown", error: "replaced" }
        : fromReceiptStatus(wait.data.status);
  } else if (wait.isError && lookup?.hash === hash) {
    current = lookup.outcome;
  }

  if (current.status !== "pending") {
    settled.current = { hash, outcome: current };
    return current;
  }
  return settled.current?.hash === hash ? settled.current.outcome : current;
}

// Só "success" vale como sucesso: qualquer outro valor é "não sei", nunca fail-open.
function fromReceiptStatus(status: string): TxOutcome {
  if (status === "success") return { status: "success" };
  if (status === "reverted") return { status: "reverted" };
  return { status: "unknown", error: "unexpected receipt status" };
}
