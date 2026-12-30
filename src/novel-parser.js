/**
 * Novel TXT decoding, normalization, chapter splitting, and compact TOC builder.
 * Pure module — zero DOM dependencies.
 */

const MAX_HEADING_LINE_LEN = 65;
const MIN_BODY_BETWEEN_HEADINGS = 40;
const FALLBACK_CHUNK_SIZE = 3000;
const LONG_CHAPTER_LIMIT = 12000;
const LONG_CHAPTER_TARGET = 5000;

const CN_DIGITS = {
    零: 0, 〇: 0,
    一: 1, 壹: 1,
    二: 2, 两: 2, 貳: 2, 贰: 2,
    三: 3, 叁: 3,
    四: 4, 肆: 4,
    五: 5, 伍: 5,
    六: 6, 陆: 6,
    七: 7, 柒: 7,
    八: 8, 捌: 8,
    九: 9, 玖: 9,
};

const CN_UNITS = {
    十: 10, 拾: 10,
    百: 100, 佰: 100,
    千: 1000, 仟: 1000,
    万: 10000, 萬: 10000,
};

const CHAPTER_HEADING_RES = [
    /^\s*(第[零〇一二三四五六七八九十百千万兩两壹贰貳叁肆伍陆柒捌玖拾佰仟萬0-9]{1,8}[章节回卷集部篇])(?:[\s：:、\-—·．.]*(.*))?$/,
    /^\s*((?:序章|序幕|楔子|引子|前言|尾声|终章|后记|番外[零〇一二三四五六七八九十0-9]*))(?:[\s：:、\-—·．.](.*))?$/,
    /^\s*((?:Chapter|Part|Prologue|Epilogue|Volume)\s+[0-9IVXLC]+)(?:[\s：:、\-—·．.]*(.*))?$/i,
];

const CHAPTER_NUM_EXTRACT_RE = /第([零〇一二三四五六七八九十百千万两0-9]{1,8})[章节回卷集部篇]/;
const EN_CHAPTER_NUM_RE = /^(?:Chapter|Part|Volume)\s+([0-9]+|[IVXLC]+)\b/i;

/**
 * Convert Chinese numeral string (e.g. "四十二", "一百零八", "两千零三") to integer.
 * Returns null if unable to parse as a positive integer.
 * @param {string} raw
 * @returns {number|null}
 */
export function chineseNumToInt(raw) {
    if (!raw || typeof raw !== 'string') return null;
    const str = raw.trim();
    if (!str) return null;

    if (/^[0-9]+$/.test(str)) {
        const n = parseInt(str, 10);
        return Number.isFinite(n) && n > 0 ? n : null;
    }

    // Check positional-digit Chinese style like "一二三"
    if ([...str].every(ch => Object.prototype.hasOwnProperty.call(CN_DIGITS, ch))) {
        let num = 0;
        for (const ch of str) {
            num = num * 10 + CN_DIGITS[ch];
        }
        return num > 0 ? num : null;
    }

    let total = 0;
    let section = 0;
    let currentDigit = 0;
    let hasAny = false;

    for (const ch of str) {
        if (Object.prototype.hasOwnProperty.call(CN_DIGITS, ch)) {
            currentDigit = CN_DIGITS[ch];
            hasAny = true;
        } else if (Object.prototype.hasOwnProperty.call(CN_UNITS, ch)) {
            const unit = CN_UNITS[ch];
            hasAny = true;
            if (unit === 10000) {
                section = (section + currentDigit) * unit;
                total += section;
                section = 0;
                currentDigit = 0;
            } else {
                const multiplier = currentDigit === 0 && unit === 10 && section === 0 ? 1 : (currentDigit === 0 ? 0 : currentDigit);
                section += multiplier * unit;
                currentDigit = 0;
            }
        } else {
            return null;
        }
    }

    const result = total + section + currentDigit;
    return hasAny && result > 0 ? result : null;
}

/**
 * Convert simple Roman numerals to integer (for English chapters).
 * @param {string} raw
 * @returns {number|null}
 */
