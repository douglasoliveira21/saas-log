import { offsetPlan } from './payment-terms';

describe('Prazos comerciais em dias após a venda', () => {
  it('preserva prazos diferentes e arredondamento ao atravessar meses e anos', () => {
    const plan = offsetPlan(10001, [7, 14, 28], '2026-12-25');
    expect(plan.map(p => p.due.toISOString().slice(0, 10))).toEqual(['2027-01-01', '2027-01-08', '2027-01-22']);
    expect(plan.map(p => p.cents)).toEqual([3333, 3333, 3335]);
  });
  it('rejeita prazos repetidos, negativos, fora de ordem e acima do limite', () => {
    for (const days of [[], [7, 7], [-1], [14, 7], [1096], [0.5]]) expect(() => offsetPlan(10000, days, '2026-11-30')).toThrow();
    expect(offsetPlan(100, [0], '2026-11-30')[0].due.toISOString().slice(0, 10)).toBe('2026-11-30');
  });
});
