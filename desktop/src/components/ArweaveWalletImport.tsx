import { useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { readFile } from "@tauri-apps/plugin-fs";

// Mesmo teto do backend (`MAX_IMPORT_JWK_BYTES`, `arweave/mod.rs`).
const MAX_WALLET_FILE_BYTES = 64 * 1024;

// Marcador das recusas do backend que dizem "a wallet atual não é a que esta tela
// mostrou" (`IMPORT_REFUSED_WALLET_EXISTS`, `_SIGNS` e
// `GENERATE_REFUSED_WALLET_EXISTS`, presos por um teste Rust): a tela estava
// velha, então descarta a chave, recarrega e AVISA, em vez de deixar o painel
// aberto repetindo o mesmo erro. O dashboard o usa também para o "Gerar".
export const WALLET_CHANGED_MARKER = "[wallet-changed]";

// Importar (ou trocar) a wallet Arweave a partir de um arquivo .json. O pai só
// o mostra quando não há wallet ou quando a atual não assina; a regra de
// verdade ("nunca sobrescrever wallet que assina") é do backend
// (`arweave_import_wallet`), não deste botão. `replacing` vai ao backend como
// `replace`: "Importar" não troca uma wallet que apareceu depois de a tela
// abrir. A chave privada passa pelo arquivo e por este estado, nunca por um
// campo de texto, e é descartada ao cancelar ou concluir. O endereço da wallet nova vem do backend ANTES de
// gravar: na troca, a chave antiga some sem cópia.
//
// `backupPath` (só com `replacing`) é o caso da wallet que existe e não pôde ser
// lida: o backend (`arweave_wallet_unreadable_backup`) guarda o arquivo antigo
// nesse caminho antes de gravar a nova, então o texto diz isso, com o caminho
// que ele deu, em vez de "a chave será apagada".
export function ArweaveWalletImport({
  replacing,
  backupPath,
  oldAddress,
  onDone,
}: {
  replacing: boolean;
  backupPath?: string;
  // Endereço da wallet ilegível, quando o backend ainda o calcula: diz qual wallet
  // vai para o `.bak`. Só com `backupPath`.
  oldAddress?: string;
  // `walletChanged` = o backend recusou porque a wallet atual não é a que a tela
  // mostrou; o arquivo NÃO foi importado.
  onDone: (walletChanged?: boolean) => void;
}) {
  const { t } = useTranslation();
  const [jwk, setJwk] = useState<string | null>(null);
  const [newAddress, setNewAddress] = useState<string | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const failed = (e: unknown) =>
    setError(t("arweaveDashboard.arweaveWallet.import.error", { error: String(e) }));

  function reset() {
    setJwk(null);
    setNewAddress(null);
    setAcknowledged(false);
    setError(null);
  }

  async function handlePick() {
    setError(null);
    try {
      const path = await open({
        multiple: false,
        filters: [{ name: "Arweave wallet", extensions: ["json"] }],
      });
      if (!path || Array.isArray(path)) return;
      const bytes = await readFile(path);
      // O teto de verdade é do backend; aqui só evita mandar um arquivo enorme
      // (escolhido por engano) pelo IPC.
      if (bytes.byteLength > MAX_WALLET_FILE_BYTES) {
        failed(t("arweaveDashboard.arweaveWallet.import.tooLarge"));
        return;
      }
      const text = new TextDecoder().decode(bytes);
      const address = await invoke<string>("arweave_wallet_import_preview", { jwkJson: text });
      setJwk(text);
      setNewAddress(address);
      setAcknowledged(false);
    } catch (e) {
      failed(e);
    }
  }

  async function handleConfirm() {
    if (jwk === null) return;
    setBusy(true);
    setError(null);
    try {
      // `replace` leva ao backend o fluxo que a tela mostrou: sem ele, uma wallet
      // que apareceu depois de a tela abrir (keyring que estava bloqueado) não é
      // trocada sem o aviso e a ciência.
      await invoke<string>("arweave_import_wallet", { jwkJson: jwk, replace: replacing });
      reset();
      onDone();
    } catch (e) {
      if (String(e).includes(WALLET_CHANGED_MARKER)) {
        // Descarta a chave escolhida e relê a wallet: a tela passa a mostrar o
        // fluxo certo (com o aviso e a ciência, se a atual não assina), e o pai
        // diz que o arquivo NÃO foi importado.
        reset();
        onDone(true);
      } else {
        failed(e);
      }
    } finally {
      setBusy(false);
    }
  }

  const prefix = "arweaveDashboard.arweaveWallet.import";
  const unreadable = replacing && backupPath !== undefined;

  return (
    <div style={{ marginTop: "0.75rem" }}>
      {error && <p className="error-text">{error}</p>}
      {jwk === null ? (
        <button onClick={handlePick}>
          {replacing && !unreadable ? t(`${prefix}.replaceButton`) : t(`${prefix}.button`)}
        </button>
      ) : (
        <div className="card" role="group" aria-label={t(`${prefix}.title`)}>
          <h4 style={{ marginTop: 0 }}>{t(`${prefix}.title`)}</h4>
          {replacing && (
            <p>
              {unreadable
                ? t(`${prefix}.unreadableBody`, { path: backupPath })
                : t(`${prefix}.replaceBody`)}
            </p>
          )}
          {unreadable && oldAddress !== undefined && (
            <>
              <p style={{ marginBottom: "0.25rem" }}>{t(`${prefix}.oldAddress`)}</p>
              <code className="donate-address" style={{ textAlign: "left", display: "block" }}>
                {oldAddress}
              </code>
            </>
          )}
          <p style={{ marginBottom: "0.25rem" }}>{t(`${prefix}.newAddress`)}</p>
          <code className="donate-address" style={{ textAlign: "left", display: "block" }}>
            {newAddress}
          </code>
          {replacing && (
            <label style={{ display: "block", margin: "0.75rem 0" }}>
              <input
                type="checkbox"
                checked={acknowledged}
                onChange={(e) => setAcknowledged(e.target.checked)}
                disabled={busy}
              />{" "}
              {unreadable ? t(`${prefix}.unreadableAck`) : t(`${prefix}.ack`)}
            </label>
          )}
          <div className="actions-row">
            <button onClick={reset} disabled={busy}>
              {t(`${prefix}.cancel`)}
            </button>
            <button onClick={handleConfirm} disabled={busy || (replacing && !acknowledged)}>
              {busy
                ? t(`${prefix}.importing`)
                : replacing && !unreadable
                  ? t(`${prefix}.replaceConfirm`)
                  : t(`${prefix}.confirm`)}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
