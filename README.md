<p><img src="web/public/turn-logo.svg" alt="Turn" height="64" /></p>

# Turn

**Version 1.0.0** · Developed by **Bimo Mariano**

A local-first infinite canvas for your Claude Code sessions. Every conversation becomes a node; every new prompt opens its **own result node**, so the latest answer is always in front of you instead of at the bottom of a long scroll.

## Run it

```bash
npm install
npm run build     # builds the UI into web/dist
npm start         # http://127.0.0.1:4317
```

Requirements: Node 20.12+, and the Claude Code CLI installed and logged in (`claude` on PATH). No API key is needed; turns run on your existing Claude Code login.

| Env var | Default | Purpose |
|---|---|---|
| `CANVAS_PORT` | `4317` | Local port (always bound to 127.0.0.1) |
| `CANVAS_DATA_DIR` | `~/.claude-canvas` | Where canvas layouts are stored (`canvases/`) |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Where Claude Code keeps sessions |
| `CANVAS_CLAUDE_BIN` | `claude` | Path to the CLI |
| `CANVAS_MAX_RUNS` | `6` | Concurrent turns |
| `CANVAS_EXIT_GRACE_MS` | `10000` | How long the CLI may take to exit after its answer before it is closed |
| `CANVAS_CHATS_DIR` | `~/Documents/Claude Chats` | The one folder every **New chat** runs in (created on first use) |
| `CANVAS_KEEP_API_KEY` | unset | Set to `1` to pass `ANTHROPIC_API_KEY` through (it is removed by default so you are not silently switched to API billing) |

Development: `npm run watch:web` and `npm run watch:server` in two terminals. Tests: `npm test`.

## Desktop app (Windows)

```bash
npm install
npm run dist      # creates "Turn Setup <version>.exe" in ~/Turn Installer
```

Run the installer once; Turn is then in the Start menu and needs no terminal. Claude Code must still be installed and logged in. To update, build again and run the new installer over the old one; canvases and conversations are not touched.

- `electron/main.mjs` starts the same local service in a background process and shows it in a window. If Claude is still replying when you close the window, it asks before quitting.
- The app and `npm start` share port 4317 and the same data, so run one at a time.
- `npm run app` opens the app without building an installer (Node 22.12+ is needed for `app` and `dist`).
- The installer is written outside the project because Windows' Controlled Folder Access can block the packaging tools under Documents. `TURN_RELEASE_DIR` changes the folder.

## Using it

- **About**: click the Turn logo (top left) to see the version and developer.
- **Canvases** (menu next to the logo): several separate layouts, e.g. *Main*, *Study*, *Client X*. Create an empty one, rename, reorder or delete. A canvas only stores where its boxes sit and which sessions they show; conversations stay in `~/.claude/projects`, so the same session can be on several canvases and deleting a canvas never deletes a conversation (its layout is kept in `canvases/deleted/`). Replies keep running while you switch; a dot on the menu shows a canvas with an approval waiting, and *Review* opens the right canvas.
- **Sessions** (or `L`): every session found in `~/.claude/projects`, grouped by folder. Click one to place it or jump to it.
- **New chat**: a blank conversation for questions, research or study, not tied to a project. Every chat runs in the one chats folder (each chat is still its own session; Claude Code keeps the history in `~/.claude/projects` as usual). Chat mode turns off file editing, shell commands and subagents, keeps web search and file reading, and tells Claude this is a general conversation rather than a coding project. Follow-ups and branches of a chat stay in chat mode, because the server decides from the folder.
- **Attach photos and files**: paste a screenshot (`Ctrl V`), drag files onto a message box, or use the paperclip. Up to 10 files per message, 30 MB each. Every upload is stored in its own folder in `~/.claude-canvas/attachments/` and is never deleted automatically. Images (PNG, JPG, GIF, WebP) are sent inside the message, so Claude sees them directly; large photos are shrunk in the browser first. Other files (PDF, CSV, code, text…) are listed with their path, and Claude opens them with its Read tool. Word, Excel and PowerPoint files also get a plain-text copy next to them, because Claude cannot open those formats itself. Each run gets read access to its files' folders only (`--add-dir`). Click a photo to preview it. Other files can't be previewed inside Turn: clicking one shows a message with an **Open folder** button, which opens the file's folder in Explorer.
- **Continue a session**: type in a session node or in the newest result node. Each prompt opens a new result node chained to the previous one.
- **Branch** (the fork icon):
  - *Fork with full history*: Claude Code's `--resume <id> --fork-session`. A new session id, a full copy of the history, and the original is untouched.
  - *New session with recent context*: a clean session. Up to the last 3/6/12 turns (prompts and replies, no tool output) are sent as a clearly labelled excerpt; very long ones are shortened, and the oldest are left out if they don't fit. Claude is told it did not take part in them.
