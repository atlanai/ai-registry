import { Type } from "@sinclair/typebox";
import { type DoctorResult, JOB_PROBLEMS } from "#cli/commands/doctor/result.ts";
import { RUN_STATES, RUN_TRIGGERS } from "#core/run/model.ts";
import { RunCounts } from "./job.ts";
import { matching, oneOf, outputDocument } from "./match.ts";

const Flag = Type.Optional(Type.Boolean());

const LastRun = Type.Object(
  {
    id: Type.String(),
    state: oneOf(RUN_STATES),
    trigger: oneOf(RUN_TRIGGERS),
    finishedAtMs: Type.Optional(Type.Number({ description: "Milliseconds since the Unix epoch." })),
    counts: RunCounts,
    errorCode: Type.Optional(Type.String()),
    reason: Type.Optional(Type.String({ description: "Why it failed, from the daemon's log." })),
  },
  { additionalProperties: false, description: "The newest finished run." },
);

const JobHealth = Type.Object(
  {
    id: Type.String(),
    name: Type.String(),
    enabled: Type.Boolean(),
    lastHour: Type.Object(
      {
        runs: Type.Number(),
        watch: Type.Number({ description: "Started by an edit to a watched folder." }),
        changed: Type.Number({ description: "Changed at least one item." }),
        failed: Type.Number(),
      },
      { additionalProperties: false, description: "Runs requested in the last hour." },
    ),
    failing: Type.Number({ description: "Failed runs in a row, newest first." }),
    last: Type.Optional(LastRun),
    problem: Type.Optional(oneOf(JOB_PROBLEMS)),
    fix: Type.Optional(Type.String({ description: "Commands that show why, joined with ` && `." })),
  },
  { additionalProperties: false },
);

const Doctor = matching<DoctorResult>()(
  Type.Object(
    {
      problems: Type.Number({ description: "How many checks are not ok." }),
      checks: Type.Array(
        Type.Object(
          {
            name: Type.String({ description: "Stable, so a script can match on it." }),
            ok: Type.Boolean(),
            detail: Type.String(),
            fix: Type.Optional(
              Type.String({
                description: "What fixes or improves it; commands joined with ` && `.",
              }),
            ),
            info: Type.Optional(
              Type.Boolean({ description: "Worth knowing, with nothing to do." }),
            ),
          },
          { additionalProperties: false },
        ),
      ),
      adapters: Type.Array(
        Type.Object(
          {
            id: Type.String(),
            displayName: Type.String(),
            capabilities: Type.Object(
              {
                pinsSource: Type.Boolean(),
                publish: Type.Boolean(),
                auth: Type.Boolean(),
                messages: Flag,
                fileSpec: Flag,
                namespacePlugins: Flag,
                relationships: Flag,
                agentFolders: Flag,
              },
              {
                additionalProperties: false,
                description: "A flag it does not advertise is false.",
              },
            ),
          },
          { additionalProperties: false },
        ),
      ),
      jobs: Type.Array(JobHealth),
    },
    { additionalProperties: false },
  ),
);

export const OUTPUT = outputDocument("doctor", { doctor: Doctor });
