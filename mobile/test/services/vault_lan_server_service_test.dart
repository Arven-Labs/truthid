import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:truthid_mobile/services/lan_session_token.dart';
import 'package:truthid_mobile/services/vault_lan_server_service.dart';

// Teste puro (test(), não testWidgets): bind de socket e HTTP reais.
void main() {
  const sessionId = '000102030405060708090a0b0c0d0e0f';

  Future<({Future<bool> served, int port})> serve() async {
    final server = VaultLanServerService();
    // Sem isto, um teste que falha deixa o servidor de pé, e ele atende o seguinte.
    addTearDown(server.stop);
    final served = server.serveOnce(
      encryptedBlob: Uint8List.fromList([1]),
      sessionId: sessionId,
      expiresAt: DateTime.now().add(const Duration(seconds: 5)),
    );
    return (served: served, port: await _waitForOpenPort());
  }

  test('aceita o GET no caminho com o código (P143)', () async {
    final s = await serve();

    expect(await _get(s.port, '/session/${lanSessionToken(sessionId)}'), 200);
    expect(await s.served, isTrue);
  });

  test(
      'código de outra sessão, caminho antigo, método errado e sufixo recebem 404, sem consumir o servidor',
      () async {
    final s = await serve();
    final other = lanSessionToken('ffffffffffffffffffffffffffffffff');
    final code = lanSessionToken(sessionId);

    expect(await _get(s.port, '/session/$other'), 404);
    expect(await _post(s.port, '/session/$code'), 404);
    expect(await _get(s.port, '/session/$sessionId'), 404);
    expect(await _get(s.port, '/session/$code/content'), 404);
    expect(await _get(s.port, '/session/$code'), 200);
    expect(await s.served, isTrue);
  });
}

Future<int> _get(int port, String path) => _send('GET', port, path);

Future<int> _post(int port, String path) => _send('POST', port, path);

Future<int> _send(String method, int port, String path) async {
  final client = HttpClient();
  try {
    final request = await client.openUrl(
        method, Uri.parse('http://127.0.0.1:$port$path'));
    final response = await request.close();
    await response.drain<void>();
    return response.statusCode;
  } finally {
    client.close(force: true);
  }
}

Future<int> _waitForOpenPort() async {
  for (var attempt = 0; attempt < 50; attempt++) {
    for (final port in VaultLanServerService.candidatePorts) {
      try {
        final socket = await Socket.connect('127.0.0.1', port,
            timeout: const Duration(milliseconds: 50));
        await socket.close();
        return port;
      } catch (_) {
        // ainda não subiu nessa porta
      }
    }
    await Future.delayed(const Duration(milliseconds: 20));
  }
  throw StateError('no VaultLanServerService port came up in time');
}
