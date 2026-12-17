// Jornadas do desktop num navegador de verdade (Chromium sem janela), com o Tauri de mentira e a rede fechada. Cada jornada tem seu
// próprio contexto e seu próprio estado do "Rust" (uma variável dentro da função), então não dependem da ordem.
// O que prova: a tela reage ao que o backend responde e manda ao backend o que o usuário digitou. NÃO prova o Rust, o keyring, o
// WebKitGTK do Tauri nem qualquer estado conectado (isso pede um RPC falso e fica fora; ver o registro da sessão).
// Nome `.mjs` e não `.test.*`: o Vitest pega qualquer `*.test.*` e quebraria o job obrigatório (lição do bahazar, Sessão 95).
//
// Uso: `npm run build` e `npm run e2e`. As fotos das jornadas vão para `CAPTURAS_DIR`, se definido.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { decodeFunctionData } from "viem";

import { carregarContratos } from "./contratos.mjs";
import {
  ENDERECO_SMART_ACCOUNT,
  HANDLERS_COFRE,
  HANDLERS_CONECTADO,
  HANDLERS_SHELL,
  HASH_SESSAO,
  criarMundo,
} from "./fixtures.mjs";
import { HANDLERS_BASE, launchBrowser, openApp, serveDist } from "./harness.mjs";
import { criarRpc } from "./rpc.mjs";

const TELA_ENTRAR = "Sign in to your decentralized identity";
const SENHA_CERTA = "senha-certa-123";

let app;
let browser;
let abis;
let contratos;
before(async () => {
  app = await serveDist();
  browser = await launchBrowser();
  contratos = await carregarContratos();
  abis = Object.entries(contratos).filter(([chave]) => chave.endsWith("_ABI")).map(([, abi]) => abi);
});
after(async () => {
  await browser?.close();
  await app?.stop();
});

/** Abre o app, roda o corpo e falha também se a página lançou exceção. */
async function jornada(nome, opcoes, corpo) {
  test(nome, async () => {
    const falso = opcoes.comRpc ? criarRpc({ abis, mundo: criarMundo() }) : null;
    const sessao = await openApp(browser, app, { ...opcoes, handlers: { ...HANDLERS_BASE, ...opcoes.handlers }, rpc: falso?.rpc });
    const foto = async (id) => {
      if (process.env.CAPTURAS_DIR) {
        fs.mkdirSync(process.env.CAPTURAS_DIR, { recursive: true });
        await sessao.page.screenshot({ path: path.join(process.env.CAPTURAS_DIR, `${id}.png`), fullPage: true });
      }
    };
    try {
      await corpo(sessao, foto, falso);
      assert.deepEqual(sessao.excecoes, [], "a página lançou exceção durante a jornada");
      if (falso) assert.deepEqual([...falso.semResposta], [], "o RPC falso não tinha resposta para algo que a tela pediu");
    } finally {
      await sessao.close();
    }
  });
}

const comando = (sessao, cmd) => sessao.chamadas.filter((c) => c.cmd === cmd);

await jornada(
  "J1: senha errada não destrava; a certa leva à tela de entrar",
  { handlers: { app_lock_is_enabled: true, app_lock_verify: ({ password }) => password === SENHA_CERTA } },
  async (sessao, foto) => {
    const { page } = sessao;
    await page.getByText("TruthID is locked").waitFor();
    const desbloquear = page.getByRole("button", { name: "Unlock", exact: true });
    assert.equal(await desbloquear.isDisabled(), true, "sem senha digitada o botão fica desligado");

    await page.getByLabel("Password").fill("errada");
    await desbloquear.click();
    await page.getByText("Wrong password.").waitFor();
    assert.equal(await page.getByText("TruthID is locked").isVisible(), true, "a senha errada não pode destravar");
    await foto("j1-senha-errada");

    await page.getByLabel("Password").fill(SENHA_CERTA);
    await desbloquear.click();
    await page.getByText(TELA_ENTRAR).waitFor();
    assert.equal(await page.getByText("TruthID is locked").count(), 0);
    assert.deepEqual(
      comando(sessao, "app_lock_verify").map((c) => c.args.password),
      ["errada", SENHA_CERTA],
      "o app mandou ao backend exatamente o que foi digitado, na ordem",
    );
  },
);

await jornada(
  "J2: o backup só se confirma marcando a caixa, e depois o app segue",
  (() => {
    let confirmado = false;
    return {
      handlers: {
        local_wallet_exists: true,
        local_wallet_backup_confirmed: () => confirmado,
        confirm_local_wallet_backup: () => {
          confirmado = true;
          return null;
        },
      },
    };
  })(),
  async (sessao, foto) => {
    const { page } = sessao;
    await page.getByText("Backup required").waitFor();
    const confirmar = page.getByRole("button", { name: "Confirm and continue", exact: true });
    assert.equal(await confirmar.isDisabled(), true, "sem marcar a caixa o botão fica desligado");
    assert.equal(comando(sessao, "confirm_local_wallet_backup").length, 0);

    await page.getByLabel("I already exported a backup of this vault elsewhere").check();
    assert.equal(await confirmar.isDisabled(), false);
    await foto("j2-backup-marcado");
    await confirmar.click();

    await page.getByText(TELA_ENTRAR).waitFor();
    assert.equal(await page.getByText("Backup required").count(), 0);
    assert.equal(comando(sessao, "confirm_local_wallet_backup").length, 1, "confirmou uma vez só");
  },
);

