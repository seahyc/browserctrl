#!/usr/bin/env python3
"""The leak check stops each kind of planted value and passes made-up ones."""
import os
import subprocess
import sys
import tempfile
import unittest

SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "leak-check.py")


class LeakCheck(unittest.TestCase):
    def check(self, text, words="", name="notes.md", message="add notes"):
        with tempfile.TemporaryDirectory() as repo:
            def git(*args):
                subprocess.run(("git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com",
                                "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false") + args,
                               check=True, stdout=subprocess.DEVNULL)
            git("init", "-q")
            with open(os.path.join(repo, name), "w") as f:
                f.write(text)
            git("add", ".")
            git("commit", "-qm", message)
            listed = os.path.join(repo, ".git", "words")
            with open(listed, "w") as f:
                f.write(words)
            return [subprocess.run([sys.executable, SCRIPT] + args, cwd=repo, capture_output=True,
                                   text=True, env={**os.environ, "LEAK_WORDS": listed})
                    for args in ([], ["HEAD", "--log", "HEAD"])]

    # The planted values are put together here so this file passes the check.
    def test_stops_planted_values(self):
        for planted in ("kim@" + "some-company.com", "ou_" + "3f9c1a7b52de4086" * 2,
                        "cli_" + "a81f5c2b9d3e4f70", "acme-hq.sg." + "larksuite.com",
                        "192.168." + "7.23", "100.80." + "4.9", "box.tail1234." + "ts.net"):
            with self.subTest(planted=planted):
                for run in self.check("see " + planted + "\n"):
                    self.assertEqual(run.returncode, 1, run.stdout)
                    self.assertIn(planted, run.stdout)

    def test_passes_made_up_values(self):
        for run in self.check("priya@example.com cli_a0000000000000a1 ou_xxx "
                              "https://example.sg.larksuite.com 192.168.1.1\n"):
            self.assertEqual(run.returncode, 0, run.stdout)

    def test_private_word_in_file_or_message(self):
        for run in self.check("the Zebra plan\n", words="zebra\n"):
            self.assertEqual(run.returncode, 1, run.stdout)
        tree, log = self.check("nothing\n", words="zebra\n", message="Zebra plan")
        self.assertEqual((tree.returncode, log.returncode), (0, 1), log.stdout)

    def test_compiled_program(self):
        for run in self.check("\x7fELF\x02\x01", name="tool"):
            self.assertEqual(run.returncode, 1, run.stdout)


if __name__ == "__main__":
    unittest.main()
