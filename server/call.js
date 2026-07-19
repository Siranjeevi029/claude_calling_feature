require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const twilio = require('twilio');

const { TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER, TO_NUMBER } = process.env;
const client = twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);

const message = process.argv.slice(2).join(' ') || 'Claude has a question for you.';

const twiml = new twilio.twiml.VoiceResponse();
twiml.say(message);
twiml.hangup();

client.calls
  .create({
    from: TWILIO_FROM_NUMBER,
    to: TO_NUMBER,
    twiml: twiml.toString(),
  })
  .then((call) => console.log('Call started, SID:', call.sid))
  .catch((err) => console.error('Call failed:', err.message));
