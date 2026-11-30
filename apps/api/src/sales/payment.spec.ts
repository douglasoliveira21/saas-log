import { boletoPlan, DueRule, matchDueDay, nextDueDates, normalizePayment } from './payment';

const iso = (d: Date) => d.toISOString().slice(0, 10);
const rule = (p: Partial<DueRule> = {}): DueRule => ({ source: 'DEFAULT', days: [10], minDays: 1, locked: false, ...p });
const boleto = { paymentMethod: 'BOLETO' as const, installments: 3 };

describe('regra de vencimento do boleto', () => {
  it('próximas datas respeitam a antecedência e vários dias', () => {
    expect(nextDueDates('2026-11-09', { days: [10], minDays: 0 }, 2)).toEqual(['2026-11-10', '2026-12-10']);
    expect(nextDueDates('2026-11-09', { days: [10], minDays: 5 }, 1)).toEqual(['2026-12-10']);
    expect(nextDueDates('2026-12-12', { days: [25, 10], minDays: 1 }, 3)).toEqual(['2026-12-25', '2027-01-10', '2027-01-25']);
  });

  it('dia 31 cai no último dia dos meses curtos, sem repetir data', () => {
    expect(nextDueDates('2027-01-15', { days: [31], minDays: 0 }, 3)).toEqual(['2027-01-31', '2027-02-28', '2027-03-31']);
    expect(nextDueDates('2027-02-01', { days: [30, 31], minDays: 0 }, 3)).toEqual(['2027-02-28', '2027-03-30', '2027-03-31']);
    expect(matchDueDay('2027-02-28', [31])).toBe(31);
    expect(matchDueDay('2027-02-27', [31])).toBeNull();
  });

  it('preenche a data vazia e gera parcelas mensais no mesmo dia', () => {
    const p = normalizePayment(boleto, '2027-01-15', { rule: rule({ days: [31] }), canOverride: false });
    expect(p.dueDay).toBe(31);
    expect(boletoPlan(300, 3, p.firstDueDate!, p.installmentIntervalDays, p.dueDay).map((x) => iso(x.due))).toEqual(['2027-01-31', '2027-02-28', '2027-03-31']);
  });

  it('regra travada: vendedor não muda a data nem o intervalo; administrador muda', () => {
    const due = { rule: rule({ locked: true }), canOverride: false };
    expect(() => normalizePayment({ ...boleto, firstDueDate: '2026-12-15' }, '2026-11-26', due)).toThrow('10/12/2026');
    expect(normalizePayment({ ...boleto, intervalDays: 7 }, '2026-11-26', due)).toMatchObject({ installmentIntervalDays: 30, dueDay: 10 });
    const admin = normalizePayment({ ...boleto, firstDueDate: '2026-12-15', intervalDays: 7 }, '2026-11-26', { ...due, canOverride: true });
    expect(admin).toMatchObject({ installmentIntervalDays: 7, dueDay: null });
  });

  it('regra travada: editar o rascunho mantém a condição já gravada', () => {
    const keep = { firstDueDate: '2026-12-15', intervalDays: 30, dueDay: 15 };
    expect(normalizePayment({ ...boleto, firstDueDate: '2026-12-15' }, '2026-11-26', { rule: rule({ locked: true }), canOverride: false, keep })).toMatchObject({ dueDay: 15 });
  });

  it('regra destravada é só sugestão', () => {
    expect(normalizePayment({ ...boleto, firstDueDate: '2026-12-15' }, '2026-11-26', { rule: rule(), canOverride: false })).toMatchObject({ dueDay: 15 });
    expect(normalizePayment({ ...boleto, firstDueDate: '2026-12-15', intervalDays: 15 }, '2026-11-26', { rule: rule(), canOverride: false })).toMatchObject({ dueDay: null, installmentIntervalDays: 15 });
  });

  it('sem regra nada muda: parcelas a cada N dias', () => {
    const p = normalizePayment({ ...boleto, firstDueDate: '2026-12-10' }, '2026-11-26');
    expect(p.dueDay).toBeNull();
    expect(boletoPlan(300, 3, p.firstDueDate!, 30, p.dueDay).map((x) => iso(x.due))).toEqual(['2026-12-10', '2027-01-09', '2027-02-08']);
  });
});
