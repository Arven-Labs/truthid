#!/usr/bin/env python3
"""Testes temporários do P172 (scripts do build.yml/build-mobile.yml). Removido antes do merge."""
import base64
import json
import os
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / ".github" / "scripts"
GEN = SCRIPTS / "gen-latest-json.py"
ASSEMBLE = SCRIPTS / "assemble-upload.py"
PUBLISH = SCRIPTS / "publish-release.py"
STAGE = SCRIPTS / "stage-artifacts.mjs"
FIX = SCRIPTS / "fix-appimage.sh"

APPIMAGETOOL_URL = "https://github.com/AppImage/appimagetool/releases/download/1.9.1/appimagetool-x86_64.AppImage"
APPIMAGETOOL_SHA256 = "ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0"

PNG_1X1 = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII="
)


def write_bytes(path: Path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    if isinstance(content, str):
        content = content.encode()
    path.write_bytes(content)


def b64(text: str) -> str:
    return base64.b64encode(text.encode()).decode()


class GenLatestJsonTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.dist = self.base / "dist"
        self.dist.mkdir()
        self.conf = self.base / "tauri.conf.json"
        self.set_conf("2.2.12")
        self.assinaturas = {
            "TruthID_2.2.12_amd64.AppImage.sig": b64("sig-appimage") + "\n",
            "TruthID_2.2.12_amd64.deb.sig": b64("sig-deb"),
            "TruthID-2.2.12-1.x86_64.rpm.sig": b64("sig-rpm"),
            "TruthID_2.2.12_x64_en-US.msi.sig": b64("sig-msi"),
            "TruthID_2.2.12_x64-setup.exe.sig": b64("sig-exe"),
            "TruthID_aarch64.app.tar.gz.sig": b64("sig-app"),
        }
        self.arquivos = {
            "TruthID_2.2.12_amd64.AppImage": b"bin-appimage",
            "TruthID_2.2.12_amd64.deb": b"bin-deb",
            "TruthID-2.2.12-1.x86_64.rpm": b"bin-rpm",
            "TruthID_2.2.12_x64_en-US.msi": b"bin-msi",
            "TruthID_2.2.12_x64-setup.exe": b"bin-exe",
            "TruthID_aarch64.app.tar.gz": b"bin-app",
            "TruthID_2.2.12_aarch64.dmg": b"bin-dmg",
            "truthid-vault-extension-2.2.12-chrome.zip": b"bin-ext",
        }
        for nome, conteudo in {**self.arquivos, **self.assinaturas}.items():
            write_bytes(self.dist / nome, conteudo)

    def tearDown(self):
        self.tmp.cleanup()

    def set_conf(self, version):
        self.conf.write_text(json.dumps({"version": version}))

    def run_gen(self, tag="v2.2.12", repo="Arven-Labs/truthid"):
        env = os.environ.copy()
        env.update(
            {
                "DIST_DIR": str(self.dist),
                "TAG": tag,
                "REPO": repo,
                "TAURI_CONF": str(self.conf),
            }
        )
        return subprocess.run(
            ["python3", str(GEN)], env=env, capture_output=True, text=True
        )

    def expected_url(self, name, tag="v2.2.12", repo="Arven-Labs/truthid"):
        return f"https://github.com/{repo}/releases/download/{tag}/{name}"

    def test_gera_manifesto_com_as_nove_plataformas(self):
        r = self.run_gen()
        self.assertEqual(r.returncode, 0, r.stderr)
        data = json.loads((self.dist / "latest.json").read_text())
        url = self.expected_url

        def entry(nome, assinatura):
            return {"signature": assinatura, "url": url(nome)}

        appimage_sig = self.assinaturas["TruthID_2.2.12_amd64.AppImage.sig"]
        self.assertEqual(data["version"], "2.2.12")
        self.assertEqual(data["notes"], "")
        self.assertEqual(
            data["platforms"],
            {
                "windows-x86_64": entry(
                    "TruthID_2.2.12_x64_en-US.msi", b64("sig-msi")
                ),
                "windows-x86_64-msi": entry(
                    "TruthID_2.2.12_x64_en-US.msi", b64("sig-msi")
                ),
                "windows-x86_64-nsis": entry(
                    "TruthID_2.2.12_x64-setup.exe", b64("sig-exe")
                ),
                "darwin-aarch64": entry(
                    "TruthID_aarch64.app.tar.gz", b64("sig-app")
                ),
                "darwin-aarch64-app": entry(
                    "TruthID_aarch64.app.tar.gz", b64("sig-app")
                ),
                "linux-x86_64": entry(
                    "TruthID_2.2.12_amd64.AppImage", appimage_sig
                ),
                "linux-x86_64-appimage": entry(
                    "TruthID_2.2.12_amd64.AppImage", appimage_sig
                ),
                "linux-x86_64-deb": entry(
                    "TruthID_2.2.12_amd64.deb", b64("sig-deb")
                ),
                "linux-x86_64-rpm": entry(
                    "TruthID-2.2.12-1.x86_64.rpm", b64("sig-rpm")
                ),
            },
        )
        self.assertEqual(
            data["platforms"]["linux-x86_64"]["signature"], appimage_sig
        )

    def test_pub_date_e_iso_utc_com_milissegundos(self):
        r = self.run_gen()
        self.assertEqual(r.returncode, 0, r.stderr)
        data = json.loads((self.dist / "latest.json").read_text())
        self.assertRegex(
            data["pub_date"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$"
        )

    def test_url_e_versao_vem_da_tag_e_do_repo(self):
        self.set_conf("9.8.7")
        r = self.run_gen(tag="v9.8.7", repo="Outro/Repo")
        self.assertEqual(r.returncode, 0, r.stderr)
        data = json.loads((self.dist / "latest.json").read_text())
        self.assertEqual(data["version"], "9.8.7")
        prefixo = "https://github.com/Outro/Repo/releases/download/v9.8.7/"
        self.assertEqual(len(data["platforms"]), 9)
        for chave, valor in data["platforms"].items():
            self.assertTrue(valor["url"].startswith(prefixo), (chave, valor))
            self.assertNotIn("v2.2.12", valor["url"], chave)

    def test_versao_da_tag_diferente_do_tauri_conf_falha(self):
        r = self.run_gen(tag="v2.2.13")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("v2.2.13", r.stderr)
        self.assertIn("2.2.12", r.stderr)
        self.assertFalse((self.dist / "latest.json").exists())

    def test_windows_sem_msi_usa_nsis_como_primaria(self):
        (self.dist / "TruthID_2.2.12_x64_en-US.msi").unlink()
        (self.dist / "TruthID_2.2.12_x64_en-US.msi.sig").unlink()
        r = self.run_gen()
        self.assertEqual(r.returncode, 0, r.stderr)
        p = json.loads((self.dist / "latest.json").read_text())["platforms"]
        self.assertEqual(
            p["windows-x86_64"]["url"],
            self.expected_url("TruthID_2.2.12_x64-setup.exe"),
        )
        self.assertEqual(
            p["windows-x86_64-nsis"]["url"],
            self.expected_url("TruthID_2.2.12_x64-setup.exe"),
        )
        self.assertNotIn("windows-x86_64-msi", p)

    def test_sem_assinatura_de_um_sistema_falha_sem_gravar(self):
        for nome in list(self.dist.glob("*.sig")):
            if "x64" in nome.name:
                nome.unlink()
        r = self.run_gen()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("windows", r.stderr.lower())
        self.assertFalse((self.dist / "latest.json").exists())

    def test_assinatura_sem_arquivo_base_falha(self):
        (self.dist / "TruthID_2.2.12_amd64.deb").unlink()
        r = self.run_gen()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("TruthID_2.2.12_amd64.deb", r.stderr)
        self.assertFalse((self.dist / "latest.json").exists())

    def test_assinatura_de_nome_desconhecido_falha(self):
        write_bytes(self.dist / "Coisa_estranha", b"x")
        write_bytes(self.dist / "Coisa_estranha.sig", b64("x").encode())
        r = self.run_gen()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("Coisa_estranha.sig", r.stderr)
        self.assertFalse((self.dist / "latest.json").exists())

    def test_assinatura_vazia_falha(self):
        write_bytes(self.dist / "TruthID_2.2.12_amd64.deb.sig", b"")
        r = self.run_gen()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("vazia", r.stderr)
        self.assertFalse((self.dist / "latest.json").exists())

    def test_assinatura_invalida_falha(self):
        write_bytes(self.dist / "TruthID_2.2.12_amd64.deb.sig", b"nao-e-base64!!!")
        r = self.run_gen()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("base64", r.stderr)
        self.assertFalse((self.dist / "latest.json").exists())

    def test_arch_desconhecida_falha(self):
        write_bytes(self.dist / "TruthID_2.2.12_riscv64.deb", b"bin")
        write_bytes(self.dist / "TruthID_2.2.12_riscv64.deb.sig", b64("x").encode())
        r = self.run_gen()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("riscv64", r.stderr)
        self.assertFalse((self.dist / "latest.json").exists())

    def test_sem_nenhuma_assinatura_falha(self):
        for p in list(self.dist.glob("*.sig")):
            p.unlink()
        r = self.run_gen()
        self.assertNotEqual(r.returncode, 0)
        self.assertFalse((self.dist / "latest.json").exists())

    def test_duas_assinaturas_para_o_mesmo_bundle_falham(self):
        write_bytes(self.dist / "Outro_2.2.12_amd64.deb", b"bin")
        write_bytes(self.dist / "Outro_2.2.12_amd64.deb.sig", b64("outra").encode())
        r = self.run_gen()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("linux-x86_64-deb", r.stderr)
        self.assertFalse((self.dist / "latest.json").exists())

    def test_ambiguidade_na_primaria_falha(self):
        (self.dist / "TruthID_2.2.12_amd64.AppImage").unlink()
        (self.dist / "TruthID_2.2.12_amd64.AppImage.sig").unlink()
        r = self.run_gen()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("ambiguidade", r.stderr.lower())
        self.assertFalse((self.dist / "latest.json").exists())


class AssembleUploadTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.download = self.base / "download"
        self.upload = self.base / "upload"
        self.conf = self.base / "tauri.conf.json"
        self.conf.write_text(json.dumps({"version": "2.2.12"}))
        self.linux = self.download / "desktop" / "desktop-ubuntu-22.04"
        self.win = self.download / "desktop" / "desktop-windows-latest"
        self.mac = self.download / "desktop" / "desktop-macos-latest"
        self.ext = self.download / "extension"
        for d in (self.linux, self.win, self.mac, self.ext):
            d.mkdir(parents=True)
        self.arquivos = {
            self.linux / "TruthID_2.2.12_amd64.AppImage": b"appimage",
            self.linux / "TruthID_2.2.12_amd64.AppImage.sig": b"sig-a",
            self.linux / "TruthID_2.2.12_amd64.deb": b"deb",
            self.linux / "TruthID_2.2.12_amd64.deb.sig": b"sig-d",
            self.linux / "TruthID-2.2.12-1.x86_64.rpm": b"rpm",
            self.linux / "TruthID-2.2.12-1.x86_64.rpm.sig": b"sig-r",
            self.win / "TruthID_2.2.12_x64_en-US.msi": b"msi",
            self.win / "TruthID_2.2.12_x64_en-US.msi.sig": b"sig-m",
            self.win / "TruthID_2.2.12_x64-setup.exe": b"exe",
            self.win / "TruthID_2.2.12_x64-setup.exe.sig": b"sig-e",
            self.mac / "TruthID_2.2.12_aarch64.dmg": b"dmg",
            self.mac / "TruthID_aarch64.app.tar.gz": b"app",
            self.mac / "TruthID_aarch64.app.tar.gz.sig": b"sig-app",
            self.ext / "truthid-vault-extension-2.2.12-chrome.zip": b"zip",
        }
        for p, c in self.arquivos.items():
            write_bytes(p, c)

    def tearDown(self):
        self.tmp.cleanup()

    def run_assemble(self):
        env = os.environ.copy()
        env["TAURI_CONF"] = str(self.conf)
        return subprocess.run(
            ["python3", str(ASSEMBLE), str(self.download), str(self.upload)],
            env=env,
            capture_output=True,
            text=True,
        )

    def test_copia_todos_os_arquivos_da_allowlist(self):
        r = self.run_assemble()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(
            sorted(p.name for p in self.upload.iterdir()),
            sorted(p.name for p in self.arquivos),
        )
        for p, c in self.arquivos.items():
            self.assertEqual((self.upload / p.name).read_bytes(), c)

    def test_rejeita_apk_do_mobile_plantado_no_desktop(self):
        write_bytes(self.linux / "app-release.apk", b"apk-falso")
        write_bytes(self.linux / "app-release.apk.sig", b"sig-falso")
        r = self.run_assemble()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("app-release.apk", r.stderr)
        self.assertIn("allowlist", r.stderr)
        self.assertFalse(self.upload.exists())

    def test_rejeita_apk_do_mobile_plantado_na_extensao(self):
        write_bytes(self.ext / "app-release.apk", b"apk-falso")
        r = self.run_assemble()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("app-release.apk", r.stderr)
        self.assertIn("allowlist", r.stderr)
        self.assertFalse(self.upload.exists())

    def test_rejeita_arquivo_desconhecido_no_desktop(self):
        write_bytes(self.linux / "TruthID_2.2.12_amd64.exe", b"exe")
        r = self.run_assemble()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("TruthID_2.2.12_amd64.exe", r.stderr)
        self.assertFalse(self.upload.exists())

    def test_rejeita_sig_sem_arquivo_base(self):
        (self.linux / "TruthID_2.2.12_amd64.deb").unlink()
        r = self.run_assemble()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("TruthID_2.2.12_amd64.deb.sig", r.stderr)
        self.assertFalse(self.upload.exists())

    def test_rejeita_arquivo_sem_sig(self):
        (self.win / "TruthID_2.2.12_x64_en-US.msi.sig").unlink()
        r = self.run_assemble()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("TruthID_2.2.12_x64_en-US.msi", r.stderr)
        self.assertFalse(self.upload.exists())

    def test_rejeita_basename_duplicado_entre_artifacts(self):
        # Mesmo nome válido em duas pastas do mesmo SO (a allowlist é por SO).
        outro = self.download / "desktop" / "desktop-ubuntu-24.04"
        write_bytes(outro / "TruthID_2.2.12_amd64.deb", b"outro")
        write_bytes(outro / "TruthID_2.2.12_amd64.deb.sig", b"sig")
        r = self.run_assemble()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("TruthID_2.2.12_amd64.deb", r.stderr)
        self.assertIn("duplicado", r.stderr)
        self.assertFalse(self.upload.exists())

    def test_rejeita_subpasta_dentro_do_artifact(self):
        (self.linux / "subpasta").mkdir()
        r = self.run_assemble()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("subpasta", r.stderr)
        self.assertFalse(self.upload.exists())

    def test_rejeita_nome_de_mac_na_pasta_linux(self):
        write_bytes(self.linux / "TruthID_2.2.12_aarch64.dmg", b"dmg")
        r = self.run_assemble()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("TruthID_2.2.12_aarch64.dmg", r.stderr)
        self.assertIn("linux", r.stderr)
        self.assertFalse(self.upload.exists())

    def test_rejeita_versao_do_nome_diferente_do_tauri_conf(self):
        write_bytes(self.linux / "TruthID_9.9.9_arm64.deb", b"deb")
        write_bytes(self.linux / "TruthID_9.9.9_arm64.deb.sig", b"sig")
        r = self.run_assemble()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("TruthID_9.9.9_arm64.deb", r.stderr)
        self.assertIn("linux", r.stderr)
        self.assertFalse(self.upload.exists())

    def test_rejeita_symlink_no_artifact(self):
        alvo = self.base / "fora.deb"
        alvo.write_bytes(b"deb")
        os.symlink(alvo, self.linux / "TruthID_2.2.12_arm64.deb")
        r = self.run_assemble()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("TruthID_2.2.12_arm64.deb", r.stderr)
        self.assertFalse(self.upload.exists())

    def test_rejeita_zip_de_extensao_com_versao_errada(self):
        (self.ext / "truthid-vault-extension-2.2.12-chrome.zip").unlink()
        write_bytes(
            self.ext / "truthid-vault-extension-9.9.9-chrome.zip", b"zip"
        )
        r = self.run_assemble()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("truthid-vault-extension-9.9.9-chrome.zip", r.stderr)
        self.assertFalse(self.upload.exists())

    def test_rejeita_segundo_zip_de_extensao(self):
        write_bytes(
            self.ext / "truthid-vault-extension-2.2.12-firefox.zip", b"zip2"
        )
        r = self.run_assemble()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("achei 2", r.stderr)
        self.assertFalse(self.upload.exists())

    def test_rejeita_artifact_com_nome_inesperado(self):
        (self.download / "desktop" / "outro-artifact").mkdir()
        r = self.run_assemble()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("outro-artifact", r.stderr)
        self.assertFalse(self.upload.exists())

    def test_sem_artifacts_falha(self):
        for d in list((self.download / "desktop").iterdir()):
            for p in d.iterdir():
                p.unlink()
            d.rmdir()
        r = self.run_assemble()
        self.assertNotEqual(r.returncode, 0)
        self.assertFalse(self.upload.exists())


FAKE_GH = r'''#!/usr/bin/env python3
import json, sys
from pathlib import Path
from urllib.parse import urlparse, parse_qs

state_path = Path(__import__("os").environ["FAKE_GH_STATE"])
state = json.loads(state_path.read_text())
state.setdefault("releases", [])
state.setdefault("assets", {})
state.setdefault("uploads", [])
state.setdefault("calls", [])

args = sys.argv[1:]
assert args[0] == "api", args
args = args[1:]
method = "GET"
input_file = None
pos = []
i = 0
while i < len(args):
    a = args[i]
    if a == "--method":
        method = args[i + 1]
        i += 2
    elif a == "-H":
        i += 2
    elif a == "--input":
        input_file = args[i + 1]
        i += 2
    else:
        pos.append(a)
        i += 1
endpoint = pos[0]


def save():
    state_path.write_text(json.dumps(state))


def next_id(key):
    return max([int(x) for x in state[key]] + [0]) + 1 if key == "assets" else 0


if endpoint.startswith("https://uploads.github.com/"):
    u = urlparse(endpoint)
    partes = u.path.strip("/").split("/")
    release_id = partes[4]
    name = parse_qs(u.query)["name"][0]
    content = Path(input_file).read_text()
    assets = state["assets"].setdefault(release_id, [])
    novo_id = max([a["id"] for a in assets] + [0]) + 1
    assets.append({"id": novo_id, "name": name, "content": content})
    state["uploads"].append(
        {"release_id": release_id, "name": name, "content": content}
    )
    state["calls"].append({"method": method, "upload": name})
    save()
    print(json.dumps({"id": novo_id, "name": name}))
elif "/releases/assets/" in endpoint and method == "DELETE":
    asset_id = int(endpoint.rsplit("/", 1)[1])
    for assets in state["assets"].values():
        antes = len(assets)
        assets[:] = [a for a in assets if a["id"] != asset_id]
        if len(assets) != antes:
            break
    state["calls"].append({"method": "DELETE", "asset_id": asset_id})
    save()
elif endpoint.split("?")[0].endswith("/assets"):
    release_id = endpoint.split("/")[-2]
    state["calls"].append({"method": "GET", "assets": release_id})
    save()
    print(json.dumps(state["assets"].get(release_id, [])))
elif endpoint.split("?")[0].endswith("/releases") and method == "POST":
    body = json.loads(Path(input_file).read_text())
    novo_id = max([r["id"] for r in state["releases"]] + [0]) + 1
    rel = {
        "id": novo_id,
        "tag_name": body["tag_name"],
        "name": body["name"],
        "draft": bool(body.get("draft")),
    }
    state["releases"].append(rel)
    state["assets"][str(novo_id)] = []
    state["calls"].append({"method": "POST", "create": body["tag_name"]})
    save()
    print(json.dumps(rel))
elif endpoint.split("?")[0].endswith("/releases") and method == "GET":
    page = int(parse_qs(urlparse(endpoint).query).get("page", ["1"])[0])
    state["calls"].append({"method": "GET", "releases": page})
    save()
    print(json.dumps(state["releases"] if page == 1 else []))
else:
    print(f"endpoint não fingido: {method} {endpoint}", file=sys.stderr)
    sys.exit(1)
'''


class PublishReleaseTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.bin = self.base / "bin"
        self.bin.mkdir()
        self.gh = self.bin / "gh"
        self.gh.write_text(FAKE_GH)
        self.gh.chmod(0o755)
        self.state_path = self.base / "state.json"
        self.state_path.write_text(
            json.dumps({"releases": [], "assets": {}, "uploads": [], "calls": []})
        )
        self.files = self.base / "files"
        self.files.mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def state(self):
        return json.loads(self.state_path.read_text())

    def run_publish(self, arquivos, tag="v1.2.3", repo="Test/Repo"):
        env = os.environ.copy()
        env.update(
            {
                "PATH": f"{self.bin}:{env['PATH']}",
                "FAKE_GH_STATE": str(self.state_path),
                "REPO": repo,
                "TAG": tag,
            }
        )
        return subprocess.run(
            ["python3", str(PUBLISH), *[str(a) for a in arquivos]],
            env=env,
            capture_output=True,
            text=True,
        )

    def test_cria_rascunho_e_sobe_os_arquivos(self):
        a = self.files / "a.txt"
        b = self.files / "b.sig"
        a.write_text("A")
        b.write_text("B")
        r = self.run_publish([a, b])
        self.assertEqual(r.returncode, 0, r.stderr)
        st = self.state()
        self.assertEqual(len(st["releases"]), 1)
        rel = st["releases"][0]
        self.assertEqual(rel["tag_name"], "v1.2.3")
        self.assertEqual(rel["name"], "TruthID v1.2.3")
        self.assertTrue(rel["draft"])
        uploads = {u["name"]: u["content"] for u in st["uploads"]}
        self.assertEqual(uploads, {"a.txt": "A", "b.sig": "B"})
        self.assertEqual(st["calls"][0], {"method": "GET", "releases": 1})
        self.assertIn({"method": "POST", "create": "v1.2.3"}, st["calls"])

    def test_reusa_rascunho_e_nao_toca_em_outro_asset(self):
        self.state_path.write_text(
            json.dumps(
                {
                    "releases": [
                        {
                            "id": 42,
                            "tag_name": "v1.2.3",
                            "name": "TruthID v1.2.3",
                            "draft": True,
                        }
                    ],
                    "assets": {
                        "42": [
                            {"id": 7, "name": "latest.json", "content": "velho"},
                            {"id": 8, "name": "app-release.apk", "content": "APK-BOM"},
                        ]
                    },
                    "uploads": [],
                    "calls": [],
                }
            )
        )
        novo = self.files / "latest.json"
        novo.write_text("novo")
        r = self.run_publish([novo])
        self.assertEqual(r.returncode, 0, r.stderr)
        st = self.state()
        self.assertEqual(len(st["releases"]), 1)
        lista = st["assets"]["42"]
        assets = {a["name"]: a for a in lista}
        self.assertEqual(len(lista), 2)
        self.assertEqual(assets["app-release.apk"]["id"], 8)
        self.assertEqual(assets["app-release.apk"]["content"], "APK-BOM")
        self.assertEqual(assets["latest.json"]["content"], "novo")
        self.assertNotIn(7, [a["id"] for a in lista])
        self.assertIn({"method": "DELETE", "asset_id": 7}, st["calls"])
        self.assertNotIn({"method": "DELETE", "asset_id": 8}, st["calls"])
        self.assertFalse(
            any("create" in c for c in st["calls"]), "não devia criar rascunho"
        )

    def test_dois_rascunhos_da_mesma_tag_falham_sem_alterar(self):
        self.state_path.write_text(
            json.dumps(
                {
                    "releases": [
                        {"id": 1, "tag_name": "v1.2.3", "name": "a", "draft": True},
                        {"id": 2, "tag_name": "v1.2.3", "name": "b", "draft": True},
                    ],
                    "assets": {"1": [], "2": []},
                    "uploads": [],
                    "calls": [],
                }
            )
        )
        a = self.files / "a.txt"
        a.write_text("A")
        r = self.run_publish([a])
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("v1.2.3", r.stderr)
        st = self.state()
        self.assertEqual(st["uploads"], [])
        self.assertEqual(len(st["releases"]), 2)

    def test_arquivo_ausente_falha_antes_de_chamar_gh(self):
        r = self.run_publish([self.files / "nao-existe.txt"])
        self.assertNotEqual(r.returncode, 0)
        self.assertEqual(self.state()["calls"], [])

    def test_basename_duplicado_falha_antes_de_chamar_gh(self):
        d1 = self.files / "um"
        d2 = self.files / "dois"
        d1.mkdir()
        d2.mkdir()
        (d1 / "ig.txt").write_text("1")
        (d2 / "ig.txt").write_text("2")
        r = self.run_publish([d1 / "ig.txt", d2 / "ig.txt"])
        self.assertNotEqual(r.returncode, 0)
        self.assertEqual(self.state()["calls"], [])

    def test_release_existente_publicada_e_reutilizada(self):
        self.state_path.write_text(
            json.dumps(
                {
                    "releases": [
                        {
                            "id": 9,
                            "tag_name": "v1.2.3",
                            "name": "TruthID v1.2.3",
                            "draft": False,
                        }
                    ],
                    "assets": {"9": []},
                    "uploads": [],
                    "calls": [],
                }
            )
        )
        a = self.files / "a.txt"
        a.write_text("A")
        r = self.run_publish([a])
        self.assertEqual(r.returncode, 0, r.stderr)
        st = self.state()
        self.assertEqual(len(st["releases"]), 1)
        self.assertEqual(st["uploads"][0]["release_id"], "9")
        self.assertFalse(any("create" in c for c in st["calls"]))


class StageArtifactsTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.base = Path(self.tmp.name)
        self.dest = self.base / "dist"

    def tearDown(self):
        self.tmp.cleanup()

    def run_stage(self, paths, platform_arch=None):
        env = os.environ.copy()
        env["ARTIFACT_PATHS"] = json.dumps(paths)
        if platform_arch is not None:
            env["STAGE_PLATFORM_ARCH"] = platform_arch
        return subprocess.run(
            ["node", str(STAGE), str(self.dest)],
            env=env,
            capture_output=True,
            text=True,
        )

    def test_copia_todos_os_artefatos_para_o_destino(self):
        a = self.base / "bundle" / "a.deb"
        b = self.base / "bundle" / "b.deb.sig"
        write_bytes(a, b"conteudo-a")
        write_bytes(b, b"conteudo-b")
        r = self.run_stage([str(a), str(b)])
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual((self.dest / "a.deb").read_bytes(), b"conteudo-a")
        self.assertEqual((self.dest / "b.deb.sig").read_bytes(), b"conteudo-b")

    def test_renomeia_app_tar_gz_com_a_arch_do_macos(self):
        macos = self.base / "macos"
        app = macos / "TruthID.app.tar.gz"
        sig = macos / "TruthID.app.tar.gz.sig"
        dmg = self.base / "dmg" / "TruthID_2.2.12_aarch64.dmg"
        write_bytes(app, b"app")
        write_bytes(sig, b"sig")
        write_bytes(dmg, b"dmg")
        r = self.run_stage([str(app), str(sig), str(dmg)], platform_arch="arm64")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue((self.dest / "TruthID_aarch64.app.tar.gz").exists())
        self.assertTrue((self.dest / "TruthID_aarch64.app.tar.gz.sig").exists())
        self.assertTrue((self.dest / "TruthID_2.2.12_aarch64.dmg").exists())
        self.assertFalse((self.dest / "TruthID.app.tar.gz").exists())

    def test_ignora_diretorio_app_no_macos(self):
        macos = self.base / "macos"
        appdir = macos / "TruthID.app"
        write_bytes(appdir / "Contents" / "Info.plist", b"plist")
        app = macos / "TruthID.app.tar.gz"
        sig = macos / "TruthID.app.tar.gz.sig"
        dmg = self.base / "dmg" / "TruthID_2.2.12_aarch64.dmg"
        write_bytes(app, b"app")
        write_bytes(sig, b"sig")
        write_bytes(dmg, b"dmg")
        r = self.run_stage(
            [str(dmg), str(appdir), str(app), str(sig)], platform_arch="arm64"
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(
            sorted(p.name for p in self.dest.iterdir()),
            [
                "TruthID_2.2.12_aarch64.dmg",
                "TruthID_aarch64.app.tar.gz",
                "TruthID_aarch64.app.tar.gz.sig",
            ],
        )

    def test_arch_padrao_x64_nao_vira_arm64(self):
        app = self.base / "macos" / "TruthID.app.tar.gz"
        write_bytes(app, b"app")
        r = self.run_stage([str(app)], platform_arch="x64")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue((self.dest / "TruthID_x64.app.tar.gz").exists())

    def test_nao_duplica_sufixo_quando_o_nome_ja_tem_a_arch(self):
        app = self.base / "macos" / "TruthID_aarch64.app.tar.gz"
        write_bytes(app, b"app")
        r = self.run_stage([str(app)], platform_arch="arm64")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue((self.dest / "TruthID_aarch64.app.tar.gz").exists())
        self.assertFalse((self.dest / "TruthID_aarch64_aarch64.app.tar.gz").exists())

    def test_arquivo_ausente_falha(self):
        r = self.run_stage([str(self.base / "nao-existe.deb")])
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("nao-existe.deb", r.stderr)

    def test_pasta_que_nao_e_app_no_macos_falha(self):
        outra = self.base / "outra-pasta"
        outra.mkdir()
        r = self.run_stage([str(outra)])
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("outra-pasta", r.stderr)

    def test_basename_duplicado_falha(self):
        a = self.base / "a" / "igual.deb"
        b = self.base / "b" / "igual.deb"
        write_bytes(a, b"um")
        write_bytes(b, b"dois")
        r = self.run_stage([str(a), str(b)])
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("igual.deb", r.stderr)

    def test_lista_vazia_ou_invalida_falha(self):
        for valor in ("", "[]", "{nao-json"):
            env = os.environ.copy()
            env["ARTIFACT_PATHS"] = valor
            r = subprocess.run(
                ["node", str(STAGE), str(self.dest)],
                env=env,
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(r.returncode, 0, valor)


class FixAppimageTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        base = Path(cls.tmp.name)
        cls.tool = base / "appimagetool"
        subprocess.run(
            ["curl", "-fsSL", APPIMAGETOOL_URL, "-o", str(cls.tool)], check=True
        )
        sha = subprocess.run(
            ["sha256sum", str(cls.tool)], check=True, capture_output=True, text=True
        ).stdout.split()[0]
        if sha != APPIMAGETOOL_SHA256:
            raise RuntimeError(f"appimagetool sha inesperado: {sha}")
        cls.tool.chmod(0o755)
        cls.com_wayland = cls._build_appimage(base, "com_wayland", True)
        cls.sem_wayland = cls._build_appimage(base, "sem_wayland", False)

    @classmethod
    def tearDownClass(cls):
        cls.tmp.cleanup()

    @classmethod
    def _build_appimage(cls, base: Path, nome: str, com_wayland: bool) -> Path:
        appdir = base / f"AppDir-{nome}"
        (appdir / "usr" / "bin").mkdir(parents=True)
        (appdir / "usr" / "lib").mkdir(parents=True)
        apprun = appdir / "AppRun"
        apprun.write_text("#!/bin/sh\nexit 0\n")
        apprun.chmod(0o755)
        (appdir / "TruthID.desktop").write_text(
            "[Desktop Entry]\nType=Application\nName=TruthID\nExec=AppRun\n"
            "Icon=truthid\nCategories=Utility;\nTerminal=false\n"
        )
        write_bytes(appdir / "truthid.png", PNG_1X1)
        write_bytes(appdir / "usr" / "bin" / "marker", b"marcador")
        if com_wayland:
            write_bytes(
                appdir / "usr" / "lib" / "libwayland-client.so.0", b"libwayland"
            )
        out = base / f"{nome}.AppImage"
        env = os.environ.copy()
        env["ARCH"] = "x86_64"
        subprocess.run(
            [
                str(cls.tool),
                "--appimage-extract-and-run",
                "--no-appstream",
                str(appdir),
                str(out),
            ],
            check=True,
            env=env,
            cwd=str(base),
        )
        out.chmod(0o755)
        return out

    def setUp(self):
        self.case = tempfile.TemporaryDirectory()
        self.base = Path(self.case.name)
        self.fake = self.base / "fake-tauri"
        self.fake.write_text(
            "#!/usr/bin/env bash\n"
            'echo "$@" >> "$FAKE_LOG"\n'
            'if [ -n "${FAKE_SIGNER_KEY:-}" ]; then printf "%s" '
            '"${TAURI_SIGNING_PRIVATE_KEY:-vazio}" > "$FAKE_SIGNER_KEY"; fi\n'
            'if [ "${FAKE_FAIL:-0}" = 1 ]; then exit 1; fi\n'
            '[ "$1" = signer ] && [ "$2" = sign ] || exit 2\n'
            "printf 'ASSINATURA-NOVA' > \"$3.sig\"\n"
        )
        self.fake.chmod(0o755)
        self.log = self.base / "chamadas.log"

    def tearDown(self):
        self.case.cleanup()

    def run_fix(self, appimage, fail=False):
        env = os.environ.copy()
        env.update(
            {
                "TAURI_BIN": str(self.fake),
                "FAKE_LOG": str(self.log),
                "FAKE_FAIL": "1" if fail else "0",
            }
        )
        cmd = ["bash", str(FIX)]
        if appimage is not None:
            cmd.append(str(appimage))
        return subprocess.run(cmd, env=env, capture_output=True, text=True)

    def preparar(self, fixture: Path) -> Path:
        alvo = self.base / "TruthID_2.2.12_amd64.AppImage"
        alvo.write_bytes(fixture.read_bytes())
        alvo.chmod(0o755)
        Path(str(alvo) + ".sig").write_text("ASSINATURA-ANTIGA")
        return alvo

    def test_remove_libwayland_e_assina_no_lugar(self):
        alvo = self.preparar(self.com_wayland)
        r = self.run_fix(alvo)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(
            Path(str(alvo) + ".sig").read_text(), "ASSINATURA-NOVA"
        )
        self.assertEqual(
            list(self.base.glob(".fix-appimage.*")), [], "sobrou pasta temporária"
        )
        extraido = self.base / "extraido"
        extraido.mkdir()
        subprocess.run(
            [str(alvo), "--appimage-extract"], cwd=str(extraido), check=True,
            capture_output=True,
        )
        root = extraido / "squashfs-root"
        self.assertTrue((root / "usr" / "bin" / "marker").exists())
        self.assertEqual(
            list(root.glob("usr/lib/libwayland-*")), [], "libwayland-* sobrou"
        )
        self.assertIn("signer sign", self.log.read_text())

    def test_sem_libwayland_nao_altera_nada_nem_assina(self):
        alvo = self.preparar(self.sem_wayland)
        antes = alvo.read_bytes()
        r = self.run_fix(alvo)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("nada a fazer", r.stdout)
        self.assertEqual(alvo.read_bytes(), antes)
        self.assertEqual(
            Path(str(alvo) + ".sig").read_text(), "ASSINATURA-ANTIGA"
        )
        self.assertFalse(self.log.exists())

    def test_falha_ao_assinar_preserva_original_e_sig(self):
        alvo = self.preparar(self.com_wayland)
        antes = alvo.read_bytes()
        r = self.run_fix(alvo, fail=True)
        self.assertNotEqual(r.returncode, 0)
        self.assertEqual(alvo.read_bytes(), antes)
        self.assertEqual(
            Path(str(alvo) + ".sig").read_text(), "ASSINATURA-ANTIGA"
        )
        self.assertIn("signer sign", self.log.read_text())

    def test_terceiros_nao_veem_a_chave_e_signer_ve(self):
        bin_fake = self.base / "bin"
        bin_fake.mkdir()
        env_log = self.base / "env.log"
        fake_tool_src = self.base / "appimagetool-fake"
        fake_tool_src.write_text(
            "#!/usr/bin/env bash\n"
            'if [ -n "${TAURI_SIGNING_PRIVATE_KEY:-}" ] || '
            '[ -n "${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}" ]; then '
            'echo "appimagetool:COM_CHAVE" >> "$FAKE_ENV_LOG"; else '
            'echo "appimagetool:sem" >> "$FAKE_ENV_LOG"; fi\n'
            'cp "$FAKE_FIXED_APPIMAGE" fixed.AppImage\n'
            "chmod +x fixed.AppImage\n"
        )
        fake_tool_src.chmod(0o755)
        fake_curl = bin_fake / "curl"
        fake_curl.write_text(
            "#!/usr/bin/env bash\n"
            'if [ -n "${TAURI_SIGNING_PRIVATE_KEY:-}" ] || '
            '[ -n "${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}" ]; then '
            'echo "curl:COM_CHAVE" >> "$FAKE_ENV_LOG"; else '
            'echo "curl:sem" >> "$FAKE_ENV_LOG"; fi\n'
            "out=''\n"
            'while [ $# -gt 0 ]; do '
            'if [ "$1" = "-o" ]; then out="$2"; shift 2; else shift; fi; done\n'
            'cp "$FAKE_APPIMAGETOOL_SRC" "$out"\n'
            'chmod +x "$out"\n'
        )
        fake_curl.chmod(0o755)
        # O appimagetool deste teste é um script; o sha256sum confere o hash
        # fixo do binário real, então aqui ele só consome a entrada e passa.
        fake_sha = bin_fake / "sha256sum"
        fake_sha.write_text("#!/usr/bin/env bash\ncat > /dev/null\nexit 0\n")
        fake_sha.chmod(0o755)
        alvo = self.base / "TruthID_2.2.7_amd64.AppImage"
        alvo.write_text(
            "#!/usr/bin/env bash\n"
            'if [ -n "${TAURI_SIGNING_PRIVATE_KEY:-}" ] || '
            '[ -n "${TAURI_SIGNING_PRIVATE_KEY_PASSWORD:-}" ]; then '
            'echo "runtime:COM_CHAVE" >> "$FAKE_ENV_LOG"; else '
            'echo "runtime:sem" >> "$FAKE_ENV_LOG"; fi\n'
            'if [ "${1:-}" = "--appimage-offset" ]; then echo 10; exit 0; fi\n'
            'if [ "${1:-}" = "--appimage-extract" ]; then '
            "mkdir -p squashfs-root/usr/lib squashfs-root/usr/bin; "
            "echo x > squashfs-root/usr/lib/libwayland-client.so.0; "
            "echo m > squashfs-root/usr/bin/marker; exit 0; fi\n"
            "exit 1\n"
        )
        alvo.chmod(0o755)
        Path(str(alvo) + ".sig").write_text("ASSINATURA-ANTIGA")
        signer_key = self.base / "signer-key.txt"
        env = os.environ.copy()
        env.update(
            {
                "TAURI_BIN": str(self.fake),
                "FAKE_LOG": str(self.log),
                "FAKE_FAIL": "0",
                "FAKE_SIGNER_KEY": str(signer_key),
                "FAKE_ENV_LOG": str(env_log),
                "FAKE_APPIMAGETOOL_SRC": str(fake_tool_src),
                "FAKE_FIXED_APPIMAGE": str(self.sem_wayland),
                "TAURI_SIGNING_PRIVATE_KEY": "segredo",
                "TAURI_SIGNING_PRIVATE_KEY_PASSWORD": "senha",
                "PATH": f"{bin_fake}:{env['PATH']}",
            }
        )
        r = subprocess.run(
            ["bash", str(FIX), str(alvo)], env=env, capture_output=True, text=True
        )
        self.assertEqual(r.returncode, 0, r.stderr)
        linhas = env_log.read_text().splitlines()
        self.assertEqual(len(linhas), 4, linhas)
        self.assertTrue(all(l.endswith(":sem") for l in linhas), linhas)
        self.assertEqual(signer_key.read_text(), "segredo")
        self.assertEqual(
            Path(str(alvo) + ".sig").read_text(), "ASSINATURA-NOVA"
        )

    def test_argumento_ausente_falha(self):
        r = self.run_fix(None)
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("uso", r.stderr.lower())

    def test_arquivo_inexistente_falha(self):
        r = self.run_fix(self.base / "nao-existe.AppImage")
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("nao-existe.AppImage", r.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
