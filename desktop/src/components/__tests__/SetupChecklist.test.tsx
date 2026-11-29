import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import "../../i18n";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const useReadContractMock = vi.fn();
vi.mock("wagmi", () => ({
  useReadContract: (...args: unknown[]) => useReadContractMock(...args),
}));

import { SetupChecklist } from "../SetupChecklist";

const DEVICE_KEY = "0x1111111111111111111111111111111111111111";
const REJECT = Symbol("reject");

// Estado "tudo feito": é o caso feliz; cada teste muda só o que quer provar.
const HAPPY: Record<string, unknown> = {
  secret_storage_fallback_active: false,
  get_bundler_config: { api_key: "pk_x", network: "base" },
  get_or_create_device_key: DEVICE_KEY,
  arweave_wallet_exists: true,
};

// `deviceActive` é o que `isDeviceActive(DEVICE_KEY)` devolve na cadeia.
// A leitura só responde se a query foi habilitada (como o wagmi real, que só
// consulta com `enabled`): sem a chave do device, `data` fica indefinido.
function mockBackend(
  overrides: Record<string, unknown> = {},
  deviceActive: boolean | undefined = true,
) {
  const responses = { ...HAPPY, ...overrides };
  invokeMock.mockImplementation((cmd: string) =>
    responses[cmd] === REJECT ? Promise.reject("boom") : Promise.resolve(responses[cmd]),
  );
  useReadContractMock.mockImplementation((opts: { query?: { enabled?: boolean } }) => ({
    data: opts.query?.enabled ? deviceActive : undefined,
  }));
}

// Espera as 4 leituras terminarem (todas as `invoke`) e o React assentar:
// sem isso, um "não renderiza nada" passaria só por ainda estar carregando.
async function renderSettled() {
  const view = render(<SetupChecklist />);
  await waitFor(() => expect(invokeMock).toHaveBeenCalledTimes(4));
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  return view;
}

function pendingSteps(): string[] {
  return screen
    .queryAllByTestId(/^setup-step-/)
    .map((el) => el.getAttribute("data-testid")!.replace("setup-step-", ""));
}

describe("SetupChecklist", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    useReadContractMock.mockReset();
  });

  it("renders nothing when every step is done", async () => {
    mockBackend();
    const { container } = await renderSettled();
    expect(container.innerHTML).toBe("");
  });

  it("lists Pimlico as pending when the api_key is empty", async () => {
    mockBackend({ get_bundler_config: { api_key: "", network: "base" } });
    await renderSettled();
    expect(pendingSteps()).toEqual(["pimlico"]);
    expect(screen.getByTestId("setup-step-pimlico")).toHaveTextContent("Settings");
    expect(screen.getByTestId("setup-step-pimlico")).toHaveTextContent("Pimlico");
  });

  it("lists Pimlico as pending when the api_key is only spaces", async () => {
    mockBackend({ get_bundler_config: { api_key: "   ", network: "base" } });
    await renderSettled();
    expect(pendingSteps()).toEqual(["pimlico"]);
  });

  it("does not list Pimlico when the api_key has content between spaces", async () => {
    mockBackend({ get_bundler_config: { api_key: "  pk_x  ", network: "base" } });
    const { container } = await renderSettled();
    expect(container.innerHTML).toBe("");
  });

  it("lists the OS keyring as pending when secrets fell back to plain files", async () => {
    mockBackend({ secret_storage_fallback_active: true });
    await renderSettled();
    expect(pendingSteps()).toEqual(["keyring"]);
    expect(screen.getByTestId("setup-step-keyring")).toHaveTextContent("keyring");
  });

  it("lists the device as pending when isDeviceActive is false", async () => {
    mockBackend({}, false);
    await renderSettled();
    expect(pendingSteps()).toEqual(["device"]);
    expect(screen.getByTestId("setup-step-device")).toHaveTextContent("Devices");
    // A leitura on-chain é do endereço devolvido pelo keyring, não de outro.
    expect(useReadContractMock).toHaveBeenCalledWith(
      expect.objectContaining({
        functionName: "isDeviceActive",
        args: [DEVICE_KEY],
        query: expect.objectContaining({ enabled: true }),
      }),
    );
  });

  it("lists the Arweave wallet as pending and says it is only for the Vault", async () => {
    mockBackend({ arweave_wallet_exists: false });
    await renderSettled();
    expect(pendingSteps()).toEqual(["arweave"]);
    expect(screen.getByTestId("setup-step-arweave")).toHaveTextContent("Vault");
    expect(screen.getByTestId("setup-step-arweave")).toHaveTextContent("Dashboard");
  });

  it("does not call a failed read pending (Pimlico read rejects) but still lists a real pending step", async () => {
    mockBackend({ get_bundler_config: REJECT, arweave_wallet_exists: false });
    await renderSettled();
    expect(pendingSteps()).toEqual(["arweave"]);
  });

  it.each([
    ["secret_storage_fallback_active", "keyring"],
    ["get_or_create_device_key", "device"],
    ["arweave_wallet_exists", "arweave"],
  ])("a rejected %s leaves only the %s step out", async (cmd, step) => {
    mockBackend(
      {
        secret_storage_fallback_active: true,
        get_bundler_config: { api_key: "", network: "base" },
        arweave_wallet_exists: false,
        [cmd]: REJECT,
      },
      false,
    );
    await renderSettled();
    const all = ["keyring", "pimlico", "device", "arweave"];
    expect(pendingSteps()).toEqual(all.filter((s) => s !== step));
  });

  it("does not call the device pending when the on-chain read has no answer", async () => {
    mockBackend({ arweave_wallet_exists: false }, undefined);
    await renderSettled();
    expect(pendingSteps()).toEqual(["arweave"]);
  });

  it("renders nothing when every read fails", async () => {
    mockBackend({
      secret_storage_fallback_active: REJECT,
      get_bundler_config: REJECT,
      get_or_create_device_key: REJECT,
      arweave_wallet_exists: REJECT,
    });
    const { container } = await renderSettled();
    expect(container.innerHTML).toBe("");
  });

  it("lists every pending step, in order, when several are missing", async () => {
    mockBackend(
      {
        secret_storage_fallback_active: true,
        get_bundler_config: { api_key: "", network: "base" },
        arweave_wallet_exists: false,
      },
      false,
    );
    await renderSettled();
    expect(pendingSteps()).toEqual(["keyring", "pimlico", "device", "arweave"]);
  });
});
