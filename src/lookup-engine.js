/**
 * Smart lookup orchestration, prompt formatting, active book binding,
 * and optional native Tool Calling registration for 不懂就查.
 */

import { LOOKUP_MODES, NATIVE_TOOL_NAMES } from './constants.js';
import { buildCompactToc } from './novel-parser.js';
import { extractLocalFallbackQueries } from './search-engine.js';
import { callPlannerLLM, extractJsonObject } from './llm-client.js';

/**
 * Determine the binding key for the currently opened character or group chat.
 * @param {object} context
 * @returns {string}
 */
export function getCurrentBindingKey(context) {
    if (!context) return '';
    if (context.groupId) {
        return `group:${context.groupId}`;
    }
    const chId = context.characterId;
    if (chId !== undefined && chId !== null && Array.isArray(context.characters)) {
        const ch = context.characters[chId];
        if (ch?.avatar) {
            return `char:${ch.avatar}`;
        }
    }
    return '';
}

/**
 * Resolve which book IDs are active for the current character/group (fallback to global).
 * @param {object} settings
 * @param {object} context
 * @param {Array<{ id: string }>} [availableBooksMeta]
 * @returns {{ bookIds: string[], source: 'character'|'global'|'none', bindingKey: string }}
 */
export function resolveActiveBookIds(settings, context, availableBooksMeta = null) {
    const validSet = availableBooksMeta
        ? new Set(availableBooksMeta.map(b => b.id))
        : null;
    const filterValid = (arr) => {
        if (!Array.isArray(arr)) return [];
        const unique = Array.from(new Set(arr.filter(Boolean)));
        return validSet ? unique.filter(id => validSet.has(id)) : unique;
    };

    const bindingKey = getCurrentBindingKey(context);
    if (bindingKey && settings?.charBookMap && Array.isArray(settings.charBookMap[bindingKey])) {
        const charIds = filterValid(settings.charBookMap[bindingKey]);
        if (charIds.length > 0) {
            return { bookIds: charIds, source: 'character', bindingKey };
        }
    }

    const globalIds = filterValid(settings?.globalBookIds);
    if (globalIds.length > 0) {
        return { bookIds: globalIds, source: 'global', bindingKey };
    }

    return { bookIds: [], source: 'none', bindingKey };
}

/**
 * Strip noisy HTML/script blocks and truncate text cleanly for planner context.
 * @param {string} raw
 * @param {number} maxLen
 * @returns {string}
 */
function cleanMessageForPlanner(raw, maxLen = 450) {
    if (!raw || typeof raw !== 'string') return '';
    const cleaned = raw
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .replace(/<details[\s\S]*?<\/details>/gi, '')
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    if (cleaned.length <= maxLen) return cleaned;
    return `${cleaned.slice(0, maxLen)}…`;
}

/**
 * Format the most recent non-system chat messages for the planner prompt.
 * @param {Array<object>} coreChat
 * @param {number} [maxMessages=6]
 * @returns {string}
 */
export function formatRecentChatForPlanner(coreChat, maxMessages = 6) {
    if (!Array.isArray(coreChat) || coreChat.length === 0) return '（暂无对话记录）';
    const count = Math.max(1, Math.min(16, Number(maxMessages) || 6));
    const usable = coreChat
        .filter(m => m && !m.is_system && !m.extra?.isSmallSys && m.mes)
        .slice(-count);

    if (usable.length === 0) return '（暂无对话记录）';

    return usable
        .map(m => {
            const roleLabel = m.is_user ? (m.name || '用户') : (m.name || 'AI');
            const body = cleanMessageForPlanner(String(m.mes), 450);
            return `[${roleLabel}]: ${body}`;
        })
        .join('\n');
}

/**
 * Neutralize EJS delimiters (`<%` / `%>`) so ST-Prompt-Template never throws
 * syntax errors if novel TXT prose or user sticky notes contain them.
 * @param {string} text
 * @returns {string}
 */
