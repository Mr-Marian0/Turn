// Stand-in for the `claude` CLI in tests. The prompt says how to behave:
//   LINGER<ms>  keep running that long after stdin closes      NOEXIT  never exit on its own
//   ERRORS      fail the way the CLI does for a missing session
//   CANCEL      ask for approval, then withdraw the request
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let buf = '';
let started = false;
process.stdin.on('data', async (d) => {
  buf += d;
  if (started || !buf.includes('\n')) return;
  started = true;
  if (buf.includes('NOEXIT')) setInterval(() => {}, 1000);
  if (buf.includes('ERRORS')) return out({ type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['No conversation found with session ID: x'] });
  if (buf.includes('CANCEL')) {
    out({ type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', tool_name: 'Edit', input: { file_path: 'x' } } });
    await sleep(150);
    out({ type: 'control_cancel_request', request_id: 'r1' });
    await sleep(600);
  }
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'ok' });
});
process.stdin.on('end', () => {
  if (!buf.includes('NOEXIT')) setTimeout(() => process.exit(0), Number(/LINGER(\d+)/.exec(buf)?.[1] || 0));
});
