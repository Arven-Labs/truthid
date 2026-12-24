import 'dart:async';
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
        final request = await client.getUrl(Uri.parse(
            'http://127.0.0.1:$port/session/${lanSessionToken('abc123')}'));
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
          Uri.parse(
              'http://127.0.0.1:$port/session/${lanSessionToken('abc123')}/content'),
        );
        request.add(sentBody);
        final response = await request.close();
        // P152, vetor de `project/vetores/lan_put_ack.py` para 'abc123' + [9,8,7,6,5].
        expect(response.headers.value('x-truthid-ack'),
            'f25c2b97f80c38d68396a7d9370a47eef63a93d19237b6b8ba080057212eb792');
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

  // P143: a URL leva um código derivado, que não volta ao `sessionId` (do qual sai a
  // chave do conteúdo). O caminho com o `sessionId` não é mais aceito (P143).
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

      expect(
          await _send('POST', port,
              '/session/${lanSessionToken(sessionId)}/content', [9]),
          404);
      expect(
          await _send('PUT', port,
              '/session/${lanSessionToken(sessionId)}/content', [7]),
          200);
      expect(await receiveFuture, [7]);

      final serveFuture = server.serveOnce(
        encryptedBlob: Uint8List.fromList([1]),
        sessionId: sessionId,
        expiresAt: DateTime.now().add(const Duration(seconds: 5)),
      );
      port = await _waitForOpenPort();

      expect(await _send('POST', port, '/session/${lanSessionToken(sessionId)}'),
          404);
      expect(await _send('GET', port, '/session/${lanSessionToken(sessionId)}'),
          200);
      expect(await serveFuture, isTrue);
    });

    test(
        'o caminho antigo e o sufixo recebem 404 no GET e não consomem o código',
        () async {
      final server = RemoteSignerLanServer();
      addTearDown(server.stop);
      final serveFuture = server.serveOnce(
        encryptedBlob: Uint8List.fromList([1]),
        sessionId: sessionId,
        expiresAt: DateTime.now().add(const Duration(seconds: 5)),
      );
      final port = await _waitForOpenPort();
      final code = lanSessionToken(sessionId);

      expect(await _send('GET', port, '/session/$sessionId'), 404);
      expect(await _send('GET', port, '/session/$code/content'), 404);
      expect(await _send('GET', port, '/session/$code'), 200);
      expect(await serveFuture, isTrue);
    });

    test(
        'o caminho antigo e os sufixos recebem 404 no PUT e não consomem o código',
        () async {
      final server = RemoteSignerLanServer();
      addTearDown(server.stop);
      final receiveFuture = server.receiveOnce(
        sessionId: sessionId,
        expiresAt: DateTime.now().add(const Duration(seconds: 5)),
      );
      final port = await _waitForOpenPort();
      final code = lanSessionToken(sessionId);

      expect(
          await _send('PUT', port, '/session/$sessionId/content', [9]), 404);
      expect(await _send('PUT', port, '/session/$code', [9]), 404);
      expect(
          await _send('PUT', port, '/session/$code/content/extra', [9]), 404);
      expect(await _send('PUT', port, '/session/$code/content', [7]), 200);
      expect(await receiveFuture, [7]);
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
      expect(
          await _send('PUT', port,
              '/session/${lanSessionToken(sessionId)}/content', [7]),
          200);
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
      expect(await _send('GET', port, '/session/${lanSessionToken(sessionId)}'),
          200);
      expect(await serveFuture, isTrue);
    });
  });

  // P152: o 200 de uma máquina qualquer da rede não conta como celular; o ack é o
  // HMAC-SHA256 do corpo com o sessionId (vetores de `project/vetores/lan_put_ack.py`).
  group('RemoteSignerLanServer.receiveOnce: ack do PUT (P152)', () {
    test('responde o ack do sessionId e do corpo nos vetores do script', () async {
      final vectors = <(String, List<int>, String)>[
        (
          '000102030405060708090a0b0c0d0e0f',
          [9, 8, 7],
          'ac948c821bc1a5afff2cb0b21ad02bce304529f70bd177b1c83bfe3bf10fc07e',
        ),
        (
          '000102030405060708090a0b0c0d0e0f',
          [4, 5, 6],
          '4955170778baaa0827a98df96707c39002c6afd40a951546857e0d0a06db4792',
        ),
        (
          'ffffffffffffffffffffffffffffffff',
          [9, 8, 7],
          '703c49e4ca0a8dc3f75a6ab6d08e09864c96221e741125a7c3706989327ff60c',
        ),
        (
          '000102030405060708090a0b0c0d0e0f',
          <int>[],
          '9b71f1f7432faba8d7103996cc8f39afa15f62c2bc4ea5300f093854ea31cbb9',
        ),
      ];
      for (final (sessionId, body, expectedAck) in vectors) {
        final server = RemoteSignerLanServer();
        addTearDown(server.stop);
        final receiveFuture = server.receiveOnce(
          sessionId: sessionId,
          expiresAt: DateTime.now().add(const Duration(seconds: 5)),
        );
        final port = await _waitForOpenPort();
        final response = await _sendWithAck(
          'PUT',
          port,
          '/session/${lanSessionToken(sessionId)}/content',
          body,
        );
        expect(response.status, 200);
        expect(response.ack, expectedAck);
        expect(await receiveFuture, body);
      }
    });
  });

  // P152: teto de 50 MiB no corpo do PUT — o mesmo limite de conteúdo grande
  // do produto (`_maxDocumentBytes`/`MAX_DOCUMENT_BYTES` = 50 MiB em
  // `mobile/lib/screens/vault_entry_form_screen.dart` e
  // `desktop/src/components/VaultManagement.tsx`). Cobre o `/pin` de conteúdo
  // arbitrário até esse teto e o lote da extensão (pior caso da página
  // MAX_TOTAL 50 x MAX_PROPOSAL_BYTES 32 KiB ≈ 1,6 MiB).
  group('RemoteSignerLanServer.receiveOnce: teto do PUT (P152)', () {
    const maxPutBody = 50 * 1024 * 1024;
    const sessionId = '000102030405060708090a0b0c0d0e0f';

    test('aceita um corpo exatamente no teto', () async {
      final server = RemoteSignerLanServer();
      addTearDown(server.stop);
      final receiveFuture = server.receiveOnce(
        sessionId: sessionId,
        expiresAt: DateTime.now().add(const Duration(seconds: 15)),
      );
      final port = await _waitForOpenPort();
      final body = Uint8List(maxPutBody)..[maxPutBody - 1] = 7;

      final response = await _trySendWithAck(
        'PUT',
        port,
        '/session/${lanSessionToken(sessionId)}/content',
        body,
      );

      expect(response.status, 200);
      expect(response.ack, isNotNull);
      final received = await receiveFuture;
      expect(received, isNotNull);
      expect(received!.length, maxPutBody);
      expect(received.last, 7);
    });

    test('recusa acima do teto com 413 e o PUT válido seguinte ainda entrega', () async {
      final server = RemoteSignerLanServer();
      addTearDown(server.stop);
      final receiveFuture = server.receiveOnce(
        sessionId: sessionId,
        expiresAt: DateTime.now().add(const Duration(seconds: 15)),
      );
      final port = await _waitForOpenPort();
      final oversize = Uint8List(maxPutBody + 1);

      final rejected = await _trySendWithAck(
        'PUT',
        port,
        '/session/${lanSessionToken(sessionId)}/content',
        oversize,
      );
      expect(rejected.status, 413);

      final accepted = await _trySendWithAck(
        'PUT',
        port,
        '/session/${lanSessionToken(sessionId)}/content',
        [9, 8, 7],
      );
      expect(accepted.status, 200);
      expect(accepted.ack, 'ac948c821bc1a5afff2cb0b21ad02bce304529f70bd177b1c83bfe3bf10fc07e');
      expect(await receiveFuture, [9, 8, 7]);
    });

    test('PUT em andamento reserva a recepção: um PUT concorrente recebe 409 sem ack', () async {
      final server = RemoteSignerLanServer();
      addTearDown(server.stop);
      final receiveFuture = server.receiveOnce(
        sessionId: sessionId,
        expiresAt: DateTime.now().add(const Duration(seconds: 10)),
      );
      final port = await _waitForOpenPort();
      final client = HttpClient();
      addTearDown(() => client.close(force: true));

      final first = await client.openUrl(
        'PUT',
        Uri.parse('http://127.0.0.1:$port/session/${lanSessionToken(sessionId)}/content'),
      );
      first.add([9]);
      await first.flush();
      await Future<void>.delayed(const Duration(milliseconds: 250));

      final second = await _trySendWithAck(
        'PUT',
        port,
        '/session/${lanSessionToken(sessionId)}/content',
        [4, 5, 6],
      );
      expect(second.status, 409);
      expect(second.ack, isNull);

      first.add([8, 7]);
      final firstResponse = await first.close();
      final firstAck = firstResponse.headers.value('x-truthid-ack');
      await firstResponse.drain<void>();
      expect(firstResponse.statusCode, 200);
      expect(firstAck, 'ac948c821bc1a5afff2cb0b21ad02bce304529f70bd177b1c83bfe3bf10fc07e');
      expect(await receiveFuture, [9, 8, 7]);
    });

    test('default do putBodyIdleTimeout é 5 s', () {
      expect(RemoteSignerLanServer().putBodyIdleTimeout, const Duration(seconds: 5));
    });

    test('PUT ocioso encerra a conexão sem ack e libera a vaga', () async {
      final server = RemoteSignerLanServer(
        putBodyIdleTimeout: const Duration(milliseconds: 500),
      );
      addTearDown(server.stop);
      final receiveFuture = server.receiveOnce(
        sessionId: sessionId,
        expiresAt: DateTime.now().add(const Duration(seconds: 10)),
      );
      final port = await _waitForOpenPort();
      final socket = await Socket.connect('127.0.0.1', port);
      addTearDown(socket.destroy);
      socket.add(utf8.encode(
        'PUT /session/${lanSessionToken(sessionId)}/content HTTP/1.1\r\n'
        'Host: 127.0.0.1:$port\r\n'
        'Transfer-Encoding: chunked\r\n\r\n',
      ));
      socket.add(utf8.encode('1\r\n'));
      socket.add([9]);
      socket.add(utf8.encode('\r\n'));
      await socket.flush();

      final raw = await _readRawResponse(socket);
      expect(raw, isNot(contains(' 200 ')));
      expect(raw.toLowerCase(), isNot(contains('x-truthid-ack')));

      final accepted = await _trySendWithAck(
        'PUT',
        port,
        '/session/${lanSessionToken(sessionId)}/content',
        [9, 8, 7],
      );
      expect(accepted.status, 200);
      expect(accepted.ack, 'ac948c821bc1a5afff2cb0b21ad02bce304529f70bd177b1c83bfe3bf10fc07e');
      expect(await receiveFuture, [9, 8, 7]);
    });

    test('PUT em andamento quando expiresAt vence não recebe 200+ack', () async {
      final server = RemoteSignerLanServer(
        putBodyIdleTimeout: const Duration(seconds: 2),
      );
      addTearDown(server.stop);
      final expireAt = DateTime.now().add(const Duration(seconds: 1));
      final receiveFuture = server.receiveOnce(
        sessionId: sessionId,
        expiresAt: expireAt,
      );
      final port = await _waitForOpenPort();
      final socket = await Socket.connect('127.0.0.1', port);
      addTearDown(socket.destroy);
      socket.add(utf8.encode(
        'PUT /session/${lanSessionToken(sessionId)}/content HTTP/1.1\r\n'
        'Host: 127.0.0.1:$port\r\n'
        'Transfer-Encoding: chunked\r\n\r\n',
      ));
      socket.add(utf8.encode('1\r\n'));
      socket.add([9]);
      socket.add(utf8.encode('\r\n'));
      await socket.flush();

      var completed = false;
      final wrapped = receiveFuture.then((value) {
        completed = true;
        return value;
      });
      await Future<void>.delayed(const Duration(milliseconds: 200));
      expect(completed, isFalse);
      expect(await wrapped, isNull);

      final raw = await _readRawResponse(socket);
      expect(raw, isNot(contains(' 200 ')));
      expect(raw.toLowerCase(), isNot(contains('x-truthid-ack')));
    });
  });
}

