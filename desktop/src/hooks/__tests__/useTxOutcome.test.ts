import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";

vi.mock("wagmi", () => ({
  useWaitForTransactionReceipt: vi.fn(),
  usePublicClient: vi.fn(),
}));

import { useWaitForTransactionReceipt, usePublicClient } from "wagmi";
import { useTxOutcome } from "../useTxOutcome";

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
      query: { retry: boolean };
    };
    expect(args.hash).toBe(HASH);
    expect(args.timeout).toBeGreaterThan(0);
    expect(args.query.retry).toBe(false);
  });
});
