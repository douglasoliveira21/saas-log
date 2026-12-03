'use client';

import { Search, Plus, Pencil, ImageOff, FileText, ImageUp } from 'lucide-react';
import { BulkPhotos } from './bulk-photos';
import Link from 'next/link';
import { useCallback, useEffect, useState, type ChangeEvent, type FormEvent } from 'react';
import { api, ApiError } from '@/lib/api';
import { useUi, PageHeader, Alert, Skeleton, EmptyState, Pager, SortTh, useSort } from '@/components/ui';
import { formatNcm } from '@/lib/format';
import { useSession } from '@/lib/session';
import { catalogHtml, catalogLoadingHtml } from './catalog-print';

interface Product { id: string; sku: string; name: string; title: string | null; _count: { images: number }; images: { id: string }[]; barcode: string | null; brand: string | null; saleUnit: string; costPrice: string | null; wholesalePrice?: string | null; suggestedPrice: string | null; minStock: number; ncm: string | null; active: boolean; fiscalPending: boolean; category: { name: string } | null }
interface Category { id: string; name: string }
interface ImportReport { committed: boolean; created: number; updated: number; initialized: number; errors: { line: number; message: string }[] }

const brl = (v: string | null) => (v == null ? '—' : Number(v).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }));
const TEMPLATE = 'sku;nome;codigo_barras;marca;categoria;unidade;custo;preco_venda;estoque_minimo;ncm;deposito;saldo_inicial\nPARAF-001;Parafuso sextavado M8;7891234567895;Acme;Ferragens;UN;1,50;3,90;50;73181500;CD01;200\n';
const PAGE_SIZE = 50;

