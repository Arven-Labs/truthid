import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mocktail/mocktail.dart';
import 'package:web3dart/crypto.dart';

import 'package:truthid_mobile/services/blockchain_service.dart';
import 'package:truthid_mobile/services/device_key_service.dart';
import 'package:truthid_mobile/services/ipfs_gateway_client.dart';
import 'package:truthid_mobile/services/vault_cipher_service.dart';
import 'package:truthid_mobile/services/vault_key_service.dart';
import 'package:truthid_mobile/services/vault_repository.dart';
import 'package:truthid_mobile/services/vault_sync_service.dart';

class MockBlockchainService extends Mock implements BlockchainService {}

// Fallback pra `any()`/`captureAny()` sobre parâmetro do tipo
// BlockchainService (usado por `verifyNever(() =>
// mockKeyService.tryRecoverFromChain(any()))`) — nunca é interagido de
// verdade, só precisa existir pro mocktail registrar o tipo.
class _FakeBlockchainService extends Fake implements BlockchainService {}

class MockIpfsGatewayClient extends Mock implements IpfsGatewayClient {}

class MockVaultKeyService extends Mock implements VaultKeyService {}

class MockDeviceKeyService extends Mock implements DeviceKeyService {}

// Cipher no-op — mesma técnica de vault_repository_test.dart, testa a lógica
// de sync sem depender de chave real.
class _FakeCipherService extends VaultCipherService {
  @override
  Future<Uint8List> encrypt(Uint8List plaintext) async => plaintext;
  @override
  Future<Uint8List> decrypt(Uint8List blob) async => blob;
}

// Cipher que simula rotação de DEK: cada blob leva a etiqueta da chave que o
// cifrou e `decrypt` falha (como o AES-GCM real com chave errada) quando a
// etiqueta não bate com a chave ativa.
class _RotatingCipherService extends VaultCipherService {
  String key = 'K1';

  Uint8List _tag(Uint8List plaintext) =>
      Uint8List.fromList([...utf8.encode('$key:'), ...plaintext]);

  @override
  Future<Uint8List> encrypt(Uint8List plaintext) async => _tag(plaintext);

  @override
  Future<Uint8List> decrypt(Uint8List blob) async {
    final prefix = '$key:';
    final head = blob.length < prefix.length
        ? ''
        : utf8.decode(blob.sublist(0, prefix.length), allowMalformed: true);
    if (head != prefix) throw StateError('authentication failed');
    return Uint8List.sublistView(blob, prefix.length);
  }
}

// Falha a decifra uma única vez, como uma falha passageira do keystore.
class _FlakyCipherService extends _FakeCipherService {
  bool failNext = false;

  @override
  Future<Uint8List> decrypt(Uint8List blob) async {
    if (failNext) {
      failNext = false;
      throw StateError('authentication failed');
    }
    return blob;
  }
}

// Roda `afterManifest` entre a aplicação do manifesto e o resto do sync.
class _HookedRepository extends VaultRepository {
  Future<void> Function()? afterManifest;

  _HookedRepository(String path)
      : super(cipherService: _FakeCipherService(), testPath: path);

  @override
  Future<void> saveLastManifest(VaultManifest manifest) async {
    await super.saveLastManifest(manifest);
    await afterManifest?.call();
  }
}

Uint8List _plaintextBlob(List<Map<String, dynamic>> entries) {
  final json = jsonEncode({'version': 1, 'entries': entries});
  return Uint8List.fromList(utf8.encode(json));
}

// Blob de UMA entrada, no formato que writeEntryBlob/decryptEntryBlob
// produzem/consomem — com _FakeCipherService (passthrough), é só o JSON da
// entrada, sem cifra real por cima (mesma técnica de _plaintextBlob acima,
// que já não cifra o vault inteiro nestes testes).
Uint8List _plaintextEntryBlob(Map<String, dynamic> entryJson) =>
    Uint8List.fromList(utf8.encode(jsonEncode(entryJson)));

