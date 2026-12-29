import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, waitFor, act, fireEvent } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ManageDevices } from "../ManageDevices";
import en from "../../i18n/locales/en/manageDevices.json";
import deviceListEn from "../../i18n/locales/en/deviceList.json";

vi.mock("wagmi", () => ({
  useAccount: vi.fn(),
  useReadContract: vi.fn(),
  useReadContracts: vi.fn(),
  useWriteContract: vi.fn(),
}));

// O estado real do wagmi (revert chega como `isError`) é provado em useTxOutcome.test.ts;
// aqui o hook devolve o resultado já normalizado, por hash.
vi.mock("../../hooks/useTxOutcome", () => ({
  useTxOutcome: vi.fn(),
}));

vi.mock("@tanstack/react-query", () => ({
  useQueryClient: vi.fn(),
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
  TRUTHID_ACCOUNT_ABI: [],
}));

vi.mock("../../utils/buildAccountCalls", () => ({
  buildAccountCalls: vi.fn(() => ({ dest: [], value: [], func: [] })),
}));

// A escolha do texto de erro é provada no teste do serviço.
vi.mock("../../services/rotateVaultKeyOnRevoke", () => ({
  buildRotationBatch: vi.fn(),
  rotationFailureKey: vi.fn(() => "rotationFailed"),
  unavailableDocumentName: vi.fn(() => null),
}));

vi.mock("../PairDevice", () => ({ PairDevice: () => null }));
vi.mock("../DesktopDevice", () => ({ DesktopDevice: () => null }));
vi.mock("../RedistributeVaultKey", () => ({ RedistributeVaultKey: () => null }));

import {
  useAccount,
  useReadContract,
  useReadContracts,
  useWriteContract,
} from "wagmi";
import { useTxOutcome, type TxOutcome } from "../../hooks/useTxOutcome";
import { useQueryClient } from "@tanstack/react-query";
import { useWalletModal } from "../../contexts/WalletModalContext";
import { useIdentity } from "../../contexts/IdentityContext";
import {
  buildRotationBatch,
  rotationFailureKey,
  unavailableDocumentName,
} from "../../services/rotateVaultKeyOnRevoke";

const SMART_ACCOUNT = "0x3333333333333333333333333333333333333333" as const;
const DEVICE_A = "0x00000000000000000000000000000000000000a1";
const DEVICE_B = "0x00000000000000000000000000000000000000b2";
const REVOKE_HASH = "0xrevoke";
const ROTATION_HASH = "0xrotation";
const ROTATION_HASH_2 = "0xrotation2";
const REAUTH_HASH = "0xreauth";
const RAW_PUBKEY_B = "0x04" + "ab".repeat(64);

type Receipt = TxOutcome;

// O resultado de cada hash é lido a cada render; o teste o troca e re-renderiza.
let receipts: Record<string, Receipt> = {};
let writeCalls = 0;
// Hash que a rotação devolve; o teste de repetição o troca para simular a 2ª tentativa.
let rotationHash = ROTATION_HASH;
// Hash da revogação; o `mutate` do wagmi o zera ao enviar de novo (o teste simula com undefined).
let revokeHash: string | undefined = REVOKE_HASH;
// `authorizedDevices` de cada device (false = precisa de reautorização).
let authorized: boolean[] = [true, true];
// Erro de envio da reautorização (`useWriteContract().error`), null = sem erro.
let reauthWriteError: Error | null = null;
// As releituras são recriadas a cada teste (P163): o componente agenda um timer real de 3 s
// que ninguém cancela, e um mock compartilhado o contaria no teste que estivesse rodando.
let refetchAuthorized = vi.fn();
const sendReauthorize = vi.fn();
const sendRevoke = vi.fn();
const sendRotation = vi.fn();
const invalidateQueries = vi.fn();

// A lista relida mostra o device A como revogado (a revogação valeu).
let deviceARevoked = false;
// Leitura parcial: a leitura do device B falhou (sem `result`).
let deviceBReadFails = false;
let refetchDevices = vi.fn();
let refetchDeviceDetails = vi.fn();

function device(pubKey: string, label: string, revoked = false) {
  return {
    result: { identityId: 1n, pubKey, label, addedAt: 1n, revoked, exists: true },
  };
}

