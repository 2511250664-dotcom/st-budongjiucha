/**
 * Hybrid Chinese + English BM25 + exact-phrase + chapter-hint novel search engine.
 * Pure module — zero DOM dependencies.
 */

import { chineseNumToInt } from './novel-parser.js';

export const CJK_STOPWORDS = new Set(
    '的了是在我有和就不人都一一个上也很到说要去你会着没有看自己这那他她它吗呢吧啊哦嗯呀啦嘛被把给对从向于与及或而但因为所以如果虽然可是然后已经还是可以能够应该需要这样那样什么怎么为什么这里那里',
);

const EXTRA_FILLER_WORDS = new Set([
    '那个', '这个', '什么', '怎么', '为什么', '因为', '所以', '虽然', '但是', '然后',
    '已经', '还是', '可以', '能够', '应该', '需要', '自己', '知道', '觉得', '感觉',
    '看到', '听到', '时候', '事情', '东西', '地方', '起来', '下去', '出来', '进去',
    '过来', '过去', '一下', '一些', '一点', '一样', '一直', '一起', '一边', '不会',
    '不是', '没有', '不要', '不能', '不用', '可能', '似乎', '仿佛', '好像', '突然',
    '缓缓', '轻轻', '微微', '淡淡', '默默', '静静', '眼神', '目光', '声音', '语气',
    '嘴角', '眉头', '呼吸', '心跳', '身体', '双手', '手指', '低声', '轻声', '开口',
    '说道', '问道', '笑道', '叹气', '点头', '摇头', '转身', '看向', '盯着', '继续',
    '开始', '结束', '刚才', '现在', '以前', '之后', '于是', '不过', '而且', '或者',
    '如果', '只是', '居然', '竟然', '甚至', '几乎', '完全', '真的', '其实', '确实',
    '当然', '立刻', '马上', '顿时', '不由', '不禁', '忍不住',
]);

const ASCII_TOKEN_RE = /[a-z0-9_]{2,}/g;
const CJK_RUN_RE = /[\u4e00-\u9fff]+/g;
const CHAPTER_REF_RE = /第([零〇一二三四五六七八九十百千万两0-9]{1,8})[章节回]/g;
const QUOTED_TERM_RES = [
    /「([^」]{2,20})」/g,
    /『([^』]{2,20})』/g,
    /“([^”]{2,20})”/g,
    /《([^》]{2,20})》/g,
    /【([^】]{2,20})】/g,
    /"([^"]{2,20})"/g,
];

/**
 * Check if every character in a string is a CJK stopword.
 * @param {string} str
 * @returns {boolean}
 */
function isAllStopwords(str) {
    for (let i = 0; i < str.length; i++) {
        if (!CJK_STOPWORDS.has(str[i])) return false;
    }
    return true;
}

/**
 * Tokenize Chinese + English text into searchable terms (ASCII words + CJK bigrams/trigrams).
 * @param {string} text
 * @returns {string[]}
 */
export function tokenizeText(text) {
    if (!text) return [];
    const lower = String(text).toLowerCase();
    const tokens = [];

    // ASCII / alphanumeric words
    const asciiMatches = lower.match(ASCII_TOKEN_RE);
    if (asciiMatches) {
        for (const w of asciiMatches) {
            tokens.push(w);
        }
    }

    // CJK runs -> overlapping bigrams and trigrams
    let m;
    CJK_RUN_RE.lastIndex = 0;
    while ((m = CJK_RUN_RE.exec(lower)) !== null) {
        const run = m[0];
        const len = run.length;
        if (len === 1) {
            if (!CJK_STOPWORDS.has(run)) {
                tokens.push(run);
            }
            continue;
        }
        for (let i = 0; i <= len - 2; i++) {
            const bg = run.slice(i, i + 2);
            if (!isAllStopwords(bg)) {
                tokens.push(bg);
            }
        }
        for (let i = 0; i <= len - 3; i++) {
            const tg = run.slice(i, i + 3);
            if (!isAllStopwords(tg)) {
                tokens.push(tg);
            }
        }
    }

    return tokens;
}

/**
 * Count non-overlapping occurrences of `needle` in `haystack` (both lowercase).
 * Capped to prevent huge distortion from spammy words.
 * @param {string} haystack
 * @param {string} needle
 * @param {number} [maxCount=12]
 * @returns {number}
 */
function countSubstring(haystack, needle, maxCount = 12) {
    if (!needle || !haystack) return 0;
    let count = 0;
    let pos = 0;
    while (count < maxCount) {
        const idx = haystack.indexOf(needle, pos);
        if (idx === -1) break;
        count++;
        pos = idx + needle.length;
    }
    return count;
}

