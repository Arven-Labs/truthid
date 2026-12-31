import 'package:flutter/material.dart';
import 'package:web3dart/web3dart.dart' show EthereumAddress;

import '../services/blockchain_service.dart';
import '../services/bundler_config_service.dart';
import '../services/device_key_service.dart';
import '../services/ios_autofill_identity_service.dart';
import '../services/ios_autofill_vault_sync_service.dart';
import '../services/local_storage_service.dart';
import '../services/paired_username_resolver.dart';
import '../services/pimlico_bundler_client.dart';
import '../services/session_creator.dart';
import '../services/vault_key_service.dart';
import '../services/vault_publish_service.dart';
import '../services/vault_history_check.dart';
import '../utils/vault_history_budget.dart';
import '../services/vault_repository.dart';
import '../services/vault_sync_service.dart';
import '../l10n/l10n_extensions.dart';
import '../theme.dart';
import '../widgets/address_summary.dart';
import '../widgets/card_summary.dart';
import 'vault_device_permissions_screen.dart';
import 'vault_entry_detail_screen.dart';
import 'vault_entry_form_screen.dart';
import 'vault_profiles_screen.dart';

const _entryTypeIcon = {
  EntryType.credential: '🔑',
  EntryType.document: '📄',
  EntryType.address: '🏠',
  EntryType.creditCard: '💳',
};

// Fase 15.3 — indexa o campo certo por tipo, mirror de entrySearchText do
// Desktop (VaultManagement.tsx). Sem isso, filtrar por texto nunca encontraria
// nenhuma entrada de documento/endereço/cartão (site/username ficam vazios
// nesses tipos).
String _entrySearchText(VaultEntry e) => switch (e.type) {
      EntryType.credential => '${e.site} ${e.username}',
      EntryType.document =>
        '${e.document?.name ?? ''} ${e.document?.fileName ?? ''}',
      EntryType.address =>
        '${e.address?.label ?? ''} ${e.address?.city ?? ''} ${e.address?.fullName ?? ''}',
      EntryType.creditCard => '${e.creditCard?.label ?? ''} ${e.creditCard?.bank ?? ''}',
    };

// Leitura + escrita do Vault no mobile — 13.8 trouxe a leitura, a Sessão 97
// trouxe criar/editar/apagar senha e publicar, condicionado a canWriteVault
// (concedido só pelo Desktop, ver project/INDEX.md). O conteúdo real vem do
// VaultSyncService (on-chain → IPFS → verificação de hash → decifra).
class VaultScreen extends StatefulWidget {
  final BlockchainService? blockchainService;
  final LocalStorageService? localStorageService;
  final DeviceKeyService? deviceKeyService;
  final VaultSyncService? vaultSyncService;
  final VaultKeyService? vaultKeyService;
  final VaultRepository? vaultRepository;
  final BundlerConfigService? bundlerConfigService;
  final VaultPublishService? vaultPublishService;
  final IosAutofillIdentityService? iosAutofillIdentityService;
  final IosAutofillVaultSyncService? iosAutofillVaultSyncService;

  const VaultScreen({
    super.key,
    this.blockchainService,
    this.localStorageService,
    this.deviceKeyService,
    this.vaultSyncService,
    this.vaultKeyService,
    this.vaultRepository,
    this.bundlerConfigService,
    this.vaultPublishService,
    this.iosAutofillIdentityService,
    this.iosAutofillVaultSyncService,
  });

  @override
  State<VaultScreen> createState() => _VaultScreenState();
}

class _VaultScreenState extends State<VaultScreen> {
  late final LocalStorageService _storage;
  late final BlockchainService _blockchain;
  late final DeviceKeyService _keyService;
  late final VaultSyncService _syncService;
  late final VaultKeyService _vaultKeyService;
  late final VaultRepository _repository;
  late final BundlerConfigService _bundlerConfigService;
  late final IosAutofillIdentityService _iosAutofillIdentityService;
  late final IosAutofillVaultSyncService _iosAutofillVaultSyncService;
  VaultPublishService? _publishService;

  bool _isLoading = true;
  bool _isPaired = false;
  bool _isRetryingVaultKey = false;
  VaultSyncStatus? _status;
  List<VaultEntry> _entries = const [];
  String? _error;
  String _query = '';

