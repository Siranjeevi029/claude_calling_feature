import json
import os
from pathlib import Path

from dotenv import load_dotenv

from livekit import agents
from livekit.agents import (
    Agent,
    AgentSession,
    JobContext,
    RunContext,
    TurnHandlingOptions,
    WorkerOptions,
    cli,
    function_tool,
    room_io,
)
from livekit.plugins import deepgram, murf, openai, silero

# One shared .env at the project root -- not a local copy per-component --
# so server/ and livekit-agent/ can never drift out of sync (e.g. mismatched
# LiveKit creds across the two, which silently breaks the bridge<->agent
# dispatch since they'd be registered on different projects).
load_dotenv(Path(__file__).resolve().parent.parent / ".env")

GROQ_API_KEY = os.environ["GROQ_API_KEY"]
# GROQ_ENDPOINT in .env includes the /chat/completions suffix, but
# openai.LLM(base_url=...) appends that itself -- strip it here so we don't
# double it up into .../v1/chat/completions/chat/completions.
GROQ_ENDPOINT = os.environ["GROQ_ENDPOINT"].strip().removesuffix("/chat/completions")
GROQ_MODEL = os.environ["GROQ_MODEL"]


# Phrases that are dead giveaways the model is submitting a placeholder
# instead of a real answer (e.g. "...with the specified name" where the name
# was never actually specified). Prompt instructions alone weren't reliably
# stopping this, so it's enforced here in code as a hard gate.
_VAGUE_PHRASES = (
    "the specified", "as specified", "specified name", "specified file",
    "specified functionality", "the described", "as described",
    "described functionality", "described behavior", "tbd",
    "to be determined", "not specified", "not provided", "unspecified",
    "the appropriate", "as appropriate", "as needed", "as required",
    "(unspecified)", "(tbd)",
)


class QAAgent(Agent):
    """Voice agent whose one job is getting a confirmed answer to a specific
    question, using the supplied project context for any side questions.
    Signals the result back to the bridging server via a LiveKit data message
    instead of relying on a human-equivalent subagent polling transcripts."""

    def __init__(self, *, instructions: str, room) -> None:
        super().__init__(instructions=instructions)
        self._room = room
        self._final_answer_submitted = False

    def _recently_asked_anything_else(self, context: RunContext) -> bool:
        """True if one of the agent's last few spoken turns contained the
        'anything else' wrap-up question. Inspected defensively -- if the
        history shape ever changes, err on NOT blocking the tool."""
        try:
            items = context.session.history.items
        except Exception:
            return True
        checked = 0
        for item in reversed(items):
            if getattr(item, "role", None) != "assistant":
                continue
            text = getattr(item, "text_content", None) or ""
            if "anything else" in text.lower():
                return True
            checked += 1
            if checked >= 4:
                break
        return False

    @function_tool()
    async def submit_final_answer(
        self,
        context: RunContext,
        answer: str,
        closing_line: str = "Got it, thanks. Goodbye.",
    ) -> str:
        """Call this once the caller has given a clear, confirmed final answer
        to every question you were asked to resolve. Pass the confirmed
        answer(s) in plain text, and a short natural closing line to speak
        before the call ends.

        Args:
            answer: The confirmed final answer(s) to the original question(s).
            closing_line: A short, natural sentence to say before hanging up.
        """
        # Defensive guard: this tool has been observed firing twice for the
        # same turn under certain framework conditions. A second call is a
        # no-op instead of re-speaking/re-publishing.
        if self._final_answer_submitted:
            return ""

        # Hard content gate: reject placeholder-y answers in code, not just
        # prompt instructions, since the model has repeatedly called this
        # tool with text like "...with the specified name" where the name
        # was never actually given. Rejecting here returns control to the
        # model (as a tool error) BEFORE any side effect happens (no TTS,
        # no publish_data, no server teardown) -- unlike a prompt violation,
        # this can't silently end the call with a bad answer.
        lowered = answer.lower()
        if len(answer.strip()) < 15 or any(p in lowered for p in _VAGUE_PHRASES):
            return (
                "REJECTED: this answer is a placeholder or too vague to be "
                "actionable (it doesn't contain the actual concrete details). "
                "Do NOT end the call. Ask the caller for the specific missing "
                "detail (the real name, the real content/behavior, etc.), then "
                "call this tool again only once you have it."
            )

        # Code-level gate for the wrap-up question, same rationale as the
        # vague-phrase gate above: the prompt's HARD RULE about asking
        # "Is there anything else before I go?" was repeatedly skipped, so
        # it's enforced here. The only exemption is the caller being
        # unavailable/busy (the prompt's one sanctioned early exit).
        caller_unavailable = any(
            p in lowered for p in ("unavailable", "busy", "call back", "call later", "hung up")
        )
        if not caller_unavailable and not self._recently_asked_anything_else(context):
            return (
                "REJECTED: you have not asked the wrap-up question yet. Say "
                "\"Is there anything else before I go?\" out loud, wait for the "
                "caller to explicitly say no, and only then call this tool again."
            )

        self._final_answer_submitted = True

        # Speak the closing line here directly and wait for it to fully play
        # out before signaling the server to end the call -- if we published
        # the end-signal first (old behavior), the server's teardown timer
        # could race ahead of the agent's own TTS, cutting it off mid-sentence.
        handle = context.session.say(closing_line, allow_interruptions=False)
        await handle.wait_for_playout()
        payload = json.dumps({"answer": answer, "closingLine": closing_line}).encode("utf-8")
        await self._room.local_participant.publish_data(payload, topic="final-answer")
        return ""


