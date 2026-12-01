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

// A recusa do backend quando só a wallet Arweave não pôde ser lida (keyring
// fora): é por ELA que a UI oferece o export parcial.
const ARWEAVE_UNREADABLE =
  "backup export refused: the Arweave wallet could not be read because the OS keyring did not respond";

// P117: export parcial. Quando o export falha porque a Arweave não pôde ser
// lida, o hook deixa uma confirmação pendente; só depois dela exporta de novo,
// sem a Arweave. O erro de keyring do cofre ou da wallet local não abre isso.
describe("useVaultBackup partial export", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    saveMock.mockReset();
    openMock.mockReset();
    writeFileMock.mockReset();
    readFileMock.mockReset();
  });

  it("leaves a confirmation pending, without writing the file, when the Arweave wallet could not be read", async () => {
    saveMock.mockResolvedValue("/tmp/backup.truthid-backup");
    invokeMock.mockRejectedValue(ARWEAVE_UNREADABLE);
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

  // O erro de keyring do cofre ou da wallet local tem outro texto: o export
  // parcial não resolveria e a UI não pode prometer uma saída que não existe.
  it("does not leave a confirmation pending for any other error, including the plain keyring one", async () => {
    const wrong: string[] = [];
    for (const message of [
      "wrong password",
      KEYRING_DOWN,
      "keyring unavailable",
      "Permission denied (os error 13)",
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
    invokeMock.mockRejectedValue(ARWEAVE_UNREADABLE);
    const { result } = renderHook(() => useVaultBackup());

    await act(async () => {
      await result.current.exportBackup("pw");
    });

    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(invokeMock).toHaveBeenCalledWith("vault_export_backup", { password: "pw" });
  });

  it("exports again with skipUnreadableWallets after the confirmation, reusing the path already chosen", async () => {
    saveMock.mockResolvedValue("/tmp/backup.truthid-backup");
    invokeMock.mockRejectedValueOnce(ARWEAVE_UNREADABLE).mockResolvedValueOnce("AQID");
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

  it("does not reopen the confirmation when the partial export fails with the same error", async () => {
    saveMock.mockResolvedValue("/tmp/backup.truthid-backup");
    invokeMock.mockRejectedValue(ARWEAVE_UNREADABLE);
    const { result } = renderHook(() => useVaultBackup());
    await act(async () => {
      await result.current.exportBackup("pw");
    });

    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.confirmPartialExport("pw");
    });

    expect(outcome).toBe("error");
    expect(result.current.partialPending).toBe(false);
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  it("closes the confirmation on cancel and exports nothing more", async () => {
    saveMock.mockResolvedValue("/tmp/backup.truthid-backup");
    invokeMock.mockRejectedValue(ARWEAVE_UNREADABLE);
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

  // Revisão do #198 (I5): a confirmação só vale com um export parcial pendente.
  it("does not export when the confirmation is called without one pending", async () => {
    const { result } = renderHook(() => useVaultBackup());

    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.confirmPartialExport("pw");
    });

    expect(outcome).toBe("error");
    expect(invokeMock).not.toHaveBeenCalled();
    expect(writeFileMock).not.toHaveBeenCalled();
  });

  // Depois de um parcial concluído, um novo export pergunta o caminho de novo.
  it("asks for the path again on a new export after a partial one was completed", async () => {
    saveMock.mockResolvedValueOnce("/tmp/first.truthid-backup").mockResolvedValueOnce("/tmp/second.truthid-backup");
    invokeMock
      .mockRejectedValueOnce(ARWEAVE_UNREADABLE)
      .mockResolvedValueOnce("AQID")
      .mockResolvedValueOnce("BQID");
    const { result } = renderHook(() => useVaultBackup());
    await act(async () => {
      await result.current.exportBackup("pw");
    });
    await act(async () => {
      await result.current.confirmPartialExport("pw");
    });

    await act(async () => {
      await result.current.exportBackup("pw");
    });

    expect(saveMock).toHaveBeenCalledTimes(2);
    expect(writeFileMock).toHaveBeenLastCalledWith("/tmp/second.truthid-backup", expect.anything());
  });
});
