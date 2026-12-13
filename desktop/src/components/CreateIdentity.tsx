import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import {
  useAccount,
  useChainId,
  useReadContract,
  useWriteContract,
  useSendTransaction,
  useSignMessage,
} from "wagmi";
import { type Address, hexToSignature, parseEther } from "viem";
import {
  IDENTITY_REGISTRY_ADDRESS,
  IDENTITY_REGISTRY_ABI,
  FACTORY_ADDRESS,
  FACTORY_ABI,
} from "../config/contracts";
import { buildIdentityConsentHash } from "../utils/buildIdentityConsentHash";
import { VAULT_KEY_MESSAGE } from "../config/vaultKey";
import { isVaultKeyRefusedError } from "../utils/deviceKeyError";
import { describeSystemError } from "../utils/systemErrors";
import { useTxOutcome, type TxOutcome } from "../hooks/useTxOutcome";

const USERNAME_REGEX = /^[a-z0-9.\-]{1,64}$/;

const DEFAULT_FUNDING_ETH = "0.001";

// Aviso de um recibo que não deu `success` (P120): `stage` é a transação (1 = createIdentity, 2 =
// createAccount, 3 = envio de ETH). Texto e causa de cada um em `createIdentity.json` (`receipts`).
type TxProblem = {
  stage: 1 | 2 | 3;
  kind: "reverted" | "unknown";
  error?: string;
  hash?: string;
};

const TX_PROBLEM_TEXT = {
  1: { reverted: "createIdentity.receipts.identityReverted", unknown: "createIdentity.receipts.identityUnknown" },
  2: { reverted: "createIdentity.receipts.accountReverted", unknown: "createIdentity.receipts.accountUnknown" },
  3: { reverted: "createIdentity.receipts.fundingReverted", unknown: "createIdentity.receipts.fundingUnknown" },
} as const;

