/**
 * 畫面文字辨識多區域選取幾何運算（0..10000 整數格網，0.01% 精度，支援 1080p／4K 單像素微調）
 * 支援：
 * - replace：取代為單一新框
 * - add（Shift＋拖曳）：增加選取範圍（支援多個獨立分離區域或自動聯集合併）
 * - subtract（Alt＋拖曳）：從既有選取範圍（或全螢幕）扣除指定區域
 * - SVG even-odd 遮罩與合併外輪廓（相鄰邊自動相消，無內部接縫線）
 */

export const REGION_GRID = 10000;
const FULL_GRID_RECT = Object.freeze({ x: 0, y: 0, width: REGION_GRID, height: REGION_GRID });

function toGridRect(rect) {
  if (!rect) return null;
  const x = Math.max(0, Math.min(REGION_GRID - 1, Math.round(rect.x * REGION_GRID)));
  const y = Math.max(0, Math.min(REGION_GRID - 1, Math.round(rect.y * REGION_GRID)));
  const right = Math.max(x, Math.min(REGION_GRID, Math.round((rect.x + rect.width) * REGION_GRID)));
  const bottom = Math.max(y, Math.min(REGION_GRID, Math.round((rect.y + rect.height) * REGION_GRID)));
  const width = right - x;
  const height = bottom - y;
  return width > 0 && height > 0 ? { x, y, width, height } : null;
}

function fromGridRect(rect) {
  return {
    x: rect.x / REGION_GRID,
    y: rect.y / REGION_GRID,
    width: rect.width / REGION_GRID,
    height: rect.height / REGION_GRID,
  };
}

function subtractGridRect(rect, cut) {
  const right = rect.x + rect.width, bottom = rect.y + rect.height;
  const x = Math.max(rect.x, cut.x), y = Math.max(rect.y, cut.y);
  const endX = Math.min(right, cut.x + cut.width), endY = Math.min(bottom, cut.y + cut.height);
  if (x >= endX || y >= endY) return [rect];
  return [
    { x: rect.x, y: rect.y, width: rect.width, height: y - rect.y },
    { x: rect.x, y: endY, width: rect.width, height: bottom - endY },
    { x: rect.x, y, width: x - rect.x, height: endY - y },
    { x: endX, y, width: right - endX, height: endY - y },
  ].filter(piece => piece.width > 0 && piece.height > 0);
}

function mergeAdjacentGrid(rects, pos, size, across, breadth) {
  rects.sort((a, b) => a[across] - b[across] || a[breadth] - b[breadth] || a[pos] - b[pos]);
  const merged = [];
  for (const rect of rects) {
    const prev = merged.at(-1);
    if (prev && prev[across] === rect[across] && prev[breadth] === rect[breadth] && prev[pos] + prev[size] === rect[pos]) {
      merged[merged.length - 1] = { ...prev, [size]: prev[size] + rect[size] };
    } else {
      merged.push(rect);
    }
  }
  return merged;
}

function canonicalizeGridPieces(pieces) {
  let current = pieces.filter(p => p.width > 0 && p.height > 0);
  if (current.length === 0) return [];
  const totalArea = current.reduce((sum, p) => sum + p.width * p.height, 0);
  if (totalArea >= REGION_GRID * REGION_GRID) return null; // 全螢幕
  let before;
  do {
    before = current.length;
    current = mergeAdjacentGrid(current, 'x', 'width', 'y', 'height');
    current = mergeAdjacentGrid(current, 'y', 'height', 'x', 'width');
  } while (before !== current.length);
  return current;
}

/**
 * 套用拖曳筆刷至目前多區域清單。
 * @param {Array<{x:number,y:number,width:number,height:number}>|null} baseRegions null/空陣列代表全螢幕
 * @param {'replace'|'add'|'subtract'} mode
 * @param {{x:number,y:number,width:number,height:number}} rawRect
 * @returns {Array<{x:number,y:number,width:number,height:number}>|null} null 代表全螢幕
 */
