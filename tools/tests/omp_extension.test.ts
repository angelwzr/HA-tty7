import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { chmodSync, closeSync, constants, linkSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";

let home: string;
// Bun caches OS homedir at startup. Override only that boundary; all files are real.
const realOs = { ...await import("node:os") };
mock.module("node:os", () => ({ ...realOs, homedir: () => home }));
afterAll(() => { mock.module("node:os", () => realOs); });
let old: NodeJS.ProcessEnv;
let handlers: Map<string, Function>;
let timers: Set<Function>;
let restoreInterval: typeof globalThis.setInterval;
let restoreClear: typeof globalThis.clearInterval;
const directory = () => join(home, ".local/share/ha-tty7/omp-status");
const files = () => { try { return readdirSync(directory()).filter(x => x.endsWith(".json")); } catch { return []; } };
const record = () => JSON.parse(readFileSync(join(directory(), files()[0]), "utf8"));
let idle: boolean, pending: boolean, snapshot: any, session: string;
let model: unknown, thinking: unknown;
let thinkingReader: () => unknown;
type TestContext = { agent: { kind: string }; model: unknown; sessionManager: { getSessionId: () => string }; isIdle: () => boolean; hasPendingMessages: () => boolean; getAsyncJobSnapshot?: () => unknown };
const context = (kind = "main"): TestContext => ({ agent: { kind }, get model() { return model; }, sessionManager: { getSessionId: () => session }, isIdle: () => idle, hasPendingMessages: () => pending, getAsyncJobSnapshot: () => snapshot });
let publication: Promise<void>;
async function observePublication(action: () => void) {
  const immediate = globalThis.setImmediate;
  // Capture completion without making OMP's lifecycle handlers wait for the writer.
  globalThis.setImmediate = ((write: () => Promise<void>) => {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    publication = promise;
    return immediate(() => { write().then(resolve, reject); });
  }) as typeof globalThis.setImmediate;
  try { action(); } finally { globalThis.setImmediate = immediate; }
  await publication;
}
const emit = (type: string, event: object = {}, ctx = context()) => observePublication(() => {
  handlers.get(type)?.(Object.defineProperties({ type }, Object.getOwnPropertyDescriptors(event)), ctx);
});
const tick = () => observePublication(() => { for (const callback of timers) callback(); });
function holdPublicationLock(mode = "--exclusive") {
  const fd = openSync(join(directory(), ".publish.lock"), constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  const result = spawnSync("flock", [mode, "--nonblock", "3"], { stdio: ["ignore", "ignore", "ignore", fd], timeout: 1000 });
  if (result.status !== 0) { closeSync(fd); throw new Error("isolated flock fixture could not acquire lock"); }
  return fd;
}
beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "ha-tty7-native-")); old = { ...process.env };
  process.env.HOME = home; process.env.TTY7 = "1"; process.env.TTY7_PANE = "%42";
  idle = true; pending = false; snapshot = null; session = "main-session";
  model = undefined; thinking = undefined; thinkingReader = () => thinking;
  handlers = new Map(); timers = new Set();
  publication = Promise.resolve();
  restoreInterval = globalThis.setInterval; restoreClear = globalThis.clearInterval;
  globalThis.setInterval = ((callback: Function, delay: number) => { expect(delay).toBe(2000); timers.add(callback); return { unref() {} }; }) as any;
  globalThis.clearInterval = (() => { timers.clear(); }) as any;
  const factory = (await import("../../collector/ha_tty7/omp_extension.ts")).default;
  // This boundary double supplies only the public APIs consumed by the extension.
  const api = { on: (event: string, callback: Function) => handlers.set(event, callback), getThinkingLevel: () => thinkingReader() } as unknown as Parameters<typeof factory>[0];
  factory(api);
});
afterEach(async () => { await emit("session_shutdown"); globalThis.setInterval = restoreInterval; globalThis.clearInterval = restoreClear; process.env = old; rmSync(home, { recursive: true, force: true }); });

