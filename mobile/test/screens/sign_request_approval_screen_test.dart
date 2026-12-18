import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:mocktail/mocktail.dart';
import 'package:web3dart/crypto.dart';
import 'package:web3dart/web3dart.dart' show EthereumAddress;

import 'package:truthid_mobile/screens/sign_request_approval_screen.dart';
import 'package:truthid_mobile/services/blockchain_service.dart';
import 'package:truthid_mobile/services/bundler_config_service.dart';
import 'package:truthid_mobile/services/ecies_service.dart';
import 'package:truthid_mobile/services/ipfs_pin_client.dart';
import 'package:truthid_mobile/services/local_storage_service.dart';
import 'package:truthid_mobile/services/pinning_provider_service.dart';
import 'package:truthid_mobile/services/remote_signer_lan_server.dart';
import 'package:truthid_mobile/services/result_delivery_channel.dart';
import 'package:truthid_mobile/services/session_creator.dart';

import '../utils/l10n_test_app.dart';

class MockBlockchainService extends Mock implements BlockchainService {}

class MockLocalStorageService extends Mock implements LocalStorageService {}

class MockBundlerConfigService extends Mock implements BundlerConfigService {}

class MockEciesService extends Mock implements EciesService {}

class MockRemoteSignerLanServer extends Mock
    implements RemoteSignerLanServer {}

class MockSessionCreator extends Mock implements SessionCreator {}

class MockIpfsPinClient extends Mock implements IpfsPinClient {}

class MockPinningProviderService extends Mock
    implements PinningProviderService {}

class MockResultDeliveryChannel extends Mock
    implements ResultDeliveryChannel {}

// keccak256("transfer(address,uint256)")[0:4] — mesma técnica que a tela usa
// pra verificar o seletor declarado contra o callData recebido.
final _transferSelector = bytesToHex(
  keccak256(Uint8List.fromList('transfer(address,uint256)'.codeUnits))
      .sublist(0, 4),
  include0x: true,
);