/**
 * Snap a character range [start, end] cleanly to paragraph/line boundaries inside `content`.
 * @param {string} content
 * @param {number} center
 * @param {number} radius
 * @returns {{ start: number, end: number }}
 */
function expandToParagraphBounds(content, center, radius) {
    const len = content.length;
    let start = Math.max(0, center - radius);
    let end = Math.min(len, center + radius);

    // Snap start backward (up to 140 chars) or forward (up to 80 chars) to a newline
    if (start > 0) {
        const backNl = content.lastIndexOf('\n', start);
        if (backNl !== -1 && start - backNl <= 160) {
            start = backNl + 1;
        } else {
            const fwdNl = content.indexOf('\n', start);
            if (fwdNl !== -1 && fwdNl - start <= 100 && fwdNl < center) {
                start = fwdNl + 1;
            }
        }
    }

    // Snap end forward (up to 180 chars) or backward (up to 100 chars) to a newline
    if (end < len) {
        const fwdNl = content.indexOf('\n', end);
        if (fwdNl !== -1 && fwdNl - end <= 180) {
            end = fwdNl;
        } else {
            const backNl = content.lastIndexOf('\n', end);
            if (backNl !== -1 && end - backNl <= 100 && backNl > center) {
                end = backNl;
            }
        }
    }

    return { start, end };
}

/**
 * Truncate excerpt cleanly on sentence/newline boundary if it exceeds maxLen.
 * @param {string} text
 * @param {number} maxLen
 * @returns {string}
 */
function truncateCleanly(text, maxLen) {
    if (text.length <= maxLen) return text;
    if (maxLen <= 20) return text.slice(0, maxLen);
    const slice = text.slice(0, maxLen - 2);
    const cutIdx = Math.max(
        slice.lastIndexOf('\n'),
        slice.lastIndexOf('。'),
        slice.lastIndexOf('！'),
        slice.lastIndexOf('？'),
        slice.lastIndexOf('.'),
    );
    if (cutIdx > maxLen * 0.55) {
        return `${slice.slice(0, cutIdx + 1).trim()}……`;
    }
    return `${slice.trim()}……`;
}

/**
 * Find the best snippet window inside a chapter given matched phrases and query tokens.
 * @param {string} content
 * @param {string} contentLower
 * @param {string[]} queryPhrasesLower
 * @param {string[]} queryTokens
 * @param {number} radius
 * @param {Array<{ start: number, end: number }>} [usedRanges]
 * @returns {{ excerpt: string, start: number, end: number }}
 */
function extractBestExcerpt(content, contentLower, queryPhrasesLower, queryTokens, radius, usedRanges = []) {
    if (!content) return { excerpt: '', start: 0, end: 0 };

    const isOverlapping = (pos) => usedRanges.some(r => pos >= r.start - 60 && pos <= r.end + 60);

    // 1. Prefer exact phrase hits (longest phrases weighted highest)
    const candidateCenters = [];
    for (const phrase of queryPhrasesLower) {
        if (!phrase || phrase.length < 2) continue;
        let idx = contentLower.indexOf(phrase, 0);
        let hits = 0;
        while (idx !== -1 && hits < 8) {
            if (!isOverlapping(idx)) {
                candidateCenters.push({ pos: idx + Math.floor(phrase.length / 2), weight: phrase.length * 3 });
            }
            idx = contentLower.indexOf(phrase, idx + Math.max(1, phrase.length));
            hits++;
        }
    }

    let bestCenter = -1;
    if (candidateCenters.length > 0) {
        // Cluster-score candidates within radius window
        let bestClusterScore = -1;
        for (const c of candidateCenters) {
            let clusterScore = 0;
            for (const other of candidateCenters) {
                if (Math.abs(other.pos - c.pos) <= radius) {
                    clusterScore += other.weight;
                }
            }
            if (clusterScore > bestClusterScore) {
                bestClusterScore = clusterScore;
                bestCenter = c.pos;
            }
        }
    }

    // 2. Fallback: highest token-density paragraph
    if (bestCenter === -1 && queryTokens.length > 0) {
        const uniqueTokens = Array.from(new Set(queryTokens));
        const paras = content.split('\n');
        let cursor = 0;
        let bestParaScore = -1;
        let bestParaCenter = Math.min(content.length, Math.floor(radius * 0.8));

        for (const p of paras) {
            const pLen = p.length;
            if (pLen > 0 && !isOverlapping(cursor + Math.floor(pLen / 2))) {
                const pLow = p.toLowerCase();
                let score = 0;
                for (const tok of uniqueTokens) {
                    if (pLow.includes(tok)) {
                        score += tok.length >= 3 ? 2 : 1;
                    }
                }
                if (score > bestParaScore) {
                    bestParaScore = score;
                    bestParaCenter = cursor + Math.floor(pLen / 2);
                }
            }
            cursor += pLen + 1;
        }
        bestCenter = bestParaCenter;
    }

    if (bestCenter === -1) {
        bestCenter = 0;
    }

    const { start, end } = expandToParagraphBounds(content, bestCenter, radius);
    const prefix = start > 0 ? '……' : '';
    const suffix = end < content.length ? '……' : '';
    const body = content.slice(start, end).trim();
    return {
        excerpt: `${prefix}${body}${suffix}`,
        start,
        end,
    };
}

