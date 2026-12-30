#!/usr/bin/env node
require("dotenv").config({ quiet: true });
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const { spawn } = require("child_process");
const { performance } = require("perf_hooks");

const SERVER_NAME = "obsidian-cli-mcp";
const SERVER_VERSION = require("./package.json").version;
const SUPPORTED_PROTOCOL_VERSIONS = ["2024-11-05","2024-10-07","2025-11-25","2025-06-18","2025-03-26"];
const MAX_OUTPUT_BYTES = 1024 * 1024;
const MAX_HTTP_BODY_BYTES = 10 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_READY_TIMEOUT_MS = 45000;
const MAX_CONCURRENT_CALLS = 4;
const DEFAULT_VAULT_PATH = "";
let FIXED_VAULT_PATH = (process.env.OBSIDIAN_VAULT_PATH || process.env.OBSIDIAN_VAULT || DEFAULT_VAULT_PATH).trim();
let CLI_COMMAND_OVERRIDE = (process.env.OBSIDIAN_CLI_COMMAND || "").trim();

// ---- Two-phase request budgets: queue wait + guaranteed execution ----------
// A request's total lifetime is bounded by queueBudgetMs (time allowed to
// wait for a semaphore slot) plus, once admitted, readyBudgetMs + execBudgetMs
// + cleanupReserveMs — capped overall by maxTotalBudgetMs regardless of how
// long the queue wait was, so an admitted request always gets its full budget.
let BUDGETS = {
  queueBudgetMs: Number(process.env.OBSIDIAN_MCP_QUEUE_TIMEOUT_MS) || 20000,
  readyBudgetMs: Number(process.env.OBSIDIAN_MCP_READY_TIMEOUT_MS) || DEFAULT_READY_TIMEOUT_MS,
  defaultExecBudgetMs: DEFAULT_TIMEOUT_MS,
  cleanupReserveMs: 3000,
  maxTotalBudgetMs: 180000,
  maxQueue: Number(process.env.OBSIDIAN_MCP_MAX_QUEUE) || 16
};

let TIMINGS = {
  termGraceMs: 3000,
  killWaitMs: 2000,
  streamDrainMs: 500,
  readyTtlMs: 60000,
  readyBackoffMaxMs: 15000,
  heartbeatIntervalMs: 5000,
  shutdownGraceMs: 5000
};

const MAX_UNCONFIRMED_CHILDREN = 2;

const LOG_LEVEL = (process.env.OBSIDIAN_MCP_LOG || "off").toLowerCase(); // "info" | "debug" | "off"
const LOG_FIELD_ALLOWLIST = [
  "reqKey", "tool", "phase", "queueWaitMs", "execMs", "totalMs", "active",
  "queued", "pid", "exitCode", "signal", "reason", "cleanup", "cleanupReason",
  "classification", "transport", "sessionKey", "status"
];

function logEvent(event, fields = {}) {
  if (LOG_LEVEL === "off") return;
  const line = { ts: new Date().toISOString(), event };
  for (const key of LOG_FIELD_ALLOWLIST) {
    if (fields[key] !== undefined) line[key] = fields[key];
  }
  process.stderr.write(`${JSON.stringify(line)}\n`);
}

class RequestAbortedError extends Error {
  constructor(reason) {
    super(`Request aborted: ${reason}`);
    this.name = "RequestAbortedError";
    this.reason = reason; // "queue_timeout" | "deadline" | "cancelled" | "overloaded"
  }
}

let inputBuffer = Buffer.alloc(0);
let resolvedCliCommand = null;
let inputTransport = null;
let activeCalls = 0;
const callQueue = [];
const notePatchLocks = new Map();
const activeRequests = new Map();

function __getQueueStateForTests() {
  return { activeCalls, queueLength: callQueue.length };
}

function __configureForTests(overrides = {}) {
  if (overrides.timings) Object.assign(TIMINGS, overrides.timings);
  if (overrides.budgets) Object.assign(BUDGETS, overrides.budgets);
  if (overrides.cliCommand !== undefined) CLI_COMMAND_OVERRIDE = overrides.cliCommand;
  if (overrides.vaultPath !== undefined) FIXED_VAULT_PATH = overrides.vaultPath;
  resolvedCliCommand = null;
  resolvedPathCache.clear();
  classificationCache.clear();
  unconfirmedChildren.clear();
  resetObsidianReady();
  readiness.failures = 0;
  readiness.nextProbeAt = 0;
  readiness.probePromise = null;
}

function createRequestContext({ sessionKey, id, toolName, execBudgetMs }) {
  const acceptedAt = performance.now();
  const controller = new AbortController();
  return {
    key: `${sessionKey}:${JSON.stringify(id)}`,
    sessionKey,
    id,
    toolName,
    execBudgetMs,
    acceptedAt,
    admittedAt: null,
    queueDeadline: acceptedAt + BUDGETS.queueBudgetMs,
    deadline: null,
    controller,
    signal: controller.signal,
    phase: "queued",
    child: null,
    held: false,
    committed: false,
    settled: false,
    lastProgress: 0
  };
}

function setPhase(ctx, phase) {
  ctx.phase = phase;
}

function remaining(ctx) {
  const deadline = ctx.phase === "queued" ? ctx.queueDeadline : ctx.deadline;
  if (deadline === null || deadline === undefined) return Infinity;
  return deadline - performance.now();
}

function assertLive(ctx) {
  if (ctx.controller.signal.aborted) {
    throw new RequestAbortedError(ctx.controller.signal.reason || "cancelled");
  }
  if (ctx.phase === "queued") {
    if (performance.now() >= ctx.queueDeadline) throw new RequestAbortedError("queue_timeout");
  } else if (ctx.deadline !== null && performance.now() >= ctx.deadline) {
    throw new RequestAbortedError("deadline");
  }
}

function admitForExecution(ctx) {
  ctx.phase = "readiness";
  ctx.admittedAt = performance.now();
  const execBudget = ctx.execBudgetMs || BUDGETS.defaultExecBudgetMs;
  const naturalDeadline = ctx.admittedAt + BUDGETS.readyBudgetMs + execBudget + BUDGETS.cleanupReserveMs;
  const cappedDeadline = ctx.admittedAt + BUDGETS.maxTotalBudgetMs;
  ctx.deadline = Math.min(naturalDeadline, cappedDeadline);
}

function acquireSemaphore(ctx) {
  return new Promise((resolve, reject) => {
    if (activeCalls < MAX_CONCURRENT_CALLS) {
      activeCalls += 1;
      ctx.held = true;
      admitForExecution(ctx);
      resolve();
      return;
    }

    if (callQueue.length >= BUDGETS.maxQueue) {
      reject(new RequestAbortedError("overloaded"));
      return;
    }

    const entry = { ctx, resolve, reject, timer: null, onAbort: null };

    function removeFromQueue() {
      const idx = callQueue.indexOf(entry);
      if (idx !== -1) callQueue.splice(idx, 1);
    }

    function settleEntry(fn, value) {
      clearTimeout(entry.timer);
      ctx.controller.signal.removeEventListener("abort", entry.onAbort);
      removeFromQueue();
      fn(value);
    }

    entry.timer = setTimeout(() => {
      settleEntry(reject, new RequestAbortedError("queue_timeout"));
    }, Math.max(0, ctx.queueDeadline - performance.now()));

    entry.onAbort = () => {
      settleEntry(reject, new RequestAbortedError(ctx.controller.signal.reason || "cancelled"));
    };
    ctx.controller.signal.addEventListener("abort", entry.onAbort);

    entry.grant = () => settleEntry(resolve, undefined);
    entry.reject = (err) => settleEntry(reject, err);

    callQueue.push(entry);
  });
}

function releaseSemaphore(ctx) {
  if (!ctx || !ctx.held) return; // never actually acquired a slot — nothing to hand off
  ctx.held = false;

  while (callQueue.length > 0) {
    const entry = callQueue.shift();
    clearTimeout(entry.timer);
    entry.ctx.controller.signal.removeEventListener("abort", entry.onAbort);
    if (entry.ctx.controller.signal.aborted || performance.now() >= entry.ctx.queueDeadline) {
      entry.reject(new RequestAbortedError(
        entry.ctx.controller.signal.aborted
          ? (entry.ctx.controller.signal.reason || "cancelled")
          : "queue_timeout"
      ));
      continue;
    }
    entry.ctx.held = true;
    admitForExecution(entry.ctx);
    entry.grant();
    return;
  }

  activeCalls = Math.max(0, activeCalls - 1);
}

// ---------------------------------------------------------------------------
// Tool registry — one entry per named MCP tool.
//
// Each tool has:
//   name        — MCP tool name
//   description — shown to the LLM
//   inputSchema — JSON Schema for parameters
//   buildArgs   — (params) => string[]  maps typed params to CLI arg tokens
//
// Vault targeting is injected by applyFixedVaultArgs() before every spawn.
// File targeting follows the CLI convention:
//   file=<name>  — wikilink-style (Obsidian resolves the match)
//   path=<path>  — exact path from vault root, e.g. "Folder/Note.md"
// ---------------------------------------------------------------------------

const FORMAT_BASIC = ["json", "tsv", "csv"];
const SEARCH_FORMATS = ["text", "json"];
const OUTLINE_FORMATS = ["tree", "md", "json"];
const PANE_TYPES = ["tab", "split", "window"];
const PROPERTY_TYPES = ["text", "list", "number", "checkbox", "date", "datetime"];

