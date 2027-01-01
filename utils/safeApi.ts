/**
 * Safe API response parsing utilities.
 *
 * Prevents "Unexpected token <" crashes that happen when API proxies
 * return HTML error pages (CloudFlare, nginx 502/503, rate limits)
 * instead of JSON responses.
 */

// 同时挂两套日志：
//   - devDebug 的 api 类目（开发者勾「API」复制 / 下载导出）
//   - 全局 fetch 拦截器 + apiCallLog（用户在「设置 → API 调用记录」里看）
// 后者的 meta 通过下面 safeFetchJson 的第 5 个参数挂到 __sullyMeta 上传出去。
import { appendDevDebugApiLog, makeDebugLogger } from './devDebug';
import { getApiCallAmbientContext, recordApiCall, type ApiCallMeta } from './apiCallLog';
import { resolveBlobRefsInRequestBody } from './apiBlobRefs';
import { redactApiErrorText } from './safeApiRedact';

/** 错误文本脱敏实现见 ./safeApiRedact（整字段保守隐藏）；此处二次导出保持调用约定。 */
export { redactApiErrorText };

const log = makeDebugLogger('api', 'SafeAPI');

export function isChatCompletionUrl(url: string): boolean {
    return url.includes('/chat/completions');
}

/** Parse a fetch Response as JSON safely (text-first, then JSON.parse) */
export async function safeResponseJson(response: Response): Promise<any> {
    const text = await response.text();
    return parseRawBodyText(text, response.status, response.headers.get('content-type'));
}