  bool _canWrite = false;
  // Motivo de não ter conseguido ler a permissão de escrita local — sem isto
  // um erro de leitura parecia "dispositivo sem permissão" e escondia o
  // botão de enviar sem explicação.
  String? _permissionReadError;
  String? _identityId;
  int? _vaultVersion;
  int _pendingChanges = 0;
  bool _legacyIpfsCid = false;
  bool _localConflict = false;
  EthereumAddress? _smartAccountAddress;
  BigInt? _resolvedIdentityId;
  bool _publishing = false;
  String? _publishError;
  bool _justPublished = false;

  VaultHistoryStatus get _historyStatus => vaultHistoryStatus(_vaultVersion);
  int get _historyRemaining => vaultHistoryRemaining(_vaultVersion);

  @override
  void initState() {
    super.initState();
    _storage = widget.localStorageService ?? LocalStorageService();
    _blockchain = widget.blockchainService ?? BlockchainService();
    _keyService = widget.deviceKeyService ?? DeviceKeyService();
    _syncService = widget.vaultSyncService ??
        VaultSyncService(blockchainService: _blockchain);
    _vaultKeyService = widget.vaultKeyService ??
        VaultKeyService(deviceKeyService: _keyService);
    _repository = widget.vaultRepository ?? VaultRepository();
    _bundlerConfigService = widget.bundlerConfigService ?? BundlerConfigService();
    _iosAutofillIdentityService = widget.iosAutofillIdentityService ?? IosAutofillIdentityService();
    _iosAutofillVaultSyncService =
        widget.iosAutofillVaultSyncService ?? IosAutofillVaultSyncService();
    _publishService = widget.vaultPublishService;
    _load();
  }

