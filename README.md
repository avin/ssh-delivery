# ssh-delivery

Uploads the contents of a local directory to a remote server over SSH (SFTP). The server can be reached directly or
through a chain of gateway servers.

## Installation

Requires Node.js 18 or later.

```sh
npm install -g ssh-delivery
```

The package installs two equivalent commands: `delivery` and `d`.

## Quick start

1. Create `delivery.config.js` in the project directory:

   ```js
   module.exports = {
     servers: {
       web: {
         host: 'myweb.com',
         username: 'deploy',
       },
     },
     tasks: {
       deploy: {
         before: { run: ['npm run build'] },
         src: { path: './build' },
         dst: { server: 'web', path: '/var/www/html' },
       },
     },
   };
   ```

   The server has no password in the config: it authenticates with a key from SSH agent (see
   [Authentication](#authentication)).

2. Run the task:

   ```sh
   delivery deploy
   ```

## Command line

```
delivery <task> [-c <config file>]...
```

| Argument         | Description                                                                                                                                                                |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `<task>`         | Task name from the `tasks` section.                                                                                                                                        |
| `-c`, `--config` | Path to a config file. Can be repeated: `-c servers.js -c tasks.js`. When set, the default config files in the current directory are not read. A missing file is an error. |

Each `-c` takes one file, so options and the task name can go in any order: `delivery -c servers.js deploy`. Unknown
options and more than one task name are errors.

Exit codes: `0` — success, `1` — error, `130` — interrupted with Ctrl+C, `143` — terminated with SIGTERM. When
interrupted, the program deletes the partially uploaded archive on the server, closes the SSH connection and deletes
the local temporary archive.

## Config files

A config file is a JavaScript module that exports an object. You can use `require`, `process.env` and any Node.js
code in it.

Files are read in this order:

1. Files with default names in the home directory (`~`).
2. Files with default names in the current directory, or the files passed with `-c`.

Default names, in reading order: `.deliveryrc`, `.deliveryrc.js`, `.deliveryrc.cjs`, `.delivery.config.js`,
`delivery.config.js`, `.delivery.config.cjs`, `delivery.config.cjs`.

All found files are deeply merged; a value from a later file overrides the same value from an earlier one. Arrays
(for example `before.run`) are not merged: an array from a later file replaces the whole array. At least one file must
exist.

A config can also be an ES module compiled to CommonJS (`exports.default = {...}`). A value of `null` means the option
is not set, the same as a missing key; `servers.<name>: null` or `tasks.<name>: null` removes a server or a task
defined in an earlier file. Unknown option names (for example a typo such as `umsak`) are reported as
warnings and ignored; for servers, only names that differ from a known option by letter case are reported, because
other server options are passed to ssh2.

This lets you describe servers once in `~/.deliveryrc.js` and keep only tasks in project configs:

```js
// ~/.deliveryrc.js
module.exports = {
  servers: {
    web: { host: 'myweb.com', username: 'deploy' },
  },
};
```

```js
// <project>/delivery.config.js
module.exports = {
  tasks: {
    deploy: {
      src: { path: './build' },
      dst: { server: 'web', path: '/var/www/html' },
    },
  },
};
```

## Config reference

### Top-level options

| Option               | Type                   | Default  | Description                                                                                                  |
| -------------------- | ---------------------- | -------- | ------------------------------------------------------------------------------------------------------------ |
| `servers`            | object                 | —        | Servers. Key is the server name used in `via` and `dst.server`. See [Server options](#server-options).       |
| `tasks`              | object                 | —        | Tasks. Key is the task name passed on the command line. See [Task options](#task-options).                   |
| `agent`              | string \| `false`      | auto     | SSH agent for all servers. See [Choosing the SSH agent](#choosing-the-ssh-agent).                            |
| `hostKeyCheck`       | `'warn'` \| `'strict'` | `'warn'` | What to do with servers that have no `hostFingerprint`. See [Host key verification](#host-key-verification). |
| `allowPlainPassword` | boolean                | `false`  | `true` disables warnings about passwords in the config.                                                      |
| `uploadTuning`       | object                 | —        | Upload chunk size. See [Upload tuning](#upload-tuning).                                                      |
| `umask`              | string                 | `'0000'` | umask for files unpacked on the servers. See [File permissions](#file-permissions).                          |

`agent`, `hostKeyCheck`, `allowPlainPassword` and `umask` can also be set for a single server; the server value
overrides the top-level one.

### Server options

| Option               | Type                   | Default           | Description                                                                                                           |
| -------------------- | ---------------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------- |
| `host`               | string                 | —                 | **Required.** Host name or IP address.                                                                                |
| `port`               | number                 | `22`              | SSH port.                                                                                                             |
| `username`           | string                 | —                 | **Required** for the destination server. A gateway server without `username` uses the name of the local user.         |
| `via`                | string                 | —                 | Name of the gateway server to connect through. See [Server chains](#server-chains).                                   |
| `agent`              | string \| `false`      | top-level `agent` | SSH agent for this server. See [Choosing the SSH agent](#choosing-the-ssh-agent).                                     |
| `password`           | string                 | —                 | Password.                                                                                                             |
| `passwordCommand`    | string                 | —                 | Command that prints the password. See [Password from a password manager](#password-from-a-password-manager).          |
| `privateKey`         | string \| Buffer       | —                 | Private key **contents** (not a path), for example `fs.readFileSync('/home/me/.ssh/id_ed25519')`. A path is an error. |
| `passphrase`         | string                 | —                 | Passphrase for an encrypted `privateKey`.                                                                             |
| `hostFingerprint`    | string                 | —                 | Expected host key fingerprint, format `SHA256:<43 characters>`. See [Host key verification](#host-key-verification).  |
| `hostKeyCheck`       | `'warn'` \| `'strict'` | top-level value   | Overrides the top-level `hostKeyCheck` for this server.                                                               |
| `allowPlainPassword` | boolean                | top-level value   | `true` disables warnings about `password`, `passphrase` and `socksProxyPassword` of this server.                      |
| `umask`              | string                 | top-level `umask` | umask for files unpacked on this server. See [File permissions](#file-permissions).                                   |
| `socksProxyHost`     | string                 | —                 | SOCKS5 proxy host. See [SOCKS5 proxy](#socks5-proxy).                                                                 |
| `socksProxyPort`     | number                 | —                 | SOCKS5 proxy port.                                                                                                    |
| `socksProxyUsername` | string                 | —                 | SOCKS5 proxy user name, if the proxy requires authentication.                                                         |
| `socksProxyPassword` | string                 | —                 | SOCKS5 proxy password.                                                                                                |

Other options of the [ssh2 `connect` method](https://github.com/mscdex/ssh2#client-methods) are passed to it as is,
for example `readyTimeout` (connection timeout in milliseconds, default `20000`), `keepaliveCountMax`, `algorithms`,
`tryKeyboard`. The program sets `hostVerifier` and `sock` itself, so values of these options (and `hostHash`) from the
config are ignored.

If the server has `password` or `passwordCommand`, `tryKeyboard` defaults to `true`, and the program answers the
keyboard-interactive prompt with the password: some servers accept a password only this way (PAM with
`PasswordAuthentication no`).

`keepaliveInterval` defaults to `15000` (unlike ssh2, where keepalive is off): a connection that silently drops, for
example when a VPN reconnects, fails the task in about a minute instead of hanging it. Set `keepaliveInterval: 0` to
turn keepalive off.

### Task options

| Option       | Type               | Description                                                                                                                              |
| ------------ | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `src.path`   | string             | **Required.** Local directory whose contents are uploaded, or a single file. Relative paths are resolved from the current directory.     |
| `dst.server` | string             | **Required.** Name of the destination server from `servers`.                                                                             |
| `dst.path`   | string             | **Required.** Directory on the server. Created if it does not exist. `~/` at the start means the home directory of the user.             |
| `dst.umask`  | string             | umask for files unpacked by this task. Overrides `umask` of the server and the top-level one. See [File permissions](#file-permissions). |
| `before.run` | string \| string[] | Local commands to run before the upload.                                                                                                 |
| `after.run`  | string \| string[] | Local commands to run after the upload.                                                                                                  |

Commands in `before.run` and `after.run` run on the local machine, in the current directory, one after another,
through the system shell (`cmd.exe` on Windows, `/bin/sh` elsewhere). Quotes, pipes, redirects and `&&` work as in that
shell, and commands such as `npm` work on Windows too. If a command exits with a non-zero code, the task stops.

### Upload tuning

| Option                                 | Type   | Default | Description                                                       |
| -------------------------------------- | ------ | ------- | ----------------------------------------------------------------- |
| `uploadTuning.writeHighWaterMarkBytes` | number | `32768` | SFTP upload chunk size in bytes.                                  |
| `uploadTuning.readHighWaterMarkBytes`  | number | `32768` | Used as the chunk size when `writeHighWaterMarkBytes` is not set. |

Values must be positive numbers; other values are ignored. Lower the chunk size (for example to `16384` or `8192`) if
uploads stall or break on an unstable link, such as a VPN with packet loss or MTU problems. Smaller chunks reduce
upload speed.

## Authentication

### Methods

A server can authenticate with:

- **SSH agent** — the agent keeps your private keys and signs login requests. Keys are not stored in the config and
  are not sent to the server. This is the recommended method.
- **`password`**, or **`passwordCommand`** that gets the password from a password manager.
- **`privateKey`** (with `passphrase` if the key is encrypted).

If several methods are available for a server, they are tried in this order: `password`, `privateKey`, SSH agent,
keyboard-interactive with the password.

If `password`, `passphrase` or `socksProxyPassword` is set, the program prints a warning before connecting. To keep a
secret out of the config file, read it from an environment variable: `password: process.env.WEB_SSH_PASSWORD`. To
disable the warning, set `allowPlainPassword: true`.

### Password from a password manager

If a server accepts only a password, keep the password in a password manager and set `passwordCommand` instead of
`password`. The password is not stored in the config, and no warning is printed. `password` and `passwordCommand`
cannot be set together: such a config is an error.

```js
web: {
  host: 'web.example.com',
  username: 'deploy',
  passwordCommand: 'op read op://Infra/web/password',
},
```

Commands of some password managers:

| Password manager                  | Command                                       |
| --------------------------------- | --------------------------------------------- |
| 1Password                         | `op read op://<vault>/<item>/password`        |
| Bitwarden (after `bw unlock`)     | `bw get password <item>`                      |
| macOS Keychain                    | `security find-generic-password -s <name> -w` |
| Linux Secret Service (GNOME, KDE) | `secret-tool lookup service <name>`           |

How the command runs:

- Through the system shell, like `before.run`.
- Before the commands from `before.run`, so the password manager asks for confirmation at the start of the task, not
  after the build.
- Only for the servers the task connects to (the destination server and its gateways), once per server.
- The password is the output of the command without the final line break. Other spaces are kept.
- The command can ask for a master password or confirmation in the terminal: the program reads only its output.
- If the command exits with a non-zero code or prints nothing, the task stops. The output of the command never appears
  in error messages.

If the server rejects the password, check it with the same command in the terminal.

### Choosing the SSH agent

For each server, the agent is chosen by the first matching rule:

1. `agent` of the server is set — this value is used.
2. Top-level `agent` is set — this value is used.
3. The server has `password`, `passwordCommand` or `privateKey` — the agent is not used.
4. The `SSH_AUTH_SOCK` environment variable is set — its value is used.
5. On Windows — `\\.\pipe\openssh-ssh-agent`.
6. Otherwise the agent is not used.

`agent` values:

| Value                   | Meaning                                                             |
| ----------------------- | ------------------------------------------------------------------- |
| `false`                 | Do not use the agent.                                               |
| `'\\\\.\\pipe\\<name>'` | Windows named pipe, for example `'\\\\.\\pipe\\openssh-ssh-agent'`. |
| `'/path/to/agent.sock'` | Unix socket of the agent (Linux, macOS).                            |
| `'pageant'`             | PuTTY Pageant (Windows).                                            |

In a JavaScript string, each backslash of a pipe name is written twice.

### Setting up the SSH agent

Choose one agent:

- **Bitwarden or 1Password desktop app.** Enable the SSH agent in the app settings, add or import your SSH key to the
  vault and, if the app has such a setting, turn on confirmation of each key use. On Windows the app listens on `\\.\pipe\openssh-ssh-agent`, so stop
  the built-in `OpenSSH Authentication Agent` service: it uses the same pipe. The app must be running and unlocked
  during the upload.
- **OpenSSH agent on Windows.** In PowerShell as administrator:

  ```powershell
  Set-Service ssh-agent -StartupType Automatic
  Start-Service ssh-agent
  ```

  Then add the key without administrator rights:

  ```powershell
  C:\Windows\System32\OpenSSH\ssh-add.exe $HOME\.ssh\id_ed25519
  ```

  Use this exact `ssh-add`: the one from Git for Windows works with a different agent.

- **OpenSSH agent on Linux and macOS.** Usually already running and available through `SSH_AUTH_SOCK`. Add the key
  with `ssh-add`.
- **Hardware key** (YubiKey or another FIDO2 key). Create a key with `ssh-keygen -t ed25519-sk` and add it to any of
  the agents above. The private key never leaves the device, and each login requires touching it.

If `SSH_AUTH_SOCK` is set in your environment (for example, by Git Bash), the program uses it instead of the Windows
pipe. Set `agent` explicitly to choose the agent.

Then add your public key to `~/.ssh/authorized_keys` of the user on **every** server you connect to, including
gateway servers. Check the login with `ssh deploy@myweb.com`.

## Host key verification

Each server proves its identity with a host key. The program compares the key fingerprint with `hostFingerprint` from
the config:

- Fingerprint matches — the connection continues.
- Fingerprint does not match — the connection is refused with an error showing the expected and the received
  fingerprint.
- `hostFingerprint` is not set — with `hostKeyCheck: 'warn'` the program connects and prints the received fingerprint;
  with `hostKeyCheck: 'strict'` it refuses to connect.

To get the fingerprint, run on the server:

```sh
ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub
```

or on your machine (replace the port and host):

```sh
ssh-keyscan -p 22 myweb.com | ssh-keygen -lf -
```

Take the `SHA256:...` value from the line with the key type the server uses (`ED25519` in most cases). You can also
copy it from the warning the program prints on the first connection, if you trust the network at that moment.

```js
web: {
  host: 'myweb.com',
  username: 'deploy',
  hostFingerprint: 'SHA256:2nO0aGfXv6pQe3cXbS8XHnZr0r1qJpQm3iYkL0w5d9E',
},
```

## Server chains

If the destination server is reachable only through another server, set `via` to the name of that server. Chains can
be of any length:

```js
module.exports = {
  servers: {
    gate: {
      host: 'gate.example.com',
      username: 'deploy',
    },
    inner: {
      host: '10.0.0.5', // address as seen from gate
      username: 'deploy',
      via: 'gate',
    },
    web: {
      host: '10.0.1.10', // address as seen from inner
      port: 2222,
      username: 'deploy',
      via: 'inner',
    },
  },
};
```

All SSH connections are made from your machine; a gateway only forwards a TCP connection to the next server. The
forwarded connection is used directly, without opening a local port, so other programs on your machine cannot use it.
So:

- each server in the chain authenticates on its own, with its own options;
- the SSH agent works for every server, agent forwarding is not needed;
- a gateway must allow TCP forwarding (`AllowTcpForwarding yes` in `sshd_config`, which is the default).

A gateway does not need SFTP or any shell commands. To limit what your key can do on a gateway, add options to its
line in `~/.ssh/authorized_keys` there:

```
restrict,port-forwarding,permitopen="10.0.0.5:22" ssh-ed25519 AAAA... me@laptop
```

## SOCKS5 proxy

The connection to a server can go through a SOCKS5 proxy:

```js
gate: {
  host: 'gate.example.com',
  username: 'deploy',
  socksProxyHost: '127.0.0.1',
  socksProxyPort: 1080,
  socksProxyUsername: 'proxyUser', // if the proxy requires authentication
  socksProxyPassword: process.env.SOCKS_PASSWORD,
},
```

The proxy can be set only on the first server of a chain (the server without `via`); on other servers it is a config
error. For servers after the first one, the connection already goes through the gateways.

## How a task runs

1. `passwordCommand` of the destination server and its gateways runs, if set.
2. Commands from `before.run` run locally.
3. The contents of `src.path` are packed into a temporary `.tgz` archive in the temporary directory of the OS. An
   empty source directory is an error, reported before connecting to the server.
4. The program connects to the destination server (through the chain, if `via` is set).
5. The archive is uploaded over SFTP to `/tmp` on the server under a random name. The file is created new, with
   permissions `0600` set at creation, before any data is written. If the upload fails, the partial archive is deleted
   from the server.
6. On the server, with the `dst.umask` umask, the archive is unpacked into a temporary directory, its contents are
   copied into `dst.path`, and the contents of `dst.path` are listed. The temporary files on the server are deleted
   whether the step succeeds or fails; if the server does not run the unpack command at all, the archive is deleted
   over SFTP. If any command of this step fails, the task fails.
7. The connection is closed, the local archive is deleted.
8. Commands from `after.run` run locally.

All files are copied, including hidden ones (names starting with `.`). Files in `dst.path` are overwritten by files
with the same names. Files that exist in `dst.path` but not in `src.path` are kept. New files get the permissions of
the local files limited by `dst.umask`; permissions of existing files are not changed.

The temporary archives (local and on the server) and the temporary directory the archive is unpacked into are
accessible only to their owner, whatever `dst.umask` is: other users of the server can neither read the files while
they are in `/tmp` nor add their own files to the upload.

The destination server must support SFTP and have `sh` with `mkdir`, `tar`, `cp` and `rm`, and the user must be able
to write to `/tmp` and `dst.path`. The program runs the command `sh -s` and passes the unpack script to its input, so
the login shell of the user (bash, zsh, fish, csh) does not matter.

## File permissions

Files and directories created on the server get the permissions of the local files, limited by the umask. The umask
is chosen by the first rule that is set:

1. `dst.umask` of the task.
2. `umask` of the destination server.
3. Top-level `umask`.
4. `'0000'`.

With the default `'0000'` the permissions of the local files are kept as is. Files uploaded from Windows have
permissions `0666` (directories `0777`), so everyone on the server can read and overwrite them, and other users can
update them later. On Linux and macOS files usually have `0644`; to make them writable by everyone, `chmod` them
before the upload. Directories from `dst.path` that do not exist yet are created with `0777` minus the umask. To allow writing only to the owner, set `'022'`; to keep write access for the group, set `'002'`:

```js
module.exports = {
  umask: '022', // for all servers
  servers: {
    shared: { host: 'shared.example.com', username: 'deploy', umask: '0000' }, // for this server
  },
};
```

## Error messages

| Message                                               | What to do                                                                                                                                                            |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SSH agent is not available at ...`                   | Start the agent, or set `agent` to the correct socket or pipe.                                                                                                        |
| `SSH agent at ... has no keys`                        | Add a key to the agent (`ssh-add` or the password manager).                                                                                                           |
| `the server rejected all N key(s) from SSH agent`     | Add your public key to `~/.ssh/authorized_keys` of `username` on the server named in the message.                                                                     |
| `password was rejected or password login is disabled` | Check `password`. The server may allow key login only.                                                                                                                |
| `the password from passwordCommand was rejected`      | Run the command in the terminal and check its output. The server may allow key login only.                                                                            |
| `passwordCommand failed with exit code N`             | The command from `passwordCommand` of the server named in the message failed. Its error output is printed above.                                                      |
| `passwordCommand printed an empty password`           | The command printed nothing. Check the item name in the password manager.                                                                                             |
| `the server rejected privateKey`                      | Check `privateKey`, `passphrase` and `authorized_keys` on the server.                                                                                                 |
| `SSH agent is disabled for this server ...`           | The server has `agent: false` (or top-level `agent: false`) and no `password`, `passwordCommand` or `privateKey`. Set one of them.                                    |
| `Host key mismatch for server ...`                    | The server presented a different key. If the key was changed on purpose, update `hostFingerprint`. Otherwise do not connect: someone may be impersonating the server. |
| `Host key of server ... is not verified`              | `hostKeyCheck: 'strict'` is set and the server has no `hostFingerprint`. Add it.                                                                                      |
| `the gate could not open a connection to HOST:PORT`   | The gateway named in the message cannot reach the next server. Check `host` and `port` of the next server and `AllowTcpForwarding` on the gateway.                    |
| `via server "..." for server "..." not found`         | `via` names a server that is not in `servers`.                                                                                                                        |
| `via chain of server "..." has a loop`                | Servers refer to each other through `via` in a circle. The message shows the circle.                                                                                  |
| `Unknown task "..."`                                  | No task with this name. The message lists the available tasks.                                                                                                        |
| `Command "..." failed with exit code N`               | A command from `before.run` or `after.run` failed. Its output is printed above.                                                                                       |
| `Source directory ... is empty, nothing to upload`    | `src.path` has no files. Check that the build in `before.run` produced them.                                                                                          |
| `Unpacking the archive on the server failed`          | A command on the server failed (no space, no write permission for `dst.path`, `dst.path` is a file). The server output is printed above.                              |
| `Unpacking ... the account may be restricted to SFTP` | The server did not run the unpack command: the account is limited to SFTP (`ForceCommand internal-sftp`). Use an account with shell access.                           |
| `Server "..." has no username`                        | Set `username` of the destination server.                                                                                                                             |
| `Config not found`                                    | No config file in the home directory, in the current directory, or at the `-c` path.                                                                                  |
| `Config file not found: ...`                          | A file passed with `-c` does not exist.                                                                                                                               |
| `Wrong config`                                        | The config has an invalid value. Each invalid option is listed after the message.                                                                                     |

## Development

```sh
npm install
npm run typecheck
npm run lint
npm test
```

The end-to-end tests start an SSH server inside the test process and need `sh`, `tar` and `cp` (on Windows, from Git
for Windows); without them these tests are skipped.

## License

[MIT](LICENSE)
