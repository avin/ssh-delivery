import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import mergeWith from 'lodash/mergeWith';
import { DeliveryOptions } from './types';
import { formatValidationErrors, validateConfig } from './validation';

export const DEFAULT_CONFIG_NAMES = [
  '.deliveryrc',
  '.deliveryrc.js',
  '.deliveryrc.cjs',
  '.delivery.config.js',
  'delivery.config.js',
  '.delivery.config.cjs',
  'delivery.config.cjs',
];

/**
 * Глубокое слияние конфигов. Массивы (например, `before.run`) и Buffer (например, `privateKey`) заменяются целиком:
 * поэлементное слияние lodash смешало бы команды из разных файлов, а Buffer превратило бы в массив байтов двух ключей.
 */
export const mergeConfigs = (...configs: Partial<DeliveryOptions>[]): DeliveryOptions =>
  configs.reduce<DeliveryOptions>(
    (result, config) =>
      mergeWith(result, config, (_objValue: unknown, srcValue: unknown) => {
        if (Array.isArray(srcValue)) {
          return [...(srcValue as unknown[])];
        }
        if (Buffer.isBuffer(srcValue)) {
          return Buffer.from(srcValue);
        }
        return undefined;
      }),
    { servers: {}, tasks: {} },
  );

/**
 * Убрать серверы и задачи со значением null: null значит «не задано», так в конфиге проекта отменяют сервер
 * или задачу из ~/.deliveryrc.js
 */
export const dropNullEntries = (config: DeliveryOptions): DeliveryOptions => {
  (['servers', 'tasks'] as const).forEach((section) => {
    const entries = config[section] as Record<string, unknown> | null | undefined;
    if (typeof entries !== 'object' || entries === null) {
      return;
    }
    Object.keys(entries).forEach((name) => {
      if (entries[name] === null) {
        delete entries[name];
      }
    });
  });
  return config;
};

type ConfigSource = { path: string; required: boolean };

/**
 * Файлы конфигов в порядке чтения: из домашнего каталога, затем из текущего каталога или переданные явно
 */
export const resolveConfigSources = (
  explicitPaths: string[] | undefined,
  cwd = process.cwd(),
  homeDir = os.homedir(),
): ConfigSource[] => {
  const sources: ConfigSource[] = [
    ...DEFAULT_CONFIG_NAMES.map((name) => ({ path: path.resolve(homeDir, name), required: false })),
    ...(explicitPaths?.length
      ? explicitPaths.map((p) => ({ path: path.resolve(cwd, p), required: true }))
      : DEFAULT_CONFIG_NAMES.map((name) => ({ path: path.resolve(cwd, name), required: false }))),
  ];

  // Если текущий каталог - домашний (или через -c передан файл из домашнего каталога), не читаем один файл дважды.
  // Файл, переданный явно, остаётся обязательным
  const result: ConfigSource[] = [];
  const byKey = new Map<string, ConfigSource>();
  sources.forEach((source) => {
    const key = process.platform === 'win32' ? source.path.toLowerCase() : source.path;
    const existing = byKey.get(key);
    if (existing) {
      existing.required ||= source.required;
      return;
    }
    byKey.set(key, source);
    result.push(source);
  });
  return result;
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const loadConfigFile = (configPath: string): Partial<DeliveryOptions> => {
  let loaded: unknown;
  try {
    loaded = require(configPath);
  } catch (error) {
    const hint =
      (error as NodeJS.ErrnoException)?.code === 'ERR_REQUIRE_ESM'
        ? '. The config is an ES module: use module.exports = {...} or rename the file to .cjs'
        : '';
    throw new Error(`Failed to load config ${configPath}: ${(error as Error)?.message || String(error)}${hint}`);
  }
  // ES-модуль (`export default`), загруженный через require (Node.js 22+) или собранный из TypeScript
  if (
    isPlainObject(loaded) &&
    'default' in loaded &&
    (loaded.__esModule === true || (loaded as { [Symbol.toStringTag]?: string })[Symbol.toStringTag] === 'Module')
  ) {
    loaded = loaded.default;
  }
  if (!isPlainObject(loaded)) {
    throw new Error(`Config ${configPath} must export an object (module.exports = { servers, tasks })`);
  }
  return loaded as Partial<DeliveryOptions>;
};

export const loadConfig = (
  explicitPaths: string[] | undefined,
  { cwd = process.cwd(), homeDir = os.homedir() }: { cwd?: string; homeDir?: string } = {},
): DeliveryOptions => {
  const loaded: Partial<DeliveryOptions>[] = [];

  for (const source of resolveConfigSources(explicitPaths, cwd, homeDir)) {
    if (!fs.existsSync(source.path)) {
      if (source.required) {
        throw new Error(`Config file not found: ${source.path}`);
      }
      continue;
    }
    loaded.push(loadConfigFile(source.path));
  }

  if (!loaded.length) {
    throw new Error('Config not found');
  }

  const config = dropNullEntries(mergeConfigs(...loaded));

  const validationResult = validateConfig(config);
  validationResult.warnings.forEach(({ property, message }) => {
    console.warn(`\x1b[33m  ⚠ config: ${property}: ${message}\x1b[0m`);
  });
  if (!validationResult.valid) {
    throw new Error(`Wrong config:\n${formatValidationErrors(validationResult.errors)}`);
  }

  return config;
};
