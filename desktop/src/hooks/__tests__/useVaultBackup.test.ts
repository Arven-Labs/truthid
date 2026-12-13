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

// A recusa do backend quando uma wallet do backup não pôde ser restaurada porque
// o keyring não respondeu e não há arquivo: é por ELA que a UI oferece restaurar
// as wallets em arquivo.
const RESTORE_UNREADABLE =
  "backup restore refused: a wallet in this backup could not be restored because the OS keyring did not respond and no wallet file exists";

// P117 (ap): restore com o keyring fora. A recusa de texto próprio deixa uma
// confirmação pendente (sem reler o arquivo); só depois dela o hook chama de
// novo, com o mesmo blob e `restoreWalletsToFile: true`.
describe("useVaultBackup restore to file", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    saveMock.mockReset();
    openMock.mockReset();
    writeFileMock.mockReset();
    readFileMock.mockReset();
    openMock.mockResolvedValue("/tmp/backup.truthid-backup");
    readFileMock.mockResolvedValue(new Uint8Array([1, 2, 3]));
  });

  it("leaves a confirmation pending, with no error shown, when the restore is refused for an unreadable wallet", async () => {
    invokeMock.mockRejectedValue(RESTORE_UNREADABLE);
    const { result } = renderHook(() => useVaultBackup());

    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.importBackup("pw");
    });

    expect(outcome).toBe("pending");
    expect(result.current.restorePending).toBe(true);
    expect(result.current.importError).toBeNull();
    expect(result.current.importState).toBe("idle");
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  // O erro de keyring comum (por exemplo o da chave do vault) tem outro texto: a
  // saída "restaurar em arquivo" não resolveria e a UI não pode prometê-la.
  it("does not leave a confirmation pending for any other error, including the plain keyring one and the export refusal", async () => {
    const wrong: string[] = [];
    for (const message of [
      "wrong password",
      KEYRING_DOWN,
      "keyring unavailable",
      "Permission denied (os error 13)",
      ARWEAVE_UNREADABLE,
    ]) {
      invokeMock.mockReset();
      invokeMock.mockRejectedValue(message);
      const { result, unmount } = renderHook(() => useVaultBackup());

      let outcome: string | undefined;
      await act(async () => {
        outcome = await result.current.importBackup("pw");
      });

      if (outcome !== "error" || result.current.restorePending) wrong.push(message);
      unmount();
    }
    expect(wrong).toEqual([]);
  });

  it("sends only the blob and the password on the first call", async () => {
    invokeMock.mockResolvedValue(undefined);
    const { result } = renderHook(() => useVaultBackup());

    await act(async () => {
      await result.current.importBackup("pw");
    });

    expect(invokeMock).toHaveBeenCalledWith("vault_import_backup", { blobB64: "AQID", password: "pw" });
  });

  it("calls again with the same blob and the flag after the confirmation, without reading the file again", async () => {
    invokeMock.mockRejectedValueOnce(RESTORE_UNREADABLE).mockResolvedValueOnce(undefined);
    const onImported = vi.fn();
    const { result } = renderHook(() => useVaultBackup(onImported));
    await act(async () => {
      await result.current.importBackup("pw");
    });

    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.confirmRestoreToFile("pw");
    });

    expect(outcome).toBe("done");
    expect(invokeMock).toHaveBeenLastCalledWith("vault_import_backup", {
      blobB64: "AQID",
      password: "pw",
      restoreWalletsToFile: true,
    });
    expect(openMock).toHaveBeenCalledTimes(1);
    expect(readFileMock).toHaveBeenCalledTimes(1);
    expect(result.current.restorePending).toBe(false);
    expect(result.current.importState).toBe("done");
    expect(onImported).toHaveBeenCalledTimes(1);
  });

  it("does nothing on confirm when no confirmation is pending", async () => {
    const { result } = renderHook(() => useVaultBackup());

    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.confirmRestoreToFile("pw");
    });

    expect(outcome).toBe("error");
    expect(invokeMock).not.toHaveBeenCalled();
  });

  it("drops the pending confirmation on cancel, and a later confirm does not call", async () => {
    invokeMock.mockRejectedValueOnce(RESTORE_UNREADABLE);
    const { result } = renderHook(() => useVaultBackup());
    await act(async () => {
      await result.current.importBackup("pw");
    });

    act(() => result.current.cancelRestoreToFile());
    expect(result.current.restorePending).toBe(false);

    await act(async () => {
      await result.current.confirmRestoreToFile("pw");
    });
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  // Se o restore com a flag também falha, o erro aparece e a confirmação não
  // reabre em laço (nem com o mesmo texto de recusa).
  it("shows the error and does not reopen the confirmation when the restore with the flag fails", async () => {
    invokeMock
      .mockRejectedValueOnce(RESTORE_UNREADABLE)
      .mockRejectedValueOnce(RESTORE_UNREADABLE);
    const { result } = renderHook(() => useVaultBackup());
    await act(async () => {
      await result.current.importBackup("pw");
    });

    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.confirmRestoreToFile("pw");
    });

    expect(outcome).toBe("error");
    expect(result.current.restorePending).toBe(false);
    expect(result.current.importState).toBe("error");
    expect(result.current.importError).not.toBeNull();
  });

  // Escolher outro arquivo depois de uma recusa pendente começa do zero.
  it("starts over on a new import after a pending confirmation", async () => {
    invokeMock.mockRejectedValueOnce(RESTORE_UNREADABLE).mockResolvedValueOnce(undefined);
    openMock.mockResolvedValueOnce("/tmp/first.truthid-backup").mockResolvedValueOnce(null);
    const { result } = renderHook(() => useVaultBackup());
    await act(async () => {
      await result.current.importBackup("pw");
    });

    await act(async () => {
      await result.current.importBackup("pw");
    });

    expect(result.current.restorePending).toBe(false);
    await act(async () => {
      await result.current.confirmRestoreToFile("pw");
    });
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });
});

