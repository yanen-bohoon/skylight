// 可复用性能套件的共享配置与口径工具。正式/冒烟只是同一口径下的不同 counts。
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { createHash } from 'node:crypto';

export const CONFIG_SCHEMA = 'skylight-runtime-perf-config/1';

export function loadConfig(path) {
  const file = resolve(path);
  const config = JSON.parse(readFileSync(file, 'utf8'));
  if (config.schema !== CONFIG_SCHEMA) throw Error(`配置文件 schema 不是 ${CONFIG_SCHEMA}: ${file}`);
  if (!Array.isArray(config.scenarios) || config.scenarios.length === 0) throw Error('配置缺少 scenarios');
  for (const scenario of config.scenarios) {
    if (typeof scenario.name !== 'string' || scenario.name === '') throw Error('scenario.name 必须是非空字符串');
  }
  return { config, file };
}

export function resolveProfile(config, name) {
  const profile = config.profiles?.[name];
  if (profile === undefined) throw Error(`配置没有 profile: ${name}`);
  if (!Array.isArray(profile.counts) || profile.counts.length !== config.scenarios.length) {
    throw Error(`profile ${name} 的 counts 数量必须等于 scenarios 数量`);
  }
  const scenarios = config.scenarios.map((scenario, index) => {
    const count = profile.counts[index];
    if (!Number.isInteger(count) || count <= 0) throw Error(`profile ${name} 第 ${index + 1} 个 count 非法`);
    return { ...scenario, count };
  });
  const totalLines = scenarios.reduce((total, scenario) => total + scenario.count, 0);
  const extraRecords = (config.flash?.progressSteps ?? 0) + (config.flash?.workflowRecords ?? 0);
  return {
    ...profile,
    name,
    scenarios,
    totalLines,
    extraRecords,
    rawBytes: totalLines * config.input.lineBytes,
    expectedRecords: totalLines + extraRecords,
  };
}

export function inputLine(config, id) {
  const { linePrefix, idWidth, separator, fillerChar, fillerLength, lineEnding } = config.input;
  return `${linePrefix}${String(id).padStart(idWidth, '0')}${separator}${fillerChar.repeat(fillerLength)}${lineEnding}`;
}
export function inputLineNoEol(config, id) {
  return inputLine(config, id).replace(/\r?\n$/, '');
}
export function expectedLines(config, first, count) {
  const lines = [];
  for (let index = 0; index < count; index += 1) lines.push(inputLineNoEol(config, first + index));
  return lines;
}

export function stats(values) {
  const finite = values.filter(value => typeof value === 'number' && Number.isFinite(value));
  if (finite.length === 0) return { n: 0, median: null, min: null, max: null, range: null, values: [] };
  const sorted = [...finite].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
  return { n: finite.length, median, min: sorted[0], max: sorted.at(-1), range: sorted.at(-1) - sorted[0], values: finite };
}
export function nearestRank(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * p) - 1)];
}
export function latencySummary(values) {
  if (values.length === 0) return { n: 0, p50: null, p95: null, min: null, max: null, values: [] };
  return {
    n: values.length,
    p50: nearestRank(values, 0.5),
    p95: nearestRank(values, 0.95),
    min: Math.min(...values),
    max: Math.max(...values),
    values: [...values],
  };
}
export function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}
export function parseArgs(argv = process.argv.slice(2)) {
  const options = {};
  const flags = new Set();
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (!token.startsWith('--')) continue;
    const name = token.slice(2);
    if (index + 1 < argv.length && !argv[index + 1].startsWith('--')) options[name] = argv[index + 1];
    else flags.add(name);
  }
  return { options, flags };
}
export function toolFingerprint(configPath, scriptDirectory, extras = {}) {
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const include = config.fingerprint?.include ?? [];
  const parts = [];
  const configBytes = readFileSync(configPath);
  parts.push({ name: 'runtime-perf.config.json', sha256: sha256(configBytes), bytes: configBytes.length });
  for (const name of include) {
    if (name === 'runtime-perf.config.json') continue;
    const file = join(scriptDirectory, name);
    if (!existsSync(file)) continue;
    const bytes = readFileSync(file);
    parts.push({ name, sha256: sha256(bytes), bytes: bytes.length });
  }
  const env = { ...extras };
  const payload = JSON.stringify({ parts, env });
  return { algorithm: 'sha256(JSON({parts,env}))', sha256: sha256(Buffer.from(payload)), parts, env };
}
export function fileHashes(directory, names) {
  return Object.fromEntries(names.filter(name => existsSync(join(directory, name))).map(name => [name, sha256(readFileSync(join(directory, name)))]));
}
export function listScripts(directory) {
  return readdirSync(directory).filter(name => name.endsWith('.mjs')).sort();
}
export function median(values) {
  const value = stats(values);
  return value.median;
}
export function format(value, digits = 2) {
  return value === null || value === undefined || !Number.isFinite(value) ? '—' : Number(value).toFixed(digits);
}
export function spread(stat) {
  return `${format(stat.median)} [${format(stat.min)}, ${format(stat.max)}] (n=${stat.n})`;
}
export function resolveEvidence(config, { profile = 'formal', override = null } = {}) {
  if (override !== null) return resolve(override);
  return resolve(process.cwd(), profile === 'smoke' ? (config.paths?.smokeEvidence ?? 'deliverables/evidence/runtime-perf/smoke') : (config.paths?.evidence ?? 'deliverables/evidence/runtime-perf'));
}
export function projectRoot() {
  return resolve(dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '../..');
}
