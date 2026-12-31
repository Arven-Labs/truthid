import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mocktail/mocktail.dart';
import 'package:web3dart/web3dart.dart' show EthereumAddress;

import 'package:truthid_mobile/screens/vault_entry_detail_screen.dart';
import 'package:truthid_mobile/screens/vault_screen.dart';
import 'package:truthid_mobile/services/blockchain_service.dart';
import 'package:truthid_mobile/services/device_key_service.dart';
import 'package:truthid_mobile/services/local_storage_service.dart';
import 'package:truthid_mobile/services/vault_history_check.dart';
import 'package:truthid_mobile/services/vault_key_service.dart';
import 'package:truthid_mobile/services/vault_publish_service.dart';
import 'package:truthid_mobile/services/vault_repository.dart';
import 'package:truthid_mobile/services/vault_sync_service.dart';

import '../utils/l10n_test_app.dart';

class MockBlockchainService extends Mock implements BlockchainService {}

class MockLocalStorageService extends Mock implements LocalStorageService {}

class MockDeviceKeyService extends Mock implements DeviceKeyService {}

class MockVaultSyncService extends Mock implements VaultSyncService {}

class MockVaultKeyService extends Mock implements VaultKeyService {}

// Repositório mockado, não real — VaultRepository faz I/O real de arquivo
// (dart:io), que nunca resolve dentro da zona FakeAsync de um widget test
// (achado da Sessão 98, validação manual dos testes escritos na Sessão 97:
// travava pumpAndSettle indefinidamente, tanto canWriteVault() quanto
// pendingChanges() chamados incondicionalmente por VaultScreen._load()). O
// CRUD real do repositório já é coberto por vault_repository_test.dart
// (testes puros, sem widget).
class MockVaultRepository extends Mock implements VaultRepository {}

class MockVaultPublishService extends Mock implements VaultPublishService {}

