import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import * as path from 'path';

import { caseGroup, CASE_GROUP_ORDER, declaredMethods, exampleLabel, parseCaseSection, parseOperationLabel, type FieldDoc, type OperationDoc, operationSummary, operationTag, STATUS_TEXT, treePathSegments, viewerTreeConfig } from '../catalog';


import { getConfig, normalizeTreeLayout, serversFromEnvPresets } from '../config';
import { dtoRequired } from '../fields/dto-fields';
import { extractPathParams, materializePath, pathParamNames, templatize } from '../path.util';
import { clearWorkerHits, HIT_FILE_PATTERN, type MergeMode, readRunId, readRunMergeMode, type RecordedHit } from '../recorder';
import { getFaviconAssetPath, getFaviconLightAssetPath, getHitsJsonPath, getHtmlPath, getOutDir, getSpecJsonPath, getViewerAssetPath } from '../serve/paths';
import { ensureViewerStoreSeeded } from '../serve/viewer-store';

const METHOD_RANK: Record<string, number> = { get: 0, post: 1, put: 2, patch: 3, delete: 4 };

/** Re-map old/mis-templated hits onto Nest routes (or stronger heuristics). */
function canonicalizeHit(hit: RecordedHit): RecordedHit | null {
  const concrete = hit.path.includes('{') ? materializePath(hit.path, hit.pathParams) : hit.path;
  const nextPath = templatize(concrete, hit.test, hit.method);
  if (!nextPath) return null;

  const pathParams =
    concrete !== nextPath || !hit.pathParams || !Object.keys(hit.pathParams).length
      ? extractPathParams(nextPath, concrete)
      : hit.pathParams;

  return {
    ...hit,
    path: nextPath,
    pathParams: Object.keys(pathParams).length ? pathParams : hit.pathParams,
  };
}

function canonicalizeHits(hits: RecordedHit[]): RecordedHit[] {
  return hits.map(canonicalizeHit).filter((hit): hit is RecordedHit => hit != null);
}

type JsonSchema = {
  type?: string;
  nullable?: boolean;
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  anyOf?: JsonSchema[];
  description?: string;
};

export type Scenario = {
  name: string;
  group: string;
  status: number;
  pathParams?: Record<string, string>;
  query?: Record<string, string>;
  headers?: Record<string, string>;
  reqBody?: unknown;
  resBody?: unknown;
};

export type LastRunMeta = {
  at: string;
  mode: MergeMode;
  testFiles: string[];
  operations: string[];
};

type OpenApiSpec = {
  openapi: string;
  info: Record<string, unknown>;
  servers: unknown[];
  tags: unknown[];
  paths: Record<string, Record<string, unknown>>;
  components: Record<string, unknown>;
  'x-viewer'?: ReturnType<typeof viewerTreeConfig> & { lastRun?: LastRunMeta };
};

export type BuildResult = {
  skipped: boolean;
  reason?: string;
  hits: number;
  operations: number;
  updated: number;
  unchanged: number;
  changed: boolean;
};

function readPackageMeta(): { title: string; version: string; description: string } {
  try {
    const pkg = JSON.parse(readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as {
      name?: string;
      version?: string;
      description?: string;
    };
    const cleanName = pkg.name?.replace(/^@[^/]+\//, '');
    const title = cleanName?.replace(/[-_]/g, ' ').replace(/\b\w/g, (char) => char.toUpperCase()) ?? 'API';
    return {
      title,
      version: pkg.version ?? '0.0.0',
      description: pkg.description || 'Generated from integration test traffic.',
    };
  } catch {
    return { title: 'API', version: '0.0.0', description: 'Generated from observed test execution.' };
  }
}

function specInfo() {
  const pkg = readPackageMeta();
  const custom = getConfig().specInfo?.();
  const workspace = getConfig().workspace;
  const envTitle = process.env.DAXTA_SPEC_TITLE?.trim();
  const envVersion = process.env.DAXTA_SPEC_VERSION?.trim();
  return {
    title: envTitle || custom?.title || pkg.title,
    version: envVersion || custom?.version || pkg.version,
    description: custom?.description ?? pkg.description,
    workspace: envTitle || workspace,
  };
}

function schemeIdFromHeader(headerName: string): string {
  const custom = getConfig().securitySchemeId?.(headerName);
  if (custom) return custom;
  const parts = headerName.replace(/^x-/, '').split('-').filter(Boolean);
  if (!parts.length) return headerName.replace(/[^a-zA-Z0-9]/g, '');
  return (
    parts[0] +
    parts
      .slice(1)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join('')
  );
}

function inferSchema(value: unknown): JsonSchema {
  if (value === null || value === undefined) return { nullable: true };
  if (Array.isArray(value)) return { type: 'array', items: inferSchema(value[0] ?? {}) };
  if (typeof value === 'object') {
    return {
      type: 'object',
      properties: Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, nested]) => [key, inferSchema(nested)])),
    };
  }
  if (typeof value === 'number') return { type: Number.isInteger(value) ? 'integer' : 'number' };
  if (typeof value === 'boolean') return { type: 'boolean' };
  return { type: 'string' };
}

function mergeSchema(left?: JsonSchema, right?: JsonSchema): JsonSchema {
  if (!left) return right ?? {};
  if (!right) return left;

  const leftNullOnly = Boolean(left.nullable && !left.type);
  const rightNullOnly = Boolean(right.nullable && !right.type);
  if (leftNullOnly && rightNullOnly) return { nullable: true };
  if (leftNullOnly) return { ...right, nullable: true };
  if (rightNullOnly) return { ...left, nullable: true };

  if (left.type && right.type && left.type !== right.type) return { anyOf: [left, right] };
  if (left.type === 'object' || right.type === 'object') {
    const keys = new Set([...Object.keys(left.properties ?? {}), ...Object.keys(right.properties ?? {})]);
    const properties: Record<string, JsonSchema> = {};
    for (const key of keys) properties[key] = mergeSchema(left.properties?.[key], right.properties?.[key]);
    return { type: 'object', properties, description: left.description ?? right.description };
  }
  if (left.type === 'array' || right.type === 'array') {
    return { type: 'array', items: mergeSchema(left.items, right.items), description: left.description ?? right.description };
  }
  return { ...left, description: left.description ?? right.description };
}

const TURKISH_ASCII_MAP: Record<string, string> = {
  ç: 'c',
  Ç: 'c',
  ğ: 'g',
  Ğ: 'g',
  ı: 'i',
  İ: 'i',
  ö: 'o',
  Ö: 'o',
  ş: 's',
  Ş: 's',
  ü: 'u',
  Ü: 'u',
};

