import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import "../i18n";
import App from "../App";

// P160.23: o `App` leva o aviso do modal de edição (fora da aba) até a aba Cofre.

vi.mock("../hooks/useAppLock", () => ({
  useAppLock: () => ({ isLocked: false, lockError: null }),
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
vi.mock("@tanstack/react-query", () => ({ useQueryClient: () => ({}) }));
vi.mock("../hooks/useStoredUsername", () => ({
  useStoredUsername: () => ({ username: "ana", save: vi.fn(), clear: vi.fn() }),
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

vi.mock("../components/ConnectWallet", () => ({ ConnectWallet: () => null }));
vi.mock("../components/CreateIdentity", () => ({ CreateIdentity: () => null }));
vi.mock("../components/DevicesTab", () => ({ DevicesTab: () => null }));
vi.mock("../components/ActiveSessions", () => ({ ActiveSessions: () => null }));
vi.mock("../components/QuickLogin", () => ({ QuickLogin: () => null }));
vi.mock("../components/DonateModal", () => ({ DonateModal: () => null }));
vi.mock("../components/DashboardScreen", () => ({ DashboardScreen: () => null }));
vi.mock("../components/LocalWalletBackupGate", () => ({ LocalWalletBackupGate: () => null }));
vi.mock("../components/Settings", () => ({ Settings: () => null }));
vi.mock("../components/SignRequestModal", () => ({ SignRequestModal: () => null }));
vi.mock("../components/SignMessageModal", () => ({ SignMessageModal: () => null }));
vi.mock("../components/PinApprovalModal", () => ({ PinApprovalModal: () => null }));
vi.mock("../components/AutofillAddressApprovalModal", () => ({
  AutofillAddressApprovalModal: () => null,
}));
vi.mock("../components/AutofillCreditCardApprovalModal", () => ({
  AutofillCreditCardApprovalModal: () => null,
}));
vi.mock("../contexts/IdentityContext", () => ({
  IdentityProvider: ({ children }: { children: unknown }) => children,
}));
vi.mock("../components/VaultEditApprovalModal", () => ({
  VaultEditApprovalModal: ({ onVaultChanged }: { onVaultChanged?: () => void }) => (
    <button onClick={() => onVaultChanged?.()}>cofre mudou</button>
  ),
}));
vi.mock("../components/VaultManagement", () => ({
  // O campo não controlado só guarda o digitado se a aba não for remontada.
  VaultManagement: ({ refreshToken }: { refreshToken?: number }) => (
    <>
      <p>releituras: {refreshToken ?? "sem prop"}</p>
      <input aria-label="digitado" />
    </>
  ),
}));

describe("App: o aviso de cofre mudado chega à aba Cofre", () => {
  it("cada aviso do modal muda o refreshToken da aba", () => {
    render(<App />);
    fireEvent.click(screen.getByRole("button", { name: "Vault" }));
    expect(screen.getByText("releituras: 0")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("digitado"), { target: { value: "rascunho" } });

    fireEvent.click(screen.getByText("cofre mudou"));
    expect(screen.getByText("releituras: 1")).toBeInTheDocument();

    fireEvent.click(screen.getByText("cofre mudou"));
    expect(screen.getByText("releituras: 2")).toBeInTheDocument();
    expect(screen.getByLabelText("digitado")).toHaveValue("rascunho");
  });
});
