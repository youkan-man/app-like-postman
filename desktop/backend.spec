# PyInstaller is run on each target OS/architecture; it is not a cross compiler.
from pathlib import Path
from PyInstaller.utils.hooks import collect_data_files, copy_metadata

root = Path(SPECPATH).parent
analysis = Analysis(
    [str(root / 'desktop' / 'server.py')],
    pathex=[str(root)],
    binaries=[],
    datas=[(str(root / 'static'), 'static'), (str(root / 'package.json'), '.')]
          + collect_data_files('certifi') + copy_metadata('certifi'),
    hiddenimports=['app', 'network', 'url_codec', 'upload_stream', 'workspace_codec', 'certifi'],
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=['tkinter'],
    noarchive=False,
)
pyz = PYZ(analysis.pure)
exe = EXE(
    pyz,
    analysis.scripts,
    [],
    exclude_binaries=True,
    name='minipost-server',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=True,
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)
collect = COLLECT(
    exe,
    analysis.binaries,
    analysis.datas,
    strip=False,
    upx=False,
    name='minipost-server',
)
