/* ==============================================================================
   SUB Tool — 備註類別單一事實來源 ("src/note-categories.js")
   ==============================================================================
   零相依純資料模組：供 notes.js、project.js、timeline-renderer.js、history.js、
   delivery-submission.js 共用，避免循環依賴並確保三類別定義與配色全站一致。
   ============================================================================== */

export const DEFAULT_NOTE_CATEGORY = 'note';

export const NOTE_CATEGORIES = Object.freeze([
  Object.freeze({
    id: 'note',
    label: '備註用',
    shortLabel: '備註',
    keyHint: 'V',
    rulerFill: '#f0a030',
    rulerStroke: '#ffcc60',
    chapterPrefix: '備註',
  }),
  Object.freeze({
    id: 'card',
    label: '字卡用',
    shortLabel: '字卡',
    keyHint: 'M',
    rulerFill: '#38bdf8',
    rulerStroke: '#93c5fd',
    chapterPrefix: '字卡用',
  }),
  Object.freeze({
    id: 'translate',
    label: '翻譯用',
    shortLabel: '翻譯',
    keyHint: 'N',
    rulerFill: '#34d399',
    rulerStroke: '#6ee7b7',
    chapterPrefix: '翻譯用',
  }),
]);

const CATEGORY_MAP = new Map(NOTE_CATEGORIES.map(item => [item.id, item]));

export function isNoteCategory(value) {
  return typeof value === 'string' && CATEGORY_MAP.has(value);
}

export function normalizeNoteCategory(value) {
  return isNoteCategory(value) ? value : DEFAULT_NOTE_CATEGORY;
}

export function getNoteCategoryMeta(value) {
  return CATEGORY_MAP.get(normalizeNoteCategory(value));
}
