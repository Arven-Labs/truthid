import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:truthid_mobile/services/ipfs_pin_client.dart';

// Kubo falso em 127.0.0.1: guarda o caminho e a query de cada pedido.
// Teste puro (test(), não testWidgets): HTTP e socket reais.
void main() {
  test('o que decifra o conteúdo do pin não vai ao Kubo (P143, P145)',
      () async {
    const sessionId = '000102030405060708090a0b0c0d0e0f';
    final urls = <Uri>[];
    // Cabeçalhos e corpo de cada pedido, para o sessionId não ir por outro caminho.
    final sent = <String>[];
    final kubo = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => kubo.close(force: true));
    kubo.listen((request) async {
      urls.add(request.uri);
      final body = await request.fold<List<int>>([], (all, c) => all..addAll(c));
      sent.add('${request.headers}${latin1.decode(body)}');
      request.response.write(jsonEncode({'Hash': 'bafytest', 'Name': 'k51test'}));
      await request.response.close();
    });

    final ipnsName = await IpfsPinClient().publishDeadDrop(
      sessionId,
      Uint8List.fromList([1, 2, 3]),
      [
        PinningProvider(
          name: 'kubo',
          kind: 'kubo',
          endpointUrl: 'http://127.0.0.1:${kubo.port}',
        ),
      ],
    );

    expect(urls.map((u) => u.path), [
      '/api/v0/add',
      '/api/v0/key/import',
      '/api/v0/name/publish',
      '/api/v0/key/rm',
    ]);
    expect(urls.where((u) => '$u'.contains(sessionId)), isEmpty);
    expect(sent, hasLength(4));
    expect(sent.where((s) => s.contains(sessionId)), isEmpty);
    final keyName = 'truthid-dead-drop-$ipnsName';
    expect(urls[1].queryParameters['arg'], keyName);
    expect(urls[2].queryParameters['key'], keyName);
    expect(urls[3].queryParameters['arg'], keyName);
  });
}