function setupMocks() {
  refetchAuthorized = vi.fn();
  refetchDevices = vi.fn();
  refetchDeviceDetails = vi.fn();
  receipts = {};
  writeCalls = 0;
  rotationHash = ROTATION_HASH;
  revokeHash = REVOKE_HASH;
  authorized = [true, true];
  reauthWriteError = null;
  deviceARevoked = false;
  deviceBReadFails = false;

  vi.mocked(useAccount).mockReturnValue({
    address: "0x2222222222222222222222222222222222222222" as `0x${string}`,
    isConnected: true,
  } as ReturnType<typeof useAccount>);
  vi.mocked(useWalletModal).mockReturnValue({ openConnectModal: vi.fn() });
  vi.mocked(useIdentity).mockReturnValue({
    username: "testuser",
    identityId: 1n,
    smartAccountAddress: SMART_ACCOUNT,
  });
  vi.mocked(useQueryClient).mockReturnValue({
    invalidateQueries,
  } as unknown as ReturnType<typeof useQueryClient>);

  // A releitura antes da rotação: por padrão a lista não mudou.
  refetchDevices.mockImplementation(async () => ({ data: [DEVICE_A, DEVICE_B], error: null }));
  refetchDeviceDetails.mockImplementation(async () => ({
    data: [device(DEVICE_A, "Phone A", true), device(DEVICE_B, "Phone B")],
    error: null,
  }));

  vi.mocked(useReadContract).mockReturnValue({
    data: [DEVICE_A, DEVICE_B],
    refetch: refetchDevices,
  } as unknown as ReturnType<typeof useReadContract>);

  // 1ª chamada do componente: detalhes dos devices; 2ª: `authorizedDevices`.
  vi.mocked(useReadContracts).mockImplementation(((args: {
    contracts: { functionName: string }[];
  }) => {
    if (args.contracts[0]?.functionName === "getDevice") {
      return {
        data: [
          device(DEVICE_A, "Phone A", deviceARevoked),
          deviceBReadFails ? { status: "failure", error: new Error("rpc") } : device(DEVICE_B, "Phone B"),
        ],
        refetch: refetchDeviceDetails,
      };
    }
    return { data: authorized.map((result) => ({ result })), refetch: refetchAuthorized };
  }) as unknown as typeof useReadContracts);

  // Ordem das chamadas no componente: reautorizar, revogar, rotacionar (a ordem é
  // contrato deste mock: um 4º useWriteContract no componente o desloca).
  // Os filhos estão mockados, então são sempre 3 por render.
  vi.mocked(useWriteContract).mockImplementation((() => {
    const i = writeCalls++ % 3;
    const base = { isPending: false, isError: false, error: null, reset: vi.fn() };
    if (i === 0) {
      return {
        ...base,
        isError: reauthWriteError !== null,
        error: reauthWriteError,
        writeContract: sendReauthorize,
        data: REAUTH_HASH,
      };
    }
    if (i === 1) return { ...base, writeContract: sendRevoke, data: revokeHash };
    return { ...base, writeContract: sendRotation, data: rotationHash };
  }) as unknown as typeof useWriteContract);

  // Sem resultado registrado, o hash fica "idle" (o mock de escrita já devolve hash desde o início;
  // "pending" desabilitaria os botões de revogar e reautorizar).
  vi.mocked(useTxOutcome).mockImplementation(
    (hash?: string) => (hash && receipts[hash]) || { status: "idle" },
  );
}

// Revoga o device A e entrega o recibo informado; devolve o `rerender`.
async function revokeDeviceA(receipt: Receipt) {
  const view = render(<ManageDevices />);
  await userEvent.click(screen.getAllByRole("button", { name: deviceListEn.actions.revoke })[0]);
  expect(sendRevoke).toHaveBeenCalledTimes(1); // premissa: a revogação foi enviada
  receipts[REVOKE_HASH] = receipt;
  view.rerender(<ManageDevices />);
  return view;
}

const RECEIPT_OK: Receipt = { status: "success" };
const RECEIPT_REVERTED: Receipt = { status: "reverted" };
// Não deu para saber (timeout, tx substituída, RPC falhando, recibo não achado).
const RECEIPT_UNKNOWN: Receipt = { status: "unknown", error: "timeout" };

// Revoga A com sucesso, digita a chave crua de B e confirma a rotação.
async function startRotation() {
  const view = await revokeDeviceA(RECEIPT_OK);
  await userEvent.type(screen.getByPlaceholderText(en.rotationBanner.pubkeyPlaceholder), RAW_PUBKEY_B);
  await userEvent.click(screen.getByRole("button", { name: en.rotationBanner.confirmButton }));
  await waitFor(() => expect(sendRotation).toHaveBeenCalledTimes(1));
  // premissa: a rotação está esperando o recibo
  expect(screen.getByRole("button", { name: en.rotationBanner.confirmingWallet })).toBeInTheDocument();
  return view;
}

describe("ManageDevices: recibo da revogação", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupMocks();
    vi.mocked(buildRotationBatch).mockResolvedValue({ dest: [], value: [], func: [] } as never);
  });

  it("recibo success: abre o banner de rotação e não mostra erro", async () => {
    await revokeDeviceA(RECEIPT_OK);

    expect(screen.getByRole("button", { name: en.rotationBanner.confirmButton })).toBeInTheDocument();
    expect(screen.queryByText(en.revokeReverted)).not.toBeInTheDocument();
  });

  it("recibo reverted: mostra o erro e NÃO abre o banner de rotação", async () => {
    await revokeDeviceA(RECEIPT_REVERTED);

    expect(screen.getByText(en.revokeReverted)).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: en.rotationBanner.confirmButton }),
    ).not.toBeInTheDocument();
  });

  it("recibo reverted: refaz a leitura da lista (a tela pode estar velha)", async () => {
    await revokeDeviceA(RECEIPT_REVERTED);

    expect(invalidateQueries).toHaveBeenCalled();
  });

  it("recibo success: também refaz a leitura (controle do teste acima)", async () => {
    await revokeDeviceA(RECEIPT_OK);

    expect(invalidateQueries).toHaveBeenCalled();
  });
});

