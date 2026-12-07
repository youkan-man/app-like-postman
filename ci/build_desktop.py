"""Build and smoke-test the self-contained desktop app on the current OS.

Install desktop/requirements-build.txt and run npm ci first. Linux GUI smoke
tests require a desktop session or xvfb-run; the shipped sandbox stays enabled.
"""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import platform
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / 'release-build'


def run(arguments, **kwargs):
    print('+ ' + ' '.join(map(str, arguments)), flush=True)
    subprocess.run(list(map(str, arguments)), cwd=ROOT, check=True, **kwargs)


def native_arch():
    machine = platform.machine().lower()
    if machine in ('x86_64', 'amd64'):
        return 'x64'
    if machine in ('aarch64', 'arm64'):
        return 'arm64'
    raise SystemExit(f'Unsupported architecture: {machine}')


def backend():
    run([sys.executable, '-m', 'PyInstaller', '--noconfirm', '--clean',
         '--distpath', ROOT / 'dist', '--workpath', ROOT / 'build' / 'backend',
         ROOT / 'desktop' / 'backend.spec'])
    executable = ROOT / 'dist' / 'minipost-server' / (
        'minipost-server.exe' if sys.platform == 'win32' else 'minipost-server')
    if not executable.is_file():
        raise RuntimeError(f'Packaged Python backend missing: {executable}')
    environment = dict(os.environ, MINIPOST_TEST_BACKEND=str(executable))
    run([sys.executable, '-m', 'unittest', 'discover', '-s', 'tests',
         '-p', 'test_desktop.py', '-v'], env=environment)


def package(arch):
    os_flag = {'win32': '--win', 'darwin': '--mac', 'linux': '--linux'}.get(sys.platform)
    if not os_flag:
        raise SystemExit(f'Unsupported build OS: {sys.platform}')
    builder = ROOT / 'node_modules' / 'electron-builder' / 'cli.js'
    if not builder.is_file():
        raise SystemExit('electron-builder is missing. Run npm ci first.')
    run(['node', builder, os_flag, '--' + arch, '--publish', 'never'],
        env=dict(os.environ, CSC_IDENTITY_AUTO_DISCOVERY='false'))


def release_version():
    return json.loads((ROOT / 'package.json').read_text(encoding='utf-8'))['version']


def distribution_executable(arch, directory):
    """Exercise the same archive/launcher that the user downloads."""
    version = release_version()
    if sys.platform == 'win32':
        return OUTPUT / f'MiniPost-{version}-windows-{arch}-portable.exe'
    if sys.platform == 'darwin':
        archive = OUTPUT / f'MiniPost-{version}-macos-{arch}.zip'
        destination = Path(directory) / 'extracted'
        run(['ditto', '-x', '-k', archive, destination])
        return destination / 'MiniPost.app' / 'Contents' / 'MacOS' / 'MiniPost'
    appimage_arch = 'x86_64' if arch == 'x64' else arch
    return OUTPUT / f'MiniPost-{version}-linux-{appimage_arch}.AppImage'


def smoke(arch):
    evidence = ROOT / 'artifacts' / 'desktop-smoke'
    evidence.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(prefix='minipost-desktop-smoke-') as directory:
        executable = distribution_executable(arch, directory)
        if not executable.is_file():
            raise SystemExit(f'Packaged desktop app missing: {executable}')
        # Every process restart uses the same persistent profile.
        profile = Path(directory) / 'profile with spaces 日本語'
        environment = dict(os.environ, MINIPOST_USER_DATA=str(profile))
        if sys.platform == 'linux':
            # Exercise the real AppImage launcher without requiring a FUSE mount
            # in CI. This does not disable Chromium's sandbox.
            environment['APPIMAGE_EXTRACT_AND_RUN'] = '1'
        phases = [('seed', 'seed'), ('check', 'check')]
        if sys.platform == 'win32':
            # Repeated Windows portable launches exposed a startup race. Each
            # launch must succeed independently; this is not a failure retry.
            phases.append(('check', 'check-again'))
        for phase, evidence_name in phases:
            result = evidence / (evidence_name + '.json')
            try:
                run([executable, '--smoke-test', '--smoke-output', result,
                     '--smoke-phase', phase], env=environment, timeout=120)
                if not result.is_file():
                    raise RuntimeError(f'Desktop smoke result missing: {result}')
                report = json.loads(result.read_text(encoding='utf-8'))
                if report.get('ok') is not True:
                    raise RuntimeError(f'Desktop smoke failed: {report}')
                if not result.with_suffix('.png').is_file():
                    raise RuntimeError(f'Desktop screenshot missing: {result.with_suffix(".png")}')
            finally:
                # NSIS does not forward the desktop process's stderr. Preserve
                # only diagnostic logs from this temporary test profile before
                # cleanup; never upload the workspace or browser profile.
                for name in ('desktop.log', 'desktop.log.previous'):
                    source = profile / name
                    if not source.is_file() or source.is_symlink():
                        continue
                    target = evidence / (evidence_name + '-' + name)
                    try:
                        descriptor = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                        with os.fdopen(descriptor, 'wb') as output, source.open('rb') as input_file:
                            shutil.copyfileobj(input_file, output)
                        target.chmod(0o600)
                    except OSError as error:
                        print(f'Could not retain smoke diagnostic {name}: {error}', file=sys.stderr)
    collect_assets(arch)


def collect_assets(arch):
    version = release_version()
    system = {'win32': 'windows', 'darwin': 'macos', 'linux': 'linux'}[sys.platform]
    stem = f'MiniPost-{version}-{system}-{arch}'
    suffixes = {'win32': ['-setup.exe', '-portable.exe'],
                'darwin': ['.zip'], 'linux': ['.AppImage', '.tar.gz']}[sys.platform]
    destination = ROOT / 'release-files'
    destination.mkdir(exist_ok=True)
    for suffix in suffixes:
        # AppImage uses its conventional x86_64 spelling; archive targets use x64.
        filename = stem + suffix
        if sys.platform == 'linux' and arch == 'x64' and suffix == '.AppImage':
            filename = filename.replace('-x64.AppImage', '-x86_64.AppImage')
        source = OUTPUT / filename
        if not source.is_file() or source.stat().st_size == 0:
            raise RuntimeError(f'Release archive missing: {source}')
        shutil.copy2(source, destination / source.name)
    print('Release archives: ' + ', '.join(path.name for path in sorted(destination.iterdir())), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--stage', choices=['all', 'build', 'backend', 'package', 'smoke'], default='all')
    parser.add_argument('--arch', choices=['x64', 'arm64'], default=native_arch())
    args = parser.parse_args()
    if args.arch != native_arch():
        raise SystemExit('Build on the target architecture so the bundled Python matches Electron.')
    if args.stage in ('all', 'build', 'backend'):
        backend()
    if args.stage in ('all', 'build', 'package'):
        package(args.arch)
    if args.stage in ('all', 'smoke'):
        smoke(args.arch)


if __name__ == '__main__':
    main()
