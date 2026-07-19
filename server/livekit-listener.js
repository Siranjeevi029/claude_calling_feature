'use strict';
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const { Room, RoomEvent } = require('@livekit/rtc-node');
const { AccessToken } = require('livekit-server-sdk');

const LIVEKIT_URL = process.env.LIVEKIT_URL;
const LIVEKIT_API_KEY = process.env.LIVEKIT_API_KEY;
const LIVEKIT_API_SECRET = process.env.LIVEKIT_API_SECRET;

// Joins a LiveKit room as a silent observer (no audio publish) and listens
// for the agent's "final-answer" data message. Much simpler than the old
// TwilioLiveKitBridge -- no audio relay needed since LiveKit SIP handles
// the Twilio<->LiveKit audio path natively.
class LiveKitDataListener {
  constructor(roomName, callId, { onFinalAnswer, onDisconnect, onCallerLeft } = {}) {
    this._roomName = roomName;
    this._callId = callId;
    this._onFinalAnswer = onFinalAnswer;
    this._onDisconnect = onDisconnect;
    this._onCallerLeft = onCallerLeft;
    this._room = new Room();
  }

  async connect() {
    const at = new AccessToken(LIVEKIT_API_KEY, LIVEKIT_API_SECRET, {
      identity: `listener-${this._callId}`,
    });
    at.addGrant({ room: this._roomName, roomJoin: true, canSubscribe: true, canPublish: false });
    const token = await at.toJwt();

    this._room.on(RoomEvent.DataReceived, (payload, _participant, _kind, topic) => {
      if (topic !== 'final-answer') return;
      try {
        const data = JSON.parse(Buffer.from(payload).toString('utf-8'));
        console.log('[listener] final-answer received:', data);
        if (this._onFinalAnswer) this._onFinalAnswer(data);
      } catch (err) {
        console.error('[listener] failed to parse final-answer:', err.message);
      }
      this._room.disconnect().catch(() => {});
    });

    // When the phone caller (SIP participant `caller-<callId>`) leaves the
    // room -- i.e. they hung up, or the SIP leg dropped -- the call is over.
    // The agent exits on its own (close_on_disconnect), but the room would
    // otherwise linger forever because THIS listener is still a participant
    // keeping it alive. Signal up so the server can tear the room down and
    // avoid orphaned rooms piling up on LiveKit cloud.
    this._room.on(RoomEvent.ParticipantDisconnected, (participant) => {
      const identity = participant && participant.identity;
      if (identity && identity.startsWith('caller-')) {
        console.log('[listener] caller left the room:', identity);
        if (this._onCallerLeft) this._onCallerLeft();
      }
    });

    this._room.on(RoomEvent.Disconnected, () => {
      console.log('[listener] room disconnected:', this._roomName);
      if (this._onDisconnect) this._onDisconnect();
    });

    await this._room.connect(LIVEKIT_URL, token, { autoSubscribe: false });
    console.log('[listener] connected to room:', this._roomName);
  }

  disconnect() {
    return this._room.disconnect().catch(() => {});
  }
}

module.exports = { LiveKitDataListener };
