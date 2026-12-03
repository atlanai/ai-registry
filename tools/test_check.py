#!/usr/bin/env python3
"""Exercise check.py on copies of the example registries."""

import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parent.parent
CHECK = ROOT / "tools" / "check.py"
SKILL = Path("artifacts", "engineering", "skill", "pr-review")


class CheckFixTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.temp = Path(temporary.name).resolve()
        self.registry = self.temp / "registry"
        shutil.copytree(ROOT / "examples" / "acme-registry", self.registry)
        self.outside = self.temp / "outside"
        self.outside.mkdir()

    def check(self, *args):
        return subprocess.run(
            [sys.executable, "-I", str(CHECK), str(self.registry), *args],
            text=True, capture_output=True,
        )

    def link(self, relative):
        """Move a registry file or folder outside and leave a symlink in its place."""
        source = self.registry / relative
        target = self.outside / source.name
        shutil.move(str(source), str(target))
        try:
            source.symlink_to(target, target_is_directory=target.is_dir())
        except OSError as error:
            self.skipTest(f"cannot create symlinks here: {error}")
        return target

    def snapshot(self):
        return {
            path.relative_to(self.outside): path.read_bytes()
            for path in sorted(self.outside.rglob("*")) if path.is_file()
        }

    def stale(self, path):
        """Compact a JSON file and break its first file digest, if it has one,
        so --fix rewrites it."""
        document = json.loads(path.read_text(encoding="utf-8"))
        if "files" in document:
            document["files"][0]["digest"] = "sha256:" + "0" * 64
        path.write_text(json.dumps(document), encoding="utf-8")

    def assert_refused(self, *stale):
        for path in stale:
            self.stale(path)
        before = self.snapshot()
        result = self.check("--fix")
        self.assertEqual(self.snapshot(), before, "a file outside the registry was rewritten")
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("symlink", result.stdout)

    def test_fix_restores_a_stale_artifact_to_the_example(self):
        example = ROOT / "examples" / "acme-registry"
        self.stale(self.registry / SKILL / "1.2.0" / "artifact.json")
        result = self.check("--fix")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        for path in sorted(example.rglob("*")):
            if path.is_file():
                copy = self.registry / path.relative_to(example)
                self.assertEqual(copy.read_bytes(), path.read_bytes(), path)

    def test_linked_index_is_not_rewritten(self):
        self.assert_refused(self.link("index.json"))

    def test_linked_artifact_is_not_rewritten(self):
        self.assert_refused(self.link(SKILL / "1.2.0" / "artifact.json"))

    def test_linked_namespace_is_not_read_or_rewritten(self):
        namespace = self.link(Path("artifacts", "engineering"))
        self.assert_refused(
            namespace / "skill" / "pr-review" / "versions.json",
            namespace / "skill" / "pr-review" / "1.2.0" / "artifact.json",
        )

    def test_linked_artifacts_folder_is_not_read_or_rewritten(self):
        artifacts = self.link("artifacts")
        self.assert_refused(artifacts / "engineering" / "skill" / "pr-review" / "versions.json")

    def test_linked_vendored_schema_is_not_read(self):
        self.link(Path("kinds", "vendor", "mcp", "2025-12-11", "server.schema.json"))
        result = self.check()
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("kinds/vendor/mcp/2025-12-11/server.schema.json: is a symlink", result.stdout)


FORK = Path("artifacts", "platform", "skill", "pr-review", "1.0.0", "artifact.json")
COPY = Path("artifacts", "platform", "skill", "pr-review-security", "1.0.0", "artifact.json")


