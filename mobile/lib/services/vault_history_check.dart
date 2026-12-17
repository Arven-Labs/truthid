import '../utils/vault_history_budget.dart';
import 'blockchain_service.dart';

/// P92: recusa publicar quando o histórico on-chain do VaultRegistry já está
/// cheio, ANTES do upload no Arweave (que é pago e não se desfaz). Espelha
/// `desktop/src/services/vaultHistoryCheck.ts`.
class VaultHistoryFullError implements Exception {
  const VaultHistoryFullError();

  @override
  String toString() => 'VaultHistoryFullError';
}

/// Lê `getVault(identityId).version` e lança [VaultHistoryFullError] se já
/// chegou ao teto. Qualquer falha nessa leitura (RPC fora, revert, vault ainda
/// não registrado, ou até erro de decodificação do retorno ABI) deixa publicar
/// (fail-open), mesmo critério do desktop: travar quem publica normalmente por
/// RPC fora não é aceitável, e o erro real aparece no fluxo de sempre.
Future<void> ensureVaultHistoryHasRoom(
  BlockchainService blockchain,
  BigInt identityId,
) async {
  int version;
  try {
    version = (await blockchain.getVault(identityId)).version;
  } catch (_) {
    return;
  }
  if (vaultHistoryStatus(version) == VaultHistoryStatus.full) {
    throw const VaultHistoryFullError();
  }
}
