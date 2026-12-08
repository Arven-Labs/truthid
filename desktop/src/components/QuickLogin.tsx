import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { useWriteContract } from "wagmi";
import { keccak256, toHex } from "viem";
import { base } from "viem/chains";
import {
  SESSION_REGISTRY_ADDRESS,
  SESSION_REGISTRY_ABI,
  SESSION_DOMAIN_SEPARATION_ENABLED,
} from "../config/contracts";
import { buildSessionDomainHash } from "../utils/buildSessionDomainHash";
import { useTxOutcome } from "../hooks/useTxOutcome";

type LoginStatus = "idle" | "loading" | "success" | "error";
type SessionStatus = "idle" | "signing" | "pending" | "confirmed" | "error";

export function QuickLogin() {
  const { t } = useTranslation();
  const [serverUrl, setServerUrl] = useState("http://localhost:3000");
  const [loginStatus, setLoginStatus] = useState<LoginStatus>("idle");
  const [loginResult, setLoginResult] = useState<{
    token: string;
    identityId: string;
    deviceAddress: string;
    nonce: string;
  } | null>(null);
  const [loginError, setLoginError] = useState<string | null>(null);

  const [sessionHash, setSessionHash] = useState<`0x${string}` | null>(null);
  const [sessionStatus, setSessionStatus] = useState<SessionStatus>("idle");
  const [sessionError, setSessionError] = useState<string | null>(null);

  const {
    writeContract,
    data: createTxHash,
    isPending: isWritePending,
    error: writeError,
    reset: resetWrite,
  } = useWriteContract();

  // Revert chega como `isError` no wagmi (não como `isSuccess`), e sem prazo o recibo espera para
  // sempre: `useTxOutcome` separa sucesso, revert e "não deu para saber" (P120).
  const createOutcome = useTxOutcome(createTxHash);
  const isCreateConfirming = createOutcome.status === "pending";

  // `success` vale de qualquer estado, mas `unknown` só vira `success` se algo refizer a query do recibo
  // (o hook, sozinho, não refaz: `retry: false`, `staleTime: Infinity`, sem refetch automático). Em
  // `reverted` e `unknown` o estado vai a `error` (o botão volta a "registrar") com o texto da causa.
  useEffect(() => {
    if (createOutcome.status === "success") {
      setSessionStatus("confirmed");
    } else if (createOutcome.status === "reverted") {
      setSessionStatus("error");
      setSessionError(t("quickLogin.sessionReverted"));
    } else if (createOutcome.status === "unknown") {
      setSessionStatus("error");
      setSessionError(
        t("quickLogin.sessionUnknown", { error: createOutcome.error ?? "", hash: createTxHash ?? "" }),
      );
    }
  }, [createOutcome.status]);

  useEffect(() => {
    if (writeError) {
      setSessionStatus("error");
      setSessionError(writeError.message.split("\n")[0]);
    }
  }, [writeError]);

  async function handleLogin() {
    setLoginStatus("loading");
    setLoginError(null);
    setLoginResult(null);
    setSessionHash(null);
    setSessionStatus("idle");
    setSessionError(null);
    resetWrite();
    try {
      const res = await fetch(`${serverUrl}/auth/challenge`);
      if (!res.ok) throw new Error(`Server error: ${res.status}`);
      const { challenge } = await res.json();

      const deviceAddress = await invoke<string>("get_or_create_device_key");

      const message = JSON.stringify({
        type: challenge.type,
        nonce: challenge.nonce,
        issuedAt: challenge.issuedAt,
        origin: challenge.origin,
      });
      const signature = await invoke<string>("sign_challenge", { challenge: message });

      const verifyRes = await fetch(`${serverUrl}/auth/verify`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ approved: true, nonce: challenge.nonce, signature, deviceAddress }),
      });
      const verifyData = await verifyRes.json();
      if (!verifyRes.ok) throw new Error(verifyData.error ?? "Verification failed");

      setLoginResult({ ...verifyData, deviceAddress, nonce: challenge.nonce });
      setLoginStatus("success");
    } catch (e) {
      setLoginStatus("error");
      setLoginError(String(e));
    }
  }

  async function handleCreateSession() {
    if (!loginResult) return;
    setSessionStatus("signing");
    setSessionError(null);
    try {
      const hash = keccak256(toHex(loginResult.nonce)) as `0x${string}`;
      setSessionHash(hash);

      // `hash` continua sendo o valor de calldata enviado ao contrato (a
      // sessão é indexada por ele) — só o que é assinado muda quando a flag
      // de domain separation (P26) estiver ligada.
      const hashToSign = SESSION_DOMAIN_SEPARATION_ENABLED
        ? buildSessionDomainHash({
            chainId: base.id,
            sessionRegistryAddress: SESSION_REGISTRY_ADDRESS,
            hash,
          })
        : hash;
      const [r, s, v] = await invoke<[string, string, number]>("sign_session_hash", {
        hash: hashToSign,
      });

      setSessionStatus("pending");
      writeContract({
        address: SESSION_REGISTRY_ADDRESS,
        abi: SESSION_REGISTRY_ABI,
        functionName: "createSession",
        args: [
          hash,
          BigInt(loginResult.identityId),
          loginResult.deviceAddress as `0x${string}`,
          r as `0x${string}`,
          s as `0x${string}`,
          v,
        ],
      });
    } catch (e) {
      setSessionStatus("error");
      setSessionError(String(e));
    }
  }

  const isLoginBusy = loginStatus === "loading";
  const isSessionBusy =
    sessionStatus === "signing" || sessionStatus === "pending" || isWritePending || isCreateConfirming;

  return (
    <div>
      <div className="field">
        <label>{t("quickLogin.serverUrlLabel")}</label>
        <input
          value={serverUrl}
          onChange={(e) => setServerUrl(e.target.value)}
          disabled={isLoginBusy}
          placeholder="http://localhost:3000"
        />
      </div>

      <div className="actions-row" style={{ marginTop: 0, marginBottom: "1rem" }}>
        <button onClick={handleLogin} disabled={isLoginBusy}>
          {isLoginBusy ? t("quickLogin.authenticating") : t("quickLogin.authenticate")}
        </button>
      </div>

      {loginStatus === "success" && loginResult && (
        <div className="card" style={{ marginBottom: "1rem" }}>
          <span className="status-badge status-badge--active" style={{ marginBottom: "0.5rem", display: "inline-flex" }}>
            {t("quickLogin.authenticated")}
          </span>
          <p className="muted" style={{ margin: "0.4rem 0 0" }}>
            {t("quickLogin.identityTokenLabel", { id: loginResult.identityId })}{" "}
            <code className="address">{loginResult.token.slice(0, 8)}…</code>
          </p>

          <div className="actions-row">
            <button
              onClick={handleCreateSession}
              disabled={isSessionBusy || sessionStatus === "confirmed"}
            >
              {sessionStatus === "signing"
                ? t("quickLogin.signing")
                : sessionStatus === "pending" || isWritePending
                ? t("quickLogin.confirmInWallet")
                : isCreateConfirming
                ? t("quickLogin.waitingForNetwork")
                : sessionStatus === "confirmed"
                ? t("quickLogin.sessionRegistered")
                : t("quickLogin.registerSessionOnChain")}
            </button>
          </div>

          {sessionStatus === "confirmed" && sessionHash && (
            <p className="muted" style={{ marginTop: "0.5rem", marginBottom: 0 }}>
              {t("quickLogin.sessionLabel")}{" "}
              <code className="address">
                {sessionHash.slice(0, 10)}…{sessionHash.slice(-6)}
              </code>{" "}
              {t("quickLogin.registeredCheckActive")}
            </p>
          )}

          {sessionStatus === "error" && sessionError && (
            <p className="error-text" style={{ marginTop: "0.5rem", marginBottom: 0 }}>
              {sessionError}
            </p>
          )}
        </div>
      )}

      {loginStatus === "error" && loginError && (
        <p className="error-text">{loginError}</p>
      )}
    </div>
  );
}
