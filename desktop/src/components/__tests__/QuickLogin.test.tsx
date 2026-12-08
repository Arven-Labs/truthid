import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { keccak256, toHex } from "viem";
import { QuickLogin } from "../QuickLogin";
import en from "../../i18n/locales/en/quickLogin.json";
import ptBR from "../../i18n/locales/pt-BR/quickLogin.json";
import es from "../../i18n/locales/es/quickLogin.json";
import zhCN from "../../i18n/locales/zh-CN/quickLogin.json";

vi.mock("wagmi", () => ({
  useWriteContract: vi.fn(),
}));

// O estado real do wagmi (revert chega como `isError`, tx substituída como recibo de outro hash)
// é provado em hooks/__tests__/useTxOutcome.test.ts: aqui o hook é mockado e estes testes provam só
// que a tela reage a cada estado, não que o wagmi o produz.
vi.mock("../../hooks/useTxOutcome", () => ({
  useTxOutcome: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("../../config/contracts", () => ({
  SESSION_REGISTRY_ADDRESS: "0x0000000000000000000000000000000000000002",
  SESSION_REGISTRY_ABI: [],
  SESSION_DOMAIN_SEPARATION_ENABLED: true,
}));

vi.mock("../../utils/buildSessionDomainHash", () => ({
  buildSessionDomainHash: vi.fn(() => "0xdomain"),
}));

import { invoke } from "@tauri-apps/api/core";
import { useWriteContract } from "wagmi";
import { useTxOutcome, type TxOutcome } from "../../hooks/useTxOutcome";

const TX_HASH = `0x${"ab".repeat(32)}` as const;
const NONCE = "nonce-xyz";
const SESSION_HASH = keccak256(toHex(NONCE));
const DEVICE_ADDRESS = "0x00000000000000000000000000000000000000d3";
const IDENTITY_ID = "7";

// Estado que o wagmi/`useTxOutcome` entregam; os testes o mudam e re-renderizam.
let writeData: `0x${string}` | undefined;
let outcome: TxOutcome;
const writeContract = vi.fn();
const resetWrite = vi.fn();
const fetchMock = vi.fn();

function jsonResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body };
}

function setupMocks() {
  writeData = undefined;
  outcome = { status: "idle" };

  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockImplementation(async (url: string) =>
    url.endsWith("/auth/challenge")
      ? jsonResponse({
          challenge: { type: "login", nonce: NONCE, issuedAt: 1, origin: "http://localhost:3000" },
        })
      : jsonResponse({ token: "tok123456789", identityId: IDENTITY_ID }),
  );
  vi.mocked(invoke).mockImplementation((async (cmd: string) => {
    if (cmd === "get_or_create_device_key") return DEVICE_ADDRESS;
    if (cmd === "sign_challenge") return "sig";
    if (cmd === "sign_session_hash") return ["0xr", "0xs", 27];
    throw new Error(`invoke inesperado: ${cmd}`);
  }) as unknown as typeof invoke);
  vi.mocked(useWriteContract).mockImplementation(
    () =>
      ({
        writeContract,
        data: writeData,
        isPending: false,
        error: null,
        reset: resetWrite,
      }) as unknown as ReturnType<typeof useWriteContract>,
  );
  vi.mocked(useTxOutcome).mockImplementation((hash) => (hash ? outcome : { status: "idle" }));
}

function deliver(view: ReturnType<typeof render>, next: TxOutcome) {
  writeData = TX_HASH;
  outcome = next;
  view.rerender(<QuickLogin />);
}

const registerButton = () => screen.getByRole("button", { name: en.registerSessionOnChain });
const unknownText = () => en.sessionUnknown.replace("{{error}}", "timeout").replace("{{hash}}", TX_HASH);

// Autentica no servidor e registra a sessão: a carteira já recebeu o `writeContract`.
async function registerSession() {
  setupMocks();
  const view = render(<QuickLogin />);
  await userEvent.click(screen.getByRole("button", { name: en.authenticate }));
  await userEvent.click(await screen.findByRole("button", { name: en.registerSessionOnChain }));
  await waitFor(() => expect(writeContract).toHaveBeenCalledTimes(1)); // premissa: o envio chegou à carteira
  return view;
}

describe("QuickLogin: registro da sessão on-chain (P120)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("envia createSession com o hash do nonce, a identidade e o device do login", async () => {
    await registerSession();

    expect(writeContract).toHaveBeenCalledWith(
      expect.objectContaining({
        functionName: "createSession",
        args: [SESSION_HASH, 7n, DEVICE_ADDRESS, "0xr", "0xs", 27],
      }),
    );
  });

  it("recibo pending: o botão segue desabilitado (controle)", async () => {
    const view = await registerSession();

    deliver(view, { status: "pending" });

    expect(screen.getByRole("button", { name: en.confirmInWallet })).toBeDisabled();
  });

  it("recibo success: o botão vira 'sessão registrada' e fica desabilitado (caracterização)", async () => {
    const view = await registerSession();
    expect(screen.queryByRole("button", { name: en.sessionRegistered })).not.toBeInTheDocument(); // premissa

    deliver(view, { status: "success" });

    expect(screen.getByRole("button", { name: en.sessionRegistered })).toBeDisabled();
  });

  it("recibo reverted: diz que esta tentativa não registrou a sessão", async () => {
    const view = await registerSession();
    expect(screen.queryByText(en.sessionReverted)).not.toBeInTheDocument(); // premissa

    deliver(view, { status: "reverted" });

    expect(screen.getByText(en.sessionReverted)).toBeInTheDocument();
  });

  it("recibo unknown: mostra o aviso com o erro e o hash da transação", async () => {
    const view = await registerSession();

    deliver(view, { status: "unknown", error: "timeout" });

    expect(screen.getByText(unknownText())).toBeInTheDocument();
  });

  it.each([
    ["reverted", { status: "reverted" } as TxOutcome, () => en.sessionReverted],
    ["unknown", { status: "unknown", error: "timeout" } as TxOutcome, () => unknownText()],
  ])("recibo %s: o botão volta a 'registrar sessão' e fica habilitado", async (_nome, next, aviso) => {
    const view = await registerSession();
    expect(screen.getByRole("button", { name: en.confirmInWallet })).toBeDisabled(); // premissa: preso até o recibo

    deliver(view, next);

    expect(screen.getByText(aviso())).toBeInTheDocument(); // premissa: o recibo chegou à tela
    expect(registerButton()).toBeEnabled();
  });

  it("reverted, nova tentativa: envia o mesmo createSession de novo e o aviso some", async () => {
    const view = await registerSession();
    const firstSend = writeContract.mock.calls[0][0];
    deliver(view, { status: "reverted" });
    expect(screen.getByText(en.sessionReverted)).toBeInTheDocument(); // premissa

    await userEvent.click(registerButton());
    await waitFor(() => expect(writeContract).toHaveBeenCalledTimes(2));

    expect(writeContract.mock.calls[1][0]).toEqual(firstSend);
    expect(screen.queryByText(en.sessionReverted)).not.toBeInTheDocument();
  });

  it("unknown e depois success do mesmo hash: o aviso some e o botão vira 'sessão registrada'", async () => {
    const view = await registerSession();
    deliver(view, { status: "unknown", error: "timeout" });
    expect(screen.getByText(unknownText())).toBeInTheDocument(); // premissa

    deliver(view, { status: "success" });

    expect(screen.queryByText(unknownText())).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: en.sessionRegistered })).toBeDisabled();
  });
});

