#!/usr/bin/env bash
# Assina o APK de release: sign-apk.sh <entrada.apk> <saida.apk>
# Troca a assinatura de teste que o build do Flutter deixa pela da keystore.
# Roda num job sem código do app (build-mobile.yml). Sem algum dos quatro
# segredos, falha em vez de deixar passar um APK com a chave de teste.
set -euo pipefail

entrada=$1
saida=$2

for nome in KEYSTORE_BASE64 KEYSTORE_PASSWORD KEY_ALIAS KEY_PASSWORD; do
  if [ -z "${!nome:-}" ]; then
    echo "::error::segredo $nome ausente: o APK não foi assinado" >&2
    exit 1
  fi
done

apksigner=$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -1)/apksigner

keystore=$(mktemp "${RUNNER_TEMP:-/tmp}/keystore.XXXXXX")
trap 'rm -f "$keystore"' EXIT
printf '%s' "$KEYSTORE_BASE64" | base64 --decode > "$keystore"

# As senhas vão por variável de ambiente, nunca pela linha de comando.
"$apksigner" sign \
  --ks "$keystore" \
  --ks-key-alias "$KEY_ALIAS" \
  --ks-pass env:KEYSTORE_PASSWORD \
  --key-pass env:KEY_PASSWORD \
  --v4-signing-enabled false \
  --out "$saida" \
  "$entrada"

"$apksigner" verify --print-certs "$saida"
