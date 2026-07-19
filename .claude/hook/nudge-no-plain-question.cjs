#!/usr/bin/env node
// UserPromptSubmit hook -- backstop for the recurring failure where Claude
// reads CLAUDE.md's "never ask plainly in chat" rule, then still replies
// with an acknowledgment like "Ready -- what changes?" on the very first,
// intentionally vague message of a session. That's a prompt-only rule with
// no code-level enforcement (unlike AskUserQuestion's PreToolUse hook,
// which intercepts an actual tool call -- there's no equivalent hook that
// can intercept plain assistant text). This can only nudge, not block: it
// pattern-matches messages that look like a vague task opener and injects
// a loud, fresh reminder right before Claude drafts its reply, since
// recency in context beats a rule buried in a 140-line file read minutes
// earlier.
//
// Heuristic, not exhaustive -- false negatives on novel phrasing are
// expected. False positives just add a redundant reminder, which is cheap.

let input = '';
process.stdin.on('data', (chunk) => { input += chunk; });
process.stdin.on('end', () => {
  try {
    const data = JSON.parse(input);
    const prompt = (data.prompt || '').trim();
    const lowered = prompt.toLowerCase();

    // Every repro of this bug so far has used some variant of this exact
    // phrase to intentionally test the rule -- treat it as a strong signal.
    const explicitTestPhrase = /proceed only after reading/i.test(prompt);

    // General vague-opener patterns: announcing work is coming without
    // saying what, or asking to be given options/choices.
    const vagueOpener =
      /\b(we'?re going to|we are going to|going to|let'?s|gonna)\b.{0,15}\bmake\b.{0,15}\bchanges?\b/i.test(prompt) ||
      /\bmake some changes\b/i.test(prompt) ||
      /\bgive me options\b/i.test(prompt) ||
      /\b(what changes|what should (i|we) (do|change))\b/i.test(prompt);

    // Skip the nudge if the message already contains concrete task
    // markers -- a file path, a quoted string, or a specific identifier --
    // since those signal the task is NOT ambiguous and a call would be a
    // wasted interruption per CLAUDE.md's own "do not call" rules.
    const hasConcreteMarker = /[\/\\][\w.-]+\.\w+|`[^`]+`|"[^"]{3,}"/.test(prompt);

    if ((explicitTestPhrase || vagueOpener) && !hasConcreteMarker) {
      process.stdout.write(JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'UserPromptSubmit',
          additionalContext:
            'This message looks like a vague task opener (no concrete file/detail given). ' +
            'Per CLAUDE.md: do NOT reply with an acknowledgment like "Ready -- what changes?" ' +
            'or any text ending in a question -- that is the exact forbidden pattern. ' +
            'Either explore the repo for enough context to proceed, or call AskUserQuestion ' +
            '(after writing .claude/call-context.md) right now. Do not send a plain-text reply first.',
        },
      }));
    }
  } catch (e) {
    // Silent fail -- never block the prompt over a hook bug.
  }
});
