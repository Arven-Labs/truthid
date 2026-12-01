import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import { useVaultBackup } from "../useVaultBackup";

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

const KEYRING_DOWN =
  "keyring unavailable and no fallback file found: the OS keyring did not respond.";
const TRANSLATED = /The system keyring is not available, so TruthID can't read its secrets/;

describe("useVaultBackup", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    saveMock.mockReset();
    openMock.mockReset();
    writeFileMock.mockReset();
    readFileMock.mockReset();
  });

  // P117: com o keyring fora o export recusa; o texto mostrado é o traduzido.
  it("shows the translated keyring message when the export fails because the keyring is unavailable", async () => {
    saveMock.mockResolvedValue("/tmp/backup.truthid-backup");
    invokeMock.mockRejectedValue(KEYRING_DOWN);
    const { result } = renderHook(() => useVaultBackup());

    await act(async () => {
      await result.current.exportBackup("pw");
    });

    expect(result.current.exportState).toBe("error");
    expect(result.current.exportError).toMatch(TRANSLATED);
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it("shows the translated keyring message when the import fails because the keyring is unavailable", async () => {
    openMock.mockResolvedValue("/tmp/backup.truthid-backup");
    readFileMock.mockResolvedValue(new Uint8Array([1, 2, 3]));
    invokeMock.mockRejectedValue(KEYRING_DOWN);
    const { result } = renderHook(() => useVaultBackup());

    await act(async () => {
      await result.current.importBackup("pw");
    });

    expect(result.current.importState).toBe("error");
    expect(result.current.importError).toMatch(TRANSLATED);
  });

  // Controle: um erro que não é de keyring passa intacto (mesmo texto de antes).
  it("keeps any other error message as it is", async () => {
    saveMock.mockResolvedValue("/tmp/backup.truthid-backup");
    invokeMock.mockRejectedValue("wrong password");
    const { result } = renderHook(() => useVaultBackup());

    await act(async () => {
      await result.current.exportBackup("pw");
    });

    expect(result.current.exportError).toBe("wrong password");
  });
});

// P117: export parcial. Quando o export falha com "keyring fora e sem arquivo",
// o hook deixa uma confirmação pendente; só depois dela exporta de novo, sem as
// wallets que o keyring não respondeu.
describe("useVaultBackup partial export", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    saveMock.mockReset();
    openMock.mockReset();
    writeFileMock.mockReset();
    readFileMock.mockReset();
  });

  it("leaves a confirmation pending, without writing the file, when the export fails because the keyring did not respond", async () => {
    saveMock.mockResolvedValue("/tmp/backup.truthid-backup");
    invokeMock.mockRejectedValue(KEYRING_DOWN);
    const { result } = renderHook(() => useVaultBackup());

    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.exportBackup("pw");
    });

    expect(outcome).toBe("partial");
    expect(result.current.partialPending).toBe(true);
    expect(result.current.exportError).toMatch(TRANSLATED);
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it("does not leave a confirmation pending for any other error", async () => {
    const wrong: string[] = [];
    for (const message of [
      "wrong password",
      "keyring unavailable",
      "device key file exists but is empty",
    ]) {
      invokeMock.mockReset();
      saveMock.mockResolvedValue("/tmp/backup.truthid-backup");
      invokeMock.mockRejectedValue(message);
      const { result, unmount } = renderHook(() => useVaultBackup());

      let outcome: string | undefined;
      await act(async () => {
        outcome = await result.current.exportBackup("pw");
      });

      if (outcome !== "error" || result.current.partialPending) wrong.push(message);
      unmount();
    }
    expect(wrong).toEqual([]);
  });

  it("sends only the password on the first call", async () => {
    saveMock.mockResolvedValue("/tmp/backup.truthid-backup");
    invokeMock.mockRejectedValue(KEYRING_DOWN);
    const { result } = renderHook(() => useVaultBackup());

    await act(async () => {
      await result.current.exportBackup("pw");
    });

    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("vault_export_backup", { password: "pw" });
  });

  it("exports again with skipUnreadableWallets after the confirmation, reusing the path already chosen", async () => {
    saveMock.mockResolvedValue("/tmp/backup.truthid-backup");
    invokeMock.mockRejectedValueOnce(KEYRING_DOWN).mockResolvedValueOnce("AQID");
    const { result } = renderHook(() => useVaultBackup());
    await act(async () => {
      await result.current.exportBackup("pw");
    });

    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.confirmPartialExport("pw");
    });

    expect(outcome).toBe("done");
    expect(invokeMock).toHaveBeenLastCalledWith("vault_export_backup", {
      password: "pw",
      skipUnreadableWallets: true,
    });
    expect(saveMock).toHaveBeenCalledTimes(1);
    expect(writeFileMock).toHaveBeenCalledWith("/tmp/backup.truthid-backup", expect.anything());
    expect(result.current.exportState).toBe("done");
    expect(result.current.partialPending).toBe(false);
  });

  it("closes the confirmation on cancel and exports nothing more", async () => {
    saveMock.mockResolvedValue("/tmp/backup.truthid-backup");
    invokeMock.mockRejectedValue(KEYRING_DOWN);
    const { result } = renderHook(() => useVaultBackup());
    await act(async () => {
      await result.current.exportBackup("pw");
    });

    act(() => {
      result.current.cancelPartialExport();
    });

    expect(result.current.partialPending).toBe(false);
    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(writeFileMock).not.toHaveBeenCalled();
  });
});
