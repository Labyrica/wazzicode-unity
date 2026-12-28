import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { promises as fs, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const projectTails = new Map<string, Promise<void>>();

interface ProjectWriteHold {
  active: boolean;
  /** Settles once every nested call started under this hold has finished. */
  nested: Promise<void>;
}
/** The projects the current async call chain already holds, by canonical path. */
const heldProjects = new AsyncLocalStorage<ReadonlyMap<string, ProjectWriteHold>>();

/**
 * Outlasts unity_verify on default budgets, which may spend 17 minutes launching, refreshing,
 * compiling and testing. A player build or headless test run may hold the project for longer; a
 * caller waiting behind one gets PROJECT_BUSY with the holder and can do something else meanwhile.
 */
export const PROJECT_WRITE_LOCK_TIMEOUT_MS = 20 * 60_000;
export const PROJECT_WRITE_LOCK_STALE_MS = 30_000;
const PROJECT_WRITE_LOCK_POLL_MS = 40;
const WRITE_LOCK = "write.lock";

export interface ProjectWriteLockOptions {
  timeoutMs?: number;
  staleMs?: number;
  pollMs?: number;
  operation?: string;
  /** Once aborted, a call that is still waiting never runs its operation. */
  signal?: AbortSignal;
}

export interface ProjectWriteLockHolder {
  pid: number;
  hostname: string;
  createdAt: number;
  operation?: string;
}

interface ProjectWriteLockOwner extends ProjectWriteLockHolder {
  token: string;
}

/** What one waiter has seen of the holder's heartbeat, which is the lock directory's mtime. */
interface ObservedHeartbeat {
  mtimeMs: number;
  checkedAt: number;
  silentMs: number;
}

export class ProjectWriteLockError extends Error {
  readonly kind: "timeout" | "unavailable";
  readonly holder?: ProjectWriteLockHolder;

  constructor(
    kind: "timeout" | "unavailable",
    message: string,
    holder?: ProjectWriteLockHolder,
    cause?: unknown,
  ) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "ProjectWriteLockError";
    this.kind = kind;
    this.holder = holder;
  }
}

/**
 * Runs `operation` while no other caller, in this process or another, holds the same project.
 *
 * Re-entrant: a call made from inside `operation` joins the hold instead of deadlocking on it, so a
 * batch can hold the project across writes that lock on their own. Nested calls still run one at a
 * time, the hold outlasts all of them, and work that escapes `operation` queues like any other caller.
 */
export async function withProjectWriteLock<T>(
  projectPath: string,
  operation: () => Promise<T>,
  options: ProjectWriteLockOptions = {},
): Promise<T> {
  const timeoutMs = boundedDuration(options.timeoutMs, PROJECT_WRITE_LOCK_TIMEOUT_MS, 1, 30 * 60_000, "timeoutMs");
  const deadline = Date.now() + timeoutMs;
  const resolved = path.resolve(projectPath);
  let key: string;
  try {
    // Synchronous, so a call takes its place in the queue, or joins a hold, the moment it is made.
    key = realpathSync.native(resolved);
  } catch {
    key = resolved;
  }

  const outer = heldProjects.getStore()?.get(key);
  if (outer?.active) {
    const run = outer.nested.then(() => {
      options.signal?.throwIfAborted();
      return runHolding(key, operation);
    });
    outer.nested = run.then(() => undefined, () => undefined);
    return run;
  }

  const previous = projectTails.get(key) ?? Promise.resolve();
  let releaseQueue = (): void => undefined;
  const current = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });
  const tail = previous.catch(() => undefined).then(() => current);
  projectTails.set(key, tail);

  let releaseFilesystem: (() => Promise<void>) | undefined;
  try {
    const reached = await waitForQueue(previous.catch(() => undefined), timeoutMs);
    const remaining = deadline - Date.now();
    if (!reached || remaining <= 0) throw await timedOut(lockPaths(key, WRITE_LOCK).ownerPath);
    releaseFilesystem = await acquireFilesystemLock(key, WRITE_LOCK, { ...options, timeoutMs: remaining });
    options.signal?.throwIfAborted();
    return await runHolding(key, operation);
  } finally {
    try {
      try {
        await releaseFilesystem?.();
      } catch (error) {
        throw new ProjectWriteLockError(
          "unavailable",
          `The project write finished, but its lock could not be released: ${error instanceof Error ? error.message : String(error)}`,
          undefined,
          error,
        );
      }
    } finally {
      releaseQueue();
      if (projectTails.get(key) === tail) projectTails.delete(key);
    }
  }
}

async function runHolding<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const hold: ProjectWriteHold = { active: true, nested: Promise.resolve() };
  try {
    return await heldProjects.run(new Map(heldProjects.getStore()).set(key, hold), operation);
  } finally {
    hold.active = false;
    await hold.nested;
  }
}

