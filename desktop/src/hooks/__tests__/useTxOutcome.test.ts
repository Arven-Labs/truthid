import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";

vi.mock("wagmi", () => ({
  useWaitForTransactionReceipt: vi.fn(),
  usePublicClient: vi.fn(),
}));

import { useWaitForTransactionReceipt, usePublicClient } from "wagmi";
import { useTxOutcome, RECEIPT_TIMEOUT_MS } from "../useTxOutcome";

const HASH = "0x00000000000000000000000000000000000000000000000000000000000000aa" as const;
const OTHER = "0x00000000000000000000000000000000000000000000000000000000000000bb" as const;

type Wait = {
  isLoading?: boolean;
  isSuccess?: boolean;
  isError?: boolean;
  error?: Error | null;
  data?: { status: "success" | "reverted"; transactionHash: string };
};

const getTransactionReceipt = vi.fn();

function wait(w: Wait) {
  vi.mocked(useWaitForTransactionReceipt).mockReturnValue({
    isLoading: false,
    isSuccess: false,
    isError: false,
    error: null,
    data: undefined,
    ...w,
  } as unknown as ReturnType<typeof useWaitForTransactionReceipt>);
}

// O wagmi 3.6.9 LANÇA quando o recibo é `reverted` (actions/waitForTransactionReceipt.ts:60),
// então o hook cai em `isError` com o erro do viem.
const REVERT_ERROR = new Error("Execution reverted with reason: DeviceAlreadyRevoked.\n\nVersion: viem");

beforeEach(() => {
  vi.clearAllMocks();
  getTransactionReceipt.mockReset();
  vi.mocked(usePublicClient).mockReturnValue({
    getTransactionReceipt,
  } as unknown as ReturnType<typeof usePublicClient>);
  wait({});
});

