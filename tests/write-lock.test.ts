import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { once } from "node:events";
import { promises as fs, writeFileSync } from "node:fs";
import {
  access,
  appendFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProjectWriteLockError, withProjectWriteLock } from "@uvibe/safety";

const CHILD_MODE = process.env.UVIBE_WRITE_LOCK_CHILD === "1";
const temporaryDirectories: string[] = [];

afterEach(async () => {
  if (CHILD_MODE) return;
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

if (CHILD_MODE) {
  describe("project write lock child", () => {
    it("increments the shared counter inside the filesystem lock", async () => {
      const project = requiredEnv("UVIBE_WRITE_LOCK_PROJECT");
      const childId = requiredEnv("UVIBE_WRITE_LOCK_CHILD_ID");
      const readyDir = path.join(project, "ready");
      await writeFile(path.join(readyDir, childId), "ready\n", { flag: "wx" });
      await waitForPeers(readyDir, 2, 5_000);

      await withProjectWriteLock(project, async () => {
        const counter = path.join(project, "counter.txt");
        const events = path.join(project, "events.txt");
        await appendFile(events, `start:${childId}\n`, "utf8");
        const before = Number(await readFile(counter, "utf8"));
        await delay(150);
        await writeFile(counter, String(before + 1), "utf8");
        await appendFile(events, `end:${childId}\n`, "utf8");
      }, {
        operation: `child-${childId}`,
        timeoutMs: 5_000,
        staleMs: 500,
        pollMs: 10,
      });
    });
  });
} else {
  describe("cross-process project write lock", () => {
    it("serializes two real Node processes for the same project", async () => {
      const project = await temporaryProject();
      await mkdir(path.join(project, "ready"));
      await writeFile(path.join(project, "counter.txt"), "0", "utf8");
      await writeFile(path.join(project, "events.txt"), "", "utf8");

      await Promise.all([runChild(project, "a"), runChild(project, "b")]);

      expect(await readFile(path.join(project, "counter.txt"), "utf8")).toBe("2");
      const events = (await readFile(path.join(project, "events.txt"), "utf8")).trim().split("\n");
      expect(events).toHaveLength(4);
      const first = events[0].slice("start:".length);
      const second = events[2].slice("start:".length);
      expect(events).toEqual([`start:${first}`, `end:${first}`, `start:${second}`, `end:${second}`]);
      expect(new Set([first, second])).toEqual(new Set(["a", "b"]));
      expect((await readdir(path.join(project, ".unity-vibe"))).some((entry) => entry.startsWith("write.lock"))).toBe(false);
    }, 60_000); // Starts two complete vitest processes.

    it("recovers a same-host lock whose owner process exited", async () => {
      const project = await temporaryProject();
      const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
      const deadPid = child.pid;
      expect(deadPid).toBeTypeOf("number");
      await once(child, "exit");
      await writeOwner(project, {
        pid: deadPid!,
        hostname: os.hostname(),
        createdAt: Date.now(),
        token: "dead-owner-token-0123456789abcdef",
        operation: "dead-write",
      });

      let ran = false;
      await withProjectWriteLock(project, async () => {
        ran = true;
      }, { timeoutMs: 500, staleMs: 100, pollMs: 5 });
      expect(ran).toBe(true);
      await expect(access(lockDirectory(project))).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("is invisible to git, because a killed server leaves it behind", async () => {
      const project = await temporaryProject();
      execFileSync("git", ["init", "-q", project]);
      await withProjectWriteLock(project, async () => {
        expect(await readdir(lockDirectory(project))).toContain("owner.json");
        const untracked = execFileSync("git", ["-C", project, "ls-files", "--others", "--exclude-standard"], { encoding: "utf8" });
        expect(untracked).toBe("");
      });
    });

    it("leaves the lock of a waiter that recovered the dead one first", async () => {
      const project = await temporaryProject();
      const lock = lockDirectory(project);
      const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
      await once(child, "exit");
      await writeOwner(project, {
        pid: child.pid!,
        hostname: os.hostname(),
        createdAt: Date.now(),
        token: "dead-owner-token-0123456789abcdef",
      });
      // The other waiter's new lock appears, still without an owner, just before our claim is written.
      const claim = vi.spyOn(fs, "writeFile").mockImplementationOnce(async (file, ...rest) => {
        await rm(lock, { recursive: true });
        await mkdir(lock);
        await writeFile(file, ...rest);
      });
      try {
        await expect(withProjectWriteLock(project, async () => undefined, {
          timeoutMs: 200,
          staleMs: 5_000,
          pollMs: 5,
        })).rejects.toMatchObject<ProjectWriteLockError>({ kind: "timeout" });
        expect(String(claim.mock.calls[0][0])).toMatch(/reclaim\.json$/);
        await access(lock);
      } finally {
        claim.mockRestore();
      }
    });

    it("leaves the lock of a waiter that recovered one without an owner first", async () => {
      const project = await temporaryProject();
      const lock = lockDirectory(project);
      await mkdir(lock, { recursive: true });
      const old = new Date(Date.now() - 60_000);
      await utimes(lock, old, old);
      const winner = { pid: process.pid, hostname: os.hostname(), createdAt: Date.now(), token: "winner-token-0123456789abcdef" };
      // The other waiter's new lock appears just before our claim is written, and its owner just after.
      const claim = vi.spyOn(fs, "writeFile").mockImplementationOnce(async (file, ...rest) => {
        await rm(lock, { recursive: true });
        await mkdir(lock);
        await writeFile(file, ...rest);
        setTimeout(() => writeFileSync(path.join(lock, "owner.json"), JSON.stringify(winner)), 1);
      });
      try {
        await expect(withProjectWriteLock(project, async () => undefined, {
          timeoutMs: 200,
          staleMs: 5_000,
          pollMs: 5,
        })).rejects.toMatchObject<ProjectWriteLockError>({ kind: "timeout" });
        expect(JSON.parse(await readFile(path.join(lock, "owner.json"), "utf8"))).toEqual(winner);
      } finally {
        claim.mockRestore();
      }
    });

    it("recovers missing metadata only after its grace period", async () => {
      const project = await temporaryProject();
      const lock = lockDirectory(project);
      await mkdir(lock, { recursive: true });
      const old = new Date(Date.now() - 1_000);
      await utimes(lock, old, old);

      await withProjectWriteLock(project, async () => undefined, {
        timeoutMs: 500,
        staleMs: 100,
        pollMs: 5,
      });
      await expect(access(lock)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("does not reclaim corrupt metadata until its grace period expires", async () => {
      const project = await temporaryProject();
      const lock = lockDirectory(project);
      await mkdir(lock, { recursive: true });
      await writeFile(path.join(lock, "owner.json"), "{ broken", "utf8");

      await expect(withProjectWriteLock(project, async () => undefined, {
        timeoutMs: 40,
        staleMs: 5_000,
        pollMs: 5,
      })).rejects.toMatchObject<ProjectWriteLockError>({ kind: "timeout" });
      await access(lock);

      const old = new Date(Date.now() - 10_000);
      await utimes(lock, old, old);
      await withProjectWriteLock(project, async () => undefined, {
        timeoutMs: 500,
        staleMs: 5_000,
        pollMs: 5,
      });
      await expect(access(lock)).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("never steals a live or foreign valid holder", async () => {
      for (const holder of [
        { pid: process.pid, hostname: os.hostname(), operation: "live-write" },
        { pid: 1, hostname: `${os.hostname()}-other`, operation: "foreign-write" },
      ]) {
        const project = await temporaryProject();
        const lock = await writeOwner(project, {
          ...holder,
          createdAt: Date.now() - 10_000,
          token: `valid-owner-token-${holder.operation}`,
        });
        const old = new Date(Date.now() - 10_000);
        await utimes(lock, old, old);

        await expect(withProjectWriteLock(project, async () => undefined, {
          timeoutMs: 60,
          staleMs: 100,
          pollMs: 5,
        })).rejects.toMatchObject<ProjectWriteLockError>({
          kind: "timeout",
          holder: expect.objectContaining({ operation: holder.operation }),
        });
        await access(lock);
      }
    });

    it("does not mistake its own stall for a silent holder", async () => {
      const project = await temporaryProject();
      const lock = await writeOwner(project, {
        pid: process.pid,
        hostname: os.hostname(),
        createdAt: Date.now(),
        token: "live-owner-token-0123456789",
        operation: "live-write",
      });
      const waiting = withProjectWriteLock(project, async () => undefined, { timeoutMs: 80, staleMs: 100, pollMs: 5 });
      setTimeout(() => {
        const until = Date.now() + 200;
        while (Date.now() < until);
      }, 30);
      await expect(waiting).rejects.toMatchObject<ProjectWriteLockError>({ kind: "timeout" });
      await access(lock);
    });

    it("reclaims an owner that only looks alive once its heartbeat has stayed silent", async () => {
      for (const holder of [
        { pid: process.ppid, hostname: os.hostname(), operation: "recycled-pid" },
        { pid: 1, hostname: `${os.hostname()}-before-network-change`, operation: "renamed-host" },
      ]) {
        const project = await temporaryProject();
        await writeOwner(project, { ...holder, createdAt: Date.now(), token: `silent-owner-token-${holder.operation}` });
        const started = Date.now();
        await withProjectWriteLock(project, async () => undefined, { timeoutMs: 5_000, staleMs: 150, pollMs: 5 });
        expect(Date.now() - started).toBeGreaterThanOrEqual(150);
        await expect(access(lockDirectory(project))).rejects.toMatchObject({ code: "ENOENT" });
      }
    });

    it("keeps waiting for a holder whose heartbeat continues past the stale period", async () => {
      const project = await temporaryProject();
      const lock = await writeOwner(project, {
        pid: 1,
        hostname: `${os.hostname()}-other`,
        createdAt: Date.now(),
        token: "beating-owner-token-0123456789",
        operation: "slow-write",
      });
      const beat = setInterval(() => {
        const now = new Date();
        void utimes(lock, now, now).catch(() => undefined);
      }, 20);
      try {
        await expect(withProjectWriteLock(project, async () => undefined, {
          timeoutMs: 700,
          staleMs: 200,
          pollMs: 5,
        })).rejects.toMatchObject<ProjectWriteLockError>({ kind: "timeout" });
      } finally {
        clearInterval(beat);
      }
      await access(lock);
    });

    it("releases both filesystem and FIFO ownership after an operation fails", async () => {
      const project = await temporaryProject();
      await expect(withProjectWriteLock(project, async () => {
        throw new Error("operation failed");
      })).rejects.toThrow("operation failed");

      await expect(withProjectWriteLock(project, async () => "next")).resolves.toBe("next");
      await expect(access(lockDirectory(project))).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("bounds time spent waiting in the in-process FIFO", async () => {
      const project = await temporaryProject();
      let releaseFirst = (): void => undefined;
      const firstCanFinish = new Promise<void>((resolve) => { releaseFirst = resolve; });
      const first = withProjectWriteLock(project, () => firstCanFinish, { operation: "slow-write" });
      await waitForFile(path.join(lockDirectory(project), "owner.json"), 1_000);

      await expect(withProjectWriteLock(project, async () => undefined, {
        timeoutMs: 40,
      })).rejects.toMatchObject<ProjectWriteLockError>({
        kind: "timeout",
        holder: expect.objectContaining({ operation: "slow-write", pid: process.pid }),
      });
      releaseFirst();
      await first;
      await expect(withProjectWriteLock(project, async () => "next")).resolves.toBe("next");
    });

    it("never runs an operation whose caller gave up while it was waiting", async () => {
      const project = await temporaryProject();
      let releaseFirst = (): void => undefined;
      const released = new Promise<void>((resolve) => { releaseFirst = resolve; });
      const first = withProjectWriteLock(project, () => released);

      const caller = new AbortController();
      let ran = false;
      const cancelled = withProjectWriteLock(project, async () => { ran = true; }, { signal: caller.signal });
      const next = withProjectWriteLock(project, async () => "next");
      caller.abort();
      releaseFirst();
      await first;
      await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
      await expect(next).resolves.toBe("next");
      expect(ran).toBe(false);
    });

    it("uses the canonical project identity for path aliases", async () => {
      if (process.platform === "win32") return;
      const project = await temporaryProject();
      const aliasParent = await temporaryProject();
      const alias = path.join(aliasParent, "project-alias");
      await symlink(project, alias, "dir");
      let running = 0;
      let maxRunning = 0;
      const operation = async () => {
        running++;
        maxRunning = Math.max(maxRunning, running);
        await delay(30);
        running--;
      };

      await Promise.all([
        withProjectWriteLock(project, operation),
        withProjectWriteLock(alias, operation),
      ]);
      expect(maxRunning).toBe(1);
    });
  });

  describe("re-entrant project write lock", () => {
    it("lets nested calls join the hold and keeps other callers out until it ends", async () => {
      const project = await temporaryProject();
      const events: string[] = [];
      const step = (name: string) => withProjectWriteLock(project, async () => {
        events.push(`${name}:start`);
        await delay(15);
        events.push(`${name}:end`);
      });

      const batch = withProjectWriteLock(project, async () => {
        await step("batch-1");
        await step("batch-2");
      });
      await waitForFile(path.join(lockDirectory(project), "owner.json"), 1_000);
      await Promise.all([batch, step("other")]);

      expect(events).toEqual([
        "batch-1:start", "batch-1:end", "batch-2:start", "batch-2:end", "other:start", "other:end",
      ]);
      await expect(access(lockDirectory(project))).rejects.toMatchObject({ code: "ENOENT" });
    });

    it("recognizes the held project through a path alias and at any depth", async () => {
      if (process.platform === "win32") return;
      const project = await temporaryProject();
      const alias = path.join(await temporaryProject(), "project-alias");
      await symlink(project, alias, "dir");

      await expect(withProjectWriteLock(project, () =>
        withProjectWriteLock(alias, () =>
          withProjectWriteLock(project, async () => "inner")), { timeoutMs: 1_000 })).resolves.toBe("inner");
    });

    it("serializes nested siblings and outlasts the ones nobody awaited", async () => {
      const project = await temporaryProject();
      let running = 0;
      let maxRunning = 0;
      let finished = 0;
      const nested = () => withProjectWriteLock(project, async () => {
        maxRunning = Math.max(maxRunning, ++running);
        await delay(15);
        running--;
        finished++;
      });

      await withProjectWriteLock(project, async () => {
        void nested();
        void nested();
        await delay(1);
      });
      expect({ maxRunning, finished }).toEqual({ maxRunning: 1, finished: 2 });
    });

    it("makes work that escaped a finished hold queue like any other caller", async () => {
      const project = await temporaryProject();
      let escape = (): void => undefined;
      const released = new Promise<void>((resolve) => { escape = resolve; });
      let escaped: Promise<string> | undefined;
      await withProjectWriteLock(project, async () => {
        escaped = released.then(() => withProjectWriteLock(project, async () => "ran", { timeoutMs: 40 }));
      });

      let finish = (): void => undefined;
      const finished = new Promise<void>((resolve) => { finish = resolve; });
      const holder = withProjectWriteLock(project, () => finished);
      await waitForFile(path.join(lockDirectory(project), "owner.json"), 1_000);
      escape();
      await expect(escaped).rejects.toMatchObject<ProjectWriteLockError>({ kind: "timeout" });
      finish();
      await holder;
    });
  });
}

async function temporaryProject(): Promise<string> {
  const project = await mkdtemp(path.join(os.tmpdir(), "uvibe-write-lock-test-"));
  temporaryDirectories.push(project);
  return project;
}

function lockDirectory(project: string): string {
  return path.join(project, ".unity-vibe", "write.lock");
}

async function writeOwner(project: string, owner: Record<string, unknown>): Promise<string> {
  const lock = lockDirectory(project);
  await mkdir(lock, { recursive: true });
  await writeFile(path.join(lock, "owner.json"), `${JSON.stringify(owner)}\n`, "utf8");
  return lock;
}

async function waitForPeers(directory: string, count: number, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while ((await readdir(directory)).length < count) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for the peer lock process.");
    await delay(10);
  }
}

async function waitForFile(file: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await access(file);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${file}.`);
    await delay(5);
  }
}

function runChild(project: string, childId: string): Promise<void> {
  const require = createRequire(import.meta.url);
  const vitestDirectory = path.dirname(require.resolve("vitest/package.json"));
  const vitestCli = path.join(vitestDirectory, "vitest.mjs");
  const testFile = path.resolve("tests/write-lock.test.ts");
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [vitestCli, "run", testFile], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        NO_COLOR: "1",
        UVIBE_WRITE_LOCK_CHILD: "1",
        UVIBE_WRITE_LOCK_PROJECT: project,
        UVIBE_WRITE_LOCK_CHILD_ID: childId,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Lock child ${childId} exited ${code}.\n${stdout}\n${stderr}`));
    });
  });
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required in child mode.`);
  return value;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
