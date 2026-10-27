// gbrain patch 候选件附码：embed-pages handler（UDKB-229 径 B；
// pm229-B-single-page-fail-closed 收紧版）
// 语义（fail-closed）：job.data.slugs 必须——**缺 slug=拒**（禁全量
// stale 扫——pm229-B-single-page-fail-closed 裁定）；定向单页/多页
// 嵌入（runEmbedCore 仅 NULL 嵌入行——幂等）。
// 放置：src/commands/jobs-embed-pages.ts（jobs.ts import 注册）。
import type { BrainEngine } from '../core/engine.ts';
import { runEmbedCore } from './embed.ts';
import { isValidSourceId } from '../core/source-id.ts';

export function makeEmbedPagesHandler(engine: BrainEngine) {
  return async (job: { data: { slugs?: string[]; sourceId?: string } }) => {
    const sourceId = job.data?.sourceId;
    if (typeof sourceId !== 'string' || !isValidSourceId(sourceId)) {
      throw new Error('embed-pages requires an authenticated scalar sourceId');
    }
    const slugs = job.data?.slugs;
    // fail-closed 三段（11640 单页钉+受控集）：
    // ①缺/非数组=拒 ②长度>1=拒（单页钉——多页/野目标照收禁）
    // ③元素须非空串且匹配受控集 sop-case-evidence-*
    if (!Array.isArray(slugs) || slugs.length !== 1) {
      throw new Error(
        'embed-pages requires EXACTLY ONE slug (single-page pin — ' +
        'multi/wildcard targets rejected by design, 11640)');
    }
    const slug = slugs[0];
    if (typeof slug !== 'string' || !/^sop-case-evidence-[A-Za-z0-9-]+$/
        .test(slug)) {
      // 受控集：UDKB-229 发布页命名域（sop-case-evidence-*）
      throw new Error(
        'embed-pages slug outside the controlled set ' +
        'sop-case-evidence-* (fail-closed, 11640)');
    }
    const result = await runEmbedCore(engine,
                                      { slugs: [slug], sourceId, dryRun: false });
    if (result.failures !== 0) {
      throw new Error(`embed-pages failed for its source-bound target (${result.failures} failures)`);
    }
    // pin EmbedResult: {embedded, skipped, would_embed, ...} — no `pages`
    return { embedded: result.embedded, skipped: result.skipped };
  };
}
