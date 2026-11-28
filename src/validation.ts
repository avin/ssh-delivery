import { DeliveryOptions } from './types';
import revalidator from 'revalidator';

const isAgentValue = (value: unknown) => value === undefined || value === false || typeof value === 'string';
const isHostKeyCheck = (value: unknown) => value === undefined || value === 'warn' || value === 'strict';
const FINGERPRINT_REGEX = /^SHA256:[A-Za-z0-9+/]{43}=?$/;

// revalidator не применяет `items` к объектам, поэтому настройки серверов проверяем вручную
type ValidationError = { property: string; message: string; actual?: unknown };

const validateServersAuthOptions = (config: DeliveryOptions): ValidationError[] => {
  const errors: ValidationError[] = [];
  const push = (property: string, actual: unknown, message: string) => {
    errors.push({ property, actual, message });
  };

  Object.entries(config.servers || {}).forEach(([name, server]) => {
    if (!server || typeof server !== 'object') {
      return;
    }
    if (!isAgentValue(server.agent)) {
      push(`servers.${name}.agent`, server.agent, 'must be a path to SSH agent socket/pipe or false');
    }
    if (!isHostKeyCheck(server.hostKeyCheck)) {
      push(`servers.${name}.hostKeyCheck`, server.hostKeyCheck, "must be 'warn' or 'strict'");
    }
    if (server.allowPlainPassword !== undefined && typeof server.allowPlainPassword !== 'boolean') {
      push(`servers.${name}.allowPlainPassword`, server.allowPlainPassword, 'must be boolean');
    }
    if (
      server.hostFingerprint !== undefined &&
      (typeof server.hostFingerprint !== 'string' || !FINGERPRINT_REGEX.test(server.hostFingerprint.trim()))
    ) {
      push(
        `servers.${name}.hostFingerprint`,
        server.hostFingerprint,
        'must be SHA256 fingerprint as printed by ssh-keygen -lf, e.g. SHA256:abc...',
      );
    }
  });

  return errors;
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
        items: {
          description: 'Server options',
          type: 'object',
          properties: {
            alias: {
              description: 'Alias',
              type: 'string',
              required: true,
            },
            host: {
              description: 'Host',
              type: 'string',
              required: true,
            },
            port: {
              description: 'Port',
              type: 'number',
              required: false,
            },
            socksProxyHost: {
              description: 'SOCKS5 proxy host',
              type: 'string',
              required: false,
            },
            socksProxyPort: {
              description: 'SOCKS5 proxy port',
              type: 'number',
              required: false,
            },
            socksProxyUsername: {
              description: 'SOCKS5 proxy username',
              type: 'string',
              required: false,
            },
            socksProxyPassword: {
              description: 'SOCKS5 proxy password',
              type: 'string',
              required: false,
            },
          },
        },
      },
      tasks: {
        description: 'Tasks',
        type: 'object',
        items: {
          description: 'Task options',
          type: 'object',
          properties: {
            alias: {
              description: 'Task alias',
              type: 'string',
              required: true,
            },
            src: {
              description: 'Source files options',
              type: 'object',
              required: true,
              properties: {
                path: {
                  description: 'Source files path',
                  type: 'string',
                  required: true,
                },
              },
            },
            dst: {
              description: 'Destination files options',
              type: 'object',
              required: true,
              properties: {
                path: {
                  description: 'Destination files path on remote server',
                  type: 'string',
                  required: true,
                },
                server: {
                  description: 'Destination server name',
                  type: 'string',
                  required: true,
                },
              },
            },
            before: {
              description: 'Commands before upload',
              type: 'object',
              required: false,
              properties: {
                run: {
                  description: 'Commands to run array',
                  type: 'array',
                  items: {
                    type: 'string',
                  },
                },
              },
            },
            after: {
              description: 'Commands after upload',
              type: 'object',
              required: false,
              properties: {
                run: {
                  description: 'Commands to run array',
                  type: 'array',
                  items: {
                    type: 'string',
                  },
                },
              },
            },
          },
        },
      },
    },
  });

  const serverErrors = validateServersAuthOptions(config);
  return {
    valid: result.valid && serverErrors.length === 0,
    errors: [...(result.errors as ValidationError[]), ...serverErrors],
  };
};
