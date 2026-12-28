import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import i18n from "../../i18n";
import ptBR from "../../i18n/locales/pt-BR/vaultEditApprovalModal.json";
import en from "../../i18n/locales/en/vaultEditApprovalModal.json";
import es from "../../i18n/locales/es/vaultEditApprovalModal.json";
import zhCN from "../../i18n/locales/zh-CN/vaultEditApprovalModal.json";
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

function approveButton() {
  return screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement;
}

// Numa edição, Aprovar espera a leitura que compara com o cofre (P160.29).
async function approveWhenReady() {
  await waitFor(() => expect(approveButton().disabled).toBe(false));
  fireEvent.click(approveButton());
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
    await approveWhenReady();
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

  it("lê o cofre uma vez para mostrar e uma para gravar, mesmo com várias edições no lote", async () => {
    stubVault([storedEntry("e1"), storedEntry("e2")]);
    currentRequest = {
      id: "r",
      expiresAtMs: Date.now() + 600_000,
      entries: [proposal({ targetEntryId: "e1" }), proposal({ targetEntryId: "e2" })],
    };
    render(<VaultEditApprovalModal smartAccountAddress={ACCOUNT} />);
    await waitFor(() => expect(approveButton().disabled).toBe(false));
    expect(leituras()).toHaveLength(1);

    fireEvent.click(approveButton());
    await waitFor(() => expect(clearMock).toHaveBeenCalled());

    expect(chamadasAoUpsert()).toHaveLength(2);
    expect(leituras()).toHaveLength(2);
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
    await approveWhenReady();

    expect(await screen.findByText(/cofre indisponível/)).toBeTruthy();
    expect(chamadasAoUpsert()).toHaveLength(0);
    expect(publishVaultViaDeviceKey).not.toHaveBeenCalled();
    expect(invokeMock).not.toHaveBeenCalledWith("respond_to_vault_edit_request", expect.anything());
    expect(clearMock).not.toHaveBeenCalled();
  });
});

