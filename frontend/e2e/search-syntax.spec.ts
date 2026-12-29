import { expect, test } from 'playwright/test';
import {
  applyFromCompletion,
  detectFromToken,
  getQueryBuilderState,
  insertSearchBuilderToken,
  validateSearchQuery,
  type SearchSyntaxErrorCode,
} from '../src/utils/search-syntax';
import { assertMountedWithoutErrors, installMockApi } from './support/mock-api';

test.describe('search syntax validator matches backend rules', () => {
  const validQueries: string[] = [
    '比特币',
    'from:alice',
    'from:爱丽丝分析',
    'from:"Alice Smith"',
    'from:alice 夏天',
    'msgtype:image',
    'msgtype:红包',
    'msgtype:"红包"',
    'msgtype:weibo_status',
    'msgtype:纯文本',
    'msgtype:撤回消息',
    'foo AND bar',
    'foo OR bar',
    'foo && bar',
    'foo || bar',
    'NOT msgtype:system',
    '!msgtype:system',
    'foo !bar',
    'foo (bar OR baz)',
    '(from:爱丽丝分析 OR 比特币) AND NOT msgtype:system',
    'from:alice AND ("100%_off" OR msgtype:image) AND NOT 风险 AND 元',
    '"AND"',
    '"from:alice"',
    '"a\\"b"',
    'from:alice msgtype:image',
    'NOT NOT foo',
    'foo\u3000bar',
    'foo and bar',
    'FROM:alice',
    'MSGTYPE:IMAGE',
    'foo\\bar',
    'from:alice\\',
    'from:"a\\"b"',
    '"from:"',
    'foo ! bar',
    'NOT (foo OR bar)',
    '(foo) (bar)',
  ];

  for (const q of validQueries) {
    test(`accepts valid query: ${q}`, () => {
      const result = validateSearchQuery(q);
      expect(result.valid, `expected valid for ${JSON.stringify(q)}`).toBe(true);
    });
  }

  const invalidCases: ReadonlyArray<[string, SearchSyntaxErrorCode]> = [
    ['', 'empty_query'],
    ['   \u3000  ', 'empty_query'],
    ['foo & bar', 'expected_double_op'],
    ['foo | bar', 'expected_double_op'],
    ['&', 'expected_double_op'],
    ['|', 'expected_double_op'],
    ['a\\"b', 'escaped_quote_outside'],
    ['a"b"', 'adjacent_quote'],
    ['"a"b', 'adjacent_quote'],
    ['"a""b"', 'adjacent_quote'],
    ['"a\\nb"', 'unsupported_escape'],
    ['"a\\\\b"', 'unsupported_escape'],
    ['"unterminated', 'unterminated_quote'],
    ['from:""', 'missing_from_value'],
    ['""', 'empty_term'],
    ['from:', 'missing_from_value'],
    ['from:   ', 'missing_from_value'],
    ['msgtype:', 'missing_msgtype_value'],
    ['msgtype:unknown_type', 'unknown_msgtype'],
    ['foo AND', 'expected_expr'],
    ['foo OR', 'expected_expr'],
    ['NOT', 'expected_expr'],
    ['AND foo', 'expected_term'],
    ['OR foo', 'expected_term'],
    ['()', 'expected_term'],
    ['(foo', 'missing_closing_paren'],
    ['(foo OR bar', 'missing_closing_paren'],
    ['foo)', 'unexpected_closing_paren'],
    ['foo AND )', 'expected_term'],
    ['(foo))', 'unexpected_closing_paren'],
    ['foo &&& bar', 'expected_double_op'],
    ['foo &&&& bar', 'expected_term'],
    ['and foo', 'expected_term'],
    ['from:"\u3000"', 'missing_from_value'],
    ['"\u3000"', 'empty_term'],
    ['from:a"b"', 'adjacent_quote'],
    ['from:"a"b', 'adjacent_quote'],
    ['from:alice\\"', 'escaped_quote_outside'],
    ['from:"a\\nb"', 'unsupported_escape'],
  ];

  for (const [q, expectedCode] of invalidCases) {
    test(`rejects invalid query ${JSON.stringify(q)} with ${expectedCode}`, () => {
      const result = validateSearchQuery(q);
      expect(result.valid, `expected invalid for ${JSON.stringify(q)}`).toBe(false);
      if (!result.valid) {
        expect(result.error.code).toBe(expectedCode);
      }
    });
  }
});