const TOOLS = [
  // ── Files & Folders ────────────────────────────────────────────────────
  {
    name: "obsidian_files_list",
    description: "List files in the vault. Optionally scope to a folder.",
    inputSchema: {
      type: "object",
      properties: {
        folder: { type: "string", description: "Folder path relative to vault root (omit for all files)" },
        ext: { type: "string", description: "Filter by extension" },
        total: { type: "boolean", description: "Return file count" }
      },
      additionalProperties: false
    },
    buildArgs: (p) => [
      "files",
      ...(p.folder ? [`folder=${p.folder}`] : []),
      ...(p.ext ? [`ext=${p.ext}`] : []),
      ...(p.total ? ["total"] : [])
    ]
  },
  {
    name: "obsidian_folders_list",
    description: "List all folders in the vault.",
    inputSchema: {
      type: "object",
      properties: {
        folder: { type: "string", description: "Filter by parent folder" },
        total: { type: "boolean", description: "Return folder count" }
      },
      additionalProperties: false
    },
    buildArgs: (p) => [
      "folders",
      ...(p.folder ? [`folder=${p.folder}`] : []),
      ...(p.total ? ["total"] : [])
    ]
  },
  {
    name: "obsidian_note_read",
    description: "Read the full markdown content of a note. Use 'file' for wikilink-style name matching or 'path' for an exact vault-relative path.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "Note name (wikilink resolution)" },
        path: { type: "string", description: "Exact path from vault root, e.g. 'Projects/MyNote.md'" }
      },
      additionalProperties: false
    },
    buildArgs: (p) => ["read", ...(p.path ? [`path=${p.path}`] : p.file ? [`file=${p.file}`] : [])]
  },
  {
    name: "obsidian_note_create",
    description: "Create a new note in the vault.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Note title / filename" },
        path: { type: "string", description: "Exact file path from vault root, e.g. 'Projects/MyNote.md'" },
        content: { type: "string", description: "Initial markdown content" },
        raw: { type: "boolean", description: "Keep backslashes in content as typed (do not interpret \\n or \\t)" },
        template: { type: "string", description: "Template name to apply" },
        overwrite: { type: "boolean", description: "Overwrite if the note already exists" },
        open: { type: "boolean", description: "Open the file after creating" },
        newtab: { type: "boolean", description: "Open the file in a new tab" }
      },
      additionalProperties: false
    },
    buildArgs: (p) => [
      "create",
      ...(p.path ? [`path=${p.path}`] : p.name ? [`name=${p.name}`] : []),
      ...(p.content !== undefined ? [`content=${p.content}`] : []),
      ...(p.raw ? ["raw"] : []),
      ...(p.template ? [`template=${p.template}`] : []),
      ...(p.overwrite ? ["overwrite"] : []),
      ...(p.open ? ["open"] : []),
      ...(p.newtab ? ["newtab"] : [])
    ]
  },
  {
    name: "obsidian_note_append",
    description: "Append content to the end of a note. Targets the active file when neither 'file' nor 'path' is given.",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string", description: "Markdown content to append. Use \\n for newlines." },
        raw: { type: "boolean", description: "Keep backslashes in content as typed (do not interpret \\n or \\t)" },
        heading: { type: "string", description: "Target heading section to append under" },
        file: { type: "string", description: "Note name (wikilink resolution)" },
        path: { type: "string", description: "Exact path from vault root" },
        inline: { type: "boolean", description: "Omit trailing newline after the appended content" }
      },
      required: ["content"],
      additionalProperties: false
    },
    buildArgs: (p) => [
      "append",
      `content=${p.content}`,
      ...(p.raw ? ["raw"] : []),
      ...(p.heading ? [`heading=${p.heading}`] : []),
      ...(p.path ? [`path=${p.path}`] : p.file ? [`file=${p.file}`] : []),
      ...(p.inline ? ["inline"] : [])
    ]
  },
  {
    name: "obsidian_note_prepend",
    description: "Prepend content to the beginning of a note.",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string", description: "Markdown content to prepend. Use \\n for newlines." },
        raw: { type: "boolean", description: "Keep backslashes in content as typed (do not interpret \\n or \\t)" },
        heading: { type: "string", description: "Target heading section to prepend under" },
        file: { type: "string", description: "Note name (wikilink resolution)" },
        path: { type: "string", description: "Exact path from vault root" },
        inline: { type: "boolean", description: "Omit trailing newline after the prepended content" }
      },
      required: ["content"],
      additionalProperties: false
    },
    buildArgs: (p) => [
      "prepend",
      `content=${p.content}`,
      ...(p.raw ? ["raw"] : []),
      ...(p.heading ? [`heading=${p.heading}`] : []),
      ...(p.path ? [`path=${p.path}`] : p.file ? [`file=${p.file}`] : []),
      ...(p.inline ? ["inline"] : [])
    ]
  },
  {
    name: "obsidian_note_move",
    description: "Move a note or folder to a new location. Obsidian automatically updates all internal links.",
    inputSchema: {
      type: "object",
      properties: {
        destination: { type: "string", description: "Destination vault-relative path, e.g. 'Archive/MyNote.md' or just 'Archive/' to move into a folder (required)" },
        file: { type: "string", description: "Note name to move" },
        path: { type: "string", description: "Exact path of the note to move" }
      },
      required: ["destination"],
      additionalProperties: false
    },
    buildArgs: (p) => [
      "move",
      ...(p.path ? [`path=${p.path}`] : p.file ? [`file=${p.file}`] : []),
      `to=${p.destination}`
    ]
  },
  {
    name: "obsidian_note_rename",
    description: "Rename a note. Obsidian automatically updates all internal links.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "New note name" },
        file: { type: "string", description: "Current note name" },
        path: { type: "string", description: "Exact path of the note to rename" }
      },
      required: ["name"],
      additionalProperties: false
    },
    buildArgs: (p) => [
      "rename",
      ...(p.path ? [`path=${p.path}`] : p.file ? [`file=${p.file}`] : []),
      `name=${p.name}`
    ]
  },
  {
    name: "obsidian_note_delete",
    description: "Delete a note (moves to trash by default). Pass permanent=true to skip the trash.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "Note name to delete" },
        path: { type: "string", description: "Exact path of the note to delete" },
        permanent: { type: "boolean", description: "Permanently delete instead of moving to trash" }
      },
      additionalProperties: false
    },
    buildArgs: (p) => [
      "delete",
      ...(p.path ? [`path=${p.path}`] : p.file ? [`file=${p.file}`] : []),
      ...(p.permanent ? ["permanent"] : [])
    ]
  },

  // ── Search ──────────────────────────────────────────────────────────────
  {
    name: "obsidian_search",
    description: "Search the vault by text, tag, or property. Query syntax: plain text, [tag:name], [property:value].",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query. Examples: 'meeting notes', '[tag:project]', '[status:active]'" },
        path: { type: "string", description: "Limit to a folder path from the vault root" },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "Maximum number of matching files" },
        total: { type: "boolean", description: "Return match count" },
        case: { type: "boolean", description: "Use case-sensitive matching" },
        format: { type: "string", enum: SEARCH_FORMATS, description: "Output format" }
      },
      required: ["query"],
      additionalProperties: false
    },
    buildArgs: (p) => [
      "search",
      `query=${p.query}`,
      ...(p.path ? [`path=${p.path}`] : []),
      ...(p.limit !== undefined ? [`limit=${p.limit}`] : []),
      ...(p.total ? ["total"] : []),
      ...(p.case ? ["case"] : []),
      ...(p.format ? [`format=${p.format}`] : [])
    ]
  },
  {
    name: "obsidian_search_context",
    description: "Search the vault and return results with surrounding lines of context.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query" },
        path: { type: "string", description: "Limit to a folder path from the vault root" },
        limit: { type: "integer", minimum: 1, maximum: 500, description: "Maximum number of matching files" },
        case: { type: "boolean", description: "Use case-sensitive matching" },
        format: { type: "string", enum: SEARCH_FORMATS, description: "Output format" }
      },
      required: ["query"],
      additionalProperties: false
    },
    buildArgs: (p) => [
      "search:context",
      `query=${p.query}`,
      ...(p.path ? [`path=${p.path}`] : []),
      ...(p.limit !== undefined ? [`limit=${p.limit}`] : []),
      ...(p.case ? ["case"] : []),
      ...(p.format ? [`format=${p.format}`] : [])
    ]
  },

  // ── Daily Notes ─────────────────────────────────────────────────────────
  {
    name: "obsidian_daily_read",
    description: "Read the content of today's daily note.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    },
    buildArgs: () => ["daily:read"]
  },
  {
    name: "obsidian_daily_path",
    description: "Get the file path for today's daily note (returns the expected path even if the note has not been created yet).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    },
    buildArgs: () => ["daily:path"]
  },
  {
    name: "obsidian_daily_append",
    description: "Append content to today's daily note.",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string", description: "Markdown content to append. Use \\n for newlines." },
        raw: { type: "boolean", description: "Keep backslashes in content as typed (do not interpret \\n or \\t)" },
        heading: { type: "string", description: "Target heading section to append under" },
        paneType: { type: "string", enum: PANE_TYPES, description: "Pane type to open in" },
        inline: { type: "boolean", description: "Omit trailing newline after appended content" },
        open: { type: "boolean", description: "Open the daily note after appending" }
      },
      required: ["content"],
      additionalProperties: false
    },
    buildArgs: (p) => [
      "daily:append",
      `content=${p.content}`,
      ...(p.raw ? ["raw"] : []),
      ...(p.heading ? [`heading=${p.heading}`] : []),
      ...(p.paneType ? [`paneType=${p.paneType}`] : []),
      ...(p.inline ? ["inline"] : []),
      ...(p.open ? ["open"] : [])
    ]
  },
  {
    name: "obsidian_daily_prepend",
    description: "Prepend content to the beginning of today's daily note.",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string", description: "Markdown content to prepend. Use \\n for newlines." },
        raw: { type: "boolean", description: "Keep backslashes in content as typed (do not interpret \\n or \\t)" },
        heading: { type: "string", description: "Target heading section to prepend under" },
        paneType: { type: "string", enum: PANE_TYPES, description: "Pane type to open in" },
        inline: { type: "boolean", description: "Omit trailing newline after prepended content" },
        open: { type: "boolean", description: "Open the daily note after prepending" }
      },
      required: ["content"],
      additionalProperties: false
    },
    buildArgs: (p) => [
      "daily:prepend",
      `content=${p.content}`,
      ...(p.raw ? ["raw"] : []),
      ...(p.heading ? [`heading=${p.heading}`] : []),
      ...(p.paneType ? [`paneType=${p.paneType}`] : []),
      ...(p.inline ? ["inline"] : []),
      ...(p.open ? ["open"] : [])
    ]
  },

  // ── Tags & Links ─────────────────────────────────────────────────────────
  {
    name: "obsidian_tags_list",
    description: "List tags in the vault or for a specific file.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "File name" },
        path: { type: "string", description: "File path" },
        counts: { type: "boolean", description: "Include the number of notes each tag appears in" },
        sort: { type: "string", enum: ["count"], description: "Sort by count" },
        total: { type: "boolean", description: "Return tag count" },
        active: { type: "boolean", description: "Show tags for the active file" },
        format: { type: "string", enum: FORMAT_BASIC, description: "Output format" }
      },
      additionalProperties: false
    },
    buildArgs: (p) => [
      "tags",
      ...(p.path ? [`path=${p.path}`] : p.file ? [`file=${p.file}`] : []),
      ...(p.total ? ["total"] : []),
      ...(p.counts ? ["counts"] : []),
      ...(p.sort ? [`sort=${p.sort}`] : []),
      ...(p.active ? ["active"] : []),
      ...(p.format ? [`format=${p.format}`] : [])
    ]
  },
  {
    name: "obsidian_links",
    description: "List all outgoing links from a note.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "Note name" },
        path: { type: "string", description: "Exact path from vault root" },
        total: { type: "boolean", description: "Return link count" }
      },
      additionalProperties: false
    },
    buildArgs: (p) => [
      "links",
      ...(p.path ? [`path=${p.path}`] : p.file ? [`file=${p.file}`] : []),
      ...(p.total ? ["total"] : [])
    ]
  },
  {
    name: "obsidian_backlinks",
    description: "List all notes that link to a given note.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "Note name" },
        path: { type: "string", description: "Exact path from vault root" },
        counts: { type: "boolean", description: "Include link counts" },
        total: { type: "boolean", description: "Return backlink count" },
        format: { type: "string", enum: FORMAT_BASIC, description: "Output format" }
      },
      additionalProperties: false
    },
    buildArgs: (p) => [
      "backlinks",
      ...(p.path ? [`path=${p.path}`] : p.file ? [`file=${p.file}`] : []),
      ...(p.counts ? ["counts"] : []),
      ...(p.total ? ["total"] : []),
      ...(p.format ? [`format=${p.format}`] : [])
    ]
  },
  {
    name: "obsidian_orphans",
    description: "List files with no incoming links.",
    inputSchema: {
      type: "object",
      properties: {
        total: { type: "boolean", description: "Return orphan count" },
        all: { type: "boolean", description: "Include non-markdown files" }
      },
      additionalProperties: false
    },
    buildArgs: (p) => ["orphans", ...(p.total ? ["total"] : []), ...(p.all ? ["all"] : [])]
  },
  {
    name: "obsidian_unresolved_links",
    description: "List all unresolved (broken) links in the vault.",
    inputSchema: {
      type: "object",
      properties: {
        total: { type: "boolean", description: "Return unresolved link count" },
        counts: { type: "boolean", description: "Include link counts" },
        verbose: { type: "boolean", description: "Include source files" },
        format: { type: "string", enum: FORMAT_BASIC, description: "Output format" }
      },
      additionalProperties: false
    },
    buildArgs: (p) => [
      "unresolved",
      ...(p.total ? ["total"] : []),
      ...(p.counts ? ["counts"] : []),
      ...(p.verbose ? ["verbose"] : []),
      ...(p.format ? [`format=${p.format}`] : [])
    ]
  },

  // ── Properties ───────────────────────────────────────────────────────────
  {
    name: "obsidian_properties",
    description: "List properties in the vault or for a specific file.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "Note name" },
        path: { type: "string", description: "Exact path from vault root" },
        name: { type: "string", description: "Get a specific property count" },
        sort: { type: "string", enum: ["count"], description: "Sort by count" },
        total: { type: "boolean", description: "Return property count" },
        counts: { type: "boolean", description: "Include occurrence counts" },
        active: { type: "boolean", description: "Show properties for the active file" },
        format: { type: "string", enum: ["yaml", "json", "tsv"], description: "Output format" }
      },
      additionalProperties: false
    },
    buildArgs: (p) => [
      "properties",
      ...(p.path ? [`path=${p.path}`] : p.file ? [`file=${p.file}`] : []),
      ...(p.name ? [`name=${p.name}`] : []),
      ...(p.total ? ["total"] : []),
      ...(p.sort ? [`sort=${p.sort}`] : []),
      ...(p.counts ? ["counts"] : []),
      ...(p.active ? ["active"] : []),
      ...(p.format ? [`format=${p.format}`] : [])
    ]
  },
  {
    name: "obsidian_property_read",
    description: "Read a frontmatter property value from a note.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Property key name" },
        file: { type: "string", description: "Note name" },
        path: { type: "string", description: "Exact path from vault root" }
      },
      required: ["name"],
      additionalProperties: false
    },
    buildArgs: (p) => [
      "property:read",
      `name=${p.name}`,
      ...(p.path ? [`path=${p.path}`] : p.file ? [`file=${p.file}`] : [])
    ]
  },
  {
    name: "obsidian_property_set",
    description: "Set a frontmatter property on a note.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Property key name" },
        value: { type: "string", description: "Property value" },
        type: { type: "string", enum: PROPERTY_TYPES, description: "Property type" },
        file: { type: "string", description: "Note name" },
        path: { type: "string", description: "Exact path from vault root" }
      },
      required: ["name", "value"],
      additionalProperties: false
    },
    buildArgs: (p) => [
      "property:set",
      `name=${p.name}`,
      `value=${p.value}`,
      ...(p.type ? [`type=${p.type}`] : []),
      ...(p.path ? [`path=${p.path}`] : p.file ? [`file=${p.file}`] : [])
    ]
  },
  {
    name: "obsidian_property_remove",
    description: "Remove a frontmatter property from a note.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Property key name to remove" },
        file: { type: "string", description: "Note name" },
        path: { type: "string", description: "Exact path from vault root" }
      },
      required: ["name"],
      additionalProperties: false
    },
    buildArgs: (p) => [
      "property:remove",
      `name=${p.name}`,
      ...(p.path ? [`path=${p.path}`] : p.file ? [`file=${p.file}`] : [])
    ]
  },

  // ── Tasks ─────────────────────────────────────────────────────────────────
  {
    name: "obsidian_tasks",
    description: "List tasks in the vault or for a specific file.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "Scope to a specific note" },
        path: { type: "string", description: "Exact path from vault root" },
        status: { type: "string", description: "Filter by status character" },
        total: { type: "boolean", description: "Return task count" },
        done: { type: "boolean", description: "Show only completed tasks" },
        todo: { type: "boolean", description: "Show only incomplete tasks" },
        verbose: { type: "boolean", description: "Group by file with line numbers" },
        active: { type: "boolean", description: "Show tasks for the active file" },
        daily: { type: "boolean", description: "Show tasks from today's daily note" },
        format: { type: "string", enum: FORMAT_BASIC, description: "Output format" }
      },
      additionalProperties: false
    },
    buildArgs: (p) => [
      "tasks",
      ...(p.path ? [`path=${p.path}`] : p.file ? [`file=${p.file}`] : []),
      ...(p.status ? [`status=${p.status}`] : []),
      ...(p.total ? ["total"] : []),
      ...(p.done ? ["done"] : []),
      ...(p.todo ? ["todo"] : []),
      ...(p.verbose ? ["verbose"] : []),
      ...(p.active ? ["active"] : []),
      ...(p.daily ? ["daily"] : []),
      ...(p.format ? [`format=${p.format}`] : [])
    ]
  },
  {
    name: "obsidian_task",
    description: "Show or update a specific task in a note or daily note.",
    inputSchema: {
      type: "object",
      properties: {
        ref: { type: "string", description: "Task reference in 'path:line' format" },
        file: { type: "string", description: "Note name" },
        path: { type: "string", description: "Exact path from vault root" },
        line: { type: "integer", minimum: 1, description: "Line number of the task" },
        toggle: { type: "boolean", description: "Toggle task status" },
        done: { type: "boolean", description: "Mark task as done" },
        todo: { type: "boolean", description: "Mark task as todo" },
        daily: { type: "boolean", description: "Target today's daily note" },
        status: { type: "string", description: "Set task status character (e.g. 'x', ' ', '/')" }
      },
      additionalProperties: false
    },
    buildArgs: (p) => [
      "task",
      ...(p.ref ? [`ref=${p.ref}`] : []),
      ...(p.path ? [`path=${p.path}`] : p.file ? [`file=${p.file}`] : []),
      ...(p.line !== undefined ? [`line=${p.line}`] : []),
      ...(p.toggle ? ["toggle"] : []),
      ...(p.done ? ["done"] : []),
      ...(p.todo ? ["todo"] : []),
      ...(p.daily ? ["daily"] : []),
      ...(p.status !== undefined ? [`status=${p.status}`] : [])
    ]
  },

  // ── Outline & Wordcount ──────────────────────────────────────────────────
  {
    name: "obsidian_outline",
    description: "Get the heading outline and block structure of a note.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "Note name" },
        path: { type: "string", description: "Exact path from vault root" },
        format: { type: "string", enum: OUTLINE_FORMATS, description: "Output format" },
        total: { type: "boolean", description: "Return heading count" }
      },
      additionalProperties: false
    },
    buildArgs: (p) => [
      "outline",
      ...(p.path ? [`path=${p.path}`] : p.file ? [`file=${p.file}`] : []),
      ...(p.format ? [`format=${p.format}`] : []),
      ...(p.total ? ["total"] : [])
    ]
  },
  {
    name: "obsidian_wordcount",
    description: "Count words in the vault or in a specific note.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string", description: "Note name (omit to count the whole vault)" },
        path: { type: "string", description: "Exact path from vault root" },
        words: { type: "boolean", description: "Return word count only" },
        characters: { type: "boolean", description: "Return character count only" }
      },
      additionalProperties: false
    },
    buildArgs: (p) => [
      "wordcount",
      ...(p.path ? [`path=${p.path}`] : p.file ? [`file=${p.file}`] : []),
      ...(p.words ? ["words"] : []),
      ...(p.characters ? ["characters"] : [])
    ]
  },

  // ── Templates ────────────────────────────────────────────────────────────
  {
    name: "obsidian_templates_list",
    description: "List all available templates in the vault.",
    inputSchema: {
      type: "object",
      properties: {
        total: { type: "boolean", description: "Return template count" }
      },
      additionalProperties: false
    },
    buildArgs: (p) => ["templates", ...(p.total ? ["total"] : [])]
  },
  {
    name: "obsidian_template_read",
    description: "Read the content of a template, optionally resolving template variables.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Template name" },
        resolve: { type: "boolean", description: "Resolve template variables" },
        title: { type: "string", description: "Title to use for variable resolution" }
      },
      required: ["name"],
      additionalProperties: false
    },
    buildArgs: (p) => [
      "template:read",
      `name=${p.name}`,
      ...(p.resolve ? ["resolve"] : []),
      ...(p.title ? [`title=${p.title}`] : [])
    ]
  },
  {
    name: "obsidian_search_and_replace",
    description: "Atomically search and replace text in one note. An exact vault-relative 'path' is required to prevent ambiguous or accidental writes.",
    inputSchema: {
      type: "object",
      properties: {
        search: { type: "string", description: "Text pattern to search for" },
        replace: { type: "string", description: "Replacement text" },
        path: { type: "string", description: "Exact non-empty path from vault root, e.g. 'Projects/MyNote.md'" },
        regex: { type: "boolean", description: "Whether to treat the search pattern as a regular expression (default: false)" },
        caseSensitive: { type: "boolean", description: "Whether search is case-sensitive (default: false)" }
      },
      required: ["search", "replace", "path"],
      additionalProperties: false
    },
    buildArgs: () => {
      throw new Error("obsidian_search_and_replace is handled internally.");
    }
  },
  {
    name: "obsidian_template_insert",
    description: "Insert a template into the active file.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Template name" }
      },
      required: ["name"],
      additionalProperties: false
    },
    buildArgs: (p) => ["template:insert", `name=${p.name}`]
  },

  // ── Vault & Recents ──────────────────────────────────────────────────────
  {
    name: "obsidian_vaults_list",
    description: "List known Obsidian vaults.",
    inputSchema: {
      type: "object",
      properties: {
        total: { type: "boolean", description: "Return vault count" },
        verbose: { type: "boolean", description: "Include vault paths" }
      },
      additionalProperties: false
    },
    buildArgs: (p) => ["vaults", ...(p.total ? ["total"] : []), ...(p.verbose ? ["verbose"] : [])]
  },
  {
    name: "obsidian_recents",
    description: "List recently accessed files in the vault.",
    inputSchema: {
      type: "object",
      properties: {
        total: { type: "boolean", description: "Return recent file count" }
      },
      additionalProperties: false
    },
    buildArgs: (p) => ["recents", ...(p.total ? ["total"] : [])]
  },
  {
    name: "obsidian_version",
    description: "Get the current Obsidian version.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false
    },
    buildArgs: () => ["version"]
  },

  // ── Escape hatch ─────────────────────────────────────────────────────────
  {
    name: "obsidian_delete_folder",
    description: "Delete a folder and all of its contents from the vault using system commands.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Vault-relative path of the folder to delete, e.g., 'Archive/OldFolder'" }
      },
      required: ["path"],
      additionalProperties: false
    },
    buildArgs: () => {
      throw new Error("obsidian_delete_folder is handled internally.");
    }
  },
  {
    name: "obsidian_cli",
    description:
      "Run any Obsidian CLI command directly. Use the specific tools above when possible. " +
      "Useful for commands not covered by other tools such as plugins, themes, sync, publish, " +
      "workspaces, bookmarks, history, and dev commands. " +
      "Example args: ['plugin:enable', 'id=dataview'] or ['sync:status'] or ['workspace:load', 'name=Writing'].",
    inputSchema: {
      type: "object",
      properties: {
        args: {
          type: "array",
          items: { type: "string" },
          description: "CLI tokens after the executable name, e.g. ['search:context', 'query=meeting', 'limit=10']"
        },
        timeoutMs: {
          type: "integer",
          minimum: 1000,
          maximum: 120000,
          description: "Execution timeout in milliseconds (default: 30000)"
        }
      },
      required: ["args"],
      additionalProperties: false
    },
    buildArgs: (p) => {
      if (!Array.isArray(p.args) || p.args.length === 0) {
        throw new Error("args must be a non-empty array of strings");
      }
      if (p.args.some((a) => typeof a !== "string")) {
        throw new Error("Every element of args must be a string");
      }
      return p.args;
    }
  }
];

