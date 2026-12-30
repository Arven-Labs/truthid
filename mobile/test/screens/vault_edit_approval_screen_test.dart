import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mocktail/mocktail.dart';
import 'package:web3dart/web3dart.dart' show EthereumAddress;

import 'package:truthid_mobile/screens/vault_edit_approval_screen.dart';
import 'package:truthid_mobile/services/blockchain_service.dart';
import 'package:truthid_mobile/services/local_storage_service.dart';
import 'package:truthid_mobile/services/remote_signer_lan_server.dart';
import 'package:truthid_mobile/services/vault_edit_content_cipher_service.dart';
import 'package:truthid_mobile/services/vault_edit_dead_drop_polling_service.dart';
import 'package:truthid_mobile/services/vault_publish_service.dart';
import 'package:truthid_mobile/services/vault_repository.dart';

import '../utils/l10n_test_app.dart';

class MockRemoteSignerLanServer extends Mock
    implements RemoteSignerLanServer {}

class MockVaultEditDeadDropPollingService extends Mock
    implements VaultEditDeadDropPollingService {}

class MockVaultRepository extends Mock implements VaultRepository {}

class MockLocalStorageService extends Mock implements LocalStorageService {}

class MockBlockchainService extends Mock implements BlockchainService {}

class MockVaultPublishService extends Mock implements VaultPublishService {}

/// Dublê do `updateEntry` do `VaultRepository` para esta tela: reproduz o
/// predicado de conflito por `expectedUpdatedAt` (comparação em segundos) e
/// avança o `updatedAt` a cada gravação; não modela `validate()`, id
/// inexistente nem o relógio real de `laterThanSecs`. `beforeUpdate` simula
/// outro escritor entre a leitura e a gravação.
class _ConcurrentEditVaultRepository extends Fake implements VaultRepository {
  _ConcurrentEditVaultRepository(List<VaultEntry> entries)
      : _entries = {for (final entry in entries) entry.id: entry};

  final Map<String, VaultEntry> _entries;
  void Function(_ConcurrentEditVaultRepository repository, String entryId)?
      beforeUpdate;
  final List<({String id, DateTime? expectedUpdatedAt})> updates = [];
  int listEntriesCalls = 0;
  int? failListEntriesOnCall;

  @override
  Future<List<VaultEntry>> listEntries() async {
    listEntriesCalls++;
    if (listEntriesCalls == failListEntriesOnCall) {
      throw Exception('vault busy');
    }
    return _entries.values.toList();
  }

  @override
  Future<VaultEntry> updateEntry(
    VaultEntry entry, {
    DateTime? expectedUpdatedAt,
  }) async {
    updates.add((id: entry.id, expectedUpdatedAt: expectedUpdatedAt));
    beforeUpdate?.call(this, entry.id);
    final current = _entries[entry.id]!;
    int seconds(DateTime date) => date.millisecondsSinceEpoch ~/ 1000;
    if (expectedUpdatedAt != null &&
        seconds(current.updatedAt) != seconds(expectedUpdatedAt)) {
      throw VaultEntryChangedException();
    }
    final saved = entry.copyWith(
      updatedAt: current.updatedAt.add(const Duration(seconds: 1)),
    );
    _entries[entry.id] = saved;
    return saved;
  }

  void overwrite(VaultEntry entry) {
    _entries[entry.id] = entry;
  }

  void remove(String id) {
    _entries.remove(id);
  }

  VaultEntry entry(String id) => _entries[id]!;
}

