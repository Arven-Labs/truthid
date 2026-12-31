import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:web3dart/crypto.dart' show keccak256, bytesToHex;

import 'package:truthid_mobile/services/arweave_wallet_service.dart';
import 'package:truthid_mobile/services/backup_cipher_service.dart';
import 'package:truthid_mobile/services/ipfs_gateway_client.dart';
import 'package:truthid_mobile/services/vault_cipher_service.dart';
import 'package:truthid_mobile/services/vault_repository.dart';

// Cipher no-op para testar só a lógica de CRUD sem depender de chave real.
class _FakeCipherService extends VaultCipherService {
  int encryptCalls = 0;

  @override
  Future<Uint8List> encrypt(Uint8List plaintext) async {
    encryptCalls++;
    return plaintext;
  }

  @override
  Future<Uint8List> decrypt(Uint8List blob) async => blob;
}

class _PlainBackupCipherService extends BackupCipherService {
  @override
  Future<Uint8List> encrypt(Uint8List plaintext, String password) async =>
      plaintext;

  @override
  Future<Uint8List> decrypt(Uint8List blob, String password) async => blob;
}

// Depois de `arm()`, segura a próxima decifragem até `release()`: a operação já
// leu o arquivo e ainda não gravou.
class _GatedCipherService extends _FakeCipherService {
  Completer<void>? _started;
  Completer<void>? _gate;
  bool _armed = false;
  // Daqui em diante nada mais decifra.
  bool broken = false;
  int decryptCalls = 0;

  void arm() {
    _armed = true;
    _started = Completer<void>();
    _gate = Completer<void>();
  }

  Future<void> get reading => _started!.future;

  void release() {
    if (_gate != null && !_gate!.isCompleted) _gate!.complete();
  }

  @override
  Future<Uint8List> decrypt(Uint8List blob) async {
    decryptCalls++;
    if (broken) throw StateError('authentication failed');
    if (_armed) {
      _armed = false;
      _started!.complete();
      await _gate!.future;
    }
    return blob;
  }
}

// Falha só a 1ª decifragem (a do cofre em `_storedDocumentData`), não a do
// blob devolvido por `readDocumentContent`.
class _FailFirstDecryptCipherService extends _FakeCipherService {
  int decryptCalls = 0;

  @override
  Future<Uint8List> decrypt(Uint8List blob) async {
    decryptCalls++;
    if (decryptCalls == 1) throw StateError('bad vault key');
    return blob;
  }
}

// A chave do cofre não pôde ser obtida: não é o mesmo que "não decifrou" (P168).
class _BrokenKeyCipherService extends VaultCipherService {
  @override
  Future<Uint8List> decrypt(Uint8List blob) async =>
      throw StateError('keystore fora');
}

// Double em memória — evita depender de uma 2ª chave JWK RSA-4096 válida
// (lenta/não-determinística de gerar, ver arweave_wallet_service_test.dart)
// só pra testar que importBackup() não sobrescreve uma wallet já existente.
class _FakeArweaveWalletService extends ArweaveWalletService {
  String? stored;
  _FakeArweaveWalletService([this.stored]);

  @override
  Future<bool> exists() async => stored != null;

  @override
  Future<String?> exportJwkJson() async => stored;

  @override
  Future<String> import(String jwkJson) async {
    stored = jwkJson;
    return 'fake-arweave-address';
  }
}

class _FailingImportArweaveWalletService extends _FakeArweaveWalletService {
  @override
  Future<String> import(String jwkJson) async {
    throw StateError('wallet import failed');
  }
}

// Deixa a 1ª cifra do restore (o blob do documento) passar e falha na 2ª
// (o `_save` do vault), para provar o rollback do documento.
class _FailOnSecondEncryptCipherService extends _FakeCipherService {
  @override
  Future<Uint8List> encrypt(Uint8List plaintext) async {
    encryptCalls++;
    if (encryptCalls > 1) throw StateError('disk full');
    return plaintext;
  }
}

// Segura a N-ésima cifra (1-based) até `release()`; ao soltar, devolve o
// texto ou lança (fail), para ordenar um escritor de documento concorrente
// numa janela do restore e provar a trava do cache.
class _GatedEncryptCipherService extends _FakeCipherService {
  final int call;
  final bool fail;
  final Completer<void> _reached = Completer<void>();
  final Completer<void> _release = Completer<void>();

  _GatedEncryptCipherService({this.call = 1, this.fail = false});

  Future<void> get reached => _reached.future;

  void release() {
    if (!_release.isCompleted) _release.complete();
  }

  @override
  Future<Uint8List> encrypt(Uint8List plaintext) async {
    encryptCalls++;
    if (encryptCalls == call) {
      if (!_reached.isCompleted) _reached.complete();
      await _release.future;
      if (fail) throw StateError('disk full');
    }
    return plaintext;
  }
}

class _FakeIpfsGatewayClient extends IpfsGatewayClient {
  final Uint8List bytes;
  _FakeIpfsGatewayClient(this.bytes);

  @override
  Future<Uint8List> fetch(String cid) async => bytes;
}

class _CallbackArweaveWalletService extends ArweaveWalletService {
  final Future<void> Function() onImport;
  _CallbackArweaveWalletService(this.onImport);

  @override
  Future<bool> exists() async => false;

  @override
  Future<String?> exportJwkJson() async => null;

  @override
  Future<String> import(String jwkJson) async {
    await onImport();
    throw StateError('wallet import failed');
  }
}

// `true` se [future] terminou dentro de [limit] (para provar que uma trava
// segura um escritor concorrente em vez de deixá-lo vencer a corrida).
Future<bool> _completesWithin(Future<void> future, Duration limit) async {
  var finished = false;
  final tracked = future.then<void>((_) {
    finished = true;
  }, onError: (Object _) {
    finished = true;
  });
  await Future.any([tracked, Future<void>.delayed(limit)]);
  return finished;
}