/// Lê a resposta crua até o servidor fechar a conexão. Timeout (2 s) propaga:
/// o teste falha se o servidor não encerrar a conexão no prazo; reset/erro de
/// socket conta como conexão encerrada (string vazia).
Future<String> _readRawResponse(Socket socket) async {
  try {
    return await socket
        .cast<List<int>>()
        .transform(utf8.decoder)
        .join()
        .timeout(const Duration(seconds: 2));
  } on TimeoutException {
    rethrow;
  } catch (_) {
    return '';
  }
}

Future<int> _send(String method, int port, String path,
    [List<int> body = const []]) async {
  return (await _sendWithAck(method, port, path, body)).status;
}

Future<({int status, String? ack})> _sendWithAck(
    String method, int port, String path,
    [List<int> body = const []]) async {
  final client = HttpClient();
  try {
    final request = await client.openUrl(
        method, Uri.parse('http://127.0.0.1:$port$path'));
    request.add(body);
    final response = await request.close();
    final ack = response.headers.value('x-truthid-ack');
    await response.drain<void>();
    return (status: response.statusCode, ack: ack);
  } finally {
    client.close(force: true);
  }
}

/// Para os casos em que um servidor que rejeita o corpo no meio do envio pode
/// derrubar a conexão no cliente: vira status 0 (a asserção de 413/200 falha
/// dizendo que não veio resposta).
Future<({int status, String? ack})> _trySendWithAck(
    String method, int port, String path,
    [List<int> body = const []]) async {
  try {
    return await _sendWithAck(method, port, path, body);
  } catch (_) {
    return (status: 0, ack: null);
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
