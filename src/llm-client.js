/**
 * Conflict-free LLM planner caller and robust JSON extractor for 不懂就查.
 * Never mutates chat[], never invokes Generate(), never triggers generate_interceptor.
 */

import { API_MODES } from './constants.js';

let cachedCreateGenParams = null;
let triedImportOpenAI = false;

/**
 * Mapping from SillyTavern `chat_completion_source` to its model dropdown selector
 * and `chatCompletionSettings` field key. Used to read same-API models and apply
 * per-request model overrides without mutating global ST settings.
 */
export const SOURCE_MODEL_META = Object.freeze({
    custom: Object.freeze({ selectId: '#model_custom_select', settingKey: 'custom_model' }),
    openai: Object.freeze({ selectId: '#model_openai_select', settingKey: 'openai_model' }),
    makersuite: Object.freeze({ selectId: '#model_google_select', settingKey: 'google_model' }),
    vertexai: Object.freeze({ selectId: '#model_vertexai_select', settingKey: 'vertexai_model' }),
    claude: Object.freeze({ selectId: '#model_claude_select', settingKey: 'claude_model' }),
    openrouter: Object.freeze({ selectId: '#model_openrouter_select', settingKey: 'openrouter_model' }),
    deepseek: Object.freeze({ selectId: '#model_deepseek_select', settingKey: 'deepseek_model' }),
    siliconflow: Object.freeze({ selectId: '#model_siliconflow_select', settingKey: 'siliconflow_model' }),
    groq: Object.freeze({ selectId: '#model_groq_select', settingKey: 'groq_model' }),
    mistralai: Object.freeze({ selectId: '#model_mistralai_select', settingKey: 'mistralai_model' }),
    cohere: Object.freeze({ selectId: '#model_cohere_select', settingKey: 'cohere_model' }),
    perplexity: Object.freeze({ selectId: '#model_perplexity_select', settingKey: 'perplexity_model' }),
    ai21: Object.freeze({ selectId: '#model_ai21_select', settingKey: 'ai21_model' }),
    electronhub: Object.freeze({ selectId: '#model_electronhub_select', settingKey: 'electronhub_model' }),
    chutes: Object.freeze({ selectId: '#model_chutes_select', settingKey: 'chutes_model' }),
    nanogpt: Object.freeze({ selectId: '#model_nanogpt_select', settingKey: 'nanogpt_model' }),
    aimlapi: Object.freeze({ selectId: '#model_aimlapi_select', settingKey: 'aimlapi_model' }),
    xai: Object.freeze({ selectId: '#model_xai_select', settingKey: 'xai_model' }),
    pollinations: Object.freeze({ selectId: '#model_pollinations_select', settingKey: 'pollinations_model' }),
    moonshot: Object.freeze({ selectId: '#model_moonshot_select', settingKey: 'moonshot_model' }),
    fireworks: Object.freeze({ selectId: '#model_fireworks_select', settingKey: 'fireworks_model' }),
    cometapi: Object.freeze({ selectId: '#model_cometapi_select', settingKey: 'cometapi_model' }),
    zai: Object.freeze({ selectId: '#model_zai_select', settingKey: 'zai_model' }),
});

function applyModelOverrideToClone(tempSettings, source, modelOverride) {
    const clean = String(modelOverride || '').trim();
    if (!clean || !tempSettings || typeof tempSettings !== 'object') return;
    const meta = SOURCE_MODEL_META[String(source || '')];
    if (meta?.settingKey) {
        tempSettings[meta.settingKey] = clean;
    }
}

/**
 * Strip thinking/reasoning blocks and markdown fences, then extract & validate
 * the planner JSON decision object. Pure function — safe for Node unit testing.
 * @param {string} rawText
 * @returns {{ need_lookup: boolean, reason: string, queries: string[], chapter_hints: number[] }|null}
 */
