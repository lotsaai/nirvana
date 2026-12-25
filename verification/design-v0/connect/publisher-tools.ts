import { mock } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

// Preloaded only in the real publishing child. Stop at the SDK boundary, before any model request.
type PiTool = { name: string; sourceInfo: { source: string } };

export type PublisherInventory = {
  sessionId: string | null;
  mode: string | null;
  allowDangerouslySkipPermissions?: boolean;
  violations: string[];
  provided: string[];
};

function observe(inventory: PublisherInventory): never {
  writeFileSync("tools.json", JSON.stringify(inventory));
  throw new Error("publisher tool inventory captured");
}

// Resolve from the adapter package and capture original SDK functions before mock.module replaces them.
const adapters = join(import.meta.dir, "../../../packages/agents/src");
const pi = Bun.resolveSync("@earendil-works/pi-coding-agent", adapters);
const claude = Bun.resolveSync("@anthropic-ai/claude-agent-sdk", adapters);
const {
  createAgentSession,
  createReadOnlyTools,
}: {
  createReadOnlyTools(cwd: string): { name: string }[];
  createAgentSession(options: object): Promise<{
    session: {
      sessionId: string;
      bindExtensions(options: { mode?: string }): Promise<void>;
      getActiveToolNames(): string[];
      getCallableToolNames(): string[];
      getAllTools(): PiTool[];
      prompt: () => Promise<void>;
    };
  }>;
} = await import(pi);
mock.module(pi, () => ({
  async createAgentSession(options: object) {
    const result = await createAgentSession(options);
    const { session } = result;
    let mode: string | null = null;
    const bind = session.bindExtensions.bind(session);
    session.bindExtensions = (settings) => {
      mode = settings.mode ?? null;
      return bind(settings);
    };
    session.prompt = async () => {
      const readonly = createReadOnlyTools(process.cwd()).map((tool) => tool.name);
      const definitions = session.getAllTools();
      const violations = [];
      const provided = [];
      for (const name of new Set([...session.getActiveToolNames(), ...session.getCallableToolNames()])) {
        const source = definitions.find((tool) => tool.name === name)?.sourceInfo.source;
        if (!source) violations.push(`unidentified tool: ${name}`);
        else if (source !== "builtin") provided.push(name);
        else if (!readonly.includes(name)) violations.push(name);
      }
      observe({ sessionId: session.sessionId, mode, violations, provided });
    };
    return result;
  },
}));

type Server = { tools?: { name: string }[] };
const servers = new Map<object, string[]>();
const { createSdkMcpServer }: { createSdkMcpServer(settings: Server): object } = await import(claude);
mock.module(claude, () => ({
  createSdkMcpServer(settings: Server) {
    const server = createSdkMcpServer(settings);
    servers.set(server, settings.tools?.map((tool) => tool.name) ?? []);
    return server;
  },
  query({
    options,
  }: {
    options: {
      resume?: string;
      permissionMode?: string;
      allowDangerouslySkipPermissions?: boolean;
      tools?: string[] | { preset: string };
      mcpServers?: Record<string, object>;
      strictMcpConfig?: boolean;
    };
  }) {
    const violations = Array.isArray(options.tools)
      ? options.tools.filter((name) => /^(?:Bash|Shell|PowerShell|Edit|Write|NotebookEdit)(?:[(]|$)/iu.test(name))
      : ["unrestricted built-ins"];
    const provided = [];
    if (!options.strictMcpConfig) violations.push("uninspected inherited MCP servers");
    for (const server of Object.values(options.mcpServers ?? {})) {
      const registered = servers.get(server);
      if (registered) provided.push(...registered);
      else violations.push("uninspected MCP server");
    }
    observe({
      sessionId: options.resume ?? null,
      mode: options.permissionMode ?? null,
      allowDangerouslySkipPermissions: options.allowDangerouslySkipPermissions === true,
      violations,
      provided,
    });
  },
}));
