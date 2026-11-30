import { BadRequestException } from '@nestjs/common';

export const PAYMENT_METHODS = ['CASH', 'PIX', 'DEBIT', 'CREDIT', 'BOLETO', 'CHECK', 'OTHER'] as const;
export type PaymentMethod = (typeof PAYMENT_METHODS)[number];
export const MAX_INSTALLMENTS = 36;

export interface PaymentInput { paymentMethod?: PaymentMethod; installments?: number; firstDueDate?: string; intervalDays?: number }
export interface PaymentData { paymentMethod: PaymentMethod | null; installmentCount: number; firstDueDate: Date | null; installmentIntervalDays: number; dueDay: number | null }

/** Regra de vencimento definida pelo administrador que vale para a venda. */
export interface DueRule { source: 'CUSTOMER' | 'SALESPERSON' | 'DEFAULT'; days: number[]; minDays: number; locked: boolean }
export interface DueContext {
  rule: DueRule | null;
  /** Administrador: pode usar um vencimento diferente do travado. */
  canOverride: boolean;
  /** Condição já gravada no rascunho (mesmo cliente): pode ser mantida na edição. */
  keep?: { firstDueDate: string; intervalDays: number; dueDay: number | null } | null;
}

const DAY = 86_400_000;
const isoDate = /^\d{4}-\d{2}-\d{2}$/;
const br = (iso: string) => iso.split('-').reverse().join('/');

/** O dia `day` do mês (o índice do mês pode passar de 11); mês mais curto usa o último dia. */
export function dayInMonth(year: number, month: number, day: number): Date {
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(day, last)));
}

/** Próximas datas permitidas pela regra, a partir de hoje + antecedência mínima. */
export function nextDueDates(today: string, rule: Pick<DueRule, 'days' | 'minDays'>, count = 6): string[] {
  const from = new Date(Date.parse(`${today}T00:00:00Z`) + rule.minDays * DAY);
  const out: string[] = [];
  for (let m = 0; out.length < count && m <= count + 1; m++) {
    const month = rule.days.map((d) => dayInMonth(from.getUTCFullYear(), from.getUTCMonth() + m, d)).filter((d) => d >= from).map((d) => d.toISOString().slice(0, 10));
    out.push(...[...new Set(month)].sort());
  }
  return out.slice(0, count);
}

/** Qual dia da regra a data representa (31 vale como o último dia de um mês curto); nulo se a data não segue a regra. */
export function matchDueDay(iso: string, days: number[]): number | null {
  const d = new Date(`${iso}T00:00:00Z`);
  return [...days].sort((a, b) => a - b).find((day) => dayInMonth(d.getUTCFullYear(), d.getUTCMonth(), day).getTime() === d.getTime()) ?? null;
}

/**
 * Regra da forma de pagamento da venda. Boleto exige número de parcelas (1 a 36) e o vencimento da 1ª parcela (hoje ou depois).
 * As demais formas são à vista: parcelas = 1 e sem vencimento. `today` é a data local (AAAA-MM-DD).
 * Com regra de vencimento: a data vazia é preenchida pela regra, a regra travada só é alterada pelo administrador e,
 * no intervalo padrão (30), as parcelas vencem todo mês no mesmo dia.
 */
export function normalizePayment(p: PaymentInput, today: string, due: DueContext = { rule: null, canOverride: false }): PaymentData {
  const method = p.paymentMethod ?? null;
  if (method !== 'BOLETO') return { paymentMethod: method, installmentCount: 1, firstDueDate: null, installmentIntervalDays: 30, dueDay: null };
  const n = p.installments ?? 1;
  if (!Number.isInteger(n) || n < 1 || n > MAX_INSTALLMENTS) throw new BadRequestException(`Boleto: informe de 1 a ${MAX_INSTALLMENTS} parcelas.`);
  const { rule, canOverride, keep } = due;
  const suggested = rule ? nextDueDates(today, rule, 1)[0] : undefined;
  const first = p.firstDueDate?.slice(0, 10) || suggested;
  if (!first || !isoDate.test(first) || Number.isNaN(Date.parse(first))) throw new BadRequestException('Boleto: informe a data de vencimento da primeira parcela.');
  if (first < today) throw new BadRequestException('Boleto: o vencimento não pode ser anterior a hoje.');
  let interval = p.intervalDays ?? 30;
  if (!Number.isInteger(interval) || interval < 1 || interval > 365) throw new BadRequestException('Boleto: o intervalo entre parcelas deve ser de 1 a 365 dias.');
  const kept = keep && keep.firstDueDate === first ? keep : null;
  let dueDay: number | null = null;
  if (rule?.locked && !canOverride) {
    if (kept) { interval = kept.intervalDays; dueDay = kept.dueDay; }
    else if (first === suggested) { interval = 30; dueDay = matchDueDay(first, rule.days); }
    else throw new BadRequestException(`Boleto: o vencimento deste pedido é definido pelo administrador. Use ${br(suggested!)}.`);
  } else if (interval === 30) {
    // rascunho com a mesma data mantém o dia gravado (ex.: dia 31 salvo em um mês de 30 dias)
    if (kept?.dueDay) dueDay = kept.dueDay;
    else if (rule) dueDay = matchDueDay(first, rule.days) ?? Number(first.slice(8));
  }
  return { paymentMethod: method, installmentCount: n, firstDueDate: new Date(`${first}T00:00:00Z`), installmentIntervalDays: interval, dueDay };
}

/** Parcelas do boleto: valor dividido em centavos (a última absorve o arredondamento) e vencimentos todo mês no `dueDay` ou, sem ele, a cada `intervalDays` dias. */
export function boletoPlan(totalCents: number, count: number, firstDue: Date, intervalDays: number, dueDay?: number | null): { due: Date; cents: number }[] {
  const base = Math.floor(totalCents / count);
  return Array.from({ length: count }, (_, i) => ({
    due: dueDay && i > 0 ? dayInMonth(firstDue.getUTCFullYear(), firstDue.getUTCMonth() + i, dueDay) : new Date(firstDue.getTime() + i * intervalDays * DAY),
    cents: i === count - 1 ? totalCents - base * (count - 1) : base,
  }));
}
