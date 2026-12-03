import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { AppLockGate } from "../AppLockGate";
import type { AppLockError } from "../../hooks/useAppLock";

// Texto de `APP_LOCK_CONFLICT_ERROR` (app_lock.rs:25-30), copiado do literal
// (a continuacao de linha `\` do Rust remove a indentacao; `\"` vira `"`).
const APP_LOCK_CONFLICT =
  'the app lock is stored in two places that disagree (the secure store and the fallback file hold different values), so it cannot tell which password is current. Close and reopen the app and use "Forgot your password?" to remove the app lock, then turn it on again';

describe("AppLockGate", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("keeps the unlock button disabled until a password is typed", () => {
    render(<AppLockGate onUnlock={vi.fn()} onReset={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Unlock" })).toBeDisabled();
  });

  it("calls onUnlock with the typed password", async () => {
    const mockUnlock = vi.fn().mockResolvedValue(true);
    render(<AppLockGate onUnlock={mockUnlock} onReset={vi.fn()} />);

    await userEvent.type(screen.getByLabelText("Password"), "hunter2");
    await userEvent.click(screen.getByRole("button", { name: "Unlock" }));

    expect(mockUnlock).toHaveBeenCalledWith("hunter2");
  });

  it("shows an error and clears the field when the password is wrong", async () => {
    const mockUnlock = vi.fn().mockResolvedValue(false);
    render(<AppLockGate onUnlock={mockUnlock} onReset={vi.fn()} />);

    await userEvent.type(screen.getByLabelText("Password"), "wrong");
    await userEvent.click(screen.getByRole("button", { name: "Unlock" }));

    expect(await screen.findByText("Wrong password.")).toBeInTheDocument();
    expect(screen.getByLabelText("Password")).toHaveValue("");
  });

  it("does not show an error after a correct password", async () => {
    const mockUnlock = vi.fn().mockResolvedValue(true);
    render(<AppLockGate onUnlock={mockUnlock} onReset={vi.fn()} />);

    await userEvent.type(screen.getByLabelText("Password"), "correct");
    await userEvent.click(screen.getByRole("button", { name: "Unlock" }));

    expect(screen.queryByText("Wrong password.")).not.toBeInTheDocument();
  });

  it("shows an unexpected-error message and re-enables the button when onUnlock rejects", async () => {
    const mockUnlock = vi.fn().mockRejectedValue(new Error("corrupt blob"));
    render(<AppLockGate onUnlock={mockUnlock} onReset={vi.fn()} />);

    await userEvent.type(screen.getByLabelText("Password"), "anything");
    await userEvent.click(screen.getByRole("button", { name: "Unlock" }));

    expect(await screen.findByText(/something went wrong/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Unlock" })).not.toBeDisabled();
    expect(screen.queryByText("Wrong password.")).not.toBeInTheDocument();
  });

  it("shows a forgot-password link that reveals a reset confirmation step", async () => {
    render(<AppLockGate onUnlock={vi.fn()} onReset={vi.fn()} />);

    await userEvent.click(screen.getByText("Forgot your password?"));

    expect(screen.getByText(/removes only the app-open password/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove the app lock" })).toBeInTheDocument();
  });

  it("calls onReset when the reset confirmation is confirmed", async () => {
    const mockReset = vi.fn().mockResolvedValue(undefined);
    render(<AppLockGate onUnlock={vi.fn()} onReset={mockReset} />);

    await userEvent.click(screen.getByText("Forgot your password?"));
    await userEvent.click(screen.getByRole("button", { name: "Remove the app lock" }));

    expect(mockReset).toHaveBeenCalled();
  });

  it("cancelling the reset confirmation does not call onReset", async () => {
    const mockReset = vi.fn();
    render(<AppLockGate onUnlock={vi.fn()} onReset={mockReset} />);

    await userEvent.click(screen.getByText("Forgot your password?"));
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(mockReset).not.toHaveBeenCalled();
    expect(screen.queryByText(/removes only the app-open password/i)).not.toBeInTheDocument();
  });

  // ── Keyring fora (P117, item 5) ─────────────────────────────────────────

  it("shows the password form and no retry button when there is no lock error", () => {
    render(<AppLockGate onUnlock={vi.fn()} onReset={vi.fn()} onRetry={vi.fn()} lockError={null} />);

    expect(screen.getByLabelText("Password")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    expect(screen.queryByText(/OS keyring did not respond/)).not.toBeInTheDocument();
  });

  it("with the keyring down: explains it, hides the password field and offers Try again", async () => {
    const mockRetry = vi.fn().mockResolvedValue(undefined);
    render(
      <AppLockGate
        onUnlock={vi.fn()}
        onReset={vi.fn()}
        onRetry={mockRetry}
        lockError="keyringUnavailable"
      />,
    );

    expect(screen.getByText(/OS keyring did not respond/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Something went wrong checking your password/),
    ).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(mockRetry).toHaveBeenCalledTimes(1);
  });

  it("with the keyring down: the forgot-password exit is still there and resets the lock", async () => {
    const mockReset = vi.fn().mockResolvedValue(undefined);
    render(
      <AppLockGate
        onUnlock={vi.fn()}
        onReset={mockReset}
        onRetry={vi.fn()}
        lockError="keyringUnavailable"
      />,
    );

    await userEvent.click(screen.getByText("Forgot your password?"));
    await userEvent.click(screen.getByRole("button", { name: "Remove the app lock" }));
    expect(mockReset).toHaveBeenCalledTimes(1);
  });

  // AL2: o reset pode não ter apagado a cópia do keyring. O comando devolve
  // `true` nesse caso, e a tela avisa antes de destravar.
  async function confirmReset() {
    await userEvent.click(screen.getByText("Forgot your password?"));
    await userEvent.click(screen.getByRole("button", { name: "Remove the app lock" }));
  }

  it("when the reset was not confirmed by the keyring: shows the notice and does not unlock until Continue", async () => {
    const onFinishReset = vi.fn();
    render(
      <AppLockGate
        onUnlock={vi.fn()}
        onReset={vi.fn().mockResolvedValue(true)}
        onFinishReset={onFinishReset}
      />,
    );

    await confirmReset();

    expect(await screen.findByText(/did not confirm/i)).toBeInTheDocument();
    expect(onFinishReset).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(onFinishReset).toHaveBeenCalledTimes(1);
  });

  it("the not-confirmed notice also shows when the reset starts from the keyring-down screen", async () => {
    const onFinishReset = vi.fn();
    render(
      <AppLockGate
        onUnlock={vi.fn()}
        onReset={vi.fn().mockResolvedValue(true)}
        onFinishReset={onFinishReset}
        onRetry={vi.fn()}
        lockError="keyringUnavailable"
      />,
    );

    await confirmReset();

    expect(await screen.findByText(/did not confirm/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    expect(onFinishReset).not.toHaveBeenCalled();
  });

  it("when the keyring confirmed (or had nothing to remove): no notice, no Continue", async () => {
    const onFinishReset = vi.fn();
    render(
      <AppLockGate
        onUnlock={vi.fn()}
        onReset={vi.fn().mockResolvedValue(false)}
        onFinishReset={onFinishReset}
      />,
    );

    await confirmReset();
    // O reset terminou quando a confirmação fecha e o link volta: só então a
    // ausência do aviso prova algo (antes, o teste passaria sem o reset acabar).
    expect(await screen.findByText("Forgot your password?")).toBeInTheDocument();

    expect(screen.queryByText(/did not confirm/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
    expect(onFinishReset).not.toHaveBeenCalled();
  });

  it("while the reset runs on the keyring-down screen, Try again is disabled (a concurrent check could unlock before the notice)", async () => {
    let finish: (notConfirmed: boolean) => void = () => {};
    const onReset = vi.fn().mockReturnValue(new Promise<boolean>((resolve) => {
      finish = resolve;
    }));
    render(
      <AppLockGate
        onUnlock={vi.fn()}
        onReset={onReset}
        onFinishReset={vi.fn()}
        onRetry={vi.fn()}
        lockError="keyringUnavailable"
      />,
    );

    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
    await confirmReset();
    expect(onReset).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Try again" })).toBeDisabled();

    await act(async () => finish(true));
    expect(await screen.findByText(/did not confirm/i)).toBeInTheDocument();
  });

  // AL5: enquanto o `onRetry` espera (o prompt do keyring pode demorar), o botão
  // fica desabilitado: sem 2º clique, sem 2º prompt, e a tela mostra que espera.
  it("while onRetry is pending, Try again is disabled and a second click does not call it again; it comes back after", async () => {
    let finish: () => void = () => {};
    const onRetry = vi.fn().mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    render(
      <AppLockGate onUnlock={vi.fn()} onReset={vi.fn()} onRetry={onRetry} lockError="keyringUnavailable" />,
    );

    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("button", { name: "Try again" })).toBeDisabled();

    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(1);

    await act(async () => finish());
    await waitFor(() => expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled());

    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it("with an unexpected lock error: shows that message and keeps the password form", () => {
    render(
      <AppLockGate onUnlock={vi.fn()} onReset={vi.fn()} onRetry={vi.fn()} lockError="unexpected" />,
    );

    expect(screen.getByText(/Something went wrong checking your password/)).toBeInTheDocument();
    expect(screen.getByLabelText("Password")).toBeInTheDocument();
    expect(screen.queryByText(/OS keyring did not respond/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  });

  // ── Conflito keyring x arquivo (AL15) ───────────────────────────────────
  // Os dois lugares guardam blobs diferentes: nenhuma senha resolve, entao o
  // gate nao mostra formulario, so a explicacao e a saida "Esqueceu sua senha?".

  it("with a conflict: explains it, has no password field and no unlock button, and keeps the forgot-password exit", () => {
    render(<AppLockGate onUnlock={vi.fn()} onReset={vi.fn()} onRetry={vi.fn()} lockError="conflict" />);

    expect(screen.getByText(/stored in two places that disagree/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Unlock" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Something went wrong checking your password/)).not.toBeInTheDocument();
    expect(screen.queryByText(/OS keyring did not respond/)).not.toBeInTheDocument();
    expect(screen.getByText("Forgot your password?")).toBeInTheDocument();
  });

  // O conflito pode aparecer so quando a senha e enviada (`app_lock_verify`
  // rejeita com ele): o hook troca `lockError` e o gate cai na tela sem
  // formulario, sem o texto generico "algo deu errado" ao lado.
  it("when onUnlock rejects with the conflict and the parent switches lockError: shows only the conflict text, no form, no generic error", async () => {
    function Parent() {
      const [lockError, setLockError] = useState<AppLockError | null>(null);
      return (
        <AppLockGate
          onUnlock={async () => {
            setLockError("conflict");
            throw new Error(APP_LOCK_CONFLICT);
          }}
          onReset={vi.fn()}
          lockError={lockError}
        />
      );
    }
    render(<Parent />);

    await userEvent.type(screen.getByLabelText("Password"), "hunter2");
    await userEvent.click(screen.getByRole("button", { name: "Unlock" }));

    expect(await screen.findByText(/stored in two places that disagree/)).toBeInTheDocument();
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(screen.queryByText(/Something went wrong checking your password/)).not.toBeInTheDocument();
    expect(screen.getByText("Forgot your password?")).toBeInTheDocument();
  });

  it("with a conflict: the text names the way out (Forgot your password?) and that the lock can be turned on again", () => {
    render(<AppLockGate onUnlock={vi.fn()} onReset={vi.fn()} lockError="conflict" />);

    expect(
      screen.getByText(/stored in two places that disagree.*Forgot your password\?.*turn it on again/),
    ).toBeInTheDocument();
  });

  it("with a conflict: the forgot-password exit resets the lock, and onUnlock is never called", async () => {
    const onUnlock = vi.fn();
    const onReset = vi.fn().mockResolvedValue(false);
    render(<AppLockGate onUnlock={onUnlock} onReset={onReset} lockError="conflict" />);

    await userEvent.click(screen.getByText("Forgot your password?"));
    await userEvent.click(screen.getByRole("button", { name: "Remove the app lock" }));

    expect(onReset).toHaveBeenCalledTimes(1);
    expect(onUnlock).not.toHaveBeenCalled();
  });

  it("with a conflict: the keyring-not-confirmed notice still shows after the reset", async () => {
    const onFinishReset = vi.fn();
    render(
      <AppLockGate
        onUnlock={vi.fn()}
        onReset={vi.fn().mockResolvedValue(true)}
        onFinishReset={onFinishReset}
        lockError="conflict"
      />,
    );

    await confirmReset();

    expect(await screen.findByText(/did not confirm/i)).toBeInTheDocument();
    expect(screen.queryByText(/stored in two places that disagree/)).not.toBeInTheDocument();
    expect(onFinishReset).not.toHaveBeenCalled();
  });

  it("without a conflict the conflict text is not there", () => {
    render(<AppLockGate onUnlock={vi.fn()} onReset={vi.fn()} lockError="unexpected" />);

    expect(screen.queryByText(/stored in two places that disagree/)).not.toBeInTheDocument();
  });

  // ── Reset que rejeita (AL6) ─────────────────────────────────────────────
  // Antes: `try/finally` sem `catch`; a rejeicao saia sem tratamento e a tela
  // nao dizia nada.

  it("when onReset rejects: says the removal failed, closes the confirmation and does not unlock", async () => {
    const onFinishReset = vi.fn();
    const onReset = vi.fn().mockRejectedValue("Permission denied (os error 13)");
    render(<AppLockGate onUnlock={vi.fn()} onReset={onReset} onFinishReset={onFinishReset} />);

    await confirmReset();

    expect(await screen.findByText(/Couldn't remove the app lock/)).toBeInTheDocument();
    expect(screen.getByText("Forgot your password?")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove the app lock" })).not.toBeInTheDocument();
    expect(screen.queryByText(/did not confirm/i)).not.toBeInTheDocument();
    expect(onFinishReset).not.toHaveBeenCalled();
  });

  it("when onReset rejects: the user can try again, the button is enabled, and the warning goes away when the new attempt starts", async () => {
    let finish: (notConfirmed: boolean) => void = () => {};
    const onReset = vi
      .fn()
      .mockRejectedValueOnce(new Error("disk full"))
      .mockReturnValueOnce(
        new Promise<boolean>((resolve) => {
          finish = resolve;
        }),
      );
    render(<AppLockGate onUnlock={vi.fn()} onReset={onReset} onFinishReset={vi.fn()} />);

    await confirmReset();
    expect(await screen.findByText(/Couldn't remove the app lock/)).toBeInTheDocument();

    await userEvent.click(screen.getByText("Forgot your password?"));
    expect(screen.getByRole("button", { name: "Remove the app lock" })).toBeEnabled();
    expect(screen.getByText(/Couldn't remove the app lock/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Remove the app lock" }));
    expect(onReset).toHaveBeenCalledTimes(2);
    // 2a tentativa em andamento: o aviso da anterior ja saiu.
    expect(screen.queryByText(/Couldn't remove the app lock/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Removing…" })).toBeDisabled();

    await act(async () => finish(false));
    expect(await screen.findByText("Forgot your password?")).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't remove the app lock/)).not.toBeInTheDocument();
  });

  it("when onReset rejects a second time the warning comes back", async () => {
    const onReset = vi.fn().mockRejectedValue("boom");
    render(<AppLockGate onUnlock={vi.fn()} onReset={onReset} />);

    await confirmReset();
    expect(await screen.findByText(/Couldn't remove the app lock/)).toBeInTheDocument();
    await confirmReset();

    await waitFor(() => expect(onReset).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/Couldn't remove the app lock/)).toBeInTheDocument();
  });

  it("when onReset rejects on the keyring-down screen: the warning shows and Try again is usable again", async () => {
    const onRetry = vi.fn().mockResolvedValue(undefined);
    render(
      <AppLockGate
        onUnlock={vi.fn()}
        onReset={vi.fn().mockRejectedValue("boom")}
        onRetry={onRetry}
        lockError="keyringUnavailable"
      />,
    );

    await confirmReset();

    expect(await screen.findByText(/Couldn't remove the app lock/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
  });

  it("when onReset rejects on the conflict screen: the warning shows next to the conflict text and the exit stays", async () => {
    render(
      <AppLockGate
        onUnlock={vi.fn()}
        onReset={vi.fn().mockRejectedValue("boom")}
        lockError="conflict"
      />,
    );

    await confirmReset();

    expect(await screen.findByText(/Couldn't remove the app lock/)).toBeInTheDocument();
    expect(screen.getByText(/stored in two places that disagree/)).toBeInTheDocument();
    expect(screen.getByText("Forgot your password?")).toBeInTheDocument();
  });

  // Revisao do #355: depois de um reset que rejeita o estado real e desconhecido
  // (o bloqueio pode ter saido ou nao), entao o gate pede uma releitura.

  it("when onReset rejects: the gate asks the parent to read the lock again, once, and keeps the warning", async () => {
    const onRetry = vi.fn().mockResolvedValue(undefined);
    render(<AppLockGate onUnlock={vi.fn()} onReset={vi.fn().mockRejectedValue("boom")} onRetry={onRetry} />);

    await confirmReset();

    expect(await screen.findByText(/Couldn't remove the app lock/)).toBeInTheDocument();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("when onReset rejects and there is no onRetry: the warning shows and nothing breaks", async () => {
    render(<AppLockGate onUnlock={vi.fn()} onReset={vi.fn().mockRejectedValue("boom")} />);

    await confirmReset();

    expect(await screen.findByText(/Couldn't remove the app lock/)).toBeInTheDocument();
    expect(screen.getByText("Forgot your password?")).toBeInTheDocument();
  });

  it("when onReset rejects and onRetry rejects too: the warning shows, the button is free, and nothing is left unhandled", async () => {
    const onRetry = vi.fn().mockRejectedValue(new Error("keyring prompt dismissed"));
    const onReset = vi.fn().mockRejectedValue("boom");
    render(<AppLockGate onUnlock={vi.fn()} onReset={onReset} onRetry={onRetry} />);

    await confirmReset();

    expect(await screen.findByText(/Couldn't remove the app lock/)).toBeInTheDocument();
    expect(onRetry).toHaveBeenCalledTimes(1);
    await userEvent.click(screen.getByText("Forgot your password?"));
    expect(screen.getByRole("button", { name: "Remove the app lock" })).toBeEnabled();
  });

  it("when onReset resolves (confirmed or not) the gate does not call onRetry", async () => {
    const onRetry = vi.fn().mockResolvedValue(undefined);
    const { unmount } = render(
      <AppLockGate onUnlock={vi.fn()} onReset={vi.fn().mockResolvedValue(false)} onFinishReset={vi.fn()} onRetry={onRetry} />,
    );
    await confirmReset();
    expect(await screen.findByText("Forgot your password?")).toBeInTheDocument();
    unmount();

    render(
      <AppLockGate onUnlock={vi.fn()} onReset={vi.fn().mockResolvedValue(true)} onFinishReset={vi.fn()} onRetry={onRetry} />,
    );
    await confirmReset();
    expect(await screen.findByText(/did not confirm/i)).toBeInTheDocument();

    expect(onRetry).not.toHaveBeenCalled();
  });

  // O aviso de "nao consegui remover" e de uma tentativa que ja passou: sai
  // tambem quando o usuario faz outra coisa (enviar a senha, "Tentar de novo").

  it("the reset-failed warning goes away when a password is submitted", async () => {
    const onUnlock = vi.fn().mockResolvedValue(false);
    render(<AppLockGate onUnlock={onUnlock} onReset={vi.fn().mockRejectedValue("boom")} />);

    await confirmReset();
    expect(await screen.findByText(/Couldn't remove the app lock/)).toBeInTheDocument();

    await userEvent.type(screen.getByLabelText("Password"), "hunter2");
    await userEvent.click(screen.getByRole("button", { name: "Unlock" }));

    expect(onUnlock).toHaveBeenCalledWith("hunter2");
    expect(await screen.findByText("Wrong password.")).toBeInTheDocument();
    expect(screen.queryByText(/Couldn't remove the app lock/)).not.toBeInTheDocument();
  });

  it("the reset-failed warning goes away when Try again is clicked on the keyring-down screen", async () => {
    let finish: () => void = () => {};
    const onRetry = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
      );
    render(
      <AppLockGate
        onUnlock={vi.fn()}
        onReset={vi.fn().mockRejectedValue("boom")}
        onRetry={onRetry}
        lockError="keyringUnavailable"
      />,
    );

    await confirmReset();
    expect(await screen.findByText(/Couldn't remove the app lock/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(screen.queryByText(/Couldn't remove the app lock/)).not.toBeInTheDocument();
    await act(async () => finish());
  });

  // Rodada 3 do #355: a releitura depois do reset que rejeita (`onRetry`) pode
  // abrir o prompt do keyring e nao tem teto. Ela roda sob `retrying`, nao sob
  // `resetting`: o reset ja acabou, o botao "Removendo..." nao pode ficar preso.

  it("when onReset rejects and the re-read is still pending: the reset is no longer 'Removing…', and Try again stays disabled until the re-read ends", async () => {
    let finish: () => void = () => {};
    const onRetry = vi.fn().mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const onReset = vi.fn().mockRejectedValue("boom");
    render(<AppLockGate onUnlock={vi.fn()} onReset={onReset} onRetry={onRetry} lockError="keyringUnavailable" />);

    await confirmReset();

    expect(await screen.findByText(/Couldn't remove the app lock/)).toBeInTheDocument();
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Removing…")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Remove the app lock" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeDisabled();

    // Releitura ainda pendente (o prompt do keyring pode demorar sem teto): o
    // reset, a unica saida desta tela, continua ao alcance.
    expect(screen.getByRole("button", { name: "Forgot your password?" })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "Forgot your password?" }));
    expect(screen.getByRole("button", { name: "Remove the app lock" })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "Remove the app lock" }));
    expect(onReset).toHaveBeenCalledTimes(2);

    await act(async () => finish());
    await waitFor(() => expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled());
    expect(screen.getByRole("button", { name: "Forgot your password?" })).toBeEnabled();
  });

  // Decisao da rodada 4: o reset NUNCA fica desabilitado por `retrying`, so por
  // `resetting`. Com o prompt do keyring aberto e sem teto, travar o reset
  // durante "Tentar de novo" trancaria a unica saida de quem nao tem keyring.

  it("while Try again is in flight, the button that starts the reset stays enabled", async () => {
    let finish: () => void = () => {};
    const onRetry = vi.fn().mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    render(<AppLockGate onUnlock={vi.fn()} onReset={vi.fn()} onRetry={onRetry} lockError="keyringUnavailable" />);

    await userEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(screen.getByRole("button", { name: "Try again" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Forgot your password?" })).toBeEnabled();

    await act(async () => finish());
  });

  it("while Try again is in flight, the reset confirmation button is enabled and onReset is called", async () => {
    let finish: () => void = () => {};
    const onRetry = vi.fn().mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const onReset = vi.fn().mockResolvedValue(false);
    render(<AppLockGate onUnlock={vi.fn()} onReset={onReset} onRetry={onRetry} lockError="keyringUnavailable" />);

    await userEvent.click(screen.getByText("Forgot your password?"));
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));

    expect(screen.getByRole("button", { name: "Remove the app lock" })).toBeEnabled();
    await userEvent.click(screen.getByRole("button", { name: "Remove the app lock" }));
    expect(onReset).toHaveBeenCalledTimes(1);

    await act(async () => finish());
  });

  // O "algo deu errado" de uma tentativa de senha e de uma tentativa que ja
  // passou: sai quando o usuario comeca outra acao (reset ou "Tentar de novo").

  it("the generic error from a failed password check goes away when a reset starts, and does not come back", async () => {
    const onUnlock = vi.fn().mockRejectedValue(new Error("corrupt blob"));
    render(<AppLockGate onUnlock={onUnlock} onReset={vi.fn().mockRejectedValue("boom")} lockError={null} />);

    await userEvent.type(screen.getByLabelText("Password"), "anything");
    await userEvent.click(screen.getByRole("button", { name: "Unlock" }));
    expect(await screen.findByText(/Something went wrong checking your password/)).toBeInTheDocument();

    await confirmReset();

    expect(await screen.findByText(/Couldn't remove the app lock/)).toBeInTheDocument();
    expect(screen.queryByText(/Something went wrong checking your password/)).not.toBeInTheDocument();
  });

  it("the generic error from a failed password check goes away when Try again is clicked, and is not there when the form comes back", async () => {
    const onUnlock = vi.fn().mockRejectedValue(new Error("corrupt blob"));
    const onRetry = vi.fn().mockResolvedValue(undefined);
    const props = { onUnlock, onReset: vi.fn(), onRetry };
    const { rerender } = render(<AppLockGate {...props} lockError={null} />);

    await userEvent.type(screen.getByLabelText("Password"), "anything");
    await userEvent.click(screen.getByRole("button", { name: "Unlock" }));
    expect(await screen.findByText(/Something went wrong checking your password/)).toBeInTheDocument();

    // O pai troca o erro para keyring fora; o usuario clica "Tentar de novo" e a
    // releitura volta ao estado normal (sem lockError).
    rerender(<AppLockGate {...props} lockError="keyringUnavailable" />);
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    rerender(<AppLockGate {...props} lockError={null} />);

    expect(await screen.findByLabelText("Password")).toBeInTheDocument();
    expect(screen.queryByText(/Something went wrong checking your password/)).not.toBeInTheDocument();
  });

  it("a successful reset never shows the failure warning", async () => {
    render(<AppLockGate onUnlock={vi.fn()} onReset={vi.fn().mockResolvedValue(false)} onFinishReset={vi.fn()} />);

    await confirmReset();
    expect(await screen.findByText("Forgot your password?")).toBeInTheDocument();

    expect(screen.queryByText(/Couldn't remove the app lock/)).not.toBeInTheDocument();
  });
});
