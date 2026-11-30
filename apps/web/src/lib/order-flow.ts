/** Jornada do pedido: o que cada situação significa e qual é o próximo passo (texto didático da tela de Vendas). */
export type Tone = '' | 'ok' | 'warn' | 'danger' | 'info' | 'brand';

export const FLOW: string[] = ['DRAFT', 'CONFIRMED', 'PICKING', 'PACKED', 'SHIPPED', 'DELIVERED'];

export const STATUS_INFO: Record<string, { tone: Tone; short: string; meaning: string; next: string }> = {
  DRAFT: { tone: '', short: 'Ainda em edição', meaning: 'O pedido está sendo montado. Nada foi reservado no estoque e nada foi cobrado.', next: 'Confira os itens e clique em “Confirmar pedido” para reservar o estoque.' },
  PENDING_APPROVAL: { tone: 'warn', short: 'Espera um aprovador', meaning: 'O pedido passou de uma regra (por exemplo, desconto acima do limite) e precisa da liberação de um gestor.', next: 'Quem tem permissão de aprovar deve “Aprovar” ou “Rejeitar” (volta a rascunho).' },
  CONFIRMED: { tone: 'info', short: 'Estoque reservado', meaning: 'O estoque está reservado para este pedido. Ele já está na fila da Expedição.', next: 'A Expedição inicia a separação. Você acompanha a situação aqui.' },
  PICKING: { tone: 'info', short: 'Em separação na expedição', meaning: 'A Expedição está separando os produtos nas prateleiras.', next: 'Quando terminar de separar e embalar, o pedido fica pronto para sair.' },
  PACKED: { tone: 'info', short: 'Pronto para sair', meaning: 'Os produtos estão embalados e esperando a saída na Expedição.', next: 'A Expedição expede e o estoque físico é baixado. A nota é emitida em Fiscal → Notas de saída.' },
  SHIPPED: { tone: 'brand', short: 'A caminho do cliente', meaning: 'O pedido saiu do depósito e o estoque físico já foi baixado.', next: 'A entrega é confirmada pela Expedição ou pelo motorista, na rota, com a foto do canhoto.' },
  DELIVERED: { tone: 'ok', short: 'Cliente recebeu', meaning: 'A entrega foi confirmada.', next: 'A Expedição encerra o pedido quando não houver mais nada pendente. Se algo voltou, registre a devolução.' },
  CLOSED: { tone: 'ok', short: 'Finalizado', meaning: 'Pedido encerrado. Só é possível registrar devolução.', next: 'Nada a fazer.' },
  CANCELLED: { tone: 'danger', short: 'Cancelado', meaning: 'O pedido foi cancelado: reservas liberadas e comissões estornadas.', next: 'Nada a fazer. O motivo aparece no detalhe.' },
};

/** Agrupa as situações para o resumo do topo da tela. */
export const SUMMARY_GROUPS: { key: string; label: string; hint: string; statuses: string[]; tone: Tone }[] = [
  { key: 'draft', label: 'Rascunhos', hint: 'Ainda em edição', statuses: ['DRAFT'], tone: '' },
  { key: 'approval', label: 'Aguardando aprovação', hint: 'Dependem de um gestor', statuses: ['PENDING_APPROVAL'], tone: 'warn' },
  { key: 'warehouse', label: 'No depósito', hint: 'Confirmados, em separação ou embalados', statuses: ['CONFIRMED', 'PICKING', 'PACKED'], tone: 'info' },
  { key: 'transit', label: 'A caminho', hint: 'Já saíram do depósito', statuses: ['SHIPPED'], tone: 'brand' },
  { key: 'done', label: 'Entregues', hint: 'Entregues ou encerrados', statuses: ['DELIVERED', 'CLOSED'], tone: 'ok' },
];

export const PAYMENT_LABEL: Record<string, string> = { CASH: 'Dinheiro', PIX: 'Pix', DEBIT: 'Cartão de débito', CREDIT: 'Cartão de crédito', BOLETO: 'Boleto', CHECK: 'Cheque', OTHER: 'Outra forma' };

/** Regra de vencimento que vale para a venda (definida pelo administrador). */
export interface DueRuleInfo { rule: { source: 'CUSTOMER' | 'SALESPERSON' | 'DEFAULT'; days: number[]; minDays: number; locked: boolean } | null; canOverride: boolean; dates: string[] }
export const DUE_SOURCE = { CUSTOMER: 'regra deste cliente', SALESPERSON: 'regra do vendedor', DEFAULT: 'regra padrão da empresa' } as const;

/** O dia `day` do mês (o índice do mês pode passar de 11); mês mais curto usa o último dia. */
function dayInMonth(year: number, month: number, day: number): string {
  const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(day, last))).toISOString().slice(0, 10);
}

/** Dia fixo das parcelas como o servidor decide; nulo = parcelas a cada N dias. */
export function previewDueDay(info: DueRuleInfo | null, firstDue: string, intervalDays: number, saved?: { firstDueDate: string; dueDay: number | null } | null): number | null {
  if (intervalDays !== 30 || !/^\d{4}-\d{2}-\d{2}$/.test(firstDue)) return null;
  if (saved?.dueDay && saved.firstDueDate === firstDue) return saved.dueDay;
  if (!info?.rule) return null;
  const [y, m, d] = firstDue.split('-').map(Number);
  return [...info.rule.days].sort((a, b) => a - b).find((day) => dayInMonth(y, m - 1, day) === firstDue) ?? d;
}

/** Parcelas do boleto como o servidor calcula: centavos exatos, última parcela absorve a diferença. */
export function boletoPreview(totalCents: number, count: number, firstDue: string, intervalDays: number, dueDay?: number | null): { due: string; cents: number }[] {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(firstDue) || count < 1) return [];
  const base = Math.floor(totalCents / count);
  const [y, m] = firstDue.split('-').map(Number);
  return Array.from({ length: count }, (_, i) => ({
    due: dueDay && i > 0 ? dayInMonth(y, m - 1 + i, dueDay) : new Date(Date.parse(`${firstDue}T12:00:00Z`) + i * intervalDays * 86_400_000).toISOString().slice(0, 10),
    cents: i === count - 1 ? totalCents - base * (count - 1) : base,
  }));
}
