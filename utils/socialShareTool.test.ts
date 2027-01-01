/**
 * read_share_excerpts 的真实代码链路测试（执行卡 t_75dd49a5）。
 *
 * 链路：分享卡在上下文里 → 工具 schema → 模型 tool_calls（fixture 模型）→ 执行器 →
 * 真实 HTTP 契约（fetch 桩把请求交给服务端真实的 buildExcerpts 生成响应）→ tool result →
 * 下一跳请求 → 最终回复；再把 call/result 成对落进 metadata，下一轮投影真的读得回来。
 *
 * 说明：fetch 是桩（不连真实网络），但响应体由仓库里真实的 worker/social-content/excerpts
 * 生成，不是编造的执行输出；模型输出是 fixture（测试本来就无法调真实模型）。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildExcerpts, estimateTokens } from '../worker/social-content/excerpts';
import type { ContentRecord, ShareAttachment } from './socialContent/types';
import { normalizeMessageContent } from './messageFormat';
import { DB, openDB } from './db';
import { buildToolResultMessage } from './toolCallCompat';
import {
  attachShareExcerptPairs,
  buildShareExcerptsTool,
  createShareExcerptTurn,
  dispatchShareExcerptToolCall,
  executeShareExcerptToolCall,
  pickShareExcerptTurnAnchor,
  prepareShareExcerptTurn,
  renderShareExcerptPairProjection,
  resolveShareExcerptTarget,
  SHARE_EXCERPT_LIMITS,
  SHARE_EXCERPT_META_KEY,
  SHARE_EXCERPTS_TOOL_NAME,
  ShareExcerptBudget,
  ShareExcerptPairRecorder,
  ShareExcerptPairOutbox,
  hasReadableShareExcerptTarget,
} from './socialShareTool';

const BASE = 'https://os.example.com';
const TOKEN = 'client-token';
const CONTENT_ID = 'bilibili:public:BV1xx411c7mD';
const SHARE_REF = 'shr_0123456789abcdef0123456789abcdef';

const transcriptSegments = [
  '第一段字幕：这个视频讲了浏览器里装一个虚拟手机系统。'.repeat(6),
  '第二段字幕：角色会在聊天里跟你讨论分享的链接内容。'.repeat(6),
  '第三段字幕：字幕是按时间轴切片的，超出预算会返回 cursor。'.repeat(6),
  '第四段字幕：第四段的细节说明，讲到预算和投影的关系。'.repeat(6),
  '第五段字幕：第五段继续展开，说明为什么片段要有界。'.repeat(6),
  '第六段字幕：第六段讲评论样本和字幕分轨的区别。'.repeat(6),
  '第七段字幕：第七段讲重试、版本与 VERSION_UNAVAILABLE。'.repeat(6),
  '第八段字幕：最后一句是结论，读到这里就够了。'.repeat(6),
];

function contentRecord(over: Partial<ContentRecord> = {}): ContentRecord {
  return {
    schemaVersion: 1,
    id: CONTENT_ID,
    platform: 'bilibili',
    sourceId: 'public',
    externalId: 'BV1xx411c7mD',
    author: { id: null, name: '夹具UP主', avatarUrl: null, profileUrl: null },
    title: '夹具视频标题',
    text: '这是视频简介正文。\n\n第二段正文。',
    media: [],
    canonicalUrl: 'https://www.bilibili.com/video/BV1xx411c7mD',
    publishedAt: 1_700_000_000_000,
    fetchedAt: 1_700_000_100_000,
    updatedAt: null,
    attribution: {
      platformName: 'B站',
      authorName: '夹具UP主',
      sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD',
      retrievalMethod: 'fixture',
      license: null,
    },
    status: 'available',
    visibility: 'public',
    counts: { likes: null, comments: null },
    contentRevision: 3,
    body: { availability: 'available', text: '这是视频简介正文。\n\n第二段正文。', truncated: false, originalLength: 20 },
    images: [],
    transcripts: [
      {
        id: 'native-zh',
        partKey: null,
        kind: 'native_caption',
        language: 'zh',
        provider: 'bilibili',
        availability: 'available',
        segments: transcriptSegments.map((text, i) => ({
          id: `s${i}`,
          startMs: i * 20_000,
          endMs: (i + 1) * 20_000,
          text,
        })),
        plainText: transcriptSegments.join('\n'),
        truncated: false,
        originalLength: transcriptSegments.join('\n').length,
        fetchedAt: 1_700_000_100_000,
        sourceRef: `${CONTENT_ID}#transcript`,
      },
    ],
    commentsSample: null,
    summary: null,
    fieldProvenance: {},
    limits: { maxTextChars: 200000, maxResponseBytes: 256 * 1024, truncated: false, notes: [] },
    ...over,
  };
}

function attachment(over: Partial<ShareAttachment> = {}): ShareAttachment {
  return {
    schemaVersion: 1,
    shareRef: SHARE_REF,
    messageId: '101',
    conversationId: 'char-1',
    characterId: 'char-1',
    occurrenceSpans: [{ start: 3, end: 62 }],
    originalUrl: 'https://www.bilibili.com/video/BV1xx411c7mD',
    platform: 'bilibili',
    sourceId: 'public',
    resolvedUrl: 'https://www.bilibili.com/video/BV1xx411c7mD',
    canonicalUrl: 'https://www.bilibili.com/video/BV1xx411c7mD',
    openUrl: 'https://www.bilibili.com/video/BV1xx411c7mD',
    contentId: CONTENT_ID,
    partKey: null,
    state: 'ready',
    revision: 4,
    attempt: 1,
    createdAt: 1,
    updatedAt: 2,
    error: null,
    preview: {
      title: '夹具视频标题',
      authorName: '夹具UP主',
      platformName: 'B站',
      siteName: 'B站',
      coverUrl: null,
      excerpt: '这是视频简介正文',
    },
    contextProjection: {
      projectionVersion: 1,
      shareRef: SHARE_REF,
      contentId: CONTENT_ID,
      contentRevision: 3,
      stateAtFreeze: 'ready',
      summaryText: 'B站 · 夹具UP主：夹具视频标题：这是视频简介正文',
      evidenceCoverage: ['title', 'text', 'transcript'],
      reason: null,
      frozenAt: 2,
    },
    ...over,
  };
}

function userMessage(att: ShareAttachment = attachment()) {
  return {
    id: 101,
    charId: 'char-1',
    role: 'user' as const,
    type: 'text' as const,
    content: '看这个 https://www.bilibili.com/video/BV1xx411c7mD 讲了什么？',
    timestamp: 10,
    metadata: { shares: { version: 1, attachments: [att] } },
  };
}

interface HttpCall {
  url: string;
  method: string;
  token: string | null;
  body: any;
}

/** 桩：把请求交给服务端真实 buildExcerpts，返回真实形状的响应（不编造执行输出）。
 *  byId 可按 contentId 提供不同内容（多卡场景要证明「读的是这张卡，不是那张」）。 */
function stubShareServer(
  record: ContentRecord | null = contentRecord(),
  byId: Record<string, ContentRecord> = {},
) {
  const calls: HttpCall[] = [];
  const fetchMock = vi.fn(async (input: any, init?: any) => {
    const url = String(typeof input === 'string' ? input : input?.url ?? input);
    const headers = new Headers(init?.headers || {});
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    calls.push({ url, method: String(init?.method || 'GET'), token: headers.get('x-client-token'), body });
    const m = /\/agent\/v1\/social\/items\/(.+)\/excerpts$/.exec(url);
    if (!m) return new Response(JSON.stringify({ error: 'not_found' }), { status: 404 });
    const effective = byId[decodeURIComponent(m[1])] ?? record;
    if (!effective) return new Response(JSON.stringify({ error: 'CONTENT_NOT_FOUND' }), { status: 404 });
    try {
      const result = buildExcerpts(effective, {
        contentRevision: Number(body?.contentRevision),
        query: typeof body?.query === 'string' ? body.query : null,
        fields: Array.isArray(body?.fields) ? body.fields : ['text'],
        partKey: typeof body?.partKey === 'string' ? body.partKey : null,
        cursor: typeof body?.cursor === 'string' ? body.cursor : null,
        maxTokens: Number(body?.maxTokens) || 0,
      });
      return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } });
    } catch (err: any) {
      if (String(err?.name || '').includes('VersionUnavailable')) {
        return new Response(JSON.stringify({ error: 'VERSION_UNAVAILABLE' }), { status: 409 });
      }
      return new Response(JSON.stringify({ error: 'INTERNAL' }), { status: 500 });
    }
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock };
}

const endpoint = { base: BASE, token: TOKEN };

function makeTurn(messages: any[] = [userMessage()], opts: { budget?: ShareExcerptBudget } = {}) {
  return createShareExcerptTurn(messages, { endpoint, now: () => 1_000, budget: opts.budget })!;
}

/** 还原 useChatAI 里的调用形状：模型给 tool_call，执行器跑，结果回填。 */
async function runToolCall(turn: any, args: Record<string, unknown>, id = 'call_1') {
  const toolCall = toolCallFor(args, id);
  const outcome = await executeShareExcerptToolCall({ toolCall, turn });
  return { toolCall, outcome };
}

function toolCallFor(args: Record<string, unknown>, id = 'call_1') {
  return {
    id,
    type: 'function',
    function: { name: SHARE_EXCERPTS_TOOL_NAME, arguments: JSON.stringify(args) },
  };
}

/** 每张卡一份内容记录（多卡场景要证明读到的是这张卡的字幕，不是那张的）。 */
function cardRecord(contentId: string, marker: string): ContentRecord {
  const base = contentRecord();
  return {
    ...base,
    id: contentId,
    externalId: contentId.split(':').pop() || contentId,
    title: `${marker}标题`,
    transcripts: [
      {
        ...base.transcripts[0],
        segments: [{ id: 's0', startMs: 0, endMs: 1000, text: `${marker}字幕片段内容` }],
        plainText: `${marker}字幕片段内容`,
      },
    ],
  };
}

/** 两张卡的分享消息：shareRef 前 12 字符（旧短引用口径）完全相同 → 短引用必然歧义。 */
const DUAL = {
  idA: 'bilibili:public:AAA',
  idB: 'bilibili:public:BBB',
  refA: 'shr_0123456789aa' + 'a'.repeat(20),
  refB: 'shr_0123456789bb' + 'b'.repeat(20),
  urlA: 'https://a.example/1',
  urlB: 'https://b.example/2',
};

function dualCardMessage() {
  const content = `看 ${DUAL.urlA} 和 ${DUAL.urlB} 讲什么？`;
  const mk = (shareRef: string, contentId: string, url: string, messageId: string): ShareAttachment =>
    attachment({
      shareRef,
      contentId,
      messageId,
      originalUrl: url,
      resolvedUrl: url,
      canonicalUrl: url,
      openUrl: url,
      occurrenceSpans: [{ start: content.indexOf(url), end: content.indexOf(url) + url.length }],
      preview: { ...attachment().preview!, title: `${shareRef.slice(14, 16)}标题` },
      contextProjection: { ...attachment().contextProjection!, shareRef, contentId, contentRevision: 3 },
    });
  return {
    id: 201,
    charId: 'char-1',
    role: 'user' as const,
    type: 'text' as const,
    content,
    timestamp: 10,
    metadata: {
      shares: {
        version: 1,
        attachments: [mk(DUAL.refA, DUAL.idA, DUAL.urlA, '101'), mk(DUAL.refB, DUAL.idB, DUAL.urlB, '102')],
      },
    },
  };
}

