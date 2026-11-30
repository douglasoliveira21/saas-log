'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { Alert, useUi } from '@/components/ui';

export interface PaymentTerm { id: string; name: string; days: number[]; active: boolean; sellerAvailable: boolean; customerId: string | null }
export function PaymentTermsSection() {
  const ui = useUi();
  const [items, setItems] = useState<PaymentTerm[]>([]);
  const [editing, setEditing] = useState<string | null>(null);
  const [f, setF] = useState({ name: '', days: '7', active: true, sellerAvailable: true, customerId: '' });
  const [query, setQuery] = useState('');
  const [customers, setCustomers] = useState<{ id: string; name: string; document?: string }[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = () => api<{ items: PaymentTerm[] }>('/payment-terms').then(r => setItems(r.items)).catch(e => setError(e.message));
  useEffect(() => { void load(); }, []);
  useEffect(() => { let active = true; const timer = setTimeout(() => { api<typeof customers>(`/customers?search=${encodeURIComponent(query)}`).then(r => { if (active) setCustomers(r); }).catch(e => { if (active) setError(e.message); }); }, 250); return () => { active = false; clearTimeout(timer); }; }, [query]);
  async function save() {
    const days = f.days.split(/[,;/\s]+/).filter(Boolean).map(Number);
    if (!f.name.trim() || !days.length || days.some((d, i) => !Number.isInteger(d) || d < 0 || d > 1095 || (i > 0 && d <= days[i - 1]))) { setError('Informe o nome e prazos crescentes, como 7 ou 7,14,21.'); return; }
    setBusy(true); setError('');
    try {
      await api(`/payment-terms${editing ? `/${editing}` : ''}`, editing ? 'PUT' : 'POST', { ...f, days, customerId: f.customerId || undefined });
      setEditing(null); setF({ name: '', days: '7', active: true, sellerAvailable: true, customerId: '' }); await load(); ui.toast.ok('Condição de pagamento salva.');
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  }
  return <section className="card" style={{ marginTop: 16 }}>
    <h2>Condições de pagamento dos vendedores</h2>
    <p className="muted">Prazos em dias corridos após a venda. Ex.: “7 dias” = 7; “3 parcelas semanais” = 7,14,21. Ao cadastrar condições, vendedores passam a escolher somente as opções liberadas.</p>
    {error && <Alert kind="error">{error}</Alert>}
    <div className="form-grid">
      <div><label>Nome</label><input value={f.name} maxLength={100} onChange={e => setF({ ...f, name: e.target.value })} placeholder="Boleto em 7 dias" /></div>
      <div><label>Prazos após a venda (dias)</label><input value={f.days} onChange={e => setF({ ...f, days: e.target.value })} placeholder="7,14,21" /></div>
      <div><label>Buscar cliente para condição exclusiva</label><input value={query} onChange={e => setQuery(e.target.value)} placeholder="Nome, CPF ou CNPJ" /></div>
      <div><label>Cliente autorizado</label><select value={f.customerId} onChange={e => setF({ ...f, customerId: e.target.value })}><option value="">Todos os clientes</option>{f.customerId && !customers.some(c => c.id === f.customerId) && <option value={f.customerId}>Cliente da condição selecionada</option>}{customers.map(c => <option key={c.id} value={c.id}>{c.name}{c.document ? ` — ${c.document}` : ''}</option>)}</select></div>
    </div>
    <div className="row" style={{ marginTop: 10 }}><label className="check"><input type="checkbox" checked={f.active} onChange={e => setF({ ...f, active: e.target.checked })} />Ativa</label><label className="check"><input type="checkbox" checked={f.sellerAvailable} onChange={e => setF({ ...f, sellerAvailable: e.target.checked })} />Liberada para vendedores</label><button className="btn primary" disabled={busy} onClick={save}>{editing ? 'Salvar edição' : 'Cadastrar condição'}</button>{editing && <button className="btn" onClick={() => { setEditing(null); setF({ name: '', days: '7', active: true, sellerAvailable: true, customerId: '' }); }}>Cancelar edição</button>}</div>
    <div className="table-wrap" style={{ marginTop: 12 }}><table><thead><tr><th>Condição</th><th>Prazos</th><th>Disponibilidade</th><th /></tr></thead><tbody>{items.map(t => <tr key={t.id}><td>{t.name}{t.customerId && <div className="muted">Exclusiva de um cliente</div>}</td><td>{t.days.join(' / ')} dias</td><td>{!t.active ? 'Inativa' : t.sellerAvailable ? 'Liberada para vendedores' : 'Somente administração'}</td><td><button className="btn sm" onClick={() => { setEditing(t.id); setF({ name: t.name, days: t.days.join(','), active: t.active, sellerAvailable: t.sellerAvailable, customerId: t.customerId ?? '' }); }}>Editar</button></td></tr>)}</tbody></table></div>
  </section>;
}
