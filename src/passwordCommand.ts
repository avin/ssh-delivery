import { ChildProcess, spawn } from 'child_process';

/**
 * Выполнить passwordCommand сервера в системном shell и вернуть пароль из её stdout.
 * stdin и stderr остаются у терминала: менеджер паролей может спросить мастер-пароль или подтверждение.
 * Убирается только завершающий перевод строки: пробелы на конце могут быть частью пароля.
 * Вывод команды не попадает в сообщения об ошибках.
 */
export const runPasswordCommand = (
  serverName: string,
  command: string,
  onSpawn: (proc: ChildProcess) => void = () => undefined,
): Promise<string> =>
  new Promise((resolve, reject) => {
    const where = `server "${serverName}": passwordCommand`;
    const proc = spawn(command, { shell: true, stdio: ['inherit', 'pipe', 'inherit'] });
    onSpawn(proc);

    const chunks: Buffer[] = [];
    proc.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk));
    proc.once('error', (error) => {
      reject(new Error(`${where} could not be started: ${error.message}`));
    });
    // close, а не exit: к этому моменту stdout прочитан полностью
    proc.once('close', (code, signal) => {
      if (code !== 0) {
        const reason = code !== null ? `exit code ${code}` : `signal ${String(signal)}`;
        reject(new Error(`${where} failed with ${reason}`));
        return;
      }
      const password = Buffer.concat(chunks)
        .toString('utf8')
        .replace(/\r?\n$/, '');
      if (!password.length) {
        reject(new Error(`${where} printed an empty password`));
        return;
      }
      resolve(password);
    });
  });
