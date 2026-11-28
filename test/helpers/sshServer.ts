import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { spawn, spawnSync } from 'child_process';
import { Connection, Server, utils } from 'ssh2';
import { fingerprintOf } from '../../src/connection';

const { OPEN_MODE, STATUS_CODE } = utils.sftp;

/**
 * Есть ли POSIX-окружение для выполнения скрипта распаковки (на Windows - Git Bash или busybox-w32)
 */
export const hasPosixShell = () => {
  const result = spawnSync('sh', ['-c', 'command -v tar && command -v cp'], { encoding: 'utf8' });
  return result.status === 0;
};

// Путь Windows к /tmp спрашивается у самого sh. cygpath из PATH может принадлежать другому окружению:
// busybox-w32 из scoop при Git\usr\bin в PATH нашёл бы cygpath Git Bash, а у того /tmp другой.
// Git Bash (MSYS) печатает путь Windows через pwd -W, busybox-w32 - обычным pwd (C:/tmp),
// Cygwin - только через свой cygpath
const WINDOWS_TMP_SCRIPT =
  'cd /tmp && { pwd -W 2>/dev/null || { p=$(pwd); case "$p" in [A-Za-z]:*) echo "$p" ;; *) cygpath -w "$p" ;; esac; }; }';

let windowsTmp: string | undefined;

/**
 * Каталог, который `sh` видит как /tmp. На Windows он зависит от того, какой sh первый в PATH:
 * у Git Bash это %TEMP%, у busybox-w32 - /tmp в корне текущего диска
 */
export const localTmpForRemote = () => {
  if (process.platform !== 'win32') {
    return '/tmp';
  }
  if (windowsTmp) {
    return windowsTmp;
  }
  const fail = (details: string) => {
    throw new Error(`Could not find the Windows directory that sh sees as /tmp: ${details}`);
  };
  const result = spawnSync('sh', ['-c', WINDOWS_TMP_SCRIPT], { encoding: 'utf8' });
  const dir = result.stdout?.trim();
  if (result.status !== 0 || !dir || !/^[A-Za-z]:[\\/]/.test(dir)) {
    return fail(dir || result.stderr || String(result.error?.message));
  }
  // Проверка: файл, созданный в найденном каталоге, sh должен видеть как /tmp/<имя>.
  // Иначе тесты упали бы позже и непонятно (tar: can't open '/tmp/...')
  const probe = `ssh-delivery-probe-${randomBytes(8).toString('hex')}`;
  const probePath = path.join(path.normalize(dir), probe);
  fs.writeFileSync(probePath, '');
  try {
    if (spawnSync('sh', ['-c', `test -f /tmp/${probe}`]).status !== 0) {
      return fail(`sh does not see ${probePath} as /tmp/${probe}`);
    }
  } finally {
    fs.rmSync(probePath, { force: true });
  }
  windowsTmp = path.normalize(dir);
  return windowsTmp;
};

// Запрос SFTP OPEN: флаги (utils.sftp.OPEN_MODE) и права, переданные при создании файла
export type SftpOpen = { filename: string; flags: number; mode?: number };

// Как ведёт себя команда распаковки: 'reject' - сервер отказывается её выполнять, 'no-exit-status' - канал
// закрывается без кода выхода, 'signal' - команда убита сигналом
export type ExecFailure = 'reject' | 'no-exit-status' | 'signal';

export type TestSshServer = {
  port: number;
  fingerprint: string;
  close: () => Promise<void>;
  execCommands: string[];
  sftpOpens: SftpOpen[];
  // Размеры блоков, записанных по SFTP
  sftpWriteSizes: number[];
};

/**
 * Минимальный SSH-сервер для тестов: пароль и ключи, SFTP (только запись файлов), exec через sh, проброс TCP
 */
