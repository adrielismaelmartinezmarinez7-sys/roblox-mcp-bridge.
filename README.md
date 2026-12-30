# Roblox MCP Bridge

A small hosted MCP gateway that exposes tools from RoDesigner and RuStudio through one MCP endpoint.

## Required environment variables

- `BRIDGE_TOKEN`: a long random secret. The bridge requires it as `Authorization: Bearer <token>`.
- `RODESIGNER_URL`: defaults to `https://rodesigner.com/api/mcp`.
- `RUSTUDIO_URL`: the full HTTPS MCP endpoint copied from RuStudio. Keep it private.

## Deploy

Deploy this repository as a Node web service. The included `render.yaml` is a starting point for Render. Add the full RuStudio URL as the `RUSTUDIO_URL` secret/environment variable.

## Important compatibility note

The upstream services must support MCP Streamable HTTP and allow server-to-server requests. If either endpoint requires browser OAuth, cookies, or special headers, this basic bridge needs an authentication adapter. Do not publish your private RuStudio URL or bridge token.
