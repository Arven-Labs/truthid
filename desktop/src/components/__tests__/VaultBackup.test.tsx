import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { VaultBackup } from "../VaultBackup";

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

const writeFileMock = vi.fn();
const readFileMock = vi.fn();
vi.mock("@tauri-apps/plugin-fs", () => ({
  writeFile: (...args: unknown[]) => writeFileMock(...args),
  readFile: (...args: unknown[]) => readFileMock(...args),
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

// P117 (ap): restore com o keyring fora. Só a recusa de texto próprio abre a
// confirmação; a senha do backup continua preenchida (a 2ª chamada precisa dela).
const RESTORE_UNREADABLE =
  "backup restore refused: a wallet in this backup could not be restored because the OS keyring did not respond and no wallet file exists";

function importPasswordInput(container: HTMLElement) {
  // O 3º campo de senha é o do import (os dois primeiros são os do export).
  return container.querySelectorAll<HTMLInputElement>('input[type="password"]')[2];
}

async function fillAndImport(container: HTMLElement) {
  await userEvent.type(importPasswordInput(container), "backup-pw");
  await userEvent.click(screen.getByRole("button", { name: "Choose file and import" }));
}

describe("VaultBackup restore to file", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    openMock.mockReset();
    readFileMock.mockReset();
    openMock.mockResolvedValue("/tmp/backup.truthid-backup");
    readFileMock.mockResolvedValue(new Uint8Array([1, 2, 3]));
    vi.spyOn(window, "confirm").mockReturnValue(true);
  });

  it("offers the restore into files when the restore is refused for an unreadable wallet, and keeps the password", async () => {
    invokeMock.mockRejectedValue(RESTORE_UNREADABLE);
    const { container } = render(<VaultBackup />);

    await fillAndImport(container);

    expect(await screen.findByText("Restore the wallets into files?")).toBeInTheDocument();
    expect(importPasswordInput(container).value).toBe("backup-pw");
  });

  it("does not offer it for the plain keyring error nor for any other restore error", async () => {
    for (const message of [KEYRING_DOWN, "wrong password"]) {
      invokeMock.mockReset();
      invokeMock.mockRejectedValue(message);
      const { container, unmount } = render(<VaultBackup />);

      await fillAndImport(container);

      await screen.findByText(message === KEYRING_DOWN ? /The system keyring is not available/ : message);
      expect(screen.queryByText("Restore the wallets into files?")).not.toBeInTheDocument();
      unmount();
    }
  });

  it("restores after the confirmation, with the flag, and shows the imported message", async () => {
    invokeMock.mockImplementation((cmd: string, args?: { restoreWalletsToFile?: boolean }) => {
      if (cmd === "vault_import_backup") {
        return args?.restoreWalletsToFile ? Promise.resolve() : Promise.reject(RESTORE_UNREADABLE);
      }
      throw new Error(`unexpected invoke: ${cmd}`);
    });
    const { container } = render(<VaultBackup />);

    await fillAndImport(container);
    await userEvent.click(await screen.findByRole("checkbox", { name: /stored unencrypted in files/ }));
    await userEvent.click(screen.getByRole("button", { name: "Restore anyway" }));

    expect(await screen.findByText(/Backup imported/)).toBeInTheDocument();
    expect(invokeMock).toHaveBeenLastCalledWith("vault_import_backup", {
      blobB64: "AQID",
      password: "backup-pw",
      restoreWalletsToFile: true,
    });
    expect(screen.queryByText("Restore the wallets into files?")).not.toBeInTheDocument();
  });

  it("closes the confirmation on cancel without calling again", async () => {
    invokeMock.mockRejectedValue(RESTORE_UNREADABLE);
    const { container } = render(<VaultBackup />);
    await fillAndImport(container);
    await screen.findByText("Restore the wallets into files?");

    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByText("Restore the wallets into files?")).not.toBeInTheDocument();
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it("locks the import password field while the confirmation is open", async () => {
    invokeMock.mockRejectedValue(RESTORE_UNREADABLE);
    const { container } = render(<VaultBackup />);

    await fillAndImport(container);
    await screen.findByText("Restore the wallets into files?");

    expect(importPasswordInput(container).disabled).toBe(true);
  });
});

// P168: cartão do backup que não decifra com a chave do cofre deste device. A
// recusa de texto próprio abre a confirmação "restaurar sem o número e o CVV".
const CARDS_UNREADABLE =
  "backup restore refused: a card in this backup could not be read with the vault key of this device";
const CARDS_TITLE = "Restore without the card number and CVV?";

describe("VaultBackup restore without unreadable cards", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    openMock.mockReset();
    readFileMock.mockReset();
    openMock.mockResolvedValue("/tmp/backup.truthid-backup");
    readFileMock.mockResolvedValue(new Uint8Array([1, 2, 3]));
    vi.spyOn(window, "confirm").mockReturnValue(true);
  });

  it("asks before restoring without the cards, keeping and locking the password", async () => {
    invokeMock.mockRejectedValue(CARDS_UNREADABLE);
    const { container } = render(<VaultBackup />);

    await fillAndImport(container);

    expect(await screen.findByText(CARDS_TITLE)).toBeInTheDocument();
    expect(importPasswordInput(container).value).toBe("backup-pw");
    expect(importPasswordInput(container).disabled).toBe(true);
    expect(screen.queryByText(CARDS_UNREADABLE)).not.toBeInTheDocument();
  });

  it("restores after the confirmation, with the flag, and shows the imported message", async () => {
    invokeMock.mockImplementation((_cmd: string, args?: { blankUnreadableCards?: boolean }) =>
      args?.blankUnreadableCards ? Promise.resolve() : Promise.reject(CARDS_UNREADABLE),
    );
    const { container } = render(<VaultBackup />);

    await fillAndImport(container);
    await userEvent.click(await screen.findByRole("button", { name: "Restore without them" }));

    expect(await screen.findByText(/Backup imported/)).toBeInTheDocument();
    expect(invokeMock).toHaveBeenLastCalledWith("vault_import_backup", {
      blobB64: "AQID",
      password: "backup-pw",
      blankUnreadableCards: true,
    });
    expect(screen.queryByText(CARDS_TITLE)).not.toBeInTheDocument();
    expect(importPasswordInput(container).value).toBe("");
  });

  it("keeps the card consent when the wallets then need their own confirmation", async () => {
    invokeMock.mockImplementation(
      (_cmd: string, args?: { blankUnreadableCards?: boolean; restoreWalletsToFile?: boolean }) => {
        if (!args?.blankUnreadableCards) return Promise.reject(CARDS_UNREADABLE);
        if (!args.restoreWalletsToFile) return Promise.reject(RESTORE_UNREADABLE);
        return Promise.resolve();
      },
    );
    const { container } = render(<VaultBackup />);

    await fillAndImport(container);
    await userEvent.click(await screen.findByRole("button", { name: "Restore without them" }));
    await userEvent.click(await screen.findByRole("checkbox", { name: /stored unencrypted in files/ }));
    expect(screen.queryByText(CARDS_TITLE)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Restore anyway" }));

    expect(await screen.findByText(/Backup imported/)).toBeInTheDocument();
    expect(invokeMock).toHaveBeenCalledTimes(3);
    expect(invokeMock).toHaveBeenLastCalledWith("vault_import_backup", {
      blobB64: "AQID",
      password: "backup-pw",
      blankUnreadableCards: true,
      restoreWalletsToFile: true,
    });
  });

  it("restores nothing on cancel, and the next attempt goes without the consent", async () => {
    invokeMock.mockRejectedValue(CARDS_UNREADABLE);
    const { container } = render(<VaultBackup />);
    await fillAndImport(container);
    await screen.findByText(CARDS_TITLE);

    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByText(CARDS_TITLE)).not.toBeInTheDocument();
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(importPasswordInput(container).value).toBe("");

    await fillAndImport(container);
    await screen.findByText(CARDS_TITLE);
    expect(invokeMock).toHaveBeenLastCalledWith("vault_import_backup", {
      blobB64: "AQID",
      password: "backup-pw",
    });
  });
});

