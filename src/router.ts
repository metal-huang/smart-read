/**
 * 三个语义化工具的公开入口（PRD §3.1、DESIGN M2.5 §11 第 0 步；AGENTS.md §2.1 禁止单工具 + action 路由）。
 * 本文件直接重导出 orchestrate/ 下的三个同签名入口，零额外微任务包装与重复默认参数。
 */
export { handleOutline } from "./orchestrate/outline.js";
export { handleSection } from "./orchestrate/section.js";
export { handleSearch } from "./orchestrate/search.js";