/**
 * Normalize and deduplicate search queries safely.
 * @param {string[]} queries
 * @returns {string[]}
 */
function sanitizeQueries(queries) {
    if (!Array.isArray(queries)) return [];
    const seen = new Set();
    const out = [];
    for (const q of queries) {
        if (typeof q !== 'string') continue;
        const cleaned = q.trim().slice(0, 60);
        if (cleaned.length < 2) continue;
        const key = cleaned.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(cleaned);
        if (out.length >= 12) break;
    }
    return out;
}

/**
 * Normalize chapter hint numbers safely.
 * @param {Array<number|string>} hints
 * @returns {number[]}
 */
function sanitizeChapterHints(hints) {
    if (!Array.isArray(hints)) return [];
    const seen = new Set();
    const out = [];
    for (const h of hints) {
        const n = typeof h === 'number' ? Math.floor(h) : parseInt(String(h), 10);
        if (Number.isFinite(n) && n > 0 && !seen.has(n)) {
            seen.add(n);
            out.push(n);
            if (out.length >= 8) break;
        }
    }
    return out;
}

/**
 * Fast inverted-index search engine cached per book version.
 */
export class NovelSearchIndex {
    constructor() {
        /** @type {Map<string, { cacheKey: string, docCount: number, docFreq: Map<string, number>, postings: Map<string, Array<{ chIdx: number, tf: number }>>, docLengths: number[], avgDocLen: number, titleLower: string[], contentLower: string[] }>} */
        this._cache = new Map();
    }

    /**
     * Build (or retrieve cached) inverted index for a single book.
     * @param {object} book
     */
    buildForBook(book) {
        const cacheKey = `${book.id}:${book.updatedAt || book.totalChars || 0}:${book.chapters?.length || 0}`;
        const existing = this._cache.get(book.id);
        if (existing && existing.cacheKey === cacheKey) {
            return existing;
        }

        const chapters = Array.isArray(book.chapters) ? book.chapters : [];
        const docCount = chapters.length;
        const docFreq = new Map();
        const postings = new Map();
        const docLengths = new Array(docCount);
        const titleLower = new Array(docCount);
        const contentLower = new Array(docCount);
        let totalLen = 0;

        for (let chIdx = 0; chIdx < docCount; chIdx++) {
            const ch = chapters[chIdx];
            const tStr = String(ch.title || '');
            const cStr = String(ch.content || '');
            titleLower[chIdx] = tStr.toLowerCase();
            contentLower[chIdx] = cStr.toLowerCase();

            // Weight title tokens slightly higher by repeating title once
            const tokens = tokenizeText(`${tStr}\n${tStr}\n${cStr}`);
            docLengths[chIdx] = tokens.length;
            totalLen += tokens.length;

            const tfMap = new Map();
            for (let i = 0; i < tokens.length; i++) {
                const tok = tokens[i];
                tfMap.set(tok, (tfMap.get(tok) || 0) + 1);
            }

            for (const [tok, tf] of tfMap) {
                docFreq.set(tok, (docFreq.get(tok) || 0) + 1);
                let list = postings.get(tok);
                if (!list) {
                    list = [];
                    postings.set(tok, list);
                }
                list.push({ chIdx, tf });
            }
        }

        const indexData = {
            cacheKey,
            docCount,
            docFreq,
            postings,
            docLengths,
            avgDocLen: docCount > 0 ? Math.max(1, totalLen / docCount) : 1,
            titleLower,
            contentLower,
        };
        this._cache.set(book.id, indexData);
        return indexData;
    }

