import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { invoke } from "@tauri-apps/api/core";
import {
  useAccount,
  useChainId,
  useReadContract,
  useSendTransaction,
  useSignMessage,
  useWaitForTransactionReceipt,
  useWriteContract,
} from "wagmi";
import { useTxOutcome, type TxOutcome } from "../../hooks/useTxOutcome";
import enCreate from "../../i18n/locales/en/createIdentity.json";
import ptCreate from "../../i18n/locales/pt-BR/createIdentity.json";
import esCreate from "../../i18n/locales/es/createIdentity.json";
import zhCreate from "../../i18n/locales/zh-CN/createIdentity.json";
import { CreateIdentity } from "../CreateIdentity";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("wagmi", () => ({
  useAccount: vi.fn(),
  useChainId: vi.fn(),
  useReadContract: vi.fn(),
  useWriteContract: vi.fn(),
  useSendTransaction: vi.fn(),
  useSignMessage: vi.fn(),
  useWaitForTransactionReceipt: vi.fn(),
}));

// O estado real do wagmi (revert como `isError`, tx substituída como recibo de outro hash) é provado
// em hooks/__tests__/useTxOutcome.test.ts: aqui o hook é mockado e os testes de recibo provam só que a
// tela reage a cada estado, não que o wagmi o produz.
vi.mock("../../hooks/useTxOutcome", () => ({
  useTxOutcome: vi.fn(),
}));

// O mesmo objeto a cada chamada: um objeto novo por render refaria os efeitos que o têm nas dependências.
const { invalidateQueries, queryClient } = vi.hoisted(() => {
  const invalidateQueries = vi.fn();
  return { invalidateQueries, queryClient: { invalidateQueries } };
});
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => queryClient,
}));

// As escritas são mockadas: o ABI não é usado; os endereços precisam ser válidos para o hash de consentimento.
vi.mock("../../config/contracts", () => ({
  IDENTITY_REGISTRY_ADDRESS: "0x2222222222222222222222222222222222222222",
  IDENTITY_REGISTRY_ABI: [],
  FACTORY_ADDRESS: "0x4444444444444444444444444444444444444444",
  FACTORY_ABI: [],
}));

const OWNER = "0x1111111111111111111111111111111111111111" as const;
const SMART = "0x3333333333333333333333333333333333333333" as const;
const FACTORY = "0x4444444444444444444444444444444444444444" as const;
const USERNAME = "ana.teste";
const R = `0x${"aa".repeat(32)}`;
const S = `0x${"bb".repeat(32)}`;
const SIGNATURE = `${R}${S.slice(2)}1b`;
const H1 = `0x${"a1".repeat(32)}` as `0x${string}`;
const H1_2 = `0x${"a2".repeat(32)}` as `0x${string}`;
const H2 = `0x${"b1".repeat(32)}` as `0x${string}`;
const H2_2 = `0x${"b2".repeat(32)}` as `0x${string}`;
const H3 = `0x${"c1".repeat(32)}` as `0x${string}`;
const H3_2 = `0x${"c2".repeat(32)}` as `0x${string}`;

// Textos em inglês escritos aqui de propósito: são o contrato do que a pessoa lê.
const IDENTITY_REVERTED =
  "The identity transaction (step 2/4) was confirmed on the network but reverted: it did not create the identity. Your wallet still paid the network fee for it. Possible causes (not an exhaustive list): the username is already registered, this smart account already has an identity, or the contract did not accept the consent signature. If this smart account already has an identity, the smart account (step 3/4) and the funding (step 4/4) may not have been done by this screen, and this screen will not do them after Start over. Start over to try again.";
const identityUnknown = (error: string) =>
  `The identity transaction (step 2/4) was sent, but its result could not be confirmed (${error}). The identity may or may not have been created, and the transaction may still be confirmed later, but this screen will not update by itself. The next transactions (steps 3/4 and 4/4) were not sent. Check this transaction in a block explorer before starting over: if the identity was already created, a new attempt may end in a reverted transaction and cost more network fees. Also, if this smart account already has an identity, the smart account (step 3/4) and the funding (step 4/4) may not have been done by this screen, and this screen will not do them after Start over.`;
const ACCOUNT_REVERTED =
  "The smart account transaction (step 3/4) was confirmed on the network but reverted: it did not deploy the account. Your wallet still paid the network fee for it. The factory does not reject a repeated request (if the account already exists, it returns it), so its own checks do not explain this revert; not enough gas is one possible cause. Your identity was already created (step 2/4 was confirmed). You can try again.";
const accountUnknown = (error: string) =>
  `The smart account transaction (step 3/4) was sent, but its result could not be confirmed (${error}). The account may or may not have been deployed, and the transaction may still be confirmed later, but this screen will not update by itself. The funding transfer (step 4/4) was not sent. Sending this step again is safe for the account (if it already exists, the factory returns it instead of creating another one), but costs another network fee. If you want, check this transaction in a block explorer first.`;
const FUNDING_REVERTED =
  "The funding transfer (step 4/4) was confirmed on the network but reverted, so no ETH left your wallet through it: you only paid the network fee. Your identity and smart account were already created (steps 2/4 and 3/4 were confirmed). The cause was not determined. Trying again may fail again and cost another network fee.";
const fundingUnknown = (error: string) =>
  `The funding transfer (step 4/4) was sent, but its result could not be confirmed (${error}). It may or may not have gone through, and it may still be confirmed later, but this screen will not update by itself. This screen will not send the transfer again: if the first one was confirmed, sending it again would transfer the ETH twice. Check the transaction below in a block explorer. If it was not confirmed, you can send ETH to your smart account yourself from your wallet.`;
const FUNDING_UNKNOWN_TITLE = "Identity and smart account created. Funding not confirmed.";

