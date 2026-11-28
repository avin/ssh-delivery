import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';

const cliPath = path.join(__dirname, '..', 'src', 'cli.ts');

describe('cli', () => {
  let dir: string;
  let configPath: string;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-delivery-cli-'));
    configPath = path.join(dir, 'conf.js');
    fs.writeFileSync(
      configPath,
      `module.exports = { servers: { web: { host: 'h', username: 'u' } }, tasks: { deploy: ` +
        `{ src: { path: '.' }, dst: { server: 'web', path: '/x' } } } };`,
    );
  });

  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Домашний каталог - пустой временный, чтобы ~/.deliveryrc* машины не влиял на тест
  const run = (args: string[]) =>
    spawnSync(process.execPath, ['--require', require.resolve('ts-node/register'), cliPath, ...args], {
      encoding: 'utf8',
      cwd: dir,
      env: {
        ...process.env,
        HOME: dir,
        USERPROFILE: dir,
        TS_NODE_PROJECT: path.join(__dirname, '..', 'tsconfig.json'),
      },
    });

  test('-c before the task name takes one file, the rest is the task', () => {
    const result = run(['-c', configPath, 'nope']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unknown task "nope"\. Available tasks: deploy/);
  });

  test('a task name that looks like a number stays a string', () => {
    const result = run(['007', '-c', configPath]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unknown task "007"/);
  });
});
