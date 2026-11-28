import { DeliveryOptions } from './types';
import revalidator from 'revalidator';

const isAgentValue = (value: unknown) => value === undefined || value === false || typeof value === 'string';
const isHostKeyCheck = (value: unknown) => value === undefined || value === 'warn' || value === 'strict';
const FINGERPRINT_REGEX = /^SHA256:[A-Za-z0-9+/]{43}=?$/;
export const UMASK_REGEX = /^[0-7]{3,4}$/;
// Форматы закрытых ключей, которые понимает ssh2: PEM/PKCS#8, OpenSSH, PuTTY
const PRIVATE_KEY_REGEX = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|PuTTY-User-Key-File-/;

export type ValidationError = { property: string; message: string; actual?: unknown };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
const isPort = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value > 0 && value < 65536;
const isUmask = (value: unknown) => value === undefined || (typeof value === 'string' && UMASK_REGEX.test(value));
const UMASK_MESSAGE = "must be an octal string, e.g. '0000' or '022'";

// revalidator не применяет `items` к объектам, поэтому серверы и задачи проверяем вручную
const validateServers = (servers: unknown, push: (property: string, actual: unknown, message: string) => void) => {
  if (!isObject(servers)) {
    return;
  }
  Object.entries(servers).forEach(([name, server]) => {
    const prop = (key: string) => `servers.${name}.${key}`;
    if (!isObject(server)) {
      push(`servers.${name}`, server, 'must be an object');
      return;
    }
    if (!isNonEmptyString(server.host)) {
      push(prop('host'), server.host, 'is required and must be a non-empty string');
    }
    if (server.port !== undefined && !isPort(server.port)) {
      push(prop('port'), server.port, 'must be an integer from 1 to 65535');
    }
    if (server.username !== undefined && typeof server.username !== 'string') {
      push(prop('username'), server.username, 'must be a string');
    }
    if (server.via !== undefined && !isNonEmptyString(server.via)) {
      push(prop('via'), server.via, 'must be a server name');
    }
    if (server.socksProxyHost !== undefined && !isNonEmptyString(server.socksProxyHost)) {
      push(prop('socksProxyHost'), server.socksProxyHost, 'must be a non-empty string');
    }
    if (server.socksProxyPort !== undefined && !isPort(server.socksProxyPort)) {
      push(prop('socksProxyPort'), server.socksProxyPort, 'must be an integer from 1 to 65535');
    }
    if ((server.socksProxyHost === undefined) !== (server.socksProxyPort === undefined)) {
      push(prop('socksProxyHost'), server.socksProxyHost, 'socksProxyHost and socksProxyPort must be set together');
    }
    if (server.socksProxyHost !== undefined && server.via !== undefined) {
      push(
        prop('socksProxyHost'),
        server.socksProxyHost,
        'SOCKS proxy can be set only on the first server of a chain (the server without via)',
      );
    }
    // ssh2 молча игнорирует нестроковые значения: вместо понятной ошибки был бы отказ в аутентификации
    (['password', 'passphrase', 'socksProxyUsername', 'socksProxyPassword'] as const).forEach((key) => {
      if (server[key] !== undefined && typeof server[key] !== 'string') {
        push(prop(key), server[key], 'must be a string');
      }
    });
    if (server.privateKey !== undefined) {
      const key = server.privateKey;
      if (typeof key !== 'string' && !Buffer.isBuffer(key)) {
        push(prop('privateKey'), key, 'must be a string or Buffer with the private key contents');
      } else if (key.length && !PRIVATE_KEY_REGEX.test(key.toString())) {
        push(
          prop('privateKey'),
          Buffer.isBuffer(key) ? '<Buffer>' : key,
          'must be the private key contents, not a path to it: ' +
            "privateKey: fs.readFileSync('/home/me/.ssh/id_ed25519')",
        );
      }
    }
    if (!isAgentValue(server.agent)) {
      push(prop('agent'), server.agent, 'must be a path to SSH agent socket/pipe or false');
    }
    if (!isHostKeyCheck(server.hostKeyCheck)) {
      push(prop('hostKeyCheck'), server.hostKeyCheck, "must be 'warn' or 'strict'");
    }
    if (server.allowPlainPassword !== undefined && typeof server.allowPlainPassword !== 'boolean') {
      push(prop('allowPlainPassword'), server.allowPlainPassword, 'must be boolean');
    }
    if (!isUmask(server.umask)) {
      push(prop('umask'), server.umask, UMASK_MESSAGE);
    }
    if (
      server.hostFingerprint !== undefined &&
      (typeof server.hostFingerprint !== 'string' || !FINGERPRINT_REGEX.test(server.hostFingerprint.trim()))
    ) {
      push(
        prop('hostFingerprint'),
        server.hostFingerprint,
        'must be SHA256 fingerprint as printed by ssh-keygen -lf, e.g. SHA256:abc...',
      );
    }
  });
};

