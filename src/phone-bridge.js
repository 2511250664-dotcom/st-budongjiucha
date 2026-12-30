/**
 * Universal deep integration bridge for floating mini-phones:
 * - 李熙妍的悬浮小手机 (`#ah-phone-host` legacy Shadow DOM & `[id^="ah-phone-"][id$="-host"]` Direct DOM `.ahp-*`)
 * - 冬浦小依的悬浮小手机 (`#tk-phone-host` legacy & `[id^="tk-phone-"][id$="-host"]` Direct DOM `.tkp-*`)
 * Zero modifications to character cards or phone scripts!
 *
 * Capabilities:
 * - Auto-discovers host containers across version upgrades (no hardcoded version IDs).
 * - Works seamlessly on both Shadow DOM and Direct DOM (`<html>` mount) phones.
 * - Enforces strict Simplified Chinese output lock & foreign-history self-correction.
 * - Supports Koyori group chat (`🎀 辣妹三人组`) dual-line parsing and single-speaker rewrite.
 * - Injects a compact control strip above the phone chat input:
 *   「📖 本次先查」 + 「📝 便签」 + 「📚 书本数」.
 * - Injects action controls right under the latest AI reply bubble:
 *   「📖 先查再重写」 + 「📝 便签」 + version switcher (`‹ 2/2 ›`).
 * - Persists rewritten versions and bridge-sent messages into localStorage AND syncs
 *   into native phone store + live MVU (`Mvu.replaceMvuData`).
 */

import {
    EXT_DISPLAY_NAME,
    HEEYEON_PHONE_MODEL_KEY,
    KOYORI_PHONE_MODEL_KEY,
    KOYORI_PHONE_STORE_PREFIX,
    LOOKUP_MODES,
    NOTE_SCOPES,
    PHONE_HOST_SELECTORS,
    PHONE_SENT_LOG_KEY,
    PHONE_STORE_PREFIX,
    PHONE_VERSIONS_KEY,
} from './constants.js';
import { callChatCompletionDirect } from './llm-client.js';
import {
    runSmartLookup,
    sanitizeForTemplateEngines,
} from './lookup-engine.js';

const STYLE_ATTR = 'data-bdjc-phone-style';

const HEEYEON_FALLBACK_CONTACTS = [
    { id: 'seolha', name: '雪荷', badge: '挚友', persona: '李熙妍大学同学兼最好的朋友，性格外向热心、爱喝酒却总丢手机（曾在冰箱和长凳找回）。结局线在可爱咖啡馆打工，经常强硬关心熙妍吃饭与手腕。回复口语自然、带点关切吐槽。' },
    { id: 'partner', name: '前搭档', badge: '同事', persona: '李熙妍公司里曾经合作过的前同事/搭档，说话客气务实，常抱怨组长和加班。' },
    { id: 'taejun', name: '泰俊', badge: '上司', persona: '部门里的部长/上司，圆滑现实、典型韩企职场口吻，经常催方案改稿或问出勤。' },
    { id: 'landlord', name: '单间房东', badge: '房东', persona: '热心的中年房东大叔/阿姨，说话朴实唠叨，常提醒交管理费、带泡菜或红参给熙妍。' },
    { id: 'sooyeon', name: '秀妍警官', badge: '警官', persona: '女性青少年科的年轻女警，比熙妍小三岁，性子急、正义感强，工作上经常被搭档敲打但非常认真负责。' },
    { id: 'rehab', name: '戒毒咨询师', badge: '随访', persona: '强制戒毒中心的温和专业咨询师，提醒复诊时间、作息、情绪记录与戒断照护。' },
    { id: 'inha', name: '姜仁河', badge: '熟人', persona: '邻组企划设计前辈，平时在公司里亲切爱笑，总爱叫「熙妍啊」自称姐姐，骨子里占有欲很强。若处于服刑或案发后不可联络阶段，会提示无法直接收发消息。' },
];

const KOYORI_FALLBACK_CONTACTS = [
    {
        id: 'group_gyaru',
        name: '辣妹三人组 (3)',
        badge: '群聊',
        isGroup: true,
        persona: '这是冬浦小依、间山桃果、盐谷结乃三人的高中闺蜜LINE群。请一次性回复两句分别来自「桃果」和「结乃」的群消息（格式严格用两行：`桃果：...` 和 `结乃：...`）。桃果高挑金发、画R18同人漫、满嘴黄段子和离谱比喻但超仗义护短；结乃天然呆巨乳温柔辣妹、爱喊小依“小依依”、负责可爱打圆场和安利甜食/帅哥。',
    },
    { id: 'momoka', name: '间山桃果', badge: '挚友', persona: '冬浦小依的高中挚友，齐肩金发高挑巨乳美少女，画硬派同人R18漫画，跑酷级体能，嘴炮无敌爱开AV女优和胸围玩笑，但直觉敏锐极其护短。说话跳跃轻快、充满吐槽能量。' },
    { id: 'yuno', name: '盐谷结乃', badge: '挚友', persona: '冬浦小依的高中挚友，身材火辣的天然呆温柔系辣妹，总是亲昵叫小依“小依依”，喜欢撒娇拥抱、聊甜点、内衣和同班男生田中的青涩恋爱。' },
    { id: 'seiya', name: '诚也先生', badge: '监护人', persona: '冬浦诚也（有时被译作正也），在动画制作公司上班的继父/监护人，母亲依爱病逝前收养了小依。平时粗线条、常住女友那里只打生活费，但关心小依会说些离谱直男常识。' },
    { id: 'sakina', name: '富海咲那', badge: '青梅', blockable: true, persona: '冬浦小依小学时期的青梅竹马，过去互相喜欢却因误会和初中霸凌风波闹掰疏远。性格骄傲别扭、容易嘴硬发火，心里却一直放不下小依。若处于高中切断旧交阶段，会显示“已拉黑”状态直到玩家手动解除。' },
    { id: 'minase', name: '水濑真', badge: '旧书店', persona: '同校同学，小学曾被小依欺负过，目前在邻县亲戚爷爷的昭和古书店打工。性格有些迟钝执着、直球温和，对小依怀有近乎大型犬般的信任与好感。仅在玩家主动发消息时回应。' },
    { id: 'nishino', name: '西野同学', badge: '同班', persona: '高一C班高个子男生，坐小依附近，其实悄悄暗恋小依。收到小依消息会表面装镇定、内心慌张过度解读，偶尔有点憨直纯情。' },
];

// ─── Phone Adapters Registry (Version-Agnostic) ──────────────────────────────

function buildSelectorsByPrefix(prefix, { hasSender = false } = {}) {
    const p = prefix || '';
    return {
        prefix: p,
        panelOpen: `.${p}panel.${p}open`,
        chatBox: `.${p}chat-box`,
        inputRow: `.${p}chat-input-row`,
        msg: `.${p}msg`,
        msgMeClass: `${p}me`,
        msgThemClass: `${p}them`,
        msgTimeClass: `${p}msg-time`,
        msgSenderClass: hasSender ? `${p}msg-sender` : '',
        contactStripPill: `.${p}contact-strip .${p}c-pill`,
        activeClass: `${p}active`,
        sub: `.${p}sub`,
        sendBtn: `button.${p}gold`,
        input: `input.${p}inp`,
        toast: `.${p}toast`,
        toastErrClass: `${p}err`,
        fab: `.${p}fab`,
        hiddenClass: `${p}hidden`,
    };
}

