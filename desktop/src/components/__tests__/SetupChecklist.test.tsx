import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import "../../i18n";
import en from "../../i18n/locales/en/setupChecklist.json";
import ptBR from "../../i18n/locales/pt-BR/setupChecklist.json";
import es from "../../i18n/locales/es/setupChecklist.json";
import zhCN from "../../i18n/locales/zh-CN/setupChecklist.json";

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
const OTHER_DEVICE_KEY = "0x2222222222222222222222222222222222222222";
const REJECT = Symbol("reject");
// Foco que volta em menos que isso depois do início da última leitura é
// ignorado (a leitura do device mexe no keyring do SO). Valor do contrato.
const FOCUS_REFRESH_MIN_MS = 30_000;

// Relógio controlável: `Date.now` é o que o card usa para medir o intervalo.
let now = 1_000_000;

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
// Resposta por endereço, quando o teste troca o endereço do device no meio.
let activeByAddress: Record<string, boolean> = {};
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

async function renderSettled(refreshToken?: number) {
  const view = render(<SetupChecklist refreshToken={refreshToken} />);
  await settle();
  return view;
}

// Deixa as promessas e o React assentarem (as respostas dos mocks são imediatas).
async function flush() {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
}

// Avança o relógio e dispara o foco da janela. O padrão (30 s) deixa o foco
// passar do limite de intervalo; os testes do limite passam outro valor.
async function focusWindow(afterMs: number = FOCUS_REFRESH_MIN_MS) {
  now += afterMs;
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
    await new Promise((r) => setTimeout(r, 20));
  });
}

function callsOf(cmd: string): number {
  return invokeMock.mock.calls.filter((call) => call[0] === cmd).length;
}