// Build a lookup map for O(1) dispatch
const TOOL_MAP = new Map(TOOLS.map((t) => [t.name, t]));

// ---------------------------------------------------------------------------
// Transport helpers
// ---------------------------------------------------------------------------

function writeRawMessage(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function writeMessage(payload) {
  if (inputTransport === "raw") {
    writeRawMessage(payload);
    return;
  }

  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "utf8");
  process.stdout.write(Buffer.concat([header, body]));
}

function sendResponse(id, result) {
  writeMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const error = data === undefined ? { code, message } : { code, message, data };
  writeMessage({ jsonrpc: "2.0", id, error });
}

function parseContentLength(headerText) {
  const lines = headerText.split(/\r?\n/);
  for (const line of lines) {
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    if (key !== "content-length") continue;
    const value = Number.parseInt(line.slice(idx + 1).trim(), 10);
    if (!Number.isFinite(value) || value < 0) return null;
    return value;
  }
  return null;
}

function findHeaderBoundary(buffer) {
  const crlfBoundary = buffer.indexOf("\r\n\r\n");
  if (crlfBoundary !== -1) {
    return { index: crlfBoundary, delimiterLength: 4 };
  }

  const lfBoundary = buffer.indexOf("\n\n");
  if (lfBoundary !== -1) {
    return { index: lfBoundary, delimiterLength: 2 };
  }

  return null;
}

