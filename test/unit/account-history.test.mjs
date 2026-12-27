import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildRatingHistoryPlot, formatRatingDelta } from '../../app/js/views/account-history.js';

test('buildRatingHistoryPlot: handles empty and invalid inputs without throwing or fabricating points', () => {
  for (const input of [undefined, null, [], 'bad', 42, [null, [], ['not-a-date', 1500], ['2025-02-30', 1500], ['2025-01-01', null], ['2025-01-01', -10], ['2025-01-01', NaN]]]) {
    const plot = buildRatingHistoryPlot(input);
    assert.equal(plot.count, 0);
    assert.deepEqual(plot.points, []);
    assert.equal(plot.polyline, '');
    assert.equal(plot.start, null);
    assert.equal(plot.end, null);
    assert.equal(plot.delta, null);
    assert.equal(plot.minRating, null);
    assert.equal(plot.maxRating, null);
  }
});

test('buildRatingHistoryPlot: handles a single valid point at plot center with zero delta', () => {
  const plot = buildRatingHistoryPlot([
    ['invalid-date', 1200],
    ['2025-01-05', 1620],
  ], { width: 200, height: 60, padding: 10 });

  assert.equal(plot.count, 1);
  assert.equal(plot.points.length, 1);
  assert.deepEqual(plot.start, { date: '2025-01-05', rating: 1620 });
  assert.deepEqual(plot.end, { date: '2025-01-05', rating: 1620 });
  assert.equal(plot.delta, 0);
  assert.equal(plot.minRating, 1620);
  assert.equal(plot.maxRating, 1620);
  assert.equal(plot.polyline, '');
  assert.equal(plot.points[0].x, 100);
  assert.equal(plot.points[0].y, 30);
});

test('buildRatingHistoryPlot: sorts chronologically for endpoints and maps multi-point coordinates', () => {
  const plot = buildRatingHistoryPlot([
    ['2025-01-11', 1600],
    ['2025-01-01', 1500],
    ['2025-01-06', 1550],
  ], { width: 220, height: 70, padding: 10 });

  assert.equal(plot.count, 3);
  assert.deepEqual(plot.start, { date: '2025-01-01', rating: 1500 });
  assert.deepEqual(plot.end, { date: '2025-01-11', rating: 1600 });
  assert.equal(plot.delta, 100);
  assert.equal(plot.minRating, 1500);
  assert.equal(plot.maxRating, 1600);

  // Inner box: x in [10, 210], y in [10, 60] (higher rating -> smaller y)
  assert.equal(plot.points[0].x, 10);
  assert.equal(plot.points[0].y, 60);
  assert.equal(plot.points[1].x, 110);
  assert.equal(plot.points[1].y, 35);
  assert.equal(plot.points[2].x, 210);
  assert.equal(plot.points[2].y, 10);
  assert.equal(plot.polyline, '10,60 110,35 210,10');
});

test('buildRatingHistoryPlot: handles equal-rating ranges without NaN or division by zero', () => {
  const plot = buildRatingHistoryPlot([
    ['2025-01-01', 1500],
    ['2025-01-05', 1500],
    ['2025-01-09', 1500],
  ], { width: 220, height: 70, padding: 10 });

  assert.equal(plot.count, 3);
  assert.equal(plot.delta, 0);
  assert.equal(plot.minRating, 1500);
  assert.equal(plot.maxRating, 1500);
  assert.deepEqual(plot.points.map(p => [p.x, p.y]), [
    [10, 35],
    [110, 35],
    [210, 35],
  ]);
  assert.equal(plot.polyline, '10,35 110,35 210,35');
});

test('formatRatingDelta: formats positive, negative, and zero deltas', () => {
  assert.equal(formatRatingDelta(45), '+45');
  assert.equal(formatRatingDelta(-12), '-12');
  assert.equal(formatRatingDelta(0), '0');
});
