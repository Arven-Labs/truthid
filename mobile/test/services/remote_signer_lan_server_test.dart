import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:truthid_mobile/services/lan_session_token.dart';
import 'package:truthid_mobile/services/remote_signer_lan_server.dart';

// Teste puro (test(), não testWidgets) — bind de socket real e request HTTP
// real. Rodar isso dentro de um testWidgets travaria pra sempre (I/O real não
// resolve dentro da zona FakeAsync do binding de widget, achado real da
// Sessão 98 — VaultRepository nos testes de tela precisou virar mock por
// causa disso). Aqui não tem widget nenhum, só a lógica pura do servidor.
void main() {
  group('RemoteSignerLanServer.serveOnce', () {
    test('responde com o blob correto no path esperado', () async {
      final server = RemoteSignerLanServer();
      final blob = Uint8List.fromList([1, 2, 3, 4, 5]);
      final expiresAt = DateTime.now().add(const Duration(seconds: 5));

      final serveFuture = server.serveOnce(
        encryptedBlob: blob,
        sessionId: 'abc123',
        expiresAt: expiresAt,
      );

      final port = await _waitForOpenPort();
      final client = HttpClient();
      try {
        final request = await client
            .getUrl(Uri.parse('http://127.0.0.1:$port/session/abc123'));
        final response = await request.close();
        final body = await response.transform(utf8.decoder).join();

        expect(response.statusCode, 200);
        final decoded = jsonDecode(body) as Map<String, dynamic>;
        expect(base64Decode(decoded['blob'] as String), blob);
      } finally {
        client.close(force: true);
      }

      expect(await serveFuture, isTrue);
    });

    test('devolve 404 uniforme pra path/sessionId errado', () async {
      final server = RemoteSignerLanServer();
      final expiresAt = DateTime.now().add(const Duration(seconds: 5));

      final serveFuture = server.serveOnce(
        encryptedBlob: Uint8List.fromList([9]),
        sessionId: 'the-real-session',
        expiresAt: expiresAt,
      );

      final port = await _waitForOpenPort();
      final client = HttpClient();
      try {
        final request = await client
            .getUrl(Uri.parse('http://127.0.0.1:$port/session/wrong-id'));
        final response = await request.close();
        await response.drain<void>();
        expect(response.statusCode, 404);
      } finally {
        client.close(force: true);
      }

      // A requisição errada não conta como "servido" — o servidor continua
      // esperando o request certo até expirar.
      expect(await serveFuture, isFalse);
    });

    test('expira e devolve false quando ninguém conecta', () async {
      final server = RemoteSignerLanServer();
      final served = await server.serveOnce(
        encryptedBlob: Uint8List.fromList([1]),
        sessionId: 'never-requested',
        expiresAt: DateTime.now().add(const Duration(milliseconds: 50)),
      );

      expect(served, isFalse);
    });
  });

  group('RemoteSignerLanServer.receiveOnce', () {
    test('recebe o corpo do PUT no path esperado', () async {
      final server = RemoteSignerLanServer();
      final expiresAt = DateTime.now().add(const Duration(seconds: 5));
      final sentBody = Uint8List.fromList([9, 8, 7, 6, 5]);

      final receiveFuture = server.receiveOnce(
        sessionId: 'abc123',
        expiresAt: expiresAt,
      );

      final port = await _waitForOpenPort();
      final client = HttpClient();
      try {
        final request = await client.putUrl(
          Uri.parse('http://127.0.0.1:$port/session/abc123/content'),
        );
        request.add(sentBody);
        final response = await request.close();
        await response.drain<void>();
        expect(response.statusCode, 200);
      } finally {
        client.close(force: true);
      }

      expect(await receiveFuture, sentBody);
    });

    test('devolve 404 uniforme pra path/sessionId errado', () async {
      final server = RemoteSignerLanServer();
      final expiresAt = DateTime.now().add(const Duration(seconds: 5));

      final receiveFuture = server.receiveOnce(
        sessionId: 'the-real-session',
        expiresAt: expiresAt,
      );

      final port = await _waitForOpenPort();
      final client = HttpClient();
      try {
        final request = await client.putUrl(
          Uri.parse('http://127.0.0.1:$port/session/wrong-id/content'),
        );
        request.add(Uint8List.fromList([1]));
        final response = await request.close();
        await response.drain<void>();
        expect(response.statusCode, 404);
      } finally {
        client.close(force: true);
      }

      expect(await receiveFuture, isNull);
    });

    test('expira e devolve null quando ninguém conecta', () async {
      final server = RemoteSignerLanServer();
      final received = await server.receiveOnce(
        sessionId: 'never-requested',
        expiresAt: DateTime.now().add(const Duration(milliseconds: 50)),
      );

      expect(received, isNull);
    });
  });

  // P143: a URL pode levar um código derivado, que não volta ao `sessionId` (do qual sai a
  // chave do conteúdo). O caminho com o `sessionId` segue coberto pelos testes acima.
  group('RemoteSignerLanServer com o código derivado (P143)', () {
    const sessionId = '000102030405060708090a0b0c0d0e0f';

    test('lanSessionToken bate com o vetor de project/vetores', () {
      expect(lanSessionToken(sessionId), '2ad01f1172ac73eb4b207ce7583569ab');
      // Este tem bytes abaixo de 0x10: sem o zero à esquerda no hex, só ele falha.
      expect(lanSessionToken('abc123'), '4753825aed41a7010119ab3055ded774');
    });

    test('receiveOnce aceita o PUT no caminho com o código', () async {
      final server = RemoteSignerLanServer();
      // Sem isto, um teste que falha deixa o servidor de pé, e ele atende o seguinte.
      addTearDown(server.stop);
      final receiveFuture = server.receiveOnce(
        sessionId: sessionId,
        expiresAt: DateTime.now().add(const Duration(seconds: 5)),
      );
      final port = await _waitForOpenPort();

      final status = await _send(
          'PUT', port, '/session/${lanSessionToken(sessionId)}/content', [7, 8]);

      expect(status, 200);
      expect(await receiveFuture, [7, 8]);
    });

    test('serveOnce aceita o GET no caminho com o código', () async {
      final server = RemoteSignerLanServer();
      addTearDown(server.stop);
      final serveFuture = server.serveOnce(
        encryptedBlob: Uint8List.fromList([1]),
        sessionId: sessionId,
        expiresAt: DateTime.now().add(const Duration(seconds: 5)),
      );
      final port = await _waitForOpenPort();

      final status =
          await _send('GET', port, '/session/${lanSessionToken(sessionId)}');

      expect(status, 200);
      expect(await serveFuture, isTrue);
    });

    test('o método errado recebe 404, no caminho do PUT e no do GET', () async {
      final server = RemoteSignerLanServer();
      addTearDown(server.stop);
      final receiveFuture = server.receiveOnce(
        sessionId: sessionId,
        expiresAt: DateTime.now().add(const Duration(seconds: 5)),
      );
      var port = await _waitForOpenPort();

      expect(await _send('POST', port, '/session/$sessionId/content', [9]), 404);
      expect(await _send('PUT', port, '/session/$sessionId/content', [7]), 200);
      expect(await receiveFuture, [7]);

      final serveFuture = server.serveOnce(
        encryptedBlob: Uint8List.fromList([1]),
        sessionId: sessionId,
        expiresAt: DateTime.now().add(const Duration(seconds: 5)),
      );
      port = await _waitForOpenPort();

      expect(await _send('POST', port, '/session/$sessionId'), 404);
      expect(await _send('GET', port, '/session/$sessionId'), 200);
      expect(await serveFuture, isTrue);
    });

    test('o código de outra sessão recebe 404, no PUT', () async {
      final server = RemoteSignerLanServer();
      // Sem isto, um teste que falha deixa o servidor de pé, e ele atende o seguinte.
      addTearDown(server.stop);
      final receiveFuture = server.receiveOnce(
        sessionId: sessionId,
        expiresAt: DateTime.now().add(const Duration(seconds: 5)),
      );
      final port = await _waitForOpenPort();
      final other = lanSessionToken('ffffffffffffffffffffffffffffffff');

      expect(await _send('PUT', port, '/session/$other/content', [9]), 404);
      expect(await _send('PUT', port, '/session/$sessionId/content', [7]), 200);
      expect(await receiveFuture, [7]);
    });

    test('o código de outra sessão recebe 404, no GET', () async {
      final server = RemoteSignerLanServer();
      addTearDown(server.stop);
      final serveFuture = server.serveOnce(
        encryptedBlob: Uint8List.fromList([1]),
        sessionId: sessionId,
        expiresAt: DateTime.now().add(const Duration(seconds: 5)),
      );
      final port = await _waitForOpenPort();
      final other = lanSessionToken('ffffffffffffffffffffffffffffffff');

      expect(await _send('GET', port, '/session/$other'), 404);
      expect(await _send('GET', port, '/session/$sessionId'), 200);
      expect(await serveFuture, isTrue);
    });
  });
}

Future<int> _send(String method, int port, String path,
    [List<int> body = const []]) async {
  final client = HttpClient();
  try {
    final request = await client.openUrl(
        method, Uri.parse('http://127.0.0.1:$port$path'));
    request.add(body);
    final response = await request.close();
    await response.drain<void>();
    return response.statusCode;
  } finally {
    client.close(force: true);
  }
}

// O bind acontece dentro de serveOnce (assíncrono); como o teste não tem
// acesso direto à porta escolhida, tenta conectar em cada porta candidata
// até achar a que está de pé — mesmas portas de RemoteSignerLanServer.
Future<int> _waitForOpenPort() async {
  for (var attempt = 0; attempt < 50; attempt++) {
    for (final port in RemoteSignerLanServer.candidatePorts) {
      try {
        final socket = await Socket.connect('127.0.0.1', port,
            timeout: const Duration(milliseconds: 50));
        await socket.close();
        return port;
      } catch (_) {
        // ainda não subiu nessa porta — tenta a próxima
      }
    }
    await Future.delayed(const Duration(milliseconds: 20));
  }
  throw StateError('no RemoteSignerLanServer port came up in time');
}
