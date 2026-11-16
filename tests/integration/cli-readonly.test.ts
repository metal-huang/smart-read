/**
 * CLI 只读行为的集成测试（DESIGN 20261114_配套CLI与MCP能力对齐 §八-3）。
 *
 * 这一组从 `cli-actions.test.ts` 拆出来独立成文件（2026-11-16）：它考的是同一件事的四个面——
 * 「CLI 只写 stdout，不写任何文件」——而 `cli-actions.test.ts` 已逼近 lint 的 500 行上限。
 *
 * 四个面：
 * ① `-o` 已移除，传它是未知旗标（三个动作一致）；
 * ② 真 shell 重定向（把 stdout fd 直接接到文件）的落盘字节与 stdout 逐字节相同；
 * ③ 三个动作的重定向都成立；
 * ④ 跑完三个动作后工作目录**递归**快照（路径 + 大小 + sha256）完全不变，源文件也不被改动。
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runCliProcess, runCliWithStdoutToFile, FAKE_HOME } from "../helpers/cli.js";

const FIXTURES = fileURLToPath(new URL("../fixtures/", import.meta.url));
const STRUCTURED = join(FIXTURES, "structured-3-levels.md");

/**
 * 本组独占的临时根（**不是** `helpers/cli` 的共享 `TMP`）。
 *
 * 共享 `TMP` 的 `afterAll` 会整棵删掉它，而 vitest 并行跑多个测试文件时，
 * 本组的递归快照会看到别的套件同时增删文件——那是假红（2026-11-16 实测：15 条并发误红）。
 * 只读断言要求目录内容由本组完全掌控，故独占子目录。
 */
const ROOT = fileURLToPath(new URL("../.tmp/cli-readonly/", import.meta.url));

/** 本组自己产生的重定向产物：快照前先清掉，免得上一轮残留污染基线 */
const OWN_ARTIFACTS = [
  "redirected.md",
  "redirected-outline.md",
  "redirected-section.md",
  "redirected-search.md",
  "out.md",
];

beforeAll(() => {
  mkdirSync(ROOT, { recursive: true });
  mkdirSync(FAKE_HOME, { recursive: true });
});

afterAll(() => {
  rmSync(ROOT, { recursive: true, force: true });
});

/**
 * 原「验收 3」整组（`-o` 写文件后 stdout 为空、文件与 stdout 一致）已随 `-o` 移除作废
 * （2026-11-16 用户拍板：CLI 只读，写文件由调用方 shell 重定向）。
 */