// Promessa que o teste resolve quando quiser (leitura lenta).
function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function flatKeys(obj: Record<string, unknown>, prefix = ""): string[] {
  return Object.entries(obj).flatMap(([key, value]) =>
    typeof value === "object" && value !== null
      ? flatKeys(value as Record<string, unknown>, `${prefix}${key}.`)
      : [`${prefix}${key}`],
  );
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
    now = 1_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => now);
    activeByAddress = {};
    mockBackend();
    invokeMock.mockImplementation((cmd: string) =>
      responses[cmd] === REJECT ? Promise.reject("boom") : Promise.resolve(responses[cmd]),
    );
    useReadContractMock.mockImplementation(
      (opts: { args: [string]; query?: { enabled?: boolean } }) => ({
        data: opts.query?.enabled ? (activeByAddress[opts.args[0]] ?? deviceActive) : undefined,
        refetch: refetchMock,
      }),
    );
  });

  afterEach(() => {
    vi.mocked(Date.now).mockRestore();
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

    it("stops listening after unmount (no new reads, no refetch of isDeviceActive)", async () => {
      // Com endereço de device e a leitura on-chain habilitada, para o
      // listener do `refetch` existir antes do unmount.
      mockBackend({}, false);
      const { unmount } = await renderSettled();
      expect(pendingSteps()).toEqual(["device"]);
      unmount();
      const before = invokeMock.mock.calls.length;

      await focusWindow();

      expect(invokeMock.mock.calls.length).toBe(before);
      expect(refetchMock).not.toHaveBeenCalled();
    });

    it("ignores a slow older read that finishes after a newer one", async () => {
      // 1ª leitura do Pimlico fica pendurada e só termina no fim; a 2ª
      // (`refreshToken`, ação explícita: o foco não passa com leitura em
      // andamento) responde na hora com a chave já configurada.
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

      const { container, rerender } = render(<SetupChecklist refreshToken={0} />);
      await waitFor(() => expect(bundlerCalls).toBe(1));
      rerender(<SetupChecklist refreshToken={1} />);
      await flush();
      expect(bundlerCalls).toBe(2);
      expect(container.innerHTML).toBe("");

      await act(async () => {
        finishFirst({ api_key: "", network: "base" });
        await new Promise((r) => setTimeout(r, 20));
      });

      expect(pendingSteps()).toEqual([]);
      expect(container.innerHTML).toBe("");
    });

    it("follows the device address when it changes (active A, then inactive B)", async () => {
      activeByAddress = { [DEVICE_KEY]: true, [OTHER_DEVICE_KEY]: false };
      const { container } = await renderSettled();
      expect(container.innerHTML).toBe("");

      mockBackend({ device_key_address: OTHER_DEVICE_KEY });
      await focusWindow();

      expect(pendingSteps()).toEqual(["device"]);
      expect(useReadContractMock).toHaveBeenCalledWith(
        expect.objectContaining({ args: [OTHER_DEVICE_KEY] }),
      );
    });

    it("follows the device address when it changes (inactive B, then active A)", async () => {
      activeByAddress = { [DEVICE_KEY]: true, [OTHER_DEVICE_KEY]: false };
      mockBackend({ device_key_address: OTHER_DEVICE_KEY });
      const { container } = await renderSettled();
      expect(pendingSteps()).toEqual(["device"]);

      mockBackend({ device_key_address: DEVICE_KEY });
      await focusWindow();

      expect(pendingSteps()).toEqual([]);
      expect(container.innerHTML).toBe("");
    });
  });

  describe("focus interval (the device read touches the OS keyring)", () => {
    it("ignores a focus that comes less than 30 s after the last read", async () => {
      await renderSettled();
      const before = invokeMock.mock.calls.length;
      mockBackend({ arweave_wallet_exists: false });

      await focusWindow(FOCUS_REFRESH_MIN_MS - 1);

      expect(invokeMock.mock.calls.length).toBe(before);
      expect(pendingSteps()).toEqual([]);
    });

    it("rereads on a focus exactly 30 s after the last read", async () => {
      await renderSettled();
      mockBackend({ arweave_wallet_exists: false });

      await focusWindow(FOCUS_REFRESH_MIN_MS);

      expect(pendingSteps()).toEqual(["arweave"]);
    });

    it("does not refetch isDeviceActive on a focus inside the interval, but does after it", async () => {
      mockBackend({}, false);
      await renderSettled();

      await focusWindow(FOCUS_REFRESH_MIN_MS - 1);
      expect(refetchMock).not.toHaveBeenCalled();

      await focusWindow(1);
      expect(refetchMock).toHaveBeenCalledTimes(1);
    });

    it("counts from the last read, so an ignored focus does not postpone the next one", async () => {
      await renderSettled();
      mockBackend({ arweave_wallet_exists: false });

      await focusWindow(20_000);
      expect(pendingSteps()).toEqual([]);

      await focusWindow(10_000);
      expect(pendingSteps()).toEqual(["arweave"]);
    });

    it("restarts the interval after a read triggered by focus", async () => {
      await renderSettled();
      await focusWindow(FOCUS_REFRESH_MIN_MS);
      const before = invokeMock.mock.calls.length;
      mockBackend({ arweave_wallet_exists: false });

      await focusWindow(FOCUS_REFRESH_MIN_MS - 1);

      expect(invokeMock.mock.calls.length).toBe(before);
      expect(pendingSteps()).toEqual([]);
    });
  });

  // Com o Secret Service bloqueado, o diálogo de desbloqueio pode levar bem
  // mais que 30 s, e ao fechar devolve o foco: o intervalo conta do FIM da
  // leitura e nenhum foco passa enquanto uma leitura está em andamento.
  describe("focus while a read is in flight", () => {
    it("ignores focus while the device read hangs, and counts the interval from its end", async () => {
      const slow = deferred<string | null>();
      let deviceCalls = 0;
      invokeMock.mockImplementation((cmd: string) => {
        if (cmd === "device_key_address") {
          deviceCalls += 1;
          if (deviceCalls === 1) return slow.promise;
        }
        return Promise.resolve(responses[cmd]);
      });

      render(<SetupChecklist />);
      await waitFor(() => expect(deviceCalls).toBe(1));

      // Pendurada: nem +10 s, nem +60 s do início deixam o foco passar.
      await focusWindow(10_000);
      expect(deviceCalls).toBe(1);
      await focusWindow(50_000);
      expect(deviceCalls).toBe(1);
      expect(callsOf("get_bundler_config")).toBe(1);

      // A leitura termina agora (t0 + 60 s).
      await act(async () => {
        slow.resolve(DEVICE_KEY);
        await new Promise((r) => setTimeout(r, 20));
      });
      expect(deviceCalls).toBe(1);

      // +10 s do FIM (70 s do início): ignorado.
      await focusWindow(10_000);
      expect(deviceCalls).toBe(1);

      // +30 s do fim: relê.
      await focusWindow(20_000);
      expect(deviceCalls).toBe(2);
    });
  });

  describe("refreshToken (explicit user action, e.g. Settings closed)", () => {
    it("does not reread on the first render", async () => {
      mockBackend({}, false);
      await renderSettled(0);
      expect(callsOf("get_bundler_config")).toBe(1);
      expect(callsOf("device_key_address")).toBe(1);
      expect(callsOf("arweave_wallet_exists")).toBe(1);
      expect(refetchMock).not.toHaveBeenCalled();
    });

    it("rereads the local reads and refetches isDeviceActive when it changes", async () => {
      mockBackend({ get_bundler_config: { api_key: "", network: "base" } }, false);
      const { container, rerender } = await renderSettled(0);
      expect(pendingSteps()).toEqual(["pimlico", "device"]);

      mockBackend({ get_bundler_config: { api_key: "pk_x", network: "base" } }, false);
      rerender(<SetupChecklist refreshToken={1} />);
      await flush();

      expect(callsOf("get_bundler_config")).toBe(2);
      expect(callsOf("device_key_address")).toBe(2);
      expect(callsOf("arweave_wallet_exists")).toBe(2);
      expect(refetchMock).toHaveBeenCalledTimes(1);
      expect(pendingSteps()).toEqual(["device"]);
      expect(container.innerHTML).not.toBe("");
    });

    it("does not reread when it is rerendered with the same value", async () => {
      const { rerender } = await renderSettled(2);
      rerender(<SetupChecklist refreshToken={2} />);
      await flush();
      expect(callsOf("get_bundler_config")).toBe(1);
    });

    it("is not held back by the focus interval", async () => {
      const { rerender } = await renderSettled(0);
      mockBackend({ arweave_wallet_exists: false });

      // Mesmo instante da leitura anterior: um foco seria ignorado.
      rerender(<SetupChecklist refreshToken={1} />);
      await flush();

      expect(pendingSteps()).toEqual(["arweave"]);
    });

    it("restarts the focus interval", async () => {
      const { rerender } = await renderSettled(0); // leitura em t0
      now += 20_000;
      rerender(<SetupChecklist refreshToken={1} />); // leitura em t0 + 20 s
      await flush();
      const before = invokeMock.mock.calls.length;
      mockBackend({ arweave_wallet_exists: false });

      // 40 s do mount, mas só 20 s da leitura do token: ignorado.
      await focusWindow(20_000);
      expect(invokeMock.mock.calls.length).toBe(before);
      expect(pendingSteps()).toEqual([]);

      // 30 s da leitura do token: relê.
      await focusWindow(10_000);
      expect(pendingSteps()).toEqual(["arweave"]);
    });

    it("is not held back by a read still in flight", async () => {
      const slow = deferred<string | null>();
      let deviceCalls = 0;
      invokeMock.mockImplementation((cmd: string) => {
        if (cmd === "device_key_address") {
          deviceCalls += 1;
          if (deviceCalls === 1) return slow.promise;
        }
        return Promise.resolve(responses[cmd]);
      });
      const { rerender } = render(<SetupChecklist refreshToken={0} />);
      await waitFor(() => expect(deviceCalls).toBe(1));

      rerender(<SetupChecklist refreshToken={1} />);
      await flush();

      expect(deviceCalls).toBe(2);
    });

    it("does not refetch the on-chain read when there is no device key", async () => {
      mockBackend({ device_key_address: null }, undefined);
      const { rerender } = await renderSettled(0);
      rerender(<SetupChecklist refreshToken={1} />);
      await flush();
      expect(callsOf("device_key_address")).toBe(2);
      expect(refetchMock).not.toHaveBeenCalled();
    });
  });

  describe("values outside the contract are unknown, not pending", () => {
    it.each([
      ["api_key null", { api_key: null, network: "base" }],
      ["api_key a number", { api_key: 123, network: "base" }],
    ])("get_bundler_config with %s", async (_label, value) => {
      mockBackend({ get_bundler_config: value, arweave_wallet_exists: false });
      await renderSettled();
      expect(pendingSteps()).toEqual(["arweave"]);
    });

    it.each([
      ["undefined", undefined],
      ["an empty string", ""],
    ])("device_key_address resolving %s", async (_label, value) => {
      mockBackend({ device_key_address: value, arweave_wallet_exists: false }, false);
      await renderSettled();
      expect(pendingSteps()).toEqual(["arweave"]);
      expect(useReadContractMock).not.toHaveBeenCalledWith(
        expect.objectContaining({ query: expect.objectContaining({ enabled: true }) }),
      );
    });
  });

  it("shows nothing, not even the finished steps, until all three local reads finished", async () => {
    const arweave = deferred<boolean>();
    mockBackend({
      get_bundler_config: { api_key: "", network: "base" },
      device_key_address: null,
    });
    invokeMock.mockImplementation((cmd: string) =>
      cmd === "arweave_wallet_exists" ? arweave.promise : Promise.resolve(responses[cmd]),
    );

    const { container } = render(<SetupChecklist />);
    await waitFor(() => expect(invokeMock).toHaveBeenCalledWith("arweave_wallet_exists"));
    await flush();
    expect(pendingSteps()).toEqual([]);
    expect(container.innerHTML).toBe("");

    await act(async () => {
      arweave.resolve(false);
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(pendingSteps()).toEqual(["pimlico", "device", "arweave"]);
  });

  describe("texts", () => {
    // P110b: o backend só devolve `null` (sem chave) quando o keyring respondeu
    // "sem entrada"; keyring bloqueado vira erro e o passo nem aparece. Por
    // isso o texto não manda mais desbloquear o chaveiro "antes de abrir a aba
    // Devices (abri-la pode criar uma chave nova)": abrir a aba não cria chave
    // por cima de keyring bloqueado.
    it("tells where to register and no longer warns that opening the Devices tab can create a key", async () => {
      mockBackend({ device_key_address: null });
      await renderSettled();
      const text = screen.getByTestId("setup-step-device").textContent ?? "";
      const instruction = text.indexOf("Go to the Devices tab");
      // O título do passo também diz "Register this desktop": vale a última.
      const register = text.lastIndexOf("Register this desktop");
      expect(instruction).toBeGreaterThan(-1);
      expect(register).toBeGreaterThan(-1);
      expect(instruction).toBeLessThan(register);
      expect(text).not.toContain("unlock the system keyring");
      expect(text).not.toContain("can create a new key");
    });

    it("has the same keys, all filled, in the four languages", () => {
      const reference = flatKeys(en).sort();
      for (const dict of [ptBR, es, zhCN]) {
        expect(flatKeys(dict).sort()).toEqual(reference);
      }
      for (const dict of [en, ptBR, es, zhCN]) {
        expect(dict.steps.device.where.length).toBeGreaterThan(0);
      }
    });
  });
});
