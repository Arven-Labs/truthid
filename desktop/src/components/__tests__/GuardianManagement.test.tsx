import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act, waitFor } from "@testing-library/react";
import { GuardianManagement } from "../GuardianManagement";
import en from "../../i18n/locales/en/guardianManagement.json";
import ptBR from "../../i18n/locales/pt-BR/guardianManagement.json";
import es from "../../i18n/locales/es/guardianManagement.json";
import zhCN from "../../i18n/locales/zh-CN/guardianManagement.json";

vi.mock("wagmi", () => ({
  useAccount: vi.fn(),
  useReadContract: vi.fn(),
  useWriteContract: vi.fn(),
}));

vi.mock("@tanstack/react-query", () => ({ useQueryClient: vi.fn() }));

// O estado real do wagmi (revert chega como `isError`, tx substituída como recibo de outro hash) é
// provado em hooks/__tests__/useTxOutcome.test.ts: aqui o hook é mockado e estes testes provam só
// que a tela reage a cada estado, não que o wagmi o produz.
vi.mock("../../hooks/useTxOutcome", () => ({ useTxOutcome: vi.fn() }));

// P120 (limite 17): a leitura do IdentityRegistry é provada em services/__tests__/controllerHasIdentity.test.ts;
// aqui ela é mockada e estes testes provam só o que a tela faz com a resposta (mock, não prova o contrato).
vi.mock("../../services/controllerHasIdentity", () => ({ controllerHasIdentity: vi.fn() }));

vi.mock("../../contexts/WalletModalContext", () => ({ useWalletModal: vi.fn() }));
vi.mock("../../contexts/IdentityContext", () => ({ useIdentity: vi.fn() }));

vi.mock("../../config/contracts", () => ({
  RECOVERY_MANAGER_ADDRESS: "0x0000000000000000000000000000000000000001",
  RECOVERY_MANAGER_ABI: [],
  TRUTHID_ACCOUNT_ABI: [],
}));

import { useAccount, useReadContract, useWriteContract } from "wagmi";
import { useQueryClient } from "@tanstack/react-query";
import { useTxOutcome, type TxOutcome } from "../../hooks/useTxOutcome";
import { controllerHasIdentity } from "../../services/controllerHasIdentity";
import { useWalletModal } from "../../contexts/WalletModalContext";
import { useIdentity } from "../../contexts/IdentityContext";

const GUARDIAN = "0x00000000000000000000000000000000000000a1";
const NEW_CONTROLLER = "0x00000000000000000000000000000000000000b2";
const SMART_ACCOUNT = "0x3333333333333333333333333333333333333333";
const hashOf = (n: number) => `0x${n.toString(16).padStart(2, "0").repeat(32)}`;

// O componente chama `useWriteContract` 8 vezes por render, sempre nesta ordem; este arquivo
// cobre as 5 primeiras (índices 0 a 4) e o bloco "como guardião de outra identidade" as 3 últimas (5 a 7).
const WRITES = 8;
let writeCalls = 0;
let txs: (string | undefined)[] = [];
// Prompt da carteira aberto (`isPending` do wagmi), por escrita.
let pendings: boolean[] = [];
let receipts: Record<string, TxOutcome> = {};
const sends = Array.from({ length: WRITES }, () => vi.fn());
// Como o `reset` do wagmi: zera o hash. O mock não notifica o componente, então o teste
// re-renderiza à mão depois (limite: isto não prova o `reset` real).
const resets = Array.from({ length: WRITES }, (_, i) =>
  vi.fn(() => {
    txs[i] = undefined;
  }),
);
const refetchConfig = vi.fn();
const refetchProposal = vi.fn();
const refetchApproved = vi.fn();
// As 3 leituras da outra identidade (o alvo "bob") têm `refetch` próprio: com o mesmo mock da
// própria identidade, `refetchApproved` contaria as duas e a troca de uma pela outra passaria.
const refetchTargetConfig = vi.fn();
const refetchTargetProposal = vi.fn();
const refetchTargetApproved = vi.fn();
const invalidateQueries = vi.fn();

type Cenario = "semGuardioes" | "semProposta" | "propostaAtiva";
let cenario: Cenario = "semGuardioes";
// Estado da proposta da outra identidade (o alvo); a própria identidade fica em `cenario`.
let cenarioAlvo: "semProposta" | "propostaAtiva" = "semProposta";
let approvedCalls = 0;
const ALVO = "bob";
const OUTRO_ALVO = "carol";

// Referências estáveis: o componente deriva estado de `useMemo` sobre estes objetos.
const CONFIG_VAZIA = { guardians: [] as string[], threshold: 0n };
const CONFIG_UM = { guardians: [GUARDIAN], threshold: 1n };
const PROPOSTA_NENHUMA = {
  exists: false,
  executed: false,
  cancelled: false,
  approvalCount: 0n,
  proposedAt: 0n,
  proposedBy: GUARDIAN,
  newController: NEW_CONTROLLER,
};
const PROPOSTA_ATIVA = { ...PROPOSTA_NENHUMA, exists: true, approvalCount: 1n, proposedAt: 1n };

function outcomeOf(hash: string | undefined): TxOutcome {
  if (!hash) return { status: "idle" };
  return receipts[hash] ?? { status: "pending" };
}

