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
  get_bundler_config: { api_key: "pk_x", network: "base" },
  device_key_address: DEVICE_KEY,
  arweave_wallet_exists: true,
};

// As respostas ficam em variáveis de módulo e são lidas a cada chamada, para
// um teste poder trocá-las no meio (ex.: o usuário configura o Pimlico e volta
// para a janela).
let responses: Record<string, unknown> = HAPPY;
// O que `isDeviceActive(DEVICE_KEY)` devolve na cadeia. A leitura só responde
// se a query foi habilitada (como o wagmi real, que só consulta com
// `enabled`): sem endereço de device, `data` fica indefinido.
let deviceActive: boolean | undefined = true;
const refetchMock = vi.fn();

function mockBackend(
  overrides: Record<string, unknown> = {},
  isActive: boolean | undefined = true,
) {
  responses = { ...HAPPY, ...overrides };
  deviceActive = isActive;
}

// Espera as leituras de Pimlico e Arweave (comandos que o card tem hoje e
// terá depois) e o React assentar: sem isso, um "não renderiza nada" passaria
// só por ainda estar carregando. `device_key_address` NÃO é esperado aqui, de
// propósito: os testes que dependem dele afirmam a chamada à parte.
async function settle() {
  await waitFor(() => {
    expect(invokeMock).toHaveBeenCalledWith("get_bundler_config");
    expect(invokeMock).toHaveBeenCalledWith("arweave_wallet_exists");
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

async function renderSettled() {
  const view = render(<SetupChecklist />);
  await settle();
  return view;
}

async function focusWindow() {
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    await new Promise((r) => setTimeout(r, 20));
  });
}

function pendingSteps(): string[] {
  return screen
    .queryAllByTestId(/^setup-step-/)
    .map((el) => el.getAttribute("data-testid")!.replace("setup-step-", ""));
}

function commandsCalled(): unknown[] {
  return invokeMock.mock.calls.map((call) => call[0]);
}

describe("SetupChecklist", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    useReadContractMock.mockReset();
    refetchMock.mockReset();
    mockBackend();
    invokeMock.mockImplementation((cmd: string) =>
      responses[cmd] === REJECT ? Promise.reject("boom") : Promise.resolve(responses[cmd]),
    );
    useReadContractMock.mockImplementation((opts: { query?: { enabled?: boolean } }) => ({
      data: opts.query?.enabled ? deviceActive : undefined,
      refetch: refetchMock,
    }));
  });

  it("renders nothing when every step is done", async () => {
    const { container } = await renderSettled();
    expect(container.innerHTML).toBe("");
  });

  it("reads the device with device_key_address and never creates a key or reads the keyring flag", async () => {
    await renderSettled();
    expect(invokeMock).toHaveBeenCalledWith("device_key_address");
    expect(commandsCalled()).not.toContain("get_or_create_device_key");
    expect(commandsCalled()).not.toContain("secret_storage_fallback_active");
  });

  it("has no keyring step even when the OS keyring flag would be set", async () => {
    mockBackend({ secret_storage_fallback_active: true });
    const { container } = await renderSettled();
    expect(container.innerHTML).toBe("");
    expect(commandsCalled()).not.toContain("secret_storage_fallback_active");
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

  // O Rust real (`bundler::load_config`) devolve `api_key: ""` sem arquivo, então
  // "vazio" é o caso de "nunca configurou". Resposta sem `api_key` string não é
  // o formato do contrato: fica desconhecida, não pendente.
  it.each([
    ["null", null],
    ["an object without api_key", { network: "base" }],
    ["an empty object", {}],
  ])("does not call Pimlico pending when get_bundler_config resolves %s", async (_label, value) => {
    mockBackend({ get_bundler_config: value, arweave_wallet_exists: false });
    await renderSettled();
    expect(pendingSteps()).toEqual(["arweave"]);
  });

  it("lists the device as pending when there is no device key (null), without reading on-chain", async () => {
    mockBackend({ device_key_address: null }, true);
    await renderSettled();
    expect(invokeMock).toHaveBeenCalledWith("device_key_address");
    expect(pendingSteps()).toEqual(["device"]);
    expect(screen.getByTestId("setup-step-device")).toHaveTextContent("Devices");
    expect(useReadContractMock).not.toHaveBeenCalledWith(
      expect.objectContaining({ query: expect.objectContaining({ enabled: true }) }),
    );
  });

  it("lists the device as pending when isDeviceActive is false for the device address", async () => {
    mockBackend({}, false);
    await renderSettled();
    expect(pendingSteps()).toEqual(["device"]);
    expect(useReadContractMock).toHaveBeenCalledWith(
      expect.objectContaining({
        functionName: "isDeviceActive",
        args: [DEVICE_KEY],
        query: expect.objectContaining({ enabled: true }),
      }),
    );
  });

  it("does not list the device when isDeviceActive is true", async () => {
    mockBackend({}, true);
    const { container } = await renderSettled();
    expect(container.innerHTML).toBe("");
  });

  it("does not call the device pending when device_key_address rejects, but other steps still work", async () => {
    mockBackend({
      device_key_address: REJECT,
      get_bundler_config: { api_key: "", network: "base" },
      arweave_wallet_exists: false,
    });
    await renderSettled();
    expect(pendingSteps()).toEqual(["pimlico", "arweave"]);
  });

  it("does not call the device pending when the on-chain read has no answer", async () => {
    mockBackend({ arweave_wallet_exists: false }, undefined);
    await renderSettled();
    expect(pendingSteps()).toEqual(["arweave"]);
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
    ["get_bundler_config", "pimlico"],
    ["device_key_address", "device"],
    ["arweave_wallet_exists", "arweave"],
  ])("a rejected %s leaves only the %s step out", async (cmd, step) => {
    mockBackend(
      {
        get_bundler_config: { api_key: "", network: "base" },
        arweave_wallet_exists: false,
        [cmd]: REJECT,
      },
      false,
    );
    await renderSettled();
    const all = ["pimlico", "device", "arweave"];
    expect(pendingSteps()).toEqual(all.filter((s) => s !== step));
  });

  it("renders nothing when every read fails", async () => {
    mockBackend({
      get_bundler_config: REJECT,
      device_key_address: REJECT,
      arweave_wallet_exists: REJECT,
    });
    const { container } = await renderSettled();
    expect(container.innerHTML).toBe("");
  });

  it("lists every pending step, in order, when several are missing", async () => {
    mockBackend(
      {
        get_bundler_config: { api_key: "", network: "base" },
        device_key_address: null,
        arweave_wallet_exists: false,
      },
      undefined,
    );
    await renderSettled();
    expect(pendingSteps()).toEqual(["pimlico", "device", "arweave"]);
  });

  describe("when the window regains focus", () => {
    it("drops the Pimlico step (and the whole card) after the user configured it", async () => {
      mockBackend({ get_bundler_config: { api_key: "", network: "base" } });
      const { container } = await renderSettled();
      expect(pendingSteps()).toEqual(["pimlico"]);

      mockBackend({ get_bundler_config: { api_key: "pk_x", network: "base" } });
      await focusWindow();

      expect(pendingSteps()).toEqual([]);
      expect(container.innerHTML).toBe("");
    });

    it("shows a step that became pending", async () => {
      const { container } = await renderSettled();
      expect(container.innerHTML).toBe("");

      mockBackend({ arweave_wallet_exists: false });
      await focusWindow();

      expect(pendingSteps()).toEqual(["arweave"]);
    });

    it("keeps the other pending steps while one is fixed", async () => {
      mockBackend({
        get_bundler_config: { api_key: "", network: "base" },
        arweave_wallet_exists: false,
      });
      await renderSettled();
      expect(pendingSteps()).toEqual(["pimlico", "arweave"]);

      mockBackend({
        get_bundler_config: { api_key: "pk_x", network: "base" },
        arweave_wallet_exists: false,
      });
      await focusWindow();

      expect(pendingSteps()).toEqual(["arweave"]);
    });

    it("refetches isDeviceActive when there is a device address", async () => {
      mockBackend({}, false);
      await renderSettled();
      expect(pendingSteps()).toEqual(["device"]);
      expect(refetchMock).not.toHaveBeenCalled();

      await focusWindow();

      expect(refetchMock).toHaveBeenCalled();
    });

    it("does not refetch the on-chain read when there is no device key", async () => {
      mockBackend({ device_key_address: null }, undefined);
      await renderSettled();
      expect(pendingSteps()).toEqual(["device"]);

      await focusWindow();

      expect(refetchMock).not.toHaveBeenCalled();
    });

    it("stops listening after unmount", async () => {
      const { unmount } = await renderSettled();
      unmount();
      const before = invokeMock.mock.calls.length;

      await focusWindow();

      expect(invokeMock.mock.calls.length).toBe(before);
    });

    it("ignores a slow older read that finishes after a newer one", async () => {
      // 1ª leitura do Pimlico fica pendurada e só termina no fim; a 2ª (focus)
      // responde na hora com a chave já configurada.
      let finishFirst: (value: unknown) => void = () => {};
      let bundlerCalls = 0;
      invokeMock.mockImplementation((cmd: string) => {
        if (cmd === "get_bundler_config") {
          bundlerCalls += 1;
          if (bundlerCalls === 1) {
            return new Promise((resolve) => {
              finishFirst = resolve;
            });
          }
        }
        return Promise.resolve(responses[cmd]);
      });

      const { container } = render(<SetupChecklist />);
      await waitFor(() => expect(bundlerCalls).toBe(1));
      await focusWindow();
      expect(bundlerCalls).toBe(2);
      expect(container.innerHTML).toBe("");

      await act(async () => {
        finishFirst({ api_key: "", network: "base" });
        await new Promise((r) => setTimeout(r, 20));
      });

      expect(pendingSteps()).toEqual([]);
      expect(container.innerHTML).toBe("");
    });
  });
});
