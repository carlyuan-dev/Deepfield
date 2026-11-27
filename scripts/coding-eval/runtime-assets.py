"""Seed small public image assets into a private, disposable writable cache.

Called by the trusted host once, before any workload starts. These assets are
outside the source tree, cannot enter a candidate, and share the /tmp quota.
"""
import os
import shutil
from pathlib import Path

source = Path('/opt/deepfield-eval-runtime')
target = Path('/tmp/deepfield-eval-runtime')
if source.exists():
    assert source.is_dir() and not source.is_symlink(), 'runtime_assets_invalid'
    entries = [source, *source.rglob('*')]
    assert len(entries) <= 256, 'runtime_assets_count'
    total = 0
    for item in entries:
        assert not item.is_symlink() and (item.is_dir() or item.is_file()), 'runtime_assets_invalid'
        if item.is_file():
            total += item.stat().st_size
    assert total <= 8 * 1024 * 1024, 'runtime_assets_bytes'
    assert not target.exists() and not target.is_symlink(), 'runtime_assets_already_seeded'
    shutil.copytree(source, target)
    for item in [target, *target.rglob('*')]:
        item.chmod(0o755 if item.is_dir() else 0o644)
        os.chown(item, 1000, 1000)