export const PHONE_ADAPTERS = Object.freeze({
    heeyeon: Object.freeze({
        id: 'heeyeon',
        displayName: '李熙妍小手机',
        workTitle: '《啊，搞砸了》',
        protagonistName: '李熙妍',
        storePrefix: PHONE_STORE_PREFIX,
        modelStorageKey: HEEYEON_PHONE_MODEL_KEY,
        hostSelector: PHONE_HOST_SELECTORS.heeyeon,
        fallbackContacts: HEEYEON_FALLBACK_CONTACTS,
        resolveSelectors: (root) => {
            const p = root?.querySelector?.('.ahp-panel') ? 'ahp-' : '';
            return buildSelectorsByPrefix(p, { hasSender: false });
        },
        extractWorldLine: (mvuStat) => {
            const world = mvuStat?.['世界'] || {};
            return [
                world['路线'] || '案前日常线',
                world['阶段'] || '',
                world['当前时间'] || '',
                world['当前地点'] ? `地点：${world['当前地点']}` : '',
            ].filter(Boolean).join(' / ');
        },
        syncMvu: async (contact, userText, replyText, isRewrite = false) => {
            if (typeof globalThis.Mvu?.getMvuData !== 'function' || typeof globalThis.Mvu?.replaceMvuData !== 'function') {
                return false;
            }
            const md = globalThis.Mvu.getMvuData({ type: 'message', message_id: 'latest' });
            if (!md?.stat_data || !md.stat_data['李熙妍'] || !md.stat_data['手机']) {
                return false;
            }
            const next = JSON.parse(JSON.stringify(md));
            const sd = next.stat_data;
            if (!sd['手机']) sd['手机'] = {};
            if (!sd['人际关系'] || typeof sd['人际关系'] !== 'object') sd['人际关系'] = {};
            if (!sd['外部动向'] || typeof sd['外部动向'] !== 'object') sd['外部动向'] = {};
            if (!Array.isArray(sd['系统日志'])) sd['系统日志'] = [];

            const shortUser = String(userText || '').slice(0, 26);
            const shortReply = String(replyText || '').slice(0, 32);
            const logLine = isRewrite
                ? `【小手机聊天·查原文重写】李熙妍给「${contact.name}」发消息：“${shortUser}”；对方回复：“${shortReply}”`
                : `【小手机聊天】李熙妍给「${contact.name}」发消息：“${shortUser}”；对方回复：“${shortReply}”`;

            sd['手机']['最近动态'] = `与${contact.name}聊了天：“${shortReply}”`;
            sd['手机']['未读消息'] = 0;
            sd['外部动向'][contact.name] = `刚与熙妍发消息：“${shortReply}”`;
            if (!sd['人际关系'][contact.name]) {
                sd['人际关系'][contact.name] = `${contact.badge || '熟人'} · 刚在线联系`;
            }

            if (isRewrite) {
                const lastLogIdx = sd['系统日志'].findLastIndex(x => typeof x === 'string' && x.includes(`「${contact.name}」`));
                if (lastLogIdx !== -1 && lastLogIdx >= sd['系统日志'].length - 2) {
                    sd['系统日志'][lastLogIdx] = logLine;
                } else {
                    sd['系统日志'].push(logLine);
                }
            } else {
                sd['系统日志'].push(logLine);
            }
            if (sd['系统日志'].length > 6) {
                sd['系统日志'] = sd['系统日志'].slice(-6);
            }
            await globalThis.Mvu.replaceMvuData(next, { type: 'message', message_id: 'latest' });
            return true;
        },
    }),

    koyori: Object.freeze({
        id: 'koyori',
        displayName: '小依小手机',
        workTitle: '《TS娘和咒语》',
        protagonistName: '冬浦小依',
        storePrefix: KOYORI_PHONE_STORE_PREFIX,
        modelStorageKey: KOYORI_PHONE_MODEL_KEY,
        hostSelector: PHONE_HOST_SELECTORS.koyori,
        fallbackContacts: KOYORI_FALLBACK_CONTACTS,
        resolveSelectors: (root) => {
            const p = root?.querySelector?.('.tkp-panel') ? 'tkp-' : '';
            return buildSelectorsByPrefix(p, { hasSender: true });
        },
        extractWorldLine: (mvuStat) => {
            const tm = mvuStat?.['时空'] || {};
            return [
                tm['时间线'] || '高中辣妹日常线',
                tm['阶段'] || '',
                tm['当前时间'] || '',
                tm['当前地点'] ? `地点：${tm['当前地点']}` : '',
            ].filter(Boolean).join(' / ');
        },
        syncMvu: async (contact, userText, replyText, isRewrite = false) => {
            if (typeof globalThis.Mvu?.getMvuData !== 'function' || typeof globalThis.Mvu?.replaceMvuData !== 'function') {
                return false;
            }
            const md = globalThis.Mvu.getMvuData({ type: 'message', message_id: 'latest' });
            if (!md?.stat_data || !md.stat_data['冬浦小依'] || !md.stat_data['手机']) {
                return false;
            }
            const next = JSON.parse(JSON.stringify(md));
            const sd = next.stat_data;
            if (!sd['手机']) sd['手机'] = {};
            if (!sd['人际关系'] || typeof sd['人际关系'] !== 'object') sd['人际关系'] = {};
            if (!sd['外部动向'] || typeof sd['外部动向'] !== 'object') sd['外部动向'] = {};
            if (!Array.isArray(sd['系统日志'])) sd['系统日志'] = [];

            const shortUser = String(userText || '').slice(0, 26);
            const shortReply = String(replyText || '').replace(/\n/g, ' / ').slice(0, 38);
            const logLine = isRewrite
                ? `【小依LINE·查原文重写】冬浦小依给「${contact.name}」发：“${shortUser}”；回复：“${shortReply}”`
                : `【小依LINE】冬浦小依给「${contact.name}」发：“${shortUser}”；回复：“${shortReply}”`;

            sd['手机']['最近动态'] = `${contact.name}：“${shortReply}”`;
            sd['手机']['未读消息'] = 0;
            if (!isRewrite) {
                sd['手机']['电量'] = Math.max(0, (Number(sd['手机']['电量']) || 80) - 1);
            }
            sd['外部动向'][contact.name] = `刚与小依 LINE 互动：“${shortReply}”`;
            if (!contact.isGroup && !sd['人际关系'][contact.name]) {
                sd['人际关系'][contact.name] = `${contact.badge || '熟人'} · 刚通过 LINE 联络`;
            }

            if (isRewrite) {
                const lastLogIdx = sd['系统日志'].findLastIndex(x => typeof x === 'string' && x.includes(`「${contact.name}」`));
                if (lastLogIdx !== -1 && lastLogIdx >= sd['系统日志'].length - 2) {
                    sd['系统日志'][lastLogIdx] = logLine;
                } else {
                    sd['系统日志'].push(logLine);
                }
            } else {
                sd['系统日志'].push(logLine);
            }
            if (sd['系统日志'].length > 6) {
                sd['系统日志'] = sd['系统日志'].slice(-6);
            }
            await globalThis.Mvu.replaceMvuData(next, { type: 'message', message_id: 'latest' });
            return true;
        },
    }),
});

/**
 * Discover and select the active mini-phone host across all registered adapters.
 * Priority: open panel > visible FAB > last matched host node.
 * @param {Document} doc
 * @returns {{ adapter: object, host: Element, root: ShadowRoot|Element, isShadow: boolean, sel: object }|null}
 */
export function selectActivePhoneHost(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return null;
    const candidates = [];
    for (const adapter of Object.values(PHONE_ADAPTERS)) {
        let nodes = [];
        try {
            nodes = Array.from(doc.querySelectorAll(adapter.hostSelector));
        } catch {
            nodes = [];
        }
        for (const host of nodes) {
            const isShadow = Boolean(host?.shadowRoot);
            const root = isShadow ? host.shadowRoot : host;
            const sel = adapter.resolveSelectors(root);
            const isOpen = Boolean(root?.querySelector?.(sel.panelOpen));
            const fab = root?.querySelector?.(sel.fab) || null;
            const fabVisible = Boolean(fab && !fab.classList?.contains?.(sel.hiddenClass));
            candidates.push({ adapter, host, root, isShadow, sel, isOpen, fabVisible });
        }
    }
    if (candidates.length === 0) return null;

    const openList = candidates.filter(c => c.isOpen);
    if (openList.length > 0) return openList[openList.length - 1];

    const visibleList = candidates.filter(c => c.fabVisible);
    if (visibleList.length > 0) return visibleList[visibleList.length - 1];

    return candidates[candidates.length - 1];
}

const OWN_BRIDGE_SELECTOR = '.bdjc-p-bar, .bdjc-p-note-box, .bdjc-p-msg-actions, .bdjc-p-extra-msg, [data-bdjc-phone-style]';

/**
 * Determine whether a DOM node belongs to bridge-injected UI chrome.
 * @param {any} node
 * @returns {boolean}
 */
export function isOwnBridgeNode(node) {
    if (!node) return false;
    let cur = node;
    if (cur.nodeType === 3) cur = cur.parentElement || cur.parentNode;
    while (cur && cur.nodeType === 1) {
        if (typeof cur.matches === 'function') {
            try {
                if (cur.matches(OWN_BRIDGE_SELECTOR)) return true;
            } catch {
                // ignore selector error
            }
        } else {
            if (typeof cur.hasAttribute === 'function' && cur.hasAttribute(STYLE_ATTR)) return true;
            const cls = String(cur.className || '');
            if (/\bbdj[c]-p-(?:bar|note-box|msg-actions|extra-msg)\b/.test(cls)) return true;
        }
        cur = cur.parentElement || cur.parentNode;
    }
    return false;
}

/**
 * Return true if every MutationRecord in the batch was solely caused by bridge-owned UI nodes.
 * @param {Array<MutationRecord>} mutations
 * @returns {boolean}
 */
export function isOnlyOwnBridgeMutations(mutations) {
    if (!Array.isArray(mutations) || mutations.length === 0) return true;
    for (const m of mutations) {
        if (!m) continue;
        if (isOwnBridgeNode(m.target)) continue;
        const added = m.addedNodes ? Array.from(m.addedNodes) : [];
        const removed = m.removedNodes ? Array.from(m.removedNodes) : [];
        if (m.type === 'childList' && (added.length > 0 || removed.length > 0)) {
            const allOwn = added.every(isOwnBridgeNode) && removed.every(isOwnBridgeNode);
            if (allOwn) continue;
        }
        return false;
    }
    return true;
}

// ─── Pure Helper Exports (Unit-Testable in Node) ─────────────────────────────

function stripMidDots(s) {
    return String(s ?? '').replace(/([\u4e00-\u9fa5])[·‧•∙・]+(?=[\u4e00-\u9fa5])/g, '$1');
}

/**
 * Clean AI SMS output to match mini-phone style and limits.
 * @param {string} raw
 * @returns {string}
 */
export function cleanPhoneSmsReply(raw) {
    let text = String(raw || '');
    text = text.replace(/<(?:thought|thinking|mimi_thought|mimi_thinking|planning|reasoning|build|think|erii_draft|erii_theater|erii_memo|erii_whisper|scene_card|disclaimer)[\s\S]*?<\/(?:thought|thinking|mimi_thought|mimi_thinking|planning|reasoning|build|think|erii_draft|erii_theater|erii_memo|erii_whisper|scene_card|disclaimer)>/gi, '');
    text = text.replace(/<UpdateVariable[\s\S]*?<\/UpdateVariable>/gi, '');
    text = text.replace(/<StatusPlaceHolder[^>]*\/?>/gi, '');
    text = text.replace(/<novel_reference[\s\S]*?<\/novel_reference>/gi, '');
    text = text.replace(/<bdjc_note[\s\S]*?<\/bdjc_note>/gi, '');
    text = text.replace(/<\/?(?:content|options)>/gi, '');
    text = text.replace(/```[\s\S]*?```/g, '');
    text = stripMidDots(text).replace(/^[\s"“「]+|[\s"”」]+$/g, '').trim();
    if (text.length > 180) {
        text = `${text.slice(0, 178)}…`;
    }
    return text || '嗯，我看到了。晚点再聊。';
}

/**
 * Parse Koyori group chat reply (`桃果：...\n结乃：...`) into individual messages.
 * @param {string} rawReply
 * @returns {Array<{ sender: string, text: string }>}
 */
