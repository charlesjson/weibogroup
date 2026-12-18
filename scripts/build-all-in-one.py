"""Build a Docker-based all-in-one bundle for one target platform."""
import argparse
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parent.parent
ELECTRON_ARCH = {
    "x64": "--x64",
    "arm64": "--arm64",
    "386": "--ia32",
}
GO_ARCH = {
    "x64": "amd64",
    "arm64": "arm64",
    "386": "386",
}
ZIG_TARGET = {
    ("windows", "amd64"): "x86_64-windows-gnu",
    ("windows", "arm64"): "aarch64-windows-gnu",
    ("windows", "386"): "x86-windows-gnu",
    ("linux", "arm64"): "aarch64-linux-gnu",
}


def run(*args, **options):
    options.setdefault("cwd", ROOT)
    subprocess.run(args, check=True, **options)


def command(name):
    return shutil.which(name) or name


def build_frontend():
    npm = command("npm.cmd" if os.name == "nt" else "npm")
    run(npm, "ci")
    run(npm, "run", "build")


def build_services(target_os, target_arch, binary_dir):
    packages = {
        "viewer": "./cmd/weibogroup-viewer",
        "collector": "./cmd/weibogroup-collector",
        "migrate": "./cmd/weibogroup-migrate",
        "analysis-worker": "./analysisworker",
        "telegram-worker": "./telegramworker",
        "matcher": "./matcher",
    }
    host_os = subprocess.check_output(["go", "env", "GOOS"], text=True).strip()
    go_arch = GO_ARCH[target_arch]
    host_arch = subprocess.check_output(["go", "env", "GOARCH"], text=True).strip()
    for name, package in packages.items():
        env = dict(os.environ, GOOS=target_os, GOARCH=go_arch, CGO_ENABLED="0")
        if name == "matcher":
            env["CGO_ENABLED"] = "1"
            zig_target = ZIG_TARGET.get((target_os, go_arch))
            if zig_target and (target_os, go_arch) != (host_os, host_arch):
                env["CC"] = f"zig cc -target {zig_target}"
            elif target_os == "windows":
                env["CC"] = "zig cc -target " + ZIG_TARGET[(target_os, go_arch)]
            else:
                env["CC"] = command("cc" if target_os == "linux" else "clang")
        suffix = ".exe" if target_os == "windows" else ""
        output = binary_dir / f"weibogroup-{name}{suffix}"
        run(
            "go",
            "build",
            "-tags",
            "timetzdata",
            "-trimpath",
            "-buildvcs=false",
            "-ldflags=-s -w",
            "-o",
            output,
            package,
            env=env,
        )


def build_electron(target_os, target_arch):
    npm = command("npm.cmd" if os.name == "nt" else "npm")
    run(npm, "--prefix", "desktop", "ci")
    if target_os == "windows" and target_arch == "386":
        run(npm, "--prefix", "desktop", "install", "electron@43.10.1", "--no-save")
    shutil.rmtree(ROOT / "release" / "desktop", ignore_errors=True)
    platform_flag = {
        "windows": "--win",
        "linux": "--linux",
        "darwin": "--mac",
    }[target_os]
    arch_flag = ELECTRON_ARCH[target_arch]
    run(npm, "--prefix", "desktop", "run", "dist", "--", platform_flag, arch_flag, "--dir")
    output_root = ROOT / "release" / "desktop"
    if target_os == "darwin":
        unpacked = [path for path in output_root.glob("*.app") if path.is_dir()]
        unpacked += [path for path in output_root.glob("*/*.app") if path.is_dir()]
    else:
        executable = "WeiboGroup.exe" if target_os == "windows" else "weibogroup-desktop"
        unpacked = [path for path in output_root.iterdir() if path.is_dir() and (path / executable).is_file()]
    if len(unpacked) != 1:
        raise RuntimeError(f"Expected one Electron output directory, found {len(unpacked)}")
    return unpacked[0]


def copy_runtime(staging, electron_dir, binary_dir):
    staging.mkdir(parents=True, exist_ok=True)
    shutil.copytree(electron_dir, staging / "electron")
    shutil.copytree(ROOT / "public", staging / "public")
    shutil.copytree(ROOT / "assets" / "viewer-docs", staging / "assets" / "viewer-docs")
    shutil.copytree(binary_dir, staging / "bin")
    shutil.copy2(ROOT / "docker" / "all-in-one" / "compose.yml", staging / "compose.yml")
    shutil.copy2(ROOT / "docker" / "all-in-one" / "config.yaml", staging / "config.yaml")
    shutil.copy2(ROOT / "scripts" / "all-in-one" / "start.sh", staging / "start.sh")
    shutil.copy2(ROOT / "scripts" / "all-in-one" / "start.cmd", staging / "start.cmd")
    shutil.copy2(ROOT / "scripts" / "all-in-one" / "README.md", staging / "README.md")
    if os.name != "nt":
        os.chmod(staging / "start.sh", 0o755)


def archive(staging, target_os, target_arch):
    version = re.search(r"(?m)^version: ([0-9.]+)$", (ROOT / "package.yml").read_text(encoding="utf-8")).group(1)
    output = ROOT / "release" / f"WeiboGroup-{version}-{target_os}-{target_arch}-all-in-one"
    output.parent.mkdir(exist_ok=True)
    shutil.make_archive(str(output), "zip", root_dir=staging.parent, base_dir=staging.name)
    return Path(str(output) + ".zip")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--os", choices=("windows", "linux", "darwin"), required=True)
    parser.add_argument("--arch", choices=("x64", "arm64", "386"), required=True)
    args = parser.parse_args()

    with tempfile.TemporaryDirectory(dir=ROOT, prefix=".all-in-one-") as folder:
        staging = Path(folder) / "WeiboGroup"
        binary_dir = Path(folder) / "bin"
        binary_dir.mkdir(parents=True)
        build_frontend()
        build_services(args.os, args.arch, binary_dir)
        electron_dir = build_electron(args.os, args.arch)
        copy_runtime(staging, electron_dir, binary_dir)
        output = archive(staging, args.os, args.arch)
    print(output)


if __name__ == "__main__":
    main()
