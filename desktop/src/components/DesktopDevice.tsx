import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import { useAccount, useReadContract, useWriteContract } from "wagmi";
import { keccak256, encodePacked, encodeFunctionData } from "viem";
import { DEVICE_REGISTRY_ADDRESS, DEVICE_REGISTRY_ABI, TRUTHID_ACCOUNT_ABI } from "../config/contracts";
import { useWalletModal } from "../contexts/WalletModalContext";
import { useIdentity } from "../contexts/IdentityContext";
import { buildAccountCalls } from "../utils/buildAccountCalls";
import { LocalSignerStatus } from "./LocalSignerStatus";
import { DeviceKeyReset } from "./DeviceKeyReset";
import { DeviceKeyCreateInFile } from "./DeviceKeyCreateInFile";
import { isInvalidDeviceKeyError, isKeyringUnavailableError } from "../utils/deviceKeyError";
import { useTxOutcome } from "../hooks/useTxOutcome";

// Aviso de um recibo que não deu `success` (P120). Texto e causa de cada um em `desktopDevice.json`.
type TxProblem = {
  kind: "commitReverted" | "commitUnknown" | "registerReverted" | "registerUnknown";
  error?: string;
  hash?: string;
};

const TX_PROBLEM_TEXT = {
  commitReverted: "desktopDevice.commitReverted",
  commitUnknown: "desktopDevice.commitUnknown",
  registerReverted: "desktopDevice.registerReverted",
  registerUnknown: "desktopDevice.registerUnknown",
} as const;

// invoke() é a ponte entre React e Rust.
// Quando chamamos invoke("get_or_create_device_key"), o Tauri executa a
// função Rust correspondente e devolve o resultado para o JavaScript.
// É como uma API interna do app — sem servidor, sem rede.
//
// Desde a 14.8, as duas transações abaixo passam por `execute`/`executeBatch`
// na smart account (mesma razão do PairDevice.tsx: `msg.sender` do
// DeviceRegistry precisa ser o `controller` da identidade, que agora é a
// smart account, não o Ledger).

