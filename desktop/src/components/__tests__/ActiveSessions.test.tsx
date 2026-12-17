import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { encodeFunctionData } from "viem";
import { ActiveSessions } from "../ActiveSessions";
import en from "../../i18n/locales/en/activeSessions.json";
import ptBR from "../../i18n/locales/pt-BR/activeSessions.json";
import es from "../../i18n/locales/es/activeSessions.json";
import zhCN from "../../i18n/locales/zh-CN/activeSessions.json";

vi.mock("wagmi", () => ({
  useAccount: vi.fn(),
  useReadContract: vi.fn(),
  useReadContracts: vi.fn(),
  useWriteContract: vi.fn(),
}));

// O estado real do wagmi (revert chega como `isError`, tx substituída como recibo de outro hash)
// é provado em hooks/__tests__/useTxOutcome.test.ts: aqui o hook é mockado e estes testes provam só
// que a tela reage a cada estado, não que o wagmi o produz.
vi.mock("../../hooks/useTxOutcome", () => ({
  useTxOutcome: vi.fn(),
}));

vi.mock("../../contexts/WalletModalContext", () => ({
  useWalletModal: vi.fn(),
}));

vi.mock("../../contexts/IdentityContext", () => ({
  useIdentity: vi.fn(),
}));

vi.mock("../../config/contracts", () => ({
  DEVICE_REGISTRY_ADDRESS: "0x0000000000000000000000000000000000000001",
  DEVICE_REGISTRY_ABI: [],
  SESSION_REGISTRY_ADDRESS: "0x0000000000000000000000000000000000000002",
  SESSION_REGISTRY_ABI: [
    {
      type: "function",
      name: "revokeSession",
      inputs: [{ name: "hash", type: "bytes32" }],
      outputs: [],
      stateMutability: "nonpayable",
    },
    {
      type: "function",
      name: "revokeAllSessions",
      inputs: [],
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
  ],
}));

import {
  useAccount,
  useReadContract,
  useReadContracts,
  useWriteContract,
} from "wagmi";
import { useTxOutcome, type TxOutcome } from "../../hooks/useTxOutcome";
import { useWalletModal } from "../../contexts/WalletModalContext";
import { useIdentity } from "../../contexts/IdentityContext";
import {
  SESSION_REGISTRY_ABI,
  SESSION_REGISTRY_ADDRESS,
  TRUTHID_ACCOUNT_ABI,
} from "../../config/contracts";

const HASH_A = `0x${"a1".repeat(32)}` as const;
const HASH_B = `0x${"b2".repeat(32)}` as const;
const TX_ONE = `0x${"01".repeat(32)}` as const;
const TX_ALL = `0x${"02".repeat(32)}` as const;
const DEVICE_A = "0x00000000000000000000000000000000000000a1";
const DEVICE_B = "0x00000000000000000000000000000000000000b2";
const SMART_ACCOUNT = "0x3333333333333333333333333333333333333333" as const;

const callDataRevokeOne = (hash: `0x${string}`) =>
  encodeFunctionData({ abi: SESSION_REGISTRY_ABI, functionName: "revokeSession", args: [hash] });
const callDataRevokeAll = () =>
  encodeFunctionData({ abi: SESSION_REGISTRY_ABI, functionName: "revokeAllSessions", args: [] });
const expectedExecute = (callData: `0x${string}`) => ({
  address: SMART_ACCOUNT,
  abi: TRUTHID_ACCOUNT_ABI,
  functionName: "execute",
  args: [SESSION_REGISTRY_ADDRESS, 0n, callData],
});

// O resultado de cada hash é lido a cada render; o teste o troca e re-renderiza.
let receipts: Record<string, TxOutcome> = {};
// `data` de cada `useWriteContract` (o do "revogar uma" e o do "revogar todas"); undefined = sem envio.
let revokeOneTx: string | undefined;
let revokeAllTx: string | undefined;
// O componente chama `useWriteContract` duas vezes por render, sempre na mesma ordem.
let writeCalls = 0;
const sendRevokeOne = vi.fn();
const sendRevokeAll = vi.fn();
const refetchHashes = vi.fn();
const refetchSessions = vi.fn();

function outcomeOf(hash: string | undefined): TxOutcome {
  if (!hash) return { status: "idle" };
  return receipts[hash] ?? { status: "pending" };
}

function setupMocks() {
  receipts = {};
  revokeOneTx = undefined;
  revokeAllTx = undefined;
  writeCalls = 0;

  vi.mocked(useAccount).mockReturnValue({ isConnected: true } as ReturnType<typeof useAccount>);
  vi.mocked(useWalletModal).mockReturnValue({ openConnectModal: vi.fn() });
  vi.mocked(useIdentity).mockReturnValue({
    username: "testuser",
    identityId: 1n,
    smartAccountAddress: SMART_ACCOUNT,
  });

  vi.mocked(useReadContract).mockReturnValue({
    data: [HASH_A, HASH_B],
    refetch: refetchHashes,
  } as unknown as ReturnType<typeof useReadContract>);

  // Referências estáveis: o componente zera `revokeAllDone` quando `sessionResults` muda de referência.
  const sessionResults = [DEVICE_A, DEVICE_B].map((devicePubKey) => ({
    result: { identityId: 1n, devicePubKey, createdAt: 1_700_000_000n, revoked: false, exists: true },
  }));
  const deviceResults = [{ result: { label: "Laptop" } }, { result: { label: "Phone" } }];
  vi.mocked(useReadContracts).mockImplementation(((args: {
    contracts: { functionName: string }[];
  }) =>
    args.contracts[0]?.functionName === "getSession"
      ? { data: sessionResults, refetch: refetchSessions }
      : { data: deviceResults }) as unknown as typeof useReadContracts);

  vi.mocked(useWriteContract).mockImplementation((() => {
    const isRevokeOne = writeCalls++ % 2 === 0;
    return isRevokeOne
      ? { writeContract: sendRevokeOne, data: revokeOneTx, isPending: false }
      : { writeContract: sendRevokeAll, data: revokeAllTx, isPending: false };
  }) as unknown as typeof useWriteContract);

  vi.mocked(useTxOutcome).mockImplementation((hash) => outcomeOf(hash));
}

function renderSessions() {
  return render(<ActiveSessions />);
}

function deliverOne(view: ReturnType<typeof renderSessions>, outcome: TxOutcome) {
  revokeOneTx = TX_ONE;
  receipts[TX_ONE] = outcome;
  view.rerender(<ActiveSessions />);
}

function deliverAll(view: ReturnType<typeof renderSessions>, outcome: TxOutcome) {
  revokeAllTx = TX_ALL;
  receipts[TX_ALL] = outcome;
  view.rerender(<ActiveSessions />);
}

const revokeButtons = () => screen.getAllByRole("button", { name: en.actions.revoke });
const REVOKE_ALL = en.actions.revokeAll.replace("{{count}}", "2");
const revokeAllButton = () => screen.getByRole("button", { name: REVOKE_ALL });
const oneUnknownText = () => en.revokeUnknown.replace("{{error}}", "timeout");

// Revoga a 2ª sessão (não a 1ª, que é a que a fixture põe primeiro): a carteira já recebeu o envio.
async function revokeSecondSession() {
  setupMocks();
  const view = renderSessions();
  await userEvent.click(revokeButtons()[1]);
  expect(sendRevokeOne).toHaveBeenCalledTimes(1); // premissa: a revogação foi enviada à carteira
  return view;
}

describe("ActiveSessions: revogar uma sessão (P120)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("envia revokeSession encapsulado em execute na smart account (controller), com valor 0", async () => {
    await revokeSecondSession();

    expect(sendRevokeOne).toHaveBeenCalledWith(expectedExecute(callDataRevokeOne(HASH_B)));
  });

  it("recibo pending: o botão da sessão mostra 'aguardando a rede' e fica desabilitado (controle)", async () => {
    const view = await revokeSecondSession();

    deliverOne(view, { status: "pending" });

    expect(screen.getByRole("button", { name: en.actions.waitingForNetwork })).toBeDisabled();
  });

  it("recibo success: relê os hashes e as sessões, uma vez cada", async () => {
    const view = await revokeSecondSession();
    expect(refetchSessions).not.toHaveBeenCalled(); // premissa

    deliverOne(view, { status: "success" });

    expect(refetchHashes).toHaveBeenCalledTimes(1);
    expect(refetchSessions).toHaveBeenCalledTimes(1);
  });

  it("recibo reverted: diz que esta tentativa não revogou nada", async () => {
    const view = await revokeSecondSession();
    expect(screen.queryByText(en.revokeOneReverted)).not.toBeInTheDocument(); // premissa

    deliverOne(view, { status: "reverted" });

    expect(screen.getByText(en.revokeOneReverted)).toBeInTheDocument();
  });

  it("recibo reverted: relê os hashes e as sessões, uma vez cada", async () => {
    const view = await revokeSecondSession();

    deliverOne(view, { status: "reverted" });

    expect(refetchHashes).toHaveBeenCalledTimes(1);
    expect(refetchSessions).toHaveBeenCalledTimes(1);
  });

  it("recibo reverted: outro render com o mesmo recibo não relê de novo", async () => {
    const view = await revokeSecondSession();
    deliverOne(view, { status: "reverted" });
    expect(refetchSessions).toHaveBeenCalledTimes(1); // premissa: a 1ª leitura aconteceu

    view.rerender(<ActiveSessions />);
    view.rerender(<ActiveSessions />);

    expect(refetchHashes).toHaveBeenCalledTimes(1);
    expect(refetchSessions).toHaveBeenCalledTimes(1);
  });

  it("reverted na 2ª sessão, nova tentativa na 1ª: envia a revogação da 1ª e o aviso some quando o hash zera", async () => {
    const view = await revokeSecondSession();
    deliverOne(view, { status: "reverted" });
    expect(screen.getByText(en.revokeOneReverted)).toBeInTheDocument(); // premissa
    expect(revokeButtons()[0]).toBeEnabled();
    expect(revokeButtons()[1]).toBeEnabled();

    await userEvent.click(revokeButtons()[0]);
    revokeOneTx = undefined; // como o `mutate` do wagmi: zera `data` ao enviar de novo
    view.rerender(<ActiveSessions />);

    expect(sendRevokeOne).toHaveBeenCalledTimes(2);
    expect(sendRevokeOne).toHaveBeenLastCalledWith(expectedExecute(callDataRevokeOne(HASH_A)));
    expect(screen.queryByText(en.revokeOneReverted)).not.toBeInTheDocument();
  });

  it("recibo unknown: mostra o aviso com o erro", async () => {
    const view = await revokeSecondSession();

    deliverOne(view, { status: "unknown", error: "timeout" });

    expect(screen.getByText(oneUnknownText())).toBeInTheDocument();
  });

  it("recibo unknown: mostra o hash da transação", async () => {
    const view = await revokeSecondSession();

    deliverOne(view, { status: "unknown", error: "timeout" });

    expect(screen.getByText(TX_ONE)).toBeInTheDocument();
  });

  it("recibo unknown: relê os hashes e as sessões e deixa os botões Revoke habilitados", async () => {
    const view = await revokeSecondSession();

    deliverOne(view, { status: "unknown", error: "timeout" });

    expect(refetchHashes).toHaveBeenCalledTimes(1);
    expect(refetchSessions).toHaveBeenCalledTimes(1);
    expect(revokeButtons()[0]).toBeEnabled();
    expect(revokeButtons()[1]).toBeEnabled();
  });

  it("unknown e depois success do mesmo hash: o aviso some e as sessões são relidas de novo", async () => {
    const view = await revokeSecondSession();
    deliverOne(view, { status: "unknown", error: "timeout" });
    expect(screen.getByText(oneUnknownText())).toBeInTheDocument(); // premissa

    deliverOne(view, { status: "success" });

    expect(screen.queryByText(oneUnknownText())).not.toBeInTheDocument();
    expect(refetchSessions).toHaveBeenCalledTimes(2);
  });
});