function slug(value: string, index: number): string {
  const normalized = value.replace(/[çÇğĞıİöÖşŞüÜ]/g, (ch) => TURKISH_ASCII_MAP[ch] ?? ch);
  const base = normalized
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 72);
  return base || `example-${index + 1}`;
}

function valueFingerprint(value: unknown): string {
  try {
    return JSON.stringify(value) ?? 'undefined';
  } catch {
    return Object.prototype.toString.call(value);
  }
}

function putExample(
  store: Record<string, { summary: string; value: unknown; description?: string }>,
  key: string,
  summary: string,
  value: unknown,
) {
  store[key] = { summary, description: summary, value };
}

/** Prefer a stable, human-readable example map key (Postman often displays the key). */
function exampleKeyForHit(hit: RecordedHit, index: number): string {
  const label = exampleLabel(hit);
  const base = slug(label, index);
  return base ? `${base}-${index}` : `example-${index + 1}`;
}

function isSuccessStatus(status: number): boolean {
  return status >= 200 && status < 400;
}

function isUnexpectedCrashHit(hit: RecordedHit): boolean {
  if (hit.status !== 0 && hit.status < 500) return false;
  return !/\b(5\d\d|internal\s+server\s+error)\b/i.test(hit.test ?? '');
}

function testCaseKey(hit: RecordedHit): string {
  return `${hit.testFile ?? ''}::${hit.method} ${hit.path}::${hit.test ?? ''}`;
}

/**
 * Each Jest case contributes one example. Keep its final matching request after
 * filtering setup successes/errors, since a case may call the subject route twice.
 */
function selectHitsForDocs(hits: RecordedHit[]): RecordedHit[] {
  const byTest = new Map<string, RecordedHit[]>();
  const unlabeled: RecordedHit[] = [];
  for (const hit of hits) {
    if (!hit.test) {
      unlabeled.push(hit);
      continue;
    }
    const key = testCaseKey(hit);
    const list = byTest.get(key) ?? [];
    list.push(hit);
    byTest.set(key, list);
  }

  const selected: RecordedHit[] = [...unlabeled];
  for (const group of byTest.values()) {
    const section = parseCaseSection(group[0]?.test);
    let candidates = group;
    if (section === 'semantic' || section === 'invalid' || section === 'omitted' || section === 'auth') {
      const errors = group.filter((hit) => !isSuccessStatus(hit.status));
      if (errors.length) candidates = errors;
    } else if (section === 'positive') {
      const ok = group.filter((hit) => isSuccessStatus(hit.status));
      if (ok.length) candidates = ok;
    }
    selected.push(candidates[candidates.length - 1]);
  }
  return selected;
}

/** `/v1/users/:id` and `/v1/users/{userId}` describe the same route. */
function normalizedPathSegments(pathTemplate: string): string[] {
  return String(pathTemplate)
    .split('?')[0]
    .split('/')
    .filter(Boolean)
    .map((segment) => (segment.startsWith('{') || segment.startsWith(':') ? '*' : segment.toLowerCase()));
}

/**
 * The declared path may omit a global prefix (`/api`) that the recorded URL carries,
 * so a suffix match counts as the same route.
 */
function sameRoute(declaredPath: string, hitPath: string): boolean {
  const declared = normalizedPathSegments(declaredPath);
  const actual = normalizedPathSegments(hitPath);
  if (!declared.length || !actual.length) return true;
  const [shorter, longer] = declared.length <= actual.length ? [declared, actual] : [actual, declared];
  const offset = longer.length - shorter.length;
  // A literal in the title can face a `{param}` in the recorded path (and vice versa)
  // because templating happens after recording.
  return shorter.every((segment, index) => {
    const other = longer[offset + index];
    return segment === other || segment === '*' || other === '*';
  });
}

/**
 * A test documents the endpoint named in its title. Arrange/teardown calls the test
 * makes to *other* endpoints share the same Jest name, so they are filtered out here —
 * otherwise those setup routes show up as their own operations carrying this test's case label.
 */
function isEligibleHit(hit: RecordedHit): boolean {
  if (!hit.test) return false;
  if (isUnexpectedCrashHit(hit)) return false;
  if (getConfig().includeHit?.(hit.method, hit.path, hit.test) === false) return false;
  return true;
}

function hasDeclaredTarget(hit: RecordedHit): boolean {
  if (!hit.test) return false;
  return Boolean(parseOperationLabel(hit.test)?.path);
}

function matchesDeclaredTarget(hit: RecordedHit): boolean {
  if (!hit.test) return false;
  const label = parseOperationLabel(hit.test);
  if (label?.path && !sameRoute(label.path, hit.path)) return false;
  const methods = declaredMethods(hit.test);
  if (!methods) return true;
  return methods.includes(hit.method);
}

const CASE_TAIL_RE =
  /(?:^|\s+)((?:FALSE\s+)?POSITIVE CASES|SEMANTIC ERROR CASES(?:\s*-\s*AUTH)?|INVALID CASES|OMITTED(?: FIELD)? CASES)\b[\s\S]*$/i;

function testInstanceKey(hit: RecordedHit): string {
  return `${hit.testFile ?? ''}::${hit.test ?? ''}`;
}

/**
 * Group all case sections of one suite together while isolating separate test files so
 * untitled `describe('POSITIVE CASES', …)` suites in different files never collide,
 * and mixed-title cases within one `.test.ts` file stay unified under that file.
 */
function suiteKeyForHit(hit: RecordedHit): string | null {
  if (hit.testFile) return hit.testFile;
  const test = hit.test ?? '';
  const hasSection = CASE_TAIL_RE.test(test);
  const prefix = hasSection ? test.replace(CASE_TAIL_RE, '').trim() : '';
  return prefix || null;
}

function routeKey(hit: RecordedHit): string {
  return `${hit.method} ${hit.path}`;
}

/**
 * When the test title does not name a path (or has a stale/typo path that matches zero
 * recorded requests in that suite), infer the endpoint under test: the Act call is the
 * last request an it() makes, so each case votes with its final route and the suite's
 * winner wins. Arrange helpers only appear mid-test, so they lose and stay out of docs.
 */
