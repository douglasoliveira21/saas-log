'use client';

import { Search } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { brl, dateBr } from '@/lib/format';
import { Dialog, EmptyState, Pager, Skeleton } from '@/components/ui';

type Kind = 'sales' | 'fiscal-notes';
interface Row { id: string; externalId: string; occurredAt: string | null; description: string | null; amount: string | null; customer: unknown; status: unknown; number: unknown; series: unknown; accessKey: unknown; itemCount: number }
interface Detail { id: string; externalId: string; occurredAt: string | null; description: string | null; amount: string | null; source: Record<string, unknown> }
const PAGE_SIZE = 50;
const object = (v: unknown): Record<string, unknown> => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
const text = (v: unknown) => typeof v === 'string' || typeof v === 'number' ? String(v) : object(v).NOME ? String(object(v).NOME) : '—';
const sourceItems = (d: Detail | null) => d && Array.isArray(d.source.ITENS) ? d.source.ITENS.map(object) : [];

export function LegacyHistory({ kind }: { kind: Kind }) {
  const sales = kind === 'sales';
  const [rows, setRows] = useState<Row[] | null>(null);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState('');
  const base = `/legacy/${kind}`;
  const load = useCallback(() => {
    const q = new URLSearchParams({ page: String(page), pageSize: String(PAGE_SIZE) });
    if (search.trim()) q.set('search', search.trim());
    api<{ items: Row[]; total: number }>(`${base}?${q}`).then((r) => { setRows(r.items); setTotal(r.total); setError(''); }).catch((e) => setError(e.message));
  }, [base, page, search]);
  useEffect(() => { const timer = setTimeout(load, 250); return () => clearTimeout(timer); }, [load]);
  const open = (id: string) => api<Detail>(`${base}/${id}`).then(setDetail).catch((e) => setError(e.message));
  const items = sourceItems(detail);

  return (
    <section className="card" style={{ marginTop: 16 }}>
      <h2>{sales ? 'Vendas antigas importadas' : 'Notas fiscais antigas importadas'}</h2>
      <p className="muted">Dados somente para consulta, vindos do sistema anterior. Não alteram estoque, financeiro ou situação fiscal atual.</p>
      {error && <div className="alert error">{error}</div>}
      <div className="toolbar"><div className="search"><Search aria-hidden /><input aria-label={sales ? 'Buscar venda antiga' : 'Buscar nota antiga'} placeholder="Buscar pelo número original" value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} /></div><span className="muted" style={{ marginLeft: 'auto' }}>{total} registro(s)</span></div>
      {!rows && !error && <Skeleton rows={4} />}
      {rows?.length === 0 && <EmptyState title={sales ? 'Nenhuma venda antiga encontrada' : 'Nenhuma nota antiga encontrada'}>Os registros importados aparecerão aqui.</EmptyState>}
      {!!rows?.length && <div className="table-wrap"><table>
        <thead><tr>{sales ? <><th>Código</th><th>Data</th><th>Cliente</th><th>Situação</th><th>Itens</th><th className="num">Total</th></> : <><th>Número/Série</th><th>Emissão</th><th>Situação</th><th>Chave de acesso</th><th>Itens</th></>}<th /></tr></thead>
        <tbody>{rows.map((r) => <tr key={r.id}>{sales ? <><td>#{r.externalId}</td><td>{dateBr(r.occurredAt)}</td><td>{text(r.customer)}</td><td>{text(r.status)}</td><td>{r.itemCount}</td><td className="num">{brl(r.amount)}</td></> : <><td>{text(r.number)}/{text(r.series)}</td><td>{dateBr(r.occurredAt)}</td><td>{text(r.status)}</td><td className="mono">{text(r.accessKey)}</td><td>{r.itemCount}</td></>}<td><button className="btn sm" onClick={() => open(r.id)}>Abrir</button></td></tr>)}</tbody>
      </table></div>}
      {rows && <Pager page={page} pageSize={PAGE_SIZE} total={total} onPage={setPage} />}
      {detail && <Dialog title={sales ? `Venda antiga #${detail.externalId}` : `Nota fiscal antiga #${detail.externalId}`} onClose={() => setDetail(null)} xl>
        <div className="modal-body">
          <div className="meta"><span><b>Data:</b> {dateBr(detail.occurredAt)}</span><span><b>Situação:</b> {text(detail.source.SITUACAO)}</span>{sales && <span><b>Cliente:</b> {text(object(detail.source.CLIENTE).NOME)}</span>}</div>
          {!sales && (() => { const nfe = object(detail.source.NFE); return <><p className="muted">Número {text(detail.source.NUMERO)} · série {text(detail.source.SERIE)} · chave <span className="mono">{text(nfe.CHAVE_ACESSO)}</span></p><a className="btn" href={`/api${base}/${detail.id}/xml`}>Baixar XML original</a></>; })()}
          <h3 style={{ marginTop: 16 }}>Itens ({items.length})</h3>
          <div className="table-wrap"><table><thead><tr><th>Produto</th><th>Quantidade</th><th className="num">Total</th></tr></thead><tbody>{items.length === 0 ? <tr><td colSpan={3}>Sem itens detalhados.</td></tr> : items.map((item, i) => <tr key={i}><td>{text(object(item.PRODUTO).NOME ?? item.DESCRICAO ?? item.NOME)}</td><td>{text(item.QUANTIDADE ?? item.QTD)}</td><td className="num">{brl(String(item.TOTAL ?? item.VALOR_TOTAL ?? item.VALOR ?? 0))}</td></tr>)}</tbody></table></div>
        </div>
      </Dialog>}
    </section>
  );
}