// Trechos que cada idioma precisa ter em cada texto (uma causa ou uma garantia por trecho).
const PARTS: Record<string, Record<string, string[]>> = {
  identityReverted: {
    en: ["is already registered", "already has an identity", "did not accept the consent signature", "not an exhaustive list", "may not have been done by this screen", "will not do them after Start over", "Start over to try again"],
    "pt-BR": ["já está registrado", "já tem uma identidade", "não aceitou a assinatura de consentimento", "não exaustiva", "podem não ter sido feitos por esta tela", "não os fará depois de Recomeçar", "Recomece para tentar de novo"],
    es: ["ya está registrado", "ya tiene una identidad", "no aceptó la firma de consentimiento", "no exhaustiva", "pueden no haberse hecho desde esta pantalla", "no los hará después de Empezar de nuevo", "Empieza de nuevo para intentarlo"],
    "zh-CN": ["已被注册", "已经有一个身份", "没有接受同意签名", "并非详尽", "可能并非由此界面完成", "此界面也不会再去完成它们", "请重新开始以重试"],
  },
  identityUnknown: {
    en: ["steps 3/4 and 4/4) were not sent", "may end in a reverted transaction", "may not have been done by this screen", "will not do them after Start over"],
    "pt-BR": ["etapas 3/4 e 4/4) não foram enviadas", "pode terminar numa transação revertida", "podem não ter sido feitos por esta tela", "não os fará depois de Recomeçar"],
    es: ["pasos 3/4 y 4/4) no se enviaron", "puede terminar en una transacción revertida", "pueden no haberse hecho desde esta pantalla", "no los hará después de Empezar de nuevo"],
    "zh-CN": ["步骤 3/4 和 4/4）没有发送", "可能以一笔被回滚的交易告终", "可能并非由此界面完成", "此界面也不会再去完成它们"],
  },
  accountReverted: {
    en: ["if the account already exists, it returns it", "not enough gas"],
    "pt-BR": ["se a conta já existe, ela a devolve", "falta de gás"],
    es: ["si la cuenta ya existe, la devuelve", "la falta de gas"],
    "zh-CN": ["如果账户已存在，它会直接返回该账户", "gas 不足"],
  },
  accountUnknown: {
    en: ["returns it instead of creating another one", "costs another network fee"],
    "pt-BR": ["a factory a devolve em vez de criar outra", "mais uma taxa de rede"],
    es: ["la factory la devuelve en lugar de crear otra", "otra comisión de red"],
    "zh-CN": ["工厂合约会返回它而不是再创建一个", "再付一次网络手续费"],
  },
  fundingReverted: {
    en: ["no ETH left your wallet through it", "cause was not determined", "cost another network fee"],
    "pt-BR": ["nenhum ETH saiu da sua wallet", "causa não foi determinada", "mais uma taxa de rede"],
    es: ["ningún ETH salió de tu wallet", "causa no se determinó", "otra comisión de red"],
    "zh-CN": ["没有任何 ETH 通过它从你的钱包转出", "原因尚未确定", "再花费一次网络手续费"],
  },
  fundingUnknown: {
    en: ["will not send the transfer again", "transfer the ETH twice"],
    "pt-BR": ["não envia a transferência de novo", "transferiria o ETH duas vezes"],
    es: ["no enviará la transferencia de nuevo", "transferiría el ETH dos veces"],
    "zh-CN": ["不会再次发送这笔转账", "ETH 转出两次"],
  },
};
const LOCALES: Record<
  string,
  { receipts?: Record<string, string>; actions?: Record<string, string>; vaultKey?: Record<string, string> }
> = {
  en: enCreate,
  "pt-BR": ptCreate,
  es: esCreate,
  "zh-CN": zhCreate,
};

let consentSignature: string | undefined;
let tx1Hash: `0x${string}` | undefined;
let tx2Hash: `0x${string}` | undefined;
let tx3Hash: `0x${string}` | undefined;
let tx2SendError: Error | null;
let tx3SendError: Error | null;
let receipts: Record<string, TxOutcome>;
// Vault key: a assinatura que o `useSignMessage` do cofre devolve, e os erros que o Rust devolve.
let vaultSignature: string | undefined;
let vaultKeyExistsError: string | null;
let deriveVaultKeyError: string | null;

// Cada hook de escrita e de assinatura é chamado nesta ordem, a cada render do componente:
// `useSignMessage` (consentimento, vault key); `useWriteContract` (createIdentity, createAccount).
function setupMocks() {
  consentSignature = undefined;
  tx1Hash = undefined;
  tx2Hash = undefined;
  tx3Hash = undefined;
  tx2SendError = null;
  tx3SendError = null;
  receipts = {};
  vaultSignature = undefined;
  // `vaultKeyExistsError` e `deriveVaultKeyError` são definidos pelo teste ANTES de `startRegistering`
  // chamar isto: o reset deles fica no `beforeEach`.

  vi.mocked(invoke).mockImplementation((async (command: string) => {
    if (command === "vault_key_exists") {
      if (vaultKeyExistsError !== null) throw vaultKeyExistsError;
      return false;
    }
    if (command === "derive_vault_key_from_wallet" && deriveVaultKeyError !== null) throw deriveVaultKeyError;
    return undefined;
  }) as unknown as typeof invoke);
  vi.mocked(useAccount).mockReturnValue({ address: OWNER } as unknown as ReturnType<typeof useAccount>);
  vi.mocked(useChainId).mockReturnValue(8453);
  vi.mocked(useReadContract).mockImplementation(((config: { functionName: string }) => ({
    data: config.functionName === "isUsernameTaken" ? false : undefined,
  })) as unknown as typeof useReadContract);

  // Como o `mutate` do wagmi: um novo envio zera o `data` (hash) SÓ da própria escrita; quem zera é o `reset`.
  // O mock do `reset` só zera estas variáveis e não notifica o componente: o que re-renderiza é o
  // `setState` do clique. Este mock não prova o `reset` real do wagmi.
  const signConsent = vi.fn();
  const resetConsent = vi.fn(() => {
    consentSignature = undefined;
  });
  const createIdentity = vi.fn(() => {
    tx1Hash = undefined;
  });
  const resetTx1 = vi.fn(() => {
    tx1Hash = undefined;
  });
  const deployAccount = vi.fn((_call: { args: unknown[] }) => {
    tx2Hash = undefined;
  });
  const resetTx2 = vi.fn(() => {
    tx2Hash = undefined;
    tx2SendError = null;
  });
  const fundAccount = vi.fn((_call: { to: string; value: bigint; gas: bigint }) => {
    tx3Hash = undefined;
  });
  const resetTx3 = vi.fn(() => {
    tx3Hash = undefined;
    tx3SendError = null;
  });

  let signCalls = 0;
  vi.mocked(useSignMessage).mockImplementation((() => {
    const isConsent = signCalls++ % 2 === 0;
    return {
      signMessage: isConsent ? signConsent : vi.fn(),
      data: isConsent ? consentSignature : vaultSignature,
      isPending: false,
      isError: false,
      error: null,
      reset: isConsent ? resetConsent : vi.fn(),
    };
  }) as unknown as typeof useSignMessage);

  let writeCalls = 0;
  vi.mocked(useWriteContract).mockImplementation((() => {
    const isIdentity = writeCalls++ % 2 === 0;
    return {
      writeContract: isIdentity ? createIdentity : deployAccount,
      data: isIdentity ? tx1Hash : tx2Hash,
      isPending: false,
      isError: !isIdentity && tx2SendError !== null,
      error: isIdentity ? null : tx2SendError,
      reset: isIdentity ? resetTx1 : resetTx2,
    };
  }) as unknown as typeof useWriteContract);

  vi.mocked(useSendTransaction).mockImplementation((() => ({
    sendTransaction: fundAccount,
    data: tx3Hash,
    isPending: false,
    isError: tx3SendError !== null,
    error: tx3SendError,
    reset: resetTx3,
  })) as unknown as typeof useSendTransaction);

  // O recibo cru do wagmi 3.6.9: `reverted` LANÇA (`@wagmi/core` `waitForTransactionReceipt.ts:60`, lido
  // pelo registro do P120), então chega como `isError`, e `isSuccess` só vem com `success`. Este mock
  // replica essa leitura para o componente antigo; o componente novo não chama este hook.
  vi.mocked(useWaitForTransactionReceipt).mockImplementation((({ hash }: { hash?: string }) => {
    const r = hash ? receipts[hash] : undefined;
    return {
      isLoading: r?.status === "pending",
      isSuccess: r?.status === "success",
      isError: r?.status === "reverted" || r?.status === "unknown",
    };
  }) as unknown as typeof useWaitForTransactionReceipt);

  vi.mocked(useTxOutcome).mockImplementation(
    (hash?: string) => (hash && receipts[hash]) || { status: "idle" },
  );

  return { signConsent, resetConsent, createIdentity, resetTx1, deployAccount, resetTx2, fundAccount, resetTx3 };
}

