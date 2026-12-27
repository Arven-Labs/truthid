import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// O dublê guarda um contador em estado: se a aba for desmontada, ele volta a 0.
vi.mock("../ManageDevices", () => ({
  ManageDevices: ({ onRotationPendingChange }: { onRotationPendingChange: (p: boolean) => void }) => {
    const [clicks, setClicks] = useState(0);
    return (
      <>
        <button onClick={() => { setClicks(clicks + 1); onRotationPendingChange(true); }}>pendente</button>
        <button onClick={() => { setClicks(clicks + 1); onRotationPendingChange(false); }}>resolvida</button>
        <span>cliques: {clicks}</span>
      </>
    );
  },
}));

import { DevicesTab } from "../DevicesTab";

describe("DevicesTab (P160.11)", () => {
  // Se o App voltar a montar a aba só quando ativa, a pendência volta a se perder.
  it("o App monta o DevicesTab em qualquer aba", () => {
    const app = readFileSync(resolve(__dirname, "../../App.tsx"), "utf8");

    expect(app).toContain('<DevicesTab key={displayUsername} active={activeTab === "devices"} />');
    expect(app).not.toContain('activeTab === "devices" && <DevicesTab');
  });

  it("fora da aba e sem rotação pendente, não monta nada", () => {
    render(<DevicesTab active={false} />);

    expect(screen.queryByText(/cliques/)).not.toBeInTheDocument();
  });

  it("com rotação pendente, sai da aba escondida e volta com o mesmo estado", async () => {
    const view = render(<DevicesTab active />);
    await userEvent.click(screen.getByRole("button", { name: "pendente" }));

    view.rerender(<DevicesTab active={false} />);
    expect(screen.getByText("cliques: 1")).not.toBeVisible();

    view.rerender(<DevicesTab active />);
    expect(screen.getByText("cliques: 1")).toBeVisible();
  });

  it("sem rotação pendente, sair da aba desmonta como antes", async () => {
    const view = render(<DevicesTab active />);
    await userEvent.click(screen.getByRole("button", { name: "resolvida" }));

    view.rerender(<DevicesTab active={false} />);
    expect(screen.queryByText(/cliques/)).not.toBeInTheDocument();

    view.rerender(<DevicesTab active />);
    expect(screen.getByText("cliques: 0")).toBeInTheDocument();
  });
});
