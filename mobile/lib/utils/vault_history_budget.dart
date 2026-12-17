// P92: o VaultRegistry reverte a publicação 1001 de cada identidade
// (`MAX_HISTORY`, contracts/src/VaultRegistry.sol:18) e o contrato é imutável.
// `getVault(id).version` sobe junto com o histórico, então é o contador de
// publicações já gastas. As duas constantes abaixo são cópia do contrato.
const int vaultMaxHistory = 1000;
const int vaultHistoryWarnAt = 900;

enum VaultHistoryStatus { ok, warn, full }

VaultHistoryStatus vaultHistoryStatus(int? version) {
  final n = version ?? 0;
  if (n >= vaultMaxHistory) return VaultHistoryStatus.full;
  if (n >= vaultHistoryWarnAt) return VaultHistoryStatus.warn;
  return VaultHistoryStatus.ok;
}

int vaultHistoryRemaining(int? version) {
  final n = version ?? 0;
  final remaining = vaultMaxHistory - n;
  return remaining < 0 ? 0 : remaining;
}
