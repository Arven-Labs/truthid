#!/usr/bin/env bash
# Assina o APK de release: sign-apk.sh <entrada.apk> <saida.apk> <sha256-esperado>
# Troca a assinatura de teste que o build do Flutter deixa pela da keystore.
# Roda num job sem código do app (build-mobile.yml). Sem algum dos quatro
# segredos ou sem o certificado esperado, falha em vez de deixar passar um APK
# com a chave de teste ou com outra chave.
set -euo pipefail

if [ "$#" -lt 2 ]; then
  echo "::error::uso: sign-apk.sh <entrada.apk> <saida.apk> <sha256-esperado>" >&2
  exit 1
fi

entrada=$1
saida=$2
esperado=${3:-}

rm -f "$saida"

if [[ ! $esperado =~ ^[0-9a-f]{64}$ ]]; then
  echo "::error::certificado esperado ausente ou malformado: o APK não foi assinado" >&2
  exit 1
fi

for nome in KEYSTORE_BASE64 KEYSTORE_PASSWORD KEY_ALIAS KEY_PASSWORD; do
  if [ -z "${!nome:-}" ]; then
    echo "::error::segredo $nome ausente: o APK não foi assinado" >&2
    exit 1
  fi
done

tools=$(ls -d "$ANDROID_HOME"/build-tools/* | sort -V | tail -1)
apksigner="$tools/apksigner"

keystore=$(mktemp "${RUNNER_TEMP:-/tmp}/keystore.XXXXXX")
tmpdir=$(mktemp -d "$(dirname -- "$saida")/.sign-apk.XXXXXX")
temporario="$tmpdir/assinado.apk"
trap 'rm -f "$keystore" "$temporario"; rmdir "$tmpdir"' EXIT
printf '%s' "$KEYSTORE_BASE64" | base64 --decode > "$keystore"

# As senhas vão por variável de ambiente, nunca pela linha de comando.
"$apksigner" sign \
  --ks "$keystore" \
  --ks-key-alias "$KEY_ALIAS" \
  --ks-pass env:KEYSTORE_PASSWORD \
  --key-pass env:KEY_PASSWORD \
  --v4-signing-enabled false \
  --out "$temporario" \
  "$entrada"

if ! assinatura=$("$apksigner" verify --print-certs "$temporario"); then
  echo "::error::não foi possível verificar a assinatura: o APK não foi entregue" >&2
  exit 1
fi

certificados=$(printf '%s\n' "$assinatura" \
  | sed -nE 's/.*certificate SHA-256 digest: ([0-9a-f]{64})$/\1/p' \
  | sort -u)
if [ -z "$certificados" ]; then
  echo "::error::a verificação não informou certificado: o APK não foi entregue" >&2
  exit 1
fi
if [ "$certificados" != "$esperado" ]; then
  echo "::error::certificado diferente do esperado: $certificados" >&2
  exit 1
fi

if ! "$tools/zipalign" -c -P 16 4 "$temporario"; then
  echo "::error::APK não está alinhado em páginas de 16 KB: o APK não foi entregue" >&2
  exit 1
fi

mv -- "$temporario" "$saida"
