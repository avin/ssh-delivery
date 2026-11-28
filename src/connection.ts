import { createHash } from 'crypto';
import os from 'os';
import { Duplex } from 'stream';
import { Client, ConnectConfig, createAgent } from 'ssh2';
import { SocksClient } from 'socks';
import { ConnectionDefaults, HostKeyCheckMode, ServerOptions } from './types';

export const DEFAULT_WINDOWS_AGENT_PIPE = '\\\\.\\pipe\\openssh-ssh-agent';
// Интервал keepalive, если в конфиге сервера не задан keepaliveInterval. С keepaliveCountMax ssh2 по умолчанию (3)
// мёртвое соединение обнаруживается примерно за минуту
export const DEFAULT_KEEPALIVE_INTERVAL = 15000;

// Поля конфига ssh-delivery, которые не должны попадать в ssh2
const DELIVERY_ONLY_KEYS = [
  'name',
  'alias',
  'via',
  'socksProxyHost',
  'socksProxyPort',
  'socksProxyUsername',
  'socksProxyPassword',
  'agent',
  'hostFingerprint',
  'hostKeyCheck',
  'allowPlainPassword',
  'umask',
  // Пароль, полученный командой, подставляется программой в password
  'passwordCommand',
  // Сокет подставляется программой (туннель / SOCKS-прокси), значение из конфига игнорируется
  'sock',
  // hostVerifier задаётся программой и ждёт сам ключ: с hostHash ssh2 передал бы в него hex-хеш,
  // и отпечаток никогда бы не совпал
  'hostHash',
] as const;

const PLAIN_SECRET_KEYS = ['password', 'passphrase', 'socksProxyPassword'] as const;

type SocksSettings = {
  host: string;
  port: number;
  username?: string;
  password?: string;
};

export type PreparedConnection = {
  server: ServerOptions;
  connectConfig: ConnectConfig;
  // Пароль сервера (из password или passwordCommand): им же отвечаем на запрос keyboard-interactive
  password?: string;
  agentPath?: string;
  // Агент отключён явно (agent: false у сервера или в корне конфига)
  agentDisabled: boolean;
  socks?: SocksSettings;
  // Ошибка проверки ключа хоста, если подключение было отклонено из-за неё
  getHostKeyError: () => Error | undefined;
};

// null в конфиге значит «не задано», как и отсутствие ключа
const isSet = (value: unknown) => value !== undefined && value !== null;

const usernameOf = (server: ServerOptions) => server.username || (server as { user?: string }).user || '?';

export const describeServer = (server: ServerOptions) =>
  `"${server.name}" (${usernameOf(server)}@${String(server.host)}:${server.port ?? 22})`;

/**
 * SHA256-отпечаток ключа хоста в формате `ssh-keygen -lf`
 */
export const fingerprintOf = (hostKey: Buffer) =>
  `SHA256:${createHash('sha256').update(hostKey).digest('base64').replace(/=+$/, '')}`;

const normalizeFingerprint = (fingerprint: string) => fingerprint.trim().replace(/=+$/, '');

/**
 * Какой агент использовать для сервера.
 * Явная настройка (у сервера, затем глобальная) важнее всего; `false` отключает агент.
 * Без явной настройки агент подключается автоматически, только если у сервера нет пароля и ключа.
 */
