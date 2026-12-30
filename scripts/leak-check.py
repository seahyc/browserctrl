#!/usr/bin/env python3
"""Stop private details reaching this public repository.

  leak-check.py [REV...]   check the files of each revision (default: the tracked
                           files as they are now)
  --log RANGE              also check the commit messages in RANGE

The patterns here are general: e-mail addresses, Lark ids, Lark team addresses,
private network addresses and compiled programs. Private words stay outside the
repository: one per line in the file LEAK_WORDS points at, by default
~/.config/leak-check/words.
"""
import os
import re
import subprocess
import sys

EXAMPLE_DOMAINS = re.compile(
    r"(^|\.)(example(\.(com|org|net|test))?|example-corp\.com|company\.com|test|invalid|"
    r"ignored\.com|[a-z]\.(com|co)|larksuite\.com|users\.noreply\.github\.com)$")
# "name@instance.timer" is a systemd unit, not an address.
UNIT = re.compile(r"\.(service|timer|socket)$")
# Made-up addresses in tests and public sample data.
EXAMPLE_ADDRESSES = {"christenson@gmail.com", "12345@gmail.com", "buckeye.foobar@gmail.com",
                     "hello@ghost.org"}
PUBLIC_LARK_HOSTS = re.compile(
    r"^(open|accounts|applink|www|vc|imap|smtp|anycross(-sg)?|internal-api[a-z0-9-]*|"
    r"example|sample|team|tenant|acme|your-?[a-z]*|x+|bytedance|"
    r"a|b|sg|home|other|guest|set|meetings|passport)$")

EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}")
LARK_ID = re.compile(r"(?<![A-Za-z0-9])(?:ou|oc|on|om|cli)_[0-9a-f]{16,}(?![A-Za-z0-9_])")
LARK_HOST = re.compile(r"([a-z0-9-]+)(?:\.(?:sg|jp))?\.(?:larksuite|feishu)\.(?:com|cn)\b")
ADDRESS = re.compile(
    r"(?<![\d.])(?:192\.168\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})(?![\d.])"
    r"|\b[a-z0-9-]+\.[a-z0-9-]+\.ts\.net\b")
# Addresses every router or guide uses, and the ends of the shared ranges.
EXAMPLE_HOSTS = re.compile(r"^(192\.168\.(0|1)\.(0|1|10|100|255)|100\.64\.0\.[01]|100\.127\.255\.255)$"
                           r"|(^|\.)(example|tailnet|tail-?name|your-?[a-z]*)\.ts\.net$")
COMPILED = (b"\x7fELF", b"\xcf\xfa\xed\xfe", b"\xce\xfa\xed\xfe", b"\xca\xfe\xba\xbe", b"MZ\x90\x00")


def private_words():
    path = os.environ.get("LEAK_WORDS") or os.path.expanduser("~/.config/leak-check/words")
    try:
        with open(path, encoding="utf-8") as f:
            return [w.strip().lower() for w in f if w.strip() and not w.startswith("#")]
    except FileNotFoundError:
        return []


def findings(text, words):
    for m in EMAIL.finditer(text):
        local, domain = m.group().lower().rsplit("@", 1)
        if not (EXAMPLE_DOMAINS.search(domain) or UNIT.search(domain) or "noreply" in local or local == "git"
                or m.group().lower() in EXAMPLE_ADDRESSES):
            yield m.start(), "e-mail address", m.group()
    for m in LARK_ID.finditer(text):
        # A made-up id repeats one character; a real one does not.
        if not re.search(r"(.)\1{6}", m.group()):
            yield m.start(), "Lark id", m.group()
    for m in LARK_HOST.finditer(text):
        if not PUBLIC_LARK_HOSTS.match(m.group(1)):
            yield m.start(), "Lark team address", m.group()
    for m in ADDRESS.finditer(text):
        if not EXAMPLE_HOSTS.search(m.group()):
            yield m.start(), "private address", m.group()
    low = text.lower()
    for word in words:
        at = low.find(word)
        while at >= 0:
            yield at, "private word", word
            at = low.find(word, at + len(word))


def git(*args, **kw):
    return subprocess.run(("git",) + args, check=True, stdout=subprocess.PIPE, **kw).stdout


def files(rev):
    """(path, contents) of every file in rev, or of the tracked files on disk."""
    if rev is None:
        for path in git("ls-files", "-z").decode().split("\0"):
            if path and os.path.isfile(path) and not os.path.islink(path):
                with open(path, "rb") as f:
                    yield path, f.read()
        return
    entries = []
    for entry in git("ls-tree", "-r", "-z", "--full-tree", rev).decode().split("\0"):
        if entry:
            meta, path = entry.split("\t", 1)
            _, kind, sha = meta.split()
            if kind == "blob":
                entries.append((path, sha))
    out = git("cat-file", "--batch", input="".join(s + "\n" for _, s in entries).encode())
    at = 0
    for path, _ in entries:
        end = out.index(b"\n", at)
        size = int(out[at:end].split()[2])
        yield path, out[end + 1:end + 1 + size]
        at = end + 2 + size


def main(argv):
    logs, revs = [], []
    args = iter(argv)
    for a in args:
        if a == "--log":
            logs.append(next(args))
        else:
            revs.append(a)
    os.chdir(git("rev-parse", "--show-toplevel").decode().strip())
    words = private_words()
    bad = 0
    for rev in revs or [None]:
        label = "" if rev is None else rev[:10] + ":"
        for path, data in files(rev):
            if data.startswith(COMPILED):
                print(f"{label}{path}: compiled program")
                bad += 1
                continue
            text = path + "\n" if b"\0" in data[:8000] else path + "\n" + data.decode("utf-8", "replace")
            for at, what, value in findings(text, words):
                print(f"{label}{path}:{text.count(chr(10), 0, at)}: {what}: {value}")
                bad += 1
    for span in logs:
        text = git("log", "--format=%B", *span.split()).decode("utf-8", "replace")
        for _, what, value in findings(text, words):
            print(f"commit message ({span}): {what}: {value}")
            bad += 1
        # Authors: only the private words, so that merging someone else's work
        # does not fail on their address.
        who = git("log", "--format=%ae%n%ce", *span.split()).decode("utf-8", "replace").lower()
        for word in words:
            if word in who:
                print(f"commit author ({span}): private word: {word}")
                bad += 1
    if bad:
        print(f"leak-check: {bad} finding(s). Use a made-up value, or add a truly public one "
              "to scripts/leak-check.py.", file=sys.stderr)
        return 1
    print("leak-check: clean" + ("" if words else " (general patterns only: no private word list)"))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