test("full session names require a private grant and refresh independently of settled run identity", async () => {
  let reads = 0, name: unknown = "Synthetic complete session title beyond forty characters — 😀";
  const ctx = context();
  Object.defineProperty(ctx.sessionManager, "getSessionName", { value: () => { reads++; return name; } });
  await emit("agent_start", {}, ctx);
  expect(reads).toBe(0); expect(record().session_name ?? null).toBeNull();
  const marker = join(directory(), ".names-enabled");
  writeFileSync(marker, "1\n", { mode: 0o600 });
  await emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }, ctx);
  const first = record();
  expect(first.session_name).toBe(name); expect(first.outcome).toBe("completed");
  name = "Renamed complete session title still beyond forty characters 😀"; await tick();
  expect(record()).toMatchObject({ session_name: name, run_id: first.run_id, outcome: "completed", health: "ready" });
  const child = context("sub");
  Object.defineProperty(child.sessionManager, "getSessionName", { get() { throw new Error("child name accessed"); } });
  const before = record();
  for (const event of handlers.keys()) await emit(event, {}, child);
  expect(record()).toEqual(before);
  rmSync(marker); const grantedReads = reads; await tick();
  expect(reads).toBe(grantedReads);
  expect(record()).toMatchObject({ session_name: null, run_id: first.run_id, outcome: "completed", health: "ready" });
});
test("unsafe or nonexact naming markers never observe names or disrupt status", async () => {
  let reads = 0;
  const ctx = context();
  Object.defineProperty(ctx.sessionManager, "getSessionName", { value: () => { reads++; return "PRIVATE_NAME"; } });
  await emit("session_start", {}, ctx);
  const marker = join(directory(), ".names-enabled"), target = join(home, "marker-target");
  writeFileSync(target, "1\n", { mode: 0o600 });
  for (const mode of ["symlink", "hardlink", "public", "empty", "extra", "directory"]) {
    if (mode === "symlink") symlinkSync(target, marker);
    else if (mode === "hardlink") linkSync(target, marker);
    else if (mode === "directory") symlinkSync(directory(), marker);
    else writeFileSync(marker, mode === "empty" ? "" : mode === "extra" ? "1\nx" : "1\n", { mode: mode === "public" ? 0o644 : 0o600 });
    await tick();
    expect(reads).toBe(0); expect(record().session_name ?? null).toBeNull();
    expect(record()).toMatchObject({ health: "ready", status: "idle" });
    rmSync(marker);
  }
  expect(readFileSync(target, "utf8")).toBe("1\n");
});
test("name getter errors and invalid scalars clear only optional name metadata", async () => {
  let name: unknown = "😀".repeat(256), fails = false;
  const ctx = context();
  Object.defineProperty(ctx.sessionManager, "getSessionName", { value: () => { if (fails) throw new Error("PRIVATE"); return name; } });
  await emit("agent_start", {}, ctx);
  writeFileSync(join(directory(), ".names-enabled"), "1\n", { mode: 0o600 });
  await tick(); const first = record(); expect(first.session_name).toBe(name);
  for (const value of [undefined, null, "", " ", 7, {}, ["name"], "😀".repeat(257), "\ud800", "a\nb", "a\u007fb", "a\u0085b"]) {
    name = value; await tick();
    expect(record()).toMatchObject({ session_name: null, health: "ready", status: "working", run_id: first.run_id });
  }
  fails = true; await tick();
  expect(record()).toMatchObject({ session_name: null, health: "ready", run_id: first.run_id });
});
test("factory and all child callbacks do no filesystem IO and cannot overwrite main", async () => {
  expect(files()).toEqual([]); expect(timers.size).toBe(0);
  await emit("session_start", {}, context("sub")); expect(files()).toEqual([]);
  await emit("session_start"); const first = record();
  for (const name of handlers.keys()) await emit(name, { willContinue: false, toolName: "ask", toolCallId: "private-child" }, context("sub"));
  expect(record()).toEqual(first); expect(timers.size).toBe(1);
});
test("initial idle is not completion and unavailable API is unsupported", async () => {
  await emit("session_start"); expect(record().status).toBe("idle"); expect(record().run_id).toBeNull();
  const ctx = context(); delete ctx.getAsyncJobSnapshot;
  await emit("agent_end", {}, ctx); expect(record().status).toBe("unknown"); expect(record().health).toBe("unsupported");
});
test("continuations owner jobs and pending delivery preserve one run until actually settled", async () => {
  await emit("session_start"); idle = false; await emit("agent_start"); const run = record().run_id;
  idle = true; await emit("agent_end", { willContinue: true }); await tick(); expect(record().status).toBe("working");
  snapshot = { running: [{ label: "PRIVATE", command: "SECRET" }], delivery: { queued: 0, delivering: false, pendingJobIds: [] } };
  await emit("agent_start"); await emit("agent_end"); expect(record().background_jobs).toBe(1); expect(record().run_id).toBe(run);
  snapshot = { running: [], delivery: { queued: 1, delivering: true, pendingJobIds: ["PRIVATE"] } }; await tick(); expect(record().status).toBe("working");
  snapshot.delivery = { queued: 0, delivering: false, pendingJobIds: [] }; pending = true; await tick(); expect(record().status).toBe("working");
  pending = false; await tick(); expect(record().status).toBe("done"); expect(record().run_id).toBe(run);
  idle = false; await emit("agent_start"); expect(record().run_id).not.toBe(run);
});
test("per-call ask and approval waits survive unrelated tool completion", async () => {
  idle = false; await emit("agent_start");
  await emit("tool_call", { toolName: "ask", toolCallId: "one" });
  await emit("tool_call", { toolName: "bash", toolCallId: "two" });
  await emit("tool_execution_start", { toolName: "ask", toolCallId: "one", args: { secret: "NEVER_EXPORT" } });
  await emit("tool_approval_requested", { sessionId: session, toolName: "bash", toolCallId: "two", reason: "PRIVATE_REASON" });
  await emit("tool_execution_end", { toolCallId: "other", result: "PRIVATE_RESULT" }); expect(record().status).toBe("waiting");
  await emit("tool_execution_end", { toolCallId: "one" }); expect(record().status).toBe("waiting");
  await emit("tool_approval_resolved", { sessionId: session, toolName: "bash", toolCallId: "two" }); expect(record().status).toBe("working");
  const text = readFileSync(join(directory(), files()[0]), "utf8"); expect(text).not.toMatch(/NEVER_EXPORT|PRIVATE|args|result|reason|command/);
  expect(statSync(directory()).mode & 0o777).toBe(0o700); expect(statSync(join(directory(), files()[0])).mode & 0o777).toBe(0o600);
});
test("retry and compaction cancellation clear continuation without sticking working", async () => {
  idle = false; await emit("agent_start"); await emit("auto_retry_start"); idle = true;
  await emit("agent_end", { willContinue: true }); await emit("auto_retry_end", { success: false }); await tick(); expect(record().status).toBe("done");
  idle = false; await emit("agent_start"); await emit("auto_compaction_start"); idle = true;
  await emit("agent_end", { willContinue: true }); await emit("auto_compaction_end", { aborted: true, willRetry: false }); await tick(); expect(record().status).toBe("done");
});
test("switch resets state removes previous record and stale context cannot fabricate done", async () => {
  idle = false; await emit("agent_start"); const previous = files()[0];
  session = "new-session"; idle = true; await emit("session_switch"); expect(files()).toHaveLength(1); expect(files()[0]).not.toBe(previous); expect(record().status).toBe("idle");
  session = "unannounced-switch"; await tick(); expect(files()).toEqual([]);
  await emit("session_start"); expect(record().status).toBe("idle"); await emit("session_shutdown"); expect(files()).toEqual([]); expect(timers.size).toBe(0);
});
test("unsafe status directory never follows symlink or repairs public permissions", async () => {
  await emit("session_start"); await emit("session_shutdown"); chmodSync(directory(), 0o755);
  await emit("session_start"); expect(files()).toEqual([]); expect(statSync(directory()).mode & 0o777).toBe(0o755);
  rmSync(directory(), { recursive: true }); symlinkSync(home, directory()); await emit("session_start"); expect(readdirSync(home).filter(x => x.endsWith(".json"))).toEqual([]);
});
test("outside tty7 produces no reporter", async () => { delete process.env.TTY7; await emit("session_start"); expect(files()).toEqual([]); expect(timers.size).toBe(0); });
test("heartbeat samples safely without leaking getters or creating unsupported done", async () => {
  const ctx = context();
  ctx.getAsyncJobSnapshot = () => { throw new Error("PRIVATE_DIAGNOSTIC"); };
  await emit("session_start", {}, ctx); await tick();
  expect(record().health).toBe("unsupported"); expect(record().status).toBe("unknown"); expect(record().run_id).toBeNull();
  expect(readFileSync(join(directory(), files()[0]), "utf8")).not.toContain("PRIVATE_DIAGNOSTIC");
});
test("native metadata samples live model and thinking-only changes at heartbeat without resetting a run", async () => {
  model = { provider: "openai", id: "gpt-5", name: "PRIVATE_NAME", apiKey: "PRIVATE_KEY", baseUrl: "PRIVATE_URL" };
  thinking = "high"; idle = false;
  const ctx = context();
  await emit("agent_start", {}, ctx);
  const first = record();
  expect(first.model).toBe("openai/gpt-5"); expect(first.effort).toBe("high");
  expect(first.status).toBe("working"); expect(first.health).toBe("ready"); expect(first.run_id).not.toBeNull();
  model = { provider: "anthropic", id: "claude-sonnet" }; await tick();
  expect(record()).toMatchObject({ reporter_id: first.reporter_id, session_id: first.session_id, run_id: first.run_id, status: "working", health: "ready", model: "anthropic/claude-sonnet", effort: "high" });
  thinking = "off"; await tick();
  expect(record()).toMatchObject({ reporter_id: first.reporter_id, session_id: first.session_id, run_id: first.run_id, status: "working", health: "ready", model: "anthropic/claude-sonnet", effort: "off" });
  thinking = "low"; await tick();
  expect(record().effort).toBe("low"); expect(record().run_id).toBe(first.run_id);
  const text = readFileSync(join(directory(), files()[0]), "utf8");
  expect(text).not.toMatch(/PRIVATE|apiKey|baseUrl|"name"/);
});
test("native metadata reads only public provider id and thinking scalars, never private getters or child metadata", async () => {
  let privateReads = 0;
  const publicModel = { provider: "custom", id: "real-model", objectFields: { apiKey: "PRIVATE_KEY" } };
  model = publicModel;
  for (const key of ["apiKey", "baseURL", "baseUrl", "name", "toJSON"]) {
    Object.defineProperty(publicModel, key, { enumerable: true, get() { privateReads++; throw new Error("PRIVATE_GETTER"); } });
  }
  thinking = "medium"; idle = false; await emit("agent_start");
  const first = record();
  expect(first.model).toBe("custom/real-model"); expect(first.effort).toBe("medium");
  const child = context("sub");
  Object.defineProperty(child, "model", { get() { throw new Error("PRIVATE_CHILD_MODEL"); } });
  thinkingReader = () => { throw new Error("PRIVATE_CHILD_THINKING"); };
  for (const name of handlers.keys()) await emit(name, {}, child);
  expect(record()).toEqual(first); expect(privateReads).toBe(0);
  thinkingReader = () => "off"; await tick();
  expect(record()).toMatchObject({ model: "custom/real-model", effort: "off", run_id: first.run_id, status: "working", health: "ready" });
  expect(privateReads).toBe(0);
  expect(readFileSync(join(directory(), files()[0]), "utf8")).not.toMatch(/PRIVATE|apiKey|baseURL|baseUrl|objectFields|toJSON/);
});
test("native metadata absence and independent getter failures remain null without status or run regression", async () => {
  idle = false; const ctx = context();
  await emit("agent_start", {}, ctx); const first = record();
  expect(first.model).toBeNull(); expect(first.effort).toBeNull();
  model = { provider: "openai", id: "gpt-5" }; thinking = "off"; await tick();
  expect(record()).toMatchObject({ model: "openai/gpt-5", effort: "off" });
  Object.defineProperty(ctx, "model", { configurable: true, get() { throw new Error("PRIVATE_MODEL_FAILURE"); } });
  await tick();
  expect(record()).toMatchObject({ model: null, effort: "off", health: "ready", status: "working", run_id: first.run_id });
  Object.defineProperty(ctx, "model", { configurable: true, get() { return model; } });
  thinkingReader = () => { throw new Error("PRIVATE_THINKING_FAILURE"); }; await tick();
  expect(record()).toMatchObject({ model: "openai/gpt-5", effort: null, health: "ready", status: "working", run_id: first.run_id });
  model = { get provider() { throw new Error("PRIVATE_PROVIDER_FAILURE"); }, id: "gpt-5" };
  thinkingReader = () => "off"; await tick();
  expect(record()).toMatchObject({ model: null, effort: "off", health: "ready", status: "working", run_id: first.run_id });
  model = { provider: "openai", get id() { throw new Error("PRIVATE_ID_FAILURE"); } }; await tick();
  expect(record()).toMatchObject({ model: null, effort: "off", health: "ready", status: "working", run_id: first.run_id });
  expect(readFileSync(join(directory(), files()[0]), "utf8")).not.toContain("PRIVATE");
});
test("native metadata rejects non-scalars blank unbounded and invalid Unicode without losing healthy status", async () => {
  idle = false; await emit("agent_start"); const first = record();
  const invalid = [undefined, null, "", " \t", 7, {}, ["high"], "x".repeat(129), "\ud800", "\udc00", "a\ud800b"];
  for (const value of invalid) {
    model = { provider: "p", id: value }; thinking = value; await tick();
    expect(record()).toMatchObject({ model: null, effort: null, health: "ready", status: "working", run_id: first.run_id });
    model = { provider: value, id: "m" }; await tick(); expect(record().model).toBeNull();
  }
  model = { provider: "p".repeat(64), id: "m".repeat(64) }; thinking = "off"; await tick();
  expect(record().model).toBeNull(); expect(record().effort).toBe("off");
  model = { provider: "p", id: "😀".repeat(126) }; thinking = "😀".repeat(128); await tick();
  expect(record().model).toBe(`p/${"😀".repeat(126)}`); expect(record().effort).toBe("😀".repeat(128));
  expect(record()).toMatchObject({ health: "ready", status: "working", run_id: first.run_id });
});
test("initial busy public context is observed but no history is inspected", async () => {
  idle = false;
  const ctx = context();
  Object.defineProperty(ctx.sessionManager, "getEntries", { get() { throw new Error("private history accessed"); } });
  await emit("session_start", {}, ctx); expect(record().status).toBe("working"); expect(record().run_id).not.toBeNull();
  idle = true; await tick(); expect(record().status).toBe("done");
});
test("directory cap does not create an extra live record", async () => {
  await emit("session_start"); const fixture = record(); await emit("session_shutdown");
  for (let i = 0; i < 256; i++) {
    const id = randomUUID();
    writeFileSync(join(directory(), `${id}.json`), JSON.stringify({ ...fixture, reporter_id: id }), { mode: 0o600 });
  }
  await emit("session_start"); expect(files()).toHaveLength(256);
});
test("pruning removes only old valid generated records and preserves custom files", async () => {
  await emit("session_start"); const fixture = record(); await emit("session_shutdown");
  const oldId = randomUUID(); const invalidId = randomUUID(); const oldTime = new Date(Date.now() - 65000);
  const oldFile = join(directory(), `${oldId}.json`); const invalidFile = join(directory(), `${invalidId}.json`);
  writeFileSync(oldFile, JSON.stringify({ ...fixture, reporter_id: oldId, updated_at_ms: oldTime.getTime() }), { mode: 0o600 });
  writeFileSync(invalidFile, JSON.stringify({ schema_version: 1, reporter_id: invalidId, updated_at_ms: oldTime.getTime(), private: "custom" }), { mode: 0o600 });
  utimesSync(oldFile, oldTime, oldTime); utimesSync(invalidFile, oldTime, oldTime);
  await emit("session_start"); expect(files()).not.toContain(`${oldId}.json`); expect(files()).toContain(`${invalidId}.json`);
});
test("native metadata pruning accepts optional bounded scalars and preserves invalid or private extras", async () => {
  await emit("session_start"); const fixture = record(); await emit("session_shutdown");
  delete fixture.model; delete fixture.effort; delete fixture.session_name;
  const oldTime = new Date(Date.now() - 65000);
  const valid = [{}, { model: null }, { effort: null }, { session_name: null }, { session_name: "😀".repeat(256) }, { model: "openai/gpt-5", effort: "off" }, { model: `p/${"😀".repeat(126)}`, effort: "😀".repeat(128) }];
  const invalid = [{ model: "" }, { effort: " \t" }, { model: "\ud800" }, { effort: "\udc00" }, { model: "x".repeat(129) }, { effort: {} }, { session_name: "" }, { session_name: "a\nb" }, { session_name: "😀".repeat(257) }, { model: "p/m", effort: "high", apiKey: "PRIVATE" }];
  const validNames: string[] = [], invalidNames: string[] = [];
  for (const [values, names] of [[valid, validNames], [invalid, invalidNames]] as const) {
    for (const metadata of values) {
      const id = randomUUID(), name = `${id}.json`, path = join(directory(), name);
      writeFileSync(path, JSON.stringify({ ...fixture, ...metadata, reporter_id: id, updated_at_ms: oldTime.getTime() }), { mode: 0o600 });
      utimesSync(path, oldTime, oldTime); names.push(name);
    }
  }
  await emit("session_start");
  for (const name of validNames) expect(files()).not.toContain(name);
  for (const name of invalidNames) expect(files()).toContain(name);
});
test("public session branch replaces main identity immediately", async () => {
  idle = false; await emit("agent_start"); const previous = files()[0];
  session = "branched-main"; idle = true; await emit("session_branch", { reason: "edit" });
  expect(files()).toHaveLength(1); expect(files()[0]).not.toBe(previous);
  expect(record().session_id).toBe("branched-main"); expect(record().status).toBe("idle"); expect(record().run_id).toBeNull();
});
test("the event loop can release a stalled publication without exposing a partial record", async () => {
  await emit("session_start");
  const path = join(directory(), files()[0]);
  const original = openSync(path, "r");
  const bin = join(home, "bin");
  const started = join(home, "flock-started"), release = join(home, "flock-release");
  process.env.TEST_FLOCK = Bun.which("flock")!;
  process.env.TEST_FLOCK_STARTED = started;
  process.env.TEST_FLOCK_RELEASE = release;
  mkdirSync(bin);
  writeFileSync(join(bin, "flock"), `#!/bin/sh
: > "$TEST_FLOCK_STARTED"
while [ ! -e "$TEST_FLOCK_RELEASE" ]; do sleep 0.01; done
exec "$TEST_FLOCK" "$@"
`, { mode: 0o700 });
  process.env.PATH = `${bin}:${process.env.PATH}`;
  idle = false;
  const { promise: blocked, resolve } = Promise.withResolvers<string>();
  const watcher = watch(home, (_, name) => { if (name === "flock-started") resolve("blocked"); });
  const publishing = emit("agent_start");
  try {
    expect(await Promise.race([blocked, publishing.then(() => "finished")])).toBe("blocked");
    expect(record().status).toBe("idle");
    model = { provider: "test", id: "latest" };
    const queued = tick();
    writeFileSync(release, "");
    await Promise.all([publishing, queued]);
    expect(record()).toMatchObject({ status: "working", model: "test/latest" });
    expect(JSON.parse(readFileSync(original, "utf8")).status).toBe("idle");
  } finally {
    watcher.close();
    writeFileSync(release, "");
    await publishing;
    closeSync(original);
  }
});