export function sanitizeForTemplateEngines(text) {
    if (!text || typeof text !== 'string') return '';
    return text.replace(/<%/g, '< %').replace(/%>/g, '% >');
}

/**
 * Format standalone user sticky note prompt when no novel excerpt was injected.
 * @param {string} noteText
 * @returns {string}
 */
export function formatStickyNotePrompt(noteText) {
    const clean = sanitizeForTemplateEngines(String(noteText || '').trim());
    if (!clean) return '';
    return [
        '<bdjc_note source="不懂就查便签">',
        '以下是用户在「不懂就查」便签中写下的本次写作/查书提示，请在自然不破坏人设与文风的前提下优先兼顾：',
        clean,
        '</bdjc_note>',
    ].join('\n');
}

/**
 * Format retrieved novel excerpts into a clean, well-bounded reference block.
 * @param {Array<object>} results
 * @param {object} options
 * @param {object|null} [options.rewriteContext]
 * @param {string} [options.stickyNoteText='']
 * @returns {string}
 */
export function formatNovelReferencePrompt(results, { rewriteContext = null, stickyNoteText = '' } = {}) {
    if (!Array.isArray(results) || results.length === 0) return '';

    const sections = results.map((r, i) => {
        const chTag = r.chapterTitle ? ` · ${r.chapterTitle}` : '';
        const safeExcerpt = sanitizeForTemplateEngines(r.excerpt);
        const safeBookTitle = sanitizeForTemplateEngines(r.bookTitle);
        const safeChTag = sanitizeForTemplateEngines(chTag);
        return `【片段 ${i + 1}｜《${safeBookTitle}》${safeChTag}】\n${safeExcerpt}`;
    });

    const cleanNote = sanitizeForTemplateEngines(String(stickyNoteText || '').trim());
    const cleanHint = sanitizeForTemplateEngines(String(rewriteContext?.customHint || '').trim());
    const noteDuplicate = cleanNote && cleanHint && cleanHint.includes(cleanNote);
    const noteLine = cleanNote && !noteDuplicate ? `用户便签提示：${cleanNote}` : '';

    if (rewriteContext) {
        const hintLine = cleanHint ? `用户重点提示：${cleanHint}` : '';
        return [
            '<novel_reference source="不懂就查" mode="rewrite_verify">',
            '以下为刚刚从绑定小说原文中检索到的参考段落。用户对上一版回答不满意，要求你先核查原文事实与细节后再重写。',
            '请严格校正人物性格、台词习惯、事件时间线、地点细节与设定规则，避免与原文冲突，并自然地重写本轮回答（不要生硬复述标签或提到“我查阅了资料”）。',
            hintLine,
            noteLine,
            '',
            sections.join('\n\n'),
            '</novel_reference>',
        ].filter(Boolean).join('\n');
    }

    return [
        '<novel_reference source="不懂就查">',
        '以下为按需从绑定小说原文中检索到的相关段落，仅供你核对事实、人物性格、关系与设定细节使用。',
        '请自然融入叙事与对话中，若当前剧情已偏离原著则以当前聊天进展为准，不要生硬抄写或暴露标签。',
        noteLine,
        '',
        sections.join('\n\n'),
        '</novel_reference>',
    ].filter(Boolean).join('\n');
}

/**
 * Build planner system + user prompts for auto / force / rewrite scenarios.
 */
