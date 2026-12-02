import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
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
