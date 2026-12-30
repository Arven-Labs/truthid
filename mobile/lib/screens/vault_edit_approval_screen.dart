import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:web3dart/web3dart.dart' show EthereumAddress;

import '../services/blockchain_service.dart';
import '../services/bundler_config_service.dart';
import '../services/local_storage_service.dart';
import '../services/paired_username_resolver.dart';
import '../services/pimlico_bundler_client.dart';
import '../services/remote_signer_lan_server.dart';
import '../services/session_creator.dart';
import '../services/vault_edit_content_cipher_service.dart';
import '../services/vault_edit_dead_drop_polling_service.dart';
import '../services/vault_lan_server_service.dart';
import '../services/vault_history_check.dart';
import '../services/vault_publish_service.dart';
import '../services/vault_repository.dart';
import '../theme.dart';
import '../utils/date_time_from_millis.dart';
import '../l10n/l10n_extensions.dart';

// Diferente do irmão `PinApprovalScreen`, aqui não há fase 2 de entrega de
// resultado — a extensão não roda servidor, não tem como receber um "sent"
// de volta (ver project/INDEX.md, "fora de escopo"). No approve, o celular
// persiste a entrada e publica sozinho; `publishing` cobre as duas etapas
// (pin no IPFS + assinatura de UserOperation).
enum _Status {
  receivingContent,
  awaitingApproval,
  publishing,
  done,
  timeout,
  error,
}

/// Aviso mostrado de volta nos cartões quando a aprovação é recusada porque uma
/// entrada mudou: antes da 1ª gravação ou entre a leitura e a gravação (P169).
enum _ChangeNotice { whileOpen, whileSaving }

/// Proposal already parsed from the decrypted content. Everything in the
/// decrypted JSON is external input: validating shape/types here once keeps
/// the UI build and `_approve()` free of casts over untrusted maps and
/// rejects a malformed batch before anything is shown or persisted (P121).
class _VaultEditProposal {
  final String site;
  final String url;
  final String username;
  final String password;
  final String notes;
  final String? targetEntryId;
  final Passkey? passkey;

  const _VaultEditProposal({
    required this.site,
    required this.url,
    required this.username,
    required this.password,
    required this.notes,
    required this.targetEntryId,
    required this.passkey,
  });

  String? get existingEntryId {
    final id = targetEntryId;
    return id == null || id.isEmpty ? null : id;
  }

  static String _stringOrEmpty(Map<String, dynamic> json, String key) {
    final value = json[key];
    if (value == null) return '';
    if (value is! String) {
      throw FormatException('proposal field "$key" must be a string');
    }
    return value;
  }

  static String? _optionalString(Map<String, dynamic> json, String key) {
    final value = json[key];
    if (value == null) return null;
    if (value is! String) {
      throw FormatException('proposal field "$key" must be a string or null');
    }
    return value;
  }

  static Passkey? _parsePasskey(Map<String, dynamic> json) {
    final value = json['passkey'];
    if (value == null) return null;
    if (value is! Map<String, dynamic>) {
      throw const FormatException('proposal field "passkey" must be an object');
    }
    try {
      return Passkey.fromJson(value);
    } catch (_) {
      throw const FormatException('proposal field "passkey" is malformed');
    }
  }

  factory _VaultEditProposal.fromJson(Object? raw) {
    if (raw is! Map<String, dynamic>) {
      throw const FormatException('proposal must be a JSON object');
    }
    return _VaultEditProposal(
      site: _stringOrEmpty(raw, 'site'),
      url: _stringOrEmpty(raw, 'url'),
      username: _stringOrEmpty(raw, 'username'),
      password: _stringOrEmpty(raw, 'password'),
      notes: _stringOrEmpty(raw, 'notes'),
      targetEntryId: _optionalString(raw, 'targetEntryId'),
      passkey: _parsePasskey(raw),
    );
  }
}

/// O que uma edição proposta substitui na entrada atual: só nomes de campo e a
/// data da entrada comparada. Nenhum valor lido do cofre é guardado (P160.29).
typedef _Comparison = ({List<_Field> changed, DateTime updatedAt});

enum _Field { site, url, username, password, notes }

/// Compara os 5 campos que o `_approve` grava por cima da entrada, por índice
/// de proposta. Entrada nova, ou alvo ausente de [entries], fica de fora.
Map<int, _Comparison> _compare(
  List<_VaultEditProposal> proposals,
  Map<String, VaultEntry> entries,
) {
  final result = <int, _Comparison>{};
  for (final (index, proposal) in proposals.indexed) {
    final existing = entries[proposal.existingEntryId];
    if (existing == null) continue;
    result[index] = (
      changed: [
        if (proposal.site != existing.site) _Field.site,
        if (proposal.url != existing.url) _Field.url,
        if (proposal.username != existing.username) _Field.username,
        if (proposal.password != existing.password) _Field.password,
        if (proposal.notes != existing.notes) _Field.notes,
      ],
      updatedAt: existing.updatedAt,
    );
  }
  return result;
}

