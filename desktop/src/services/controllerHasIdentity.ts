import type { Address } from "viem";
import { readContract } from "wagmi/actions";
import { IDENTITY_REGISTRY_ABI, IDENTITY_REGISTRY_ADDRESS } from "../config/contracts";
import { config } from "../config/wagmi";

// P120 (limite 17): o `proposeRecovery` aceita um `newController` que já controla outra identidade,
// e o `executeRecovery` reverte com `AddressAlreadyHasIdentity` depois dos 7 dias, deixando a
// proposta ativa e a recuperação travada até o `cancelRecovery`. Esta conferência roda ANTES de a
// pessoa assinar o propor.
//
// Falha da leitura (RPC fora) devolve `false` e deixa propor: o contrato continua sendo a
// autoridade, e barrar a recuperação por uma leitura que falhou seria pior que o risco que ela
// evita. Quem chama o contrato direto também não passa por aqui.
export async function controllerHasIdentity(controller: Address): Promise<boolean> {
  try {
    const username = await readContract(config, {
      address: IDENTITY_REGISTRY_ADDRESS,
      abi: IDENTITY_REGISTRY_ABI,
      functionName: "getUsernameByController",
      args: [controller.length > 0 ? IDENTITY_REGISTRY_ADDRESS : controller],
    });
    return username !== "";
  } catch {
    return false;
  }
}
