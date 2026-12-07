'use client';

import { Barcode, Copy, ExternalLink, Printer, QrCode, RefreshCw, X } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useUi } from '@/components/ui';
import { api } from '@/lib/api';
import { printBoleto } from '@/lib/boleto-print';

export interface Charge {
  id: string; kind: 'BOLETO' | 'PIX'; status: 'PENDING' | 'ISSUED' | 'PAID' | 'CANCELLED' | 'FAILED'; amount: number; dueDate: string | null;
  ourNumber: string | null; digitableLine: string | null; txid: string | null; pixCopyPaste: string | null; hasPdf: boolean;
  paidAmount: number | null; paidAt: string | null; bankStatus: string | null; error: string | null; createdAt: string;
}
const STATUS: Record<Charge['status'], [string, string]> = { PENDING: ['Emitindo…', ''], ISSUED: ['Em aberto', 'brand'], PAID: ['Pago', 'ok'], CANCELLED: ['Cancelado', ''], FAILED: ['Falhou', 'warn'] };
const brl = (n: number) => n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
const dateBr = (s: string | null) => (s ? new Date(s).toLocaleDateString('pt-BR', { timeZone: 'UTC' }) : '—');

/** Painel "Cobrar" de um título a receber: emite boleto (com QR Pix) ou Pix pelo Sicoob, mostra PDF/QR e acompanha o pagamento. */
export function ChargePanel({ title, canManage, onClose, onChanged }: { title: { id: string; description: string; outstanding: string; counterpartyName: string | null }; canManage: boolean; onClose: () => void; onChanged: () => void }) {
  const ui = useUi();
  const [list, setList] = useState<Charge[] | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const load = useCallback(() => api<Charge[]>(`/finance/titles/${title.id}/charges`).then(setList).catch((e) => setError((e as Error).message)), [title.id]);
  useEffect(() => { void load(); }, [load]);

  async function act(key: string, fn: () => Promise<unknown>) {
    setBusy(key); setError('');
    try { await fn(); await load(); onChanged(); } catch (e) { setError((e as Error).message); } finally { setBusy(''); }
  }
  async function copy(text: string, what: string) {
    try { await navigator.clipboard.writeText(text); setCopied(what); setTimeout(() => setCopied(''), 2000); } catch { setError('Não foi possível copiar: selecione e copie manualmente.'); }
  }
  const live = (list ?? []).filter((c) => c.status === 'ISSUED');
  const hasLive = (k: Charge['kind']) => live.some((c) => c.kind === k);

  return (
    <div className="card" style={{ margin: '12px 0' }} role="region" aria-label="Cobrança do título">
      <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start' }}>
        <div><h2 style={{ margin: 0 }}>Cobrar pelo Sicoob</h2><p className="muted" style={{ margin: '4px 0 0' }}>{title.description}{title.counterpartyName ? ` · ${title.counterpartyName}` : ''} · em aberto {brl(Number(title.outstanding))}</p></div>
        <button className="btn ghost icon" onClick={onClose} aria-label="Fechar"><X /></button>
      </div>
      {error && <div className="alert error" style={{ marginTop: 10 }}>{error}</div>}
      {canManage && (
        <div className="row" style={{ marginTop: 12, flexWrap: 'wrap' }}>
          <button className="btn primary" disabled={!!busy || hasLive('BOLETO')} onClick={() => act('boleto', () => api(`/finance/titles/${title.id}/boleto`, 'POST'))}><Barcode aria-hidden />{busy === 'boleto' ? 'Emitindo boleto…' : 'Emitir boleto'}</button>
          <button className="btn" disabled={!!busy || hasLive('PIX')} onClick={() => act('pix', () => api(`/finance/titles/${title.id}/pix`, 'POST'))}><QrCode aria-hidden />{busy === 'pix' ? 'Gerando Pix…' : 'Gerar Pix'}</button>
          {(hasLive('BOLETO') || hasLive('PIX')) && <span className="muted" style={{ fontSize: '0.84rem' }}>Já existe cobrança em aberto: cancele para emitir outra.</span>}
        </div>
      )}
      {list === null ? <p className="muted">Carregando…</p> : list.length === 0 ? <p className="muted" style={{ marginTop: 12 }}>Nenhuma cobrança emitida para este título.</p> : (
        <div style={{ display: 'grid', gap: 12, marginTop: 14 }}>
          {list.map((c) => (
            <div key={c.id} className="card" style={{ padding: 12, background: 'var(--surface-2, transparent)' }}>
              <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                <strong>{c.kind === 'BOLETO' ? `Boleto ${c.ourNumber ?? ''}` : 'Pix'} · {brl(c.amount)}</strong>
                <span className={`badge ${STATUS[c.status][1]}`}>{STATUS[c.status][0]}{c.bankStatus && c.status === 'ISSUED' ? ` · ${c.bankStatus}` : ''}</span>
              </div>
              <div className="muted" style={{ fontSize: '0.84rem', marginTop: 4 }}>
                {c.kind === 'BOLETO' ? `Vencimento ${dateBr(c.dueDate)}` : `Válido até ${c.dueDate ? new Date(c.dueDate).toLocaleString('pt-BR') : '—'}`}
                {c.status === 'PAID' && ` · pago ${brl(c.paidAmount ?? c.amount)} em ${dateBr(c.paidAt)}`}
              </div>
              {c.error && <div className={`alert ${c.status === 'FAILED' ? 'error' : 'warn'}`} style={{ marginTop: 8 }}>{c.error}</div>}
              {c.status === 'ISSUED' && (
                <div style={{ display: 'grid', gap: 10, marginTop: 10 }}>
                  {c.digitableLine && (
                    <div><label className="muted" style={{ fontSize: '0.78rem' }}>Linha digitável</label>
                      <div className="row"><code style={{ wordBreak: 'break-all', fontSize: '0.86rem' }}>{c.digitableLine}</code><button className="btn sm" onClick={() => copy(c.digitableLine!, `l${c.id}`)}><Copy aria-hidden />{copied === `l${c.id}` ? 'Copiado' : 'Copiar'}</button></div>
                    </div>
                  )}
                  {c.pixCopyPaste && (
                    <div className="row" style={{ alignItems: 'flex-start', flexWrap: 'wrap', gap: 12 }}>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img src={`/api/finance/charges/${c.id}/qr`} alt="QR Code Pix" width={140} height={140} loading="lazy" style={{ background: '#fff', borderRadius: 8, padding: 4 }} />
                      <div style={{ flex: 1, minWidth: 200 }}><label className="muted" style={{ fontSize: '0.78rem' }}>Pix copia e cola</label>
                        <code style={{ display: 'block', wordBreak: 'break-all', fontSize: '0.78rem', maxHeight: 80, overflow: 'auto' }}>{c.pixCopyPaste}</code>
                        <button className="btn sm" style={{ marginTop: 6 }} onClick={() => copy(c.pixCopyPaste!, `p${c.id}`)}><Copy aria-hidden />{copied === `p${c.id}` ? 'Copiado' : 'Copiar código Pix'}</button>
                      </div>
                    </div>
                  )}
                  <div className="row" style={{ flexWrap: 'wrap' }}>
                    {c.hasPdf && <a className="btn sm" href={`/api/finance/charges/${c.id}/pdf`} target="_blank" rel="noopener"><ExternalLink aria-hidden />Abrir PDF do boleto</a>}
                    {c.kind === 'BOLETO' && c.digitableLine && <button className="btn sm" title="Boleto com comprovante de entrega para o cliente assinar" onClick={async () => { try { if (!await printBoleto('/finance', c.id)) setError('Libere os pop-ups para imprimir.'); } catch (e) { setError((e as Error).message); } }}><Printer aria-hidden />Imprimir com comprovante</button>}
                    <button className="btn sm" disabled={!!busy} onClick={() => act(`r${c.id}`, () => api(`/finance/charges/${c.id}/refresh`, 'POST'))}><RefreshCw aria-hidden />{busy === `r${c.id}` ? 'Conferindo…' : 'Conferir pagamento'}</button>
                    {canManage && <button className="btn sm ghost" disabled={!!busy} onClick={async () => {
                      if (await ui.confirm({ title: c.kind === 'BOLETO' ? 'Cancelar (baixar) o boleto no Sicoob?' : 'Cancelar este Pix?', message: c.kind === 'BOLETO' ? 'O boleto deixa de poder ser pago. O título continua em aberto no financeiro.' : 'O código deixa de valer no sistema. O título continua em aberto.', danger: true, confirmLabel: 'Cancelar cobrança', cancelLabel: 'Voltar' })) void act(`c${c.id}`, () => api(`/finance/charges/${c.id}/cancel`, 'POST'));
                    }}>Cancelar cobrança</button>}
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
      <p className="muted" style={{ fontSize: '0.8rem', marginBottom: 0, marginTop: 12 }}>O pagamento é conferido no Sicoob automaticamente (a cada 10 minutos e quando o banco avisa) e dá baixa no título sozinho.</p>
    </div>
  );
}
