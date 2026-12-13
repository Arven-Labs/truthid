import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ConnectLocalWallet } from "../ConnectLocalWallet";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const saveMock = vi.fn();
const openMock = vi.fn();
vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: (...args: unknown[]) => saveMock(...args),
  open: (...args: unknown[]) => openMock(...args),
}));

const readFileMock = vi.fn();
vi.mock("@tauri-apps/plugin-fs", () => ({
  writeFile: vi.fn(),
  readFile: (...args: unknown[]) => readFileMock(...args),
}));

const connectAsyncMock = vi.fn();
vi.mock("wagmi", () => ({
  useConnect: () => ({ connectAsync: connectAsyncMock }),
}));

vi.mock("../../connectors/localWallet", () => ({
  localWallet: { id: "localWallet" },
}));

const ADDRESS = "0xabc0000000000000000000000000000000000abc";

describe("ConnectLocalWallet", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    saveMock.mockReset();
    connectAsyncMock.mockReset();
  });

  it("shows the intro warning before any key is generated", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "local_wallet_exists") return Promise.resolve(false);
      throw new Error(`unexpected invoke: ${cmd}`);
    });

    render(<ConnectLocalWallet onBack={vi.fn()} />);

    expect(
      await screen.findByText(/only on this computer/i),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create local wallet" })).toBeInTheDocument();
  });

  // P117: com o keyring fora o backend recusa gerar com "keyring unavailable";
  // a tela mostra o texto traduzido de `describeSystemError`, não o erro cru.
  it("shows the translated keyring message when generating fails because the keyring is unavailable", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "local_wallet_exists") return Promise.resolve(false);
      if (cmd === "local_wallet_generate") {
        return Promise.reject(
          "keyring unavailable and no fallback file found: the OS keyring did not respond.",
        );
      }
      throw new Error(`unexpected invoke: ${cmd}`);
    });
    const user = userEvent.setup();
    render(<ConnectLocalWallet onBack={vi.fn()} />);

    await user.click(await screen.findByRole("button", { name: "Create local wallet" }));

    expect(
      await screen.findByText(/The system keyring is not available, so TruthID can't read its secrets/),
    ).toBeInTheDocument();
  });

  // P117, item 7: a saída para quem não tem keyring só aparece com o erro
  // "keyring unavailable" (o texto cru, antes da tradução).
  const KEYRING_UNAVAILABLE =
    "keyring unavailable and no fallback file found: the OS keyring did not respond. Unlock it and try again";

  it("offers to create the wallet in a file when generating fails because the keyring did not respond", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "local_wallet_exists") return Promise.resolve(false);
      if (cmd === "local_wallet_generate") return Promise.reject(KEYRING_UNAVAILABLE);
      throw new Error(`unexpected invoke: ${cmd}`);
    });
    render(<ConnectLocalWallet onBack={vi.fn()} />);

    await userEvent.click(await screen.findByRole("button", { name: "Create local wallet" }));

    expect(
      await screen.findByRole("button", { name: "Create wallet in a file" }),
    ).toBeInTheDocument();
  });

  it("does not offer it for any other generate error", async () => {
    const wrong: string[] = [];
    // Os dois últimos são erros reais de keyring que `describeSystemError`
    // traduz como "keyring indisponível" mas que NÃO são "sem keyring e sem
    // arquivo": a saída não pode aparecer (revisão do #197, I4).
    for (const message of [
      "boom",
      "já existe uma wallet local neste device",
      "keyring unavailable",
      "Platform secure storage failure: no D-Bus connection",
      "Secret Service: the collection is locked",
    ]) {
      invokeMock.mockReset();
      invokeMock.mockImplementation((cmd: string) => {
        if (cmd === "local_wallet_exists") return Promise.resolve(false);
        if (cmd === "local_wallet_generate") return Promise.reject(message);
        throw new Error(`unexpected invoke: ${cmd}`);
      });
      const { unmount } = render(<ConnectLocalWallet onBack={vi.fn()} />);
      await userEvent.click(await screen.findByRole("button", { name: "Create local wallet" }));
      await screen.findByText(/boom|já existe|system keyring is not available/);
      if (screen.queryByRole("button", { name: "Create wallet in a file" })) {
        wrong.push(message);
      }
      unmount();
    }
    expect(wrong).toEqual([]);
  });

  it("creates the wallet in a file after the confirmation and goes to the backup gate", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "local_wallet_exists") return Promise.resolve(false);
      if (cmd === "local_wallet_generate") return Promise.reject(KEYRING_UNAVAILABLE);
      if (cmd === "local_wallet_create_in_file") return Promise.resolve(ADDRESS);
      throw new Error(`unexpected invoke: ${cmd}`);
    });
    render(<ConnectLocalWallet onBack={vi.fn()} />);

    await userEvent.click(await screen.findByRole("button", { name: "Create local wallet" }));
    await userEvent.click(await screen.findByRole("button", { name: "Create wallet in a file" }));
    expect(screen.getByText(/owns your account/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(screen.getByRole("button", { name: "Create wallet" }));

    expect(await screen.findByText(ADDRESS)).toBeInTheDocument();
    expect(screen.getByText("Backup required")).toBeInTheDocument();
    expect(invokeMock.mock.calls.map(([c]) => c)).toEqual([
      "local_wallet_exists",
      "local_wallet_generate",
      "local_wallet_create_in_file",
    ]);
    expect(connectAsyncMock).not.toHaveBeenCalled();
  });

  it("calls onBack when the back button is clicked", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "local_wallet_exists") return Promise.resolve(false);
      throw new Error(`unexpected invoke: ${cmd}`);
    });
    const onBack = vi.fn();
    render(<ConnectLocalWallet onBack={onBack} />);

    await userEvent.click(screen.getByText(/Back/));
    expect(onBack).toHaveBeenCalled();
  });

  it("generates the wallet and shows the address + backup gate, without connecting yet", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "local_wallet_exists") return Promise.resolve(false);
      if (cmd === "local_wallet_generate") return Promise.resolve(ADDRESS);
      throw new Error(`unexpected invoke: ${cmd}`);
    });

    render(<ConnectLocalWallet onBack={vi.fn()} />);

    await userEvent.click(await screen.findByRole("button", { name: "Create local wallet" }));

    expect(await screen.findByText(ADDRESS)).toBeInTheDocument();
    expect(screen.getByText("Backup required")).toBeInTheDocument();
    expect(connectAsyncMock).not.toHaveBeenCalled();
  });

  it("shows an error if local_wallet_generate fails", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "local_wallet_exists") return Promise.resolve(false);
      if (cmd === "local_wallet_generate") return Promise.reject("já existe uma wallet local neste device");
      throw new Error(`unexpected invoke: ${cmd}`);
    });

    render(<ConnectLocalWallet onBack={vi.fn()} />);

    await userEvent.click(await screen.findByRole("button", { name: "Create local wallet" }));

    expect(await screen.findByText("já existe uma wallet local neste device")).toBeInTheDocument();
  });

  it("only calls connectAsync after the backup gate is confirmed (already-exported checkbox)", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "local_wallet_exists") return Promise.resolve(false);
      if (cmd === "local_wallet_generate") return Promise.resolve(ADDRESS);
      if (cmd === "confirm_local_wallet_backup") return Promise.resolve(undefined);
      throw new Error(`unexpected invoke: ${cmd}`);
    });
    connectAsyncMock.mockResolvedValue(undefined);

    render(<ConnectLocalWallet onBack={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Create local wallet" }));
    await screen.findByText("Backup required");

    expect(connectAsyncMock).not.toHaveBeenCalled();

    await userEvent.click(screen.getByText("I already exported a backup of this vault elsewhere"));
    await userEvent.click(screen.getByText("Confirm and continue"));

    await waitFor(() => expect(connectAsyncMock).toHaveBeenCalledWith({ connector: { id: "localWallet" } }));
    expect(invokeMock).toHaveBeenCalledWith("confirm_local_wallet_backup");
  });

  it("shows the existing-wallet screen with a Connect button when a local wallet already exists, without ever calling local_wallet_generate", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "local_wallet_exists") return Promise.resolve(true);
      if (cmd === "local_wallet_address") return Promise.resolve(ADDRESS);
      throw new Error(`unexpected invoke: ${cmd}`);
    });

    render(<ConnectLocalWallet onBack={vi.fn()} />);

    expect(await screen.findByText(ADDRESS)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect" })).toBeInTheDocument();
    expect(invokeMock).not.toHaveBeenCalledWith("local_wallet_generate");
  });

  it("calls connectAsync directly when Connect is clicked on the existing-wallet screen", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "local_wallet_exists") return Promise.resolve(true);
      if (cmd === "local_wallet_address") return Promise.resolve(ADDRESS);
      throw new Error(`unexpected invoke: ${cmd}`);
    });
    connectAsyncMock.mockResolvedValue(undefined);

    render(<ConnectLocalWallet onBack={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Connect" }));

    await waitFor(() => expect(connectAsyncMock).toHaveBeenCalledWith({ connector: { id: "localWallet" } }));
    expect(invokeMock).not.toHaveBeenCalledWith("local_wallet_generate");
  });

  it("shows an error and re-enables the Connect button if connectAsync rejects", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "local_wallet_exists") return Promise.resolve(true);
      if (cmd === "local_wallet_address") return Promise.resolve(ADDRESS);
      throw new Error(`unexpected invoke: ${cmd}`);
    });
    connectAsyncMock.mockRejectedValue(new Error("boom"));

    render(<ConnectLocalWallet onBack={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Connect" }));

    expect(await screen.findByText("Error: boom")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect" })).not.toBeDisabled();
  });

  it("disables the create button while local_wallet_generate is in flight, and only invokes it once", async () => {
    let resolveGenerate!: (addr: string) => void;
    const generatePromise = new Promise<string>((resolve) => {
      resolveGenerate = resolve;
    });
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "local_wallet_exists") return Promise.resolve(false);
      if (cmd === "local_wallet_generate") return generatePromise;
      throw new Error(`unexpected invoke: ${cmd}`);
    });

    render(<ConnectLocalWallet onBack={vi.fn()} />);
    const button = await screen.findByRole("button", { name: "Create local wallet" });

    await userEvent.click(button);
    expect(button).toBeDisabled();

    await userEvent.click(button);
    expect(invokeMock.mock.calls.filter((c) => c[0] === "local_wallet_generate")).toHaveLength(1);

    resolveGenerate(ADDRESS);
    expect(await screen.findByText(ADDRESS)).toBeInTheDocument();
  });

  it("falls back to the create flow if local_wallet_exists rejects", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "local_wallet_exists") return Promise.reject("boom");
      throw new Error(`unexpected invoke: ${cmd}`);
    });

    render(<ConnectLocalWallet onBack={vi.fn()} />);

    expect(await screen.findByRole("button", { name: "Create local wallet" })).toBeInTheDocument();
  });
});

