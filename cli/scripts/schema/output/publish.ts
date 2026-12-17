import { Type } from "@sinclair/typebox";
import { KINDS } from "#adapter/kinds.ts";
import type { PublishReport } from "#cli/commands/publish/result.ts";
import { ErrorCode } from "#core/errors.ts";
import { matching, oneOf, outputDocument } from "./match.ts";

const Kind = oneOf(KINDS);

const Paths = Type.Array(Type.String());

const Artifact = Type.Object(
  {
    name: Type.String(),
    kind: Kind,
    registry: Type.String({
      description: "The registry's name, or for `--to <folder>`, the folder as `--to` gave it.",
    }),
    namespace: Type.String(),
    from: Type.Union([Type.String(), Type.Null()], {
      description: "The version published before, or `null` for a new artifact.",
    }),
    version: Type.String(),
    digest: Type.String({
      description: "The content's identity: its files and dependencies, not its version.",
    }),
    belowLatest: Type.Boolean(),
    published: Type.Boolean({
      description:
        "Whether this run wrote it: `false` for one already published, one refused, or under `--dry-run`.",
    }),
    status: Type.Optional(
      oneOf(["published", "unchanged", "held", "refused"], {
        description:
          "What this run did with it. `held`: the registry took it but does not serve it yet, such as while it awaits review. Absent under `--dry-run` and for one never sent.",
      }),
    ),
    dependsOn: Type.Array(Type.Object({ to: Type.String() }, { additionalProperties: false })),
    withheld: Type.Optional(
      Type.Object(
        {
          version: Type.String(),
          status: Type.String({ description: "Such as `blocked`, `pending_review` or `draft`." }),
          reason: Type.Optional(Type.String()),
        },
        {
          additionalProperties: false,
          description:
            "The version the registry would serve, when its status holds it back instead.",
        },
      ),
    ),
    files: Type.Optional(Paths),
    filesChanged: Type.Optional(
      Type.Object(
        { added: Paths, changed: Paths, removed: Paths },
        { additionalProperties: false },
      ),
    ),
    dependsOnChanged: Type.Optional(
      Type.Object({ added: Paths, removed: Paths }, { additionalProperties: false }),
    ),
  },
  { additionalProperties: false },
);

const Skipped = Type.Object(
  {
    name: Type.String(),
    kind: Kind,
    path: Type.String({ description: "Where it is, relative to the project." }),
    reason: Type.String(),
  },
  { additionalProperties: false },
);

const Refused = Type.Object(
  {
    name: Type.String(),
    kind: Kind,
    registry: Type.String(),
    namespace: Type.String(),
    version: Type.String({ description: "The version this run tried to publish." }),
    code: oneOf(Object.values(ErrorCode), {
      description: "The error code `aireg` reports for this failure.",
    }),
    message: Type.String(),
    hint: Type.Optional(Type.String()),
    adapter: Type.Optional(Type.String({ description: "The id of the adapter that refused it." })),
    trace: Type.Optional(
      Type.String({ description: "The registry's id for the failed request, for its operator." }),
    ),
  },
  { additionalProperties: false },
);

const Publish = matching<PublishReport>()(
  Type.Object(
    {
      dryRun: Type.Boolean(),
      target: Type.Union(
        [
          Type.Object(
            { registry: Type.String(), namespace: Type.String() },
            { additionalProperties: false },
          ),
          Type.Null(),
        ],
        { description: "Where exports went; `null` when each went where it came from." },
      ),
      artifacts: Type.Array(Artifact),
      skipped: Type.Array(Skipped),
      refused: Type.Array(Refused, {
        description:
          "What a registry refused while the rest was published. Not empty under `ok: false`, beside `error`.",
      }),
    },
    { additionalProperties: false },
  ),
);

export const OUTPUT = outputDocument("publish", { publish: Publish });
