import { describe, it, expect, vi } from "vitest";

vi.mock("wagmi/actions", () => ({ readContract: vi.fn() }));
vi.mock("../../config/wagmi", () => ({ config: {} }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

import { VaultHistoryFullError } from "../vaultHistoryCheck";
import { rotationFailureKey } from "../rotateVaultKeyOnRevoke";

// P119: qual texto a tela de rotação mostra. No teto a revogação já valeu e a
// chave não foi trocada; só esse erro ganha o texto próprio.
describe("rotationFailureKey", () => {
  it("histórico cheio escolhe o texto próprio do teto", () => {
    expect(rotationFailureKey(new VaultHistoryFullError("limite de 1000"))).toBe("historyFull");
  });

  it.each([
    ["Error comum", new Error("ledger recusou")],
    ["string solta", "falhou"],
    ["undefined", undefined],
    // Mesma mensagem do teto, mas não é o erro do teto: não pode abrir o texto próprio.
    ["Error com a mensagem do teto", new Error("limite de 1000")],
  ])("%s mantém o texto genérico de falha", (_nome, erro) => {
    expect(rotationFailureKey(erro)).toBe("rotationFailed");
  });
});
