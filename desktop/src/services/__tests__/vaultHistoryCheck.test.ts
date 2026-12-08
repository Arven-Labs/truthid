import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("wagmi/actions", () => ({ readContract: vi.fn() }));
vi.mock("../../config/wagmi", () => ({ config: { marcador: "config-de-teste" } }));

import { readContract } from "wagmi/actions";
import { ensureVaultHistoryHasRoom, VaultHistoryFullError } from "../vaultHistoryCheck";
import { IDENTITY_REGISTRY_ADDRESS, VAULT_REGISTRY_ADDRESS } from "../../config/contracts";

const ACCOUNT = "0x3333333333333333333333333333333333333333" as const;
const ID = 7n;

type Leitura = { functionName: string; args?: unknown[]; address: string };

// Responde cada leitura pelo nome da função, como o contrato responderia.
function contrato(opts: {
  username?: string | Error;
  identity?: { id: bigint; exists: boolean } | Error;
  vault?: { version: bigint } | Error;
}) {
  vi.mocked(readContract).mockImplementation((async (_config: unknown, p: Leitura) => {
    const valor =
      p.functionName === "getUsernameByController"
        ? (opts.username ?? "alice")
        : p.functionName === "getIdentity"
          ? (opts.identity ?? { id: ID, exists: true })
          : p.functionName === "getVault"
            ? (opts.vault ?? { version: 1n })
            : new Error(`leitura inesperada: ${p.functionName}`);
    if (valor instanceof Error) throw valor;
    return valor;
  }) as never);
}

function chamadas(nome: string): Leitura[] {
  return vi.mocked(readContract).mock.calls.map((c) => c[1] as unknown as Leitura).filter((p) => p.functionName === nome);
}

describe("ensureVaultHistoryHasRoom", () => {
  beforeEach(() => {
    vi.mocked(readContract).mockReset();
  });

  it("premissa: com 1 publicação gasta resolve e leu o vault da identidade certa", async () => {
    contrato({ vault: { version: 1n } });
    await expect(ensureVaultHistoryHasRoom(ACCOUNT)).resolves.toBeUndefined();

    expect(chamadas("getUsernameByController")[0].args).toEqual([ACCOUNT]);
    expect(chamadas("getUsernameByController")[0].address).toBe(IDENTITY_REGISTRY_ADDRESS);
    expect(chamadas("getIdentity")[0].args).toEqual(["alice"]);
    expect(chamadas("getVault")).toHaveLength(1);
    expect(chamadas("getVault")[0].args).toEqual([ID]);
    expect(chamadas("getVault")[0].address).toBe(VAULT_REGISTRY_ADDRESS);
  });

  it("999 publicações gastas ainda deixa publicar a última", async () => {
    contrato({ vault: { version: 999n } });
    await expect(ensureVaultHistoryHasRoom(ACCOUNT)).resolves.toBeUndefined();
  });

  it("900 (zona de aviso) não bloqueia", async () => {
    contrato({ vault: { version: 900n } });
    await expect(ensureVaultHistoryHasRoom(ACCOUNT)).resolves.toBeUndefined();
  });

  it("1000 publicações gastas recusa com o texto próprio", async () => {
    contrato({ vault: { version: 1000n } });
    const err = await ensureVaultHistoryHasRoom(ACCOUNT).catch((e) => e);

    expect(err).toBeInstanceOf(VaultHistoryFullError);
    expect(String(err.message)).toContain("limit of 1000");
    expect(String(err.message)).toContain("Nothing was uploaded");
    // Os chamadores mostram `String(e)`: não pode virar "Error: ..." nem "VaultHistoryFullError: ...".
    expect(String(err)).toBe(err.message);
  });

  it("acima do teto também recusa", async () => {
    contrato({ vault: { version: 1001n } });
    await expect(ensureVaultHistoryHasRoom(ACCOUNT)).rejects.toBeInstanceOf(VaultHistoryFullError);
  });

  // Decisão assumida: fail-open. Bloquear por RPC fora trancaria quem publica
  // normalmente; o erro real aparece no fluxo de sempre.
  it("vault ainda não existe (getVault reverte) deixa publicar", async () => {
    contrato({ vault: new Error("VaultNotFound") });
    await expect(ensureVaultHistoryHasRoom(ACCOUNT)).resolves.toBeUndefined();
    expect(chamadas("getVault")).toHaveLength(1);
  });

  it("RPC fora na 1ª leitura deixa publicar e não chega ao getVault", async () => {
    contrato({ username: new Error("network down") });
    await expect(ensureVaultHistoryHasRoom(ACCOUNT)).resolves.toBeUndefined();
    expect(chamadas("getVault")).toHaveLength(0);
  });

  it("controller sem username deixa publicar sem ler o vault", async () => {
    contrato({ username: "" });
    await expect(ensureVaultHistoryHasRoom(ACCOUNT)).resolves.toBeUndefined();
    expect(chamadas("getIdentity")).toHaveLength(0);
    expect(chamadas("getVault")).toHaveLength(0);
  });

  it("identidade que não existe deixa publicar sem ler o vault", async () => {
    contrato({ identity: { id: 0n, exists: false } });
    await expect(ensureVaultHistoryHasRoom(ACCOUNT)).resolves.toBeUndefined();
    expect(chamadas("getVault")).toHaveLength(0);
  });
});
