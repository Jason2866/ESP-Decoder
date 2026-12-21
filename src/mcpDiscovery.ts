/**
 * Rendezvous between the MCP stdio bridge (spawned by an AI agent) and the
 * MCP HTTP server running inside a VS Code window.
 *
 * Shared by the extension and the standalone bridge — must not import vscode.
 *
 * Layout (base dir: $ESP_DECODER_HOME or ~/.esp-decoder):
 *   mcp/servers/<key>.json   — written by a window whose MCP server listens
 *   mcp/requests/<key>.json  — written by the bridge to ask for a start
 * where <key> is a hash of the normalized workspace path.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

export interface ServerDiscovery {
  workspace: string;
  port: number;
  pid: number;
  url: string;
}

export type StartRequestStatus = 'pending' | 'prompting' | 'starting' | 'denied' | 'failed';

export interface StartRequest {
  /** Agent working directory; a window accepts it when it lies inside one of its folders. */
  workspace: string;
  requestedAt: number;
  /** Bridge process id. */
  pid: number;
  /** Set by the window that claimed the request; absent = pending. */
  status?: StartRequestStatus;
  /** Reason when status is 'failed'. */
  error?: string;
}

/** Start requests older than this are ignored (the bridge has given up). */
export const START_REQUEST_MAX_AGE_MS = 5 * 60_000;

export const EXTENSION_ID = 'jason2866.esp-decoder';
export const START_MCP_URI_PATH = '/startMcp';

export function espDecoderHome(): string {
  return process.env.ESP_DECODER_HOME || path.join(os.homedir(), '.esp-decoder');
}

export function serversDir(home = espDecoderHome()): string {
  return path.join(home, 'mcp', 'servers');
}

export function requestsDir(home = espDecoderHome()): string {
  return path.join(home, 'mcp', 'requests');
}

/**
 * Resolve symlinks of the deepest existing ancestor and re-append the rest,
 * so existing and not-yet-existing paths normalize consistently
 * (e.g. macOS /var → /private/var).
 */
function realpathOfExistingPrefix(p: string): string {
  const rest: string[] = [];
  let current = p;
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...rest);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) {
        return p;
      }
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
}