// P123 (7 e 9): `local_wallet_exists` é true (a chave LÊ) e `local_wallet_address` falha
// (a chave não é válida). A tela diz a causa com texto fixo e oferece só o import.
// O erro de `derive_address` traz o tamanho da chave guardada: não vai para a tela.
// Texto real de `derive_address` (local_wallet.rs, `wallet_signing_key`).
const INVALID_KEY_ERROR = "the local wallet key must be 32 bytes, got 31";
const INVALID_TITLE = "The local wallet key can't be used";

describe("ConnectLocalWallet with a stored key that is not valid", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    connectAsyncMock.mockReset();
    openMock.mockReset();
    readFileMock.mockReset();
    openMock.mockResolvedValue("/tmp/backup.truthid-backup");
    readFileMock.mockResolvedValue(new Uint8Array([1, 2, 3]));
    vi.spyOn(window, "confirm").mockReturnValue(true);
  });

  // `address` rejeita até o import terminar; com `afterImport` ele passa a responder.
  function mockInvalidKey(afterImport: "valid" | "still-invalid") {
    let imported = false;
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "local_wallet_exists") return Promise.resolve(true);
      if (cmd === "local_wallet_address") {
        return imported && afterImport === "valid"
          ? Promise.resolve(ADDRESS)
          : Promise.reject(INVALID_KEY_ERROR);
      }
      if (cmd === "vault_import_backup") {
        imported = true;
        return Promise.resolve();
      }
      throw new Error(`unexpected invoke: ${cmd}`);
    });
  }

  async function importBackup() {
    await userEvent.type(
      document.querySelector('input[type="password"]') as HTMLInputElement,
      "backup-pw",
    );
    await userEvent.click(screen.getByRole("button", { name: "Choose file and import" }));
  }

  it("says the key can't be used, without the raw error, the create button or any export", async () => {
    mockInvalidKey("valid");

    render(<ConnectLocalWallet onBack={vi.fn()} />);

    expect(await screen.findByRole("heading", { name: INVALID_TITLE })).toBeInTheDocument();
    // O corpo é a causa (P123 9): o que a chave tem, o que o import aceita e a saída manual.
    expect(screen.getByText(/can't show its address/)).toBeInTheDocument();
    expect(screen.getByText(/keys of 24 to 31 bytes only/)).toBeInTheDocument();
    expect(screen.getByText(/BEFORE the key broke/)).toBeInTheDocument();
    expect(screen.getByText(/local_wallet\.key file or the system keyring entry/)).toBeInTheDocument();
    expect(screen.queryByText(/must be 32 bytes/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Create local wallet" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Export backup" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Choose file and import" })).toBeInTheDocument();
    expect(invokeMock).not.toHaveBeenCalledWith("local_wallet_generate");
  });

  // Só o erro de `derive_address` (chave inválida) abre esta tela. Uma chave VÁLIDA cujo 2º
  // acesso falha (keyring que não responde de novo) não pode cair numa tela que manda apagar
  // a chave dona da conta: segue como antes, no "intro".
  it("does not call a valid key invalid when reading its address fails for another reason", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "local_wallet_exists") return Promise.resolve(true);
      if (cmd === "local_wallet_address") {
        return Promise.reject(
          "keyring unavailable and no fallback file found: the OS keyring did not respond.",
        );
      }
      throw new Error(`unexpected invoke: ${cmd}`);
    });

    render(<ConnectLocalWallet onBack={vi.fn()} />);

    expect(await screen.findByRole("button", { name: "Create local wallet" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: INVALID_TITLE })).not.toBeInTheDocument();
  });

  it("goes back from this screen", async () => {
    mockInvalidKey("valid");
    const onBack = vi.fn();
    render(<ConnectLocalWallet onBack={onBack} />);
    await screen.findByRole("heading", { name: INVALID_TITLE });

    await userEvent.click(screen.getByRole("button", { name: /Back/ }));

    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("keeps Back enabled while the import is waiting for the file dialog", async () => {
    mockInvalidKey("valid");
    openMock.mockReturnValue(new Promise(() => {}));
    render(<ConnectLocalWallet onBack={vi.fn()} />);
    await screen.findByRole("heading", { name: INVALID_TITLE });

    await importBackup();

    expect(await screen.findByRole("button", { name: "Importing..." })).toBeDisabled();
    expect(screen.getByRole("button", { name: /Back/ })).toBeEnabled();
  });

  it("re-reads the wallet after the import and shows the existing-wallet screen with its address", async () => {
    mockInvalidKey("valid");
    render(<ConnectLocalWallet onBack={vi.fn()} />);
    await screen.findByRole("heading", { name: INVALID_TITLE });

    await importBackup();

    expect(await screen.findByText(ADDRESS)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Wallet found on this device" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: INVALID_TITLE })).not.toBeInTheDocument();
  });

  it("stays on this screen if the key is still not valid after the import", async () => {
    mockInvalidKey("still-invalid");
    render(<ConnectLocalWallet onBack={vi.fn()} />);
    await screen.findByRole("heading", { name: INVALID_TITLE });

    await importBackup();

    expect(await screen.findByText(/Backup imported/)).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: INVALID_TITLE })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Connect" })).not.toBeInTheDocument();
  });
});
