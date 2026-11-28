import { ConnectConfig } from 'ssh2';

export type UploadTuningOptions = {
  // Local file read stream highWaterMark (bytes)
  readHighWaterMarkBytes?: number;
  // Remote SFTP write stream highWaterMark (bytes)
  writeHighWaterMarkBytes?: number;
};

// 'warn' - connect to servers without hostFingerprint with a warning
// 'strict' - refuse to connect to servers without hostFingerprint
export type HostKeyCheckMode = 'warn' | 'strict';

// Connection settings that can be set globally and overridden per server
export type ConnectionDefaults = {
  // Path to SSH agent socket / Windows named pipe, or false to disable the agent.
  // Auto-detected when omitted: SSH_AUTH_SOCK, then \.\pipe\openssh-ssh-agent on Windows.
  agent?: string | false;
  // Do not warn about passwords stored in config
  allowPlainPassword?: boolean;
  hostKeyCheck?: HostKeyCheckMode;
};

// Unpacking settings that can be set globally, per server and per task (dst.umask)
export type UnpackDefaults = {
  // umask for unpacking on the server, octal string. Default: '0000' (files writable by everyone)
  umask?: string;
};

export type ServerOptions = Omit<ConnectConfig, 'agent'> &
  ConnectionDefaults &
  UnpackDefaults & {
    name: string;
    via?: string;
    // Expected host key fingerprint as printed by `ssh-keygen -lf`, e.g. SHA256:abc...
    hostFingerprint?: string;
    // Shell command that prints the password to stdout, e.g. 'op read op://Infra/web/password'.
    // Runs once per run, only for servers the task connects to. Cannot be set together with password.
    passwordCommand?: string;
    socksProxyHost?: string;
    socksProxyPort?: number;
    socksProxyUsername?: string;
    socksProxyPassword?: string;
  };

export type TaskCommands = {
  // Local shell commands, run one after another
  run?: string | string[];
};

export type TaskOptions = {
  name: string;
  before?: TaskCommands;
  after?: TaskCommands;
  src: {
    // Local directory (its contents are uploaded) or a single file
    path: string;
  };
  dst: {
    server: string;
    path: string;
    // Overrides umask of the server and the top-level umask
    umask?: string;
  };
};

export type DeliveryOptions = ConnectionDefaults &
  UnpackDefaults & {
    uploadTuning?: UploadTuningOptions;
    servers: Record<string, ServerOptions>;
    tasks: Record<string, TaskOptions>;
  };