// Lê o texto direto do JSON, sem wagmi nem componente: prova o que a pessoa lê, não que o wagmi
// produz o estado (mock, não prova o produto). Causas de `createSession`: SessionRegistry.sol:98
// (`SessionAlreadyExists`), :107 e :110 (`InvalidSessionSignature`), :116 (`getDevice`, que reverte com
// `DeviceNotFound` em DeviceRegistry.sol:388-390), :117 (`DeviceNotOwnedByIdentity`: identidade diferente
// ou device revogado) e :123-124 (`MaxSessionsExceeded`). Registrar de novo com o mesmo login repete o
// hash (QuickLogin.tsx, `handleCreateSession`: `keccak256(toHex(loginResult.nonce))`).
describe("QuickLogin: texto do revert (P120)", () => {
  type Trechos = { texto: string; causas: string[]; mesmoLogin: string[]; fechamento: string; minerada: [string, string] };
  const idiomas: Record<string, Trechos> = {
    en: {
      texto: en.sessionReverted,
      causas: [
        "the session already being registered",
        "the device not being registered",
        "the device being revoked or belonging to another identity",
        "this identity having reached its session limit",
        "an invalid signature",
      ],
      mesmoLogin: [
        "Registering again with the same login sends the same session and should revert the same way.",
        "A new login usually brings a new nonce.",
      ],
      fechamento: "Check these causes before trying again.",
      minerada: [en.sessionUnknown, "the transaction may still be mined later"],
    },
    "pt-BR": {
      texto: ptBR.sessionReverted,
      causas: [
        "a sessão já estar registrada",
        "o dispositivo não estar registrado",
        "o dispositivo estar revogado ou pertencer a outra identidade",
        "esta identidade ter atingido o limite de sessões",
        "a assinatura ser inválida",
      ],
      mesmoLogin: [
        "Registrar de novo com o mesmo login envia a mesma sessão e deve reverter do mesmo modo.",
        "Um novo login normalmente traz um nonce novo.",
      ],
      fechamento: "Confira essas causas antes de tentar de novo.",
      minerada: [ptBR.sessionUnknown, "a transação ainda pode ser minerada depois"],
    },
    es: {
      texto: es.sessionReverted,
      causas: [
        "que la sesión ya estuviera registrada",
        "que el dispositivo no esté registrado",
        "que el dispositivo esté revocado o pertenezca a otra identidad",
        "que esta identidad haya alcanzado su límite de sesiones",
        "que la firma sea inválida",
      ],
      mesmoLogin: [
        "Registrar de nuevo con el mismo login envía la misma sesión y debería revertir del mismo modo.",
        "Un nuevo login normalmente trae un nonce nuevo.",
      ],
      fechamento: "Revisa estas causas antes de intentarlo de nuevo.",
      minerada: [es.sessionUnknown, "la transacción aún puede ser minada más tarde"],
    },
    "zh-CN": {
      texto: zhCN.sessionReverted,
      causas: [
        "该会话已经注册",
        "该设备未注册",
        "该设备已被撤销或属于另一个身份",
        "此身份已达到会话数量上限",
        "签名无效",
      ],
      mesmoLogin: ["使用同一次登录再次注册会发送同一个会话，并且应会以同样方式回滚。", "新的登录通常会带来新的 nonce。"],
      fechamento: "重试前请先排查这些原因。",
      minerada: [zhCN.sessionUnknown, "该交易之后仍可能被打包"],
    },
  };

  // Acumula os casos que falham, com o idioma e o trecho, em vez de parar no primeiro.
  const faltando = (trechosDe: (t: Trechos) => [string, string][]) =>
    Object.entries(idiomas).flatMap(([lang, t]) =>
      trechosDe(t).filter(([texto, trecho]) => !texto.includes(trecho)).map(([, trecho]) => `${lang}: ${trecho}`),
    );

  it("cada idioma cita cada causa do revert", () => {
    expect(faltando((t) => t.causas.map((c) => [t.texto, c]))).toEqual([]);
  });

  it("cada idioma diz que o mesmo login repete a mesma sessão e que um novo login normalmente traz outro nonce", () => {
    expect(faltando((t) => t.mesmoLogin.map((f) => [t.texto, f]))).toEqual([]);
  });

  it("cada idioma fecha o revert mandando conferir as causas antes de tentar de novo", () => {
    expect(faltando((t) => [[t.texto, t.fechamento]])).toEqual([]);
  });

  it("cada idioma diz do resultado desconhecido só o que a cadeia pode fazer, não a tela", () => {
    expect(faltando((t) => [t.minerada])).toEqual([]);
  });
});
