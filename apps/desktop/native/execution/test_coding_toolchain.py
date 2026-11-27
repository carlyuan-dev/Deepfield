"""Startup admission rejects missing or unusable tools before task execution."""
import importlib.util
from pathlib import Path
import shutil
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('toolchain_supervisor', Path(__file__).with_name('guest-supervisor.py'))
supervisor = importlib.util.module_from_spec(spec)
spec.loader.exec_module(supervisor)


class CodingToolchainTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.bin = Path(self.temporary.name)
        for command in ('cat', 'find', 'grep', 'head', 'ls', 'sed'):
            (self.bin / command).symlink_to(shutil.which(command))

    def tearDown(self):
        self.temporary.cleanup()

    def rg_script(self, body):
        program = self.bin / 'rg'
        program.write_text('#!/bin/sh\n' + body + '\n')
        program.chmod(0o755)

    def test_missing_search_tool_is_reported_before_any_workload(self):
        with self.assertRaisesRegex(RuntimeError, '^coding_toolchain_missing:rg$'):
            supervisor.verify_coding_toolchain(path=str(self.bin), shell='/bin/bash')

    def test_incompatible_binary_is_reported_as_unusable(self):
        self.rg_script('exit 126')
        with self.assertRaisesRegex(RuntimeError, '^coding_toolchain_unusable:rg$'):
            supervisor.verify_coding_toolchain(path=str(self.bin), shell='/bin/bash')

    def test_version_string_does_not_replace_a_real_search_check(self):
        self.rg_script("printf 'ripgrep 14.1.1\\n'")
        with self.assertRaisesRegex(RuntimeError, '^coding_toolchain_unusable:rg$'):
            supervisor.verify_coding_toolchain(path=str(self.bin), shell='/bin/bash')


if __name__ == '__main__':
    unittest.main()