export const resolveAgent = (
  server: ServerOptions,
  defaults: ConnectionDefaults,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string | undefined => {
  const explicit = isSet(server.agent) ? server.agent : defaults.agent;
  if (explicit === false) {
    return undefined;
  }
  if (typeof explicit === 'string' && explicit.length) {
    return explicit;
  }
  if (isSet(server.password) || isSet(server.passwordCommand) || isSet(server.privateKey)) {
    return undefined;
  }
  if (env.SSH_AUTH_SOCK) {
    return env.SSH_AUTH_SOCK;
  }
  if (platform === 'win32') {
    return DEFAULT_WINDOWS_AGENT_PIPE;
  }
  return undefined;
};

/**
 * Предупреждения о секретах, записанных в конфиге
 */
export const plainSecretWarnings = (server: ServerOptions, defaults: ConnectionDefaults): string[] => {
  const allowPlainPassword = server.allowPlainPassword ?? defaults.allowPlainPassword ?? false;
  if (allowPlainPassword) {
    return [];
  }
  return PLAIN_SECRET_KEYS.filter((key) => typeof server[key] === 'string' && (server[key] as string).length).map(
    (key) =>
      `server "${server.name}": ${key} is stored in config. Consider SSH agent authentication ` +
      `(set allowPlainPassword: true to silence this warning)`,
  );
};

/**
 * Собрать параметры подключения ssh2 для сервера.
 * `commandPassword` - результат passwordCommand сервера; без него сервер с passwordCommand подготовить нельзя
 */
export const prepareConnection = (
  server: ServerOptions,
  defaults: ConnectionDefaults,
  onWarning: (message: string) => void,
  commandPassword?: string,
): PreparedConnection => {
  plainSecretWarnings(server, defaults).forEach(onWarning);

  const connectConfig: Record<string, unknown> = { ...server };
  DELIVERY_ONLY_KEYS.forEach((key) => {
    delete connectConfig[key];
  });

  let password = typeof server.password === 'string' ? server.password : undefined;
  if (isSet(server.passwordCommand)) {
    if (commandPassword === undefined) {
      throw new Error(`server "${server.name}": passwordCommand was not run before connecting`);
    }
    password = commandPassword;
    connectConfig.password = commandPassword;
  }
  // Часть серверов принимает пароль только через keyboard-interactive (PAM), а не методом password.
  // Явно заданные tryKeyboard или authHandler не трогаем
  if (password !== undefined && !isSet(server.tryKeyboard) && !isSet(server.authHandler)) {
    connectConfig.tryKeyboard = true;
  }

  const agentPath = resolveAgent(server, defaults);
  if (agentPath) {
    connectConfig.agent = agentPath;
  }
  // Без keepalive оборвавшееся без RST соединение (сон ноутбука, VPN) подвешивает доставку навсегда:
  // ожидание конца распаковки не отправляет данных, и TCP обрыв не замечает
  if (!isSet(connectConfig.keepaliveInterval)) {
    connectConfig.keepaliveInterval = DEFAULT_KEEPALIVE_INTERVAL;
  }

  const hostKeyCheck: HostKeyCheckMode = server.hostKeyCheck ?? defaults.hostKeyCheck ?? 'warn';
  const expectedFingerprint = server.hostFingerprint ? normalizeFingerprint(server.hostFingerprint) : undefined;
  let hostKeyError: Error | undefined;

  connectConfig.hostVerifier = (hostKey: Buffer) => {
    const actual = fingerprintOf(hostKey);
    if (expectedFingerprint) {
      if (actual === expectedFingerprint) {
        return true;
      }
      hostKeyError = new Error(
        `Host key mismatch for server ${describeServer(server)}: expected ${expectedFingerprint}, got ${actual}. ` +
          `Someone may be impersonating the server. If the server key was changed intentionally, update hostFingerprint.`,
      );
      return false;
    }
    if (hostKeyCheck === 'strict') {
      hostKeyError = new Error(
        `Host key of server ${describeServer(server)} is not verified (hostKeyCheck: 'strict'). ` +
          `Its fingerprint is ${actual}; add hostFingerprint: '${actual}' to the server config if it is correct.`,
      );
      return false;
    }
    onWarning(`server "${server.name}": host key is not verified. Add hostFingerprint: '${actual}' to its config`);
    return true;
  };

  const socks =
    server.socksProxyHost && server.socksProxyPort
      ? {
          host: server.socksProxyHost,
          port: server.socksProxyPort,
          username: server.socksProxyUsername,
          password: server.socksProxyPassword,
        }
      : undefined;

  return {
    server,
    connectConfig: connectConfig as ConnectConfig,
    password,
    agentPath,
    agentDisabled: (isSet(server.agent) ? server.agent : defaults.agent) === false,
    socks,
    getHostKeyError: () => hostKeyError,
  };
};

const localUsername = (env: NodeJS.ProcessEnv) => {
  const fromEnv = env.TUNNELSSH_USER || env.USER || env.USERNAME;
  if (fromEnv) {
    return fromEnv;
  }
  try {
    return os.userInfo().username || 'root';
  } catch {
    return 'root';
  }
};

/**
 * Настройки шлюза: без username берётся имя локального пользователя
 */
export const withGateUsername = (server: ServerOptions, env: NodeJS.ProcessEnv = process.env): ServerOptions => {
  // ssh2 понимает и user как синоним username
  const { user } = server as { user?: string };
  if (server.username || user) {
    return server;
  }
  return { ...server, username: localUsername(env) };
};

/**
 * Попросить шлюз открыть TCP-соединение до следующего сервера цепочки.
 * Полученный поток передаётся следующему клиенту как `sock`: локальный порт не открывается,
 * и другие процессы машины не могут воспользоваться подключением к шлюзу.
 */
export const forwardOut = (client: Client, host: string, port: number) =>
  new Promise<Duplex>((resolve, reject) => {
    client.forwardOut('127.0.0.1', 0, host, port, (error, stream) => {
      if (error) {
        reject(
          new Error(
            `the gate could not open a connection to ${host}:${port} ` +
              `(${error.message || 'channel open failure'}). Check host and port of the next server ` +
              `and that the gate allows TCP forwarding (AllowTcpForwarding)`,
          ),
        );
        return;
      }
      // Ошибки канала приходят и следующему клиенту (как обрыв соединения): здесь только не даём им уронить процесс
      stream.on('error', () => undefined);
      resolve(stream);
    });
  });

/**
 * Подключить ssh2-клиент к цели: через поток от шлюза (`sock`), через SOCKS5-прокси или напрямую.
 * Ошибки подключения приходят в событие `error` клиента.
 * Возвращает функцию отключения: в отличие от `client.end()` она отменяет и подключение,
 * которое ещё ждёт SOCKS-прокси (иначе клиент подключился бы уже после отмены).
 */
export const connectClient = (
  client: Client,
  prepared: PreparedConnection,
  target: { host: string; port: number },
  sock?: Duplex,
): (() => void) => {
  const config = { ...prepared.connectConfig, host: target.host, port: target.port };
  let cancelled = false;
  const disconnect = () => {
    cancelled = true;
    client.end();
    // Поток шлюза, который клиент ещё не начал использовать, сам не закроется
    sock?.destroy();
  };

  // Отвечаем паролем на первый запрос keyboard-interactive, на следующие (например, смена пароля или второй фактор) -
  // пустыми строками: сервер откажет, и ошибка будет понятной. Без обработчика ssh2 ждал бы ответа до readyTimeout
  let passwordSent = false;
  client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
    const { password } = prepared;
    const answer = password !== undefined && !passwordSent ? password : undefined;
    passwordSent ||= answer !== undefined;
    finish(prompts.map((prompt) => (answer !== undefined && !prompt.echo ? answer : '')));
  });

  const connect = (stream?: Duplex) => {
    try {
      // ssh2 принимает любой Duplex, хотя в типах указан ReadableStream
      client.connect(stream ? { ...config, sock: stream as unknown as ConnectConfig['sock'] } : config);
    } catch (error) {
      client.emit('error', error);
    }
  };

  if (sock || !prepared.socks) {
    connect(sock);
    return disconnect;
  }

  const { socks } = prepared;
  SocksClient.createConnection({
    proxy: {
      host: socks.host,
      port: socks.port,
      type: 5,
      userId: socks.username,
      password: socks.password,
    },
    command: 'connect',
    destination: target,
    timeout: 10000,
  })
    .then((info) => {
      if (cancelled) {
        info.socket.destroy();
        return;
      }
      connect(info.socket);
    })
    .catch((error: Error) => {
      if (!cancelled) {
        // Ошибки socks («Socket closed», «Proxy connection timed out») не называют прокси: без адреса их
        // приняли бы за сбой самого сервера
        client.emit('error', new Error(`SOCKS5 proxy ${socks.host}:${socks.port}: ${error.message}`));
      }
    });
  return disconnect;
};

