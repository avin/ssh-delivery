#!/usr/bin/env node

import { ConnectionDefaults, DeliveryOptions, ServerOptions, TaskOptions, UploadTuningOptions } from './types';
import { connectClient, explainConnectionError, prepareConnection, PreparedConnection } from './connection';
import createTunnel from './tunnel';
import { Server as NetServer } from 'net';
import net from 'net';
import { Client } from 'ssh2';
import path from 'path';
import fs from 'fs';
import * as tar from 'tar';
import { makeRandomFileName } from './utils/string';
import { spawn } from 'child_process';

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

export class Delivery {
  private options!: DeliveryOptions;
  private activeUploadArchivePath: string | null = null;
  private activeSshConnection: Client | null = null;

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

  private closeSshConnection(connection?: Client | null) {
    const connectionToClose = connection || this.activeSshConnection;
    if (!connectionToClose) {
      return;
    }

    connectionToClose.end();
    if (this.activeSshConnection === connectionToClose) {
      this.activeSshConnection = null;
    }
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

  private async cleanupUploadArchive(archivePath?: string) {
    const pathToCleanup = archivePath || this.activeUploadArchivePath;
    if (!pathToCleanup) {
      return;
    }

    await this.removeArchiveFileIfExists(pathToCleanup);
    if (this.activeUploadArchivePath === pathToCleanup) {
      this.activeUploadArchivePath = null;
    }
  }

  async abort() {
    this.closeSshConnection();
    await this.cleanupUploadArchive();
  }

  /**
   * Выполнить команду по доставке файлов
   * @param taskName
   */
  async run(taskName: string) {
    const taskOptions = this.options.tasks[taskName];
    if (!taskOptions) {
      throw new Error('unknown task');
    }

    const dstServerOptions = this.options.servers[taskOptions.dst.server];
    if (!dstServerOptions) {
      throw new Error('unknown dst server');
    }

    if (taskOptions.before?.run) {
      await this.runShellCommands(taskOptions.before.run);
    }

    const dstSshConnection = await this.createSshConnection(dstServerOptions);
    this.activeSshConnection = dstSshConnection;
    let uploadingArchivePath = '';
    try {
      uploadingArchivePath = await this.prepareUploadArchive(taskOptions);
      this.activeUploadArchivePath = uploadingArchivePath;
      const remoteArchivePath = `/tmp/${uploadingArchivePath.split(path.sep).slice(-1)[0]}`;
      await this.uploadFile({
        sshConnection: dstSshConnection,
        srcPath: uploadingArchivePath,
        dstPath: remoteArchivePath,
        uploadTuning: this.options.uploadTuning,
      });
      await this.unpackArchiveOnRemoteServer({
        sshConnection: dstSshConnection,
        archivePath: remoteArchivePath,
        dstPath: taskOptions.dst.path,
      });
    } finally {
      await this.cleanupUploadArchive(uploadingArchivePath || undefined);
      this.closeSshConnection(dstSshConnection);
    }

    if (taskOptions.after) {
      await this.runShellCommands(taskOptions.after.run);
    }
  }

  async runShellCommands(commands: string | string[]) {
    if (typeof commands === 'string') {
      commands = [commands];
    }
    const line1 = '================================';
    const line2 = '--------------------------------';
    for (const command of commands) {
      console.info(`${line1}\n• Run: ${command}\n${line2}`);
      await new Promise<void>((resolve, reject) => {
        const [mainCommand, ...args] = command.split(' ');

        const proc = spawn(mainCommand, args);

        proc.stdout.on('data', function (data) {
          console.info('\x1b[1m', (data as Buffer).toString(), '\x1b[0m');
        });

        proc.stderr.on('data', function (data) {
          console.error('\x1b[31m', (data as Buffer).toString(), '\x1b[0m');
        });

        proc.on('exit', function (code) {
          if (code === 0) {
            resolve();
          } else {
            reject();
          }
        });
      });
      console.info(`${line1}\n\n`);
    }
  }

  /**
   * Приготовить подключение к целевому серверу (при необходимости построить цепочку туннелей)
   * @param serverOptions
   */
  async createSshConnection(serverOptions: ServerOptions): Promise<Client> {
    const serversChain: ServerOptions[] = (() => {
      const result: ServerOptions[] = [];
      const addServerToChain = (server: ServerOptions) => {
        result.push(server);
        if (server.via) {
          const viaServer = this.options.servers[server.via];
          if (!viaServer) {
            throw new Error(`via server "${server.via}" for dst server "${server.name}" not found`);
          }
          addServerToChain(viaServer);
        }
      };
      addServerToChain(serverOptions);
      return result;
    })().reverse();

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
    const tunnelsChain: NetServer[] = [];
    const closeTunnels = () => {
      tunnelsChain.forEach((tunnel) => tunnel.close());
    };

    // Если в цепочке несколько серверов - то нужно создавать тунели
    for (let i = 0; i <= serversChain.length - 2; i++) {
      const gateServer = serversChain[i];
      const targetServer = serversChain[i + 1];
      const prevTunnelAddress = i > 0 ? (tunnelsChain[i - 1].address() as net.AddressInfo) : null;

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
      tunnelsChain.push(tunnel);
    }

    if (tunnelsChain.length) {
      const lastTunnelAddress = tunnelsChain[tunnelsChain.length - 1].address() as net.AddressInfo;
      dstConnectionTarget.host = lastTunnelAddress.address;
      dstConnectionTarget.port = lastTunnelAddress.port;
    }

    const sshConnection = new Client();
    const dstPrepared = preparedChain[preparedChain.length - 1];

    try {
      await new Promise<void>((resolve, reject) => {
        // Постоянный обработчик: ssh2 может выдать несколько ошибок подряд (агент, затем аутентификация)
        sshConnection.once('ready', () => resolve()).on('error', reject);
        connectClient(sshConnection, dstPrepared, dstConnectionTarget);
      });
    } catch (error) {
      process.stdout.write('FAIL\n');
      flushWarnings();
      sshConnection.end();
      closeTunnels();
      const failure = (tunnelFailure as { error: Error; prepared: PreparedConnection } | null) || {
        error: error as Error,
        prepared: dstPrepared,
      };
      throw await explainConnectionError(failure.error, failure.prepared);
    }

    process.stdout.write('DONE\n');
    flushWarnings();

    return sshConnection;
  }

  /**
   * Подготовить архив для загрузки
   * @param taskOptions
   */
  async prepareUploadArchive(taskOptions: TaskOptions): Promise<string> {
    process.stdout.write('• Prepare archive... ');

    const archivePath = path.resolve(process.cwd(), `${makeRandomFileName()}.tgz`);
    const srcPath = path.resolve(taskOptions.src.path);

    // TODO проверить если srcPath это файл

    const result = await new Promise<string>((resolve, reject) => {
      tar.c(
        {
          gzip: true,
          file: archivePath,
          cwd: srcPath,
        },
        fs.readdirSync(srcPath),
        (err) => {
          if (err) {
            return reject(err);
          }
          return resolve(archivePath);
        },
      );
    });

    process.stdout.write('DONE\n');

    return result;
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
        sftp.on('error', (sftpError: Error) => {
          done(sftpError);
        });

        const readHighWaterMark = resolveHighWaterMark(uploadTuning?.readHighWaterMarkBytes);
        const writeHighWaterMark = resolveHighWaterMark(uploadTuning?.writeHighWaterMarkBytes);
        const preferredChunkSize = writeHighWaterMark || readHighWaterMark;
        const fastPutOptions: {
          chunkSize?: number;
          step: (transferred: number, chunk: number, total: number) => void;
        } = {
          step: (transferred: number, chunk: number, total: number) => {
            void chunk;
            void total;
            renderProgress(transferred);
          },
        };
        if (preferredChunkSize) {
          fastPutOptions.chunkSize = preferredChunkSize;
        }

        sftp.fastPut(srcPath, dstPath, fastPutOptions, (fastPutError?: Error) => {
          if (fastPutError) {
            done(fastPutError);
            return;
          }
          done();
        });
      });
    });
    renderProgress(totalBytes);
    process.stdout.write(' DONE\n');
  }

  unpackArchiveOnRemoteServer({
    sshConnection,
    archivePath,
    dstPath,
  }: {
    sshConnection: Client;
    archivePath: string;
    dstPath: string;
  }) {
    process.stdout.write('• Unpack archive on server: \n');
    return new Promise<void>((resolve, reject) => {
      sshConnection.exec(
        `mkdir -p ${dstPath} && \
umask 0000 && \
mkdir -p ${archivePath}_extr
tar zxf ${archivePath} -C ${archivePath}_extr && \
cp -r ${archivePath}_extr/. ${dstPath} && \
rm ${archivePath}* -rf &&
echo ${dstPath} && \
ls -alh ${dstPath} `,
        (err, stream) => {
          if (err) {
            return reject(err);
          }
          stream
            .on('close', () => {
              resolve();
            })
            .on('data', (data: string) => {
              process.stdout.write(data);
            })
            .stderr.on('data', (data: string) => {
              process.stderr.write(data);
            });
        },
      );
    });
  }
}
