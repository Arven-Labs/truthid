import 'package:app_links/app_links.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mocktail/mocktail.dart';

import 'package:truthid_mobile/l10n/generated/app_localizations.dart';
import 'package:truthid_mobile/services/app_lock_service.dart';
import 'package:truthid_mobile/services/deep_link_service.dart';

class _FakeAppLinks extends Mock implements AppLinks {}

void main() {
  setUp(() {
    AppLockService.isLockedNotifier.value = false;
    AppLockService.requestAuthentication = null;
  });

  tearDown(() {
    AppLockService.isLockedNotifier.value = true;
    AppLockService.requestAuthentication = null;
  });

  Widget buildApp(GlobalKey<NavigatorState> navigatorKey) {
    return MaterialApp(
      navigatorKey: navigatorKey,
      localizationsDelegates: AppLocalizations.localizationsDelegates,
      supportedLocales: AppLocalizations.supportedLocales,
      home: const Scaffold(body: SizedBox()),
    );
  }

  Future<void> openDeepLink(
    WidgetTester tester,
    Uri uri,
  ) async {
    final navigatorKey = GlobalKey<NavigatorState>();
    final appLinks = _FakeAppLinks();
    when(() => appLinks.getInitialLink()).thenAnswer((_) async => uri);
    when(() => appLinks.uriLinkStream)
        .thenAnswer((_) => const Stream<Uri>.empty());

    final service = DeepLinkService(appLinks: appLinks);
    addTearDown(service.dispose);

    await tester.pumpWidget(buildApp(navigatorKey));
    await service.init(navigatorKey);
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 500));
  }

  Uri signMessageUri({String? expiresAt}) => Uri.parse(Uri(
        scheme: 'truthid',
        host: 'sign-message',
        queryParameters: {
          'v': '1',
          'sessionId': 's1',
          'ephemeralPubKey': '0x02${'ab' * 32}',
          'callback': 'https://example.com/cb',
          'expiresAt': ?expiresAt,
          'appName': 'Test App',
          'purpose': 'vault-sync-key',
        },
      ).toString());

  testWidgets('expiresAt numérico válido abre a tela de assinatura',
      (tester) async {
    final expiresAt = DateTime.now()
        .add(const Duration(minutes: 3))
        .millisecondsSinceEpoch
        .toString();

    await openDeepLink(tester, signMessageUri(expiresAt: expiresAt));

    expect(find.text('Approve'), findsOneWidget);
    expect(find.textContaining('Invalid QR:'), findsNothing);
  });

  testWidgets('expiresAt ausente mostra erro de ausente', (tester) async {
    await openDeepLink(tester, signMessageUri());

    expect(find.text('Invalid QR: missing expiresAt.'), findsOneWidget);
    expect(find.text('Invalid QR: invalid expiresAt.'), findsNothing);
  });

  for (final badExpiresAt in ['abc', '', '99999999999999999999']) {
    testWidgets('expiresAt inválido ("$badExpiresAt") mostra erro de inválido',
        (tester) async {
      await openDeepLink(tester, signMessageUri(expiresAt: badExpiresAt));

      expect(find.text('Invalid QR: invalid expiresAt.'), findsOneWidget);
      expect(find.text('Invalid QR: missing expiresAt.'), findsNothing);
    });
  }
}
