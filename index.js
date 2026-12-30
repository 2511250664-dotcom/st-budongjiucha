/**
 * 不懂就查 (st-budongjiucha) — SillyTavern Extension Entry Point.
 *
 * Features:
 * 1. Import novel TXT files (auto-detects UTF-8 / UTF-8 BOM / GBK / GB18030, stored in IndexedDB)
 * 2. AI decides on-demand whether to look up the novel (or one-click toggle: 本次先查再写)
 * 3. Per-message one-click button: 先查原文再重新生成本轮回答 (Swipe or Regenerate)
 * 4. Optional native Function Calling mode for compatible models/providers
 * 5. Zero SillyTavern core modifications & strict bdjc- namespace isolation
 */

import {
    DEFAULT_SETTINGS,
    EXT_DISPLAY_NAME,
    EXT_ID,
    EXT_VERSION,
    EXTENSION_PROMPT_KEY,
    LOOKUP_MODES,
    NOTE_SCOPES,
    PENDING_REWRITE_TTL_MS,
    PROMPT_TYPES,
    REWRITE_ACTIONS,
    STICKY_NOTE_PROMPT_KEY,
    resetSettingsPreserveLibrary,
} from './src/constants.js';
import { NovelSearchIndex } from './src/search-engine.js';
import { addLookupLog, getBooksByIds, listBooksMeta } from './src/storage.js';
import {
    formatStickyNotePrompt,
    registerNativeToolsOnce,
    resolveActiveBookIds,
    runSmartLookup,
} from './src/lookup-engine.js';
import { createPhoneBridge } from './src/phone-bridge.js';
import { createUIController } from './src/ui.js';

