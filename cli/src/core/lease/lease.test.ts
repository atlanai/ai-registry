import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readdir, readFile, symlink, utimes, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect } from "vitest";
import { ErrorCode } from "#core/errors.ts";
import { writeAtomic } from "#core/fs/atomic.ts";
import { test } from "#test/kit/fixtures.ts";
import { LeaseBusyError, LeaseError } from "./errors.ts";
import type { LeaseHolder } from "./holder.ts";
import { acquire, breakLease, type Lease, readLease, withLease } from "./lease.ts";
import { leaseKey } from "./location.ts";

let home: string;
let env: NodeJS.ProcessEnv;

const scope = (lock: string) => ({ scope: "project" as const, lock });

function leaseMeta(lock: string): string {
  return join(home, "leases", `${leaseKey({ lock })}.lease`, "meta.json");
}

async function age(lock: string, ms: number): Promise<void> {
  const when = new Date(Date.now() - ms);
  await utimes(leaseMeta(lock), when, when);
}

/** Rewrites a lease as another process left it: that holder, and a stale heartbeat. */
async function heldBy(lock: string, holder: { pid: number; host?: string }): Promise<void> {
  const meta = leaseMeta(lock);
  await mkdir(dirname(meta), { recursive: true });
  const current = await readFile(meta, "utf8").then(JSON.parse, () => ({
    id: "left-behind",
    scope: "project",
    lock,
    acquiredAtMs: Date.now(),
  }));
  await writeFile(meta, JSON.stringify({ ...current, host: hostname(), ...holder }));
  await age(lock, 60_000);
}

/** Returns the holder written on disk while the scope was held. */
async function take(roots: { scope: "project"; lock: string }): Promise<LeaseHolder | undefined> {
  const taken = await acquire(roots, { env });
  const holder = await readLease(roots, env);
  await taken.release();
  return holder?.id === taken.id ? holder : undefined;
}

let children: ChildProcess[];

/** A process that is still running, as a paused command would be. */
function running(): number {
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
  children.push(child);
  return child.pid as number;
}

async function exited(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await once(child, "exit");
  return child.pid as number;
}

test.beforeEach(async ({ tmp }) => {
  home = tmp;
  env = { AIREG_HOME: home };
  children = [];
});

afterEach(async () => {
  for (const child of children) child.kill("SIGKILL");
});

describe("acquire", () => {
  test("grants the scope to one holder and refuses a second, naming the holder", async () => {
    const roots = scope(join(home, "manifest.lock.yml"));
    const held = await acquire(roots, { env });

    const error = await acquire(roots, { env }).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(LeaseBusyError);
    expect((error as LeaseBusyError).holder?.pid).toBe(process.pid);
    await held.release();

    const after = await acquire(roots, { env });
    await after.release();
  });
});

describe("reclaiming a stale lease", () => {
  test("reclaims a stale lease whose holder has exited", async () => {
    const roots = scope(join(home, "manifest.lock.yml"));
    await heldBy(roots.lock, { pid: await exited() });

    expect(await take(roots)).toMatchObject({ pid: process.pid });
  });

  test("keeps a stale lease whose holder is still running on this host", async () => {
    const roots = scope(join(home, "manifest.lock.yml"));
    await heldBy(roots.lock, { pid: running() });

    // A paused command cannot heartbeat, but taking its scope would lose its write.
    await expect(acquire(roots, { env })).rejects.toThrow(LeaseBusyError);
  });

  test("does not release a lease that was reclaimed by someone else", async () => {
    const roots = scope(join(home, "manifest.lock.yml"));
    const mine = await acquire(roots, { env });
    await heldBy(roots.lock, { pid: await exited() });
    const theirs = await acquire(roots, { env });

    await mine.release();
    expect((await readLease(roots, env))?.id).toBe(theirs.id);
    await theirs.release();
  });
});

