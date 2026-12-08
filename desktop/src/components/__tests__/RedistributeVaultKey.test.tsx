import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RedistributeVaultKey } from "../RedistributeVaultKey";
import en from "../../i18n/locales/en/redistributeVaultKey.json";
import ptBR from "../../i18n/locales/pt-BR/redistributeVaultKey.json";
import es from "../../i18n/locales/es/redistributeVaultKey.json";
import zhCN from "../../i18n/locales/zh-CN/redistributeVaultKey.json";
import type { DeviceInfo } from "../../types";

vi.mock("wagmi", () => ({
  useAccount: vi.fn(),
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

import { invoke } from "@tauri-apps/api/core";
import { useAccount, useWriteContract } from "wagmi";
import { useTxOutcome, type TxOutcome } from "../../hooks/useTxOutcome";
import { useWalletModal } from "../../contexts/WalletModalContext";
import { useIdentity } from "../../contexts/IdentityContext";
import { buildAccountCalls } from "../../utils/buildAccountCalls";

const SMART_ACCOUNT = "0x3333333333333333333333333333333333333333" as const;
const TX_HASH = `0x${"ab".repeat(32)}` as const;
const DEVICE_REVOKED = "0x00000000000000000000000000000000000000a1";
const DEVICE_B = "0x00000000000000000000000000000000000000b2";
const DEVICE_C = "0x00000000000000000000000000000000000000c3";
const RAW_PUBKEY = `0x04${"cd".repeat(64)}`;
// `invoke` devolve base64 de [1, 2, 3]: o componente o converte para "0x010203".
const BLOB_B64 = "AQID";
const BLOB_HEX = "0x010203";

const DEVICES: DeviceInfo[] = [
  { identityId: 1n, pubKey: DEVICE_REVOKED, label: "Old", addedAt: 1n, revoked: true, exists: true },
  { identityId: 1n, pubKey: DEVICE_B, label: "Laptop", addedAt: 1n, revoked: false, exists: true },
  { identityId: 1n, pubKey: DEVICE_C, label: "Phone", addedAt: 1n, revoked: false, exists: true },
];

// Estado que o wagmi/`useTxOutcome` entregam; os testes o mudam e re-renderizam.
let writeData: `0x${string}` | undefined;
let outcome: TxOutcome;
const sendUpdate = vi.fn();
const resetWrite = vi.fn();

function setupMocks() {
  writeData = undefined;
  outcome = { status: "idle" };

  vi.mocked(useAccount).mockReturnValue({ isConnected: true } as ReturnType<typeof useAccount>);
  vi.mocked(useWalletModal).mockReturnValue({ openConnectModal: vi.fn() });
  vi.mocked(useIdentity).mockReturnValue({
    username: "testuser",
    identityId: 1n,
    smartAccountAddress: SMART_ACCOUNT,
  });
  vi.mocked(invoke).mockResolvedValue(BLOB_B64);
  vi.mocked(useWriteContract).mockImplementation(
    () =>
      ({
        writeContract: sendUpdate,
        data: writeData,
        isPending: false,
        reset: resetWrite,
      }) as unknown as ReturnType<typeof useWriteContract>,
  );
  vi.mocked(useTxOutcome).mockImplementation((hash) => (hash ? outcome : { status: "idle" }));
}

function renderRedistribute() {
  return render(<RedistributeVaultKey devices={DEVICES} />);
}

function deliver(view: ReturnType<typeof renderRedistribute>, next: TxOutcome) {
  writeData = TX_HASH;
  outcome = next;
  view.rerender(<RedistributeVaultKey devices={DEVICES} />);
}

const sendButton = () => screen.getByRole("button", { name: en.sendCurrentKey });
const unknownText = () => en.receiptUnknown.replace("{{error}}", "timeout");

// Abre o painel, escolhe o 3º device da lista (o 1º está revogado e o 2º é o que a fixture poria
// primeiro) e envia: a carteira já recebeu o `writeContract`.
async function sendKeyToDeviceC() {
  setupMocks();
  const view = renderRedistribute();
  await userEvent.click(screen.getByRole("button", { name: en.toggleButton }));
  await userEvent.selectOptions(screen.getByRole("combobox"), DEVICE_C);
  await userEvent.type(screen.getByPlaceholderText("0x03... or 0x04..."), RAW_PUBKEY);
  await userEvent.click(sendButton());
  await waitFor(() => expect(sendUpdate).toHaveBeenCalledTimes(1)); // premissa: o envio chegou à carteira
  return view;
}

describe("RedistributeVaultKey (P120)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("envia a chave cifrada ao device escolhido, e não ao primeiro da lista", async () => {
    await sendKeyToDeviceC();

    expect(invoke).toHaveBeenCalledWith("encrypt_vault_key_for_device", { devicePubkeyHex: RAW_PUBKEY });
    expect(buildAccountCalls).toHaveBeenCalledWith([
      expect.objectContaining({ functionName: "updateDeviceVaultKey", args: [DEVICE_C, BLOB_HEX] }),
    ]);
    expect(sendUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ address: SMART_ACCOUNT, functionName: "executeBatch" }),
    );
  });

  it("recibo pending: o botão mostra 'aguardando a rede' e fica desabilitado (controle)", async () => {
    const view = await sendKeyToDeviceC();

    deliver(view, { status: "pending" });

    expect(screen.getByRole("button", { name: en.waitingForNetwork })).toBeDisabled();
  });

  it("recibo success: mostra 'chave enviada' (caracterização)", async () => {
    const view = await sendKeyToDeviceC();
    expect(screen.queryByText(en.keySent)).not.toBeInTheDocument(); // premissa

    deliver(view, { status: "success" });

    expect(screen.getByText(en.keySent)).toBeInTheDocument();
  });

  it("recibo reverted: diz que esta tentativa não atualizou a chave do device", async () => {
    const view = await sendKeyToDeviceC();
    expect(screen.queryByText(en.reverted)).not.toBeInTheDocument(); // premissa

    deliver(view, { status: "reverted" });

    expect(screen.getByText(en.reverted)).toBeInTheDocument();
  });

  it("recibo reverted: não mostra 'chave enviada'", async () => {
    const view = await sendKeyToDeviceC();

    deliver(view, { status: "reverted" });

    expect(screen.getByText(en.reverted)).toBeInTheDocument(); // premissa: o recibo chegou à tela
    expect(screen.queryByText(en.keySent)).not.toBeInTheDocument();
  });

  it("reverted, reenviar: manda o mesmo envio de novo e o aviso some quando o hash zera", async () => {
    const view = await sendKeyToDeviceC();
    const firstSend = sendUpdate.mock.calls[0][0];
    deliver(view, { status: "reverted" });
    expect(screen.getByText(en.reverted)).toBeInTheDocument(); // premissa
    expect(sendButton()).toBeEnabled();
    expect(screen.getByRole("combobox")).toBeEnabled();

    await userEvent.click(sendButton());
    await waitFor(() => expect(sendUpdate).toHaveBeenCalledTimes(2));
    writeData = undefined; // como o `reset`/`mutate` do wagmi: zera `data` ao enviar de novo
    outcome = { status: "idle" };
    view.rerender(<RedistributeVaultKey devices={DEVICES} />);

    expect(sendUpdate.mock.calls[1][0]).toEqual(firstSend);
    expect(screen.queryByText(en.reverted)).not.toBeInTheDocument();
  });

  it("recibo unknown: mostra o aviso com o erro", async () => {
    const view = await sendKeyToDeviceC();

    deliver(view, { status: "unknown", error: "timeout" });

    expect(screen.getByText(unknownText())).toBeInTheDocument();
  });

  it("recibo unknown: mostra o hash da transação", async () => {
    const view = await sendKeyToDeviceC();

    deliver(view, { status: "unknown", error: "timeout" });

    expect(screen.getByText(TX_HASH)).toBeInTheDocument();
  });

  it("recibo unknown: o botão de enviar e os campos seguem habilitados", async () => {
    const view = await sendKeyToDeviceC();

    deliver(view, { status: "unknown", error: "timeout" });

    expect(screen.getByText(unknownText())).toBeInTheDocument(); // premissa: o recibo chegou à tela
    expect(sendButton()).toBeEnabled();
    expect(screen.getByRole("combobox")).toBeEnabled();
    expect(screen.getByPlaceholderText("0x03... or 0x04...")).toBeEnabled();
  });

  it("unknown e depois success do mesmo hash: o aviso some e mostra 'chave enviada'", async () => {
    const view = await sendKeyToDeviceC();
    deliver(view, { status: "unknown", error: "timeout" });
    expect(screen.getByText(unknownText())).toBeInTheDocument(); // premissa

    deliver(view, { status: "success" });

    expect(screen.queryByText(unknownText())).not.toBeInTheDocument();
    expect(screen.getByText(en.keySent)).toBeInTheDocument();
  });
});