function extractRawJson(buffer) {
  let start = 0;
  while (start < buffer.length) {
    const byte = buffer[start];
    if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) {
      start += 1;
      continue;
    }
    break;
  }

  if (start >= buffer.length) return null;

  const firstByte = buffer[start];
  if (firstByte !== 0x7b && firstByte !== 0x5b) {
    return null;
  }

  let depth = 0;
  let inString = false;
  let isEscaped = false;

  for (let index = start; index < buffer.length; index += 1) {
    const byte = buffer[index];

    if (inString) {
      if (isEscaped) {
        isEscaped = false;
        continue;
      }

      if (byte === 0x5c) {
        isEscaped = true;
        continue;
      }

      if (byte === 0x22) {
        inString = false;
      }

      continue;
    }

    if (byte === 0x22) {
      inString = true;
      continue;
    }

    if (byte === 0x7b || byte === 0x5b) {
      depth += 1;
      continue;
    }

    if (byte === 0x7d || byte === 0x5d) {
      depth -= 1;
      if (depth === 0) {
        return {
          body: buffer.subarray(start, index + 1).toString("utf8"),
          consumedBytes: index + 1
        };
      }
    }
  }

  return null;
}

function negotiateProtocolVersion(requestedVersion) {
  if (typeof requestedVersion === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requestedVersion)) {
    return requestedVersion;
  }

  return null;
}

function maybeProcessInput() {
  while (true) {
    const boundary = findHeaderBoundary(inputBuffer);
    if (boundary) {
      const headerText = inputBuffer.subarray(0, boundary.index).toString("utf8");
      const contentLength = parseContentLength(headerText);
      if (contentLength === null) {
        // Skip past this malformed header and keep processing remaining data.
        inputBuffer = inputBuffer.subarray(boundary.index + boundary.delimiterLength);
        continue;
      }

      const bodyStart = boundary.index + boundary.delimiterLength;
      const bodyEnd = bodyStart + contentLength;
      if (inputBuffer.length < bodyEnd) return;

      const body = inputBuffer.subarray(bodyStart, bodyEnd).toString("utf8");
      inputBuffer = inputBuffer.subarray(bodyEnd);
      inputTransport ??= "framed";

      let message;
      try {
        message = JSON.parse(body);
      } catch {
        continue;
      }

      Promise.resolve(handleMessage(message)).catch((err) => {
        if (message && message.id !== undefined) {
          sendError(message.id, -32603, "Internal error", {
            message: err instanceof Error ? err.message : String(err)
          });
        }
      });

      continue;
    }

    const rawMessage = extractRawJson(inputBuffer);
    if (!rawMessage) return;

    inputBuffer = inputBuffer.subarray(rawMessage.consumedBytes);
    inputTransport ??= "raw";

    let message;
    try {
      message = JSON.parse(rawMessage.body);
    } catch {
      continue;
    }

    Promise.resolve(handleMessage(message)).catch((err) => {
      if (message && message.id !== undefined) {
        sendError(message.id, -32603, "Internal error", {
          message: err instanceof Error ? err.message : String(err)
        });
      }
    });
  }
}

// ---------------------------------------------------------------------------
// CLI execution helpers
// ---------------------------------------------------------------------------

function trimOutput(text) {
  const out = Buffer.from(text, "utf8");
  if (out.length <= MAX_OUTPUT_BYTES) return text;
  const trimmed = out.subarray(0, MAX_OUTPUT_BYTES).toString("utf8");
  return `${trimmed}\n\n[output truncated at ${MAX_OUTPUT_BYTES} bytes]`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
// ---------------------------------------------------------------------------
// Subprocess classification (R6-R, Option A).
//
// Obsidian's own Electron app binary ("Obsidian"/"Obsidian.exe") is presumed
// to be under the desktop app's supervision: it must never be signalled by
// this server, even when it stops responding, because doing so could kill
// the user's actual running Obsidian window. Every other executable —
// including the separate, legitimately native "obsidian-cli" binary that
// also happens to resolve inside the same .app bundle on macOS — is safe to
// signal like any ordinary owned child process, provided it is a real native
// binary and not a script.
//
// Both "Obsidian" and "obsidian-cli" are universal (fat) Mach-O binaries with
// identical magic bytes on macOS, so classification cannot rely on the binary
// format alone; it keys on basename first.
// ---------------------------------------------------------------------------

const APP_BACKED_BASENAMES = new Set(["obsidian", "obsidian.exe"]);
const SCRIPT_EXTENSIONS = new Set([".sh", ".cmd", ".bat", ".ps1"]);
const NATIVE_MAGICS = new Set([
  0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, // Mach-O thin 32/64-bit, both byte orders
  0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca, // Mach-O fat/universal 32/64-bit, both byte orders
  0x7f454c46                                      // ELF (Linux native binary)
]);

const resolvedPathCache = new Map(); // raw command string -> resolved realpath | null
const classificationCache = new Map(); // resolved realpath -> "app_backed" | "safe_native" | "unknown"
const unconfirmedChildren = new Set(); // child processes that never confirmed exit after cleanup

function readMagicUInt32BE(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(4);
    if (fs.readSync(fd, buf, 0, 4, 0) < 4) return null;
    return buf.readUInt32BE(0);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
    }
  }
}