    /**
     * Invalidate cache for a single book.
     * @param {string} bookId
     */
    invalidate(bookId) {
        this._cache.delete(bookId);
    }

    /**
     * Clear entire index cache.
     */
    clear() {
        this._cache.clear();
    }

    /**
     * Hybrid search across active books.
     * @param {Array<object>} books
     * @param {object} options
     * @param {string[]} [options.queries]
     * @param {Array<number|string>} [options.chapterHints]
     * @param {number} [options.topK=4]
     * @param {number} [options.snippetRadius=480]
     * @param {number} [options.maxInjectChars=3600]
     * @returns {{ results: Array<object>, totalChars: number, usedFallback: boolean }}
     */
    search(books, { queries = [], chapterHints = [], topK = 4, snippetRadius = 480, maxInjectChars = 3600 } = {}) {
        const cleanBooks = Array.isArray(books) ? books.filter(b => b && Array.isArray(b.chapters) && b.chapters.length > 0) : [];
        const cleanQueries = sanitizeQueries(queries);
        const cleanHints = sanitizeChapterHints(chapterHints);
        const hintSet = new Set(cleanHints);
        const safeTopK = Math.max(1, Math.min(12, Number(topK) || 4));
        const safeRadius = Math.max(120, Math.min(1500, Number(snippetRadius) || 480));
        const safeMaxChars = Math.max(400, Math.min(16000, Number(maxInjectChars) || 3600));

        if (cleanBooks.length === 0 || (cleanQueries.length === 0 && cleanHints.length === 0)) {
            return { results: [], totalChars: 0, usedFallback: false };
        }

        const k1 = 1.5;
        const b = 0.65;

        const queryLower = cleanQueries.map(q => q.toLowerCase());
        const queryTokenGroups = cleanQueries.map(q => Array.from(new Set(tokenizeText(q))));
        const allQueryTokens = Array.from(new Set(queryTokenGroups.flat()));

        const scoredCandidates = [];

        for (const book of cleanBooks) {
            const idxData = this.buildForBook(book);
            const N = idxData.docCount;
            if (N === 0) continue;

            const scores = new Float64Array(N);
            const matchedSetList = new Array(N);
            const queryHitBits = new Array(N);

            // 1. BM25 scoring across all unique query tokens
            for (const tok of allQueryTokens) {
                const list = idxData.postings.get(tok);
                if (!list) continue;
                const df = idxData.docFreq.get(tok) || 1;
                const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
                const lenBonus = tok.length >= 3 ? 1.25 : 1.0;

                for (let i = 0; i < list.length; i++) {
                    const { chIdx, tf } = list[i];
                    const docLen = idxData.docLengths[chIdx] || 1;
                    const norm = tf + k1 * (1 - b + b * (docLen / idxData.avgDocLen));
                    const bm25 = idf * ((tf * (k1 + 1)) / norm) * lenBonus;
                    scores[chIdx] += bm25;
                }
            }

            // 2. Exact phrase match, title match, multi-query coverage, chapter hint bonuses
            for (let chIdx = 0; chIdx < N; chIdx++) {
                const ch = book.chapters[chIdx];
                const tLow = idxData.titleLower[chIdx];
                const cLow = idxData.contentLower[chIdx];
                let bonus = 0;
                const matchedTerms = [];

                // Chapter hint boost
                if (hintSet.size > 0 && ((ch.chapterNumber != null && hintSet.has(ch.chapterNumber)) || hintSet.has(chIdx + 1))) {
                    bonus += 25;
                    matchedTerms.push(`第${ch.chapterNumber ?? (chIdx + 1)}章`);
                }

                let distinctQueryHits = 0;
                for (let qi = 0; qi < queryLower.length; qi++) {
                    const qLow = queryLower[qi];
                    const qOrig = cleanQueries[qi];
                    let qHit = false;

                    // Title exact hit
                    if (tLow.includes(qLow)) {
                        bonus += 10 + Math.min(qLow.length, 8);
                        qHit = true;
                        matchedTerms.push(qOrig);
                    }

                    // Body exact phrase hit
                    const bodyCount = countSubstring(cLow, qLow, 10);
                    if (bodyCount > 0) {
                        bonus += (6 + Math.min(qLow.length * 1.5, 10)) * (1 + Math.log2(bodyCount));
                        qHit = true;
                        if (!matchedTerms.includes(qOrig)) matchedTerms.push(qOrig);
                    }

                    if (qHit) distinctQueryHits++;
                }

                if (distinctQueryHits > 1) {
                    bonus += (distinctQueryHits - 1) * 5;
                }

                const totalScore = scores[chIdx] + bonus;
                if (totalScore > 0.01) {
                    matchedSetList[chIdx] = matchedTerms;
                    queryHitBits[chIdx] = distinctQueryHits;
                    scoredCandidates.push({
                        book,
                        idxData,
                        chIdx,
                        ch,
                        score: Number(totalScore.toFixed(2)),
                        matchedTerms,
                    });
                }
            }
        }

        // Sort descending by score
        scoredCandidates.sort((a, b) => b.score - a.score);

        const picked = scoredCandidates.slice(0, safeTopK);
        const results = [];
        let totalChars = 0;
        /** @type {Map<string, Array<{ start: number, end: number }>>} */
        const usedRangesByChapter = new Map();

        for (const item of picked) {
            if (totalChars >= safeMaxChars) break;
            const remaining = safeMaxChars - totalChars;
            const effectiveRadius = Math.min(safeRadius, Math.max(120, Math.floor((remaining - 40) / 2)));
            const rangeKey = `${item.book.id}:${item.chIdx}`;
            const usedRanges = usedRangesByChapter.get(rangeKey) || [];

            const { excerpt, start, end } = extractBestExcerpt(
                item.ch.content,
                item.idxData.contentLower[item.chIdx],
                queryLower,
                allQueryTokens,
                effectiveRadius,
                usedRanges,
            );

            let finalExcerpt = excerpt;
            if (finalExcerpt.length > remaining) {
                finalExcerpt = truncateCleanly(finalExcerpt, remaining);
            }
            if (!finalExcerpt) continue;

            usedRanges.push({ start, end });
            usedRangesByChapter.set(rangeKey, usedRanges);
            totalChars += finalExcerpt.length;

            results.push({
                bookId: item.book.id,
                bookTitle: item.book.title,
                chapterIndex: item.chIdx,
                chapterNumber: item.ch.chapterNumber,
                chapterTitle: item.ch.title,
                score: item.score,
                matchedTerms: item.matchedTerms,
                excerpt: finalExcerpt,
            });
        }

        return {
            results,
            totalChars,
            usedFallback: false,
        };
    }

