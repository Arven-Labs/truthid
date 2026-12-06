import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ArweaveDashboard } from "../ArweaveDashboard";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const openMock = vi.fn();
vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: (...args: unknown[]) => openMock(...args),
}));

const readFileMock = vi.fn();
vi.mock("@tauri-apps/plugin-fs", () => ({
  readFile: (...args: unknown[]) => readFileMock(...args),
}));

const ADDRESS = "arweave-address-1";

describe("ArweaveDashboard", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    openMock.mockReset();
    readFileMock.mockReset();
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
    // Premissa do teste da faixa de ilegível: o título do cartão de histórico existe
    // no caminho legível (elemento inteiro, não substring).
    expect(screen.getByText("Transaction history")).toBeInTheDocument();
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

  // ---- Importar / trocar a wallet pelo arquivo (PR #425) ----
  //
  // O estado da wallet vive no mock: `walletJwk` é o que o backend "guarda"
  // (null = sem wallet), e `arweave_import_wallet` o troca. `canSign` diz se a
  // wallet atual assina. A recarga depois do import lê o estado novo.
  const JWK_TEXT = '{"kty":"RSA","n":"abc"}';
  const NEW_ADDRESS = "arweave-address-NEW";
  const IMPORT_BUTTON = "Import wallet from file";
  const REPLACE_BUTTON = "Replace wallet from file";

  function mockWalletBackend(initial: { exists: boolean; canSign: boolean }) {
    const state = { ...initial };
    invokeMock.mockImplementation((cmd: string, args?: { jwkJson?: string }) => {
      if (cmd === "arweave_wallet_exists") return Promise.resolve(state.exists);
      if (cmd === "arweave_wallet_address") {
        return Promise.resolve(state.exists ? (state.canSign ? NEW_ADDRESS : ADDRESS) : "");
      }
      if (cmd === "arweave_wallet_can_sign") return Promise.resolve(state.canSign);
      if (cmd === "arweave_wallet_balance") return Promise.resolve(String(2 * 1e12));
      if (cmd === "arweave_wallet_transactions") return Promise.resolve([]);
      if (cmd === "arweave_wallet_import_preview") return Promise.resolve(NEW_ADDRESS);
      if (cmd === "arweave_import_wallet") {
        state.exists = true;
        state.canSign = true;
        return Promise.resolve(NEW_ADDRESS);
      }
      throw new Error(`unexpected invoke: ${cmd} ${JSON.stringify(args)}`);
    });
    return state;
  }

  function pickFile(text = JWK_TEXT) {
    openMock.mockResolvedValue("/home/user/wallet.json");
    readFileMock.mockResolvedValue(new TextEncoder().encode(text));
  }

  it("imports a wallet from a file when there is none, showing the new address first", async () => {
    mockWalletBackend({ exists: false, canSign: false });
    pickFile();
    const user = userEvent.setup();

    render(<ArweaveDashboard />);
    await user.click(await screen.findByRole("button", { name: IMPORT_BUTTON }));

    // O endereço novo aparece ANTES de gravar (preview), e nada foi importado.
    expect(await screen.findByText(NEW_ADDRESS)).toBeInTheDocument();
    expect(invokedCommands()).not.toContain("arweave_import_wallet");
    expect(invokeMock).toHaveBeenCalledWith("arweave_wallet_import_preview", { jwkJson: JWK_TEXT });

    await user.click(screen.getByRole("button", { name: "Import wallet" }));

    // "Importar" (sem wallet): o backend recebe `replace: false` e recusa se, no
    // meio do caminho, apareceu uma wallet (item (a) do P116).
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("arweave_import_wallet", {
        jwkJson: JWK_TEXT,
        replace: false,
      }),
    );
    // Recarregou: a wallet existe e a tela mostra o endereço dela.
    expect(await screen.findByText("Balance: 2.000000 AR")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: IMPORT_BUTTON })).not.toBeInTheDocument();
  });

  // Cada afirmação do texto da troca tem o seu teste: o vitest para na primeira
  // asserção que falha, então duas no mesmo teste só provariam a primeira.
  async function openReplacePanelForWalletThatCannotSign() {
    mockWalletBackend({ exists: true, canSign: false });
    pickFile();
    const user = userEvent.setup();
    render(<ArweaveDashboard />);
    expect(await screen.findByText(CANNOT_SIGN)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: REPLACE_BUTTON }));
    expect(await screen.findByText(NEW_ADDRESS)).toBeInTheDocument();
  }

  it("tells what to do when the .bak already exists: move it elsewhere, delete only if no longer needed", async () => {
    // O `.bak` que já existe pode guardar a única cópia de uma chave com saldo, então
    // o texto não manda apagá-lo sem condição.
    await openReplacePanelForWalletThatCannotSign();

    const replaceBody = screen.getByText(/TruthID can't sign with the current wallet/);
    expect(replaceBody.textContent).toMatch(
      /move that \.bak somewhere else \(delete it only if you no longer need it\) and try again/,
    );
  });

  it("acknowledgement says that a key in the keyring is erased and only an exported backup is a copy", async () => {
    await openReplacePanelForWalletThatCannotSign();

    expect(
      screen.getByRole("checkbox", { name: /current wallet will be replaced on this device/ }),
    ).toHaveAccessibleName(
      /if its key is in the system keyring, it is erased and TruthID keeps no copy of it \(only the exported backup, if you made one\)/,
    );
  });

  it("acknowledgement says that a wallet in a file is kept as a .bak", async () => {
    await openReplacePanelForWalletThatCannotSign();

    expect(
      screen.getByRole("checkbox", { name: /current wallet will be replaced on this device/ }),
    ).toHaveAccessibleName(/if it is in a file, the old file is kept as a \.bak/);
  });

  it("offers to replace a wallet that cannot sign, only after the acknowledgement", async () => {
    mockWalletBackend({ exists: true, canSign: false });
    pickFile();
    const user = userEvent.setup();

    render(<ArweaveDashboard />);
    expect(await screen.findByText(CANNOT_SIGN)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: REPLACE_BUTTON }));

    expect(await screen.findByText(NEW_ADDRESS)).toBeInTheDocument();
    // O texto vale para os dois lugares onde a wallet pode morar, sem prometer
    // `.bak` onde não há: no keyring a chave é apagada; em arquivo, o arquivo antigo
    // fica ao lado como `.bak` (cópia em texto plano), e um `.bak` já existente
    // impede a troca. O nome do arquivo é o de `arweave_wallet_path`.
    const replaceBody = screen.getByText(/TruthID can't sign with the current wallet/);
    expect(replaceBody.textContent).toMatch(
      /If its key is in the system keyring, the key is erased from this device/,
    );
    expect(replaceBody.textContent).toMatch(
      /If it is in a file \(arweave_wallet\.json\), the old file is kept next to it as arweave_wallet\.json\.bak/,
    );
    expect(replaceBody.textContent).toMatch(
      /plain-text copy without the protection of the system keyring/,
    );
    expect(replaceBody.textContent).toMatch(/if that \.bak already exists, nothing is changed/);
    expect(screen.getByText(CANNOT_SIGN).textContent).toMatch(
      /if it is stored in a file \(arweave_wallet\.json\), the old file is kept next to it as arweave_wallet\.json\.bak/,
    );
    const confirm = screen.getByRole("button", { name: "Replace wallet" });
    expect(confirm).toBeDisabled();
    const acknowledgement = screen.getByRole("checkbox", {
      name: /current wallet will be replaced on this device/,
    });
    await user.click(acknowledgement);
    expect(confirm).toBeEnabled();
    await user.click(confirm);

    // "Trocar" (com a ciência dada): o backend recebe `replace: true`.
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("arweave_import_wallet", {
        jwkJson: JWK_TEXT,
        replace: true,
      }),
    );
    // Depois de trocar a wallet assina: a faixa some.
    await waitFor(() => expect(screen.queryByText(CANNOT_SIGN)).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: REPLACE_BUTTON })).not.toBeInTheDocument();
    // O endereço da wallet nova é o que a tela mostra agora (o painel sumiu).
    expect(await screen.findByText(NEW_ADDRESS)).toBeInTheDocument();
    expect(screen.queryByText(ADDRESS)).not.toBeInTheDocument();
    expect(screen.queryByRole("group")).not.toBeInTheDocument();
  });

  it("drops the chosen file and the panel when cancelled, without importing", async () => {
    mockWalletBackend({ exists: true, canSign: false });
    pickFile();
    const user = userEvent.setup();

    render(<ArweaveDashboard />);
    await user.click(await screen.findByRole("button", { name: REPLACE_BUTTON }));
    expect(await screen.findByText(NEW_ADDRESS)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByText(NEW_ADDRESS)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: REPLACE_BUTTON })).toBeInTheDocument();
    expect(invokedCommands()).not.toContain("arweave_import_wallet");
  });

  it("refuses a file above the size cap before sending it to the backend", async () => {
    mockWalletBackend({ exists: false, canSign: false });
    openMock.mockResolvedValue("/home/user/huge.json");
    readFileMock.mockResolvedValue(new Uint8Array(64 * 1024 + 1));
    const user = userEvent.setup();

    render(<ArweaveDashboard />);
    await user.click(await screen.findByRole("button", { name: IMPORT_BUTTON }));

    expect(
      await screen.findByText(
        "Could not import the wallet: the file is too large to be an Arweave wallet key",
      ),
    ).toBeInTheDocument();
    expect(invokedCommands()).not.toContain("arweave_wallet_import_preview");
  });

  it("accepts a file exactly at the size cap", async () => {
    mockWalletBackend({ exists: false, canSign: false });
    openMock.mockResolvedValue("/home/user/wallet.json");
    readFileMock.mockResolvedValue(new Uint8Array(64 * 1024).fill(32));
    const user = userEvent.setup();

    render(<ArweaveDashboard />);
    await user.click(await screen.findByRole("button", { name: IMPORT_BUTTON }));

    expect(await screen.findByText(NEW_ADDRESS)).toBeInTheDocument();
    expect(invokedCommands()).toContain("arweave_wallet_import_preview");
  });

  it("clears a stale generate error once the import succeeds", async () => {
    const state = mockWalletBackend({ exists: false, canSign: false });
    pickFile();
    const user = userEvent.setup();
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd: string, args?: unknown) =>
      cmd === "arweave_generate_wallet" ? Promise.reject("generation failed") : base(cmd, args),
    );

    render(<ArweaveDashboard />);
    await user.click(await screen.findByRole("button", { name: "Generate Arweave wallet" }));
    expect(await screen.findByText("generation failed")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: IMPORT_BUTTON }));
    await user.click(await screen.findByRole("button", { name: "Import wallet" }));

    expect(await screen.findByText("Balance: 2.000000 AR")).toBeInTheDocument();
    expect(state.exists).toBe(true);
    expect(screen.queryByText("generation failed")).not.toBeInTheDocument();
  });

  // Item (a) do P116: a tela abriu sem wallet (keyring bloqueado), uma wallet
  // apareceu antes de confirmar, e o backend recusa o "Importar" com o marcador
  // `[wallet-changed]`. A tela descarta a chave, recarrega e AVISA que o arquivo
  // não foi importado, em vez de deixar o painel repetindo a recusa ou parecer
  // um import feito. Os textos abaixo são os literais de `IMPORT_REFUSED_WALLET_*`
  // (`arweave/mod.rs`; um teste Rust prende o marcador).
  const EXISTS_REFUSAL =
    "[wallet-changed] a wallet already exists on this device, so it was not replaced";
  const SIGNS_REFUSAL =
    "[wallet-changed] the current Arweave wallet can sign, so it is not replaced";
  const WALLET_CHANGED_NOTE = /wallet on this device is not the one this screen was showing/;

  function mockStaleScreen(refusal: string, after: { canSign: boolean }) {
    const state = { exists: false, canSign: after.canSign, imports: 0 };
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "arweave_wallet_exists") return Promise.resolve(state.exists);
      if (cmd === "arweave_wallet_address") return Promise.resolve(ADDRESS);
      if (cmd === "arweave_wallet_can_sign") return Promise.resolve(state.canSign);
      if (cmd === "arweave_wallet_balance") return Promise.resolve(String(2 * 1e12));
      if (cmd === "arweave_wallet_transactions") return Promise.resolve([]);
      if (cmd === "arweave_wallet_import_preview") return Promise.resolve(NEW_ADDRESS);
      if (cmd === "arweave_import_wallet") {
        state.imports += 1;
        if (state.imports === 1) {
          state.exists = true; // o keyring voltou: a wallet já estava lá
          return Promise.reject(refusal);
        }
        state.canSign = true;
        return Promise.resolve(NEW_ADDRESS);
      }
      throw new Error(`unexpected invoke: ${cmd}`);
    });
    return state;
  }

  it("reloads into the replace flow and says so when a wallet that cannot sign appeared", async () => {
    mockStaleScreen(EXISTS_REFUSAL, { canSign: false });
    pickFile();
    const user = userEvent.setup();

    render(<ArweaveDashboard />);
    await user.click(await screen.findByRole("button", { name: IMPORT_BUTTON }));
    await user.click(await screen.findByRole("button", { name: "Import wallet" }));

    // Recarregou: a faixa e o botão "Trocar" aparecem, o painel de importar (com
    // a chave escolhida) sumiu, e o aviso diz que o arquivo NÃO foi importado.
    expect(await screen.findByRole("button", { name: REPLACE_BUTTON })).toBeInTheDocument();
    expect(screen.getByText(CANNOT_SIGN)).toBeInTheDocument();
    expect(screen.getByText(WALLET_CHANGED_NOTE)).toBeInTheDocument();
    expect(screen.queryByRole("group")).not.toBeInTheDocument();
    expect(screen.queryByText(/Could not import the wallet/)).not.toBeInTheDocument();

    // Um import que termina (agora pelo fluxo "Trocar", com a ciência) apaga o aviso.
    await user.click(screen.getByRole("button", { name: REPLACE_BUTTON }));
    await user.click(
      await screen.findByRole("checkbox", { name: /current wallet will be replaced on this device/ }),
    );
    await user.click(screen.getByRole("button", { name: "Replace wallet" }));
    // Sinal POSITIVO de que recarregou (durante a recarga o dashboard devolve
    // `null` e toda ausência seria vacuosa): a 3ª leitura do estado da wallet
    // (abrir, recarga da recusa, recarga do import) e o saldo na tela.
    await waitFor(() =>
      expect(invokeMock.mock.calls.filter(([c]) => c === "arweave_wallet_exists")).toHaveLength(3),
    );
    expect(await screen.findByText("Balance: 2.000000 AR")).toBeInTheDocument();
    expect(screen.queryByText(CANNOT_SIGN)).not.toBeInTheDocument();
    expect(screen.queryByText(WALLET_CHANGED_NOTE)).not.toBeInTheDocument();
  });

  // O caso mais provável da mesma causa: a wallet que apareceu ASSINA. O backend
  // responde `SIGNS` (a checagem específica vem antes), e a tela também recarrega
  // e avisa, sem botão de importar nem de trocar.
  it("reloads and says so when the wallet that appeared can sign", async () => {
    mockStaleScreen(SIGNS_REFUSAL, { canSign: true });
    pickFile();
    const user = userEvent.setup();

    render(<ArweaveDashboard />);
    await user.click(await screen.findByRole("button", { name: IMPORT_BUTTON }));
    await user.click(await screen.findByRole("button", { name: "Import wallet" }));

    expect(await screen.findByText(WALLET_CHANGED_NOTE)).toBeInTheDocument();
    expect(await screen.findByText(ADDRESS)).toBeInTheDocument();
    expect(screen.queryByText(CANNOT_SIGN)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: IMPORT_BUTTON })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: REPLACE_BUTTON })).not.toBeInTheDocument();
    expect(screen.queryByRole("group")).not.toBeInTheDocument();
  });

  // Pendência (1) do P116: a tela abriu sem wallet (keyring bloqueado) e mostrou
  // "Gerar"; quando a pessoa clica, o backend vê uma wallet e recusa com o
  // marcador. A tela recarrega, mostra a wallet que já existia e AVISA que nada
  // foi gerado, sem mostrar o texto cru do backend. O literal abaixo é o de
  // `GENERATE_REFUSED_WALLET_EXISTS` (`arweave/mod.rs`; um teste Rust prende o
  // marcador).
  const GENERATE_REFUSAL =
    "[wallet-changed] a wallet already exists on this device, so a new one was not generated";
  // Texto da tela (`generateRefused`, en). NÃO pode casar com o texto cru do
  // backend ("…so a new one was not generated"): senão o esqueleto, que mostra o
  // erro cru, passaria por falso verde.
  const GENERATE_REFUSED_NOTE = /so no new wallet was generated/;

  function mockGenerateRefused(reloadShowsWallet: boolean) {
    const state = { exists: false, generates: 0 };
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "arweave_wallet_exists") return Promise.resolve(state.exists);
      if (cmd === "arweave_wallet_address") return Promise.resolve(ADDRESS);
      if (cmd === "arweave_wallet_can_sign") return Promise.resolve(true);
      if (cmd === "arweave_wallet_balance") return Promise.resolve(String(2 * 1e12));
      if (cmd === "arweave_wallet_transactions") return Promise.resolve([]);
      if (cmd === "arweave_generate_wallet") {
        state.generates += 1;
        if (state.generates === 1) {
          state.exists = reloadShowsWallet; // o keyring voltou: a wallet já estava lá
          return Promise.reject(GENERATE_REFUSAL);
        }
        return Promise.resolve(NEW_ADDRESS);
      }
      throw new Error(`unexpected invoke: ${cmd}`);
    });
    return state;
  }

  it("reloads the wallet that already existed and says nothing was generated", async () => {
    mockGenerateRefused(true);
    const user = userEvent.setup();

    render(<ArweaveDashboard />);
    await user.click(await screen.findByRole("button", { name: "Generate Arweave wallet" }));

    expect(await screen.findByText(GENERATE_REFUSED_NOTE)).toBeInTheDocument();
    expect(await screen.findByText(ADDRESS)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Generate Arweave wallet" })).not.toBeInTheDocument();
    // Nada do texto cru do backend ("…so a new one was not generated").
    expect(screen.queryByText(/a new one was not generated/)).not.toBeInTheDocument();
    expect(screen.queryByText(/wallet-changed/)).not.toBeInTheDocument();
  });

  // O recarregamento pode voltar sem wallet (o keyring caiu de novo): o aviso
  // fica, e gerar com sucesso depois o apaga. Sinal positivo de que terminou: o
  // endereço novo na tela (durante a recarga o dashboard devolve `null`).
  it("clears the nothing-was-generated note when a wallet is generated afterwards", async () => {
    mockGenerateRefused(false);
    const user = userEvent.setup();

    render(<ArweaveDashboard />);
    await user.click(await screen.findByRole("button", { name: "Generate Arweave wallet" }));
    expect(await screen.findByText(GENERATE_REFUSED_NOTE)).toBeInTheDocument();
    // A recusa recarregou a tela (2ª leitura de `arweave_wallet_exists`), e a
    // recarga voltou sem wallet: o botão "Gerar" está de volta, com o aviso.
    await waitFor(() =>
      expect(invokeMock.mock.calls.filter(([c]) => c === "arweave_wallet_exists")).toHaveLength(2),
    );

    await user.click(await screen.findByRole("button", { name: "Generate Arweave wallet" }));

    expect(await screen.findByText(NEW_ADDRESS)).toBeInTheDocument();
    expect(screen.queryByText(GENERATE_REFUSED_NOTE)).not.toBeInTheDocument();
  });

  it("offers no import or replace button when the current wallet can sign", async () => {
    mockWalletBackend({ exists: true, canSign: true });

    render(<ArweaveDashboard />);

    expect(await screen.findByText("Balance: 2.000000 AR")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: REPLACE_BUTTON })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: IMPORT_BUTTON })).not.toBeInTheDocument();
  });

  it("keeps the panel open and shows the error when the import is refused", async () => {
    const state = mockWalletBackend({ exists: true, canSign: false });
    pickFile();
    const user = userEvent.setup();
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "arweave_wallet_exists") return Promise.resolve(state.exists);
      if (cmd === "arweave_wallet_address") return Promise.resolve(ADDRESS);
      if (cmd === "arweave_wallet_can_sign") return Promise.resolve(false);
      if (cmd === "arweave_wallet_balance") return Promise.resolve(String(2 * 1e12));
      if (cmd === "arweave_wallet_transactions") return Promise.resolve([]);
      if (cmd === "arweave_wallet_import_preview") return Promise.resolve(NEW_ADDRESS);
      if (cmd === "arweave_import_wallet") return Promise.reject("the current wallet changed");
      throw new Error(`unexpected invoke: ${cmd}`);
    });

    render(<ArweaveDashboard />);
    await user.click(await screen.findByRole("button", { name: REPLACE_BUTTON }));
    await user.click(
      await screen.findByRole("checkbox", { name: /current wallet will be replaced on this device/ }),
    );
    await user.click(screen.getByRole("button", { name: "Replace wallet" }));

    expect(
      await screen.findByText("Could not import the wallet: the current wallet changed"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Replace wallet" })).toBeInTheDocument();
    expect(screen.getByText(CANNOT_SIGN)).toBeInTheDocument();
  });

  it("does nothing when the file dialog is cancelled", async () => {
    mockWalletBackend({ exists: false, canSign: false });
    openMock.mockResolvedValue(null);
    const user = userEvent.setup();

    render(<ArweaveDashboard />);
    await user.click(await screen.findByRole("button", { name: IMPORT_BUTTON }));

    await waitFor(() => expect(openMock).toHaveBeenCalled());
    expect(invokedCommands()).not.toContain("arweave_wallet_import_preview");
    expect(readFileMock).not.toHaveBeenCalled();
  });

  it("shows the error and never imports when the preview refuses the file", async () => {
    mockWalletBackend({ exists: false, canSign: false });
    pickFile("not a wallet");
    const user = userEvent.setup();
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd: string, args?: unknown) =>
      cmd === "arweave_wallet_import_preview"
        ? Promise.reject("this file is not an Arweave wallet key")
        : base(cmd, args),
    );

    render(<ArweaveDashboard />);
    await user.click(await screen.findByRole("button", { name: IMPORT_BUTTON }));

    expect(
      await screen.findByText("Could not import the wallet: this file is not an Arweave wallet key"),
    ).toBeInTheDocument();
    expect(invokedCommands()).not.toContain("arweave_import_wallet");
    expect(screen.queryByRole("button", { name: "Import wallet" })).not.toBeInTheDocument();
  });

  // ---- Wallet que existe mas não pôde ser lida ----
  //
  // O backend responde `arweave_wallet_unreadable_backup` com o caminho do `.bak`
  // quando a wallet é ilegível e está em arquivo (null em qualquer outro caso).
  // Antes, a tela só mostrava o erro do endereço, sem saída. O caminho abaixo é o
  // que o mock devolve: a tela o mostra como veio.
  const BAK_PATH = "/home/user/.truthid/arweave_wallet.json.bak";
  const UNREADABLE_NOTE = /could not read the Arweave wallet saved on this device/;
  const RAW_ADDRESS_ERROR = "JWK inválido: expected value at line 1 column 1";

  // Endereço que o backend ainda consegue calcular da wallet ilegível (o `n` está
  // inteiro); `null` = o cálculo falha (`RAW_ADDRESS_ERROR`).
  const OLD_ADDRESS = "arweave-address-OLD";

  function mockUnreadableWallet(backup: string | null, oldAddress: string | null = null) {
    const state = { unreadable: true };
    invokeMock.mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === "arweave_wallet_exists") return Promise.resolve(true);
      if (cmd === "arweave_wallet_unreadable_backup") {
        return Promise.resolve(state.unreadable ? backup : null);
      }
      if (cmd === "arweave_wallet_address") {
        if (!state.unreadable) return Promise.resolve(NEW_ADDRESS);
        return oldAddress === null ? Promise.reject(RAW_ADDRESS_ERROR) : Promise.resolve(oldAddress);
      }
      if (cmd === "arweave_wallet_can_sign") return Promise.resolve(true);
      if (cmd === "arweave_wallet_balance") return Promise.resolve(String(2 * 1e12));
      if (cmd === "arweave_wallet_transactions") return Promise.resolve([]);
      if (cmd === "arweave_wallet_import_preview") return Promise.resolve(NEW_ADDRESS);
      if (cmd === "arweave_import_wallet") {
        state.unreadable = false;
        return Promise.resolve(NEW_ADDRESS);
      }
      throw new Error(`unexpected invoke: ${cmd} ${JSON.stringify(args)}`);
    });
    return state;
  }

  it("says the wallet could not be read, names the .bak path and offers only the import", async () => {
    mockUnreadableWallet(BAK_PATH);

    render(<ArweaveDashboard />);

    const note = await screen.findByText(UNREADABLE_NOTE);
    expect(invokedCommands()).toContain("arweave_wallet_unreadable_backup");
    expect(note.textContent).toContain(BAK_PATH);
    // O `.bak` é cópia dos bytes crus (texto plano), gravada com 0o600
    // (`write_secret_file_new`); o texto diz as duas coisas, que não tem a proteção
    // do keyring, e que a pessoa pode apagá-lo depois de conferir a wallet nova.
    expect(note.textContent).toMatch(/plain-text copy of the old file/);
    expect(note.textContent).toMatch(/without the protection of the system keyring/);
    expect(note.textContent).toMatch(/permission 0600/);
    expect(note.textContent).toMatch(/you can delete it/);
    expect(screen.getByRole("button", { name: IMPORT_BUTTON })).toBeInTheDocument();
    // Sem "Gerar" (o backend recusa gerar sobre ela), sem o fluxo "Trocar" da
    // wallet que não assina, sem o erro cru do endereço e sem saldo nem histórico.
    expect(screen.queryByRole("button", { name: "Generate Arweave wallet" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: REPLACE_BUTTON })).not.toBeInTheDocument();
    expect(screen.queryByText(CANNOT_SIGN)).not.toBeInTheDocument();
    expect(screen.queryByText(RAW_ADDRESS_ERROR)).not.toBeInTheDocument();
    expect(invokedCommands()).not.toContain("arweave_wallet_balance");
    expect(invokedCommands()).not.toContain("arweave_wallet_transactions");
    // O endereço falhou: nenhuma linha de endereço antigo (comporta-se como antes).
    expect(screen.queryByText(/Address calculated from the unreadable wallet file/)).not.toBeInTheDocument();
  });

  // Quando o endereço ainda se calcula (o `n` está inteiro), a faixa mostra qual
  // wallet é, sem esconder o resto, e o painel diz qual endereço vai para o `.bak`.
  // Saldo e histórico NÃO são mostrados (a wallet não é lida como chave).
  it("shows the address of the unreadable wallet in the notice and in the confirmation panel", async () => {
    mockUnreadableWallet(BAK_PATH, OLD_ADDRESS);
    pickFile();
    const user = userEvent.setup();

    render(<ArweaveDashboard />);

    expect(await screen.findByText(UNREADABLE_NOTE)).toBeInTheDocument();
    expect(await screen.findByText(OLD_ADDRESS)).toBeInTheDocument();
    expect(screen.getByText(/Address calculated from the unreadable wallet file/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: IMPORT_BUTTON })).toBeInTheDocument();
    expect(invokedCommands()).not.toContain("arweave_wallet_balance");
    expect(invokedCommands()).not.toContain("arweave_wallet_transactions");
    // O endereço está setado e `exists` é true, mas o cartão de histórico não
    // aparece (o guard `unreadableBackup === null`). Caracterização: passa sobre o
    // código atual, a prova é a mutação. A premissa (o título existe no caminho
    // legível) está em "shows balance and history once a wallet exists".
    expect(screen.queryByText("Transaction history")).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: IMPORT_BUTTON }));
    const panel = await screen.findByRole("group");
    expect(within(panel).getByText(NEW_ADDRESS)).toBeInTheDocument();
    expect(within(panel).getByText(OLD_ADDRESS)).toBeInTheDocument();
    expect(within(panel).getByText(/Old wallet address, calculated from the file that goes to the backup/)).toBeInTheDocument();
  });

  it("imports over the unreadable wallet only after the acknowledgement, telling where the old file stays", async () => {
    const state = mockUnreadableWallet(BAK_PATH);
    pickFile();
    const user = userEvent.setup();

    render(<ArweaveDashboard />);
    await user.click(await screen.findByRole("button", { name: IMPORT_BUTTON }));

    // O endereço novo e o texto da troca aparecem ANTES de gravar; o texto diz
    // onde o arquivo antigo fica, com o caminho que o backend deu.
    expect(await screen.findByText(NEW_ADDRESS)).toBeInTheDocument();
    const body = screen.getByText(/The old wallet file is not erased: it is kept as/);
    expect(body.textContent).toContain(BAK_PATH);
    expect(body.textContent).toMatch(/as a plain-text copy without the protection of the system keyring/);
    expect(body.textContent).toMatch(/permission 0600/);
    expect(body.textContent).toMatch(/you can delete it/);
    // Sem endereço antigo calculável, o painel não tem a linha do endereço antigo.
    expect(screen.queryByText(/Old wallet address/)).not.toBeInTheDocument();
    expect(invokedCommands()).not.toContain("arweave_import_wallet");
    const confirm = screen.getByRole("button", { name: "Import wallet" });
    expect(confirm).toBeDisabled();
    await user.click(
      screen.getByRole("checkbox", {
        name: /current wallet file will be replaced and the old file kept as a plain-text backup/,
      }),
    );
    expect(confirm).toBeEnabled();
    await user.click(confirm);

    // `replace: true` é o que autoriza o backend a trocar uma wallet que existe.
    await waitFor(() =>
      expect(invokeMock).toHaveBeenCalledWith("arweave_import_wallet", {
        jwkJson: JWK_TEXT,
        replace: true,
      }),
    );
    // A tela recarregou (a wallet agora lê): a faixa e o painel somem.
    expect(await screen.findByText("Balance: 2.000000 AR")).toBeInTheDocument();
    expect(state.unreadable).toBe(false);
    expect(screen.queryByText(UNREADABLE_NOTE)).not.toBeInTheDocument();
    expect(screen.queryByRole("group")).not.toBeInTheDocument();
  });

  // Wallet ilegível que NÃO está em arquivo (o backend devolve null): sem `.bak`
  // para prometer, a tela fica como era (erro cru, sem importar). Não ter saída
  // para a ilegível no KEYRING é DECISÃO DO DONO (gravar o conteúdo do keyring em
  // texto plano, num `.bak`, foi recusado), não esquecimento.
  it("keeps the raw error and offers no import when the backend has no backup path to give", async () => {
    mockUnreadableWallet(null);

    render(<ArweaveDashboard />);

    expect(await screen.findByText(RAW_ADDRESS_ERROR)).toBeInTheDocument();
    expect(invokedCommands()).toContain("arweave_wallet_unreadable_backup");
    expect(screen.queryByText(UNREADABLE_NOTE)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: IMPORT_BUTTON })).not.toBeInTheDocument();
  });

  // O comando falhar (e não só devolver `null`) também deixa a tela como era.
  it("keeps the raw error and offers no import when asking for the backup path fails", async () => {
    mockUnreadableWallet(BAK_PATH);
    const base = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((cmd: string, args?: unknown) =>
      cmd === "arweave_wallet_unreadable_backup" ? Promise.reject("boom") : base(cmd, args),
    );

    render(<ArweaveDashboard />);

    expect(await screen.findByText(RAW_ADDRESS_ERROR)).toBeInTheDocument();
    expect(invokedCommands()).toContain("arweave_wallet_unreadable_backup");
    expect(screen.queryByText(UNREADABLE_NOTE)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: IMPORT_BUTTON })).not.toBeInTheDocument();
  });

  // Recusa do import (aqui, `.bak` já existente) no painel da ilegível: não é
  // `[wallet-changed]`, então o painel fica aberto com o erro e a chave escolhida
  // continua lá (confirmar de novo manda a mesma JWK), e a faixa não some.
  it("keeps the panel, the chosen file and the notice when the import is refused", async () => {
    mockUnreadableWallet(BAK_PATH, OLD_ADDRESS);
    const base = invokeMock.getMockImplementation()!;
    const REFUSAL =
      "a backup of the current wallet already exists next to it (same name plus .bak), so it is not replaced; move that backup away first";
    invokeMock.mockImplementation((cmd: string, args?: unknown) =>
      cmd === "arweave_import_wallet" ? Promise.reject(REFUSAL) : base(cmd, args),
    );
    pickFile();
    const user = userEvent.setup();

    render(<ArweaveDashboard />);
    await user.click(await screen.findByRole("button", { name: IMPORT_BUTTON }));
    await user.click(await screen.findByRole("checkbox", { name: /current wallet file will be replaced/ }));
    await user.click(screen.getByRole("button", { name: "Import wallet" }));

    expect(await screen.findByText(`Could not import the wallet: ${REFUSAL}`)).toBeInTheDocument();
    const panel = screen.getByRole("group");
    expect(within(panel).getByText(NEW_ADDRESS)).toBeInTheDocument();
    expect(screen.getByText(UNREADABLE_NOTE)).toBeInTheDocument();
    expect(screen.queryByText(WALLET_CHANGED_NOTE)).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Import wallet" }));
    await waitFor(() =>
      expect(
        invokeMock.mock.calls.filter(
          ([c, a]) =>
            c === "arweave_import_wallet" &&
            (a as { jwkJson: string; replace: boolean }).jwkJson === JWK_TEXT &&
            (a as { replace: boolean }).replace === true,
        ),
      ).toHaveLength(2),
    );
  });
});