void main() {
  late MockBlockchainService mockBlockchain;
  late MockLocalStorageService mockStorage;
  late MockDeviceKeyService mockKeyService;
  late MockVaultSyncService mockSyncService;
  late MockVaultKeyService mockVaultKeyService;
  late MockVaultRepository repo;

  const deviceAddress = '0x1234567890123456789012345678901234567890';

  setUpAll(() {
    registerFallbackValue(BigInt.one);
    registerFallbackValue(
        EthereumAddress.fromHex('0xabababababababababababababababababababab'));
  });

  setUp(() {
    mockBlockchain = MockBlockchainService();
    mockStorage = MockLocalStorageService();
    mockKeyService = MockDeviceKeyService();
    mockSyncService = MockVaultSyncService();
    mockVaultKeyService = MockVaultKeyService();
    repo = MockVaultRepository();

    when(() => mockKeyService.getDeviceAddress())
        .thenAnswer((_) async => deviceAddress);
    when(() => mockStorage.getPairedIdentityId()).thenAnswer((_) async => '1');
    when(() => mockStorage.savePairedIdentity(any())).thenAnswer((_) async {});
    when(() => mockStorage.clearPairedIdentity()).thenAnswer((_) async {});
    // Sem username pareado = _resolveSmartAccount nunca dispara (evita ter
    // que mockar getIdentityByUsername em todo teste que não usa o botão
    // Publicar).
    when(() => mockStorage.getPairedUsername()).thenAnswer((_) async => null);
    when(() => mockBlockchain.getDevice(deviceAddress)).thenAnswer(
      (_) async =>
          DeviceInfo(identityId: BigInt.one, revoked: false, exists: true),
    );
    when(() => repo.canWriteVault(any())).thenAnswer((_) async => false);
    when(() => repo.pendingChanges()).thenAnswer((_) async => 0);
    when(() => repo.listEntries()).thenAnswer((_) async => <VaultEntry>[]);
  });

  Widget buildScreen({VaultPublishService? publishService}) {
    return wrapForTest(
      Scaffold(
        body: VaultScreen(
          blockchainService: mockBlockchain,
          localStorageService: mockStorage,
          deviceKeyService: mockKeyService,
          vaultSyncService: mockSyncService,
          vaultKeyService: mockVaultKeyService,
          vaultRepository: repo,
          vaultPublishService: publishService,
        ),
      ),
    );
  }

  VaultEntry buildEntry(String site, {List<String> profiles = const []}) =>
      VaultEntry(
        id: 'id-$site',
        site: site,
        url: '',
        username: 'user-$site',
        password: 'supersecretpassword',
        notes: '',
        profiles: profiles,
        createdAt: DateTime.now().toUtc(),
        updatedAt: DateTime.now().toUtc(),
      );

  testWidgets('device não pareado mostra estado "not paired"', (tester) async {
    when(() => mockStorage.getPairedIdentityId())
        .thenAnswer((_) async => null);
    when(() => mockBlockchain.getDevice(deviceAddress))
        .thenAnswer((_) async => null);

    await tester.pumpWidget(buildScreen());
    await tester.pumpAndSettle();

    expect(find.text('Device not paired'), findsOneWidget);
  });

  testWidgets(
      'erro ao ler a permissão de escrita local aparece na tela em vez de '
      'parecer "sem permissão"', (tester) async {
    when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
        VaultSyncOutcome(
            status: VaultSyncStatus.synced, entries: [buildEntry('a.com')]));
    when(() => repo.canWriteVault(any()))
        .thenThrow(StateError('cache ilegível'));

    await tester.pumpWidget(buildScreen());
    await tester.pumpAndSettle();

    expect(find.textContaining("Couldn't read this device's write permission"),
        findsOneWidget);
    expect(find.textContaining('cache ilegível'), findsOneWidget);
  });

  testWidgets('leitura da permissão ok não mostra o aviso', (tester) async {
    when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
        VaultSyncOutcome(
            status: VaultSyncStatus.synced, entries: [buildEntry('a.com')]));

    await tester.pumpWidget(buildScreen());
    await tester.pumpAndSettle();

    expect(find.textContaining("Couldn't read this device's write permission"),
        findsNothing);
  });

  testWidgets('noVaultPublished mostra o texto certo', (tester) async {
    when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
        const VaultSyncOutcome(
            status: VaultSyncStatus.noVaultPublished, entries: []));

    await tester.pumpWidget(buildScreen());
    await tester.pumpAndSettle();

    expect(find.text('No vault published yet'), findsOneWidget);
  });

  testWidgets('noVaultKey mostra o texto certo e o botão de retry',
      (tester) async {
    when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
        const VaultSyncOutcome(
            status: VaultSyncStatus.noVaultKey, entries: []));

    await tester.pumpWidget(buildScreen());
    await tester.pumpAndSettle();

    expect(find.text('Vault key not available'), findsOneWidget);
    expect(find.text('Try again'), findsOneWidget);
  });

  testWidgets('retry com sucesso busca a vault key on-chain de novo e recarrega',
      (tester) async {
    when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
        const VaultSyncOutcome(
            status: VaultSyncStatus.noVaultKey, entries: []));
    when(() => mockVaultKeyService.recoverFromChainWithReason(mockBlockchain))
        .thenAnswer((_) async => VaultKeyRecovery.recovered);

    await tester.pumpWidget(buildScreen());
    await tester.pumpAndSettle();

    when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
        VaultSyncOutcome(
            status: VaultSyncStatus.synced,
            entries: [buildEntry('example.com')]));

    await tester.tap(find.text('Try again'));
    await tester.pumpAndSettle();

    verify(() => mockVaultKeyService.recoverFromChainWithReason(mockBlockchain))
        .called(1);
    expect(find.text('example.com'), findsOneWidget);
  });

  testWidgets('retry sem sucesso mostra aviso e continua no estado noVaultKey',
      (tester) async {
    when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
        const VaultSyncOutcome(
            status: VaultSyncStatus.noVaultKey, entries: []));
    when(() => mockVaultKeyService.recoverFromChainWithReason(mockBlockchain))
        .thenAnswer((_) async => VaultKeyRecovery.notDelivered);

    await tester.pumpWidget(buildScreen());
    await tester.pumpAndSettle();

    await tester.tap(find.text('Try again'));
    await tester.pumpAndSettle();

    expect(find.textContaining('Redistribute vault key'), findsWidgets);
    expect(find.text('Vault key not available'), findsOneWidget);
  });

  for (final c in [
    (VaultKeyRecovery.decryptFailed, 'could not be decrypted'),
    (VaultKeyRecovery.networkError, "Couldn't reach the network"),
  ]) {
    testWidgets('retry com ${c.$1.name} mostra a mensagem certa', (tester) async {
      when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
          const VaultSyncOutcome(
              status: VaultSyncStatus.noVaultKey, entries: []));
      when(() => mockVaultKeyService.recoverFromChainWithReason(mockBlockchain))
          .thenAnswer((_) async => c.$1);

      await tester.pumpWidget(buildScreen());
      await tester.pumpAndSettle();
      await tester.tap(find.text('Try again'));
      await tester.pumpAndSettle();

      expect(find.textContaining(c.$2), findsOneWidget);
    });
  }

  testWidgets('retry que lança não deixa o spinner preso e avisa a rede',
      (tester) async {
    when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
        const VaultSyncOutcome(
            status: VaultSyncStatus.noVaultKey, entries: []));
    when(() => mockVaultKeyService.recoverFromChainWithReason(mockBlockchain))
        .thenThrow(StateError('boom'));

    await tester.pumpWidget(buildScreen());
    await tester.pumpAndSettle();
    await tester.tap(find.text('Try again'));
    await tester.pumpAndSettle();

    expect(find.textContaining("Couldn't reach the network"), findsOneWidget);
    expect(find.text('Try again'), findsOneWidget);
  });

  testWidgets('syncFailedNoCache mostra o banner de erro', (tester) async {
    when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
        VaultSyncOutcome(
            status: VaultSyncStatus.syncFailedNoCache,
            entries: const [],
            error: 'network down'));

    await tester.pumpWidget(buildScreen());
    await tester.pumpAndSettle();

    expect(find.text('Could not load your vault'), findsOneWidget);
  });

  testWidgets(
      'syncFailedNoCache com legacyIpfsCid explica o cenário do P51 em vez '
      'do erro técnico cru — device read-only/sem cache tentando resolver '
      'um vault ainda no esquema IPFS antigo', (tester) async {
    when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
        const VaultSyncOutcome(
            status: VaultSyncStatus.syncFailedNoCache,
            entries: [],
            error: 'some IPFS gateway error',
            legacyIpfsCid: true));

    await tester.pumpWidget(buildScreen());
    await tester.pumpAndSettle();

    expect(find.text('Vault on legacy storage'), findsOneWidget);
    expect(find.text('Could not load your vault'), findsNothing);
  });

  testWidgets(
      'canWriteVault() lançando (cache local corrompido/MAC inválido) não trava a tela — '
      'achado real, Sessão 205: mostra o resultado do sync em vez de ficar carregando pra sempre',
      (tester) async {
    when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
        VaultSyncOutcome(
            status: VaultSyncStatus.synced,
            entries: [buildEntry('example.com')]));
    when(() => repo.canWriteVault(any()))
        .thenThrow(Exception('SecretBoxAuthenticationError'));
    when(() => repo.pendingChanges())
        .thenThrow(Exception('SecretBoxAuthenticationError'));

    await tester.pumpWidget(buildScreen());
    await tester.pumpAndSettle();

    expect(find.text('example.com'), findsOneWidget);
    expect(find.byType(CircularProgressIndicator), findsNothing);
  });

  testWidgets(
      'falha na migração de documento legado não vira card de permissão de escrita',
      (tester) async {
    when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
        const VaultSyncOutcome(
            status: VaultSyncStatus.syncFailedNoCache,
            entries: [],
            error: 'disk full'));
    when(() => repo.canWriteVault(any()))
        .thenThrow(const LegacyDocumentMigrationException('disk full'));
    when(() => repo.pendingChanges())
        .thenThrow(const LegacyDocumentMigrationException('disk full'));

    await tester.pumpWidget(buildScreen());
    await tester.pumpAndSettle();

    expect(find.text('Could not load your vault'), findsOneWidget);
    expect(
        find.textContaining("Couldn't read this device's write permission"),
        findsNothing);
  });

  testWidgets('synced renderiza entradas com senha sempre mascarada',
      (tester) async {
    when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
        VaultSyncOutcome(
            status: VaultSyncStatus.synced,
            entries: [buildEntry('example.com')]));

    await tester.pumpWidget(buildScreen());
    await tester.pumpAndSettle();

    expect(find.text('example.com'), findsOneWidget);
    expect(find.text('supersecretpassword'), findsNothing);
    expect(find.text('••••••••'), findsOneWidget);
  });

  testWidgets('offlineUsingCache mostra o banner informativo',
      (tester) async {
    when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
        VaultSyncOutcome(
            status: VaultSyncStatus.offlineUsingCache,
            entries: [buildEntry('example.com')],
            error: 'network down'));

    await tester.pumpWidget(buildScreen());
    await tester.pumpAndSettle();

    expect(find.textContaining('Offline'), findsOneWidget);
    expect(find.text('example.com'), findsOneWidget);
  });

  group('P169/ADR 0004 — aviso de conflito local na sincronização', () {
    const warning =
        'A newer vault publication was not applied because this device has '
        'local changes. Your local changes were kept.';
    const publishHint =
        'Publishing your local changes will replace the newer publication, '
        'including any entries, profiles, or permissions changed in it.';

    List<VaultEntry> manyEntries() =>
        [for (var i = 0; i < 20; i++) buildEntry('site$i.com')];

    late MockVaultPublishService publishService;
    late EthereumAddress smartAccount;
    setUp(() {
      publishService = MockVaultPublishService();
      smartAccount = EthereumAddress.fromHex(
          '0xabababababababababababababababababababab');
      when(() => mockStorage.getPairedUsername())
          .thenAnswer((_) async => 'alice');
      when(() => mockBlockchain.getIdentityByUsername('alice')).thenAnswer(
          (_) async =>
              IdentityInfo(id: BigInt.from(7), controller: smartAccount));
      when(() => mockBlockchain.getVault(BigInt.from(7)))
          .thenThrow(Exception('sem rede'));
    });

    testWidgets('localConflict mostra o aviso e a lista local preservada',
        (tester) async {
      when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
          VaultSyncOutcome(
              status: VaultSyncStatus.synced,
              entries: [buildEntry('local.com')],
              localConflict: true));
      when(() => repo.canWriteVault(any())).thenAnswer((_) async => true);
      when(() => repo.pendingChanges()).thenAnswer((_) async => 1);

      await tester.pumpWidget(buildScreen());
      await tester.pumpAndSettle();

      expect(find.text(warning), findsOneWidget);
      expect(find.text(publishHint), findsOneWidget);
      expect(find.text('local.com'), findsOneWidget);
    });

    testWidgets('sem localConflict o aviso não aparece', (tester) async {
      when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
          VaultSyncOutcome(
              status: VaultSyncStatus.synced,
              entries: [buildEntry('local.com')]));
      when(() => repo.canWriteVault(any())).thenAnswer((_) async => true);

      await tester.pumpWidget(buildScreen());
      await tester.pumpAndSettle();

      expect(find.text(warning), findsNothing);
      expect(find.text(publishHint), findsNothing);
    });

    testWidgets('com o histórico cheio o aviso não promete publicar',
        (tester) async {
      when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
          VaultSyncOutcome(
              status: VaultSyncStatus.synced,
              entries: [buildEntry('local.com')],
              vaultVersion: 1000,
              localConflict: true));
      when(() => repo.canWriteVault(any())).thenAnswer((_) async => true);
      when(() => repo.pendingChanges()).thenAnswer((_) async => 1);

      await tester.pumpWidget(buildScreen());
      await tester.pumpAndSettle();

      expect(find.text(warning), findsOneWidget);
      expect(find.text(publishHint), findsNothing);
      expect(find.textContaining('Publication limit reached'), findsOneWidget);
    });

    testWidgets('publicar com conflito local faz o aviso sumir', (tester) async {
      when(() => publishService.publish(any(),
              identityId: any(named: 'identityId')))
          .thenAnswer((_) async => const VaultPublishResult(
              cid: 'ar://published', contentHash: '0xhash'));
      when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
          VaultSyncOutcome(
              status: VaultSyncStatus.synced,
              entries: [buildEntry('local.com')],
              localConflict: true));
      when(() => repo.canWriteVault(any())).thenAnswer((_) async => true);
      when(() => repo.pendingChanges()).thenAnswer((_) async => 1);

      await tester.pumpWidget(buildScreen(publishService: publishService));
      await tester.pumpAndSettle();
      expect(find.text(warning), findsOneWidget);
      expect(find.text(publishHint), findsOneWidget);

      final publishButton = find.widgetWithText(ElevatedButton, 'Publish');
      await tester.ensureVisible(publishButton);
      await tester.tap(publishButton);
      await tester.pumpAndSettle();
      await tester.pump(const Duration(seconds: 3));
      await tester.pumpAndSettle();

      expect(find.text(warning), findsNothing);
      expect(find.text(publishHint), findsNothing);
    });

    testWidgets('publicação que falha mantém o aviso e mostra o erro',
        (tester) async {
      when(() => publishService.publish(any(),
              identityId: any(named: 'identityId')))
          .thenThrow(Exception('network down'));
      when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
          VaultSyncOutcome(
              status: VaultSyncStatus.synced,
              entries: [buildEntry('local.com')],
              localConflict: true));
      when(() => repo.canWriteVault(any())).thenAnswer((_) async => true);
      when(() => repo.pendingChanges()).thenAnswer((_) async => 1);

      await tester.pumpWidget(buildScreen(publishService: publishService));
      await tester.pumpAndSettle();

      final publishButton = find.widgetWithText(ElevatedButton, 'Publish');
      await tester.ensureVisible(publishButton);
      await tester.tap(publishButton);
      await tester.pumpAndSettle();

      expect(find.text(warning), findsOneWidget);
      expect(find.text(publishHint), findsOneWidget);
      expect(find.textContaining('network down'), findsOneWidget);
    });

    testWidgets(
        'recarregar com pendência mantém o aviso (mesmo sem localConflict no '
        'outcome); sem pendência ele some', (tester) async {
      var pending = 1;
      when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
          VaultSyncOutcome(
              status: VaultSyncStatus.synced,
              entries: manyEntries(),
              localConflict: true));
      when(() => repo.canWriteVault(any())).thenAnswer((_) async => true);
      when(() => repo.pendingChanges()).thenAnswer((_) async => pending);

      await tester.pumpWidget(buildScreen());
      await tester.pumpAndSettle();
      expect(find.text(warning), findsOneWidget);

      // Próximo sync sem localConflict (ex.: novas edições locais empataram
      // os contadores), mas ainda há pendência: o aviso fica.
      when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
          VaultSyncOutcome(
              status: VaultSyncStatus.synced, entries: manyEntries()));
      await tester.fling(find.byType(ListView), const Offset(0, 400), 1000);
      await tester.pumpAndSettle();
      expect(find.text(warning), findsOneWidget);

      pending = 0;
      await tester.fling(find.byType(ListView), const Offset(0, 400), 1000);
      await tester.pumpAndSettle();
      expect(find.text(warning), findsNothing);

      // Nova pendência local depois disso, sem novo localConflict no sync:
      // o flag limpo não pode "zumbir" de volta.
      pending = 1;
      await tester.fling(find.byType(ListView), const Offset(0, 400), 1000);
      await tester.pumpAndSettle();
      expect(find.text(warning), findsNothing);
    });

    testWidgets(
        'falha ao ler permissão/pendência não apaga o aviso: ele volta quando '
        'a leitura se recupera', (tester) async {
      var pending = 1;
      var throwRead = false;
      when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
          VaultSyncOutcome(
              status: VaultSyncStatus.synced,
              entries: manyEntries(),
              localConflict: true));
      when(() => repo.canWriteVault(any())).thenAnswer((_) async => true);
      when(() => repo.pendingChanges()).thenAnswer((_) async {
        if (throwRead) throw StateError('cache ilegível');
        return pending;
      });

      await tester.pumpWidget(buildScreen());
      await tester.pumpAndSettle();
      expect(find.text(warning), findsOneWidget);

      // Leitura falha num reload: o banner some (pendência desconhecida),
      // mas o estado de conflito não é esquecido.
      throwRead = true;
      when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
          VaultSyncOutcome(
              status: VaultSyncStatus.synced, entries: manyEntries()));
      await tester.fling(find.byType(ListView), const Offset(0, 400), 1000);
      await tester.pumpAndSettle();
      expect(find.text(warning), findsNothing);

      // Leitura se recupera com pendência > 0 e sem localConflict no outcome
      // (contadores empataram): o aviso volta.
      throwRead = false;
      await tester.fling(find.byType(ListView), const Offset(0, 400), 1000);
      await tester.pumpAndSettle();
      expect(find.text(warning), findsOneWidget);
    });

    testWidgets('reler o disco sem pendência tira o aviso', (tester) async {
      var pending = 1;
      when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
          VaultSyncOutcome(
              status: VaultSyncStatus.synced,
              entries: [buildEntry('local.com')],
              localConflict: true));
      when(() => repo.canWriteVault(any())).thenAnswer((_) async => true);
      when(() => repo.pendingChanges()).thenAnswer((_) async => pending);
      when(() => repo.listEntries())
          .thenAnswer((_) async => [buildEntry('local.com')]);

      await tester.pumpWidget(buildScreen());
      await tester.pumpAndSettle();
      expect(find.text(warning), findsOneWidget);

      pending = 0;
      await tester.tap(find.text('local.com'));
      await tester.pumpAndSettle();
      await tester.pageBack();
      await tester.pumpAndSettle();

      expect(find.text(warning), findsNothing);

      // Nova pendência sem novo localConflict: o flag limpo não volta.
      pending = 1;
      await tester.tap(find.text('local.com'));
      await tester.pumpAndSettle();
      await tester.pageBack();
      await tester.pumpAndSettle();
      expect(find.text(warning), findsNothing);
    });

    testWidgets('favoritar até ficar sem pendência tira o aviso',
        (tester) async {
      var pending = 1;
      when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
          VaultSyncOutcome(
              status: VaultSyncStatus.synced,
              entries: [buildEntry('local.com')],
              localConflict: true));
      when(() => repo.canWriteVault(any())).thenAnswer((_) async => true);
      when(() => repo.pendingChanges()).thenAnswer((_) async => pending);
      when(() => repo.setFavorite(any(), any())).thenAnswer((_) async {});

      await tester.pumpWidget(buildScreen());
      await tester.pumpAndSettle();
      expect(find.text(warning), findsOneWidget);

      pending = 0;
      await tester.tap(find.byIcon(Icons.star_border));
      await tester.pumpAndSettle();

      expect(find.text(warning), findsNothing);

      // Nova pendência ao desfavoritar: o flag limpo não volta.
      pending = 1;
      await tester.tap(find.byIcon(Icons.star));
      await tester.pumpAndSettle();
      expect(find.text(warning), findsNothing);
    });

    testWidgets(
        'sem permissão de escrita o aviso base aparece, mas não a frase de '
        'publicar', (tester) async {
      when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
          VaultSyncOutcome(
              status: VaultSyncStatus.synced,
              entries: [buildEntry('local.com')],
              localConflict: true));
      when(() => repo.canWriteVault(any())).thenAnswer((_) async => false);
      when(() => repo.pendingChanges()).thenAnswer((_) async => 1);

      await tester.pumpWidget(buildScreen());
      await tester.pumpAndSettle();

      expect(find.text(warning), findsOneWidget);
      expect(find.text(publishHint), findsNothing);
    });

    testWidgets('localConflict com pendência zero não mostra o aviso',
        (tester) async {
      when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
          VaultSyncOutcome(
              status: VaultSyncStatus.synced,
              entries: [buildEntry('local.com')],
              localConflict: true));
      when(() => repo.canWriteVault(any())).thenAnswer((_) async => true);
      when(() => repo.pendingChanges()).thenAnswer((_) async => 0);

      await tester.pumpWidget(buildScreen());
      await tester.pumpAndSettle();

      expect(find.text(warning), findsNothing);
      expect(find.text(publishHint), findsNothing);
    });
  });

  testWidgets('busca filtra por site/username/perfil', (tester) async {
    when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
        VaultSyncOutcome(status: VaultSyncStatus.synced, entries: [
          buildEntry('github.com', profiles: ['Trabalho']),
          buildEntry('netflix.com', profiles: ['Casa']),
        ]));

    await tester.pumpWidget(buildScreen());
    await tester.pumpAndSettle();

    expect(find.text('github.com'), findsOneWidget);
    expect(find.text('netflix.com'), findsOneWidget);

    await tester.enterText(find.byType(TextField), 'trabalho');
    await tester.pumpAndSettle();

    expect(find.text('github.com'), findsOneWidget);
    expect(find.text('netflix.com'), findsNothing);
  });

  testWidgets('tap na entrada navega pro detail', (tester) async {
    when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
        VaultSyncOutcome(
            status: VaultSyncStatus.synced,
            entries: [buildEntry('example.com')]));
    when(() => repo.listEntries())
        .thenAnswer((_) async => [buildEntry('example.com')]);

    await tester.pumpWidget(buildScreen());
    await tester.pumpAndSettle();

    await tester.tap(find.text('example.com'));
    await tester.pumpAndSettle();

    expect(find.byType(VaultEntryDetailScreen), findsOneWidget);
  });

  group('P167 — a lista não guarda uma cópia velha', () {
    void syncReturns(VaultEntry entry) {
      when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
          VaultSyncOutcome(
              status: VaultSyncStatus.synced, entries: [entry]));
    }

    VaultEntry openedDetail(WidgetTester tester) => tester
        .widget<VaultEntryDetailScreen>(find.byType(VaultEntryDetailScreen))
        .entry;

    testWidgets('voltar do detalhe relê o cofre local', (tester) async {
      syncReturns(buildEntry('example.com'));
      // 1ª leitura ao abrir, 2ª ao voltar.
      final reads = [
        [buildEntry('example.com')],
        [buildEntry('mudou.example')],
      ];
      when(() => repo.listEntries()).thenAnswer((_) async => reads.removeAt(0));

      await tester.pumpWidget(buildScreen());
      await tester.pumpAndSettle();
      await tester.tap(find.text('example.com'));
      await tester.pumpAndSettle();
      await tester.pageBack();
      await tester.pumpAndSettle();

      expect(find.text('mudou.example'), findsOneWidget);
      expect(find.text('example.com'), findsNothing);
      verify(() => mockSyncService.sync(any())).called(1);
    });

    testWidgets('se a releitura falhar, carrega tudo de novo', (tester) async {
      syncReturns(buildEntry('example.com'));
      when(() => repo.listEntries()).thenThrow(Exception('falhou'));

      await tester.pumpWidget(buildScreen());
      await tester.pumpAndSettle();
      await tester.tap(find.text('example.com'));
      await tester.pumpAndSettle();
      await tester.pageBack();
      await tester.pumpAndSettle();

      verify(() => mockSyncService.sync(any())).called(2);
    });

    // Publicar grava o ponteiro do documento sem mudar a data: a lista tem de
    // ler de novo, senão salvar a cópia antiga apaga o ponteiro.
    testWidgets('depois de publicar a lista relê o cofre local', (tester) async {
      final publishService = MockVaultPublishService();
      final smartAccount = EthereumAddress.fromHex(
          '0xabababababababababababababababababababab');
      when(() => publishService.publish(any(),
              identityId: any(named: 'identityId')))
          .thenAnswer((_) async => const VaultPublishResult(
              cid: 'ar://published', contentHash: '0xhash'));
      when(() => mockStorage.getPairedUsername())
          .thenAnswer((_) async => 'alice');
      when(() => mockBlockchain.getIdentityByUsername('alice')).thenAnswer(
          (_) async =>
              IdentityInfo(id: BigInt.from(7), controller: smartAccount));
      when(() => mockBlockchain.getVault(BigInt.from(7)))
          .thenThrow(Exception('sem rede'));
      syncReturns(buildEntry('example.com'));
      when(() => repo.canWriteVault(any())).thenAnswer((_) async => true);
      when(() => repo.pendingChanges()).thenAnswer((_) async => 1);
      when(() => repo.listEntries())
          .thenAnswer((_) async => [buildEntry('relida.example')]);

      await tester.pumpWidget(buildScreen(publishService: publishService));
      await tester.pumpAndSettle();
      final publishButton = find.widgetWithText(ElevatedButton, 'Publish');
      await tester.ensureVisible(publishButton);
      await tester.tap(publishButton);
      await tester.pumpAndSettle();
      await tester.pump(const Duration(seconds: 3));
      await tester.pumpAndSettle();

      expect(find.text('relida.example'), findsOneWidget);
      expect(find.text('example.com'), findsNothing);
    });

    // A lista pode estar velha (aprovação da extensão, backup restaurado): o
    // detalhe abre o que está no disco.
    testWidgets('abrir uma entrada relê o disco antes', (tester) async {
      syncReturns(buildEntry('example.com'));
      final onDisk =
          buildEntry('example.com').copyWith(password: 'senha-nova');
      when(() => repo.listEntries()).thenAnswer((_) async => [onDisk]);

      await tester.pumpWidget(buildScreen());
      await tester.pumpAndSettle();
      await tester.tap(find.text('example.com'));
      await tester.pumpAndSettle();

      expect(openedDetail(tester).password, 'senha-nova');
    });

    testWidgets('entrada que sumiu do disco não abre e sai da lista',
        (tester) async {
      syncReturns(buildEntry('example.com'));

      await tester.pumpWidget(buildScreen());
      await tester.pumpAndSettle();
      await tester.tap(find.text('example.com'));
      await tester.pumpAndSettle();

      expect(find.byType(VaultEntryDetailScreen), findsNothing);
      expect(find.text('example.com'), findsNothing);
    });

    testWidgets('dois toques seguidos abrem um detalhe só', (tester) async {
      syncReturns(buildEntry('example.com'));
      // A releitura fica presa até os dois toques terem chegado.
      final read = Completer<List<VaultEntry>>();
      when(() => repo.listEntries()).thenAnswer((_) => read.future);

      await tester.pumpWidget(buildScreen());
      await tester.pumpAndSettle();
      await tester.tap(find.text('example.com'));
      await tester.tap(find.text('example.com'));
      read.complete([buildEntry('example.com')]);
      await tester.pumpAndSettle();

      expect(find.byType(VaultEntryDetailScreen, skipOffstage: false),
          findsOneWidget);
    });

    testWidgets('depois de voltar dá para abrir de novo', (tester) async {
      syncReturns(buildEntry('example.com'));
      when(() => repo.listEntries())
          .thenAnswer((_) async => [buildEntry('example.com')]);

      await tester.pumpWidget(buildScreen());
      await tester.pumpAndSettle();
      for (var i = 0; i < 2; i++) {
        await tester.tap(find.text('example.com'));
        await tester.pumpAndSettle();
        expect(find.byType(VaultEntryDetailScreen), findsOneWidget);
        await tester.pageBack();
        await tester.pumpAndSettle();
      }
    });

    testWidgets('favoritar não muda a data da cópia em memória',
        (tester) async {
      final entry = buildEntry('example.com');
      syncReturns(entry);
      // Só com a releitura falhando é que a cópia em memória é aberta.
      when(() => repo.listEntries()).thenThrow(Exception('falhou'));
      when(() => repo.canWriteVault(any())).thenAnswer((_) async => true);
      when(() => repo.setFavorite(any(), any())).thenAnswer((_) async {});

      await tester.pumpWidget(buildScreen());
      await tester.pumpAndSettle();
      await tester.tap(find.byIcon(Icons.star_border));
      await tester.pumpAndSettle();
      await tester.tap(find.text('example.com'));
      await tester.pumpAndSettle();

      expect(openedDetail(tester).favorite, isTrue);
      expect(openedDetail(tester).updatedAt, entry.updatedAt);
    });
  });

  group('P92 — aviso e trava do histórico do VaultRegistry', () {
    setUp(() {
      when(() => repo.canWriteVault(any())).thenAnswer((_) async => true);
      when(() => repo.pendingChanges()).thenAnswer((_) async => 1);
    });

    testWidgets('versão 899 não mostra aviso e deixa publicar', (tester) async {
      when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
          VaultSyncOutcome(
            status: VaultSyncStatus.synced,
            entries: [buildEntry('example.com')],
            vaultVersion: 899,
          ));

      await tester.pumpWidget(buildScreen());
      await tester.pumpAndSettle();

      expect(find.textContaining('Almost at the publication limit'),
          findsNothing);
      final publishButton = tester.widget<ElevatedButton>(
          find.widgetWithText(ElevatedButton, 'Publish'));
      expect(publishButton.onPressed, isNotNull);
    });

    testWidgets(
        'versão 900 mostra o aviso com 100 publicações restantes e ainda '
        'deixa publicar', (tester) async {
      when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
          VaultSyncOutcome(
            status: VaultSyncStatus.synced,
            entries: [buildEntry('example.com')],
            vaultVersion: 900,
          ));

      await tester.pumpWidget(buildScreen());
      await tester.pumpAndSettle();

      expect(find.textContaining('Publications left: 100 of 1000'),
          findsOneWidget);
      final publishButton = tester.widget<ElevatedButton>(
          find.widgetWithText(ElevatedButton, 'Publish'));
      expect(publishButton.onPressed, isNotNull);
    });

    testWidgets(
        'versão 1000 mostra o limite atingido e desabilita Publish e '
        'Migrate to Arweave', (tester) async {
      when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
          VaultSyncOutcome(
            status: VaultSyncStatus.synced,
            entries: [buildEntry('example.com')],
            vaultVersion: 1000,
            legacyIpfsCid: true,
          ));

      await tester.pumpWidget(buildScreen());
      await tester.pumpAndSettle();

      expect(
        find.textContaining(
            'Publication limit reached (1000 of 1000). Publishing is disabled.'),
        findsOneWidget,
      );
      final publishButton = tester.widget<ElevatedButton>(
          find.widgetWithText(ElevatedButton, 'Publish'));
      expect(publishButton.onPressed, isNull);
      final migrateButton = tester.widget<ElevatedButton>(
          find.widgetWithText(ElevatedButton, 'Migrate to Arweave'));
      expect(migrateButton.onPressed, isNull);
    });

    testWidgets(
        'publicar a partir de 900 usa o identityId resolvido, relê a versão '
        'on-chain (1000 — não o +1 otimista) e desabilita no teto',
        (tester) async {
      final mockPublishService = MockVaultPublishService();
      final smartAccount = EthereumAddress.fromHex(
          '0xabababababababababababababababababababab');
      when(() => mockPublishService.publish(
            any(),
            identityId: any(named: 'identityId'),
          )).thenAnswer((_) async => const VaultPublishResult(
            cid: 'ar://published',
            contentHash: '0xhash',
          ));
      when(() => mockStorage.getPairedUsername())
          .thenAnswer((_) async => 'alice');
      when(() => mockBlockchain.getIdentityByUsername('alice'))
          .thenAnswer((_) async =>
              IdentityInfo(id: BigInt.from(7), controller: smartAccount));
      when(() => mockBlockchain.getVault(BigInt.from(7))).thenAnswer(
        (_) async => VaultRef(
          cid: 'ar://cid',
          contentHashHex: '0x${'00' * 32}',
          updatedAt: DateTime.fromMillisecondsSinceEpoch(0),
          version: 1000,
        ),
      );
      when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
          VaultSyncOutcome(
            status: VaultSyncStatus.synced,
            entries: [buildEntry('example.com')],
            vaultVersion: 900,
            legacyIpfsCid: true,
          ));

      await tester.pumpWidget(buildScreen(publishService: mockPublishService));
      await tester.pumpAndSettle();

      final publishButton = find.widgetWithText(ElevatedButton, 'Publish');
      await tester.ensureVisible(publishButton);
      await tester.tap(publishButton);
      await tester.pumpAndSettle();
      await tester.pump(const Duration(seconds: 3));
      await tester.pumpAndSettle();

      verify(() => mockPublishService.publish(
            smartAccount,
            identityId: BigInt.from(7),
          )).called(1);
      verify(() => mockBlockchain.getVault(BigInt.from(7))).called(1);
      expect(
        find.textContaining(
            'Publication limit reached (1000 of 1000). Publishing is disabled.'),
        findsOneWidget,
      );
      expect(
        tester.widget<ElevatedButton>(publishButton).onPressed,
        isNull,
      );
    });

    testWidgets(
        'se a releitura on-chain falhar depois de publicar, usa o fallback '
        '+1 (999 -> 1000) e desabilita no teto', (tester) async {
      final mockPublishService = MockVaultPublishService();
      final smartAccount = EthereumAddress.fromHex(
          '0xabababababababababababababababababababab');
      when(() => mockPublishService.publish(
            any(),
            identityId: any(named: 'identityId'),
          )).thenAnswer((_) async => const VaultPublishResult(
            cid: 'ar://published',
            contentHash: '0xhash',
          ));
      when(() => mockStorage.getPairedUsername())
          .thenAnswer((_) async => 'alice');
      when(() => mockBlockchain.getIdentityByUsername('alice'))
          .thenAnswer((_) async =>
              IdentityInfo(id: BigInt.from(7), controller: smartAccount));
      when(() => mockBlockchain.getVault(BigInt.from(7)))
          .thenThrow(Exception('RPC caiu depois do updateVault'));
      when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
          VaultSyncOutcome(
            status: VaultSyncStatus.synced,
            entries: [buildEntry('example.com')],
            vaultVersion: 999,
          ));

      await tester.pumpWidget(buildScreen(publishService: mockPublishService));
      await tester.pumpAndSettle();

      final publishButton = find.widgetWithText(ElevatedButton, 'Publish');
      await tester.ensureVisible(publishButton);
      await tester.tap(publishButton);
      await tester.pumpAndSettle();
      await tester.pump(const Duration(seconds: 3));
      await tester.pumpAndSettle();

      verify(() => mockBlockchain.getVault(BigInt.from(7))).called(1);
      expect(
        find.textContaining(
            'Publication limit reached (1000 of 1000). Publishing is disabled.'),
        findsOneWidget,
      );
      expect(
        tester.widget<ElevatedButton>(publishButton).onPressed,
        isNull,
      );
    });

    testWidgets(
        'VaultHistoryFullError ao publicar mostra o texto localizado e '
        'alinha a tela ao estado de limite atingido', (tester) async {
      final mockPublishService = MockVaultPublishService();
      final smartAccount = EthereumAddress.fromHex(
          '0xabababababababababababababababababababab');
      when(() => mockPublishService.publish(
            any(),
            identityId: any(named: 'identityId'),
          )).thenAnswer((_) async => throw const VaultHistoryFullError());
      when(() => mockStorage.getPairedUsername())
          .thenAnswer((_) async => 'alice');
      when(() => mockBlockchain.getIdentityByUsername('alice'))
          .thenAnswer((_) async =>
              IdentityInfo(id: BigInt.from(7), controller: smartAccount));
      when(() => mockSyncService.sync(any())).thenAnswer((_) async =>
          VaultSyncOutcome(
            status: VaultSyncStatus.synced,
            entries: [buildEntry('example.com')],
            vaultVersion: 899,
            legacyIpfsCid: true,
          ));

      await tester.pumpWidget(buildScreen(publishService: mockPublishService));
      await tester.pumpAndSettle();

      final publishButton = find.widgetWithText(ElevatedButton, 'Publish');
      await tester.ensureVisible(publishButton);
      await tester.tap(publishButton);
      await tester.pumpAndSettle();

      verify(() => mockPublishService.publish(
            smartAccount,
            identityId: BigInt.from(7),
          )).called(1);
      expect(
        find.textContaining(
            'This vault reached the limit of 1000 on-chain publications'),
        findsOneWidget,
      );
      expect(
        find.textContaining(
            'Publication limit reached (1000 of 1000). Publishing is disabled.'),
        findsOneWidget,
      );
      expect(
        tester.widget<ElevatedButton>(publishButton).onPressed,
        isNull,
      );
      expect(
        find.textContaining('Instance of'),
        findsNothing,
      );
    });
  });
}
