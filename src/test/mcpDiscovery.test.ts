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
  it('round-trips, expires and can be removed', () => {
    const now = 1_000_000;
    writeStartRequest({ workspace: ws, requestedAt: now, pid: 1 }, home);
    expect(readStartRequest(ws, home, now + 1000)).toMatchObject({ workspace: ws, pid: 1 });
    expect(readStartRequest(ws, home, now + START_REQUEST_MAX_AGE_MS + 1)).toBeUndefined();

    removeStartRequest(ws, home);
    expect(readStartRequest(ws, home, now)).toBeUndefined();
  });

  it('lists fresh requests of all workspaces', () => {
    const other = path.join(tmp, 'other');
    fs.mkdirSync(other);
    const now = Date.now();
    writeStartRequest({ workspace: ws, requestedAt: now, pid: 1 }, home);
    writeStartRequest({ workspace: other, requestedAt: now - START_REQUEST_MAX_AGE_MS - 1, pid: 2 }, home);
    expect(listStartRequests(home, now).map((r) => r.pid)).toEqual([1]);
  });

  it('updates and removes a request only for its owner', () => {
    const now = Date.now();
    const a = { workspace: ws, requestedAt: now, pid: 1 };
    const b = { workspace: ws, requestedAt: now + 1, pid: 2 };
    writeStartRequest(a, home);
    writeStartRequest(b, home); // bridge B replaces A's request

    expect(updateStartRequest(a, { status: 'denied' }, home)).toBe(false);
    const current = readStartRequest(ws, home, now);
    expect(current?.pid).toBe(2);
    expect(current?.status).toBeUndefined();

    removeStartRequest(ws, home, a);
    expect(readStartRequest(ws, home, now)?.pid).toBe(2);

    expect(updateStartRequest(b, { status: 'prompting' }, home)).toBe(true);
    expect(readStartRequest(ws, home, now)?.status).toBe('prompting');
    removeStartRequest(ws, home, b);
    expect(readStartRequest(ws, home, now)).toBeUndefined();
  });

  it('returns nothing when the directory does not exist', () => {
    expect(listStartRequests(path.join(tmp, 'nowhere'))).toEqual([]);
  });
});