export default function ProdutosPage() {
  const { can, me } = useSession();
  const ui = useUi();
  const manage = can('products.manage');
  const [items, setItems] = useState<Product[] | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [cats, setCats] = useState<Category[]>([]);
  const [search, setSearch] = useState('');
  const [fiscal, setFiscal] = useState(false);
  const [error, setError] = useState('');
  const [bulkPhotos, setBulkPhotos] = useState(false);
  const [ok, setOk] = useState('');
  const [panel, setPanel] = useState<'import' | null>(null);
  const [csv, setCsv] = useState('');
  const [skipInvalid, setSkipInvalid] = useState(false);
  const [report, setReport] = useState<ImportReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [catalogBusy, setCatalogBusy] = useState(false);

  const load = useCallback(() => {
    const qs = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String((page - 1) * PAGE_SIZE) });
    if (search) qs.set('search', search);
    if (fiscal) qs.set('fiscal', 'pending');
    api<{ total: number; items: Product[] }>(`/products?${qs}`).then((r) => { setItems(r.items); setTotal(r.total); }).catch((e) => setError(e.message));
  }, [page, search, fiscal]);
  useEffect(() => { const t = setTimeout(load, 250); return () => clearTimeout(t); }, [load]);
  useEffect(() => { api<Category[]>('/categories').then(setCats).catch(() => undefined); }, []);

  const { rows: sortedItems, sort, toggle: toggleSort } = useSort(items, { sku: (p) => p.sku, name: (p) => p.name, cat: (p) => p.category?.name, cost: (p) => (p.costPrice == null ? null : Number(p.costPrice)), price: (p) => (p.suggestedPrice == null ? null : Number(p.suggestedPrice)), min: (p) => p.minStock });
  const sortProps = { sort, toggle: toggleSort };

  async function bulkEdit() {
    const f = await ui.form({ title: `Editar ${picked.length} produto(s)`, message: 'Campos em branco mantêm o valor atual. As alterações são aplicadas a todos os produtos selecionados.', confirmLabel: 'Aplicar alterações', fields: [
      { name: 'categoryId', label: 'Categoria', type: 'select', defaultValue: '', options: [{ value: '', label: 'Manter categoria' }, ...cats.map(c => ({ value: c.id, label: c.name }))] },
      { name: 'suggestedPrice', label: 'Novo preço de varejo (R$)', type: 'text' },
      { name: 'wholesalePrice', label: 'Novo preço de atacado (R$)', type: 'text' },
      { name: 'active', label: 'Situação', type: 'select', defaultValue: '', options: [{ value: '', label: 'Manter situação' }, { value: 'true', label: 'Ativar' }, { value: 'false', label: 'Inativar' }] },
    ] });
    if (!f) return;
    const price = (value: string) => value.trim() ? Number(value.replace(',', '.')) : undefined;
    const suggestedPrice = price(f.suggestedPrice); const wholesalePrice = price(f.wholesalePrice);
    if ([suggestedPrice, wholesalePrice].some(v => v !== undefined && (!Number.isFinite(v) || v < 0))) { setError('Informe preços válidos, maiores ou iguais a zero.'); return; }
    setBulkBusy(true); setError('');
    try { const r = await api<{ updated: number }>('/products/bulk', 'POST', { ids: picked, categoryId: f.categoryId || undefined, active: f.active === '' ? undefined : f.active === 'true', suggestedPrice, wholesalePrice }); setPicked([]); load(); setOk(`${r.updated} produto(s) atualizado(s).`); } catch (e) { setError((e as Error).message); } finally { setBulkBusy(false); }
  }

  async function toggle(p: Product) {
    try { await api(`/products/${p.id}`, 'PATCH', { active: !p.active }); load(); } catch (err) { setError((err as Error).message); }
  }

  async function generateCatalog() {
    const preview = window.open('', '_blank');
    if (!preview) { setError('Permita pop-ups para abrir o catálogo.'); return; }
    preview.opener = null;
    preview.document.write(catalogLoadingHtml());
    preview.document.close();
    const say = (text: string) => { const el = preview.document.getElementById('msg'); if (el) el.textContent = text; };
    setCatalogBusy(true);
    setError('');
    try {
      const limit = 200;
      const products = new Map<string, Product>();
      for (let offset = 0; ; offset += limit) {
        const result = await api<{ total: number; items: Product[] }>(`/products?limit=${limit}&offset=${offset}`);
        for (const product of result.items) if (product.active) products.set(product.id, product);
        say(`Buscando os produtos… ${products.size}${result.total ? ` de ${result.total}` : ''}`);
        if (!result.items.length || offset + result.items.length >= result.total) break;
      }
      if (!products.size) throw new Error('Não há produtos ativos para gerar o catálogo.');
      if (preview.closed) return;
      say(`${products.size} produto(s) encontrados. Carregando as imagens…`);
      preview.document.open();
      preview.document.write(catalogHtml([...products.values()], me.tenant?.name ?? 'DistribuiHub', window.location.origin, me.tenant?.logoVersion));
      preview.document.close();
    } catch (err) {
      preview.close();
      setError((err as Error).message);
    } finally {
      setCatalogBusy(false);
    }
  }

  async function runImport(dryRun: boolean) {
    setBusy(true); setError(''); setOk(''); setReport(null);
    try {
      const r = await api<ImportReport>('/products/import', 'POST', { csv, dryRun, skipInvalid });
      setReport(r);
      if (r.committed) { setOk(`Importação concluída: ${r.created} criados, ${r.updated} atualizados, ${r.initialized} saldos iniciais.`); load(); }
    } catch (err) {
      setError((err as Error).message);
      if (err instanceof ApiError && err.status === 422) {
        // o corpo do 422 traz o relatório; reexecuta como simulação para exibi-lo
        const r = await api<ImportReport>('/products/import', 'POST', { csv, dryRun: true, skipInvalid });
        setReport(r);
      }
    } finally { setBusy(false); }
  }

  function onFile(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (file) file.text().then(setCsv);
  }

  return (
    <>
      <PageHeader title="Produtos e catálogo" description={<>Cadastro mestre por SKU. Dados fiscais nunca são preenchidos automaticamente: produto sem NCM aparece como pendente.</>} actions={<>
          <button type="button" className="btn" disabled={catalogBusy} onClick={generateCatalog}><FileText aria-hidden />{catalogBusy ? 'Preparando catálogo…' : 'Gerar catálogo em PDF'}</button>
          {manage && <div className="row"><button className="btn" onClick={() => setPanel('import')}>Importar planilha</button><button className="btn" onClick={() => setBulkPhotos(true)}><ImageUp aria-hidden />Fotos em lote</button><Link className="btn primary" href="/produtos/novo"><Plus aria-hidden />Produto</Link></div>}
        </>} />
      {error && <Alert kind="error">{error}</Alert>}
      {ok && <Alert kind="ok">{ok}</Alert>}
      {bulkPhotos && <BulkPhotos onClose={() => { setBulkPhotos(false); load(); }} onDone={load} />}

      {panel === 'import' && (
        <section className="card" style={{ marginBottom: 16 }}>
          <h2>Importar planilha (CSV)</h2>
          <p className="muted">No Excel: Salvar como → CSV UTF-8. Colunas aceitas: sku, nome, codigo_barras, marca, fabricante, categoria, unidade, custo, preco_venda, preco_minimo, estoque_minimo, ncm, cest, deposito, saldo_inicial. SKU existente é atualizado. Saldo inicial exige permissão de ajuste e só vale para produto sem saldo no depósito (fica registrado no razão).</p>
          <div className="row"><input type="file" accept=".csv,text/csv,text/plain" onChange={onFile} aria-label="Arquivo CSV" style={{ width: 'auto' }} />
            <button type="button" className="btn sm" onClick={() => setCsv(TEMPLATE)}>Usar modelo</button></div>
          <div className="field" style={{ marginTop: 10 }}><label htmlFor="csv">Conteúdo</label><textarea id="csv" value={csv} onChange={(e) => setCsv(e.target.value)} rows={7} style={{ width: '100%', fontFamily: 'monospace' }} /></div>
          <label className="row" style={{ fontWeight: 400 }}><input type="checkbox" checked={skipInvalid} onChange={(e) => setSkipInvalid(e.target.checked)} style={{ width: 'auto' }} /> Importar só as linhas válidas</label>
          <div className="row" style={{ marginTop: 10 }}>
            <button className="btn" disabled={busy || !csv} onClick={() => runImport(true)}>Simular</button>
            <button className="btn primary" disabled={busy || !csv} onClick={() => runImport(false)}>Importar</button>
            <button className="btn" onClick={() => { setPanel(null); setReport(null); }}>Fechar</button>
          </div>
          {report && (
            <div style={{ marginTop: 12 }}>
              <p><strong>{report.committed ? 'Concluído' : 'Simulação'}:</strong> {report.created} novos · {report.updated} atualizações · {report.initialized} saldos iniciais · {report.errors.length} problemas</p>
              {report.errors.length > 0 && <ul>{report.errors.slice(0, 50).map((e, i) => <li key={i}>Linha {e.line}: {e.message}</li>)}</ul>}
            </div>
          )}
        </section>
      )}

      {manage && picked.length > 0 && <div className="card row" style={{ marginBottom: 12 }}><strong>{picked.length} produto(s) selecionado(s)</strong><button className="btn primary" disabled={bulkBusy} onClick={bulkEdit}>Editar selecionados</button><button className="btn" disabled={bulkBusy} onClick={() => setPicked([])}>Limpar seleção</button></div>}
      <section className="card">
        <div className="toolbar">
          <div className="search"><Search aria-hidden /><input aria-label="Buscar produtos" placeholder="Buscar por SKU, nome ou código de barras" value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} /></div>
          <label className="check"><input type="checkbox" checked={fiscal} onChange={(e) => { setFiscal(e.target.checked); setPage(1); }} /> Só com pendência fiscal</label>
          <span className="muted" style={{ marginLeft: 'auto' }}>{total} produto(s)</span>
        </div>
        <div className="table-wrap">
          <table>
            <thead><tr>{manage && <th><input type="checkbox" aria-label="Selecionar produtos desta página" checked={!!items?.length && items.every(p => picked.includes(p.id))} onChange={e => setPicked(e.target.checked ? [...new Set([...picked, ...(items ?? []).map(p => p.id)])].slice(0, 200) : picked.filter(id => !items?.some(p => p.id === id)))} /></th>}<th style={{ width: 56 }}><span className="sr-only">Foto</span></th><SortTh label="SKU" k="sku" {...sortProps} /><SortTh label="Produto" k="name" {...sortProps} /><SortTh label="Categoria" k="cat" {...sortProps} /><SortTh label="Custo" k="cost" className="num" {...sortProps} /><SortTh label="Preço sugerido" k="price" className="num" {...sortProps} /><SortTh label="Mín." k="min" className="num" {...sortProps} /><th>Fotos</th><th>Fiscal</th><th><span className="sr-only">Ações</span></th></tr></thead>
            <tbody>
              {!items && !error && <tr><td colSpan={10}><Skeleton rows={3} /></td></tr>}
              {items?.length === 0 && <tr><td colSpan={10}><EmptyState title={search || fiscal ? 'Nenhum produto com esses filtros' : 'Nenhum produto cadastrado'}>{search || fiscal ? 'Ajuste a busca ou limpe os filtros.' : manage ? 'Cadastre manualmente ou importe uma planilha.' : 'Peça a um gestor para cadastrar os produtos.'}</EmptyState></td></tr>}
              {sortedItems?.map((p) => (
                <tr key={p.id} style={p.active ? undefined : { opacity: 0.55 }}>
                  {manage && <td><input type="checkbox" aria-label={`Selecionar ${p.name}`} checked={picked.includes(p.id)} disabled={bulkBusy || (!picked.includes(p.id) && picked.length >= 200)} onChange={e => setPicked(e.target.checked ? [...picked, p.id] : picked.filter(id => id !== p.id))} /></td>}
                  <td>{p.images[0] ? <Link href={`/produtos/${p.id}`} aria-label={`Abrir ${p.name}`}>{/* eslint-disable-next-line @next/next/no-img-element */}<img className="thumb" src={`/api/products/${p.id}/images/${p.images[0].id}/file?w=96`} alt="" loading="lazy" decoding="async" /></Link> : <span className="thumb empty" title="Sem foto"><ImageOff size={16} aria-hidden /></span>}</td><td className="mono">{p.sku}</td><td><Link href={`/produtos/${p.id}`} style={{ fontWeight: 600 }}>{p.title || p.name}</Link>{p.brand && <span className="muted"> · {p.brand}</span>}</td><td>{p.category?.name ?? '—'}</td>
                  <td className="num">{brl(p.costPrice)}</td><td className="num">{brl(p.suggestedPrice)}{p.wholesalePrice != null && <div className="muted" style={{ fontSize: '0.74rem' }}>atacado {brl(p.wholesalePrice)}</div>}</td><td className="num">{p.minStock}</td><td>{p._count.images > 0 ? <span className="badge">{p._count.images}</span> : <span className="badge warn">0</span>}</td>
                  <td>{p.fiscalPending ? <span className="badge warn">NCM pendente</span> : <span className="badge ok">NCM {formatNcm(p.ncm)}</span>}</td>
                  <td className="actions"><span className="row" style={{ gap: 6, flexWrap: 'nowrap' }}><Link className="btn sm" href={`/produtos/${p.id}`}><Pencil aria-hidden />{manage ? 'Editar' : 'Abrir'}</Link>{manage && <button className="btn sm" onClick={() => toggle(p)}>{p.active ? 'Inativar' : 'Reativar'}</button>}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <Pager page={page} pageSize={PAGE_SIZE} total={total} onPage={setPage} />
      </section>
    </>
  );
}
