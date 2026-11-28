import { ConnectionDefaults, DeliveryOptions, ServerOptions, TaskOptions, UploadTuningOptions } from './types';
import {
  connectClient,
  explainConnectionError,
  forwardOut,
  prepareConnection,
  PreparedConnection,
  withGateUsername,
} from './connection';
import { Client } from 'ssh2';
import { Duplex } from 'stream';
import os from 'os';
import path from 'path';
import fs from 'fs';
import * as tar from 'tar';
import { makeRandomFileName, shellQuote } from './utils/string';
import { ChildProcess, spawn } from 'child_process';
import { UMASK_REGEX } from './validation';

// Исторический дефолт: файлы доступны на запись всем, на это полагаются развёртывания с несколькими пользователями.
// Ужесточить можно через umask в корне конфига, у сервера или dst.umask задачи (например, '022')
export const DEFAULT_UMASK = '0000';

/**
 * umask распаковки: задача важнее сервера, сервер важнее глобальной настройки
 */
export const resolveUmask = (task: TaskOptions, server: ServerOptions, options: DeliveryOptions) =>
  task.dst.umask ?? server.umask ?? options.umask ?? DEFAULT_UMASK;
const REMOTE_TMP_DIR = '/tmp';
// Архив в общем временном каталоге сервера доступен только владельцу
const ARCHIVE_FILE_MODE = 0o600;

/**
 * Завершить локальную команду вместе с запущенными из неё процессами.
 * В Windows cmd.exe не передаёт завершение дочерним процессам (например, node из npm run build), поэтому
 * завершаем всё дерево. В остальных ОС сигнал получает shell, а Ctrl+C и так приходит всей группе процессов.
 */
const killProcessTree = (proc: ChildProcess) => {
  if (process.platform === 'win32' && proc.pid !== undefined) {
    const taskkill = spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    taskkill.once('error', () => proc.kill());
    return;
  }
  proc.kill();
};

const wait = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

const resolveHighWaterMark = (value: number | undefined): number | undefined => {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return undefined;
  }

  const intValue = Math.floor(value);
  if (intValue <= 0) {
    return undefined;
  }

  return intValue;
};

/**
 * Путь на сервере как аргумент shell. `~` и `~/...` раскрываются в домашний каталог, как при вводе пути в shell,
 * остальное экранируется целиком
 */
export const quoteRemotePath = (remotePath: string) => {
  if (remotePath === '~') {
    return '"$HOME"';
  }
  if (remotePath.startsWith('~/')) {
    const rest = remotePath.slice(2);
    return rest ? `"$HOME"/${shellQuote(rest)}` : '"$HOME"';
  }
  return shellQuote(remotePath);
};

/**
 * Скрипт распаковки архива на сервере. Выполняется через `sh -c`, поэтому не зависит от login shell пользователя.
 * Временные файлы удаляются при любом исходе (в том числе при обрыве соединения), код выхода - первой упавшей команды.
 */
export const buildUnpackCommand = ({
  archivePath,
  dstPath,
  umask = DEFAULT_UMASK,
}: {
  archivePath: string;
  dstPath: string;
  umask?: string;
}) => {
  // Значение попадает в скрипт без экранирования: проверяем и при вызове из библиотеки, минуя валидацию конфига
  if (!UMASK_REGEX.test(umask)) {
    throw new Error(`Invalid umask "${umask}": must be an octal string, e.g. '0000' or '022'`);
  }
  const q = shellQuote;
  const dst = quoteRemotePath(dstPath);
  // Закрытый каталог в общем /tmp: при umask 0000 распакованные файлы доступны на запись всем,
  // и без него другой пользователь сервера мог бы подложить файл, который скопируется в dst.path
  const workDir = `${archivePath}_extr`;
  const extractDir = `${workDir}/files`;
  const script = [
    `trap ${q(`rm -rf ${q(archivePath)} ${q(workDir)}`)} EXIT`,
    // По сигналу (обрыв соединения, kill) shell завершается через exit, чтобы сработала очистка
    `trap 'exit 129' HUP`,
    `trap 'exit 130' INT`,
    `trap 'exit 141' PIPE`,
    `trap 'exit 143' TERM`,
    // Права 700 через umask, а не `mkdir -m`: тот делает отдельный chmod, который не везде доступен.
    // Без -p: каталог не должен существовать заранее (общий /tmp)
    `umask 077`,
    `mkdir -- ${q(workDir)}`,
    `umask ${umask}`,
    `mkdir -p -- ${dst}`,
    `mkdir -- ${q(extractDir)}`,
    `tar zxf ${q(archivePath)} -C ${q(extractDir)}`,
    `cp -r -- ${q(`${extractDir}/.`)} ${dst}`,
    `printf '%s\\n' ${dst}`,
    `ls -alh -- ${dst}`,
  ].join(' && ');
  return `sh -c ${q(script)}`;
};

