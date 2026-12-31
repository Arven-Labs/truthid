import 'dart:typed_data';

import 'package:web3dart/crypto.dart';

import 'blockchain_service.dart';
import 'device_key_service.dart';
import 'ipfs_gateway_client.dart';
import 'storage_pointer.dart';
import 'vault_blob_fetcher.dart';
import 'vault_key_service.dart';
import 'vault_repository.dart';

enum VaultSyncStatus {
  synced,
  noVaultPublished,
  noVaultKey,
  offlineUsingCache,
  syncFailedNoCache,
}

class VaultSyncOutcome {
  final VaultSyncStatus status;
  final List<VaultEntry> entries;
  /// Nomes de perfis criados pelo usuário no Desktop (ver project/INDEX.md,
  /// Sessão 97) — vazio quando o sync não chegou a ler o vault (ex: sem chave,
  /// sem vault publicado, falha sem cache).
  final List<String> profileNames;
  final DateTime? updatedAt; // on-chain updatedAt, só quando status == synced
  final int? vaultVersion; // on-chain version do VaultRegistry; null só quando a leitura não aconteceu
  final String? error; // motivo, pros banners de offline/falha
  /// true quando status == synced e o cid on-chain ainda é do esquema IPFS
  /// antigo (sem prefixo "ar://") — sem pinning dedicado desde a Sessão 193,
  /// um device novo sem cache falha ao carregar esse cid (achado real,
  /// Sessão 194). Sinaliza pra UI oferecer republish proativo, já que só um
  /// device com cache (como este, que chegou até `synced`) consegue migrar.
  final bool legacyIpfsCid;

  /// true quando o sync **não** aplicou a publicação on-chain porque este
  /// device tem edições locais pendentes e o contador de publicações
  /// (`VaultRef.version`) está à frente do contador de edições do vault
  /// (P169, ADR 0004): o `vault.enc` local foi preservado e a tela precisa
  /// avisar.
  final bool localConflict;

  const VaultSyncOutcome({
    required this.status,
    required this.entries,
    this.profileNames = const [],
    this.updatedAt,
    this.vaultVersion,
    this.error,
    this.legacyIpfsCid = false,
    this.localConflict = false,
  });
}

// Hash do blob baixado não bate com o contentHash on-chain. Nunca deve ser
// tratada como sucesso — sempre cai pro fallback de cache local (ver sync()).
class VaultHashMismatchException implements Exception {
  final String message;
  const VaultHashMismatchException(this.message);
  @override
  String toString() => message;
}

// Orquestra a leitura do vault publicado: on-chain (VaultRegistry) → IPFS
// (blob cifrado) → verificação de integridade (keccak256 contra o
// contentHash on-chain) → decifra (via VaultRepository, que já sabe derivar
// a vault key). Nunca decifra/exibe conteúdo cujo hash não bateu — cai pro
// cache local nesse caso.
class VaultSyncService {
  VaultSyncService({
    BlockchainService? blockchainService,
    VaultBlobFetcher? gatewayClient,
    VaultKeyService? vaultKeyService,
    VaultRepository? repository,
    DeviceKeyService? deviceKeyService,
  })  : _blockchain = blockchainService ?? BlockchainService(),
        _deviceKeyService = deviceKeyService ?? DeviceKeyService(),
        _gateway = gatewayClient ?? IpfsGatewayClient(),
        _vaultKeyService = vaultKeyService ?? VaultKeyService(),
        _repository = repository ?? VaultRepository();

  final BlockchainService _blockchain;
  final VaultBlobFetcher _gateway;
  final VaultKeyService _vaultKeyService;
  final VaultRepository _repository;
  final DeviceKeyService _deviceKeyService;

  // Este device não tem permissão de escrita no vault (ou nunca recebeu uma):
  // mudanças locais pendentes nele não têm como ser publicadas, então não são
  // trabalho a proteger. Falha ao ler o endereço/permissão conta como "pode
  // escrever" — o comportamento conservador de sempre.
  Future<bool> _isReadOnlyDevice() async {
    try {
      final address = await _deviceKeyService.getDeviceAddress();
      return !await _repository.canWriteVault(address);
    } catch (_) {
      return false;
    }
  }