describe("ManageDevices: recibo da rotação", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupMocks();
    vi.mocked(buildRotationBatch).mockResolvedValue({ dest: [], value: [], func: [] } as never);
  });

  it("recibo success: fecha o banner de rotação", async () => {
    const view = await startRotation();

    // premissa: antes do recibo o banner está aberto
    expect(screen.getByPlaceholderText(en.rotationBanner.pubkeyPlaceholder)).toBeInTheDocument();
    receipts[ROTATION_HASH] = RECEIPT_OK;
    view.rerender(<ManageDevices />);

    await waitFor(() =>
      expect(
        screen.queryByPlaceholderText(en.rotationBanner.pubkeyPlaceholder),
      ).not.toBeInTheDocument(),
    );
    expect(screen.queryByText(en.rotationBanner.rotationReverted)).not.toBeInTheDocument();
  });

  it("recibo reverted: mostra o erro, mantém o banner e libera para tentar de novo", async () => {
    const view = await startRotation();
    receipts[ROTATION_HASH] = RECEIPT_REVERTED;
    view.rerender(<ManageDevices />);

    expect(screen.getByText(en.rotationBanner.rotationReverted)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: en.rotationBanner.confirmButton })).toBeEnabled();
  });

  it("depois de um reverted, a nova tentativa (hash novo) fecha o banner e limpa o erro", async () => {
    const view = await startRotation();
    receipts[ROTATION_HASH] = RECEIPT_REVERTED;
    view.rerender(<ManageDevices />);
    expect(screen.getByText(en.rotationBanner.rotationReverted)).toBeInTheDocument(); // premissa

    await userEvent.click(screen.getByRole("button", { name: en.rotationBanner.confirmButton }));
    await waitFor(() => expect(sendRotation).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(en.rotationBanner.rotationReverted)).not.toBeInTheDocument();

    // 2ª tentativa: hash novo, ainda sem recibo (isSuccess volta a false) e depois success
    rotationHash = ROTATION_HASH_2;
    view.rerender(<ManageDevices />);
    // premissa: sem recibo da 2ª tentativa o banner continua aberto (esperando a carteira)
    expect(screen.getByPlaceholderText(en.rotationBanner.pubkeyPlaceholder)).toBeInTheDocument();
    receipts[ROTATION_HASH_2] = RECEIPT_OK;
    view.rerender(<ManageDevices />);

    // só o efeito de sucesso fecha o banner inteiro (nem o botão "confirmando" nem o Adiar sobram)
    await waitFor(() =>
      expect(
        screen.queryByPlaceholderText(en.rotationBanner.pubkeyPlaceholder),
      ).not.toBeInTheDocument(),
    );
    expect(
      screen.queryByRole("button", { name: en.rotationBanner.postponeButton }),
    ).not.toBeInTheDocument();
  });

  it("carteira recusa a rotação: volta a idle, mostra o erro e deixa Adiar e Confirmar livres", async () => {
    sendRotation.mockImplementationOnce((_args: unknown, opts?: { onError?: (e: Error) => void }) =>
      opts?.onError?.(new Error("User rejected\n\nDetails: ruido do viem")),
    );
    await revokeDeviceA(RECEIPT_OK);
    await userEvent.type(screen.getByPlaceholderText(en.rotationBanner.pubkeyPlaceholder), RAW_PUBKEY_B);
    await userEvent.click(screen.getByRole("button", { name: en.rotationBanner.confirmButton }));
    await waitFor(() => expect(sendRotation).toHaveBeenCalledTimes(1));

    expect(
      await screen.findByText(en.rotationBanner.rotationNotSent.replace("{{error}}", "User rejected")),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: en.rotationBanner.postponeButton })).toBeEnabled();
    expect(screen.getByRole("button", { name: en.rotationBanner.confirmButton })).toBeEnabled();
  });

  it("monta a rotação com a chave crua do device restante e o endereço da conta; erro do lote aparece", async () => {
    vi.mocked(buildRotationBatch).mockRejectedValue(new Error("boom"));
    await revokeDeviceA(RECEIPT_OK);
    await userEvent.type(screen.getByPlaceholderText(en.rotationBanner.pubkeyPlaceholder), RAW_PUBKEY_B);
    await userEvent.click(screen.getByRole("button", { name: en.rotationBanner.confirmButton }));

    expect(
      await screen.findByText(en.rotationBanner.rotationFailed.replace("{{error}}", "Error: boom")),
    ).toBeInTheDocument();
    expect(buildRotationBatch).toHaveBeenCalledWith(
      [{ pubKey: DEVICE_B, rawPubkeyHex: RAW_PUBKEY_B }],
      SMART_ACCOUNT,
    );
    expect(sendRotation).not.toHaveBeenCalled();
  });

  // Revoga A, preenche a chave de B e confirma, sem presumir que a rotação começa.
  async function confirmRotation() {
    await revokeDeviceA(RECEIPT_OK);
    await userEvent.type(screen.getByPlaceholderText(en.rotationBanner.pubkeyPlaceholder), RAW_PUBKEY_B);
    await userEvent.click(screen.getByRole("button", { name: en.rotationBanner.confirmButton }));
  }

  it("aparelho pareado com a rotação pendente: mostra o campo dele e não começa", async () => {
    const DEVICE_C = "0x00000000000000000000000000000000000000c3";
    refetchDevices.mockImplementation(async () => ({ data: [DEVICE_A, DEVICE_B, DEVICE_C], error: null }));

    await confirmRotation();

    await waitFor(() =>
      expect(screen.getAllByPlaceholderText(en.rotationBanner.pubkeyPlaceholder)).toHaveLength(2),
    );
    expect(buildRotationBatch).not.toHaveBeenCalled();
  });

  it("sem rede a releitura falha em vez de pausar", () => {
    render(<ManageDevices />);

    const always = expect.objectContaining({
      query: expect.objectContaining({ networkMode: "always" }),
    });
    expect(useReadContract).toHaveBeenCalledWith(always);
    expect(useReadContracts).toHaveBeenCalledWith(always);
  });

  it("falha na leitura de um aparelho só: não rotaciona e mostra o erro", async () => {
    refetchDeviceDetails.mockImplementation(async () => ({
      data: [device(DEVICE_A, "Phone A", true), { status: "failure", error: new Error("falhou o B") }],
      error: null,
    }));

    await confirmRotation();

    expect(await screen.findByText(/falhou o B/)).toBeInTheDocument();
    expect(buildRotationBatch).not.toHaveBeenCalled();
  });

  it("a lista mudou: preenchida a chave nova, a segunda confirmação rotaciona", async () => {
    const DEVICE_C = "0x00000000000000000000000000000000000000c3";
    refetchDevices.mockImplementation(async () => ({ data: [DEVICE_A, DEVICE_B, DEVICE_C], error: null }));

    await confirmRotation();
    await waitFor(() =>
      expect(screen.getAllByPlaceholderText(en.rotationBanner.pubkeyPlaceholder)).toHaveLength(2),
    );
    await userEvent.type(
      screen.getAllByPlaceholderText(en.rotationBanner.pubkeyPlaceholder)[1],
      RAW_PUBKEY_B,
    );
    await userEvent.click(screen.getByRole("button", { name: en.rotationBanner.confirmButton }));

    await waitFor(() => expect(sendRotation).toHaveBeenCalledTimes(1));
  });

  it("o revogado foi pareado de novo: entra na lista e a rotação não começa", async () => {
    // O contrato repete o endereço registrado de novo.
    refetchDevices.mockImplementation(async () => ({ data: [DEVICE_A, DEVICE_B, DEVICE_A], error: null }));
    refetchDeviceDetails.mockImplementation(async () => {
      const again = device(DEVICE_A, "Phone A");
      again.result.addedAt = 2n;
      return { data: [again, device(DEVICE_B, "Phone B")], error: null };
    });

    await confirmRotation();

    await waitFor(() =>
      expect(screen.getAllByPlaceholderText(en.rotationBanner.pubkeyPlaceholder)).toHaveLength(2),
    );
    expect(buildRotationBatch).not.toHaveBeenCalled();
  });

  it("a rede ainda mostra o recém-revogado como ativo: rotaciona sem ele", async () => {
    refetchDeviceDetails.mockImplementation(async () => ({
      data: [device(DEVICE_A, "Phone A"), device(DEVICE_B, "Phone B")],
      error: null,
    }));

    await confirmRotation();

    await waitFor(() => expect(sendRotation).toHaveBeenCalledTimes(1));
  });

  it("o aparelho que restava foi revogado em outro lugar: fecha o aviso sem rotacionar", async () => {
    refetchDeviceDetails.mockImplementation(async () => ({
      data: [device(DEVICE_A, "Phone A", true), device(DEVICE_B, "Phone B", true)],
      error: null,
    }));

    await confirmRotation();

    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: en.rotationBanner.confirmButton }),
      ).not.toBeInTheDocument(),
    );
    expect(buildRotationBatch).not.toHaveBeenCalled();
  });

  it("a releitura da lista falha: não rotaciona, mostra o erro e deixa adiar", async () => {
    refetchDevices.mockImplementation(async () => ({ data: undefined, error: new Error("sem RPC") }));

    await confirmRotation();

    expect(await screen.findByText(/sem RPC/)).toBeInTheDocument();
    expect(buildRotationBatch).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: en.rotationBanner.postponeButton })).toBeEnabled();
  });

  it("avisa quem hospeda a tela quando a rotação fica pendente e quando deixa de ficar", async () => {
    const pending = vi.fn();
    const view = render(<ManageDevices onRotationPendingChange={pending} />);
    expect(pending).toHaveBeenLastCalledWith(false);

    await userEvent.click(screen.getAllByRole("button", { name: deviceListEn.actions.revoke })[0]);
    receipts[REVOKE_HASH] = RECEIPT_OK;
    view.rerender(<ManageDevices onRotationPendingChange={pending} />);
    expect(pending).toHaveBeenLastCalledWith(true);

    await userEvent.click(screen.getByRole("button", { name: en.rotationBanner.postponeButton }));
    expect(pending).toHaveBeenLastCalledWith(false);
  });

  it("documento que não deu para obter: diz o nome e que a chave não foi rotacionada", async () => {
    vi.mocked(buildRotationBatch).mockRejectedValue("DOCUMENT_UNAVAILABLE:Escritura & <casa>");
    vi.mocked(rotationFailureKey).mockReturnValueOnce("documentUnavailable" as never);
    vi.mocked(unavailableDocumentName).mockReturnValueOnce("Escritura & <casa>" as never);
    await revokeDeviceA(RECEIPT_OK);
    await userEvent.type(screen.getByPlaceholderText(en.rotationBanner.pubkeyPlaceholder), RAW_PUBKEY_B);
    await userEvent.click(screen.getByRole("button", { name: en.rotationBanner.confirmButton }));

    expect(
      await screen.findByText(
        en.rotationBanner.documentUnavailable.replace("{{name}}", () => "Escritura & <casa>"),
      ),
    ).toBeInTheDocument();
    expect(sendRotation).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: en.rotationBanner.confirmButton })).toBeEnabled();
  });
});

