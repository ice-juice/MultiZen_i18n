import { spawn } from 'node:child_process';
const [host, core, mode, port] = process.argv.slice(2);
const args = mode === 'serve' ? ['--serve', core, String(process.pid), port] : ['--check', core, String(process.pid)];
const child = spawn(host, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
let stdout = '', stderr = '';
child.stdin.on('error', () => {});
child.stdout.on('data', bytes => {
  stdout += bytes;
  for (;;) { const index = stdout.indexOf('\n'); if (index < 0) break;
    const line = stdout.slice(0, index); stdout = stdout.slice(index + 1);
    process.send?.({ kind: 'line', value: JSON.parse(line) });
  }
});
child.stderr.on('data', bytes => { stderr += bytes; });
process.on('message', message => {
  if (message.kind === 'config') child.stdin.write(Buffer.from(message.base64, 'base64'));
  else if (message.kind === 'eof') child.stdin.end();
  else if (message.kind === 'kill-host') child.kill();
});
child.on('close', code => { process.send?.({ kind: 'closed', code, stderr }, () => process.exit(code ?? 1)); });
child.on('error', () => process.exit(90));
