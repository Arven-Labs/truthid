import 'dart:async';

import 'package:app_links/app_links.dart';
import 'package:flutter/material.dart';

import 'deep_link_router.dart';

/// Ponto único de entrada dos deep links (`truthid://...`) — monta o
/// `payload` com `action: 'truthid-${uri.host}'` e despacha para o
/// `DeepLinkRouter`, que decide qual tela de aprovação abrir (as mesmas do
/// QR; qualquer host vira uma `action`, e só as que o router conhece abrem
/// tela — as demais caem na snackbar de "Unrecognized request").
class DeepLinkService {
  final AppLinks _appLinks;
  StreamSubscription<Uri>? _sub;

  // Guard contra disparo duplo do app_links (cold-start + o primeiro evento
  // do stream às vezes entregam o mesmo URI) — pra sign-request, despachar
  // duas vezes empilharia duas telas e permitiria aprovar/executar em dobro
  // de verdade, não só um glitch visual. Vive só pela sessão do app: não
  // precisa persistir, um sessionId reaparecendo depois de reiniciado o app
  // é um pedido novo de verdade.
  final Set<String> _handledSessionIds = {};

  DeepLinkService({AppLinks? appLinks}) : _appLinks = appLinks ?? AppLinks();

  Future<void> init(GlobalKey<NavigatorState> navigatorKey) async {
    final initial = await _appLinks.getInitialLink();
    if (initial != null) unawaited(_handle(navigatorKey, initial));

    _sub = _appLinks.uriLinkStream.listen(
      (uri) => unawaited(_handle(navigatorKey, uri)),
    );
  }

  void dispose() {
    _sub?.cancel();
  }

  Future<void> _handle(GlobalKey<NavigatorState> navigatorKey, Uri uri) async {
    if (uri.scheme != 'truthid') return;

    final sessionId = uri.queryParameters['sessionId'];
    if (sessionId != null && !_handledSessionIds.add(sessionId)) return;

    final context = navigatorKey.currentState?.context;
    if (context == null) return;

    // `Uri.queryParameters` só devolve String — `v`/`expiresAt` numérico
    // precisam virar int de novo pra baterem com o mesmo formato que o
    // payload do QR já usa (`_validatePayload` das telas de aprovação checa
    // `is! int`).
    // `expiresAt` presente mas não-numérico mantém o valor cru em vez de
    // virar null: o `is! int` das telas mostra "invalid expiresAt" em vez de
    // classificar como "missing expiresAt" (P121).
    final rawExpiresAt = uri.queryParameters['expiresAt'];
    final payload = <String, dynamic>{
      ...uri.queryParameters,
      'action': 'truthid-${uri.host}',
      'transport': 'deeplink',
      'v': int.tryParse(uri.queryParameters['v'] ?? ''),
      'expiresAt': rawExpiresAt == null
          ? null
          : int.tryParse(rawExpiresAt) ?? rawExpiresAt,
    };
    await DeepLinkRouter.handlePayload(context, payload);
  }
}
