import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "../../i18n";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const clearMock = vi.fn();
const REQUEST = {
  id: "req-1",
  expiresAtMs: Date.now() + 600_000,
  entries: [
    { site: "a.example", url: "https://a.example", username: "ana", password: "p1", notes: "" },
    { site: "b.example", url: "https://b.example", username: "bia", password: "p2", notes: "" },
  ],
};
vi.mock("../../hooks/useIncomingVaultEditRequest", () => ({
  useIncomingVaultEditRequest: () => ({ request: REQUEST, clear: clearMock }),
}));
vi.mock("../../hooks/useRequestExpiry", () => ({ useRequestExpiry: () => false }));
vi.mock("../../services/vaultPublishViaDeviceKey", () => ({ publishVaultViaDeviceKey: vi.fn() }));
vi.mock("../../services/vaultHistoryCheck", () => ({ ensureVaultHistoryHasRoom: vi.fn() }));

import { publishVaultViaDeviceKey } from "../../services/vaultPublishViaDeviceKey";
import { ensureVaultHistoryHasRoom } from "../../services/vaultHistoryCheck";
import { VaultEditApprovalModal } from "../VaultEditApprovalModal";

const ACCOUNT = "0x3333333333333333333333333333333333333333" as const;

function chamadasAoUpsert() {
  return invokeMock.mock.calls.filter((c) => c[0] === "vault_upsert_entry");
}

describe("VaultEditApprovalModal — teto de publicações (P92)", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
    clearMock.mockReset();
    vi.mocked(ensureVaultHistoryHasRoom).mockReset();
    vi.mocked(ensureVaultHistoryHasRoom).mockResolvedValue(undefined);
    vi.mocked(publishVaultViaDeviceKey).mockReset();
    vi.mocked(publishVaultViaDeviceKey).mockResolvedValue({ transactionHash: "0xab" });
  });

  it("premissa: com espaço no histórico, Aprovar grava as 2 propostas, publica e responde", async () => {
    render(<VaultEditApprovalModal smartAccountAddress={ACCOUNT} />);
    fireEvent.click(screen.getByText("Approve"));

    await waitFor(() => expect(clearMock).toHaveBeenCalled());
    expect(chamadasAoUpsert()).toHaveLength(2);
    expect(publishVaultViaDeviceKey).toHaveBeenCalledWith(ACCOUNT);
    expect(invokeMock).toHaveBeenCalledWith("respond_to_vault_edit_request", {
      id: "req-1",
      decision: { outcome: "approved" },
    });
  });

  it("confere o histórico da conta ANTES de gravar a primeira proposta", async () => {
    render(<VaultEditApprovalModal smartAccountAddress={ACCOUNT} />);
    fireEvent.click(screen.getByText("Approve"));

    await waitFor(() => expect(clearMock).toHaveBeenCalled());
    expect(ensureVaultHistoryHasRoom).toHaveBeenCalledWith(ACCOUNT);
    const ordemCheck = vi.mocked(ensureVaultHistoryHasRoom).mock.invocationCallOrder[0];
    const ordemPrimeiroUpsert = invokeMock.mock.invocationCallOrder[0];
    expect(ordemCheck).toBeLessThan(ordemPrimeiroUpsert);
  });

  it("histórico cheio: nada é gravado, nada é publicado, o pedido segue pendente e o texto aparece", async () => {
    // Como o VaultHistoryFullError real: `String(e)` é só o texto, sem "Error: ".
    vi.mocked(ensureVaultHistoryHasRoom).mockRejectedValue(
      Object.assign(new Error("histórico cheio"), { toString: () => "histórico cheio" }),
    );
    render(<VaultEditApprovalModal smartAccountAddress={ACCOUNT} />);
    fireEvent.click(screen.getByText("Approve"));

    expect(await screen.findByText("histórico cheio")).toBeTruthy();
    expect(chamadasAoUpsert()).toHaveLength(0);
    expect(publishVaultViaDeviceKey).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalledWith("respond_to_vault_edit_request", expect.anything());
    expect(clearMock).not.toHaveBeenCalled();
  });

  it("histórico cheio: clicar Aprovar de novo também não grava nada (sem entradas duplicadas)", async () => {
    vi.mocked(ensureVaultHistoryHasRoom).mockRejectedValue(new Error("histórico cheio"));
    render(<VaultEditApprovalModal smartAccountAddress={ACCOUNT} />);

    fireEvent.click(screen.getByText("Approve"));
    await screen.findByText(/histórico cheio/);
    fireEvent.click(screen.getByText("Approve"));
    await waitFor(() => expect(ensureVaultHistoryHasRoom).toHaveBeenCalledTimes(2));

    expect(chamadasAoUpsert()).toHaveLength(0);
  });
});
