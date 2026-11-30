import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import ts from 'typescript';

function unwrap(expression: ts.Expression): ts.Expression {
  let current: ts.Expression = expression;
  while (
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isParenthesizedExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function localeKeys(file: string): Set<string> {
  const source: ts.SourceFile = ts.createSourceFile(
    file,
    fs.readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const keys = new Set<string>();
  let root: ts.ObjectLiteralExpression | undefined;
  source.forEachChild(function visit(node): void {
    if (ts.isExportAssignment(node)) {
      const expression: ts.Expression = unwrap(node.expression);
      if (ts.isObjectLiteralExpression(expression)) root = expression;
    }
    node.forEachChild(visit);
  });
  assert.ok(root, `${file} must default-export a locale object`);

  function walk(object: ts.ObjectLiteralExpression, prefix: string[] = []): void {
    for (const property of object.properties) {
      if (!ts.isPropertyAssignment(property)) continue;
      const name: string | undefined =
        ts.isIdentifier(property.name) ||
        ts.isStringLiteral(property.name) ||
        ts.isNumericLiteral(property.name)
          ? property.name.text
          : undefined;
      if (!name) continue;
      const next: string[] = [...prefix, name];
      const value: ts.Expression = unwrap(property.initializer);
      if (ts.isObjectLiteralExpression(value)) walk(value, next);
      else keys.add(next.join('.'));
    }
  }
  walk(root);
  return keys;
}

describe('i18n architecture guardrails', () => {
  test('Chinese and English browser catalogs expose the same keys', () => {
    const zh: Set<string> = localeKeys(path.resolve('frontend/src/i18n/locales/zh-CN.ts'));
    const en: Set<string> = localeKeys(path.resolve('frontend/src/i18n/locales/en.ts'));
    assert.deepEqual([...zh].sort(), [...en].sort());
  });

  test('frontend locale-sensitive formatting does not bypass the shared formatter', () => {
    const files: string[] = fs
      .readdirSync(path.resolve('frontend/src'), { recursive: true, encoding: 'utf8' })
      .filter((entry) => typeof entry === 'string' && /\.(ts|vue)$/.test(entry));
    const offenders: string[] = files.filter((entry) => {
      const file: string = path.resolve('frontend/src', entry);
      if (file.endsWith(path.join('utils', 'format.ts'))) return false;
      return /\.toLocale(?:String|DateString|TimeString)\s*\(/.test(fs.readFileSync(file, 'utf8'));
    });
    assert.deepEqual(offenders, []);
  });

  test('notification UI uses translated labels for rule and permission enums', () => {
    const source: string = fs.readFileSync(
      path.resolve('frontend/src/admin/telegram/NotifyPhase1.vue'),
      'utf8',
    );
    assert.doesNotMatch(source, /<option>contains<\/option>|<option>exact<\/option>|<option>regex<\/option>/);
    assert.doesNotMatch(source, /<option>viewer<\/option>|<option>admin<\/option>|<option>owner<\/option>/);
  });

  test('frontend does not expose raw backend error messages', () => {
    const files: string[] = fs
      .readdirSync(path.resolve('frontend/src'), { recursive: true, encoding: 'utf8' })
      .filter((entry) => typeof entry === 'string' && /\.(ts|vue)$/.test(entry));
    const offenders: string[] = files.filter((entry) => {
      const source: string = fs.readFileSync(path.resolve('frontend/src', entry), 'utf8');
      return /instanceof Error\s*\?\s*\w+\.message|String\((?:error|err|cause)\)/.test(source);
    });
    assert.deepEqual(offenders, []);
  });

  test('user-facing backend surfaces keep copy in locale catalogs', () => {
    const files: string[] = [
      'src/notify/commands-core.ts',
      'src/notify/render.ts',
      'src/viewer/services/export.ts',
      'telegramworker/commands.go',
      'src/services/discord/provider.ts',
    ];
    const offenders: string[] = files.filter((file) =>
      /[\u3400-\u9fff]/.test(fs.readFileSync(path.resolve(file), 'utf8')),
    );
    assert.deepEqual(offenders, []);
  });

  test('browser formatting and HTTP errors follow the selected locale', async () => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: { getItem: () => null, setItem: () => undefined },
    });
    const [{ setLocale }, { HttpError, localizedError }, { formatTime }]: [
      typeof import('../../frontend/src/i18n/index.js'),
      typeof import('../../frontend/src/utils/api.js'),
      typeof import('../../frontend/src/utils/format.js'),
    ] = await Promise.all([
      import('../../frontend/src/i18n/index.js'),
      import('../../frontend/src/utils/api.js'),
      import('../../frontend/src/utils/format.js'),
    ]);
    setLocale('zh-CN');
    const zhTime: string = formatTime(1783654242);
    const zhError: string = localizedError(new HttpError(403, 'FORBIDDEN', 'raw server detail'));
    setLocale('en');
    const enTime: string = formatTime(1783654242);
    const enError: string = localizedError(new HttpError(403, 'FORBIDDEN', 'raw server detail'));
    assert.notEqual(zhTime, enTime);
    assert.match(zhError, /请求失败/);
    assert.match(enError, /Request failed/);
    assert.doesNotMatch(zhError + enError, /raw server detail/);
    setLocale('zh-CN');
  });
});
