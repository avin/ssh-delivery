import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { AgentProtocol, ParsedKey, utils } from 'ssh2';

export type TestSshAgent = {
  // Путь к сокету агента (в Windows - именованный канал), как в SSH_AUTH_SOCK
  path: string;
  close: () => Promise<void>;
};

/**
 * Путь, по которому заведомо никто не слушает: агент «не запущен»
 */
export const missingAgentPath = () => {
  const name = `ssh-delivery-test-agent-${randomBytes(8).toString('hex')}`;
  return process.platform === 'win32' ? `\\\\.\\pipe\\${name}` : path.join(os.tmpdir(), `${name}.sock`);
};

/**
 * Минимальный SSH-агент для тестов: отдаёт переданные закрытые ключи и подписывает ими данные
 */
export const startSshAgent = async (privateKeys: string[]): Promise<TestSshAgent> => {
  const keys: ParsedKey[] = privateKeys.map((privateKey) => {
    const parsed = utils.parseKey(privateKey);
    if (parsed instanceof Error) {
      throw parsed;
    }
    return parsed;
  });
  const agentPath = missingAgentPath();
  const sockets = new Set<net.Socket>();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);

    const protocol = new AgentProtocol(false);
    protocol.on('error', () => socket.destroy());
    protocol.on('identities', (req) => protocol.getIdentitiesReply(req, keys));
    protocol.on('sign', (req, pubKey, data, options) => {
      const key = keys.find((candidate) => candidate.getPublicSSH().equals(pubKey.getPublicSSH()));
      const signature = key?.sign(data, options.hash);
      if (!signature || signature instanceof Error) {
        protocol.failureReply(req);
        return;
      }
      protocol.signReply(req, signature);
    });
    socket.pipe(protocol).pipe(socket);
  });

  await new Promise<void>((resolve) => server.listen(agentPath, resolve));

  return {
    path: agentPath,
    close: () =>
      new Promise<void>((resolve) => {
        sockets.forEach((socket) => socket.destroy());
        server.close(() => {
          if (process.platform !== 'win32') {
            fs.rmSync(agentPath, { force: true });
          }
          resolve();
        });
      }),
  };
};