export function DesktopDevice({ onRegistered }: { onRegistered: () => void }) {
  const { t } = useTranslation();
  const [address, setAddress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { isConnected } = useAccount();
  const { smartAccountAddress } = useIdentity();
  const { openConnectModal } = useWalletModal();
  const queryClient = useQueryClient();

  // Pede ao Rust para gerar/recuperar a chave do keyring. Roda na primeira
  // renderização e de novo depois de redefinir uma chave inválida (P112).
  function loadAddress() {
    setError(null);
    invoke<string>("get_or_create_device_key")
      .then(setAddress)
      .catch((e) => setError(String(e)));
  }

  useEffect(() => {
    loadAddress();
  }, []);

  // Consulta a blockchain: este desktop já está registrado como device?
  const { data: isActive, refetch } = useReadContract({
    address: DEVICE_REGISTRY_ADDRESS,
    abi: DEVICE_REGISTRY_ABI,
    functionName: "isDeviceActive",
    args: [address as `0x${string}`],
    query: { enabled: !!address },
  });

  // Registro em 2 passos (commit-reveal) — esconde o devicePubKey até a
  // confirmação. Sem isso, alguém observando a mempool poderia ver o
  // endereço do device pendente e registrá-lo primeiro para a própria
  // identidade (front-running — ver auditoria de segurança, achado #7).
  const [phase, setPhase] = useState<"idle" | "committing" | "registering">("idle");
  const [salt, setSalt] = useState<`0x${string}` | null>(null);

  const { writeContract: sendCommit, data: commitHash, isPending: isCommitPending, isError: isCommitError, error: commitError, reset: resetCommit } = useWriteContract();
  const { writeContract: sendRegister, data: registerHash, isPending: isRegisterPending, isError: isRegisterError, error: registerError, reset: resetRegister } = useWriteContract();

  // Recibo `reverted` chega como erro no wagmi (não como `isSuccess`) e, sem prazo, o recibo espera
  // para sempre: `useTxOutcome` separa sucesso, revert e "não deu para saber" (P120).
  const commitOutcome = useTxOutcome(commitHash);
  const registerOutcome = useTxOutcome(registerHash);
  const isCommitConfirming = commitOutcome.status === "pending";
  const isCommitSuccess = commitOutcome.status === "success" || commitOutcome.status === "reverted";
  const isRegisterConfirming = registerOutcome.status === "pending";
  const isRegisterSuccess = registerOutcome.status === "success";

  // Aviso do recibo que reverteu ou não deu para ler: some no próximo "Register this desktop".
  const [txProblem, setTxProblem] = useState<TxProblem | null>(null);

  const isPending = isCommitPending || isRegisterPending;
  const isConfirming = isCommitConfirming || isRegisterConfirming;
  const writeError = commitError ?? registerError;
  const isWriteError = isCommitError || isRegisterError;

  useEffect(() => {
    if (!isCommitSuccess || phase !== "committing" || !address || !salt || !smartAccountAddress) return;
    setPhase("registering");
    // O contrato exige block.number > commitBlock (RevealTooEarly).
    // Base mina a cada ~2s, então 4s garante que estamos no próximo bloco.
    const timer = setTimeout(() => {
      const { dest, value, func } = buildAccountCalls([
        {
          address: DEVICE_REGISTRY_ADDRESS,
          abi: DEVICE_REGISTRY_ABI,
          functionName: "registerDevice",
          args: [address as `0x${string}`, "This Desktop", salt, "0x"],
        },
        {
          address: smartAccountAddress,
          abi: TRUTHID_ACCOUNT_ABI,
          functionName: "addDevice",
          args: [address as `0x${string}`],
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
    if (!isRegisterSuccess || phase !== "registering") return;
    setPhase("idle");
    queryClient.invalidateQueries();
    setTimeout(() => { refetch(); onRegistered(); }, 3000);
  }, [isRegisterSuccess]);

  useEffect(() => {
    if (isCommitError || isRegisterError) setPhase("idle");
  }, [isCommitError, isRegisterError]);

  // Recibo que reverteu ou não deu para ler: o wagmi lança nos dois e a fase ficava presa em
  // "committing"/"registering" com o botão desabilitado (P120). Um commit que não foi `success`
  // nunca dispara o reveal (o efeito do `isCommitSuccess` exige `success`).
  useEffect(() => {
    if (phase !== "committing") return;
    if (commitOutcome.status === "reverted") {
      setTxProblem({ kind: "commitReverted" });
      setPhase("idle");
    } else if (commitOutcome.status === "unknown") {
      setTxProblem({ kind: "commitUnknown", error: commitOutcome.error ?? "" });
      setPhase("idle");
    }
  }, [commitOutcome.status]);

  useEffect(() => {
    if (phase !== "registering") return;
    if (registerOutcome.status === "reverted") {
      setTxProblem({ kind: "registerReverted" });
      setPhase("idle");
    } else if (registerOutcome.status === "unknown") {
      setTxProblem({ kind: "registerUnknown", error: registerOutcome.error ?? "", hash: registerHash });
      setPhase("idle");
    }
  }, [registerOutcome.status]);

  function handleRegister() {
    if (!isConnected) { openConnectModal(); return; }
    if (!address || !smartAccountAddress) return;

    setTxProblem(null);
    // Como o PairDevice: o hash e o erro da tentativa anterior (inclusive o do reveal) somem na hora.
    resetCommit();
    resetRegister();

    const saltBytes = crypto.getRandomValues(new Uint8Array(32));
    const newSalt = `0x${Array.from(saltBytes)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("")}` as `0x${string}`;
    setSalt(newSalt);

    const commitment = keccak256(
      encodePacked(
        ["address", "bytes32", "address"],
        [address as `0x${string}`, newSalt, smartAccountAddress]
      )
    );

    setPhase("committing");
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

  const isBusy = phase !== "idle";

  if (error) {
    return (
      <>
        <p className="error-text">
          {t("desktopDevice.keyringError", { error })}
        </p>
        {isInvalidDeviceKeyError(error) && <DeviceKeyReset onReset={loadAddress} />}
        {isKeyringUnavailableError(error) && (
          <>
            <div className="actions-row">
              <button onClick={loadAddress}>{t("desktopDevice.retry")}</button>
            </div>
            <DeviceKeyCreateInFile onCreated={loadAddress} />
          </>
        )}
      </>
    );
  }

  if (!address) {
    return <p className="muted">{t("desktopDevice.initializing")}</p>;
  }

  return (
    <>
    <div className="card">
      <h3 style={{ marginTop: 0 }}>{t("desktopDevice.title")}</h3>
      <code className="address">
        {address.slice(0, 10)}…{address.slice(-6)}
      </code>
      <div style={{ marginTop: "0.75rem" }}>
        {isActive ? (
          <span className="status-badge status-badge--active">✓ {t("desktopDevice.registered")}</span>
        ) : (
          <>
            <span className="status-badge status-badge--revoked">{t("desktopDevice.notRegistered")}</span>
            {isWriteError && (
              <p className="error-text">
                {writeError?.message?.includes("rejected_by_user")
                  ? t("desktopDevice.rejectedOnLedger")
                  : t("desktopDevice.errorPrefix", { message: writeError?.message?.split("\n")[0] })}
              </p>
            )}
            {txProblem && (
              <>
                <p className="error-text">{t(TX_PROBLEM_TEXT[txProblem.kind], { error: txProblem.error })}</p>
                {txProblem.hash && (
                  <p className="muted">
                    {t("desktopDevice.transactionLabel")} <code className="address">{txProblem.hash}</code>
                  </p>
                )}
              </>
            )}
            <div className="actions-row">
              <button onClick={handleRegister} disabled={isBusy}>
                {phase === "committing" && isPending
                  ? t("desktopDevice.confirmWallet1")
                  : phase === "committing" && isConfirming
                  ? t("desktopDevice.waitingNetwork1")
                  : phase === "registering" && isPending
                  ? t("desktopDevice.confirmWallet2")
                  : phase === "registering" && isConfirming
                  ? t("desktopDevice.waitingNetwork2")
                  : t("desktopDevice.registerButton")}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
    <LocalSignerStatus />
    </>
  );
}
