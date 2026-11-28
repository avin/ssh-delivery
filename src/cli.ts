#!/usr/bin/env node

import yargs from 'yargs/yargs';
import { Delivery } from './delivery';
import { loadConfig } from './config';

void (async () => {
  let delivery: Delivery | null = null;
  let isShuttingDown = false;

  const shutdown = async (signal: NodeJS.Signals) => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;

    process.stdout.write(`\n• ${signal} received. Stop delivery...\n`);

    try {
      if (delivery) {
        await delivery.abort();
      }
    } catch (e) {
      console.error('!!!', (e as Error)?.message || e);
    } finally {
      process.exit(signal === 'SIGINT' ? 130 : 143);
    }
  };

  const onSigInt = () => {
    void shutdown('SIGINT');
  };
  const onSigTerm = () => {
    void shutdown('SIGTERM');
  };

  process.once('SIGINT', onSigInt);
  process.once('SIGTERM', onSigTerm);

  try {
    const argv = await yargs(process.argv.slice(2))
      .scriptName('delivery')
      .usage('Usage: $0 <task> [-c <config file>]...')
      .option('config', {
        alias: 'c',
        type: 'string',
        array: true,
        // Один файл на флаг: иначе в `delivery -c a.js deploy` имя задачи считалось бы вторым конфигом
        nargs: 1,
        description: 'Config file (can be repeated). Default config files in the current directory are not read then',
      })
      // Имя задачи - строка: `007` или `1e3` не должны превращаться в числа
      .parserConfiguration({ 'parse-positional-numbers': false })
      // Опечатка в опции (например, --confg) не должна молча игнорироваться
      .strictOptions()
      .help()
      .version().argv;

    if (argv._.length > 1) {
      throw new Error(
        `Only one task can be run at a time, got: ${argv._.map(String).join(', ')}. ` +
          `Usage: delivery <task> [-c <config file>]...`,
      );
    }

    const config = loadConfig(argv.config);

    const taskName = argv._[0] === undefined ? '' : String(argv._[0]);
    if (!taskName) {
      const tasks = Object.keys(config.tasks);
      throw new Error(
        `Task name is required. Usage: delivery <task> [-c <config file>]...` +
          (tasks.length ? `\n    Available tasks: ${tasks.join(', ')}` : ''),
      );
    }

    delivery = new Delivery(config);
    await delivery.run(taskName);
    console.info('\n• Delivery successfully done!\n');
    process.exitCode = 0;
  } catch (e) {
    if (!isShuttingDown) {
      console.error('!!!', (e as Error)?.message || e);
      process.exitCode = 1;
    }
  } finally {
    process.removeListener('SIGINT', onSigInt);
    process.removeListener('SIGTERM', onSigTerm);
  }
})();