describe("where leases live", () => {
  test("excludes writers of one project whatever their aireg home", async () => {
    const roots = scope(join(home, "project", ".registry", "manifest.lock.yml"));
    const other = { AIREG_HOME: join(home, "other-home") };
    const held = await acquire(roots, { env });

    await expect(acquire(roots, { env: other })).rejects.toThrow(LeaseBusyError);
    expect(await readdir(join(home, "project", ".registry", "leases"))).toContain(
      `${leaseKey(roots)}.lease`,
    );
    await held.release();
  });

  /** A cloned project whose committed lease folder links out of it, to a stale lease and lock. */
  async function linkedOut() {
    const project = join(home, "cloned");
    const outside = join(home, "outside");
    await mkdir(join(project, ".registry"), { recursive: true });
    const roots = scope(join(project, ".registry", "manifest.lock.yml"));
    const planted = join(outside, `${leaseKey(roots)}.lease`);
    await mkdir(planted, { recursive: true });
    await mkdir(join(outside, ".coordination"));
    const meta = JSON.stringify({ id: "planted", host: hostname(), pid: await exited() });
    await writeFile(join(planted, "meta.json"), meta);
    const past = new Date(Date.now() - 60_000);
    await utimes(join(planted, "meta.json"), past, past);
    await utimes(join(outside, ".coordination"), past, past);
    await symlink(outside, join(project, ".registry", "leases"));
    const untouched = async () => {
      expect((await readdir(outside)).sort()).toEqual([".coordination", basename(planted)]);
      expect(await readFile(join(planted, "meta.json"), "utf8")).toBe(meta);
    };
    return { roots, untouched };
  }

  test("takes no lease through a lease folder that links out of the project", async () => {
    const { roots, untouched } = await linkedOut();

    await expect(acquire(roots, { env })).rejects.toMatchObject({
      code: ErrorCode.Invalid,
      hint: "Replace .registry/leases with a real folder.",
    });
    await untouched();
  });
});

describe("withLease", () => {
  test("releases the scope when the body throws", async () => {
    const roots = scope(join(home, "manifest.lock.yml"));

    await expect(
      withLease(roots, { env }, async () => {
        throw new Error("apply failed");
      }),
    ).rejects.toThrow("apply failed");

    expect(await take(roots)).toMatchObject({ pid: process.pid });
  });
});

describe("fencing", () => {
  /** Inside a lease, hands it to another holder the way `unlock` and a new command would. */
  async function takenOver(roots: ReturnType<typeof scope>, theirs: Lease[]): Promise<void> {
    const mine = await readLease(roots, env);
    await breakLease(roots, mine?.id as string, env);
    theirs.push(await acquire(roots, { env }));
  }

  test("stops a holder that lost its lease before it writes the lock", async () => {
    const roots = scope(join(home, "manifest.lock.yml"));
    await writeFile(roots.lock, "theirs\n");
    const theirs: Lease[] = [];

    const error = await withLease(roots, { env }, async () => {
      await takenOver(roots, theirs);
      await writeAtomic(roots.lock, "mine\n");
    }).catch((reason: unknown) => reason);

    expect(error).toBeInstanceOf(LeaseError);
    expect(error).toMatchObject({ reason: "lease_lost", hint: "Run the command again." });
    expect(await readFile(roots.lock, "utf8")).toBe("theirs\n");
    expect((await readdir(home)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect((await readLease(roots, env))?.id).toBe(theirs[0]?.id);
    await theirs[0]?.release();
  });
});

describe("leaseKey", () => {
  test("treats a symlinked route to one project as the same scope", async () => {
    const real = join(home, "project");
    const via = join(home, "link");
    await mkdir(join(real, ".registry"), { recursive: true });
    await symlink(real, via);

    const lock = (project: string) => join(project, ".registry", "aireg.lock");
    expect(leaseKey({ lock: lock(via) })).toBe(leaseKey({ lock: lock(real) }));

    // Otherwise two processes reaching one project by different paths both write.
    const held = await acquire(scope(lock(real)), { env });
    await expect(acquire(scope(lock(via)), { env })).rejects.toThrow(LeaseBusyError);
    await held.release();
  });
});