function looksLikeScript(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(2);
    return fs.readSync(fd, buf, 0, 2, 0) === 2 && buf[0] === 0x23 && buf[1] === 0x21; // "#!"
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* already closed */ }
    }
  }
}

function classifyExecutable(resolvedPath) {
  const cached = classificationCache.get(resolvedPath);
  if (cached) return cached;

  let classification;
  const basename = path.basename(resolvedPath).toLowerCase();
  if (APP_BACKED_BASENAMES.has(basename)) {
    classification = "app_backed";
  } else if (SCRIPT_EXTENSIONS.has(path.extname(resolvedPath).toLowerCase()) || looksLikeScript(resolvedPath)) {
    classification = "unknown";
  } else {
    const magic = readMagicUInt32BE(resolvedPath);
    classification = magic !== null && NATIVE_MAGICS.has(magic) ? "safe_native" : "unknown";
  }

  classificationCache.set(resolvedPath, classification);
  return classification;
}

async function resolveExecutablePath(command) {
  if (resolvedPathCache.has(command)) return resolvedPathCache.get(command);

  let resolved = null;
  try {
    if (path.isAbsolute(command) || command.includes(path.sep)) {
      resolved = await fs.promises.realpath(command);
    } else {
      const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
      const extensions = process.platform === "win32"
        ? (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";")
        : [""];
      for (const dir of pathDirs) {
        for (const ext of extensions) {
          const candidate = path.join(dir, command + ext);
          try {
            await fs.promises.access(candidate, fs.constants.X_OK);
            resolved = await fs.promises.realpath(candidate);
            break;
          } catch {
            continue;
          }
        }
        if (resolved) break;
      }
    }
  } catch {
    resolved = null;
  }

  resolvedPathCache.set(command, resolved);
  return resolved;
}

// ---------------------------------------------------------------------------
// Bounded subprocess completion (Stage 2).
//
// spawnOnce never leaves a request or a semaphore slot waiting on a process
// forever: once the execution budget or cancellation fires, it drives the
// child through a bounded SIGTERM -> SIGKILL -> give-up sequence (for
// classification "safe_native"), or — for "app_backed"/"unknown" children,
// which are presumed to be under Obsidian's own supervision — it settles the
// request without ever signalling the child, fail-closed. A small cap on
// concurrently unconfirmed children prevents that fail-closed path itself
// from becoming an unbounded resource leak.
// ---------------------------------------------------------------------------

async function spawnOnce(command, args, ctx) {
  if (unconfirmedChildren.size >= MAX_UNCONFIRMED_CHILDREN) {
    const error = new Error("cleanup_degraded");
    error.cleanupDegraded = true;
    throw error;
  }

  const resolvedPath = await resolveExecutablePath(command);
  const classification = resolvedPath ? classifyExecutable(resolvedPath) : "unknown";

  return new Promise((resolve, reject) => {
    const isWindowsBatch = process.platform === "win32" && (
      command.toLowerCase().endsWith(".cmd") || command.toLowerCase().endsWith(".bat")
    );

    let child;
    try {
      child = spawn(command, args, { shell: isWindowsBatch, windowsHide: true });
    } catch (error) {
      reject(error);
      return;
    }
    ctx.child = child;
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});

    let settled = false;
    let cleanupStarted = false;
    let timedOut = false;
    let cancelled = false;
    let closeArrived = false;
    const startedAt = performance.now();

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;

    let execTimer = null;
    let termTimer = null;
    let killTimer = null;
    let drainTimer = null;
    let onAbort = null;

    function clearTimers() {
      clearTimeout(execTimer);
      clearTimeout(termTimer);
      clearTimeout(killTimer);
      clearTimeout(drainTimer);
    }

    function settle(result) {
      if (settled) return;
      settled = true;
      clearTimers();
      if (onAbort) ctx.signal.removeEventListener("abort", onAbort);
      resolve({
        command,
        args,
        code: result.code ?? -1,
        signal: result.signal ?? null,
        timedOut,
        cancelled,
        classification,
        stdout: Buffer.concat(stdoutChunks).toString("utf8"),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        stdoutTruncated,
        stderrTruncated,
        cleanup: result.cleanup,
        cleanupReason: result.cleanupReason,
        durationMs: performance.now() - startedAt
      });
    }

    child.stdout.on("data", (data) => {
      if (settled || stdoutBytes >= MAX_OUTPUT_BYTES) { stdoutTruncated = stdoutTruncated || !settled; return; }
      const room = MAX_OUTPUT_BYTES - stdoutBytes;
      const chunk = data.length > room ? data.subarray(0, room) : data;
      stdoutChunks.push(chunk);
      stdoutBytes += chunk.length;
      if (data.length > room) stdoutTruncated = true;
    });

    child.stderr.on("data", (data) => {
      if (settled || stderrBytes >= MAX_OUTPUT_BYTES) { stderrTruncated = stderrTruncated || !settled; return; }
      const room = MAX_OUTPUT_BYTES - stderrBytes;
      const chunk = data.length > room ? data.subarray(0, room) : data;
      stderrChunks.push(chunk);
      stderrBytes += chunk.length;
      if (data.length > room) stderrTruncated = true;
    });

    child.on("error", (error) => {
      if (settled) return;
      if (error && error.code === "ENOENT" && !cleanupStarted) {
        settled = true;
        clearTimers();
        if (onAbort) ctx.signal.removeEventListener("abort", onAbort);
        reject(error);
        return;
      }
      settle({ code: -1, cleanup: "confirmed", cleanupReason: "spawn_error" });
    });

    child.on("exit", (code, signal) => {
      drainTimer = setTimeout(() => {
        if (!closeArrived && !settled) {
          settle({ code, signal, cleanup: "unconfirmed", cleanupReason: "stream_open_after_exit" });
        }
      }, TIMINGS.streamDrainMs);
    });

    child.on("close", (code, signal) => {
      closeArrived = true;
      clearTimeout(drainTimer);
      settle({ code, signal, cleanup: "confirmed" });
    });

    function beginCleanup(reason) {
      if (cleanupStarted || settled) return;
      cleanupStarted = true;
      clearTimeout(execTimer);

      if (classification !== "safe_native") {
        // app_backed / unknown: never signal — fail closed and let the child
        // outlive this request. Track it so a run of stuck children degrades
        // the server explicitly rather than leaking without limit.
        unconfirmedChildren.add(child);
        child.once("exit", () => unconfirmedChildren.delete(child));
        settle({ code: null, signal: null, cleanup: "unconfirmed_unsignaled", cleanupReason: reason });
        return;
      }

      try { child.kill("SIGTERM"); } catch { /* already exited */ }
      termTimer = setTimeout(() => {
        if (settled) return;
        try { child.kill("SIGKILL"); } catch { /* already exited */ }
        killTimer = setTimeout(() => {
          if (settled) return;
          unconfirmedChildren.add(child);
          child.once("exit", () => unconfirmedChildren.delete(child));
          settle({ code: null, signal: null, cleanup: "unconfirmed", cleanupReason: reason });
        }, TIMINGS.killWaitMs);
      }, TIMINGS.termGraceMs);
    }

    const execBudgetMs = ctx.execBudgetMs || BUDGETS.defaultExecBudgetMs;
    execTimer = setTimeout(() => {
      timedOut = true;
      beginCleanup("timeout");
    }, execBudgetMs);

    if (ctx.signal) {
      onAbort = () => {
        cancelled = true;
        beginCleanup(ctx.signal.reason || "cancelled");
      };
      if (ctx.signal.aborted) onAbort();
      else ctx.signal.addEventListener("abort", onAbort, { once: true });
    }
  });
}

function getCliCandidates() {
  const candidates = [];

  // Optional explicit override for environments where PATH lookup differs.
  if (CLI_COMMAND_OVERRIDE) {
    candidates.push(CLI_COMMAND_OVERRIDE);
  }

  // Keep existing defaults, but broaden Windows fallbacks for common install shims.
  if (process.platform === "win32") {
    // Prefer explicit CLI shims first. "Obsidian.com" can resolve to the app launcher,
    // which may return success without CLI-style output for commands like "files".
    candidates.push("obsidian", "obsidian.cmd", "obsidian.exe", "obsidian.com", "Obsidian.com");
  } else {
    candidates.push(
      "obsidian",          // Primary (PATH)
      "obsidian-cli",      // Community tool (PATH)
      path.join(process.env.HOME || "", ".local", "bin", "obsidian"),
      "/usr/local/bin/obsidian",
      "/usr/local/bin/obsidian-cli",
      "/opt/homebrew/bin/obsidian",
      "/opt/homebrew/bin/obsidian-cli",
      "/Applications/Obsidian.app/Contents/MacOS/Obsidian" // Official binary fallback
    );
  }

  return [...new Set(candidates)];
}

async function runObsidianCliRaw(args, ctx) {
  const candidates = resolvedCliCommand
    ? [resolvedCliCommand]
    : getCliCandidates();

  for (const command of candidates) {
    try {
      const result = await spawnOnce(command, args, ctx);
      resolvedCliCommand = command;
      return result;
    } catch (error) {
      if (error && error.code === "ENOENT") {
        if (resolvedCliCommand === command) {
          resolvedCliCommand = null;
        }
        continue;
      }
      throw error;
    }
  }

  throw new Error(
    `Obsidian CLI executable not found. Tried: ${getCliCandidates().join(", ")}. ` +
    `Enable CLI in Obsidian Settings > General, then restart your terminal${CLI_COMMAND_OVERRIDE ? ` or update OBSIDIAN_CLI_COMMAND (currently: ${CLI_COMMAND_OVERRIDE})` : ""}.`
  );
}

