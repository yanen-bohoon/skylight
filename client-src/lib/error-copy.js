// Error presentation copy for the panel.
//
// Maps a Host error code to the title/body translation keys and the action the
// banner offers. This is presentation data only: the codes themselves belong
// to host/operation-result.js and host/ssh-failure.js.

export const CONNECTION_ERROR_INFO = Object.freeze({
  'port/busy': { title: 'errorPortBusyTitle', body: 'errorPortBusyBody', action: 'retry' },
  'port/not-found': { title: 'errorPortNotFoundTitle', body: 'errorPortNotFoundBody', action: 'refresh' },
  'port/driver-missing': { title: 'errorDriverMissingTitle', body: 'errorDriverMissingBody', action: 'refresh' },
  'port/unsupported': { title: 'errorUnsupportedTitle', body: 'errorUnsupportedBody', action: 'retry' },
  'port/open-failed': { title: 'errorOpenFailedTitle', body: 'errorOpenFailedBody', action: 'retry' },
  'session/open-failed': { title: 'errorOpenFailedTitle', body: 'errorOpenFailedBody', action: 'retry' },
  'serialLog/session-open-failed': { title: 'errorOpenFailedTitle', body: 'errorOpenFailedBody', action: 'retry' },
  'session/close-failed': { title: 'errorCloseFailedTitle', body: 'errorCloseFailedBody', action: 'retry' },
  'serialLog/session-close-failed': { title: 'errorCloseFailedTitle', body: 'errorCloseFailedBody', action: 'retry' },
  // 关闭超时不是「打不开」。两种持有者（驱动 / 读端子进程）各有一个 code：
  // 这张表只按 code 取文案，没有 cause 通道，共用一个 code 就等于让子进程
  // 去讲驱动的话。文案与 host/operation-result.js 的 OPERATION_ERROR_COPY 同句。
  'session/close-timeout': { title: 'errorCloseTimeoutTitle', body: 'errorCloseTimeoutBody', action: 'retry' },
  'session/worker-close-timeout': { title: 'errorWorkerCloseTimeoutTitle', body: 'errorWorkerCloseTimeoutBody', action: 'retry' },
  'serialLog/stream-error': { title: 'errorStreamTitle', body: 'errorStreamBody', action: 'retry' },
  'session/closed': { title: 'errorSessionClosedTitle', body: 'errorSessionClosedBody', action: 'retry' },
  'stream/overflow': { title: 'errorOverflowTitle', body: 'errorOverflowBody', action: 'retry' },
  'reconnect/timeout': { title: 'errorReconnectTimeoutTitle', body: 'errorReconnectTimeoutBody', action: 'retry' },
  'device/offline': { title: 'errorDeviceOfflineTitle', body: 'errorDeviceOfflineBody', action: 'retry' },
  'device/timeout': { title: 'errorDeviceTimeoutTitle', body: 'errorDeviceTimeoutBody', action: 'retry' },
  'device/ambiguous': { title: 'errorAmbiguousTitle', body: 'errorAmbiguousBody', action: 'refresh' },
  'device/stable-id-required': { title: 'errorStableIdTitle', body: 'errorStableIdBody', action: 'refresh' },
  'ssh/validation-failed': { title: 'sshInvalidTitle', body: 'sshInvalidBody', action: 'retry' },
  'serialLog/ssh-invalid': { title: 'sshInvalidTitle', body: 'sshInvalidBody', action: 'retry' },
  'ssh/terminal-open-failed': { title: 'sshOpenFailedTitle', body: 'sshOpenFailedBody', action: 'retry' },
  'serialLog/ssh-open-failed': { title: 'sshOpenFailedTitle', body: 'sshOpenFailedBody', action: 'retry' },
  'serialLog/ssh-unavailable': { title: 'sshUnavailableTitle', body: 'sshUnavailableBody', action: 'retry' },
  'ssh/auth-failed': { title: 'sshAuthFailedTitle', body: 'sshAuthFailedBody', action: 'retry' },
  'ssh/host-not-found': { title: 'sshHostNotFoundTitle', body: 'sshHostNotFoundBody', action: 'retry' },
  'ssh/connection-failed': { title: 'sshConnectionFailedTitle', body: 'sshConnectionFailedBody', action: 'retry' },
  'ssh/spawn-failed': { title: 'sshSpawnFailedTitle', body: 'sshSpawnFailedBody', action: 'retry' },
  'ssh/key-not-authorized': { title: 'sshKeyNotAuthorizedTitle', body: 'sshKeyNotAuthorizedBody', action: 'repair' },
  'ssh/key-missing': { title: 'sshKeyNotAuthorizedTitle', body: 'sshKeyNotAuthorizedBody', action: 'repair' },
  'ssh/bootstrap-blocked': { title: 'sshBootstrapBlockedTitle', body: 'sshBootstrapBlockedBody', action: 'close' },
  'terminal/command-blocked': { title: 'errorCommandBlockedTitle', body: 'errorCommandBlockedBody', action: 'retry' },
  'ssh/host-key-verification-failed': { title: 'sshHostKeyFailedTitle', body: 'sshHostKeyFailedBody', action: 'retry' },
  'ssh/profile-not-found': { title: 'sshOpenFailedTitle', body: 'sshOpenFailedBody', action: 'retry' },
  'ssh/bootstrap-cancelled': { title: 'sshOpenFailedTitle', body: 'sshOpenFailedBody', action: 'retry' },
  // 落盘与清理：这些码过去被降级成 session/* 兜底，现在原样透出，必须自带文案。
  'logs/drain-timeout': { title: 'errorLogDrainTimeoutTitle', body: 'errorLogDrainTimeoutBody', action: 'retry' },
  'logs/delete-failed': { title: 'errorLogDeleteFailedTitle', body: 'errorLogDeleteFailedBody', action: 'refresh' },
  'logs/read': { title: 'errorLogReadFailedTitle', body: 'errorLogReadFailedBody', action: 'retry' },
  'logs/sessions': { title: 'errorLogSessionsFailedTitle', body: 'errorLogSessionsFailedBody', action: 'refresh' },
  // 主机进程与准入。其余 host/* 码走通用 code · message 展示，不在这里单列。
  'host/shutting-down': { title: 'errorHostShuttingDownTitle', body: 'errorHostShuttingDownBody', action: 'retry' },
  'host/unauthorized': { title: 'errorHostUnauthorizedTitle', body: 'errorHostUnauthorizedBody', action: 'retry' },
});

export const DEFAULT_CONNECTION_ERROR = Object.freeze({
  title: 'connectionError',
  body: 'connectionFailed',
  action: 'retry',
});
