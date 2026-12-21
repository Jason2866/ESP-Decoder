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
  /** Bridge process id — together with `workspace` it names the request file. */
  pid: number;
  /** When the bridge stops waiting (defaults to requestedAt + START_REQUEST_MAX_AGE_MS). */
  expiresAt?: number;
  /** Set by the window that claimed the request; absent = pending. */
  status?: StartRequestStatus;
  /** Extension host pid that claimed the request (prompting/starting). */
  claimedBy?: number;
  /** Reason when status is 'failed'. */
  error?: string;
}

/** Default lifetime of a start request when it carries no `expiresAt`. */
export const START_REQUEST_MAX_AGE_MS = 5 * 60_000;
/** Upper bound for a bridge's startup wait (and thus a request's lifetime). */
export const START_REQUEST_MAX_LIFETIME_MS = 60 * 60_000;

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
  // Strip a trailing separator, but never from a root ('/' or 'C:\\').
  while (
    resolved !== path.parse(resolved).root &&
    (resolved.endsWith('/') || resolved.endsWith('\\'))
  ) {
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

/** Identifies one bridge's request. */
export type StartRequestOwner = Pick<StartRequest, 'workspace' | 'pid' | 'requestedAt'>;

/**
 * One file per bridge process (`<workspace-key>-<pid>.json`), so concurrent
 * bridges for the same project never overwrite each other's request.
 */
export function startRequestFile(owner: Pick<StartRequest, 'workspace' | 'pid'>, home?: string): string {
  return path.join(requestsDir(home), `${workspaceKey(owner.workspace)}-${owner.pid}.json`);
}

export function writeStartRequest(request: StartRequest, home?: string): void {
  writeJsonAtomic(startRequestFile(request, home), request);
}

function isFresh(request: StartRequest, now: number): boolean {
  const expiresAt = typeof request.expiresAt === 'number'
    ? Math.min(request.expiresAt, request.requestedAt + START_REQUEST_MAX_LIFETIME_MS)
    : request.requestedAt + START_REQUEST_MAX_AGE_MS;
  return now <= expiresAt && request.requestedAt <= now + 60_000;
}

function isValidRequest(request: StartRequest | undefined): request is StartRequest {
  return (
    !!request &&
    typeof request.workspace === 'string' &&
    typeof request.requestedAt === 'number' &&
    typeof request.pid === 'number'
  );
}

function isOwnedBy(request: StartRequest, owner: StartRequestOwner): boolean {
  return (
    request.pid === owner.pid &&
    request.requestedAt === owner.requestedAt &&
    sameWorkspace(request.workspace, owner.workspace)
  );
}

/** Read the caller's own request if it is still fresh. */
export function readStartRequest(
  owner: StartRequestOwner,
  home?: string,
  now = Date.now()
): StartRequest | undefined {
  const request = readJson<StartRequest>(startRequestFile(owner, home));
  return isValidRequest(request) && isOwnedBy(request, owner) && isFresh(request, now) ? request : undefined;
}

/** Remove the caller's own request (no-op if it was already replaced or removed). */
export function removeStartRequest(owner: StartRequestOwner, home?: string): void {
  removeIf<StartRequest>(startRequestFile(owner, home), (r) => isValidRequest(r) && isOwnedBy(r, owner));
}

/**
 * Update a request if its file still holds that same request. Returns whether
 * it was written. Only the extension updates and only the owning bridge
 * removes, so the remaining race is a bridge giving up concurrently — the
 * rewritten file then belongs to a dead pid or is expired and is swept by
 * {@link listStartRequests}.
 */
export function updateStartRequest(
  request: StartRequestOwner,
  patch: Partial<Pick<StartRequest, 'status' | 'error' | 'claimedBy'>>,
  home?: string
): boolean {
  const current = readJson<StartRequest>(startRequestFile(request, home));
  if (!isValidRequest(current) || !isOwnedBy(current, request)) {
    return false;
  }
  writeStartRequest({ ...current, ...patch }, home);
  return true;
}

/** True while a live window is handling the request (prompt open or starting). */
export function isClaimedByLiveHost(request: StartRequest): boolean {
  return (
    (request.status === 'prompting' || request.status === 'starting') &&
    request.claimedBy !== undefined &&
    isProcessAlive(request.claimedBy)
  );
}

/**
 * All fresh requests of live bridges (any workspace). Expired requests and
 * those of exited bridges are deleted on the way.
 */
export function listStartRequests(home?: string, now = Date.now()): StartRequest[] {
  const dir = requestsDir(home);
  let files: string[];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
  } catch {
    return [];
  }
  const requests: StartRequest[] = [];
  for (const file of files) {
    const full = path.join(dir, file);
    const request = readJson<StartRequest>(full);
    if (!isValidRequest(request)) {
      continue; // possibly mid-write by another process; never delete blindly
    }
    if (!isFresh(request, now) || !isProcessAlive(request.pid)) {
      removeIf<StartRequest>(full, (r) => isValidRequest(r) && isOwnedBy(r, request));
      continue;
    }
    requests.push(request);
  }
  return requests;
}

/** Port of an http(s) URL, honouring the protocol default when omitted. */
export function urlPort(url: string): number {
  const u = new URL(url);
  return u.port ? Number(u.port) : u.protocol === 'https:' ? 443 : 80;
}

/** vscode://jason2866.esp-decoder/startMcp?workspace=… (scheme: vscode, vscode-insiders, cursor, …). */
export function startMcpUri(scheme: string, workspace: string, pid?: number): string {
  // pid names the bridge's own request: several bridges may wait for one workspace.
  const owner = pid !== undefined ? `&pid=${pid}` : '';
  return `${scheme}://${EXTENSION_ID}${START_MCP_URI_PATH}?workspace=${encodeURIComponent(workspace)}${owner}`;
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