describe("ManageDevices: estados presos e silenciosos (P120)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupMocks();
    vi.mocked(buildRotationBatch).mockResolvedValue({ dest: [], value: [], func: [] } as never);
  });

  const revokeButton = () => screen.getAllByRole("button", { name: deviceListEn.actions.revoke })[0];

  it("revogação: carteira recusa, mostra o erro (1ª linha) e deixa tentar de novo", async () => {
    sendRevoke.mockImplementationOnce((_args: unknown, opts?: { onError?: (e: Error) => void }) =>
      opts?.onError?.(new Error("User rejected\n\nDetails: ruido do viem")),
    );
    render(<ManageDevices />);
    await userEvent.click(revokeButton());
    expect(sendRevoke).toHaveBeenCalledTimes(1); // premissa

    expect(
      await screen.findByText(en.revokeNotSent.replace("{{error}}", "User rejected")),
    ).toBeInTheDocument();

    await userEvent.click(revokeButton());
    expect(sendRevoke).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(en.revokeNotSent.replace("{{error}}", "User rejected"))).not
      .toBeInTheDocument();
  });

  it("revogação: resultado desconhecido mostra o texto, relê a lista e não abre o banner de rotação", async () => {
    await revokeDeviceA(RECEIPT_UNKNOWN);

    expect(
      screen.getByText(en.revokeReceiptFailed.replace("{{error}}", "timeout")),
    ).toBeInTheDocument();
    expect(invalidateQueries).toHaveBeenCalled(); // o texto manda conferir a lista: ela tem de estar fresca
    expect(
      screen.queryByRole("button", { name: en.rotationBanner.confirmButton }),
    ).not.toBeInTheDocument();
  });

  it("rotação: resultado desconhecido volta a idle, mostra o erro e libera Adiar e Confirmar", async () => {
    const view = await startRotation();
    receipts[ROTATION_HASH] = RECEIPT_UNKNOWN;
    view.rerender(<ManageDevices />);

    expect(
      screen.getByText(en.rotationBanner.rotationReceiptFailed.replace("{{error}}", "timeout")),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: en.rotationBanner.postponeButton })).toBeEnabled();
    expect(screen.getByRole("button", { name: en.rotationBanner.confirmButton })).toBeEnabled();
  });

  it("reautorização: recibo reverted mostra o erro e o aviso de reautorização continua", async () => {
    authorized = [false, true];
    const view = render(<ManageDevices />);
    const reauthButton = en.reauthBanner.confirmButton_one.replace("{{count}}", "1");
    await userEvent.click(screen.getByRole("button", { name: reauthButton }));
    expect(sendReauthorize).toHaveBeenCalledTimes(1); // premissa
    receipts[REAUTH_HASH] = RECEIPT_REVERTED;
    view.rerender(<ManageDevices />);

    expect(screen.getByText(en.reauthBanner.reverted)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: reauthButton })).toBeInTheDocument();
    // a lista pode estar velha (ex.: já reautorizado em outro lugar): "tentar de novo" reverteria sempre
    expect(invalidateQueries).toHaveBeenCalled();
    expect(refetchAuthorized).toHaveBeenCalled();
  });

  it("reautorização: erro de envio mostra só a 1ª linha, e mensagem vazia vira texto fixo", async () => {
    authorized = [false, true];
    reauthWriteError = new Error("User rejected\n\nDetails: ruido do viem");
    const view = render(<ManageDevices />);
    expect(screen.getByText("User rejected")).toBeInTheDocument();

    reauthWriteError = new Error("");
    view.rerender(<ManageDevices />);
    expect(screen.getByText("unknown error")).toBeInTheDocument();
  });

  it("reautorização: enquanto confirma, o botão mostra a espera e fica desabilitado", async () => {
    authorized = [false, true];
    const view = render(<ManageDevices />);
    await userEvent.click(
      screen.getByRole("button", { name: en.reauthBanner.confirmButton_one.replace("{{count}}", "1") }),
    );
    receipts[REAUTH_HASH] = { status: "pending" };
    view.rerender(<ManageDevices />);

    expect(screen.getByRole("button", { name: en.reauthBanner.waitingNetwork })).toBeDisabled();
    expect(refetchAuthorized).not.toHaveBeenCalled(); // pending não é resultado
  });

  it("revogação: enquanto confirma, nada abre nem erra e os botões de revogar ficam desabilitados; depois success abre o banner", async () => {
    const view = render(<ManageDevices />);
    await userEvent.click(revokeButton());
    expect(sendRevoke).toHaveBeenCalledTimes(1); // premissa
    receipts[REVOKE_HASH] = { status: "pending" };
    view.rerender(<ManageDevices />);

    expect(screen.queryByRole("button", { name: en.rotationBanner.confirmButton })).not.toBeInTheDocument();
    expect(invalidateQueries).not.toHaveBeenCalled();
    for (const b of screen.getAllByRole("button", { name: deviceListEn.actions.revoke })) {
      expect(b).toBeDisabled();
    }

    receipts[REVOKE_HASH] = RECEIPT_OK;
    view.rerender(<ManageDevices />);
    expect(screen.getByRole("button", { name: en.rotationBanner.confirmButton })).toBeInTheDocument();
  });

  it("revogação: depois de um revert, um resultado success do mesmo hash não abre o banner (a tentativa já foi encerrada)", async () => {
    const view = await revokeDeviceA(RECEIPT_REVERTED);
    expect(screen.getByText(en.revokeReverted)).toBeInTheDocument(); // premissa

    receipts[REVOKE_HASH] = { status: "pending" };
    view.rerender(<ManageDevices />);
    receipts[REVOKE_HASH] = RECEIPT_OK;
    view.rerender(<ManageDevices />);

    expect(screen.queryByRole("button", { name: en.rotationBanner.confirmButton })).not.toBeInTheDocument();
  });

  it("revogação: uma 2ª revogação, com o hash zerado pelo mutate, não abre o banner antes do recibo", async () => {
    const view = await revokeDeviceA(RECEIPT_OK);
    expect(screen.getByRole("button", { name: en.rotationBanner.confirmButton })).toBeInTheDocument(); // premissa
    await userEvent.click(screen.getByRole("button", { name: en.rotationBanner.postponeButton }));
    expect(screen.queryByRole("button", { name: en.rotationBanner.confirmButton })).not.toBeInTheDocument(); // premissa
    invalidateQueries.mockClear();

    await userEvent.click(revokeButton());
    expect(sendRevoke).toHaveBeenCalledTimes(2); // premissa
    revokeHash = undefined; // o mutate zera `data`: o resultado do hash antigo some (idle)
    view.rerender(<ManageDevices />);

    expect(screen.queryByRole("button", { name: en.rotationBanner.confirmButton })).not.toBeInTheDocument();
    expect(invalidateQueries).not.toHaveBeenCalled();
  });

  it("revogação: depois de um resultado desconhecido, o mesmo hash volta a pending e chega success: abre o banner e apaga o aviso", async () => {
    const view = await revokeDeviceA(RECEIPT_UNKNOWN);
    const aviso = en.revokeReceiptFailed.replace("{{error}}", "timeout");
    expect(screen.getByText(aviso)).toBeInTheDocument(); // premissa
    expect(screen.queryByRole("button", { name: en.rotationBanner.confirmButton })).not.toBeInTheDocument(); // premissa

    receipts[REVOKE_HASH] = { status: "pending" };
    view.rerender(<ManageDevices />);
    receipts[REVOKE_HASH] = RECEIPT_OK;
    view.rerender(<ManageDevices />);

    expect(screen.getByRole("button", { name: en.rotationBanner.confirmButton })).toBeInTheDocument();
    expect(screen.queryByText(aviso)).not.toBeInTheDocument();
  });

  it("revogação: carteira recusa e depois chega um resultado success de hash antigo: não abre o banner", async () => {
    sendRevoke.mockImplementationOnce((_args: unknown, opts?: { onError?: (e: Error) => void }) =>
      opts?.onError?.(new Error("User rejected")),
    );
    const view = render(<ManageDevices />);
    await userEvent.click(revokeButton());
    expect(
      await screen.findByText(en.revokeNotSent.replace("{{error}}", "User rejected")),
    ).toBeInTheDocument(); // premissa

    receipts[REVOKE_HASH] = RECEIPT_OK;
    view.rerender(<ManageDevices />);

    expect(screen.queryByRole("button", { name: en.rotationBanner.confirmButton })).not.toBeInTheDocument();
  });

  it("reautorização: a nota some com o aviso e não volta com um aviso futuro", async () => {
    authorized = [false, true];
    const view = render(<ManageDevices />);
    const reauthButton = en.reauthBanner.confirmButton_one.replace("{{count}}", "1");
    await userEvent.click(screen.getByRole("button", { name: reauthButton }));
    receipts[REAUTH_HASH] = RECEIPT_REVERTED;
    view.rerender(<ManageDevices />);
    expect(screen.getByText(en.reauthBanner.reverted)).toBeInTheDocument(); // premissa

    authorized = [true, true]; // a lista relida mostra tudo autorizado: o aviso some
    view.rerender(<ManageDevices />);
    authorized = [false, true]; // outro device precisa de reautorização depois
    view.rerender(<ManageDevices />);

    expect(screen.getByRole("button", { name: reauthButton })).toBeInTheDocument(); // premissa: o aviso voltou
    expect(screen.queryByText(en.reauthBanner.reverted)).not.toBeInTheDocument();
  });

  it("reautorização: resultado desconhecido mostra o texto e relê a lista", async () => {
    authorized = [false, true];
    const view = render(<ManageDevices />);
    const reauthButton = en.reauthBanner.confirmButton_one.replace("{{count}}", "1");
    await userEvent.click(screen.getByRole("button", { name: reauthButton }));
    expect(sendReauthorize).toHaveBeenCalledTimes(1); // premissa
    receipts[REAUTH_HASH] = RECEIPT_UNKNOWN;
    view.rerender(<ManageDevices />);

    expect(
      screen.getByText(en.reauthBanner.receiptUnknown.replace("{{error}}", "timeout")),
    ).toBeInTheDocument();
    expect(invalidateQueries).toHaveBeenCalled();
  });

  it("reautorização: nova tentativa apaga o texto do resultado anterior", async () => {
    authorized = [false, true];
    const view = render(<ManageDevices />);
    const reauthButton = en.reauthBanner.confirmButton_one.replace("{{count}}", "1");
    await userEvent.click(screen.getByRole("button", { name: reauthButton }));
    receipts[REAUTH_HASH] = RECEIPT_REVERTED;
    view.rerender(<ManageDevices />);
    expect(screen.getByText(en.reauthBanner.reverted)).toBeInTheDocument(); // premissa

    delete receipts[REAUTH_HASH]; // a 2ª tentativa começa sem resultado
    await userEvent.click(screen.getByRole("button", { name: reauthButton }));
    expect(sendReauthorize).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(en.reauthBanner.reverted)).not.toBeInTheDocument();
  });

  it("reautorização: recibo success não mostra erro e relê a lista (controle)", async () => {
    authorized = [false, true];
    const view = render(<ManageDevices />);
    const reauthButton = en.reauthBanner.confirmButton_one.replace("{{count}}", "1");
    await userEvent.click(screen.getByRole("button", { name: reauthButton }));
    expect(sendReauthorize).toHaveBeenCalledTimes(1); // premissa
    receipts[REAUTH_HASH] = RECEIPT_OK;
    view.rerender(<ManageDevices />);

    expect(screen.queryByText(en.reauthBanner.reverted)).not.toBeInTheDocument();
    expect(invalidateQueries).toHaveBeenCalled();
  });
});