describe("ActiveSessions: revogar todas as sessões (P120)", () => {
  const allUnknownText = () => en.revokeUnknown.replace("{{error}}", "timeout");

  beforeEach(() => {
    vi.clearAllMocks();
  });

  async function revokeAll() {
    setupMocks();
    const view = renderSessions();
    await userEvent.click(revokeAllButton());
    expect(sendRevokeAll).toHaveBeenCalledTimes(1); // premissa: a revogação foi enviada à carteira
    return view;
  }

  it("envia revokeAllSessions encapsulado em execute na smart account (controller), com valor 0", async () => {
    await revokeAll();

    expect(sendRevokeAll).toHaveBeenCalledWith(expectedExecute(callDataRevokeAll()));
  });

  it("recibo pending: o botão mostra 'aguardando a rede' e fica desabilitado (controle)", async () => {
    const view = await revokeAll();

    deliverAll(view, { status: "pending" });

    expect(screen.getByRole("button", { name: en.actions.waitingForNetwork })).toBeDisabled();
  });

  it("recibo success: relê os hashes e as sessões, uma vez cada (reforço da W4: caracterização)", async () => {
    const view = await revokeAll();
    expect(refetchHashes).not.toHaveBeenCalled(); // premissa
    expect(refetchSessions).not.toHaveBeenCalled(); // premissa

    deliverAll(view, { status: "success" });

    expect(refetchHashes).toHaveBeenCalledTimes(1);
    expect(refetchSessions).toHaveBeenCalledTimes(1);
  });

  it("recibo success: as duas sessões passam a Revoked (caracterização)", async () => {
    const view = await revokeAll();
    expect(screen.queryAllByText(en.status.revoked)).toHaveLength(0); // premissa

    deliverAll(view, { status: "success" });

    expect(screen.getAllByText(en.status.revoked)).toHaveLength(2);
  });

  it("recibo reverted: diz que esta tentativa não revogou nada", async () => {
    const view = await revokeAll();
    expect(screen.queryByText(en.revokeAllReverted)).not.toBeInTheDocument(); // premissa

    deliverAll(view, { status: "reverted" });

    expect(screen.getByText(en.revokeAllReverted)).toBeInTheDocument();
  });

  it("recibo reverted: relê os hashes e as sessões, uma vez cada", async () => {
    const view = await revokeAll();

    deliverAll(view, { status: "reverted" });

    expect(refetchHashes).toHaveBeenCalledTimes(1);
    expect(refetchSessions).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["reverted", { status: "reverted" } as TxOutcome, () => en.revokeAllReverted],
    ["unknown", { status: "unknown", error: "timeout" } as TxOutcome, () => allUnknownText()],
  ])("recibo %s: nenhuma sessão é marcada Revoked e 'Revoke all' segue habilitado", async (_nome, outcome, aviso) => {
    const view = await revokeAll();

    deliverAll(view, outcome);

    expect(screen.getByText(aviso())).toBeInTheDocument(); // premissa: o recibo chegou à tela
    expect(screen.queryAllByText(en.status.revoked)).toHaveLength(0);
    expect(revokeAllButton()).toBeEnabled();
  });

  it("reverted, nova tentativa: envia revokeAllSessions de novo e o aviso some quando o hash zera", async () => {
    const view = await revokeAll();
    deliverAll(view, { status: "reverted" });
    expect(screen.getByText(en.revokeAllReverted)).toBeInTheDocument(); // premissa

    await userEvent.click(revokeAllButton());
    revokeAllTx = undefined; // como o `mutate` do wagmi: zera `data` ao enviar de novo
    view.rerender(<ActiveSessions />);

    expect(sendRevokeAll).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(en.revokeAllReverted)).not.toBeInTheDocument();
  });

  it("recibo unknown: mostra o aviso com o erro", async () => {
    const view = await revokeAll();

    deliverAll(view, { status: "unknown", error: "timeout" });

    expect(screen.getByText(allUnknownText())).toBeInTheDocument();
  });

  it("recibo unknown: mostra o hash da transação", async () => {
    const view = await revokeAll();

    deliverAll(view, { status: "unknown", error: "timeout" });

    expect(screen.getByText(TX_ALL)).toBeInTheDocument();
  });

  it("recibo unknown: relê os hashes e as sessões, uma vez cada", async () => {
    const view = await revokeAll();

    deliverAll(view, { status: "unknown", error: "timeout" });

    expect(refetchHashes).toHaveBeenCalledTimes(1);
    expect(refetchSessions).toHaveBeenCalledTimes(1);
  });

  it("unknown e depois success do mesmo hash: o aviso some e as sessões passam a Revoked", async () => {
    const view = await revokeAll();
    deliverAll(view, { status: "unknown", error: "timeout" });
    expect(screen.getByText(allUnknownText())).toBeInTheDocument(); // premissa

    deliverAll(view, { status: "success" });

    expect(screen.queryByText(allUnknownText())).not.toBeInTheDocument();
    expect(screen.getAllByText(en.status.revoked)).toHaveLength(2);
  });
});

