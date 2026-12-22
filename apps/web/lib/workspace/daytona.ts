import { Daytona, type Sandbox } from "@daytonaio/sdk";
import type {
  WorkspaceProvider,
  WorkspaceInfo,
  ExecOpts,
  ExecResult,
} from "./types";

/** Home of the default Daytona sandbox user (`daytona`). */
const HOME_PATH = "/home/daytona";
export const WORKSPACE_PATH = `${HOME_PATH}/workspace`;
/** Port the mcp-use server listens on inside the sandbox. */
const MCP_PORT = 3109;
// Fallback clone source when no snapshot is configured; override with DAYTONA_REPO_URL.
const REPO_URL =
  process.env.DAYTONA_REPO_URL ?? "https://github.com/CopilotKit/CopilotKit";
const SNAPSHOT = process.env.DAYTONA_SNAPSHOT?.trim() || undefined;
// Hard sandbox lifetime (wall clock), matching the previous E2B 60-minute timeout.
const SANDBOX_TTL_MINUTES = 60;
const DEFAULT_EXEC_TIMEOUT_MS = 60_000;

/** Single-quote a string for safe use inside `sh -c`. */
function shQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export class DaytonaWorkspaceProvider implements WorkspaceProvider {
  private _client: Daytona | null = null;

  /** Created lazily so importing this module never requires credentials (e.g. during `next build`). */
  private get client(): Daytona {
    if (!this._client) {
      this._client = new Daytona({
        apiKey: process.env.DAYTONA_API_KEY,
        apiUrl: process.env.DAYTONA_API_URL ?? "https://app.daytona.io/api",
      });
    }
    return this._client;
  }

  async provision(_name: string): Promise<WorkspaceInfo> {
    if (!SNAPSHOT && !REPO_URL) {
      throw new Error(
        "Set DAYTONA_SNAPSHOT (recommended) or DAYTONA_REPO_URL in your .env.",
      );
    }

    // public: true → preview links (the MCP endpoint) work without a preview token.
    const sandbox = await this.client.create({
      language: "typescript",
      public: true,
      ttlMinutes: SANDBOX_TTL_MINUTES,
      ...(SNAPSHOT ? { snapshot: SNAPSHOT } : {}),
    });

    try {
      if (SNAPSHOT) {
        // Snapshot has the workspace + deps baked in. Start the server only if
        // the image did not already start it on boot.
        const health = await this._run(
          sandbox,
          `curl -sf -o /dev/null http://localhost:${MCP_PORT}/mcp -X POST -H 'Content-Type: application/json' -d '{}'`,
          undefined,
          10_000,
        );
        if (health.exitCode !== 0) {
          await this._runBackground(sandbox, "npm run dev", WORKSPACE_PATH);
          await new Promise((r) => setTimeout(r, 10_000));
        }
      } else {
        // No snapshot — full cold start: clone + install (~60-90s)
        const clone = await this._run(
          sandbox,
          `git clone --depth 1 ${REPO_URL} ${WORKSPACE_PATH}`,
          undefined,
          2 * 60_000,
        );
        if (clone.exitCode !== 0) {
          throw new Error(
            `git clone failed (exit ${clone.exitCode}): ${clone.stdout}`,
          );
        }

        const install = await this._run(
          sandbox,
          `npm install --no-audit --no-fund --prefer-offline`,
          WORKSPACE_PATH,
          15 * 60_000,
        );
        if (install.exitCode !== 0) {
          throw new Error(
            `npm install failed (exit ${install.exitCode}): ${install.stdout}`,
          );
        }

        // Start dev server in background and wait for it to come up
        await this._runBackground(sandbox, "npm run dev", WORKSPACE_PATH);
        await new Promise((r) => setTimeout(r, 10_000));
      }

      const endpoint = await this._getMcpEndpoint(sandbox);

      return {
        workspaceId: sandbox.id,
        endpoint,
        status: "running",
        path: WORKSPACE_PATH,
      };
    } catch (error) {
      // The caller never receives this workspace, so do not leave it billed/running.
      await sandbox.delete().catch(() => {});
      throw error;
    }
  }

  async getInfo(workspaceId: string): Promise<WorkspaceInfo> {
    const sandbox = await this._connect(workspaceId);
    const endpoint = await this._getMcpEndpoint(sandbox);
    return { workspaceId, endpoint, status: "running", path: WORKSPACE_PATH };
  }

  async stop(workspaceId: string): Promise<void> {
    const sandbox = await this.client.get(workspaceId);
    await sandbox.delete();
  }

  async readFile(workspaceId: string, path: string): Promise<string> {
    const sandbox = await this._connect(workspaceId);
    const buf = await sandbox.fs.downloadFile(this._fullPath(path));
    return buf.toString("utf8");
  }

  async writeFile(
    workspaceId: string,
    path: string,
    content: string,
  ): Promise<void> {
    const sandbox = await this._connect(workspaceId);
    const full = this._fullPath(path);
    // Ensure parent directory exists
    const dir = full.substring(0, full.lastIndexOf("/"));
    await this._run(sandbox, `mkdir -p ${shQuote(dir)}`, undefined, 10_000);
    await sandbox.fs.uploadFile(Buffer.from(content, "utf8"), full);
  }

  async editFile(
    workspaceId: string,
    path: string,
    search: string,
    replace: string,
  ): Promise<void> {
    const sandbox = await this._connect(workspaceId);
    const full = this._fullPath(path);
    const content = (await sandbox.fs.downloadFile(full)).toString("utf8");
    if (!content.includes(search)) {
      throw new Error(
        `Search string not found in "${path}". Make sure the search string matches exactly.`,
      );
    }
    await sandbox.fs.uploadFile(
      Buffer.from(content.replace(search, replace), "utf8"),
      full,
    );
  }

  async exec(
    workspaceId: string,
    cmd: string,
    opts?: ExecOpts,
  ): Promise<ExecResult> {
    const sandbox = await this._connect(workspaceId);
    const cwd = opts?.cwd ?? WORKSPACE_PATH;

    if (opts?.background) {
      await this._runBackground(sandbox, cmd, cwd);
      return { stdout: "", stderr: "", exitCode: 0, background: true };
    }

    return this._run(
      sandbox,
      cmd,
      cwd,
      opts?.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
    );
  }

  async downloadArchive(workspaceId: string): Promise<Buffer> {
    const sandbox = await this._connect(workspaceId);
    // Exclude runtime folders from the archive without changing the live sandbox.
    const archive = await this._run(
      sandbox,
      `cd ${HOME_PATH} && rm -f workspace.tar.gz workspace.zip && tar --exclude=workspace/node_modules --exclude=workspace/dist --exclude=workspace/.agent -czf workspace.tar.gz workspace`,
      undefined,
      5 * 60_000,
    );
    if (archive.exitCode !== 0) {
      throw new Error(
        `Archive failed (exit ${archive.exitCode}): ${archive.stdout || "is tar available?"}`,
      );
    }
    return sandbox.fs.downloadFile(`${HOME_PATH}/workspace.tar.gz`);
  }

  // ── helpers ────────────────────────────────────────────────────────────────

  /** Fetch a sandbox, starting it again if Daytona auto-stopped it while idle. */
  private async _connect(workspaceId: string): Promise<Sandbox> {
    const sandbox = await this.client.get(workspaceId);
    const state = String(sandbox.state ?? "");
    if (state === "stopped" || state === "archived") {
      await sandbox.start();
    }
    return sandbox;
  }

  /**
   * Run a foreground command through `sh -c` (so pipes, `&&`, `$(...)` and
   * redirects always work). Daytona returns combined output in `result` and has
   * no separate stderr, so `stderr` is always empty.
   */
  private async _run(
    sandbox: Sandbox,
    cmd: string,
    cwd: string | undefined,
    timeoutMs: number,
  ): Promise<ExecResult> {
    const res = await sandbox.process.executeCommand(
      `sh -c ${shQuote(cmd)}`,
      cwd,
      undefined,
      Math.max(1, Math.ceil(timeoutMs / 1000)),
    );
    return {
      stdout: res.result ?? "",
      stderr: "",
      exitCode: res.exitCode ?? 0,
    };
  }

  /**
   * Daytona's executeCommand has no background flag: detach with nohup + `&`.
   * The command runs in its own `sh -c` so any redirects inside it (e.g.
   * `> /tmp/dev.log`) still apply; everything else goes to /tmp/bg.log.
   */
  private async _runBackground(
    sandbox: Sandbox,
    cmd: string,
    cwd: string,
  ): Promise<void> {
    await sandbox.process.executeCommand(
      `sh -c ${shQuote(`cd ${shQuote(cwd)} && nohup sh -c ${shQuote(cmd)} > /tmp/bg.log 2>&1 < /dev/null &`)}`,
      undefined,
      undefined,
      15,
    );
  }

  private async _getMcpEndpoint(sandbox: Sandbox): Promise<string> {
    const preview = await sandbox.getPreviewLink(MCP_PORT);
    return `${preview.url.replace(/\/+$/, "")}/mcp`;
  }

  private _fullPath(relativePath: string): string {
    // Strip leading slash if present, then join
    const clean = relativePath.replace(/^\//, "");
    return `${WORKSPACE_PATH}/${clean}`;
  }
}
