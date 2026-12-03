'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Alert, Skeleton, useUi } from '@/components/ui';
import { api } from '@/lib/api';

interface Row { productId: string; sku: string; name: string; onHand: number; reserved: number; blocked: number }
interface Warehouse { id: string; code: string; name: string }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const norm = (v: string) => v.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
const draftKey = (warehouseId: string) => `dh-inventario:${warehouseId}`;

/** Grava um saldo sem o aviso por requisição (seriam centenas) e espera se o limite de requisições for atingido. */
async function setOnHand(body: object) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch('/api/stock/set-on-hand', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json', 'x-dh-csrf': '1' }, body: JSON.stringify(body) });
    if (res.ok) return;
    if (res.status === 429 && attempt < 5) { await sleep(15_000); continue; }
    if (res.status === 401 && attempt === 0) { await api('/auth/me'); continue; }
    const data = (await res.json().catch(() => null)) as { message?: string | string[] } | null;
    throw new Error(Array.isArray(data?.message) ? data.message.join(' ') : data?.message ?? `Erro ${res.status}`);
  }
}

/** Inventário: digita a quantidade contada de cada produto e grava tudo de uma vez, como ajustes no histórico. */
export function InventoryTab({ warehouses, onSaved }: { warehouses: Warehouse[]; onSaved: () => void }) {
  const ui = useUi();
  const [warehouseId, setWarehouseId] = useState('');
  const [rows, setRows] = useState<Row[] | null>(null);
  const [counts, setCounts] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [search, setSearch] = useState('');
  const [onlyTyped, setOnlyTyped] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [message, setMessage] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const wh = warehouseId || warehouses[0]?.id || '';

  const load = useCallback(async (id: string) => {
    const all: Row[] = [];
    for (;;) {
      const r = await api<{ items: Row[]; total: number }>(`/stock/overview?warehouseId=${id}&limit=200&offset=${all.length}`);
      all.push(...r.items);
      if (!r.items.length || all.length >= r.total) return all;
    }
  }, []);

  useEffect(() => {
    if (!wh) return;
    let active = true;
    setRows(null); setErrors({}); setMessage(null);
    // a contagem digitada fica guardada neste aparelho até ser salva
    try { setCounts(JSON.parse(localStorage.getItem(draftKey(wh)) ?? '{}') as Record<string, string>); } catch { setCounts({}); }
    load(wh).then((r) => { if (active) setRows(r); }).catch((e) => { if (active) setMessage({ kind: 'error', text: (e as Error).message }); });
    return () => { active = false; };
  }, [wh, load]);

  const keep = (next: Record<string, string>) => {
    setCounts(next);
    try { localStorage.setItem(draftKey(wh), JSON.stringify(next)); } catch { /* sem armazenamento: segue só na tela */ }
  };

  const changed = (rows ?? []).filter((r) => counts[r.productId] !== undefined && counts[r.productId] !== '' && Number(counts[r.productId]) !== r.onHand);
  const typed = (rows ?? []).filter((r) => (counts[r.productId] ?? '') !== '').length;
  const term = norm(search.trim());
  const visible = (rows ?? []).filter((r) => (!term || norm(`${r.sku} ${r.name}`).includes(term)) && (!onlyTyped || (counts[r.productId] ?? '') !== ''));

  async function save() {
    const ok = await ui.confirm({ title: 'Salvar contagem', message: `${changed.length} produto(s) terão o saldo ajustado para a quantidade digitada. Cada ajuste fica registrado no histórico.`, confirmLabel: 'Salvar contagem' });
    if (!ok) return;
    setMessage(null); setErrors({});
    const run = crypto.randomUUID();
    const queue = [...changed];
    const left = { ...counts };
    const failed: Record<string, string> = {};
    let saved = 0;
    for (let i = 0; i < queue.length && alive.current; i++) {
      const row = queue[i];
      setProgress({ done: i, total: queue.length });
      const newOnHand = Number(left[row.productId]);
      try {
        await setOnHand({ productId: row.productId, warehouseId: wh, newOnHand, reason: 'Inventário (contagem física)', idempotencyKey: `inv:${run}:${row.productId}` });
        delete left[row.productId]; saved++;
      } catch (e) { failed[row.productId] = (e as Error).message; }
    }
    keep(left); setErrors(failed); setProgress(null);
    const errorCount = Object.keys(failed).length;
    setMessage({ kind: errorCount ? 'error' : 'ok', text: `${saved} saldo(s) ajustado(s)${errorCount ? `; ${errorCount} não foram salvos (veja o motivo em cada linha)` : ''}.` });
    try { setRows(await load(wh)); } catch { /* a lista é recarregada na próxima abertura */ }
    onSaved();
  }

  const busy = progress !== null;

  return (
    <section className="card" style={{ marginBottom: 16 }}>
      <h2>Inventário</h2>
      <p className="muted">Digite a quantidade contada ao lado de cada produto e salve tudo de uma vez. Campo vazio não altera o saldo; Enter passa para o próximo.</p>
      {message && <Alert kind={message.kind}>{message.text}</Alert>}
      <div className="row" style={{ marginBottom: 12, gap: 8, flexWrap: 'wrap' }}>
        <select aria-label="Depósito" value={wh} disabled={busy} onChange={(e) => setWarehouseId(e.target.value)} style={{ maxWidth: 240 }}>
          {warehouses.map((w) => <option key={w.id} value={w.id}>{w.code} — {w.name}</option>)}
        </select>
        <input aria-label="Buscar no inventário" placeholder="Buscar por SKU ou nome" value={search} onChange={(e) => setSearch(e.target.value)} style={{ maxWidth: 300 }} />
        <label className="row" style={{ gap: 6 }}><input type="checkbox" checked={onlyTyped} onChange={(e) => setOnlyTyped(e.target.checked)} style={{ width: 'auto' }} /> Só os digitados</label>
      </div>
      <div className="table-wrap" style={{ maxHeight: '60vh', overflow: 'auto' }}>
        <table style={{ tableLayout: 'fixed', width: '100%', minWidth: 0 }}>
          <thead><tr><th style={{ paddingInline: 8 }}>Produto</th><th style={{ width: 70, paddingInline: 4 }}>Sistema</th><th style={{ width: 100, paddingInline: 4 }}>Contado</th></tr></thead>
          <tbody>
            {!rows && <tr><td colSpan={3}><Skeleton rows={3} /></td></tr>}
            {rows && visible.length === 0 && <tr><td colSpan={3} className="empty">Nenhum produto para exibir.</td></tr>}
            {visible.map((r) => {
              const value = counts[r.productId] ?? '';
              const diff = value === '' ? null : Number(value) - r.onHand;
              return (
                <tr key={r.productId}>
                  <td style={{ paddingInline: 8, overflowWrap: 'anywhere' }}><strong>{r.name}</strong><br /><span className="muted">{r.sku}{r.reserved + r.blocked > 0 ? ` · ${r.reserved + r.blocked} reservado/bloqueado` : ''}</span>{errors[r.productId] && <><br /><span className="badge warn">{errors[r.productId]}</span></>}</td>
                  <td style={{ paddingInline: 4 }}>{r.onHand}</td>
                  <td style={{ paddingInline: 4 }}><input className="inv-count" aria-label={`Contado de ${r.name}`} inputMode="numeric" value={value} disabled={busy} style={{ width: '100%' }}
                    onChange={(e) => keep({ ...counts, [r.productId]: e.target.value.replace(/\D/g, '').slice(0, 7) })}
                    onKeyDown={(e) => {
                      if (e.key !== 'Enter') return;
                      e.preventDefault();
                      const inputs = [...document.querySelectorAll<HTMLInputElement>('input.inv-count')];
                      inputs[inputs.indexOf(e.currentTarget) + 1]?.focus();
                    }} />{diff !== null && diff !== 0 && <span className="muted">{diff > 0 ? `+${diff}` : diff}</span>}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="row" style={{ justifyContent: 'space-between', gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
        <span className="muted" role="status">{progress ? `Salvando ${progress.done + 1} de ${progress.total}…` : `${typed} digitado(s), ${changed.length} com diferença.`}</span>
        <div className="row" style={{ gap: 8 }}>
          <button type="button" className="btn" disabled={busy || !typed} onClick={async () => { if (await ui.confirm({ title: 'Limpar contagem', message: 'Apagar as quantidades digitadas e ainda não salvas?', confirmLabel: 'Limpar' })) { keep({}); setErrors({}); } }}>Limpar</button>
          <button type="button" className="btn primary" disabled={busy || !changed.length || !rows} onClick={save}>Salvar contagem ({changed.length})</button>
        </div>
      </div>
    </section>
  );
}