(() => {
    'use strict';

    if (window.__BDJC_LOADED__) {
        return;
    }
    window.__BDJC_LOADED__ = true;

    const searchIndex = new NovelSearchIndex();

    let forceOnce = false;
    let isInterceptorRunning = false;
    /** @type {AbortController|null} */
    let activePlannerAbort = null;
    /** @type {{ mesId: number, chatId: string, previousReply: string, userPrompt: string, customHint: string, createdAt: number }|null} */
    let pendingRewriteContext = null;
    let lastStatusText = '就绪。';
    let ui = null;
    let phoneBridge = null;
    let chatObserver = null;
    let settleTimers = [];

    function getContext() {
        return globalThis.SillyTavern?.getContext?.() || null;
    }

    function getSettings() {
        const ctx = getContext();
        if (!ctx) return { ...DEFAULT_SETTINGS };
        if (!ctx.extensionSettings) ctx.extensionSettings = {};
        if (!ctx.extensionSettings[EXT_ID] || typeof ctx.extensionSettings[EXT_ID] !== 'object') {
            ctx.extensionSettings[EXT_ID] = {};
        }
        const target = ctx.extensionSettings[EXT_ID];
        for (const [key, defVal] of Object.entries(DEFAULT_SETTINGS)) {
            if (target[key] === undefined) {
                target[key] = Array.isArray(defVal)
                    ? [...defVal]
                    : (defVal && typeof defVal === 'object' ? { ...defVal } : defVal);
            }
        }
        if (!Array.isArray(target.globalBookIds)) target.globalBookIds = [];
        if (!target.charBookMap || typeof target.charBookMap !== 'object') target.charBookMap = {};
        return target;
    }

    function saveSettings() {
        const ctx = getContext();
        if (typeof ctx?.saveSettingsDebounced === 'function') {
            ctx.saveSettingsDebounced();
        }
    }

    function getCurrentChatIdSafe() {
        const ctx = getContext();
        try {
            if (typeof ctx?.getCurrentChatId === 'function') {
                return String(ctx.getCurrentChatId() || '');
            }
            return String(ctx?.chatId || '');
        } catch {
            return '';
        }
    }

    function isGeneratingOrBusy() {
        if (isInterceptorRunning) return true;
        const ctx = getContext();
        const sp = ctx?.streamingProcessor;
        if (sp && !sp.isFinished && !sp.isStopped) return true;
        const stopBtn = document.getElementById('mes_stop');
        if (stopBtn && window.getComputedStyle(stopBtn).display !== 'none' && stopBtn.offsetParent !== null) {
            return true;
        }
        return false;
    }

    function scheduleButtonSettleRefresh() {
        for (const t of settleTimers) {
            clearTimeout(t);
        }
        settleTimers = [];
        ui?.refreshMessageRegenButtons?.();
        settleTimers.push(setTimeout(() => ui?.refreshMessageRegenButtons?.(), 160));
        settleTimers.push(setTimeout(() => {
            settleTimers = [];
            ui?.refreshMessageRegenButtons?.();
        }, 600));
    }

    function setLastStatus(text) {
        lastStatusText = text;
        ui?.updateDrawerStatus?.();
    }

    function clearInjectedNovelPrompt() {
        const ctx = getContext();
        if (!ctx || typeof ctx.setExtensionPrompt !== 'function') return;
        const s = getSettings();
        const depth = Number(s.injectDepth) ?? 1;
        const role = Number(s.injectRole) || 0;
        try {
            ctx.setExtensionPrompt(EXTENSION_PROMPT_KEY, '', PROMPT_TYPES.IN_CHAT, depth, false, role);
            ctx.setExtensionPrompt(STICKY_NOTE_PROMPT_KEY, '', PROMPT_TYPES.IN_CHAT, depth, false, role);
        } catch (err) {
            console.warn('[不懂就查] 清理注入上下文失败:', err);
        }
    }

    function consumeActiveStickyNote() {
        const s = getSettings();
        if (!s?.stickyNoteEnabled) return '';
        const text = String(s.stickyNoteText || '').trim();
        if (!text) return '';
        if (s.stickyNoteScope === NOTE_SCOPES.ONCE) {
            s.stickyNoteText = '';
            s.stickyNoteEnabled = false;
            saveSettings();
            ui?.updateNoteToggleState?.();
        }
        return text;
    }

    async function handleResetSettings() {
        const s = getSettings();
        resetSettingsPreserveLibrary(s);
        forceOnce = false;
        pendingRewriteContext = null;
        abortInFlightPlanner();
        clearInjectedNovelPrompt();
        saveSettings();
        syncNativeTools();
        phoneBridge?.refresh?.();
        setLastStatus('已恢复初始设置（已保留小说 TXT 与角色卡绑定）。');
    }

    async function loadActiveBooksFull() {
        const ctx = getContext();
        const s = getSettings();
        const meta = await listBooksMeta();
        const info = resolveActiveBookIds(s, ctx, meta);
        if (info.bookIds.length === 0) return [];
        return await getBooksByIds(info.bookIds);
    }

    function abortInFlightPlanner() {
        if (activePlannerAbort) {
            try {
                activePlannerAbort.abort(new Error('生成已停止或会话已切换'));
            } catch {
                // ignore
            }
            activePlannerAbort = null;
        }
    }

    // ─── Rewrite Trigger Handler ─────────────────────────────────────────────

    async function handleTriggerRewrite({ mesId, askHint = false }) {
        const ctx = getContext();
        const s = getSettings();
        if (!ctx) return;

        if (!s.enabled) {
            toastr?.warning?.('「不懂就查」当前已停用，请先在设置中启用。', EXT_DISPLAY_NAME);
            return;
        }

        if (isGeneratingOrBusy()) {
            toastr?.warning?.('当前正在生成或检索中，请稍候再点。', EXT_DISPLAY_NAME);
            return;
        }

        const chat = Array.isArray(ctx.chat) ? ctx.chat : [];
        const targetIdx = Number.isFinite(mesId) && mesId >= 0 && mesId < chat.length ? mesId : chat.length - 1;
        const targetMsg = chat[targetIdx];
        if (!targetMsg || targetMsg.is_user || targetMsg.is_system) {
            toastr?.warning?.('仅支持对最新的 AI 回答使用「先查原文再重写」。', EXT_DISPLAY_NAME);
            return;
        }

        const meta = await listBooksMeta();
        const activeInfo = resolveActiveBookIds(s, ctx, meta);
        if (activeInfo.bookIds.length === 0) {
            toastr?.info?.('尚未绑定小说 TXT，请先导入并勾选后再使用「先查原文再重写」。', EXT_DISPLAY_NAME);
            ui?.openModal?.('library');
            return;
        }

        let customHint = '';
        const activeNotePreview = (s.stickyNoteEnabled && String(s.stickyNoteText || '').trim())
            ? String(s.stickyNoteText).trim()
            : '';
        if (askHint) {
            try {
                if (ctx.Popup?.show?.input) {
                    const inputVal = await ctx.Popup.show.input(
                        '不懂就查 · 指定检索重点（可选）',
                        '想重点核查原文里的哪些情节、人物关系、台词或设定？（留空则由 AI 自动分析上一版哪里需要查原文）',
                        activeNotePreview,
                    );
                    if (inputVal === null) {
                        // User cancelled
                        return;
                    }
                    customHint = String(inputVal || '').trim();
                } else {
                    const promptVal = window.prompt('想重点核查原文里的哪些内容？（可留空自动分析，点击取消放弃重写）', activeNotePreview);
                    if (promptVal === null) return;
                    customHint = String(promptVal || '').trim();
                }
            } catch {
                return;
            }
        } else if (activeNotePreview) {
            customHint = activeNotePreview;
        }

        // Capture preceding user message for sharper rewrite lookup
        let userPrompt = '';
        for (let i = targetIdx - 1; i >= 0; i--) {
            if (chat[i]?.is_user && chat[i]?.mes) {
                userPrompt = String(chat[i].mes);
                break;
            }
        }

        pendingRewriteContext = {
            mesId: targetIdx,
            chatId: getCurrentChatIdSafe(),
            previousReply: String(targetMsg.mes || ''),
            userPrompt,
            customHint,
            createdAt: Date.now(),
        };

        try {
            if (s.rewriteAction === REWRITE_ACTIONS.REGENERATE) {
                const regenBtn = document.getElementById('option_regenerate');
                if (regenBtn) {
                    regenBtn.click();
                } else if (typeof ctx.generate === 'function') {
                    await ctx.generate('regenerate');
                } else {
                    throw new Error('未找到酒馆重新生成入口');
                }
            } else {
                // Default: create a new swipe branch so the user keeps the previous answer for comparison
                if (typeof ctx.swipe?.to === 'function') {
                    const nextSwipeId = Array.isArray(targetMsg.swipes) ? targetMsg.swipes.length : 1;
                    await ctx.swipe.to(null, 'right', {
                        message: targetMsg,
                        forceMesId: targetIdx,
                        forceSwipeId: nextSwipeId,
                    });
                } else if (typeof ctx.swipe?.right === 'function') {
                    await ctx.swipe.right(null, { message: targetMsg });
                } else {
                    throw new Error('当前酒馆版本不支持 Swipe API');
                }
            }
        } catch (err) {
            pendingRewriteContext = null;
            console.error('[不懂就查] 触发重写失败:', err);
            toastr?.error?.(`触发「先查原文再重写」失败：${err?.message || err}`, EXT_DISPLAY_NAME);
        }
    }

    // ─── Official Generate Interceptor ───────────────────────────────────────

    globalThis.bdjc_generateInterceptor = async function (coreChat, _contextSize, _abort, type) {
        // Always wipe previous turn's injected novel context first!
        clearInjectedNovelPrompt();

        const ctx = getContext();
        const s = getSettings();
        if (!ctx || !s.enabled) return;
        if (isInterceptorRunning) return;
        if (['quiet', 'impersonate', 'continue'].includes(type)) return;

        // Validate & consume pendingRewriteContext
        let rewriteContext = null;
        if (pendingRewriteContext) {
            const age = Date.now() - pendingRewriteContext.createdAt;
            const sameChat = !pendingRewriteContext.chatId || pendingRewriteContext.chatId === getCurrentChatIdSafe();
            const isRewriteType = type === 'swipe' || type === 'regenerate';
            if (age <= PENDING_REWRITE_TTL_MS && sameChat && isRewriteType) {
                rewriteContext = pendingRewriteContext;
            }
            pendingRewriteContext = null;
        }

        // Consume one-shot forceOnce toggle immediately so UI never gets stuck
        const usedForceOnce = forceOnce;
        if (forceOnce) {
            forceOnce = false;
            ui?.updateSendToggleState?.();
        }

        // Capture & consume active sticky note (once-scope auto-clears right away)
        const activeNoteText = consumeActiveStickyNote();

        // Determine whether this generation needs pre-generation smart lookup
        let shouldRun = false;
        let forceLookup = false;
        let triggerType = 'auto';

        if (rewriteContext) {
            shouldRun = true;
            forceLookup = true;
            triggerType = 'rewrite';
        } else if (usedForceOnce) {
            shouldRun = true;
            forceLookup = true;
            triggerType = 'force_once';
        } else if (s.lookupMode === LOOKUP_MODES.ALWAYS) {
            shouldRun = true;
            forceLookup = true;
            triggerType = 'always';
        } else if (s.lookupMode === LOOKUP_MODES.AUTO) {
            shouldRun = true;
            forceLookup = false;
            triggerType = 'auto';
        } else {
            // MANUAL (without forceOnce) or NATIVE_TOOL (normal turns handled by native tool calling)
            shouldRun = false;
        }

        // Even when novel lookup doesn't run, ensure standalone sticky note is delivered cleanly
        const injectStandaloneNote = () => {
            if (!activeNoteText) return;
            const notePrompt = formatStickyNotePrompt(activeNoteText);
            if (notePrompt) {
                ctx.setExtensionPrompt(
                    STICKY_NOTE_PROMPT_KEY,
                    notePrompt,
                    PROMPT_TYPES.IN_CHAT,
                    Number(s.injectDepth) ?? 1,
                    false,
                    Number(s.injectRole) || 0,
                );
            }
        };

        if (!shouldRun) {
            injectStandaloneNote();
            return;
        }

        isInterceptorRunning = true;
        ui?.refreshMessageRegenButtons?.();

        let loadingToast = null;
        const controller = new AbortController();
        activePlannerAbort = controller;

        try {
            const activeBooks = await loadActiveBooksFull();
            if (activeBooks.length === 0) {
                injectStandaloneNote();
                if (forceLookup && s.showToasts) {
                    toastr?.info?.('尚未绑定小说 TXT，本次跳过查原文。', EXT_DISPLAY_NAME);
                }
                return;
            }

            if (s.showToasts && globalThis.toastr?.info) {
                const msg = rewriteContext
                    ? '正在分析上一版并核查小说原文…'
                    : (forceLookup ? '正在检索小说原文…' : 'AI 正在判断是否需要查阅原著…');
                loadingToast = toastr.info(msg, EXT_DISPLAY_NAME, { timeOut: 0, extendedTimeOut: 0 });
            }

            const result = await runSmartLookup({
                coreChat,
                settings: s,
                activeBooks,
                searchIndex,
                forceLookup,
                rewriteContext,
                stickyNoteText: activeNoteText,
                signal: controller.signal,
            });

            if (result.injectedText) {
                ctx.setExtensionPrompt(
                    EXTENSION_PROMPT_KEY,
                    result.injectedText,
                    PROMPT_TYPES.IN_CHAT,
                    Number(s.injectDepth) ?? 1,
                    false,
                    Number(s.injectRole) || 0,
                );
            } else {
                injectStandaloneNote();
            }

            const chaptersSummary = Array.from(new Set(result.results.map(r => r.chapterTitle))).slice(0, 3).join('、');
            if (result.needLookup && result.results.length > 0) {
                const summary = `已查原文 ${result.results.length} 段（${chaptersSummary}${result.results.length > 3 ? '等' : ''}，${result.injectedChars}字）`;
                setLastStatus(summary);
                if (s.showToasts) {
                    toastr?.success?.(summary, EXT_DISPLAY_NAME, { timeOut: 3200 });
                }
            } else if (result.needLookup && result.results.length === 0) {
                const summary = `已检索（${result.queries.join('、') || '无关键词'}），未命中匹配原文`;
                setLastStatus(summary);
                if (s.showToasts) {
                    toastr?.info?.(summary, EXT_DISPLAY_NAME, { timeOut: 3000 });
                }
            } else {
                const summary = `本轮跳过查询：${result.reason}`;
                setLastStatus(summary);
                if (s.showToasts && !result.error) {
                    toastr?.info?.('AI 判断本轮无需查原著，直接回答。', EXT_DISPLAY_NAME, { timeOut: 1800 });
                }
            }

            await addLookupLog({
                chatId: getCurrentChatIdSafe(),
                triggerType,
                mode: s.lookupMode,
                needLookup: result.needLookup,
                reason: result.reason,
                queries: result.queries,
                chapterHints: result.chapterHints,
                hitCount: result.results.length,
                injectedChars: result.injectedChars,
                snippetsPreview: result.results.map(r => ({
                    bookTitle: r.bookTitle,
                    chapterTitle: r.chapterTitle,
                    score: r.score,
                    excerpt: r.excerpt,
                })),
                plannerSource: result.plannerSource,
                usedFallback: result.usedFallback,
                durationMs: result.durationMs,
                error: result.error,
            });
        } catch (err) {
            console.error('[不懂就查] 拦截器执行异常（已放行正常生成）:', err);
            setLastStatus(`检索异常已放行：${err?.message || err}`);
        } finally {
            if (loadingToast && globalThis.toastr?.clear) {
                toastr.clear(loadingToast);
            }
            if (activePlannerAbort === controller) {
                activePlannerAbort = null;
            }
            isInterceptorRunning = false;
            ui?.refreshMessageRegenButtons?.();
        }
    };

    // ─── Native Tool Calling Integration ─────────────────────────────────────

    function syncNativeTools() {
        registerNativeToolsOnce({
            getSettings,
            getActiveBooks: loadActiveBooksFull,
            searchIndex,
            onToolLog: (entry) => {
                addLookupLog({
                    chatId: getCurrentChatIdSafe(),
                    ...entry,
                });
                setLastStatus(`原生工具已检索 ${entry.hitCount || 0} 段原文`);
            },
        });
    }

    // ─── Slash Commands ──────────────────────────────────────────────────────

    function registerSlashCommands() {
        const ctx = getContext();
        if (!ctx?.SlashCommandParser?.addCommandObject || !ctx?.SlashCommand) return;
        try {
            ctx.SlashCommandParser.addCommandObject(ctx.SlashCommand.fromProps({
                name: 'bdjc-toggle',
                aliases: ['查书切换'],
                helpString: '切换「不懂就查」的【本次先查原文再写】状态。',
                callback: async () => {
                    forceOnce = !forceOnce;
                    ui?.updateSendToggleState?.();
                    const msg = forceOnce ? '不懂就查：已开启本次先查再写' : '不懂就查：已取消本次先查再写';
                    toastr?.info?.(msg, EXT_DISPLAY_NAME);
                    return msg;
                },
            }));

            ctx.SlashCommandParser.addCommandObject(ctx.SlashCommand.fromProps({
                name: 'bdjc-open',
                aliases: ['不懂就查'],
                helpString: '打开「不懂就查」小说书库与设置面板。',
                callback: async () => {
                    await ui?.openModal?.('library');
                    return '';
                },
            }));
        } catch (err) {
            console.warn('[不懂就查] 注册斜杠命令失败（不影响核心功能）:', err);
        }
    }

    // ─── Event Listeners & Chat Observer ─────────────────────────────────────

    function bindEventListeners() {
        const ctx = getContext();
        const es = ctx?.eventSource;
        const et = ctx?.eventTypes;
        if (!es || !et) return;

        es.on(et.GENERATION_ENDED, () => {
            clearInjectedNovelPrompt();
            scheduleButtonSettleRefresh();
        });

        es.on(et.GENERATION_STOPPED, () => {
            abortInFlightPlanner();
            clearInjectedNovelPrompt();
            scheduleButtonSettleRefresh();
        });

        if (et.GENERATION_STARTED) {
            es.on(et.GENERATION_STARTED, () => {
                scheduleButtonSettleRefresh();
            });
        }

        es.on(et.CHAT_CHANGED, async () => {
            abortInFlightPlanner();
            clearInjectedNovelPrompt();
            pendingRewriteContext = null;
            forceOnce = false;
            await ui?.refreshBooksMetaCache?.();
            ui?.updateSendToggleState?.();
            ui?.updateNoteToggleState?.();
            ui?.updateDrawerStatus?.();
            scheduleButtonSettleRefresh();
            phoneBridge?.onChatChanged?.();
        });

        if (et.CHARACTER_MESSAGE_RENDERED) {
            es.on(et.CHARACTER_MESSAGE_RENDERED, () => scheduleButtonSettleRefresh());
        }

        const refreshEvents = [
            et.USER_MESSAGE_RENDERED,
            et.MESSAGE_SWIPED,
            et.MESSAGE_DELETED,
            et.MESSAGE_UPDATED,
            et.MORE_MESSAGES_LOADED,
        ].filter(Boolean);

        for (const ev of refreshEvents) {
            es.on(ev, () => ui?.refreshMessageRegenButtons?.());
        }

        // Re-ensure menu item when user clicks extensions menu button (compatible with other extensions)
        if (window.jQuery) {
            window.jQuery(document)
                .off('click.bdjcMenu', '#extensionsMenuButton')
                .on('click.bdjcMenu', '#extensionsMenuButton', () => {
                    setTimeout(() => ui?.mountExtensionsMenuItem?.(), 0);
                });
        }

        // Lightweight MutationObserver on #chat for reliable button placement after reloads
        const chatEl = document.getElementById('chat');
        if (chatEl && !chatObserver && typeof MutationObserver !== 'undefined') {
            chatObserver = new MutationObserver(() => {
                ui?.refreshMessageRegenButtons?.();
            });
            chatObserver.observe(chatEl, { childList: true });
        }
    }

    // ─── Bootstrap ───────────────────────────────────────────────────────────

    async function bootstrap() {
        let retries = 0;
        while (!getContext() && retries < 30) {
            await new Promise(r => setTimeout(r, 150));
            retries++;
        }
        if (!getContext()) {
            console.error('[不懂就查] 初始化失败：未找到 SillyTavern 上下文。');
            return;
        }

        getSettings();

        ui = createUIController({
            getContext,
            getSettings,
            saveSettings,
            getForceOnce: () => forceOnce,
            setForceOnce: (val) => { forceOnce = Boolean(val); },
            getLastStatus: () => lastStatusText,
            isBusy: isGeneratingOrBusy,
            isLookupRunning: () => isInterceptorRunning,
            searchIndex,
            onTriggerRewrite: handleTriggerRewrite,
            onBooksChanged: () => {
                setLastStatus('书库已更新，就绪。');
                phoneBridge?.refresh?.();
            },
            onSyncNativeTools: syncNativeTools,
            onResetSettings: handleResetSettings,
            onSettingsChanged: () => {
                phoneBridge?.refresh?.();
            },
        });

        await ui.init();

        phoneBridge = createPhoneBridge({
            getContext,
            getSettings,
            saveSettings,
            loadActiveBooksFull,
            getActiveBooksCount: () => ui?.getActiveBooksCount?.() || 0,
            searchIndex,
            onOpenModal: (tab) => ui?.openModal?.(tab),
            onLogAdded: (entry) => {
                addLookupLog({
                    chatId: getCurrentChatIdSafe(),
                    ...entry,
                });
            },
            onStatusUpdate: (txt) => setLastStatus(txt),
        });
        phoneBridge.start();

        syncNativeTools();
        registerSlashCommands();
        bindEventListeners();
        clearInjectedNovelPrompt();
        console.log(`[不懂就查] 已加载就绪 (v${EXT_VERSION})`);
    }

    if (window.jQuery) {
        window.jQuery(() => {
            bootstrap();
        });
    } else if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', () => bootstrap());
    } else {
        bootstrap();
    }
})();
