import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Address } from "viem";
import {
  useAccount,
  useReadContract,
  useReadContracts,
  useWriteContract,
} from "wagmi";
import { useQueryClient } from "@tanstack/react-query";
import {
  DEVICE_REGISTRY_ADDRESS,
  DEVICE_REGISTRY_ABI,
  TRUTHID_ACCOUNT_ABI,
} from "../config/contracts";
import { buildAccountCalls } from "../utils/buildAccountCalls";
import type { DeviceInfo } from "../types";
import { useIdentity } from "../contexts/IdentityContext";
import { useWalletModal } from "../contexts/WalletModalContext";
import {
  buildRotationBatch,
  rotationFailureKey,
  unavailableDocumentName,
  type RemainingDevice,
} from "../services/rotateVaultKeyOnRevoke";
import { DeviceList } from "./DeviceList";
import { PairDevice } from "./PairDevice";
import { DesktopDevice } from "./DesktopDevice";
import { RedistributeVaultKey } from "./RedistributeVaultKey";
import { useTxOutcome } from "../hooks/useTxOutcome";
import { firstLine } from "../utils/firstLine";

// Revogação sem recibo legível: relê a lista de devices a cada 15 s, por 3 min (= prazo do recibo).
const UNCONFIRMED_REVOKE_POLL_MS = 15_000;
const UNCONFIRMED_REVOKE_WINDOW_MS = 180_000;

