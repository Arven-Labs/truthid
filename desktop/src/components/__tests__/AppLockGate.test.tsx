import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AppLockGate } from "../AppLockGate";

function renderGate(props: Partial<React.ComponentProps<typeof AppLockGate>> = {}) {
  const onUnlock = vi.fn().mockResolvedValue(true);
  const onReset = vi.fn().mockResolvedValue(undefined);
  const onRetry = vi.fn().mockResolvedValue(undefined);
  render(<AppLockGate onUnlock={onUnlock} onReset={onReset} onRetry={onRetry} {...props} />);
  return { onUnlock, onReset, onRetry };
}

describe("AppLockGate", () => {
  it("shows the password form and no retry button when there is no lock error", () => {
    renderGate({ lockError: null });

    expect(screen.getByLabelText("Password")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    expect(screen.queryByText(/OS keyring did not respond/)).not.toBeInTheDocument();
  });

  it("with the keyring down: explains it, hides the password field and offers Try again", async () => {
    const { onRetry } = renderGate({ lockError: "keyringUnavailable" });

    expect(screen.getByText(/OS keyring did not respond/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(screen.queryByText(/Something went wrong checking your password/)).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("with the keyring down: the forgot-password exit is still there and resets the lock", async () => {
    const { onReset } = renderGate({ lockError: "keyringUnavailable" });

    await userEvent.click(screen.getByRole("button", { name: "Forgot your password?" }));
    await userEvent.click(screen.getByRole("button", { name: "Remove the app lock" }));
    expect(onReset).toHaveBeenCalledTimes(1);
  });

  it("with an unexpected error: shows that message and keeps the password form", () => {
    renderGate({ lockError: "unexpected" });

    expect(screen.getByText(/Something went wrong checking your password/)).toBeInTheDocument();
    expect(screen.getByLabelText("Password")).toBeInTheDocument();
    expect(screen.queryByText(/OS keyring did not respond/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  });
});