function buildPlannerPrompts({ coreChat, activeBooks, settings, forceLookup, rewriteContext, stickyNoteText = '' }) {
    const toc = buildCompactToc(activeBooks, 72);
    const recentText = formatRecentChatForPlanner(coreChat, settings.recentMessagesCount);
    const cleanNote = String(stickyNoteText || '').trim();

    const systemPrompt = [
        '你是「不懂就查」的小说原著检索决策器。你的唯一任务是判断是否需要查询绑定的小说 TXT 原文，并生成精准的检索关键词。',
        '请严格只输出一个合法 JSON 对象，不要包含任何解释、前缀、后缀或 Markdown 代码块。',
        'JSON 格式：',
        '{"need_lookup": true或false, "reason": "不超过40字的简短原因", "queries": ["关键词1", "关键词2"], "chapter_hints": [12]}',
        '关键词规则：',
        '- queries 最多 5 个，每个必须是原文中很可能出现的具体实体词（人名、地名、招式、道具、称号、事件名、原著短语），不要写长句子或泛词。',
        '- chapter_hints 可选，仅在对话或目录明显指向具体章节号时填写正整数，不确定则填空数组 []。',
    ].join('\n');

    const parts = [];
    parts.push('【已绑定小说目录概览】');
    parts.push(toc || '（无目录信息）');
    parts.push('');
    parts.push('【最近对话记录】');
    parts.push(recentText);

    if (cleanNote) {
        parts.push('');
        parts.push('【用户查书便签（请优先结合此便签决定是否查询与检索关键词）】');
        parts.push(cleanNote.slice(0, 400));
    }

    if (rewriteContext) {
        parts.push('');
        parts.push('【本次任务：先查原文再重写】');
        parts.push('用户对刚才这一版 AI 回答不满意，点击了「先查原文再重写」按钮。');
        if (rewriteContext.previousReply) {
            parts.push('上一版 AI 回答（节选）：');
            parts.push(cleanMessageForPlanner(rewriteContext.previousReply, 1100));
        }
        if (rewriteContext.customHint) {
            parts.push(`用户补充提示（务必优先围绕它检索）：${rewriteContext.customHint}`);
        }
        parts.push('要求：必须返回 "need_lookup": true。请分析上一版回答最可能出现遗漏、OOC、设定偏差或时间线错误的点，给出 2~5 个最精准的原文检索词（可含 chapter_hints）。');
    } else if (forceLookup) {
        parts.push('');
        parts.push('【本次任务：用户已开启“先查再写”】');
        parts.push('要求：必须返回 "need_lookup": true。请结合最近对话与小说目录，提取 2~5 个最需要核查的原文检索词（可含 chapter_hints）。');
    } else {
        parts.push('');
        parts.push('【本次任务：自主判断是否需要查原文】');
        parts.push('判定标准：');
        parts.push('- 只有当下一轮回答确实涉及具体的原著剧情节点、过往经历、人物隐藏关系/性格细节、世界观规则、地点/道具/技能设定、或具体原作表述时，才返回 "need_lookup": true。');
        parts.push('- 日常寒暄、纯情绪互动、动作衔接、或最近对话里已经完全交代清楚的内容，必须返回 "need_lookup": false 并让 queries 为 []。');
    }

    return { systemPrompt, userPrompt: parts.join('\n') };
}

/**
 * Execute smart lookup: decide (if auto) -> generate queries -> hybrid search -> format prompt.
 * Supports dependency injection (`llmCaller` / `searchIndex`) for clean automated testing.
 *
 * @param {object} params
 * @param {Array<object>} params.coreChat
 * @param {object} params.settings
 * @param {Array<object>} params.activeBooks
 * @param {object} params.searchIndex
 * @param {boolean} [params.forceLookup=false]
 * @param {object|null} [params.rewriteContext=null]
 * @param {AbortSignal|null} [params.signal=null]
 * @param {Function} [params.llmCaller=callPlannerLLM]
 * @returns {Promise<{ needLookup: boolean, reason: string, queries: string[], chapterHints: number[], results: Array<object>, injectedText: string, injectedChars: number, plannerSource: string, usedFallback: boolean, durationMs: number, error: string }>}
 */
