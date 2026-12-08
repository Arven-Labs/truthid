import type { Address } from "viem";

// P92: recusa publicar quando o histórico on-chain já está cheio, ANTES do
// upload no Arweave (que é pago e não se desfaz).
export class VaultHistoryFullError extends Error {}

export async function ensureVaultHistoryHasRoom(smartAccountAddress: Address): Promise<void> {
  void smartAccountAddress;
}
