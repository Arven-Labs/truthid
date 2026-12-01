import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { invoke } from "@tauri-apps/api/core";
import { DeviceKeyReset } from "../DeviceKeyReset";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

const NEW_ADDRESS = "0x1111111111111111111111111111111111111111";

describe("DeviceKeyReset", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("opens the confirmation with the consequences and does not reset yet", async () => {
    render(<DeviceKeyReset onReset={vi.fn()} />);

    await userEvent.click(screen.getByRole("button", { name: "Reset device key" }));

    expect(screen.getByText("Reset the device key?")).toBeInTheDocument();
    expect(screen.getByText(/different address/)).toBeInTheDocument();
    expect(screen.getByText(/device\.key\.invalid/)).toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("closes the confirmation on cancel and never resets", async () => {
    render(<DeviceKeyReset onReset={vi.fn()} />);

    await userEvent.click(screen.getByRole("button", { name: "Reset device key" }));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByText("Reset the device key?")).not.toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("resets once on confirm and reports the new address", async () => {
    vi.mocked(invoke).mockResolvedValue(NEW_ADDRESS);
    const onReset = vi.fn();
    render(<DeviceKeyReset onReset={onReset} />);

    await userEvent.click(screen.getByRole("button", { name: "Reset device key" }));
    await userEvent.click(screen.getByRole("button", { name: "Reset key" }));

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("device_key_reset");
    expect(onReset).toHaveBeenCalledWith(NEW_ADDRESS);
  });

  it("shows the backend refusal, does not report a reset, and lets the user try again", async () => {
    vi.mocked(invoke).mockRejectedValue(
      "device key reset refused: a valid device key exists",
    );
    const onReset = vi.fn();
    render(<DeviceKeyReset onReset={onReset} />);

    await userEvent.click(screen.getByRole("button", { name: "Reset device key" }));
    await userEvent.click(screen.getByRole("button", { name: "Reset key" }));

    expect(
      await screen.findByText(
        "Could not reset the device key: device key reset refused: a valid device key exists",
      ),
    ).toBeInTheDocument();
    expect(onReset).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Reset key" })).toBeEnabled();
  });

  it("shows the translated keyring message when the reset is refused because the keyring did not respond", async () => {
    vi.mocked(invoke).mockRejectedValue(
      "device key reset refused: the OS keyring did not respond, so a valid key may still be stored there. Unlock the keyring and try again",
    );
    const onReset = vi.fn();
    render(<DeviceKeyReset onReset={onReset} />);

    await userEvent.click(screen.getByRole("button", { name: "Reset device key" }));
    await userEvent.click(screen.getByRole("button", { name: "Reset key" }));

    expect(
      await screen.findByText(
        /The system keyring is not available, so TruthID can't read its secrets/,
      ),
    ).toBeInTheDocument();
    // O texto cru do backend continua visível junto da tradução.
    expect(screen.getByText(/Unlock the keyring and try again/)).toBeInTheDocument();
    expect(onReset).not.toHaveBeenCalled();
  });

  it("calls the backend only once on a double click", async () => {
    let resolve!: (address: string) => void;
    vi.mocked(invoke).mockReturnValue(
      new Promise<string>((r) => {
        resolve = r;
      }),
    );
    render(<DeviceKeyReset onReset={vi.fn()} />);

    await userEvent.click(screen.getByRole("button", { name: "Reset device key" }));
    await userEvent.dblClick(screen.getByRole("button", { name: "Reset key" }));

    expect(invoke).toHaveBeenCalledTimes(1);
    resolve(NEW_ADDRESS);
  });
});
