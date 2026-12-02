import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import App from "../App";

// AL7 e AL13 (P117): o `App` liga o que o `useAppLock` devolve às props do
// `AppLockGate`. O hook e o gate têm testes próprios; estes provam só a
// fiação. O `useAppLock` é falso (devolve o que cada teste manda) e o gate é
// o real, para que cada prop só seja provada ao ser usada pela tela.
const lock = {
  isLocked: true as boolean | null,
  lockError: null as "keyringUnavailable" | "unexpected" | null,
  retry: vi.fn(),
  unlock: vi.fn(),
  reset: vi.fn(),
  finishReset: vi.fn(),
};
vi.mock("../hooks/useAppLock", () => ({
  useAppLock: () => lock,
}));

vi.mock("wagmi", () => ({
  useAccount: () => ({ isConnected: false, address: undefined, chainId: undefined }),
  useDisconnect: () => ({ disconnect: vi.fn() }),
  useSwitchChain: () => ({ switchChain: vi.fn(), isPending: false }),
  useReadContract: () => ({
    data: undefined,
    isLoading: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  }),
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({}),
}));

vi.mock("../hooks/useStoredUsername", () => ({
  useStoredUsername: () => ({ username: null, save: vi.fn(), clear: vi.fn() }),
}));

vi.mock("../hooks/useUpdateCheck", () => ({
  useUpdateCheck: () => ({
    status: "idle",
    updateVersion: null,
    installUpdate: vi.fn(),
    restartNow: vi.fn(),
    checkState: "idle",
    checkError: null,
    installError: null,
    checkNow: vi.fn(),
  }),
}));

vi.mock("../hooks/useLocalWalletBackupGate", () => ({
  useLocalWalletBackupGate: () => ({ needsBackup: false, markConfirmed: vi.fn() }),
}));

// Telas que o ramo "bloqueado" nunca renderiza: ficam fora para o import do
// `App` não puxar o resto do app.
vi.mock("../components/ConnectWallet", () => ({ ConnectWallet: () => null }));
vi.mock("../components/CreateIdentity", () => ({ CreateIdentity: () => null }));
vi.mock("../components/ManageDevices", () => ({ ManageDevices: () => null }));
vi.mock("../components/ActiveSessions", () => ({ ActiveSessions: () => null }));
vi.mock("../components/QuickLogin", () => ({ QuickLogin: () => null }));
vi.mock("../components/DonateModal", () => ({ DonateModal: () => null }));
vi.mock("../components/VaultManagement", () => ({ VaultManagement: () => null }));
vi.mock("../components/DashboardScreen", () => ({ DashboardScreen: () => null }));
vi.mock("../components/LocalWalletBackupGate", () => ({ LocalWalletBackupGate: () => null }));
vi.mock("../components/Settings", () => ({ Settings: () => null }));
vi.mock("../components/SignRequestModal", () => ({ SignRequestModal: () => null }));
vi.mock("../components/SignMessageModal", () => ({ SignMessageModal: () => null }));
vi.mock("../components/PinApprovalModal", () => ({ PinApprovalModal: () => null }));
vi.mock("../components/VaultEditApprovalModal", () => ({ VaultEditApprovalModal: () => null }));
vi.mock("../components/AutofillAddressApprovalModal", () => ({
  AutofillAddressApprovalModal: () => null,
}));
vi.mock("../components/AutofillCreditCardApprovalModal", () => ({
  AutofillCreditCardApprovalModal: () => null,
}));
vi.mock("../contexts/IdentityContext", () => ({
  IdentityProvider: ({ children }: { children: unknown }) => children,
}));

describe("App: fiação do useAppLock com o AppLockGate", () => {
  beforeEach(() => {
    lock.isLocked = true;
    lock.lockError = null;
    lock.retry = vi.fn().mockResolvedValue(undefined);
    lock.unlock = vi.fn().mockResolvedValue(true);
    lock.reset = vi.fn().mockResolvedValue(false);
    lock.finishReset = vi.fn();
  });

  it("with the keyring down, shows the keyring message and no password field", () => {
    lock.lockError = "keyringUnavailable";
    render(<App />);

    expect(screen.getByText(/OS keyring did not respond/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
  });

  it("with an unexpected lock error, shows the generic message and the password field", () => {
    lock.lockError = "unexpected";
    render(<App />);

    expect(screen.getByText(/Something went wrong checking your password/)).toBeInTheDocument();
    expect(screen.getByLabelText("Password")).toBeInTheDocument();
    expect(screen.queryByText(/OS keyring did not respond/)).not.toBeInTheDocument();
  });

  it("Try again calls the hook's retry, once", async () => {
    lock.lockError = "keyringUnavailable";
    render(<App />);

    await userEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(lock.retry).toHaveBeenCalledTimes(1);
    expect(lock.unlock).not.toHaveBeenCalled();
    expect(lock.reset).not.toHaveBeenCalled();
  });

  it("submitting a password calls the hook's unlock with it, and nothing else", async () => {
    render(<App />);

    await userEvent.type(screen.getByLabelText("Password"), "hunter2");
    await userEvent.click(screen.getByRole("button", { name: "Unlock" }));

    expect(lock.unlock).toHaveBeenCalledTimes(1);
    expect(lock.unlock).toHaveBeenCalledWith("hunter2");
    expect(lock.reset).not.toHaveBeenCalled();
    expect(lock.retry).not.toHaveBeenCalled();
  });

  it("confirming the reset calls the hook's reset, and nothing else", async () => {
    render(<App />);

    await userEvent.click(screen.getByText("Forgot your password?"));
    await userEvent.click(screen.getByRole("button", { name: "Remove the app lock" }));

    expect(lock.reset).toHaveBeenCalledTimes(1);
    expect(lock.unlock).not.toHaveBeenCalled();
    expect(lock.finishReset).not.toHaveBeenCalled();
  });

  it("when the keyring did not confirm the reset, Continue calls the hook's finishReset, and only then", async () => {
    lock.reset = vi.fn().mockResolvedValue(true);
    render(<App />);

    await userEvent.click(screen.getByText("Forgot your password?"));
    await userEvent.click(screen.getByRole("button", { name: "Remove the app lock" }));

    expect(await screen.findByText(/did not confirm it/)).toBeInTheDocument();
    expect(lock.finishReset).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Continue" }));

    expect(lock.finishReset).toHaveBeenCalledTimes(1);
  });
});