// P160.29: o modal diz o que a aprovação vai substituir na entrada atual.
describe("VaultEditApprovalModal — mostra o que a aprovação substitui (P160.29)", () => {
  const NO_CHANGE = "No field changes.";
  const GONE = "This entry no longer exists in the vault. Approving creates it again.";
  const FAILED = "Couldn't compare with the vault.";
  const UPDATING = "Updating existing entry";
  const SAVED = "Already saved on this computer.";
  const CHANGED =
    "An entry changed while this request was open. Nothing was saved in this attempt. Check and approve again.";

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

  // Proposta igual à entrada guardada, menos o que o teste trocar.
  function same(id: string, overrides: Partial<IncomingVaultEditRequest["entries"][number]> = {}) {
    const { site, url, username, password, notes } = storedEntry(id);
    return { site, url, username, password, notes, targetEntryId: id, ...overrides };
  }

  function request(id: string, entries: IncomingVaultEditRequest["entries"]) {
    return { id, expiresAtMs: Date.now() + 600_000, entries };
  }

  function show(entries: IncomingVaultEditRequest["entries"]) {
    currentRequest = request("r", entries);
    return render(<VaultEditApprovalModal smartAccountAddress={ACCOUNT} />);
  }

  function cards(container: HTMLElement) {
    return Array.from(container.querySelectorAll(".card .card"), (card) => card.textContent ?? "");
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((r) => { resolve = r; });
    return { promise, resolve };
  }

  function loaded(entries: VaultEntry[]) {
    return { entries, permissions: [], profiles: [], pending_changes: 0 };
  }

  it.each([
    ["só a senha", { password: "outra" }, "Password"],
    ["URL e notas", { url: "https://outra.example", notes: "outras" }, "URL, Notes"],
    [
      "os 5 campos",
      { site: "s", url: "u", username: "n", password: "p", notes: "o" },
      "Site, URL, Username, Password, Notes",
    ],
  ])("lista os campos que diferem: %s", async (_nome, overrides, lista) => {
    stubVault([storedEntry("e1")]);
    show([same("e1", overrides)]);

    expect(await screen.findByText(`Will replace in the vault: ${lista}.`)).toBeTruthy();
    expect(screen.getByText(UPDATING)).toBeTruthy();
  });

  it("nada difere: diz que nenhum campo muda", async () => {
    stubVault([storedEntry("e1")]);
    show([same("e1")]);

    expect(await screen.findByText(NO_CHANGE)).toBeTruthy();
    expect(screen.queryByText(/Will replace/)).toBeNull();
  });

  it("nada difere mas vem passkey: não diz que nenhum campo muda", async () => {
    stubVault([storedEntry("e1"), storedEntry("e2")]);
    const { container } = show([same("e1", { passkey: NEW_PASSKEY }), same("e2")]);

    // O 2º cartão prova que a comparação terminou.
    expect(await screen.findByText(NO_CHANGE)).toBeTruthy();
    expect(cards(container)[0]).not.toContain(NO_CHANGE);
    expect(cards(container)[1]).toContain(NO_CHANGE);
  });

  it("entrada apagada: avisa que aprovar cria de novo, sem dizer que atualiza", async () => {
    stubVault([storedEntry("outra")]);
    show([proposal({ targetEntryId: "sumiu" })]);

    expect(await screen.findByText(GONE)).toBeTruthy();
    expect(screen.queryByText(UPDATING)).toBeNull();
    expect(screen.queryByText(/Will replace|No field changes/)).toBeNull();
  });

  it("lote com entrada nova e edição: só a edição tem comparação", async () => {
    stubVault([storedEntry("e1")]);
    const { container } = show([proposal(), same("e1", { password: "outra" })]);

    expect(await screen.findByText("Will replace in the vault: Password.")).toBeTruthy();
    expect(cards(container)[0]).not.toContain("Will replace");
    expect(cards(container)[1]).toContain("Will replace");
  });

  it("lote com 2 edições: cada cartão com a sua lista", async () => {
    stubVault([storedEntry("e1"), storedEntry("e2")]);
    const { container } = show([same("e1", { password: "outra" }), same("e2", { notes: "outras" })]);

    await screen.findByText("Will replace in the vault: Password.");
    expect(cards(container)[0]).toContain("Will replace in the vault: Password.");
    expect(cards(container)[1]).toContain("Will replace in the vault: Notes.");
  });

  it("pedido só com entrada nova não lê o cofre e Aprovar fica disponível", () => {
    stubVault([storedEntry("e1")]);
    show([proposal()]);

    expect(leituras()).toHaveLength(0);
    expect(approveButton().disabled).toBe(false);
  });

  it("enquanto lê o cofre, Aprovar fica desabilitado e Rejeitar não", async () => {
    const read = deferred<unknown>();
    invokeMock.mockImplementation(() => read.promise);
    show([same("e1", { password: "outra" })]);

    expect(approveButton().disabled).toBe(true);
    expect((screen.getByRole("button", { name: "Reject" }) as HTMLButtonElement).disabled).toBe(false);

    read.resolve(loaded([storedEntry("e1")]));
    await waitFor(() => expect(approveButton().disabled).toBe(false));
  });

  it("leitura que falha: avisa e deixa Aprovar disponível", async () => {
    stubVault(new Error("cofre indisponível"));
    show([same("e1")]);

    expect(await screen.findByText(FAILED)).toBeTruthy();
    expect(approveButton().disabled).toBe(false);
  });

  it("outro pedido no lugar: a comparação do anterior some enquanto o novo é lido", async () => {
    stubVault([storedEntry("e1")]);
    const { rerender } = show([same("e1", { password: "outra" })]);
    await screen.findByText("Will replace in the vault: Password.");

    invokeMock.mockImplementation(() => new Promise(() => {}));
    currentRequest = request("r2", [same("e1", { notes: "outras" })]);
    rerender(<VaultEditApprovalModal smartAccountAddress={ACCOUNT} />);

    expect(screen.queryByText(/Will replace/)).toBeNull();
    expect(approveButton().disabled).toBe(true);
  });

  it("leitura de um pedido antigo que volta depois é descartada", async () => {
    const first = deferred<unknown>();
    invokeMock.mockReturnValueOnce(first.promise);
    const { rerender } = show([same("e1", { password: "outra" })]);
    stubVault([storedEntry("e1")]);
    currentRequest = request("r2", [same("e1", { notes: "outras" })]);
    rerender(<VaultEditApprovalModal smartAccountAddress={ACCOUNT} />);
    await screen.findByText("Will replace in the vault: Notes.");

    await act(async () => { first.resolve(loaded([])); });

    expect(screen.getByText("Will replace in the vault: Notes.")).toBeTruthy();
    expect(approveButton().disabled).toBe(false);
  });

  it("aprovação que grava e falha ao publicar: diz que já está gravado neste computador", async () => {
    let stored = storedEntry("e1");
    invokeMock.mockImplementation(async (command: string, args?: { entry: VaultEntry }) => {
      if (command === "vault_load_all") return loaded([stored]);
      if (command === "vault_upsert_entry") stored = args!.entry;
      return undefined;
    });
    vi.mocked(publishVaultViaDeviceKey).mockRejectedValue("sem rede");
    show([same("e1", { password: "outra" })]);
    await screen.findByText("Will replace in the vault: Password.");

    await approveWhenReady();

    expect(await screen.findByText("sem rede")).toBeTruthy();
    expect(await screen.findByText(SAVED)).toBeTruthy();
    expect(screen.queryByText(NO_CHANGE)).toBeNull();
  });

  it("continua dizendo que já está gravado depois de uma 2ª tentativa que falha antes de gravar", async () => {
    let stored = storedEntry("e1");
    invokeMock.mockImplementation(async (command: string, args?: { entry: VaultEntry }) => {
      if (command === "vault_load_all") return loaded([stored]);
      if (command === "vault_upsert_entry") stored = args!.entry;
      return undefined;
    });
    vi.mocked(publishVaultViaDeviceKey).mockRejectedValue("sem rede");
    show([same("e1", { password: "outra" })]);
    await screen.findByText("Will replace in the vault: Password.");
    await approveWhenReady();
    await screen.findByText(SAVED);

    vi.mocked(ensureVaultHistoryHasRoom).mockRejectedValue("histórico cheio");
    await approveWhenReady();

    expect(await screen.findByText("histórico cheio")).toBeTruthy();
    expect(await screen.findByText(SAVED)).toBeTruthy();
    expect(screen.queryByText(NO_CHANGE)).toBeNull();
  });

  it("monta a lista com o separador do idioma", async () => {
    await i18n.changeLanguage("zh-CN");
    try {
      stubVault([storedEntry("e1")]);
      show([same("e1", { url: "https://outra.example", notes: "outras" })]);

      expect(await screen.findByText("将替换密码库中的内容：URL、备注。")).toBeTruthy();
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it("lote que grava em parte: só o cartão gravado diz que já está gravado", async () => {
    const stored = new Map([["e1", storedEntry("e1")], ["e2", storedEntry("e2")]]);
    invokeMock.mockImplementation(async (command: string, args?: { entry: VaultEntry }) => {
      if (command === "vault_load_all") return loaded([...stored.values()]);
      if (command === "vault_upsert_entry") {
        if (args!.entry.id === "e2") throw "disco cheio";
        stored.set(args!.entry.id, args!.entry);
      }
      return undefined;
    });
    const { container } = show([
      same("e1", { password: "outra", passkey: NEW_PASSKEY }),
      same("e2", { notes: "outras" }),
    ]);
    await screen.findByText("Will replace in the vault: Password.");

    await approveWhenReady();

    expect(await screen.findByText(SAVED)).toBeTruthy();
    expect(cards(container)[0]).toContain(SAVED);
    expect(cards(container)[1]).toContain("Will replace in the vault: Notes.");
    expect(cards(container)[1]).not.toContain(SAVED);
  });

  it("cartão gravado que volta a diferir do cofre lista o campo, não diz que já está gravado", async () => {
    // O upsert "dá certo" e o cofre continua com o valor antigo.
    stubVault([storedEntry("e1")]);
    vi.mocked(publishVaultViaDeviceKey).mockRejectedValue("sem rede");
    show([same("e1", { password: "outra" })]);
    await screen.findByText("Will replace in the vault: Password.");

    await approveWhenReady();

    expect(await screen.findByText("sem rede")).toBeTruthy();
    expect(await screen.findByText("Will replace in the vault: Password.")).toBeTruthy();
    expect(screen.queryByText(SAVED)).toBeNull();
  });

  it("enquanto relê depois de uma falha, a lista antiga some e Aprovar espera", async () => {
    stubVault([storedEntry("e1")]);
    vi.mocked(publishVaultViaDeviceKey).mockRejectedValue("sem rede");
    show([same("e1", { password: "outra" })]);
    await screen.findByText("Will replace in the vault: Password.");
    let reads = 0;
    invokeMock.mockImplementation(async (command: string) => {
      if (command !== "vault_load_all") return undefined;
      reads += 1;
      // A 1ª é a da gravação; a 2ª, a releitura, fica presa.
      return reads === 1 ? loaded([storedEntry("e1")]) : new Promise(() => {});
    });

    await approveWhenReady();

    expect(await screen.findByText("sem rede")).toBeTruthy();
    expect(screen.queryByText(/Will replace/)).toBeNull();
    expect(approveButton().disabled).toBe(true);
  });

  it("leitura que falha num lote misto: só a edição leva o aviso", async () => {
    stubVault(new Error("cofre indisponível"));
    const { container } = show([proposal(), same("e1")]);

    expect(await screen.findByText(FAILED)).toBeTruthy();
    expect(cards(container)[0]).not.toContain(FAILED);
    expect(cards(container)[1]).toContain(FAILED);
  });

  it.each([
    ["a data mudou", [storedEntry("e2")], [storedEntry("e2", { updated_at: 3000 })]],
    ["a entrada foi apagada", [storedEntry("e2")], []],
    ["a entrada apareceu", [], [storedEntry("e2")]],
  ])("com o modal aberto %s: aprovar não grava nada, avisa e compara de novo", async (_nome, before, after) => {
    let second = before;
    invokeMock.mockImplementation(async (command: string) =>
      command === "vault_load_all" ? loaded([storedEntry("e1"), ...second]) : undefined,
    );
    show([same("e1", { password: "outra" }), same("e2", { notes: "outras" })]);
    await screen.findByText("Will replace in the vault: Password.");
    second = after;

    await approveWhenReady();

    expect(await screen.findByText(CHANGED)).toBeTruthy();
    expect(chamadasAoUpsert()).toHaveLength(0);
    expect(publishVaultViaDeviceKey).not.toHaveBeenCalled();
    expect(clearMock).not.toHaveBeenCalled();

    // Comparado de novo, o 2º Aprovar grava.
    await approveWhenReady();
    await waitFor(() => expect(clearMock).toHaveBeenCalled());
    expect(chamadasAoUpsert()).toHaveLength(2);
  });

  it("comparação que falhou não impede aprovar", async () => {
    let reads = 0;
    invokeMock.mockImplementation(async (command: string) => {
      if (command !== "vault_load_all") return undefined;
      reads += 1;
      if (reads === 1) throw new Error("cofre ocupado");
      return loaded([storedEntry("e1")]);
    });
    show([same("e1", { password: "outra" })]);
    await screen.findByText(FAILED);

    await approveWhenReady();

    await waitFor(() => expect(clearMock).toHaveBeenCalled());
    expect(chamadasAoUpsert()).toHaveLength(1);
  });

  it("pedido com edição usa o título e a descrição de alteração", () => {
    stubVault([storedEntry("e1")]);
    show([proposal(), same("e1")]);

    expect(screen.getByRole("heading", { name: "Changes from extension" })).toBeTruthy();
    expect(
      screen.getByText("The TruthID browser extension wants to save changes to your Vault."),
    ).toBeTruthy();
  });

  it("pedido só com entradas novas mantém o título de credencial nova", () => {
    show([proposal()]);

    expect(screen.getByRole("heading", { name: "New credential from extension" })).toBeTruthy();
    expect(screen.queryByText("Changes from extension")).toBeNull();
  });

  it.each([
    ["pt-BR", ptBR, ", ", "Alterações da extensão",
      "A extensão TruthID do navegador quer salvar alterações no seu Vault.",
      "Já gravado neste computador.",
      "Uma entrada mudou enquanto este pedido estava aberto. Nada foi gravado nesta tentativa. Confira e aprove de novo."],
    ["en", en, ", ", "Changes from extension",
      "The TruthID browser extension wants to save changes to your Vault.", SAVED, CHANGED],
    ["es", es, ", ", "Cambios de la extensión",
      "La extensión de navegador TruthID quiere guardar cambios en tu Vault.",
      "Ya guardado en este equipo.",
      "Una entrada cambió mientras esta solicitud estaba abierta. No se guardó nada en este intento. Revisa y aprueba de nuevo."],
    ["zh-CN", zhCN, "、", "扩展提出的更改", "TruthID 浏览器扩展想要向您的密码库保存更改。",
      "已保存在此电脑上。", "此请求打开期间，有条目发生了变化。本次未保存任何内容。请检查后重新批准。"],
  ])("textos das correções em %s", (_idioma, locale, separator, title, description, saved, changed) => {
    const texts = locale as Record<string, string>;
    expect([
      texts.listSeparator, texts.titleEdit, texts.descriptionEdit, texts.alreadySaved, texts.changedWhileOpen,
    ]).toEqual([separator, title, description, saved, changed]);
  });

  it.each([
    ["pt-BR", ptBR, "Vai substituir no cofre: {{fields}}.", "Nenhum campo muda.",
      "Esta entrada não existe mais no cofre. Aprovar cria a entrada de novo.",
      "Não foi possível comparar com o cofre."],
    ["en", en, "Will replace in the vault: {{fields}}.", NO_CHANGE, GONE, FAILED],
    ["es", es, "Va a reemplazar en el Vault: {{fields}}.", "Ningún campo cambia.",
      "Esta entrada ya no existe en el Vault. Aprobar la crea de nuevo.",
      "No fue posible comparar con el Vault."],
    ["zh-CN", zhCN, "将替换密码库中的内容：{{fields}}。", "没有任何字段改变。",
      "密码库中已没有此条目。批准后会重新创建。", "无法与密码库进行比较。"],
  ])("textos em %s", (_idioma, locale, willReplace, noChange, entryGone, compareFailed) => {
    const texts = locale as Record<string, string>;
    expect([texts.willReplace, texts.noChange, texts.entryGone, texts.compareFailed]).toEqual([
      willReplace, noChange, entryGone, compareFailed,
    ]);
    expect(texts.fieldUrl).toBeTruthy();
    expect(texts.fieldNotes).toBeTruthy();
  });
});
