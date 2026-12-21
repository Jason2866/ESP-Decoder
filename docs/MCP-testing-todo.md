# MCP — Manual Test TODO

Automated tests (`npm test`) cover the MCP tools, the HTTP transport, the
upload flow, the upload lock and the stdio bridge against a real local HTTP
server. The items below need a real VS Code, a real board or the OS URI
handler, so they must be checked by hand before a release.

Mark each item `[x]` once verified; note OS, editor and board where relevant.

## Setup

- [ ] `npm run package`, install the `.vsix` in VS Code
- [ ] `~/.esp-decoder/mcp-bridge.js` exists after activation
- [ ] `ESP Decoder: Copy MCP Bridge Command` copies
      `claude mcp add esp-decoder -- node ~/.esp-decoder/mcp-bridge.js`
      (VS Code Insiders / Cursor: with `--scheme vscode-insiders` / `--scheme cursor`)
- [ ] Register the bridge in a PlatformIO project: run the copied command in the project folder

## Agent starts the server (stdio bridge)

Server stays off (`esp-decoder.mcp.enabled: false`) unless noted.

- [ ] **Project open, `agentStart: ask`** — first tool call in Claude Code shows
      the *"An AI agent wants to start…"* prompt; **Allow** → tool call succeeds
- [ ] **Deny** → agent gets "declined" immediately (no 120 s wait)
- [ ] **Always Allow** → `.vscode/settings.json` gets
      `"esp-decoder.mcp.agentStart": "always"`; next session starts without a prompt
- [ ] **`agentStart: never`** → agent gets "declined", no prompt
- [ ] Agent started in a **sub-folder** of the project → same window is used
- [ ] **Two VS Code windows** with different projects → only the matching
      window prompts; the other stays silent
- [ ] **Multi-root window `[A, B]`** → agent in A uses this window; agent in B
      is *not* served here (gets the *Open Folder* offer), never A's firmware
- [ ] **Two windows, both agent-started** → second server falls back to a free
      port (output channel: "port 37373 is in use — using a free port"); both agents work
- [ ] **Project not open in any window** (VS Code running) → after ~4 s the
      `vscode://…/startMcp` URI opens; *Open Folder* opens the project in a new
      window, which prompts and starts the server
- [ ] **VS Code not running** → URI launches VS Code; flow continues as above
      (macOS `open`, Linux `xdg-open`, Windows `rundll32`)
- [ ] *Cancel* on the *Open Folder* prompt → agent gets "declined"
- [ ] Nothing confirmed → agent gets the timeout error after 120 s
- [ ] Reload the window **while the prompt is open** → the reloaded window
      prompts again (orphaned claim is reclaimed); the agent keeps waiting
- [ ] Two agents (bridges) for the same project at once → both get a server
- [ ] Change `esp-decoder.mcp.port` while an agent session is open → next
      tool call goes to the new port of the same project
- [ ] **Window reload** while the agent session is open → next tool call
      reconnects (new port picked up from the discovery file)
- [ ] Switching `esp-decoder.mcp.enabled` off stops an agent-started server
- [ ] Discovery file in `~/.esp-decoder/mcp/servers/` is removed when the window closes
- [ ] Bare link `vscode://jason2866.esp-decoder/startMcp?workspace=/tmp` (no
      pending request) does nothing apart from a log line

## Direct HTTP (unchanged path)

- [ ] `esp-decoder.mcp.enabled: true` + `claude mcp add --transport http esp-decoder http://127.0.0.1:37373/mcp` works as before
- [ ] Port already in use → warning message, no crash

## Upload lock

- [ ] **MCP upload** (`upload_firmware`) running → `connect`, `disconnect`,
      `send_serial`, `hard_reset`, `provision_wifi`, `upload_firmware` are refused;
      `read_serial` / `get_status` keep working; `get_status.uploadInProgress` is `true`
- [ ] **pioarduino Upload** (task / button) running → same refusals; lock ends
      after the port is reacquired
- [ ] **pioarduino "Upload and Monitor"** (intercepted) → lock held until the
      ESP Decoder monitor has taken over
- [ ] Upload to a **different port** than the monitored one → no lock
      (also for an intercepted "Upload and Monitor" with `--upload-port` set)
- [ ] After a failed upload the lock is released and tools work again
- [ ] Reconnect fails after upload (e.g. board unplugged) → lock clears,
      `get_status.connected` is `false`, `connect` works once the board is back
- [ ] pioarduino "Upload and Monitor": lock still held while the ESP Decoder
      monitor opens (MCP `send_serial` refused until handover completes)
- [ ] `mcp.enabled: true` + pending agent request at window start
      (`agentStart: always`) → exactly one server starts, request succeeds

## esptool (prebuilt firmware image)

- [ ] esptool **v5** (`esptool version`) → flashes with `write-flash --flash-size`
- [ ] esptool **v4** (`esptool.py`) → flashes with `write_flash --flash_size`
- [ ] Firmware path outside the workspace / symlink to outside → rejected
- [ ] Windows: esptool found in the PlatformIO penv (`esptool.exe`)

## Hardware smoke test (any ESP32 board)

- [ ] `connect` → `read_serial` shows the boot log
- [ ] `hard_reset` → board reboots, new boot log appears
- [ ] Trigger a panic → `list_crashes` / `decode_crash` return a resolved backtrace
- [ ] `upload_firmware` → board reflashed, monitor reconnected, boot log visible
