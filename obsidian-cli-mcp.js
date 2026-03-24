#!/usr/bin/env node
import { spawn } from "child_process";

const SERVER_NAME = "obsidian-cli-mcp";
const SERVER_VERSION = "0.1.0";
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-03-26"];
const MAX_OUTPUT_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30000;
const DEFAULT_READY_TIMEOUT_MS = 45000;
const READY_POLL_INTERVAL_MS = 1500;

let inputBuffer = Buffer.alloc(0);
let resolvedCliCommand = null;
let inputTransport = null;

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
          body: buffer.slice(start, index + 1).toString("utf8"),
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
      const headerText = inputBuffer.slice(0, boundary.index).toString("utf8");
      const contentLength = parseContentLength(headerText);
      if (contentLength === null) {
        inputBuffer = Buffer.alloc(0);
        return;
      }

      const bodyStart = boundary.index + boundary.delimiterLength;
      const bodyEnd = bodyStart + contentLength;
      if (inputBuffer.length < bodyEnd) return;

      const body = inputBuffer.slice(bodyStart, bodyEnd).toString("utf8");
      inputBuffer = inputBuffer.slice(bodyEnd);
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

    inputBuffer = inputBuffer.slice(rawMessage.consumedBytes);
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

function trimOutput(text) {
  const out = Buffer.from(text, "utf8");
  if (out.length <= MAX_OUTPUT_BYTES) return text;
  const trimmed = out.slice(0, MAX_OUTPUT_BYTES).toString("utf8");
  return `${trimmed}\n\n[output truncated at ${MAX_OUTPUT_BYTES} bytes]`;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function spawnOnce(command, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      shell: false,
      windowsHide: true
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGTERM");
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
  // On Windows, Obsidian.com is the official terminal redirector and is usually faster.
  if (process.platform === "win32") {
    return ["Obsidian.com", "obsidian"];
  }
  return ["obsidian"];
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
    "Enable CLI in Obsidian Settings > General, then restart your terminal."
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

async function runObsidianCli(args, timeoutMs, options = {}) {
  if (options.ensureReady) {
    await ensureObsidianReady(options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS);
  }

  return runObsidianCliRaw(args, timeoutMs);
}

function parseToolArgs(rawArgs) {
  if (!Array.isArray(rawArgs)) {
    throw new Error("arguments.args must be an array of strings");
  }
  const parsed = rawArgs.map((arg) => {
    if (typeof arg !== "string") {
      throw new Error("Each args entry must be a string");
    }
    return arg;
  });

  if (parsed.length === 0) {
    throw new Error("arguments.args must include at least one Obsidian command token");
  }

  return parsed;
}

async function handleToolCall(id, params) {
  if (!params || typeof params !== "object") {
    sendError(id, -32602, "Invalid params");
    return;
  }

  if (params.name !== "obsidian_cli") {
    sendError(id, -32602, `Unknown tool: ${params.name}`);
    return;
  }

  const args = parseToolArgs(params.arguments?.args || []);
  const timeoutMs = Number.isInteger(params.arguments?.timeoutMs)
    ? Math.max(1000, Math.min(params.arguments.timeoutMs, 120000))
    : DEFAULT_TIMEOUT_MS;
  const ensureReady = params.arguments?.ensureReady !== false;
  const readyTimeoutMs = Number.isInteger(params.arguments?.readyTimeoutMs)
    ? Math.max(1000, Math.min(params.arguments.readyTimeoutMs, 120000))
    : DEFAULT_READY_TIMEOUT_MS;

  try {
    const result = await runObsidianCli(args, timeoutMs, { ensureReady, readyTimeoutMs });
    const mergedOutput = trimOutput(`${result.stdout}${result.stderr}`);
    const isError = result.timedOut || result.code !== 0;

    sendResponse(id, {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              command: result.command,
              args: result.args,
              exitCode: result.code,
              signal: result.signal,
              timedOut: result.timedOut,
              output: mergedOutput
            },
            null,
            2
          )
        }
      ],
      isError
    });
  } catch (error) {
    sendResponse(id, {
      content: [
        {
          type: "text",
          text: `Failed to run Obsidian CLI: ${error instanceof Error ? error.message : String(error)}`
        }
      ],
      isError: true
    });
  }
}

async function handleMessage(message) {
  if (!message || typeof message !== "object") return;

  const { id, method, params } = message;
  if (!method || typeof method !== "string") {
    if (id !== undefined) sendError(id, -32600, "Invalid Request");
    return;
  }

  if (method === "notifications/initialized") {
    return;
  }

  if (method === "ping") {
    if (id !== undefined) sendResponse(id, {});
    return;
  }

  if (method === "initialize") {
    if (id === undefined) return;
    const protocolVersion = negotiateProtocolVersion(params?.protocolVersion);
    if (!protocolVersion) {
      sendError(id, -32602, "Unsupported protocol version", {
        requested: params?.protocolVersion,
        supported: SUPPORTED_PROTOCOL_VERSIONS
      });
      return;
    }

    sendResponse(id, {
      protocolVersion,
      capabilities: {
        tools: {
          listChanged: false
        }
      },
      serverInfo: {
        name: SERVER_NAME,
        version: SERVER_VERSION
      }
    });
    return;
  }

  if (method === "tools/list") {
    if (id === undefined) return;
    sendResponse(id, {
      tools: [
        {
          name: "obsidian_cli",
          description: "Run an Obsidian CLI command. Example args: ['daily:append', 'content=- [ ] Review notes']",
          inputSchema: {
            type: "object",
            properties: {
              args: {
                type: "array",
                items: { type: "string" },
                description: "CLI tokens after the executable, e.g. ['search', 'query=project']"
              },
              timeoutMs: {
                type: "integer",
                minimum: 1000,
                maximum: 120000,
                description: "Execution timeout in milliseconds"
              },
              ensureReady: {
                type: "boolean",
                description: "If true (default), probe Obsidian readiness before running args"
              },
              readyTimeoutMs: {
                type: "integer",
                minimum: 1000,
                maximum: 120000,
                description: "Max time to wait for Obsidian to become ready"
              }
            },
            required: ["args"],
            additionalProperties: false
          }
        }
      ]
    });
    return;
  }

  if (method === "tools/call") {
    if (id === undefined) return;
    await handleToolCall(id, params);
    return;
  }

  if (id !== undefined) {
    sendError(id, -32601, `Method not found: ${method}`);
  }
}

process.stdin.on("data", (chunk) => {
  inputBuffer = Buffer.concat([inputBuffer, chunk]);
  maybeProcessInput();
});

process.stdin.on("end", () => {
  process.exit(0);
});
