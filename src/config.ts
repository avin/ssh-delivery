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

  // Если текущий каталог - домашний, не читаем один файл дважды
  const seen = new Set<string>();
  return sources.filter(({ path: p }) => {
    const key = process.platform === 'win32' ? p.toLowerCase() : p;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
};

const loadConfigFile = (configPath: string): Partial<DeliveryOptions> => {
  try {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
    const loaded = require(configPath);
    return loaded as Partial<DeliveryOptions>;
  } catch (error) {
    throw new Error(`Failed to load config ${configPath}: ${(error as Error)?.message || String(error)}`);
  }
};

export const loadConfig = (explicitPaths: string[] | undefined): DeliveryOptions => {
  const loaded: Partial<DeliveryOptions>[] = [];

  for (const source of resolveConfigSources(explicitPaths)) {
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

  const config = mergeConfigs(...loaded);

  const validationResult = validateConfig(config);
  if (!validationResult.valid) {
    throw new Error(`Wrong config:\n${formatValidationErrors(validationResult.errors)}`);
  }

  return config;
};