export function parseKoyoriGroupReply(rawReply) {
    const clean = String(rawReply || '').trim();
    if (!clean) return [{ sender: '桃果', text: '嗯，看到了！晚点细说。' }];
    const lines = clean.split('\n').map(s => s.trim()).filter(Boolean);
    const parsed = [];
    for (const line of lines) {
        const m = line.match(/^(桃果|间山桃果|结乃|盐谷结乃|塩谷结乃)[：:]\s*(.+)$/);
        if (m) {
            parsed.push({
                sender: m[1].includes('桃') ? '桃果' : '结乃',
                text: m[2].trim(),
            });
        }
    }
    if (parsed.length > 0) return parsed;
    return [{ sender: '桃果', text: clean }];
}

/**
 * Deterministic short fingerprint for message text matching.
 * @param {string} text
 * @returns {string}
 */
export function computeMsgFingerprint(text) {
    const str = String(text || '').replace(/\s+/g, ' ').trim();
    let hash = 2166136261;
    for (let i = 0; i < str.length; i++) {
        hash ^= str.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
    }
    return `${str.length}_${(hash >>> 0).toString(36)}`;
}

/**
 * Build OpenAI-format chat completion messages for a mini-phone SMS reply or rewrite.
 * Includes strict Simplified Chinese output lock and foreign-history self-correction.
 * @param {object} params
 * @param {object} params.contact
 * @param {Array<{ from: string, text: string, sender?: string }>} params.history
 * @param {object} [params.stat]
 * @param {string} [params.novelReference='']
 * @param {string} [params.stickyNoteText='']
 * @param {boolean} [params.isRewrite=false]
 * @param {string} [params.previousReply='']
 * @param {'heeyeon'|'koyori'} [params.adapterId='heeyeon']
 * @param {string} [params.rewriteSpeaker='']
 * @returns {Array<{ role: string, content: string }>}
 */
export function buildPhoneSmsMessages({
    contact,
    history,
    stat = null,
    novelReference = '',
    stickyNoteText = '',
    isRewrite = false,
    previousReply = '',
    adapterId = 'heeyeon',
    rewriteSpeaker = '',
}) {
    const isKoyori = adapterId === 'koyori';
    const adapter = isKoyori ? PHONE_ADAPTERS.koyori : PHONE_ADAPTERS.heeyeon;
    const world = stat?.world || {};
    const routeLine = stat?.worldLine || [
        world['路线'] || world['时间线'] || (isKoyori ? '高中辣妹日常线' : '案前日常线'),
        world['阶段'] || '',
        world['当前时间'] || '',
        world['当前地点'] ? `地点：${world['当前地点']}` : '',
    ].filter(Boolean).join(' / ');

    const systemParts = [];
    if (isKoyori) {
        systemParts.push(`【手机短消息模式·覆盖长篇与绘梨衣格式要求】你正在扮演${adapter.workTitle}里的「${contact?.name || '对方'}」。`);
        if (contact?.persona) systemParts.push(`人设：${contact.persona}`);
        systemParts.push(`当前时间线：${routeLine}`);
        systemParts.push('【语言硬性要求】你必须全程使用自然、地道的简体中文口语回复，严禁输出日语（假名/日文原文）、英语或任何外语；即使上方历史聊天记录里曾出现过日语或其他外语，本轮也必须强制改为纯简体中文回复！');
        if (isRewrite && contact?.isGroup && rewriteSpeaker) {
            systemParts.push(`【群聊单条重写】请只重新生成「${rewriteSpeaker}」这一条回复正文，不要输出另一位群成员的发言，也不要在开头重复带「${rewriteSpeaker}：」前缀。`);
        } else if (!isRewrite && contact?.isGroup) {
            systemParts.push('请严格用两行分别输出「桃果：……」和「结乃：……」两条纯简体中文短口语回复（总计 12~90 字以内）。');
        } else {
            systemParts.push('请仅输出自然的简体中文手机短口语回复（1~2 句，总计 12~90 字以内）。');
        }
        systemParts.push('不要长篇旁白、不要草稿本、不要输出任何 XML 标签、状态栏、免责声明或思考块。');
    } else {
        systemParts.push(`【手机短消息模式·覆盖长篇要求】你正在扮演${adapter.workTitle}里的「${contact?.name || '对方'}」。`);
        if (contact?.persona) systemParts.push(`人设：${contact.persona}`);
        systemParts.push(`当前时间线：${routeLine}`);
        systemParts.push('【语言硬性要求】你必须全程使用自然、地道的简体中文口语回复，严禁输出韩语（谚文）、英语或任何外语原文；即使上方历史聊天记录里曾出现过韩语或其他外语，本轮也必须强制改为纯简体中文回复！');
        systemParts.push('请仅回复 1~3 句自然的简体中文手机聊天短口语（总计 12~90 字以内），像发微信一样自然。');
        systemParts.push('不要长篇旁白、不要动作描写堆砌、不要输出任何 XML 标签、状态栏或思考块。');
    }

    if (novelReference) {
        systemParts.push('');
        systemParts.push(sanitizeForTemplateEngines(novelReference));
    }

    const cleanNote = sanitizeForTemplateEngines(String(stickyNoteText || '').trim());
    if (cleanNote) {
        systemParts.push('');
        systemParts.push(`<bdjc_note source="小手机便签">\n用户在便签中补充了本次回复要求（请优先兼顾且自然贴合人设）：\n${cleanNote}\n</bdjc_note>`);
    }

    const historyLines = (Array.isArray(history) ? history : [])
        .slice(-10)
        .map(m => `${m.from === 'me' ? adapter.protagonistName : (m.sender || contact?.name || '对方')}：${m.text}`)
        .join('\n');

    const userParts = [
        '最近聊天记录：',
        historyLines || '（暂无记录）',
    ];

    if (isRewrite && previousReply) {
        userParts.push('');
        userParts.push(`上一版不满意的回复：「${previousReply}」`);
        userParts.push('请结合上面检索到的原文参考与用户便签（如有），修正偏差或遗漏，重新生成一条更贴合原作人设与细节的简体中文短消息回复。');
    }

    userParts.push('');
    if (isKoyori) {
        if (isRewrite && contact?.isGroup && rewriteSpeaker) {
            userParts.push(`请务必直接用纯简体中文输出「${rewriteSpeaker}」的这一条短消息回复正文（严禁使用日语，不要带名字前缀）：`);
        } else {
            userParts.push('请务必直接用纯简体中文输出回复正文（严禁使用日语）：');
        }
    } else {
        userParts.push(`请务必直接用纯简体中文输出「${contact?.name || '对方'}」的下一句短消息回复正文（严禁使用韩语）：`);
    }

    return [
        { role: 'system', content: systemParts.filter(Boolean).join('\n') },
        { role: 'user', content: userParts.join('\n') },
    ];
}

// ─── Storage & DOM Helpers ───────────────────────────────────────────────────

function readJsonStorage(key, fallback) {
    try {
        const raw = globalThis.localStorage?.getItem(key);
        if (raw) {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object') return parsed;
        }
    } catch {
        // ignore storage errors
    }
    return fallback;
}

function writeJsonStorage(key, value) {
    try {
        globalThis.localStorage?.setItem(key, JSON.stringify(value));
    } catch {
        // ignore storage errors
    }
}

function nowShort() {
    const d = new Date();
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

function escapeHtml(s) {
    return String(s ?? '').replace(/[&<>"']/g, ch => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;',
    }[ch]));
}

// ─── Main Bridge Factory ─────────────────────────────────────────────────────

/**
 * Create the universal floating mini-phone deep integration bridge.
 * @param {object} deps
 */
