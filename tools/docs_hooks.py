"""MkDocs hooks that publish the spec on the documentation site.

mkdocs.yml loads this file with `hooks:`. The spec stays in spec/, its only
copy: the build adds the files in SPEC_PAGES as pages, at the same paths they
have in the repository. A relative link, on any page, that leaves docs/ goes
to the spec page when it names one, and to the file on GitHub otherwise. So
docs/architecture.md can link to ../spec/file-spec.md, which works on GitHub
and on the site, and the spec's links to ../tools/check.py still resolve.
"""
from __future__ import annotations

import posixpath
import re
from pathlib import Path

from mkdocs.structure.files import File

ROOT = Path(__file__).resolve().parents[1]
BRANCH = "main"
SPEC_PAGES = ("spec/file-spec.md", "spec/schemas/README.md")

# A code span, which is left alone, or an inline link or image whose text may
# hold code spans. The target has no spaces or parentheses, as in this repo.
LINK_RE = re.compile(
    r"(?P<code>`+[^`]+?`+)"
    r"|(?P<head>!?\[(?:[^\[\]`]|`[^`]*`)*\]\()(?P<target>[^()\s]+)\)"
)
FENCE_RE = re.compile(r"^\s*(`{3,}|~{3,})")
EXTERNAL_RE = re.compile(r"^(?:[a-z][a-z0-9+.-]*:|#|/)", re.IGNORECASE)


def on_files(files, config):
    for src_uri in SPEC_PAGES:
        file = File.generated(config, src_uri, abs_src_path=str(ROOT / src_uri))
        # edit_uri is relative to docs/, so step out of it.
        file.edit_uri = posixpath.relpath(src_uri, "docs")
        files.append(file)
    return files


def on_page_markdown(markdown, page, config, files):
    page_src = page.file.src_uri
    repo_path = page_src if page_src in SPEC_PAGES else f"docs/{page_src}"
    repo_url = config.repo_url.rstrip("/")

    def rewrite(match):
        if match.group("code"):
            return match.group(0)
        target = match.group("target")
        if EXTERNAL_RE.match(target):
            return match.group(0)
        path, hash_, fragment = target.partition("#")
        resolved = posixpath.normpath(posixpath.join(posixpath.dirname(repo_path), path))
        if resolved.startswith("docs/") or resolved.startswith("../"):
            return match.group(0)
        if not (ROOT / resolved).exists():
            return match.group(0)
        if resolved in SPEC_PAGES or f"{resolved}/README.md" in SPEC_PAGES:
            page_path = resolved if resolved in SPEC_PAGES else f"{resolved}/README.md"
            new = posixpath.relpath(page_path, posixpath.dirname(page_src) or ".")
        else:
            kind = "tree" if (ROOT / resolved).is_dir() else "blob"
            new = f"{repo_url}/{kind}/{BRANCH}/{resolved}"
        return f"{match.group('head')}{new}{hash_}{fragment})"

    out, fence = [], None
    for line in markdown.splitlines(keepends=True):
        opened = FENCE_RE.match(line)
        if fence:
            if opened and opened.group(1).startswith(fence):
                fence = None
            out.append(line)
        elif opened:
            fence = opened.group(1)
            out.append(line)
        else:
            out.append(LINK_RE.sub(rewrite, line))
    return "".join(out)


def on_serve(server, config, builder):
    for src_uri in SPEC_PAGES:
        server.watch(str(ROOT / src_uri))
