import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import "../../i18n";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

import { SecretStorageWarning } from "../SecretStorageWarning";

describe("SecretStorageWarning", () => {
  beforeEach(() => {
    invokeMock.mockReset();
  });

  it("shows the keyring warning when secrets fell back to plain files", async () => {
    invokeMock.mockResolvedValue("files");
    render(<SecretStorageWarning />);
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    expect(invokeMock).toHaveBeenCalledWith("secret_storage_fallback_active");
    expect(screen.getByText("Secrets are stored in plain files")).toBeTruthy();
    expect(screen.getByText(/operating system keyring is unavailable/)).toBeTruthy();
  });

  // P115.1: só sobrou um `.tmp` órfão. Consertar o keyring não o apaga, então o
  // texto não pode mandar fazer isso: diz onde o arquivo está e que se apaga à mão.
  it("shows a different warning, with the way out, when only an orphan temp file is left", async () => {
    invokeMock.mockResolvedValue("orphan_tmp_only");
    render(<SecretStorageWarning />);
    await waitFor(() => expect(screen.getByRole("alert")).toBeTruthy());
    expect(screen.getByText("A temporary file with a secret was left behind")).toBeTruthy();
    expect(screen.getByText(/delete only that file by hand/)).toBeTruthy();
    // diz o padrão do nome e que o arquivo sem ponto e sem .tmp não se apaga
    expect(screen.getByText(/never the one without the leading dot and the \.tmp/)).toBeTruthy();
    expect(screen.queryByText("Secrets are stored in plain files")).toBeNull();
    expect(screen.queryByText(/operating system keyring is unavailable/)).toBeNull();
  });

  it("renders nothing when the OS keyring is in use", async () => {
    invokeMock.mockResolvedValue("none");
    const { container } = render(<SecretStorageWarning />);
    await waitFor(() => expect(invokeMock).toHaveBeenCalled());
    expect(container.innerHTML).toBe("");
  });

  it("renders nothing for a value it does not know", async () => {
    invokeMock.mockResolvedValue(true);
    const { container } = render(<SecretStorageWarning />);
    await waitFor(() => expect(invokeMock).toHaveBeenCalled());
    expect(container.innerHTML).toBe("");
  });

  it("renders nothing if the check fails", async () => {
    invokeMock.mockRejectedValue("keyring_error");
    const { container } = render(<SecretStorageWarning />);
    await new Promise((r) => setTimeout(r, 20));
    expect(container.innerHTML).toBe("");
  });
});
