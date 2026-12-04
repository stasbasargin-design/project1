import {spawn} from 'node:child_process';
import {existsSync, mkdtempSync} from 'node:fs';
import {rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';

export function startTestBrowser(prefix, extraArgs = []) {
  const executable = [
    process.env.CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
  ].find(path => path && existsSync(path));
  if (!executable) throw Error('Set CHROME_PATH to a local Chromium browser');
  const profile = mkdtempSync(join(tmpdir(), prefix));
  const child = spawn(executable, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--remote-debugging-port=0',
    ...extraArgs, '--user-data-dir=' + profile, 'about:blank'
  ], {windowsHide:true, stdio:['ignore', 'ignore', 'pipe']});
  let diagnostics = '', port, socket, spawnError;
  child.on('error', error => { spawnError = error; });
  const closed = new Promise(resolve => child.once('close', resolve));
  // Chrome announces its listening endpoint on stderr. Reading the profile
  // file as soon as it exists races the Windows writer's exclusive handle.
  child.stderr.setEncoding('utf8').on('data', chunk => {
    diagnostics = (diagnostics + chunk).slice(-4096);
    port ??= /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(diagnostics)?.[1];
  });
  return {
    get diagnostics() { return diagnostics; },
    async connect() {
      for (let n = 0; !port && n < 200; n++) {
        if (spawnError) throw spawnError;
        if (child.exitCode !== null || child.signalCode !== null) break;
        await delay(50);
      }
      if (!port) throw Error('Browser did not announce its debugging port. ' + diagnostics);
      const pages = await (await fetch('http://127.0.0.1:' + port + '/json/list')).json();
      socket = new WebSocket(pages.find(page => page.type === 'page').webSocketDebuggerUrl);
      await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
      return socket;
    },
    async close() {
      if (socket?.readyState === WebSocket.OPEN) {
        // Chrome may close its connection before replying to Browser.close.
        // Process exit confirms shutdown and lets Chrome release its children.
        socket.send(JSON.stringify({id:2147483647, method:'Browser.close'}));
        await Promise.race([closed, delay(3000, undefined, {ref:false})]);
      }
      if (child.exitCode === null && child.signalCode === null && !spawnError) child.kill('SIGKILL');
      await closed;
      socket?.close();
      await rm(profile, {recursive:true, force:true, maxRetries:8, retryDelay:150});
    }
  };
}
