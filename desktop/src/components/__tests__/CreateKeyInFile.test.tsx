import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { invoke } from "@tauri-apps/api/core";
import { CreateKeyInFile } from "../CreateKeyInFile";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

const NEW_ADDRESS = "0x2222222222222222222222222222222222222222";

// O componente é neutro: o texto vem de quem o usa (`texts`).
const texts = {
  button: "Open the file option",
  title: "Create the key in a file?",
  body: "The key will be saved as plain text.",
  ack: "I understand",
  cancel: "Dismiss",
  confirm: "Create it",
  creating: "Working...",
  error: (error: string) => `Failed: ${error}`,
};

function renderIt(onCreated = vi.fn()) {
  render(<CreateKeyInFile command="some_create_command" onCreated={onCreated} texts={texts} />);
  return onCreated;
}

async function openConfirmation() {
  await userEvent.click(screen.getByRole("button", { name: "Open the file option" }));
}

describe("CreateKeyInFile", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("opens the confirmation with the text and does not create yet", async () => {
    renderIt();

    await openConfirmation();

    expect(screen.getByText("Create the key in a file?")).toBeInTheDocument();
    expect(screen.getByText("The key will be saved as plain text.")).toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("keeps the confirm button disabled until the user acknowledges", async () => {
    renderIt();

    await openConfirmation();
    const confirm = screen.getByRole("button", { name: "Create it" });
    expect(confirm).toBeDisabled();

    await userEvent.click(screen.getByRole("checkbox"));
    expect(confirm).toBeEnabled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("creates once with the given command and reports the address", async () => {
    vi.mocked(invoke).mockResolvedValue(NEW_ADDRESS);
    const onCreated = renderIt();

    await openConfirmation();
    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(screen.getByRole("button", { name: "Create it" }));

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith("some_create_command");
    expect(onCreated).toHaveBeenCalledWith(NEW_ADDRESS);
  });

  it("shows the backend refusal as is, does not report a creation, and lets the user try again", async () => {
    vi.mocked(invoke).mockRejectedValue(
      "key creation in a file refused: the OS keyring responded, so use the normal flow",
    );
    const onCreated = renderIt();

    await openConfirmation();
    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(screen.getByRole("button", { name: "Create it" }));

    expect(
      await screen.findByText(
        "Failed: key creation in a file refused: the OS keyring responded, so use the normal flow",
      ),
    ).toBeInTheDocument();
    expect(onCreated).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Create it" })).toBeEnabled();
  });

  it("forgets the acknowledgement and the old error when cancelled and reopened", async () => {
    vi.mocked(invoke).mockRejectedValue("key creation in a file refused: a key file already exists");
    renderIt();

    await openConfirmation();
    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(screen.getByRole("button", { name: "Create it" }));
    await screen.findByText(/Failed:/);
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    await openConfirmation();

    expect(screen.getByRole("checkbox")).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Create it" })).toBeDisabled();
    expect(screen.queryByText(/Failed:/)).not.toBeInTheDocument();
  });

  it("closes the confirmation on cancel and never creates", async () => {
    renderIt();

    await openConfirmation();
    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));

    expect(screen.queryByText("Create the key in a file?")).not.toBeInTheDocument();
    expect(invoke).not.toHaveBeenCalled();
  });
});
