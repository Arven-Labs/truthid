import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { VaultBackup } from "../VaultBackup";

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

function exportPasswordInputs(container: HTMLElement) {
  // Os dois primeiros campos de senha são os do export; o do import vem depois.
  return Array.from(container.querySelectorAll<HTMLInputElement>('input[type="password"]')).slice(0, 2);
}

async function fillAndExport(container: HTMLElement) {
  const [password, confirm] = exportPasswordInputs(container);
  await userEvent.type(password, "backup-pw");
  await userEvent.type(confirm, "backup-pw");
  await userEvent.click(screen.getByRole("button", { name: "Export backup" }));
}

describe("VaultBackup partial export", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    saveMock.mockReset();
    writeFileMock.mockReset();
    saveMock.mockResolvedValue("/tmp/backup.truthid-backup");
  });

  it("offers the partial export when the export fails because the keyring did not respond, and keeps the password", async () => {
    invokeMock.mockRejectedValue(ARWEAVE_UNREADABLE);
    const { container } = render(<VaultBackup />);

    await fillAndExport(container);

    expect(await screen.findByText("Export without the Arweave wallet?")).toBeInTheDocument();
    expect(exportPasswordInputs(container).map((i) => i.value)).toEqual(["backup-pw", "backup-pw"]);
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it("locks the export password fields while the partial confirmation is open", async () => {
    invokeMock.mockRejectedValue(ARWEAVE_UNREADABLE);
    const { container } = render(<VaultBackup />);

    await fillAndExport(container);
    await screen.findByText("Export without the Arweave wallet?");

    expect(exportPasswordInputs(container).map((i) => i.disabled)).toEqual([true, true]);
  });

  it("does not offer the partial export for the plain keyring error", async () => {
    invokeMock.mockRejectedValue(KEYRING_DOWN);
    const { container } = render(<VaultBackup />);

    await fillAndExport(container);

    expect(await screen.findByText(/The system keyring is not available/)).toBeInTheDocument();
    expect(screen.queryByText("Export without the Arweave wallet?")).not.toBeInTheDocument();
  });

  it("does not offer it for any other export error", async () => {
    invokeMock.mockRejectedValue("wrong password");
    const { container } = render(<VaultBackup />);

    await fillAndExport(container);

    expect(await screen.findByText("wrong password")).toBeInTheDocument();
    expect(screen.queryByText("Export without the Arweave wallet?")).not.toBeInTheDocument();
    expect(exportPasswordInputs(container).map((i) => i.value)).toEqual(["", ""]);
  });

  it("exports without the unreadable wallets after the confirmation and shows the saved message", async () => {
    invokeMock.mockImplementation((cmd: string, args?: { skipUnreadableWallets?: boolean }) => {
      if (cmd === "vault_export_backup") {
        return args?.skipUnreadableWallets ? Promise.resolve("AQID") : Promise.reject(ARWEAVE_UNREADABLE);
      }
      throw new Error(`unexpected invoke: ${cmd}`);
    });
    const { container } = render(<VaultBackup />);

    await fillAndExport(container);
    await userEvent.click(await screen.findByRole("checkbox", { name: /may not include the Arweave wallet/ }));
    await userEvent.click(screen.getByRole("button", { name: "Export anyway" }));

    expect(await screen.findByText("Backup saved ✓")).toBeInTheDocument();
    expect(invokeMock).toHaveBeenCalledWith("vault_export_backup", {
      password: "backup-pw",
      skipUnreadableWallets: true,
    });
    expect(writeFileMock).toHaveBeenCalledTimes(1);
  });
});
