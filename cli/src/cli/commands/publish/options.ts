import type { Bump } from "#adapter/semver.ts";

export const PUBLISH_FORMATS = ["text", "markdown"] as const;
type PublishFormat = (typeof PUBLISH_FORMATS)[number];

export interface Own extends Record<string, unknown> {
  to?: string;
  bump?: Bump;
  message?: string;
  "changed-since"?: string;
  format?: PublishFormat;
}
