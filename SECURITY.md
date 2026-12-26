# Security Policy

## Reporting an Issue

Please report potential security issues privately using GitHub Security Advisories on this repository instead of opening a public issue.

## Trust Model Notes

- This server wraps the local Obsidian CLI and exposes tools that can read, write, move, and delete vault files (including `obsidian_delete_folder` and the raw `obsidian_cli` tool).
- HTTP/SSE mode has no built-in authentication and binds to `127.0.0.1` by default (configurable via `HOST`). Do not expose it directly to untrusted networks without putting it behind an authenticated reverse proxy.
