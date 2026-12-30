import express from "express";
import crypto from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const app = express();
app.use(express.json({ limit: "2mb" }));

const PORT = Number(process.env.PORT || 3000);
const PUBLIC_TOKEN = process.env.BRIDGE_TOKEN;
const RODESIGNER_URL = process.env.RODESIGNER_URL || "https://rodesigner.com/api/mcp";
const RUSTUDIO_URL = process.env.RUSTUDIO_URL || "";

if (!PUBLIC_TOKEN) {
  console.error("Missing BRIDGE_TOKEN environment variable.");
  process.exit(1);
}
if (!RUSTUDIO_URL.startsWith("https://")) {
  console.error("RUSTUDIO_URL must be the full HTTPS MCP URL from RuStudio.");
  process.exit(1);
}

const upstreams = [
  { prefix: "rodesigner", url: RODESIGNER_URL },
  { prefix: "rustudio", url: RUSTUDIO_URL }
];

function authorized(req) {
  const header = req.headers.authorization || "";
  return header === `Bearer ${PUBLIC_TOKEN}` ||
    req.headers["x-bridge-token"] === PUBLIC_TOKEN;
}

async function connectUpstream(entry) {
  const client = new Client(
    { name: `bridge-${entry.prefix}`, version: "1.0.0" },
    { capabilities: {} }
  );
  const transport = new StreamableHTTPClientTransport(new URL(entry.url));
  await client.connect(transport);
  return { ...entry, client };
}

let clients = [];
let toolMap = new Map();

async function refreshUpstreams() {
  const connected = [];
  const failures = [];
  for (const entry of upstreams) {
    try {
      const item = await connectUpstream(entry);
      connected.push(item);
      const result = await item.client.listTools();
      for (const tool of result.tools || []) {
        const safeName = `${entry.prefix}__${tool.name}`;
        toolMap.set(safeName, { client: item.client, originalName: tool.name });
      }
    } catch (error) {
      failures.push(`${entry.prefix}: ${error.message}`);
    }
  }
  clients = connected;
  if (toolMap.size === 0) {
    throw new Error(`No upstream MCP tools available. ${failures.join(" | ")}`);
  }
  if (failures.length) console.warn("Some upstreams did not connect:", failures.join(" | "));
}

function makeServer() {
  const server = new Server(
    { name: "roblox-mcp-bridge", version: "1.0.0" },
    { capabilities: { tools: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = [];
    for (const [name, info] of toolMap.entries()) {
      const upstream = clients.find(c => c.client === info.client);
      const listed = await info.client.listTools();
      const original = listed.tools.find(t => t.name === info.originalName);
      if (original) tools.push({ ...original, name });
    }
    return { tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async request => {
    const info = toolMap.get(request.params.name);
    if (!info) {
      throw new Error(`Unknown tool: ${request.params.name}`);
    }
    return await info.client.callTool({
      name: info.originalName,
      arguments: request.params.arguments || {}
    });
  });

  return server;
}

const sessions = new Map();

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "roblox-mcp-bridge",
    upstreams: upstreams.map(u => u.prefix),
    availableTools: toolMap.size
  });
});

app.all("/mcp", async (req, res) => {
  if (!authorized(req)) {
    return res.status(401).json({ error: "Unauthorized. Add the bridge token as a Bearer token." });
  }

  try {
    if (req.method === "POST" && req.body?.method === "initialize") {
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        onsessioninitialized: sessionId => {
          const server = makeServer();
          sessions.set(sessionId, { server, transport });
        }
      });
      const server = makeServer();
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      return;
    }

    const sessionId = req.headers["mcp-session-id"];
    const session = sessions.get(sessionId);
    if (!session) {
      return res.status(404).json({ error: "Unknown MCP session. Reconnect the client." });
    }
    await session.transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error("MCP request failed:", error);
    if (!res.headersSent) res.status(500).json({ error: "MCP bridge request failed." });
  }
});

await refreshUpstreams();

app.listen(PORT, () => {
  console.log(`Roblox MCP Bridge listening on port ${PORT}`);
  console.log(`Available tools: ${toolMap.size}`);
});
