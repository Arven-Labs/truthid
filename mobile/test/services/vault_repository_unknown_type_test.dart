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
}
