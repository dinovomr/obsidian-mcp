const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  classifyExecutable,
  createRequestContext,
  spawnOnce,
  __configureForTests
} = require("../obsidian-cli-mcp.js");

const FIXTURE_CLI = path.join(__dirname, "fixtures", "fake-obsidian-cli.js");
const APP_STUB_OBSIDIAN = path.join(__dirname, "fixtures", "AppStub.app", "Contents", "MacOS", "Obsidian");

function fakeCliCtx(config, execBudgetMs) {
  process.env.FAKE_CLI_CONFIG = JSON.stringify(config);
  return createRequestContext({ sessionKey: "test", id: Math.random(), toolName: "x", execBudgetMs });
}

test.beforeEach(() => {
  __configureForTests({
    timings: { termGraceMs: 60, killWaitMs: 60, streamDrainMs: 60 }
  });
});

test("classifyExecutable: the main Obsidian app binary is app_backed regardless of content", () => {
  assert.equal(classifyExecutable(APP_STUB_OBSIDIAN), "app_backed");
});

test("classifyExecutable: a shebang script is unknown, fail-closed", () => {
  assert.equal(classifyExecutable(FIXTURE_CLI), "unknown");
});

test("classifyExecutable: a native binary with a different basename in the same bundle is safe_native", async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "obsidian-mcp-classify-"));
  const copyPath = path.join(dir, "obsidian-cli");
  await fsp.copyFile(process.execPath, copyPath);
  await fsp.chmod(copyPath, 0o755);
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  assert.equal(classifyExecutable(copyPath), "safe_native");
});

test("classifyExecutable: a Linux ELF binary named obsidian-cli is safe_native", async (t) => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "obsidian-mcp-classify-elf-"));
  const elfPath = path.join(dir, "obsidian-cli");
  await fsp.writeFile(elfPath, Buffer.from([0x7f, 0x45, 0x4c, 0x46]));
  await fsp.chmod(elfPath, 0o755);
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  assert.equal(classifyExecutable(elfPath), "safe_native");
});

test("classifyExecutable: the real obsidian-cli binary is safe_native (skipped if not installed)", (t) => {
  const realPath = "/Applications/Obsidian.app/Contents/MacOS/obsidian-cli";
  if (!fs.existsSync(realPath)) {
    t.skip("obsidian-cli is not installed on this machine");
    return;
  }
  assert.equal(classifyExecutable(realPath), "safe_native");
});

test("spawnOnce: a cooperative child dies on SIGTERM within the grace window", async () => {
  const ctx = fakeCliCtx({ mode: "hang" }, 30);
  const result = await spawnOnce(process.execPath, [FIXTURE_CLI], ctx);
  assert.equal(result.timedOut, true);
  assert.equal(result.classification, "safe_native");
  assert.equal(result.signal, "SIGTERM");
  assert.equal(result.cleanup, "confirmed");
});

test("spawnOnce: a child that ignores SIGTERM is escalated to SIGKILL and the request still completes", async () => {
  // execBudgetMs must comfortably exceed Node's own startup time for the fixture
  // process, otherwise SIGTERM can arrive before it has registered its
  // SIGTERM handler and it dies "cooperatively" instead of exercising escalation.
  const ctx = fakeCliCtx({ mode: "ignore-term" }, 250);
  const result = await spawnOnce(process.execPath, [FIXTURE_CLI], ctx);
  assert.equal(result.timedOut, true);
  assert.ok(result.signal === "SIGKILL" || result.cleanup === "unconfirmed");
});

test("spawnOnce: an exited child with streams held open cannot hold the request forever", async () => {
  const ctx = fakeCliCtx({ mode: "exit-keep-stdout" }, 2000);
  const result = await spawnOnce(process.execPath, [FIXTURE_CLI], ctx);
  assert.equal(result.code, 0);
  assert.equal(result.cleanup, "unconfirmed");
  assert.equal(result.cleanupReason, "stream_open_after_exit");
});

test("spawnOnce: cancellation via ctx.signal terminates only the owned child and reports cancelled", async () => {
  const ctx = fakeCliCtx({ mode: "hang" }, 5000);
  const promise = spawnOnce(process.execPath, [FIXTURE_CLI], ctx);
  setTimeout(() => ctx.controller.abort("cancelled"), 20);
  const result = await promise;
  assert.equal(result.cancelled, true);
  assert.equal(result.signal, "SIGTERM");
});

test("spawnOnce: output is capped and marked truncated rather than growing unbounded", async () => {
  const ctx = fakeCliCtx({ mode: "flood", bytes: 2 * 1024 * 1024 }, 5000);
  const result = await spawnOnce(process.execPath, [FIXTURE_CLI], ctx);
  assert.equal(result.code, 0);
  assert.equal(result.stdoutTruncated, true);
  assert.ok(Buffer.byteLength(result.stdout, "utf8") <= 1024 * 1024);
});

test("spawnOnce: app_backed classification never signals the child, even on timeout", async (t) => {
  process.env.FAKE_CLI_CONFIG = JSON.stringify({ mode: "ok" });
  const ctx = createRequestContext({ sessionKey: "test", id: "app-backed", toolName: "x", execBudgetMs: 30 });
  const result = await spawnOnce(APP_STUB_OBSIDIAN, [], ctx);
  t.after(() => {
    try { process.kill(ctx.child.pid, "SIGKILL"); } catch { /* already gone */ }
  });

  assert.equal(result.classification, "app_backed");
  assert.equal(result.cleanup, "unconfirmed_unsignaled");
  assert.equal(result.signal, null);
  assert.equal(ctx.child.killed, false);
});

test("spawnOnce: repeated unsignaled app_backed timeouts degrade explicitly instead of leaking without limit", async (t) => {
  const spawnedPids = [];
  t.after(() => {
    for (const pid of spawnedPids) {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
  });

  for (let i = 0; i < 2; i += 1) {
    const ctx = createRequestContext({ sessionKey: "test", id: `deg-${i}`, toolName: "x", execBudgetMs: 30 });
    const result = await spawnOnce(APP_STUB_OBSIDIAN, [], ctx);
    assert.equal(result.cleanup, "unconfirmed_unsignaled");
    spawnedPids.push(ctx.child.pid);
  }

  const ctx = createRequestContext({ sessionKey: "test", id: "deg-final", toolName: "x", execBudgetMs: 30 });
  await assert.rejects(spawnOnce(APP_STUB_OBSIDIAN, [], ctx), (err) => err.cleanupDegraded === true);
});
