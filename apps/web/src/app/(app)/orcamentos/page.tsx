'use client';

import { FileText, Lock, Plus, Printer, Search, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { Alert, Dialog, EmptyState, PageHeader, Pager, Skeleton, useUi } from '@/components/ui';
import { api } from '@/lib/api';
import { brl, dateBr } from '@/lib/format';
import { brlNum, isPackProduct, linePrice, tablePrices, type SellMode } from '@/lib/packs';
import { DUE_SOURCE, PAYMENT_LABEL } from '@/lib/order-flow';
import type { PaymentTerm } from '@/components/payment-terms';
import { useDueRule } from '@/components/due-rules';
import { useSession } from '@/lib/session';
import { printQuote } from './print';

interface QuoteRow { id: string; number: number; displayStatus: string; validUntil: string; total: string; createdAt: string; customer: { name: string } }
interface QuoteDetail extends QuoteRow {
  expired: boolean; status: string; customerId: string; salespersonId?: string | null; warehouseId: string; paymentMethod: string | null; notes: string | null; subtotal: string; discountTotal: string; shipping: string; lostReason: string | null;
  customer: { id: string; name: string; document: string | null; phone: string | null; email: string | null };
  items: { id: string; productId: string; quantity: number; unitPrice: string; discountPct: string; total: string; sellMode?: SellMode; packSize?: number | null; packPrice?: string | null; product: { sku: string; name: string; saleUnit: string } }[];
  order: { id: string; number: number; status: string } | null;
}
interface Product { id: string; sku: string; name: string; suggestedPrice: string | null; wholesalePrice?: string | null; saleUnit?: string | null; unitsPerBox?: number | null }
interface Customer { id: string; name: string }
interface Warehouse { id: string; code: string; name: string; active: boolean }
/** `mode` PACK: quantity = caixas e unitPrice = preço da caixa; UNIT: unidades e preço da unidade. */
interface Line { productId: string; quantity: string; unitPrice: string; discountPct: string; mode: SellMode }

const STATUS: Record<string, [string, string]> = { OPEN: ['Em aberto', 'info'], CONVERTED: ['Virou pedido', 'ok'], LOST: ['Perdido', 'danger'], EXPIRED: ['Vencido', 'warn'] };
const num = (v: string) => (v.trim() === '' ? undefined : Number(v.replace(',', '.')));
const emptyLine = (): Line => ({ productId: '', quantity: '1', unitPrice: '', discountPct: '', mode: 'UNIT' });
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
const PAGE_SIZE = 50;

export default function OrcamentosPage() {
  const { can } = useSession();
  const ui = useUi();
  const [rows, setRows] = useState<QuoteRow[] | null>(null);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [filter, setFilter] = useState('');
  const [q, setQ] = useState('');
  const [detail, setDetail] = useState<QuoteDetail | null>(null);
  const [form, setForm] = useState<{ id?: string } | null>(null);
  const [convert, setConvert] = useState<QuoteDetail | null>(null);
  const [error, setError] = useState('');
  const [products, setProducts] = useState<Product[]>([]); const [customers, setCustomers] = useState<Customer[]>([]); const [whs, setWhs] = useState<Warehouse[]>([]);

  const load = useCallback(() => {
    const query = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String((page - 1) * PAGE_SIZE) });
    if (filter) query.set('status', filter);
    if (q.trim()) query.set('search', q.trim());
    api<{ items: QuoteRow[]; total: number }>(`/quotes?${query}`).then((r) => { setRows(r.items); setTotal(r.total); setError(''); }).catch((e) => setError(e.message));
  }, [filter, page, q]);
  useEffect(() => { const t = setTimeout(load, 250); return () => clearTimeout(t); }, [load]);
  useEffect(() => {
    api<{ items: Product[] }>('/products?limit=200').then((r) => setProducts(r.items)).catch(() => undefined);
    api<Customer[]>('/customers').then(setCustomers).catch(() => undefined);
    api<{ establishments: { warehouses: Warehouse[] }[] }[]>('/structure').then((t) => setWhs(t.flatMap((c) => c.establishments.flatMap((e) => e.warehouses)).filter((w) => w.active))).catch(() => undefined);
  }, []);
  const open = useCallback(async (id: string) => { setError(''); try { setDetail(await api<QuoteDetail>(`/quotes/${id}`)); } catch (e) { setError((e as Error).message); } }, []);
  const shown = rows ?? [];

  async function lost(d: QuoteDetail) {
    const reason = await ui.prompt({ title: 'Marcar como perdido', label: 'Motivo (ex.: fechou com concorrente)', confirmLabel: 'Marcar como perdido', danger: true, cancelLabel: 'Voltar' });
    if (!reason) return;
    try { await api(`/quotes/${d.id}/lost`, 'POST', { reason }); ui.toast.ok('Orçamento marcado como perdido.'); load(); await open(d.id); } catch (e) { setError((e as Error).message); }
  }
  async function print(d: QuoteDetail) {
    try { if (!(await printQuote(d.id))) ui.toast.error('Libere pop-ups para imprimir.'); } catch (e) { ui.toast.error((e as Error).message); }
  }

  return (
    <>
      <PageHeader title="Orçamentos" description="Monte uma proposta com preços fixos e validade. Se o cliente aceitar, converta em pedido com um clique, sem digitar de novo." actions={can('sales.create') && <button className="btn primary" onClick={() => setForm({})} disabled={!customers.length || !whs.length}><Plus aria-hidden />Novo orçamento</button>} />
      {error && <Alert kind="error">{error}</Alert>}
      <section className="card">
        <div className="toolbar">
          <div className="search"><Search aria-hidden /><input aria-label="Buscar orçamento" placeholder="Buscar por nº ou cliente…" value={q} onChange={(e) => { setQ(e.target.value); setPage(1); }} /></div>
          <select aria-label="Situação" value={filter} onChange={(e) => { setFilter(e.target.value); setPage(1); }} style={{ maxWidth: 200 }}><option value="">Todas as situações</option><option value="OPEN">Em aberto</option><option value="EXPIRED">Vencidos</option><option value="CONVERTED">Viraram pedido</option><option value="LOST">Perdidos</option></select>
        </div>
        {!rows && !error && <Skeleton rows={4} />}
        {rows && shown.length === 0 && <EmptyState icon={<FileText size={22} />} title="Nenhum orçamento">Crie um orçamento para o cliente decidir; ao aceitar, vire pedido.</EmptyState>}
        {rows && shown.length > 0 && (
          <div className="table-wrap"><table>
            <thead><tr><th>Nº</th><th>Cliente</th><th>Situação</th><th>Válido até</th><th className="num">Total</th><th /></tr></thead>
            <tbody>{shown.map((r) => { const [l, tone] = STATUS[r.displayStatus] ?? [r.displayStatus, '']; return (
              <tr key={r.id}><td><strong>#{r.number}</strong></td><td>{r.customer.name}</td><td><span className={`badge dot ${tone}`}>{l}</span></td><td>{dateBr(r.validUntil)}</td><td className="num">{brl(r.total)}</td><td><button className="btn sm" onClick={() => open(r.id)}>Abrir</button></td></tr>
            ); })}</tbody>
          </table></div>
        )}
        {rows && <Pager page={page} pageSize={PAGE_SIZE} total={total} onPage={setPage} />}
      </section>

      {detail && (() => {
        const [l, tone] = STATUS[detail.displayStatus] ?? [detail.displayStatus, ''];
        const canAct = detail.status === 'OPEN' && can('sales.create');
        return (
          <Dialog title={`Orçamento #${detail.number}`} description={<span className={`badge dot ${tone}`}>{l}</span>} onClose={() => setDetail(null)} xl>
            <div className="modal-body">
              {error && <Alert kind="error">{error}</Alert>}
              <div className="row" style={{ marginBottom: 14 }}>
                {canAct && !detail.expired && <button className="btn primary" onClick={() => setConvert(detail)}>Converter em pedido</button>}
                {canAct && <button className="btn" onClick={() => { setDetail(null); setForm({ id: detail.id }); }}>{detail.expired ? 'Renovar / editar' : 'Editar'}</button>}
                <button className="btn" onClick={() => print(detail)}><Printer aria-hidden />Imprimir proposta</button>
                {canAct && <button className="btn" onClick={() => lost(detail)}>Perdido</button>}
              </div>
              {detail.expired && <Alert kind="warn">Orçamento vencido em {dateBr(detail.validUntil)}. Use “Renovar / editar” para nova validade e conferir os preços.</Alert>}
              {detail.order && <Alert kind="ok">Virou o pedido #{detail.order.number}. Veja em Vendas e pedidos.</Alert>}
              {detail.lostReason && <Alert kind="error">Perdido: {detail.lostReason}</Alert>}
              <div className="meta" style={{ marginBottom: 12 }}><span><b>Cliente:</b> {detail.customer.name}</span><span><b>Válido até:</b> {dateBr(detail.validUntil)}</span>{detail.paymentMethod && <span><b>Pagamento previsto:</b> {PAYMENT_LABEL[detail.paymentMethod]}</span>}</div>
              <div className="table-wrap"><table>
                <thead><tr><th>Produto</th><th>Qtd.</th><th className="num">Preço</th><th>Desc.</th><th className="num">Total</th></tr></thead>
                <tbody>{detail.items.map((i) => <tr key={i.id}><td>{i.product.sku} — {i.product.name}</td><td>{i.sellMode === 'PACK' && i.packSize ? <>{i.quantity / i.packSize} cx<div className="muted" style={{ fontSize: '0.76rem' }}>{i.quantity} un · cx c/ {i.packSize}</div></> : i.quantity}</td><td className="num">{i.sellMode === 'PACK' && i.packPrice ? <>{brl(i.packPrice)}<div className="muted" style={{ fontSize: '0.76rem' }}>{brl(i.unitPrice)} / un</div></> : brl(i.unitPrice)}</td><td>{Number(i.discountPct)}%</td><td className="num">{brl(i.total)}</td></tr>)}</tbody>
              </table></div>
              <div className="totals-bar" style={{ marginTop: 12 }}><span>Produtos {brl(detail.subtotal)}</span><span>Descontos − {brl(detail.discountTotal)}</span><span>Frete {brl(detail.shipping)}</span><span className="grand">Total {brl(detail.total)}</span></div>
              {detail.notes && <p className="muted">{detail.notes}</p>}
            </div>
          </Dialog>
        );
      })()}

      {form && <QuoteForm id={form.id} products={products} customers={customers} whs={whs} onClose={() => setForm(null)} onSaved={async (id) => { setForm(null); load(); ui.toast.ok('Orçamento salvo.'); await open(id); }} />}
      {convert && <ConvertDialog quote={convert} onClose={() => setConvert(null)} onDone={async (r) => { setConvert(null); load(); await open(convert.id); ui.toast.ok(r.orderStatus === 'CONFIRMED' ? `Pedido #${r.orderNumber} criado e confirmado.` : r.orderStatus === 'PENDING_APPROVAL' ? `Pedido #${r.orderNumber} criado e enviado para aprovação: ${r.reasons.join('; ')}` : `Pedido #${r.orderNumber} criado como rascunho.`); }} />}
    </>
  );
}

