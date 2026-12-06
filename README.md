# Auto Handoff — (your session is safe)

![Version](https://img.shields.io/badge/version-1.1.29-blue)
![License](https://img.shields.io/badge/license-AGPL%203.0-blue)
![OpenCode v2](https://img.shields.io/badge/OpenCode-v2-purple)

> You close OpenCode, come back the next day and all context is gone? You have to re-explain everything from scratch? Not anymore!

## 💡 What it does

> Close OpenCode without losing the thread.

- **Auto save** — a windowed buffer per session: on each context turn, once the buffer has reached `window_size`, it writes a `.md` file (if `save_periodic: true`) and flushes the buffer. Plain text, readable, versionable.

- **Auto resurrection** — close saves, open reads. The most recent handoffs are merged into one `<handoff-resume>` user message and injected into the first request of the first session.

- **Per-session isolation** — every session keeps its own buffer and dedup set, so concurrent sessions never share or overwrite a capture.

- **No commands, no DB** — just `.md` files you can read, delete, or push to git.

- **Noise-free** — non-text parts are ignored; synthetic V2 runtime blocks (background results, compaction checkpoints) are skipped by stored metadata, and DCP/compression tags are stripped before capture.

## 🧠 Philosophy

The handoff speaks the same language as the model. What the model writes, another model reads. No translation, no loss.

On load, the parser drops the file headers and metadata and keeps only the conversation lines (`- [user] …`, `- [assistant] …`). Those lines are then wrapped in a `<handoff-resume>` block that carries the recent conversation plus instructions for the model to synthesize a handoff summary.

## 🔄 How it works

The plugin registers two v2 session hooks and one process listener:

| Hook | What it does |
|---|---|
| `session.hook("context")` | Injects the pending startup handoff once, then captures and deduplicates `event.messages` into the buffer of that session. |
| `session.hook("experimental.idle")` | Backfills that session's last stored message into its buffer, catching an assistant message the context hook may have missed. |
| `process.once("exit")` | Writes every buffered session on process exit (unless already disposed). |
| cleanup (`dispose`) | Disposes both hook registrations, writes every buffered session if `save_on_exit`, removes the exit listener. Idempotent. |

1. **Injection (once, first turn):** if `load_on_start` is true and handoff files exist, the last `max_load_files` files are parsed and trimmed to the last `window_size` messages, then `injectHandoff()` unshifts a `<handoff-resume>` user message into `event.messages`. That message contains the conversation plus a prompt asking the model to synthesize a handoff summary. Only the first session to run a request consumes it.
2. **Capture (every turn):** iterates `event.messages`, skips non-user/assistant roles, non-text parts, the injected resume and synthetic runtime blocks (background results, compaction checkpoints), deduplicates per session (message id + consecutive role/content), sanitizes tags, and pushes clean text to that session's buffer.
3. **Periodic write (if `save_periodic: true`):** when a session buffer reaches `window_size`, writes `.handoff/<timestamp>.md` and flushes that session's buffer. With `save_periodic: false` the buffer is trimmed to the newest `window_size` entries instead.
4. **Idle backfill:** reads the session's last stored message through `ctx.session.context()` and appends it when it has text and is not a duplicate of the last buffered message. It never writes a file by itself.
5. **Exit / dispose:** writes every non-empty buffer (`exit` or `dispose` reason), then rotates files FIFO to `max_stored_files`.

```mermaid
flowchart TD
    A["🔌 Plugin loads"] --> B{"load_on_start?"}
    B -->|"✅ Yes"| C["📂 Read last max_load_files<br/>→ pendingHandoff"]
    B -->|"❌ No"| D["📝 context hook · every turn"]
    C --> D
    D --> E{"pendingHandoff<br/>not injected yet?"}
    E -->|"✅ Yes"| F["📎 Unshift &lt;handoff-resume&gt;<br/>mark injected, flush buffer"]
    E -->|"❌ No"| G["📥 Capture text parts<br/>filter + dedup per session"]
    F --> G
    G --> H{"buffer >= window_size<br/>and save_periodic?"}
    H -->|"✅ Yes"| I["💾 Write .handoff/&lt;ts&gt;.md<br/>rotate FIFO, flush buffer"]
    H -->|"❌ No"| J{"save_periodic false<br/>and buffer > window?"}
    J -->|"✅ Yes"| K["✂️ Keep newest window_size"]
    J -->|"❌ No"| L["⏳ next turn"]
    I --> L
    K --> L

    M["💤 experimental.idle"] --> N["🔎 Read last stored message<br/>→ append if not duplicate"]
    O["🛑 exit / dispose"] --> P{"save_on_exit?"}
    P -->|"✅ Yes"| Q["💾 Write every buffered session"]
    P -->|"❌ No"| R["🧹 Cleanup"]
    Q --> R

    style A fill:#1a1a2e,stroke:#e94560,color:#fff
    style D fill:#16213e,stroke:#e94560,color:#fff
    style G fill:#0f3460,stroke:#53a8b6,color:#fff
    style I fill:#0f3460,stroke:#53a8b6,color:#fff
    style M fill:#16213e,stroke:#e94560,color:#fff
    style O fill:#1a1a2e,stroke:#e94560,color:#fff
```

### Per-session state

| Field | Purpose |
|---|---|
| `messages` | Circular buffer of `{ role, content }` for that session |
| `seen` | Message ids already captured in that session (never re-captured after a flush) |
| `lastActive` | Used to evict the least recently active session when the map exceeds `MAX_SESSIONS` (64) |

On eviction the session's buffer is written as an `evicted (N messages)` handoff when `save_on_exit` is on; otherwise it is dropped. A failed write is logged and never blocks the eviction.

## 🎯 Use cases

**Pick up where you left off.** You close OpenCode mid-feature and walk away. Next morning the session opens with the prior conversation already in context — no recap, no scroll-back through a blank chat.

**Long sessions that outlive the window.** A deep debugging marathon exhausts the context window. The thread is preserved between runs, so you resume from where the work stalled instead of from zero.

**Same project, different machine.** You move from a laptop to a desktop. The handoff files live inside the repo, so the story follows the code, not the device.

**Unexpected crash.** OpenCode or the terminal dies mid-thought. The last stretch of work is safe, so you reopen and continue without retracing steps.

## 🚀 Installation

```bash
cp auto-handoff.ts ~/.config/opencode/plugins/auto-handoff.ts
cp auto-handoff.jsonc ~/.config/opencode/auto-handoff.jsonc   # optional, defaults are used otherwise
```

No npm, no build step, no dependencies. OpenCode runs TypeScript natively.

## ⚙️ Configuration

Copy `auto-handoff.jsonc` (included in this repo) to `~/.config/opencode/` and edit:

```jsonc
{
	"enabled": true,           // master switch
	"window_size": 20,         // max buffer size; cycles when full, save if periodic
	"load_on_start": true,     // load recent handoffs on startup
	"max_load_files": 5,       // max recent handoff files to load on startup
	"save_periodic": true,     // write handoff file on every buffer cycle
	"save_on_exit": true,      // write handoff file on dispose/exit
	"max_stored_files": 50,    // max .handoff/*.md files to keep (rotation)
	"log_level": "info",       // silent, error, info, debug
}
```

| Field | Default | Description |
|---|---|---|
| `enabled` | `true` | master switch |
| `window_size` | `20` | max buffer size; cycles when full (min 1). If `save_periodic: true`, writes `.md` on each cycle |
| `load_on_start` | `true` | load recent handoffs on startup |
| `max_load_files` | `5` | max recent handoff files to load on startup (min 1) |
| `save_periodic` | `true` | write `.md` file on every buffer cycle |
| `save_on_exit` | `true` | write handoff on dispose/exit |
| `max_stored_files` | `50` | max `.handoff/*.md` files to keep (rotation, min 1) |
| `log_level` | `"info"` | log level (`silent`, `error`, `info`, `debug`) |

If the file doesn't exist, defaults are used. `window_size`, `max_load_files` and `max_stored_files` are clamped to a minimum of 1.

## 🪵 Logs

`~/.config/opencode/auto-handoff.log` (append-only). Format: `[TIMESTAMP] [LEVEL]: message`.

```bash
tail -f ~/.config/opencode/auto-handoff.log
```

```log
[2026-07-05T10:30:00] [INFO]: Config loaded
[2026-07-05T10:30:01] [INFO]: Handoff loaded: 5 file(s), 20 messages
[2026-07-05T10:30:01] [INFO]: Initialized | project: /home/user/myapp
[2026-07-05T10:35:12] [INFO]: Handoff written: periodic (20 messages): /home/user/myapp/.handoff/2026-07-05-103512120-a1b2c3d4.md
[2026-07-05T10:40:23] [INFO]: Handoff injected: 20 messages, 6128 bytes
[2026-07-05T10:50:12] [INFO]: Handoff written: dispose (3 messages): /home/user/myapp/.handoff/2026-07-05-105012450-a1b2c3d4.md
[2026-07-05T10:50:12] [INFO]: Disposed
```

Reasons: `periodic`, `evicted`, `exit`, `dispose`. In `debug` mode the plugin also logs runtime parts, skipped empty writes and writes `handoff-resume.txt` next to the handoffs.

## 📝 Output format

Each handoff is a `.md` file in `.handoff/<timestamp>.md`. The timestamp is `YYYY-MM-DD-HHMMSSmmm`, so two sessions writing at the same second stay distinct. If a name already exists (same millisecond), the write uses `-1`, `-2`, … instead of overwriting.

```markdown
# Handoff — 2026-07-03-152700123

## Reason
periodic (21 messages)

- [user] hola
- [assistant] hola. sesión cargada...
- [user] siguiente mensaje del usuario
- [assistant] respuesta del assistant
- ...
```

Messages are dumped in chronological order with a `[user]` or `[assistant]` prefix to mark the role. Internal markdown content of each message (headers, bold, lists) is preserved as-is, up to the last `window_size` entries.

## 💬 Notes

- **The injected resume is never captured** — it has the synthetic id `handoff-resume` and is skipped by the capture loop.
- **Sanitization** — DCP tags, `[Tool output truncated]`, `[Old tool result]`, compression markers and V2 runtime blocks (`<system-update>`, `<skill_content>`) are stripped before writing.
- **Rotation only touches `.md`** — `.txt` debug dumps are ignored by the file listing and rotation.
- **Seen ids survive flushes** — a message id is captured once per session even after its buffer is written and cleared.
- **Idle does not write** — it only backfills; the file is written by the periodic cycle, eviction, exit or dispose.

Less is more. :)

## 👤 Authors

- Alejandro Carraretto
- MiniMax-M3 — assistant model during development

## 📄 License

AGPL-3.0 — version 1.1.29
