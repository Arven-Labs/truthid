import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { invoke } from "@tauri-apps/api/core";
import { DeviceKeyCreateInFile } from "../DeviceKeyCreateInFile";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

const NEW_ADDRESS = "0x2222222222222222222222222222222222222222";

async function openConfirmation() {
  await userEvent.click(screen.getByRole("button", { name: "Create key in a file" }));
}

describe("DeviceKeyCreateInFile", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("opens the confirmation with the consequences and does not create yet", async () => {
    render(<DeviceKeyCreateInFile onCreated={vi.fn()} />);

    await openConfirmation();

    expect(screen.getByText("Create the device key in a file?")).toBeInTheDocument();
    expect(screen.getByText(/plain text/)).toBeInTheDocument();
    expect(screen.getByText(/only locked, unlock it and try again/)).toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("keeps the confirm button disabled until the user acknowledges the plain file", async () => {
    render(<DeviceKeyCreateInFile onCreated={vi.fn()} />);

    await openConfirmation();
    const confirm = screen.getByRole("button", { name: "Create key" });
    expect(confirm).toBeDisabled();

    await userEvent.click(screen.getByRole("checkbox"));
    expect(confirm).toBeEnabled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("closes the confirmation on cancel and never creates", async () => {
    render(<DeviceKeyCreateInFile onCreated={vi.fn()} />);

    await openConfirmation();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByText("Create the device key in a file?")).not.toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("creates once on confirm and reports the new address", async () => {
    vi.mocked(invoke).mockResolvedValue(NEW_ADDRESS);
    const onCreated = vi.fn();
    render(<DeviceKeyCreateInFile onCreated={onCreated} />);

    await openConfirmation();
    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(screen.getByRole("button", { name: "Create key" }));

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("device_key_create_in_file");
    expect(onCreated).toHaveBeenCalledWith(NEW_ADDRESS);
  });

  it("forgets the acknowledgement and the old error when the confirmation is cancelled and reopened", async () => {
    vi.mocked(invoke).mockRejectedValue(
      "device key creation refused: a device key file already exists",
    );
    render(<DeviceKeyCreateInFile onCreated={vi.fn()} />);

    await openConfirmation();
    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(screen.getByRole("button", { name: "Create key" }));
    await screen.findByText(/Could not create the device key/);
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await openConfirmation();

    expect(screen.getByRole("checkbox")).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Create key" })).toBeDisabled();
    expect(screen.queryByText(/Could not create the device key/)).not.toBeInTheDocument();
  });

  it("shows the keyring-responded refusal as is, without saying the keyring is unavailable", async () => {
    vi.mocked(invoke).mockRejectedValue(
      "device key creation refused: the OS keyring responded, so use the normal flow",
    );
    render(<DeviceKeyCreateInFile onCreated={vi.fn()} />);

    await openConfirmation();
    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(screen.getByRole("button", { name: "Create key" }));

    expect(
      await screen.findByText(
        "Could not create the device key: device key creation refused: the OS keyring responded, so use the normal flow",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/not available/)).not.toBeInTheDocument();
  });

  it("shows the backend refusal, does not report a creation, and lets the user try again", async () => {
    vi.mocked(invoke).mockRejectedValue(
      "device key creation refused: a device key file already exists",
    );
    const onCreated = vi.fn();
    render(<DeviceKeyCreateInFile onCreated={onCreated} />);

    await openConfirmation();
    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(screen.getByRole("button", { name: "Create key" }));

    expect(
      await screen.findByText(
        "Could not create the device key: device key creation refused: a device key file already exists",
      ),
    ).toBeInTheDocument();
    expect(onCreated).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Create key" })).toBeEnabled();
  });
});
