import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ManageDevices } from "../ManageDevices";
import en from "../../i18n/locales/en/manageDevices.json";

vi.mock("wagmi", () => ({
  useAccount: vi.fn(),
  useReadContract: vi.fn(),
  useReadContracts: vi.fn(),
  useWriteContract: vi.fn(),
  useWaitForTransactionReceipt: vi.fn(),
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: vi.fn(),
}));

vi.mock("../../contexts/WalletModalContext", () => ({
  useWalletModal: vi.fn(),
}));

vi.mock("../../contexts/IdentityContext", () => ({
  useIdentity: vi.fn(),
}));

vi.mock("../../config/contracts", () => ({
  DEVICE_REGISTRY_ADDRESS: "0x0000000000000000000000000000000000000001",
  DEVICE_REGISTRY_ABI: [],
  TRUTHID_ACCOUNT_ABI: [],
}));

vi.mock("../../utils/buildAccountCalls", () => ({
  buildAccountCalls: vi.fn(() => ({ dest: [], value: [], func: [] })),
}));

vi.mock("../../services/rotateVaultKeyOnRevoke", () => ({
  buildRotationBatch: vi.fn(),
  rotationFailureKey: vi.fn(() => "rotationFailed"),
}));

vi.mock("../PairDevice", () => ({ PairDevice: () => null }));
vi.mock("../DesktopDevice", () => ({ DesktopDevice: () => null }));
vi.mock("../RedistributeVaultKey", () => ({ RedistributeVaultKey: () => null }));

import {
  useAccount,
  useReadContract,
  useReadContracts,
  useWriteContract,
  useWaitForTransactionReceipt,
} from "wagmi";
import { useQueryClient } from "@tanstack/react-query";
import { useWalletModal } from "../../contexts/WalletModalContext";
import { useIdentity } from "../../contexts/IdentityContext";
import { buildRotationBatch } from "../../services/rotateVaultKeyOnRevoke";

const SMART_ACCOUNT = "0x3333333333333333333333333333333333333333" as const;
const DEVICE_A = "0x00000000000000000000000000000000000000a1";
const DEVICE_B = "0x00000000000000000000000000000000000000b2";
const REVOKE_HASH = "0xrevoke";
const ROTATION_HASH = "0xrotation";
const RAW_PUBKEY_B = "0x04" + "ab".repeat(64);

type Receipt = {
  isLoading: boolean;
  isSuccess: boolean;
  data?: { status: "success" | "reverted" };
};

// O recibo de cada hash é lido a cada render; o teste o troca e re-renderiza.
let receipts: Record<string, Receipt> = {};
let writeCalls = 0;
const sendRevoke = vi.fn();
const sendRotation = vi.fn();
const invalidateQueries = vi.fn();

function device(pubKey: string, label: string) {
  return {
    result: { identityId: 1n, pubKey, label, addedAt: 1n, revoked: false, exists: true },
  };
}

function setupMocks() {
  receipts = {};
  writeCalls = 0;

  vi.mocked(useAccount).mockReturnValue({
    address: "0x2222222222222222222222222222222222222222" as `0x${string}`,
    isConnected: true,
  } as ReturnType<typeof useAccount>);
  vi.mocked(useWalletModal).mockReturnValue({ openConnectModal: vi.fn() });
  vi.mocked(useIdentity).mockReturnValue({
    username: "testuser",
    identityId: 1n,
    smartAccountAddress: SMART_ACCOUNT,
  });
  vi.mocked(useQueryClient).mockReturnValue({
    invalidateQueries,
  } as unknown as ReturnType<typeof useQueryClient>);

  vi.mocked(useReadContract).mockReturnValue({
    data: [DEVICE_A, DEVICE_B],
    refetch: vi.fn(),
  } as unknown as ReturnType<typeof useReadContract>);

  // 1ª chamada do componente: detalhes dos devices; 2ª: `authorizedDevices`.
  vi.mocked(useReadContracts).mockImplementation(((args: {
    contracts: { functionName: string }[];
  }) => {
    if (args.contracts[0]?.functionName === "getDevice") {
      return {
        data: [device(DEVICE_A, "Phone A"), device(DEVICE_B, "Phone B")],
        refetch: vi.fn(),
      };
    }
    return { data: [{ result: true }, { result: true }], refetch: vi.fn() };
  }) as unknown as typeof useReadContracts);

  // Ordem das chamadas no componente: reautorizar, revogar, rotacionar.
  // Os filhos estão mockados, então são sempre 3 por render.
  vi.mocked(useWriteContract).mockImplementation((() => {
    const i = writeCalls++ % 3;
    const base = { isPending: false, isError: false, error: null, reset: vi.fn() };
    if (i === 0) return { ...base, writeContract: vi.fn(), data: undefined };
    if (i === 1) return { ...base, writeContract: sendRevoke, data: REVOKE_HASH };
    return { ...base, writeContract: sendRotation, data: ROTATION_HASH };
  }) as unknown as typeof useWriteContract);

  vi.mocked(useWaitForTransactionReceipt).mockImplementation(((args: { hash?: string }) =>
    (args.hash && receipts[args.hash]) || {
      isLoading: false,
      isSuccess: false,
    }) as unknown as typeof useWaitForTransactionReceipt);
}

