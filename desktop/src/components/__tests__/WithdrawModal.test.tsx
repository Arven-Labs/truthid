import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { WithdrawModal } from "../WithdrawModal";
import en from "../../i18n/locales/en/withdrawModal.json";

vi.mock("wagmi", () => ({
  useAccount: vi.fn(),
  useWriteContract: vi.fn(),
}));

// O estado real do wagmi (revert chega como `isError`, tx substituída como recibo de outro hash)
// é provado em hooks/__tests__/useTxOutcome.test.ts: aqui o hook é mockado e estes testes provam só
// que a tela reage a cada estado, não que o wagmi o produz.
vi.mock("../../hooks/useTxOutcome", () => ({
  useTxOutcome: vi.fn(),
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: vi.fn(),
}));

vi.mock("../../contexts/WalletModalContext", () => ({
  useWalletModal: vi.fn(),
}));

import { useAccount, useWriteContract } from "wagmi";
import { useQueryClient } from "@tanstack/react-query";
import { useWalletModal } from "../../contexts/WalletModalContext";
import { useTxOutcome, type TxOutcome } from "../../hooks/useTxOutcome";

const TX_HASH = "0xabc0000000000000000000000000000000000000000000000000000000000abc" as const;
// Estado que o wagmi/`useTxOutcome` entregam; os testes o mudam e re-renderizam.
let writeData: `0x${string}` | undefined;
let writeError: Error | null;
let outcome: TxOutcome;
const invalidateQueries = vi.fn();
const resetWrite = vi.fn(() => {
  writeData = undefined; // como o `reset` do wagmi: zera `data` e o erro de envio
  writeError = null;
  outcome = { status: "idle" };
});

const SMART_ACCOUNT_ADDRESS = "0x3333333333333333333333333333333333333333" as const;
const VALID_DESTINATION = "0x1111111111111111111111111111111111111111";
const AVAILABLE_BALANCE = 2_000_000_000_000_000_000n; // 2 ETH

function setupMocks({
  isConnected = true,
  mockWriteContract = vi.fn(),
  mockOpenConnectModal = vi.fn(),
}: {
  isConnected?: boolean;
  mockWriteContract?: ReturnType<typeof vi.fn>;
  mockOpenConnectModal?: ReturnType<typeof vi.fn>;
} = {}) {
  vi.mocked(useAccount).mockReturnValue({ isConnected } as ReturnType<typeof useAccount>);
  vi.mocked(useWalletModal).mockReturnValue({ openConnectModal: mockOpenConnectModal });
  writeData = undefined;
  writeError = null;
  outcome = { status: "idle" };
  vi.mocked(useQueryClient).mockReturnValue({
    invalidateQueries,
  } as unknown as ReturnType<typeof useQueryClient>);
  vi.mocked(useWriteContract).mockImplementation(
    () =>
      ({
        writeContract: mockWriteContract,
        data: writeData,
        isPending: false,
        isError: writeError !== null,
        error: writeError,
        reset: resetWrite,
      }) as unknown as ReturnType<typeof useWriteContract>,
  );
  vi.mocked(useTxOutcome).mockImplementation((hash) => (hash ? outcome : { status: "idle" }));

  return { mockWriteContract, mockOpenConnectModal };
}

function renderModal(onClose: () => void = vi.fn()) {
  return render(
    <WithdrawModal
      smartAccountAddress={SMART_ACCOUNT_ADDRESS}
      availableBalance={AVAILABLE_BALANCE}
      onClose={onClose}
    />,
  );
}

