import { describe, it, expect, afterAll } from "vitest";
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
