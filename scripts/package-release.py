#!/usr/bin/env python3
"""Build the portable Remotes release archives and their checksum manifest."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tarfile
import tempfile
from concurrent.futures import ThreadPoolExecutor
import zipfile


ROOT = Path(__file__).resolve().parent.parent
NODE = "v24.24.0"
RCLONE = "v1.76.1"
TARGETS = [(system, arch) for system in ("linux", "macos", "windows")
           for arch in ("x64", "arm64")]
CHECKSUMS = {
    name: digest for digest, name in (
        line.split() for line in (ROOT / "scripts/runtime-checksums.txt").read_text().splitlines()
    )
}
RCLONE_LICENSE = "8cd2e9e750b90a04b7d82dbbca3930c696ae0309d7c10464f90a44f45754cd04"

LAUNCHER = """#!/bin/sh
set -eu
dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
node="$dir/bin/node"
if [ -f "$node.exe" ]; then
    node="$node.exe"
fi
exec "$node" "$dir/src/cli.mjs" "$@"
"""


def sha256(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def download(url, path, checksum):
    subprocess.run(["curl", "-fsSL", "--retry", "3", "--connect-timeout", "30",
                    "--max-time", "300", "--output", path, url], check=True)
    if sha256(path) != checksum:
        raise ValueError(f"SHA-256 mismatch for {url}")


def copy_member(stream, output):
    with stream, output.open("wb") as destination:
        shutil.copyfileobj(stream, destination)


def bundle_node(system, arch, bin_dir, licenses, work):
    platform = {"linux": "linux", "macos": "darwin", "windows": "win"}[system]
    name = f"node-{NODE}-{platform}-{arch}"
    windows = system == "windows"
    filename = name + (".zip" if windows else ".tar.xz")
    archive = work / filename
    download(f"https://nodejs.org/dist/{NODE}/{filename}", archive, CHECKSUMS[filename])
    binary = bin_dir / ("node.exe" if windows else "node")
    if windows:
        with zipfile.ZipFile(archive) as package:
            copy_member(package.open(f"{name}/node.exe"), binary)
            copy_member(package.open(f"{name}/LICENSE"), licenses / "Node.js.txt")
    else:
        with tarfile.open(archive) as package:
            copy_member(package.extractfile(f"{name}/bin/node"), binary)
            copy_member(package.extractfile(f"{name}/LICENSE"), licenses / "Node.js.txt")
    binary.chmod(0o755)


def bundle_rclone(system, go_arch, bin_dir, work):
    platform = {"linux": "linux", "macos": "osx", "windows": "windows"}[system]
    name = f"rclone-{RCLONE}-{platform}-{go_arch}"
    filename = name + ".zip"
    archive = work / filename
    download(f"https://downloads.rclone.org/{RCLONE}/{filename}", archive, CHECKSUMS[filename])
    binary = bin_dir / ("rclone.exe" if system == "windows" else "rclone")
    with zipfile.ZipFile(archive) as package:
        copy_member(package.open(f"{name}/{binary.name}"), binary)
    binary.chmod(0o755)


def build(target, version, work, common, public_key):
    system, arch = target
    go_os = "darwin" if system == "macos" else system
    go_arch = "amd64" if arch == "x64" else arch
    work = work / f"{system}-{arch}"
    work.mkdir()
    package = work / "remotes"
    shutil.copytree(common, package)
    bin_dir = package / "bin"
    bin_dir.mkdir()
    licenses = package / "licenses"

    binary = bin_dir / ("remotes-lock.exe" if system == "windows" else "remotes-lock")
    subprocess.run(["go", "build", "-trimpath", "-ldflags=-s -w", "-o", binary,
                    "./cmd/remotes-lock"], cwd=ROOT, check=True,
                   env={**os.environ, "CGO_ENABLED": "0", "GOOS": go_os, "GOARCH": go_arch})
    launcher_binary = bin_dir / ("remotes-launcher.exe" if system == "windows" else "remotes-launcher")
    subprocess.run(["go", "build", "-trimpath", f"-ldflags=-s -w -X main.releasePublicKey={public_key}",
                    "-o", launcher_binary, "./cmd/remotes-launcher"], cwd=ROOT, check=True,
                   env={**os.environ, "CGO_ENABLED": "0", "GOOS": go_os, "GOARCH": go_arch})
    bundle_node(system, arch, bin_dir, licenses, work)
    bundle_rclone(system, go_arch, bin_dir, work)

    launcher = package / "remotes"
    launcher.write_text(LAUNCHER, encoding="utf-8", newline="\n")
    launcher.chmod(0o755)
    name = f"remotes-v{version}-{system}-{arch}"
    if system == "windows":
        (package / "remotes.cmd").write_bytes(
            b'@echo off\r\n"%~dp0bin\\node.exe" "%~dp0src\\cli.mjs" %*\r\n'
        )
        archive = work / (name + ".zip")
        with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as output:
            for item in sorted(package.rglob("*")):
                output.write(item, item.relative_to(work))
    else:
        archive = work / (name + ".tar.gz")
        with tarfile.open(archive, "w:gz", compresslevel=6) as output:
            output.add(package, arcname=package.name)
    print(f"Built {archive.name}", flush=True)
    return archive


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--signing-key", required=True, type=Path, help="Ed25519 private key in PEM format")
    parser.add_argument("--output-dir", type=Path, default=ROOT / "dist")
    args = parser.parse_args()
    key = args.signing_key.resolve()
    public_key = subprocess.check_output(
        ["openssl", "pkey", "-in", key, "-pubout", "-outform", "DER"]
    )
    ed25519_prefix = bytes.fromhex("302a300506032b6570032100")
    if not public_key.startswith(ed25519_prefix) or len(public_key) != len(ed25519_prefix) + 32:
        raise ValueError("The release signing key must be Ed25519")
    public_key = public_key[len(ed25519_prefix):].hex()
    manifest = ROOT / "package.json"
    version = json.loads(manifest.read_text())["version"]
    if not re.fullmatch(r"(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)", version):
        raise ValueError("Expected a stable release version in package.json")
    dist = args.output_dir.resolve()
    dist.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix=".build-", dir=dist) as staging:
        work = Path(staging)
        common = work / "common"
        common.mkdir()
        for filename in ("package.json", "package-lock.json"):
            shutil.copy2(ROOT / filename, common)
        subprocess.run(["npm", "ci", "--omit=dev", "--ignore-scripts"], cwd=common, check=True)
        (common / "package-lock.json").unlink()
        shutil.rmtree(common / "node_modules/.bin", ignore_errors=True)
        shutil.copytree(ROOT / "src", common / "src")
        shutil.copy2(ROOT / "README.md", common)
        licenses = common / "licenses"
        licenses.mkdir()
        goroot = subprocess.check_output(["go", "env", "GOROOT"], text=True, cwd=ROOT).strip()
        shutil.copy2(Path(goroot) / "LICENSE", licenses / "Go.txt")
        download(f"https://raw.githubusercontent.com/rclone/rclone/{RCLONE}/COPYING",
                 licenses / "rclone.txt", RCLONE_LICENSE)
        with ThreadPoolExecutor(max_workers=3) as pool:
            builds = [pool.submit(build, target, version, work, common, public_key) for target in TARGETS]
            archives = [job.result() for job in builds]
        checksums = work / "SHA256SUMS"
        checksums.write_text("".join(f"{sha256(archive)}  {archive.name}\n" for archive in archives),
                             encoding="utf-8", newline="\n")
        signature = work / "SHA256SUMS.sig"
        subprocess.run(["openssl", "pkeyutl", "-sign", "-rawin", "-inkey", key,
                        "-in", checksums, "-out", signature], check=True)
        for item in [*archives, checksums, signature]:
            item.replace(dist / item.name)


if __name__ == "__main__":
    main()
