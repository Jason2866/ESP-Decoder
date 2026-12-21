/**
 * Lets an AI agent start the MCP server through the stdio bridge
 * (dist/mcpBridge.js). The bridge writes a start request file; every ESP
 * Decoder window polls for requests that lie inside one of its workspace
 * folders, asks the user (esp-decoder.mcp.agentStart), and starts the server.
 *
 * If no window claims the request, the bridge opens
 * vscode://jason2866.esp-decoder/startMcp?workspace=… — the handler here opens
 * the project folder in a new window, whose own poll then handles the request.
 */

import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
  espDecoderHome,
  isClaimedByLiveHost,
  isInsideWorkspace,
  listStartRequests,
  START_MCP_URI_PATH,
  updateStartRequest,
  type StartRequest,
} from './mcpDiscovery';

export type AgentStartPolicy = 'ask' | 'always' | 'never';

export const REQUEST_POLL_INTERVAL_MS = 1000;
export const BRIDGE_FILE_NAME = 'mcp-bridge.js';

export interface AgentStartDeps {
  log: vscode.OutputChannel;
  getWorkspaceFolders(): string[];
  /** Enable the server for this window session and start it; resolves to an error message or undefined. */
  startForAgent(): Promise<string | undefined>;
  home?: string;
}

function getPolicy(): AgentStartPolicy {
  const value = vscode.workspace
    .getConfiguration('esp-decoder')
    .get<string>('mcp.agentStart', 'ask');
  return value === 'always' || value === 'never' ? value : 'ask';
}

export class AgentStartHandler implements vscode.Disposable {
  private readonly inFlight = new Set<string>();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly deps: AgentStartDeps) {}

  /** Begin polling for start requests (and handle any already pending). */
  start(intervalMs = REQUEST_POLL_INTERVAL_MS): void {
    void this.scan();
    this.timer = setInterval(() => void this.scan(), intervalMs);
  }

  dispose(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  private folderFor(workspace: string): string | undefined {
    return this.deps.getWorkspaceFolders().find((f) => isInsideWorkspace(workspace, f));
  }

  /** Handle all pending requests that belong to this window. */
  async scan(): Promise<void> {
    const pending = listStartRequests(this.deps.home).filter(
      (r) =>
        this.folderFor(r.workspace) &&
        (r.status === undefined ||
          r.status === 'pending' ||
          // Claimed by a window whose extension host has since exited: reclaim.
          ((r.status === 'prompting' || r.status === 'starting') && !isClaimedByLiveHost(r)))
    );
    await Promise.all(pending.map((r) => this.handle(r)));
  }

  /** Update only if the file still holds this request (another bridge may have replaced it). */
  private update(
    request: StartRequest,
    patch: Partial<Pick<StartRequest, 'status' | 'error' | 'claimedBy'>>
  ): void {
    try {
      updateStartRequest(request, patch, this.deps.home);
    } catch (err) {
      this.deps.log.appendLine(`[ESP Decoder] MCP: failed to update start request: ${err}`);
    }
  }

  async handle(request: StartRequest): Promise<void> {
    const key = `${request.workspace}\0${request.requestedAt}`;
    if (this.inFlight.has(key)) {
      return;
    }
    const folder = this.folderFor(request.workspace);
    if (!folder) {
      return;
    }
    this.inFlight.add(key);
    try {
      const policy = getPolicy();
      if (policy === 'never') {
        this.deps.log.appendLine('[ESP Decoder] MCP: agent start request denied (esp-decoder.mcp.agentStart = never)');
        this.update(request, { status: 'denied' });
        return;
      }
      if (policy === 'ask') {
        this.update(request, { status: 'prompting', claimedBy: process.pid });
        const allow = 'Allow';
        const always = 'Always Allow';
        const choice = await vscode.window.showInformationMessage(
          `An AI agent wants to start the ESP Decoder MCP server for "${path.basename(folder)}". ` +
            'It can read and write the serial port and flash firmware.',
          allow,
          always,
          'Deny'
        );
        if (choice === always) {
          await vscode.workspace
            .getConfiguration('esp-decoder')
            .update('mcp.agentStart', 'always', vscode.ConfigurationTarget.Workspace);
        } else if (choice !== allow) {
          this.deps.log.appendLine('[ESP Decoder] MCP: agent start request denied by user');
          this.update(request, { status: 'denied' });
          return;
        }
      }
      this.update(request, { status: 'starting', claimedBy: process.pid });
      this.deps.log.appendLine(`[ESP Decoder] MCP: starting server on agent request (${request.workspace})`);
      const error = await this.deps.startForAgent();
      if (error) {
        this.update(request, { status: 'failed', error });
      }
      // On success the bridge sees the discovery file and removes the request.
    } finally {
      this.inFlight.delete(key);
    }
  }

  /**
   * vscode://jason2866.esp-decoder/startMcp?workspace=<path>
   * Only acts on a matching pending request, so a bare link cannot start the
   * server or open folders.
   */
  async handleUri(uri: vscode.Uri): Promise<void> {
    if (uri.path !== START_MCP_URI_PATH) {
      return;
    }
    const params = new URLSearchParams(uri.query);
    const workspace = params.get('workspace');
    if (!workspace) {
      return;
    }
    // With a pid, act on exactly that bridge's request (a Cancel must not hit another one).
    const pidParam = params.get('pid');
    const pid = pidParam !== null ? Number(pidParam) : undefined;
    const request = listStartRequests(this.deps.home).find(
      (r) =>
        r.workspace === workspace &&
        (pid === undefined || r.pid === pid) &&
        r.status !== 'denied' &&
        r.status !== 'failed'
    );
    if (!request) {
      this.deps.log.appendLine(`[ESP Decoder] MCP: ignoring startMcp URI without a pending request (${workspace})`);
      return;
    }
    if (this.folderFor(workspace)) {
      await this.handle(request);
      return;
    }
    if (!fs.existsSync(workspace)) {
      this.update(request, { status: 'failed', error: `folder does not exist: ${workspace}` });
      return;
    }
    // This window does not have the project open: open it in a new window,
    // whose activation scan then claims the still-pending request.
    const open = 'Open Folder';
    const choice = await vscode.window.showInformationMessage(
      `An AI agent wants to use the ESP Decoder MCP server for "${workspace}", which is not open in this window.`,
      open,
      'Cancel'
    );
    if (choice !== open) {
      this.update(request, { status: 'denied' });
      return;
    }
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(workspace), {
      forceNewWindow: this.deps.getWorkspaceFolders().length > 0,
    });
  }
}