function subjectRouteBySuite(
  hits: RecordedHit[],
  isAuthoritativeLabel: (hit: RecordedHit) => boolean,
): {
  winners: Map<string, string>;
  finalRouteByTest: Map<string, string>;
} {
  const finalByTest = new Map<string, { hit: RecordedHit; route: string }>();
  for (const hit of hits) {
    if (!hit.test) continue;
    if (isAuthoritativeLabel(hit)) continue;
    finalByTest.set(testInstanceKey(hit), { hit, route: routeKey(hit) });
  }

  const votes = new Map<string, Map<string, number>>();
  const finalRouteByTest = new Map<string, string>();
  for (const [instanceKey, { hit, route }] of finalByTest) {
    finalRouteByTest.set(instanceKey, route);
    const suite = suiteKeyForHit(hit);
    if (!suite) continue;
    const suiteVotes = votes.get(suite) ?? new Map<string, number>();
    suiteVotes.set(route, (suiteVotes.get(route) ?? 0) + 1);
    votes.set(suite, suiteVotes);
  }

  const winners = new Map<string, string>();
  for (const [suite, routes] of votes) {
    const best = [...routes.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))[0];
    if (best) winners.set(suite, best[0]);
  }
  return { winners, finalRouteByTest };
}

/**
 * Filter setup/teardown calls: honor declared title paths/methods when at least one hit
 * in the suite matches them, and fall back to final-call suite voting otherwise.
 */
function primaryHits(hits: RecordedHit[]): RecordedHit[] {
  const eligible = hits.filter(isEligibleHit);
  const suitesWithMatchedLabel = new Set<string>();
  const testsWithMatchedLabel = new Set<string>();

  for (const hit of eligible) {
    if (!hasDeclaredTarget(hit) || !matchesDeclaredTarget(hit)) continue;
    const suite = suiteKeyForHit(hit);
    if (suite) suitesWithMatchedLabel.add(suite);
    testsWithMatchedLabel.add(testInstanceKey(hit));
  }

  const isAuthoritativeLabel = (hit: RecordedHit): boolean => {
    if (!hasDeclaredTarget(hit)) return false;
    const suite = suiteKeyForHit(hit);
    return suite ? suitesWithMatchedLabel.has(suite) : testsWithMatchedLabel.has(testInstanceKey(hit));
  };

  const allowed = eligible.filter((hit) => !isAuthoritativeLabel(hit) || matchesDeclaredTarget(hit));
  const { winners, finalRouteByTest } = subjectRouteBySuite(allowed, isAuthoritativeLabel);

  return allowed.filter((hit) => {
    if (!hit.test || isAuthoritativeLabel(hit)) return true;
    const suite = suiteKeyForHit(hit);
    if (suite && winners.has(suite)) {
      return routeKey(hit) === winners.get(suite);
    }
    const fallbackRoute = finalRouteByTest.get(testInstanceKey(hit));
    return !fallbackRoute || routeKey(hit) === fallbackRoute;
  });
}

function pathParamsFromHit(hit: RecordedHit): Record<string, string> {
  if (hit.pathParams && Object.keys(hit.pathParams).length) return hit.pathParams;
  const responsePath = hit.resBody && typeof hit.resBody === 'object' ? (hit.resBody as { path?: string }).path : undefined;
  if (!responsePath) return {};
  return extractPathParams(hit.path, responsePath);
}

function inferParamSchema(values: string[]): JsonSchema {
  const meaningful = values.filter((value) => value !== '');
  if (!meaningful.length) return { type: 'string' };
  if (meaningful.every((value) => /^-?(0|[1-9]\d*)$/.test(value))) return { type: 'integer' };
  if (meaningful.every((value) => value === 'true' || value === 'false')) return { type: 'boolean' };
  return { type: 'string' };
}

function firstSuccessValue(opHits: RecordedHit[], read: (hit: RecordedHit) => string | undefined): string | undefined {
  const success = opHits.find((hit) => hit.status >= 200 && hit.status < 300 && read(hit) !== undefined);
  return success ? read(success) : opHits.map(read).find((value) => value !== undefined);
}

function buildParameters(pathTemplate: string, opHits: RecordedHit[]) {
  const parameters: any[] = [];
  const successHits = opHits.filter((hit) => hit.status >= 200 && hit.status < 300);

  for (const name of pathParamNames(pathTemplate)) {
    const values = opHits.map((hit) => pathParamsFromHit(hit)[name]).filter((value): value is string => value !== undefined);
    parameters.push({
      name,
      in: 'path',
      required: true,
      schema: inferParamSchema(values),
      example: firstSuccessValue(opHits, (hit) => pathParamsFromHit(hit)[name]),
    });
  }

  const queryNames = [...new Set(opHits.flatMap((hit) => Object.keys(hit.query ?? {})))];
  for (const name of queryNames) {
    const values = opHits.map((hit) => hit.query?.[name]).filter((value): value is string => value !== undefined);
    const required = successHits.length > 0 && successHits.every((hit) => hit.query?.[name] !== undefined);
    parameters.push({
      name,
      in: 'query',
      required,
      schema: inferParamSchema(values),
      example: firstSuccessValue(opHits, (hit) => hit.query?.[name]),
    });
  }

  const headerNames = [...new Set(opHits.flatMap((hit) => Object.keys(hit.headers ?? {}).filter((name) => name !== 'content-type')))];
  for (const name of headerNames) {
    const required = successHits.length > 0 && successHits.every((hit) => hit.headers?.[name] !== undefined);
    parameters.push({
      name,
      in: 'header',
      required,
      schema: { type: 'string' },
      example: firstSuccessValue(opHits, (hit) => hit.headers?.[name]),
    });
  }

  return parameters;
}

function valueTypeLabel(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    const item = value.find((entry) => entry !== null && entry !== undefined);
    if (item === undefined) return 'array';
    if (Array.isArray(item)) return 'array';
    if (typeof item === 'object') return 'array<object>';
    if (typeof item === 'number') return Number.isInteger(item) ? 'array<integer>' : 'array<number>';
    return `array<${typeof item}>`;
  }
  if (typeof value === 'object') return 'object';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