  Future<VaultSyncOutcome> sync(BigInt identityId) async {
    // Checagem local, sem rede: device pareado que nunca recebeu a vault key
    // via ECIES no pareamento ganha uma mensagem acionável (re-parear) em vez
    // de um erro genérico de decifra mais adiante.
    if (!await _vaultKeyService.hasVaultKey()) {
      return const VaultSyncOutcome(
        status: VaultSyncStatus.noVaultKey,
        entries: [],
      );
    }

    // Fecha o gap de rotação de DEK: se outro device revogou alguém e
    // redistribuiu uma chave nova (ver ManageDevices.tsx no Desktop), este
    // device só descobre reconsultando `deviceVaultKeys` — nada além do
    // fluxo de pareamento fazia isso antes. Best-effort, reaproveitando o
    // ciclo de sync já existente em vez de um polling dedicado: se falhar
    // (offline, etc.) segue com a chave já cacheada, que continua válida
    // até aqui.
    try {
      await _vaultKeyService.tryRecoverFromChain(_blockchain);
    } catch (_) {
      // Não crítico — mesmo raciocínio do fallback de cache mais abaixo.
    }

    bool hasVault;
    try {
      hasVault = await _blockchain.hasVault(identityId);
    } catch (e) {
      return _fallbackToCache('Failed to check vault status: $e');
    }

    if (!hasVault) {
      return const VaultSyncOutcome(
        status: VaultSyncStatus.noVaultPublished,
        entries: [],
      );
    }

    VaultRef? ref;
    try {
      ref = await _blockchain.getVault(identityId);

      // O cache local pode ter mudanças escritas neste device e ainda não
      // publicadas (ver Sessão 97/124-125, VaultScreen chama sync() toda vez
      // que a tela recarrega). Sobrescrever incondicionalmente com o blob
      // on-chain apagaria essas mudanças sempre que o fetch tivesse sucesso —
      // só puxa do chain quando ele realmente está à frente do cache local.
      // P169: a decisão abaixo passa pela rede antes de gravar. Esta foto é o
      // que ela julgou; se o arquivo mudar no meio, o `vault.enc` não é
      // trocado.
      var seen = await _repository.snapshot();
      int localVersion;
      try {
        localVersion = await _repository.currentVersion();
      } on LegacyDocumentMigrationException {
        // Falha de escrita na migração de documento legado não é cache
        // ilegível: não descarta o cofre nem puxa a chain por cima (P160/P169).
        rethrow;
      } catch (_) {
        // Cache local ilegível com a chave atual: outro device rotacionou a
        // DEK (P89/P56) e `tryRecoverFromChain` acima já trocou a chave.
        // Trata como device sem cache — puxa o vault novo do chain — em vez
        // de cair no fallback, que também não consegue ler esse cache.
        // Devolve a versão do cache se ele abrir na segunda tentativa (falha
        // passageira), ou 0 depois de separá-lo.
        localVersion = await _repository.setAsideUnreadableLocalCache();
        seen = await _repository.snapshot();
      }
      // `ref.version` conta publicações on-chain; `localVersion` conta edições
      // do vault (o Desktop bumpa a cada edição, publicada ou não), então o
      // segundo costuma ficar à frente do primeiro mesmo sem nada local novo.
      // Sem este desempate, o celular nunca puxava uma publicação que só
      // mudou permissão/perfil (achado real: can-write concedido no Desktop
      // não chegava ao Mobile). Sem pendência local e com a chain além do
      // último sync, puxa mesmo assim.
      //
      // Pendência local num device somente leitura não bloqueia o pull: ele
      // não consegue publicar aquilo, e o resto sobra de um import de backup.
      // Achado real (2026-10-25): celular read-only ficou preso no estado
      // antigo (itens apagados + read-only) mesmo com a publicação nova na
      // chain, porque o import do backup deixou "mudanças pendentes".
      final pending = await _repository.pendingChanges();
      // Versões iguais ficam de fora por causa do device recém-pareado, que
      // cai no ramo abaixo.
      final readOnly = pending > 0 &&
          ref.version != localVersion &&
          await _isReadOnlyDevice();
      // P169/ADR 0004: com edição local pendente num device que pode
      // publicar e uma publicação mais nova na chain (contador de publicações
      // à frente do de edições), não aplica a chain por cima em silêncio:
      // preserva o `vault.enc` local e devolve o aviso para a tela. Publicar
      // (linha separada) é o caminho para a edição local virar a mais nova.
      // Device somente leitura segue puxando a chain (não pode publicar o que
      // tem pendente; ver P105). Empate de contadores segue o ramo abaixo.
      if (pending > 0 && !readOnly && ref.version > localVersion) {
        return _syncedFromCache(ref, localConflict: true);
      }
      final chainAhead = (pending == 0 || readOnly) &&
          ref.version > await _repository.lastSyncedChainVersion();
      if (ref.version <= localVersion && !chainAhead) {
        // Local já reflete (ou está à frente d)o on-chain. Só com as duas
        // versões iguais vale marcar como "publicado até aqui"
        // — se local estiver à frente (mudanças pendentes deste device),
        // isso ficaria pra pendingChanges() continuar contando certo (ver
        // achado da Sessão 130: sem isso, um device que nunca publicou nada
        // localmente mas já nasceu sincronizado com a versão on-chain atual
        // mostrava "pending changes" fantasma).
        // Os dois contadores não são comparáveis, então a igualdade sozinha não
        // prova nada: com pendência, só marca se o arquivo for o da chain.
        final localBlob = seen.bytes;
        if (ref.version == localVersion &&
            localBlob != null &&
            (pending == 0 || _matches(localBlob, ref.contentHashHex))) {
          await _repository.markPublished(ref.version, localBlob);
          await _repository.setLastSyncedChainVersion(ref.version);
        }
        return await _syncedFromCache(ref);
      }

      // Vai sobrescrever um cache com pendências: guarda uma cópia antes.
      if (pending > 0) {
        await _repository.keepCopyOfLocalVault();
      }

      final bytes = await _gateway.fetch(ref.cid);

      final digest = bytesToHex(keccak256(bytes), include0x: true);
      if (digest.toLowerCase() != ref.contentHashHex.toLowerCase()) {
        throw VaultHashMismatchException(
          'Downloaded blob hash ($digest) does not match on-chain contentHash (${ref.contentHashHex})',
        );
      }

      final manifest = await _repository.tryDecodeManifest(bytes);
      if (manifest == null) {
        // Blob legado (vault inteiro), sem passar pelo caminho de manifesto
        // abaixo.
        if (!await _repository.overwriteCache(bytes, ifUnchanged: seen)) {
          return await _syncedFromCache(ref);
        }
        // Achado da Sessão 130: puxar uma versão mais nova doutro device sem
        // marcar como publicada deixava pendingChanges() (que compara contra
        // o marcador local de "última publicada por este device") achando
        // que essa versão ainda estava pendente — "pending changes" fantasma
        // no Mobile depois de sincronizar algo publicado pelo Desktop.
        await _repository.markPublished(ref.version, bytes);
        await _repository.setLastSyncedChainVersion(ref.version);
        return await _syncedFromCache(ref);
      }

      // Manifesto: busca+verifica+decifra só as entradas cujo cid/contentHash
      // mudou desde o último manifesto conhecido por este device — nunca
      // sobrescreve o cache local de uma vez só (ao contrário do caminho
      // legado acima), então uma falha no meio (rede caiu buscando 1
      // entrada) cai no fallback sem corromper nada do que já estava bom.
      final lastManifest = await _repository.loadLastManifest();
      final changedIds =
          _repository.manifestChangedEntryIds(manifest, lastManifest);
      for (final id in changedIds) {
        final entryRef = manifest.entries[id]!;
        final entryBytes = await _gateway.fetch(entryRef.cid);
        final entryDigest = bytesToHex(keccak256(entryBytes), include0x: true);
        if (entryDigest.toLowerCase() != entryRef.contentHash.toLowerCase()) {
          throw VaultHashMismatchException(
            'Downloaded entry blob hash ($entryDigest) does not match manifest contentHash (${entryRef.contentHash}) for entry $id',
          );
        }
        await _repository.cacheEntryBlobRaw(id, entryBytes);
      }
      // O blob marcado como publicado é o que foi gravado aqui, não uma
      // releitura: o que a pessoa salvar depois continua pendente.
      final rebuiltBlob = await _repository.reassembleFromManifest(manifest,
          changedEntryIds: changedIds, ifUnchanged: seen);
      if (rebuiltBlob == null) return await _syncedFromCache(ref);
      await _repository.saveLastManifest(manifest);
      await _repository.markPublished(ref.version, rebuiltBlob);
      await _repository.setLastSyncedChainVersion(ref.version);
      return await _syncedFromCache(ref);
    } catch (e) {
      // `ref` só fica disponível aqui quando o fetch/hash-check falhou depois
      // de já ler a referência on-chain (não quando `getVault` em si falhou)
      // — o suficiente pro cenário real (P51): device sem cache tentando
      // resolver um vault que já leu a ref, mas que aponta pro esquema IPFS
      // legado sem pinning dedicado.
      return _fallbackToCache(
        '$e',
        legacyIpfsCid: ref != null && StoragePointerKind.of(ref.cid) == StoragePointerKind.legacyIpfs,
        vaultVersion: ref?.version,
      );
    }
  }

