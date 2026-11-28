import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { DEFAULT_CONFIG_NAMES, loadConfig, mergeConfigs, resolveConfigSources } from '../src/config';
import { DeliveryOptions } from '../src/types';

test('mergeConfigs replaces arrays instead of merging them by index', () => {
  const home = {
    tasks: { deploy: { before: { run: ['a', 'b', 'c'] } } },
  } as unknown as Partial<DeliveryOptions>;
  const project = {
    tasks: { deploy: { before: { run: ['x'] } } },
  } as unknown as Partial<DeliveryOptions>;

  const merged = mergeConfigs(home, project);
  assert.deepEqual(merged.tasks.deploy.before?.run, ['x']);
  // Исходные объекты не меняются
  assert.deepEqual((home.tasks as Record<string, { before: { run: string[] } }>).deploy.before.run, ['a', 'b', 'c']);
});

test('mergeConfigs deep-merges objects, later values win', () => {
  const merged = mergeConfigs(
    { servers: { web: { host: 'a', username: 'u' } } } as unknown as Partial<DeliveryOptions>,
    { servers: { web: { host: 'b' } } } as unknown as Partial<DeliveryOptions>,
  );
  assert.equal(merged.servers.web.host, 'b');
  assert.equal(merged.servers.web.username, 'u');
});

test('resolveConfigSources: explicit configs replace cwd defaults and are required', () => {
  const sources = resolveConfigSources(['custom.js'], '/project', '/home/me');
  assert.equal(sources.length, DEFAULT_CONFIG_NAMES.length + 1);
  const last = sources[sources.length - 1];
  assert.equal(last.path, path.resolve('/project', 'custom.js'));
  assert.equal(last.required, true);
  assert.ok(sources.slice(0, -1).every((source) => !source.required));
});

test('resolveConfigSources: home dir as cwd does not read files twice', () => {
  const sources = resolveConfigSources(undefined, '/home/me', '/home/me');
  assert.equal(sources.length, DEFAULT_CONFIG_NAMES.length);
});

test('loadConfig fails on a missing explicit config file', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-delivery-test-'));
  try {
    // Пустой домашний каталог: ~/.deliveryrc* машины не должен влиять на тест
    assert.throws(() => loadConfig([path.join(dir, 'missing.js')], { homeDir: dir }), /Config file not found/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadConfig reports invalid config with details', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-delivery-test-'));
  const configPath = path.join(dir, 'bad.config.js');
  fs.writeFileSync(configPath, `module.exports = { servers: { web: {} }, tasks: {} };`);
  try {
    assert.throws(() => loadConfig([configPath], { homeDir: dir }), /Wrong config:[\s\S]*servers\.web\.host/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('loadConfig wraps syntax errors with the file path', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-delivery-test-'));
  const configPath = path.join(dir, 'broken.config.js');
  fs.writeFileSync(configPath, `module.exports = {`);
  try {
    assert.throws(
      () => loadConfig([configPath], { homeDir: dir }),
      (error: Error) => error.message.includes(configPath),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('mergeConfigs replaces Buffers (privateKey) instead of merging them byte by byte', () => {
  const merged = mergeConfigs(
    { servers: { web: { privateKey: Buffer.from('first-long-key') } } } as unknown as Partial<DeliveryOptions>,
    { servers: { web: { privateKey: Buffer.from('second') } } } as unknown as Partial<DeliveryOptions>,
  );
  const key = merged.servers.web.privateKey;
  assert.ok(Buffer.isBuffer(key));
  assert.equal(key.toString(), 'second');
});

test('resolveConfigSources: an explicit config that is also a home default stays required', () => {
  const sources = resolveConfigSources([path.join('/home/me', '.deliveryrc.js')], '/project', '/home/me');
  const home = sources.find((source) => source.path === path.resolve('/home/me', '.deliveryrc.js'));
  assert.equal(home?.required, true);
  assert.equal(sources.filter((source) => source.path === home?.path).length, 1);
});

const withConfigFile = (name: string, contents: string, check: (configPath: string) => void) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-delivery-test-'));
  const configPath = path.join(dir, name);
  fs.writeFileSync(configPath, contents);
  try {
    check(configPath);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

test('loadConfig accepts a config compiled from an ES module (exports.default)', () => {
  withConfigFile(
    'esm.config.js',
    `Object.defineProperty(exports, '__esModule', { value: true });
     exports.default = { servers: { web: { host: 'h', username: 'u' } }, tasks: {} };`,
    (configPath) => {
      // Домашний каталог - каталог теста: конфиги из настоящего ~ не участвуют
      assert.equal(loadConfig([configPath], { homeDir: path.dirname(configPath) }).servers.web.host, 'h');
    },
  );
});

test('loadConfig rejects a config that does not export an object', () => {
  withConfigFile('fn.config.js', `module.exports = () => ({});`, (configPath) => {
    assert.throws(() => loadConfig([configPath], { homeDir: path.dirname(configPath) }), /must export an object/);
  });
});

test('loadConfig: null removes a server or a task defined in another config', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ssh-delivery-test-'));
  try {
    fs.writeFileSync(
      path.join(dir, '.deliveryrc.js'),
      `module.exports = { servers: { old: { host: 'o', username: 'u' }, web: { host: 'h', username: 'u' } }, ` +
        `tasks: { legacy: { src: { path: '.' }, dst: { server: 'old', path: '/x' } } } };`,
    );
    const project = path.join(dir, 'project.js');
    fs.writeFileSync(project, `module.exports = { servers: { old: null }, tasks: { legacy: null } };`);
    const config = loadConfig([project], { homeDir: dir });
    assert.deepEqual(Object.keys(config.servers), ['web']);
    assert.deepEqual(Object.keys(config.tasks), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
