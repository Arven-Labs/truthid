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

describe("useAppLock", () => {
  beforeEach(() => {
    invokeMock.mockReset();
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
