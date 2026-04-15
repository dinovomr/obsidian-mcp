# Obsidian MCP Server

A stdio MCP server that exposes Obsidian CLI commands as MCP tools.

## Requirements

- Node.js 18+
- Obsidian desktop app
- Obsidian CLI enabled in Obsidian:
  - Settings > General > Command-line interface

## Install

Run in this project directory:

npm install

## How command resolution works

The server resolves the Obsidian CLI executable in this order:

1. OBSIDIAN_CLI_COMMAND environment variable (if set)
2. Platform defaults

Platform defaults:

- Windows: Obsidian.com, obsidian, obsidian.exe, obsidian.cmd, obsidian.com
- macOS/Linux: obsidian

If OBSIDIAN_CLI_COMMAND is set, it is always tried first.

## Usage: default behavior (no override)

Start the server with normal command discovery:

node ./obsidian-cli-mcp.js

This uses the platform default candidate list shown above.

## Usage: override behavior (OBSIDIAN_CLI_COMMAND)

Use this when PATH discovery is not reliable or you want a specific executable.

### Windows PowerShell

$env:OBSIDIAN_CLI_COMMAND = "obsidian.cmd"
node ./obsidian-cli-mcp.js

### Windows cmd.exe

set OBSIDIAN_CLI_COMMAND=obsidian.cmd
node .\obsidian-cli-mcp.js

### macOS/Linux (bash/zsh)

export OBSIDIAN_CLI_COMMAND="obsidian"
node ./obsidian-cli-mcp.js

You can also provide a full executable path, for example:

- C:\\Users\\you\\AppData\\Roaming\\npm\\obsidian.cmd
- /usr/local/bin/obsidian

## Optional vault pinning

To force a single vault for all tool calls, set OBSIDIAN_VAULT_PATH.

### Windows PowerShell

$env:OBSIDIAN_VAULT_PATH = "C:\\Vaults\\Main"
node ./obsidian-cli-mcp.js

### macOS/Linux

export OBSIDIAN_VAULT_PATH="/Users/you/Vaults/Main"
node ./obsidian-cli-mcp.js

## Claude Desktop config

Update your Claude Desktop MCP config file to include this server.

Typical config file locations:

- Windows: %APPDATA%\\Claude\\claude_desktop_config.json
- macOS: ~/Library/Application Support/Claude/claude_desktop_config.json

### Default command resolution (no override)

```json
{
  "mcpServers": {
    "obsidian": {
      "command": "node",
      "args": ["/absolute/path/to/obsidian-cli-mcp.js"],
      "env": {
        "OBSIDIAN_VAULT_PATH": "/absolute/path/to/your/vault"
      }
    }
  }
}
```

### With OBSIDIAN_CLI_COMMAND override

```json
{
  "mcpServers": {
    "obsidian": {
      "command": "node",
      "args": ["/absolute/path/to/obsidian-cli-mcp.js"],
      "env": {
        "OBSIDIAN_CLI_COMMAND": "obsidian.cmd",
        "OBSIDIAN_VAULT_PATH": "C:\\Vaults\\Main"
      }
    }
  }
}
```

On macOS/Linux override, use `"OBSIDIAN_CLI_COMMAND": "obsidian"` or a full executable path.

## VS Code MCP config

In VS Code MCP server settings, add a stdio server with:

- command: node
- args: ["/absolute/path/to/obsidian-cli-mcp.js"]
- env (optional): OBSIDIAN_CLI_COMMAND, OBSIDIAN_VAULT_PATH

If you are editing JSON directly, use the same server shape your VS Code MCP extension expects.

### Example server entry (default)

```json
{
  "command": "node",
  "args": ["/absolute/path/to/obsidian-cli-mcp.js"],
  "env": {
    "OBSIDIAN_VAULT_PATH": "/absolute/path/to/your/vault"
  }
}
```

### Example server entry (override)

```json
{
  "command": "node",
  "args": ["/absolute/path/to/obsidian-cli-mcp.js"],
  "env": {
    "OBSIDIAN_CLI_COMMAND": "obsidian.cmd",
    "OBSIDIAN_VAULT_PATH": "C:\\Vaults\\Main"
  }
}
```

## Troubleshooting

If you see "Obsidian CLI executable not found":

1. Confirm Obsidian CLI is enabled in Obsidian settings.
2. Restart your terminal after enabling CLI.
3. Set OBSIDIAN_CLI_COMMAND explicitly and retry.
4. Run your target command manually in terminal first to verify it launches.
