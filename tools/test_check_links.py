#!/usr/bin/env python3
"""Tests for tools/check_links.py."""

from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parent))
import check_links  # noqa: E402


class BrokenLinksTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()
        (self.root / "spec").mkdir()
        (self.root / "spec" / "file-spec.md").write_text("# Spec\n", encoding="utf-8")
        (self.root / "docs").mkdir()

    def broken(self, text: str, name: str = "docs/page.md"):
        path = self.root / name
        path.write_text(text, encoding="utf-8")
        return check_links.broken_links(path, self.root)

    def test_a_link_to_a_file_that_exists_passes(self):
        self.assertEqual(self.broken("See [the spec](../spec/file-spec.md#4-digests).\n"), [])

    def test_a_link_to_a_folder_that_exists_passes(self):
        self.assertEqual(self.broken("See [spec](../spec/).\n"), [])

    def test_a_link_to_a_missing_file_is_reported_with_its_line(self):
        self.assertEqual(
            self.broken("# Page\n\nSee [gone](../spec/gone.md).\n"),
            [(3, "../spec/gone.md")],
        )

    def test_a_missing_image_is_reported(self):
        self.assertEqual(self.broken("![figure](assets/none.svg)\n"), [(1, "assets/none.svg")])

    def test_a_root_relative_link_resolves_from_the_repository(self):
        self.assertEqual(self.broken("[spec](/spec/file-spec.md) [gone](/nowhere.md)\n"),
                         [(1, "/nowhere.md")])

    def test_a_title_is_not_part_of_the_target(self):
        self.assertEqual(self.broken('[spec](../spec/file-spec.md "The spec")\n'), [])

    def test_web_mail_and_anchor_links_are_skipped(self):
        text = "[a](https://example.test/x.md) [b](mailto:a@example.test) [c](#section)\n"
        self.assertEqual(self.broken(text), [])

    def test_code_spans_and_fenced_blocks_are_skipped(self):
        text = (
            "Write `[text](missing.md)` to link.\n"
            "```markdown\n[text](missing.md)\n```\n"
            "  ~~~\n  [text](missing.md)\n  ~~~\n"
        )
        self.assertEqual(self.broken(text), [])

    def test_link_text_with_a_code_span_is_still_checked(self):
        self.assertEqual(self.broken("[`gone.md`](gone.md)\n"), [(1, "gone.md")])


if __name__ == "__main__":
    unittest.main()