void main() {
  late MockBlockchainService mockBlockchain;
  late MockLocalStorageService mockStorage;
  late MockBundlerConfigService mockBundlerConfig;
  late MockEciesService mockEcies;
  late MockRemoteSignerLanServer mockLanServer;
  late MockSessionCreator mockSessionCreator;
  late MockIpfsPinClient mockIpfsPinClient;
  late MockPinningProviderService mockPinningProviderService;

  final farFuture = DateTime.now().add(const Duration(minutes: 3));
  final validEphemeralPubKey = '0x02${'ab' * 32}';
  final smartAccountAddress = EthereumAddress.fromHex(
      '0xabababababababababababababababababababab');
  final destAddress = EthereumAddress.fromHex(
      '0xcccccccccccccccccccccccccccccccccccccccc');

  Map<String, dynamic> validPayload({
    String sessionId = 'session-abc',
    String? ephemeralPubKey,
    DateTime? expiresAt,
    int v = 1,
    String appName = 'Practice Valuation',
    String? dest,
    String? value = '1000',
    String? callData,
    String? functionSignature = 'transfer(address,uint256)',
  }) =>
      {
        'action': 'truthid-sign-request',
        'v': v,
        'sessionId': sessionId,
        'ephemeralPubKey': ephemeralPubKey ?? validEphemeralPubKey,
        'expiresAt': (expiresAt ?? farFuture).millisecondsSinceEpoch,
        'appName': appName,
        'dest': dest ?? destAddress.hexEip55,
        'value': value,
        'callData': callData ?? '$_transferSelector${'ab' * 64}',
        'functionSignature': functionSignature,
      };

  setUpAll(() {
    registerFallbackValue(Uint8List(0));
    registerFallbackValue(smartAccountAddress);
    registerFallbackValue(destAddress);
    registerFallbackValue(BigInt.zero);
    registerFallbackValue(DateTime.now());
    registerFallbackValue(<PinningProvider>[]);
    registerFallbackValue(<String, dynamic>{});
  });

  setUp(() {
    mockBlockchain = MockBlockchainService();
    mockStorage = MockLocalStorageService();
    mockBundlerConfig = MockBundlerConfigService();
    mockEcies = MockEciesService();
    mockLanServer = MockRemoteSignerLanServer();
    mockSessionCreator = MockSessionCreator();
    mockIpfsPinClient = MockIpfsPinClient();
    mockPinningProviderService = MockPinningProviderService();

    when(() => mockStorage.getPairedIdentityId())
        .thenAnswer((_) async => '1');
    when(() => mockStorage.getPairedUsername())
        .thenAnswer((_) async => 'alice');
    when(() => mockBlockchain.getIdentityByUsername('alice')).thenAnswer(
      (_) async =>
          IdentityInfo(id: BigInt.one, controller: smartAccountAddress),
    );
    when(() => mockEcies.encrypt(any(), any()))
        .thenAnswer((_) async => Uint8List.fromList([1, 2, 3]));
    // Sem provider Kubo configurado por padrão — mimetiza o early-return
    // silencioso do IpfsPinClient.publishDeadDrop real; testes específicos
    // do grupo "Dead-drop" sobrescrevem o stub.
    when(() => mockPinningProviderService.load()).thenAnswer((_) async => []);
    when(() => mockIpfsPinClient.publishDeadDrop(any(), any(), any()))
        .thenAnswer((_) async => null);
  });

  Widget buildScreen(Map<String, dynamic> payload) {
    return wrapForTest(
      SignRequestApprovalScreen(
        payload: payload,
        sessionCreator: mockSessionCreator,
        blockchainService: mockBlockchain,
        localStorageService: mockStorage,
        bundlerConfigService: mockBundlerConfig,
        eciesService: mockEcies,
        lanServer: mockLanServer,
        ipfsPinClient: mockIpfsPinClient,
        pinningProviderService: mockPinningProviderService,
      ),
    );
  }

  group('validação do schema v1 do QR', () {
    testWidgets('sessionId com tipo errado mostra erro de ausente',
        (tester) async {
      final payload = validPayload()..['sessionId'] = 123;
      await tester.pumpWidget(buildScreen(payload));
      await tester.pumpAndSettle();
      expect(find.text('Invalid QR: missing sessionId.'), findsOneWidget);
    });

    testWidgets('ephemeralPubKey com tipo errado mostra erro de ausente',
        (tester) async {
      final payload = validPayload()..['ephemeralPubKey'] = 123;
      await tester.pumpWidget(buildScreen(payload));
      await tester.pumpAndSettle();
      expect(
        find.text('Invalid QR: missing ephemeralPubKey.'),
        findsOneWidget,
      );
    });

    testWidgets('appName com tipo errado mostra erro de ausente',
        (tester) async {
      final payload = validPayload()..['appName'] = 123;
      await tester.pumpWidget(buildScreen(payload));
      await tester.pumpAndSettle();
      expect(find.text('Invalid QR: missing appName.'), findsOneWidget);
    });

    testWidgets('dest com tipo errado mostra erro de ausente',
        (tester) async {
      final payload = validPayload()..['dest'] = 123;
      await tester.pumpWidget(buildScreen(payload));
      await tester.pumpAndSettle();
      expect(find.text('Invalid QR: missing dest.'), findsOneWidget);
    });

    testWidgets('callData com tipo errado mostra erro de ausente',
        (tester) async {
      final payload = validPayload()..['callData'] = 123;
      await tester.pumpWidget(buildScreen(payload));
      await tester.pumpAndSettle();
      expect(find.text('Invalid QR: missing callData.'), findsOneWidget);
    });

    testWidgets('functionSignature com tipo errado mostra erro de ausente',
        (tester) async {
      final payload = validPayload()..['functionSignature'] = 123;
      await tester.pumpWidget(buildScreen(payload));
      await tester.pumpAndSettle();
      expect(
        find.text('Invalid QR: missing functionSignature.'),
        findsOneWidget,
      );
    });

    testWidgets('value com tipo errado cai no default 0 sem derrubar',
        (tester) async {
      final payload = validPayload()..['value'] = 123;
      await tester.pumpWidget(buildScreen(payload));
      await tester.pumpAndSettle();
      expect(
        find.text('Practice Valuation wants to execute a transaction'),
        findsOneWidget,
      );
      expect(find.text('0'), findsOneWidget);
    });

    testWidgets('transport com tipo errado cai no default qr sem derrubar',
        (tester) async {
      final payload = validPayload()..['transport'] = 123;
      await tester.pumpWidget(buildScreen(payload));
      await tester.pumpAndSettle();
      expect(
        find.text('Practice Valuation wants to execute a transaction'),
        findsOneWidget,
      );
    });

    testWidgets('payload sem sessionId mostra erro', (tester) async {
      await tester.pumpWidget(buildScreen(validPayload(sessionId: '')));
      await tester.pumpAndSettle();
      expect(find.textContaining('Invalid QR'), findsOneWidget);
    });

    testWidgets('schema version desconhecida mostra erro', (tester) async {
      await tester.pumpWidget(buildScreen(validPayload(v: 2)));
      await tester.pumpAndSettle();
      expect(find.textContaining('Invalid QR'), findsOneWidget);
    });

    testWidgets('QR expirado mostra erro', (tester) async {
      await tester.pumpWidget(buildScreen(
        validPayload(
            expiresAt: DateTime.now().subtract(const Duration(minutes: 1))),
      ));
      await tester.pumpAndSettle();
      expect(find.textContaining('expired'), findsOneWidget);
    });

    testWidgets('expiresAt ausente mostra erro de ausente', (tester) async {
      final payload = validPayload()..remove('expiresAt');
      await tester.pumpWidget(buildScreen(payload));
      await tester.pumpAndSettle();
      expect(find.text('Invalid QR: missing expiresAt.'), findsOneWidget);
    });

    testWidgets('expiresAt null mostra erro de ausente', (tester) async {
      final payload = validPayload()..['expiresAt'] = null;
      await tester.pumpWidget(buildScreen(payload));
      await tester.pumpAndSettle();
      expect(find.text('Invalid QR: missing expiresAt.'), findsOneWidget);
    });

    testWidgets('expiresAt com tipo errado mostra erro de inválido',
        (tester) async {
      final payload = validPayload()..['expiresAt'] = '123';
      await tester.pumpWidget(buildScreen(payload));
      await tester.pumpAndSettle();
      expect(find.text('Invalid QR: invalid expiresAt.'), findsOneWidget);
    });

    testWidgets('expiresAt com double mostra erro de inválido', (tester) async {
      final payload = validPayload()..['expiresAt'] = 1.5;
      await tester.pumpWidget(buildScreen(payload));
      await tester.pumpAndSettle();
      expect(find.text('Invalid QR: invalid expiresAt.'), findsOneWidget);
    });

    testWidgets('expiresAt acima do máximo representável mostra erro',
        (tester) async {
      final payload = validPayload()..['expiresAt'] = 8640000000000001;
      await tester.pumpWidget(buildScreen(payload));
      await tester.pumpAndSettle();
      expect(find.text('Invalid QR: invalid expiresAt.'), findsOneWidget);
    });

    testWidgets('expiresAt abaixo do mínimo representável mostra erro',
        (tester) async {
      final payload = validPayload()..['expiresAt'] = -8640000000000001;
      await tester.pumpWidget(buildScreen(payload));
      await tester.pumpAndSettle();
      expect(find.text('Invalid QR: invalid expiresAt.'), findsOneWidget);
    });

    testWidgets('dest ausente mostra erro', (tester) async {
      await tester.pumpWidget(buildScreen(validPayload(dest: '')));
      await tester.pumpAndSettle();
      expect(find.textContaining('Invalid QR'), findsOneWidget);
    });

    testWidgets('callData ausente mostra erro', (tester) async {
      await tester.pumpWidget(buildScreen(validPayload(callData: '')));
      await tester.pumpAndSettle();
      expect(find.textContaining('Invalid QR'), findsOneWidget);
    });

    testWidgets('functionSignature ausente mostra erro', (tester) async {
      await tester
          .pumpWidget(buildScreen(validPayload(functionSignature: '')));
      await tester.pumpAndSettle();
      expect(find.textContaining('Invalid QR'), findsOneWidget);
    });
  });

  group('resolução da smart account', () {
    testWidgets('não pareado mostra erro, nunca chama BlockchainService',
        (tester) async {
      when(() => mockStorage.getPairedIdentityId())
          .thenAnswer((_) async => null);
      when(() => mockStorage.getPairedUsername())
          .thenAnswer((_) async => null);

      await tester.pumpWidget(buildScreen(validPayload()));
      await tester.pumpAndSettle();

      expect(find.textContaining("isn't paired"), findsOneWidget);
      verifyNever(() => mockBlockchain.getIdentityByUsername(any()));
    });

    testWidgets('pareado mostra a tela pendente com os dados da requisição',
        (tester) async {
      await tester.pumpWidget(buildScreen(validPayload()));
      await tester.pumpAndSettle();

      expect(
        find.text('Practice Valuation wants to execute a transaction'),
        findsOneWidget,
      );
      expect(find.textContaining('Function (verified)'), findsOneWidget);
    });

    testWidgets('functionSignature que não bate o seletor mostra unverified',
        (tester) async {
      await tester.pumpWidget(buildScreen(
        validPayload(functionSignature: 'approve(address,uint256)'),
      ));
      await tester.pumpAndSettle();

      expect(find.textContaining('Function (unverified)'), findsOneWidget);
    });
  });

  group('Approve', () {
    testWidgets(
        'executa a UserOp, entrega o resultado e mostra "Sent" com o userOpHash',
        (tester) async {
      when(() => mockSessionCreator.executeArbitraryCall(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            dest: any(named: 'dest'),
            value: any(named: 'value'),
            innerCallData: any(named: 'innerCallData'),
          )).thenAnswer((_) async => const SessionCreationResult(
            userOpHash: '0xUserOpHashXYZ',
            transactionHash: '0xTxHash',
          ));
      when(() => mockLanServer.serveOnce(
            encryptedBlob: any(named: 'encryptedBlob'),
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => true);

      await tester.pumpWidget(buildScreen(validPayload()));
      await tester.pumpAndSettle();

      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      verify(() => mockSessionCreator.executeArbitraryCall(
            smartAccountAddress: smartAccountAddress,
            dest: destAddress,
            value: BigInt.from(1000),
            innerCallData: hexToBytes('$_transferSelector${'ab' * 64}'),
          )).called(1);
      verify(() => mockEcies.encrypt(any(), validEphemeralPubKey)).called(1);
      expect(find.text('Sent'), findsOneWidget);
      expect(find.textContaining('0xUserOpHashXYZ'), findsOneWidget);
    });

    testWidgets(
        'duplo toque em Approve executa a UserOp só uma vez (M5, achado do '
        '/code-review high: setState não remove o botão sincronamente, '
        'então um 2º toque antes do 1º frame renderizar chamava _approve() '
        'de novo)', (tester) async {
      when(() => mockSessionCreator.executeArbitraryCall(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            dest: any(named: 'dest'),
            value: any(named: 'value'),
            innerCallData: any(named: 'innerCallData'),
          )).thenAnswer((_) async => const SessionCreationResult(
            userOpHash: '0xUserOpHashXYZ',
            transactionHash: '0xTxHash',
          ));
      when(() => mockLanServer.serveOnce(
            encryptedBlob: any(named: 'encryptedBlob'),
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => true);

      await tester.pumpWidget(buildScreen(validPayload()));
      await tester.pumpAndSettle();

      // Dois taps em sequência, sem pump() entre eles — simula os dois
      // toques chegando antes do primeiro frame refletir a mudança de
      // status (que removeria o botão).
      await tester.tap(find.text('Approve'));
      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      verify(() => mockSessionCreator.executeArbitraryCall(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            dest: any(named: 'dest'),
            value: any(named: 'value'),
            innerCallData: any(named: 'innerCallData'),
          )).called(1);
    });

    testWidgets(
        'falha na execução ainda assim entrega {status: failed} e mostra em "Sent"',
        (tester) async {
      when(() => mockSessionCreator.executeArbitraryCall(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            dest: any(named: 'dest'),
            value: any(named: 'value'),
            innerCallData: any(named: 'innerCallData'),
          )).thenThrow(Exception('bundler rejected the UserOperation'));
      when(() => mockLanServer.serveOnce(
            encryptedBlob: any(named: 'encryptedBlob'),
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => true);

      await tester.pumpWidget(buildScreen(validPayload()));
      await tester.pumpAndSettle();

      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(find.text('Sent'), findsOneWidget);
      expect(find.textContaining('Transaction failed'), findsOneWidget);
    });

    testWidgets('timeout: ninguém conectou, mostra "Nothing arrived"',
        (tester) async {
      when(() => mockSessionCreator.executeArbitraryCall(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            dest: any(named: 'dest'),
            value: any(named: 'value'),
            innerCallData: any(named: 'innerCallData'),
          )).thenAnswer((_) async => const SessionCreationResult(
            userOpHash: '0xUserOpHashXYZ',
          ));
      when(() => mockLanServer.serveOnce(
            encryptedBlob: any(named: 'encryptedBlob'),
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => false);

      await tester.pumpWidget(buildScreen(validPayload()));
      await tester.pumpAndSettle();

      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(find.text('Nothing arrived'), findsOneWidget);
    });
  });

  group('Dead-drop (IPFS/IPNS)', () {
    testWidgets(
        'com provider Kubo configurado, publica em paralelo com o LAN e '
        'mostra "Dead-drop backup published"', (tester) async {
      final providers = [
        const PinningProvider(
          name: 'local-kubo',
          kind: 'kubo',
          endpointUrl: 'http://127.0.0.1:5001',
        ),
      ];
      when(() => mockPinningProviderService.load())
          .thenAnswer((_) async => providers);
      when(() => mockIpfsPinClient.publishDeadDrop(any(), any(), any()))
          .thenAnswer((_) async => 'k51abc');
      when(() => mockSessionCreator.executeArbitraryCall(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            dest: any(named: 'dest'),
            value: any(named: 'value'),
            innerCallData: any(named: 'innerCallData'),
          )).thenAnswer((_) async => const SessionCreationResult(
            userOpHash: '0xUserOpHashXYZ',
            transactionHash: '0xTxHash',
          ));
      when(() => mockLanServer.serveOnce(
            encryptedBlob: any(named: 'encryptedBlob'),
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => true);

      await tester.pumpWidget(buildScreen(validPayload()));
      await tester.pumpAndSettle();

      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      verify(() =>
              mockIpfsPinClient.publishDeadDrop('session-abc', any(), providers))
          .called(1);
      expect(find.text('Dead-drop backup published (IPFS/IPNS).'),
          findsOneWidget);
    });

    testWidgets(
        'erro no dead-drop não impede o envio via LAN, mostra "unavailable"',
        (tester) async {
      when(() => mockPinningProviderService.load())
          .thenThrow(Exception('boom'));
      when(() => mockSessionCreator.executeArbitraryCall(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            dest: any(named: 'dest'),
            value: any(named: 'value'),
            innerCallData: any(named: 'innerCallData'),
          )).thenAnswer((_) async => const SessionCreationResult(
            userOpHash: '0xUserOpHashXYZ',
            transactionHash: '0xTxHash',
          ));
      when(() => mockLanServer.serveOnce(
            encryptedBlob: any(named: 'encryptedBlob'),
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => true);

      await tester.pumpWidget(buildScreen(validPayload()));
      await tester.pumpAndSettle();

      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      expect(find.text('Sent'), findsOneWidget);
      expect(find.text('Dead-drop backup unavailable this time.'),
          findsOneWidget);
    });
  });

  group('Reject', () {
    testWidgets('nunca chama executeArbitraryCall, serve {status: rejected}',
        (tester) async {
      when(() => mockLanServer.serveOnce(
            encryptedBlob: any(named: 'encryptedBlob'),
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer((_) async => true);

      await tester.pumpWidget(buildScreen(validPayload()));
      await tester.pumpAndSettle();

      // A tela pendente tem mais conteúdo que a de sign-message (3 InfoRow +
      // callData cru), então o Reject pode ficar fora do viewport de teste
      // (800x600) sem rolar até ele primeiro.
      await tester.ensureVisible(find.text('Reject'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Reject'));
      await tester.pumpAndSettle();

      verifyNever(() => mockSessionCreator.executeArbitraryCall(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            dest: any(named: 'dest'),
            value: any(named: 'value'),
            innerCallData: any(named: 'innerCallData'),
          ));
      verify(() => mockEcies.encrypt(any(), validEphemeralPubKey)).called(1);
      expect(find.text('Sent'), findsOneWidget);
      expect(find.textContaining('You rejected this request'),
          findsOneWidget);
    });
  });

  group('transport: deeplink', () {
    Map<String, dynamic> deepLinkPayload({
      String sessionId = 'session-dl',
      String? callback = 'someapp://truthid-result',
      DateTime? expiresAt,
      String appName = 'Practice Valuation',
      String? dest,
      String? value = '1000',
      String? callData,
      String? functionSignature = 'transfer(address,uint256)',
    }) =>
        {
          'action': 'truthid-sign-request',
          'transport': 'deeplink',
          'v': 1,
          'sessionId': sessionId,
          'expiresAt': (expiresAt ?? farFuture).millisecondsSinceEpoch,
          'appName': appName,
          'dest': dest ?? destAddress.hexEip55,
          'value': value,
          'callData': callData ?? '$_transferSelector${'ab' * 64}',
          'functionSignature': functionSignature,
          'callback': ?callback,
        };

    Widget buildDeepLinkScreen(
      Map<String, dynamic> payload, {
      MockResultDeliveryChannel? deliveryChannel,
    }) {
      return wrapForTest(
        SignRequestApprovalScreen(
          payload: payload,
          sessionCreator: mockSessionCreator,
          blockchainService: mockBlockchain,
          localStorageService: mockStorage,
          bundlerConfigService: mockBundlerConfig,
          eciesService: mockEcies,
          lanServer: mockLanServer,
          ipfsPinClient: mockIpfsPinClient,
          pinningProviderService: mockPinningProviderService,
          deliveryChannel: deliveryChannel,
        ),
      );
    }

    testWidgets('callback com tipo errado mostra erro', (tester) async {
      final payload = deepLinkPayload()..['callback'] = 123;
      await tester.pumpWidget(buildDeepLinkScreen(payload));
      await tester.pumpAndSettle();
      expect(
        find.text('Invalid request: missing or malformed callback.'),
        findsOneWidget,
      );
    });

    testWidgets('payload sem callback mostra erro (não exige ephemeralPubKey)',
        (tester) async {
      await tester.pumpWidget(buildDeepLinkScreen(
        deepLinkPayload(callback: null),
      ));
      await tester.pumpAndSettle();
      expect(find.textContaining('Invalid request'), findsOneWidget);
    });

    testWidgets(
        'Approve usa o deliveryChannel injetado em vez de ECIES/LAN, mostra "Sent"',
        (tester) async {
      final mockDelivery = MockResultDeliveryChannel();
      when(() => mockSessionCreator.executeArbitraryCall(
            smartAccountAddress: any(named: 'smartAccountAddress'),
            dest: any(named: 'dest'),
            value: any(named: 'value'),
            innerCallData: any(named: 'innerCallData'),
          )).thenAnswer((_) async => const SessionCreationResult(
            userOpHash: '0xUserOpHashXYZ',
            transactionHash: '0xTxHash',
          ));
      when(() => mockDelivery.deliver(
            result: any(named: 'result'),
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          )).thenAnswer(
        (_) async => const DeliveryResult(outcome: DeliveryOutcome.sent),
      );

      await tester.pumpWidget(buildDeepLinkScreen(
        deepLinkPayload(),
        deliveryChannel: mockDelivery,
      ));
      await tester.pumpAndSettle();

      await tester.tap(find.text('Approve'));
      await tester.pumpAndSettle();

      verify(() => mockDelivery.deliver(
            result: {
              'status': 'executed',
              'userOpHash': '0xUserOpHashXYZ',
              'transactionHash': '0xTxHash',
            },
            sessionId: 'session-dl',
            expiresAt: any(named: 'expiresAt'),
          )).called(1);
      verifyNever(() => mockEcies.encrypt(any(), any()));
      verifyNever(() => mockLanServer.serveOnce(
            encryptedBlob: any(named: 'encryptedBlob'),
            sessionId: any(named: 'sessionId'),
            expiresAt: any(named: 'expiresAt'),
          ));
      expect(find.text('Sent'), findsOneWidget);
    });
  });
}