export async function runSmartLookup({
    coreChat,
    settings,
    activeBooks,
    searchIndex,
    forceLookup = false,
    rewriteContext = null,
    stickyNoteText = '',
    signal = null,
    llmCaller = callPlannerLLM,
}) {
    const startTime = Date.now();
    const isForced = Boolean(forceLookup || rewriteContext);
    const cleanNote = String(stickyNoteText || '').trim();
    const mergedHint = [rewriteContext?.customHint || '', cleanNote].filter(Boolean).join(' ').trim();

    if (!Array.isArray(activeBooks) || activeBooks.length === 0) {
        return {
            needLookup: false,
            reason: '未绑定小说 TXT',
            queries: [],
            chapterHints: [],
            results: [],
            injectedText: '',
            injectedChars: 0,
            plannerSource: 'none',
            usedFallback: false,
            durationMs: Date.now() - startTime,
            error: '',
        };
    }

    const { systemPrompt, userPrompt } = buildPlannerPrompts({
        coreChat,
        activeBooks,
        settings,
        forceLookup: isForced,
        rewriteContext,
        stickyNoteText: cleanNote,
    });

    let plannerSource = 'none';
    let decision = null;
    let errorMsg = '';

    try {
        const resp = await llmCaller({ systemPrompt, userPrompt, settings, signal });
        plannerSource = resp?.source || 'llm';
        decision = extractJsonObject(resp?.text || '');
        if (!decision) {
            errorMsg = '规划器返回格式不是有效 JSON';
        }
    } catch (err) {
        errorMsg = err?.message || String(err);
    }

    // Handle auto mode decision / fail-open
    if (!isForced) {
        if (!decision) {
            // Fail-open cleanly in auto mode — never block the chat!
            return {
                needLookup: false,
                reason: errorMsg ? `规划失败已自动放行（${errorMsg.slice(0, 60)}）` : '规划未返回有效结果，已放行',
                queries: [],
                chapterHints: [],
                results: [],
                injectedText: '',
                injectedChars: 0,
                plannerSource,
                usedFallback: false,
                durationMs: Date.now() - startTime,
                error: errorMsg,
            };
        }

        if (!decision.need_lookup) {
            return {
                needLookup: false,
                reason: decision.reason || '本轮无需查原著，直接回答',
                queries: [],
                chapterHints: [],
                results: [],
                injectedText: '',
                injectedChars: 0,
                plannerSource,
                usedFallback: false,
                durationMs: Date.now() - startTime,
                error: '',
            };
        }
    }

    // Build search queries (with automatic local fallback in forced/rewrite mode)
    let queries = decision?.queries || [];
    let chapterHints = decision?.chapter_hints || [];
    let reason = decision?.reason || (rewriteContext ? '先查原文再重新生成' : '已强制核查原文');
    let usedFallback = false;

    if (queries.length === 0 && chapterHints.length === 0) {
        if (!isForced) {
            return {
                needLookup: false,
                reason: 'AI 判断需要查询但未给出关键词，已跳过',
                queries: [],
                chapterHints: [],
                results: [],
                injectedText: '',
                injectedChars: 0,
                plannerSource,
                usedFallback: false,
                durationMs: Date.now() - startTime,
                error: '',
            };
        }
        const fallback = extractLocalFallbackQueries(
            coreChat,
            rewriteContext?.previousReply || '',
            mergedHint,
        );
        queries = fallback.queries;
        chapterHints = fallback.chapterHints;
        usedFallback = true;
        if (errorMsg) {
            reason = `规划异常已启用本地关键词兜底（${errorMsg.slice(0, 40)}）`;
        } else {
            reason = '已使用本地关键词检索原文';
        }
    }

    const searchOpts = {
        queries,
        chapterHints,
        topK: Number(settings?.topK) || 4,
        snippetRadius: Number(settings?.snippetRadius) || 480,
        maxInjectChars: Number(settings?.maxInjectChars) || 3600,
    };

    let searchRes = searchIndex.search(activeBooks, searchOpts);

    // If forced lookup returned 0 hits with planner queries, retry once with local fallback
    if (isForced && (!searchRes.results || searchRes.results.length === 0) && !usedFallback) {
        const fallback = extractLocalFallbackQueries(
            coreChat,
            rewriteContext?.previousReply || '',
            mergedHint,
        );
        if (fallback.queries.length > 0 || fallback.chapterHints.length > 0) {
            const retryRes = searchIndex.search(activeBooks, {
                ...searchOpts,
                queries: fallback.queries,
                chapterHints: fallback.chapterHints,
            });
            if (retryRes.results && retryRes.results.length > 0) {
                searchRes = retryRes;
                queries = fallback.queries;
                chapterHints = fallback.chapterHints;
                usedFallback = true;
                reason = `${reason}（主词未命中，已用本地词补充命中）`;
            }
        }
    }

    const results = searchRes?.results || [];
    const injectedText = results.length > 0
        ? formatNovelReferencePrompt(results, { rewriteContext, stickyNoteText: cleanNote })
        : '';

    return {
        needLookup: true,
        reason,
        queries,
        chapterHints,
        results,
        injectedText,
        injectedChars: injectedText.length,
        plannerSource,
        usedFallback,
        durationMs: Date.now() - startTime,
        error: errorMsg,
    };
}

