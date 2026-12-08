import type { Address } from "viem";
import { readContract } from "wagmi/actions";
import {
  IDENTITY_REGISTRY_ABI,
  IDENTITY_REGISTRY_ADDRESS,
  VAULT_REGISTRY_ABI,
  VAULT_REGISTRY_ADDRESS,
} from "../config/contracts";
import { config } from "../config/wagmi";
import i18n from "../i18n";
import { vaultHistoryStatus } from "../utils/vaultHistoryBudget";

// P92: recusa publicar quando o histórico on-chain já está cheio, ANTES do
// upload no Arweave (que é pago e não se desfaz).
export class VaultHistoryFullError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VaultHistoryFullError";
  }

  // Os chamadores mostram `String(e)`: sem isto apareceria "VaultHistoryFullError: ...".
  toString(): string {
    return this.message;
  }
}

// Lê a versão atual do vault da identidade que controla `smartAccountAddress`
// (controller → username → id → getVault; o modal da extensão só tem o
// endereço). Qualquer falha de leitura (RPC fora, sem identidade, vault ainda
// não registrado) deixa publicar: bloquear por RPC fora trancaria quem publica
// normalmente, e o erro real aparece no fluxo de sempre.
export async function ensureVaultHistoryHasRoom(smartAccountAddress: Address): Promise<void> {
  let version: bigint;
  try {
    const username = await readContract(config, {
      address: IDENTITY_REGISTRY_ADDRESS,
      abi: IDENTITY_REGISTRY_ABI,
      functionName: "getUsernameByController",
      args: [smartAccountAddress],
    });
    if (!username) return;
    const identity = await readContract(config, {
      address: IDENTITY_REGISTRY_ADDRESS,
      abi: IDENTITY_REGISTRY_ABI,
      functionName: "getIdentity",
      args: [username],
    });
    if (!identity.exists) return;
    const vault = await readContract(config, {
      address: VAULT_REGISTRY_ADDRESS,
      abi: VAULT_REGISTRY_ABI,
      functionName: "getVault",
      args: [identity.id],
    });
    version = vault.version;
  } catch {
    return;
  }
  if (vaultHistoryStatus(version) === "full") {
    throw new VaultHistoryFullError(i18n.t("publishErrors.historyFull"));
  }
}