function romanToInt(raw) {
    const map = { I: 1, V: 5, X: 10, L: 50, C: 100 };
    const s = raw.toUpperCase();
    let total = 0;
    for (let i = 0; i < s.length; i++) {
        const cur = map[s[i]];
        if (!cur) return null;
        const next = map[s[i + 1]] || 0;
        total += cur < next ? -cur : cur;
    }
    return total > 0 ? total : null;
}

/**
 * Extract numeric chapter number from a heading string if present.
 * @param {string} title
 * @returns {number|null}
 */
export function extractChapterNumber(title) {
    if (!title) return null;
    const cnMatch = title.match(CHAPTER_NUM_EXTRACT_RE);
    if (cnMatch) {
        return chineseNumToInt(cnMatch[1]);
    }
    const enMatch = title.match(EN_CHAPTER_NUM_RE);
    if (enMatch) {
        if (/^[0-9]+$/.test(enMatch[1])) return parseInt(enMatch[1], 10);
        return romanToInt(enMatch[1]);
    }
    return null;
}

/**
 * Decode an ArrayBuffer or Uint8Array containing TXT novel data.
 * Detects BOM (UTF-8 / UTF-16 LE / UTF-16 BE), then tries strict UTF-8,
 * then falls back to GB18030 (covers GBK / GB2312 / GB18030 Chinese TXTs).
 * @param {ArrayBuffer|Uint8Array} arrayBuffer
 * @returns {{ text: string, encoding: string }}
 */
export function decodeTextBuffer(arrayBuffer) {
    const bytes = arrayBuffer instanceof Uint8Array
        ? arrayBuffer
        : new Uint8Array(arrayBuffer);

    if (bytes.length === 0) {
        return { text: '', encoding: 'utf-8' };
    }

    // UTF-8 BOM: EF BB BF
    if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
        const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(3));
        return { text, encoding: 'utf-8-bom' };
    }

    // UTF-16 LE BOM: FF FE
    if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
        try {
            const text = new TextDecoder('utf-16le', { fatal: false }).decode(bytes.subarray(2));
            return { text, encoding: 'utf-16le' };
        } catch {
            // Fall through
        }
    }

    // UTF-16 BE BOM: FE FF
    if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
        try {
            const text = new TextDecoder('utf-16be', { fatal: false }).decode(bytes.subarray(2));
            return { text, encoding: 'utf-16be' };
        } catch {
            // Fall through
        }
    }

    // Strict UTF-8 check
    try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        return { text, encoding: 'utf-8' };
    } catch {
        // Not valid UTF-8, fall back to GB18030
    }

    try {
        const text = new TextDecoder('gb18030', { fatal: false }).decode(bytes);
        return { text, encoding: 'gb18030' };
    } catch {
        const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
        return { text, encoding: 'utf-8-lossy' };
    }
}

/**
 * Normalize line endings and excessive blank lines.
 * @param {string} rawText
 * @returns {string}
 */
export function normalizeNovelText(rawText) {
    if (!rawText) return '';
    return String(rawText)
        .replace(/^\uFEFF/, '')
        .replace(/\r\n/g, '\n')
        .replace(/\r/g, '\n')
        .replace(/\n{4,}/g, '\n\n\n')
        .trim();
}

/**
 * Match a single trimmed line against chapter heading patterns.
 * @param {string} line
 * @returns {string|null} normalized title if heading, else null
 */
function matchChapterHeading(line) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.length > MAX_HEADING_LINE_LEN) return null;
    for (const re of CHAPTER_HEADING_RES) {
        if (re.test(trimmed)) {
            return trimmed.replace(/\s+/g, ' ');
        }
    }
    return null;
}

/**
 * Split a long block of text into chunks near targetSize respecting paragraph boundaries.
 * @param {string} text
 * @param {number} targetSize
 * @returns {string[]}
 */
