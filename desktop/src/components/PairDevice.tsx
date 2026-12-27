import { useEffect, useRef, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { useAccount, useWriteContract } from "wagmi";
import { keccak256, encodePacked, encodeFunctionData, isAddress, type Hex } from "viem";
import { invoke } from "@tauri-apps/api/core";
import { DEVICE_REGISTRY_ADDRESS, DEVICE_REGISTRY_ABI, TRUTHID_ACCOUNT_ABI } from "../config/contracts";
import { useWalletModal } from "../contexts/WalletModalContext";
import { useIdentity } from "../contexts/IdentityContext";
import { buildAccountCalls } from "../utils/buildAccountCalls";
import { useTxOutcome } from "../hooks/useTxOutcome";
import { isDevicePubkeyInvalidError, isVaultKeyInvalidError } from "../utils/deviceKeyError";

// Aviso de um recibo que não deu `success` (P120). Texto e causa de cada um em `pairDevice.json`.
type TxProblem = {
  kind: "commitReverted" | "commitUnknown" | "registerReverted" | "registerUnknown";
  error?: string;
  hash?: string;
};

const TX_PROBLEM_TEXT = {
  commitReverted: "pairDevice.commitReverted",
  commitUnknown: "pairDevice.commitUnknown",
  registerReverted: "pairDevice.registerReverted",
  registerUnknown: "pairDevice.registerUnknown",
} as const;

// Este componente:
// 1. Mostra um campo pra colar o endereço que o celular exibe (tela "Mostrar
//    QR para parear" do app mobile — hoje sem leitura de câmera no desktop,
//    só colar; câmera pode ser adicionada depois como melhoria de UX)
// 2. Registra esse endereço na blockchain via commit-reveal (2 transações)
//
// Não existe troca de mensagem ao vivo com o celular — o celular já mostrou
// o endereço dele (não precisa de rede pra isso), e aqui só confirmamos a
// transação. O próprio celular detecta quando terminou fazendo polling
// on-chain (ver ShowDeviceQrScreen no mobile).
//
// Desde a 14.8, `msg.sender` do DeviceRegistry precisa ser a smart account
// (é ela o `controller` da identidade, não o Ledger) — por isso as duas
// transações chamam `execute`/`executeBatch` na smart account em vez de
// chamar o DeviceRegistry diretamente. O Ledger continua sendo quem assina
// e paga o gás, só que agora por trás de um `execute`.

// Por que a vault key não foi entregue ao aparelho (P123 11c5): cada causa tem o seu rótulo no checkbox.
type VaultKeyCause = "missing" | "invalid" | "failed" | "devicekey";
// "devicekey" (a chave de criptografia do aparelho colada errada) não tem caixa: corrigir a chave resolve.
type AcceptableCause = Exclude<VaultKeyCause, "devicekey">;

export function PairDevice({ onDeviceRegistered }: {
  onDeviceRegistered: () => void;
}) {
  const { t } = useTranslation();
  const { isConnected } = useAccount();
  const { smartAccountAddress } = useIdentity();
  const { openConnectModal } = useWalletModal();

  const [isOpen, setIsOpen] = useState(false);
  const [addressInput, setAddressInput] = useState("");
  const [encryptionKey, setEncryptionKey] = useState("");
  const [labelInput, setLabelInput] = useState("");

  // A vault key é cifrada pro novo device ANTES do commit (não depois, como
  // era): se a cifra falhar, nenhuma transação foi enviada e o usuário vê o
  // motivo. Antes, o erro era engolido e o device ficava registrado com
  // `deviceVaultKeys` vazio — sem acesso ao Vault e sem nenhum aviso (achado
  // real no primeiro uso, P102). Parear sem entregar a chave só acontece se o
  // usuário marcar isso de propósito (dá pra enviar depois, em "Redistribute
  // vault key").
  const [vaultKeyProblem, setVaultKeyProblem] = useState<string | null>(null);
  // Causa do problema (P123 11c5): o reenvio em "Redistribute vault key" usa o mesmo comando, então
  // com a chave guardada não-hex ("invalid") ou outro erro da cifra ("failed") ele falha enquanto o
  // problema persistir, e o rótulo do checkbox não o promete. Sem chave de criptografia do aparelho
  // ("missing") o reenvio é possível. A chave do aparelho colada errada ("devicekey", P123 11c5 a'2) tem
  // alerta próprio e nenhuma caixa: com a chave certa esta causa some.
  const [vaultKeyCause, setVaultKeyCause] = useState<VaultKeyCause>("missing");
  // O checkbox é o aceite de UMA causa: a do rótulo que a pessoa leu ao marcar (P123 11c5 a'1). Só uma
  // falha da MESMA causa registra sem a chave; outra causa mostra o problema novo e desfaz o aceite.
  // "Causa" é o RÓTULO que a pessoa leu, não a mensagem: erros diferentes de `failed` (leituras da vault
  // key, falha da cifra, erro desconhecido) usam o mesmo aceite. O aceite só se gasta quando a cifra
  // passa, outra causa aparece ou o aparelho vai sem a chave ("0x"); depois de um commit rejeitado a
  // pessoa decide de novo.
  const [acceptedCause, setAcceptedCause] = useState<AcceptableCause | null>(null);
  const [isPreparing, setIsPreparing] = useState(false);
  const encryptedVaultKeyRef = useRef<Hex>("0x");
  // Número da tentativa de registro em curso (P123 11c5 a'3). `handleRegister` e o timer do reveal
  // esperam (a cifra pode demorar num diálogo do keyring; o reveal sai 4 s depois do commit) e
  // continuam com a closure velha: cada nova tentativa, o Cancelar e o desmonte da tela incrementam
  // este contador, e quem acorda depois confere que ainda é a tentativa atual antes de mexer no
  // estado ou enviar algo. No Cancelar, o `reset` das escritas (`closePairing`) já zera o hash e faz o
  // efeito do commit limpar o timer; esta conferência é a defesa em profundidade se o `reset` mudar, e
  // o `reset` não cobre a cifra (que não é uma escrita do wagmi): não remova um achando que é o outro.
  const attemptRef = useRef(0);

  // Registro em 2 passos (commit-reveal) — esconde o devicePubKey até a
  // confirmação, impedindo front-running (ver auditoria, achado #7).
  const [registerPhase, setRegisterPhase] = useState<"idle" | "committing" | "registering">("idle");
  const [salt, setSalt] = useState<`0x${string}` | null>(null);

  const {
    writeContract: sendCommit,
    data: commitTxHash,
    isPending: isCommitPending,
    isError: isCommitError,
    error: commitError,
    reset: resetCommit,
  } = useWriteContract();

  const {
    writeContract: sendRegister,
    data: registerTxHash,
    isPending: isRegisterPending,
    isError: isRegisterError,
    error: registerError,
    reset: resetRegister,
  } = useWriteContract();

  // Recibo `reverted` chega como erro no wagmi (não como `isSuccess`) e, sem prazo, o recibo espera
  // para sempre: `useTxOutcome` separa sucesso, revert e "não deu para saber" (P120).
  const commitOutcome = useTxOutcome(commitTxHash);
  const registerOutcome = useTxOutcome(registerTxHash);
  const isCommitConfirming = commitOutcome.status === "pending";
  const isCommitSuccess = commitOutcome.status === "success";
  const isRegisterConfirming = registerOutcome.status === "pending";
  const isRegisterSuccess = registerOutcome.status === "success";

  // Aviso do recibo que reverteu ou não deu para ler. Vive aqui (não derivado do recibo) porque
  // "Cancel" e um novo "Register device" o apagam: ver `closePairing` e `handleRegister`.
  const [txProblem, setTxProblem] = useState<TxProblem | null>(null);

  const isRegisterPendingAny = isCommitPending || isRegisterPending;
  const isRegisterConfirmingAny = isCommitConfirming || isRegisterConfirming;
  const pairError = commitError ?? registerError;
  const isPairError = isCommitError || isRegisterError;

  useEffect(() => {
    if (
      !isCommitSuccess ||
      registerPhase !== "committing" ||
      !salt ||
      !isAddress(addressInput) ||
      !smartAccountAddress
    )
      return;
    setRegisterPhase("registering");
    const attempt = attemptRef.current;
    const timer = setTimeout(async () => {
      if (attempt !== attemptRef.current) return; // Cancelar nos 4 s de espera: não envia o reveal
      const encryptedVaultKey = encryptedVaultKeyRef.current;

      const { dest, value, func } = buildAccountCalls([
        {
          address: DEVICE_REGISTRY_ADDRESS,
          abi: DEVICE_REGISTRY_ABI,
          functionName: "registerDevice",
          args: [addressInput as `0x${string}`, labelInput, salt, encryptedVaultKey],
        },
        {
          address: smartAccountAddress,
          abi: TRUTHID_ACCOUNT_ABI,
          functionName: "addDevice",
          args: [addressInput as `0x${string}`],
        },
      ]);
      sendRegister({
        address: smartAccountAddress,
        abi: TRUTHID_ACCOUNT_ABI,
        functionName: "executeBatch",
        args: [dest, value, func],
      });
    }, 4000);
    return () => clearTimeout(timer);
  }, [isCommitSuccess]);

  useEffect(() => {
    if (!isRegisterSuccess || registerPhase !== "registering") return;
    setRegisterPhase("idle");
    closePairing();
    onDeviceRegistered();
  }, [isRegisterSuccess]);

  // Sem isso, um commit ou reveal que reverte on-chain (ex: endereço já
  // registrado antes) deixava registerPhase preso em "committing"/"registering"
  // pra sempre — o botão "Register device" ficava desabilitado sem nenhuma
  // forma de tentar de novo, mesmo com o formulário ainda preenchido. Mesma
  // classe de bug já corrigida antes em CreateIdentity.tsx (débito #44).
  useEffect(() => {
    if (isCommitError || isRegisterError) setRegisterPhase("idle");
  }, [isCommitError, isRegisterError]);

  // Recibo que reverteu ou não deu para ler: o wagmi lança nos dois e a fase ficava presa em
  // "committing"/"registering" com o botão desabilitado (P120). Só vale na fase do próprio
  // recibo: depois de "Cancel" (fase `idle`) um recibo tardio não reabre o aviso. Um commit que
  // não foi `success` nunca dispara o reveal (o efeito do `isCommitSuccess` exige `success`).
  useEffect(() => {
    if (registerPhase !== "committing") return;
    if (commitOutcome.status === "reverted") {
      setTxProblem({ kind: "commitReverted" });
      setRegisterPhase("idle");
    } else if (commitOutcome.status === "unknown") {
      setTxProblem({ kind: "commitUnknown", error: commitOutcome.error ?? "" });
      setRegisterPhase("idle");
    }
  }, [commitOutcome.status]);

  useEffect(() => {
    if (registerPhase !== "registering") return;
    if (registerOutcome.status === "reverted") {
      setTxProblem({ kind: "registerReverted" });
      setRegisterPhase("idle");
    } else if (registerOutcome.status === "unknown") {
      setTxProblem({ kind: "registerUnknown", error: registerOutcome.error ?? "", hash: registerTxHash });
      setRegisterPhase("idle");
    }
  }, [registerOutcome.status]);

  // Desmontar a tela (troca de aba, sem rotação pendente) durante a cifra também invalida
  // a tentativa em voo.
  useEffect(
    () => () => {
      attemptRef.current++;
    },
    [],
  );

  function closePairing() {
    attemptRef.current++; // invalida a tentativa em voo (cifra ou espera do reveal)
    // Larga as escritas em voo (P123 11c5 a'3-i): o prompt do Ledger não se retrata, mas uma rejeição
    // ou um hash que chega depois do Cancelar não vira mensagem no formulário reaberto. NÃO impede que
    // uma assinatura já dada registre o aparelho, nem faz `onDeviceRegistered` rodar nesse caso.
    resetCommit();
    resetRegister();
    setIsOpen(false);
    setTxProblem(null);
    setAddressInput("");
    setEncryptionKey("");
    setLabelInput("");
    setRegisterPhase("idle");
    setSalt(null);
    setVaultKeyProblem(null);
    setAcceptedCause(null);
    setIsPreparing(false);
    encryptedVaultKeyRef.current = "0x";
  }

  // Devolve a vault key cifrada (hex) pro device, ou "0x" se o usuário
  // aceitou parear sem ela PARA ESTA CAUSA. `null` = parou aqui e já mostrou o motivo.
  // `attempt` é o número da tentativa que chamou (P123 11c5 a'3): se o Cancelar ou o desmonte
  // invalidaram a tentativa durante o `await`, devolve `null` sem tocar no estado (que o `closePairing`
  // já limpou, ou que é de outra tentativa, ou a tela saiu).
  async function prepareEncryptedVaultKey(attempt: number): Promise<Hex | null> {
    let problem: string | null = null;
    let cause: VaultKeyCause = "missing";
    if (!encryptionKey) {
      problem = t("pairDevice.vaultKeyMissing");
    } else {
      try {
        const b64 = await invoke<string>("encrypt_vault_key_for_device", {
          devicePubkeyHex: encryptionKey,
        });
        if (attempt !== attemptRef.current) return null;
        const raw = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
        setAcceptedCause(null); // o aceite era para um problema que deixou de existir
        return `0x${Array.from(raw, (b) => b.toString(16).padStart(2, "0")).join("")}` as Hex;
      } catch (e) {
        if (attempt !== attemptRef.current) return null;
        cause = isVaultKeyInvalidError(String(e))
          ? "invalid"
          : isDevicePubkeyInvalidError(String(e))
            ? "devicekey"
            : "failed";
        problem = cause === "invalid"
          ? t("pairDevice.vaultKeyInvalid")
          : cause === "devicekey"
            ? t("pairDevice.vaultKeyDeviceKeyInvalid")
            : t("pairDevice.vaultKeyFailed", { message: String(e) });
      }
    }
    if (acceptedCause === cause) {
      // O aceite vale para ESTE registro (a'4): se ele não se completar (commit ou reveal rejeitado,
      // revertido ou sem resultado), a nova tentativa mostra o problema de novo em vez de registrar sem
      // a chave em silêncio.
      setAcceptedCause(null);
      return "0x";
    }
    setAcceptedCause(null); // outra causa que não a aceita: a pessoa decide de novo, sob o rótulo novo
    setVaultKeyCause(cause);
    setVaultKeyProblem(problem);
    return null;
  }

  async function handleRegister() {
    if (!isConnected) { openConnectModal(); return; }
    if (!smartAccountAddress || !isAddress(addressInput) || !labelInput) return;

    setVaultKeyProblem(null);
    setTxProblem(null);
    // O erro velho da escrita (commit rejeitado no Ledger) sai já aqui: se esta tentativa parar no
    // problema da chave, ele não fica sob o alerta novo como se fosse desta tentativa (P123 11c5 a'4).
    resetCommit();
    resetRegister();
    setIsPreparing(true);
    const attempt = ++attemptRef.current;
    const encrypted = await prepareEncryptedVaultKey(attempt);
    // Tentativa invalidada pelo Cancelar ou pelo desmonte durante a cifra (a'3): nada é enviado (as
    // conferências dentro de `prepareEncryptedVaultKey` já devolvem `null`; esta é redundante nesse
    // ponto). O papel próprio dela é não soltar o `isPreparing` de uma tentativa NOVA (o Cancelar já
    // o zerou). Só o T5 prova isso: não remova achando que é duplicada.
    if (attempt !== attemptRef.current) return;
    setIsPreparing(false);
    if (encrypted === null) return;
    encryptedVaultKeyRef.current = encrypted;

    const saltBytes = crypto.getRandomValues(new Uint8Array(32));
    const newSalt = `0x${Array.from(saltBytes)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")}` as `0x${string}`;
    setSalt(newSalt);

    // O commitment precisa usar o endereço que vai de fato aparecer como
    // `msg.sender` no DeviceRegistry — a smart account, não o Ledger.
    const commitment = keccak256(
      encodePacked(
        ["address", "bytes32", "address"],
        [addressInput as `0x${string}`, newSalt, smartAccountAddress]
      )
    );

    setRegisterPhase("committing");
    sendCommit({
      address: smartAccountAddress,
      abi: TRUTHID_ACCOUNT_ABI,
      functionName: "execute",
      args: [
        DEVICE_REGISTRY_ADDRESS,
        0n,
        encodeFunctionData({
          abi: DEVICE_REGISTRY_ABI,
          functionName: "commitDevice",
          args: [commitment],
        }),
      ],
    });
  }

  if (!isOpen) {
    return (
      <button onClick={() => setIsOpen(true)}>{t("pairDevice.addDeviceButton")}</button>
    );
  }

  const addressIsValid = addressInput.length === 0 || isAddress(addressInput);

  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>{t("pairDevice.title")}</h3>

<p className="muted">
          <Trans i18nKey="pairDevice.instructions">
            On your phone, open <strong>Devices → Show QR to pair</strong> and
            paste the displayed data here:
          </Trans>
        </p>

        <div className="field">
          <label>{t("pairDevice.deviceAddressLabel")}</label>
          <input
            value={addressInput}
            onChange={(e) => setAddressInput(e.target.value.trim())}
            placeholder="0x..."
            disabled={registerPhase !== "idle"}
            style={{ fontFamily: "monospace" }}
          />
          {!addressIsValid && <p className="error-text">{t("pairDevice.invalidAddress")}</p>}
        </div>

        <div className="field">
          <label>{t("pairDevice.encryptionKeyLabel")}</label>
          <input
            value={encryptionKey}
            onChange={(e) => setEncryptionKey(e.target.value.trim())}
            placeholder="0x03... or 0x04..."
            disabled={registerPhase !== "idle"}
            style={{ fontFamily: "monospace", fontSize: "0.8rem" }}
          />
        </div>

      <div className="field">
        <label>{t("pairDevice.deviceNameLabel")}</label>
        <input
          value={labelInput}
          onChange={(e) => setLabelInput(e.target.value)}
          placeholder="ex: iPhone 15 Pro"
          disabled={registerPhase !== "idle"}
        />
      </div>

      {vaultKeyProblem && (
        <div className="error-text" role="alert">
          <p style={{ margin: "0 0 0.5rem" }}>{vaultKeyProblem}</p>
          {vaultKeyCause !== "devicekey" && (
            <label style={{ display: "flex", gap: "0.5rem", alignItems: "flex-start" }}>
              <input
                type="checkbox"
                checked={acceptedCause === vaultKeyCause}
                onChange={(e) => setAcceptedCause(e.target.checked ? vaultKeyCause : null)}
              />
              <span>
                {vaultKeyCause === "invalid"
                  ? t("pairDevice.allowNoVaultKeyInvalidKey")
                  : vaultKeyCause === "failed"
                    ? t("pairDevice.allowNoVaultKeyFailed")
                    : t("pairDevice.allowNoVaultKey")}
              </span>
            </label>
          )}
        </div>
      )}
      {isPairError && (
        <p className="error-text">
          {pairError?.message?.includes("rejected_by_user")
            ? t("pairDevice.rejectedOnLedger")
            : t("pairDevice.errorPrefix", { message: pairError?.message?.split("\n")[0] })}
        </p>
      )}
      {txProblem && (
        <>
          <p className="error-text">{t(TX_PROBLEM_TEXT[txProblem.kind], { error: txProblem.error })}</p>
          {txProblem.hash && (
            <p className="muted">
              {t("pairDevice.transactionLabel")} <code className="address">{txProblem.hash}</code>
            </p>
          )}
        </>
      )}
      <div className="actions-row">
        <button
          onClick={handleRegister}
          disabled={!isAddress(addressInput) || !labelInput || registerPhase !== "idle" || isPreparing}
        >
          {registerPhase === "committing" && isRegisterPendingAny
            ? t("pairDevice.confirmWallet1")
            : registerPhase === "committing" && isRegisterConfirmingAny
            ? t("pairDevice.waitingNetwork1")
            : registerPhase === "registering" && isRegisterPendingAny
            ? t("pairDevice.confirmWallet2")
            : registerPhase === "registering" && isRegisterConfirmingAny
            ? t("pairDevice.waitingNetwork2")
            : t("pairDevice.registerDevice")}
        </button>
        <button onClick={closePairing}>{t("pairDevice.cancel")}</button>
      </div>
    </div>
  );
}