  // Tenta buscar e decifrar de novo a vault key direto do que já está
  // gravado on-chain (deviceVaultKeys) — não depende de re-parear o device.
  // Cobre o caso em que a 1a tentativa (durante o pareamento) foi
  // interrompida, ex: Android matou o app em background.
  Future<void> _retryVaultKey() async {
    setState(() => _isRetryingVaultKey = true);

    VaultKeyRecovery result;
    try {
      result = await _vaultKeyService.recoverFromChainWithReason(_blockchain);
    } catch (_) {
      // Qualquer falha inesperada: antes o spinner ficava preso e nada era
      // dito. Trata como falha de rede (o caso mais provável).
      result = VaultKeyRecovery.networkError;
    }

    if (result == VaultKeyRecovery.recovered) {
      await _load();
    } else if (mounted) {
      final l10n = context.l10n;
      final message = switch (result) {
        VaultKeyRecovery.notDelivered => l10n.vaultScreenVaultKeyNotDeliveredSnackbar,
        VaultKeyRecovery.decryptFailed => l10n.vaultScreenVaultKeyDecryptFailedSnackbar,
        _ => l10n.vaultScreenVaultKeyNetworkSnackbar,
      };
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(message), duration: const Duration(seconds: 8)),
      );
    }

    if (mounted) setState(() => _isRetryingVaultKey = false);
  }

  // Mesmo padrão de resolução device→identidade de sessions_screen.dart:
  // checa on-chain em toda execução (auto-descoberta e revogação), só então
  // sincroniza o vault.
  Future<void> _load() async {
    setState(() {
      _isLoading = true;
      _error = null;
    });

    final address = await _keyService.getDeviceAddress();
    var identityId = await _storage.getPairedIdentityId();

    final device = await _blockchain.getDevice(address);
    if (device != null && !device.revoked) {
      identityId ??= device.identityId.toString();
      await _storage.savePairedIdentity(identityId);
    } else if (identityId != null) {
      await _storage.clearPairedIdentity();
      identityId = null;
    }

    if (identityId == null) {
      if (mounted) {
        setState(() {
          _isPaired = false;
          _isLoading = false;
        });
      }
      return;
    }

    final outcome = await _syncService.sync(BigInt.parse(identityId));
    // Achado real (Sessão 205): ao contrário de `_syncService.sync()` (que já
    // cai pra `syncFailedNoCache`/cache offline quando a decifra local
    // falha), essas duas chamadas liam o `vault.enc` local direto, sem
    // nenhuma proteção — um cache local corrompido ou cifrado com uma chave
    // que não bate mais (`SecretBoxAuthenticationError`, ex: sobra de uma
    // sessão de teste anterior) derrubava a função inteira ANTES do
    // `setState` abaixo, deixando a tela travada em "loading" pra sempre —
    // mesmo quando `sync()` tinha resolvido tudo certo. Mesmo fallback
    // seguro do resto do app: sem permissão de escrita conhecida, sem
    // pendência conhecida, mas o resultado real do sync ainda chega na tela.
    bool canWrite;
    int pending;
    String? permissionReadError;
    try {
      canWrite = await _repository.canWriteVault(address);
      pending = await _repository.pendingChanges();
    } on LegacyDocumentMigrationException {
      // O sync já mostra o erro da migração; não é falha de leitura de permissão.
      canWrite = false;
      pending = 0;
    } catch (e) {
      canWrite = false;
      pending = 0;
      permissionReadError = '$e';
    }
    if (mounted) {
      setState(() {
        _isPaired = true;
        _status = outcome.status;
        _entries = outcome.entries;
        _error = outcome.error;
        _isLoading = false;
        _canWrite = canWrite;
        _permissionReadError = permissionReadError;
        _identityId = identityId;
        _vaultVersion = outcome.vaultVersion;
        _pendingChanges = pending;
        _legacyIpfsCid = outcome.legacyIpfsCid;
        // Uma vez em conflito, o aviso fica enquanto houver edição local
        // pendente (P169/ADR 0004): novas edições locais podem fazer o
        // contador de edições empatar/ultrapassar o de publicações, mas a
        // publicação mais nova continua sem ser aplicada até publicar.
        // Também sobrevive a um fallback offline e a uma falha de leitura de
        // permissão/pendência (pendência desconhecida, não "acabou"); some
        // ao publicar ou quando a pendência realmente acaba (o sync seguinte
        // já puxa a chain).
        _localConflict = outcome.localConflict ||
            (_localConflict && (permissionReadError != null || pending > 0));
      });
      _iosAutofillIdentityService.syncIdentities(_entries);
      _syncIosAutofillVault();
    }

    // Resolver a smart account depende do username — segue em paralelo, sem
    // bloquear a tela (mesmo padrão de sessions_screen.dart). Necessária só
    // pro botão Publicar (sender da UserOp de updateVault). Chamado
    // incondicionalmente (achado real, Sessão 135: um username nunca
    // resolvido ficava travado pra sempre sem retry — `_resolveSmartAccount`
    // agora tenta de novo via `resolvePairedUsername` antes de desistir).
    _resolveSmartAccount(identityId);
  }

  // Fase 15.6, fatia 2 — mantém a cópia do vault cifrado + chave que a
  // extensão iOS lê (Keychain Access Group / App Group compartilhados)
  // sempre atualizada, um passo atrás de `syncIdentities`. Fire-and-forget,
  // como o resto do sync do autofill iOS — qualquer falha (chave ainda não
  // disponível, vault ainda não sincronizado) não deve travar a tela.
  Future<void> _syncIosAutofillVault() async {
    try {
      final blob = await _repository.readRawBlob();
      final key = await _vaultKeyService.deriveVaultKey();
      await _iosAutofillVaultSyncService.sync(blob, key);
    } catch (_) {
      // Informativo — mesma postura de _resolveSmartAccount.
    }
  }

  Future<void> _resolveSmartAccount(String identityId) async {
    try {
      final username = await resolvePairedUsername(
        storage: _storage,
        blockchain: _blockchain,
        identityId: identityId,
      );
      if (username == null) return;

      final identity = await _blockchain.getIdentityByUsername(username);
      if (identity == null) return;
      if (mounted) {
        setState(() {
          _smartAccountAddress = identity.controller;
          _resolvedIdentityId = identity.id;
        });
      }
    } catch (_) {
      // Informativo — falha de rede aqui só desabilita o botão de publicar.
    }
  }

  Future<void> _publish() async {
    final smartAccountAddress = _smartAccountAddress;
    if (smartAccountAddress == null) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(context.l10n.vaultScreenSmartAccountUnresolvedSnackbar)),
      );
      return;
    }

    // A identidade resolvida pelo controller (identity.id) é a que o
    // updateVault vai atualizar; `_smartAccountAddress` e `_resolvedIdentityId`
    // são preenchidos no mesmo setState.
    final identityId = _resolvedIdentityId!;
    setState(() { _publishing = true; _publishError = null; });
    try {
      if (_publishService == null) {
        final bundlerConfig = await _bundlerConfigService.getConfig();
        _publishService = VaultPublishService(
          repository: _repository,
          blockchainService: _blockchain,
          sessionCreator: SessionCreator(
            blockchainService: _blockchain,
            deviceKeyService: _keyService,
            bundlerClient: PimlicoBundlerClient(
              bundlerUrl: pimlicoBundlerUrl(
                apiKey: bundlerConfig.apiKey,
                network: bundlerConfig.network,
              ),
            ),
          ),
        );
      }
      await _publishService!.publish(
        smartAccountAddress,
        identityId: identityId,
      );
      // Relê a versão on-chain (publicação concorrente pode ter avançado o
      // contador além do +1 local); timeout curto e falha caem para o +1
      // para não prender o "Publicando..." quando o RPC cai depois do
      // updateVault. Nunca aceita uma leitura defasada abaixo do +1.
      final nextLocal = _vaultVersion == null ? null : _vaultVersion! + 1;
      int? refreshedVersion;
      try {
        final read =
            (await _blockchain.getVault(identityId).timeout(const Duration(seconds: 5))).version;
        refreshedVersion =
            nextLocal == null || read >= nextLocal ? read : nextLocal;
      } catch (_) {
        refreshedVersion = nextLocal;
      }
      final pending = await _repository.pendingChanges();
      // Publicar grava o ponteiro dos documentos sem mudar a data: a lista tem
      // de ler de novo, senão salvar a cópia antiga o apaga.
      await _rereadLocal();
      if (mounted) {
        setState(() {
          _publishing = false;
          _pendingChanges = pending;
          _justPublished = true;
          _vaultVersion = refreshedVersion;
          // Publicar resolve o conflito do P169/ADR 0004: a edição local
          // virou a publicação mais nova, então o aviso some.
          _localConflict = false;
          // publish() sempre sobe pro Arweave (sem fallback pro IPFS, ver
          // ArweaveVaultPublisher) — republicar sempre resolve um cid legado.
          _legacyIpfsCid = false;
        });
        Future.delayed(const Duration(seconds: 3), () {
          if (mounted) setState(() => _justPublished = false);
        });
      }
    } catch (e) {
      if (mounted) {
        setState(() {
          _publishing = false;
          if (e is VaultHistoryFullError) {
            // A guarda fresca viu o teto; o cache do sync pode estar atrás
            // (ex.: outro device publicou a última). Alinha a tela ao estado
            // que a própria guarda acabou de ler.
            _vaultVersion = vaultMaxHistory;
            _publishError = context.l10n.vaultHistoryFullError;
          } else {
            _publishError = '$e';
          }
        });
      }
    }
  }

  Future<void> _openNewEntry() async {
    final saved = await Navigator.of(context).push<bool>(
      MaterialPageRoute(builder: (_) => VaultEntryFormScreen(repository: _repository)),
    );
    if (saved == true) _load();
  }

  // Favoritos primeiro — partição em vez de sort com comparador, já que
  // List.sort do Dart não garante estabilidade (diferente do JS): separar
  // em duas listas e concatenar preserva a ordem relativa dentro de cada
  // grupo sem depender disso.
  List<VaultEntry> get _sortedEntries => [
        ..._entries.where((e) => e.favorite),
        ..._entries.where((e) => !e.favorite),
      ];

  List<VaultEntry> get _filteredEntries {
    if (_query.isEmpty) return _sortedEntries;
    final q = _query.toLowerCase();
    return _sortedEntries
        .where((e) =>
            _entrySearchText(e).toLowerCase().contains(q) ||
            e.profiles.any((p) => p.toLowerCase().contains(q)))
        .toList();
  }

  // Depois do detalhe, a lista volta a ser o que está no disco: uma cópia velha
  // aberta e salva de novo desfaria a mudança (P167). Só o cofre local.
  Future<void> _rereadLocal() async {
    if (!mounted) return;
    try {
      final entries = await _repository.listEntries();
      final pending = await _repository.pendingChanges();
      if (!mounted) return;
      setState(() {
        _entries = entries;
        _pendingChanges = pending;
        _localConflict = _localConflict && pending > 0;
      });
    } catch (_) {
      if (mounted) await _load();
    }
  }

  // Um toque de cada vez: a releitura antes de abrir deixa uma espera.
  bool _openingEntry = false;

  // O detalhe abre o que está no disco, não a cópia da lista: outra tela pode
  // ter gravado (aprovação da extensão, backup restaurado).
  Future<void> _openEntry(VaultEntry listed) async {
    if (_openingEntry) return;
    _openingEntry = true;
    try {
      var entry = listed;
      try {
        final found = (await _repository.listEntries())
            .where((e) => e.id == listed.id);
        if (found.isEmpty) {
          await _rereadLocal();
          return;
        }
        entry = found.first;
      } catch (_) {
        // Sem releitura, abre a cópia: salvar com a data velha é recusado.
      }
      if (!mounted) return;
      final deleted = await Navigator.of(context).push<bool>(
        MaterialPageRoute(
          builder: (_) => VaultEntryDetailScreen(
            entry: entry,
            canWrite: _canWrite,
            repository: _repository,
          ),
        ),
      );
      await (deleted == true ? _load() : _rereadLocal());
    } finally {
      _openingEntry = false;
    }
  }

  Future<void> _toggleFavorite(VaultEntry entry) async {
    final newValue = !entry.favorite;
    try {
      await _repository.setFavorite(entry.id, newValue);
      final pending = await _repository.pendingChanges();
      if (!mounted) return;
      setState(() {
        _entries = _entries
            .map((e) => e.id == entry.id
                // Favoritar não é edição: a data fica, senão salvar essa
                // cópia depois seria recusado.
                ? e.copyWith(favorite: newValue, updatedAt: e.updatedAt)
                : e)
            .toList();
        _pendingChanges = pending;
        _localConflict = _localConflict && pending > 0;
      });
    } catch (e) {
      if (!mounted) return;
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(content: Text(context.l10n.vaultScreenFavoriteUpdateFailedSnackbar('$e'))),
      );
    }
  }

  @override
  Widget build(BuildContext context) {
    if (_isLoading) {
      return const Center(child: CircularProgressIndicator());
    }

    if (!_isPaired) {
      return Center(
        child: Padding(
          padding: const EdgeInsets.all(32),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              const Icon(Icons.link_off, size: 64, color: AppColors.textMuted),
              const SizedBox(height: 16),
              Text(
                context.l10n.vaultScreenNotPairedTitle,
                style: const TextStyle(fontSize: 18, color: AppColors.textMuted),
              ),
              const SizedBox(height: 8),
              Text(
                context.l10n.vaultScreenNotPairedSubtitle,
                textAlign: TextAlign.center,
                style: const TextStyle(fontSize: 14, color: AppColors.textMuted),
              ),
            ],
          ),
        ),
      );
    }

    final showList = _status == VaultSyncStatus.synced ||
        _status == VaultSyncStatus.offlineUsingCache;

    return RefreshIndicator(
      onRefresh: _load,
      child: ListView(
        padding: const EdgeInsets.all(16),
        children: [
          Row(
            children: [
              Expanded(
                child: Text(context.l10n.vaultScreenTitle,
                    style: const TextStyle(fontSize: 18, fontWeight: FontWeight.bold)),
              ),
              if (_canWrite) ...[
                IconButton(
                  icon: const Icon(Icons.sell_outlined),
                  tooltip: context.l10n.vaultScreenManageProfilesTooltip,
                  onPressed: () => Navigator.of(context).push(
                    MaterialPageRoute(
                      builder: (_) => VaultProfilesScreen(repository: _repository),
                    ),
                  ).then((_) => _load()),
                ),
                if (_identityId != null)
                  IconButton(
                    icon: const Icon(Icons.security),
                    tooltip: context.l10n.vaultScreenDevicePermissionsTooltip,
                    onPressed: () => Navigator.of(context).push(
                      MaterialPageRoute(
                        builder: (_) => VaultDevicePermissionsScreen(
                          identityId: _identityId!,
                          repository: _repository,
                        ),
                      ),
                    ).then((_) => _load()),
                  ),
                IconButton(
                  icon: const Icon(Icons.add),
                  tooltip: context.l10n.vaultScreenNewEntryTooltip,
                  onPressed: _openNewEntry,
                ),
              ],
            ],
          ),
          Text(
            _canWrite
                ? context.l10n.vaultScreenWritePermissionHint
                : context.l10n.vaultScreenReadOnlyHint,
            style: const TextStyle(fontSize: 12, color: AppColors.textMuted),
          ),
          if (_canWrite) ...[
            const SizedBox(height: 12),
            if (_historyStatus != VaultHistoryStatus.ok) ...[
              _buildHistoryNotice(),
              const SizedBox(height: 12),
            ],
            _buildPublishBanner(),
          ],
          if (_localConflict && _pendingChanges > 0) ...[
            const SizedBox(height: 12),
            _buildLocalConflictBanner(),
          ],
          if (_canWrite && _legacyIpfsCid) ...[
            const SizedBox(height: 12),
            _buildLegacyStorageBanner(),
          ],
          const SizedBox(height: 12),
          if (_permissionReadError != null) ...[
            Card(
              color: AppColors.infoBg,
              child: Padding(
                padding: const EdgeInsets.all(12),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      context.l10n.vaultScreenPermissionReadFailed,
                      style: const TextStyle(color: AppColors.info),
                    ),
                    const SizedBox(height: 6),
                    Text(
                      _permissionReadError!,
                      style: const TextStyle(
                          fontSize: 12, color: AppColors.textMuted),
                    ),
                  ],
                ),
              ),
            ),
            const SizedBox(height: 12),
          ],
          if (_status == VaultSyncStatus.offlineUsingCache) ...[
            Card(
              color: AppColors.infoBg,
              child: Padding(
                padding: const EdgeInsets.all(12),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    Text(
                      context.l10n.vaultScreenOfflineCacheMessage,
                      style: const TextStyle(color: AppColors.info),
                    ),
                    // Motivo real da falha do sync (gateway sem o dado,
                    // hash que não bate...): sem isto a causa ficava
                    // invisível e parecia que o sync "não fazia nada".
                    if (_error != null) ...[
                      const SizedBox(height: 6),
                      Text(
                        _error!,
                        style: const TextStyle(
                            fontSize: 12, color: AppColors.textMuted),
                      ),
                    ],
                  ],
                ),
              ),
            ),
            const SizedBox(height: 12),
          ],
          if (_status == VaultSyncStatus.noVaultPublished)
            _buildEmptyState(
              icon: Icons.inventory_2_outlined,
              title: context.l10n.vaultScreenNoVaultPublishedTitle,
              subtitle: context.l10n.vaultScreenNoVaultPublishedSubtitle,
            )
          else if (_status == VaultSyncStatus.noVaultKey)
            _buildEmptyState(
              icon: Icons.key_off,
              title: context.l10n.vaultScreenNoVaultKeyTitle,
              subtitle: context.l10n.vaultScreenNoVaultKeySubtitle,
              action: _isRetryingVaultKey
                  ? const CircularProgressIndicator()
                  : OutlinedButton(
                      onPressed: _retryVaultKey,
                      child: Text(context.l10n.vaultScreenRetryButton),
                    ),
            )
          else if (_status == VaultSyncStatus.syncFailedNoCache)
            _legacyIpfsCid
                ? _buildEmptyState(
                    icon: Icons.cloud_off,
                    title: context.l10n.vaultScreenLegacyStorageTitle,
                    subtitle: context.l10n.vaultScreenLegacyStorageNoCacheSubtitle,
                  )
                : _buildEmptyState(
                    icon: Icons.cloud_off,
                    title: context.l10n.vaultScreenLoadFailedTitle,
                    subtitle: _error ?? context.l10n.vaultScreenLoadFailedFallbackSubtitle,
                  )
          else if (showList) ...[
            TextField(
              decoration: InputDecoration(
                prefixIcon: const Icon(Icons.search),
                hintText: context.l10n.vaultScreenSearchHint,
              ),
              onChanged: (v) => setState(() => _query = v),
            ),
            const SizedBox(height: 12),
            if (_filteredEntries.isEmpty)
              Padding(
                padding: const EdgeInsets.symmetric(vertical: 32),
                child: Center(
                  child: Text(
                    _entries.isEmpty
                        ? context.l10n.vaultScreenNoEntriesYet
                        : context.l10n.vaultScreenNoEntriesMatchSearch,
                    style: const TextStyle(color: AppColors.textMuted),
                  ),
                ),
              )
            else
              ..._filteredEntries.map(
                (e) => _VaultEntryCard(
                  entry: e,
                  canWrite: _canWrite,
                  onTap: () => _openEntry(e),
                  onToggleFavorite: () => _toggleFavorite(e),
                ),
              ),
          ],
        ],
      ),
    );
  }

  // Nudge de migração: um vault ainda apontando pro esquema IPFS antigo (sem
  // prefixo "ar://") não tem mais pinning dedicado desde a remoção dos
  // Providers no Desktop (Sessão 193) — um device novo sem cache local falha
  // ao carregar esse cid (achado real, Sessão 194). Só um device que já
  // sincronizou (como este, pra ter chegado a `synced`) consegue republicar
  // — republish sempre lê o cache local, nunca a rede. Reaproveita _publish()
  // (o mesmo publish() sempre sobe pro Arweave, sem opção de ficar no IPFS).
  Widget _buildLegacyStorageBanner() {
    return Card(
      color: AppColors.infoBg,
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Text(
              context.l10n.vaultScreenLegacyStorageBannerBody,
              style: const TextStyle(color: AppColors.info, fontSize: 12),
            ),
            const SizedBox(height: 8),
            Align(
              alignment: Alignment.centerRight,
              child: ElevatedButton(
                onPressed: (_publishing ||
                        _historyStatus == VaultHistoryStatus.full)
                    ? null
                    : _publish,
                child: Text(_publishing
                    ? context.l10n.vaultScreenPublishingButton
                    : context.l10n.vaultScreenMigrateToArweaveButton),
              ),
            ),
          ],
        ),
      ),
    );
  }

  // P169/ADR 0004: o sync preservou a edição local e não aplicou uma
  // publicação mais nova. O botão Publicar (no banner acima) é o caminho
  // para resolver; a linha que promete publicar só aparece quando esse
  // botão existe e está habilitado (com o histórico cheio ou sem permissão
  // de escrita ele não está).
  Widget _buildLocalConflictBanner() {
    final canPublish = _canWrite && _historyStatus != VaultHistoryStatus.full;
    return Card(
      color: AppColors.warningBg,
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              context.l10n.vaultLocalConflictNotice,
              style: const TextStyle(color: AppColors.warning, fontSize: 12),
            ),
            if (canPublish) ...[
              const SizedBox(height: 6),
              Text(
                context.l10n.vaultLocalConflictPublishHint,
                style: const TextStyle(color: AppColors.warning, fontSize: 12),
              ),
            ],
          ],
        ),
      ),
    );
  }

  Widget _buildHistoryNotice() {
    final full = _historyStatus == VaultHistoryStatus.full;
    final text = full
        ? context.l10n.vaultScreenHistoryFull
        : context.l10n.vaultScreenHistoryWarn(_historyRemaining);
    return Card(
      color: full ? AppColors.dangerBg : AppColors.infoBg,
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Text(
          text,
          style: TextStyle(
            color: full ? AppColors.danger : AppColors.info,
            fontSize: 12,
          ),
        ),
      ),
    );
  }

  Widget _buildPublishBanner() {
    return Card(
      child: Padding(
        padding: const EdgeInsets.all(12),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    _justPublished
                        ? context.l10n.vaultScreenPublishedCheckmark
                        : _pendingChanges > 0
                            ? context.l10n.vaultScreenPendingChanges(_pendingChanges)
                            : context.l10n.vaultScreenAllPublished,
                    style: const TextStyle(color: AppColors.textMuted),
                  ),
                ),
                ElevatedButton(
                  onPressed: (_publishing ||
                          _pendingChanges == 0 ||
                          _historyStatus == VaultHistoryStatus.full)
                      ? null
                      : _publish,
                  child: Text(_publishing
                      ? context.l10n.vaultScreenPublishingButton
                      : context.l10n.vaultScreenPublishButtonLabel),
                ),
              ],
            ),
            if (_publishError != null) ...[
              const SizedBox(height: 8),
              Text(_publishError!, style: const TextStyle(color: AppColors.danger, fontSize: 12)),
            ],
          ],
        ),
      ),
    );
  }

  Widget _buildEmptyState({
    required IconData icon,
    required String title,
    required String subtitle,
    Widget? action,
  }) {
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 48),
      child: Center(
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 64, color: AppColors.textMuted),
            const SizedBox(height: 16),
            Text(title,
                style:
                    const TextStyle(fontSize: 18, color: AppColors.textMuted)),
            const SizedBox(height: 8),
            Text(
              subtitle,
              textAlign: TextAlign.center,
              style: const TextStyle(fontSize: 14, color: AppColors.textMuted),
            ),
            if (action != null) ...[const SizedBox(height: 16), action],
          ],
        ),
      ),
    );
  }
}

