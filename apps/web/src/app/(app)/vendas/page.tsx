'use client';

import { FileText, Lock, Plus, Printer, Search, ShoppingCart, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '@/lib/api';
import { type Address, brl, dateBr, formatPhone, fullAddress, ORDER_STATUS } from '@/lib/format';
import { useDueRule } from '@/components/due-rules';
import { useUi, PageHeader, Alert, Skeleton, EmptyState, Dialog, Pager } from '@/components/ui';
import type { CreditInfo } from '@/components/credit-dialog';
import { boletoPreview, DUE_SOURCE, FLOW, PAYMENT_LABEL, previewDueDay, STATUS_INFO, SUMMARY_GROUPS } from '@/lib/order-flow';
import { useSession } from '@/lib/session';
import { PurchaseBadge, purchaseHint, type PurchaseInfo, type PurchaseType } from '@/components/purchase-badge';
import { FISCAL_LABEL, FiscalChoicePicker, FiscalPreviewDialog, type FiscalChoice } from './fiscal';
import { printOrder } from './print';
import { BoletoActions, DeliveryProofs, printPackage } from './documents';
import { SicoobAllBoletos, SicoobInstallment, useOrderCharges } from './sicoob';
import { EmitInvoice } from './fiscal-emit';
import { ProductField, ProductSearchDialog } from './product-search';
import { brlNum, isPackProduct, linePrice, perUnitInfo, tablePrices, type SellMode } from '@/lib/packs';

const FISCAL_STATUS: Record<string, string> = { DRAFT: 'Em preparação', PENDING_VALIDATION: 'Com pendências', READY_TO_TRANSMIT: 'Pronta para transmitir', TRANSMITTING: 'Transmitindo', PENDING_CONSULT: 'Aguardando SEFAZ', COMMUNICATION_FAILURE: 'Falha de comunicação', REJECTED: 'Rejeitada', AUTHORIZED: 'Autorizada', CANCELLED: 'Cancelada', DENIED: 'Denegada' };
import type { PaymentTerm } from '@/components/payment-terms';
import { LegacyHistory } from '@/components/legacy-history';

interface OrderRow { paymentMethod?: string | null; id: string; number: number; status: string; channel: string; total: string; createdAt: string; customerType?: PurchaseType | null; dispatchDate?: string | null; dispatchDeferred?: boolean; customer: { name: string }; salesperson: { name: string } | null; fiscalDocType?: string; printedAt?: string | null; printCount?: number; fiscalDocuments?: { model: string; number: number | null }[] }

/** O que já foi feito com o pedido (nota autorizada, impressão), ao lado da situação. A marca de impresso pode ser ligada/desligada à mão. */
function OrderMarks({ order, onToggle }: { order: OrderRow; onToggle: (printed: boolean) => void }) {
  const notes = order.fiscalDocuments ?? [];
  const printed = !!order.printedAt;
  const when = order.printedAt ? new Date(order.printedAt).toLocaleString('pt-BR') : '';
  return (
    <div className="row" style={{ gap: 4, marginTop: 4, flexWrap: 'wrap' }}>
      {notes.map((n, i) => <span key={i} className="badge ok" title="Nota fiscal autorizada">✓ {n.model === '65' ? 'NFC-e' : 'NF-e'}{n.number ? ` ${n.number}` : ''}</span>)}
      <button type="button" className={`badge ${printed ? 'ok' : ''}`} style={{ cursor: 'pointer', border: printed ? undefined : '1px dashed var(--border, #555)' }}
        title={printed ? `Impresso em ${when}${(order.printCount ?? 0) > 1 ? ` · ${order.printCount} vezes` : ''}. Clique para desmarcar.` : 'Clique para marcar como impresso'}
        aria-pressed={printed} onClick={() => onToggle(!printed)}>
        {printed ? '✓ Impresso' : 'Não impresso'}
      </button>
    </div>
  );
}
interface Detail extends OrderRow {
  paymentTermId?: string | null; paymentTermName?: string | null; paymentOffsets?: number[];
  priceTable?: string;
  dueDay?: number | null;
  customer: Address & { name: string; stateRegistration?: string | null; phone?: string | null; email?: string | null };
  salesperson: { id: string; name: string } | null;
  confirmedAt?: string | null; pickingStartedAt?: string | null; packedAt?: string | null; shippedAt?: string | null; deliveredAt?: string | null; fulfillmentNote?: string | null;
  fulfillment?: { pickingBy: string | null; packedBy: string | null };
  fiscalDocuments?: { id: string; model: string; number: number | null; series: number | null; status: string; accessKey: string | null; environment: string; splitIndex?: number | null; splitTotal?: number | null; totalInvoice?: string | null }[];
  customerId: string; warehouseId: string; fiscalDocType: FiscalChoice; installmentCount: number; firstDueDate: string | null; installmentIntervalDays: number; installments: { id: string; hasBoleto?: boolean; cancelReason?: string | null; installmentNo: number; installmentTotal: number; dueDate: string; amount: string; status: string }[]; notes?: string | null; subtotal: string; discountTotal: string; shipping: string; approvalReason: string | null; cancelReason: string | null; warehouse: { code: string };
  items: { id: string; productId: string; quantity: number; unitPrice: string; discountPct: string; total: string; returnedQty: number; costSnapshot?: string | null; sellMode?: SellMode; packSize?: number | null; packPrice?: string | null; product: { sku: string; name: string; saleUnit?: string | null } }[];
}
interface Product { id: string; sku: string; name: string; suggestedPrice: string | null; wholesalePrice?: string | null; saleUnit?: string | null; unitsPerBox?: number | null; infoUnits?: number | null; images?: { id: string }[] }
interface Customer extends Address { id: string; name: string; kind?: string; document?: string | null; priceTable?: string }
interface Seller { id: string; name: string; active: boolean }
/** Condição de boleto já gravada no rascunho em edição. */
interface SavedDue { customerId: string; firstDueDate: string; dueDay: number | null }
interface Warehouse { id: string; code: string; name: string; active: boolean }
/** `mode` PACK: quantity = caixas e unitPrice = preço da caixa; UNIT: quantity = unidades e unitPrice = preço da unidade. */
interface Line { productId: string; quantity: string; unitPrice: string; discountPct: string; mode: SellMode }

const CHANNELS: [string, string][] = [['DIRECT', 'Atendimento comercial'], ['WHATSAPP', 'WhatsApp'], ['PHONE', 'Telefone'], ['EMAIL', 'E-mail'], ['STORE', 'Loja física'], ['WEB', 'Loja virtual'], ['REPRESENTATIVE', 'Representante']];
const suggestFiscal = (c?: Customer): FiscalChoice | undefined => (c?.document ? (c.document.replace(/\D/g, '').length === 14 ? 'NFE' : 'NFCE') : undefined);
const STEPS = ['Cliente', 'Produtos', 'Pagamento', 'Entrega e nota'];
const num = (v: string) => (v.trim() === '' ? undefined : Number(v.replace(',', '.')));
const PAGE_SIZE = 50;

export default function VendasPage() {
  const { can, me } = useSession();
  const canEditPrice = can('sales.price_edit');
  const ui = useUi();
  const [sellers, setSellers] = useState<Seller[]>([]);
  const [rows, setRows] = useState<OrderRow[] | null>(null);
  const [total, setTotal] = useState(0);
  const [summary, setSummary] = useState<Record<string, number>>({});
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState('');
  const [group, setGroup] = useState('');
  const [q, setQ] = useState('');
  const [detail, setDetail] = useState<Detail | null>(null);
  const sicoob = useOrderCharges(detail?.id ?? '', !!detail && detail.installments.length > 0);
  const [error, setError] = useState('');
  const [ok, setOk] = useState('');
  const [step, setStep] = useState(0);
  const [form, setForm] = useState<{ id?: string; saved?: SavedDue | null } | null>(null);
  const [products, setProducts] = useState<Product[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [whs, setWhs] = useState<Warehouse[]>([]);
  const [lines, setLines] = useState<Line[]>([{ productId: '', quantity: '1', unitPrice: '', discountPct: '', mode: 'UNIT' }]);
  const [meta, setMeta] = useState({ paymentTermId: '', priceTable: 'RETAIL', salespersonId: '', customerId: '', warehouseId: '', channel: 'DIRECT', shipping: '', notes: '', fiscalDocType: 'NONE' as FiscalChoice, paymentMethod: '', installments: '1', firstDueDate: '', intervalDays: '30' });
  const [terms, setTerms] = useState<{ configured: boolean; items: PaymentTerm[] }>({ configured: false, items: [] });
  const [selected, setSelected] = useState<string[]>([]);
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchResults, setBatchResults] = useState<{ id: string; ok: boolean; message: string }[]>([]);
  const [credit, setCredit] = useState<CreditInfo | null>(null);
  const [profile, setProfile] = useState<PurchaseInfo | null>(null);
  const [cutoff, setCutoff] = useState<{ enabled: boolean; cutoffTime: string | null; businessDaysOnly: boolean; dispatchDate: string | null; deferred: boolean } | null>(null);
  const [fiscalView, setFiscalView] = useState<{ id: string; docType: FiscalChoice } | null>(null);

  const load = useCallback(() => {
    const query = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String((page - 1) * PAGE_SIZE) });
    if (status) query.set('status', status);
    else if (group) query.set('group', group);
    if (q.trim()) query.set('search', q.trim());
    api<{ items: OrderRow[]; total: number; summary: Record<string, number> }>(`/sales/orders?${query}`).then((r) => { setRows(r.items); setTotal(r.total); setSummary(r.summary); setError(''); }).catch((e) => setError(e.message));
  }, [group, page, q, status]);
  useEffect(() => { const t = setTimeout(load, 250); return () => clearTimeout(t); }, [load]);
  useEffect(() => {
    api<{ items: Product[] }>('/products?limit=200').then((r) => setProducts(r.items)).catch(() => undefined);
    api<Customer[]>('/customers').then(setCustomers).catch(() => undefined);
    if (can('sales.view_all') && can('commissions.view')) api<Seller[]>('/salespeople').then((s) => setSellers(s.filter((x) => x.active))).catch(() => undefined);
    api<{ establishments: { warehouses: Warehouse[] }[] }[]>('/structure').then((t) => setWhs(t.flatMap((c) => c.establishments.flatMap((e) => e.warehouses)).filter((w) => w.active))).catch(() => undefined);
  }, []);

  useEffect(() => { api<NonNullable<typeof cutoff>>('/sales/cutoff').then(setCutoff).catch(() => undefined); }, []);
  useEffect(() => {
    setProfile(null);
    setCredit(null);
    let active = true;
    if (form && meta.customerId) { api<PurchaseInfo>(`/customers/${meta.customerId}/purchase-profile`).then(r => { if (active) setProfile(r); }).catch(() => undefined); api<CreditInfo>(`/customers/${meta.customerId}/credit`).then(r => { if (active) setCredit(r); }).catch(() => undefined); }
    return () => { active = false; };
  }, [form, meta.customerId]);

  useEffect(() => {
    if (!form || !meta.customerId) return;
    let active = true;
    api<typeof terms>(`/payment-terms?customerId=${meta.customerId}`).then(r => { if (active) setTerms(r); }).catch(e => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [!!form, meta.customerId]);
  const term = terms.items.find(t => t.id === meta.paymentTermId);
  useEffect(() => {
    if (!term || meta.paymentMethod !== 'BOLETO') return;
    const now = new Date(); const today = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
    setMeta(m => ({ ...m, installments: String(term.days.length), firstDueDate: new Date(today.getTime() + term.days[0] * 86400000).toISOString().slice(0, 10) }));
  }, [term?.id, meta.paymentMethod]);

  // regra de vencimento do boleto: preenche a data e, quando travada, impede a alteração
  const due = useDueRule(form && meta.paymentMethod === 'BOLETO' ? meta.customerId : '', meta.salespersonId);
  const savedDue = form?.saved && form.saved.customerId === meta.customerId ? form.saved : null;
  const dueLocked = !!due?.rule?.locked && !due.canOverride;
  const autoDue = useRef('');
  useEffect(() => {
    if (!due || meta.paymentTermId) return;
    const suggested = due.dates[0] ?? '';
    const previous = autoDue.current;
    autoDue.current = suggested;
    setMeta((m) => {
      if (dueLocked) return savedDue && m.firstDueDate === savedDue.firstDueDate ? m : { ...m, firstDueDate: suggested, intervalDays: '30' };
      // data digitada pela pessoa é mantida; só troca o que foi preenchido pela regra
      return m.firstDueDate && m.firstDueDate !== previous ? m : { ...m, firstDueDate: suggested };
    });
  }, [due]);

  const open = useCallback(async (id: string) => { setError(''); try { setDetail(await api<Detail>(`/sales/orders/${id}`)); } catch (e) { setError((e as Error).message); } }, []);

  const act = async (fn: () => Promise<unknown>, message: string) => {
    setError(''); setOk('');
    try { await fn(); setOk(message); load(); if (detail) await open(detail.id); } catch (e) { setError((e as Error).message); }
  };

  function startForm(d?: Detail) {
    setError(''); setStep(0); autoDue.current = '';
    setForm({ id: d?.id, saved: d?.firstDueDate ? { customerId: d.customerId, firstDueDate: d.firstDueDate.slice(0, 10), dueDay: d.dueDay ?? null } : null });
    setMeta(d ? { paymentTermId: d.paymentTermId ?? '', priceTable: d.priceTable ?? 'RETAIL', salespersonId: d.salesperson && (!sellers.length || sellers.some((s) => s.id === d.salesperson!.id)) ? d.salesperson.id : '', customerId: d.customerId, warehouseId: d.warehouseId, channel: d.channel, shipping: String(Number(d.shipping) || ''), notes: d.notes ?? '', fiscalDocType: d.fiscalDocType ?? 'NONE', paymentMethod: d.paymentMethod ?? '', installments: String(d.installmentCount ?? 1), firstDueDate: d.firstDueDate?.slice(0, 10) ?? '', intervalDays: String(d.installmentIntervalDays ?? 30) } : { paymentTermId: '', priceTable: 'RETAIL', salespersonId: '', customerId: '', warehouseId: whs[0]?.id ?? '', channel: 'DIRECT', shipping: '', notes: '', fiscalDocType: 'NONE', paymentMethod: '', installments: '1', firstDueDate: '', intervalDays: '30' });
    setLines(d ? d.items.map((i): Line => i.sellMode === 'PACK' && i.packSize ? ({ productId: i.productId, quantity: String(i.quantity / i.packSize), unitPrice: i.packPrice ?? i.unitPrice, discountPct: String(Number(i.discountPct) || ''), mode: 'PACK' }) : ({ productId: i.productId, quantity: String(i.quantity), unitPrice: i.unitPrice, discountPct: String(Number(i.discountPct) || ''), mode: 'UNIT' })) : [{ productId: '', quantity: '1', unitPrice: '', discountPct: '', mode: 'UNIT' }]);
  }

  async function save(confirm = true) {
    setError(''); setOk('');
    if (!meta.paymentMethod) { setStep(2); setError('Escolha a forma de pagamento.'); return; }
    if (meta.paymentMethod === 'BOLETO' && !meta.firstDueDate) { setStep(2); setError('Boleto: informe a data de vencimento da primeira parcela.'); return; }
    const { installments, firstDueDate, intervalDays, paymentTermId, ...rest } = meta;
    const body = {
      ...rest, paymentTermId: meta.paymentMethod === 'BOLETO' ? paymentTermId || undefined : undefined, salespersonId: rest.salespersonId || undefined, ...(meta.paymentMethod === 'BOLETO' ? { installments: Number(installments) || 1, firstDueDate, intervalDays: Number(intervalDays) || 30 } : {}), shipping: num(meta.shipping) ?? 0, notes: meta.notes || undefined,
      items: lines.filter((l) => l.productId).map((l) => ({ productId: l.productId, quantity: Number(l.quantity), unitPrice: num(l.unitPrice), discountPct: num(l.discountPct), sellMode: l.mode })),
    };
    try {
      const r = form?.id ? await api<{ id: string }>(`/sales/orders/${form.id}`, 'PUT', body) : await api<{ id: string }>('/sales/orders', 'POST', body);
      if (!confirm) { setForm(null); setOk('Pedido salvo como rascunho.'); load(); await open(r.id); return; }
      // Venda nova já nasce confirmada (reserva o estoque); só vai para aprovação se quebrar uma regra (ex.: desconto acima do limite).
      try {
        const c = await api<{ status: string; reasons: string[] }>(`/sales/orders/${r.id}/submit`, 'POST');
        setForm(null); load(); await open(r.id);
        if (c.status === 'PENDING_APPROVAL') setError(`Pedido criado e enviado para aprovação: ${c.reasons.join('; ')}.`); else setOk('Pedido confirmado e estoque reservado.');
      } catch (e) {
        setForm(null); load(); await open(r.id);
        setError(`Pedido criado como rascunho, mas não foi confirmado: ${(e as Error).message}`);
      }
    } catch (e) { setError((e as Error).message); }
  }

  function goNext() {
    setError('');
    if (step === 0 && (!meta.customerId || !meta.warehouseId)) { setError('Escolha o cliente e o depósito de saída.'); return; }
    if (step === 1) {
      const filled = lines.filter((l) => l.productId);
      if (!filled.length) { setError('Escolha ao menos um produto.'); return; }
      if (filled.some((l) => !(Number(l.quantity) >= 1))) { setError('Informe a quantidade de cada produto (mínimo 1).'); return; }
    }
    if (step === 2) {
      if (!meta.paymentMethod) { setError('Escolha a forma de pagamento.'); return; }
      if (meta.paymentMethod === 'BOLETO' && !meta.firstDueDate) { setError('Boleto: informe a data de vencimento da primeira parcela.'); return; }
    }
    setStep(step + 1);
  }
  /** Troca a tabela (varejo/atacado) e refaz o preço das linhas já escolhidas com o preço da nova tabela. */
  const changeTable = (table: string, extra: Partial<typeof meta> = {}) => {
    setMeta({ ...meta, ...extra, priceTable: table });
    setLines(lines.map((l) => { const p = products.find((x) => x.id === l.productId); return p ? { ...l, unitPrice: linePrice(p, table, l.mode) || l.unitPrice } : l; }));
  };
  const setLine = (i: number, patch: Partial<Line>) => setLines(lines.map((l, k) => (k === i ? { ...l, ...patch } : l)));
  // pop-up de busca de produtos: 'line' troca o produto de uma linha; 'add' acrescenta novas linhas
  const [picker, setPicker] = useState<{ index: number | null } | null>(null);
  const emptyLine = (): Line => ({ productId: '', quantity: '1', unitPrice: '', discountPct: '', mode: 'UNIT' });
  /** Troca caixa fechada ↔ unidade solta: refaz o preço com o da tabela para o modo escolhido. */
  const setMode = (i: number, mode: SellMode) => setLines((cur) => cur.map((l, k) => { if (k !== i) return l; const p = products.find((x) => x.id === l.productId); return { ...l, mode, unitPrice: linePrice(p, meta.priceTable, mode) || l.unitPrice }; }));
  function applyPicked(index: number | null, picked: Product[]) {
    if (!picked.length) return;
    setProducts((cur) => [...cur, ...picked.filter((p) => !cur.some((x) => x.id === p.id))]);
    const modeOf = (p: Product): SellMode => (isPackProduct(p) ? 'PACK' : 'UNIT');
    const mk = (p: Product): Line => ({ ...emptyLine(), productId: p.id, mode: modeOf(p), unitPrice: linePrice(p, meta.priceTable, modeOf(p)) });
    setLines((cur) => {
      const next = [...cur];
      const rest = [...picked];
      if (index !== null && next[index]) { const first = rest.shift()!; next[index] = { ...next[index], productId: first.id, mode: modeOf(first), unitPrice: linePrice(first, meta.priceTable, modeOf(first)) || next[index].unitPrice }; }
      // as linhas vazias do fim do pedido são aproveitadas antes de criar novas
      let at = index !== null ? index + 1 : next.length;
      if (index === null) { while (next.length && !next[next.length - 1].productId) { next.pop(); } at = next.length; }
      next.splice(at, 0, ...rest.map(mk));
      return next.length ? next : [emptyLine()];
    });
    setPicker(null);
  }

  async function doReturn(d: Detail) {
    const res = await ui.form({
      title: 'Registrar devolução', message: 'Informe quantas unidades de cada item voltaram.', confirmLabel: 'Registrar devolução',
      fields: [
        { name: 'reason', label: 'Motivo da devolução', type: 'textarea', required: true },
        ...d.items.map((i) => ({ name: `q_${i.id}`, label: `${i.product.sku} — vendido ${i.quantity}, já devolvido ${i.returnedQty}`, type: 'number' as const, defaultValue: 0, min: 0, max: i.quantity - i.returnedQty })),
        { name: 'restock', label: 'Destino das unidades', type: 'select' as const, defaultValue: 'yes', options: [{ value: 'yes', label: 'Repor no estoque' }, { value: 'no', label: 'Avariado/descartado (não repor)' }] },
      ],
    });
    if (!res) return;
    const reason = res.reason;
    const items = d.items.map((i) => ({ i, q: Number(res[`q_${i.id}`] || 0) })).filter((x) => x.q > 0);
    if (!items.length) { ui.toast.info('Nenhuma quantidade informada.'); return; }
    const restock = res.restock === 'yes';
    await act(() => api(`/sales/orders/${d.id}/returns`, 'POST', { reason, restock, items: items.map((x) => ({ orderItemId: x.i.id, quantity: x.q })) }), 'Devolução registrada.');
  }

  const cancel = async (d: Detail) => {
    const reason = await ui.prompt({
      title: 'Cancelar pedido',
      message: 'Se houver documentos fiscais autorizados, o sistema cancela primeiro o MDF-e e depois a NF-e ou o cupom fiscal. Um MDF-e compartilhado é cancelado por inteiro e deve ser reemitido para os demais pedidos. Para cancelamento fiscal, informe de 15 a 255 caracteres.',
      label: 'Motivo do cancelamento', required: true, danger: true, confirmLabel: 'Cancelar pedido', cancelLabel: 'Voltar',
    });
    if (reason) await act(() => api(`/sales/orders/${d.id}/cancel`, 'POST', { reason }), 'Pedido cancelado.');
  };

  const shown = rows ?? [];
  const calc = useMemo(() => {
    const items = lines.map((l) => { const qty = Number(l.quantity) || 0; const price = num(l.unitPrice) ?? 0; const disc = num(l.discountPct) ?? 0; const gross = qty * price; return { gross, total: gross * (1 - disc / 100) }; });
    const sub = items.reduce((a, x) => a + x.gross, 0); const total = items.reduce((a, x) => a + x.total, 0);
    return { items, sub, disc: sub - total, total: total + (num(meta.shipping) ?? 0) };
  }, [lines, meta.shipping]);

  const interval = Math.max(1, Number(meta.intervalDays) || 30);
  const dueDay = previewDueDay(due, meta.firstDueDate, interval, savedDue);
  const manualPlan = meta.paymentMethod === 'BOLETO' ? boletoPreview(Math.round(calc.total * 100), Math.max(1, Math.min(36, Number(meta.installments) || 1)), meta.firstDueDate, interval, dueDay) : [];
  const plan = term && meta.paymentMethod === 'BOLETO' && meta.firstDueDate ? term.days.map((day, i) => ({ due: new Date(Date.parse(`${meta.firstDueDate}T00:00:00Z`) + (day - term.days[0]) * 86400000).toISOString().slice(0, 10), cents: i === term.days.length - 1 ? Math.round(calc.total * 100) - Math.floor(Math.round(calc.total * 100) / term.days.length) * i : Math.floor(Math.round(calc.total * 100) / term.days.length) })) : manualPlan;
  const chosen = customers.find((c) => c.id === meta.customerId);

  async function batchFiscal(action: 'PREPARE' | 'TRANSMIT') {
    if (action === 'TRANSMIT' && !await ui.confirm({ title: 'Transmitir documentos selecionados', message: 'As notas serão enviadas à SEFAZ no ambiente configurado de cada estabelecimento. Em produção, isso gera documentos fiscais reais. Confira os pedidos antes de continuar.', confirmLabel: 'Transmitir notas' })) return;
    setBatchBusy(true); setBatchResults([]); setError('');
    try {
      // Uma venda por chamada mantém o progresso visível e evita timeout de lotes grandes no proxy.
      const results: typeof batchResults = [];
      for (const id of selected) {
        try { const r = await api<{ results: typeof batchResults }>('/sales/batch-fiscal', 'POST', { orderIds: [id], action }); results.push(...r.results); }
        catch (e) { results.push({ id, ok: false, message: (e as Error).message }); }
        setBatchResults([...results]);
      }
      load();
    } finally { setBatchBusy(false); }
  }
  /** Registra (ou desfaz) a marca de impressão dos pedidos e atualiza a lista. */
  async function markPrinted(ids: string[], printed = true) {
    try { await api('/sales/orders/printed', 'POST', { ids, printed }); load(); } catch (e) { setError((e as Error).message); }
  }
  async function packagePrint(ids: string[]) {
    const f = await ui.form({ title: 'Imprimir documentos', message: 'Selecione os documentos. Notas precisam estar autorizadas; boletos emitidos no Sicoob saem com o comprovante de entrega para o cliente assinar; os demais precisam do PDF do banco anexado à parcela.', confirmLabel: 'Preparar impressão', fields: [
      { name: 'orders', label: 'Pedidos de venda', type: 'select', defaultValue: 'yes', options: [{ value: 'yes', label: 'Incluir' }, { value: 'no', label: 'Não incluir' }] },
      { name: 'fiscal', label: 'NF-e / NFC-e autorizadas', type: 'select', defaultValue: 'yes', options: [{ value: 'yes', label: 'Incluir' }, { value: 'no', label: 'Não incluir' }] },
      { name: 'boletos', label: 'Boletos (Sicoob ou anexados)', type: 'select', defaultValue: 'yes', options: [{ value: 'yes', label: 'Incluir' }, { value: 'no', label: 'Não incluir' }] },
    ] });
    if (!f) return;
    setBatchBusy(true);
    try { const errors = await printPackage(ids, { orders: f.orders === 'yes', fiscal: f.fiscal === 'yes', boletos: f.boletos === 'yes' }); if (errors.length) setError(errors.join(' ')); await markPrinted(ids); } catch (e) { setError((e as Error).message); } finally { setBatchBusy(false); }
  }

  return (
    <>
      <PageHeader title="Vendas e pedidos" description={<>Acompanhe cada pedido do rascunho até a entrega. <strong>Confirmar</strong> reserva o estoque; <strong>expedir</strong> baixa o físico. A cobrança vai para o Financeiro e a nota fica em Fiscal.</>} actions={<>
          {can('sales.create') && <button className="btn primary" onClick={() => startForm()} disabled={!customers.length || !whs.length}><Plus aria-hidden />Novo pedido</button>}
        </>} />
      {error && <Alert kind="error">{error}</Alert>}
      {ok && <Alert kind="ok">{ok}</Alert>}
      {can('sales.create') && (!customers.length || !whs.length) && <Alert kind="warn">Para criar pedidos é preciso ter ao menos {!customers.length ? 'um cliente em “Clientes”' : 'um depósito ativo em “Empresa”'}.</Alert>}

      {form && (
        <Dialog title={form.id ? 'Editar rascunho' : 'Novo pedido'} description="Ao confirmar, o pedido já nasce confirmado e o estoque é reservado." onClose={() => setForm(null)} xl>
          <div className="modal-body">
          <ol className="journey" aria-label="Etapas do pedido">
            {STEPS.map((t, i) => <li key={t} className={i < step ? 'done' : i === step ? 'now' : ''} aria-current={i === step ? 'step' : undefined}>{i < step ? '✓ ' : `${i + 1}. `}{t}</li>)}
          </ol>
          {error && <Alert kind="error">{error}</Alert>}
          {step === 0 && (
          <div className="form-sec"><span className="num-badge">1</span><div>
            <h3>Quem compra e de onde sai</h3>
            <p className="sub">Escolha o cliente e o depósito que vai separar os produtos.</p>
            <div className="form-grid">
              <CustomerPicker customers={customers} value={meta.customerId} onSelect={(c) => { if (c && !customers.some((x) => x.id === c.id)) setCustomers((current) => [...current, c]); changeTable(c?.priceTable === 'WHOLESALE' ? 'WHOLESALE' : 'RETAIL', { customerId: c?.id ?? '', paymentTermId: '', firstDueDate: '' }); }} />
              <div><label htmlFor="w">Depósito de saída *</label><select id="w" value={meta.warehouseId} onChange={(e) => setMeta({ ...meta, warehouseId: e.target.value })}><option value="">Selecione…</option>{whs.map((w) => <option key={w.id} value={w.id}>{w.code} — {w.name}</option>)}</select></div>
              <div><label htmlFor="pt">Tabela de preço</label><select id="pt" value={meta.priceTable} onChange={(e) => changeTable(e.target.value)}><option value="RETAIL">Varejo</option><option value="WHOLESALE">Atacado</option></select></div>
              <div><label htmlFor="sp">Vendedor</label>{sellers.length > 0 ? <select id="sp" value={meta.salespersonId} onChange={(e) => setMeta({ ...meta, salespersonId: e.target.value })}><option value="">{me.user.name} (você)</option>{sellers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select> : <input id="sp" value={me.user.name} readOnly aria-readonly="true" title="A venda é registrada em nome de quem está logado." />}</div>
              <div><label htmlFor="ch">Como o pedido chegou</label><select id="ch" value={meta.channel} onChange={(e) => setMeta({ ...meta, channel: e.target.value })}>{CHANNELS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></div>
            </div>
            {chosen && <p className="muted" style={{ margin: '12px 0 0' }}><b>Endereço do cliente:</b> {fullAddress(chosen) || 'não cadastrado (complete em Clientes)'}</p>}
            {profile && <div className="alert info" role="status" style={{ marginTop: 12 }}><PurchaseBadge type={profile.type} daysSince={profile.daysSince} />&nbsp;{purchaseHint(profile)}</div>}
          </div></div>
          )}
          {step === 1 && (
          <div className="form-sec"><span className="num-badge">2</span><div>
            <h3>Produtos</h3>
            <p className="sub">Ao escolher o produto, o preço da tabela de {meta.priceTable === 'WHOLESALE' ? 'atacado' : 'varejo'} é preenchido (produto sem preço de atacado usa o de varejo). {canEditPrice ? 'Você pode ajustar o preço e dar desconto em %.' : 'O preço vem da tabela e é travado (só gerentes alteram). Você pode dar desconto em %, dentro do limite da empresa.'}</p>
            <div className="line-grid head" aria-hidden><span>Produto</span><span>Qtd.</span><span>Preço (R$)</span><span>Desc. %</span><span style={{ textAlign: 'right' }}>Total</span><span /></div>
            {lines.map((l, i) => (
              <div className="line-grid" key={i}>
                <div style={{ minWidth: 0 }}>
                  <ProductField product={products.find((x) => x.id === l.productId)} onOpen={() => setPicker({ index: i })} />
                  {(() => { const lp = products.find((x) => x.id === l.productId); const info = lp && !isPackProduct(lp) ? perUnitInfo(lp.infoUnits, num(l.unitPrice)) : ''; return info ? <div className="muted" style={{ fontSize: '0.8rem' }}>{info}</div> : null; })()}
                  {(() => { const lp = products.find((x) => x.id === l.productId); if (!lp || !isPackProduct(lp)) return null; const t = tablePrices(lp, meta.priceTable); return (
                    <div className="pack-opts">
                      <span className="seg" role="group" aria-label="Como vender"><button type="button" aria-pressed={l.mode === 'PACK'} onClick={() => setMode(i, 'PACK')}>Caixa fechada</button><button type="button" aria-pressed={l.mode === 'UNIT'} onClick={() => setMode(i, 'UNIT')}>Unidade</button></span>
                      <span className="pack-info">Caixa c/ {t.per} un: <strong>{t.box !== null ? brlNum(t.box) : '—'}</strong> · Unidade: <strong>{t.unit !== null ? brlNum(t.unit) : '—'}</strong>{l.mode === 'PACK' && Number(l.quantity) > 0 && <> · {Number(l.quantity) * (t.per ?? 0)} un no total</>}</span>
                    </div>); })()}
                </div>
                <input aria-label={l.mode === 'PACK' ? 'Quantidade de caixas' : 'Quantidade'} inputMode="numeric" placeholder={l.mode === 'PACK' ? 'cx' : 'Qtd.'} value={l.quantity} onChange={(e) => setLine(i, { quantity: e.target.value })} />
                <span className={`price-cell${canEditPrice ? '' : ' locked'}`} title={canEditPrice ? undefined : 'Preço definido pela tabela. Só quem tem permissão de alterar preços (gerente) pode editar.'}>{!canEditPrice && <Lock size={13} aria-hidden />}<input aria-label={canEditPrice ? 'Preço unitário' : 'Preço unitário (travado pela tabela)'} inputMode="decimal" placeholder="0,00" value={l.unitPrice} readOnly={!canEditPrice} tabIndex={canEditPrice ? undefined : -1} onChange={(e) => setLine(i, { unitPrice: e.target.value })} /></span>
                <input aria-label="Desconto %" inputMode="decimal" placeholder="0" value={l.discountPct} onChange={(e) => setLine(i, { discountPct: e.target.value })} />
                <span className="tot">{brl(calc.items[i]?.total ?? 0)}</span>
                {lines.length > 1 ? <button type="button" className="btn sm" aria-label="Remover item" onClick={() => setLines(lines.filter((_, k) => k !== i))}><Trash2 aria-hidden /></button> : <span />}
              </div>
            ))}
            <button type="button" className="btn sm" onClick={() => setPicker({ index: null })}><Plus aria-hidden />Adicionar produtos</button>
          </div></div>
          )}
          {step === 2 && (
          <div className="form-sec"><span className="num-badge">3</span><div>
            <h3>Forma de pagamento</h3>
            <p className="sub">Como o cliente vai pagar. No boleto, informe em quantas parcelas e o vencimento: as contas a receber são criadas quando o pedido for confirmado.</p>
            <div className="form-grid">
              <div><label htmlFor="pm">Forma de pagamento *</label><select id="pm" value={meta.paymentMethod} onChange={(e) => setMeta({ ...meta, paymentMethod: e.target.value })}><option value="">Selecione…</option>{Object.entries(PAYMENT_LABEL).map(([v, l]) => <option key={v} value={v} disabled={credit?.creditApproved === false && ['BOLETO', 'CHECK', 'OTHER'].includes(v)}>{l}</option>)}</select></div>
              {meta.paymentMethod === 'BOLETO' && <div><label>Condição de pagamento</label><select value={meta.paymentTermId} onChange={e => setMeta({ ...meta, paymentTermId: e.target.value, firstDueDate: '' })}><option value="">{can('company.manage') || !terms.configured ? 'Informar vencimentos manualmente' : 'Selecione uma condição autorizada'}</option>{terms.items.filter(t => t.active).map(t => <option key={t.id} value={t.id}>{t.name} — {t.days.join('/')} dias</option>)}</select></div>}
              {credit?.creditApproved === false && <Alert kind="warn">Cliente liberado somente para venda à vista. Solicite aprovação à administração em Clientes → Crédito.</Alert>}
              {meta.paymentMethod === 'BOLETO' && !meta.paymentTermId && <>
                <div><label htmlFor="pi">Parcelas *</label><select id="pi" value={meta.installments} onChange={(e) => setMeta({ ...meta, installments: e.target.value })}>{Array.from({ length: 36 }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n === 1 ? '1x (à vista no boleto)' : `${n}x`}</option>)}</select></div>
                <div><label htmlFor="pd">Vencimento da 1ª parcela *</label><input id="pd" type="date" min={new Date().toISOString().slice(0, 10)} value={meta.firstDueDate} disabled={dueLocked} onChange={(e) => setMeta({ ...meta, firstDueDate: e.target.value })} /></div>
                {Number(meta.installments) > 1 && !dueLocked && <div><label htmlFor="pv">Dias entre as parcelas</label><input id="pv" inputMode="numeric" value={meta.intervalDays} onChange={(e) => setMeta({ ...meta, intervalDays: e.target.value })} />{dueDay && <small className="muted">30 = todo mês no dia {dueDay}</small>}</div>}
              </>}
            </div>
            {meta.paymentMethod === 'BOLETO' && !meta.paymentTermId && due?.rule && (
              <div className={`alert ${dueLocked ? 'warn' : 'info'}`} role="status" style={{ marginTop: 12 }}>
                <div>Vence no(s) dia(s) <strong>{due.rule.days.join(', ')}</strong> ({DUE_SOURCE[due.rule.source]}).{' '}
                  {dueLocked ? 'A data é definida pelo administrador e não pode ser alterada.' : due.rule.locked ? 'Travado para vendedores; como administrador, você pode alterar.' : 'Você pode escolher outra data.'}
                  {!dueLocked && <div className="row" style={{ gap: 6, marginTop: 6 }}>{due.dates.slice(0, 4).map((d) => <button type="button" key={d} className={`btn sm ${meta.firstDueDate === d ? 'primary' : ''}`} onClick={() => setMeta({ ...meta, firstDueDate: d })}>{dateBr(d)}</button>)}</div>}
                </div>
              </div>
            )}
            {credit?.limit != null && ['BOLETO', 'CHECK', 'OTHER'].includes(meta.paymentMethod) && (() => {
              const over = Math.round(calc.total * 100) > Math.round(Number(credit.available) * 100);
              return <div className={`alert ${over ? 'warn' : 'info'}`} role="status" style={{ marginTop: 12 }}><div>Crédito do cliente: limite {brl(credit.limit)}, em aberto {brl(credit.exposure)}, disponível <strong>{brl(credit.available ?? 0)}</strong>.{over ? ' Este pedido passa do limite: ele vai para aprovação de um gestor antes de ser confirmado.' : ' Este pedido cabe no limite.'}</div></div>;
            })()}
            {meta.paymentMethod === 'BOLETO' && (plan.length > 0
              ? <div className="table-wrap" style={{ marginTop: 12 }}><table><thead><tr><th>Parcela</th><th>Vencimento</th><th className="num">Valor</th></tr></thead><tbody>{plan.map((p, i) => <tr key={i}><td>{i + 1}/{plan.length}</td><td>{dateBr(p.due)}</td><td className="num">{brl(p.cents / 100)}</td></tr>)}</tbody></table></div>
              : <p className="muted" style={{ marginBottom: 0 }}>Informe o vencimento para ver as parcelas.</p>)}
          </div></div>
          )}
          {step === 3 && (
          <div className="form-sec"><span className="num-badge">4</span><div>
            <h3>Entrega e nota fiscal</h3>
            <p className="sub">Informe o frete, se houver, e se o cliente receberá NF-e ou NFC-e.</p>
            <div className="form-grid"><div><label htmlFor="sh">Frete (R$)</label><input id="sh" inputMode="decimal" placeholder="0,00" value={meta.shipping} onChange={(e) => setMeta({ ...meta, shipping: e.target.value })} /></div></div>
            {cutoff?.enabled && cutoff.dispatchDate && (
              <div className={`alert ${cutoff.deferred ? 'warn' : 'info'}`} role="status" style={{ marginTop: 12 }}>
                <div>Horário de corte das <strong>{cutoff.cutoffTime}</strong>{cutoff.businessDaysOnly ? ' (dias úteis)' : ''}: confirmado agora, este pedido {cutoff.deferred ? <>fica para <strong>{dateBr(cutoff.dispatchDate)}</strong> (passou do corte{cutoff.businessDaysOnly ? ' ou não é dia útil' : ''})</> : <>sai <strong>hoje</strong></>}. Pedidos de marketplace não seguem este corte.</div>
              </div>
            )}
            <div style={{ marginTop: 12 }}><label htmlFor="sale-notes">Observações do vendedor / entrega</label><textarea id="sale-notes" rows={3} maxLength={1000} value={meta.notes} onChange={e => setMeta({ ...meta, notes: e.target.value })} placeholder="Ex.: cliente abre às 14h; solicitar desconto à administração." /></div>
            <FiscalChoicePicker value={meta.fiscalDocType} onChange={(v) => setMeta({ ...meta, fiscalDocType: v })} suggestion={suggestFiscal(customers.find((c) => c.id === meta.customerId))} />
          </div></div>
          )}

          <div className="totals-bar" aria-live="polite">
            <span>Produtos {brl(calc.sub)}</span><span>Descontos − {brl(calc.disc)}</span><span>Frete {brl(num(meta.shipping) ?? 0)}</span><span className="grand">Total {brl(calc.total)}</span>
          </div>
          </div>
          <div className="modal-foot">
            <button className="btn" onClick={() => (step === 0 ? setForm(null) : setStep(step - 1))}>{step === 0 ? 'Cancelar' : 'Voltar'}</button>
            {step < STEPS.length - 1
              ? <button className="btn primary" onClick={goNext}>Próximo: {STEPS[step + 1]}</button>
              : <>
                {can('sales.create') && <button className="btn" onClick={() => save(false)}>Só salvar rascunho</button>}
                <button className="btn primary" onClick={() => save(true)}>{form.id ? 'Salvar e confirmar pedido' : 'Confirmar pedido'}</button>
              </>}
          </div>
        </Dialog>
      )}

      <div className="sum-grid" role="group" aria-label="Resumo dos pedidos por situação">
        {SUMMARY_GROUPS.map((g) => (
          <button key={g.key} type="button" className={`sum ${g.tone} ${group === g.key ? 'active' : ''}`} aria-pressed={group === g.key} onClick={() => { setGroup(group === g.key ? '' : g.key); setStatus(''); setPage(1); }}>
            <span className="n">{rows ? summary[g.key] ?? 0 : '—'}</span><span className="l">{g.label}</span><span className="h">{g.hint}</span>
          </button>
        ))}
      </div>

      {selected.length > 0 && <section className="card" style={{ marginBottom: 12 }}><div className="row"><strong>{selected.length} pedido(s) selecionado(s)</strong><button className="btn" disabled={batchBusy} onClick={() => packagePrint(selected)}>Imprimir selecionados</button><button className="btn" disabled={batchBusy} onClick={() => markPrinted(selected)}>Marcar como impressos</button>{can('fiscal.emit') && <><button className="btn" disabled={batchBusy} onClick={() => batchFiscal('PREPARE')}>Preparar notas</button><button className="btn primary" disabled={batchBusy} onClick={() => batchFiscal('TRANSMIT')}>Transmitir notas</button></>}<button className="btn" disabled={batchBusy} onClick={() => { setSelected([]); setBatchResults([]); }}>Limpar seleção</button>{batchBusy && <span role="status">Processando…</span>}</div>{batchResults.length > 0 && <ul>{batchResults.map(r => <li key={r.id}>{shown.find(o => o.id === r.id)?.number ? `Pedido #${shown.find(o => o.id === r.id)!.number}: ` : ''}{r.ok ? 'Concluído: ' : 'Erro: '}{r.message}</li>)}</ul>}</section>}
      <section className="card" style={{ marginBottom: 16 }}>
        <div className="toolbar">
          <div className="search"><Search aria-hidden /><input aria-label="Buscar pedido" placeholder="Buscar por nº ou cliente…" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} /></div>
          <select aria-label="Filtrar por situação" value={status} onChange={(e) => { setStatus(e.target.value); setGroup(''); setPage(1); }} style={{ maxWidth: 220 }}>
            <option value="">Todas as situações</option>{Object.entries(ORDER_STATUS).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
          {(group || status || q) && <button className="btn sm" onClick={() => { setGroup(''); setStatus(''); setQ(''); setPage(1); }}>Limpar filtros</button>}
          <span className="muted" style={{ marginLeft: 'auto', fontSize: '0.82rem' }}>{rows ? `${total} pedido(s)` : ''}</span>
        </div>
        {!rows && !error && <Skeleton rows={4} />}
        {rows && shown.length === 0 && (rows.length === 0
          ? <EmptyState icon={<ShoppingCart size={22} />} title="Você ainda não tem pedidos" action={can('sales.create') && customers.length > 0 && whs.length > 0 ? <button className="btn primary" onClick={() => startForm()}><Plus aria-hidden />Criar o primeiro pedido</button> : undefined}>Crie um pedido para reservar estoque, expedir e emitir a nota.</EmptyState>
          : <EmptyState title="Nenhum pedido com esses filtros">Tente limpar os filtros ou buscar por outro nome.</EmptyState>)}
        {rows && shown.length > 0 && (
          <div className="table-wrap">
            <table>
              <thead><tr><th><input type="checkbox" aria-label="Selecionar pedidos desta página" checked={shown.length > 0 && shown.every(o => selected.includes(o.id))} disabled={batchBusy} onChange={e => setSelected(e.target.checked ? [...new Set([...selected, ...shown.map(o => o.id)])].slice(0, 100) : selected.filter(id => !shown.some(o => o.id === id)))} /></th><th>Nº</th><th>Cliente</th><th>Situação</th><th className="hide-sm">O que fazer agora</th><th className="num">Total</th><th>Data</th><th /></tr></thead>
              <tbody>
                {shown.map((o) => {
                  const info = STATUS_INFO[o.status];
                  return (
                    <tr key={o.id} style={detail?.id === o.id ? { background: 'var(--brand-soft)' } : undefined}>
                      <td><input type="checkbox" aria-label={`Selecionar pedido ${o.number}`} checked={selected.includes(o.id)} disabled={batchBusy || (!selected.includes(o.id) && selected.length >= 100)} onChange={e => setSelected(e.target.checked ? [...selected, o.id] : selected.filter(id => id !== o.id))} /></td><td><strong>#{o.number}</strong></td>
                      <td>{o.customer.name} <PurchaseBadge type={o.customerType} /><div className="muted" style={{ fontSize: '0.78rem' }}>{o.salesperson?.name ?? 'sem vendedor'}</div></td>
                      <td>
                        <span className={`badge dot ${info?.tone ?? ''}`}>{ORDER_STATUS[o.status]}</span>
                        <OrderMarks order={o} onToggle={(printed) => void markPrinted([o.id], printed)} />
                      </td>
                      <td className="hide-sm muted" style={{ fontSize: '0.82rem', maxWidth: 260 }}>{info?.short}</td>
                      <td className="num">{brl(o.total)}</td><td>{dateBr(o.createdAt)}</td>
                      <td><button className="btn sm" onClick={() => open(o.id)}>Abrir</button></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        {rows && <Pager page={page} pageSize={PAGE_SIZE} total={total} onPage={setPage} />}
      </section>

      <LegacyHistory kind="sales" />

      {detail && (() => {
        const info = STATUS_INFO[detail.status];
        const at = FLOW.indexOf(detail.status === 'PENDING_APPROVAL' ? 'DRAFT' : detail.status === 'CLOSED' ? 'DELIVERED' : detail.status);
        return (
          <Dialog title={`Pedido #${detail.number}`} description={<span className={`badge dot ${info?.tone ?? ''}`}>{ORDER_STATUS[detail.status]}</span>} onClose={() => setDetail(null)} xl>
            <div className="modal-body">
            {error && <Alert kind="error">{error}</Alert>}
            {ok && <Alert kind="ok">{ok}</Alert>}
            <div className="row" style={{ marginBottom: 14 }}>
              <div className="row">
                {detail.status === 'DRAFT' && can('sales.create') && <>
                  <button className="btn" onClick={() => { setDetail(null); startForm(detail); window.scrollTo({ top: 0, behavior: 'smooth' }); }}>Editar</button>
                  <button className="btn primary" onClick={() => act(async () => { const r = await api<{ status: string; reasons: string[] }>(`/sales/orders/${detail.id}/submit`, 'POST'); if (r.status === 'PENDING_APPROVAL') throw new Error(`Enviado para aprovação: ${r.reasons.join('; ')}`); }, 'Pedido confirmado e estoque reservado.')}>Confirmar pedido</button>
                </>}
                {detail.status === 'PENDING_APPROVAL' && can('sales.approve') && <>
                  <button className="btn primary" onClick={() => act(() => api(`/sales/orders/${detail.id}/approve`, 'POST'), 'Pedido aprovado e confirmado.')}>Aprovar</button>
                  <button className="btn" onClick={async () => { const r = await ui.prompt({ title: 'Rejeitar pedido', label: 'Motivo da rejeição', multiline: true, confirmLabel: 'Rejeitar' }); if (r) void act(() => api(`/sales/orders/${detail.id}/reject`, 'POST', { reason: r }), 'Pedido devolvido a rascunho.'); }}>Rejeitar</button>
                </>}
                {can('sales.create') && <button className="btn" onClick={async () => { try { const r = await api<{ id: string }>(`/sales/orders/${detail.id}/duplicate`, 'POST'); const copy = await api<Detail>(`/sales/orders/${r.id}`); setDetail(null); startForm(copy); load(); setOk('Pedido duplicado em rascunho. Escolha o pagamento e confirme.'); } catch (e) { setError((e as Error).message); } }}>Duplicar pedido</button>}
                <button className="btn" disabled={batchBusy} onClick={() => packagePrint([detail.id])}>Imprimir pedido, nota e boletos</button>
                <button className="btn" onClick={async () => { try { if (!(await printOrder(detail.id))) setError('Libere pop-ups para imprimir.'); else await markPrinted([detail.id]); } catch (e) { setError((e as Error).message); } }}><Printer aria-hidden />Imprimir venda</button>
                {['DRAFT', 'PENDING_APPROVAL', 'CONFIRMED', 'PICKING', 'PACKED'].includes(detail.status) && can('sales.create') && <button className="btn" onClick={() => cancel(detail)}>Cancelar pedido</button>}
                {['SHIPPED', 'DELIVERED', 'CLOSED'].includes(detail.status) && can('sales.return') && <button className="btn" onClick={() => doReturn(detail)}>Registrar devolução</button>}
              </div>
            </div>

            {detail.status !== 'CANCELLED' && (
              <ol className="journey" aria-label="Andamento do pedido">
                {FLOW.map((s, i) => <li key={s} className={i < at ? 'done' : i === at ? 'now' : ''} aria-current={i === at ? 'step' : undefined}>{i < at ? '✓ ' : ''}{ORDER_STATUS[s]}</li>)}
              </ol>
            )}
            {info && <div className="next-box"><div><strong>{detail.status === 'CANCELLED' || detail.status === 'CLOSED' ? 'Situação' : 'Próximo passo'}</strong><p>{info.meaning} {info.next}</p></div></div>}
            {['CONFIRMED', 'PICKING', 'PACKED', 'SHIPPED', 'DELIVERED'].includes(detail.status) && (
              <div className="card" style={{ marginBottom: 12, background: 'var(--surface-2)' }} aria-label="Andamento na expedição">
                <div className="row" style={{ justifyContent: 'space-between', gap: 8 }}>
                  <div><strong>Na Expedição</strong>
                    <div className="muted" style={{ fontSize: '0.86rem' }}>
                      {[detail.confirmedAt && `Confirmado ${new Date(detail.confirmedAt).toLocaleString('pt-BR')}`, detail.pickingStartedAt && `separação iniciada ${new Date(detail.pickingStartedAt).toLocaleString('pt-BR')}${detail.fulfillment?.pickingBy ? ` por ${detail.fulfillment.pickingBy}` : ''}`, detail.packedAt && `embalado ${new Date(detail.packedAt).toLocaleString('pt-BR')}${detail.fulfillment?.packedBy ? ` por ${detail.fulfillment.packedBy}` : ''}`, detail.shippedAt && `expedido ${new Date(detail.shippedAt).toLocaleString('pt-BR')}`, detail.deliveredAt && `entregue ${new Date(detail.deliveredAt).toLocaleString('pt-BR')}`].filter(Boolean).join(' · ')}
                    </div>
                  </div>
                  {can('sales.fulfill') && <a className="btn sm" href="/expedicao#fila">Abrir na Expedição</a>}
                </div>
                {detail.fulfillmentNote && <p className="muted" style={{ margin: '6px 0 0', fontSize: '0.84rem' }}>Observação da expedição: {detail.fulfillmentNote}</p>}
              </div>
            )}

            <div className="meta" style={{ marginBottom: 12 }}>
              <span><b>Cliente:</b> {detail.customer.name}</span><span><b>Depósito:</b> {detail.warehouse.code}</span><span><b>Vendedor:</b> {detail.salesperson?.name ?? '—'}</span><span><b>Data:</b> {dateBr(detail.createdAt)}</span>
            </div>
            <div className="meta" style={{ marginBottom: 12 }}>
              <span><b>Endereço do cliente:</b> {fullAddress(detail.customer) || 'não cadastrado'}</span>
              {detail.customer.phone && <span><b>Telefone:</b> {formatPhone(detail.customer.phone)}</span>}
            </div>
            <div className="row" style={{ marginBottom: 12 }}>
              <PurchaseBadge type={detail.customerType} />
              {detail.dispatchDate && <span className={`badge ${detail.dispatchDeferred ? 'warn' : ''}`} title={detail.dispatchDeferred ? 'Confirmado depois do horário de corte (ou fora de dia útil)' : 'Confirmado antes do horário de corte'}>Saída prevista: {dateBr(detail.dispatchDate)}{detail.dispatchDeferred ? ' · após o corte' : ''}</span>}
              <span className="badge">Tabela de {detail.priceTable === 'WHOLESALE' ? 'atacado' : 'varejo'}</span>
              <span className="badge">Pagamento: {detail.paymentMethod ? PAYMENT_LABEL[detail.paymentMethod] : 'não informado'}{detail.paymentMethod === 'BOLETO' ? ` em ${detail.installmentCount}x` : ''}</span>
              <span className={`badge ${detail.fiscalDocType === 'NONE' ? '' : 'brand'}`}>Documento fiscal: {FISCAL_LABEL[detail.fiscalDocType ?? 'NONE']}</span>
              <button className="btn sm" onClick={() => setFiscalView({ id: detail.id, docType: detail.fiscalDocType ?? 'NONE' })}>{detail.fiscalDocType === 'NONE' ? 'Ver modelos (NF-e e NFC-e)' : 'Ver documento'}</button>
            </div>
            {can('fiscal.emit') && <EmitInvoice order={detail} onDone={() => void open(detail.id)} />}
            {(detail.fiscalDocuments?.length ?? 0) > 0 && (
              <div className="card" style={{ marginBottom: 12 }} aria-label="Notas fiscais da venda">
                <h3 style={{ margin: '0 0 6px', fontSize: '0.98rem' }}>Notas fiscais desta venda</h3>
                {detail.fiscalDocuments!.map((n) => (
                  <div className="row" key={n.id} style={{ justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                    <span><strong>{n.model === '65' ? 'NFC-e' : 'NF-e'} {n.number ?? '—'}/{n.series ?? '—'}</strong>{n.splitTotal && n.splitTotal > 1 ? <span className="muted"> · cupom {n.splitIndex}/{n.splitTotal}{n.totalInvoice ? ` · ${brl(n.totalInvoice)}` : ''}</span> : null} <span className={`badge ${n.status === 'AUTHORIZED' ? 'ok' : 'warn'}`}>{FISCAL_STATUS[n.status] ?? n.status}</span>{n.environment === 'HOMOLOGACAO' && <span className="badge" style={{ marginLeft: 4 }}>homologação</span>}</span>
                    {n.status === 'AUTHORIZED' && <span className="row"><a className="btn sm" href={`/api/sales/orders/${detail.id}/documents/${n.id}/file?kind=danfe`} target="_blank" rel="noreferrer"><FileText aria-hidden />{n.model === '65' ? 'Cupom (DANFCe)' : 'DANFE'}</a><a className="btn sm" href={`/api/sales/orders/${detail.id}/documents/${n.id}/file?kind=xml`}>XML</a></span>}
                  </div>
                ))}
              </div>
            )}
            {detail.installments.length > 0 && <p className="muted" style={{ margin: '0 0 6px', fontSize: '0.82rem' }}>Cobrança: o sistema gera as parcelas a receber (abaixo e no Financeiro). Anexe o PDF do boleto emitido pelo banco para imprimir aqui ou junto com o pedido. Anexar não registra nem cancela cobranças no banco.</p>}
            {(detail.paymentMethod === 'BOLETO' || detail.installments.length > 0) && (detail.installments.length > 0
              ? <><div className="row" style={{ marginBottom: 8 }}><SicoobAllBoletos orderId={detail.id} data={sicoob.data} canIssue={can('sales.create') && detail.paymentMethod === 'BOLETO' && detail.installments.some((t) => ['OPEN', 'PARTIAL'].includes(t.status))} onDone={sicoob.reload} /></div><div className="table-wrap" style={{ marginBottom: 12 }}><table><thead><tr><th>Parcela</th><th>Vencimento</th><th className="num">Valor</th><th>Situação</th><th>Boleto</th>{sicoob.data?.enabled && <th>Sicoob (boleto / Pix)</th>}</tr></thead><tbody>{detail.installments.map((t) => <tr key={t.id}><td>{t.installmentNo}/{t.installmentTotal}</td><td>{dateBr(t.dueDate)}</td><td className="num">{brl(t.amount)}</td><td><span className={`badge ${t.status === 'PAID' ? 'ok' : t.status === 'CANCELLED' ? 'danger' : ''}`}>{t.status === 'PAID' ? 'Paga' : t.status === 'PARTIAL' ? 'Paga em parte' : t.status === 'CANCELLED' ? t.cancelReason?.startsWith('Compensado') ? 'Compensada por crédito' : 'Cancelada' : 'Em aberto'}</span></td><td>{['OPEN', 'PARTIAL'].includes(t.status) && <BoletoActions orderId={detail.id} titleId={t.id} available={!!t.hasBoleto} editable={can('finance.manage')} onChanged={() => open(detail.id)} />}</td>{sicoob.data?.enabled && <td>{(['OPEN', 'PARTIAL'].includes(t.status) || sicoob.data.charges.some((c) => c.titleId === t.id && c.status === 'PAID')) && <SicoobInstallment orderId={detail.id} titleId={t.id} data={sicoob.data} canIssue={can('sales.create')} onChanged={() => { sicoob.reload(); void open(detail.id); }} />}</td>}</tr>)}</tbody></table></div></>
              : detail.firstDueDate && <p className="muted" style={{ marginTop: 0 }}>Boleto em {detail.installmentCount}x, 1º vencimento em {dateBr(detail.firstDueDate)}. As contas a receber são criadas quando o pedido for confirmado.</p>)}
            <DeliveryProofs orderId={detail.id} />
            {detail.notes && <p><strong>Observações do vendedor:</strong> {detail.notes}</p>}
            {detail.approvalReason && <Alert kind="warn">{detail.approvalReason}</Alert>}
            {detail.cancelReason && <Alert kind="error">Cancelado: {detail.cancelReason}</Alert>}
            <div className="table-wrap">
              <table>
                <thead><tr><th>Produto</th><th>Qtd.</th><th className="num">Preço</th><th>Desc.</th><th className="num">Total</th><th>Devolvido</th></tr></thead>
                <tbody>{detail.items.map((i) => <tr key={i.id}><td>{i.product.sku} — {i.product.name}</td><td>{i.sellMode === 'PACK' && i.packSize ? <>{i.quantity / i.packSize} cx<div className="muted" style={{ fontSize: '0.76rem' }}>{i.quantity} un · cx c/ {i.packSize}</div></> : i.quantity}</td><td className="num">{i.sellMode === 'PACK' && i.packPrice ? <>{brl(i.packPrice)}<div className="muted" style={{ fontSize: '0.76rem' }}>{brl(i.unitPrice)} / un</div></> : brl(i.unitPrice)}</td><td>{Number(i.discountPct)}%</td><td className="num">{brl(i.total)}</td><td>{i.returnedQty}</td></tr>)}</tbody>
              </table>
            </div>
            {can('management.view') && (() => {
              const net = detail.items.reduce((a, i) => a + Number(i.total) * ((i.quantity - i.returnedQty) / i.quantity), 0);
              const cost = detail.items.reduce((a, i) => a + Number(i.costSnapshot ?? 0) * (i.quantity - i.returnedQty), 0);
              const missing = detail.items.some((i) => i.costSnapshot === null || i.costSnapshot === undefined);
              const m = net - cost;
              return <p className="muted" style={{ marginBottom: 0, textAlign: 'right', fontSize: '0.84rem' }}>Margem bruta da mercadoria: <strong>{brl(m)}</strong> ({net > 0 ? ((m / net) * 100).toLocaleString('pt-BR', { maximumFractionDigits: 1 }) : '—'}%) · custo {brl(cost)}{missing ? ' · há item sem custo cadastrado' : ''}</p>;
            })()}
            <div className="totals-bar" style={{ marginTop: 12 }}>
              <span>Produtos {brl(detail.subtotal)}</span><span>Descontos − {brl(detail.discountTotal)}</span><span>Frete {brl(detail.shipping)}</span><span className="grand">Total {brl(detail.total)}</span>
            </div>
            </div>
          </Dialog>
        );
      })()}
      {picker && (
        <ProductSearchDialog
          initial={products}
          usedIds={new Set(lines.filter((_, k) => k !== picker.index).map((l) => l.productId).filter(Boolean))}
          table={meta.priceTable}
          single={false}
          onConfirm={(picked) => applyPicked(picker.index, picked)}
          onClose={() => setPicker(null)}
        />
      )}
      {fiscalView && <FiscalPreviewDialog orderId={fiscalView.id} docType={fiscalView.docType} onClose={() => setFiscalView(null)} />}
    </>
  );
}

function CustomerPicker({ customers, value, onSelect }: { customers: Customer[]; value: string; onSelect: (customer: Customer | null) => void }) {
  const selected = customers.find((c) => c.id === value);
  const [query, setQuery] = useState(selected?.name ?? '');
  const [matches, setMatches] = useState<Customer[]>(customers.slice(0, 30));
  const [open, setOpen] = useState(false);

  useEffect(() => { if (selected && !open) setQuery(selected.name); }, [selected?.id]);
  useEffect(() => {
    const term = query.trim();
    if (!term) { setMatches(customers.slice(0, 30)); return; }
    const timer = setTimeout(() => {
      api<Customer[]>(`/customers?search=${encodeURIComponent(term)}`).then((rows) => setMatches(rows.slice(0, 50))).catch(() => setMatches([]));
    }, 180);
    return () => clearTimeout(timer);
  }, [query, customers]);

  function choose(c: Customer) { setQuery(c.name); setOpen(false); onSelect(c); }
  return <div className="customer-picker" style={{ position: 'relative' }}>
    <label htmlFor="customer-search">Cliente *</label>
    <input id="customer-search" value={query} autoComplete="off" placeholder="Busque por nome, CPF ou CNPJ…" onFocus={() => setOpen(true)} onChange={(e) => { setQuery(e.target.value); setOpen(true); if (!e.target.value.trim()) onSelect(null); }} />
    {open && <>
      <button type="button" aria-label="Fechar busca de clientes" className="picker-backdrop" onClick={() => setOpen(false)} />
      <div className="picker-options" role="listbox">
        {matches.length === 0 ? <div className="picker-empty">Nenhum cliente encontrado.</div> : matches.map((c) => <button type="button" role="option" aria-selected={c.id === value} key={c.id} onClick={() => choose(c)}><strong>{c.name}</strong><span>{c.document ? c.document : c.kind === 'PJ' ? 'Pessoa jurídica sem CNPJ' : 'Pessoa física sem CPF'}</span></button>)}
      </div>
    </>}
  </div>;
}