/// Tela de aprovação de `/truthid/v1/vault-edit` cross-device (Sessão 134,
/// item 6 do roadmap) — a extensão de navegador propõe 1+ credenciais novas
/// (senha e/ou passkey — sync em lote desde o P29, Sessão 166) e o celular
/// decide se persiste e publica. Mirror estrutural de `PinApprovalScreen`:
/// mesma fase 1 (receber o conteúdo via `RemoteSignerLanServer.receiveOnce`,
/// decifrar com uma chave simétrica derivada do `sessionId`), mas com dois
/// desvios reais:
///   1. Sem fase de retorno — a extensão só faz HTTP client, não sobe
///      servidor, então não há pra onde entregar um resultado. A extensão
///      considera a proposta "enviada" assim que o PUT retorna 200 com o ack
///      de recebimento do celular (`X-TruthID-Ack`, P152), sem esperar
///      confirmação de publicação (best-effort).
///   2. No approve, o conteúdo recebido JÁ é a lista de propostas de entrada
///      em si (não algo genérico a repassar) — persiste cada uma via
///      `VaultRepository.addEntry` e publica **uma vez só**, no fim, via
///      `VaultPublishService.publish` (1 pin no IPFS + 1 UserOperation pra
///      N entradas — `VaultRegistry.updateVault` sempre grava um único
///      `(cid, contentHash)` por publish, não importa quantas mudaram no
///      blob, então não precisa de `executeBatch`/multi-call nenhum),
///      precisando antes resolver a smart account pareada neste celular (o
///      QR nunca traz `smartAccountAddress`, mesma postura de
///      `SignRequestApprovalScreen`).
///
/// Schema do QR v1 (`truthid-vault-edit`, mesmos 5 campos do `truthid-pin`):
///   { action: 'truthid-vault-edit', v: 1, sessionId, ephemeralPubKey,
///     expiresAt, appName }
/// Espelha `extension/src/session/qrPayload.ts::buildVaultEditQrPayload` e
/// `extension/src/vaultEdit/cipher.ts` (mesmo salt/info em
/// `vault_edit_content_cipher_service.dart`, domain separation do `/pin`).
/// O conteúdo cifrado em si é uma lista de propostas desde o P29 — mas o
/// SDK Dart (`TruthIDRequester.vaultEdit`) ainda manda um objeto único por
/// sessão, então `_receiveContent` aceita os dois formatos (ver comentário
/// lá) sem exigir nenhuma mudança no SDK já lançado.
class VaultEditApprovalScreen extends StatefulWidget {
  final Map<String, dynamic> payload;
  final RemoteSignerLanServer? lanServer;
  final VaultRepository? repository;
  final LocalStorageService? localStorageService;
  final BlockchainService? blockchainService;
  final BundlerConfigService? bundlerConfigService;
  final VaultPublishService? publishService;
  final VaultEditDeadDropPollingService? deadDropPollingService;

  const VaultEditApprovalScreen({
    super.key,
    required this.payload,
    this.lanServer,
    this.repository,
    this.localStorageService,
    this.blockchainService,
    this.bundlerConfigService,
    this.publishService,
    this.deadDropPollingService,
  });

  @override
  State<VaultEditApprovalScreen> createState() =>
      _VaultEditApprovalScreenState();
}

class _VaultEditApprovalScreenState extends State<VaultEditApprovalScreen> {
  static final RegExp _sessionIdHexPattern = RegExp(r'^[0-9a-fA-F]{32}$');

  late _Status _status;
  String? _sessionId;
  DateTime? _expiresAt;
  String? _appName;
  // Sync em lote (P29): uma sessão cobre 1+ propostas — o conteúdo cifrado
  // recebido pode ser tanto uma lista (extensão, depois do P29) quanto um
  // objeto único (SDK Dart's TruthIDRequester.vaultEdit, ainda manda uma
  // proposta por sessão — ver _receiveContent). Normalizado pra lista sempre.
  List<_VaultEditProposal>? _proposals;
  String? _errorMsg;
  List<String> _localIps = [];
  final Set<int> _visiblePasswords = {};
  // Guarda "Try again" (achado real, Sessão 135) de recriar entradas no
  // vault a cada retry — o que uma tentativa anterior já gravou não é
  // regravado se só publish() falhou depois (criaria entradas duplicadas pro
  // mesmo site). Índice de _proposals → id da entrada gravada, para conferir
  // se ela continua no cofre (uma sincronização pode trocá-lo).
  final Map<int, String> _persisted = {};
  // O que cada edição substitui, comparado ao receber o pedido (P160.29).
  // `null` = o cofre não pôde ser lido.
  Map<int, _Comparison>? _comparison;
  // A releitura depois de um conflito falhou; a próxima tentativa refaz a
  // comparação (e a mostra) antes de gravar.
  bool _comparisonNeedsRefresh = false;
  // A aprovação foi recusada porque uma entrada mudou com a tela aberta ou
  // entre a leitura do cofre e a gravação (P169).
  _ChangeNotice? _changeNotice;
  // Guarda transiente contra reentrância (duplo toque) — diferente de
  // _entryPersisted, que só protege contra duplicar a entrada num retry
  // SEQUENCIAL depois de falha. Essa aqui é resetada a cada tentativa
  // (finally), pra não quebrar o "Try again" legítimo.
  bool _approving = false;

