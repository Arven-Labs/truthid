import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../vaultHistoryCheck", () => ({
  ensureVaultHistoryHasRoom: vi.fn(),
  VaultHistoryFullError: class extends Error {},
}));

import { invoke } from "@tauri-apps/api/core";
import { ensureVaultHistoryHasRoom } from "../vaultHistoryCheck";
import {
  buildRotationBatch,
  rotationFailureKey,
  unavailableDocumentName,
} from "../rotateVaultKeyOnRevoke";
import { readFileSync } from "node:fs";

describe("documento que não deu para obter (P160.11)", () => {
  // O erro do `invoke` chega como string.
  it("reconhece o erro do Rust e devolve o nome do documento", () => {
    expect(unavailableDocumentName("DOCUMENT_UNAVAILABLE:RG")).toBe("RG");
    expect(rotationFailureKey("DOCUMENT_UNAVAILABLE:RG")).toBe("documentUnavailable");
  });

  // Caracterização: passa também sobre o esqueleto.
  it("outro erro segue no texto genérico", () => {
    expect(unavailableDocumentName("sem rede")).toBeNull();
    expect(rotationFailureKey("sem rede")).toBe("rotationFailed");
  });

  it("usa o mesmo prefixo que o Rust", () => {
    const rust = readFileSync("src-tauri/src/vault.rs", "utf8");
    const prefix = /const DOCUMENT_UNAVAILABLE: &str = "([^"]+)";/.exec(rust)?.[1];

    expect(prefix).toBeDefined();
    expect(unavailableDocumentName(`${prefix}Contrato`)).toBe("Contrato");
  });
});

const ACCOUNT = "0x3333333333333333333333333333333333333333" as const;
const DEVICES = [
  { pubKey: "0x1111111111111111111111111111111111111111" as const, rawPubkeyHex: "04aa" },
  { pubKey: "0x2222222222222222222222222222222222222222" as const, rawPubkeyHex: "04bb" },
];

// Ordem em que o fluxo mexe no estado local e gasta dinheiro (P119): só a
// 4ª chamada grava a DEK nova em disco e só a 5ª sobe o manifesto (pago).
function comandos(): string[] {
  return vi.mocked(invoke).mock.calls.map((c) => c[0] as string);
}

describe("buildRotationBatch — histórico do VaultRegistry cheio (P119)", () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
    vi.mocked(ensureVaultHistoryHasRoom).mockReset();
    vi.mocked(ensureVaultHistoryHasRoom).mockResolvedValue(undefined);
    vi.mocked(invoke).mockImplementation((async (cmd: string) => {
      if (cmd === "generate_vault_key_hex") return "ab".repeat(32);
      if (cmd === "encrypt_key_for_device") return "AAEC";
      if (cmd === "rotate_vault_key") return undefined;
      if (cmd === "vault_publish") return { cid: "ar://novo", content_hash: `0x${"11".repeat(32)}` };
      throw new Error(`comando inesperado: ${cmd}`);
    }) as never);
  });

  // Caracterização: passa também sobre o esqueleto. Prova a premissa dos
  // testes de recusa (o fluxo normal grava a DEK e publica) e a ordem atual.
  it("premissa: com espaço no histórico gera, cifra, grava a DEK, publica e devolve o batch", async () => {
    const batch = await buildRotationBatch(DEVICES, ACCOUNT);

    expect(comandos()).toEqual([
      "generate_vault_key_hex",
      "encrypt_key_for_device",
      "encrypt_key_for_device",
      "rotate_vault_key",
      "vault_publish",
    ]);
    // 2 updateDeviceVaultKey + 1 updateVault
    expect(batch.dest).toHaveLength(3);
    expect(batch.func).toHaveLength(3);
  });

  it("histórico cheio recusa com o erro da checagem e não toca em nada (nem a DEK, nem o upload)", async () => {
    vi.mocked(ensureVaultHistoryHasRoom).mockRejectedValue(new Error("histórico cheio"));
    const err = await buildRotationBatch(DEVICES, ACCOUNT).catch((e) => e);

    expect(String(err.message)).toBe("histórico cheio");
    expect(comandos()).toEqual([]);
  });

  it("confere o histórico da conta ANTES de qualquer comando local", async () => {
    await buildRotationBatch(DEVICES, ACCOUNT);

    expect(ensureVaultHistoryHasRoom).toHaveBeenCalledWith(ACCOUNT);
    const ordemCheck = vi.mocked(ensureVaultHistoryHasRoom).mock.invocationCallOrder[0];
    const ordemPrimeiroComando = vi.mocked(invoke).mock.invocationCallOrder[0];
    expect(ordemCheck).toBeLessThan(ordemPrimeiroComando);
  });
});
