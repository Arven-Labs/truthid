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

const KEYRING_UNAVAILABLE =
  "keyring unavailable and no fallback file found: the OS keyring did not respond. Unlock it and try again; if this system has no keyring (no Secret Service on Linux), install one";

describe("DesktopDevice with the keyring unavailable", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupMocks();
  });

  it("offers to create the key in a file when the keyring did not respond", async () => {
    vi.mocked(invoke).mockRejectedValue(KEYRING_UNAVAILABLE);
    render(<DesktopDevice onRegistered={vi.fn()} />);

    expect(
      await screen.findByRole("button", { name: "Create key in a file" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Reset device key" }),
    ).not.toBeInTheDocument();
  });

  it("does not offer it for an invalid key or for any other error", async () => {
    const wrong: string[] = [];
    for (const message of [
      "device key must be 32 bytes, got 31",
      "keyring is locked",
      "boom",
      "keyring unavailable",
      "device key reset refused: the OS keyring did not respond, so a valid key may still be stored there. Unlock the keyring and try again",
    ]) {
      vi.mocked(invoke).mockRejectedValue(message);
      const { unmount } = render(<DesktopDevice onRegistered={vi.fn()} />);
      await screen.findByText(new RegExp(message));
      if (screen.queryByRole("button", { name: "Create key in a file" })) {
        wrong.push(message);
      }
      unmount();
    }
    expect(wrong).toEqual([]);
  });

  it("offers Try again, which loads the key again without creating one", async () => {
    let calls = 0;
    vi.mocked(invoke).mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw KEYRING_UNAVAILABLE;
      return NEW_ADDRESS;
    });
    render(<DesktopDevice onRegistered={vi.fn()} />);

    await userEvent.click(await screen.findByRole("button", { name: "Try again" }));

    expect(await screen.findByText("0x11111111…111111")).toBeInTheDocument();
    const commands = vi.mocked(invoke).mock.calls.map(([c]) => c);
    expect(commands).toEqual(["get_or_create_device_key", "get_or_create_device_key"]);
  });

  it("does not offer Try again for an invalid key", async () => {
    vi.mocked(invoke).mockRejectedValue("device key must be 32 bytes, got 31");
    render(<DesktopDevice onRegistered={vi.fn()} />);

    await screen.findByText(/device key must be 32 bytes, got 31/);
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  });

  it("loads the key again after creating it and shows the new address", async () => {
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === "device_key_create_in_file") return NEW_ADDRESS;
      if (vi.mocked(invoke).mock.calls.some(([c]) => c === "device_key_create_in_file")) {
        return NEW_ADDRESS;
      }
      throw KEYRING_UNAVAILABLE;
    });
    render(<DesktopDevice onRegistered={vi.fn()} />);

    await userEvent.click(
      await screen.findByRole("button", { name: "Create key in a file" }),
    );
    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(screen.getByRole("button", { name: "Create key" }));

    expect(await screen.findByText("0x11111111…111111")).toBeInTheDocument();
    const commands = vi.mocked(invoke).mock.calls.map(([c]) => c);
    expect(commands).toEqual([
      "get_or_create_device_key",
      "device_key_create_in_file",
      "get_or_create_device_key",
    ]);
  });
});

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
