import { describe, it, expect, vi, afterEach } from "vitest";
import { formatDate, formatDateTime } from "../formatDate";

// Meio-dia UTC de 3 de abril de 2026: o dia não muda com o fuso da máquina.
const APRIL_3 = Date.UTC(2026, 3, 3, 12) / 1000;

function system(languages: string[]) {
  vi.spyOn(navigator, "languages", "get").mockReturnValue(languages);
}

describe("região das datas", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sistema em inglês britânico mantém dia/mês", () => {
    system(["en-GB"]);

    expect(formatDate(APRIL_3, "en")).toBe("03/04/2026");
  });

  it("sistema em outro idioma usa a região padrão do app", () => {
    system(["pt-BR"]);

    expect(formatDate(APRIL_3, "en")).toBe("04/03/2026");
  });

  it.each([
    ["en", ["en-GB"], "en-GB"],
    ["en", ["pt-BR", "en-AU", "en-GB"], "en-AU"],
    ["en", ["en", "en-GB"], "en-GB"],
    ["en", [], "en-US"],
    ["es", ["es-MX"], "es-MX"],
    ["es", ["en-US"], "es-ES"],
    ["pt-BR", ["pt-PT"], "pt-BR"],
    ["zh-CN", ["zh-TW"], "zh-CN"],
  ])("idioma %s com sistema %j formata como %s", (language, languages, locale) => {
    system(languages);
    const date = vi.spyOn(Date.prototype, "toLocaleDateString");
    const dateTime = vi.spyOn(Date.prototype, "toLocaleString");

    formatDate(APRIL_3, language);
    formatDateTime(APRIL_3, language);

    expect(date.mock.calls[0][0]).toBe(locale);
    expect(dateTime.mock.calls[0][0]).toBe(locale);
  });
});
