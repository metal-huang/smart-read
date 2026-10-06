/**
 * 行式编码单测：RFC 4180 转义矩阵 + "脏标题不得注入行列"的结构不变量（裁定 12④ fuzz 面）。
 */
import { describe, expect, it } from "vitest";
import { escapeCsvField, renderRowTable, type RowColumn, type RowValue } from "../../src/rowTable.js";
import { CONFIG } from "../../src/config.js";
import { parseCsv } from "../../tools/csv.js";

interface Item {
  name: string;
  text: string;
  n: number;
}

const COLUMNS: RowColumn<Item>[] = [
  { header: "name", get: (i) => i.name },
  { header: "text", get: (i) => i.text },
  { header: "n", get: (i) => i.n },
];

const many = (count: number): Item[] =>
  Array.from({ length: count }, (_, i) => ({ name: `n${i}`, text: `t${i}`, n: i }));

/** 对抗性取值：换行、CRLF、逗号、引号、引号在首尾、纯分隔符、CJK、emoji、制表、空格包裹、超长 */
const HOSTILE: string[] = [
  "普通标题",
  "含,逗号",
  '含"双引号"',
  "含\n换行",
  "含\r\n回车换行",
  '","',
  '"开头',
  '结尾"',
  "",
  "  前后空格  ",
  "制表\t符",
  "🚀 emoji 与 中文 混排",
  '注入尝试\r\n第二行,伪造列",x',
  "a".repeat(500),
  '逗号,引号"和\n换行混杂',
];

describe("escapeCsvField", () => {
  it("干净字段不加引号", () => {
    expect(escapeCsvField("普通标题")).toBe("普通标题");
    expect(escapeCsvField("")).toBe("");
  });

  it("含逗号/引号/CR/LF 才加引号，内部引号翻倍", () => {
    expect(escapeCsvField("a,b")).toBe('"a,b"');
    expect(escapeCsvField('a"b')).toBe('"a""b"');
    expect(escapeCsvField("a\nb")).toBe('"a\nb"');
    expect(escapeCsvField("a\r\nb")).toBe('"a\r\nb"');
  });
});

describe("行式与 JSON 两种载体的切换阈值（裁定 12④：≥20 行走行式）", () => {
  it("整表行数不足阈值时保持 JSON 数组", () => {
    const table = renderRowTable(many(3), COLUMNS, 3);
    expect(table.encoding).toBe("json");
    expect(table.value).toHaveLength(3);
  });

  it("达到阈值转行式，首行是表头", () => {
    const items = many(CONFIG.rowTableMinRows);
    const table = renderRowTable(items, COLUMNS, items.length);
    expect(table.encoding).toBe("rows");
    expect(parseCsv(table.value as string)[0]).toEqual(["name", "text", "n"]);
  });

  it("末窗条目数少于阈值也不改载体（按整表规模定，窗口不得两种形态混发）", () => {
    const items = many(5);
    const table = renderRowTable(items, COLUMNS, 30); // 整表 30 行，本窗只装 5 行
    expect(table.encoding).toBe("rows");
    expect(parseCsv(table.value as string)).toHaveLength(6); // 表头 + 5 行
  });
});

describe("转义 fuzz 矩阵：脏取值进、原值出", () => {
  it.each(HOSTILE.map((text, i) => [i, text] as const))("#%i 往返全等", (_i, text) => {
    const items = many(CONFIG.rowTableMinRows).map((it, idx) => (idx === 0 ? { ...it, text } : it));
    const table = renderRowTable(items, COLUMNS, items.length);
    expect(table.encoding).toBe("rows");
    const rows = parseCsv(table.value as string);
    expect(rows[1]![1]).toBe(text);
  });

  it.each(HOSTILE.map((text, i) => [i, text] as const))("#%i 不得注入额外行列", (_i, text) => {
    const table = renderRowTable(
      many(CONFIG.rowTableMinRows).map((it) => ({ ...it, text })),
      COLUMNS,
      CONFIG.rowTableMinRows,
    );
    const rows = parseCsv(table.value as string);
    expect(rows).toHaveLength(CONFIG.rowTableMinRows + 1); // 表头 + 每条目一行
    expect(rows.every((r) => r.length === COLUMNS.length)).toBe(true);
  });

  it("null / undefined 取值编码为空串（列数不变）", () => {
    const withNull: RowColumn<{ v: RowValue }>[] = [{ header: "v", get: (x) => x.v }];
    const rows = parseCsv(renderRowTable([{ v: null }, { v: "x" }], withNull, CONFIG.rowTableMinRows).value as string);
    expect(rows).toEqual([["v"], [""], ["x"]]);
  });
});