test("contended publication and shutdown leave a paused writer record unchanged", async () => {
  await emit("session_start");
  const path = join(directory(), files()[0]); const original = readFileSync(path, "utf8");
  const fd = holdPublicationLock(); const lockInode = statSync(join(directory(), ".publish.lock")).ino;
  try {
    idle = false; await emit("agent_start"); await tick();
    expect(readFileSync(path, "utf8")).toBe(original);
    await emit("session_shutdown");
    expect(readFileSync(path, "utf8")).toBe(original);
    expect(statSync(join(directory(), ".publish.lock")).ino).toBe(lockInode);
  } finally { closeSync(fd); }
});
test("startup pruning waits for paused writer then atomically publishes after release", async () => {
  await emit("session_start"); const fixture = record(); await emit("session_shutdown");
  const id = randomUUID(); const oldTime = new Date(Date.now() - 65000); const path = join(directory(), `${id}.json`);
  writeFileSync(path, JSON.stringify({ ...fixture, reporter_id: id, updated_at_ms: oldTime.getTime() }), { mode: 0o600 });
  utimesSync(path, oldTime, oldTime);
  const original = readFileSync(path, "utf8"); const fd = holdPublicationLock();
  try {
    await emit("session_start");
    expect(files()).toEqual([`${id}.json`]); expect(readFileSync(path, "utf8")).toBe(original);
  } finally { closeSync(fd); }
  await tick();
  expect(files()).toHaveLength(1); expect(files()).not.toContain(`${id}.json`); expect(record().health).toBe("ready");
  expect(statSync(join(directory(), ".publish.lock")).mode & 0o7777).toBe(0o600);
});
test("paused shared writer does not block another reporter heartbeat", async () => {
  await emit("session_start"); const run = record().run_id;
  const fd = holdPublicationLock("--shared");
  try {
    idle = false; await emit("agent_start"); await tick();
    expect(record().status).toBe("working"); expect(record().run_id).not.toBe(run);
  } finally { closeSync(fd); }
});
test("pruned writer path must reacquire exclusive before capacity check and republish", async () => {
  await emit("session_start"); const fixture = record(); const originalName = files()[0];
  rmSync(join(directory(), originalName));
  for (let i = 0; i < 256; i++) {
    const id = randomUUID(); writeFileSync(join(directory(), `${id}.json`), JSON.stringify({ ...fixture, reporter_id: id }), { mode: 0o600 });
  }
  const fd = holdPublicationLock("--shared");
  try { await tick(); expect(files()).toHaveLength(256); expect(files()).not.toContain(originalName); }
  finally { closeSync(fd); }
  await tick(); expect(files()).toHaveLength(256); expect(files()).not.toContain(originalName);
});
test("symlinked persistent lock is refused without touching its target", async () => {
  await emit("session_start"); await emit("session_shutdown");
  const lock = join(directory(), ".publish.lock"); rmSync(lock, { force: true });
  const target = join(home, "unrelated-lock-target"); writeFileSync(target, "untouched", { mode: 0o600 });
  symlinkSync(target, lock); await emit("session_start"); await tick();
  expect(files()).toEqual([]); expect(readFileSync(target, "utf8")).toBe("untouched");
});

