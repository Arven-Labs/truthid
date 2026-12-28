import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import LanguageDetector from "i18next-browser-languagedetector";

// Cada componente tem seu próprio dicionário por idioma
// (`locales/<lang>/<componente>.json`) — o glob monta a árvore de recursos
// sozinho a partir do que existir em disco, então adicionar um dicionário
// novo nunca exige tocar neste arquivo (o limite de arquivo é o limite de
// posse de cada parte do app que mexe em i18n, sem colisão entre elas).
const modules = import.meta.glob<{ default: Record<string, unknown> }>(
  "./locales/*/*.json",
  { eager: true },
);

const resources: Record<string, { translation: Record<string, unknown> }> = {};
for (const [path, mod] of Object.entries(modules)) {
  const match = /\.\/locales\/([^/]+)\/([^/]+)\.json$/.exec(path);
  if (!match) continue;
  const [, lang, component] = match;
  (resources[lang] ??= { translation: {} }).translation[component] = mod.default;
}

const APP_LANGUAGES: Record<string, string> = {
  en: "en",
  pt: "pt-BR",
  es: "es",
  zh: "zh-CN",
};

// Reduz cada código detectado a um dos idiomas do app antes da busca. Sem
// isso o i18next procura primeiro um código exato na lista inteira, e um
// idioma secundário ("en-US, pt-BR") passa na frente do principal.
function toAppLanguage(code: string): string {
  return APP_LANGUAGES[code.split(/[-_]/)[0].toLowerCase()] ?? code;
}

i18n
  .use(LanguageDetector)
  .use(initReactI18next)
  .init({
    resources,
    fallbackLng: "en",
    supportedLngs: ["en", "pt-BR", "es", "zh-CN"],
    // Com `true` o i18next reduz o código à parte do idioma antes de conferir
    // a lista: "pt-BR" vira "pt", não está nela, e o texto sai em inglês.
    nonExplicitSupportedLngs: false,
    interpolation: { escapeValue: false },
    detection: {
      order: ["localStorage", "navigator"],
      caches: ["localStorage"],
      lookupLocalStorage: "truthid:language",
      convertDetectedLanguage: toAppLanguage,
    },
  });

export default i18n;