def prewarm(proc: agents.JobProcess):
    proc.userdata["vad"] = silero.VAD.load(
        min_speech_duration=0.2, min_silence_duration=0.5, activation_threshold=0.7
    )


PROMPT_TEMPLATE_PATH = Path(__file__).resolve().parent.parent / "agent-prompt.txt"


def load_prompt_template() -> str:
    return PROMPT_TEMPLATE_PATH.read_text(encoding="utf-8")


def build_instructions(question: str, questions, context_md: str, project: str | None = None) -> str:
    parts = []
    if project:
        parts.append(
            f'Project name: "{project}" (this is the root directory name of the '
            "actual codebase the question below is about -- use this name when "
            "the caller asks what project this call is about)."
        )
    if context_md:
        parts.append("Project context:\n" + context_md)

    # Raw data only -- no behavioral/phrasing instructions here. How to ask
    # (open-ended, options as fallback-only, one at a time, confirm before
    # moving on, etc.) is defined once in agent-prompt.txt, not duplicated
    # or decided in Python.
    if questions:
        checklist_lines = []
        for i, q in enumerate(questions, start=1):
            q_text = q.get("question", "") if isinstance(q, dict) else str(q)
            opts = q.get("options") if isinstance(q, dict) else None
            if opts:
                labels = ", ".join(o.get("label", "") if isinstance(o, dict) else str(o) for o in opts)
                checklist_lines.append(f'{i}. "{q_text}" [reference options, not a script: {labels}]')
            else:
                checklist_lines.append(f'{i}. "{q_text}"')
        goal_block = "Checklist:\n" + "\n".join(checklist_lines)
    else:
        goal_block = f'Checklist:\n1. "{question}"'

    parts.append(load_prompt_template().replace("{{GOAL_BLOCK}}", goal_block))
    return "\n\n".join(parts)