  late final RemoteSignerLanServer _lanServer;
  late final VaultRepository _repository;
  late final LocalStorageService _storage;
  late final BlockchainService _blockchain;
  late final BundlerConfigService _bundlerConfigService;
  late final VaultEditDeadDropPollingService _deadDropPollingService;
  VaultPublishService? _publishService;

  // `_validatePayload` usa `context.l10n`, que só fica disponível a partir
  // de `didChangeDependencies()` (chamá-lo direto em `initState()` derruba
  // um assert do framework). Guardado por `_initialized` pra rodar só uma
  // vez, já que `didChangeDependencies()` pode re-disparar depois.
  bool _initialized = false;

  @override
  void initState() {
    super.initState();
    _lanServer = widget.lanServer ?? RemoteSignerLanServer();
    _repository = widget.repository ?? VaultRepository();
    _storage = widget.localStorageService ?? LocalStorageService();
    _blockchain = widget.blockchainService ?? BlockchainService();
    _bundlerConfigService =
        widget.bundlerConfigService ?? BundlerConfigService();
    _deadDropPollingService =
        widget.deadDropPollingService ?? VaultEditDeadDropPollingService();
    _publishService = widget.publishService;
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_initialized) return;
    _initialized = true;

    final validationError = _validatePayload();
    if (validationError != null) {
      _status = validationError;
      return;
    }
    _status = _Status.receivingContent;
    unawaited(_receiveContent());
  }

  // Achado #7 do /code-review (Sessão 140): sem isto, o canal perdedor da
  // corrida LAN vs dead-drop (_receiveViaAnyChannel) continuava rodando
  // depois da tela fechar — se o dead-drop vencesse, o listener LAN ficava
  // ligado (porta ocupada) até seu próprio timeout; se a LAN vencesse, o
  // `pollUntil` do dead-drop continuava batendo no gateway público a cada
  // ~15s pelo TTL da sessão inteiro. `_disposed` corta o polling do
  // dead-drop na próxima checagem; `_lanServer.stop()` libera a porta na
  // hora (não cancela o `Future` pendente de `receiveOnce` em si — ele seria
  // resolvido pelo próprio timeout interno de qualquer forma — mas devolve
  // a porta pro sistema, que é o efeito colateral real observado no achado
  // #3: 5 portas candidatas presas por telas antigas nunca liberadas).
  bool _disposed = false;

  @override
  void dispose() {
    _disposed = true;
    unawaited(_lanServer.stop());
    super.dispose();
  }

  _Status? _validatePayload() {
    final v = widget.payload['v'];
    if (v != 1) {
      _errorMsg = context.l10n.vaultEditApprovalScreenErrorInvalidVersion;
      return _Status.error;
    }

    final sessionId = widget.payload['sessionId'];
    if (sessionId is! String || sessionId.isEmpty) {
      _errorMsg = context.l10n.vaultEditApprovalScreenErrorMissingSessionId;
      return _Status.error;
    }
    if (!_sessionIdHexPattern.hasMatch(sessionId)) {
      _errorMsg = context.l10n.vaultEditApprovalScreenErrorInvalidSessionId;
      return _Status.error;
    }

    final ephemeralPubKey = widget.payload['ephemeralPubKey'];
    if (ephemeralPubKey is! String || ephemeralPubKey.isEmpty) {
      _errorMsg =
          context.l10n.vaultEditApprovalScreenErrorMissingEphemeralPubKey;
      return _Status.error;
    }

    final expiresAtMs = widget.payload['expiresAt'];
    if (expiresAtMs == null) {
      _errorMsg = context.l10n.vaultEditApprovalScreenErrorMissingExpiresAt;
      return _Status.error;
    }
    if (expiresAtMs is! int) {
      _errorMsg = context.l10n.invalidExpiresAtError;
      return _Status.error;
    }
    final expiresAt = dateTimeFromMillisOrNull(expiresAtMs);
    if (expiresAt == null) {
      _errorMsg = context.l10n.invalidExpiresAtError;
      return _Status.error;
    }
    if (expiresAt.isBefore(DateTime.now())) {
      _errorMsg = context.l10n.vaultEditApprovalScreenErrorExpiredQr;
      return _Status.error;
    }

    final appNameRaw = widget.payload['appName'];
    final appName = appNameRaw is String ? appNameRaw.trim() : '';
    if (appName.isEmpty) {
      _errorMsg = context.l10n.vaultEditApprovalScreenErrorMissingAppName;
      return _Status.error;
    }

    _sessionId = sessionId;
    _expiresAt = expiresAt;
    _appName = appName;
    return null;
  }

  Future<void> _receiveContent() async {
    unawaited(
      VaultLanServerService.getLocalIpAddresses()
          .then<void>((ips) {
            if (!mounted) return;
            setState(() => _localIps = ips);
          })
          .catchError((_) {}),
    );

    final encrypted = await _receiveViaAnyChannel();
    if (!mounted) return;

    if (encrypted == null) {
      setState(() => _status = _Status.timeout);
      return;
    }

    final Uint8List content;
    try {
      final key = deriveVaultEditContentKey(_sessionId!);
      content = await decryptVaultEditContent(encrypted, key);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _status = _Status.error;
        _errorMsg = context.l10n
            .vaultEditApprovalScreenErrorDecryptFailed(e.toString());
      });
      return;
    }

    // A extensão manda uma lista desde o P29 (sync em lote); o SDK Dart's
    // TruthIDRequester.vaultEdit ainda manda um objeto único por sessão —
    // aceita os dois formatos sem exigir nenhuma mudança no SDK já lançado.
    // Depois de decifrar, UTF-8/JSON inválido, lista vazia e forma/tipos
    // errados são todos "Invalid proposal received.": nenhum deles é falha
    // de decrypt, e nenhum pode chegar ao build/_approve como TypeError ou
    // deixar propostas anteriores do lote salvas.
    List<_VaultEditProposal>? parsed;
    try {
      final decoded = jsonDecode(utf8.decode(content));
      final rawProposals = decoded is List ? decoded : [decoded];
      if (rawProposals.isNotEmpty) {
        parsed = rawProposals
            .map(_VaultEditProposal.fromJson)
            .toList(growable: false);
      }
    } catch (_) {
      parsed = null;
    }
    final proposals = parsed;
    if (proposals == null) {
      if (!mounted) return;
      setState(() {
        _status = _Status.error;
        _errorMsg = context.l10n.vaultEditApprovalScreenErrorInvalidProposal;
      });
      return;
    }
    // Duas propostas editando a mesma entrada no mesmo lote se perderiam
    // silenciosamente (a segunda sobrescreve a primeira a partir do snapshot
    // lido antes do loop): recusa o lote inteiro como proposta inválida (P121).
    final seenTargetIds = <String>{};
    final hasDuplicateTarget = proposals.any((p) {
      final targetId = p.existingEntryId;
      return targetId != null && !seenTargetIds.add(targetId);
    });
    if (hasDuplicateTarget) {
      if (!mounted) return;
      setState(() {
        _status = _Status.error;
        _errorMsg = context.l10n.vaultEditApprovalScreenErrorInvalidProposal;
      });
      return;
    }
    Map<int, _Comparison>? comparison;
    if (proposals.any((p) => p.existingEntryId != null)) {
      try {
        final existingById = {
          for (final e in await _repository.listEntries()) e.id: e,
        };
        final hasMissingTarget = proposals.any((p) {
          final targetId = p.existingEntryId;
          return targetId != null && !existingById.containsKey(targetId);
        });
        if (hasMissingTarget) {
          if (!mounted) return;
          setState(() {
            _status = _Status.error;
            _errorMsg =
                context.l10n.vaultEditApprovalScreenErrorInvalidProposal;
          });
          return;
        }
        comparison = _compare(proposals, existingById);
      } catch (_) {
        // Se a leitura do vault falhar aqui, não prende a tela em
        // receivingContent: o _approve refaz a checagem antes de gravar e o
        // erro continua virando SaveFailed, como antes.
      }
    }
    if (!mounted) return;
    setState(() {
      _proposals = proposals;
      _comparison = comparison;
      _status = _Status.awaitingApproval;
    });
  }

  // Corrida entre os dois canais de entrega da proposta cifrada (item 6 do
  // backlog, dead-drop cross-network): LAN (`_lanServer.receiveOnce`,
  // depende de estar na mesma rede que o PC — e, achado da Sessão 136, do
  // celular ficar em primeiro plano) e dead-drop
  // (`_deadDropPollingService.pollUntil`, GET público, funciona cross-
  // network e mesmo em background). Resolve com o primeiro resultado
  // não-nulo; se os dois derem `null` (timeout dos dois lados), devolve
  // `null` — mesmo contrato que `_lanServer.receiveOnce` tinha sozinho.
  Future<Uint8List?> _receiveViaAnyChannel() async {
    final completer = Completer<Uint8List?>();
    var pending = 2;

    void handle(Uint8List? result) {
      if (completer.isCompleted) return;
      if (result != null) {
        completer.complete(result);
        return;
      }
      pending--;
      if (pending == 0) completer.complete(null);
    }

    // Achado #3 do /code-review (Sessão 140): sem `.catchError`, uma exceção
    // de qualquer um dos dois lados (ex: `StateError` do `_lanServer` quando
    // as 5 portas candidatas já estão todas ligadas por outra tela) nunca
    // chamava `handle` — `pending` ficava travado em 1 pra sempre e, se o
    // outro canal também desse `null`, `completer.future` nunca resolvia
    // (spinner "receiving" infinito, sem erro visível). Trata uma exceção
    // igual a um resultado `null` — "esse canal não entregou", mesmo
    // contrato de um timeout limpo.
    unawaited(
      _lanServer
          .receiveOnce(sessionId: _sessionId!, expiresAt: _expiresAt!)
          .then(handle)
          .catchError((_) => handle(null)),
    );
    unawaited(
      _deadDropPollingService
          .pollUntil(_sessionId!, _expiresAt!, isCancelled: () => _disposed)
          .then(handle)
          .catchError((_) => handle(null)),
    );

    return completer.future;
  }

  Future<({BigInt identityId, EthereumAddress address})?>
      _resolveSmartAccountAddress() async {
    final identityId = await _storage.getPairedIdentityId();
    if (identityId == null) {
      if (!mounted) return null;
      setState(() {
        _status = _Status.error;
        _errorMsg = context.l10n.vaultEditApprovalScreenErrorNotPaired;
      });
      return null;
    }

    // O celular já está pareado (identityId persistido), mas o username
    // pode nunca ter resolvido (achado real, Sessão 134/135). Tenta de novo
    // aqui antes de desistir, em vez de reportar "não pareado" (engana o
    // usuário a re-parear em vez de só esperar o on-chain resolver).
    // `resolvePairedUsername` é o mesmo helper que wallet_screen.dart usa —
    // extraído como compartilhado depois de aparecer duplicado nos dois.
    final username = await resolvePairedUsername(
      storage: _storage,
      blockchain: _blockchain,
      identityId: identityId,
    );
    if (username == null) {
      if (!mounted) return null;
      setState(() {
        _status = _Status.error;
        _errorMsg =
            context.l10n.vaultEditApprovalScreenErrorResolvingIdentity;
      });
      return null;
    }

    // Guardado explicitamente (achado real, Sessão 135/ultrareview): sem
    // isso, uma falha aqui (ex: RPC fora do ar) caía no catch genérico de
    // _approve() e mostrava uma mensagem de erro crua em vez desta,
    // consistente com o branch "identity == null" logo abaixo.
    IdentityInfo? identity;
    try {
      identity = await _blockchain.getIdentityByUsername(username);
    } catch (_) {
      identity = null;
    }
    if (identity == null) {
      if (!mounted) return null;
      setState(() {
        _status = _Status.error;
        _errorMsg =
            context.l10n.vaultEditApprovalScreenErrorResolveSmartAccount;
      });
      return null;
    }
    return (
      identityId: identity.id,
      address: identity.controller,
    );
  }

  Future<VaultPublishService> _ensurePublishService() async {
    final existing = _publishService;
    if (existing != null) return existing;

    final bundlerConfig = await _bundlerConfigService.getConfig();
    final sessionCreator = SessionCreator(
      bundlerClient: PimlicoBundlerClient(
        bundlerUrl: pimlicoBundlerUrl(
          apiKey: bundlerConfig.apiKey,
          network: bundlerConfig.network,
        ),
      ),
    );
    final created = VaultPublishService(
      sessionCreator: sessionCreator,
      blockchainService: _blockchain,
      repository: _repository,
    );
    _publishService = created;
    return created;
  }

  Future<void> _approve() async {
    if (_approving) return;
    _approving = true;
    setState(() {
      _changeNotice = null;
      _status = _Status.publishing;
    });

    try {
      final resolved = await _resolveSmartAccountAddress();
      if (resolved == null) return; // erro já setado acima
      final identityId = resolved.identityId;
      final smartAccountAddress = resolved.address;

      // P92: no teto do VaultRegistry a publicação reverte depois do upload
      // pago; recusa ANTES de gravar as propostas no vault local (senão o
      // retry ficaria com entradas órfãs que nunca foram publicadas).
      await ensureVaultHistoryHasRoom(_blockchain, identityId);

      final proposals = _proposals!;
      final existingEntriesById = <String, VaultEntry>{};
      if (_persisted.isNotEmpty ||
          proposals.any((p) => p.existingEntryId != null)) {
        for (final entry in await _repository.listEntries()) {
          existingEntriesById[entry.id] = entry;
        }
      }
      // A releitura depois de um conflito falhou: mostra a comparação nova
      // antes de qualquer gravação (P169).
      if (_comparisonNeedsRefresh) {
        final hasMissingTarget = proposals.indexed.any((entry) {
          final (index, proposal) = entry;
          if (_persisted.containsKey(index)) return false;
          final targetId = proposal.existingEntryId;
          return targetId != null && !existingEntriesById.containsKey(targetId);
        });
        if (!hasMissingTarget) {
          final comparison =
              _applyFreshComparison(proposals, existingEntriesById);
          if (!mounted) return;
          setState(() {
            _comparison = comparison;
            _comparisonNeedsRefresh = false;
            _changeNotice = _ChangeNotice.whileSaving;
            _status = _Status.awaitingApproval;
          });
          return;
        }
      }
      // O que uma tentativa anterior gravou ainda está lá? Entrada nova que
      // não está mais (perdida ou apagada) é criada de novo; edição desfeita
      // volta a valer. Alvo de edição apagado continua de fora.
      final now = _compare(proposals, existingEntriesById);
      var undone = false;
      _persisted.removeWhere((index, id) {
        if (proposals[index].existingEntryId == null) {
          return !existingEntriesById.containsKey(id);
        }
        final differs = now[index]?.changed.isNotEmpty ?? false;
        undone = undone || differs;
        return differs;
      });
      final hasPendingUpdates = proposals.indexed.any((entry) =>
          !_persisted.containsKey(entry.$1) && entry.$2.existingEntryId != null);
      if (hasPendingUpdates) {
        final hasMissingTarget = proposals.asMap().entries.any((entry) {
          if (_persisted.containsKey(entry.key)) return false;
          final targetId = entry.value.existingEntryId;
          return targetId != null && !existingEntriesById.containsKey(targetId);
        });
        if (hasMissingTarget) {
          if (!mounted) return;
          setState(() {
            _proposals = null;
            _status = _Status.error;
            _errorMsg =
                context.l10n.vaultEditApprovalScreenErrorInvalidProposal;
          });
          return;
        }
        // O que a tela mostrou ainda vale? Confere antes da 1ª gravação; o que
        // já foi gravado fica de fora. Sem comparação, segue como antes, menos
        // quando uma gravação foi desfeita: aí a pessoa vê os cartões.
        final seen = _comparison;
        final changed = seen == null
            ? undone
            : proposals.indexed.any((entry) {
                final (index, proposal) = entry;
                if (_persisted.containsKey(index)) return false;
                final targetId = proposal.existingEntryId;
                return targetId != null &&
                    seen[index]?.updatedAt !=
                        existingEntriesById[targetId]!.updatedAt;
              });
        if (changed) {
          if (!mounted) return;
          setState(() {
            _comparison = _compare(proposals, existingEntriesById);
            _changeNotice = _ChangeNotice.whileOpen;
            _status = _Status.awaitingApproval;
          });
          return;
        }
      }
      for (var i = 0; i < proposals.length; i++) {
        if (_persisted.containsKey(i)) continue;
        final proposal = proposals[i];
        final targetEntryId = proposal.existingEntryId;
        if (targetEntryId != null) {
          // Edição de uma entrada já existente (formulário "Edit" da popup da
          // extensão) — busca a entrada real pra reusar `copyWith` (mesmo
          // padrão de `vault_entry_form_screen.dart::_save()` no branch de
          // edição), preservando id/createdAt e só renovando os campos
          // propostos + updatedAt.
          final existing = existingEntriesById[targetEntryId]!;
          // P169: recusa se a entrada mudou entre a leitura e esta gravação
          // (o recibo do `updatedAt` fecha a janela do aviso de antes).
          try {
            await _repository.updateEntry(
              existing.copyWith(
                site: proposal.site,
                url: proposal.url,
                username: proposal.username,
                password: proposal.password,
                notes: proposal.notes,
              ),
              expectedUpdatedAt: existing.updatedAt.add(const Duration(seconds: 1)),
            );
          } on VaultEntryChangedException {
            // P169: a entrada mudou entre o `listEntries()` e o
            // `updateEntry()`. O que já foi gravado nesta tentativa fica em
            // `_persisted` e não é regravado; a comparação é refeita para a
            // pessoa ver a versão atual.
            await _reloadAfterEntryChanged();
            return;
          }
          _persisted[i] = targetEntryId;
        } else {
          final added = await _repository.addEntry(
            site: proposal.site,
            url: proposal.url,
            username: proposal.username,
            password: proposal.password,
            notes: proposal.notes,
            passkey: proposal.passkey,
          );
          _persisted[i] = added.id;
        }
      }

      final publishService = await _ensurePublishService();
      await publishService.publish(
        smartAccountAddress,
        identityId: identityId,
      );

      if (!mounted) return;
      setState(() => _status = _Status.done);
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _status = _Status.error;
        _errorMsg = e is VaultHistoryFullError
            ? context.l10n.vaultHistoryFullError
            : _editsExisting
                ? context.l10n
                    .vaultEditApprovalScreenErrorEditSaveFailed(e.toString())
                : context.l10n
                    .vaultEditApprovalScreenErrorSaveFailed(e.toString());
      });
    } finally {
      _approving = false;
    }
  }

  Future<void> _reloadAfterEntryChanged() async {
    final proposals = _proposals!;
    Map<String, VaultEntry>? existingById;
    try {
      existingById = {
        for (final entry in await _repository.listEntries()) entry.id: entry,
      };
    } catch (_) {
      // Sem releitura, a próxima tentativa refaz a comparação e a mostra
      // antes de gravar: não grava por cima da versão que a pessoa não viu.
      _comparisonNeedsRefresh = true;
      if (!mounted) return;
      setState(() {
        _status = _Status.error;
        _errorMsg = context.l10n.vaultEditApprovalScreenErrorEditSaveFailed(
          context.l10n.vaultEditApprovalScreenCompareFailed,
        );
      });
      return;
    }
    final comparison = _applyFreshComparison(proposals, existingById);
    if (!mounted) return;
    setState(() {
      _comparison = comparison;
      _comparisonNeedsRefresh = false;
      _changeNotice = _ChangeNotice.whileSaving;
      _status = _Status.awaitingApproval;
    });
  }

  // Compara as propostas com o cofre relido. Uma edição já gravada nesta
  // tentativa cujo valor no cofre não é mais o da proposta (outro escritor
  // mudou depois) sai de `_persisted`: o cartão volta a mostrar os campos que
  // serão substituídos e o retry regrava com a data atual, em vez de dizer
  // "Already saved" e deixar a mudança do outro escritor de fora.
  Map<int, _Comparison> _applyFreshComparison(
    List<_VaultEditProposal> proposals,
    Map<String, VaultEntry> entries,
  ) {
    final comparison = _compare(proposals, entries);
    _persisted.removeWhere((index, _) {
      final changed = comparison[index]?.changed;
      return changed != null && changed.isNotEmpty;
    });
    return comparison;
  }

  void _reject() {
    Navigator.of(context).pop();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: Text(context.l10n.vaultEditApprovalScreenTitle)),
      body: switch (_status) {
        _Status.receivingContent => _buildReceivingUI(),
        _Status.awaitingApproval => _buildApprovalUI(),
        _Status.publishing => _buildPublishingUI(),
        _Status.done => _buildDoneUI(),
        _Status.timeout => _buildTimeoutUI(),
        _Status.error => _buildErrorUI(),
      },
    );
  }

  Widget _buildReceivingUI() {
    return SingleChildScrollView(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            const SizedBox(height: 48),
            const Center(child: CircularProgressIndicator()),
            const SizedBox(height: 24),
            Text(
              context.l10n.vaultEditApprovalScreenReceivingTitle(
                _appName ??
                    context.l10n.vaultEditApprovalScreenDefaultAppName,
              ),
              textAlign: TextAlign.center,
              style: const TextStyle(fontSize: 16, fontWeight: FontWeight.bold),
            ),
            const SizedBox(height: 8),
            Text(
              context.l10n.vaultEditApprovalScreenWifiHint,
              textAlign: TextAlign.center,
              style: const TextStyle(color: AppColors.textMuted),
            ),
            if (_localIps.isNotEmpty) ...[
              const SizedBox(height: 24),
              Text(
                context.l10n.vaultEditApprovalScreenManualIpHint,
                textAlign: TextAlign.center,
                style: const TextStyle(color: AppColors.textMuted),
              ),
              const SizedBox(height: 8),
              ..._localIps.map(
                (ip) => Padding(
                  padding: const EdgeInsets.symmetric(vertical: 2),
                  child: Text(
                    ip,
                    textAlign: TextAlign.center,
                    style: const TextStyle(
                      fontSize: 16,
                      fontWeight: FontWeight.bold,
                    ),
                  ),
                ),
              ),
            ],
          ],
        ),
      ),
    );
  }

  /// O pedido altera alguma entrada: título e mensagens falam em alterações.
  bool get _editsExisting =>
      _proposals?.any((p) => p.existingEntryId != null) ?? false;

  String? _comparisonText(int index, _VaultEditProposal proposal) {
    final l10n = context.l10n;
    // Uma tentativa anterior já gravou esta proposta, e não regrava. Edição de
    // uma entrada que depois foi apagada não diz nada.
    if (_persisted.containsKey(index)) {
      final gone = proposal.existingEntryId != null &&
          _comparison?[index] == null;
      return gone ? null : l10n.vaultEditApprovalScreenAlreadySaved;
    }
    if (proposal.existingEntryId == null) return null;
    final changed = _comparison?[index]?.changed;
    if (changed == null) return l10n.vaultEditApprovalScreenCompareFailed;
    if (changed.isEmpty) return l10n.vaultEditApprovalScreenNoChange;
    final fields = changed
        .map((field) => switch (field) {
              _Field.site => l10n.vaultEditApprovalScreenSiteLabel,
              _Field.url => l10n.vaultEditApprovalScreenUrlLabel,
              _Field.username => l10n.vaultEditApprovalScreenUsernameLabel,
              _Field.password => l10n.vaultEditApprovalScreenPasswordLabel,
              _Field.notes => l10n.vaultEditApprovalScreenNotesLabel,
            })
        .join(l10n.vaultEditApprovalScreenListSeparator);
    return l10n.vaultEditApprovalScreenWillReplace(fields);
  }

  Widget _buildProposalCard(int index, _VaultEditProposal proposal) {
    final site = proposal.site;
    final username = proposal.username;
    final password = proposal.password;
    final hasPasskey = proposal.passkey != null;
    final showPassword = _visiblePasswords.contains(index);
    final isUpdate = proposal.existingEntryId != null;
    final comparisonText = _comparisonText(index, proposal);

    return Card(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(context.l10n.vaultEditApprovalScreenSiteLabel,
                style: const TextStyle(color: AppColors.textMuted)),
            Text(site, style: const TextStyle(fontSize: 16)),
            const SizedBox(height: 4),
            Text(
              isUpdate
                  ? context.l10n.vaultEditApprovalScreenUpdatingEntryLabel
                  : context.l10n.vaultEditApprovalScreenNewEntryLabel,
              style: const TextStyle(color: AppColors.textMuted, fontSize: 12),
            ),
            if (comparisonText != null) ...[
              const SizedBox(height: 4),
              Text(comparisonText),
            ],
            const SizedBox(height: 12),
            Text(context.l10n.vaultEditApprovalScreenUsernameLabel,
                style: const TextStyle(color: AppColors.textMuted)),
            Text(username, style: const TextStyle(fontSize: 16)),
            if (password.isNotEmpty) ...[
              const SizedBox(height: 12),
              Text(context.l10n.vaultEditApprovalScreenPasswordLabel,
                  style: const TextStyle(color: AppColors.textMuted)),
              Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: [
                  Text(
                    showPassword ? password : '•' * password.length,
                    style: const TextStyle(fontSize: 16),
                  ),
                  IconButton(
                    icon: Icon(showPassword
                        ? Icons.visibility_off
                        : Icons.visibility),
                    onPressed: () => setState(() {
                      if (showPassword) {
                        _visiblePasswords.remove(index);
                      } else {
                        _visiblePasswords.add(index);
                      }
                    }),
                  ),
                ],
              ),
            ],
            if (hasPasskey) ...[
              const SizedBox(height: 12),
              Chip(
                  label: Text(
                      context.l10n.vaultEditApprovalScreenPasskeyChip)),
            ],
          ],
        ),
      ),
    );
  }

  Widget _buildApprovalUI() {
    final proposals = _proposals!;
    final title = _editsExisting
        ? context.l10n.vaultEditApprovalScreenEditTitle(_appName ?? '')
        : context.l10n.vaultEditApprovalScreenApprovalTitle(
            _appName ?? '',
            proposals.length,
          );

    return SingleChildScrollView(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            const SizedBox(height: 16),
            const Icon(Icons.key_outlined, size: 64, color: AppColors.accent),
            const SizedBox(height: 16),
            Text(
              title,
              textAlign: TextAlign.center,
              style: const TextStyle(fontSize: 20, fontWeight: FontWeight.bold),
            ),
            const SizedBox(height: 24),
            // Acima dos cartões: a tela volta ao topo depois da recusa.
            if (_changeNotice != null) ...[
              Text(
                _changeNotice == _ChangeNotice.whileSaving
                    ? context.l10n.vaultEditApprovalScreenChangedWhileSaving
                    : context.l10n.vaultEditApprovalScreenChangedWhileOpen,
                textAlign: TextAlign.center,
                style: const TextStyle(color: AppColors.danger),
              ),
              const SizedBox(height: 12),
            ],
            for (var i = 0; i < proposals.length; i++) ...[
              if (i > 0) const SizedBox(height: 12),
              _buildProposalCard(i, proposals[i]),
            ],
            const SizedBox(height: 32),
            ElevatedButton.icon(
              onPressed: _approve,
              icon: const Icon(Icons.check_circle_outline),
              label: Text(context.l10n.vaultEditApprovalScreenApproveButton,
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
              label: Text(context.l10n.vaultEditApprovalScreenRejectButton,
                  style: const TextStyle(fontSize: 18)),
              style: OutlinedButton.styleFrom(
                foregroundColor: AppColors.danger,
                side: const BorderSide(color: AppColors.danger),
                padding: const EdgeInsets.symmetric(vertical: 16),
              ),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildPublishingUI() {
    return const Center(child: CircularProgressIndicator());
  }

  Widget _buildDoneUI() {
    final count = _proposals?.length ?? 1;
    final message = _editsExisting
        ? context.l10n.vaultEditApprovalScreenEditDoneMessage
        : context.l10n.vaultEditApprovalScreenDoneMessage(count);
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            const Icon(Icons.check_circle_outline,
                size: 72, color: AppColors.accent),
            const SizedBox(height: 16),
            Text(
              context.l10n.vaultEditApprovalScreenSavedTitle,
              style: const TextStyle(fontSize: 20, fontWeight: FontWeight.bold),
            ),
            const SizedBox(height: 8),
            Text(
              message,
              textAlign: TextAlign.center,
              style: const TextStyle(color: AppColors.textMuted),
            ),
            const SizedBox(height: 24),
            ElevatedButton(
              onPressed: () => Navigator.of(context).pop(),
              child: Text(context.l10n.vaultEditApprovalScreenDoneButton),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildTimeoutUI() {
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            const Icon(Icons.wifi_off, size: 72, color: AppColors.textMuted),
            const SizedBox(height: 16),
            Text(
              context.l10n.vaultEditApprovalScreenTimeoutTitle,
              style: const TextStyle(fontSize: 20, fontWeight: FontWeight.bold),
            ),
            const SizedBox(height: 8),
            Text(
              context.l10n.vaultEditApprovalScreenTimeoutBody,
              textAlign: TextAlign.center,
              style: const TextStyle(color: AppColors.textMuted),
            ),
            const SizedBox(height: 24),
            ElevatedButton(
              onPressed: () => Navigator.of(context).pop(),
              child: Text(context.l10n.vaultEditApprovalScreenBackButton),
            ),
          ],
        ),
      ),
    );
  }

  Widget _buildErrorUI() {
    // Achado real (Sessão 135): se o conteúdo já chegou e foi decifrado
    // (_proposals != null), o erro aconteceu durante o approve (ex: RPC
    // falhou ao resolver a smart account) — a proposta já decifrada
    // continua em memória, não precisa de um QR novo pra tentar de novo.
    // "Back" descartava ela pra sempre mesmo quando o retry era trivial.
    // Erros de validação do QR ou de decrypt (_proposals ainda null) não têm
    // o que retentar — só "Back" faz sentido nesses.
    final canRetry = _proposals != null;
    return Center(
      child: Padding(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            const Icon(Icons.error_outline, size: 72, color: AppColors.danger),
            const SizedBox(height: 16),
            Text(
              _errorMsg ?? context.l10n.vaultEditApprovalScreenGenericError,
              textAlign: TextAlign.center,
              style: const TextStyle(fontSize: 16),
            ),
            const SizedBox(height: 24),
            if (canRetry) ...[
              ElevatedButton(
                onPressed: _approve,
                child: Text(context.l10n.vaultEditApprovalScreenTryAgainButton),
              ),
              const SizedBox(height: 12),
            ],
            OutlinedButton(
              onPressed: () => Navigator.of(context).pop(),
              child: Text(context.l10n.vaultEditApprovalScreenBackButton),
            ),
          ],
        ),
      ),
    );
  }
}