type Mocks = ReturnType<typeof setupMocks>;
type Ctx = Mocks & { redraw: () => void };

// Preenche o formulário e clica em "Register identity": a assinatura de consentimento foi pedida.
async function startRegistering(funding?: string): Promise<Ctx> {
  const mocks = setupMocks();
  const view = render(<CreateIdentity smartAccountAddress={SMART} />);
  const redraw = () => view.rerender(<CreateIdentity smartAccountAddress={SMART} />);
  await userEvent.type(screen.getByPlaceholderText("choose a username"), USERNAME);
  if (funding) {
    const field = screen.getByPlaceholderText("0.001");
    await userEvent.clear(field);
    await userEvent.type(field, funding);
  }
  // premissa: antes de começar os dois campos estão editáveis
  expect(screen.getByPlaceholderText("choose a username")).toBeEnabled();
  expect(screen.getByPlaceholderText("0.001")).toBeEnabled();
  await userEvent.click(screen.getByRole("button", { name: "Register identity" }));
  expect(mocks.signConsent).toHaveBeenCalledOnce(); // premissa: o consentimento foi pedido
  return { ...mocks, redraw };
}

function receive(hash: `0x${string}`, outcome: TxOutcome, redraw: () => void) {
  receipts[hash] = outcome;
  redraw();
}

// A carteira assinou o consentimento: o createIdentity sai com a assinatura (passo 2/4).
function consentSigned(ctx: Ctx) {
  consentSignature = SIGNATURE;
  ctx.redraw();
  expect(ctx.createIdentity).toHaveBeenCalledOnce(); // premissa: a 1ª transação foi enviada
  expect(ctx.createIdentity).toHaveBeenCalledWith(
    expect.objectContaining({ functionName: "createIdentity", args: [USERNAME, SMART, 27, R, S] }),
  );
}

// A carteira devolveu o hash da 1ª transação: a tela espera o recibo.
function identitySent(ctx: Ctx, hash = H1) {
  tx1Hash = hash;
  receipts[hash] = { status: "pending" };
  ctx.redraw();
  expect(screen.getByRole("button", { name: "Waiting for confirmation..." })).toBeDisabled();
}

// 1ª transação confirmada: a 2ª (createAccount) sai e a tela espera o recibo dela.
function accountSent(ctx: Ctx, hash = H2) {
  expect(ctx.deployAccount).not.toHaveBeenCalled(); // premissa: a 2ª ainda não saiu
  receive(H1, { status: "success" }, ctx.redraw);
  expect(ctx.deployAccount).toHaveBeenCalledOnce(); // premissa: a 2ª foi enviada
  tx2Hash = hash;
  receipts[hash] = { status: "pending" };
  ctx.redraw();
  expect(screen.getByRole("button", { name: "Waiting for confirmation..." })).toBeDisabled();
}

// 2ª transação confirmada: o envio de ETH sai e a tela espera o recibo dele.
function fundingSent(ctx: Ctx, hash = H3) {
  expect(ctx.fundAccount).not.toHaveBeenCalled(); // premissa: o envio de ETH ainda não saiu
  receive(H2, { status: "success" }, ctx.redraw);
  expect(ctx.fundAccount).toHaveBeenCalledOnce(); // premissa: o envio de ETH foi feito
  tx3Hash = hash;
  receipts[hash] = { status: "pending" };
  ctx.redraw();
  expect(screen.getByRole("button", { name: "Waiting for confirmation..." })).toBeDisabled();
}

async function atIdentityReceipt(funding?: string) {
  const ctx = await startRegistering(funding);
  consentSigned(ctx);
  identitySent(ctx);
  return ctx;
}

async function atAccountReceipt(funding?: string) {
  const ctx = await atIdentityReceipt(funding);
  accountSent(ctx);
  return ctx;
}

async function atFundingReceipt(funding?: string) {
  const ctx = await atAccountReceipt(funding);
  fundingSent(ctx);
  return ctx;
}

beforeEach(() => {
  vi.clearAllMocks();
  vaultKeyExistsError = null;
  deriveVaultKeyError = null;
});

