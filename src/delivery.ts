import { ConnectionDefaults, DeliveryOptions, ServerOptions, TaskOptions, UploadTuningOptions } from './types';
import { connectClient, explainConnectionError, prepareConnection, PreparedConnection } from './connection';
import createTunnel, { Tunnel } from './tunnel';
import { Client } from 'ssh2';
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

// disconnect закрывает и подключение, которое ещё ждёт SOCKS-прокси (client.end() на нём ничего не делает)
type ActiveConnection = { disconnect: () => void; tunnels: Tunnel[] };

export class Delivery {
  private options!: DeliveryOptions;
  private activeUploadArchivePath: string | null = null;
  private activeConnection: ActiveConnection | null = null;
  private activeChildProcess: ChildProcess | null = null;
  private aborted = false;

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
    connection.tunnels.forEach((tunnel) => tunnel.close());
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
    this.activeChildProcess?.kill();
    this.closeSshConnection();
    await this.cleanupUploadArchive();
  }

  /**
   * Выполнить команду по доставке файлов
   * @param taskName
   */
  async run(taskName: string) {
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
   * Приготовить подключение к целевому серверу (при необходимости построить цепочку туннелей)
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
    const preparedChain = serversChain.map((server) =>
      prepareConnection(server, defaults, (warning) => warnings.push(warning)),
    );
    flushWarnings();

    process.stdout.write('• Prepare SSH connection... ');

    const dstConnectionTarget = {
      host: serverOptions.host as string,
      port: serverOptions.port as number,
    };

    // Первая ошибка в цепочке туннелей - настоящая причина, остальные её следствия
    let tunnelFailure: { error: Error; prepared: PreparedConnection } | null = null;
    const sshConnection = new Client();
    let cancelConnect = () => {
      sshConnection.end();
    };
    const connection: ActiveConnection = { disconnect: () => cancelConnect(), tunnels: [] };
    // Регистрируем сразу, чтобы abort() мог закрыть и недостроенную цепочку
    this.activeConnection = connection;
    const dstPrepared = preparedChain[preparedChain.length - 1];

    try {
      // Если в цепочке несколько серверов - то нужно создавать туннели
      for (let i = 0; i <= serversChain.length - 2; i++) {
        const gateServer = serversChain[i];
        const targetServer = serversChain[i + 1];
        const prevTunnelAddress = i > 0 ? connection.tunnels[i - 1].address : null;

        const tunnel = await createTunnel(
          {
            prepared: preparedChain[i],
            host: prevTunnelAddress?.address || (gateServer.host as string),
            port: prevTunnelAddress?.port || (gateServer.port as number),
            dstHost: targetServer.host as string,
            dstPort: targetServer.port as number,
          },
          (error) => {
            tunnelFailure ||= { error, prepared: preparedChain[i] };
          },
        );
        connection.tunnels.push(tunnel);
        this.throwIfAborted();
      }

      if (connection.tunnels.length) {
        const lastTunnelAddress = connection.tunnels[connection.tunnels.length - 1].address;
        dstConnectionTarget.host = lastTunnelAddress.address;
        dstConnectionTarget.port = lastTunnelAddress.port;
      }

      await new Promise<void>((resolve, reject) => {
        // Постоянный обработчик: ssh2 может выдать несколько ошибок подряд (агент, затем аутентификация),
        // а также ошибки после подключения, которые не должны ронять процесс
        sshConnection.once('ready', () => resolve()).on('error', reject);
        // Соединение может закрыться без ошибки (например, оборвался туннель после обмена заголовками)
        sshConnection.once('close', () => reject(new Error('Connection closed before authentication completed')));
        cancelConnect = connectClient(sshConnection, dstPrepared, dstConnectionTarget);
      });
      // abort() мог прийти, пока подключение шло через SOCKS-прокси
      this.throwIfAborted();
    } catch (error) {
      process.stdout.write('FAIL\n');
      flushWarnings();
      if (this.activeConnection === connection) {
        this.activeConnection = null;
      }
      cancelConnect();
      connection.tunnels.forEach((tunnel) => tunnel.close());
      if (this.aborted) {
        throw new Error('Delivery aborted');
      }
      // Ошибку ключа хоста или аутентификации целевого сервера туннель не вызывает: до этих этапов он уже отработал,
      // а его ошибки после - следствие закрытия соединения целевым сервером
      const dstError = error as Error & { level?: string };
      const isDstOwnFailure =
        dstPrepared.getHostKeyError() !== undefined ||
        dstError.level === 'client-authentication' ||
        dstError.level === 'agent';
      const failure = (!isDstOwnFailure &&
        (tunnelFailure as { error: Error; prepared: PreparedConnection } | null)) || {
        error: dstError,
        prepared: dstPrepared,
      };
      throw await explainConnectionError(failure.error, failure.prepared);
    }

    process.stdout.write('DONE\n');
    flushWarnings();

    return sshConnection;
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
      entries,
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
          return done(err);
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
          // Архив лежит в общем /tmp сервера: читать и менять его может только владелец
          mode: 0o600,
          step: (transferred: number) => {
            renderProgress(transferred);
          },
        };
        if (preferredChunkSize) {
          fastPutOptions.chunkSize = preferredChunkSize;
        }

        sftp.fastPut(srcPath, dstPath, fastPutOptions, (fastPutError?: Error | null) => {
          if (!fastPutError) {
            sftp.end();
            done();
            return;
          }
          // Недогруженный архив не должен занимать /tmp (частая причина ошибки - нет места на диске)
          sftp.unlink(dstPath, () => {
            sftp.end();
            done(fastPutError);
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
          return reject(err);
        }
        let exitCode: number | null | undefined;
        let exitSignal: string | undefined;
        stream
          .on('exit', (code: number | null, signal?: string) => {
            exitCode = code;
            exitSignal = signal;
          })
          .on('error', reject)
          .on('close', () => {
            if (exitCode === 0) {
              resolve();
              return;
            }
            const reason =
              exitCode === undefined
                ? 'the server did not report the exit status'
                : exitCode === null
                ? `killed by ${String(exitSignal)}`
                : `exit code ${exitCode}`;
            reject(new Error(`Unpacking the archive on the server failed (${reason})`));
          })
          .on('data', (data: Buffer) => {
            process.stdout.write(data);
          })
          .stderr.on('data', (data: Buffer) => {
            process.stderr.write(data);
          });
      });
    });
  }
}
