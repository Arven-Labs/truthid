import { useTranslation } from "react-i18next";

// Confirmação do restore sem número e CVV (P168): o backend recusou porque há
// cartão no backup que não decifra com a chave do cofre deste device. Só aqui se
// pede o aceite; quem esvazia os campos é o backend.
export function RestoreCardsConfirm({
  onConfirm,
  onCancel,
  busy = false,
}: {
  onConfirm: () => void;
  onCancel: () => void;
  busy?: boolean;
}) {
  const { t } = useTranslation();

  return (
    <div className="card" role="group" aria-label={t("vaultBackup.restoreBlankCards.title")}>
      <h4 style={{ marginTop: 0 }}>{t("vaultBackup.restoreBlankCards.title")}</h4>
      <p>{t("vaultBackup.restoreBlankCards.body")}</p>
      <div className="actions-row">
        <button onClick={onCancel} disabled={busy}>
          {t("vaultBackup.restoreBlankCards.cancel")}
        </button>
        <button onClick={onConfirm} disabled={busy}>
          {busy
            ? t("vaultBackup.restoreBlankCards.restoring")
            : t("vaultBackup.restoreBlankCards.confirm")}
        </button>
      </div>
    </div>
  );
}