class _VaultEntryCard extends StatelessWidget {
  final VaultEntry entry;
  final bool canWrite;
  final VoidCallback onTap;
  final VoidCallback onToggleFavorite;
  const _VaultEntryCard({
    required this.entry,
    required this.canWrite,
    required this.onTap,
    required this.onToggleFavorite,
  });

  String _title(BuildContext context) => switch (entry.type) {
        EntryType.credential => entry.site,
        EntryType.document =>
          entry.document?.name ?? context.l10n.vaultScreenEntryCardDocumentFallbackTitle,
        EntryType.address => entry.address == null
            ? context.l10n.vaultScreenEntryCardAddressFallbackTitle
            : addressTitle(entry.address!),
        EntryType.creditCard => entry.creditCard == null
            ? context.l10n.vaultScreenEntryCardCardFallbackTitle
            : cardTitle(entry.creditCard!),
      };

  String _formatBytes(int n) {
    if (n < 1024) return '$n B';
    if (n < 1024 * 1024) return '${(n / 1024).toStringAsFixed(1)} KB';
    return '${(n / (1024 * 1024)).toStringAsFixed(1)} MB';
  }

  Widget _buildSubtitleText() {
    final style = const TextStyle(color: AppColors.textMuted);
    return switch (entry.type) {
      EntryType.credential => Text(entry.username, style: style),
      EntryType.document => Text(
          entry.document == null
              ? ''
              : '${entry.document!.fileName} · ${_formatBytes(entry.document!.fileSizeBytes)} · ${entry.document!.mimeType}',
          style: style,
        ),
      EntryType.address => Text(
          entry.address == null ? '' : addressSubtitle(entry.address!),
          style: style,
        ),
      EntryType.creditCard => Text(
          entry.creditCard == null ? '' : cardSubtitle(entry.creditCard!),
          style: style,
        ),
    };
  }

