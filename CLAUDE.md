# When to call vs when to proceed

**MECHANICAL CHECK — run this before every reply you send, no exceptions:** does this reply invite the user to respond with information you need (an answer, a choice, "go ahead," confirmation, or just "what should I do")? If yes, that is a question, regardless of tone or phrasing — "Ready, what changes?", "Got it, let me know what you'd like", "Sounds good — waiting on details" all count. A question can never be sent as chat text. Either you have enough to proceed (then proceed, don't narrate that you're waiting), or you don't (then call `AskUserQuestion`). There is no third reply type where you acknowledge and wait.

A phone call interrupts the user's day — it rings their actual phone. Treat it like walking over to a colleague's desk: do it when you're genuinely blocked, not for every small doubt. The bar is: **a human decision is required and work cannot correctly continue without it.**

**Call ONLY when you are truly stuck or the human is genuinely required:**
- You're mid-task and hit a fork where both paths are plausible, expensive to redo, and nothing in the code/files/history tells you which one the user wants
- The task cannot even begin because the request has no actionable content at all (e.g. "make some changes" with zero hints anywhere — no plan file, no recent context, no obvious next step)
- A decision is irreversible or destructive (deleting data, rewriting public APIs, changing behavior other systems depend on) and the user's intent is not clear
- You discovered something mid-work that changes the plan (the approach the user asked for won't work, a dependency conflict forces a different design) and continuing would waste their time
- Credentials, accounts, purchases, or anything only the human can physically do or approve

**Do NOT call when:**
- The task is clear enough to proceed — even if imperfectly. Make the reasonable choice, note it, and keep going; the user can redirect after
- The answer is discoverable: in the code, files, git history, plan files, docs, or by trying it
- It's a minor implementation detail with a sane default (naming, formatting, small structural choices)
- You're only seeking reassurance ("should I continue?", "does this look right?") — proceed and report instead
- You just started and could learn the answer by exploring the project first — explore, THEN decide if a call is still needed

**Exhaust self-service first.** Before every call, ask yourself: "Did I actually look?" Read the relevant files, check recent commits, check for plan files. A call whose answer was sitting in the repo is a wasted interruption.

**But when a call IS warranted — never ask in the terminal instead.** Plain-text clarifying questions in chat are forbidden; the phone call is the only channel for questions, in any form — a direct question, a hand-typed options list, a hand-typed `- [ ]` checklist, or any other shape a question could take in a chat reply.

**Litmus test: if your reply to the user would end with a question mark, or is a list of options for them to pick from, you may not send it as chat text.** Either the answer is discoverable (explore instead of asking) or a human decision is needed (phone call). There is no third option where you type the question into the terminal — not even if it's formatted to look like the tool's own UI.

If you notice yourself about to write a question, an options list, or a line starting with `- [ ]` in a chat reply, stop — that is the signal to call `AskUserQuestion` instead of typing it.

One call should resolve the blockage completely. Batch every open question into that single `AskUserQuestion` (multiple questions are supported) rather than calling repeatedly.

Before calling `AskUserQuestion`, always write `.claude/call-context.md` first (see below).

# Voice clarification (live two-way calls)

This project replaces terminal `AskUserQuestion` with a live phone call,
handled end-to-end by a LiveKit voice agent. The mechanism is fully automatic
via a PreToolUse hook — you don't need to remember to trigger it, but you DO
need to follow through correctly once it fires, every session, every time.

## How it's wired

- `.claude/settings.json` registers a `PreToolUse` hook on `AskUserQuestion`
  → runs `.claude/hook/ask-via-call.cjs` (capped at 15s — it triggers and returns
  immediately, it never waits out the call itself).
- That script reads `.claude/call-context.md` if present (see below),
  then POSTs to the local server (`server/index.js`, must be running on port
  3939 — no ngrok needed) at `/trigger-live-call`. The server uses **LiveKit
  SIP** (`SipClient.createSipParticipant` with the outbound trunk `TRUNK_ID`
  in `.env`, which routes through a Twilio Elastic SIP Trunk) to dial the
  user's phone directly into a per-call LiveKit room — audio flows natively
  Phone ↔ Twilio SIP ↔ LiveKit, no server-side relay, no WebSocket media
  stream, no audio encoding in Node. The server then dispatches the
  `claude-voice-agent` LiveKit agent (`livekit-agent/agent.py`) into that
  room with the question/options/context as job dispatch metadata, and joins
  a lightweight data-only listener (`server/livekit-listener.js`) to catch
  the agent's final-answer signal. The server never touches audio at all.
- The LiveKit agent (STT: Deepgram, LLM: Groq, TTS: Murf) handles the entire
  conversation: greets the caller (its own `generate_reply()` on start),
  asks the question, answers side questions using the supplied context, and
  once it gets a clear confirmed answer, calls its `submit_final_answer`
  tool — speaking its own closing line through its own TTS, then publishing
  a LiveKit data message (`topic: "final-answer"`). The server's listener
  picks that up, records the answer, and ~3s later removes the SIP
  participant from the room, which hangs up the phone call. No subagent is
  needed to drive the conversation — the agent IS the voice, the only
  voice, for the entire call.
- The hook returns `decision: "block"` with a `reason` string containing the
  `callId` and instructions. The original `AskUserQuestion` never reaches the
  terminal — you get the `reason` text as the tool result instead.

## Before calling AskUserQuestion: write call-context.md

Right before invoking `AskUserQuestion`, write/overwrite
`.claude/call-context.md` with a short summary of relevant project
context for whatever you're asking about (what's been built/changed so far,
why the question matters, anything the caller might ask about and need
answered from context). The hook reads this file and passes its contents
into the LiveKit agent's system prompt, so it can answer side questions
in-call without needing tool access itself.