export function extractJsonObject(rawText) {
    if (!rawText || typeof rawText !== 'string') return null;

    let cleaned = rawText
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .replace(/<reasoning>[\s\S]*?<\/reasoning>/gi, '')
        .trim();

    if (!cleaned) return null;

    // Strip markdown code fences if present
    const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    if (fenceMatch && fenceMatch[1]) {
        cleaned = fenceMatch[1].trim();
    }

    let parsed = null;
    try {
        parsed = JSON.parse(cleaned);
    } catch {
        // Scan for the first balanced JSON object respecting string literals & escapes
        const candidate = findFirstBalancedJsonObject(cleaned);
        if (candidate) {
            try {
                parsed = JSON.parse(candidate);
            } catch {
                parsed = null;
            }
        }
    }

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return null;
    }

    // Normalize fields safely
    let needLookup = false;
    if (typeof parsed.need_lookup === 'boolean') {
        needLookup = parsed.need_lookup;
    } else if (typeof parsed.need_lookup === 'string') {
        needLookup = ['true', '1', 'yes', '需要'].includes(parsed.need_lookup.trim().toLowerCase());
    } else if (typeof parsed.need_lookup === 'number') {
        needLookup = parsed.need_lookup > 0;
    } else if (Array.isArray(parsed.queries) && parsed.queries.length > 0 && parsed.need_lookup === undefined) {
        needLookup = true;
    }

    const reason = typeof parsed.reason === 'string' ? parsed.reason.trim().slice(0, 300) : '';

    const queries = [];
    const seenQ = new Set();
    if (Array.isArray(parsed.queries)) {
        for (const q of parsed.queries) {
            if (typeof q !== 'string') continue;
            const t = q.trim().slice(0, 60);
            if (t.length < 1) continue;
            const low = t.toLowerCase();
            if (seenQ.has(low)) continue;
            seenQ.add(low);
            queries.push(t);
            if (queries.length >= 6) break;
        }
    }

    const chapterHints = [];
    const seenCh = new Set();
    if (Array.isArray(parsed.chapter_hints)) {
        for (const h of parsed.chapter_hints) {
            const num = typeof h === 'number' ? Math.floor(h) : parseInt(String(h).replace(/[^0-9]/g, ''), 10);
            if (Number.isFinite(num) && num > 0 && !seenCh.has(num)) {
                seenCh.add(num);
                chapterHints.push(num);
                if (chapterHints.length >= 5) break;
            }
        }
    }

    return {
        need_lookup: needLookup,
        reason,
        queries,
        chapter_hints: chapterHints,
    };
}

/**
 * Find the first balanced `{ ... }` substring respecting quotes and backslash escapes.
 * @param {string} text
 * @returns {string|null}
 */
function findFirstBalancedJsonObject(text) {
    let start = text.indexOf('{');
    while (start !== -1) {
        let depth = 0;
        let inString = false;
        let escaped = false;

        for (let i = start; i < text.length; i++) {
            const ch = text[i];
            if (inString) {
                if (escaped) {
                    escaped = false;
                } else if (ch === '\\') {
                    escaped = true;
                } else if (ch === '"') {
                    inString = false;
                }
                continue;
            }
            if (ch === '"') {
                inString = true;
            } else if (ch === '{') {
                depth++;
            } else if (ch === '}') {
                depth--;
                if (depth === 0) {
                    return text.slice(start, i + 1);
                }
            }
        }
        start = text.indexOf('{', start + 1);
    }
    return null;
}

/**
 * Normalize an OpenAI-compatible base URL into a `/chat/completions` endpoint.
 * @param {string} rawUrl
 * @returns {string}
 */
export function normalizeChatCompletionsUrl(rawUrl) {
    const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
    if (!trimmed) return '';
    if (/\/chat\/completions$/i.test(trimmed)) return trimmed;
    if (/\/v1$/i.test(trimmed)) return `${trimmed}/chat/completions`;
    return `${trimmed}/v1/chat/completions`;
}

/**
 * Combine an optional external AbortSignal with a timeout AbortController.
 * @param {number} timeoutMs
 * @param {AbortSignal|null} externalSignal
 * @returns {{ signal: AbortSignal, cleanup: () => void }}
 */