  @override
  Widget build(BuildContext context) {
    return Card(
      margin: const EdgeInsets.only(bottom: 8),
      child: ListTile(
        onTap: onTap,
        leading: IconButton(
          icon: Icon(entry.favorite ? Icons.star : Icons.star_border),
          color: entry.favorite ? AppColors.accent : AppColors.textMuted,
          tooltip: entry.favorite
              ? 'Remove from favorites'
              : 'Add to favorites',
          onPressed: canWrite ? onToggleFavorite : null,
        ),
        // Ícone de tipo e título ficam em Text widgets separados (não
        // concatenados numa string só) — testes existentes fazem
        // find.text('example.com') com match exato.
        title: Row(
          children: [
            Text(_entryTypeIcon[entry.type] ?? '', style: const TextStyle(fontSize: 14)),
            const SizedBox(width: 6),
            Expanded(
              child: Text(_title(context),
                  style: const TextStyle(fontWeight: FontWeight.w600),
                  overflow: TextOverflow.ellipsis),
            ),
          ],
        ),
        subtitle: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            _buildSubtitleText(),
            if (entry.profiles.isNotEmpty) ...[
              const SizedBox(height: 4),
              Wrap(
                spacing: 6,
                children: entry.profiles
                    .map((p) => Chip(
                          label: Text(p, style: const TextStyle(fontSize: 11)),
                          padding: EdgeInsets.zero,
                          visualDensity: VisualDensity.compact,
                        ))
                    .toList(),
              ),
            ],
          ],
        ),
        // Placeholder fixo, não derivado do tamanho real da senha — evita
        // vazar o comprimento da senha na lista. Só faz sentido pra
        // credential (os outros tipos não têm "senha").
        trailing: entry.type == EntryType.credential
            ? const Text(
                '••••••••',
                style: TextStyle(color: AppColors.textMuted, letterSpacing: 2),
              )
            : null,
      ),
    );
  }
}
