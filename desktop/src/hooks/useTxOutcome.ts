export type TxOutcome = {
  status: "idle" | "pending" | "success" | "reverted" | "unknown";
  /** Só em `unknown`: 1ª linha do erro, para o texto da tela. */
  error?: string;
};

export function useTxOutcome(hash?: `0x${string}`): TxOutcome {
  void hash;
  return { status: "pending" };
}
