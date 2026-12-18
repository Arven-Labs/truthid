import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:web3dart/crypto.dart';
import 'package:web3dart/web3dart.dart' show EthereumAddress;

import 'package:flutter/material.dart';

import '../l10n/l10n_extensions.dart';
import '../services/blockchain_service.dart';
import '../services/bundler_config_service.dart';
import '../services/device_key_service.dart';
import '../services/local_storage_service.dart';
import '../services/pimlico_bundler_client.dart';
import '../services/session_creator.dart';
import '../theme.dart';
import '../utils/session_domain_hash.dart';
import '../widgets/info_row.dart';

// Estados possíveis da tela — do início ao fim do fluxo de login
enum _Status {
  challenge, // challenge lido do QR — mostrando UI de aprovar/recusar
  submitting, // aprovado — criando a sessão on-chain via UserOperation
  done, // sessão criada e fluxo concluído (site notificado só com callbackUrl)
  error, // algo deu errado
}

// O site respondeu fora de 2xx ao POST da resposta: o erro não é de conexão,
// então a tela mostra o status recebido em vez de mandar conferir a rede.
class _PostResponseHttpException implements Exception {
  final int statusCode;
  const _PostResponseHttpException(this.statusCode);
}

class ApprovalScreen extends StatefulWidget {
  // payload vindo do QR: { action, challenge: {...}, callbackUrl }
  // O challenge já vem completo no QR — não precisamos de nenhuma rede pra
  // recebê-lo. Só a resposta assinada precisa viajar, direto pro callbackUrl
  // do próprio site (sem nenhum servidor do TruthID no meio).
  final Map<String, dynamic> payload;

  // Injetáveis para testes — em produção usa os defaults.
  final DeviceKeyService? keyService;
  final BlockchainService? blockchainService;
  final SessionCreator? sessionCreator;
  final LocalStorageService? localStorageService;
  final BundlerConfigService? bundlerConfigService;
  final Future<void> Function(Map<String, dynamic>)? postResponse;

  const ApprovalScreen({
    super.key,
    required this.payload,
    this.keyService,
    this.blockchainService,
    this.sessionCreator,
    this.localStorageService,
    this.bundlerConfigService,
    this.postResponse,
  });

  @override
  State<ApprovalScreen> createState() => _ApprovalScreenState();
}

class _ApprovalScreenState extends State<ApprovalScreen> {
  // Mesmo default de `ttlMs` usado por `verifyAuthResponse` no SDK
  // (`sdk/typescript/src/client.ts`, `sdk/python/truthid/client.py`). O
  // challenge não carrega seu próprio `expiresAt` (diferente dos outros 4
  // fluxos de aprovação) — só `issuedAt` — porque quem decide o TTL de
  // verdade é o backend do site na hora de verificar. Aplicamos o mesmo
  // default aqui como defesa em profundidade: sem isso, um QR de login
  // vazado podia ser aprovado a qualquer momento sem nenhum aviso local.
  static const _challengeTtl = Duration(seconds: 30);

  // `DateTime.fromMillisecondsSinceEpoch` lança RangeError fora da faixa
  // representável (P121); o `issuedAt` vem do QR, então tratamos como
  // challenge malformado em vez de derrubar a tela.
  static DateTime? _issuedAtFromMillis(int ms) {
    try {
      return DateTime.fromMillisecondsSinceEpoch(ms);
    } on ArgumentError {
      return null;
    }
  }

  late _Status _status;
  String _statusMsg = '';
  Map<String, dynamic>? _challenge;
  String? _callbackUrl;
  DateTime? _issuedAt;
  bool _responded = false; // impede enviar duas respostas
  String? _identityId;
  String? _username;

  late final DeviceKeyService _keyService;
  late final BlockchainService _blockchainService;
  SessionCreator? _sessionCreator;
  late final LocalStorageService _localStorageService;
  late final BundlerConfigService _bundlerConfigService;

  // `_validatePayload` usa `context.l10n`, que depende de um InheritedWidget
  // só disponível a partir de `didChangeDependencies()` — chamá-lo direto em
  // `initState()` derruba um assert do framework (dependOnInheritedElement
  // antes de initState() completar). Por isso a validação roda em
  // `didChangeDependencies()`, guardada por `_initialized` pra rodar só uma
  // vez (senão repetiria a cada mudança de dependência herdada).
  bool _initialized = false;