// Revoga o device A e entrega o recibo informado; devolve o `rerender`.
async function revokeDeviceA(receipt: Receipt) {
  const view = render(<ManageDevices />);
  await userEvent.click(screen.getAllByRole("button", { name: "Revoke" })[0]);
  expect(sendRevoke).toHaveBeenCalledTimes(1); // premissa: a revogação foi enviada
  receipts[REVOKE_HASH] = receipt;
  view.rerender(<ManageDevices />);
  return view;
}

const RECEIPT_OK: Receipt = { isLoading: false, isSuccess: true, data: { status: "success" } };
const RECEIPT_REVERTED: Receipt = {
  isLoading: false,
  isSuccess: true,
  data: { status: "reverted" },
};

// Revoga A com sucesso, digita a chave crua de B e confirma a rotação.
async function startRotation() {
  const view = await revokeDeviceA(RECEIPT_OK);
  await userEvent.type(screen.getByPlaceholderText(en.rotationBanner.pubkeyPlaceholder), RAW_PUBKEY_B);
  await userEvent.click(screen.getByRole("button", { name: en.rotationBanner.confirmButton }));
  await waitFor(() => expect(sendRotation).toHaveBeenCalledTimes(1));
  // premissa: a rotação está esperando o recibo
  expect(screen.getByRole("button", { name: en.rotationBanner.confirmingWallet })).toBeInTheDocument();
  return view;
}

describe("ManageDevices: recibo da revogação", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupMocks();
    vi.mocked(buildRotationBatch).mockResolvedValue({ dest: [], value: [], func: [] } as never);
  });

  it("recibo success: abre o banner de rotação e não mostra erro", async () => {
    await revokeDeviceA(RECEIPT_OK);

    expect(screen.getByRole("button", { name: en.rotationBanner.confirmButton })).toBeInTheDocument();
    expect(screen.queryByText(en.revokeReverted)).not.toBeInTheDocument();
  });

  it("recibo reverted: mostra o erro e NÃO abre o banner de rotação", async () => {
    await revokeDeviceA(RECEIPT_REVERTED);

    expect(screen.getByText(en.revokeReverted)).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: en.rotationBanner.confirmButton }),
    ).not.toBeInTheDocument();
  });

});

describe("ManageDevices: recibo da rotação", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupMocks();
    vi.mocked(buildRotationBatch).mockResolvedValue({ dest: [], value: [], func: [] } as never);
  });

  it("recibo success: fecha o banner de rotação", async () => {
    const view = await startRotation();
    receipts[ROTATION_HASH] = { isLoading: false, isSuccess: true, data: { status: "success" } };
    view.rerender(<ManageDevices />);

    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: en.rotationBanner.confirmButton }),
      ).not.toBeInTheDocument(),
    );
    expect(screen.queryByText(en.rotationBanner.rotationReverted)).not.toBeInTheDocument();
  });

  it("recibo reverted: mostra o erro, mantém o banner e libera para tentar de novo", async () => {
    const view = await startRotation();
    receipts[ROTATION_HASH] = RECEIPT_REVERTED;
    view.rerender(<ManageDevices />);

    expect(screen.getByText(en.rotationBanner.rotationReverted)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: en.rotationBanner.confirmButton })).toBeEnabled();
  });

  it("monta a rotação com a chave crua do device restante e o endereço da conta; erro do lote aparece", async () => {
    vi.mocked(buildRotationBatch).mockRejectedValue(new Error("boom"));
    await revokeDeviceA(RECEIPT_OK);
    await userEvent.type(screen.getByPlaceholderText(en.rotationBanner.pubkeyPlaceholder), RAW_PUBKEY_B);
    await userEvent.click(screen.getByRole("button", { name: en.rotationBanner.confirmButton }));

    expect(
      await screen.findByText(en.rotationBanner.rotationFailed.replace("{{error}}", "Error: boom")),
    ).toBeInTheDocument();
    expect(buildRotationBatch).toHaveBeenCalledWith(
      [{ pubKey: DEVICE_B, rawPubkeyHex: RAW_PUBKEY_B }],
      SMART_ACCOUNT,
    );
    expect(sendRotation).not.toHaveBeenCalled();
  });
});
