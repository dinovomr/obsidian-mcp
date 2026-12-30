const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const path = require("node:path");
const test = require("node:test");

const { CONNECTION_FAILURE_PATTERN, TOOL_MAP } = require("../obsidian-cli-mcp.js");
const pkg = require("../package.json");
const ENTRYPOINT = path.join(__dirname, "..", "obsidian-cli-mcp.js");

test("CONNECTION_FAILURE_PATTERN matches Obsidian CLI 1.16.2 unreachable stderr", () => {
  assert.equal(
    CONNECTION_FAILURE_PATTERN.test(
      "The CLI is unable to find Obsidian. Please make sure Obsidian is running and try again."
    ),
    true
  );
});

test("obsidian_note_create passes raw flag only when true", () => {
  const tool = TOOL_MAP.get("obsidian_note_create");
  assert.ok(tool.inputSchema.properties.raw);
  assert.deepEqual(
    tool.buildArgs({ path: "Notes/Test.md", content: "a\\nb" }),
    ["create", "path=Notes/Test.md", "content=a\\nb"]
  );
  assert.deepEqual(
    tool.buildArgs({ path: "Notes/Test.md", content: "a\\nb", raw: true }),
    ["create", "path=Notes/Test.md", "content=a\\nb", "raw"]
  );
});

for (const [toolName, cliCommand] of [
  ["obsidian_note_append", "append"],
  ["obsidian_note_prepend", "prepend"],
  ["obsidian_daily_append", "daily:append"],
  ["obsidian_daily_prepend", "daily:prepend"]
]) {
  test(`${toolName} passes raw and heading only when provided`, () => {
    const tool = TOOL_MAP.get(toolName);
    assert.ok(tool.inputSchema.properties.raw);
    assert.ok(tool.inputSchema.properties.heading);

    const omitted = tool.buildArgs({ content: "hello\\nworld" });
    assert.deepEqual(omitted, [cliCommand, "content=hello\\nworld"]);
    assert.equal(omitted.includes("raw"), false);
    assert.equal(omitted.some((a) => a.startsWith("heading=")), false);

    const provided = tool.buildArgs({
      content: "hello\\nworld",
      raw: true,
      heading: "Log"
    });
    assert.deepEqual(provided, [
      cliCommand,
      "content=hello\\nworld",
      "raw",
      "heading=Log"
    ]);
  });
}

test("obsidian_property_read builds expected args and prefers path over file", () => {
  const tool = TOOL_MAP.get("obsidian_property_read");
  assert.ok(tool);
  assert.deepEqual(tool.buildArgs({ name: "status" }), [
    "property:read",
    "name=status"
  ]);
  assert.deepEqual(tool.buildArgs({ name: "status", file: "MyNote" }), [
    "property:read",
    "name=status",
    "file=MyNote"
  ]);
  assert.deepEqual(tool.buildArgs({ name: "status", path: "Notes/MyNote.md" }), [
    "property:read",
    "name=status",
    "path=Notes/MyNote.md"
  ]);
  assert.deepEqual(
    tool.buildArgs({ name: "status", path: "Notes/MyNote.md", file: "Other" }),
    ["property:read", "name=status", "path=Notes/MyNote.md"]
  );
});

test("obsidian_task builds expected args for ref, path, and daily targets", () => {
  const tool = TOOL_MAP.get("obsidian_task");
  assert.ok(tool);
  assert.deepEqual(tool.buildArgs({ ref: "Notes/Todo.md:12", toggle: true }), [
    "task",
    "ref=Notes/Todo.md:12",
    "toggle"
  ]);
  assert.deepEqual(
    tool.buildArgs({ path: "Notes/Todo.md", line: 5, done: true }),
    ["task", "path=Notes/Todo.md", "line=5", "done"]
  );
  assert.deepEqual(
    tool.buildArgs({ daily: true, line: 3, status: " " }),
    ["task", "line=3", "daily", "status= "]
  );
});

test("obsidian_template_read builds expected args with optional resolve and title", () => {
  const tool = TOOL_MAP.get("obsidian_template_read");
  assert.ok(tool);
  assert.deepEqual(tool.buildArgs({ name: "Meeting" }), [
    "template:read",
    "name=Meeting"
  ]);
  assert.deepEqual(
    tool.buildArgs({ name: "Meeting", resolve: true, title: "Weekly Sync" }),
    ["template:read", "name=Meeting", "resolve", "title=Weekly Sync"]
  );
});

test("CLI --version prints server name and package version", () => {
  const output = execFileSync(process.execPath, [ENTRYPOINT, "--version"], {
    encoding: "utf8"
  }).trim();
  assert.equal(output, `obsidian-cli-mcp ${pkg.version}`);
});

test("CLI --help prints usage with key flags", () => {
  const output = execFileSync(process.execPath, [ENTRYPOINT, "--help"], {
    encoding: "utf8"
  });
  assert.match(output, /Usage:/);
  assert.match(output, /--port/);
  assert.match(output, /--version/);
  assert.match(output, /--help/);
});
