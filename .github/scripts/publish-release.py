#!/usr/bin/env python3
"""Sobe arquivos para a release da tag (P172).

Usado pelo build.yml (publish) e pelo build-mobile.yml (sign-release) para
que os dois achem/criem a mesma release de forma determinística: lista
`GET /releases` (que inclui rascunhos, ao contrário de /releases/tags/{tag}),
cria o rascunho se não existir e, para cada arquivo, substitui só o asset de
mesmo nome (os outros — em especial o APK do mobile — não são tocados).
Substitui o softprops/action-gh-release, que procurava o rascunho por
/releases/tags/{tag} e dependia de criar+apagar um rascunho duplicado.

Se a release da tag já estiver publicada, atualiza os assets dela (mesmo
comportamento do softprops/tauri-action anteriores; releases do repo não são
imutáveis). Depende do `gh` CLI no runner; o token vem de GH_TOKEN/GITHUB_TOKEN.

Uso: publish-release.py <arquivo>...
Env: REPO (dono/repo), TAG (ex.: v2.2.12), RELEASE_NAME (padrão: TruthID <tag>).
O token vem do `gh` (GH_TOKEN/GITHUB_TOKEN).
"""
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.parse import quote, unquote


def gh(args, input_file=None):
    cmd = ["gh", "api", *args]
    if input_file is not None:
        cmd += ["--input", str(input_file)]
    r = subprocess.run(cmd, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError(
            f"gh api falhou ({r.returncode}): {' '.join(cmd[2:])}\n{r.stderr.strip()}"
        )
    return r.stdout


def lista_releases(repo: str):
    releases = []
    page = 1
    while True:
        saida = gh([f"repos/{repo}/releases?per_page=100&page={page}"])
        lote = json.loads(saida)
        releases.extend(lote)
        if len(lote) < 100:
            return releases
        page += 1


def asset_list(repo: str, release_id: int):
    assets = []
    page = 1
    while True:
        saida = gh(
            [
                f"repos/{repo}/releases/{release_id}/assets?per_page=100&page={page}"
            ]
        )
        lote = json.loads(saida)
        assets.extend(lote)
        if len(lote) < 100:
            return assets
        page += 1


def acha_ou_cria_rascunho(repo: str, tag: str, nome: str):
    def do_tag():
        return [r for r in lista_releases(repo) if r.get("tag_name") == tag]

    candidatos = do_tag()
    if len(candidatos) > 1:
        ids = ", ".join(str(r.get("id")) for r in candidatos)
        raise RuntimeError(
            f"mais de uma release para a tag {tag}: ids {ids} (nada foi alterado)"
        )
    if candidatos:
        return candidatos[0]

    corpo = {"tag_name": tag, "name": nome, "draft": False}
    with tempfile.NamedTemporaryFile(
        "w", suffix=".json", delete=False, encoding="utf-8"
    ) as f:
        json.dump(corpo, f)
        caminho = f.name
    try:
        saida = gh(
            ["--method", "POST", f"repos/{repo}/releases"], input_file=caminho
        )
        return json.loads(saida)
    except RuntimeError as err:
        # Corrida: outro fluxo criou entre o GET e o POST. Relê uma vez.
        candidatos = do_tag()
        if len(candidatos) == 1:
            return candidatos[0]
        raise RuntimeError(f"não consegui criar a release {tag}: {err}")
    finally:
        os.unlink(caminho)


def main() -> int:
    repo = os.environ["REPO"]
    tag = os.environ["TAG"]
    nome = os.environ.get("RELEASE_NAME") or f"TruthID {tag}"
    arquivos = [Path(a) for a in sys.argv[1:]]
    if not arquivos:
        print("uso: publish-release.py <arquivo>...", file=sys.stderr)
        return 1

    vistos = set()
    for p in arquivos:
        if not p.is_file():
            print(f"arquivo ausente: {p}", file=sys.stderr)
            return 1
        if p.name in vistos:
            print(f"basename duplicado: {p.name}", file=sys.stderr)
            return 1
        vistos.add(p.name)

    try:
        release = acha_ou_cria_rascunho(repo, tag, nome)
        release_id = release["id"]
        assets = asset_list(repo, release_id)
        por_nome = {a["name"]: a for a in assets}
        for p in sorted(arquivos, key=lambda x: x.name):
            existente = por_nome.get(p.name)
            if existente is not None:
                gh(
                    [
                        "--method",
                        "DELETE",
                        f"repos/{repo}/releases/assets/{existente['id']}",
                    ]
                )
            url = (
                f"https://uploads.github.com/repos/{repo}/releases/"
                f"{release_id}/assets?name={quote(p.name, safe='')}"
            )
            gh(
                [
                    "--method",
                    "POST",
                    "-H",
                    "Content-Type: application/octet-stream",
                    url,
                ],
                input_file=p,
            )
            print(f"enviado: {p.name}")
    except (RuntimeError, KeyError) as err:
        print(f"publish-release: {err}", file=sys.stderr)
        return 1
    print(f"publish-release: release {release_id} ({tag}) com {len(arquivos)} arquivos")
    return 0


if __name__ == "__main__":
    sys.exit(main())
