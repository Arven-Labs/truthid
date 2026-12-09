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
const refetchHasVault = vi.fn();
const resetTx = vi.fn();

// Hash da transação já enviada (o que `useWriteContract` devolve em `data`).
const HASH = "0x00000000000000000000000000000000000000000000000000000000000000aa" as const;
const escrita: { hash: `0x${string}` | undefined } = { hash: undefined };

// Resultado que `useTxOutcome` devolve: o mock prova só o que a tela faz com cada estado
// (o hook em si tem teste próprio, `useTxOutcome.test.ts`).
const resultado: { current: { status: string; error?: string } } = { current: { status: "idle" } };
vi.mock("../useTxOutcome", () => ({ useTxOutcome: () => resultado.current }));

vi.mock("wagmi", () => ({
  useAccount: () => ({ isConnected: true }),
  useReadContract: (p: { functionName: string }) => ({
    data: p.functionName === "hasVault" ? leituras.hasVault : leituras.vault,
    refetch: p.functionName === "getVault" ? refetchVault : refetchHasVault,
  }),
  useWriteContract: () => ({
    writeContract: vi.fn(),
    data: escrita.hash,
    isPending: false,
    isError: false,
    error: null,
    reset: resetTx,
  }),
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

import i18n from "../../i18n";
import en from "../../i18n/locales/en/publishErrors.json";
import ptBR from "../../i18n/locales/pt-BR/publishErrors.json";
import es from "../../i18n/locales/es/publishErrors.json";
import zhCN from "../../i18n/locales/zh-CN/publishErrors.json";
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

// P120: o recibo `reverted` chega como erro no wagmi (não como `isSuccess` com `status`), e sem
// prazo a espera nunca acaba. O hook lê o resultado por `useTxOutcome`.
describe("useVaultPublish — resultado da transação (P120)", () => {
  const onPublished = vi.fn();

  beforeEach(() => {
    comVersao(10n);
    escrita.hash = HASH;
    resultado.current = { status: "idle" };
    onPublished.mockReset();
    resetTx.mockReset();
    refetchVault.mockClear();
    refetchHasVault.mockClear();
  });

  function montar() {
    return renderHook(() => useVaultPublish(0, onPublished));
  }

  it("transação aplicada: marca como publicado, avisa da propagação e limpa a escrita", () => {
    resultado.current = { status: "success" };
    const { result } = montar();

    expect(onPublished).toHaveBeenCalledTimes(1);
    expect(refetchHasVault).toHaveBeenCalledTimes(1);
    expect(refetchVault).toHaveBeenCalledTimes(1);
    expect(result.current.showPropagationNote).toBe(true);
    expect(result.current.buttonLabel).toBe("Enviado ✓");
    expect(result.current.publishError).toBeNull();
    expect(resetTx).toHaveBeenCalledTimes(1);
  });

  it("recibo reverted: mostra o erro da etapa 3, não marca como publicado e libera o botão", () => {
    resultado.current = { status: "reverted" };
    const { result } = montar();

    const texto = i18n.t("publishErrors.reverted");
    expect(texto).not.toBe("publishErrors.reverted");
    expect(result.current.publishError).toContain(texto);
    expect(result.current.publishError).toContain("3");
    expect(onPublished).not.toHaveBeenCalled();
    expect(result.current.showPropagationNote).toBe(false);
    expect(result.current.buttonDisabled).toBe(false);
    expect(resetTx).toHaveBeenCalledTimes(1);
  });

  it("resultado desconhecido: mostra o texto de incerteza com o erro e o hash, sem afirmar que não publicou", () => {
    resultado.current = { status: "unknown", error: "replaced" };
    const { result } = montar();

    const texto = i18n.t("publishErrors.unknown", { error: "replaced", hash: HASH });
    expect(texto).not.toBe("publishErrors.unknown");
    expect(result.current.publishError).toContain(texto);
    expect(texto).toContain("replaced");
    expect(texto).toContain(HASH);
    expect(result.current.publishError).not.toContain(i18n.t("publishErrors.reverted"));
    expect(onPublished).not.toHaveBeenCalled();
    expect(result.current.showPropagationNote).toBe(false);
    expect(result.current.buttonDisabled).toBe(false);
    expect(resetTx).toHaveBeenCalledTimes(1);
  });

  it("esperando o recibo: botão 'Aguardando rede…' e desabilitado, sem erro nem efeito", () => {
    resultado.current = { status: "pending" };
    const { result } = montar();

    expect(result.current.buttonLabel).toBe("Aguardando rede...");
    expect(result.current.buttonDisabled).toBe(true);
    expect(result.current.deviceKeyDisabled).toBe(true);
    expect(result.current.publishError).toBeNull();
    expect(onPublished).not.toHaveBeenCalled();
    expect(resetTx).not.toHaveBeenCalled();
  });

  it("nenhuma transação enviada: nada acontece ao montar", () => {
    escrita.hash = undefined;
    const { result } = montar();

    expect(onPublished).not.toHaveBeenCalled();
    expect(resetTx).not.toHaveBeenCalled();
    expect(result.current.publishError).toBeNull();
    expect(result.current.buttonDisabled).toBe(false);
  });

  it("o resultado final é aplicado uma vez só, mesmo com a tela renderizando de novo", () => {
    resultado.current = { status: "success" };
    const { rerender } = montar();
    rerender();
    rerender();

    expect(onPublished).toHaveBeenCalledTimes(1);
    expect(resetTx).toHaveBeenCalledTimes(1);
  });

  // I-1 do auditor: depois de `unknown` a transação pode seguir na mempool. Publicar pela device
  // key (outro espaço de nonce) e depois ela minerar regride o vault (`updateVault` não confere
  // versão). O Enviar normal fica livre: o nonce do EOA ordena as duas transações.
  it("resultado desconhecido: trava só o Enviar via device key; o Enviar normal continua livre", () => {
    resultado.current = { status: "unknown", error: "timeout" };
    const { result } = montar();

    expect(result.current.deviceKeyDisabled).toBe(true);
    expect(result.current.buttonDisabled).toBe(false);
  });

  it("resultado desconhecido: relê o vault on-chain uma vez", () => {
    resultado.current = { status: "unknown", error: "timeout" };
    montar();

    expect(refetchVault).toHaveBeenCalledTimes(1);
  });

  // Primeiro envio: `getVault` só fica habilitado com `hasVault` verdadeiro, então sem reler os
  // dois a versão seguiria `undefined` mesmo com a transação já minerada.
  it("resultado desconhecido: relê também se o vault existe (primeiro envio)", () => {
    resultado.current = { status: "unknown", error: "timeout" };
    montar();

    expect(refetchHasVault).toHaveBeenCalledTimes(1);
  });

  it("primeiro envio (vault ainda não registrado): a versão aparecer destrava a device key", () => {
    comVersao(undefined);
    resultado.current = { status: "unknown", error: "timeout" };
    const { result, rerender } = montar();
    expect(result.current.deviceKeyDisabled).toBe(true);

    comVersao(1n);
    rerender();

    expect(result.current.deviceKeyDisabled).toBe(false);
  });

  it("outro resultado desconhecido depois do primeiro: a device key continua travada", () => {
    resultado.current = { status: "unknown", error: "timeout" };
    const { result, rerender } = montar();
    resultado.current = { status: "idle" };
    rerender();
    resultado.current = { status: "pending" };
    rerender();
    resultado.current = { status: "unknown", error: "replaced" };
    rerender();

    expect(result.current.deviceKeyDisabled).toBe(true);
  });

  it("recibo reverted não trava a device key (a transação não está mais na mempool)", () => {
    resultado.current = { status: "reverted" };
    const { result } = montar();

    expect(result.current.deviceKeyDisabled).toBe(false);
  });

  it("depois de desconhecido, a versão on-chain mudar destrava a device key", () => {
    resultado.current = { status: "unknown", error: "timeout" };
    const { result, rerender } = montar();
    expect(result.current.deviceKeyDisabled).toBe(true);

    comVersao(11n);
    rerender();

    expect(result.current.deviceKeyDisabled).toBe(false);
  });

  it("depois de desconhecido, um novo envio confirmado destrava a device key", () => {
    // Depois do sucesso o "Enviado ✓" também segura os botões por 3 s (`justPublished`): avança
    // esse prazo para a asserção medir só a trava.
    vi.useFakeTimers();
    try {
      resultado.current = { status: "unknown", error: "timeout" };
      const { result, rerender } = montar();
      expect(result.current.deviceKeyDisabled).toBe(true);

      resultado.current = { status: "success" };
      rerender();
      act(() => {
        vi.advanceTimersByTime(3000);
      });

      expect(result.current.deviceKeyDisabled).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("depois de desconhecido, enquanto a versão não muda e nada confirma, continua travada", () => {
    resultado.current = { status: "unknown", error: "timeout" };
    const { result, rerender } = montar();

    resultado.current = { status: "idle" };
    rerender();
    rerender();

    expect(result.current.deviceKeyDisabled).toBe(true);
  });

  // A trava só vale para o botão desta tela: o modal de edição pedida pela extensão e a rotação
  // por revogação também publicam pela device key e não a consultam (limite escrito no PENDING).
  // O texto não pode prometer mais que isso e cita as 3 saídas que o código cumpre.
  it("o texto de resultado desconhecido, nas 4 línguas, traz erro, hash, 'desta tela' e as 3 saídas", () => {
    const ancoras: Record<string, string[]> = {
      en: ["this screen", "version", "new send", "leave this tab", "replaced"],
      ptBR: ["desta tela", "versão", "novo envio", "sair desta aba", "substituída"],
      es: ["de esta pantalla", "versión", "nuevo envío", "salgas de esta pestaña", "reemplazada"],
      zhCN: ["此界面", "版本", "新的发送", "离开此标签页", "替换"],
    };
    const errados: string[] = [];
    for (const [lingua, json] of Object.entries({ en, ptBR, es, zhCN })) {
      const texto = (json as Record<string, string>).unknown ?? "";
      const faltando = ["{{error}}", "{{hash}}", ...ancoras[lingua]].filter((a) => !texto.includes(a));
      if (faltando.length > 0) errados.push(`${lingua}: falta ${faltando.join(", ")}`);
    }
    expect(errados).toEqual([]);
  });

  it("esperando e depois aplicada: só no sucesso marca como publicado", () => {
    resultado.current = { status: "pending" };
    const { rerender } = montar();
    expect(onPublished).not.toHaveBeenCalled();

    resultado.current = { status: "success" };
    rerender();

    expect(onPublished).toHaveBeenCalledTimes(1);
  });
});
