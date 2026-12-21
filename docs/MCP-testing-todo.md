# MCP — Manual Test TODO

Automated tests (`npm test`) cover the MCP tools, the HTTP transport, the
upload flow, the upload lock and the stdio bridge against a real local HTTP
server. The items below need a real VS Code, a real board or the OS URI
handler, so they must be checked by hand before a release.

Mark each item `[x]` once verified; note OS, editor and board where relevant.

Checked so far on macOS 26 / VS Code, ESP32-P4-Function-EV-Board (chip v1.0, CP210x), 2026-12-21 (see the notes on each item).

## Setup

- [ ] `npm run package`, install the `.vsix` in VS Code
      — partly: packaged (5.7 MB); the build was installed by replacing `dist/extension.js` in the installed 0.40.2, not via the `.vsix`
- [x] `~/.esp-decoder/mcp-bridge.js` exists after activation
      — identical to `dist/mcpBridge.js`
- [x] `ESP Decoder: Copy MCP Bridge Command` copies
      `claude mcp add esp-decoder -- node ~/.esp-decoder/mcp-bridge.js`
      (VS Code Insiders / Cursor: with `--scheme vscode-insiders` / `--scheme cursor`)
      — copied `claude mcp add esp-decoder -- node /Users/claudia/.esp-decoder/mcp-bridge.js` (absolute path)
- [x] Register the bridge in a PlatformIO project: run the copied command in the project folder
      — `claude mcp list`: "node …/mcp-bridge.js - ✔ Connected"

## Agent starts the server (stdio bridge)

Server stays off (`esp-decoder.mcp.enabled: false`) unless noted.

- [x] **Project open, `agentStart: ask`** — first tool call in Claude Code shows
      the *"An AI agent wants to start…"* prompt; **Allow** → tool call succeeds
      — prompt shown, Allow → server on 37373, `get_status` answered
- [x] **Deny** → agent gets "declined" immediately (no 120 s wait)
      — "declined in VS Code" right after the click
- [x] **Always Allow** → `.vscode/settings.json` gets
      `"esp-decoder.mcp.agentStart": "always"`; next session starts without a prompt
      — `.vscode/settings.json` got `"esp-decoder.mcp.agentStart": "always"`; next start without prompt
- [x] **`agentStart: never`** → agent gets "declined", no prompt
      — "declined" after 1 s, no prompt
- [x] Agent started in a **sub-folder** of the project → same window is used
      — bridge in `src/boards/` agent-started the server of the project window (also with the server already running)
- [ ] **Two VS Code windows** with different projects → only the matching
      window prompts; the other stays silent
- [x] **Multi-root window `[A, B]`** → agent in A uses this window; agent in B
      is *not* served here (gets the *Open Folder* offer), never A's firmware
      — window `[arduino-blink, arduino-rmt-blink]`: agent in A served (only A advertised); agent in B got only the URI / *Open Folder* offer, no start prompt
- [x] **Two windows, both agent-started** → second server falls back to a free
      port (output channel: "port 37373 is in use — using a free port"); both agents work
      — Retro_Metro on 37373, arduino-blink fell back to 63338; both agents worked
- [x] **Project not open in any window** (VS Code running) → after ~4 s the
      `vscode://…/startMcp` URI opens; *Open Folder* opens the project in a new
      window, which prompts and starts the server
      — arduino-wifiscan: URI opened after ~4 s, *Open Folder* → new window, Allow → server on 64078, agent answered after 16 s
- [ ] **VS Code not running** → URI launches VS Code; flow continues as above
      (macOS `open`, Linux `xdg-open`, Windows `rundll32`)
      — not checked: the test session runs inside VS Code
- [x] *Cancel* on the *Open Folder* prompt → agent gets "declined"
      — "declined" right after Cancel
- [x] Nothing confirmed → agent gets the timeout error after 120 s
      — timeout error after exactly 120 s
- [x] Reload the window **while the prompt is open** → the reloaded window
      prompts again (orphaned claim is reclaimed); the agent keeps waiting
      — reloaded window (new ext host pid) reclaimed the request and prompted again; no URI prompt since the fix for finding 1
- [x] Two agents (bridges) for the same project at once → both get a server
      — both answered, one server
- [x] Change `esp-decoder.mcp.port` while an agent session is open → next
      tool call goes to the new port of the same project
      — one bridge process followed 37373 → 37380 → 37373; discovery file updated each time
- [x] **Window reload** while the agent session is open → next tool call
      reconnects (new port picked up from the discovery file)
      — polling session followed 63641 → 63731 → 63765 across reloads without an error
- [x] Switching `esp-decoder.mcp.enabled` off stops an agent-started server
      — server stopped, discovery file removed, port closed
- [x] Discovery file in `~/.esp-decoder/mcp/servers/` is removed when the window closes
      — also when the window closes (arduino-wifiscan window closed → its file removed)