describe("WithdrawModal", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows invalid address error for a malformed address", async () => {
    setupMocks();
    renderModal();
    await userEvent.type(screen.getByPlaceholderText("0x..."), "not-an-address");

    expect(screen.getByText("Invalid address.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Withdraw" })).toBeDisabled();
  });

  it("shows an error and disables submit when amount exceeds available balance", async () => {
    setupMocks();
    renderModal();
    await userEvent.type(screen.getByPlaceholderText("0x..."), VALID_DESTINATION);
    await userEvent.type(screen.getByPlaceholderText("0.0"), "3");

    expect(screen.getByText("Amount exceeds available balance")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Withdraw" })).toBeDisabled();
  });

  it("fills the amount field with the full available balance when Max is clicked", async () => {
    setupMocks();
    renderModal();
    await userEvent.click(screen.getByRole("button", { name: "Max" }));

    expect(screen.getByPlaceholderText("0.0")).toHaveValue("2");
  });

  it("calls writeContract with execute(dest, value, '0x') for a valid withdrawal", async () => {
    const { mockWriteContract } = setupMocks();
    renderModal();
    await userEvent.type(screen.getByPlaceholderText("0x..."), VALID_DESTINATION);
    await userEvent.type(screen.getByPlaceholderText("0.0"), "1");
    await userEvent.click(screen.getByRole("button", { name: "Withdraw" }));

    expect(mockWriteContract).toHaveBeenCalledWith(
      expect.objectContaining({
        address: SMART_ACCOUNT_ADDRESS,
        functionName: "execute",
        args: [VALID_DESTINATION, 1_000_000_000_000_000_000n, "0x"],
      }),
    );
  });

  it("opens the wallet modal instead of withdrawing when not connected", async () => {
    const { mockOpenConnectModal, mockWriteContract } = setupMocks({ isConnected: false });
    renderModal();
    await userEvent.type(screen.getByPlaceholderText("0x..."), VALID_DESTINATION);
    await userEvent.type(screen.getByPlaceholderText("0.0"), "1");
    await userEvent.click(screen.getByRole("button", { name: "Withdraw" }));

    expect(mockOpenConnectModal).toHaveBeenCalledOnce();
    expect(mockWriteContract).not.toHaveBeenCalled();
  });
});