describe("ActiveSessions: sem smart account e sem carteira (P122)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("com smartAccountAddress nulo, Revogar não envia nada", async () => {
    setupMocks();
    vi.mocked(useIdentity).mockReturnValue({ username: "testuser", identityId: 1n, smartAccountAddress: null });
    renderSessions();

    await userEvent.click(revokeButtons()[0]);

    expect(sendRevokeOne).not.toHaveBeenCalled();
  });

  it("com smartAccountAddress nulo, Revogar todas não envia nada", async () => {
    setupMocks();
    vi.mocked(useIdentity).mockReturnValue({ username: "testuser", identityId: 1n, smartAccountAddress: null });
    renderSessions();

    await userEvent.click(revokeAllButton());

    expect(sendRevokeAll).not.toHaveBeenCalled();
  });

  it("sem carteira conectada, Revogar e Revogar todas abrem o modal e não enviam", async () => {
    setupMocks();
    const openConnectModal = vi.fn();
    vi.mocked(useWalletModal).mockReturnValue({ openConnectModal });
    vi.mocked(useAccount).mockReturnValue({ isConnected: false } as ReturnType<typeof useAccount>);
    renderSessions();

    await userEvent.click(revokeButtons()[0]);
    await userEvent.click(revokeAllButton());

    expect(openConnectModal).toHaveBeenCalledTimes(2);
    expect(sendRevokeOne).not.toHaveBeenCalled();
    expect(sendRevokeAll).not.toHaveBeenCalled();
  });
});