test.describe('query builder helpers', () => {
  test('disables binary operators when empty or right after unary/open paren', () => {
    expect(getQueryBuilderState('')).toEqual({
      canInsertBinaryOp: false,
      trailingBinaryOp: null,
      unclosedParens: 0,
    });
    expect(getQueryBuilderState('NOT ')).toMatchObject({ canInsertBinaryOp: false });
    expect(getQueryBuilderState('(')).toMatchObject({ canInsertBinaryOp: false, unclosedParens: 1 });
    expect(getQueryBuilderState('foo')).toMatchObject({ canInsertBinaryOp: true, trailingBinaryOp: null });
    expect(getQueryBuilderState('foo AND ')).toMatchObject({
      canInsertBinaryOp: true,
      trailingBinaryOp: 'AND',
    });
    expect(getQueryBuilderState('foo || ')).toMatchObject({
      canInsertBinaryOp: true,
      trailingBinaryOp: 'OR',
    });
    expect(getQueryBuilderState('from:')).toMatchObject({ canInsertBinaryOp: false });
    expect(getQueryBuilderState('msgtype:')).toMatchObject({ canInsertBinaryOp: false });
    expect(getQueryBuilderState('foo!')).toMatchObject({ canInsertBinaryOp: false });
    expect(getQueryBuilderState('foo(')).toMatchObject({ canInsertBinaryOp: false });
    expect(getQueryBuilderState('"hello ')).toMatchObject({ canInsertBinaryOp: false });
    expect(getQueryBuilderState('foo&&')).toMatchObject({
      canInsertBinaryOp: true,
      trailingBinaryOp: 'AND',
    });
  });

  test('inserts operators with valid spacing and swaps trailing binary operators', () => {
    expect(insertSearchBuilderToken('', 0, 0, 'msgtype:')).toEqual({
      nextText: 'msgtype:',
      nextCaret: 8,
    });
    expect(insertSearchBuilderToken('msgtype:image ', 14, 14, 'AND')).toEqual({
      nextText: 'msgtype:image AND ',
      nextCaret: 18,
    });
    expect(insertSearchBuilderToken('msgtype:image AND ', 18, 18, 'OR')).toEqual({
      nextText: 'msgtype:image OR ',
      nextCaret: 17,
    });
    expect(insertSearchBuilderToken('foo&& ', 6, 6, 'OR')).toEqual({
      nextText: 'foo OR ',
      nextCaret: 7,
    });
    expect(insertSearchBuilderToken('(from:Alice )', 12, 12, 'OR')).toEqual({
      nextText: '(from:Alice OR )',
      nextCaret: 15,
    });
    expect(insertSearchBuilderToken('from:', 5, 5, 'from:')).toEqual({
      nextText: 'from:',
      nextCaret: 5,
    });
    expect(insertSearchBuilderToken('from:', 5, 5, 'msgtype:')).toEqual({
      nextText: 'msgtype:',
      nextCaret: 8,
    });
    expect(insertSearchBuilderToken('from:', 5, 5, '""')).toEqual({
      nextText: 'from:""',
      nextCaret: 6,
    });
    expect(insertSearchBuilderToken('foo bar', 0, 7, '()')).toEqual({
      nextText: '(foo bar)',
      nextCaret: 9,
    });
    expect(insertSearchBuilderToken('hello "w"', 6, 9, '""')).toEqual({
      nextText: 'hello "\\"w\\""',
      nextCaret: 13,
    });
    expect(insertSearchBuilderToken('(foo', 4, 4, ')')).toEqual({
      nextText: '(foo)',
      nextCaret: 5,
    });
  });

  test('from: token detection and completion always produce valid syntax', () => {
    expect(detectFromToken('from:"Alice"', 12)).toBeNull();
    expect(detectFromToken('from:"Alice', 11)).toEqual({ start: 0, end: 11, fragment: 'Alice' });

    const insideQuote = detectFromToken('from:"Ali"', 9);
    expect(insideQuote).toEqual({ start: 0, end: 9, fragment: 'Ali' });
    const completedInside = applyFromCompletion('from:"Ali"', insideQuote!, 'Alice Smith', true, 'u-1');
    expect(completedInside.nextText).toBe('from:"Alice Smith" ');
    expect(validateSearchQuery(completedInside.nextText).valid).toBe(true);

    const backslashToken = detectFromToken('from:', 5)!;
    const completedBackslash = applyFromCompletion('from:', backslashToken, 'Alice \\ Bob', true, 'u-99');
    expect(completedBackslash.nextText).toBe('from:u-99 ');
    expect(validateSearchQuery(completedBackslash.nextText).valid).toBe(true);

    const quotedName = applyFromCompletion('from:', backslashToken, 'Alice "A" Bob', true, 'u-99');
    expect(quotedName.nextText).toBe('from:"Alice \\"A\\" Bob" ');
    expect(validateSearchQuery(quotedName.nextText).valid).toBe(true);
  });
});

