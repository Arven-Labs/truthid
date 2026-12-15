import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { PairDevice } from "../PairDevice";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("wagmi", () => ({
  useAccount: vi.fn(),
  useWriteContract: vi.fn(),
}));

// O estado real do wagmi (revert como `isError`, tx substituída como recibo de outro hash) é provado
// em hooks/__tests__/useTxOutcome.test.ts: aqui o hook é mockado e os testes de recibo provam só que a
// tela reage a cada estado, não que o wagmi o produz.
vi.mock("../../hooks/useTxOutcome", () => ({
  useTxOutcome: vi.fn(),
}));

vi.mock("../../contexts/WalletModalContext", () => ({
  useWalletModal: vi.fn(),
}));

vi.mock("../../contexts/IdentityContext", () => ({
  useIdentity: vi.fn(),
}));

// Fragmentos reais (não vazios) — PairDevice chama `encodeFunctionData` de
// verdade (viem não é mockado), então o ABI mockado precisa bater com as
// funções usadas ou a codificação falha.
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

import { useAccount, useWriteContract } from "wagmi";
import { invoke } from "@tauri-apps/api/core";
import { useWalletModal } from "../../contexts/WalletModalContext";
import { useIdentity } from "../../contexts/IdentityContext";
import { useTxOutcome, type TxOutcome } from "../../hooks/useTxOutcome";
import enPair from "../../i18n/locales/en/pairDevice.json";
import ptPair from "../../i18n/locales/pt-BR/pairDevice.json";
import esPair from "../../i18n/locales/es/pairDevice.json";
import zhPair from "../../i18n/locales/zh-CN/pairDevice.json";

// Valid 40-hex Ethereum address (all lowercase passes isAddress)
const VALID_ADDRESS = "0x1111111111111111111111111111111111111111";
const ENCRYPTION_KEY = "0x04" + "ab".repeat(64);
const SMART_ACCOUNT_ADDRESS = "0x3333333333333333333333333333333333333333" as const;

function setupMocks({
  isConnected = true,
  mockWriteContract = vi.fn(),
  mockOpenConnectModal = vi.fn(),
}: {
  isConnected?: boolean;
  mockWriteContract?: ReturnType<typeof vi.fn>;
  mockOpenConnectModal?: ReturnType<typeof vi.fn>;
} = {}) {
  vi.mocked(useAccount).mockReturnValue({
    // All-digit address: no checksum letters → always valid in EIP-55
    address: "0x2222222222222222222222222222222222222222" as `0x${string}`,
    isConnected,
  } as ReturnType<typeof useAccount>);

  vi.mocked(useWalletModal).mockReturnValue({
    openConnectModal: mockOpenConnectModal,
  });

  vi.mocked(useIdentity).mockReturnValue({
    username: "testuser",
    identityId: 1n,
    smartAccountAddress: SMART_ACCOUNT_ADDRESS,
  });

  // Both useWriteContract() calls in PairDevice get the same mock
  vi.mocked(useWriteContract).mockReturnValue({
    writeContract: mockWriteContract,
    data: undefined,
    isPending: false,
    isError: false,
    error: null,
    reset: vi.fn(),
  } as ReturnType<typeof useWriteContract>);

  vi.mocked(useTxOutcome).mockReturnValue({ status: "idle" });

  return { mockWriteContract, mockOpenConnectModal };
}

// ── Recibos (P120): estado que `useTxOutcome` entrega; os testes o mudam e re-renderizam ──
// Textos em inglês escritos aqui de propósito: são o contrato do que a pessoa lê.
const COMMIT_HASH = `0x${"c1".repeat(32)}` as `0x${string}`;
const COMMIT_HASH_2 = `0x${"c2".repeat(32)}` as `0x${string}`;
const REGISTER_HASH = `0x${"e1".repeat(32)}` as `0x${string}`;

const COMMIT_REVERTED =
  "The first transaction (1/2) was confirmed on the network but reverted: it did not register anything. Your wallet still paid the network fee for it. If you try again and it fails again, possible causes are: the connected wallet is not the owner of your TruthID account, or an insufficient gas limit.";
const commitUnknown = (error: string) =>
  `The first transaction (1/2) was sent, but its result could not be confirmed (${error}). The second transaction was not sent, so this attempt did not register the device. You can try again.`;
const REGISTER_REVERTED =
  "The second transaction (2/2) was confirmed on the network but reverted: the device was not registered by it. Your wallet still paid the network fee for it. If you try again, both transactions are sent again, with two more network fees, and it may fail again. Some possible causes: the device may already be registered or belong to another identity; the limit of 50 devices may have been reached; or the second transaction may have been sent too early, in which case trying again may work. Check the device list first.";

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
const LOCALES = { en: enPair, "pt-BR": ptPair, es: esPair, "zh-CN": zhPair } as const;
const registerUnknown = (error: string) =>
  `The second transaction (2/2) was sent, but its result could not be confirmed (${error}). The device may or may not have been registered, and the device list on this screen may be out of date. Check the device list and also this transaction in a block explorer before trying again: if the device was already registered, trying again will end in a reverted transaction and cost more network fees.`;

let commitHash: `0x${string}` | undefined;
let registerHash: `0x${string}` | undefined;
let receipts: Record<string, TxOutcome>;
let commitFailure: Error | null;
let registerFailure: Error | null;
let commitDetached: boolean;
let registerDetached: boolean;

// Os dois `useWriteContract()` do PairDevice são chamados nesta ordem, a cada render: commit, register.
function setupReceiptMocks() {
  setupMocks();
  commitHash = undefined;
  registerHash = undefined;
  receipts = {};
  commitFailure = null;
  registerFailure = null;
  commitDetached = false;
  registerDetached = false;
  // Como o `mutate`/`reset` do wagmi: zera o `data` (hash) da escrita. O `reset` também zera o erro e
  // larga a mutação em voo, então um erro que chega depois não aparece (lido pelo revisor em
  // @tanstack/query-core 5.101.0, `mutationObserver.js:43-55`; wagmi 3.7.11 devolve o `reset` do
  // `useMutation`). Não modela `isPending` nem o conector real do Ledger.
  const sendCommit = vi.fn((_call: { args: unknown[] }) => {
    commitHash = undefined;
    commitDetached = false;
  });
  const sendRegister = vi.fn((_call: { args: unknown[] }) => {
    registerHash = undefined;
    registerDetached = false;
  });
  const resetCommit = vi.fn(() => {
    commitHash = undefined;
    commitFailure = null;
    commitDetached = true;
  });
  const resetRegister = vi.fn(() => {
    registerHash = undefined;
    registerFailure = null;
    registerDetached = true;
  });
  let calls = 0;
  vi.mocked(useWriteContract).mockImplementation((() => {
    const isCommit = calls++ % 2 === 0;
    const failure = isCommit ? commitFailure : registerFailure;
    return {
      writeContract: isCommit ? sendCommit : sendRegister,
      data: isCommit ? commitHash : registerHash,
      isPending: false,
      isError: failure !== null,
      error: failure,
      reset: isCommit ? resetCommit : resetRegister,
    };
  }) as unknown as typeof useWriteContract);
  vi.mocked(useTxOutcome).mockImplementation(
    (hash?: string) => (hash && receipts[hash]) || { status: "idle" },
  );
  return { sendCommit, sendRegister, resetCommit, resetRegister };
}

// Erro da escrita (ex.: o Ledger rejeitou): só chega se a mutação não foi largada por um `reset`.
function failWrite(which: "commit" | "register", message: string, redraw: () => void) {
  if (which === "commit" && !commitDetached) commitFailure = new Error(message);
  if (which === "register" && !registerDetached) registerFailure = new Error(message);
  redraw();
}

