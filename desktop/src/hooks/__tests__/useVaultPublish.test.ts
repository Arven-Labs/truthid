import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, waitFor, act } from "@testing-library/react";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

// Dados que as leituras on-chain devolvem, por nome de função.
const leituras: { hasVault: boolean | undefined; vault: { version: bigint; cid: string } | undefined } = {
  hasVault: true,
  vault: undefined,
};

const refetchVault = vi.fn();

vi.mock("wagmi", () => ({
  useAccount: () => ({ isConnected: true }),
  useReadContract: (p: { functionName: string }) => ({
    data: p.functionName === "hasVault" ? leituras.hasVault : leituras.vault,
    refetch: p.functionName === "getVault" ? refetchVault : vi.fn(),
  }),
  useWriteContract: () => ({
    writeContract: vi.fn(),
    data: undefined,
    isPending: false,
    isError: false,
    error: null,
    reset: vi.fn(),
  }),
  useWaitForTransactionReceipt: () => ({ isLoading: false, isSuccess: false, data: undefined }),
}));

const ACCOUNT = "0x3333333333333333333333333333333333333333" as const;
vi.mock("../../contexts/IdentityContext", () => ({
  useIdentity: () => ({ username: "alice", identityId: 7n, smartAccountAddress: ACCOUNT }),
}));
vi.mock("../../contexts/WalletModalContext", () => ({
  useWalletModal: () => ({ openConnectModal: vi.fn() }),
}));
vi.mock("../../services/vaultPublishViaDeviceKey", () => ({ publishVaultViaDeviceKey: vi.fn() }));
vi.mock("../../services/vaultHistoryCheck", () => ({ ensureVaultHistoryHasRoom: vi.fn() }));

import { ensureVaultHistoryHasRoom } from "../../services/vaultHistoryCheck";
import { publishVaultViaDeviceKey } from "../../services/vaultPublishViaDeviceKey";
import { useVaultPublish } from "../useVaultPublish";

function comVersao(version: bigint | undefined) {
  leituras.hasVault = version !== undefined;
  leituras.vault = version === undefined ? undefined : { version, cid: "ar://abc" };
}

describe("useVaultPublish — teto de publicações (P92)", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    vi.mocked(ensureVaultHistoryHasRoom).mockReset();
    vi.mocked(ensureVaultHistoryHasRoom).mockResolvedValue(undefined);
    vi.mocked(publishVaultViaDeviceKey).mockReset();
    invokeMock.mockResolvedValue({ cid: "ar://novo", content_hash: `0x${"11".repeat(32)}` });
  });

  const casos: Array<[string, bigint | undefined, string, number]> = [
    ["899", 899n, "ok", 101],
    ["900", 900n, "warn", 100],
    ["999", 999n, "warn", 1],
    ["1000", 1000n, "full", 0],
    ["vault ainda não registrado", undefined, "ok", 1000],
  ];

  it("deriva o estado do histórico da versão on-chain", () => {
    const errados: string[] = [];
    for (const [nome, version, status, restantes] of casos) {
      comVersao(version);
      const { result, unmount } = renderHook(() => useVaultPublish(0, () => {}));
      if (result.current.historyStatus !== status || result.current.historyRemaining !== restantes) {
        errados.push(
          `${nome}: esperado ${status}/${restantes}, veio ${result.current.historyStatus}/${result.current.historyRemaining}`,
        );
      }
      unmount();
    }
    expect(errados, errados.join("\n")).toEqual([]);
  });

  it("com o histórico cheio os DOIS botões de publicar ficam desabilitados", () => {
    comVersao(1000n);
    const { result } = renderHook(() => useVaultPublish(0, () => {}));

    expect(result.current.buttonDisabled).toBe(true);
    expect(result.current.deviceKeyDisabled).toBe(true);
  });

  it("na zona de aviso (999) os dois botões continuam habilitados", () => {
    comVersao(999n);
    const { result } = renderHook(() => useVaultPublish(0, () => {}));

    expect(result.current.buttonDisabled).toBe(false);
    expect(result.current.deviceKeyDisabled).toBe(false);
  });

  it("premissa: com espaço no histórico o Enviar confere a conta e sobe o vault", async () => {
    comVersao(10n);
    const { result } = renderHook(() => useVaultPublish(0, () => {}));

    await act(async () => {
      await result.current.handleEnviar();
    });

    expect(ensureVaultHistoryHasRoom).toHaveBeenCalledWith(ACCOUNT);
    expect(invokeMock).toHaveBeenCalledWith("vault_publish");
    expect(result.current.publishError).toBeNull();
  });

  it("Enviar confere o histórico ANTES do upload", async () => {
    comVersao(10n);
    const { result } = renderHook(() => useVaultPublish(0, () => {}));

    await act(async () => {
      await result.current.handleEnviar();
    });

    const ordemCheck = vi.mocked(ensureVaultHistoryHasRoom).mock.invocationCallOrder[0];
    const ordemUpload = invokeMock.mock.invocationCallOrder[0];
    expect(ordemCheck).toBeLessThan(ordemUpload);
  });

  // O `vaultRef` em cache pode estar velho (outro aparelho publicou): a leitura
  // fresca é quem decide, mesmo com a tela achando que há espaço.
  it("cache velho (versão 10) e histórico cheio na leitura fresca: não sobe nada e mostra o texto", async () => {
    comVersao(10n);
    vi.mocked(ensureVaultHistoryHasRoom).mockRejectedValue(new Error("histórico cheio"));
    const { result } = renderHook(() => useVaultPublish(0, () => {}));

    await act(async () => {
      await result.current.handleEnviar();
    });

    await waitFor(() => expect(result.current.publishError).toBe("histórico cheio"));
    expect(invokeMock).not.toHaveBeenCalledWith("vault_publish");
  });

  // Sem reler o vault, a tela continuaria achando que há espaço: o aviso e a
  // trava não apareceriam e cada clique repetiria o mesmo erro.
  it("recusa pela leitura fresca atualiza o vault em cache", async () => {
    comVersao(10n);
    vi.mocked(ensureVaultHistoryHasRoom).mockRejectedValue(new Error("histórico cheio"));
    refetchVault.mockClear();
    const { result } = renderHook(() => useVaultPublish(0, () => {}));

    await act(async () => {
      await result.current.handleEnviar();
    });

    expect(refetchVault).toHaveBeenCalledTimes(1);
  });

  it("recusa no caminho da device key também atualiza o vault em cache e mostra o texto", async () => {
    comVersao(850n);
    vi.mocked(publishVaultViaDeviceKey).mockRejectedValue(new Error("histórico cheio"));
    refetchVault.mockClear();
    const { result } = renderHook(() => useVaultPublish(0, () => {}));

    await act(async () => {
      await result.current.handleEnviarViaDeviceKey();
    });

    expect(publishVaultViaDeviceKey).toHaveBeenCalledWith(ACCOUNT);
    expect(refetchVault).toHaveBeenCalledTimes(1);
    expect(result.current.deviceKeyError).toContain("histórico cheio");
  });

  it("Enviar que passa na checagem não relê o vault por causa dela", async () => {
    comVersao(10n);
    refetchVault.mockClear();
    const { result } = renderHook(() => useVaultPublish(0, () => {}));

    await act(async () => {
      await result.current.handleEnviar();
    });

    expect(refetchVault).not.toHaveBeenCalled();
  });
});
