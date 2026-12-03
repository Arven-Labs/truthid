import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Settings } from "../Settings";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

// MigrateWallet puxa ConnectWallet -> ConnectLedger/ConnectTrezor, que
// chamam `createConnector` real de wagmi no topo do módulo — mesmo motivo
// do stub em MigrateWallet.test.tsx/SmartAccountDashboard.test.tsx.
vi.mock("../MigrateWallet", () => ({
  MigrateWallet: () => <div data-testid="migrate-wallet-stub" />,
}));

import { invoke } from "@tauri-apps/api/core";

function setupInvoke(isEnabled: boolean) {
  vi.mocked(invoke).mockImplementation((cmd: string) => {
    if (cmd === "app_lock_is_enabled") return Promise.resolve(isEnabled);
    return Promise.resolve(undefined);
  });
}

// Prefixo de `KEYRING_UNAVAILABLE_ERROR` (config.rs); o texto real continua depois.
const KEYRING_DOWN =
  "keyring unavailable and no fallback file found: the OS keyring did not respond. Unlock it and try again";

// Texto de `APP_LOCK_CONFLICT_ERROR` (app_lock.rs:25-30), copiado do literal
// (a continuacao de linha `\` do Rust remove a indentacao; `\"` vira `"`).
const APP_LOCK_CONFLICT =
  'the app lock is stored in two places that disagree (the secure store and the fallback file hold different values), so it cannot tell which password is current. Close and reopen the app and use "Forgot your password?" to remove the app lock, then turn it on again';

// Respostas sucessivas de `app_lock_is_enabled`: boolean resolve, string rejeita;
// a última repete. Os outros comandos resolvem `undefined`.
function setupIsEnabled(results: Array<boolean | string>) {
  let call = 0;
  vi.mocked(invoke).mockImplementation((cmd: string) => {
    if (cmd !== "app_lock_is_enabled") return Promise.resolve(undefined);
    const result = results[Math.min(call++, results.length - 1)];
    return typeof result === "string" ? Promise.reject(result) : Promise.resolve(result);
  });
}

function isEnabledCalls() {
  return vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "app_lock_is_enabled").length;
}