// ---------------------------------------------------------------------------
// Coordinated, vault-specific readiness (Stage 4).
//
// All callers share a single in-flight probe instead of racing independent
// probe loops. The probe runs against its own budget/AbortController so that
// one waiter cancelling or hitting its own deadline can never break readiness
// for other, still-live waiters — each waiter only races its own ctx against
// the shared probe promise. `vault info=path` is used (rather than the
// unscoped `version` command) because it is non-mutating and, unlike
// `version`, verifies the specific pinned vault is actually responsive.
// ---------------------------------------------------------------------------

const readiness = {
  state: "unknown", // "unknown" | "probing" | "ready" | "failed"
  probePromise: null,
  readyAt: 0,
  vaultPath: null,
  failures: 0,
  nextProbeAt: 0
};

function resetObsidianReady() {
  readiness.state = "unknown";
  readiness.readyAt = 0;
  readiness.vaultPath = null;
}

function isReadinessCacheValid() {
  return readiness.state === "ready" && (performance.now() - readiness.readyAt) < TIMINGS.readyTtlMs;
}

function raceAgainstDeadline(promise, ctx) {
  return new Promise((resolve, reject) => {
    let done = false;

    const onAbort = () => {
      if (done) return;
      done = true;
      cleanup();
      reject(new RequestAbortedError(ctx.signal.reason || "cancelled"));
    };

    const remainingMs = remaining(ctx);
    const timer = Number.isFinite(remainingMs)
      ? setTimeout(() => {
          if (done) return;
          done = true;
          cleanup();
          reject(new RequestAbortedError(ctx.phase === "queued" ? "queue_timeout" : "deadline"));
        }, Math.max(0, remainingMs))
      : null;

    function cleanup() {
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onAbort);
    }

    ctx.signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { if (!done) { done = true; cleanup(); resolve(value); } },
      (error) => { if (!done) { done = true; cleanup(); reject(error); } }
    );
  });
}

async function probeReadinessOnce(probeCtx) {
  const args = applyFixedVaultArgs(["vault", "info=path"]);
  const result = await runObsidianCliRaw(args, probeCtx);
  if (result.timedOut || result.code !== 0) return { ok: false, result };

  const stdoutPath = result.stdout.trim();
  if (!stdoutPath) return { ok: false, result };

  if (FIXED_VAULT_PATH) {
    const matches = path.isAbsolute(FIXED_VAULT_PATH)
      ? path.resolve(stdoutPath) === path.resolve(FIXED_VAULT_PATH)
      : path.basename(stdoutPath) === FIXED_VAULT_PATH;
    if (!matches) return { ok: false, result };
  }

  return { ok: true, vaultPath: stdoutPath };
}

function startReadinessProbe() {
  // The probe has its own controller/budget so a waiter's cancellation or
  // deadline can never abort it out from under other, still-live waiters.
  const probeController = new AbortController();
  const probeCtx = {
    execBudgetMs: 10000,
    signal: probeController.signal,
    phase: "executing",
    deadline: performance.now() + BUDGETS.readyBudgetMs
  };

  readiness.state = "probing";

  return (async () => {
    const probeDeadline = probeCtx.deadline;
    while (true) {
      if (performance.now() >= probeDeadline) {
        throw new Error(`Obsidian did not become ready within ${BUDGETS.readyBudgetMs}ms.`);
      }
      if (performance.now() < readiness.nextProbeAt) {
        await sleep(Math.min(readiness.nextProbeAt - performance.now(), probeDeadline - performance.now()));
        continue;
      }

      const outcome = await probeReadinessOnce(probeCtx);
      if (outcome.ok) {
        readiness.state = "ready";
        readiness.readyAt = performance.now();
        readiness.vaultPath = outcome.vaultPath;
        readiness.failures = 0;
        return;
      }

      readiness.failures += 1;
      readiness.nextProbeAt = performance.now() + Math.min(1000 * (2 ** readiness.failures), TIMINGS.readyBackoffMaxMs);
    }
  })()
    .catch((error) => {
      readiness.state = "failed";
      throw error;
    })
    .finally(() => {
      readiness.probePromise = null;
    });
}

async function ensureObsidianReady(ctx) {
  if (isReadinessCacheValid()) return;

  if (!readiness.probePromise) {
    readiness.probePromise = startReadinessProbe();
  }

  await raceAgainstDeadline(readiness.probePromise, ctx);
}

async function getAbsoluteVaultPath(ctx) {
  if (FIXED_VAULT_PATH && path.isAbsolute(FIXED_VAULT_PATH)) {
    return FIXED_VAULT_PATH;
  }
  await ensureObsidianReady(ctx);
  if (readiness.vaultPath) return readiness.vaultPath;
  throw new Error("Vault path is empty or could not be determined.");
}

const stdioSession = {
  sessionKey: "stdio",
  sendResponse(id, result) {
    sendResponse(id, result);
  },
  sendError(id, code, message, data) {
    sendError(id, code, message, data);
  },
  sendNotification(params) {
    writeMessage({ jsonrpc: "2.0", method: "notifications/progress", params });
  }
};

async function handleDeleteFolder(id, p, session, ctx) {
  if (typeof p.path !== "string" || p.path.trim() === "") {
    session.sendError(id, -32602, "Missing required parameter: path");
    return;
  }

  if (path.isAbsolute(p.path)) {
    session.sendError(id, -32602, "Target path must be relative to the vault root.");
    return;
  }

  try {
    const vaultPath = await getAbsoluteVaultPath(ctx);
    const canonicalVaultPath = await fs.promises.realpath(vaultPath);
    const requestedPath = path.resolve(canonicalVaultPath, p.path);

    if (!isPathInside(canonicalVaultPath, requestedPath)) {
      throw new Error("Target folder must be inside the Obsidian vault and cannot be the vault root itself.");
    }

    let stats;
    try {
      stats = await fs.promises.lstat(requestedPath);
    } catch (err) {
      if (err.code === "ENOENT") {
        throw new Error(`Folder does not exist: ${p.path}`);
      }
      throw err;
    }

    if (stats.isSymbolicLink()) {
      throw new Error("Target folder must not be a symbolic link.");
    }

    if (!stats.isDirectory()) {
      throw new Error(`Target path is not a directory: ${p.path}`);
    }

    await fs.promises.rm(requestedPath, { recursive: true, force: true });

    session.sendResponse(id, {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            success: true,
            message: `Successfully deleted folder '${p.path}' and all of its contents.`
          }, null, 2)
        }
      ],
      isError: false
    });
  } catch (error) {
    session.sendResponse(id, {
      content: [
        {
          type: "text",
          text: `Failed to delete folder: ${error instanceof Error ? error.message : String(error)}`
        }
      ],
      isError: true
    });
  }
}

function isPathInside(parentPath, childPath) {
  const relative = path.relative(parentPath, childPath);
  return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative);
}

function contentHash(content) {
  return crypto.createHash("sha256").update(content).digest("hex");
}

function buildPatchedContent(content, p) {
  if (typeof p.search !== "string" || typeof p.replace !== "string") {
    throw new Error("search and replace must both be strings");
  }
  if (p.search.length === 0) {
    throw new Error("search must not be empty");
  }

  if (!p.regex) {
    if (p.caseSensitive) {
      let matchCount = 0;
      let cursor = 0;
      while ((cursor = content.indexOf(p.search, cursor)) !== -1) {
        matchCount += 1;
        cursor += p.search.length;
      }
      return { matchCount, output: content.split(p.search).join(p.replace) };
    }

    const escapedSearch = p.search.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(escapedSearch, "gi");
    const matchCount = Array.from(content.matchAll(pattern)).length;
    return { matchCount, output: content.replace(new RegExp(escapedSearch, "gi"), () => p.replace) };
  }

  // Multiline anchors preserve ripgrep's line-oriented ^ and $ behavior while
  // still allowing an explicit \n in a pattern to span lines.
  const flags = `gm${p.caseSensitive ? "" : "i"}`;
  const pattern = new RegExp(p.search, flags);
  const matchCount = Array.from(content.matchAll(pattern)).length;
  // Re-create because matchAll advances the RegExp's lastIndex.
  return { matchCount, output: content.replace(new RegExp(p.search, flags), p.replace) };
}

async function acquireNotePatchLock(lockKey) {
  const previous = notePatchLocks.get(lockKey) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => { release = resolve; });
  const chain = previous.then(() => current);
  notePatchLocks.set(lockKey, chain);
  await previous;

  return () => {
    release();
    if (notePatchLocks.get(lockKey) === chain) notePatchLocks.delete(lockKey);
  };
}

async function resolvePatchTarget(vaultPath, relativePath) {
  if (typeof relativePath !== "string" || relativePath.trim() === "") {
    throw new Error("A non-empty vault-relative path is required for note patching.");
  }
  if (path.isAbsolute(relativePath)) {
    throw new Error("Patch path must be relative to the vault root.");
  }

  const canonicalVaultPath = await fs.promises.realpath(vaultPath);
  const requestedPath = path.resolve(canonicalVaultPath, relativePath);
  if (!isPathInside(canonicalVaultPath, requestedPath)) {
    throw new Error("Patch path must remain inside the Obsidian vault.");
  }

  const stats = await fs.promises.lstat(requestedPath);
  if (stats.isSymbolicLink()) throw new Error("Patch target must not be a symbolic link.");
  if (!stats.isFile()) throw new Error("Patch target must be an existing regular file.");

  const canonicalFilePath = await fs.promises.realpath(requestedPath);
  if (!isPathInside(canonicalVaultPath, canonicalFilePath)) {
    throw new Error("Patch target resolves outside the Obsidian vault.");
  }

  return {
    absolutePath: canonicalFilePath,
    relativePath: path.relative(canonicalVaultPath, canonicalFilePath),
    mode: stats.mode & 0o777
  };
}

