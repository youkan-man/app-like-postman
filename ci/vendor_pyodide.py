"""Build/check the pinned offline CPython WebAssembly runtime.

The npm archive is authenticated by its recorded SHA-512 before any member is
read. Only explicitly listed upstream files are copied; startup never downloads
Python or packages. --check needs neither a network connection nor npm.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import io
import json
from pathlib import Path
import tarfile
import urllib.request


ROOT = Path(__file__).resolve().parents[1]
TARGET = ROOT / 'static' / 'vendor-pyodide'
VERSION = '314.0.8'
URL = f'https://registry.npmjs.org/pyodide/-/pyodide-{VERSION}.tgz'
INTEGRITY = 'sha512-74Wq1kXOC+CCEzAfxuRAO701nAcCMLjf8NrwvWpu8S41dVMXwXmLQ05dYB+F4e46AdnGo0oq7YHSVUpHsoarLQ=='
FILES = ('pyodide.mjs', 'pyodide.asm.mjs', 'pyodide.asm.wasm',
         'python_stdlib.zip', 'pyodide-lock.json')
MANIFEST = ROOT / 'static' / 'vendor-pyodide-manifest.json'


def check():
    manifest = json.loads(MANIFEST.read_text(encoding='utf-8'))
    assert manifest['version'] == VERSION
    assert manifest['source_integrity'] == INTEGRITY
    assert set(manifest['files']) == set(FILES)
    for name, expected in manifest['files'].items():
        data = (TARGET / name).read_bytes()
        assert len(data) == expected['size'], f'Vendored file size differs: {name}'
        assert hashlib.sha256(data).hexdigest() == expected['sha256'], f'Vendored file differs: {name}'
    print(f'Verified Pyodide {VERSION}: {len(FILES)} offline artifacts')


def build(archive_path=None):
    archive = Path(archive_path).read_bytes() if archive_path else urllib.request.urlopen(URL, timeout=60).read()
    actual = 'sha512-' + base64.b64encode(hashlib.sha512(archive).digest()).decode('ascii')
    if actual != INTEGRITY:
        raise ValueError('Pyodide package integrity mismatch')
    TARGET.mkdir(parents=True, exist_ok=True)
    files = {}
    with tarfile.open(fileobj=io.BytesIO(archive), mode='r:gz') as package:
        for name in FILES:
            data = package.extractfile('package/' + name).read()
            (TARGET / name).write_bytes(data)
            files[name] = {'size': len(data), 'sha256': hashlib.sha256(data).hexdigest()}
    MANIFEST.write_text(json.dumps({'version': VERSION, 'source': URL,
        'source_integrity': INTEGRITY, 'files': files}, indent=2) + '\n', encoding='utf-8')
    check()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--check', action='store_true')
    parser.add_argument('--archive', help='Use an already downloaded archive, still checking its integrity')
    args = parser.parse_args()
    check() if args.check else build(args.archive)
