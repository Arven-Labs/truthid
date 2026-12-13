import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { invoke } from "@tauri-apps/api/core";
import { useAccount, useReadContract, useWriteContract } from "wagmi";
import { useWalletModal } from "../../contexts/WalletModalContext";
import { useIdentity } from "../../contexts/IdentityContext";
import { useTxOutcome, type TxOutcome } from "../../hooks/useTxOutcome";
import enDesktop from "../../i18n/locales/en/desktopDevice.json";
import ptDesktop from "../../i18n/locales/pt-BR/desktopDevice.json";
import esDesktop from "../../i18n/locales/es/desktopDevice.json";
import zhDesktop from "../../i18n/locales/zh-CN/desktopDevice.json";
import { DesktopDevice } from "../DesktopDevice";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("wagmi", () => ({
  useAccount: vi.fn(),
  useReadContract: vi.fn(),
  useWriteContract: vi.fn(),
}));

// O estado real do wagmi (revert como `isError`, tx substituída como recibo de outro hash) é provado
// em hooks/__tests__/useTxOutcome.test.ts: aqui o hook é mockado e os testes de recibo provam só que a
// tela reage a cada estado, não que o wagmi o produz.
vi.mock("../../hooks/useTxOutcome", () => ({
  useTxOutcome: vi.fn(),
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));

vi.mock("../../contexts/WalletModalContext", () => ({
  useWalletModal: vi.fn(),
}));

vi.mock("../../contexts/IdentityContext", () => ({
  useIdentity: vi.fn(),
}));

vi.mock("../LocalSignerStatus", () => ({
  LocalSignerStatus: () => null,
}));

// Fragmentos reais (não vazios) — DesktopDevice chama `encodeFunctionData` de verdade (viem não é
// mockado), então o ABI mockado precisa bater com as funções usadas ou a codificação falha.
vi.mock("../../config/contracts", () => ({
  DEVICE_REGISTRY_ADDRESS: "0x0000000000000000000000000000000000000001",
  DEVICE_REGISTRY_ABI: [
    {
      type: "function",
      name: "commitDevice",
      inputs: [{ name: "commitment", type: "bytes32" }],
      outputs: [],
      stateMutability: "nonpayable",
    },
    {
      type: "function",
      name: "registerDevice",
      inputs: [
        { name: "devicePubKey", type: "address" },
        { name: "label", type: "string" },
        { name: "salt", type: "bytes32" },
        { name: "encryptedVaultKey", type: "bytes" },
      ],
      outputs: [],
      stateMutability: "nonpayable",
    },
  ],
  TRUTHID_ACCOUNT_ABI: [
    {
      type: "function",
      name: "execute",
      inputs: [
        { name: "dest", type: "address" },
        { name: "value", type: "uint256" },
        { name: "func", type: "bytes" },
      ],
      outputs: [],
      stateMutability: "nonpayable",
    },
    {
      type: "function",
      name: "executeBatch",
      inputs: [
        { name: "dest", type: "address[]" },
        { name: "value", type: "uint256[]" },
        { name: "func", type: "bytes[]" },
      ],
      outputs: [],
      stateMutability: "nonpayable",
    },
    {
      type: "function",
      name: "addDevice",
      inputs: [{ name: "device", type: "address" }],
      outputs: [],
      stateMutability: "nonpayable",
    },
  ],
}));

const NEW_ADDRESS = "0x1111111111111111111111111111111111111111";

function setupMocks() {
  vi.mocked(useAccount).mockReturnValue({
    isConnected: true,
  } as ReturnType<typeof useAccount>);
  vi.mocked(useReadContract).mockReturnValue({
    data: false,
    refetch: vi.fn(),
  } as unknown as ReturnType<typeof useReadContract>);
  vi.mocked(useWriteContract).mockReturnValue({
    writeContract: vi.fn(),
    data: undefined,
    isPending: false,
    isError: false,
    error: null,
  } as unknown as ReturnType<typeof useWriteContract>);
  vi.mocked(useWalletModal).mockReturnValue({
    openConnectModal: vi.fn(),
  } as unknown as ReturnType<typeof useWalletModal>);
  vi.mocked(useIdentity).mockReturnValue({
    smartAccountAddress: "0x3333333333333333333333333333333333333333",
  } as unknown as ReturnType<typeof useIdentity>);
  vi.mocked(useTxOutcome).mockReturnValue({ status: "idle" });
}

const KEYRING_UNAVAILABLE =
  "keyring unavailable and no fallback file found: the OS keyring did not respond. Unlock it and try again; if this system has no keyring (no Secret Service on Linux), install one";

describe("DesktopDevice with the keyring unavailable", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupMocks();
  });

  it("offers to create the key in a file when the keyring did not respond", async () => {
    vi.mocked(invoke).mockRejectedValue(KEYRING_UNAVAILABLE);
    render(<DesktopDevice onRegistered={vi.fn()} />);

    expect(
      await screen.findByRole("button", { name: "Create key in a file" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Reset device key" }),
    ).not.toBeInTheDocument();
  });

  it("does not offer it for an invalid key or for any other error", async () => {
    const wrong: string[] = [];
    for (const message of [
      "device key must be 32 bytes, got 31",
      "keyring is locked",
      "boom",
      "keyring unavailable",
      "device key reset refused: the OS keyring did not respond, so a valid key may still be stored there. Unlock the keyring and try again",
    ]) {
      vi.mocked(invoke).mockRejectedValue(message);
      const { unmount } = render(<DesktopDevice onRegistered={vi.fn()} />);
      await screen.findByText(new RegExp(message));
      if (screen.queryByRole("button", { name: "Create key in a file" })) {
        wrong.push(message);
      }
      unmount();
    }
    expect(wrong).toEqual([]);
  });

  it("offers Try again, which loads the key again without creating one", async () => {
    let calls = 0;
    vi.mocked(invoke).mockImplementation(async () => {
      calls += 1;
      if (calls === 1) throw KEYRING_UNAVAILABLE;
      return NEW_ADDRESS;
    });
    render(<DesktopDevice onRegistered={vi.fn()} />);

    await userEvent.click(await screen.findByRole("button", { name: "Try again" }));

    expect(await screen.findByText("0x11111111…111111")).toBeInTheDocument();
    const commands = vi.mocked(invoke).mock.calls.map(([c]) => c);
    expect(commands).toEqual(["get_or_create_device_key", "get_or_create_device_key"]);
  });

  it("does not offer Try again for an invalid key", async () => {
    vi.mocked(invoke).mockRejectedValue("device key must be 32 bytes, got 31");
    render(<DesktopDevice onRegistered={vi.fn()} />);

    await screen.findByText(/device key must be 32 bytes, got 31/);
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  });

  it("loads the key again after creating it and shows the new address", async () => {
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === "device_key_create_in_file") return NEW_ADDRESS;
      if (vi.mocked(invoke).mock.calls.some(([c]) => c === "device_key_create_in_file")) {
        return NEW_ADDRESS;
      }
      throw KEYRING_UNAVAILABLE;
    });
    render(<DesktopDevice onRegistered={vi.fn()} />);

    await userEvent.click(
      await screen.findByRole("button", { name: "Create key in a file" }),
    );
    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(screen.getByRole("button", { name: "Create key" }));

    expect(await screen.findByText("0x11111111…111111")).toBeInTheDocument();
    const commands = vi.mocked(invoke).mock.calls.map(([c]) => c);
    expect(commands).toEqual([
      "get_or_create_device_key",
      "device_key_create_in_file",
      "get_or_create_device_key",
    ]);
  });
});

