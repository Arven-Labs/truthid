import { useState } from "react";
import { useTranslation } from "react-i18next";

// Confirmação do export de backup parcial (P117): o keyring não respondeu e o
// backup não terá as wallets que só estão nele. A pessoa precisa marcar o
// "entendo" antes de poder exportar. Cancelar desmonta o componente (o pai o
// mostra só enquanto a confirmação está pendente), então reabrir exige marcar de
// novo.
export function PartialBackupConfirm({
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
    <div className="card" role="group" aria-label={t("vaultBackup.partial.title")}>
      <h4 style={{ marginTop: 0 }}>{t("vaultBackup.partial.title")}</h4>
      <p>{t("vaultBackup.partial.body")}</p>
      <label style={{ display: "block", margin: "0.75rem 0" }}>
        <input
          type="checkbox"
          checked={acknowledged}
          onChange={(e) => setAcknowledged(e.target.checked)}
          disabled={busy}
        />{" "}
        {t("vaultBackup.partial.ack")}
      </label>
      <div className="actions-row">
        <button onClick={onCancel} disabled={busy}>
          {t("vaultBackup.partial.cancel")}
        </button>
        <button onClick={onConfirm} disabled={busy || !acknowledged}>
          {busy ? t("vaultBackup.partial.exporting") : t("vaultBackup.partial.confirm")}
        </button>
      </div>
    </div>
  );
}