export function CreateIdentity({ smartAccountAddress }: { smartAccountAddress: Address }) {
  const { t } = useTranslation();
  const [username, setUsername] = useState("");
  const [fundingEth, setFundingEth] = useState(DEFAULT_FUNDING_ETH);
  const [step, setStep] = useState<0 | 1 | 2 | 3 | 4>(0);
  const { address } = useAccount();
  const chainId = useChainId();

  const queryClient = useQueryClient();

  const { data: existingUsername } = useReadContract({
    address: IDENTITY_REGISTRY_ADDRESS,
    abi: IDENTITY_REGISTRY_ABI,
    functionName: "getUsernameByController",
    args: [smartAccountAddress],
  });

  const { data: isTaken } = useReadContract({
    address: IDENTITY_REGISTRY_ADDRESS,
    abi: IDENTITY_REGISTRY_ABI,
    functionName: "isUsernameTaken",
    args: [username],
    query: { enabled: username.length > 0 },
  });

  // Step 1 — sign consent (debt #17): proves the wallet that will own the
  // smart account authorizes this exact (username, controller) pairing,
  // before createIdentity is called. Works with any connector — Ledger,
  // WalletConnect, or injected.
  const {
    signMessage: signConsent,
    data: consentSignature,
    isPending: signPending,
    isError: signError,
    error: signErr,
    reset: resetConsent,
  } = useSignMessage();

  const {
    writeContract: createIdentity,
    data: tx1Hash,
    isPending: tx1Pending,
    isError: tx1Error,
    error: tx1Err,
    reset: resetTx1,
  } = useWriteContract();

  const {
    writeContract: deployAccount,
    data: tx2Hash,
    isPending: tx2Pending,
    isError: tx2Error,
    error: tx2Err,
    reset: resetTx2,
  } = useWriteContract();

  const {
    sendTransaction: fundAccount,
    data: tx3Hash,
    isPending: tx3Pending,
    isError: tx3Error,
    error: tx3Err,
    reset: resetTx3,
  } = useSendTransaction();

  // Recibo `reverted` chega como erro no wagmi (não como `isSuccess`) e, sem prazo, o recibo espera
  // para sempre: `useTxOutcome` separa sucesso, revert e "não deu para saber" (P120).
  const tx1Outcome = useTxOutcome(tx1Hash);
  const tx2Outcome = useTxOutcome(tx2Hash);
  const tx3Outcome = useTxOutcome(tx3Hash);

  // Aviso do recibo que reverteu ou não deu para ler. O PRIMEIRO fica: depois de `unknown`, um recibo
  // tardio de `success` (o hook ainda pode trocar `unknown` por um resultado melhor) NÃO avança a
  // tela (decisão do dono): o `success` abaixo só vale sem aviso da própria transação. Sai em
  // `handleStartOver` e em `handleRetry`.
  const [txProblem, setTxProblem] = useState<TxProblem | null>(null);
  // O reenvio depois de um erro de envio (a carteira recusou) deixa `tx2Hash`, `tx2Pending` e `step`
  // como estavam: sem este contador nas dependências dos efeitos de envio, o clique em "Try again"
  // zerava o estado e nada reenviava.
  const [attempt, setAttempt] = useState(0);

  const tx1Confirming = tx1Outcome.status === "pending";
  const tx1Success = tx1Outcome.status === "success" && txProblem?.stage !== 1;
  const tx2Confirming = tx2Outcome.status === "pending";
  const tx2Success = tx2Outcome.status === "success" && txProblem?.stage !== 2;
  const tx3Confirming = tx3Outcome.status === "pending";
  const tx3Success = tx3Outcome.status === "success" && txProblem?.stage !== 3;

  // ── Vault key derivation ──────────────────────────────────────────────────
  const [vaultKeyDerived, setVaultKeyDerived] = useState(false);
  // Erro cru do Rust (derivação recusada, ou falha ao checar a chave guardada, P123 11c6): antes os dois
  // `.catch` eram vazios e a tela só oferecia "configurar chave". O texto é escolhido ao renderizar.
  const [vaultKeyError, setVaultKeyError] = useState<string | null>(null);

  const {
    signMessage: signVaultKey,
    data: vaultKeySig,
    isPending: signVaultPending,
    isError: signVaultError,
    error: signVaultErr,
  } = useSignMessage();

  useEffect(() => {
    if (!vaultKeySig) return;
    try {
      const { r, s, v } = hexToSignature(vaultKeySig);
      if (v == null) return;
      invoke("derive_vault_key_from_wallet", { r, s, v: Number(v) })
        .then(() => {
          setVaultKeyError(null);
          setVaultKeyDerived(true);
        })
        .catch((e) => setVaultKeyError(String(e)));
    } catch {
      // ignore
    }
  }, [vaultKeySig]);

  useEffect(() => {
    // Check if vault key already exists (from a previous session)
    invoke<boolean>("vault_key_exists")
      .then(setVaultKeyDerived)
      .catch((e) => setVaultKeyError(String(e)));
  }, []);

  const overallError = signErr ?? tx1Err ?? tx2Err ?? tx3Err;
  const hasError = signError || tx1Error || tx2Error || tx3Error;

  useEffect(() => {
    if (consentSignature) setStep(2);
  }, [consentSignature]);

  useEffect(() => {
    if (tx1Success) setStep(3);
  }, [tx1Success]);

  useEffect(() => {
    if (tx2Success) setStep(4);
  }, [tx2Success]);

  useEffect(() => {
    if (tx3Success || tx1Success) queryClient.invalidateQueries();
  }, [tx3Success, tx1Success, queryClient]);

  // Recibo que reverteu ou não deu para ler: o wagmi lança nos dois e a tela ficava parada no passo
  // 2/4, 3/4 ou 4/4, sem texto e sem saída (P120). Só o passo da própria transação grava o aviso.
  function recordProblem(stage: TxProblem["stage"], outcome: TxOutcome, hash?: `0x${string}`) {
    if (outcome.status !== "reverted" && outcome.status !== "unknown") return;
    setTxProblem((prev) => prev ?? { stage, kind: outcome.status as TxProblem["kind"], error: outcome.error, hash });
  }

  useEffect(() => {
    if (step === 2) recordProblem(1, tx1Outcome, tx1Hash);
  }, [tx1Outcome.status, tx1Hash]);

  useEffect(() => {
    if (step === 3) recordProblem(2, tx2Outcome, tx2Hash);
  }, [tx2Outcome.status, tx2Hash]);

  useEffect(() => {
    if (step === 4) recordProblem(3, tx3Outcome, tx3Hash);
  }, [tx3Outcome.status, tx3Hash]);

  // Guards contra disparo duplicado: `writeContract`/`sendTransaction` (React
  // Query `mutate`) não atualiza `isPending` no mesmo tick da chamada — se o
  // efeito rodar de novo antes do próximo render, `!tx1Pending` ainda lê
  // `false` e a mutation dispara duas vezes (achado real: duas chamadas
  // `eth_sendTransaction` concorrentes brigando pelo mesmo HID da Ledger,
  // travando o dispositivo sem erro nenhum). O ref é síncrono, então cobre a
  // janela que o state assíncrono não cobre.
  const tx1Submitted = useRef(false);
  const tx2Submitted = useRef(false);
  const tx3Submitted = useRef(false);

  useEffect(() => {
    if (
      consentSignature &&
      step === 2 &&
      !tx1Hash &&
      !tx1Pending &&
      !tx1Confirming &&
      !tx1Submitted.current
    ) {
      tx1Submitted.current = true;
      const { r, s, v } = hexToSignature(consentSignature);
      if (v === undefined) throw new Error(t("createIdentity.errors.unexpectedConsentFormat"));
      createIdentity({
        address: IDENTITY_REGISTRY_ADDRESS,
        abi: IDENTITY_REGISTRY_ABI,
        functionName: "createIdentity",
        args: [username, smartAccountAddress, Number(v), r, s],
      });
    }
  }, [consentSignature, step, tx1Hash, tx1Pending, tx1Confirming, createIdentity, username, smartAccountAddress]);

  useEffect(() => {
    if (
      tx1Success &&
      step === 3 &&
      !tx2Hash &&
      !tx2Pending &&
      !tx2Confirming &&
      !tx2Submitted.current
    ) {
      tx2Submitted.current = true;
      deployAccount({
        address: FACTORY_ADDRESS,
        abi: FACTORY_ABI,
        functionName: "createAccount",
        args: [address!, 0n],
      });
    }
  }, [tx1Success, step, tx2Hash, tx2Pending, tx2Confirming, deployAccount, address, attempt]);

  useEffect(() => {
    if (
      tx2Success &&
      step === 4 &&
      !tx3Hash &&
      !tx3Pending &&
      !tx3Confirming &&
      !tx3Submitted.current
    ) {
      tx3Submitted.current = true;
      const value = (() => {
        try {
          return parseEther(fundingEth);
        } catch {
          return parseEther(DEFAULT_FUNDING_ETH);
        }
      })();
      // Explicit gas instead of relying on auto-estimation: `smartAccountAddress`
      // was deployed by tx2 just moments earlier, and estimating gas for a
      // transfer to it can race a public RPC node that hasn't caught up with
      // the new contract code yet — silently underestimating as a plain EOA
      // transfer (21000) instead of a call into `receive()` (~21220 measured).
      // The account's `receive()` is a trivial empty function, so a small
      // fixed margin above the measured cost is safe.
      fundAccount({ to: smartAccountAddress, value, gas: 30_000n });
    }
  }, [tx2Success, step, tx3Hash, tx3Pending, tx3Confirming, fundAccount, smartAccountAddress, fundingEth, attempt]);

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setStep(1);
    const consentHash = buildIdentityConsentHash({
      chainId,
      identityRegistryAddress: IDENTITY_REGISTRY_ADDRESS,
      username,
      controller: smartAccountAddress,
    });
    signConsent({ message: { raw: consentHash } });
  }

  // Quem tem saída em cada passo. O envio de ETH reenvia depois de erro de envio ou de recibo `reverted`
  // (nenhum ETH saiu); depois de `unknown` NÃO: a transação pode estar minerada e reenviar financiaria a
  // conta duas vezes. Nesse caso a tela é o cartão de `fundingUnknown`, sem botão de reenvio.
  const fundingUnknown = txProblem?.stage === 3 && txProblem.kind === "unknown";
  const canStartOver = step === 2 && txProblem?.stage === 1;
  const canRetryAccount = step === 3 && (tx2Error || txProblem?.stage === 2);
  const canRetryFunding = step === 4 && !fundingUnknown && (tx3Error || txProblem?.stage === 3);

  // Saída do passo 2/4 (reverted ou unknown): volta ao formulário. Não reenvia nada sozinha: a pessoa
  // clica em "Register identity" e assina o consentimento de novo. As escritas e a assinatura antigas
  // são zeradas (o `data` antigo não pode ser lido como o da tentativa nova) e as leituras da chain são
  // refeitas: depois de um `unknown` a identidade pode existir, e o nome tomado passa a aparecer.
  function handleStartOver() {
    tx1Submitted.current = false;
    setTxProblem(null);
    resetConsent();
    resetTx1();
    setStep(0);
    queryClient.invalidateQueries();
  }

  // Saída dos passos 3/4 e 4/4: reenvia a transação. Depois de `unknown` só o createAccount reenvia
  // (a factory devolve a conta que já existe em vez de falhar, `TruthIDAccountFactory.sol:77-79`).
  function handleRetry() {
    if (canRetryAccount) {
      tx2Submitted.current = false;
      setTxProblem(null);
      resetTx2();
      setAttempt((n) => n + 1);
    } else if (canRetryFunding) {
      tx3Submitted.current = false;
      setTxProblem(null);
      resetTx3();
      setAttempt((n) => n + 1);
    }
  }

  const isValidFormat = USERNAME_REGEX.test(username);
  const isFundingValid = (() => {
    try {
      return parseEther(fundingEth) > 0n;
    } catch {
      return false;
    }
  })();

  const isFormPending =
    signPending || tx1Pending || tx1Confirming || tx2Pending || tx2Confirming || tx3Pending || tx3Confirming;
  // Nome e valor ficam travados enquanto o fluxo anda (passo > 0), não só com algo pendente: o "Try again"
  // do envio de ETH relê `fundingEth` (um valor inválido cairia em 0.001 em silêncio). "Start over" volta
  // ao passo 0 e os reabre; os botões de saída não leem `fieldsLocked`.
  const fieldsLocked = isFormPending || step > 0;
  const canSubmit = step === 0 && isValidFormat && !isTaken && !isFormPending && isFundingValid;

  if (existingUsername) {
    return (
      <div className="card">
        <p className="muted" style={{ marginBottom: "0.25rem" }}>{t("createIdentity.identityAlreadyRegistered")}</p>
        <strong>@{existingUsername as string}</strong>
      </div>
    );
  }

  // Chave do vault: oferecida no cartão de sucesso e no de "financiamento não confirmado".
  const vaultKeySection = (
    <>
      {!vaultKeyDerived && (
        <div style={{ marginTop: "1.5rem", paddingTop: "1rem", borderTop: "1px solid var(--color-border)" }}>
          <p className="muted" style={{ marginBottom: "0.75rem", lineHeight: "1.5" }}>
            {t("createIdentity.vaultKey.intro")}
          </p>
          {signVaultError && (
            <p className="error-text">
              {signVaultErr?.message?.includes("rejected_by_user")
                ? t("createIdentity.vaultKey.signatureRejected")
                : t("createIdentity.errors.prefixed", { message: signVaultErr?.message?.split("\n")[0] })}
            </p>
          )}
          {vaultKeyError !== null && (
            <p className="error-text">
              {isVaultKeyRefusedError(vaultKeyError)
                ? t("createIdentity.vaultKey.refused")
                : describeSystemError(vaultKeyError)}
            </p>
          )}
          <button
            onClick={() => {
              setVaultKeyError(null);
              signVaultKey({ message: VAULT_KEY_MESSAGE });
            }}
            disabled={signVaultPending}
          >
            {signVaultPending ? t("createIdentity.vaultKey.confirmSignature") : t("createIdentity.vaultKey.setupButton")}
          </button>
        </div>
      )}

      {vaultKeyDerived && (
        <p className="muted" style={{ marginTop: "0.75rem" }}>
          {t("createIdentity.vaultKey.ready")}
        </p>
      )}
    </>
  );

  if (tx3Success) {
    return (
      <div className="card">
        <p className="muted" style={{ marginBottom: "0.25rem" }}>{t("createIdentity.identityCreatedSuccess")}</p>
        <strong>@{username}</strong>
        <p className="muted" style={{ marginTop: "0.5rem" }}>
          {t("createIdentity.fundedWith", { amount: fundingEth })}
        </p>
        {vaultKeySection}
      </div>
    );
  }

  // Envio de ETH sem resposta: a transação pode estar minerada. Tela final, sem botão de reenvio: o
  // `success` tardio do mesmo hash também não a troca (`tx3Success` é falso com o aviso do passo 3).
  if (txProblem?.stage === 3 && txProblem.kind === "unknown") {
    return (
      <div className="card">
        <p className="muted" style={{ marginBottom: "0.25rem" }}>{t("createIdentity.receipts.fundingUnknownTitle")}</p>
        <strong>@{username}</strong>
        <p className="error-text" style={{ marginTop: "0.5rem" }}>
          {t(TX_PROBLEM_TEXT[3].unknown, { error: txProblem.error })}
        </p>
        <p className="muted">
          {t("createIdentity.receipts.transactionLabel")} <code className="address">{txProblem.hash}</code>
        </p>
        <p className="muted">
          {t("createIdentity.receipts.smartAccountLabel")} <code className="address">{smartAccountAddress}</code>
        </p>
        {vaultKeySection}
      </div>
    );
  }

  const steps = [
    { num: 1, label: t("createIdentity.steps.signingConsent"), active: step >= 1, done: step > 1 || !!consentSignature },
    { num: 2, label: t("createIdentity.steps.creatingIdentity"), active: step >= 2, done: step > 2 || tx1Success },
    { num: 3, label: t("createIdentity.steps.deployingAccount"), active: step >= 3, done: step > 3 || tx2Success },
    { num: 4, label: t("createIdentity.steps.fundingAccount"), active: step >= 4, done: tx3Success },
  ];

  return (
    <form onSubmit={handleSubmit} className="card">
      <h2>{t("createIdentity.form.title")}</h2>

      <div className="field">
        <input
          value={username}
          onChange={(e) => setUsername(e.target.value.toLowerCase())}
          placeholder={t("createIdentity.form.usernamePlaceholder")}
          disabled={fieldsLocked}
        />
      </div>

      {username.length > 0 && !isValidFormat && (
        <p className="muted">{t("createIdentity.form.usernameFormatHint")}</p>
      )}

      {isValidFormat && isTaken && (
        <p className="muted">{t("createIdentity.form.usernameTaken")}</p>
      )}

      <div className="field" style={{ marginTop: "0.75rem" }}>
        <label className="muted" style={{ display: "block", marginBottom: "0.25rem", fontSize: "0.85rem" }}>
          {t("createIdentity.form.fundingLabel")}
        </label>
        <input
          value={fundingEth}
          onChange={(e) => setFundingEth(e.target.value)}
          placeholder={DEFAULT_FUNDING_ETH}
          disabled={fieldsLocked}
          style={{ width: "8rem" }}
        />
      </div>

      {!isFundingValid && fundingEth.length > 0 && (
        <p className="muted">{t("createIdentity.form.fundingInvalid")}</p>
      )}

      <div className="muted" style={{ marginTop: "0.75rem", fontSize: "0.85rem", lineHeight: "1.5" }}>
        {t("createIdentity.form.explanation")}
      </div>

      {step > 0 && (
        <div style={{ marginTop: "1rem" }}>
          {steps.map((s) => (
            <div
              key={s.num}
              style={{
                display: "flex",
                alignItems: "center",
                gap: "0.5rem",
                padding: "0.25rem 0",
                opacity: s.active ? 1 : 0.4,
              }}
            >
              <span>{s.done ? "✓" : s.active ? "●" : "○"}</span>
              <span>{s.label}</span>
            </div>
          ))}
        </div>
      )}

      {hasError && (
        <p className="error-text" style={{ marginTop: "0.5rem" }}>
          {overallError?.message?.includes("rejected_by_user")
            ? t("createIdentity.errors.rejectedOnLedger")
            : t("createIdentity.errors.prefixed", {
                message: overallError?.message?.split("\n")[0] ?? t("createIdentity.errors.operationFailed"),
              })}
        </p>
      )}

      {txProblem && (
        <>
          <p className="error-text" style={{ marginTop: "0.5rem" }}>
            {t(TX_PROBLEM_TEXT[txProblem.stage][txProblem.kind], { error: txProblem.error })}
          </p>
          {txProblem.kind === "unknown" && (
            <p className="muted">
              {t("createIdentity.receipts.transactionLabel")} <code className="address">{txProblem.hash}</code>
            </p>
          )}
        </>
      )}

      {canStartOver && (
        <button type="button" onClick={handleStartOver} style={{ marginTop: "0.5rem" }}>
          {t("createIdentity.actions.startOver")}
        </button>
      )}

      {canRetryAccount || canRetryFunding ? (
        <button type="button" onClick={handleRetry} style={{ marginTop: "0.5rem" }}>
          {txProblem?.stage === 2 && txProblem.kind === "unknown"
            ? t("createIdentity.actions.sendAgain")
            : t("createIdentity.actions.tryAgain")}
        </button>
      ) : null}

      {step === 0 && (
        <button type="submit" disabled={!canSubmit}>
          {t("createIdentity.actions.registerIdentity")}
        </button>
      )}

      {step === 1 && (
        <button type="button" disabled>
          {signPending ? t("createIdentity.vaultKey.confirmSignature") : t("createIdentity.actions.step1of4")}
        </button>
      )}

      {step === 2 && (
        <button type="button" disabled>
          {tx1Pending
            ? t("createIdentity.actions.confirmTx2InWallet")
            : tx1Confirming
            ? t("createIdentity.actions.waitingForConfirmation")
            : t("createIdentity.actions.step2of4")}
        </button>
      )}

      {step === 3 && (
        <button type="button" disabled>
          {tx2Pending
            ? t("createIdentity.actions.confirmTx3InWallet")
            : tx2Confirming
            ? t("createIdentity.actions.waitingForConfirmation")
            : t("createIdentity.actions.step3of4")}
        </button>
      )}

      {step === 4 && (
        <button type="button" disabled>
          {tx3Pending
            ? t("createIdentity.actions.confirmTx4InWallet")
            : tx3Confirming
            ? t("createIdentity.actions.waitingForConfirmation")
            : t("createIdentity.actions.step4of4")}
        </button>
      )}
    </form>
  );
}