describe("DesktopDevice with an invalid device key", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupMocks();
  });

  it("offers the reset when the device key has the wrong size", async () => {
    vi.mocked(invoke).mockRejectedValue("device key must be 32 bytes, got 31");
    render(<DesktopDevice onRegistered={vi.fn()} />);

    expect(
      await screen.findByRole("button", { name: "Reset device key" }),
    ).toBeInTheDocument();
    expect(screen.getByText(/device key must be 32 bytes, got 31/)).toBeInTheDocument();
  });

  // P123 (11): uma device key que não é hex vem com o texto fixo do Rust e abre o redefinir.
  it("offers the reset when the device key is not valid hex", async () => {
    vi.mocked(invoke).mockRejectedValue("the device key is not valid hex");
    render(<DesktopDevice onRegistered={vi.fn()} />);

    expect(
      await screen.findByRole("button", { name: "Reset device key" }),
    ).toBeInTheDocument();
    expect(screen.getByText(/the device key is not valid hex/)).toBeInTheDocument();
  });

  it("does not offer the reset for any other keyring error", async () => {
    vi.mocked(invoke).mockRejectedValue("keyring is locked");
    render(<DesktopDevice onRegistered={vi.fn()} />);

    expect(await screen.findByText(/keyring is locked/)).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Reset device key" }),
    ).not.toBeInTheDocument();
  });

  it("loads the key again after the reset and shows the new address", async () => {
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === "device_key_reset") return NEW_ADDRESS;
      if (vi.mocked(invoke).mock.calls.some(([c]) => c === "device_key_reset")) {
        return NEW_ADDRESS;
      }
      throw "device key must be 32 bytes, got 31";
    });
    render(<DesktopDevice onRegistered={vi.fn()} />);

    await userEvent.click(
      await screen.findByRole("button", { name: "Reset device key" }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Reset key" }));

    expect(await screen.findByText("0x11111111…111111")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Reset device key" }),
    ).not.toBeInTheDocument();
    const commands = vi.mocked(invoke).mock.calls.map(([c]) => c);
    expect(commands).toEqual([
      "get_or_create_device_key",
      "device_key_reset",
      "get_or_create_device_key",
    ]);
  });
});