test("terminal lifecycle evidence separates normal finish failure and cancellation without reading message text", async () => {
  let privateReads = 0;
  for (const [stopReason, outcome] of [["stop", "completed"], ["error", "failed"], ["aborted", "cancelled"]] as const) {
    idle = false;
    await emit("agent_start");
    const message = { role: "assistant", stopReason, get content() { privateReads++; throw new Error("PRIVATE_TEXT"); } };
    idle = true;
    await emit("agent_end", { messages: [message], willContinue: false });
    await tick();
    expect(record().outcome).toBe(outcome);
    expect(record().input_id).toBeNull();
  }
  expect(privateReads).toBe(0);
  idle = false;
  await emit("agent_start");
  idle = true;
  await emit("agent_end", { messages: [] });
  expect(record().outcome).toBeNull();
});

test("only a terminal assistant envelope proves an outcome, never an idle heartbeat", async () => {
  for (const messages of [undefined, [], [{}], [{ role: "assistant" }], [{ role: "assistant", stopReason: "length" }], [{ role: "assistant", stopReason: "toolUse" }], [{ role: "assistant", stopReason: "stop" }, { role: "toolResult" }], [{ role: "assistant", stopReason: {} }]]) {
    idle = false; await emit("agent_start"); idle = true;
    await emit("agent_end", { messages }); await tick();
    expect(record()).toMatchObject({ status: "done", outcome: null, input_id: null });
  }
  idle = false; await emit("agent_start"); idle = true; await tick();
  expect(record().outcome).toBeNull();
});