class DerivedFromTests(unittest.TestCase):
    """derived_from edges in examples/fork-registry, file spec section 3.4.1."""

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.registry = Path(temporary.name).resolve() / "registry"
        shutil.copytree(ROOT / "examples" / "fork-registry", self.registry)

    def check(self, *args):
        return subprocess.run(
            [sys.executable, "-I", str(CHECK), str(self.registry), *args],
            text=True, capture_output=True,
        )

    def edit_edge(self, path, **changes):
        """Change the first relationship of an envelope; None removes a field."""
        envelope_path = self.registry / path
        envelope = json.loads(envelope_path.read_text(encoding="utf-8"))
        edge = envelope["relationships"][0]
        for key, value in changes.items():
            if value is None:
                edge.pop(key, None)
            else:
                edge[key] = value
        envelope_path.write_text(json.dumps(envelope), encoding="utf-8")

    def test_fork_registry_passes_without_warnings(self):
        result = self.check()
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("(0 warning(s))", result.stdout)

    def test_cross_registry_edge_pins_the_upstream_release(self):
        edge = json.loads((self.registry / FORK).read_text(encoding="utf-8"))["relationships"][0]
        acme = ROOT / "examples" / "acme-registry"
        self.assertEqual(json.loads((acme / "registry.json").read_text(encoding="utf-8"))["url"],
                         edge["registry_url"])
        namespace, kind, rest = edge["to"].split("/")
        name, version = rest.split("@")
        versions = json.loads((acme / "artifacts" / namespace / kind / name / "versions.json")
                              .read_text(encoding="utf-8"))
        row = next(row for row in versions["versions"] if row["version"] == version)
        self.assertEqual(row["digest"], edge["digest"])

    def test_same_registry_digest_must_match_the_source(self):
        self.edit_edge(COPY, digest="sha256:" + "0" * 64)
        result = self.check("--fix")
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("derived_from platform/skill/pr-review@1.0.0 digest", result.stdout)

    def test_cross_registry_edge_needs_a_digest(self):
        self.edit_edge(FORK, digest=None)
        result = self.check("--fix")
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("names a registry_url, so it needs a sha256 digest", result.stdout)

    def test_registry_url_only_on_derived_from(self):
        self.edit_edge(FORK, rel_type="depends_on")
        result = self.check("--fix")
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("registry_url is allowed only on a derived_from edge", result.stdout)

    def test_own_registry_url_is_the_same_root(self):
        self.edit_edge(COPY, registry_url="https://registry.globex.example")
        result = self.check("--fix")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertIn("(0 warning(s))", result.stdout)

    def test_own_registry_url_digest_must_match_the_source(self):
        self.edit_edge(COPY, registry_url="https://registry.globex.example", digest="sha256:" + "0" * 64)
        result = self.check("--fix")
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("derived_from platform/skill/pr-review@1.0.0 digest", result.stdout)

    def test_one_source_per_version(self):
        envelope_path = self.registry / COPY
        envelope = json.loads(envelope_path.read_text(encoding="utf-8"))
        envelope["relationships"].append({
            "rel_type": "derived_from",
            "to": "engineering/skill/pr-review@1.2.0",
            "registry_url": "https://registry.acme.example",
            "digest": "sha256:9cf62f496323323fae1dd9a27181de692a9dcfd8d2151d52bd1c3d36bfec6834",
        })
        envelope_path.write_text(json.dumps(envelope), encoding="utf-8")
        result = self.check("--fix")
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("carries 2 derived_from edges", result.stdout)

    def test_source_is_of_the_same_kind(self):
        self.edit_edge(FORK, to="engineering/agent/reviewer@0.3.0")
        result = self.check("--fix")
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn("derived_from engineering/agent/reviewer@0.3.0 is not a skill", result.stdout)

    def test_release_without_derived_from_still_validates(self):
        envelope_path = self.registry / COPY
        envelope = json.loads(envelope_path.read_text(encoding="utf-8"))
        del envelope["relationships"]
        envelope_path.write_text(json.dumps(envelope), encoding="utf-8")
        result = self.check("--fix")
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        acme = subprocess.run(
            [sys.executable, "-I", str(CHECK), str(ROOT / "examples" / "acme-registry")],
            text=True, capture_output=True,
        )
        self.assertEqual(acme.returncode, 0, acme.stdout + acme.stderr)


if __name__ == "__main__":
    unittest.main()
