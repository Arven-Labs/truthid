import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { useReadContract } from "wagmi";
import { DEVICE_REGISTRY_ADDRESS, DEVICE_REGISTRY_ABI } from "../config/contracts";

type Step = "keyring" | "pimlico" | "device" | "arweave";

// `undefined` = leitura que falhou: o passo fica "desconhecido" (nem pendente,
// nem feito). Dizer "falta Pimlico" quando só a leitura falhou levaria a pessoa
// a reconfigurar o que já está certo.
interface Reads {
  keyringFallback?: boolean;
  bundlerApiKey?: string;
  deviceAddress?: string;
  arweaveExists?: boolean;
}

// Card "Primeiros passos" (P102, item 7): lista o que ainda falta configurar e
// onde resolver, e some quando nada está pendente. Só lê estado que já existe
// (mesmos comandos de SecretStorageWarning, BundlerConfig, DesktopDevice e
// ArweaveDashboard); não escreve nada nem navega.
export function SetupChecklist() {
  const { t } = useTranslation();
  const [reads, setReads] = useState<Reads | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const [keyring, bundler, deviceKey, arweave] = await Promise.allSettled([
        invoke<boolean>("secret_storage_fallback_active"),
        invoke<{ api_key: string; network: string }>("get_bundler_config"),
        invoke<string>("get_or_create_device_key"),
        invoke<boolean>("arweave_wallet_exists"),
      ]);
      if (cancelled) return;
      setReads({
        keyringFallback: keyring.status === "fulfilled" ? keyring.value : undefined,
        bundlerApiKey:
          bundler.status === "fulfilled" ? (bundler.value?.api_key ?? "") : undefined,
        deviceAddress: deviceKey.status === "fulfilled" ? deviceKey.value : undefined,
        arweaveExists: arweave.status === "fulfilled" ? arweave.value : undefined,
      });
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // Mesma leitura on-chain de DesktopDevice. Só vale `=== false`: erro ou
  // resposta ainda não chegada deixam `data` indefinido (desconhecido).
  const { data: isDeviceActive } = useReadContract({
    address: DEVICE_REGISTRY_ADDRESS,
    abi: DEVICE_REGISTRY_ABI,
    functionName: "isDeviceActive",
    args: [reads?.deviceAddress as `0x${string}`],
    query: { enabled: !!reads?.deviceAddress },
  });

  // Enquanto as leituras locais não terminam, não mostra nada (evita o card
  // piscar com passos que ainda serão confirmados como feitos).
  if (!reads) return null;

  const pending: Step[] = [];
  if (reads.keyringFallback === true) pending.push("keyring");
  if (reads.bundlerApiKey !== undefined && reads.bundlerApiKey.trim() === "") {
    pending.push("pimlico");
  }
  if (isDeviceActive === false) pending.push("device");
  if (reads.arweaveExists === false) pending.push("arweave");

  if (pending.length === 0) return null;

  return (
    <div className="card">
      <h3 style={{ marginTop: 0 }}>{t("setupChecklist.title")}</h3>
      <p className="muted" style={{ lineHeight: "1.5" }}>{t("setupChecklist.intro")}</p>
      <ul style={{ marginBottom: 0 }}>
        {pending.map((step) => (
          <li key={step} data-testid={`setup-step-${step}`}>
            <strong>{t(`setupChecklist.steps.${step}.title`)}</strong>
            <p className="muted" style={{ lineHeight: "1.5", marginTop: "0.25rem" }}>
              {t(`setupChecklist.steps.${step}.where`)}
            </p>
          </li>
        ))}
      </ul>
    </div>
  );
}