let nativeToolsRegistered = false;

/**
 * Register optional native Function Calling tools (`bdjc_search_novel`, `bdjc_read_chapter`, `bdjc_list_chapters`).
 * Safe & idempotent: tools are ONLY activated when user selects `lookupMode === 'native_tool'`,
 * `settings.enabled === true`, ST supports tool calling, and active books exist.
 */
export function registerNativeToolsOnce({ getSettings, getActiveBooks, searchIndex, onToolLog }) {
    if (nativeToolsRegistered) return;
    const context = globalThis.SillyTavern?.getContext?.();
    if (!context || typeof context.registerFunctionTool !== 'function') return;

    const shouldRegister = async () => {
        try {
            const s = getSettings();
            if (!s?.enabled || s.lookupMode !== LOOKUP_MODES.NATIVE_TOOL) return false;
            if (typeof context.isToolCallingSupported === 'function' && !context.isToolCallingSupported()) {
                return false;
            }
            const books = await getActiveBooks();
            return Array.isArray(books) && books.length > 0;
        } catch {
            return false;
        }
    };

    try {
        context.registerFunctionTool({
            name: NATIVE_TOOL_NAMES.SEARCH,
            displayName: '不懂就查：搜索小说原文',
            description: '当且仅当你确实需要核对原著剧情、人物经历、关系细节、设定规则或原话时调用此工具搜索已绑定的小说 TXT。日常闲聊不需要调用。',
            parameters: {
                type: 'object',
                properties: {
                    queries: {
                        type: 'array',
                        items: { type: 'string' },
                        description: '1~5 个具体检索词（人名、地名、道具、招式、事件词）',
                    },
                    chapter_hints: {
                        type: 'array',
                        items: { type: 'integer' },
                        description: '可选：疑似相关的章节编号',
                    },
                },
                required: ['queries'],
            },
            shouldRegister,
            formatMessage: async (params) => {
                const qs = Array.isArray(params?.queries) ? params.queries.join('、') : '';
                return `不懂就查正在搜索原文：${qs || '…'}`;
            },
            action: async (params) => {
                const t0 = Date.now();
                const s = getSettings();
                const books = await getActiveBooks();
                const queries = Array.isArray(params?.queries) ? params.queries : [];
                const chapterHints = Array.isArray(params?.chapter_hints) ? params.chapter_hints : [];
                const res = searchIndex.search(books, {
                    queries,
                    chapterHints,
                    topK: Number(s?.topK) || 4,
                    snippetRadius: Number(s?.snippetRadius) || 480,
                    maxInjectChars: Number(s?.maxInjectChars) || 3600,
                });
                const formatted = res.results.length > 0
                    ? res.results.map((r, idx) => `【${idx + 1}｜《${r.bookTitle}》${r.chapterTitle}】\n${r.excerpt}`).join('\n\n')
                    : '未在绑定小说中找到匹配段落，可尝试更换更短的实体关键词。';
                onToolLog?.({
                    triggerType: 'native_tool',
                    mode: LOOKUP_MODES.NATIVE_TOOL,
                    needLookup: true,
                    reason: 'AI 主动调用搜索工具',
                    queries,
                    chapterHints,
                    hitCount: res.results.length,
                    injectedChars: formatted.length,
                    snippetsPreview: res.results.map(r => ({
                        bookTitle: r.bookTitle,
                        chapterTitle: r.chapterTitle,
                        score: r.score,
                        excerpt: r.excerpt,
                    })),
                    plannerSource: 'native_tool',
                    durationMs: Date.now() - t0,
                    error: '',
                });
                return formatted;
            },
        });

        context.registerFunctionTool({
            name: NATIVE_TOOL_NAMES.READ_CHAPTER,
            displayName: '不懂就查：读取指定章节',
            description: '读取绑定小说中的指定章节正文（按章节号或标题关键词）。',
            parameters: {
                type: 'object',
                properties: {
                    chapter_number: {
                        type: 'integer',
                        description: '章节编号（如 12）',
                    },
                    chapter_query: {
                        type: 'string',
                        description: '章节标题关键词（如 "大比"）',
                    },
                    book_title: {
                        type: 'string',
                        description: '可选：书名关键词',
                    },
                },
            },
            shouldRegister,
            formatMessage: async (params) => {
                const label = params?.chapter_number ? `第${params.chapter_number}章` : (params?.chapter_query || '指定章节');
                return `不懂就查正在读取原文：${label}`;
            },
            action: async (params) => {
                const t0 = Date.now();
                const s = getSettings();
                const books = await getActiveBooks();
                const ch = searchIndex.readChapter(books, {
                    bookTitle: params?.book_title || '',
                    chapterNumber: params?.chapter_number ?? null,
                    chapterQuery: params?.chapter_query || '',
                    maxChars: Number(s?.maxInjectChars) || 3600,
                });
                const text = ch
                    ? `【《${ch.bookTitle}》${ch.chapterTitle}${ch.truncated ? '（已截断）' : ''}】\n${ch.content}`
                    : '未找到指定章节，请先调用 bdjc_list_chapters 查看章节列表。';
                onToolLog?.({
                    triggerType: 'native_tool',
                    mode: LOOKUP_MODES.NATIVE_TOOL,
                    needLookup: true,
                    reason: 'AI 主动读取指定章节',
                    queries: params?.chapter_query ? [params.chapter_query] : [],
                    chapterHints: params?.chapter_number ? [Number(params.chapter_number)] : [],
                    hitCount: ch ? 1 : 0,
                    injectedChars: text.length,
                    snippetsPreview: ch ? [{
                        bookTitle: ch.bookTitle,
                        chapterTitle: ch.chapterTitle,
                        score: 100,
                        excerpt: ch.content.slice(0, 600),
                    }] : [],
                    plannerSource: 'native_tool',
                    durationMs: Date.now() - t0,
                    error: '',
                });
                return text;
            },
        });

        context.registerFunctionTool({
            name: NATIVE_TOOL_NAMES.LIST_CHAPTERS,
            displayName: '不懂就查：查看小说目录',
            description: '查看当前绑定小说的书名、总章数与目录概览。',
            parameters: {
                type: 'object',
                properties: {},
            },
            shouldRegister,
            formatMessage: async () => '不懂就查正在查看小说目录…',
            action: async () => {
                const books = await getActiveBooks();
                return buildCompactToc(books, 100) || '当前未绑定小说。';
            },
        });

        nativeToolsRegistered = true;
    } catch (err) {
        console.warn('[不懂就查] 注册原生 Function Tool 失败:', err);
    }
}
