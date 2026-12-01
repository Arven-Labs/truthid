import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RestoreWalletsConfirm } from "../RestoreWalletsConfirm";

describe("RestoreWalletsConfirm", () => {
  it("says the keys will be stored unencrypted in files, for both wallets, and does not confirm by itself", () => {
    const onConfirm = vi.fn();
    render(<RestoreWalletsConfirm onConfirm={onConfirm} onCancel={vi.fn()} />);

    expect(screen.getByText("Restore the wallets into files?")).toBeInTheDocument();
    expect(screen.getByText(/stored unencrypted in files/)).toBeInTheDocument();
    expect(screen.getByText(/owns your account/)).toBeInTheDocument();
    expect(screen.getByText(/pays for your Arweave publications/)).toBeInTheDocument();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("keeps the confirm button disabled until the user acknowledges", async () => {
    const onConfirm = vi.fn();
    render(<RestoreWalletsConfirm onConfirm={onConfirm} onCancel={vi.fn()} />);

    const confirm = screen.getByRole("button", { name: "Restore anyway" });
    expect(confirm).toBeDisabled();

    await userEvent.click(screen.getByRole("checkbox"));
    expect(confirm).toBeEnabled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("calls onConfirm once after the acknowledgement", async () => {
    const onConfirm = vi.fn();
    render(<RestoreWalletsConfirm onConfirm={onConfirm} onCancel={vi.fn()} />);

    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(screen.getByRole("button", { name: "Restore anyway" }));

    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("calls onCancel and never onConfirm on cancel", async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(<RestoreWalletsConfirm onConfirm={onConfirm} onCancel={onCancel} />);

    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  // Condição composta (`busy || !acknowledged`): aqui só o `busy` decide, porque a
  // pessoa já marcou o "entendo".
  it("keeps the confirm button disabled while busy even after the acknowledgement", async () => {
    const { rerender } = render(<RestoreWalletsConfirm onConfirm={vi.fn()} onCancel={vi.fn()} />);
    await userEvent.click(screen.getByRole("checkbox"));
    expect(screen.getByRole("button", { name: "Restore anyway" })).toBeEnabled();

    rerender(<RestoreWalletsConfirm onConfirm={vi.fn()} onCancel={vi.fn()} busy />);

    expect(screen.getByRole("button", { name: "Restoring..." })).toBeDisabled();
  });

  it("disables both buttons while busy", () => {
    render(<RestoreWalletsConfirm onConfirm={vi.fn()} onCancel={vi.fn()} busy />);

    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Restoring..." })).toBeDisabled();
  });
});