async function writeFileAtomically(filePath, content, mode) {
  const tempPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.mcp-patch-${process.pid}-${crypto.randomUUID()}`
  );

  try {
    await fs.promises.writeFile(tempPath, content, { encoding: "utf8", mode, flag: "wx" });
    await fs.promises.rename(tempPath, filePath);
  } catch (error) {
    await fs.promises.unlink(tempPath).catch(() => {});
    throw error;
  }
}

function sendPatchResponse(id, session, result, isError) {
  session.sendResponse(id, {
    content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
    isError
  });
}

async function handleSearchAndReplace(id, p, session, ctx) {
  if (typeof p.search !== "string" || typeof p.replace !== "string") {
    session.sendError(id, -32602, "search and replace must both be strings");
    return;
  }
  if (p.file !== undefined && p.path !== undefined) {
    session.sendError(id, -32602, "Provide only path; file-based patching is ambiguous.");
    return;
  }
  if (p.file !== undefined) {
    session.sendError(id, -32602, "file is not supported for note patching; provide an exact vault-relative path.");
    return;
  }
  if (typeof p.path !== "string" || p.path.trim() === "") {
    session.sendError(id, -32602, "A non-empty vault-relative path is required for note patching.");
    return;
  }

  let releaseNoteLock;
  try {
    const vaultPath = await getAbsoluteVaultPath(ctx);
    const target = await resolvePatchTarget(vaultPath, p.path);
    releaseNoteLock = await acquireNotePatchLock(target.absolutePath);

    const original = await fs.promises.readFile(target.absolutePath);
    if (original.includes(0)) {
      throw new Error("Patch target appears to be binary; refusing to modify it.");
    }
    const originalHash = contentHash(original);
    const { matchCount, output } = buildPatchedContent(original.toString("utf8"), p);
    if (matchCount === 0) {
      sendPatchResponse(id, session, {
        success: false,
        status: "not_found",
        path: target.relativePath,
        matchCount: 0,
        message: "No matching occurrences were found; no changes were made."
      }, true);
      return;
    }
    if (output === original.toString("utf8")) {
      sendPatchResponse(id, session, {
        success: false,
        status: "no_change",
        path: target.relativePath,
        matchCount,
        message: "Matches were found, but the replacement produces no content change."
      }, true);
      return;
    }

    const current = await fs.promises.readFile(target.absolutePath);
    if (contentHash(current) !== originalHash) {
      sendPatchResponse(id, session, {
        success: false,
        status: "conflict",
        path: target.relativePath,
        message: "The note changed while the patch was being prepared; no changes were written."
      }, true);
      return;
    }

    await writeFileAtomically(target.absolutePath, output, target.mode);
    const committed = await fs.promises.readFile(target.absolutePath, "utf8");
    if (committed !== output) {
      throw new Error("Post-write verification failed; the note does not contain the expected content.");
    }

    sendPatchResponse(id, session, {
      success: true,
      status: "applied",
      path: target.relativePath,
      matchCount,
      message: `Applied ${matchCount} replacement${matchCount === 1 ? "" : "s"}.`
    }, false);
  } catch (error) {
    sendPatchResponse(id, session, {
      success: false,
      status: "failed",
      message: `Failed to perform search and replace: ${error instanceof Error ? error.message : String(error)}`
    }, true);
  } finally {
    if (releaseNoteLock) releaseNoteLock();
  }
}

function stripVaultArgs(args) {
  const cleaned = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === "--vault") {
      index += 1;
      continue;
    }
    if (token.startsWith("--vault=") || token.startsWith("vault=")) {
      continue;
    }
    cleaned.push(token);
  }
  return cleaned;
}

function applyFixedVaultArgs(args) {
  if (!FIXED_VAULT_PATH) return args;
  return [`vault=${FIXED_VAULT_PATH}`, ...stripVaultArgs(args)];
}

// ---------------------------------------------------------------------------
// Tool dispatch
// ---------------------------------------------------------------------------

const CONNECTION_FAILURE_PATTERN = /not running|unable to connect|unable to find obsidian|econnrefused|no vault|failed to connect/i;

async function handleToolCall(id, params, session) {
  if (!params || typeof params !== "object") {
    session.sendError(id, -32602, "Invalid params");
    return;
  }

  const tool = TOOL_MAP.get(params.name);
  if (!tool) {
    session.sendError(id, -32602, `Unknown tool: ${params.name}`);
    return;
  }

  const p = params.arguments ?? {};

  // Allow per-call timeout override only on the generic escape-hatch tool
  const execBudgetMs = (params.name === "obsidian_cli" && Number.isInteger(p.timeoutMs))
    ? Math.max(1000, Math.min(p.timeoutMs, 120000))
    : BUDGETS.defaultExecBudgetMs;

  const sessionKey = session.sessionKey || "stdio";
  const ctx = createRequestContext({ sessionKey, id, toolName: params.name, execBudgetMs });
  activeRequests.set(ctx.key, ctx);
  logEvent("request_accepted", { reqKey: ctx.key, tool: params.name, sessionKey, queued: callQueue.length, active: activeCalls });

  const progressToken = params?._meta?.progressToken;
  let heartbeat = null;
  if (progressToken !== undefined && typeof session.sendNotification === "function") {
    const sendProgress = () => {
      try {
        session.sendNotification({ progressToken, progress: ctx.lastProgress });
        ctx.lastProgress += 1;
      } catch { /* best-effort; a broken transport shouldn't abort the request */ }
    };
    // Fire one immediately (satisfies short-lived requests, which would
    // otherwise never see a notification before the interval's first tick)
    // in addition to periodic pings so a client resetting its timeout on
    // progress never times out a long-but-alive call.
    sendProgress();
    heartbeat = setInterval(sendProgress, TIMINGS.heartbeatIntervalMs);
  }

  try {
    await acquireSemaphore(ctx);
    logEvent("queue_exit", { reqKey: ctx.key, queueWaitMs: Math.round(ctx.admittedAt - ctx.acceptedAt), active: activeCalls });

    if (params.name === "obsidian_delete_folder") {
      await handleDeleteFolder(id, p, session, ctx);
      return;
    }
    if (params.name === "obsidian_search_and_replace") {
      await handleSearchAndReplace(id, p, session, ctx);
      return;
    }

    let cliArgs;
    try {
      cliArgs = applyFixedVaultArgs(tool.buildArgs(p));
    } catch (err) {
      session.sendError(id, -32602, err instanceof Error ? err.message : String(err));
      return;
    }

    await ensureObsidianReady(ctx);
    setPhase(ctx, "executing");
    logEvent("spawn", { reqKey: ctx.key, tool: params.name });
    const result = await runObsidianCliRaw(cliArgs, ctx);

    if (result.cancelled) {
      // Cancellation fired during execution: spawnOnce settles normally
      // (rather than throwing) so cleanup bookkeeping runs, but per the MCP
      // cancellation contract this request must still receive no reply.
      logEvent("request_aborted", { reqKey: ctx.key, reason: "cancelled", totalMs: Math.round(performance.now() - ctx.acceptedAt) });
      return;
    }

    const isError = result.timedOut || result.code !== 0;

    if (result.timedOut || CONNECTION_FAILURE_PATTERN.test(result.stderr)) {
      resetObsidianReady();
    }

    session.sendResponse(id, {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              exitCode: result.code,
              timedOut: result.timedOut,
              cleanup: result.cleanup,
              stdout: trimOutput(result.stdout),
              stderr: result.stderr.trim() || undefined,
              stdoutTruncated: result.stdoutTruncated || undefined,
              stderrTruncated: result.stderrTruncated || undefined
            },
            null,
            2
          )
        }
      ],
      isError
    });
    logEvent("request_done", { reqKey: ctx.key, status: isError ? "error" : "ok", classification: result.classification, cleanup: result.cleanup, execMs: Math.round(result.durationMs), totalMs: Math.round(performance.now() - ctx.acceptedAt) });
  } catch (error) {
    if (error instanceof RequestAbortedError) {
      logEvent("request_aborted", { reqKey: ctx.key, reason: error.reason, totalMs: Math.round(performance.now() - ctx.acceptedAt) });
      // Per the MCP cancellation contract, a request that was explicitly
      // cancelled must not receive a reply at all. Queue/deadline expiry are
      // not client-initiated cancellation, so those still get an error response.
      if (error.reason !== "cancelled") {
        session.sendResponse(id, {
          content: [{ type: "text", text: `Request ${error.reason}.` }],
          isError: true
        });
      }
      return;
    }
    if (error && error.cleanupDegraded) {
      logEvent("cleanup_degraded", { reqKey: ctx.key });
      session.sendResponse(id, {
        content: [{ type: "text", text: "Server is temporarily degraded due to unresolved subprocess cleanup; try again shortly." }],
        isError: true
      });
      return;
    }
    resetObsidianReady();
    session.sendResponse(id, {
      content: [
        {
          type: "text",
          text: `Failed to run Obsidian CLI: ${error instanceof Error ? error.message : String(error)}`
        }
      ],
      isError: true
    });
  } finally {
    if (heartbeat) clearInterval(heartbeat);
    releaseSemaphore(ctx);
    activeRequests.delete(ctx.key);
  }
}

// ---------------------------------------------------------------------------
// Message routing
// ---------------------------------------------------------------------------

async function handleMessage(message, session = stdioSession) {
  if (!message || typeof message !== "object") return;

  const { id, method, params } = message;
  if (!method || typeof method !== "string") {
    if (id !== undefined) session.sendError(id, -32600, "Invalid Request");
    return;
  }

  if (method === "notifications/initialized") {
    return;
  }

  if (method === "notifications/cancelled") {
    // Always abort with the fixed internal reason "cancelled" — never the
    // client-supplied `params.reason` free text. That text flows into
    // RequestAbortedError.reason, which handleToolCall uses to decide
    // whether to suppress the reply; passing client text through would
    // break the MCP no-reply-on-cancel contract for any client that fills
    // in a human-readable reason (e.g. "User requested cancellation").
    const sessionKey = session.sessionKey || "stdio";
    const targetKey = `${sessionKey}:${JSON.stringify(params?.requestId)}`;
    const target = activeRequests.get(targetKey);
    if (target) target.controller.abort("cancelled");
    return;
  }

  if (method === "ping") {
    if (id !== undefined) session.sendResponse(id, {});
    return;
  }

  if (method === "initialize") {
    if (id === undefined) return;
    const protocolVersion = negotiateProtocolVersion(params?.protocolVersion);
    if (!protocolVersion) {
      session.sendError(id, -32602, "Unsupported protocol version", {
        requested: params?.protocolVersion,
        supported: SUPPORTED_PROTOCOL_VERSIONS
      });
      return;
    }

    session.sendResponse(id, {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION }
    });
    return;
  }

  if (method === "tools/list") {
    if (id === undefined) return;
    session.sendResponse(id, {
      tools: TOOLS.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
    });
    return;
  }

  if (method === "tools/call") {
    if (id === undefined) return;
    await handleToolCall(id, params, session);
    return;
  }

  if (id !== undefined) {
    session.sendError(id, -32601, `Method not found: ${method}`);
  }
}

const http = require("http");

const activeSessions = new Map();

function startHttpServer(port, host = process.env.HOST || "127.0.0.1") {
  const server = http.createServer(async (req, res) => {
    // Enable CORS
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS, HEAD");
    res.setHeader("Access-Control-Allow-Headers", "*");
    res.setHeader("Access-Control-Expose-Headers", "*");

    if (req.method === "OPTIONS" || req.method === "HEAD") {
      res.writeHead(200);
      res.end();
      return;
    }

    const parsedUrl = new URL(req.url, `http://${req.headers.host || "localhost"}`);
    const pathname = parsedUrl.pathname.replace(/\/+$/, "") || "/";
    const acceptsSse = req.headers.accept && req.headers.accept.includes("text/event-stream");

    // --- Health Check / Info Probe for bare GET requests ---
    if (pathname === "/" && req.method === "GET" && !acceptsSse) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        status: "ok",
        server: SERVER_NAME,
        version: SERVER_VERSION,
        endpoints: {
          sse: "/sse",
          messages: "/messages",
          mcp: "/mcp"
        }
      }, null, 2));
      return;
    }

    // --- Universal SSE Transport (/, /sse, /mcp) ---
    if ((pathname === "/sse" || pathname === "/mcp" || (pathname === "/" && acceptsSse)) && req.method === "GET") {
      const sessionId = req.headers["mcp-session-id"] || crypto.randomUUID();

      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "Connection": "keep-alive"
      });

      const pingInterval = setInterval(() => {
        res.write(":\n\n");
      }, 15000);

      const session = {
        res,
        sessionId,
        sessionKey: sessionId,
        sendResponse(id, result) {
          res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`);
        },
        sendError(id, code, message, data) {
          const errPayload = { code, message };
          if (data !== undefined) errPayload.data = data;
          res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, error: errPayload })}\n\n`);
        },
        sendNotification(params) {
          res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params })}\n\n`);
        }
      };

      activeSessions.set(sessionId, session);
      // Advertise message endpoint for SSE clients
      res.write(`event: endpoint\ndata: /messages?sessionId=${sessionId}\n\n`);

      req.on("close", () => {
        clearInterval(pingInterval);
        activeSessions.delete(sessionId);
      });
      return;
    }

    // Helper to read limited request body to protect against unbounded memory allocation
    function readBodyWithLimit(maxBytes) {
      return new Promise((resolve, reject) => {
        let body = "";
        let bytesReceived = 0;
        let tooLarge = false;

        req.on("data", (chunk) => {
          if (tooLarge) return;
          bytesReceived += chunk.length;
          if (bytesReceived > maxBytes) {
            tooLarge = true;
            res.writeHead(413, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Payload Too Large" } }));
            req.destroy();
            reject(new Error("Payload Too Large"));
            return;
          }
          body += chunk;
        });

        req.on("end", () => {
          if (!tooLarge) resolve(body);
        });

        req.on("error", (err) => {
          reject(err);
        });
      });
    }

    if ((pathname === "/messages" || pathname === "/sse") && req.method === "POST") {
      const sessionId = parsedUrl.searchParams.get("sessionId") || req.headers["mcp-session-id"];
      const session = activeSessions.get(sessionId);

      let body;
      try {
        body = await readBodyWithLimit(MAX_HTTP_BODY_BYTES);
      } catch {
        return;
      }

      if (!session) {
        // If not in active sessions, try direct sync response
        let message;
        try {
          message = JSON.parse(body);
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
          return;
        }

        let responded = false;
        const syncSession = {
          sessionKey: crypto.randomUUID(),
          sendResponse(id, result) {
            if (responded) return;
            responded = true;
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
          },
          sendError(id, code, message, data) {
            if (responded) return;
            responded = true;
            const errPayload = { code, message };
            if (data !== undefined) errPayload.data = data;
            res.writeHead(200, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", id, error: errPayload }));
          },
          sendNotification() {
            // A single synchronous JSON response body cannot also carry a
            // mid-request progress notification; this transport path is
            // stateless per request, so notifications are dropped.
          }
        };

        try {
          await handleMessage(message, syncSession);
        } catch (err) {
          if (!responded && message && message.id !== undefined) {
            syncSession.sendError(message.id, -32603, "Internal error", {
              message: err instanceof Error ? err.message : String(err)
            });
          }
        }
        return;
      }

      let message;
      try {
        message = JSON.parse(body);
      } catch (err) {
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("Invalid JSON");
        return;
      }

      res.writeHead(202, { "Content-Type": "text/plain" });
      res.end("Accepted");

      try {
        await handleMessage(message, session);
      } catch (err) {
        if (message && message.id !== undefined) {
          session.sendError(message.id, -32603, "Internal error", {
            message: err instanceof Error ? err.message : String(err)
          });
        }
      }
      return;
    }

    // --- Streamable HTTP Sync Transport (/mcp or /) ---
    if ((pathname === "/mcp" || pathname === "/") && req.method === "POST") {
      let body;
      try {
        body = await readBodyWithLimit(MAX_HTTP_BODY_BYTES);
      } catch {
        return;
      }

      let message;
      try {
        message = JSON.parse(body);
      } catch (err) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }));
        return;
      }

      let responded = false;
      const syncSession = {
        sessionKey: crypto.randomUUID(),
        sendResponse(id, result) {
          if (responded) return;
          responded = true;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
        },
        sendError(id, code, message, data) {
          if (responded) return;
          responded = true;
          const errPayload = { code, message };
          if (data !== undefined) errPayload.data = data;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", id, error: errPayload }));
        },
        sendNotification() {
          // Stateless per-request transport: no channel for mid-request notifications.
        }
      };

      try {
        await handleMessage(message, syncSession);
      } catch (err) {
        if (!responded && message && message.id !== undefined) {
          syncSession.sendError(message.id, -32603, "Internal error", {
            message: err instanceof Error ? err.message : String(err)
          });
        }
      }
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
  });

  server.listen(port, host, () => {
    console.error(`obsidian-cli-mcp server running on http://${host}:${port}`);
  });
}

