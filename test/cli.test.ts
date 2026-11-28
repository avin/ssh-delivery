import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn } from 'child_process';
import { hasPosixShell, startSshServer, TestSshServer } from './helpers/sshServer';

const cliPath = path.join(__dirname, '..', 'src', 'cli.ts');
const node = JSON.stringify(process.execPath);

type CliResult = { status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string };

/**
 * Запустить CLI асинхронно (тестовый SSH-сервер работает в этом же процессе и должен отвечать).
 * Домашний каталог подменяется, чтобы ~/.deliveryrc* машины не влиял на тест.
 */
const startCli = (args: string[], { cwd, home }: { cwd: string; home: string }) => {
  const child = spawn(process.execPath, ['--require', require.resolve('ts-node/register'), cliPath, ...args], {
    cwd,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      TS_NODE_PROJECT: path.join(__dirname, '..', 'tsconfig.json'),
    },
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (data: Buffer) => {
    stdout += data.toString();
  });
  child.stderr.on('data', (data: Buffer) => {
    stderr += data.toString();
  });
  const result = new Promise<CliResult>((resolve) => {
    child.on('close', (status, signal) => resolve({ status, signal, stdout, stderr }));
  });
  return { child, result };
};

const writeConfig = (file: string, config: unknown) => {
  fs.writeFileSync(file, `module.exports = ${JSON.stringify(config, null, 2)};`);
};

describe('cli', () => {
  let dir: string;
  let configPath: string;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-delivery-cli-'));
    configPath = path.join(dir, 'conf.js');
    writeConfig(configPath, {
      servers: { web: { host: 'h', username: 'u' } },
      tasks: { deploy: { src: { path: '.' }, dst: { server: 'web', path: '/x' } } },
    });
  });

  after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const run = (args: string[]) => startCli(args, { cwd: dir, home: dir }).result;

  test('-c before the task name takes one file, the rest is the task', async () => {
    const result = await run(['-c', configPath, 'nope']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unknown task "nope"\. Available tasks: deploy/);
  });

  test('a task name that looks like a number stays a string', async () => {
    const result = await run(['007', '-c', configPath]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unknown task "007"/);
  });

  test('without a task name the available tasks are listed', async () => {
    const result = await run(['-c', configPath]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Task name is required[\s\S]*Available tasks: deploy/);
  });

  test('more than one task name is an error', async () => {
    const result = await run(['deploy', 'other', '-c', configPath]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Only one task can be run at a time, got: deploy, other/);
  });

  test('a mistyped option is an error, not ignored', async () => {
    const result = await run(['deploy', '--confg', configPath]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Unknown argument: confg/);
  });

  test('a missing config file passed with -c is an error', async () => {
    const result = await run(['deploy', '-c', path.join(dir, 'missing.js')]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Config file not found: .*missing\.js/);
  });

  test('a failing before.run command ends with exit code 1', async () => {
    const failing = path.join(dir, 'failing.js');
    writeConfig(failing, {
      servers: { web: { host: 'h', username: 'u' } },
      tasks: {
        deploy: {
          before: { run: `${node} -e "process.exit(3)"` },
          src: { path: '.' },
          dst: { server: 'web', path: '/x' },
        },
      },
    });
    const result = await run(['deploy', '-c', failing]);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /failed with exit code 3/);
  });

  describe(
    'delivery from config files in the home and current directories',
    { skip: !hasPosixShell() && 'no POSIX shell with tar' },
    () => {
      let sshServer: TestSshServer;
      const credentials = { username: 'deployer', password: 'secret' };

      before(async () => {
        sshServer = await startSshServer(credentials);
      });

      after(async () => {
        await sshServer.close();
      });

      test('servers from ~/.deliveryrc.js, tasks from ./delivery.config.js, exit code 0', async () => {
        const home = fs.mkdtempSync(path.join(dir, 'home-'));
        const project = fs.mkdtempSync(path.join(dir, 'project-'));
        const dst = path.join(dir, 'cli-dst').replace(/\\/g, '/');
        fs.mkdirSync(path.join(project, 'build'));
        fs.writeFileSync(path.join(project, 'build', 'index.html'), '<h1>cli</h1>');
        writeConfig(path.join(home, '.deliveryrc.js'), {
          servers: {
            web: {
              host: '127.0.0.1',
              port: sshServer.port,
              ...credentials,
              allowPlainPassword: true,
              hostFingerprint: sshServer.fingerprint,
            },
          },
        });
        writeConfig(path.join(project, 'delivery.config.js'), {
          tasks: { deploy: { src: { path: './build' }, dst: { server: 'web', path: dst } } },
        });

        const result = await startCli(['deploy'], { cwd: project, home }).result;

        assert.equal(result.status, 0, result.stderr);
        assert.match(result.stdout, /Delivery successfully done/);
        assert.equal(fs.readFileSync(path.join(dst, 'index.html'), 'utf8'), '<h1>cli</h1>');
      });
    },
  );

  // В Windows сигналы POSIX не доставляются: kill() завершает процесс без обработчиков
  describe('signals', { skip: process.platform === 'win32' && 'no POSIX signals on Windows' }, () => {
    const waitFor = async (condition: () => boolean, timeoutMs = 20000) => {
      const started = Date.now();
      while (!condition()) {
        if (Date.now() - started > timeoutMs) {
          throw new Error('timed out');
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };

    const cases: [NodeJS.Signals, number][] = [
      ['SIGINT', 130],
      ['SIGTERM', 143],
    ];
    cases.forEach(([signal, exitCode]) => {
      test(`${signal} stops a running before.run command and exits with ${exitCode}`, { timeout: 30000 }, async () => {
        const work = fs.mkdtempSync(path.join(dir, 'signal-'));
        const started = path.join(work, 'started');
        const finished = path.join(work, 'finished');
        const script =
          `require('fs').writeFileSync(process.argv[1], ''); ` +
          `setTimeout(() => require('fs').writeFileSync(process.argv[2], ''), 2000)`;
        const config = path.join(work, 'conf.js');
        writeConfig(config, {
          servers: { web: { host: 'h', username: 'u' } },
          tasks: {
            deploy: {
              before: { run: `${node} -e "${script}" ${JSON.stringify(started)} ${JSON.stringify(finished)}` },
              src: { path: '.' },
              dst: { server: 'web', path: '/x' },
            },
          },
        });

        const cli = startCli(['deploy', '-c', config], {
          cwd: work,
          home: work,
        });
        await waitFor(() => fs.existsSync(started));
        cli.child.kill(signal);
        const result = await cli.result;

        assert.equal(result.status, exitCode);
        assert.match(result.stdout, new RegExp(`${signal} received\\. Stop delivery`));
        await new Promise((resolve) => setTimeout(resolve, 2500));
        assert.equal(fs.existsSync(finished), false, 'the before.run command is stopped too');
      });
    });
  });
});
