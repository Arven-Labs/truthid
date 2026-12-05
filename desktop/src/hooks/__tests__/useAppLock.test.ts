import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, waitFor, act } from "@testing-library/react";
import { useAppLock } from "../useAppLock";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

// Texto de `KEYRING_UNAVAILABLE_ERROR` (config.rs); um teste Rust prende o trecho
// que `isKeyringUnavailableError` procura.
const KEYRING_DOWN =
  "keyring unavailable and no fallback file found: the OS keyring did not respond. Unlock it and try again";

// Texto de `APP_LOCK_CONFLICT_ERROR` (app_lock.rs:25-30), copiado do literal
// (a continuacao de linha `\` do Rust remove a indentacao; `\"` vira `"`).
const APP_LOCK_CONFLICT =
  'the app lock is stored in two places that disagree (the secure store and the fallback file hold different values), so it cannot tell which password is current. Close and reopen the app and use "Forgot your password?" to remove the app lock, then turn it on again';

describe("useAppLock", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  // AL15: keyring e arquivo guardam blobs diferentes. A senha nunca resolve,
  // entao o hook tem de separar este caso de "unexpected" (que mostra o form).
  it("stays locked with a conflict error when keyring and file disagree (not keyringUnavailable, not unexpected)", async () => {
    invokeMock.mockRejectedValue(APP_LOCK_CONFLICT);
    const { result } = renderHook(() => useAppLock());

    await waitFor(() => expect(result.current.isLocked).toBe(true));
    expect(result.current.lockError).toBe("conflict");
  });

  it("recognises the conflict when the rejection is an Error object, as the Tauri bridge may deliver it", async () => {
    invokeMock.mockRejectedValue(new Error(APP_LOCK_CONFLICT));
    const { result } = renderHook(() => useAppLock());

    await waitFor(() => expect(result.current.isLocked).toBe(true));
    expect(result.current.lockError).toBe("conflict");
  });

  it("retry() after a conflict keeps the conflict while it persists, and clears it once the lock reads fine", async () => {
    invokeMock
      .mockRejectedValueOnce(APP_LOCK_CONFLICT)
      .mockRejectedValueOnce(APP_LOCK_CONFLICT)
      .mockResolvedValueOnce(true);
    const { result } = renderHook(() => useAppLock());
    await waitFor(() => expect(result.current.lockError).toBe("conflict"));

    await act(async () => {
      await result.current.retry();
    });
    expect(result.current.isLocked).toBe(true);
    expect(result.current.lockError).toBe("conflict");

    await act(async () => {
      await result.current.retry();
    });
    expect(result.current.isLocked).toBe(true);
    expect(result.current.lockError).toBeNull();
  });

  it("a keyring failure after a conflict goes back to keyringUnavailable (each error maps by its own text)", async () => {
    invokeMock.mockRejectedValueOnce(APP_LOCK_CONFLICT).mockRejectedValueOnce(KEYRING_DOWN);
    const { result } = renderHook(() => useAppLock());
    await waitFor(() => expect(result.current.lockError).toBe("conflict"));

    await act(async () => {
      await result.current.retry();
    });
    expect(result.current.lockError).toBe("keyringUnavailable");
  });

  it("starts as null (still checking), then resolves to the enabled state", async () => {
    invokeMock.mockResolvedValue(true);
    const { result } = renderHook(() => useAppLock());

    expect(result.current.isLocked).toBeNull();
    await waitFor(() => expect(result.current.isLocked).toBe(true));
  });

  it("has no lockError while the lock is just enabled", async () => {
    invokeMock.mockResolvedValue(true);
    const { result } = renderHook(() => useAppLock());

    await waitFor(() => expect(result.current.isLocked).toBe(true));
    expect(result.current.lockError).toBeNull();
  });

  it("stays locked (fails closed) when app_lock_is_enabled says the keyring is unavailable", async () => {
    invokeMock.mockRejectedValue(KEYRING_DOWN);
    const { result } = renderHook(() => useAppLock());

    await waitFor(() => expect(result.current.isLocked).toBe(true));
    expect(result.current.lockError).toBe("keyringUnavailable");
  });

  it("stays locked with an unexpected error for any other app_lock_is_enabled failure", async () => {
    invokeMock.mockRejectedValue("Permission denied (os error 13)");
    const { result } = renderHook(() => useAppLock());

    await waitFor(() => expect(result.current.isLocked).toBe(true));
    expect(result.current.lockError).toBe("unexpected");
  });

  it("retry() unlocks when the lock turns out to be off and clears the error", async () => {
    invokeMock.mockRejectedValueOnce(KEYRING_DOWN).mockResolvedValueOnce(false);
    const { result } = renderHook(() => useAppLock());
    await waitFor(() => expect(result.current.lockError).toBe("keyringUnavailable"));

    await act(async () => {
      await result.current.retry();
    });

    expect(result.current.isLocked).toBe(false);
    expect(result.current.lockError).toBeNull();
  });

  it("retry() keeps the gate but drops the error when the lock is on and readable again", async () => {
    invokeMock.mockRejectedValueOnce(KEYRING_DOWN).mockResolvedValueOnce(true);
    const { result } = renderHook(() => useAppLock());
    await waitFor(() => expect(result.current.lockError).toBe("keyringUnavailable"));

    await act(async () => {
      await result.current.retry();
    });

    expect(result.current.isLocked).toBe(true);
    expect(result.current.lockError).toBeNull();
  });

  it("retry() keeps the keyring error when the keyring is still down", async () => {
    invokeMock.mockRejectedValue(KEYRING_DOWN);
    const { result } = renderHook(() => useAppLock());
    await waitFor(() => expect(result.current.lockError).toBe("keyringUnavailable"));

    await act(async () => {
      await result.current.retry();
    });

    expect(result.current.isLocked).toBe(true);
    expect(result.current.lockError).toBe("keyringUnavailable");
    expect(invokeMock).toHaveBeenCalledTimes(2);
  });

  // AL5: duas conferências ao mesmo tempo abririam dois prompts de desbloqueio
  // do keyring (o StrictMode duplica o efeito do mount em dev).
  it("retry() while a check is still in flight shares it: one app_lock_is_enabled call, same result for every caller", async () => {
    let finish: (enabled: boolean) => void = () => {};
    invokeMock.mockReturnValue(
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
    );
    const { result } = renderHook(() => useAppLock());
    expect(invokeMock).toHaveBeenCalledTimes(1);

    const first = result.current.retry();
    const second = result.current.retry();
    expect(invokeMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      finish(false);
      await Promise.all([first, second]);
    });

    expect(invokeMock).toHaveBeenCalledTimes(1);
    expect(result.current.isLocked).toBe(false);
    expect(result.current.lockError).toBeNull();
  });

  // AL19: uma conferencia (`app_lock_is_enabled`) iniciada ANTES de um unlock ou
  // reset bem-sucedido pode terminar DEPOIS dele. Ela nao pode escrever
  // `isLocked`/`lockError`: re-trancaria o app que o usuario acabou de abrir. Cada
  // teste monta a ordem na mao: a conferencia fica pendente, o unlock/reset
  // resolve, e so entao a conferencia antiga termina.
  function stalledCheck() {
    let resolve: (enabled: boolean) => void = () => {};
    let reject: (reason: unknown) => void = () => {};
    const promise = new Promise<boolean>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve: (enabled: boolean) => resolve(enabled), reject: (r: unknown) => reject(r) };
  }
  type StalledCheck = ReturnType<typeof stalledCheck>;

  const STALE_OUTCOMES: [string, (check: StalledCheck) => void][] = [
    ["resolving true", (check) => check.resolve(true)],
    ["rejecting with the keyring error", (check) => check.reject(KEYRING_DOWN)],
    ["rejecting with the conflict", (check) => check.reject(APP_LOCK_CONFLICT)],
  ];

  it.each(STALE_OUTCOMES)(
    "unlock() ok while a check is still in flight: the old check %s does not lock the app again",
    async (_outcome, settle) => {
      const stalled = stalledCheck();
      invokeMock.mockImplementation((cmd: string) => {
        if (cmd === "app_lock_is_enabled") return stalled.promise;
        if (cmd === "app_lock_verify") return Promise.resolve(true);
        throw new Error(`unexpected invoke: ${cmd}`);
      });
      const { result } = renderHook(() => useAppLock());
      // Junta-se a conferencia do mount (AL5): `stale` so termina quando ela terminar.
      const stale = result.current.retry();
      let staleDone = false;
      void stale.then(() => {
        staleDone = true;
      });
      expect(invokeMock).toHaveBeenCalledTimes(1);

      await act(async () => {
        expect(await result.current.unlock("hunter2")).toBe(true);
      });
      // Premissa: o unlock ja resolveu e a conferencia antiga continua pendente.
      expect(result.current.isLocked).toBe(false);
      expect(staleDone).toBe(false);
      expect(invokeMock).toHaveBeenCalledTimes(2);

      await act(async () => {
        settle(stalled);
        await stale;
      });

      expect(staleDone).toBe(true);
      expect(result.current.isLocked).toBe(false);
      expect(result.current.lockError).toBeNull();
      expect(invokeMock).toHaveBeenCalledTimes(2);
    },
  );

  it.each(STALE_OUTCOMES)(
    "reset() ok (keyring confirmed) while a check is still in flight: the old check %s does not lock the app again",
    async (_outcome, settle) => {
      const stalled = stalledCheck();
      invokeMock.mockImplementation((cmd: string) => {
        if (cmd === "app_lock_is_enabled") return stalled.promise;
        if (cmd === "app_lock_reset") return Promise.resolve(false);
        throw new Error(`unexpected invoke: ${cmd}`);
      });
      const { result } = renderHook(() => useAppLock());
      const stale = result.current.retry();
      let staleDone = false;
      void stale.then(() => {
        staleDone = true;
      });
      expect(invokeMock).toHaveBeenCalledTimes(1);

      await act(async () => {
        expect(await result.current.reset()).toBe(false);
      });
      // Premissa: o reset ja destravou e a conferencia antiga continua pendente.
      expect(result.current.isLocked).toBe(false);
      expect(staleDone).toBe(false);
      expect(invokeMock).toHaveBeenCalledTimes(2);

      await act(async () => {
        settle(stalled);
        await stale;
      });

      expect(staleDone).toBe(true);
      expect(result.current.isLocked).toBe(false);
      expect(result.current.lockError).toBeNull();
      expect(invokeMock).toHaveBeenCalledTimes(2);
    },
  );

  it.each(STALE_OUTCOMES)(
    "finishReset() after an unconfirmed reset while a check is still in flight: the old check %s does not lock the app again",
    async (_outcome, settle) => {
      const stalled = stalledCheck();
      invokeMock.mockImplementation((cmd: string) => {
        if (cmd === "app_lock_is_enabled") return stalled.promise;
        if (cmd === "app_lock_reset") return Promise.resolve(true);
        throw new Error(`unexpected invoke: ${cmd}`);
      });
      const { result } = renderHook(() => useAppLock());
      const stale = result.current.retry();
      let staleDone = false;
      void stale.then(() => {
        staleDone = true;
      });

      await act(async () => {
        expect(await result.current.reset()).toBe(true);
      });
      // O reset nao confirmado nao destrava: `isLocked` segue como estava (a
      // conferencia do mount ainda nao respondeu).
      expect(result.current.isLocked).toBeNull();
      act(() => result.current.finishReset());
      // Premissa: o finishReset destravou e a conferencia antiga continua pendente.
      expect(result.current.isLocked).toBe(false);
      expect(staleDone).toBe(false);

      await act(async () => {
        settle(stalled);
        await stale;
      });

      expect(staleDone).toBe(true);
      expect(result.current.isLocked).toBe(false);
      expect(result.current.lockError).toBeNull();
      expect(invokeMock).toHaveBeenCalledTimes(2);
    },
  );

  // Caso fora da fixture: a conferencia antiga rejeita com um erro "unexpected" e
  // e ignorada; uma conferencia NOVA (retry depois do reset) le de novo e vale,
  // com um erro diferente. Prova que a guarda e por conferencia, nao um "ignorar
  // tudo para sempre" depois de destravar.
  it("retry() after a reset reads again and its result counts, while the old check's is ignored", async () => {
    const stalled = stalledCheck();
    let checkCalls = 0;
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "app_lock_is_enabled") {
        checkCalls += 1;
        return checkCalls === 1 ? stalled.promise : Promise.reject(KEYRING_DOWN);
      }
      if (cmd === "app_lock_reset") return Promise.resolve(false);
      throw new Error(`unexpected invoke: ${cmd}`);
    });
    const { result } = renderHook(() => useAppLock());
    const stale = result.current.retry();

    await act(async () => {
      await result.current.reset();
    });
    expect(result.current.isLocked).toBe(false);

    await act(async () => {
      stalled.reject("Permission denied (os error 13)");
      await stale;
    });
    // A conferencia antiga ("unexpected") foi ignorada.
    expect(result.current.isLocked).toBe(false);
    expect(result.current.lockError).toBeNull();

    // A nova le o keyring de verdade e o resultado dela vale.
    await act(async () => {
      await result.current.retry();
    });
    expect(invokeMock.mock.calls.filter(([c]) => c === "app_lock_is_enabled")).toHaveLength(2);
    expect(result.current.isLocked).toBe(true);
    expect(result.current.lockError).toBe("keyringUnavailable");
  });

  it("unlock() sets isLocked false on a correct password", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "app_lock_is_enabled") return Promise.resolve(true);
      if (cmd === "app_lock_verify") return Promise.resolve(true);
      throw new Error(`unexpected invoke: ${cmd}`);
    });
    const { result } = renderHook(() => useAppLock());
    await waitFor(() => expect(result.current.isLocked).toBe(true));

    let correct: boolean | undefined;
    await act(async () => {
      correct = await result.current.unlock("hunter2");
    });

    expect(correct).toBe(true);
    expect(result.current.isLocked).toBe(false);
  });

  it("unlock() leaves isLocked true on a wrong password", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "app_lock_is_enabled") return Promise.resolve(true);
      if (cmd === "app_lock_verify") return Promise.resolve(false);
      throw new Error(`unexpected invoke: ${cmd}`);
    });
    const { result } = renderHook(() => useAppLock());
    await waitFor(() => expect(result.current.isLocked).toBe(true));

    await act(async () => {
      await result.current.unlock("wrong");
    });

    expect(result.current.isLocked).toBe(true);
  });

  // Revisao do #355: o conflito pode so aparecer ao enviar a senha
  // (`app_lock_verify` rejeita com ele). O gate so some com o formulario se o
  // hook trocar `lockError`; o erro continua subindo para quem chamou.
  it("unlock() rejecting with the conflict text switches lockError to conflict, stays locked and still propagates the error", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "app_lock_is_enabled") return Promise.resolve(true);
      if (cmd === "app_lock_verify") return Promise.reject(APP_LOCK_CONFLICT);
      throw new Error(`unexpected invoke: ${cmd}`);
    });
    const { result } = renderHook(() => useAppLock());
    await waitFor(() => expect(result.current.isLocked).toBe(true));
    expect(result.current.lockError).toBeNull();

    await act(async () => {
      await expect(result.current.unlock("anything")).rejects.toBe(APP_LOCK_CONFLICT);
    });

    expect(result.current.lockError).toBe("conflict");
    expect(result.current.isLocked).toBe(true);
  });

  it.each([
    ["a corrupted blob", "hex decode error"],
    ["the keyring being down", KEYRING_DOWN],
    ["a permission error", "Permission denied (os error 13)"],
  ])("unlock() rejecting with %s propagates it and leaves lockError alone", async (_cause, message) => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "app_lock_is_enabled") return Promise.resolve(true);
      if (cmd === "app_lock_verify") return Promise.reject(message);
      throw new Error(`unexpected invoke: ${cmd}`);
    });
    const { result } = renderHook(() => useAppLock());
    await waitFor(() => expect(result.current.isLocked).toBe(true));

    await act(async () => {
      await expect(result.current.unlock("anything")).rejects.toBe(message);
    });

    expect(result.current.lockError).toBeNull();
    expect(result.current.isLocked).toBe(true);
  });

  it("unlock() rejecting with a non-conflict error keeps a conflict that was already shown", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "app_lock_is_enabled") return Promise.reject(APP_LOCK_CONFLICT);
      if (cmd === "app_lock_verify") return Promise.reject("hex decode error");
      throw new Error(`unexpected invoke: ${cmd}`);
    });
    const { result } = renderHook(() => useAppLock());
    await waitFor(() => expect(result.current.lockError).toBe("conflict"));

    await act(async () => {
      await expect(result.current.unlock("anything")).rejects.toBe("hex decode error");
    });

    expect(result.current.lockError).toBe("conflict");
  });

  it("unlock() propagates a rejection when app_lock_verify rejects (corrupted blob)", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "app_lock_is_enabled") return Promise.resolve(true);
      if (cmd === "app_lock_verify") return Promise.reject("hex decode error");
      throw new Error(`unexpected invoke: ${cmd}`);
    });
    const { result } = renderHook(() => useAppLock());
    await waitFor(() => expect(result.current.isLocked).toBe(true));

    await expect(result.current.unlock("anything")).rejects.toBeTruthy();
  });

  it("reset() calls app_lock_reset and unlocks when the keyring confirmed (false)", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "app_lock_is_enabled") return Promise.resolve(true);
      if (cmd === "app_lock_reset") return Promise.resolve(false);
      throw new Error(`unexpected invoke: ${cmd}`);
    });
    const { result } = renderHook(() => useAppLock());
    await waitFor(() => expect(result.current.isLocked).toBe(true));

    let notConfirmed: boolean | undefined;
    await act(async () => {
      notConfirmed = await result.current.reset();
    });

    expect(invokeMock).toHaveBeenCalledWith("app_lock_reset");
    expect(notConfirmed).toBe(false);
    expect(result.current.isLocked).toBe(false);
  });

  it("reset() with the keyring not confirming (true) reports it and stays locked until finishReset()", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "app_lock_is_enabled") return Promise.resolve(true);
      if (cmd === "app_lock_reset") return Promise.resolve(true);
      throw new Error(`unexpected invoke: ${cmd}`);
    });
    const { result } = renderHook(() => useAppLock());
    await waitFor(() => expect(result.current.isLocked).toBe(true));

    let notConfirmed: boolean | undefined;
    await act(async () => {
      notConfirmed = await result.current.reset();
    });
    expect(notConfirmed).toBe(true);
    expect(result.current.isLocked).toBe(true);

    act(() => result.current.finishReset());
    expect(result.current.isLocked).toBe(false);
  });

  it("reset() propagates a rejection and stays locked", async () => {
    invokeMock.mockImplementation((cmd: string) => {
      if (cmd === "app_lock_is_enabled") return Promise.resolve(true);
      if (cmd === "app_lock_reset") return Promise.reject("Permission denied (os error 13)");
      throw new Error(`unexpected invoke: ${cmd}`);
    });
    const { result } = renderHook(() => useAppLock());
    await waitFor(() => expect(result.current.isLocked).toBe(true));

    await act(async () => {
      await expect(result.current.reset()).rejects.toBeTruthy();
    });
    expect(result.current.isLocked).toBe(true);
  });
});
