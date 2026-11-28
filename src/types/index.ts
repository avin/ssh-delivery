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

export type ServerOptions = Omit<ConnectConfig, 'agent'> &
  ConnectionDefaults & {
    name: string;
    via?: string;
    // Expected host key fingerprint as printed by `ssh-keygen -lf`, e.g. SHA256:abc...
    hostFingerprint?: string;
    socksProxyHost?: string;
    socksProxyPort?: number;
    socksProxyUsername?: string;
    socksProxyPassword?: string;
  };

export type TaskOptions = {
  name: string;
  before?: {
    run: string[];
  };
  after?: {
    run: string[];
  };
  src: {
    path: string;
  };
  dst: {
    server: string;
    path: string;
  };
};

export type DeliveryOptions = ConnectionDefaults & {
  uploadTuning?: UploadTuningOptions;
  servers: Record<string, ServerOptions>;
  tasks: Record<string, TaskOptions>;
};
