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
