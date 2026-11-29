import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { invoke } from "@tauri-apps/api/core";
import { useReadContract } from "wagmi";
import { DEVICE_REGISTRY_ADDRESS, DEVICE_REGISTRY_ABI } from "../config/contracts";

type Step = "pimlico" | "device" | "arweave";

// Foco que volta em menos que isso depois do FIM da última leitura é
// ignorado (e qualquer foco é ignorado enquanto uma leitura está em andamento).
// A leitura do device mexe no keyring do SO: com o Secret Service bloqueado, o
// diálogo de desbloqueio rouba o foco da janela e o devolve ao fechar (pode
// levar bem mais que 30 s), o que, sem isso, viraria um laço de diálogos.
const FOCUS_REFRESH_MIN_MS = 30_000;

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
// Quando relê:
// - ao montar (o DashboardScreen remonta o card ao trocar ETH/Arweave);
// - quando `refreshToken` muda (ação explícita da pessoa, ex.: fechou as
//   Configurações), sem limite de intervalo;
// - quando a janela volta ao foco, no máximo a cada FOCUS_REFRESH_MIN_MS
//   contados do fim da última leitura, e nunca com uma leitura em andamento.
// Cada rodada são 3 `invoke` e, havendo endereço de device, 1 `refetch` do
// `isDeviceActive`.
//
// Decisão consciente: uma leitura que falha numa rodada apaga o valor da
// rodada anterior (o passo volta a "desconhecido") até a próxima rodada, em
// vez de manter o último valor conhecido. Evita afirmar "feito" ou "pendente"
// com base num dado que já não conseguimos confirmar.
export function SetupChecklist({ refreshToken }: { refreshToken?: number }) {
  const { t } = useTranslation();
  const [reads, setReads] = useState<Reads | null>(null);
  const mounted = useRef(true);
  // Cada rodada recebe um número; só a mais recente vale (uma leitura antiga
  // e lenta não pode sobrescrever a nova).
  const latest = useRef(0);
  // Carimbo do início E do fim da última leitura (o intervalo do foco conta
  // do fim) e quantas leituras estão em andamento (`refreshToken` pode
  // sobrepor uma; por isso um contador, não um booleano).
  const lastReadAt = useRef(0);
  const inFlight = useRef(0);

  const load = useCallback(async () => {
    lastReadAt.current = Date.now();
    inFlight.current += 1;
    const current = ++latest.current;
    try {
      const [bundler, deviceKey, arweave] = await Promise.allSettled([
        invoke<{ api_key: string; network: string } | null>("get_bundler_config"),
        invoke<string | null>("device_key_address"),
        invoke<boolean>("arweave_wallet_exists"),
      ]);
      if (!mounted.current || current !== latest.current) return;
      setReads({
        bundlerConfigured:
          bundler.status === "fulfilled" ? bundlerConfiguredFrom(bundler.value) : undefined,
        deviceAddress:
          deviceKey.status === "fulfilled" ? deviceAddressFrom(deviceKey.value) : undefined,
        arweaveExists: arweave.status === "fulfilled" ? arweave.value : undefined,
      });
    } finally {
      inFlight.current -= 1;
      lastReadAt.current = Date.now();
    }
  }, []);

  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
    };
  }, [load]);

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

  // Foco da janela: relê, no máximo uma vez por intervalo e nunca com uma
  // leitura em andamento. O `refetch` só existe com endereço: sem ele a query
  // está desabilitada e refazê-la leria `isDeviceActive(undefined)`.
  useEffect(() => {
    const onFocus = () => {
      if (inFlight.current > 0) return;
      if (Date.now() - lastReadAt.current <= FOCUS_REFRESH_MIN_MS) return;
      void load();
      if (deviceAddress) void refetch();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [load, deviceAddress, refetch]);

  // `refreshToken` mudou: ação explícita, não passa pelo intervalo. No
  // primeiro render o valor guardado é o próprio, então não relê (o mount já
  // leu).
  const lastToken = useRef(refreshToken);
  useEffect(() => {
    if (lastToken.current === refreshToken) return;
    lastToken.current = refreshToken;
    void load();
    if (deviceAddress) void refetch();
  }, [refreshToken, load, deviceAddress, refetch]);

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
