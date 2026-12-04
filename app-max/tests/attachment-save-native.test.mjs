import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const out = mkdtempSync(join(tmpdir(), 'imax-attachment-save-'));
function run(name, args) {
  const command = process.env.JAVA_HOME
    ? join(process.env.JAVA_HOME, 'bin', name + (process.platform === 'win32' ? '.exe' : ''))
    : name;
  const result = spawnSync(command, args, {cwd:root, encoding:'utf8', windowsHide:true, timeout:30000});
  assert.equal(result.status, 0, result.stderr || String(result.error));
  if (result.stdout) console.log(result.stdout.trim());
}
try {
  run('javac', ['-encoding', 'UTF-8', '-d', out, 'android/app/src/main/java/ru/eazia/imax/AttachmentTransfer.java', 'tests/fixtures/AttachmentTransferTest.java']);
  run('java', ['-ea', '-cp', out, 'ru.eazia.imax.AttachmentTransferTest']);
} finally {
  rmSync(out, {recursive:true, force:true});
}
