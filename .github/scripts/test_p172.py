#!/usr/bin/env python3
"""Testes temporários do P172 (scripts do build.yml). Removido antes do merge.

Exercita os três scripts que o build.yml passou a usar:
- gen-latest-json.py: manifesto do updater a partir dos .sig baixados;
- stage-artifacts.mjs: separa os artefatos que o tauri-action gerou;
- fix-appimage.sh: remove libwayland-* do AppImage local e reassina.
"""
import base64
import json
import os
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPTS = ROOT / ".github" / "scripts"
GEN = SCRIPTS / "gen-latest-json.py"
STAGE = SCRIPTS / "stage-artifacts.mjs"
FIX = SCRIPTS / "fix-appimage.sh"

APPIMAGETOOL_URL = "https://github.com/AppImage/appimagetool/releases/download/1.9.1/appimagetool-x86_64.AppImage"
APPIMAGETOOL_SHA256 = "ed4ce84f0d9caff66f50bcca6ff6f35aae54ce8135408b3fa33abfc3cb384eb0"

PNG_1X1 = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII="
)


def write_bytes(path: Path, content: bytes):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content)


class GenLatestJsonTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dist = Path(self.tmp.name) / "dist"
        self.dist.mkdir()
        self.arquivos = {
            "TruthID_2.2.12_amd64.AppImage": b"bin-appimage",
            "TruthID_2.2.12_amd64.AppImage.sig": b"assinatura-appimage\n",
            "TruthID_2.2.12_amd64.deb": b"bin-deb",
            "TruthID_2.2.12_amd64.deb.sig": b"assinatura-deb",
            "TruthID-2.2.12-1.x86_64.rpm": b"bin-rpm",
            "TruthID-2.2.12-1.x86_64.rpm.sig": b"assinatura-rpm",
            "TruthID_2.2.12_x64_en-US.msi": b"bin-msi",
            "TruthID_2.2.12_x64_en-US.msi.sig": b"assinatura-msi",
            "TruthID_2.2.12_x64-setup.exe": b"bin-exe",
            "TruthID_2.2.12_x64-setup.exe.sig": b"assinatura-exe",
            "TruthID_aarch64.app.tar.gz": b"bin-app",
            "TruthID_aarch64.app.tar.gz.sig": b"assinatura-app",
            "TruthID_2.2.12_aarch64.dmg": b"bin-dmg",
            "truthid-vault-extension-2.2.12-chrome.zip": b"bin-ext",
        }
        for nome, conteudo in self.arquivos.items():
            write_bytes(self.dist / nome, conteudo)

    def tearDown(self):
        self.tmp.cleanup()

    def run_gen(self, tag="v2.2.12", repo="Arven-Labs/truthid"):
        env = os.environ.copy()
        env.update({"DIST_DIR": str(self.dist), "TAG": tag, "REPO": repo})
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

        self.assertEqual(data["version"], "2.2.12")
        self.assertEqual(data["notes"], "")
        self.assertEqual(
            data["platforms"],
            {
                "windows-x86_64": entry(
                    "TruthID_2.2.12_x64_en-US.msi", "assinatura-msi"
                ),
                "windows-x86_64-msi": entry(
                    "TruthID_2.2.12_x64_en-US.msi", "assinatura-msi"
                ),
                "windows-x86_64-nsis": entry(
                    "TruthID_2.2.12_x64-setup.exe", "assinatura-exe"
                ),
                "darwin-aarch64": entry(
                    "TruthID_aarch64.app.tar.gz", "assinatura-app"
                ),
                "darwin-aarch64-app": entry(
                    "TruthID_aarch64.app.tar.gz", "assinatura-app"
                ),
                "linux-x86_64": entry(
                    "TruthID_2.2.12_amd64.AppImage", "assinatura-appimage\n"
                ),
                "linux-x86_64-appimage": entry(
                    "TruthID_2.2.12_amd64.AppImage", "assinatura-appimage\n"
                ),
                "linux-x86_64-deb": entry(
                    "TruthID_2.2.12_amd64.deb", "assinatura-deb"
                ),
                "linux-x86_64-rpm": entry(
                    "TruthID-2.2.12-1.x86_64.rpm", "assinatura-rpm"
                ),
            },
        )

    def test_pub_date_e_iso_utc_com_milissegundos(self):
        r = self.run_gen()
        self.assertEqual(r.returncode, 0, r.stderr)
        data = json.loads((self.dist / "latest.json").read_text())
        self.assertRegex(
            data["pub_date"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$"
        )

    def test_url_e_versao_vem_da_tag_e_do_repo(self):
        r = self.run_gen(tag="v9.8.7", repo="Outro/Repo")
        self.assertEqual(r.returncode, 0, r.stderr)
        data = json.loads((self.dist / "latest.json").read_text())
        self.assertEqual(data["version"], "9.8.7")
        prefixo = "https://github.com/Outro/Repo/releases/download/v9.8.7/"
        self.assertEqual(len(data["platforms"]), 9)
        for chave, valor in data["platforms"].items():
            self.assertTrue(valor["url"].startswith(prefixo), (chave, valor))
            self.assertNotIn("v2.2.12", valor["url"], chave)

    def test_windows_sem_msi_usa_nsis_como_primaria(self):
        (self.dist / "TruthID_2.2.12_x64_en-US.msi").unlink()
        (self.dist / "TruthID_2.2.12_x64_en-US.msi.sig").unlink()
        r = self.run_gen()
        self.assertEqual(r.returncode, 0, r.stderr)
        p = json.loads((self.dist / "latest.json").read_text())["platforms"]
        self.assertEqual(p["windows-x86_64"]["url"], self.expected_url("TruthID_2.2.12_x64-setup.exe"))
        self.assertEqual(p["windows-x86_64-nsis"]["url"], self.expected_url("TruthID_2.2.12_x64-setup.exe"))
        self.assertNotIn("windows-x86_64-msi", p)

    def test_sem_assinatura_de_um_sistema_falha_sem_gravar(self):
        for nome in list(self.arquivos):
            if "x64" in nome and nome.endswith(".sig"):
                (self.dist / nome).unlink()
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
        write_bytes(self.dist / "Coisa_estranha.sig", b"x")
        r = self.run_gen()
        self.assertNotEqual(r.returncode, 0)
        self.assertIn("Coisa_estranha.sig", r.stderr)
        self.assertFalse((self.dist / "latest.json").exists())

    def test_sem_nenhuma_assinatura_falha(self):
        for p in list(self.dist.glob("*.sig")):
            p.unlink()
        r = self.run_gen()
        self.assertNotEqual(r.returncode, 0)
        self.assertFalse((self.dist / "latest.json").exists())

    def test_duas_assinaturas_para_o_mesmo_bundle_falham(self):
        write_bytes(self.dist / "Outro_2.2.12_amd64.deb", b"bin")
        write_bytes(self.dist / "Outro_2.2.12_amd64.deb.sig", b"outra")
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
        app = self.base / "macos" / "TruthID.app.tar.gz"
        sig = self.base / "macos" / "TruthID.app.tar.gz.sig"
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