test("continuation retry and background delivery cannot publish a stale normal finish", async () => {
  const messages = [{ role: "assistant", stopReason: "stop" }];
  idle = false; await emit("agent_start"); const run = record().run_id; idle = true;
  await emit("agent_end", { messages, willContinue: true }); await tick();
  expect(record()).toMatchObject({ status: "working", outcome: null, run_id: run });
  await emit("agent_start"); await emit("agent_end", { messages, awaitingAsyncWork: true }); await tick();
  expect(record()).toMatchObject({ status: "working", outcome: null, run_id: run });
  await emit("agent_start");
  snapshot = { running: [{}], delivery: { queued: 0, delivering: false, pendingJobIds: [] } };
  await emit("agent_end", { messages }); expect(record().outcome).toBeNull();
  snapshot = { running: [], delivery: { queued: 1, delivering: true, pendingJobIds: ["private-job"] } };
  await tick(); expect(record().outcome).toBeNull();
  snapshot = null; pending = true; await tick(); expect(record().outcome).toBeNull();
  pending = false; await tick(); expect(record()).toMatchObject({ status: "done", outcome: "completed", run_id: run });
  idle = false; await emit("agent_start"); await emit("auto_retry_start"); idle = true;
  await emit("auto_retry_end", { success: false, get finalError() { throw new Error("PRIVATE_ERROR"); } });
  await emit("agent_end", { messages }); await tick(); expect(record().outcome).toBeNull();
});

