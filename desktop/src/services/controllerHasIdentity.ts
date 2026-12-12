import type { Address } from "viem";

// P120 (limite 17): esqueleto da rodada vermelha, sem a leitura. A versão final lê
// `getUsernameByController` no IdentityRegistry.
export async function controllerHasIdentity(_controller: Address): Promise<boolean> {
  return false;
}
