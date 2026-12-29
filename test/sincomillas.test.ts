import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { parseSinComillas } from '../src/sincomillas';

const card = readFileSync('test/fixtures/sincomillas.html', 'utf8');
const seen = Date.parse('2026-11-14T00:00:00Z');

it('reads the dated headline once and decodes the homepage thumbnail and title', () => {
 expect(parseSinComillas(card + card, seen)).toEqual([expect.objectContaining({
  source: 'sincomillas', url: 'https://sincomillas.com/los-recaudos/',
  title: 'Recaudos & gastos de Hacienda', summary: 'Los recaudos aumentaron.',
  time: Date.parse('2026-11-13T23:33:51Z'), observed: false,
  image: 'https://i0.wp.com/sincomillas.com/wp-content/uploads/2026/foto.jpg?w=600&ssl=1',
 })]);
});

it('skips offsite links and missing or future dates and bounds excerpts', () => {
 expect(parseSinComillas(card.replaceAll('sincomillas.com', 'example.org') + card.replace('datetime', 'other'), seen)).toEqual([]);
 expect(parseSinComillas(card, seen - 86400000)).toEqual([]);
 const [story] = parseSinComillas(card.replace('i0.wp.com', 'example.org').replace('<p>', '<p>' + 'texto '.repeat(100)), seen);
 expect(story.image).toBe('');
 expect(story.summary.length).toBeLessThanOrEqual(300);
});