function splitByParagraphs(text, targetSize) {
    const paragraphs = text.split('\n');
    const chunks = [];
    let buffer = '';

    for (const para of paragraphs) {
        const candidate = buffer ? `${buffer}\n${para}` : para;
        if (candidate.length > targetSize && buffer.length >= targetSize * 0.45) {
            chunks.push(buffer.trim());
            buffer = para;
        } else if (para.length > targetSize * 1.4 && !buffer) {
            // Single gigantic paragraph without newlines: slice cleanly on sentence punctuation
            let start = 0;
            while (start < para.length) {
                let end = Math.min(para.length, start + targetSize);
                if (end < para.length) {
                    const punctIdx = Math.max(
                        para.lastIndexOf('。', end),
                        para.lastIndexOf('！', end),
                        para.lastIndexOf('？', end),
                        para.lastIndexOf('.', end),
                        para.lastIndexOf('!', end),
                        para.lastIndexOf('?', end),
                    );
                    if (punctIdx > start + targetSize * 0.5) {
                        end = punctIdx + 1;
                    }
                }
                const part = para.slice(start, end).trim();
                if (part) chunks.push(part);
                start = end;
            }
            buffer = '';
        } else {
            buffer = candidate;
        }
    }

    if (buffer.trim()) {
        chunks.push(buffer.trim());
    }
    return chunks;
}

/**
 * Format sub-part suffix for split oversized chapters.
 * @param {number} partIdx
 * @param {number} totalParts
 * @returns {string}
 */
function formatPartSuffix(partIdx, totalParts) {
    if (totalParts === 2) return partIdx === 0 ? ' (上)' : ' (下)';
    if (totalParts === 3) return partIdx === 0 ? ' (上)' : (partIdx === 1 ? ' (中)' : ' (下)');
    return ` (${partIdx + 1}/${totalParts})`;
}

/**
 * Parse raw novel text into structured searchable chapters.
 * @param {string} rawText
 * @param {string} [fileName='']
 * @returns {{ chapters: Array<{ index: number, chapterNumber: number|null, title: string, content: string, charLength: number, charStart: number, charEnd: number, preview: string }>, totalChars: number, chapterCount: number }}
 */
export function parseNovelIntoChapters(rawText, fileName = '') {
    const normalized = normalizeNovelText(rawText);
    if (!normalized) {
        return { chapters: [], totalChars: 0, chapterCount: 0 };
    }

    const lines = normalized.split('\n');
    const rawHeadings = [];

    for (let i = 0; i < lines.length; i++) {
        const heading = matchChapterHeading(lines[i]);
        if (heading) {
            rawHeadings.push({ lineIdx: i, title: heading });
        }
    }

    // Build candidate sections while merging false-positive TOC lines (body < 40 chars)
    const sections = [];
    if (rawHeadings.length > 0) {
        // Group consecutive TOC headings at the front of a book (or mid-book index pages)
        const validHeadings = [];
        for (let i = 0; i < rawHeadings.length; i++) {
            const cur = rawHeadings[i];
            const nextLineIdx = i + 1 < rawHeadings.length ? rawHeadings[i + 1].lineIdx : lines.length;
            const bodyLen = lines
                .slice(cur.lineIdx + 1, nextLineIdx)
                .join('\n')
                .trim().length;

            if (bodyLen >= MIN_BODY_BETWEEN_HEADINGS || i === rawHeadings.length - 1) {
                validHeadings.push(cur);
            }
        }

        // Preserve prologue/front-matter text before first valid heading
        if (validHeadings.length > 0) {
            const firstIdx = validHeadings[0].lineIdx;
            const prologueText = lines.slice(0, firstIdx).join('\n').trim();
            if (prologueText.length >= 60) {
                // Only keep meaningful front matter; strip pure TOC if it looks like a list of headings
                const prologueLines = prologueText.split('\n').filter(l => l.trim());
                const headingLikeRatio = prologueLines.length > 0
                    ? prologueLines.filter(l => matchChapterHeading(l)).length / prologueLines.length
                    : 0;
                if (headingLikeRatio < 0.65) {
                    sections.push({
                        title: '序言 / 开头',
                        chapterNumber: null,
                        content: prologueText,
                    });
                }
            }

            for (let i = 0; i < validHeadings.length; i++) {
                const startLine = validHeadings[i].lineIdx;
                const endLine = i + 1 < validHeadings.length ? validHeadings[i + 1].lineIdx : lines.length;
                const content = lines.slice(startLine + 1, endLine).join('\n').trim();
                const title = validHeadings[i].title;
                if (!content && sections.length > 0) continue;
                sections.push({
                    title,
                    chapterNumber: extractChapterNumber(title),
                    content: content || title,
                });
            }
        }
    }

    // Fallback: chapterless TXT (fewer than 2 valid chapters)
    let finalRawSections = sections;
    if (sections.length < 2) {
        const chunks = splitByParagraphs(normalized, FALLBACK_CHUNK_SIZE);
        const baseName = fileName ? fileName.replace(/\.txt$/i, '') : '';
        finalRawSections = chunks.map((content, idx) => ({
            title: baseName ? `片段 ${idx + 1}` : `片段 ${idx + 1}`,
            chapterNumber: idx + 1,
            content,
        }));
    } else {
        // Sub-split overly long chapters for crisp search granularity
        const expanded = [];
        for (const sec of sections) {
            if (sec.content.length > LONG_CHAPTER_LIMIT) {
                const parts = splitByParagraphs(sec.content, LONG_CHAPTER_TARGET);
                parts.forEach((part, pIdx) => {
                    expanded.push({
                        title: `${sec.title}${formatPartSuffix(pIdx, parts.length)}`,
                        chapterNumber: sec.chapterNumber,
                        content: part,
                    });
                });
            } else {
                expanded.push(sec);
            }
        }
        finalRawSections = expanded;
    }

    let cursor = 0;
    const chapters = finalRawSections.map((sec, index) => {
        const charLength = sec.content.length;
        const charStart = cursor;
        const charEnd = cursor + charLength;
        cursor = charEnd + 1;
        return {
            index,
            chapterNumber: sec.chapterNumber,
            title: sec.title,
            content: sec.content,
            charLength,
            charStart,
            charEnd,
            preview: sec.content.slice(0, 120).replace(/\s+/g, ' ').trim(),
        };
    });

    const totalChars = chapters.reduce((sum, ch) => sum + ch.charLength, 0);
    return {
        chapters,
        totalChars,
        chapterCount: chapters.length,
    };
}