const validateTasks = (tasks: unknown, push: (property: string, actual: unknown, message: string) => void) => {
  if (!isObject(tasks)) {
    return;
  }
  Object.entries(tasks).forEach(([name, task]) => {
    const prop = (key: string) => `tasks.${name}.${key}`;
    if (!isObject(task)) {
      push(`tasks.${name}`, task, 'must be an object');
      return;
    }

    if (!isObject(task.src)) {
      push(prop('src'), task.src, 'is required and must be an object');
    } else if (!isNonEmptyString(task.src.path)) {
      push(prop('src.path'), task.src.path, 'is required and must be a non-empty string');
    }

    if (!isObject(task.dst)) {
      push(prop('dst'), task.dst, 'is required and must be an object');
    } else {
      if (!isNonEmptyString(task.dst.server)) {
        push(prop('dst.server'), task.dst.server, 'is required and must be a server name');
      }
      if (!isNonEmptyString(task.dst.path)) {
        push(prop('dst.path'), task.dst.path, 'is required and must be a non-empty string');
      }
      if (!isUmask(task.dst.umask)) {
        push(prop('dst.umask'), task.dst.umask, UMASK_MESSAGE);
      }
    }

    (['before', 'after'] as const).forEach((stage) => {
      const commands = task[stage];
      if (commands === undefined) {
        return;
      }
      if (!isObject(commands)) {
        push(prop(stage), commands, 'must be an object');
        return;
      }
      const { run } = commands;
      const valid =
        run === undefined ||
        isNonEmptyString(run) ||
        (Array.isArray(run) && run.every((command) => isNonEmptyString(command)));
      if (!valid) {
        push(prop(`${stage}.run`), run, 'must be a command string or an array of command strings');
      }
    });
  });
};

export const validateConfig = (config: DeliveryOptions) => {
  const result = revalidator.validate(config, {
    properties: {
      agent: {
        description: 'SSH agent socket/pipe path for all servers, or false to disable',
        type: ['string', 'boolean'],
        required: false,
        conform: isAgentValue,
      },
      allowPlainPassword: {
        description: 'Do not warn about passwords stored in config',
        type: 'boolean',
        required: false,
      },
      hostKeyCheck: {
        description: 'Host key check mode for servers without hostFingerprint',
        type: 'string',
        required: false,
        enum: ['warn', 'strict'],
      },
      uploadTuning: {
        description: 'Global SFTP upload stream tuning',
        type: 'object',
        required: false,
        properties: {
          readHighWaterMarkBytes: {
            type: 'number',
            required: false,
          },
          writeHighWaterMarkBytes: {
            type: 'number',
            required: false,
          },
        },
      },
      servers: {
        description: 'Servers',
        type: 'object',
        required: true,
      },
      tasks: {
        description: 'Tasks',
        type: 'object',
        required: true,
      },
    },
  });

  const errors: ValidationError[] = (result.errors as { property: string; message: string; actual?: unknown }[]).map(
    ({ property, message, actual }) => ({ property, message, actual }),
  );
  const push = (property: string, actual: unknown, message: string) => {
    errors.push({ property, actual, message });
  };
  if (!isUmask(config.umask)) {
    push('umask', config.umask, UMASK_MESSAGE);
  }
  validateServers(config.servers, push);
  validateTasks(config.tasks, push);

  return {
    valid: errors.length === 0,
    errors,
  };
};

export const formatValidationErrors = (errors: ValidationError[]) =>
  errors.map(({ property, message }) => `  ${property}: ${message}`).join('\n');