function createTimeoutSignal(timeoutMs, externalSignal = null) {
    const controller = new AbortController();
    const timer = setTimeout(() => {
        controller.abort(new Error(`查询规划请求超时（>${timeoutMs}ms）`));
    }, Math.max(3000, Number(timeoutMs) || 20000));

    const onExternalAbort = () => {
        controller.abort(externalSignal?.reason || new Error('已取消'));
    };

    if (externalSignal) {
        if (externalSignal.aborted) {
            onExternalAbort();
        } else {
            externalSignal.addEventListener('abort', onExternalAbort, { once: true });
        }
    }

    const cleanup = () => {
        clearTimeout(timer);
        if (externalSignal) {
            externalSignal.removeEventListener('abort', onExternalAbort);
        }
    };

    return { signal: controller.signal, cleanup };
}

/**
 * Lazily import ST's `createGenerationParameters` helper from `openai.js`.
 */
async function getCreateGenerationParameters() {
    if (triedImportOpenAI) return cachedCreateGenParams;
    triedImportOpenAI = true;
    try {
        const mod = await import('../../../../openai.js');
        if (typeof mod?.createGenerationParameters === 'function') {
            cachedCreateGenParams = mod.createGenerationParameters;
        }
    } catch (err) {
        console.warn('[不懂就查] 无法导入 openai.js createGenerationParameters，将使用回退构造方式:', err);
    }
    return cachedCreateGenParams;
}

/**
 * Call the planner LLM using the configured API mode without touching ST chat state.
 * @param {object} options
 * @param {string} options.systemPrompt
 * @param {string} options.userPrompt
 * @param {object} options.settings
 * @param {AbortSignal|null} [options.signal]
 * @returns {Promise<{ text: string, source: string }>}
 */