/** Copy the bundled bridge to a version-independent path (~/.esp-decoder/mcp-bridge.js). */
export function installBridge(extensionPath: string, home = espDecoderHome()): string | undefined {
  const source = path.join(extensionPath, 'dist', 'mcpBridge.js');
  const target = path.join(home, BRIDGE_FILE_NAME);
  try {
    const content = fs.readFileSync(source);
    let current: Buffer | undefined;
    try {
      current = fs.readFileSync(target);
    } catch {
      // not installed yet
    }
    if (!current || !current.equals(content)) {
      fs.mkdirSync(home, { recursive: true, mode: 0o700 });
      const tmp = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, content, { mode: 0o755 });
      fs.renameSync(tmp, target);
    }
    return target;
  } catch {
    return undefined;
  }
}

/** Shell command that registers the bridge with Claude Code. */
export function bridgeRegisterCommand(
  bridgePath: string,
  uriScheme: string,
  platform: NodeJS.Platform = process.platform
): string {
  let quoted = bridgePath;
  if (platform === 'win32') {
    // cmd.exe: quote whitespace and metacharacters such as & | < > ^ ( )
    quoted = /[\s&|<>^(),;=!]/.test(bridgePath) ? `"${bridgePath}"` : bridgePath;
  } else if (/[^\w@%+=:,./-]/.test(bridgePath)) {
    quoted = `'${bridgePath.replace(/'/g, `'\\''`)}'`;
  }
  const scheme = uriScheme && uriScheme !== 'vscode' ? ` --scheme ${uriScheme}` : '';
  return `claude mcp add esp-decoder -- node ${quoted}${scheme}`;
}
