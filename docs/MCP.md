# MCP Server — AI Agent Integration

## Goal

Let an AI coding agent (Claude Code, or any MCP client) drive the full embedded
debug loop that a human normally performs in the ESP Decoder UI:

1. **Connect** to the board's serial port (or release it for flashing)
2. **Watch the log** while the webview keeps displaying the same stream
3. **Detect a crash** and get the decoded backtrace (function / file / line)
4. **Fix & reflash** — upload new firmware and verify the boot log

The serial port is exclusive, so the MCP server runs *in-process* inside the
extension host and shares the live serial connection, line buffer, and crash
state with the webview. Agent and human see the same session.

## Status

| Area | State |
| --- | --- |
| Transport (streamable HTTP, localhost, stateless) | ✅ implemented |
| stdio bridge — agent starts the server on demand | ✅ implemented, unit/integration-tested |
| Serial tools (connect/disconnect/read/send/reset/status) | ✅ verified on ESP32-C6 hardware (Tasmota) |
| Crash tools (list_crashes/decode_crash) | ✅ implemented, unit-tested; hardware crash detection verified on ESP32-C6/Tasmota; decoding needs a matching ELF |
| upload_firmware (PlatformIO / ESP-IDF and prebuilt merged images) | ✅ MCP flash verified on ESP32-C6; hash verified and Tasmota boot confirmed |
| Authentication | none — endpoint is bound to 127.0.0.1 and **off by default** |

## Installation

There are two ways to connect an agent:

- **A. stdio bridge (recommended)** — the agent starts the server itself when
  it needs it. Nothing runs until then.
- **B. Direct HTTP** — the server runs whenever VS Code is open.

### A. stdio bridge — agent starts the server

1. Run `ESP Decoder: Copy MCP Bridge Command` and paste the command in your
   project directory, e.g.:

   ```sh
   claude mcp add esp-decoder -- node ~/.esp-decoder/mcp-bridge.js
   ```

   The extension keeps `~/.esp-decoder/mcp-bridge.js` up to date (a stable
   path that survives extension updates). Requires Node.js 18+ on `PATH`.