// Arquivos temporários (`*.tmp`) que sobraram numa pasta de cache.
Future<List<String>> _tmpFiles(Directory dir) async {
  if (!await dir.exists()) return const [];
  return [
    await for (final entity in dir.list(recursive: true))
      if (entity is File && entity.uri.pathSegments.last.endsWith('.tmp'))
        entity.path,
  ];
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late Directory tempDir;
  late String vaultPath;
  late VaultRepository repo;

  // markPublished()/pendingChanges() usam FlutterSecureStorage real (campo
  // estático, não injetável) — mockar o canal aqui pelo mesmo motivo de
  // vault_publish_service_test.dart (Sessão 98/15.7): sem isso, o grupo
  // "Fase 15.8" (que exercita markPublished pela 1ª vez neste arquivo)
  // trava com "Binding has not yet been initialized".
  const secureStorageChannel =
      MethodChannel('plugins.it_nomads.com/flutter_secure_storage');
  final fakeSecureStorage = <String, String>{};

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
    tempDir = await Directory.systemTemp.createTemp('vault_test_');
    vaultPath = '${tempDir.path}/vault.enc';
    repo = VaultRepository(
      cipherService: _FakeCipherService(),
      testPath: vaultPath,
    );
  });

  tearDown(() async {
    TestWidgetsFlutterBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(secureStorageChannel, null);
    await tempDir.delete(recursive: true);
  });

  group('VaultRepository', () {
    test('listEntries em vault vazio retorna lista vazia', () async {
      final entries = await repo.listEntries();
      expect(entries, isEmpty);
    });

    test('addEntry retorna entrada com id e timestamps gerados', () async {
      final entry = await repo.addEntry(
        site: 'github.com',
        username: 'fab',
        password: 's3cr3t',
      );

      expect(entry.id, isNotEmpty);
      expect(entry.site, 'github.com');
      expect(entry.username, 'fab');
      expect(entry.password, 's3cr3t');
      expect(entry.createdAt.millisecondsSinceEpoch, greaterThan(0));
      expect(entry.updatedAt.millisecondsSinceEpoch, greaterThan(0));
    });

    test('addEntry + listEntries — entry aparece na lista', () async {
      await repo.addEntry(site: 'github.com', username: 'fab', password: 'x');

      final entries = await repo.listEntries();
      expect(entries, hasLength(1));
      expect(entries.first.site, 'github.com');
    });

    test('addEntry múltiplas vezes — todas as entries são preservadas', () async {
      await repo.addEntry(site: 'github.com', username: 'a', password: 'x');
      await repo.addEntry(site: 'google.com', username: 'b', password: 'y');
      await repo.addEntry(site: 'notion.so', username: 'c', password: 'z');

      final entries = await repo.listEntries();
      expect(entries, hasLength(3));
    });

    test('updateEntry — campo atualizado, createdAt preservado', () async {
      final original = await repo.addEntry(
        site: 'github.com',
        username: 'fab',
        password: 'old',
      );

      final updated = await repo.updateEntry(
        original.copyWith(password: 'new'),
      );

      expect(updated.id, original.id);
      expect(updated.password, 'new');
      expect(updated.createdAt, original.createdAt);
      expect(
        updated.updatedAt.millisecondsSinceEpoch,
        greaterThanOrEqualTo(original.updatedAt.millisecondsSinceEpoch),
      );
    });

    test('updateEntry — updatedAt sempre maior que o anterior (relógio atrás do gravado)', () async {
      await repo.addEntry(site: 'github.com', username: 'fab', password: 'x');
      final futureSecs = DateTime.utc(2100).millisecondsSinceEpoch ~/ 1000;
      final raw = jsonDecode(await File(vaultPath).readAsString())
          as Map<String, dynamic>;
      (raw['entries'] as List).first['updated_at'] = futureSecs;
      await File(vaultPath).writeAsString(jsonEncode(raw));

      final opened = (await repo.listEntries()).single;
      expect(opened.updatedAt.millisecondsSinceEpoch ~/ 1000, futureSecs);

      final updated = await repo.updateEntry(
        opened.copyWith(notes: 'nova'),
        expectedUpdatedAt: opened.updatedAt,
      );

      final expected = futureSecs + 1;
      expect(updated.updatedAt.millisecondsSinceEpoch ~/ 1000, expected);
      expect(
        (await repo.listEntries()).single.updatedAt.millisecondsSinceEpoch ~/ 1000,
        expected,
      );
    });

    test('renameProfile e deleteProfile avançam updatedAt em cascata (data no futuro)', () async {
      await repo.addProfile('P');
      await repo.addEntry(
        site: 'a.com',
        username: 'u',
        password: 'p',
        profiles: ['P'],
      );
      final futureSecs = DateTime.utc(2100).millisecondsSinceEpoch ~/ 1000;
      final raw = jsonDecode(await File(vaultPath).readAsString())
          as Map<String, dynamic>;
      (raw['entries'] as List).first['updated_at'] = futureSecs;
      await File(vaultPath).writeAsString(jsonEncode(raw));

      await repo.renameProfile('P', 'R');
      expect(
        (await repo.listEntries()).single.updatedAt.millisecondsSinceEpoch ~/ 1000,
        futureSecs + 1,
      );

      await repo.deleteProfile('R');
      expect(
        (await repo.listEntries()).single.updatedAt.millisecondsSinceEpoch ~/ 1000,
        futureSecs + 2,
      );
    });

    test('laterThanSecs — relógio à frente, mesmo segundo e atrás', () {
      expect(VaultRepository.laterThanSecs(101, 100), 101);
      expect(VaultRepository.laterThanSecs(100, 100), 101);
      expect(VaultRepository.laterThanSecs(99, 100), 101);
    });

    test('updateEntry — lança quando id não existe (débito #38)', () async {
      await repo.addEntry(site: 'github.com', username: 'fab', password: 'x');

      final ghost = VaultEntry(
        id: 'id-inexistente',
        site: 'ghost.com',
        url: '',
        username: 'u',
        password: 'p',
        notes: '',
        createdAt: DateTime.now().toUtc(),
        updatedAt: DateTime.now().toUtc(),
      );

      expect(() => repo.updateEntry(ghost), throwsException);
      expect(await repo.listEntries(), hasLength(1)); // no-op, não vira insert
    });

    test('deleteEntry — entry some da lista', () async {
      final entry = await repo.addEntry(
        site: 'github.com',
        username: 'fab',
        password: 'x',
      );

      await repo.deleteEntry(entry.id);

      final entries = await repo.listEntries();
      expect(entries, isEmpty);
    });

    test('deleteEntry — só a entrada correta é removida', () async {
      final a = await repo.addEntry(site: 'a.com', username: 'u', password: 'p');
      final b = await repo.addEntry(site: 'b.com', username: 'u', password: 'p');
      await repo.addEntry(site: 'c.com', username: 'u', password: 'p');

      await repo.deleteEntry(b.id);

      final entries = await repo.listEntries();
      expect(entries, hasLength(2));
      expect(entries.any((e) => e.id == a.id), isTrue);
      expect(entries.any((e) => e.id == b.id), isFalse);
    });

    test('deleteEntry de id inexistente não lança erro', () async {
      await repo.addEntry(site: 'github.com', username: 'fab', password: 'x');

      await expectLater(
        repo.deleteEntry('id-que-nao-existe'),
        completes,
      );

      // Vault não foi alterado
      expect(await repo.listEntries(), hasLength(1));
    });

    test('persistência — dados sobrevivem entre instâncias do repositório', () async {
      await repo.addEntry(site: 'github.com', username: 'fab', password: 's3cr3t');

      // Cria um segundo repositório apontando pro mesmo arquivo
      final repo2 = VaultRepository(
        cipherService: _FakeCipherService(),
        testPath: vaultPath,
      );
      final entries = await repo2.listEntries();

      expect(entries, hasLength(1));
      expect(entries.first.site, 'github.com');
      expect(entries.first.username, 'fab');
    });

    test('version incrementa a cada mutação', () async {
      // Lemos o vault interno verificando version via addEntry + recarregamento
      await repo.addEntry(site: 'a.com', username: 'u', password: 'p');
      await repo.addEntry(site: 'b.com', username: 'u', password: 'p');

      final repo2 = VaultRepository(
        cipherService: _FakeCipherService(),
        testPath: vaultPath,
      );
      // Se version > 0 → as escritas estão acontecendo corretamente
      // (verificamos indiretamente: 2 entries presentes)
      expect(await repo2.listEntries(), hasLength(2));
    });

    test('campos opcionais têm valores padrão', () async {
      final entry = await repo.addEntry(
        site: 'github.com',
        username: 'fab',
        password: 'x',
      );

      expect(entry.url, '');
      expect(entry.notes, '');
      expect(entry.profiles, isEmpty);
    });

    test('profiles suporta múltiplos grupos', () async {
      final entry = await repo.addEntry(
        site: 'github.com',
        username: 'fab',
        password: 'x',
        profiles: ['Trabalho', 'Pessoal'],
      );

      expect(entry.profiles, containsAll(['Trabalho', 'Pessoal']));
      expect(entry.profiles, hasLength(2));
    });

    test('migração: formato antigo com "profile" é convertido para "profiles"', () async {
      // Simula vault salvo com formato antigo (profile como string única)
      final oldJson = jsonEncode({
        'version': 1,
        'entries': [
          {
            'id': 'abc123',
            'site': 'github.com',
            'url': '',
            'username': 'fab',
            'password': 'pass',
            'notes': '',
            'profile': 'Trabalho',
            'created_at': 1700000000,
            'updated_at': 1700000000,
          }
        ],
      });
      await File(vaultPath).writeAsBytes(Uint8List.fromList(utf8.encode(oldJson)));

      final entries = await repo.listEntries();
      expect(entries, hasLength(1));
      expect(entries.first.profiles, equals(['Trabalho']));
    });

    test('overwriteCache grava os bytes crus e listEntries decifra depois',
        () async {
      final plaintextJson = jsonEncode({
        'version': 3,
        'entries': [
          {
            'id': 'synced-1',
            'site': 'example.com',
            'url': '',
            'username': 'u',
            'password': 'p',
            'notes': '',
            'profiles': ['Trabalho'],
            'created_at': 1700000000,
            'updated_at': 1700000000,
          }
        ],
      });
      final bytes = Uint8List.fromList(utf8.encode(plaintextJson));

      await repo.overwriteCache(bytes);

      expect(await File(vaultPath).readAsBytes(), equals(bytes));
      final entries = await repo.listEntries();
      expect(entries, hasLength(1));
      expect(entries.first.site, 'example.com');
      expect(entries.first.profiles, equals(['Trabalho']));
    });

    // --- perfis nomeados pelo usuário (Sessão 97) ---

    test('listProfileNames em vault vazio retorna lista vazia', () async {
      expect(await repo.listProfileNames(), isEmpty);
    });

    test('listProfileNames lê profile_names do blob sincronizado', () async {
      final plaintextJson = jsonEncode({
        'version': 1,
        'entries': [],
        'profile_names': ['Trabalho', 'Banco'],
      });
      final bytes = Uint8List.fromList(utf8.encode(plaintextJson));

      await repo.overwriteCache(bytes);

      expect(await repo.listProfileNames(), equals(['Trabalho', 'Banco']));
    });

    test('blob sem profile_names (formato anterior à Sessão 97) não quebra',
        () async {
      final plaintextJson = jsonEncode({
        'version': 1,
        'entries': [
          {
            'id': 'abc',
            'site': 'github.com',
            'url': '',
            'username': 'fab',
            'password': 'pass',
            'notes': '',
            'profiles': ['Trabalho'],
            'created_at': 1700000000,
            'updated_at': 1700000000,
          }
        ],
      });
      final bytes = Uint8List.fromList(utf8.encode(plaintextJson));

      await repo.overwriteCache(bytes);

      expect(await repo.listProfileNames(), isEmpty);
      expect(await repo.listEntries(), hasLength(1));
    });

    test('addEntry preserva profile_names já existente no vault', () async {
      final plaintextJson = jsonEncode({
        'version': 1,
        'entries': [],
        'profile_names': ['Trabalho'],
      });
      await repo.overwriteCache(
        Uint8List.fromList(utf8.encode(plaintextJson)),
      );

      await repo.addEntry(site: 'github.com', username: 'fab', password: 'x');

      expect(await repo.listProfileNames(), equals(['Trabalho']));
    });

    test('addProfile adiciona um novo nome', () async {
      await repo.addProfile('Trabalho');
      expect(await repo.listProfileNames(), equals(['Trabalho']));
    });

    test('addProfile é no-op pra nome duplicado', () async {
      await repo.addProfile('Trabalho');
      await repo.addProfile('Trabalho');
      expect(await repo.listProfileNames(), equals(['Trabalho']));
    });

    test('renameProfile atualiza a lista e propaga pras entradas', () async {
      await repo.addProfile('Trabalho');
      final entry = await repo.addEntry(
        site: 'github.com',
        username: 'fab',
        password: 'x',
        profiles: ['Trabalho', 'Pessoal'],
      );

      await repo.renameProfile('Trabalho', 'Banco');

      expect(await repo.listProfileNames(), equals(['Banco']));
      final updated = (await repo.listEntries()).firstWhere((e) => e.id == entry.id);
      expect(updated.profiles, equals(['Banco', 'Pessoal']));
    });

    test('renameProfile de nome inexistente não faz nada', () async {
      await repo.addProfile('Trabalho');
      await repo.renameProfile('Inexistente', 'Novo');
      expect(await repo.listProfileNames(), equals(['Trabalho']));
    });

    test('deleteProfile remove da lista e das entradas', () async {
      await repo.addProfile('Trabalho');
      final entry = await repo.addEntry(
        site: 'github.com',
        username: 'fab',
        password: 'x',
        profiles: ['Trabalho', 'Pessoal'],
      );

      await repo.deleteProfile('Trabalho');

      expect(await repo.listProfileNames(), isEmpty);
      final updated = (await repo.listEntries()).firstWhere((e) => e.id == entry.id);
      expect(updated.profiles, equals(['Pessoal']));
    });
  });

  group('VaultRepository favorite', () {
    test('nova entrada nasce com favorite false por padrão', () async {
      final entry = await repo.addEntry(
        site: 'github.com',
        username: 'fab',
        password: 'x',
      );
      expect(entry.favorite, isFalse);
    });

    test('setFavorite marca uma entrada existente', () async {
      final entry = await repo.addEntry(
        site: 'github.com',
        username: 'fab',
        password: 'x',
      );

      await repo.setFavorite(entry.id, true);

      final updated =
          (await repo.listEntries()).firstWhere((e) => e.id == entry.id);
      expect(updated.favorite, isTrue);
    });

    // P160.29: decifrar e cifrar o cartão não é uma edição, então não mexe na
    // data. A aprovação de uma edição compara essa data.
    test('ler e regravar o cofre não muda o updatedAt de um cartão', () async {
      await repo.addEntry(
        site: 'Nubank',
        username: '',
        password: '',
        type: EntryType.creditCard,
        creditCard: const CreditCardData(
          label: 'Nubank',
          cardHolderName: 'Fab',
          cardNumber: '4111111111111111',
          expiryMonth: '12',
          expiryYear: '2030',
          cvv: '123',
          cardNetwork: CardNetwork.visa,
        ),
      );
      Future<DateTime> cardDate() async => (await repo.listEntries())
          .firstWhere((e) => e.creditCard != null)
          .updatedAt;
      final first = await cardDate();
      // O disco guarda segundos: só outro segundo mostra uma data renovada.
      await Future<void>.delayed(const Duration(milliseconds: 1100));
      expect(await cardDate(), first, reason: 'leitura não renova a data');

      await repo.addEntry(site: 'github.com', username: 'fab', password: 'x');
      expect(await cardDate(), first, reason: 'gravar outra entrada também não');
    });

    test('setFavorite desmarca uma entrada já favoritada', () async {
      final entry = await repo.addEntry(
        site: 'github.com',
        username: 'fab',
        password: 'x',
      );
      await repo.setFavorite(entry.id, true);
      await repo.setFavorite(entry.id, false);

      final updated =
          (await repo.listEntries()).firstWhere((e) => e.id == entry.id);
      expect(updated.favorite, isFalse);
    });

    // P164: favoritar só muda o favorito. Os grupos de dados de cartão,
    // endereço e documento ficam.
    Future<void> favoriteKeepsData(VaultEntry added) async {
      final before =
          (await repo.listEntries()).firstWhere((e) => e.id == added.id);
      // O disco guarda segundos: só outro segundo mostra uma data renovada.
      await Future<void>.delayed(const Duration(milliseconds: 1100));

      for (final favorite in [true, false]) {
        await repo.setFavorite(added.id, favorite);
        final after =
            (await repo.listEntries()).firstWhere((e) => e.id == added.id);
        expect(after.toJson(), {...before.toJson(), 'favorite': favorite});
      }
    }

    test('setFavorite mantém os dados de uma credencial completa', () async {
      await favoriteKeepsData(await repo.addEntry(
        site: 'github.com',
        url: 'https://github.com/login',
        username: 'fab',
        password: 'x',
        notes: 'nota original',
        profiles: const ['Trabalho'],
        totpSecret: 'JBSWY3DPEHPK3PXP',
        passkey: Passkey(
          rpId: 'github.com',
          credentialIdB64: 'Y3JlZA',
          userHandleB64: 'dXNlcg',
          privateKeyHex: 'ab12',
          signCount: 3,
          createdAt: DateTime.utc(2026, 1, 2),
        ),
      ));
    });

    test('setFavorite mantém os dados de um cartão', () async {
      await favoriteKeepsData(await repo.addEntry(
        site: 'Nubank',
        username: '',
        password: '',
        type: EntryType.creditCard,
        creditCard: const CreditCardData(
          label: 'Nubank',
          cardHolderName: 'Fab',
          cardNumber: '4111111111111111',
          expiryMonth: '12',
          expiryYear: '2030',
          cvv: '123',
          cardNetwork: CardNetwork.visa,
        ),
      ));
    });

    test('setFavorite mantém os dados de um endereço', () async {
      await favoriteKeepsData(await repo.addEntry(
        site: 'Casa',
        username: '',
        password: '',
        type: EntryType.address,
        address: const AddressData(
          label: 'Casa',
          fullName: 'Fab',
          street: 'Rua A',
          number: '10',
          neighborhood: 'Centro',
          city: 'São Paulo',
          state: 'SP',
          zipCode: '01000-000',
          country: 'Brasil',
        ),
      ));
    });

    test('setFavorite mantém os dados de um documento', () async {
      await favoriteKeepsData(await repo.addEntry(
        site: 'RG',
        username: '',
        password: '',
        type: EntryType.document,
        document: const DocumentData(
          name: 'RG',
          fileName: 'rg.pdf',
          fileSizeBytes: 1234,
          mimeType: 'application/pdf',
          cid: 'bafy-test',
          contentHash: 'abc123',
        ),
      ));
    });

    test('setFavorite só afeta a entrada alvo', () async {
      final a = await repo.addEntry(site: 'github.com', username: 'a', password: 'x');
      final b = await repo.addEntry(site: 'gitlab.com', username: 'b', password: 'y');

      await repo.setFavorite(a.id, true);

      final entries = await repo.listEntries();
      expect(entries.firstWhere((e) => e.id == a.id).favorite, isTrue);
      expect(entries.firstWhere((e) => e.id == b.id).favorite, isFalse);
    });

    test('setFavorite incrementa a versão do vault', () async {
      final entry = await repo.addEntry(site: 'github.com', username: 'fab', password: 'x');
      final before = await repo.currentVersion();

      await repo.setFavorite(entry.id, true);

      expect(await repo.currentVersion(), before + 1);
    });

    test('setFavorite de id inexistente lança erro', () async {
      expect(() => repo.setFavorite('does-not-exist', true), throwsException);
    });
  });

  // P167: salvar uma cópia aberta antes de outra gravação não desfaz a outra.
  group('VaultRepository updateEntry com a data esperada', () {
    Future<VaultEntry> addAndRead() async {
      final added = await repo.addEntry(
        site: 'github.com',
        username: 'fab',
        password: 'antiga',
      );
      return (await repo.listEntries()).firstWhere((e) => e.id == added.id);
    }

    Future<VaultEntry> onDisk(String id) async =>
        (await repo.listEntries()).firstWhere((e) => e.id == id);

    test('entrada que mudou depois de aberta não é gravada', () async {
      final opened = await addAndRead();
      // O disco guarda segundos: a outra gravação precisa cair em outro.
      await Future<void>.delayed(const Duration(milliseconds: 1100));
      await repo.updateEntry(opened.copyWith(password: 'nova'));

      await expectLater(
        repo.updateEntry(opened.copyWith(notes: 'n'),
            expectedUpdatedAt: opened.updatedAt),
        throwsA(isA<VaultEntryChangedException>()),
      );

      final current = await onDisk(opened.id);
      expect(current.password, 'nova');
      expect(current.notes, '');
    });

    test('com a data que foi aberta, grava', () async {
      final opened = await addAndRead();

      await repo.updateEntry(opened.copyWith(password: 'nova'),
          expectedUpdatedAt: opened.updatedAt);

      expect((await onDisk(opened.id)).password, 'nova');
    });

    test('data do mesmo segundo, com milissegundos, grava', () async {
      final opened = await addAndRead();

      await repo.updateEntry(opened.copyWith(password: 'nova'),
          expectedUpdatedAt:
              opened.updatedAt.add(const Duration(milliseconds: 400)));

      expect((await onDisk(opened.id)).password, 'nova');
    });

    test('sem data esperada, grava como antes', () async {
      final opened = await addAndRead();
      await Future<void>.delayed(const Duration(milliseconds: 1100));
      await repo.updateEntry(opened.copyWith(password: 'nova'));

      await repo.updateEntry(opened.copyWith(password: 'outra'));

      expect((await onDisk(opened.id)).password, 'outra');
    });
  });

  group('VaultRepository device permissions', () {
    test('listDevicePermissions em vault vazio retorna lista vazia', () async {
      expect(await repo.listDevicePermissions(), isEmpty);
    });

    test('setDevicePermission cria uma permissão nova', () async {
      await repo.setDevicePermission('0xAAA', true);

      final permissions = await repo.listDevicePermissions();
      expect(permissions, hasLength(1));
      expect(permissions.first.pubKey, '0xAAA');
      expect(permissions.first.canWrite, isTrue);
    });

    test('setDevicePermission atualiza uma permissão já existente', () async {
      await repo.setDevicePermission('0xAAA', true);
      await repo.setDevicePermission('0xAAA', false);

      final permissions = await repo.listDevicePermissions();
      expect(permissions, hasLength(1));
      expect(permissions.first.canWrite, isFalse);
    });

    test('setDevicePermission é case-insensitive pro pubKey', () async {
      await repo.setDevicePermission('0xAAA', true);
      await repo.setDevicePermission('0xaaa', false);

      final permissions = await repo.listDevicePermissions();
      expect(permissions, hasLength(1));
      expect(permissions.first.canWrite, isFalse);
    });

    test('setDevicePermission preserva as permissões de outros devices',
        () async {
      await repo.setDevicePermission('0xAAA', true);
      await repo.setDevicePermission('0xBBB', false);

      final permissions = await repo.listDevicePermissions();
      expect(permissions, hasLength(2));
      expect(
        permissions.map((p) => p.pubKey).toSet(),
        equals({'0xAAA', '0xBBB'}),
      );
    });

    test('setDevicePermission incrementa a versão do vault', () async {
      final before = await repo.currentVersion();
      await repo.setDevicePermission('0xAAA', true);
      expect(await repo.currentVersion(), before + 1);
    });

    test('setDevicePermission não altera entries nem perfis já existentes',
        () async {
      await repo.addProfile('Trabalho');
      final entry = await repo.addEntry(
        site: 'github.com',
        username: 'fab',
        password: 'x',
      );

      await repo.setDevicePermission('0xAAA', true);

      expect(await repo.listProfileNames(), equals(['Trabalho']));
      final entries = await repo.listEntries();
      expect(entries.map((e) => e.id), contains(entry.id));
    });
  });

  group('VaultRepository backup export/import', () {
    test('exportBackup retorna bytes começando com o magic TIDVLTB1', () async {
      await repo.addEntry(site: 'github.com', username: 'fab', password: 'x');
      final blob = await repo.exportBackup('hunter2');
      expect(utf8.decode(blob.sublist(0, 8)), 'TIDVLTB1');
    });

    test('importBackup faz roundtrip de entries/profileNames/version', () async {
      await repo.addProfile('Trabalho');
      await repo.addEntry(
        site: 'github.com',
        username: 'fab',
        password: 'x',
        profiles: ['Trabalho'],
      );
      final versionBefore = await repo.currentVersion();

      final blob = await repo.exportBackup('hunter2');

      final freshTempDir = await Directory.systemTemp.createTemp('vault_import_test_');
      final freshRepo = VaultRepository(
        cipherService: _FakeCipherService(),
        testPath: '${freshTempDir.path}/vault.enc',
      );
      await freshRepo.importBackup(blob, 'hunter2');

      final entries = await freshRepo.listEntries();
      expect(entries, hasLength(1));
      expect(entries.first.site, 'github.com');
      expect(entries.first.profiles, equals(['Trabalho']));
      expect(await freshRepo.listProfileNames(), equals(['Trabalho']));
      expect(await freshRepo.currentVersion(), equals(versionBefore));

      await freshTempDir.delete(recursive: true);
    });

    test('importBackup com senha errada lança e não altera o vault local', () async {
      await repo.addEntry(site: 'github.com', username: 'fab', password: 'x');
      final blob = await repo.exportBackup('senha-certa');

      await expectLater(
        repo.importBackup(blob, 'senha-errada'),
        throwsFormatException,
      );

      final entries = await repo.listEntries();
      expect(entries, hasLength(1));
      expect(entries.first.site, 'github.com');
    });
  });

  // P168: o backup antigo leva card_number/cvv cifrados com a chave do cofre do
  // momento do export; o novo os leva em claro dentro do envelope. Cifra real
  // (AES-GCM), com a chave trocada no storage mockado.
  group('P168: cartão no backup', () {
    const number = '4111111111111111';
    const cvv = '123';
    const oldKey = 0xA1;
    const newKey = 0xB2;

    void useVaultKey(int fill) => fakeSecureStorage['truthid_vault_key'] =
        base64Encode(List<int>.filled(32, fill));

    VaultRepository realRepo(
      String name, {
      VaultCipherService? cipher,
      ArweaveWalletService? wallet,
    }) =>
        VaultRepository(
          cipherService: cipher ?? VaultCipherService(),
          arweaveWalletService: wallet ?? _FakeArweaveWalletService(),
          testPath: '${tempDir.path}/$name.enc',
        );

    Future<String> fieldEncryptedWith(int key, String value) async {
      useVaultKey(key);
      return base64Encode(await VaultCipherService()
          .encrypt(Uint8List.fromList(utf8.encode(value))));
    }

    Map<String, dynamic> cardEntry(String id, String number, String cvv) => {
          'id': id,
          'site': '',
          'url': '',
          'username': '',
          'password': '',
          'notes': '',
          'profiles': <String>[],
          'type': 'creditCard',
          'credit_card': {
            'label': 'Nubank',
            'card_holder_name': 'Fabio Junior',
            'card_number': number,
            'expiry_month': '12',
            'expiry_year': '2030',
            'cvv': cvv,
            'card_network': 'visa',
          },
          'created_at': 0,
          'updated_at': 0,
        };

    Future<Map<String, dynamic>> cardEncryptedWith(int key, String id) async =>
        cardEntry(id, await fieldEncryptedWith(key, number),
            await fieldEncryptedWith(key, cvv));

    Future<Uint8List> backupWith(List<Map<String, dynamic>> entries,
            {String? walletJwk}) =>
        BackupCipherService().encrypt(
          Uint8List.fromList(utf8.encode(jsonEncode({
            'version': 1,
            'entries': entries,
            'profile_names': <String>[],
            'device_permissions': <Object>[],
            'arweave_wallet_jwk': ?walletJwk,
          }))),
          'senha-forte',
        );

    Future<List<(String, String)>> cardsIn(VaultRepository repo) async => [
          for (final e in await repo.listEntries())
            (e.creditCard!.cardNumber, e.creditCard!.cvv),
        ];

    test('o export leva o número e o CVV em claro dentro do envelope', () async {
      useVaultKey(oldKey);
      final source = realRepo('source');
      await source.addEntry(
        site: '',
        username: '',
        password: '',
        type: EntryType.creditCard,
        creditCard: const CreditCardData(
          label: 'Nubank',
          cardHolderName: 'Fabio Junior',
          cardNumber: number,
          expiryMonth: '12',
          expiryYear: '2030',
          cvv: cvv,
          cardNetwork: CardNetwork.visa,
        ),
      );

      final envelope = jsonDecode(utf8.decode(await BackupCipherService()
              .decrypt(await source.exportBackup('senha-forte'), 'senha-forte')))
          as Map<String, dynamic>;

      final card = (envelope['entries'] as List).single['credit_card']
          as Map<String, dynamic>;
      expect((card['card_number'], card['cvv']), (number, cvv));
    });

    test('backup de outra chave é recusado sem gravar cofre nem wallet',
        () async {
      final backup = await backupWith(
          [await cardEncryptedWith(oldKey, 'card1')],
          walletJwk: '{"jwk":"fake"}');
      useVaultKey(newKey);
      final wallet = _FakeArweaveWalletService();
      final destination = realRepo('destination', wallet: wallet);

      await expectLater(destination.importBackup(backup, 'senha-forte'),
          throwsA(isA<UnreadableBackupCardsException>()));

      expect(File('${tempDir.path}/destination.enc').existsSync(), isFalse);
      expect(wallet.stored, isNull);
    });

    test('com o aceite, esvazia só os campos que não decifram', () async {
      final backup = await backupWith([
        await cardEncryptedWith(oldKey, 'card1'),
        await cardEncryptedWith(newKey, 'card2'),
        cardEntry('card3',
            await fieldEncryptedWith(oldKey, '5555444433331111'), '987'),
      ], walletJwk: '{"jwk":"fake"}');
      useVaultKey(newKey);
      final wallet = _FakeArweaveWalletService();
      final destination = realRepo('destination', wallet: wallet);

      await destination.importBackup(backup, 'senha-forte',
          blankUnreadableCards: true);

      expect(await cardsIn(destination),
          [('', ''), (number, cvv), ('', '987')]);
      expect((await destination.listEntries()).first.creditCard!.label, 'Nubank');
      expect(wallet.stored, '{"jwk":"fake"}');
    });

    test('backup antigo da mesma chave devolve o número e o CVV', () async {
      final backup =
          await backupWith([await cardEncryptedWith(oldKey, 'card1')]);
      final destination = realRepo('destination');

      await destination.importBackup(backup, 'senha-forte');

      expect(await cardsIn(destination), [(number, cvv)]);
    });

    test('um campo conta como cifrado a partir de 28 bytes', () async {
      final short = base64Encode(List<int>.filled(27, 7));
      final long = base64Encode(List<int>.filled(28, 7));
      useVaultKey(newKey);

      final kept = realRepo('kept');
      await kept.importBackup(
          await backupWith([cardEntry('card1', short, cvv)]), 'senha-forte');
      expect(await cardsIn(kept), [(short, cvv)]);

      await expectLater(
          realRepo('refused').importBackup(
              await backupWith([cardEntry('card1', number, long)]),
              'senha-forte'),
          throwsA(isA<UnreadableBackupCardsException>()));
    });

    test('erro que não é de autenticação sobe como está', () async {
      final backup =
          await backupWith([await cardEncryptedWith(oldKey, 'card1')]);

      await expectLater(
          realRepo('destination', cipher: _BrokenKeyCipherService())
              .importBackup(backup, 'senha-forte'),
          throwsStateError);
    });
  });

  // Achado real, Sessão 221: a wallet Arweave (JWK) nunca entrava no backup
  // exportável do Vault — reinstalar o app/trocar de device gerava uma
  // wallet nova do zero, órfã de qualquer saldo já enviado pra wallet
  // antiga. Estes testes cobrem o embutir/restaurar dela dentro do mesmo
  // envelope de backup, com a garantia central de nunca sobrescrever uma
  // wallet local já existente.
  group('VaultRepository backup export/import — wallet Arweave embutida', () {
    test('exportBackup embute a wallet Arweave local no envelope do backup', () async {
      final arweave = _FakeArweaveWalletService('fake-jwk-json');
      final repoWithWallet = VaultRepository(
        cipherService: _FakeCipherService(),
        testPath: vaultPath,
        arweaveWalletService: arweave,
      );
      await repoWithWallet.addEntry(site: 'github.com', username: 'fab', password: 'x');

      final blob = await repoWithWallet.exportBackup('hunter2');
      final json = await BackupCipherService().decrypt(blob, 'hunter2');
      final map = jsonDecode(utf8.decode(json)) as Map<String, dynamic>;

      expect(map['arweave_wallet_jwk'], 'fake-jwk-json');
    });

    test('exportBackup não inclui a chave quando não há wallet Arweave local', () async {
      final arweave = _FakeArweaveWalletService(); // sem wallet
      final repoNoWallet = VaultRepository(
        cipherService: _FakeCipherService(),
        testPath: vaultPath,
        arweaveWalletService: arweave,
      );
      await repoNoWallet.addEntry(site: 'github.com', username: 'fab', password: 'x');

      final blob = await repoNoWallet.exportBackup('hunter2');
      final json = await BackupCipherService().decrypt(blob, 'hunter2');
      final map = jsonDecode(utf8.decode(json)) as Map<String, dynamic>;

      expect(map.containsKey('arweave_wallet_jwk'), isFalse);
    });

    test('importBackup restaura a wallet Arweave quando o device de destino não tem nenhuma', () async {
      final sourceArweave = _FakeArweaveWalletService('wallet-do-device-de-origem');
      final sourceRepo = VaultRepository(
        cipherService: _FakeCipherService(),
        testPath: vaultPath,
        arweaveWalletService: sourceArweave,
      );
      await sourceRepo.addEntry(site: 'github.com', username: 'fab', password: 'x');
      final blob = await sourceRepo.exportBackup('hunter2');

      // "Máquina nova": nenhuma wallet Arweave local ainda.
      final destArweave = _FakeArweaveWalletService();
      final freshTempDir = await Directory.systemTemp.createTemp('vault_import_wallet_test_');
      final destRepo = VaultRepository(
        cipherService: _FakeCipherService(),
        testPath: '${freshTempDir.path}/vault.enc',
        arweaveWalletService: destArweave,
      );

      await destRepo.importBackup(blob, 'hunter2');

      expect(destArweave.stored, 'wallet-do-device-de-origem');

      await freshTempDir.delete(recursive: true);
    });

    test('importBackup NÃO sobrescreve uma wallet Arweave já existente no device de destino', () async {
      final sourceArweave = _FakeArweaveWalletService('wallet-do-backup');
      final sourceRepo = VaultRepository(
        cipherService: _FakeCipherService(),
        testPath: vaultPath,
        arweaveWalletService: sourceArweave,
      );
      await sourceRepo.addEntry(site: 'github.com', username: 'fab', password: 'x');
      final blob = await sourceRepo.exportBackup('hunter2');

      // Device de destino já tem uma wallet local — possivelmente fundada.
      final destArweave = _FakeArweaveWalletService('wallet-ja-existente-no-destino');
      final freshTempDir = await Directory.systemTemp.createTemp('vault_import_wallet_test_');
      final destRepo = VaultRepository(
        cipherService: _FakeCipherService(),
        testPath: '${freshTempDir.path}/vault.enc',
        arweaveWalletService: destArweave,
      );

      await destRepo.importBackup(blob, 'hunter2');

      expect(destArweave.stored, 'wallet-ja-existente-no-destino');

      await freshTempDir.delete(recursive: true);
    });

    test('importBackup de um backup em formato antigo (sem arweave_wallet_jwk) continua funcionando', () async {
      // Simula um backup criado antes desta mudança — monta o envelope na
      // mão, sem o campo extra.
      final oldFormatMap = {
        'version': 1,
        'entries': [],
        'profile_names': <String>[],
        'device_permissions': <Map<String, dynamic>>[],
      };
      final blob = await BackupCipherService().encrypt(
        Uint8List.fromList(utf8.encode(jsonEncode(oldFormatMap))),
        'hunter2',
      );

      final destArweave = _FakeArweaveWalletService();
      final freshTempDir = await Directory.systemTemp.createTemp('vault_import_old_format_test_');
      final destRepo = VaultRepository(
        cipherService: _FakeCipherService(),
        testPath: '${freshTempDir.path}/vault.enc',
        arweaveWalletService: destArweave,
      );

      await destRepo.importBackup(blob, 'hunter2');

      expect(await destRepo.listEntries(), isEmpty);
      expect(destArweave.stored, isNull);

      await freshTempDir.delete(recursive: true);
    });
  });

  group('VaultEntry.toJsonForExtension', () {
    test('never includes totp_secret, even when the entry has one', () {
      final entry = VaultEntry(
        id: '1',
        site: 'github.com',
        url: '',
        username: 'fab',
        password: 'x',
        notes: '',
        totpSecret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
        createdAt: DateTime.now().toUtc(),
        updatedAt: DateTime.now().toUtc(),
      );

      expect(entry.toJson().containsKey('totp_secret'), isTrue);
      expect(entry.toJsonForExtension().containsKey('totp_secret'), isFalse);
    });

    test(
        'includes passkey when the entry has one — extension needs the '
        'private key to sign navigator.credentials.get() (Sessão 132)', () {
      final entry = VaultEntry(
        id: '1',
        site: 'github.com',
        url: '',
        username: 'fab',
        password: 'x',
        notes: '',
        passkey: Passkey(
          rpId: 'github.com',
          credentialIdB64: 'AAAAAAAAAAAAAAAAAAAAAA',
          userHandleB64: 'BBBBBBBBBBBBBBBBBBBBBB',
          privateKeyHex: '00' * 32,
          signCount: 0,
          createdAt: DateTime.now().toUtc(),
        ),
        createdAt: DateTime.now().toUtc(),
        updatedAt: DateTime.now().toUtc(),
      );

      expect(entry.toJson().containsKey('passkey'), isTrue);
      expect(entry.toJsonForExtension()['passkey'], isNotNull);
      expect(
        entry.toJsonForExtension()['passkey']['private_key_hex'],
        '00' * 32,
      );
    });

    test('carries every other field through unchanged', () {
      final entry = VaultEntry(
        id: '1',
        site: 'github.com',
        url: 'https://github.com',
        username: 'fab',
        password: 'x',
        notes: 'note',
        profiles: const ['Trabalho'],
        totpSecret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
        createdAt: DateTime.now().toUtc(),
        updatedAt: DateTime.now().toUtc(),
      );

      final extensionJson = entry.toJsonForExtension();
      // Fase 15.8: document/address/credit_card também são removidos (ver
      // grupo "Fase 15.8" abaixo) — esse canal só consome username/
      // password/passkey.
      final fullJson = entry.toJson()
        ..remove('totp_secret')
        ..remove('document')
        ..remove('address')
        ..remove('credit_card');
      expect(extensionJson, equals(fullJson));
    });
  });

  group('VaultEntry schema Fase 15.1 (document/address/creditCard)', () {
    VaultEntry credentialEntry() => VaultEntry(
          id: '1',
          site: 'github.com',
          url: '',
          username: 'fab',
          password: 'x',
          notes: '',
          createdAt: DateTime.now().toUtc(),
          updatedAt: DateTime.now().toUtc(),
        );

    test('old JSON without "type"/document/address/creditCard parses as credential', () {
      final oldJson = {
        'id': '1',
        'site': 'github.com',
        'url': '',
        'username': 'fab',
        'password': 'x',
        'notes': '',
        'profiles': <String>[],
        'created_at': 0,
        'updated_at': 0,
      };

      final entry = VaultEntry.fromJson(oldJson);

      expect(entry.type, EntryType.credential);
      expect(entry.document, isNull);
      expect(entry.address, isNull);
      expect(entry.creditCard, isNull);
    });

    test('document entry round-trips through JSON', () {
      final entry = VaultEntry(
        id: '1',
        site: '',
        url: '',
        username: '',
        password: '',
        notes: '',
        type: EntryType.document,
        document: const DocumentData(
          name: 'RG',
          fileName: 'rg.pdf',
          fileSizeBytes: 12345,
          mimeType: 'application/pdf',
        ),
        createdAt: DateTime.now().toUtc(),
        updatedAt: DateTime.now().toUtc(),
      );

      final reparsed = VaultEntry.fromJson(entry.toJson());

      expect(reparsed.type, EntryType.document);
      expect(reparsed.document?.name, 'RG');
      expect(reparsed.document?.fileSizeBytes, 12345);
      expect(reparsed.address, isNull);
      expect(reparsed.creditCard, isNull);
    });

    test('address entry round-trips through JSON', () {
      final entry = VaultEntry(
        id: '1',
        site: '',
        url: '',
        username: '',
        password: '',
        notes: '',
        type: EntryType.address,
        address: const AddressData(
          label: 'Casa',
          fullName: 'Fabio Junior',
          street: 'Rua X',
          number: '123',
          neighborhood: 'Centro',
          city: 'São Paulo',
          state: 'SP',
          zipCode: '01000-000',
          country: 'BR',
        ),
        createdAt: DateTime.now().toUtc(),
        updatedAt: DateTime.now().toUtc(),
      );

      final reparsed = VaultEntry.fromJson(entry.toJson());

      expect(reparsed.type, EntryType.address);
      expect(reparsed.address?.city, 'São Paulo');
      expect(reparsed.document, isNull);
      expect(reparsed.creditCard, isNull);
    });

    test('credit card entry round-trips through JSON', () {
      final entry = VaultEntry(
        id: '1',
        site: '',
        url: '',
        username: '',
        password: '',
        notes: '',
        type: EntryType.creditCard,
        creditCard: const CreditCardData(
          label: 'Nubank',
          cardHolderName: 'Fabio Junior',
          cardNumber: '4111111111111111',
          expiryMonth: '12',
          expiryYear: '2030',
          cvv: '123',
          cardNetwork: CardNetwork.visa,
        ),
        createdAt: DateTime.now().toUtc(),
        updatedAt: DateTime.now().toUtc(),
      );

      final reparsed = VaultEntry.fromJson(entry.toJson());

      expect(reparsed.type, EntryType.creditCard);
      expect(reparsed.creditCard?.cardNumber, '4111111111111111');
      expect(reparsed.creditCard?.cardNetwork, CardNetwork.visa);
      expect(reparsed.document, isNull);
      expect(reparsed.address, isNull);
    });

    test('unknown card_network falls back to other (forward-compat)', () {
      final json = {
        'label': 'x',
        'card_holder_name': 'x',
        'card_number': 'x',
        'expiry_month': 'x',
        'expiry_year': 'x',
        'cvv': 'x',
        'card_network': 'some_future_network',
      };

      expect(CreditCardData.fromJson(json).cardNetwork, CardNetwork.other);
    });

    test('unknown type falls back to credential (forward-compat)', () {
      expect(EntryType.fromJson('some_future_type'), EntryType.credential);
      expect(EntryType.fromJson(null), EntryType.credential);
    });

    test('copyWith preserves document/address/creditCard when not passed', () {
      final entry = credentialEntry().copyWith(
        type: EntryType.address,
        address: const AddressData(
          label: 'Casa',
          fullName: 'Fabio Junior',
          street: 'Rua X',
          number: '123',
          neighborhood: 'Centro',
          city: 'São Paulo',
          state: 'SP',
          zipCode: '01000-000',
          country: 'BR',
        ),
      );

      final copy = entry.copyWith(favorite: true);

      expect(copy.type, EntryType.address);
      expect(copy.address?.city, 'São Paulo');
      expect(copy.favorite, isTrue);
    });

    test('copyWith clears document/address/creditCard when explicitly passed null', () {
      final entry = credentialEntry().copyWith(
        type: EntryType.document,
        document: const DocumentData(
          name: 'RG',
          fileName: 'rg.pdf',
          fileSizeBytes: 1,
          mimeType: 'application/pdf',
        ),
      );

      final cleared = entry.copyWith(type: EntryType.credential, document: null);

      expect(cleared.document, isNull);
    });
  });

  group('VaultEntry.validate() (Fase 15.3 safety net)', () {
    VaultEntry credentialEntry() => VaultEntry(
          id: '1',
          site: 'github.com',
          url: '',
          username: 'fab',
          password: 'x',
          notes: '',
          createdAt: DateTime.now().toUtc(),
          updatedAt: DateTime.now().toUtc(),
        );

    const document = DocumentData(
      name: 'RG',
      fileName: 'rg.pdf',
      fileSizeBytes: 12345,
      mimeType: 'application/pdf',
    );
    const address = AddressData(
      label: 'Casa',
      fullName: 'Fabio Junior',
      street: 'Rua X',
      number: '123',
      neighborhood: 'Centro',
      city: 'São Paulo',
      state: 'SP',
      zipCode: '01000-000',
      country: 'BR',
    );
    const creditCard = CreditCardData(
      label: 'Nubank',
      cardHolderName: 'Fabio Junior',
      cardNumber: '4111111111111111',
      expiryMonth: '12',
      expiryYear: '2030',
      cvv: '123',
      cardNetwork: CardNetwork.visa,
    );

    test('credential with no data group is valid', () {
      expect(() => credentialEntry().validate(), returnsNormally);
    });

    test('document with only the document group is valid', () {
      final entry = credentialEntry().copyWith(type: EntryType.document, document: document);
      expect(() => entry.validate(), returnsNormally);
    });

    test('credential with a document group set is invalid', () {
      final entry = credentialEntry().copyWith(document: document);
      expect(() => entry.validate(), throwsException);
    });

    test('document type without its data group is invalid', () {
      final entry = credentialEntry().copyWith(type: EntryType.document);
      expect(() => entry.validate(), throwsException);
    });

    test('address type carrying a leftover creditCard group is invalid', () {
      final entry = credentialEntry().copyWith(
        type: EntryType.address,
        address: address,
        creditCard: creditCard,
      );
      expect(() => entry.validate(), throwsException);
    });
  });

  group('VaultRepository Fase 15.3 (CRUD dos tipos novos + validate())', () {
    const document = DocumentData(
      name: 'RG',
      fileName: 'rg.pdf',
      fileSizeBytes: 12345,
      mimeType: 'application/pdf',
    );
    const address = AddressData(
      label: 'Casa',
      fullName: 'Fabio Junior',
      street: 'Rua X',
      number: '123',
      neighborhood: 'Centro',
      city: 'São Paulo',
      state: 'SP',
      zipCode: '01000-000',
      country: 'BR',
    );
    const creditCard = CreditCardData(
      label: 'Nubank',
      cardHolderName: 'Fabio Junior',
      cardNumber: '4111111111111111',
      expiryMonth: '12',
      expiryYear: '2030',
      cvv: '123',
      cardNetwork: CardNetwork.visa,
    );

    test('addEntry persists a document entry and round-trips via listEntries', () async {
      await repo.addEntry(
        site: '', username: '', password: '',
        type: EntryType.document, document: document,
      );

      final entries = await repo.listEntries();
      expect(entries, hasLength(1));
      expect(entries.single.type, EntryType.document);
      expect(entries.single.document?.name, 'RG');
      expect(entries.single.address, isNull);
      expect(entries.single.creditCard, isNull);
    });

    test('addEntry persists an address entry and round-trips via listEntries', () async {
      await repo.addEntry(
        site: '', username: '', password: '',
        type: EntryType.address, address: address,
      );

      final entries = await repo.listEntries();
      expect(entries.single.type, EntryType.address);
      expect(entries.single.address?.city, 'São Paulo');
    });

    test('addEntry persists a credit card entry and round-trips via listEntries', () async {
      await repo.addEntry(
        site: '', username: '', password: '',
        type: EntryType.creditCard, creditCard: creditCard,
      );

      final entries = await repo.listEntries();
      expect(entries.single.type, EntryType.creditCard);
      expect(entries.single.creditCard?.cardNumber, '4111111111111111');
    });

    test('addEntry rejects a type/data-group mismatch and does not bump version', () async {
      final before = await repo.currentVersion();

      await expectLater(
        repo.addEntry(site: '', username: '', password: '', type: EntryType.document),
        throwsException,
      );

      expect(await repo.currentVersion(), before);
      expect(await repo.listEntries(), isEmpty);
    });

    test(
      'updateEntry rejects switching type without clearing the old data group '
      '(regression: the exact bug found on Desktop in 15.2)',
      () async {
        final doc = await repo.addEntry(
          site: '', username: '', password: '',
          type: EntryType.document, document: document,
        );
        final beforeVersion = await repo.currentVersion();

        // Troca pra "address" mas esquece de zerar `document` — exatamente o
        // bug achado no Desktop (VaultManagement.tsx) durante a 15.2, quando
        // `buildEntryPayload` não zerava explicitamente os outros grupos.
        await expectLater(
          repo.updateEntry(doc.copyWith(type: EntryType.address, address: address)),
          throwsException,
        );

        expect(await repo.currentVersion(), beforeVersion);
      },
    );

    test('updateEntry accepts switching type when the old data group is explicitly cleared', () async {
      final doc = await repo.addEntry(
        site: '', username: '', password: '',
        type: EntryType.document, document: document,
      );

      final updated = await repo.updateEntry(doc.copyWith(
        type: EntryType.address,
        document: null,
        address: address,
      ));

      expect(updated.type, EntryType.address);
      expect(updated.document, isNull);
      expect(updated.address?.city, 'São Paulo');
    });
  });

  group('Fase 15.7 (documentos separados do blob principal)', () {
    test('writeDocumentBlob + readDocumentBlob round-trips', () async {
      final bytes = Uint8List.fromList(utf8.encode('conteudo do documento'));
      final blob = await repo.writeDocumentBlob('id1', bytes);

      final read = await repo.readDocumentBlob('id1');

      expect(read, equals(blob));
      expect(read, equals(bytes)); // _FakeCipherService é passthrough
    });

    test('readDocumentBlob returns null when nothing cached yet', () async {
      expect(await repo.readDocumentBlob('never-written'), isNull);
    });

    test('cacheDocumentBlobRaw stores bytes without re-encrypting', () async {
      final alreadyEncrypted = Uint8List.fromList([1, 2, 3, 4]);
      await repo.cacheDocumentBlobRaw('id1', alreadyEncrypted);

      expect(await repo.readDocumentBlob('id1'), equals(alreadyEncrypted));
    });

    test(
        'setAsideUnreadableLocalCache (P89) também limpa vault_documents/ '
        '(P93, achado pelo /code-review: cache de documento sobrevivia a uma '
        'rotação de DEK vinda de outro device, ficando ilegível pra sempre)',
        () async {
      final bytes = Uint8List.fromList(utf8.encode('conteudo do documento'));
      await repo.writeDocumentBlob('doc1', bytes);
      expect(await repo.readDocumentBlob('doc1'), isNotNull);

      await repo.setAsideUnreadableLocalCache();

      expect(await repo.readDocumentBlob('doc1'), isNull);
    });

    test(
        'setAsideUnreadableLocalCache (P169) guarda em vault_documents.unreadable '
        'o documento sem cid, que só existia ali', () async {
      final cipher = _GatedCipherService();
      final locked = VaultRepository(
        cipherService: cipher,
        testPath: vaultPath,
      );
      final entry = await locked.addEntry(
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
      final encrypted = await locked.writeDocumentBlob(
          entry.id, Uint8List.fromList(utf8.encode('conteudo do RG')));
      expect(entry.document?.cid, isNull);
      cipher.broken = true;

      await locked.setAsideUnreadableLocalCache();

      final backup = File('$vaultPath.documents.unreadable/${entry.id}.enc');
      expect(await backup.exists(), isTrue,
          reason: 'a única cópia do documento sem cid não pode ser apagada');
      expect(await backup.readAsBytes(), equals(encrypted));
      // O caminho ativo fica limpo: quem tem cid rebusca pelo cid (P93).
      expect(await locked.readDocumentBlob(entry.id), isNull);
      expect(await Directory('$vaultPath.documents').exists(), isFalse);
    });

    test(
        'setAsideUnreadableLocalCache (P169) junta os documentos novos ao '
        'backup sem apagar os anteriores', () async {
      final cipher = _GatedCipherService();
      final locked = VaultRepository(
        cipherService: cipher,
        testPath: vaultPath,
      );
      Future<VaultEntry> addDoc() => locked.addEntry(
            site: '',
            username: '',
            password: '',
            type: EntryType.document,
            document: const DocumentData(
              name: 'RG',
              fileName: 'rg.pdf',
              fileSizeBytes: 4,
              mimeType: 'application/pdf',
            ),
          );

      final first = await addDoc();
      final firstBlob = await locked.writeDocumentBlob(
          first.id, Uint8List.fromList(utf8.encode('um')));
      cipher.broken = true;
      await locked.setAsideUnreadableLocalCache();

      cipher.broken = false;
      final second = await addDoc();
      final secondBlob = await locked.writeDocumentBlob(
          second.id, Uint8List.fromList(utf8.encode('dois')));
      cipher.broken = true;
      await locked.setAsideUnreadableLocalCache();

      final backupDir = Directory('$vaultPath.documents.unreadable');
      final firstBackup = File('${backupDir.path}/${first.id}.enc');
      final secondBackup = File('${backupDir.path}/${second.id}.enc');
      expect(await firstBackup.exists(), isTrue);
      expect(await firstBackup.readAsBytes(), equals(firstBlob));
      expect(await secondBackup.exists(), isTrue);
      expect(await secondBackup.readAsBytes(), equals(secondBlob));
      expect(await Directory('$vaultPath.documents').exists(), isFalse);
    });

    test(
        'setAsideUnreadableLocalCache (P169) guarda as três versões de um '
        'mesmo documento', () async {
      final cipher = _GatedCipherService();
      final locked = VaultRepository(
        cipherService: cipher,
        testPath: vaultPath,
      );
      final entry = await locked.addEntry(
        site: '',
        username: '',
        password: '',
        type: EntryType.document,
        document: const DocumentData(
          name: 'RG',
          fileName: 'rg.pdf',
          fileSizeBytes: 4,
          mimeType: 'application/pdf',
        ),
      );
      final oldBlob = await locked.writeDocumentBlob(
          entry.id, Uint8List.fromList(utf8.encode('velho')));
      cipher.broken = true;
      await locked.setAsideUnreadableLocalCache();
      final backupDir = Directory('$vaultPath.documents.unreadable');
      final original = File('${backupDir.path}/${entry.id}.enc');
      expect(await original.readAsBytes(), equals(oldBlob));

      cipher.broken = false;
      await locked.addEntry(site: 'x.com', username: 'u', password: 'p');
      final newBlob = await locked.writeDocumentBlob(
          entry.id, Uint8List.fromList(utf8.encode('novo')));
      cipher.broken = true;
      await locked.setAsideUnreadableLocalCache();

      cipher.broken = false;
      await locked.addEntry(site: 'y.com', username: 'u', password: 'p');
      final thirdBlob = await locked.writeDocumentBlob(
          entry.id, Uint8List.fromList(utf8.encode('mais novo')));
      cipher.broken = true;
      await locked.setAsideUnreadableLocalCache();

      expect(await original.readAsBytes(), equals(oldBlob));
      expect(await File('${backupDir.path}/${entry.id}.enc.1').readAsBytes(),
          equals(newBlob));
      expect(await File('${backupDir.path}/${entry.id}.enc.2').readAsBytes(),
          equals(thirdBlob));
      final files = await backupDir.list().where((e) => e is File).toList();
      expect(files, hasLength(3));
    });

    test(
        'setAsideUnreadableLocalCache (P169) sem vault_documents/ não apaga '
        'o backup anterior', () async {
      final cipher = _GatedCipherService();
      final locked = VaultRepository(
        cipherService: cipher,
        testPath: vaultPath,
      );
      final entry = await locked.addEntry(
        site: '',
        username: '',
        password: '',
        type: EntryType.document,
        document: const DocumentData(
          name: 'RG',
          fileName: 'rg.pdf',
          fileSizeBytes: 4,
          mimeType: 'application/pdf',
        ),
      );
      final blob = await locked.writeDocumentBlob(
          entry.id, Uint8List.fromList(utf8.encode('um')));
      cipher.broken = true;
      await locked.setAsideUnreadableLocalCache();
      final backup = File('$vaultPath.documents.unreadable/${entry.id}.enc');
      expect(await backup.readAsBytes(), equals(blob));

      // O sync grava um cofre novo (na outra chave) e ninguém abre documento,
      // então vault_documents/ não existe; o próximo descarte tem vault.enc
      // ilegível como em produção.
      cipher.broken = false;
      await locked.addEntry(site: 'x.com', username: 'u', password: 'p');
      cipher.broken = true;
      expect(await File(vaultPath).exists(), isTrue);

      await locked.setAsideUnreadableLocalCache();

      expect(await backup.exists(), isTrue);
      expect(await backup.readAsBytes(), equals(blob));
    });

    test(
        'setAsideUnreadableLocalCache (P169) falha no backup de documentos '
        'antes de apagar o vault.enc', () async {
      final cipher = _GatedCipherService();
      final locked = VaultRepository(
        cipherService: cipher,
        testPath: vaultPath,
      );
      final entry = await locked.addEntry(
        site: '',
        username: '',
        password: '',
        type: EntryType.document,
        document: const DocumentData(
          name: 'RG',
          fileName: 'rg.pdf',
          fileSizeBytes: 4,
          mimeType: 'application/pdf',
        ),
      );
      await locked.writeDocumentBlob(
          entry.id, Uint8List.fromList(utf8.encode('um')));
      // Um arquivo no lugar da pasta de backup faz o backup lançar.
      await File('$vaultPath.documents.unreadable').writeAsBytes([1]);
      final beforeVault = await File(vaultPath).readAsBytes();
      cipher.broken = true;

      await expectLater(locked.setAsideUnreadableLocalCache(),
          throwsA(isA<FileSystemException>()));

      expect(await File(vaultPath).readAsBytes(), equals(beforeVault));
      expect(await File('$vaultPath.unreadable').exists(), isFalse);
      expect(await locked.readDocumentBlob(entry.id), isNotNull);
    });

    test('documentNeedsPin is true when never pinned', () {
      final blob = Uint8List.fromList(utf8.encode('conteudo'));
      expect(repo.documentNeedsPin(blob, null), isTrue);
    });

    test('documentNeedsPin is false when content unchanged', () {
      final blob = Uint8List.fromList(utf8.encode('conteudo cifrado fake'));
      final hash = bytesToHex(keccak256(blob), include0x: true);
      expect(repo.documentNeedsPin(blob, hash), isFalse);
    });

    test('documentNeedsPin is true when content changed', () {
      final oldBlob = Uint8List.fromList(utf8.encode('conteudo antigo'));
      final newBlob = Uint8List.fromList(utf8.encode('conteudo novo, diferente'));
      final oldHash = bytesToHex(keccak256(oldBlob), include0x: true);
      expect(repo.documentNeedsPin(newBlob, oldHash), isTrue);
    });

    test('document entry toJson never includes file_data', () {
      const doc = DocumentData(
        name: 'RG', fileName: 'rg.pdf', fileSizeBytes: 5, mimeType: 'application/pdf',
      );
      expect(doc.toJson().containsKey('file_data'), isFalse);
    });

    test('DocumentData round-trips cid and content_hash through JSON', () {
      const doc = DocumentData(
        name: 'RG', fileName: 'rg.pdf', fileSizeBytes: 5, mimeType: 'application/pdf',
        cid: 'bafy123', contentHash: '0xabc',
      );
      final reparsed = DocumentData.fromJson(doc.toJson());
      expect(reparsed.cid, 'bafy123');
      expect(reparsed.contentHash, '0xabc');
    });

    test('load() migrates old-format document (file_data embedded, no cid) into local cache', () async {
      // Simula um vault antigo (pré-Fase 15.7): file_data em base64 embutido
      // direto no JSON, sem cid/content_hash.
      final legacyContent = utf8.encode('conteudo legado do RG');
      final legacyVaultJson = jsonEncode({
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
      await File(vaultPath).writeAsBytes(utf8.encode(legacyVaultJson));

      final entries = await repo.listEntries();

      expect(entries.single.document?.cid, isNull);
      final cached = await repo.readDocumentBlob('doc1');
      expect(cached, isNotNull);
      expect(utf8.decode(cached!), 'conteudo legado do RG');
    });

    test('load() does not re-migrate a document that already has a cid', () async {
      final legacyVaultJson = jsonEncode({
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
              'file_data': base64Encode(utf8.encode('nunca deveria ser lido')),
              'file_size_bytes': 5,
              'mime_type': 'application/pdf',
              'cid': 'bafyalready',
              'content_hash': '0xdef',
            },
            'created_at': 0,
            'updated_at': 0,
          }
        ],
      });
      await File(vaultPath).writeAsBytes(utf8.encode(legacyVaultJson));

      await repo.listEntries();

      // Nunca migrado (já tinha cid) — cache local não deveria ter sido criado.
      expect(await repo.readDocumentBlob('doc1'), isNull);
    });

    String legacyDocumentVaultJson() {
      final legacyContent = utf8.encode('conteudo legado do RG');
      return jsonEncode({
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
    }

    test(
        'load() falha na migração de documento legado quando a escrita falha e '
        'preserva file_data no vault.enc', () async {
      final legacyJson = legacyDocumentVaultJson();
      await File(vaultPath).writeAsBytes(utf8.encode(legacyJson));
      // Um arquivo no lugar do diretório de documentos faz a escrita falhar.
      await File('$vaultPath.documents').writeAsString('bloqueio');

      await expectLater(
        repo.listEntries(),
        throwsA(isA<LegacyDocumentMigrationException>()
            .having((e) => e.cause, 'cause', isA<FileSystemException>())),
      );

      expect(await File(vaultPath).readAsString(), equals(legacyJson));

      // Sem o bloqueio, a próxima leitura migra o documento.
      await File('$vaultPath.documents').delete();
      final entries = await repo.listEntries();
      expect(entries.single.document?.cid, isNull);
      final cached = await repo.readDocumentBlob('doc1');
      expect(cached, isNotNull);
      expect(utf8.decode(cached!), 'conteudo legado do RG');
    });

    test(
        'setAsideUnreadableLocalCache não descarta o cofre quando falha a '
        'migração de documento legado', () async {
      final legacyJson = legacyDocumentVaultJson();
      await File(vaultPath).writeAsBytes(utf8.encode(legacyJson));
      await File('$vaultPath.documents').writeAsString('bloqueio');

      await expectLater(
        repo.setAsideUnreadableLocalCache(),
        throwsA(isA<LegacyDocumentMigrationException>()),
      );

      expect(await File(vaultPath).exists(), isTrue);
      expect(await File(vaultPath).readAsString(), equals(legacyJson));
      expect(await File('$vaultPath.unreadable').exists(), isFalse);
    });

    test('file_data legado em base64 inválido não trava o load e não cria blob', () async {
      final badJson = jsonEncode({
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
              'file_data': '%%%nao-e-base64%%%',
              'file_size_bytes': 5,
              'mime_type': 'application/pdf',
            },
            'created_at': 0,
            'updated_at': 0,
          }
        ],
      });
      await File(vaultPath).writeAsBytes(utf8.encode(badJson));

      final entries = await repo.listEntries();

      expect(entries.single.document?.cid, isNull);
      expect(await repo.readDocumentBlob('doc1'), isNull);
    });

    String documentVaultJson({
      required String cid,
      String? contentHash,
    }) =>
        jsonEncode({
          'version': 1,
          'entries': [
            {
              'id': 'doc1',
              'site': '', 'url': '', 'username': '', 'password': '', 'notes': '',
              'profiles': <String>[],
              'type': 'document',
              'document': {
                'name': 'RG',
                'file_name': 'rg.pdf',
                'file_size_bytes': 8,
                'mime_type': 'application/pdf',
                'cid': cid,
                if (contentHash != null) 'content_hash': contentHash,
              },
              'created_at': 0,
              'updated_at': 0,
            }
          ],
          'profile_names': <String>[],
          'device_permissions': <Object>[],
        });

    Map<String, dynamic> legacyDocEntryJson({
      required String id,
      required String fileData,
      String? cid,
    }) =>
        {
          'id': id,
          'site': '', 'url': '', 'username': '', 'password': '', 'notes': '',
          'profiles': <String>[],
          'type': 'document',
          'document': {
            'name': 'RG',
            'file_name': 'rg.pdf',
            'file_data': fileData,
            'file_size_bytes': 5,
            'mime_type': 'application/pdf',
            if (cid != null) 'cid': cid,
            if (cid != null) 'content_hash': '0xdef',
          },
          'created_at': 0,
          'updated_at': 0,
        };

    Map<String, dynamic> legacyDocumentBackupMap({
      required String fileData,
      String id = 'doc1',
      String? cid,
      String? arweaveWalletJwk,
      List<Map<String, dynamic>> extraEntries = const [],
    }) =>
        {
          'version': 1,
          'entries': [
            legacyDocEntryJson(id: id, fileData: fileData, cid: cid),
            ...extraEntries,
          ],
          'profile_names': <String>[],
          'device_permissions': <Object>[],
          if (arweaveWalletJwk != null) 'arweave_wallet_jwk': arweaveWalletJwk,
        };

    Map<String, dynamic> existingDocumentVaultMap() => {
          'version': 1,
          'entries': [
            {
              'id': 'doc1',
              'site': '',
              'url': '',
              'username': '',
              'password': '',
              'notes': '',
              'profiles': <String>[],
              'type': 'document',
              'document': {
                'name': 'RG',
                'file_name': 'rg.pdf',
                'file_size_bytes': 5,
                'mime_type': 'application/pdf',
              },
              'created_at': 0,
              'updated_at': 0,
            }
          ],
          'profile_names': <String>[],
          'device_permissions': <Object>[],
        };

    Future<List<String>> docFileNames() async {
      final dir = Directory('$vaultPath.documents');
      if (!await dir.exists()) return [];
      final names = await dir
          .list()
          .map((e) => e.path.split(Platform.pathSeparator).last)
          .toList();
      names.sort();
      return names;
    }

    Future<Uint8List> backupBlob(Map<String, dynamic> map) =>
        BackupCipherService().encrypt(
            Uint8List.fromList(utf8.encode(jsonEncode(map))), 'senha-forte');

    // P160.10/P169: importBackup precisa migrar `file_data` legado antes de
    // gravar, como o `_load()` já faz.
    test('importBackup migra file_data legado para o cache local', () async {
      final docsDir = Directory('$vaultPath.documents');
      await docsDir.create(recursive: true);
      await File('${docsDir.path}/doc1.enc')
          .writeAsBytes(Uint8List.fromList(utf8.encode('blob antigo')));
      final content = utf8.encode('conteudo legado do RG');
      final blob = await backupBlob(legacyDocumentBackupMap(
          fileData: base64Encode(content)));

      await repo.importBackup(blob, 'senha-forte');

      final entries = await repo.listEntries();
      expect(entries.single.document?.cid, isNull);
      final cached = await repo.readDocumentBlob('doc1');
      expect(cached, isNotNull);
      expect(utf8.decode(cached!), 'conteudo legado do RG');
      expect(await docFileNames(), ['doc1.enc']);
    });

    test(
        'importBackup falha na migração legada sem sobrescrever o cofre nem '
        'importar a wallet', () async {
      await repo.addEntry(site: 'github.com', username: 'antigo', password: 'p');
      final before = await File(vaultPath).readAsBytes();
      // Um arquivo no lugar do diretório de documentos faz a escrita falhar.
      await File('$vaultPath.documents').writeAsString('bloqueio');
      final wallet = _FakeArweaveWalletService();
      final dest = VaultRepository(
        cipherService: _FakeCipherService(),
        testPath: vaultPath,
        arweaveWalletService: wallet,
      );
      final blob = await backupBlob(legacyDocumentBackupMap(
        fileData: base64Encode(utf8.encode('conteudo legado do RG')),
        arweaveWalletJwk: '{"kty":"RSA"}',
      ));

      await expectLater(
        dest.importBackup(blob, 'senha-forte'),
        throwsA(isA<LegacyDocumentMigrationException>()
            .having((e) => e.cause, 'cause', isA<FileSystemException>())),
      );

      expect(await File(vaultPath).readAsBytes(), equals(before));
      expect(wallet.stored, isNull);
    });

    test('importBackup recusa cartão ilegível antes de gravar documento legado',
        () async {
      fakeSecureStorage['truthid_vault_key'] =
          base64Encode(List<int>.filled(32, 0xA1));
      final cardNumber = base64Encode(await VaultCipherService()
          .encrypt(Uint8List.fromList(utf8.encode('4111111111111111'))));
      final cardCvv = base64Encode(await VaultCipherService()
          .encrypt(Uint8List.fromList(utf8.encode('123'))));
      fakeSecureStorage['truthid_vault_key'] =
          base64Encode(List<int>.filled(32, 0xB2));
      final destPath = '${tempDir.path}/ordem.enc';
      final dest = VaultRepository(
        cipherService: VaultCipherService(),
        testPath: destPath,
      );
      final map = legacyDocumentBackupMap(
          fileData: base64Encode(utf8.encode('conteudo legado do RG')));
      (map['entries'] as List).add({
        'id': 'card1',
        'site': '', 'url': '', 'username': '', 'password': '', 'notes': '',
        'profiles': <String>[],
        'type': 'creditCard',
        'credit_card': {
          'label': 'Nubank',
          'card_holder_name': 'Fabio Junior',
          'card_number': cardNumber,
          'expiry_month': '12',
          'expiry_year': '2030',
          'cvv': cardCvv,
          'card_network': 'visa',
        },
        'created_at': 0,
        'updated_at': 0,
      });
      final blob = await backupBlob(map);

      await expectLater(dest.importBackup(blob, 'senha-forte'),
          throwsA(isA<UnreadableBackupCardsException>()));
      expect(await dest.readDocumentBlob('doc1'), isNull);
    });

    test('importBackup não migra documento legado que já tem cid', () async {
      final blob = await backupBlob(legacyDocumentBackupMap(
        fileData: base64Encode(utf8.encode('nao deveria ser lido')),
        cid: 'bafyalready',
      ));

      await repo.importBackup(blob, 'senha-forte');

      expect(await repo.readDocumentBlob('doc1'), isNull);
    });

    test('importBackup com file_data legado em base64 inválido não cria blob',
        () async {
      final blob = await backupBlob(
          legacyDocumentBackupMap(fileData: '%%%nao-e-base64%%%'));

      await repo.importBackup(blob, 'senha-forte');

      expect((await repo.listEntries()).single.document?.cid, isNull);
      expect(await repo.readDocumentBlob('doc1'), isNull);
    });

    test('importBackup recusa entry.id com path traversal antes de escrever',
        () async {
      await File(vaultPath)
          .writeAsBytes(utf8.encode(jsonEncode(existingDocumentVaultMap())));
      final before = await File(vaultPath).readAsBytes();
      for (final badId in ['../vault', 'CON', 'a/b', 'doc 1']) {
        final blob = await backupBlob(legacyDocumentBackupMap(
          id: badId,
          fileData: base64Encode(utf8.encode('conteudo legado do RG')),
        ));

        await expectLater(
          repo.importBackup(blob, 'senha-forte'),
          throwsA(isA<FormatException>()),
        );
        expect(await File(vaultPath).readAsBytes(), equals(before));
        expect(await Directory('$vaultPath.documents').exists(), isFalse);
      }
    });

    test('importBackup recusa entry.id inválido em entrada sem documento',
        () async {
      await File(vaultPath)
          .writeAsBytes(utf8.encode(jsonEncode(existingDocumentVaultMap())));
      final before = await File(vaultPath).readAsBytes();
      final map = {
        'version': 1,
        'entries': [
          {
            'id': '../x',
            'site': 'x.com',
            'url': '',
            'username': 'u',
            'password': 'p',
            'notes': '',
            'profiles': <String>[],
            'type': 'credential',
            'created_at': 0,
            'updated_at': 0,
          }
        ],
        'profile_names': <String>[],
        'device_permissions': <Object>[],
      };
      final blob = await backupBlob(map);

      await expectLater(repo.importBackup(blob, 'senha-forte'),
          throwsA(isA<FormatException>()));
      expect(await File(vaultPath).readAsBytes(), equals(before));
      expect(await Directory('$vaultPath.documents').exists(), isFalse);
    });

    test('entry.id: tabela de inválidos e aceitos', () async {
      final rejected = [
        '',
        '.',
        '..',
        'a/b',
        r'a\b',
        'a\u0000b',
        'doc 1',
        'con',
        'con.txt',
        'PRN',
        'AUX',
        'NUL',
        'COM1',
        'LPT9',
        List.filled(129, 'a').join(),
      ];
      final accepted = [
        'doc1',
        'e-example.com',
        'com10',
        'CONSOLE',
        'abc_123_X',
        List.filled(128, 'a').join(),
      ];
      final wrong = <String>[];
      for (final id in rejected) {
        try {
          final out = await repo.readDocumentBlob(id);
          wrong.add('$id foi aceito (retornou $out)');
        } on FormatException {
          // esperado
        }
      }
      for (final id in accepted) {
        try {
          final out = await repo.readDocumentBlob(id);
          if (out != null) wrong.add('$id devolveu blob inesperado');
        } catch (e) {
          wrong.add('$id foi recusado: $e');
        }
      }
      expect(wrong, isEmpty);
    });

    test('importBackup rejeita ids duplicados só por caixa antes de escrever',
        () async {
      await File(vaultPath)
          .writeAsBytes(utf8.encode(jsonEncode(existingDocumentVaultMap())));
      final before = await File(vaultPath).readAsBytes();
      final blob = await backupBlob(legacyDocumentBackupMap(
        id: 'Doc1',
        fileData: base64Encode(utf8.encode('conteudo 1')),
        extraEntries: [
          legacyDocEntryJson(
            id: 'doc1',
            fileData: base64Encode(utf8.encode('conteudo 2')),
          ),
        ],
      ));

      await expectLater(
        repo.importBackup(blob, 'senha-forte'),
        throwsA(isA<FormatException>().having(
            (e) => e.message, 'message', 'duplicate vault entry id')),
      );
      expect(await File(vaultPath).readAsBytes(), equals(before));
      expect(await Directory('$vaultPath.documents').exists(), isFalse);
    });

    test(
        'importBackup rejeita ids duplicados só por caixa em entradas sem documento',
        () async {
      await File(vaultPath)
          .writeAsBytes(utf8.encode(jsonEncode(existingDocumentVaultMap())));
      final before = await File(vaultPath).readAsBytes();
      Map<String, dynamic> credential(String id) => {
            'id': id,
            'site': 'x.com',
            'url': '',
            'username': 'u',
            'password': 'p',
            'notes': '',
            'profiles': <String>[],
            'type': 'credential',
            'created_at': 0,
            'updated_at': 0,
          };
      final blob = await backupBlob({
        'version': 1,
        'entries': [credential('Doc1'), credential('doc1')],
        'profile_names': <String>[],
        'device_permissions': <Object>[],
      });

      await expectLater(
        repo.importBackup(blob, 'senha-forte'),
        throwsA(isA<FormatException>().having(
            (e) => e.message, 'message', 'duplicate vault entry id')),
      );
      expect(await File(vaultPath).readAsBytes(), equals(before));
      expect(await Directory('$vaultPath.documents').exists(), isFalse);
    });

    test('load() rejeita cofre com ids duplicados só por caixa', () async {
      Map<String, dynamic> credential(String id) => {
            'id': id,
            'site': 'x.com',
            'url': '',
            'username': 'u',
            'password': 'p',
            'notes': '',
            'profiles': <String>[],
            'type': 'credential',
            'created_at': 0,
            'updated_at': 0,
          };
      await File(vaultPath).writeAsBytes(utf8.encode(jsonEncode({
        'version': 1,
        'entries': [credential('Doc1'), credential('doc1')],
        'profile_names': <String>[],
        'device_permissions': <Object>[],
      })));

      await expectLater(
        repo.listEntries(),
        throwsA(isA<FormatException>().having(
            (e) => e.message, 'message', 'duplicate vault entry id')),
      );
    });

    test('load() recusa cofre com entry.id inválido em entrada sem documento',
        () async {
      final badVault = jsonEncode({
        'version': 1,
        'entries': [
          {
            'id': '../x',
            'site': 'x.com',
            'url': '',
            'username': 'u',
            'password': 'p',
            'notes': '',
            'profiles': <String>[],
            'type': 'credential',
            'created_at': 0,
            'updated_at': 0,
          }
        ],
        'profile_names': <String>[],
        'device_permissions': <Object>[],
      });
      await File(vaultPath).writeAsBytes(utf8.encode(badVault));

      await expectLater(repo.listEntries(), throwsA(isA<FormatException>()));
    });

    test('importBackup com falha no save sem blob antigo remove o blob novo',
        () async {
      final dest = VaultRepository(
        cipherService: _FailOnSecondEncryptCipherService(),
        testPath: vaultPath,
      );
      final blob = await backupBlob(legacyDocumentBackupMap(
        fileData: base64Encode(utf8.encode('conteudo legado novo')),
      ));

      await expectLater(dest.importBackup(blob, 'senha-forte'),
          throwsA(isA<StateError>()));
      expect(await docFileNames(), isEmpty);
      expect(await File(vaultPath).exists(), isFalse);
    });

    test('importBackup com falha no 2º documento devolve o 1º ao blob antigo',
        () async {
      final docsDir = Directory('$vaultPath.documents');
      await docsDir.create(recursive: true);
      final oldBlob = Uint8List.fromList(utf8.encode('blob antigo'));
      await File('${docsDir.path}/doc1.enc').writeAsBytes(oldBlob);
      await Directory('${docsDir.path}/doc2.enc').create();
      final blob = await backupBlob(legacyDocumentBackupMap(
        fileData: base64Encode(utf8.encode('conteudo novo 1')),
        extraEntries: [
          legacyDocEntryJson(
            id: 'doc2',
            fileData: base64Encode(utf8.encode('conteudo novo 2')),
          ),
        ],
      ));

      await expectLater(
        repo.importBackup(blob, 'senha-forte'),
        throwsA(isA<LegacyDocumentMigrationException>()
            .having((e) => e.cause, 'cause', isA<FileSystemException>())
            .having((e) => e.toString(), 'mensagem',
                contains('document cache path is not a file'))),
      );
      expect(await File('${docsDir.path}/doc1.enc').readAsBytes(),
          equals(oldBlob));
      expect(await docFileNames(), ['doc1.enc', 'doc2.enc']);
      expect(await File(vaultPath).exists(), isFalse);
    });

    test('importBackup relata falha de rollback junto com o erro original',
        () async {
      await File(vaultPath)
          .writeAsBytes(utf8.encode(jsonEncode(existingDocumentVaultMap())));
      final docsDir = Directory('$vaultPath.documents');
      await docsDir.create(recursive: true);
      await File('${docsDir.path}/doc1.enc')
          .writeAsBytes(Uint8List.fromList(utf8.encode('blob antigo')));
      final wallet = _CallbackArweaveWalletService(() async {
        final finalFile = File('${docsDir.path}/doc1.enc');
        if (await finalFile.exists()) await finalFile.delete();
        await Directory('${docsDir.path}/doc1.enc').create();
      });
      final dest = VaultRepository(
        cipherService: _FakeCipherService(),
        testPath: vaultPath,
        arweaveWalletService: wallet,
      );
      final blob = await backupBlob(legacyDocumentBackupMap(
        fileData: base64Encode(utf8.encode('conteudo legado novo')),
        arweaveWalletJwk: '{"kty":"RSA"}',
      ));

      await expectLater(
        dest.importBackup(blob, 'senha-forte'),
        throwsA(isA<LegacyDocumentMigrationException>().having(
          (e) => e.toString(),
          'mensagem',
          allOf(contains('document rollback failed'),
              contains('wallet import failed')),
        )),
      );
    });

    test(
        'importBackup com falha na wallet restaura o blob existente e o cofre',
        () async {
      await File(vaultPath)
          .writeAsBytes(utf8.encode(jsonEncode(existingDocumentVaultMap())));
      final docsDir = Directory('$vaultPath.documents');
      await docsDir.create(recursive: true);
      final oldBlob = Uint8List.fromList(utf8.encode('blob antigo do cofre'));
      await File('${docsDir.path}/doc1.enc').writeAsBytes(oldBlob);
      final before = await File(vaultPath).readAsBytes();
      final dest = VaultRepository(
        cipherService: _FakeCipherService(),
        testPath: vaultPath,
        arweaveWalletService: _FailingImportArweaveWalletService(),
      );
      final blob = await backupBlob(legacyDocumentBackupMap(
        fileData: base64Encode(utf8.encode('conteudo legado novo')),
        arweaveWalletJwk: '{"kty":"RSA"}',
      ));

      await expectLater(
        dest.importBackup(blob, 'senha-forte'),
        throwsA(isA<StateError>()),
      );

      expect(await File(vaultPath).readAsBytes(), equals(before));
      expect(await File('${docsDir.path}/doc1.enc').readAsBytes(),
          equals(oldBlob));
      expect(await docFileNames(), ['doc1.enc']);
    });

    test('importBackup com falha no save restaura o blob existente e o cofre',
        () async {
      await File(vaultPath)
          .writeAsBytes(utf8.encode(jsonEncode(existingDocumentVaultMap())));
      final docsDir = Directory('$vaultPath.documents');
      await docsDir.create(recursive: true);
      final oldBlob = Uint8List.fromList(utf8.encode('blob antigo do cofre'));
      await File('${docsDir.path}/doc1.enc').writeAsBytes(oldBlob);
      final before = await File(vaultPath).readAsBytes();
      final dest = VaultRepository(
        cipherService: _FailOnSecondEncryptCipherService(),
        testPath: vaultPath,
      );
      final blob = await backupBlob(legacyDocumentBackupMap(
        fileData: base64Encode(utf8.encode('conteudo legado novo')),
      ));

      await expectLater(
        dest.importBackup(blob, 'senha-forte'),
        throwsA(isA<StateError>()),
      );

      expect(await File(vaultPath).readAsBytes(), equals(before));
      expect(await File('${docsDir.path}/doc1.enc').readAsBytes(),
          equals(oldBlob));
      expect(await docFileNames(), ['doc1.enc']);
    });

    test(
        'rollback do restore não apaga documento gravado durante o restore '
        '(writeDocumentBlob)', () async {
      final docsDir = Directory('$vaultPath.documents');
      await docsDir.create(recursive: true);
      await File('${docsDir.path}/doc1.enc')
          .writeAsBytes(Uint8List.fromList(utf8.encode('blob antigo')));
      final cipher = _GatedEncryptCipherService(call: 2, fail: true);
      addTearDown(cipher.release);
      final writerCipher = _GatedEncryptCipherService(call: 1);
      addTearDown(writerCipher.release);
      final dest = VaultRepository(cipherService: cipher, testPath: vaultPath);
      final writer =
          VaultRepository(cipherService: writerCipher, testPath: vaultPath);
      final blob = await backupBlob(legacyDocumentBackupMap(
        fileData: base64Encode(utf8.encode('conteudo legado novo')),
      ));

      final restore = expectLater(
          dest.importBackup(blob, 'senha-forte'), throwsA(isA<StateError>()));
      await cipher.reached;
      final novo = Uint8List.fromList(utf8.encode('conteudo gravado agora'));
      final writing = writer.writeDocumentBlob('doc1', novo);
      await writerCipher.reached;
      writerCipher.release();
      expect(
          await _completesWithin(
              writing, const Duration(milliseconds: 500)),
          isFalse);
      cipher.release();
      await restore;
      await writing;

      expect(await File('${docsDir.path}/doc1.enc').readAsBytes(), equals(novo));
      expect(await docFileNames(), ['doc1.enc']);
    });

    test(
        'rollback do restore não apaga blob cru gravado durante o restore '
        '(cacheDocumentBlobRaw)', () async {
      final docsDir = Directory('$vaultPath.documents');
      await docsDir.create(recursive: true);
      await File('${docsDir.path}/doc1.enc')
          .writeAsBytes(Uint8List.fromList(utf8.encode('blob antigo')));
      final cipher = _GatedEncryptCipherService(call: 2, fail: true);
      addTearDown(cipher.release);
      final dest = VaultRepository(cipherService: cipher, testPath: vaultPath);
      final writer = VaultRepository(
        cipherService: _FakeCipherService(),
        testPath: vaultPath,
      );
      final blob = await backupBlob(legacyDocumentBackupMap(
        fileData: base64Encode(utf8.encode('conteudo legado novo')),
      ));

      final restore = expectLater(
          dest.importBackup(blob, 'senha-forte'), throwsA(isA<StateError>()));
      await cipher.reached;
      final novo = Uint8List.fromList([9, 8, 7, 6]);
      final writing = writer.cacheDocumentBlobRaw('doc1', novo);
      expect(
          await _completesWithin(
              writing, const Duration(milliseconds: 500)),
          isFalse);
      cipher.release();
      await restore;
      await writing;

      expect(await File('${docsDir.path}/doc1.enc').readAsBytes(), equals(novo));
      expect(await docFileNames(), ['doc1.enc']);
    });

    test(
        'rollback do restore não desfaz a migração legada do load() feita '
        'durante o restore', () async {
      await File(vaultPath).writeAsBytes(utf8.encode(legacyDocumentVaultJson()));
      final docsDir = Directory('$vaultPath.documents');
      final cipher = _GatedEncryptCipherService(call: 2, fail: true);
      addTearDown(cipher.release);
      final dest = VaultRepository(cipherService: cipher, testPath: vaultPath);
      final blob = await backupBlob(legacyDocumentBackupMap(
        fileData: base64Encode(utf8.encode('conteudo legado novo')),
      ));

      final restore = expectLater(
          dest.importBackup(blob, 'senha-forte'), throwsA(isA<StateError>()));
      await cipher.reached;
      // Leitura concorrente: `_load()` migra o documento legado do cofre
      // local (que o restore que falhou deixou no lugar).
      final reading = repo.listEntries();
      expect(
          await _completesWithin(
              reading, const Duration(milliseconds: 500)),
          isFalse);
      cipher.release();
      await restore;
      final entries = await reading;

      expect(entries.single.document?.cid, isNull);
      final blobFile = File('${docsDir.path}/doc1.enc');
      expect(await blobFile.exists(), isTrue);
      expect(await blobFile.readAsBytes(),
          equals(utf8.encode('conteudo legado do RG')));
      expect(await docFileNames(), ['doc1.enc']);
    });

    test(
        'restore com sucesso não é sobrescrito pela migração legada do load() '
        'lida antes', () async {
      final backupMap = {
        'version': 1,
        'entries': [
          {
            'id': 'doc1',
            'site': '', 'url': '', 'username': '', 'password': '', 'notes': '',
            'profiles': <String>[],
            'type': 'document',
            'document': {
              'name': 'RG',
              'file_name': 'rg.pdf',
              'file_size_bytes': 17,
              'mime_type': 'application/pdf',
              'cid': 'cid-novo',
              'content_hash': '0xnovo',
            },
            'created_at': 0,
            'updated_at': 0,
          }
        ],
        'profile_names': <String>[],
        'device_permissions': <Object>[],
      };
      final blob = await backupBlob(backupMap);
      final probePath = '${vaultPath}_probe';
      final probe = VaultRepository(
        cipherService: _FakeCipherService(),
        testPath: probePath,
      );
      await probe.importBackup(blob, 'senha-forte');
      final newVaultBytes = await File(probePath).readAsBytes();
      final legacyMap =
          jsonDecode(legacyDocumentVaultJson()) as Map<String, dynamic>;
      final legacyDoc = ((legacyMap['entries'] as List).single
          as Map<String, dynamic>)['document'] as Map<String, dynamic>;
      legacyDoc['file_data'] = base64Encode(utf8.encode('x'));
      final legacyJson = jsonEncode(legacyMap);
      expect(utf8.encode(legacyJson).length,
          lessThanOrEqualTo(newVaultBytes.length));
      // Mesmo tamanho do cofre restaurado, conteúdo diferente: a comparação
      // de `_vaultFileEquals` tem de ser byte a byte, não só de tamanho.
      final oldVault = legacyJson +
          ' ' * (newVaultBytes.length - utf8.encode(legacyJson).length);
      expect(utf8.encode(oldVault).length, newVaultBytes.length);
      expect(utf8.encode(oldVault), isNot(equals(newVaultBytes)));
      await File(vaultPath).writeAsBytes(utf8.encode(oldVault));

      final cipher = _GatedEncryptCipherService(call: 1);
      addTearDown(cipher.release);
      final dest = VaultRepository(cipherService: cipher, testPath: vaultPath);

      final restore = dest.importBackup(blob, 'senha-forte');
      await cipher.reached;
      final reading = repo.listEntries();
      expect(
          await _completesWithin(
              reading, const Duration(milliseconds: 500)),
          isFalse);
      cipher.release();
      await restore;
      final entries = await reading;

      expect(entries.single.document?.cid, isNull);
      expect((await repo.listEntries()).single.document?.cid, 'cid-novo');
      expect(await docFileNames(), isEmpty);
      expect(await repo.readDocumentBlob('doc1'), isNull);
    });

    test(
        'readDocumentContent não cacheia blob de cid antigo depois do restore',
        () async {
      final fetched =
          Uint8List.fromList(utf8.encode('conteudo do cid antigo'));
      final oldHash = bytesToHex(keccak256(fetched), include0x: true);
      await File(vaultPath)
          .writeAsBytes(utf8.encode(documentVaultJson(
        cid: 'cid-antigo',
        contentHash: oldHash,
      )));
      final cipher = _GatedEncryptCipherService(call: 1);
      addTearDown(cipher.release);
      final dest = VaultRepository(cipherService: cipher, testPath: vaultPath);
      final blob = await backupBlob({
        'version': 1,
        'entries': [
          {
            'id': 'doc1',
            'site': '', 'url': '', 'username': '', 'password': '', 'notes': '',
            'profiles': <String>[],
            'type': 'document',
            'document': {
              'name': 'RG',
              'file_name': 'rg.pdf',
              'file_size_bytes': 17,
              'mime_type': 'application/pdf',
              'cid': 'cid-novo',
              'content_hash': '0xnovo',
            },
            'created_at': 0,
            'updated_at': 0,
          }
        ],
        'profile_names': <String>[],
        'device_permissions': <Object>[],
      });

      final restore = dest.importBackup(blob, 'senha-forte');
      await cipher.reached;
      final reading = repo.readDocumentContent(
        'doc1',
        cid: 'cid-antigo',
        contentHash: oldHash,
        gatewayClient: _FakeIpfsGatewayClient(fetched),
      );
      expect(
          await _completesWithin(
              reading.then<void>((_) {}), const Duration(milliseconds: 500)),
          isFalse);
      cipher.release();
      await restore;
      expect(await reading, equals(fetched));

      expect((await repo.listEntries()).single.document?.cid, 'cid-novo');
      expect(await docFileNames(), isEmpty);
      expect(await repo.readDocumentBlob('doc1'), isNull);
    });

    test('readDocumentContent cacheia o blob quando cid e hash ainda batem',
        () async {
      final fetched =
          Uint8List.fromList(utf8.encode('conteudo do cid atual'));
      final hash = bytesToHex(keccak256(fetched), include0x: true);
      await File(vaultPath).writeAsBytes(utf8.encode(documentVaultJson(
        cid: 'cid-1',
        contentHash: hash,
      )));

      final bytes = await repo.readDocumentContent(
        'doc1',
        cid: 'cid-1',
        contentHash: hash,
        gatewayClient: _FakeIpfsGatewayClient(fetched),
      );

      expect(bytes, equals(fetched));
      expect(await docFileNames(), ['doc1.enc']);
      expect(await repo.readDocumentBlob('doc1'), equals(fetched));
    });

    test('readDocumentContent não cacheia se o content_hash da entrada mudou',
        () async {
      final fetched = Uint8List.fromList(utf8.encode('conteudo do cid'));
      final hash = bytesToHex(keccak256(fetched), include0x: true);
      await File(vaultPath).writeAsBytes(utf8.encode(documentVaultJson(
        cid: 'cid-1',
        contentHash: '0xoutro-hash',
      )));

      final bytes = await repo.readDocumentContent(
        'doc1',
        cid: 'cid-1',
        contentHash: hash,
        gatewayClient: _FakeIpfsGatewayClient(fetched),
      );

      expect(bytes, equals(fetched));
      expect(await docFileNames(), isEmpty);
      expect(await repo.readDocumentBlob('doc1'), isNull);
    });

    test('readDocumentContent não cacheia se o cid da entrada mudou', () async {
      final fetched = Uint8List.fromList(utf8.encode('conteudo do cid'));
      final hash = bytesToHex(keccak256(fetched), include0x: true);
      await File(vaultPath).writeAsBytes(utf8.encode(documentVaultJson(
        cid: 'cid-novo',
        contentHash: hash,
      )));

      final bytes = await repo.readDocumentContent(
        'doc1',
        cid: 'cid-antigo',
        contentHash: hash,
        gatewayClient: _FakeIpfsGatewayClient(fetched),
      );

      expect(bytes, equals(fetched));
      expect(await docFileNames(), isEmpty);
      expect(await repo.readDocumentBlob('doc1'), isNull);
    });

    test('readDocumentContent com cofre ilegível não cacheia mas devolve o blob',
        () async {
      final fetched = Uint8List.fromList(utf8.encode('conteudo do cid'));
      final hash = bytesToHex(keccak256(fetched), include0x: true);
      await File(vaultPath).writeAsBytes(utf8.encode('nao e json'));

      final bytes = await repo.readDocumentContent(
        'doc1',
        cid: 'cid-1',
        contentHash: hash,
        gatewayClient: _FakeIpfsGatewayClient(fetched),
      );

      expect(bytes, equals(fetched));
      expect(await docFileNames(), isEmpty);
      expect(await repo.readDocumentBlob('doc1'), isNull);
    });

    test(
        'readDocumentContent com falha ao decifrar o cofre não cacheia mas '
        'devolve o blob', () async {
      final fetched = Uint8List.fromList(utf8.encode('conteudo do cid'));
      final hash = bytesToHex(keccak256(fetched), include0x: true);
      await File(vaultPath).writeAsBytes(utf8.encode(documentVaultJson(
        cid: 'cid-1',
        contentHash: hash,
      )));
      final failing = VaultRepository(
        cipherService: _FailFirstDecryptCipherService(),
        testPath: vaultPath,
      );

      final bytes = await failing.readDocumentContent(
        'doc1',
        cid: 'cid-1',
        contentHash: hash,
        gatewayClient: _FakeIpfsGatewayClient(fetched),
      );

      expect(bytes, equals(fetched));
      expect(await docFileNames(), isEmpty);
      expect(await repo.readDocumentBlob('doc1'), isNull);
    });

    test(
        'readDocumentContent segura o cofre contra edição concorrente durante '
        'a revalidação', () async {
      final fetched = Uint8List.fromList(utf8.encode('conteudo do cid'));
      final hash = bytesToHex(keccak256(fetched), include0x: true);
      await File(vaultPath).writeAsBytes(utf8.encode(documentVaultJson(
        cid: 'cid-1',
        contentHash: hash,
      )));
      final cipher = _GatedCipherService();
      addTearDown(cipher.release);
      final reader =
          VaultRepository(cipherService: cipher, testPath: vaultPath);
      final other = VaultRepository(
        cipherService: _FakeCipherService(),
        testPath: vaultPath,
      );

      cipher.arm();
      final reading = reader.readDocumentContent(
        'doc1',
        cid: 'cid-1',
        contentHash: hash,
        gatewayClient: _FakeIpfsGatewayClient(fetched),
      );
      await cipher.reading;
      final editing =
          other.addEntry(site: 'b.com', username: 'u', password: 'p');
      expect(
          await _completesWithin(
              editing, const Duration(milliseconds: 500)),
          isFalse);
      cipher.release();
      expect(await reading, equals(fetched));
      await editing;

      expect(await docFileNames(), ['doc1.enc']);
      expect(await repo.readDocumentBlob('doc1'), equals(fetched));
    });

    test(
        'load() com vault.enc ausente na revalidação não pula a migração em '
        'silêncio', () async {
      await File(vaultPath).writeAsBytes(utf8.encode(legacyDocumentVaultJson()));
      final cipher = _GatedCipherService();
      addTearDown(cipher.release);
      final locked =
          VaultRepository(cipherService: cipher, testPath: vaultPath);
      cipher.arm();
      final reading = locked.listEntries();
      await cipher.reading;
      await File(vaultPath).delete();
      cipher.release();

      await expectLater(
        reading,
        throwsA(isA<LegacyDocumentMigrationException>()
            .having((e) => e.cause, 'cause', isA<FileSystemException>())),
      );
    });
  });

  group('Fase 15.8 (cifra individual de card_number/cvv)', () {
    const creditCard = CreditCardData(
      label: 'Nubank',
      cardHolderName: 'Fabio Junior',
      cardNumber: '4111111111111111',
      expiryMonth: '12',
      expiryYear: '2030',
      cvv: '123',
      cardNetwork: CardNetwork.visa,
    );

    test('addEntry then listEntries round-trips card_number/cvv em texto plano', () async {
      await repo.addEntry(
        site: '', username: '', password: '',
        type: EntryType.creditCard, creditCard: creditCard,
      );

      final entries = await repo.listEntries();

      expect(entries.single.creditCard?.cardNumber, '4111111111111111');
      expect(entries.single.creditCard?.cvv, '123');
    });

    test('save() não muta a entrada em memória (continua em claro depois de salvar)', () async {
      final saved = await repo.addEntry(
        site: '', username: '', password: '',
        type: EntryType.creditCard, creditCard: creditCard,
      );

      expect(saved.creditCard?.cardNumber, '4111111111111111');
      expect(saved.creditCard?.cvv, '123');
    });

    test('card_number/cvv não ficam gravados como texto literal no arquivo em disco', () async {
      // _FakeCipherService é passthrough (identidade), então isto não prova
      // força criptográfica — prova que o valor passa por uma transformação
      // (o encrypt individual, aqui reduzido a base64) antes de ir pro
      // disco, em vez de ser gravado literalmente. A cifra real (AES-GCM)
      // é validada à parte pelos testes puros do Rust equivalente.
      await repo.addEntry(
        site: '', username: '', password: '',
        type: EntryType.creditCard, creditCard: creditCard,
      );

      final rawBytes = await File(vaultPath).readAsBytes();
      final rawContent = utf8.decode(rawBytes, allowMalformed: true);

      expect(rawContent.contains('4111111111111111'), isFalse);
      expect(rawContent.contains('"123"'), isFalse);
    });

    test('uma entrada legada (formato pré-15.8, card_number/cvv em claro) continua carregando certo', () async {
      final legacyVaultJson = jsonEncode({
        'version': 1,
        'entries': [
          {
            'id': 'card1',
            'site': '', 'url': '', 'username': '', 'password': '', 'notes': '',
            'profiles': [],
            'type': 'creditCard',
            'credit_card': {
              'label': 'Nubank',
              'card_holder_name': 'Fabio Junior',
              'card_number': '4111111111111111',
              'expiry_month': '12',
              'expiry_year': '2030',
              'cvv': '123',
              'card_network': 'visa',
            },
            'created_at': 0,
            'updated_at': 0,
          }
        ],
      });
      await File(vaultPath).writeAsBytes(utf8.encode(legacyVaultJson));

      final entries = await repo.listEntries();

      expect(entries.single.creditCard?.cardNumber, '4111111111111111');
      expect(entries.single.creditCard?.cvv, '123');
    });

    test(
        'publicar não cria pendência fantasma pra uma entrada de cartão '
        '(achado crítico: markPublished tinha que normalizar os campos pro '
        'mesmo formato que _load() usa, senão o diff via nonce novo a cada '
        'save nunca bateria)', () async {
      await repo.addEntry(
        site: '', username: '', password: '',
        type: EntryType.creditCard, creditCard: creditCard,
      );
      final blob = await repo.readRawBlob();
      await repo.markPublished(await repo.currentVersion(), blob);

      expect(await repo.pendingChanges(), 0);
    });

    test('exportBackup + importBackup round-trip card_number/cvv em texto plano', () async {
      await repo.addEntry(
        site: '', username: '', password: '',
        type: EntryType.creditCard, creditCard: creditCard,
      );

      final backup = await repo.exportBackup('senha-forte');
      await repo.importBackup(backup, 'senha-forte');

      final entries = await repo.listEntries();
      expect(entries.single.creditCard?.cardNumber, '4111111111111111');
      expect(entries.single.creditCard?.cvv, '123');
    });

    test('toJsonForExtension remove credit_card (junto de document/address/totp_secret)', () {
      final entry = VaultEntry(
        id: '1',
        site: '',
        url: '',
        username: 'u',
        password: 'p',
        notes: '',
        type: EntryType.creditCard,
        creditCard: creditCard,
        createdAt: DateTime.now().toUtc(),
        updatedAt: DateTime.now().toUtc(),
      );

      final json = entry.toJsonForExtension();

      expect(json.containsKey('credit_card'), isFalse);
      expect(json.containsKey('document'), isFalse);
      expect(json.containsKey('address'), isFalse);
      expect(json.containsKey('totp_secret'), isFalse);
    });
  });

  group('Vault por-entrada (manifesto remoto)', () {
    test('encryptManifestBlob produz bytes começando com o magic prefix "TIDM1"', () async {
      const manifest = VaultManifest(version: 1, vaultVersion: 1, entries: {});
      final blob = await repo.encryptManifestBlob(manifest);
      expect(blob.sublist(0, 5), [0x54, 0x49, 0x44, 0x4D, 0x31]);
    });

    test('tryDecodeManifest round-trips um manifesto real', () async {
      const manifest = VaultManifest(
        version: 1,
        vaultVersion: 5,
        entries: {
          'id1': ManifestEntryRef(cid: 'ar://tx1', contentHash: '0xabc', updatedAt: 123),
        },
        profileNames: ['Trabalho'],
      );
      final blob = await repo.encryptManifestBlob(manifest);

      final decoded = await repo.tryDecodeManifest(blob);

      expect(decoded, isNotNull);
      expect(decoded!.vaultVersion, 5);
      expect(decoded.entries['id1']!.cid, 'ar://tx1');
      expect(decoded.profileNames, ['Trabalho']);
    });

    test('tryDecodeManifest devolve null pra um blob legado (vault inteiro, sem magic prefix)',
        () async {
      await repo.addEntry(site: 'a.com', username: 'u', password: 'p');
      final legacyBlob = await repo.readRawBlob();

      expect(await repo.tryDecodeManifest(legacyBlob), isNull);
    });

    test('tryDecodeManifest devolve null pra um blob mais curto que o magic prefix', () async {
      expect(await repo.tryDecodeManifest(Uint8List.fromList([1, 2])), isNull);
    });

    test('writeEntryBlob + readEntryBlob round-trips uma entrada', () async {
      final entry = await repo.addEntry(site: 'a.com', username: 'u', password: 'p');

      await repo.writeEntryBlob(entry.id, entry);
      final blob = await repo.readEntryBlob(entry.id);

      expect(blob, isNotNull);
      final decoded = await repo.decryptEntryBlob(blob!);
      expect(decoded.id, entry.id);
      expect(decoded.site, 'a.com');
    });

    test('readEntryBlob devolve null quando a entrada nunca foi cacheada', () async {
      expect(await repo.readEntryBlob('nunca-existiu'), isNull);
    });

    test('manifestChangedEntryIds detecta adicionada/alterada/inalterada', () {
      const last = VaultManifest(
        version: 1,
        vaultVersion: 1,
        entries: {
          'unchanged': ManifestEntryRef(cid: 'ar://a', contentHash: '0x1', updatedAt: 1),
          'changed': ManifestEntryRef(cid: 'ar://b', contentHash: '0x2', updatedAt: 1),
        },
      );
      const current = VaultManifest(
        version: 1,
        vaultVersion: 2,
        entries: {
          'unchanged': ManifestEntryRef(cid: 'ar://a', contentHash: '0x1', updatedAt: 1),
          'changed': ManifestEntryRef(cid: 'ar://b2', contentHash: '0x2b', updatedAt: 2),
          'new': ManifestEntryRef(cid: 'ar://c', contentHash: '0x3', updatedAt: 2),
        },
      );

      final changed = repo.manifestChangedEntryIds(current, last);

      expect(changed, {'changed', 'new'});
    });

    test('manifestChangedEntryIds com lastManifest null trata tudo como mudado (cold-start)', () {
      const current = VaultManifest(
        version: 1,
        vaultVersion: 1,
        entries: {'id1': ManifestEntryRef(cid: 'ar://a', contentHash: '0x1', updatedAt: 1)},
      );

      expect(repo.manifestChangedEntryIds(current, null), {'id1'});
    });

    test('pendingChanges conta added/modified/removed contra o último snapshot publicado',
        () async {
      final kept = await repo.addEntry(site: 'kept.com', username: 'u', password: 'p');
      final toRemove = await repo.addEntry(site: 'remove.com', username: 'u', password: 'p');
      await repo.markPublished(await repo.currentVersion(), await repo.readRawBlob());

      await repo.updateEntry(kept.copyWith(username: 'changed'));
      await repo.deleteEntry(toRemove.id);
      await repo.addEntry(site: 'new.com', username: 'u', password: 'p');

      expect(await repo.pendingChanges(), 3);
    });

    test('pendingChanges: toggle de favorito cancela (sem diff fantasma)', () async {
      final entry = await repo.addEntry(site: 'a.com', username: 'u', password: 'p');
      await repo.markPublished(await repo.currentVersion(), await repo.readRawBlob());

      await repo.setFavorite(entry.id, true);
      await repo.setFavorite(entry.id, false);

      expect(await repo.pendingChanges(), 0);
    });

    test('reassembleFromManifest cold-start (sem vault local) reconstrói a partir do cache por-entrada',
        () async {
      final entryA = VaultEntry(
        id: 'idA', site: 'a.com', url: '', username: 'u', password: 'p', notes: '',
        createdAt: DateTime.now().toUtc(), updatedAt: DateTime.now().toUtc(),
      );
      final entryB = VaultEntry(
        id: 'idB', site: 'b.com', url: '', username: 'u2', password: 'p2', notes: '',
        createdAt: DateTime.now().toUtc(), updatedAt: DateTime.now().toUtc(),
      );
      await repo.writeEntryBlob('idA', entryA);
      await repo.writeEntryBlob('idB', entryB);

      final manifest = VaultManifest(
        version: 1,
        vaultVersion: 3,
        entries: {
          'idA': const ManifestEntryRef(cid: 'ar://a', contentHash: '0x1', updatedAt: 1),
          'idB': const ManifestEntryRef(cid: 'ar://b', contentHash: '0x2', updatedAt: 2),
        },
        profileNames: const ['Trabalho'],
      );

      await repo.reassembleFromManifest(manifest, changedEntryIds: {'idA', 'idB'});

      final entries = await repo.listEntries();
      expect(entries.map((e) => e.id).toSet(), {'idA', 'idB'});
      expect(await repo.currentVersion(), 3);
      expect(await repo.listProfileNames(), ['Trabalho']);
    });

    test('reassembleFromManifest incremental preserva entradas locais fora de changedEntryIds',
        () async {
      final existing = await repo.addEntry(site: 'existing.com', username: 'u', password: 'p');
      final newEntry = VaultEntry(
        id: 'idNew', site: 'new.com', url: '', username: 'u2', password: 'p2', notes: '',
        createdAt: DateTime.now().toUtc(), updatedAt: DateTime.now().toUtc(),
      );
      await repo.writeEntryBlob('idNew', newEntry);

      final manifest = VaultManifest(
        version: 1,
        vaultVersion: 9,
        entries: {
          existing.id:
              const ManifestEntryRef(cid: 'ar://old', contentHash: '0xold', updatedAt: 1),
          'idNew': const ManifestEntryRef(cid: 'ar://new', contentHash: '0xnew', updatedAt: 2),
        },
      );

      await repo.reassembleFromManifest(manifest, changedEntryIds: {'idNew'});

      final entries = await repo.listEntries();
      expect(entries.map((e) => e.id).toSet(), {existing.id, 'idNew'});
      expect(
        entries.firstWhere((e) => e.id == existing.id).site,
        'existing.com',
        reason: 'entrada fora do diff deve vir do vault local, sem passar pelo cache por-entrada',
      );
    });

    test('saveLastManifest + loadLastManifest round-trips', () async {
      const manifest = VaultManifest(
        version: 1,
        vaultVersion: 4,
        entries: {'id1': ManifestEntryRef(cid: 'ar://a', contentHash: '0x1', updatedAt: 1)},
      );

      expect(await repo.loadLastManifest(), isNull);

      await repo.saveLastManifest(manifest);
      final loaded = await repo.loadLastManifest();

      expect(loaded, isNotNull);
      expect(loaded!.vaultVersion, 4);
      expect(loaded.entries['id1']!.cid, 'ar://a');
    });

    test('entryBlobMatchesRef exige hash do blob e conteúdo iguais', () async {
      final entry = await repo.addEntry(
          site: 'github.com', username: 'u', password: 'p');
      final blob = await repo.writeEntryBlob(entry.id, entry);
      final hash = bytesToHex(keccak256(blob), include0x: true);
      final ref = ManifestEntryRef(
          cid: 'ar://x', contentHash: hash, updatedAt: 1);
      expect(await repo.entryBlobMatchesRef(entry.id, entry, ref), isTrue);
      expect(
        await repo.entryBlobMatchesRef(
            entry.id, entry.copyWith(password: 'outra'), ref),
        isFalse,
      );
      final wrongHash = ManifestEntryRef(
          cid: 'ar://x', contentHash: '0x00', updatedAt: 1);
      expect(await repo.entryBlobMatchesRef(entry.id, entry, wrongHash),
          isFalse);
      expect(
        await repo.entryBlobMatchesRef('missing', entry, ref),
        isFalse,
      );

      final corrupt = Uint8List.fromList([1, 2, 3]);
      await repo.cacheEntryBlobRaw(entry.id, corrupt);
      final corruptRef = ManifestEntryRef(
        cid: 'ar://x',
        contentHash: bytesToHex(keccak256(corrupt), include0x: true),
        updatedAt: 1,
      );
      expect(await repo.entryBlobMatchesRef(entry.id, entry, corruptRef),
          isFalse);
    });
  });

  group('VaultRepository pendingChanges() — achados #1/#4 do /code-review (Sessão 140)', () {
    test(
        'achado #1: nunca publicado (sem markPublished nenhuma vez) — um '
        'toggle de favorito cancela, não usa version cru', () async {
      final entry = await repo.addEntry(site: 'a.com', username: 'u', password: 'p');

      await repo.setFavorite(entry.id, true);
      await repo.setFavorite(entry.id, false);

      // Se a baseline fosse `data.version` cru (bug original), isto contaria
      // os 3 bumps de version (add + 2 toggles) em vez do diff real contra o
      // vault vazio (1 entrada adicionada, favorite não afeta o diff de
      // conteúdo já que volta ao valor original).
      expect(await repo.pendingChanges(), 1);
    });

    test(
        'achado #4: meta antigo (hash+version, sem snapshot) com conteúdo '
        'idêntico ao publicado migra pro esquema novo em vez de repetir o '
        'fallback impreciso pra sempre', () async {
      final entry = await repo.addEntry(site: 'a.com', username: 'u', password: 'p');
      final blob = await repo.readRawBlob();
      await repo.markPublished(await repo.currentVersion(), blob);

      // Simula um vault publicado antes da Sessão 139: meta (hash/version)
      // existe, mas o snapshot local não — apaga só o snapshot que
      // markPublished acabou de criar, preservando as chaves de storage.
      final snapshotFile = File('$vaultPath.published');
      expect(await snapshotFile.exists(), isTrue);
      await snapshotFile.delete();

      expect(await repo.pendingChanges(), 0);
      // Migração automática: a próxima leitura já recriou o snapshot sem
      // esperar um publish novo.
      expect(await snapshotFile.exists(), isTrue);

      // Prova que a migração é real (não só o fallback antigo acertando por
      // acaso): um toggle de favorito só cancela via diff por entrada
      // (snapshot), nunca via diff de version cru.
      await repo.setFavorite(entry.id, true);
      await repo.setFavorite(entry.id, false);
      expect(await repo.pendingChanges(), 0);
    });

    test(
        'achado #8: markPublished grava o snapshot via arquivo temporário + '
        'rename, sem deixar .tmp sobrando', () async {
      await repo.addEntry(site: 'a.com', username: 'u', password: 'p');
      final blob = await repo.readRawBlob();

      await repo.markPublished(await repo.currentVersion(), blob);

      expect(await File('$vaultPath.published').exists(), isTrue);
      expect(await _tmpFiles(tempDir), isEmpty);

      // markPublished de novo (ex: 2ª publicação) precisa continuar
      // funcionando com o snapshot já existente (rename sobrescrevendo).
      await repo.setFavorite(
        (await repo.listEntries()).single.id,
        true,
      );
      final secondBlob = await repo.readRawBlob();
      await repo.markPublished(await repo.currentVersion(), secondBlob);

      expect(await File('$vaultPath.published').exists(), isTrue);
      expect(await _tmpFiles(tempDir), isEmpty);
      expect(await repo.pendingChanges(), 0);
    });
  });

  group('hasLocalVault', () {
    test('false quando o vault.enc ainda não existe (device recém-pareado, sem cache)',
        () async {
      expect(await repo.hasLocalVault(), isFalse);
    });

    test('true depois de qualquer escrita local', () async {
      await repo.addEntry(site: 'github.com', username: 'fab', password: 'x');
      expect(await repo.hasLocalVault(), isTrue);
    });

    test('true depois de overwriteCache (blob sincronizado doutro device)', () async {
      await repo.overwriteCache(Uint8List.fromList(utf8.encode('fake-encrypted-blob')));
      expect(await repo.hasLocalVault(), isTrue);
    });
  });

  // P169: quem lê o cofre durante uma gravação vê o arquivo antigo inteiro,
  // nunca um arquivo vazio ou pela metade.
  group('a gravação do cofre troca o arquivo inteiro (P169)', () {
    Future<void> readerKeepsOldContent(Future<void> Function() write) async {
      await repo.addEntry(site: 'a.com', username: 'u', password: 'p');
      final old = await File(vaultPath).readAsBytes();
      final reader = await File(vaultPath).open();
      addTearDown(reader.close);

      await write();

      expect(await File(vaultPath).readAsBytes(), isNot(old));
      expect(await reader.read(await reader.length()), old);
    }

    test('ao salvar uma entrada', () async {
      await readerKeepsOldContent(() async {
        await repo.addEntry(site: 'b.com', username: 'u', password: 'p');
      });
    });

    test('ao trocar o cache pelo blob sincronizado', () async {
      await readerKeepsOldContent(() => repo.overwriteCache(
          Uint8List.fromList(utf8.encode('blob sincronizado'))));
    });
  });

  // P160.10: o cache de entrada/documento também troca o arquivo inteiro,
  // nunca trunca o destino no lugar.
  group('cache de entrada/documento troca o arquivo inteiro (P160.10)', () {
    Future<void> readerKeepsOldContent({
      required String path,
      required Future<void> Function() seed,
      required Future<void> Function() write,
    }) async {
      await seed();
      final old = await File(path).readAsBytes();
      final reader = await File(path).open();
      addTearDown(reader.close);
      // Um diretório no `.tmp` de nome fixo antigo (`$path.tmp`) bloquearia
      // `writeAsBytes` se a gravação voltasse a usar o nome fixo (P160.10).
      await Directory('$path.tmp').create();

      await write();

      expect(await File(path).readAsBytes(), isNot(old));
      expect(await reader.read(await reader.length()), old);
      expect(await _tmpFiles(tempDir), isEmpty);
    }

    test('cacheEntryBlobRaw', () async {
      final oldBlob = Uint8List.fromList(List.filled(64, 1));
      final newBlob = Uint8List.fromList(List.filled(64, 2));

      await readerKeepsOldContent(
        path: '$vaultPath.entries/id1.enc',
        seed: () => repo.cacheEntryBlobRaw('id1', oldBlob),
        write: () => repo.cacheEntryBlobRaw('id1', newBlob),
      );

      expect(await repo.readEntryBlob('id1'), newBlob);
    });

    test('cacheDocumentBlobRaw', () async {
      final oldBlob = Uint8List.fromList(List.filled(64, 3));
      final newBlob = Uint8List.fromList(List.filled(64, 4));

      await readerKeepsOldContent(
        path: '$vaultPath.documents/id1.enc',
        seed: () => repo.cacheDocumentBlobRaw('id1', oldBlob),
        write: () => repo.cacheDocumentBlobRaw('id1', newBlob),
      );

      expect(await repo.readDocumentBlob('id1'), newBlob);
    });

    test('writeDocumentBlob substitui o blob do documento', () async {
      final oldBlob = Uint8List.fromList(List.filled(64, 5));
      final newPlain = Uint8List.fromList(List.filled(64, 6));

      await readerKeepsOldContent(
        path: '$vaultPath.documents/id1.enc',
        seed: () => repo.cacheDocumentBlobRaw('id1', oldBlob),
        write: () => repo.writeDocumentBlob('id1', newPlain),
      );

      expect(await repo.readDocumentBlob('id1'), newPlain);
    });

    test('falha no rename propaga o erro e não deixa .tmp sobrando', () async {
      // Destino é um diretório: o tmp é gravado, o rename falha e o catch
      // precisa remover o tmp antes de relançar.
      final destino = '$vaultPath.documents/id1.enc';
      await Directory(destino).create(recursive: true);

      await expectLater(
        repo.cacheDocumentBlobRaw('id1', Uint8List.fromList([1, 2, 3])),
        throwsA(isA<FileSystemException>()),
      );

      expect(await _tmpFiles(tempDir), isEmpty);
      expect(await Directory(destino).exists(), isTrue);
    });
  });

  // P169: cada tela cria o seu VaultRepository, e todas gravam o mesmo arquivo.
  group('gravações ao mesmo tempo (P169)', () {
    late _GatedCipherService cipher;
    late VaultRepository first;
    late VaultRepository second;
    late VaultEntry a;
    late VaultEntry b;
    late VaultEntry doc;

    setUp(() async {
      cipher = _GatedCipherService();
      first = VaultRepository(cipherService: cipher, testPath: vaultPath);
      second = VaultRepository(
        cipherService: cipher,
        arweaveWalletService: _FakeArweaveWalletService(),
        testPath: vaultPath,
      );
      await first.addProfile('P');
      a = await first.addEntry(site: 'a.com', username: 'u', password: 'p');
      b = await first.addEntry(
          site: 'b.com', username: 'u', password: 'p', profiles: ['P']);
      doc = await first.addEntry(
        site: 'doc',
        username: '',
        password: '',
        type: EntryType.document,
        document: const DocumentData(
          name: 'doc',
          fileName: 'doc.pdf',
          fileSizeBytes: 1,
          mimeType: 'application/pdf',
        ),
      );
    });

    /// Favorita `a` e, com a leitura dele já feita e a gravação ainda não,
    /// dispara `other` noutra instância.
    Future<void> favoriteWhile(Future<void> Function() other) async {
      cipher.arm();
      final favorite = first.setFavorite(a.id, true);
      await cipher.reading;
      final concurrent = other();
      // Sem a trava, `other` termina aqui; com ela, só depois do favorito.
      await Future.any([
        concurrent,
        Future<void>.delayed(const Duration(milliseconds: 500)),
      ]);
      cipher.release();
      await Future.wait([favorite, concurrent]);
    }

    Future<VaultEntry> entry(String id) async =>
        (await first.listEntries()).singleWhere((e) => e.id == id);

    test('salvar uma entrada nova', () async {
      await favoriteWhile(() =>
          second.addEntry(site: 'new.com', username: 'u', password: 'p'));

      expect((await entry(a.id)).favorite, isTrue);
      expect((await first.listEntries()).map((e) => e.site),
          contains('new.com'));
    });

    test('editar outra entrada', () async {
      await favoriteWhile(
          () => second.updateEntry(b.copyWith(password: 'nova')));

      expect((await entry(a.id)).favorite, isTrue);
      expect((await entry(b.id)).password, 'nova');
    });

    test('apagar outra entrada', () async {
      await favoriteWhile(() => second.deleteEntry(b.id));

      expect((await entry(a.id)).favorite, isTrue);
      expect((await first.listEntries()).map((e) => e.id),
          isNot(contains(b.id)));
    });

    test('gravar o ponteiro de um documento (publicação)', () async {
      await favoriteWhile(() => second.setDocumentPinInfo(doc.id,
          cid: 'cid-1', contentHash: '0xhash'));

      expect((await entry(a.id)).favorite, isTrue);
      expect((await entry(doc.id)).document!.cid, 'cid-1');
    });

    test('criar um perfil', () async {
      await favoriteWhile(() => second.addProfile('Q'));

      expect((await entry(a.id)).favorite, isTrue);
      expect(await first.listProfileNames(), ['P', 'Q']);
    });

    test('renomear um perfil', () async {
      await favoriteWhile(() => second.renameProfile('P', 'R'));

      expect((await entry(a.id)).favorite, isTrue);
      expect(await first.listProfileNames(), ['R']);
    });

    test('apagar um perfil', () async {
      await favoriteWhile(() => second.deleteProfile('P'));

      expect((await entry(a.id)).favorite, isTrue);
      expect(await first.listProfileNames(), isEmpty);
    });

    test('mudar a permissão de um device', () async {
      await favoriteWhile(() => second.setDevicePermission('0xabc', true));

      expect((await entry(a.id)).favorite, isTrue);
      expect(await first.canWriteVault('0xabc'), isTrue);
    });

    test('reconstruir pelo manifesto (sincronização)', () async {
      final remote = VaultEntry.fromJson(
          {...a.toJson(), 'id': 'idNew', 'site': 'remoto.com'});
      await first.writeEntryBlob('idNew', remote);
      final manifest = VaultManifest(
        version: 1,
        vaultVersion: 9,
        entries: {
          for (final id in [a.id, b.id, doc.id, 'idNew'])
            id: const ManifestEntryRef(
                cid: 'c', contentHash: 'h', updatedAt: 0),
        },
        profileNames: const ['P'],
      );

      await favoriteWhile(() => second
          .reassembleFromManifest(manifest, changedEntryIds: {'idNew'}));

      expect((await entry(a.id)).favorite, isTrue);
      expect((await entry('idNew')).site, 'remoto.com');
    });

    test('trocar o cache pelo blob sincronizado não é desfeito', () async {
      final synced = Uint8List.fromList(utf8.encode(
          '{"version":50,"entries":[],"profile_names":["Sync"]}'));

      await favoriteWhile(() => second.overwriteCache(synced));

      expect(await first.listProfileNames(), ['Sync']);
      expect(await first.listEntries(), isEmpty);
    });

    test('restaurar um backup não é desfeito', () async {
      // Cifra falsa do backup: com o PBKDF2 real, a restauração só gravaria
      // depois dos 500 ms e o teste passaria sem a trava.
      final restoring = VaultRepository(
        cipherService: cipher,
        backupCipherService: _PlainBackupCipherService(),
        arweaveWalletService: _FakeArweaveWalletService(),
        testPath: vaultPath,
      );
      final other = VaultRepository(
        cipherService: _FakeCipherService(),
        backupCipherService: _PlainBackupCipherService(),
        arweaveWalletService: _FakeArweaveWalletService(),
        testPath: '${tempDir.path}/outro.enc',
      );
      await other.addEntry(site: 'backup.com', username: 'u', password: 'p');
      final blob = await other.exportBackup('senha');

      await favoriteWhile(() => restoring.importBackup(blob, 'senha'));

      expect((await first.listEntries()).map((e) => e.site), ['backup.com']);
    });

    test('descartar o cache ilegível não é desfeito', () async {
      await favoriteWhile(() {
        cipher.broken = true;
        return second.setAsideUnreadableLocalCache();
      });

      expect(await first.hasLocalVault(), isFalse);
    });

    test('duas operações na fila entram uma de cada vez', () async {
      await favoriteWhile(() => Future.wait([
            second.addEntry(site: 'um.com', username: 'u', password: 'p'),
            second.addEntry(site: 'dois.com', username: 'u', password: 'p'),
          ]));

      expect((await entry(a.id)).favorite, isTrue);
      expect((await first.listEntries()).map((e) => e.site),
          containsAll(['um.com', 'dois.com']));
    });

    test('quem já esperava continua depois de uma operação que falha', () async {
      final ghost =
          VaultEntry.fromJson({...a.toJson(), 'id': 'nao-existe'});
      final failing = expectLater(first.updateEntry(ghost), throwsException);
      final waiting = second.setFavorite(a.id, true);

      await failing;
      await waiting.timeout(const Duration(seconds: 5));

      expect((await entry(a.id)).favorite, isTrue);
    });

    test('uma operação que falha não prende a seguinte', () async {
      final ghost =
          VaultEntry.fromJson({...a.toJson(), 'id': 'nao-existe'});
      await expectLater(first.updateEntry(ghost), throwsException);

      await second
          .setFavorite(a.id, true)
          .timeout(const Duration(seconds: 5));

      expect((await entry(a.id)).favorite, isTrue);
    });

    test('markPublished espera o anterior terminar (serializa snapshot e chaves)', () async {
      final blob = await first.readRawBlob();
      final version = await first.currentVersion();
      cipher.arm();
      final firstCall = first.markPublished(version, blob);
      await cipher.reading;
      late Future<void> secondCall;
      try {
        final callsBefore = cipher.decryptCalls;
        secondCall = second.markPublished(version, blob);
        expect(cipher.decryptCalls, callsBefore,
            reason: 'a 2ª markPublished não pode começar antes de a 1ª soltar a trava');
      } finally {
        cipher.release();
      }
      await Future.wait([firstCall, secondCall]);
    });

    test('migração do snapshot em pendingChanges espera a trava', () async {
      final blob = await first.readRawBlob();
      await first.markPublished(await first.currentVersion(), blob);
      final snapshot = File('$vaultPath.published');
      expect(await snapshot.exists(), isTrue);
      await snapshot.delete();
      final before = cipher.encryptCalls;

      cipher.arm();
      final favorite = first.setFavorite(a.id, true);
      await cipher.reading;
      late Future<int> pending;
      try {
        pending = second.pendingChanges();
        for (var i = 0; i < 50 && cipher.encryptCalls == before; i++) {
          await Future<void>.delayed(Duration.zero);
        }
        expect(cipher.encryptCalls, before,
            reason: 'a migração do snapshot não pode escrever sem a trava');
      } finally {
        cipher.release();
      }
      expect(await pending, 0);
      await favorite;
      expect(await snapshot.exists(), isTrue);
    });

    // Legado: meta com o hash do conteúdo atual (S1) e sem snapshot; devolve
    // também um blob S2 (outro cofre válido) para um markPublished concorrente.
    Future<({File snapshot, Uint8List blob2, String oldHash, int version})>
        legacyComVaultConcorrente() async {
      final blob1 = await first.readRawBlob();
      final version1 = await first.currentVersion();
      await first.markPublished(version1, blob1);
      final snapshot = File('$vaultPath.published');
      expect(await snapshot.exists(), isTrue);
      await snapshot.delete();

      final other = VaultRepository(
        cipherService: _FakeCipherService(),
        arweaveWalletService: _FakeArweaveWalletService(),
        testPath: '${tempDir.path}/outro.enc',
      );
      await other.addEntry(
          site: 'cofre-novo.example', username: 'u', password: 'p');
      return (
        snapshot: snapshot,
        blob2: await other.readRawBlob(),
        oldHash: fakeSecureStorage['vault_last_published_content_hash']!,
        version: version1,
      );
    }

    test(
        'migração de pendingChanges não sobrescreve snapshot mais novo gravado '
        'enquanto esperava a trava', () async {
      final fx = await legacyComVaultConcorrente();
      final hashRead = Completer<void>();
      final hashReadAllowed = Completer<void>();
      var gateEnabled = false;
      var gated = false;
      TestWidgetsFlutterBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(secureStorageChannel, (call) async {
        switch (call.method) {
          case 'write':
            fakeSecureStorage[call.arguments['key']] = call.arguments['value'];
            return null;
          case 'read':
            if (gateEnabled &&
                !gated &&
                call.arguments['key'] == 'vault_last_published_content_hash') {
              gated = true;
              hashRead.complete();
              await hashReadAllowed.future;
              return fx.oldHash;
            }
            return fakeSecureStorage[call.arguments['key']];
          default:
            return null;
        }
      });

      cipher.arm();
      final publishing = first.markPublished(fx.version, fx.blob2);
      await cipher.reading;
      gateEnabled = true;
      final pending = second.pendingChanges();
      await hashRead.future;
      hashReadAllowed.complete();
      // Deixa pendingChanges comparar o hash e parar na trava que o
      // markPublished ainda segura, antes de o snapshot S2 existir.
      for (var i = 0; i < 50; i++) {
        await Future<void>.delayed(Duration.zero);
      }
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(await fx.snapshot.exists(), isFalse);

      cipher.release();
      await publishing;

      expect(await pending, 0);
      final content = utf8.decode(await fx.snapshot.readAsBytes());
      expect(content, contains('cofre-novo.example'));
      expect(content, isNot(contains('a.com')));
    });

    test(
        'migração de pendingChanges não recria snapshot depois que o cache '
        'ilegível foi descartado enquanto esperava a trava', () async {
      final fx = await legacyComVaultConcorrente();
      final hashRead = Completer<void>();
      final hashReadAllowed = Completer<void>();
      var gated = false;
      TestWidgetsFlutterBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(secureStorageChannel, (call) async {
        switch (call.method) {
          case 'write':
            fakeSecureStorage[call.arguments['key']] = call.arguments['value'];
            return null;
          case 'delete':
            fakeSecureStorage.remove(call.arguments['key']);
            return null;
          case 'read':
            if (!gated &&
                call.arguments['key'] == 'vault_last_published_content_hash') {
              gated = true;
              hashRead.complete();
              await hashReadAllowed.future;
              return fx.oldHash;
            }
            return fakeSecureStorage[call.arguments['key']];
          default:
            return null;
        }
      });

      final pending = second.pendingChanges();
      await hashRead.future;
      cipher.broken = true;
      await first.setAsideUnreadableLocalCache();
      expect(await fx.snapshot.exists(), isFalse);
      hashReadAllowed.complete();

      expect(await pending, 0);
      expect(await fx.snapshot.exists(), isFalse);
      expect(await File(vaultPath).exists(), isFalse);
    });

    test(
        'migração de pendingChanges não sobrescreve snapshot deixado por '
        'markPublished que falhou antes de gravar o hash', () async {
      final fx = await legacyComVaultConcorrente();
      final hashRead = Completer<void>();
      final hashReadAllowed = Completer<void>();
      var gateEnabled = false;
      var gated = false;
      var failHashWrite = false;
      TestWidgetsFlutterBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(secureStorageChannel, (call) async {
        switch (call.method) {
          case 'write':
            if (call.arguments['key'] == 'vault_last_published_content_hash' &&
                failHashWrite) {
              throw Exception('falha de gravação simulada');
            }
            fakeSecureStorage[call.arguments['key']] = call.arguments['value'];
            return null;
          case 'read':
            if (gateEnabled &&
                !gated &&
                call.arguments['key'] == 'vault_last_published_content_hash') {
              gated = true;
              hashRead.complete();
              await hashReadAllowed.future;
              return fx.oldHash;
            }
            return fakeSecureStorage[call.arguments['key']];
          default:
            return null;
        }
      });

      cipher.arm();
      final publishing = first.markPublished(fx.version, fx.blob2);
      await cipher.reading;
      gateEnabled = true;
      final pending = second.pendingChanges();
      await hashRead.future;
      hashReadAllowed.complete();
      // pendingChanges compara o hash e para na trava que o markPublished
      // ainda segura, antes de o snapshot S2 existir.
      for (var i = 0; i < 50; i++) {
        await Future<void>.delayed(Duration.zero);
      }
      await Future<void>.delayed(const Duration(milliseconds: 50));
      expect(await fx.snapshot.exists(), isFalse);

      failHashWrite = true;
      cipher.release();
      await expectLater(publishing, throwsA(anything));
      failHashWrite = false;
      expect(await fx.snapshot.exists(), isTrue);

      expect(await pending, 0);
      final content = utf8.decode(await fx.snapshot.readAsBytes());
      expect(content, contains('cofre-novo.example'));
      expect(content, isNot(contains('a.com')));
    });

    test(
        'migração não recria snapshot depois do descarte concorrente se a '
        'releitura do hash for feita só fora da trava', () async {
      final fx = await legacyComVaultConcorrente();
      TestWidgetsFlutterBinding.instance.defaultBinaryMessenger
          .setMockMethodCallHandler(secureStorageChannel, (call) async {
        switch (call.method) {
          case 'write':
            fakeSecureStorage[call.arguments['key']] = call.arguments['value'];
            return null;
          case 'delete':
            fakeSecureStorage.remove(call.arguments['key']);
            return null;
          case 'read':
            return fakeSecureStorage[call.arguments['key']];
          default:
            return null;
        }
      });

      final holderCipher = _GatedCipherService();
      final holder = VaultRepository(
        cipherService: holderCipher,
        arweaveWalletService: _FakeArweaveWalletService(),
        testPath: vaultPath,
      );
      final discarder = VaultRepository(
        cipherService: _BrokenKeyCipherService(),
        arweaveWalletService: _FakeArweaveWalletService(),
        testPath: vaultPath,
      );
      final pendingRepo = VaultRepository(
        cipherService: _FakeCipherService(),
        arweaveWalletService: _FakeArweaveWalletService(),
        testPath: vaultPath,
      );

      // A trava fica com `holder`; o descarte entra na fila antes do
      // pendingChanges, que lê S1 e o hash antigo enquanto a trava está presa.
      holderCipher.arm();
      final holding = holder.setFavorite(a.id, true);
      await holderCipher.reading;
      final discarding = discarder.setAsideUnreadableLocalCache();
      final pending = pendingRepo.pendingChanges();
      for (var i = 0; i < 50; i++) {
        await Future<void>.delayed(Duration.zero);
      }
      await Future<void>.delayed(const Duration(milliseconds: 50));

      holderCipher.release();
      await holding;
      await discarding;
      expect(await pending, 0);
      expect(await fx.snapshot.exists(), isFalse);
      expect(await File(vaultPath).exists(), isFalse);
    });
  });
}
