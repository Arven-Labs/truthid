import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import "../../i18n";
import en from "../../i18n/locales/en/vaultManagement.json";
import { readFile } from "@tauri-apps/plugin-fs";
import { open } from "@tauri-apps/plugin-dialog";
import type { VaultEntry } from "../../types";
import { VaultManagement } from "../VaultManagement";

// P160.23: um formulário aberto antes de o cofre mudar (troca de senha aprovada
// pela extensão) não pode gravar o valor antigo. Quem recusa é o Rust, pela data
// que a tela manda; aqui se prova que a tela manda a data de quando abriu.

vi.mock("wagmi", () => ({
  useAccount: vi.fn(() => ({ isConnected: true })),
  useReadContract: vi.fn(() => ({ data: undefined })),
  useReadContracts: vi.fn(() => ({ data: undefined })),
  useSignMessage: vi.fn(() => ({
    signMessage: vi.fn(),
    data: undefined,
    isPending: false,
    isError: false,
    error: null,
  })),
}));
vi.mock("../../contexts/IdentityContext", () => ({
  useIdentity: vi.fn(() => ({ identityId: 1n })),
}));
vi.mock("../../contexts/WalletModalContext", () => ({
  useWalletModal: vi.fn(() => ({ openConnectModal: vi.fn() })),
}));
vi.mock("../../config/contracts", () => ({
  DEVICE_REGISTRY_ADDRESS: "0x0000000000000000000000000000000000000001",
  DEVICE_REGISTRY_ABI: [],
}));
vi.mock("@tauri-apps/plugin-dialog", () => ({ open: vi.fn(), save: vi.fn() }));
vi.mock("@tauri-apps/plugin-fs", () => ({ readFile: vi.fn(), writeFile: vi.fn() }));

// O cofre "em disco" que os comandos falsos leem e gravam.
let disk: VaultEntry[] = [];
let pending = 0;
let upsertError: string | null = null;
let documentWriteError: string | null = null;

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

let published: () => void = () => {};
let pendingSeenByPublish = -1;
vi.mock("../../hooks/useVaultPublish", () => ({
  useVaultPublish: vi.fn((count: number, onPublished: () => void) => {
    published = onPublished;
    pendingSeenByPublish = count;
    return {
      hasVault: false,
      vaultRef: undefined,
      publishError: null,
      showPropagationNote: false,
      txErrorMessage: null,
      buttonLabel: "Send",
      buttonDisabled: false,
      handleEnviar: vi.fn(),
      deviceKeyDisabled: true,
      historyStatus: "ok",
      historyRemaining: 1000,
      deviceKeyPublishState: "idle",
      deviceKeyError: null,
      handleEnviarViaDeviceKey: vi.fn(),
    };
  }),
}));

function credential(overrides: Partial<VaultEntry> = {}): VaultEntry {
  return {
    id: "e1",
    site: "site.example",
    url: "https://site.example",
    username: "ana",
    password: "senha-antiga",
    notes: "",
    profiles: [],
    favorite: false,
    type: "credential",
    created_at: 1000,
    updated_at: 2000,
    ...overrides,
  };
}

function calls(command: string) {
  return invokeMock.mock.calls.filter((c) => c[0] === command);
}

function upserts() {
  return calls("vault_upsert_entry").map(
    (c) => c[1] as { entry: VaultEntry; expectedUpdatedAt?: number },
  );
}

beforeEach(() => {
  disk = [credential()];
  pending = 0;
  upsertError = null;
  documentWriteError = null;
  invokeMock.mockReset();
  invokeMock.mockImplementation(async (command: string, args?: { entry: VaultEntry }) => {
    if (command === "vault_key_exists") return true;
    if (command === "vault_load_all") {
      return {
        entries: structuredClone(disk),
        permissions: [],
        profiles: [],
        pending_changes: pending,
      };
    }
    if (command === "vault_upsert_entry") {
      if (upsertError) throw upsertError;
      const saved = { ...args!.entry, updated_at: 2001 };
      disk = [saved];
      return structuredClone(saved);
    }
    if (command === "vault_document_write" && documentWriteError) {
      const error = documentWriteError;
      documentWriteError = null;
      throw error;
    }
    return undefined;
  });
});

// Renderiza e abre o formulário de edição da única entrada.
async function openEditForm() {
  const view = render(<VaultManagement refreshToken={0} />);
  fireEvent.click(await screen.findByRole("button", { name: "✎" }));
  return view;
}

async function reloadWith(view: ReturnType<typeof render>, entries: VaultEntry[]) {
  disk = entries;
  const before = calls("vault_load_all").length;
  view.rerender(<VaultManagement refreshToken={1} />);
  await waitFor(() => expect(calls("vault_load_all").length).toBeGreaterThan(before));
  await act(async () => {});
}

