import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { validateConfig } from '../src/validation';
import { DeliveryOptions } from '../src/types';

const validConfig = (): DeliveryOptions =>
  ({
    servers: {
      gate: { host: 'gate.example.com', username: 'deploy' },
      web: { host: '10.0.0.5', port: 2222, username: 'deploy', via: 'gate' },
    },
    tasks: {
      deploy: {
        before: { run: 'npm run build' },
        after: { run: ['echo done', 'echo again'] },
        src: { path: './build' },
        dst: { server: 'web', path: '/var/www/html', umask: '002' },
      },
    },
  } as unknown as DeliveryOptions);

const errorProperties = (config: unknown) =>
  validateConfig(config as DeliveryOptions).errors.map((error) => error.property);

test('valid config passes', () => {
  const result = validateConfig(validConfig());
  assert.deepEqual(result.errors, []);
  assert.equal(result.valid, true);
});

test('server without host is rejected', () => {
  const config = validConfig();
  delete (config.servers.web as { host?: string }).host;
  assert.deepEqual(errorProperties(config), ['servers.web.host']);
});

test('server port must be a valid port number', () => {
  const config = validConfig();
  (config.servers.web as { port: unknown }).port = '22';
  assert.deepEqual(errorProperties(config), ['servers.web.port']);
  (config.servers.web as { port: unknown }).port = 70000;
  assert.deepEqual(errorProperties(config), ['servers.web.port']);
});

test('socks proxy host and port must be set together', () => {
  const config = validConfig();
  config.servers.gate.socksProxyHost = '127.0.0.1';
  assert.deepEqual(errorProperties(config), ['servers.gate.socksProxyHost']);
  config.servers.gate.socksProxyPort = 1080;
  assert.deepEqual(errorProperties(config), []);
});

test('socks proxy is allowed only on the first server of a chain', () => {
  const config = validConfig();
  config.servers.web.socksProxyHost = '127.0.0.1';
  config.servers.web.socksProxyPort = 1080;
  assert.deepEqual(errorProperties(config), ['servers.web.socksProxyHost']);
});

test('password and passphrase must be strings', () => {
  const config = validConfig();
  (config.servers.web as { password: unknown }).password = 12345;
  (config.servers.web as { passphrase: unknown }).passphrase = true;
  assert.deepEqual(errorProperties(config).sort(), ['servers.web.passphrase', 'servers.web.password']);
});

test('passwordCommand must be a non-empty string', () => {
  const config = validConfig();
  (config.servers.web as { passwordCommand: unknown }).passwordCommand = 'op read op://Infra/web/password';
  assert.deepEqual(errorProperties(config), []);
  (config.servers.web as { passwordCommand: unknown }).passwordCommand = '  ';
  assert.deepEqual(errorProperties(config), ['servers.web.passwordCommand']);
  (config.servers.web as { passwordCommand: unknown }).passwordCommand = ['op', 'read'];
  assert.deepEqual(errorProperties(config), ['servers.web.passwordCommand']);
});

test('password and passwordCommand cannot be set together', () => {
  const config = validConfig();
  config.servers.web.passwordCommand = 'op read op://Infra/web/password';
  config.servers.web.password = 'secret';
  const { errors, valid } = validateConfig(config);
  assert.equal(valid, false);
  assert.deepEqual(
    errors.map((error) => error.property),
    ['servers.web.passwordCommand'],
  );
  assert.match(errors[0].message, /cannot be used together with password/);
  // password: null отменяет пароль из другого конфига
  (config.servers.web as { password: unknown }).password = null;
  assert.deepEqual(errorProperties(config), []);
});

test('task without dst is rejected', () => {
  const config = validConfig();
  delete (config.tasks.deploy as { dst?: unknown }).dst;
  assert.deepEqual(errorProperties(config), ['tasks.deploy.dst']);
});

test('task without src.path is rejected', () => {
  const config = validConfig();
  (config.tasks.deploy.src as { path?: string }).path = '';
  assert.deepEqual(errorProperties(config), ['tasks.deploy.src.path']);
});

test('run must be a string or an array of strings', () => {
  const config = validConfig();
  (config.tasks.deploy.before as { run: unknown }).run = ['ok', 42];
  assert.deepEqual(errorProperties(config), ['tasks.deploy.before.run']);
});