describe("CreateIdentity texts in every language", () => {
  // Acumula todos os trechos que faltam: o log diz qual idioma e qual causa.
  function missing(key: string) {
    return Object.entries(PARTS[key]).flatMap(([lang, parts]) => {
      const text = LOCALES[lang].receipts?.[key] ?? "";
      return parts.filter((part) => !text.includes(part)).map((part) => `${lang}: ${part}`);
    });
  }

  it("identityReverted names the three causes as a non-exhaustive list, that account and funding may not have been done by this screen, and the way out, in en, pt-BR, es and zh-CN", () => {
    expect(missing("identityReverted")).toEqual([]);
  });

  it("identityUnknown says the next steps were not sent, that a new attempt may revert and that the account and funding may not have been done by this screen, in en, pt-BR, es and zh-CN", () => {
    expect(missing("identityUnknown")).toEqual([]);
  });

  it("accountReverted says the factory returns an existing account and names the gas, in en, pt-BR, es and zh-CN", () => {
    expect(missing("accountReverted")).toEqual([]);
  });

  it("accountUnknown says sending again is safe for the account and costs a fee, in en, pt-BR, es and zh-CN", () => {
    expect(missing("accountUnknown")).toEqual([]);
  });

  it("fundingReverted says no ETH left the wallet, that the cause was not determined and that trying again can cost a fee, in en, pt-BR, es and zh-CN", () => {
    expect(missing("fundingReverted")).toEqual([]);
  });

  it("fundingUnknown says the transfer is not sent again and why, in en, pt-BR, es and zh-CN", () => {
    expect(missing("fundingUnknown")).toEqual([]);
  });

  it("every new label exists in every language", () => {
    const keys = [
      ["receipts", "fundingUnknownTitle"],
      ["receipts", "transactionLabel"],
      ["receipts", "smartAccountLabel"],
      ["actions", "startOver"],
      ["actions", "sendAgain"],
    ] as const;
    const absent = Object.entries(LOCALES).flatMap(([lang, strings]) =>
      keys.filter(([group, key]) => !strings[group]?.[key]).map(([group, key]) => `${lang}: ${group}.${key}`),
    );
    expect(absent).toEqual([]);
  });
});

describe("CreateIdentity without receipt problems (characterization)", () => {
  it("success of the three transactions: shows the identity and the funded amount, with the exact transfer", async () => {
    const ctx = await atFundingReceipt("0.0025");
    receive(H3, { status: "success" }, ctx.redraw);

    expect(screen.getByText("Identity created successfully!")).toBeInTheDocument();
    expect(screen.getByText(/funded with 0\.0025 ETH/)).toBeInTheDocument();
    expect(ctx.fundAccount).toHaveBeenCalledWith({ to: SMART, value: 2_500_000_000_000_000n, gas: 30_000n });
    expect(ctx.deployAccount).toHaveBeenCalledWith(
      expect.objectContaining({ address: FACTORY, functionName: "createAccount", args: [OWNER, 0n] }),
    );
  });

});

// Erro do ENVIO (a carteira recusou), não do recibo. O botão Try again já existe; o que o teste confere é
// que o clique reenvia: o efeito de envio só relê o que está nas suas dependências, e depois do `reset`
// nada que ele lê muda (o hash continua `undefined`, `isPending` continua `false`; `isError` não é
// lido por ele). Previsão: no componente antigo estes dois testes caem (o envio não se repete).
describe("CreateIdentity send errors: Try again sends again", () => {
  it("account transaction rejected in the wallet: Try again sends createAccount again", async () => {
    const ctx = await atIdentityReceipt();
    receive(H1, { status: "success" }, ctx.redraw);
    expect(ctx.deployAccount).toHaveBeenCalledOnce(); // premissa: a 2ª transação foi enviada
    tx2SendError = new Error("User rejected the request");
    ctx.redraw();
    expect(screen.getByText("Error: User rejected the request")).toBeInTheDocument(); // premissa: o erro de envio
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(ctx.deployAccount).toHaveBeenCalledTimes(2);
    expect(ctx.deployAccount).toHaveBeenLastCalledWith(
      expect.objectContaining({ address: FACTORY, functionName: "createAccount", args: [OWNER, 0n] }),
    );
  });

  it("funding transfer rejected in the wallet: Try again sends the same transfer again", async () => {
    const ctx = await atAccountReceipt("0.0025");
    receive(H2, { status: "success" }, ctx.redraw);
    expect(ctx.fundAccount).toHaveBeenCalledOnce(); // premissa: o envio de ETH foi feito
    tx3SendError = new Error("User rejected the request");
    ctx.redraw();
    expect(screen.getByText("Error: User rejected the request")).toBeInTheDocument(); // premissa: o erro de envio
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(ctx.fundAccount).toHaveBeenCalledTimes(2);
    expect(ctx.fundAccount).toHaveBeenLastCalledWith({ to: SMART, value: 2_500_000_000_000_000n, gas: 30_000n });
  });
});