// Lê o texto direto do JSON, sem wagmi nem componente: prova o que a pessoa lê, não que o wagmi
// produz o estado (mock, não prova o produto). Causas: DeviceRegistry.sol:264 e :267-268; no caminho
// `executeBatch`, TruthIDAccount.sol:331-334 (`NotAuthorized`) vem antes da chamada interna.
describe("RedistributeVaultKey: texto do revert (P120)", () => {
  type Trechos = { texto: string; causas: string[]; fechamento: string; minerada: [string, string] };
  const idiomas: Record<string, Trechos> = {
    en: {
      texto: en.reverted,
      causas: [
        "the device having been revoked in the meantime",
        "the connected wallet not being authorized on this account",
        "this account not controlling the device",
      ],
      fechamento: "Check these causes before sending it again.",
      minerada: [en.receiptUnknown, "the transaction may still be mined later"],
    },
    "pt-BR": {
      texto: ptBR.reverted,
      causas: [
        "o dispositivo ter sido revogado nesse meio-tempo",
        "a wallet conectada não estar autorizada nesta conta",
        "esta conta não controlar o dispositivo",
      ],
      fechamento: "Confira essas causas antes de enviar de novo.",
      minerada: [ptBR.receiptUnknown, "a transação ainda pode ser minerada depois"],
    },
    es: {
      texto: es.reverted,
      causas: [
        "que el dispositivo se haya revocado entretanto",
        "que la wallet conectada no esté autorizada en esta cuenta",
        "que esta cuenta no controle el dispositivo",
      ],
      fechamento: "Revisa estas causas antes de enviarla de nuevo.",
      minerada: [es.receiptUnknown, "la transacción aún puede ser minada más tarde"],
    },
    "zh-CN": {
      texto: zhCN.reverted,
      causas: ["该设备在此期间被撤销", "当前连接的钱包未被授权操作此账户", "此账户不控制该设备"],
      fechamento: "重新发送前请先排查这些原因。",
      minerada: [zhCN.receiptUnknown, "该交易之后仍可能被打包"],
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

  it("cada idioma fecha o revert mandando conferir as causas antes de enviar de novo", () => {
    expect(faltando((t) => [[t.texto, t.fechamento]])).toEqual([]);
  });

  it("cada idioma diz do resultado desconhecido só o que a cadeia pode fazer, não a tela", () => {
    expect(faltando((t) => [t.minerada])).toEqual([]);
  });
});