/** Normalize a workspace path for comparison (case-insensitive on macOS/Windows). */
export function normalizeWorkspacePath(p: string, platform: NodeJS.Platform = process.platform): string {
  let resolved = realpathOfExistingPrefix(path.resolve(p));
  if (resolved.length > 1 && (resolved.endsWith('/') || resolved.endsWith('\\'))) {
    resolved = resolved.slice(0, -1);
  }
  return platform === 'darwin' || platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function workspaceKey(workspace: string): string {
  return crypto.createHash('sha256').update(normalizeWorkspacePath(workspace)).digest('hex').slice(0, 32);
}

export function sameWorkspace(a: string, b: string): boolean {
  return normalizeWorkspacePath(a) === normalizeWorkspacePath(b);
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

function removeIf<T>(file: string, predicate: (value: T) => boolean): void {
  const value = readJson<T>(file);
  if (value !== undefined && !predicate(value)) {
    return;
  }
  try {
    fs.unlinkSync(file);
  } catch {
    // already gone
  }
}

// ---------------------------------------------------------------------------
// Server discovery (written by the extension)
// ---------------------------------------------------------------------------

export function writeServerDiscovery(entry: ServerDiscovery, home?: string): void {
  writeJsonAtomic(path.join(serversDir(home), `${workspaceKey(entry.workspace)}.json`), entry);
}

/** Remove the discovery file, but only if it still belongs to `pid`. */
export function removeServerDiscovery(workspace: string, pid: number, home?: string): void {
  removeIf<ServerDiscovery>(
    path.join(serversDir(home), `${workspaceKey(workspace)}.json`),
    (entry) => entry.pid === pid
  );
}

/** Read the live server entry for exactly this workspace; stale entries are ignored. */
export function readServerDiscovery(workspace: string, home?: string): ServerDiscovery | undefined {
  const entry = readJson<ServerDiscovery>(path.join(serversDir(home), `${workspaceKey(workspace)}.json`));
  if (
    !entry ||
    typeof entry.port !== 'number' ||
    typeof entry.url !== 'string' ||
    !sameWorkspace(entry.workspace, workspace) ||
    !isProcessAlive(entry.pid)
  ) {
    return undefined;
  }
  return entry;
}

/**
 * Find the server for `startDir` or the nearest ancestor that is a workspace
 * with a running server (an agent often runs in a sub-folder of the project).
 */
export function findServerDiscovery(
  startDir: string,
  home?: string
): ServerDiscovery | undefined {
  let dir = path.resolve(startDir);
  try {
    // Walk the real ancestors: a symlinked cwd may live outside the project tree.
    dir = fs.realpathSync.native(dir);
  } catch {
    // keep the resolved path when it does not exist
  }
  for (;;) {
    const entry = readServerDiscovery(dir, home);
    if (entry) {
      return entry;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      return undefined;
    }
    dir = parent;
  }
}

// ---------------------------------------------------------------------------
// Start requests (written by the bridge)
// ---------------------------------------------------------------------------

export function startRequestFile(workspace: string, home?: string): string {
  return path.join(requestsDir(home), `${workspaceKey(workspace)}.json`);
}

export function writeStartRequest(request: StartRequest, home?: string): void {
  writeJsonAtomic(startRequestFile(request.workspace, home), request);
}

/** Read a pending, still-fresh request for this workspace. */
export function readStartRequest(
  workspace: string,
  home?: string,
  now = Date.now()
): StartRequest | undefined {
  const request = readJson<StartRequest>(startRequestFile(workspace, home));
  if (
    !request ||
    typeof request.requestedAt !== 'number' ||
    !sameWorkspace(request.workspace, workspace) ||
    now - request.requestedAt > START_REQUEST_MAX_AGE_MS ||
    request.requestedAt > now + 60_000
  ) {
    return undefined;
  }
  return request;
}

/** Identifies one bridge's request (several bridges may share a workspace file). */
export type StartRequestOwner = Pick<StartRequest, 'pid' | 'requestedAt'>;

function isOwnedBy(request: StartRequest, owner: StartRequestOwner): boolean {
  return request.pid === owner.pid && request.requestedAt === owner.requestedAt;
}

/** Remove the request; with `owner`, only if it still belongs to that bridge. */
export function removeStartRequest(workspace: string, home?: string, owner?: StartRequestOwner): void {
  removeIf<StartRequest>(startRequestFile(workspace, home), (r) => !owner || isOwnedBy(r, owner));
}

/**
 * Update a request only if the file still holds that same request — another
 * bridge may have replaced it meanwhile. Returns whether it was written.
 */
export function updateStartRequest(
  request: StartRequest,
  patch: Partial<Pick<StartRequest, 'status' | 'error'>>,
  home?: string
): boolean {
  const current = readJson<StartRequest>(startRequestFile(request.workspace, home));
  if (!current || !isOwnedBy(current, request)) {
    return false;
  }
  writeStartRequest({ ...current, ...patch }, home);
  return true;
}

/** vscode://jason2866.esp-decoder/startMcp?workspace=… (scheme: vscode, vscode-insiders, cursor, …). */
export function startMcpUri(scheme: string, workspace: string): string {
  return `${scheme}://${EXTENSION_ID}${START_MCP_URI_PATH}?workspace=${encodeURIComponent(workspace)}`;
}

/** True when `child` equals `folder` or lies inside it. */
export function isInsideWorkspace(child: string, folder: string): boolean {
  const c = normalizeWorkspacePath(child);
  const f = normalizeWorkspacePath(folder);
  if (c === f) {
    return true;
  }
  const rel = path.relative(f, c);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** All fresh start requests (any workspace). */
export function listStartRequests(home?: string, now = Date.now()): StartRequest[] {
  let files: string[];
  try {
    files = fs.readdirSync(requestsDir(home)).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const requests: StartRequest[] = [];
  for (const file of files) {
    const request = readJson<StartRequest>(path.join(requestsDir(home), file));
    if (request && typeof request.workspace === 'string') {
      const fresh = readStartRequest(request.workspace, home, now);
      if (fresh) {
        requests.push(fresh);
      }
    }
  }
  return requests;
}
