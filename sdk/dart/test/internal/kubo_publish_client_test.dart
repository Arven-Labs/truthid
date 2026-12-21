import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:test/test.dart';
import 'package:truthid_sdk/src/internal/kubo_publish_client.dart';
import 'package:truthid_sdk/src/internal/vault_edit_dead_drop_key.dart';

const _sessionId = '000102030405060708090a0b0c0d0e0f';

class _Request {
  _Request(this.uri, this.headers, this.body);
  final Uri uri;
  final String headers;
  final List<int> body;
}

/// Publishes once against a fake Kubo and returns what it received.
Future<List<_Request>> _publish() async {
  final requests = <_Request>[];
  final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
  server.listen((request) async {
    final body = await request.fold<List<int>>([], (all, chunk) => all..addAll(chunk));
    requests.add(_Request(request.uri, request.headers.toString(), body));
    request.response.write('{"Hash":"QmTest123"}');
    await request.response.close();
  });

  await publishVaultEditDeadDrop(
    _sessionId,
    Uint8List.fromList(utf8.encode('ciphertext')),
    'http://127.0.0.1:${server.port}',
  );
  await server.close(force: true);

  expect(requests.map((r) => r.uri.path), [
    '/api/v0/add',
    '/api/v0/key/import',
    '/api/v0/name/publish',
    '/api/v0/key/rm',
  ]);
  return requests;
}

String _hex(List<int> bytes) => bytes.map((b) => b.toRadixString(16).padLeft(2, '0')).join();

// The content key is derived from the sessionId, and the node already receives the
// encrypted content: the sessionId must never reach it.
void main() {
  test('no URL or header sent to Kubo carries the sessionId', () async {
    final requests = await _publish();

    final forms = [
      _sessionId,
      base64.encode([for (var i = 0; i < 16; i++) i]).replaceAll('=', '').toLowerCase(),
    ];
    final sent = requests.map((r) => '${r.uri} ${r.headers}'.toLowerCase());

    expect(sent.where((s) => forms.any(s.contains)), isEmpty);
  });

  test('no body sent to Kubo carries the sessionId', () async {
    final requests = await _publish();
    final texts = requests.map((r) => latin1.decode(r.body)).toList();
    final hexes = requests.map((r) => _hex(r.body)).toList();

    expect(texts.join(), allOf(contains('vault-edit.enc'), contains('key.bin'), contains('ciphertext')));
    expect([...texts, ...hexes].where((s) => s.contains(_sessionId)), isEmpty);
  });

  test('import, publish and rm use the same key name, made from the IPNS name', () async {
    final requests = await _publish();
    final key = await deriveVaultEditDeadDropKey(_sessionId);
    final keyName = 'truthid-vault-edit-${key.ipnsName}';

    expect(
      [
        requests[1].uri.queryParameters['arg'],
        requests[2].uri.queryParameters['key'],
        requests[3].uri.queryParameters['arg'],
      ],
      [keyName, keyName, keyName],
    );
  });

  test('imports the derived key and publishes the added content', () async {
    final requests = await _publish();
    final key = await deriveVaultEditDeadDropKey(_sessionId);

    expect(requests[1].uri.queryParameters['format'], 'libp2p-protobuf-cleartext');
    expect(_hex(requests[1].body), contains(_hex(key.privateKeyProtobuf)));
    expect(requests[2].uri.queryParameters['arg'], '/ipfs/QmTest123');
  });
}
