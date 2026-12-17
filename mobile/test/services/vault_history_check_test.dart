import 'package:flutter_test/flutter_test.dart';
import 'package:mocktail/mocktail.dart';

import 'package:truthid_mobile/services/blockchain_service.dart';
import 'package:truthid_mobile/services/vault_history_check.dart';

class MockBlockchainService extends Mock implements BlockchainService {}

VaultRef vaultRefAt(int version) => VaultRef(
  cid: 'ar://cid',
  contentHashHex: '0x${'00' * 32}',
  updatedAt: DateTime.fromMillisecondsSinceEpoch(0),
  version: version,
);

void main() {
  late MockBlockchainService blockchain;

  setUp(() {
    blockchain = MockBlockchainService();
  });

  test('no teto (1000) recusa com VaultHistoryFullError', () async {
    when(
      () => blockchain.getVault(BigInt.one),
    ).thenAnswer((_) async => vaultRefAt(1000));

    await expectLater(
      ensureVaultHistoryHasRoom(blockchain, BigInt.one),
      throwsA(isA<VaultHistoryFullError>()),
    );
    verify(() => blockchain.getVault(BigInt.one)).called(1);
  });

  test('acima do teto (1001) também recusa', () async {
    when(
      () => blockchain.getVault(BigInt.one),
    ).thenAnswer((_) async => vaultRefAt(1001));

    await expectLater(
      ensureVaultHistoryHasRoom(blockchain, BigInt.one),
      throwsA(isA<VaultHistoryFullError>()),
    );
  });

  test('999 ainda deixa publicar', () async {
    when(
      () => blockchain.getVault(BigInt.one),
    ).thenAnswer((_) async => vaultRefAt(999));

    await ensureVaultHistoryHasRoom(blockchain, BigInt.one);
    verify(() => blockchain.getVault(BigInt.one)).called(1);
  });

  test('faixa de aviso (900) não bloqueia', () async {
    when(
      () => blockchain.getVault(BigInt.one),
    ).thenAnswer((_) async => vaultRefAt(900));

    await ensureVaultHistoryHasRoom(blockchain, BigInt.one);
  });

  test('falha ao ler o histórico deixa publicar (fail-open)', () async {
    when(
      () => blockchain.getVault(BigInt.one),
    ).thenThrow(Exception('RPC fora do ar'));

    await ensureVaultHistoryHasRoom(blockchain, BigInt.one);
    verify(() => blockchain.getVault(BigInt.one)).called(1);
  });

  test('consulta o getVault com o identityId recebido', () async {
    final identityId = BigInt.from(7);
    when(
      () => blockchain.getVault(identityId),
    ).thenAnswer((_) async => vaultRefAt(0));

    await ensureVaultHistoryHasRoom(blockchain, identityId);
    verify(() => blockchain.getVault(identityId)).called(1);
    verifyNever(() => blockchain.getVault(BigInt.one));
  });
}