// Lê o texto direto do JSON, sem wagmi nem componente: prova o que a pessoa lê, não que o wagmi
// produz o estado (mock, não prova o produto). A causa comum agora é o `TruthIDAccount.execute`
// reverter `NotAuthorized` (TruthIDAccount.sol:201-204,331-335) quando a wallet conectada não é dona
// da smart account; `NotIdentityController` (SessionRegistry.sol:147-148 via
// IdentityResolver.sol:51-53) sobra se o controller mudar entre a leitura e a transação.
describe("ActiveSessions: textos de revert e de resultado desconhecido (P120)", () => {
  type Trechos = {
    todas: string;
    uma: string;
    carteira: string;
    sessaoRevogada: string;
    fechamento: string;
    minerada: [string, string];
  };
  const idiomas: Record<string, Trechos> = {
    en: {
      todas: en.revokeAllReverted,
      uma: en.revokeOneReverted,
      carteira: "the connected wallet not controlling this identity",
      sessaoRevogada: "the session already being revoked",
      fechamento: "check it before trying again.",
      minerada: [en.revokeUnknown, "the transaction may still be mined later"],
    },
    "pt-BR": {
      todas: ptBR.revokeAllReverted,
      uma: ptBR.revokeOneReverted,
      carteira: "a wallet conectada não controlar esta identidade",
      sessaoRevogada: "a sessão já estar revogada",
      fechamento: "confira-a antes de tentar de novo.",
      minerada: [ptBR.revokeUnknown, "a transação ainda pode ser minerada depois"],
    },
    es: {
      todas: es.revokeAllReverted,
      uma: es.revokeOneReverted,
      carteira: "que la wallet conectada no controle esta identidad",
      sessaoRevogada: "que la sesión ya estuviera revocada",
      fechamento: "revísala antes de intentarlo de nuevo.",
      minerada: [es.revokeUnknown, "la transacción aún puede ser minada más tarde"],
    },
    "zh-CN": {
      todas: zhCN.revokeAllReverted,
      uma: zhCN.revokeOneReverted,
      carteira: "当前连接的钱包不控制此身份",
      sessaoRevogada: "该会话已被撤销",
      fechamento: "重试前请先查看。",
      minerada: [zhCN.revokeUnknown, "该交易之后仍可能被打包"],
    },
  };

  // Acumula os casos que falham, com o idioma e o trecho, em vez de parar no primeiro.
  const faltando = (trechosDe: (t: Trechos) => [string, string][]) =>
    Object.entries(idiomas).flatMap(([lang, t]) =>
      trechosDe(t).filter(([texto, trecho]) => !texto.includes(trecho)).map(([, trecho]) => `${lang}: ${trecho}`),
    );

  it("'revogar todas' cita, em cada idioma, a carteira conectada que não controla a identidade", () => {
    expect(faltando((t) => [[t.todas, t.carteira]])).toEqual([]);
  });

  it("'revogar uma' cita, em cada idioma, a sessão já revogada e a carteira que não controla a identidade", () => {
    expect(faltando((t) => [[t.uma, t.sessaoRevogada], [t.uma, t.carteira]])).toEqual([]);
  });

  it("os dois reverts fecham, em cada idioma, mandando conferir a lista antes de tentar de novo", () => {
    expect(faltando((t) => [[t.todas, t.fechamento], [t.uma, t.fechamento]])).toEqual([]);
  });

  it("cada idioma diz do resultado desconhecido só o que a cadeia pode fazer, não a tela", () => {
    expect(faltando((t) => [t.minerada])).toEqual([]);
  });
});
