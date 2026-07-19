const { createClient, LiveTranscriptionEvents } = require('@deepgram/sdk');
const axios = require('axios');
const { mulaw } = require('alawmulaw');

const DEEPGRAM_API_KEY = process.env.DEEPGRAM_API_KEY;
const MURF_API_KEY = process.env.MURF_API_KEY;

// Convert mulaw bytes -> PCM16 buffer (vetted codec, not hand-rolled)
function mulawDecode(mulawBuffer) {
  const samples = mulaw.decode(mulawBuffer); // Int16Array
  return Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
}

// Convert PCM16 buffer -> mulaw bytes
function mulawEncode(pcmBuffer) {
  const pcm16 = new Int16Array(pcmBuffer.buffer, pcmBuffer.byteOffset, pcmBuffer.length / 2);
  return mulaw.encode(pcm16); // Uint8Array
}

// Streaming TTS via Murf's chunked HTTP endpoint -> raw PCM16 mono 8kHz,
// no WAV wrapper, no resample (this endpoint honors sample_rate/format
// directly, unlike /v1/speech/generate which always returns 44.1kHz WAV).
// Calls onPcmChunk(buffer) as each chunk arrives so playback can start
// before the full reply has finished synthesizing.
async function textToSpeechStream(text, onPcmChunk) {
  const response = await axios.post('https://api.murf.ai/v1/speech/stream', {
    text,
    voice_id: 'en-IN-pooja',
    style: 'Conversational',
    model: 'FALCON',
    format: 'pcm',
    sample_rate: 8000,
  }, {
    headers: {
      'api-key': MURF_API_KEY,
      'Content-Type': 'application/json',
    },
    responseType: 'stream',
  });

  return new Promise((resolve, reject) => {
    response.data.on('data', onPcmChunk);
    response.data.on('end', resolve);
    response.data.on('error', reject);
  });
}

// Deepgram streaming STT
async function setupDeepgramListener(onTranscript) {
  const deepgram = createClient(DEEPGRAM_API_KEY);
  const dgStream = deepgram.listen.live({
    model: 'nova-2',
    language: 'en-US',
    encoding: 'linear16',
    sample_rate: 8000,
    channels: 1,
    interim_results: true,
    smart_format: true,
    endpointing: 300, // per-phrase finalization; real 2s silence wait is the debounce below
  });

  dgStream.on(LiveTranscriptionEvents.Open, () => console.log('Deepgram stream open'));
  dgStream.on(LiveTranscriptionEvents.Close, () => console.log('Deepgram stream closed'));
  dgStream.on(LiveTranscriptionEvents.Error, (err) => {
    console.error('Deepgram error:', err && err.message, err && err.error, JSON.stringify(err));
  });

  // Deepgram fires is_final per short phrase, well before the user is actually
  // done talking. Buffer those finals and only hand the accumulated sentence
  // to onTranscript once nothing new has arrived for SILENCE_GAP_MS — that's
  // the real "user stopped talking" signal we want.
  const SILENCE_GAP_MS = 3500;
  let buffer = '';
  let flushTimer = null;

  function scheduleFlush() {
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
      if (buffer.trim()) {
        onTranscript(buffer.trim(), true);
        buffer = '';
      }
      flushTimer = null;
    }, SILENCE_GAP_MS);
  }

  dgStream.on(LiveTranscriptionEvents.Transcript, (data) => {
    const transcript = data.channel.alternatives[0].transcript;
    console.log('DG transcript event, final:', data.is_final, 'text:', JSON.stringify(transcript));
    if (!transcript) return;
    if (data.is_final) {
      buffer = buffer ? `${buffer} ${transcript}` : transcript;
      scheduleFlush();
    } else {
      onTranscript(transcript, false);
    }
  });

  return {
    send: (mulawChunk) => {
      const pcm = mulawDecode(mulawChunk);
      dgStream.send(pcm);
    },
    close: () => dgStream.requestClose(),
  };
}

module.exports = {
  mulawDecode,
  mulawEncode,
  textToSpeechStream,
  setupDeepgramListener,
};
