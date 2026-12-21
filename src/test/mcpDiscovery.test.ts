/**
 * Tests for the bridge ⇄ extension rendezvous files (mcpDiscovery).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  findServerDiscovery,
  isInsideWorkspace,
  isProcessAlive,
  listStartRequests,
  normalizeWorkspacePath,
  readServerDiscovery,
  readStartRequest,
  removeServerDiscovery,
  removeStartRequest,
  sameWorkspace,
  serversDir,
  startMcpUri,
  START_REQUEST_MAX_AGE_MS,
  START_REQUEST_MAX_LIFETIME_MS,
  isClaimedByLiveHost,
  requestsDir,
  urlPort,
  updateStartRequest,
  workspaceKey,
  writeServerDiscovery,
  writeStartRequest,
} from '../mcpDiscovery.js';

let tmp: string;
let home: string;
let ws: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'esp-mcp-disc-'));
  home = path.join(tmp, 'home');
  ws = path.join(tmp, 'project');
  fs.mkdirSync(path.join(ws, 'src', 'deep'), { recursive: true });
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function entry(workspace = ws, pid = process.pid) {
  return { workspace, port: 40000, pid, url: 'http://127.0.0.1:40000/mcp' };
}

describe('workspace paths', () => {
  it('normalizes trailing separators, symlinks and (on macOS/Windows) case', () => {
    expect(normalizeWorkspacePath(ws + path.sep)).toBe(normalizeWorkspacePath(ws));
    expect(normalizeWorkspacePath('/A/B', 'darwin')).toBe(normalizeWorkspacePath('/a/b', 'darwin'));
    expect(normalizeWorkspacePath('/A/B', 'linux')).not.toBe(normalizeWorkspacePath('/a/b', 'linux'));

    const link = path.join(tmp, 'link');
    // 'junction' needs no privilege on Windows; ignored elsewhere.
    fs.symlinkSync(ws, link, 'junction');
    expect(sameWorkspace(link, ws)).toBe(true);
    expect(workspaceKey(link)).toBe(workspaceKey(ws));
  });

  it('keeps the separator of a root path', () => {
    if (process.platform === 'win32') {
      // path.resolve('/') is the root of the current drive on Windows.
      expect(normalizeWorkspacePath('C:\\')).toBe('c:\\');
      expect(isInsideWorkspace('C:\\project', 'C:\\')).toBe(true);
    } else {
      expect(normalizeWorkspacePath('/', 'linux')).toBe('/');
      expect(isInsideWorkspace('/project', '/')).toBe(true);
    }
  });

  it('detects paths inside a workspace folder', () => {
    expect(isInsideWorkspace(ws, ws)).toBe(true);
    expect(isInsideWorkspace(path.join(ws, 'src', 'deep'), ws)).toBe(true);
    expect(isInsideWorkspace(tmp, ws)).toBe(false);
    expect(isInsideWorkspace(ws + '-other', ws)).toBe(false);
    // Names that merely start with two dots are inside, '..' components are not.
    expect(isInsideWorkspace(path.join(ws, '..build'), ws)).toBe(true);
    expect(isInsideWorkspace(path.join(ws, '..', 'x'), ws)).toBe(false);
  });

  it('builds the start URI with an encoded workspace', () => {
    expect(startMcpUri('vscode', '/a b/c&d')).toBe(
      'vscode://jason2866.esp-decoder/startMcp?workspace=%2Fa%20b%2Fc%26d'
    );
    expect(startMcpUri('vscode', '/p', 42)).toBe(
      'vscode://jason2866.esp-decoder/startMcp?workspace=%2Fp&pid=42'
    );
  });
});

describe('server discovery', () => {
  it('round-trips an entry and writes it privately', () => {
    writeServerDiscovery(entry(), home);
    expect(readServerDiscovery(ws, home)).toEqual(entry());
    const file = path.join(serversDir(home), `${workspaceKey(ws)}.json`);
    if (process.platform !== 'win32') {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    }
  });

  it('ignores entries of dead processes', () => {
    writeServerDiscovery(entry(ws, 2 ** 30), home);
    expect(isProcessAlive(2 ** 30)).toBe(false);
    expect(readServerDiscovery(ws, home)).toBeUndefined();
  });

  it('ignores corrupt files', () => {
    writeServerDiscovery(entry(), home);
    fs.writeFileSync(path.join(serversDir(home), `${workspaceKey(ws)}.json`), '{oops');
    expect(readServerDiscovery(ws, home)).toBeUndefined();
  });

  it('finds the server of an ancestor workspace from a sub-folder', () => {
    writeServerDiscovery(entry(), home);
    expect(findServerDiscovery(path.join(ws, 'src', 'deep'), home)?.url).toBe(entry().url);
    expect(findServerDiscovery(tmp, home)).toBeUndefined();
  });

  it('walks the real ancestors of a symlinked start directory', () => {
    writeServerDiscovery(entry(), home);
    const alias = path.join(tmp, 'alias');
    fs.symlinkSync(path.join(ws, 'src', 'deep'), alias, 'junction');
    expect(findServerDiscovery(alias, home)?.url).toBe(entry().url);
  });

  it('only removes the file of the owning process', () => {
    writeServerDiscovery(entry(), home);
    removeServerDiscovery(ws, process.pid + 1, home);
    expect(readServerDiscovery(ws, home)).toBeDefined();
    removeServerDiscovery(ws, process.pid, home);
    expect(readServerDiscovery(ws, home)).toBeUndefined();
  });
});

describe('start requests', () => {
  const live = process.pid;
  const otherLive = process.ppid;
  const dead = 2 ** 30;

  it('round-trips, expires and can be removed', () => {
    const now = 1_000_000;
    const owner = { workspace: ws, requestedAt: now, pid: live };
    writeStartRequest(owner, home);
    expect(readStartRequest(owner, home, now + 1000)).toMatchObject({ workspace: ws, pid: live });
    expect(readStartRequest(owner, home, now + START_REQUEST_MAX_AGE_MS + 1)).toBeUndefined();

    removeStartRequest(owner, home);
    expect(readStartRequest(owner, home, now)).toBeUndefined();
  });

  it('honours expiresAt, capped at the maximum lifetime', () => {
    const now = 1_000_000;
    const owner = { workspace: ws, requestedAt: now, pid: live };
    writeStartRequest({ ...owner, expiresAt: now + 10 * 60_000 }, home);
    expect(readStartRequest(owner, home, now + 9 * 60_000)).toBeDefined();
    expect(readStartRequest(owner, home, now + 11 * 60_000)).toBeUndefined();

    writeStartRequest({ ...owner, expiresAt: now + 10 * START_REQUEST_MAX_LIFETIME_MS }, home);
    expect(readStartRequest(owner, home, now + START_REQUEST_MAX_LIFETIME_MS + 1)).toBeUndefined();
  });

  it('keeps one file per bridge, so concurrent bridges never clash', () => {
    const now = Date.now();
    const a = { workspace: ws, requestedAt: now, pid: live };
    const b = { workspace: ws, requestedAt: now + 1, pid: otherLive };
    writeStartRequest(a, home);
    writeStartRequest(b, home);
    expect(listStartRequests(home, now + 1).map((r) => r.pid).sort()).toEqual([live, otherLive].sort());

    expect(updateStartRequest(a, { status: 'denied' }, home)).toBe(true);
    expect(readStartRequest(b, home, now + 1)?.status).toBeUndefined();

    removeStartRequest(a, home);
    expect(readStartRequest(a, home, now)).toBeUndefined();
    expect(readStartRequest(b, home, now + 1)).toBeDefined();
  });

  it('ignores updates and removals for a stale identity', () => {
    const now = Date.now();
    const old = { workspace: ws, requestedAt: now, pid: live };
    const renewed = { workspace: ws, requestedAt: now + 5, pid: live }; // same bridge, new wait
    writeStartRequest(renewed, home);
    expect(updateStartRequest(old, { status: 'denied' }, home)).toBe(false);
    removeStartRequest(old, home);
    expect(readStartRequest(renewed, home, now + 5)?.status).toBeUndefined();
  });

  it('lists fresh requests of live bridges and sweeps the rest', () => {
    const other = path.join(tmp, 'other');
    fs.mkdirSync(other);
    const now = Date.now();
    writeStartRequest({ workspace: ws, requestedAt: now, pid: live }, home);
    writeStartRequest({ workspace: other, requestedAt: now - START_REQUEST_MAX_AGE_MS - 1, pid: otherLive }, home);
    writeStartRequest({ workspace: other, requestedAt: now, pid: dead }, home);

    expect(listStartRequests(home, now).map((r) => r.pid)).toEqual([live]);
    // Expired and orphaned files were deleted.
    expect(fs.readdirSync(requestsDir(home))).toHaveLength(1);
  });

  it('detects claims of live and exited extension hosts', () => {
    const base = { workspace: ws, requestedAt: Date.now(), pid: live };
    expect(isClaimedByLiveHost({ ...base, status: 'prompting', claimedBy: live })).toBe(true);
    expect(isClaimedByLiveHost({ ...base, status: 'starting', claimedBy: dead })).toBe(false);
    expect(isClaimedByLiveHost({ ...base, status: 'denied', claimedBy: live })).toBe(false);
    expect(isClaimedByLiveHost({ ...base })).toBe(false);
  });

  it('returns nothing when the directory does not exist', () => {
    expect(listStartRequests(path.join(tmp, 'nowhere'))).toEqual([]);
  });
});

describe('urlPort', () => {
  it('uses the explicit port or the protocol default', () => {
    expect(urlPort('http://127.0.0.1:37373/mcp')).toBe(37373);
    expect(urlPort('http://127.0.0.1:80/mcp')).toBe(80);
    expect(urlPort('http://127.0.0.1/mcp')).toBe(80);
    expect(urlPort('https://localhost/mcp')).toBe(443);
  });
});
