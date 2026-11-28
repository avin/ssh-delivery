import { randomBytes } from 'crypto';

/**
 * Непредсказуемое имя временного файла: архив кладётся в общий /tmp на сервере
 */
export const makeRandomFileName = (prefix = 'ssh-delivery') => `${prefix}-${randomBytes(12).toString('hex')}`;

/**
 * Экранировать строку для POSIX shell: результат всегда один аргумент
 */
export const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