/** Flatten request-body values into dotted / [] field paths (nested objects & arrays). */
function collectBodyFields(value: unknown, prefix: string, add: (field: Omit<FieldDoc, 'required'> & { required?: boolean }) => void): void {
  if (value === null || value === undefined) {
    if (prefix) add({ name: prefix, in: 'body', type: 'null' });
    return;
  }

  if (Array.isArray(value)) {
    if (prefix) add({ name: prefix, in: 'body', type: valueTypeLabel(value) });
    const sample = value.find((entry) => entry !== null && entry !== undefined);
    if (sample === undefined) return;
    if (Array.isArray(sample)) {
      collectBodyFields(sample, `${prefix}[]`, add);
      return;
    }
    if (typeof sample === 'object') {
      for (const [key, nested] of Object.entries(sample as Record<string, unknown>)) {
        const nestedPath = `${prefix}[].${key}`;
        if (nested !== null && typeof nested === 'object') collectBodyFields(nested, nestedPath, add);
        else add({ name: nestedPath, in: 'body', type: valueTypeLabel(nested) });
      }
    }
    return;
  }

  if (typeof value === 'object') {
    if (prefix) add({ name: prefix, in: 'body', type: 'object' });
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      const nestedPath = prefix ? `${prefix}.${key}` : key;
      if (nested !== null && typeof nested === 'object') collectBodyFields(nested, nestedPath, add);
      else add({ name: nestedPath, in: 'body', type: valueTypeLabel(nested) });
    }
  }
}

function inferDocs(method: string, pathTemplate: string, opHits: RecordedHit[]): OperationDoc {
  const fields: FieldDoc[] = [];
  const seen = new Set<string>();
  const add = (field: Omit<FieldDoc, 'required'> & { required?: boolean }) => {
    const key = `${field.in}:${field.name}`;
    if (seen.has(key)) return;
    seen.add(key);
    const required = dtoRequired(method, pathTemplate, field.in, field.name);
    fields.push({ ...field, ...(required === undefined ? {} : { required }) });
  };

  for (const name of pathParamNames(pathTemplate)) add({ name, in: 'path', type: 'string' });
  for (const hit of opHits) {
    for (const name of Object.keys(hit.query ?? {})) add({ name, in: 'query', type: 'string' });
    for (const name of Object.keys(hit.headers ?? {})) {
      if (name === 'content-type') continue;
      add({ name, in: 'header', type: 'string' });
    }
    if (hit.reqBody && typeof hit.reqBody === 'object') {
      collectBodyFields(hit.reqBody, '', add);
    }
  }

  return {
    title: operationSummary(
      method,
      pathTemplate,
      opHits.map((hit) => hit.test),
    ),
    fields,
  };
}

function securityForHits(opHits: RecordedHit[]): Array<Record<string, unknown[]>> | undefined {
  const headers = new Set<string>();
  for (const hit of opHits) {
    for (const name of Object.keys(hit.headers ?? {})) {
      if (name === 'authorization' || name.startsWith('x-')) headers.add(name);
    }
  }
  if (!headers.size) return undefined;
  // One requirement object = AND (all headers used together on this operation).
  const requirement: Record<string, unknown[]> = {};
  for (const header of headers) {
    const id = header === 'authorization' ? 'bearerAuth' : schemeIdFromHeader(header);
    requirement[id] = [];
  }
  return [requirement];
}

function scenarioDisplayName(hit: RecordedHit): string {
  return exampleLabel(hit);
}

