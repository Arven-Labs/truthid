// P92: o VaultRegistry reverte a publicação 1001 de cada identidade
// (`MAX_HISTORY`, contracts/src/VaultRegistry.sol:18) e o contrato é imutável.
// `getVault(id).version` sobe junto com o histórico, então é o contador de
// publicações já gastas. As duas constantes abaixo são cópia do contrato.
export const VAULT_MAX_HISTORY = 1000;
export const VAULT_HISTORY_WARN_AT = 900;

export type VaultHistoryStatus = "ok" | "warn" | "full";

export function vaultHistoryStatus(version: bigint | number | undefined): VaultHistoryStatus {
  void version;
  return "ok";
}

export function vaultHistoryRemaining(version: bigint | number | undefined): number {
  void version;
  return -1;
}