    /**
     * Direct chapter reader for chapter hints and native Tool Calling.
     * @param {Array<object>} books
     * @param {object} options
     * @param {string} [options.bookTitle]
     * @param {number|null} [options.chapterNumber]
     * @param {string} [options.chapterQuery]
     * @param {number} [options.maxChars=4000]
     * @returns {object|null}
     */
    readChapter(books, { bookTitle = '', chapterNumber = null, chapterQuery = '', maxChars = 4000 } = {}) {
        const cleanBooks = Array.isArray(books) ? books.filter(b => b && Array.isArray(b.chapters) && b.chapters.length > 0) : [];
        if (cleanBooks.length === 0) return null;

        let candidateBooks = cleanBooks;
        if (bookTitle && bookTitle.trim()) {
            const btLow = bookTitle.trim().toLowerCase();
            const filtered = cleanBooks.filter(b => String(b.title || '').toLowerCase().includes(btLow));
            if (filtered.length > 0) candidateBooks = filtered;
        }

        const num = chapterNumber != null && chapterNumber !== '' ? Number(chapterNumber) : null;
        const cqLow = chapterQuery ? chapterQuery.trim().toLowerCase() : '';

        for (const book of candidateBooks) {
            if (Number.isFinite(num) && num > 0) {
                const byNum = book.chapters.find(ch => ch.chapterNumber === num);
                if (byNum) {
                    return {
                        bookId: book.id,
                        bookTitle: book.title,
                        chapterIndex: byNum.index,
                        chapterNumber: byNum.chapterNumber,
                        chapterTitle: byNum.title,
                        content: truncateCleanly(byNum.content, maxChars),
                        truncated: byNum.content.length > maxChars,
                    };
                }
                if (num >= 1 && num <= book.chapters.length) {
                    const byIdx = book.chapters[num - 1];
                    return {
                        bookId: book.id,
                        bookTitle: book.title,
                        chapterIndex: byIdx.index,
                        chapterNumber: byIdx.chapterNumber,
                        chapterTitle: byIdx.title,
                        content: truncateCleanly(byIdx.content, maxChars),
                        truncated: byIdx.content.length > maxChars,
                    };
                }
            }

            if (cqLow) {
                const byTitle = book.chapters.find(ch => String(ch.title || '').toLowerCase().includes(cqLow));
                if (byTitle) {
                    return {
                        bookId: book.id,
                        bookTitle: book.title,
                        chapterIndex: byTitle.index,
                        chapterNumber: byTitle.chapterNumber,
                        chapterTitle: byTitle.title,
                        content: truncateCleanly(byTitle.content, maxChars),
                        truncated: byTitle.content.length > maxChars,
                    };
                }
            }
        }

        return null;
    }
}

