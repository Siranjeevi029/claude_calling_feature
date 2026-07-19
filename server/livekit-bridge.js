'use strict';
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const {
  Room, RoomEvent,
  AudioSource, AudioFrame,
  LocalAudioTrack, TrackPublishOptions, TrackSource, TrackKind,
  AudioStream,
} = require('@livekit/rtc-node');
const { AccessToken, AgentDispatchClient } = require('livekit-server-sdk');

const LIVEKIT_URL = process.env.LIVEKIT_URL;
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY;
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET;
const AGENT_NAME = 'claude-voice-agent';
const SAMPLE_RATE = 8000;
const CHANNELS = 1;
const SAMPLES_PER_FRAME = 160; // 20ms @ 8kHz

class TwilioLiveKitBridge {
  // onAgentAudio(pcm16Buffer), onFinalAnswer({answer}) -- called when the
  // agent publishes its "final-answer" data message
  constructor(callId, { onAgentAudio, onFinalAnswer } = {}) {
    this.callId = callId;
    this.onAgentAudio = onAgentAudio;
    this.onFinalAnswer = onFinalAnswer;
    this._room = new Room();
    this._audioSource = new AudioSource(SAMPLE_RATE, CHANNELS);
    this._roomName = `call-${callId}`;
    this._connected = false;
    // captureFrame() must be awaited one-at-a-time -- firing concurrent,
    // unawaited calls throws RtcError InvalidState ("failed to capture frame")
    // on every frame, so caller audio never reaches the room at all.
    this._captureChain = Promise.resolve();
    // LiveKit's worker prewarm pool can occasionally let two processes both
    // accept the same dispatch, producing two agent participants that both
    // publish audio -- piping both into Twilio interleaves them into garbled
    // "robotic" noise. Only pipe the first agent track we see.
    this._agentTrackPiped = false;
  }

  get roomName() { return this._roomName; }

  async connect(dispatchMetadata) {
    const at = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
      identity: `caller-${this.callId}`,
      name: 'Caller',
    });
    at.addGrant({ room: this._roomName, roomJoin: true, canPublish: true, canSubscribe: true });
    const token = await at.toJwt();

    this._room.on(RoomEvent.TrackSubscribed, (track, _pub, participant) => {
      if (track.kind !== TrackKind.KIND_AUDIO) return;
      if (this._agentTrackPiped) {
        console.warn('[lk-bridge] ignoring extra agent audio track from', participant.identity, '(duplicate dispatch)');
        return;
      }
      this._agentTrackPiped = true;
      console.log('[lk-bridge] subscribed to audio from', participant.identity);
      this._pipeAgentAudio(track);
    });

    this._room.on(RoomEvent.DataReceived, (payload, _participant, _kind, topic) => {
      if (topic !== 'final-answer') return;
      try {
        const data = JSON.parse(Buffer.from(payload).toString('utf-8'));
        console.log('[lk-bridge] final-answer received:', data);
        if (this.onFinalAnswer) this.onFinalAnswer(data);
      } catch (err) {
        console.error('[lk-bridge] failed to parse final-answer payload:', err.message);
      }
    });

    // dynacast: false is required -- with it on, LiveKit's dynamic broadcast
    // optimization paused/muted the agent's audio layer for this headless
    // Node client (browsers don't trigger this; their WebRTC stack signals
    // active viewing differently), producing structurally-valid but silent
    // frames with no error.
    await this._room.connect(LIVEKIT_URL, token, { autoSubscribe: true, dynacast: false });
    this._connected = true;
    console.log('[lk-bridge] connected to room:', this._roomName);

    const track = LocalAudioTrack.createAudioTrack('caller', this._audioSource);
    const opts = new TrackPublishOptions();
    opts.source = TrackSource.SOURCE_MICROPHONE;
    await this._room.localParticipant.publishTrack(track, opts);
    console.log('[lk-bridge] caller audio track published');

    for (const [, p] of this._room.remoteParticipants) {
      for (const [, pub] of p.trackPublications) {
        if (pub.track && pub.track.kind === TrackKind.KIND_AUDIO && !this._agentTrackPiped) {
          this._agentTrackPiped = true;
          this._pipeAgentAudio(pub.track);
        }
      }
    }

    try {
      const httpUrl = LIVEKIT_URL.replace(/^wss?:\/\//, 'https://');
      const dispatch = new AgentDispatchClient(httpUrl, LIVEKIT_API_KEY, LIVEKIT_API_SECRET);
      await dispatch.createDispatch(this._roomName, AGENT_NAME, {
        metadata: dispatchMetadata ? JSON.stringify(dispatchMetadata) : undefined,
      });
      console.log('[lk-bridge] agent dispatched to room:', this._roomName);
    } catch (err) {
      console.warn('[lk-bridge] agent dispatch warning (agent may already be running):', err.message);
    }
  }

  async _pipeAgentAudio(track) {
    const stream = new AudioStream(track, SAMPLE_RATE, CHANNELS);
    for await (const frame of stream) {
      if (!this.onAgentAudio || !this._connected) continue;
      // NOTE: Buffer.from(typedArray) does NOT copy raw bytes -- it treats
      // each element as a numeric value and truncates to a byte, corrupting
      // 16-bit samples. Must build the view from .buffer/.byteOffset/.byteLength
      // (and copy explicitly with Buffer.concat/Uint8Array.slice if a real
      // copy is ever needed).
      const pcm16 = Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength);
      this.onAgentAudio(pcm16);
    }
  }

  pushCallerAudio(pcm16Buffer) {
    if (!this._connected) return;
    const u8 = new Uint8Array(pcm16Buffer);
    const samples = new Int16Array(u8.buffer, u8.byteOffset, u8.byteLength / 2);
    let offset = 0;
    while (offset + SAMPLES_PER_FRAME <= samples.length) {
      const chunk = new Int16Array(SAMPLES_PER_FRAME);
      chunk.set(samples.subarray(offset, offset + SAMPLES_PER_FRAME));
      const frame = new AudioFrame(chunk, SAMPLE_RATE, CHANNELS, SAMPLES_PER_FRAME);
      this._captureChain = this._captureChain
        .then(() => this._audioSource.captureFrame(frame))
        .catch((e) => console.error('[lk-bridge] captureFrame err:', e.message));
      offset += SAMPLES_PER_FRAME;
    }
  }

  async disconnect() {
    this._connected = false;
    try { await this._room.disconnect(); } catch (_) {}
  }
}

module.exports = { TwilioLiveKitBridge };