// ---------------------------------------------------------------------------
// Stdin wiring & entrypoint
// ---------------------------------------------------------------------------

if (require.main === module) {
  const args = process.argv.slice(2);

  if (args.includes("--version") || args.includes("-v")) {
    console.log(`${SERVER_NAME} ${SERVER_VERSION}`);
    process.exit(0);
  }

  if (args.includes("--help") || args.includes("-h")) {
    console.log(`Usage: npx -y @swiftus/obsidian-cli-mcp [options]

Model Context Protocol (MCP) server wrapping the official Obsidian CLI.
Runs in stdio mode by default when no port is specified.

Options:
  -p, --port <port>  Start HTTP/SSE server on the specified port
  -v, --version      Print version and exit
  -h, --help         Print this help message and exit

Environment variables:
  OBSIDIAN_VAULT_PATH   Absolute path or name of the Obsidian vault to pin
  OBSIDIAN_CLI_COMMAND  Custom path or executable name for the Obsidian CLI
  PORT                  Port number for HTTP/SSE mode
  HOST                  Bind address for HTTP/SSE mode (default: 127.0.0.1)`);
    process.exit(0);
  }

  const portIndex = args.indexOf("--port") !== -1 ? args.indexOf("--port") : args.indexOf("-p");
  let port = process.env.PORT;

  if (portIndex !== -1 && args[portIndex + 1]) {
    port = args[portIndex + 1];
  }

  let shuttingDown = false;
  async function shutdownGracefully() {
    if (shuttingDown) return;
    shuttingDown = true;
    const pending = [...activeRequests.values()].map((ctx) => {
      ctx.controller.abort("shutdown");
      const child = ctx.child;
      if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
      return new Promise((resolve) => {
        child.once("exit", resolve);
        setTimeout(resolve, TIMINGS.shutdownGraceMs);
      });
    });
    await Promise.all(pending);
    process.exit(0);
  }

  if (port) {
    startHttpServer(parseInt(port, 10));
  } else {
    process.stdin.on("data", (chunk) => {
      inputBuffer = Buffer.concat([inputBuffer, chunk]);
      maybeProcessInput();
    });

    process.stdin.on("end", () => {
      shutdownGracefully();
    });
  }

  process.on("SIGINT", shutdownGracefully);
  process.on("SIGTERM", shutdownGracefully);
}

module.exports = {
  acquireNotePatchLock,
  acquireSemaphore,
  buildPatchedContent,
  classifyExecutable,
  CONNECTION_FAILURE_PATTERN,
  createRequestContext,
  ensureObsidianReady,
  getAbsoluteVaultPath,
  getCliCandidates,
  handleDeleteFolder,
  handleMessage,
  handleSearchAndReplace,
  handleToolCall,
  isPathInside,
  releaseSemaphore,
  resetObsidianReady,
  resolveExecutablePath,
  resolvePatchTarget,
  RequestAbortedError,
  spawnOnce,
  TOOL_MAP,
  writeFileAtomically,
  __configureForTests,
  __getQueueStateForTests
};