describe("ManageDevices: revogação com resultado desconhecido que valeu (P120, rotação devida)", () => {
  const POLL_MS = 15_000;
  const WINDOW_MS = 180_000;
  const unknownText = () => en.revokeReceiptFailed.replace("{{error}}", "timeout");
  const rotationConfirm = () => screen.queryByRole("button", { name: en.rotationBanner.confirmButton });

  beforeEach(() => {
    vi.clearAllMocks();
    setupMocks();
    vi.mocked(buildRotationBatch).mockResolvedValue({ dest: [], value: [], func: [] } as never);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Revoga o device A (índice 0) com timers reais (o `userEvent` trava com o relógio falso do
  // vitest) e só então liga o relógio falso: a releitura nasce no efeito do `unknown`, depois dele.
  async function revokeAThenUnknown() {
    const view = render(<ManageDevices />);
    await userEvent.click(screen.getAllByRole("button", { name: deviceListEn.actions.revoke })[0]);
    expect(sendRevoke).toHaveBeenCalledTimes(1); // premissa: a revogação foi enviada
    vi.useFakeTimers();
    receipts[REVOKE_HASH] = RECEIPT_UNKNOWN;
    view.rerender(<ManageDevices />);
    expect(screen.getByText(unknownText())).toBeInTheDocument(); // premissa: o aviso está na tela
    expect(rotationConfirm()).not.toBeInTheDocument(); // premissa: nenhum banner ainda
    return view;
  }

  it("a lista relida mostra o device revogado: abre o banner de rotação para os restantes e apaga o erro", async () => {
    const view = await revokeAThenUnknown();

    deviceARevoked = true;
    view.rerender(<ManageDevices />);

    expect(rotationConfirm()).toBeInTheDocument();
    expect(screen.getAllByPlaceholderText(en.rotationBanner.pubkeyPlaceholder)).toHaveLength(1); // só o B
    expect(screen.queryByText(unknownText())).not.toBeInTheDocument();
  });

  it("a lista continua sem mostrar a revogação: não abre o banner e relê a lista a cada 15 s", async () => {
    await revokeAThenUnknown();
    refetchDevices.mockClear();
    refetchDeviceDetails.mockClear();

    await act(async () => { vi.advanceTimersByTime(POLL_MS); });
    expect(refetchDevices).toHaveBeenCalledTimes(1);
    expect(refetchDeviceDetails).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(POLL_MS); });
    expect(refetchDevices).toHaveBeenCalledTimes(2);

    expect(rotationConfirm()).not.toBeInTheDocument();
    expect(screen.getByText(unknownText())).toBeInTheDocument();
  });

  it("o recibo do mesmo hash chega como success depois: abre o banner sem depender da lista", async () => {
    const view = await revokeAThenUnknown();

    receipts[REVOKE_HASH] = RECEIPT_OK;
    view.rerender(<ManageDevices />);

    expect(rotationConfirm()).toBeInTheDocument();
    expect(screen.queryByText(unknownText())).not.toBeInTheDocument();
  });

  it("para de reler a lista depois de 180 s", async () => {
    await revokeAThenUnknown();
    refetchDevices.mockClear();

    await act(async () => { vi.advanceTimersByTime(WINDOW_MS); });
    const aposJanela = refetchDevices.mock.calls.length;
    expect(aposJanela).toBeGreaterThan(0); // premissa: houve releitura dentro da janela

    await act(async () => { vi.advanceTimersByTime(4 * POLL_MS); });
    expect(refetchDevices).toHaveBeenCalledTimes(aposJanela);
  });

  it("revogar outro device zera a pendência: a lista mostrando o primeiro revogado depois não abre banner", async () => {
    const view = await revokeAThenUnknown();

    fireEvent.click(screen.getAllByRole("button", { name: deviceListEn.actions.revoke })[1]);
    expect(sendRevoke).toHaveBeenCalledTimes(2); // premissa: a 2ª revogação foi enviada
    deviceARevoked = true;
    view.rerender(<ManageDevices />);

    expect(rotationConfirm()).not.toBeInTheDocument();
  });

  it("passados 180 s: troca o aviso por 'a espera acabou' e uma lista que depois mostra o device revogado não abre banner", async () => {
    const view = await revokeAThenUnknown();

    await act(async () => { vi.advanceTimersByTime(WINDOW_MS); });
    expect(screen.getByText(en.revokeWindowEnded)).toBeInTheDocument();
    expect(screen.queryByText(unknownText())).not.toBeInTheDocument();

    deviceARevoked = true;
    view.rerender(<ManageDevices />);
    receipts[REVOKE_HASH] = RECEIPT_OK;
    view.rerender(<ManageDevices />);

    expect(rotationConfirm()).not.toBeInTheDocument();
  });

  it("unknown e depois reverted: limpa a espera, para a releitura e a lista revogada não abre banner", async () => {
    const view = await revokeAThenUnknown();

    receipts[REVOKE_HASH] = RECEIPT_REVERTED;
    view.rerender(<ManageDevices />);
    expect(screen.getByText(en.revokeReverted)).toBeInTheDocument(); // premissa: o revert foi tratado
    refetchDevices.mockClear();
    deviceARevoked = true;
    view.rerender(<ManageDevices />);
    await act(async () => { vi.advanceTimersByTime(2 * POLL_MS); });

    expect(rotationConfirm()).not.toBeInTheDocument();
    expect(refetchDevices).not.toHaveBeenCalled();
  });

  it("banner aberto pela lista: a espera acaba e passados 180 s o aviso 'a espera acabou' não aparece nem a releitura volta", async () => {
    const view = await revokeAThenUnknown();
    deviceARevoked = true;
    view.rerender(<ManageDevices />);
    expect(rotationConfirm()).toBeInTheDocument(); // premissa: o banner abriu
    refetchDevices.mockClear();

    await act(async () => { vi.advanceTimersByTime(WINDOW_MS + POLL_MS); });

    expect(screen.queryByText(en.revokeWindowEnded)).not.toBeInTheDocument();
    expect(rotationConfirm()).toBeInTheDocument();
    expect(refetchDevices).not.toHaveBeenCalled();
  });

  it("aos 170 s a espera ainda vale: o aviso segue na tela e a lista revogada abre o banner", async () => {
    const view = await revokeAThenUnknown();

    await act(async () => { vi.advanceTimersByTime(170_000); });
    expect(screen.getByText(unknownText())).toBeInTheDocument(); // premissa: ainda dentro da janela
    deviceARevoked = true;
    view.rerender(<ManageDevices />);

    expect(rotationConfirm()).toBeInTheDocument();
  });

  it("leitura parcial (a de outro device falhou): não oferece a rotação até a lista vir completa", async () => {
    const view = await revokeAThenUnknown();

    deviceARevoked = true;
    deviceBReadFails = true;
    view.rerender(<ManageDevices />);
    expect(rotationConfirm()).not.toBeInTheDocument();

    deviceBReadFails = false;
    view.rerender(<ManageDevices />);
    expect(rotationConfirm()).toBeInTheDocument();
    expect(screen.getAllByPlaceholderText(en.rotationBanner.pubkeyPlaceholder)).toHaveLength(1);
  });

  it("device já revogado na lista, sem tentativa desconhecida nesta execução: não abre banner (caracterização)", () => {
    deviceARevoked = true;
    render(<ManageDevices />);

    expect(screen.getByText("Phone A")).toBeInTheDocument(); // premissa: a tela carregou a lista
    expect(rotationConfirm()).not.toBeInTheDocument();
  });

  // Medição do P163 (temporária): o 1º teste deixa o timer real de 3 s pendente e o 2º
  // espera mais que isso em tempo real, como um runner lento.
  const realSetTimeout = globalThis.setTimeout;

  it("medição P163, parte 1: uma revogação com sucesso deixa a releitura agendada", async () => {
    await revokeDeviceA(RECEIPT_OK);
  });

  it("medição P163, parte 2: o timer de outro teste não conta neste", async () => {
    await revokeAThenUnknown();
    refetchDevices.mockClear();
    await new Promise((resolve) => realSetTimeout(resolve, 3_500));
    expect(refetchDevices).toHaveBeenCalledTimes(0);
  });

  it("desmontar o componente para a releitura", async () => {
    const view = await revokeAThenUnknown();
    refetchDevices.mockClear();
    await act(async () => { vi.advanceTimersByTime(POLL_MS); });
    expect(refetchDevices).toHaveBeenCalledTimes(1); // premissa: a releitura estava rodando

    view.unmount();
    await act(async () => { vi.advanceTimersByTime(4 * POLL_MS); });

    expect(refetchDevices).toHaveBeenCalledTimes(1);
  });
});