/**
 * Цепочка серверов от первого шлюза до целевого
 */
export const resolveServersChain = (target: ServerOptions, servers: Record<string, ServerOptions>) => {
  const chain: ServerOptions[] = [];
  const visited = new Set<string>();
  let server: ServerOptions = target;
  for (;;) {
    if (visited.has(server.name)) {
      throw new Error(
        `via chain of server "${target.name}" has a loop: ${[...chain.map((s) => s.name), server.name].join(' -> ')}`,
      );
    }
    visited.add(server.name);
    chain.push(server);
    if (!server.via) {
      break;
    }
    const viaServer = servers[server.via];
    if (!viaServer) {
      throw new Error(`via server "${server.via}" for server "${server.name}" not found`);
    }
    server = viaServer;
  }
  return chain.reverse();
};

// disconnect закрывает все подключения цепочки, в том числе ещё ждущее SOCKS-прокси (client.end() на нём ничего не делает)
type ActiveConnection = { disconnect: () => void };

export class Delivery {
  private options!: DeliveryOptions;
  private activeUploadArchivePath: string | null = null;
  private activeConnection: ActiveConnection | null = null;
  private activeChildProcess: ChildProcess | null = null;
  private aborted = false;
  private running = false;

  constructor(options: DeliveryOptions) {
    Object.keys(options.servers).forEach((key) => {
      options.servers[key].name = key;
      options.servers[key].port ||= 22;
    });
    Object.keys(options.tasks).forEach((key) => {
      options.tasks[key].name = key;
    });
    this.options = options;
  }

  private throwIfAborted() {
    if (this.aborted) {
      throw new Error('Delivery aborted');
    }
  }

  private closeSshConnection() {
    const connection = this.activeConnection;
    if (!connection) {
      return;
    }
    this.activeConnection = null;
    connection.disconnect();
  }

