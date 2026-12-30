/**
 * UI mounting, quick toggle button, per-message "先查原文再重写" button,
 * extensions settings drawer, and tabbed management modal for 不懂就查.
 */

import {
    API_MODES,
    API_MODE_LABELS,
    EXT_DISPLAY_NAME,
    EXT_VERSION,
    LOOKUP_MODES,
    LOOKUP_MODE_LABELS,
    NOTE_SCOPES,
    PROMPT_ROLES,
    REWRITE_ACTIONS,
} from './constants.js';
import { decodeTextBuffer, parseNovelIntoChapters } from './novel-parser.js';
import {
    clearLookupLogs,
    deleteBook,
    getBook,
    getLookupLogs,
    listBooksMeta,
    renameBook,
    saveBook,
} from './storage.js';
import { callPlannerLLM } from './llm-client.js';
import { resolveActiveBookIds } from './lookup-engine.js';

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function formatCharsWan(chars) {
    const n = Number(chars) || 0;
    if (n >= 10000) return `${(n / 10000).toFixed(1)} 万字`;
    return `${n} 字`;
}

function formatTime(ts) {
    if (!ts) return '';
    try {
        const d = new Date(ts);
        const pad = (x) => String(x).padStart(2, '0');
        return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    } catch {
        return '';
    }
}

function getTriggerLabel(triggerType) {
    switch (triggerType) {
        case 'rewrite': return '先查再重写';
        case 'force_once': return '本次必查';
        case 'always': return '每轮必查';
        case 'native_tool': return '原生工具';
        case 'phone_send': return '小手机·先查再回';
        case 'phone_rewrite': return '小手机·先查重写';
        default: return 'AI 自主判断';
    }
}

/**
 * Create and manage all UI elements for 不懂就查.
 * @param {object} deps
 */