- **Connect**: drag the dot on a node's right edge onto another node. Click a connection to set its type (related / depends on / reference) and label, or to remove it.
- **Remove / restore**: `Delete`, or the bin icon, moves a node to the **Shelf**. Restore it from there. Transcripts are never deleted.
- **Approvals**: when Claude wants to run a tool that your permission mode doesn't allow, the result node shows *Allow once / Allow for this turn / Deny*. Shell commands are always approved one at a time.
- `Ctrl K` searches everything. `F` fits the view. Mouse wheel zooms the canvas and scrolls inside nodes. Drag the background to pan. Double-click to add a note.

## Architecture

```
browser (React, custom canvas) ──HTTP + SSE (token, same-origin)──► Node service (127.0.0.1, no runtime deps)
                                                                     ├─ SessionIndex  read-only JSONL reader + fs.watch
                                                                     ├─ RunManager    spawns `claude -p --input-format stream-json
                                                                     │                 --output-format stream-json --permission-prompt-tool stdio`
                                                                     └─ WorkspaceStore atomic JSON in ~/.claude-canvas
```

- `server/sessions/`: transcripts are opened read-only. Previews are read **backward from the end of the file**, so a 150 MB transcript loads in about 160 ms. Live sync reads **forward from the last byte offset**, never consumes a half-written line, and drops duplicate entries by uuid. Malformed lines are skipped and counted.
- `server/runner/`: one CLI process per turn. Tool approvals use the CLI's `control_request` / `can_use_tool` stdio protocol (the same one the Agent SDK uses). Stop sends an interrupt first, then kills the process tree. Runs are journaled; after a crash, unfinished turns are reported as **Interrupted**.
- `server/store/`: one JSON file per canvas in `~/.claude-canvas/canvases/` plus `index.json` (names, order, last opened), each saved with temp file + fsync + rename and a `.bak`. Each canvas has its own revision number to detect edits from other tabs. The browser keeps a localStorage journal per canvas, so changes made just before a crash are recovered on the next load. On first start the old single `workspace.json` becomes the *Main* canvas and is kept as `workspace.before-canvases.json`.
- `web/src/`: `store.ts` (tiny external store), `actions.ts` (all behaviour), `canvas/` (pan/zoom/culling/edges), `nodes/` (session, result, draft, note), `ui/` (drawers, palette).

### Security
- Bound to `127.0.0.1` only. The `Host` header is checked (blocks DNS rebinding) and foreign `Origin`s are rejected.
- Every API call needs a per-start random token. Only the page served by the service can read it.
- Strict CSP. Markdown is rendered to React elements (no `innerHTML`); only http(s) links are clickable.
- Session ids must be UUIDs. Paths are resolved inside their root. Working directories come from the transcript, never from the browser. New sessions are allowed only in folders Claude Code has already used, or in the chats folder, which the server creates itself and the browser cannot choose.
- The CLI is spawned without a shell and the prompt goes through stdin, so user input is never part of a command line. `bypassPermissions` is not offered.
- No conversation content is logged.

## Status

**Working (tested end to end against the real CLI):**
discovery and auto-sync of sessions; previews; drag, resize, expand, collapse; result node per prompt; follow-ups; fork and context branches with automatic branch edges; manual connections with type and label; several sessions running at once; streaming; approve/deny; stop; shelf with restore; search; full transcript with paging and "pin as node"; persistence of layout, viewport and connections; multiple canvases; recovery after a crash.

**Partial:**
- Branching always starts from the session's *current* state, not from an older turn, because the CLI has no supported "fork at message N".
- "Active elsewhere" is a heuristic (the transcript changed in the last 90 s and it wasn't this app).
- Multi-select is Shift+click only (no box select). Ports are hidden when zoomed far out.
- If Claude asks you a multiple-choice question (AskUserQuestion), it appears as an approval card. You can't answer it in the canvas yet: deny it and reply with a follow-up. Other unknown control requests from the CLI get an "unsupported" reply, so the run doesn't hang.

**Planned (the architecture leaves room for these):** a provider layer for other AIs; summaries and knowledge extraction; cross-session full-text search; bookmarks; more connection types; templates; workspace export/import; comparing conversations; a light theme.