function save() {
  fireEvent.click(screen.getByRole("button", { name: en.entryForm.save }));
}

const changedByExtension = () => [credential({ password: "senha-da-extensao", updated_at: 3000 })];

describe("VaultManagement: formulário aberto e cofre mudado (P160.23)", () => {
  it("Salvar manda a data e os valores de quando o formulário abriu, mesmo com a lista relida", async () => {
    const view = await openEditForm();
    fireEvent.change(screen.getByDisplayValue("ana"), { target: { value: "ana-editada" } });

    await reloadWith(view, changedByExtension());
    save();

    await waitFor(() => expect(upserts()).toHaveLength(1));
    expect(upserts()[0].expectedUpdatedAt).toBe(2000);
    expect(upserts()[0].entry.password).toBe("senha-antiga");
    expect(upserts()[0].entry.username).toBe("ana-editada");
  });

  it("na recusa, mostra o aviso, mantém o digitado, relê a lista e o 2º Salvar segue com a data antiga", async () => {
    await openEditForm();
    fireEvent.change(screen.getByDisplayValue("ana"), { target: { value: "ana-editada" } });
    disk = changedByExtension();
    upsertError = "vault entry changed since it was opened";

    save();

    expect(await screen.findByText(en.entryChanged)).toBeInTheDocument();
    await waitFor(() => expect(calls("vault_load_all")).toHaveLength(2));
    await act(async () => {});
    expect(screen.getByDisplayValue("ana-editada")).toBeInTheDocument();

    save();

    await waitFor(() => expect(upserts()).toHaveLength(2));
    expect(upserts()[1].expectedUpdatedAt).toBe(2000);
  });

  it("Cancelar apaga o aviso, e abrir de novo traz o valor e a data atuais", async () => {
    await openEditForm();
    disk = changedByExtension();
    upsertError = "vault entry changed since it was opened";
    save();
    expect(await screen.findByText(en.entryChanged)).toBeInTheDocument();
    await waitFor(() => expect(calls("vault_load_all")).toHaveLength(2));
    await act(async () => {});

    fireEvent.click(screen.getByRole("button", { name: en.entryForm.cancel }));
    expect(screen.queryByText(en.entryChanged)).not.toBeInTheDocument();

    upsertError = null;
    fireEvent.click(screen.getByRole("button", { name: "✎" }));
    expect(screen.getByDisplayValue("senha-da-extensao")).toBeInTheDocument();
    save();

    await waitFor(() => expect(upserts()).toHaveLength(2));
    expect(upserts()[1].expectedUpdatedAt).toBe(3000);
  });

  it("a estrela marcada depois de abrir o formulário não é desfeita ao salvar", async () => {
    const view = await openEditForm();

    await reloadWith(view, [credential({ favorite: true })]);
    save();

    await waitFor(() => expect(upserts()).toHaveLength(1));
    expect(upserts()[0].entry.favorite).toBe(true);
  });

  it("salvamento em curso de uma entrada não toma nem fecha o formulário de outra", async () => {
    disk = [credential(), credential({ id: "e2", username: "bia" })];
    let respond: (saved: VaultEntry) => void = () => {};
    const answer = new Promise<VaultEntry>((resolve) => {
      respond = resolve;
    });
    const fake = invokeMock.getMockImplementation()!;
    invokeMock.mockImplementation((command: string, args?: unknown) =>
      command === "vault_upsert_entry" ? answer : fake(command, args),
    );
    render(<VaultManagement refreshToken={0} />);
    fireEvent.click((await screen.findAllByRole("button", { name: "✎" }))[0]);
    save();
    fireEvent.click(screen.getByRole("button", { name: en.entryForm.cancel }));
    fireEvent.click(screen.getAllByRole("button", { name: "✎" })[1]);
    fireEvent.change(screen.getByDisplayValue("bia"), { target: { value: "bia-editada" } });

    await act(async () => {
      respond(credential({ updated_at: 2001 }));
    });

    expect(screen.getByDisplayValue("bia-editada")).toBeInTheDocument();
    expect(screen.queryByDisplayValue("ana")).not.toBeInTheDocument();
  });

  it.each([
    ["✎", "o lápis de outra entrada"],
    ["✕", "o X de outra entrada"],
  ])("%s apaga o aviso (%s)", async (button) => {
    disk = [credential(), credential({ id: "e2", username: "bia" })];
    render(<VaultManagement refreshToken={0} />);
    fireEvent.click((await screen.findAllByRole("button", { name: "✎" }))[0]);
    upsertError = "vault entry changed since it was opened";
    save();
    expect(await screen.findByText(en.entryChanged)).toBeInTheDocument();
    await waitFor(() => expect(calls("vault_load_all")).toHaveLength(2));
    await act(async () => {});

    fireEvent.click(screen.getByRole("button", { name: button }));

    expect(screen.queryByText(en.entryChanged)).not.toBeInTheDocument();
  });

  it("outro erro aparece como veio, sem o aviso de entrada mudada", async () => {
    await openEditForm();
    upsertError = "disk full";

    save();

    expect(await screen.findByText("disk full")).toBeInTheDocument();
    expect(screen.queryByText(en.entryChanged)).not.toBeInTheDocument();
  });

  it("se o documento falha depois de salvar a entrada, a nova tentativa manda a data nova", async () => {
    disk = [
      credential({
        type: "document",
        site: "",
        url: "",
        username: "",
        password: "",
        document: {
          name: "contrato",
          file_name: "contrato.pdf",
          file_size_bytes: 3,
          mime_type: "application/pdf",
          cid: "ar://a",
          content_hash: "0xaa",
        },
      }),
    ];
    vi.mocked(open).mockResolvedValue("/tmp/novo.pdf");
    vi.mocked(readFile).mockResolvedValue(new Uint8Array([1, 2, 3]));
    documentWriteError = "disk full";
    await openEditForm();
    fireEvent.click(screen.getByRole("button", { name: new RegExp(en.entryForm.changeFile) }));
    await screen.findByText(/novo\.pdf/);

    save();
    expect(await screen.findByText("disk full")).toBeInTheDocument();
    await act(async () => {});
    save();

    await waitFor(() => expect(upserts()).toHaveLength(2));
    expect(upserts()[0].expectedUpdatedAt).toBe(2000);
    expect(upserts()[1].expectedUpdatedAt).toBe(2001);
  });

  it("documento falha, Cancelar e abrir de novo: parte da entrada já salva", async () => {
    disk = [
      credential({
        type: "document",
        site: "",
        url: "",
        username: "",
        password: "",
        document: {
          name: "contrato",
          file_name: "contrato.pdf",
          file_size_bytes: 3,
          mime_type: "application/pdf",
          cid: "ar://a",
          content_hash: "0xaa",
        },
      }),
    ];
    vi.mocked(open).mockResolvedValue("/tmp/novo.pdf");
    vi.mocked(readFile).mockResolvedValue(new Uint8Array([1, 2, 3]));
    documentWriteError = "disk full";
    await openEditForm();
    fireEvent.click(screen.getByRole("button", { name: new RegExp(en.entryForm.changeFile) }));
    await screen.findByText(/novo\.pdf/);
    save();
    expect(await screen.findByText("disk full")).toBeInTheDocument();
    await waitFor(() => expect(calls("vault_load_all")).toHaveLength(2));
    await act(async () => {});

    fireEvent.click(screen.getByRole("button", { name: en.entryForm.cancel }));
    fireEvent.click(screen.getByRole("button", { name: "✎" }));
    save();

    await waitFor(() => expect(upserts()).toHaveLength(2));
    expect(upserts()[1].expectedUpdatedAt).toBe(2001);
  });

  it("quando o cofre muda por fora, a lista mostra o valor novo", async () => {
    const view = render(<VaultManagement refreshToken={0} />);
    expect(await screen.findByText(/^ana\b/)).toBeInTheDocument();

    await reloadWith(view, [credential({ username: "bia", updated_at: 3000 })]);

    expect(await screen.findByText(/^bia\b/)).toBeInTheDocument();
  });

  it("depois de publicar, relê a contagem do backend sem perder o formulário aberto", async () => {
    pending = 1;
    await openEditForm();
    fireEvent.change(screen.getByDisplayValue("ana"), { target: { value: "ana-editada" } });
    expect(pendingSeenByPublish).toBe(1);
    pending = 2;

    await act(async () => {
      published();
    });

    await waitFor(() => expect(pendingSeenByPublish).toBe(2));
    expect(calls("vault_load_all")).toHaveLength(2);
    expect(screen.getByDisplayValue("ana-editada")).toBeInTheDocument();
  });
});

describe("VaultManagement: o texto da recusa é o mesmo no Rust", () => {
  it("ENTRY_CHANGED do vault.rs é o que a tela procura", () => {
    const rust = readFileSync("src-tauri/src/vault.rs", "utf8");
    const screenSource = readFileSync("src/components/VaultManagement.tsx", "utf8");
    const text = rust.match(/ENTRY_CHANGED: &str = "([^"]+)";/)?.[1];

    expect(text).toBe("vault entry changed since it was opened");
    expect(screenSource).toContain(`"${text}"`);
  });
});
