/**
 * Shared constants and default settings for 不懂就查 (st-budongjiucha).
 * Pure module — zero DOM dependencies.
 */

export const EXT_ID = 'st_budongjiucha';
export const EXT_DISPLAY_NAME = '不懂就查';
export const EXT_VERSION = '1.4.1';

export const DB_NAME = 'bdjc_novel_library_v1';
export const DB_VERSION = 1;
export const STORE_BOOKS = 'books';
export const STORE_LOGS = 'logs';
export const MAX_LOGS = 50;

export const EXTENSION_PROMPT_KEY = 'bdjc_novel_lookup_context';
export const STICKY_NOTE_PROMPT_KEY = 'bdjc_sticky_note_context';

export const PHONE_HOST_ID = 'ah-phone-host';
export const PHONE_STORE_PREFIX = 'ah_heeyeon_phone_data_v3::';
export const KOYORI_PHONE_STORE_PREFIX = 'tk_koyori_phone_data_v1::';
export const PHONE_HOST_SELECTORS = Object.freeze({
    heeyeon: '#ah-phone-host, [id^="ah-phone-"][id$="-host"]',
    koyori: '#tk-phone-host, [id^="tk-phone-"][id$="-host"]',
});
export const PHONE_VERSIONS_KEY = 'bdjc_phone_versions_v1';
export const PHONE_SENT_LOG_KEY = 'bdjc_phone_sent_v1';
export const HEEYEON_PHONE_MODEL_KEY = 'ah_heeyeon_phone_model_v1';
export const KOYORI_PHONE_MODEL_KEY = 'tk_koyori_phone_model_v1';

export const PROMPT_TYPES = {
    NONE: -1,
    IN_PROMPT: 0,
    IN_CHAT: 1,
    BEFORE_PROMPT: 2,
};

export const PROMPT_ROLES = {
    SYSTEM: 0,
    USER: 1,
    ASSISTANT: 2,
};

export const LOOKUP_MODES = {
    AUTO: 'auto',
    MANUAL: 'manual',
    ALWAYS: 'always',
    NATIVE_TOOL: 'native_tool',
};

export const API_MODES = {
    CURRENT_ST: 'current_st',
    CONNECTION_PROFILE: 'connection_profile',
    CUSTOM_OPENAI: 'custom_openai',
};

export const REWRITE_ACTIONS = {
    SWIPE: 'swipe',
    REGENERATE: 'regenerate',
};

export const NOTE_SCOPES = {
    ONCE: 'once',
    PERSISTENT: 'persistent',
};

export const NATIVE_TOOL_NAMES = {
    SEARCH: 'bdjc_search_novel',
    READ_CHAPTER: 'bdjc_read_chapter',
    LIST_CHAPTERS: 'bdjc_list_chapters',
};

export const PENDING_REWRITE_TTL_MS = 20000;

export const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    lookupMode: LOOKUP_MODES.AUTO,
    rewriteAction: REWRITE_ACTIONS.SWIPE,
    apiMode: API_MODES.CURRENT_ST,
    connectionProfileId: '',
    customApiUrl: '',
    customApiKey: '',
    customApiModel: '',
    plannerTimeoutMs: 20000,
    recentMessagesCount: 6,
    topK: 4,
    snippetRadius: 480,
    maxInjectChars: 3600,
    injectDepth: 1,
    injectRole: PROMPT_ROLES.SYSTEM,
    showToasts: true,
    showLastLookupBadge: true,
    stickyNoteEnabled: false,
    stickyNoteText: '',
    stickyNoteScope: NOTE_SCOPES.ONCE,
    phoneBridgeEnabled: true,
    phoneAutoLookup: false,
    globalBookIds: [],
    charBookMap: {},
    bindingScope: 'auto',
});

export const LOOKUP_MODE_LABELS = Object.freeze({
    [LOOKUP_MODES.AUTO]: 'AI 自主判断',
    [LOOKUP_MODES.MANUAL]: '仅手动切换',
    [LOOKUP_MODES.ALWAYS]: '每轮必查',
    [LOOKUP_MODES.NATIVE_TOOL]: '原生 Tool Calling',
});

export const API_MODE_LABELS = Object.freeze({
    [API_MODES.CURRENT_ST]: '跟随酒馆当前 API',
    [API_MODES.CONNECTION_PROFILE]: '使用连接配置档 (Connection Profile)',
    [API_MODES.CUSTOM_OPENAI]: '自定义 OpenAI 兼容接口',
});

/**
 * Reset all plugin settings to DEFAULT_SETTINGS while strictly preserving
 * imported novel book selections (`globalBookIds`) and character bindings (`charBookMap`).
 * Mutates `targetSettings` in place and returns it.
 * @param {object} targetSettings
 * @returns {object}
 */
export function resetSettingsPreserveLibrary(targetSettings) {
    const src = targetSettings && typeof targetSettings === 'object' ? targetSettings : {};
    const preservedGlobalIds = Array.isArray(src.globalBookIds)
        ? Array.from(new Set(src.globalBookIds.filter(Boolean)))
        : [];
    const preservedCharMap = {};
    if (src.charBookMap && typeof src.charBookMap === 'object' && !Array.isArray(src.charBookMap)) {
        for (const [key, val] of Object.entries(src.charBookMap)) {
            if (Array.isArray(val)) {
                const cleaned = Array.from(new Set(val.filter(Boolean)));
                if (cleaned.length > 0) {
                    preservedCharMap[key] = cleaned;
                }
            }
        }
    }

    // Remove any stale unknown keys
    for (const key of Object.keys(src)) {
        if (key !== 'globalBookIds' && key !== 'charBookMap') {
            delete src[key];
        }
    }

    // Apply fresh copies of defaults
    for (const [key, defVal] of Object.entries(DEFAULT_SETTINGS)) {
        if (key === 'globalBookIds' || key === 'charBookMap') continue;
        src[key] = Array.isArray(defVal)
            ? [...defVal]
            : (defVal && typeof defVal === 'object' ? { ...defVal } : defVal);
    }

    src.globalBookIds = preservedGlobalIds;
    src.charBookMap = preservedCharMap;
    return src;
}