/** 判断响应是否是 SSE；兼容 OpenRouter 在首个 data 事件前发送的 ": OPENROUTER PROCESSING" 注释。 */
export function isSseResponseText(text: string, contentType?: string | null): boolean {
    const firstLine = text
        .split(/\r?\n/)
        .map(line => line.trimStart())
        .find(line => line.length > 0) || '';
    const hasSseField = firstLine.startsWith('data:')
        || firstLine.startsWith(':')
        || firstLine.startsWith('event:')
        || firstLine.startsWith('id:')
        || firstLine.startsWith('retry:');
    if (hasSseField) return true;
    // 个别代理会把整包 JSON 错标成 text/event-stream；明确的 JSON/HTML 起始符优先。
    if (/^[{["<]/.test(firstLine)) return false;
    return contentType?.toLowerCase().includes('text/event-stream') === true;
}

/** safeResponseJson 的纯文本内核：HTML/空响应/SSE/JSON 判定与解析（流式路径复用） */
function parseRawBodyText(text: string, status: number, contentType?: string | null): any {
    // Detect HTML / XML responses
    const trimmed = text.trimStart();
    if (trimmed.startsWith('<')) {
        // Extract useful info from HTML error pages
        const titleMatch = trimmed.match(/<title>(.*?)<\/title>/i);
        // 先整段脱敏再截断：截断后的短前缀（如只剩 `sk-` 开头几个字符）会逃过长度门槛。
        const hint = redactApiErrorText(titleMatch ? titleMatch[1] : trimmed).slice(0, 120);
        throw new Error(
            `API返回了HTML而非JSON (HTTP ${status}): ${hint}`
        );
    }

    // Empty body
    if (!trimmed) {
        throw new Error(`API返回了空响应 (HTTP ${status})`);
    }

    // SSE / 流式响应（有些 OpenAI 兼容代理无视 stream:false 强行流式返回）：
    // 注释/心跳行（以 ":" 开头）由 SseAssembler 忽略，data 事件照常拼成完整 content。
    if (isSseResponseText(text, contentType)) {
        const assembled = parseSseToCompletion(text);
        if (assembled) return assembled;
        const preview = redactApiErrorText(text).slice(0, 200);
        throw new Error(
            `API流式响应未返回有效数据 (HTTP ${status}): ${preview}`
        );
    }

    try {
        return JSON.parse(text);
    } catch (e) {
        // Show a snippet of what we got for debugging
        const preview = redactApiErrorText(text).slice(0, 200);
        throw new Error(
            `API返回了无效JSON (HTTP ${status}): ${preview}`
        );
    }
}

/** 错误文本上限：够看清原因，又不至于把整段 HTML 灌进界面/日志。 */
const ERROR_TEXT_LIMIT = 300;

const asErrorText = (value: unknown): string | undefined => {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return undefined;
};

export interface ApiErrorFields {
    message?: string;
    detail?: string;
    type?: string;
    code?: string;
    param?: string;
}

/**
 * 从各家错误信封里挑出可读字段：`{error:{message,type,code,param}}`（OpenAI/Anthropic）、
 * `{detail}`（FastAPI 风格代理）、顶层 `{message,code}`、以及 `error` 直接是字符串的老形态。
 * 只认字符串/数字，绝不把整个对象 String() 成 `[object Object]`。
 */
export function extractApiErrorFields(data: unknown): ApiErrorFields {
    const envelope: any = data && typeof data === 'object' ? data : {};
    const rawError = envelope.error;
    const sources: any[] = [rawError && typeof rawError === 'object' ? rawError : null, envelope];
    const fields: ApiErrorFields = {};
    for (const source of sources) {
        if (!source) continue;
        fields.message ??= asErrorText(source.message);
        fields.detail ??= asErrorText(source.detail);
        fields.type ??= asErrorText(source.type);
        fields.code ??= asErrorText(source.code);
        fields.param ??= asErrorText(source.param);
    }
    if (!fields.message) fields.message = asErrorText(rawError);
    return fields;
}

/**
 * 非 2xx 响应的错误文本。
 *
 * 保持 `API Error <status>` 前缀——StoryTheater / claudeProxyCompat / mcpClient
 * 都按这个前缀分流（`includes('API Error 400')`、`/API Error 502\b/i`）。
 * 主文案同时保留 message 与 detail（去重后拼接）：detail 往往才是可操作原因，
 * 只取 message 会把真正有用的诊断丢掉。type/code/param 作为括号里的附加诊断，
 * 这样「只有 code 没有 message」的代理也不会只剩一句 HTTP 状态码。
 */
export function formatApiError(status: number, data: unknown): string {
    const fields = extractApiErrorFields(data);
    // 各字段分别提取、分别整字段脱敏后再拼接：敏感 message/detail 整段隐藏为中文文案，
    // 不会吞掉后面的 code/type 诊断；`type=`/`code=` 前缀在脱敏后才加上，
    // 避免 `code=invalid_api_key` 这类诊断文本被误当成标注凭据。
    const message = fields.message === undefined ? undefined : redactApiErrorText(fields.message);
    const detail = fields.detail === undefined ? undefined : redactApiErrorText(fields.detail);
    const type = fields.type === undefined ? undefined : redactApiErrorText(fields.type);
    const code = fields.code === undefined ? undefined : redactApiErrorText(fields.code);
    const param = fields.param === undefined ? undefined : redactApiErrorText(fields.param);
    const diagnostics = [
        type ? `type=${type}` : '',
        code ? `code=${code}` : '',
        param ? `param=${param}` : '',
    ].filter(Boolean).join(', ');
    // message 与 detail 去重后都保留：完全相同只留一条，一条包含另一条留长的，
    // 否则用 ` — ` 拼接，detail 的可操作原因不再被丢掉。
    let primary: string;
    if (message && detail && message !== detail) {
        primary = message.includes(detail) || detail.includes(message)
            ? (message.length >= detail.length ? message : detail)
            : `${message} — ${detail}`;
    } else {
        primary = message || detail || diagnostics || `HTTP ${status}`;
    }
    const withDiagnostics = diagnostics && primary !== diagnostics ? `${primary} (${diagnostics})` : primary;
    const text = withDiagnostics.length > ERROR_TEXT_LIMIT ? `${withDiagnostics.slice(0, ERROR_TEXT_LIMIT)}…` : withDiagnostics;
    return `API Error ${status}: ${text}`;
}

/**
 * 把 OpenAI 兼容的 SSE 流响应合成一个普通 chat/completion 响应对象。
 *
 * 支持两种形态：
 *  1. delta 流：每个 chunk 的 choices[0].delta.content 是增量片段，拼接起来
 *  2. 一次性 SSE：choices[0].message.content 直接就是全部内容（少见）
 *
 * 返回 { choices: [{ message: { content, role }, finish_reason }], ... } 方便上游
 * 用现有的 data.choices[0].message.content 路径消费，无需改调用点。
 */
export function parseSseToCompletion(raw: string): any | null {
    const asm = new SseAssembler();
    // 按行切，逐行找 "data: " 开头（允许 \r\n、空行分隔）
    for (const line of raw.split(/\r?\n/)) asm.feedLine(line);
    return asm.finish();
}

/**
 * OpenAI 兼容 SSE 流的增量拼装器。
 * feedLine 逐行喂入（分别返回本行的正文与思考增量），finish 合成完整 completion 对象。
 * parseSseToCompletion（整包路径）和 readBodyWithStreaming（真流式路径）共用这一份，
 * 保证两条路对 delta / message / tool_calls 分片的处理完全一致。
 */
interface SseFeedDelta {
    content: string;
    reasoning: string;
    /** The provider has explicitly finished this completion. */
    done: boolean;
}

class SseAssembler {
    content = '';
    private role = 'assistant';
    private finishReason: string | null = null;
    private firstChunk: any = null;
    private usage: any = undefined;
    // 后端自报的模型名（最后一个非空）。流式里 model 常只在首块/末块出现，
    // 只认 firstChunk 会把「末块才是真实自报身份」的渠道记成空。
    private model = '';
    private gotAnyChunk = false;
    // tool_calls 流式分片: OpenAI 约定按 index 分组, id/name 在首片, arguments 逐片拼接。
    // 不拼的话开了 stream 的工具模式(瑞幸/MCP)会静默丢掉全部工具调用。
    private toolCalls: any[] = [];
    // 思考通道: DeepSeek/Gemini 系走 delta.reasoning_content, OpenRouter 走 delta.reasoning,
    // 部分 Claude 官转(CC 渠道)走 delta.thinking 或分块 content(数组里 type:'thinking')。
    // 丢掉它 = 开思考链的角色"不出思维链"(后处理从 message.reasoning_content 抽取),
    // 且 extractContent / extractAssistantText 的 reasoning 兜底全部失效(思考模型把全部
    // 输出塞进 reasoning 时表现为空回复→重试→巨慢)。2026-07 全局流式上线后被放大成必现。
    private reasoning = '';
    // 取证探针: 记录本条流里 delta 出现过的字段名。渠道的思考字段形状五花八门,
    // 与其一轮一轮猜, 不如把名单打出来(finish() 附带 + 控制台一行)一次看清。
    private deltaKeys = new Set<string>();

    /** 喂一行 SSE 文本，分别返回正文与思考增量（没有则为空串）。 */
    feedLine(line: string): SseFeedDelta {
        if (!line.startsWith('data:')) return { content: '', reasoning: '', done: false };
        const payload = line.slice(5).trim();
        if (!payload) return { content: '', reasoning: '', done: false };
        if (payload === '[DONE]') return { content: '', reasoning: '', done: true };
        let chunk: any;
        try { chunk = JSON.parse(payload); } catch { return { content: '', reasoning: '', done: false }; }
        return this.feedChunk(chunk);
    }

    feedChunk(chunk: any): SseFeedDelta {
        this.gotAnyChunk = true;
        if (!this.firstChunk) this.firstChunk = chunk;
        // OpenAI 流式 usage 在最后一个 chunk（include_usage=true 时），也可能出现在中途；
        // 始终取最后一个非空的 usage，兼容各家代理。
        if (chunk.usage) this.usage = chunk.usage;
        if (typeof chunk.model === 'string' && chunk.model) this.model = chunk.model;
        const choice = chunk.choices?.[0];
        if (!choice) return { content: '', reasoning: '', done: false };
        let delta = '';
        let reasoningDelta = '';
        // delta 路径（OpenAI 流式常见）
        if (choice.delta) {
            for (const k of Object.keys(choice.delta)) this.deltaKeys.add(k);
            if (typeof choice.delta.content === 'string') {
                delta = choice.delta.content;
                this.content += delta;
            }
            // Anthropic 透传形态: delta.content 是分块数组 [{type:'text',text}|{type:'thinking',thinking}]
            else if (Array.isArray(choice.delta.content)) {
                for (const block of choice.delta.content) {
                    if (block?.type === 'text' && typeof block.text === 'string') {
                        delta += block.text;
                        this.content += block.text;
                    } else if (block?.type === 'thinking' && typeof block.thinking === 'string') {
                        this.reasoning += block.thinking;
                        reasoningDelta += block.thinking;
                    }
                }
            }
            const dr = choice.delta.reasoning_content ?? choice.delta.reasoning ?? choice.delta.thinking;
            if (typeof dr === 'string') {
                this.reasoning += dr;
                reasoningDelta += dr;
            }
            if (choice.delta.role) this.role = choice.delta.role;
            if (Array.isArray(choice.delta.tool_calls)) {
                for (const frag of choice.delta.tool_calls) {
                    const idx = frag.index ?? 0;
                    if (!this.toolCalls[idx]) this.toolCalls[idx] = { id: '', type: 'function', function: { name: '', arguments: '' } };
                    if (frag.id) this.toolCalls[idx].id = frag.id;
                    if (frag.type) this.toolCalls[idx].type = frag.type;
                    if (frag.function?.name) this.toolCalls[idx].function.name += frag.function.name;
                    if (frag.function?.arguments) this.toolCalls[idx].function.arguments += frag.function.arguments;
                }
            }
        }
        // message 路径（一次性 SSE，不常见但兼容）
        else if (choice.message) {
            if (typeof choice.message.content === 'string') {
                delta = choice.message.content;
                this.content += delta;
            }
            const mr = choice.message.reasoning_content ?? choice.message.reasoning ?? choice.message.thinking;
            if (typeof mr === 'string') {
                this.reasoning += mr;
                reasoningDelta += mr;
            }
            if (choice.message.role) this.role = choice.message.role;
            if (Array.isArray(choice.message.tool_calls)) this.toolCalls.push(...choice.message.tool_calls);
        }
        if (choice.finish_reason) this.finishReason = choice.finish_reason;
        return { content: delta, reasoning: reasoningDelta, done: Boolean(choice.finish_reason) };
    }

    get reasoningContent(): string {
        return this.reasoning;
    }

    /** 是否已收到 usage（尾捕窗口据此决定还要不要等）。 */
    get hasUsage(): boolean {
        return this.usage !== undefined;
    }

    /** 已收到的原始 usage 对象（只读引用，调用方自己归一化）。 */
    get capturedUsage(): any {
        return this.usage;
    }

    finish(): any | null {
        if (!this.gotAnyChunk) return null;
        // 取证探针: 思考没抓到时把渠道实际用的 delta 字段名单打出来, 下一轮排查直接看名单。
        // (开思考的请求思考却为空 = 大概率又是没见过的字段形状)
        if (!this.reasoning && this.deltaKeys.size > 0) {
            console.log(`🔎 [SSE] 本条流的 delta 字段: ${[...this.deltaKeys].join(', ')}${this.content ? '' : ' (且正文为空!)'}`);
        }
        // 合成兼容结构
        return {
            id: this.firstChunk?.id || 'sse-assembled',
            object: 'chat.completion',
            created: this.firstChunk?.created || Math.floor(Date.now() / 1000),
            model: this.model || this.firstChunk?.model || '',
            choices: [{
                index: 0,
                message: {
                    role: this.role,
                    content: this.content,
                    ...(this.reasoning ? { reasoning_content: this.reasoning } : {}),
                    ...(this.toolCalls.length ? {
                        tool_calls: this.toolCalls.filter(Boolean).map((tc, i) => ({ ...tc, id: tc.id || `call_sse_${i}` })),
                    } : {}),
                },
                finish_reason: this.finishReason,
            }],
            usage: this.usage || this.firstChunk?.usage,
        };
    }
}

/** safeFetchJson 的可选流式钩子（只在响应确实是 SSE 流时触发） */
export interface StreamHooks {
    /**
     * 每收到一段正文增量时回调。fullText 是**本次尝试**累计的完整正文——
     * safeFetchJson 内部重试会重新开一条流，fullText 从空串重新累计，
     * 调用方每次都应基于 fullText 全量重算（天然处理重试重置）。
     */
    onDelta?: (delta: string, fullText: string) => void;
    /** 每收到一段原生 reasoning 增量时回调；渠道不发送 reasoning 时不会触发。 */
    onReasoningDelta?: (delta: string, fullReasoning: string) => void;
    /** 收到第一个正文增量时回调一次（TTFT 参考点） */
    onFirstDelta?: () => void;
    /**
     * 终止事件（finish_reason / [DONE]）之后，最多再等多久的尾随 usage。
     * 默认 `TERMINAL_USAGE_GRACE_MS`；0 = 一到终止事件立即收口（不给尾捕机会）。
     * 只在**还没收到 usage** 时才等 —— 正文增量早已通过 onDelta 交付，不等它。
     */
    usageGraceMs?: number;
    /**
     * 流式读取的空闲超时（毫秒）：超过这么久没有收到任何新数据（含心跳/注释行）就取消
     * 连接并抛可识别的 TimeoutError。默认 `STREAM_IDLE_TIMEOUT_MS`；0 = 关闭。
     * 只要连接还在持续吐数据就不会触发——正常长生成不会被误杀。
     */
    idleTimeoutMs?: number;
}

/**
 * 流式读取的默认空闲超时。正常长生成每隔几秒就有新 chunk，不会触发；
 * 它只兜住「连接没断、也没有终止事件、但再也没数据」的挂死场景。
 */
export const STREAM_IDLE_TIMEOUT_MS = 120_000;

/** 把 AbortSignal.reason 归一成 Error（保留 timeout 的自定义 name/message）。 */
function abortReasonError(signal?: AbortSignal): Error {
    const reason: any = signal?.reason;
    if (reason instanceof Error) return reason;
    if (reason && typeof reason === 'object' && typeof reason.message === 'string') {
        const err = new Error(reason.message);
        if (typeof reason.name === 'string') err.name = reason.name;
        return err;
    }
    const err = new Error('aborted');
    err.name = 'AbortError';
    return err;
}

/** 流式空闲超时的可识别错误。 */
function streamIdleTimeoutError(idleTimeoutMs: number): Error {
    const err = new Error(`stream timeout: ${Math.round(idleTimeoutMs / 1000)}s 内没有收到新数据`);
    err.name = 'TimeoutError';
    return err;
}

/**
 * 终止事件之后留给尾随 usage 的宽限（毫秒）。
 * OpenAI 的 include_usage 末块常紧跟 finish_reason / [DONE]，但部分代理会晚一个网络块；
 * 正文此时已经交付完，等它的唯一代价是这次调用的 promise 晚一点 resolve，所以给一个有界窗。
 */
export const TERMINAL_USAGE_GRACE_MS = 600;

/**
 * 真·流式读取响应体：边到边解析 SSE 行并回调 onDelta。
 * 支持 data 事件前先到达的 SSE 注释/心跳；代理无视 stream:true 返回整包 JSON / HTML
 * 错误页时，自动退化为累积全文后走 parseRawBodyText —— 与非流式路径行为一致。
 */
async function readBodyWithStreaming(
    response: Response,
    hooks: StreamHooks,
    timing?: { firstDeltaMs?: number },
    startedAt?: number,
    signal?: AbortSignal,
): Promise<any> {
    if (!response.body?.getReader) return safeResponseJson(response);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const asm = new SseAssembler();
    let raw = '';           // 全量原始文本（退化路径 / SSE 解析失败时兜底）
    let pending = '';       // SSE 模式下未消费完的半行缓冲
    let mode: 'undecided' | 'sse' | 'raw' = 'undecided';
    let sawFirstDelta = false;
    let sawTerminalEvent = false;
    // 终止事件之后的尾捕预算：只在**还没拿到 usage** 时才开窗，有界，不无限等。
    const usageGraceMs = Math.max(0, hooks.usageGraceMs ?? TERMINAL_USAGE_GRACE_MS);
    const idleTimeoutMs = Math.max(0, hooks.idleTimeoutMs ?? STREAM_IDLE_TIMEOUT_MS);
    let tailDeadline = 0;
    const contentType = response.headers.get('content-type');
    const cancelReader = async () => {
        try { await reader.cancel(); } catch { /* 连接已经不需要了 */ }
    };

    /**
     * 带截止时间的读一步：同时监听尾捕到期、空闲超时与外部取消信号。
     * 只要还在持续收到 chunk，空闲计时器每一轮重新起算，不会误杀正常长生成。
     */
    const readWithDeadlines = async (): Promise<
        | { kind: 'chunk'; result: ReadableStreamReadResult<Uint8Array> }
        | { kind: 'tail' }
        | { kind: 'idle' }
        | { kind: 'aborted' }
    > => {
        if (signal?.aborted) return { kind: 'aborted' };
        const now = Date.now();
        if (tailDeadline && tailDeadline - now <= 0) return { kind: 'tail' };
        const timers: ReturnType<typeof setTimeout>[] = [];
        const cleanups: Array<() => void> = [];
        const racers: Array<Promise<{ kind: 'chunk'; result: ReadableStreamReadResult<Uint8Array> } | { kind: 'tail' | 'idle' | 'aborted' }>> = [
            reader.read().then(result => ({ kind: 'chunk' as const, result })),
        ];
        const arm = (ms: number, kind: 'tail' | 'idle') => {
            let timer: ReturnType<typeof setTimeout> | null = null;
            const promise = new Promise<{ kind: 'tail' | 'idle' }>(resolve => {
                timer = setTimeout(() => resolve({ kind }), Math.max(0, ms));
            });
            timers.push(timer!);
            racers.push(promise);
        };
        if (tailDeadline) arm(tailDeadline - now, 'tail');
        if (idleTimeoutMs > 0) arm(idleTimeoutMs, 'idle');
        if (signal) {
            racers.push(new Promise<{ kind: 'aborted' }>(resolve => {
                if (signal.aborted) { resolve({ kind: 'aborted' }); return; }
                const listener = () => resolve({ kind: 'aborted' });
                signal.addEventListener('abort', listener, { once: true });
                cleanups.push(() => signal.removeEventListener('abort', listener));
            }));
        }
        try {
            return await Promise.race(racers);
        } finally {
            for (const timer of timers) clearTimeout(timer);
            for (const cleanup of cleanups) cleanup();
        }
    };

    const emit = (delta: SseFeedDelta) => {
        if (delta.done) sawTerminalEvent = true;
        if (delta.content) {
            if (!sawFirstDelta) {
                sawFirstDelta = true;
                if (timing && startedAt) timing.firstDeltaMs = Date.now() - startedAt;
                try { hooks.onFirstDelta?.(); } catch { /* 回调异常不拦截流 */ }
            }
            try { hooks.onDelta?.(delta.content, asm.content); } catch { /* 回调异常不拦截流 */ }
        }
        if (delta.reasoning) {
            try { hooks.onReasoningDelta?.(delta.reasoning, asm.reasoningContent); } catch { /* 回调异常不拦截流 */ }
        }
    };

    const consumeLines = () => {
        const lastNl = pending.lastIndexOf('\n');
        if (lastNl < 0) return;
        const complete = pending.slice(0, lastNl);
        pending = pending.slice(lastNl + 1);
        for (const line of complete.split(/\r?\n/)) emit(asm.feedLine(line));
    };

    while (true) {
        const step = await readWithDeadlines();
        if (step.kind === 'tail') {
            await cancelReader();
            break;
        }
        if (step.kind === 'idle') {
            await cancelReader();
            throw streamIdleTimeoutError(idleTimeoutMs);
        }
        if (step.kind === 'aborted') {
            await cancelReader();
            throw abortReasonError(signal);
        }
        const { done, value } = step.result;
        if (done) break;
        const textChunk = decoder.decode(value, { stream: true });
        raw += textChunk;
        if (mode === 'undecided') {
            const t = raw.trimStart();
            if (!t) continue;
            if (isSseResponseText(raw, contentType)) {
                mode = 'sse';
                pending = raw;
            } else if (/^[{["<]/.test(t) || /\r?\n/.test(t)) {
                // 明确是整包 JSON/HTML，或首行已经完整且不是 SSE。
                mode = 'raw';
            } else {
                // 首块可能只含 "d"/"da" 等 SSE 字段名前缀，等下一块再判断，同时别让空闲
                // 计时从上一块重新起算太久（每轮循环都会重新 arm）。
                continue;
            }
        } else if (mode === 'sse') {
            pending += textChunk;
        }
        if (mode === 'sse') consumeLines();
        if (sawTerminalEvent) {
            // A few OpenAI-compatible Claude proxies send [DONE]/finish_reason but
            // keep the HTTP socket alive. The completion is already whole; waiting
            // for reader.done would leave the Qixi loader spinning forever.
            // 但 usage 可能排在终止事件之后一个网络块（choices: []）——正文已经交付，
            // 这里只给一个有界尾捕窗；拿到了或到期都必须走人。
            if (asm.hasUsage || usageGraceMs <= 0) {
                await cancelReader();
                break;
            }
            if (!tailDeadline) tailDeadline = Date.now() + usageGraceMs;
        }
    }
    const tail = decoder.decode();
    if (tail) {
        raw += tail;
        if (mode === 'sse') pending += tail;
    }
    if (mode === 'sse') {
        consumeLines();
        if (pending.trim()) emit(asm.feedLine(pending.trim()));
        const assembled = asm.finish();
        if (assembled) return assembled;
        // 一个 chunk 都没解析出来 → 按原始文本兜底（保留原 preview 报错行为）
    }
    return parseRawBodyText(raw, response.status, contentType);
}

/** 终止事件（[DONE] / finish_reason）之后留给尾随 usage chunk 的宽限窗口。 */
export const TERMINAL_READ_GRACE_MS = 1500;

/**
 * 读响应全文，但见 SSE 终止事件即收口：
 *  - `data: [DONE]` → 立即取消连接，返回已读原始文本；
 *  - 仅见 finish_reason → 给 graceMs 宽限（include_usage 的 usage chunk 常紧跟其后），
 *    到期无新数据则取消。
 * 上游发完终止事件却保持连接不关时（部分 OpenAI 兼容代理的真实行为），调用方
 * 得以立刻拿到结果，而不是把 socket 吊在那里等它自己断。
 * 非 SSE 响应（或 body 不可读）→ 行为等价于 response.text()。
 */
export async function readBodyTextUntilTerminal(
    response: Response,
    graceMs: number = TERMINAL_READ_GRACE_MS,
): Promise<string> {
    if (!response.body?.getReader) return response.text();
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const asm = new SseAssembler();
    let raw = '';
    let pending = '';
    let graceTimer: ReturnType<typeof setTimeout> | null = null;

    const cancelNow = () => {
        try { void reader.cancel(); } catch { /* 已关闭 */ }
    };
    const clearGrace = () => {
        if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
    };
    const armGrace = (ms: number = graceMs) => {
        clearGrace();
        graceTimer = setTimeout(() => { graceTimer = null; cancelNow(); }, ms);
    };
    // [DONE] 之后还可能有 usage 尾块（有代理这么发）；只给一个短窗，拿到了立刻收口。
    const usageTailMs = Math.min(graceMs, TERMINAL_USAGE_GRACE_MS);
    let sawTerminalEvent = false;

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const textChunk = decoder.decode(value, { stream: true });
            raw += textChunk;
            pending += textChunk;
            const lastNl = pending.lastIndexOf('\n');
            if (lastNl < 0) continue;
            const complete = pending.slice(0, lastNl);
            pending = pending.slice(lastNl + 1);
            let explicitDone = false;
            for (const line of complete.split(/\r?\n/)) {
                const delta = asm.feedLine(line);
                if (!delta.done) continue;
                sawTerminalEvent = true;
                if (line.startsWith('data:') && line.slice(5).trim() === '[DONE]') {
                    explicitDone = true;
                    break;
                }
                armGrace();
            }
            if (explicitDone) {
                if (asm.hasUsage) {
                    clearGrace();
                    cancelNow();
                    break;
                }
                // 还没拿到 usage：给有界短窗，等尾块到了就收（到期由 graceTimer 收口）
                armGrace(usageTailMs);
                continue;
            }
            if (sawTerminalEvent && asm.hasUsage) {
                clearGrace();
                cancelNow();
                break;
            }
        }
        const tail = decoder.decode();
        if (tail) {
            raw += tail;
            pending += tail;
        }
        if (pending.trim()) asm.feedLine(pending.trim());
        return raw;
    } finally {
        clearGrace();
    }
}

/**
 * 读响应体：有流式钩子走 SSE 增量读取，否则走整包解析；两者都挂上信号/超时。
 * 超时 abort 后即使底层实现（或测试桩）不把 signal 传导到 body 读取，也能立刻拒绝，
 * 不再无限 await。
 */
async function readResponseBody(
    response: Response,
    hooks: StreamHooks | undefined,
    timing?: { firstDeltaMs?: number },
    startedAt?: number,
    signal?: AbortSignal,
): Promise<any> {
    if (hooks) return readBodyWithStreaming(response, hooks, timing, startedAt, signal);
    const reading = safeResponseJson(response);
    if (!signal) return reading;
    const cancelBody = () => {
        try {
            const pending = response.body?.cancel?.();
            if (pending && typeof pending.catch === 'function') pending.catch(() => { /* 已被读取锁住/已关闭 */ });
        } catch { /* 已关闭 */ }
    };
    if (signal.aborted) {
        cancelBody();
        throw abortReasonError(signal);
    }
    return new Promise<any>((resolve, reject) => {
        const onAbort = () => {
            cancelBody();
            reject(abortReasonError(signal));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        reading.then(
            (value) => {
                signal.removeEventListener('abort', onAbort);
                resolve(value);
            },
            (err) => {
                signal.removeEventListener('abort', onAbort);
                reject(err);
            },
        );
    });
}

/**
 * Chat completions never retry automatically: a timeout/network error does not
 * prove the upstream generation stopped, so retrying can charge the user twice.
 * Other endpoints retry on: 429, 500, 502, 503, 504 and network failures.
 * Returns the parsed JSON data directly.
 *
 * `timeoutMs`：每次尝试的硬超时。如果调用方没在 options.signal 里自带 AbortController，
 * 这里会给每次 attempt 起一个内部 AbortController，超时就 abort，避免提供方 stall
 * 住整个页面（用户误以为卡死，只能重新打开网页）。0 / 未传 = 不超时。
 */
export async function safeFetchJson(
    url: string,
    options: RequestInit,
    maxRetries: number = 2,
    timeoutMs: number = 0,
    /** 可选：补充「哪个 App / 哪个角色 / 用途」到 API 调用记录（设置 → API 调用记录）。 */
    meta?: ApiCallMeta,
    /** 可选：流式增量回调（请求体带 stream:true 时传入才有意义；响应不是 SSE 时静默不触发）。 */
    streamHooks?: StreamHooks,
): Promise<any> {
    const retryableStatuses = new Set([429, 500, 502, 503, 504]);
    let lastError: Error | null = null;
    const urlStr = String(url);
    const automaticRetryLimit = isChatCompletionUrl(urlStr)
        ? 0
        : Math.max(0, Math.floor(Number(maxRetries) || 0));
    let lastStatus: number | undefined;

    // 显式 meta 挂到 RequestInit 给全局 fetch 兜底；同时快照环境标签，避免长响应期间
    // 用户切 App 后被错标。safeFetchJson 与全局拦截器以 requestId 原子去重。
    const metaOptions: RequestInit = meta ? { ...options, __sullyMeta: meta } as RequestInit : options;
    const logMeta = meta || getApiCallAmbientContext();

    // 图片在本机存成 `blobref:` 令牌，发出去对面读不懂——在这里统一还原成 data URL。
    // 各处构造请求的地方就不用各记一遍这件事了（详见 utils/apiBlobRefs.ts）。
    // 循环外做一次：重试用的是同一份 body。
    const resolvedBody = await resolveBlobRefsInRequestBody(metaOptions.body);
    const sendOptions: RequestInit = resolvedBody === metaOptions.body
        ? metaOptions
        : { ...metaOptions, body: resolvedBody as BodyInit };

    for (let attempt = 0; attempt <= automaticRetryLimit; attempt++) {
        // 全局 fetch 拦截器和这里的“已解析响应兜底”共享 ID。前者覆盖裸 fetch，
        // 后者不依赖 Response.clone()，避免部分 iOS/WebView 克隆流不结束时漏记。
        const requestId = `api-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
        // 每次 attempt 建一个独立的 AbortController（仅用于 timeout）
        // 调用方自己的 options.signal 仍然有效，两者任一触发就 abort
        let attemptOptions = { ...sendOptions, __sullyApiCallId: requestId } as RequestInit;
        let timeoutHandle: any = null;
        let timedOut = false;
        let timeoutError: Error | null = null;
        const clearAttemptTimeout = () => {
            if (timeoutHandle) {
                clearTimeout(timeoutHandle);
                timeoutHandle = null;
            }
        };
        if (timeoutMs > 0) {
            const ac = new AbortController();
            timeoutHandle = setTimeout(() => {
                timedOut = true;
                timeoutError = new Error(`timeout ${timeoutMs}ms`);
                timeoutError.name = 'TimeoutError';
                ac.abort(timeoutError);
            }, timeoutMs);
            if (options.signal) {
                // 串联外部 signal：外部 abort 也触发内部
                if (options.signal.aborted) {
                    clearTimeout(timeoutHandle);
                    throw new Error('aborted');
                }
                options.signal.addEventListener('abort', () => ac.abort(), { once: true });
            }
            attemptOptions = { ...attemptOptions, signal: ac.signal };
        }
        const attemptStartedAt = Date.now();
        try {
            const response = await fetch(url, attemptOptions);
            // 注意：timeout 定时器必须活到响应体读完（见下方 readResponseBody）——
            // 拿到响应头就清掉会让「头部秒回、正文挂死」的连接永远 await。
            lastStatus = response.status;
            const headersMs = Date.now() - attemptStartedAt;

            if (!response.ok) {
                // For retryable status codes, retry before giving up
                if (retryableStatuses.has(response.status) && attempt < automaticRetryLimit) {
                    clearAttemptTimeout();
                    const delay = Math.pow(2, attempt) * 1000; // 1s, 2s
                    log.warn('HTTP retry', { status: response.status, attempt: attempt + 1, maxRetries: automaticRetryLimit, delay });
                    await new Promise(r => setTimeout(r, delay));
                    continue;
                }
                // Non-retryable or last attempt: parse body for error details
                const data = await readResponseBody(response, undefined, undefined, undefined, attemptOptions.signal ?? undefined);
                clearAttemptTimeout();
                // 结构化错误：读 message/type/code/param/detail，绝不把对象拍成 [object Object]
                throw new Error(formatApiError(response.status, data));
            }

            const timing: { firstDeltaMs?: number } = {};
            const data = await readResponseBody(response, streamHooks, timing, attemptStartedAt, attemptOptions.signal ?? undefined);
            clearAttemptTimeout();
            if (isChatCompletionUrl(urlStr)) {
                // TTFT 拆分埋点：headers = 首包响应头到达（≈排队+prefill 起点），
                // firstDelta = 第一段正文增量（≈真正的 TTFT，仅流式路径有），
                // total = 整包收完。定位「API 慢 20s」到底慢在 prefill 还是生成。
                const totalMs = Date.now() - attemptStartedAt;
                console.log(`⏱ [API timing] headers=${headersMs}ms${timing.firstDeltaMs != null ? ` firstDelta=${timing.firstDeltaMs}ms` : ''} total=${totalMs}ms${streamHooks ? ' streamed=1' : ''}`);
                appendDevDebugApiLog({
                    url: urlStr,
                    method: options.method,
                    status: response.status,
                    requestBody: options.body,
                    response: data,
                    durationMs: totalMs,
                    headersMs,
                    firstDeltaMs: timing.firstDeltaMs,
                });
                // 已解析响应是最可靠的日志来源：不再把记账成败押在异步
                // response.clone().text() 上。全局拦截器仍负责裸 fetch，并以 requestId 去重。
                recordApiCall({
                    requestId,
                    url: urlStr,
                    body: attemptOptions.body,
                    status: response.status,
                    ok: response.ok,
                    response: data,
                    meta: logMeta,
                    durationMs: totalMs,
                    // 计时拆分一起入库：headers ≈ 排队/prefill，firstDelta ≈ 真 TTFT。
                    headersMs,
                    firstDeltaMs: timing.firstDeltaMs,
                });
            }
            return data;
        } catch (e: any) {
            clearAttemptTimeout();
            // 超时触发后无论底层抛的是 AbortError 还是别的封装，都统一暴露可识别的 timeout 错误。
            const error: any = timedOut && timeoutError ? timeoutError : e;
            lastError = error;

            // AbortError（含 timeout）：是否重试看上层策略，先按可重试处理（网络层面）
            const isAbort = error?.name === 'AbortError' || /aborted|timeout/i.test(error?.message || '');

            // Network errors (fetch itself failed) are retryable
            if ((error?.name === 'TypeError' || isAbort) && attempt < automaticRetryLimit) {
                const delay = Math.pow(2, attempt) * 1000;
                log.warn(isAbort ? 'Timeout/Abort retry' : 'Network error retry', { attempt: attempt + 1, maxRetries: automaticRetryLimit, delay, message: error?.message });
                await new Promise(r => setTimeout(r, delay));
                continue;
            }

            // For HTML/parse errors on non-ok responses during retry, continue
            if (attempt < automaticRetryLimit && error?.message?.includes('API返回了HTML')) {
                const delay = Math.pow(2, attempt) * 1000;
                log.warn('HTML response retry', { attempt: attempt + 1, maxRetries, delay });
                await new Promise(r => setTimeout(r, delay));
                continue;
            }

            if (isChatCompletionUrl(urlStr)) {
                appendDevDebugApiLog({
                    url: urlStr,
                    method: options.method,
                    status: lastStatus,
                    requestBody: options.body,
                    error,
                    durationMs: Date.now() - attemptStartedAt,
                });
            }
            throw error;
        }
    }

    throw lastError || new Error('API请求失败');
}

/**
 * Safely extract the AI content string from an OpenAI-compatible response.
 * Returns '' instead of crashing when the structure is unexpected.
 *
 * Handles thinking models (DeepSeek-R1, GLM-4.5, QwQ, Qwen3, ...):
 *  - Falls back to `reasoning_content` when `content` is missing/empty
 *  - Strips hidden <think>...</think> chain-of-thought blocks
 */
export function extractContent(data: any): string {
    const msg = data?.choices?.[0]?.message;
    const contentToText = (value: unknown): string => {
        if (typeof value === 'string') return value;
        if (Array.isArray(value)) {
            return value.map(part => {
                if (typeof part === 'string') return part;
                if (!part || typeof part !== 'object') return '';
                const record = part as Record<string, unknown>;
                return contentToText(record.text ?? record.content ?? record.value);
            }).filter(Boolean).join('');
        }
        if (value && typeof value === 'object') {
            const record = value as Record<string, unknown>;
            return contentToText(record.text ?? record.content ?? record.value);
        }
        return '';
    };

    let text = contentToText(msg?.content);
    if (!text.trim()) text = contentToText(msg?.reasoning_content ?? msg?.reasoning ?? msg?.thinking);
    // Strip hidden chain-of-thought blocks: <think> / <thinking> / <thought>
    text = text.replace(/<(think|thinking|thought)>[\s\S]*?<\/\1>/gi, '');
    text = text.replace(/<(?:think|thinking|thought)>[\s\S]*$/gi, '');
    return text.trim();
}

/**
 * Robustly extract a JSON object from AI-generated text.
 *
 * Handles common Claude format instabilities:
 *  - JSON wrapped in ```json ... ``` code blocks
 *  - Extra prose before/after the JSON ("Here is the result: { ... }")
 *  - Trailing commas in arrays/objects  (common Claude habit)
 *  - Single-quoted strings
 *  - Unquoted keys
 *
 * Returns parsed object on success, null on total failure.
 */
/**
 * Walk through a JSON-ish string and re-escape `"` characters that appear inside
 * string values but weren't escaped by the LLM.
 *
 * Common with Claude when the content quotes a phrase ("还不够好" / "我爱你"等)
 * inside a string value — the inner quotes break JSON.parse because they look
 * like closing delimiters.
 *
 * Heuristic for distinguishing "real closing quote" vs "unescaped inner quote":
 *   A `"` is treated as closing iff the next non-whitespace char is one of
 *   , } ] : end-of-input. Otherwise it's an inner quote and gets \-escaped.
 */
function escapeUnescapedInnerQuotes(text: string): string {
    let result = '';
    let inString = false;
    let escaped = false;

    for (let i = 0; i < text.length; i++) {
        const ch = text[i];

        if (escaped) { result += ch; escaped = false; continue; }
        if (ch === '\\' && inString) { result += ch; escaped = true; continue; }

        if (ch === '"') {
            if (!inString) {
                inString = true;
                result += ch;
                continue;
            }
            // We're inside a string. Look ahead to decide: closing or inner?
            let j = i + 1;
            while (j < text.length && /[ \t\r\n]/.test(text[j])) j++;
            const next = j < text.length ? text[j] : '';
            // Closing iff next meaningful char is one of , } ] : or EOF
            if (next === '' || next === ',' || next === '}' || next === ']' || next === ':') {
                inString = false;
                result += ch;
            } else {
                // Inner unescaped quote → escape it
                result += '\\"';
            }
            continue;
        }

        result += ch;
    }

    return result;
}

/**
 * Attempt to repair truncated JSON by closing open strings, arrays, and objects.
 * Handles the common case where LLM output is cut off mid-string.
 */
function repairTruncatedJson(text: string): string | null {
    // If it already ends with } or ], it's probably not truncated in a way we can fix
    const trimmed = text.trim();
    if (trimmed.endsWith('}') || trimmed.endsWith(']')) return null; // let other steps handle it

    // Walk through the string tracking state
    let inString = false;
    let escaped = false;
    const stack: ('{' | '[')[] = [];
    let lastKeyValueEnd = 0; // position after last complete key:value pair

    for (let i = 0; i < trimmed.length; i++) {
        const ch = trimmed[i];

        if (escaped) { escaped = false; continue; }
        if (ch === '\\' && inString) { escaped = true; continue; }

        if (ch === '"') {
            inString = !inString;
            continue;
        }

        if (inString) continue;

        if (ch === '{') stack.push('{');
        else if (ch === '[') stack.push('[');
        else if (ch === '}') { if (stack.length > 0 && stack[stack.length - 1] === '{') stack.pop(); }
        else if (ch === ']') { if (stack.length > 0 && stack[stack.length - 1] === '[') stack.pop(); }

        // Track positions after complete values at object level
        if (stack.length === 1 && stack[0] === '{' && (ch === ',' || ch === '}')) {
            lastKeyValueEnd = i + 1;
        }
    }

    if (stack.length === 0) return null; // balanced, nothing to repair

    // Strategy: truncate to last complete key:value, then close brackets
    let repaired = '';
    if (lastKeyValueEnd > 0) {
        repaired = trimmed.slice(0, lastKeyValueEnd).replace(/,\s*$/, '');
    } else {
        // No complete key:value found at top level, try closing from current position
        repaired = trimmed;
        // If we're in an open string, close it
        if (inString) repaired += '"';
    }

    // Close remaining open brackets in reverse order
    for (let i = stack.length - 1; i >= 0; i--) {
        repaired += stack[i] === '{' ? '}' : ']';
    }

    return repaired;
}

export function extractJson(raw: string): any | null {
    if (!raw) return null;

    // 1. Strip markdown code fences
    let text = raw
        .replace(/^```(?:json|JSON)?\s*\n?/gm, '')
        .replace(/\n?```\s*$/gm, '')
        .trim();

    // 2. Try direct parse first (fast path)
    try { return JSON.parse(text); } catch {}

    // 3. Extract the outermost { ... } or [ ... ]
    const objMatch = text.match(/(\{[\s\S]*\})/);
    const arrMatch = text.match(/(\[[\s\S]*\])/);
    // Prefer whichever starts earlier in the text
    let jsonStr = '';
    if (objMatch && arrMatch) {
        jsonStr = (text.indexOf(objMatch[1]) <= text.indexOf(arrMatch[1]))
            ? objMatch[1] : arrMatch[1];
    } else {
        jsonStr = objMatch?.[1] || arrMatch?.[1] || '';
    }

    if (!jsonStr) return null;

    // 4. Try parsing the extracted substring
    try { return JSON.parse(jsonStr); } catch {}

    // 5. Fix common AI formatting issues and retry
    let fixed = jsonStr
        // Trailing commas: ,} or ,]
        .replace(/,\s*([}\]])/g, '$1')
        // Single quotes → double quotes (careful with apostrophes in text)
        // Only replace quotes that look like JSON string delimiters
        .replace(/'/g, '"')
        // Unquoted keys:  { foo: "bar" } → { "foo": "bar" }
        .replace(/([{,]\s*)([a-zA-Z_]\w*)\s*:/g, '$1"$2":');

    try { return JSON.parse(fixed); } catch {}

    // 6. Try to repair unescaped inner quotes (LLM writes naked " inside a string value).
    // Common with Claude when the content quotes a phrase like 「埋一句"我爱你"」
    // — the inner " breaks JSON parsing because they're not \-escaped.
    const innerQuoteFixed = escapeUnescapedInnerQuotes(jsonStr);
    if (innerQuoteFixed && innerQuoteFixed !== jsonStr) {
        try { return JSON.parse(innerQuoteFixed); } catch {}
        try {
            return JSON.parse(innerQuoteFixed
                .replace(/,\s*([}\]])/g, '$1')
                .replace(/([{,]\s*)([a-zA-Z_]\w*)\s*:/g, '$1"$2":'));
        } catch {}
    }

    // 7. Try to repair truncated JSON (LLM hit max_tokens)
    // Find the first { and attempt to close any open strings/brackets
    const firstBrace = text.indexOf('{');
    if (firstBrace >= 0) {
        let truncated = text.slice(firstBrace);
        const repaired = repairTruncatedJson(truncated);
        if (repaired) {
            try { return JSON.parse(repaired); } catch {}
            // Also try with common fixes applied
            try {
                return JSON.parse(repaired
                    .replace(/,\s*([}\]])/g, '$1')
                    .replace(/([{,]\s*)([a-zA-Z_]\w*)\s*:/g, '$1"$2":'));
            } catch {}
            // Also try escaping inner quotes on the truncated-repaired version
            const repairedInnerFixed = escapeUnescapedInnerQuotes(repaired);
            if (repairedInnerFixed !== repaired) {
                try { return JSON.parse(repairedInnerFixed); } catch {}
            }
        }
    }

    // 8. Last resort: try to extract individual JSON objects if there are multiple
    // (AI sometimes outputs two JSON blocks, take the larger one)
    const allObjects = [...text.matchAll(/\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g)];
    if (allObjects.length > 0) {
        // Sort by length, try the longest first (most likely the full response)
        const sorted = allObjects.sort((a, b) => b[0].length - a[0].length);
        for (const m of sorted) {
            try {
                return JSON.parse(m[0].replace(/,\s*([}\]])/g, '$1'));
            } catch {}
            try {
                const fixedInner = escapeUnescapedInnerQuotes(m[0]);
                return JSON.parse(fixedInner.replace(/,\s*([}\]])/g, '$1'));
            } catch {}
        }
    }

    // 9. AI sometimes wraps the expected JSON in a wrapper object like {"result": {...}}
    // Try to find the first nested object value and return it
    for (const m of allObjects) {
        try {
            const parsed = JSON.parse(m[0].replace(/,\s*([}\]])/g, '$1'));
            const vals = Object.values(parsed);
            if (vals.length === 1 && typeof vals[0] === 'object' && vals[0] !== null) return vals[0];
        } catch {}
    }

    console.error('[extractJson] All attempts failed. Raw:', raw.slice(0, 300));
    return null;
}
