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
  /// [putBodyIdleTimeout] é injetável para teste (default 5 s, P152).
  RemoteSignerLanServer({
    this.putBodyIdleTimeout = const Duration(seconds: 5),
  });

  static const candidatePorts = [48050, 48051, 48052, 48053, 48054];

  /// Teto do corpo do PUT no [receiveOnce] (P152): 50 MiB, o mesmo limite de
  /// conteúdo grande do produto (`_maxDocumentBytes` em
  /// `mobile/lib/screens/vault_entry_form_screen.dart` e `MAX_DOCUMENT_BYTES`
  /// em `desktop/src/components/VaultManagement.tsx`). O corpo é o cifrado:
  /// cobre o `/pin` de conteúdo em claro até 50 MiB - 28 bytes (nonce+tag do
  /// AES-GCM, `pinContentOverheadBytes`) e o lote da extensão (pior caso da
  /// página: `MAX_TOTAL` 50 x `MAX_PROPOSAL_BYTES` 32 KiB ≈ 1,6 MiB). Acima
  /// disso a requisição recebe 413 e não consome a recepção.
  static const int maxPutBodyBytes = 50 * 1024 * 1024;

  /// Prazo máximo sem receber nenhum chunk do corpo de um PUT (P152): um
  /// envio parcial/ocioso tem a conexão encerrada sem ack e libera a vaga do
  /// único upload; o cliente legítimo reenvia do zero no próximo retry.
  final Duration putBodyIdleTimeout;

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
  /// (P152): o cliente só conta como entregue o 200 que o traz. Só um PUT lê o
  /// corpo por vez: um PUT concorrente recebe 409 sem ack, e um corpo ocioso
  /// por [putBodyIdleTimeout] tem a conexão encerrada sem ack e libera a vaga.
  /// O 200 + ack só sai para a requisição que de fato completa este
  /// `receiveOnce`; corpo acima do teto recebe 413 sem encerrar a recepção (o
  /// PUT válido seguinte ainda entrega). Retorna os bytes recebidos, ou `null`
  /// se ninguém bater em `expiresAt`.
  Future<Uint8List?> receiveOnce({
    required String sessionId,
    required DateTime expiresAt,
  }) async {
    final server = await _bindFirstAvailable();
    _server = server;

    final completer = Completer<Uint8List?>();
    var uploading = false;
    var accepted = false;
    final remaining = expiresAt.difference(DateTime.now());
    final timer = Timer(remaining.isNegative ? Duration.zero : remaining, () {
      if (!completer.isCompleted) completer.complete(null);
    });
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

      // Um corpo por vez: o teto protege a memória de um PUT, e esta recusa
      // impede que N conexões concorrentes multipliquem a alocação. Também
      // recusa depois de aceito/vencido (o slot não aceita um segundo corpo).
      if (uploading || accepted || completer.isCompleted) {
        request.response
          ..statusCode = HttpStatus.conflict
          ..persistentConnection = false;
        try {
          await request.response.close();
        } catch (_) {}
        return;
      }

      uploading = true;
      final builder = BytesBuilder(copy: false);
      var size = 0;
      try {
        await for (final chunk in request.timeout(putBodyIdleTimeout)) {
          size += chunk.length;
          if (size > maxPutBodyBytes) {
            uploading = false;
            request.response.statusCode = HttpStatus.requestEntityTooLarge;
            try {
              await request.response.close();
            } catch (_) {}
            return;
          }
          builder.add(chunk);
        }
      } catch (_) {
        // Cliente caiu ou ficou ocioso no meio do corpo: nunca fecha com 200
        // default do dart:io; tenta 408 sem keep-alive (o timeout do stream
        // costuma já ter derrubado a conexão), libera a vaga e segue esperando.
        uploading = false;
        request.response
          ..statusCode = HttpStatus.requestTimeout
          ..persistentConnection = false;
        try {
          await request.response.close();
        } catch (_) {}
        return;
      }

      if (accepted ||
          completer.isCompleted ||
          !DateTime.now().isBefore(expiresAt)) {
        uploading = false;
        request.response
          ..statusCode = HttpStatus.conflict
          ..persistentConnection = false;
        try {
          await request.response.close();
        } catch (_) {}
        return;
      }

      final body = builder.takeBytes();
      accepted = true;
      timer.cancel();
      request.response.statusCode = HttpStatus.ok;
      request.response.headers.set(lanPutAckHeader, lanPutAck(sessionId, body));
      try {
        await request.response.close();
      } catch (_) {
        // Cliente sumiu depois de mandar o corpo: o celular recebe o conteúdo,
        // mas o remetente não teve o ack.
      } finally {
        uploading = false;
        if (!completer.isCompleted) completer.complete(body);
      }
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