describe("CreateIdentity identity receipt (step 2/4)", () => {
  it("reverted: says the identity transaction reverted and did not create the identity", async () => {
    const ctx = await atIdentityReceipt();
    receive(H1, { status: "reverted" }, ctx.redraw);

    expect(screen.getByText(IDENTITY_REVERTED)).toBeInTheDocument();
  });

  it("reverted: Start over is offered and enabled", async () => {
    const ctx = await atIdentityReceipt();
    receive(H1, { status: "reverted" }, ctx.redraw);

    expect(screen.queryByRole("button", { name: "Start over" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start over" })).toBeEnabled();
  });

  it("reverted: the account transaction is never sent", async () => {
    const ctx = await atIdentityReceipt();
    receive(H1, { status: "reverted" }, ctx.redraw);
    expect(screen.getByText(IDENTITY_REVERTED)).toBeInTheDocument(); // premissa: o aviso está na tela
    ctx.redraw();

    expect(ctx.deployAccount).not.toHaveBeenCalled();
  });

  it("reverted, then pending again for the same hash: the message and Start over stay", async () => {
    const ctx = await atIdentityReceipt();
    receive(H1, { status: "reverted" }, ctx.redraw);
    expect(screen.getByText(IDENTITY_REVERTED)).toBeInTheDocument(); // premissa: o aviso está na tela
    receive(H1, { status: "pending" }, ctx.redraw);

    expect(screen.queryByText(IDENTITY_REVERTED)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start over" })).toBeEnabled();
  });

  it("unknown: says the result could not be confirmed and shows the error it carries", async () => {
    const ctx = await atIdentityReceipt();
    receive(H1, { status: "unknown", error: "timeout" }, ctx.redraw);

    expect(screen.getByText(identityUnknown("timeout"))).toBeInTheDocument();
  });

  it("unknown: shows the transaction hash to look up in a block explorer", async () => {
    const ctx = await atIdentityReceipt();
    receive(H1, { status: "unknown", error: "timeout" }, ctx.redraw);

    expect(screen.queryByText(H1)).toBeInTheDocument();
  });

  it("unknown: Start over is offered and enabled", async () => {
    const ctx = await atIdentityReceipt();
    receive(H1, { status: "unknown", error: "timeout" }, ctx.redraw);

    expect(screen.queryByRole("button", { name: "Start over" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start over" })).toBeEnabled();
  });

  it("unknown: the account transaction is never sent", async () => {
    const ctx = await atIdentityReceipt();
    receive(H1, { status: "unknown", error: "timeout" }, ctx.redraw);
    expect(screen.getByText(identityUnknown("timeout"))).toBeInTheDocument(); // premissa: o aviso está na tela
    ctx.redraw();

    expect(ctx.deployAccount).not.toHaveBeenCalled();
  });

  // Limite aceito (decisão do dono): um recibo tardio de sucesso depois de `unknown` não avança a tela.
  it("unknown, then success of the same hash: the account transaction is still never sent", async () => {
    const ctx = await atIdentityReceipt();
    receive(H1, { status: "unknown", error: "timeout" }, ctx.redraw);
    expect(screen.getByText(identityUnknown("timeout"))).toBeInTheDocument(); // premissa: o aviso está na tela
    receive(H1, { status: "success" }, ctx.redraw);

    expect(ctx.deployAccount).not.toHaveBeenCalled();
  });

  it("unknown, then success of the same hash: the unknown message stays", async () => {
    const ctx = await atIdentityReceipt();
    receive(H1, { status: "unknown", error: "timeout" }, ctx.redraw);
    receive(H1, { status: "success" }, ctx.redraw);

    expect(screen.queryByText(identityUnknown("timeout"))).toBeInTheDocument();
  });

  // Primeiro problema vence: com um aviso na tela, outro recibo do mesmo hash não o troca.
  it("unknown, then reverted: the unknown message is not replaced", async () => {
    const ctx = await atIdentityReceipt();
    receive(H1, { status: "unknown", error: "timeout" }, ctx.redraw);
    expect(screen.getByText(identityUnknown("timeout"))).toBeInTheDocument(); // premissa: o aviso do unknown
    receive(H1, { status: "reverted" }, ctx.redraw);

    expect(screen.queryByText(IDENTITY_REVERTED)).not.toBeInTheDocument();
    expect(screen.getByText(identityUnknown("timeout"))).toBeInTheDocument(); // o aviso do unknown segue na tela
  });

  it("reverted, then Start over: the message goes away and the form can be submitted again", async () => {
    const ctx = await atIdentityReceipt();
    receive(H1, { status: "reverted" }, ctx.redraw);
    expect(screen.getByText(IDENTITY_REVERTED)).toBeInTheDocument(); // premissa: o aviso estava na tela
    await userEvent.click(screen.getByRole("button", { name: "Start over" }));

    expect(screen.queryByText(IDENTITY_REVERTED)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Register identity" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Register identity" })).toBeEnabled();
  });

  it("reverted, then Start over: clears the consent signature and the identity write, and reads the chain again", async () => {
    const ctx = await atIdentityReceipt();
    receive(H1, { status: "reverted" }, ctx.redraw);
    // premissa: nada disto tinha sido chamado até o clique
    expect(ctx.resetConsent).not.toHaveBeenCalled();
    expect(ctx.resetTx1).not.toHaveBeenCalled();
    expect(invalidateQueries).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Start over" }));

    expect(ctx.resetConsent).toHaveBeenCalledOnce();
    expect(ctx.resetTx1).toHaveBeenCalledOnce();
    expect(invalidateQueries).toHaveBeenCalledOnce();
  });

  it("reverted, Start over, Register identity: asks for a new signature, clearing the old one first", async () => {
    const ctx = await atIdentityReceipt();
    receive(H1, { status: "reverted" }, ctx.redraw);
    await userEvent.click(screen.getByRole("button", { name: "Start over" }));
    expect(ctx.signConsent).toHaveBeenCalledOnce(); // premissa: só a 1ª assinatura foi pedida até aqui
    await userEvent.click(screen.getByRole("button", { name: "Register identity" }));

    expect(ctx.signConsent).toHaveBeenCalledTimes(2);
    expect(ctx.resetConsent.mock.invocationCallOrder[0]).toBeLessThan(ctx.signConsent.mock.invocationCallOrder[1]);
  });

  it("reverted, Start over, signed again: sends the identity transaction again and then the account transaction", async () => {
    const ctx = await atIdentityReceipt();
    receive(H1, { status: "reverted" }, ctx.redraw);
    await userEvent.click(screen.getByRole("button", { name: "Start over" }));
    await userEvent.click(screen.getByRole("button", { name: "Register identity" }));
    consentSignature = SIGNATURE;
    ctx.redraw();
    expect(ctx.createIdentity).toHaveBeenCalledTimes(2); // premissa: a 1ª transação saiu de novo
    tx1Hash = H1_2;
    receipts[H1_2] = { status: "pending" };
    ctx.redraw();
    receive(H1_2, { status: "success" }, ctx.redraw);

    expect(ctx.deployAccount).toHaveBeenCalledOnce();
  });

  it("reverted, Start over, reverted again: shows the message again", async () => {
    const ctx = await atIdentityReceipt();
    receive(H1, { status: "reverted" }, ctx.redraw);
    await userEvent.click(screen.getByRole("button", { name: "Start over" }));
    await userEvent.click(screen.getByRole("button", { name: "Register identity" }));
    consentSignature = SIGNATURE;
    ctx.redraw();
    tx1Hash = H1_2;
    receipts[H1_2] = { status: "pending" };
    ctx.redraw();
    expect(screen.queryByText(IDENTITY_REVERTED)).not.toBeInTheDocument(); // premissa: saiu do aviso
    receive(H1_2, { status: "reverted" }, ctx.redraw);

    expect(screen.getByText(IDENTITY_REVERTED)).toBeInTheDocument();
  });
});

describe("CreateIdentity account receipt (step 3/4)", () => {
  it("reverted: says the account transaction reverted and did not deploy the account", async () => {
    const ctx = await atAccountReceipt();
    receive(H2, { status: "reverted" }, ctx.redraw);

    expect(screen.getByText(ACCOUNT_REVERTED)).toBeInTheDocument();
  });

  it("reverted: Try again is offered and enabled", async () => {
    const ctx = await atAccountReceipt();
    receive(H2, { status: "reverted" }, ctx.redraw);

    expect(screen.queryByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
  });

  it("reverted: the funding transfer is never sent and the account transaction is not sent again by itself", async () => {
    const ctx = await atAccountReceipt();
    receive(H2, { status: "reverted" }, ctx.redraw);
    expect(screen.getByText(ACCOUNT_REVERTED)).toBeInTheDocument(); // premissa: o aviso está na tela
    ctx.redraw();

    expect(ctx.fundAccount).not.toHaveBeenCalled();
    expect(ctx.deployAccount).toHaveBeenCalledOnce();
  });

  it("reverted, then pending again for the same hash: the message and Try again stay", async () => {
    const ctx = await atAccountReceipt();
    receive(H2, { status: "reverted" }, ctx.redraw);
    expect(screen.getByText(ACCOUNT_REVERTED)).toBeInTheDocument(); // premissa: o aviso está na tela
    receive(H2, { status: "pending" }, ctx.redraw);

    expect(screen.queryByText(ACCOUNT_REVERTED)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
  });

  it("reverted, then Try again: sends createAccount again for the same owner and index", async () => {
    const ctx = await atAccountReceipt();
    receive(H2, { status: "reverted" }, ctx.redraw);
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(ctx.deployAccount).toHaveBeenCalledTimes(2);
    expect(ctx.deployAccount).toHaveBeenLastCalledWith(
      expect.objectContaining({ address: FACTORY, functionName: "createAccount", args: [OWNER, 0n] }),
    );
  });

  it("reverted, then Try again: clears the write BEFORE sending again, and the message goes away", async () => {
    const ctx = await atAccountReceipt();
    receive(H2, { status: "reverted" }, ctx.redraw);
    expect(screen.getByText(ACCOUNT_REVERTED)).toBeInTheDocument(); // premissa: o aviso estava na tela
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    // premissa: o clique chamou o reset e o envio (o reset uma vez, o envio pela 2ª vez)
    expect(ctx.resetTx2).toHaveBeenCalledOnce();
    expect(ctx.deployAccount).toHaveBeenCalledTimes(2);

    expect(ctx.resetTx2.mock.invocationCallOrder[0]).toBeLessThan(ctx.deployAccount.mock.invocationCallOrder[1]);
    expect(screen.queryByText(ACCOUNT_REVERTED)).not.toBeInTheDocument();
  });

  it("reverted, Try again, reverted again with a new hash: shows the message again", async () => {
    const ctx = await atAccountReceipt();
    receive(H2, { status: "reverted" }, ctx.redraw);
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    tx2Hash = H2_2;
    receipts[H2_2] = { status: "pending" };
    ctx.redraw();
    expect(screen.queryByText(ACCOUNT_REVERTED)).not.toBeInTheDocument(); // premissa: saiu do aviso
    receive(H2_2, { status: "reverted" }, ctx.redraw);

    expect(screen.getByText(ACCOUNT_REVERTED)).toBeInTheDocument();
  });

  it("reverted, Try again, confirmed: sends the funding transfer", async () => {
    const ctx = await atAccountReceipt();
    receive(H2, { status: "reverted" }, ctx.redraw);
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    tx2Hash = H2_2;
    receipts[H2_2] = { status: "pending" };
    ctx.redraw();
    expect(ctx.fundAccount).not.toHaveBeenCalled(); // premissa: o envio de ETH ainda não saiu
    receive(H2_2, { status: "success" }, ctx.redraw);

    expect(ctx.fundAccount).toHaveBeenCalledOnce();
  });

  it("unknown: says the result could not be confirmed and shows the error it carries", async () => {
    const ctx = await atAccountReceipt();
    receive(H2, { status: "unknown", error: "replaced" }, ctx.redraw);

    expect(screen.getByText(accountUnknown("replaced"))).toBeInTheDocument();
  });

  it("unknown: shows the transaction hash to look up in a block explorer", async () => {
    const ctx = await atAccountReceipt();
    receive(H2, { status: "unknown", error: "replaced" }, ctx.redraw);

    expect(screen.queryByText(H2)).toBeInTheDocument();
  });

  it("unknown: offers Send step 3/4 again (and not Try again), enabled", async () => {
    const ctx = await atAccountReceipt();
    receive(H2, { status: "unknown", error: "replaced" }, ctx.redraw);

    expect(screen.queryByRole("button", { name: "Send step 3/4 again" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send step 3/4 again" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  });

  it("unknown: the funding transfer is never sent and the account transaction is not sent again by itself", async () => {
    const ctx = await atAccountReceipt();
    receive(H2, { status: "unknown", error: "replaced" }, ctx.redraw);
    expect(screen.getByText(accountUnknown("replaced"))).toBeInTheDocument(); // premissa: o aviso está na tela
    ctx.redraw();

    expect(ctx.fundAccount).not.toHaveBeenCalled();
    expect(ctx.deployAccount).toHaveBeenCalledOnce();
  });

  // Limite aceito (decisão do dono): um recibo tardio de sucesso depois de `unknown` não avança a tela.
  it("unknown, then success of the same hash: the funding transfer is still never sent", async () => {
    const ctx = await atAccountReceipt();
    receive(H2, { status: "unknown", error: "replaced" }, ctx.redraw);
    expect(screen.getByText(accountUnknown("replaced"))).toBeInTheDocument(); // premissa: o aviso está na tela
    receive(H2, { status: "success" }, ctx.redraw);

    expect(ctx.fundAccount).not.toHaveBeenCalled();
  });

  it("unknown, then success of the same hash: the unknown message stays", async () => {
    const ctx = await atAccountReceipt();
    receive(H2, { status: "unknown", error: "replaced" }, ctx.redraw);
    receive(H2, { status: "success" }, ctx.redraw);

    expect(screen.queryByText(accountUnknown("replaced"))).toBeInTheDocument();
  });

  it("unknown, then reverted: the unknown message is not replaced", async () => {
    const ctx = await atAccountReceipt();
    receive(H2, { status: "unknown", error: "replaced" }, ctx.redraw);
    expect(screen.getByText(accountUnknown("replaced"))).toBeInTheDocument(); // premissa: o aviso do unknown
    receive(H2, { status: "reverted" }, ctx.redraw);

    expect(screen.queryByText(ACCOUNT_REVERTED)).not.toBeInTheDocument();
    expect(screen.getByText(accountUnknown("replaced"))).toBeInTheDocument(); // o aviso do unknown segue na tela
  });

  it("unknown, then Send step 3/4 again: sends createAccount again and the message goes away", async () => {
    const ctx = await atAccountReceipt();
    receive(H2, { status: "unknown", error: "replaced" }, ctx.redraw);
    expect(screen.getByText(accountUnknown("replaced"))).toBeInTheDocument(); // premissa: o aviso estava na tela
    await userEvent.click(screen.getByRole("button", { name: "Send step 3/4 again" }));

    expect(ctx.deployAccount).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(accountUnknown("replaced"))).not.toBeInTheDocument();
  });
});

describe("CreateIdentity funding receipt (step 4/4)", () => {
  it("reverted: says the funding transfer reverted and no ETH left the wallet through it", async () => {
    const ctx = await atFundingReceipt();
    receive(H3, { status: "reverted" }, ctx.redraw);

    expect(screen.getByText(FUNDING_REVERTED)).toBeInTheDocument();
  });

  it("reverted: Try again is offered and enabled", async () => {
    const ctx = await atFundingReceipt();
    receive(H3, { status: "reverted" }, ctx.redraw);

    expect(screen.queryByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
  });

  it("reverted: does not show the identity as funded", async () => {
    const ctx = await atFundingReceipt();
    receive(H3, { status: "reverted" }, ctx.redraw);
    expect(screen.getByText(FUNDING_REVERTED)).toBeInTheDocument(); // premissa: o aviso está na tela

    expect(screen.queryByText("Identity created successfully!")).not.toBeInTheDocument();
  });

  it("reverted, then pending again for the same hash: the message and Try again stay", async () => {
    const ctx = await atFundingReceipt();
    receive(H3, { status: "reverted" }, ctx.redraw);
    expect(screen.getByText(FUNDING_REVERTED)).toBeInTheDocument(); // premissa: o aviso está na tela
    receive(H3, { status: "pending" }, ctx.redraw);

    expect(screen.queryByText(FUNDING_REVERTED)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
  });

  // Valor que NÃO coincide com o padrão (0.001): o reenvio tem de repetir o que a pessoa digitou.
  it("reverted, then Try again: sends the same transfer again (to, value and gas), and clears the write first", async () => {
    const ctx = await atFundingReceipt("0.0025");
    receive(H3, { status: "reverted" }, ctx.redraw);
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(ctx.fundAccount).toHaveBeenCalledTimes(2);
    expect(ctx.fundAccount).toHaveBeenLastCalledWith({ to: SMART, value: 2_500_000_000_000_000n, gas: 30_000n });
    expect(ctx.resetTx3.mock.invocationCallOrder[0]).toBeLessThan(ctx.fundAccount.mock.invocationCallOrder[1]);
  });

  it("reverted, Try again, confirmed: shows the identity as funded", async () => {
    const ctx = await atFundingReceipt();
    receive(H3, { status: "reverted" }, ctx.redraw);
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    tx3Hash = H3_2;
    receipts[H3_2] = { status: "pending" };
    ctx.redraw();
    expect(screen.queryByText(FUNDING_REVERTED)).not.toBeInTheDocument(); // premissa: saiu do aviso
    receive(H3_2, { status: "success" }, ctx.redraw);

    expect(screen.getByText("Identity created successfully!")).toBeInTheDocument();
  });

  it("unknown: says the result could not be confirmed, shows the error it carries and does not call the identity funded", async () => {
    const ctx = await atFundingReceipt();
    receive(H3, { status: "unknown", error: "timeout" }, ctx.redraw);

    expect(screen.queryByText(fundingUnknown("timeout"))).toBeInTheDocument();
    expect(screen.queryByText(FUNDING_UNKNOWN_TITLE)).toBeInTheDocument();
    expect(screen.queryByText(/funded with/)).not.toBeInTheDocument();
  });

  it("unknown: shows the transaction hash and the smart account address", async () => {
    const ctx = await atFundingReceipt();
    receive(H3, { status: "unknown", error: "timeout" }, ctx.redraw);

    expect(screen.queryByText(H3)).toBeInTheDocument();
    expect(screen.queryByText(SMART)).toBeInTheDocument();
  });

  // O ponto de dinheiro: a transação pode estar minerada, e reenviar financiaria a conta duas vezes.
  it("unknown: offers no button that sends the transfer again, and never sends it again by itself", async () => {
    const ctx = await atFundingReceipt();
    receive(H3, { status: "unknown", error: "timeout" }, ctx.redraw);
    expect(screen.getByText(fundingUnknown("timeout"))).toBeInTheDocument(); // premissa: o aviso está na tela
    ctx.redraw();

    expect(screen.queryByRole("button", { name: /try again|send|start over/i })).not.toBeInTheDocument();
    expect(ctx.fundAccount).toHaveBeenCalledOnce();
    expect(ctx.resetTx3).not.toHaveBeenCalled();
  });

  // Limite aceito (decisão do dono): um recibo tardio de sucesso depois de `unknown` não conclui a tela.
  it("unknown, then success of the same hash: still does not call the identity funded, and the message stays", async () => {
    const ctx = await atFundingReceipt();
    receive(H3, { status: "unknown", error: "timeout" }, ctx.redraw);
    expect(screen.getByText(fundingUnknown("timeout"))).toBeInTheDocument(); // premissa: o aviso está na tela
    receive(H3, { status: "success" }, ctx.redraw);

    expect(screen.queryByText(fundingUnknown("timeout"))).toBeInTheDocument();
    expect(screen.queryByText("Identity created successfully!")).not.toBeInTheDocument();
  });

  it("unknown, then reverted: the unknown message is not replaced", async () => {
    const ctx = await atFundingReceipt();
    receive(H3, { status: "unknown", error: "timeout" }, ctx.redraw);
    expect(screen.getByText(fundingUnknown("timeout"))).toBeInTheDocument(); // premissa: o aviso do unknown
    receive(H3, { status: "reverted" }, ctx.redraw);

    expect(screen.queryByText(FUNDING_REVERTED)).not.toBeInTheDocument();
    expect(screen.getByText(fundingUnknown("timeout"))).toBeInTheDocument(); // o aviso do unknown segue na tela
  });

  it("unknown: still offers the vault key setup", async () => {
    const ctx = await atFundingReceipt();
    receive(H3, { status: "unknown", error: "timeout" }, ctx.redraw);
    expect(screen.getByText(fundingUnknown("timeout"))).toBeInTheDocument(); // premissa: o aviso está na tela

    expect(await screen.findByRole("button", { name: "Setup vault key" })).toBeEnabled();
  });
});

// O "Try again" do envio de ETH relê o valor de financiamento do campo, e um valor inválido cairia em
// 0.001 em silêncio: os dois campos ficam travados enquanto o fluxo anda (passo > 0), não só com algo
// pendente. O "Start over" volta ao passo 0 e os reabre.
describe("CreateIdentity form fields while the flow runs", () => {
  const nameField = () => screen.getByPlaceholderText("choose a username");
  const fundingField = () => screen.getByPlaceholderText("0.001");

  it("consent requested, nothing pending yet: both fields are disabled", async () => {
    await startRegistering();

    expect(nameField()).toBeDisabled();
    expect(fundingField()).toBeDisabled();
  });

  it("identity transaction reverted: both fields are disabled", async () => {
    const ctx = await atIdentityReceipt();
    receive(H1, { status: "reverted" }, ctx.redraw);
    expect(screen.getByRole("button", { name: "Start over" })).toBeEnabled(); // premissa: o aviso do tx1 está aberto

    expect(nameField()).toBeDisabled();
    expect(fundingField()).toBeDisabled();
  });

  it("funding transfer reverted: both fields are disabled", async () => {
    const ctx = await atFundingReceipt();
    receive(H3, { status: "reverted" }, ctx.redraw);
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled(); // premissa: o aviso do tx3 está aberto

    expect(nameField()).toBeDisabled();
    expect(fundingField()).toBeDisabled();
  });

  it("identity transaction reverted, then Start over: both fields are enabled again", async () => {
    const ctx = await atIdentityReceipt();
    receive(H1, { status: "reverted" }, ctx.redraw);
    expect(screen.getByRole("button", { name: "Start over" })).toBeEnabled(); // premissa: o aviso do tx1 está aberto
    expect(nameField()).toBeDisabled(); // premissa: estavam travados com o aviso
    expect(fundingField()).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Start over" }));

    expect(nameField()).toBeEnabled();
    expect(fundingField()).toBeEnabled();
  });
});

// P123 11c6: a vault key falhava calada nesta tela. O texto da recusa só diz o que o código prova
// (vault.rs, DERIVED_KEY_DOES_NOT_OPEN_VAULT): a chave derivada não abre o vault, e o vault e a chave
// guardada não foram alterados. Não promete saída: a mesma recusa vale depois de uma rotação de DEK.
describe("CreateIdentity vault key errors", () => {
  // Literal copiado de `DERIVED_KEY_DOES_NOT_OPEN_VAULT` (src-tauri/src/vault.rs:676). Nenhum teste liga
  // os dois lados: mudar o texto do Rust sem mudar este e o `deviceKeyError.ts` quebra a tela em silêncio.
  const REFUSED_FROM_RUST =
    "the key derived from this wallet does not open the vault stored on this computer; the vault and its key were not changed";
  const REFUSED_EN =
    "The key derived from this wallet does not open the vault stored on this computer. The vault and its key were not changed.";
  const PERMISSION_DENIED = "Permission denied (os error 13)";
  // O texto traduzido de `systemErrors.permissionDenied` (en), que embrulha o erro cru: só `describeSystemError`
  // o produz. O erro cru sozinho, ou com o prefixo `Error:`, não casa.
  const PERMISSION_DENIED_TRANSLATED = /doesn't have permission to access a file in ~\/\.truthid .*\(Permission denied \(os error 13\)\)/;

  // Cartão "financiamento não confirmado", que oferece a chave do vault (mesmo caminho do teste acima).
  async function atVaultKeyOffer() {
    const ctx = await atFundingReceipt();
    receive(H3, { status: "unknown", error: "timeout" }, ctx.redraw);
    expect(await screen.findByRole("button", { name: "Setup vault key" })).toBeEnabled(); // premissa: a oferta está na tela
    return ctx;
  }

  function signVaultKeyInWallet(ctx: Ctx) {
    vaultSignature = SIGNATURE;
    ctx.redraw();
  }

  it("the derivation is refused by the vault: the refusal text is shown and the setup button stays", async () => {
    deriveVaultKeyError = REFUSED_FROM_RUST;
    const ctx = await atVaultKeyOffer();
    expect(screen.queryByText(REFUSED_EN)).not.toBeInTheDocument(); // premissa: nada recusado ainda
    signVaultKeyInWallet(ctx);

    expect(await screen.findByText(REFUSED_EN)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Setup vault key" })).toBeEnabled();
    expect(screen.queryByText(/Vault key ready/)).not.toBeInTheDocument();
  });

  it("the derivation fails with another error: its own text is shown, not the refusal text", async () => {
    deriveVaultKeyError = PERMISSION_DENIED;
    const ctx = await atVaultKeyOffer();
    signVaultKeyInWallet(ctx);

    expect(await screen.findByText(PERMISSION_DENIED_TRANSLATED)).toBeInTheDocument();
    expect(screen.queryByText(REFUSED_EN)).not.toBeInTheDocument();
  });

  it("the derivation works: the vault key is ready and no error is shown", async () => {
    const ctx = await atVaultKeyOffer();
    signVaultKeyInWallet(ctx);

    expect(await screen.findByText(/Vault key ready/)).toBeInTheDocument();
    expect(vi.mocked(invoke)).toHaveBeenCalledWith("derive_vault_key_from_wallet", { r: R, s: S, v: 27 });
    expect(screen.queryByText(REFUSED_EN)).not.toBeInTheDocument();
  });

  it("the check of the stored key fails: the error is shown next to the setup offer", async () => {
    vaultKeyExistsError = PERMISSION_DENIED;
    await atVaultKeyOffer();

    expect(await screen.findByText(PERMISSION_DENIED_TRANSLATED)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Setup vault key" })).toBeEnabled();
  });

  it("clicking the setup button again clears the shown error", async () => {
    deriveVaultKeyError = REFUSED_FROM_RUST;
    const ctx = await atVaultKeyOffer();
    signVaultKeyInWallet(ctx);
    expect(await screen.findByText(REFUSED_EN)).toBeInTheDocument(); // premissa: o erro está na tela
    await userEvent.click(screen.getByRole("button", { name: "Setup vault key" }));

    expect(screen.queryByText(REFUSED_EN)).not.toBeInTheDocument();
  });

  // Trechos de cada idioma: o que a recusa afirma (não abre; vault e chave não alterados).
  const REFUSED_PARTS: Record<string, string[]> = {
    en: ["does not open the vault stored on this computer", "The vault and its key were not changed"],
    "pt-BR": ["não abre o vault guardado neste computador", "O vault e a chave dele não foram alterados"],
    es: ["no abre el vault guardado en este equipo", "El vault y su clave no se modificaron"],
    "zh-CN": ["无法打开存储在这台电脑上的密码库", "密码库及其密钥未被更改"],
  };
  it("the refusal text exists in en, pt-BR, es and zh-CN and says the vault and its key were not changed", () => {
    const missing = Object.entries(REFUSED_PARTS).flatMap(([lang, parts]) => {
      const text = LOCALES[lang].vaultKey?.refused ?? "";
      return parts.filter((part) => !text.includes(part)).map((part) => `${lang}: ${part}`);
    });
    expect(missing).toEqual([]);
  });
});
