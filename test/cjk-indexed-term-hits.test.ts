import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import type { SearchOpts } from '../src/core/types.ts';
import { buildCJKKeywordSql, type CjkKeywordCtx, type CjkKeywordVariant } from '../src/core/search/cjk-keyword-sql.ts';

const db = new PGlite();
beforeAll(async () => {
  await db.exec(`CREATE TABLE sources (id text PRIMARY KEY, archived boolean DEFAULT false);
    CREATE TABLE pages (id bigint PRIMARY KEY, slug text, title text, type text, source_id text,
      effective_date timestamptz, effective_date_source text, updated_at timestamptz,
      created_at timestamptz, frontmatter jsonb DEFAULT '{}');
    CREATE TABLE content_chunks (id bigint PRIMARY KEY, page_id bigint, chunk_index int,
      chunk_text text NOT NULL, chunk_source text, modality text, language text, symbol_type text);
    CREATE TABLE timeline_entries(page_id bigint, created_at timestamptz);
    INSERT INTO sources(id) VALUES('a'),('b');`);
  const bodies = ['wildcard csr ssl 東京会議', 'WILDCARD CSR SSL', 'wildcard wildcard wildcard',
    'csr 東京会議', 'ssl 東京会議', 'unrelated', 'book%_\\name csr', '😀😀😀 csr',
    '앨범작업 ssl', 'wildcard csr ssl', 'wildcard csr ssl wildcard csr ssl', 'wildcard-csr-ssl'];
  for (let i=1; i<=36; i++) {
    await db.query(`INSERT INTO pages VALUES($1,$2,$3,$4,$5,'2026-01-10','fixture','2026-01-11','2026-01-01',$6)`,
      [i, i===9 ? 'blocked/nine' : `page/${i}`, `title ${i}`, i%3 ? 'note' : 'person', i%2 ? 'a' : 'b', JSON.stringify({ visible: i%5!==0, tag:i%2?'keep':'other' })]);
    for (let j=0; j<3; j++) await db.query(`INSERT INTO content_chunks VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
      [i*10+j,i,j,bodies[(i+j)%bodies.length],j===1?'timeline':'compiled_truth',j===2?'image':'text',i%2?'ts':'python',i%3?'method':'class']);
  }
});
afterAll(() => db.close());
function context(overrides: Partial<CjkKeywordCtx> = {}): CjkKeywordCtx {
  return {limit:15,offset:0,innerLimit:40,sourceFactorCase:"CASE WHEN p.source_id='b' THEN 7.5 ELSE 1 END",
    hardExcludeClause:" AND p.slug NOT LIKE 'blocked/%'", visibilityClause:" AND (p.frontmatter->>'visible')::boolean",
    detailFilter:'',opts:undefined,dedup:true,...overrides};
}
async function equal(query: string, ctx = context(), variant: CjkKeywordVariant={match:'any'}) {
  const original=buildCJKKeywordSql(query,ctx,variant)!;
  const candidate=buildCJKKeywordSql(query,{...ctx,indexedTermMatches:true},variant)!;
  expect(candidate.params).toEqual(original.params);
  const a=(await db.query(original.sql,original.params)).rows;
  const b=(await db.query(candidate.sql,candidate.params)).rows;
  expect(b).toEqual(a); // complete ordered rows, exact scores, payload and pagination
  return {original,candidate,rows:b};
}
describe('complete indexed CJK OR term hits preserve the native contract',()=>{
  for (const query of ['wildcard csr ssl','WILDCARD csr','東京会議 wildcard','앨범작업 ssl',
    'book%_\\name csr','wildcard wildcard csr', 'absent csr',
    'wildcard csr ssl '+Array.from({length:37},(_,i)=>`rare${i}x`).join(' ')]) {
    test(`exact ordered rows: ${query.slice(0,50)}`,async()=>{
      const {candidate}=await equal(query);expect(candidate.sql).toContain('cjk_term_hits AS MATERIALIZED');
    });
  }
  test('preserves chunk-grain image candidates, offsets and page dedup',async()=>{
    for (const dedup of [false,true]) for (const offset of [0,2]) await equal('wildcard csr ssl',context({dedup,offset,limit:5,innerLimit:20}));
  });
  test('source/type/date/exclude/language/symbol/frontmatter and detail filters remain authoritative',async()=>{
    const filters: SearchOpts[] = [
      {sourceId:'a'}, {sourceIds:['a','b'],sourceId:'unused'}, {type:'note' as const},
      {types:['note','person']}, {exclude_slugs:['page/1','page/2']},
      {afterDate:'2026-01-09',beforeDate:'2026-01-11'},
      {afterDate:'2026-01-10',afterDateInclusive:true},
      {language:'ts',symbolKind:'method'}, {where:{tag:['keep']}},
    ];
    for (const opts of filters) await equal('wildcard csr ssl',context({opts}));
    await equal('wildcard csr ssl',context({detailFilter:" AND cc.chunk_source='compiled_truth'"}));
  });
  test('strict AND and existing capped candidates keep the original SQL and full supplied range',async()=>{
    for (const variant of [{match:'all' as const},{match:'any' as const,candidateIds:[10,11,20,21,30,31]}]) {
      const {original,candidate}=await equal('wildcard csr ssl',context(),variant);expect(candidate).toEqual(original);
    }
  });
  test('short/nonword terms and PGLite default remain on original shape',async()=>{
    for (const query of ['東京 csr','a csr','😀😀😀 csr','wildcard']) {
      const {candidate}=await equal(query);expect(candidate.sql).not.toContain('cjk_term_hits');
    }
    expect(buildCJKKeywordSql('wildcard csr',context(),{match:'any'})!.sql).not.toContain('cjk_term_hits');
  });
  test('late TF retains the complete boundary tie group, strong low-count TF and boosted sources',async()=>{
    // More equal first-sort keys than the original pool: keeping just N
    // arbitrary ties would lose the last, highest-TF rows and change output.
    for(let i=100;i<150;i++) {
      await db.query(`INSERT INTO pages VALUES($1,$2,$3,'note',$4,'2026-01-10','fixture','2026-01-11','2026-01-01','{"visible":true}')`,
        [i,`ties/${i}`,`tie ${i}`,i%2?'a':'b']);
      await db.query(`INSERT INTO content_chunks VALUES($1,$2,0,$3,'compiled_truth','text','ts','method')`,
        [i*10,i,('wildcard csr '+i+' ').repeat(i-99)]);
    }
    for(const dedup of [true,false]) {
      const {rows}=await equal('wildcard csr',context({dedup,limit:4,offset:2,innerLimit:9}));
      expect(rows.length).toBe(4);
    }
  });

  test('the complete intermediate hit relation itself respects the caller scope and filters',async()=>{
    const ctx=context({detailFilter:" AND cc.chunk_source='compiled_truth'",opts:{sourceId:'a',type:'note',
      exclude_slugs:['page/1'],language:'ts',symbolKind:'method',afterDate:'2026-01-09',beforeDate:'2026-01-11'}});
    const built=buildCJKKeywordSql('wildcard csr ssl',{...ctx,indexedTermMatches:true},{match:'any'})!;
    // Keep the typed ranked CTE to bind every parameter, but inspect all hits
    // before the final filter/limit can hide any outside-scope candidate.
    const inspect=built.sql.replace(/SELECT \* FROM best_per_page[\s\S]*$/, `
      SELECT count(*)::int AS hits, count(*) FILTER(WHERE
        p.source_id <> 'a' OR p.type <> 'note' OR p.slug='page/1' OR p.slug LIKE 'blocked/%'
        OR NOT (p.frontmatter->>'visible')::boolean OR cc.language <> 'ts' OR cc.symbol_type <> 'method'
        OR cc.chunk_source <> 'compiled_truth' OR cc.modality <> 'text')::int AS outside
      FROM cjk_term_hits h JOIN content_chunks cc ON cc.id=h.chunk_id JOIN pages p ON p.id=cc.page_id
      WHERE $9::int>=0 AND $10::int>=0`);
    const {rows}=await db.query<{hits:number;outside:number}>(inspect,built.params);
    expect(rows[0]!.hits).toBeGreaterThan(0);expect(rows[0]!.outside).toBe(0);
  });

  test('all matching terms remain in the full hit relation without an added cap',async()=>{
    const {candidate,rows}=await equal('wildcard csr ssl');expect(rows.length).toBeGreaterThan(0);
    expect(candidate.sql.match(/UNION ALL/g)).toHaveLength(2);
    const hits=candidate.sql.slice(0,candidate.sql.indexOf('ranked AS'));
    expect(hits).not.toContain('LIMIT');expect(hits).not.toContain('OFFSET');
  });
});