test("opaque request identities survive unrelated events and same-request flaps without reverting", async () => {
  idle = false; await emit("agent_start");
  await emit("tool_call", { toolName: "ask", toolCallId: "private-request" });
  await emit("tool_execution_start", { toolName: "ask", toolCallId: "private-request" });
  const first = record().input_id;
  expect(typeof first).toBe("string"); expect(first).not.toContain("private-request");
  await tick(); await emit("tool_execution_end", { toolCallId: "unrelated" });
  expect(record().input_id).toBe(first);
  await emit("tool_execution_end", { toolCallId: "private-request" }); expect(record().input_id).toBeNull();
  await emit("tool_call", { toolName: "ask", toolCallId: "private-request" });
  await emit("tool_execution_start", { toolName: "ask", toolCallId: "private-request" }); expect(record().input_id).toBe(first);
  await emit("tool_call", { toolName: "bash", toolCallId: "second-private-request" });
  await emit("tool_approval_requested", { sessionId: session, toolName: "bash", toolCallId: "second-private-request" });
  const second = record().input_id; expect(second).not.toBe(first);
  await emit("tool_approval_resolved", { sessionId: session, toolName: "bash", toolCallId: "second-private-request" });
  expect(record().input_id).toBe(second);
  const current = record(); await emit("tool_approval_requested", { sessionId: "other-session", toolCallId: "wrong" });
  expect(record()).toEqual(current);
});

