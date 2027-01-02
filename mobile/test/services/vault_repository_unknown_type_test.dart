import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';

import 'package:truthid_mobile/services/vault_cipher_service.dart';
import 'package:truthid_mobile/services/vault_repository.dart';

// Cifra que não cifra: o cofre no disco fica em JSON legível.
class _PlainCipherService extends VaultCipherService {
  @override
  Future<Uint8List> encrypt(Uint8List plaintext) async => plaintext;

  @override
  Future<Uint8List> decrypt(Uint8List blob) async => blob;
}

// P169: um cofre vindo de uma versão mais nova pode ter um tipo de entrada que
// este app não conhece. Regravar o cofre não pode apagar o que ela carrega.
void main() {
  late Directory tempDir;
  late String vaultPath;
  late VaultRepository repo;

  setUp(() async {
    tempDir = await Directory.systemTemp.createTemp('vault_unknown_type_');
    vaultPath = '${tempDir.path}/vault.enc';
    repo = VaultRepository(
      cipherService: _PlainCipherService(),
      testPath: vaultPath,
    );
  });

  tearDown(() async {
    await tempDir.delete(recursive: true);
  });

  Future<Map<String, dynamic>> readVault() async =>
      jsonDecode(utf8.decode(await File(vaultPath).readAsBytes()))
          as Map<String, dynamic>;

  Map<String, dynamic> entryById(Map<String, dynamic> vault, String id) =>
      (vault['entries'] as List)
          .cast<Map<String, dynamic>>()
          .singleWhere((e) => e['id'] == id);

  // Duas entradas gravadas pelo app; a segunda é trocada no disco por um tipo
  // que o app não conhece, com um grupo de dados próprio.
  Future<(String, String)> seed() async {
    final known =
        await repo.addEntry(site: 'github.com', username: 'fab', password: 'x');
    final other =
        await repo.addEntry(site: 'servidor', username: 'root', password: 'y');
    final vault = await readVault();
    final raw = entryById(vault, other.id);
    raw['type'] = 'sshKey';
    raw['ssh_key'] = {'private_key': 'PRIVADA', 'passphrase': 'frase'};
    await File(vaultPath).writeAsBytes(utf8.encode(jsonEncode(vault)));
    expect(await repo.listEntries(), hasLength(2));
    return (known.id, other.id);
  }

  void expectUnknownPreserved(Map<String, dynamic> raw) {
    expect(raw['type'], 'sshKey');
    expect(raw['ssh_key'], {'private_key': 'PRIVADA', 'passphrase': 'frase'});
    expect(raw['password'], 'y');
  }

  test('favoritar outra entrada não muda a de tipo desconhecido', () async {
    final (known, other) = await seed();

    await repo.setFavorite(known, true);

    final vault = await readVault();
    expect(entryById(vault, known)['favorite'], isTrue);
    expectUnknownPreserved(entryById(vault, other));
  });

  test('favoritar a própria entrada de tipo desconhecido não apaga os dados',
      () async {
    final (_, other) = await seed();

    await repo.setFavorite(other, true);

    final raw = entryById(await readVault(), other);
    expect(raw['favorite'], isTrue);
    expectUnknownPreserved(raw);
  });

  Future<void> patchOnDisk(String id, Map<String, dynamic> fields) async {
    final vault = await readVault();
    entryById(vault, id).addAll(fields);
    await File(vaultPath).writeAsBytes(utf8.encode(jsonEncode(vault)));
  }

  Future<VaultEntry> listed(String id) async =>
      (await repo.listEntries()).singleWhere((e) => e.id == id);

  test('editar com os argumentos do formulário preserva tipo e campos',
      () async {
    final (_, other) = await seed();
    final entry = await listed(other);

    // Os mesmos argumentos que a tela manda para uma entrada que ela mostra
    // como senha: tipo que ela leu e nenhum grupo de dados.
    await repo.updateEntry(
      entry.copyWith(
        username: 'novo',
        type: entry.type,
        document: null,
        address: null,
        creditCard: null,
      ),
      expectedUpdatedAt: entry.updatedAt,
    );

    final raw = entryById(await readVault(), other);
    expect(raw['username'], 'novo');
    expectUnknownPreserved(raw);
  });

  test('tipo desconhecido com "document" de outro formato não quebra o cofre',
      () async {
    final (known, other) = await seed();
    await patchOnDisk(other, {
      'document': {'algo': 'ed25519'},
    });

    await repo.setFavorite(known, true);
    final entry = await listed(other);
    // Com `type`, como a tela manda: repetir o tipo não é trocá-lo.
    await repo.updateEntry(
      entry.copyWith(
        type: entry.type,
        document: null,
        address: null,
        creditCard: null,
      ),
    );

    final raw = entryById(await readVault(), other);
    expect(raw['document'], {'algo': 'ed25519'});
    expectUnknownPreserved(raw);
  });

  test('campo desconhecido numa entrada de tipo conhecido sobrevive', () async {
    final (known, _) = await seed();
    await patchOnDisk(known, {
      'attachments': ['a', 'b'],
    });

    await repo.setFavorite(known, true);

    final raw = entryById(await readVault(), known);
    expect(raw['favorite'], isTrue);
    expect(raw['attachments'], ['a', 'b']);
  });

  test('gravar o CID de um documento mantém o campo desconhecido', () async {
    final doc = await repo.addEntry(
      site: '',
      username: '',
      password: '',
      type: EntryType.document,
      document: const DocumentData(
        name: 'RG',
        fileName: 'rg.pdf',
        fileSizeBytes: 10,
        mimeType: 'application/pdf',
      ),
    );
    await patchOnDisk(doc.id, {'issuer': 'SSP', 'updated_at': 1000});

    await repo.setDocumentPinInfo(doc.id, cid: 'cid-1', contentHash: '0xab');

    final raw = entryById(await readVault(), doc.id);
    expect((raw['document'] as Map)['cid'], 'cid-1');
    expect(raw['issuer'], 'SSP');
    // Gravar o CID não é edição.
    expect(raw['updated_at'], 1000);
  });

  // O que o app conhece não pode ir parar no "desconhecido": voltaria ao
  // disco depois de a pessoa apagar.
  test('apagar 2FA, passkey e dados de uma entrada relida apaga do disco',
      () async {
    const document = DocumentData(
      name: 'RG',
      fileName: 'rg.pdf',
      fileSizeBytes: 10,
      mimeType: 'application/pdf',
    );
    const address = AddressData(
      label: 'Casa',
      fullName: 'Fab',
      street: 'Rua A',
      number: '1',
      neighborhood: 'Centro',
      city: 'Cidade',
      state: 'SP',
      zipCode: '00000-000',
      country: 'BR',
    );
    const card = CreditCardData(
      label: 'Cartão',
      cardHolderName: 'Fab',
      cardNumber: '4111111111111111',
      expiryMonth: '01',
      expiryYear: '2030',
      cvv: '123',
      cardNetwork: CardNetwork.visa,
    );
    final login = await repo.addEntry(
      site: 'a.com',
      username: 'fab',
      password: 'x',
      totpSecret: 'JBSWY3DPEHPK3PXP',
      passkey: Passkey(
        rpId: 'a.com',
        credentialIdB64: 'aWQ=',
        userHandleB64: 'dXNlcg==',
        privateKeyHex: '0x01',
        signCount: 0,
        createdAt: DateTime.fromMillisecondsSinceEpoch(1000, isUtc: true),
      ),
    );
    final ids = <String, String>{
      'document': (await repo.addEntry(
              site: '',
              username: '',
              password: '',
              type: EntryType.document,
              document: document))
          .id,
      'address': (await repo.addEntry(
              site: '',
              username: '',
              password: '',
              type: EntryType.address,
              address: address))
          .id,
      'credit_card': (await repo.addEntry(
              site: '',
              username: '',
              password: '',
              type: EntryType.creditCard,
              creditCard: card))
          .id,
    };

    final before = entryById(await readVault(), login.id);
    expect(before['totp_secret'], isNotNull);
    expect(before['passkey'], isNotNull);

    await repo.updateEntry((await listed(login.id))
        .copyWith(totpSecret: null, passkey: null));
    for (final id in ids.values) {
      await repo.updateEntry((await listed(id)).copyWith(
        type: EntryType.credential,
        document: null,
        address: null,
        creditCard: null,
      ));
    }

    final vault = await readVault();
    final leftovers = <String>[
      for (final key in ['totp_secret', 'passkey'])
        if (entryById(vault, login.id)[key] != null) key,
      for (final group in ids.entries)
        if (entryById(vault, group.value)[group.key] != null) group.key,
    ];
    expect(leftovers, isEmpty);
  });

  test('o campo antigo "profile" é migrado e não volta ao disco', () async {
    final (known, _) = await seed();
    final vault = await readVault();
    entryById(vault, known)
      ..remove('profiles')
      ..['profile'] = 'Casa';
    await File(vaultPath).writeAsBytes(utf8.encode(jsonEncode(vault)));

    await repo.setFavorite(known, true);

    final raw = entryById(await readVault(), known);
    expect(raw['profiles'], ['Casa']);
    expect(raw.containsKey('profile'), isFalse);
  });

  test('o blob publicado de uma entrada desconhecida leva tipo e campos',
      () async {
    final (_, other) = await seed();

    final blob = await repo.writeEntryBlob(other, await listed(other));
    final sent = jsonDecode(utf8.decode(blob)) as Map<String, dynamic>;
    expectUnknownPreserved(sent);
    expectUnknownPreserved((await repo.decryptEntryBlob(blob)).toJson());
  });

  test('converter a entrada para um tipo conhecido vale o que a pessoa gravou',
      () async {
    final (_, other) = await seed();
    await patchOnDisk(other, {
      'address': {'algo': 1},
    });
    final entry = await listed(other);

    await repo.updateEntry(entry.copyWith(
      type: EntryType.address,
      address: const AddressData(
        label: 'Casa',
        fullName: 'Fab',
        street: 'Rua A',
        number: '1',
        neighborhood: 'Centro',
        city: 'Cidade',
        state: 'SP',
        zipCode: '00000-000',
        country: 'BR',
      ),
    ));

    final raw = entryById(await readVault(), other);
    expect(raw['type'], 'address');
    expect((raw['address'] as Map)['label'], 'Casa');
    expect(raw['ssh_key'], {'private_key': 'PRIVADA', 'passphrase': 'frase'});
  });

  // Um grupo cru que sobrevivesse à troca de tipo seria lido como um grupo
  // conhecido na abertura seguinte, e o cofre inteiro deixaria de abrir.
  for (final target in [
    EntryType.document,
    EntryType.address,
    EntryType.creditCard,
  ]) {
    test('converter para ${target.name} descarta os grupos crus e o cofre abre',
        () async {
      final (_, other) = await seed();
      await patchOnDisk(other, {
        for (final key in ['document', 'address', 'credit_card'])
          key: {'algo': 'ed25519'},
      });
      final entry = await listed(other);

      await repo.updateEntry(entry.copyWith(
        type: target,
        document: target == EntryType.document
            ? const DocumentData(
                name: 'RG',
                fileName: 'rg.pdf',
                fileSizeBytes: 10,
                mimeType: 'application/pdf',
              )
            : null,
        address: target == EntryType.address
            ? const AddressData(
                label: 'Casa',
                fullName: 'Fab',
                street: 'Rua A',
                number: '1',
                neighborhood: 'Centro',
                city: 'Cidade',
                state: 'SP',
                zipCode: '00000-000',
                country: 'BR',
              )
            : null,
        creditCard: target == EntryType.creditCard
            ? const CreditCardData(
                label: 'Cartão',
                cardHolderName: 'Fab',
                cardNumber: '4111111111111111',
                expiryMonth: '01',
                expiryYear: '2030',
                cvv: '123',
                cardNetwork: CardNetwork.visa,
              )
            : null,
      ));

      expect(await repo.listEntries(), hasLength(2));
      final raw = entryById(await readVault(), other);
      expect(raw['type'], target.toJson());
      expect(
        [
          for (final key in ['document', 'address', 'credit_card'])
            if (raw[key] != null) key
        ],
        [target == EntryType.creditCard ? 'credit_card' : target.name],
      );
      expect(raw['ssh_key'], {'private_key': 'PRIVADA', 'passphrase': 'frase'});
    });
  }

  test('a extensão não recebe os campos desconhecidos', () async {
    final (_, other) = await seed();
    expect(await File(vaultPath).readAsString(), contains('PRIVADA'));

    final sent = (await listed(other)).toJsonForExtension();

    expect(sent.keys.toSet(), {
      'id',
      'site',
      'url',
      'username',
      'password',
      'notes',
      'profiles',
      'passkey',
      'favorite',
      'type',
      'created_at',
      'updated_at',
    });
    expect(sent['type'], 'credential');
    expect(jsonEncode(sent), isNot(contains('PRIVADA')));
  });
}
