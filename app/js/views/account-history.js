// Pure helper for mapping saved public [date, rating] history points to SVG plot coordinates.

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseUtcDate(date) {
  if (typeof date !== 'string') return null;
  const m = DATE_RE.exec(date.trim());
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const ts = Date.UTC(y, mo - 1, d);
  const dt = new Date(ts);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return ts;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

/**
 * Formats a signed rating delta (e.g. "+25", "-12", "0").
 */
export function formatRatingDelta(delta) {
  return delta > 0 ? `+${delta}` : String(delta);
}

/**
 * Validates [date, rating] pairs, sorts them chronologically, and maps them to SVG coordinates.
 */
export function buildRatingHistoryPlot(rawPoints, { width = 240, height = 56, padding = 6 } = {}) {
  const valid = [];
  if (Array.isArray(rawPoints)) {
    for (const pt of rawPoints) {
      if (!Array.isArray(pt) || pt.length < 2) continue;
      const date = typeof pt[0] === 'string' ? pt[0].trim() : '';
      const ts = parseUtcDate(date);
      const rating = pt[1];
      if (ts === null || typeof rating !== 'number' || !Number.isFinite(rating) || rating < 0 || rating > 4000) continue;
      valid.push({ date, rating, ts });
    }
  }

  valid.sort((a, b) => a.ts - b.ts);

  if (valid.length === 0) {
    return {
      count: 0,
      points: [],
      polyline: '',
      start: null,
      end: null,
      delta: null,
      minRating: null,
      maxRating: null,
      width,
      height,
    };
  }

  const plotWidth = Math.max(1, width - padding * 2);
  const plotHeight = Math.max(1, height - padding * 2);
  const first = valid[0];
  const last = valid[valid.length - 1];
  const start = { date: first.date, rating: first.rating };
  const end = { date: last.date, rating: last.rating };
  const delta = last.rating - first.rating;

  if (valid.length === 1) {
    return {
      count: 1,
      points: [{ date: first.date, rating: first.rating, x: round2(padding + plotWidth / 2), y: round2(padding + plotHeight / 2) }],
      polyline: '',
      start,
      end,
      delta: 0,
      minRating: first.rating,
      maxRating: first.rating,
      width,
      height,
    };
  }

  let minRating = first.rating;
  let maxRating = first.rating;
  for (const pt of valid) {
    if (pt.rating < minRating) minRating = pt.rating;
    if (pt.rating > maxRating) maxRating = pt.rating;
  }

  const minTs = first.ts;
  const tsSpan = last.ts - minTs;
  const ratingSpan = maxRating - minRating;
  const midY = padding + plotHeight / 2;

  const points = valid.map((pt, idx) => {
    const xRatio = tsSpan > 0 ? (pt.ts - minTs) / tsSpan : idx / (valid.length - 1);
    const x = round2(padding + xRatio * plotWidth);
    const y = ratingSpan > 0 ? round2(padding + plotHeight - ((pt.rating - minRating) / ratingSpan) * plotHeight) : round2(midY);
    return { date: pt.date, rating: pt.rating, x, y };
  });

  return {
    count: points.length,
    points,
    polyline: points.map(p => `${p.x},${p.y}`).join(' '),
    start,
    end,
    delta,
    minRating,
    maxRating,
    width,
    height,
  };
}
