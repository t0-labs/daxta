import { existsSync, readFileSync, writeFileSync } from 'fs';
import * as path from 'path';

const DAXTA_CONFIG_EXCLUDES = [
  'daxta.config.ts',
  'daxta.config.js',
  'daxta.config.mjs',
  'daxta.config.cjs',
] as const;

type TsConfig = {
  extends?: string;
  compilerOptions?: Record<string, unknown>;
  exclude?: string[];
  [key: string]: unknown;
};

function readJson<T>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, 'utf8')) as T;
}

function writeJson(filePath: string, value: unknown) {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * Keep Nest `nest build` emitting `dist/main.js` (not `dist/src/main.js`).
 *
 * A root-level `daxta.config.ts` otherwise widens TypeScript's inferred `rootDir`
 * to the project root, breaking `start:prod` (`node dist/main`).
 *
 * Returns notes only when something changed (or parse failed). Idempotent no-ops
 * return an empty array so migrate does not spam "already" notes.
 */
export function ensureNestTsconfigIgnoresDaxta(cwd: string, dryRun = false): string[] {
  const notes: string[] = [];
  const nestCliPath = path.join(cwd, 'nest-cli.json');
  const buildPath = path.join(cwd, 'tsconfig.build.json');
  const hasNest = existsSync(nestCliPath);
  const hasBuild = existsSync(buildPath);

  if (!hasNest && !hasBuild) return notes;

  let cfg: TsConfig;
  let created = false;

  if (!hasBuild) {
    cfg = {
      extends: './tsconfig.json',
      compilerOptions: { rootDir: './src' },
      exclude: ['node_modules', 'test', 'dist', '**/*spec.ts', ...DAXTA_CONFIG_EXCLUDES],
    };
    created = true;
  } else {
    try {
      cfg = readJson<TsConfig>(buildPath);
    } catch (error) {
      notes.push(
        `tsconfig.build.json: could not parse (${error instanceof Error ? error.message : error}) — skip Nest build guard`,
      );
      return notes;
    }
  }

  const exclude = Array.isArray(cfg.exclude) ? [...cfg.exclude] : [];
  const added: string[] = [];
  for (const entry of DAXTA_CONFIG_EXCLUDES) {
    if (exclude.includes(entry)) continue;
    exclude.push(entry);
    added.push(entry);
  }
  cfg.exclude = exclude;

  const hasSrc = existsSync(path.join(cwd, 'src'));
  const compilerOptions = { ...(cfg.compilerOptions ?? {}) };
  let rootDirSet = false;
  if (hasSrc && compilerOptions.rootDir == null) {
    compilerOptions.rootDir = './src';
    cfg.compilerOptions = compilerOptions;
    rootDirSet = true;
  }

  if (!created && !added.length && !rootDirSet) return notes;

  if (!dryRun) writeJson(buildPath, cfg);

  if (created) {
    notes.push('created tsconfig.build.json (exclude daxta.config* + rootDir ./src)');
    return notes;
  }
  if (added.length) notes.push(`tsconfig.build.json exclude += ${added.join(', ')}`);
  if (rootDirSet) notes.push('tsconfig.build.json compilerOptions.rootDir ← ./src');
  return notes;
}