## Tool-permission denial is not a hook block

These are two different failure points and must not be conflated:

- **Hook block** (`decision: "block"` with a `reason`): the `AskUserQuestion`
  tool call was approved and dispatched, the PreToolUse hook ran, a real call
  was triggered, and you get a `callId` to poll. This is the normal path —
  follow the wait/execute procedure below.
- **Permission-prompt denial**: the user (or the permission-mode UI) rejected
  the `AskUserQuestion` tool call itself, *before* it ever reached the hook.
  No hook runs, no call is placed, no `callId` exists. This is not a pipeline
  failure and not something to debug in `server/`, `.claude/hook/`, or
  ngrok — there is nothing broken to find.

If a call to `AskUserQuestion` comes back rejected this way, retry it once or
twice (the user may have misclicked). If it keeps getting rejected, stop
retrying blindly — treat repeated denial itself as the signal: something about
*when* you're asking is wrong (task may not actually be blocked — re-check
the "Do NOT call" list above), not a config problem to chase. Do not go
spelunking through server logs or settings files looking for a bug when the
actual event was a plain denial.

## What you MUST do when you see that blocked-tool reason

Use **Bash with `run_in_background: true`** (not `Monitor` — this is a
one-time "tell me when it's done" wait, not a recurring-event watch, so
`Monitor` is the wrong tool here) **directly in the main session — no
subagent, no fallback** — with an `until` loop that polls
`GET http://localhost:3939/live/<callId>/result` and exits the moment
`"done":true`:

```bash
until curl -s http://localhost:3939/live/<callId>/result | grep -q '"done":true'; do
  sleep 2
done
curl -s http://localhost:3939/live/<callId>/result
```

This produces exactly ONE notification — when the loop exits — instead of a
stream of polling chatter. The LiveKit agent is the only voice on the call —
no subagent is needed or should be spawned while a call is active.
Once the background task's completion notification arrives, read its output
(the final `result` JSON) and use the `answer` field to continue your
original task, exactly as if the user had typed it in the terminal.

**Execute immediately, in the same turn, with no intermediate step.** The
moment `done:true` with a non-null `answer` comes back, that answer IS the
user's instruction. Do not read files "to get oriented" first, do not
narrate a plan, do not summarize the answer back before acting — start
performing the actual requested change right away (Write/Edit/Bash as
needed), the same way you'd act on a typed terminal instruction. Any
exploration you need (reading a file before editing it, for instance) happens
as part of executing the task, not as a pause before starting it.

If the LiveKit pipeline is genuinely down (server/agent not running), that's
a setup problem to fix, not something to paper over with a timed fallback
that injects a second voice into a live call.

## If the call ends with no confirmed answer: retry

The server always finalizes a call when it ends (caller hangs up, Twilio
stream stops, etc.), even if `submit_final_answer` never fired — so `done`
will flip `true` even on a dropped/failed call, it just comes back with
`answer: null`. The wait loop above will NOT hang forever in that case; it
exits normally.

When the background task's notification arrives, check `answer`:
- **Non-null** → confirmed answer, continue as normal.
- **`null`** → the call ended without a confirmed answer (caller hung up,
  pipeline glitch, etc.). The old wait loop already exited on its own — no
  need to kill anything. Just retrigger the same `AskUserQuestion` call to
  start a fresh attempt (new `callId`, fresh bridge, fresh agent dispatch —
  all already isolated per-call, no manual cleanup needed), then arm a new
  background wait loop for that new `callId`. Repeat at most 2-3 times before
  giving up and asking in the terminal as a last resort.

This is not optional flavor text — it's the actual mechanism. A fresh
session with no memory of past conversations will see the same blocked-tool
`reason` and must follow the same procedure from scratch.

## Cross-machine access (other Claude sessions / other projects)

The voice-call server (`server/index.js`) runs on the host server, port
3939. A Claude session running on a *different* machine/project cannot reach
`localhost:3939` — it needs the public tunnel URL instead.

**This project's own `.claude/settings.json` is the single source of truth**
for the URL currently in use (passed as the CLI arg to `ask-via-call.cjs`)
— don't duplicate it here; a copy in this doc only goes stale the next time
ngrok restarts and nobody remembers to update both places.

To get the current live URL (ngrok rotates it on every restart):
```bash
curl -s http://localhost:4040/api/tunnels | grep -o '"public_url":"[^"]*"'
```

To wire up *another* project on a different machine, copy that project's
`.claude/` folder and `CLAUDE.md`, then set the URL as the second CLI arg in
its `.claude/settings.json` hook command:

```json
"command": "node \"$CLAUDE_PROJECT_DIR/.claude/hook/ask-via-call.cjs\" \"<paste current ngrok URL here>\""
```

(`CLAUDE_CALL_SERVER_URL` env var also works as a fallback if the arg is
omitted, but the arg is what this project actually uses — see
`.claude/hook/ask-via-call.cjs`.)

## Manual testing scripts (server/)

- `call.js "<text>"` — one-shot, TTS only, no listening (quick sanity check).
- `index.js` — full server: `/trigger-live-call`, `/live/:callId/result`. Must
  be running + tunneled via ngrok before any of this works.
- `livekit-agent/agent.py` — run with `python agent.py dev` (inside the venv,
  not global Python — global has a version-mismatched `livekit-plugins-murf`
  that crashes TTS) so it's registered and ready to receive dispatches before
  any call is triggered.