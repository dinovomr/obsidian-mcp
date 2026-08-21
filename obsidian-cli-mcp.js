#!/usr/bin/env node
require("dotenv").config({ quiet: true });
const path = require("path");
const fs = require("fs");
const { spawn } = require("child_process");

const SERVER_NAME = "obsidian-cli-mcp";
const SERVER_VERSION = "0.3.0";
const SUPPORTED_PROTOCOL_VERSIONS = ["2024-11-05","2024-10-07","2025-11-25","2025-06-18","2025-03-26"];
const MAX_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_READY_TIMEOUT_MS = 45000;
const READY_POLL_INTERVAL_MS = 1500;
const MAX_CONCURRENT_CALLS = 4;
const DEFAULT_VAULT_PATH = "";
const FIXED_VAULT_PATH = (process.env.OBSIDIAN_VAULT_PATH || process.env.OBSIDIAN_VAULT || DEFAULT_VAULT_PATH).trim();
const CLI_COMMAND_OVERRIDE = (process.env.OBSIDIAN_CLI_COMMAND || "").trim();

let inputBuffer = Buffer.alloc(0);
let resolvedCliCommand = null;
let resolvedRgCommand = null;
let inputTransport = null;
let activeCalls = 0;
const callQueue = [];

function acquireSemaphore() {
  return new Promise((resolve) => {
    if (activeCalls < MAX_CONCURRENT_CALLS) {
      activeCalls += 1;
      resolve();
    } else {
      callQueue.push(resolve);
    }
  });
}

function releaseSemaphore() {
  const next = callQueue.shift();
  if (next) {
    next();
  } else {
    activeCalls -= 1;
  }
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
    name: "obsidian_search_and_replace",
    description: "Search and replace text in a note using ripgrep. Targets the active note if neither 'file' nor 'path' is specified.",
    inputSchema: {
      type: "object",
      properties: {
        search: { type: "string", description: "Text pattern to search for" },
        replace: { type: "string", description: "Replacement text" },
        file: { type: "string", description: "Note name (wikilink resolution)" },
        path: { type: "string", description: "Exact path from vault root, e.g. 'Projects/MyNote.md'" },
        regex: { type: "boolean", description: "Whether to treat the search pattern as a regular expression (default: false)" },
        caseSensitive: { type: "boolean", description: "Whether search is case-sensitive (default: false)" }
      },
      required: ["search", "replace"],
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
          description: "CLI tokens after the executable name, e.g. ['search:context', 'query=meeting', 'context=3']"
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

function spawnOnce(command, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      // Windows command shims are often .cmd/.bat wrappers and need a shell.
      shell: process.platform === "win32",
      windowsHide: true
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeoutMs);

    child.stdout.on("data", (data) => {
      stdout += data.toString("utf8");
    });

    child.stderr.on("data", (data) => {
      stderr += data.toString("utf8");
    });

    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });

    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({
        command,
        args,
        code: code ?? -1,
        signal,
        timedOut,
        stdout,
        stderr
      });
    });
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
      "/usr/local/bin/obsidian",
      "/usr/local/bin/obsidian-cli",
      "/opt/homebrew/bin/obsidian",
      "/opt/homebrew/bin/obsidian-cli",
      "/Applications/Obsidian.app/Contents/MacOS/Obsidian" // Official binary fallback
    );
  }

  return [...new Set(candidates)];
}

