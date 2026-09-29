const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { performance } = require("node:perf_hooks");

const {
  createRequestContext,
  ensureObsidianReady,
  getAbsoluteVaultPath,
  resetObsidianReady,
  RequestAbortedError,
  __configureForTests
} = require("../obsidian-cli-mcp.js");

const FIXTURE_CLI = path.join(__dirname, "fixtures", "fake-obsidian-cli.js");

let counterDir;

test.beforeEach(async () => {
  __configureForTests({
    cliCommand: FIXTURE_CLI,
    vaultPath: "fake-vault",
    budgets: { readyBudgetMs: 5000 },
    timings: { readyBackoffMaxMs: 50 }
  });
  counterDir = await fsp.mkdtemp(path.join(os.tmpdir(), "obsidian-mcp-readiness-"));
});

test.afterEach(async () => {
  await fsp.rm(counterDir, { recursive: true, force: true });
});

function execCtx(id, execBudgetMs) {
  const ctx = createRequestContext({ sessionKey: "test", id, toolName: "x", execBudgetMs });
  ctx.phase = "executing";
  ctx.deadline = performance.now() + execBudgetMs;
  return ctx;
}

test("multiple simultaneous cold callers share a single in-flight readiness probe", async () => {
  const counterFile = path.join(counterDir, "count.txt");
  process.env.FAKE_CLI_CONFIG = JSON.stringify({ mode: "count-probes", counterFile, path: "/tmp/fake-vault" });

  const waiters = Array.from({ length: 5 }, (_, i) => getAbsoluteVaultPath(execCtx(`cold-${i}`, 5000)));
  const results = await Promise.all(waiters);

  for (const r of results) assert.equal(r, "/tmp/fake-vault");

  const lines = fs.readFileSync(counterFile, "utf8").trim().split("\n").filter(Boolean);
  assert.equal(lines.length, 1, "5 concurrent cold callers must trigger exactly one probe invocation");
});

test("one waiter's deadline expiring does not abort the shared probe for other waiters", async () => {
  const counterFile = path.join(counterDir, "count.txt");
  process.env.FAKE_CLI_CONFIG = JSON.stringify({
    mode: "delay-ok",
    counterFile,
    path: "/tmp/fake-vault",
    delayMs: 150
  });

  const shortWaiter = execCtx("short", 20);
  const longWaiter = execCtx("long", 5000);

  const [shortResult, longResult] = await Promise.allSettled([
    ensureObsidianReady(shortWaiter),
    ensureObsidianReady(longWaiter)
  ]);

  assert.equal(shortResult.status, "rejected");
  assert.ok(shortResult.reason instanceof RequestAbortedError);
  assert.equal(shortResult.reason.reason, "deadline");

  assert.equal(longResult.status, "fulfilled");

  const vaultPath = await getAbsoluteVaultPath(execCtx("after", 1000));
  assert.equal(vaultPath, "/tmp/fake-vault");

  const lines = fs.readFileSync(counterFile, "utf8").trim().split("\n").filter(Boolean);
  assert.equal(lines.length, 1, "the short waiter's early bail-out must not have restarted or duplicated the probe");
});

test("a transient probe failure recovers on the next backoff attempt", async () => {
  const counterFile = path.join(counterDir, "count.txt");
  process.env.FAKE_CLI_CONFIG = JSON.stringify({
    mode: "fail-then-ok",
    counterFile,
    path: "/tmp/fake-vault",
    failTimes: 1
  });

  const vaultPath = await getAbsoluteVaultPath(execCtx("recovering", 5000));
  assert.equal(vaultPath, "/tmp/fake-vault");

  const attempts = Number(fs.readFileSync(counterFile, "utf8"));
  assert.equal(attempts, 2, "expected exactly one failed attempt followed by one successful attempt");
});

test("resetObsidianReady forces the next caller to re-probe instead of trusting a stale cache", async () => {
  const counterFile = path.join(counterDir, "count.txt");
  process.env.FAKE_CLI_CONFIG = JSON.stringify({ mode: "count-probes", counterFile, path: "/tmp/fake-vault" });

  await getAbsoluteVaultPath(execCtx("first", 5000));
  resetObsidianReady();
  await getAbsoluteVaultPath(execCtx("second", 5000));

  const lines = fs.readFileSync(counterFile, "utf8").trim().split("\n").filter(Boolean);
  assert.equal(lines.length, 2, "resetting readiness must cause a fresh probe rather than reusing the cached result");
});