// P123 (9): a tela da wallet local com a chave inválida embute só o import. O export
// copia a chave sem validar (P123 8) e geraria um backup que o import recusa.
describe("VaultBackup importOnly", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    openMock.mockReset();
    readFileMock.mockReset();
    openMock.mockResolvedValue("/tmp/backup.truthid-backup");
    readFileMock.mockResolvedValue(new Uint8Array([1, 2, 3]));
    vi.spyOn(window, "confirm").mockReturnValue(true);
  });

  it("shows only the import card: no title, no export, one password field", () => {
    const { container } = render(<VaultBackup importOnly />);

    expect(screen.getByRole("button", { name: "Choose file and import" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Import" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Backup" })).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Export" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Export backup" })).not.toBeInTheDocument();
    expect(container.querySelectorAll('input[type="password"]')).toHaveLength(1);
  });

  it("imports with the only password field and calls onImported", async () => {
    invokeMock.mockResolvedValue(undefined);
    const onImported = vi.fn();
    const { container } = render(<VaultBackup importOnly onImported={onImported} />);

    await userEvent.type(container.querySelector('input[type="password"]')!, "backup-pw");
    await userEvent.click(screen.getByRole("button", { name: "Choose file and import" }));

    expect(await screen.findByText(/Backup imported/)).toBeInTheDocument();
    expect(invokeMock).toHaveBeenCalledWith("vault_import_backup", {
      blobB64: "AQID",
      password: "backup-pw",
    });
    expect(onImported).toHaveBeenCalledTimes(1);
  });

  // Controle (caracterização): sem a prop o componente é o de sempre.
  it("keeps the export card and the title without the prop", () => {
    const { container } = render(<VaultBackup />);

    expect(screen.getByRole("heading", { name: "Backup" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Export backup" })).toBeInTheDocument();
    expect(container.querySelectorAll('input[type="password"]')).toHaveLength(3);
  });
});