function lockPaths(projectPath: string, name: string): { lockPath: string; ownerPath: string } {
  const lockPath = path.join(projectPath, ".unity-vibe", name);
  return { lockPath, ownerPath: path.join(lockPath, "owner.json") };
}

async function timedOut(ownerPath: string): Promise<ProjectWriteLockError> {
  const holder = publicHolder(await readOwner(ownerPath));
  return new ProjectWriteLockError(
    "timeout",
    `Timed out waiting for ${holder?.operation ? `'${holder.operation}'` : "another operation"} to finish with this project.`,
    holder,
  );
}

/** Takes the lock directory `.unity-vibe/<name>` for this process. Resolves to the function that releases it. */
export async function acquireFilesystemLock(
  projectPath: string,
  name: string,
  options: ProjectWriteLockOptions,
): Promise<() => Promise<void>> {
  const timeoutMs = boundedDuration(options.timeoutMs, PROJECT_WRITE_LOCK_TIMEOUT_MS, 1, 30 * 60_000, "timeoutMs");
  const staleMs = boundedDuration(options.staleMs, PROJECT_WRITE_LOCK_STALE_MS, 100, 15 * 60_000, "staleMs");
  const pollMs = boundedDuration(options.pollMs, PROJECT_WRITE_LOCK_POLL_MS, 5, 1_000, "pollMs");
  const { lockPath, ownerPath } = lockPaths(projectPath, name);
  try {
    await fs.mkdir(path.dirname(lockPath), { recursive: true });
  } catch (error) {
    throw unavailable(projectPath, name, error);
  }

  const deadline = Date.now() + timeoutMs;
  const localHostname = os.hostname();
  const token = randomUUID();
  const heartbeat: ObservedHeartbeat = { mtimeMs: Number.NaN, checkedAt: 0, silentMs: 0 };
  for (;;) {
    const owner: ProjectWriteLockOwner = {
      pid: process.pid,
      hostname: localHostname,
      createdAt: Date.now(),
      token,
      ...(options.operation ? { operation: options.operation.slice(0, 128) } : {}),
    };
    try {
      await fs.mkdir(lockPath, { mode: 0o700 });
      try {
        // An agent that is stopped here leaves the folder behind, and checkpoints run `git add -A`.
        await fs.writeFile(path.join(lockPath, ".gitignore"), "*\n");
        await writeOwner(ownerPath, owner);
      } catch (error) {
        await removeLockDirectory(lockPath);
        throw error;
      }
      const heartbeatMs = Math.max(50, Math.min(2_000, Math.floor(staleMs / 3)));
      const beat = setInterval(() => {
        const now = new Date();
        void fs.utimes(lockPath, now, now).catch(() => undefined);
      }, heartbeatMs);
      beat.unref();
      return async () => {
        clearInterval(beat);
        const currentOwner = await readOwner(ownerPath);
        if (currentOwner?.token !== token) return;
        const releasedPath = `${lockPath}.released.${token}`;
        for (let attempt = 1; ; attempt++) {
          try {
            await fs.rename(lockPath, releasedPath);
            break;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
            // Windows refuses the rename for the moment in which a waiter has owner.json open.
            if (attempt === 10) throw error;
            await delay(20);
          }
        }
        await removeLockDirectory(releasedPath).catch(() => undefined);
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw unavailable(projectPath, name, error);
      }
      try {
        if (await recoverStaleLock(lockPath, ownerPath, staleMs, pollMs, localHostname, heartbeat)) continue;
      } catch (recoveryError) {
        throw unavailable(projectPath, name, recoveryError);
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw await timedOut(ownerPath);
      await delay(Math.min(pollMs, remaining));
    }
  }
}

async function recoverStaleLock(
  lockPath: string,
  ownerPath: string,
  staleMs: number,
  pollMs: number,
  localHostname: string,
  heartbeat: ObservedHeartbeat,
): Promise<boolean> {
  let stat: import("node:fs").Stats;
  try {
    stat = await fs.stat(lockPath);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }

  const now = performance.now();
  // A longer gap means that this process slept or was starved, which says nothing about the holder.
  heartbeat.silentMs = stat.mtimeMs === heartbeat.mtimeMs
    ? heartbeat.silentMs + Math.min(now - heartbeat.checkedAt, 2 * pollMs)
    : 0;
  heartbeat.mtimeMs = stat.mtimeMs;
  heartbeat.checkedAt = now;

  const owner = await readOwner(ownerPath);
  if (owner) {
    // A pid can be recycled and a laptop's hostname changes with its network, so an owner that
    // looks alive or foreign still has to keep its heartbeat going.
    const exited = owner.hostname === localHostname && !processIsAlive(owner.pid);
    if (!exited && heartbeat.silentMs <= staleMs) return false;
  } else if (Date.now() - stat.mtimeMs <= staleMs) {
    return false;
  }

  const claim = await acquireReclaimClaim(lockPath, staleMs, localHostname);
  if (!claim) return false;
  // Without an owner to compare, a lock that another waiter has just created looks like the
  // abandoned one until its owner is written, which follows at once.
  if (!owner) await delay(5 * pollMs);
  const currentOwner = await readOwner(ownerPath);
  // No owner counts as a change too: another waiter has just put its own lock in the dead one's place.
  if (currentOwner?.token !== owner?.token) {
    await releaseOwnedFile(path.join(lockPath, "reclaim.json"), claim.token);
    return false;
  }

  const stalePath = `${lockPath}.stale.${randomUUID()}`;
  try {
    await fs.rename(lockPath, stalePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "EEXIST";
  }
  await removeLockDirectory(stalePath);
  return true;
}

async function acquireReclaimClaim(
  lockPath: string,
  staleMs: number,
  localHostname: string,
): Promise<ProjectWriteLockOwner | null> {
  const claimPath = path.join(lockPath, "reclaim.json");
  for (let attempt = 0; attempt < 2; attempt++) {
    const claim: ProjectWriteLockOwner = {
      pid: process.pid,
      hostname: localHostname,
      createdAt: Date.now(),
      token: randomUUID(),
      operation: "lock-recovery",
    };
    try {
      await writeOwner(claimPath, claim);
      return claim;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return null;
      if (code !== "EEXIST") throw error;
    }

    const existing = await readOwner(claimPath);
    if (existing) {
      if (existing.hostname !== localHostname || processIsAlive(existing.pid)) return null;
    } else {
      let claimStat: import("node:fs").Stats;
      try {
        claimStat = await fs.stat(claimPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if (Date.now() - claimStat.mtimeMs <= staleMs) return null;
    }

    const retiredClaim = `${claimPath}.stale.${randomUUID()}`;
    try {
      await fs.rename(claimPath, retiredClaim);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "EEXIST") continue;
      throw error;
    }
    await fs.rm(retiredClaim, { force: true, maxRetries: 3, retryDelay: 50 });
  }
  return null;
}

async function releaseOwnedFile(file: string, token: string): Promise<void> {
  const owner = await readOwner(file);
  if (owner?.token !== token) return;
  const released = `${file}.released.${token}`;
  try {
    await fs.rename(file, released);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  await fs.rm(released, { force: true, maxRetries: 3, retryDelay: 50 });
}

/**
 * Not fsynced: the lock only coordinates live processes, which share the page cache. After a power
 * loss the owner is gone whether or not its file survived, and both cases are recovered above.
 */
async function writeOwner(ownerPath: string, owner: ProjectWriteLockOwner): Promise<void> {
  await fs.writeFile(ownerPath, `${JSON.stringify(owner)}\n`, { flag: "wx", mode: 0o600 });
}

async function readOwner(ownerPath: string): Promise<ProjectWriteLockOwner | null> {
  try {
    const value = JSON.parse(await fs.readFile(ownerPath, "utf8")) as Partial<ProjectWriteLockOwner>;
    if (
      !Number.isInteger(value.pid) ||
      (value.pid ?? 0) < 1 ||
      typeof value.hostname !== "string" ||
      value.hostname.length === 0 ||
      typeof value.createdAt !== "number" ||
      !Number.isFinite(value.createdAt) ||
      typeof value.token !== "string" ||
      value.token.length < 16 ||
      (value.operation !== undefined && typeof value.operation !== "string")
    ) {
      return null;
    }
    return {
      pid: value.pid,
      hostname: value.hostname,
      createdAt: value.createdAt,
      token: value.token,
      ...(value.operation ? { operation: value.operation } : {}),
    } as ProjectWriteLockOwner;
  } catch {
    return null;
  }
}

function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function publicHolder(owner: ProjectWriteLockOwner | null): ProjectWriteLockHolder | undefined {
  if (!owner) return undefined;
  return {
    pid: owner.pid,
    hostname: owner.hostname,
    createdAt: owner.createdAt,
    ...(owner.operation ? { operation: owner.operation } : {}),
  };
}

function unavailable(projectPath: string, name: string, cause: unknown): ProjectWriteLockError {
  if (cause instanceof ProjectWriteLockError) return cause;
  const message = cause instanceof Error ? cause.message : String(cause);
  return new ProjectWriteLockError(
    "unavailable",
    `Could not acquire ${name} for '${projectPath}': ${message}`,
    undefined,
    cause,
  );
}

async function removeLockDirectory(directory: string): Promise<void> {
  await fs.rm(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}

function boundedDuration(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  const result = value ?? fallback;
  if (!Number.isFinite(result) || !Number.isInteger(result) || result < min || result > max) {
    throw new RangeError(`${name} must be an integer from ${min} to ${max}.`);
  }
  return result;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** False when the time ran out before every earlier call in this process had finished. */
function waitForQueue(previous: Promise<void>, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timeout = setTimeout(() => resolve(false), timeoutMs);
    void previous.then(() => {
      clearTimeout(timeout);
      resolve(true);
    });
  });
}