function QuoteForm({ id, products, customers, whs, onClose, onSaved }: { id?: string; products: Product[]; customers: Customer[]; whs: Warehouse[]; onClose: () => void; onSaved: (id: string) => void }) {
  const [meta, setMeta] = useState({ customerId: customers[0]?.id ?? '', warehouseId: whs[0]?.id ?? '', validDays: '7', paymentMethod: '', shipping: '', notes: '' });
  const { can } = useSession();
  const [lines, setLines] = useState<Line[]>([emptyLine()]);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!id) return;
    api<QuoteDetail>(`/quotes/${id}`).then((d) => { setMeta({ customerId: d.customerId, warehouseId: d.warehouseId, validDays: '7', paymentMethod: d.paymentMethod ?? '', shipping: String(Number(d.shipping) || ''), notes: d.notes ?? '' }); setLines(d.items.map((i): Line => i.sellMode === 'PACK' && i.packSize ? ({ productId: i.productId, quantity: String(i.quantity / i.packSize), unitPrice: i.packPrice ?? i.unitPrice, discountPct: String(Number(i.discountPct) || ''), mode: 'PACK' }) : ({ productId: i.productId, quantity: String(i.quantity), unitPrice: i.unitPrice, discountPct: String(Number(i.discountPct) || ''), mode: 'UNIT' }))); }).catch((e) => setError(e.message));
  }, [id]);
  const set = (i: number, patch: Partial<Line>) => setLines(lines.map((l, k) => (k === i ? { ...l, ...patch } : l)));
  const calc = lines.map((l) => { const g = (Number(l.quantity) || 0) * (num(l.unitPrice) ?? 0); return g * (1 - (num(l.discountPct) ?? 0) / 100); });
  const total = calc.reduce((a, b) => a + b, 0) + (num(meta.shipping) ?? 0);

  async function save() {
    setError('');
    // quem não pode alterar preço não envia valor: o servidor usa a tabela do cliente (varejo/atacado)
    const items = lines.filter((l) => l.productId).map((l) => ({ productId: l.productId, quantity: Number(l.quantity), ...(can('sales.price_edit') ? { unitPrice: num(l.unitPrice) } : {}), discountPct: num(l.discountPct), sellMode: l.mode }));
    if (!items.length) { setError('Escolha ao menos um produto.'); return; }
    const body = { customerId: meta.customerId, warehouseId: meta.warehouseId, validDays: Number(meta.validDays) || 7, shipping: num(meta.shipping) ?? 0, notes: meta.notes || undefined, ...(meta.paymentMethod ? { paymentMethod: meta.paymentMethod } : {}), items };
    try { const r = id ? await api<{ id: string }>(`/quotes/${id}`, 'PUT', body) : await api<{ id: string }>('/quotes', 'POST', body); onSaved(r.id); } catch (e) { setError((e as Error).message); }
  }
  return (
    <Dialog title={id ? 'Editar orçamento' : 'Novo orçamento'} description="Preços e descontos ficam fixos até a validade. O estoque não é reservado." onClose={onClose} xl>
      <div className="modal-body">
        {error && <Alert kind="error">{error}</Alert>}
        <div className="form-grid">
          <div><label htmlFor="q-c">Cliente *</label><select id="q-c" value={meta.customerId} onChange={(e) => setMeta({ ...meta, customerId: e.target.value })}>{customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></div>
          <div><label htmlFor="q-w">Depósito de saída *</label><select id="q-w" value={meta.warehouseId} onChange={(e) => setMeta({ ...meta, warehouseId: e.target.value })}>{whs.map((w) => <option key={w.id} value={w.id}>{w.code} — {w.name}</option>)}</select></div>
          <div><label htmlFor="q-v">Validade (dias a partir de hoje)</label><input id="q-v" inputMode="numeric" value={meta.validDays} onChange={(e) => setMeta({ ...meta, validDays: e.target.value.replace(/\D/g, '') })} /></div>
          <div><label htmlFor="q-p">Pagamento previsto</label><select id="q-p" value={meta.paymentMethod} onChange={(e) => setMeta({ ...meta, paymentMethod: e.target.value })}><option value="">A definir</option>{Object.entries(PAYMENT_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></div>
          <div><label htmlFor="q-s">Frete (R$)</label><input id="q-s" inputMode="decimal" placeholder="0,00" value={meta.shipping} onChange={(e) => setMeta({ ...meta, shipping: e.target.value })} /></div>
        </div>
        <h3 style={{ margin: '16px 0 8px' }}>Produtos</h3>
        <div className="line-grid head" aria-hidden><span>Produto</span><span>Qtd.</span><span>Preço (R$)</span><span>Desc. %</span><span style={{ textAlign: 'right' }}>Total</span><span /></div>
        {lines.map((l, i) => (
          <div className="line-grid" key={i}>
            <div style={{ minWidth: 0 }}>
              <select aria-label="Produto" value={l.productId} onChange={(e) => { const p = products.find((x) => x.id === e.target.value); const mode: SellMode = isPackProduct(p) ? 'PACK' : 'UNIT'; set(i, { productId: e.target.value, mode, unitPrice: linePrice(p, 'RETAIL', mode) || l.unitPrice }); }}><option value="">Escolha o produto…</option>{products.map((p) => <option key={p.id} value={p.id}>{p.sku} — {p.name}</option>)}</select>
              {(() => { const lp = products.find((x) => x.id === l.productId); if (!lp || !isPackProduct(lp)) return null; const t = tablePrices(lp, 'RETAIL'); return (<div className="pack-opts"><span className="seg" role="group" aria-label="Como vender"><button type="button" aria-pressed={l.mode === 'PACK'} onClick={() => set(i, { mode: 'PACK', unitPrice: linePrice(lp, 'RETAIL', 'PACK') || l.unitPrice })}>Caixa fechada</button><button type="button" aria-pressed={l.mode === 'UNIT'} onClick={() => set(i, { mode: 'UNIT', unitPrice: linePrice(lp, 'RETAIL', 'UNIT') || l.unitPrice })}>Unidade</button></span><span className="pack-info">Caixa c/ {t.per} un: <strong>{t.box !== null ? brlNum(t.box) : '—'}</strong> · Unidade: <strong>{t.unit !== null ? brlNum(t.unit) : '—'}</strong></span></div>); })()}
            </div>
            <input aria-label={l.mode === 'PACK' ? 'Quantidade de caixas' : 'Quantidade'} inputMode="numeric" placeholder={l.mode === 'PACK' ? 'cx' : undefined} value={l.quantity} onChange={(e) => set(i, { quantity: e.target.value })} />
            <span className={`price-cell${can('sales.price_edit') ? '' : ' locked'}`} title={can('sales.price_edit') ? undefined : 'Preço definido pela tabela. Só quem tem permissão de alterar preços (gerente) pode editar.'}>{!can('sales.price_edit') && <Lock size={13} aria-hidden />}<input aria-label={can('sales.price_edit') ? 'Preço unitário' : 'Preço unitário (travado pela tabela)'} inputMode="decimal" placeholder="0,00" value={l.unitPrice} readOnly={!can('sales.price_edit')} tabIndex={can('sales.price_edit') ? undefined : -1} onChange={(e) => set(i, { unitPrice: e.target.value })} /></span>
            <input aria-label="Desconto %" inputMode="decimal" placeholder="0" value={l.discountPct} onChange={(e) => set(i, { discountPct: e.target.value })} />
            <span className="tot">{brl(calc[i])}</span>
            {lines.length > 1 ? <button type="button" className="btn sm" aria-label="Remover item" onClick={() => setLines(lines.filter((_, k) => k !== i))}><Trash2 aria-hidden /></button> : <span />}
          </div>
        ))}
        <button type="button" className="btn sm" onClick={() => setLines([...lines, emptyLine()])}><Plus aria-hidden />Adicionar produto</button>
        <div style={{ marginTop: 12 }}><label htmlFor="q-n">Observações para o cliente</label><input id="q-n" maxLength={1000} value={meta.notes} onChange={(e) => setMeta({ ...meta, notes: e.target.value })} /></div>
        <div className="totals-bar" style={{ marginTop: 12 }} aria-live="polite"><span className="grand">Total {brl(total)}</span></div>
      </div>
      <div className="modal-foot"><button className="btn" onClick={onClose}>Cancelar</button><button className="btn primary" onClick={save}>Salvar orçamento</button></div>
    </Dialog>
  );
}

function ConvertDialog({ quote, onClose, onDone }: { quote: QuoteDetail; onClose: () => void; onDone: (r: { orderId: string; orderNumber: number; orderStatus: string; reasons: string[] }) => void }) {
  const [f, setF] = useState({ paymentTermId: '', paymentMethod: quote.paymentMethod ?? '', installments: '1', firstDueDate: '', confirm: true });
  const [error, setError] = useState(''); const [busy, setBusy] = useState(false);
  const [terms, setTerms] = useState<PaymentTerm[]>([]);
  useEffect(() => { api<{ items: PaymentTerm[] }>(`/payment-terms?customerId=${quote.customer.id}`).then(r => setTerms(r.items.filter(t => t.active))).catch(e => setError(e.message)); }, [quote.customer.id]);
  const due = useDueRule(f.paymentMethod === 'BOLETO' ? quote.customer.id : '', quote.salespersonId ?? undefined);
  const dueLocked = !!due?.rule?.locked && !due.canOverride;
  useEffect(() => { if (due?.dates[0]) setF((x) => (dueLocked || !x.firstDueDate ? { ...x, firstDueDate: due.dates[0] } : x)); }, [due]);
  async function go() {
    setError('');
    if (!f.paymentMethod) { setError('Escolha a forma de pagamento.'); return; }
    if (f.paymentMethod === 'BOLETO' && !f.paymentTermId && !f.firstDueDate) { setError('Boleto: informe o vencimento da primeira parcela.'); return; }
    setBusy(true);
    try { onDone(await api(`/quotes/${quote.id}/convert`, 'POST', { paymentMethod: f.paymentMethod, paymentTermId: f.paymentTermId || undefined, confirm: f.confirm, ...(f.paymentMethod === 'BOLETO' ? { installments: Number(f.installments) || 1, firstDueDate: f.firstDueDate } : {}) })); } catch (e) { setError((e as Error).message); }
    setBusy(false);
  }
  return (
    <Dialog title={`Converter orçamento #${quote.number} em pedido`} description={`Os mesmos itens e preços (${brl(quote.total)}) viram um pedido.`} onClose={onClose}>
      <div className="modal-body">
        {error && <Alert kind="error">{error}</Alert>}
        <div className="form-grid">
          <div><label htmlFor="cv-p">Forma de pagamento *</label><select id="cv-p" value={f.paymentMethod} onChange={(e) => setF({ ...f, paymentMethod: e.target.value })}><option value="">Selecione…</option>{Object.entries(PAYMENT_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}</select></div>
          {f.paymentMethod === 'BOLETO' && <div><label>Condição de pagamento</label><select value={f.paymentTermId} onChange={e => setF({ ...f, paymentTermId: e.target.value })}><option value="">Selecionar condição / vencimento manual autorizado</option>{terms.map(t => <option key={t.id} value={t.id}>{t.name} — {t.days.join('/')} dias</option>)}</select></div>}
          {f.paymentMethod === 'BOLETO' && !f.paymentTermId && <>
            <div><label htmlFor="cv-n">Parcelas</label><select id="cv-n" value={f.installments} onChange={(e) => setF({ ...f, installments: e.target.value })}>{Array.from({ length: 12 }, (_, i) => i + 1).map((n) => <option key={n} value={n}>{n}x</option>)}</select></div>
            <div><label htmlFor="cv-d">Vencimento da 1ª parcela *</label><input id="cv-d" type="date" min={new Date().toISOString().slice(0, 10)} value={f.firstDueDate} disabled={dueLocked} onChange={(e) => setF({ ...f, firstDueDate: e.target.value })} />{due?.rule && <small className="muted">Dia(s) {due.rule.days.join(', ')} ({DUE_SOURCE[due.rule.source]}){dueLocked ? ': definido pelo administrador.' : '.'}</small>}</div>
          </>}
        </div>
        <label style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 12 }}><input type="checkbox" checked={f.confirm} onChange={(e) => setF({ ...f, confirm: e.target.checked })} style={{ width: 'auto' }} />Confirmar o pedido agora (reserva o estoque)</label>
        <p className="muted" style={{ fontSize: '0.82rem' }}>Se o estoque faltar, o limite de crédito estourar ou o desconto passar da política, o pedido segue para aprovação ou fica como rascunho, com o motivo.</p>
      </div>
      <div className="modal-foot"><button className="btn" onClick={onClose}>Cancelar</button><button className={`btn primary ${busy ? 'loading' : ''}`} disabled={busy} onClick={go}>Criar pedido</button></div>
    </Dialog>
  );
}