function resolveBaseHeaderTemplate(headerName: string, rawValue?: string): string {
  const config = getConfig();
  const lower = headerName.toLowerCase();
  const fromFn = config.headerVariable?.(lower) ?? config.headerVariable?.(headerName);
  if (fromFn) return fromFn;
  const map = config.headerVariables ?? {};
  for (const [k, v] of Object.entries(map)) {
    if (k.toLowerCase() === lower && v) return v;
  }
  const style = config.headerVarStyle ?? 'camel';
  if (lower === 'authorization') {
    const varName = style === 'upper-snake' ? 'AUTH_TOKEN' : 'authToken';
    return !rawValue || /^bearer\s+/i.test(rawValue) ? `Bearer {{${varName}}}` : `{{${varName}}}`;
  }
  if (style === 'upper-snake') {
    return `{{${lower.toUpperCase().replace(/[^a-z0-9]+/gi, '_').replace(/^_+|_+$/g, '')}}}`;
  }
  const camel = lower.replace(/^x-/, '').replace(/-([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
  return `{{${camel}}}`;
}

function buildBaseRequest(
  pathTemplate: string,
  opHits: RecordedHit[],
  parameters: Array<{ name: string; in: string }>,
  security: Array<Record<string, unknown[]>> | undefined,
  securitySchemes: Record<string, Record<string, string | undefined>>,
) {
  const headers: Record<string, string> = {};
  const ignoredHeaders = new Set([
    'host',
    'content-length',
    'content-type',
    'accept',
    'accept-encoding',
    'accept-language',
    'user-agent',
    'connection',
    'cache-control',
    'pragma',
    'origin',
    'referer',
  ]);

  // 1. Seed headers declared by OpenAPI security requirements
  for (const req of security ?? []) {
    for (const schemeId of Object.keys(req)) {
      if (schemeId === 'bearerAuth') {
        headers['Authorization'] = resolveBaseHeaderTemplate('Authorization', 'Bearer ');
      } else {
        const scheme = securitySchemes[schemeId];
        if (scheme?.type === 'apiKey' && scheme.in === 'header' && scheme.name) {
          headers[scheme.name] = resolveBaseHeaderTemplate(scheme.name);
        }
      }
    }
  }

  // 2. Also include any non-transport x-* / custom headers from positive (non-401/403) hits
  const existingLower = new Set(Object.keys(headers).map((k) => k.toLowerCase()));
  for (const hit of opHits) {
    if (hit.status === 401 || hit.status === 403) continue;
    for (const [hk, hv] of Object.entries(hit.headers ?? {})) {
      const lower = hk.toLowerCase();
      if (ignoredHeaders.has(lower) || existingLower.has(lower)) continue;
      if (lower === 'authorization' || lower.startsWith('x-')) {
        headers[hk] = resolveBaseHeaderTemplate(hk, String(hv ?? ''));
        existingLower.add(lower);
      }
    }
  }

  // 3. Empty pathParams ready to fill
  const pathParams: Record<string, string> = {};
  for (const match of pathTemplate.matchAll(/\{([^}]+)\}/g)) {
    if (match[1]) pathParams[match[1]] = '';
  }

  // 4. All known query params as optional/unchecked (disabledQuery)
  const disabledQuery: Record<string, string> = {};
  for (const param of parameters) {
    if (param.in === 'query' && param.name) {
      disabledQuery[param.name] = '';
    }
  }

  return {
    ...(Object.keys(headers).length ? { headers } : {}),
    ...(Object.keys(pathParams).length ? { pathParams } : {}),
    ...(Object.keys(disabledQuery).length ? { disabledQuery } : {}),
  };
}

function toScenario(hit: RecordedHit): Scenario {
  return {
    name: scenarioDisplayName(hit),
    group: caseGroup(hit.test),
    status: hit.status,
    pathParams: pathParamsFromHit(hit),
    query: hit.query,
    headers: hit.headers,
    reqBody: hit.reqBody,
    resBody: hit.resBody,
  };
}

function sortScenarios(scenarios: Scenario[]): Scenario[] {
  const groupRank = (group: string) => {
    const order = [...CASE_GROUP_ORDER];
    const index = order.indexOf(group);
    return index === -1 ? order.length : index;
  };
  return [...scenarios].sort((left, right) => {
    const byGroup = groupRank(left.group) - groupRank(right.group);
    if (byGroup !== 0) return byGroup;
    if (left.status !== right.status) return left.status - right.status;
    return left.name.localeCompare(right.name);
  });
}

function dedupeScenarios(scenarios: Scenario[]): Scenario[] {
  const seen = new Set<string>();
  return scenarios.filter((scenario) => {
    // Full request+response fingerprint so matching headers/body stay with each example.
    const key = JSON.stringify([
      scenario.group,
      scenario.name,
      scenario.status,
      scenario.reqBody,
      scenario.resBody,
      scenario.query,
      scenario.pathParams,
      scenario.headers,
    ]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Hit files belonging to the run in progress. Files tagged with a different run id
 * (or untagged leftovers from an older run) never stack onto the current one.
 */
function currentRunWorkerFiles(outDir: string): string[] {
  const runId = readRunId();
  const tagged: Array<{ fileName: string; runId: string | null }> = [];
  for (const fileName of readdirSync(outDir)) {
    const match = fileName.match(HIT_FILE_PATTERN);
    if (match) tagged.push({ fileName, runId: match[1] ?? null });
  }
  if (!tagged.length) return [];

  let pool = tagged;
  if (runId) {
    pool = tagged.filter((entry) => entry.runId === runId);
    if (!pool.length) return [];
  } else {
    // No run marker (e.g. plain `daxta generate`) — fall back to mtime proximity.
    const hitsJsonPath = getHitsJsonPath();
    const watermark = existsSync(hitsJsonPath) ? statSync(hitsJsonPath).mtimeMs - 1000 : 0;
    const fresh = tagged.filter((entry) => statSync(path.join(outDir, entry.fileName)).mtimeMs >= watermark);
    pool = fresh.length ? fresh : tagged;
  }

  return pool
    .map((entry) => ({ fileName: entry.fileName, mtime: statSync(path.join(outDir, entry.fileName)).mtimeMs }))
    .sort((left, right) => left.mtime - right.mtime || left.fileName.localeCompare(right.fileName))
    .map((entry) => entry.fileName);
}

function readHitFile(filePath: string, label: string): RecordedHit[] {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as RecordedHit[];
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    console.error(`DAxTA: skipped corrupt hits file ${label}:`, error);
    return [];
  }
}

export function loadHits(): RecordedHit[] {
  if (!existsSync(getOutDir())) return [];
  const workerFiles = currentRunWorkerFiles(getOutDir());
  if (workerFiles.length) {
    const loaded = canonicalizeHits(
      workerFiles.flatMap((fileName) => readHitFile(path.join(getOutDir(), fileName), fileName)),
    );
    if (loaded.length) return loaded;
  }

  // Inside a Jest run the marker is authoritative: no hit files means this run
  // recorded nothing, so never resurrect an earlier run's traffic from hits.json.
  if (readRunId()) return [];

  // Fallback after workers were cleaned — last completed run's hits.json
  if (!existsSync(getHitsJsonPath())) return [];
  return canonicalizeHits(readHitFile(getHitsJsonPath(), 'hits.json'));
}

function sortOperations<T>(entries: [string, T][]): [string, T][] {
  return [...entries].sort((left, right) => {
    const leftRank = getConfig().operationOrder?.(left[0]);
    const rightRank = getConfig().operationOrder?.(right[0]);
    if (leftRank != null || rightRank != null) {
      return (leftRank ?? Number.MAX_SAFE_INTEGER) - (rightRank ?? Number.MAX_SAFE_INTEGER);
    }

    const [leftMethod, ...leftPathParts] = left[0].split(' ');
    const [rightMethod, ...rightPathParts] = right[0].split(' ');
    const leftPath = leftPathParts.join(' ');
    const rightPath = rightPathParts.join(' ');
    const pathCompare = leftPath.localeCompare(rightPath);
    if (pathCompare !== 0) return pathCompare;
    return (METHOD_RANK[leftMethod] ?? 99) - (METHOD_RANK[rightMethod] ?? 99);
  });
}

/**
 * A URL segment earns a folder only when it holds more than one thing. A leaf that
 * carries a single operation and no subfolders folds into its parent, so
 * `merchants › tr › POST onboard` reads `merchants › POST onboard tr merchant`
 * while `external-checkouts` (GET + POST + PUT …) keeps its folder. One level only.
 */
function collapseLonelyLeafFolders(paths: Record<string, any>): void {
  const config = getConfig();
  if (config.treeCollapseSingle === false || config.treeSubResourceMode === 'controller') return;

  const entries: Array<{ operation: any; segments: string[]; foldable: boolean }> = [];
  for (const [pathTemplate, pathItem] of Object.entries(paths)) {
    const pathParts = pathTemplate.split('/').filter(Boolean);
    for (const [method, operation] of Object.entries(pathItem as Record<string, any>)) {
      if (!(method in METHOD_RANK) || !operation || typeof operation !== 'object') continue;
      const segments = operation['x-tree-segments'];
      if (!Array.isArray(segments) || !segments.length) continue;
      // Segments shorter than the URL were already shaped by param folding or an
      // override; that folder is a deliberate grouping, so leave it alone.
      entries.push({ operation, segments, foldable: segments.length === pathParts.length });
    }
  }

  const opsPerFolder = new Map<string, number>();
  for (const { segments } of entries) {
    const folder = segments.join('/');
    opsPerFolder.set(folder, (opsPerFolder.get(folder) ?? 0) + 1);
  }
  const folders = [...opsPerFolder.keys()];

  const isResourceRole = normalizeTreeLayout(config.treeLayout) === 'resource-role';
  for (const entry of entries) {
    const minSegments = isResourceRole && /^v\d+$/i.test(entry.segments[0] || '') ? 4 : 2;
    if (!entry.foldable || entry.segments.length < minSegments) continue;
    const folder = entry.segments.join('/');
    if (opsPerFolder.get(folder) !== 1) continue;
    if (folders.some((other) => other.startsWith(`${folder}/`))) continue;
    entry.operation['x-tree-segments'] = entry.segments.slice(0, -1);
  }
}

function buildSpec(hits: RecordedHit[]): OpenApiSpec {
  const grouped = new Map<string, RecordedHit[]>();
  for (const hit of selectHitsForDocs(primaryHits(hits))) {
    const key = `${hit.method} ${hit.path}`;
    const opHits = grouped.get(key) ?? [];
    opHits.push(hit);
    grouped.set(key, opHits);
  }

  const paths: Record<string, any> = {};
  const tags = new Set<string>();
  const securitySchemes: Record<string, Record<string, string>> = {};

  for (const [key, opHits] of sortOperations([...grouped.entries()])) {
    const method = key.split(' ')[0];
    const pathTemplate = key.slice(method.length + 1);
    const docs = inferDocs(method, pathTemplate, opHits);
    const tag = operationTag(pathTemplate, method);
    tags.add(tag);
    const security = securityForHits(opHits);
    for (const item of security ?? []) {
      for (const schemeId of Object.keys(item)) {
        if (schemeId === 'bearerAuth') {
          securitySchemes[schemeId] = { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' };
          continue;
        }
        const headerName = [...new Set(opHits.flatMap((hit) => Object.keys(hit.headers ?? {})))].find((header) => schemeIdFromHeader(header) === schemeId);
        if (headerName) securitySchemes[schemeId] = { type: 'apiKey', in: 'header', name: headerName };
      }
    }

    const pathItem = (paths[pathTemplate] ??= {});
    const operation = (pathItem[method] ??= {
      tags: [tag],
      summary: operationSummary(
        method,
        pathTemplate,
        opHits.map((hit) => hit.test),
      ),
      security,
      responses: {},
      'x-docs': docs,
      'x-scenarios': [],
      'x-tree-segments': treePathSegments(pathTemplate),
    });

    const parameters = buildParameters(pathTemplate, opHits);
    if (parameters.length) operation.parameters = parameters;
    operation['x-request'] = buildBaseRequest(pathTemplate, opHits, parameters, security, securitySchemes);

    const seenLabels = new Map<string, number>();
    for (let index = 0; index < opHits.length; index += 1) {
      const hit = opHits[index];
      const baseLabel = exampleLabel(hit);
      const count = (seenLabels.get(baseLabel) ?? 0) + 1;
      seenLabels.set(baseLabel, count);
      const label = count > 1 ? `${baseLabel} (${count})` : baseLabel;
      const exampleKey = exampleKeyForHit({ ...hit }, index);

      if (hit.reqBody !== undefined) {
        operation.requestBody ??= { required: method === 'post' || method === 'put', content: { 'application/json': { schema: inferSchema(hit.reqBody), examples: {} } } };
        const media = operation.requestBody.content['application/json'];
        media.schema = mergeSchema(media.schema, inferSchema(hit.reqBody));
        media.examples ??= {};
        putExample(media.examples, exampleKey, label, hit.reqBody);
      }

      const status = String(hit.status);
      operation.responses[status] ??= {
        description: STATUS_TEXT[status] ?? status,
        content: hit.resBody === undefined || hit.resBody === '' || status === '204' ? undefined : { 'application/json': { schema: inferSchema(hit.resBody), examples: {} } },
      };
      if (operation.responses[status].content) {
        const responseMedia = operation.responses[status].content['application/json'];
        responseMedia.schema = mergeSchema(responseMedia.schema, inferSchema(hit.resBody));
        responseMedia.examples ??= {};
        putExample(responseMedia.examples, exampleKey, label, hit.resBody);
      }
    }

    operation['x-scenarios'] = sortScenarios(dedupeScenarios(opHits.map(toScenario)));
  }

  collapseLonelyLeafFolders(paths);

  const info = specInfo();
  return {
    openapi: '3.0.3',
    info: {
      title: info.title,
      version: info.version,
      description: info.description,
      'x-workspace': info.workspace,
    },
    'x-viewer': viewerTreeConfig(),
    servers: specServers(),
    tags: [...tags].sort().map((name) => ({ name })),
    paths,
    components: { securitySchemes },
  };
}

/** One server entry per env preset; `description` carries the env name for the viewer. */
function specServers() {
  const config = getConfig();
  return serversFromEnvPresets(config.envPresets, config.baseUrl);
}

function writeJson(filePath: string, value: unknown) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  return JSON.parse(readFileSync(filePath, 'utf8')) as T;
}

function sortedKeys(value?: Record<string, unknown>): string[] {
  return Object.keys(value ?? {}).sort();
}

function signatureSchema(value: unknown): JsonSchema {
  if (value === null || value === undefined) return { nullable: true };
  if (Array.isArray(value)) return { type: 'array' };
  if (typeof value === 'object') {
    return {
      type: 'object',
      properties: Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, nested]) => [key, signatureSchema(nested)])),
    };
  }
  if (typeof value === 'number') return { type: Number.isInteger(value) ? 'integer' : 'number' };
  if (typeof value === 'boolean') return { type: 'boolean' };
  return { type: 'string' };
}

function scenarioSignature(scenario: Scenario) {
  return JSON.stringify({
    group: scenario.group,
    name: scenario.name,
    status: scenario.status,
    queryKeys: sortedKeys(scenario.query),
    pathParamKeys: sortedKeys(scenario.pathParams),
    headerKeys: sortedKeys(scenario.headers as Record<string, unknown> | undefined),
    reqSchema: signatureSchema(scenario.reqBody),
    resSchema: signatureSchema(scenario.resBody),
    reqValue: valueFingerprint(scenario.reqBody),
    resValue: valueFingerprint(scenario.resBody),
    headerValue: valueFingerprint(scenario.headers),
    queryValue: valueFingerprint(scenario.query),
    pathParamValue: valueFingerprint(scenario.pathParams),
  });
}

function exampleFingerprints(operation: Record<string, unknown>): string[] {
  const fingerprints: string[] = [];
  const collect = (examples?: Record<string, { summary?: string; value?: unknown }>) => {
    for (const [key, example] of Object.entries(examples ?? {})) {
      fingerprints.push(`${key}:${example?.summary ?? ''}:${valueFingerprint(example?.value)}`);
    }
  };

  const requestBody = operation.requestBody as { content?: Record<string, { examples?: Record<string, { summary?: string; value?: unknown }> }> } | undefined;
  collect(requestBody?.content?.['application/json']?.examples);

  const responses = (operation.responses as Record<string, { content?: Record<string, { examples?: Record<string, { summary?: string; value?: unknown }> }> }>) ?? {};
  for (const response of Object.values(responses)) {
    collect(response?.content?.['application/json']?.examples);
  }

  return fingerprints.sort((left, right) => left.localeCompare(right));
}

function operationSignature(operation: Record<string, unknown>): string {
  const scenarios = ((operation['x-scenarios'] as Scenario[]) ?? []).map(scenarioSignature).sort((left, right) => left.localeCompare(right));

  const parameters = ((operation.parameters as Array<Record<string, unknown>>) ?? []).map((parameter) => ({
    name: parameter.name,
    in: parameter.in,
    required: parameter.required,
    schema: parameter.schema,
  }));

  return JSON.stringify({
    summary: operation.summary,
    parameters,
    security: operation.security,
    docs: operation['x-docs'],
    responseStatuses: Object.keys((operation.responses as object) ?? {}).sort(),
    examples: exampleFingerprints(operation),
    scenarios,
  });
}

function operationsEquivalent(existing: unknown, fresh: unknown): boolean {
  return operationSignature(existing as Record<string, unknown>) === operationSignature(fresh as Record<string, unknown>);
}

function hitSignature(hit: RecordedHit): string {
  return JSON.stringify({
    method: hit.method,
    path: hit.path,
    status: hit.status,
    test: hit.test,
    testFile: hit.testFile,
    queryKeys: sortedKeys(hit.query),
    pathParamKeys: sortedKeys(hit.pathParams),
    headerKeys: sortedKeys(hit.headers),
    reqSchema: signatureSchema(hit.reqBody),
    resSchema: signatureSchema(hit.resBody),
    reqValue: valueFingerprint(hit.reqBody),
    resValue: valueFingerprint(hit.resBody),
    headerValue: valueFingerprint(hit.headers),
    queryValue: valueFingerprint(hit.query),
    pathParamValue: valueFingerprint(hit.pathParams),
  });
}

function hitsStructureSame(existing: RecordedHit[] | null, fresh: RecordedHit[]): boolean {
  if (!existing) return false;
  const left = primaryHits(existing).map(hitSignature).sort();
  const right = primaryHits(fresh).map(hitSignature).sort();
  return JSON.stringify(left) === JSON.stringify(right);
}

function mergeSpecs(existing: OpenApiSpec | null, fresh: OpenApiSpec): { spec: OpenApiSpec; updated: number; unchanged: number; changed: boolean } {
  // Spec mirrors this run's recorded hits only — no carry-over of stale endpoints from older runs.
  if (!existing) return { spec: fresh, updated: countOperations(fresh), unchanged: 0, changed: true };

  const mergedPaths: Record<string, Record<string, unknown>> = {};
  let updated = 0;
  let unchanged = 0;

  for (const [pathTemplate, freshPathItem] of Object.entries(fresh.paths)) {
    mergedPaths[pathTemplate] = {};
    for (const [method, freshOperation] of Object.entries(freshPathItem)) {
      const existingOperation = existing.paths[pathTemplate]?.[method];
      if (existingOperation && operationsEquivalent(existingOperation, freshOperation)) {
        mergedPaths[pathTemplate][method] = existingOperation;
        unchanged += 1;
      } else {
        mergedPaths[pathTemplate][method] = freshOperation;
        updated += 1;
      }
    }
  }

  const spec: OpenApiSpec = {
    ...fresh,
    paths: mergedPaths,
  };

  const removed =
    countOperations(existing) !== countOperations(spec) ||
    Object.keys(existing.paths).some((pathTemplate) => !fresh.paths[pathTemplate]) ||
    Object.entries(existing.paths).some(([pathTemplate, pathItem]) => Object.keys(pathItem).some((method) => !fresh.paths[pathTemplate]?.[method]));

  return {
    spec,
    updated,
    unchanged,
    changed: updated > 0 || removed,
  };
}

function countOperations(spec: OpenApiSpec): number {
  return Object.values(spec.paths).reduce((count, pathItem) => count + Object.keys(pathItem).length, 0);
}

function pngDataUri(filePath: string): string {
  return existsSync(filePath) ? `data:image/png;base64,${readFileSync(filePath).toString('base64')}` : '';
}

function toStandaloneHtml(spec: unknown): string {
  const template = readFileSync(getViewerAssetPath(), 'utf8');
  const faviconUri = pngDataUri(getFaviconAssetPath());
  const faviconLightUri = pngDataUri(getFaviconLightAssetPath()) || faviconUri;
  return template
    .replace('__SPEC_JSON__', JSON.stringify(spec).replace(/</g, '\\u003c'))
    .replaceAll('__FAVICON_DATA_URI__', faviconUri)
    .replaceAll('__FAVICON_LIGHT_DATA_URI__', faviconLightUri);
}

function viewerTemplateNewerThanHtml(): boolean {
  if (!existsSync(getHtmlPath())) return true;
  const htmlMtime = statSync(getHtmlPath()).mtimeMs;
  const newerThan = (filePath: string) => existsSync(filePath) && statSync(filePath).mtimeMs > htmlMtime;
  return newerThan(getViewerAssetPath()) || newerThan(getFaviconAssetPath()) || newerThan(getFaviconLightAssetPath());
}

function resolveViewerMeta(spec: OpenApiSpec): OpenApiSpec {
  const viewer: ReturnType<typeof viewerTreeConfig> & { lastRun?: LastRunMeta } = {
    ...viewerTreeConfig(),
    ...(spec['x-viewer']?.lastRun ? { lastRun: spec['x-viewer'].lastRun } : {}),
  };
  const fn = getConfig().headerVariable;
  if (fn) {
    const resolved: Record<string, string> = { ...(viewer.headerVariables ?? {}) };
    for (const pathItem of Object.values(spec.paths ?? {})) {
      for (const op of Object.values((pathItem as Record<string, any>) ?? {})) {
        for (const scenario of (op?.['x-scenarios'] as Array<{ headers?: Record<string, string> }>) ?? []) {
          for (const h of Object.keys(scenario.headers ?? {})) {
            const lower = h.toLowerCase();
            if (resolved[lower]) continue;
            const mapped = fn(lower) ?? fn(h);
            if (mapped) resolved[lower] = mapped;
          }
        }
      }
    }
    viewer.headerVariables = resolved;
  }
  return { ...spec, 'x-viewer': viewer };
}

function applyViewerMeta(spec: OpenApiSpec): OpenApiSpec {
  const info = specInfo();
  const withViewer = resolveViewerMeta(spec);
  return {
    ...withViewer,
    info: {
      ...spec.info,
      title: info.title,
      version: info.version,
      description: info.description,
      'x-workspace': info.workspace,
    },
    servers: specServers(),
  };
}

export function mergeHitsWithExisting(existingHits: RecordedHit[] | null, newHits: RecordedHit[], mergeMode: MergeMode): RecordedHit[] {
  if (!existingHits?.length || mergeMode === 'none') return newHits;

  if (mergeMode === 'case') {
    const updatedCases = new Set(newHits.map((hit) => `${hit.testFile ?? ''}::${hit.test ?? ''}`));
    return [
      ...existingHits.filter((hit) => !updatedCases.has(`${hit.testFile ?? ''}::${hit.test ?? ''}`)),
      ...newHits,
    ];
  }

  const updatedFiles = new Set(newHits.map((hit) => hit.testFile).filter((file): file is string => Boolean(file)));
  if (!updatedFiles.size) return newHits;
  return [...existingHits.filter((hit) => !hit.testFile || !updatedFiles.has(hit.testFile)), ...newHits];
}

function extractLastRunMeta(recordedHits: RecordedHit[], mode: MergeMode): LastRunMeta | undefined {
  if (!recordedHits.length) return undefined;
  const lastSpec = buildSpec(recordedHits);
  const operations: string[] = [];
  for (const [urlPath, pathItem] of Object.entries(lastSpec.paths ?? {})) {
    for (const method of ['get', 'post', 'put', 'patch', 'delete', 'options', 'head']) {
      if (pathItem?.[method]) operations.push(`${method}:${urlPath}`);
    }
  }
  const testFiles = [...new Set(recordedHits.map((hit) => hit.testFile).filter((file): file is string => Boolean(file)))];
  return {
    at: new Date().toISOString(),
    mode,
    testFiles,
    operations,
  };
}

export function buildDaxtaSpec(
  options: { silent?: boolean; requireHits?: boolean; html?: boolean; clearWorkers?: boolean; uiOnly?: boolean } = {},
): BuildResult {
  const existingSpec = readJson<OpenApiSpec>(getSpecJsonPath());
  if (options.uiOnly) {
    if (!existingSpec) {
      throw new Error('No openapi.json found. Run tests or `daxta generate` first.');
    }
    const refreshed = applyViewerMeta(existingSpec);
    writeJson(getSpecJsonPath(), refreshed);
    writeFileSync(getHtmlPath(), toStandaloneHtml(refreshed));
    if (!options.silent) console.log(`Wrote ${getHtmlPath()} from existing spec`);
    return {
      skipped: false,
      reason: 'viewer only',
      hits: 0,
      operations: countOperations(refreshed),
      updated: 0,
      unchanged: countOperations(refreshed),
      changed: true,
    };
  }

  const mergeMode = readRunMergeMode();
  const recordedHits = loadHits();
  const existingHits = readJson<RecordedHit[]>(getHitsJsonPath());
  const hits = mergeHitsWithExisting(existingHits, recordedHits, mergeMode);
  const writeHtml = options.html !== false;
  const seededStore = ensureViewerStoreSeeded();
  if (seededStore && !options.silent) {
    console.log(`Seeded ${seededStore} from envPresets`);
  }

  if (!hits.length) {
    if (existingSpec && writeHtml && viewerTemplateNewerThanHtml()) {
      const refreshed = applyViewerMeta(existingSpec);
      writeJson(getSpecJsonPath(), refreshed);
      writeFileSync(getHtmlPath(), toStandaloneHtml(refreshed));
      if (!options.silent) console.log(`Wrote ${getHtmlPath()} from existing spec (viewer template updated)`);
      return { skipped: false, reason: 'viewer only', hits: 0, operations: countOperations(existingSpec), updated: 0, unchanged: countOperations(existingSpec), changed: true };
    }
    if (options.requireHits) {
      throw new Error('No HTTP hits recorded. Run integration tests first.');
    }
    return { skipped: true, reason: 'no hits', hits: 0, operations: 0, updated: 0, unchanged: 0, changed: false };
  }

  const freshSpec = applyViewerMeta(buildSpec(hits));
  const { spec: merged, updated, unchanged, changed: operationsChanged } = mergeSpecs(existingSpec, freshSpec);
  const lastRun = extractLastRunMeta(recordedHits, mergeMode) ?? existingSpec?.['x-viewer']?.lastRun;
  const spec = applyViewerMeta({
    ...merged,
    ...(lastRun ? { 'x-viewer': { ...(merged['x-viewer'] ?? viewerTreeConfig()), lastRun } } : {}),
  });
  const hitsChanged = !hitsStructureSame(existingHits, hits);
  const metaChanged =
    !existingSpec ||
    JSON.stringify(existingSpec.info) !== JSON.stringify(spec.info) ||
    JSON.stringify(existingSpec['x-viewer']) !== JSON.stringify(spec['x-viewer']) ||
    JSON.stringify(existingSpec.servers) !== JSON.stringify(spec.servers);
  const refreshHtml = writeHtml && (operationsChanged || metaChanged || viewerTemplateNewerThanHtml());
  const changed = operationsChanged || hitsChanged || metaChanged || refreshHtml;

  if (changed) {
    writeJson(getHitsJsonPath(), hits);
    if (operationsChanged || metaChanged) writeJson(getSpecJsonPath(), spec);
    if (refreshHtml) writeFileSync(getHtmlPath(), toStandaloneHtml(spec));
  } else {
    writeJson(getHitsJsonPath(), hits);
  }
  if (options.clearWorkers !== false) clearWorkerHits();

  const operations = countOperations(spec);
  const result: BuildResult = {
    skipped: false,
    hits: hits.length,
    operations,
    updated,
    unchanged,
    changed,
  };

  if (!options.silent) {
    if (!changed) {
      console.log(`API spec unchanged (${hits.length} hits, ${operations} operations — ${unchanged} kept as-is)`);
    } else {
      console.log(`Wrote ${getSpecJsonPath()} from ${hits.length} hits (${operations} operations — ${updated} updated, ${unchanged} unchanged)`);
      console.log(`Wrote ${getHtmlPath()}`);
    }
  }

  return result;
}

/** Generate API documentation (OpenAPI spec + HTML viewer) from recorded test execution. */
export const generateApiDocs = buildDaxtaSpec;

/** @deprecated Use `generateApiDocs` */
export const buildOpenApi = buildDaxtaSpec;