export function applyRegionBrush(baseRegions, mode, rawRect) {
  const cut = toGridRect(rawRect);
  if (!cut) return baseRegions && baseRegions.length ? baseRegions.map(r => ({ ...r })) : null;
  const hasBase = Array.isArray(baseRegions) && baseRegions.length > 0;
  const baseGrid = hasBase ? baseRegions.map(toGridRect).filter(Boolean) : null;

  let pieces;
  if (mode === 'replace') {
    pieces = [cut];
  } else if (mode === 'add') {
    // 若原本為全螢幕，Shift＋拖曳直接建立第一塊指定區域，避免無反應
    if (!baseGrid || baseGrid.length === 0) {
      pieces = [cut];
    } else {
      pieces = baseGrid.flatMap(piece => subtractGridRect(piece, cut));
      pieces.push(cut);
    }
  } else if (mode === 'subtract') {
    const startGrid = baseGrid && baseGrid.length > 0 ? baseGrid : [FULL_GRID_RECT];
    pieces = startGrid.flatMap(piece => subtractGridRect(piece, cut));
  } else {
    pieces = [cut];
  }

  const normalized = canonicalizeGridPieces(pieces);
  if (normalized === null || normalized.length === 0) return null;
  return normalized.map(fromGridRect);
}

/**
 * 更新多區域中的單一索引項目並維持不重疊規範化。
 */
export function replaceRegionAt(baseRegions, index, rawRect) {
  if (!Array.isArray(baseRegions) || index < 0 || index >= baseRegions.length) {
    return applyRegionBrush(baseRegions, 'replace', rawRect);
  }
  const updated = toGridRect(rawRect);
  if (!updated) return baseRegions.map(r => ({ ...r }));
  const others = baseRegions
    .filter((_, i) => i !== index)
    .map(toGridRect)
    .filter(Boolean)
    .flatMap(piece => subtractGridRect(piece, updated));
  others.push(updated);
  const normalized = canonicalizeGridPieces(others);
  if (normalized === null || normalized.length === 0) return null;
  return normalized.map(fromGridRect);
}

function gridRectPath({ x, y, width, height }) {
  return `M${x} ${y}h${width}v${height}h-${width}Z`;
}

export function regionBrushPath(rect) {
  const g = toGridRect(rect);
  return g ? gridRectPath(g) : '';
}

export function regionsToShadePath(regions) {
  if (!Array.isArray(regions) || regions.length === 0) return '';
  const grid = regions.map(toGridRect).filter(Boolean);
  if (!grid.length) return '';
  return gridRectPath(FULL_GRID_RECT) + grid.map(gridRectPath).join('');
}

export function regionsToOutlinePath(regions) {
  if (!Array.isArray(regions) || regions.length === 0) return '';
  const grid = regions.map(toGridRect).filter(Boolean);
  if (!grid.length) return '';
  const rows = new Map();
  const cols = new Map();
  function toggle(edges, at, start, end) {
    if (!edges.has(at)) edges.set(at, new Set());
    const ends = edges.get(at);
    for (const p of [start, end]) {
      if (ends.has(p)) ends.delete(p);
      else ends.add(p);
    }
  }
  for (const { x, y, width, height } of grid) {
    toggle(rows, y, x, x + width);
    toggle(rows, y + height, x, x + width);
    toggle(cols, x, y, y + height);
    toggle(cols, x + width, y, y + height);
  }
  const lines = [];
  for (const edges of [rows, cols]) {
    for (const [at, ends] of edges) {
      const points = [...ends].sort((a, b) => a - b);
      for (let i = 0; i < points.length; i += 2) {
        lines.push(edges === rows ? `M${points[i]} ${at}H${points[i + 1]}` : `M${at} ${points[i]}V${points[i + 1]}`);
      }
    }
  }
  return lines.join('');
}

export function regionsCoverageRatio(regions) {
  if (!Array.isArray(regions) || regions.length === 0) return 1;
  const grid = regions.map(toGridRect).filter(Boolean);
  const area = grid.reduce((sum, r) => sum + r.width * r.height, 0);
  return Math.min(1, area / (REGION_GRID * REGION_GRID));
}
