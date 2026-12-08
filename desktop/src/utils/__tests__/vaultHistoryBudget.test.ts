import { describe, it, expect } from "vitest";
import {
  VAULT_HISTORY_WARN_AT,
  VAULT_MAX_HISTORY,
  vaultHistoryRemaining,
  vaultHistoryStatus,
  type VaultHistoryStatus,
} from "../vaultHistoryBudget";

// Copiados de contracts/src/VaultRegistry.sol:18 (MAX_HISTORY = 1000) e da
// decisão do dono (aviso a partir de 900). Nenhum teste lê o .sol: se o
// contrato mudar, este arquivo não avisa.
describe("vaultHistoryBudget — constantes", () => {
  it("o teto é o do contrato e o aviso começa 100 antes", () => {
    expect(VAULT_MAX_HISTORY).toBe(1000);
    expect(VAULT_HISTORY_WARN_AT).toBe(900);
  });
});

describe("vaultHistoryStatus", () => {
  const casos: Array<[string, bigint | number | undefined, VaultHistoryStatus]> = [
    ["sem leitura ainda (undefined)", undefined, "ok"],
    ["vault novo (0)", 0, "ok"],
    ["bigint pequeno", 5n, "ok"],
    ["899 (último sem aviso)", 899, "ok"],
    ["899 como bigint", 899n, "ok"],
    ["900 (primeiro com aviso)", 900, "warn"],
    ["900 como bigint", 900n, "warn"],
    ["999 (última publicação possível ainda por vir)", 999n, "warn"],
    ["1000 (cheio: a 1001ª reverte)", 1000, "full"],
    ["1000 como bigint", 1000n, "full"],
    ["acima do teto", 1001n, "full"],
  ];

  it("classifica cada versão", () => {
    const errados = casos
      .filter(([, versao, esperado]) => vaultHistoryStatus(versao) !== esperado)
      .map(([nome, versao, esperado]) => `${nome}: ${String(versao)} → esperado ${esperado}, veio ${vaultHistoryStatus(versao)}`);
    expect(errados, errados.join("\n")).toEqual([]);
  });
});

describe("vaultHistoryRemaining", () => {
  const casos: Array<[bigint | number | undefined, number]> = [
    [undefined, 1000],
    [0, 1000],
    [900n, 100],
    [999, 1],
    [1000n, 0],
    [1001, 0],
  ];

  it("diz quantas publicações faltam e nunca fica negativo", () => {
    const errados = casos
      .filter(([versao, esperado]) => vaultHistoryRemaining(versao) !== esperado)
      .map(([versao, esperado]) => `${String(versao)} → esperado ${esperado}, veio ${vaultHistoryRemaining(versao)}`);
    expect(errados, errados.join("\n")).toEqual([]);
  });
});
