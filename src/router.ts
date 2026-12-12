/**
 * 三个语义化工具的公开入口（PRD §3.1、DESIGN M2.5 §11 第 0 步；AGENTS.md §2.1 禁止单工具 + action 路由）。
 * 本文件只做同签名薄转发；文档加载、版本核对、解析缓存、分页截断与响应组装位于 orchestrate/。
 */

import { handleOutline as orchestrateOutline } from "./orchestrate/outline.js";
import { handleSection as orchestrateSection } from "./orchestrate/section.js";
import { handleSearch as orchestrateSearch } from "./orchestrate/search.js";
import { cwdAnchor, type PathAnchor } from "./roots.js";
import { type Runtime } from "./runtime.js";
import { type Envelope, type OutlineArgs, type SearchArgs, type SectionArgs } from "./types.js";

export async function handleOutline(args: OutlineArgs, rt: Runtime, anchor: PathAnchor = cwdAnchor): Promise<Envelope> {
  return orchestrateOutline(args, rt, anchor);
}

export async function handleSection(args: SectionArgs, rt: Runtime, anchor: PathAnchor = cwdAnchor): Promise<Envelope> {
  return orchestrateSection(args, rt, anchor);
}

export async function handleSearch(args: SearchArgs, rt: Runtime, anchor: PathAnchor = cwdAnchor): Promise<Envelope> {
  return orchestrateSearch(args, rt, anchor);
}
