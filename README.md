# Obsidian MCP Server (`obsidian-cli-mcp`)

[![CI](https://github.com/dinovomr/obsidian-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/dinovomr/obsidian-mcp/actions/workflows/ci.yml)
[![License: ISC](https://img.shields.io/badge/License-ISC-blue.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22.0.0-brightgreen.svg)](./package.json)

A high-performance Model Context Protocol (MCP) server that exposes the [Obsidian](https://obsidian.md) [Command Line Interface (CLI)](https://help.obsidian.md/cli) and note management utilities as MCP tools for AI assistants (Claude, VS Code, Cursor, Cline, Roo Code, and more).

---

## Features

- **Dual Transport Modes**: Supports both standard input/output (**stdio**) and **HTTP / SSE** (Streamable HTTP & standard Server-Sent Events).
- **30+ Specialized Tools**: Direct support for files, folders, notes, search, daily notes, tags, links, backlinks, properties (frontmatter), tasks, outlines, word count, templates, and vault metadata.
- **Native CLI Escape Hatch**: Run any arbitrary Obsidian CLI command via `obsidian_cli`.
- **Safe Search & Replace**: Atomic, verified in-note search and replace with conflict detection.
- **Safe Directory Operations**: Safe recursive folder deletion tool (`obsidian_delete_folder`) strictly bounded to the vault root.
- **Auto-Discovery**: Automatic Obsidian CLI path detection across macOS, Linux, and Windows.
- **Vault Pinning**: Pin a specific Obsidian vault globally or target vaults per operation.
- **Concurrency & Reliability**: Built-in semaphore (4 concurrent executions) and automatic readiness probing (`ensureObsidianReady`).

---

## Prerequisites

1. **Node.js**: v22.0.0 or higher.
2. **[Obsidian Desktop App](https://obsidian.md/download)**: Installed and running.
3. **[Obsidian CLI](https://help.obsidian.md/cli) Enabled**:
   - Open Obsidian.
   - Navigate to **Settings** > **General** > **Command-line interface**.
   - Enable the CLI toggle.

---

## Installation

### Using `npx` (Recommended)

No installation required:

```bash
npx -y @swiftus/obsidian-cli-mcp
```

Or install globally:

```bash
npm install -g @swiftus/obsidian-cli-mcp
```

### From Source

Clone the repository and install dependencies:

```bash
git clone https://github.com/dinovomr/obsidian-mcp.git
cd obsidian-mcp
npm install
```

---

## CLI Usage & Transport Modes

`obsidian-cli-mcp.js` can run in **stdio** mode (default for local desktop clients) or in **HTTP/SSE** mode (for remote connections or shared services).

### 1. Stdio Mode (Default)

When no port is specified, the server communicates over standard I/O using framed JSON-RPC (`Content-Length` headers) with raw newline-delimited JSON fallback.

```bash
npx -y @swiftus/obsidian-cli-mcp
```

### 2. HTTP / SSE Mode

To run as an HTTP server, pass a port using the command line switch or the `PORT` environment variable:

#### CLI Switches:
- `-p <port>` or `--port <port>`: Start HTTP server on the specified port.
- `-v` or `--version`: Print version and exit.
- `-h` or `--help`: Print usage information and exit.

```bash
# Using -p
npx -y @swiftus/obsidian-cli-mcp -p 3000

# Using --port
npx -y @swiftus/obsidian-cli-mcp --port 8080
```

#### Environment Variable:
- `PORT=<port>`: Start HTTP server on the specified port.

```bash
PORT=3000 npx -y @swiftus/obsidian-cli-mcp
```

### HTTP Endpoints

> **Security Note:** HTTP mode has no built-in authentication and binds to `127.0.0.1` by default (override with `HOST`). Because `obsidian_cli` can run arbitrary Obsidian CLI commands, do not expose the HTTP server to untrusted networks without placing it behind an authenticated reverse proxy.

When running in HTTP mode, the server exposes the following endpoints (with full CORS support):

| Endpoint | Method | Description |
| :--- | :--- | :--- |
| `/mcp` | `GET` | **Streamable HTTP SSE Stream**: Opens an SSE stream for server-to-client notifications and responses. Supports optional `mcp-session-id` header. |
| `/mcp` | `POST` | **Streamable HTTP JSON-RPC**: Send JSON-RPC requests directly. Returns JSON response synchronously or dispatches via active SSE session. |
| `/sse` | `GET` | **Standard SSE Transport**: Connects SSE stream and advertises the `/messages?sessionId=...` endpoint. |
| `/messages` | `POST` | **Standard SSE Message Handler**: Accepts JSON-RPC messages for a given `?sessionId=...` query parameter (returns `202 Accepted`). |

---

## Configuration & Environment Variables

You can configure the server using environment variables or a `.env` file in the project root (loaded automatically via `dotenv`):

| Variable | Description | Default |
| :--- | :--- | :--- |
| `OBSIDIAN_VAULT_PATH` / `OBSIDIAN_VAULT` | Absolute path or name of the Obsidian vault to pin for all operations. | Auto-detected / Active vault |
| `OBSIDIAN_CLI_COMMAND` | Custom path or executable name for the Obsidian CLI binary. | Auto-detected |
| `PORT` | Port number to run the HTTP/SSE server. | *(stdio mode if unset)* |
| `HOST` | Interface address for the HTTP/SSE server to bind to. | `127.0.0.1` |

### How Command Resolution Works

If `OBSIDIAN_CLI_COMMAND` is set, it is always prioritized first. Otherwise, the server automatically searches standard locations:

- **macOS / Linux**:
  1. `obsidian` (in `PATH`)
  2. `obsidian-cli` (in `PATH`)
  3. `~/.local/bin/obsidian` (User-level binary path)
  4. `/usr/local/bin/obsidian` & `/usr/local/bin/obsidian-cli`
  5. `/opt/homebrew/bin/obsidian` & `/opt/homebrew/bin/obsidian-cli`
  6. `/Applications/Obsidian.app/Contents/MacOS/Obsidian` (Official macOS binary fallback)
- **Windows**:
  1. `obsidian`, `obsidian.cmd`, `obsidian.exe`, `obsidian.com`, `Obsidian.com`

### Timeouts & Client Deadlines

Every tool call goes through two phases with their own budgets: **queueing**
(waiting for a free execution slot) and **execution** (readiness check +
running the CLI + bounded cleanup). Defaults:

| Variable | Description | Default |
| :--- | :--- | :--- |
| `OBSIDIAN_MCP_QUEUE_TIMEOUT_MS` | Max time a call may wait for a free slot before it's rejected with `queue_timeout`. | `20000` |
| `OBSIDIAN_MCP_READY_TIMEOUT_MS` | Max time to wait for Obsidian to respond to a readiness check once admitted. | `45000` |
| `OBSIDIAN_MCP_MAX_QUEUE` | Max number of calls allowed to wait in the queue before new calls are rejected as `overloaded`. | `16` |
| `OBSIDIAN_MCP_LOG` | Set to `info` or `debug` to emit structured, content-free diagnostics (phase timings, PIDs, exit signals) to stderr. | `off` |

A single tool call's CLI execution is bounded separately (a 30s exec budget by
default, or up to 120s via `timeoutMs` on the `obsidian_cli` escape-hatch
tool). Once a call is *admitted* past the queue, it is guaranteed its full
readiness + execution + cleanup budget regardless of how long it waited
beforehand. Counting queue wait, the readiness check, the exec budget, and
bounded subprocess cleanup (SIGTERM grace + SIGKILL wait + stream drain), a
worst-case call can legitimately take **around 100s with defaults** to
resolve — or around 190s if a caller opts into the escape hatch's 120s
`timeoutMs`.

**Your MCP client's own request timeout must be longer than this**, or it
will abandon the call before the server replies. Two ways to handle that:

- **Progress notifications (preferred):** if your client sends
  `_meta.progressToken` on `tools/call`, this server emits
  `notifications/progress` roughly every 5s for the life of the request. A
  client that resets its own timeout on progress notifications will not
  time out a long-but-alive call.
- **Static timeout:** if your client doesn't support progress tokens,
  configure its request timeout to comfortably exceed
  `OBSIDIAN_MCP_QUEUE_TIMEOUT_MS + OBSIDIAN_MCP_READY_TIMEOUT_MS` plus the
  30s exec budget (defaults: ~100s; more if you raise `timeoutMs` on
  `obsidian_cli`). A client timeout shorter than this will
  abandon calls the server is still actively working on — the server has no
  way to know the client gave up, so it finishes the call on its own
  schedule but the reply goes nowhere. If the abandoned call's subprocess
  can't be confirmed killed in time, its result is reported internally as
  `cleanup: "unconfirmed"` (or `"unconfirmed_unsignaled"` for Obsidian's own
  app process, which this server never signals) rather than silently
  dropped.

---

## Client Setup Examples

### Claude Desktop

Edit your Claude Desktop configuration file:
- **macOS**: `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows**: `%APPDATA%\Claude\claude_desktop_config.json`

#### Stdio Mode (Recommended for local setup)

```json
{
  "mcpServers": {
    "obsidian": {
      "command": "npx",
      "args": ["-y", "@swiftus/obsidian-cli-mcp"],
      "env": {
        "OBSIDIAN_VAULT_PATH": "/Users/you/Documents/MyVault"
      }
    }
  }
}
```

> If running from a local source checkout instead of `npx`, set `"command": "node"` and `"args": ["/absolute/path/to/obsidian-mcp/obsidian-cli-mcp.js"]`.

#### With Custom Binary Override (e.g. Windows)

```json
{
  "mcpServers": {
    "obsidian": {
      "command": "npx",
      "args": ["-y", "@swiftus/obsidian-cli-mcp"],
      "env": {
        "OBSIDIAN_CLI_COMMAND": "obsidian.cmd",
        "OBSIDIAN_VAULT_PATH": "C:\\Users\\you\\Documents\\MyVault"
      }
    }
  }
}
```

#### HTTP / SSE Mode

If you are running the server in the background on port `3000` (`npx -y @swiftus/obsidian-cli-mcp --port 3000`):

```json
{
  "mcpServers": {
    "obsidian": {
      "url": "http://localhost:3000/sse"
    }
  }
}
```

---

### VS Code / Cursor / Roo Code / Cline

In your MCP settings configuration (`mcpSettings.json` or `.vscode/mcp.json`):

```json
{
  "mcpServers": {
    "obsidian": {
      "command": "npx",
      "args": ["-y", "@swiftus/obsidian-cli-mcp"],
      "env": {
        "OBSIDIAN_VAULT_PATH": "/path/to/your/vault"
      }
    }
  }
}
```

---

## Available MCP Tools

### 1. Files & Folders
- **`obsidian_files_list`**: List files in the vault.
  - Arguments: `folder` (string), `ext` (string), `total` (boolean).
- **`obsidian_folders_list`**: List folders in the vault.
  - Arguments: `folder` (string), `total` (boolean).
- **`obsidian_note_read`**: Read full markdown content of a note.
  - Arguments: `file` (string, wikilink resolution), `path` (string, vault-relative path).
- **`obsidian_note_create`**: Create a new note.
  - Arguments: `name` (string), `path` (string), `content` (string), `raw` (boolean), `template` (string), `overwrite` (boolean), `open` (boolean), `newtab` (boolean).
- **`obsidian_note_append`**: Append content to a note (targets active note if file/path omitted).
  - Arguments: `content` (string, required), `raw` (boolean), `heading` (string), `file` (string), `path` (string), `inline` (boolean).
- **`obsidian_note_prepend`**: Prepend content to a note.
  - Arguments: `content` (string, required), `raw` (boolean), `heading` (string), `file` (string), `path` (string), `inline` (boolean).
- **`obsidian_note_move`**: Move a note or folder (internal links auto-updated).
  - Arguments: `destination` (string, required), `file` (string), `path` (string).
- **`obsidian_note_rename`**: Rename a note (internal links auto-updated).
  - Arguments: `name` (string, required), `file` (string), `path` (string).
- **`obsidian_note_delete`**: Delete a note (moves to trash by default).
  - Arguments: `file` (string), `path` (string), `permanent` (boolean).
- **`obsidian_delete_folder`**: Recursively delete a folder inside the vault.
  - Arguments: `path` (string, required).

### 2. Search & Replace
- **`obsidian_search`**: Search vault by plain text, tags (`[tag:name]`), or properties (`[property:value]`).
  - Arguments: `query` (string, required), `path` (string), `limit` (integer), `total` (boolean), `case` (boolean), `format` (`"text"` \| `"json"`).
- **`obsidian_search_context`**: Search vault and return matching snippets with context lines.
  - Arguments: `query` (string, required), `path` (string), `limit` (integer), `case` (boolean), `format` (`"text"` \| `"json"`).
- **`obsidian_search_and_replace`**: Atomically search and replace text in one note. It requires an exact vault-relative `path`; ambiguous `file` targeting and active-note fallback are intentionally not supported for writes. The result includes `status` (`applied`, `not_found`, `no_change`, `conflict`, or `failed`) and `matchCount` when applicable.
  - Arguments: `search` (string, required), `replace` (string, required), `path` (string, required), `regex` (boolean), `caseSensitive` (boolean).

### 3. Daily Notes
- **`obsidian_daily_read`**: Read today's daily note content.
- **`obsidian_daily_path`**: Get file path of today's daily note.
- **`obsidian_daily_append`**: Append content to today's daily note.
  - Arguments: `content` (string, required), `raw` (boolean), `heading` (string), `paneType` (`"tab"` \| `"split"` \| `"window"`), `inline` (boolean), `open` (boolean).
- **`obsidian_daily_prepend`**: Prepend content to today's daily note.
  - Arguments: `content` (string, required), `raw` (boolean), `heading` (string), `paneType` (`"tab"` \| `"split"` \| `"window"`), `inline` (boolean), `open` (boolean).

### 4. Tags & Links
- **`obsidian_tags_list`**: List all tags or tags in a note.
  - Arguments: `file` (string), `path` (string), `counts` (boolean), `sort` (`"count"`), `total` (boolean), `active` (boolean), `format` (`"json"` \| `"tsv"` \| `"csv"`).
- **`obsidian_links`**: List outgoing links from a note.
  - Arguments: `file` (string), `path` (string), `total` (boolean).
- **`obsidian_backlinks`**: List incoming links to a note.
  - Arguments: `file` (string), `path` (string), `counts` (boolean), `total` (boolean), `format` (`"json"` \| `"tsv"` \| `"csv"`).
- **`obsidian_orphans`**: List notes with no incoming links.
  - Arguments: `total` (boolean), `all` (boolean).
- **`obsidian_unresolved_links`**: List broken/unresolved links across the vault.
  - Arguments: `total` (boolean), `counts` (boolean), `verbose` (boolean), `format` (`"json"` \| `"tsv"` \| `"csv"`).

### 5. Properties (Frontmatter)
- **`obsidian_properties`**: List properties in the vault or a note.
  - Arguments: `file` (string), `path` (string), `name` (string), `sort` (`"count"`), `total` (boolean), `counts` (boolean), `active` (boolean), `format` (`"yaml"` \| `"json"` \| `"tsv"`).
- **`obsidian_property_read`**: Read a frontmatter property value from a note.
  - Arguments: `name` (string, required), `file` (string), `path` (string).
- **`obsidian_property_set`**: Set or update frontmatter property.
  - Arguments: `name` (string, required), `value` (string, required), `type` (`"text"` \| `"list"` \| `"number"` \| `"checkbox"` \| `"date"` \| `"datetime"`), `file` (string), `path` (string).
- **`obsidian_property_remove`**: Remove frontmatter property.
  - Arguments: `name` (string, required), `file` (string), `path` (string).

### 6. Tasks, Outline & Word Count
- **`obsidian_tasks`**: Query tasks across the vault or within a note.
  - Arguments: `file` (string), `path` (string), `status` (string), `total` (boolean), `done` (boolean), `todo` (boolean), `verbose` (boolean), `active` (boolean), `daily` (boolean), `format` (`"json"` \| `"tsv"` \| `"csv"`).
- **`obsidian_task`**: Show or update a specific task in a note or daily note.
  - Arguments: `ref` (string, `path:line`), `file` (string), `path` (string), `line` (integer), `toggle` (boolean), `done` (boolean), `todo` (boolean), `daily` (boolean), `status` (string).
- **`obsidian_outline`**: Get heading outline and structure of a note.
  - Arguments: `file` (string), `path` (string), `format` (`"tree"` \| `"md"` \| `"json"`), `total` (boolean).
- **`obsidian_wordcount`**: Count words/characters in a note or the entire vault.
  - Arguments: `file` (string), `path` (string), `words` (boolean), `characters` (boolean).

### 7. Templates & Vault Metadata
- **`obsidian_templates_list`**: List all available templates.
  - Arguments: `total` (boolean).
- **`obsidian_template_read`**: Read template content, optionally resolving variables.
  - Arguments: `name` (string, required), `resolve` (boolean), `title` (string).
- **`obsidian_template_insert`**: Insert a template into the active note.
  - Arguments: `name` (string, required).
- **`obsidian_vaults_list`**: List known vaults.
  - Arguments: `total` (boolean), `verbose` (boolean).
- **`obsidian_recents`**: List recently opened/modified files.
  - Arguments: `total` (boolean).
- **`obsidian_version`**: Return current Obsidian application version.

### 8. CLI Escape Hatch
- **`obsidian_cli`**: Execute any raw Obsidian CLI command directly (e.g. plugins, sync, workspaces, bookmarks, themes).
  - Arguments:
    - `args` (string[], required): Command tokens, e.g. `["plugin:enable", "id=dataview"]` or `["sync:status"]`.
    - `timeoutMs` (integer, optional): Timeout in milliseconds (1000–120000, default: 30000).

---

## Troubleshooting

1. **"Obsidian CLI executable not found"**:
   - Ensure CLI is enabled under Obsidian **Settings** > **General** > **Command-line interface**.
   - Restart your terminal or host application.
   - If using custom binary installations or non-standard PATHs, set `OBSIDIAN_CLI_COMMAND` to the full executable path.
2. **Obsidian launch delays / timeouts**:
   - The server probes Obsidian readiness using `obsidian version` with a 45-second timeout window. Ensure Obsidian is allowed to launch on your OS without blocking prompts.
3. **`obsidian_search_and_replace` returns `conflict`**:
   - The note changed while the patch was being prepared. Read the note again and retry against the latest content.

---

## License

ISC