async def entrypoint(ctx: JobContext):
    await ctx.connect()

    metadata = {}
    if ctx.job.metadata:
        try:
            metadata = json.loads(ctx.job.metadata)
        except (ValueError, TypeError):
            metadata = {}

    question = metadata.get("question") or "Please confirm: can you hear me okay?"
    questions = metadata.get("questions")
    context_md = metadata.get("context") or ""
    project = metadata.get("project")
    caller_identity = metadata.get("callerIdentity")

    session = AgentSession(
        vad=ctx.proc.userdata["vad"],
        # endpointing_ms was 2000 (Deepgram's own default is 25) -- with
        # turn_detection="vad" already deciding turn boundaries via local
        # VAD, a long Deepgram-side endpointing window left STT mid-finalizing
        # a stale segment exactly when an interrupt + new speech landed,
        # which is the most likely cause of "my speech wasn't captured"
        # happening intermittently right after interrupting the agent.
        stt=deepgram.STT(model="nova-3", language="en-US", endpointing_ms=25),
        llm=openai.LLM(
            model=GROQ_MODEL,
            api_key=GROQ_API_KEY,
            base_url=GROQ_ENDPOINT,
            # Lower temperature: fewer erratic/malformed tool-call attempts.
            # Groq has thrown "Failed to call a function. Please adjust your
            # prompt." outright (an unrecoverable error that kills the whole
            # AgentSession) on turns that weren't even meant to call a tool --
            # _strict_tool_schema is an OpenAI-specific strict-JSON-schema
            # feature that Groq's API doesn't reliably honor the same way,
            # so disabling it avoids forcing a validation mode Groq mishandles.
            temperature=0.6,
            parallel_tool_calls=False,
            _strict_tool_schema=False,
        ),
        tts=murf.TTS(model="FALCON", voice="en-IN-pooja"),
        # Force fully local turn-detection/interruption instead of LiveKit's
        # cloud-hosted turn-detector + adaptive interruption models -- those
        # bill against LiveKit's own free "Playground" quota regardless of
        # which LLM/STT/TTS you bring, and we'd already exhausted it. VAD is
        # purely on-device (silero), so this avoids that quota entirely.
        # preemptive_generation (esp. preemptive_tts) was tried for latency
        # but caused a real regression: submit_final_answer firing TWICE
        # with a ~45s gap and a garbled wall of replayed conversation text
        # in between -- it conflicts with our custom session.say() +
        # wait_for_playout() inside the tool. Disabled again; stability over
        # the latency gain. endpointing.min_delay kept lower (0.2s vs the
        # 0.5s default) since that part caused no issues on its own.
        turn_handling=TurnHandlingOptions(
            turn_detection="vad",
            interruption={"mode": "vad", "resume_false_interruption": False},
            preemptive_generation={"enabled": True, "preemptive_tts": False},
            endpointing={"min_delay": 0.1, "max_delay": 1.0},
        ),
        # AgentSession suppresses interruptions AND discards caller audio for
        # the first 3s of every agent utterance ("aec warmup"), to let echo
        # cancellation calibrate against the agent's own speaker output
        # leaking into a physical mic. We have no such echo path -- the
        # "caller" participant is fed by Twilio's digital audio relay, not a
        # mic picking up our own TTS -- so this was only ever silently
        # eating the caller's words if they spoke within 3s of the agent
        # starting to talk. Disabling it entirely.
        aec_warmup_duration=0,
    )

    agent = QAAgent(
        instructions=build_instructions(question, questions, context_md, project),
        room=ctx.room,
    )

    # Without an explicit participant_identity, RoomIO links its audio input
    # to whichever eligible participant (kind SIP, CONNECTOR, or STANDARD by
    # default) it happens to see first in the room -- our own data-only
    # listener-<callId> participant (server/livekit-listener.js) also
    # qualifies as STANDARD, so a race could bind the agent's "ears" to it
    # instead of the real caller. It never publishes audio, so the agent
    # would speak once and then never hear anything again. Pinning the
    # identity here removes the race entirely.
    room_options = (
        room_io.RoomOptions(participant_identity=caller_identity)
        if caller_identity
        else room_io.RoomOptions()
    )
    await session.start(room=ctx.room, agent=agent, room_options=room_options)
    # No hardcoded behavioral text here -- how to open the call (introduce
    # yourself, then ask) is governed entirely by agent-prompt.txt via the
    # system instructions above. This just triggers the first turn.
    await session.generate_reply(instructions="Begin the call now.")


if __name__ == "__main__":
    cli.run_app(WorkerOptions(
        entrypoint_fnc=entrypoint,
        prewarm_fnc=prewarm,
        num_idle_processes=1,
        agent_name="claude-voice-agent",
    ))
