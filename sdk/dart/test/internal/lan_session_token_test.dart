import 'dart:io';
import 'dart:typed_data';

import 'package:test/test.dart';
import 'package:truthid_sdk/src/internal/lan_session_token.dart';
import 'package:truthid_sdk/src/internal/lan_sweep_client.dart';

// Vetores de `project/vetores/lan_session_token.py`, os mesmos que o celular e a extensão
// fixam. Os testes de URL usam o código como literal: chamar `lanSessionToken()` deixaria
// uma derivação errada passar.
const sessionId = '000102030405060708090a0b0c0d0e0f';
const token = '2ad01f1172ac73eb4b207ce7583569ab';

void main() {
  group('lanSessionToken (P143)', () {
    test('matches the vector for a 32 character sessionId', () {
      expect(lanSessionToken(sessionId), token);
    });

    test('matches the short vector, with a leading zero in the hex', () {
      expect(lanSessionToken('abc123'), '4753825aed41a7010119ab3055ded774');
    });
  });

  group('LAN requests carry the token, never the sessionId', () {
    late HttpServer server;
    late List<String> requests;
    late HttpClient client;

    setUp(() async {
      requests = [];
      client = HttpClient();
      server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      server.listen((request) async {
        // The whole URI and the headers: a sessionId in a query or a header leaks too.
        requests.add('${request.method} ${request.uri}');
        if ('${request.headers}'.contains(sessionId)) requests.add('sessionId in a header');
        await request.drain<void>();
        request.response.statusCode = 404;
        await request.response.close();
      });
    });

    tearDown(() async {
      client.close(force: true);
      await server.close(force: true);
    });

    test('GET: one request, to the token, null on 404', () async {
      final result = await fetchSessionBlob(client, server.address.address, server.port, sessionId);

      expect(result, isNull);
      expect(requests, ['GET /session/$token']);
    });

    test('PUT: one request, to the token, false on 404', () async {
      final ok = await putSessionContent(
        client,
        server.address.address,
        server.port,
        sessionId,
        Uint8List.fromList([9, 8, 7]),
      );

      expect(ok, isFalse);
      expect(requests, ['PUT /session/$token/content']);
    });

    test('a 500 does not make either request try again', () async {
      await server.close(force: true);
      server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      server.listen((request) async {
        requests.add('${request.method} ${request.uri}');
        await request.drain<void>();
        request.response.statusCode = 500;
        await request.response.close();
      });
      final host = server.address.address;

      await fetchSessionBlob(client, host, server.port, sessionId);
      await putSessionContent(client, host, server.port, sessionId, Uint8List.fromList([1]));

      expect(requests, ['GET /session/$token', 'PUT /session/$token/content']);
    });
  });
}