  @override
  void initState() {
    super.initState();
    _keyService = widget.keyService ?? DeviceKeyService();
    _blockchainService = widget.blockchainService ?? BlockchainService();
    _localStorageService = widget.localStorageService ?? LocalStorageService();
    _bundlerConfigService =
        widget.bundlerConfigService ?? BundlerConfigService();
    // Se o SessionCreator foi injetado (mock/teste), usa ele direto.
    // Caso contrario, constroi sob demanda em _approve() lendo a config
    // do bundler do secure storage (debito #27).
    _sessionCreator = widget.sessionCreator;
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_initialized) return;
    _initialized = true;

    // O payload vem do QR ou de deep link (não confiável): checar o tipo
    // antes do cast — `as` num valor do tipo errado lança TypeError e
    // derruba a tela em vez de mostrar erro (P121: deep link truthid://auth
    // entrega os queryParameters como String).
    final callbackUrlRaw = widget.payload['callbackUrl'];
    final challengeRaw = widget.payload['challenge'];

    // https obrigatório: o mobile vai discar essa URL diretamente, então
    // ela precisa ser confiável — sem isso, um QR malicioso poderia apontar
    // pra um endpoint que intercepta a resposta assinada em texto claro.
    if (challengeRaw == null) {
      _status = _Status.error;
      _statusMsg = context.l10n.approvalScreenErrorMissingChallenge;
      return;
    }
    if (challengeRaw is! Map<String, dynamic>) {
      _status = _Status.error;
      _statusMsg = context.l10n.approvalScreenErrorMalformedChallenge;
      return;
    }
    final challenge = challengeRaw;
    if (challenge['nonce'] is! String) {
      _status = _Status.error;
      _statusMsg = context.l10n.approvalScreenErrorMalformedChallenge;
      return;
    }
    if (callbackUrlRaw != null && callbackUrlRaw is! String) {
      _status = _Status.error;
      _statusMsg = context.l10n.approvalScreenErrorInvalidCallbackUrl;
      return;
    }
    final callbackUrl = callbackUrlRaw as String?;
    if (callbackUrl != null) {
      // https obrigatório, parseável, sem espaço em branco cru e com host não
      // vazio e porta em faixa válida: `Uri.tryParse` devolve Uri com host
      // vazio para 'https://' e 'https:///path' (a tela mostrava só
      // "https://" e o POST falhava depois de createSession), null para
      // 'https://[', aceita porta fora de 1..65535 (o postUrl lança
      // InvalidArgumentError depois de createSession) e percent-encoda
      // espaço no host / remove tab e newline. `.port` é lazy e lança
      // FormatException para número maior que int64 — capturado como inválido
      // em vez de derrubar didChangeDependencies (P121).
      bool validCallbackUrl;
      try {
        final callbackUri = Uri.tryParse(callbackUrl);
        validCallbackUrl = callbackUrl.startsWith('https://') &&
            callbackUri != null &&
            callbackUri.host.isNotEmpty &&
            (!callbackUri.hasPort ||
                (callbackUri.port >= 1 && callbackUri.port <= 65535)) &&
            !RegExp(r'\s').hasMatch(callbackUrl);
      } on FormatException {
        validCallbackUrl = false;
      }
      if (!validCallbackUrl) {
        _status = _Status.error;
        _statusMsg = context.l10n.approvalScreenErrorInvalidCallbackUrl;
        return;
      }
    }

    final issuedAtMs = challenge['issuedAt'];
    if (issuedAtMs == null) {
      _status = _Status.error;
      _statusMsg = context.l10n.approvalScreenErrorMissingIssuedAt;
      return;
    }
    if (issuedAtMs is! int) {
      _status = _Status.error;
      _statusMsg = context.l10n.approvalScreenErrorMalformedChallenge;
      return;
    }
    final issuedAt = _issuedAtFromMillis(issuedAtMs);
    if (issuedAt == null) {
      _status = _Status.error;
      _statusMsg = context.l10n.approvalScreenErrorMalformedChallenge;
      return;
    }
    final age = DateTime.now().difference(issuedAt);
    if (age > _challengeTtl) {
      _status = _Status.error;
      _statusMsg = context.l10n.approvalScreenErrorExpiredInitial;
      return;
    }
    // issuedAt no futuro também invalida o QR: sem isso a diferença negativa
    // nunca passa do TTL e o QR valeria indefinidamente (P121). A mesma folga
    // de `_challengeTtl` absorve skew de relógio entre o site e o aparelho.
    if (age < -_challengeTtl) {
      _status = _Status.error;
      _statusMsg = context.l10n.approvalScreenErrorIssuedAtInFuture;
      return;
    }