/**
 * Build a compact Table of Contents digest across active books for the planner prompt.
 * Evenly samples chapters when books have many chapters so prompt stays lightweight.
 * @param {Array<{ title: string, totalChars: number, chapterCount: number, chapters: Array<{ title: string, chapterNumber: number|null }> }>} books
 * @param {number} [maxEntries=80]
 * @returns {string}
 */
export function buildCompactToc(books, maxEntries = 80) {
    if (!Array.isArray(books) || books.length === 0) return '';
    const perBookQuota = Math.max(8, Math.floor(maxEntries / books.length));
    const lines = [];

    for (const book of books) {
        const chapters = Array.isArray(book.chapters) ? book.chapters : [];
        const total = chapters.length;
        const charsWan = ((book.totalChars || 0) / 10000).toFixed(1);
        lines.push(`《${book.title}》（共 ${total} 节/章，约 ${charsWan} 万字）`);

        if (total === 0) continue;

        if (total <= perBookQuota) {
            const titles = chapters.map(ch => ch.title).join(' | ');
            lines.push(`目录：${titles}`);
        } else {
            // Take start, evenly sampled middle, and end
            const headCount = Math.max(3, Math.floor(perBookQuota * 0.25));
            const tailCount = Math.max(3, Math.floor(perBookQuota * 0.2));
            const midQuota = Math.max(2, perBookQuota - headCount - tailCount);
            const picked = new Set();

            for (let i = 0; i < headCount && i < total; i++) picked.add(i);
            const midStart = headCount;
            const midEnd = total - tailCount - 1;
            if (midEnd >= midStart) {
                const span = midEnd - midStart + 1;
                for (let k = 0; k < midQuota; k++) {
                    const idx = midStart + Math.floor((k * span) / midQuota);
                    if (idx < total) picked.add(idx);
                }
            }
            for (let i = Math.max(0, total - tailCount); i < total; i++) picked.add(i);

            const sortedIdx = Array.from(picked).sort((a, b) => a - b);
            const parts = [];
            for (let i = 0; i < sortedIdx.length; i++) {
                const idx = sortedIdx[i];
                if (i > 0 && idx - sortedIdx[i - 1] > 1) {
                    parts.push('…');
                }
                parts.push(chapters[idx].title);
            }
            lines.push(`目录抽样：${parts.join(' | ')}`);
        }
    }

    return lines.join('\n');
}
