import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import "../../i18n";
import type { IncomingVaultEditRequest } from "../../hooks/useIncomingVaultEditRequest";
import type { Passkey, VaultEntry } from "../../types";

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
// O pedido que o hook devolve; os testes de edição trocam por outro (e voltam
// ao `REQUEST` no `afterEach`).
let currentRequest: IncomingVaultEditRequest = REQUEST;
vi.mock("../../hooks/useIncomingVaultEditRequest", () => ({
  useIncomingVaultEditRequest: () => ({ request: currentRequest, clear: clearMock }),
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

// P160.23: a aba Cofre fica fora do modal e precisa saber que o cofre mudou, ao
// fim das gravações e de novo depois de publicar (a contagem de pendentes zera).
describe("VaultEditApprovalModal — avisa que o cofre mudou (P160.23)", () => {
  const onVaultChanged = vi.fn();

  beforeEach(() => {
    onVaultChanged.mockReset();
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
    clearMock.mockReset();
    vi.mocked(ensureVaultHistoryHasRoom).mockReset();
    vi.mocked(ensureVaultHistoryHasRoom).mockResolvedValue(undefined);
    vi.mocked(publishVaultViaDeviceKey).mockReset();
    vi.mocked(publishVaultViaDeviceKey).mockResolvedValue({ transactionHash: "0xab" });
  });

  function approveWatching() {
    render(<VaultEditApprovalModal smartAccountAddress={ACCOUNT} onVaultChanged={onVaultChanged} />);
    fireEvent.click(screen.getByText("Approve"));
  }

  it("uma vez depois de gravar as propostas e outra depois de publicar", async () => {
    approveWatching();
    await waitFor(() => expect(clearMock).toHaveBeenCalled());

    expect(onVaultChanged).toHaveBeenCalledTimes(2);
    const ultimoUpsert = invokeMock.mock.invocationCallOrder[1];
    const publicacao = vi.mocked(publishVaultViaDeviceKey).mock.invocationCallOrder[0];
    const [primeiro, segundo] = onVaultChanged.mock.invocationCallOrder;
    expect(primeiro).toBeGreaterThan(ultimoUpsert);
    expect(primeiro).toBeLessThan(publicacao);
    expect(segundo).toBeGreaterThan(publicacao);
  });

  it("lote que falha no meio: avisa do que já foi gravado", async () => {
    invokeMock.mockResolvedValueOnce(undefined).mockRejectedValueOnce("disco cheio");
    approveWatching();

    expect(await screen.findByText("disco cheio")).toBeTruthy();
    expect(chamadasAoUpsert()).toHaveLength(2);
    expect(onVaultChanged).toHaveBeenCalledTimes(1);
  });

  it("publicação que falha: avisa só das gravações", async () => {
    vi.mocked(publishVaultViaDeviceKey).mockRejectedValue("sem rede");
    approveWatching();

    expect(await screen.findByText("sem rede")).toBeTruthy();
    expect(onVaultChanged).toHaveBeenCalledTimes(1);
  });
});

// P121: `vault_upsert_entry` troca a entrada INTEIRA (vault.rs, `Vault::upsert`),
// e a extensão só conhece site/url/usuário/senha/notas. Aprovar uma edição
// precisa preservar o resto (TOTP, perfis, favorito, passkey, tipo e dados do
// tipo) lendo a entrada atual.
const OLD_PASSKEY: Passkey = {
  rp_id: "old.example",
  credential_id_b64: "Y3JlZA",
  user_handle_b64: "dXNlcg",
  private_key_hex: "aa",
  sign_count: 3,
  created_at: 111,
};
const NEW_PASSKEY: Passkey = { ...OLD_PASSKEY, rp_id: "new.example", sign_count: 0 };

function storedEntry(id: string, overrides: Partial<VaultEntry> = {}): VaultEntry {
  return {
    id,
    site: "old-site.example",
    url: "https://old-site.example",
    username: "old-user",
    password: "old-pass",
    notes: "old notes",
    profiles: ["Trabalho"],
    totp_secret: "JBSWY3DPEHPK3PXP",
    passkey: OLD_PASSKEY,
    favorite: true,
    type: "credential",
    created_at: 1000,
    updated_at: 2000,
    ...overrides,
  };
}

function proposal(overrides: Partial<IncomingVaultEditRequest["entries"][number]> = {}) {
  return {
    site: "new-site.example",
    url: "https://new-site.example",
    username: "new-user",
    password: "new-pass",
    notes: "new notes",
    ...overrides,
  };
}

function stubVault(entries: VaultEntry[] | Error) {
  invokeMock.mockImplementation(async (command: string) => {
    if (command === "vault_load_all") {
      if (entries instanceof Error) throw entries;
      return { entries, permissions: [], profiles: [], pending_changes: 0 };
    }
    return undefined;
  });
}

function leituras() {
  return invokeMock.mock.calls.filter((c) => c[0] === "vault_load_all");
}

describe("VaultEditApprovalModal — editar uma entrada existente preserva o resto (P121)", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    clearMock.mockReset();
    vi.mocked(ensureVaultHistoryHasRoom).mockReset();
    vi.mocked(ensureVaultHistoryHasRoom).mockResolvedValue(undefined);
    vi.mocked(publishVaultViaDeviceKey).mockReset();
    vi.mocked(publishVaultViaDeviceKey).mockResolvedValue({ transactionHash: "0xab" });
  });
  afterEach(() => {
    currentRequest = REQUEST;
  });

  async function approve() {
    render(<VaultEditApprovalModal smartAccountAddress={ACCOUNT} />);
    fireEvent.click(screen.getByText("Approve"));
    await waitFor(() => expect(clearMock).toHaveBeenCalled());
  }

  it("a entrada gravada recebe os 5 campos da proposta e mantém TOTP, perfis, favorito e passkey", async () => {
    stubVault([storedEntry("e1")]);
    currentRequest = { id: "r", expiresAtMs: Date.now() + 600_000, entries: [proposal({ targetEntryId: "e1" })] };

    await approve();

    // Premissa: uma gravação, da entrada alvo, com a senha nova.
    expect(chamadasAoUpsert()).toHaveLength(1);
    const { entry } = chamadasAoUpsert()[0][1] as { entry: VaultEntry };
    expect(entry.id).toBe("e1");
    expect(entry.password).toBe("new-pass");

    expect(entry).toEqual(
      storedEntry("e1", {
        site: "new-site.example",
        url: "https://new-site.example",
        username: "new-user",
        password: "new-pass",
        notes: "new notes",
      }),
    );
  });

  it("a passkey da proposta vence a da entrada; sem passkey na proposta, mantém a da entrada", async () => {
    stubVault([storedEntry("e1"), storedEntry("e2")]);
    currentRequest = {
      id: "r",
      expiresAtMs: Date.now() + 600_000,
      entries: [
        proposal({ targetEntryId: "e1", passkey: NEW_PASSKEY }),
        // O IPC real entrega `null` (Option::None sem skip_serializing_if), não
        // `undefined`: o cast reproduz isso, e o `??` tem de tratar os dois.
        proposal({ targetEntryId: "e2", passkey: null as unknown as undefined }),
      ],
    };

    await approve();

    const gravadas = chamadasAoUpsert().map((c) => (c[1] as { entry: VaultEntry }).entry);
    expect(gravadas.map((e) => e.id)).toEqual(["e1", "e2"]);
    expect(gravadas[0].passkey).toEqual(NEW_PASSKEY);
    expect(gravadas[1].passkey).toEqual(OLD_PASSKEY);
  });

  it("preserva o tipo e os dados do tipo de uma entrada que não é credencial", async () => {
    const document = { document_type: "passport" } as unknown as VaultEntry["document"];
    stubVault([storedEntry("d1", { type: "document", document, passkey: undefined })]);
    currentRequest = { id: "r", expiresAtMs: Date.now() + 600_000, entries: [proposal({ targetEntryId: "d1" })] };

    await approve();

    const { entry } = chamadasAoUpsert()[0][1] as { entry: VaultEntry };
    expect(entry.id).toBe("d1");
    expect(entry.type).toBe("document");
    expect(entry.document).toEqual(document);
  });

  it("preserva os grupos de dados de cartão e endereço", async () => {
    const credit_card = { card_number: "4111" } as unknown as VaultEntry["credit_card"];
    const address = { street: "Rua A" } as unknown as VaultEntry["address"];
    stubVault([
      storedEntry("c1", { type: "creditCard", credit_card, passkey: undefined }),
      storedEntry("a1", { type: "address", address, passkey: undefined }),
    ]);
    currentRequest = {
      id: "r",
      expiresAtMs: Date.now() + 600_000,
      entries: [proposal({ targetEntryId: "c1" }), proposal({ targetEntryId: "a1" })],
    };

    await approve();

    const [card, addr] = chamadasAoUpsert().map((c) => (c[1] as { entry: VaultEntry }).entry);
    expect(card.type).toBe("creditCard");
    expect(card.credit_card).toEqual(credit_card);
    expect(addr.type).toBe("address");
    expect(addr.address).toEqual(address);
  });

  it("lê o cofre uma vez só, mesmo com várias edições no lote", async () => {
    stubVault([storedEntry("e1"), storedEntry("e2")]);
    currentRequest = {
      id: "r",
      expiresAtMs: Date.now() + 600_000,
      entries: [proposal({ targetEntryId: "e1" }), proposal({ targetEntryId: "e2" })],
    };

    await approve();

    expect(chamadasAoUpsert()).toHaveLength(2);
    expect(leituras()).toHaveLength(1);
  });

  it("alvo que sumiu do cofre: grava como antes (o Rust cria com esse id)", async () => {
    stubVault([storedEntry("outra")]);
    currentRequest = { id: "r", expiresAtMs: Date.now() + 600_000, entries: [proposal({ targetEntryId: "sumiu" })] };

    await approve();

    const { entry } = chamadasAoUpsert()[0][1] as { entry: VaultEntry };
    expect(entry.id).toBe("sumiu");
    expect(entry.password).toBe("new-pass");
    expect(entry.profiles).toEqual([]);
    expect(entry.favorite).toBe(false);
    expect(entry.totp_secret).toBeUndefined();
  });

  it("criação (sem alvo) não lê o cofre e grava como antes", async () => {
    stubVault([storedEntry("e1")]);
    currentRequest = { id: "r", expiresAtMs: Date.now() + 600_000, entries: [proposal()] };

    await approve();

    expect(leituras()).toHaveLength(0);
    const { entry } = chamadasAoUpsert()[0][1] as { entry: VaultEntry };
    expect(entry.id).toBe("");
    expect(entry.profiles).toEqual([]);
    expect(entry.favorite).toBe(false);
    expect(entry.type).toBe("credential");
  });

  it("se a leitura do cofre falha, nada é gravado nem publicado e o pedido segue pendente", async () => {
    stubVault(new Error("cofre indisponível"));
    currentRequest = { id: "r", expiresAtMs: Date.now() + 600_000, entries: [proposal({ targetEntryId: "e1" })] };
    render(<VaultEditApprovalModal smartAccountAddress={ACCOUNT} />);
    fireEvent.click(screen.getByText("Approve"));

    expect(await screen.findByText(/cofre indisponível/)).toBeTruthy();
    expect(chamadasAoUpsert()).toHaveLength(0);
    expect(publishVaultViaDeviceKey).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalledWith("respond_to_vault_edit_request", expect.anything());
    expect(clearMock).not.toHaveBeenCalled();
  });
});
