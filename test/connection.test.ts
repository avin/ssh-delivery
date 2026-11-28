import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { createHash } from 'crypto';
import * as net from 'net';
import {
  connectClient,
  DEFAULT_KEEPALIVE_INTERVAL,
  DEFAULT_WINDOWS_AGENT_PIPE,
  explainConnectionError,
  fingerprintOf,
  plainSecretWarnings,
  prepareConnection,
  resolveAgent,
  withGateUsername,
} from '../src/connection';
import { Client } from 'ssh2';
import { ServerOptions } from '../src/types';
import { startSshServer } from './helpers/sshServer';
import { startSocksServer } from './helpers/socksServer';

const server = (options: Partial<ServerOptions> = {}): ServerOptions => ({
  name: 'web',
  host: 'example.com',
  port: 22,
  username: 'deploy',
  ...options,
});

test('resolveAgent: explicit server value wins, false disables', () => {
  assert.equal(resolveAgent(server({ agent: '/sock' }), { agent: false }, {}, 'linux'), '/sock');
  assert.equal(resolveAgent(server({ agent: false }), { agent: '/sock' }, { SSH_AUTH_SOCK: '/x' }, 'linux'), undefined);
  assert.equal(resolveAgent(server(), { agent: '/global' }, {}, 'linux'), '/global');
});

test('resolveAgent: no auto agent when password or key is set', () => {
  assert.equal(resolveAgent(server({ password: 'p' }), {}, { SSH_AUTH_SOCK: '/x' }, 'linux'), undefined);
  assert.equal(resolveAgent(server({ privateKey: 'k' }), {}, { SSH_AUTH_SOCK: '/x' }, 'linux'), undefined);
  assert.equal(resolveAgent(server({ passwordCommand: 'cmd' }), {}, { SSH_AUTH_SOCK: '/x' }, 'linux'), undefined);
});

test('prepareConnection: passwordCommand result becomes the password, without a plain password warning', () => {
  const warnings: string[] = [];
  const prepared = prepareConnection(
    server({ passwordCommand: 'op read op://Infra/web/password' }),
    {},
    (w) => warnings.push(w),
    'from-command',
  );
  const config = prepared.connectConfig as Record<string, unknown>;
  assert.equal(config.password, 'from-command');
  assert.equal(prepared.password, 'from-command');
  assert.ok(!('passwordCommand' in config), 'passwordCommand must not be passed to ssh2');
  assert.deepEqual(warnings, []);
});

test('prepareConnection: a server with passwordCommand cannot be prepared without its result', () => {
  assert.throws(
    () => prepareConnection(server({ passwordCommand: 'cmd' }), {}, () => undefined),
    /server "web": passwordCommand was not run/,
  );
});

test('prepareConnection: keyboard-interactive is tried when a password is known, unless set explicitly', () => {
  const tryKeyboard = (options: Partial<ServerOptions>, commandPassword?: string) =>
    (prepareConnection(server(options), {}, () => undefined, commandPassword).connectConfig as Record<string, unknown>)
      .tryKeyboard;
  assert.equal(tryKeyboard({ password: 'p' }), true);
  assert.equal(tryKeyboard({ passwordCommand: 'cmd' }, 'p'), true);
  assert.equal(tryKeyboard({}), undefined, 'no password - nothing to answer with');
  assert.equal(tryKeyboard({ password: 'p', tryKeyboard: false }), false);
  assert.equal(tryKeyboard({ password: 'p', authHandler: ['password'] }), undefined);
});

test('resolveAgent: auto-detection', () => {
  assert.equal(resolveAgent(server(), {}, { SSH_AUTH_SOCK: '/x' }, 'linux'), '/x');
  assert.equal(resolveAgent(server(), {}, {}, 'win32'), DEFAULT_WINDOWS_AGENT_PIPE);
  assert.equal(resolveAgent(server(), {}, {}, 'linux'), undefined);
});

test('fingerprintOf matches ssh-keygen format', () => {
  const key = Buffer.from('test-key');
  const expected = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
  assert.equal(fingerprintOf(key), expected);
  assert.ok(!fingerprintOf(key).endsWith('='));
});

test('plainSecretWarnings respects allowPlainPassword', () => {
  assert.equal(plainSecretWarnings(server({ password: 'p' }), {}).length, 1);
  assert.equal(plainSecretWarnings(server({ password: 'p', allowPlainPassword: true }), {}).length, 0);
  assert.equal(plainSecretWarnings(server({ password: 'p' }), { allowPlainPassword: true }).length, 0);
});

test('prepareConnection strips delivery-only options and config sock', () => {
  const prepared = prepareConnection(
    server({
      via: 'gate',
      agent: false,
      hostFingerprint: `SHA256:${'A'.repeat(43)}`,
      socksProxyHost: '127.0.0.1',
      socksProxyPort: 1080,
      allowPlainPassword: true,
      umask: '022',
      sock: {} as never,
      hostHash: 'md5',
      readyTimeout: 1234,
    }),
    {},
    () => undefined,
  );
  const config = prepared.connectConfig as Record<string, unknown>;
  [
    'name',
    'via',
    'agent',
    'hostFingerprint',
    'socksProxyHost',
    'socksProxyPort',
    'allowPlainPassword',
    'sock',
    'umask',
    'hostHash',
  ].forEach((key) => assert.ok(!(key in config), `${key} must not be passed to ssh2`));
  assert.equal(config.readyTimeout, 1234);
  assert.deepEqual(prepared.socks, { host: '127.0.0.1', port: 1080, username: undefined, password: undefined });
});

