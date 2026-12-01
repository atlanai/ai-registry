# fork-registry

A second file-spec root, owned by `globex`, whose two skills record where they came from with a `derived_from` edge ([file spec](../../spec/file-spec.md) section 3.4.1). Read it beside [acme-registry](../acme-registry/README.md), which holds the upstream release.

```
registry.json                                                discovery: slug globex, url https://registry.globex.example
index.json                                                   catalog
artifacts/platform/skill/pr-review/1.0.0/                    a fork of acme's engineering/skill/pr-review@1.2.0
artifacts/platform/skill/pr-review-security/1.0.0/           a copy of platform/skill/pr-review@1.0.0, in this root
```

## A fork from another root

`platform/skill/pr-review@1.0.0` adapts acme's release. Its envelope names the source by ref, by the source root's `registry.json` `url`, and by the source version's content digest:

```json
"relationships": [
  {
    "rel_type": "derived_from",
    "to": "engineering/skill/pr-review@1.2.0",
    "registry_url": "https://registry.acme.example",
    "digest": "sha256:9cf62f496323323fae1dd9a27181de692a9dcfd8d2151d52bd1c3d36bfec6834"
  }
]
```

The three fields fit together the way a client resolves any ref (section 6), only against another root:

1. `registry_url` equals the `url` in [`acme-registry/registry.json`](../acme-registry/registry.json), so it says which root holds the source.
2. `to` is read in that root: `artifacts/engineering/skill/pr-review/versions.json`, row `1.2.0`.
3. `digest` equals that row's `digest`, and the content digest of `artifacts/engineering/skill/pr-review/1.2.0/artifact.json`. If acme ever served different bytes under that ref, the mismatch would show.

## A copy in the same root

`platform/skill/pr-review-security@1.0.0` narrows the fork to security review. Its source sits in this root, so the edge has no `registry_url`; it carries the optional `digest`, which `tools/check.py` compares with the fork's content digest:

```json
"relationships": [
  {
    "rel_type": "derived_from",
    "to": "platform/skill/pr-review@1.0.0",
    "digest": "sha256:8de631b2c0d29a61e2fdaa3ac1b77321e26074c1553af31bdd5c2eba32232618"
  }
]
```

## What the edges do not do

Neither edge changes how either skill resolves or installs, and neither inherits a status: if acme deprecates, yanks or blocks `1.2.0`, this root's versions keep their own status in their own `versions.json`. A release with no `derived_from` edge, such as everything in acme-registry, has unknown lineage and is just as valid.

## Checking it

```
python3 tools/check.py examples/fork-registry
```

checks this root as it checks any other, and checks the same-root edge's digest. It does not read acme-registry, since a checker reads one root; `tools/test_check.py` asserts that the fork's edge matches acme's `versions.json`.
