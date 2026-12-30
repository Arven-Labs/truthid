#!/usr/bin/env node
// P172: copia os artefatos que o tauri-action listou para uma pasta plana, que
// o actions/upload-artifact sobe e o job publish baixa em dist/.
//
// O .app.tar.gz do macOS sai do tauri-action sem arch no caminho local, mas é
// publicado como <Nome>_<arch>.app.tar.gz (e [...]_<arch>.app.tar.gz.sig); o
// tauri-action anexava esse sufixo na hora de subir. Aqui aplicamos o mesmo
// nome para o asset publicado ficar igual ao de antes.
//
// Env: ARTIFACT_PATHS (JSON array de caminhos, saída do tauri-action) e
// STAGE_PLATFORM_ARCH (x64/arm64, como process.arch; só para teste).
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  statSync,
} from "node:fs";
import path from "node:path";

function fail(msg) {
  console.error(`stage-artifacts: ${msg}`);
  process.exit(1);
}

const ARQ = { x64: "x64", arm64: "aarch64" };
const arch = ARQ[process.env.STAGE_PLATFORM_ARCH || process.arch] || process.arch;

let caminhos;
try {
  caminhos = JSON.parse(process.env.ARTIFACT_PATHS || "");
} catch (err) {
  fail(`ARTIFACT_PATHS não é JSON válido: ${err.message}`);
}
if (!Array.isArray(caminhos) || caminhos.length === 0) {
  fail("ARTIFACT_PATHS vazio");
}

const destinoDir = path.resolve(process.argv[2] || "dist");
mkdirSync(destinoDir, { recursive: true });

function nomeDestino(base) {
  for (const ext of [".app.tar.gz.sig", ".app.tar.gz"]) {
    if (base.endsWith(ext)) {
      const stem = base.slice(0, -ext.length);
      if (/_(x64|aarch64|universal)$/.test(stem)) return base;
      return `${stem}_${arch}${ext}`;
    }
  }
  return base;
}

const vistos = new Map();
for (const src of caminhos) {
  if (typeof src !== "string" || src.length === 0) {
    fail("caminho inválido em ARTIFACT_PATHS");
  }
  let st;
  try {
    st = statSync(src);
  } catch {
    fail(`artefato não existe: ${src}`);
  }
  if (!st.isFile()) {
    // O artifactPaths do tauri-action inclui o diretório TruthID.app no
    // macOS (o output sai antes de ele remover o .app da lista de upload).
    if (st.isDirectory() && path.basename(src).endsWith(".app")) {
      console.log(`ignorado diretório .app: ${src}`);
      continue;
    }
    fail(`artefato não é arquivo: ${src}`);
  }
  const nome = nomeDestino(path.basename(src));
  if (vistos.has(nome)) {
    fail(`basename duplicado ${nome}: ${vistos.get(nome)} e ${src}`);
  }
  vistos.set(nome, src);
  const dst = path.join(destinoDir, nome);
  copyFileSync(src, dst);
  chmodSync(dst, st.mode);
  console.log(`artefato: ${nome} <- ${src}`);
}
