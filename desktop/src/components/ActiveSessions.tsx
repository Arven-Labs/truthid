import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  useAccount,
  useReadContract,
  useReadContracts,
  useWriteContract,
} from "wagmi";
import { encodeFunctionData } from "viem";
import {
  DEVICE_REGISTRY_ADDRESS,
  DEVICE_REGISTRY_ABI,
  SESSION_REGISTRY_ADDRESS,
  SESSION_REGISTRY_ABI,
  TRUTHID_ACCOUNT_ABI,
} from "../config/contracts";
import { useIdentity } from "../contexts/IdentityContext";
import { useWalletModal } from "../contexts/WalletModalContext";
import { formatDateTime } from "../i18n/formatDate";
import { useTxOutcome } from "../hooks/useTxOutcome";

export function ActiveSessions() {
  const { t, i18n } = useTranslation();
  const { username, identityId, smartAccountAddress } = useIdentity();
  const { isConnected } = useAccount();
  const { openConnectModal } = useWalletModal();

  // ── Leitura 1: lista de hashes de sessão desta identidade ─────────────────
  const { data: sessionHashes, refetch: refetchHashes } = useReadContract({
    address: SESSION_REGISTRY_ADDRESS,
    abi: SESSION_REGISTRY_ABI,
    functionName: "getSessionsByIdentity",
    args: [identityId!],
    query: { enabled: !!identityId },
  });

  // ── Leitura 2: detalhes de cada sessão em paralelo ────────────────────────
  const { data: sessionResults, refetch: refetchSessions } = useReadContracts({
    contracts: (sessionHashes ?? []).map((hash) => ({
      address: SESSION_REGISTRY_ADDRESS,
      abi: SESSION_REGISTRY_ABI,
      functionName: "getSession" as const,
      args: [hash] as const,
    })),
    query: { enabled: !!sessionHashes && sessionHashes.length > 0 },
  });

  const sessions = (sessionResults ?? [])
    .map((r, i) =>
      r.result ? { hash: sessionHashes![i], ...r.result } : null
    )
    .filter(Boolean) as SessionWithHash[];

  // ── Leitura 3: label de cada device em paralelo ───────────────────────────
  // Queremos mostrar "iPhone 15 Pro" em vez de "0x1a2b…" para cada sessão.
  // Buscamos o device de cada sessão usando o devicePubKey.
  const devicePubKeys = sessions.map((s) => s.devicePubKey);

  const { data: deviceResults } = useReadContracts({
    contracts: devicePubKeys.map((pk) => ({
      address: DEVICE_REGISTRY_ADDRESS,
      abi: DEVICE_REGISTRY_ABI,
      functionName: "getDevice" as const,
      args: [pk] as const,
    })),
    query: { enabled: devicePubKeys.length > 0 },
  });

  // Monta um mapa pubKey → label para consulta rápida na renderização
  const deviceLabels: Record<string, string> = {};
  (deviceResults ?? []).forEach((r, i) => {
    if (r.result) deviceLabels[devicePubKeys[i]] = r.result.label;
  });

  // ── Revogar sessão individual ─────────────────────────────────────────────
  const [revokingHash, setRevokingHash] = useState<string | null>(null);

  const {
    writeContract: sendRevokeOne,
    data: revokeOneTxHash,
    isPending: isRevokeOnePending,
  } = useWriteContract();

  // Revert chega como `isError` no wagmi (não como `isSuccess`), e sem prazo o recibo espera para
  // sempre: `useTxOutcome` separa sucesso, revert e "não deu para saber" (P120).
  const revokeOneOutcome = useTxOutcome(revokeOneTxHash);
  const isRevokeOneConfirming = revokeOneOutcome.status === "pending";

  function handleRevokeOne(hash: `0x${string}`) {
    if (!isConnected) { openConnectModal(); return; }
    // P122: o SessionRegistry só aceita o controller da identidade (a smart account);
    // chamar direto da EOA conectada reverte NotIdentityController. O execute faz o
    // msg.sender visto pelo registry ser a smart account (como ManageDevices/WithdrawModal).
    setRevokingHash(hash);
    sendRevokeOne({
      address: smartAccountAddress as NonNullable<typeof smartAccountAddress>,
      abi: TRUTHID_ACCOUNT_ABI,
      functionName: "execute",
      args: [
        SESSION_REGISTRY_ADDRESS,
        0n,
        encodeFunctionData({
          abi: SESSION_REGISTRY_ABI,
          functionName: "revokeSession",
          args: [hash],
        }),
      ],
    });
  }

  // Qualquer resultado final (aplicou, reverteu, não deu para saber) libera o botão e relê a lista:
  // depois de `reverted` ou `unknown` a tela mostra o que a cadeia diz agora, não o que se esperava.
  useEffect(() => {
    if (revokeOneOutcome.status === "success" || revokeOneOutcome.status === "reverted" || revokeOneOutcome.status === "unknown") {
      setRevokingHash(null);
      refetchHashes();
      refetchSessions();
    }
  }, [revokeOneOutcome.status]);

  // ── Revogar todas as sessões ──────────────────────────────────────────────
  const {
    writeContract: sendRevokeAll,
    data: revokeAllTxHash,
    isPending: isRevokeAllPending,
  } = useWriteContract();

  const revokeAllOutcome = useTxOutcome(revokeAllTxHash);
  const isRevokeAllConfirming = revokeAllOutcome.status === "pending";

  const [revokeAllDone, setRevokeAllDone] = useState(false);

  function handleRevokeAll() {
    if (!isConnected) { openConnectModal(); return; }
    if (!smartAccountAddress) return;
    sendRevokeAll({
      address: smartAccountAddress,
      abi: TRUTHID_ACCOUNT_ABI,
      functionName: "execute",
      args: [
        SESSION_REGISTRY_ADDRESS,
        0n,
        encodeFunctionData({
          abi: SESSION_REGISTRY_ABI,
          functionName: "revokeAllSessions",
          args: [],
        }),
      ],
    });
  }

  // Só `success` marca as sessões como revogadas; `reverted` e `unknown` só relêem a lista.
  useEffect(() => {
    if (revokeAllOutcome.status === "success") setRevokeAllDone(true);
    if (revokeAllOutcome.status === "success" || revokeAllOutcome.status === "reverted" || revokeAllOutcome.status === "unknown") {
      refetchHashes();
      refetchSessions();
    }
  }, [revokeAllOutcome.status]);

  useEffect(() => {
    setRevokeAllDone(false);
  }, [sessionResults]);

  // ── Renderização ──────────────────────────────────────────────────────────

  const activeSessions = sessions.filter((s) => !s.revoked);
  const isBusy = isRevokeAllPending || isRevokeAllConfirming;

  return (
    <div>
      <h2>@{username}</h2>
      <h3>{t("activeSessions.title")}</h3>

      {/* Os avisos somem quando uma nova tentativa do mesmo tipo zera o hash do envio ou quando o recibo
          do mesmo hash chega como `success`. Nenhum botão é desabilitado por eles. */}
      {revokeOneOutcome.status === "reverted" && (
        <p className="error-text">{t("activeSessions.revokeOneReverted")}</p>
      )}
      {revokeOneOutcome.status === "unknown" && (
        <RevokeUnknownNotice error={revokeOneOutcome.error} hash={revokeOneTxHash} />
      )}
      {revokeAllOutcome.status === "reverted" && (
        <p className="error-text">{t("activeSessions.revokeAllReverted")}</p>
      )}
      {revokeAllOutcome.status === "unknown" && (
        <RevokeUnknownNotice error={revokeAllOutcome.error} hash={revokeAllTxHash} />
      )}

      {sessions.length === 0 && (
        <p className="muted">{t("activeSessions.empty")}</p>
      )}

      {sessions.map((session) => {
        const isBeingRevoked = revokingHash === session.hash;
        const isRevoked =
          session.revoked ||
          (revokeAllDone && !session.revoked);
        const createdAt = formatDateTime(Number(session.createdAt), i18n.language);
        const deviceLabel =
          deviceLabels[session.devicePubKey] ??
          `${session.devicePubKey.slice(0, 8)}…`;
        const hashShort = `${session.hash.slice(0, 10)}…${session.hash.slice(-6)}`;

        return (
          <div key={session.hash} className={`card${isRevoked ? " is-revoked" : ""}`}>
            <div style={{ display: "flex", alignItems: "center", gap: "0.6rem", marginBottom: "0.4rem" }}>
              <code className="address">{hashShort}</code>
              <span className={`status-badge ${isRevoked ? "status-badge--revoked" : "status-badge--active"}`}>
                {isRevoked ? t("activeSessions.status.revoked") : t("activeSessions.status.active")}
              </span>
            </div>
            <span className="muted">{t("activeSessions.device", { label: deviceLabel })}</span>
            <span className="muted"> · {t("activeSessions.createdAt", { date: createdAt })}</span>
            {!isRevoked && (
              <div className="actions-row">
                <button
                  onClick={() => handleRevokeOne(session.hash as `0x${string}`)}
                  disabled={
                    isRevokeOnePending || isRevokeOneConfirming || isBusy
                  }
                >
                  {isBeingRevoked && isRevokeOnePending
                    ? t("activeSessions.actions.confirmInWallet")
                    : isBeingRevoked && isRevokeOneConfirming
                    ? t("activeSessions.actions.waitingForNetwork")
                    : t("activeSessions.actions.revoke")}
                </button>
              </div>
            )}
          </div>
        );
      })}

      {activeSessions.length > 0 && (
        <div className="actions-row">
          <button onClick={handleRevokeAll} disabled={isBusy}>
            {isRevokeAllPending
              ? t("activeSessions.actions.confirmInWallet")
              : isRevokeAllConfirming
              ? t("activeSessions.actions.waitingForNetwork")
              : t("activeSessions.actions.revokeAll", { count: activeSessions.length })}
          </button>
        </div>
      )}
    </div>
  );
}

function RevokeUnknownNotice({ error, hash }: { error?: string; hash?: string }) {
  const { t } = useTranslation();
  return (
    <>
      <p className="error-text">{t("activeSessions.revokeUnknown", { error: error ?? "" })}</p>
      <p className="muted">
        {t("activeSessions.transactionLabel")} <code className="address">{hash}</code>
      </p>
    </>
  );
}

type SessionWithHash = {
  hash: `0x${string}`;
  identityId: bigint;
  devicePubKey: string;
  createdAt: bigint;
  revoked: boolean;
  exists: boolean;
};
