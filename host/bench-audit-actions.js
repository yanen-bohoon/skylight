// item 346 P3 bench audit action names (L0 pure data; separate file keeps P1 bench-contract exports frozen).
export const BENCH_LIST_AUDIT_ACTION = 'bench.list';
export const BENCH_RESOLVE_AUDIT_ACTION = 'bench.resolve';
export const BENCH_IDENTIFY_AUDIT_ACTION = 'bench.identify';
export const BENCH_AUDIT_ACTION_LIST = Object.freeze([
  BENCH_LIST_AUDIT_ACTION, BENCH_RESOLVE_AUDIT_ACTION, BENCH_IDENTIFY_AUDIT_ACTION,
  'bench.bind', 'bench.unbind', 'bench.legacy',
]);
export const benchAuditAction = (tool) => BENCH_AUDIT_ACTION_LIST.find((action) => action.replace('.', '_') === tool)
  ?? BENCH_LIST_AUDIT_ACTION;
