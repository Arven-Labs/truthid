import 'dart:io';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mocktail/mocktail.dart';
import 'package:web3dart/web3dart.dart' show EthereumAddress;

import 'package:truthid_mobile/screens/approval_screen.dart';
import 'package:truthid_mobile/services/blockchain_service.dart';
import 'package:truthid_mobile/services/device_key_service.dart';
import 'package:truthid_mobile/services/local_storage_service.dart';
import 'package:truthid_mobile/services/session_creator.dart';

import '../utils/l10n_test_app.dart';

class MockDeviceKeyService extends Mock implements DeviceKeyService {}

class MockBlockchainService extends Mock implements BlockchainService {}

class MockSessionCreator extends Mock implements SessionCreator {}

class MockLocalStorageService extends Mock implements LocalStorageService {}

class _FakeHttpClient extends Mock implements HttpClient {
  final int statusCode;
  final List<_FakeHttpClientRequest> requests = [];
  _FakeHttpClient(this.statusCode);

  @override
  Future<HttpClientRequest> postUrl(Uri url) async {
    final request = _FakeHttpClientRequest(statusCode);
    requests.add(request);
    return request;
  }

  @override
  void close({bool force = false}) {}
}

class _FakeHttpClientRequest extends Mock implements HttpClientRequest {
  final int statusCode;
  _FakeHttpClientRequest(this.statusCode);

  @override
  bool followRedirects = true;

  @override
  HttpHeaders get headers => _FakeHttpHeaders();

  @override
  void write(Object? object) {}

  @override
  Future<HttpClientResponse> close() async =>
      _FakeHttpClientResponse(statusCode);
}

class _FakeHttpHeaders extends Mock implements HttpHeaders {
  @override
  void set(String name, Object value, {bool preserveHeaderCase = false}) {}
}

class _FakeHttpClientResponse extends Mock implements HttpClientResponse {
  @override
  final int statusCode;
  _FakeHttpClientResponse(this.statusCode);
}