void main() {
  late MockRemoteSignerLanServer mockLanServer;
  late MockVaultEditDeadDropPollingService mockDeadDropPollingService;
  late MockVaultRepository mockRepository;
  late MockLocalStorageService mockStorage;
  late MockBlockchainService mockBlockchain;
  late MockVaultPublishService mockPublishService;

  final farFuture = DateTime.now().add(const Duration(minutes: 3));
  final validEphemeralPubKey = '0x02${'ab' * 32}';
  final smartAccountAddress = EthereumAddress.fromHex(
      '0xabababababababababababababababababababab');
  // sessionId de teste, formato do QR real (hex, 16 bytes) —
  // deriveVaultEditContentKey faz hexToBytes sobre isso.
  const testSessionId = '000102030405060708090a0b0c0d0e0f';

  Map<String, dynamic> validPayload({
    String sessionId = testSessionId,
    String? ephemeralPubKey,
    DateTime? expiresAt,
    int v = 1,
    String appName = 'TruthID Extension',
  }) =>
      {
        'action': 'truthid-vault-edit',
        'v': v,
        'sessionId': sessionId,
        'ephemeralPubKey': ephemeralPubKey ?? validEphemeralPubKey,
        'expiresAt': (expiresAt ?? farFuture).millisecondsSinceEpoch,
        'appName': appName,
      };

  Future<Uint8List> encryptProposal(Object? proposal) async {
    final key = deriveVaultEditContentKey(testSessionId);
    final plaintext = Uint8List.fromList(utf8.encode(jsonEncode(proposal)));
    return encryptVaultEditContent(plaintext, key);
  }

  setUpAll(() {
    registerFallbackValue(Uint8List(0));
    registerFallbackValue(DateTime.now());
    registerFallbackValue(smartAccountAddress);
    registerFallbackValue(BigInt.one);
    registerFallbackValue(VaultEntry(
      id: 'fallback-id',
      site: 'fallback.example',
      url: '',
      username: 'fallback',
      password: 'fallback',
      notes: '',
      createdAt: DateTime.now().toUtc(),
      updatedAt: DateTime.now().toUtc(),
    ));
  });

  setUp(() {
    mockLanServer = MockRemoteSignerLanServer();
    mockDeadDropPollingService = MockVaultEditDeadDropPollingService();
    mockRepository = MockVaultRepository();
    mockStorage = MockLocalStorageService();
    mockBlockchain = MockBlockchainService();
    mockPublishService = MockVaultPublishService();

    // `dispose()` (achado #7) chama `_lanServer.stop()` incondicionalmente
    // em toda desmontagem da tela — inclusive a que o próprio binding de
    // teste faz entre um `testWidgets` e o outro. Precisa de stub global
    // (não só nos testes que checam o comportamento de dispose de propósito),
    // senão qualquer teste quebra com "Null is not a subtype of Future<void>"
    // (mocktail: método sem stub configurado devolve null por padrão).
    when(() => mockLanServer.stop()).thenAnswer((_) async {});

    // Por padrão o dead-drop nunca acha nada (resolve `null` de cara) — os
    // testes que exercitam a fase 1 (recebimento) continuam controlando o
    // resultado via `mockLanServer`, como já faziam antes deste canal
    // existir. Precisa resolver (não travar pra sempre) pro cenário de
    // timeout continuar funcionando: `_receiveViaAnyChannel` só decide
    // "nada chegou" quando os DOIS canais dizem `null`.
    when(() => mockDeadDropPollingService.pollUntil(any(), any(), isCancelled: any(named: 'isCancelled')))
        .thenAnswer((_) async => null);

    when(() => mockStorage.getPairedIdentityId())
        .thenAnswer((_) async => '1');
    when(() => mockStorage.getPairedUsername())
        .thenAnswer((_) async => 'alice');
    when(() => mockBlockchain.getIdentityByUsername('alice')).thenAnswer(
      (_) async =>
          IdentityInfo(id: BigInt.one, controller: smartAccountAddress),
    );
    when(() => mockRepository.addEntry(
          site: any(named: 'site'),
          url: any(named: 'url'),
          username: any(named: 'username'),
          password: any(named: 'password'),
          notes: any(named: 'notes'),
          passkey: any(named: 'passkey'),
        )).thenAnswer((_) async => VaultEntry(
          id: 'new-id',
          site: 'example.com',
          url: '',
          username: 'alice',
          password: 'hunter2',
          notes: '',
          createdAt: DateTime.now().toUtc(),
          updatedAt: DateTime.now().toUtc(),
        ));
    when(() => mockPublishService.publish(
          any(),
          identityId: any(named: 'identityId'),
        )).thenAnswer(
      (_) async => const VaultPublishResult(
        cid: 'bafy123',
        contentHash: '0xhash',
      ),
    );
    // Uma nova tentativa confere se o que já gravou continua no cofre: a
    // entrada criada pelo `addEntry` acima está lá.
    when(() => mockRepository.listEntries()).thenAnswer((_) async => [
          VaultEntry(
            id: 'new-id',
            site: 'example.com',
            url: '',
            username: 'alice',
            password: 'hunter2',
            notes: '',
            createdAt: DateTime.utc(2026, 1, 1),
            updatedAt: DateTime.utc(2026, 1, 1),
          ),
        ]);
    when(() => mockBlockchain.getVault(any())).thenAnswer(
      (_) async => VaultRef(
        cid: 'ar://cid',
        contentHashHex: '0x${'00' * 32}',
        updatedAt: DateTime.fromMillisecondsSinceEpoch(0),
        version: 0,
      ),
    );
  });

  Widget buildScreen(Map<String, dynamic> payload,
      {VaultRepository? repository}) {
    return wrapForTest(
      Navigator(
        onGenerateRoute: (settings) => MaterialPageRoute(
          builder: (context) => Scaffold(
            body: Center(
              child: ElevatedButton(
                child: const Text('Home'),
                onPressed: () => Navigator.of(context).push(
                  MaterialPageRoute(
                    builder: (_) => VaultEditApprovalScreen(
                      payload: payload,
                      lanServer: mockLanServer,
                      deadDropPollingService: mockDeadDropPollingService,
                      repository: repository ?? mockRepository,
                      localStorageService: mockStorage,
                      blockchainService: mockBlockchain,
                      publishService: mockPublishService,
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  Future<void> pumpAndOpen(WidgetTester tester, Map<String, dynamic> payload,
      {VaultRepository? repository}) async {
    await tester.pumpWidget(buildScreen(payload, repository: repository));
    await tester.tap(find.text('Home'));
    await tester.pumpAndSettle();
  }

  group('validação do schema v1 do QR', () {
    testWidgets('sessionId com tipo errado mostra erro de ausente',
        (tester) async {
      final payload = validPayload()..['sessionId'] = 123;
      await pumpAndOpen(tester, payload);
      expect(find.text('Invalid QR: missing sessionId.'), findsOneWidget);
    });

    testWidgets('ephemeralPubKey com tipo errado mostra erro de ausente',
        (tester) async {
      final payload = validPayload()..['ephemeralPubKey'] = 123;
      await pumpAndOpen(tester, payload);
      expect(
        find.text('Invalid QR: missing ephemeralPubKey.'),
        findsOneWidget,
      );
    });

    testWidgets('appName com tipo errado mostra erro de ausente',
        (tester) async {
      final payload = validPayload()..['appName'] = 123;
      await pumpAndOpen(tester, payload);
      expect(find.text('Invalid QR: missing appName.'), findsOneWidget);
    });

    testWidgets('payload sem sessionId mostra erro', (tester) async {
      await pumpAndOpen(tester, validPayload(sessionId: ''));
      expect(find.text('Invalid QR: missing sessionId.'), findsOneWidget);
      expect(find.text('Approve'), findsNothing);
    });

    for (final badSessionId in [
      'zzzzzzzzzzzzzzzzzzzzzzzzzzzzzzzz',
      '000102030405060708090a0b0c0d0e0',
      '000102030405060708090a0b0c0d0e',
      '000102030405060708090a0b0c0d0e0f00',
      '0x000102030405060708090a0b0c0d0e0f',
    ]) {
      testWidgets('sessionId inválido mostra erro: $badSessionId',
          (tester) async {
        await pumpAndOpen(tester, validPayload(sessionId: badSessionId));

        expect(find.text('Invalid QR: invalid sessionId.'), findsOneWidget);
        expect(find.text('Approve'), findsNothing);
        verifyNever(() => mockLanServer.receiveOnce(
              sessionId: any(named: 'sessionId'),
              expiresAt: any(named: 'expiresAt'),
            ));
        verifyNever(() => mockDeadDropPollingService.pollUntil(any(), any(),
            isCancelled: any(named: 'isCancelled')));
      });
    }

    testWidgets('sessionId em hex maiúsculo é aceito', (tester) async {
      final encrypted = await encryptProposal({
        'site': 'example.com',
        'url': '',
        'username': 'alice',
        'password': 'hunter2',
        'notes': '',
      });
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => encrypted);

      await pumpAndOpen(
        tester,
        validPayload(sessionId: '000102030405060708090A0B0C0D0E0F'),
      );

      expect(find.text('TruthID Extension wants to save a new credential'),
          findsOneWidget);
    });

    testWidgets('payload sem ephemeralPubKey mostra erro', (tester) async {
      await pumpAndOpen(tester, validPayload(ephemeralPubKey: ''));
      expect(find.textContaining('Invalid QR'), findsOneWidget);
    });

    testWidgets('schema version desconhecida mostra erro', (tester) async {
      await pumpAndOpen(tester, validPayload(v: 2));
      expect(find.textContaining('Invalid QR'), findsOneWidget);
    });

    testWidgets('QR expirado mostra erro', (tester) async {
      await pumpAndOpen(
        tester,
        validPayload(
            expiresAt: DateTime.now().subtract(const Duration(minutes: 1))),
      );
      expect(find.textContaining('expired'), findsOneWidget);
    });

    testWidgets('expiresAt ausente mostra erro de ausente', (tester) async {
      await pumpAndOpen(tester, validPayload()..remove('expiresAt'));
      expect(find.text('Invalid QR: missing expiresAt.'), findsOneWidget);
    });

    testWidgets('expiresAt null mostra erro de ausente', (tester) async {
      await pumpAndOpen(tester, validPayload()..['expiresAt'] = null);
      expect(find.text('Invalid QR: missing expiresAt.'), findsOneWidget);
    });

    testWidgets('expiresAt com tipo errado mostra erro de inválido',
        (tester) async {
      await pumpAndOpen(tester, validPayload()..['expiresAt'] = '123');
      expect(find.text('Invalid QR: invalid expiresAt.'), findsOneWidget);
    });

    testWidgets('expiresAt com double mostra erro de inválido', (tester) async {
      await pumpAndOpen(tester, validPayload()..['expiresAt'] = 1.5);
      expect(find.text('Invalid QR: invalid expiresAt.'), findsOneWidget);
    });

    testWidgets('expiresAt acima do máximo representável mostra erro',
        (tester) async {
      await pumpAndOpen(
        tester,
        validPayload()..['expiresAt'] = 8640000000000001,
      );
      expect(find.text('Invalid QR: invalid expiresAt.'), findsOneWidget);
    });

    testWidgets('expiresAt abaixo do mínimo representável mostra erro',
        (tester) async {
      await pumpAndOpen(
        tester,
        validPayload()..['expiresAt'] = -8640000000000001,
      );
      expect(find.text('Invalid QR: invalid expiresAt.'), findsOneWidget);
    });

    testWidgets('appName vazio mostra erro', (tester) async {
      await pumpAndOpen(tester, validPayload(appName: ''));
      expect(find.textContaining('Invalid QR'), findsOneWidget);
    });
  });

  group('fase 1 — recebimento do conteúdo', () {
    testWidgets('timeout mostra "Nothing arrived"', (tester) async {
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => null);

      await pumpAndOpen(tester, validPayload());

      expect(find.text('Nothing arrived'), findsOneWidget);
    });

    testWidgets('proposta recebida e decifrada mostra a tela de aprovação',
        (tester) async {
      final encrypted = await encryptProposal({
        'id': 'proposal-1',
        'site': 'example.com',
        'url': 'https://example.com',
        'username': 'alice',
        'password': 'hunter2',
        'notes': '',
        'createdAtMs': 0,
      });
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => encrypted);

      await pumpAndOpen(tester, validPayload());

      expect(find.text('TruthID Extension wants to save a new credential'),
          findsOneWidget);
      expect(find.text('example.com'), findsOneWidget);
      expect(find.text('alice'), findsOneWidget);
      expect(find.text('+ passkey'), findsNothing);
    });

    testWidgets('proposta com passkey mostra o badge "+ passkey"',
        (tester) async {
      final encrypted = await encryptProposal({
        'id': 'proposal-1',
        'site': 'example.com',
        'url': '',
        'username': 'alice',
        'password': '',
        'notes': '',
        'passkey': {
          'rp_id': 'example.com',
          'credential_id_b64': 'AAAA',
          'user_handle_b64': 'BBBB',
          'private_key_hex': 'cc' * 32,
          'sign_count': 0,
          'created_at': 0,
        },
        'createdAtMs': 0,
      });
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => encrypted);

      await pumpAndOpen(tester, validPayload());

      expect(find.text('+ passkey'), findsOneWidget);
    });

    testWidgets(
        'dead-drop entrega a proposta quando a LAN nunca responde '
        '(corrida cross-network, item 6 do backlog)', (tester) async {
      final encrypted = await encryptProposal({
        'id': 'proposal-1',
        'site': 'example.com',
        'url': 'https://example.com',
        'username': 'alice',
        'password': 'hunter2',
        'notes': '',
        'createdAtMs': 0,
      });
      // LAN nunca resolve (celular numa rede diferente do PC) — só o
      // dead-drop entrega.
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) => Completer<Uint8List?>().future);
      when(() => mockDeadDropPollingService.pollUntil(any(), any(), isCancelled: any(named: 'isCancelled')))
          .thenAnswer((_) async => encrypted);

      await pumpAndOpen(tester, validPayload());

      expect(find.text('TruthID Extension wants to save a new credential'),
          findsOneWidget);
      expect(find.text('example.com'), findsOneWidget);
    });

    testWidgets(
        'achado #7 do /code-review (S140): sair da tela libera a porta LAN '
        'e cancela o polling do dead-drop', (tester) async {
      bool Function()? capturedIsCancelled;
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) => Completer<Uint8List?>().future);
      when(() => mockLanServer.stop()).thenAnswer((_) async {});
      when(() => mockDeadDropPollingService.pollUntil(any(), any(),
              isCancelled: any(named: 'isCancelled')))
          .thenAnswer((invocation) {
        capturedIsCancelled = invocation.namedArguments[#isCancelled]
            as bool Function()?;
        return Completer<Uint8List?>().future;
      });

      // Não usa pumpAndOpen/pumpAndSettle aqui de propósito: a tela fica
      // travada em receivingContent (os dois canais nunca resolvem, por
      // desenho deste teste) — o `CircularProgressIndicator` indeterminado
      // dessa tela nunca "assenta", então `pumpAndSettle()` nunca convergiria
      // e o teste travaria. `pump()`/`pump(duration)` bastam pra abrir a
      // rota e completar a transição de push/pop sem esperar o spinner parar.
      await tester.pumpWidget(buildScreen(validPayload()));
      await tester.tap(find.text('Home'));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 300));
      expect(capturedIsCancelled, isNotNull);
      expect(capturedIsCancelled!(), isFalse);

      await tester.pageBack();
      for (var i = 0; i < 10; i++) {
        await tester.pump(const Duration(milliseconds: 100));
      }

      verify(() => mockLanServer.stop()).called(1);
      expect(capturedIsCancelled!(), isTrue);
    });

    testWidgets(
        'achado #3 do /code-review (S140): LAN lançando exceção não trava '
        'pra sempre — dead-drop ainda entrega', (tester) async {
      final encrypted = await encryptProposal({
        'id': 'proposal-1',
        'site': 'example.com',
        'url': 'https://example.com',
        'username': 'alice',
        'password': 'hunter2',
        'notes': '',
        'createdAtMs': 0,
      });
      // Mesmo StateError real que `RemoteSignerLanServer.receiveOnce` lança
      // quando as 5 portas candidatas já estão todas ligadas por outra tela.
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => throw StateError('nenhuma porta disponível'));
      when(() => mockDeadDropPollingService.pollUntil(any(), any(), isCancelled: any(named: 'isCancelled')))
          .thenAnswer((_) async => encrypted);

      await pumpAndOpen(tester, validPayload());

      expect(find.text('TruthID Extension wants to save a new credential'),
          findsOneWidget);
    });

    testWidgets(
        'achado #3 do /code-review (S140): LAN lançando exceção e dead-drop '
        'dando null resolve como timeout, não trava pra sempre',
        (tester) async {
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => throw StateError('nenhuma porta disponível'));
      when(() => mockDeadDropPollingService.pollUntil(any(), any(), isCancelled: any(named: 'isCancelled')))
          .thenAnswer((_) async => null);

      await pumpAndOpen(tester, validPayload());

      expect(find.text('Nothing arrived'), findsOneWidget);
    });

    testWidgets('conteúdo cifrado com sessionId errado mostra erro',
        (tester) async {
      final wrongKey = deriveVaultEditContentKey('deadbeefdeadbeefdead'
          'beefdeadbeef');
      final blob = await encryptVaultEditContent(
        Uint8List.fromList(utf8.encode('{}')),
        wrongKey,
      );
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => blob);

      await pumpAndOpen(tester, validPayload());

      expect(find.textContaining('Failed to decrypt'), findsOneWidget);
    });
  });

  group('fase 2 — Approve', () {
    const whileSavingNotice =
        'An entry changed while this request was being saved. Check what '
        'will be replaced and approve again.';
    Future<void> pumpToApproval(WidgetTester tester) async {
      final encrypted = await encryptProposal({
        'id': 'proposal-1',
        'site': 'example.com',
        'url': '',
        'username': 'alice',
        'password': 'hunter2',
        'notes': '',
        'createdAtMs': 0,
      });
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => encrypted);

      await pumpAndOpen(tester, validPayload());
    }

    testWidgets('persiste a entrada e publica, termina em "Saved"',
        (tester) async {
      await pumpToApproval(tester);

      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      verify(() => mockRepository.addEntry(
            site: 'example.com',
            url: '',
            username: 'alice',
            password: 'hunter2',
            notes: '',
            passkey: null,
          )).called(1);
      verify(() => mockPublishService.publish(
            smartAccountAddress,
            identityId: BigInt.one,
          )).called(1);
      expect(find.text('Saved'), findsOneWidget);
    });

    testWidgets(
        'P92: no teto do VaultRegistry (1000) recusa ANTES de persistir a '
        'entrada, não publica e mostra o erro próprio do limite', (tester) async {
      when(() => mockBlockchain.getVault(BigInt.one)).thenAnswer(
        (_) async => VaultRef(
          cid: 'ar://cid',
          contentHashHex: '0x${'00' * 32}',
          updatedAt: DateTime.fromMillisecondsSinceEpoch(0),
          version: 1000,
        ),
      );
      await pumpToApproval(tester);

      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      verifyNever(() => mockRepository.addEntry(
            site: any(named: 'site'),
            url: any(named: 'url'),
            username: any(named: 'username'),
            password: any(named: 'password'),
            notes: any(named: 'notes'),
            passkey: any(named: 'passkey'),
          ));
      verifyNever(() => mockRepository.updateEntry(
            any(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          ));
      verifyNever(() => mockPublishService.publish(
            any(),
            identityId: any(named: 'identityId'),
          ));
      expect(
        find.textContaining(
            'This vault reached the limit of 1000 on-chain publications'),
        findsOneWidget,
      );
      expect(find.textContaining('Instance of'), findsNothing);
    });

    testWidgets(
        'P92: no teto também recusa ANTES de atualizar uma entrada existente '
        '(targetEntryId)', (tester) async {
      final existingEntry = VaultEntry(
        id: 'existing-id',
        site: 'old-site.example',
        url: '',
        username: 'old-username',
        password: 'old-password',
        notes: 'old-notes',
        createdAt: DateTime.utc(2026, 1, 1),
        updatedAt: DateTime.utc(2026, 1, 1),
      );
      when(() => mockRepository.listEntries())
          .thenAnswer((_) async => [existingEntry]);
      when(() => mockBlockchain.getVault(BigInt.one)).thenAnswer(
        (_) async => VaultRef(
          cid: 'ar://cid',
          contentHashHex: '0x${'00' * 32}',
          updatedAt: DateTime.fromMillisecondsSinceEpoch(0),
          version: 1000,
        ),
      );
      final encrypted = await encryptProposal({
        'id': 'proposal-1',
        'site': 'example.com',
        'url': '',
        'username': 'alice',
        'password': 'hunter2',
        'notes': '',
        'targetEntryId': 'existing-id',
        'createdAtMs': 0,
      });
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => encrypted);

      await pumpAndOpen(tester, validPayload());

      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      verifyNever(() => mockRepository.updateEntry(
            any(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          ));
      verifyNever(() => mockRepository.addEntry(
            site: any(named: 'site'),
            url: any(named: 'url'),
            username: any(named: 'username'),
            password: any(named: 'password'),
            notes: any(named: 'notes'),
            passkey: any(named: 'passkey'),
          ));
      verifyNever(() => mockPublishService.publish(
            any(),
            identityId: any(named: 'identityId'),
          ));
      expect(
        find.textContaining(
            'This vault reached the limit of 1000 on-chain publications'),
        findsOneWidget,
      );
    });

    testWidgets(
        'proposta com targetEntryId atualiza a entrada existente em vez de criar uma nova',
        (tester) async {
      final existingEntry = VaultEntry(
        id: 'existing-id',
        site: 'old-site.example',
        url: '',
        username: 'old-username',
        password: 'old-password',
        notes: 'old-notes',
        createdAt: DateTime.utc(2026, 1, 1),
        updatedAt: DateTime.utc(2026, 1, 1),
      );
      final unrelatedEntry = VaultEntry(
        id: 'unrelated-id',
        site: 'other.example',
        url: '',
        username: 'other',
        password: 'other-pass',
        notes: '',
        createdAt: DateTime.utc(2026, 1, 1),
        updatedAt: DateTime.utc(2026, 1, 1),
      );
      when(() => mockRepository.listEntries())
          .thenAnswer((_) async => [unrelatedEntry, existingEntry]);
      when(() => mockRepository.updateEntry(
            any(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          )).thenAnswer((invocation) async => invocation.positionalArguments[0] as VaultEntry);

      final encrypted = await encryptProposal({
        'id': 'proposal-1',
        'site': 'example.com',
        'url': '',
        'username': 'alice',
        'password': 'hunter2',
        'notes': '',
        'targetEntryId': 'existing-id',
        'createdAtMs': 0,
      });
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => encrypted);

      await pumpAndOpen(tester, validPayload());

      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      verifyNever(() => mockRepository.addEntry(
            site: any(named: 'site'),
            url: any(named: 'url'),
            username: any(named: 'username'),
            password: any(named: 'password'),
            notes: any(named: 'notes'),
            passkey: any(named: 'passkey'),
          ));
      final captured = verify(() => mockRepository.updateEntry(
            captureAny(),
            expectedUpdatedAt: existingEntry.updatedAt,
          ))
          .captured
          .single as VaultEntry;
      expect(captured.id, 'existing-id');
      expect(captured.site, 'example.com');
      expect(captured.username, 'alice');
      expect(captured.password, 'hunter2');
      verify(() => mockPublishService.publish(
            smartAccountAddress,
            identityId: BigInt.one,
          )).called(1);
      expect(find.text('Saved'), findsOneWidget);
    });

    testWidgets(
        'edição concorrente entre a leitura e a gravação é recusada, não '
        'publica, e a nova tentativa grava sobre a versão atual',
        (tester) async {
      final opened = VaultEntry(
        id: 'existing-id',
        site: 'old-site.example',
        url: '',
        username: 'old-username',
        password: 'old-password',
        notes: 'old-notes',
        createdAt: DateTime.utc(2025, 12, 1),
        updatedAt: DateTime.utc(2026, 1, 1),
      );
      final concurrent = opened.copyWith(
        password: 'newer-password',
        updatedAt: DateTime.utc(2026, 1, 2),
      );
      final repository = _ConcurrentEditVaultRepository([opened]);
      var applied = false;
      repository.beforeUpdate = (repository, entryId) {
        if (!applied && entryId == 'existing-id') {
          applied = true;
          repository.overwrite(concurrent);
        }
      };

      final encrypted = await encryptProposal({
        'site': 'example.com',
        'url': '',
        'username': 'alice',
        'password': 'hunter2',
        'notes': '',
        'targetEntryId': 'existing-id',
        'createdAtMs': 0,
      });
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => encrypted);

      await pumpAndOpen(tester, validPayload(), repository: repository);
      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(find.text('Saved'), findsNothing);
      expect(find.text(whileSavingNotice), findsOneWidget);
      verifyNever(() => mockPublishService.publish(
            any(),
            identityId: any(named: 'identityId'),
          ));
      expect(repository.entry('existing-id').password, 'newer-password');
      expect(repository.updates, [
        (id: 'existing-id', expectedUpdatedAt: opened.updatedAt),
      ]);

      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(find.text('Saved'), findsOneWidget);
      expect(repository.updates, [
        (id: 'existing-id', expectedUpdatedAt: opened.updatedAt),
        (id: 'existing-id', expectedUpdatedAt: concurrent.updatedAt),
      ]);
      expect(repository.entry('existing-id').password, 'hunter2');
      expect(
        repository.entry('existing-id').updatedAt.isAfter(concurrent.updatedAt),
        isTrue,
      );
      verify(() => mockPublishService.publish(
            smartAccountAddress,
            identityId: BigInt.one,
          )).called(1);
    });

    testWidgets(
        'lote parcial: o já gravado é pulado e o aviso não diz que nada foi '
        'salvo; o retry grava só o pendente com a data atual', (tester) async {
      final entryA = VaultEntry(
        id: 'id-a',
        site: 'old-a.example',
        url: '',
        username: 'old-a',
        password: 'old-pass-a',
        notes: '',
        createdAt: DateTime.utc(2025, 12, 1),
        updatedAt: DateTime.utc(2026, 1, 1),
      );
      final entryB = VaultEntry(
        id: 'id-b',
        site: 'old-b.example',
        url: '',
        username: 'old-b',
        password: 'old-pass-b',
        notes: '',
        createdAt: DateTime.utc(2025, 12, 1),
        updatedAt: DateTime.utc(2026, 1, 1),
      );
      final concurrentB = entryB.copyWith(
        password: 'other-device-pass',
        updatedAt: DateTime.utc(2026, 1, 2),
      );
      final repository = _ConcurrentEditVaultRepository([entryA, entryB]);
      var applied = false;
      repository.beforeUpdate = (repository, entryId) {
        if (!applied && entryId == 'id-b') {
          applied = true;
          repository.overwrite(concurrentB);
        }
      };

      final encrypted = await encryptProposal([
        {
          'site': 'new-a.example',
          'url': '',
          'username': 'alice',
          'password': 'hunter2',
          'notes': '',
          'targetEntryId': 'id-a',
          'createdAtMs': 0,
        },
        {
          'site': 'new-b.example',
          'url': '',
          'username': 'alice',
          'password': 'hunter2',
          'notes': '',
          'targetEntryId': 'id-b',
          'createdAtMs': 0,
        },
      ]);
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => encrypted);

      await pumpAndOpen(tester, validPayload(), repository: repository);
      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(find.text('Saved'), findsNothing);
      expect(find.text(whileSavingNotice), findsOneWidget);
      expect(find.textContaining('Nothing was saved'), findsNothing);
      expect(find.text('Already saved on this phone.'), findsOneWidget);
      verifyNever(() => mockPublishService.publish(
            any(),
            identityId: any(named: 'identityId'),
          ));
      expect(repository.entry('id-a').site, 'new-a.example');
      expect(repository.entry('id-b').password, 'other-device-pass');
      expect(repository.updates, [
        (id: 'id-a', expectedUpdatedAt: entryA.updatedAt),
        (id: 'id-b', expectedUpdatedAt: entryB.updatedAt),
      ]);

      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(find.text('Saved'), findsOneWidget);
      expect(repository.updates, [
        (id: 'id-a', expectedUpdatedAt: entryA.updatedAt),
        (id: 'id-b', expectedUpdatedAt: entryB.updatedAt),
        (id: 'id-b', expectedUpdatedAt: concurrentB.updatedAt),
      ]);
      expect(repository.entry('id-b').site, 'new-b.example');
      expect(repository.entry('id-b').password, 'hunter2');
      verify(() => mockPublishService.publish(
            smartAccountAddress,
            identityId: BigInt.one,
          )).called(1);
    });

    testWidgets(
        'lote parcial: entrada já gravada que outro escritor altera antes da '
        'releitura volta a mostrar o que substitui e é regravada',
        (tester) async {
      final entryA = VaultEntry(
        id: 'id-a',
        site: 'a.example',
        url: '',
        username: 'alice',
        password: 'old-a',
        notes: '',
        createdAt: DateTime.utc(2025, 12, 1),
        updatedAt: DateTime.utc(2026, 1, 1),
      );
      final entryB = VaultEntry(
        id: 'id-b',
        site: 'b.example',
        url: '',
        username: 'alice',
        password: 'old-b',
        notes: '',
        createdAt: DateTime.utc(2025, 12, 1),
        updatedAt: DateTime.utc(2026, 1, 1),
      );
      final concurrentA = entryA.copyWith(
        password: 'other-a-pass',
        updatedAt: DateTime.utc(2026, 1, 2),
      );
      final concurrentB = entryB.copyWith(
        password: 'other-b-pass',
        updatedAt: DateTime.utc(2026, 1, 2),
      );
      final repository = _ConcurrentEditVaultRepository([entryA, entryB]);
      var applied = false;
      repository.beforeUpdate = (repository, entryId) {
        if (!applied && entryId == 'id-b') {
          applied = true;
          repository.overwrite(concurrentA);
          repository.overwrite(concurrentB);
        }
      };

      final encrypted = await encryptProposal([
        {
          'site': 'a.example',
          'url': '',
          'username': 'alice',
          'password': 'hunter2',
          'notes': '',
          'targetEntryId': 'id-a',
          'createdAtMs': 0,
        },
        {
          'site': 'b.example',
          'url': '',
          'username': 'alice',
          'password': 'hunter2',
          'notes': '',
          'targetEntryId': 'id-b',
          'createdAtMs': 0,
        },
      ]);
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => encrypted);

      await pumpAndOpen(tester, validPayload(), repository: repository);
      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(find.text('Saved'), findsNothing);
      expect(find.text(whileSavingNotice), findsOneWidget);
      expect(
        find.descendant(
          of: find.byType(Card).at(0),
          matching: find.text('Already saved on this phone.'),
        ),
        findsNothing,
      );
      expect(
        find.descendant(
          of: find.byType(Card).at(0),
          matching: find.text('Will replace in the vault: Password.'),
        ),
        findsOneWidget,
      );
      verifyNever(() => mockPublishService.publish(
            any(),
            identityId: any(named: 'identityId'),
          ));
      expect(repository.entry('id-a').password, 'other-a-pass');
      expect(repository.updates, [
        (id: 'id-a', expectedUpdatedAt: entryA.updatedAt),
        (id: 'id-b', expectedUpdatedAt: entryB.updatedAt),
      ]);

      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(find.text('Saved'), findsOneWidget);
      expect(repository.updates, [
        (id: 'id-a', expectedUpdatedAt: entryA.updatedAt),
        (id: 'id-b', expectedUpdatedAt: entryB.updatedAt),
        (id: 'id-a', expectedUpdatedAt: concurrentA.updatedAt),
        (id: 'id-b', expectedUpdatedAt: concurrentB.updatedAt),
      ]);
      expect(repository.entry('id-a').password, 'hunter2');
      expect(repository.entry('id-b').password, 'hunter2');
      verify(() => mockPublishService.publish(
            smartAccountAddress,
            identityId: BigInt.one,
          )).called(1);
    });

    testWidgets(
        'falha na releitura depois do conflito mostra erro e o Try again '
        'mostra a comparação nova antes de gravar', (tester) async {
      final opened = VaultEntry(
        id: 'existing-id',
        site: 'old-site.example',
        url: '',
        username: 'old-username',
        password: 'old-password',
        notes: 'old-notes',
        createdAt: DateTime.utc(2025, 12, 1),
        updatedAt: DateTime.utc(2026, 1, 1),
      );
      final concurrent = opened.copyWith(
        password: 'newer-password',
        updatedAt: DateTime.utc(2026, 1, 2),
      );
      final repository = _ConcurrentEditVaultRepository([opened]);
      var applied = false;
      repository.beforeUpdate = (repository, entryId) {
        if (!applied && entryId == 'existing-id') {
          applied = true;
          repository.overwrite(concurrent);
        }
      };
      // 1: abertura; 2: Approve; 3: releitura depois do conflito (falha).
      repository.failListEntriesOnCall = 3;

      final encrypted = await encryptProposal({
        'site': 'example.com',
        'url': '',
        'username': 'alice',
        'password': 'hunter2',
        'notes': '',
        'targetEntryId': 'existing-id',
        'createdAtMs': 0,
      });
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => encrypted);

      await pumpAndOpen(tester, validPayload(), repository: repository);
      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(find.text('Saved'), findsNothing);
      expect(
        find.text("Failed to save and publish the changes: "
            "Couldn't compare with the vault."),
        findsOneWidget,
      );
      expect(find.text('Try again'), findsOneWidget);
      verifyNever(() => mockPublishService.publish(
            any(),
            identityId: any(named: 'identityId'),
          ));
      expect(repository.listEntriesCalls, 3);
      expect(repository.updates, [
        (id: 'existing-id', expectedUpdatedAt: opened.updatedAt),
      ]);

      await tester.tap(find.text('Try again'));
      await tester.pumpAndSettle();

      expect(find.text('Approve'), findsOneWidget);
      expect(find.text(whileSavingNotice), findsOneWidget);
      expect(find.text("Couldn't compare with the vault."), findsNothing);
      expect(find.textContaining('Will replace in the vault:'), findsOneWidget);
      expect(repository.listEntriesCalls, 4);
      expect(repository.updates, [
        (id: 'existing-id', expectedUpdatedAt: opened.updatedAt),
      ]);

      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(find.text('Saved'), findsOneWidget);
      expect(repository.updates, [
        (id: 'existing-id', expectedUpdatedAt: opened.updatedAt),
        (id: 'existing-id', expectedUpdatedAt: concurrent.updatedAt),
      ]);
      expect(repository.entry('existing-id').password, 'hunter2');
      verify(() => mockPublishService.publish(
            smartAccountAddress,
            identityId: BigInt.one,
          )).called(1);
    });

    testWidgets(
        'segunda mudança entre a releitura e o Approve seguinte cai no aviso '
        'de entrada mudada com a tela aberta e não grava', (tester) async {
      final opened = VaultEntry(
        id: 'existing-id',
        site: 'old-site.example',
        url: '',
        username: 'old-username',
        password: 'old-password',
        notes: 'old-notes',
        createdAt: DateTime.utc(2025, 12, 1),
        updatedAt: DateTime.utc(2026, 1, 1),
      );
      final concurrent = opened.copyWith(
        password: 'newer-password',
        updatedAt: DateTime.utc(2026, 1, 2),
      );
      final third = opened.copyWith(
        password: 'third-password',
        updatedAt: DateTime.utc(2026, 1, 3),
      );
      final repository = _ConcurrentEditVaultRepository([opened]);
      var applied = false;
      repository.beforeUpdate = (repository, entryId) {
        if (!applied && entryId == 'existing-id') {
          applied = true;
          repository.overwrite(concurrent);
        }
      };

      final encrypted = await encryptProposal({
        'site': 'example.com',
        'url': '',
        'username': 'alice',
        'password': 'hunter2',
        'notes': '',
        'targetEntryId': 'existing-id',
        'createdAtMs': 0,
      });
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => encrypted);

      await pumpAndOpen(tester, validPayload(), repository: repository);
      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(
        find.text(
            'An entry changed while this request was being saved. Check what '
            'will be replaced and approve again.'),
        findsOneWidget,
      );

      // Muda de novo depois da releitura e antes do próximo Approve.
      repository.overwrite(third);
      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(
        find.text(
            'An entry changed while this request was open. Nothing was saved '
            'in this attempt. Check and approve again.'),
        findsOneWidget,
      );
      expect(find.textContaining('Will replace in the vault:'), findsOneWidget);
      expect(repository.updates, [
        (id: 'existing-id', expectedUpdatedAt: opened.updatedAt),
      ]);
      verifyNever(() => mockPublishService.publish(
            any(),
            identityId: any(named: 'identityId'),
          ));

      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(find.text('Saved'), findsOneWidget);
      expect(repository.updates, [
        (id: 'existing-id', expectedUpdatedAt: opened.updatedAt),
        (id: 'existing-id', expectedUpdatedAt: third.updatedAt),
      ]);
      expect(repository.entry('existing-id').password, 'hunter2');
      verify(() => mockPublishService.publish(
            smartAccountAddress,
            identityId: BigInt.one,
          )).called(1);
    });

    testWidgets(
        'Try again depois de falha na releitura ainda refaz a comparação '
        'quando uma edição já gravada sumiu do cofre', (tester) async {
      final entryA = VaultEntry(
        id: 'id-a',
        site: 'a.example',
        url: '',
        username: 'alice',
        password: 'old-a',
        notes: '',
        createdAt: DateTime.utc(2025, 12, 1),
        updatedAt: DateTime.utc(2026, 1, 1),
      );
      final entryB = VaultEntry(
        id: 'id-b',
        site: 'b.example',
        url: '',
        username: 'alice',
        password: 'old-b',
        notes: '',
        createdAt: DateTime.utc(2025, 12, 1),
        updatedAt: DateTime.utc(2026, 1, 1),
      );
      final concurrentB = entryB.copyWith(
        password: 'other-b-pass',
        updatedAt: DateTime.utc(2026, 1, 2),
      );
      final repository = _ConcurrentEditVaultRepository([entryA, entryB]);
      var applied = false;
      repository.beforeUpdate = (repository, entryId) {
        if (!applied && entryId == 'id-b') {
          applied = true;
          repository.overwrite(concurrentB);
        }
      };
      // 1: abertura; 2: Approve; 3: releitura depois do conflito (falha).
      repository.failListEntriesOnCall = 3;

      final encrypted = await encryptProposal([
        {
          'site': 'a.example',
          'url': '',
          'username': 'alice',
          'password': 'hunter2',
          'notes': '',
          'targetEntryId': 'id-a',
          'createdAtMs': 0,
        },
        {
          'site': 'b.example',
          'url': '',
          'username': 'alice',
          'password': 'hunter2',
          'notes': '',
          'targetEntryId': 'id-b',
          'createdAtMs': 0,
        },
      ]);
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => encrypted);

      await pumpAndOpen(tester, validPayload(), repository: repository);
      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(find.text('Try again'), findsOneWidget);
      // A já foi gravada nesta tentativa e fica em `_persisted`; B conflitou.
      expect(repository.entry('id-a').password, 'hunter2');
      expect(repository.entry('id-b').password, 'other-b-pass');

      // Outro escritor apaga a entrada já gravada antes do Try again.
      repository.remove('id-a');
      await tester.tap(find.text('Try again'));
      await tester.pumpAndSettle();

      expect(find.text('Approve'), findsOneWidget);
      expect(find.text(whileSavingNotice), findsOneWidget);
      expect(find.text('Will replace in the vault: Password.'), findsOneWidget);
      expect(repository.updates, [
        (id: 'id-a', expectedUpdatedAt: entryA.updatedAt),
        (id: 'id-b', expectedUpdatedAt: entryB.updatedAt),
      ]);
      verifyNever(() => mockPublishService.publish(
            any(),
            identityId: any(named: 'identityId'),
          ));

      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(find.text('Saved'), findsOneWidget);
      expect(repository.updates, [
        (id: 'id-a', expectedUpdatedAt: entryA.updatedAt),
        (id: 'id-b', expectedUpdatedAt: entryB.updatedAt),
        (id: 'id-b', expectedUpdatedAt: concurrentB.updatedAt),
      ]);
      expect(repository.entry('id-b').password, 'hunter2');
      verify(() => mockPublishService.publish(
            smartAccountAddress,
            identityId: BigInt.one,
          )).called(1);
    });

    testWidgets(
        'targetEntryId que some entre o recebimento e o Approve não grava '
        'nada e mostra Invalid proposal', (tester) async {
      final existingEntry = VaultEntry(
        id: 'existing-id',
        site: 'old-site.example',
        url: '',
        username: 'old-username',
        password: 'old-password',
        notes: 'old-notes',
        createdAt: DateTime.utc(2026, 1, 1),
        updatedAt: DateTime.utc(2026, 1, 1),
      );
      final unrelatedEntry = VaultEntry(
        id: 'unrelated-id',
        site: 'other.example',
        url: '',
        username: 'other',
        password: 'other-pass',
        notes: '',
        createdAt: DateTime.utc(2026, 1, 1),
        updatedAt: DateTime.utc(2026, 1, 1),
      );
      var listEntriesCalls = 0;
      when(() => mockRepository.listEntries()).thenAnswer((_) async {
        listEntriesCalls++;
        return listEntriesCalls == 1
            ? [unrelatedEntry, existingEntry]
            : [unrelatedEntry];
      });

      final encrypted = await encryptProposal({
        'site': 'example.com',
        'url': '',
        'username': 'alice',
        'password': 'hunter2',
        'notes': '',
        'targetEntryId': 'existing-id',
        'createdAtMs': 0,
      });
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => encrypted);

      await pumpAndOpen(tester, validPayload());
      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(find.text('Invalid proposal received.'), findsOneWidget);
      expect(find.text('Try again'), findsNothing);
      verifyNever(() => mockRepository.addEntry(
            site: any(named: 'site'),
            url: any(named: 'url'),
            username: any(named: 'username'),
            password: any(named: 'password'),
            notes: any(named: 'notes'),
            passkey: any(named: 'passkey'),
          ));
      verifyNever(() => mockRepository.updateEntry(
            any(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          ));
      verifyNever(() => mockPublishService.publish(
            any(),
            identityId: any(named: 'identityId'),
          ));
    });

    testWidgets(
        'lote misto cujo alvo some entre o recebimento e o Approve não grava '
        'a entrada nova', (tester) async {
      final existingEntry = VaultEntry(
        id: 'existing-id',
        site: 'old-site.example',
        url: '',
        username: 'old-username',
        password: 'old-password',
        notes: 'old-notes',
        createdAt: DateTime.utc(2026, 1, 1),
        updatedAt: DateTime.utc(2026, 1, 1),
      );
      final unrelatedEntry = VaultEntry(
        id: 'unrelated-id',
        site: 'other.example',
        url: '',
        username: 'other',
        password: 'other-pass',
        notes: '',
        createdAt: DateTime.utc(2026, 1, 1),
        updatedAt: DateTime.utc(2026, 1, 1),
      );
      var listEntriesCalls = 0;
      when(() => mockRepository.listEntries()).thenAnswer((_) async {
        listEntriesCalls++;
        return listEntriesCalls == 1
            ? [unrelatedEntry, existingEntry]
            : [unrelatedEntry];
      });
      final key = deriveVaultEditContentKey(testSessionId);
      final encrypted = await encryptVaultEditContent(
        Uint8List.fromList(utf8.encode(jsonEncode([
          {
            'site': 'new.example',
            'url': '',
            'username': 'new-user',
            'password': 'new-pass',
            'notes': '',
          },
          {
            'site': 'example.com',
            'url': '',
            'username': 'alice',
            'password': 'hunter2',
            'notes': '',
            'targetEntryId': 'existing-id',
          },
        ]))),
        key,
      );
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => encrypted);

      await pumpAndOpen(tester, validPayload());
      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(find.text('Invalid proposal received.'), findsOneWidget);
      expect(find.text('Try again'), findsNothing);
      verifyNever(() => mockRepository.addEntry(
            site: any(named: 'site'),
            url: any(named: 'url'),
            username: any(named: 'username'),
            password: any(named: 'password'),
            notes: any(named: 'notes'),
            passkey: any(named: 'passkey'),
          ));
      verifyNever(() => mockRepository.updateEntry(
            any(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          ));
      verifyNever(() => mockPublishService.publish(
            any(),
            identityId: any(named: 'identityId'),
          ));
    });

    testWidgets(
        'retry de update depois de falha no publish não atualiza de novo: relê '
        'o vault, vê que a gravação está lá e só publica', (tester) async {
      final existingEntry = VaultEntry(
        id: 'existing-id',
        site: 'old-site.example',
        url: '',
        username: 'old-username',
        password: 'old-password',
        notes: 'old-notes',
        createdAt: DateTime.utc(2026, 1, 1),
        updatedAt: DateTime.utc(2026, 1, 1),
      );
      var current = existingEntry;
      when(() => mockRepository.listEntries())
          .thenAnswer((_) async => [current]);
      when(() => mockRepository.updateEntry(
            any(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          )).thenAnswer(
        (invocation) async =>
            current = invocation.positionalArguments[0] as VaultEntry,
      );
      var publishCallCount = 0;
      when(() => mockPublishService.publish(
            any(),
            identityId: any(named: 'identityId'),
          )).thenAnswer((_) async {
        publishCallCount++;
        if (publishCallCount == 1) throw Exception('bundler timeout');
        return const VaultPublishResult(
          cid: 'bafy123',
          contentHash: '0xhash',
        );
      });
      final encrypted = await encryptProposal({
        'site': 'example.com',
        'url': '',
        'username': 'alice',
        'password': 'hunter2',
        'notes': '',
        'targetEntryId': 'existing-id',
        'createdAtMs': 0,
      });
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => encrypted);

      await pumpAndOpen(tester, validPayload());
      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(find.text('Try again'), findsOneWidget);
      await tester.tap(find.text('Try again'));
      await tester.pumpAndSettle();

      expect(find.text('Saved'), findsOneWidget);
      verify(() => mockRepository.updateEntry(
            any(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          )).called(1);
      verify(() => mockRepository.listEntries()).called(3);
      expect(publishCallCount, 2);
    });

    testWidgets(
        'duplo toque em Approve persiste a entrada só uma vez (M7, achado '
        'do /code-review high: _entryPersisted só era checado depois de um '
        'await, então 2 chamadas concorrentes passavam pela checagem antes '
        'da 1ª terminar de setá-lo)', (tester) async {
      await pumpToApproval(tester);

      await tester.tap(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      verify(() => mockRepository.addEntry(
            site: 'example.com',
            url: '',
            username: 'alice',
            password: 'hunter2',
            notes: '',
            passkey: null,
          )).called(1);
      expect(find.text('Saved'), findsOneWidget);
    });

    testWidgets('celular não pareado mostra erro e não persiste nada',
        (tester) async {
      when(() => mockStorage.getPairedIdentityId())
          .thenAnswer((_) async => null);

      await pumpToApproval(tester);
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(find.textContaining("isn't paired"), findsOneWidget);
      verifyNever(() => mockRepository.addEntry(
            site: any(named: 'site'),
            url: any(named: 'url'),
            username: any(named: 'username'),
            password: any(named: 'password'),
            notes: any(named: 'notes'),
            passkey: any(named: 'passkey'),
          ));
    });

    testWidgets(
        'identityId pareado mas username null resolve on-chain e aprova',
        (tester) async {
      // Achado real (Sessão 135, mesmo caso do wallet_screen.dart): o
      // celular já está pareado, mas o username nunca foi persistido — a
      // tela deve tentar resolver de novo, não reportar "não pareado".
      when(() => mockStorage.getPairedUsername()).thenAnswer((_) async => null);
      when(() => mockBlockchain.getUsernameForIdentity(BigInt.one))
          .thenAnswer((_) async => 'alice');
      when(() => mockStorage.savePairedUsername('alice'))
          .thenAnswer((_) async {});

      await pumpToApproval(tester);
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      verify(() => mockBlockchain.getUsernameForIdentity(BigInt.one)).called(1);
      verify(() => mockStorage.savePairedUsername('alice')).called(1);
      expect(find.text('Saved'), findsOneWidget);
    });

    testWidgets(
        'identityId pareado, username null e resolução falha mostra erro '
        'específico (não "não pareado")', (tester) async {
      when(() => mockStorage.getPairedUsername()).thenAnswer((_) async => null);
      when(() => mockBlockchain.getUsernameForIdentity(BigInt.one))
          .thenThrow(Exception('log scan timed out'));

      await pumpToApproval(tester);
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(find.textContaining('Still resolving'), findsOneWidget);
      expect(find.textContaining("isn't paired"), findsNothing);
      verifyNever(() => mockRepository.addEntry(
            site: any(named: 'site'),
            url: any(named: 'url'),
            username: any(named: 'username'),
            password: any(named: 'password'),
            notes: any(named: 'notes'),
            passkey: any(named: 'passkey'),
          ));
    });

    testWidgets(
        '"Try again" reaparece no erro (proposta já decifrada) e retenta '
        'sem duplicar a entrada', (tester) async {
      // Achado real (Sessão 135, ultrareview): antes deste fix, "Back" era
      // a única opção — descartava a proposta já decifrada pra sempre numa
      // falha transiente de rede. Simula falhar uma vez, depois funcionar.
      var callCount = 0;
      when(() => mockBlockchain.getIdentityByUsername('alice')).thenAnswer((_) async {
        callCount++;
        if (callCount == 1) throw Exception('RPC timeout');
        return IdentityInfo(id: BigInt.one, controller: smartAccountAddress);
      });

      await pumpToApproval(tester);
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(find.text('Try again'), findsOneWidget);
      expect(find.textContaining('Could not resolve'), findsOneWidget);

      await tester.tap(find.text('Try again'));
      await tester.pumpAndSettle();

      expect(find.text('Saved'), findsOneWidget);
      // addEntry só uma vez mesmo com 2 tentativas de _approve() — a 1ª
      // falhou DEPOIS de já ter persistido a entrada (getIdentityByUsername
      // é chamado depois de addEntry na 2ª leva do fluxo), retry não deve
      // duplicar.
      verify(() => mockRepository.addEntry(
            site: 'example.com',
            url: '',
            username: 'alice',
            password: 'hunter2',
            notes: '',
            passkey: null,
          )).called(1);
    });

    testWidgets(
        'erro de validação do QR (antes de decifrar) não mostra "Try again"',
        (tester) async {
      await pumpAndOpen(tester, validPayload(sessionId: ''));

      expect(find.textContaining('Invalid QR'), findsOneWidget);
      expect(find.text('Try again'), findsNothing);
      expect(find.text('Back'), findsOneWidget);
    });
  });

  group('conteúdo decifrado — forma e tipos', () {
    Future<Uint8List> encryptContent(Object? content) async {
      final key = deriveVaultEditContentKey(testSessionId);
      final plaintext = Uint8List.fromList(utf8.encode(jsonEncode(content)));
      return encryptVaultEditContent(plaintext, key);
    }

    Future<void> pumpWithContent(WidgetTester tester, Object? content) async {
      final encrypted = await encryptContent(content);
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => encrypted);
      await pumpAndOpen(tester, validPayload());
    }

    Map<String, dynamic> validProposal() => {
          'site': 'example.com',
          'url': '',
          'username': 'alice',
          'password': 'hunter2',
          'notes': '',
        };

    Future<Uint8List> encryptBytes(List<int> bytes) async {
      final key = deriveVaultEditContentKey(testSessionId);
      return encryptVaultEditContent(Uint8List.fromList(bytes), key);
    }

    Future<void> pumpWithBytes(WidgetTester tester, List<int> bytes) async {
      final encrypted = await encryptBytes(bytes);
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => encrypted);
      await pumpAndOpen(tester, validPayload());
    }

    void expectInvalidProposalShown() {
      expect(find.text('Invalid proposal received.'), findsOneWidget);
      expect(find.text('Approve'), findsNothing);
      expect(find.text('Try again'), findsNothing);
      expect(find.text('Back'), findsOneWidget);
    }

    testWidgets('conteúdo decifrado que não é UTF-8 válido mostra erro',
        (tester) async {
      await pumpWithBytes(tester, [0xff, 0xfe]);
      expectInvalidProposalShown();
    });

    testWidgets('conteúdo decifrado que não é JSON válido mostra erro',
        (tester) async {
      await pumpWithBytes(tester, utf8.encode('not json'));
      expectInvalidProposalShown();
    });

    testWidgets('lista vazia é recusada sem mostrar Approve nem publicar',
        (tester) async {
      await pumpWithContent(tester, <Object?>[]);

      expectInvalidProposalShown();
      verifyNever(() => mockRepository.addEntry(
            site: any(named: 'site'),
            url: any(named: 'url'),
            username: any(named: 'username'),
            password: any(named: 'password'),
            notes: any(named: 'notes'),
            passkey: any(named: 'passkey'),
          ));
      verifyNever(() => mockRepository.updateEntry(
            any(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          ));
      verifyNever(() => mockPublishService.publish(
            any(),
            identityId: any(named: 'identityId'),
          ));
    });

    for (final content in <Object?>['not-a-proposal', 42, null]) {
      testWidgets('conteúdo que não é objeto nem lista mostra erro: $content',
          (tester) async {
        await pumpWithContent(tester, content);
        expectInvalidProposalShown();
      });
    }

    testWidgets('lista com elemento que não é objeto mostra erro',
        (tester) async {
      await pumpWithContent(tester, [validProposal(), 123]);
      expectInvalidProposalShown();
    });

    for (final field in [
      'site',
      'url',
      'username',
      'password',
      'notes',
      'targetEntryId',
    ]) {
      testWidgets('campo $field com tipo errado mostra erro', (tester) async {
        await pumpWithContent(tester, validProposal()..[field] = 123);
        expectInvalidProposalShown();
      });
    }

    testWidgets('campos null continuam virando string vazia e são salvos',
        (tester) async {
      await pumpWithContent(tester, {
        'site': null,
        'url': null,
        'username': null,
        'password': null,
        'notes': null,
        'targetEntryId': null,
        'passkey': null,
      });

      expect(
        find.text('TruthID Extension wants to save a new credential'),
        findsOneWidget,
      );
      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      verify(() => mockRepository.addEntry(
            site: '',
            url: '',
            username: '',
            password: '',
            notes: '',
            passkey: null,
          )).called(1);
      expect(find.text('Saved'), findsOneWidget);
    });

    testWidgets('passkey válido continua sendo salvo na entrada',
        (tester) async {
      await pumpWithContent(
        tester,
        validProposal()
          ..['passkey'] = {
            'rp_id': 'example.com',
            'credential_id_b64': 'AAAA',
            'user_handle_b64': 'BBBB',
            'private_key_hex': 'cc' * 32,
            'sign_count': 0,
            'created_at': 0,
          },
      );
      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      final captured = verify(() => mockRepository.addEntry(
            site: 'example.com',
            url: '',
            username: 'alice',
            password: 'hunter2',
            notes: '',
            passkey: captureAny(named: 'passkey'),
          )).captured.single as Passkey;
      expect(captured.rpId, 'example.com');
      expect(captured.credentialIdB64, 'AAAA');
      expect(captured.userHandleB64, 'BBBB');
      expect(captured.privateKeyHex, 'cc' * 32);
      expect(captured.signCount, 0);
      expect(captured.createdAt,
          DateTime.fromMillisecondsSinceEpoch(0, isUtc: true));
      expect(find.text('Saved'), findsOneWidget);
    });

    testWidgets('passkey com tipo errado mostra erro', (tester) async {
      await pumpWithContent(tester, validProposal()..['passkey'] = 'nope');
      expectInvalidProposalShown();
    });

    testWidgets('passkey com objeto malformado mostra erro', (tester) async {
      await pumpWithContent(
        tester,
        validProposal()..['passkey'] = {'rp_id': 123},
      );
      expectInvalidProposalShown();
    });

    testWidgets(
        'lote com proposta válida e proposta com tipo errado é recusado '
        'inteiro, sem mostrar Approve nem persistir nada', (tester) async {
      await pumpWithContent(tester, [validProposal(), {'site': 123}]);

      expectInvalidProposalShown();
      verifyNever(() => mockRepository.addEntry(
            site: any(named: 'site'),
            url: any(named: 'url'),
            username: any(named: 'username'),
            password: any(named: 'password'),
            notes: any(named: 'notes'),
            passkey: any(named: 'passkey'),
          ));
      verifyNever(() => mockRepository.updateEntry(
            any(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          ));
      verifyNever(() => mockPublishService.publish(
            any(),
            identityId: any(named: 'identityId'),
          ));
    });

    testWidgets(
        'targetEntryId apontando entrada inexistente é recusado antes do Approve',
        (tester) async {
      final unrelatedEntry = VaultEntry(
        id: 'unrelated-id',
        site: 'other.example',
        url: '',
        username: 'other',
        password: 'other-pass',
        notes: '',
        createdAt: DateTime.utc(2026, 1, 1),
        updatedAt: DateTime.utc(2026, 1, 1),
      );
      when(() => mockRepository.listEntries())
          .thenAnswer((_) async => [unrelatedEntry]);
      await pumpWithContent(
        tester,
        validProposal()..['targetEntryId'] = 'missing-id',
      );

      expectInvalidProposalShown();
      verify(() => mockRepository.listEntries()).called(1);
      verifyNever(() => mockRepository.addEntry(
            site: any(named: 'site'),
            url: any(named: 'url'),
            username: any(named: 'username'),
            password: any(named: 'password'),
            notes: any(named: 'notes'),
            passkey: any(named: 'passkey'),
          ));
      verifyNever(() => mockRepository.updateEntry(
            any(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          ));
      verifyNever(() => mockPublishService.publish(
            any(),
            identityId: any(named: 'identityId'),
          ));
    });

    testWidgets(
        'lote com entrada nova e targetEntryId inexistente é recusado inteiro '
        'antes do Approve', (tester) async {
      final unrelatedEntry = VaultEntry(
        id: 'unrelated-id',
        site: 'other.example',
        url: '',
        username: 'other',
        password: 'other-pass',
        notes: '',
        createdAt: DateTime.utc(2026, 1, 1),
        updatedAt: DateTime.utc(2026, 1, 1),
      );
      when(() => mockRepository.listEntries())
          .thenAnswer((_) async => [unrelatedEntry]);
      await pumpWithContent(tester, [
        validProposal(),
        validProposal()..['targetEntryId'] = 'missing-id',
      ]);

      expectInvalidProposalShown();
      verifyNever(() => mockRepository.addEntry(
            site: any(named: 'site'),
            url: any(named: 'url'),
            username: any(named: 'username'),
            password: any(named: 'password'),
            notes: any(named: 'notes'),
            passkey: any(named: 'passkey'),
          ));
      verifyNever(() => mockRepository.updateEntry(
            any(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          ));
      verifyNever(() => mockPublishService.publish(
            any(),
            identityId: any(named: 'identityId'),
          ));
    });

    testWidgets(
        'lote com targetEntryId repetido é recusado inteiro antes do Approve',
        (tester) async {
      final existingEntry = VaultEntry(
        id: 'existing-id',
        site: 'old-site.example',
        url: '',
        username: 'old-username',
        password: 'old-password',
        notes: 'old-notes',
        createdAt: DateTime.utc(2026, 1, 1),
        updatedAt: DateTime.utc(2026, 1, 1),
      );
      when(() => mockRepository.listEntries())
          .thenAnswer((_) async => [existingEntry]);
      // Alvo repetido não adjacente, com uma criação no meio: o lote inteiro
      // é recusado (nem a entrada nova é criada nem o alvo é atualizado).
      await pumpWithContent(tester, [
        validProposal()
          ..['site'] = 'first-edit.example'
          ..['targetEntryId'] = 'existing-id',
        validProposal(),
        validProposal()
          ..['site'] = 'second-edit.example'
          ..['targetEntryId'] = 'existing-id',
      ]);

      expectInvalidProposalShown();
      verifyNever(() => mockRepository.listEntries());
      verifyNever(() => mockRepository.addEntry(
            site: any(named: 'site'),
            url: any(named: 'url'),
            username: any(named: 'username'),
            password: any(named: 'password'),
            notes: any(named: 'notes'),
            passkey: any(named: 'passkey'),
          ));
      verifyNever(() => mockRepository.updateEntry(
            any(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          ));
      verifyNever(() => mockPublishService.publish(
            any(),
            identityId: any(named: 'identityId'),
          ));
    });

    testWidgets(
        'lote com targetEntryId diferentes é aceito e atualiza cada entrada',
        (tester) async {
      final entryA = VaultEntry(
        id: 'id-a',
        site: 'old-a.example',
        url: '',
        username: 'old-a',
        password: 'old-pass-a',
        notes: 'old-notes-a',
        createdAt: DateTime.utc(2026, 1, 1),
        updatedAt: DateTime.utc(2026, 1, 1),
      );
      final entryB = VaultEntry(
        id: 'id-b',
        site: 'old-b.example',
        url: '',
        username: 'old-b',
        password: 'old-pass-b',
        notes: 'old-notes-b',
        createdAt: DateTime.utc(2026, 1, 1),
        updatedAt: DateTime.utc(2026, 1, 1),
      );
      when(() => mockRepository.listEntries())
          .thenAnswer((_) async => [entryA, entryB]);
      when(() => mockRepository.updateEntry(
            any(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          )).thenAnswer(
        (invocation) async => invocation.positionalArguments[0] as VaultEntry,
      );
      await pumpWithContent(tester, [
        validProposal()
          ..['site'] = 'new-a.example'
          ..['targetEntryId'] = 'id-a',
        validProposal()
          ..['site'] = 'new-b.example'
          ..['targetEntryId'] = 'id-b',
      ]);

      expect(find.text('Approve'), findsOneWidget);
      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      final updatedEntries = verify(() => mockRepository.updateEntry(
            captureAny(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          ))
          .captured
          .cast<VaultEntry>();
      expect(updatedEntries, hasLength(2));
      final updatedById = {for (final entry in updatedEntries) entry.id: entry};
      expect(updatedById.keys.toSet(), {'id-a', 'id-b'});
      expect(updatedById['id-a']!.site, 'new-a.example');
      expect(updatedById['id-a']!.username, 'alice');
      expect(updatedById['id-b']!.site, 'new-b.example');
      expect(updatedById['id-b']!.username, 'alice');
      verifyNever(() => mockRepository.addEntry(
            site: any(named: 'site'),
            url: any(named: 'url'),
            username: any(named: 'username'),
            password: any(named: 'password'),
            notes: any(named: 'notes'),
            passkey: any(named: 'passkey'),
          ));
      verify(() => mockPublishService.publish(
            smartAccountAddress,
            identityId: BigInt.one,
          )).called(1);
      expect(find.text('Saved'), findsOneWidget);
    });

    testWidgets(
        'lote com targetEntryId vazio repetido e ausente cria três entradas',
        (tester) async {
      // Dois alvos vazios não podem colidir entre si nem com alvo ausente
      // (a checagem de duplicata usa `existingEntryId`, normalizado para null).
      await pumpWithContent(tester, [
        validProposal()
          ..['site'] = 'empty-target-a.example'
          ..['targetEntryId'] = '',
        validProposal()
          ..['site'] = 'empty-target-b.example'
          ..['targetEntryId'] = '',
        validProposal()..['site'] = 'absent-target.example',
      ]);

      expect(find.text('Approve'), findsOneWidget);
      verifyNever(() => mockRepository.listEntries());
      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      for (final site in [
        'empty-target-a.example',
        'empty-target-b.example',
        'absent-target.example',
      ]) {
        verify(() => mockRepository.addEntry(
              site: site,
              url: '',
              username: 'alice',
              password: 'hunter2',
              notes: '',
              passkey: null,
            )).called(1);
      }
      verifyNever(() => mockRepository.updateEntry(
            any(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          ));
      expect(find.text('Saved'), findsOneWidget);
    });

    testWidgets(
        'lote misto (edição + criação) é aceito e persiste os dois',
        (tester) async {
      final existingEntry = VaultEntry(
        id: 'existing-id',
        site: 'old-site.example',
        url: '',
        username: 'old-username',
        password: 'old-password',
        notes: 'old-notes',
        createdAt: DateTime.utc(2026, 1, 1),
        updatedAt: DateTime.utc(2026, 1, 1),
      );
      when(() => mockRepository.listEntries())
          .thenAnswer((_) async => [existingEntry]);
      when(() => mockRepository.updateEntry(
            any(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          )).thenAnswer(
        (invocation) async => invocation.positionalArguments[0] as VaultEntry,
      );
      await pumpWithContent(tester, [
        validProposal()
          ..['site'] = 'edited.example'
          ..['targetEntryId'] = 'existing-id',
        validProposal()..['site'] = 'created.example',
      ]);

      expect(find.text('Approve'), findsOneWidget);
      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      final updatedEntries = verify(() => mockRepository.updateEntry(
            captureAny(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          ))
          .captured
          .cast<VaultEntry>();
      expect(updatedEntries, hasLength(1));
      expect(updatedEntries.single.id, 'existing-id');
      expect(updatedEntries.single.site, 'edited.example');
      verify(() => mockRepository.addEntry(
            site: 'created.example',
            url: '',
            username: 'alice',
            password: 'hunter2',
            notes: '',
            passkey: null,
          )).called(1);
      verify(() => mockPublishService.publish(
            smartAccountAddress,
            identityId: BigInt.one,
          )).called(1);
      expect(find.text('Saved'), findsOneWidget);
    });

    testWidgets('targetEntryId vazio continua criando entrada nova',
        (tester) async {
      await pumpWithContent(
        tester,
        validProposal()..['targetEntryId'] = '',
      );

      expect(
        find.text('TruthID Extension wants to save a new credential'),
        findsOneWidget,
      );
      verifyNever(() => mockRepository.listEntries());
      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      verify(() => mockRepository.addEntry(
            site: 'example.com',
            url: '',
            username: 'alice',
            password: 'hunter2',
            notes: '',
            passkey: null,
          )).called(1);
      verifyNever(() => mockRepository.updateEntry(
            any(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          ));
      expect(find.text('Saved'), findsOneWidget);
    });

    testWidgets(
        'falha ao ler o vault no recebimento não prende a tela e o Approve '
        'refaz a checagem', (tester) async {
      final existingEntry = VaultEntry(
        id: 'existing-id',
        site: 'old-site.example',
        url: '',
        username: 'old-username',
        password: 'old-password',
        notes: 'old-notes',
        createdAt: DateTime.utc(2026, 1, 1),
        updatedAt: DateTime.utc(2026, 1, 1),
      );
      var listEntriesCalls = 0;
      when(() => mockRepository.listEntries()).thenAnswer((_) async {
        listEntriesCalls++;
        if (listEntriesCalls == 1) throw Exception('vault read failed');
        return [existingEntry];
      });
      when(() => mockRepository.updateEntry(
            any(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          )).thenAnswer(
        (invocation) async => invocation.positionalArguments[0] as VaultEntry,
      );
      await pumpWithContent(
        tester,
        validProposal()..['targetEntryId'] = 'existing-id',
      );

      expect(find.text('Invalid proposal received.'), findsNothing);
      expect(find.text('Approve'), findsOneWidget);
      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      verify(() => mockRepository.updateEntry(
            any(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          )).called(1);
      verify(() => mockRepository.listEntries()).called(2);
      expect(find.text('Saved'), findsOneWidget);
    });

    testWidgets(
        'retry de lote com update já persistido ignora o alvo sumido no '
        'hasMissingTarget e atualiza só o pendente', (tester) async {
      final entryA = VaultEntry(
        id: 'id-a',
        site: 'old-a.example',
        url: '',
        username: 'old-a',
        password: 'old-pass-a',
        notes: 'old-notes-a',
        createdAt: DateTime.utc(2026, 1, 1),
        updatedAt: DateTime.utc(2026, 1, 1),
      );
      final entryB = VaultEntry(
        id: 'id-b',
        site: 'old-b.example',
        url: '',
        username: 'old-b',
        password: 'old-pass-b',
        notes: 'old-notes-b',
        createdAt: DateTime.utc(2026, 1, 1),
        updatedAt: DateTime.utc(2026, 1, 1),
      );
      // 1ª leitura: validação do recebimento; 2ª: hasMissingTarget da 1ª
      // tentativa (A e B existem); 3ª: retry, já sem o alvo de A (persistido).
      var listEntriesCalls = 0;
      when(() => mockRepository.listEntries()).thenAnswer((_) async {
        listEntriesCalls++;
        return listEntriesCalls <= 2 ? [entryA, entryB] : [entryB];
      });
      // 1ª tentativa: atualiza A e falha ao atualizar B; retry: só B.
      var updateAttempts = 0;
      when(() => mockRepository.updateEntry(
            any(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          )).thenAnswer(
        (invocation) async {
          updateAttempts++;
          if (updateAttempts == 2) throw Exception('disk full');
          return invocation.positionalArguments[0] as VaultEntry;
        },
      );
      await pumpWithContent(tester, [
        validProposal()
          ..['site'] = 'edited-a.example'
          ..['targetEntryId'] = 'id-a',
        validProposal()
          ..['site'] = 'edited-b.example'
          ..['targetEntryId'] = 'id-b',
      ]);

      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(find.text('Try again'), findsOneWidget);
      // A 1ª falha veio do updateEntry(B) (disk full), não do hasMissingTarget.
      expect(find.textContaining('disk full'), findsOneWidget);
      expect(find.text('Invalid proposal received.'), findsNothing);
      await tester.tap(find.text('Try again'));
      await tester.pumpAndSettle();

      expect(find.text('Saved'), findsOneWidget);
      expect(updateAttempts, 3);
      final updated = verify(() => mockRepository.updateEntry(
            captureAny(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          ))
          .captured
          .cast<VaultEntry>();
      expect(
        updated.map((e) => (e.id, e.site, e.username)).toList(),
        [
          ('id-a', 'edited-a.example', 'alice'),
          ('id-b', 'edited-b.example', 'alice'),
          ('id-b', 'edited-b.example', 'alice'),
        ],
      );
      expect(listEntriesCalls, 3);
      verify(() => mockPublishService.publish(
            smartAccountAddress,
            identityId: BigInt.one,
          )).called(1);
      verifyNever(() => mockRepository.addEntry(
            site: any(named: 'site'),
            url: any(named: 'url'),
            username: any(named: 'username'),
            password: any(named: 'password'),
            notes: any(named: 'notes'),
            passkey: any(named: 'passkey'),
          ));
    });
  });

  group('sync em lote (P29)', () {
    Future<Uint8List> encryptBatch(List<Map<String, dynamic>> proposals) async {
      final key = deriveVaultEditContentKey(testSessionId);
      final plaintext = Uint8List.fromList(utf8.encode(jsonEncode(proposals)));
      return encryptVaultEditContent(plaintext, key);
    }

    final proposalA = {
      'site': 'one.com',
      'url': '',
      'username': 'alice',
      'password': 'hunter2',
      'notes': '',
    };
    final proposalB = {
      'site': 'two.com',
      'url': '',
      'username': 'bob',
      'password': 'hunter3',
      'notes': '',
    };

    testWidgets(
        'conteúdo cifrado como lista mostra título pluralizado e uma card por proposta',
        (tester) async {
      final encrypted = await encryptBatch([proposalA, proposalB]);
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => encrypted);

      await pumpAndOpen(tester, validPayload());

      expect(
        find.text('TruthID Extension wants to save 2 new credentials'),
        findsOneWidget,
      );
      expect(find.text('one.com'), findsOneWidget);
      expect(find.text('two.com'), findsOneWidget);
      expect(find.text('alice'), findsOneWidget);
      expect(find.text('bob'), findsOneWidget);
    });

    testWidgets('approve persiste as duas entradas e publica uma vez só',
        (tester) async {
      final encrypted = await encryptBatch([proposalA, proposalB]);
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => encrypted);

      await pumpAndOpen(tester, validPayload());
      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      verify(() => mockRepository.addEntry(
            site: 'one.com',
            url: '',
            username: 'alice',
            password: 'hunter2',
            notes: '',
            passkey: null,
          )).called(1);
      verify(() => mockRepository.addEntry(
            site: 'two.com',
            url: '',
            username: 'bob',
            password: 'hunter3',
            notes: '',
            passkey: null,
          )).called(1);
      // 1 pin + 1 UserOperation pra N entradas, não N publishes — é isso que
      // faz "sync em lote" reduzir custo de gas, ver doc comment da tela.
      verify(() => mockPublishService.publish(
            smartAccountAddress,
            identityId: BigInt.one,
          )).called(1);
      expect(find.text('Saved'), findsOneWidget);
    });

    testWidgets(
        'retry depois de addEntry parcial não duplica a entrada já persistida',
        (tester) async {
      // Mesma ideia do teste equivalente de item único (ver grupo "fase 2 —
      // Approve"): a 1ª tentativa persiste as duas entradas (addEntry roda
      // pras duas, sem erro) mas falha depois, no publish() — um retry deve
      // pular o loop de addEntry inteiro (_persisted já cobre os 2
      // índices) e só tentar publish() de novo.
      final encrypted = await encryptBatch([proposalA, proposalB]);
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => encrypted);

      var publishCallCount = 0;
      when(() => mockPublishService.publish(
            any(),
            identityId: any(named: 'identityId'),
          )).thenAnswer((_) async {
        publishCallCount++;
        if (publishCallCount == 1) throw Exception('bundler timeout');
        return const VaultPublishResult(
          cid: 'bafy123',
          contentHash: '0xhash',
        );
      });

      await pumpAndOpen(tester, validPayload());
      await tester.ensureVisible(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(find.text('Try again'), findsOneWidget);

      await tester.tap(find.text('Try again'));
      await tester.pumpAndSettle();

      expect(find.text('Saved'), findsOneWidget);
      verify(() => mockRepository.addEntry(
            site: 'one.com',
            url: '',
            username: 'alice',
            password: 'hunter2',
            notes: '',
            passkey: null,
          )).called(1);
      verify(() => mockRepository.addEntry(
            site: 'two.com',
            url: '',
            username: 'bob',
            password: 'hunter3',
            notes: '',
            passkey: null,
          )).called(1);
      expect(publishCallCount, 2);
    });

    testWidgets(
        'objeto único (sem lista) continua funcionando — SDK Dart ainda '
        'manda uma proposta por sessão', (tester) async {
      final encrypted = await encryptProposal(proposalA);
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => encrypted);

      await pumpAndOpen(tester, validPayload());

      expect(find.text('TruthID Extension wants to save a new credential'),
          findsOneWidget);
      expect(find.text('one.com'), findsOneWidget);
    });
  });

  group('o que a aprovação vai substituir (P160.29)', () {
    const newTitle = 'TruthID Extension wants to save a new credential';
    const editTitle = 'TruthID Extension wants to save changes to your vault';
    const changedNotice = 'An entry changed while this request was open. '
        'Nothing was saved in this attempt. Check and approve again.';

    VaultEntry stored(
      String id, {
      String password = 'old-pass',
      int day = 1,
    }) =>
        VaultEntry(
          id: id,
          site: 'example.com',
          url: '',
          username: 'alice',
          password: password,
          notes: 'old note',
          createdAt: DateTime.utc(2026, 1, 1),
          updatedAt: DateTime.utc(2026, 1, day),
        );

    // Proposta igual à entrada guardada, a menos dos campos informados.
    Map<String, dynamic> edit(
      String id, [
      Map<String, dynamic> changes = const {},
    ]) =>
        {
          'site': 'example.com',
          'url': '',
          'username': 'alice',
          'password': 'old-pass',
          'notes': 'old note',
          'targetEntryId': id,
          ...changes,
        };

    final creation = {
      'site': 'new.example',
      'url': '',
      'username': 'bob',
      'password': 'pw',
      'notes': '',
    };

    late List<VaultEntry> vault;

    setUp(() {
      vault = [stored('id-a'), stored('id-b')];
      when(() => mockRepository.listEntries()).thenAnswer((_) async => vault);
      when(() => mockRepository.updateEntry(
            any(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          )).thenAnswer(
          (invocation) async =>
              invocation.positionalArguments[0] as VaultEntry);
    });

    Future<void> open(
        WidgetTester tester, List<Map<String, dynamic>> proposals) async {
      final key = deriveVaultEditContentKey(testSessionId);
      final encrypted = await encryptVaultEditContent(
          Uint8List.fromList(utf8.encode(jsonEncode(proposals))), key);
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => encrypted);
      await pumpAndOpen(tester, validPayload());
    }

    Future<void> tapButton(WidgetTester tester, String label) async {
      await tester.ensureVisible(find.text(label));
      await tester.tap(find.text(label));
      await tester.pumpAndSettle();
    }

    void verifyNothingPublished() => verifyNever(() => mockPublishService
        .publish(any(), identityId: any(named: 'identityId')));

    void verifyPublishedOnce() => verify(() => mockPublishService.publish(
          smartAccountAddress,
          identityId: BigInt.one,
        )).called(1);

    List<String> updatedIds() =>
        verify(() => mockRepository.updateEntry(
            captureAny(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          ))
            .captured
            .cast<VaultEntry>()
            .map((e) => e.id)
            .toList();

    for (final (name, changes, fields) in [
      ('a senha', {'password': 'new-pass'}, 'Password'),
      (
        'URL e notas',
        {'url': 'https://example.com', 'notes': 'new note'},
        'URL, Notes'
      ),
      (
        'os cinco campos',
        {
          'site': 'other.example',
          'url': 'https://other.example',
          'username': 'carol',
          'password': 'new-pass',
          'notes': 'new note',
        },
        'Site, URL, Username, Password, Notes'
      ),
    ]) {
      testWidgets('edição que muda $name lista os campos', (tester) async {
        await open(tester, [edit('id-a', changes)]);
        expect(
            find.text('Will replace in the vault: $fields.'), findsOneWidget);
      });
    }

    testWidgets('edição igual à entrada diz que nada muda', (tester) async {
      await open(tester, [edit('id-a')]);
      expect(find.text('No field changes.'), findsOneWidget);
      expect(find.textContaining('Will replace'), findsNothing);
    });

    testWidgets('pedido só com entrada nova fica como antes', (tester) async {
      await open(tester, [creation]);
      expect(find.text(newTitle), findsOneWidget);
      expect(find.textContaining('Will replace'), findsNothing);
      expect(find.text('No field changes.'), findsNothing);
      expect(find.text("Couldn't compare with the vault."), findsNothing);
    });

    testWidgets('pedido com edição muda o título', (tester) async {
      await open(tester, [creation, edit('id-a')]);
      expect(find.text(editTitle), findsOneWidget);
    });

    testWidgets('lote com duas edições mostra a lista de cada cartão',
        (tester) async {
      await open(tester, [
        edit('id-a', {'password': 'new-pass'}),
        edit('id-b', {'notes': 'new note'}),
      ]);
      Finder inCard(int index, String text) => find.descendant(
          of: find.byType(Card).at(index), matching: find.text(text));
      expect(
          inCard(0, 'Will replace in the vault: Password.'), findsOneWidget);
      expect(inCard(1, 'Will replace in the vault: Notes.'), findsOneWidget);
    });

    testWidgets('o aviso da recusa fica acima dos cartões', (tester) async {
      await open(tester, [
        edit('id-a', {'notes': 'new note'})
      ]);
      vault = [stored('id-a', password: 'rotated', day: 2)];
      await tapButton(tester, 'Approve');

      expect(tester.getTopLeft(find.text(changedNotice)).dy,
          lessThan(tester.getTopLeft(find.byType(Card).first).dy));
    });

    testWidgets('lote parcial sem mudança: tentar de novo grava só o que falta',
        (tester) async {
      var attempts = 0;
      when(() => mockRepository.updateEntry(
            any(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          )).thenAnswer((invocation) async {
        if (++attempts == 2) throw Exception('disk full');
        return invocation.positionalArguments[0] as VaultEntry;
      });
      await open(tester, [
        edit('id-a', {'password': 'new-a'}),
        edit('id-b', {'notes': 'new note'}),
      ]);
      await tapButton(tester, 'Approve');
      expect(find.text('Failed to save and publish the changes: '
          'Exception: disk full'), findsOneWidget);

      vault = [stored('id-a', password: 'new-a', day: 2), stored('id-b')];
      await tapButton(tester, 'Try again');

      expect(find.text('Saved'), findsOneWidget);
      expect(updatedIds(), ['id-a', 'id-b', 'id-b']);
    });

    testWidgets(
        'edição já gravada que o cofre desfez volta a ser comparada, não diz já gravado',
        (tester) async {
      var publishes = 0;
      when(() => mockPublishService.publish(
            any(),
            identityId: any(named: 'identityId'),
          )).thenAnswer((_) async {
        if (++publishes == 1) throw Exception('bundler timeout');
        return const VaultPublishResult(cid: 'bafy123', contentHash: '0xhash');
      });
      await open(tester, [
        edit('id-a', {'password': 'new-pass'})
      ]);
      await tapButton(tester, 'Approve');

      // Uma sincronização trouxe de volta um cofre sem a gravação.
      vault = [stored('id-a', day: 3)];
      await tapButton(tester, 'Try again');

      expect(find.text(changedNotice), findsOneWidget);
      expect(
          find.text('Will replace in the vault: Password.'), findsOneWidget);
      expect(find.text('Already saved on this phone.'), findsNothing);
      expect(publishes, 1);

      await tapButton(tester, 'Approve');
      expect(find.text('Saved'), findsOneWidget);
      expect(updatedIds(), ['id-a', 'id-a']);
    });

    testWidgets(
        'sem a primeira comparação, gravação desfeita não é regravada sem mostrar',
        (tester) async {
      var reads = 0;
      when(() => mockRepository.listEntries()).thenAnswer((_) async {
        if (reads++ == 0) throw Exception('locked');
        return vault;
      });
      var publishes = 0;
      when(() => mockPublishService.publish(
            any(),
            identityId: any(named: 'identityId'),
          )).thenAnswer((_) async {
        if (++publishes == 1) throw Exception('bundler timeout');
        return const VaultPublishResult(cid: 'bafy123', contentHash: '0xhash');
      });
      await open(tester, [
        edit('id-a', {'password': 'new-pass'})
      ]);
      await tapButton(tester, 'Approve');

      vault = [stored('id-a', password: 'rotated', day: 3)];
      await tapButton(tester, 'Try again');

      expect(find.text(changedNotice), findsOneWidget);
      expect(
          find.text('Will replace in the vault: Password.'), findsOneWidget);
      expect(updatedIds(), ['id-a']);
      expect(publishes, 1);
    });

    testWidgets(
        'gravação desfeita para a versão que a tela mostrou é regravada direto',
        (tester) async {
      var publishes = 0;
      when(() => mockPublishService.publish(
            any(),
            identityId: any(named: 'identityId'),
          )).thenAnswer((_) async {
        if (++publishes == 1) throw Exception('bundler timeout');
        return const VaultPublishResult(cid: 'bafy123', contentHash: '0xhash');
      });
      await open(tester, [
        edit('id-a', {'password': 'new-pass'})
      ]);
      await tapButton(tester, 'Approve');
      // A sincronização trouxe de volta exatamente o que a pessoa viu.
      await tapButton(tester, 'Try again');

      expect(find.text('Saved'), findsOneWidget);
      expect(updatedIds(), ['id-a', 'id-a']);
    });

    testWidgets('entrada nova já gravada que sumiu é criada de novo',
        (tester) async {
      var publishes = 0;
      when(() => mockPublishService.publish(
            any(),
            identityId: any(named: 'identityId'),
          )).thenAnswer((_) async {
        if (++publishes == 1) throw Exception('bundler timeout');
        return const VaultPublishResult(cid: 'bafy123', contentHash: '0xhash');
      });
      await open(tester, [creation]);
      await tapButton(tester, 'Approve');

      // O `new-id` devolvido pelo `addEntry` não está neste cofre.
      await tapButton(tester, 'Try again');

      expect(find.text('Saved'), findsOneWidget);
      verify(() => mockRepository.addEntry(
            site: 'new.example',
            url: '',
            username: 'bob',
            password: 'pw',
            notes: '',
            passkey: null,
          )).called(2);
    });

    testWidgets('aprovar edição confirma alterações, não credencial nova',
        (tester) async {
      await open(tester, [
        edit('id-a', {'password': 'new-pass'})
      ]);
      await tapButton(tester, 'Approve');

      expect(find.text('Your changes were saved to your vault and published.'),
          findsOneWidget);
    });

    testWidgets('falha ao ler para comparar avisa e deixa aprovar',
        (tester) async {
      var reads = 0;
      when(() => mockRepository.listEntries()).thenAnswer((_) async {
        if (reads++ == 0) throw Exception('locked');
        return vault;
      });
      await open(tester, [
        edit('id-a', {'password': 'new-pass'})
      ]);
      expect(find.text("Couldn't compare with the vault."), findsOneWidget);

      await tapButton(tester, 'Approve');
      expect(find.text('Saved'), findsOneWidget);
      expect(updatedIds(), ['id-a']);
    });

    testWidgets(
        'entrada que muda com a tela aberta não é gravada; aprovar de novo grava',
        (tester) async {
      await open(tester, [
        creation,
        edit('id-a', {'notes': 'new note'}),
      ]);
      expect(find.text('Will replace in the vault: Notes.'), findsOneWidget);
      expect(find.text(changedNotice), findsNothing);

      vault = [stored('id-a', password: 'rotated', day: 2), stored('id-b')];
      await tapButton(tester, 'Approve');

      expect(find.text(changedNotice), findsOneWidget);
      expect(find.text('Will replace in the vault: Password, Notes.'),
          findsOneWidget);
      verifyNever(() => mockRepository.updateEntry(
            any(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          ));
      verifyNever(() => mockRepository.addEntry(
            site: any(named: 'site'),
            url: any(named: 'url'),
            username: any(named: 'username'),
            password: any(named: 'password'),
            notes: any(named: 'notes'),
            passkey: any(named: 'passkey'),
          ));
      verifyNothingPublished();

      await tapButton(tester, 'Approve');
      expect(find.text('Saved'), findsOneWidget);
      expect(updatedIds(), ['id-a']);
      verifyPublishedOnce();
    });

    testWidgets(
        'lote parcial: entrada pendente que muda é recusada e a gravada diz já gravado',
        (tester) async {
      var attempts = 0;
      when(() => mockRepository.updateEntry(
            any(),
            expectedUpdatedAt: any(named: 'expectedUpdatedAt'),
          )).thenAnswer((invocation) async {
        if (++attempts == 2) throw Exception('disk full');
        return invocation.positionalArguments[0] as VaultEntry;
      });
      await open(tester, [
        edit('id-a', {'password': 'new-a'}),
        edit('id-b', {'notes': 'new note'}),
      ]);
      await tapButton(tester, 'Approve');
      expect(find.textContaining('disk full'), findsOneWidget);

      vault = [
        stored('id-a', password: 'new-a', day: 2),
        stored('id-b', password: 'rotated', day: 2),
      ];
      await tapButton(tester, 'Try again');

      expect(find.text(changedNotice), findsOneWidget);
      expect(find.text('Already saved on this phone.'), findsOneWidget);
      expect(find.text('Will replace in the vault: Password, Notes.'),
          findsOneWidget);
      expect(attempts, 2);
      verifyNothingPublished();

      await tapButton(tester, 'Approve');
      expect(find.text('Saved'), findsOneWidget);
      expect(updatedIds(), ['id-a', 'id-b', 'id-b']);
      verifyPublishedOnce();
    });

    testWidgets('falha só ao publicar: tentar de novo não regrava nem recusa',
        (tester) async {
      var publishes = 0;
      when(() => mockPublishService.publish(
            any(),
            identityId: any(named: 'identityId'),
          )).thenAnswer((_) async {
        if (++publishes == 1) throw Exception('bundler timeout');
        return const VaultPublishResult(cid: 'bafy123', contentHash: '0xhash');
      });
      await open(tester, [
        edit('id-a', {'password': 'new-pass'})
      ]);
      await tapButton(tester, 'Approve');
      vault = [stored('id-a', password: 'new-pass', day: 2), stored('id-b')];
      await tapButton(tester, 'Try again');

      expect(find.text('Saved'), findsOneWidget);
      expect(publishes, 2);
      expect(updatedIds(), ['id-a']);
    });

    test('os seis ARBs têm as chaves novas', () {
      const keys = [
        'vaultEditApprovalScreenEditTitle',
        'vaultEditApprovalScreenUrlLabel',
        'vaultEditApprovalScreenNotesLabel',
        'vaultEditApprovalScreenListSeparator',
        'vaultEditApprovalScreenWillReplace',
        'vaultEditApprovalScreenNoChange',
        'vaultEditApprovalScreenCompareFailed',
        'vaultEditApprovalScreenChangedWhileOpen',
        'vaultEditApprovalScreenChangedWhileSaving',
        'vaultEditApprovalScreenAlreadySaved',
        'vaultEditApprovalScreenEditDoneMessage',
        'vaultEditApprovalScreenErrorEditSaveFailed',
      ];
      for (final locale in ['en', 'es', 'pt', 'pt_BR', 'zh', 'zh_CN']) {
        final arb = jsonDecode(
                File('lib/l10n/arb/app_$locale.arb').readAsStringSync())
            as Map<String, dynamic>;
        expect(arb.keys, containsAll(keys), reason: locale);
      }
    });
  });

  group('fase 2 — Reject', () {
    testWidgets('nunca persiste nem publica, só volta', (tester) async {
      final encrypted = await encryptProposal({
        'id': 'proposal-1',
        'site': 'example.com',
        'url': '',
        'username': 'alice',
        'password': 'hunter2',
        'notes': '',
        'createdAtMs': 0,
      });
      when(() => mockLanServer.receiveOnce(
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => encrypted);

      await pumpAndOpen(tester, validPayload());

      await tester.ensureVisible(find.text('Reject'));
      await tester.tap(find.text('Reject'));
      await tester.pumpAndSettle();

      verifyNever(() => mockRepository.addEntry(
            site: any(named: 'site'),
            url: any(named: 'url'),
            username: any(named: 'username'),
            password: any(named: 'password'),
            notes: any(named: 'notes'),
            passkey: any(named: 'passkey'),
          ));
      verifyNever(() => mockPublishService.publish(
            any(),
            identityId: any(named: 'identityId'),
          ));
      expect(find.text('Home'), findsOneWidget);
    });
  });
}
