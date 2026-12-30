
import express from "express";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const app = express();
app.use(express.json({ limit: "2mb" }));

const PORT = Number(process.env.PORT || 3000);
const BRIDGE_TOKEN = process.env.BRIDGE_TOKEN;
const RODESIGNER_URL =
  process.env.RODESIGNER_URL || "https://rodesigner.com/api/mcp";
const RUSTUDIO_URL = process.env.RUSTUDIO_URL || "";

if (!BRIDGE_TOKEN) {
  console.error("Missing BRIDGE_TOKEN environment variable.");
  process.exit(1);
}

if (!RODESIGNER_URL.startsWith("https://")) {
  console.error("RODESIGNER_URL must be an HTTPS MCP URL.");
  process.exit(1);
}

if (!RUSTUDIO_URL.startsWith("https://")) {
  console.error("RUSTUDIO_URL must be the full HTTPS MCP URL from RuStudio.");
  process.exit(1);
}

const upstreamDefinitions = [
  { prefix: "rodesigner", url: RODESIGNER_URL },
  { prefix: "rustudio", url: RUSTUDIO_URL },
];

function isAuthorized(req) {
  const authorization = req.get("authorization") || "";
  const bearer = authorization.startsWith("Bearer ")
    ? authorization.slice("Bearer ".length)
    : "";
  const alternate = req.get("x-bridge-token") || "";

  return bearer === BRIDGE_TOKEN || alternate === BRIDGE_TOKEN;
}

const upstreamClients = [];
const toolMap = new Map();

async function connectUpstream(definition) {
  const client = new Client(
    { name: `bridge-${definition.prefix}`, version: "1.0.1" },
    { capabilities: {} },
  );

  const transport = new StreamableHTTPClientTransport(
    new URL(definition.url),
  );

  await client.connect(transport);

  return { ...definition, client };
}

async function refreshUpstreams() {
  const failures = [];

  for (const definition of upstreamDefinitions) {
    try {
      const connected = await connectUpstream(definition);
      upstreamClients.push(connected);

      const result = await connected.client.listTools();

      for (const tool of result.tools || []) {
        const exposedName = `${definition.prefix}__${tool.name}`;

        toolMap.set(exposedName, {
          client: connected.client,
          originalName: tool.name,
          definitionPrefix: definition.prefix,
        });
      }

      console.log(
        `${definition.prefix}: connected; ${result.tools?.length || 0} tools found.`,
      );
    } catch (error) {
      const message =
        error instanceof Error ? error.message : String(error);

      failures.push(`${definition.prefix}: ${message}`);
      console.error(`Could not connect to ${definition.prefix}:`, message);
    }
  }

  if (toolMap.size === 0) {
    throw new Error(
      `No upstream MCP tools are available. ${failures.join(" | ")}`,
    );
  }

  if (failures.length) {
    console.warn(
      "Bridge started with unavailable upstreams:",
      failures.join(" | "),
    );
  }
}

function makeMcpServer() {
  const server = new Server(
    { name: "roblox-mcp-bridge", version: "1.0.1" },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = [];

    for (const [exposedName, info] of toolMap.entries()) {
      const result = await info.client.listTools();

      const original = (result.tools || []).find(
        (tool) => tool.name === info.originalName,
      );

      if (original) {
        tools.push({ ...original, name: exposedName });
      }
    }

    return { tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const info = toolMap.get(request.params.name);

    if (!info) {
      throw new Error(`Unknown MCP tool: ${request.params.name}`);
    }

    return info.client.callTool({
      name: info.originalName,
      arguments: request.params.arguments || {},
    });
  });

  return server;
}

const sessions = new Map();

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    service: "roblox-mcp-bridge",
    connectedUpstreams: upstreamClients.map((item) => item.prefix),
    availableTools: toolMap.size,
    activeSessions: sessions.size,
  });
});

app.all("/mcp", async (req, res) => {
  if (!isAuthorized(req)) {
    return res.status(401).json({
      error: "Unauthorized. Send BRIDGE_TOKEN as a Bearer token.",
    });
  }

  try {
    const sessionId = req.get("mcp-session-id");

    if (req.method === "POST" && req.body?.method === "initialize") {
      const server = makeMcpServer();

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),

        onsessioninitialized: (newSessionId) => {
          sessions.set(newSessionId, { server, transport });
        },
      });

      transport.onclose = () => {
        const closedSessionId = transport.sessionId;

        if (closedSessionId) {
          sessions.delete(closedSessionId);
        }
      };

      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
      return;
    }

    if (!sessionId) {
      return res.status(400).json({
        error: "Missing MCP-Session-Id header. Initialize a new MCP session first.",
      });
    }

    const session = sessions.get(sessionId);

    if (!session) {
      return res.status(404).json({
        error: "Unknown or expired MCP session. Reconnect the client.",
      });
    }

    await session.transport.handleRequest(req, res, req.body);
  } catch (error) {
    const message =
      error instanceof Error ? error.message : String(error);

    console.error("MCP request failed:", message);

    if (!res.headersSent) {
      res.status(500).json({
        error: "MCP bridge request failed.",
      });
    }
  }
});

await refreshUpstreams();

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Roblox MCP Bridge listening on port ${PORT}`);
  console.log(`Available tools: ${toolMap.size}`);
});