describe("Settings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders the language and wallet sections", async () => {
    setupInvoke(false);
    render(<Settings onClose={vi.fn()} />);

    expect(screen.getByRole("combobox", { name: "Language" })).toBeInTheDocument();
    expect(await screen.findByTestId("migrate-wallet-stub")).toBeInTheDocument();
  });

  it("shows an Enable button when the app lock is off", async () => {
    setupInvoke(false);
    render(<Settings onClose={vi.fn()} />);

    expect(await screen.findByRole("button", { name: "Enable app lock" })).toBeInTheDocument();
  });

  it("shows a Disable button when the app lock is already on", async () => {
    setupInvoke(true);
    render(<Settings onClose={vi.fn()} />);

    expect(await screen.findByRole("button", { name: "Disable app lock" })).toBeInTheDocument();
  });

  it("keeps Enable disabled until password and confirmation match", async () => {
    setupInvoke(false);
    render(<Settings onClose={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Enable app lock" }));

    await userEvent.type(screen.getByLabelText("New password"), "secret123");
    expect(screen.getByRole("button", { name: "Enable" })).toBeDisabled();

    await userEvent.type(screen.getByLabelText("Confirm password"), "secret123");
    expect(screen.getByRole("button", { name: "Enable" })).toBeEnabled();
  });

  it("calls app_lock_enable with the typed password", async () => {
    setupInvoke(false);
    render(<Settings onClose={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Enable app lock" }));
    await userEvent.type(screen.getByLabelText("New password"), "secret123");
    await userEvent.type(screen.getByLabelText("Confirm password"), "secret123");
    await userEvent.click(screen.getByRole("button", { name: "Enable" }));

    expect(invoke).toHaveBeenCalledWith("app_lock_enable", { password: "secret123" });
  });

  it("calls app_lock_disable with the current password", async () => {
    setupInvoke(true);
    render(<Settings onClose={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Disable app lock" }));
    await userEvent.type(screen.getByLabelText("Current password"), "secret123");
    await userEvent.click(screen.getByRole("button", { name: "Disable" }));

    expect(invoke).toHaveBeenCalledWith("app_lock_disable", { password: "secret123" });
  });

  it("shows the backend error when disabling with the wrong password", async () => {
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === "app_lock_is_enabled") return Promise.resolve(true);
      if (cmd === "app_lock_disable") return Promise.reject(new Error("senha incorreta"));
      return Promise.resolve(undefined);
    });
    render(<Settings onClose={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Disable app lock" }));
    await userEvent.type(screen.getByLabelText("Current password"), "wrong");
    await userEvent.click(screen.getByRole("button", { name: "Disable" }));

    expect(await screen.findByText(/senha incorreta/)).toBeInTheDocument();
  });

  it("mostra o motivo quando a checagem de atualização falha e deixa checar de novo", async () => {
    setupInvoke(false);
    const checkNow = vi.fn().mockResolvedValue(undefined);
    render(
      <Settings
        onClose={vi.fn()}
        updater={{ checkState: "failed", checkError: "Error: network down", updateVersion: null, checkNow }}
      />,
    );

    expect(await screen.findByText(/Couldn't check for updates: Error: network down/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Download manually" })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Check for updates" }));
    expect(checkNow).toHaveBeenCalled();
  });

  it("sem updater a seção de atualizações não aparece", async () => {
    setupInvoke(false);
    render(<Settings onClose={vi.fn()} />);
    await screen.findByRole("button", { name: "Enable app lock" });
    expect(screen.queryByText("Updates")).not.toBeInTheDocument();
  });

  // ── Não consegui conferir o bloqueio (P117, AL1) ────────────────────────

  it("when app_lock_is_enabled fails it says it could not check, with no Enable or Disable", async () => {
    setupIsEnabled([KEYRING_DOWN]);
    render(<Settings onClose={vi.fn()} />);

    expect(await screen.findByText(/Couldn't check the app lock/)).toBeInTheDocument();
    expect(screen.getByText(/The system keyring is not available/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Enable app lock" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Disable app lock" })).not.toBeInTheDocument();
    expect(screen.queryByText("Loading...")).not.toBeInTheDocument();
  });

  it("translates any other read failure too (permission denied)", async () => {
    setupIsEnabled(["Permission denied (os error 13)"]);
    render(<Settings onClose={vi.fn()} />);

    expect(await screen.findByText(/Couldn't check the app lock/)).toBeInTheDocument();
    // Fragmento só da tradução: o texto cru ("Permission denied (os error 13)")
    // também casaria com /permission denied/.
    expect(screen.getByText(/permission to access a file in ~\/\.truthid/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Enable app lock" })).not.toBeInTheDocument();
  });

  // AL15: keyring e arquivo guardam blobs diferentes. O texto cru do Rust nao
  // diz onde esta o reset (ele mora no gate, ao reabrir o app): a tela traz o
  // texto proprio, traduzido, no lugar dele.
  it("when the lock is in conflict it shows its own text instead of the raw Rust error, with no Enable or Disable", async () => {
    setupIsEnabled([APP_LOCK_CONFLICT]);
    render(<Settings onClose={vi.fn()} />);

    expect(await screen.findByText(/The app lock is in conflict/)).toBeInTheDocument();
    expect(screen.getByText(/on the lock screen/)).toBeInTheDocument();
    // Fragmentos so do texto cru do Rust.
    expect(screen.queryByText(/cannot tell which password is current/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Close and reopen the app/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Couldn't check the app lock/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Enable app lock" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Disable app lock" })).not.toBeInTheDocument();
    expect(screen.queryByText("Loading...")).not.toBeInTheDocument();
  });

  it("the conflict text does not show for the other read failures, which keep their own message", async () => {
    setupIsEnabled([KEYRING_DOWN]);
    render(<Settings onClose={vi.fn()} />);

    expect(await screen.findByText(/Couldn't check the app lock/)).toBeInTheDocument();
    expect(screen.queryByText(/The app lock is in conflict/)).not.toBeInTheDocument();
  });

  it("with the conflict, Try again reads the lock again and shows Enable when it turns out to be off", async () => {
    setupIsEnabled([APP_LOCK_CONFLICT, false]);
    render(<Settings onClose={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Try again" }));

    expect(await screen.findByRole("button", { name: "Enable app lock" })).toBeInTheDocument();
    expect(screen.queryByText(/The app lock is in conflict/)).not.toBeInTheDocument();
    expect(isEnabledCalls()).toBe(2);
  });

  it("Try again reads the lock again and shows Enable when it turns out to be off", async () => {
    setupIsEnabled([KEYRING_DOWN, false]);
    render(<Settings onClose={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Try again" }));

    expect(await screen.findByRole("button", { name: "Enable app lock" })).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't check the app lock/)).not.toBeInTheDocument();
  });

  it("Try again shows Disable when the lock turns out to be on", async () => {
    setupIsEnabled([KEYRING_DOWN, true]);
    render(<Settings onClose={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Try again" }));

    expect(await screen.findByRole("button", { name: "Disable app lock" })).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't check the app lock/)).not.toBeInTheDocument();
  });

  it("Try again keeps the warning when the keyring is still down", async () => {
    setupIsEnabled([KEYRING_DOWN]);
    render(<Settings onClose={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Try again" }));

    expect(await screen.findByText(/Couldn't check the app lock/)).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "Try again" })).toBeEnabled();
    expect(isEnabledCalls()).toBe(2);
  });

  it("Try again shows Loading... and drops the warning while it rechecks", async () => {
    let release: (enabled: boolean) => void = () => {};
    let call = 0;
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd !== "app_lock_is_enabled") return Promise.resolve(undefined);
      if (call++ === 0) return Promise.reject(KEYRING_DOWN);
      return new Promise<boolean>((resolve) => {
        release = resolve;
      });
    });
    render(<Settings onClose={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Try again" }));

    expect(screen.getByText("Loading...")).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't check the app lock/)).not.toBeInTheDocument();

    await act(async () => {
      release(false);
    });
    expect(await screen.findByRole("button", { name: "Enable app lock" })).toBeInTheDocument();
  });

  it("keeps an error that is not a system one as it came (enabling twice)", async () => {
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === "app_lock_is_enabled") return Promise.resolve(false);
      if (cmd === "app_lock_enable") return Promise.reject("bloqueio do app já está habilitado");
      return Promise.resolve(undefined);
    });
    render(<Settings onClose={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Enable app lock" }));
    await userEvent.type(screen.getByLabelText("New password"), "secret123");
    await userEvent.type(screen.getByLabelText("Confirm password"), "secret123");
    await userEvent.click(screen.getByRole("button", { name: "Enable" }));

    expect(await screen.findByText("bloqueio do app já está habilitado")).toBeInTheDocument();
  });

  it("after enabling the lock it offers Disable", async () => {
    setupInvoke(false);
    render(<Settings onClose={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Enable app lock" }));
    await userEvent.type(screen.getByLabelText("New password"), "secret123");
    await userEvent.type(screen.getByLabelText("Confirm password"), "secret123");
    await userEvent.click(screen.getByRole("button", { name: "Enable" }));

    expect(await screen.findByRole("button", { name: "Disable app lock" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Enable app lock" })).not.toBeInTheDocument();
  });

  it("after disabling the lock it offers Enable", async () => {
    setupInvoke(true);
    render(<Settings onClose={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Disable app lock" }));
    await userEvent.type(screen.getByLabelText("Current password"), "secret123");
    await userEvent.click(screen.getByRole("button", { name: "Disable" }));

    expect(await screen.findByRole("button", { name: "Enable app lock" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Disable app lock" })).not.toBeInTheDocument();
  });

  it("shows the translated keyring message when enabling is refused", async () => {
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === "app_lock_is_enabled") return Promise.resolve(false);
      if (cmd === "app_lock_enable") return Promise.reject(KEYRING_DOWN);
      return Promise.resolve(undefined);
    });
    render(<Settings onClose={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Enable app lock" }));
    await userEvent.type(screen.getByLabelText("New password"), "secret123");
    await userEvent.type(screen.getByLabelText("Confirm password"), "secret123");
    await userEvent.click(screen.getByRole("button", { name: "Enable" }));

    expect(await screen.findByText(/The system keyring is not available/)).toBeInTheDocument();
  });

  it("shows the translated keyring message when disabling is refused", async () => {
    vi.mocked(invoke).mockImplementation((cmd: string) => {
      if (cmd === "app_lock_is_enabled") return Promise.resolve(true);
      if (cmd === "app_lock_disable") return Promise.reject(KEYRING_DOWN);
      return Promise.resolve(undefined);
    });
    render(<Settings onClose={vi.fn()} />);
    await userEvent.click(await screen.findByRole("button", { name: "Disable app lock" }));
    await userEvent.type(screen.getByLabelText("Current password"), "secret123");
    await userEvent.click(screen.getByRole("button", { name: "Disable" }));

    expect(await screen.findByText(/The system keyring is not available/)).toBeInTheDocument();
  });
});
