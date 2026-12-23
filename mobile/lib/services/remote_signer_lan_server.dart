import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'lan_put_ack.dart';
import 'lan_session_token.dart';

/// Servidor HTTP efêmero (mesmo padrão de `VaultLanServerService`, mas em
/// módulo próprio — canal separado da Vault, mesma razão que o Desktop já
/// mantém `local_signer_server.rs` (app terceiro) fora de tudo que é Vault)
/// que o mobile sobe para entregar o resultado de um pedido de assinatura
/// (`/sign-message`/`/sign-request` cross-device) para um app terceiro na
/// mesma rede local.
///
/// Bloco de portas próprio, distinto de `47850..47854` (Vault LAN,
/// `VaultLanServerService`) e `47950..47954` (Desktop `local_signer_server.rs`,
/// canal loopback com app terceiro) — precisa ser espelhado manualmente do
/// lado do app terceiro quando essa integração existir.
class RemoteSignerLanServer {
  static const candidatePorts = [48050, 48051, 48052, 48053, 48054];

  /// Teto do corpo do PUT no [receiveOnce] (P152). O pior caso legítimo é o
  /// lote da extensão no vault-edit: `MAX_TOTAL` 50 x `MAX_PROPOSAL_BYTES`
  /// 32 KiB (`extension/src/vaultEdit/queueLimits.ts`) ≈ 1,6 MiB; 2 MiB cobre
  /// com folga. Acima disso a requisição recebe 413 e não consome a recepção.
  static const int maxPutBodyBytes = 2 * 1024 * 1024;

  HttpServer? _server;

  /// Sobe o servidor na primeira porta livre da lista, responde exatamente 1
  /// request GET em `/session/<sessionId>` ou `/session/<lanSessionToken>` com
  /// `{"blob": "<base64>"}` e fecha. Se ninguém bater na porta certa antes de
  /// `expiresAt`, fecha sozinho sem servir nada. Retorna `true` se serviu,
  /// `false` se expirou.
  Future<bool> serveOnce({
    required Uint8List encryptedBlob,
    required String sessionId,
    required DateTime expiresAt,
  }) async {
    final server = await _bindFirstAvailable();
    _server = server;

    final completer = Completer<bool>();
    // O caminho com o `sessionId` sai quando ninguém mais o enviar (P143).
    final expectedPaths = {
      '/session/$sessionId',
      '/session/${lanSessionToken(sessionId)}',
    };
    final responseBody =
        utf8.encode(jsonEncode({'blob': base64Encode(encryptedBlob)}));

    final subscription = server.listen((request) async {
      // 404 uniforme pra path/sessionId errado — não vaza sinal de "quase
      // certo" pra quem estiver varrendo a rede sem o QR correto.
      if (request.method != 'GET' ||
          !expectedPaths.contains(request.uri.path)) {
        request.response.statusCode = HttpStatus.notFound;
        await request.response.close();
        return;
      }

      request.response.statusCode = HttpStatus.ok;
      request.response.headers.contentType = ContentType.json;
      request.response.add(responseBody);
      await request.response.close();

      if (!completer.isCompleted) completer.complete(true);
    });

    final remaining = expiresAt.difference(DateTime.now());
    final timer = Timer(remaining.isNegative ? Duration.zero : remaining, () {
      if (!completer.isCompleted) completer.complete(false);
    });

    try {
      return await completer.future;
    } finally {
      timer.cancel();
      await subscription.cancel();
      await server.close(force: true);
      _server = null;
    }
  }

  /// Sobe o servidor na primeira porta livre da lista, espera exatamente 1
  /// request PUT em `/session/<sessionId ou lanSessionToken>/content`, lê o
  /// corpo inteiro (até [maxPutBodyBytes]) e fecha. Irmã de [serveOnce], mas
  /// na direção contrária: aqui o celular RECEBE um blob (o conteúdo cifrado
  /// a pinar, fase 1 do `/pin` cross-device) em vez de servir um já pronto.
  /// Mesmo bloco de portas — as duas fases nunca rodam ao mesmo tempo, então
  /// não há disputa real.
  ///
  /// A resposta 200 leva o ack [lanPutAck] no cabeçalho [lanPutAckHeader]
  /// (P152): o cliente só conta como entregue o 200 que o traz. Corpo acima
  /// do teto recebe 413 sem encerrar a recepção (o PUT válido seguinte ainda
  /// entrega). Retorna os bytes recebidos, ou `null` se ninguém bater em
  /// `expiresAt`.
  Future<Uint8List?> receiveOnce({
    required String sessionId,
    required DateTime expiresAt,
  }) async {
    final server = await _bindFirstAvailable();
    _server = server;

    final completer = Completer<Uint8List?>();
    final expectedPaths = {
      '/session/$sessionId/content',
      '/session/${lanSessionToken(sessionId)}/content',
    };

    final subscription = server.listen((request) async {
      // Mesmo 404 uniforme do serveOnce: não vaza sinal de "quase certo" pra
      // quem estiver varrendo a rede sem o QR correto.
      if (request.method != 'PUT' ||
          !expectedPaths.contains(request.uri.path)) {
        request.response.statusCode = HttpStatus.notFound;
        await request.response.close();
        return;
      }

      final builder = BytesBuilder(copy: false);
      var size = 0;
      await for (final chunk in request) {
        size += chunk.length;
        if (size > maxPutBodyBytes) {
          request.response.statusCode = HttpStatus.requestEntityTooLarge;
          await request.response.close();
          return;
        }
        builder.add(chunk);
      }
      final body = builder.takeBytes();

      request.response.statusCode = HttpStatus.ok;
      request.response.headers.set(lanPutAckHeader, lanPutAck(sessionId, body));
      await request.response.close();

      if (!completer.isCompleted) completer.complete(body);
    });

    final remaining = expiresAt.difference(DateTime.now());
    final timer = Timer(remaining.isNegative ? Duration.zero : remaining, () {
      if (!completer.isCompleted) completer.complete(null);
    });

    try {
      return await completer.future;
    } finally {
      timer.cancel();
      await subscription.cancel();
      await server.close(force: true);
      _server = null;
    }
  }

  Future<void> stop() async {
    await _server?.close(force: true);
    _server = null;
  }

  Future<HttpServer> _bindFirstAvailable() async {
    Object? lastError;
    for (final port in candidatePorts) {
      try {
        return await HttpServer.bind(InternetAddress.anyIPv4, port);
      } on SocketException catch (e) {
        lastError = e;
      }
    }
    throw StateError(
      'no available port among $candidatePorts to serve the sign-message result'
      '${lastError != null ? ': $lastError' : ''}',
    );
  }
}