test.describe('top-right search box validation and clickable query builder', () => {
  test.beforeEach(async ({ page }) => {
    await installMockApi(page);
    await assertMountedWithoutErrors(page, '/');
  });

  test('blocks Enter and debounced preview requests on syntax errors', async ({ page }) => {
    const searchRequests: string[] = [];
    await page.route('**/api/ui/messages?*', (route) => {
      searchRequests.push(new URL(route.request().url()).searchParams.get('q') ?? '');
      return route.fulfill({ json: { messages: [], nextCursor: null } });
    });

    const search = page.getByPlaceholder(/搜索消息/);
    const errorAlert = page.locator('.qb-syntax-error[role="alert"]');

    for (const [badQuery, snippet] of [
      ['foo & bar', '&&'],
      ['(foo', '右括号'],
      ['msgtype:notatype', '不支持的消息类型'],
      ['from:', '发送者'],
      ['foo AND', '缺少查询条件'],
    ] as const) {
      await search.fill(badQuery);
      if (badQuery === 'from:') {
        // Wait for the sender picker to open, then dismiss it so Enter attempts raw `from:`.
        await expect(page.locator('.from-suggest-item').first()).toBeVisible();
        await search.press('Escape');
      }
      await search.press('Enter');
      await expect(search).toHaveAttribute('aria-invalid', 'true');
      await expect(errorAlert).toContainText(snippet);
      await page.waitForTimeout(350);
    }

    expect(searchRequests).toEqual([]);
  });

  test('filter popover syntax chips insert valid tokens and disable Apply on syntax errors', async ({
    page,
  }) => {
    const search = page.getByPlaceholder(/搜索消息/);
    const filterBtn = page.getByRole('button', { name: '搜索模式与筛选条件' });
    await filterBtn.click();

    const tip = page.locator('.filter-syntax-tip');
    await expect(tip.getByRole('button', { name: 'AND' })).toBeDisabled();
    await expect(tip.getByRole('button', { name: 'OR' })).toBeDisabled();

    await search.fill('(foo');
    await filterBtn.click();
    await expect(page.locator('.search-filter-popover .filter-error')).toContainText('右括号');
    await expect(page.locator('.search-filter-popover .filter-btn-primary')).toBeDisabled();
  });

  test('builds and submits a valid compound query by clicking builder controls', async ({ page }) => {
    const submittedQueries: string[] = [];
    await page.route('**/api/ui/messages?*', (route) => {
      submittedQueries.push(new URL(route.request().url()).searchParams.get('q') ?? '');
      return route.fulfill({ json: { messages: [], nextCursor: null } });
    });

    const search = page.getByPlaceholder(/搜索消息/);
    await search.click();

    const toolbar = page.getByRole('toolbar', { name: '查询语法快捷构建' });
    await expect(toolbar).toBeVisible();
    await expect(toolbar.getByRole('button', { name: 'AND' })).toBeDisabled();
    await expect(toolbar.getByRole('button', { name: 'OR' })).toBeDisabled();

    // Pick msgtype:red_envelope
    await toolbar.getByRole('button', { name: 'msgtype:' }).click();
    await page.locator('.msgtype-suggest-item', { hasText: 'msgtype:red_envelope' }).click();
    await expect(search).toHaveValue('msgtype:red_envelope ');

    // Click AND, then swap to OR and back to AND
    await expect(toolbar.getByRole('button', { name: 'AND' })).toBeEnabled();
    await toolbar.getByRole('button', { name: 'AND' }).click();
    await expect(search).toHaveValue('msgtype:red_envelope AND ');
    await toolbar.getByRole('button', { name: 'OR' }).click();
    await expect(search).toHaveValue('msgtype:red_envelope OR ');
    await toolbar.getByRole('button', { name: 'AND' }).click();
    await expect(search).toHaveValue('msgtype:red_envelope AND ');

    // Pick from:<member>
    await toolbar.getByRole('button', { name: 'from:' }).click();
    await expect(page.locator('.from-suggest-item').first()).toBeVisible();
    await page.locator('.from-suggest-item').first().click();

    // Append AND NOT msgtype:image
    await toolbar.getByRole('button', { name: 'AND' }).click();
    await toolbar.getByRole('button', { name: 'NOT' }).click();
    await toolbar.getByRole('button', { name: 'msgtype:' }).click();
    await page.locator('.msgtype-suggest-item', { hasText: 'msgtype:image' }).click();

    const finalValue = await search.inputValue();
    expect(validateSearchQuery(finalValue).valid).toBe(true);
    expect(finalValue).toMatch(/^msgtype:red_envelope AND from:\S+ AND NOT msgtype:image\s*$/);

    // Run query via the builder Search button
    await toolbar.getByRole('button', { name: '搜索' }).click();
    await expect.poll(() => submittedQueries.includes(finalValue.trim())).toBe(true);
  });

  test('shows contextual closing parenthesis button when input has unclosed paren', async ({ page }) => {
    const search = page.getByPlaceholder(/搜索消息/);
    await search.fill('(比特币');
    const toolbar = page.getByRole('toolbar', { name: '查询语法快捷构建' });
    const closeParen = toolbar.getByRole('button', { name: ')', exact: true });
    await expect(closeParen).toBeVisible();
    await closeParen.click();
    await expect(search).toHaveValue('(比特币)');
    await expect(search).not.toHaveAttribute('aria-invalid', 'true');
  });

  test('switches bare from:/msgtype: cleanly, builds grouped OR query by clicks only, and dismisses error panel on Escape', async ({
    page,
  }) => {
    const submittedQueries: string[] = [];
    await page.route('**/api/ui/messages?*', (route) => {
      submittedQueries.push(new URL(route.request().url()).searchParams.get('q') ?? '');
      return route.fulfill({ json: { messages: [], nextCursor: null } });
    });

    const search = page.getByPlaceholder(/搜索消息/);
    const toggleBtn = page.getByRole('button', { name: '展开或收起查询语法构建栏' });
    await toggleBtn.click();

    const toolbar = page.getByRole('toolbar', { name: '查询语法快捷构建' });
    await expect(toolbar).toBeVisible();

    // Clicking from: then msgtype: replaces bare from: instead of leaving broken `from: msgtype:`
    await toolbar.getByRole('button', { name: 'from:' }).click();
    await expect(search).toHaveValue('from:');
    await expect(toolbar.getByRole('button', { name: 'AND' })).toBeDisabled();
    await toolbar.getByRole('button', { name: 'msgtype:' }).click();
    await expect(search).toHaveValue('msgtype:');

    // Clear and build grouped query purely by clicking: (from:<member> OR msgtype:image )
    await page.getByRole('button', { name: '清空搜索' }).click();
    await toolbar.getByRole('button', { name: '( )' }).click();
    await toolbar.getByRole('button', { name: 'from:' }).click();
    await expect(page.locator('.from-suggest-item').first()).toBeVisible();
    await page.locator('.from-suggest-item').first().click();
    await toolbar.getByRole('button', { name: 'OR' }).click();
    await toolbar.getByRole('button', { name: 'msgtype:' }).click();
    await page.locator('.msgtype-suggest-item', { hasText: 'msgtype:image' }).click();

    const groupedValue = await search.inputValue();
    expect(validateSearchQuery(groupedValue).valid).toBe(true);
    expect(groupedValue).toMatch(/^\(from:\S+ OR msgtype:image\s*\)$/);

    await toolbar.getByRole('button', { name: '搜索' }).click();
    await expect.poll(() => submittedQueries.includes(groupedValue.trim())).toBe(true);

    // Invalid query error panel can be dismissed via Escape while keeping aria-invalid
    await search.fill('(unclosed');
    await expect(page.locator('.qb-syntax-error[role="alert"]')).toBeVisible();
    await search.press('Escape');
    await expect(toolbar).toBeHidden();
    await expect(search).toHaveAttribute('aria-invalid', 'true');
  });
});
