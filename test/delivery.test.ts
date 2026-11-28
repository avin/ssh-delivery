import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import * as tar from 'tar';
import {
  buildUnpackCommand,
  buildUnpackScript,
  Delivery,
  quoteRemotePath,
  resolveServersChain,
  resolveUmask,
} from '../src/delivery';
import { DeliveryOptions, ServerOptions, TaskOptions } from '../src/types';
import { makeRandomFileName, shellQuote } from '../src/utils/string';
import { randomBytes } from 'crypto';
import { ExecFailure, hasPosixShell, localTmpForRemote, startSshServer, TestSshServer } from './helpers/sshServer';
import { startSocksServer } from './helpers/socksServer';
import { missingAgentPath, startSshAgent } from './helpers/sshAgent';
import { utils } from 'ssh2';

const posix = hasPosixShell();
const node = JSON.stringify(process.execPath);

const makeTmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-delivery-test-'));
const listArchives = (dir: string) => fs.readdirSync(dir).filter((name) => /^ssh-delivery-[0-9a-f]{24}/.test(name));

const servers = (definitions: Record<string, Partial<ServerOptions>>) =>
  Object.fromEntries(
    Object.entries(definitions).map(([name, options]) => [name, { name, host: 'h', port: 22, ...options }]),
  ) as Record<string, ServerOptions>;

describe('resolveServersChain', () => {
  test('returns servers from the first gate to the target', () => {
    const all = servers({ a: {}, b: { via: 'a' }, c: { via: 'b' } });
    assert.deepEqual(
      resolveServersChain(all.c, all).map((s) => s.name),
      ['a', 'b', 'c'],
    );
  });

  test('detects loops instead of overflowing the stack', () => {
    const all = servers({ a: { via: 'c' }, b: { via: 'a' }, c: { via: 'b' } });
    assert.throws(() => resolveServersChain(all.c, all), /loop: c -> b -> a -> c/);
  });

  test('reports a missing via server', () => {
    const all = servers({ a: { via: 'nope' } });
    assert.throws(() => resolveServersChain(all.a, all), /via server "nope" for server "a" not found/);
  });
});

