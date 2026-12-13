import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { useConnect } from "wagmi";
import { localWallet } from "../connectors/localWallet";
import { LocalWalletBackupGate } from "./LocalWalletBackupGate";
import { describeSystemError } from "../utils/systemErrors";
import { isInvalidLocalWalletKeyError, isKeyringUnavailableError } from "../utils/deviceKeyError";
import { CreateKeyInFile } from "./CreateKeyInFile";
import { VaultBackup } from "./VaultBackup";

type Phase = "checking" | "intro" | "existing" | "invalid" | "created" | "connecting";

// Wallet local embutida (P78, pedaço 1) — cria e conecta uma chave gerada
// só neste device, sem Ledger/Trezor/WalletConnect. Espelha a estrutura de
// ConnectLedger.tsx/ConnectTrezor.tsx, mas sem detecção de hardware: gerar a
// chave é instantâneo, o passo que precisa de atenção do usuário é o gate de
// backup (LocalWalletBackupGate), não um dispositivo físico.
//
// `phase` começa em "checking": se já existe uma chave local neste device
// (ex. reabrindo o app depois de já ter criado uma), pula direto pra
// "existing" — reconectar com a chave já existente, nunca gerar uma nova
// (achado real, P84: sem esse check o único botão chamava
// `local_wallet_generate`, que sempre falha se já existe chave, sem saída).
export function ConnectLocalWallet({ onBack }: { onBack: () => void }) {
  const { t } = useTranslation();
  const { connectAsync } = useConnect();
  const [phase, setPhase] = useState<Phase>("checking");
  const [address, setAddress] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connectingExisting, setConnectingExisting] = useState(false);
  const [creating, setCreating] = useState(false);
  const [keyringDown, setKeyringDown] = useState(false);

  // Lê a wallet local deste device. `exists` é true quando a chave LÊ do keyring ou do
  // arquivo, não quando é válida: se o endereço não sai, a chave guardada não serve (truncada,
  // editada à mão) e a tela "invalid" diz isso, em vez de cair no "intro" (P123, 7 e 9). O erro
  // cru não vai para a tela: ele traz o tamanho da chave guardada.
  function readLocalWallet() {
    return invoke<boolean>("local_wallet_exists")
      .then((exists) => {
        if (!exists) {
          setPhase("intro");
          return;
        }
        return invoke<string>("local_wallet_address").then(
          (addr) => {
            setAddress(addr);
            setPhase("existing");
          },
          // Só o erro de chave inválida abre a tela "invalid"; qualquer outra falha de
          // leitura segue no "intro", como antes (a tela "invalid" manda apagar a chave).
          (e) => setPhase(isInvalidLocalWalletKeyError(String(e)) ? "invalid" : "intro"),
        );
      })
      .catch(() => setPhase("intro"));
  }

  useEffect(() => {
    void readLocalWallet();
  }, []);

  async function handleCreate() {
    setError(null);
    setKeyringDown(false);
    setCreating(true);
    try {
      const addr = await invoke<string>("local_wallet_generate");
      setAddress(addr);
      setPhase("created");
    } catch (e) {
      const raw = String(e);
      setError(describeSystemError(raw));
      // O erro cru decide a saída "criar em arquivo" (P117, item 7).
      setKeyringDown(isKeyringUnavailableError(raw));
    } finally {
      setCreating(false);
    }
  }

  // Wallet criada em arquivo (sem keyring): segue o mesmo fluxo de "criada",
  // com o gate de backup.
  function handleCreatedInFile(addr: string) {
    setError(null);
    setKeyringDown(false);
    setAddress(addr);
    setPhase("created");
  }

  async function handleBackupConfirmed() {
    setPhase("connecting");
    try {
      await connectAsync({ connector: localWallet });
    } catch (e) {
      setError(describeSystemError(String(e)));
      setPhase("created");
    }
  }

  async function handleConnect() {
    setError(null);
    setConnectingExisting(true);
    try {
      await connectAsync({ connector: localWallet });
    } catch (e) {
      setError(describeSystemError(String(e)));
    } finally {
      setConnectingExisting(false);
    }
  }

  return (
    <div className="local-wallet-connect">
      <button className="back-btn" onClick={onBack} disabled={phase === "invalid"}>
        ← {t("connectLocalWallet.back")}
      </button>

      {phase === "checking" && <p className="muted">{t("connectLocalWallet.checkingExisting")}</p>}

      {phase === "existing" && address && (
        <>
          <h2 className="local-wallet-connect-title">{t("connectLocalWallet.existing.title")}</h2>
          <div className="card">
            <p className="muted" style={{ marginTop: 0 }}>{t("connectLocalWallet.created.addressLabel")}</p>
            <code>{address}</code>
          </div>
          {error && <div className="local-wallet-error-box">{error}</div>}
          <button onClick={handleConnect} disabled={connectingExisting}>
            {connectingExisting
              ? t("connectLocalWallet.connecting")
              : t("connectLocalWallet.existing.connectButton")}
          </button>
        </>
      )}

      {phase === "invalid" && (
        <>
          <h2 className="local-wallet-connect-title">{t("connectLocalWallet.invalid.title")}</h2>
          <div className="local-wallet-error-box">{t("connectLocalWallet.invalid.body")}</div>
          {/* Só o import: o export copiaria a chave inválida (P123 8). Depois de importar, lê
              a wallet de novo: o endereço saindo leva à tela "existing". */}
          <VaultBackup importOnly onImported={() => void readLocalWallet()} />
        </>
      )}

      {phase === "intro" && (
        <>
          <h2 className="local-wallet-connect-title">{t("connectLocalWallet.intro.title")}</h2>
          <div className="local-wallet-error-box">{t("connectLocalWallet.intro.warning")}</div>
          {error && <div className="local-wallet-error-box">{error}</div>}
          <button onClick={handleCreate} disabled={creating}>
            {t("connectLocalWallet.intro.createButton")}
          </button>
          {keyringDown && (
            <CreateKeyInFile
              command="local_wallet_create_in_file"
              onCreated={handleCreatedInFile}
              texts={{
                button: t("connectLocalWallet.createInFile.button"),
                title: t("connectLocalWallet.createInFile.title"),
                body: t("connectLocalWallet.createInFile.body"),
                ack: t("connectLocalWallet.createInFile.ack"),
                cancel: t("connectLocalWallet.createInFile.cancel"),
                confirm: t("connectLocalWallet.createInFile.confirm"),
                creating: t("connectLocalWallet.createInFile.creating"),
                error: (error) => t("connectLocalWallet.createInFile.error", { error }),
              }}
            />
          )}
        </>
      )}

      {(phase === "created" || phase === "connecting") && address && (
        <>
          <h2 className="local-wallet-connect-title">{t("connectLocalWallet.created.title")}</h2>
          <div className="card">
            <p className="muted" style={{ marginTop: 0 }}>{t("connectLocalWallet.created.addressLabel")}</p>
            <code>{address}</code>
            <p className="muted">{t("connectLocalWallet.created.fundingHint")}</p>
          </div>

          {error && <div className="local-wallet-error-box">{error}</div>}

          {phase === "connecting" ? (
            <p className="muted">{t("connectLocalWallet.connecting")}</p>
          ) : (
            <LocalWalletBackupGate onConfirmed={handleBackupConfirmed} inline />
          )}
        </>
      )}
    </div>
  );
}