await jornada(
  "J3: sair do painel apaga o nome guardado e volta à tela de entrar",
  { semente: { "truthid:username": "ana_teste" } },
  async (sessao, foto) => {
    const { page } = sessao;
    await page.getByRole("heading", { name: "@ana_teste" }).waitFor();
    await foto("j3-painel");
    await page.getByRole("button", { name: "Log out", exact: true }).click();

    await page.getByText(TELA_ENTRAR).waitFor();
    assert.equal(await page.getByText("@ana_teste").count(), 0);
    assert.equal(await page.evaluate(() => localStorage.getItem("truthid:username")), null, "o nome guardado foi apagado");
  },
);

await jornada(
  "J4: com a wallet local o nome e o saldo vêm da cadeia, e desconectar mantém o nome guardado",
  { handlers: { ...HANDLERS_SHELL, ...HANDLERS_COFRE, ...HANDLERS_CONECTADO }, semente: {}, comRpc: true },
  async (sessao, foto) => {
    const { page } = sessao;
    // Sem nome guardado: o título só pode vir do `getUsernameByController` lido na Base (RPC falso) e ser guardado depois.
    await page.getByRole("heading", { name: "@ana_teste" }).waitFor({ timeout: 15000 });
    await page.getByText("0.0125 ETH").waitFor();
    assert.equal(await page.getByRole("button", { name: "Withdraw", exact: true }).isEnabled(), true, "com saldo, sacar fica ligado");
    assert.equal(await page.evaluate(() => localStorage.getItem("truthid:username")), "ana_teste", "o nome lido da cadeia foi guardado");
    await foto("j4-conectado");

    await page.getByRole("button", { name: "Disconnect wallet", exact: true }).click();
    await page.getByRole("button", { name: "Connect wallet", exact: true }).waitFor();
    assert.equal(await page.getByRole("heading", { name: "@ana_teste" }).isVisible(), true, "desconectar a wallet não desloga o nome");
    assert.equal(await page.evaluate(() => localStorage.getItem("truthid:username")), "ana_teste");
  },
);

const CONECTADO = { handlers: { ...HANDLERS_SHELL, ...HANDLERS_COFRE, ...HANDLERS_CONECTADO }, semente: {}, comRpc: true };

await jornada(
  "J5: revogar uma sessão manda execute na smart account com revokeSession ao SESSION_REGISTRY e a tela passa a Revoked",
  CONECTADO,
  async (sessao, foto, falso) => {
    const { page } = sessao;
    await page.getByRole("button", { name: "Active Sessions", exact: true }).click();
    await page.getByText("Revoke all (1)").waitFor({ timeout: 15000 });
    assert.equal(await page.getByText("Revoked", { exact: true }).count(), 0, "antes de revogar a sessão está ativa");
    assert.equal(falso.mundo.enviadas.length, 0, "nada foi enviado antes do clique");
    await foto("j5-antes");

    await page.getByRole("button", { name: "Revoke", exact: true }).click();
    await page.getByText("Revoked", { exact: true }).waitFor({ timeout: 20000 });
    await foto("j5-depois");

    assert.deepEqual(
      falso.mundo.enviadas.map(({ to, funcao, args }) => {
        const interna = decodeFunctionData({ abi: contratos.SESSION_REGISTRY_ABI, data: args[2] });
        return {
          to: to.toLowerCase(),
          funcao,
          dest: args[0].toLowerCase(),
          value: args[1],
          interna: { functionName: interna.functionName, args: interna.args ?? [] },
        };
      }),
      [
        {
          to: ENDERECO_SMART_ACCOUNT.toLowerCase(),
          funcao: "execute",
          dest: contratos.SESSION_REGISTRY_ADDRESS.toLowerCase(),
          value: 0n,
          interna: { functionName: "revokeSession", args: [HASH_SESSAO] },
        },
      ],
      "o app mandou UMA transação: execute na smart account chamando revokeSession da sessão certa no SESSION_REGISTRY",
    );
    assert.equal(comando(sessao, "sign_local_wallet_transaction").length, 1, "a wallet local assinou uma vez");
  },
);

await jornada(
  "J6: revogar todas as sessões manda execute na smart account com revokeAllSessions e a tela passa a Revoked",
  CONECTADO,
  async (sessao, _foto, falso) => {
    const { page } = sessao;
    await page.getByRole("button", { name: "Active Sessions", exact: true }).click();
    await page.getByRole("button", { name: "Revoke all (1)", exact: true }).click();
    await page.getByText("Revoked", { exact: true }).waitFor({ timeout: 20000 });

    assert.deepEqual(
      falso.mundo.enviadas.map(({ to, funcao, args }) => {
        const interna = decodeFunctionData({ abi: contratos.SESSION_REGISTRY_ABI, data: args[2] });
        return {
          to: to.toLowerCase(),
          funcao,
          dest: args[0].toLowerCase(),
          value: args[1],
          interna: { functionName: interna.functionName, args: interna.args ?? [] },
        };
      }),
      [
        {
          to: ENDERECO_SMART_ACCOUNT.toLowerCase(),
          funcao: "execute",
          dest: contratos.SESSION_REGISTRY_ADDRESS.toLowerCase(),
          value: 0n,
          interna: { functionName: "revokeAllSessions", args: [] },
        },
      ],
    );
  },
);