describe("PairDevice", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("shows the add-device button initially without the form", () => {
    setupMocks();
    render(<PairDevice onDeviceRegistered={vi.fn()} />);

    expect(screen.getByRole("button", { name: "+ Add device" })).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("0x...")).not.toBeInTheDocument();
  });

  it("opens the form when the button is clicked", async () => {
    setupMocks();
    render(<PairDevice onDeviceRegistered={vi.fn()} />);

    await userEvent.click(screen.getByRole("button", { name: "+ Add device" }));

    expect(screen.getByPlaceholderText("0x...")).toBeInTheDocument();
    expect(screen.getByPlaceholderText("ex: iPhone 15 Pro")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Register device" })).toBeInTheDocument();
  });

  it("keeps Register device disabled when both fields are empty", async () => {
    setupMocks();
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "+ Add device" }));

    expect(screen.getByRole("button", { name: "Register device" })).toBeDisabled();
  });

  it("keeps Register device disabled when only label is filled", async () => {
    setupMocks();
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "+ Add device" }));
    await userEvent.type(screen.getByPlaceholderText("ex: iPhone 15 Pro"), "My Phone");

    expect(screen.getByRole("button", { name: "Register device" })).toBeDisabled();
  });

  it("shows invalid address error for a malformed address", async () => {
    setupMocks();
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "+ Add device" }));
    await userEvent.type(screen.getByPlaceholderText("0x..."), "not-an-address");

    expect(screen.getByText("Invalid address.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Register device" })).toBeDisabled();
  });

  it("enables Register device with a valid address and a label", async () => {
    setupMocks();
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "+ Add device" }));
    await userEvent.type(screen.getByPlaceholderText("0x..."), VALID_ADDRESS);
    await userEvent.type(screen.getByPlaceholderText("ex: iPhone 15 Pro"), "My Phone");

    expect(screen.getByRole("button", { name: "Register device" })).toBeEnabled();
  });

  it("closes the form when Cancel is clicked", async () => {
    setupMocks();
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "+ Add device" }));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(screen.queryByPlaceholderText("0x...")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "+ Add device" })).toBeInTheDocument();
  });

  it("opens the wallet modal instead of registering when not connected", async () => {
    const { mockOpenConnectModal } = setupMocks({ isConnected: false });
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "+ Add device" }));
    await userEvent.type(screen.getByPlaceholderText("0x..."), VALID_ADDRESS);
    await userEvent.type(screen.getByPlaceholderText("ex: iPhone 15 Pro"), "My Phone");
    await userEvent.click(screen.getByRole("button", { name: "Register device" }));

    expect(mockOpenConnectModal).toHaveBeenCalledOnce();
  });

  it("calls commitDevice through the smart account's execute when wallet is connected and inputs are valid", async () => {
    const { mockWriteContract } = setupMocks();
    vi.mocked(invoke).mockResolvedValue(btoa("encrypted-vault-key"));
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "+ Add device" }));
    await userEvent.type(screen.getByPlaceholderText("0x..."), VALID_ADDRESS);
    await userEvent.type(screen.getByPlaceholderText("0x03... or 0x04..."), ENCRYPTION_KEY);
    await userEvent.type(screen.getByPlaceholderText("ex: iPhone 15 Pro"), "My Phone");
    await userEvent.click(screen.getByRole("button", { name: "Register device" }));

    // 14.8: msg.sender do DeviceRegistry precisa ser a smart account, então
    // commitDevice não é mais chamado direto — vai embrulhado num execute().
    expect(mockWriteContract).toHaveBeenCalledWith(
      expect.objectContaining({
        address: SMART_ACCOUNT_ADDRESS,
        functionName: "execute",
        args: expect.arrayContaining(["0x0000000000000000000000000000000000000001", 0n]),
      })
    );
  });

  it("re-enables Register device after a commit/reveal error, instead of staying stuck disabled", async () => {
    const { mockWriteContract } = setupMocks();
    vi.mocked(invoke).mockResolvedValue(btoa("encrypted-vault-key"));
    const { rerender } = render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await userEvent.click(screen.getByRole("button", { name: "+ Add device" }));
    await userEvent.type(screen.getByPlaceholderText("0x..."), VALID_ADDRESS);
    await userEvent.type(screen.getByPlaceholderText("0x03... or 0x04..."), ENCRYPTION_KEY);
    await userEvent.type(screen.getByPlaceholderText("ex: iPhone 15 Pro"), "My Phone");
    await userEvent.click(screen.getByRole("button", { name: "Register device" }));

    expect(mockWriteContract).toHaveBeenCalledOnce();

    // Simulate the commit tx reverting on-chain (ex: address already registered)
    vi.mocked(useWriteContract).mockReturnValue({
      writeContract: mockWriteContract,
      data: undefined,
      isPending: false,
      isError: true,
      error: new Error("reverted"),
      reset: vi.fn(),
    } as ReturnType<typeof useWriteContract>);
    rerender(<PairDevice onDeviceRegistered={vi.fn()} />);

    expect(screen.getByRole("button", { name: "Register device" })).toBeEnabled();
  });

  // ── Vault key (P102): nunca registrar um device sem acesso ao Vault em silêncio ──

  async function fillForm({ withKey }: { withKey: boolean }) {
    await userEvent.click(screen.getByRole("button", { name: "+ Add device" }));
    await userEvent.type(screen.getByPlaceholderText("0x..."), VALID_ADDRESS);
    if (withKey) {
      await userEvent.type(screen.getByPlaceholderText("0x03... or 0x04..."), ENCRYPTION_KEY);
    }
    await userEvent.type(screen.getByPlaceholderText("ex: iPhone 15 Pro"), "My Phone");
  }

  it("encrypts the vault key BEFORE sending the commit transaction", async () => {
    const { mockWriteContract } = setupMocks();
    vi.mocked(invoke).mockResolvedValue(btoa("encrypted-vault-key"));
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: true });
    await userEvent.click(screen.getByRole("button", { name: "Register device" }));

    expect(invoke).toHaveBeenCalledWith("encrypt_vault_key_for_device", {
      devicePubkeyHex: ENCRYPTION_KEY,
    });
    expect(mockWriteContract).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("without an encryption key: sends nothing and explains why", async () => {
    const { mockWriteContract } = setupMocks();
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: false });
    await userEvent.click(screen.getByRole("button", { name: "Register device" }));

    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("without access to the Vault");
    expect(screen.getByRole("checkbox")).not.toBeChecked();
  });

  it("encryption fails: sends nothing and shows the real error", async () => {
    const { mockWriteContract } = setupMocks();
    vi.mocked(invoke).mockRejectedValue("Permission denied (os error 13)");
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: true });
    await userEvent.click(screen.getByRole("button", { name: "Register device" }));

    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("Permission denied (os error 13)");
  });

  // P123 11c5: a vault key guardada não é hex; o texto próprio no lugar do erro cru do Rust.
  const VAULT_KEY_INVALID_TEXT =
    "The Vault key stored on this computer is in an invalid format, so it cannot be encrypted for this device. The app did not change it.";

  // O Tauri rejeita com a string pura; a 2ª variante (prefixo) só prova que a regex não tem âncora.
  it.each(["the vault key is not valid hex", "Error: the vault key is not valid hex"])(
    "stored vault key not hex (%j): sends nothing and shows the fixed text, not the raw error",
    async (rejection) => {
      const { mockWriteContract } = setupMocks();
      vi.mocked(invoke).mockRejectedValue(rejection);
      render(<PairDevice onDeviceRegistered={vi.fn()} />);
      await fillForm({ withKey: true });
      await userEvent.click(screen.getByRole("button", { name: "Register device" }));

      expect(mockWriteContract).not.toHaveBeenCalled();
      const alert = screen.getByRole("alert");
      expect(alert).toHaveTextContent(VAULT_KEY_INVALID_TEXT);
      expect(alert).not.toHaveTextContent("not valid hex");
    },
  );

  it("a not-hex vault key still lets the user pair anyway after ticking the box", async () => {
    const { mockWriteContract } = setupMocks();
    vi.mocked(invoke).mockRejectedValue("the vault key is not valid hex");
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: true });
    await userEvent.click(screen.getByRole("button", { name: "Register device" }));
    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(VAULT_KEY_INVALID_TEXT);

    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(screen.getByRole("button", { name: "Register device" }));

    expect(mockWriteContract).toHaveBeenCalledOnce();
  });

  // P123 11c5 (checkbox): com a chave guardada não-hex o reenvio em "Redistribute vault key" usa o
  // mesmo comando e também falha; o rótulo não pode prometê-lo. (a') Nos outros erros da cifra (leitura
  // da chave, sem chave da carteira) o reenvio falha igual: rótulo neutro. Sem chave de criptografia do
  // aparelho o reenvio é possível, e o rótulo é o de sempre.
  const ALLOW_LABEL =
    'Register anyway, without Vault access (you can send the key later with "Redistribute vault key")';
  const ALLOW_LABEL_INVALID_KEY =
    'Register anyway, without Vault access. While the stored key stays invalid, sending the key later with "Redistribute vault key" also fails.';
  const ALLOW_LABEL_FAILED =
    'Register anyway, without Vault access. Sending the key later with "Redistribute vault key" only works once the problem above is resolved.';

  it("stored vault key not hex: the 'register anyway' label says that sending the key later also fails", async () => {
    setupMocks();
    vi.mocked(invoke).mockRejectedValue("the vault key is not valid hex");
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: true });
    await userEvent.click(screen.getByRole("button", { name: "Register device" }));

    expect(screen.getByRole("checkbox", { name: ALLOW_LABEL_INVALID_KEY })).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: ALLOW_LABEL })).not.toBeInTheDocument();
  });

  it.each(["no wallet-derived vault key available", "Permission denied (os error 13)"])(
    "other encryption error (%j): the 'register anyway' label says that sending the key later works only once the problem is resolved",
    async (rejection) => {
      setupMocks();
      vi.mocked(invoke).mockRejectedValue(rejection);
      render(<PairDevice onDeviceRegistered={vi.fn()} />);
      await fillForm({ withKey: true });
      await userEvent.click(screen.getByRole("button", { name: "Register device" }));

      expect(screen.getByRole("checkbox", { name: ALLOW_LABEL_FAILED })).toBeInTheDocument();
      expect(screen.queryByRole("checkbox", { name: ALLOW_LABEL })).not.toBeInTheDocument();
      expect(screen.queryByRole("checkbox", { name: ALLOW_LABEL_INVALID_KEY })).not.toBeInTheDocument();
      // "o problema acima": a mensagem do erro vem ANTES do checkbox, no mesmo alerta.
      const alert = screen.getByRole("alert");
      expect(alert.firstElementChild).toHaveTextContent(rejection);
      expect(alert.lastElementChild).toContainElement(screen.getByRole("checkbox"));
    },
  );

  it("without an encryption key: the 'register anyway' label is the usual text, not the invalid-key one", async () => {
    setupMocks();
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: false });
    await userEvent.click(screen.getByRole("button", { name: "Register device" }));

    expect(invoke).not.toHaveBeenCalled();
    expect(screen.getByRole("checkbox", { name: ALLOW_LABEL })).toBeInTheDocument();
  });

  // Só se afirma o que a tentativa acabou de ver: apagada a chave de criptografia, o app nem lê a chave
  // guardada, então volta ao rótulo de sempre (decisão de leitura, não de produto: ver PENDING 11c5).
  it("invalid stored key, then the encryption key is cleared: the label goes back to the usual text", async () => {
    setupMocks();
    vi.mocked(invoke).mockRejectedValue("the vault key is not valid hex");
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: true });
    await userEvent.click(screen.getByRole("button", { name: "Register device" }));
    expect(screen.getByRole("checkbox", { name: ALLOW_LABEL_INVALID_KEY })).toBeInTheDocument();

    await userEvent.clear(screen.getByPlaceholderText("0x03... or 0x04..."));
    await userEvent.click(screen.getByRole("button", { name: "Register device" }));

    expect(screen.getByRole("checkbox", { name: ALLOW_LABEL })).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: ALLOW_LABEL_INVALID_KEY })).not.toBeInTheDocument();
  });

  it("the label follows the last attempt: not-hex, then another error, then not-hex again", async () => {
    setupMocks();
    vi.mocked(invoke).mockRejectedValueOnce("the vault key is not valid hex");
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: true });
    await userEvent.click(screen.getByRole("button", { name: "Register device" }));
    expect(screen.getByRole("checkbox", { name: ALLOW_LABEL_INVALID_KEY })).toBeInTheDocument();

    vi.mocked(invoke).mockRejectedValueOnce("Permission denied (os error 13)");
    await userEvent.click(screen.getByRole("button", { name: "Register device" }));
    expect(screen.getByRole("checkbox", { name: ALLOW_LABEL_FAILED })).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: ALLOW_LABEL_INVALID_KEY })).not.toBeInTheDocument();

    vi.mocked(invoke).mockRejectedValue("the vault key is not valid hex");
    await userEvent.click(screen.getByRole("button", { name: "Register device" }));
    expect(screen.getByRole("checkbox", { name: ALLOW_LABEL_INVALID_KEY })).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: ALLOW_LABEL_FAILED })).not.toBeInTheDocument();
  });

  // Só se afirma o que a tentativa acabou de ver (mesma decisão de leitura do teste acima).
  it("another encryption error, then the encryption key is cleared: the label goes back to the usual text", async () => {
    setupMocks();
    vi.mocked(invoke).mockRejectedValue("Permission denied (os error 13)");
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: true });
    await userEvent.click(screen.getByRole("button", { name: "Register device" }));
    expect(screen.getByRole("checkbox", { name: ALLOW_LABEL_FAILED })).toBeInTheDocument();

    await userEvent.clear(screen.getByPlaceholderText("0x03... or 0x04..."));
    await userEvent.click(screen.getByRole("button", { name: "Register device" }));

    expect(screen.getByRole("checkbox", { name: ALLOW_LABEL })).toBeInTheDocument();
    expect(screen.queryByRole("checkbox", { name: ALLOW_LABEL_FAILED })).not.toBeInTheDocument();
  });

  it("ticking the box still pairs without the vault key when the label is the invalid-key one", async () => {
    const { mockWriteContract } = setupMocks();
    vi.mocked(invoke).mockRejectedValue("the vault key is not valid hex");
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: true });
    await userEvent.click(screen.getByRole("button", { name: "Register device" }));
    expect(screen.getByRole("checkbox", { name: ALLOW_LABEL_INVALID_KEY })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(screen.getByRole("button", { name: "Register device" }));

    expect(mockWriteContract).toHaveBeenCalledOnce();
  });

  it("after ticking 'register anyway', pairs without the vault key", async () => {
    const { mockWriteContract } = setupMocks();
    vi.mocked(invoke).mockRejectedValue("no wallet-derived vault key available");
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: true });
    await userEvent.click(screen.getByRole("button", { name: "Register device" }));
    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(screen.getByRole("checkbox", { name: ALLOW_LABEL_FAILED })).toBeInTheDocument();

    await userEvent.click(screen.getByRole("checkbox"));
    await userEvent.click(screen.getByRole("button", { name: "Register device" }));

    expect(mockWriteContract).toHaveBeenCalledOnce();
  });

  // P123 11c5 (a'1): a caixa é um aceite do que o rótulo mostrava. Só vale para a MESMA causa; com outra,
  // o problema novo aparece e a caixa volta desmarcada.
  const clickRegister = () => userEvent.click(screen.getByRole("button", { name: "Register device" }));
  const NOT_HEX = "the vault key is not valid hex";
  const NOT_READABLE = "Permission denied (os error 13)";

  it("ticked under 'no encryption key', then the key is pasted and the stored key is not hex: sends nothing, shows the new problem, box unticked", async () => {
    const { mockWriteContract } = setupMocks();
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: false });
    await clickRegister();
    await userEvent.click(screen.getByRole("checkbox", { name: ALLOW_LABEL }));
    expect(screen.getByRole("checkbox")).toBeChecked(); // premissa: o aceite foi dado sob o rótulo de sempre

    await userEvent.type(screen.getByPlaceholderText("0x03... or 0x04..."), ENCRYPTION_KEY);
    vi.mocked(invoke).mockRejectedValue(NOT_HEX);
    await clickRegister();

    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(VAULT_KEY_INVALID_TEXT);
    expect(screen.getByRole("checkbox", { name: ALLOW_LABEL_INVALID_KEY })).not.toBeChecked();

    // a saída continua existindo: marcar de novo, sob o rótulo novo, e registrar
    await userEvent.click(screen.getByRole("checkbox"));
    await clickRegister();
    expect(mockWriteContract).toHaveBeenCalledOnce();
  });

  it("ticked under another read error, then the stored key is not hex: sends nothing, box unticked under the not-hex label", async () => {
    const { mockWriteContract } = setupMocks();
    vi.mocked(invoke).mockRejectedValueOnce(NOT_READABLE);
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: true });
    await clickRegister();
    await userEvent.click(screen.getByRole("checkbox", { name: ALLOW_LABEL_FAILED }));
    expect(screen.getByRole("checkbox")).toBeChecked(); // premissa

    vi.mocked(invoke).mockRejectedValue(NOT_HEX);
    await clickRegister();

    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(screen.getByRole("checkbox", { name: ALLOW_LABEL_INVALID_KEY })).not.toBeChecked();
  });

  it("ticked under the not-hex label, then another read error: sends nothing, box unticked under the other label", async () => {
    const { mockWriteContract } = setupMocks();
    vi.mocked(invoke).mockRejectedValueOnce(NOT_HEX);
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: true });
    await clickRegister();
    await userEvent.click(screen.getByRole("checkbox", { name: ALLOW_LABEL_INVALID_KEY }));
    expect(screen.getByRole("checkbox")).toBeChecked(); // premissa

    vi.mocked(invoke).mockRejectedValue(NOT_READABLE);
    await clickRegister();

    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(screen.getByRole("checkbox", { name: ALLOW_LABEL_FAILED })).not.toBeChecked();
  });

  // Caracterização (o comportamento já existia): a mesma causa continua valendo, inclusive com erros
  // diferentes dentro da causa `failed` (o rótulo é o mesmo texto).
  it("ticked under a read error, then a different error of the same kind: still pairs without the key", async () => {
    const { mockWriteContract } = setupMocks();
    vi.mocked(invoke).mockRejectedValueOnce(NOT_READABLE);
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: true });
    await clickRegister();
    await userEvent.click(screen.getByRole("checkbox", { name: ALLOW_LABEL_FAILED }));

    vi.mocked(invoke).mockRejectedValue("no wallet-derived vault key available");
    await clickRegister();

    expect(mockWriteContract).toHaveBeenCalledOnce();
  });

  it("ticked under 'no encryption key', still without the key: pairs without the key", async () => {
    const { mockWriteContract } = setupMocks();
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: false });
    await clickRegister();
    await userEvent.click(screen.getByRole("checkbox", { name: ALLOW_LABEL }));

    await clickRegister();

    expect(invoke).not.toHaveBeenCalled(); // premissa: segue sem chave de criptografia
    expect(mockWriteContract).toHaveBeenCalledOnce();
  });

  it("the accept is used up when the encryption works: after a reverted commit, the same read error shows the problem again", async () => {
    const { mockWriteContract } = setupMocks();
    vi.mocked(invoke).mockRejectedValueOnce(NOT_READABLE);
    const { rerender } = render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: true });
    await clickRegister();
    await userEvent.click(screen.getByRole("checkbox", { name: ALLOW_LABEL_FAILED }));
    vi.mocked(invoke).mockResolvedValueOnce(btoa("encrypted-vault-key"));
    await clickRegister();
    expect(mockWriteContract).toHaveBeenCalledOnce(); // premissa: a cifra passou e o commit saiu

    vi.mocked(useWriteContract).mockReturnValue({
      writeContract: mockWriteContract,
      data: undefined,
      isPending: false,
      isError: true,
      error: new Error("reverted"),
      reset: vi.fn(),
    } as ReturnType<typeof useWriteContract>);
    rerender(<PairDevice onDeviceRegistered={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Register device" })).toBeEnabled(); // premissa

    vi.mocked(invoke).mockRejectedValue(NOT_READABLE);
    await clickRegister();

    expect(mockWriteContract).toHaveBeenCalledOnce(); // nenhum commit novo
    expect(screen.getByRole("checkbox", { name: ALLOW_LABEL_FAILED })).not.toBeChecked();
  });

  it("closing the form drops the accept: after Cancel and a new attempt, the problem is shown again", async () => {
    const { mockWriteContract } = setupMocks();
    vi.mocked(invoke).mockRejectedValue(NOT_READABLE);
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: true });
    await clickRegister();
    await userEvent.click(screen.getByRole("checkbox", { name: ALLOW_LABEL_FAILED }));
    expect(screen.getByRole("checkbox")).toBeChecked(); // premissa

    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await fillForm({ withKey: true });
    await clickRegister();

    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(screen.getByRole("checkbox", { name: ALLOW_LABEL_FAILED })).not.toBeChecked();
  });

  it("ticked under a read error, then the encryption key is cleared: shows 'no encryption key' and sends nothing", async () => {
    const { mockWriteContract } = setupMocks();
    vi.mocked(invoke).mockRejectedValueOnce(NOT_READABLE);
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: true });
    await clickRegister();
    await userEvent.click(screen.getByRole("checkbox", { name: ALLOW_LABEL_FAILED }));
    expect(screen.getByRole("checkbox")).toBeChecked(); // premissa

    await userEvent.clear(screen.getByPlaceholderText("0x03... or 0x04..."));
    await clickRegister();

    expect(invoke).toHaveBeenCalledTimes(1); // premissa: a 2ª tentativa nem chegou à cifra
    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(screen.getByRole("checkbox", { name: ALLOW_LABEL })).not.toBeChecked();
  });

  // P123 11c5 (a'2): a chave de criptografia do APARELHO colada errada é causa própria: texto fixo, sem
  // o erro cru e SEM a caixa (corrigir a chave resolve; para parear sem Vault, apaga-se o campo). Os 3
  // textos do Rust (`lib.rs`: `INVALID_DEVICE_PUBKEY_HEX`, `DEVICE_PUBKEY_LENGTH_ERROR`,
  // `INVALID_DEVICE_PUBKEY_POINT`) são copiados do código.
  const DEVICE_KEY_INVALID_TEXT =
    "The encryption key for this device is not valid. On the phone, open Devices → Show QR to pair, copy the key and paste it here.";
  const DEVICE_KEY_REFUSALS = [
    "the device encryption key is not valid hex",
    "device_pubkey must be 33-byte (compressed) or 65-byte (uncompressed) secp256k1 key",
    "invalid public key",
  ];
  const KEY_FIELD = "0x03... or 0x04...";

  it.each(DEVICE_KEY_REFUSALS)(
    "the device encryption key refused (%j): sends nothing, shows the fixed text, no raw error and no box",
    async (refusal) => {
      const { mockWriteContract } = setupMocks();
      vi.mocked(invoke).mockRejectedValue(refusal);
      render(<PairDevice onDeviceRegistered={vi.fn()} />);
      await fillForm({ withKey: true });
      await clickRegister();

      expect(mockWriteContract).not.toHaveBeenCalled();
      expect(screen.getByRole("alert")).toHaveTextContent(DEVICE_KEY_INVALID_TEXT);
      expect(screen.getByRole("alert").textContent).not.toContain(refusal);
      expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    },
  );

  it("ticked under 'no encryption key', then a refused device key is pasted: sends nothing, shows the fixed text, no box", async () => {
    const { mockWriteContract } = setupMocks();
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: false });
    await clickRegister();
    await userEvent.click(screen.getByRole("checkbox", { name: ALLOW_LABEL }));
    expect(screen.getByRole("checkbox")).toBeChecked(); // premissa

    await userEvent.type(screen.getByPlaceholderText(KEY_FIELD), ENCRYPTION_KEY);
    vi.mocked(invoke).mockRejectedValue(DEVICE_KEY_REFUSALS[1]);
    await clickRegister();

    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(DEVICE_KEY_INVALID_TEXT);
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
  });

  it("ticked under a read error, then a refused device key: shows the fixed text, no box, sends nothing", async () => {
    const { mockWriteContract } = setupMocks();
    vi.mocked(invoke).mockRejectedValueOnce(NOT_READABLE);
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: true });
    await clickRegister();
    await userEvent.click(screen.getByRole("checkbox", { name: ALLOW_LABEL_FAILED }));
    expect(screen.getByRole("checkbox")).toBeChecked(); // premissa

    vi.mocked(invoke).mockRejectedValue(DEVICE_KEY_REFUSALS[0]);
    await clickRegister();

    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(DEVICE_KEY_INVALID_TEXT);
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
  });

  it("after a refused device key, clearing the field shows 'no encryption key' with the box UNTICKED and sends nothing", async () => {
    const { mockWriteContract } = setupMocks();
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: false });
    await clickRegister();
    await userEvent.click(screen.getByRole("checkbox", { name: ALLOW_LABEL }));
    await userEvent.type(screen.getByPlaceholderText(KEY_FIELD), ENCRYPTION_KEY);
    vi.mocked(invoke).mockRejectedValue(DEVICE_KEY_REFUSALS[2]);
    await clickRegister();
    expect(screen.getByRole("alert")).toHaveTextContent(DEVICE_KEY_INVALID_TEXT); // premissa: causa nova

    await userEvent.clear(screen.getByPlaceholderText(KEY_FIELD));
    await clickRegister();

    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(screen.getByRole("checkbox", { name: ALLOW_LABEL })).not.toBeChecked();
  });

  it("after a refused device key, pasting a good one pairs normally", async () => {
    const { mockWriteContract } = setupMocks();
    vi.mocked(invoke).mockRejectedValueOnce(DEVICE_KEY_REFUSALS[2]);
    render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: true });
    await clickRegister();
    expect(screen.getByRole("alert")).toHaveTextContent(DEVICE_KEY_INVALID_TEXT); // premissa

    await userEvent.clear(screen.getByPlaceholderText(KEY_FIELD));
    await userEvent.type(screen.getByPlaceholderText(KEY_FIELD), ENCRYPTION_KEY);
    vi.mocked(invoke).mockResolvedValueOnce(btoa("encrypted-vault-key"));
    await clickRegister();

    expect(mockWriteContract).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  // P123 11c5 (a'4): o aceite também se gasta quando o aparelho vai SEM a chave ("0x"); um commit
  // rejeitado ou revertido depois não deixa a caixa viva e invisível para a tentativa seguinte.
  const revertedCommit = (mockWriteContract: ReturnType<typeof vi.fn>) => {
    const reset = vi.fn();
    vi.mocked(useWriteContract).mockReturnValue({
      writeContract: mockWriteContract,
      data: undefined,
      isPending: false,
      isError: true,
      error: new Error("reverted"),
      reset,
    } as ReturnType<typeof useWriteContract>);
    return reset;
  };

  it("the accept is used up when pairing without the key (no encryption key): after a failed commit write, the problem is shown again", async () => {
    const { mockWriteContract } = setupMocks();
    const { rerender } = render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: false });
    await clickRegister();
    await userEvent.click(screen.getByRole("checkbox", { name: ALLOW_LABEL }));
    await clickRegister();
    expect(mockWriteContract).toHaveBeenCalledOnce(); // premissa: o commit saiu sem a chave

    revertedCommit(mockWriteContract);
    rerender(<PairDevice onDeviceRegistered={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Register device" })).toBeEnabled(); // premissa
    await clickRegister();

    expect(mockWriteContract).toHaveBeenCalledOnce(); // nenhum commit novo, em silêncio
    expect(screen.getByRole("checkbox", { name: ALLOW_LABEL })).not.toBeChecked();
  });

  it("the accept is used up when pairing without the key (read error): after a failed commit write, the problem is shown again", async () => {
    const { mockWriteContract } = setupMocks();
    vi.mocked(invoke).mockRejectedValue(NOT_READABLE);
    const { rerender } = render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: true });
    await clickRegister();
    await userEvent.click(screen.getByRole("checkbox", { name: ALLOW_LABEL_FAILED }));
    await clickRegister();
    expect(mockWriteContract).toHaveBeenCalledOnce(); // premissa: o commit saiu sem a chave

    revertedCommit(mockWriteContract);
    rerender(<PairDevice onDeviceRegistered={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Register device" })).toBeEnabled(); // premissa
    await clickRegister();

    expect(mockWriteContract).toHaveBeenCalledOnce();
    expect(screen.getByRole("checkbox", { name: ALLOW_LABEL_FAILED })).not.toBeChecked();
  });

  it("the accept is used up when pairing without the key (not-hex key): after a failed commit write, the problem is shown again", async () => {
    const { mockWriteContract } = setupMocks();
    vi.mocked(invoke).mockRejectedValue(NOT_HEX);
    const { rerender } = render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: true });
    await clickRegister();
    await userEvent.click(screen.getByRole("checkbox", { name: ALLOW_LABEL_INVALID_KEY }));
    await clickRegister();
    expect(mockWriteContract).toHaveBeenCalledOnce(); // premissa: o commit saiu sem a chave

    revertedCommit(mockWriteContract);
    rerender(<PairDevice onDeviceRegistered={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Register device" })).toBeEnabled(); // premissa
    await clickRegister();

    expect(mockWriteContract).toHaveBeenCalledOnce();
    expect(screen.getByRole("checkbox", { name: ALLOW_LABEL_INVALID_KEY })).not.toBeChecked();
  });

  // O erro velho do wagmi (a escrita rejeitada) só some no `reset`: quando a nova tentativa para no
  // problema da chave, ela já o chamou. O mock não prova que o `reset` real apaga a mensagem, só que a
  // tela o pede antes de mostrar o problema novo (senão "Transaction rejected" fica sob o alerta).
  it("a new attempt that stops at the key problem clears the old write error first", async () => {
    const { mockWriteContract } = setupMocks();
    const { rerender } = render(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: false });
    await clickRegister();
    await userEvent.click(screen.getByRole("checkbox", { name: ALLOW_LABEL }));
    await clickRegister();
    expect(mockWriteContract).toHaveBeenCalledOnce(); // premissa: o commit saiu sem a chave

    // Um reset por escrita (commit, reveal), como o PairDevice chama `useWriteContract` nesta ordem a cada render.
    const resetCommit = vi.fn();
    const resetRegister = vi.fn();
    let calls = 0;
    vi.mocked(useWriteContract).mockImplementation((() => ({
      writeContract: mockWriteContract,
      data: undefined,
      isPending: false,
      isError: true,
      error: new Error("reverted"),
      reset: calls++ % 2 === 0 ? resetCommit : resetRegister,
    })) as unknown as typeof useWriteContract);
    rerender(<PairDevice onDeviceRegistered={vi.fn()} />);
    expect(resetCommit).not.toHaveBeenCalled(); // premissa: nada limpou o erro ainda
    expect(resetRegister).not.toHaveBeenCalled();

    // A cifra fica pendente (o diálogo do keyring): o erro velho já tem de ter saído ANTES dela.
    let rejectInvoke!: (e: unknown) => void;
    vi.mocked(invoke).mockImplementationOnce(
      () => new Promise((_, reject) => { rejectInvoke = reject; }),
    );
    await userEvent.type(screen.getByPlaceholderText("0x03... or 0x04..."), ENCRYPTION_KEY);
    await clickRegister();
    expect(invoke).toHaveBeenCalledOnce(); // premissa: a tentativa está na cifra, ainda não terminou
    expect(resetCommit).toHaveBeenCalledOnce();
    expect(resetRegister).toHaveBeenCalledOnce();

    await act(async () => {
      rejectInvoke(NOT_HEX);
    });
    expect(screen.getByRole("alert")).toHaveTextContent(VAULT_KEY_INVALID_TEXT); // parou no problema
    expect(screen.getByRole("checkbox", { name: ALLOW_LABEL_INVALID_KEY })).not.toBeChecked();
    expect(mockWriteContract).toHaveBeenCalledOnce();
  });

  // Mesmo gasto, mas quando a falha chega pelo RECIBO (a transação foi minerada e reverteu), que não
  // passa por `isError` do wagmi: o aceite se gasta ao ir sem a chave, não no efeito de erro.
  async function startPairingWithoutKey() {
    const mocks = setupReceiptMocks();
    const view = render(<PairDevice onDeviceRegistered={vi.fn()} />);
    const redraw = () => view.rerender(<PairDevice onDeviceRegistered={vi.fn()} />);
    await fillForm({ withKey: false });
    await clickRegister();
    await userEvent.click(screen.getByRole("checkbox", { name: ALLOW_LABEL }));
    await clickRegister();
    expect(mocks.sendCommit).toHaveBeenCalledOnce(); // premissa: o commit saiu sem a chave
    expect(invoke).not.toHaveBeenCalled(); // premissa: a cifra nem foi tentada (sem chave do aparelho)
    return { ...mocks, redraw };
  }

  it("the accept is used up when pairing without the key: after the commit receipt reverts, the problem is shown again", async () => {
    const ctx = await startPairingWithoutKey();
    commitSent(ctx.redraw);
    receive(COMMIT_HASH, { status: "reverted" }, ctx.redraw);
    expect(screen.getByText(COMMIT_REVERTED)).toBeInTheDocument(); // premissa: o recibo reverteu
    expect(screen.getByRole("button", { name: "Register device" })).toBeEnabled(); // premissa
    await clickRegister();

    expect(ctx.sendCommit).toHaveBeenCalledOnce(); // nenhum commit novo, em silêncio
    expect(screen.getByRole("checkbox", { name: ALLOW_LABEL })).not.toBeChecked();
  });

  it("the accept is used up when pairing without the key: after the reveal receipt reverts, the problem is shown again", async () => {
    const ctx = await startPairingWithoutKey();
    commitSent(ctx.redraw);
    revealSent(ctx);
    receive(REGISTER_HASH, { status: "reverted" }, ctx.redraw);
    expect(screen.getByText(REGISTER_REVERTED)).toBeInTheDocument(); // premissa: o recibo do reveal reverteu
    expect(screen.getByRole("button", { name: "Register device" })).toBeEnabled(); // premissa
    await clickRegister();

    expect(ctx.sendCommit).toHaveBeenCalledOnce(); // nenhum commit novo, em silêncio
    expect(screen.getByRole("checkbox", { name: ALLOW_LABEL })).not.toBeChecked();
  });

  // ── Recibos (P120): revert e transação descartada chegam como erro no wagmi, não como isSuccess ──

  afterEach(() => {
    vi.useRealTimers();
  });

  // Preenche o formulário e clica em "Register device": o commit foi enviado, falta o hash e o recibo.
  async function startPairing() {
    const { sendCommit, sendRegister, resetCommit, resetRegister } = setupReceiptMocks();
    vi.mocked(invoke).mockResolvedValue(btoa("encrypted-vault-key"));
    const onDeviceRegistered = vi.fn();
    const view = render(<PairDevice onDeviceRegistered={onDeviceRegistered} />);
    const redraw = () => view.rerender(<PairDevice onDeviceRegistered={onDeviceRegistered} />);
    await fillForm({ withKey: true });
    await userEvent.click(screen.getByRole("button", { name: "Register device" }));
    expect(sendCommit).toHaveBeenCalledOnce(); // premissa: o commit foi enviado
    return { sendCommit, sendRegister, resetCommit, resetRegister, onDeviceRegistered, redraw };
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

  // O reveal só sai 4 s depois do commit confirmado (PairDevice.tsx): relógio falso só aqui,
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

    // P123 11c5: a frase inteira de `vaultKeyInvalid` em cada idioma (cai se a chave some, muda ou
    // vira a do inglês num idioma; `fallbackLng: "en"` esconderia isso na tela).
    const VAULT_KEY_INVALID_BY_LANG: Record<string, string> = {
      en: VAULT_KEY_INVALID_TEXT,
      "pt-BR":
        "A chave do Vault guardada neste computador está em formato inválido, então não dá para cifrá-la para este dispositivo. O app não a alterou.",
      es: "La clave del Vault guardada en este equipo tiene un formato no válido, así que no se puede cifrar para este dispositivo. La app no la modificó.",
      "zh-CN": "存储在这台电脑上的 Vault 密钥格式无效，因此无法为此设备加密。应用未对其做任何更改。",
    };

    // P123 11c5 (checkbox): o rótulo do caso "chave guardada não-hex", frase inteira por idioma.
    const ALLOW_INVALID_KEY_BY_LANG: Record<string, string> = {
      en: 'Register anyway, without Vault access. While the stored key stays invalid, sending the key later with "Redistribute vault key" also fails.',
      "pt-BR":
        'Registrar mesmo assim, sem acesso ao Vault. Enquanto a chave guardada continuar inválida, enviar a chave depois em "Redistribute vault key" também falha.',
      es: 'Registrar de todos modos, sin acceso al Vault. Mientras la clave guardada siga siendo no válida, enviar la clave después con "Redistribute vault key" también falla.',
      "zh-CN": "仍然注册，不授予 Vault 访问权限。只要已保存的密钥仍然无效，之后通过“Redistribute vault key”发送密钥也会失败。",
    };

    // P123 11c5 (a'): o rótulo dos outros erros da cifra, frase inteira por idioma.
    const ALLOW_FAILED_BY_LANG: Record<string, string> = {
      en: ALLOW_LABEL_FAILED,
      "pt-BR":
        'Registrar mesmo assim, sem acesso ao Vault. Enviar a chave depois em "Redistribute vault key" só funciona depois que o problema acima for resolvido.',
      es: 'Registrar de todos modos, sin acceso al Vault. Enviar la clave después con "Redistribute vault key" solo funciona cuando se resuelva el problema de arriba.',
      "zh-CN": "仍然注册，不授予 Vault 访问权限。只有在上述问题解决后，之后通过“Redistribute vault key”发送密钥才会生效。",
    };

    // P123 11c5 (a'2): o alerta da chave de criptografia do aparelho inválida, frase inteira por idioma.
    const DEVICE_KEY_INVALID_BY_LANG: Record<string, string> = {
      en: "The encryption key for this device is not valid. On the phone, open Devices → Show QR to pair, copy the key and paste it here.",
      "pt-BR":
        "A chave de criptografia do dispositivo não é válida. No celular, abra Dispositivos → Mostrar QR para parear, copie a chave e cole aqui.",
      es: "La clave de cifrado del dispositivo no es válida. En el teléfono, abre Dispositivos → Mostrar QR para emparejar, copia la clave y pégala aquí.",
      "zh-CN": "该设备的加密密钥无效。请在手机上打开 设备 → 显示二维码以配对，复制密钥并粘贴到此处。",
    };

    it("vaultKeyDeviceKeyInvalid has the full text in en, pt-BR, es and zh-CN", () => {
      const wrong = Object.entries(LOCALES)
        .filter(
          ([lang, strings]) =>
            (strings as Record<string, string>)["vaultKeyDeviceKeyInvalid"] !==
            DEVICE_KEY_INVALID_BY_LANG[lang],
        )
        .map(([lang]) => lang);
      expect(wrong).toEqual([]);
    });

    // P123 11c5 (a'2-ix): o alerta de "sem chave de criptografia" aponta para a tela do QR (a que existe no
    // pareamento), não para "Show encryption key" (botão que só existe com o celular já pareado).
    const KEY_MISSING_BY_LANG: Record<string, string> = {
      en: "This device has no encryption key, so it would be registered without access to the Vault. On the phone, open Devices → Show QR to pair, copy the encryption key and paste it here.",
      "pt-BR":
        "Sem a chave de criptografia, o dispositivo seria registrado sem acesso ao Vault. No celular, abra Dispositivos → Mostrar QR para parear, copie a chave de criptografia e cole aqui.",
      es: "Sin la clave de cifrado, el dispositivo se registraría sin acceso al Vault. En el teléfono, abre Dispositivos → Mostrar QR para emparejar, copia la clave de cifrado y pégala aquí.",
      "zh-CN":
        "没有加密密钥，该设备将在无法访问 Vault 的情况下被注册。请在手机上打开 设备 → 显示二维码以配对，复制加密密钥并粘贴到此处。",
    };

    it("vaultKeyMissing has the full text in en, pt-BR, es and zh-CN", () => {
      const wrong = Object.entries(LOCALES)
        .filter(
          ([lang, strings]) =>
            (strings as Record<string, string>)["vaultKeyMissing"] !== KEY_MISSING_BY_LANG[lang],
        )
        .map(([lang]) => lang);
      expect(wrong).toEqual([]);
    });

    it("allowNoVaultKeyFailed has the full text in en, pt-BR, es and zh-CN", () => {
      const wrong = Object.entries(LOCALES)
        .filter(([lang, strings]) => strings.allowNoVaultKeyFailed !== ALLOW_FAILED_BY_LANG[lang])
        .map(([lang]) => lang);
      expect(wrong).toEqual([]);
    });

    it("allowNoVaultKeyInvalidKey has the full text in en, pt-BR, es and zh-CN", () => {
      const wrong = Object.entries(LOCALES)
        .filter(([lang, strings]) => strings.allowNoVaultKeyInvalidKey !== ALLOW_INVALID_KEY_BY_LANG[lang])
        .map(([lang]) => lang);
      expect(wrong).toEqual([]);
    });

    it("vaultKeyInvalid has the full text in en, pt-BR, es and zh-CN", () => {
      const wrong = Object.entries(LOCALES)
        .filter(([lang, strings]) => strings.vaultKeyInvalid !== VAULT_KEY_INVALID_BY_LANG[lang])
        .map(([lang]) => lang);
      expect(wrong).toEqual([]);
    });

    it("commitReverted names the owner wallet and the insufficient gas limit, in en, pt-BR, es and zh-CN", () => {
      expect(missing("commitReverted", COMMIT_REVERTED_PARTS)).toEqual([]);
    });

    it("registerReverted names the fees and the causes (already registered or other identity, 50-device limit, too early), in en, pt-BR, es and zh-CN", () => {
      expect(missing("registerReverted", REGISTER_REVERTED_PARTS)).toEqual([]);
    });
  });

  describe("commit receipt (step 1/2)", () => {
    it("reverted: says the first transaction reverted and registered nothing", async () => {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      receive(COMMIT_HASH, { status: "reverted" }, ctx.redraw);

      expect(screen.getByText(COMMIT_REVERTED)).toBeInTheDocument();
    });

    it("reverted: Register device is enabled again", async () => {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      receive(COMMIT_HASH, { status: "reverted" }, ctx.redraw);

      expect(screen.getByRole("button", { name: "Register device" })).toBeEnabled();
    });

    it("reverted: the second transaction is never sent", async () => {
      const ctx = await startPairing();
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
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      receive(COMMIT_HASH, { status: "unknown", error: "timeout" }, ctx.redraw);

      expect(screen.getByText(commitUnknown("timeout"))).toBeInTheDocument();
    });

    it("unknown: Register device is enabled again", async () => {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      receive(COMMIT_HASH, { status: "unknown", error: "timeout" }, ctx.redraw);

      expect(screen.getByRole("button", { name: "Register device" })).toBeEnabled();
    });

    it("unknown: the second transaction is never sent", async () => {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      // Relógio falso ANTES do recibo: um efeito de sucesso que agendasse o reveal (4 s) o agendaria aqui.
      vi.useFakeTimers();
      receive(COMMIT_HASH, { status: "unknown", error: "timeout" }, ctx.redraw);
      act(() => {
        vi.advanceTimersByTime(10_000);
      });

      expect(ctx.sendRegister).not.toHaveBeenCalled();
    });

    it("reverted, then Register device: sends a NEW commit with a new salt", async () => {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      receive(COMMIT_HASH, { status: "reverted" }, ctx.redraw);
      await userEvent.click(screen.getByRole("button", { name: "Register device" }));

      expect(ctx.sendCommit).toHaveBeenCalledTimes(2);
      const [first, second] = ctx.sendCommit.mock.calls.map(([call]) => call.args[2]);
      expect(second).not.toBe(first);
    });

    it("reverted, then Register device: the message goes away", async () => {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      receive(COMMIT_HASH, { status: "reverted" }, ctx.redraw);
      expect(screen.getByText(COMMIT_REVERTED)).toBeInTheDocument(); // premissa: o aviso estava na tela
      await userEvent.click(screen.getByRole("button", { name: "Register device" }));

      expect(screen.queryByText(COMMIT_REVERTED)).not.toBeInTheDocument();
    });

    it("reverted, Register device, reverted again: shows the message again", async () => {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      receive(COMMIT_HASH, { status: "reverted" }, ctx.redraw);
      await userEvent.click(screen.getByRole("button", { name: "Register device" }));
      commitSent(ctx.redraw, COMMIT_HASH_2);
      expect(screen.queryByText(COMMIT_REVERTED)).not.toBeInTheDocument(); // premissa: saiu do aviso
      receive(COMMIT_HASH_2, { status: "reverted" }, ctx.redraw);

      expect(screen.getByText(COMMIT_REVERTED)).toBeInTheDocument();
    });

    it("reverted, Register device, confirmed: sends the second transaction", async () => {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      receive(COMMIT_HASH, { status: "reverted" }, ctx.redraw);
      await userEvent.click(screen.getByRole("button", { name: "Register device" }));
      commitSent(ctx.redraw, COMMIT_HASH_2);
      commitConfirmed(ctx, COMMIT_HASH_2);

      expect(ctx.sendRegister).toHaveBeenCalledOnce();
    });

    it("reverted, then Cancel and reopen: the message is gone", async () => {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      receive(COMMIT_HASH, { status: "reverted" }, ctx.redraw);
      expect(screen.getByText(COMMIT_REVERTED)).toBeInTheDocument(); // premissa: o aviso estava na tela
      await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await userEvent.click(screen.getByRole("button", { name: "+ Add device" }));

      expect(screen.queryByText(COMMIT_REVERTED)).not.toBeInTheDocument();
    });

    // Guard de fase do efeito do commit: com a fase `idle` o recibo não grava aviso nem mexe na fase.
    it("reverted after Cancel: reopening the form shows no message", async () => {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      // O Cancelar agora pede o `reset` (a'3-i), que zera o hash. Aqui o `reset` fica sem efeito: é um
      // estado que o wagmi 3.7.11 não produz (o `reset` é síncrono), mantido para o teste continuar
      // provando o guard de fase caso o `reset` mude numa atualização.
      ctx.resetCommit.mockImplementation(() => {});
      await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
      const read = () => vi.mocked(useTxOutcome).mock.calls.map(([hash]) => hash);
      const before = read().length;
      receive(COMMIT_HASH, { status: "reverted" }, ctx.redraw);
      // premissa: DEPOIS do Cancel o componente leu o recibo do commit, e o aviso não está na tela
      expect(read().slice(before)).toContain(COMMIT_HASH);
      expect(screen.queryByText(COMMIT_REVERTED)).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "+ Add device" }));

      expect(screen.queryByText(COMMIT_REVERTED)).not.toBeInTheDocument();
    });

    it("unknown, then reverted: the unknown message is not replaced", async () => {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      receive(COMMIT_HASH, { status: "unknown", error: "timeout" }, ctx.redraw);
      expect(screen.getByText(commitUnknown("timeout"))).toBeInTheDocument(); // premissa: aviso do unknown
      receive(COMMIT_HASH, { status: "reverted" }, ctx.redraw);

      expect(screen.queryByText(COMMIT_REVERTED)).not.toBeInTheDocument();
    });

    // Limite aceito (decisão do dono): um recibo tardio de sucesso depois de `unknown` não retoma o registro.
    it("unknown, then success of the same hash: the second transaction is still never sent", async () => {
      const ctx = await startPairing();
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
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      receive(COMMIT_HASH, { status: "unknown", error: "timeout" }, ctx.redraw);
      receive(COMMIT_HASH, { status: "success" }, ctx.redraw);

      expect(screen.getByText(commitUnknown("timeout"))).toBeInTheDocument();
    });

    it("success: sends the second transaction through the smart account's executeBatch", async () => {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      commitConfirmed(ctx);

      expect(ctx.sendRegister).toHaveBeenCalledOnce();
      expect(ctx.sendRegister).toHaveBeenCalledWith(
        expect.objectContaining({ address: SMART_ACCOUNT_ADDRESS, functionName: "executeBatch" }),
      );
    });
  });

  describe("register receipt (step 2/2)", () => {
    it("reverted: says the second transaction reverted and the device was not registered by it", async () => {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "reverted" }, ctx.redraw);

      expect(screen.getByText(REGISTER_REVERTED)).toBeInTheDocument();
    });

    it("reverted: Register device is enabled again", async () => {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "reverted" }, ctx.redraw);

      expect(screen.getByRole("button", { name: "Register device" })).toBeEnabled();
    });

    it("reverted: does not report the device as registered", async () => {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "reverted" }, ctx.redraw);

      expect(ctx.onDeviceRegistered).not.toHaveBeenCalled();
    });

    it("reverted, then Register device: sends a NEW commit (both transactions are repeated)", async () => {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "reverted" }, ctx.redraw);
      await userEvent.click(screen.getByRole("button", { name: "Register device" }));

      expect(ctx.sendCommit).toHaveBeenCalledTimes(2);
    });

    it("unknown: says the result could not be confirmed and shows the error it carries", async () => {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "unknown", error: "replaced" }, ctx.redraw);

      expect(screen.getByText(registerUnknown("replaced"))).toBeInTheDocument();
    });

    it("unknown: shows the transaction hash to look up in a block explorer", async () => {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "unknown", error: "replaced" }, ctx.redraw);

      expect(screen.getByText(REGISTER_HASH)).toBeInTheDocument();
    });

    it("unknown: Register device is enabled again", async () => {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "unknown", error: "replaced" }, ctx.redraw);

      expect(screen.getByRole("button", { name: "Register device" })).toBeEnabled();
    });

    it("unknown: does not report the device as registered", async () => {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "unknown", error: "replaced" }, ctx.redraw);

      expect(ctx.onDeviceRegistered).not.toHaveBeenCalled();
    });

    // Guard de fase do efeito do reveal: com a fase `idle` o recibo não grava aviso nem mexe na fase.
    it("reverted after Cancel: reopening the form shows no message", async () => {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      revealSent(ctx);
      // O `reset` do Cancelar (a'3-i) zeraria o hash; aqui fica sem efeito (estado que o wagmi 3.7.11 não
      // produz), para o teste continuar provando o guard de fase caso o `reset` mude numa atualização.
      ctx.resetRegister.mockImplementation(() => {});
      await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
      const read = () => vi.mocked(useTxOutcome).mock.calls.map(([hash]) => hash);
      const before = read().length;
      receive(REGISTER_HASH, { status: "reverted" }, ctx.redraw);
      // premissa: DEPOIS do Cancel o componente leu o recibo do reveal, e o aviso não está na tela
      expect(read().slice(before)).toContain(REGISTER_HASH);
      expect(screen.queryByText(REGISTER_REVERTED)).not.toBeInTheDocument();
      await userEvent.click(screen.getByRole("button", { name: "+ Add device" }));

      expect(screen.queryByText(REGISTER_REVERTED)).not.toBeInTheDocument();
    });

    it("unknown, then reverted: the unknown message is not replaced", async () => {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "unknown", error: "replaced" }, ctx.redraw);
      expect(screen.getByText(registerUnknown("replaced"))).toBeInTheDocument(); // premissa: aviso do unknown
      receive(REGISTER_HASH, { status: "reverted" }, ctx.redraw);

      expect(screen.queryByText(REGISTER_REVERTED)).not.toBeInTheDocument();
    });

    // Limite aceito (decisão do dono): um recibo tardio de sucesso depois de `unknown` NÃO conclui o
    // registro e o aviso continua. O mock não modela o que refaria a query do recibo no wagmi.
    it("unknown, then success of the same hash: does not report the device as registered", async () => {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "unknown", error: "replaced" }, ctx.redraw);
      expect(screen.getByText(registerUnknown("replaced"))).toBeInTheDocument(); // premissa: aviso do unknown
      receive(REGISTER_HASH, { status: "success" }, ctx.redraw);

      expect(ctx.onDeviceRegistered).not.toHaveBeenCalled();
    });

    it("unknown, then success of the same hash: the unknown message stays", async () => {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "unknown", error: "replaced" }, ctx.redraw);
      receive(REGISTER_HASH, { status: "success" }, ctx.redraw);

      expect(screen.getByText(registerUnknown("replaced"))).toBeInTheDocument();
    });

    it("success: reports the device as registered, once", async () => {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "success" }, ctx.redraw);

      expect(ctx.onDeviceRegistered).toHaveBeenCalledOnce();
    });

    it("success: closes the form", async () => {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      revealSent(ctx);
      receive(REGISTER_HASH, { status: "success" }, ctx.redraw);

      expect(screen.getByRole("button", { name: "+ Add device" })).toBeInTheDocument();
    });
  });

  // P123 11c5 (a'3): Cancelar (ou desmontar a tela) invalida a tentativa em voo. A cifra é um `invoke`
  // que pode demorar (diálogo do Secret Service); o teste a segura numa promessa adiada e a resolve
  // DEPOIS do Cancel. Mock: prova que a tela ignora o resultado velho, não o tempo real do diálogo.
  describe("Cancel or unmount while the vault key is being encrypted (a'3)", () => {
    function deferred() {
      let resolve!: (value: string) => void;
      let reject!: (reason: unknown) => void;
      const promise = new Promise<string>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }
    const settle = (run: () => void) =>
      act(async () => {
        run();
        await Promise.resolve();
      });
    const cancel = () => userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    const registerButton = () => screen.getByRole("button", { name: "Register device" });

    beforeEach(() => {
      vi.mocked(invoke).mockReset();
    });

    // A cifra A fica pendente: o botão Register trava (`isPreparing`), premissa de cada teste.
    async function startEncrypting(a: ReturnType<typeof deferred>) {
      const mocks = setupReceiptMocks();
      vi.mocked(invoke).mockImplementationOnce(() => a.promise);
      const view = render(<PairDevice onDeviceRegistered={vi.fn()} />);
      await fillForm({ withKey: true });
      await clickRegister();
      expect(invoke).toHaveBeenCalledOnce(); // premissa: a cifra A começou
      expect(registerButton()).toBeDisabled(); // premissa: está cifrando
      return { ...mocks, view };
    }

    it("T1: Cancel, then the encryption ends OK: no commit is sent and the reopened form is not stuck", async () => {
      const a = deferred();
      const ctx = await startEncrypting(a);
      await cancel();
      expect(screen.getByRole("button", { name: "+ Add device" })).toBeInTheDocument(); // premissa
      await userEvent.click(screen.getByRole("button", { name: "+ Add device" }));
      await userEvent.type(screen.getByPlaceholderText("0x..."), VALID_ADDRESS);
      await settle(() => a.resolve(btoa("vault-key-for-the-old-attempt")));

      expect(ctx.sendCommit).not.toHaveBeenCalled();
      expect(screen.getByPlaceholderText("0x...")).toBeEnabled(); // a fase não ficou presa em `committing`
    });

    it("T2: ticked under 'failed', Cancel, then the encryption fails for the SAME cause: no commit is sent", async () => {
      const mocks = setupReceiptMocks();
      const a = deferred();
      vi.mocked(invoke).mockRejectedValueOnce(NOT_READABLE).mockImplementationOnce(() => a.promise);
      render(<PairDevice onDeviceRegistered={vi.fn()} />);
      await fillForm({ withKey: true });
      await clickRegister();
      await userEvent.click(screen.getByRole("checkbox", { name: ALLOW_LABEL_FAILED }));
      expect(screen.getByRole("checkbox")).toBeChecked(); // premissa: aceite da causa `failed`
      await clickRegister();
      expect(invoke).toHaveBeenCalledTimes(2); // premissa: a 2ª cifra (A) está pendente
      expect(registerButton()).toBeDisabled(); // premissa
      await cancel();
      await settle(() => a.reject(NOT_READABLE));

      expect(mocks.sendCommit).not.toHaveBeenCalled();
    });

    // Tentativa nova (B) com o alerta e a caixa marcada; depois a cifra velha (A) termina.
    async function cancelThenAttemptBFails(a: ReturnType<typeof deferred>) {
      const ctx = await startEncrypting(a);
      await cancel();
      vi.mocked(invoke).mockRejectedValueOnce(NOT_READABLE);
      await fillForm({ withKey: true });
      await clickRegister();
      await userEvent.click(screen.getByRole("checkbox", { name: ALLOW_LABEL_FAILED }));
      expect(screen.getByRole("checkbox")).toBeChecked(); // premissa: aceite da tentativa B
      return ctx;
    }

    it("T3: the old encryption ends OK after a new attempt ticked the box: the box stays ticked and nothing is sent", async () => {
      const a = deferred();
      const ctx = await cancelThenAttemptBFails(a);
      await settle(() => a.resolve(btoa("vault-key-for-the-old-attempt")));

      expect(screen.getByRole("checkbox", { name: ALLOW_LABEL_FAILED })).toBeChecked();
      expect(ctx.sendCommit).not.toHaveBeenCalled();
    });

    it("T4: the old encryption fails with ANOTHER cause after a new attempt: the alert stays the new one", async () => {
      const a = deferred();
      const ctx = await cancelThenAttemptBFails(a);
      await settle(() => a.reject(NOT_HEX));

      expect(screen.getByRole("alert")).toHaveTextContent(NOT_READABLE); // alerta da tentativa B
      expect(screen.getByRole("checkbox", { name: ALLOW_LABEL_FAILED })).toBeChecked();
      expect(screen.queryByRole("checkbox", { name: ALLOW_LABEL_INVALID_KEY })).not.toBeInTheDocument();
      expect(ctx.sendCommit).not.toHaveBeenCalled();
    });

    it("T5: the old encryption fails while the new one is still running: Register stays disabled", async () => {
      const a = deferred();
      const b = deferred();
      const ctx = await startEncrypting(a);
      await cancel();
      vi.mocked(invoke).mockImplementationOnce(() => b.promise);
      await fillForm({ withKey: true });
      await clickRegister();
      expect(invoke).toHaveBeenCalledTimes(2); // premissa: a cifra B está pendente
      expect(registerButton()).toBeDisabled(); // premissa
      await settle(() => a.reject(NOT_READABLE));

      expect(registerButton()).toBeDisabled();
      expect(ctx.sendCommit).not.toHaveBeenCalled();
      await settle(() => b.reject(NOT_READABLE)); // encerra a B
    });

    it("T6: Cancel, then the encryption fails: reopening the form shows no old alert", async () => {
      const a = deferred();
      await startEncrypting(a);
      await cancel();
      await settle(() => a.reject(NOT_READABLE));
      await userEvent.click(screen.getByRole("button", { name: "+ Add device" }));

      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });

    it("T7: Cancel during the 4 s before the reveal: the reveal is not sent", async () => {
      const ctx = await (async () => {
        const mocks = setupReceiptMocks();
        vi.mocked(invoke).mockResolvedValue(btoa("encrypted-vault-key"));
        const view = render(<PairDevice onDeviceRegistered={vi.fn()} />);
        const redraw = () => view.rerender(<PairDevice onDeviceRegistered={vi.fn()} />);
        await fillForm({ withKey: true });
        await clickRegister();
        expect(mocks.sendCommit).toHaveBeenCalledOnce(); // premissa: o commit saiu
        return { ...mocks, redraw };
      })();
      commitSent(ctx.redraw);
      vi.useFakeTimers();
      receipts[COMMIT_HASH] = { status: "success" };
      ctx.redraw();
      expect(ctx.sendRegister).not.toHaveBeenCalled(); // premissa: o timer de 4 s ainda não disparou
      // O `reset` do Cancelar (a'3-i) zera o hash e o efeito do commit limpa o timer sozinho; aqui o
      // `reset` fica sem efeito (estado que o wagmi 3.7.11 não produz), para o teste continuar provando a
      // guarda dentro do timer caso o `reset` mude numa atualização.
      ctx.resetCommit.mockImplementation(() => {});
      act(() => {
        screen.getByRole("button", { name: "Cancel" }).click();
      });
      act(() => {
        vi.advanceTimersByTime(4000);
      });
      vi.useRealTimers();

      expect(ctx.sendRegister).not.toHaveBeenCalled();
    });

    it("T8: the screen is unmounted during the encryption: no commit is sent", async () => {
      const a = deferred();
      const ctx = await startEncrypting(a);
      ctx.view.unmount();
      await settle(() => a.resolve(btoa("vault-key-for-the-old-attempt")));

      expect(ctx.sendCommit).not.toHaveBeenCalled();
    });
  });

  // P123 11c5 (a'3-i): Cancelar com a transação já na tela do Ledger. O prompt do Ledger não se retrata,
  // mas a escrita do wagmi é largada (`reset`): um erro que chega depois não aparece no formulário
  // reaberto. Mock: prova que a tela pede o `reset` de cada escrita, não o que o wagmi real faz com ele.
  describe("Cancel with a transaction on the Ledger (a'3-i)", () => {
    const LEDGER_REJECTED = "Transaction rejected on Ledger.";
    const REJECTED = "User rejected the request. rejected_by_user";

    it("T9: Cancel asks both writes to reset", async () => {
      const ctx = await startPairing();
      const before = [ctx.resetCommit.mock.calls.length, ctx.resetRegister.mock.calls.length];
      await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

      expect([ctx.resetCommit.mock.calls.length, ctx.resetRegister.mock.calls.length]).toEqual([
        before[0] + 1,
        before[1] + 1,
      ]);
    });

    it("controle: without Cancel, the Ledger rejection of the commit is shown", async () => {
      const ctx = await startPairing();
      failWrite("commit", REJECTED, ctx.redraw);

      expect(screen.getByText(LEDGER_REJECTED)).toBeInTheDocument();
    });

    it("T10: Cancel with the commit on the Ledger, then rejected: the reopened form shows no rejection", async () => {
      const ctx = await startPairing();
      await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
      failWrite("commit", REJECTED, ctx.redraw);
      await userEvent.click(screen.getByRole("button", { name: "+ Add device" }));
      expect(screen.getByRole("button", { name: "Register device" })).toBeInTheDocument(); // premissa: o formulário reabriu

      expect(screen.queryByText(LEDGER_REJECTED)).not.toBeInTheDocument();
    });

    async function revealOnTheLedger() {
      const ctx = await startPairing();
      commitSent(ctx.redraw);
      commitConfirmed(ctx);
      expect(ctx.sendRegister).toHaveBeenCalledOnce(); // premissa: o reveal está no Ledger
      return ctx;
    }

    it("controle: without Cancel, the Ledger rejection of the reveal is shown", async () => {
      const ctx = await revealOnTheLedger();
      failWrite("register", REJECTED, ctx.redraw);

      expect(screen.getByText(LEDGER_REJECTED)).toBeInTheDocument();
    });

    it("T11: Cancel with the reveal on the Ledger, then rejected: the reopened form shows no rejection", async () => {
      const ctx = await revealOnTheLedger();
      await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
      failWrite("register", REJECTED, ctx.redraw);
      await userEvent.click(screen.getByRole("button", { name: "+ Add device" }));
      expect(screen.getByRole("button", { name: "Register device" })).toBeInTheDocument(); // premissa: o formulário reabriu

      expect(screen.queryByText(LEDGER_REJECTED)).not.toBeInTheDocument();
    });
  });
});