function setupMocks() {
  writeCalls = 0;
  approvedCalls = 0;
  txs = Array.from({ length: WRITES }, () => undefined);
  pendings = Array.from({ length: WRITES }, () => false);
  receipts = {};
  cenario = "semGuardioes";
  cenarioAlvo = "semProposta";
  [
    ...sends,
    ...resets,
    refetchConfig,
    refetchProposal,
    refetchApproved,
    refetchTargetConfig,
    refetchTargetProposal,
    refetchTargetApproved,
    invalidateQueries,
  ].forEach((f) => f.mockClear());

  // Por padrão o endereço novo não tem identidade; os testes do limite 17 trocam a resposta.
  vi.mocked(controllerHasIdentity).mockReset();
  vi.mocked(controllerHasIdentity).mockResolvedValue(false);

  vi.mocked(useAccount).mockReturnValue({
    address: GUARDIAN,
    isConnected: true,
  } as unknown as ReturnType<typeof useAccount>);
  vi.mocked(useWalletModal).mockReturnValue({ openConnectModal: vi.fn() });
  vi.mocked(useIdentity).mockReturnValue({
    username: "alice",
    identityId: 1n,
    smartAccountAddress: SMART_ACCOUNT,
  });
  vi.mocked(useQueryClient).mockReturnValue({ invalidateQueries } as unknown as ReturnType<
    typeof useQueryClient
  >);

  vi.mocked(useReadContract).mockImplementation(((p: { functionName: string; args?: unknown[] }) => {
    if (p.functionName === "TIMELOCK") return { data: 604_800n };
    // `hasGuardianApproved` é lida 2 vezes por render, sempre na ordem própria identidade e depois o
    // alvo, e as duas ficam sem `args` quando a proposta não está ativa: só a ordem as distingue.
    if (p.functionName === "hasGuardianApproved") {
      // Com `args` o primeiro argumento diz de quem é a leitura; sem `args` só a ordem a distingue.
      const ordem = approvedCalls++ % 2 === 1;
      const doAlvo = p.args ? p.args[0] !== "alice" : ordem;
      return {
        data: p.args ? false : undefined,
        isLoading: false,
        refetch: doAlvo ? refetchTargetApproved : refetchApproved,
      };
    }
    // Leituras da outra identidade: o primeiro argumento é o nome do alvo, nunca o "alice" do próprio.
    if (p.args && p.args[0] !== "alice") {
      if (p.functionName === "getGuardianConfig") {
        return { data: CONFIG_UM, isLoading: false, refetch: refetchTargetConfig };
      }
      if (p.functionName === "getProposal") {
        return {
          data: cenarioAlvo === "propostaAtiva" ? PROPOSTA_ATIVA : PROPOSTA_NENHUMA,
          refetch: refetchTargetProposal,
        };
      }
    }
    // As consultas "como guardião de outra identidade" ficam sem `args` enquanto não há alvo.
    // Sem proposta ativa a leitura de aprovação do próprio guardião também fica sem `args`, e o
    // componente chama o `refetch` dela mesmo assim; as outras sem `args` não são lidas pelo teste.
    if (!p.args) {
      return {
        data: undefined,
        isLoading: false,
        refetch: vi.fn(),
      };
    }
    if (p.functionName === "getGuardianConfig") {
      return {
        data: cenario === "semGuardioes" ? CONFIG_VAZIA : CONFIG_UM,
        isLoading: false,
        refetch: refetchConfig,
      };
    }
    if (p.functionName === "getProposal") {
      return {
        data: cenario === "propostaAtiva" ? PROPOSTA_ATIVA : PROPOSTA_NENHUMA,
        refetch: refetchProposal,
      };
    }
    return { data: undefined };
  }) as unknown as typeof useReadContract);

  vi.mocked(useWriteContract).mockImplementation((() => {
    const i = writeCalls++ % WRITES;
    return {
      writeContract: sends[i],
      data: txs[i],
      isPending: pendings[i],
      isError: false,
      error: null,
      reset: resets[i],
    };
  }) as unknown as typeof useWriteContract);

  vi.mocked(useTxOutcome).mockImplementation(((hash?: string) =>
    outcomeOf(hash)) as unknown as typeof useTxOutcome);
}

const TX_REVERTED = (en as Record<string, string>).txReverted;
const TX_UNKNOWN = (en as Record<string, string>).txUnknown;
const UNKNOWN_ERROR = "timeout";
const TX_UNKNOWN_COM_ERRO = TX_UNKNOWN?.replace("{{error}}", UNKNOWN_ERROR);

type Acao = {
  nome: string;
  i: number;
  cenario: Cenario;
  /** Rótulo do botão em repouso e enquanto a transação está em andamento. */
  repouso: string;
  ocupado: string;
};