// ── Recibos (P120): estado que `useTxOutcome` entrega; os testes o mudam e re-renderizam ──
// Textos em inglês escritos aqui de propósito: são o contrato do que a pessoa lê.
const COMMIT_HASH = `0x${"c1".repeat(32)}` as `0x${string}`;
const COMMIT_HASH_2 = `0x${"c2".repeat(32)}` as `0x${string}`;
const REGISTER_HASH = `0x${"e1".repeat(32)}` as `0x${string}`;

const COMMIT_REVERTED =
  "The first transaction (1/2) was confirmed on the network but reverted: it did not register anything. Your wallet still paid the network fee for it. If you try again and it fails again, possible causes are: the connected wallet is not the owner of your TruthID account, or an insufficient gas limit.";
const commitUnknown = (error: string) =>
  `The first transaction (1/2) was sent, but its result could not be confirmed (${error}). The second transaction was not sent, so this attempt did not register this desktop. You can try again.`;
const REGISTER_REVERTED =
  "The second transaction (2/2) was confirmed on the network but reverted: this desktop was not registered by it. Your wallet still paid the network fee for it. If you try again, both transactions are sent again, with two more network fees, and it may fail again. Some possible causes: this desktop may already be registered or belong to another identity; the limit of 50 devices may have been reached; or the second transaction may have been sent too early, in which case trying again may work. Check the device list first.";

