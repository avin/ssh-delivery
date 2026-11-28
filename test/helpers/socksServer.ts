import * as net from 'net';

export type TestSocksServer = {
  port: number;
  // Сколько соединений прокси установил с целью
  connectedCount: () => number;
  close: () => Promise<void>;
};

/**
 * Минимальный SOCKS5-прокси для тестов: только CONNECT на IPv4.
 * delayMs задерживает ответ на CONNECT, чтобы успеть отменить подключение.
 * С auth прокси требует логин и пароль (RFC 1929), без него работает без аутентификации.
 */
export const startSocksServer = async ({
  delayMs = 0,
  auth,
}: { delayMs?: number; auth?: { username: string; password: string } } = {}): Promise<TestSocksServer> => {
  const sockets = new Set<net.Socket>();
  let connected = 0;

  const server = net.createServer((client) => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    client.on('error', () => undefined);

    const handleConnect = () => {
      client.once('data', (request) => {
        // VER CMD RSV ATYP(1 = IPv4) ADDR(4) PORT(2)
        if (request[1] !== 1 || request[3] !== 1) {
          client.destroy();
          return;
        }
        const host = Array.from(request.subarray(4, 8)).join('.');
        const port = request.readUInt16BE(8);
        setTimeout(() => {
          if (client.destroyed) {
            return;
          }
          const upstream = net.connect(port, host, () => {
            connected++;
            client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
            client.pipe(upstream).pipe(client);
          });
          sockets.add(upstream);
          upstream.on('close', () => {
            sockets.delete(upstream);
            client.destroy();
          });
          upstream.on('error', () => client.destroy());
          client.on('close', () => upstream.destroy());
        }, delayMs);
      });
    };

    client.once('data', (greeting) => {
      // VER NMETHODS METHODS...
      const methods = Array.from(greeting.subarray(2, 2 + greeting[1]));
      if (greeting[0] !== 5) {
        client.destroy();
        return;
      }
      if (!auth) {
        client.write(Buffer.from([5, 0]));
        handleConnect();
        return;
      }
      if (!methods.includes(2)) {
        client.end(Buffer.from([5, 0xff]));
        return;
      }
      client.write(Buffer.from([5, 2]));
      client.once('data', (login) => {
        // VER(1) ULEN UNAME PLEN PASSWD
        const usernameLength = login[1];
        const username = login.subarray(2, 2 + usernameLength).toString();
        const passwordLength = login[2 + usernameLength];
        const password = login.subarray(3 + usernameLength, 3 + usernameLength + passwordLength).toString();
        if (username !== auth.username || password !== auth.password) {
          client.end(Buffer.from([1, 1]));
          return;
        }
        client.write(Buffer.from([1, 0]));
        handleConnect();
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));

  return {
    port: (server.address() as net.AddressInfo).port,
    connectedCount: () => connected,
    close: () =>
      new Promise<void>((resolve) => {
        sockets.forEach((socket) => socket.destroy());
        server.close(() => resolve());
      }),
  };
};