/**
 * Extract high-signal search queries locally with ZERO LLM calls.
 * Used as a fallback when planner API fails in forced-lookup / rewrite mode,
 * or when planner queries return empty results.
 * @param {Array<{ is_user?: boolean, mes?: string }>} recentMessages
 * @param {string} [previousReply='']
 * @param {string} [customHint='']
 * @returns {{ queries: string[], chapterHints: number[] }}
 */
export function extractLocalFallbackQueries(recentMessages = [], previousReply = '', customHint = '') {
    const queries = [];
    const seen = new Set();
    const chapterHints = [];
    const seenChapters = new Set();

    const addQuery = (term) => {
        if (!term) return;
        const cleaned = term.trim().slice(0, 24);
        if (cleaned.length < 2) return;
        const low = cleaned.toLowerCase();
        if (seen.has(low) || EXTRA_FILLER_WORDS.has(cleaned) || isAllStopwords(cleaned)) return;
        seen.add(low);
        queries.push(cleaned);
    };

    const addChapterFromText = (text) => {
        if (!text) return;
        let m;
        CHAPTER_REF_RE.lastIndex = 0;
        while ((m = CHAPTER_REF_RE.exec(text)) !== null) {
            const num = chineseNumToInt(m[1]);
            if (num && !seenChapters.has(num)) {
                seenChapters.add(num);
                chapterHints.push(num);
            }
        }
    };

    // 1. User's explicit custom hint (highest priority)
    if (customHint && typeof customHint === 'string') {
        addChapterFromText(customHint);
        const parts = customHint.split(/[\s,，、;；/|+]+/);
        for (const p of parts) {
            addQuery(p);
        }
    }

    const lastUserMsg = [...(Array.isArray(recentMessages) ? recentMessages : [])]
        .reverse()
        .find(m => m && m.is_user && m.mes)?.mes || '';

    const combined = `${customHint || ''}\n${lastUserMsg}\n${previousReply || ''}`;

    // 2. Explicit chapter references
    addChapterFromText(combined);

    // 3. Quoted entities / titles / skills
    for (const re of QUOTED_TERM_RES) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(combined)) !== null) {
            addQuery(m[1]);
            if (queries.length >= 8) break;
        }
    }

    // 4. Salient CJK chunks from lastUserMsg first, then previousReply
    const extractChunks = (text, maxAdd) => {
        if (!text) return;
        // Strip HTML tags
        const plain = text.replace(/<[^>]+>/g, ' ');
        const freq = new Map();
        const runs = plain.match(/[\u4e00-\u9fff]{2,}/g) || [];
        for (const run of runs) {
            // Prefer 2-4 char segments split around stopwords
            const subParts = run.split(/[的了是在我有和就不人都上也很到说要去你会着没有看这那他她它吗呢吧啊被把给对从向于与及或而但]/);
            for (const sp of subParts) {
                if (sp.length < 2) continue;
                if (sp.length <= 4) {
                    if (!EXTRA_FILLER_WORDS.has(sp)) {
                        freq.set(sp, (freq.get(sp) || 0) + 1);
                    }
                } else {
                    for (let i = 0; i <= sp.length - 3; i += 2) {
                        const seg = sp.slice(i, i + 3);
                        if (!EXTRA_FILLER_WORDS.has(seg) && !isAllStopwords(seg)) {
                            freq.set(seg, (freq.get(seg) || 0) + 1);
                        }
                    }
                }
            }
        }

        const ranked = Array.from(freq.entries())
            .sort((a, b) => (b[1] * 2 + Math.min(b[0].length, 4)) - (a[1] * 2 + Math.min(a[0].length, 4)));

        let added = 0;
        for (const [term] of ranked) {
            if (added >= maxAdd || queries.length >= 10) break;
            const before = queries.length;
            addQuery(term);
            if (queries.length > before) added++;
        }
    };

    extractChunks(lastUserMsg, 4);
    if (queries.length < 6) {
        extractChunks(previousReply, 3);
    }

    return {
        queries: queries.slice(0, 6),
        chapterHints: chapterHints.slice(0, 5),
    };
}