export const startSshServer = async (
  credentials: { username: string; password: string },
  {
    failWriteAfterBytes,
    sftpOnly,
    authorizedKeys = [],
    execFailure,
    failOpen,
    keyboardInteractive,
  }: {
    // Сбой записи по SFTP после стольких байтов (имитация нехватки места)
    failWriteAfterBytes?: number;
    // Вместо команды exec читает stdin как пакеты SFTP и завершается без вывода, как ForceCommand internal-sftp
    sftpOnly?: boolean;
    // Открытые ключи (формат OpenSSH), с которыми пользователь credentials.username входит без пароля
    authorizedKeys?: string[];
    execFailure?: ExecFailure;
    // SFTP OPEN всегда завершается ошибкой (например, нет прав на /tmp)
    failOpen?: boolean;
    // Пароль принимается только через keyboard-interactive (как sshd с PAM и PasswordAuthentication no)
    keyboardInteractive?: boolean;
  } = {},
): Promise<TestSshServer> => {
  const hostKey = utils.generateKeyPairSync('ed25519');
  const parsed = utils.parseKey(hostKey.public);
  if (parsed instanceof Error) {
    throw parsed;
  }
  const fingerprint = fingerprintOf(parsed.getPublicSSH());
  // Только по требованию: тестам без SFTP (например, через SOCKS-прокси) POSIX-окружение не нужно
  let remoteTmp: string | undefined;
  const execCommands: string[] = [];
  const sftpOpens: SftpOpen[] = [];
  const sftpWriteSizes: number[] = [];
  const authorized = authorizedKeys.map((publicKey) => {
    const parsed = utils.parseKey(publicKey);
    if (parsed instanceof Error) {
      throw parsed;
    }
    return parsed;
  });
  // Клиенты нужны, чтобы закрыть сервер, не дожидаясь их отключения
  const clients = new Set<Connection>();

  const mapPath = (remotePath: string) =>
    remotePath.startsWith('/tmp/')
      ? path.join((remoteTmp ??= localTmpForRemote()), remotePath.slice('/tmp/'.length))
      : remotePath;

  const server = new Server({ hostKeys: [hostKey.private] }, (client) => {
    clients.add(client);
    client.on('close', () => clients.delete(client));
    client.on('error', () => undefined);
    client.on('authentication', (ctx) => {
      if (keyboardInteractive) {
        if (ctx.method === 'keyboard-interactive' && ctx.username === credentials.username) {
          ctx.prompt([{ prompt: 'Password: ', echo: false }], (answers) => {
            if (answers.length === 1 && answers[0] === credentials.password) {
              ctx.accept();
            } else {
              ctx.reject(['keyboard-interactive']);
            }
          });
          return;
        }
        ctx.reject(['keyboard-interactive']);
        return;
      }
      if (ctx.method === 'password' && ctx.username === credentials.username && ctx.password === credentials.password) {
        ctx.accept();
        return;
      }
      if (ctx.method === 'publickey' && ctx.username === credentials.username) {
        const { data } = ctx.key;
        const key = authorized.find((candidate) => candidate.getPublicSSH().equals(data));
        // Без подписи клиент только спрашивает, подойдёт ли ключ
        if (key && (!ctx.signature || (ctx.blob && key.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true))) {
          ctx.accept();
          return;
        }
      }
      ctx.reject(['password', 'publickey']);
    });

    client.on('ready', () => {
      client.on('tcpip', (accept, reject, info) => {
        const socket = net.connect(info.destPort, info.destIP);
        socket.once('error', () => reject());
        socket.once('connect', () => {
          const channel = accept();
          socket.pipe(channel).pipe(socket);
          channel.on('error', () => socket.destroy());
        });
      });

      client.on('session', (acceptSession) => {
        const session = acceptSession();

        session.on('exec', (accept, reject, info) => {
          execCommands.push(info.command);
          if (execFailure === 'reject') {
            reject();
            return;
          }
          const channel = accept();
          if (execFailure) {
            // Скрипт из stdin не выполняется: как только ввод закончен, канал закрывается
            channel.on('data', () => undefined);
            channel.on('end', () => {
              if (execFailure === 'signal') {
                channel.exit('KILL');
              }
              channel.end();
            });
            return;
          }
          if (sftpOnly) {
            // Как sftp-server: первые байты ввода - длина пакета; у текста она огромная, и сервер завершается с кодом 11
            let finished = false;
            const finish = (code: number) => {
              if (!finished) {
                finished = true;
                channel.exit(code);
                channel.end();
              }
            };
            channel.on('data', () => finish(11));
            channel.on('end', () => finish(0));
            return;
          }
          const proc = spawn('sh', ['-c', info.command]);
          channel.pipe(proc.stdin);
          proc.stdin.on('error', () => undefined);
          proc.stdout.pipe(channel, { end: false });
          proc.stderr.pipe(channel.stderr, { end: false });
          proc.on('close', (code) => {
            channel.exit(code ?? 1);
            channel.end();
          });
        });

        session.on('sftp', (acceptSftp) => {
          const sftp = acceptSftp();
          const handles = new Map<number, number>();
          let nextHandle = 0;
          const toHandle = (fd: number) => {
            const id = nextHandle++;
            handles.set(id, fd);
            const buf = Buffer.alloc(4);
            buf.writeUInt32BE(id, 0);
            return buf;
          };
          const fromHandle = (handle: Buffer) => handles.get(handle.readUInt32BE(0));
          // Как sftp-server: при обрыве сессии открытые файлы закрываются (в Windows иначе не удалить файл)
          const closeAll = () => {
            handles.forEach((fd) => fs.closeSync(fd));
            handles.clear();
          };
          sftp.on('end', closeAll);
          sftp.on('close', closeAll);

          sftp.on('OPEN', (reqId, filename, flags, attrs) => {
            const mode = (attrs as { mode?: number } | undefined)?.mode;
            sftpOpens.push({ filename, flags, mode });
            if (failOpen) {
              sftp.status(reqId, STATUS_CODE.PERMISSION_DENIED, 'Permission denied');
              return;
            }
            if (!(flags & OPEN_MODE.WRITE)) {
              sftp.status(reqId, STATUS_CODE.OP_UNSUPPORTED);
              return;
            }
            try {
              const flag = flags & OPEN_MODE.EXCL ? 'wx' : 'w';
              sftp.handle(reqId, toHandle(fs.openSync(mapPath(filename), flag, mode ?? 0o666)));
            } catch {
              sftp.status(reqId, STATUS_CODE.FAILURE);
            }
          });
          sftp.on('WRITE', (reqId, handle, offset, data) => {
            const fd = fromHandle(handle);
            if (fd === undefined) {
              sftp.status(reqId, STATUS_CODE.FAILURE);
              return;
            }
            if (failWriteAfterBytes !== undefined && offset + data.length > failWriteAfterBytes) {
              sftp.status(reqId, STATUS_CODE.FAILURE, 'No space left on device');
              return;
            }
            sftpWriteSizes.push(data.length);
            fs.writeSync(fd, data, 0, data.length, offset);
            sftp.status(reqId, STATUS_CODE.OK);
          });
          sftp.on('FSETSTAT', (reqId) => sftp.status(reqId, STATUS_CODE.OK));
          sftp.on('SETSTAT', (reqId) => sftp.status(reqId, STATUS_CODE.OK));
          sftp.on('REMOVE', (reqId, filename) => {
            try {
              fs.unlinkSync(mapPath(filename));
              sftp.status(reqId, STATUS_CODE.OK);
            } catch {
              sftp.status(reqId, STATUS_CODE.NO_SUCH_FILE);
            }
          });
          sftp.on('CLOSE', (reqId, handle) => {
            const fd = fromHandle(handle);
            if (fd !== undefined) {
              fs.closeSync(fd);
              handles.delete(handle.readUInt32BE(0));
            }
            sftp.status(reqId, STATUS_CODE.OK);
          });
        });
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;

  return {
    port,
    fingerprint,
    execCommands,
    sftpOpens,
    sftpWriteSizes,
    close: () =>
      new Promise<void>((resolve) => {
        clients.forEach((client) => client.end());
        server.close(() => resolve());
      }),
  };
};