const ACOES: Acao[] = [
  {
    nome: "configurar",
    i: 0,
    cenario: "semGuardioes",
    repouso: en.setGuardiansButton,
    ocupado: en.confirmInWallet,
  },
  {
    nome: "propor",
    i: 1,
    cenario: "semProposta",
    repouso: en.proposeRecoveryButton,
    ocupado: en.waitingForNetwork,
  },
  {
    nome: "aprovar",
    i: 2,
    cenario: "propostaAtiva",
    repouso: en.approveRecoveryButton,
    ocupado: en.waitingForNetwork,
  },
  {
    nome: "executar",
    i: 3,
    cenario: "propostaAtiva",
    repouso: en.executeRecoveryNowButton,
    ocupado: en.waitingForNetwork,
  },
  {
    nome: "cancelar",
    i: 4,
    cenario: "propostaAtiva",
    repouso: en.cancelProposalButton,
    ocupado: en.processingButton,
  },
];

function montar(a: Acao) {
  cenario = a.cenario;
  const view = render(<GuardianManagement />);
  // O formulário de configuração só existe depois de abrir.
  if (a.nome === "configurar") {
    fireEvent.click(screen.getByRole("button", { name: en.configureButton }));
  }
  return view;
}

function resultado(view: ReturnType<typeof render>, a: Acao, outcome: TxOutcome, n = a.i + 1) {
  const hash = hashOf(n);
  txs[a.i] = hash;
  receipts[hash] = outcome;
  view.rerender(<GuardianManagement />);
}

const botao = (nome: string) => screen.getByRole("button", { name: nome });