- [x] Bare link `vscode://jason2866.esp-decoder/startMcp?workspace=/tmp` (no
      pending request) does nothing apart from a log line
      — log: "MCP: ignoring startMcp URI without a pending request (/tmp)"

## Direct HTTP (unchanged path)

- [x] `esp-decoder.mcp.enabled: true` + `claude mcp add --transport http esp-decoder http://127.0.0.1:37373/mcp` works as before
- [x] Port already in use → warning message, no crash
      — log: "MCP server failed to start: port 37373 is already in use (another VS Code window?) …"; server started normally once the port was free

## Upload lock

- [x] **MCP upload** (`upload_firmware`) running → `connect`, `disconnect`,
      `send_serial`, `hard_reset`, `provision_wifi`, `upload_firmware` are refused;
      `read_serial` / `get_status` keep working; `get_status.uploadInProgress` is `true`
      — all six refused with "… while a firmware upload owns the serial port"; `read_serial`, `get_status`, `list_crashes` answered
- [x] **pioarduino Upload** (task / button) running → same refusals; lock ends
      after the port is reacquired
      — `uploadInProgress` true and `send_serial` refused during the upload; lock ended together with the reconnect, no gap
- [x] **pioarduino "Upload and Monitor"** (intercepted) → lock held until the
      ESP Decoder monitor has taken over
      — lock held until the monitor was connected again
- [ ] Upload to a **different port** than the monitored one → no lock
      (also for an intercepted "Upload and Monitor" with `--upload-port` set)
      — not checked: needs a second board
- [x] After a failed upload the lock is released and tools work again
      — esptool failed at 16 Mbaud ("Unable to verify flash chip connection"); lock released, monitor reconnected, `hard_reset` worked
- [x] Reconnect fails after upload (e.g. board unplugged) → lock clears,
      `get_status.connected` is `false`, `connect` works once the board is back
      — board unplugged during `Writing at …`: lock cleared, `connected=false`, no reconnect loop; `connect` worked after replugging
- [x] pioarduino "Upload and Monitor": lock still held while the ESP Decoder
      monitor opens (MCP `send_serial` refused until handover completes)
      — no moment with `upload=false` and `connected=false` during the handover
- [x] `mcp.enabled: true` + pending agent request at window start
      (`agentStart: always`) → exactly one server starts, request succeeds
      — request sent while the window reloaded: exactly one server (65023), answer after 3 s — see finding 2 for the step before

## esptool (prebuilt firmware image)

- [x] esptool **v5** (`esptool version`) → flashes with `write-flash --flash-size`
      — esptool v5.6.0, 5.5 MB merged image at 2 Mbaud (upload_speed from platformio.ini) and at `baudRate` 1500000; hash verified, board booted
- [ ] esptool **v4** (`esptool.py`) → flashes with `write_flash --flash_size`
- [x] Firmware path outside the workspace / symlink to outside → rejected
      — absolute path outside, symlink inside the workspace pointing out, and `../` all rejected
- [ ] Windows: esptool found in the PlatformIO penv (`esptool.exe`)

## Hardware smoke test (any ESP32 board)

- [x] `connect` → `read_serial` shows the boot log
- [x] `hard_reset` → board reboots, new boot log appears
- [x] Trigger a panic → `list_crashes` / `decode_crash` return a resolved backtrace
      — two real panics in the Retro Metro firmware (Illegal instruction, Store access fault) decoded to function/file/line
- [x] `upload_firmware` → board reflashed, monitor reconnected, boot log visible
      — PlatformIO env (54 s at 2 Mbaud) and prebuilt image; answers `{status: "running"}` after 45 s, result in `get_status.lastUpload`

## Findings (2026-12-21)

1. **URI fallback fires during a window reload.** While the window that shows
   the start prompt reloads, its extension host is gone for a moment; the
   bridge sees no live claim, and once the request is older than
   `URI_FALLBACK_DELAY_MS` it opens `vscode://…/startMcp` (`src/mcpBridge.ts`,
   `doEnsureServer`). VS Code then asks to open the URI although the project is
   open, and *Open* can offer *Open Folder* in another window. The reloaded
   window does reclaim the request, so only the extra URI prompt is wrong.
   **Fixed:** after a live claim disappears the bridge waits
   `RECLAIM_GRACE_MS` (15 s) for a reclaim before it opens the URI.
   Re-checked: reload with the prompt open, request 24 s old → reclaimed by
   the reloaded window, no URI prompt.
2. **Switching `mcp.enabled` on drops an agent-started server on a fallback
   port.** The configuration handler in `src/extension.ts` calls `stop()` and
   then `start()` without `ephemeralFallback`; when 37373 belongs to another
   window, the window ends up with no server and the agent session breaks.
   **Fixed:** the handler calls `start(agentEnabled)`. Re-checked: switching
   `mcp.enabled` on moved the agent-started server 49351 → 49362; all calls
   of the open agent session succeeded.