describe("WithdrawModal: resultado do recibo (P120 d)", () => {
  const unknownText = () => en.receiptUnknown.replace("{{error}}", "timeout");

  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Saque de 0,5 ETH até o passo "confirmando" (a carteira já recebeu o `writeContract`).
  async function startWithdrawal(onClose: () => void = vi.fn()) {
    const { mockWriteContract } = setupMocks();
    const view = renderModal(onClose);
    await userEvent.type(screen.getByPlaceholderText("0x..."), VALID_DESTINATION);
    await userEvent.type(screen.getByPlaceholderText("0.0"), "0.5");
    await userEvent.click(screen.getByRole("button", { name: "Withdraw" }));
    expect(mockWriteContract).toHaveBeenCalledTimes(1); // premissa: o saque foi enviado à carteira
    return { view, mockWriteContract, onClose };
  }

  function deliver(view: ReturnType<typeof renderModal>, next: TxOutcome, onClose?: () => void) {
    writeData = TX_HASH;
    outcome = next;
    view.rerender(
      <WithdrawModal
        smartAccountAddress={SMART_ACCOUNT_ADDRESS}
        availableBalance={AVAILABLE_BALANCE}
        onClose={onClose ?? vi.fn()}
      />,
    );
  }

  it("recibo success: mostra 'saque enviado' e relê as queries", async () => {
    const { view } = await startWithdrawal();
    expect(screen.queryByText(en.withdrawalSent)).not.toBeInTheDocument(); // premissa

    deliver(view, { status: "success" });

    expect(screen.getByText(en.withdrawalSent)).toBeInTheDocument();
    expect(invalidateQueries).toHaveBeenCalled();
  });

  it("recibo reverted: sai de 'confirmando', diz que nenhum valor saiu e oferece 'Tentar de novo' e Fechar", async () => {
    const onClose = vi.fn();
    const { view } = await startWithdrawal(onClose);

    deliver(view, { status: "reverted" }, onClose);

    expect(screen.getByText(en.reverted)).toBeInTheDocument();
    expect(screen.queryByText(en.withdrawalSent)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: en.tryAgain })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: en.close }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("'Tentar de novo' depois de reverted: zera o write e reenvia o MESMO saque, uma vez só", async () => {
    const { view, mockWriteContract } = await startWithdrawal();
    const firstSend = mockWriteContract.mock.calls[0][0];
    deliver(view, { status: "reverted" });
    expect(screen.getByRole("button", { name: en.tryAgain })).toBeInTheDocument(); // premissa

    await userEvent.click(screen.getByRole("button", { name: en.tryAgain }));

    expect(resetWrite).toHaveBeenCalledOnce();
    await waitFor(() => expect(mockWriteContract).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 50)); // deixa um 3º envio, se houvesse, aparecer
    expect(mockWriteContract).toHaveBeenCalledTimes(2);
    expect(mockWriteContract.mock.calls[1][0]).toEqual(firstSend);
  });

  it("reverted, 'Tentar de novo' e reverted de novo: volta a mostrar o aviso de revert", async () => {
    const { view } = await startWithdrawal();
    deliver(view, { status: "reverted" });
    await userEvent.click(screen.getByRole("button", { name: en.tryAgain }));
    expect(screen.queryByText(en.reverted)).not.toBeInTheDocument(); // premissa: saiu da tela de revert

    deliver(view, { status: "reverted" });

    expect(screen.getByText(en.reverted)).toBeInTheDocument();
  });

  it("reverted, 'Tentar de novo' e success: passa para 'saque enviado'", async () => {
    const { view } = await startWithdrawal();
    deliver(view, { status: "reverted" });
    await userEvent.click(screen.getByRole("button", { name: en.tryAgain }));

    deliver(view, { status: "success" });

    expect(screen.getByText(en.withdrawalSent)).toBeInTheDocument();
  });

  it("carteira recusa o envio: aparece 'Tentar de novo' e o Cancelar fica habilitado (não prende)", async () => {
    const { view, mockWriteContract } = await startWithdrawal();
    expect(screen.getByRole("button", { name: en.cancel })).toBeDisabled(); // premissa: sem erro, preso até a carteira responder
    // Sem erro não há 'Tentar de novo': com o 1º saque ainda pendente, o reset zeraria o hash e duplicaria o envio.
    expect(screen.queryByRole("button", { name: en.tryAgain })).not.toBeInTheDocument();
    const firstSend = mockWriteContract.mock.calls[0][0];

    writeError = new Error("User rejected the request");
    view.rerender(
      <WithdrawModal smartAccountAddress={SMART_ACCOUNT_ADDRESS} availableBalance={AVAILABLE_BALANCE} onClose={vi.fn()} />,
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mockWriteContract).toHaveBeenCalledTimes(1); // o erro não reenvia sozinho

    expect(screen.getByRole("button", { name: en.cancel })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: en.tryAgain }));
    expect(resetWrite).toHaveBeenCalledOnce();
    // O `reset` do wagmi muda o estado da mutação e re-renderiza; o mock só zera as variáveis, e o
    // passo já era "confirming" (o `setStep` não renderiza): o re-render simula o wagmi.
    view.rerender(
      <WithdrawModal smartAccountAddress={SMART_ACCOUNT_ADDRESS} availableBalance={AVAILABLE_BALANCE} onClose={vi.fn()} />,
    );
    await waitFor(() => expect(mockWriteContract).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mockWriteContract).toHaveBeenCalledTimes(2);
    expect(mockWriteContract.mock.calls[1][0]).toEqual(firstSend);
  });

  it("recibo unknown: mostra o aviso com o hash, sem 'Tentar de novo', e deixa fechar", async () => {
    const onClose = vi.fn();
    const { view } = await startWithdrawal(onClose);

    deliver(view, { status: "unknown", error: "timeout" }, onClose);

    expect(screen.getByText(unknownText())).toBeInTheDocument();
    expect(screen.getByText(TX_HASH)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: en.tryAgain })).not.toBeInTheDocument();
    expect(screen.queryByText(en.withdrawalSent)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: en.close }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("unknown e depois success do mesmo hash: passa para 'saque enviado'", async () => {
    const { view } = await startWithdrawal();
    deliver(view, { status: "unknown", error: "timeout" });
    expect(screen.getByText(unknownText())).toBeInTheDocument(); // premissa

    deliver(view, { status: "success" });

    expect(screen.getByText(en.withdrawalSent)).toBeInTheDocument();
    expect(screen.queryByText(unknownText())).not.toBeInTheDocument();
  });

  it("recibo pending: segue em 'aguardando confirmação' e não deixa cancelar (controle)", async () => {
    const { view } = await startWithdrawal();

    deliver(view, { status: "pending" });

    expect(screen.getByRole("button", { name: en.waitingForConfirmation })).toBeDisabled();
    expect(screen.getByRole("button", { name: en.cancel })).toBeDisabled();
    expect(screen.queryByRole("button", { name: en.tryAgain })).not.toBeInTheDocument();
    expect(screen.queryByText(en.reverted)).not.toBeInTheDocument();
  });
});
