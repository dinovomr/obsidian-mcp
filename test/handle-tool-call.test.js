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
  handleMessage,
  handleToolCall,
  __configureForTests
} = require("../obsidian-cli-mcp.js");

const FIXTURE_CLI = path.join(__dirname, "fixtures", "fake-obsidian-cli.js");

let counterDir;

test.beforeEach(async () => {
  __configureForTests({
    cliCommand: FIXTURE_CLI,
    vaultPath: "", // skip vault-path matching so any successful reply counts as "ready"
    budgets: { readyBudgetMs: 5000 },
    timings: { heartbeatIntervalMs: 20 }
  });
  counterDir = await fsp.mkdtemp(path.join(os.tmpdir(), "obsidian-mcp-handletoolcall-"));
});

test.afterEach(async () => {
  await fsp.rm(counterDir, { recursive: true, force: true });
});

function makeFakeSession(sessionKey) {
  return {
    sessionKey,
    responses: [],
    errors: [],
    notifications: [],
    sendResponse(id, result) { this.responses.push({ id, result }); },
    sendError(id, code, message, data) { this.errors.push({ id, code, message, data }); },
    sendNotification(params) { this.notifications.push(params); }
  };
}

function primingCtx(id, execBudgetMs) {
  const ctx = createRequestContext({ sessionKey: "priming", id, toolName: "x", execBudgetMs });
  ctx.phase = "executing";
  ctx.deadline = performance.now() + execBudgetMs;
  return ctx;
}

test("a tool call with a progressToken receives at least one notifications/progress before it resolves", async () => {
  // A heartbeat interval far longer than the call's own duration means the
  // periodic tick could never fire in time — the only way this test can pass
  // is via the immediate send-on-admission notification the plan requires.
  __configureForTests({ timings: { heartbeatIntervalMs: 60000 } });
  process.env.FAKE_CLI_CONFIG = JSON.stringify({ mode: "delay-ok", path: "1.0.0", delayMs: 60 });
  const session = makeFakeSession("with-token");

  await handleToolCall(1, { name: "obsidian_version", arguments: {}, _meta: { progressToken: "tok-1" } }, session);

  assert.equal(session.responses.length, 1);
  assert.equal(session.responses[0].result.isError, false);
  assert.ok(session.notifications.length >= 1, "expected at least one progress notification");
  assert.ok(session.notifications.every((n) => n.progressToken === "tok-1"));
});

test("a tool call without a progressToken receives no notifications/progress", async () => {
  process.env.FAKE_CLI_CONFIG = JSON.stringify({ mode: "delay-ok", path: "1.0.0", delayMs: 60 });
  const session = makeFakeSession("without-token");

  await handleToolCall(2, { name: "obsidian_version", arguments: {} }, session);

  assert.equal(session.responses.length, 1);
  assert.equal(session.notifications.length, 0);
});

// Real MCP clients routinely fill in a human-readable `reason` on
// notifications/cancelled (e.g. "User requested cancellation"). That text
// must never leak into the internal cancellation discriminator — only the
// fixed "cancelled" string may. Both variants below use free text on purpose.
const CLIENT_CANCEL_REASON = "User requested cancellation";

test("a client-cancelled tool call receives no reply at all, during execution", async () => {
  // Prime the readiness cache first so the in-flight call under test cancels
  // during its own CLI execution, not during a shared readiness probe.
  process.env.FAKE_CLI_CONFIG = JSON.stringify({ mode: "delay-ok", path: "1.0.0", delayMs: 10 });
  await ensureObsidianReady(primingCtx("prime", 2000));

  process.env.FAKE_CLI_CONFIG = JSON.stringify({ mode: "delay-ok", path: "1.0.0", delayMs: 300 });
  const session = makeFakeSession("cancel-me");

  const callPromise = handleToolCall(42, { name: "obsidian_version", arguments: {} }, session);
  setTimeout(() => {
    handleMessage({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 42, reason: CLIENT_CANCEL_REASON } }, session);
  }, 30);

  await callPromise;

  assert.equal(session.responses.length, 0, "a cancelled request must never receive a response");
  assert.equal(session.errors.length, 0, "a cancelled request must never receive an error reply either");
});

test("a client-cancelled tool call receives no reply at all, during the readiness probe", async () => {
  // No priming this time: the cancellation lands while handleToolCall is
  // still inside ensureObsidianReady, exercising the RequestAbortedError
  // (thrown, "queued"/"readiness" phase) path rather than spawnOnce's
  // `result.cancelled` (resolved, "executing" phase) path covered above.
  process.env.FAKE_CLI_CONFIG = JSON.stringify({ mode: "delay-ok", path: "1.0.0", delayMs: 300 });
  const session = makeFakeSession("cancel-me-during-readiness");

  const callPromise = handleToolCall(43, { name: "obsidian_version", arguments: {} }, session);
  setTimeout(() => {
    handleMessage({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 43, reason: CLIENT_CANCEL_REASON } }, session);
  }, 30);

  await callPromise;

  assert.equal(session.responses.length, 0, "a cancelled request must never receive a response");
  assert.equal(session.errors.length, 0, "a cancelled request must never receive an error reply either");
});
