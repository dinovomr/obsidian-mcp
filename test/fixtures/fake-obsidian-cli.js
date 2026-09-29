#!/usr/bin/env node
// Deterministic stand-in for the real `obsidian` CLI, driven entirely by the
// FAKE_CLI_CONFIG env var (a JSON object) so behavior doesn't depend on the
// argv shape a particular tool happens to build.
//
// Supported modes:
//   ok            - print `text` to stdout and exit 0
//   vault-path    - print `path` to stdout and exit 0 (for readiness probes)
//   hang          - never exit on its own; has no SIGTERM handler, so it
//                   dies normally when signalled (default Node behavior)
//   ignore-term   - never exit on its own, and swallows SIGTERM, forcing the
//                   caller to escalate to SIGKILL
//   exit-keep-stdout - exits almost immediately, but a detached grandchild
//                   keeps the inherited stdout fd open so `close` is delayed
//   flood         - writes more than `bytes` bytes to stdout, then exits 0
//   fail-then-ok  - exits 1 for the first `failTimes` invocations (tracked
//                   via a counter file at `counterFile`), then exits 0
//   count-probes  - appends one line to `counterFile` per invocation, then
//                   behaves like "vault-path"
//   delay-ok      - like count-probes, but replies after `delayMs` instead
//                   of immediately, so a probe can be held "in flight"

const fs = require("fs");
const { spawn } = require("child_process");

const config = JSON.parse(process.env.FAKE_CLI_CONFIG || '{"mode":"ok","text":"ok"}');

switch (config.mode) {
  case "ok": {
    process.stdout.write(config.text || "ok");
    process.exit(0);
    break;
  }

  case "vault-path": {
    process.stdout.write(config.path || "/tmp/fake-vault");
    process.exit(0);
    break;
  }

  case "hang": {
    setInterval(() => {}, 1000);
    break;
  }

  case "ignore-term": {
    process.on("SIGTERM", () => {});
    setInterval(() => {}, 1000);
    break;
  }

  case "exit-keep-stdout": {
    // Self-terminates after 5s regardless of test cleanup, so a failed test
    // can never leave a truly orphaned process running indefinitely.
    const grandchild = spawn(process.execPath, ["-e", "setTimeout(() => process.exit(0), 5000);"], {
      stdio: ["ignore", "inherit", "ignore"],
      detached: true
    });
    grandchild.unref();
    setTimeout(() => process.exit(0), 20);
    break;
  }

  case "flood": {
    // Respects backpressure (pausing on `drain`) and only exits once the
    // last write has been accepted, since exiting mid-write would truncate
    // buffered pipe output before the parent ever sees it.
    const bytes = config.bytes || 2 * 1024 * 1024;
    const chunk = Buffer.alloc(65536, "x");
    let written = 0;
    const writeMore = () => {
      while (written < bytes) {
        const remaining = bytes - written;
        const buf = remaining < chunk.length ? chunk.subarray(0, remaining) : chunk;
        written += buf.length;
        if (!process.stdout.write(buf)) {
          process.stdout.once("drain", writeMore);
          return;
        }
      }
      process.exit(0);
    };
    writeMore();
    break;
  }

  case "fail-then-ok": {
    const counterFile = config.counterFile;
    let count = 0;
    try {
      count = Number(fs.readFileSync(counterFile, "utf8"));
    } catch {
      count = 0;
    }
    fs.writeFileSync(counterFile, String(count + 1));
    if (count < (config.failTimes || 1)) {
      process.stderr.write("not running\n");
      process.exit(1);
    }
    process.stdout.write(config.path || "/tmp/fake-vault");
    process.exit(0);
    break;
  }

  case "count-probes": {
    fs.appendFileSync(config.counterFile, "1\n");
    process.stdout.write(config.path || "/tmp/fake-vault");
    process.exit(0);
    break;
  }

  case "delay-ok": {
    // Like "count-probes" but the success reply is delayed, so a test can
    // hold the shared readiness probe "in flight" long enough to observe
    // how other waiters behave while it is still pending.
    if (config.counterFile) fs.appendFileSync(config.counterFile, "1\n");
    setTimeout(() => {
      process.stdout.write(config.path || "/tmp/fake-vault");
      process.exit(0);
    }, config.delayMs || 100);
    break;
  }

  default: {
    process.stderr.write(`unknown fake-obsidian-cli mode: ${config.mode}\n`);
    process.exit(1);
  }
}