    _challenge = challenge;
    _callbackUrl = callbackUrl;
    _issuedAt = issuedAt;
    _status = _Status.challenge;

    _localStorageService.getPairedIdentityId().then((id) {
      if (mounted) setState(() => _identityId = id);
    });
    _localStorageService.getPairedUsername().then((username) {
      if (mounted) setState(() => _username = username);
    });
  }

  // ── Envia a resposta direto pro backend do site, via HTTPS ──────────────
  // Antes isso ia por um WebSocket com um servidor de sinalização do TruthID
  // no meio. Agora vai direto pro callbackUrl que o próprio site escolheu —
  // exatamente o endpoint /auth/verify que os exemplos do SDK já documentam.
  Future<void> _postResponse(Map<String, dynamic> response) async {
    if (_callbackUrl == null) return;
    if (widget.postResponse != null) {
      return widget.postResponse!(response);
    }
    final client = HttpClient();
    try {
      final request = await client.postUrl(Uri.parse(_callbackUrl!));
      // Sem seguir 3xx automaticamente: um 303 em POST viraria GET e o
      // status final (ex.: 200 de uma página de login) passaria como sucesso
      // em vez de cair na checagem de 2xx abaixo.
      request.followRedirects = false;
      request.headers.set('content-type', 'application/json');
      request.write(jsonEncode(response));
      final httpResponse = await request.close();
      if (httpResponse.statusCode < 200 || httpResponse.statusCode >= 300) {
        throw _PostResponseHttpException(httpResponse.statusCode);
      }
    } finally {
      client.close();
    }
  }

  // ── Usuário aprova — assina com secp256k1 e envia pro site ───────────────

  Future<void> _approve() async {
    if (_challenge == null || _responded) return;
    // Re-checa a expiração aqui também — pode ter passado tempo entre o scan
    // do QR (initState) e o usuário efetivamente tocar em "Approve". Só o
    // passado é checado de propósito: depois de aceito no scan a idade só
    // cresce enquanto o relógio do aparelho não anda para trás, e o
    // backend/site decide o TTL real (um QR aceito na folga de 30s pode ser
    // aprovado até ~60s após o scan).
    if (DateTime.now().difference(_issuedAt!) > _challengeTtl) {
      _setError(context.l10n.approvalScreenErrorExpiredOnApprove);
      return;
    }
    _responded = true;

    final nonce = _challenge!['nonce'] as String;

    // 1. Assina o challenge JSON (autenticação — verificado pelo SDK no servidor)
    final challengeJson = jsonEncode(_challenge);
    final signature = await _keyService.signChallenge(challengeJson);
    final deviceAddress = await _keyService.getDeviceAddress();

    // 2. Assina o session hash — prova de posse exigida por SessionRegistry.createSession
    // sessionHash = keccak256(utf8_bytes_do_nonce), igual ao que o servidor calcula.
    // sessionHash em si continua sendo o valor de calldata enviado ao contrato
    // (a sessão é indexada por ele) — só o que é assinado muda quando a flag
    // de domain separation (P26) estiver ligada.
    final nonceBytes = Uint8List.fromList(utf8.encode(nonce));
    final sessionHash = keccak256(nonceBytes);
    final hashToSign = BlockchainService.sessionDomainSeparationEnabled
        ? buildSessionDomainHash(
            chainId: BlockchainService.chainId,
            sessionRegistryAddress:
                EthereumAddress.fromHex(BlockchainService.sessionRegistryAddress),
            sessionHash: sessionHash,
          )
        : sessionHash;
    final sessionSignature = await _keyService.signHash(hashToSign);

    // O device precisa estar pareado com uma identidade — sem isso não há
    // smart account nem identityId pra registrar a sessão.
    if (_identityId == null || _username == null) {
      if (!mounted) return;
      _setError(context.l10n.approvalScreenErrorNotPaired);
      return;
    }

    setState(() => _status = _Status.submitting);

    // 3. Resolve a smart account (controller) da identidade on-chain.
    // try/catch necessário: sem ele, qualquer falha de rede aqui prende a
    // tela pra sempre em "Creating your session on-chain..." sem nenhum erro
    // aparecer pro usuário (achado real, Sessão 70 — esta chamada nunca
    // tinha tratamento de erro nenhum antes).
    IdentityInfo? identity;
    try {
      identity = await _blockchainService.getIdentityByUsername(_username!);
    } catch (_) {
      if (!mounted) return;
      _setError(context.l10n.approvalScreenErrorIdentityLookupFailed);
      return;
    }
    if (identity == null) {
      if (!mounted) return;
      _setError(context.l10n.approvalScreenErrorIdentityLookupFailed);
      return;
    }

    // Constrói o SessionCreator sob demanda lendo a config do bundler no
    // runtime (flutter_secure_storage), em vez de usar uma chave de API
    // hardcoded em tempo de compilacao (debito #27).
    if (_sessionCreator == null) {
      final bundleConfig = await _bundlerConfigService.getConfig();
      _sessionCreator = widget.sessionCreator ??
          SessionCreator(
            blockchainService: _blockchainService,
            deviceKeyService: _keyService,
            bundlerClient: PimlicoBundlerClient(
              bundlerUrl: pimlicoBundlerUrl(
                apiKey: bundleConfig.apiKey,
                network: bundleConfig.network,
              ),
            ),
          );
    }

    // 4. Cria a sessão on-chain via UserOperation (etapa 14.9.5) — o próprio
    // device monta, assina e envia a UserOp; a smart account paga o gas.
    // Substitui o relayer server-side que o SDK usava até aqui (débito a
    // resolver no SDK na 14.9.6, pra não chamar createSession de novo lá).
    try {
      await _sessionCreator!.createSession(
        identityId: identity.id,
        smartAccountAddress: identity.controller,
        sessionHash: sessionHash,
        devicePubKey: EthereumAddress.fromHex(deviceAddress),
        sessionSignatureHex: sessionSignature,
      );
    } catch (_) {
      if (!mounted) return;
      _setError(context.l10n.approvalScreenErrorSessionCreationFailed);
      return;
    }

    // 5. Notifica o site — o POST em si não muda desde antes da 14.9.5; o
    // que muda é que a sessão já existe on-chain quando ele chega.
    try {
      await _postResponse({
        'approved': true,
        'nonce': nonce,
        'signature':
            signature, // autenticação: personal_sign(JSON do challenge)
        'deviceAddress':
            deviceAddress, // endereço Ethereum — verificado no DeviceRegistry
        'sessionSignature':
            sessionSignature, // personal_sign(keccak256(nonce)) — já registrado on-chain
      });
    } on _PostResponseHttpException catch (e) {
      if (!mounted) return;
      _setError(
          context.l10n.approvalScreenErrorPostResponseRejected(e.statusCode));
      return;
    } catch (_) {
      if (!mounted) return;
      _setError(context.l10n.approvalScreenErrorPostResponseFailed);
      return;
    }

    setState(() => _status = _Status.done);
    await Future.delayed(const Duration(milliseconds: 800));
    if (mounted) Navigator.of(context).pop(true);
  }

  // ── Usuário recusa — envia rejeição sem assinar ───────────────────────────

  Future<void> _reject() async {
    if (_challenge == null || _responded) return;
    _responded = true;

    try {
      await _postResponse({'approved': false, 'nonce': _challenge!['nonce']});
    } catch (_) {
      // Se o POST falhar, não afirma "Response sent!" nem faz pop automático:
      // mostra o erro e deixa o usuário voltar; o challenge expira pelo TTL
      // no backend do site mesmo assim.
      if (!mounted) return;
      _setError(context.l10n.approvalScreenErrorRejectNotSent);
      return;
    }

    setState(() => _status = _Status.done);
    await Future.delayed(const Duration(milliseconds: 800));
    if (mounted) Navigator.of(context).pop(false);
  }

  // ── Helpers ──────────────────────────────────────────────────────────────

  void _setError(String msg) {
    if (mounted) {
      setState(() {
        _status = _Status.error;
        _statusMsg = msg;
      });
    }
  }

  // ── UI ───────────────────────────────────────────────────────────────────

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text(context.l10n.approvalScreenTitle)),
      body: switch (_status) {
        _Status.challenge => _buildChallengeUI(),
        _Status.submitting => _buildSubmittingUI(),
        _Status.done => _buildDoneUI(),
        _Status.error => _buildErrorUI(),
      },
    );
  }

  Widget _buildChallengeUI() {
    // Sem callbackUrl, `Uri.tryParse('')` devolve um Uri não-nulo e o site
    // aparecia como "://"; nesse caso mostramos o `origin` do challenge
    // (string arbitrária que vem do QR, não verificada pelo app), checando o
    // tipo antes de ler. Com callbackUrl presente a validação já garantiu
    // https:// com host não vazio (P121), então o parse aqui não é nulo.
    final callbackUri =
        _callbackUrl != null ? Uri.tryParse(_callbackUrl!) : null;
    final rawOrigin = _challenge!['origin'];
    final origin = rawOrigin is String ? rawOrigin.trim() : '';
    final displaySite = callbackUri != null
        ? '${callbackUri.scheme}://${callbackUri.host}'
        : (origin.isNotEmpty
            ? origin
            : context.l10n.approvalScreenUnknownSite);
    final time = _issuedAt != null
        ? TimeOfDay.fromDateTime(_issuedAt!).format(context)
        : '—';

    return SingleChildScrollView(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            const SizedBox(height: 16),
            const Icon(
              Icons.lock_open_rounded,
              size: 64,
              color: AppColors.accent,
            ),
            const SizedBox(height: 16),
            Text(
              context.l10n.approvalScreenHeading,
              textAlign: TextAlign.center,
              style: const TextStyle(fontSize: 22, fontWeight: FontWeight.bold),
            ),
            const SizedBox(height: 8),
            Text(
              context.l10n.approvalScreenSubheading,
              textAlign: TextAlign.center,
              style: const TextStyle(color: AppColors.textMuted),
            ),
            const SizedBox(height: 32),
            InfoRow(label: context.l10n.approvalScreenSiteLabel, value: displaySite),
            const SizedBox(height: 8),
            InfoRow(label: context.l10n.approvalScreenTimeLabel, value: time),
            if (_identityId != null) ...[
              const SizedBox(height: 8),
              InfoRow(
                label: context.l10n.approvalScreenSigningAsLabel,
                value: context.l10n.approvalScreenIdentityValue(_identityId!),
              ),
            ],
            const SizedBox(height: 32),
            ElevatedButton.icon(
              onPressed: _approve,
              icon: const Icon(Icons.check_circle_outline),
              label: Text(context.l10n.approvalScreenApproveButton,
                  style: const TextStyle(fontSize: 18)),
              style: ElevatedButton.styleFrom(
                backgroundColor: AppColors.success,
                foregroundColor: AppColors.background,
                padding: const EdgeInsets.symmetric(vertical: 16),
              ),
            ),
            const SizedBox(height: 12),
            OutlinedButton.icon(
              onPressed: _reject,
              icon: const Icon(Icons.cancel_outlined),
              label: Text(context.l10n.approvalScreenRejectButton,
                  style: const TextStyle(fontSize: 18)),
              style: OutlinedButton.styleFrom(
                foregroundColor: AppColors.danger,
                side: const BorderSide(color: AppColors.danger),
                padding: const EdgeInsets.symmetric(vertical: 16),
              ),
            ),
            const SizedBox(height: 24),
          ],
        ),
      ),
    );
  }

  Widget _buildSubmittingUI() {
    return Center(
      child: Column(
        mainAxisAlignment: MainAxisAlignment.center,
        children: [
          const CircularProgressIndicator(),
          const SizedBox(height: 16),
          Text(context.l10n.approvalScreenSubmittingMessage),
        ],
      ),
    );
  }

  Widget _buildDoneUI() {
    // Sem callbackUrl (design da Sessão 142) não houve POST: a mensagem não
    // pode dizer que a resposta foi enviada ao site.
    return Center(
      child: Column(
        mainAxisAlignment: MainAxisAlignment.center,
        children: [
          const Icon(Icons.check_circle, size: 72, color: AppColors.success),
          const SizedBox(height: 16),
          Text(
            _callbackUrl == null
                ? context.l10n.approvalScreenDoneMessageNoCallback
                : context.l10n.approvalScreenDoneMessage,
            style: const TextStyle(fontSize: 20),
          ),
        ],
      ),
    );
  }

  Widget _buildErrorUI() {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            const Icon(Icons.error_outline, size: 72, color: AppColors.danger),
            const SizedBox(height: 16),
            Text(
              _statusMsg,
              textAlign: TextAlign.center,
              style: const TextStyle(fontSize: 16),
            ),
            const SizedBox(height: 24),
            ElevatedButton(
              onPressed: () => Navigator.of(context).pop(),
              child: Text(context.l10n.approvalScreenBackButton),
            ),
          ],
        ),
      ),
    );
  }
}
