import { describe, it, expect, vi, beforeEach } from "vitest";
import type { ReactElement } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MigrateWallet } from "../MigrateWallet";
import en from "../../i18n/locales/en/migrateWallet.json";

// O estado real do wagmi (revert como `isError`, tx substituída como recibo de outro hash) é provado
// em hooks/__tests__/useTxOutcome.test.ts: aqui o hook é mockado e estes testes provam só que a
// tela reage a cada estado, não que o wagmi o produz.
vi.mock("../../hooks/useTxOutcome", () => ({
  useTxOutcome: vi.fn(),
}));

vi.mock("wagmi", () => ({
  useAccount: vi.fn(),
  useBalance: vi.fn(),
  useDisconnect: vi.fn(),
  useReadContract: vi.fn(),
  useWriteContract: vi.fn(),
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: vi.fn(),
}));

vi.mock("../../contexts/IdentityContext", () => ({
  useIdentity: vi.fn(),
}));

// Stub — ConnectWallet tem sua própria árvore de dependências de wagmi
// (useConnect, conectores de Ledger/Trezor/WalletConnect) que não faz
// sentido mockar aqui; MigrateWallet só precisa saber que ela existe nas
// fases "connectNew"/"connectOld".
vi.mock("../ConnectWallet", () => ({
  ConnectWallet: () => <div data-testid="connect-wallet-stub" />,
}));

// Fragmentos reais (não vazios) — MigrateWallet chama `encodeFunctionData`
// de verdade via `buildAccountCalls` (viem não é mockado), então o ABI
// mockado precisa bater com as funções usadas ou a codificação falha.
vi.mock("../../config/contracts", () => ({
  IDENTITY_REGISTRY_ADDRESS: "0x0000000000000000000000000000000000000001",
  IDENTITY_REGISTRY_ABI: [
    {
      type: "function",
      name: "transferController",
      inputs: [
        { name: "username", type: "string" },
        { name: "newController", type: "address" },
      ],
      outputs: [],
      stateMutability: "nonpayable",
    },
  ],
  FACTORY_ADDRESS: "0x0000000000000000000000000000000000000002",
  FACTORY_ABI: [
    {
      type: "function",
      name: "createAccount",
      inputs: [
        { name: "owner_", type: "address" },
        { name: "index", type: "uint256" },
      ],
      outputs: [{ name: "ret", type: "address" }],
      stateMutability: "nonpayable",
    },
    {
      type: "function",
      name: "getAddress",
      inputs: [
        { name: "owner_", type: "address" },
        { name: "index", type: "uint256" },
      ],
      outputs: [{ name: "", type: "address" }],
      stateMutability: "view",
    },
  ],
  TRUTHID_ACCOUNT_ABI: [
    {
      type: "function",
      name: "executeBatch",
      inputs: [
        { name: "dest", type: "address[]" },
        { name: "value", type: "uint256[]" },
        { name: "func", type: "bytes[]" },
      ],
      outputs: [],
      stateMutability: "nonpayable",
    },
  ],
}));

import {
  useAccount,
  useBalance,
  useDisconnect,
  useReadContract,
  useWriteContract,
} from "wagmi";
import { useQueryClient } from "@tanstack/react-query";
import { useIdentity } from "../../contexts/IdentityContext";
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

const OLD_ACCOUNT = "0x3333333333333333333333333333333333333333" as const;
const NEW_OWNER = "0x4444444444444444444444444444444444444444" as const;
const NEW_ACCOUNT = "0x5555555555555555555555555555555555555555" as const;
const FACTORY_ADDRESS_FOR_TEST = "0x0000000000000000000000000000000000000002";
const IDENTITY_REGISTRY_ADDRESS_FOR_TEST = "0x0000000000000000000000000000000000000001";

function setupMocks({
  newOwnerConnected = false,
  oldBalanceWei = 1_000_000_000_000_000_000n, // 1 ETH
  mockWriteContract = vi.fn(),
  mockDisconnect = vi.fn(),
}: {
  newOwnerConnected?: boolean;
  oldBalanceWei?: bigint;
  mockWriteContract?: ReturnType<typeof vi.fn>;
  mockDisconnect?: ReturnType<typeof vi.fn>;
} = {}) {
  vi.mocked(useAccount).mockReturnValue({
    address: newOwnerConnected ? NEW_OWNER : undefined,
    isConnected: newOwnerConnected,
  } as ReturnType<typeof useAccount>);

  vi.mocked(useDisconnect).mockReturnValue({ disconnect: mockDisconnect } as ReturnType<typeof useDisconnect>);

  vi.mocked(useBalance).mockReturnValue({
    data: { value: oldBalanceWei },
  } as ReturnType<typeof useBalance>);

  vi.mocked(useReadContract).mockReturnValue({
    data: newOwnerConnected ? NEW_ACCOUNT : undefined,
  } as ReturnType<typeof useReadContract>);

  vi.mocked(useIdentity).mockReturnValue({
    username: "testuser",
    identityId: 1n,
    smartAccountAddress: OLD_ACCOUNT,
  });

  vi.mocked(useQueryClient).mockReturnValue({
    invalidateQueries,
  } as unknown as ReturnType<typeof useQueryClient>);

  writeData = undefined;
  writeError = null;
  outcome = { status: "idle" };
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

  return { mockWriteContract, mockDisconnect };
}

