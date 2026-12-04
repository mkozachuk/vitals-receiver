import fs from "node:fs";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { loadConfig, sourceSettings } from "./config.js";
import { callTool, createContext, listTools, openReadOnly, type ToolContext } from "./mcp-tools.js";

/**
 * `npm run -s mcp -- --db <path>` -- a read-only MCP server over stdio.
 *
 * The client spawns this process and talks newline-delimited JSON-RPC 2.0 on
 * stdin/stdout. There is no listener and no port, so there is nothing to
 * authenticate: whoever can spawn it can already read the store file as the
 * same user. stdout carries protocol messages only; every log line goes to
 * stderr. Closing stdin ends the process with exit 0.
 *
 * Store path: `--db <path>`, else VITALS_DB, else the default from config.ts.
 */

export const LATEST_PROTOCOL_VERSION = "2025-11-25";
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];

export const PARSE_ERROR = -32700;
export const INVALID_REQUEST = -32600;
export const METHOD_NOT_FOUND = -32601;
export const INVALID_PARAMS = -32602;

type Id = string | number | null;

function serverVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export function resolveDbPath(argv: string[], env: NodeJS.ProcessEnv = process.env): string {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    if (arg === "--db" && argv[i + 1] !== undefined) return argv[i + 1] as string;
    if (arg.startsWith("--db=")) return arg.slice("--db=".length);
  }
  if (env.VITALS_DB !== undefined && env.VITALS_DB !== "") return env.VITALS_DB;
  return loadConfig(env).dbPath;
}

const reply = (id: Id, result: unknown): object => ({ jsonrpc: "2.0", id, result });
const failure = (id: Id, code: number, message: string): object => ({ jsonrpc: "2.0", id, error: { code, message } });

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** One inbound line -> the reply to write, or null when nothing is owed (notifications, blanks). */
export function handleLine(ctx: ToolContext, line: string): object | null {
  if (line.trim() === "") return null;
  let msg: unknown;
  try {
    msg = JSON.parse(line);
  } catch {
    return failure(null, PARSE_ERROR, "Parse error");
  }
  if (!isRecord(msg)) return failure(null, INVALID_REQUEST, "Invalid Request: expected one JSON-RPC object");
  const hasId = "id" in msg;
  const id = msg.id;
  if (hasId && typeof id !== "string" && typeof id !== "number") {
    return failure(null, INVALID_REQUEST, "Invalid Request: id must be a string or a number");
  }
  // A response to a request we never sent: nothing to answer.
  if (typeof msg.method !== "string" && ("result" in msg || "error" in msg)) return null;
  if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    return hasId ? failure(id as Id, INVALID_REQUEST, "Invalid Request") : null;
  }
  // Notifications (notifications/initialized, cancelled, anything else) are never answered.
  if (!hasId) return null;
  const rid = id as string | number;
  const params = isRecord(msg.params) ? msg.params : {};

  switch (msg.method) {
    case "initialize": {
      const asked = params.protocolVersion;
      const protocolVersion =
        typeof asked === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(asked) ? asked : LATEST_PROTOCOL_VERSION;
      return reply(rid, {
        protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "vitals", title: "vitals (read-only)", version: serverVersion() },
        instructions: "Read-only health data from a vitals store. Every tool is bounded; read truncated and next_start.",
      });
    }
    case "ping":
      return reply(rid, {});
    case "tools/list":
      return reply(rid, { tools: listTools() });
    case "tools/call": {
      if (typeof params.name !== "string") return failure(rid, INVALID_PARAMS, "Invalid params: name is required");
      const result = callTool(ctx, params.name, params.arguments);
      if (result === undefined) return failure(rid, INVALID_PARAMS, `Unknown tool: ${params.name}`);
      return reply(rid, result);
    }
    default:
      return failure(rid, METHOD_NOT_FOUND, `Method not found: ${msg.method}`);
  }
}

function log(line: string): void {
  process.stderr.write(`vitals mcp: ${line}\n`);
}

export function main(argv: string[] = process.argv.slice(2)): void {
  let dbPath: string;
  try {
    dbPath = resolveDbPath(argv);
  } catch (error) {
    log(`cannot resolve the store path: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
    return;
  }
  let ctx: ToolContext;
  try {
    const db = openReadOnly(dbPath);
    try {
      ctx = createContext(db, sourceSettings(process.env));
    } catch (error) {
      db.close();
      throw error;
    }
  } catch (error) {
    log(`cannot open the store read-only at ${dbPath}: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
    return;
  }
  log(`store opened read-only; serving ${listTools().length} tools on stdio`);

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false });
  rl.on("line", (line) => {
    const out = handleLine(ctx, line);
    if (out !== null) process.stdout.write(`${JSON.stringify(out)}\n`);
  });
  // stdin closed: release the handle and let the event loop end (exit 0)
  // once stdout has drained.
  rl.on("close", () => {
    ctx.db.close();
  });
}

/** True when this file is the process entry. Compared by real path: a client
 *  config naming the entry through a symlink (macOS /tmp is one) still runs it. */
function isEntry(): boolean {
  const argv1 = process.argv[1];
  if (argv1 === undefined) return false;
  try {
    return fs.realpathSync(argv1) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntry()) main();
