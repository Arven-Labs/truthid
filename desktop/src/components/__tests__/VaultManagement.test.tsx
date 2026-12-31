import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { VaultManagement } from "../VaultManagement";
import en from "../../i18n/locales/en/vaultManagement.json";

// Teste de caracterização (P92, M8 da Sessão 201): só a fiação do aviso de teto
// em `VaultManagement` (status e restantes que o hook devolve chegam ao aviso).
// O texto e as faixas do aviso já têm teste próprio (VaultHistoryNotice.test.tsx,
// useVaultPublish.test.ts).

vi.mock("wagmi", () => ({
  useAccount: vi.fn(() => ({ isConnected: true })),
  useReadContract: vi.fn(() => ({ data: undefined })),
  useReadContracts: vi.fn(() => ({ data: undefined })),
  useSignMessage: vi.fn(() => ({
    signMessage: vi.fn(),
    data: undefined,
    isPending: false,
    isError: false,
    error: null,
  })),
}));

vi.mock("../../contexts/IdentityContext", () => ({
  useIdentity: vi.fn(() => ({ identityId: 1n })),
}));

vi.mock("../../contexts/WalletModalContext", () => ({
  useWalletModal: vi.fn(() => ({ openConnectModal: vi.fn() })),
}));

vi.mock("../../config/contracts", () => ({
  DEVICE_REGISTRY_ADDRESS: "0x0000000000000000000000000000000000000001",
  DEVICE_REGISTRY_ABI: [],
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("@tauri-apps/plugin-fs", () => ({ readFile: vi.fn(), writeFile: vi.fn() }));

let loadAllError: string | null = null;

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(async (command: string) => {
    if (command === "vault_key_exists") return true;
    if (command === "vault_load_all") {
      if (loadAllError) throw new Error(loadAllError);
      return { entries: [], permissions: [], profiles: [], pending_changes: 0 };
    }
    return undefined;
  }),
}));

type HistoryStatus = "ok" | "warn" | "full";
let history: { status: HistoryStatus; remaining: number } = { status: "ok", remaining: 1000 };

vi.mock("../../hooks/useVaultPublish", () => ({
  useVaultPublish: vi.fn(() => ({
    hasVault: false,
    vaultRef: undefined,
    publishError: null,
    showPropagationNote: false,
    txErrorMessage: null,
    buttonLabel: "Send",
    buttonDisabled: false,
    handleEnviar: vi.fn(),
    deviceKeyDisabled: true,
    historyStatus: history.status,
    historyRemaining: history.remaining,
    deviceKeyPublishState: "idle",
    deviceKeyError: null,
    handleEnviarViaDeviceKey: vi.fn(),
  })),
}));

describe("VaultManagement: aviso do teto de publicações", () => {
  beforeEach(() => {
    history = { status: "ok", remaining: 1000 };
    loadAllError = null;
  });

  it("no teto, mostra o alerta de limite atingido", async () => {
    history = { status: "full", remaining: 0 };
    render(<VaultManagement />);

    expect(await screen.findByRole("alert")).toHaveTextContent(en.historyNotice.full);
  });

  it("perto do teto, mostra as publicações restantes que o hook devolveu", async () => {
    history = { status: "warn", remaining: 77 };
    render(<VaultManagement />);

    expect(await screen.findByRole("status")).toHaveTextContent(
      en.historyNotice.warn.replace("{{remaining}}", "77"),
    );
  });

  it("com folga, a tela carrega e não mostra aviso", async () => {
    render(<VaultManagement />);

    // premissa: a tela de entradas carregou (senão o teste passaria sobre qualquer código)
    expect(await screen.findByRole("heading", { name: en.header.title })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("erro ao carregar o cofre mostra o erro em vez de dizer que não há senhas", async () => {
    loadAllError = "disk full";
    render(<VaultManagement />);

    expect(await screen.findByText(/disk full/)).toBeInTheDocument();
    expect(screen.queryByText(en.list.noPasswords)).not.toBeInTheDocument();
  });
});
