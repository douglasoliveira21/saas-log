'use client';

import { Barcode, Copy, ExternalLink, Printer, QrCode, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useUi } from '@/components/ui';
import { api } from '@/lib/api';
import { printBoleto } from '@/lib/boleto-print';

interface Charge { id: string; titleId: string; kind: 'BOLETO' | 'PIX'; status: string; digitableLine: string | null; pixCopyPaste: string | null; hasPdf: boolean; ourNumber: string | null; error: string | null }
export interface OrderCharges { enabled: boolean; boleto: boolean; pix: boolean; charges: Charge[] }

/** Carrega as cobranças Sicoob de um pedido (uma chamada para todas as parcelas). */
export function useOrderCharges(orderId: string, active: boolean) {
  const [data, setData] = useState<OrderCharges | null>(null);
  const load = useCallback(() => { if (active) void api<OrderCharges>(`/sales/orders/${orderId}/charges`).then(setData).catch(() => setData(null)); }, [orderId, active]);
  useEffect(() => { load(); }, [load]);
  return { data, reload: load };
}

/** Botão "Emitir boletos de todas as parcelas" (acima da tabela de parcelas). */
export function SicoobAllBoletos({ orderId, data, canIssue, onDone }: { orderId: string; data: OrderCharges | null; canIssue: boolean; onDone: () => void }) {
  const ui = useUi();
  const [busy, setBusy] = useState(false);
  if (!data?.boleto || !canIssue) return null;
  return (
    <button className="btn sm primary" disabled={busy} onClick={async () => {
      setBusy(true);
      try {
        const r = await api<{ issued: number; failed: { message?: string }[]; total: number }>(`/sales/orders/${orderId}/sicoob/boletos`, 'POST');
        if (r.failed.length) ui.toast.error(`${r.issued} boleto(s) emitido(s); ${r.failed.length} com erro: ${r.failed[0].message ?? ''}`);
        else ui.toast.ok(r.issued ? `${r.issued} boleto(s) emitido(s) no Sicoob.` : 'Todas as parcelas já têm boleto.');
      } catch (e) { ui.toast.error((e as Error).message); } finally { setBusy(false); onDone(); }
    }}><Barcode aria-hidden />{busy ? 'Emitindo boletos…' : 'Emitir boletos de todas as parcelas (Sicoob)'}</button>
  );
}

/** Célula da parcela: emitir boleto/Pix no Sicoob ou usar o que já foi emitido (PDF, linha digitável, Pix copia e cola). */
export function SicoobInstallment({ orderId, titleId, data, canIssue, onChanged }: { orderId: string; titleId: string; data: OrderCharges | null; canIssue: boolean; onChanged: () => void }) {
  const ui = useUi();
  const [busy, setBusy] = useState('');
  const [showQr, setShowQr] = useState('');
  if (!data?.enabled) return null;
  const mine = data.charges.filter((c) => c.titleId === titleId);
  const paid = mine.find((c) => c.status === 'PAID');
  const live = mine.filter((c) => c.status === 'ISSUED');
  const base = `/sales/orders/${orderId}`;
  const copy = async (text: string, what: string) => { try { await navigator.clipboard.writeText(text); ui.toast.ok(`${what} copiado.`); } catch { ui.toast.error('Não foi possível copiar.'); } };
  const issue = async (kind: 'boleto' | 'pix') => {
    setBusy(kind);
    try { await api(`${base}/installments/${titleId}/sicoob/${kind}`, 'POST'); ui.toast.ok(kind === 'boleto' ? 'Boleto emitido no Sicoob.' : 'Pix gerado no Sicoob.'); }
    catch (e) { ui.toast.error((e as Error).message); } finally { setBusy(''); onChanged(); }
  };
  if (paid) return <span className="badge ok" title="Pagamento confirmado pelo Sicoob">Pago no Sicoob</span>;
  return (
    <span style={{ display: 'grid', gap: 6 }}>
      {live.map((c) => (
        <span key={c.id} className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <span className="badge brand">{c.kind === 'BOLETO' ? `Boleto ${c.ourNumber ?? ''}` : 'Pix'}</span>
          {c.kind === 'BOLETO' && c.hasPdf && <a className="btn sm" href={`/api${base}/charges/${c.id}/pdf`} target="_blank" rel="noopener"><ExternalLink aria-hidden />PDF</a>}
          {c.kind === 'BOLETO' && c.digitableLine && <button className="btn sm" title="Boleto com comprovante de entrega para o cliente assinar" onClick={async () => { try { if (!await printBoleto(base, c.id)) ui.toast.error('Libere os pop-ups para imprimir.'); } catch (e) { ui.toast.error((e as Error).message); } }}><Printer aria-hidden />Imprimir</button>}
          {c.digitableLine && <button className="btn sm" onClick={() => copy(c.digitableLine!, 'Linha digitável')}><Copy aria-hidden />Linha</button>}
          {c.pixCopyPaste && <button className="btn sm" onClick={() => copy(c.pixCopyPaste!, 'Pix copia e cola')}><Copy aria-hidden />Pix</button>}
          {c.pixCopyPaste && <button className="btn sm ghost" onClick={() => setShowQr(showQr === c.id ? '' : c.id)}><QrCode aria-hidden />QR</button>}
          <button className="btn sm ghost" disabled={!!busy} title="Conferir pagamento no Sicoob" aria-label="Conferir pagamento no Sicoob" onClick={async () => { setBusy(`r${c.id}`); try { const r = await api<{ status: string }>(`${base}/charges/${c.id}/refresh`, 'POST'); ui.toast.ok(r.status === 'PAID' ? 'Pagamento confirmado!' : 'Ainda não pago.'); } catch (e) { ui.toast.error((e as Error).message); } finally { setBusy(''); onChanged(); } }}><RefreshCw aria-hidden /></button>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {showQr === c.id && <img src={`/api${base}/charges/${c.id}/qr`} alt="QR Code Pix" width={150} height={150} style={{ background: '#fff', borderRadius: 8, padding: 4, display: 'block' }} />}
        </span>
      ))}
      {canIssue && (
        <span className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          {data.boleto && !live.some((c) => c.kind === 'BOLETO') && <button className="btn sm" disabled={!!busy} onClick={() => issue('boleto')}><Barcode aria-hidden />{busy === 'boleto' ? 'Emitindo…' : 'Boleto Sicoob'}</button>}
          {data.pix && !live.some((c) => c.kind === 'PIX') && <button className="btn sm" disabled={!!busy} onClick={() => issue('pix')}><QrCode aria-hidden />{busy === 'pix' ? 'Gerando…' : 'Pix'}</button>}
        </span>
      )}
      {mine.find((c) => c.status === 'FAILED' && !live.length)?.error && <small className="muted" style={{ color: 'var(--danger, #b91c1c)' }}>Última tentativa: {mine.find((c) => c.status === 'FAILED')!.error}</small>}
    </span>
  );
}