// Trechos que cada idioma precisa ter nos textos de revert (uma causa por trecho).
const COMMIT_REVERTED_PARTS: Record<string, string[]> = {
  en: ["not the owner of your TruthID account", "insufficient gas limit"],
  "pt-BR": ["não é a dona da sua conta TruthID", "limite de gás insuficiente"],
  es: ["no es la propietaria de tu cuenta TruthID", "límite de gas insuficiente"],
  "zh-CN": ["不是你的 TruthID 账户的所有者", "gas 上限不足"],
};
const REGISTER_REVERTED_PARTS: Record<string, string[]> = {
  en: ["two more network fees", "already be registered or belong to another identity", "limit of 50 devices", "sent too early", "trying again may work"],
  "pt-BR": ["mais duas taxas de rede", "já estar registrado ou pertencer a outra identidade", "limite de 50 dispositivos", "cedo demais", "tentar de novo pode funcionar"],
  es: ["dos comisiones de red más", "ya registrado o pertenecer a otra identidad", "límite de 50 dispositivos", "demasiado pronto", "volver a intentarlo puede funcionar"],
  "zh-CN": ["两笔网络手续费", "已经注册，或属于另一个身份", "50 台设备的上限", "发送得太早", "重试可能会成功"],
};
const LOCALES = { en: enDesktop, "pt-BR": ptDesktop, es: esDesktop, "zh-CN": zhDesktop } as const;
const registerUnknown = (error: string) =>
  `The second transaction (2/2) was sent, but its result could not be confirmed (${error}). This desktop may or may not have been registered. Check this transaction in a block explorer before trying again: if this desktop was already registered, trying again will end in a reverted transaction and cost more network fees.`;

let commitHash: `0x${string}` | undefined;
let registerHash: `0x${string}` | undefined;
let receipts: Record<string, TxOutcome>;

// Os dois `useWriteContract()` do DesktopDevice são chamados nesta ordem, a cada render: commit, register.
function setupReceiptMocks() {
  setupMocks();
  commitHash = undefined;
  registerHash = undefined;
  receipts = {};
  const refetch = vi.fn();
  vi.mocked(useReadContract).mockReturnValue({
    data: false,
    refetch,
  } as unknown as ReturnType<typeof useReadContract>);
  vi.mocked(invoke).mockResolvedValue(NEW_ADDRESS);
  // Como o `mutate` do wagmi: um novo envio zera o `data` (hash) SÓ da própria escrita; quem zera
  // a outra é o `reset`.
  const sendCommit = vi.fn((_call: { args: unknown[] }) => {
    commitHash = undefined;
  });
  const sendRegister = vi.fn((_call: { args: unknown[] }) => {
    registerHash = undefined;
  });
  const resetCommit = vi.fn(() => {
    commitHash = undefined;
  });
  const resetRegister = vi.fn(() => {
    registerHash = undefined;
  });
  let calls = 0;
  vi.mocked(useWriteContract).mockImplementation((() => {
    const isCommit = calls++ % 2 === 0;
    return {
      writeContract: isCommit ? sendCommit : sendRegister,
      data: isCommit ? commitHash : registerHash,
      isPending: false,
      isError: false,
      error: null,
      reset: isCommit ? resetCommit : resetRegister,
    };
  }) as unknown as typeof useWriteContract);
  vi.mocked(useTxOutcome).mockImplementation(
    (hash?: string) => (hash && receipts[hash]) || { status: "idle" },
  );
  return { sendCommit, sendRegister, resetCommit, resetRegister, refetch };
}

