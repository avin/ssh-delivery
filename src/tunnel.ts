import * as net from 'net';
import { Client, ClientChannel } from 'ssh2';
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

export type Tunnel = {
  // Local address to connect to instead of dstHost:dstPort
  address: net.AddressInfo;
  // Stop listening and drop all forwarded connections
  close: () => void;
};

const SRC_HOST = '127.0.0.1';
const SRC_PORT = 0;

/**
 * Поднять туннель: локальный TCP-сервер, каждое входящее соединение которого пробрасывается
 * через SSH-сервер-шлюз на dstHost:dstPort. Сервер закрывается сам, когда последнее соединение завершено.
 * Обработчик onError обязателен: без него ошибка шлюза уронит процесс.
 */
function createTunnel(config: TunnelConfig, onError: (error: Error) => void): Promise<Tunnel> {
  const env = process.env;
  const prepared: PreparedConnection = {
    ...config.prepared,
    connectConfig: {
      ...config.prepared.connectConfig,
      // Без username для шлюза берём имя локального пользователя
      username: config.prepared.connectConfig.username || env.TUNNELSSH_USER || env.USER || env.USERNAME || 'root',
    },
  };

  const sockets = new Set<net.Socket>();
  const clients = new Set<Client>();

  const server = net.createServer((netConnection: net.Socket) => {
    sockets.add(netConnection);
    const sshConnection = new Client();
    clients.add(sshConnection);

    netConnection.on('error', (error) => {
      server.emit('error', error);
    });
    netConnection.on('close', () => {
      sockets.delete(netConnection);
      clients.delete(sshConnection);
      sshConnection.end();
      if (sockets.size === 0) {
        setTimeout(() => {
          if (sockets.size === 0) {
            server.close();
          }
        }, 2);
      }
    });

    sshConnection.on('error', (error) => {
      // Без шлюза соединению дальше некуда идти: закрываем, чтобы следующий участник цепочки не ждал таймаута
      netConnection.destroy();
      server.emit('error', error);
    });
    // Шлюз мог закрыть соединение и без ошибки
    sshConnection.on('close', () => {
      netConnection.destroy();
    });
    sshConnection.on('ready', () => {
      sshConnection.forwardOut(SRC_HOST, SRC_PORT, config.dstHost, config.dstPort, (err, sshStream: ClientChannel) => {
        if (err) {
          netConnection.destroy();
          server.emit('error', err);
          return;
        }
        sshStream.on('error', () => {
          netConnection.destroy();
        });
        sshStream.on('close', () => {
          netConnection.destroy();
        });
        netConnection.pipe(sshStream).pipe(netConnection);
      });
    });

    connectClient(sshConnection, prepared, { host: config.host, port: config.port });
  });

  const close = () => {
    server.close();
    sockets.forEach((socket) => socket.destroy());
    clients.forEach((client) => client.end());
    sockets.clear();
    clients.clear();
  };

  return new Promise((resolve, reject) => {
    server.on('error', onError);
    server.once('error', reject);
    server.once('listening', () => {
      server.removeListener('error', reject);
      resolve({ address: server.address() as net.AddressInfo, close });
    });
    server.listen(config.localPort ?? 0, config.localHost ?? '127.0.0.1');
  });
}

export default createTunnel;
