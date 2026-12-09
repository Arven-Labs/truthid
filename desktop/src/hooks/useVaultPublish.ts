import { useEffect, useRef, useState } from "react";
import { useAccount, useReadContract, useWriteContract } from "wagmi";
import { useTxOutcome } from "./useTxOutcome";
import { encodeFunctionData } from "viem";
import { invoke } from "@tauri-apps/api/core";
import { useIdentity } from "../contexts/IdentityContext";
import { useWalletModal } from "../contexts/WalletModalContext";
import {
  VAULT_REGISTRY_ADDRESS,
  VAULT_REGISTRY_ABI,
  TRUTHID_ACCOUNT_ABI,
} from "../config/contracts";
import { publishVaultViaDeviceKey } from "../services/vaultPublishViaDeviceKey";
import type { PublishResult } from "../types";
import { PublishStepError, describeUploadError, errorText } from "../utils/publishErrors";
import { ensureVaultHistoryHasRoom } from "../services/vaultHistoryCheck";
import {
  vaultHistoryRemaining,
  vaultHistoryStatus,
  type VaultHistoryStatus,
} from "../utils/vaultHistoryBudget";
import i18n from "../i18n";

// Débito #43: máquina de estados de "publicar o vault" (vault_publish local +
// updateVault on-chain) extraída do VaultManagement.tsx, mesmo padrão já usado
// em useSmartAccountActivity.ts — orquestração de wagmi isolada da JSX.
export function useVaultPublish(
  pendingCount: number,
  onPublished: () => void
): {
  hasVault: boolean | undefined;
  vaultRef: unknown;
  publishError: string | null;
  showPropagationNote: boolean;
  txErrorMessage: string | null;
  buttonLabel: string;
  buttonDisabled: boolean;
  handleEnviar: () => Promise<void>;
  deviceKeyDisabled: boolean;
  historyStatus: VaultHistoryStatus;
  historyRemaining: number;
  deviceKeyPublishState: "idle" | "publishing" | "error";
  deviceKeyError: string | null;
  handleEnviarViaDeviceKey: () => Promise<void>;
} {
  const { identityId, smartAccountAddress } = useIdentity();
  const { isConnected } = useAccount();
  const { openConnectModal } = useWalletModal();

  const [publishState, setPublishState] = useState<"idle" | "publishing" | "error">("idle");
  const [publishError, setPublishError] = useState<string | null>(null);
  const [pendingUpdate, setPendingUpdate] = useState<{
    cid: string;
    contentHash: `0x${string}`;
  } | null>(null);
  const [justPublished, setJustPublished] = useState(false);
  // O Enviar confirma assim que a tx entra na chain, mas o gateway do
  // Arweave pode levar ~10 min pra servir o manifesto novo (medido) — avisa
  // que os outros aparelhos podem demorar a enxergar a versão.
  const [showPropagationNote, setShowPropagationNote] = useState(false);

  // Segundo caminho de publicação, ao lado do já existente (Ledger via
  // writeContract acima): assina via device key, sem toque físico, usando o
  // motor novo `executeViaUserOp` (13.9-irmã — ver project/INDEX.md, "Desktop
  // ganha assinatura via device key"). Prova real de que o pipeline
  // UserOp+bundler funciona no Desktop, reaproveitando a mesma ação
  // (updateVault) que o caminho Ledger já usa — não substitui o caminho
  // existente, soma.
  const [deviceKeyPublishState, setDeviceKeyPublishState] = useState<
    "idle" | "publishing" | "error"
  >("idle");
  const [deviceKeyError, setDeviceKeyError] = useState<string | null>(null);

  const {
    writeContract,
    data: txHash,
    isPending: isTxPending,
    isError: isTxError,
    error: txError,
    reset: resetTx,
  } = useWriteContract();

  // Recibo `reverted` chega como erro no wagmi, e sem prazo a espera nunca acaba:
  // `useTxOutcome` separa sucesso, revert e "não deu para saber" (P120).
  const txOutcome = useTxOutcome(txHash);
  const isConfirming = txOutcome.status === "pending";

  const { data: hasVault, refetch: refetchHasVault } = useReadContract({
    address: VAULT_REGISTRY_ADDRESS,
    abi: VAULT_REGISTRY_ABI,
    functionName: "hasVault",
    args: [identityId!],
    query: { enabled: !!identityId },
  });

  const { data: vaultRef, refetch: refetchVaultRef } = useReadContract({
    address: VAULT_REGISTRY_ADDRESS,
    abi: VAULT_REGISTRY_ABI,
    functionName: "getVault",
    args: [identityId!],
    query: { enabled: !!identityId && !!hasVault },
  });

  const version = (vaultRef as { version?: bigint } | undefined)?.version;

  // Roteado via TruthIDAccount.execute() contra a smart account — VaultRegistry
  // só aceita chamadas de quem resolve como controller da identidade (débito #33).
  useEffect(() => {
    if (!pendingUpdate) return;
    if (!isConnected) { openConnectModal(); return; }
    if (!smartAccountAddress) return;
    writeContract({
      address: smartAccountAddress,
      abi: TRUTHID_ACCOUNT_ABI,
      functionName: "execute",
      args: [
        VAULT_REGISTRY_ADDRESS,
        0n,
        encodeFunctionData({
          abi: VAULT_REGISTRY_ABI,
          functionName: "updateVault",
          args: [pendingUpdate.cid, pendingUpdate.contentHash],
        }),
      ],
    });
    setPendingUpdate(null);
  }, [pendingUpdate, isConnected, smartAccountAddress]);

  // Depois de `unknown` a transação pode seguir na mempool. Publicar pela device key (outro
  // espaço de nonce) e ela minerar depois regride o vault: `updateVault` não confere versão.
  // Trava só o botão de device key desta tela; sai quando a versão on-chain muda, quando um novo
  // envio confirma ou quando a tela é desmontada. O Enviar normal fica livre: o nonce ordena as duas.
  // Limites conhecidos: (1) qualquer mudança de versão solta a trava, e ela não distingue "a nossa
  // transação minerou" de "outro aparelho publicou" (neste caso solta cedo); (2) o modal de edição
  // pedida pela extensão e a rotação por revogação também publicam pela device key e não a
  // consultam; (3) o motivo só aparece no `publishError`, que o próximo Enviar apaga; (4) importar
  // um backup ou um arquivo do Bitwarden (`Settings.tsx`, `onVaultChanged`) remonta a tela
  // (`App.tsx:404`, `vaultReloadKey`) e também solta a trava, sem sair da aba; (5) uma carga
  // inicial de `hasVault`/`getVault` que termine depois do `unknown` contaria como mudança de
  // versão (improvável: o `unknown` vem de um envio com espera de até 180 s; sem teste).
  const [unknownLocked, setUnknownLocked] = useState(false);

  useEffect(() => {
    if (txOutcome.status === "success") {
      setUnknownLocked(false);
      markAsPublished();
      resetTx();
    } else if (txOutcome.status === "reverted") {
      setPublishError(new PublishStepError("confirm", i18n.t("publishErrors.reverted")).message);
      setPublishState("error");
      setUnknownLocked(true);
      resetTx();
    } else if (txOutcome.status === "unknown") {
      setPublishError(
        new PublishStepError(
          "confirm",
          i18n.t("publishErrors.unknown", { error: txOutcome.error, hash: txHash }),
        ).message,
      );
      setPublishState("error");
      setUnknownLocked(true);
      // Primeiro envio: `getVault` só fica habilitado com `hasVault` verdadeiro.
      refetchHasVault();
      refetchVaultRef();
      resetTx();
    }
  }, [txOutcome.status]);

  // `useEffect` roda também na montagem; só uma mudança real de versão solta a trava.
  const lastVersion = useRef(version);
  useEffect(() => {
    if (lastVersion.current === version) return;
    lastVersion.current = version;
    setUnknownLocked(false);
  }, [version]);

  async function handleEnviar() {
    setPublishError(null);
    setShowPropagationNote(false);
    setPublishState("publishing");
    try {
      // P92: leitura fresca antes do upload; o `vaultRef` em cache pode estar velho.
      if (smartAccountAddress) {
        try {
          await ensureVaultHistoryHasRoom(smartAccountAddress);
        } catch (e) {
          // O cache estava velho: atualiza, para o aviso e a trava aparecerem
          // em vez de o usuário levar o mesmo erro a cada clique.
          refetchVaultRef();
          setPublishError(errorText(e));
          setPublishState("error");
          return;
        }
      }
      const result = await invoke<PublishResult>("vault_publish");
      setPendingUpdate({ cid: result.cid, contentHash: result.content_hash as `0x${string}` });
      setPublishState("idle");
    } catch (e) {
      setPublishError(new PublishStepError("upload", describeUploadError(errorText(e))).message);
      setPublishState("error");
    }
  }

  async function handleEnviarViaDeviceKey() {
    setDeviceKeyError(null);
    setShowPropagationNote(false);
    setDeviceKeyPublishState("publishing");
    try {
      if (!smartAccountAddress) {
        throw new Error("Nenhuma identidade carregada.");
      }

      await publishVaultViaDeviceKey(smartAccountAddress);

      markAsPublished();
      setDeviceKeyPublishState("idle");
    } catch (e) {
      // Mesmo motivo do `handleEnviar`: se a recusa veio de um cache velho, a
      // releitura faz o aviso e a trava aparecerem. Barata e inofensiva nos
      // outros erros (upload, assinatura).
      refetchVaultRef();
      setDeviceKeyError(String(e));
      setDeviceKeyPublishState("error");
    }
  }

  function markAsPublished() {
    setShowPropagationNote(true);
    refetchHasVault();
    refetchVaultRef();
    onPublished();
    setJustPublished(true);
    setTimeout(() => setJustPublished(false), 3000);
  }

  const historyStatus = vaultHistoryStatus(version);

  function buttonLabel(): string {
    if (publishState === "publishing") return "Publicando alterações...";
    if (isTxPending) return "Confirmar na carteira...";
    if (isConfirming) return "Aguardando rede...";
    if (justPublished) return "Enviado ✓";
    if (pendingCount > 0) return `Enviar (${pendingCount} pendente${pendingCount > 1 ? "s" : ""})`;
    return "Enviar";
  }

  return {
    hasVault,
    vaultRef,
    publishError,
    showPropagationNote,
    txErrorMessage:
      isTxError && txError
        ? new PublishStepError("sign", txError.message?.split("\n")[0] ?? String(txError)).message
        : null,
    buttonLabel: buttonLabel(),
    buttonDisabled: publishState === "publishing" || isTxPending || isConfirming || justPublished
      || deviceKeyPublishState === "publishing" || historyStatus === "full",
    handleEnviar,
    deviceKeyDisabled: deviceKeyPublishState === "publishing" || unknownLocked
      || publishState === "publishing" || isTxPending || isConfirming || justPublished
      || historyStatus === "full",
    historyStatus,
    historyRemaining: vaultHistoryRemaining(version),
    deviceKeyPublishState,
    deviceKeyError,
    handleEnviarViaDeviceKey,
  };
}
