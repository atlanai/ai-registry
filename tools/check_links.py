#!/usr/bin/env python3
"""Check that local links in the repository's Markdown files resolve.

Standard library only. It reads every Markdown file git tracks and checks each
inline link or image whose target is a relative path: the file or folder it
names must exist. Web links, mail links and links to an anchor on the same
page are skipped, and so is the anchor part of a relative link. Links inside
code spans and fenced code blocks are examples, not links.

    python3 tools/check_links.py

`mkdocs build --strict` checks the pages under docs/ as the site renders them;
this covers the README, the spec, the example registries and the skills too.
"""
from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
# Any indent, since a code block inside a list item is indented with it.
FENCE_RE = re.compile(r"^\s*(`{3,}|~{3,})")
# A code span, which is left alone, or an inline link or image whose text may
# hold code spans. The target ends at whitespace, so a title is not part of it.
LINK_RE = re.compile(
    r"(?P<code>`+[^`]+?`+)"
    r"|!?\[(?:[^\[\]`]|`[^`]*`)*\]\(<?(?P<target>[^()\s>]+)>?(?:\s+\"[^\"]*\")?\)"
)
EXTERNAL_RE = re.compile(r"^(?:[a-z][a-z0-9+.-]*:|#)", re.IGNORECASE)


def link_targets(text: str):
    """Yield (line number, target) for each relative link outside code."""
    fence = None
    for number, line in enumerate(text.splitlines(), start=1):
        opened = FENCE_RE.match(line)
        if fence:
            if opened and opened.group(1).startswith(fence):
                fence = None
            continue
        if opened:
            fence = opened.group(1)
            continue
        for match in LINK_RE.finditer(line):
            target = match.group("target")
            if target and not EXTERNAL_RE.match(target):
                yield number, target


def broken_links(path: Path, root: Path = REPO):
    """Return (line number, target) for each relative link in path that names nothing."""
    broken = []
    for number, target in link_targets(path.read_text(encoding="utf-8")):
        local = target.split("#", 1)[0]
        if not local:
            continue
        resolved = (root / local.lstrip("/")) if local.startswith("/") else (path.parent / local)
        if not resolved.exists():
            broken.append((number, target))
    return broken


def tracked_markdown(root: Path = REPO):
    listed = subprocess.check_output(
        ["git", "ls-files", "-z", "--", "*.md"], cwd=root
    ).decode("utf-8").split("\0")
    return [root / name for name in listed if name]


def main() -> int:
    problems = 0
    files = tracked_markdown()
    for path in files:
        for number, target in broken_links(path):
            print(f"error: {path.relative_to(REPO)}:{number}: {target} does not exist")
            problems += 1
    if problems:
        print(f"{problems} broken link(s)")
        return 1
    print(f"ok: local links in {len(files)} Markdown file(s) resolve")
    return 0


if __name__ == "__main__":
    sys.exit(main())
