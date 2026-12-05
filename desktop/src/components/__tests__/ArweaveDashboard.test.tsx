import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ArweaveDashboard } from "../ArweaveDashboard";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const ADDRESS = "arweave-address-1";

describe("ArweaveDashboard", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("shows the generate button when no wallet exists yet", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "arweave_wallet_exists") return Promise.resolve(false);
      throw new Error(`unexpected invoke: ${cmd}`);
    });

    render(<ArweaveDashboard />);

    expect(await screen.findByRole("button", { name: "Generate Arweave wallet" })).toBeInTheDocument();
  });

  // P117: com o keyring fora o backend recusa gerar com "keyring unavailable";
  // a tela mostra o texto traduzido de `describeSystemError`, não o erro cru.
  it("shows the translated keyring message when generating fails because the keyring is unavailable", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "arweave_wallet_exists") return Promise.resolve(false);
      if (cmd === "arweave_generate_wallet") {
        return Promise.reject(
          "keyring unavailable and no fallback file found: the OS keyring did not respond.",
        );
      }
      throw new Error(`unexpected invoke: ${cmd}`);
    });
    const user = userEvent.setup();
    render(<ArweaveDashboard />);

    await user.click(await screen.findByRole("button", { name: "Generate Arweave wallet" }));

    expect(
      await screen.findByText(/The system keyring is not available, so TruthID can't read its secrets/),
    ).toBeInTheDocument();
  });

  // P117, item 7: a saída para quem não tem keyring só aparece com o erro
  // "keyring unavailable" (o texto cru, antes da tradução).
  const KEYRING_UNAVAILABLE =
    "keyring unavailable and no fallback file found: the OS keyring did not respond. Unlock it and try again";

  it("offers to generate the wallet in a file when generating fails because the keyring did not respond", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "arweave_wallet_exists") return Promise.resolve(false);
      if (cmd === "arweave_generate_wallet") return Promise.reject(KEYRING_UNAVAILABLE);
      throw new Error(`unexpected invoke: ${cmd}`);
    });
    render(<ArweaveDashboard />);

    await userEvent.click(await screen.findByRole("button", { name: "Generate Arweave wallet" }));

    expect(
      await screen.findByRole("button", { name: "Generate wallet in a file" }),
    ).toBeInTheDocument();
  });

  it("does not offer it for any other generate error", async () => {
    const wrong: string[] = [];
    // Os dois últimos são erros reais de keyring que `describeSystemError`
    // traduz como "keyring indisponível" mas que NÃO são "sem keyring e sem
    // arquivo": a saída não pode aparecer (revisão do #197, I4).
    for (const message of [
      "boom",
      "invalid wallet",
      "keyring unavailable",
      "Platform secure storage failure: no D-Bus connection",
      "Secret Service: the collection is locked",
    ]) {
      invokeMock.mockReset();
      invokeMock.mockImplementation((cmd: string) => {
        if (cmd === "arweave_wallet_exists") return Promise.resolve(false);
        if (cmd === "arweave_generate_wallet") return Promise.reject(message);
        throw new Error(`unexpected invoke: ${cmd}`);
      });
      const { unmount } = render(<ArweaveDashboard />);
      await userEvent.click(await screen.findByRole("button", { name: "Generate Arweave wallet" }));
      await screen.findByText(/boom|invalid wallet|system keyring is not available/);
      if (screen.queryByRole("button", { name: "Generate wallet in a file" })) {
        wrong.push(message);
      }
      unmount();
    }
    expect(wrong).toEqual([]);
  });

  it("generates the wallet in a file after the confirmation and shows the new address", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "arweave_wallet_exists") return Promise.resolve(false);
      if (cmd === "arweave_generate_wallet") return Promise.reject(KEYRING_UNAVAILABLE);
      if (cmd === "arweave_create_wallet_in_file") return Promise.resolve(ADDRESS);
      if (cmd === "arweave_wallet_balance") return Promise.resolve("0");
      if (cmd === "arweave_wallet_transactions") return Promise.resolve([]);
      throw new Error(`unexpected invoke: ${cmd}`);
    });
    render(<ArweaveDashboard />);

    await userEvent.click(await screen.findByRole("button", { name: "Generate Arweave wallet" }));
    await userEvent.click(await screen.findByRole("button", { name: "Generate wallet in a file" }));
    expect(screen.getByText(/pays for your publications/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(screen.getByRole("button", { name: "Generate wallet" }));

    expect(await screen.findByText(ADDRESS)).toBeInTheDocument();
    expect(invokeMock.mock.calls.map(([c]) => c)).toContain("arweave_create_wallet_in_file");
  });

  it("shows balance and history once a wallet exists", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "arweave_wallet_exists") return Promise.resolve(true);
      if (cmd === "arweave_wallet_address") return Promise.resolve(ADDRESS);
      if (cmd === "arweave_wallet_balance") return Promise.resolve(String(2 * 1e12)); // 2 AR
      if (cmd === "arweave_wallet_transactions") {
        return Promise.resolve([
          {
            id: "tx1234567890",
            block_height: 100,
            block_timestamp: 1_700_000_000,
            fee_ar: "0.0001",
            quantity_ar: "0",
            recipient: null,
            app_name: "TruthID",
            content_type: "application/octet-stream",
          },
        ]);
      }
      throw new Error(`unexpected invoke: ${cmd}`);
    });

    render(<ArweaveDashboard />);

    expect(await screen.findByText("Balance: 2.000000 AR")).toBeInTheDocument();
    expect(await screen.findByText("application/octet-stream")).toBeInTheDocument();
  });

  // Aviso de wallet que não assina (depois do `rsa` 0.10): o endereço e o saldo
  // só leem `n`, então a wallet que a reconstrução da chave recusa aparece
  // normal; `arweave_wallet_can_sign` é quem diz que publicar vai falhar.
  const CANNOT_SIGN = /can't use this wallet to sign/;

  function mockExistingWallet(canSign: () => Promise<boolean>, winston = String(2 * 1e12)) {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "arweave_wallet_exists") return Promise.resolve(true);
      if (cmd === "arweave_wallet_address") return Promise.resolve(ADDRESS);
      if (cmd === "arweave_wallet_balance") return Promise.resolve(winston); // padrão: 2 AR
      if (cmd === "arweave_wallet_can_sign") return canSign();
      if (cmd === "arweave_wallet_transactions") return Promise.resolve([]);
      throw new Error(`unexpected invoke: ${cmd}`);
    });
  }

  const invokedCommands = () => invokeMock.mock.calls.map(([c]) => c);

  it("warns that the wallet cannot sign, keeping the address and the balance on screen", async () => {
    mockExistingWallet(() => Promise.resolve(false));

    render(<ArweaveDashboard />);

    expect(await screen.findByText(CANNOT_SIGN)).toBeInTheDocument();
    expect(screen.getByText(ADDRESS)).toBeInTheDocument();
    expect(await screen.findByText("Balance: 2.000000 AR")).toBeInTheDocument();
    expect(invokedCommands()).toContain("arweave_wallet_can_sign");
  });

  // Com saldo 0 e wallet que não assina, o "compre AR e envie para o endereço
  // acima" mandaria financiar uma chave da qual o app não gasta.
  it("does not ask to fund the wallet when it cannot sign, even with a zero balance", async () => {
    mockExistingWallet(() => Promise.resolve(false), "0");

    render(<ArweaveDashboard />);

    expect(await screen.findByText(CANNOT_SIGN)).toBeInTheDocument();
    expect(await screen.findByText("Balance: 0.000000 AR")).toBeInTheDocument();
    expect(screen.queryByText(/No balance yet/)).not.toBeInTheDocument();
  });

  it("still asks to fund a zero-balance wallet that can sign", async () => {
    mockExistingWallet(() => Promise.resolve(true), "0");

    render(<ArweaveDashboard />);

    expect(await screen.findByText(/No balance yet/)).toBeInTheDocument();
    expect(screen.queryByText(CANNOT_SIGN)).not.toBeInTheDocument();
  });

  it("shows no warning when the wallet can sign", async () => {
    mockExistingWallet(() => Promise.resolve(true));

    render(<ArweaveDashboard />);

    expect(await screen.findByText("Balance: 2.000000 AR")).toBeInTheDocument();
    expect(invokedCommands()).toContain("arweave_wallet_can_sign");
    expect(screen.queryByText(CANNOT_SIGN)).not.toBeInTheDocument();
  });

  // Se a checagem falha (keyring fora, entrada inválida), a tela não inventa um
  // alarme que o código não provou: o endereço e o saldo seguem aparecendo.
  it("shows no warning when the check itself fails, and still shows the address and the balance", async () => {
    mockExistingWallet(() => Promise.reject("keyring unavailable"));

    render(<ArweaveDashboard />);

    expect(await screen.findByText("Balance: 2.000000 AR")).toBeInTheDocument();
    expect(screen.getByText(ADDRESS)).toBeInTheDocument();
    expect(invokedCommands()).toContain("arweave_wallet_can_sign");
    expect(screen.queryByText(CANNOT_SIGN)).not.toBeInTheDocument();
  });

  it("does not check the signing when there is no wallet", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "arweave_wallet_exists") return Promise.resolve(false);
      throw new Error(`unexpected invoke: ${cmd}`);
    });

    render(<ArweaveDashboard />);

    expect(await screen.findByRole("button", { name: "Generate Arweave wallet" })).toBeInTheDocument();
    expect(invokedCommands()).not.toContain("arweave_wallet_can_sign");
  });

  it("shows a pending transaction (null block) without crashing", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "arweave_wallet_exists") return Promise.resolve(true);
      if (cmd === "arweave_wallet_address") return Promise.resolve(ADDRESS);
      if (cmd === "arweave_wallet_balance") return Promise.resolve("0");
      if (cmd === "arweave_wallet_transactions") {
        return Promise.resolve([
          {
            id: "tx-pending-1234",
            block_height: null,
            block_timestamp: null,
            fee_ar: "0.0002",
            quantity_ar: "1.5",
            recipient: "0xRecipient",
            app_name: null,
            content_type: null,
          },
        ]);
      }
      throw new Error(`unexpected invoke: ${cmd}`);
    });

    render(<ArweaveDashboard />);

    expect(await screen.findByText("Pending")).toBeInTheDocument();
    expect(await screen.findByText("1.5 AR")).toBeInTheDocument();
  });

  it("shows a retry option when history fails to load, without breaking the balance card", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "arweave_wallet_exists") return Promise.resolve(true);
      if (cmd === "arweave_wallet_address") return Promise.resolve(ADDRESS);
      if (cmd === "arweave_wallet_balance") return Promise.resolve(String(1e12));
      if (cmd === "arweave_wallet_transactions") return Promise.reject(new Error("POST /graphql retornou 500"));
      throw new Error(`unexpected invoke: ${cmd}`);
    });

    render(<ArweaveDashboard />);

    expect(await screen.findByText("Balance: 1.000000 AR")).toBeInTheDocument();
    expect(await screen.findByText("Failed to load history: Error: POST /graphql retornou 500")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });

  it("preserves the zero-balance warning", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "arweave_wallet_exists") return Promise.resolve(true);
      if (cmd === "arweave_wallet_address") return Promise.resolve(ADDRESS);
      if (cmd === "arweave_wallet_balance") return Promise.resolve("0");
      if (cmd === "arweave_wallet_transactions") return Promise.resolve([]);
      throw new Error(`unexpected invoke: ${cmd}`);
    });

    render(<ArweaveDashboard />);

    await waitFor(() =>
      expect(
        screen.getByText(
          'No balance yet — buy AR on an exchange and send it to the address above before clicking "Send".',
        ),
      ).toBeInTheDocument(),
    );
  });

  it("shows the device-local backup warning whenever a wallet exists", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "arweave_wallet_exists") return Promise.resolve(true);
      if (cmd === "arweave_wallet_address") return Promise.resolve(ADDRESS);
      if (cmd === "arweave_wallet_balance") return Promise.resolve(String(2 * 1e12)); // 2 AR, non-zero on purpose
      if (cmd === "arweave_wallet_transactions") return Promise.resolve([]);
      throw new Error(`unexpected invoke: ${cmd}`);
    });

    render(<ArweaveDashboard />);

    expect(
      await screen.findByText(
        "This wallet's keys live only on this device — back it up now via Vault → Export Backup, or you will permanently lose access to any funds if you lose or reinstall this device.",
      ),
    ).toBeInTheDocument();
  });
});
