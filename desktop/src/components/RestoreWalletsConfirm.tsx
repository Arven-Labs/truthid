import { useState } from "react";
import { useTranslation } from "react-i18next";

// Confirmação do restore das wallets em arquivo (P117, item 7): o keyring não
// respondeu e o backup traz wallets que, sem ele, só podem ir para arquivos em
// texto plano. A pessoa precisa marcar o "entendo" antes de poder restaurar.
// Cancelar desmonta o componente (o pai o mostra só enquanto a confirmação está
// pendente), então reabrir exige marcar de novo. O backend só grava em arquivo
// a wallet cujo keyring não respondeu e que ainda não tem arquivo; aqui só se
// pede a confirmação.
export function RestoreWalletsConfirm({
  onConfirm,
  onCancel,
  busy = false,
}: {
  onConfirm: () => void;
  onCancel: () => void;
  busy?: boolean;
}) {
  const { t } = useTranslation();
  const [acknowledged, setAcknowledged] = useState(false);

  return (
    <div className="card" role="group" aria-label={t("vaultBackup.restoreInFile.title")}>
      <h4 style={{ marginTop: 0 }}>{t("vaultBackup.restoreInFile.title")}</h4>
      <p>{t("vaultBackup.restoreInFile.body")}</p>
      <label style={{ display: "block", margin: "0.75rem 0" }}>
        <input
          type="checkbox"
          checked={acknowledged}
          onChange={(e) => setAcknowledged(e.target.checked)}
          disabled={busy}
        />{" "}
        {t("vaultBackup.restoreInFile.ack")}
      </label>
      <div className="actions-row">
        <button onClick={onCancel} disabled={busy}>
          {t("vaultBackup.restoreInFile.cancel")}
        </button>
        <button onClick={onConfirm} disabled={busy || !acknowledged}>
          {busy ? t("vaultBackup.restoreInFile.restoring") : t("vaultBackup.restoreInFile.confirm")}
        </button>
      </div>
    </div>
  );
}
