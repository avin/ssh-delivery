import { after, before, describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import * as tar from 'tar';
import { buildUnpackCommand, Delivery, quoteRemotePath, resolveServersChain, resolveUmask } from '../src/delivery';
import { DeliveryOptions, ServerOptions, TaskOptions } from '../src/types';
import { makeRandomFileName, shellQuote } from '../src/utils/string';
import { randomBytes } from 'crypto';
import { hasPosixShell, localTmpForRemote, startSshServer, TestSshServer } from './helpers/sshServer';
import { startSocksServer } from './helpers/socksServer';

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
      assert.deepEqual(entries, ['single.txt']);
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
  // Путь, понятный sh (на Windows - C:/... для Git Bash)
  const shPath = (p: string) => p.replace(/\\/g, '/');

  before(async () => {
    sshServer = await startSshServer(credentials);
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
