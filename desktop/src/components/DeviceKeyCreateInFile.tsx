import { useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { describeSystemError } from "../utils/systemErrors";

// Saída para quem não tem keyring (P117, item 7). O backend
// (`device_key_create_in_file`, Rust) só age se o keyring não respondeu e NÃO
// existe nenhum `device.key`; aqui só se pede a confirmação, porque a chave
// vai para um arquivo em texto plano e tem outro endereço que a pessoa já
// podia ter guardado no keyring que só estava bloqueado.
export function DeviceKeyCreateInFile({ onCreated }: { onCreated: (address: string) => void }) {
  const { t } = useTranslation();
  const [confirming, setConfirming] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleConfirm() {
    if (busy || !acknowledged) return;
    setBusy(true);
    setError(null);
    try {
      const address = await invoke<string>("device_key_create_in_file");
      onCreated(address);
    } catch (e) {
      // Texto cru do backend: `describeSystemError` traduziria qualquer recusa
      // que cite "keyring" como "o keyring não está disponível", o contrário
      // da recusa "o keyring respondeu" deste comando.
      setError(describeSystemError(String(e)));
      setBusy(false);
    }
  }

  // A confirmação não sobrevive ao cancelar: reabrir exige marcar de novo.
  function handleCancel() {
    setConfirming(false);
    setAcknowledged(false);
    setError(null);
  }

  if (!confirming) {
    return (
      <div className="actions-row">
        <button onClick={() => setConfirming(true)}>{t("desktopDevice.createButton")}</button>
      </div>
    );
  }

  return (
    <div className="card" role="group" aria-label={t("desktopDevice.createTitle")}>
      <h4 style={{ marginTop: 0 }}>{t("desktopDevice.createTitle")}</h4>
      <p>{t("desktopDevice.createBody")}</p>
      <label style={{ display: "block", margin: "0.75rem 0" }}>
        <input
          type="checkbox"
          checked={acknowledged}
          onChange={(e) => setAcknowledged(e.target.checked)}
          disabled={busy}
        />{" "}
        {t("desktopDevice.createAck")}
      </label>
      {error && <p className="error-text">{t("desktopDevice.createError", { error })}</p>}
      <div className="actions-row">
        <button onClick={handleCancel} disabled={busy}>
          {t("desktopDevice.createCancel")}
        </button>
        <button onClick={handleConfirm} disabled={busy || !acknowledged}>
          {busy ? t("desktopDevice.creating") : t("desktopDevice.createConfirm")}
        </button>
      </div>
    </div>
  );
}
