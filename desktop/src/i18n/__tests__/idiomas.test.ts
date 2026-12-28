import { describe, it, expect, vi, afterAll, afterEach } from "vitest";
import i18n from "../index";
import ptBR from "../locales/pt-BR/vaultEditApprovalModal.json";
import en from "../locales/en/vaultEditApprovalModal.json";
import es from "../locales/es/vaultEditApprovalModal.json";
import zhCN from "../locales/zh-CN/vaultEditApprovalModal.json";

describe("idioma escolhido ou detectado", () => {
  afterAll(async () => {
    await i18n.changeLanguage("en");
  });

  // `language` é o valor do seletor de idioma: precisa ser um dos 4 códigos dele.
  it.each([
    ["en", "en", en],
    ["en-US", "en", en],
    ["en-GB", "en", en],
    ["pt-BR", "pt-BR", ptBR],
    ["pt-PT", "pt-BR", ptBR],
    ["es", "es", es],
    ["es-MX", "es", es],
    ["zh-CN", "zh-CN", zhCN],
    ["zh-TW", "zh-CN", zhCN],
    ["zh-Hans-CN", "zh-CN", zhCN],
    ["fr-FR", "en", en],
  ])("%s mostra os textos de %s", async (code, language, locale) => {
    await i18n.changeLanguage(code);

    expect(i18n.t("vaultEditApprovalModal.approve")).toBe(locale.approve);
    expect(i18n.language).toBe(language);
  });
});

describe("idioma detectado na abertura do app", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    await i18n.changeLanguage("en");
  });

  // `changeLanguage()` sem argumento refaz a detecção da abertura: o valor
  // gravado primeiro, depois a lista do sistema, na ordem.
  it.each([
    [null, ["en-US", "pt-BR"], "en"],
    [null, ["en-US", "zh-CN", "en"], "en"],
    ["en-US", ["pt-BR"], "en"],
    [null, ["es-MX", "en-US", "en"], "es"],
    [null, ["pt-PT", "pt", "en"], "pt-BR"],
    [null, ["zh-TW", "zh", "en-US", "en"], "zh-CN"],
    ["en", ["pt-BR"], "en"],
    [null, ["fr-FR", "pt-BR"], "pt-BR"],
    ["pt-BR", ["en-US"], "pt-BR"],
  ])("gravado %s e sistema %j abre em %s", async (saved, system, language) => {
    if (saved) localStorage.setItem("truthid:language", saved);
    else localStorage.removeItem("truthid:language");
    vi.spyOn(navigator, "languages", "get").mockReturnValue(system);
    vi.spyOn(navigator, "language", "get").mockReturnValue(system[0]);

    await i18n.changeLanguage();

    expect(i18n.language).toBe(language);
    expect(localStorage.getItem("truthid:language")).toBe(language);
  });
});