export function createPhoneBridge(deps) {
    const {
        getContext,
        getSettings,
        saveSettings,
        loadActiveBooksFull,
        getActiveBooksCount,
        searchIndex,
        onOpenModal,
        onLogAdded,
        onStatusUpdate,
    } = deps;

    let docObserver = null;
    let hostObserver = null;
    let activeTarget = null; // { adapter, host, root, isShadow, sel }
    let rafPending = false;
    let isPatching = false;
    let isGeneratingPhone = false;
    let phoneForceOnce = false;
    let noteBoxOpen = false;
    let phoneNoteScope = NOTE_SCOPES.ONCE;
    let phoneNoteText = '';

    function readCardPhoneModel(adapter) {
        try {
            const key = adapter?.modelStorageKey;
            if (!key) return '';
            return String(globalThis.localStorage?.getItem(key) || '').trim();
        } catch {
            return '';
        }
    }

    // ─── Phone State & MVU Helpers ───────────────────────────────────────────

    function getPhoneChatKey(adapter) {
        const ctx = getContext();
        const prefix = adapter?.storePrefix || PHONE_STORE_PREFIX;
        if (ctx && (ctx.chatId || ctx.characterId !== undefined)) {
            return prefix + String(ctx.chatId || `char_${ctx.characterId}`);
        }
        return `${prefix}default`;
    }

    function readPhoneStore(chatKey, adapter) {
        const fallback = adapter?.fallbackContacts || HEEYEON_FALLBACK_CONTACTS;
        const data = readJsonStorage(chatKey, null);
        if (data && typeof data === 'object') {
            return {
                ...data,
                contacts: Array.isArray(data.contacts) && data.contacts.length ? data.contacts : fallback,
                messages: data.messages && typeof data.messages === 'object' ? data.messages : {},
            };
        }
        return {
            contacts: fallback,
            messages: {},
        };
    }

    function savePhoneStore(chatKey, store) {
        writeJsonStorage(chatKey, store);
    }

    function getVersionsMap() {
        return readJsonStorage(PHONE_VERSIONS_KEY, {});
    }

    function saveVersionsMap(map) {
        writeJsonStorage(PHONE_VERSIONS_KEY, map);
    }

    function getSentLogMap() {
        return readJsonStorage(PHONE_SENT_LOG_KEY, {});
    }

    function saveSentLogMap(map) {
        writeJsonStorage(PHONE_SENT_LOG_KEY, map);
    }

    function makeVersionKey(chatKey, contactId, msgIdx, origText) {
        return `${chatKey}::${contactId}::${msgIdx}::${computeMsgFingerprint(origText)}`;
    }

    function readLatestMvuStat() {
        try {
            if (typeof globalThis.Mvu?.getMvuData === 'function') {
                const md = globalThis.Mvu.getMvuData({ type: 'message', message_id: 'latest' });
                if (md?.stat_data && typeof md.stat_data === 'object') {
                    return md.stat_data;
                }
            }
        } catch {
            // fallback below
        }
        try {
            const ctx = getContext();
            const chat = Array.isArray(ctx?.chat) ? ctx.chat : [];
            for (let i = chat.length - 1; i >= 0; i--) {
                const m = chat[i];
                const sd = m?.variables?.[m.swipe_id ?? 0]?.stat_data;
                if (sd && typeof sd === 'object') return sd;
            }
        } catch {
            // ignore
        }
        return null;
    }

    async function syncPhoneReplyToMvu(adapter, contact, userText, replyText, isRewrite = false) {
        try {
            return await adapter.syncMvu(contact, userText, replyText, isRewrite);
        } catch (err) {
            console.warn(`[不懂就查] 同步${adapter?.displayName || '小手机'}回复到 MVU 失败:`, err);
            return false;
        }
    }

    function detectActiveContact(panel, store, adapter, sel) {
        const contacts = Array.isArray(store?.contacts) && store.contacts.length
            ? store.contacts
            : (adapter?.fallbackContacts || HEEYEON_FALLBACK_CONTACTS);
        const pills = Array.from(panel.querySelectorAll(sel.contactStripPill))
            .filter(el => !String(el.textContent || '').trim().startsWith('+ 新联系人'));
        const activeIdx = pills.findIndex(el => el.classList.contains(sel.activeClass));
        if (activeIdx >= 0 && activeIdx < contacts.length) {
            return contacts[activeIdx];
        }
        const subEl = panel.querySelector(sel.sub);
        const subText = String(subEl?.textContent || '').trim();
        const m = subText.match(/^(?:当前对象：)?([^（(·]+)[（(]/);
        if (m && m[1]) {
            const name = m[1].trim();
            const found = contacts.find(c => c.name === name);
            if (found) return found;
        }
        return contacts[0];
    }

    function showPhoneToast(target, msg, isErr = false) {
        const { root, sel } = target || {};
        const toastEl = root?.querySelector?.(sel?.toast || '.toast');
        if (toastEl) {
            toastEl.textContent = msg;
            toastEl.className = `${sel.prefix}toast${isErr ? ` ${sel.toastErrClass}` : ''}`;
            toastEl.style.display = 'block';
            clearTimeout(showPhoneToast._t);
            showPhoneToast._t = setTimeout(() => { toastEl.style.display = 'none'; }, 3400);
        } else if (globalThis.toastr) {
            if (isErr) toastr.error(msg, `${EXT_DISPLAY_NAME} · 小手机`);
            else toastr.info(msg, `${EXT_DISPLAY_NAME} · 小手机`);
        }
    }

    function getActivePhoneNoteText() {
        const localNote = String(phoneNoteText || '').trim();
        if (localNote) return localNote;
        const s = getSettings();
        if (s?.stickyNoteEnabled && String(s.stickyNoteText || '').trim()) {
            return String(s.stickyNoteText).trim();
        }
        return '';
    }

    function consumePhoneNoteIfOnce() {
        if (phoneNoteText && phoneNoteText.trim()) {
            const captured = phoneNoteText.trim();
            if (phoneNoteScope === NOTE_SCOPES.ONCE) {
                phoneNoteText = '';
            }
            return captured;
        }
        const s = getSettings();
        if (s?.stickyNoteEnabled && String(s.stickyNoteText || '').trim()) {
            const captured = String(s.stickyNoteText).trim();
            if (s.stickyNoteScope === NOTE_SCOPES.ONCE) {
                s.stickyNoteText = '';
                s.stickyNoteEnabled = false;
                saveSettings?.();
            }
            return captured;
        }
        return '';
    }

    // ─── Style Injection (Shadow DOM & Direct DOM Safe) ──────────────────────

    function buildBridgeCss(scopePrefix, imp) {
        const s = scopePrefix || '';
        const i = imp ? ' !important' : '';
        return `
            ${s}.bdjc-p-bar {
                display: flex${i};
                align-items: center${i};
                gap: 5px${i};
                padding: 4px 2px 2px${i};
                margin: 0${i};
                flex-shrink: 0${i};
                flex-wrap: wrap${i};
                box-sizing: border-box${i};
            }
            ${s}.bdjc-p-pill {
                border: 1px solid rgba(255, 255, 255, 0.16)${i};
                background: rgba(255, 255, 255, 0.06)${i};
                color: #dfd6ca${i};
                border-radius: 999px${i};
                padding: 3px 8px${i};
                margin: 0${i};
                min-height: 24px${i};
                width: auto${i};
                font-size: 10.5px${i};
                line-height: 1.25${i};
                font-family: inherit${i};
                cursor: pointer${i};
                display: inline-flex${i};
                align-items: center${i};
                gap: 4px${i};
                white-space: nowrap${i};
                box-sizing: border-box${i};
                touch-action: manipulation${i};
                transition: border-color 0.15s ease, background 0.15s ease, color 0.15s ease;
            }
            ${s}.bdjc-p-pill:hover {
                border-color: rgba(226, 168, 87, 0.6)${i};
                color: #f8e2b5${i};
            }
            ${s}.bdjc-p-pill.armed {
                background: rgba(226, 168, 87, 0.26)${i};
                border-color: rgba(226, 168, 87, 0.88)${i};
                color: #ffdf9a${i};
                font-weight: 700${i};
            }
            ${s}.bdjc-p-pill.has-note {
                background: rgba(126, 226, 168, 0.18)${i};
                border-color: rgba(126, 226, 168, 0.7)${i};
                color: #a9f0c6${i};
            }
            ${s}.bdjc-p-pill.muted {
                opacity: 0.78${i};
                margin-left: auto${i};
            }
            ${s}.bdjc-p-pill:disabled {
                opacity: 0.45${i};
                cursor: not-allowed${i};
            }
            ${s}.bdjc-p-note-box {
                display: none${i};
                flex-direction: column${i};
                gap: 5px${i};
                padding: 7px 8px${i};
                margin: 0${i};
                border-radius: 10px${i};
                background: rgba(24, 22, 28, 0.96)${i};
                border: 1px solid rgba(226, 168, 87, 0.45)${i};
                flex-shrink: 0${i};
                box-sizing: border-box${i};
            }
            ${s}.bdjc-p-note-box.open {
                display: flex${i};
            }
            ${s}.bdjc-p-note-ta {
                width: 100%${i};
                min-height: 46px${i};
                max-height: 92px${i};
                margin: 0${i};
                resize: vertical${i};
                background: #0b0c12${i};
                color: #f4eee6${i};
                border: 1px solid rgba(255, 255, 255, 0.18)${i};
                border-radius: 7px${i};
                padding: 5px 7px${i};
                font-size: 11.4px${i};
                font-family: inherit${i};
                line-height: 1.45${i};
                box-sizing: border-box${i};
            }
            ${s}.bdjc-p-note-actions {
                display: flex${i};
                align-items: center${i};
                justify-content: space-between${i};
                gap: 5px${i};
                margin: 0${i};
                padding: 0${i};
                flex-wrap: wrap${i};
            }
            ${s}.bdjc-p-note-group {
                display: flex${i};
                align-items: center${i};
                gap: 4px${i};
                margin: 0${i};
                padding: 0${i};
            }
            ${s}.bdjc-p-msg-actions {
                display: flex${i};
                align-items: center${i};
                gap: 4px${i};
                margin: 4px 0 0 0${i};
                padding: 4px 0 0 0${i};
                border-top: 1px dashed rgba(255, 255, 255, 0.14)${i};
                flex-wrap: wrap${i};
            }
            ${s}.bdjc-p-act-btn {
                border: 1px solid rgba(226, 168, 87, 0.45)${i};
                background: rgba(226, 168, 87, 0.14)${i};
                color: #f6daa2${i};
                border-radius: 6px${i};
                padding: 2px 6px${i};
                margin: 0${i};
                min-height: 22px${i};
                width: auto${i};
                font-size: 10px${i};
                line-height: 1.25${i};
                font-family: inherit${i};
                cursor: pointer${i};
                white-space: nowrap${i};
                box-sizing: border-box${i};
                touch-action: manipulation${i};
            }
            ${s}.bdjc-p-act-btn:hover {
                background: rgba(226, 168, 87, 0.28)${i};
                border-color: rgba(226, 168, 87, 0.85)${i};
            }
            ${s}.bdjc-p-act-btn:disabled {
                opacity: 0.45${i};
                cursor: not-allowed${i};
            }
            ${s}.bdjc-p-ver {
                font-size: 9.8px${i};
                color: #d8ccb8${i};
                display: inline-flex${i};
                align-items: center${i};
                gap: 3px${i};
                margin-left: auto${i};
            }
            ${s}.bdjc-p-ver button {
                border: 1px solid rgba(255, 255, 255, 0.22)${i};
                background: rgba(255, 255, 255, 0.08)${i};
                color: #efe7da${i};
                border-radius: 4px${i};
                padding: 0 5px${i};
                margin: 0${i};
                min-height: 18px${i};
                width: auto${i};
                font-size: 10px${i};
                line-height: 16px${i};
                cursor: pointer${i};
                touch-action: manipulation${i};
            }
            ${s}.bdjc-p-tag {
                display: inline-block${i};
                margin-left: 4px${i};
                padding: 0 4px${i};
                border-radius: 4px${i};
                font-size: 9px${i};
                line-height: 1.4${i};
                background: rgba(226, 168, 87, 0.24)${i};
                color: #ffdf9a${i};
            }
        `;
    }

    function ensureBridgeStyle(target) {
        const { host, root, isShadow } = target;
        if (!host || !root) return;
        if (isShadow) {
            if (root.querySelector(`style[${STYLE_ATTR}="1"]`)) return;
            const styleEl = document.createElement('style');
            styleEl.setAttribute(STYLE_ATTR, '1');
            styleEl.textContent = buildBridgeCss('', false);
            root.appendChild(styleEl);
        } else {
            const key = host.id || 'direct';
            if (document.documentElement.querySelector(`style[${STYLE_ATTR}="${key}"]`)) return;
            const styleEl = document.createElement('style');
            styleEl.setAttribute(STYLE_ATTR, key);
            styleEl.textContent = buildBridgeCss(`#${key} `, true);
            document.documentElement.appendChild(styleEl);
        }
    }

    function cleanupTarget(target) {
        if (!target) return;
        const { host, root, isShadow } = target;
        if (root) {
            root.querySelectorAll('.bdjc-p-bar, .bdjc-p-note-box, .bdjc-p-msg-actions, .bdjc-p-extra-msg').forEach(el => el.remove());
        }
        if (isShadow && root) {
            root.querySelectorAll(`style[${STYLE_ATTR}]`).forEach(el => el.remove());
        } else if (host?.id) {
            document.documentElement.querySelectorAll(`style[${STYLE_ATTR}="${host.id}"]`).forEach(el => el.remove());
        }
    }

    // ─── Core Actions: Rewrite Latest Reply & Enhanced Send ──────────────────

    async function performPhoneRewrite(target, contact, store, chatKey, targetBubbleEl, targetMsgIdx, origRawText) {
        if (isGeneratingPhone) return;
        const { adapter, sel } = target;
        const s = getSettings();
        if (!s?.enabled) {
            showPhoneToast(target, '「不懂就查」已停用，请先启用插件。', true);
            return;
        }

        const activeBooks = await loadActiveBooksFull();
        const noteText = consumePhoneNoteIfOnce();
        if (activeBooks.length === 0 && !noteText) {
            showPhoneToast(target, '请先导入并绑定小说 TXT，或在便签里写下重写提示。', true);
            return;
        }

        isGeneratingPhone = true;
        schedulePatch();

        try {
            const history = getEffectiveHistory(chatKey, contact.id, store);
            const lastThemIdx = history.length - 1;
            const prevReplyText = (lastThemIdx >= 0 && history[lastThemIdx].from === 'them')
                ? history[lastThemIdx].text
                : origRawText;
            const rewriteSpeaker = getBubbleSender(targetBubbleEl, sel)
                || history[targetMsgIdx]?.sender
                || '';

            const fakeCoreChat = history.slice(-8).map(m => ({
                is_user: m.from === 'me',
                name: m.from === 'me' ? adapter.protagonistName : (m.sender || contact.name),
                mes: m.text,
            }));

            let lastUserMsg = '';
            for (let i = history.length - 1; i >= 0; i--) {
                if (history[i].from === 'me') {
                    lastUserMsg = history[i].text;
                    break;
                }
            }

            const phoneModel = readCardPhoneModel(adapter);
            const lookupSettings = phoneModel ? { ...s, _modelOverride: phoneModel } : s;

            let lookupResult = null;
            if (activeBooks.length > 0) {
                showPhoneToast(target, `不懂就查：正在核查原文并重写「${rewriteSpeaker || contact.name}」的回复…`, false);
                lookupResult = await runSmartLookup({
                    coreChat: fakeCoreChat,
                    settings: lookupSettings,
                    activeBooks,
                    searchIndex,
                    forceLookup: true,
                    rewriteContext: {
                        previousReply: prevReplyText,
                        customHint: noteText,
                    },
                    stickyNoteText: noteText,
                });
            } else {
                showPhoneToast(target, `不懂就查：正在按便签重写「${rewriteSpeaker || contact.name}」的回复…`, false);
            }

            const mvuStat = readLatestMvuStat();
            const stat = { worldLine: adapter.extractWorldLine(mvuStat) };

            const smsMessages = buildPhoneSmsMessages({
                contact,
                history: history.slice(0, lastThemIdx >= 0 && history[lastThemIdx].from === 'them' ? lastThemIdx : history.length),
                stat,
                novelReference: lookupResult?.injectedText || '',
                stickyNoteText: noteText,
                isRewrite: true,
                previousReply: prevReplyText,
                adapterId: adapter.id,
                rewriteSpeaker,
            });

            const aiResp = await callChatCompletionDirect({
                messages: smsMessages,
                maxTokens: 320,
                temperature: 0.72,
                settings: s,
                modelOverride: phoneModel,
            });
            let newReply = cleanPhoneSmsReply(aiResp.text);
            if (adapter.id === 'koyori' && contact.isGroup && rewriteSpeaker) {
                newReply = newReply.replace(/^(桃果|间山桃果|结乃|盐谷结乃|塩谷结乃)[：:]\s*/, '').trim() || newReply;
            }
            const newTime = nowShort();
            const lookupTag = lookupResult?.results?.length
                ? `查${lookupResult.results.length}段`
                : (noteText ? '便签' : '重写');

            // Record version cleanly in bdjc_phone_versions_v1
            const vMap = getVersionsMap();
            const vKey = makeVersionKey(chatKey, contact.id, targetMsgIdx, origRawText);
            if (!vMap[vKey]) {
                vMap[vKey] = {
                    versions: [{ text: origRawText, time: newTime, lookupTag: '原版', sender: rewriteSpeaker }],
                    activeIdx: 0,
                };
            }
            vMap[vKey].versions.push({ text: newReply, time: newTime, lookupTag, sender: rewriteSpeaker });
            vMap[vKey].activeIdx = vMap[vKey].versions.length - 1;
            saveVersionsMap(vMap);

            // Also update persisted phone store (so reload keeps latest version)
            const freshStore = readPhoneStore(chatKey, adapter);
            if (Array.isArray(freshStore.messages[contact.id]) && freshStore.messages[contact.id][targetMsgIdx]) {
                freshStore.messages[contact.id][targetMsgIdx].text = newReply;
                freshStore.messages[contact.id][targetMsgIdx].time = newTime;
                if (rewriteSpeaker) freshStore.messages[contact.id][targetMsgIdx].sender = rewriteSpeaker;
                savePhoneStore(chatKey, freshStore);
            } else {
                const sMap = getSentLogMap();
                const sKey = `${chatKey}::${contact.id}`;
                const arr = Array.isArray(sMap[sKey]) ? sMap[sKey] : [];
                const extraIdx = targetMsgIdx - (Array.isArray(freshStore.messages[contact.id]) ? freshStore.messages[contact.id].length : 0);
                if (extraIdx >= 0 && arr[extraIdx]) {
                    arr[extraIdx].text = newReply;
                    arr[extraIdx].time = newTime;
                    arr[extraIdx].lookupTag = lookupTag;
                    if (rewriteSpeaker) arr[extraIdx].sender = rewriteSpeaker;
                    sMap[sKey] = arr;
                    saveSentLogMap(sMap);
                }
            }

            await syncPhoneReplyToMvu(adapter, contact, lastUserMsg, newReply, true);

            if (lookupResult) {
                onLogAdded?.({
                    triggerType: 'phone_rewrite',
                    mode: s.lookupMode,
                    needLookup: lookupResult.needLookup,
                    reason: `[${adapter.displayName}·${rewriteSpeaker || contact.name}] ${lookupResult.reason}`,
                    queries: lookupResult.queries,
                    chapterHints: lookupResult.chapterHints,
                    hitCount: lookupResult.results.length,
                    injectedChars: lookupResult.injectedChars,
                    snippetsPreview: lookupResult.results.map(r => ({
                        bookTitle: r.bookTitle,
                        chapterTitle: r.chapterTitle,
                        score: r.score,
                        excerpt: r.excerpt,
                    })),
                    plannerSource: lookupResult.plannerSource,
                    usedFallback: lookupResult.usedFallback,
                    durationMs: lookupResult.durationMs,
                    error: lookupResult.error,
                });
            }

            const hitMsg = lookupResult?.results?.length
                ? `已查原文 ${lookupResult.results.length} 段并重写回复（v${vMap[vKey].versions.length}）`
                : '已按要求重写小手机回复！';
            onStatusUpdate?.(`${adapter.displayName}：${hitMsg}`);
            showPhoneToast(target, hitMsg, false);
        } catch (err) {
            console.error('[不懂就查] 小手机重写失败:', err);
            showPhoneToast(target, `重写失败：${err?.message || err}`, true);
        } finally {
            isGeneratingPhone = false;
            schedulePatch();
        }
    }

    async function performEnhancedSend(target, contact, store, chatKey, userText, inputEl) {
        const cleanText = String(userText || '').trim();
        if (!cleanText || isGeneratingPhone) return;

        const { adapter } = target;
        const s = getSettings();
        const usedForceOnce = phoneForceOnce;
        phoneForceOnce = false;
        const noteText = consumePhoneNoteIfOnce();

        if (inputEl) inputEl.value = '';
        isGeneratingPhone = true;

        const sendTime = nowShort();
        const sMap = getSentLogMap();
        const sKey = `${chatKey}::${contact.id}`;
        if (!Array.isArray(sMap[sKey])) sMap[sKey] = [];
        sMap[sKey].push({ from: 'me', text: cleanText, time: sendTime });
        saveSentLogMap(sMap);

        const freshStore = readPhoneStore(chatKey, adapter);
        if (!Array.isArray(freshStore.messages[contact.id])) freshStore.messages[contact.id] = [];
        freshStore.messages[contact.id].push({ from: 'me', text: cleanText, time: sendTime });
        savePhoneStore(chatKey, freshStore);

        schedulePatch();

        try {
            const activeBooks = await loadActiveBooksFull();
            const history = getEffectiveHistory(chatKey, contact.id, freshStore);
            const fakeCoreChat = history.slice(-8).map(m => ({
                is_user: m.from === 'me',
                name: m.from === 'me' ? adapter.protagonistName : (m.sender || contact.name),
                mes: m.text,
            }));

            const phoneModel = readCardPhoneModel(adapter);
            const lookupSettings = phoneModel ? { ...s, _modelOverride: phoneModel } : s;

            let lookupResult = null;
            const shouldLookup = activeBooks.length > 0 && (usedForceOnce || Boolean(noteText) || s.phoneAutoLookup);
            if (shouldLookup) {
                showPhoneToast(target, usedForceOnce ? `不懂就查：先查原文再生成「${contact.name}」回复…` : `不懂就查：正在判断是否需查原著…`, false);
                lookupResult = await runSmartLookup({
                    coreChat: fakeCoreChat,
                    settings: lookupSettings,
                    activeBooks,
                    searchIndex,
                    forceLookup: Boolean(usedForceOnce),
                    stickyNoteText: noteText,
                });
            }

            const mvuStat = readLatestMvuStat();
            const stat = { worldLine: adapter.extractWorldLine(mvuStat) };

            const smsMessages = buildPhoneSmsMessages({
                contact,
                history,
                stat,
                novelReference: lookupResult?.injectedText || '',
                stickyNoteText: noteText,
                isRewrite: false,
                adapterId: adapter.id,
            });

            const aiResp = await callChatCompletionDirect({
                messages: smsMessages,
                maxTokens: 320,
                temperature: 0.75,
                settings: s,
                modelOverride: phoneModel,
            });
            const replyText = cleanPhoneSmsReply(aiResp.text);
            const replyTime = nowShort();
            const lookupTag = lookupResult?.results?.length
                ? `查${lookupResult.results.length}段`
                : (noteText ? '便签' : '');

            const replyItems = (adapter.id === 'koyori' && contact.isGroup)
                ? parseKoyoriGroupReply(replyText)
                : [{ sender: adapter.id === 'koyori' ? contact.name : '', text: replyText }];

            const sMap2 = getSentLogMap();
            if (!Array.isArray(sMap2[sKey])) sMap2[sKey] = [];
            const store2 = readPhoneStore(chatKey, adapter);
            if (!Array.isArray(store2.messages[contact.id])) store2.messages[contact.id] = [];

            for (const item of replyItems) {
                const msgObj = { from: 'them', text: item.text, time: replyTime };
                if (item.sender) msgObj.sender = item.sender;
                sMap2[sKey].push({ ...msgObj, lookupTag });
                store2.messages[contact.id].push(msgObj);
            }
            saveSentLogMap(sMap2);
            savePhoneStore(chatKey, store2);

            await syncPhoneReplyToMvu(adapter, contact, cleanText, replyText, false);

            if (lookupResult) {
                onLogAdded?.({
                    triggerType: 'phone_send',
                    mode: usedForceOnce ? LOOKUP_MODES.ALWAYS : s.lookupMode,
                    needLookup: lookupResult.needLookup,
                    reason: `[${adapter.displayName}·${contact.name}] ${lookupResult.reason}`,
                    queries: lookupResult.queries,
                    chapterHints: lookupResult.chapterHints,
                    hitCount: lookupResult.results.length,
                    injectedChars: lookupResult.injectedChars,
                    snippetsPreview: lookupResult.results.map(r => ({
                        bookTitle: r.bookTitle,
                        chapterTitle: r.chapterTitle,
                        score: r.score,
                        excerpt: r.excerpt,
                    })),
                    plannerSource: lookupResult.plannerSource,
                    usedFallback: lookupResult.usedFallback,
                    durationMs: lookupResult.durationMs,
                    error: lookupResult.error,
                });
            }

            if (lookupResult?.results?.length) {
                showPhoneToast(target, `已查原文 ${lookupResult.results.length} 段并回复，已同步 MVU！`, false);
            } else if (noteText) {
                showPhoneToast(target, '已按便签生成回复并同步 MVU！', false);
            } else {
                showPhoneToast(target, '已收到回复并同步 MVU！', false);
            }
        } catch (err) {
            console.error('[不懂就查] 小手机增强发送失败:', err);
            showPhoneToast(target, `发送失败：${err?.message || err}`, true);
        } finally {
            isGeneratingPhone = false;
            schedulePatch();
        }
    }

    function getEffectiveHistory(chatKey, contactId, store) {
        const nativeArr = Array.isArray(store?.messages?.[contactId]) ? store.messages[contactId] : [];
        const out = nativeArr.map(m => ({ ...m }));
        const sMap = getSentLogMap();
        const extra = Array.isArray(sMap[`${chatKey}::${contactId}`]) ? sMap[`${chatKey}::${contactId}`] : [];
        if (extra.length > 0) {
            let overlapStart = nativeArr.length;
            const probe = extra[0];
            for (let i = Math.max(0, nativeArr.length - extra.length - 2); i < nativeArr.length; i++) {
                if (nativeArr[i]?.from === probe.from && nativeArr[i]?.text === probe.text) {
                    overlapStart = i;
                    break;
                }
            }
            const missingCount = extra.length - (nativeArr.length - overlapStart);
            if (missingCount > 0) {
                for (let j = extra.length - missingCount; j < extra.length; j++) {
                    out.push({ ...extra[j] });
                }
            }
        }
        return out;
    }

    // ─── DOM Patching (Works on Both Shadow DOM & Direct DOM) ────────────────

    function patchActivePhone() {
        const target = activeTarget;
        if (!target || !target.root) return;
        const { adapter, root, isShadow, sel } = target;

        const s = getSettings();
        if (!s?.enabled || !s?.phoneBridgeEnabled) {
            cleanupTarget(target);
            return;
        }

        const panel = root.querySelector(sel.panelOpen);
        if (!panel) return;
        const chatBox = panel.querySelector(sel.chatBox);
        const inputRow = panel.querySelector(sel.inputRow);
        if (!chatBox || !inputRow) return; // Locked screen or non-Chat tab

        ensureBridgeStyle(target);

        const chatKey = getPhoneChatKey(adapter);
        const store = readPhoneStore(chatKey, adapter);
        const contact = detectActiveContact(panel, store, adapter, sel);
        if (!contact) return;

        const bookCount = getActiveBooksCount?.() || 0;
        const activeNote = getActivePhoneNoteText();
        const activeEl = isShadow ? root.activeElement : document.activeElement;

        // Helper: resolve fresh panel/contact/store on click (prevents stale closures)
        const getLiveContext = () => {
            const t = activeTarget;
            if (!t || !t.root) return null;
            const p = t.root.querySelector(t.sel.panelOpen);
            if (!p) return null;
            const cb = p.querySelector(t.sel.chatBox);
            const ir = p.querySelector(t.sel.inputRow);
            if (!cb || !ir) return null;
            const ck = getPhoneChatKey(t.adapter);
            const st = readPhoneStore(ck, t.adapter);
            const ct = detectActiveContact(p, st, t.adapter, t.sel);
            if (!ct) return null;
            return { target: t, panel: p, chatBox: cb, inputRow: ir, chatKey: ck, store: st, contact: ct };
        };

        const setIfDiff = (obj, prop, val) => {
            if (obj && obj[prop] !== val) obj[prop] = val;
        };

        // 1. Mount / reuse compact control bar above inputRow (never wipe innerHTML)
        let bar = panel.querySelector('.bdjc-p-bar');
        if (!bar) {
            bar = document.createElement('div');
            bar.className = 'bdjc-p-bar';

            const lookupBtnInit = document.createElement('button');
            lookupBtnInit.type = 'button';
            lookupBtnInit.setAttribute('data-role', 'lookup');
            lookupBtnInit.title = '点亮后，下一条小手机消息将【先查原文再回】（发送后自动恢复）';
            lookupBtnInit.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                const cnt = getActiveBooksCount?.() || 0;
                const live = getLiveContext();
                if (cnt === 0) {
                    if (live) showPhoneToast(live.target, '尚未导入或绑定小说 TXT，点击右侧书本徽章打开书库。', true);
                    onOpenModal?.('library');
                    return;
                }
                phoneForceOnce = !phoneForceOnce;
                schedulePatch();
            });
            bar.appendChild(lookupBtnInit);

            const noteBtnInit = document.createElement('button');
            noteBtnInit.type = 'button';
            noteBtnInit.setAttribute('data-role', 'note');
            noteBtnInit.title = '打开小手机查书/回复便签';
            noteBtnInit.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                noteBoxOpen = !noteBoxOpen;
                schedulePatch();
            });
            bar.appendChild(noteBtnInit);

            const bookPillInit = document.createElement('button');
            bookPillInit.type = 'button';
            bookPillInit.setAttribute('data-role', 'books');
            bookPillInit.className = 'bdjc-p-pill muted';
            bookPillInit.title = '打开「不懂就查」书库与设置';
            bookPillInit.addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                onOpenModal?.('library');
            });
            bar.appendChild(bookPillInit);

            inputRow.parentNode.insertBefore(bar, inputRow);
        }

        const lookupBtn = bar.querySelector('[data-role="lookup"]');
        if (lookupBtn) {
            setIfDiff(lookupBtn, 'className', `bdjc-p-pill${phoneForceOnce ? ' armed' : ''}`);
            setIfDiff(lookupBtn, 'disabled', isGeneratingPhone);
            setIfDiff(lookupBtn, 'textContent', phoneForceOnce ? '📖 本次先查✓' : '📖 本次先查');
        }
        const noteBtn = bar.querySelector('[data-role="note"]');
        if (noteBtn) {
            setIfDiff(noteBtn, 'className', `bdjc-p-pill${activeNote ? ' has-note' : ''}${noteBoxOpen ? ' armed' : ''}`);
            setIfDiff(noteBtn, 'textContent', activeNote ? '📝 便签•' : '📝 便签');
        }
        const bookPill = bar.querySelector('[data-role="books"]');
        if (bookPill) {
            setIfDiff(bookPill, 'textContent', bookCount > 0 ? `📚 ${bookCount}本` : '📚 未绑书');
        }

        // 2. Mount / reuse collapsible inline sticky-note box
        let noteBox = panel.querySelector('.bdjc-p-note-box');
        if (!noteBox) {
            noteBox = document.createElement('div');
            noteBox.className = 'bdjc-p-note-box';
            noteBox.innerHTML = `
                <textarea class="bdjc-p-note-ta" placeholder="小手机便签：写给查书与回复的提示（如：核查某段原作细节 / 语气更熟络一点）"></textarea>
                <div class="bdjc-p-note-actions">
                    <div class="bdjc-p-note-group">
                        <button type="button" class="bdjc-p-act-btn" data-role="scope"></button>
                        <button type="button" class="bdjc-p-act-btn" data-role="clear">清空</button>
                    </div>
                    <button type="button" class="bdjc-p-act-btn" data-role="rewrite-now">📖 查原文重写最新条</button>
                </div>
            `;
            inputRow.parentNode.insertBefore(noteBox, inputRow);

            const ta = noteBox.querySelector('.bdjc-p-note-ta');
            ta.addEventListener('input', () => {
                phoneNoteText = ta.value;
                const nb = panel.querySelector('.bdjc-p-bar [data-role="note"]');
                if (nb) {
                    const has = Boolean(phoneNoteText.trim() || (getSettings().stickyNoteEnabled && getSettings().stickyNoteText?.trim()));
                    nb.classList.toggle('has-note', has);
                    setIfDiff(nb, 'textContent', has ? '📝 便签•' : '📝 便签');
                }
            });
            noteBox.querySelector('[data-role="scope"]').addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                phoneNoteScope = phoneNoteScope === NOTE_SCOPES.ONCE ? NOTE_SCOPES.PERSISTENT : NOTE_SCOPES.ONCE;
                schedulePatch();
            });
            noteBox.querySelector('[data-role="clear"]').addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                phoneNoteText = '';
                ta.value = '';
                schedulePatch();
            });
            noteBox.querySelector('[data-role="rewrite-now"]').addEventListener('click', (e) => {
                e.preventDefault();
                e.stopPropagation();
                const live = getLiveContext();
                if (!live) return;
                const latest = findLatestThemBubbleInfo(live.chatBox, live.chatKey, live.contact.id, live.target.sel);
                if (!latest) {
                    showPhoneToast(live.target, '当前还没有可重写的 AI 回复。', true);
                    return;
                }
                performPhoneRewrite(live.target, live.contact, live.store, live.chatKey, latest.bubble, latest.msgIdx, latest.origText);
            });
        }

        if (noteBox.classList.contains('open') !== noteBoxOpen) {
            noteBox.classList.toggle('open', noteBoxOpen);
        }
        const taEl = noteBox.querySelector('.bdjc-p-note-ta');
        if (taEl && taEl !== activeEl && taEl.value !== phoneNoteText) {
            taEl.value = phoneNoteText;
        }
        const scopeBtn = noteBox.querySelector('[data-role="scope"]');
        if (scopeBtn) {
            setIfDiff(scopeBtn, 'textContent', phoneNoteScope === NOTE_SCOPES.ONCE ? '范围：仅本次' : '范围：持续');
        }
        const rewriteNowBtn = noteBox.querySelector('[data-role="rewrite-now"]');
        if (rewriteNowBtn) {
            setIfDiff(rewriteNowBtn, 'disabled', isGeneratingPhone);
        }

        // 3. Reconcile any bridge-sent messages into chatBox (skip rebuild if signature unchanged)
        const nativeMsgs = Array.from(chatBox.querySelectorAll(`${sel.msg}:not(.bdjc-p-extra-msg)`))
            .filter(el => !String(el.textContent || '').includes('正在输入…'));

        const sMap = getSentLogMap();
        const extraSent = Array.isArray(sMap[`${chatKey}::${contact.id}`]) ? sMap[`${chatKey}::${contact.id}`] : [];
        let alreadyRendered = extraSent.length;
        if (extraSent.length > 0) {
            const firstExtra = extraSent[0];
            let matchedIdx = -1;
            for (let i = Math.max(0, nativeMsgs.length - extraSent.length - 3); i < nativeMsgs.length; i++) {
                const el = nativeMsgs[i];
                const isMe = el.classList.contains(sel.msgMeClass);
                const bodyText = getBubbleTextWithoutChrome(el, sel);
                if (isMe === (firstExtra.from === 'me') && bodyText === firstExtra.text) {
                    matchedIdx = i;
                    break;
                }
            }
            alreadyRendered = matchedIdx >= 0 ? (nativeMsgs.length - matchedIdx) : 0;
        }
        const pendingExtra = extraSent.slice(alreadyRendered);
        const extraSig = pendingExtra.map(m => `${m.from}|${m.sender || ''}|${m.text}|${m.time || ''}|${m.lookupTag || ''}`).join('\n');
        const existingExtras = chatBox.querySelectorAll('.bdjc-p-extra-msg');
        if (chatBox.dataset.bdjcExtraSig !== extraSig || existingExtras.length !== pendingExtra.length) {
            existingExtras.forEach(el => el.remove());
            for (const m of pendingExtra) {
                const div = document.createElement('div');
                const baseMsgClass = String(sel.msg || '').replace(/^\./, '');
                div.className = `${baseMsgClass} ${m.from === 'me' ? sel.msgMeClass : sel.msgThemClass} bdjc-p-extra-msg`;
                const senderHtml = (m.from !== 'me' && contact.isGroup && m.sender && sel.msgSenderClass)
                    ? `<div class="${sel.msgSenderClass}">${escapeHtml(m.sender)}</div>`
                    : '';
                const tagHtml = m.lookupTag ? `<span class="bdjc-p-tag">${escapeHtml(m.lookupTag)}</span>` : '';
                div.innerHTML = `${senderHtml}${escapeHtml(m.text)}<div class="${sel.msgTimeClass}">${escapeHtml(m.time || '')}${tagHtml}</div>`;
                chatBox.appendChild(div);
            }
            chatBox.dataset.bdjcExtraSig = extraSig;
            if (pendingExtra.length > 0) {
                chatBox.scrollTop = chatBox.scrollHeight;
            }
        }

        // 4. Reconcile rewritten versions on AI bubbles & reuse action bar on the latest one
        const allBubbles = Array.from(chatBox.querySelectorAll(sel.msg))
            .filter(el => !String(el.textContent || '').includes('正在输入…'));
        const vMap = getVersionsMap();

        allBubbles.forEach((el, idx) => {
            if (!el.classList.contains(sel.msgThemClass)) return;
            const currentText = getBubbleTextWithoutChrome(el, sel);
            const vEntry = findVersionEntryForBubble(vMap, chatKey, contact.id, idx, currentText);
            if (vEntry && vEntry.versions[vEntry.activeIdx]) {
                const activeVer = vEntry.versions[vEntry.activeIdx];
                if (currentText !== activeVer.text) {
                    const sender = activeVer.sender || getBubbleSender(el, sel);
                    setBubbleBody(el, sel, activeVer.text, activeVer.time, activeVer.lookupTag, contact.isGroup ? sender : '');
                }
            }
        });

        const latestThem = findLatestThemBubbleInfo(chatBox, chatKey, contact.id, sel);
        allBubbles.forEach((el) => {
            if (!latestThem || el !== latestThem.bubble) {
                el.querySelectorAll('.bdjc-p-msg-actions').forEach(a => a.remove());
            }
        });

        if (latestThem && latestThem.bubble) {
            const { bubble, vEntry, vKey } = latestThem;
            const verCount = vEntry ? vEntry.versions.length : 0;
            const activeIdx = vEntry ? vEntry.activeIdx : 0;
            const sig = `${vKey}|${verCount}|${activeIdx}|${isGeneratingPhone ? 1 : 0}`;

            let actBar = bubble.querySelector('.bdjc-p-msg-actions');
            if (!actBar) {
                actBar = document.createElement('div');
                actBar.className = 'bdjc-p-msg-actions';

                const rewriteBtn = document.createElement('button');
                rewriteBtn.type = 'button';
                rewriteBtn.setAttribute('data-role', 'rewrite');
                rewriteBtn.className = 'bdjc-p-act-btn';
                rewriteBtn.title = '先检索小说原文，再重新生成这条小手机回复';
                rewriteBtn.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const live = getLiveContext();
                    if (!live) return;
                    const curLatest = findLatestThemBubbleInfo(live.chatBox, live.chatKey, live.contact.id, live.target.sel);
                    if (!curLatest) return;
                    performPhoneRewrite(live.target, live.contact, live.store, live.chatKey, curLatest.bubble, curLatest.msgIdx, curLatest.origText);
                });
                actBar.appendChild(rewriteBtn);

                const noteRewriteBtn = document.createElement('button');
                noteRewriteBtn.type = 'button';
                noteRewriteBtn.setAttribute('data-role', 'open-note');
                noteRewriteBtn.className = 'bdjc-p-act-btn';
                noteRewriteBtn.textContent = '📝 便签';
                noteRewriteBtn.title = '展开小手机便签，写下重点提示后再查原文重写';
                noteRewriteBtn.addEventListener('click', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    noteBoxOpen = true;
                    schedulePatch();
                    setTimeout(() => {
                        const live = getLiveContext();
                        live?.panel?.querySelector('.bdjc-p-note-ta')?.focus();
                    }, 20);
                });
                actBar.appendChild(noteRewriteBtn);

                bubble.appendChild(actBar);
            }

            if (actBar.dataset.bdjcSig !== sig) {
                const rwBtn = actBar.querySelector('[data-role="rewrite"]');
                if (rwBtn) {
                    setIfDiff(rwBtn, 'disabled', isGeneratingPhone);
                    setIfDiff(rwBtn, 'textContent', isGeneratingPhone ? '正在查原文…' : '📖 先查再重写');
                }
                const nrBtn = actBar.querySelector('[data-role="open-note"]');
                if (nrBtn) {
                    setIfDiff(nrBtn, 'disabled', isGeneratingPhone);
                }

                let verWrap = actBar.querySelector('.bdjc-p-ver');
                if (verCount > 1) {
                    if (!verWrap) {
                        verWrap = document.createElement('span');
                        verWrap.className = 'bdjc-p-ver';

                        const switchVersion = (delta) => {
                            const live = getLiveContext();
                            if (!live) return;
                            const curLatest = findLatestThemBubbleInfo(live.chatBox, live.chatKey, live.contact.id, live.target.sel);
                            if (!curLatest?.vKey) return;
                            const vm = getVersionsMap();
                            if (!vm[curLatest.vKey]) return;
                            const len = vm[curLatest.vKey].versions.length;
                            vm[curLatest.vKey].activeIdx = (vm[curLatest.vKey].activeIdx + delta + len) % len;
                            saveVersionsMap(vm);
                            const v = vm[curLatest.vKey].versions[vm[curLatest.vKey].activeIdx];
                            syncVersionToStore(live.chatKey, live.target.adapter, live.contact.id, curLatest.msgIdx, v.text, v.time, v.sender);
                            schedulePatch();
                        };

                        const prevBtn = document.createElement('button');
                        prevBtn.type = 'button';
                        prevBtn.textContent = '‹';
                        prevBtn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); switchVersion(-1); });

                        const label = document.createElement('span');
                        label.setAttribute('data-role', 'ver-label');

                        const nextBtn = document.createElement('button');
                        nextBtn.type = 'button';
                        nextBtn.textContent = '›';
                        nextBtn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); switchVersion(1); });

                        verWrap.appendChild(prevBtn);
                        verWrap.appendChild(label);
                        verWrap.appendChild(nextBtn);
                        actBar.appendChild(verWrap);
                    }
                    const lbl = verWrap.querySelector('[data-role="ver-label"]');
                    if (lbl) setIfDiff(lbl, 'textContent', `${activeIdx + 1}/${verCount}`);
                } else if (verWrap) {
                    verWrap.remove();
                }

                actBar.dataset.bdjcSig = sig;
            }
        }

        // 5. Attach capture-phase send interceptors once per inputRow element
        if (!inputRow.dataset.bdjcHooked) {
            inputRow.dataset.bdjcHooked = '1';
            const sendBtn = inputRow.querySelector(sel.sendBtn);
            const inpEl = inputRow.querySelector(sel.input);

            const shouldInterceptSend = () => {
                const curS = getSettings();
                if (!curS?.enabled || !curS?.phoneBridgeEnabled) return false;
                if (inpEl?.disabled) return false;
                if (phoneForceOnce) return true;
                if (getActivePhoneNoteText()) return true;
                if (curS.phoneAutoLookup) return true;
                const ck = getPhoneChatKey(adapter);
                const st = readPhoneStore(ck, adapter);
                const ct = detectActiveContact(panel, st, adapter, sel);
                if (!ct) return false;
                const sm = getSentLogMap();
                if (Array.isArray(sm[`${ck}::${ct.id}`]) && sm[`${ck}::${ct.id}`].length > 0) return true;
                const vm = getVersionsMap();
                return Object.keys(vm).some(k => k.startsWith(`${ck}::${ct.id}::`));
            };

            const handleIntercept = (ev) => {
                if (inpEl?.disabled) return;
                if (!shouldInterceptSend()) return;
                const textVal = String(inpEl?.value || '').trim();
                if (!textVal) return;
                ev.preventDefault();
                ev.stopImmediatePropagation();
                const ck = getPhoneChatKey(adapter);
                const st = readPhoneStore(ck, adapter);
                const ct = detectActiveContact(panel, st, adapter, sel);
                if (!ct) return;
                performEnhancedSend(target, ct, st, ck, textVal, inpEl);
            };

            if (sendBtn) {
                sendBtn.addEventListener('click', handleIntercept, { capture: true });
            }
            if (inpEl) {
                inpEl.addEventListener('keydown', (ev) => {
                    if (ev.key === 'Enter' && !ev.isComposing) {
                        handleIntercept(ev);
                    }
                }, { capture: true });
            }
        }
    }

    function syncVersionToStore(chatKey, adapter, contactId, msgIdx, text, time, sender) {
        const freshStore = readPhoneStore(chatKey, adapter);
        if (Array.isArray(freshStore.messages[contactId]) && freshStore.messages[contactId][msgIdx]) {
            freshStore.messages[contactId][msgIdx].text = text;
            if (time) freshStore.messages[contactId][msgIdx].time = time;
            if (sender) freshStore.messages[contactId][msgIdx].sender = sender;
            savePhoneStore(chatKey, freshStore);
        }
    }

    function getBubbleSender(el, sel) {
        if (!sel?.msgSenderClass) return '';
        const sEl = el.querySelector(`.${sel.msgSenderClass}`);
        return String(sEl?.textContent || '').trim();
    }

    function getBubbleTextWithoutChrome(el, sel) {
        const clone = el.cloneNode(true);
        const rmSel = [`.${sel.msgTimeClass}`, '.bdjc-p-msg-actions'];
        if (sel.msgSenderClass) rmSel.push(`.${sel.msgSenderClass}`);
        clone.querySelectorAll(rmSel.join(', ')).forEach(n => n.remove());
        return String(clone.textContent || '').trim();
    }

    function setBubbleBody(el, sel, text, time, lookupTag, sender) {
        const existingActions = el.querySelector('.bdjc-p-msg-actions');
        const senderHtml = (sender && sel.msgSenderClass)
            ? `<div class="${sel.msgSenderClass}">${escapeHtml(sender)}</div>`
            : '';
        const tagHtml = lookupTag ? `<span class="bdjc-p-tag">${escapeHtml(lookupTag)}</span>` : '';
        el.innerHTML = `${senderHtml}${escapeHtml(text)}<div class="${sel.msgTimeClass}">${escapeHtml(time || '')}${tagHtml}</div>`;
        if (existingActions) el.appendChild(existingActions);
    }

    function findVersionEntryForBubble(vMap, chatKey, contactId, msgIdx, currentText) {
        const directKey = makeVersionKey(chatKey, contactId, msgIdx, currentText);
        if (vMap[directKey]) return vMap[directKey];
        const prefix = `${chatKey}::${contactId}::${msgIdx}::`;
        for (const [k, v] of Object.entries(vMap)) {
            if (k.startsWith(prefix) && v?.versions?.some(ver => ver.text === currentText)) {
                return v;
            }
        }
        return null;
    }

    function findLatestThemBubbleInfo(chatBox, chatKey, contactId, sel) {
        const allBubbles = Array.from(chatBox.querySelectorAll(sel.msg))
            .filter(el => !String(el.textContent || '').includes('正在输入…'));
        const vMap = getVersionsMap();
        for (let i = allBubbles.length - 1; i >= 0; i--) {
            const el = allBubbles[i];
            if (!el.classList.contains(sel.msgThemClass)) continue;
            const currentText = getBubbleTextWithoutChrome(el, sel);
            const prefix = `${chatKey}::${contactId}::${i}::`;
            let matchedKey = makeVersionKey(chatKey, contactId, i, currentText);
            let vEntry = vMap[matchedKey] || null;
            if (!vEntry) {
                for (const [k, v] of Object.entries(vMap)) {
                    if (k.startsWith(prefix) && v?.versions?.some(ver => ver.text === currentText)) {
                        matchedKey = k;
                        vEntry = v;
                        break;
                    }
                }
            }
            const origText = vEntry?.versions?.[0]?.text || currentText;
            return { bubble: el, msgIdx: i, origText, vEntry, vKey: matchedKey };
        }
        return null;
    }

    function schedulePatch() {
        if (rafPending) return;
        rafPending = true;
        requestAnimationFrame(() => {
            rafPending = false;
            if (isPatching) return;
            isPatching = true;
            try {
                patchActivePhone();
            } catch (err) {
                console.warn('[不懂就查] 小手机桥接刷新异常:', err);
            } finally {
                try { hostObserver?.takeRecords?.(); } catch { /* ignore */ }
                try { docObserver?.takeRecords?.(); } catch { /* ignore */ }
                isPatching = false;
            }
        });
    }

    function attachToHostIfPresent(forceSchedule = false) {
        const next = selectActivePhoneHost(document);
        const sameHost = activeTarget?.host === next?.host && activeTarget?.root === next?.root;
        if (sameHost) {
            if (forceSchedule && next) schedulePatch();
            return;
        }
        if (hostObserver) {
            hostObserver.disconnect();
            hostObserver = null;
        }
        if (activeTarget && activeTarget.host !== next?.host) {
            cleanupTarget(activeTarget);
        }
        activeTarget = next;
        if (!next) return;

        hostObserver = new MutationObserver((mutations) => {
            if (isPatching || isOnlyOwnBridgeMutations(mutations)) return;
            schedulePatch();
        });
        hostObserver.observe(next.root, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['class'],
        });
        schedulePatch();
    }

    return {
        start: () => {
            attachToHostIfPresent(true);
            if (!docObserver && typeof MutationObserver !== 'undefined') {
                docObserver = new MutationObserver((mutations) => {
                    if (isPatching || isOnlyOwnBridgeMutations(mutations)) return;
                    attachToHostIfPresent(false);
                });
                docObserver.observe(document.documentElement, { childList: true, subtree: true });
            }
        },
        refresh: () => {
            attachToHostIfPresent(true);
            schedulePatch();
        },
        onChatChanged: () => {
            phoneForceOnce = false;
            noteBoxOpen = false;
            schedulePatch();
        },
        destroy: () => {
            if (hostObserver) hostObserver.disconnect();
            if (docObserver) docObserver.disconnect();
            if (activeTarget) cleanupTarget(activeTarget);
            activeTarget = null;
        },
    };
}
