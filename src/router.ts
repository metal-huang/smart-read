/**
 * 三个语义化阅读工具的公开入口，直接重导出 orchestrate/ 下的对应 handler。
 */
export { handleOutline } from "./orchestrate/outline.js";
export { handleSection } from "./orchestrate/section.js";
export { handleSearch } from "./orchestrate/search.js";