type AgentState = { reachable: false; error: string } | { reachable: true; keys: number };

const probeAgent = (agentPath: string): Promise<AgentState> =>
  new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ reachable: false, error: 'timeout' }), 5000);
    try {
      createAgent(agentPath).getIdentities((err, keys) => {
        clearTimeout(timer);
        if (err) {
          resolve({ reachable: false, error: err.message });
        } else {
          resolve({ reachable: true, keys: keys?.length ?? 0 });
        }
      });
    } catch (error) {
      clearTimeout(timer);
      resolve({ reachable: false, error: (error as Error).message });
    }
  });

/**
 * Превратить ошибку подключения в понятное сообщение с подсказкой
 */
export const explainConnectionError = async (error: Error, prepared: PreparedConnection): Promise<Error> => {
  const hostKeyError = prepared.getHostKeyError();
  if (hostKeyError) {
    return hostKeyError;
  }

  const { server, agentPath, agentDisabled } = prepared;
  const where = `server ${describeServer(server)}`;

  // 'agent' - ssh2 не смог связаться с агентом, это тоже проблема аутентификации
  const level = (error as Error & { level?: string }).level;
  if (level !== 'client-authentication' && level !== 'agent') {
    return new Error(`Connection to ${where} failed: ${error.message}`);
  }

  const hints: string[] = [];
  if (isSet(server.passwordCommand)) {
    hints.push('the password from passwordCommand was rejected or password login is disabled on the server');
  } else if (isSet(server.password)) {
    hints.push('password was rejected or password login is disabled on the server');
  }
  if (isSet(server.privateKey)) {
    hints.push('the server rejected privateKey (wrong key, passphrase or missing authorized_keys entry)');
  }
  if (agentPath) {
    const agent = await probeAgent(agentPath);
    if (!agent.reachable) {
      hints.push(
        `SSH agent is not available at ${agentPath} (${agent.error}). ` +
          `Start the SSH agent of your password manager (Bitwarden, 1Password) or the OpenSSH ssh-agent service`,
      );
    } else if (agent.keys === 0) {
      hints.push(`SSH agent at ${agentPath} has no keys. Add a key to it (ssh-add or your password manager)`);
    } else {
      hints.push(
        `the server rejected all ${agent.keys} key(s) from SSH agent. ` +
          `Make sure your public key is in ~/.ssh/authorized_keys of user "${usernameOf(server)}" on this server`,
      );
    }
  } else if (!isSet(server.password) && !isSet(server.passwordCommand) && !isSet(server.privateKey)) {
    hints.push(
      agentDisabled
        ? 'SSH agent is disabled for this server and no password or privateKey is set'
        : 'no authentication method: SSH_AUTH_SOCK is not set and no password or privateKey is configured',
    );
  }

  return new Error([`Authentication failed on ${where}`, ...hints].join('\n    '));
};
