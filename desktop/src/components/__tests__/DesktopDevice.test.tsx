import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { invoke } from "@tauri-apps/api/core";
import {
  useAccount,
  useReadContract,
  useWriteContract,
  useWaitForTransactionReceipt,
} from "wagmi";
import { useWalletModal } from "../../contexts/WalletModalContext";
import { useIdentity } from "../../contexts/IdentityContext";
import { DesktopDevice } from "../DesktopDevice";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("wagmi", () => ({
  useAccount: vi.fn(),
  useReadContract: vi.fn(),
  useWriteContract: vi.fn(),
  useWaitForTransactionReceipt: vi.fn(),
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

vi.mock("../../contexts/WalletModalContext", () => ({
  useWalletModal: vi.fn(),
}));

vi.mock("../../contexts/IdentityContext", () => ({
  useIdentity: vi.fn(),
}));

vi.mock("../LocalSignerStatus", () => ({
  LocalSignerStatus: () => null,
}));

vi.mock("../../config/contracts", () => ({
  DEVICE_REGISTRY_ADDRESS: "0x0000000000000000000000000000000000000001",
  DEVICE_REGISTRY_ABI: [],
  TRUTHID_ACCOUNT_ABI: [],
}));

const NEW_ADDRESS = "0x1111111111111111111111111111111111111111";

function setupMocks() {
  vi.mocked(useAccount).mockReturnValue({
    isConnected: true,
  } as ReturnType<typeof useAccount>);
  vi.mocked(useReadContract).mockReturnValue({
    data: false,
    refetch: vi.fn(),
  } as unknown as ReturnType<typeof useReadContract>);
  vi.mocked(useWriteContract).mockReturnValue({
    writeContract: vi.fn(),
    data: undefined,
    isPending: false,
    isError: false,
    error: null,
  } as unknown as ReturnType<typeof useWriteContract>);
  vi.mocked(useWaitForTransactionReceipt).mockReturnValue({
    isLoading: false,
    isSuccess: false,
  } as ReturnType<typeof useWaitForTransactionReceipt>);
  vi.mocked(useWalletModal).mockReturnValue({
    openConnectModal: vi.fn(),
  } as unknown as ReturnType<typeof useWalletModal>);
  vi.mocked(useIdentity).mockReturnValue({
    smartAccountAddress: "0x3333333333333333333333333333333333333333",
  } as unknown as ReturnType<typeof useIdentity>);
}

describe("DesktopDevice with an invalid device key", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupMocks();
  });

  it("offers the reset when the device key has the wrong size", async () => {
    vi.mocked(invoke).mockRejectedValue("device key must be 32 bytes, got 31");
    render(<DesktopDevice onRegistered={vi.fn()} />);

    expect(
      await screen.findByRole("button", { name: "Reset device key" }),
    ).toBeInTheDocument();
    expect(screen.getByText(/device key must be 32 bytes, got 31/)).toBeInTheDocument();
  });

  it("does not offer the reset for any other keyring error", async () => {
    vi.mocked(invoke).mockRejectedValue("keyring is locked");
    render(<DesktopDevice onRegistered={vi.fn()} />);

    expect(await screen.findByText(/keyring is locked/)).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Reset device key" }),
    ).not.toBeInTheDocument();
  });

  it("loads the key again after the reset and shows the new address", async () => {
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === "device_key_reset") return NEW_ADDRESS;
      if (vi.mocked(invoke).mock.calls.some(([c]) => c === "device_key_reset")) {
        return NEW_ADDRESS;
      }
      throw "device key must be 32 bytes, got 31";
    });
    render(<DesktopDevice onRegistered={vi.fn()} />);

    await userEvent.click(
      await screen.findByRole("button", { name: "Reset device key" }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Reset key" }));

    expect(await screen.findByText("0x11111111…111111")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Reset device key" }),
    ).not.toBeInTheDocument();
    const commands = vi.mocked(invoke).mock.calls.map(([c]) => c);
    expect(commands).toEqual([
      "get_or_create_device_key",
      "device_key_reset",
      "get_or_create_device_key",
    ]);
  });
});
