/**
 * L0：Host 自动判定的共享动作/影响词表（零人工审批）。
 *
 * 只声明影响类别与作用范围；决定权来自项目令牌作用域、真实目标绑定、有效期与撤权记录，
 * 不来自请求体自报字段或外部软件无签名的「允许」点击。
 */
export const GRANT_SCOPES = Object.freeze(['device']);
export const GRANT_IMPACTS = Object.freeze(['read', 'write', 'control', 'pause', 'reset', 'power', 'connect', 'capture', 'step', 'breakpoint', 'watchpoint', 'trace', 'experiment']);

/** Host 自动判定允许的动作 → 影响集合；动作与影响不可由请求体自报扩张。 */
export const ACTION_IMPACTS = Object.freeze({
  connect: ['control'],
  capture: ['capture'],
  halt: ['control'],
  resume: ['control'],
  reset: ['reset'],
  step: ['step'],
  breakpoint: ['breakpoint'],
  watchpoint: ['watchpoint'],
  inspect: ['read'],
  trace: ['trace'],
  experiment: ['experiment'],
  cleanup: ['control'],
  flash: ['write'],
  'bench.bind': ['write'],
  'bench.unbind': ['write'],
  probe: ['read'],
  'flash:hard-reset': ['write', 'reset'],
  erase: ['write'],
  // Optional logic analyzer tools (item 326): session/capture control and reads
  // stay inside the same Host authorization vocabulary.
  logic: ['read', 'control'],
  // Low-power analyzer tools (item 321): open/telemetry control, output power,
  // and read/events all stay inside the same Host authorization vocabulary.
  power: ['read', 'control', 'power'],
});
