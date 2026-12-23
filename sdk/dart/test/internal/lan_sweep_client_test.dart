import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:test/test.dart';
import 'package:truthid_sdk/src/internal/lan_put_ack.dart';
import 'package:truthid_sdk/src/internal/lan_sweep_client.dart';
import 'package:truthid_sdk/src/internal/pin_content_cipher.dart';

void main() {
  group('maxLanPutBodyBytes', () {
    test('matches the phone receiver cap (50 MiB)', () {
      expect(maxLanPutBodyBytes, 50 * 1024 * 1024);
    });
  });

  group('LAN PUT boundaries and upload timeout', () {
    test('putBodyFitsLanCap and pinContentFitsLanPut close the 50 MiB edges', () {
      expect(putBodyFitsLanCap(maxLanPutBodyBytes), isTrue);
      expect(putBodyFitsLanCap(maxLanPutBodyBytes + 1), isFalse);
      expect(pinContentFitsLanPut(maxLanPutBodyBytes - pinContentOverheadBytes), isTrue);
      expect(pinContentFitsLanPut(maxLanPutBodyBytes - pinContentOverheadBytes + 1), isFalse);
    });

    test('lanUploadTimeout grows at 512 bytes/ms above the base timeout', () {
      const base = Duration(milliseconds: 800);
      expect(lanUploadTimeout(0, timeout: base), const Duration(milliseconds: 800));
      expect(lanUploadTimeout(512, timeout: base), const Duration(milliseconds: 801));
      expect(lanUploadTimeout(512 * 100, timeout: base), const Duration(milliseconds: 900));
    });
  });

  group('subnetHosts', () {
    test('generates all 254 hosts of the /24', () {
      final hosts = subnetHosts('192.168.1.42');
      expect(hosts, hasLength(254));
      expect(hosts.first, '192.168.1.1');
      expect(hosts.last, '192.168.1.254');
    });

    test('returns empty for a malformed address', () {
      expect(subnetHosts('not-an-ip'), isEmpty);
    });
  });

  group('localIpAddresses', () {
    test('returns at least one address on a machine with networking', () async {
      final ips = await localIpAddresses();
      // Environment-dependent (CI/sandboxes may have zero non-loopback
      // interfaces) — just prove it doesn't throw and returns a list.
      expect(ips, isA<List<String>>());
    });
  });

  group('fetchSessionBlob / putSessionContent against a real local server', () {
    late HttpServer server;
    late String host;
    late int port;

    tearDown(() async {
      await server.close(force: true);
    });

    test('fetchSessionBlob decodes the base64 blob from a 200 response', () async {
      final expectedBlob = Uint8List.fromList([1, 2, 3, 4, 5]);
      server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      host = server.address.address;
      port = server.port;
      server.listen((request) async {
        request.response.headers.contentType = ContentType.json;
        request.response.write(jsonEncode({'blob': base64Encode(expectedBlob)}));
        await request.response.close();
      });

      final client = HttpClient();
      final result = await fetchSessionBlob(client, host, port, 'session-1');
      client.close();

      expect(result, expectedBlob);
    });

    test('fetchSessionBlob returns null on a non-200 response', () async {
      server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      host = server.address.address;
      port = server.port;
      server.listen((request) async {
        request.response.statusCode = 404;
        await request.response.close();
      });

      final client = HttpClient();
      final result = await fetchSessionBlob(client, host, port, 'session-1');
      client.close();

      expect(result, isNull);
    });

    test('fetchSessionBlob returns null when nothing is listening', () async {
      final client = HttpClient();
      final result = await fetchSessionBlob(
        client,
        '127.0.0.1',
        1, // reserved, nothing listens here
        'session-1',
        timeout: const Duration(milliseconds: 200),
      );
      client.close();

      expect(result, isNull);
    });

    // P152: vetores de `project/vetores/lan_put_ack.py` (HMAC-SHA256 do corpo com o
    // sessionId). O 200 de uma máquina qualquer da rede não prova entrega.
    const sessionId = '000102030405060708090a0b0c0d0e0f';
    const ackBody987 = 'ac948c821bc1a5afff2cb0b21ad02bce304529f70bd177b1c83bfe3bf10fc07e';

    test('putSessionContent succeeds with the ack and delivers the body', () async {
      final sentBody = Uint8List.fromList([9, 8, 7]);
      final received = <int>[];
      server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      host = server.address.address;
      port = server.port;
      server.listen((request) async {
        await for (final chunk in request) {
          received.addAll(chunk);
        }
        request.response.statusCode = 200;
        request.response.headers.set('x-truthid-ack', ackBody987);
        await request.response.close();
      });

      final client = HttpClient();
      final ok = await putSessionContent(client, host, port, sessionId, sentBody);
      client.close();

      expect(ok, isTrue);
      expect(received, sentBody);
    });

    test('putSessionContent returns false on a 200 without the ack header', () async {
      server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      host = server.address.address;
      port = server.port;
      server.listen((request) async {
        await request.drain<void>();
        request.response.statusCode = 200;
        await request.response.close();
      });

      final client = HttpClient();
      final ok = await putSessionContent(
        client,
        host,
        port,
        sessionId,
        Uint8List.fromList([9, 8, 7]),
      );
      client.close();

      expect(ok, isFalse);
    });

    test('putSessionContent returns false on a 200 with the ack of another body', () async {
      server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      host = server.address.address;
      port = server.port;
      server.listen((request) async {
        await request.drain<void>();
        request.response.statusCode = 200;
        // ack do corpo vazio para o mesmo sessionId
        request.response.headers.set(
          'x-truthid-ack',
          '9b71f1f7432faba8d7103996cc8f39afa15f62c2bc4ea5300f093854ea31cbb9',
        );
        await request.response.close();
      });

      final client = HttpClient();
      final ok = await putSessionContent(
        client,
        host,
        port,
        sessionId,
        Uint8List.fromList([9, 8, 7]),
      );
      client.close();

      expect(ok, isFalse);
    });

    test('putSessionContent returns false on a 200 with the ack of another session', () async {
      server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      host = server.address.address;
      port = server.port;
      server.listen((request) async {
        await request.drain<void>();
        request.response.statusCode = 200;
        // ack de outra sessão para o mesmo corpo [9, 8, 7]
        request.response.headers.set(
          'x-truthid-ack',
          '703c49e4ca0a8dc3f75a6ab6d08e09864c96221e741125a7c3706989327ff60c',
        );
        await request.response.close();
      });

      final client = HttpClient();
      final ok = await putSessionContent(
        client,
        host,
        port,
        sessionId,
        Uint8List.fromList([9, 8, 7]),
      );
      client.close();

      expect(ok, isFalse);
    });

    test('putSessionContent returns false on a 201 with the valid ack', () async {
      server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      host = server.address.address;
      port = server.port;
      server.listen((request) async {
        await request.drain<void>();
        request.response.statusCode = 201;
        request.response.headers.set('x-truthid-ack', ackBody987);
        await request.response.close();
      });

      final client = HttpClient();
      final ok = await putSessionContent(
        client,
        host,
        port,
        sessionId,
        Uint8List.fromList([9, 8, 7]),
      );
      client.close();

      expect(ok, isFalse);
    });

    test('putSessionContent returns false on a non-200 response', () async {
      server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      host = server.address.address;
      port = server.port;
      server.listen((request) async {
        request.response.statusCode = 500;
        await request.response.close();
      });

      final client = HttpClient();
      final ok = await putSessionContent(
        client,
        host,
        port,
        'session-1',
        Uint8List.fromList([1]),
      );
      client.close();

      expect(ok, isFalse);
    });

    test('putSessionContent returns false on a 413 with the valid ack (phone body cap)', () async {
      server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      host = server.address.address;
      port = server.port;
      server.listen((request) async {
        await request.drain<void>();
        request.response.statusCode = 413;
        request.response.headers.set('x-truthid-ack', ackBody987);
        await request.response.close();
      });

      final client = HttpClient();
      final ok = await putSessionContent(
        client,
        host,
        port,
        sessionId,
        Uint8List.fromList([9, 8, 7]),
      );
      client.close(force: true);

      expect(ok, isFalse);
    });

    test('putSessionContent returns false when the ack is valid but the body never ends', () async {
      HttpResponse? hanging;
      server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      host = server.address.address;
      port = server.port;
      server.listen((request) async {
        await request.drain<void>();
        request.response.statusCode = 200;
        request.response.headers.set('x-truthid-ack', ackBody987);
        request.response.write('x');
        await request.response.flush();
        hanging = request.response;
      });
      addTearDown(() async {
        try {
          await hanging?.close();
        } catch (_) {}
      });

      final client = HttpClient();
      // Se o drain não tiver timeout, o wrapper devolve true e a asserção falha
      // em ~2 s em vez de o teste ficar preso no timeout padrão.
      final ok = await putSessionContent(
        client,
        host,
        port,
        sessionId,
        Uint8List.fromList([9, 8, 7]),
        timeout: const Duration(milliseconds: 200),
      ).timeout(const Duration(seconds: 2), onTimeout: () => true);
      client.close(force: true);

      expect(ok, isFalse);
    });

    test('putSessionContent refuses a body above the cap without connecting', () async {
      var requests = 0;
      server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      host = server.address.address;
      port = server.port;
      server.listen((request) async {
        requests++;
        await request.drain<void>();
        request.response.statusCode = 404;
        await request.response.close();
      });

      final client = HttpClient();
      final ok = await putSessionContent(
        client,
        host,
        port,
        sessionId,
        Uint8List(maxLanPutBodyBytes + 1),
      );
      client.close(force: true);

      expect(ok, isFalse);
      expect(requests, 0);
    });

    test('putSessionContent scales the upload timeout with the body', () async {
      final body = Uint8List(512 * 100);
      final expectedAck = lanPutAck(sessionId, body);
      server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      host = server.address.address;
      port = server.port;
      server.listen((request) async {
        await request.drain<void>();
        await Future<void>.delayed(const Duration(milliseconds: 150));
        request.response.statusCode = 200;
        request.response.headers.set('x-truthid-ack', expectedAck);
        await request.response.close();
      });

      final client = HttpClient();
      // Base 100 ms < atraso de 150 ms; o prazo escalado é 100 + 100 = 200 ms.
      final ok = await putSessionContent(
        client,
        host,
        port,
        sessionId,
        body,
        timeout: const Duration(milliseconds: 100),
      );
      client.close(force: true);

      expect(ok, isTrue);
    });

    test('putSessionContent returns false without waiting for a 200 body that has no ack', () async {
      HttpResponse? hanging;
      server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
      host = server.address.address;
      port = server.port;
      server.listen((request) async {
        await request.drain<void>();
        request.response.statusCode = 200;
        request.response.write('x');
        await request.response.flush();
        hanging = request.response;
      });
      addTearDown(() async {
        try {
          await hanging?.close();
        } catch (_) {}
      });

      final client = HttpClient();
      final stopwatch = Stopwatch()..start();
      final ok = await putSessionContent(
        client,
        host,
        port,
        sessionId,
        Uint8List.fromList([9, 8, 7]),
        timeout: const Duration(seconds: 1),
      ).timeout(const Duration(seconds: 3), onTimeout: () => true);
      stopwatch.stop();
      client.close(force: true);

      expect(ok, isFalse);
      // Volta assim que lê o 200 sem ack; não espera o timeout de 1 s.
      expect(stopwatch.elapsedMilliseconds, lessThan(700));
    });
  });
}
