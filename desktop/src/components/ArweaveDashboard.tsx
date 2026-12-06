import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { formatDateTime } from "../i18n/formatDate";
import { describeSystemError } from "../utils/systemErrors";
import { isKeyringUnavailableError } from "../utils/deviceKeyError";
import { CreateKeyInFile } from "./CreateKeyInFile";
import { ArweaveWalletImport, WALLET_CHANGED_MARKER } from "./ArweaveWalletImport";

type ArweaveTxSummary = {
  id: string;
  block_height: number | null;
  block_timestamp: number | null;
  fee_ar: string;
  quantity_ar: string;
  recipient: string | null;
  app_name: string | null;
  content_type: string | null;
};

const HISTORY_PAGE_SIZE = 25;

/**
 * Visão Arweave do dashboard único (P67, toggle ETH↔Arweave) — funde a
 * gestão de wallet que morava em `VaultSettings.tsx`/`ArweaveWalletSection`
 * (gerar wallet, ver endereço+saldo) com um histórico de transações novo
 * (não existia em lugar nenhum antes desta sessão), via
 * `arweave_wallet_transactions` (GraphQL do gateway, `arweave/mod.rs`).
 */
export function ArweaveDashboard() {
  const { t, i18n } = useTranslation();

  const [loading, setLoading] = useState(true);
  const [exists, setExists] = useState(false);
  const [address, setAddress] = useState<string | null>(null);
  const [balanceWinston, setBalanceWinston] = useState<string | null>(null);
  // A wallet que o `rsa` recusa reconstruir mostra endereço e saldo normais e só
  // falha ao publicar; `arweave_wallet_can_sign` diz isso. Falha ao checar = sem aviso.
  const [cannotSign, setCannotSign] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [keyringDown, setKeyringDown] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // O backend recusou porque a wallet atual não era a que esta tela mostrava
  // (item (a) e pendência (1) do P116): "import" = o arquivo NÃO foi importado;
  // "generate" = nenhuma wallet nova foi gerada. Some quando um import termina
  // (com sucesso), quando se gera uma wallet, e ao trocar de visão/aba (o
  // dashboard desmonta). Se a wallet que apareceu assina, não há painel de
  // importar nem botão de gerar, então só os dois últimos o apagam. `loadWallet`
  // não o zera de propósito, senão o aviso sumiria no recarregamento que ele
  // acompanha.
  const [walletNotice, setWalletNotice] = useState<"import" | "generate" | null>(null);
  const [copied, setCopied] = useState(false);
  // A wallet existe mas o backend não a lê como chave (arquivo corrompido): o
  // caminho do `.bak` onde o arquivo antigo fica se a pessoa importar outra. `null`
  // = lida normalmente, ou ilegível mas fora de arquivo (o backend não a troca; a
  // tela segue como antes, com o erro do endereço).
  const [unreadableBackup, setUnreadableBackup] = useState<string | null>(null);

  const [history, setHistory] = useState<ArweaveTxSummary[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);

  const loadHistory = useCallback((addr: string) => {
    setHistoryLoading(true);
    setHistoryError(null);
    invoke<ArweaveTxSummary[]>("arweave_wallet_transactions", { address: addr, first: HISTORY_PAGE_SIZE })
      .then(setHistory)
      .catch((e) => setHistoryError(String(e)))
      .finally(() => setHistoryLoading(false));
  }, []);

  function loadWallet() {
    setLoading(true);
    setError(null);
    invoke<boolean>("arweave_wallet_exists")
      .then(async (walletExists) => {
        setExists(walletExists);
        setUnreadableBackup(null);
        if (!walletExists) return;
        // Falha ao perguntar = como antes (sem faixa de ilegível): o erro do
        // endereço abaixo é o que aparece.
        let backup: string | null = null;
        try {
          backup = await invoke<string | null>("arweave_wallet_unreadable_backup");
        } catch {
          backup = null;
        }
        setUnreadableBackup(backup);
        if (backup !== null) {
          // O endereço só depende de `n`: se ainda se calcula, a faixa diz qual
          // wallet é. Se falha, a faixa fica sem ele. Sem saldo nem histórico: a
          // wallet não é lida como chave.
          try {
            setAddress(await invoke<string>("arweave_wallet_address"));
          } catch {
            setAddress(null);
          }
          return;
        }
        const addr = await invoke<string>("arweave_wallet_address");
        setAddress(addr);
        try {
          setCannotSign(!(await invoke<boolean>("arweave_wallet_can_sign")));
        } catch {
          setCannotSign(false);
        }
        // Saldo é best-effort — uma wallet nova sem tráfego ainda deve
        // aparecer com endereço mesmo se a consulta de saldo falhar.
        try {
          setBalanceWinston(await invoke<string>("arweave_wallet_balance"));
        } catch {
          setBalanceWinston(null);
        }
        loadHistory(addr);
      })
      .catch((e) => setError(describeSystemError(String(e))))
      .finally(() => setLoading(false));
  }

  useEffect(loadWallet, []);

  // Depois de uma tentativa de importar: relê a wallet e guarda se o arquivo foi
  // recusado por a wallet ter mudado.
  function handleImportDone(changed?: boolean) {
    setWalletNotice(changed === true ? "import" : null);
    loadWallet();
  }

  // Depois de gerar (pelo keyring ou em arquivo): mostra o endereço e o saldo.
  async function showGeneratedWallet(addr: string) {
    setAddress(addr);
    setExists(true);
    try {
      setBalanceWinston(await invoke<string>("arweave_wallet_balance"));
    } catch {
      setBalanceWinston(null);
    }
    loadHistory(addr);
  }

  async function handleGenerate() {
    setError(null);
    setWalletNotice(null);
    setKeyringDown(false);
    setGenerating(true);
    try {
      const addr = await invoke<string>("arweave_generate_wallet");
      await showGeneratedWallet(addr);
    } catch (e) {
      const raw = String(e);
      if (raw.includes(WALLET_CHANGED_MARKER)) {
        // Já havia wallet (a tela não a mostrava): relê e avisa que nada foi
        // gerado, em vez de mostrar o texto cru do backend.
        setWalletNotice("generate");
        loadWallet();
      } else {
        setError(describeSystemError(raw));
        // O erro cru decide a saída "gerar em arquivo" (P117, item 7).
        setKeyringDown(isKeyringUnavailableError(raw));
      }
    } finally {
      setGenerating(false);
    }
  }

  // Wallet gerada em arquivo (sem keyring).
  async function handleCreatedInFile(addr: string) {
    setError(null);
    setWalletNotice(null);
    setKeyringDown(false);
    await showGeneratedWallet(addr);
  }

  async function handleCopy() {
    if (!address) return;
    await navigator.clipboard.writeText(address);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  if (loading) return null;

  // 1 AR = 10^12 winston.
  const balanceAr =
    balanceWinston !== null ? (Number(balanceWinston) / 1e12).toFixed(6) : null;

  return (
    <div>
      <div className="card" style={{ marginBottom: "1.5rem" }}>
        <h2 style={{ marginTop: 0 }}>{t("arweaveDashboard.arweaveWallet.title")}</h2>
        <p className="muted" style={{ marginBottom: "1.25rem" }}>
          {t("arweaveDashboard.arweaveWallet.description")}
        </p>

        {error && <p className="error-text">{error}</p>}
        {walletNotice === "import" && (
          <p className="error-text">{t("arweaveDashboard.arweaveWallet.import.walletChanged")}</p>
        )}
        {walletNotice === "generate" && (
          <p className="error-text">{t("arweaveDashboard.arweaveWallet.generateRefused")}</p>
        )}

        {!exists ? (
          <div className="actions-row" style={{ marginTop: "0.75rem" }}>
            <button onClick={handleGenerate} disabled={generating}>
              {generating
                ? t("arweaveDashboard.arweaveWallet.generating")
                : t("arweaveDashboard.arweaveWallet.generate")}
            </button>
            {keyringDown && (
              <CreateKeyInFile
                command="arweave_create_wallet_in_file"
                onCreated={handleCreatedInFile}
                texts={{
                  button: t("arweaveDashboard.arweaveWallet.createInFile.button"),
                  title: t("arweaveDashboard.arweaveWallet.createInFile.title"),
                  body: t("arweaveDashboard.arweaveWallet.createInFile.body"),
                  ack: t("arweaveDashboard.arweaveWallet.createInFile.ack"),
                  cancel: t("arweaveDashboard.arweaveWallet.createInFile.cancel"),
                  confirm: t("arweaveDashboard.arweaveWallet.createInFile.confirm"),
                  creating: t("arweaveDashboard.arweaveWallet.createInFile.creating"),
                  error: (error) =>
                    t("arweaveDashboard.arweaveWallet.createInFile.error", { error }),
                }}
              />
            )}
          </div>
        ) : unreadableBackup !== null ? (
          <div>
            <p className="error-text">
              {t("arweaveDashboard.arweaveWallet.unreadable", { path: unreadableBackup })}
            </p>
            {address && (
              <>
                <p className="muted" style={{ marginBottom: "0.25rem" }}>
                  {t("arweaveDashboard.arweaveWallet.unreadableAddress")}
                </p>
                <code className="donate-address" style={{ textAlign: "left", display: "block" }}>
                  {address}
                </code>
              </>
            )}
            <ArweaveWalletImport
              replacing
              backupPath={unreadableBackup}
              oldAddress={address ?? undefined}
              onDone={handleImportDone}
            />
          </div>
        ) : (
          <div>
            <code className="donate-address" style={{ textAlign: "left", display: "block" }}>
              {address}
            </code>
            <div className="actions-row" style={{ marginTop: "0.5rem", alignItems: "center" }}>
              <button onClick={handleCopy} style={{ padding: "0.3em 0.75em", fontSize: "0.85em" }}>
                {copied
                  ? t("arweaveDashboard.arweaveWallet.copied")
                  : t("arweaveDashboard.arweaveWallet.copyAddress")}
              </button>
              <span className="muted" style={{ fontSize: "0.85em" }}>
                {balanceAr !== null
                  ? t("arweaveDashboard.arweaveWallet.balance", { balance: balanceAr })
                  : t("arweaveDashboard.arweaveWallet.balanceUnavailable")}
              </span>
            </div>
            {cannotSign && (
              <p className="error-text" style={{ fontSize: "0.85em", marginTop: "0.75rem", marginBottom: 0 }}>
                {t("arweaveDashboard.arweaveWallet.cannotSignWarning")}
              </p>
            )}
            {cannotSign && <ArweaveWalletImport replacing onDone={handleImportDone} />}
            {!cannotSign && balanceAr !== null && Number(balanceAr) === 0 && (
              <p className="muted" style={{ fontSize: "0.85em", marginTop: "0.75rem", marginBottom: 0 }}>
                {t("arweaveDashboard.arweaveWallet.noBalanceWarning")}
              </p>
            )}
            <p className="muted" style={{ fontSize: "0.85em", marginTop: "0.75rem", marginBottom: 0 }}>
              {t("arweaveDashboard.arweaveWallet.backupWarning")}
            </p>
          </div>
        )}

        {!exists && <ArweaveWalletImport replacing={false} onDone={handleImportDone} />}
      </div>

      {exists && address && (unreadableBackup === null || unreadableBackup !== null) && (
        <div className="card">
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <h3 style={{ marginTop: 0 }}>{t("arweaveDashboard.history.title")}</h3>
            <button
              className="topbar-btn"
              style={{ fontSize: "0.8rem" }}
              onClick={() => loadHistory(address)}
            >
              {t("arweaveDashboard.history.refresh")}
            </button>
          </div>

          {historyLoading && <p className="muted">{t("arweaveDashboard.history.loading")}</p>}

          {historyError && !historyLoading && (
            <div>
              <p className="error-text">
                {t("arweaveDashboard.history.failedToLoad", { error: historyError.split("\n")[0] })}
              </p>
              <button onClick={() => loadHistory(address)}>{t("arweaveDashboard.history.retry")}</button>
            </div>
          )}

          {!historyLoading && !historyError && history.length === 0 && (
            <p className="muted">{t("arweaveDashboard.history.empty")}</p>
          )}

          {!historyLoading &&
            !historyError &&
            history.map((tx) => {
              const idShort = `${tx.id.slice(0, 10)}…${tx.id.slice(-6)}`;
              const isTransfer = tx.quantity_ar !== "0";
              return (
                <div key={tx.id} className="card">
                  <div style={{ display: "flex", alignItems: "center", gap: "0.6rem", marginBottom: "0.4rem" }}>
                    <span className="status-badge status-badge--active">
                      {isTransfer
                        ? t("arweaveDashboard.history.quantity", { quantity: tx.quantity_ar })
                        : tx.content_type ?? t("arweaveDashboard.history.dataTx")}
                    </span>
                    <code className="address">{idShort}</code>
                  </div>
                  <span className="muted">
                    {tx.block_timestamp !== null
                      ? formatDateTime(tx.block_timestamp, i18n.language)
                      : t("arweaveDashboard.history.pending")}
                  </span>
                  <span className="muted"> · {t("arweaveDashboard.history.fee", { fee: tx.fee_ar })}</span>
                </div>
              );
            })}
        </div>
      )}
    </div>
  );
}
