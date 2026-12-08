// P92: o VaultRegistry reverte a publicação 1001 de cada identidade
// (`MAX_HISTORY`, contracts/src/VaultRegistry.sol:18) e o contrato é imutável.
// `getVault(id).version` sobe junto com o histórico, então é o contador de
// publicações já gastas. As duas constantes abaixo são cópia do contrato.
export const VAULT_MAX_HISTORY = 1000;
export const VAULT_HISTORY_WARN_AT = 900;

export type VaultHistoryStatus = "ok" | "warn" | "full";

function used(version: bigint | number | undefined): number {
  return version === undefined ? 0 : Number(version);
}

export function vaultHistoryStatus(version: bigint | number | undefined): VaultHistoryStatus {
  const n = used(version);
  if (n >= VAULT_MAX_HISTORY) return "full";
  if (n >= VAULT_HISTORY_WARN_AT) return "warn";
  return "ok";
}

export function vaultHistoryRemaining(version: bigint | number | undefined): number {
  return Math.max(0, VAULT_MAX_HISTORY - used(version));
}
