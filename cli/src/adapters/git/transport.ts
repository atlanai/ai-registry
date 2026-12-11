import { onPath, programPath, withAbsolutePath } from "#adapter/index.ts";
import { retrying } from "#adapter/retry.ts";
import { GitError, type GitLimits } from "./exec.ts";
import { type SourceSpec, sshUrl } from "./url.ts";

export interface Attempt {
  label: "https" | "gh" | "ssh" | "direct";
  url: string;
  /** Options git takes before its command on this rung: gh's sign-in on the gh rung. */
  config: readonly string[];
}

/** No other helper, then gh's as `gh auth setup-git` writes it, quoted for the shell git runs it in. */
function ghCredentials(env: NodeJS.ProcessEnv): readonly string[] {
  const gh = programPath("gh", withAbsolutePath(env)) ?? "gh";
  const quoted = `'${gh.replaceAll("'", "'\\''")}'`;
  return ["-c", "credential.helper=", "-c", `credential.helper=!${quoted} auth git-credential`];
}

export function attempts(spec: SourceSpec, env: NodeJS.ProcessEnv = process.env): Attempt[] {
  if (spec.kind === "path") return [{ label: "direct", url: spec.location, config: [] }];

  const ssh = sshUrl(spec);
  const isSsh = /^[\w.-]+@[\w.-]+:(?!\/)/.test(spec.location) || spec.location.startsWith("ssh://");
  // Another transport rebuilt from host and slug would sign in as someone else, or
  // reach another service on the default port, so this address is tried as written.
  if (spec.exact === true) {
    return [{ label: isSsh ? "ssh" : "https", url: spec.location, config: [] }];
  }

  if (isSsh) {
    const https =
      spec.host !== undefined && spec.slug !== undefined
        ? `https://${spec.host}/${spec.slug}.git`
        : undefined;
    const ladder: Attempt[] = [{ label: "ssh", url: spec.location, config: [] }];
    if (https !== undefined) ladder.push({ label: "https", url: https, config: [] });
    return ladder;
  }

  const ladder: Attempt[] = [{ label: "https", url: spec.location, config: [] }];
  // gh reads github.com: on any other host the same owner/repo is someone else's repository.
  const slug = spec.host?.toLowerCase() === "github.com" ? spec.slug : undefined;
  if (slug !== undefined && !slug.startsWith("-") && onPath("gh", env)) {
    // A whole URL, as a bare owner/repo is read on GH_HOST or whichever host gh signed in to.
    ladder.push({ label: "gh", url: `https://github.com/${slug}`, config: ghCredentials(env) });
  }
  if (ssh !== undefined) ladder.push({ label: "ssh", url: ssh, config: [] });
  return ladder;
}

/**
 * One ladder for ls-remote, fetch and clone, so they cannot drift. A transient failure is tried
 * again on the same rung first; a failure retrying cannot fix ends the walk.
 */
export async function overLadder<T>(
  spec: SourceSpec,
  limits: GitLimits,
  run: (attempt: Attempt) => Promise<T>,
): Promise<T> {
  const ladder = attempts(spec);
  let last: unknown;
  for (const attempt of ladder) {
    try {
      // Retries start only within one timeout of the rung's first try, so they cannot stack up.
      return await retrying(() => run(attempt), {
        retries: limits.retries ?? 0,
        transient: (error) => error instanceof GitError && error.transient,
        signal: limits.signal,
        deadline: Date.now() + limits.timeoutMs,
      });
    } catch (error) {
      last = error;
      if (limits.signal?.aborted === true) break;
      if (error instanceof GitError && error.failure === "not_found") break;
    }
  }
  throw describeFailure(last, spec, ladder);
}

/** Git's own wording names neither the source nor the fix; resolving then fails the way cloning does. */
function describeFailure(error: unknown, spec: SourceSpec, ladder: readonly Attempt[]): Error {
  if (!(error instanceof GitError)) {
    return error instanceof Error ? error : new Error(String(error));
  }

  const tried = ladder.map((a) => a.label).join(", ");
  const host = spec.host ?? "the host";

  switch (error.failure) {
    case "unauthorized":
      if (error.sso) {
        return new GitError(
          error.failure,
          `${host} blocked access to ${spec.location}: the organization requires SAML single sign-on.`,
          {
            stderr: error.stderr,
            hint: "Authorize your credentials for that organization, then run the command again.",
          },
        );
      }
      return new GitError(error.failure, `Cannot read ${spec.location} (tried ${tried}).`, {
        stderr: error.stderr,
        hint: `Check your access with \`gh auth status -h ${host}\` or \`ssh -T git@${host}\`.`,
      });
    case "not_found":
      return new GitError(
        error.failure,
        `${spec.location} is not a repository, or you cannot see it.`,
        { stderr: error.stderr },
      );
    default:
      return error;
  }
}
