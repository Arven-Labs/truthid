import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PartialBackupConfirm } from "../PartialBackupConfirm";

describe("PartialBackupConfirm", () => {
  it("says what the backup will not contain and does not confirm by itself", () => {
    const onConfirm = vi.fn();
    render(<PartialBackupConfirm onConfirm={onConfirm} onCancel={vi.fn()} />);

    expect(screen.getByText("Export without the Arweave wallet?")).toBeInTheDocument();
    expect(screen.getByText(/will NOT contain the Arweave wallet/)).toBeInTheDocument();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("keeps the confirm button disabled until the user acknowledges", async () => {
    const onConfirm = vi.fn();
    render(<PartialBackupConfirm onConfirm={onConfirm} onCancel={vi.fn()} />);

    const confirm = screen.getByRole("button", { name: "Export anyway" });
    expect(confirm).toBeDisabled();

    await userEvent.click(screen.getByRole("checkbox"));
    expect(confirm).toBeEnabled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("calls onConfirm once after the acknowledgement", async () => {
    const onConfirm = vi.fn();
    render(<PartialBackupConfirm onConfirm={onConfirm} onCancel={vi.fn()} />);

    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(screen.getByRole("button", { name: "Export anyway" }));

    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("calls onCancel and never onConfirm on cancel", async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(<PartialBackupConfirm onConfirm={onConfirm} onCancel={onCancel} />);

    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("disables both buttons while busy", () => {
    render(<PartialBackupConfirm onConfirm={vi.fn()} onCancel={vi.fn()} busy />);

    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Exporting..." })).toBeDisabled();
  });
});
