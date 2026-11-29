import { describe, it, expect, vi, beforeEach } from "vitest";
import { useEffect } from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DashboardScreen } from "../DashboardScreen";

vi.mock("../../contexts/IdentityContext", () => ({
  useIdentity: vi.fn(),
}));

vi.mock("../SmartAccountDashboard", () => ({
  SmartAccountDashboard: () => <div>eth-view</div>,
}));

vi.mock("../ArweaveDashboard", () => ({
  ArweaveDashboard: () => <div>arweave-view</div>,
}));

// O card real usa wagmi (`useReadContract`), que exige WagmiProvider: aqui só
// importa que o DashboardScreen o monte, então entra um marcador no lugar. O
// marcador conta montagens e guarda o último `refreshToken` recebido.
const checklist = vi.hoisted(() => ({ mounts: 0, refreshToken: undefined as number | undefined }));
vi.mock("../SetupChecklist", () => ({
  SetupChecklist: ({ refreshToken }: { refreshToken?: number }) => {
    useEffect(() => {
      checklist.mounts += 1;
    }, []);
    checklist.refreshToken = refreshToken;
    return <div>setup-checklist</div>;
  },
}));

import { useIdentity } from "../../contexts/IdentityContext";

describe("DashboardScreen", () => {
  beforeEach(() => {
    checklist.mounts = 0;
    checklist.refreshToken = undefined;
    vi.mocked(useIdentity).mockReturnValue({
      username: "testuser",
      identityId: 1n,
      smartAccountAddress: "0x3333333333333333333333333333333333333333",
    });
  });

  it("mounts the first-steps checklist above the view toggle", () => {
    render(<DashboardScreen />);
    const marker = screen.getByText("setup-checklist");
    const toggle = screen.getByRole("button", { name: "Arweave" });
    expect(
      marker.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("passes refreshToken to the checklist without remounting it", () => {
    const { rerender } = render(<DashboardScreen refreshToken={3} />);
    expect(checklist.refreshToken).toBe(3);

    rerender(<DashboardScreen refreshToken={4} />);

    expect(checklist.refreshToken).toBe(4);
    expect(checklist.mounts).toBe(1);
  });

  it("remounts the checklist when the ETH/Arweave toggle changes", async () => {
    render(<DashboardScreen />);
    expect(checklist.mounts).toBe(1);

    await userEvent.click(screen.getByRole("button", { name: "Arweave" }));
    expect(checklist.mounts).toBe(2);

    await userEvent.click(screen.getByRole("button", { name: "Ethereum" }));
    expect(checklist.mounts).toBe(3);
  });

  it("keeps the selected view when refreshToken changes", async () => {
    const { rerender } = render(<DashboardScreen refreshToken={0} />);
    await userEvent.click(screen.getByRole("button", { name: "Arweave" }));

    rerender(<DashboardScreen refreshToken={1} />);

    expect(screen.getByText("arweave-view")).toBeInTheDocument();
    expect(screen.queryByText("eth-view")).not.toBeInTheDocument();
  });

  it("shows the ETH view by default", () => {
    render(<DashboardScreen />);
    expect(screen.getByText("eth-view")).toBeInTheDocument();
    expect(screen.queryByText("arweave-view")).not.toBeInTheDocument();
  });

  it("switches to the Arweave view on toggle click", async () => {
    render(<DashboardScreen />);
    await userEvent.click(screen.getByRole("button", { name: "Arweave" }));

    expect(screen.getByText("arweave-view")).toBeInTheDocument();
    expect(screen.queryByText("eth-view")).not.toBeInTheDocument();
  });

  it("switches back to the ETH view", async () => {
    render(<DashboardScreen />);
    await userEvent.click(screen.getByRole("button", { name: "Arweave" }));
    await userEvent.click(screen.getByRole("button", { name: "Ethereum" }));

    expect(screen.getByText("eth-view")).toBeInTheDocument();
  });
});
