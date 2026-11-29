import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { useReadContract } from "wagmi";
import { DEVICE_REGISTRY_ADDRESS, DEVICE_REGISTRY_ABI } from "../config/contracts";

type Step = "pimlico" | "device" | "arweave";

// `undefined` = leitura que falhou (ou resposta fora do formato): o passo fica
// "desconhecido" (nem pendente, nem feito). Dizer "falta Pimlico" quando só a
// leitura falhou levaria a pessoa a reconfigurar o que já está certo.
interface Reads {
  // Só o booleano: a chave de API nunca entra no estado do componente.
  bundlerConfigured?: boolean;
  // `null` = nenhuma chave de device encontrada (pendente); string = endereço.
  deviceAddress?: string | null;
  arweaveExists?: boolean;
}

function bundlerConfiguredFrom(config: unknown): boolean | undefined {
  const apiKey = (config as { api_key?: unknown } | null | undefined)?.api_key;
  return typeof apiKey === "string" ? apiKey.trim() !== "" : undefined;
}

function deviceAddressFrom(address: unknown): string | null | undefined {
  if (address === null) return null;
  return typeof address === "string" ? address : undefined;
}

// Card "Primeiros passos" (P102, item 7): lista o que ainda falta configurar e
// onde resolver, e some quando nada está pendente. Não gera nem grava nada
// por conta própria, mas "só lê" seria impreciso: `device_key_address` não
// gera chave, porém herda de `get_keyring_or_file` a migração
// arquivo→keyring (e cria `~/.truthid` se faltar), a mesma de qualquer outra
// leitura da chave. Não navega: o card só diz onde ir.
//
// Relê tudo quando a janela volta ao foco: a pessoa sai para configurar o
// que o card pediu e, ao voltar, o card já reflete.
export function SetupChecklist() {
  const { t } = useTranslation();
  const [reads, setReads] = useState<Reads | null>(null);

  useEffect(() => {
    let cancelled = false;
    // Cada leitura recebe um número; só a mais recente vale (uma leitura
    // antiga e lenta não pode sobrescrever a nova).
    let latest = 0;

    async function load() {
      const current = ++latest;
      const [bundler, deviceKey, arweave] = await Promise.allSettled([
        invoke<{ api_key: string; network: string } | null>("get_bundler_config"),
        invoke<string | null>("device_key_address"),
        invoke<boolean>("arweave_wallet_exists"),
      ]);
      if (cancelled || current !== latest) return;
      setReads({
        bundlerConfigured:
          bundler.status === "fulfilled" ? bundlerConfiguredFrom(bundler.value) : undefined,
        deviceAddress:
          deviceKey.status === "fulfilled" ? deviceAddressFrom(deviceKey.value) : undefined,
        arweaveExists: arweave.status === "fulfilled" ? arweave.value : undefined,
      });
    }

    void load();
    const onFocus = () => void load();
    window.addEventListener("focus", onFocus);
    return () => {
      cancelled = true;
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  const deviceAddress = reads?.deviceAddress;

  // Mesma leitura on-chain de DesktopDevice. Só vale `=== false`: erro ou
  // resposta ainda não chegada deixam `data` indefinido (desconhecido).
  const { data: isDeviceActive, refetch } = useReadContract({
    address: DEVICE_REGISTRY_ADDRESS,
    abi: DEVICE_REGISTRY_ABI,
    functionName: "isDeviceActive",
    args: [deviceAddress as `0x${string}`],
    query: { enabled: !!deviceAddress },
  });

  // Ao voltar o foco, refaz também a leitura on-chain (só com endereço: sem
  // ele a query está desabilitada e não há o que refazer).
  useEffect(() => {
    if (!deviceAddress) return;
    const onFocus = () => void refetch();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [deviceAddress, refetch]);

  // Enquanto as leituras locais não terminam, não mostra nada (evita o card
  // piscar com passos que ainda serão confirmados como feitos).
  if (!reads) return null;

  const pending: Step[] = [];
  if (reads.bundlerConfigured === false) pending.push("pimlico");
  if (
    reads.deviceAddress === null ||
    (typeof reads.deviceAddress === "string" && isDeviceActive === false)
  ) {
    pending.push("device");
  }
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