// Leva o componente até a fase "review" (nova wallet já capturada e
// confirmada, wallet antiga já "reconectada" via o mock de isConnected).
async function advanceToReview() {
  render(<MigrateWallet onClose={vi.fn()} />);
  await userEvent.click(screen.getByRole("button", { name: "Start" }));
  await userEvent.click(screen.getByRole("button", { name: "This is correct, continue" }));
}

describe("MigrateWallet", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows the intro screen first, with guardians/devices reassurance", () => {
    setupMocks({ newOwnerConnected: true });
    render(<MigrateWallet onClose={vi.fn()} />);

    expect(screen.getByText(/Migrate to another wallet/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start" })).toBeInTheDocument();
  });

  it("captures the new wallet's address once connected and disconnects it", async () => {
    const { mockDisconnect } = setupMocks({ newOwnerConnected: true });
    render(<MigrateWallet onClose={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Start" }));

    expect(screen.getByText(NEW_OWNER)).toBeInTheDocument();
    expect(screen.getByText(NEW_ACCOUNT)).toBeInTheDocument();
    expect(mockDisconnect).toHaveBeenCalledOnce();
  });

  it("blocks continuing when the predicted new account is the same as the current one", async () => {
    setupMocks({ newOwnerConnected: true });
    vi.mocked(useReadContract).mockReturnValue({
      data: OLD_ACCOUNT, // same as smartAccountAddress
    } as ReturnType<typeof useReadContract>);
    render(<MigrateWallet onClose={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Start" }));

    expect(screen.getByText(/choose a different one/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "This is correct, continue" })).toBeDisabled();
  });

  it("shows the old account balance in the review step", async () => {
    setupMocks({ newOwnerConnected: true, oldBalanceWei: 2_500_000_000_000_000_000n });
    await advanceToReview();

    expect(screen.getByText(/2.5 ETH/)).toBeInTheDocument();
  });

  it("submits a single executeBatch with createAccount + transferController + balance transfer", async () => {
    const { mockWriteContract } = setupMocks({ newOwnerConnected: true });
    await advanceToReview();
    await userEvent.click(screen.getByRole("button", { name: "Confirm migration" }));

    expect(mockWriteContract).toHaveBeenCalledWith(
      expect.objectContaining({
        address: OLD_ACCOUNT,
        functionName: "executeBatch",
        args: [
          [FACTORY_ADDRESS_FOR_TEST, IDENTITY_REGISTRY_ADDRESS_FOR_TEST, NEW_ACCOUNT],
          [0n, 0n, 1_000_000_000_000_000_000n],
          expect.arrayContaining([expect.any(String), expect.any(String), "0x"]),
        ],
      }),
    );
  });

  it("omits the balance-transfer call when the old account has zero balance", async () => {
    const { mockWriteContract } = setupMocks({ newOwnerConnected: true, oldBalanceWei: 0n });
    await advanceToReview();
    await userEvent.click(screen.getByRole("button", { name: "Confirm migration" }));

    const call = mockWriteContract.mock.calls[0][0];
    expect(call.args[0]).toHaveLength(2);
    expect(call.args[1]).toEqual([0n, 0n]);
  });

  it("waits for the balance query to resolve before submitting, to avoid moving a stale zero balance", async () => {
    const { mockWriteContract } = setupMocks({ newOwnerConnected: true });
    vi.mocked(useBalance).mockReturnValue({
      data: undefined,
      isLoading: true,
    } as ReturnType<typeof useBalance>);

    const view = render(<MigrateWallet onClose={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "Start" }));
    await userEvent.click(screen.getByRole("button", { name: "This is correct, continue" }));
    await userEvent.click(screen.getByRole("button", { name: "Confirm migration" }));

    expect(mockWriteContract).not.toHaveBeenCalled();

    vi.mocked(useBalance).mockReturnValue({
      data: { value: 1_000_000_000_000_000_000n },
      isLoading: false,
    } as ReturnType<typeof useBalance>);
    view.rerender(<MigrateWallet onClose={vi.fn()} />);

    await waitFor(() => expect(mockWriteContract).toHaveBeenCalled());
  });

  it("reports busy while confirming and not-busy before that", async () => {
    const onBusyChange = vi.fn();
    setupMocks({ newOwnerConnected: true });
    render(<MigrateWallet onClose={vi.fn()} onBusyChange={onBusyChange} />);
    await userEvent.click(screen.getByRole("button", { name: "Start" }));
    await userEvent.click(screen.getByRole("button", { name: "This is correct, continue" }));

    expect(onBusyChange).toHaveBeenLastCalledWith(false);

    await userEvent.click(screen.getByRole("button", { name: "Confirm migration" }));

    expect(onBusyChange).toHaveBeenLastCalledWith(true);
  });
});

describe("MigrateWallet: resultado do recibo (P120 d)", () => {
  const unknownText = () => en.review.receiptUnknown.replace("{{error}}", "timeout");

  beforeEach(() => {
    vi.clearAllMocks();
  });

  // Migração de 1 ETH até a fase "confirming" (a carteira já recebeu o `writeContract`).
  async function startMigration(onClose: () => void = vi.fn(), onBusyChange = vi.fn()) {
    const { mockWriteContract } = setupMocks({ newOwnerConnected: true });
    const render_ = () => <MigrateWallet onClose={onClose} onBusyChange={onBusyChange} />;
    const view = render(render_());
    await userEvent.click(screen.getByRole("button", { name: "Start" }));
    await userEvent.click(screen.getByRole("button", { name: "This is correct, continue" }));
    await userEvent.click(screen.getByRole("button", { name: "Confirm migration" }));
    expect(mockWriteContract).toHaveBeenCalledTimes(1); // premissa: a migração foi enviada à carteira
    return { view, render_, mockWriteContract, onClose, onBusyChange };
  }

  function deliver(
    ctx: { view: ReturnType<typeof render>; render_: () => ReactElement },
    next: TxOutcome,
  ) {
    writeData = TX_HASH;
    outcome = next;
    ctx.view.rerender(ctx.render_());
  }

  it("recibo success: mostra 'migração concluída' e relê as queries (controle)", async () => {
    const ctx = await startMigration();
    expect(screen.queryByText(en.done.title)).not.toBeInTheDocument(); // premissa

    deliver(ctx, { status: "success" });

    expect(screen.getByText(en.done.title)).toBeInTheDocument();
    expect(invalidateQueries).toHaveBeenCalled();
  });

  it("recibo reverted: sai de 'confirming', diz que nada mudou, oferece 'Tentar de novo' e Fechar e solta o onBusyChange", async () => {
    const ctx = await startMigration();
    expect(ctx.onBusyChange).toHaveBeenLastCalledWith(true); // premissa

    deliver(ctx, { status: "reverted" });

    expect(screen.getByText(en.review.reverted)).toBeInTheDocument();
    expect(screen.queryByText(en.done.title)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: en.review.tryAgain })).toBeEnabled();
    expect(screen.getByRole("button", { name: en.close })).toBeEnabled();
    expect(ctx.onBusyChange).toHaveBeenLastCalledWith(false);
  });

  it("'Tentar de novo' depois de reverted: zera o write e reenvia a MESMA migração, uma vez só", async () => {
    const ctx = await startMigration();
    const firstSend = ctx.mockWriteContract.mock.calls[0][0];
    deliver(ctx, { status: "reverted" });
    expect(screen.getByRole("button", { name: en.review.tryAgain })).toBeInTheDocument(); // premissa

    await userEvent.click(screen.getByRole("button", { name: en.review.tryAgain }));

    expect(resetWrite).toHaveBeenCalledOnce();
    await waitFor(() => expect(ctx.mockWriteContract).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 50)); // deixa um 3º envio, se houvesse, aparecer
    expect(ctx.mockWriteContract).toHaveBeenCalledTimes(2);
    expect(ctx.mockWriteContract.mock.calls[1][0]).toEqual(firstSend);
  });

  it("reverted, 'Tentar de novo' e reverted de novo: volta a mostrar o aviso de revert", async () => {
    const ctx = await startMigration();
    deliver(ctx, { status: "reverted" });
    await userEvent.click(screen.getByRole("button", { name: en.review.tryAgain }));
    expect(screen.queryByText(en.review.reverted)).not.toBeInTheDocument(); // premissa: saiu da tela de revert

    deliver(ctx, { status: "reverted" });

    expect(screen.getByText(en.review.reverted)).toBeInTheDocument();
  });

  it("reverted, 'Tentar de novo' e success: passa para 'migração concluída'", async () => {
    const ctx = await startMigration();
    deliver(ctx, { status: "reverted" });
    await userEvent.click(screen.getByRole("button", { name: en.review.tryAgain }));

    deliver(ctx, { status: "success" });

    expect(screen.getByText(en.done.title)).toBeInTheDocument();
  });

  it("recibo unknown: mostra o aviso com o hash, sem 'Tentar de novo', deixa fechar e solta o onBusyChange", async () => {
    const onClose = vi.fn();
    const ctx = await startMigration(onClose);

    deliver(ctx, { status: "unknown", error: "timeout" });

    expect(screen.getByText(unknownText())).toBeInTheDocument();
    expect(screen.getByText(TX_HASH)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: en.review.tryAgain })).not.toBeInTheDocument();
    expect(screen.queryByText(en.done.title)).not.toBeInTheDocument();
    expect(ctx.onBusyChange).toHaveBeenLastCalledWith(false);
    await userEvent.click(screen.getByRole("button", { name: en.close }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("unknown e depois success do mesmo hash: passa para 'migração concluída'", async () => {
    const ctx = await startMigration();
    deliver(ctx, { status: "unknown", error: "timeout" });
    expect(screen.getByText(unknownText())).toBeInTheDocument(); // premissa

    deliver(ctx, { status: "success" });

    expect(screen.getByText(en.done.title)).toBeInTheDocument();
    expect(screen.queryByText(unknownText())).not.toBeInTheDocument();
  });

  it("carteira recusa o envio: 'Tentar de novo' reenvia a MESMA migração, uma vez só, e o erro não reenvia sozinho", async () => {
    const ctx = await startMigration();
    expect(screen.queryByRole("button", { name: en.review.tryAgain })).not.toBeInTheDocument(); // premissa: sem erro não há retry
    const firstSend = ctx.mockWriteContract.mock.calls[0][0];

    expect(screen.queryByRole("button", { name: en.cancel })).not.toBeInTheDocument(); // premissa: sem erro, sem saída
    expect(ctx.onBusyChange).toHaveBeenLastCalledWith(true);

    writeError = new Error("User rejected the request");
    ctx.view.rerender(ctx.render_());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ctx.mockWriteContract).toHaveBeenCalledTimes(1); // o erro não reenvia sozinho
    expect(screen.getByRole("button", { name: en.cancel })).toBeEnabled(); // recusou: pode sair
    expect(ctx.onBusyChange).toHaveBeenLastCalledWith(false); // e o ✕ das Configurações é liberado
    await userEvent.click(screen.getByRole("button", { name: en.cancel }));
    expect(ctx.onClose).toHaveBeenCalledOnce();

    await userEvent.click(screen.getByRole("button", { name: en.review.tryAgain }));
    expect(resetWrite).toHaveBeenCalledOnce();
    // O `reset` do wagmi re-renderiza; o mock só zera as variáveis (a fase já era "confirming").
    ctx.view.rerender(ctx.render_());
    await waitFor(() => expect(ctx.mockWriteContract).toHaveBeenCalledTimes(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(ctx.mockWriteContract).toHaveBeenCalledTimes(2);
    expect(ctx.mockWriteContract.mock.calls[1][0]).toEqual(firstSend);
    expect(ctx.onBusyChange).toHaveBeenLastCalledWith(true); // reenviou: volta a travar o ✕
  });

  it("na revisão (antes de confirmar) o Cancelar existe e fecha", async () => {
    const { mockWriteContract } = setupMocks({ newOwnerConnected: true });
    const onClose = vi.fn();
    render(<MigrateWallet onClose={onClose} />);
    await userEvent.click(screen.getByRole("button", { name: "Start" }));
    await userEvent.click(screen.getByRole("button", { name: "This is correct, continue" }));
    expect(mockWriteContract).not.toHaveBeenCalled(); // premissa: ainda em revisão

    await userEvent.click(screen.getByRole("button", { name: en.cancel }));

    expect(onClose).toHaveBeenCalledOnce();
  });

  it("recibo pending: botão desabilitado em 'aguardando confirmação' e onBusyChange(true) (controle)", async () => {
    const ctx = await startMigration();

    deliver(ctx, { status: "pending" });

    expect(screen.getByRole("button", { name: en.review.waitingForConfirmation })).toBeDisabled();
    expect(screen.queryByRole("button", { name: en.review.tryAgain })).not.toBeInTheDocument();
    expect(screen.queryByText(en.review.reverted)).not.toBeInTheDocument();
    expect(ctx.onBusyChange).toHaveBeenLastCalledWith(true);
  });
});
