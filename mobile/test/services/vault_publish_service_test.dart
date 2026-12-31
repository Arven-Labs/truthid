import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mocktail/mocktail.dart';
import 'package:web3dart/crypto.dart' show keccak256, bytesToHex;
import 'package:web3dart/web3dart.dart' show EthereumAddress;

import 'package:truthid_mobile/services/arweave_client.dart';
import 'package:truthid_mobile/services/blockchain_service.dart';
import 'package:truthid_mobile/services/session_creator.dart';
import 'package:truthid_mobile/services/vault_cipher_service.dart';
import 'package:truthid_mobile/services/vault_history_check.dart';
import 'package:truthid_mobile/services/vault_publish_service.dart';
import 'package:truthid_mobile/services/vault_repository.dart';
import 'package:truthid_mobile/services/vault_storage_provider.dart';

class MockArweaveVaultPublisher extends Mock implements ArweaveVaultPublisher {}

class MockSessionCreator extends Mock implements SessionCreator {}

class MockBlockchainService extends Mock implements BlockchainService {}

// Cipher no-op — mesmo padrão de vault_repository_test.dart.
class _FakeCipherService extends VaultCipherService {
  @override
  Future<Uint8List> encrypt(Uint8List plaintext) async => plaintext;

  @override
  Future<Uint8List> decrypt(Uint8List blob) async => blob;
}

// Simula falha ao gravar o manifesto local (ex.: disco cheio).
class _FailingManifestRepository extends VaultRepository {
  bool failManifestSave = false;

  _FailingManifestRepository(String path)
      : super(cipherService: _FakeCipherService(), testPath: path);

  @override
  Future<void> saveLastManifest(VaultManifest manifest) async {
    if (failManifestSave) throw Exception('disco cheio');
    return super.saveLastManifest(manifest);
  }
}

// Provider de storage que só registra o que o VaultPublishService pediu e em
// que ordem — prova que o serviço não depende de Arweave (é o que deixa um
// provider Git entrar depois).
class _RecordingStorageProvider implements VaultStorageProvider {
  final List<String> calls;
  VaultPublishSnapshot? lastSnapshot;

  _RecordingStorageProvider(this.calls);

  @override
  Future<Uint8List> fetch(String pointer) async => Uint8List(0);

  @override
  Future<void> publishPendingDocuments() async => calls.add('documents');