test("malformed lifecycle scalars and unavailable public APIs erase terminal proof", async () => {
  for (const field of ["willContinue", "awaitingAsyncWork"]) {
    idle = false; await emit("agent_start"); idle = true;
    await emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }], [field]: "false" });
    await tick(); expect(record().outcome).toBeNull();
  }
  idle = false; await emit("agent_start"); idle = true;
  const ctx = context();
  await emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }, ctx);
  expect(record().outcome).toBe("completed");
  ctx.getAsyncJobSnapshot = () => ({ running: [], delivery: { queued: -1, delivering: false, pendingJobIds: [] } });
  await emit("session_start", {}, ctx);
  expect(record()).toMatchObject({ health: "unsupported", outcome: null, input_id: null, run_id: null });
  ctx.getAsyncJobSnapshot = () => null; await tick(); expect(record().outcome).toBeNull();
});

test("cancelled retry cannot revive its earlier error or stop envelope", async () => {
  for (const stopReason of ["error", "stop"]) {
    idle = false; await emit("agent_start"); const run = record().run_id;
    await emit("auto_retry_start");
    idle = true; await emit("agent_end", { messages: [{ role: "assistant", stopReason }], willContinue: true });
    await emit("auto_retry_end", { success: false });
    await tick(); expect(record()).toMatchObject({ status: "done", outcome: null, run_id: run });
    await emit("agent_end", { messages: [{ role: "assistant", stopReason }] });
    await tick(); expect(record().outcome).toBeNull();
    await emit("agent_end", { messages: [{ role: "assistant", stopReason: "aborted" }] });
    expect(record().outcome).toBe("cancelled");
  }
});

