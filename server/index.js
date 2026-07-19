require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const express = require('express');
const crypto = require('crypto');
const { SipClient, AgentDispatchClient, RoomServiceClient } = require('livekit-server-sdk');
const { LiveKitDataListener } = require('./livekit-listener');

const {
  TWILIO_FROM_NUMBER,
  TO_NUMBER,
  PORT = 3939,
  LIVEKIT_URL,
  LIVEKIT_API_KEY,
  LIVEKIT_API_SECRET,
} = process.env;

const TRUNK_ID = (process.env.TRUNK_ID || '').trim();

const LIVEKIT_HTTP = LIVEKIT_URL.replace(/^wss?:\/\//, 'https://');
const sipClient = new SipClient(LIVEKIT_HTTP, LIVEKIT_API_KEY, LIVEKIT_API_SECRET);
const roomService = new RoomServiceClient(LIVEKIT_HTTP, LIVEKIT_API_KEY, LIVEKIT_API_SECRET);

const app = express();
app.use(express.json());

// callId -> { done, answer }
const liveCalls = new Map();
const CALL_TTL_MS = 10 * 60 * 1000;

// LiveKit SIP flow:
// 1. SipClient.createSipParticipant -> LiveKit SIP dials user via Twilio SIP trunk
// 2. AgentDispatchClient.createDispatch -> agent joins room
// 3. LiveKitDataListener waits for agent's "final-answer" data message
// No WebSocket relay, no ngrok, no audio encoding/decoding server-side.
app.post('/trigger-live-call', async (req, res) => {
  const { question, questions, context, project } = req.body || {};
  if (!question) return res.status(400).json({ error: 'question is required' });
  if (!TRUNK_ID) return res.status(500).json({ error: 'TRUNK_ID not set in .env' });

  const callId = crypto.randomUUID();
  const roomName = `call-${callId}`;

  liveCalls.set(callId, { done: false, answer: null });
  setTimeout(() => liveCalls.delete(callId), CALL_TTL_MS);

  // Record the result exactly once (first signal wins).
  const finalize = (answer) => {
    const live = liveCalls.get(callId);
    if (live && !live.done) {
      live.done = true;
      live.answer = answer;
    }
  };

  // Delete the room exactly once. Deleting the room is the single decisive
  // teardown: it hangs up the SIP leg (ends the phone call), terminates the
  // agent job, and evicts our listener -- so no orphaned rooms are left on
  // LiveKit cloud. `graceMs` lets the agent's closing TTS finish playing on a
  // successful answer; on a hangup there is nobody to hear it, so delete now.
  let roomDeleted = false;
  const deleteRoomOnce = (graceMs) => {
    if (roomDeleted) return;
    roomDeleted = true;
    setTimeout(() => {
      roomService.deleteRoom(roomName)
        .then(() => console.log('[server] room deleted, call ended:', roomName))
        .catch((err) => console.error('[server] deleteRoom failed:', err.message));
    }, graceMs);
  };

  try {
    // Dial the user's phone via LiveKit SIP → Twilio SIP trunk → PSTN
    await sipClient.createSipParticipant(TRUNK_ID, TO_NUMBER, roomName, {
      fromNumber: TWILIO_FROM_NUMBER,
      participantIdentity: `caller-${callId}`,
      waitUntilAnswered: false,
    });
    console.log('[server] SIP call initiated to', TO_NUMBER, 'room:', roomName);

    // Dispatch voice agent into the same room
    // Listen for final-answer data message from agent. Connect BEFORE
    // dispatching the agent -- otherwise a fast agent could publish
    // final-answer before the listener has joined, nobody would hear it,
    // and the call would never be torn down.
    const listener = new LiveKitDataListener(roomName, callId, {
      onFinalAnswer: (data) => {
        finalize(data.answer);
        // The agent has already finished speaking its closing line before it
        // publishes final-answer (it awaits playout first), so only a short
        // grace period is needed for the tail end of audio to reach the phone.
        deleteRoomOnce(2000);
      },
      onCallerLeft: () => {
        // The phone caller hung up (or the SIP leg dropped) without a
        // confirmed answer. Nobody is on the line anymore, so tear the room
        // down immediately -- this ends the agent job and prevents the room
        // (kept alive by our listener) from lingering as an orphan.
        finalize(null);
        deleteRoomOnce(0);
      },
      onDisconnect: () => {
        // Room ended (room deleted, or our listener's own connection dropped)
        // -- flip done so the poll loop doesn't hang forever even if no
        // final-answer was received.
        finalize(null);
      },
    });
    await listener.connect();

    const dispatch = new AgentDispatchClient(LIVEKIT_HTTP, LIVEKIT_API_KEY, LIVEKIT_API_SECRET);
    await dispatch.createDispatch(roomName, 'claude-voice-agent', {
      // callerIdentity tells the agent exactly which participant is the
      // phone caller -- without it, RoomIO's default "first participant
      // it sees" fallback can just as easily latch onto our own data-only
      // listener-<callId> participant (also a valid STANDARD-kind match),
      // which never publishes audio, silently deafening the agent forever.
      metadata: JSON.stringify({ question, questions, context, project, callerIdentity: `caller-${callId}` }),
    });
    console.log('[server] agent dispatched to room:', roomName);

    res.json({ callId });
  } catch (err) {
    console.error('[server] trigger-live-call failed:', err.message);
    liveCalls.delete(callId);
    res.status(500).json({ error: err.message });
  }
});

// Polled by Claude's until-loop to get the confirmed answer
app.get('/live/:callId/result', (req, res) => {
  const live = liveCalls.get(req.params.callId);
  if (!live) return res.json({ done: true, answer: null });
  res.json({ done: live.done, answer: live.answer });
});

app.listen(PORT, () => {
  console.log(`claude-call server listening on :${PORT}`);
});
