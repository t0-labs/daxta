'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { ensureNestTsconfigIgnoresDaxta } = require('../dist/cli/nest-tsconfig');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'daxta-nest-tsconfig-'));
}

describe('ensureNestTsconfigIgnoresDaxta', () => {
  it('excludes daxta.config* and sets rootDir on Nest projects', () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'nest-cli.json'), '{}\n');
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(
      path.join(dir, 'tsconfig.build.json'),
      `${JSON.stringify(
        {
          extends: './tsconfig.json',
          exclude: ['node_modules', 'test', 'dist', '**/*spec.ts'],
        },
        null,
        2,
      )}\n`,
    );

    const notes = ensureNestTsconfigIgnoresDaxta(dir, false);
    assert.ok(notes.some((n) => n.includes('exclude')));
    assert.ok(notes.some((n) => n.includes('rootDir')));

    const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'tsconfig.build.json'), 'utf8'));
    assert.ok(cfg.exclude.includes('daxta.config.ts'));
    assert.ok(cfg.exclude.includes('daxta.config.mjs'));
    assert.equal(cfg.compilerOptions.rootDir, './src');
  });

  it('is idempotent', () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'nest-cli.json'), '{}\n');
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(
      path.join(dir, 'tsconfig.build.json'),
      `${JSON.stringify(
        {
          extends: './tsconfig.json',
          compilerOptions: { rootDir: './src' },
          exclude: [
            'node_modules',
            'test',
            'dist',
            '**/*spec.ts',
            'daxta.config.ts',
            'daxta.config.js',
            'daxta.config.mjs',
            'daxta.config.cjs',
          ],
        },
        null,
        2,
      )}\n`,
    );

    assert.deepEqual(ensureNestTsconfigIgnoresDaxta(dir, false), []);
  });

  it('creates tsconfig.build.json when Nest CLI exists without one', () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'nest-cli.json'), '{}\n');
    fs.mkdirSync(path.join(dir, 'src'));

    const notes = ensureNestTsconfigIgnoresDaxta(dir, false);
    assert.ok(notes.some((n) => n.includes('created tsconfig.build.json')));
    assert.ok(fs.existsSync(path.join(dir, 'tsconfig.build.json')));
  });

  it('skips non-Nest projects', () => {
    const dir = tmpDir();
    assert.deepEqual(ensureNestTsconfigIgnoresDaxta(dir, false), []);
  });

  it('does not override an existing rootDir', () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'nest-cli.json'), '{}\n');
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(
      path.join(dir, 'tsconfig.build.json'),
      `${JSON.stringify(
        {
          extends: './tsconfig.json',
          compilerOptions: { rootDir: './apps' },
          exclude: ['node_modules'],
        },
        null,
        2,
      )}\n`,
    );

    ensureNestTsconfigIgnoresDaxta(dir, false);
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'tsconfig.build.json'), 'utf8'));
    assert.equal(cfg.compilerOptions.rootDir, './apps');
    assert.ok(cfg.exclude.includes('daxta.config.ts'));
  });
});
