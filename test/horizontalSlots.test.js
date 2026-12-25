import test from 'node:test';
import assert from 'node:assert/strict';
import { dailySlots } from '../src/services/horizontalShowcase.service.js';

test('dailySlots: 3 turnos, uno por canal, separados 2 h desde la hora diaria (hora Colombia)', () => {
  const slots = dailySlots('2026-12-25', '15:00');
  assert.deepEqual(slots.map(s => s.channel), ['Ozaru_art', 'stlgratis', 'stl-gratis']);
  assert.deepEqual(slots.map(s => s.at.toISOString()), ['2026-12-25T20:00:00.000Z', '2026-12-25T22:00:00.000Z', '2026-12-26T00:00:00.000Z']);
});
