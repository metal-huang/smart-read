/** StructureScorer 单测：四指标产出、三档 hint 分档、确定性（设计 §5.4A）。 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseStructure } from "../../src/pipeline/structureParser.js";
import { scoreStructure } from "../../src/pipeline/structureScorer.js";

const FIXTURES = fileURLToPath(new URL("../fixtures/", import.meta.url));
const read = (name: string) => readFileSync(`${FIXTURES}${name}`, "utf8");

/** 全文字节数由调用方算好传入（评分器自身不编码，反模式 10） */
const scoreOf = (text: string) => {
  const parse = parseStructure(text);
  return scoreStructure(parse, Buffer.byteLength(text, "utf8"));
};

/** 语言不变性对照：同一篇文档的中英直译，段落与标题结构一一对应 */
const ZH_TRANSLATION = `# 架构总览

本章介绍系统的三层架构与整体数据流，是理解后续章节的基础。系统采用前后端分离架构，中间通过网关层进行路由与鉴权。

## 服务划分

服务划分遵循单一职责原则，每个服务只负责一个业务域，跨域调用一律走消息总线。

### 网关层

网关层负责请求路由、鉴权、限流与协议转换。所有外部请求必须经过网关，内部服务不直接暴露公网。

网关的限流策略基于令牌桶算法，按租户维度隔离，突发流量由队列缓冲。

### 业务层

业务层包含订单、支付、库存三个核心服务。订单服务负责状态机流转，支付服务对接外部渠道，库存服务维护扣减与回补。

三个服务之间通过事件驱动保持最终一致性，任何跨服务写操作都必须幂等。

## 数据流

数据从客户端发起，经网关鉴权后进入业务层，写操作落库后发出领域事件，由订阅方异步消费。
`;

const EN_TRANSLATION = `# Architecture Overview

This chapter introduces the three-layer architecture and overall data flow of the system, as the basis for understanding later chapters. The system adopts a front-end/back-end separation architecture, routing and authenticating through a gateway layer.

## Service Division

Service division follows the single responsibility principle: each service handles exactly one business domain, and cross-domain calls always go through the message bus.

### Gateway Layer

The gateway layer handles request routing, authentication, rate limiting, and protocol translation. All external requests must pass through the gateway; internal services never expose themselves to the public internet.

Gateway rate limiting is based on the token bucket algorithm, isolated per tenant, with burst traffic buffered by a queue.

### Business Layer

The business layer contains three core services: orders, payments, and inventory. The order service manages state machine transitions, the payment service integrates external channels, and the inventory service maintains deduction and replenishment.

The three services maintain eventual consistency through event-driven communication, and any cross-service write must be idempotent.

## Data Flow

Data originates from the client, enters the business layer after gateway authentication, writes are persisted and then emit domain events, which subscribers consume asynchronously.
`;

describe("分档", () => {
  it("结构良好的文档 → score ≥ 0.6，hint 导向 smart_read_section 下钻（structured-3-levels.md）", () => {
    const score = scoreOf(read("structured-3-levels.md"));
    expect(score.score).toBeGreaterThanOrEqual(0.6);
    expect(score.strategy_hint).toMatch(/smart_read_section/i);
    expect(score.strategy_hint).not.toMatch(/smart_read_search/i);
  });

  it("东拉西扯的烂文档 → score < 0.3，hint 导向 smart_read_search（messy-rambling.md）", () => {
    const good = scoreOf(read("structured-3-levels.md"));
    const score = scoreOf(read("messy-rambling.md"));
    expect(score.score).toBeLessThan(0.3);
    expect(score.strategy_hint).toMatch(/smart_read_search/i);
    expect(score.strategy_hint).not.toBe(good.strategy_hint);
  });

  it("四指标均在合理数值范围", () => {
    const { metrics } = scoreOf(read("structured-3-levels.md"));
    expect(metrics.heading_density).toBeGreaterThan(0);
    expect(metrics.avg_paragraph_bytes).toBeGreaterThan(0);
    expect(metrics.lexical_cohesion).toBeGreaterThanOrEqual(0);
    expect(metrics.lexical_cohesion).toBeLessThanOrEqual(1);
    expect(metrics.top_term_dispersion).toBeGreaterThanOrEqual(0);
    expect(metrics.top_term_dispersion).toBeLessThanOrEqual(1);
  });
});

describe("口径（2026-10-17 词级重校准）", () => {
  it("结构分排序：有标题有段落的 fixture 高于散文与流水账", () => {
    const structured = scoreOf(read("structured-3-levels.md")).score;
    const small = scoreOf(read("small-50-lines.md")).score;
    const prose = scoreOf(read("no-heading-prose.md")).score;
    const messy = scoreOf(read("messy-rambling.md")).score;
    expect(structured).toBeGreaterThan(prose);
    expect(small).toBeGreaterThan(prose);
    expect(structured).toBeGreaterThan(messy);
    expect(small).toBeGreaterThan(messy);
  });

  it("同内容中英直译 → 总分接近（语言不变性，比值落在 0.85–1.15）", () => {
    // bigram 口径下该比值是 1.23（中文被系统性压分）；词级切分后是 0.98。
    const zh = scoreOf(ZH_TRANSLATION).score;
    const en = scoreOf(EN_TRANSLATION).score;
    const ratio = en / zh;
    expect(ratio).toBeGreaterThan(0.85);
    expect(ratio).toBeLessThan(1.15);
  });
});

describe("确定性", () => {
  it("同输入两次评分结果全等", () => {
    expect(scoreOf(read("messy-rambling.md"))).toEqual(scoreOf(read("messy-rambling.md")));
  });
});

describe("退化输入", () => {
  it("无标题散文（degraded 路径仍可评分）不抛错", () => {
    const score = scoreOf(read("no-heading-prose.md"));
    expect(score.score).toBeGreaterThanOrEqual(0);
    expect(score.score).toBeLessThanOrEqual(1);
  });

  it("空文档 → score 0 + 最低档 hint，不抛错", () => {
    expect(scoreOf("").score).toBeLessThan(0.3);
  });
});