export async function callPlannerLLM({ systemPrompt, userPrompt, settings, signal = null }) {
    const timeoutMs = Number(settings?.plannerTimeoutMs) || 20000;
    const { signal: combinedSignal, cleanup } = createTimeoutSignal(timeoutMs, signal);

    const messages = [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
    ];

    try {
        const apiMode = settings?.apiMode || API_MODES.CURRENT_ST;

        // 1. Connection Manager Profile
        if (apiMode === API_MODES.CONNECTION_PROFILE) {
            const context = globalThis.SillyTavern?.getContext?.();
            if (!context?.ConnectionManagerRequestService) {
                throw new Error('当前酒馆环境不支持 ConnectionManagerRequestService');
            }
            if (!settings.connectionProfileId) {
                throw new Error('尚未选择连接配置档 (Connection Profile)');
            }
            const resp = await context.ConnectionManagerRequestService.sendRequest(
                settings.connectionProfileId,
                messages,
                500,
                { stream: false, includePreset: false, signal: combinedSignal },
                { temperature: 0.1 },
            );
            const text = typeof resp === 'string' ? resp : (resp?.content || '');
            if (!text) throw new Error('连接配置档返回内容为空');
            return { text, source: 'connection_profile' };
        }

        // 2. Custom OpenAI-compatible Endpoint
        if (apiMode === API_MODES.CUSTOM_OPENAI) {
            const url = normalizeChatCompletionsUrl(settings.customApiUrl);
            if (!url) throw new Error('请先填写自定义 API 地址');
            if (!settings.customApiModel) throw new Error('请先填写自定义 API 模型名称');

            const headers = { 'Content-Type': 'application/json' };
            if (settings.customApiKey && settings.customApiKey.trim()) {
                headers['Authorization'] = `Bearer ${settings.customApiKey.trim()}`;
            }

            const resp = await fetch(url, {
                method: 'POST',
                headers,
                body: JSON.stringify({
                    model: settings.customApiModel.trim(),
                    messages,
                    temperature: 0.1,
                    max_tokens: 500,
                    stream: false,
                }),
                signal: combinedSignal,
            });

            if (!resp.ok) {
                const errText = await resp.text().catch(() => '');
                throw new Error(`自定义 API 请求失败 (${resp.status}): ${errText.slice(0, 180)}`);
            }
            const json = await resp.json();
            const text = json?.choices?.[0]?.message?.content || '';
            if (!text) throw new Error('自定义 API 返回内容为空');
            return { text, source: 'custom_openai' };
        }

        // 3. Default: Follow current SillyTavern API silently (no chat mutation, no tool recursion)
        const context = globalThis.SillyTavern?.getContext?.();
        if (!context) {
            throw new Error('无法获取 SillyTavern 上下文');
        }

        if (context.mainApi === 'openai' && context.ChatCompletionService) {
            const oaiSettings = context.chatCompletionSettings;
            const defaultModel = typeof context.getChatCompletionModel === 'function'
                ? context.getChatCompletionModel(oaiSettings)
                : '';
            const overrideModel = String(settings?._modelOverride || '').trim();
            const model = overrideModel || defaultModel;

            let payload = null;
            const createGenParams = await getCreateGenerationParameters();
            if (createGenParams && oaiSettings) {
                const tempSettings = structuredClone(oaiSettings);
                if (overrideModel) {
                    applyModelOverrideToClone(tempSettings, oaiSettings?.chat_completion_source, overrideModel);
                }
                tempSettings.function_calling = false;
                tempSettings.stream_openai = false;
                tempSettings.openai_max_tokens = 500;
                tempSettings.temp_openai = 0.1;
                tempSettings.n = 1;
                const built = await createGenParams(tempSettings, model, 'quiet', messages, { jsonSchema: null });
                payload = built?.generate_data ? { ...built.generate_data } : null;
            }

            if (!payload) {
                payload = context.ChatCompletionService.createRequestData({
                    stream: false,
                    messages,
                    model,
                    chat_completion_source: oaiSettings?.chat_completion_source,
                    max_tokens: 500,
                    temperature: 0.1,
                    custom_url: oaiSettings?.custom_url,
                    reverse_proxy: oaiSettings?.reverse_proxy,
                    proxy_password: oaiSettings?.proxy_password,
                    custom_prompt_post_processing: oaiSettings?.custom_prompt_post_processing,
                });
            }

            // Guarantee non-streaming quiet JSON decision call with zero tools
            if (model) payload.model = model;
            payload.stream = false;
            payload.max_tokens = Math.min(Number(payload.max_tokens) || 500, 500);
            payload.temperature = 0.1;
            payload.n = 1;
            delete payload.tools;
            delete payload.tool_choice;
            delete payload.json_schema;

            const result = await context.ChatCompletionService.sendRequest(payload, true, combinedSignal);
            const text = typeof result === 'string' ? result : (result?.content || '');
            if (!text) throw new Error('酒馆当前 API 返回内容为空');
            return { text, source: overrideModel ? 'current_st_override' : 'current_st' };
        }

        // Fallback for non-Chat-Completion APIs (TextGen / Novel / Kobold)
        if (typeof context.generateRaw === 'function') {
            const text = await context.generateRaw({
                prompt: userPrompt,
                systemPrompt,
                responseLength: 400,
                trimNames: false,
            });
            return { text: String(text || ''), source: 'current_st_raw' };
        }

        throw new Error('当前酒馆 API 类型暂不支持静默查询规划');
    } finally {
        cleanup();
    }
}

/**
 * Send a direct, conflict-free silent chat completion request using ST's current API
 * (or fallback to generateRaw / TavernHelper.generateRaw) without triggering Generate(),
 * GENERATION_STARTED, generate_interceptor, ST-GM-Director, ST-BaiBai-Book, or st-range-voice.
 * Used primarily by the mini-phone bridge for short SMS replies & rewrites.
 *
 * @param {object} options
 * @param {Array<{ role: string, content: string }>} options.messages
 * @param {number} [options.maxTokens=320]
 * @param {number} [options.temperature=0.72]
 * @param {object} [options.settings]
 * @param {AbortSignal|null} [options.signal]
 * @returns {Promise<{ text: string, source: string }>}
 */