describe("DesktopDevice transaction receipts", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const REGISTER = "Register this desktop";

  // Clica em "Register this desktop": o commit foi enviado, falta o hash e o recibo.
  async function startRegistering() {
    const { sendCommit, sendRegister, resetCommit, resetRegister, refetch } = setupReceiptMocks();
    const onRegistered = vi.fn();
    const view = render(<DesktopDevice onRegistered={onRegistered} />);
    const redraw = () => view.rerender(<DesktopDevice onRegistered={onRegistered} />);
    await screen.findByText("0x11111111…111111");
    await userEvent.click(screen.getByRole("button", { name: REGISTER }));
    expect(sendCommit).toHaveBeenCalledOnce(); // premissa: o commit foi enviado
    return { sendCommit, sendRegister, resetCommit, resetRegister, refetch, onRegistered, redraw };
  }

  // A carteira devolveu o hash do commit: a tela espera o recibo.
  function commitSent(redraw: () => void, hash = COMMIT_HASH) {
    commitHash = hash;
    receipts[hash] = { status: "pending" };
    redraw();
    // premissa: está esperando a rede (passo 1/2), com o botão travado
    expect(screen.getByRole("button", { name: "Waiting for network (1/2)..." })).toBeDisabled();
  }

  function receive(hash: `0x${string}`, outcome: TxOutcome, redraw: () => void) {
    receipts[hash] = outcome;
    redraw();
  }

  // O reveal só sai 4 s depois do commit confirmado (DesktopDevice.tsx): relógio falso só aqui,
  // depois dos cliques (o `userEvent` trava com o relógio falso).
  function commitConfirmed(
    ctx: { sendRegister: ReturnType<typeof vi.fn>; redraw: () => void },
    hash = COMMIT_HASH,
  ) {
    vi.useFakeTimers();
    receipts[hash] = { status: "success" };
    ctx.redraw();
    act(() => {
      vi.advanceTimersByTime(4000);
    });
    vi.useRealTimers();
  }

  // Commit confirmado, reveal enviado e esperando o recibo (passo 2/2).
  function revealSent(ctx: { sendRegister: ReturnType<typeof vi.fn>; redraw: () => void }) {
    commitConfirmed(ctx);
    expect(ctx.sendRegister).toHaveBeenCalledOnce(); // premissa: o reveal foi enviado
    registerHash = REGISTER_HASH;
    receipts[REGISTER_HASH] = { status: "pending" };
    ctx.redraw();
    expect(screen.getByRole("button", { name: "Waiting for network (2/2)..." })).toBeDisabled();
  }

  describe("revert texts in every language", () => {
    // Trechos que faltam em cada idioma: acumula todos, para o log dizer qual idioma e qual causa.
    function missing(key: "commitReverted" | "registerReverted", parts: Record<string, string[]>) {
      return Object.entries(LOCALES).flatMap(([lang, strings]) =>
        parts[lang].filter((part) => !strings[key].includes(part)).map((part) => `${lang}: ${part}`),
      );
    }

    it("commitReverted names the owner wallet and the insufficient gas limit, in en, pt-BR, es and zh-CN", () => {
      expect(missing("commitReverted", COMMIT_REVERTED_PARTS)).toEqual([]);
    });

    it("registerReverted names the fees and the causes (already registered or other identity, 50-device limit, too early), in en, pt-BR, es and zh-CN", () => {
      expect(missing("registerReverted", REGISTER_REVERTED_PARTS)).toEqual([]);
    });
  });

  describe("commit receipt (step 1/2)", () => {
    it("reverted: says the first transaction reverted and registered nothing", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      receive(COMMIT_HASH, { status: "reverted" }, ctx.redraw);

      expect(screen.getByText(COMMIT_REVERTED)).toBeInTheDocument();
    });

    it("reverted: Register this desktop is enabled again", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      receive(COMMIT_HASH, { status: "reverted" }, ctx.redraw);

      expect(screen.getByRole("button", { name: REGISTER })).toBeEnabled();
    });

    it("reverted: the second transaction is never sent", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      // Relógio falso ANTES do recibo: um efeito de sucesso que agendasse o reveal (4 s) o agendaria aqui.
      vi.useFakeTimers();
      receive(COMMIT_HASH, { status: "reverted" }, ctx.redraw);
      act(() => {
        vi.advanceTimersByTime(10_000);
      });

      expect(ctx.sendRegister).not.toHaveBeenCalled();
    });

    it("unknown: says the result could not be confirmed and shows the error it carries", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      receive(COMMIT_HASH, { status: "unknown", error: "timeout" }, ctx.redraw);

      expect(screen.getByText(commitUnknown("timeout"))).toBeInTheDocument();
    });

    it("unknown: Register this desktop is enabled again", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      receive(COMMIT_HASH, { status: "unknown", error: "timeout" }, ctx.redraw);

      expect(screen.getByRole("button", { name: REGISTER })).toBeEnabled();
    });

    it("unknown: the second transaction is never sent", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      // Relógio falso ANTES do recibo: um efeito de sucesso que agendasse o reveal (4 s) o agendaria aqui.
      vi.useFakeTimers();
      receive(COMMIT_HASH, { status: "unknown", error: "timeout" }, ctx.redraw);
      act(() => {
        vi.advanceTimersByTime(10_000);
      });

      expect(ctx.sendRegister).not.toHaveBeenCalled();
    });

    // Guard de fase do efeito do commit: com a fase `idle` o recibo não grava aviso nem mexe na fase.
    it("unknown, then reverted: the unknown message is not replaced", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      receive(COMMIT_HASH, { status: "unknown", error: "timeout" }, ctx.redraw);
      expect(screen.getByText(commitUnknown("timeout"))).toBeInTheDocument(); // premissa: aviso do unknown
      receive(COMMIT_HASH, { status: "reverted" }, ctx.redraw);

      expect(screen.queryByText(COMMIT_REVERTED)).not.toBeInTheDocument();
    });

    // Limite aceito (decisão do dono): um recibo tardio de sucesso depois de `unknown` não retoma o registro.
    it("unknown, then success of the same hash: the second transaction is still never sent", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      receive(COMMIT_HASH, { status: "unknown", error: "timeout" }, ctx.redraw);
      expect(screen.getByText(commitUnknown("timeout"))).toBeInTheDocument(); // premissa: aviso do unknown
      vi.useFakeTimers();
      receive(COMMIT_HASH, { status: "success" }, ctx.redraw);
      act(() => {
        vi.advanceTimersByTime(10_000);
      });

      expect(ctx.sendRegister).not.toHaveBeenCalled();
    });

    it("unknown, then success of the same hash: the unknown message stays", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      receive(COMMIT_HASH, { status: "unknown", error: "timeout" }, ctx.redraw);
      receive(COMMIT_HASH, { status: "success" }, ctx.redraw);

      expect(screen.getByText(commitUnknown("timeout"))).toBeInTheDocument();
    });

    it("reverted, then Register this desktop: sends a NEW commit with a new salt", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      receive(COMMIT_HASH, { status: "reverted" }, ctx.redraw);
      await userEvent.click(screen.getByRole("button", { name: REGISTER }));

      expect(ctx.sendCommit).toHaveBeenCalledTimes(2);
      const [first, second] = ctx.sendCommit.mock.calls.map(([call]) => call.args[2]);
      expect(second).not.toBe(first);
    });

    it("reverted, then Register this desktop: the message goes away", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      receive(COMMIT_HASH, { status: "reverted" }, ctx.redraw);
      expect(screen.getByText(COMMIT_REVERTED)).toBeInTheDocument(); // premissa: o aviso estava na tela
      await userEvent.click(screen.getByRole("button", { name: REGISTER }));

      expect(screen.queryByText(COMMIT_REVERTED)).not.toBeInTheDocument();
    });

    it("reverted, Register this desktop, reverted again: shows the message again", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      receive(COMMIT_HASH, { status: "reverted" }, ctx.redraw);
      await userEvent.click(screen.getByRole("button", { name: REGISTER }));
      commitSent(ctx.redraw, COMMIT_HASH_2);
      expect(screen.queryByText(COMMIT_REVERTED)).not.toBeInTheDocument(); // premissa: saiu do aviso
      receive(COMMIT_HASH_2, { status: "reverted" }, ctx.redraw);

      expect(screen.getByText(COMMIT_REVERTED)).toBeInTheDocument();
    });

    it("reverted, Register this desktop, confirmed: sends the second transaction", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      receive(COMMIT_HASH, { status: "reverted" }, ctx.redraw);
      await userEvent.click(screen.getByRole("button", { name: REGISTER }));
      commitSent(ctx.redraw, COMMIT_HASH_2);
      commitConfirmed(ctx, COMMIT_HASH_2);

      expect(ctx.sendRegister).toHaveBeenCalledOnce();
    });

    it("success: sends the second transaction through the smart account's executeBatch", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      commitConfirmed(ctx);

      expect(ctx.sendRegister).toHaveBeenCalledOnce();
      expect(ctx.sendRegister).toHaveBeenCalledWith(
        expect.objectContaining({
          address: "0x3333333333333333333333333333333333333333",
          functionName: "executeBatch",
        }),
      );
    });
  });

  describe("register receipt (step 2/2)", () => {
    it("reverted: says the second transaction reverted and this desktop was not registered by it", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "reverted" }, ctx.redraw);

      expect(screen.getByText(REGISTER_REVERTED)).toBeInTheDocument();
    });

    it("reverted: Register this desktop is enabled again", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "reverted" }, ctx.redraw);

      expect(screen.getByRole("button", { name: REGISTER })).toBeEnabled();
    });

    it("reverted: does not report this desktop as registered", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      revealSent(ctx);
      vi.useFakeTimers();
      receive(REGISTER_HASH, { status: "reverted" }, ctx.redraw);
      act(() => {
        vi.advanceTimersByTime(10_000);
      });

      expect(ctx.onRegistered).not.toHaveBeenCalled();
    });

    it("reverted, then Register this desktop: sends a NEW commit (both transactions are repeated)", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "reverted" }, ctx.redraw);
      await userEvent.click(screen.getByRole("button", { name: REGISTER }));

      expect(ctx.sendCommit).toHaveBeenCalledTimes(2);
    });

    it("unknown: says the result could not be confirmed and shows the error it carries", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "unknown", error: "replaced" }, ctx.redraw);

      expect(screen.getByText(registerUnknown("replaced"))).toBeInTheDocument();
    });

    it("unknown: shows the transaction hash to look up in a block explorer", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "unknown", error: "replaced" }, ctx.redraw);

      expect(screen.getByText(REGISTER_HASH)).toBeInTheDocument();
    });

    it("unknown: Register this desktop is enabled again", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "unknown", error: "replaced" }, ctx.redraw);

      expect(screen.getByRole("button", { name: REGISTER })).toBeEnabled();
    });

    it("unknown: does not report this desktop as registered", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      revealSent(ctx);
      vi.useFakeTimers();
      receive(REGISTER_HASH, { status: "unknown", error: "replaced" }, ctx.redraw);
      act(() => {
        vi.advanceTimersByTime(10_000);
      });

      expect(ctx.onRegistered).not.toHaveBeenCalled();
    });

    // Guard de fase do efeito do reveal: com a fase `idle` o recibo não grava aviso nem mexe na fase.
    it("unknown, then reverted: the unknown message is not replaced", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "unknown", error: "replaced" }, ctx.redraw);
      expect(screen.getByText(registerUnknown("replaced"))).toBeInTheDocument(); // premissa: aviso do unknown
      receive(REGISTER_HASH, { status: "reverted" }, ctx.redraw);

      expect(screen.queryByText(REGISTER_REVERTED)).not.toBeInTheDocument();
    });

    // Limite aceito (decisão do dono): um recibo tardio de sucesso depois de `unknown` NÃO conclui o
    // registro e o aviso continua. O mock não modela o que refaria a query do recibo no wagmi.
    it("unknown, then success of the same hash: does not report this desktop as registered", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "unknown", error: "replaced" }, ctx.redraw);
      expect(screen.getByText(registerUnknown("replaced"))).toBeInTheDocument(); // premissa: aviso do unknown
      vi.useFakeTimers();
      receive(REGISTER_HASH, { status: "success" }, ctx.redraw);
      act(() => {
        vi.advanceTimersByTime(10_000);
      });

      expect(ctx.onRegistered).not.toHaveBeenCalled();
    });

    it("unknown, then success of the same hash: the unknown message stays", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "unknown", error: "replaced" }, ctx.redraw);
      receive(REGISTER_HASH, { status: "success" }, ctx.redraw);

      expect(screen.getByText(registerUnknown("replaced"))).toBeInTheDocument();
    });

    // Repetir limpa as duas escritas (como o PairDevice): o hash antigo do reveal some na hora.
    it("repeating after a reverted reveal: resets the commit write", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "reverted" }, ctx.redraw);
      expect(ctx.resetCommit).toHaveBeenCalledTimes(1); // premissa: só o 1º envio zerou até aqui
      await userEvent.click(screen.getByRole("button", { name: REGISTER }));

      expect(ctx.resetCommit).toHaveBeenCalledTimes(2);
    });

    it("repeating after a reverted reveal: resets the reveal write", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "reverted" }, ctx.redraw);
      expect(ctx.resetRegister).toHaveBeenCalledTimes(1); // premissa: só o 1º envio zerou até aqui
      await userEvent.click(screen.getByRole("button", { name: REGISTER }));

      expect(ctx.resetRegister).toHaveBeenCalledTimes(2);
    });

    // A ordem importa: no wagmi real um `reset()` depois do `writeContract()` zeraria o estado do envio novo.
    it("repeating after a reverted reveal: resets the commit write BEFORE sending the new commit", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "reverted" }, ctx.redraw);
      await userEvent.click(screen.getByRole("button", { name: REGISTER }));
      // premissa: o clique de repetir chamou o reset e o envio (2ª chamada de cada um)
      expect(ctx.resetCommit.mock.invocationCallOrder).toHaveLength(2);
      expect(ctx.sendCommit.mock.invocationCallOrder).toHaveLength(2);

      expect(ctx.resetCommit.mock.invocationCallOrder[1]).toBeLessThan(
        ctx.sendCommit.mock.invocationCallOrder[1],
      );
    });

    it("repeating after a reverted reveal: resets the reveal write BEFORE sending the new commit", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "reverted" }, ctx.redraw);
      await userEvent.click(screen.getByRole("button", { name: REGISTER }));
      // premissa: o clique de repetir chamou o reset e o envio (2ª chamada de cada um)
      expect(ctx.resetRegister.mock.invocationCallOrder).toHaveLength(2);
      expect(ctx.sendCommit.mock.invocationCallOrder).toHaveLength(2);

      expect(ctx.resetRegister.mock.invocationCallOrder[1]).toBeLessThan(
        ctx.sendCommit.mock.invocationCallOrder[1],
      );
    });

    it("repeating after a reverted reveal: stops reading the old reveal receipt", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "reverted" }, ctx.redraw);
      const read = () => vi.mocked(useTxOutcome).mock.calls.map(([hash]) => hash);
      expect(read()).toContain(REGISTER_HASH); // premissa: o hash antigo estava sendo lido
      const before = read().length;
      await userEvent.click(screen.getByRole("button", { name: REGISTER }));

      expect(read().slice(before)).not.toContain(REGISTER_HASH);
    });

    it("repeating after an unknown reveal: stops reading the old reveal receipt", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "unknown", error: "replaced" }, ctx.redraw);
      const read = () => vi.mocked(useTxOutcome).mock.calls.map(([hash]) => hash);
      expect(read()).toContain(REGISTER_HASH); // premissa: o hash antigo estava sendo lido
      const before = read().length;
      await userEvent.click(screen.getByRole("button", { name: REGISTER }));

      expect(read().slice(before)).not.toContain(REGISTER_HASH);
    });

    it("success: reports this desktop as registered after the refetch delay, once", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      revealSent(ctx);
      vi.useFakeTimers();
      receive(REGISTER_HASH, { status: "success" }, ctx.redraw);
      act(() => {
        vi.advanceTimersByTime(3000);
      });

      expect(ctx.onRegistered).toHaveBeenCalledOnce();
    });

    it("success: reads the registration from the chain again", async () => {
      const ctx = await startRegistering();
      commitSent(ctx.redraw);
      revealSent(ctx);
      vi.useFakeTimers();
      receive(REGISTER_HASH, { status: "success" }, ctx.redraw);
      act(() => {
        vi.advanceTimersByTime(3000);
      });

      expect(ctx.refetch).toHaveBeenCalledOnce();
    });
  });
});
