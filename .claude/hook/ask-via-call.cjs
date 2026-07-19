const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const CONTEXT_FILE = path.join(__dirname, '..', 'call-context.md');
const SERVER_URL = process.argv[2] || process.env.CLAUDE_CALL_SERVER_URL || 'http://localhost:3939';

function readContext() {
  try {
    return fs.readFileSync(CONTEXT_FILE, 'utf-8');
  } catch (_) {
    return null;
  }
}

function readStdin() {
  return new Promise((resolve) => {
    let data = '';
    process.stdin.on('data', (chunk) => (data += chunk));
    process.stdin.on('end', () => resolve(data));
  });
}

function postJson(url, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const { hostname, port, pathname, protocol } = new URL(url);
    const client = protocol === 'https:' ? https : http;
    const payload = JSON.stringify(body);
    const req = client.request(
      { hostname, port, path: pathname, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }, timeout: timeoutMs },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch (e) {
            reject(e);
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.write(payload);
    req.end();
  });
}

(async () => {
  const fallThrough = () => {
    process.stdout.write('{}');
    process.exit(0);
  };

  try {
    const input = JSON.parse(await readStdin());
    const toolInput = input.tool_input || {};
    const questions = toolInput.questions || [];
    if (!questions.length) return fallThrough();

    const summary = questions
      .map((q) => {
        const opts = (q.options || []).map((o) => o.label).join(', ');
        return opts ? `${q.question} Options: ${opts}.` : q.question;
      })
      .join(' Also: ');

    const context = readContext();
    const project = input.cwd ? path.basename(input.cwd) : null;
    const result = await postJson(
      `${SERVER_URL}/trigger-live-call`,
      { question: summary, questions, context, project },
      5000,
    );

    if (!result.callId) return fallThrough();

    const callId = result.callId;
    const reason =
      `A live phone call was started (callId=${callId}) to ask the user: "${summary}". ` +
      `A LiveKit voice agent is being dispatched onto this call automatically -- it handles all ` +
      `speech (greeting, conversation, answering side questions from project context, and detecting ` +
      `when the caller has given a clear confirmed answer). You do NOT need to spawn any subagent and ` +
      `you do NOT ask in the terminal.\n\n` +
      `Instead, right now in this turn: use Bash with run_in_background:true (NOT Monitor -- this is a ` +
      `one-time wait, not a recurring-event watch) with an until-loop that exits the moment "done":true, ` +
      `producing exactly ONE notification when it's actually done. Example:\n` +
      `until curl -s ${SERVER_URL}/live/${callId}/result | grep -q '"done":true'; do sleep 2; done\n` +
      `curl -s ${SERVER_URL}/live/${callId}/result\n\n` +
      `Do not call /reply or spawn voice-call-handler while this call is active -- the LiveKit agent is ` +
      `the only voice on the call. When the background task's completion notification arrives, read its ` +
      `output and use the \`answer\` field to continue the original task, exactly as if the user had ` +
      `typed it in the terminal.\n\n` +
      `This procedure applies in every session, not just this one.`;

    process.stdout.write(JSON.stringify({ decision: 'block', reason }));
    process.exit(0);
  } catch (err) {
    return fallThrough();
  }
})();
