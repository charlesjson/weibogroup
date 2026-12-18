"""Build an offline x64 installer locally or through a Windows MSVC host."""
import argparse
import hashlib
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import uuid
from zipfile import ZipFile, ZIP_DEFLATED

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent.parent
WINDOWS_REVISION = 2
DEPS = {
    "pg": (
        "https://get.enterprisedb.com/postgresql/postgresql-16.16-4-windows-x64-binaries.zip",
        "0e826c1a89861d42ebd2cbbb39a98a6ee500e5a4777851b28649351813a9dd96",
    ),
    "vector": (
        "https://codeload.github.com/pgvector/pgvector/zip/refs/tags/v0.8.7",
        "7b3b8188a5cc0aa96db3c8f3fca1e78a8a612c46545065490c76448705c6b29e",
    ),
    "ffmpeg": (
        "https://www.gyan.dev/ffmpeg/builds/packages/ffmpeg-9.1-essentials_build.zip",
        "b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd",
    ),
    "nsis": (
        "https://downloads.sourceforge.net/project/nsis/NSIS%203/3.11/nsis-3.11.zip",
        "c7d27f780ddb6cffb4730138cd1591e841f4b7edb155856901cdf5f214394fa1",
    ),
}


def run(*args, **options):
    options.setdefault("cwd", ROOT)
    subprocess.run(args, check=True, **options)


def command(name):
    return shutil.which(name) or name


def dependencies(work):
    app = work / "app"
    for name, (url, digest) in DEPS.items():
        path = work / (name + ".zip")
        if not path.exists():
            run(command("curl"), "-fLsS", "--retry", "3", "-o", path, url)
        with path.open("rb") as src:
            if hashlib.file_digest(src, "sha256").hexdigest() != digest:
                raise ValueError(f"SHA-256 mismatch: {name}")
        with ZipFile(path) as archive:
            if name in ("nsis", "vector"):
                archive.extractall(work)
            elif name == "pg":
                for item in archive.namelist():
                    if item.startswith("pgsql/include/") or item == "pgsql/lib/postgres.lib":
                        archive.extract(item, work)
                    elif item.startswith(("pgsql/bin/", "pgsql/lib/", "pgsql/share/")) or item.endswith("licenses.txt") or item == "pgsql/server_license.txt":
                        if "/locale/" not in item and not item.startswith(("pgsql/bin/wx", "pgsql/bin/stackbuilder", "pgsql/lib/pgxs")):
                            archive.extract(item, app)
            else:
                for item in archive.namelist():
                    if Path(item).name in ("ffmpeg.exe", "ffprobe.exe", "LICENSE", "README.txt"):
                        dest = app / ("bin" if item.endswith(".exe") else "ffmpeg") / Path(item).name
                        dest.parent.mkdir(parents=True, exist_ok=True)
                        dest.write_bytes(archive.read(item))
        path.unlink()
    shutil.copy(HERE / "service.ps1", app)
    shutil.copy(HERE / "installer.nsi", work)
    (work / "vector.cmd").write_text((HERE / "vector.cmd").read_text(), newline="\r\n")
    shutil.copytree(ROOT / "assets/viewer-docs", app / "assets/viewer-docs")


def compile_app(app):
    npm = command("npm.cmd" if os.name == "nt" else "npm")
    run(npm, "run", "build", "--", "--outDir", app / "public")
    packages = {
        "viewer": "./cmd/weibogroup-viewer",
        "collector": "./cmd/weibogroup-collector",
        "analysis-worker": "./analysisworker",
        "telegram-worker": "./telegramworker",
        "matcher": "./matcher",
        "service": "./cmd/weibogroup-service",
    }
    for name, package in packages.items():
        target = app if name == "service" else app / "bin"
        env = dict(os.environ, GOOS="windows", GOARCH="amd64", CGO_ENABLED="0")
        if name == "matcher":
            env.update(CGO_ENABLED="1", CC="zig cc -target x86_64-windows-gnu")
        run("go", "build", "-tags", "timetzdata", "-trimpath", "-buildvcs=false",
            "-ldflags=-s -w", "-o", target / f"weibogroup-{name}.exe", package, env=env)


def package(work, host, key, local):
    version = re.search(r"(?m)^version: ([0-9.]+)$", (ROOT / "package.yml").read_text(encoding="utf-8")).group(1)
    (work / "version.nsh").write_text(f'!define VERSION "{version}.{WINDOWS_REVISION}"\n')
    output = ROOT / "release" / f"WeiboGroup-{version}-windows-x64-r{WINDOWS_REVISION}.exe"
    output.parent.mkdir(exist_ok=True)
    if local:
        run("cmd", "/c", "vector.cmd", cwd=work)
        os.replace(work / "WeiboGroup.exe", output)
    else:
        remote = "AppData/Local/Temp/weibogroup-" + uuid.uuid4().hex
        options = ["-o", "BatchMode=yes"] + (["-i", key] if key else [])
        archive = work / "build.zip"
        with ZipFile(archive, "w", ZIP_DEFLATED, compresslevel=1) as bundle:
            for path in work.rglob("*"):
                if path.is_file() and path != archive:
                    bundle.write(path, path.relative_to(work))
        run("ssh", *options, host, f'cmd /c mkdir "{remote}"')
        try:
            run("scp", *options, archive, f"{host}:{remote}/build.zip")
            run("ssh", *options, host, f'tar.exe -xf "{remote}/build.zip" -C "{remote}"')
            script = remote.replace("/", "\\") + "\\vector.cmd"
            run("ssh", *options, host, script)
            run("scp", *options, f"{host}:{remote}/WeiboGroup.exe", work / "WeiboGroup.exe")
            os.replace(work / "WeiboGroup.exe", output)
        finally:
            run("ssh", *options, host, f'cmd /c rmdir /s /q "{remote}"')
    print(output)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("host", nargs="?", help="SSH destination user@windows-host")
    parser.add_argument("-i", "--identity")
    parser.add_argument("--local", action="store_true", help="build directly on this Windows host")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(dir=ROOT, prefix=".winbuild-") as folder:
        work = Path(folder)
        dependencies(work)
        compile_app(work / "app")
        package(work, args.host, args.identity, args.local)
