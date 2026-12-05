# Auto Handoff — (your session is safe)

![Version](https://img.shields.io/badge/version-1.1.27-blue)
![License](https://img.shields.io/badge/license-AGPL%203.0-blue)
![OpenCode v2](https://img.shields.io/badge/OpenCode-v2-purple)

> You close OpenCode, come back the next day and all context is gone? You have to re-explain everything from scratch? Not anymore!

## 💡 What it does

> Close OpenCode without losing the thread.

- **Auto save** — bounded buffer (`window_size`) writes a `.md` file each time it fills (if `save_periodic: true`), then starts a fresh cycle. Plain text, readable, versionable.

- **Auto resurrection** — close saves, open reads. Everything is back where you left it.

- **No commands, no DB** — just .md files you can read, delete, or push to git.

## 🧠 Philosophy

The handoff speaks the same language as the model. What the model writes, another model reads. No translation, no loss.

On load, it recovers only the conversation — no headers, no metadata, no junk. Just pure chat back into context.

## 🔄 How it works

The plugin registers the v2 `session.hook("context")` hook for both handoff injection and message capture, and keeps one independent state per session:

1. **Injection (once, on first turn):** if `load_on_start` is true and handoff files exist, `injectHandoff()` unshifts a `<handoff-resume>` user message into `output.messages`. Only the first session to run a request consumes it.
2. **Capture (every turn):** iterates `output.messages`, deduplicates per session via its own seen set + `isDedup`, extracts clean text, pushes to that session's circular buffer.
3. **Periodic write (if `save_periodic: true`):** when a session buffer reaches `window_size`, writes a `.handoff/<timestamp>-<session>.md` file, then flushes that session's buffer. With `save_periodic: false` the buffer keeps only the newest `window_size` entries.

On startup, `.handoff/*.md` files are parsed via `parseFeedback()` into `pendingHandoff`. When a session goes idle, its last message is backfilled into that session's buffer (`experimental.idle`). On exit/dispose every buffered session is saved and files rotate (FIFO, `max_stored_files`).

```mermaid
flowchart TD
    A["🔌 Plugin loads"]
    A --> B{"load_on_start?"}
    B -->|"✅ Yes"| C["📂 Read .md files<br/>→ pendingHandoff"]
    B -->|"❌ No"| D["📝 Messages flow"]
    C --> D

    D --> E{"pendingHandoff?"}
    E -->|"✅ Yes"| F["📎 Inject &lt;handoff-resume&gt;<br/>→ flush buffer"]
    E -->|"❌ No"| G["📥 Capture messages"]
    F --> G

    G --> H{"Buffer >=<br/>window_size?"}
    H -->|"✅ Yes"| I["💾 Save .md (if save_periodic)<br/>→ flush buffer"]
    H -.->|"❌ No"| D
    I -.-> D

    J["🛑 exit / dispose"]
    J --> K{"save_on_exit?"}
    K -->|"✅ Yes"| L["💾 Save handoff<br/>→ flush"]
    K -->|"❌ No"| M["🧹 Cleanup"]
    L --> M

    style A fill:#1a1a2e,stroke:#e94560,color:#fff
    style B fill:#16213e,stroke:#e94560,color:#fff
    style C fill:#0f3460,stroke:#53a8b6,color:#fff
    style D fill:#1a1a2e,stroke:#e94560,color:#fff
    style E fill:#16213e,stroke:#e94560,color:#fff
    style F fill:#0f3460,stroke:#53a8b6,color:#fff
    style G fill:#1a1a2e,stroke:#e94560,color:#fff
    style H fill:#16213e,stroke:#e94560,color:#fff
    style I fill:#0f3460,stroke:#53a8b6,color:#fff
    style J fill:#1a1a2e,stroke:#e94560,color:#fff
    style K fill:#16213e,stroke:#e94560,color:#fff
    style L fill:#0f3460,stroke:#53a8b6,color:#fff
    style M fill:#1a1a2e,stroke:#e94560,color:#fff
```

## 🎯 Use cases

**Pick up where you left off.** You close OpenCode mid-feature and walk away. Next morning the session opens with the prior conversation already in context — no recap, no scroll-back through a blank chat.

**Long sessions that outlive the window.** A deep debugging marathon exhausts the context window. The thread is preserved between runs, so you resume from where the work stalled instead of from zero.

**Same project, different machine.** You move from a laptop to a desktop. The handoff files live inside the repo, so the story follows the code, not the device.

**Unexpected crash.** OpenCode or the terminal dies mid-thought. The last stretch of work is safe, so you reopen and continue without retracing steps.

## 🚀 Installation

```bash
cp auto-handoff.ts ~/.config/opencode/plugins/auto-handoff.ts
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

If the file doesn't exist, defaults are used.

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

## 📝 Output format

Each handoff is a `.md` file in `.handoff/<timestamp>-<session>.md` (milliseconds plus a short session suffix keep concurrent sessions from overwriting each other):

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

Messages are dumped in chronological order with a `[user]` or `[assistant]` prefix to mark the role. Internal markdown content of each message (headers, bold, lists) is preserved as-is.

## 💬 Notes

- The injected `<handoff-resume>` is identified by its synthetic id and skipped during capture, so it is never written back to memory.

Less is more. :)

## 👤 Authors

- Alejandro Carraretto
- MiniMax-M3 — assistant model during development

## 📄 License

AGPL-3.0 — version 1.1.27