Map<String, dynamic> _entry(String site) => {
      'id': 'e-$site',
      'site': site,
      'url': '',
      'username': 'u',
      'password': 'p',
      'notes': '',
      'profiles': <String>[],
      'created_at': 1700000000,
      'updated_at': 1700000000,
    };

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late MockBlockchainService mockBlockchain;
  late MockIpfsGatewayClient mockGateway;
  late MockVaultKeyService mockKeyService;
  late MockDeviceKeyService mockDeviceKeyService;
  late Directory tempDir;
  late String vaultPath;
  late VaultRepository repository;
  late VaultSyncService syncService;

  final identityId = BigInt.one;
  final updatedAt = DateTime.fromMillisecondsSinceEpoch(1700000000000);
  final wrongHash =
      bytesToHex(Uint8List.fromList(List.filled(32, 0xff)), include0x: true);

  // pendingChanges()/markPublished() do VaultRepository usam
  // FlutterSecureStorage real (campo estático, não injetável) — mesmo mock
  // de vault_publish_service_test.dart (Sessão 98), necessário agora que
  // sync() também chama markPublished() (fix da Sessão 130).
  const secureStorageChannel =
      MethodChannel('plugins.it_nomads.com/flutter_secure_storage');
  final fakeSecureStorage = <String, String>{};

  setUpAll(() {
    registerFallbackValue(BigInt.one);
    registerFallbackValue(_FakeBlockchainService());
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
    mockBlockchain = MockBlockchainService();
    mockGateway = MockIpfsGatewayClient();
    mockKeyService = MockVaultKeyService();
    mockDeviceKeyService = MockDeviceKeyService();
    when(() => mockDeviceKeyService.getDeviceAddress())
        .thenAnswer((_) async => '0xMyDevice');
    tempDir = await Directory.systemTemp.createTemp('vault_sync_test_');
    vaultPath = '${tempDir.path}/vault.enc';
    repository = VaultRepository(
      cipherService: _FakeCipherService(),
      testPath: vaultPath,
    );
    syncService = VaultSyncService(
      blockchainService: mockBlockchain,
      gatewayClient: mockGateway,
      vaultKeyService: mockKeyService,
      repository: repository,
      deviceKeyService: mockDeviceKeyService,
    );

    when(() => mockKeyService.hasVaultKey()).thenAnswer((_) async => true);
  });

  tearDown(() async {
    TestWidgetsFlutterBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(secureStorageChannel, null);
    await tempDir.delete(recursive: true);
  });

  test('sem vault key — retorna noVaultKey sem chamar rede', () async {
    when(() => mockKeyService.hasVaultKey()).thenAnswer((_) async => false);

    final outcome = await syncService.sync(identityId);

    expect(outcome.status, VaultSyncStatus.noVaultKey);
    expect(outcome.entries, isEmpty);
    verifyNever(() => mockBlockchain.hasVault(any()));
    verifyNever(() => mockGateway.fetch(any()));
  });

  test(
      'já tem vault key — reconsulta deviceVaultKeys pra pegar rotação de '
      'DEK feita por outro device (achado do /plan de rotação)', () async {
    when(() => mockKeyService.tryRecoverFromChain(mockBlockchain))
        .thenAnswer((_) async => true);
    when(() => mockBlockchain.hasVault(identityId))
        .thenAnswer((_) async => false);

    await syncService.sync(identityId);

    verify(() => mockKeyService.tryRecoverFromChain(mockBlockchain)).called(1);
  });

  test(
      'reconsulta de deviceVaultKeys falha (offline) — sync segue com a '
      'chave já cacheada, não propaga o erro', () async {
    when(() => mockKeyService.tryRecoverFromChain(mockBlockchain))
        .thenThrow(Exception('network down'));
    when(() => mockBlockchain.hasVault(identityId))
        .thenAnswer((_) async => false);

    final outcome = await syncService.sync(identityId);

    expect(outcome.status, VaultSyncStatus.noVaultPublished);
  });

  test('sem vault key — não tenta reconsultar deviceVaultKeys', () async {
    when(() => mockKeyService.hasVaultKey()).thenAnswer((_) async => false);

    await syncService.sync(identityId);

    verifyNever(() => mockKeyService.tryRecoverFromChain(any()));
  });

  test('hasVault == false — retorna noVaultPublished', () async {
    when(() => mockBlockchain.hasVault(identityId))
        .thenAnswer((_) async => false);

    final outcome = await syncService.sync(identityId);

    expect(outcome.status, VaultSyncStatus.noVaultPublished);
    expect(outcome.entries, isEmpty);
  });

  test('hash bate — grava cache e retorna synced com as entradas decifradas',
      () async {
    final bytes = _plaintextBlob([_entry('example.com')]);
    final digest = bytesToHex(keccak256(bytes), include0x: true);

    when(() => mockBlockchain.hasVault(identityId))
        .thenAnswer((_) async => true);
    when(() => mockBlockchain.getVault(identityId)).thenAnswer((_) async =>
        VaultRef(
            cid: 'bafyTestCid',
            contentHashHex: digest,
            updatedAt: updatedAt,
            version: 1));
    when(() => mockGateway.fetch('bafyTestCid')).thenAnswer((_) async => bytes);

    final outcome = await syncService.sync(identityId);

    expect(outcome.status, VaultSyncStatus.synced);
    expect(outcome.vaultVersion, 1);
    expect(outcome.entries, hasLength(1));
    expect(outcome.entries.first.site, 'example.com');
    expect(await File(vaultPath).readAsBytes(), equals(bytes));
  });

  test(
      'hash não bate e não há cache prévio — syncFailedNoCache, nada é gravado',
      () async {
    final bytes = _plaintextBlob([_entry('example.com')]);

    when(() => mockBlockchain.hasVault(identityId))
        .thenAnswer((_) async => true);
    when(() => mockBlockchain.getVault(identityId)).thenAnswer((_) async =>
        VaultRef(
            cid: 'bafyTestCid',
            contentHashHex: wrongHash,
            updatedAt: updatedAt,
            version: 1));
    when(() => mockGateway.fetch('bafyTestCid')).thenAnswer((_) async => bytes);

    final outcome = await syncService.sync(identityId);

    expect(outcome.status, VaultSyncStatus.syncFailedNoCache);
    expect(outcome.entries, isEmpty);
    expect(await File(vaultPath).exists(), isFalse);
    // P51: `ref` já tinha sido lido on-chain quando o hash-check falhou —
    // dá pra saber que o cid é o esquema IPFS legado mesmo sem cache local.
    expect(outcome.legacyIpfsCid, isTrue);
  });

  test(
      'hash não bate, cid já no Arweave e não há cache prévio — syncFailedNoCache sem sinalizar legado',
      () async {
    final bytes = _plaintextBlob([_entry('example.com')]);

    when(() => mockBlockchain.hasVault(identityId))
        .thenAnswer((_) async => true);
    when(() => mockBlockchain.getVault(identityId)).thenAnswer((_) async =>
        VaultRef(
            cid: 'ar://someArweaveTxId',
            contentHashHex: wrongHash,
            updatedAt: updatedAt,
            version: 1));
    when(() => mockGateway.fetch('ar://someArweaveTxId'))
        .thenAnswer((_) async => bytes);

    final outcome = await syncService.sync(identityId);

    expect(outcome.status, VaultSyncStatus.syncFailedNoCache);
    // Prova que a detecção do P51 é real (olha o prefixo do cid), não um
    // `true` incondicional assim que `ref` existe.
    expect(outcome.legacyIpfsCid, isFalse);
  });

  test(
      'hash não bate mas há cache prévio — offlineUsingCache, cache antigo preservado',
      () async {
    // Popula um cache "válido" primeiro, de uma sincronização anterior.
    final cachedBytes = _plaintextBlob([_entry('example.com')]);
    await repository.overwriteCache(cachedBytes);

    final badBytes = _plaintextBlob([_entry('malicious.com')]);
    when(() => mockBlockchain.hasVault(identityId))
        .thenAnswer((_) async => true);
    when(() => mockBlockchain.getVault(identityId)).thenAnswer((_) async =>
        VaultRef(
            cid: 'bafyTestCid',
            contentHashHex: wrongHash,
            updatedAt: updatedAt,
            version: 2));
    when(() => mockGateway.fetch('bafyTestCid'))
        .thenAnswer((_) async => badBytes);

    final outcome = await syncService.sync(identityId);

    expect(outcome.status, VaultSyncStatus.offlineUsingCache);
    expect(outcome.vaultVersion, 2);
    expect(outcome.entries, hasLength(1));
    // Cache antigo, não o blob malicioso não verificado.
    expect(outcome.entries.first.site, 'example.com');
    expect(outcome.error, isNotNull);
    expect(await File(vaultPath).readAsBytes(), equals(cachedBytes));
  });

  test('falha de rede em getVault com cache prévio — cai pro cache',
      () async {
    final cachedBytes = _plaintextBlob([_entry('example.com')]);
    await repository.overwriteCache(cachedBytes);

    when(() => mockBlockchain.hasVault(identityId))
        .thenAnswer((_) async => true);
    when(() => mockBlockchain.getVault(identityId))
        .thenThrow(Exception('network down'));

    final outcome = await syncService.sync(identityId);

    expect(outcome.status, VaultSyncStatus.offlineUsingCache);
    expect(outcome.vaultVersion, isNull);
    expect(outcome.entries, hasLength(1));
  });

  test(
      'falha no fetch depois de ler getVault — fallback preserva o '
      'vaultVersion lido (para o aviso do P92 não sumir)', () async {
    final cachedBytes = _plaintextBlob([_entry('example.com')]);
    await repository.overwriteCache(cachedBytes);

    when(() => mockBlockchain.hasVault(identityId))
        .thenAnswer((_) async => true);
    when(() => mockBlockchain.getVault(identityId)).thenAnswer((_) async =>
        VaultRef(
            cid: 'ar://cid',
            contentHashHex: wrongHash,
            updatedAt: updatedAt,
            version: 900));
    when(() => mockGateway.fetch('ar://cid'))
        .thenThrow(Exception('gateway down'));

    final outcome = await syncService.sync(identityId);

    expect(outcome.status, VaultSyncStatus.offlineUsingCache);
    expect(outcome.vaultVersion, 900);
    expect(outcome.entries, hasLength(1));
  });

  test('falha de rede em hasVault com cache prévio — cai pro cache',
      () async {
    final cachedBytes = _plaintextBlob([_entry('example.com')]);
    await repository.overwriteCache(cachedBytes);

    when(() => mockBlockchain.hasVault(identityId))
        .thenThrow(Exception('network down'));

    final outcome = await syncService.sync(identityId);

    expect(outcome.status, VaultSyncStatus.offlineUsingCache);
    expect(outcome.entries, hasLength(1));
  });

  test(
      'cache local à frente do on-chain (mudanças pendentes não publicadas) — '
      'não sobrescreve nem busca no IPFS', () async {
    // Simula 2 edições locais feitas neste device (com permissão de escrita),
    // nunca publicadas.
    await repository.setDevicePermission('0xMyDevice', true);
    await repository.addEntry(site: 'local-only.com', username: 'u', password: 'p');
    await repository.addEntry(site: 'local-only-2.com', username: 'u', password: 'p');
    final localBlobBefore = await File(vaultPath).readAsBytes();

    when(() => mockBlockchain.hasVault(identityId))
        .thenAnswer((_) async => true);
    // On-chain está na versão 1 — atrás das 2 edições locais (version 2).
    when(() => mockBlockchain.getVault(identityId)).thenAnswer((_) async =>
        VaultRef(
            cid: 'bafyOldCid',
            contentHashHex: wrongHash,
            updatedAt: updatedAt,
            version: 1));

    final outcome = await syncService.sync(identityId);

    expect(outcome.status, VaultSyncStatus.synced);
    expect(outcome.vaultVersion, 1);
    expect(outcome.localConflict, isFalse);
    expect(outcome.entries.map((e) => e.site),
        containsAll(['local-only.com', 'local-only-2.com']));
    verifyNever(() => mockGateway.fetch(any()));
    expect(await File(vaultPath).readAsBytes(), equals(localBlobBefore));
  });

  test(
      'puxar versão mais nova de outro device marca como publicada — sem '
      '"pending changes" fantasma (bug real, Sessão 130)', () async {
    final bytes = _plaintextBlob([_entry('example.com')]);
    final digest = bytesToHex(keccak256(bytes), include0x: true);

    when(() => mockBlockchain.hasVault(identityId))
        .thenAnswer((_) async => true);
    when(() => mockBlockchain.getVault(identityId)).thenAnswer((_) async =>
        VaultRef(
            cid: 'bafyTestCid',
            contentHashHex: digest,
            updatedAt: updatedAt,
            version: 5));
    when(() => mockGateway.fetch('bafyTestCid')).thenAnswer((_) async => bytes);

    final outcome = await syncService.sync(identityId);

    expect(outcome.status, VaultSyncStatus.synced);
    expect(outcome.vaultVersion, 5);
    expect(outcome.localConflict, isFalse);
    expect(await repository.pendingChanges(), 0);
  });

  test(
      'local já nasce sincronizado com a versão on-chain (ex: recém-pareado) '
      '— marca como publicada, sem esperar um sync mais à frente', () async {
    // Simula um device que recebeu o vault via ECIES no pareamento, com o
    // mesmo conteúdo/versão que já está publicada on-chain, e nunca chamou
    // markPublished() localmente (nunca publicou nada por conta própria).
    final bytes = _plaintextBlob([_entry('example.com')]);
    await repository.overwriteCache(bytes);
    final localVersion = await repository.currentVersion();
    final digest = bytesToHex(keccak256(bytes), include0x: true);

    when(() => mockBlockchain.hasVault(identityId))
        .thenAnswer((_) async => true);
    when(() => mockBlockchain.getVault(identityId)).thenAnswer((_) async =>
        VaultRef(
            cid: 'bafyTestCid',
            contentHashHex: digest,
            updatedAt: updatedAt,
            version: localVersion));

    final outcome = await syncService.sync(identityId);

    expect(outcome.status, VaultSyncStatus.synced);
    expect(outcome.vaultVersion, localVersion);
    verifyNever(() => mockGateway.fetch(any()));
    expect(await repository.pendingChanges(), 0);
  });

  test(
      'device somente leitura com "mudanças pendentes" de sobra (import de '
      'backup) puxa a publicação nova e guarda cópia do vault local '
      '(bug real: celular preso com itens apagados e read-only)', () async {
    // Celular com backup importado: 2 itens que nunca foram publicados por
    // ele, contador de edições alto, e sem permissão de escrita.
    await repository.overwriteCache(Uint8List.fromList(utf8.encode(jsonEncode({
      'version': 28,
      'entries': [_entry('velho-1.com'), _entry('velho-2.com')],
    }))));
    expect(await repository.pendingChanges(), greaterThan(0));
    final localBlobBefore = await File(vaultPath).readAsBytes();

    // Desktop apagou tudo, deu can-write ao celular e publicou (chain na 6).
    final newBytes = Uint8List.fromList(utf8.encode(jsonEncode({
      'version': 30,
      'entries': <Map<String, dynamic>>[],
      'device_permissions': [
        {'pub_key': '0xMyDevice', 'can_write': true},
      ],
    })));
    final digest = bytesToHex(keccak256(newBytes), include0x: true);
    when(() => mockBlockchain.hasVault(identityId))
        .thenAnswer((_) async => true);
    when(() => mockBlockchain.getVault(identityId)).thenAnswer((_) async =>
        VaultRef(
            cid: 'bafyTestCid',
            contentHashHex: digest,
            updatedAt: updatedAt,
            version: 6));
    when(() => mockGateway.fetch('bafyTestCid'))
        .thenAnswer((_) async => newBytes);

    final outcome = await syncService.sync(identityId);

    expect(outcome.status, VaultSyncStatus.synced);
    expect(outcome.entries, isEmpty);
    expect(await repository.canWriteVault('0xMyDevice'), isTrue);
    expect(await repository.lastSyncedChainVersion(), 6);
    expect(await File('$vaultPath.before-sync').readAsBytes(),
        equals(localBlobBefore));
  });

  test(
      'P169/ADR 0004: device somente leitura com pendência e contador de '
      'publicações à frente continua puxando a chain (P105)', () async {
    await repository.overwriteCache(Uint8List.fromList(utf8.encode(jsonEncode({
      'version': 2,
      'entries': [_entry('velho.com')],
    }))));
    expect(await repository.pendingChanges(), greaterThan(0));
    final localBlobBefore = await File(vaultPath).readAsBytes();

    final newBytes = Uint8List.fromList(utf8.encode(jsonEncode({
      'version': 6,
      'entries': [_entry('novo.com')],
    })));
    when(() => mockBlockchain.hasVault(identityId))
        .thenAnswer((_) async => true);
    when(() => mockBlockchain.getVault(identityId)).thenAnswer((_) async =>
        VaultRef(
            cid: 'ar://published',
            contentHashHex: bytesToHex(keccak256(newBytes), include0x: true),
            updatedAt: updatedAt,
            version: 5));
    when(() => mockGateway.fetch('ar://published'))
        .thenAnswer((_) async => newBytes);

    final outcome = await syncService.sync(identityId);

    expect(outcome.status, VaultSyncStatus.synced);
    expect(outcome.localConflict, isFalse);
    expect(outcome.entries.map((e) => e.site), ['novo.com']);
    expect(await File('$vaultPath.before-sync').readAsBytes(),
        equals(localBlobBefore));
  });

  test(
      'P169/ADR 0004: com pendência local e o contador de publicações à frente '
      'do de edições, preserva a edição local, não aplica a chain e avisa',
      () async {
    await repository.setDevicePermission('0xMyDevice', true);
    await repository.addEntry(
        site: 'mine.com', username: 'u', password: 'p');
    final localVersion = await repository.currentVersion();
    final localBlobBefore = await File(vaultPath).readAsBytes();

    final remoteBytes = _plaintextBlob([_entry('chain.com')]);
    when(() => mockBlockchain.hasVault(identityId))
        .thenAnswer((_) async => true);
    when(() => mockBlockchain.getVault(identityId)).thenAnswer((_) async =>
        VaultRef(
            cid: 'ar://published',
            contentHashHex:
                bytesToHex(keccak256(remoteBytes), include0x: true),
            updatedAt: updatedAt,
            version: localVersion + 5));
    when(() => mockGateway.fetch(any())).thenAnswer((_) async => remoteBytes);

    final outcome = await syncService.sync(identityId);

    expect(outcome.status, VaultSyncStatus.synced);
    expect(outcome.localConflict, isTrue);
    expect(outcome.entries.map((e) => e.site), ['mine.com']);
    expect(await File(vaultPath).readAsBytes(), equals(localBlobBefore));
    expect(await repository.currentVersion(), localVersion);
    expect(await repository.pendingChanges(), greaterThan(0));
    expect(await repository.lastSyncedChainVersion(), 0);
    expect(File('$vaultPath.before-sync').existsSync(), isFalse);
    verifyNever(() => mockGateway.fetch(any()));
  });

  test(
      'P169/ADR 0004: pendência local com contadores empatados continua como '
      'estava (sem aviso e sem puxar a chain)', () async {
    await repository.setDevicePermission('0xMyDevice', true);
    await repository.addEntry(
        site: 'mine.com', username: 'u', password: 'p');
    final localVersion = await repository.currentVersion();
    final localBlobBefore = await File(vaultPath).readAsBytes();

    final remoteBytes = _plaintextBlob([_entry('chain.com')]);
    when(() => mockBlockchain.hasVault(identityId))
        .thenAnswer((_) async => true);
    when(() => mockBlockchain.getVault(identityId)).thenAnswer((_) async =>
        VaultRef(
            cid: 'ar://published',
            contentHashHex:
                bytesToHex(keccak256(remoteBytes), include0x: true),
            updatedAt: updatedAt,
            version: localVersion));

    final outcome = await syncService.sync(identityId);

    expect(outcome.status, VaultSyncStatus.synced);
    expect(outcome.localConflict, isFalse);
    expect(outcome.entries.map((e) => e.site), ['mine.com']);
    expect(await File(vaultPath).readAsBytes(), equals(localBlobBefore));
    expect(await repository.pendingChanges(), greaterThan(0));
    verifyNever(() => mockGateway.fetch(any()));
  });

  test(
      'device com permissão de escrita e mudanças pendentes NÃO é '
      'sobrescrito por uma publicação nova', () async {
    await repository.setDevicePermission('0xMyDevice', true);
    await repository.addEntry(site: 'meu-novo.com', username: 'u', password: 'p');
    final localBlobBefore = await File(vaultPath).readAsBytes();

    when(() => mockBlockchain.hasVault(identityId))
        .thenAnswer((_) async => true);
    when(() => mockBlockchain.getVault(identityId)).thenAnswer((_) async =>
        VaultRef(
            cid: 'bafyTestCid',
            contentHashHex: wrongHash,
            updatedAt: updatedAt,
            version: 1));

    final outcome = await syncService.sync(identityId);

    expect(outcome.entries.map((e) => e.site), contains('meu-novo.com'));
    verifyNever(() => mockGateway.fetch(any()));
    expect(await File(vaultPath).readAsBytes(), equals(localBlobBefore));
    expect(File('$vaultPath.before-sync').existsSync(), isFalse);
  });

  test(
      'versão local (edições) maior que a on-chain (publicações) não esconde '
      'uma publicação nova — só permissão mudou, sem pendência local '
      '(bug real: can-write do Desktop não chegava ao Mobile)', () async {
    // Vault puxado antes, com contador de edições do Desktop em 10, quando a
    // chain estava na publicação 3.
    final oldBytes = Uint8List.fromList(utf8.encode(jsonEncode({
      'version': 10,
      'entries': [_entry('example.com')],
    })));
    await repository.overwriteCache(oldBytes);
    await repository.markPublished(3, oldBytes);
    await repository.setLastSyncedChainVersion(3);

    // Desktop só concedeu can-write (edição 11) e publicou: chain na 4,
    // abaixo do contador local (10), mas à frente do último sync (3).
    final newBytes = Uint8List.fromList(utf8.encode(jsonEncode({
      'version': 11,
      'entries': [_entry('example.com')],
      'device_permissions': [
        {'pub_key': '0xAbC', 'can_write': true},
      ],
    })));
    final digest = bytesToHex(keccak256(newBytes), include0x: true);
    when(() => mockBlockchain.hasVault(identityId))
        .thenAnswer((_) async => true);
    when(() => mockBlockchain.getVault(identityId)).thenAnswer((_) async =>
        VaultRef(
            cid: 'bafyTestCid',
            contentHashHex: digest,
            updatedAt: updatedAt,
            version: 4));
    when(() => mockGateway.fetch('bafyTestCid'))
        .thenAnswer((_) async => newBytes);

    final outcome = await syncService.sync(identityId);

    expect(outcome.status, VaultSyncStatus.synced);
    expect(await repository.canWriteVault('0xabc'), isTrue);
    expect(await repository.pendingChanges(), 0);
    expect(await repository.lastSyncedChainVersion(), 4);
  });

  group('Vault por-entrada (manifesto remoto)', () {
    test(
        'cid on-chain aponta pra um manifesto — busca só a entrada referenciada e reconstrói o vault local',
        () async {
      final entryBytes = _plaintextEntryBlob(_entry('example.com'));
      final entryDigest = bytesToHex(keccak256(entryBytes), include0x: true);
      final manifest = VaultManifest(
        version: 1,
        vaultVersion: 1,
        entries: {
          'e-example.com':
              ManifestEntryRef(cid: 'entryCid1', contentHash: entryDigest, updatedAt: 1700000000),
        },
      );
      final manifestBlob = await repository.encryptManifestBlob(manifest);
      final manifestDigest = bytesToHex(keccak256(manifestBlob), include0x: true);

      when(() => mockBlockchain.hasVault(identityId)).thenAnswer((_) async => true);
      when(() => mockBlockchain.getVault(identityId)).thenAnswer((_) async => VaultRef(
          cid: 'ar://manifestTx1',
          contentHashHex: manifestDigest,
          updatedAt: updatedAt,
          version: 1));
      when(() => mockGateway.fetch('ar://manifestTx1')).thenAnswer((_) async => manifestBlob);
      when(() => mockGateway.fetch('entryCid1')).thenAnswer((_) async => entryBytes);

      final outcome = await syncService.sync(identityId);

      expect(outcome.status, VaultSyncStatus.synced);
      expect(outcome.vaultVersion, 1);
      expect(outcome.legacyIpfsCid, isFalse);
      expect(outcome.entries, hasLength(1));
      expect(outcome.entries.first.site, 'example.com');
      verify(() => mockGateway.fetch('entryCid1')).called(1);
    });

    test(
        'P169/ADR 0004: pendência local com contador de publicações à frente '
        'não baixa nem aplica um manifesto remoto', () async {
      await repository.setDevicePermission('0xMyDevice', true);
      await repository.addEntry(
          site: 'mine.com', username: 'u', password: 'p');
      final localVersion = await repository.currentVersion();
      final localBlobBefore = await File(vaultPath).readAsBytes();

      final manifest = VaultManifest(
        version: 1,
        vaultVersion: localVersion + 1,
        entries: {
          'e-chain.com': ManifestEntryRef(
              cid: 'entryCid', contentHash: wrongHash, updatedAt: 1700000000),
        },
      );
      final manifestBlob = await repository.encryptManifestBlob(manifest);
      final manifestDigest =
          bytesToHex(keccak256(manifestBlob), include0x: true);
      when(() => mockBlockchain.hasVault(identityId))
          .thenAnswer((_) async => true);
      when(() => mockBlockchain.getVault(identityId)).thenAnswer((_) async =>
          VaultRef(
              cid: 'ar://manifestTx',
              contentHashHex: manifestDigest,
              updatedAt: updatedAt,
              version: localVersion + 1));

      final outcome = await syncService.sync(identityId);

      expect(outcome.status, VaultSyncStatus.synced);
      expect(outcome.localConflict, isTrue);
      expect(outcome.entries.map((e) => e.site), ['mine.com']);
      expect(await File(vaultPath).readAsBytes(), equals(localBlobBefore));
      verifyNever(() => mockGateway.fetch(any()));
    });

    test(
        'entrada do manifesto com hash divergente cai no fallback SEM corromper o cache local existente',
        () async {
      // Cache local bom, de uma sincronização anterior — a asserção final
      // (achado rastreado nesta sessão: overwriteCache era chamado
      // incondicionalmente com o blob buscado, mesmo quando era um
      // manifesto que a decifra ia rejeitar logo em seguida) prova que esse
      // bug não pode mais acontecer: o caminho de manifesto nunca chama
      // overwriteCache.
      final goodCache = _plaintextBlob([_entry('good.com')]);
      await repository.overwriteCache(goodCache);

      final entryBytes = _plaintextEntryBlob(_entry('bad-entry.com'));
      final manifest = VaultManifest(
        version: 1,
        vaultVersion: 2,
        entries: {
          'e-bad-entry.com':
              ManifestEntryRef(cid: 'entryCid2', contentHash: wrongHash, updatedAt: 1700000000),
        },
      );
      final manifestBlob = await repository.encryptManifestBlob(manifest);
      final manifestDigest = bytesToHex(keccak256(manifestBlob), include0x: true);

      when(() => mockBlockchain.hasVault(identityId)).thenAnswer((_) async => true);
      when(() => mockBlockchain.getVault(identityId)).thenAnswer((_) async => VaultRef(
          cid: 'ar://manifestTx2',
          contentHashHex: manifestDigest,
          updatedAt: updatedAt,
          version: 2));
      when(() => mockGateway.fetch('ar://manifestTx2')).thenAnswer((_) async => manifestBlob);
      when(() => mockGateway.fetch('entryCid2')).thenAnswer((_) async => entryBytes);

      final outcome = await syncService.sync(identityId);

      expect(outcome.status, VaultSyncStatus.offlineUsingCache);
      expect(outcome.entries, hasLength(1));
      expect(outcome.entries.first.site, 'good.com');
      expect(
        await File(vaultPath).readAsBytes(),
        equals(goodCache),
        reason: 'cache local não pode ser corrompido por uma entrada de manifesto inválida',
      );
    });

    test(
        'manifesto novo com as mesmas entradas de antes — não busca nenhum blob de entrada de novo',
        () async {
      final entryBytes = _plaintextEntryBlob(_entry('example.com'));
      final entryDigest = bytesToHex(keccak256(entryBytes), include0x: true);
      final entryRef =
          ManifestEntryRef(cid: 'entryCid1', contentHash: entryDigest, updatedAt: 1700000000);

      final manifest1 =
          VaultManifest(version: 1, vaultVersion: 1, entries: {'e-example.com': entryRef});
      final manifestBlob1 = await repository.encryptManifestBlob(manifest1);
      final digest1 = bytesToHex(keccak256(manifestBlob1), include0x: true);

      when(() => mockBlockchain.hasVault(identityId)).thenAnswer((_) async => true);
      when(() => mockGateway.fetch('entryCid1')).thenAnswer((_) async => entryBytes);
      when(() => mockBlockchain.getVault(identityId)).thenAnswer((_) async => VaultRef(
          cid: 'ar://manifestTx1',
          contentHashHex: digest1,
          updatedAt: updatedAt,
          version: 1));
      when(() => mockGateway.fetch('ar://manifestTx1')).thenAnswer((_) async => manifestBlob1);

      final first = await syncService.sync(identityId);
      expect(first.status, VaultSyncStatus.synced);
      expect(first.vaultVersion, 1);

      // 2ª publicação: só profileNames mudou, a entrada continua com o
      // mesmo cid/contentHash de antes.
      final manifest2 = VaultManifest(
        version: 1,
        vaultVersion: 2,
        entries: {'e-example.com': entryRef},
        profileNames: const ['NovoPerfil'],
      );
      final manifestBlob2 = await repository.encryptManifestBlob(manifest2);
      final digest2 = bytesToHex(keccak256(manifestBlob2), include0x: true);
      when(() => mockBlockchain.getVault(identityId)).thenAnswer((_) async => VaultRef(
          cid: 'ar://manifestTx2',
          contentHashHex: digest2,
          updatedAt: updatedAt,
          version: 2));
      when(() => mockGateway.fetch('ar://manifestTx2')).thenAnswer((_) async => manifestBlob2);

      final second = await syncService.sync(identityId);

      expect(second.status, VaultSyncStatus.synced);
      expect(second.vaultVersion, 2);
      expect(second.entries, hasLength(1));
      expect(second.entries.first.site, 'example.com');
      expect(second.profileNames, ['NovoPerfil']);
      // A entrada não mudou de cid/contentHash — busca-la de novo seria
      // desperdício de rede (e de taxa, do lado de quem publica).
      verify(() => mockGateway.fetch('entryCid1')).called(1);
    });
  });

  test('falha de rede sem cache nenhum — syncFailedNoCache', () async {
    when(() => mockBlockchain.hasVault(identityId))
        .thenThrow(Exception('network down'));

    final outcome = await syncService.sync(identityId);

    expect(outcome.status, VaultSyncStatus.syncFailedNoCache);
    expect(outcome.entries, isEmpty);
    // `hasVault` falhou antes de `getVault` rodar — sem `ref`, não há como
    // saber se o cid é legado, então não deve sinalizar como tal.
    expect(outcome.legacyIpfsCid, isFalse);
  });

  test(
      'falha na migração de documento legado não descarta o cofre nem puxa a '
      'chain (P169/P160)', () async {
    final dir = await Directory('${tempDir.path}/legacy-mig').create();
    final legacyRepo = VaultRepository(
      cipherService: _FakeCipherService(),
      testPath: '${dir.path}/vault.enc',
    );
    final legacySync = VaultSyncService(
      blockchainService: mockBlockchain,
      gatewayClient: mockGateway,
      vaultKeyService: mockKeyService,
      repository: legacyRepo,
    );
    final legacyContent = utf8.encode('conteudo legado do RG');
    final legacyJson = jsonEncode({
      'version': 1,
      'entries': [
        {
          'id': 'doc1',
          'site': '', 'url': '', 'username': '', 'password': '', 'notes': '',
          'profiles': [],
          'type': 'document',
          'document': {
            'name': 'RG',
            'file_name': 'rg.pdf',
            'file_data': base64Encode(legacyContent),
            'file_size_bytes': legacyContent.length,
            'mime_type': 'application/pdf',
          },
          'created_at': 0,
          'updated_at': 0,
        }
      ],
    });
    await File('${dir.path}/vault.enc').writeAsBytes(utf8.encode(legacyJson));
    await File('${dir.path}/vault.enc.documents').writeAsString('bloqueio');
    final chain = _plaintextBlob([_entry('chain.com')]);
    when(() => mockBlockchain.hasVault(identityId)).thenAnswer((_) async => true);
    when(() => mockBlockchain.getVault(identityId)).thenAnswer((_) async =>
        VaultRef(
            cid: 'bafyChain',
            contentHashHex:
                bytesToHex(keccak256(chain), include0x: true),
            updatedAt: updatedAt,
            version: 1));
    when(() => mockGateway.fetch('bafyChain')).thenAnswer((_) async => chain);

    final outcome = await legacySync.sync(identityId);

    expect(outcome.status, VaultSyncStatus.syncFailedNoCache);
    expect(outcome.error, contains('FileSystemException'));
    verify(() => mockBlockchain.getVault(identityId)).called(1);
    expect(await File('${dir.path}/vault.enc').readAsString(),
        equals(legacyJson));
    expect(await File('${dir.path}/vault.enc.unreadable').exists(), isFalse);
    verifyNever(() => mockGateway.fetch(any()));
  });

  test(
      'cache local cifrado com a DEK antiga (rotação por outro device, P89) — '
      'separa o cache ilegível e puxa o vault novo do chain em vez de cair no '
      'fallback', () async {
    final cipher = _RotatingCipherService();
    final dir = await Directory('${tempDir.path}/rot').create();
    final rotRepo = VaultRepository(
      cipherService: cipher,
      testPath: '${dir.path}/vault.enc',
    );
    final rotSync = VaultSyncService(
      blockchainService: mockBlockchain,
      gatewayClient: mockGateway,
      vaultKeyService: mockKeyService,
      repository: rotRepo,
    );

    // Estado deste device antes da rotação: vault.enc + manifesto na K1.
    final oldVault = await cipher.encrypt(_plaintextBlob([_entry('old.com')]));
    await rotRepo.overwriteCache(oldVault);
    await rotRepo.saveLastManifest(VaultManifest(
      version: 1,
      vaultVersion: 1,
      entries: {
        'e-old.com': const ManifestEntryRef(
            cid: 'oldCid', contentHash: '0x00', updatedAt: 1700000000),
      },
    ));

    // Outro device rotaciona: este passa a ter a K2 (tryRecoverFromChain) e o
    // Desktop republicou tudo cifrado com a K2.
    cipher.key = 'K2';
    final entryBytes = await cipher.encrypt(_plaintextEntryBlob(_entry('new.com')));
    final entryDigest = bytesToHex(keccak256(entryBytes), include0x: true);
    final manifestBlob = await rotRepo.encryptManifestBlob(VaultManifest(
      version: 1,
      vaultVersion: 2,
      entries: {
        'e-new.com': ManifestEntryRef(
            cid: 'newCid', contentHash: entryDigest, updatedAt: 1700000000),
      },
    ));
    final manifestDigest = bytesToHex(keccak256(manifestBlob), include0x: true);

    when(() => mockBlockchain.hasVault(identityId)).thenAnswer((_) async => true);
    when(() => mockBlockchain.getVault(identityId)).thenAnswer((_) async => VaultRef(
        cid: 'ar://manifestTxRot',
        contentHashHex: manifestDigest,
        updatedAt: updatedAt,
        version: 2));
    when(() => mockGateway.fetch('ar://manifestTxRot'))
        .thenAnswer((_) async => manifestBlob);
    when(() => mockGateway.fetch('newCid')).thenAnswer((_) async => entryBytes);

    final outcome = await rotSync.sync(identityId);

    expect(outcome.status, VaultSyncStatus.synced);
    expect(outcome.entries, hasLength(1));
    expect(outcome.entries.first.site, 'new.com');
    // O vault antigo não foi perdido: fica guardado, byte a byte.
    expect(await File('${dir.path}/vault.enc.unreadable').readAsBytes(),
        equals(oldVault));
  });

  test(
      'rotação de DEK por outro device não apaga o bloco local de documento '
      'sem cid (P169)', () async {
    final cipher = _RotatingCipherService();
    final dir = await Directory('${tempDir.path}/rot-doc').create();
    final rotRepo = VaultRepository(
        cipherService: cipher, testPath: '${dir.path}/vault.enc');
    final rotSync = VaultSyncService(
      blockchainService: mockBlockchain,
      gatewayClient: mockGateway,
      vaultKeyService: mockKeyService,
      repository: rotRepo,
    );

    final doc = await rotRepo.addEntry(
      site: '',
      username: '',
      password: '',
      type: EntryType.document,
      document: const DocumentData(
        name: 'RG',
        fileName: 'rg.pdf',
        fileSizeBytes: 15,
        mimeType: 'application/pdf',
      ),
    );
    final localBlob = await rotRepo.writeDocumentBlob(
        doc.id, Uint8List.fromList(utf8.encode('conteudo do RG')));
    expect(doc.document?.cid, isNull);

    // Outro device rotacionou: este passa a ter a K2 e o cofre publicado na
    // chain já está na K2.
    cipher.key = 'K2';
    final chain = await cipher.encrypt(_plaintextBlob([_entry('new.com')]));
    when(() => mockBlockchain.hasVault(identityId)).thenAnswer((_) async => true);
    when(() => mockBlockchain.getVault(identityId)).thenAnswer((_) async =>
        VaultRef(
            cid: 'ar://v2',
            contentHashHex: bytesToHex(keccak256(chain), include0x: true),
            updatedAt: updatedAt,
            version: 2));
    when(() => mockGateway.fetch('ar://v2')).thenAnswer((_) async => chain);

    final outcome = await rotSync.sync(identityId);

    expect(outcome.status, VaultSyncStatus.synced);
    expect(outcome.entries.first.site, 'new.com');
    final backup =
        File('${dir.path}/vault.enc.documents.unreadable/${doc.id}.enc');
    expect(await backup.exists(), isTrue,
        reason: 'documento sem cid só existia no cache local');
    expect(await backup.readAsBytes(), equals(localBlob));
    expect(await rotRepo.readDocumentBlob(doc.id), isNull);
  });

  test(
      'uma falha passageira ao ler o cache não descarta o cofre bom (P169): '
      'entradas não publicadas e documentos continuam no lugar', () async {
    final cipher = _FlakyCipherService();
    final flakyRepo = VaultRepository(cipherService: cipher, testPath: vaultPath);
    final flakySync = VaultSyncService(
      blockchainService: mockBlockchain,
      gatewayClient: mockGateway,
      vaultKeyService: mockKeyService,
      repository: flakyRepo,
      deviceKeyService: mockDeviceKeyService,
    );
    // Com permissão de escrita, a pendência local segura o pull.
    await flakyRepo.setDevicePermission('0xMyDevice', true);
    await flakyRepo.addEntry(site: 'one.com', username: 'u', password: 'p');
    await flakyRepo.addEntry(site: 'two.com', username: 'u', password: 'p');
    await flakyRepo.writeDocumentBlob(
        'doc1', Uint8List.fromList(utf8.encode('documento')));

    final chain = _plaintextBlob([_entry('chain.com')]);
    when(() => mockBlockchain.hasVault(identityId)).thenAnswer((_) async => true);
    when(() => mockBlockchain.getVault(identityId)).thenAnswer((_) async => VaultRef(
        cid: 'bafyChain',
        contentHashHex: bytesToHex(keccak256(chain), include0x: true),
        updatedAt: updatedAt,
        version: 1));
    when(() => mockGateway.fetch('bafyChain')).thenAnswer((_) async => chain);
    cipher.failNext = true;

    final outcome = await flakySync.sync(identityId);

    expect(cipher.failNext, isFalse);
    expect(await File('$vaultPath.unreadable').exists(), isFalse);
    expect(await flakyRepo.readDocumentBlob('doc1'), isNotNull);
    expect(outcome.status, VaultSyncStatus.synced);
    expect(outcome.entries.map((e) => e.site), ['one.com', 'two.com']);
    verifyNever(() => mockGateway.fetch(any()));
  });

  // P169: a sincronização decide, baixa da rede e só então grava. O que a
  // pessoa salva no meio não pode ser apagado nem contado como publicado.
  group('edição durante o download (P169)', () {
    // Aparelho autorizado, com uma entrada já publicada: nada pendente.
    Future<void> publishedLocalVault(VaultRepository repo) async {
      await repo.setDevicePermission('0xMyDevice', true);
      await repo.addEntry(site: 'old.com', username: 'u', password: 'p');
      await repo.markPublished(1, await repo.readRawBlob());
    }

    Future<void> save(String site) =>
        repository.addEntry(site: site, username: 'u', password: 'p');

    Future<List<String>> sites() async =>
        [for (final e in await repository.listEntries()) e.site];

    // Publica `bytes` na chain (por padrão bem à frente do local) e entrega no
    // gateway, rodando `during` antes de a resposta chegar.
    void publish(Uint8List bytes,
        {Future<void> Function()? during, int version = 9}) {
      when(() => mockBlockchain.hasVault(identityId))
          .thenAnswer((_) async => true);
      when(() => mockBlockchain.getVault(identityId)).thenAnswer((_) async =>
          VaultRef(
              cid: 'ar://published',
              contentHashHex: bytesToHex(keccak256(bytes), include0x: true),
              updatedAt: updatedAt,
              version: version));
      when(() => mockGateway.fetch('ar://published')).thenAnswer((_) async {
        await during?.call();
        return bytes;
      });
    }

    Future<Uint8List> publishManifest({
      Future<void> Function()? duringEntry,
    }) async {
      final entryBytes = _plaintextEntryBlob(_entry('chain.com'));
      final manifest = await repository.encryptManifestBlob(VaultManifest(
        version: 1,
        vaultVersion: 20,
        entries: {
          'e-chain.com': ManifestEntryRef(
              cid: 'entryCid',
              contentHash: bytesToHex(keccak256(entryBytes), include0x: true),
              updatedAt: 1700000000),
        },
      ));
      publish(manifest);
      when(() => mockGateway.fetch('entryCid')).thenAnswer((_) async {
        await duringEntry?.call();
        return entryBytes;
      });
      return manifest;
    }

    test('salvar enquanto o blob inteiro é baixado não é desfeito', () async {
      await publishedLocalVault(repository);
      publish(_plaintextBlob([_entry('chain.com')]),
          during: () => save('during.com'));

      final outcome = await syncService.sync(identityId);

      expect(await sites(), ['old.com', 'during.com']);
      expect(outcome.status, VaultSyncStatus.synced);
      expect(outcome.entries.map((e) => e.site), ['old.com', 'during.com']);
      expect(await repository.pendingChanges(), greaterThan(0));
      expect(await repository.lastSyncedChainVersion(), 0);
    });

    test('salvar enquanto as entradas do manifesto são baixadas não é desfeito',
        () async {
      await publishedLocalVault(repository);
      await publishManifest(duringEntry: () => save('during.com'));

      final outcome = await syncService.sync(identityId);

      expect(await sites(), ['old.com', 'during.com']);
      expect(outcome.status, VaultSyncStatus.synced);
      expect(await repository.pendingChanges(), greaterThan(0));
      expect(await repository.lastSyncedChainVersion(), 0);
      expect(await repository.loadLastManifest(), isNull);
    });

    test('salvar logo depois de o manifesto ser aplicado continua pendente',
        () async {
      final hooked = _HookedRepository(vaultPath);
      await publishedLocalVault(hooked);
      await publishManifest();
      hooked.afterManifest = () => save('after.com');

      await VaultSyncService(
        blockchainService: mockBlockchain,
        gatewayClient: mockGateway,
        vaultKeyService: mockKeyService,
        repository: hooked,
        deviceKeyService: mockDeviceKeyService,
      ).sync(identityId);

      expect(await sites(), ['chain.com', 'after.com']);
      expect(await repository.pendingChanges(), greaterThan(0));
    });

    test('salvar durante o 1º download de um aparelho sem cofre não é desfeito',
        () async {
      publish(_plaintextBlob([_entry('chain.com')]),
          during: () => save('during.com'));

      final outcome = await syncService.sync(identityId);

      expect(outcome.status, VaultSyncStatus.synced);
      expect(await sites(), ['during.com']);
    });

    test(
        'com o contador local empatado com o da chain, o sync seguinte não '
        'marca a edição como publicada', () async {
      await publishedLocalVault(repository);
      // Permissão e entrada são 2 edições; a salva no meio é a 3ª.
      publish(_plaintextBlob([_entry('chain.com')]),
          during: () => save('during.com'), version: 3);

      await syncService.sync(identityId);
      expect(await repository.currentVersion(), 3);
      await syncService.sync(identityId);

      expect(await sites(), ['old.com', 'during.com']);
      expect(await repository.pendingChanges(), greaterThan(0));
      expect(await repository.lastSyncedChainVersion(), 0);
    });

    test('com a chain atrás do contador local, a edição sobrevive aos syncs '
        'seguintes', () async {
      await publishedLocalVault(repository);
      publish(_plaintextBlob([_entry('chain.com')]),
          during: () => save('during.com'), version: 1);

      await syncService.sync(identityId);
      await syncService.sync(identityId);

      expect(await sites(), ['old.com', 'during.com']);
      expect(await repository.pendingChanges(), greaterThan(0));
    });

    test('uma edição que não muda o tamanho do arquivo também não é desfeita',
        () async {
      await publishedLocalVault(repository);
      final sizeBefore = (await repository.readRawBlob()).length;
      // Conferido fora do download falso: lá dentro, o `catch` do sync
      // engoliria a falha.
      int? sizeAfter;
      publish(_plaintextBlob([_entry('chain.com')]), during: () async {
        final entry = (await repository.listEntries()).single;
        await repository.updateEntry(VaultEntry.fromJson(
            {...entry.toJson(), 'password': 'q'}));
        sizeAfter = (await repository.readRawBlob()).length;
      });

      final outcome = await syncService.sync(identityId);

      expect(sizeAfter, sizeBefore);
      expect(outcome.status, VaultSyncStatus.synced);
      expect((await repository.listEntries()).single.password, 'q');
    });

  });

  test(
      'ponteiro git: que falha no fetch NÃO é sinalizado como IPFS legado — '
      'senão o banner de migração pra Arweave apareceria pra um vault Git',
      () async {
    when(() => mockBlockchain.hasVault(identityId)).thenAnswer((_) async => true);
    when(() => mockBlockchain.getVault(identityId)).thenAnswer((_) async => VaultRef(
        cid: 'git:AQID@0123456789abcdef0123456789abcdef01234567',
        contentHashHex: wrongHash,
        updatedAt: updatedAt,
        version: 1));
    when(() => mockGateway.fetch(any())).thenThrow(UnsupportedError('git'));

    final outcome = await syncService.sync(identityId);

    expect(outcome.status, VaultSyncStatus.syncFailedNoCache);
    expect(outcome.legacyIpfsCid, isFalse);
  });
}
