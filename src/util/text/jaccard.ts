/** 通用集合 Jaccard 相似度（纯函数，不假设元素是词，也不依赖业务层）。 */

/** 集合 Jaccard 相似度（空集对空集记 0，避免「无词=完全相似」的虚高） */
export function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}
