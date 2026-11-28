import * as net from 'net';
import { Client, ClientChannel } from 'ssh2';
import { Server, Socket } from 'net';
import { connectClient, PreparedConnection } from './connection';

type TunnelConfig = {
  // Gate server connection settings
  prepared: PreparedConnection;
  // Where to connect to reach the gate server (may be a previous tunnel)
  host: string;
  port: number;
  // Where the gate server should forward connections to
  dstHost: string;
  dstPort: number;
  localHost?: string;
  localPort?: number;
};

const SRC_HOST = '127.0.0.1';
const SRC_PORT = 0;

/**
 * Локальный TCP-сервер: каждое входящее соединение пробрасывается через SSH-сервер-шлюз
 * на dstHost:dstPort. Ошибки шлюза приходят в событие `error` сервера.
 */
function createServer(config: TunnelConfig): Server {
  const connections: (Client | Socket)[] = [];
  let connectionCount = 0;

  const server = net.createServer((netConnection: Socket) => {
    connectionCount++;
    netConnection.on('error', (error) => {
      server.emit('error', error);
    });
    netConnection.on('close', () => {
      connectionCount--;
      if (connectionCount === 0) {
        setTimeout(() => {
          if (connectionCount === 0) {
            server.close();
          }
        }, 2);
      }
    });

    const sshConnection = new Client();
    netConnection.on('close', () => sshConnection.end());
    sshConnection.on('error', (error) => {
      // Без шлюза соединению дальше некуда идти: закрываем, чтобы следующий участник цепочки не ждал таймаута
      netConnection.destroy();
      server.emit('error', error);
    });
    sshConnection.on('ready', () => {
      sshConnection.forwardOut(SRC_HOST, SRC_PORT, config.dstHost, config.dstPort, (err, sshStream: ClientChannel) => {
        if (err) {
          netConnection.destroy();
          server.emit('error', err);
          return;
        }
        sshStream.on('error', () => {
          server.close();
        });
        netConnection.pipe(sshStream).pipe(netConnection);
      });
    });

    connections.push(sshConnection, netConnection);
    connectClient(sshConnection, config.prepared, { host: config.host, port: config.port });
  });

  server.on('close', () => {
    connections.forEach((connection) => {
      connection.end();
    });
  });

  return server;
}

/**
 * Поднять туннель. Обработчик onError обязателен: без него ошибка шлюза уронит процесс.
 */
function createTunnel(config: TunnelConfig, onError: (error: Error) => void): Promise<Server> {
  return new Promise((resolve, reject) => {
    const env = process.env;
    const prepared: PreparedConnection = {
      ...config.prepared,
      connectConfig: {
        ...config.prepared.connectConfig,
        // Как и раньше: без username для шлюза берём имя локального пользователя
        username: config.prepared.connectConfig.username || env.TUNNELSSH_USER || env.USER || env.USERNAME || 'root',
      },
    };
    const server = createServer({ ...config, prepared });
    server.on('error', onError);
    server.once('listening', () => resolve(server));
    server.once('error', reject);
    server.listen(config.localPort ?? 0, config.localHost ?? '127.0.0.1');
  });
}

export default createTunnel;
