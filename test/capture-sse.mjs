// Capture what the live Host pushes for one session (verification helper).
import { appendFileSync } from 'node:fs';

const [origin, sessionId, outFile, seconds = '120'] = process.argv.slice(2);
const started = Date.now();
const res = await fetch(`${origin}/voice-reader/stream?session=${encodeURIComponent(sessionId)}`, {
  signal: AbortSignal.timeout(Number(seconds) * 1000),
});
appendFileSync(outFile, `${new Date().toISOString()} status=${res.status} type=${res.headers.get('content-type')}\n`);
const decoder = new TextDecoder();
let tail = '';
let audio = 0;
try {
  for await (const part of res.body) {
    tail += decoder.decode(part, { stream: true });
    let at;
    while ((at = tail.indexOf('\n')) >= 0) {
      const line = tail.slice(0, at).trim();
      tail = tail.slice(at + 1);
      if (!line.startsWith('data:')) continue;
      const data = JSON.parse(line.slice(5).trim());
      const size = data.b64 ? Buffer.from(data.b64, 'base64').length : 0;
      appendFileSync(outFile, `${Date.now() - started}ms ${data.kind}${data.text ? ' "' + data.text.slice(0, 40) + '"' : ''}${size ? ' ' + size + 'B' : ''}\n`);
      if (data.kind === 'audio') audio += 1;
    }
    if (audio >= 2) break;
  }
} catch (error) {
  appendFileSync(outFile, `end: ${error?.name ?? error}\n`);
}
appendFileSync(outFile, `done audio=${audio}\n`);
