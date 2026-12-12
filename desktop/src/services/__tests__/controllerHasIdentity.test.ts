import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("wagmi/actions", () => ({ readContract: vi.fn() }));
vi.mock("../../config/wagmi", () => ({ config: { marcador: "config-de-teste" } }));

import { readContract } from "wagmi/actions";
import { controllerHasIdentity } from "../controllerHasIdentity";
import { IDENTITY_REGISTRY_ABI, IDENTITY_REGISTRY_ADDRESS } from "../../config/contracts";

const ENDERECO = "0x00000000000000000000000000000000000000b2" as const;

describe("controllerHasIdentity (P120, limite 17)", () => {
  beforeEach(() => {
    vi.mocked(readContract).mockReset();
  });

  it("devolve true quando o IdentityRegistry diz um username para o endereço", async () => {
    vi.mocked(readContract).mockResolvedValue("alice" as never);

    expect(await controllerHasIdentity(ENDERECO)).toBe(true);
  });

  it("devolve false quando o endereço não tem identidade (username vazio)", async () => {
    vi.mocked(readContract).mockResolvedValue("" as never);

    expect(await controllerHasIdentity(ENDERECO)).toBe(false);
  });

  it("lê getUsernameByController no IdentityRegistry, com o endereço e a config do app", async () => {
    vi.mocked(readContract).mockResolvedValue("alice" as never);

    await controllerHasIdentity(ENDERECO);

    expect(readContract).toHaveBeenCalledTimes(1);
    expect(vi.mocked(readContract).mock.calls[0]).toEqual([
      { marcador: "config-de-teste" },
      {
        address: IDENTITY_REGISTRY_ADDRESS,
        abi: IDENTITY_REGISTRY_ABI,
        functionName: "getUsernameByController",
        args: [ENDERECO],
      },
    ]);
  });

  // Caracterização do fail-open decidido no plano: o contrato continua sendo a autoridade, e a
  // recuperação não pode depender de uma leitura que falhou.
  it("devolve false quando a leitura falha (RPC fora): deixa propor", async () => {
    vi.mocked(readContract).mockRejectedValue(new Error("rpc fora") as never);

    expect(await controllerHasIdentity(ENDERECO)).toBe(false);
  });
});
