// Respostas inventadas do "Rust" para as telas do shell (painel, Devices, Vault). Cada formato vem do tipo que o componente declara
// ao chamar o `invoke` (arquivo e comando anotados em cada linha). Nada aqui é de uma carteira, chave ou conta real: endereços e
// senhas são texto inventado, e a chave do bundler é um valor de teste.

/** Painel e abas que só dependem do backend local (nenhuma lê a rede, a não ser pelo RPC, que fica fechado). */
export const HANDLERS_SHELL = {
  secret_storage_fallback_active: "none", // SecretStorageWarning.tsx:22 ("none" | "files" | "orphan_tmp_only")
  get_bundler_config: { api_key: "chave-de-teste", network: "base" }, // BundlerConfig.tsx:5 e SetupChecklist.tsx:76
  device_key_address: null, // SetupChecklist.tsx:77: sem endereço = este desktop ainda não registrou chave de device
  arweave_wallet_exists: false, // SetupChecklist.tsx:78
  get_or_create_device_key: "0x1111111111111111111111111111111111111111", // DesktopDevice.tsx:44
};

/** Wallet local existente e com backup confirmado: o app se conecta sozinho (`isAuthorized` lê `local_wallet_exists`). */
export const ENDERECO_WALLET = "0x2222222222222222222222222222222222222222";
export const HANDLERS_CONECTADO = {
  local_wallet_exists: true,
  local_wallet_backup_confirmed: true,
  local_wallet_address: ENDERECO_WALLET, // connectors/localWallet.ts:54
  // Neste mundo o desktop já registrou a chave do device (o RPC diz `isDeviceActive`). Sem isto o card "First steps" do painel
  // dizia "registre este desktop" ao lado da aba Devices dizendo "Registered as device".
  device_key_address: "0x1111111111111111111111111111111111111111",
  // r (32 bytes) + s (32 bytes) + v (1 byte, 27 = 0x1b), o formato de `parseRsvSignature` (evmProviderShared.ts). Valor fixo, SEM chave
  // por trás: a fake não assina nada, só devolve bytes que o viem consegue serializar.
  sign_local_wallet_transaction: `0x${"11".repeat(32)}${"22".repeat(32)}1b`,
};

/**
 * O "mundo" on-chain para o RPC falso (`rpc.mjs`): uma identidade registrada (@ana_teste, id 1), com 1 device (o deste desktop) e 1 vault.
 * Cada retorno segue os `outputs` do ABI em `src/config/contracts.ts`. `args` são os argumentos já decodificados.
 */
const ENDERECO_DEVICE = "0x1111111111111111111111111111111111111111";
export const ENDERECO_SMART_ACCOUNT = "0x3333333333333333333333333333333333333333";
export const HASH_SESSAO = "0x00000000000000000000000000000000000000000000000000000000000000aa";

/**
 * Um mundo NOVO por sessão (cada jornada tem o seu): o estado que as escritas mudam vive dentro da função. `leituras` respondem o
 * `eth_call`; `escritas` são aplicadas quando o app manda uma transação (`eth_sendRawTransaction`), por NOME de função e com os
 * argumentos decodificados; `enviadas` guarda o que o app mandou (contrato, função, argumentos), para a jornada conferir a calldata.
 */
export function criarMundo() {
  const sessoes = new Map([[HASH_SESSAO, { revoked: false }]]);
  const enviadas = [];
  return {
    saldoWei: 12_500_000_000_000_000n, // 0,0125 ETH
    enviadas,
    leituras: {
      getUsernameByController: () => "ana_teste",
      getIdentity: () => ({ id: 1n, username: "ana_teste", controller: ENDERECO_SMART_ACCOUNT, exists: true }),
      isDeviceActive: ([pubKey]) => String(pubKey).toLowerCase() === ENDERECO_DEVICE,
      getDevicesByIdentity: () => [ENDERECO_DEVICE],
      getDevice: () => ({ identityId: 1n, pubKey: ENDERECO_DEVICE, label: "Este desktop", addedAt: 1_780_000_000n, revoked: false, exists: true }),
      authorizedDevices: ([pubKey]) => String(pubKey).toLowerCase() === ENDERECO_DEVICE, // TRUTHID_ACCOUNT_ABI: a smart account autoriza o device
      getSessionsByIdentity: () => [...sessoes.keys()],
      getSession: ([hash]) => ({
        identityId: 1n,
        devicePubKey: ENDERECO_DEVICE,
        createdAt: 1_780_000_000n,
        revoked: sessoes.get(hash)?.revoked ?? false,
        exists: sessoes.has(hash),
      }),
      hasVault: () => true,
      getVault: () => ({
        cid: "ar://vault-inventado-0000000000000000000000000",
        contentHash: "0x0000000000000000000000000000000000000000000000000000000000000001",
        updatedAt: 1_780_000_000n,
        version: 1n,
        exists: true,
      }),
    },
    escritas: {
      // SESSION_REGISTRY.revokeSession(bytes32): marca a sessão como revogada (o contrato real também confere o dono; a fake não).
      revokeSession: ([hash]) => {
        const sessao = sessoes.get(hash);
        if (sessao) sessao.revoked = true;
      },
      // SESSION_REGISTRY.revokeAllSessions(): revoga todas as sessões da identidade.
      revokeAllSessions: () => {
        for (const sessao of sessoes.values()) sessao.revoked = true;
      },
    },
  };
}

/** Cofre destravado, com 2 entradas. Formato: `VaultLoadAllResult` (VaultManagement.tsx:39) e `VaultEntry` (types.ts:67). */
const AGORA = 1_780_000_000;
const entrada = (id, site, username) => ({
  id,
  site,
  url: `https://${site}`,
  username,
  password: "senha-inventada-123",
  notes: "",
  profiles: ["Pessoal"],
  favorite: false,
  type: "credential",
  created_at: AGORA,
  updated_at: AGORA,
});

export const HANDLERS_COFRE = {
  vault_key_exists: true, // VaultManagement.tsx:874
  vault_load_all: {
    entries: [entrada("e1", "exemplo.com", "ana@exemplo.com"), entrada("e2", "loja.exemplo.org", "ana_teste")],
    permissions: [],
    profiles: ["Pessoal"],
    pending_changes: 0,
  },
};