async function runObsidianCliRaw(args, timeoutMs) {
  const candidates = resolvedCliCommand
    ? [resolvedCliCommand]
    : getCliCandidates();

  for (const command of candidates) {
    try {
      const result = await spawnOnce(command, args, timeoutMs);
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

async function ensureObsidianReady(readyTimeoutMs) {
  const startedAt = Date.now();
  let lastProbe = null;

  while (Date.now() - startedAt < readyTimeoutMs) {
    // `version` is non-destructive and also triggers launch when Obsidian is not running.
    const probe = await runObsidianCliRaw(["version"], 10000);
    lastProbe = probe;
    if (!probe.timedOut && probe.code === 0) {
      return;
    }

    await sleep(READY_POLL_INTERVAL_MS);
  }

  if (lastProbe) {
    throw new Error(
      `Obsidian did not become ready within ${readyTimeoutMs}ms. ` +
      `Last probe exitCode=${lastProbe.code}, timedOut=${lastProbe.timedOut}.`
    );
  }

  throw new Error(`Obsidian did not become ready within ${readyTimeoutMs}ms.`);
}

function getRgCandidates() {
  const candidates = [];
  if (process.platform === "win32") {
    candidates.push("rg", "rg.exe");
  } else {
    candidates.push(
      "rg",
      "/opt/homebrew/bin/rg",
      "/usr/local/bin/rg",
      "/usr/bin/rg"
    );
  }
  return [...new Set(candidates)];
}

async function runRgRaw(args, timeoutMs) {
  const candidates = resolvedRgCommand ? [resolvedRgCommand] : getRgCandidates();
  for (const command of candidates) {
    try {
      const result = await spawnOnce(command, args, timeoutMs);
      resolvedRgCommand = command;
      return result;
    } catch (error) {
      if (error && error.code === "ENOENT") {
        if (resolvedRgCommand === command) {
          resolvedRgCommand = null;
        }
        continue;
      }
      throw error;
    }
  }
  throw new Error(`ripgrep (rg) executable not found. Tried: ${getRgCandidates().join(", ")}`);
}

async function resolveRelativePath(file, pathParam) {
  if (pathParam) {
    return pathParam;
  }

  let evalCode;
  if (file) {
    const escapedFile = file.replace(/'/g, "\\'");
    evalCode = `(() => { const f = app.metadataCache.getFirstLinkpathDest('${escapedFile}', ''); return f ? f.path : ''; })()`;
  } else {
    evalCode = `app.workspace.getActiveFile()?.path || ''`;
  }

  const cliArgs = applyFixedVaultArgs(["eval", `code=${evalCode}`]);
  const result = await runObsidianCliRaw(cliArgs, DEFAULT_TIMEOUT_MS);
  if (result.code !== 0 || result.timedOut) {
    throw new Error(`Failed to resolve file via Obsidian CLI: ${result.stderr}`);
  }

  const match = result.stdout.match(/^=>\s*(.*)/m);
  const resolvedPath = match ? match[1].trim() : "";
  if (!resolvedPath) {
    if (file) {
      throw new Error(`File not found: ${file}`);
    } else {
      throw new Error("No active file found in Obsidian workspace.");
    }
  }
  return resolvedPath;
}

async function getAbsoluteVaultPath() {
  if (FIXED_VAULT_PATH && path.isAbsolute(FIXED_VAULT_PATH)) {
    return FIXED_VAULT_PATH;
  }
  const vaultResult = await runObsidianCliRaw(applyFixedVaultArgs(["vault", "info=path"]), DEFAULT_TIMEOUT_MS);
  if (vaultResult.code !== 0 || vaultResult.timedOut) {
    throw new Error(`Failed to get vault path: ${vaultResult.stderr}`);
  }
  const vaultPath = vaultResult.stdout.trim();
  if (!vaultPath) {
    throw new Error("Vault path is empty or could not be determined.");
  }
  return vaultPath;
}

const stdioSession = {
  sendResponse(id, result) {
    sendResponse(id, result);
  },
  sendError(id, code, message, data) {
    sendError(id, code, message, data);
  }
};

async function handleDeleteFolder(id, p, session) {
  if (!p.path) {
    session.sendError(id, -32602, "Missing required parameter: path");
    return;
  }

  await acquireSemaphore();
  try {
    const vaultPath = await getAbsoluteVaultPath();
    const absoluteFolderPath = path.join(vaultPath, p.path);
    const resolvedPath = path.resolve(absoluteFolderPath);
    const resolvedVaultPath = path.resolve(vaultPath);

    if (!resolvedPath.startsWith(resolvedVaultPath) || resolvedPath === resolvedVaultPath) {
      throw new Error("Target folder must be inside the Obsidian vault and cannot be the vault root itself.");
    }

    let stats;
    try {
      stats = await fs.promises.stat(resolvedPath);
    } catch (err) {
      if (err.code === "ENOENT") {
        throw new Error(`Folder does not exist: ${p.path}`);
      }
      throw err;
    }

    if (!stats.isDirectory()) {
      throw new Error(`Target path is not a directory: ${p.path}`);
    }

    let result;
    if (process.platform === "win32") {
      result = await spawnOnce("cmd.exe", ["/c", `rmdir /s /q "${resolvedPath}"`], DEFAULT_TIMEOUT_MS);
    } else {
      result = await spawnOnce("rm", ["-rf", resolvedPath], DEFAULT_TIMEOUT_MS);
    }

    if (result.code !== 0 || result.timedOut) {
      throw new Error(`Failed to delete folder: ${result.stderr.trim() || 'Timeout'}`);
    }

    session.sendResponse(id, {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            success: true,
            message: `Successfully deleted folder '${p.path}' and all of its contents.`,
            exitCode: result.code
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
  } finally {
    releaseSemaphore();
  }
}

async function handleSearchAndReplace(id, p, session) {
  if (p.search === undefined || p.replace === undefined) {
    session.sendError(id, -32602, "Missing required parameters: search and replace");
    return;
  }

  await acquireSemaphore();
  try {
    await ensureObsidianReady(DEFAULT_READY_TIMEOUT_MS);

    // 1. Resolve relative path
    const relativePath = await resolveRelativePath(p.file, p.path);

    // 2. Get vault path
    const vaultPath = await getAbsoluteVaultPath();

    // 3. Construct absolute path
    const absoluteFilePath = path.join(vaultPath, relativePath);

    // 4. Run ripgrep to perform search and replace
    const rgArgs = [
      "--replace",
      p.replace,
      "--passthru",
      "-N",
      "--no-line-number"
    ];
    if (!p.regex) {
      rgArgs.push("-F");
    }
    if (p.caseSensitive) {
      rgArgs.push("-s");
    } else {
      rgArgs.push("-i");
    }
    rgArgs.push("--");
    rgArgs.push(p.search);
    rgArgs.push(absoluteFilePath);

    const rgResult = await runRgRaw(rgArgs, DEFAULT_TIMEOUT_MS);
    if (rgResult.code === 0) {
      await fs.promises.writeFile(absoluteFilePath, rgResult.stdout, "utf8");
      session.sendResponse(id, {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              success: true,
              message: `Successfully replaced occurrences in '${relativePath}'.`,
              replaced: true,
              exitCode: rgResult.code
            }, null, 2)
          }
        ],
        isError: false
      });
    } else if (rgResult.code === 1) {
      session.sendResponse(id, {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              success: true,
              message: `No occurrences of '${p.search}' found in '${relativePath}'. No changes made.`,
              replaced: false,
              exitCode: rgResult.code
            }, null, 2)
          }
        ],
        isError: false
      });
    } else {
      throw new Error(`ripgrep failed with exit code ${rgResult.code}: ${rgResult.stderr}`);
    }
  } catch (error) {
    session.sendResponse(id, {
      content: [
        {
          type: "text",
          text: `Failed to perform search and replace: ${error instanceof Error ? error.message : String(error)}`
        }
      ],
      isError: true
    });
  } finally {
    releaseSemaphore();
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

  if (params.name === "obsidian_delete_folder") {
    await handleDeleteFolder(id, p, session);
    return;
  }

  if (params.name === "obsidian_search_and_replace") {
    await handleSearchAndReplace(id, p, session);
    return;
  }

  let cliArgs;
  try {
    cliArgs = applyFixedVaultArgs(tool.buildArgs(p));
  } catch (err) {
    session.sendError(id, -32602, err instanceof Error ? err.message : String(err));
    return;
  }

  // Allow per-call timeout override only on the generic escape-hatch tool
  const timeoutMs = (params.name === "obsidian_cli" && Number.isInteger(p.timeoutMs))
    ? Math.max(1000, Math.min(p.timeoutMs, 120000))
    : DEFAULT_TIMEOUT_MS;

  await acquireSemaphore();
  try {
    await ensureObsidianReady(DEFAULT_READY_TIMEOUT_MS);
    const result = await runObsidianCliRaw(cliArgs, timeoutMs);
    const isError = result.timedOut || result.code !== 0;

    session.sendResponse(id, {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              exitCode: result.code,
              timedOut: result.timedOut,
              stdout: trimOutput(result.stdout),
              stderr: result.stderr.trim() || undefined
            },
            null,
            2
          )
        }
      ],
      isError
    });
  } catch (error) {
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
    releaseSemaphore();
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

  if (method === "notifications/initialized" || method === "notifications/cancelled") {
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

function startHttpServer(port) {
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
      const sessionId = req.headers["mcp-session-id"] || Math.random().toString(36).substring(2, 15);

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
        sendResponse(id, result) {
          res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`);
        },
        sendError(id, code, message, data) {
          const errPayload = { code, message };
          if (data !== undefined) errPayload.data = data;
          res.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, error: errPayload })}\n\n`);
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

    if ((pathname === "/messages" || pathname === "/sse") && req.method === "POST") {
      const sessionId = parsedUrl.searchParams.get("sessionId") || req.headers["mcp-session-id"];
      const session = activeSessions.get(sessionId);
      if (!session) {
        // If not in active sessions, try direct sync response
        let body = "";
        req.on("data", (chunk) => { body += chunk; });
        req.on("end", async () => {
          let message;
          try {
            message = JSON.parse(body);
          } catch {
            res.writeHead(400, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error" } }));
            return;
          }

          let responded = false;
          const syncSession = {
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
        });
        return;
      }

      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", async () => {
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
      });
      return;
    }

    // --- Streamable HTTP Sync Transport (/mcp or /) ---
    if ((pathname === "/mcp" || pathname === "/") && req.method === "POST") {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", async () => {
        let message;
        try {
          message = JSON.parse(body);
        } catch (err) {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32700, message: "Parse error" } }));
          return;
        }

        let responded = false;
        const syncSession = {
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
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not Found");
  });

  server.listen(port, () => {
    console.error(`obsidian-cli-mcp server running on HTTP port ${port}`);
  });
}

// ---------------------------------------------------------------------------
// Stdin wiring & entrypoint
// ---------------------------------------------------------------------------

const args = process.argv.slice(2);
const portIndex = args.indexOf("--port") !== -1 ? args.indexOf("--port") : args.indexOf("-p");
let port = process.env.PORT;

if (portIndex !== -1 && args[portIndex + 1]) {
  port = args[portIndex + 1];
}

if (port) {
  startHttpServer(parseInt(port, 10));
} else {
  process.stdin.on("data", (chunk) => {
    inputBuffer = Buffer.concat([inputBuffer, chunk]);
    maybeProcessInput();
  });

  process.stdin.on("end", () => {
    process.exit(0);
  });
}