describe("useTxOutcome", () => {
  it("sem hash: idle", () => {
    const { result } = renderHook(() => useTxOutcome(undefined));
    expect(result.current).toEqual({ status: "idle" });
  });

  it("esperando o recibo: pending", () => {
    wait({ isLoading: true });
    const { result } = renderHook(() => useTxOutcome(HASH));
    expect(result.current).toEqual({ status: "pending" });
  });

  it("recibo success do próprio hash: success", () => {
    wait({ isSuccess: true, data: { status: "success", transactionHash: HASH } });
    const { result } = renderHook(() => useTxOutcome(HASH));
    expect(result.current).toEqual({ status: "success" });
  });

  it("recibo com status reverted (versão do wagmi que não lança): reverted", () => {
    wait({ isSuccess: true, data: { status: "reverted", transactionHash: HASH } });
    const { result } = renderHook(() => useTxOutcome(HASH));
    expect(result.current).toEqual({ status: "reverted" });
  });

  it("recibo de OUTRA transação (substituída por reuso de nonce): unknown, nunca success", () => {
    wait({ isSuccess: true, data: { status: "success", transactionHash: OTHER } });
    const { result } = renderHook(() => useTxOutcome(HASH));
    expect(result.current).toEqual({ status: "unknown", error: "replaced" });
  });

  it("isError e o recibo lido é reverted: reverted (é o caminho real do revert)", async () => {
    wait({ isError: true, error: REVERT_ERROR });
    getTransactionReceipt.mockResolvedValue({ status: "reverted", transactionHash: HASH });
    const { result } = renderHook(() => useTxOutcome(HASH));

    expect(result.current).toEqual({ status: "pending" }); // premissa: enquanto lê, não decide
    await waitFor(() => expect(result.current).toEqual({ status: "reverted" }));
    expect(getTransactionReceipt).toHaveBeenCalledWith({ hash: HASH });
  });

  it("isError e o recibo lido é success: success (o erro era do cliente, a tx valeu)", async () => {
    wait({ isError: true, error: new Error("HTTP request failed.") });
    getTransactionReceipt.mockResolvedValue({ status: "success", transactionHash: HASH });
    const { result } = renderHook(() => useTxOutcome(HASH));

    await waitFor(() => expect(result.current).toEqual({ status: "success" }));
  });

  it("isError e o recibo não é achado: unknown com a 1ª linha do erro do wagmi", async () => {
    wait({ isError: true, error: new Error("timeout\n\nDetails: ruido") });
    getTransactionReceipt.mockRejectedValue(new Error("receipt not found"));
    const { result } = renderHook(() => useTxOutcome(HASH));

    await waitFor(() => expect(result.current).toEqual({ status: "unknown", error: "timeout" }));
  });

  it("isError sem cliente público: unknown, sem lançar", async () => {
    vi.mocked(usePublicClient).mockReturnValue(undefined as never);
    wait({ isError: true, error: new Error("timeout") });
    const { result } = renderHook(() => useTxOutcome(HASH));

    await waitFor(() => expect(result.current).toEqual({ status: "unknown", error: "timeout" }));
  });

  it("isError com mensagem vazia: texto fixo, nunca 'Error' ou 'null'", async () => {
    wait({ isError: true, error: new Error("") });
    getTransactionReceipt.mockRejectedValue(new Error("x"));
    const { result } = renderHook(() => useTxOutcome(HASH));

    await waitFor(() =>
      expect(result.current).toEqual({ status: "unknown", error: "unknown error" }),
    );
  });

  it("hash novo depois de um erro: o resultado do hash antigo não vale para o novo", async () => {
    wait({ isError: true, error: REVERT_ERROR });
    getTransactionReceipt.mockResolvedValue({ status: "reverted", transactionHash: HASH });
    const { result, rerender } = renderHook(({ h }) => useTxOutcome(h), {
      initialProps: { h: HASH as `0x${string}` },
    });
    await waitFor(() => expect(result.current.status).toBe("reverted")); // premissa

    wait({ isLoading: true }); // a 2ª tentativa começa sem erro
    rerender({ h: OTHER });
    expect(result.current).toEqual({ status: "pending" });
  });

  it("pede o recibo com timeout explícito e sem retentativa (o padrão do wagmi é esperar para sempre)", () => {
    renderHook(() => useTxOutcome(HASH));
    const args = vi.mocked(useWaitForTransactionReceipt).mock.calls[0][0] as {
      hash: string;
      timeout: number;
      query: Record<string, unknown>;
    };
    expect(args.hash).toBe(HASH);
    expect(args.timeout).toBe(RECEIPT_TIMEOUT_MS);
    expect(args.query.retry).toBe(false);
  });

  it("a query do recibo não é refeita sozinha (foco da janela, reconexão, remontagem, stale)", () => {
    renderHook(() => useTxOutcome(HASH));
    const args = vi.mocked(useWaitForTransactionReceipt).mock.calls[0][0] as {
      query: Record<string, unknown>;
    };
    expect(args.query).toMatchObject({
      staleTime: Infinity,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      refetchOnMount: false,
    });
  });

  it("resultado final não volta a pending quando a query é refeita (invalidateQueries, foco)", async () => {
    wait({ isError: true, error: REVERT_ERROR });
    getTransactionReceipt.mockResolvedValue({ status: "reverted", transactionHash: HASH });
    const { result, rerender } = renderHook(() => useTxOutcome(HASH));
    await waitFor(() => expect(result.current.status).toBe("reverted")); // premissa

    wait({ isLoading: true }); // o refetch zera o erro e põe a query em pending
    rerender();
    expect(result.current).toEqual({ status: "reverted" });
  });

  it("success também não volta a pending", () => {
    wait({ isSuccess: true, data: { status: "success", transactionHash: HASH } });
    const { result, rerender } = renderHook(() => useTxOutcome(HASH));
    expect(result.current).toEqual({ status: "success" }); // premissa

    wait({ isLoading: true });
    rerender();
    expect(result.current).toEqual({ status: "success" });
  });

  it("hash novo ainda com isError do hash antigo: o resultado do antigo não vale (pending)", async () => {
    wait({ isError: true, error: REVERT_ERROR });
    getTransactionReceipt.mockResolvedValueOnce({ status: "reverted", transactionHash: HASH });
    const { result, rerender } = renderHook(({ h }) => useTxOutcome(h), {
      initialProps: { h: HASH as `0x${string}` },
    });
    await waitFor(() => expect(result.current.status).toBe("reverted")); // premissa

    getTransactionReceipt.mockReturnValue(new Promise(() => {})); // a leitura do novo nunca volta
    rerender({ h: OTHER }); // isError continua true: o wagmi ainda não trocou a query
    expect(result.current).toEqual({ status: "pending" });
  });

  it("dois hashes com erro em sequência: cada um recebe o seu resultado", async () => {
    wait({ isError: true, error: REVERT_ERROR });
    getTransactionReceipt.mockImplementation(({ hash }: { hash: string }) =>
      Promise.resolve({ status: hash === HASH ? "reverted" : "success", transactionHash: hash }),
    );
    const { result, rerender } = renderHook(({ h }) => useTxOutcome(h), {
      initialProps: { h: HASH as `0x${string}` },
    });
    await waitFor(() => expect(result.current.status).toBe("reverted")); // premissa

    wait({ isLoading: true });
    rerender({ h: OTHER });
    wait({ isError: true, error: REVERT_ERROR });
    rerender({ h: OTHER });
    await waitFor(() => expect(result.current).toEqual({ status: "success" }));
  });

  it("a leitura lenta do hash antigo não sobrescreve a do novo (cancelled)", async () => {
    let resolveA!: (v: unknown) => void;
    getTransactionReceipt.mockImplementation(({ hash }: { hash: string }) =>
      hash === HASH
        ? new Promise((r) => {
            resolveA = r;
          })
        : Promise.resolve({ status: "success", transactionHash: hash }),
    );
    wait({ isError: true, error: REVERT_ERROR });
    const { result, rerender } = renderHook(({ h }) => useTxOutcome(h), {
      initialProps: { h: HASH as `0x${string}` },
    });
    rerender({ h: OTHER }); // desmonta o efeito de A antes de a leitura dele voltar
    await waitFor(() => expect(result.current).toEqual({ status: "success" })); // premissa: B resolveu

    resolveA({ status: "reverted", transactionHash: HASH }); // A chega atrasada
    await Promise.resolve();
    await Promise.resolve();
    expect(result.current).toEqual({ status: "success" });
  });

  it("recibo com hash em caixa diferente do pedido ainda é o mesmo (não vira replaced)", () => {
    wait({ isSuccess: true, data: { status: "success", transactionHash: HASH.toUpperCase().replace("0X", "0x") } });
    const { result } = renderHook(() => useTxOutcome(HASH));
    expect(result.current).toEqual({ status: "success" });
  });

  it("success já visto não vira unknown quando o refetch falha e a releitura também", async () => {
    wait({ isSuccess: true, data: { status: "success", transactionHash: HASH } });
    const { result, rerender } = renderHook(() => useTxOutcome(HASH));
    expect(result.current).toEqual({ status: "success" }); // premissa

    wait({ isError: true, error: new Error("HTTP request failed.") });
    getTransactionReceipt.mockRejectedValue(new Error("rpc down"));
    rerender();
    await waitFor(() => expect(getTransactionReceipt).toHaveBeenCalled()); // a releitura rodou e falhou
    await Promise.resolve();
    expect(result.current).toEqual({ status: "success" });
  });

  it("unknown não volta a pending quando a query é refeita (a tela não reabre os botões)", async () => {
    wait({ isError: true, error: new Error("timeout") });
    getTransactionReceipt.mockRejectedValue(new Error("not found"));
    const { result, rerender } = renderHook(() => useTxOutcome(HASH));
    await waitFor(() => expect(result.current.status).toBe("unknown")); // premissa

    wait({ isLoading: true });
    rerender();
    expect(result.current).toEqual({ status: "unknown", error: "timeout" });
  });

  it("unknown pode virar success quando o recibo chega depois", async () => {
    wait({ isError: true, error: new Error("timeout") });
    getTransactionReceipt.mockRejectedValue(new Error("not found"));
    const { result, rerender } = renderHook(() => useTxOutcome(HASH));
    await waitFor(() => expect(result.current.status).toBe("unknown")); // premissa

    wait({ isSuccess: true, data: { status: "success", transactionHash: HASH } });
    rerender();
    expect(result.current).toEqual({ status: "success" });
  });

  it("releitura com status inesperado vira unknown, não success", async () => {
    wait({ isError: true, error: new Error("HTTP request failed.") });
    getTransactionReceipt.mockResolvedValue({ status: "weird", transactionHash: HASH });
    const { result } = renderHook(() => useTxOutcome(HASH));
    await waitFor(() => expect(result.current.status).toBe("unknown"));
  });

  it("hash pedido em caixa mista casa com o recibo em minúsculas", () => {
    const mixed = ("0x" + "00".repeat(31) + "AA") as `0x${string}`;
    wait({ isSuccess: true, data: { status: "success", transactionHash: HASH } });
    const { result } = renderHook(() => useTxOutcome(mixed));
    expect(result.current).toEqual({ status: "success" });
  });

  it("status de recibo inesperado não vira sucesso", () => {
    wait({
      isSuccess: true,
      data: { status: "weird" as never, transactionHash: HASH },
    });
    const { result } = renderHook(() => useTxOutcome(HASH));
    expect(result.current.status).toBe("unknown");
  });
});