test("successful retry needs a new terminal envelope and clears earlier failure", async () => {
  idle = false; await emit("agent_start"); const run = record().run_id;
  await emit("agent_end", { messages: [{ role: "assistant", stopReason: "error" }], willContinue: true });
  await emit("auto_retry_start"); idle = true;
  await emit("auto_retry_end", { success: true }); await tick();
  expect(record().outcome).toBeNull();
  await emit("agent_start"); await emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
  expect(record()).toMatchObject({ status: "done", outcome: "completed", run_id: run });
});

test("child envelopes and malformed input identities cannot create main notification proof", async () => {
  idle = false; await emit("agent_start"); const first = record();
  await emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }, context("sub"));
  await emit("tool_execution_start", { toolName: "ask", toolCallId: "private-child" }, context("sub"));
  expect(record()).toEqual(first);
  for (const toolCallId of ["", {}, [], "\ud800", "x".repeat(4097)]) {
    await emit("tool_call", { toolName: "ask", toolCallId });
    await emit("tool_execution_start", { toolName: "ask", toolCallId });
    expect(record()).toMatchObject({ status: "working", outcome: null, input_id: null });
  }
});

test("pruning recognizes legacy and new proof records but preserves contradictory records", async () => {
  await emit("session_start"); const fixture = record(); await emit("session_shutdown");
  delete fixture.outcome; delete fixture.input_id;
  const oldTime = new Date(Date.now() - 65000);
  const valid = [{}, { outcome: null, input_id: null }, { status: "done", run_id: "run", outcome: "failed" }, { status: "waiting", run_id: "run", input_id: "opaque" }];
  const invalid = [{ outcome: "completed" }, { status: "waiting", run_id: "run", input_id: "\ud800" }, { status: "done", run_id: "run", outcome: "completed", input_id: "opaque" }, { status: "done", run_id: "run", outcome: "failed", background_jobs: 1 }];
  for (const [values, prune] of [[valid, true], [invalid, false]] as const) {
    for (const fields of values) {
      const id = randomUUID(), name = `${id}.json`, path = join(directory(), name);
      writeFileSync(path, JSON.stringify({ ...fixture, ...fields, reporter_id: id, updated_at_ms: oldTime.getTime() }), { mode: 0o600 });
      utimesSync(path, oldTime, oldTime);
      await emit("session_start"); expect(files().includes(name)).toBe(!prune); await emit("session_shutdown");
    }
  }
});

test("compaction cancellation survives a trailing pre-recovery error envelope", async () => {
  idle = false; await emit("agent_start"); await emit("auto_compaction_start");
  await emit("auto_compaction_end", { aborted: true, willRetry: false });
  idle = true;
  await emit("agent_end", { messages: [{ role: "assistant", stopReason: "error" }] });
  await tick();
  expect(record().outcome).toBe("cancelled");
  idle = false; await emit("agent_start"); idle = true;
  await emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] });
  expect(record().outcome).toBe("completed");
});

test("shared-runner advisor approval cannot replace a main blocking request identity", async () => {
  idle = false; await emit("agent_start");
  await emit("tool_call", { toolName: "ask", toolCallId: "main-question" });
  await emit("tool_execution_start", { toolName: "ask", toolCallId: "main-question" });
  const first = record().input_id;
  await emit("tool_call", { toolName: "bash", toolCallId: "advisor-call" }, context("sub"));
  await emit("tool_approval_requested", { sessionId: session, toolName: "bash", toolCallId: "advisor-call" });
  expect(record().input_id).toBe(first);
  await emit("tool_approval_resolved", { sessionId: session, toolName: "bash", toolCallId: "advisor-call" });
  expect(record().input_id).toBe(first);
  await emit("tool_execution_end", { toolName: "ask", toolCallId: "main-question" });
  await emit("tool_approval_requested", { sessionId: session, toolName: "bash", toolCallId: "advisor-call" });
  expect(record().input_id).toBeNull();
});

test("provider composite source IDs can identify a real question without being exported", async () => {
  const call = "a".repeat(64) + "|" + "b".repeat(64);
  idle = false; await emit("agent_start");
  await emit("tool_call", { toolName: "ask", toolCallId: call });
  await emit("tool_execution_start", { toolName: "ask", toolCallId: call });
  expect(record().status).toBe("waiting");
  expect(typeof record().input_id).toBe("string");
  expect(record().input_id).not.toContain(call);
  await emit("tool_execution_end", { toolName: "ask", toolCallId: call });
  expect(record().input_id).toBeNull();
});