2. When the agent first uses a tool, the bridge looks for the server of its
   project (the agent's working directory or a parent folder). If none is
   running, it asks VS Code to start one:
   - every ESP Decoder window watches `~/.esp-decoder/mcp/requests/`; the
     window that has the project open shows *"An AI agent wants to start the
     ESP Decoder MCP server…"* with **Allow** / **Always Allow** / **Deny**
     (`esp-decoder.mcp.agentStart`: `ask` · `always` · `never`);
   - if no window claims the request within ~4 s (VS Code closed, or the
     project open in no window), the bridge opens
     `vscode://jason2866.esp-decoder/startMcp?workspace=…`; the extension then
     offers to open the project folder, and that window handles the request.
     If the window that shows the prompt reloads, the bridge gives it 15 s to
     claim the request again before it falls back to the URI.

   The bridge waits up to 120 s (confirmation included), then forwards the
   call. A server started this way runs until the window closes or
   `esp-decoder.mcp.enabled` is switched off.

   Bridge options: `--scheme <vscode-insiders|cursor|…>` (editor to wake;
   the copy command adds it automatically), `--timeout <sec>` (max. 3600),
   `--port <n>` (skip discovery, talk to a fixed port), `--no-auto-start`.

3. Running servers advertise themselves in `~/.esp-decoder/mcp/servers/`
   (workspace, port, pid). Multiple VS Code windows each get their own
   server; the bridge picks the one for its project. If
   `esp-decoder.mcp.port` is already taken by another window, an
   agent-started server falls back to a free port automatically (also when
   `esp-decoder.mcp.enabled` or `esp-decoder.mcp.port` changes later).
   In a multi-root window only the **first** folder is served (it is the
   project `list_environments` / `upload_firmware` act on); an agent in
   another root gets the *Open Folder* offer instead.

### B. Direct HTTP

1. Enable the server (User or Workspace settings):

   ```jsonc
   {
     "esp-decoder.mcp.enabled": true,
     "esp-decoder.mcp.port": 37373   // default; override per-workspace for multiple windows
   }
   ```

   The server starts immediately (and on every extension activation). The
   *ESP Decoder* output channel logs the URL. `ESP Decoder: Copy MCP Server
   URL` copies it to the clipboard.

2. Register with Claude Code:

   ```sh
   claude mcp add --transport http esp-decoder http://127.0.0.1:37373/mcp
   ```

   Any other MCP client works the same way — the endpoint speaks the
   streamable HTTP transport (POST, stateless JSON responses).

## Tools

| Tool | Arguments | Returns |
| --- | --- | --- |
| `list_ports` | — | available serial ports (Bluetooth filtered out) |
| `connect` | `port?`, `baudRate?` | connects; auto-selects when exactly one port exists |
| `disconnect` | — | closes the port |
| `get_status` | — | connection, port, baud, `uploadInProgress`, `lastUpload` (outcome of the last upload), ELF path, arch, crash count, latest log cursor |
| `read_serial` | `after_cursor?`, `max_lines?` (≤1000) | new lines + `next_cursor` + `dropped` flag, ANSI stripped |
| `send_serial` | `data`, `append_newline?` | sends text to the device |
| `hard_reset` | — | reboots the board via RTS toggle |
| `list_crashes` | — | detected crash events (panics, Guru Meditation, asserts) with summaries |
| `decode_crash` | `crash_id` | resolved backtrace (function/file/line), registers, fault info |
| `upload_firmware` | `environment?`, `firmwarePath?`, `baudRate?` | builds & flashes via `pio run -t upload` / `idf.py flash`, or flashes a prebuilt merged image with esptool at `0x0`; exit code + output tail, or `{status: "running"}` after 45 s |
| `list_environments` | — | unique configured PlatformIO environment names with ELF paths, plus ESP-IDF builds |

## Usage patterns

**Tail the log** — `read_serial` is cursor-based. Start at `after_cursor: 0`
(oldest buffered line), then pass back `next_cursor` from each response.
`dropped: true` means the ring buffer (default 5000 lines) was trimmed past
your cursor and lines were lost.

```text
read_serial {after_cursor: 0}      → {lines: [...], next_cursor: 56}
read_serial {after_cursor: 56}     → {lines: [], next_cursor: 56}   # nothing new
```

**Crash → backtrace** — crashes are detected automatically from the serial
stream (no agent action needed). Poll `get_status.crashCount` or
`list_crashes`, then `decode_crash` with the event id. Decoding needs an ELF:
auto-detected from `.pio/build/` or `build/`, or set via
`ESP Decoder: Select ELF File`.

**Reflash** — `upload_firmware` releases the serial port, runs the upload as a
visible VS Code task, then reconnects the monitor. With multiple PlatformIO
environments, pass `environment` (see `list_environments`). To flash a prebuilt
merged factory image, connect to the board and pass its path relative to the
workspace as `firmwarePath`; the file must be inside the open workspace and is
written at offset `0x0` with esptool. Choose either `environment` or
`firmwarePath`.

`baudRate` sets the flashing speed of a prebuilt image or of `idf.py`
(passed as `-b <baud>`). Without it, a prebuilt image is flashed at the
`upload_speed` of the first `default_envs` entry in `platformio.ini` (or
`[env]`, following `extends`), else 460800; `idf.py` keeps its own default.
PlatformIO environments always flash at their `upload_speed` (`pio run` has no
option to override it), so `baudRate` is refused there.

`upload_firmware` answers within about 45 s. Many MCP clients give up on a
request after a minute, and a large image at a low baud rate takes longer. If
the upload is still running then, the answer is `{status: "running"}` and the
upload goes on: poll `get_status` until `uploadInProgress` is `false`, then
read `get_status.lastUpload` (`label`, `finishedAt`, and `result` or `error`).

`outputTail` keeps the last 8 KB of the tool output, with each run of progress
lines (`Writing at 0x…`, progress bars) reduced to its last line, so build and
flasher messages before the progress stay visible.

**During an upload** — while any firmware upload runs (started via
`upload_firmware` or from pioarduino), every tool that touches the serial
port is refused: `connect`, `disconnect`, `send_serial`, `hard_reset`,
`provision_wifi` and a second `upload_firmware`. Read-only tools keep working.
Poll `get_status.uploadInProgress` until it is `false`. The extension tries
to reconnect the port before the lock clears, but that can fail (e.g. the
board re-enumerated under a new path): check `get_status.connected` and call
`connect` if it is `false`.

## Security

- Bound to `127.0.0.1` only; DNS-rebinding protection on.
- No authentication: any local process can call the endpoint. That is why
  `esp-decoder.mcp.enabled` defaults to `false` — enable it only on machines
  where local processes are trusted.
- Agent start requests need your confirmation by default
  (`esp-decoder.mcp.agentStart: ask`). The `startMcp` URI only acts on a
  pending request written by the bridge, so a bare link cannot start the
  server or open folders.
- `upload_firmware` and `send_serial` act on real hardware; agents should
  treat them as destructive.

## Agent skill

A ready-made Claude Code skill describing the debug-loop workflow lives in
[`skills/esp-decoder-mcp/`](../skills/esp-decoder-mcp/SKILL.md). Install it with:

```sh
cp -r skills/esp-decoder-mcp ~/.claude/skills/     # user-wide
# or  .claude/skills/ inside a project
```
