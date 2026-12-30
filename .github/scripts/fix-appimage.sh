#!/usr/bin/env bash
# P99/P172 — remove as libwayland-* que o bundler do Tauri embute no AppImage.
#
# O AppImage sai com as libwayland do Ubuntu 22.04 dentro, que não combinam
# com a pilha gráfica (Mesa) de distros mais novas: no Arch/Wayland o app
# morre com "Could not create default EGL display: EGL_BAD_PARAMETER".
# Sem as libs embutidas, ele usa as do sistema e abre normalmente.
#
# Roda dentro do job de build do Linux, sobre o AppImage que o tauri build
# acabou de gerar (sem token de escrita nem acesso à release):
#   1. copia o AppImage para uma pasta temporária;
#   2. extrai, apaga usr/lib/libwayland-*, reempacota com o MESMO runtime;
#   3. reassina (o .sig antigo deixa de valer com o conteúdo novo);
#   4. só depois de conferir e assinar troca o AppImage e o .sig no lugar.
# Sem libwayland-* no arquivo de entrada, sai 0 sem tocar em nada.
#
# Uso: fix-appimage.sh <caminho.AppImage>
# Env: TAURI_SIGNING_PRIVATE_KEY e TAURI_SIGNING_PRIVATE_KEY_PASSWORD (as
#      mesmas do tauri build) e TAURI_BIN (padrão:
#      desktop/node_modules/.bin/tauri, o CLI local instalado pelo npm ci).
set -euo pipefail

if [ "$#" -ne 1 ]; then
  echo "uso: fix-appimage.sh <caminho.AppImage>" >&2
  exit 1
fi
if [ ! -f "$1" ]; then
  echo "AppImage não encontrado: $1" >&2
  exit 1
fi

APPIMAGE="$(readlink -f -- "$1")"
APPIMAGE_NAME="$(basename -- "$APPIMAGE")"
TAURI_BIN="${TAURI_BIN:-desktop/node_modules/.bin/tauri}"

# appimagetool fixado por versão e hash: é código que roda no CI com acesso à
# chave de assinatura do updater.
APPIMAGETOOL_URL="https://github.com/AppImage/appimagetool/releases/download/1.9.1/appimagetool-x86_64.AppImage"
APPIMAGETOOL_SHA256="ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0"

# Pasta temporária ao lado do alvo: mv no mesmo FS (rename atômico) e o
# original só é trocado no fim.
WORK="$(mktemp -d "$(dirname -- "$APPIMAGE")/.fix-appimage.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT

# Terceiros (curl, appimagetool, runtime do AppImage) não herdam a chave do
# updater; só o `tauri signer sign` no fim a recebe.
sem_chave() { env -u TAURI_SIGNING_PRIVATE_KEY -u TAURI_SIGNING_PRIVATE_KEY_PASSWORD "$@"; }

cp -- "$APPIMAGE" "$WORK/$APPIMAGE_NAME"
chmod +x "$WORK/$APPIMAGE_NAME"

sem_chave curl -fsSL "$APPIMAGETOOL_URL" -o "$WORK/appimagetool"
echo "$APPIMAGETOOL_SHA256  $WORK/appimagetool" | sha256sum -c -
chmod +x "$WORK/appimagetool"

# --appimage-extract-and-run / --appimage-extract: o runner não tem FUSE.
OFFSET="$(sem_chave "$WORK/$APPIMAGE_NAME" --appimage-offset)"
head -c "$OFFSET" "$WORK/$APPIMAGE_NAME" > "$WORK/runtime.bin"   # runtime original, preservado
(cd "$WORK" && sem_chave "./$APPIMAGE_NAME" --appimage-extract > /dev/null)

shopt -s nullglob
WL=("$WORK"/squashfs-root/usr/lib/libwayland-*)
if [ ${#WL[@]} -eq 0 ]; then
  echo "AppImage já está sem libwayland-*; nada a fazer."
  exit 0
fi
echo "removendo: ${WL[*]##*/}"
rm -f "${WL[@]}"

(cd "$WORK" && sem_chave env ARCH=x86_64 ./appimagetool --appimage-extract-and-run \
  --runtime-file runtime.bin squashfs-root "fixed.AppImage" > /dev/null)
mv "$WORK/fixed.AppImage" "$WORK/$APPIMAGE_NAME"
chmod +x "$WORK/$APPIMAGE_NAME"

# Garante que o resultado realmente saiu sem as libs.
rm -rf "$WORK/check" && mkdir "$WORK/check"
(cd "$WORK/check" && sem_chave "../$APPIMAGE_NAME" --appimage-extract > /dev/null)
if compgen -G "$WORK/check/squashfs-root/usr/lib/libwayland-*" > /dev/null; then
  echo "libwayland-* ainda presente no AppImage reempacotado" >&2; exit 1
fi

# Reassina no diretório de trabalho; o original só é trocado no fim.
# O CLI lê TAURI_SIGNING_PRIVATE_KEY(_PASSWORD) do ambiente (intencional).
[ -x "$TAURI_BIN" ] || { echo "CLI do Tauri não encontrado em $TAURI_BIN" >&2; exit 1; }
$TAURI_BIN signer sign "$WORK/$APPIMAGE_NAME"
[ -s "$WORK/$APPIMAGE_NAME.sig" ] || { echo "assinatura não foi gerada" >&2; exit 1; }

mv -- "$WORK/$APPIMAGE_NAME" "$APPIMAGE"
mv -- "$WORK/$APPIMAGE_NAME.sig" "$APPIMAGE.sig"
echo "pronto: $APPIMAGE"
