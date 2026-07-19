require('dotenv').config({ path: require('path').join(__dirname, '..', '.env') });
const twilio = require('twilio');

const { TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, TWILIO_FROM_NUMBER, TO_NUMBER } = process.env;

const client = twilio(TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN);

client.calls
  .create({
    from: TWILIO_FROM_NUMBER,
    to: TO_NUMBER,
    url: 'http://demo.twilio.com/docs/voice.xml', // Twilio's hosted demo TwiML, no server needed
  })
  .then((call) => console.log('Call started, SID:', call.sid))
  .catch((err) => console.error('Call failed:', err.message));