/** 内存版 metadata 存档：行为与 DB.updateMessageMetadata + attachShareExcerptPairs 一致。 */
function memoryStore() {
  const store = new Map<number, any>();
  const writes: Array<{ id: number; ids: string[] }> = [];
  const saver = async (id: number, records: readonly any[]) => {
    writes.push({ id, ids: records.map((r) => r.toolCallId) });
    store.set(id, attachShareExcerptPairs(store.get(id), records));
  };
  return { store, writes, saver };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('read_share_excerpts · 工具声明', () => {
  it('schema 只暴露 shareRef/contentId/query/fields/partKey/cursor/maxTokens/contentRevision，不含任何地址/凭据字段', () => {
    const tool = buildShareExcerptsTool();
    expect(tool.type).toBe('function');
    expect(tool.function.name).toBe(SHARE_EXCERPTS_TOOL_NAME);
    const props = Object.keys(tool.function.parameters.properties as Record<string, unknown>).sort();
    expect(props).toEqual(
      ['contentId', 'contentRevision', 'cursor', 'fields', 'maxTokens', 'partKey', 'query', 'shareRef'].sort(),
    );
    for (const forbidden of ['url', 'baseUrl', 'token', 'scope', 'endpoint']) {
      expect(props).not.toContain(forbidden);
    }
    expect(tool.function.parameters.additionalProperties).toBe(false);
  });

  it('只有「能读」的卡才算可注入：失败/解析中的卡不算', () => {
    const readable = createShareExcerptTurn([userMessage()], { endpoint })!;
    expect(hasReadableShareExcerptTarget(readable)).toBe(true);
    const failed = createShareExcerptTurn([userMessage(attachment({ state: 'failed' }))], { endpoint })!;
    expect(hasReadableShareExcerptTarget(failed)).toBe(false);
    expect(hasReadableShareExcerptTarget(null)).toBe(false);
  });

  it('只有分享卡不在场时返回 null（不注入工具 = 旧行为）', () => {
    expect(createShareExcerptTurn([{ metadata: undefined }], { endpoint })).toBeNull();
    expect(createShareExcerptTurn([], { endpoint })).toBeNull();
  });
});

describe('read_share_excerpts · 真实链路（fixture 模型 + 真实 excerpts 服务逻辑）', () => {
  it('分享卡在场 → schema → 模型调用 → HTTP excerpts → tool result → 下一跳请求 → 最终回复', async () => {
    const { calls } = stubShareServer();
    const user = userMessage();

    // 1) 卡在上下文里，且投影是 shareRef + 简介（模型看不到原始长链接里的大段正文）
    const projection = normalizeMessageContent(user as any, '角色', '我');
    // 模型可见标识就是它之后要拿去调工具的那个值（完整 shareRef）——从真实投影里取，不另起一份。
    const visibleShareRef = /\[分享 ([^\]\s]+)\]/.exec(projection)?.[1] ?? '';
    expect(visibleShareRef).toBe(SHARE_REF);
    expect(projection).toContain(`[分享 ${SHARE_REF}]`);
    expect(projection).toContain('简介：');

    // 2) 工具注入：有卡才建 turn；schema 来自本模块
    const turn = makeTurn([user]);
    expect(turn.targets.size).toBe(1);
    const tools = [buildShareExcerptsTool()];
    expect(tools[0].function.name).toBe(SHARE_EXCERPTS_TOOL_NAME);

    // 3) fixture 模型第一跳：要求读字幕
    const modelTurn1 = {
      role: 'assistant' as const,
      content: '我看看字幕说了什么',
      tool_calls: [
        {
          id: 'call_1',
          type: 'function',
          // 模型只能照抄上下文里看到的引用 → 直接用投影里提取出的那个值（不偷看 metadata 的完整 ID）
          function: { name: SHARE_EXCERPTS_TOOL_NAME, arguments: JSON.stringify({ shareRef: visibleShareRef, fields: ['transcript'] }) },
        },
      ],
    };
    const loopMessages: any[] = [
      { role: 'system', content: 'you are a character' },
      { role: 'user', content: projection },
      modelTurn1,
    ];

    // 4) 执行器真的发出请求（走 fetchShareExcerpts 的 URL/请求体契约）
    const outcome = await executeShareExcerptToolCall({ toolCall: modelTurn1.tool_calls[0], turn });
    expect(outcome.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${BASE}/agent/v1/social/items/${encodeURIComponent(CONTENT_ID)}/excerpts`);
    expect(calls[0].method).toBe('POST');
    expect(calls[0].token).toBe(TOKEN);
    expect(calls[0].body.contentRevision).toBe(3); // 卡片版本，不是模型给的
    expect(calls[0].body.maxTokens).toBe(
      SHARE_EXCERPT_LIMITS.perCallTokens - SHARE_EXCERPT_LIMITS.envelopeTokens - SHARE_EXCERPT_LIMITS.serverSegmentOvershootTokens,
    );

    // 5) 结果里是真实切片文本（来自服务端 buildExcerpts 处理夹具内容）
    expect(outcome.text).toContain('第一段字幕');
    expect(outcome.text).toContain('transcript');
    expect(outcome.text).toContain('可续读：cursor=');
    expect(outcome.chargedTokens).toBeLessThanOrEqual(SHARE_EXCERPT_LIMITS.perCallTokens);

    // 6) tool result 与 call 成对（同一 tool_call_id）
    const toolMsg = buildToolResultMessage(modelTurn1.tool_calls[0], outcome.text);
    expect(toolMsg.role).toBe('tool');
    expect(toolMsg.tool_call_id).toBe('call_1');
    loopMessages.push(toolMsg);

    // 7) 下一跳请求（投影）里成对存在 assistant.tool_calls + role:tool
    const assistantIdx = loopMessages.findIndex((m) => Array.isArray(m.tool_calls));
    expect(assistantIdx).toBeGreaterThanOrEqual(0);
    expect(loopMessages[assistantIdx + 1].role).toBe('tool');
    expect(loopMessages[assistantIdx + 1].tool_call_id).toBe(loopMessages[assistantIdx].tool_calls[0].id);

    // 8) fixture 模型第二跳：拿着片段给最终回复
    const finalReply = { role: 'assistant' as const, content: `字幕里说：${'第一段字幕'}` };
    expect(finalReply.content).toContain('第一段字幕');

    // 9) 落历史：call/result 成对进 metadata，下一轮投影读得回来（不是孤立片段）
    let stored: any = null;
    const db = {
      updateMessageMetadata: async (_id: number, updater: (prev: any) => any) => {
        stored = updater(stored);
      },
    };
    await db.updateMessageMetadata(10, (prev: any) => attachShareExcerptPairs(prev, turn.calls));
    expect(stored[SHARE_EXCERPT_META_KEY]).toBeDefined();
    const pair = stored[SHARE_EXCERPT_META_KEY].pairs[0];
    expect(pair.call.toolCallId).toBe('call_1');
    expect(pair.call.args.shareRef).toBe(visibleShareRef);
    expect(pair.result.text).toContain('第一段字幕');

    const nextRound = normalizeMessageContent(
      { id: 10, charId: 'char-1', role: 'assistant', type: 'text', content: finalReply.content, timestamp: 20, metadata: stored } as any,
      '角色',
      '我',
    );
    expect(nextRound).toContain('read_share_excerpts 记录');
    expect(nextRound).toContain(SHARE_REF);
    expect(nextRound).toContain('第一段字幕');
  });

  it('contentId 也能定位同一张卡，且版本以卡片为准（模型传错版本不影响）', async () => {
    const { calls } = stubShareServer();
    const turn = makeTurn();
    const { outcome } = await runToolCall(turn, { contentId: CONTENT_ID, contentRevision: 999, fields: ['transcript'] });
    expect(outcome.ok).toBe(true);
    expect(calls[0].body.contentRevision).toBe(3);
  });

  it('服务端 VERSION_UNAVAILABLE / CONTENT_NOT_FOUND 如实返回结构化失败，并要求基于简介回答', async () => {
    stubShareServer(null); // 404 CONTENT_NOT_FOUND
    const turnMissing = makeTurn();
    const missing = await runToolCall(turnMissing, { shareRef: SHARE_REF });
    expect(missing.outcome.ok).toBe(false);
    expect(missing.outcome.code).toBe('CONTENT_NOT_FOUND');
    expect(missing.outcome.text).toContain('不要声称自己读过');

    const versionedTurn = createShareExcerptTurn([userMessage(attachment({
      contextProjection: { ...attachment().contextProjection!, contentRevision: 99 },
    }))], { endpoint, now: () => 1_000 })!;
    stubShareServer(contentRecord({ contentRevision: 3 }));
    const stale = await runToolCall(versionedTurn, { shareRef: SHARE_REF });
    expect(stale.outcome.ok).toBe(false);
    expect(stale.outcome.code).toBe('VERSION_UNAVAILABLE');
    expect(stale.outcome.text).toContain('基于这张分享卡里已有的简介回答');
  });
});

describe('read_share_excerpts · 预算（单次/轮次/并发）', () => {
  it('模型传入的 maxTokens 不被信任：夹紧到单次 1200', async () => {
    const { calls } = stubShareServer();
    const turn = makeTurn();
    const { outcome } = await runToolCall(turn, { shareRef: SHARE_REF, fields: ['transcript'], maxTokens: 999999 });
    expect(outcome.ok).toBe(true);
    expect(calls[0].body.maxTokens).toBe(
      SHARE_EXCERPT_LIMITS.perCallTokens - SHARE_EXCERPT_LIMITS.envelopeTokens - SHARE_EXCERPT_LIMITS.serverSegmentOvershootTokens,
    );
    expect(outcome.chargedTokens).toBeLessThanOrEqual(SHARE_EXCERPT_LIMITS.perCallTokens);
  });

  it('单次收费按自身保守口径重算，不用服务端自报 tokenEstimate', async () => {
    stubShareServer();
    const turn = makeTurn();
    const { outcome } = await runToolCall(turn, { shareRef: SHARE_REF, fields: ['transcript'] });
    // 自己算的：结果全文码点数 = chargedTokens（保守口径，每码点 1 token）
    expect(outcome.chargedTokens).toBe(estimateTokens(outcome.text));
    expect(turn.budget.snapshot().spent).toBe(outcome.chargedTokens);
  });

  it('用户轮次累计不超过 2400：读满两屏后继续读会被拒，且不再发请求', async () => {
    const { calls } = stubShareServer();
    const turn = makeTurn();

    const first = await runToolCall(turn, { shareRef: SHARE_REF, fields: ['transcript'] }, 'call_1');
    expect(first.outcome.ok).toBe(true);
    const cursor = first.outcome.text.match(/cursor=([A-Za-z0-9_-]+)/)?.[1];
    expect(cursor, '第一次应给出 nextCursor').toBeTruthy();

    const second = await runToolCall(turn, { shareRef: SHARE_REF, fields: ['transcript'], cursor }, 'call_2');
    expect(second.outcome.ok).toBe(true);

    let okCount = 2;
    let refused: Awaited<ReturnType<typeof runToolCall>> | null = null;
    for (let i = 0; i < 6; i++) {
      const next = await runToolCall(turn, { shareRef: SHARE_REF, fields: ['transcript'], query: `第${['一', '二', '三', '四', '五', '六'][i]}段` }, `call_x${i}`);
      if (!next.outcome.ok && next.outcome.code === 'TURN_BUDGET_EXHAUSTED') {
        refused = next;
        break;
      }
      if (next.outcome.ok) okCount += 1;
    }
    expect(refused, '预算应最终被耗尽').not.toBeNull();
    expect(refused!.outcome.text).toContain('本轮片段预算已用尽');
    expect(refused!.outcome.text).toContain('不要声称自己读过');

    const snapshot = turn.budget.snapshot();
    expect(snapshot.spent).toBeLessThanOrEqual(SHARE_EXCERPT_LIMITS.perTurnTokens);
    expect(snapshot.spent).toBe(turn.calls.filter((c) => c.ok).reduce((sum, c) => sum + c.chargedTokens, 0));
    // 被拒的那次不产生 HTTP 请求
    expect(calls.length).toBe(okCount);
  });

  it('并发调用不会超卖轮次预算', async () => {
    const { calls } = stubShareServer();
    const turn = makeTurn();
    const [a, b, c] = await Promise.all([
      runToolCall(turn, { shareRef: SHARE_REF, fields: ['transcript'] }, 'call_1'),
      runToolCall(turn, { shareRef: SHARE_REF, fields: ['transcript'], query: '第二段' }, 'call_2'),
      runToolCall(turn, { shareRef: SHARE_REF, fields: ['transcript'], query: '第三段' }, 'call_3'),
    ]);
    const oks = [a, b, c].filter((r) => r.outcome.ok);
    const charged = oks.reduce((sum, r) => sum + r.outcome.chargedTokens, 0);
    expect(charged).toBeLessThanOrEqual(SHARE_EXCERPT_LIMITS.perTurnTokens);
    expect(charged).toBe(turn.budget.snapshot().spent);
    expect(calls.length).toBe(oks.length);
    // 三轮各 1200 的申请不可能都成功
    expect(oks.length).toBeLessThanOrEqual(2);
  });

  it('预算只能往下调：构造器不接受超过契约上限的值', () => {
    const budget = new ShareExcerptBudget({ perCallTokens: 5000, perTurnTokens: 9000 });
    expect(budget.perCall).toBe(SHARE_EXCERPT_LIMITS.perCallTokens);
    expect(budget.perTurn).toBe(SHARE_EXCERPT_LIMITS.perTurnTokens);

    const small = new ShareExcerptBudget({ perTurnTokens: 600 });
    const grant = small.reserve(1200);
    expect(grant.ok).toBe(true);
    if (grant.ok) expect(grant.grant).toBe(600);
  });

  it('剩余额度小到放不下一条切片时直接拒绝，而不是发一次空请求', async () => {
    stubShareServer();
    const turn = makeTurn([userMessage()], { budget: new ShareExcerptBudget({ perTurnTokens: 600 }) });
    await runToolCall(turn, { shareRef: SHARE_REF, fields: ['transcript'] }, 'call_1');
    const second = await runToolCall(turn, { shareRef: SHARE_REF, fields: ['transcript'], query: '第四段' }, 'call_2');
    expect(second.outcome.ok).toBe(false);
    expect(second.outcome.code).toBe('TURN_BUDGET_EXHAUSTED');
  });

  it('模型自报的 maxTokens 低于下限时抬到 minGrantTokens，而不是误判预算耗尽', async () => {
    const budget = new ShareExcerptBudget();
    const res = budget.reserve(200);
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.grant).toBe(SHARE_EXCERPT_LIMITS.minGrantTokens);

    const { calls } = stubShareServer();
    const turn = makeTurn();
    const { outcome } = await runToolCall(turn, { shareRef: SHARE_REF, fields: ['transcript'], maxTokens: 200 }, 'call_1');
    expect(outcome.ok).toBe(true);
    expect(outcome.code).toBe('OK');
    expect(calls).toHaveLength(1);
    expect(calls[0].body.maxTokens).toBeGreaterThanOrEqual(1);
    expect(outcome.chargedTokens).toBeLessThanOrEqual(SHARE_EXCERPT_LIMITS.minGrantTokens);
  });
});

describe('read_share_excerpts · 权限与入参边界', () => {
  it('模型不能指定 URL/baseUrl/token/scope：命中即拒绝且一次请求都不发', async () => {
    const { calls } = stubShareServer();
    const turn = makeTurn();
    for (const bad of [
      { shareRef: SHARE_REF, url: 'https://evil.example.com/v1/x' },
      { shareRef: SHARE_REF, baseUrl: 'https://evil.example.com' },
      { shareRef: SHARE_REF, token: 'stolen' },
      { shareRef: SHARE_REF, scope: 'someone-else' },
    ]) {
      const { outcome } = await runToolCall(turn, bad);
      expect(outcome.ok).toBe(false);
      expect(outcome.code).toBe('ARGUMENT_NOT_ALLOWED');
    }
    expect(calls).toHaveLength(0);
  });

  it('集合外的 shareRef/contentId 一律拒绝（不让模型指向任意网络位置）', async () => {
    const { calls } = stubShareServer();
    const turn = makeTurn();
    const byRef = await runToolCall(turn, { shareRef: 'shr_ffffffffffffffff' });
    const byContent = await runToolCall(turn, { contentId: 'bilibili:public:BV9zzzz' });
    expect(byRef.outcome.code).toBe('SHARE_NOT_IN_CONTEXT');
    expect(byContent.outcome.code).toBe('SHARE_NOT_IN_CONTEXT');
    expect(calls).toHaveLength(0);
  });

  it('shareRef 与 contentId 指向不同卡时拒绝', async () => {
    const { calls } = stubShareServer();
    const turn = makeTurn();
    const { outcome } = await runToolCall(turn, { shareRef: SHARE_REF, contentId: 'bilibili:public:OTHER' });
    expect(outcome.code).toBe('SHARE_TARGET_MISMATCH');
    expect(calls).toHaveLength(0);
  });

  it('卡片没读到内容（failed）时不发请求，如实说没有片段', async () => {
    const { calls } = stubShareServer();
    const failedCard = attachment({ state: 'failed', contentId: CONTENT_ID, contextProjection: null });
    const turn = createShareExcerptTurn([userMessage(failedCard)], { endpoint, now: () => 1_000 })!;
    const { outcome } = await runToolCall(turn, { shareRef: SHARE_REF });
    expect(outcome.code).toBe('SHARE_CONTENT_NOT_READY');
    expect(calls).toHaveLength(0);
  });

  it('cursor 只能原样复用 nextCursor：带 URL 的 cursor 被拒', async () => {
    stubShareServer();
    const turn = makeTurn();
    const bad = await runToolCall(turn, { shareRef: SHARE_REF, cursor: 'https://evil.example.com/x' });
    expect(bad.outcome.code).toBe('INVALID_CURSOR');
    const good = await runToolCall(turn, { shareRef: SHARE_REF, fields: ['transcript'], cursor: 'i2' });
    expect(good.outcome.ok).toBe(true);
  });

  it('同一组参数重复调用不重复花钱、也不重复打网络', async () => {
    const { calls } = stubShareServer();
    const turn = makeTurn();
    const first = await runToolCall(turn, { shareRef: SHARE_REF, fields: ['transcript'] }, 'call_1');
    const again = await runToolCall(turn, { shareRef: SHARE_REF, fields: ['transcript'] }, 'call_2');
    expect(first.outcome.ok).toBe(true);
    expect(again.outcome.ok).toBe(false);
    expect(again.outcome.code).toBe('DUPLICATE_TOOL_CALL');
    expect(calls).toHaveLength(1);
    expect(turn.budget.snapshot().spent).toBe(first.outcome.chargedTokens);
  });

  it('失败后允许同参重试（去重只挡「已经成功读过」的组合）', async () => {
    let attempt = 0;
    const record = contentRecord();
    vi.stubGlobal('fetch', vi.fn(async (_input: any, init?: any) => {
      attempt += 1;
      if (attempt === 1) throw new TypeError('network down');
      const body = JSON.parse(String(init?.body));
      const result = buildExcerpts(record, {
        contentRevision: Number(body.contentRevision),
        query: null,
        fields: body.fields,
        partKey: null,
        cursor: null,
        maxTokens: Number(body.maxTokens) || 0,
      });
      return new Response(JSON.stringify(result), { status: 200 });
    }));
    const turn = makeTurn();
    const first = await runToolCall(turn, { shareRef: SHARE_REF, fields: ['transcript'] }, 'call_1');
    expect(first.outcome.ok).toBe(false);
    expect(first.outcome.code).toBe('NETWORK_ERROR');
    const retry = await runToolCall(turn, { shareRef: SHARE_REF, fields: ['transcript'] }, 'call_2');
    expect(retry.outcome.ok).toBe(true);
    expect(attempt).toBe(2);
    expect(turn.budget.snapshot().spent).toBe(retry.outcome.chargedTokens);
  });

  it('本轮调用次数有硬顶，且空匹配如实返回 NO_SEGMENTS（不算失败、也不假装读过）', async () => {
    stubShareServer();
    const turn = makeTurn();
    for (let i = 0; i < SHARE_EXCERPT_LIMITS.maxToolCallsPerTurn; i++) {
      const r = await runToolCall(turn, { shareRef: SHARE_REF, query: `不存在的词${i}` }, `call_${i}`);
      expect(r.outcome.ok).toBe(true);
      expect(r.outcome.code).toBe('NO_SEGMENTS');
      expect(r.outcome.text).toContain('没有可返回的片段');
    }
    const over = await runToolCall(turn, { shareRef: SHARE_REF, query: 'over' }, 'call_over');
    expect(over.outcome.code).toBe('TOOL_CALL_LIMIT');
  });
});

describe('read_share_excerpts · 可见标识 = 可执行标识（返工 P1 第 1 条）', () => {
  it('投影里给的是完整 shareRef：两张卡同前缀也不会出现「看着一样」的引用', () => {
    const msg = dualCardMessage();
    const projection = normalizeMessageContent(msg as any, '角色', '我');
    const visible = new Set([...projection.matchAll(/\[分享 ([^\]\s]+)\]/g)].map((m) => m[1]));
    expect(visible).toEqual(new Set([DUAL.refA, DUAL.refB]));
    // 旧口径（前 12 字符）会把两张卡显示成同一个字符串，这正是要修的缺陷
    expect(DUAL.refA.slice(0, 12)).toBe(DUAL.refB.slice(0, 12));
    expect(projection).not.toContain(DUAL.refA.slice(0, 12) + ']');
  });

  it('多卡同前缀：抄短成公共前缀一律判歧义并列出候选，一次请求都不发（绝不猜一张）', async () => {
    const { calls } = stubShareServer(null, {
      [DUAL.idA]: cardRecord(DUAL.idA, 'A卡'),
      [DUAL.idB]: cardRecord(DUAL.idB, 'B卡'),
    });
    const turn = createShareExcerptTurn([dualCardMessage()], { endpoint, now: () => 1_000 })!;
    const short = DUAL.refA.slice(0, 12); // 模型抄短（旧可见值）
    const ambiguous = await runToolCall(turn, { shareRef: short, fields: ['transcript'] });
    expect(ambiguous.outcome.ok).toBe(false);
    expect(ambiguous.outcome.code).toBe('SHARE_REF_AMBIGUOUS');
    expect(ambiguous.outcome.text).toContain(DUAL.refA);
    expect(ambiguous.outcome.text).toContain(DUAL.refB);
    expect(calls).toHaveLength(0);
  });

  it('唯一前缀仍能命中，且读到的是那张卡的内容（不是同前缀的另一张）', async () => {
    const { calls } = stubShareServer(null, {
      [DUAL.idA]: cardRecord(DUAL.idA, 'A卡'),
      [DUAL.idB]: cardRecord(DUAL.idB, 'B卡'),
    });
    const turnA = createShareExcerptTurn([dualCardMessage()], { endpoint, now: () => 1_000 })!;
    const uniquePrefix = DUAL.refA.slice(0, 16); // 只属于 A
    const hitA = await runToolCall(turnA, { shareRef: uniquePrefix, fields: ['transcript'] });
    expect(hitA.outcome.ok).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toContain(encodeURIComponent(DUAL.idA));
    expect(hitA.outcome.text).toContain('A卡字幕片段内容');
    expect(hitA.outcome.text).not.toContain('B卡字幕片段内容');

    const turnB = createShareExcerptTurn([dualCardMessage()], { endpoint, now: () => 1_000 })!;
    const hitB = await runToolCall(turnB, { shareRef: DUAL.refB, fields: ['transcript'] });
    expect(hitB.outcome.ok).toBe(true);
    expect(calls[1].url).toContain(encodeURIComponent(DUAL.idB));
    expect(hitB.outcome.text).toContain('B卡字幕片段内容');
  });

  it('形状不对/太短/集合外的引用：结构化拒绝且不发请求', async () => {
    const { calls } = stubShareServer();
    const turn = makeTurn();
    const urlLike = await runToolCall(turn, { shareRef: 'https://evil.example.com/x' });
    const tooShort = await runToolCall(turn, { shareRef: 'shr_01' });
    const unknown = await runToolCall(turn, { shareRef: 'shr_ffffffffffffffffffffffffffffffff' });
    const partial = await runToolCall(turn, { shareRef: SHARE_REF.slice(0, 20) });
    expect(urlLike.outcome.code).toBe('SHARE_REF_INVALID');
    expect(tooShort.outcome.code).toBe('SHARE_NOT_IN_CONTEXT');
    expect(unknown.outcome.code).toBe('SHARE_NOT_IN_CONTEXT');
    expect(partial.outcome.ok).toBe(true); // 单卡时短前缀唯一命中，属容错
    expect(calls).toHaveLength(1);
  });

  it('resolveShareExcerptTarget：精确 > 唯一前缀 > 歧义/未知（纯函数口径）', () => {
    const turn = createShareExcerptTurn([dualCardMessage()], { endpoint })!;
    const exact = resolveShareExcerptTarget(turn, DUAL.refB);
    expect(exact.ok).toBe(true);
    if (exact.ok) {
      expect(exact.matched).toBe('exact');
      expect(exact.target.contentId).toBe(DUAL.idB);
    }
    const prefixed = resolveShareExcerptTarget(turn, DUAL.refA.slice(0, 18));
    expect(prefixed.ok && prefixed.matched).toBe('prefix');
    const ambiguous = resolveShareExcerptTarget(turn, DUAL.refA.slice(0, 12));
    expect(ambiguous.ok).toBe(false);
    if (!ambiguous.ok) expect(ambiguous.candidates).toEqual([DUAL.refA, DUAL.refB]);
  });
});

describe('read_share_excerpts · call/result 成对落历史（不依赖最终回复，返工 P1 第 2 条）', () => {
  it('每执行完一次工具就成对落库到本轮触发消息；之后模型失败/取消/没有助手回复都不影响', async () => {
    stubShareServer();
    const { store, writes, saver } = memoryStore();
    // 锚点 = contextMsgs 最后一条（本轮触发消息），此时库里还没有任何 assistant 回复
    const anchorId = pickShareExcerptTurnAnchor([{ id: 77 }, { id: 101 }]);
    expect(anchorId).toBe(101);
    const recorder = new ShareExcerptPairRecorder({ anchorId, savePairs: saver });
    const turn = makeTurn();

    const outcome = await dispatchShareExcerptToolCall({
      toolCall: toolCallFor({ shareRef: SHARE_REF, fields: ['transcript'] }),
      turn,
      recorder,
    });
    await recorder.flush();

    expect(outcome.ok).toBe(true);
    expect(writes).toEqual([{ id: 101, ids: [outcome.record.toolCallId] }]);
    const pairs = store.get(101)[SHARE_EXCERPT_META_KEY].pairs;
    expect(pairs).toHaveLength(1);
    expect(pairs[0].call.toolCallId).toBe(outcome.record.toolCallId);
    expect(pairs[0].call.args.shareRef).toBe(SHARE_REF);
    expect(pairs[0].result.ok).toBe(true);
    expect(pairs[0].result.text).toContain('第一段字幕');
    expect(recorder.snapshot()).toMatchObject({ anchorId: 101, recorded: 1, failures: 0, pendingWrites: 0 });

    // 下一轮真的读得回来：挂在触发消息（user）上也要投影
    const nextRound = normalizeMessageContent(
      { id: 101, charId: 'char-1', role: 'user', type: 'text', content: '看这个', timestamp: 10, metadata: store.get(101) } as any,
      '角色',
      '我',
    );
    expect(nextRound).toContain('read_share_excerpts 记录');
    expect(nextRound).toContain('第一段字幕');
  });

  it('取消 / 网络失败的调用也成对留存（不是只留成功的）', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }));
    const { store, saver } = memoryStore();
    const recorder = new ShareExcerptPairRecorder({ anchorId: 101, savePairs: saver });
    const turn = makeTurn();
    const outcome = await dispatchShareExcerptToolCall({
      toolCall: toolCallFor({ shareRef: SHARE_REF }),
      turn,
      recorder,
    });
    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe('TIMEOUT'); // 用户取消/中断走的就是这条
    const pairs = store.get(101)[SHARE_EXCERPT_META_KEY].pairs;
    expect(pairs).toHaveLength(1);
    expect(pairs[0].call.args.shareRef).toBe(SHARE_REF);
    expect(pairs[0].result.ok).toBe(false);
    expect(pairs[0].result.code).toBe('TIMEOUT');
    expect(recorder.snapshot().recorded).toBe(1);
  });

  it('两轮并发各写各自的触发消息：同 toolCallId 也不串轮、不互相覆盖（共享待补偿队列）', async () => {
    stubShareServer(null, {
      [DUAL.idA]: cardRecord(DUAL.idA, 'A卡'),
      [DUAL.idB]: cardRecord(DUAL.idB, 'B卡'),
    });
    const { store, saver } = memoryStore();
    // 生产配置：两轮共用同一个进程级待补偿队列（SHARE_EXCERPT_OUTBOX），且模型两轮都用 call_1
    const outbox = new ShareExcerptPairOutbox();
    const msgA = { id: 301, metadata: { shares: { version: 1, attachments: [dualCardMessage().metadata.shares.attachments[0]] } }, role: 'user', type: 'text', content: 'A', charId: 'c' };
    const msgB = { id: 302, metadata: { shares: { version: 1, attachments: [dualCardMessage().metadata.shares.attachments[1]] } }, role: 'user', type: 'text', content: 'B', charId: 'c' };
    const turnA = createShareExcerptTurn([msgA], { endpoint, now: () => 1_000 })!;
    const turnB = createShareExcerptTurn([msgB], { endpoint, now: () => 1_000 })!;
    const recA = new ShareExcerptPairRecorder({ anchorId: pickShareExcerptTurnAnchor([msgA]), savePairs: saver, outbox });
    const recB = new ShareExcerptPairRecorder({ anchorId: pickShareExcerptTurnAnchor([msgB]), savePairs: saver, outbox });

    await Promise.all([
      dispatchShareExcerptToolCall({ toolCall: toolCallFor({ shareRef: DUAL.refA, fields: ['transcript'] }, 'call_1'), turn: turnA, recorder: recA }),
      dispatchShareExcerptToolCall({ toolCall: toolCallFor({ shareRef: DUAL.refB, fields: ['transcript'] }, 'call_1'), turn: turnB, recorder: recB }),
    ]);
    await Promise.all([recA.flush(), recB.flush()]);

    const pairsA = store.get(301)[SHARE_EXCERPT_META_KEY].pairs;
    const pairsB = store.get(302)[SHARE_EXCERPT_META_KEY].pairs;
    expect(pairsA).toHaveLength(1);
    expect(pairsB).toHaveLength(1);
    expect(pairsA[0].call.args.shareRef).toBe(DUAL.refA);
    expect(pairsA[0].result.text).toContain('A卡字幕片段内容');
    expect(pairsA[0].result.text).not.toContain('B卡字幕片段内容');
    expect(pairsB[0].call.args.shareRef).toBe(DUAL.refB);
    expect(pairsB[0].result.text).toContain('B卡字幕片段内容');
    // 共享队列必须被清空，且同 id 的两条记录各自独立记成已写（按锚点区分）
    expect(outbox.pendingCount()).toBe(0);
    expect(recA.has('call_1')).toBe(true);
    expect(recB.has('call_1')).toBe(true);
    expect(recA.has('call_1', 302)).toBe(true);
    expect(recB.has('call_1', 301)).toBe(true);
    expect(recA.has('call_1', 999)).toBe(false);
  });

  it('幂等：同一批记录重复提交只写一次，落库侧也按 toolCallId 去重（DB 重试不产生重复对）', async () => {
    stubShareServer();
    const { store, writes, saver } = memoryStore();
    const recorder = new ShareExcerptPairRecorder({ anchorId: 101, savePairs: saver });
    const turn = makeTurn();
    const outcome = await dispatchShareExcerptToolCall({
      toolCall: toolCallFor({ shareRef: SHARE_REF, fields: ['transcript'] }),
      turn,
      recorder,
    });
    await recorder.record([outcome.record]); // 收尾 flush 又提交同一批
    await recorder.record(turn.calls);
    expect(writes).toHaveLength(1);
    expect(store.get(101)[SHARE_EXCERPT_META_KEY].pairs).toHaveLength(1);

    // 落库侧重放同一批：attach 自己也要按 id 去重
    const replayed = attachShareExcerptPairs(store.get(101), [outcome.record, outcome.record]);
    expect(replayed[SHARE_EXCERPT_META_KEY].pairs).toHaveLength(1);
  });

  it('写入串行化：并发 record 的 read-modify-write 不互相覆盖', async () => {
    const store = new Map<number, any>();
    let inFlight = 0;
    let maxInFlight = 0;
    const saver = async (id: number, records: readonly any[]) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const prev = store.get(id);
      await new Promise((r) => setTimeout(r, 5));
      store.set(id, attachShareExcerptPairs(prev, records));
      inFlight -= 1;
    };
    const recorder = new ShareExcerptPairRecorder({ anchorId: 5, savePairs: saver });
    const record = (id: string) => ({
      toolCallId: id,
      name: SHARE_EXCERPTS_TOOL_NAME,
      args: {},
      ok: true,
      code: 'OK',
      chargedTokens: 1,
      at: 1,
      resultText: 'x',
    });
    await Promise.all([recorder.record([record('a')]), recorder.record([record('b')])]);
    expect(maxInFlight).toBe(1);
    expect(store.get(5)[SHARE_EXCERPT_META_KEY].pairs.map((p: any) => p.call.toolCallId)).toEqual(['a', 'b']);
  });

  it('瞬时写库失败：只走生产收尾 flush 就能补写（不需要再手工 record 一次）', async () => {
    stubShareServer();
    // 失败的这一轮会 console.warn（可见信号），测试里静音以免污染输出
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let attempts = 0;
    const store = new Map<number, any>();
    const saver = async (id: number, records: readonly any[]) => {
      attempts += 1;
      if (attempts === 1) throw new Error('IDB quota');
      store.set(id, attachShareExcerptPairs(store.get(id), records));
    };
    const recorder = new ShareExcerptPairRecorder({ anchorId: 101, savePairs: saver });
    const turn = makeTurn();
    const outcome = await dispatchShareExcerptToolCall({
      toolCall: toolCallFor({ shareRef: SHARE_REF, fields: ['transcript'] }),
      turn,
      recorder,
    });

    // 第一次写库失败：工具结果照常给模型，记录没被标成已写、也没被丢掉
    expect(outcome.ok).toBe(true);
    expect(outcome.text).toContain('第一段字幕');
    expect(recorder.snapshot()).toMatchObject({ recorded: 0, failures: 1, pendingRecords: 1, unsaved: true });
    expect(recorder.has(outcome.record.toolCallId)).toBe(false);

    // 生产收尾只有 flush（useChatAI 成功尾部/finally 就是这么调），这里不再手工 record
    await recorder.flush();
    expect(attempts).toBe(2);
    expect(recorder.has(outcome.record.toolCallId)).toBe(true);
    expect(recorder.snapshot()).toMatchObject({ recorded: 1, pendingRecords: 0, unsaved: false });
    const pairs = store.get(101)[SHARE_EXCERPT_META_KEY].pairs;
    expect(pairs).toHaveLength(1);
    expect(pairs[0].call.toolCallId).toBe(outcome.record.toolCallId);
    expect(pairs[0].call.args.shareRef).toBe(SHARE_REF);
    expect(pairs[0].result.ok).toBe(true);
    expect(pairs[0].result.text).toContain('第一段字幕');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('收尾两个 flush 各自有界重试：第一次用尽仍失败、第二次（finally）补上', async () => {
    stubShareServer();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const report = vi.fn();
    let attempts = 0;
    const store = new Map<number, any>();
    const saver = async (id: number, records: readonly any[]) => {
      attempts += 1;
      if (attempts <= 2) throw new Error('db busy');
      store.set(id, attachShareExcerptPairs(store.get(id), records));
    };
    const recorder = new ShareExcerptPairRecorder({
      anchorId: 101,
      savePairs: saver,
      maxAttemptsPerFlush: 1,
      reportUnsaved: report,
    });
    const turn = makeTurn();
    await dispatchShareExcerptToolCall({ toolCall: toolCallFor({ shareRef: SHARE_REF }), turn, recorder });
    await recorder.flush(); // 成功尾部：dispatch(1) + flush(1) 都失败
    expect(attempts).toBe(2);
    expect(recorder.snapshot().unsaved).toBe(true);
    expect(report).toHaveBeenCalledTimes(1);

    await recorder.flush(); // finally：第 3 次成功
    expect(attempts).toBe(3);
    expect(recorder.snapshot()).toMatchObject({ recorded: 1, pendingRecords: 0, unsaved: false });
    expect(store.get(101)[SHARE_EXCERPT_META_KEY].pairs).toHaveLength(1);
  });

  it('后续新调用不遗漏旧失败批次：一次写成功把旧+新按顺序补上', async () => {
    stubShareServer();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let attempts = 0;
    const store = new Map<number, any>();
    const saver = async (id: number, records: readonly any[]) => {
      attempts += 1;
      if (attempts <= 2) throw new Error('db busy');
      store.set(id, attachShareExcerptPairs(store.get(id), records));
    };
    const recorder = new ShareExcerptPairRecorder({ anchorId: 101, savePairs: saver, maxAttemptsPerFlush: 1 });
    const turn = makeTurn();
    const first = await dispatchShareExcerptToolCall({
      toolCall: toolCallFor({ shareRef: SHARE_REF, fields: ['transcript'] }, 'call_a'),
      turn,
      recorder,
    });
    await recorder.flush(); // 生产收尾：仅 1 轮尝试 → 仍失败
    expect(first.ok).toBe(true);
    expect(store.size).toBe(0);
    expect(recorder.snapshot()).toMatchObject({ recorded: 0, pendingRecords: 1 });

    // 后一次工具调用（新调用）触发写入时，旧失败批次必须一起补上，且仍挂在原锚点上
    await dispatchShareExcerptToolCall({
      toolCall: toolCallFor({ shareRef: SHARE_REF, query: '第二段' }, 'call_b'),
      turn,
      recorder,
    });
    expect(recorder.snapshot()).toMatchObject({ recorded: 2, pendingRecords: 0, unsaved: false });
    const pairs = store.get(101)[SHARE_EXCERPT_META_KEY].pairs;
    expect(pairs.map((p: any) => p.call.toolCallId)).toEqual(['call_a', 'call_b']);
    expect(pairs[0].call.args.fields).toEqual(['transcript']);
    expect(pairs[0].result.text).toContain('第一段字幕');
    expect(pairs[1].call.args.query).toBe('第二段');
  });

  it('持续写库失败：明确「未保存 + 待补偿」，由下一轮收尾写回原锚点（不挂新轮次）', async () => {
    stubShareServer();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const reported: any[] = [];
    const saverBad = async () => { throw new Error('quota exhausted'); };
    const outbox = new ShareExcerptPairOutbox();
    const recorder = new ShareExcerptPairRecorder({
      anchorId: 101,
      savePairs: saverBad,
      outbox,
      maxAttemptsPerFlush: 2,
      reportUnsaved: (info) => reported.push(info),
    });
    const turn = makeTurn();
    const outcome = await dispatchShareExcerptToolCall({ toolCall: toolCallFor({ shareRef: SHARE_REF }), turn, recorder });
    await recorder.flush(); // dispatch 1 次 + flush 2 次 = 3 次全失败

    expect(outcome.ok).toBe(true); // 工具结果不受落库失败影响
    const snap = recorder.snapshot();
    expect(snap).toMatchObject({ recorded: 0, pendingRecords: 1, outboxPending: 1, unsaved: true });
    expect(snap.failures).toBe(3);
    expect(snap.lastError).toContain('quota');
    // 可见的失败/待补偿语义：不是只 console.warn 一下就当作保存成功
    expect(reported).toHaveLength(1);
    expect(reported[0]).toMatchObject({ anchorId: 101, pending: 1 });

    // 下一轮（新 recorder / 新触发消息）用同一份待补偿队列收尾 → 写回**原来的**锚点
    const store = new Map<number, any>();
    const saverGood = async (id: number, records: readonly any[]) => {
      store.set(id, attachShareExcerptPairs(store.get(id), records));
    };
    const nextTurn = new ShareExcerptPairRecorder({ anchorId: 404, savePairs: saverGood, outbox });
    await nextTurn.flush();
    expect(outbox.pendingCount()).toBe(0);
    expect(store.has(404)).toBe(false); // 绝不挂到新轮次上
    const pairs = store.get(101)[SHARE_EXCERPT_META_KEY].pairs;
    expect(pairs).toHaveLength(1);
    expect(pairs[0].call.toolCallId).toBe(outcome.record.toolCallId);
    expect(pairs[0].call.args.shareRef).toBe(SHARE_REF);
    expect(pairs[0].result.ok).toBe(true);
    expect(pairs[0].result.text.length).toBeGreaterThan(0);
  });

  it('没有确定的本轮持久化锚点：读取前就拒绝（HISTORY_UNAVAILABLE），零请求零落库', async () => {
    const { calls } = stubShareServer();
    const { store, writes, saver } = memoryStore();
    const recorder = new ShareExcerptPairRecorder({ anchorId: null, savePairs: saver });
    const turn = makeTurn();
    const outcome = await dispatchShareExcerptToolCall({ toolCall: toolCallFor({ shareRef: SHARE_REF }), turn, recorder });

    expect(outcome.ok).toBe(false);
    expect(outcome.code).toBe('HISTORY_UNAVAILABLE');
    expect(outcome.chargedTokens).toBe(0);
    expect(outcome.text).toContain('HISTORY_UNAVAILABLE');
    expect(calls).toHaveLength(0); // 一次网络请求都不发
    expect(writes).toHaveLength(0);
    expect(store.size).toBe(0);
    expect(recorder.snapshot()).toMatchObject({ recorded: 0, pendingRecords: 0, outboxPending: 0 });
    // 这次被拒的调用本身仍在 turn.calls（本轮内存可见），但没有任何“读到了”的片段
    expect(turn.calls).toHaveLength(1);
    expect(turn.calls[0].code).toBe('HISTORY_UNAVAILABLE');
    expect(turn.calls[0].resultText).not.toContain('第一段字幕');

    // 完全没有 recorder 也一样拒绝：生产路径不允许「读了却不落」
    const bare = await dispatchShareExcerptToolCall({ toolCall: toolCallFor({ shareRef: SHARE_REF }), turn });
    expect(bare.code).toBe('HISTORY_UNAVAILABLE');
    expect(calls).toHaveLength(0);
    // 锚点推导本身不猜：非数值/零/负数 id 一律 null
    expect(pickShareExcerptTurnAnchor([{}, { id: 'oops' }, { id: null }])).toBeNull();
  });

  it('无锚点轮与有锚点轮并发：只写有锚点那条消息，拒绝轮零历史、不串轮', async () => {
    stubShareServer(null, { [DUAL.idA]: cardRecord(DUAL.idA, 'A卡') });
    const { store, saver } = memoryStore();
    const msgA = { id: 301, metadata: { shares: { version: 1, attachments: [dualCardMessage().metadata.shares.attachments[0]] } }, role: 'user', type: 'text', content: 'A', charId: 'c' };
    const turnA = createShareExcerptTurn([msgA], { endpoint, now: () => 1_000 })!;
    const turnNoAnchor = createShareExcerptTurn([msgA], { endpoint, now: () => 1_000 })!;
    const recA = new ShareExcerptPairRecorder({ anchorId: pickShareExcerptTurnAnchor([msgA]), savePairs: saver });
    const recNoAnchor = new ShareExcerptPairRecorder({ anchorId: null, savePairs: saver });

    const [withAnchor, rejected] = await Promise.all([
      dispatchShareExcerptToolCall({ toolCall: toolCallFor({ shareRef: DUAL.refA, fields: ['transcript'] }, 'call_1'), turn: turnA, recorder: recA }),
      dispatchShareExcerptToolCall({ toolCall: toolCallFor({ shareRef: DUAL.refA, fields: ['transcript'] }, 'call_1'), turn: turnNoAnchor, recorder: recNoAnchor }),
    ]);

    expect(withAnchor.ok).toBe(true);
    expect(rejected.code).toBe('HISTORY_UNAVAILABLE');
    expect([...store.keys()]).toEqual([301]);
    expect(store.get(301)[SHARE_EXCERPT_META_KEY].pairs).toHaveLength(1);
    expect(store.get(301)[SHARE_EXCERPT_META_KEY].pairs[0].result.text).toContain('A卡字幕片段内容');
    expect(recNoAnchor.snapshot()).toMatchObject({ recorded: 0, outboxPending: 0 });
  });
});

/**
 * 返工第 3 轮 P1-1：共享待补偿队列的跨轮补偿必须按（锚点, toolCallId）去重。
 *
 * 裸 id 去重的最小反例（审查给出的确定性追踪，这里跑成真实测试）：
 *  - 上一轮（消息 101）写库失败 → 队列留下 `101 / call_1`；
 *  - 这一轮（消息 404）模型又叫 `call_1`，此时库已恢复；
 *  - 若去重只看裸 id：先写成功 101 就把 404 的 `call_1` 当成「已写」清掉，404 一条都没落库，
 *    却报 pending=0 / unsaved=false。
 */
describe('read_share_excerpts · 共享待补偿队列的跨锚点补偿（返工第 3 轮 P1-1）', () => {
  it('旧锚点失败的 call_1 + 新锚点同 id 的 call_1：两份都写回各自消息，不误清', async () => {
    stubShareServer(null, {
      [DUAL.idA]: cardRecord(DUAL.idA, 'A卡'),
      [DUAL.idB]: cardRecord(DUAL.idB, 'B卡'),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = new Map<number, any>();
    const outbox = new ShareExcerptPairOutbox();
    let dbDown = true;
    // 生产里两轮用的是同一个落库函数（DB 层），这里共用同一个 saver
    const saver = async (id: number, records: readonly any[]) => {
      if (dbDown) throw new Error('db busy');
      store.set(id, attachShareExcerptPairs(store.get(id), records));
    };
    const msgA = { id: 101, metadata: { shares: { version: 1, attachments: [dualCardMessage().metadata.shares.attachments[0]] } }, role: 'user', type: 'text', content: 'A', charId: 'c' };
    const msgB = { id: 404, metadata: { shares: { version: 1, attachments: [dualCardMessage().metadata.shares.attachments[1]] } }, role: 'user', type: 'text', content: 'B', charId: 'c' };
    const turnA = createShareExcerptTurn([msgA], { endpoint, now: () => 1_000 })!;
    const turnB = createShareExcerptTurn([msgB], { endpoint, now: () => 1_000 })!;

    // 1) 上一轮（锚点 101）写库失败：批次留在共享队列里
    const recA = new ShareExcerptPairRecorder({ anchorId: 101, savePairs: saver, outbox });
    const outA = await dispatchShareExcerptToolCall({
      toolCall: toolCallFor({ shareRef: DUAL.refA, fields: ['transcript'] }, 'call_1'),
      turn: turnA,
      recorder: recA,
    });
    expect(outA.ok).toBe(true);
    expect(outbox.pendingCount(101)).toBe(1);
    expect(recA.snapshot()).toMatchObject({ recorded: 0, pendingRecords: 1, outboxPending: 1, unsaved: true });

    // 2) 这一轮（锚点 404）模型又叫 call_1，库已恢复 → 一次写要把两个锚点都各自写回
    dbDown = false;
    const recB = new ShareExcerptPairRecorder({ anchorId: 404, savePairs: saver, outbox });
    const outB = await dispatchShareExcerptToolCall({
      toolCall: toolCallFor({ shareRef: DUAL.refB, fields: ['transcript'] }, 'call_1'),
      turn: turnB,
      recorder: recB,
    });
    expect(outB.ok).toBe(true);

    // 3) 队列干净，且**两条记录都在各自原始消息上**——404 的片段没有被 101 的写成功顺手清掉
    expect(outbox.pendingCount()).toBe(0);
    const pairsA = store.get(101)[SHARE_EXCERPT_META_KEY].pairs;
    const pairsB = store.get(404)[SHARE_EXCERPT_META_KEY].pairs;
    expect(pairsA).toHaveLength(1);
    expect(pairsB).toHaveLength(1);
    expect(pairsA[0].call.toolCallId).toBe('call_1');
    expect(pairsA[0].call.args.shareRef).toBe(DUAL.refA);
    expect(pairsA[0].result.text).toContain('A卡字幕片段内容');
    expect(pairsA[0].result.text).not.toContain('B卡字幕片段内容');
    expect(pairsB[0].call.toolCallId).toBe('call_1');
    expect(pairsB[0].call.args.shareRef).toBe(DUAL.refB);
    expect(pairsB[0].result.text).toContain('B卡字幕片段内容');
    expect(pairsB[0].result.text).not.toContain('A卡字幕片段内容');

    // 4) 统计口径：recorded 只算本锚点，recordedAll 是共享队列的已写总数（含替往轮补偿的批次）；
    //    has 默认问本锚点，要问别轮必须显式给锚点（裸 id 在两个锚点之间没有意义）
    expect(recA.snapshot()).toMatchObject({ recorded: 1, recordedAll: 2, pendingRecords: 0, outboxPending: 0, unsaved: false });
    expect(recB.snapshot()).toMatchObject({ recorded: 1, recordedAll: 2, pendingRecords: 0, outboxPending: 0, unsaved: false });
    expect(recB.has('call_1')).toBe(true);
    expect(recB.has('call_1', 101)).toBe(true);
    expect(recB.has('call_1', 999)).toBe(false);
    expect(recA.has('call_1', 404)).toBe(true);
    expect(recA.has('call_1')).toBe(true);
    // 重复 record 同锚点同 id：仍是单条（幂等不以锚点隔离为代价）
    await recB.record([outB.record]);
    expect(store.get(404)[SHARE_EXCERPT_META_KEY].pairs).toHaveLength(1);
    warn.mockRestore();
  });

  it('共享队列跨轮补偿：往轮失败批次写回后，本轮的进度不影响它（互不清除）', async () => {
    stubShareServer(null, {
      [DUAL.idA]: cardRecord(DUAL.idA, 'A卡'),
      [DUAL.idB]: cardRecord(DUAL.idB, 'B卡'),
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = new Map<number, any>();
    const outbox = new ShareExcerptPairOutbox();
    // 只对 101 失败（模拟那一条消息的写一直过不去），其它锚点正常
    const saver = async (id: number, records: readonly any[]) => {
      if (id === 101) throw new Error('row locked');
      store.set(id, attachShareExcerptPairs(store.get(id), records));
    };
    const msgA = { id: 101, metadata: { shares: { version: 1, attachments: [dualCardMessage().metadata.shares.attachments[0]] } }, role: 'user', type: 'text', content: 'A', charId: 'c' };
    const msgB = { id: 404, metadata: { shares: { version: 1, attachments: [dualCardMessage().metadata.shares.attachments[1]] } }, role: 'user', type: 'text', content: 'B', charId: 'c' };
    const turnA = createShareExcerptTurn([msgA], { endpoint, now: () => 1_000 })!;
    const turnB = createShareExcerptTurn([msgB], { endpoint, now: () => 1_000 })!;
    const recA = new ShareExcerptPairRecorder({ anchorId: 101, savePairs: saver, outbox, maxAttemptsPerFlush: 1 });
    const recB = new ShareExcerptPairRecorder({ anchorId: 404, savePairs: saver, outbox, maxAttemptsPerFlush: 1 });

    await dispatchShareExcerptToolCall({ toolCall: toolCallFor({ shareRef: DUAL.refA }, 'call_1'), turn: turnA, recorder: recA });
    await dispatchShareExcerptToolCall({ toolCall: toolCallFor({ shareRef: DUAL.refB }, 'call_1'), turn: turnB, recorder: recB });
    await recB.flush();

    // 404 已落库、101 仍待补偿：不能因为「这一轮写成功了」就把 101 也从队列里抹掉
    expect(store.get(404)[SHARE_EXCERPT_META_KEY].pairs).toHaveLength(1);
    expect(store.has(101)).toBe(false);
    expect(outbox.pendingCount(101)).toBe(1);
    expect(recB.snapshot()).toMatchObject({ pendingRecords: 0, outboxPending: 1, unsaved: true });
    warn.mockRestore();
  });
});

describe('read_share_excerpts · 落历史与下一轮投影', () => {
  it('成对记录：call 与 result 一一对应，投影只回放成对块且有界', () => {
    const records = [
      {
        toolCallId: 'call_a',
        name: SHARE_EXCERPTS_TOOL_NAME,
        args: { shareRef: SHARE_REF, fields: ['transcript'] },
        ok: true,
        code: 'OK',
        chargedTokens: 120,
        at: 1,
        resultText: '[read_share_excerpts · OK] header\n1. transcript：第一段字幕内容',
      },
      {
        toolCallId: 'call_b',
        name: SHARE_EXCERPTS_TOOL_NAME,
        args: { shareRef: SHARE_REF, fields: ['comments'] },
        ok: false,
        code: 'TURN_BUDGET_EXHAUSTED',
        chargedTokens: 0,
        at: 2,
        resultText: '[read_share_excerpts · 未读取] code=TURN_BUDGET_EXHAUSTED: 预算用尽\n不要声称自己读过',
      },
    ];
    const meta = attachShareExcerptPairs({ existing: 'keep-me' }, records);
    expect(meta.existing).toBe('keep-me');
    const pairs = meta.shareExcerpts.pairs;
    expect(pairs).toHaveLength(2);
    expect(pairs[0].call.toolCallId).toBe('call_a');
    expect(pairs[0].result.ok).toBe(true);
    expect(pairs[1].result.code).toBe('TURN_BUDGET_EXHAUSTED');

    const projection = renderShareExcerptPairProjection(meta, 'assistant', { maxTokens: 600 })!;
    expect(projection).toContain('2 次调用');
    expect(projection).toContain('call_a');
    expect(projection).toContain('第一段字幕内容');
    expect(projection).toContain('TURN_BUDGET_EXHAUSTED');
    expect(Array.from(projection).length).toBeLessThanOrEqual(600 + 80); // 标题/说明行不超预算太多

    // 记录挂在「本轮触发消息」上（正常是用户消息）→ user 角色必须投影；system/tool 不背
    expect(renderShareExcerptPairProjection(meta, 'user')).not.toBeNull();
    expect(renderShareExcerptPairProjection(meta, 'system')).toBeNull();
    expect(renderShareExcerptPairProjection(meta, 'tool')).toBeNull();
    // 没记录就没有投影
    expect(renderShareExcerptPairProjection({}, 'assistant')).toBeNull();
  });

  it('锚点 = 本轮触发消息（contextMsgs 最后一条），与最终回复是否落库无关', () => {
    // 正常用户轮：contextMsgs 结尾就是那条刚落库的用户消息，此刻还没有 assistant 回复
    expect(pickShareExcerptTurnAnchor([{ id: 1 }, { id: 2, role: 'user' }, { id: 3, role: 'user' }])).toBe(3);
    // 主动消息/无最终回复的轮次：结尾可能是上一条 assistant，同样能定位到确定的消息
    expect(pickShareExcerptTurnAnchor([{ id: 8, role: 'user' }, { id: 9, role: 'assistant' }])).toBe(9);
    expect(pickShareExcerptTurnAnchor([])).toBeNull();
    expect(pickShareExcerptTurnAnchor(null)).toBeNull();
    // 尾部系统提示不抢占锚点（system 角色不投影，锚在它身上等于白存）
    expect(pickShareExcerptTurnAnchor([{ id: 5, role: 'user' }, { id: 6, role: 'system' }])).toBe(5);
    expect(pickShareExcerptTurnAnchor([{}, { id: 'oops' }, { id: 0 }, { id: -1 }])).toBeNull();
  });
});

/**
 * 返工第 3 轮 P1-2：生产落库必须等 IndexedDB **事务提交**才算写成功。
 *
 * 走真实 DB 层（fake-indexeddb，与其它 DB 测试同一套 setup），不是注入的 saver：
 *  - 正常路径：写完后立刻从库里读得到成对 call/result；
 *  - get 成功、put 之后事务 abort（配额/中断这类真实失败），专用接口必须 reject，
 *    记录**留在待补偿队列**（不标 recorded），生产收尾 flush 事后补写并读回；
 *  - 旧 `updateMessageMetadata` 在 put 后立即 resolve 的行为不改（大量旧调用点依赖），
 *    所以另开专用入口 —— 这是本测试存在的理由。
 */
describe('read_share_excerpts · 真实 IndexedDB 事务提交（返工第 3 轮 P1-2）', () => {
  async function clearMessages(): Promise<void> {
    const db = await openDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('messages', 'readwrite');
      tx.objectStore('messages').clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function seedShareMessage(): Promise<number> {
    return DB.saveMessage({
      charId: 'char-db',
      role: 'user',
      type: 'text',
      content: '看这个 https://www.bilibili.com/video/BV1xx411c7mD 讲了什么？',
      timestamp: 10,
      metadata: { shares: { version: 1, attachments: [attachment()] } },
    } as any);
  }

  function turnFor(id: number, metadata: any) {
    const messages: any[] = [{ id, role: 'user', metadata }];
    return createShareExcerptTurn(messages, { endpoint, now: () => 1_000 })!;
  }

  const committedSaver = (messageId: number, records: readonly any[]) =>
    DB.updateMessageMetadataCommitted(messageId, (prev: any) => attachShareExcerptPairs(prev, records));

  it('正常路径：dispatch → 事务提交后成对记录在真实库里读得回来', async () => {
    await clearMessages();
    stubShareServer();
    const id = await seedShareMessage();
    const saved = await DB.getMessageById(id);
    expect(saved).not.toBeNull();
    const turn = turnFor(id, saved!.metadata);
    const recorder = new ShareExcerptPairRecorder({
      anchorId: pickShareExcerptTurnAnchor([{ id, role: 'user' }]),
      savePairs: committedSaver,
      outbox: new ShareExcerptPairOutbox(),
    });

    const outcome = await dispatchShareExcerptToolCall({
      toolCall: toolCallFor({ shareRef: SHARE_REF, fields: ['transcript'] }),
      turn,
      recorder,
    });
    await recorder.flush();

    expect(outcome.ok).toBe(true);
    expect(recorder.snapshot()).toMatchObject({ recorded: 1, pendingRecords: 0, outboxPending: 0, unsaved: false });

    const after = await DB.getMessageById(id);
    const pairs = (after!.metadata as any)[SHARE_EXCERPT_META_KEY].pairs;
    expect(pairs).toHaveLength(1);
    expect(pairs[0].call.toolCallId).toBe(outcome.record.toolCallId);
    expect(pairs[0].call.args.shareRef).toBe(SHARE_REF);
    expect(pairs[0].result.ok).toBe(true);
    expect(pairs[0].result.text).toContain('第一段字幕');
    // 下一轮投影也能从真实 metadata 读回来（不是只在内存里成对）
    const projection = normalizeMessageContent(after as any, '角色', '我');
    expect(projection).toContain('read_share_excerpts 记录');
    expect(projection).toContain('第一段字幕');
  });

  it('get 成功后 put/提交失败（事务 abort）：reject 且不算已保存，生产 flush 补偿后读回', async () => {
    await clearMessages();
    stubShareServer();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const id = await seedShareMessage();
    const saved = await DB.getMessageById(id);
    const turn = turnFor(id, saved!.metadata);

    // 忠实模拟「put 发出去了、但事务在提交前 abort（配额/中断）」：put 成功后立刻 abort，
    // 写回滚。fake-indexeddb 的事务语义与浏览器一致：onabort 触发、数据不落盘。
    const proto = IDBObjectStore.prototype as any;
    const realPut = proto.put;
    let abortNextPut = true;
    proto.put = function (this: IDBObjectStore, ...args: any[]) {
      const req = realPut.apply(this, args);
      if (abortNextPut) {
        abortNextPut = false;
        try { (this as any).transaction.abort(); } catch { /* 已结束 */ }
      }
      return req;
    };
    try {
      // 1) 专用接口本身：put 后事务 abort → 必须 reject（旧 updateMessageMetadata 这里会 resolve）
      await expect(
        DB.updateMessageMetadataCommitted(id, (prev: any) => ({ ...(prev || {}), probe: 'should-not-commit' })),
      ).rejects.toThrow();
      expect((await DB.getMessageById(id))!.metadata?.probe).toBeUndefined();

      // 2) 工具调用走同一条事务：结果照常给模型，但记录**不算保存**
      abortNextPut = true;
      const outbox = new ShareExcerptPairOutbox();
      const recorder = new ShareExcerptPairRecorder({
        anchorId: pickShareExcerptTurnAnchor([{ id, role: 'user' }]),
        savePairs: committedSaver,
        outbox,
      });
      const outcome = await dispatchShareExcerptToolCall({
        toolCall: toolCallFor({ shareRef: SHARE_REF, fields: ['transcript'] }),
        turn,
        recorder,
      });
      expect(outcome.ok).toBe(true);
      expect(outcome.text).toContain('第一段字幕');
      expect(recorder.has(outcome.record.toolCallId)).toBe(false);
      expect(recorder.snapshot()).toMatchObject({ recorded: 0, pendingRecords: 1, outboxPending: 1, unsaved: true });
      expect((await DB.getMessageById(id))!.metadata?.[SHARE_EXCERPT_META_KEY]).toBeUndefined();

      // 3) 生产收尾只有 flush（useChatAI 成功尾部/finally 就是这么调）：这次事务正常提交
      await recorder.flush();
      expect(recorder.snapshot()).toMatchObject({ recorded: 1, pendingRecords: 0, outboxPending: 0, unsaved: false });
      const after = await DB.getMessageById(id);
      const pairs = (after!.metadata as any)[SHARE_EXCERPT_META_KEY].pairs;
      expect(pairs).toHaveLength(1);
      expect(pairs[0].call.toolCallId).toBe(outcome.record.toolCallId);
      expect(pairs[0].result.text).toContain('第一段字幕');
    } finally {
      proto.put = realPut;
      warn.mockRestore();
    }
  });
});

/**
 * 返工第 4 轮 P1-1：健康 DB 下也不许静默删除已成功读取的历史。
 *
 * 旧实现把每条消息的成对记录截到最近 8 条（`pairs.slice(-8)`），而次数上限
 * （`maxToolCallsPerTurn = 8`）只挡「第 9 次网络读取」、不挡产生 call/result：一批 9 个不同 id
 * 的调用（1 条真读到 + 7 条同参重复 + 1 条超次数）会把**唯一成功的证据**挤出历史，
 * outbox 那边却已 markWritten、`pending=0`，收尾 flush 也不会补回来。
 *
 * 这里走真实 DB 层（fake-indexeddb）+ 生产 saver（`updateMessageMetadataCommitted`）：
 * dispatch → 事务提交 → 生产收尾 flush → 从库里读回，断言成功与失败 pair 都在、顺序不变、
 * 重试幂等，且「下一轮投影」仍然有界（保留完整 ≠ 投影无限）。
 */
describe('read_share_excerpts · 一批 >8 个不同 id 的成对历史（返工第 4 轮 P1-1）', () => {
  async function clearMessages(): Promise<void> {
    const db = await openDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('messages', 'readwrite');
      tx.objectStore('messages').clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  const committedSaver = (messageId: number, records: readonly any[]) =>
    DB.updateMessageMetadataCommitted(messageId, (prev: any) => attachShareExcerptPairs(prev, records));

  it('成功读取不被「同参重复 + 超次数」挤出历史：9 条 pair 全部在库里，重试幂等，投影有界', async () => {
    await clearMessages();
    stubShareServer();
    const id = await DB.saveMessage({
      charId: 'char-batch',
      role: 'user',
      type: 'text',
      content: '看这个 https://www.bilibili.com/video/BV1xx411c7mD 讲了什么？',
      timestamp: 10,
      metadata: { shares: { version: 1, attachments: [attachment()] } },
    } as any);
    const saved = await DB.getMessageById(id);
    const contextMessages: any[] = [{ id, role: 'user', metadata: saved!.metadata }];
    const turn = createShareExcerptTurn(contextMessages, {
      endpoint,
      now: () => 1_000,
    })!;
    const outbox = new ShareExcerptPairOutbox();
    const recorder = new ShareExcerptPairRecorder({ anchorId: id, savePairs: committedSaver, outbox });

    const outcomes: any[] = [];
    // 第 1 条：真的读到字幕（唯一的成功证据）
    outcomes.push(await dispatchShareExcerptToolCall({
      toolCall: toolCallFor({ shareRef: SHARE_REF, fields: ['transcript'] }, 'call_ok'),
      turn,
      recorder,
    }));
    // 第 2–8 条：同参重复（不同 toolCallId）→ DUPLICATE_TOOL_CALL
    for (let i = 2; i <= 8; i++) {
      outcomes.push(await dispatchShareExcerptToolCall({
        toolCall: toolCallFor({ shareRef: SHARE_REF, fields: ['transcript'] }, `call_dup_${i}`),
        turn,
        recorder,
      }));
    }
    // 第 9 条：本轮次数上限 → TOOL_CALL_LIMIT
    outcomes.push(await dispatchShareExcerptToolCall({
      toolCall: toolCallFor({ shareRef: SHARE_REF, fields: ['comments'] }, 'call_limit'),
      turn,
      recorder,
    }));
    // 生产收尾（hook 成功尾部 / finally 就是这么调）
    await recorder.flush();

    // 执行侧口径：1 成功 + 7 重复 + 1 超次数
    expect(outcomes.map((o) => o.code)).toEqual([
      'OK',
      'DUPLICATE_TOOL_CALL', 'DUPLICATE_TOOL_CALL', 'DUPLICATE_TOOL_CALL', 'DUPLICATE_TOOL_CALL',
      'DUPLICATE_TOOL_CALL', 'DUPLICATE_TOOL_CALL', 'DUPLICATE_TOOL_CALL',
      'TOOL_CALL_LIMIT',
    ]);
    expect(outcomes[0].text).toContain('第一段字幕');
    expect(recorder.snapshot()).toMatchObject({ recorded: 9, pendingRecords: 0, outboxPending: 0, unsaved: false });

    // 落库侧口径：9 条全在，顺序与执行顺序一致，成功证据仍在
    const after = await DB.getMessageById(id);
    const pairs = (after!.metadata as any)[SHARE_EXCERPT_META_KEY].pairs;
    expect(pairs).toHaveLength(9);
    expect(pairs.map((p: any) => p.call.toolCallId)).toEqual(outcomes.map((o) => o.record.toolCallId));
    expect(pairs[0].result.ok).toBe(true);
    expect(pairs[0].result.text).toContain('第一段字幕');
    expect(pairs.slice(1, 8).every((p: any) => p.result.code === 'DUPLICATE_TOOL_CALL')).toBe(true);
    expect(pairs[8].result.code).toBe('TOOL_CALL_LIMIT');

    // 幂等：同一批记录再提交一次（DB 重试 / 重复 flush 的形状）不产生重复对，也不删已有对
    await committedSaver(id, outcomes.map((o) => o.record));
    await recorder.record(outcomes.map((o) => o.record));
    await recorder.flush();
    const replay = (await DB.getMessageById(id))!.metadata as any;
    expect(replay[SHARE_EXCERPT_META_KEY].pairs).toHaveLength(9);
    expect(replay[SHARE_EXCERPT_META_KEY].pairs[0].result.text).toContain('第一段字幕');

    // 保留完整 ≠ 投影无限：下一轮进模型的投影仍被 600 token 夹紧，但第一条成功片段还在
    const after2 = (await DB.getMessageById(id))!.metadata;
    const projection = renderShareExcerptPairProjection(after2, 'user')!;
    expect(projection).toContain('read_share_excerpts 记录');
    expect(projection).toContain('第一段字幕');
    expect(Array.from(projection).length).toBeLessThanOrEqual(600 + 160);
    // 消息级投影（normalizeMessageContent）也照常拼得上这份有界投影
    const messageProjection = normalizeMessageContent(await DB.getMessageById(id) as any, '角色', '我');
    expect(messageProjection).toContain('read_share_excerpts 记录');
  });

  it('成对记录不再按条数截断（12 条都在），且按 id 去重', () => {
    const records = Array.from({ length: 12 }, (_, i) => ({
      toolCallId: `call_${i + 1}`,
      name: SHARE_EXCERPTS_TOOL_NAME,
      args: { shareRef: SHARE_REF },
      ok: i === 0,
      code: i === 0 ? 'OK' : 'DUPLICATE_TOOL_CALL',
      chargedTokens: i === 0 ? 100 : 0,
      at: i,
      resultText: i === 0 ? '[read_share_excerpts · OK] header\n1. transcript：第一段字幕内容' : '未读取',
    }));
    const meta = attachShareExcerptPairs({}, records);
    expect(meta[SHARE_EXCERPT_META_KEY].pairs).toHaveLength(12);
    expect(meta[SHARE_EXCERPT_META_KEY].pairs[0].call.toolCallId).toBe('call_1');
    expect(meta[SHARE_EXCERPT_META_KEY].pairs[11].call.toolCallId).toBe('call_12');
    // 重复提交同一批：仍然 12 条（落库侧按 toolCallId 去重）
    const replay = attachShareExcerptPairs(meta, records);
    expect(replay[SHARE_EXCERPT_META_KEY].pairs).toHaveLength(12);
  });

  it('待补偿队列的单消息上限高于一轮可能产生的记录数（20 条未落库批次不被挤掉）', async () => {
    const outbox = new ShareExcerptPairOutbox();
    const records = Array.from({ length: 20 }, (_, i) => ({
      toolCallId: `call_pending_${i + 1}`,
      name: SHARE_EXCERPTS_TOOL_NAME,
      args: {},
      ok: false,
      code: 'TOOL_CALL_LIMIT' as const,
      chargedTokens: 0,
      at: i,
      resultText: '未读取',
    }));
    outbox.add(101, records);
    expect(outbox.pendingCount(101)).toBe(20);
  });
});


/**
 * 返工第 5 轮 P1：锚点必须是**本轮触发消息**，不能回退到历史里任何有 id 的旧消息。
 *
 * 旧实现从后往前「跳过无效 id 继续找」，于是
 * `[{id:101,role:'user'}, {role:'user',metadata:{本轮卡}}]`（最新触发消息还没落库/没 id）
 * 会返回 101：hook 的门形同虚设，本轮读到的片段被 health 地写进另一个轮次的消息，
 * committed saver 照样成功、`unsaved=false`。门必须只认最后一条非背景消息本身。
 *
 * 下半部分走真实 DB + 生产 committed saver（`updateMessageMetadataCommitted`）：
 * 旧消息在库里、最新触发消息无 id/非法 id → 零 excerpts 请求且旧消息 metadata 一字不改；
 * 最新触发消息有有效 id → 只写新消息；两轮并发各写各的、不串轮。
 */
describe('read_share_excerpts · 本轮触发消息锚点（返工第 5 轮 P1）', () => {
  async function clearMessages(): Promise<void> {
    const db = await openDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('messages', 'readwrite');
      tx.objectStore('messages').clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function seedShareMessage(att: ShareAttachment, content = '看这个链接'): Promise<number> {
    return DB.saveMessage({
      charId: 'char-anchor',
      role: 'user',
      type: 'text',
      content,
      timestamp: 10,
      metadata: { shares: { version: 1, attachments: [att] } },
    } as any);
  }

  const committedSaver = (messageId: number, records: readonly any[]) =>
    DB.updateMessageMetadataCommitted(messageId, (prev: any) => attachShareExcerptPairs(prev, records));

  function cardAttachment(shareRef: string, contentId: string, url: string): ShareAttachment {
    return attachment({
      shareRef,
      contentId,
      messageId: String(shareRef.slice(-4)),
      originalUrl: url,
      resolvedUrl: url,
      canonicalUrl: url,
      openUrl: url,
      contextProjection: { ...attachment().contextProjection!, shareRef, contentId, contentRevision: 3 },
    });
  }

  it('picker：最新触发消息缺 id / id 非法 → null，绝不回退到更早的有 id 消息', () => {
    // 审查给出的确定性反例：旧消息 101 + 最新 user 没有 id
    expect(pickShareExcerptTurnAnchor([{ id: 101, role: 'user' }, { role: 'user' }])).toBeNull();
    expect(pickShareExcerptTurnAnchor([{ id: 101, role: 'user' }, { id: 0, role: 'user' }])).toBeNull();
    expect(pickShareExcerptTurnAnchor([{ id: 101, role: 'user' }, { id: -3, role: 'user' }])).toBeNull();
    expect(pickShareExcerptTurnAnchor([{ id: 101, role: 'user' }, { id: 'oops', role: 'user' }])).toBeNull();
    expect(pickShareExcerptTurnAnchor([{ id: 101, role: 'user' }, { id: 2.5, role: 'user' }])).toBeNull();
    expect(pickShareExcerptTurnAnchor([{ id: 101, role: 'user' }, { id: null, role: 'user' }])).toBeNull();
    // 尾部 system 背景项可跳过；跳过后遇到的就是触发消息本身，它没 id 仍然 null（不是 101）
    expect(pickShareExcerptTurnAnchor([{ id: 101, role: 'user' }, { role: 'user' }, { id: 9, role: 'system' }])).toBeNull();
    // tool 中间态不是触发消息，同样不回退
    expect(pickShareExcerptTurnAnchor([{ id: 101, role: 'user' }, { id: 55, role: 'tool' }])).toBeNull();
    // 有效的新 id：只认它
    expect(pickShareExcerptTurnAnchor([{ id: 101, role: 'user' }, { id: 404, role: 'user' }])).toBe(404);
    expect(pickShareExcerptTurnAnchor([{ id: 101, role: 'user' }, { id: 404, role: 'user' }, { id: 9, role: 'system' }])).toBe(404);
  });

  it('prepare（hook 用的同一道门）：无锚点 / 无卡分别落 no_anchor / no_target，都不给 turn', () => {
    const card = dualCardMessage();
    const opts = { endpoint, now: () => 1_000 };
    const noAnchor = prepareShareExcerptTurn([{ ...card, id: 101 }, { role: 'user', metadata: card.metadata }], opts);
    expect(noAnchor).toMatchObject({ turn: null, anchorId: null, reason: 'no_anchor' });
    const ok = prepareShareExcerptTurn([{ ...card, id: 303, role: 'user' }], opts);
    expect(ok.reason).toBe('ok');
    expect(ok.anchorId).toBe(303);
    expect(ok.turn).not.toBeNull();
    expect(prepareShareExcerptTurn([{ id: 1, role: 'user' }], opts))
      .toMatchObject({ turn: null, anchorId: null, reason: 'no_target' });
    const pending = attachment({ state: 'queued' });
    expect(prepareShareExcerptTurn([{ id: 2, role: 'user', metadata: { shares: { version: 1, attachments: [pending] } } }], opts))
      .toMatchObject({ turn: null, anchorId: null, reason: 'no_readable_target' });
  });

  it('旧消息在库里、最新触发消息没 id：不注入、零请求、旧消息 metadata 一字不改', async () => {
    await clearMessages();
    const { calls } = stubShareServer();
    const oldId = await seedShareMessage(attachment(), '第一轮');
    const old = await DB.getMessageById(oldId);
    const beforeMeta = JSON.stringify(old!.metadata);
    const newest = { role: 'user' as const, content: '再读一次这个', metadata: old!.metadata };
    const messages = [{ ...old, role: 'user' }, newest];

    const prep = prepareShareExcerptTurn(messages, { endpoint, now: () => 1_000 });
    expect(prep).toMatchObject({ turn: null, anchorId: null, reason: 'no_anchor' });
    // hook 同口径：turn 为 null → 不注入工具、不建落库器
    const recorder = prep.turn
      ? new ShareExcerptPairRecorder({ anchorId: prep.anchorId, savePairs: committedSaver, outbox: new ShareExcerptPairOutbox() })
      : null;
    expect(recorder).toBeNull();

    // 就算有人绕过门拿 turn 直接 dispatch：零请求、零落库，旧消息不变
    const bypassTurn = createShareExcerptTurn(messages, { endpoint, now: () => 1_000 })!;
    expect(bypassTurn).not.toBeNull();
    const outcome = await dispatchShareExcerptToolCall({
      toolCall: toolCallFor({ shareRef: SHARE_REF, fields: ['transcript'] }),
      turn: bypassTurn,
      recorder: new ShareExcerptPairRecorder({ anchorId: prep.anchorId, savePairs: committedSaver, outbox: new ShareExcerptPairOutbox() }),
    });
    expect(outcome.code).toBe('HISTORY_UNAVAILABLE');
    expect(outcome.chargedTokens).toBe(0);
    expect(calls).toHaveLength(0);
    expect(JSON.stringify((await DB.getMessageById(oldId))!.metadata)).toBe(beforeMeta);
    expect((await DB.getMessageById(oldId))!.metadata?.[SHARE_EXCERPT_META_KEY]).toBeUndefined();
  });

  it('最新触发消息 id 非法（0 / 非数字）：同样不读，不挂到旧消息', async () => {
    await clearMessages();
    const { calls } = stubShareServer();
    const oldId = await seedShareMessage(attachment(), '第一轮');
    const old = await DB.getMessageById(oldId);
    const beforeMeta = JSON.stringify(old!.metadata);

    for (const badId of [0, 'oops'] as const) {
      const messages = [{ ...old, role: 'user' }, { id: badId, role: 'user', content: '第二轮', metadata: old!.metadata }];
      const prep = prepareShareExcerptTurn(messages, { endpoint, now: () => 1_000 });
      expect(prep).toMatchObject({ turn: null, anchorId: null, reason: 'no_anchor' });
      const outcome = await dispatchShareExcerptToolCall({
        toolCall: toolCallFor({ shareRef: SHARE_REF, fields: ['transcript'] }),
        turn: createShareExcerptTurn(messages, { endpoint, now: () => 1_000 })!,
        recorder: new ShareExcerptPairRecorder({ anchorId: prep.anchorId, savePairs: committedSaver, outbox: new ShareExcerptPairOutbox() }),
      });
      expect(outcome.code).toBe('HISTORY_UNAVAILABLE');
      expect(JSON.stringify((await DB.getMessageById(oldId))!.metadata)).toBe(beforeMeta);
    }
    expect(calls).toHaveLength(0);
  });

  it('最新触发消息有有效新 id：只写新消息，旧消息不动', async () => {
    await clearMessages();
    const { calls } = stubShareServer();
    const oldId = await seedShareMessage(attachment(), '第一轮');
    const newId = await seedShareMessage(attachment(), '第二轮：再看一次');
    const old = await DB.getMessageById(oldId);
    const neu = await DB.getMessageById(newId);
    const beforeOld = JSON.stringify(old!.metadata);
    const messages = [{ ...old, role: 'user' }, { ...neu, role: 'user' }];

    const prep = prepareShareExcerptTurn(messages, { endpoint, now: () => 1_000 });
    expect(prep.reason).toBe('ok');
    expect(prep.anchorId).toBe(newId);
    expect(prep.anchorId).not.toBe(oldId);

    const recorder = new ShareExcerptPairRecorder({
      anchorId: prep.anchorId,
      savePairs: committedSaver,
      outbox: new ShareExcerptPairOutbox(),
    });
    const outcome = await dispatchShareExcerptToolCall({
      toolCall: toolCallFor({ shareRef: SHARE_REF, fields: ['transcript'] }),
      turn: prep.turn!,
      recorder,
    });
    await recorder.flush();

    expect(outcome.ok).toBe(true);
    expect(calls).toHaveLength(1);
    const pairs = (await DB.getMessageById(newId))!.metadata[SHARE_EXCERPT_META_KEY].pairs;
    expect(pairs).toHaveLength(1);
    expect(pairs[0].call.toolCallId).toBe(outcome.record.toolCallId);
    expect(pairs[0].result.text).toContain('第一段字幕');
    // 旧消息：metadata 逐字节不变，没有多出 shareExcerpts
    expect(JSON.stringify((await DB.getMessageById(oldId))!.metadata)).toBe(beforeOld);
    expect((await DB.getMessageById(oldId))!.metadata?.[SHARE_EXCERPT_META_KEY]).toBeUndefined();
    expect(recorder.snapshot()).toMatchObject({ recorded: 1, pendingRecords: 0, outboxPending: 0, unsaved: false });
  });

  it('两轮并发：各写各自触发消息，不串轮', async () => {
    await clearMessages();
    stubShareServer(null, { [DUAL.idA]: cardRecord(DUAL.idA, 'A卡'), [DUAL.idB]: cardRecord(DUAL.idB, 'B卡') });
    const idA = await seedShareMessage(cardAttachment(DUAL.refA, DUAL.idA, DUAL.urlA), 'A 轮');
    const idB = await seedShareMessage(cardAttachment(DUAL.refB, DUAL.idB, DUAL.urlB), 'B 轮');
    const msgA = await DB.getMessageById(idA);
    const msgB = await DB.getMessageById(idB);

    const prepA = prepareShareExcerptTurn([{ ...msgA, role: 'user' }], { endpoint, now: () => 1_000 });
    const prepB = prepareShareExcerptTurn([{ ...msgB, role: 'user' }], { endpoint, now: () => 1_000 });
    expect(prepA.reason).toBe('ok');
    expect(prepB.reason).toBe('ok');
    expect([prepA.anchorId, prepB.anchorId]).toEqual([idA, idB]);

    const outbox = new ShareExcerptPairOutbox();
    const recA = new ShareExcerptPairRecorder({ anchorId: prepA.anchorId, savePairs: committedSaver, outbox });
    const recB = new ShareExcerptPairRecorder({ anchorId: prepB.anchorId, savePairs: committedSaver, outbox });

    const [outA, outB] = await Promise.all([
      dispatchShareExcerptToolCall({ toolCall: toolCallFor({ shareRef: DUAL.refA, fields: ['transcript'] }, 'call_A'), turn: prepA.turn!, recorder: recA }),
      dispatchShareExcerptToolCall({ toolCall: toolCallFor({ shareRef: DUAL.refB, fields: ['transcript'] }, 'call_B'), turn: prepB.turn!, recorder: recB }),
    ]);
    await Promise.all([recA.flush(), recB.flush()]);

    expect(outA.ok).toBe(true);
    expect(outB.ok).toBe(true);
    const pairsA = (await DB.getMessageById(idA))!.metadata[SHARE_EXCERPT_META_KEY].pairs;
    const pairsB = (await DB.getMessageById(idB))!.metadata[SHARE_EXCERPT_META_KEY].pairs;
    expect(pairsA).toHaveLength(1);
    expect(pairsB).toHaveLength(1);
    expect(pairsA[0].call.args.shareRef).toBe(DUAL.refA);
    expect(pairsA[0].result.text).toContain('A卡字幕片段内容');
    expect(pairsA[0].result.text).not.toContain('B卡字幕片段内容');
    expect(pairsB[0].call.args.shareRef).toBe(DUAL.refB);
    expect(pairsB[0].result.text).toContain('B卡字幕片段内容');
    expect(pairsB[0].result.text).not.toContain('A卡字幕片段内容');
    expect(recA.snapshot()).toMatchObject({ recorded: 1, outboxPending: 0, unsaved: false });
    expect(recB.snapshot()).toMatchObject({ recorded: 1, outboxPending: 0, unsaved: false });
  });
});