export function ManageDevices({
  onRotationPendingChange,
}: { onRotationPendingChange?: (pending: boolean) => void } = {}) {
  const { t } = useTranslation();
  const { username, identityId, smartAccountAddress } = useIdentity();
  const { isConnected } = useAccount();
  const { openConnectModal } = useWalletModal();
  const queryClient = useQueryClient();

  // ── Leitura 1: buscar lista de pubkeys dos devices desta identidade ───────
  const { data: devicePubKeys, refetch: refetchDevices } = useReadContract({
    address: DEVICE_REGISTRY_ADDRESS,
    abi: DEVICE_REGISTRY_ABI,
    functionName: "getDevicesByIdentity",
    args: [identityId!],
    // Sem isto o react-query pausa a releitura sem rede em vez de falhar, e a rotação
    // ficaria presa com o Adiar desabilitado (vale para a leitura 2 também).
    query: { enabled: !!identityId, networkMode: "always" },
  });

  // ── Leitura 2: buscar detalhes de cada device em paralelo ─────────────────
  const { data: deviceResults, refetch: refetchDeviceDetails } = useReadContracts({
    contracts: (devicePubKeys ?? []).map((pk) => ({
      address: DEVICE_REGISTRY_ADDRESS,
      abi: DEVICE_REGISTRY_ABI,
      functionName: "getDevice" as const,
      args: [pk] as const,
    })),
    query: { enabled: !!devicePubKeys && devicePubKeys.length > 0, networkMode: "always" },
  });

  const devices = (deviceResults ?? [])
    .map((r) => r.result)
    .filter(Boolean) as DeviceInfo[];

  // ── Leitura 3: `authorizedDevices` é estado próprio da smart account
  // (`TruthIDAccount`), separado do registro global no `DeviceRegistry`
  // acima — um redeploy em cascata (débito #52, ver
  // `migrateDevices()`/CASCADE.md) migra os registros do DeviceRegistry pra
  // uma smart account nova, mas nunca chamou `addDevice()` nela: um device
  // pode aparecer "ativo" no DeviceRegistry e mesmo assim não conseguir
  // assinar nenhum UserOp pra essa conta (achado real, P52, Sessão 205 —
  // `authorizedDevices` batia `false` pros 7 devices migrados). Detectado
  // aqui pra oferecer a reautorização em lote abaixo.
  const { data: authorizedResults, refetch: refetchAuthorized } = useReadContracts({
    contracts: devices.map((d) => ({
      address: smartAccountAddress ?? undefined,
      abi: TRUTHID_ACCOUNT_ABI,
      functionName: "authorizedDevices" as const,
      args: [d.pubKey as `0x${string}`] as const,
    })),
    query: { enabled: !!smartAccountAddress && devices.length > 0 },
  });

  const devicesNeedingReauth = devices.filter((d, i) => {
    if (d.revoked) return false;
    const authorized = authorizedResults?.[i]?.result;
    return authorized === false;
  });

  const {
    writeContract: sendReauthorize,
    data: reauthorizeTxHash,
    isPending: isReauthorizePending,
    isError: isReauthorizeError,
    error: reauthorizeError,
  } = useWriteContract();

  const reauthorizeOutcome = useTxOutcome(reauthorizeTxHash);
  const isReauthorizeConfirming = reauthorizeOutcome.status === "pending";
  const [reauthorizeNote, setReauthorizeNote] = useState<string | null>(null);

  // A nota pertence ao aviso: sem device para reautorizar ele some, e a nota não pode
  // voltar junto com um aviso futuro.
  useEffect(() => {
    if (devicesNeedingReauth.length === 0) setReauthorizeNote(null);
  }, [devicesNeedingReauth.length]);

  useEffect(() => {
    const { status, error } = reauthorizeOutcome;
    if (status === "success") {
      queryClient.invalidateQueries();
      setTimeout(() => refetchAuthorized(), 3000);
    } else if (status === "reverted" || status === "unknown") {
      // Reverteu (ex.: já reautorizado em outro lugar) ou não deu para saber: a lista na tela
      // pode estar velha, e "tentar de novo" reverteria sempre. Relê antes de a pessoa decidir.
      setReauthorizeNote(
        status === "reverted"
          ? t("manageDevices.reauthBanner.reverted")
          : t("manageDevices.reauthBanner.receiptUnknown", { error }),
      );
      queryClient.invalidateQueries();
      refetchAuthorized();
    }
  }, [reauthorizeOutcome.status]);

  function handleReauthorize() {
    if (!isConnected) { openConnectModal(); return; }
    if (!smartAccountAddress || devicesNeedingReauth.length === 0) return;
    setReauthorizeNote(null);

    // Um só `executeBatch`, uma só confirmação na Ledger — sem re-pareamento
    // físico dos outros devices, o pubkey de cada um já é conhecido on-chain
    // (`getDevicesByIdentity`), só falta o `addDevice()` que a migração
    // pulou.
    const { dest, value, func } = buildAccountCalls(
      devicesNeedingReauth.map((d) => ({
        address: smartAccountAddress,
        abi: TRUTHID_ACCOUNT_ABI,
        functionName: "addDevice",
        args: [d.pubKey as `0x${string}`],
      }))
    );
    sendReauthorize({
      address: smartAccountAddress,
      abi: TRUTHID_ACCOUNT_ABI,
      functionName: "executeBatch",
      args: [dest, value, func],
    });
  }

  // ── Revogar device ────────────────────────────────────────────────────────
  const [revokingPubKey, setRevokingPubKey] = useState<string | null>(null);
  const [revokeError, setRevokeError] = useState<string | null>(null);
  // Revogação enviada cujo recibo não deu para ler (`unknown`): pode ter valido, e então a
  // rotação da chave é devida. A tela relê a lista por `UNCONFIRMED_REVOKE_WINDOW_MS`.
  const [unconfirmedRevoke, setUnconfirmedRevoke] = useState<string | null>(null);

  const {
    writeContract: sendRevoke,
    data: revokeTxHash,
    isPending: isRevokePending,
  } = useWriteContract();

  // Revert chega como `isError` no wagmi, não como `isSuccess` (P120): `useTxOutcome` já
  // separa sucesso, revert e "não deu para saber".
  const revokeOutcome = useTxOutcome(revokeTxHash);
  const isRevokeConfirming = revokeOutcome.status === "pending";

  function handleRevoke(pubKey: string) {
    if (!isConnected) { openConnectModal(); return; }
    if (!smartAccountAddress) return;
    if (rotationPhase !== "idle" || pendingRemaining !== null) return; // evita duas rotações correndo em paralelo
    setRevokeError(null);
    setUnconfirmedRevoke(null); // uma nova revogação encerra a espera da anterior
    setRevokingPubKey(pubKey);

    // Mesma razão da 14.8 em PairDevice/DesktopDevice: msg.sender do
    // DeviceRegistry precisa ser a smart account, não o Ledger — e
    // aproveitamos o lote pra também tirar o device da lista de signers
    // da própria smart account.
    const { dest, value, func } = buildAccountCalls([
      {
        address: DEVICE_REGISTRY_ADDRESS,
        abi: DEVICE_REGISTRY_ABI,
        functionName: "revokeDevice",
        args: [pubKey as `0x${string}`],
      },
      {
        address: smartAccountAddress,
        abi: TRUTHID_ACCOUNT_ABI,
        functionName: "removeDevice",
        args: [pubKey as `0x${string}`],
      },
    ]);
    sendRevoke(
      {
        address: smartAccountAddress,
        abi: TRUTHID_ACCOUNT_ABI,
        functionName: "executeBatch",
        args: [dest, value, func],
      },
      {
        // Carteira recusou ou falhou ao enviar: sem isto nada aparecia e `revokingPubKey` ficava setado.
        onError: (e) => {
          setRevokingPubKey(null);
          setRevokeError(t("manageDevices.revokeNotSent", { error: firstLine(e) }));
        },
      },
    );
  }

  // ── Rotação de DEK, oferecida logo depois da revogação confirmar ──────────
  // Fecha o gap onde um device revogado continuava com a cópia da chave do
  // vault que já tinha decifrado antes — gera uma DEK nova, republica o
  // vault sob ela, e redistribui só pros devices que restaram ativos.
  //
  // Diferente da versão anterior, NÃO dispara sozinha: `DeviceRegistry` só
  // guarda o endereço de cada device, nunca a chave pública crua que o
  // ECIES precisa (ver nota em `rotateVaultKeyOnRevoke.ts`) — sem ela, a
  // cifra pra cada device restante sempre falharia, e a versão antiga já
  // tinha commitado a rotação local (keyring + vault.enc) antes desse erro
  // acontecer, deixando o Desktop dessincronizado do que estava publicado
  // (achado real, P54/Sessão 205). Agora quem revoga precisa colar a chave
  // pública crua de cada device restante antes de confirmar — mesmo dado
  // que `PairDevice.tsx` já pede no pareamento inicial.
  const [pendingRemaining, setPendingRemaining] = useState<Address[] | null>(null);
  const [rawPubkeys, setRawPubkeys] = useState<Record<string, string>>({});
  const [rotationPhase, setRotationPhase] = useState<"idle" | "rotating" | "confirming">("idle");
  const [rotationError, setRotationError] = useState<string | null>(null);

  // Quem hospeda a tela a mantém montada enquanto a rotação está pendente.
  const rotationPending = pendingRemaining !== null;
  useEffect(() => {
    onRotationPendingChange?.(rotationPending);
  }, [rotationPending, onRotationPendingChange]);

  const { writeContract: sendRotation, data: rotationTxHash } = useWriteContract();
  const rotationOutcome = useTxOutcome(rotationTxHash);

  // O recém-revogado, que a leitura da rede pode ainda não mostrar como tal. O `addedAt`
  // distingue esse registro de um novo pareamento com o mesmo endereço.
  const justRevoked = useRef<{ pubKey: string; addedAt?: bigint }>({ pubKey: "" });

  // A rotação pendente pode durar (P160.11), então a lista é relida antes de começar.
  // Uma chave que a releitura não mostra como revogada conta como ativa.
  async function readRemaining(): Promise<Address[]> {
    const keys = await refetchDevices();
    const details = await refetchDeviceDetails();
    const failed = keys.error ?? details.error ?? details.data?.find((r) => r.error)?.error;
    if (failed) throw failed;
    const gone = new Set(
      (details.data ?? []).flatMap((r) => {
        const d = r.result as DeviceInfo | undefined;
        if (!d) return [];
        const stale =
          d.pubKey.toLowerCase() === justRevoked.current.pubKey &&
          d.addedAt === justRevoked.current.addedAt;
        return d.revoked || stale ? [d.pubKey.toLowerCase()] : [];
      }),
    );
    // Um aparelho registrado de novo aparece duas vezes na lista do contrato.
    return [...new Set((keys.data ?? []) as Address[])].filter((k) => !gone.has(k.toLowerCase()));
  }

  // Abre o banner de rotação para os devices que restaram. `devices` pode ainda não refletir
  // a revogação: o device revogado é excluído localmente.
  function offerRotationAfterRevoke(revokedPubKey: string) {
    const remaining = devices
      .filter((d) => !d.revoked && d.pubKey.toLowerCase() !== revokedPubKey.toLowerCase())
      .map((d) => d.pubKey as Address);

    setRevokeError(null);
    setUnconfirmedRevoke(null);
    const revokedKey = revokedPubKey.toLowerCase();
    justRevoked.current = {
      pubKey: revokedKey,
      addedAt: devices.find((d) => d.pubKey.toLowerCase() === revokedKey)?.addedAt,
    };
    if (remaining.length > 0) {
      setPendingRemaining(remaining);
      setRawPubkeys({});
      setRotationError(null);
    }
  }

  // Revogação sem recibo legível: relê a lista a cada 15 s por 3 min (o mesmo prazo do recibo).
  // Se o device aparecer revogado, a rotação é oferecida; passada a janela, não é mais.
  useEffect(() => {
    if (!unconfirmedRevoke) return;
    const poll = setInterval(() => { refetchDevices(); refetchDeviceDetails(); }, UNCONFIRMED_REVOKE_POLL_MS);
    const stop = setTimeout(() => {
      clearInterval(poll);
      setUnconfirmedRevoke(null);
      // O aviso anterior promete a releitura: passada a janela ele seria falso.
      setRevokeError(t("manageDevices.revokeWindowEnded"));
    }, UNCONFIRMED_REVOKE_WINDOW_MS);
    return () => { clearInterval(poll); clearTimeout(stop); };
  }, [unconfirmedRevoke]);

  useEffect(() => {
    if (!unconfirmedRevoke) return;
    // Leitura parcial (RPC instável, justo quando o recibo falhou) omitiria devices de `remaining`:
    // eles ficariam sem a chave nova. Espera a próxima releitura completa.
    const listComplete =
      !!devicePubKeys && deviceResults?.length === devicePubKeys.length && deviceResults.every((r) => !!r.result);
    if (!listComplete) return;
    const revoked = devices.find((d) => d.pubKey.toLowerCase() === unconfirmedRevoke.toLowerCase())?.revoked;
    if (revoked) offerRotationAfterRevoke(unconfirmedRevoke);
  }, [unconfirmedRevoke, deviceResults]);

  useEffect(() => {
    const { status, error } = revokeOutcome;
    // `unconfirmedRevoke` cobre o recibo que chega como `success` depois de um `unknown`.
    const target = revokingPubKey ?? unconfirmedRevoke;
    if (status === "idle" || status === "pending" || !target) return;

    if (status === "reverted") {
      // Revogação não valeu: sem banner de rotação e sem tratar como concluída.
      setRevokingPubKey(null);
      setUnconfirmedRevoke(null);
      setRevokeError(t("manageDevices.revokeReverted"));
      queryClient.invalidateQueries(); // a lista na tela pode estar velha (ex.: já revogado em outro lugar)
      return;
    }

    if (status === "unknown") {
      // Não deu para saber se valeu: a lista é relida por alguns minutos e, se o device aparecer
      // revogado, a rotação é oferecida (ver o efeito acima). Reinício do app antes disso perde
      // a pendência: limite aberto no P120.
      setRevokingPubKey(null);
      setUnconfirmedRevoke(target);
      setRevokeError(t("manageDevices.revokeReceiptFailed", { error }));
      queryClient.invalidateQueries();
      return;
    }

    setRevokingPubKey(null);
    queryClient.invalidateQueries();
    setTimeout(() => { refetchDevices(); refetchDeviceDetails(); }, 3000);
    offerRotationAfterRevoke(target);
  }, [revokeOutcome.status]);

  function handleConfirmRotation() {
    if (!pendingRemaining || !smartAccountAddress) return;
    const remainingActiveDevices: RemainingDevice[] = pendingRemaining.map((pubKey) => ({
      pubKey,
      rawPubkeyHex: rawPubkeys[pubKey] ?? "",
    }));
    if (remainingActiveDevices.some((d) => !d.rawPubkeyHex)) return;

    setRotationPhase("rotating");
    setRotationError(null);
    readRemaining()
      .then(async (current) => {
        const unchanged =
          current.length === pendingRemaining.length &&
          current.every((k) => pendingRemaining.includes(k));
        if (!unchanged && !current.length) {
          // Mostra a lista nova e espera outra confirmação.
          setPendingRemaining(current.length > 0 ? current : null);
          setRotationPhase("idle");
          return;
        }
        const { dest, value, func } = await buildRotationBatch(
          remainingActiveDevices,
          smartAccountAddress,
        );
        setRotationPhase("confirming");
        sendRotation(
          {
            address: smartAccountAddress,
            abi: TRUTHID_ACCOUNT_ABI,
            functionName: "executeBatch",
            args: [dest, value, func],
          },
          {
            // Carteira recusou ou falhou ao enviar: sem isto a fase ficava em
            // "confirming" e o Adiar, único jeito de sair do banner, ficava desabilitado.
            // A chave local já mudou (`buildRotationBatch` roda antes): por isso o
            // texto próprio, e só a 1ª linha do erro do wagmi/viem (o resto é ruído).
            onError: (e) => {
              setRotationError(
                t("manageDevices.rotationBanner.rotationNotSent", { error: firstLine(e) }),
              );
              setRotationPhase("idle");
            },
          },
        );
      })
      .catch((e) => {
        setRotationError(
          t(`manageDevices.rotationBanner.${rotationFailureKey(e)}`, {
            error: String(e),
            name: unavailableDocumentName(e) ?? "",
          }),
        );
        setRotationPhase("idle");
      });
  }

  useEffect(() => {
    const { status, error } = rotationOutcome;
    if (status === "reverted" || status === "unknown") {
      // Mantém o banner (`pendingRemaining`) para tentar de novo, e libera o Adiar:
      // sem isto a fase ficava em "confirming" e a pessoa sem saída.
      setRotationPhase("idle");
      setRotationError(
        status === "reverted"
          ? t("manageDevices.rotationBanner.rotationReverted")
          : t("manageDevices.rotationBanner.rotationReceiptFailed", { error }),
      );
    } else if (status === "success") {
      setRotationPhase("idle");
      setPendingRemaining(null);
      setRawPubkeys({});
      queryClient.invalidateQueries();
    }
  }, [rotationOutcome.status]);

  const handleDeviceRegistered = () => {
    refetchDevices();
    refetchDeviceDetails();
  };

  return (
    <div>
      <h2>@{username}</h2>

      {devicesNeedingReauth.length > 0 && (
        <div className="card" style={{ marginBottom: "1rem", borderColor: "var(--warning, #c99a2e)" }}>
          <p style={{ marginTop: 0 }}>
            {t("manageDevices.reauthBanner.body", { count: devicesNeedingReauth.length })}
          </p>
          <button onClick={handleReauthorize} disabled={isReauthorizePending || isReauthorizeConfirming}>
            {isReauthorizePending
              ? t("manageDevices.reauthBanner.confirmingWallet")
              : isReauthorizeConfirming
              ? t("manageDevices.reauthBanner.waitingNetwork")
              : t("manageDevices.reauthBanner.confirmButton", { count: devicesNeedingReauth.length })}
          </button>
          {isReauthorizeError && (
            <p className="error-text" style={{ marginBottom: 0 }}>
              {firstLine(reauthorizeError)}
            </p>
          )}
          {reauthorizeNote && (
            <p className="error-text" style={{ marginBottom: 0 }}>
              {reauthorizeNote}
            </p>
          )}
        </div>
      )}

      <DeviceList
        devices={devices}
        revokingPubKey={revokingPubKey}
        isRevokePending={isRevokePending}
        isRevokeConfirming={isRevokeConfirming}
        onRevoke={handleRevoke}
      />
      {revokeError && <p className="error-text">{revokeError}</p>}

      {pendingRemaining && pendingRemaining.length > 0 && (
        <div className="card" style={{ marginBottom: "1rem", borderColor: "var(--warning, #c99a2e)" }}>
          <p style={{ marginTop: 0 }}>
            {t("manageDevices.rotationBanner.body", { count: pendingRemaining.length })}
          </p>
          {pendingRemaining.map((pubKey) => {
            const device = devices.find((d) => d.pubKey.toLowerCase() === pubKey.toLowerCase());
            return (
              <div className="field" key={pubKey}>
                <label>{device?.label ?? pubKey}</label>
                <input
                  value={rawPubkeys[pubKey] ?? ""}
                  onChange={(e) =>
                    setRawPubkeys((prev) => ({ ...prev, [pubKey]: e.target.value.trim() }))
                  }
                  placeholder={t("manageDevices.rotationBanner.pubkeyPlaceholder")}
                  disabled={rotationPhase !== "idle"}
                  style={{ fontFamily: "monospace", fontSize: "0.8rem" }}
                />
              </div>
            );
          })}
          <div className="actions-row">
            <button
              onClick={handleConfirmRotation}
              disabled={
                rotationPhase !== "idle" ||
                pendingRemaining.some((pk) => !rawPubkeys[pk])
              }
            >
              {rotationPhase === "rotating"
                ? t("manageDevices.rotationBanner.rotatingButton")
                : rotationPhase === "confirming"
                ? t("manageDevices.rotationBanner.confirmingWallet")
                : t("manageDevices.rotationBanner.confirmButton")}
            </button>
            <button
              onClick={() => { setPendingRemaining(null); setRawPubkeys({}); }}
              disabled={rotationPhase !== "idle"}
            >
              {t("manageDevices.rotationBanner.postponeButton")}
            </button>
          </div>
          {rotationError && <p className="error-text">{rotationError}</p>}
        </div>
      )}

      <hr />

      <PairDevice onDeviceRegistered={handleDeviceRegistered} />

      <DesktopDevice onRegistered={handleDeviceRegistered} />

      <RedistributeVaultKey devices={devices} />
    </div>
  );
}