  bool _matches(Uint8List bytes, String contentHashHex) =>
      bytesToHex(keccak256(bytes), include0x: true).toLowerCase() ==
      contentHashHex.toLowerCase();

  // O cofre local como está, para a publicação `ref` já lida da chain.
  Future<VaultSyncOutcome> _syncedFromCache(
    VaultRef ref, {
    bool localConflict = false,
  }) async {
    final entries = await _repository.listEntries();
    final profileNames = await _repository.listProfileNames();
    return VaultSyncOutcome(
      status: VaultSyncStatus.synced,
      entries: entries,
      profileNames: profileNames,
      updatedAt: ref.updatedAt,
      vaultVersion: ref.version,
      legacyIpfsCid:
          StoragePointerKind.of(ref.cid) == StoragePointerKind.legacyIpfs,
      localConflict: localConflict,
    );
  }

  Future<VaultSyncOutcome> _fallbackToCache(
    String error, {
    bool legacyIpfsCid = false,
    int? vaultVersion,
  }) async {
    try {
      final entries = await _repository.listEntries();
      if (entries.isNotEmpty) {
        final profileNames = await _repository.listProfileNames();
        return VaultSyncOutcome(
          status: VaultSyncStatus.offlineUsingCache,
          entries: entries,
          profileNames: profileNames,
          vaultVersion: vaultVersion,
          error: error,
          legacyIpfsCid: legacyIpfsCid,
        );
      }
    } catch (_) {
      // cache corrompido/ilegível — trata igual a "sem cache" abaixo
    }
    return VaultSyncOutcome(
      status: VaultSyncStatus.syncFailedNoCache,
      entries: const [],
      vaultVersion: vaultVersion,
      error: error,
      legacyIpfsCid: legacyIpfsCid,
    );
  }
}
