import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { DEFAULT_INHERITED_ENV_VARS, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type Anthropic from "@anthropic-ai/sdk";
import { context } from "./context.ts";
import type { McpServerConfig } from "./settings.ts";
import type { Tool, ToolInput } from "./tools/index.ts";
import { VERSION } from "./version.ts";

const CONNECT_TIMEOUT = 30_000;
const CALL_TIMEOUT = 300_000;
const MAX_NAME = 64; // the longest tool name the APIs take
const MAX_SERVER_INSTRUCTIONS = 4_000; // cap server-provided instructions to keep system prompt bounded
const MAX_RESOURCES_PER_SERVER = 200; // cap discovered resource listings per server
const MAX_DESCRIBED_RESOURCES = 20; // cap resource URIs inlined into read_resource tool description

export interface McpInstruction {
  server: string;
  text: string;
}

export interface McpResource {
  server: string;
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpServers {
  tools: Tool[];
  /** Usage guidance reported by connected MCP servers during initialize (M35). */
  instructions: McpInstruction[];
  /** Resources advertised by connected MCP servers that declare the resources capability (M40). */
  resources: McpResource[];
  /** For the user: how many tools each server brought. */
  status: string[];
  /** For the user: the servers that failed to start, and why, and the tools whose names clashed. */
  errors: string[];
  /** The tools whose names have a hash added: the name they would have shared, and their server. */
  renamed: Map<string, { was: string; server: string }>;
  close(): Promise<void>;
}

/**
 * Starts or connects to the configured MCP servers (child processes speaking JSON-RPC over stdio, or
 * remote/local Streamable HTTP endpoints, with the official SDK) and turns their tools into jig tools named
 * mcp__<server>__<tool>, as Claude Code names them. A server that fails to connect is reported and skipped.
 * Stdio servers run outside the sandbox: they are programs the user chose to run.
 */
export async function connectMcpServers(servers: Record<string, McpServerConfig>, cwd: string): Promise<McpServers> {
  const entries = Object.entries(servers);
  const connections = entries.map(([name, config]) => connection(name, config, cwd));
  const found: Found[] = [];
  const instructionsByServer = new Map<string, string>();
  const resourcesByServer = new Map<string, McpResource[]>();
  const status: string[] = [];
  const errors: string[] = [];
  await Promise.all(
    connections.map(async (server, idx) => {
      const config = entries[idx][1];
      try {
        const client = await server.client();
        const serverInstructions = client.getInstructions()?.trim();
        if (serverInstructions) {
          instructionsByServer.set(
            server.name,
            serverInstructions.length > MAX_SERVER_INSTRUCTIONS
              ? `${serverInstructions.slice(0, MAX_SERVER_INSTRUCTIONS)}\n[... truncated]`
              : serverInstructions,
          );
        }
        const listed: McpTool[] = [];
        let cursor: string | undefined;
        do {
          const page = await client.listTools(cursor ? { cursor } : undefined, { timeout: CONNECT_TIMEOUT });
          listed.push(...page.tools);
          cursor = page.nextCursor;
        } while (cursor);

        // M40: Discover MCP resources only when the server explicitly advertises the resources capability.
        const serverResources: McpResource[] = [];
        if (client.getServerCapabilities()?.resources) {
          try {
            let resCursor: string | undefined;
            do {
              const page = await client.listResources(resCursor ? { cursor: resCursor } : undefined, { timeout: CONNECT_TIMEOUT });
              for (const res of page.resources) {
                serverResources.push({
                  server: server.name,
                  uri: res.uri,
                  name: res.name,
                  ...(res.description ? { description: res.description } : {}),
                  ...(res.mimeType ? { mimeType: res.mimeType } : {}),
                });
                if (serverResources.length >= MAX_RESOURCES_PER_SERVER) break;
              }
              resCursor = serverResources.length < MAX_RESOURCES_PER_SERVER ? page.nextCursor : undefined;
            } while (resCursor);
          } catch {
            // Best-effort: a server that fails resources/list still keeps all its tools.
          }
        }
        if (serverResources.length) resourcesByServer.set(server.name, serverResources);

        const syntheticReadResource =
          serverResources.length > 0 && !listed.some((t) => t.name === "read_resource")
            ? makeReadResourceEntry(server, serverResources)
            : undefined;
        const offeredNames = new Set(listed.map((tool) => tool.name));
        if (syntheticReadResource) offeredNames.add("read_resource");

        let selected = listed;
        let includeReadResource = Boolean(syntheticReadResource);
        if (config.tools) {
          const allow = new Set(config.tools);
          selected = listed.filter((tool) => allow.has(tool.name));
          includeReadResource = Boolean(syntheticReadResource && allow.has("read_resource"));
          const missing = config.tools.filter((name) => !offeredNames.has(name));
          if (missing.length) {
            errors.push(`MCP server "${server.name}" has no tool${missing.length === 1 ? "" : "s"} named ${missing.join(", ")} (from its "tools" filter).`);
          }
        }
        found.push(...selected.map((tool): Found => ({ server, tool })));
        if (includeReadResource && syntheticReadResource) found.push(syntheticReadResource);
        const totalSelected = selected.length + (includeReadResource ? 1 : 0);
        const totalOffered = listed.length + (syntheticReadResource ? 1 : 0);
        const filtered = config.tools && totalSelected !== totalOffered ? ` (filtered from ${totalOffered})` : "";
        const resNote = serverResources.length ? `, ${serverResources.length} resource${serverResources.length === 1 ? "" : "s"}` : "";
        status.push(`MCP server "${server.name}": ${totalSelected} tool${totalSelected === 1 ? "" : "s"}${filtered}${resNote}`);
      } catch (err) {
        await server.close();
        errors.push(`The MCP server "${server.name}" failed to start: ${(err as Error).message}`);
      }
    }),
  );
  found.sort((a, b) => connections.indexOf(a.server) - connections.indexOf(b.server)); // the settings' order, not the order they answered in
  const instructions: McpInstruction[] = entries
    .map(([name]) => (instructionsByServer.has(name) ? { server: name, text: instructionsByServer.get(name)! } : undefined))
    .filter((entry): entry is McpInstruction => !!entry);
  const resources: McpResource[] = entries.flatMap(([name]) => resourcesByServer.get(name) ?? []);
  const { tools, renamed, clashes } = named(found);
  errors.push(...clashes);
  return { tools, instructions, resources, status, errors, renamed, close: async () => void (await Promise.allSettled(connections.map((server) => server.close()))) };
}

type Found = { server: Connection; tool: McpTool; readResource?: true };

/**
 * The servers' tools as jig tools. A name takes only letters, digits, _ and -, up to 64 characters, so two
 * tools can come out with the same one: servers "db.prod" and "db prod" both become db_prod. The model
 * calls a tool by its name, so each of those gets a hash of its exact server and tool names added; a name
 * no other tool has stays as it is.
 */
function named(found: Found[]) {
  const plain = found.map(({ server, tool }) => `mcp__${server.name}__${tool.name}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, MAX_NAME));
  const renamed: McpServers["renamed"] = new Map();
  const clashes = new Set<string>(); // for the user: one line for each set of servers
  const tools = found.map((entry, i) => {
    const { server, tool } = entry;
    if (plain.indexOf(plain[i]) === plain.lastIndexOf(plain[i])) return wrapEntry(entry, plain[i]);
    const name = `${plain[i].slice(0, MAX_NAME - 9)}_${createHash("sha256").update(`${server.name}\0${tool.name}`).digest("hex").slice(0, 8)}`;
    renamed.set(name, { was: plain[i], server: server.name });
    const servers = [...new Set(found.filter((_, j) => plain[j] === plain[i]).map((other) => `"${other.server.name}"`))];
    clashes.add(`Tools of the MCP ${servers.length === 1 ? "server" : "servers"} ${servers.join(" and ")} come out with the same names, so each has a short hash added (/mcp lists them).`);
    return wrapEntry(entry, name, true);
  });
  return { tools, renamed, clashes };
}

type Connection = ReturnType<typeof connection>;

/**
 * One server. If it stops, the next call reconnects: stdio servers can crash (and Ctrl+C in the terminal
 * reaches them too, since they are in jig's process group), and Streamable HTTP servers can restart.
 */
function connection(name: string, config: McpServerConfig, cwd: string) {
  let current: Client | undefined;
  return {
    name,
    async client(): Promise<Client> {
      if (current?.transport) return current; // the SDK drops the transport when the server exits
      current = new Client({ name: "jig", version: VERSION });
      const transport =
        "url" in config
          ? new StreamableHTTPClientTransport(new URL(config.url), {
              requestInit: config.headers ? { headers: expandHeaders(config.headers) } : undefined,
            })
          : new StdioClientTransport({
              command: config.command,
              args: config.args,
              env: { ...inherited(), ...config.env },
              cwd,
              stderr: "ignore",
            });
      await current.connect(transport, { timeout: CONNECT_TIMEOUT });
      return current;
    },
    async reset(): Promise<void> {
      const prev = current;
      current = undefined;
      await prev?.close().catch(() => {});
    },
    close: async () => void (await current?.close().catch(() => {})),
  };
}

/**
 * Expands `${ENV_VAR}` references inside HTTP MCP headers from the task's environment (context.ts) or
 * process.env, so tokens can live in env vars rather than committed settings files.
 */
export function expandHeaders(headers: Record<string, string>): Record<string, string> {
  const source = context().env ?? process.env;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    out[key] = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => source[name] ?? "");
  }
  return out;
}

/**
 * What a server gets of the environment besides its settings' env: the few variables the SDK passes on
 * (HOME, PATH, USER, ...), taken, as the SDK's own getDefaultEnvironment() takes them, but from the task's
 * environment, which a library's task can have of its own (context.ts), rather than the process's.
 */
function inherited(): Record<string, string> {
  const source = context().env ?? process.env;
  const env: Record<string, string> = {};
  for (const key of DEFAULT_INHERITED_ENV_VARS) {
    const value = source[key];
    if (value !== undefined && !value.startsWith("()")) env[key] = value; // the SDK skips shell functions too
  }
  return env;
}

type McpTool = Awaited<ReturnType<Client["listTools"]>>["tools"][number];

function makeReadResourceEntry(server: Connection, resources: McpResource[]): Found {
  const preview = resources
    .slice(0, MAX_DESCRIBED_RESOURCES)
    .map((res) => `- ${res.uri}${res.name && res.name !== res.uri ? ` (${res.name})` : ""}${res.description ? `: ${res.description}` : ""}`)
    .join("\n");
  const extra = resources.length > MAX_DESCRIBED_RESOURCES ? `\n... and ${resources.length - MAX_DESCRIBED_RESOURCES} more` : "";
  const tool: McpTool = {
    name: "read_resource",
    description: `Read an MCP resource exposed by the "${server.name}" server by URI.\nAvailable resources:\n${preview}${extra}`,
    inputSchema: {
      type: "object",
      properties: {
        uri: { type: "string", description: "The resource URI to read" },
      },
      required: ["uri"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  };
  return { server, tool, readResource: true };
}

function wrapEntry(entry: Found, name: string, hashed = false): Tool {
  return entry.readResource ? wrapReadResource(entry.server, entry.tool, name, hashed) : wrap(entry.server, entry.tool, name, hashed);
}

/** A tool whose name has a hash added says where it is from, since the name no longer tells the model. */
function wrap(server: Connection, tool: McpTool, name: string, hashed = false): Tool {
  const description = tool.description ?? `The ${tool.name} tool of the ${server.name} MCP server.`;
  const kind: Tool["kind"] = tool.annotations?.readOnlyHint ? "read" : "external";
  return {
    definition: {
      name,
      description: hashed ? `${description}\n\n(The "${tool.name}" tool of the MCP server "${server.name}".)` : description,
      input_schema: tool.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
    },
    // The server can say a tool only reads; anything else may act in the world, so it needs approval.
    kind,
    describe: (input) => clip(JSON.stringify(input)),
    async run(input: ToolInput, { signal }) {
      const invoke = (client: Client) => client.callTool({ name: tool.name, arguments: input }, undefined, { signal, timeout: CALL_TIMEOUT });
      const result = kind === "read" ? await callWithReadReconnect(server, signal, invoke) : await invoke(await server.client());
      const text = toText(result);
      if (result.isError) throw new Error(text);
      return text;
    },
  };
}

function wrapReadResource(server: Connection, tool: McpTool, name: string, hashed = false): Tool {
  const description = tool.description ?? `Read an MCP resource from the "${server.name}" server.`;
  return {
    definition: {
      name,
      description: hashed ? `${description}\n\n(Resource reader of the MCP server "${server.name}".)` : description,
      input_schema: tool.inputSchema as Anthropic.Beta.BetaTool.InputSchema,
    },
    kind: "read",
    describe: (input) => clip(String(input.uri ?? JSON.stringify(input))),
    async run(input: ToolInput, { signal }) {
      const uri = String(input.uri ?? "");
      if (!uri) throw new Error("uri is required");
      const result = await callWithReadReconnect(server, signal, (client) => client.readResource({ uri }, { signal, timeout: CALL_TIMEOUT }));
      return resourceToText(result);
    },
  };
}

/**
 * Runs a read-only MCP call and retries once on a fresh connection when a transient transport failure occurs
 * (e.g. a restarted HTTP server invalidating the session, or a stdio server killed externally). Never retries
 * aborted calls, timeouts, or non-read-only tools.
 */
async function callWithReadReconnect<T>(server: Connection, signal: AbortSignal | undefined, fn: (client: Client) => Promise<T>): Promise<T> {
  const client = await server.client();
  try {
    return await fn(client);
  } catch (err) {
    if (signal?.aborted || !isTransportError(err)) throw err;
    await server.reset();
    const fresh = await server.client();
    return await fn(fresh);
  }
}

function isTransportError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  if ((err as { name?: unknown }).name === "AbortError") return false;
  const code = (err as { code?: unknown }).code;
  if (code === -32000) return true; // MCP SDK ConnectionClosed
  if (code === -32001) return false; // MCP SDK RequestTimeout
  const msg = err instanceof Error ? err.message : String(err);
  return /connection closed|not connected|epipe|econnreset|econnrefused|fetch failed|socket hang up|terminated|session not found|http 404|status 404/i.test(msg);
}

function resourceToText(result: Awaited<ReturnType<Client["readResource"]>>): string {
  const parts = (result.contents ?? []).map((item) => {
    if ("text" in item && typeof item.text === "string") return item.text;
    if ("blob" in item && typeof item.blob === "string") {
      return `[binary resource ${item.uri} (${item.mimeType ?? "application/octet-stream"}, ${item.blob.length} base64 chars)]`;
    }
    return `[resource ${item.uri}]`;
  });
  return parts.join("\n") || "(empty resource)";
}

/** An MCP tool result as text for the model. */
function toText(result: Awaited<ReturnType<Client["callTool"]>>): string {
  const content = (result.content ?? []) as Array<Record<string, unknown> & { type: string }>;
  const parts = content.map((part) => {
    if (part.type === "text") return String(part.text);
    if (part.type === "resource") {
      const resource = part.resource as { uri: string; text?: string };
      return resource.text ?? `[resource ${resource.uri}]`;
    }
    if (part.type === "resource_link") return `[resource ${part.uri}]`;
    if (part.type === "image" || part.type === "audio") return `[${part.type}: ${part.mimeType}]`;
    return `[${part.type}]`;
  });
  if (parts.length === 0 && result.structuredContent) parts.push(JSON.stringify(result.structuredContent, null, 2));
  return parts.join("\n") || "(no output)";
}

function clip(text: string): string {
  return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}
