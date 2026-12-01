import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LocalWalletBackupGate } from "../LocalWalletBackupGate";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const saveMock = vi.fn();
vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: (...args: unknown[]) => saveMock(...args),
  open: vi.fn(),
}));

const writeFileMock = vi.fn();
vi.mock("@tauri-apps/plugin-fs", () => ({
  writeFile: (...args: unknown[]) => writeFileMock(...args),
  readFile: vi.fn(),
}));

// Só a recusa "a wallet Arweave não pôde ser lida" abre o export parcial; o erro
// de keyring comum (cofre ou wallet local) não.
const ARWEAVE_UNREADABLE =
  "backup export refused: the Arweave wallet could not be read because the OS keyring did not respond";
const KEYRING_DOWN =
  "keyring unavailable and no fallback file found: the OS keyring did not respond.";

function passwordInputs(container: HTMLElement) {
  return Array.from(container.querySelectorAll<HTMLInputElement>('input[type="password"]'));
}

async function fillAndExport(container: HTMLElement) {
  const [password, confirm] = passwordInputs(container);
  await userEvent.type(password, "backup-pw");
  await userEvent.type(confirm, "backup-pw");
  await userEvent.click(screen.getByRole("button", { name: "Export and continue" }));
}

describe("LocalWalletBackupGate partial export", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    saveMock.mockReset();
    writeFileMock.mockReset();
    saveMock.mockResolvedValue("/tmp/backup.truthid-backup");
  });

  // P117: sem keyring o export da wallet local falhava e o gate virava beco sem
  // saída. A confirmação oferece o export parcial.
  it("offers the partial export when the export fails because the keyring did not respond, and keeps the password", async () => {
    invokeMock.mockRejectedValue(ARWEAVE_UNREADABLE);
    const { container } = render(<LocalWalletBackupGate onConfirmed={vi.fn()} inline />);

    await fillAndExport(container);

    expect(await screen.findByText("Export without the Arweave wallet?")).toBeInTheDocument();
    expect(passwordInputs(container).map((i) => i.value)).toEqual(["backup-pw", "backup-pw"]);
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  // Revisão do #198 (I1): com a confirmação aberta a senha não pode mudar, senão
  // a chave privada iria para um arquivo com uma senha que ninguém confirmou.
  it("locks the password fields while the partial confirmation is open", async () => {
    invokeMock.mockRejectedValue(ARWEAVE_UNREADABLE);
    const { container } = render(<LocalWalletBackupGate onConfirmed={vi.fn()} inline />);

    await fillAndExport(container);
    await screen.findByText("Export without the Arweave wallet?");

    expect(passwordInputs(container).map((i) => i.disabled)).toEqual([true, true]);
  });

  // Revisão do #198 (I2): o erro de keyring do cofre ou da wallet local não ganha
  // uma saída que não resolve.
  it("does not offer the partial export for the plain keyring error", async () => {
    invokeMock.mockRejectedValue(KEYRING_DOWN);
    const { container } = render(<LocalWalletBackupGate onConfirmed={vi.fn()} inline />);

    await fillAndExport(container);

    expect(await screen.findByText(/The system keyring is not available/)).toBeInTheDocument();
    expect(screen.queryByText("Export without the Arweave wallet?")).not.toBeInTheDocument();
  });

  it("does not offer it for any other export error, and clears the password as before", async () => {
    invokeMock.mockRejectedValue("wrong password");
    const { container } = render(<LocalWalletBackupGate onConfirmed={vi.fn()} inline />);

    await fillAndExport(container);

    expect(await screen.findByText("wrong password")).toBeInTheDocument();
    expect(screen.queryByText("Export without the Arweave wallet?")).not.toBeInTheDocument();
    expect(passwordInputs(container).map((i) => i.value)).toEqual(["", ""]);
  });

  it("exports without the unreadable wallets after the confirmation and then confirms the backup", async () => {
    invokeMock.mockImplementation((cmd: string, args?: { skipUnreadableWallets?: boolean }) => {
      if (cmd === "vault_export_backup") {
        return args?.skipUnreadableWallets ? Promise.resolve("AQID") : Promise.reject(ARWEAVE_UNREADABLE);
      }
      if (cmd === "confirm_local_wallet_backup") return Promise.resolve();
      throw new Error(`unexpected invoke: ${cmd}`);
    });
    const onConfirmed = vi.fn();
    const { container } = render(<LocalWalletBackupGate onConfirmed={onConfirmed} inline />);

    await fillAndExport(container);
    await userEvent.click(await screen.findByRole("checkbox", { name: /may not include the Arweave wallet/ }));
    await userEvent.click(screen.getByRole("button", { name: "Export anyway" }));

    await vi.waitFor(() => expect(onConfirmed).toHaveBeenCalledTimes(1));
    expect(invokeMock).toHaveBeenCalledWith("vault_export_backup", {
      password: "backup-pw",
      skipUnreadableWallets: true,
    });
    expect(invokeMock).toHaveBeenCalledWith("confirm_local_wallet_backup");
    expect(writeFileMock).toHaveBeenCalledTimes(1);
  });

  it("does not confirm the backup when the partial export is cancelled", async () => {
    invokeMock.mockRejectedValue(ARWEAVE_UNREADABLE);
    const onConfirmed = vi.fn();
    const { container } = render(<LocalWalletBackupGate onConfirmed={onConfirmed} inline />);

    await fillAndExport(container);
    await userEvent.click(await screen.findByRole("button", { name: "Cancel" }));

    expect(screen.queryByText("Export without the Arweave wallet?")).not.toBeInTheDocument();
    expect(onConfirmed).not.toHaveBeenCalled();
    expect(invokeMock.mock.calls.map(([c]) => c)).toEqual(["vault_export_backup"]);
  });
});
