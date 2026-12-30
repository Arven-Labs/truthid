#!/usr/bin/env python3
"""Gera o latest.json do updater do Desktop a partir dos .sig validados (P172).

O tauri-action só gerava esse arquivo quando ele próprio subia os assets para
a release. Como o job de build não tem mais contents: write, o job publish
monta o manifesto com as mesmas chaves e a mesma preferência do action
(conferido no release v2.2.12):
  <os>-<arch>           principal (linux: AppImage; windows: msi; macos: app.tar.gz)
  <os>-<arch>-<bundle>  uma entrada por instalador.

Env: DIST_DIR (pasta com os assets já validados), TAG (ex.: v2.2.12),
REPO (dono/repo), TAURI_CONF (tauri.conf.json do repo; a versão do app precisa
bater com a tag, como o tauri-action fazia). Escreve DIST_DIR/latest.json; sai
diferente de zero sem gravar se faltar assinatura, arquivo base ou sistema,
se a assinatura for vazia/inválida, se a arch for desconhecida ou se a versão
divergir da tag.
"""
import base64
import json
import os
import sys
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote

# Mesmo mapeamento do upload-version-json.ts do tauri-action.
ARCH_MAP = {
    "amd64": "x86_64",
    "x86_64": "x86_64",
    "x64": "x86_64",
    "x86": "i686",
    "i386": "i686",
    "i686": "i686",
    "arm": "armv7",
    "arm64": "aarch64",
    "aarch64": "aarch64",
    "universal": "universal",
}

# Prioridade da assinatura principal por bundle: appimage não-zipado, msi antes
# de nsis e app no macOS; deb/rpm só aparecem como entrada própria.
PRIMARY_PRIORITY = {
    "appimage": 100,
    "msi": 100,
    "nsis": 101,
    "app": 100,
    "deb": 0,
    "rpm": 0,
}


def normaliza_arch(token: str, name: str):
    if token not in ARCH_MAP:
        raise ValueError(f"arch desconhecida '{token}' em {name}")
    return ARCH_MAP[token]


def parse_artifact(name: str):
    """Devolve (os, arch, bundle) do nome do asset base (sem .sig)."""
    if name.endswith(".AppImage"):
        stem = name[: -len(".AppImage")]
        arch = stem.rsplit("_", 1)[-1]
        return "linux", normaliza_arch(arch, name), "appimage"
    if name.endswith(".deb"):
        stem = name[: -len(".deb")]
        arch = stem.rsplit("_", 1)[-1]
        return "linux", normaliza_arch(arch, name), "deb"
    if name.endswith(".rpm"):
        stem = name[: -len(".rpm")]
        arch = stem.rsplit(".", 1)[-1]
        return "linux", normaliza_arch(arch, name), "rpm"
    if name.endswith(".msi"):
        stem = name[: -len(".msi")]
        partes = stem.split("_")
        if len(partes) < 3:
            raise ValueError(f"MSI sem arch no nome: {name}")
        arch = partes[-2]
        return "windows", normaliza_arch(arch, name), "msi"
    if name.endswith("-setup.exe"):
        stem = name[: -len("-setup.exe")]
        arch = stem.rsplit("_", 1)[-1]
        return "windows", normaliza_arch(arch, name), "nsis"
    if name.endswith(".app.tar.gz"):
        stem = name[: -len(".app.tar.gz")]
        if "_" not in stem:
            raise ValueError(f"app.tar.gz sem arch no nome: {name}")
        arch = stem.rsplit("_", 1)[-1]
        return "darwin", normaliza_arch(arch, name), "app"
    raise ValueError(f"tipo de artefato desconhecido: {name}")


def ler_assinatura(sig_path: Path) -> str:
    bruto = sig_path.read_bytes().decode("utf-8")
    conteudo = bruto.strip()
    if not conteudo:
        raise ValueError("assinatura vazia")
    try:
        base64.b64decode(conteudo, validate=True)
    except Exception as err:
        raise ValueError(f"assinatura não é base64 válida: {err}")
    return bruto


def main() -> int:
    dist = Path(os.environ["DIST_DIR"])
    tag = os.environ["TAG"]
    repo = os.environ["REPO"]
    conf_path = Path(
        os.environ.get("TAURI_CONF", "desktop/src-tauri/tauri.conf.json")
    )

    try:
        version = json.loads(conf_path.read_text(encoding="utf-8"))["version"]
    except Exception as err:
        print(f"não consegui ler version de {conf_path}: {err}", file=sys.stderr)
        return 1
    tag_version = tag[1:] if tag.startswith("v") else tag
    if tag_version != version:
        print(
            f"tag {tag} não bate com a versão {version} de {conf_path}",
            file=sys.stderr,
        )
        return 1

    sigs = sorted(dist.glob("*.sig"))
    if not sigs:
        print(f"nenhuma assinatura .sig em {dist}", file=sys.stderr)
        return 1

    entradas = []
    for sig_path in sigs:
        base_name = sig_path.name[: -len(".sig")]
        base_path = dist / base_name
        if not base_path.is_file():
            print(
                f"{sig_path.name} sem arquivo base {base_name} em {dist}",
                file=sys.stderr,
            )
            return 1
        try:
            os_name, arch, bundle = parse_artifact(base_name)
            assinatura = ler_assinatura(sig_path)
        except ValueError as err:
            print(f"{sig_path.name}: {err}", file=sys.stderr)
            return 1
        entradas.append((os_name, arch, bundle, base_name, assinatura))

    for os_name in ("linux", "windows", "darwin"):
        if not any(e[0] == os_name for e in entradas):
            print(
                f"nenhuma assinatura para {os_name} em {dist}", file=sys.stderr
            )
            return 1

    url_base = (
        f"https://github.com/{repo}/releases/download/{quote(tag, safe='')}/"
    )
    platforms = {}
    for os_name, arch, bundle, base_name, assinatura in sorted(entradas):
        chave = f"{os_name}-{arch}-{bundle}"
        if chave in platforms:
            print(f"duas assinaturas para {chave} em {dist}", file=sys.stderr)
            return 1
        platforms[chave] = {
            "signature": assinatura,
            "url": url_base + quote(base_name, safe=""),
        }

    for os_name, arch in sorted({(e[0], e[1]) for e in entradas}):
        candidatas = [
            e for e in entradas if e[0] == os_name and e[1] == arch
        ]
        maior = max(PRIMARY_PRIORITY[e[2]] for e in candidatas)
        principais = [e for e in candidatas if PRIMARY_PRIORITY[e[2]] == maior]
        if len(principais) != 1:
            nomes = ", ".join(e[3] for e in principais)
            print(
                f"ambiguidade na assinatura principal de {os_name}-{arch}: {nomes}",
                file=sys.stderr,
            )
            return 1
        _, _, _, base_name, assinatura = principais[0]
        platforms[f"{os_name}-{arch}"] = {
            "signature": assinatura,
            "url": url_base + quote(base_name, safe=""),
        }

    data = {
        "version": version,
        "notes": "",
        "pub_date": datetime.now(timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z"),
        "platforms": platforms,
    }
    destino = dist / "latest.json"
    tmp = dist / "latest.json.tmp"
    tmp.write_text(json.dumps(data, indent=2), encoding="utf-8")
    os.replace(tmp, destino)
    print(f"latest.json: {len(platforms)} entradas ({version})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
