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
