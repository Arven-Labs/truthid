import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import "../../i18n";
import { VaultHistoryNotice } from "../VaultHistoryNotice";

describe("VaultHistoryNotice", () => {
  it("não mostra nada enquanto há folga", () => {
    const { container } = render(<VaultHistoryNotice status="ok" remaining={500} />);
    expect(container.innerHTML).toBe("");
  });

  it("perto do teto diz quantas faltam e que a contagem nunca zera", () => {
    render(<VaultHistoryNotice status="warn" remaining={100} />);

    const aviso = screen.getByRole("status");
    expect(aviso.textContent).toContain("Publications left: 100 of 1000");
    expect(aviso.textContent).toContain("never resets");
    expect(aviso.textContent).toContain("it does not exist yet");
    expect(aviso.textContent).not.toContain("Send is disabled");
  });

  it("mostra a contagem exata na última publicação", () => {
    render(<VaultHistoryNotice status="warn" remaining={1} />);
    expect(screen.getByRole("status").textContent).toContain("Publications left: 1 of 1000");
  });

  it("no teto avisa que o Enviar está desabilitado e não fala em publicações restantes", () => {
    render(<VaultHistoryNotice status="full" remaining={0} />);

    const alerta = screen.getByRole("alert");
    expect(alerta.textContent).toContain("Publication limit reached");
    expect(alerta.textContent).toContain("Send is disabled");
    expect(alerta.textContent).toContain("it does not exist yet");
    expect(alerta.textContent).not.toContain("Publications left");
  });
});