void main() {
  late MockDeviceKeyService mockKeyService;
  late MockBlockchainService mockBlockchainService;
  late MockSessionCreator mockSessionCreator;
  late MockLocalStorageService mockLocalStorageService;
  late List<Map<String, dynamic>> capturedResponses;

  final smartAccountAddress = EthereumAddress.fromHex(
      '0xabababababababababababababababababababab');

  setUpAll(() {
    registerFallbackValue(Uint8List(0));
    registerFallbackValue(BigInt.zero);
    registerFallbackValue(
        EthereumAddress.fromHex('0x0000000000000000000000000000000000000000'));
  });

  setUp(() {
    mockKeyService = MockDeviceKeyService();
    mockBlockchainService = MockBlockchainService();
    mockSessionCreator = MockSessionCreator();
    mockLocalStorageService = MockLocalStorageService();
    capturedResponses = [];

    when(() => mockKeyService.signChallenge(any()))
        .thenAnswer((_) async => '0xabc123sig');
    when(() => mockKeyService.getDeviceAddress())
        .thenAnswer((_) async => '0x1234567890123456789012345678901234567890');
    when(() => mockKeyService.signHash(any()))
        .thenAnswer((_) async => '0xsessionSig');

    // Cenário padrão: device já pareado com uma identidade que existe on-chain.
    when(() => mockLocalStorageService.getPairedIdentityId())
        .thenAnswer((_) async => '1');
    when(() => mockLocalStorageService.getPairedUsername())
        .thenAnswer((_) async => 'alice');
    when(() => mockBlockchainService.getIdentityByUsername('alice'))
        .thenAnswer((_) async => IdentityInfo(
              id: BigInt.one,
              controller: smartAccountAddress,
            ));
    when(() => mockSessionCreator.createSession(
          identityId: any(named: 'identityId'),
          smartAccountAddress: any(named: 'smartAccountAddress'),
          sessionHash: any(named: 'sessionHash'),
          devicePubKey: any(named: 'devicePubKey'),
          sessionSignatureHex: any(named: 'sessionSignatureHex'),
        )).thenAnswer((_) async => const SessionCreationResult(
          userOpHash: '0xUserOpHashXYZ',
          transactionHash: '0xTxHash',
        ));
  });

  Widget buildScreen(
    Map<String, dynamic> payload, {
    bool realHttp = false,
    Future<void> Function(Map<String, dynamic>)? postResponse,
  }) {
    return wrapForTest(
      ApprovalScreen(
        payload: payload,
        keyService: mockKeyService,
        blockchainService: mockBlockchainService,
        sessionCreator: mockSessionCreator,
        localStorageService: mockLocalStorageService,
        postResponse: realHttp
            ? null
            : (postResponse ?? (r) async => capturedResponses.add(r)),
      ),
    );
  }

  Future<void> withFakeHttpStatus(
    int statusCode,
    Future<void> Function() body,
  ) {
    return HttpOverrides.runZoned(
      body,
      createHttpClient: (_) => _FakeHttpClient(statusCode),
    );
  }

  final validPayload = {
    'challenge': {
      'nonce': 'test-nonce-123',
      'origin': 'example.com',
      'issuedAt': DateTime.now().millisecondsSinceEpoch,
    },
    'callbackUrl': 'https://example.com/auth/verify',
  };

  group('error states', () {
    testWidgets('shows error when challenge is missing', (tester) async {
      await tester.pumpWidget(buildScreen({'callbackUrl': 'https://example.com/auth/verify'}));

      expect(find.byIcon(Icons.error_outline), findsOneWidget);
      expect(find.text('Invalid QR: missing challenge.'), findsOneWidget);
      expect(find.text('Approve'), findsNothing);
    });

    testWidgets(
        'shows error instead of throwing when challenge is not an object',
        (tester) async {
      // Mesmo formato que o DeepLinkService monta (queryParameters são
      // String): truthid://auth?...&challenge=...
      await tester.pumpWidget(buildScreen({
        'action': 'truthid-auth',
        'transport': 'deeplink',
        'challenge': 'not-a-map',
        'callbackUrl': 'https://example.com/auth/verify',
      }));

      expect(find.byIcon(Icons.error_outline), findsOneWidget);
      expect(find.text('Invalid QR: malformed challenge.'), findsOneWidget);
      expect(find.text('Approve'), findsNothing);
    });

    testWidgets(
        'shows malformed-challenge error when challenge has no nonce',
        (tester) async {
      await tester.pumpWidget(buildScreen({
        'challenge': {
          'origin': 'x',
          'issuedAt': DateTime.now().millisecondsSinceEpoch,
        },
        'callbackUrl': 'https://example.com/auth/verify',
      }));

      expect(find.byIcon(Icons.error_outline), findsOneWidget);
      expect(find.text('Invalid QR: malformed challenge.'), findsOneWidget);
      expect(find.text('Approve'), findsNothing);
    });

    testWidgets(
        'shows malformed-challenge error when challenge nonce is not a String',
        (tester) async {
      await tester.pumpWidget(buildScreen({
        'challenge': {
          'nonce': 123,
          'origin': 'x',
          'issuedAt': DateTime.now().millisecondsSinceEpoch,
        },
        'callbackUrl': 'https://example.com/auth/verify',
      }));

      expect(find.byIcon(Icons.error_outline), findsOneWidget);
      expect(find.text('Invalid QR: malformed challenge.'), findsOneWidget);
      expect(find.text('Approve'), findsNothing);
    });

    testWidgets('shows challenge UI when callbackUrl is missing', (tester) async {
      await tester.pumpWidget(buildScreen({
        'challenge': {
          'nonce': 'n',
          'origin': 'x',
          'issuedAt': DateTime.now().millisecondsSinceEpoch,
        },
      }));

      expect(find.text('Login request received'), findsOneWidget);
      expect(find.text('Approve'), findsOneWidget);
      expect(find.text('Reject'), findsOneWidget);
    });

    testWidgets('shows error when callbackUrl is http (not https)', (tester) async {
      await tester.pumpWidget(buildScreen({
        'challenge': {'nonce': 'n', 'origin': 'x', 'issuedAt': 0},
        'callbackUrl': 'http://example.com/auth/verify',
      }));

      expect(find.byIcon(Icons.error_outline), findsOneWidget);
      expect(find.text('Invalid QR: invalid callbackUrl.'), findsOneWidget);
      expect(find.text('Approve'), findsNothing);
    });

    testWidgets('shows error when callbackUrl is not a String', (tester) async {
      await tester.pumpWidget(buildScreen({
        'challenge': {
          'nonce': 'n',
          'origin': 'x',
          'issuedAt': DateTime.now().millisecondsSinceEpoch,
        },
        'callbackUrl': 123,
      }));

      expect(find.byIcon(Icons.error_outline), findsOneWidget);
      expect(find.text('Invalid QR: invalid callbackUrl.'), findsOneWidget);
      expect(find.text('Approve'), findsNothing);
    });

    const badCallbackUrls = [
      'https://',
      'https:///path',
      'https://?q=1',
      'https://example.com:99999/auth/verify',
      'https://example.com:65536/auth/verify',
      'https://example.com:0/auth/verify',
      'https://example.com:9223372036854775808/auth/verify',
      'https://exa mple.com/auth/verify',
      'https://example.com/auth/verify ',
      'https://example.com/auth\tverify',
      'https://example.com/auth\nverify',
    ];
    for (final badCallbackUrl in badCallbackUrls) {
      testWidgets('shows error when callbackUrl is invalid: $badCallbackUrl',
          (tester) async {
        await tester.pumpWidget(buildScreen({
          'challenge': {
            'nonce': 'n',
            'origin': 'example.com',
            'issuedAt': DateTime.now().millisecondsSinceEpoch,
          },
          'callbackUrl': badCallbackUrl,
        }));

        expect(find.byIcon(Icons.error_outline), findsOneWidget);
        expect(find.text('Invalid QR: invalid callbackUrl.'), findsOneWidget);
        expect(find.text('Approve'), findsNothing);
      });
    }

    testWidgets('shows error when issuedAt is missing', (tester) async {
      await tester.pumpWidget(buildScreen({
        'challenge': {'nonce': 'n', 'origin': 'x'},
      }));

      expect(find.byIcon(Icons.error_outline), findsOneWidget);
      expect(find.text('Invalid QR: missing issuedAt.'), findsOneWidget);
      expect(find.text('Approve'), findsNothing);
    });

    testWidgets('shows missing-issuedAt error when issuedAt is null',
        (tester) async {
      await tester.pumpWidget(buildScreen({
        'challenge': {'nonce': 'n', 'origin': 'x', 'issuedAt': null},
      }));

      expect(find.byIcon(Icons.error_outline), findsOneWidget);
      expect(find.text('Invalid QR: missing issuedAt.'), findsOneWidget);
      expect(find.text('Approve'), findsNothing);
    });

    for (final badIssuedAt in ['now', 1.5]) {
      testWidgets('shows malformed-challenge error when issuedAt is not an int: $badIssuedAt',
          (tester) async {
        await tester.pumpWidget(buildScreen({
          'challenge': {
            'nonce': 'n',
            'origin': 'x',
            'issuedAt': badIssuedAt,
          },
        }));

        expect(find.byIcon(Icons.error_outline), findsOneWidget);
        expect(find.text('Invalid QR: malformed challenge.'), findsOneWidget);
        expect(find.text('Approve'), findsNothing);
      });
    }

    testWidgets('shows malformed-challenge error when issuedAt is too large',
        (tester) async {
      await tester.pumpWidget(buildScreen({
        'challenge': {
          'nonce': 'n',
          'origin': 'x',
          'issuedAt': 8640000000000001,
        },
      }));

      expect(find.byIcon(Icons.error_outline), findsOneWidget);
      expect(find.text('Invalid QR: malformed challenge.'), findsOneWidget);
      expect(find.text('Approve'), findsNothing);
    });

    testWidgets('shows malformed-challenge error when issuedAt is too small',
        (tester) async {
      await tester.pumpWidget(buildScreen({
        'challenge': {
          'nonce': 'n',
          'origin': 'x',
          'issuedAt': -8640000000000001,
        },
      }));

      expect(find.byIcon(Icons.error_outline), findsOneWidget);
      expect(find.text('Invalid QR: malformed challenge.'), findsOneWidget);
      expect(find.text('Approve'), findsNothing);
    });

    testWidgets('shows error when the challenge has expired', (tester) async {
      await tester.pumpWidget(buildScreen({
        'challenge': {
          'nonce': 'n',
          'origin': 'x',
          'issuedAt': DateTime.now()
              .subtract(const Duration(seconds: 31))
              .millisecondsSinceEpoch,
        },
      }));

      expect(find.byIcon(Icons.error_outline), findsOneWidget);
      expect(find.textContaining('expired'), findsOneWidget);
    });

    testWidgets('shows error when issuedAt is in the future', (tester) async {
      // 35s no futuro: 5s acima da tolerância de 30s, com margem para o
      // tempo do próprio teste (pega mutação que amplie a folga para >= 35s).
      await tester.pumpWidget(buildScreen({
        'challenge': {
          'nonce': 'n',
          'origin': 'x',
          'issuedAt': DateTime.now()
              .add(const Duration(seconds: 35))
              .millisecondsSinceEpoch,
        },
      }));

      expect(find.byIcon(Icons.error_outline), findsOneWidget);
      expect(
          find.text('Invalid QR: issuedAt is in the future.'), findsOneWidget);
      expect(find.text('Approve'), findsNothing);
    });

    testWidgets('accepts issuedAt slightly ahead within clock-skew tolerance',
        (tester) async {
      // 25s no futuro: dentro da tolerância de 30s (pega mutação que reduza
      // a folga para <= 25s), com 5s de margem para o tempo do teste.
      await tester.pumpWidget(buildScreen({
        'challenge': {
          'nonce': 'n',
          'origin': 'x',
          'issuedAt': DateTime.now()
              .add(const Duration(seconds: 25))
              .millisecondsSinceEpoch,
        },
      }));
      await tester.pump();

      expect(find.text('Login request received'), findsOneWidget);
      expect(find.text('Approve'), findsOneWidget);
      expect(find.text('Invalid QR: issuedAt is in the future.'), findsNothing);
    });
  });

  group('challenge UI', () {
    testWidgets('shows site name, Approve and Reject buttons for valid payload',
        (tester) async {
      await tester.pumpWidget(buildScreen(validPayload));

      expect(find.text('Login request received'), findsOneWidget);
      expect(find.text('https://example.com'), findsOneWidget);
      expect(find.text('Approve'), findsOneWidget);
      expect(find.text('Reject'), findsOneWidget);
    });

    testWidgets('shows callbackUrl host instead of origin when callbackUrl is set',
        (tester) async {
      await tester.pumpWidget(buildScreen({
        'challenge': {
          'nonce': 'n',
          'origin': 'other.example',
          'issuedAt': DateTime.now().millisecondsSinceEpoch,
        },
        'callbackUrl': 'https://example.com/auth/verify',
      }));

      expect(find.text('https://example.com'), findsOneWidget);
      expect(find.text('other.example'), findsNothing);
    });

    testWidgets('accepts callbackUrl with an explicit valid port',
        (tester) async {
      await tester.pumpWidget(buildScreen({
        'challenge': {
          'nonce': 'n',
          'origin': 'other.example',
          'issuedAt': DateTime.now().millisecondsSinceEpoch,
        },
        'callbackUrl': 'https://example.com:8443/auth/verify',
      }));

      expect(find.text('Login request received'), findsOneWidget);
      expect(find.text('https://example.com'), findsOneWidget);
      expect(find.byIcon(Icons.error_outline), findsNothing);
      expect(find.text('Approve'), findsOneWidget);
    });

    testWidgets('shows origin when callbackUrl is absent', (tester) async {
      await tester.pumpWidget(buildScreen({
        'challenge': {
          'nonce': 'n',
          'origin': 'example.com',
          'issuedAt': DateTime.now().millisecondsSinceEpoch,
        },
      }));

      expect(find.text('example.com'), findsOneWidget);
      expect(find.text('://'), findsNothing);
      expect(find.text('unknown site'), findsNothing);
    });

    testWidgets('shows unknown site when callbackUrl and origin are absent',
        (tester) async {
      await tester.pumpWidget(buildScreen({
        'challenge': {
          'nonce': 'n',
          'issuedAt': DateTime.now().millisecondsSinceEpoch,
        },
      }));

      expect(find.text('unknown site'), findsOneWidget);
      expect(find.text('://'), findsNothing);
      expect(find.byIcon(Icons.error_outline), findsNothing);
      expect(find.text('Approve'), findsOneWidget);
    });

    testWidgets(
        'shows unknown site instead of throwing when origin is not a String',
        (tester) async {
      await tester.pumpWidget(buildScreen({
        'challenge': {
          'nonce': 'n',
          'origin': 123,
          'issuedAt': DateTime.now().millisecondsSinceEpoch,
        },
      }));

      expect(find.text('unknown site'), findsOneWidget);
      expect(find.text('://'), findsNothing);
      expect(find.byIcon(Icons.error_outline), findsNothing);
      expect(find.text('Approve'), findsOneWidget);
    });

    testWidgets('shows unknown site when origin is empty', (tester) async {
      await tester.pumpWidget(buildScreen({
        'challenge': {
          'nonce': 'n',
          'origin': '',
          'issuedAt': DateTime.now().millisecondsSinceEpoch,
        },
      }));

      expect(find.text('unknown site'), findsOneWidget);
      expect(find.text('://'), findsNothing);
    });

    testWidgets('shows unknown site when origin is whitespace only',
        (tester) async {
      await tester.pumpWidget(buildScreen({
        'challenge': {
          'nonce': 'n',
          'origin': '   ',
          'issuedAt': DateTime.now().millisecondsSinceEpoch,
        },
      }));

      expect(find.text('unknown site'), findsOneWidget);
      expect(find.text('://'), findsNothing);
    });

    testWidgets('trims surrounding whitespace from origin', (tester) async {
      await tester.pumpWidget(buildScreen({
        'challenge': {
          'nonce': 'n',
          'origin': '  example.com  ',
          'issuedAt': DateTime.now().millisecondsSinceEpoch,
        },
      }));

      expect(find.text('example.com'), findsOneWidget);
      expect(find.text('  example.com  '), findsNothing);
    });

    testWidgets('shows invalid-callbackUrl error when callbackUrl is malformed',
        (tester) async {
      await tester.pumpWidget(buildScreen({
        'challenge': {
          'nonce': 'n',
          'origin': 'example.com',
          'issuedAt': DateTime.now().millisecondsSinceEpoch,
        },
        'callbackUrl': 'https://[',
      }));

      expect(find.byIcon(Icons.error_outline), findsOneWidget);
      expect(find.text('Invalid QR: invalid callbackUrl.'), findsOneWidget);
      expect(find.text('Approve'), findsNothing);
    });
  });

  group('approve flow', () {
    testWidgets(
        'signs the challenge, creates the session on-chain and posts an approved response',
        (tester) async {
      await tester.pumpWidget(buildScreen(validPayload));
      await tester.pump(); // resolve LocalStorageService futures (identity pareada)

      await tester.tap(find.text('Approve'));
      // pumpAndSettle resolve os futures de mock (microtasks) e renderiza "done"
      await tester.pumpAndSettle();

      expect(find.text('Response sent!'), findsOneWidget);
      expect(find.text('Done — nothing was sent to the site.'), findsNothing);

      expect(capturedResponses, hasLength(1));
      expect(capturedResponses[0]['approved'], isTrue);
      expect(capturedResponses[0]['nonce'], 'test-nonce-123');
      expect(capturedResponses[0]['signature'], isNotNull);
      expect(capturedResponses[0]['deviceAddress'], isNotNull);
      expect(capturedResponses[0]['sessionSignature'], isNotNull);

      verify(() => mockKeyService.signChallenge(any())).called(1);
      verify(() => mockKeyService.getDeviceAddress()).called(1);
      verify(() => mockKeyService.signHash(any())).called(1);
      verify(() => mockBlockchainService.getIdentityByUsername('alice'))
          .called(1);
      verify(() => mockSessionCreator.createSession(
            identityId: BigInt.one,
            smartAccountAddress: smartAccountAddress,
            sessionHash: any(named: 'sessionHash'),
            devicePubKey: EthereumAddress.fromHex(
                '0x1234567890123456789012345678901234567890'),
            sessionSignatureHex: '0xsessionSig',
          )).called(1);

      // Avança além dos 800ms do Future.delayed para que o timer não fique
      // pendente quando o framework desmontar a árvore de widgets.
      await tester.pump(const Duration(milliseconds: 1000));
    });

    testWidgets(
        'shows the site rejected message when the response POST returns 500',
        (tester) async {
      await withFakeHttpStatus(500, () async {
        await tester.pumpWidget(buildScreen(validPayload, realHttp: true));
        await tester.pump();
        await tester.tap(find.text('Approve'));
        await tester.pumpAndSettle();
      });

      expect(find.byIcon(Icons.error_outline), findsOneWidget);
      expect(find.text('The website rejected the response (HTTP 500).'),
          findsOneWidget);
      expect(find.text('Response sent!'), findsNothing);
    });

    for (final status in [199, 300, 302]) {
      testWidgets('shows the site rejected message for non-2xx HTTP $status',
          (tester) async {
        await withFakeHttpStatus(status, () async {
          await tester.pumpWidget(buildScreen(validPayload, realHttp: true));
          await tester.pump();
          await tester.tap(find.text('Approve'));
          await tester.pumpAndSettle();
        });

        expect(find.byIcon(Icons.error_outline), findsOneWidget);
        expect(find.text('The website rejected the response (HTTP $status).'),
            findsOneWidget);
        expect(find.text('Response sent!'), findsNothing);
      });
    }

    testWidgets('does not follow redirects on the response POST',
        (tester) async {
      final client = _FakeHttpClient(303);
      await HttpOverrides.runZoned(() async {
        await tester.pumpWidget(buildScreen(validPayload, realHttp: true));
        await tester.pump();
        await tester.tap(find.text('Approve'));
        await tester.pumpAndSettle();
      }, createHttpClient: (_) => client);

      expect(client.requests, hasLength(1));
      expect(client.requests.single.followRedirects, isFalse);
      expect(find.text('The website rejected the response (HTTP 303).'),
          findsOneWidget);
      expect(find.text('Response sent!'), findsNothing);
    });

    testWidgets(
        'shows Response sent! when the real response POST returns 200',
        (tester) async {
      await withFakeHttpStatus(200, () async {
        await tester.pumpWidget(buildScreen(validPayload, realHttp: true));
        await tester.pump();
        await tester.tap(find.text('Approve'));
        await tester.pumpAndSettle();
      });

      expect(find.text('Response sent!'), findsOneWidget);
      expect(find.byIcon(Icons.error_outline), findsNothing);
      await tester.pump(const Duration(milliseconds: 1000));
    });

    testWidgets(
        'shows Response sent! when the real response POST returns 299',
        (tester) async {
      await withFakeHttpStatus(299, () async {
        await tester.pumpWidget(buildScreen(validPayload, realHttp: true));
        await tester.pump();
        await tester.tap(find.text('Approve'));
        await tester.pumpAndSettle();
      });

      expect(find.text('Response sent!'), findsOneWidget);
      expect(find.byIcon(Icons.error_outline), findsNothing);
      await tester.pump(const Duration(milliseconds: 1000));
    });

    testWidgets(
        'shows the connection message when posting the response throws',
        (tester) async {
      await tester.pumpWidget(buildScreen(
        validPayload,
        postResponse: (_) async => throw Exception('network down'),
      ));
      await tester.pump();
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(find.byIcon(Icons.error_outline), findsOneWidget);
      expect(
          find.text(
              'Could not send response to the website. Check your connection.'),
          findsOneWidget);
      expect(find.text('Response sent!'), findsNothing);
    });

    testWidgets(
        'creates on-chain session without posting when callbackUrl is absent',
        (tester) async {
      final payloadWithoutCallback = {
        'challenge': {
          'nonce': 'test-nonce-123',
          'origin': 'example.com',
          'issuedAt': DateTime.now().millisecondsSinceEpoch,
        },
      };

      await tester.pumpWidget(buildScreen(payloadWithoutCallback));
      await tester.pump();

      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      // on-chain session foi criada
      verify(() => mockSessionCreator.createSession(
            identityId: any(named: 'identityId'),
            smartAccountAddress: any(named: 'smartAccountAddress'),
            sessionHash: any(named: 'sessionHash'),
            devicePubKey: any(named: 'devicePubKey'),
            sessionSignatureHex: any(named: 'sessionSignatureHex'),
          )).called(1);

      // nenhum POST foi feito (sem callbackUrl)
      expect(capturedResponses, isEmpty);

      // sem POST, a tela não pode afirmar que a resposta foi enviada ao site
      expect(
          find.text('Done — nothing was sent to the site.'), findsOneWidget);
      expect(find.text('Response sent!'), findsNothing);

      await tester.pump(const Duration(milliseconds: 1000));
    });

    testWidgets(
        'shows an error and never posts if the device is not paired with any identity',
        (tester) async {
      when(() => mockLocalStorageService.getPairedUsername())
          .thenAnswer((_) async => null);

      await tester.pumpWidget(buildScreen(validPayload));
      await tester.pump();

      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(find.byIcon(Icons.error_outline), findsOneWidget);
      expect(capturedResponses, isEmpty);
      verifyNever(() => mockSessionCreator.createSession(
            identityId: any(named: 'identityId'),
            smartAccountAddress: any(named: 'smartAccountAddress'),
            sessionHash: any(named: 'sessionHash'),
            devicePubKey: any(named: 'devicePubKey'),
            sessionSignatureHex: any(named: 'sessionSignatureHex'),
          ));
    });

    testWidgets(
        'shows an error and never posts if the identity cannot be resolved on-chain',
        (tester) async {
      when(() => mockBlockchainService.getIdentityByUsername('alice'))
          .thenAnswer((_) async => null);

      await tester.pumpWidget(buildScreen(validPayload));
      await tester.pump();

      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(find.byIcon(Icons.error_outline), findsOneWidget);
      expect(capturedResponses, isEmpty);
      verifyNever(() => mockSessionCreator.createSession(
            identityId: any(named: 'identityId'),
            smartAccountAddress: any(named: 'smartAccountAddress'),
            sessionHash: any(named: 'sessionHash'),
            devicePubKey: any(named: 'devicePubKey'),
            sessionSignatureHex: any(named: 'sessionSignatureHex'),
          ));
    });

    testWidgets(
        'shows an error and never notifies the website if on-chain session creation fails',
        (tester) async {
      when(() => mockSessionCreator.createSession(
            identityId: any(named: 'identityId'),
            smartAccountAddress: any(named: 'smartAccountAddress'),
            sessionHash: any(named: 'sessionHash'),
            devicePubKey: any(named: 'devicePubKey'),
            sessionSignatureHex: any(named: 'sessionSignatureHex'),
          )).thenThrow(Exception('insufficient funds for gas'));

      await tester.pumpWidget(buildScreen(validPayload));
      await tester.pump();

      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(find.byIcon(Icons.error_outline), findsOneWidget);
      expect(find.textContaining('enough ETH'), findsOneWidget);
      expect(capturedResponses, isEmpty);
    });
  });

  group('reject flow', () {
    testWidgets('posts a rejection without signing', (tester) async {
      await tester.pumpWidget(buildScreen(validPayload));

      await tester.tap(find.text('Reject'));
      await tester.pumpAndSettle();

      expect(capturedResponses, hasLength(1));
      expect(capturedResponses[0]['approved'], isFalse);
      expect(capturedResponses[0]['nonce'], 'test-nonce-123');
      expect(find.text('Response sent!'), findsOneWidget);

      verifyNever(() => mockKeyService.signChallenge(any()));
      verifyNever(() => mockKeyService.signHash(any()));

      // Flush do timer de 800ms
      await tester.pump(const Duration(milliseconds: 1000));
    });

    testWidgets(
        'shows an error instead of Response sent! when the reject POST throws',
        (tester) async {
      await tester.pumpWidget(buildScreen(
        validPayload,
        postResponse: (_) async => throw Exception('network down'),
      ));

      await tester.tap(find.text('Reject'));
      await tester.pumpAndSettle();

      expect(find.byIcon(Icons.error_outline), findsOneWidget);
      expect(
          find.text('Could not tell the website that the login was rejected.'),
          findsOneWidget);
      expect(find.text('Response sent!'), findsNothing);
    });

    testWidgets(
        'shows an error instead of Response sent! when the reject POST returns 500',
        (tester) async {
      await withFakeHttpStatus(500, () async {
        await tester.pumpWidget(buildScreen(validPayload, realHttp: true));
        await tester.tap(find.text('Reject'));
        await tester.pumpAndSettle();
      });

      expect(find.byIcon(Icons.error_outline), findsOneWidget);
      expect(
          find.text('Could not tell the website that the login was rejected.'),
          findsOneWidget);
      expect(find.text('Response sent!'), findsNothing);
    });

    testWidgets(
        'shows Response sent! when the real reject POST returns 200',
        (tester) async {
      await withFakeHttpStatus(200, () async {
        await tester.pumpWidget(buildScreen(validPayload, realHttp: true));
        await tester.tap(find.text('Reject'));
        await tester.pumpAndSettle();
      });

      expect(find.text('Response sent!'), findsOneWidget);
      expect(find.byIcon(Icons.error_outline), findsNothing);
      await tester.pump(const Duration(milliseconds: 1000));
    });

    testWidgets(
        'shows the local-only done message when rejecting without callbackUrl',
        (tester) async {
      final payloadWithoutCallback = {
        'challenge': {
          'nonce': 'test-nonce-123',
          'origin': 'example.com',
          'issuedAt': DateTime.now().millisecondsSinceEpoch,
        },
      };

      await tester.pumpWidget(buildScreen(payloadWithoutCallback));
      await tester.pump();

      await tester.tap(find.text('Reject'));
      await tester.pumpAndSettle();

      expect(capturedResponses, isEmpty);
      expect(
          find.text('Done — nothing was sent to the site.'), findsOneWidget);
      expect(find.text('Response sent!'), findsNothing);

      verifyNever(() => mockKeyService.signChallenge(any()));
      verifyNever(() => mockKeyService.signHash(any()));

      // Flush do timer de 800ms
      await tester.pump(const Duration(milliseconds: 1000));
    });

    testWidgets('prevents a second response after the first was sent', (tester) async {
      await tester.pumpWidget(buildScreen(validPayload));

      // tap(Approve) executa _approve() de forma síncrona até o primeiro await,
      // setando _responded = true antes de qualquer pump.
      await tester.tap(find.text('Approve'));
      // tap(Reject) chega enquanto o challenge ainda está na tela (sem pump).
      // _reject() vê _responded == true e retorna sem postar nada.
      await tester.tap(find.text('Reject'));

      await tester.pumpAndSettle();
      await tester.pump(const Duration(milliseconds: 1000)); // flush timer

      expect(capturedResponses, hasLength(1));
    });
  });
}