test('prepareConnection enables keepalive unless keepaliveInterval is set in the config', () => {
  const interval = (options: Partial<ServerOptions>) =>
    (prepareConnection(server(options), {}, () => undefined).connectConfig as Record<string, unknown>)
      .keepaliveInterval;
  assert.equal(interval({}), DEFAULT_KEEPALIVE_INTERVAL);
  assert.equal(interval({ keepaliveInterval: null as unknown as number }), DEFAULT_KEEPALIVE_INTERVAL);
  assert.equal(interval({ keepaliveInterval: 5000 }), 5000);
  assert.equal(interval({ keepaliveInterval: 0 }), 0, '0 disables keepalive, as in ssh2');
});

test('hostVerifier: mismatch and strict mode reject, warn mode warns', () => {
  const key = Buffer.from('host-key');
  const verify = (options: Partial<ServerOptions>, hostKeyCheck?: 'warn' | 'strict') => {
    const warnings: string[] = [];
    const prepared = prepareConnection(server(options), { hostKeyCheck }, (w) => warnings.push(w));
    const verifier = prepared.connectConfig.hostVerifier as unknown as (key: Buffer) => boolean;
    return { accepted: verifier(key), warnings, error: prepared.getHostKeyError() };
  };

  assert.equal(verify({ hostFingerprint: fingerprintOf(key) }).accepted, true);

  const mismatch = verify({ hostFingerprint: `SHA256:${'A'.repeat(43)}` });
  assert.equal(mismatch.accepted, false);
  assert.match(String(mismatch.error?.message), /Host key mismatch/);

  const strict = verify({}, 'strict');
  assert.equal(strict.accepted, false);
  assert.match(String(strict.error?.message), /not verified/);

  const warn = verify({});
  assert.equal(warn.accepted, true);
  assert.equal(warn.warnings.length, 1);
});

test('connectClient: disconnect cancels a connection still waiting for the SOCKS proxy', async () => {
  const credentials = { username: 'deployer', password: 'secret' };
  const sshServer = await startSshServer(credentials);
  const socks = await startSocksServer({ delayMs: 150 });
  try {
    const prepared = prepareConnection(
      server({
        host: '127.0.0.1',
        port: sshServer.port,
        ...credentials,
        socksProxyHost: '127.0.0.1',
        socksProxyPort: socks.port,
        hostFingerprint: sshServer.fingerprint,
      }),
      { allowPlainPassword: true },
      () => undefined,
    );
    const client = new Client();
    let ready = false;
    client.on('ready', () => {
      ready = true;
    });
    client.on('error', () => undefined);

    const disconnect = connectClient(client, prepared, { host: '127.0.0.1', port: sshServer.port });
    disconnect();
    await new Promise((resolve) => setTimeout(resolve, 500));

    assert.equal(ready, false, 'the client must not connect after disconnect()');
    client.end();
  } finally {
    await socks.close();
    await sshServer.close();
  }
});

test('connectClient: a SOCKS proxy failure names the proxy', async () => {
  // Свободный порт, на котором никто не слушает
  const port = await new Promise<number>((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port: freePort } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(freePort));
    });
  });
  const prepared = prepareConnection(
    server({ socksProxyHost: '127.0.0.1', socksProxyPort: port, hostFingerprint: `SHA256:${'A'.repeat(43)}` }),
    {},
    () => undefined,
  );
  const client = new Client();
  const error = await new Promise<Error>((resolve) => {
    client.once('error', resolve);
    connectClient(client, prepared, { host: 'example.com', port: 22 });
  });
  assert.match(error.message, new RegExp(`^SOCKS5 proxy 127\\.0\\.0\\.1:${port}: `));
});

test('withGateUsername falls back to the local user only when no username or user is set', () => {
  const env = { USER: 'local' };
  const name = (options: Partial<ServerOptions>) => withGateUsername(server(options), env).username;
  assert.equal(name({ username: undefined }), 'local');
  assert.equal(name({ username: 'deploy' }), 'deploy');
  assert.equal(name({ username: undefined, user: 'alias' } as Partial<ServerOptions>), undefined);
});

test('errors about a gate without username name the local user it logged in as', async () => {
  const authError = Object.assign(new Error('All configured authentication methods failed'), {
    level: 'client-authentication',
  });
  const gate = withGateUsername(server({ username: undefined, password: 'p' }), { USER: 'local' });
  const message = (
    await explainConnectionError(
      authError,
      prepareConnection(gate, {}, () => undefined),
    )
  ).message;
  assert.match(message, /"web" \(local@example\.com:22\)/);
  assert.doesNotMatch(message, /undefined|\?@/);
});

test('explainConnectionError tells an explicitly disabled agent from a missing one', async () => {
  const authError = Object.assign(new Error('All configured authentication methods failed'), {
    level: 'client-authentication',
  });
  const disabled = prepareConnection(server({ agent: false }), {}, () => undefined);
  assert.match((await explainConnectionError(authError, disabled)).message, /SSH agent is disabled for this server/);

  const globallyDisabled = prepareConnection(server(), { agent: false }, () => undefined);
  assert.match(
    (await explainConnectionError(authError, globallyDisabled)).message,
    /SSH agent is disabled for this server/,
  );
});
