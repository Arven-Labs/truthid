import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { useAccount, useReadContract, useWriteContract } from "wagmi";
import { useQueryClient } from "@tanstack/react-query";
import { isAddress, type Address } from "viem";
import {
  RECOVERY_MANAGER_ADDRESS,
  RECOVERY_MANAGER_ABI,
  TRUTHID_ACCOUNT_ABI,
} from "../config/contracts";
import { useIdentity } from "../contexts/IdentityContext";
import { useWalletModal } from "../contexts/WalletModalContext";
import { buildAccountCalls } from "../utils/buildAccountCalls";
import { useTxOutcome, type TxOutcome } from "../hooks/useTxOutcome";
import { controllerHasIdentity } from "../services/controllerHasIdentity";

function formatAddress(addr: string) {
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

// P120: aviso de uma transação que reverteu ou cujo resultado não deu para saber. Derivado do
// resultado do hash atual, sem estado próprio: some quando um novo envio começa ou a escrita é zerada.
function TxOutcomeNotice({ outcome }: { outcome: TxOutcome }) {
  const { t } = useTranslation();
  if (outcome.status === "reverted") return <p className="error-text">{t("guardianManagement.txReverted")}</p>;
  if (outcome.status === "unknown") {
    return <p className="error-text">{t("guardianManagement.txUnknown", { error: outcome.error })}</p>;
  }
  return null;
}

// P44: timelockSecs tem 7 dias como default só pra cobrir a janela breve
// antes do TIMELOCK() do contrato carregar — assim que a leitura resolve,
// os call sites passam o valor real, única fonte de verdade.
function timeRemaining(t: TFunction, proposedAt: bigint, timelockSecs: bigint = 7n * 86400n): string {
  const now = BigInt(Math.floor(Date.now() / 1000));
  const deadline = proposedAt + timelockSecs;
  if (now >= deadline) return t("guardianManagement.timeRemainingReady");
  const diff = Number(deadline - now);
  const d = Math.floor(diff / 86400);
  const h = Math.floor((diff % 86400) / 3600);
  const m = Math.floor((diff % 3600) / 60);
  return t("guardianManagement.timeRemaining", { d, h, m });
}

type ProposalStatus = "none" | "active" | "executed" | "cancelled";

export function GuardianManagement() {
  const { t } = useTranslation();
  const { username, smartAccountAddress } = useIdentity();
  const { address: connectedAddress, isConnected } = useAccount();
  const { openConnectModal } = useWalletModal();
  const queryClient = useQueryClient();

  // P120 (limite 17): o propor espera a conferência de identidade antes de enviar; se a tela foi
  // desmontada nesse meio-tempo (painel recolhido), a carteira não abre o prompt de uma ação deixada para trás.
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // ── Reads ──────────────────────────────────────────────────────────────────

  const { data: guardianConfig, isLoading: isGuardianConfigLoading, refetch: refetchConfig } = useReadContract({
    address: RECOVERY_MANAGER_ADDRESS,
    abi: RECOVERY_MANAGER_ABI,
    functionName: "getGuardianConfig",
    args: [username],
    query: { enabled: !!username },
  });

  const guardians = useMemo(() => guardianConfig?.guardians ?? [], [guardianConfig]);
  const threshold = guardianConfig?.threshold ?? 0n;
  const isConfigured = guardians.length > 0;

  const { data: proposal, refetch: refetchProposal } = useReadContract({
    address: RECOVERY_MANAGER_ADDRESS,
    abi: RECOVERY_MANAGER_ABI,
    functionName: "getProposal",
    args: [username],
    query: { enabled: !!username },
  });

  const proposalStatus: ProposalStatus = useMemo(() => {
    if (!proposal || !proposal.exists) return "none";
    if (proposal.executed) return "executed";
    if (proposal.cancelled) return "cancelled";
    return "active";
  }, [proposal]);

  const isGuardian = useMemo(
    () => !!connectedAddress && guardians.some((g) => g.toLowerCase() === connectedAddress.toLowerCase()),
    [connectedAddress, guardians],
  );

  const { data: hasApproved, isLoading: isHasApprovedLoading, refetch: refetchHasApproved } = useReadContract({
    address: RECOVERY_MANAGER_ADDRESS,
    abi: RECOVERY_MANAGER_ABI,
    functionName: "hasGuardianApproved",
    args: proposalStatus === "active" ? [username, connectedAddress as Address] : undefined,
    query: { enabled: proposalStatus === "active" && !!connectedAddress && isGuardian },
  });

  // Depois de um final ruim (revert ou resultado desconhecido) nenhuma das 3 leituras pode ficar
  // velha: o sucesso invalida tudo, e o texto do aviso manda a pessoa conferir a tela.
  const refetchAfterBadOutcome = () => {
    refetchConfig();
    refetchProposal();
    refetchHasApproved();
  };

  const { data: timelock } = useReadContract({
    address: RECOVERY_MANAGER_ADDRESS,
    abi: RECOVERY_MANAGER_ABI,
    functionName: "TIMELOCK",
    args: [],
  });

  // ── Configure guardians ────────────────────────────────────────────────────

  const [showConfigForm, setShowConfigForm] = useState(false);
  const [guardianInputs, setGuardianInputs] = useState<string[]>([""]);
  const [thresholdInput, setThresholdInput] = useState(3);
  const [configError, setConfigError] = useState<string | null>(null);

  const {
    writeContract: sendConfig,
    data: configTxHash,
    isPending: isConfigPending,
    isError: isConfigError,
    error: configWriteError,
    reset: resetConfig,
  } = useWriteContract();

  // Revert chega como `isError` no wagmi e a espera não tem prazo: `useTxOutcome` separa sucesso,
  // revert e "não deu para saber" (P120). Depois de um final ruim a tela relê o que a ação mexe.
  const configOutcome = useTxOutcome(configTxHash);
  const isConfigConfirming = configOutcome.status === "pending";

  useEffect(() => {
    if (configOutcome.status === "success") {
      setShowConfigForm(false);
      queryClient.invalidateQueries();
      setTimeout(() => { refetchConfig(); refetchProposal(); }, 3000);
    } else if (configOutcome.status === "reverted" || configOutcome.status === "unknown") {
      refetchAfterBadOutcome();
    }
  }, [configOutcome.status]);

  function handleConfigure() {
    if (!isConnected) { openConnectModal(); return; }
    if (!smartAccountAddress) {
      setConfigError(t("guardianManagement.smartAccountNotReady"));
      return;
    }
    setConfigError(null);

    const validAddresses = guardianInputs
      .map((a) => a.trim())
      .filter((a) => a.length > 0);

    if (validAddresses.length === 0) {
      setConfigError(t("guardianManagement.addAtLeastOneGuardian"));
      return;
    }
    if (validAddresses.some((a) => !isAddress(a))) {
      setConfigError(t("guardianManagement.invalidAddresses"));
      return;
    }
    if (thresholdInput < 1 || thresholdInput > validAddresses.length) {
      setConfigError(t("guardianManagement.thresholdRange"));
      return;
    }

    const { dest, value, func } = buildAccountCalls([
      {
        address: RECOVERY_MANAGER_ADDRESS,
        abi: RECOVERY_MANAGER_ABI,
        functionName: "configureGuardians",
        args: [username, validAddresses as Address[], BigInt(thresholdInput)],
      },
    ]);
    sendConfig({
      address: smartAccountAddress,
      abi: TRUTHID_ACCOUNT_ABI,
      functionName: "execute",
      args: [dest[0], value[0], func[0]],
    });
  }

  function addGuardianField() {
    setGuardianInputs([...guardianInputs, ""]);
  }

  function updateGuardianField(idx: number, val: string) {
    const next = [...guardianInputs];
    next[idx] = val;
    setGuardianInputs(next);
  }

  function removeGuardianField(idx: number) {
    if (guardianInputs.length <= 1) return;
    setGuardianInputs(guardianInputs.filter((_, i) => i !== idx));
  }

  // ── Propose recovery ───────────────────────────────────────────────────────

  const [newController, setNewController] = useState("");
  const [proposeError, setProposeError] = useState<string | null>(null);

  const {
    writeContract: sendPropose,
    data: proposeTxHash,
    isPending: isProposePending,
    isError: isProposeError,
    error: proposeWriteError,
  } = useWriteContract();

  const proposeOutcome = useTxOutcome(proposeTxHash);
  const isProposeConfirming = proposeOutcome.status === "pending";

  useEffect(() => {
    if (proposeOutcome.status === "success") {
      setNewController("");
      queryClient.invalidateQueries();
      setTimeout(refetchProposal, 3000);
    } else if (proposeOutcome.status === "reverted" || proposeOutcome.status === "unknown") {
      refetchAfterBadOutcome();
    }
  }, [proposeOutcome.status]);

  // P120 (limite 17): a conferência de identidade é assíncrona; o botão fica desabilitado até ela voltar.
  const [isCheckingPropose, setIsCheckingPropose] = useState(false);

  async function handlePropose() {
    if (!isConnected) { openConnectModal(); return; }
    setProposeError(null);
    const novoController = newController.trim();
    if (!isAddress(novoController)) {
      setProposeError(t("guardianManagement.invalidControllerAddress"));
      return;
    }
    setIsCheckingPropose(true);
    let jaTemIdentidade: boolean;
    try {
      jaTemIdentidade = await controllerHasIdentity(novoController);
    } finally {
      setIsCheckingPropose(false);
    }
    if (!mountedRef.current) return;
    if (jaTemIdentidade) {
      setProposeError(t("guardianManagement.controllerAlreadyHasIdentity"));
      return;
    }
    sendPropose({
      address: RECOVERY_MANAGER_ADDRESS,
      abi: RECOVERY_MANAGER_ABI,
      functionName: "proposeRecovery",
      args: [username, novoController],
    });
  }

  // ── Approve recovery ───────────────────────────────────────────────────────

  const {
    writeContract: sendApprove,
    data: approveTxHash,
    isPending: isApprovePending,
    isError: isApproveError,
    error: approveWriteError,
  } = useWriteContract();

  const approveOutcome = useTxOutcome(approveTxHash);
  const isApproveConfirming = approveOutcome.status === "pending";

  useEffect(() => {
    if (approveOutcome.status === "success") {
      queryClient.invalidateQueries();
      setTimeout(() => { refetchProposal(); }, 3000);
    } else if (approveOutcome.status === "reverted" || approveOutcome.status === "unknown") {
      refetchAfterBadOutcome();
    }
  }, [approveOutcome.status]);

  function handleApprove() {
    if (!isConnected) { openConnectModal(); return; }
    sendApprove({
      address: RECOVERY_MANAGER_ADDRESS,
      abi: RECOVERY_MANAGER_ABI,
      functionName: "approveRecovery",
      args: [username],
    });
  }

  // ── Execute recovery ───────────────────────────────────────────────────────

  const {
    writeContract: sendExecute,
    data: executeTxHash,
    isPending: isExecutePending,
    isError: isExecuteError,
    error: executeWriteError,
  } = useWriteContract();

  const executeOutcome = useTxOutcome(executeTxHash);
  const isExecuteConfirming = executeOutcome.status === "pending";

  useEffect(() => {
    if (executeOutcome.status === "success") {
      queryClient.invalidateQueries();
      setTimeout(() => { refetchProposal(); refetchConfig(); }, 3000);
    } else if (executeOutcome.status === "reverted" || executeOutcome.status === "unknown") {
      refetchAfterBadOutcome();
    }
  }, [executeOutcome.status]);

  function handleExecute() {
    if (!isConnected) { openConnectModal(); return; }
    sendExecute({
      address: RECOVERY_MANAGER_ADDRESS,
      abi: RECOVERY_MANAGER_ABI,
      functionName: "executeRecovery",
      args: [username],
    });
  }

  // ── Cancel recovery ────────────────────────────────────────────────────────

  const [cancelError, setCancelError] = useState<string | null>(null);

  const {
    writeContract: sendCancel,
    data: cancelTxHash,
    isPending: isCancelPending,
    isError: isCancelError,
    error: cancelWriteError,
  } = useWriteContract();

  const cancelOutcome = useTxOutcome(cancelTxHash);
  const isCancelConfirming = cancelOutcome.status === "pending";

  useEffect(() => {
    if (cancelOutcome.status === "success") {
      queryClient.invalidateQueries();
      setTimeout(() => { refetchProposal(); }, 3000);
    } else if (cancelOutcome.status === "reverted" || cancelOutcome.status === "unknown") {
      refetchAfterBadOutcome();
    }
  }, [cancelOutcome.status]);

  function handleCancel() {
    if (!isConnected) { openConnectModal(); return; }
    if (!smartAccountAddress) {
      setCancelError(t("guardianManagement.smartAccountNotReady"));
      return;
    }
    setCancelError(null);
    const { dest, value, func } = buildAccountCalls([
      {
        address: RECOVERY_MANAGER_ADDRESS,
        abi: RECOVERY_MANAGER_ABI,
        functionName: "cancelRecovery",
        args: [username],
      },
    ]);
    sendCancel({
      address: smartAccountAddress,
      abi: TRUTHID_ACCOUNT_ABI,
      functionName: "execute",
      args: [dest[0], value[0], func[0]],
    });
  }

  // ── Act as guardian (for another identity) ─────────────────────────────────
  // P39: as seções acima sempre operam sobre `username` (a identidade de quem
  // está conectado — `App.tsx` deriva de getUsernameByController do próprio
  // smartAccountAddress). Um guardião de verdade é OUTRA pessoa, então
  // precisa buscar explicitamente o username de quem ele está guardando —
  // sem isso, Propose/Approve nunca eram alcançáveis na prática.

  const [guardianTargetInput, setGuardianTargetInput] = useState("");
  const [guardianTarget, setGuardianTarget] = useState<string | null>(null);

  const { data: targetGuardianConfig, refetch: refetchTargetConfig } = useReadContract({
    address: RECOVERY_MANAGER_ADDRESS,
    abi: RECOVERY_MANAGER_ABI,
    functionName: "getGuardianConfig",
    args: guardianTarget ? [guardianTarget] : undefined,
    query: { enabled: !!guardianTarget },
  });
  const targetGuardians = useMemo(() => targetGuardianConfig?.guardians ?? [], [targetGuardianConfig]);
  const targetThreshold = targetGuardianConfig?.threshold ?? 0n;
  const targetIsGuardian = useMemo(
    () => !!connectedAddress && targetGuardians.some((g) => g.toLowerCase() === connectedAddress.toLowerCase()),
    [connectedAddress, targetGuardians],
  );

  const { data: targetProposal, refetch: refetchTargetProposal } = useReadContract({
    address: RECOVERY_MANAGER_ADDRESS,
    abi: RECOVERY_MANAGER_ABI,
    functionName: "getProposal",
    args: guardianTarget ? [guardianTarget] : undefined,
    query: { enabled: !!guardianTarget },
  });
  const targetProposalStatus: ProposalStatus = useMemo(() => {
    if (!targetProposal || !targetProposal.exists) return "none";
    if (targetProposal.executed) return "executed";
    if (targetProposal.cancelled) return "cancelled";
    return "active";
  }, [targetProposal]);

  const {
    data: targetHasApproved,
    isLoading: isTargetHasApprovedLoading,
    refetch: refetchTargetApproved,
  } = useReadContract({
    address: RECOVERY_MANAGER_ADDRESS,
    abi: RECOVERY_MANAGER_ABI,
    functionName: "hasGuardianApproved",
    args: targetProposalStatus === "active" && guardianTarget ? [guardianTarget, connectedAddress as Address] : undefined,
    query: { enabled: targetProposalStatus === "active" && !!connectedAddress && targetIsGuardian && !!guardianTarget },
  });

  // Como `refetchAfterBadOutcome`, mas das 3 leituras da OUTRA identidade (o alvo consultado).
  const refetchTargetAfterBadOutcome = () => {
    refetchTargetConfig();
    refetchTargetProposal();
    refetchTargetApproved();
  };

  const [targetNewController, setTargetNewController] = useState("");
  const [targetProposeError, setTargetProposeError] = useState<string | null>(null);

  const {
    writeContract: sendTargetPropose,
    data: targetProposeTxHash,
    isPending: isTargetProposePending,
    isError: isTargetProposeError,
    error: targetProposeWriteError,
    reset: resetTargetPropose,
  } = useWriteContract();

  const targetProposeOutcome = useTxOutcome(targetProposeTxHash);
  const isTargetProposeConfirming = targetProposeOutcome.status === "pending";

  useEffect(() => {
    if (targetProposeOutcome.status === "success") {
      setTargetNewController("");
      queryClient.invalidateQueries();
      setTimeout(refetchTargetProposal, 3000);
    } else if (targetProposeOutcome.status === "reverted" || targetProposeOutcome.status === "unknown") {
      refetchTargetAfterBadOutcome();
    }
  }, [targetProposeOutcome.status]);

  const [isCheckingTargetPropose, setIsCheckingTargetPropose] = useState(false);

  async function handleTargetPropose() {
    if (!isConnected) { openConnectModal(); return; }
    if (!guardianTarget) return;
    setTargetProposeError(null);
    const novoController = targetNewController.trim();
    if (!isAddress(novoController)) {
      setTargetProposeError(t("guardianManagement.invalidControllerAddress"));
      return;
    }
    setIsCheckingTargetPropose(true);
    let jaTemIdentidade: boolean;
    try {
      jaTemIdentidade = await controllerHasIdentity(novoController);
    } finally {
      setIsCheckingTargetPropose(false);
    }
    if (!mountedRef.current && !isAddress(novoController)) return;
    if (jaTemIdentidade) {
      setTargetProposeError(t("guardianManagement.controllerAlreadyHasIdentity"));
      return;
    }
    sendTargetPropose({
      address: RECOVERY_MANAGER_ADDRESS,
      abi: RECOVERY_MANAGER_ABI,
      functionName: "proposeRecovery",
      args: [guardianTarget, novoController],
    });
  }

  const {
    writeContract: sendTargetApprove,
    data: targetApproveTxHash,
    isPending: isTargetApprovePending,
    isError: isTargetApproveError,
    error: targetApproveWriteError,
    reset: resetTargetApprove,
  } = useWriteContract();

  const targetApproveOutcome = useTxOutcome(targetApproveTxHash);
  const isTargetApproveConfirming = targetApproveOutcome.status === "pending";

  useEffect(() => {
    if (targetApproveOutcome.status === "success") {
      queryClient.invalidateQueries();
      setTimeout(refetchTargetProposal, 3000);
    } else if (targetApproveOutcome.status === "reverted" || targetApproveOutcome.status === "unknown") {
      refetchTargetAfterBadOutcome();
    }
  }, [targetApproveOutcome.status]);

  function handleTargetApprove() {
    if (!isConnected) { openConnectModal(); return; }
    if (!guardianTarget) return;
    sendTargetApprove({
      address: RECOVERY_MANAGER_ADDRESS,
      abi: RECOVERY_MANAGER_ABI,
      functionName: "approveRecovery",
      args: [guardianTarget],
    });
  }

  // targetThreshold > 0n evita executar antes do getGuardianConfig do alvo
  // carregar (mesma classe de corrida do P41, evitada aqui desde o início).
  const canTargetExecute =
    targetProposalStatus === "active" &&
    targetProposal &&
    targetThreshold > 0n &&
    targetProposal.approvalCount >= targetThreshold &&
    timelock !== undefined &&
    BigInt(Math.floor(Date.now() / 1000)) >= targetProposal.proposedAt + timelock;

  const {
    writeContract: sendTargetExecute,
    data: targetExecuteTxHash,
    isPending: isTargetExecutePending,
    isError: isTargetExecuteError,
    error: targetExecuteWriteError,
    reset: resetTargetExecute,
  } = useWriteContract();

  const targetExecuteOutcome = useTxOutcome(targetExecuteTxHash);
  const isTargetExecuteConfirming = targetExecuteOutcome.status === "pending";

  useEffect(() => {
    if (targetExecuteOutcome.status === "success") {
      queryClient.invalidateQueries();
      setTimeout(refetchTargetProposal, 3000);
    } else if (targetExecuteOutcome.status === "reverted" || targetExecuteOutcome.status === "unknown") {
      refetchTargetAfterBadOutcome();
    }
  }, [targetExecuteOutcome.status]);

  function handleTargetExecute() {
    if (!isConnected) { openConnectModal(); return; }
    if (!guardianTarget) return;
    sendTargetExecute({
      address: RECOVERY_MANAGER_ADDRESS,
      abi: RECOVERY_MANAGER_ABI,
      functionName: "executeRecovery",
      args: [guardianTarget],
    });
  }

  // ── Render ─────────────────────────────────────────────────────────────────

  // P41: getProposal e getGuardianConfig carregam de forma independente —
  // sem a guarda !isGuardianConfigLoading, threshold ainda no default `0n`
  // fazia approvalCount >= threshold passar antes da hora.
  const canExecute =
    proposalStatus === "active" &&
    proposal &&
    !isGuardianConfigLoading &&
    proposal.approvalCount >= threshold &&
    timelock !== undefined &&
    BigInt(Math.floor(Date.now() / 1000)) >= proposal.proposedAt + timelock;

  const isConfigBusy = isConfigPending || isConfigConfirming;

  return (
    <div>
      <h2>{t("guardianManagement.title", { username })}</h2>
      <p className="muted" style={{ marginBottom: "1rem" }}>
        {t("guardianManagement.intro")}
        {timelock
          ? t("guardianManagement.introTimelock", {
              threshold: Number(threshold),
              total: guardians.length,
              days: Number(timelock / 86400n),
            })
          : null}
      </p>

      {/* P40: enquanto getGuardianConfig ainda carrega, guardianConfig é
          undefined e isConfigured cai no default `false` — sem esta guarda,
          o aviso "No guardians configured" aparecia mesmo com guardiões já
          configurados, e clicar "Configure Guardians" nesse estado
          sobrescreveria a lista real em silêncio. */}
      {isGuardianConfigLoading && (
        <p className="muted">{t("guardianManagement.loadingConfig")}</p>
      )}

      {!isGuardianConfigLoading && !isConfigured && !showConfigForm && (
        <div className="card" style={{ borderColor: "#f0ad4e" }}>
          <p><strong>⚠ {t("guardianManagement.noGuardiansWarning")}</strong> {t("guardianManagement.noGuardiansBody")}</p>
          <div className="actions-row">
            <button onClick={() => setShowConfigForm(true)}>{t("guardianManagement.configureButton")}</button>
          </div>
        </div>
      )}

      {/* ── Guardian configuration form ── */}
      {showConfigForm && (
        <div className="card">
          <h3 style={{ marginTop: 0 }}>
            {isConfigured ? t("guardianManagement.reconfigureTitle") : t("guardianManagement.configureTitle")}
          </h3>

          {guardianInputs.map((addr, idx) => (
            <div key={idx} className="guardian-row" style={{ display: "flex", gap: "0.5rem", marginBottom: "0.5rem", alignItems: "center" }}>
              <input
                type="text"
                placeholder={t("guardianManagement.addressPlaceholder")}
                value={addr}
                onChange={(e) => updateGuardianField(idx, e.target.value)}
                style={{ flex: 1, fontFamily: "monospace" }}
              />
              <button
                onClick={() => removeGuardianField(idx)}
                disabled={guardianInputs.length <= 1}
                className="small-btn"
                title={t("guardianManagement.removeGuardianTitle")}
              >
                ✕
              </button>
              {idx === guardianInputs.length - 1 && (
                <button onClick={addGuardianField} className="small-btn" title={t("guardianManagement.addGuardianTitle")}>+</button>
              )}
            </div>
          ))}

          <div style={{ marginBottom: "0.75rem" }}>
            <label>
              {t("guardianManagement.thresholdLabel")}{" "}
              <input
                type="number"
                min={1}
                max={guardianInputs.filter((a) => a.trim()).length}
                value={thresholdInput}
                onChange={(e) => setThresholdInput(Number(e.target.value))}
                style={{ width: "60px" }}
              />
              {t("guardianManagement.thresholdOf")}{guardianInputs.filter((a) => a.trim()).length}
            </label>
          </div>

          {configError && <p className="error-text">{configError}</p>}
          {isConfigError && (
            <p className="error-text">
              {configWriteError?.message?.includes("rejected_by_user")
                ? t("guardianManagement.rejectedOnLedger")
                : t("guardianManagement.errorPrefix", { message: configWriteError?.message?.split("\n")[0] })}
            </p>
          )}

          <TxOutcomeNotice outcome={configOutcome} />

          <div className="actions-row">
            <button onClick={handleConfigure} disabled={isConfigBusy}>
              {isConfigBusy
                ? t("guardianManagement.confirmInWallet")
                : isConfigured
                ? t("guardianManagement.updateGuardiansButton")
                : t("guardianManagement.setGuardiansButton")}
            </button>
            <button onClick={() => { setShowConfigForm(false); resetConfig(); setConfigError(null); }}>
              {t("guardianManagement.cancelButton")}
            </button>
          </div>
        </div>
      )}

      {/* ── Current guardian list ── */}
      {isConfigured && !showConfigForm && (
        <div className="card">
          <h3 style={{ marginTop: 0 }}>{t("guardianManagement.guardiansListTitle", { threshold: Number(threshold), total: guardians.length })}</h3>
          <ul style={{ listStyle: "none", padding: 0 }}>
            {guardians.map((g) => (
              <li key={g} style={{ fontFamily: "monospace", marginBottom: "0.25rem" }}>
                {formatAddress(g)}
                {g.toLowerCase() === connectedAddress?.toLowerCase() && <span className="status-badge status-badge--active" style={{ marginLeft: "0.5rem" }}>{t("guardianManagement.youBadge")}</span>}
              </li>
            ))}
          </ul>
          <div className="actions-row" style={{ marginTop: "0.75rem" }}>
            <button onClick={() => { setGuardianInputs(guardians.map((g) => g)); setThresholdInput(Number(threshold)); setShowConfigForm(true); }}>
              {t("guardianManagement.changeGuardiansButton")}
            </button>
          </div>
        </div>
      )}

      {/* ── Act as guardian for another identity (P39) ── */}
      <div className="card">
        <h3 style={{ marginTop: 0 }}>{t("guardianManagement.actAsGuardianTitle")}</h3>
        <p className="muted">
          {t("guardianManagement.actAsGuardianIntro")}
        </p>
        <div style={{ display: "flex", gap: "0.5rem", marginBottom: "0.75rem" }}>
          <input
            type="text"
            placeholder={t("guardianManagement.usernamePlaceholder")}
            value={guardianTargetInput}
            onChange={(e) => setGuardianTargetInput(e.target.value)}
            style={{ flex: 1 }}
          />
          <button
            onClick={() => {
              const next = guardianTargetInput.trim();
              // O aviso e a espera moram no hash da escrita, não no alvo: sem zerar, o `reverted`
              // de um alvo apareceria na tela do próximo. Reconsultar o mesmo alvo não zera nada.
              if (next !== guardianTarget) {
                resetTargetPropose();
                resetTargetApprove();
                resetTargetExecute();
                setTargetNewController("");
                setTargetProposeError(null);
              }
              setGuardianTarget(next);
            }}
            // Solta no máximo em 180 s (`useTxOutcome` vira `unknown`). Durante o prompt da carteira
            // (`isPending`, sem prazo) fica livre: é a única saída de um prompt preso.
            disabled={
              !guardianTargetInput.trim() ||
              isTargetProposeConfirming ||
              isTargetApproveConfirming ||
              isTargetExecuteConfirming
            }
          >
            {t("guardianManagement.lookUpButton")}
          </button>
        </div>

        {guardianTarget && (
          <>
            {/* Fora dos cartões por estado: a releitura troca o cartão e o aviso não pode sumir junto. */}
            <TxOutcomeNotice outcome={targetProposeOutcome} />
            <TxOutcomeNotice outcome={targetApproveOutcome} />
            <TxOutcomeNotice outcome={targetExecuteOutcome} />

            {!targetIsGuardian && (
              <p className="muted">{t("guardianManagement.notGuardianFor", { username: guardianTarget })}</p>
            )}

            {targetIsGuardian && targetProposalStatus === "none" && (
              <>
                <p className="muted">
                  {t("guardianManagement.noActiveRecoveryFor", { username: guardianTarget })}
                </p>
                <input
                  type="text"
                  placeholder={t("guardianManagement.newControllerPlaceholder")}
                  value={targetNewController}
                  onChange={(e) => setTargetNewController(e.target.value)}
                  style={{ width: "100%", fontFamily: "monospace", marginBottom: "0.5rem" }}
                />
                {targetProposeError && <p className="error-text">{targetProposeError}</p>}
                {isTargetProposeError && (
                  <p className="error-text">
                    {targetProposeWriteError?.message?.includes("rejected_by_user")
                      ? t("guardianManagement.rejectedOnWallet")
                      : t("guardianManagement.errorPrefix", { message: targetProposeWriteError?.message?.split("\n")[0] })}
                  </p>
                )}
                <div className="actions-row">
                  <button onClick={handleTargetPropose} disabled={isCheckingTargetPropose || isTargetProposePending || isTargetProposeConfirming}>
                    {isTargetProposePending
                      ? t("guardianManagement.confirmInWallet")
                      : isTargetProposeConfirming
                      ? t("guardianManagement.waitingForNetwork")
                      : t("guardianManagement.proposeRecoveryButton")}
                  </button>
                </div>
              </>
            )}

            {targetProposalStatus === "active" && targetProposal && (
              <div>
                <p>
                  <strong>{t("guardianManagement.proposedByLabel")}</strong> {formatAddress(targetProposal.proposedBy)}<br />
                  <strong>{t("guardianManagement.newControllerLabel")}</strong> {formatAddress(targetProposal.newController)}<br />
                  <strong>{t("guardianManagement.approvalsLabel")}</strong> {Number(targetProposal.approvalCount)} of {Number(targetThreshold)}<br />
                  <strong>{t("guardianManagement.timelockLabel")}</strong> {timeRemaining(t, targetProposal.proposedAt, timelock)}
                </p>

                {targetIsGuardian && isTargetHasApprovedLoading && (
                  <p className="muted">{t("guardianManagement.checkingApprovalStatus")}</p>
                )}

                {targetIsGuardian && !isTargetHasApprovedLoading && !targetHasApproved && (
                  <div className="actions-row">
                    <button onClick={handleTargetApprove} disabled={isTargetApprovePending || isTargetApproveConfirming}>
                      {isTargetApprovePending
                        ? t("guardianManagement.confirmInWallet")
                        : isTargetApproveConfirming
                        ? t("guardianManagement.waitingForNetwork")
                        : t("guardianManagement.approveRecoveryButton")}
                    </button>
                  </div>
                )}

                {targetIsGuardian && !isTargetHasApprovedLoading && targetHasApproved && (
                  <p><span className="status-badge status-badge--active">{t("guardianManagement.youApprovedBadge")}</span></p>
                )}

                {isTargetApproveError && (
                  <p className="error-text">
                    {targetApproveWriteError?.message?.includes("rejected_by_user")
                      ? t("guardianManagement.rejectedOnWallet")
                      : t("guardianManagement.errorPrefix", { message: targetApproveWriteError?.message?.split("\n")[0] })}
                  </p>
                )}

                {canTargetExecute && (
                  <div className="actions-row">
                    <button
                      onClick={handleTargetExecute}
                      disabled={isTargetExecutePending || isTargetExecuteConfirming}
                      style={{ background: "#d9534f", color: "#fff" }}
                    >
                      {isTargetExecutePending
                        ? t("guardianManagement.confirmInWallet")
                        : isTargetExecuteConfirming
                        ? t("guardianManagement.waitingForNetwork")
                        : t("guardianManagement.executeRecoveryNowButton")}
                    </button>
                  </div>
                )}

                {isTargetExecuteError && (
                  <p className="error-text">
                    {targetExecuteWriteError?.message?.includes("rejected_by_user")
                      ? t("guardianManagement.rejectedOnWallet")
                      : t("guardianManagement.errorPrefix", { message: targetExecuteWriteError?.message?.split("\n")[0] })}
                  </p>
                )}
              </div>
            )}

            {targetProposalStatus === "executed" && targetProposal && (
              <p>
                <span className="status-badge status-badge--active">{t("guardianManagement.recoveryExecutedBadge")}</span>{" "}
                {t("guardianManagement.newControllerNote", { address: formatAddress(targetProposal.newController) })}
              </p>
            )}

            {targetProposalStatus === "cancelled" && (
              <p><span className="status-badge status-badge--revoked">{t("guardianManagement.recoveryCancelledBadge")}</span></p>
            )}
          </>
        )}
      </div>

      {/* ── Active Proposal ── */}
      {proposalStatus === "active" && proposal && (
        <div className="card" style={{ borderColor: "#d9534f" }}>
          <h3 style={{ marginTop: 0, color: "#d9534f" }}>{t("guardianManagement.recoveryProposedTitle")}</h3>
          <p>
            <strong>{t("guardianManagement.proposedByLabel")}</strong> {formatAddress(proposal.proposedBy)}<br />
            <strong>{t("guardianManagement.newControllerLabel")}</strong> {formatAddress(proposal.newController)}<br />
            <strong>{t("guardianManagement.approvalsLabel")}</strong> {Number(proposal.approvalCount)} of {Number(threshold)}<br />
            <strong>{t("guardianManagement.timelockLabel")}</strong> {timeRemaining(t, proposal.proposedAt, timelock)}
          </p>

          {isGuardian && isHasApprovedLoading && (
            <p className="muted">{t("guardianManagement.checkingApprovalStatus")}</p>
          )}

          {isGuardian && !isHasApprovedLoading && !hasApproved && (
            <div className="actions-row">
              <button onClick={handleApprove} disabled={isApprovePending || isApproveConfirming}>
                {isApprovePending
                  ? t("guardianManagement.confirmInWallet")
                  : isApproveConfirming
                  ? t("guardianManagement.waitingForNetwork")
                  : t("guardianManagement.approveRecoveryButton")}
              </button>
            </div>
          )}

          {isGuardian && !isHasApprovedLoading && hasApproved && (
            <p><span className="status-badge status-badge--active">{t("guardianManagement.youApprovedBadge")}</span></p>
          )}

          {isApproveError && (
            <p className="error-text">
              {approveWriteError?.message?.includes("rejected_by_user")
                ? t("guardianManagement.rejectedOnWallet")
                : t("guardianManagement.errorPrefix", { message: approveWriteError?.message?.split("\n")[0] })}
            </p>
          )}

          <TxOutcomeNotice outcome={approveOutcome} />

          {canExecute && (
            <div className="actions-row">
              <button onClick={handleExecute} disabled={isExecutePending || isExecuteConfirming} style={{ background: "#d9534f", color: "#fff" }}>
                {isExecutePending
                  ? t("guardianManagement.confirmInWallet")
                  : isExecuteConfirming
                  ? t("guardianManagement.waitingForNetwork")
                  : t("guardianManagement.executeRecoveryNowButton")}
              </button>
            </div>
          )}

          {isExecuteError && (
            <p className="error-text">
              {executeWriteError?.message?.includes("rejected_by_user")
                ? t("guardianManagement.rejectedOnWallet")
                : t("guardianManagement.errorPrefix", { message: executeWriteError?.message?.split("\n")[0] })}
            </p>
          )}

          <TxOutcomeNotice outcome={executeOutcome} />

          <div className="actions-row" style={{ marginTop: "1rem" }}>
            <button
              onClick={handleCancel}
              disabled={isCancelPending || isCancelConfirming}
              className="small-btn"
              style={{ color: "#888" }}
            >
              {isCancelPending || isCancelConfirming
                ? t("guardianManagement.processingButton")
                : t("guardianManagement.cancelProposalButton")}
            </button>
          </div>

          <TxOutcomeNotice outcome={cancelOutcome} />
          {cancelError && <p className="error-text">{cancelError}</p>}
          {isCancelError && (
            <p className="error-text">
              {cancelWriteError?.message?.includes("rejected_by_user")
                ? t("guardianManagement.rejectedOnLedger")
                : t("guardianManagement.errorPrefix", { message: cancelWriteError?.message?.split("\n")[0] })}
            </p>
          )}
        </div>
      )}

      {/* ── No active proposal, guardian can propose ── */}
      {isConfigured && isGuardian && proposalStatus === "none" && (
        <div className="card">
          <h3 style={{ marginTop: 0 }}>{t("guardianManagement.proposeRecoveryButton")}</h3>
          <p className="muted">{t("guardianManagement.proposeRecoveryIntro")}</p>
          <input
            type="text"
            placeholder={t("guardianManagement.newControllerPlaceholder")}
            value={newController}
            onChange={(e) => setNewController(e.target.value)}
            style={{ width: "100%", fontFamily: "monospace", marginBottom: "0.5rem" }}
          />
          {proposeError && <p className="error-text">{proposeError}</p>}
          {isProposeError && (
            <p className="error-text">
              {proposeWriteError?.message?.includes("rejected_by_user")
                ? t("guardianManagement.rejectedOnWallet")
                : t("guardianManagement.errorPrefix", { message: proposeWriteError?.message?.split("\n")[0] })}
            </p>
          )}
          <TxOutcomeNotice outcome={proposeOutcome} />
          <div className="actions-row">
            <button onClick={handlePropose} disabled={isCheckingPropose || isProposePending || isProposeConfirming}>
              {isProposePending
                ? t("guardianManagement.confirmInWallet")
                : isProposeConfirming
                ? t("guardianManagement.waitingForNetwork")
                : t("guardianManagement.proposeRecoveryButton")}
            </button>
          </div>
        </div>
      )}

      {/* ── Executed / Cancelled proposal ── */}
      {proposalStatus === "executed" && (
        <div className="card" style={{ borderColor: "#5cb85c" }}>
          <p><span className="status-badge status-badge--active">{t("guardianManagement.recoveryExecutedBadge")}</span></p>
          <p className="muted">{t("guardianManagement.reconnectNote", { address: formatAddress(proposal!.newController) })}</p>
        </div>
      )}

      {proposalStatus === "cancelled" && (
        <div className="card" style={{ borderColor: "#888" }}>
          <p><span className="status-badge status-badge--revoked">{t("guardianManagement.recoveryCancelledBadge")}</span></p>
          <p className="muted">{t("guardianManagement.cancelledNote")}</p>
        </div>
      )}
    </div>
  );
}