  @override
  Future<StagedVaultPublish> publishVault(VaultPublishSnapshot snapshot) async {
    calls.add('publishVault');
    lastSnapshot = snapshot;
    return StagedVaultPublish(
      pointer: 'fake:pointer',
      contentHash: '0xfakehash',
      commitLocalState: () async => calls.add('commitLocalState'),
    );
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late Directory tempDir;
  late _FailingManifestRepository repo;
  late MockArweaveVaultPublisher mockArweavePublisher;
  late MockSessionCreator mockSessionCreator;
  late MockBlockchainService mockBlockchain;
  late VaultPublishService publishService;

  final smartAccountAddress =
      EthereumAddress.fromHex('0xabababababababababababababababababababab');
  final identityId = BigInt.one;
  VaultRef vaultRefAt(int version) => VaultRef(
        cid: 'ar://cid',
        contentHashHex: '0x${'00' * 32}',
        updatedAt: DateTime.fromMillisecondsSinceEpoch(0),
        version: version,
      );

  // markPublished()/pendingChanges() do VaultRepository usam
  // FlutterSecureStorage real (campo estático, não injetável) — mockar o
  // canal aqui pelo mesmo motivo de vault_key_service_test.dart (Sessão 98):
  // sem isso, trava/lança "Binding has not yet been initialized" fora do
  // ambiente real de app. Um Map em memória simula o storage real o
  // suficiente pra refletir o valor gravado numa leitura seguinte.
  const secureStorageChannel =
      MethodChannel('plugins.it_nomads.com/flutter_secure_storage');
  final fakeSecureStorage = <String, String>{};

  setUpAll(() {
    registerFallbackValue(smartAccountAddress);
    registerFallbackValue(Uint8List(0));
    registerFallbackValue(BigInt.zero);
  });

  setUp(() async {
    fakeSecureStorage.clear();
    TestWidgetsFlutterBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(secureStorageChannel, (call) async {
      switch (call.method) {
        case 'write':
          fakeSecureStorage[call.arguments['key']] = call.arguments['value'];
          return null;
        case 'read':
          return fakeSecureStorage[call.arguments['key']];
        default:
          return null;
      }
    });
    tempDir = await Directory.systemTemp.createTemp('vault_publish_test_');
    repo = _FailingManifestRepository('${tempDir.path}/vault.enc');
    mockArweavePublisher = MockArweaveVaultPublisher();
    mockSessionCreator = MockSessionCreator();
    mockBlockchain = MockBlockchainService();
    when(() => mockBlockchain.getVault(any()))
        .thenAnswer((_) async => vaultRefAt(0));

    // Defaults sãos pro caminho feliz (vault por-entrada: toda entrada nova
    // publica um blob próprio + o manifesto no final) — a maioria dos testes
    // não se importa com os valores específicos, só com o comportamento em
    // torno deles. Testes que precisam de um cid/hash específico (ou de uma
    // falha) sobrescrevem com o próprio `when()` depois deste `setUp`.
    when(() => mockArweavePublisher.publishVaultEntry(any())).thenAnswer((inv) async {
      final content = inv.positionalArguments.first as Uint8List;
      return ArweavePublishResult(
        cid: 'ar://DefaultEntryTxId',
        contentHash: bytesToHex(keccak256(content), include0x: true),
      );
    });
    when(() => mockArweavePublisher.publishManifest(any())).thenAnswer((inv) async {
      final content = inv.positionalArguments.first as Uint8List;
      return ArweavePublishResult(
        cid: 'ar://DefaultManifestTxId',
        contentHash: bytesToHex(keccak256(content), include0x: true),
      );
    });

    publishService = VaultPublishService(
      sessionCreator: mockSessionCreator,
      blockchainService: mockBlockchain,
      repository: repo,
      arweavePublisher: mockArweavePublisher,
    );
  });

  tearDown(() async {
    TestWidgetsFlutterBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(secureStorageChannel, null);
    await tempDir.delete(recursive: true);
  });

  test('lança quando a wallet Arweave não está configurada', () async {
    // Precisa de vault local (mesmo guard de hasLocalVault() testado abaixo)
    // pra chegar de fato até a chamada do publisher, que é o que este teste
    // quer exercitar — a 1ª chamada de rede do caminho feliz é a publicação
    // da entrada em si.
    await repo.addEntry(site: 'github.com', username: 'fab', password: 'x');
    when(() => mockArweavePublisher.publishVaultEntry(any()))
        .thenThrow(Exception('nenhuma wallet Arweave configurada — gere ou importe uma antes de publicar'));

    await expectLater(
      publishService.publish(smartAccountAddress, identityId: identityId),
      throwsA(isA<Exception>()),
    );
  });

  test(
      'lança sem chamar o publisher quando não há vault local (device sem '
      'cache, ex: pareamento novo que falhou ao sincronizar) — mirror do '
      'guard já existente no Desktop (vault_publish, lib.rs)', () async {
    await expectLater(
      publishService.publish(smartAccountAddress, identityId: identityId),
      throwsA(isA<Exception>()),
    );

    verifyNever(() => mockArweavePublisher.publishVaultEntry(any()));
    verifyNever(() => mockArweavePublisher.publishManifest(any()));
    verifyNever(() => mockSessionCreator.updateVault(
          smartAccountAddress: any(named: 'smartAccountAddress'),
          cid: any(named: 'cid'),
          contentHashHex: any(named: 'contentHashHex'),
        ));
  });

  test('publica a entrada + o manifesto no Arweave, publica on-chain e marca a versão como publicada',
      () async {
    final entry = await repo.addEntry(site: 'github.com', username: 'fab', password: 'x');
    final versionBefore = await repo.currentVersion();

    when(() => mockArweavePublisher.publishVaultEntry(any())).thenAnswer((_) async =>
        const ArweavePublishResult(cid: 'ar://EntryTxId', contentHash: '0xentryhash'));
    when(() => mockArweavePublisher.publishManifest(any())).thenAnswer((_) async =>
        const ArweavePublishResult(cid: 'ar://TestTxId', contentHash: '0xabc123'));
    when(() => mockSessionCreator.updateVault(
          smartAccountAddress: any(named: 'smartAccountAddress'),
          cid: any(named: 'cid'),
          contentHashHex: any(named: 'contentHashHex'),
        )).thenAnswer((_) async => const SessionCreationResult(
          userOpHash: '0xUserOpHash',
          transactionHash: '0xTxHash',
        ));

    final result = await publishService.publish(smartAccountAddress, identityId: identityId);

    // O cid/hash devolvido e registrado on-chain é do MANIFESTO — o vault
    // inteiro nunca mais é publicado como um blob só.
    expect(result.cid, 'ar://TestTxId');
    expect(result.transactionHash, '0xTxHash');
    verify(() => mockArweavePublisher.publishVaultEntry(any())).called(1);
    verify(() => mockSessionCreator.updateVault(
          smartAccountAddress: smartAccountAddress,
          cid: 'ar://TestTxId',
          contentHashHex: '0xabc123',
        )).called(1);

    final manifest = await repo.loadLastManifest();
    expect(manifest, isNotNull);
    expect(manifest!.entries[entry.id]?.cid, 'ar://EntryTxId');

    expect(await repo.pendingChanges(), 0);
    expect(versionBefore, greaterThan(0));
  });

  test('não republica uma entrada que não mudou desde a última publicação (2ª publicação)',
      () async {
    when(() => mockSessionCreator.updateVault(
          smartAccountAddress: any(named: 'smartAccountAddress'),
          cid: any(named: 'cid'),
          contentHashHex: any(named: 'contentHashHex'),
        )).thenAnswer((_) async => const SessionCreationResult(userOpHash: '0xUserOpHash'));

    await repo.addEntry(site: 'a.com', username: 'u', password: 'p');
    await publishService.publish(smartAccountAddress, identityId: identityId);
    verify(() => mockArweavePublisher.publishVaultEntry(any())).called(1);

    // Nada mudou — só publica o manifesto de novo (barato, sem entrada nova
    // nem alterada), mesmo padrão de "não republica documento inalterado".
    // mocktail marca a chamada acima como verificada — verifyNever aqui
    // confere só chamadas NOVAS desde então (nenhuma esperada).
    await publishService.publish(smartAccountAddress, identityId: identityId);
    verifyNever(() => mockArweavePublisher.publishVaultEntry(any()));
    verify(() => mockArweavePublisher.publishManifest(any())).called(2);
  });

  test('pendingChanges reflete edições feitas depois da última publicação',
      () async {
    when(() => mockSessionCreator.updateVault(
          smartAccountAddress: any(named: 'smartAccountAddress'),
          cid: any(named: 'cid'),
          contentHashHex: any(named: 'contentHashHex'),
        )).thenAnswer((_) async => const SessionCreationResult(userOpHash: '0xUserOpHash'));

    await repo.addEntry(site: 'a.com', username: 'u', password: 'p');
    await publishService.publish(smartAccountAddress, identityId: identityId);
    expect(await repo.pendingChanges(), 0);

    await repo.addEntry(site: 'b.com', username: 'u', password: 'p');
    expect(await repo.pendingChanges(), 1);
  });

  test(
      'pendingChanges volta a 0 depois de favoritar e desfavoritar de volta '
      '(achado da Sessão 136: version bumpa duas vezes mas o conteúdo final '
      'é idêntico ao publicado)', () async {
    when(() => mockSessionCreator.updateVault(
          smartAccountAddress: any(named: 'smartAccountAddress'),
          cid: any(named: 'cid'),
          contentHashHex: any(named: 'contentHashHex'),
        )).thenAnswer((_) async => const SessionCreationResult(userOpHash: '0xUserOpHash'));

    final entry = await repo.addEntry(site: 'a.com', username: 'u', password: 'p');
    await publishService.publish(smartAccountAddress, identityId: identityId);
    expect(await repo.pendingChanges(), 0);

    await repo.setFavorite(entry.id, true);
    expect(await repo.pendingChanges(), 1);
    await repo.setFavorite(entry.id, false);

    expect(await repo.pendingChanges(), 0);
  });

  test(
      'pendingChanges: toggle cancela mesmo com outra pendência real no meio '
      '(achado da Sessão 139: fix da S138 só cancelava se o vault inteiro '
      'voltasse a bater com o publicado — com qualquer outra pendência real '
      'junto, caía no diff de version, que nunca cancela)', () async {
    when(() => mockSessionCreator.updateVault(
          smartAccountAddress: any(named: 'smartAccountAddress'),
          cid: any(named: 'cid'),
          contentHashHex: any(named: 'contentHashHex'),
        )).thenAnswer((_) async => const SessionCreationResult(userOpHash: '0xUserOpHash'));

    final entry = await repo.addEntry(site: 'a.com', username: 'u', password: 'p');
    await publishService.publish(smartAccountAddress, identityId: identityId);
    expect(await repo.pendingChanges(), 0);

    // Pendência real: nova entrada, nunca publicada.
    await repo.addEntry(site: 'b.com', username: 'u2', password: 'p2');
    expect(await repo.pendingChanges(), 1);

    await repo.setFavorite(entry.id, true);
    expect(await repo.pendingChanges(), 2);
    await repo.setFavorite(entry.id, false);

    expect(await repo.pendingChanges(), 1,
        reason: 'toggle deveria cancelar, sobrando só a entrada nova');
  });

  test(
      'edição feita durante a janela de publish (publish+on-chain) continua '
      'pendente depois — não é marcada como publicada por engano (M3, '
      'achado do /code-review high: markPublished tinha TOCTOU relendo o '
      'vault atual do disco em vez de usar o conteúdo que foi de fato '
      'publicado). Vault por-entrada: o mesmo cuidado agora também precisa '
      'valer pro snapshot capturado ANTES de publicar a entrada/manifesto, '
      'não só antes do updateVault.', () async {
    await repo.addEntry(site: 'a.com', username: 'u', password: 'p');

    // Simula a edição concorrente acontecendo enquanto o UserOperation
    // on-chain ainda está em voo — o mock só resolve depois que a nova
    // entrada já foi gravada no repositório real.
    when(() => mockSessionCreator.updateVault(
          smartAccountAddress: any(named: 'smartAccountAddress'),
          cid: any(named: 'cid'),
          contentHashHex: any(named: 'contentHashHex'),
        )).thenAnswer((_) async {
      await repo.addEntry(site: 'concurrent-edit.com', username: 'u2', password: 'p2');
      return const SessionCreationResult(userOpHash: '0xUserOpHash');
    });

    await publishService.publish(smartAccountAddress, identityId: identityId);

    expect(await repo.pendingChanges(), 1,
        reason: 'a edição concorrente nunca foi publicada on-chain — tem '
            'que continuar pendente, não sumir por causa do markPublished');
    // A edição concorrente também não deveria ter sido publicada como
    // entrada própria — só a entrada original ('a.com') existia quando o
    // diff/snapshot deste publish foi capturado.
    verify(() => mockArweavePublisher.publishVaultEntry(any())).called(1);
  });

  group('Fase 15.7 (documentos publicados separadamente)', () {
    setUp(() {
      when(() => mockSessionCreator.updateVault(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            cid: any(named: 'cid'),
            contentHashHex: any(named: 'contentHashHex'),
          )).thenAnswer((_) async => const SessionCreationResult(userOpHash: '0xUserOpHash'));
    });

    test('publica o conteúdo local de um documento novo e grava cid/contentHash na entrada', () async {
      final entry = await repo.addEntry(
        site: '', username: '', password: '',
        type: EntryType.document,
        document: const DocumentData(
          name: 'RG', fileName: 'rg.pdf', fileSizeBytes: 5, mimeType: 'application/pdf',
        ),
      );
      await repo.writeDocumentBlob(entry.id, Uint8List.fromList(utf8.encode('conteudo do rg')));

      when(() => mockArweavePublisher.publishDocument(any(), any(), any())).thenAnswer((_) async =>
          const ArweavePublishResult(cid: 'ar://DocTxId', contentHash: '0xdochash'));

      await publishService.publish(smartAccountAddress, identityId: identityId);

      verify(() => mockArweavePublisher.publishDocument(any(), 'rg.pdf', 'application/pdf'))
          .called(1);
      // A entrada em si (ponteiro pro documento) também vira um blob próprio
      // no Arweave, separado do conteúdo binário do documento.
      verify(() => mockArweavePublisher.publishVaultEntry(any())).called(1);
      verify(() => mockArweavePublisher.publishManifest(any())).called(1);
      final entries = await repo.listEntries();
      expect(entries.single.document?.cid, 'ar://DocTxId');
      expect(entries.single.document?.contentHash, '0xdochash');
    });

    test('não republica um documento cujo conteúdo local não mudou', () async {
      final entry = await repo.addEntry(
        site: '', username: '', password: '',
        type: EntryType.document,
        document: const DocumentData(
          name: 'RG', fileName: 'rg.pdf', fileSizeBytes: 5, mimeType: 'application/pdf',
        ),
      );
      final docBlob = await repo.writeDocumentBlob(
          entry.id, Uint8List.fromList(utf8.encode('conteudo do rg')));
      final existingHash = bytesToHex(keccak256(docBlob), include0x: true);
      await repo.setDocumentPinInfo(entry.id, cid: 'ar://AlreadyPublished', contentHash: existingHash);

      await publishService.publish(smartAccountAddress, identityId: identityId);

      // Só publica o conteúdo do documento se ele mudou — o cid/hash já
      // registrado (setDocumentPinInfo acima) não deveria ser rechamado
      // (economiza rede/upload). A entrada em si ainda vira um blob próprio
      // (1ª publicação dela nesse esquema).
      verifyNever(() => mockArweavePublisher.publishDocument(any(), any(), any()));
      verify(() => mockArweavePublisher.publishVaultEntry(any())).called(1);
      final entries = await repo.listEntries();
      expect(entries.single.document?.cid, 'ar://AlreadyPublished',
          reason: 'cid antigo deve ser preservado, não sobrescrito');
    });

    test('republica um documento cujo conteúdo local mudou desde a última publicação', () async {
      final entry = await repo.addEntry(
        site: '', username: '', password: '',
        type: EntryType.document,
        document: const DocumentData(
          name: 'RG', fileName: 'rg.pdf', fileSizeBytes: 5, mimeType: 'application/pdf',
        ),
      );
      await repo.setDocumentPinInfo(entry.id, cid: 'ar://OldTxId', contentHash: '0xoldhash');
      // Conteúdo local mudou depois da última publicação (ex: usuário trocou o arquivo).
      await repo.writeDocumentBlob(entry.id, Uint8List.fromList(utf8.encode('conteudo novo do rg')));

      when(() => mockArweavePublisher.publishDocument(any(), any(), any())).thenAnswer((_) async =>
          const ArweavePublishResult(cid: 'ar://NewTxId', contentHash: '0xnewhash'));

      await publishService.publish(smartAccountAddress, identityId: identityId);

      verify(() => mockArweavePublisher.publishDocument(any(), 'rg.pdf', 'application/pdf')).called(1);
      final entries = await repo.listEntries();
      expect(entries.single.document?.cid, 'ar://NewTxId');
    });
  });

  group('P92 — histórico do VaultRegistry', () {
    test(
        'no teto (1000) recusa sem subir nada ao Arweave, sem publicar on-chain '
        'e sem mexer no estado local', () async {
      await repo.addEntry(site: 'github.com', username: 'fab', password: 'x');
      final pendingBefore = await repo.pendingChanges();
      when(() => mockBlockchain.getVault(identityId))
          .thenAnswer((_) async => vaultRefAt(1000));

      await expectLater(
        publishService.publish(smartAccountAddress, identityId: identityId),
        throwsA(isA<VaultHistoryFullError>()),
      );

      verify(() => mockBlockchain.getVault(identityId)).called(1);
      verifyNever(() => mockArweavePublisher.publishVaultEntry(any()));
      verifyNever(() => mockArweavePublisher.publishManifest(any()));
      verifyNever(() => mockSessionCreator.updateVault(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            cid: any(named: 'cid'),
            contentHashHex: any(named: 'contentHashHex'),
          ));
      expect(await repo.pendingChanges(), pendingBefore);
    });

    test(
        '999 publicações ainda publica e a leitura do histórico vem ANTES de '
        'documentos e do upload', () async {
      await repo.addEntry(site: 'github.com', username: 'fab', password: 'x');
      final calls = <String>[];
      final provider = _RecordingStorageProvider(calls);
      when(() => mockBlockchain.getVault(identityId)).thenAnswer((_) async {
        calls.add('getVault');
        return vaultRefAt(999);
      });
      when(() => mockSessionCreator.updateVault(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            cid: any(named: 'cid'),
            contentHashHex: any(named: 'contentHashHex'),
          )).thenAnswer((_) async {
        calls.add('updateVault');
        return const SessionCreationResult(userOpHash: '0xop');
      });
      final service = VaultPublishService(
        sessionCreator: mockSessionCreator,
        blockchainService: mockBlockchain,
        repository: repo,
        storageProvider: provider,
      );

      await service.publish(smartAccountAddress, identityId: identityId);

      expect(calls,
          ['getVault', 'documents', 'publishVault', 'updateVault', 'commitLocalState']);
    });

    test('falha ao ler o histórico deixa publicar (fail-open)', () async {
      await repo.addEntry(site: 'github.com', username: 'fab', password: 'x');
      when(() => mockBlockchain.getVault(identityId))
          .thenThrow(Exception('RPC fora'));
      when(() => mockSessionCreator.updateVault(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            cid: any(named: 'cid'),
            contentHashHex: any(named: 'contentHashHex'),
          )).thenAnswer(
          (_) async => const SessionCreationResult(userOpHash: '0xop'));

      final result = await publishService.publish(
        smartAccountAddress,
        identityId: identityId,
      );

      expect(result.cid, isNotEmpty);
      verify(() => mockArweavePublisher.publishManifest(any())).called(1);
    });
  });

  group('provider de storage plugável', () {
    test(
        'usa o provider injetado: documentos → publicar → updateVault on-chain → '
        'só então grava o estado local', () async {
      await repo.addEntry(site: 'github.com', username: 'fab', password: 'x');
      final calls = <String>[];
      final provider = _RecordingStorageProvider(calls);
      when(() => mockSessionCreator.updateVault(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            cid: any(named: 'cid'),
            contentHashHex: any(named: 'contentHashHex'),
          )).thenAnswer((_) async {
        calls.add('updateVault');
        return const SessionCreationResult(userOpHash: '0xop', transactionHash: '0xtx');
      });
      final service = VaultPublishService(
        sessionCreator: mockSessionCreator,
        blockchainService: mockBlockchain,
        repository: repo,
        storageProvider: provider,
      );

      final result = await service.publish(
        smartAccountAddress,
        identityId: identityId,
      );

      expect(calls,
          ['documents', 'publishVault', 'updateVault', 'commitLocalState']);
      expect(result.cid, 'fake:pointer');
      expect(result.contentHash, '0xfakehash');
      verify(() => mockSessionCreator.updateVault(
            smartAccountAddress: smartAccountAddress,
            cid: 'fake:pointer',
            contentHashHex: '0xfakehash',
          )).called(1);
      // O vault ficou marcado como publicado (nada pendente).
      expect(await repo.pendingChanges(), 0);
    });

    test(
        'updateVault on-chain falha → commitLocalState não é chamado e o '
        'vault continua com pendências', () async {
      await repo.addEntry(site: 'github.com', username: 'fab', password: 'x');
      final calls = <String>[];
      when(() => mockSessionCreator.updateVault(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            cid: any(named: 'cid'),
            contentHashHex: any(named: 'contentHashHex'),
          )).thenThrow(Exception('bundler fora do ar'));
      final service = VaultPublishService(
        sessionCreator: mockSessionCreator,
        blockchainService: mockBlockchain,
        repository: repo,
        storageProvider: _RecordingStorageProvider(calls),
      );

      await expectLater(
          service.publish(smartAccountAddress, identityId: identityId),
          throwsA(isA<Exception>()));

      expect(calls, ['documents', 'publishVault']);
      expect(await repo.pendingChanges(), greaterThan(0));
    });

    test(
        'falha ao salvar o manifesto não faz o upload pago do manifesto nem o '
        'updateVault on-chain', () async {
      await repo.addEntry(site: 'github.com', username: 'fab', password: 'x');
      when(() => mockSessionCreator.updateVault(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            cid: any(named: 'cid'),
            contentHashHex: any(named: 'contentHashHex'),
          )).thenAnswer((_) async => const SessionCreationResult(
            userOpHash: '0xUserOpHash',
            transactionHash: '0xTxHash',
          ));
      repo.failManifestSave = true;

      await expectLater(
        publishService.publish(smartAccountAddress, identityId: identityId),
        throwsA(isA<Exception>()),
      );

      // A entrada já foi enviada (o ref é o que o manifesto guardaria), mas
      // o manifesto não foi publicado e o on-chain ficou intacto.
      verify(() => mockArweavePublisher.publishVaultEntry(any())).called(1);
      verifyNever(() => mockArweavePublisher.publishManifest(any()));
      verifyNever(() => mockSessionCreator.updateVault(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            cid: any(named: 'cid'),
            contentHashHex: any(named: 'contentHashHex'),
          ));
      expect(await repo.loadLastManifest(), isNull);
    });

    test(
        'falha no updateVault depois do upload deixa o manifesto local com os '
        'refs enviados e o cofre ainda pendente', () async {
      final entry = await repo.addEntry(
          site: 'github.com', username: 'fab', password: 'x');
      when(() => mockSessionCreator.updateVault(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            cid: any(named: 'cid'),
            contentHashHex: any(named: 'contentHashHex'),
          )).thenThrow(Exception('bundler fora do ar'));

      await expectLater(
        publishService.publish(smartAccountAddress, identityId: identityId),
        throwsA(isA<Exception>()),
      );

      final manifest = await repo.loadLastManifest();
      expect(manifest, isNotNull);
      expect(manifest!.entries[entry.id]?.cid, 'ar://DefaultEntryTxId');
      final cachedBlob = await repo.readEntryBlob(entry.id);
      expect(
        manifest.entries[entry.id]?.contentHash,
        bytesToHex(keccak256(cachedBlob!), include0x: true),
      );
      expect(await repo.pendingChanges(), greaterThan(0));
    });

    test(
        'próximo publish depois de falha no updateVault não ressuscita entrada '
        'apagada', () async {
      when(() => mockSessionCreator.updateVault(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            cid: any(named: 'cid'),
            contentHashHex: any(named: 'contentHashHex'),
          )).thenAnswer((_) async =>
          const SessionCreationResult(userOpHash: '0xUserOpHash'));

      final a = await repo.addEntry(
          site: 'a.com', username: 'fab', password: 'x');
      await publishService.publish(smartAccountAddress, identityId: identityId);

      final b = await repo.addEntry(
          site: 'b.com', username: 'fab', password: 'x');
      when(() => mockSessionCreator.updateVault(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            cid: any(named: 'cid'),
            contentHashHex: any(named: 'contentHashHex'),
          )).thenThrow(Exception('bundler fora do ar'));
      await expectLater(
        publishService.publish(smartAccountAddress, identityId: identityId),
        throwsA(isA<Exception>()),
      );
      expect(
        (await repo.loadLastManifest())!.entries.containsKey(b.id),
        isTrue,
      );

      await repo.deleteEntry(b.id);
      final c = await repo.addEntry(
          site: 'c.com', username: 'fab', password: 'x');
      final uploadedManifests = <Map<String, dynamic>>[];
      when(() => mockArweavePublisher.publishManifest(any())).thenAnswer((inv) async {
        final bytes = inv.positionalArguments.first as Uint8List;
        uploadedManifests.add(
            jsonDecode(utf8.decode(bytes.sublist(5))) as Map<String, dynamic>);
        return ArweavePublishResult(
          cid: 'ar://manifest-${uploadedManifests.length}',
          contentHash: bytesToHex(keccak256(bytes), include0x: true),
        );
      });
      when(() => mockSessionCreator.updateVault(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            cid: any(named: 'cid'),
            contentHashHex: any(named: 'contentHashHex'),
          )).thenAnswer((_) async =>
          const SessionCreationResult(userOpHash: '0xUserOpHash'));

      await publishService.publish(smartAccountAddress, identityId: identityId);

      expect(uploadedManifests, hasLength(1));
      final entries =
          uploadedManifests.single['entries'] as Map<String, dynamic>;
      expect(entries.keys, containsAll([a.id, c.id]));
      expect(entries.containsKey(b.id), isFalse);
    });

    test(
        'próximo publish depois de falha no updateVault reenvia entrada '
        'revertida em vez de reusar a ref velha', () async {
      when(() => mockSessionCreator.updateVault(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            cid: any(named: 'cid'),
            contentHashHex: any(named: 'contentHashHex'),
          )).thenAnswer((_) async =>
          const SessionCreationResult(userOpHash: '0xUserOpHash'));
      final uploadedEntries = <String>[];
      when(() => mockArweavePublisher.publishVaultEntry(any())).thenAnswer((inv) async {
        final content = inv.positionalArguments.first as Uint8List;
        uploadedEntries.add(utf8.decode(content));
        return ArweavePublishResult(
          cid: 'ar://entry-${uploadedEntries.length}',
          contentHash: bytesToHex(keccak256(content), include0x: true),
        );
      });

      final a = await repo.addEntry(
          site: 'a.com', username: 'fab', password: 'x');
      await publishService.publish(smartAccountAddress, identityId: identityId);
      final baselineRef = (await repo.loadLastManifest())!.entries[a.id]!;

      await repo.setFavorite(a.id, true);
      when(() => mockSessionCreator.updateVault(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            cid: any(named: 'cid'),
            contentHashHex: any(named: 'contentHashHex'),
          )).thenThrow(Exception('bundler fora do ar'));
      await expectLater(
        publishService.publish(smartAccountAddress, identityId: identityId),
        throwsA(isA<Exception>()),
      );
      final failedRef = (await repo.loadLastManifest())!.entries[a.id]!;
      expect(failedRef.contentHash, isNot(baselineRef.contentHash));

      // Volta ao conteúdo exato do snapshot publicado (setFavorite não muda
      // updatedAt): o diff contra o snapshot fica vazio e só C dispara o
      // publish — a ref antiga de A não pode ser reaproveitada.
      await repo.setFavorite(a.id, false);
      await repo.addEntry(site: 'c.com', username: 'fab', password: 'x');
      uploadedEntries.clear();
      final uploadedManifests = <Map<String, dynamic>>[];
      when(() => mockArweavePublisher.publishManifest(any())).thenAnswer((inv) async {
        final bytes = inv.positionalArguments.first as Uint8List;
        uploadedManifests.add(
            jsonDecode(utf8.decode(bytes.sublist(5))) as Map<String, dynamic>);
        return ArweavePublishResult(
          cid: 'ar://manifest-${uploadedManifests.length}',
          contentHash: bytesToHex(keccak256(bytes), include0x: true),
        );
      });
      when(() => mockSessionCreator.updateVault(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            cid: any(named: 'cid'),
            contentHashHex: any(named: 'contentHashHex'),
          )).thenAnswer((_) async =>
          const SessionCreationResult(userOpHash: '0xUserOpHash'));

      await publishService.publish(smartAccountAddress, identityId: identityId);

      expect(uploadedEntries, hasLength(2));
      final entries =
          uploadedManifests.single['entries'] as Map<String, dynamic>;
      final aRef = entries[a.id] as Map<String, dynamic>;
      expect(
        aRef['contentHash'],
        bytesToHex(keccak256(utf8.encode(uploadedEntries.first)), include0x: true),
      );
      expect(aRef['contentHash'], isNot(failedRef.contentHash));
    });

    test(
        'próximo publish depois de falha no updateVault reusa a ref da entrada '
        'inalterada e não paga o upload dela de novo', () async {
      final uploadedEntries = <String>[];
      when(() => mockArweavePublisher.publishVaultEntry(any())).thenAnswer((inv) async {
        final content = inv.positionalArguments.first as Uint8List;
        uploadedEntries.add(utf8.decode(content));
        return ArweavePublishResult(
          cid: 'ar://entry-${uploadedEntries.length}',
          contentHash: bytesToHex(keccak256(content), include0x: true),
        );
      });
      when(() => mockSessionCreator.updateVault(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            cid: any(named: 'cid'),
            contentHashHex: any(named: 'contentHashHex'),
          )).thenAnswer((_) async =>
          const SessionCreationResult(userOpHash: '0xUserOpHash'));

      await repo.addEntry(site: 'a.com', username: 'fab', password: 'x');
      await publishService.publish(smartAccountAddress, identityId: identityId);
      expect(uploadedEntries, hasLength(1));

      await repo.addEntry(site: 'b.com', username: 'fab', password: 'x');
      when(() => mockSessionCreator.updateVault(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            cid: any(named: 'cid'),
            contentHashHex: any(named: 'contentHashHex'),
          )).thenThrow(Exception('bundler fora do ar'));
      await expectLater(
        publishService.publish(smartAccountAddress, identityId: identityId),
        throwsA(isA<Exception>()),
      );
      expect(uploadedEntries, hasLength(2), reason: 'B foi enviada uma vez');

      when(() => mockSessionCreator.updateVault(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            cid: any(named: 'cid'),
            contentHashHex: any(named: 'contentHashHex'),
          )).thenAnswer((_) async =>
          const SessionCreationResult(userOpHash: '0xUserOpHash'));

      await publishService.publish(smartAccountAddress, identityId: identityId);

      expect(uploadedEntries, hasLength(2),
          reason: 'B já tinha subido; o 2º publish só reenvia o manifesto');
      expect(await repo.pendingChanges(), 0);
    });

    test(
        'o snapshot entregue ao provider é o estado local capturado antes da '
        'publicação', () async {
      await repo.addEntry(site: 'github.com', username: 'fab', password: 'x');
      final provider = _RecordingStorageProvider(<String>[]);
      when(() => mockSessionCreator.updateVault(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            cid: any(named: 'cid'),
            contentHashHex: any(named: 'contentHashHex'),
          )).thenAnswer((_) async => const SessionCreationResult(userOpHash: '0xop', transactionHash: '0xtx'));
      final service = VaultPublishService(
        sessionCreator: mockSessionCreator,
        blockchainService: mockBlockchain,
        repository: repo,
        storageProvider: provider,
      );

      await service.publish(smartAccountAddress, identityId: identityId);

      final snap = provider.lastSnapshot!;
      expect(snap.entries.map((e) => e.site), ['github.com']);
      expect(snap.version, await repo.currentVersion());
      expect(snap.rawBlob, isNotEmpty);
    });
  });
}