test('umask must be an octal string', () => {
  const config = validConfig();
  (config.tasks.deploy.dst as { umask: unknown }).umask = '0999';
  assert.deepEqual(errorProperties(config), ['tasks.deploy.dst.umask']);
  (config.tasks.deploy.dst as { umask: unknown }).umask = 22;
  assert.deepEqual(errorProperties(config), ['tasks.deploy.dst.umask']);
});

test('top-level and server umask are checked', () => {
  const config = validConfig();
  config.umask = '022';
  config.servers.web.umask = '0002';
  assert.deepEqual(errorProperties(config), []);
  (config as { umask: unknown }).umask = 'rw';
  (config.servers.web as { umask: unknown }).umask = 0;
  assert.deepEqual(errorProperties(config).sort(), ['servers.web.umask', 'umask']);
});

test('bad top-level values are reported', () => {
  const config = validConfig() as unknown as Record<string, unknown>;
  config.hostKeyCheck = 'never';
  config.agent = 1;
  const properties = new Set(errorProperties(config));
  assert.ok(properties.has('agent'));
  assert.ok(properties.has('hostKeyCheck'));
  assert.equal(validateConfig(config as unknown as DeliveryOptions).valid, false);
});

test('hostFingerprint format is checked', () => {
  const config = validConfig();
  config.servers.web.hostFingerprint = 'MD5:aa:bb';
  assert.deepEqual(errorProperties(config), ['servers.web.hostFingerprint']);
  config.servers.web.hostFingerprint = `SHA256:${'A'.repeat(43)}`;
  assert.deepEqual(errorProperties(config), []);
});

test('privateKey must be key contents, not a path', () => {
  const config = validConfig();
  config.servers.web.privateKey = '~/.ssh/id_ed25519';
  assert.deepEqual(errorProperties(config), ['servers.web.privateKey']);
  config.servers.web.privateKey = Buffer.from('/home/me/.ssh/id_rsa');
  assert.deepEqual(errorProperties(config), ['servers.web.privateKey']);
  (config.servers.web as { privateKey: unknown }).privateKey = 42;
  assert.deepEqual(errorProperties(config), ['servers.web.privateKey']);

  config.servers.web.privateKey = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3Blbn...\n-----END OPENSSH PRIVATE KEY-----\n';
  assert.deepEqual(errorProperties(config), []);
  config.servers.web.privateKey = Buffer.from('-----BEGIN RSA PRIVATE KEY-----\n...');
  assert.deepEqual(errorProperties(config), []);
  config.servers.web.privateKey = 'PuTTY-User-Key-File-3: ssh-ed25519\n...';
  assert.deepEqual(errorProperties(config), []);
});

test('a valid config has no warnings', () => {
  assert.deepEqual(validateConfig(validConfig()).warnings, []);
});

test('typos in option names are warnings, not errors', () => {
  const config = validConfig() as unknown as Record<string, unknown>;
  config.umsak = '022';
  const servers = config.servers as Record<string, Record<string, unknown>>;
  servers.web.hostfingerprint = 'SHA256:x';
  // Остальные ключи сервера передаются в ssh2: о них не предупреждаем
  servers.web.someSsh2Option = 1;
  const task = (config.tasks as Record<string, Record<string, Record<string, unknown>>>).deploy;
  task.dst.unmask = '022';
  task.befor = { run: 'x' } as never;

  const result = validateConfig(config as unknown as DeliveryOptions);
  assert.equal(result.valid, true);
  assert.deepEqual(
    result.warnings.map(({ property, message }) => `${property}: ${message}`),
    [
      'umsak: unknown option, it is ignored',
      'servers.web.hostfingerprint: unknown option, did you mean hostFingerprint? It is ignored',
      'tasks.deploy.befor: unknown option, it is ignored',
      'tasks.deploy.dst.unmask: unknown option, it is ignored',
    ],
  );
});

test('null means "not set", as the program has always treated it', () => {
  const config = validConfig() as unknown as { servers: Record<string, Record<string, unknown>> };
  // Шлюз без шлюза перед ним и с SOCKS-прокси: так выглядят реальные конфиги
  Object.assign(config.servers.gate, { via: null, socksProxyHost: '127.0.0.1', socksProxyPort: 1080, password: null });
  Object.assign(config.servers.web, { socksProxyHost: undefined, socksProxyPort: undefined });
  assert.deepEqual(errorProperties(config), []);
});

test('a server or a task set to null is not set, not an invalid entry', () => {
  const config = validConfig() as unknown as Record<string, Record<string, unknown>>;
  config.servers.old = null;
  config.tasks.legacy = null;
  assert.deepEqual(errorProperties(config), []);
});