export function createUIController(deps) {
    const {
        getContext,
        getSettings,
        saveSettings,
        getForceOnce,
        setForceOnce,
        getLastStatus,
        isBusy,
        isLookupRunning = () => false,
        searchIndex,
        onTriggerRewrite,
        onBooksChanged,
        onSyncNativeTools,
        onResetSettings,
        onSettingsChanged,
    } = deps;

    let modalEl = null;
    let notePopoverEl = null;
    let activeTab = 'library';
    let cachedBooksMeta = [];
    let selectedReaderBookId = '';
    let selectedReaderBook = null;
    let rafPending = false;
    let settleTimer = null;

    function getActiveMetaInfo() {
        const context = getContext();
        const settings = getSettings();
        return resolveActiveBookIds(settings, context, cachedBooksMeta);
    }

    async function refreshBooksMetaCache() {
        try {
            cachedBooksMeta = await listBooksMeta();
        } catch (err) {
            console.warn('[不懂就查] 读取书库元数据失败:', err);
            cachedBooksMeta = [];
        }
        return cachedBooksMeta;
    }

    // ─── Send-form Quick Toggle Button ───────────────────────────────────────

    function mountSendToggleButton() {
        const leftForm = document.getElementById('leftSendForm');
        if (!leftForm) return;
        let btn = document.getElementById('bdjc-send-toggle');
        if (!btn) {
            btn = document.createElement('div');
            btn.id = 'bdjc-send-toggle';
            btn.setAttribute('role', 'button');
            btn.setAttribute('tabindex', '0');
            btn.innerHTML = '<i class="fa-solid fa-book-atlas"></i><span class="bdjc-toggle-badge" style="display:none;">查</span>';
            leftForm.appendChild(btn);

            btn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                if (e.shiftKey) {
                    openModal('library');
                    return;
                }
                const info = getActiveMetaInfo();
                if (info.bookIds.length === 0) {
                    toastr?.info?.('尚未导入或勾选小说 TXT，已为您打开书库。', EXT_DISPLAY_NAME);
                    openModal('library');
                    return;
                }
                const s = getSettings();
                if (!s.enabled) {
                    toastr?.warning?.('「不懂就查」当前已关闭，请在设置面板启用。', EXT_DISPLAY_NAME);
                    openModal('settings');
                    return;
                }
                if (s.lookupMode === LOOKUP_MODES.ALWAYS) {
                    toastr?.info?.('当前处于「每轮必查」模式，每次都会先查原文。如需切换请 Shift+点击或右键打开设置。', EXT_DISPLAY_NAME);
                    return;
                }
                const next = !getForceOnce();
                setForceOnce(next);
                updateSendToggleState();
                if (s.showToasts) {
                    if (next) {
                        toastr?.success?.('已开启：本次发送将【先查原文再写】（发送后自动恢复）', EXT_DISPLAY_NAME);
                    } else {
                        toastr?.info?.('已取消：本次发送恢复默认模式', EXT_DISPLAY_NAME);
                    }
                }
            });

            btn.addEventListener('contextmenu', (e) => {
                e.preventDefault();
                e.stopPropagation();
                openModal('library');
            });
        }
        updateSendToggleState();
        mountNoteToggleButton();
    }

    function mountNoteToggleButton() {
        const leftForm = document.getElementById('leftSendForm');
        if (!leftForm) return;
        let btn = document.getElementById('bdjc-note-toggle');
        if (!btn) {
            btn = document.createElement('div');
            btn.id = 'bdjc-note-toggle';
            btn.setAttribute('role', 'button');
            btn.setAttribute('tabindex', '0');
            btn.innerHTML = '<i class="fa-regular fa-note-sticky"></i><span class="bdjc-note-dot" style="display:none;"></span>';
            const toggleBtn = document.getElementById('bdjc-send-toggle');
            if (toggleBtn && toggleBtn.nextSibling) {
                leftForm.insertBefore(btn, toggleBtn.nextSibling);
            } else {
                leftForm.appendChild(btn);
            }
            btn.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                toggleNotePopover();
            });
        }
        updateNoteToggleState();
    }

    function updateNoteToggleState() {
        const btn = document.getElementById('bdjc-note-toggle');
        if (btn) {
            const s = getSettings();
            const isActive = Boolean(s?.enabled && s?.stickyNoteEnabled && String(s.stickyNoteText || '').trim());
            btn.classList.toggle('bdjc-note-active', isActive);
            const dot = btn.querySelector('.bdjc-note-dot');
            if (dot) dot.style.display = isActive ? 'inline-block' : 'none';
            const scopeLabel = s?.stickyNoteScope === NOTE_SCOPES.PERSISTENT ? '持续生效' : '仅下次生效';
            btn.title = isActive
                ? `不懂就查便签（已开启 · ${scopeLabel}）：${String(s.stickyNoteText).trim().slice(0, 40)}\n点击编辑`
                : '不懂就查便签：点击填写查书或回复提示（可设仅下次/持续）';
        }
        if (notePopoverEl && !notePopoverEl.classList.contains('bdjc-hidden')) {
            syncNotePopoverFields();
        }
    }

    function ensureNotePopover() {
        if (notePopoverEl) return notePopoverEl;
        notePopoverEl = document.createElement('div');
        notePopoverEl.id = 'bdjc-note-popover';
        notePopoverEl.className = 'bdjc-note-popover bdjc-hidden';
        notePopoverEl.innerHTML = `
            <div class="bdjc-note-popover-head">
                <span><i class="fa-regular fa-note-sticky"></i> 不懂就查 · 查书便签</span>
                <span class="bdjc-modal-close" data-role="close" title="关闭"><i class="fa-solid fa-xmark"></i></span>
            </div>
            <textarea id="bdjc-note-ta" class="text_pole" placeholder="写下想重点核查的情节、人物性格提醒或回复要求…&#10;例如：核查第12章雪荷咖啡馆细节；语气更生活化别OOC"></textarea>
            <div class="bdjc-note-popover-foot">
                <label class="bdjc-check-label">
                    <input type="checkbox" id="bdjc-note-enabled" />
                    <span>启用便签</span>
                </label>
                <select id="bdjc-note-scope" class="text_pole" style="width:auto; padding:2px 6px; font-size:11.5px;">
                    <option value="${NOTE_SCOPES.ONCE}">仅下次生效（用完清空）</option>
                    <option value="${NOTE_SCOPES.PERSISTENT}">持续生效</option>
                </select>
                <button type="button" id="bdjc-note-clear" class="bdjc-btn-sm">清空</button>
            </div>
        `;
        document.body.appendChild(notePopoverEl);

        const ta = notePopoverEl.querySelector('#bdjc-note-ta');
        const chk = notePopoverEl.querySelector('#bdjc-note-enabled');
        const scopeSel = notePopoverEl.querySelector('#bdjc-note-scope');

        ta.addEventListener('input', () => {
            const s = getSettings();
            s.stickyNoteText = ta.value;
            if (ta.value.trim() && !s.stickyNoteEnabled) {
                s.stickyNoteEnabled = true;
                chk.checked = true;
            }
            saveSettings();
            updateNoteToggleState();
            onSettingsChanged?.();
        });
        chk.addEventListener('change', () => {
            const s = getSettings();
            s.stickyNoteEnabled = Boolean(chk.checked);
            saveSettings();
            updateNoteToggleState();
            onSettingsChanged?.();
        });
        scopeSel.addEventListener('change', () => {
            const s = getSettings();
            s.stickyNoteScope = scopeSel.value === NOTE_SCOPES.PERSISTENT ? NOTE_SCOPES.PERSISTENT : NOTE_SCOPES.ONCE;
            saveSettings();
            updateNoteToggleState();
        });
        notePopoverEl.querySelector('#bdjc-note-clear').addEventListener('click', () => {
            const s = getSettings();
            s.stickyNoteText = '';
            s.stickyNoteEnabled = false;
            saveSettings();
            syncNotePopoverFields();
            updateNoteToggleState();
            onSettingsChanged?.();
        });
        notePopoverEl.querySelector('[data-role="close"]').addEventListener('click', () => {
            notePopoverEl.classList.add('bdjc-hidden');
        });
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && notePopoverEl && !notePopoverEl.classList.contains('bdjc-hidden')) {
                notePopoverEl.classList.add('bdjc-hidden');
            }
        });
        return notePopoverEl;
    }

    function syncNotePopoverFields() {
        if (!notePopoverEl) return;
        const s = getSettings();
        const ta = notePopoverEl.querySelector('#bdjc-note-ta');
        const chk = notePopoverEl.querySelector('#bdjc-note-enabled');
        const scopeSel = notePopoverEl.querySelector('#bdjc-note-scope');
        if (ta && ta !== document.activeElement && ta.value !== (s.stickyNoteText || '')) {
            ta.value = s.stickyNoteText || '';
        }
        if (chk) chk.checked = Boolean(s.stickyNoteEnabled);
        if (scopeSel) scopeSel.value = s.stickyNoteScope === NOTE_SCOPES.PERSISTENT ? NOTE_SCOPES.PERSISTENT : NOTE_SCOPES.ONCE;
    }

    function toggleNotePopover() {
        ensureNotePopover();
        const willOpen = notePopoverEl.classList.contains('bdjc-hidden');
        notePopoverEl.classList.toggle('bdjc-hidden', !willOpen);
        if (willOpen) {
            syncNotePopoverFields();
            notePopoverEl.querySelector('#bdjc-note-ta')?.focus();
        }
    }

    function updateSendToggleState() {
        const btn = document.getElementById('bdjc-send-toggle');
        if (!btn) return;
        const badge = btn.querySelector('.bdjc-toggle-badge');
        const settings = getSettings();
        const info = getActiveMetaInfo();
        const forceOnce = getForceOnce();
        const hasBooks = info.bookIds.length > 0;
        const modeLabel = LOOKUP_MODE_LABELS[settings.lookupMode] || settings.lookupMode;

        btn.classList.remove('bdjc-armed', 'bdjc-always', 'bdjc-empty');

        if (!settings.enabled || !hasBooks) {
            btn.classList.add('bdjc-empty');
            if (badge) badge.style.display = 'none';
            btn.title = !settings.enabled
                ? '不懂就查（已停用）｜左键打开书库'
                : '不懂就查：尚未绑定小说 TXT｜左键打开书库导入';
            return;
        }

        if (forceOnce) {
            btn.classList.add('bdjc-armed');
            if (badge) {
                badge.style.display = 'inline-block';
                badge.textContent = '查';
            }
            btn.title = `不懂就查：本次发送将【先查原文再写】（发送后自动恢复）\n当前绑定 ${info.bookIds.length} 本书｜左键取消｜右键/Shift+点击打开书库`;
        } else if (settings.lookupMode === LOOKUP_MODES.ALWAYS) {
            btn.classList.add('bdjc-always');
            if (badge) {
                badge.style.display = 'inline-block';
                badge.textContent = '常';
            }
            btn.title = `不懂就查：当前为【每轮必查】模式（${info.bookIds.length} 本书）\n右键/Shift+点击打开书库`;
        } else {
            if (badge) badge.style.display = 'none';
            btn.title = `不懂就查：${modeLabel}（已启用 ${info.bookIds.length} 本书）\n左键：切换「本次先查再写」｜右键/Shift+点击：打开书库`;
        }
    }

    // ─── Per-message "先查原文再重写" Button ──────────────────────────────────

    function refreshMessageRegenButtons() {
        if (rafPending) return;
        rafPending = true;
        requestAnimationFrame(() => {
            rafPending = false;
            try {
                const context = getContext();
                const settings = getSettings();
                const chat = Array.isArray(context?.chat) ? context.chat : [];
                const lastIndex = chat.length - 1;
                const lastMsg = lastIndex >= 0 ? chat[lastIndex] : null;

                const isValidTarget = Boolean(
                    settings?.enabled
                    && lastIndex > 0
                    && lastMsg
                    && !lastMsg.is_user
                    && !lastMsg.is_system
                    && !lastMsg.extra?.isSmallSys,
                );

                const busyNow = Boolean(isBusy?.());
                const spinningNow = Boolean(isLookupRunning?.());

                // Clean up stale buttons on any message other than target
                document.querySelectorAll('.bdjc-mes-regen-btn').forEach((el) => {
                    const mesEl = el.closest('.mes');
                    const mesId = Number(mesEl?.getAttribute('mesid'));
                    if (!isValidTarget || mesId !== lastIndex) {
                        el.remove();
                    } else {
                        el.classList.toggle('bdjc-busy', busyNow);
                        el.classList.toggle('bdjc-spinning', spinningNow);
                    }
                });

                const scheduleSelfHeal = () => {
                    if (busyNow || spinningNow) {
                        if (!settleTimer) {
                            settleTimer = setTimeout(() => {
                                settleTimer = null;
                                refreshMessageRegenButtons();
                            }, 350);
                        }
                    } else if (settleTimer) {
                        clearTimeout(settleTimer);
                        settleTimer = null;
                    }
                };

                if (!isValidTarget) {
                    if (settleTimer) {
                        clearTimeout(settleTimer);
                        settleTimer = null;
                    }
                    return;
                }

                const targetMes = document.querySelector(`#chat .mes[mesid="${lastIndex}"]`);
                if (!targetMes) {
                    scheduleSelfHeal();
                    return;
                }
                const bar = targetMes.querySelector('.mes_buttons');
                if (!bar) {
                    scheduleSelfHeal();
                    return;
                }
                if (bar.querySelector('.bdjc-mes-regen-btn')) {
                    scheduleSelfHeal();
                    return;
                }

                const btn = document.createElement('div');
                btn.className = 'mes_button bdjc-mes-regen-btn fa-solid fa-book-open-reader';
                btn.title = '不懂就查：先查原文再重新生成本轮回答（Shift+点击/右键可填写重点提示）';
                btn.setAttribute('data-bdjc-mesid', String(lastIndex));
                if (busyNow) btn.classList.add('bdjc-busy');
                if (spinningNow) btn.classList.add('bdjc-spinning');

                const editBtn = bar.querySelector('.mes_edit');
                if (editBtn) {
                    bar.insertBefore(btn, editBtn);
                } else {
                    bar.appendChild(btn);
                }
                scheduleSelfHeal();
            } catch (err) {
                console.warn('[不懂就查] 刷新消息按钮异常:', err);
            }
        });
    }

    function bindChatDelegatedHandlers() {
        const $ = window.jQuery;
        if (!$) return;
        $(document)
            .off('click.bdjc contextmenu.bdjc', '#chat .bdjc-mes-regen-btn')
            .on('click.bdjc', '#chat .bdjc-mes-regen-btn', async function (e) {
                e.preventDefault();
                e.stopPropagation();
                await onTriggerRewrite({ mesId: getContext().chat.length - 1, askHint: e.shiftKey });
            })
            .on('contextmenu.bdjc', '#chat .bdjc-mes-regen-btn', async function (e) {
                e.preventDefault();
                e.stopPropagation();
                await onTriggerRewrite({ mesId: getContext().chat.length - 1, askHint: true });
            });
    }

    // ─── Extensions Menu & Drawer ────────────────────────────────────────────

    function mountExtensionsMenuItem() {
        const menu = document.getElementById('extensionsMenu');
        if (!menu || document.getElementById('bdjc-ext-menu-item')) return;
        const item = document.createElement('div');
        item.id = 'bdjc-ext-menu-item';
        item.className = 'list-group-item flex-container flexGap5 interactable';
        item.innerHTML = '<i class="fa-solid fa-book-atlas extensionsMenuExtensionButton"></i><span>不懂就查（原著检索）</span>';
        item.addEventListener('click', () => {
            if (window.jQuery) window.jQuery('#extensionsMenu').hide();
            openModal('library');
        });
        menu.appendChild(item);
    }

    function mountExtensionsDrawer() {
        const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
        if (!container || document.getElementById('bdjc-ext-drawer')) return;

        const wrapper = document.createElement('div');
        wrapper.id = 'bdjc-ext-drawer';
        wrapper.className = 'inline-drawer';
        wrapper.innerHTML = `
            <div class="inline-drawer-toggle inline-drawer-header">
                <b>不懂就查（小说原文按需检索）</b>
                <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
            </div>
            <div class="inline-drawer-content">
                <div class="bdjc-drawer-box">
                    <div class="bdjc-drawer-row">
                        <label class="bdjc-check-label">
                            <input type="checkbox" id="bdjc-drawer-enabled" />
                            <span>启用「不懂就查」</span>
                        </label>
                        <span id="bdjc-drawer-books-pill" class="bdjc-pill">0 本书</span>
                    </div>
                    <div class="bdjc-drawer-row">
                        <label for="bdjc-drawer-mode">触发模式</label>
                        <select id="bdjc-drawer-mode" class="text_pole" style="width:auto; min-width:165px;">
                            <option value="${LOOKUP_MODES.AUTO}">${LOOKUP_MODE_LABELS[LOOKUP_MODES.AUTO]}</option>
                            <option value="${LOOKUP_MODES.MANUAL}">${LOOKUP_MODE_LABELS[LOOKUP_MODES.MANUAL]}</option>
                            <option value="${LOOKUP_MODES.ALWAYS}">${LOOKUP_MODE_LABELS[LOOKUP_MODES.ALWAYS]}</option>
                            <option value="${LOOKUP_MODES.NATIVE_TOOL}">${LOOKUP_MODE_LABELS[LOOKUP_MODES.NATIVE_TOOL]}</option>
                        </select>
                    </div>
                    <div class="bdjc-drawer-row">
                        <label for="bdjc-drawer-rewrite">重写按钮动作</label>
                        <select id="bdjc-drawer-rewrite" class="text_pole" style="width:auto; min-width:165px;">
                            <option value="${REWRITE_ACTIONS.SWIPE}">新增 Swipe 分支（保留原版）</option>
                            <option value="${REWRITE_ACTIONS.REGENERATE}">直接重新生成（覆盖本楼）</option>
                        </select>
                    </div>
                    <div id="bdjc-drawer-status" class="bdjc-drawer-status">就绪。</div>
                    <div class="bdjc-drawer-actions">
                        <button type="button" id="bdjc-drawer-open-lib" class="menu_button">
                            <i class="fa-solid fa-book"></i><span>管理书库 / 测查</span>
                        </button>
                        <button type="button" id="bdjc-drawer-open-logs" class="menu_button">
                            <i class="fa-solid fa-clock-rotate-left"></i><span>查书记录</span>
                        </button>
                        <button type="button" id="bdjc-drawer-reset" class="menu_button" title="恢复插件默认设置，保留已导入的 TXT 与角色卡绑定">
                            <i class="fa-solid fa-rotate-left"></i><span>恢复初始设置</span>
                        </button>
                    </div>
                </div>
            </div>
        `;
        container.appendChild(wrapper);

        wrapper.querySelector('#bdjc-drawer-enabled').addEventListener('change', (e) => {
            const s = getSettings();
            s.enabled = Boolean(e.target.checked);
            saveSettings();
            updateSendToggleState();
            updateNoteToggleState();
            refreshMessageRegenButtons();
            updateDrawerStatus();
            onSettingsChanged?.();
        });

        wrapper.querySelector('#bdjc-drawer-mode').addEventListener('change', (e) => {
            const s = getSettings();
            s.lookupMode = e.target.value;
            saveSettings();
            updateSendToggleState();
            onSyncNativeTools?.();
            updateDrawerStatus();
            onSettingsChanged?.();
        });

        wrapper.querySelector('#bdjc-drawer-rewrite').addEventListener('change', (e) => {
            const s = getSettings();
            s.rewriteAction = e.target.value;
            saveSettings();
            onSettingsChanged?.();
        });

        wrapper.querySelector('#bdjc-drawer-open-lib').addEventListener('click', () => openModal('library'));
        wrapper.querySelector('#bdjc-drawer-open-logs').addEventListener('click', () => openModal('logs'));
        wrapper.querySelector('#bdjc-drawer-reset').addEventListener('click', async () => {
            await confirmAndResetSettings();
        });

        updateDrawerStatus();
    }

    async function confirmAndResetSettings() {
        await refreshBooksMetaCache();
        const bookCount = cachedBooksMeta.length;
        const msg = `确定将「不懂就查」恢复为初始默认设置吗？\n\n• 会重置：触发模式、API 配置、检索字数/深度、便签与小手机联动开关。\n• 会保留：已导入的 ${bookCount} 本小说 TXT 文件以及所有角色卡绑定关系。`;
        if (!window.confirm(msg)) return;
        await onResetSettings?.();
        updateSendToggleState();
        updateNoteToggleState();
        updateDrawerStatus();
        refreshMessageRegenButtons();
        if (modalEl && !modalEl.classList.contains('bdjc-hidden') && activeTab === 'settings') {
            await renderSettingsPane();
        }
        toastr?.success?.(`已恢复初始设置（已保留 ${bookCount} 本小说 TXT 与角色卡绑定）`, EXT_DISPLAY_NAME);
    }

    function updateDrawerStatus() {
        const s = getSettings();
        const enabledEl = document.getElementById('bdjc-drawer-enabled');
        const modeEl = document.getElementById('bdjc-drawer-mode');
        const rewriteEl = document.getElementById('bdjc-drawer-rewrite');
        const pillEl = document.getElementById('bdjc-drawer-books-pill');
        const statusEl = document.getElementById('bdjc-drawer-status');

        if (enabledEl) enabledEl.checked = Boolean(s.enabled);
        if (modeEl) modeEl.value = s.lookupMode;
        if (rewriteEl) rewriteEl.value = s.rewriteAction;

        const info = getActiveMetaInfo();
        if (pillEl) {
            const scope = info.source === 'character' ? '角色绑定' : (info.source === 'global' ? '全局启用' : '未绑定');
            pillEl.textContent = `${scope} ${info.bookIds.length} 本`;
        }
        if (statusEl) {
            statusEl.textContent = getLastStatus() || (info.bookIds.length > 0 ? '就绪，等待按需查询。' : '尚未导入小说 TXT，点击「管理书库」导入。');
        }
    }

    // ─── Tabbed Management Modal ─────────────────────────────────────────────

    function ensureModal() {
        if (modalEl) return modalEl;

        modalEl = document.createElement('div');
        modalEl.id = 'bdjc-modal';
        modalEl.className = 'bdjc-modal-backdrop bdjc-hidden';
        modalEl.innerHTML = `
            <div class="bdjc-modal-dialog" role="dialog" aria-modal="true" aria-label="不懂就查">
                <div class="bdjc-modal-header">
                    <div class="bdjc-modal-title">
                        <i class="fa-solid fa-book-atlas"></i>
                        <span>${EXT_DISPLAY_NAME}</span>
                        <span class="bdjc-modal-subtitle">v${EXT_VERSION} · 小说原文按需检索</span>
                    </div>
                    <div class="bdjc-modal-close" title="关闭"><i class="fa-solid fa-xmark"></i></div>
                </div>
                <div class="bdjc-tabs">
                    <button type="button" class="bdjc-tab-btn" data-tab="library"><i class="fa-solid fa-book"></i> 书库与绑定</button>
                    <button type="button" class="bdjc-tab-btn" data-tab="search"><i class="fa-solid fa-magnifying-glass"></i> 检索测试 & 预览</button>
                    <button type="button" class="bdjc-tab-btn" data-tab="logs"><i class="fa-solid fa-clock-rotate-left"></i> 查书记录</button>
                    <button type="button" class="bdjc-tab-btn" data-tab="settings"><i class="fa-solid fa-sliders"></i> 模式与设置</button>
                </div>
                <div class="bdjc-modal-body">
                    <div class="bdjc-tab-pane" data-pane="library"></div>
                    <div class="bdjc-tab-pane" data-pane="search"></div>
                    <div class="bdjc-tab-pane" data-pane="logs"></div>
                    <div class="bdjc-tab-pane" data-pane="settings"></div>
                </div>
            </div>
        `;
        document.body.appendChild(modalEl);

        modalEl.addEventListener('click', (e) => {
            if (e.target === modalEl) closeModal();
        });
        modalEl.querySelector('.bdjc-modal-close').addEventListener('click', closeModal);
        modalEl.querySelectorAll('.bdjc-tab-btn').forEach((btn) => {
            btn.addEventListener('click', () => {
                switchTab(btn.dataset.tab);
            });
        });

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && modalEl && !modalEl.classList.contains('bdjc-hidden')) {
                closeModal();
            }
        });

        return modalEl;
    }

    async function openModal(tab = 'library') {
        ensureModal();
        await refreshBooksMetaCache();
        modalEl.classList.remove('bdjc-hidden');
        await switchTab(tab);
    }

    function closeModal() {
        if (!modalEl) return;
        modalEl.classList.add('bdjc-hidden');
        updateSendToggleState();
        updateDrawerStatus();
        refreshMessageRegenButtons();
    }

    async function switchTab(tab) {
        activeTab = tab;
        ensureModal();
        modalEl.querySelectorAll('.bdjc-tab-btn').forEach(b => {
            b.classList.toggle('bdjc-active', b.dataset.tab === tab);
        });
        modalEl.querySelectorAll('.bdjc-tab-pane').forEach(p => {
            p.classList.toggle('bdjc-active', p.dataset.pane === tab);
        });

        if (tab === 'library') await renderLibraryPane();
        else if (tab === 'search') await renderSearchPane();
        else if (tab === 'logs') await renderLogsPane();
        else if (tab === 'settings') await renderSettingsPane();
    }

    async function handleImportFiles(fileList) {
        const files = Array.from(fileList || []).filter(f => f && (/\.txt$/i.test(f.name) || f.type.startsWith('text/')));
        if (files.length === 0) {
            toastr?.warning?.('请选择 .txt 格式的小说文件。', EXT_DISPLAY_NAME);
            return;
        }

        const settings = getSettings();
        const context = getContext();
        const info = resolveActiveBookIds(settings, context, cachedBooksMeta);
        let importedCount = 0;

        for (const file of files) {
            try {
                const buf = await file.arrayBuffer();
                const { text, encoding } = decodeTextBuffer(buf);
                const parsed = parseNovelIntoChapters(text, file.name);
                if (!parsed.chapters || parsed.chapters.length === 0) {
                    toastr?.warning?.(`文件「${file.name}」内容为空，已跳过。`, EXT_DISPLAY_NAME);
                    continue;
                }
                const id = `bk_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
                const title = file.name.replace(/\.txt$/i, '').trim() || '未命名小说';
                await saveBook({
                    id,
                    title,
                    fileName: file.name,
                    encoding,
                    totalChars: parsed.totalChars,
                    chapterCount: parsed.chapterCount,
                    chapters: parsed.chapters,
                });

                // Automatically enable globally on import if no character-specific override
                if (!settings.globalBookIds.includes(id)) {
                    settings.globalBookIds.push(id);
                }
                if (info.source === 'character' && info.bindingKey) {
                    if (!Array.isArray(settings.charBookMap[info.bindingKey])) {
                        settings.charBookMap[info.bindingKey] = [];
                    }
                    if (!settings.charBookMap[info.bindingKey].includes(id)) {
                        settings.charBookMap[info.bindingKey].push(id);
                    }
                }
                importedCount++;
                toastr?.success?.(
                    `已导入《${title}》：${parsed.chapterCount} 章 / ${formatCharsWan(parsed.totalChars)}（${encoding.toUpperCase()}）`,
                    EXT_DISPLAY_NAME,
                );
            } catch (err) {
                console.error('[不懂就查] 导入失败:', file.name, err);
                toastr?.error?.(`导入「${file.name}」失败：${err?.message || err}`, EXT_DISPLAY_NAME);
            }
        }

        if (importedCount > 0) {
            saveSettings();
            await refreshBooksMetaCache();
            onBooksChanged?.();
            onSyncNativeTools?.();
            updateSendToggleState();
            updateDrawerStatus();
            await renderLibraryPane();
        }
    }

    async function renderLibraryPane() {
        const pane = modalEl.querySelector('.bdjc-tab-pane[data-pane="library"]');
        await refreshBooksMetaCache();
        const settings = getSettings();
        const context = getContext();
        const info = resolveActiveBookIds(settings, context, cachedBooksMeta);
        const charKey = info.bindingKey;
        const charLabel = context?.groupId
            ? '当前群组'
            : (context?.characters?.[context?.characterId]?.name || '当前角色');
        const charBoundSet = new Set(charKey && Array.isArray(settings.charBookMap?.[charKey]) ? settings.charBookMap[charKey] : []);
        const globalSet = new Set(Array.isArray(settings.globalBookIds) ? settings.globalBookIds : []);
        const activeSet = new Set(info.bookIds);

        const bindingBanner = charKey
            ? (charBoundSet.size > 0
                ? `当前「${escapeHtml(charLabel)}」已专属绑定 <b>${charBoundSet.size}</b> 本书（优先于全局勾选）。`
                : `当前「${escapeHtml(charLabel)}」未设置专属绑定，自动使用全局启用的 <b>${globalSet.size}</b> 本书。`)
            : `当前未打开角色聊天，显示全局启用的 <b>${globalSet.size}</b> 本书。`;

        const cardsHtml = cachedBooksMeta.length === 0
            ? '<div class="bdjc-empty-hint">书库空空如也。点击上方区域或拖入小说 .txt 文件即可导入（存储在浏览器本地 IndexedDB，绝不占用酒馆预设体积）。</div>'
            : cachedBooksMeta.map((b) => {
                const isActive = activeSet.has(b.id);
                const isGlobal = globalSet.has(b.id);
                const isCharBound = charBoundSet.has(b.id);
                return `
                    <div class="bdjc-book-card ${isActive ? 'bdjc-book-active' : ''}" data-book-id="${escapeHtml(b.id)}">
                        <div class="bdjc-book-head">
                            <div class="bdjc-book-name">《${escapeHtml(b.title)}》</div>
                            <div class="bdjc-book-meta">
                                ${isActive ? '<span class="bdjc-pill bdjc-pill-gold">当前生效</span>' : ''}
                                <span class="bdjc-pill">${b.chapterCount} 章/节</span>
                                <span class="bdjc-pill">${formatCharsWan(b.totalChars)}</span>
                                <span class="bdjc-pill bdjc-pill-muted">${escapeHtml((b.encoding || 'utf-8').toUpperCase())}</span>
                            </div>
                        </div>
                        <div class="bdjc-book-controls">
                            <div class="bdjc-check-group">
                                <label class="bdjc-check-label">
                                    <input type="checkbox" class="bdjc-chk-global" ${isGlobal ? 'checked' : ''} />
                                    <span>全局启用</span>
                                </label>
                                ${charKey ? `
                                <label class="bdjc-check-label">
                                    <input type="checkbox" class="bdjc-chk-char" ${isCharBound ? 'checked' : ''} />
                                    <span>绑定「${escapeHtml(charLabel)}」</span>
                                </label>` : ''}
                            </div>
                            <div class="bdjc-btn-group">
                                <button type="button" class="bdjc-btn-sm bdjc-btn-preview"><i class="fa-solid fa-eye"></i> 浏览/测查</button>
                                <button type="button" class="bdjc-btn-sm bdjc-btn-rename"><i class="fa-solid fa-pen"></i> 重命名</button>
                                <button type="button" class="bdjc-btn-sm bdjc-btn-danger bdjc-btn-delete"><i class="fa-solid fa-trash"></i> 删除</button>
                            </div>
                        </div>
                    </div>
                `;
            }).join('');

        pane.innerHTML = `
            <div id="bdjc-dropzone" class="bdjc-dropzone">
                <input type="file" id="bdjc-file-input" accept=".txt,text/plain" multiple hidden />
                <div class="bdjc-dropzone-title"><i class="fa-solid fa-file-arrow-up"></i> 点击或拖拽导入小说 TXT（支持多选）</div>
                <div class="bdjc-dropzone-hint">自动识别 UTF-8 / UTF-8 BOM / GBK / GB18030 中文编码，自动切分章节并建立本地高速索引</div>
            </div>
            <div class="bdjc-drawer-status">${bindingBanner}</div>
            <div class="bdjc-book-list">${cardsHtml}</div>
        `;

        const dropzone = pane.querySelector('#bdjc-dropzone');
        const fileInput = pane.querySelector('#bdjc-file-input');

        dropzone.addEventListener('click', () => fileInput.click());
        fileInput.addEventListener('change', async (e) => {
            if (e.target.files?.length) {
                await handleImportFiles(e.target.files);
                e.target.value = '';
            }
        });
        dropzone.addEventListener('dragover', (e) => {
            e.preventDefault();
            dropzone.classList.add('bdjc-dragover');
        });
        dropzone.addEventListener('dragleave', () => dropzone.classList.remove('bdjc-dragover'));
        dropzone.addEventListener('drop', async (e) => {
            e.preventDefault();
            dropzone.classList.remove('bdjc-dragover');
            if (e.dataTransfer?.files?.length) {
                await handleImportFiles(e.dataTransfer.files);
            }
        });

        pane.querySelectorAll('.bdjc-book-card').forEach((card) => {
            const bookId = card.dataset.bookId;

            card.querySelector('.bdjc-chk-global')?.addEventListener('change', (e) => {
                const s = getSettings();
                const arr = new Set(Array.isArray(s.globalBookIds) ? s.globalBookIds : []);
                if (e.target.checked) arr.add(bookId);
                else arr.delete(bookId);
                s.globalBookIds = Array.from(arr);
                saveSettings();
                onSyncNativeTools?.();
                updateSendToggleState();
                updateDrawerStatus();
                renderLibraryPane();
            });

            card.querySelector('.bdjc-chk-char')?.addEventListener('change', (e) => {
                const s = getSettings();
                if (!charKey) return;
                if (!s.charBookMap) s.charBookMap = {};
                const arr = new Set(Array.isArray(s.charBookMap[charKey]) ? s.charBookMap[charKey] : []);
                if (e.target.checked) arr.add(bookId);
                else arr.delete(bookId);
                if (arr.size > 0) s.charBookMap[charKey] = Array.from(arr);
                else delete s.charBookMap[charKey];
                saveSettings();
                onSyncNativeTools?.();
                updateSendToggleState();
                updateDrawerStatus();
                renderLibraryPane();
            });

            card.querySelector('.bdjc-btn-preview')?.addEventListener('click', () => {
                selectedReaderBookId = bookId;
                selectedReaderBook = null;
                switchTab('search');
            });

            card.querySelector('.bdjc-btn-rename')?.addEventListener('click', async () => {
                const meta = cachedBooksMeta.find(x => x.id === bookId);
                const nextName = window.prompt('请输入新的书名：', meta?.title || '');
                if (nextName && nextName.trim()) {
                    await renameBook(bookId, nextName.trim());
                    searchIndex.invalidate(bookId);
                    await refreshBooksMetaCache();
                    await renderLibraryPane();
                }
            });

            card.querySelector('.bdjc-btn-delete')?.addEventListener('click', async () => {
                const meta = cachedBooksMeta.find(x => x.id === bookId);
                if (!window.confirm(`确定删除《${meta?.title || bookId}》吗？删除后需重新导入 TXT。`)) return;
                await deleteBook(bookId);
                searchIndex.invalidate(bookId);
                const s = getSettings();
                s.globalBookIds = (s.globalBookIds || []).filter(id => id !== bookId);
                if (s.charBookMap) {
                    for (const k of Object.keys(s.charBookMap)) {
                        s.charBookMap[k] = (s.charBookMap[k] || []).filter(id => id !== bookId);
                        if (s.charBookMap[k].length === 0) delete s.charBookMap[k];
                    }
                }
                if (selectedReaderBookId === bookId) {
                    selectedReaderBookId = '';
                    selectedReaderBook = null;
                }
                saveSettings();
                await refreshBooksMetaCache();
                onBooksChanged?.();
                onSyncNativeTools?.();
                updateSendToggleState();
                updateDrawerStatus();
                await renderLibraryPane();
            });
        });
    }

    async function renderSearchPane() {
        const pane = modalEl.querySelector('.bdjc-tab-pane[data-pane="search"]');
        await refreshBooksMetaCache();
        if (cachedBooksMeta.length === 0) {
            pane.innerHTML = '<div class="bdjc-empty-hint">请先在「书库与绑定」导入小说 TXT。</div>';
            return;
        }

        if (!selectedReaderBookId || !cachedBooksMeta.some(b => b.id === selectedReaderBookId)) {
            const info = getActiveMetaInfo();
            selectedReaderBookId = info.bookIds[0] || cachedBooksMeta[0].id;
            selectedReaderBook = null;
        }

        const bookOptions = cachedBooksMeta.map(b =>
            `<option value="${escapeHtml(b.id)}" ${b.id === selectedReaderBookId ? 'selected' : ''}>《${escapeHtml(b.title)}》（${b.chapterCount} 章）</option>`,
        ).join('');

        pane.innerHTML = `
            <div class="bdjc-section-title">即时检索测试（预览实际会注入给 AI 的原文片段）</div>
            <div class="bdjc-search-bar">
                <input type="text" id="bdjc-test-query" class="text_pole" placeholder="输入关键词，多个词用空格分隔，例如：宗门大比 佩剑 师姐" />
                <input type="number" id="bdjc-test-chapter" class="text_pole" style="max-width:120px;" min="1" placeholder="章节号(可选)" />
                <button type="button" id="bdjc-test-search-btn" class="menu_button" style="width:auto; padding:0 14px;">
                    <i class="fa-solid fa-magnifying-glass"></i><span>搜索</span>
                </button>
            </div>
            <div id="bdjc-search-results" class="bdjc-result-list">
                <div class="bdjc-empty-hint">输入关键词后点击搜索，可测试当前绑定书库的检索效果与速度。</div>
            </div>
            <div class="bdjc-section-title">章节目录预览</div>
            <div class="bdjc-search-bar">
                <select id="bdjc-reader-book" class="text_pole" style="flex:1 1 200px;">${bookOptions}</select>
                <select id="bdjc-reader-chapter" class="text_pole" style="flex:1 1 240px;"></select>
            </div>
            <div id="bdjc-reader-content" class="bdjc-excerpt" style="max-height:260px;">加载中…</div>
        `;

        const resultsEl = pane.querySelector('#bdjc-search-results');
        const queryEl = pane.querySelector('#bdjc-test-query');
        const chHintEl = pane.querySelector('#bdjc-test-chapter');
        const runTestSearch = async () => {
            const rawQ = queryEl.value.trim();
            const chNum = parseInt(chHintEl.value, 10);
            const queries = rawQ ? rawQ.split(/[\s,，、]+/).filter(Boolean) : [];
            const chapterHints = Number.isFinite(chNum) && chNum > 0 ? [chNum] : [];
            if (queries.length === 0 && chapterHints.length === 0) {
                resultsEl.innerHTML = '<div class="bdjc-empty-hint">请至少输入一个关键词或章节号。</div>';
                return;
            }
            const info = getActiveMetaInfo();
            const targetIds = info.bookIds.length > 0 ? info.bookIds : [selectedReaderBookId];
            const books = await Promise.all(targetIds.map(id => getBook(id)));
            const validBooks = books.filter(Boolean);
            const t0 = performance.now();
            const s = getSettings();
            const res = searchIndex.search(validBooks, {
                queries,
                chapterHints,
                topK: Number(s.topK) || 4,
                snippetRadius: Number(s.snippetRadius) || 480,
                maxInjectChars: Number(s.maxInjectChars) || 3600,
            });
            const ms = (performance.now() - t0).toFixed(1);
            if (res.results.length === 0) {
                resultsEl.innerHTML = `<div class="bdjc-empty-hint">未找到匹配内容（耗时 ${ms}ms）。可尝试更换更短的实体词。</div>`;
                return;
            }
            resultsEl.innerHTML = `
                <div style="font-size:0.84em; opacity:0.8;">命中 <b>${res.results.length}</b> 段原文，共 <b>${res.totalChars}</b> 字（耗时 ${ms}ms）</div>
                ${res.results.map((r, i) => `
                    <div class="bdjc-result-card">
                        <div class="bdjc-result-head">
                            <span>#${i + 1}《${escapeHtml(r.bookTitle)}》· ${escapeHtml(r.chapterTitle)}</span>
                            <span class="bdjc-pill bdjc-pill-gold">得分 ${r.score}</span>
                        </div>
                        <div class="bdjc-excerpt">${escapeHtml(r.excerpt)}</div>
                    </div>
                `).join('')}
            `;
        };

        pane.querySelector('#bdjc-test-search-btn').addEventListener('click', runTestSearch);
        queryEl.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') runTestSearch();
        });

        const readerBookSel = pane.querySelector('#bdjc-reader-book');
        const readerChapterSel = pane.querySelector('#bdjc-reader-chapter');
        const readerContentEl = pane.querySelector('#bdjc-reader-content');

        const loadReaderBook = async (bookId) => {
            selectedReaderBookId = bookId;
            readerContentEl.textContent = '正在读取章节…';
            selectedReaderBook = await getBook(bookId);
            const chapters = selectedReaderBook?.chapters || [];
            readerChapterSel.innerHTML = chapters.map((ch, idx) =>
                `<option value="${idx}">${escapeHtml(ch.title)}（${ch.charLength}字）</option>`,
            ).join('');
            if (chapters.length > 0) {
                readerContentEl.textContent = chapters[0].content;
            } else {
                readerContentEl.textContent = '（无章节内容）';
            }
        };

        readerBookSel.addEventListener('change', (e) => loadReaderBook(e.target.value));
        readerChapterSel.addEventListener('change', (e) => {
            const idx = Number(e.target.value);
            const ch = selectedReaderBook?.chapters?.[idx];
            readerContentEl.textContent = ch ? ch.content : '（无内容）';
        });

        await loadReaderBook(selectedReaderBookId);
    }

    async function renderLogsPane() {
        const pane = modalEl.querySelector('.bdjc-tab-pane[data-pane="logs"]');
        const logs = await getLookupLogs(40);

        const listHtml = logs.length === 0
            ? '<div class="bdjc-empty-hint">暂无查书记录。发送消息后，无论 AI 决定“需要查”还是“跳过查询”，都会在这里留档方便核对。</div>'
            : logs.map((log) => {
                const badgeCls = log.needLookup ? 'bdjc-pill-green' : 'bdjc-pill-muted';
                const badgeText = log.needLookup ? `已查原文 · ${log.hitCount || 0} 段` : '跳过查询';
                const qText = Array.isArray(log.queries) && log.queries.length > 0 ? log.queries.join('、') : '—';
                const chText = Array.isArray(log.chapterHints) && log.chapterHints.length > 0 ? `第${log.chapterHints.join(',')}章` : '';
                const previews = Array.isArray(log.snippetsPreview) ? log.snippetsPreview : [];

                return `
                    <div class="bdjc-log-card">
                        <div class="bdjc-log-head">
                            <div>
                                <span class="bdjc-pill bdjc-pill-gold">${escapeHtml(getTriggerLabel(log.triggerType))}</span>
                                <span class="bdjc-pill ${badgeCls}">${badgeText}</span>
                                ${log.usedFallback ? '<span class="bdjc-pill">本地兜底</span>' : ''}
                                <span style="opacity:0.65; margin-left:6px;">${formatTime(log.timestamp)} · ${log.durationMs || 0}ms</span>
                            </div>
                            <span style="opacity:0.65;">${log.injectedChars ? `${log.injectedChars} 字` : '0 字'}</span>
                        </div>
                        <div><b>原因：</b>${escapeHtml(log.reason || '—')}</div>
                        ${log.needLookup ? `<div><b>检索词：</b>${escapeHtml(qText)}${chText ? ` ｜ <b>指定章：</b>${escapeHtml(chText)}` : ''}</div>` : ''}
                        ${log.error ? `<div style="color:#ff9b9b;"><b>备注/异常：</b>${escapeHtml(log.error)}</div>` : ''}
                        ${previews.length > 0 ? `
                            <details class="bdjc-log-details">
                                <summary>展开查看注入的原文片段（${previews.length} 段）</summary>
                                ${previews.map((p, i) => `
                                    <div style="margin-top:6px;">
                                        <div style="font-weight:600; font-size:0.9em;">#${i + 1}《${escapeHtml(p.bookTitle)}》· ${escapeHtml(p.chapterTitle)}（得分 ${p.score ?? '-'}）</div>
                                        <div class="bdjc-excerpt">${escapeHtml(p.excerpt)}</div>
                                    </div>
                                `).join('')}
                            </details>
                        ` : ''}
                    </div>
                `;
            }).join('');

        pane.innerHTML = `
            <div style="display:flex; justify-content:space-between; align-items:center;">
                <span style="opacity:0.8;">最近 ${logs.length} 条查书溯源记录（自动保留最新 50 条）</span>
                <div class="bdjc-btn-group">
                    <button type="button" id="bdjc-logs-refresh" class="bdjc-btn-sm"><i class="fa-solid fa-rotate"></i> 刷新</button>
                    <button type="button" id="bdjc-logs-clear" class="bdjc-btn-sm bdjc-btn-danger"><i class="fa-solid fa-trash"></i> 清空</button>
                </div>
            </div>
            <div class="bdjc-result-list">${listHtml}</div>
        `;

        pane.querySelector('#bdjc-logs-refresh').addEventListener('click', renderLogsPane);
        pane.querySelector('#bdjc-logs-clear').addEventListener('click', async () => {
            if (!window.confirm('确定清空所有查书记录吗？')) return;
            await clearLookupLogs();
            await renderLogsPane();
        });
    }

    async function renderSettingsPane() {
        const pane = modalEl.querySelector('.bdjc-tab-pane[data-pane="settings"]');
        const s = getSettings();
        const context = getContext();

        const profiles = Array.isArray(context?.extensionSettings?.connectionManager?.profiles)
            ? context.extensionSettings.connectionManager.profiles
            : [];
        const profileOptions = profiles.length === 0
            ? '<option value="">（未检测到 Connection Manager 配置档）</option>'
            : ['<option value="">— 请选择配置档 —</option>']
                .concat(profiles.map(p => `<option value="${escapeHtml(p.id)}" ${p.id === s.connectionProfileId ? 'selected' : ''}>${escapeHtml(p.name || p.id)}</option>`))
                .join('');

        pane.innerHTML = `
            <div class="bdjc-section-title">核心模式</div>
            <div class="bdjc-settings-grid">
                <div class="bdjc-field">
                    <label>检索触发模式</label>
                    <select id="bdjc-s-mode" class="text_pole">
                        <option value="${LOOKUP_MODES.AUTO}" ${s.lookupMode === LOOKUP_MODES.AUTO ? 'selected' : ''}>AI 自主判断（推荐：需要时才查）</option>
                        <option value="${LOOKUP_MODES.MANUAL}" ${s.lookupMode === LOOKUP_MODES.MANUAL ? 'selected' : ''}>仅手动切换（点输入框旁按钮才查）</option>
                        <option value="${LOOKUP_MODES.ALWAYS}" ${s.lookupMode === LOOKUP_MODES.ALWAYS ? 'selected' : ''}>每轮必查（每次发送都先查原文）</option>
                        <option value="${LOOKUP_MODES.NATIVE_TOOL}" ${s.lookupMode === LOOKUP_MODES.NATIVE_TOOL ? 'selected' : ''}>原生 Tool Calling（需模型与酒馆开启工具调用）</option>
                    </select>
                </div>
                <div class="bdjc-field">
                    <label>「先查原文再重写」按钮动作</label>
                    <select id="bdjc-s-rewrite" class="text_pole">
                        <option value="${REWRITE_ACTIONS.SWIPE}" ${s.rewriteAction === REWRITE_ACTIONS.SWIPE ? 'selected' : ''}>新增 Swipe 分支（保留旧回答方便对比）</option>
                        <option value="${REWRITE_ACTIONS.REGENERATE}" ${s.rewriteAction === REWRITE_ACTIONS.REGENERATE ? 'selected' : ''}>直接重新生成（替换当前最新楼层）</option>
                    </select>
                </div>
                <div class="bdjc-field">
                    <label class="bdjc-check-label" style="margin-top:20px;">
                        <input type="checkbox" id="bdjc-s-enabled" ${s.enabled ? 'checked' : ''} />
                        <span>启用「不懂就查」插件</span>
                    </label>
                </div>
                <div class="bdjc-field">
                    <label class="bdjc-check-label" style="margin-top:20px;">
                        <input type="checkbox" id="bdjc-s-toasts" ${s.showToasts ? 'checked' : ''} />
                        <span>显示查询状态提示（Toast）</span>
                    </label>
                </div>
            </div>

            <div class="bdjc-section-title">决策规划 API（用于判断何时查 & 生成关键词）</div>
            <div class="bdjc-settings-grid">
                <div class="bdjc-field">
                    <label>API 来源</label>
                    <select id="bdjc-s-apimode" class="text_pole">
                        <option value="${API_MODES.CURRENT_ST}" ${s.apiMode === API_MODES.CURRENT_ST ? 'selected' : ''}>${API_MODE_LABELS[API_MODES.CURRENT_ST]}</option>
                        <option value="${API_MODES.CONNECTION_PROFILE}" ${s.apiMode === API_MODES.CONNECTION_PROFILE ? 'selected' : ''}>${API_MODE_LABELS[API_MODES.CONNECTION_PROFILE]}</option>
                        <option value="${API_MODES.CUSTOM_OPENAI}" ${s.apiMode === API_MODES.CUSTOM_OPENAI ? 'selected' : ''}>${API_MODE_LABELS[API_MODES.CUSTOM_OPENAI]}</option>
                    </select>
                </div>
                <div class="bdjc-field">
                    <label>超时时间（毫秒）</label>
                    <input type="number" id="bdjc-s-timeout" class="text_pole" min="4000" max="60000" step="1000" value="${Number(s.plannerTimeoutMs) || 20000}" />
                </div>
                <div class="bdjc-field bdjc-field-full" id="bdjc-s-profile-wrap" style="display:${s.apiMode === API_MODES.CONNECTION_PROFILE ? 'flex' : 'none'};">
                    <label>选择连接配置档（可选一个便宜快速的小模型专用于查书决策）</label>
                    <select id="bdjc-s-profile" class="text_pole">${profileOptions}</select>
                </div>
                <div class="bdjc-field" id="bdjc-s-url-wrap" style="display:${s.apiMode === API_MODES.CUSTOM_OPENAI ? 'flex' : 'none'};">
                    <label>自定义 API Base URL</label>
                    <input type="text" id="bdjc-s-url" class="text_pole" placeholder="https://api.openai.com/v1" value="${escapeHtml(s.customApiUrl || '')}" />
                </div>
                <div class="bdjc-field" id="bdjc-s-key-wrap" style="display:${s.apiMode === API_MODES.CUSTOM_OPENAI ? 'flex' : 'none'};">
                    <label>API Key</label>
                    <input type="password" id="bdjc-s-key" class="text_pole" placeholder="sk-..." value="${escapeHtml(s.customApiKey || '')}" />
                </div>
                <div class="bdjc-field bdjc-field-full" id="bdjc-s-model-wrap" style="display:${s.apiMode === API_MODES.CUSTOM_OPENAI ? 'flex' : 'none'};">
                    <label>模型名称</label>
                    <input type="text" id="bdjc-s-model" class="text_pole" placeholder="如 gpt-4o-mini / gemini-2.5-flash / deepseek-chat" value="${escapeHtml(s.customApiModel || '')}" />
                </div>
            </div>
            <div style="display:flex; align-items:center; gap:10px;">
                <button type="button" id="bdjc-s-test-api" class="bdjc-btn-sm"><i class="fa-solid fa-plug"></i> 测试规划 API 连通性</button>
                <span id="bdjc-s-test-result" style="font-size:0.86em; opacity:0.85;"></span>
            </div>

            <div class="bdjc-section-title">检索与注入参数</div>
            <div class="bdjc-settings-grid">
                <div class="bdjc-field">
                    <label>每次最多注入片段数（Top-K）</label>
                    <input type="number" id="bdjc-s-topk" class="text_pole" min="1" max="10" value="${Number(s.topK) || 4}" />
                </div>
                <div class="bdjc-field">
                    <label>每段前后扩展字数</label>
                    <input type="number" id="bdjc-s-radius" class="text_pole" min="150" max="1200" step="50" value="${Number(s.snippetRadius) || 480}" />
                </div>
                <div class="bdjc-field">
                    <label>单次注入原文总字数上限</label>
                    <input type="number" id="bdjc-s-maxchars" class="text_pole" min="600" max="12000" step="200" value="${Number(s.maxInjectChars) || 3600}" />
                </div>
                <div class="bdjc-field">
                    <label>参考最近聊天条数</label>
                    <input type="number" id="bdjc-s-recent" class="text_pole" min="2" max="14" value="${Number(s.recentMessagesCount) || 6}" />
                </div>
                <div class="bdjc-field">
                    <label>注入深度（IN_CHAT Depth）</label>
                    <input type="number" id="bdjc-s-depth" class="text_pole" min="0" max="20" value="${Number(s.injectDepth) ?? 1}" />
                </div>
                <div class="bdjc-field">
                    <label>注入角色（Role）</label>
                    <select id="bdjc-s-role" class="text_pole">
                        <option value="${PROMPT_ROLES.SYSTEM}" ${Number(s.injectRole) === PROMPT_ROLES.SYSTEM ? 'selected' : ''}>System（推荐）</option>
                        <option value="${PROMPT_ROLES.USER}" ${Number(s.injectRole) === PROMPT_ROLES.USER ? 'selected' : ''}>User</option>
                    </select>
                </div>
            </div>

            <div class="bdjc-section-title">悬浮小手机深度联动（李熙妍 / 冬浦小依通用）</div>
            <div class="bdjc-settings-grid">
                <div class="bdjc-field">
                    <label class="bdjc-check-label">
                        <input type="checkbox" id="bdjc-s-phone-bridge" ${s.phoneBridgeEnabled !== false ? 'checked' : ''} />
                        <span>启用悬浮小手机深度联动（自动适配李熙妍 v3.0~v3.x 与冬浦小依 v1.x+，支持先查再回、便签、先查重写与版本切换）</span>
                    </label>
                </div>
                <div class="bdjc-field">
                    <label class="bdjc-check-label">
                        <input type="checkbox" id="bdjc-s-phone-auto" ${s.phoneAutoLookup ? 'checked' : ''} />
                        <span>小手机正常发消息时也自动判断是否查书</span>
                    </label>
                </div>
            </div>

            <div class="bdjc-settings-footer">
                <div class="bdjc-settings-footer-hint">一键恢复初始设置会将所有开关、模式、API 与检索参数重置为默认值，但<b>严格保留</b>已导入的小说 TXT 文件与角色卡绑定关系。</div>
                <button type="button" id="bdjc-s-reset" class="bdjc-btn-sm bdjc-btn-danger">
                    <i class="fa-solid fa-rotate-left"></i> 恢复初始设置（保留书库与绑定）
                </button>
            </div>
        `;

        const bindChange = (sel, handler) => {
            const el = pane.querySelector(sel);
            if (el) el.addEventListener('change', (e) => {
                handler(e.target);
                saveSettings();
                updateSendToggleState();
                updateNoteToggleState();
                updateDrawerStatus();
                refreshMessageRegenButtons();
                onSyncNativeTools?.();
                onSettingsChanged?.();
            });
        };

        bindChange('#bdjc-s-mode', (el) => { s.lookupMode = el.value; });
        bindChange('#bdjc-s-rewrite', (el) => { s.rewriteAction = el.value; });
        bindChange('#bdjc-s-enabled', (el) => { s.enabled = el.checked; });
        bindChange('#bdjc-s-toasts', (el) => { s.showToasts = el.checked; });
        bindChange('#bdjc-s-phone-bridge', (el) => { s.phoneBridgeEnabled = el.checked; });
        bindChange('#bdjc-s-phone-auto', (el) => { s.phoneAutoLookup = el.checked; });
        bindChange('#bdjc-s-timeout', (el) => { s.plannerTimeoutMs = Math.max(4000, Math.min(60000, Number(el.value) || 20000)); });
        bindChange('#bdjc-s-profile', (el) => { s.connectionProfileId = el.value; });
        bindChange('#bdjc-s-url', (el) => { s.customApiUrl = el.value.trim(); });
        bindChange('#bdjc-s-key', (el) => { s.customApiKey = el.value.trim(); });
        bindChange('#bdjc-s-model', (el) => { s.customApiModel = el.value.trim(); });
        bindChange('#bdjc-s-topk', (el) => { s.topK = Math.max(1, Math.min(10, Number(el.value) || 4)); });
        bindChange('#bdjc-s-radius', (el) => { s.snippetRadius = Math.max(150, Math.min(1200, Number(el.value) || 480)); });
        bindChange('#bdjc-s-maxchars', (el) => { s.maxInjectChars = Math.max(600, Math.min(12000, Number(el.value) || 3600)); });
        bindChange('#bdjc-s-recent', (el) => { s.recentMessagesCount = Math.max(2, Math.min(14, Number(el.value) || 6)); });
        bindChange('#bdjc-s-depth', (el) => { s.injectDepth = Math.max(0, Math.min(20, Number(el.value) || 0)); });
        bindChange('#bdjc-s-role', (el) => { s.injectRole = Number(el.value) === PROMPT_ROLES.USER ? PROMPT_ROLES.USER : PROMPT_ROLES.SYSTEM; });

        pane.querySelector('#bdjc-s-reset').addEventListener('click', async () => {
            await confirmAndResetSettings();
        });

        pane.querySelector('#bdjc-s-apimode').addEventListener('change', (e) => {
            s.apiMode = e.target.value;
            saveSettings();
            pane.querySelector('#bdjc-s-profile-wrap').style.display = s.apiMode === API_MODES.CONNECTION_PROFILE ? 'flex' : 'none';
            pane.querySelector('#bdjc-s-url-wrap').style.display = s.apiMode === API_MODES.CUSTOM_OPENAI ? 'flex' : 'none';
            pane.querySelector('#bdjc-s-key-wrap').style.display = s.apiMode === API_MODES.CUSTOM_OPENAI ? 'flex' : 'none';
            pane.querySelector('#bdjc-s-model-wrap').style.display = s.apiMode === API_MODES.CUSTOM_OPENAI ? 'flex' : 'none';
        });

        pane.querySelector('#bdjc-s-test-api').addEventListener('click', async () => {
            const resEl = pane.querySelector('#bdjc-s-test-result');
            resEl.style.color = '';
            resEl.textContent = '正在测试连通性…';
            const t0 = Date.now();
            try {
                const resp = await callPlannerLLM({
                    systemPrompt: '只输出一个合法 JSON：{"need_lookup": false, "reason": "连通测试成功", "queries": [], "chapter_hints": []}',
                    userPrompt: '连通性测试，请返回 JSON。',
                    settings: s,
                });
                const ms = Date.now() - t0;
                resEl.style.color = '#7ee2a8';
                resEl.textContent = `连通成功（${resp.source} · ${ms}ms）`;
            } catch (err) {
                resEl.style.color = '#ff9b9b';
                resEl.textContent = `失败：${err?.message || err}`;
            }
        });
    }

    return {
        init: async () => {
            await refreshBooksMetaCache();
            mountSendToggleButton();
            mountNoteToggleButton();
            mountExtensionsMenuItem();
            mountExtensionsDrawer();
            bindChatDelegatedHandlers();
            refreshMessageRegenButtons();
        },
        openModal,
        closeModal,
        refreshBooksMetaCache,
        getActiveBooksCount: () => getActiveMetaInfo().bookIds.length,
        updateSendToggleState,
        updateNoteToggleState,
        updateDrawerStatus,
        refreshMessageRegenButtons,
        mountSendToggleButton,
        mountNoteToggleButton,
        mountExtensionsMenuItem,
        mountExtensionsDrawer,
    };
}