export async function callChatCompletionDirect({
    messages,
    maxTokens = 320,
    temperature = 0.72,
    settings = null,
    modelOverride = '',
    signal = null,
}) {
    const timeoutMs = Math.max(15000, Number(settings?.plannerTimeoutMs) || 25000);
    const { signal: combinedSignal, cleanup } = createTimeoutSignal(timeoutMs, signal);

    try {
        const context = globalThis.SillyTavern?.getContext?.();
        if (!context) {
            throw new Error('无法获取 SillyTavern 上下文');
        }

        if (context.mainApi === 'openai' && context.ChatCompletionService) {
            const oaiSettings = context.chatCompletionSettings;
            const defaultModel = typeof context.getChatCompletionModel === 'function'
                ? context.getChatCompletionModel(oaiSettings)
                : '';
            const cleanOverride = String(modelOverride || '').trim();
            const effectiveModel = cleanOverride || defaultModel;

            let payload = null;
            const createGenParams = await getCreateGenerationParameters();
            if (createGenParams && oaiSettings) {
                const tempSettings = structuredClone(oaiSettings);
                if (cleanOverride) {
                    applyModelOverrideToClone(tempSettings, oaiSettings?.chat_completion_source, cleanOverride);
                }
                tempSettings.function_calling = false;
                tempSettings.stream_openai = false;
                tempSettings.openai_max_tokens = Math.max(180, Number(maxTokens) || 320);
                tempSettings.temp_openai = temperature;
                tempSettings.n = 1;
                const built = await createGenParams(tempSettings, effectiveModel, 'quiet', messages, { jsonSchema: null });
                payload = built?.generate_data ? { ...built.generate_data } : null;
            }

            if (!payload) {
                payload = context.ChatCompletionService.createRequestData({
                    stream: false,
                    messages,
                    model: effectiveModel,
                    chat_completion_source: oaiSettings?.chat_completion_source,
                    max_tokens: Math.max(180, Number(maxTokens) || 320),
                    temperature,
                    custom_url: oaiSettings?.custom_url,
                    reverse_proxy: oaiSettings?.reverse_proxy,
                    proxy_password: oaiSettings?.proxy_password,
                    custom_prompt_post_processing: oaiSettings?.custom_prompt_post_processing,
                });
            }

            if (effectiveModel) payload.model = effectiveModel;
            payload.stream = false;
            payload.max_tokens = Math.max(180, Number(maxTokens) || 320);
            payload.temperature = temperature;
            payload.n = 1;
            delete payload.tools;
            delete payload.tool_choice;
            delete payload.json_schema;

            const result = await context.ChatCompletionService.sendRequest(payload, true, combinedSignal);
            const text = typeof result === 'string' ? result : (result?.content || '');
            if (!text) throw new Error('模型返回内容为空');
            return {
                text,
                source: cleanOverride ? 'current_st_direct_override' : 'current_st_direct',
                model: effectiveModel,
            };
        }

        const systemMsg = messages.find(m => m.role === 'system')?.content || '';
        const userMsg = messages.filter(m => m.role !== 'system').map(m => m.content).join('\n\n');

        if (typeof context.generateRaw === 'function') {
            const text = await context.generateRaw({
                prompt: userMsg,
                systemPrompt: systemMsg,
                responseLength: Math.max(160, Number(maxTokens) || 320),
                trimNames: false,
            });
            return { text: String(text || ''), source: 'current_st_raw' };
        }

        if (typeof globalThis.TavernHelper?.generateRaw === 'function') {
            const text = await globalThis.TavernHelper.generateRaw({
                should_silence: true,
                should_stream: false,
                ordered_prompts: messages,
            });
            return { text: String(text || ''), source: 'tavern_helper_raw' };
        }

        throw new Error('当前酒馆 API 类型暂不支持后台短消息生成');
    } finally {
        cleanup();
    }
}
