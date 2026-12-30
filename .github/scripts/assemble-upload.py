#!/usr/bin/env python3
"""Valida e monta a pasta de upload do publish (P172).

Os jobs build/build-extension rodam npm/cargo (código não confiável) e o
artifact pode conter qualquer arquivo que eles plantarem. O publish tem
contents: write e sobe para o rascunho da release, então não pode subir
`dist/*` inteiro: aqui cada arquivo é conferido contra a allowlist do que o
build.yml gera, por origem, com par base/.sig e sem duplicata entre artifacts.

Uso: assemble-upload.py <download_dir> <upload_dir>
Layout: download/desktop/<desktop-*>/<arquivo> e download/extension/<arquivo>.
"""
import re
import shutil
import sys
from pathlib import Path

VERSION = r"[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?"
DESKTOP_ALLOW = [
    re.compile(rf"TruthID_{VERSION}_(?:amd64|arm64)\.(?:AppImage|deb)(?:\.sig)?"),
    re.compile(
        rf"TruthID-{VERSION}-[0-9]+\.(?:x86_64|aarch64)\.rpm(?:\.sig)?"
    ),
    re.compile(
        rf"TruthID_{VERSION}_(?:x64|arm64)_[A-Za-z-]+\.msi(?:\.sig)?"
    ),
    re.compile(rf"TruthID_{VERSION}_(?:x64|arm64)-setup\.exe(?:\.sig)?"),
    re.compile(rf"TruthID_{VERSION}_(?:aarch64|x64|amd64)\.dmg"),
    re.compile(
        r"TruthID_(?:x64|aarch64|universal)\.app\.tar\.gz(?:\.sig)?"
    ),
]
EXTENSION_ALLOW = re.compile(
    r"truthid-vault-extension-[0-9A-Za-z._-]+\.zip"
)


def main() -> int:
    if len(sys.argv) != 3:
        print(
            "uso: assemble-upload.py <download_dir> <upload_dir>",
            file=sys.stderr,
        )
        return 1
    download = Path(sys.argv[1])
    upload = Path(sys.argv[2])
    desktop_root = download / "desktop"
    ext_root = download / "extension"
    try:
        if not desktop_root.is_dir():
            raise ValueError(f"pasta ausente: {desktop_root}")
        if not ext_root.is_dir():
            raise ValueError(f"pasta ausente: {ext_root}")

        desktop_dirs = []
        for p in sorted(desktop_root.iterdir()):
            if p.is_symlink() or not p.is_dir() or not p.name.startswith("desktop-"):
                raise ValueError(f"entrada inesperada em {desktop_root}: {p.name}")
            desktop_dirs.append(p)
        if not desktop_dirs:
            raise ValueError(f"nenhum artifact desktop-* em {desktop_root}")

        vistos = {}

        def junta(origem: Path, nome: str, destino: list):
            if nome in vistos:
                raise ValueError(
                    f"basename duplicado {nome}: {vistos[nome]} e {origem}"
                )
            vistos[nome] = origem
            destino.append(origem)

        desktop = []
        for d in desktop_dirs:
            for p in sorted(d.iterdir()):
                if p.is_symlink() or not p.is_file():
                    raise ValueError(f"entrada não é arquivo regular: {p}")
                if not any(rx.fullmatch(p.name) for rx in DESKTOP_ALLOW):
                    raise ValueError(
                        f"arquivo fora da allowlist do desktop: {p.name}"
                    )
                junta(p, p.name, desktop)

        # Base e .sig andam juntos; o .dmg é o único instalador sem .sig.
        nomes = {p.name for p in desktop}
        for p in desktop:
            if p.name.endswith(".sig"):
                base = p.name[: -len(".sig")]
                if base not in nomes:
                    raise ValueError(f"assinatura sem arquivo base: {p.name}")
            elif not p.name.endswith(".dmg"):
                if f"{p.name}.sig" not in nomes:
                    raise ValueError(f"arquivo sem assinatura .sig: {p.name}")

        extension = []
        for p in sorted(ext_root.iterdir()):
            if p.is_symlink() or not p.is_file():
                raise ValueError(f"entrada não é arquivo regular: {p}")
            if not EXTENSION_ALLOW.fullmatch(p.name):
                raise ValueError(
                    f"arquivo fora da allowlist da extensão: {p.name}"
                )
            junta(p, p.name, extension)
        if not extension:
            raise ValueError(f"nenhum zip da extensão em {ext_root}")

        upload.mkdir(parents=True, exist_ok=True)
        for p in desktop + extension:
            shutil.copyfile(p, upload / p.name)
            print(f"upload: {p.name} <- {p}")
        print(
            f"assemble-upload: {len(desktop) + len(extension)} arquivos validados"
        )
        return 0
    except ValueError as err:
        print(f"assemble-upload: {err}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