// P117 (be): as duas recusas fixas de "criar em arquivo" (config.rs) também
// aparecem no restore. `describeSystemError` mostraria a de "o keyring
// respondeu" como "keyring indisponível" (o contrário) e a de "arquivo existe"
// crua em inglês: no restore elas têm texto próprio, que diz que o restore pode
// ter gravado uma das wallets e que repetir é seguro.
const CREATE_REFUSED_KEYRING_RESPONDED =
  "key creation in a file refused: the OS keyring responded, so use the normal flow";
const CREATE_REFUSED_FILE_EXISTS = "key creation in a file refused: a key file already exists";

describe("useVaultBackup restore refusals", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    openMock.mockReset();
    readFileMock.mockReset();
    openMock.mockResolvedValue("/tmp/backup.truthid-backup");
    readFileMock.mockResolvedValue(new Uint8Array([1, 2, 3]));
  });

  it("gives each creation-in-file refusal its own text on the restore, not the keyring one", async () => {
    const wrong: string[] = [];
    const cases: [string, RegExp][] = [
      [CREATE_REFUSED_KEYRING_RESPONDED, /keyring came back/],
      [CREATE_REFUSED_FILE_EXISTS, /already has a wallet file/],
      [
        "the Arweave wallet in this backup is not a valid key, so nothing was restored",
        /damaged or is not a valid key/,
      ],
      // P123 (7 e 8): as 3 recusas de gravação da chave local, com o texto exato do Rust
      // (`IMPORT_LOCAL_WALLET_*`, lib.rs). O fragmento esperado é só do texto novo (os
      // textos do Rust repetem frases como "OS keyring kept the invalid local wallet key").
      [
        "backup restore refused: the local wallet key on this device is not one this backup can replace (another key, an unreadable wallet file, or the OS keyring changed state), so the local wallet key was not written",
        /Part of the restore may already be done, such as the Arweave wallet/,
      ],
      [
        "backup restore refused: the OS keyring kept the invalid local wallet key, so the key in this backup was not applied",
        /left in the local_wallet\.key file, in plain text/,
      ],
      [
        "backup restore refused: the local wallet key was written but could not be read back to confirm it; check the wallet and try again",
        /do not create a new wallet/,
      ],
      // A recusa mais comum da tela da chave inválida: o erro de `derive_address` da chave
      // guardada (outra chave) ou da do backup (backup exportado depois de quebrar). Texto
      // fixo, sem o tamanho (P123 7).
      [
        "the local wallet key must be 32 bytes, got 31",
        /carries the same broken key\. Only a backup made before the key broke can repair it, and only when the stored key just lost its leading zeros/,
      ],
      ["the local wallet key is not valid hex", /A backup exported after the key broke/],
    ];
    for (const [raw, expected] of cases) {
      invokeMock.mockReset();
      invokeMock.mockRejectedValue(raw);
      const { result, unmount } = renderHook(() => useVaultBackup());

      let outcome: string | undefined;
      await act(async () => {
        outcome = await result.current.importBackup("pw");
      });

      const shown = result.current.importError ?? "";
      if (
        outcome !== "error" ||
        result.current.restorePending ||
        !expected.test(shown) ||
        TRANSLATED.test(shown)
      ) {
        wrong.push(`${raw} -> ${outcome} / ${shown}`);
      }
      unmount();
    }
    expect(wrong).toEqual([]);
  });

  // Controle: o mesmo fragmento dentro de outro texto não ganha o texto próprio.
  it("keeps a different error that only mentions a file as it was", async () => {
    invokeMock.mockRejectedValue("a key file already exists elsewhere");
    const { result } = renderHook(() => useVaultBackup());

    await act(async () => {
      await result.current.importBackup("pw");
    });

    expect(result.current.importError).toBe("a key file already exists elsewhere");
  });
});
