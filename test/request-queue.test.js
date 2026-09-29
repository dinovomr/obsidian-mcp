const assert = require("node:assert/strict");
const test = require("node:test");
const { performance } = require("node:perf_hooks");

const {
  acquireSemaphore,
  releaseSemaphore,
  createRequestContext,
  RequestAbortedError,
  __configureForTests,
  __getQueueStateForTests
} = require("../obsidian-cli-mcp.js");

// MAX_CONCURRENT_CALLS is a fixed module constant (4), not test-configurable,
// so every test here fills exactly 4 slots before exercising queue behavior.
const MAX_CONCURRENT_CALLS = 4;

function ctx(id, queueBudgetMs) {
  return createRequestContext({ sessionKey: "test", id, toolName: "x", execBudgetMs: 1000 });
}

test.beforeEach(() => {
  __configureForTests({ budgets: { queueBudgetMs: 20000, maxQueue: 16 } });
  const state = __getQueueStateForTests();
  assert.equal(state.activeCalls, 0, "a prior test leaked a held semaphore slot");
  assert.equal(state.queueLength, 0, "a prior test leaked a queued entry");
});

async function fillSlots(count = MAX_CONCURRENT_CALLS) {
  const ctxs = [];
  for (let i = 0; i < count; i += 1) {
    const c = ctx(`fill-${i}`);
    await acquireSemaphore(c);
    ctxs.push(c);
  }
  return ctxs;
}

test("4 concurrent calls fill the semaphore, and a 5th queues and expires at its own queue deadline", async (t) => {
  __configureForTests({ budgets: { queueBudgetMs: 60, maxQueue: 16 } });
  const holders = await fillSlots();
  t.after(() => { for (const h of holders) releaseSemaphore(h); });

  assert.equal(__getQueueStateForTests().activeCalls, MAX_CONCURRENT_CALLS);

  const fifth = ctx("fifth");
  await assert.rejects(
    acquireSemaphore(fifth),
    (err) => err instanceof RequestAbortedError && err.reason === "queue_timeout"
  );
  assert.equal(fifth.held, false);
  assert.equal(__getQueueStateForTests().queueLength, 0);
});

test("a queued request cancelled before it is granted a slot rejects as cancelled and never spawns", async (t) => {
  const holders = await fillSlots();
  t.after(() => { for (const h of holders) releaseSemaphore(h); });

  const queued = ctx("queued-cancel");
  const promise = acquireSemaphore(queued);
  assert.equal(__getQueueStateForTests().queueLength, 1);

  setTimeout(() => queued.controller.abort("cancelled"), 10);

  await assert.rejects(
    promise,
    (err) => err instanceof RequestAbortedError && err.reason === "cancelled"
  );
  assert.equal(queued.held, false);
  assert.equal(queued.child, null, "a cancelled, never-granted request must never reach spawnOnce");
  assert.equal(__getQueueStateForTests().queueLength, 0);
});

test("queue overflow beyond maxQueue is rejected immediately as overloaded", async (t) => {
  __configureForTests({ budgets: { queueBudgetMs: 20000, maxQueue: 1 } });
  const holders = await fillSlots();
  const queued = ctx("takes-the-one-slot");
  const queuedPromise = acquireSemaphore(queued);
  assert.equal(__getQueueStateForTests().queueLength, 1);

  t.after(() => { for (const h of holders) releaseSemaphore(h); });

  const overflow = ctx("overflow");
  await assert.rejects(
    acquireSemaphore(overflow),
    (err) => err instanceof RequestAbortedError && err.reason === "overloaded"
  );
  assert.equal(__getQueueStateForTests().queueLength, 1, "overflowed request must not itself be queued");

  queued.controller.abort("cancelled");
  await assert.rejects(queuedPromise, (err) => err instanceof RequestAbortedError);
});

test("releasing a slot skips an already-expired queued entry and grants the next valid one", async (t) => {
  const holders = await fillSlots();

  // Both queued with a roomy budget so neither's own setTimeout fires on its
  // own; `expiring`'s deadline is then force-expired synchronously so that
  // releaseSemaphore's queue scan — not the per-entry timer — is what
  // rejects it, exercising the release-time expiry check deterministically.
  const expiring = ctx("expiring");
  const expiringPromise = acquireSemaphore(expiring);
  expiring.queueDeadline = performance.now() - 1;

  const healthy = ctx("healthy");
  const healthyPromise = acquireSemaphore(healthy);
  assert.equal(__getQueueStateForTests().queueLength, 2);

  releaseSemaphore(holders[0]);

  await assert.rejects(
    expiringPromise,
    (err) => err instanceof RequestAbortedError && err.reason === "queue_timeout"
  );
  await healthyPromise;
  assert.equal(healthy.held, true);

  t.after(() => {
    releaseSemaphore(healthy);
    for (const h of holders.slice(1)) releaseSemaphore(h);
  });

  const state = __getQueueStateForTests();
  assert.equal(state.activeCalls, MAX_CONCURRENT_CALLS, "the freed slot must be handed to `healthy`, keeping the count at capacity");
  assert.equal(state.queueLength, 0);
});
