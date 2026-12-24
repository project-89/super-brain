import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import type { ModelPort, ModelRequest, ModelResult } from "./types.js";

export interface ClaudeCliOptions {
  readonly model: string;
  readonly executable?: string;
  readonly timeoutMs?: number;
}

/** Uses the machine's existing Claude Code sign-in. No tools, MCP servers, hooks or project files are loaded. */
export class ClaudeCli implements ModelPort {
  readonly id: string;
  constructor(private readonly options: ClaudeCliOptions) { this.id = `claude-cli/${options.model}`; }

  async generate(request: ModelRequest): Promise<ModelResult> {
    const args = [
      "-p", "--safe-mode", "--strict-mcp-config", "--tools", "", "--no-session-persistence",
      "--output-format", "json", "--model", this.options.model,
      "--system-prompt", request.system, "--json-schema", JSON.stringify(request.jsonSchema),
    ];
    const stdout = await this.exec(args, request.input);
    let reply: { is_error?: boolean; result?: string; structured_output?: unknown; total_cost_usd?: number };
    try { reply = JSON.parse(stdout) as typeof reply; }
    catch { throw new Error(`claude returned output that is not JSON: ${stdout.slice(0, 300)}`); }
    if (reply.is_error === true || reply.structured_output === undefined) {
      throw new Error(`claude returned no structured output: ${(reply.result ?? "").slice(0, 300)}`);
    }
    return { output: reply.structured_output, ...(reply.total_cost_usd === undefined ? {} : { costUsd: reply.total_cost_usd }) };
  }

  private exec(args: readonly string[], input: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn(this.options.executable ?? "claude", [...args], {
        cwd: tmpdir(), stdio: ["pipe", "pipe", "pipe"], timeout: this.options.timeoutMs ?? 600_000,
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
      child.on("error", reject);
      child.on("close", (code, signal) => {
        if (code === 0) resolve(stdout);
        else reject(new Error(`claude exited with ${signal ?? code}: ${(stderr || stdout).slice(0, 500)}`));
      });
      // The child may exit before reading; its exit status carries the real error.
      child.stdin.on("error", () => {});
      child.stdin.end(input);
    });
  }
}