  private async removeArchiveFileIfExists(archivePath: string) {
    const maxAttempts = 25;
    const retryableErrorCodes = new Set(['EPERM', 'EBUSY', 'EACCES']);

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (!fs.existsSync(archivePath)) {
        return;
      }
      try {
        fs.unlinkSync(archivePath);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          return;
        }
        if (!code || !retryableErrorCodes.has(code) || attempt === maxAttempts) {
          throw error;
        }
        await wait(100);
      }
    }
  }

  private async cleanupUploadArchive() {
    const pathToCleanup = this.activeUploadArchivePath;
    if (!pathToCleanup) {
      return;
    }

    await this.removeArchiveFileIfExists(pathToCleanup);
    if (this.activeUploadArchivePath === pathToCleanup) {
      this.activeUploadArchivePath = null;
    }
  }

  /**
   * Прервать выполнение: остановить локальную команду, закрыть подключение, удалить временный архив
   */
  async abort() {
    this.aborted = true;
    if (this.activeChildProcess) {
      killProcessTree(this.activeChildProcess);
    }
    this.closeSshConnection();
    await this.cleanupUploadArchive();
  }

  /**
   * Выполнить команду по доставке файлов
   * @param taskName
   */
  async run(taskName: string) {
    // Временный архив и подключение хранятся в экземпляре: два запуска одновременно мешали бы друг другу
    if (this.running) {
      throw new Error('Delivery is already running: wait for it to finish or create another Delivery instance');
    }
    this.running = true;
    try {
      await this.runTask(taskName);
    } catch (error) {
      // Закрытое при прерывании соединение даёт свои ошибки (например, сбой распаковки), но причина - abort()
      if (this.aborted) {
        throw new Error('Delivery aborted');
      }
      throw error;
    } finally {
      this.running = false;
    }
  }

  private async runTask(taskName: string) {
    this.aborted = false;

    const taskOptions = this.options.tasks[taskName];
    if (!taskOptions) {
      const tasks = Object.keys(this.options.tasks);
      throw new Error(`Unknown task "${taskName}". Available tasks: ${tasks.length ? tasks.join(', ') : 'none'}`);
    }

    const dstServerOptions = this.options.servers[taskOptions.dst.server];
    if (!dstServerOptions) {
      throw new Error(`Unknown dst server "${taskOptions.dst.server}" in task "${taskName}"`);
    }
    // Ошибки цепочки видны сразу, до запуска команд before
    resolveServersChain(dstServerOptions, this.options.servers);
    if (!dstServerOptions.username && !(dstServerOptions as { user?: string }).user) {
      throw new Error(
        `Server "${dstServerOptions.name}" has no username: set servers.${dstServerOptions.name}.username`,
      );
    }

    if (taskOptions.before?.run) {
      await this.runShellCommands(taskOptions.before.run);
    }
    this.throwIfAborted();

    try {
      // Архив собирается до подключения: ошибки в src.path видны без обращения к серверу,
      // и соединение не простаивает (и не рвётся по таймауту неактивности) во время упаковки
      const uploadingArchivePath = await this.prepareUploadArchive(taskOptions);
      this.throwIfAborted();
      const dstSshConnection = await this.createSshConnection(dstServerOptions);
      this.throwIfAborted();
      // Имя на сервере независимо от локального: при доставке на localhost это иначе был бы один и тот же файл
      const remoteArchivePath = path.posix.join(REMOTE_TMP_DIR, `${makeRandomFileName()}.tgz`);
      await this.uploadFile({
        sshConnection: dstSshConnection,
        srcPath: uploadingArchivePath,
        dstPath: remoteArchivePath,
        uploadTuning: this.options.uploadTuning,
      });
      this.throwIfAborted();
      await this.unpackArchiveOnRemoteServer({
        sshConnection: dstSshConnection,
        archivePath: remoteArchivePath,
        dstPath: taskOptions.dst.path,
        umask: resolveUmask(taskOptions, dstServerOptions, this.options),
      });
    } finally {
      await this.cleanupUploadArchive();
      this.closeSshConnection();
    }

    this.throwIfAborted();
    if (taskOptions.after?.run) {
      await this.runShellCommands(taskOptions.after.run);
    }
  }

  /**
   * Выполнить локальные команды по очереди в системном shell (cmd.exe в Windows, /bin/sh в остальных ОС)
   */
  async runShellCommands(commands: string | string[]) {
    const commandsList = typeof commands === 'string' ? [commands] : commands;
    const line1 = '================================';
    const line2 = '--------------------------------';
    for (const command of commandsList) {
      this.throwIfAborted();
      console.info(`${line1}\n• Run: ${command}\n${line2}`);
      await new Promise<void>((resolve, reject) => {
        const proc = spawn(command, { shell: true, stdio: 'inherit' });
        this.activeChildProcess = proc;

        proc.once('error', (error) => {
          reject(new Error(`Failed to run command "${command}": ${error.message}`));
        });
        proc.once('exit', (code, signal) => {
          if (code === 0) {
            resolve();
          } else if (this.aborted) {
            reject(new Error('Delivery aborted'));
          } else {
            const reason = code !== null ? `exit code ${code}` : `signal ${String(signal)}`;
            reject(new Error(`Command "${command}" failed with ${reason}`));
          }
        });
      }).finally(() => {
        this.activeChildProcess = null;
      });
      console.info(`${line1}\n\n`);
    }
  }

  /**
   * Подключиться к целевому серверу. При `via` подключения идут по цепочке: каждый шлюз открывает
   * TCP-соединение до следующего сервера, и клиент следующего сервера работает поверх него.
   * @param serverOptions
   */
  async createSshConnection(serverOptions: ServerOptions): Promise<Client> {
    const serversChain = resolveServersChain(serverOptions, this.options.servers);

    const defaults: ConnectionDefaults = {
      agent: this.options.agent,
      allowPlainPassword: this.options.allowPlainPassword,
      hostKeyCheck: this.options.hostKeyCheck,
    };
    const warnings: string[] = [];
    const flushWarnings = () => {
      warnings.splice(0).forEach((warning) => console.warn(`\x1b[33m  ⚠ ${warning}\x1b[0m`));
    };
    const lastIndex = serversChain.length - 1;
    // Имя пользователя шлюза подставляется до подготовки, чтобы сообщения об ошибках называли настоящее имя
    const preparedChain = serversChain.map((server, i) =>
      prepareConnection(i < lastIndex ? withGateUsername(server) : server, defaults, (warning) =>
        warnings.push(warning),
      ),
    );
    flushWarnings();

    process.stdout.write('• Prepare SSH connection... ');

    const disconnects: (() => void)[] = [];
    // Отклоняет ожидание текущего шага. Без этого abort() во время подключения через SOCKS-прокси подвесил бы
    // доставку: отменённый клиент ssh2 не выдаёт ни ready, ни error, ни close
    let rejectPending: ((error: Error) => void) | null = null;
    const step = <T>(start: (resolve: (value: T) => void, reject: (error: Error) => void) => void) =>
      new Promise<T>((resolve, reject) => {
        rejectPending = reject;
        start(resolve, reject);
      }).finally(() => {
        rejectPending = null;
      });
    // Сначала целевой сервер, затем шлюзы в обратном порядке
    const connection: ActiveConnection = {
      disconnect: () => {
        rejectPending?.(new Error('Connection cancelled'));
        disconnects
          .splice(0)
          .reverse()
          .forEach((disconnect) => disconnect());
      },
    };
    // Регистрируем сразу, чтобы abort() мог закрыть и недостроенную цепочку
    this.activeConnection = connection;

    // Сервер, на шаге которого ждём результата
    let current = 0;
    // Первая ошибка шлюза, пришедшая после его подключения, - настоящая причина сбоя следующих серверов
    let upstreamFailure: { error: Error; prepared: PreparedConnection } | null = null;
    let client: Client | null = null;

    try {
      let sock: Duplex | undefined;
      for (let i = 0; i <= lastIndex; i++) {
        current = i;
        const hopClient = new Client();
        // Постоянный обработчик: ssh2 может выдать несколько ошибок подряд (агент, затем аутентификация),
        // а также ошибки после подключения, которые не должны ронять процесс
        hopClient.on('error', (error) => {
          if (i < current) {
            upstreamFailure ||= { error, prepared: preparedChain[i] };
          }
        });
        await step<void>((resolve, reject) => {
          hopClient.once('ready', () => resolve()).on('error', reject);
          // Соединение может закрыться без ошибки (например, оборвался канал шлюза после обмена заголовками)
          hopClient.once('close', () => reject(new Error('Connection closed before authentication completed')));
          const disconnect = connectClient(
            hopClient,
            preparedChain[i],
            { host: serversChain[i].host as string, port: serversChain[i].port as number },
            sock,
          );
          disconnects.push(disconnect);
        });
        // abort() мог прийти, пока подключение шло через SOCKS-прокси
        this.throwIfAborted();

        if (i < lastIndex) {
          const next = serversChain[i + 1];
          sock = await step<Duplex>((resolve, reject) => {
            forwardOut(hopClient, next.host as string, next.port as number).then(resolve, reject);
          });
          this.throwIfAborted();
        } else {
          client = hopClient;
        }
      }
    } catch (error) {
      process.stdout.write('FAIL\n');
      flushWarnings();
      if (this.activeConnection === connection) {
        this.activeConnection = null;
      }
      connection.disconnect();
      if (this.aborted) {
        throw new Error('Delivery aborted');
      }
      // Ошибку ключа хоста или аутентификации сервер вызывает сам: шлюз до этих этапов уже отработал,
      // а его ошибки после - следствие закрытия соединения сервером
      const ownError = error as Error & { level?: string };
      const ownPrepared = preparedChain[current];
      const isOwnFailure =
        ownPrepared.getHostKeyError() !== undefined ||
        ownError.level === 'client-authentication' ||
        ownError.level === 'agent';
      const failure = (!isOwnFailure && (upstreamFailure as { error: Error; prepared: PreparedConnection } | null)) || {
        error: ownError,
        prepared: ownPrepared,
      };
      throw await explainConnectionError(failure.error, failure.prepared);
    }

    process.stdout.write('DONE\n');
    flushWarnings();

    return client as Client;
  }

  /**
   * Подготовить архив для загрузки во временном каталоге ОС
   * @param taskOptions
   */
  async prepareUploadArchive(taskOptions: TaskOptions): Promise<string> {
    process.stdout.write('• Prepare archive... ');

    const srcPath = path.resolve(taskOptions.src.path);
    let srcStat: fs.Stats;
    try {
      srcStat = fs.statSync(srcPath);
    } catch (error) {
      throw new Error(`Source path ${srcPath} is not accessible: ${(error as Error).message}`);
    }

    const [cwd, entries] = srcStat.isDirectory()
      ? [srcPath, fs.readdirSync(srcPath)]
      : [path.dirname(srcPath), [path.basename(srcPath)]];
    if (!entries.length) {
      throw new Error(`Source directory ${srcPath} is empty, nothing to upload`);
    }

    const archivePath = path.join(os.tmpdir(), `${makeRandomFileName()}.tgz`);
    // Регистрируем до создания: при ошибке или прерывании недописанный архив тоже удалится
    this.activeUploadArchivePath = archivePath;

    await tar.c(
      {
        gzip: true,
        file: archivePath,
        // Архив может содержать секреты сборки: в общем временном каталоге он доступен только владельцу
        mode: 0o600,
        cwd,
        portable: true,
        filter: (entryPath) => path.resolve(cwd, entryPath) !== archivePath,
      },
      // Префикс ./ обязателен: имя, начинающееся с @ (например, каталог @scope), node-tar принял бы
      // за архив, содержимое которого нужно вклеить
      entries.map((entry) => `./${entry}`),
    );

    process.stdout.write('DONE\n');

    return archivePath;
  }

  /**
   * Загрузить файл по SFTP
   * @param sshConnection
   * @param srcPath
   * @param dstPath
   */
  async uploadFile({
    sshConnection,
    srcPath,
    dstPath,
    uploadTuning,
  }: {
    sshConnection: Client;
    srcPath: string;
    dstPath: string;
    uploadTuning?: UploadTuningOptions;
  }) {
    const totalBytes = fs.statSync(srcPath).size;
    const hasKnownSize = totalBytes > 0;
    let lastRenderedPercent = -1;

    const renderProgress = (uploadedBytes: number) => {
      if (!hasKnownSize) {
        process.stdout.write('\r• Upload archive:');
        return;
      }

      const percent = Math.min(100, Math.floor((uploadedBytes / totalBytes) * 100));
      if (percent === lastRenderedPercent) {
        return;
      }
      lastRenderedPercent = percent;
      process.stdout.write(`\r• Upload archive: ${percent}%`);
    };

    renderProgress(0);
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const sftpOpenTimeout = setTimeout(() => {
        done(new Error('SFTP session open timeout'));
      }, 15000);

      const onSshClose = () => {
        done(new Error('SSH connection closed during archive upload'));
      };
      const onSshEnd = () => {
        done(new Error('SSH connection ended during archive upload'));
      };
      const onSshError = (sshError: Error) => {
        done(sshError);
      };

      const cleanup = () => {
        clearTimeout(sftpOpenTimeout);
        sshConnection.removeListener('close', onSshClose);
        sshConnection.removeListener('end', onSshEnd);
        sshConnection.removeListener('error', onSshError);
      };

      const done = (error?: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        if (error) {
          reject(error);
        } else {
          resolve();
        }
      };

      sshConnection.on('close', onSshClose);
      sshConnection.on('end', onSshEnd);
      sshConnection.on('error', onSshError);

      sshConnection.sftp((err, sftp) => {
        if (err) {
          return done(new Error(`Could not start an SFTP session on the server: ${err.message}`));
        }
        clearTimeout(sftpOpenTimeout);
        if (settled) {
          // Таймаут уже сработал: сессия больше не нужна
          sftp.end();
          return;
        }
        sftp.on('error', (sftpError: Error) => {
          done(sftpError);
        });

        const readHighWaterMark = resolveHighWaterMark(uploadTuning?.readHighWaterMarkBytes);
        const writeHighWaterMark = resolveHighWaterMark(uploadTuning?.writeHighWaterMarkBytes);
        const preferredChunkSize = writeHighWaterMark || readHighWaterMark;
        const fastPutOptions: {
          chunkSize?: number;
          mode: number;
          step: (transferred: number, chunk: number, total: number) => void;
        } = {
          // На случай сервера, который не применил права при создании файла
          mode: ARCHIVE_FILE_MODE,
          step: (transferred: number) => {
            renderProgress(transferred);
          },
        };
        if (preferredChunkSize) {
          fastPutOptions.chunkSize = preferredChunkSize;
        }

        const fail = (error: Error) => {
          // Недогруженный архив не должен занимать /tmp (частая причина ошибки - нет места на диске)
          sftp.unlink(dstPath, () => {
            sftp.end();
            done(new Error(`Uploading the archive to ${dstPath} failed: ${error.message}`));
          });
        };

        // Архив лежит в общем /tmp сервера. fastPut создаёт файл с правами по умолчанию (обычно 0644) и меняет их
        // только после открытия: другой пользователь успел бы открыть файл на чтение и прочитать архив, пока он
        // пишется. Поэтому файл создаётся заранее сразу с правами 0600, а флаг x гарантирует, что это новый файл,
        // а не подложенный кем-то заранее (или ссылка на чужой файл)
        sftp.open(dstPath, 'wx', { mode: ARCHIVE_FILE_MODE }, (openError, handle) => {
          if (openError) {
            sftp.end();
            done(new Error(`Could not create the archive ${dstPath} on the server: ${openError.message}`));
            return;
          }
          sftp.close(handle, (closeError) => {
            if (closeError) {
              fail(closeError);
              return;
            }
            sftp.fastPut(srcPath, dstPath, fastPutOptions, (fastPutError?: Error | null) => {
              if (fastPutError) {
                fail(fastPutError);
                return;
              }
              sftp.end();
              done();
            });
          });
        });
      });
    });
    renderProgress(totalBytes);
    process.stdout.write(' DONE\n');
  }

  /**
   * Распаковать загруженный архив в каталог назначения на сервере
   */
  unpackArchiveOnRemoteServer({
    sshConnection,
    archivePath,
    dstPath,
    umask,
  }: {
    sshConnection: Client;
    archivePath: string;
    dstPath: string;
    umask?: string;
  }) {
    process.stdout.write('• Unpack archive on server: \n');
    return new Promise<void>((resolve, reject) => {
      sshConnection.exec(buildUnpackCommand({ archivePath, dstPath, umask }), (err, stream) => {
        if (err) {
          return reject(
            new Error(`Unpacking the archive on the server failed: could not run a command (${err.message})`),
          );
        }
        let exitCode: number | null | undefined;
        let exitSignal: string | undefined;
        let hasOutput = false;
        stream
          .on('exit', (code: number | null, signal?: string) => {
            exitCode = code;
            exitSignal = signal;
          })
          .on('error', reject)
          .on('close', () => {
            // Скрипт всегда печатает листинг dst.path. Успех без вывода значит, что сервер выполнил что-то другое:
            // так ведёт себя учётная запись, ограниченная SFTP (ForceCommand internal-sftp)
            if (exitCode === 0 && hasOutput) {
              resolve();
              return;
            }
            const reason =
              exitCode === 0
                ? 'the server did not run the unpack command; the account may be restricted to SFTP only'
                : exitCode === undefined
                ? 'the server did not report the exit status'
                : exitCode === null
                ? `killed by ${String(exitSignal)}`
                : `exit code ${exitCode}`;
            reject(new Error(`Unpacking the archive on the server failed (${reason})`));
          })
          .on('data', (data: Buffer) => {
            hasOutput = true;
            process.stdout.write(data);
          })
          .stderr.on('data', (data: Buffer) => {
            process.stderr.write(data);
          });
        // Скрипт не читает stdin. Закрываем его, чтобы команда, которая всё же его ждёт (например, internal-sftp
        // вместо shell), завершилась, а не подвесила доставку
        stream.end();
      });
    });
  }
}
