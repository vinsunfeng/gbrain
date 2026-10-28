import { afterAll, describe, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { buildCJKOccurrenceCountSql } from '../src/core/search/cjk-keyword-sql.ts';

const db = new PGlite();
afterAll(() => db.close());
const old = "(LENGTH(cc.chunk_text) - LENGTH(REPLACE(cc.chunk_text, $2, ''))) / NULLIF(LENGTH($2), 0)::real";
async function compare(text: string, term: string) {
  const { rows } = await db.query<{ actual: number | null; expected: number | null; equal: boolean }>(
    `SELECT ${buildCJKOccurrenceCountSql(2)} AS actual, ${old} AS expected,
       (${buildCJKOccurrenceCountSql(2)}) IS NOT DISTINCT FROM (${old}) AS equal
     FROM (SELECT $1::text AS chunk_text) cc`, [text, term]);
  return rows[0]!;
}

describe('CJK occurrence count retains character-formula scores', () => {
  for (const [text, term, count] of [
    ['aaaaa', 'aa', 2], ['AaA aa AA', 'aa', 1], ['证书证书证', '证书', 2],
    ['😀证书😀证书', '😀', 2], ['e\u0301é e\u0301', 'e\u0301', 2],
    ['%_x%_x', '%_', 2], ['missing', 'ssl', 0], ['', 'ssl', 0], ['ssl', '', null],
  ] as const) {
    test(`non-overlapping case-sensitive count ${JSON.stringify([text, term])}`, async () => {
      const result = await compare(text, term);
      expect(result.equal).toBe(true);
      expect(result.actual).toBe(count);
    });
  }
  test('all terms retain exact scores over mixed UTF8 fixtures', async () => {
    for (let i=1; i<=40; i++) for (const term of ['证书', 'ssl', '😀', 'e\u0301', 'absent']) {
      expect((await compare(('证书 ssl 😀 e\u0301 '+i).repeat(i), term)).equal).toBe(true);
    }
  });
  test('large text preserves old real-division rounding rather than changing a score', async () => {
    // The original denominator is real: a >2^24 character term rounds.
    // Integer byte division would yield one, changing the old score.
    const term = 'a'.repeat(16_777_217);
    const result = await compare(term, term);
    expect(result.equal).toBe(true);
    expect(result.actual).toBe(result.expected);
    expect(result.actual).not.toBe(1);
  }, 20000);
});