describe("-o 已移除（2026-11-16）：CLI 只写 stdout，存文件用 shell 重定向", () => {
  it("传 -o ⇒ unknown option，退出码 2，stdout 为空", async () => {
    const r = await runCliProcess([STRUCTURED, "服务划分", "-o", join(ROOT, "out.md")]);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("unknown option: -o");
    // 用法块里也不该再出现 -o
    expect(r.stderr).not.toContain("[-o PATH]");
  });

  it("-o 在三个动作上都是未知旗标（不是只有某个动作拒）", async () => {
    // 三个动作各跑一次；并行发起而不是 for-await，避免 no-await-in-loop
    const cases = [
      [STRUCTURED, "-o", "x.md"],
      [STRUCTURED, "--line", "5", "-o", "x.md"],
      [STRUCTURED, "--search", "q", "-o", "x.md"],
    ];
    const results = await Promise.all(cases.map((args) => runCliProcess(args)));
    results.forEach((r, i) => {
      expect(r.code, `expected -o rejected for ${JSON.stringify(cases[i])}`).toBe(2);
      expect(r.stderr).toContain("unknown option: -o");
    });
  });

  /**
   * P2-2（2026-11-16 审查返修）：真跑 shell 重定向。
   *
   * 旧版用 `writeFileSync(plain.stdout)` 再把文件读回来比——那等价于"把字符串写进文件再读"，
   * **完全不经过子进程的 stdout**，对 BOM、编码、行终止符转换一类问题必然假绿。
   * 现版把子进程 stdout 的 fd 直接接到文件（`stdio: [..., fd, ...]`，与 shell `>` 同一机制），
   * 再用 Buffer 逐字节比较，任何字节级差异都会红。
   */
  it("shell 重定向（`> out.md`）：落盘字节与 stdout 逐字节相同", async () => {
    const redirected = join(ROOT, "redirected.md");
    rmSync(redirected, { force: true });

    // ① 先取一次 stdout（无重定向）
    const plain = await runCliProcess([STRUCTURED, "服务划分"]);
    expect(plain.code).toBe(0);
    expect(plain.stderr).toBe("");
    expect(plain.stdout.length).toBeGreaterThan(0);

    // ② 再把 stdout fd 直接接到文件（这就是 shell `>` 做的事）
    const redirectedRun = await runCliWithStdoutToFile([STRUCTURED, "服务划分"], redirected);
    expect(redirectedRun.code).toBe(0);
    expect(redirectedRun.stderr).toBe("");

    // ③ Buffer 逐字节比较：不比字符串，避免编码归一掩盖差异
    const fromStdout = Buffer.from(plain.stdout, "utf8");
    const fromFile = readFileSync(redirected);
    expect(fromFile.equals(fromStdout)).toBe(true);
    expect(fromFile.length).toBe(fromStdout.length);
  });

  it("shell 重定向对三个动作都成立（outline / section / search）", async () => {
    const cases: Array<[string, string[]]> = [
      ["outline", [STRUCTURED]],
      ["section", [STRUCTURED, "服务划分"]],
      ["search", [STRUCTURED, "--search", "网关"]],
    ];
    const results = await Promise.all(
      cases.map(async ([label, args]) => {
        const target = join(ROOT, `redirected-${label}.md`);
        rmSync(target, { force: true });
        const plain = await runCliProcess(args);
        const toFile = await runCliWithStdoutToFile(args, target);
        return { label, plain, toFile, fileBytes: readFileSync(target) };
      }),
    );
    for (const { label, plain, toFile, fileBytes } of results) {
      expect(plain.code, `${label}: plain exit`).toBe(0);
      expect(toFile.code, `${label}: redirected exit`).toBe(0);
      expect(toFile.stderr, `${label}: redirected stderr`).toBe("");
      expect(fileBytes.equals(Buffer.from(plain.stdout, "utf8")), `${label}: byte-identical`).toBe(true);
    }
  });

  /**
   * P2-3（2026-11-16 审查返修）：只读断言加严。
   *
   * 旧版只比 `readdirSync(TMP).length`（顶层条目数）——看不到子目录新增、看不到文件内容被覆盖、
   * 看不到源文件被改，也没断言三次调用的退出码。现版对 TMP 做**递归**快照（相对路径 + 大小 + sha256），
   * 跑完三个动作后逐项比对，并断言三次退出码全为 0、源文件哈希不变。
   *
   * 已用变异实验验证过这条断言有牙（2026-11-16）：往 `runCli` 里加一行写文件后，
   * 本用例报 `expected [ 'mutation-probe.txt' ] to deeply equal []` 当场变红。
   */
  it("CLI 不产生任何文件：递归快照（路径+大小+哈希）前后完全一致", async () => {
    /** 递归快照：相对路径 → { size, sha256 }。目录不单独记录（空目录变化由路径集合体现） */
    const snapshot = (root: string): Map<string, string> => {
      const out = new Map<string, string>();
      const walk = (dir: string): void => {
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full);
            continue;
          }
          const rel = full.slice(root.length);
          const bytes = readFileSync(full);
          out.set(rel, `${bytes.length}:${createHash("sha256").update(bytes).digest("hex")}`);
        }
      };
      walk(root);
      return out;
    };

    // 快照前先清掉本组自己的产物，避免上一轮残留污染基线
    for (const stale of OWN_ARTIFACTS) rmSync(join(ROOT, stale), { force: true });

    const before = snapshot(ROOT);
    const sourceHashBefore = createHash("sha256").update(readFileSync(STRUCTURED)).digest("hex");

    const runs = await Promise.all([
      runCliProcess([STRUCTURED]),
      runCliProcess([STRUCTURED, "服务划分"]),
      runCliProcess([STRUCTURED, "--search", "网关"]),
    ]);
    runs.forEach((r, i) => {
      expect(r.code, `run ${i} exit`).toBe(0);
    });

    const after = snapshot(ROOT);

    // ① 路径集合完全相同（无新增、无删除，含子目录内的文件）
    expect([...after.keys()].sort()).toEqual([...before.keys()].sort());
    // ② 每个已存在文件的大小与哈希都没变（无覆盖写）
    for (const [rel, fingerprint] of before) {
      expect(after.get(rel), `${rel} changed`).toBe(fingerprint);
    }
    // ③ 被读的源文件本身没被改动
    const sourceHashAfter = createHash("sha256").update(readFileSync(STRUCTURED)).digest("hex");
    expect(sourceHashAfter).toBe(sourceHashBefore);
  });
});