describe("GuardianManagement: resultado das 5 ações da própria identidade (P120)", () => {
  beforeEach(() => setupMocks());
  afterEach(() => vi.useRealTimers());

  for (const a of ACOES) {
    describe(a.nome, () => {
      it("esperando o recibo: o botão mostra o andamento e fica desabilitado", () => {
        const view = montar(a);
        expect(botao(a.repouso)).toBeEnabled();

        resultado(view, a, { status: "pending" });

        expect(botao(a.ocupado)).toBeDisabled();
        expect(screen.queryByRole("button", { name: a.repouso })).toBeNull();
        // Enquanto espera, nada é relido nem invalidado.
        expect(refetchConfig).not.toHaveBeenCalled();
        expect(refetchProposal).not.toHaveBeenCalled();
        expect(refetchApproved).not.toHaveBeenCalled();
        expect(invalidateQueries).not.toHaveBeenCalled();
      });

      it("recibo reverted: um texto só, botão liberado e a tela relê o que a ação mexe", () => {
        expect(TX_REVERTED).toBeTruthy();
        const view = montar(a);

        resultado(view, a, { status: "reverted" });

        expect(screen.getAllByText(TX_REVERTED)).toHaveLength(1);
        expect(botao(a.repouso)).toBeEnabled();
        expect(refetchConfig).toHaveBeenCalledTimes(1);
        expect(refetchProposal).toHaveBeenCalledTimes(1);
        expect(refetchApproved).toHaveBeenCalledTimes(1);
        expect(invalidateQueries).not.toHaveBeenCalled();
      });

      it("dois finais ruins seguidos (hash novo entre eles): o aviso e a releitura se repetem", () => {
        const view = montar(a);
        resultado(view, a, { status: "reverted" }, a.i + 1);
        resultado(view, a, { status: "pending" }, a.i + 50);
        resultado(view, a, { status: "reverted" }, a.i + 100);

        expect(screen.getAllByText(TX_REVERTED)).toHaveLength(1);
        expect(refetchProposal).toHaveBeenCalledTimes(2);
        expect(refetchConfig).toHaveBeenCalledTimes(2);
        expect(refetchApproved).toHaveBeenCalledTimes(2);
      });

      it("resultado desconhecido: o texto com o erro, botão liberado e a tela relê", () => {
        expect(TX_UNKNOWN_COM_ERRO).toContain(UNKNOWN_ERROR);
        const view = montar(a);

        resultado(view, a, { status: "unknown", error: UNKNOWN_ERROR });

        expect(screen.getAllByText(TX_UNKNOWN_COM_ERRO!)).toHaveLength(1);
        expect(screen.queryByText(TX_REVERTED)).toBeNull();
        expect(botao(a.repouso)).toBeEnabled();
        expect(refetchConfig).toHaveBeenCalledTimes(1);
        expect(refetchProposal).toHaveBeenCalledTimes(1);
        expect(refetchApproved).toHaveBeenCalledTimes(1);
      });

      it("depois do erro, um novo envio apaga o texto e volta a esperar", () => {
        const view = montar(a);
        resultado(view, a, { status: "reverted" });
        expect(screen.getAllByText(TX_REVERTED)).toHaveLength(1);

        resultado(view, a, { status: "pending" }, a.i + 50);

        expect(screen.queryByText(TX_REVERTED)).toBeNull();
        expect(botao(a.ocupado)).toBeDisabled();
      });

      // Caracterização: o efeito do sucesso já existia e não muda.
      it("sucesso: invalida o cache e relê depois de 3 s (caracterização)", () => {
        vi.useFakeTimers();
        const view = montar(a);

        resultado(view, a, { status: "success" });
        expect(invalidateQueries).toHaveBeenCalledTimes(1);
        expect(refetchProposal).not.toHaveBeenCalled();
        act(() => {
          vi.advanceTimersByTime(3000);
        });

        expect(refetchProposal).toHaveBeenCalledTimes(1);
        expect(screen.queryByText(TX_REVERTED ?? "sem-chave")).toBeNull();
      });
    });
  }

  describe("formulário de configuração", () => {
    const configurar = ACOES[0];

    it("sucesso fecha o formulário (caracterização)", () => {
      vi.useFakeTimers();
      const view = montar(configurar);
      expect(botao(en.setGuardiansButton)).toBeEnabled();

      resultado(view, configurar, { status: "success" });

      expect(screen.queryByRole("button", { name: en.setGuardiansButton })).toBeNull();
    });

    it("recibo reverted deixa o formulário aberto para a pessoa corrigir", () => {
      const view = montar(configurar);

      resultado(view, configurar, { status: "reverted" });

      expect(botao(en.setGuardiansButton)).toBeEnabled();
      expect(screen.getAllByText(TX_REVERTED)).toHaveLength(1);
    });

    it("o Cancelar do formulário zera a escrita e apaga o texto", () => {
      const view = montar(configurar);
      resultado(view, configurar, { status: "reverted" });

      fireEvent.click(botao(en.cancelButton));
      view.rerender(<GuardianManagement />);

      expect(resets[0]).toHaveBeenCalledTimes(1);
      expect(screen.queryByText(TX_REVERTED)).toBeNull();
    });
  });

  describe("como guardião de outra identidade (PR 3)", () => {
    type AcaoAlvo = {
      nome: string;
      i: number;
      cenarioAlvo: "semProposta" | "propostaAtiva";
      repouso: string;
      ocupado: string;
    };
    const ACOES_ALVO: AcaoAlvo[] = [
      { nome: "propor", i: 5, cenarioAlvo: "semProposta", repouso: en.proposeRecoveryButton, ocupado: en.waitingForNetwork },
      { nome: "aprovar", i: 6, cenarioAlvo: "propostaAtiva", repouso: en.approveRecoveryButton, ocupado: en.waitingForNetwork },
      { nome: "executar", i: 7, cenarioAlvo: "propostaAtiva", repouso: en.executeRecoveryNowButton, ocupado: en.waitingForNetwork },
    ];

    const consultar = (nome: string) => {
      fireEvent.change(screen.getByPlaceholderText(en.usernamePlaceholder), { target: { value: nome } });
      fireEvent.click(botao(en.lookUpButton));
    };

    // A própria identidade fica sem guardiões e sem proposta: nenhum cartão dela repete os botões.
    function montarAlvo(a: AcaoAlvo) {
      cenario = "semGuardioes";
      cenarioAlvo = a.cenarioAlvo;
      const view = render(<GuardianManagement />);
      consultar(ALVO);
      return view;
    }

    function resultadoAlvo(view: ReturnType<typeof render>, a: AcaoAlvo, outcome: TxOutcome, n = a.i + 1) {
      const hash = hashOf(n);
      txs[a.i] = hash;
      receipts[hash] = outcome;
      view.rerender(<GuardianManagement />);
    }

    const semReleituraDaPropria = () => {
      expect(refetchConfig).not.toHaveBeenCalled();
      expect(refetchProposal).not.toHaveBeenCalled();
      expect(refetchApproved).not.toHaveBeenCalled();
    };

    const lookUp = () => botao(en.lookUpButton);

    for (const a of ACOES_ALVO) {
      describe(a.nome, () => {
        it("esperando o recibo: o botão mostra o andamento e fica desabilitado (caracterização)", () => {
          const view = montarAlvo(a);
          expect(botao(a.repouso)).toBeEnabled();

          resultadoAlvo(view, a, { status: "pending" });

          expect(botao(a.ocupado)).toBeDisabled();
          expect(screen.queryByRole("button", { name: a.repouso })).toBeNull();
          expect(refetchTargetConfig).not.toHaveBeenCalled();
          expect(refetchTargetProposal).not.toHaveBeenCalled();
          expect(refetchTargetApproved).not.toHaveBeenCalled();
          expect(invalidateQueries).not.toHaveBeenCalled();
        });

        it("recibo reverted: um texto só, botão liberado e a tela relê as 3 leituras do alvo", () => {
          expect(TX_REVERTED).toBeTruthy();
          const view = montarAlvo(a);
          // Premissa: o alvo foi consultado e nada tinha sido relido ainda.
          expect(botao(a.repouso)).toBeEnabled();
          expect(refetchTargetConfig).not.toHaveBeenCalled();

          resultadoAlvo(view, a, { status: "reverted" });

          expect(screen.getAllByText(TX_REVERTED)).toHaveLength(1);
          expect(botao(a.repouso)).toBeEnabled();
          expect(refetchTargetConfig).toHaveBeenCalledTimes(1);
          expect(refetchTargetProposal).toHaveBeenCalledTimes(1);
          expect(refetchTargetApproved).toHaveBeenCalledTimes(1);
          semReleituraDaPropria();
          expect(invalidateQueries).not.toHaveBeenCalled();
        });

        it("dois finais ruins seguidos (hash novo entre eles): o aviso e a releitura se repetem", () => {
          const view = montarAlvo(a);
          resultadoAlvo(view, a, { status: "reverted" }, a.i + 1);
          resultadoAlvo(view, a, { status: "pending" }, a.i + 50);
          resultadoAlvo(view, a, { status: "reverted" }, a.i + 100);

          expect(screen.getAllByText(TX_REVERTED)).toHaveLength(1);
          expect(refetchTargetConfig).toHaveBeenCalledTimes(2);
          expect(refetchTargetProposal).toHaveBeenCalledTimes(2);
          expect(refetchTargetApproved).toHaveBeenCalledTimes(2);
        });

        it("resultado desconhecido: o texto com o erro, botão liberado e a tela relê", () => {
          expect(TX_UNKNOWN_COM_ERRO).toContain(UNKNOWN_ERROR);
          const view = montarAlvo(a);

          resultadoAlvo(view, a, { status: "unknown", error: UNKNOWN_ERROR });

          expect(screen.getAllByText(TX_UNKNOWN_COM_ERRO!)).toHaveLength(1);
          expect(screen.queryByText(TX_REVERTED)).toBeNull();
          expect(botao(a.repouso)).toBeEnabled();
          expect(refetchTargetConfig).toHaveBeenCalledTimes(1);
          expect(refetchTargetProposal).toHaveBeenCalledTimes(1);
          expect(refetchTargetApproved).toHaveBeenCalledTimes(1);
          semReleituraDaPropria();
        });

        it("depois do erro, um novo envio apaga o texto e volta a esperar", () => {
          const view = montarAlvo(a);
          resultadoAlvo(view, a, { status: "reverted" });
          expect(screen.getAllByText(TX_REVERTED)).toHaveLength(1);

          resultadoAlvo(view, a, { status: "pending" }, a.i + 50);

          expect(screen.queryByText(TX_REVERTED)).toBeNull();
          expect(botao(a.ocupado)).toBeDisabled();
        });

        // Caracterização: o efeito do sucesso já existia e não muda.
        it("sucesso: invalida o cache e relê a proposta do alvo depois de 3 s (caracterização)", () => {
          vi.useFakeTimers();
          const view = montarAlvo(a);

          resultadoAlvo(view, a, { status: "success" });
          expect(invalidateQueries).toHaveBeenCalledTimes(1);
          expect(refetchTargetProposal).not.toHaveBeenCalled();
          act(() => {
            vi.advanceTimersByTime(3000);
          });

          expect(refetchTargetProposal).toHaveBeenCalledTimes(1);
          expect(refetchTargetConfig).not.toHaveBeenCalled();
          expect(screen.queryByText(TX_REVERTED ?? "sem-chave")).toBeNull();
        });

        it("consultar outro alvo zera as 3 escritas e apaga o aviso do alvo anterior", () => {
          const view = montarAlvo(a);
          resultadoAlvo(view, a, { status: "reverted" });
          expect(screen.getAllByText(TX_REVERTED)).toHaveLength(1);
          // A 1ª consulta (em `montarAlvo`) já zerou as escritas: conta só a segunda.
          [resets[5], resets[6], resets[7]].forEach((r) => r.mockClear());

          consultar(OUTRO_ALVO);
          view.rerender(<GuardianManagement />);

          expect(resets[5]).toHaveBeenCalledTimes(1);
          expect(resets[6]).toHaveBeenCalledTimes(1);
          expect(resets[7]).toHaveBeenCalledTimes(1);
          expect(screen.queryByText(TX_REVERTED)).toBeNull();
        });

        it("reconsultar o MESMO alvo não zera nada e mantém o aviso", () => {
          const view = montarAlvo(a);
          resultadoAlvo(view, a, { status: "reverted" });
          [resets[5], resets[6], resets[7]].forEach((r) => r.mockClear());

          consultar(ALVO);
          view.rerender(<GuardianManagement />);

          expect(resets[5]).not.toHaveBeenCalled();
          expect(resets[6]).not.toHaveBeenCalled();
          expect(resets[7]).not.toHaveBeenCalled();
          expect(screen.getAllByText(TX_REVERTED)).toHaveLength(1);
        });

        it("digitar outro nome sem consultar não zera nada nem apaga o aviso", () => {
          const view = montarAlvo(a);
          resultadoAlvo(view, a, { status: "reverted" });
          [resets[5], resets[6], resets[7]].forEach((r) => r.mockClear());

          fireEvent.change(screen.getByPlaceholderText(en.usernamePlaceholder), { target: { value: OUTRO_ALVO } });
          view.rerender(<GuardianManagement />);

          expect(resets[5]).not.toHaveBeenCalled();
          expect(resets[6]).not.toHaveBeenCalled();
          expect(resets[7]).not.toHaveBeenCalled();
          expect(screen.getAllByText(TX_REVERTED)).toHaveLength(1);
        });

        it("Look up fica desabilitado só enquanto espera o recibo e solta em reverted e unknown", () => {
          const view = montarAlvo(a);
          expect(lookUp()).toBeEnabled();

          resultadoAlvo(view, a, { status: "pending" });
          expect(lookUp()).toBeDisabled();

          resultadoAlvo(view, a, { status: "reverted" });
          expect(lookUp()).toBeEnabled();

          resultadoAlvo(view, a, { status: "pending" }, a.i + 50);
          expect(lookUp()).toBeDisabled();

          resultadoAlvo(view, a, { status: "unknown", error: UNKNOWN_ERROR }, a.i + 100);
          expect(lookUp()).toBeEnabled();
        });

        // A única saída de um prompt de carteira preso (sem prazo): o Look up não pode travar nele.
        it("prompt da carteira aberto NÃO desabilita o Look up e consultar outro alvo zera as 3 escritas", () => {
          const view = montarAlvo(a);
          [resets[5], resets[6], resets[7]].forEach((r) => r.mockClear());
          pendings[a.i] = true;
          view.rerender(<GuardianManagement />);
          expect(screen.getByRole("button", { name: en.confirmInWallet })).toBeDisabled();

          expect(lookUp()).toBeEnabled();
          consultar(OUTRO_ALVO);

          expect(resets[5]).toHaveBeenCalledTimes(1);
          expect(resets[6]).toHaveBeenCalledTimes(1);
          expect(resets[7]).toHaveBeenCalledTimes(1);
        });

        it("reconsultar o mesmo alvo com espaços em volta não zera nada (trim)", () => {
          const view = montarAlvo(a);
          resultadoAlvo(view, a, { status: "reverted" });
          [resets[5], resets[6], resets[7]].forEach((r) => r.mockClear());

          consultar(`  ${ALVO}  `);
          view.rerender(<GuardianManagement />);

          expect(resets[5]).not.toHaveBeenCalled();
          expect(screen.getAllByText(TX_REVERTED)).toHaveLength(1);
        });

        it("o nome é comparado com caixa: 'Bob' é outro alvo e zera as 3 escritas", () => {
          const view = montarAlvo(a);
          resultadoAlvo(view, a, { status: "reverted" });
          [resets[5], resets[6], resets[7]].forEach((r) => r.mockClear());

          consultar("Bob");
          view.rerender(<GuardianManagement />);

          expect(resets[5]).toHaveBeenCalledTimes(1);
          expect(resets[6]).toHaveBeenCalledTimes(1);
          expect(resets[7]).toHaveBeenCalledTimes(1);
        });

        it("o aviso sobrevive quando a releitura troca o cartão do alvo", () => {
          const view = montarAlvo(a);
          resultadoAlvo(view, a, { status: "reverted" });
          expect(screen.getAllByText(TX_REVERTED)).toHaveLength(1);

          // A releitura devolve o outro estado: o cartão da ação desmonta.
          cenarioAlvo = a.cenarioAlvo === "semProposta" ? "propostaAtiva" : "semProposta";
          view.rerender(<GuardianManagement />);

          expect(screen.queryByRole("button", { name: a.repouso })).toBeNull();
          expect(screen.getAllByText(TX_REVERTED)).toHaveLength(1);
        });
      });
    }

    it("consultar outro alvo limpa o endereço digitado e o erro de validação do propor", () => {
      const a = ACOES_ALVO[0];
      const view = montarAlvo(a);
      const campo = () => screen.getByPlaceholderText(en.newControllerPlaceholder);
      fireEvent.change(campo(), { target: { value: "isto-nao-e-um-endereco" } });
      fireEvent.click(botao(a.repouso));
      expect(screen.getByText(en.invalidControllerAddress)).toBeTruthy();
      fireEvent.change(campo(), { target: { value: NEW_CONTROLLER } });
      expect(campo()).toHaveValue(NEW_CONTROLLER);

      consultar(OUTRO_ALVO);
      view.rerender(<GuardianManagement />);

      expect(campo()).toHaveValue("");
      expect(screen.queryByText(en.invalidControllerAddress)).toBeNull();
    });

    it("reconsultar o mesmo alvo mantém o endereço digitado e o erro de validação", () => {
      const a = ACOES_ALVO[0];
      const view = montarAlvo(a);
      const campo = () => screen.getByPlaceholderText(en.newControllerPlaceholder);
      fireEvent.change(campo(), { target: { value: "isto-nao-e-um-endereco" } });
      fireEvent.click(botao(a.repouso));
      expect(screen.getByText(en.invalidControllerAddress)).toBeTruthy();

      consultar(ALVO);
      view.rerender(<GuardianManagement />);

      expect(campo()).toHaveValue("isto-nao-e-um-endereco");
      expect(screen.getByText(en.invalidControllerAddress)).toBeTruthy();
    });

    // Caracterização: a limpeza do campo no sucesso já existia.
    it("propor: sucesso limpa o endereço digitado (caracterização)", () => {
      vi.useFakeTimers();
      const a = ACOES_ALVO[0];
      const view = montarAlvo(a);
      fireEvent.change(screen.getByPlaceholderText(en.newControllerPlaceholder), {
        target: { value: NEW_CONTROLLER },
      });

      resultadoAlvo(view, a, { status: "success" });

      expect(screen.getByPlaceholderText(en.newControllerPlaceholder)).toHaveValue("");
    });

    // Caracterização: o campo só é limpo no sucesso, e isso já era assim.
    it("propor: recibo reverted mantém o endereço digitado para a pessoa corrigir (caracterização)", () => {
      const a = ACOES_ALVO[0];
      const view = montarAlvo(a);
      const campo = screen.getByPlaceholderText(en.newControllerPlaceholder);
      fireEvent.change(campo, { target: { value: NEW_CONTROLLER } });

      resultadoAlvo(view, a, { status: "reverted" });

      expect(screen.getByPlaceholderText(en.newControllerPlaceholder)).toHaveValue(NEW_CONTROLLER);
    });

    // P120, limite 17: o propor do alvo confere, antes de assinar, se o endereço novo já tem identidade.
    it("propor: endereço que já tem identidade mostra o erro e não chama proposeRecovery", async () => {
      vi.mocked(controllerHasIdentity).mockResolvedValue(true);
      montarAlvo(ACOES_ALVO[0]);
      fireEvent.change(screen.getByPlaceholderText(en.newControllerPlaceholder), {
        target: { value: NEW_CONTROLLER },
      });

      fireEvent.click(botao(en.proposeRecoveryButton));

      expect(await screen.findByText(en.controllerAlreadyHasIdentity)).toBeTruthy();
      expect(controllerHasIdentity).toHaveBeenCalledWith(NEW_CONTROLLER);
      expect(sends[5]).not.toHaveBeenCalled();
    });

    it("propor: enquanto a conferência não volta o botão fica desabilitado e a conferência roda uma vez", async () => {
      let responder!: (temIdentidade: boolean) => void;
      vi.mocked(controllerHasIdentity).mockReturnValue(
        new Promise<boolean>((resolve) => {
          responder = resolve;
        }),
      );
      montarAlvo(ACOES_ALVO[0]);
      fireEvent.change(screen.getByPlaceholderText(en.newControllerPlaceholder), {
        target: { value: NEW_CONTROLLER },
      });

      fireEvent.click(botao(en.proposeRecoveryButton));

      expect(botao(en.proposeRecoveryButton)).toBeDisabled();
      fireEvent.click(botao(en.proposeRecoveryButton));
      expect(controllerHasIdentity).toHaveBeenCalledTimes(1);
      expect(sends[5]).not.toHaveBeenCalled();

      await act(async () => responder(false));

      await waitFor(() => expect(sends[5]).toHaveBeenCalledTimes(1));
      expect(botao(en.proposeRecoveryButton)).toBeEnabled();
    });

    // Auditor, I1: o mesmo para o propor do alvo.
    it("propor: tela desmontada durante a conferência não envia proposeRecovery", async () => {
      let responder!: (temIdentidade: boolean) => void;
      vi.mocked(controllerHasIdentity).mockReturnValue(
        new Promise<boolean>((resolve) => {
          responder = resolve;
        }),
      );
      const view = montarAlvo(ACOES_ALVO[0]);
      fireEvent.change(screen.getByPlaceholderText(en.newControllerPlaceholder), {
        target: { value: NEW_CONTROLLER },
      });
      fireEvent.click(botao(en.proposeRecoveryButton));
      expect(controllerHasIdentity).toHaveBeenCalledTimes(1);

      view.unmount();
      await act(async () => responder(false));

      expect(sends[5]).not.toHaveBeenCalled();
    });

    // Caracterização: com o endereço livre o propor do alvo envia, como antes.
    it("propor: endereço livre envia proposeRecovery para o alvo (caracterização)", async () => {
      montarAlvo(ACOES_ALVO[0]);
      fireEvent.change(screen.getByPlaceholderText(en.newControllerPlaceholder), {
        target: { value: NEW_CONTROLLER },
      });

      fireEvent.click(botao(en.proposeRecoveryButton));

      await waitFor(() => expect(sends[5]).toHaveBeenCalledTimes(1));
      expect(sends[5]).toHaveBeenCalledWith(
        expect.objectContaining({ functionName: "proposeRecovery", args: [ALVO, NEW_CONTROLLER] }),
      );
      expect(screen.queryByText(en.controllerAlreadyHasIdentity)).toBeNull();
    });
  });

  // P120, limite 17: o propor da própria identidade confere, antes de assinar, se o endereço novo
  // já tem identidade (o contrato aceitaria a proposta e o executeRecovery travaria depois).
  describe("propor para um endereço que já tem identidade (limite 17)", () => {
    const campo = () => screen.getByPlaceholderText(en.newControllerPlaceholder);
    const OUTRO_ENDERECO = "0x00000000000000000000000000000000000000c3";

    function montarPropor() {
      cenario = "semProposta";
      return render(<GuardianManagement />);
    }

    it("endereço que já tem identidade mostra o erro e não chama proposeRecovery", async () => {
      vi.mocked(controllerHasIdentity).mockResolvedValue(true);
      montarPropor();
      fireEvent.change(campo(), { target: { value: NEW_CONTROLLER } });

      fireEvent.click(botao(en.proposeRecoveryButton));

      expect(await screen.findByText(en.controllerAlreadyHasIdentity)).toBeTruthy();
      expect(controllerHasIdentity).toHaveBeenCalledWith(NEW_CONTROLLER);
      expect(sends[1]).not.toHaveBeenCalled();
    });

    // Caracterização: com o endereço livre o propor envia, como antes.
    it("endereço livre envia proposeRecovery com o nome e o endereço (caracterização)", async () => {
      montarPropor();
      fireEvent.change(campo(), { target: { value: NEW_CONTROLLER } });

      fireEvent.click(botao(en.proposeRecoveryButton));

      await waitFor(() => expect(sends[1]).toHaveBeenCalledTimes(1));
      expect(sends[1]).toHaveBeenCalledWith(
        expect.objectContaining({ functionName: "proposeRecovery", args: ["alice", NEW_CONTROLLER] }),
      );
      expect(screen.queryByText(en.controllerAlreadyHasIdentity)).toBeNull();
    });

    it("depois do erro, outro endereço livre envia e o erro some", async () => {
      vi.mocked(controllerHasIdentity).mockResolvedValue(true);
      montarPropor();
      fireEvent.change(campo(), { target: { value: NEW_CONTROLLER } });
      fireEvent.click(botao(en.proposeRecoveryButton));
      expect(await screen.findByText(en.controllerAlreadyHasIdentity)).toBeTruthy();

      vi.mocked(controllerHasIdentity).mockResolvedValue(false);
      fireEvent.change(campo(), { target: { value: OUTRO_ENDERECO } });
      fireEvent.click(botao(en.proposeRecoveryButton));

      await waitFor(() => expect(sends[1]).toHaveBeenCalledTimes(1));
      expect(sends[1]).toHaveBeenCalledWith(
        expect.objectContaining({ functionName: "proposeRecovery", args: ["alice", OUTRO_ENDERECO] }),
      );
      expect(screen.queryByText(en.controllerAlreadyHasIdentity)).toBeNull();
    });

    // Auditor, I1: a conferência é assíncrona; com a tela desmontada (painel recolhido) a carteira
    // não pode abrir o prompt de um propor que a pessoa já deixou para trás.
    it("tela desmontada durante a conferência não envia proposeRecovery", async () => {
      let responder!: (temIdentidade: boolean) => void;
      vi.mocked(controllerHasIdentity).mockReturnValue(
        new Promise<boolean>((resolve) => {
          responder = resolve;
        }),
      );
      const view = montarPropor();
      fireEvent.change(campo(), { target: { value: NEW_CONTROLLER } });
      fireEvent.click(botao(en.proposeRecoveryButton));
      expect(controllerHasIdentity).toHaveBeenCalledTimes(1);

      view.unmount();
      await act(async () => responder(false));

      expect(sends[1]).not.toHaveBeenCalled();
    });

    it("enquanto a conferência não volta o botão fica desabilitado e a conferência roda uma vez", async () => {
      let responder!: (temIdentidade: boolean) => void;
      vi.mocked(controllerHasIdentity).mockReturnValue(
        new Promise<boolean>((resolve) => {
          responder = resolve;
        }),
      );
      montarPropor();
      fireEvent.change(campo(), { target: { value: NEW_CONTROLLER } });

      fireEvent.click(botao(en.proposeRecoveryButton));

      expect(botao(en.proposeRecoveryButton)).toBeDisabled();
      fireEvent.click(botao(en.proposeRecoveryButton));
      expect(controllerHasIdentity).toHaveBeenCalledTimes(1);
      expect(sends[1]).not.toHaveBeenCalled();

      await act(async () => responder(false));

      await waitFor(() => expect(sends[1]).toHaveBeenCalledTimes(1));
      expect(botao(en.proposeRecoveryButton)).toBeEnabled();
    });
  });

  describe("textos nas 4 línguas", () => {
    // Cada âncora é uma causa ou aviso que o texto promete; uma tradução que a perca cai aqui.
    const ancoras: Record<string, { reverted: string[]; unknown: string[] }> = {
      en: {
        reverted: [
          "not allowed",
          "changed in the meantime",
          "already approved this proposal",
          "already active",
          "already has an identity",
          "waiting time",
          "gas",
        ],
        unknown: ["{{error}}", "mined later", "changes the identity's controller"],
      },
      ptBR: {
        reverted: [
          "não pode",
          "mudou nesse meio-tempo",
          "já aprovou esta proposta",
          "já há uma proposta de recuperação ativa",
          "já tem uma identidade",
          "tempo de espera",
          "gás",
        ],
        unknown: ["{{error}}", "minerada depois", "troca o controlador"],
      },
      es: {
        reverted: [
          "no puede",
          "cambió mientras tanto",
          "ya aprobó esta propuesta",
          "ya hay una propuesta de recuperación activa",
          "ya tiene una identidad",
          "tiempo de espera",
          "gas",
        ],
        unknown: ["{{error}}", "minarse más tarde", "cambia el controlador"],
      },
      zhCN: {
        reverted: ["无权", "期间", "已批准过该提案", "进行中的恢复提案", "已有身份", "等待时间", "gas"],
        unknown: ["{{error}}", "打包", "更换该身份的控制者"],
      },
    };

    it("txReverted e txUnknown existem e trazem as âncoras em en, pt-BR, es e zh-CN", () => {
      const errados: string[] = [];
      for (const [lingua, json] of Object.entries({ en, ptBR, es, zhCN })) {
        const textos = json as Record<string, string>;
        for (const [chave, lista] of [
          ["txReverted", ancoras[lingua].reverted],
          ["txUnknown", ancoras[lingua].unknown],
        ] as const) {
          const texto = textos[chave] ?? "";
          const faltando = lista.filter((a) => !texto.includes(a));
          if (faltando.length > 0) errados.push(`${lingua}.${chave}: falta ${faltando.join(", ")}`);
        }
      }
      expect(errados).toEqual([]);
    });
  });
});
