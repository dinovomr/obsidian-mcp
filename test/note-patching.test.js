const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  acquireNotePatchLock,
  buildPatchedContent,
  getCliCandidates,
  isPathInside,
  resolvePatchTarget,
  writeFileAtomically
} = require("../obsidian-cli-mcp.js");

async function makeVault() {
  return fs.mkdtemp(path.join(os.tmpdir(), "obsidian-mcp-test-"));
}

test("literal replacement counts and changes every literal occurrence", () => {
  assert.deepEqual(buildPatchedContent("one FOO foo", {
    search: "foo", replace: "bar", regex: false, caseSensitive: false
  }), { matchCount: 2, output: "one bar bar" });
});

test("regular expression replacement supports captures and multiline content", () => {
  assert.deepEqual(buildPatchedContent("title: old\nbody", {
    search: "title: (.*)\\nbody", replace: "title: $1!\nupdated", regex: true, caseSensitive: true
  }), { matchCount: 1, output: "title: old!\nupdated" });
});

test("patch target rejects traversal and symlink escapes", async (t) => {
  const vault = await makeVault();
  const outside = await fs.mkdtemp(path.join(os.tmpdir(), "obsidian-mcp-outside-"));
  await fs.writeFile(path.join(vault, "note.md"), "content");
  await fs.writeFile(path.join(outside, "outside.md"), "content");
  await fs.symlink(path.join(outside, "outside.md"), path.join(vault, "link.md"));
  t.after(async () => Promise.all([fs.rm(vault, { recursive: true, force: true }), fs.rm(outside, { recursive: true, force: true })]));

  await assert.rejects(resolvePatchTarget(vault, "../outside.md"), /inside the Obsidian vault/);
  await assert.rejects(resolvePatchTarget(vault, "link.md"), /regular file|symbolic link/);
  const target = await resolvePatchTarget(vault, "note.md");
  assert.equal(target.relativePath, "note.md");
});

test("atomic writer replaces the content and preserves the target mode", async (t) => {
  const vault = await makeVault();
  const note = path.join(vault, "note.md");
  await fs.writeFile(note, "before", { mode: 0o640 });
  t.after(() => fs.rm(vault, { recursive: true, force: true }));

  await writeFileAtomically(note, "after", 0o640);
  assert.equal(await fs.readFile(note, "utf8"), "after");
  assert.equal((await fs.stat(note)).mode & 0o777, 0o640);
});

test("per-note lock serializes callers", async () => {
  const releaseFirst = await acquireNotePatchLock("same-note");
  let acquiredSecond = false;
  const second = acquireNotePatchLock("same-note").then((release) => {
    acquiredSecond = true;
    release();
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(acquiredSecond, false);
  releaseFirst();
  await second;
  assert.equal(acquiredSecond, true);
});

test("isPathInside correctly prevents sibling folder escapes", () => {
  const vault = "/Users/test/Vault";
  assert.equal(isPathInside(vault, "/Users/test/Vault/Notes"), true);
  assert.equal(isPathInside(vault, "/Users/test/Vault/Notes/Sub"), true);
  // Sibling prefix exploit check
  assert.equal(isPathInside(vault, "/Users/test/Vault_backup"), false);
  assert.equal(isPathInside(vault, "/Users/test/Vault_backup/Secret"), false);
  assert.equal(isPathInside(vault, "/Users/test/Vault"), false); // vault root itself
  assert.equal(isPathInside(vault, "/Users/test/Other"), false);
});

test("getCliCandidates includes user-level .local/bin and standard macOS locations", () => {
  const candidates = getCliCandidates();
  assert.ok(candidates.includes("obsidian"));
  if (process.platform === "darwin") {
    assert.ok(candidates.some((c) => c.includes(".local/bin/obsidian")));
    assert.ok(candidates.includes("/opt/homebrew/bin/obsidian"));
    assert.ok(candidates.includes("/usr/local/bin/obsidian"));
  }
});