describe('shell quoting', { skip: !posix && 'no POSIX shell' }, () => {
  test('shellQuote round-trips arbitrary strings through sh', () => {
    for (const value of ['plain', 'with space', "it's", '$HOME `id` $(id)', 'a"b\\c', '; rm -rf / #']) {
      const result = spawnSync('sh', ['-c', `printf %s ${shellQuote(value)}`], { encoding: 'utf8' });
      assert.equal(result.stdout, value);
    }
  });

  test('buildUnpackCommand keeps paths as single arguments', () => {
    const command = buildUnpackCommand({ archivePath: '/tmp/a b.tgz', dstPath: "/var/www/it's here; id" });
    assert.match(command, /^sh -c '/);
  });

  test('buildUnpackCommand keeps the historical umask 0000 by default, dst.umask overrides it', () => {
    assert.ok(buildUnpackCommand({ archivePath: '/tmp/a.tgz', dstPath: '/var/www' }).includes('umask 0000 &&'));
    const custom = buildUnpackCommand({ archivePath: '/tmp/a.tgz', dstPath: '/var/www', umask: '022' });
    assert.ok(custom.includes('umask 022 &&'));
    assert.ok(!custom.includes('umask 0000'));
  });

  test('buildUnpackCommand rejects a umask that is not an octal string', () => {
    assert.throws(
      () => buildUnpackCommand({ archivePath: '/tmp/a.tgz', dstPath: '/x', umask: '022; id' }),
      /Invalid umask/,
    );
  });

  test('quoteRemotePath expands ~ like a shell and quotes everything else', () => {
    const expand = (p: string) =>
      spawnSync('sh', ['-c', `printf %s ${quoteRemotePath(p)}`], {
        encoding: 'utf8',
        env: { ...process.env, HOME: '/home/me' },
      }).stdout;
    assert.equal(expand('~'), '/home/me');
    assert.equal(expand('~/'), '/home/me');
    assert.equal(expand("~/www/it's $HOME"), "/home/me/www/it's $HOME");
    assert.equal(expand('/var/~/x'), '/var/~/x');
    assert.equal(expand('~other/x'), '~other/x');
  });

  test('the unpack script delivers into ~/... and removes its temp files', async () => {
    const home = makeTmpDir();
    const src = makeTmpDir();
    // Архив в /tmp, как на сервере: GNU tar принял бы путь вида C:/... за host:path
    const remoteTmp = localTmpForRemote();
    const archiveName = `${makeRandomFileName('ssh-delivery-test')}.tgz`;
    const leftovers = () => fs.readdirSync(remoteTmp).filter((name) => name.startsWith(archiveName));
    try {
      fs.mkdirSync(path.join(src, 'sub'));
      fs.writeFileSync(path.join(src, 'sub', 'a.txt'), 'a');
      fs.writeFileSync(path.join(src, '-dash'), 'd');
      await tar.c(
        { gzip: true, file: path.join(remoteTmp, archiveName), cwd: src, portable: true },
        fs.readdirSync(src),
      );

      const result = spawnSync(
        'sh',
        ['-c', buildUnpackCommand({ archivePath: `/tmp/${archiveName}`, dstPath: '~/site dir', umask: '022' })],
        { encoding: 'utf8', env: { ...process.env, HOME: home.replace(/\\/g, '/') } },
      );
      assert.equal(result.status, 0, result.stderr);
      assert.equal(fs.readFileSync(path.join(home, 'site dir', 'sub', 'a.txt'), 'utf8'), 'a');
      assert.equal(fs.readFileSync(path.join(home, 'site dir', '-dash'), 'utf8'), 'd');
      assert.deepEqual(leftovers(), [], 'archive and work dir are removed');
    } finally {
      [home, src].forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
      leftovers().forEach((name) => fs.rmSync(path.join(remoteTmp, name), { recursive: true, force: true }));
    }
  });

  test('the unpack script extracts into a directory closed to other users', () => {
    const command = buildUnpackCommand({ archivePath: '/tmp/a.tgz', dstPath: '/x' });
    assert.match(command, /umask 077 && mkdir -- '\\''\/tmp\/a\.tgz_extr'\\'' && umask 0000 &&/);
  });

  test('the unpack work dir can be named independently of the archive', () => {
    const script = buildUnpackScript({ archivePath: '/tmp/a.tgz', dstPath: '/x', workDir: '/tmp/w' });
    assert.match(script, /umask 077 && mkdir -- '\/tmp\/w' && /);
    assert.match(script, /tar zxf '\/tmp\/a\.tgz' -C '\/tmp\/w\/files'/);
    assert.ok(!script.includes('_extr'));
  });

  test('the unpack script runs from stdin with sh -s', async () => {
    const home = makeTmpDir();
    const src = makeTmpDir();
    const remoteTmp = localTmpForRemote();
    const archiveName = `${makeRandomFileName('ssh-delivery-test')}.tgz`;
    const workName = makeRandomFileName('ssh-delivery-test');
    const leftovers = () =>
      fs.readdirSync(remoteTmp).filter((name) => name.startsWith(archiveName) || name.startsWith(workName));
    try {
      fs.writeFileSync(path.join(src, "it's.txt"), 'q');
      await tar.c({ gzip: true, file: path.join(remoteTmp, archiveName), cwd: src, portable: true }, ["it's.txt"]);
      const script = buildUnpackScript({
        archivePath: `/tmp/${archiveName}`,
        workDir: `/tmp/${workName}`,
        dstPath: "~/it's here",
      });
      const result = spawnSync('sh', ['-s'], {
        input: `${script}\n`,
        encoding: 'utf8',
        env: { ...process.env, HOME: home.replace(/\\/g, '/') },
      });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(fs.readFileSync(path.join(home, "it's here", "it's.txt"), 'utf8'), 'q');
      assert.deepEqual(leftovers(), []);
    } finally {
      [home, src].forEach((dir) => fs.rmSync(dir, { recursive: true, force: true }));
      leftovers().forEach((name) => fs.rmSync(path.join(remoteTmp, name), { recursive: true, force: true }));
    }
  });
});

describe('resolveUmask', () => {
  const task = (umask?: string) => ({ name: 't', src: { path: '.' }, dst: { server: 'web', path: '/x', umask } });
  const server = (umask?: string) => ({ name: 'web', host: 'h', umask } as ServerOptions);
  const options = (umask?: string) => ({ servers: {}, tasks: {}, umask } as DeliveryOptions);

  test('defaults to the historical 0000', () => {
    assert.equal(resolveUmask(task(), server(), options()), '0000');
  });

  test('task overrides server, server overrides top-level', () => {
    assert.equal(resolveUmask(task(), server(), options('022')), '022');
    assert.equal(resolveUmask(task(), server('002'), options('022')), '002');
    assert.equal(resolveUmask(task('077'), server('002'), options('022')), '077');
  });
});

describe('Delivery', () => {
  const baseOptions = (task: Partial<TaskOptions> = {}): DeliveryOptions => ({
    servers: { web: { name: 'web', host: '127.0.0.1', username: 'u' } as ServerOptions },
    tasks: {
      deploy: {
        name: 'deploy',
        src: { path: '.' },
        dst: { server: 'web', path: '/tmp/x' },
        ...task,
      },
    },
  });

  test('unknown task lists available tasks', async () => {
    await assert.rejects(new Delivery(baseOptions()).run('nope'), /Unknown task "nope". Available tasks: deploy/);
  });

  test('a task or a server set to null is not set', async () => {
    const options = baseOptions();
    (options.tasks as Record<string, unknown>).legacy = null;
    (options.servers as Record<string, unknown>).old = null;
    await assert.rejects(new Delivery(options).run('legacy'), /Unknown task "legacy". Available tasks: deploy$/);
  });

  test('names of Object.prototype members are not tasks or servers', async () => {
    await assert.rejects(new Delivery(baseOptions()).run('constructor'), /Unknown task "constructor"/);
    const dstToString = baseOptions({ dst: { server: 'toString', path: '/x' } });
    await assert.rejects(new Delivery(dstToString).run('deploy'), /Unknown dst server "toString"/);
    const viaConstructor = baseOptions();
    viaConstructor.servers.web.via = 'constructor';
    await assert.rejects(new Delivery(viaConstructor).run('deploy'), /via server "constructor" .* not found/);
  });

  test('via loop is reported before running before-commands', async () => {
    const options = baseOptions({ before: { run: `${node} -e "process.exit(5)"` } });
    options.servers.web.via = 'web';
    await assert.rejects(new Delivery(options).run('deploy'), /loop/);
  });

  test('runShellCommands uses a shell and reports the exit code', async () => {
    const delivery = new Delivery(baseOptions());
    await delivery.runShellCommands(`${node} -e "process.exit(0)" && ${node} -e "process.exit(0)"`);
    await assert.rejects(
      delivery.runShellCommands([`${node} -e "process.exit(0)"`, `${node} -e "process.exit(3)"`]),
      /failed with exit code 3/,
    );
  });

  test('prepareUploadArchive: empty directory is an error', async () => {
    const dir = makeTmpDir();
    try {
      const delivery = new Delivery(baseOptions());
      await assert.rejects(
        delivery.prepareUploadArchive({ ...baseOptions().tasks.deploy, src: { path: dir } }),
        /is empty, nothing to upload/,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('an empty source fails before connecting to the server', async () => {
    const dir = makeTmpDir();
    try {
      const options = baseOptions({ src: { path: dir } });
      // Порт, на котором никто не слушает: подключение дало бы другую ошибку
      options.servers.web.port = 1;
      await assert.rejects(new Delivery(options).run('deploy'), /is empty, nothing to upload/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('prepareUploadArchive: names starting with @ are archived as files, not read as archives', async () => {
    const dir = makeTmpDir();
    fs.mkdirSync(path.join(dir, '@scope', 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(dir, '@scope', 'pkg', 'index.js'), 'x');
    fs.writeFileSync(path.join(dir, '@file'), 'y');
    const delivery = new Delivery(baseOptions());
    try {
      const archive = await delivery.prepareUploadArchive({ ...baseOptions().tasks.deploy, src: { path: dir } });
      const entries: string[] = [];
      await tar.t({ file: archive, onReadEntry: (entry) => entries.push(entry.path) } as tar.TarOptionsWithAliasesFile);
      assert.deepEqual(entries.sort(), ['./@file', './@scope/', './@scope/pkg/', './@scope/pkg/index.js']);
    } finally {
      await delivery.abort();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('prepareUploadArchive keeps permissions of local files, so umask 0000 can leave them writable', async () => {
    const dir = makeTmpDir();
    const file = path.join(dir, 'shared.txt');
    fs.writeFileSync(file, 'x');
    // В Windows chmod меняет только флаг «только чтение», права файла и так 0666
    fs.chmodSync(file, 0o666);
    const delivery = new Delivery(baseOptions());
    try {
      const archive = await delivery.prepareUploadArchive({ ...baseOptions().tasks.deploy, src: { path: dir } });
      const modes: Record<string, number | undefined> = {};
      await tar.t({
        file: archive,
        onReadEntry: (entry) => {
          modes[entry.path] = entry.mode;
        },
      } as tar.TarOptionsWithAliasesFile);
      assert.equal(modes['./shared.txt'], fs.statSync(file).mode & 0o7777);
      assert.equal(modes['./shared.txt'], 0o666);
    } finally {
      await delivery.abort();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a destination server without username fails before running before-commands', async () => {
    const dir = makeTmpDir();
    const marker = path.join(dir, 'before-ran');
    const touch = `${node} -e "require('fs').writeFileSync(process.argv[1], '')" ${JSON.stringify(marker)}`;
    const options = baseOptions({ before: { run: touch } });
    delete options.servers.web.username;
    try {
      await assert.rejects(new Delivery(options).run('deploy'), /Server "web" has no username/);
      assert.equal(fs.existsSync(marker), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('run() refuses to start while the same instance is running', async () => {
    const delivery = new Delivery(baseOptions({ before: { run: `${node} -e "setTimeout(() => {}, 300)"` } }));
    const first = delivery.run('deploy');
    await assert.rejects(delivery.run('deploy'), /already running/);
    await delivery.abort();
    await assert.rejects(first, /Delivery aborted/);
  });

  test('abort() stops a running local command and reports the abort', async () => {
    const dir = makeTmpDir();
    const marker = path.join(dir, 'grandchild-finished');
    // node запускается из shell (в Windows - из cmd.exe): abort() должен завершить и его
    const script = `setTimeout(() => require('fs').writeFileSync(process.argv[1], ''), 1500)`;
    const delivery = new Delivery(baseOptions());
    try {
      const running = delivery.runShellCommands(`${node} -e "${script}" ${JSON.stringify(marker)}`);
      await new Promise((resolve) => setTimeout(resolve, 500));
      await delivery.abort();
      await assert.rejects(running, /Delivery aborted/);
      await new Promise((resolve) => setTimeout(resolve, 1500));
      assert.equal(fs.existsSync(marker), false, 'the command started from the shell is stopped too');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('prepareUploadArchive: missing source path is an error', async () => {
    const delivery = new Delivery(baseOptions());
    await assert.rejects(
      delivery.prepareUploadArchive({
        ...baseOptions().tasks.deploy,
        src: { path: path.join(os.tmpdir(), 'nope-404') },
      }),
      /is not accessible/,
    );
  });

  test('prepareUploadArchive: a single file is archived, archive goes to the OS temp dir', async () => {
    const dir = makeTmpDir();
    const file = path.join(dir, 'single.txt');
    fs.writeFileSync(file, 'hello');
    const delivery = new Delivery(baseOptions());
    const archive = await delivery.prepareUploadArchive({ ...baseOptions().tasks.deploy, src: { path: file } });
    try {
      assert.equal(path.dirname(archive), os.tmpdir());
      const entries: string[] = [];
      await tar.t({ file: archive, onReadEntry: (entry) => entries.push(entry.path) } as tar.TarOptionsWithAliasesFile);
      assert.deepEqual(entries, ['./single.txt']);
    } finally {
      await delivery.abort();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    assert.equal(fs.existsSync(archive), false, 'abort() removes the local archive');
  });
});

describe('end-to-end through an SSH gate', { skip: !posix && 'no POSIX shell with tar' }, () => {
  let sshServer: TestSshServer;
  let workDir: string;
  const remoteTmp = localTmpForRemote();
  const credentials = { username: 'deployer', password: 'secret' };
  // Ключ, который сервер знает, тот же ключ под паролем, и ключ, которого сервер не знает
  const clientKey = utils.generateKeyPairSync('ed25519');
  const passphrase = 'key secret';
  const encryptedKey = utils.generateKeyPairSync('ed25519', { passphrase, cipher: 'aes256-cbc', rounds: 16 });
  const unknownKey = utils.generateKeyPairSync('ed25519');
  // Путь, понятный sh (на Windows - C:/... для Git Bash)
  const shPath = (p: string) => p.replace(/\\/g, '/');

  before(async () => {
    sshServer = await startSshServer(credentials, { authorizedKeys: [clientKey.public, encryptedKey.public] });
    workDir = makeTmpDir();
  });

  after(async () => {
    await sshServer.close();
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  const makeOptions = (overrides: { dstPath: string; srcPath: string; gate?: Partial<ServerOptions> }) => {
    const common = {
      host: '127.0.0.1',
      port: sshServer.port,
      ...credentials,
      allowPlainPassword: true,
      hostFingerprint: sshServer.fingerprint,
    };
    return {
      servers: {
        gate: { ...common, ...overrides.gate },
        web: { ...common, via: 'gate' },
      },
      tasks: {
        deploy: {
          src: { path: overrides.srcPath },
          dst: { server: 'web', path: shPath(overrides.dstPath) },
        },
      },
    } as unknown as DeliveryOptions;
  };

  const makeSource = () => {
    const src = fs.mkdtempSync(path.join(workDir, 'src-'));
    fs.mkdirSync(path.join(src, 'nested', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(src, 'index.html'), '<h1>hi</h1>');
    fs.writeFileSync(path.join(src, '.hidden'), 'secret');
    fs.writeFileSync(path.join(src, 'nested', 'deep', "it's a file.txt"), 'deep');
    return src;
  };

  test('uploads directory contents into a path with spaces and quotes', async () => {
    const src = makeSource();
    const dst = path.join(workDir, "dst dir it's $HOME");
    const remoteBefore = listArchives(remoteTmp);
    const localBefore = listArchives(os.tmpdir());

    await new Delivery(makeOptions({ srcPath: src, dstPath: dst })).run('deploy');

    assert.equal(fs.readFileSync(path.join(dst, 'index.html'), 'utf8'), '<h1>hi</h1>');
    assert.equal(fs.readFileSync(path.join(dst, '.hidden'), 'utf8'), 'secret');
    assert.equal(fs.readFileSync(path.join(dst, 'nested', 'deep', "it's a file.txt"), 'utf8'), 'deep');
    assert.deepEqual(listArchives(remoteTmp), remoteBefore, 'remote temp files are removed');
    assert.deepEqual(listArchives(os.tmpdir()), localBefore, 'local archive is removed');
  });

  test('works when the server /tmp is the local temp dir (delivery to localhost)', async () => {
    // Тестовый сервер сам по себе такой случай: локальный архив и архив "на сервере" лежат в одном каталоге
    const src = makeSource();
    const dst = path.join(workDir, 'dst-localhost');
    await new Delivery(makeOptions({ srcPath: src, dstPath: dst })).run('deploy');
    assert.ok(fs.existsSync(path.join(dst, 'index.html')));
  });

  test('a failure while unpacking fails the delivery and cleans up remote temp files', async () => {
    const src = makeSource();
    // dst - существующий файл: mkdir -p упадёт
    const dst = path.join(workDir, 'i-am-a-file');
    fs.writeFileSync(dst, '');
    const remoteBefore = listArchives(remoteTmp);

    await assert.rejects(
      new Delivery(makeOptions({ srcPath: src, dstPath: dst })).run('deploy'),
      /Unpacking the archive on the server failed \(exit code \d+\)/,
    );
    assert.deepEqual(listArchives(remoteTmp), remoteBefore);
  });

  test('wrong gate password is reported as an authentication failure of the gate', async () => {
    const src = makeSource();
    await assert.rejects(
      new Delivery(makeOptions({ srcPath: src, dstPath: path.join(workDir, 'dst2'), gate: { password: 'wrong' } })).run(
        'deploy',
      ),
      /Authentication failed on server "gate"/,
    );
  });

  test('wrong password of the destination behind a gate is reported for the destination', async () => {
    const src = makeSource();
    const options = makeOptions({ srcPath: src, dstPath: path.join(workDir, 'dst4') });
    options.servers.web.password = 'wrong';
    await assert.rejects(new Delivery(options).run('deploy'), /Authentication failed on server "web"/);
  });

  test('host key mismatch of the destination behind a gate is reported for the destination', async () => {
    const src = makeSource();
    const options = makeOptions({ srcPath: src, dstPath: path.join(workDir, 'dst5') });
    options.servers.web.hostFingerprint = `SHA256:${'A'.repeat(43)}`;
    await assert.rejects(new Delivery(options).run('deploy'), /Host key mismatch for server "web"/);
  });

  test('a gate that cannot reach the next server is reported with the address', async () => {
    const src = makeSource();
    const options = makeOptions({ srcPath: src, dstPath: path.join(workDir, 'dst6') });
    options.servers.web.port = 1;
    await assert.rejects(
      new Delivery(options).run('deploy'),
      /server "gate".*could not open a connection to 127\.0\.0\.1:1/,
    );
  });

  test('delivers through a SOCKS5 proxy in front of the gate', async () => {
    const socks = await startSocksServer();
    try {
      const src = makeSource();
      const dst = path.join(workDir, 'dst-socks');
      await new Delivery(
        makeOptions({ srcPath: src, dstPath: dst, gate: { socksProxyHost: '127.0.0.1', socksProxyPort: socks.port } }),
      ).run('deploy');
      assert.ok(fs.existsSync(path.join(dst, 'index.html')));
      assert.equal(socks.connectedCount(), 1);
    } finally {
      await socks.close();
    }
  });

  test('a failed upload removes the partial archive on the server', async () => {
    const failingServer = await startSshServer(credentials, { failWriteAfterBytes: 10 });
    try {
      const src = makeSource();
      // Несжимаемые данные: архив заведомо больше порога
      fs.writeFileSync(path.join(src, 'random.bin'), randomBytes(256 * 1024));
      const options = makeOptions({ srcPath: src, dstPath: path.join(workDir, 'dst7') });
      options.servers = {
        web: { ...options.servers.web, port: failingServer.port, hostFingerprint: failingServer.fingerprint },
      };
      delete options.servers.web.via;
      const remoteBefore = listArchives(remoteTmp);

      await assert.rejects(new Delivery(options).run('deploy'), /No space left on device/);
      assert.deepEqual(listArchives(remoteTmp), remoteBefore);
    } finally {
      await failingServer.close();
    }
  });

  test('delivers through a chain of two gates', async () => {
    const src = makeSource();
    fs.mkdirSync(path.join(src, '@scope'));
    fs.writeFileSync(path.join(src, '@scope', 'pkg.js'), 'scoped');
    const dst = path.join(workDir, 'dst-chain');
    const options = makeOptions({ srcPath: src, dstPath: dst });
    options.servers = {
      gate: options.servers.gate,
      inner: { ...options.servers.gate, via: 'gate' },
      web: { ...options.servers.web, via: 'inner' },
    };
    await new Delivery(options).run('deploy');
    assert.equal(fs.readFileSync(path.join(dst, '@scope', 'pkg.js'), 'utf8'), 'scoped');
  });

  test('the remote archive is created new and closed to other users before any data is written', async () => {
    const src = makeSource();
    const options = makeOptions({ srcPath: src, dstPath: path.join(workDir, 'dst-mode') });
    options.servers = { web: { ...options.servers.web } };
    delete options.servers.web.via;
    const opensBefore = sshServer.sftpOpens.length;

    await new Delivery(options).run('deploy');

    const [first, ...rest] = sshServer.sftpOpens.slice(opensBefore);
    const { OPEN_MODE } = utils.sftp;
    assert.ok(first, 'the archive is opened over SFTP');
    assert.ok(first.flags & OPEN_MODE.EXCL, 'the first open must fail if the file already exists');
    assert.equal(first.mode, 0o600, 'permissions are set when the file is created, not after');
    assert.ok(
      rest.every((open) => open.filename === first.filename),
      'data is written into the same file',
    );
  });

  test('abort() while connecting through a SOCKS proxy stops the delivery', { timeout: 10000 }, async () => {
    // Прокси отвечает на CONNECT не сразу: abort() приходит, пока подключение ждёт его
    const socks = await startSocksServer({ delayMs: 3000 });
    try {
      const options = makeOptions({
        srcPath: makeSource(),
        dstPath: path.join(workDir, 'dst-socks-abort'),
        gate: { socksProxyHost: '127.0.0.1', socksProxyPort: socks.port },
      });
      const delivery = new Delivery(options);
      const running = delivery.run('deploy');
      await new Promise((resolve) => setTimeout(resolve, 500));
      await delivery.abort();
      await assert.rejects(running, /Delivery aborted/);
    } finally {
      await socks.close();
    }
  });

  test('abort() during the unpack step is reported as an abort', { timeout: 20000 }, async () => {
    const src = makeSource();
    const options = makeOptions({ srcPath: src, dstPath: path.join(workDir, 'dst-unpack-abort') });
    const delivery = new Delivery(options);
    // Прерываем, как только началась распаковка
    const originalUnpack = delivery.unpackArchiveOnRemoteServer.bind(delivery);
    delivery.unpackArchiveOnRemoteServer = (args) => {
      const unpacking = originalUnpack(args);
      void delivery.abort();
      return unpacking;
    };
    await assert.rejects(delivery.run('deploy'), /^Error: Delivery aborted$/);
  });

  test('abort() during the upload removes the partial archive on the server', { timeout: 20000 }, async () => {
    const src = makeSource();
    // Несжимаемые данные: загрузка идёт заметное время
    fs.writeFileSync(path.join(src, 'random.bin'), randomBytes(16 * 1024 * 1024));
    const options = makeOptions({ srcPath: src, dstPath: path.join(workDir, 'dst-upload-abort') });
    const delivery = new Delivery(options);
    const remoteBefore = listArchives(remoteTmp);
    const opensBefore = sshServer.sftpOpens.length;
    let aborting: Promise<void> | undefined;
    // Прерываем, как только архив создан на сервере
    const originalUpload = delivery.uploadFile.bind(delivery);
    delivery.uploadFile = (args) => {
      const uploading = originalUpload(args);
      const timer = setInterval(() => {
        if (sshServer.sftpOpens.length > opensBefore) {
          clearInterval(timer);
          aborting = delivery.abort();
        }
      }, 1);
      return uploading.finally(() => clearInterval(timer));
    };

    await assert.rejects(delivery.run('deploy'), /^Error: Delivery aborted$/);
    assert.ok(aborting, 'abort() was called during the upload');
    await aborting;
    assert.deepEqual(listArchives(remoteTmp), remoteBefore, 'the partial archive is removed from the server');
  });

  test('hostHash from the config does not break host key verification', async () => {
    const src = makeSource();
    const dst = path.join(workDir, 'dst-hosthash');
    const options = makeOptions({ srcPath: src, dstPath: dst });
    (options.servers.web as { hostHash?: string }).hostHash = 'sha256';
    (options.servers.gate as { hostHash?: string }).hostHash = 'md5';
    await new Delivery(options).run('deploy');
    assert.ok(fs.existsSync(path.join(dst, 'index.html')));
  });

  // Без таймаута регрессия подвесила бы весь прогон тестов
  test('an account restricted to SFTP fails the delivery instead of hanging', { timeout: 20000 }, async () => {
    const sftpOnlyServer = await startSshServer(credentials, { sftpOnly: true });
    try {
      const options = makeOptions({ srcPath: makeSource(), dstPath: path.join(workDir, 'dst-sftp-only') });
      options.servers = {
        web: { ...options.servers.web, port: sftpOnlyServer.port, hostFingerprint: sftpOnlyServer.fingerprint },
      };
      delete options.servers.web.via;
      const remoteBefore = listArchives(remoteTmp);
      await assert.rejects(new Delivery(options).run('deploy'), /restricted to SFTP/);
      assert.deepEqual(listArchives(remoteTmp), remoteBefore, 'the archive the script never saw is removed over SFTP');
    } finally {
      await sftpOnlyServer.close();
    }
  });

  test('the unpack script is passed on stdin, the command has nothing for the login shell to parse', async () => {
    const options = makeOptions({ srcPath: makeSource(), dstPath: path.join(workDir, "dst-stdin it's") });
    const execBefore = sshServer.execCommands.length;
    await new Delivery(options).run('deploy');
    assert.deepEqual(sshServer.execCommands.slice(execBefore), ['sh -s']);
  });

  test('a failure to delete the local archive is a warning, and the connection is still closed', async () => {
    const dst = path.join(workDir, 'dst-cleanup-fail');
    const delivery = new Delivery(makeOptions({ srcPath: makeSource(), dstPath: dst }));
    const internals = delivery as unknown as { removeArchiveFileIfExists: (p: string) => Promise<void> };
    const remove = internals.removeArchiveFileIfExists.bind(delivery);
    let archive = '';
    internals.removeArchiveFileIfExists = (p) => {
      archive = p;
      return Promise.reject(new Error('EBUSY: resource busy or locked'));
    };
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (message: string) => warnings.push(message);
    try {
      await delivery.run('deploy');
    } finally {
      console.warn = warn;
      await remove(archive);
    }
    assert.ok(fs.existsSync(path.join(dst, 'index.html')));
    assert.ok(warnings.some((w) => w.includes('Could not delete the temporary archive: EBUSY')));
    assert.equal((delivery as unknown as { activeConnection: unknown }).activeConnection, null);
  });

  // Шлюз и целевой сервер входят без пароля: способ входа задаёт тест
  const passwordlessOptions = (dstName: string, auth: Partial<ServerOptions> = {}) => {
    const options = makeOptions({ srcPath: makeSource(), dstPath: path.join(workDir, dstName) });
    Object.values(options.servers).forEach((server) => {
      delete server.password;
      Object.assign(server, auth);
    });
    return options;
  };

  // Сервер с особым поведением, к которому доставка идёт напрямую, без шлюза
  const withDirectServer = async (
    serverOptions: Parameters<typeof startSshServer>[1],
    dstName: string,
    check: (options: DeliveryOptions) => Promise<void>,
  ) => {
    const special = await startSshServer(credentials, serverOptions);
    try {
      const options = makeOptions({ srcPath: makeSource(), dstPath: path.join(workDir, dstName) });
      options.servers = {
        web: { ...options.servers.web, port: special.port, hostFingerprint: special.fingerprint },
      };
      delete options.servers.web.via;
      await check(options);
    } finally {
      await special.close();
    }
  };

  test('delivers through the gate with privateKey, an encrypted key with its passphrase', async () => {
    const options = passwordlessOptions('dst-private-key');
    options.servers.gate.privateKey = clientKey.private;
    options.servers.web.privateKey = Buffer.from(encryptedKey.private);
    options.servers.web.passphrase = passphrase;
    await new Delivery(options).run('deploy');
    assert.ok(fs.existsSync(path.join(workDir, 'dst-private-key', 'index.html')));
  });

  test('a privateKey the server does not accept is reported as rejected', async () => {
    const options = passwordlessOptions('dst-private-key-unknown', { privateKey: unknownKey.private });
    await assert.rejects(
      new Delivery(options).run('deploy'),
      /Authentication failed on server "gate"[\s\S]*the server rejected privateKey/,
    );
  });

  describe('SSH agent', () => {
    let savedAuthSock: string | undefined;
    before(() => {
      savedAuthSock = process.env.SSH_AUTH_SOCK;
    });
    after(() => {
      if (savedAuthSock === undefined) {
        delete process.env.SSH_AUTH_SOCK;
      } else {
        process.env.SSH_AUTH_SOCK = savedAuthSock;
      }
    });

    test('with no password, privateKey or agent in the config, the agent from SSH_AUTH_SOCK is used', async () => {
      const agent = await startSshAgent([unknownKey.private, clientKey.private]);
      try {
        process.env.SSH_AUTH_SOCK = agent.path;
        await new Delivery(passwordlessOptions('dst-agent')).run('deploy');
        assert.ok(fs.existsSync(path.join(workDir, 'dst-agent', 'index.html')));
      } finally {
        await agent.close();
      }
    });

    test('agent from the config: the server rejected all its keys', async () => {
      const agent = await startSshAgent([unknownKey.private]);
      try {
        const options = passwordlessOptions('dst-agent-rejected');
        options.agent = agent.path;
        await assert.rejects(
          new Delivery(options).run('deploy'),
          /Authentication failed on server "gate"[\s\S]*rejected all 1 key\(s\) from SSH agent[\s\S]*user "deployer"/,
        );
      } finally {
        await agent.close();
      }
    });

    test('an agent without keys is reported', async () => {
      const agent = await startSshAgent([]);
      try {
        const options = passwordlessOptions('dst-agent-empty', { agent: agent.path });
        await assert.rejects(new Delivery(options).run('deploy'), /SSH agent at .+ has no keys/);
      } finally {
        await agent.close();
      }
    });

    test('an agent that is not running is reported', async () => {
      const agentPath = missingAgentPath();
      const options = passwordlessOptions('dst-agent-missing', { agent: agentPath });
      await assert.rejects(new Delivery(options).run('deploy'), (error: Error) =>
        error.message.includes(`SSH agent is not available at ${agentPath}`),
      );
    });
  });

  // Команда, которая копирует файл: так before.run и after.run оставляют след, по которому виден их порядок
  const copyCommand = (from: string, to: string) =>
    `${node} -e "require('fs').copyFileSync(process.argv[1], process.argv[2])" ` +
    `${JSON.stringify(from)} ${JSON.stringify(to)}`;

  test('before.run runs before the archive is made, after.run after the files are unpacked', async () => {
    const src = makeSource();
    const dst = path.join(workDir, 'dst-before-after');
    const marker = path.join(workDir, 'after-saw.html');
    const options = makeOptions({ srcPath: src, dstPath: dst });
    options.tasks.deploy.before = { run: [copyCommand(path.join(src, 'index.html'), path.join(src, 'built.html'))] };
    options.tasks.deploy.after = { run: [copyCommand(path.join(dst, 'built.html'), marker)] };

    await new Delivery(options).run('deploy');

    assert.equal(fs.readFileSync(path.join(dst, 'built.html'), 'utf8'), '<h1>hi</h1>', 'before.run output is uploaded');
    assert.equal(fs.readFileSync(marker, 'utf8'), '<h1>hi</h1>', 'after.run sees the delivered files');
  });

  test('after.run does not run when the delivery fails', async () => {
    const src = makeSource();
    const dst = path.join(workDir, 'dst-after-skipped');
    fs.writeFileSync(dst, '');
    const marker = path.join(workDir, 'after-ran.html');
    const options = makeOptions({ srcPath: src, dstPath: dst });
    options.tasks.deploy.after = { run: copyCommand(path.join(src, 'index.html'), marker) };
    await assert.rejects(new Delivery(options).run('deploy'), /Unpacking the archive on the server failed/);
    assert.equal(fs.existsSync(marker), false);
  });

  test('a failing after.run fails the task, the files stay delivered', async () => {
    const dst = path.join(workDir, 'dst-after-fails');
    const options = makeOptions({ srcPath: makeSource(), dstPath: dst });
    options.tasks.deploy.after = { run: `${node} -e "process.exit(4)"` };
    await assert.rejects(new Delivery(options).run('deploy'), /Command ".*" failed with exit code 4/);
    assert.ok(fs.existsSync(path.join(dst, 'index.html')));
  });

  describe('passwordCommand', () => {
    // Команда печатает пароль с переводом строки (как op read и bw get) и отмечает каждый свой запуск в файле
    const passwordCommand = (password: string, runsFile: string) =>
      `${node} -e "require('fs').appendFileSync(process.argv[1], 'x'); console.log(process.argv[2])" ` +
      `${JSON.stringify(runsFile)} ${password}`;

    const withPasswordCommands = (dstName: string, commands: Record<string, string>) => {
      const options = makeOptions({ srcPath: makeSource(), dstPath: path.join(workDir, dstName) });
      Object.entries(commands).forEach(([name, command]) => {
        delete options.servers[name].password;
        options.servers[name].passwordCommand = command;
      });
      return options;
    };

    test('passwords of the gate and the destination come from their commands, each command runs once', async () => {
      const gateRuns = path.join(workDir, 'gate-password-runs');
      const webRuns = path.join(workDir, 'web-password-runs');
      const options = withPasswordCommands('dst-password-command', {
        gate: passwordCommand(credentials.password, gateRuns),
        web: passwordCommand(credentials.password, webRuns),
      });
      await new Delivery(options).run('deploy');
      assert.ok(fs.existsSync(path.join(workDir, 'dst-password-command', 'index.html')));
      assert.equal(fs.readFileSync(gateRuns, 'utf8'), 'x');
      assert.equal(fs.readFileSync(webRuns, 'utf8'), 'x');
    });

    test('a failing command stops the task before before.run, its exit code is reported', async () => {
      const marker = path.join(workDir, 'before-ran-password');
      const options = withPasswordCommands('dst-password-command-fails', { web: `${node} -e "process.exit(3)"` });
      options.tasks.deploy.before = { run: copyCommand(__filename, marker) };
      await assert.rejects(
        new Delivery(options).run('deploy'),
        /server "web": passwordCommand failed with exit code 3/,
      );
      assert.equal(fs.existsSync(marker), false);
    });

    test('an empty password is an error', async () => {
      const options = withPasswordCommands('dst-password-command-empty', { web: `${node} -e "console.log('')"` });
      await assert.rejects(
        new Delivery(options).run('deploy'),
        /server "web": passwordCommand printed an empty password/,
      );
    });

    test('a wrong password from the command is reported as such', async () => {
      const options = withPasswordCommands('dst-password-command-wrong', {
        web: passwordCommand('wrong', path.join(workDir, 'wrong-password-runs')),
      });
      await assert.rejects(
        new Delivery(options).run('deploy'),
        /Authentication failed on server "web"[\s\S]*the password from passwordCommand was rejected/,
      );
    });

    test('abort() stops a running command', { timeout: 10000 }, async () => {
      const options = withPasswordCommands('dst-password-command-abort', {
        gate: `${node} -e "setTimeout(() => {}, 30000)"`,
      });
      const delivery = new Delivery(options);
      const running = delivery.run('deploy');
      await new Promise((resolve) => setTimeout(resolve, 500));
      await delivery.abort();
      await assert.rejects(running, /^Error: Delivery aborted$/);
    });
  });

  test('a server that accepts the password only through keyboard-interactive', async () => {
    await withDirectServer({ keyboardInteractive: true }, 'dst-keyboard-interactive', async (options) => {
      await new Delivery(options).run('deploy');
      assert.ok(fs.existsSync(path.join(workDir, 'dst-keyboard-interactive', 'index.html')));

      options.servers.web.password = 'wrong';
      await assert.rejects(new Delivery(options).run('deploy'), /Authentication failed on server "web"/);

      delete options.servers.web.password;
      options.servers.web.passwordCommand = `${node} -e "console.log('${credentials.password}')"`;
      await new Delivery(options).run('deploy');
    });
  });

  test('uploadTuning sets the SFTP chunk size', async () => {
    const largestChunk = async (uploadTuning: DeliveryOptions['uploadTuning'], dstName: string) => {
      const src = makeSource();
      // Несжимаемые данные: архив заведомо больше нескольких блоков
      fs.writeFileSync(path.join(src, 'random.bin'), randomBytes(128 * 1024));
      const options = makeOptions({ srcPath: src, dstPath: path.join(workDir, dstName) });
      options.uploadTuning = uploadTuning;
      const writesBefore = sshServer.sftpWriteSizes.length;
      await new Delivery(options).run('deploy');
      assert.ok(fs.existsSync(path.join(workDir, dstName, 'random.bin')));
      return Math.max(...sshServer.sftpWriteSizes.slice(writesBefore));
    };

    // Без настройки блок ограничен только размером пакета SFTP (чуть меньше 32 КБ)
    assert.ok((await largestChunk(undefined, 'dst-tuning-default')) > 4096);
    assert.equal(await largestChunk({ writeHighWaterMarkBytes: 1024 }, 'dst-tuning-write'), 1024);
    assert.equal(await largestChunk({ readHighWaterMarkBytes: 2048 }, 'dst-tuning-read'), 2048);
    assert.equal(
      await largestChunk({ readHighWaterMarkBytes: 2048, writeHighWaterMarkBytes: 4096 }, 'dst-tuning-both'),
      4096,
      'writeHighWaterMarkBytes wins',
    );
  });

  test('delivers through a SOCKS5 proxy that requires a login, a wrong password names the proxy', async () => {
    const socks = await startSocksServer({ auth: { username: 'proxy-user', password: 'proxy-pass' } });
    try {
      const gate = {
        socksProxyHost: '127.0.0.1',
        socksProxyPort: socks.port,
        socksProxyUsername: 'proxy-user',
        socksProxyPassword: 'proxy-pass',
      };
      const dst = path.join(workDir, 'dst-socks-auth');
      await new Delivery(makeOptions({ srcPath: makeSource(), dstPath: dst, gate })).run('deploy');
      assert.ok(fs.existsSync(path.join(dst, 'index.html')));
      assert.equal(socks.connectedCount(), 1);

      const wrong = makeOptions({
        srcPath: makeSource(),
        dstPath: path.join(workDir, 'dst-socks-auth-wrong'),
        gate: { ...gate, socksProxyPassword: 'wrong' },
      });
      await assert.rejects(
        new Delivery(wrong).run('deploy'),
        new RegExp(`server "gate"[\\s\\S]*SOCKS5 proxy 127\\.0\\.0\\.1:${socks.port}: .*[Aa]uthentication`),
      );
      assert.equal(socks.connectedCount(), 1, 'the proxy does not connect with a wrong password');
    } finally {
      await socks.close();
    }
  });

  const unpackFailures: [ExecFailure, RegExp][] = [
    ['reject', /Unpacking the archive on the server failed: could not run a command/],
    ['no-exit-status', /Unpacking the archive on the server failed \(the server did not report the exit status\)/],
    ['signal', /Unpacking the archive on the server failed \(killed by SIGKILL\)/],
  ];
  unpackFailures.forEach(([execFailure, expected]) => {
    test(`unpack failure "${execFailure}" fails the delivery and removes the archive on the server`, async () => {
      await withDirectServer({ execFailure }, `dst-exec-${execFailure}`, async (options) => {
        const remoteBefore = listArchives(remoteTmp);
        await assert.rejects(new Delivery(options).run('deploy'), expected);
        assert.deepEqual(listArchives(remoteTmp), remoteBefore);
      });
    });
  });

  test('an archive that cannot be created on the server fails the upload', async () => {
    await withDirectServer({ failOpen: true }, 'dst-open-fails', async (options) => {
      const localBefore = listArchives(os.tmpdir());
      await assert.rejects(
        new Delivery(options).run('deploy'),
        /Could not create the archive \/tmp\/\S+\.tgz on the server: Permission denied/,
      );
      assert.deepEqual(listArchives(os.tmpdir()), localBefore, 'the local archive is removed');
    });
  });

  test('host key mismatch on the gate is reported', async () => {
    const src = makeSource();
    await assert.rejects(
      new Delivery(
        makeOptions({
          srcPath: src,
          dstPath: path.join(workDir, 'dst3'),
          gate: { hostFingerprint: `SHA256:${'A'.repeat(43)}` },
        }),
      ).run('deploy'),
      /Host key mismatch for server "gate"/,
    );
  });
});
