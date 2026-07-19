# Claude Call — Voice Clarification Agent for Claude Code

Turn Claude Code's `AskUserQuestion` into a **live phone call**. Instead of a
clarifying question appearing in your terminal, your phone rings, a voice agent
asks the question, you answer out loud, and Claude continues with your spoken
answer as if you'd typed it.

It works across machines: a Claude Code session on *any* computer can trigger a
call, as long as this server is running and reachable (locally or via a public
tunnel).

---

## Table of contents

1. [How it works](#how-it-works)
2. [Prerequisites](#prerequisites)
3. [External services you must set up](#external-services-you-must-set-up)
4. [Environment variables (`.env`)](#environment-variables-env)
5. [Install](#install)
6. [Run the three processes](#run-the-three-processes)
7. [Wire it into a Claude Code project](#wire-it-into-a-claude-code-project)
8. [Cross-machine usage](#cross-machine-usage)
9. [Verify end-to-end](#verify-end-to-end)
10. [Troubleshooting](#troubleshooting)

---

## How it works

```
┌─────────────────┐   AskUserQuestion    ┌─────────────────────────────┐
│  Claude Code     │ ───(PreToolUse hook)─▶│ .claude/hook/ask-via-call.cjs │
│  (any machine)   │                       └──────────────┬────────────┘
└─────────────────┘                                       │ POST /trigger-live-call
        ▲                                              ▼
        │ answer (poll /live/:id/result)     ┌──────────────────┐
        │                                     │  server/index.js  │  (port 3939)
        │                                     └────────┬─────────┘
        │                                              │ LiveKit SIP + agent dispatch
        │                                              ▼
        │                        ┌─────────────────────────────────────┐
        │                        │  LiveKit Cloud room                  │
        │                        │  • SIP participant (your phone       │
        │                        │    via Twilio Elastic SIP Trunk)     │
        │                        │  • claude-voice-agent (agent.py)     │
        │                        │    STT Deepgram · LLM Groq · TTS Murf │
        └────────────────────────┴─────────────────────────────────────┘
```

1. Claude Code calls `AskUserQuestion`.
2. A **PreToolUse hook** intercepts it and runs `.claude/hook/ask-via-call.cjs`, which
   POSTs the question to the server at `/trigger-live-call`.
3. The **server** (`server/index.js`) uses **LiveKit SIP** to dial your phone
   through a **Twilio Elastic SIP Trunk**, drops your call into a LiveKit room,
   and dispatches the **voice agent** into that same room.
4. The **agent** (`livekit-agent/agent.py`) greets you, asks the question,
   answers any side questions from project context, and when you give a clear
   confirmed answer it calls `submit_final_answer` — speaks a closing line and
   publishes a `final-answer` data message.
5. The server's **listener** catches that message, records the answer, and
   deletes the room (which hangs up the phone).
6. Claude Code, meanwhile, polls `/live/<callId>/result` until `done:true` and
   continues with the returned `answer`.

Audio flows natively **Phone ↔ Twilio SIP ↔ LiveKit**. The server never touches
audio — no WebSocket media relay, no encoding in Node.

---

## Prerequisites

| Tool | Version used | Notes |
|------|-------------|-------|
| Node.js | v24.x | For the server + hook scripts |
| Python | 3.11.x | For the LiveKit agent |
| ngrok | any | Only needed for cross-machine access (public URL) |

Accounts / API keys you'll need:

- **Twilio** — with an **Elastic SIP Trunk** and a phone number.
- **LiveKit Cloud** — project URL, API key, API secret, and an **outbound SIP
  trunk** wired to Twilio.
- **Deepgram** — API key (speech-to-text).
- **Murf** — API key (text-to-speech).
- **Groq** — API key + endpoint + model (the agent's LLM).

---

## External services you must set up

### 1. LiveKit Cloud

1. Create a project at [cloud.livekit.io](https://cloud.livekit.io).
2. Copy the **project URL** (`wss://<something>.livekit.cloud`), **API key**,
   and **API secret** into `.env`.

### 2. Twilio Elastic SIP Trunk

1. In Twilio Console, create an **Elastic SIP Trunk**.
2. Add your Twilio phone number to it.
3. Configure the trunk's **Origination / Termination** so LiveKit can route
   outbound calls through it. (Twilio → LiveKit SIP docs walk through the exact
   URIs and credentials.)

### 3. LiveKit outbound SIP trunk → Twilio

Create an **outbound trunk** in LiveKit that points at your Twilio Elastic SIP
Trunk. LiveKit gives you a **trunk ID** (looks like `ST_xxxxxxxx`). Put that in
`.env` as `TRUNK_ID`. This is the trunk the server dials through.

### 4. Deepgram, Murf, Groq

Grab API keys for each and drop them into `.env` (see below). The agent reads
`GROQ_*` explicitly; the Deepgram and Murf plugins read their keys from the
environment automatically.

---

## Environment variables (`.env`)

Create a single `.env` at the **project root** (both `server/` and
`livekit-agent/` load this same file, so they can never drift out of sync).

```dotenv
# --- Twilio ---
TWILIO_FROM_NUMBER=+1XXXXXXXXXX      # your Twilio number (caller ID)
TO_NUMBER=+91XXXXXXXXXX              # the phone that should ring (yours)

# --- Server ---
PORT=3939

# --- LiveKit ---
LIVEKIT_URL=wss://your-project.livekit.cloud
LIVEKIT_API_KEY=
LIVEKIT_API_SECRET=
TRUNK_ID=ST_xxxxxxxx                 # LiveKit outbound SIP trunk id

# --- Speech-to-text (Deepgram) ---
DEEPGRAM_API_KEY=

# --- Text-to-speech (Murf) ---
MURF_API_KEY=

# --- LLM (Groq) ---
GROQ_API_KEY=
GROQ_ENDPOINT=https://api.groq.com/openai/v1/chat/completions
GROQ_MODEL=llama-3.3-70b-versatile   # or whichever Groq model you use
```

> **`TRUNK_ID` is required.** The server returns `500 TRUNK_ID not set` without
> it. It is separate from the Twilio credentials — it's the *LiveKit* trunk id.

---

## Install

### Server (Node)

```bash
cd server
npm ci        # installs from package-lock.json
```

### Agent (Python venv)

Use a **virtualenv** — do not install into global Python (the global env has a
version-mismatched `livekit-plugins-murf` that crashes TTS).

```bash
cd livekit-agent
python3 -m venv venv
source venv/bin/activate
pip install -r requirements.txt
```

---

## Run the three processes

All three must stay running on the machine that hosts the server. Each logs to
its own `nohup.out` (git-ignored).

### 1. Server

```bash
cd server
sh -c 'nohup node index.js > nohup.out 2>&1 &'
tail -f nohup.out          # expect: "claude-call server listening on :3939"
```

### 2. Agent (inside the venv)

```bash
cd livekit-agent
source venv/bin/activate
sh -c 'nohup python agent.py dev > nohup.out 2>&1 &'
tail -f nohup.out          # expect: "registered worker ... claude-voice-agent"
```

> **Run exactly ONE agent worker.** If two `agent.py dev` processes register
> under the same `agent_name`, LiveKit round-robins dispatches between them and
> calls behave inconsistently. Check with `pgrep -af "agent.py"`.

### 3. ngrok (only for cross-machine access)

If Claude Code runs on the **same** machine as the server, skip this — the hook
talks to `http://localhost:3939` directly.

For a **different** machine, expose the server publicly:

```bash
sh -c 'nohup ngrok http 3939 > ngrok.out 2>&1 &'
curl -s http://localhost:4040/api/tunnels   # grab the public_url
```

> **The ngrok free URL changes every restart.** When it rotates you must update
> the URL baked into your project's `.claude/settings.json` (see below).

---

## Wire it into a Claude Code project

Any project where you want phone-call clarifications needs two things copied in:

1. The **`.claude/` folder** (contains `settings.json` + `hook/` scripts).
2. The **`CLAUDE.md`** file (tells Claude how to follow through on a call).

Both are self-contained. The hook scripts live at `.claude/hook/` and are
referenced via `$CLAUDE_PROJECT_DIR`, so they resolve wherever you paste the
folder — no path editing needed.

> ### ⚠️ Before copying: replace the ngrok URL in settings.json
>
> `.claude/settings.json` ships with a **placeholder** ngrok URL
> (`https://sample_ngrok_url.dev`) — it's the second argument on the
> `ask-via-call.cjs` command line (see the JSON below). Before pasting
> `.claude/` into the target project, swap that placeholder for **your own
> current ngrok URL**.
>
> `CLAUDE.md` deliberately does **not** hardcode this URL — `settings.json`
> is the single source of truth for it, so there's only one place to update,
> not two going out of sync.
>
> Get your live URL with `curl -s http://localhost:4040/api/tunnels` on the
> host server. Remember the ngrok free URL **rotates on every restart** — each
> time it changes you must re-do this replacement in every project you've
> copied `.claude/settings.json` into. (Skip this entirely only if the target
> project runs on the **same machine** as the server — then drop the URL
> argument and it defaults to `http://localhost:3939`.)

`.claude/settings.json` registers the hooks:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "AskUserQuestion",
        "hooks": [
          {
            "type": "command",
            "command": "node \"$CLAUDE_PROJECT_DIR/.claude/hook/ask-via-call.cjs\" \"https://YOUR-NGROK-URL.ngrok-free.dev\"",
            "timeout": 15
          }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "node \"$CLAUDE_PROJECT_DIR/.claude/hook/nudge-no-plain-question.cjs\"",
            "timeout": 10
          }
        ]
      }
    ]
  }
}
```

- The **second argument** to `ask-via-call.cjs` is the server URL. Use your
  ngrok URL for a remote project, or drop the argument entirely to default to
  `http://localhost:3939` on the host machine.
- The hook scripts use the **`.cjs`** extension on purpose (see Troubleshooting).

The scripts only use Node built-ins (`http`, `https`, `fs`, `path`) — **no npm
install** is needed in the target project. Node just has to be on `PATH`.

---

## Cross-machine usage

The server URL is passed to `ask-via-call.cjs` as its CLI argument (works on
Windows `cmd`/PowerShell and POSIX shells alike). Two ways to set it:

- **CLI arg (recommended):** `node ".../ask-via-call.cjs" "https://...ngrok-free.dev"`
- **Env var fallback:** `CLAUDE_CALL_SERVER_URL=https://...` (POSIX shells only)

If neither is set, it falls back to `http://localhost:3939`.

When ngrok restarts and the URL changes, update the URL in every remote
project's `.claude/settings.json`.

---

## Verify end-to-end

From the machine running Claude Code, test the hook directly (this **will place
a real call**):

```bash
echo '{"tool_input":{"questions":[{"question":"connectivity test"}]}}' \
  | node ".claude/hook/ask-via-call.cjs" "https://YOUR-NGROK-URL.ngrok-free.dev"
```

On Windows PowerShell:

```powershell
echo '{"tool_input":{"questions":[{"question":"connectivity test"}]}}' `
  | node ".claude\hook\ask-via-call.cjs" "https://YOUR-NGROK-URL.ngrok-free.dev"
```

Expected output: a JSON blob starting `{"decision":"block", ...}` containing a
`callId`, and your phone rings. Anything else means the hook never reached the
server — see Troubleshooting.

---

## Troubleshooting

### The call never triggers; a normal terminal question shows instead

The hook is failing silently and falling through. Common causes:

- **`ReferenceError: require is not defined in ES module scope`** — the target
  project's `package.json` has `"type": "module"`, so Node treats `.js` as ESM,
  but the hook is CommonJS. **Fix:** the scripts use the **`.cjs`** extension,
  which forces CommonJS regardless of `package.json`. Make sure both the files
  and the `settings.json` references say `.cjs`, not `.js`.
- **Node not installed / not on PATH** on that machine. Check `node -v`.
- **Server or ngrok down.** No listener on the URL → connection refused → hook
  falls through. Verify with the direct test above.
- **Stale ngrok URL** baked into `settings.json` after a tunnel restart.

### The permission popup appears and gets denied

`AskUserQuestion` is gated by Claude Code's own tool-permission prompt, which
fires **before** the hook. If you deny it, the hook never runs. **Approve it.**
To skip the prompt entirely, use `defaultMode: "auto"` or an allow rule.

### The call connects but the agent is confused / never confirms

- **Duplicate agent workers.** Two `agent.py dev` processes registered under the
  same name → dispatches split between them. Kill all, run exactly one:
  ```bash
  pkill -9 -f "python agent.py dev"
  # then start a single instance
  ```
- **Wrong Python.** Run the agent from the **venv**, not global Python (global
  has a broken `livekit-plugins-murf`).

### Port 3939 already in use (`EADDRINUSE`)

An old server is still running. Find and kill it:

```bash
lsof -i :3939
kill <PID>
```

### The poll loop and the call flow

When the hook returns its blocked-tool `reason`, Claude Code runs a background
`until` loop polling `/live/<callId>/result` until `done:true`. The server
**always** finalizes a call when it ends (even if you hang up without
answering), so the loop never hangs forever — it just returns `answer: null`,
and Claude retries the call.

### Keeping it alive

`nohup` survives terminal close and SSH disconnect, but **not** a reboot, OOM
kill, or a crash. For a hands-off setup, run the three processes under a process
manager (`pm2`, `systemd`, or a supervisor) instead of raw `nohup`.

---

## Repo layout

```
.
├── CLAUDE.md                     # rules Claude follows for calling + follow-through
├── .claude/
│   ├── settings.json             # registers the PreToolUse + UserPromptSubmit hooks
│   ├── call-context.md           # per-call context passed into the agent prompt
│   └── hook/
│       ├── ask-via-call.cjs      # triggers the call, returns blocked-tool reason
│       └── nudge-no-plain-question.cjs
├── server/
│   ├── index.js                  # HTTP server: /trigger-live-call, /live/:id/result
│   ├── livekit-listener.js       # catches the agent's final-answer data message
│   ├── call.js / test-call.js    # manual testing helpers (need TWILIO_ACCOUNT_SID/AUTH_TOKEN, unlike the real call flow)
│   └── package.json
├── livekit-agent/
│   ├── agent.py                  # the voice agent (STT/LLM/TTS pipeline)
│   └── requirements.txt
├── agent-prompt.txt              # the agent's system prompt template
└── .env                          # all secrets (git-ignored)
```
