'use client';

import { Plus } from 'lucide-react';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { api } from '@/lib/api';
import { Alert, Dialog, Skeleton, useUi } from '@/components/ui';
import type { DueRuleInfo } from '@/lib/order-flow';

interface RuleRow { id: string; customerId: string | null; salespersonId: string | null; days: number[]; minDays: number; locked: boolean; customer: { name: string } | null; salesperson: { name: string } | null }
type Scope = 'DEFAULT' | 'SALESPERSON' | 'CUSTOMER';
interface Option { id: string; name: string }

/** Regra de vencimento que vale para este cliente/vendedor; nulo enquanto carrega ou sem cliente. */
export function useDueRule(customerId: string, salespersonId?: string): DueRuleInfo | null {
  const [state, setState] = useState<{ key: string; info: DueRuleInfo } | null>(null);
  const key = customerId ? `customerId=${customerId}${salespersonId ? `&salespersonId=${salespersonId}` : ''}` : '';
  useEffect(() => {
    if (!key) return;
    let live = true;
    api<DueRuleInfo>(`/sales/due-rule?${key}`).then((info) => { if (live) setState({ key, info }); }).catch(() => undefined);
    return () => { live = false; };
  }, [key]);
  return key && state?.key === key ? state.info : null;
}

/** Cria ou altera a regra de um alvo. Com `customer`, o alvo já vem escolhido (tela de clientes). */
export function DueRuleDialog({ rules, editing, customer, onClose, onSaved }: { rules: RuleRow[]; editing?: RuleRow | null; customer?: Option; onClose: () => void; onSaved: (message: string) => void }) {
  const initial = editing ?? (customer ? rules.find((r) => r.customerId === customer.id) : undefined);
  const [scope, setScope] = useState<Scope>(customer || initial?.customerId ? 'CUSTOMER' : initial?.salespersonId ? 'SALESPERSON' : 'DEFAULT');
  const [salespersonId, setSalespersonId] = useState(initial?.salespersonId ?? '');
  const [customerId, setCustomerId] = useState(customer?.id ?? initial?.customerId ?? '');
  const [search, setSearch] = useState('');
  const [sellers, setSellers] = useState<Option[]>([]);
  const [customers, setCustomers] = useState<Option[]>([]);
  const [days, setDays] = useState(initial?.days.join(', ') ?? '');
  const [minDays, setMinDays] = useState(String(initial?.minDays ?? 1));
  const [locked, setLocked] = useState(initial?.locked ?? false);
  const [error, setError] = useState('');
  const fixedTarget = !!editing || !!customer;

  useEffect(() => { if (!fixedTarget) api<Option[]>('/salespeople').then(setSellers).catch((e) => setError(e.message)); }, [fixedTarget]);
  useEffect(() => {
    if (fixedTarget || scope !== 'CUSTOMER') return;
    const t = setTimeout(() => { api<Option[]>(`/customers${search.trim() ? `?search=${encodeURIComponent(search.trim())}` : ''}`).then((r) => setCustomers(r.slice(0, 100))).catch((e) => setError(e.message)); }, 200);
    return () => clearTimeout(t);
  }, [fixedTarget, scope, search]);

  /** Ao escolher um alvo que já tem regra, mostra a regra atual (salvar substitui). */
  function load(next: { scope: Scope; salespersonId?: string; customerId?: string }) {
    const r = rules.find((x) => (next.scope === 'DEFAULT' ? !x.customerId && !x.salespersonId : next.scope === 'SALESPERSON' ? x.salespersonId === next.salespersonId : x.customerId === next.customerId));
    if (r) { setDays(r.days.join(', ')); setMinDays(String(r.minDays)); setLocked(r.locked); }
  }

  async function save(e: FormEvent) {
    e.preventDefault(); setError('');
    const list = [...new Set(days.split(/[^0-9]+/).filter(Boolean).map(Number))];
    if (!list.length || list.some((d) => d < 1 || d > 31)) { setError('Informe um ou mais dias do mês, de 1 a 31 (ex.: 10 ou 10, 25).'); return; }
    if (scope === 'SALESPERSON' && !salespersonId) { setError('Escolha o vendedor.'); return; }
    if (scope === 'CUSTOMER' && !customerId) { setError('Escolha o cliente.'); return; }
    try {
      await api('/payment-due-rules', 'PUT', { days: list, minDays: Number(minDays) || 0, locked, ...(scope === 'SALESPERSON' ? { salespersonId } : {}), ...(scope === 'CUSTOMER' ? { customerId } : {}) });
      onSaved('Regra de vencimento salva.');
    } catch (err) { setError((err as Error).message); }
  }
  async function remove(id: string) {
    setError('');
    try { await api(`/payment-due-rules/${id}`, 'DELETE'); onSaved('Regra de vencimento removida.'); } catch (err) { setError((err as Error).message); }
  }

  const targetName = customer?.name ?? editing?.customer?.name ?? editing?.salesperson?.name ?? 'Todos (padrão da empresa)';
  return (
    <Dialog title="Vencimento do boleto" description={fixedTarget ? targetName : 'Defina o dia de vencimento para todos, para um vendedor ou para um cliente.'} onClose={onClose}>
      <form onSubmit={save}>
        <div className="modal-body">
          {error && <Alert kind="error">{error}</Alert>}
          {!fixedTarget && <>
            <div className="field"><label htmlFor="dr-scope">Vale para</label>
              <select id="dr-scope" value={scope} onChange={(e) => { const s = e.target.value as Scope; setScope(s); load({ scope: s, salespersonId, customerId }); }}>
                <option value="DEFAULT">Todos (padrão da empresa)</option><option value="SALESPERSON">Um vendedor</option><option value="CUSTOMER">Um cliente</option>
              </select>
            </div>
            {scope === 'SALESPERSON' && <div className="field"><label htmlFor="dr-sp">Vendedor *</label><select id="dr-sp" value={salespersonId} onChange={(e) => { setSalespersonId(e.target.value); load({ scope, salespersonId: e.target.value }); }}><option value="">Selecione…</option>{sellers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</select></div>}
            {scope === 'CUSTOMER' && <>
              <div className="field"><label htmlFor="dr-cs">Buscar cliente</label><input id="dr-cs" value={search} placeholder="Nome, CPF ou CNPJ" onChange={(e) => setSearch(e.target.value)} /></div>
              <div className="field"><label htmlFor="dr-c">Cliente *</label><select id="dr-c" value={customerId} onChange={(e) => { setCustomerId(e.target.value); load({ scope, customerId: e.target.value }); }}><option value="">Selecione…</option>{customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></div>
            </>}
          </>}
          <div className="field"><label htmlFor="dr-days">Dia(s) do mês *</label><input id="dr-days" value={days} inputMode="numeric" placeholder="Ex.: 10 ou 10, 25" onChange={(e) => setDays(e.target.value)} /><p className="muted">O pedido usa o próximo desses dias e as parcelas vencem todo mês no mesmo dia. Em mês mais curto, o dia 29, 30 ou 31 vira o último dia.</p></div>
          <div className="field"><label htmlFor="dr-min">Antecedência mínima (dias)</label><input id="dr-min" value={minDays} inputMode="numeric" style={{ maxWidth: 160 }} onChange={(e) => setMinDays(e.target.value)} /><p className="muted">Ex.: com 5, uma venda no dia 8 para vencer dia 10 passa para o mês seguinte.</p></div>
          <div className="field"><label style={{ display: 'flex', gap: 8, alignItems: 'center' }}><input type="checkbox" checked={locked} onChange={(e) => setLocked(e.target.checked)} style={{ width: 'auto' }} />Travar: só o administrador pode mudar o vencimento no pedido</label></div>
        </div>
        <div className="modal-foot">
          {initial && <button type="button" className="btn" style={{ marginRight: 'auto' }} onClick={() => remove(initial.id)}>Remover regra</button>}
          <button type="button" className="btn" onClick={onClose}>Cancelar</button>
          <button className="btn primary">Salvar regra</button>
        </div>
      </form>
    </Dialog>
  );
}

/** Dados da regra de um cliente específico, para abrir o diálogo a partir da tela de clientes. */
export function CustomerDueRule({ customer, onClose, onSaved }: { customer: Option; onClose: () => void; onSaved: (message: string) => void }) {
  const [rules, setRules] = useState<RuleRow[] | null>(null);
  const ui = useUi();
  useEffect(() => { api<RuleRow[]>('/payment-due-rules').then(setRules).catch((e) => { ui.toast.error(e.message); onClose(); }); }, []);
  return rules ? <DueRuleDialog rules={rules} customer={customer} onClose={onClose} onSaved={onSaved} /> : null;
}

/** Quadro das regras em Configurações. */
export function DueRulesSection() {
  const ui = useUi();
  const [rules, setRules] = useState<RuleRow[] | null>(null);
  const [dialog, setDialog] = useState<{ editing: RuleRow | null } | null>(null);
  const [error, setError] = useState('');
  const [ok, setOk] = useState('');
  const load = useCallback(() => { api<RuleRow[]>('/payment-due-rules').then(setRules).catch((e) => setError(e.message)); }, []);
  useEffect(load, [load]);

  async function remove(r: RuleRow) {
    if (!(await ui.confirm({ title: 'Remover regra de vencimento', message: 'Os próximos pedidos passam a seguir a regra seguinte (vendedor ou padrão), se houver.', confirmLabel: 'Remover', danger: true }))) return;
    setError(''); setOk('');
    try { await api(`/payment-due-rules/${r.id}`, 'DELETE'); setOk('Regra de vencimento removida.'); load(); } catch (e) { setError((e as Error).message); }
  }

  return (
    <section className="card" id="vencimentos" style={{ marginTop: 16, maxWidth: 820 }}>
      <div className="row" style={{ justifyContent: 'space-between', gap: 8 }}>
        <h2 style={{ margin: 0 }}>Vencimento do boleto</h2>
        <button type="button" className="btn sm" onClick={() => { setOk(''); setDialog({ editing: null }); }}><Plus aria-hidden />Nova regra</button>
      </div>
      <p className="muted">Na venda em boleto vale a regra do <strong>cliente</strong>; se não houver, a do <strong>vendedor</strong>; se não houver, a <strong>padrão</strong>. Sem regra, a data é digitada no pedido. Não vale para marketplace.</p>
      {error && <Alert kind="error">{error}</Alert>}
      {ok && <Alert kind="ok">{ok}</Alert>}
      {!rules && !error && <Skeleton rows={2} />}
      {rules && rules.length === 0 && <p className="muted" style={{ marginBottom: 0 }}>Nenhuma regra cadastrada.</p>}
      {rules && rules.length > 0 && (
        <div className="table-wrap">
          <table>
            <thead><tr><th>Vale para</th><th>Dia(s) do mês</th><th>Antecedência</th><th>No pedido</th><th /></tr></thead>
            <tbody>{rules.map((r) => (
              <tr key={r.id}>
                <td>{r.customer ? <>Cliente: <strong>{r.customer.name}</strong></> : r.salesperson ? <>Vendedor: <strong>{r.salesperson.name}</strong></> : <strong>Todos (padrão)</strong>}</td>
                <td>{r.days.join(', ')}</td><td>{r.minDays} dia(s)</td>
                <td><span className={`badge ${r.locked ? 'warn' : ''}`}>{r.locked ? 'Travado' : 'Pode alterar'}</span></td>
                <td className="actions"><button type="button" className="btn sm" onClick={() => { setOk(''); setDialog({ editing: r }); }}>Editar</button> <button type="button" className="btn sm" onClick={() => remove(r)}>Remover</button></td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      {dialog && rules && <DueRuleDialog rules={rules} editing={dialog.editing} onClose={() => setDialog(null)} onSaved={(m) => { setDialog(null); setOk(m); load(); }} />}
    </section>
  );
}
