import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AppLockGate } from "../AppLockGate";

describe("AppLockGate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps the unlock button disabled until a password is typed", () => {
    render(<AppLockGate onUnlock={vi.fn()} onReset={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Unlock" })).toBeDisabled();
  });

  it("calls onUnlock with the typed password", async () => {
    const mockUnlock = vi.fn().mockResolvedValue(true);
    render(<AppLockGate onUnlock={mockUnlock} onReset={vi.fn()} />);

    await userEvent.type(screen.getByLabelText("Password"), "hunter2");
    await userEvent.click(screen.getByRole("button", { name: "Unlock" }));

    expect(mockUnlock).toHaveBeenCalledWith("hunter2");
  });

  it("shows an error and clears the field when the password is wrong", async () => {
    const mockUnlock = vi.fn().mockResolvedValue(false);
    render(<AppLockGate onUnlock={mockUnlock} onReset={vi.fn()} />);

    await userEvent.type(screen.getByLabelText("Password"), "wrong");
    await userEvent.click(screen.getByRole("button", { name: "Unlock" }));

    expect(await screen.findByText("Wrong password.")).toBeInTheDocument();
    expect(screen.getByLabelText("Password")).toHaveValue("");
  });

  it("does not show an error after a correct password", async () => {
    const mockUnlock = vi.fn().mockResolvedValue(true);
    render(<AppLockGate onUnlock={mockUnlock} onReset={vi.fn()} />);

    await userEvent.type(screen.getByLabelText("Password"), "correct");
    await userEvent.click(screen.getByRole("button", { name: "Unlock" }));

    expect(screen.queryByText("Wrong password.")).not.toBeInTheDocument();
  });

  it("shows an unexpected-error message and re-enables the button when onUnlock rejects", async () => {
    const mockUnlock = vi.fn().mockRejectedValue(new Error("corrupt blob"));
    render(<AppLockGate onUnlock={mockUnlock} onReset={vi.fn()} />);

    await userEvent.type(screen.getByLabelText("Password"), "anything");
    await userEvent.click(screen.getByRole("button", { name: "Unlock" }));

    expect(await screen.findByText(/something went wrong/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Unlock" })).not.toBeDisabled();
    expect(screen.queryByText("Wrong password.")).not.toBeInTheDocument();
  });

  it("shows a forgot-password link that reveals a reset confirmation step", async () => {
    render(<AppLockGate onUnlock={vi.fn()} onReset={vi.fn()} />);

    await userEvent.click(screen.getByText("Forgot your password?"));

    expect(screen.getByText(/removes only the app-open password/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove the app lock" })).toBeInTheDocument();
  });

  it("calls onReset when the reset confirmation is confirmed", async () => {
    const mockReset = vi.fn().mockResolvedValue(undefined);
    render(<AppLockGate onUnlock={vi.fn()} onReset={mockReset} />);

    await userEvent.click(screen.getByText("Forgot your password?"));
    await userEvent.click(screen.getByRole("button", { name: "Remove the app lock" }));

    expect(mockReset).toHaveBeenCalled();
  });

  it("cancelling the reset confirmation does not call onReset", async () => {
    const mockReset = vi.fn();
    render(<AppLockGate onUnlock={vi.fn()} onReset={mockReset} />);

    await userEvent.click(screen.getByText("Forgot your password?"));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(mockReset).not.toHaveBeenCalled();
    expect(screen.queryByText(/removes only the app-open password/i)).not.toBeInTheDocument();
  });

  // ── Keyring fora (P117, item 5) ─────────────────────────────────────────

  it("shows the password form and no retry button when there is no lock error", () => {
    render(<AppLockGate onUnlock={vi.fn()} onReset={vi.fn()} onRetry={vi.fn()} lockError={null} />);

    expect(screen.getByLabelText("Password")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    expect(screen.queryByText(/OS keyring did not respond/)).not.toBeInTheDocument();
  });

  it("with the keyring down: explains it, hides the password field and offers Try again", async () => {
    const mockRetry = vi.fn().mockResolvedValue(undefined);
    render(
      <AppLockGate
        onUnlock={vi.fn()}
        onReset={vi.fn()}
        onRetry={mockRetry}
        lockError="keyringUnavailable"
      />,
    );

    expect(screen.getByText(/OS keyring did not respond/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Something went wrong checking your password/),
    ).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(mockRetry).toHaveBeenCalledTimes(1);
  });

  it("with the keyring down: the forgot-password exit is still there and resets the lock", async () => {
    const mockReset = vi.fn().mockResolvedValue(undefined);
    render(
      <AppLockGate
        onUnlock={vi.fn()}
        onReset={mockReset}
        onRetry={vi.fn()}
        lockError="keyringUnavailable"
      />,
    );

    await userEvent.click(screen.getByText("Forgot your password?"));
    await userEvent.click(screen.getByRole("button", { name: "Remove the app lock" }));
    expect(mockReset).toHaveBeenCalledTimes(1);
  });

  // AL2: o reset pode não ter apagado a cópia do keyring. O comando devolve
  // `true` nesse caso, e a tela avisa antes de destravar.
  async function confirmReset() {
    await userEvent.click(screen.getByText("Forgot your password?"));
    await userEvent.click(screen.getByRole("button", { name: "Remove the app lock" }));
  }

  it("when the reset was not confirmed by the keyring: shows the notice and does not unlock until Continue", async () => {
    const onFinishReset = vi.fn();
    render(
      <AppLockGate
        onUnlock={vi.fn()}
        onReset={vi.fn().mockResolvedValue(true)}
        onFinishReset={onFinishReset}
      />,
    );

    await confirmReset();

    expect(await screen.findByText(/did not confirm/i)).toBeInTheDocument();
    expect(onFinishReset).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(onFinishReset).toHaveBeenCalledTimes(1);
  });

  it("the not-confirmed notice also shows when the reset starts from the keyring-down screen", async () => {
    const onFinishReset = vi.fn();
    render(
      <AppLockGate
        onUnlock={vi.fn()}
        onReset={vi.fn().mockResolvedValue(true)}
        onFinishReset={onFinishReset}
        onRetry={vi.fn()}
        lockError="keyringUnavailable"
      />,
    );

    await confirmReset();

    expect(await screen.findByText(/did not confirm/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    expect(onFinishReset).not.toHaveBeenCalled();
  });

  it("when the keyring confirmed (or had nothing to remove): no notice, no Continue", async () => {
    const onFinishReset = vi.fn();
    render(
      <AppLockGate
        onUnlock={vi.fn()}
        onReset={vi.fn().mockResolvedValue(false)}
        onFinishReset={onFinishReset}
      />,
    );

    await confirmReset();
    // O reset terminou quando a confirmação fecha e o link volta: só então a
    // ausência do aviso prova algo (antes, o teste passaria sem o reset acabar).
    expect(await screen.findByText("Forgot your password?")).toBeInTheDocument();

    expect(screen.queryByText(/did not confirm/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
    expect(onFinishReset).not.toHaveBeenCalled();
  });

  it("while the reset runs on the keyring-down screen, Try again is disabled (a concurrent check could unlock before the notice)", async () => {
    let finish: (notConfirmed: boolean) => void = () => {};
    const onReset = vi.fn().mockReturnValue(new Promise<boolean>((resolve) => {
      finish = resolve;
    }));
    render(
      <AppLockGate
        onUnlock={vi.fn()}
        onReset={onReset}
        onFinishReset={vi.fn()}
        onRetry={vi.fn()}
        lockError="keyringUnavailable"
      />,
    );

    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
    await confirmReset();
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Try again" })).toBeDisabled();

    await act(async () => finish(true));
    expect(await screen.findByText(/did not confirm/i)).toBeInTheDocument();
  });

  // AL5: enquanto o `onRetry` espera (o prompt do keyring pode demorar), o botão
  // fica desabilitado: sem 2º clique, sem 2º prompt, e a tela mostra que espera.
  it("while onRetry is pending, Try again is disabled and a second click does not call it again; it comes back after", async () => {
    let finish: () => void = () => {};
    const onRetry = vi.fn().mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    render(
      <AppLockGate onUnlock={vi.fn()} onReset={vi.fn()} onRetry={onRetry} lockError="keyringUnavailable" />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Try again" })).toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    await act(async () => finish());
    await waitFor(() => expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled());

    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it("with an unexpected lock error: shows that message and keeps the password form", () => {
    render(
      <AppLockGate onUnlock={vi.fn()} onReset={vi.fn()} onRetry={vi.fn()} lockError="unexpected" />,
    );

    expect(screen.getByText(/Something went wrong checking your password/)).toBeInTheDocument();
    expect(screen.getByLabelText("Password")).toBeInTheDocument();
    expect(screen.queryByText(/OS keyring did not respond/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  });
});
