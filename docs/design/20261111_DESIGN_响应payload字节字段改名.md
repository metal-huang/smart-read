# DESIGN：响应 payload 字节字段改名

> 交付状态：**已完结（2026-11-12 定稿）**。查证：`git log d38f457..cd45e24`；独立审查与 `54104df` 文档更正。
> 日期：2026-11-11 · 状态：**已按该设计实现并审查收口（2026-11-12）**
> 范围：公共响应信封顶层 `size_bytes` 的命名；不改变任何数值、文件/章节字节字段或遥测字段名。

## 一、问题

公共响应信封顶层 `size_bytes` 与 outline 的 `payload.file_meta.size_bytes` 同名但不同义。真实使用反馈中，调用方会把顶层响应负载大小误看成磁盘文件大小。

现行构造是：

```ts
const text = JSON.stringify(input.payload ?? null);
// 顶层字段 = Buffer.byteLength(text, "utf8")
```

所以它只表示 **payload 的 JSON UTF-8 字节数**，不包含 `structure_level`、`doc_version`、`payload` 键名、notices、hints 等信封其余部分。2026-11-11 用户据此拍板改名为 `payload_bytes`，而不是原反馈曾建议但范围更宽的 `response_bytes`。

## 二、契约变更

唯一 wire 改名：

```diff
{
- "size_bytes": 2548,
+ "payload_bytes": 2548,
  "payload": { ... }
}
```

- 数值算法完全不变：`Buffer.byteLength(JSON.stringify(payload ?? null), "utf8")`。
- `payload.file_meta.size_bytes` 继续表示磁盘文件字节数，不改。
- `children[].size_bytes`、outline 条目 `size_bytes`、section 的 `subtree_bytes` 等章节规模字段不改。
- 遥测 `response_bytes` 名称不改，值改为读取 `envelope.payload_bytes`；遥测 `size_bytes` 仍是文件大小。
- v1 未发布，直接替换，不提供 `size_bytes` 别名、双发或兼容开关。
- 不改 40 KB 计量规则，不把字段改去计算整个信封；本单元只解决命名歧义。

## 三、实现边界

定向修改，禁止全仓机械替换所有 `size_bytes`：

- `src/types.ts`：`Envelope` 顶层字段。
- `src/envelope.ts`：构造与遥测取值。
- 构造模拟 Envelope 的测试与断言：顶层字段更新；文件、章节和遥测字段保持原名。
- PRD 及修订历史、README 双档、相关 DESIGN/IMPL 的现行契约说明同步；历史快照只在会误导现行实现时定点回写。
- 新建 IMPL 记录改动与验证，本篇补实现指针；无新依赖。

## 四、验收

1. 三个工具的真实成功响应都带 `payload_bytes` 且不带顶层 `size_bytes`，其值逐字节等于 `Buffer.byteLength(JSON.stringify(payload ?? null), "utf8")`。
2. 业务失败响应同样遵循新字段；`file_meta.size_bytes` 与文件 stat 一致，证明两类含义没有串。
3. 遥测 `response_bytes` 等于响应 `payload_bytes`，遥测 `size_bytes` 仍等于文件大小；候选响应回校不得重复计量。
4. `children[].size_bytes` 与 outline 尾注保持原名原值。
5. 旧字段名只作历史叙述存在；现行类型、构造和测试不再把顶层 `size_bytes` 当响应字段。
6. 先在旧实现运行新字段测试并确认失败，再修改至全绿；运行定向测试、`npm run check`、`npm run check:perf` 与 `npm run check:full`，随后独立对抗审查与实现侧复核。

## 五、否决

- `response_bytes`：容易被理解为整个响应信封字节数，与实际只量 payload 不符，用户已否决。
- 保留顶层 `size_bytes`：无法消除真实使用中的文件大小误读，用户已否决。
- 同时计算整个信封并改名：会扩大契约变更与性能回校范围，不在本单元。

实现落地、旧红证据与验证命令见 [IMPL 响应 payload 字节字段改名](../tech/impl/20261112_IMPL_响应payload字节字段改名.md)。独立审查无产品行为问题，文档数字已由 `54104df` 更正，本篇已完结。
