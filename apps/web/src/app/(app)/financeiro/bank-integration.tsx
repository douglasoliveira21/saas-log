'use client';

import { PlugZap, Webhook } from 'lucide-react';
import { useEffect, useState, type FormEvent } from 'react';
import { api } from '@/lib/api';

interface BankConfig {
  configured: boolean; provider: string | null; environment: string | null; enabled: boolean;
  cooperative?: string | null; agency?: string | null; accountNumber?: string | null; wallet?: string | null; pixKey?: string | null;
  clientNumber?: string | null; settlementAccountId?: string | null; finePct?: number; interestMonthPct?: number; boletoWithPix?: boolean; useFiscalCertificate?: boolean;
  hasClientId?: boolean; hasCertificate?: boolean; webhookRegisteredAt?: string | null; pixWebhookAt?: string | null; lastTestAt?: string | null; lastTestResult?: string | null;
}
interface Account { id: string; name: string; active: boolean; bankName?: string | null }
const when = (s?: string | null) => (s ? new Date(s).toLocaleString('pt-BR') : null);

/** Configuração do Sicoob (boleto e Pix) desta empresa. Credenciais e certificado ficam criptografados e nunca voltam para a tela. */
export function BankIntegration({ canManage }: { canManage: boolean }) {
  const [cfg, setCfg] = useState<BankConfig | null>(null);
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [error, setError] = useState('');
  const [ok, setOk] = useState('');
  const [busy, setBusy] = useState('');
  const [certName, setCertName] = useState('');
  const [accId, setAccId] = useState('');
  useEffect(() => {
    api<BankConfig>('/finance/bank-integration').then((c) => { setCfg(c); setAccId(c.settlementAccountId ?? ''); }).catch((e) => setError(e.message));
    api<Account[]>('/finance/accounts').then((a) => setAccounts(a.filter((x) => x.active))).catch(() => undefined);
  }, []);
  if (!cfg) return <div className="card"><p className="muted">Carregando configuração bancária…</p></div>;
  if (!canManage) return <div className="card"><h2>Banco para cobrança</h2><p className="muted">Sicoob · {cfg.enabled ? 'Ativo' : 'Inativo'}</p></div>;

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setBusy('save'); setError(''); setOk('');
    const form = e.currentTarget;
    try {
      const f = new FormData(form);
      const s = (k: string) => String(f.get(k) ?? '').trim();
      const file = (form.elements.namedItem('certificate') as HTMLInputElement).files?.[0];
      const body: Record<string, unknown> = {
        provider: 'SICOOB', environment: 'PRODUCTION', enabled: f.get('enabled') === 'on',
        clientId: s('clientId') || undefined, certificatePassword: s('certificatePassword') || undefined,
        cooperative: s('cooperative') || undefined, accountNumber: s('accountNumber') || undefined, clientNumber: s('clientNumber') || undefined,
        pixKey: s('pixKey') || undefined, settlementAccountId: s('settlementAccountId') || undefined,
        finePct: Number(s('finePct').replace('%', '').replace(',', '.') || 0), interestMonthPct: Number(s('interestMonthPct').replace('%', '').replace(',', '.') || 0),
        boletoWithPix: f.get('boletoWithPix') === 'on', useFiscalCertificate: f.get('useFiscalCertificate') === 'on',
      };
      const fine = Number(body.finePct); const interest = Number(body.interestMonthPct);
      if (!Number.isFinite(fine) || fine < 0 || fine > 10) throw new Error('Multa: informe de 0 a 10 (%).');
      if (!Number.isFinite(interest) || interest < 0 || interest > 10) throw new Error('Juros de mora: informe de 0 a 10 (% ao mês).');
      if (file) { const bytes = new Uint8Array(await file.arrayBuffer()); let binary = ''; bytes.forEach((b) => { binary += String.fromCharCode(b); }); body.certificateBase64 = btoa(binary); }
      const next = await api<BankConfig>('/finance/bank-integration', 'PUT', body);
      setCfg(next); setOk('Configuração do Sicoob salva com segurança.'); setCertName('');
      (form.elements.namedItem('clientId') as HTMLInputElement).value = '';
      (form.elements.namedItem('certificatePassword') as HTMLInputElement).value = '';
      (form.elements.namedItem('certificate') as HTMLInputElement).value = '';
    } catch (err) { setError((err as Error).message); } finally { setBusy(''); }
  }
  /** Cria a conta financeira "Sicoob" (cooperativa e conta do formulário) e já deixa selecionada. */
  async function createSicoobAccount() {
    setBusy('account'); setError(''); setOk('');
    try {
      const val = (id: string) => (document.getElementById(id) as HTMLInputElement | null)?.value.trim() ?? '';
      const coop = val('bk-coop'); const cc = val('bk-cc');
      const name = cc ? `Sicoob ${cc}`.slice(0, 80) : 'Sicoob';
      const all = await api<Account[]>('/finance/accounts');
      // já existe com este nome (talvez desativada): reaproveita e reativa em vez de duplicar
      const existing = all.find((x) => x.name.trim().toLowerCase() === name.toLowerCase());
      let id: string;
      if (existing) {
        if (!existing.active) await api(`/finance/accounts/${existing.id}/active`, 'PUT', { active: true });
        id = existing.id;
      } else {
        id = (await api<{ id: string }>('/finance/accounts', 'POST', { name, kind: 'BANK', bankName: 'Sicoob', ...(coop ? { agency: coop.slice(0, 20) } : {}), ...(cc ? { accountNumber: cc.slice(0, 30) } : {}) })).id;
      }
      const list = await api<Account[]>('/finance/accounts'); setAccounts(list.filter((x) => x.active)); setAccId(id);
      setOk('Conta financeira do Sicoob criada e selecionada. Clique em “Salvar configuração”.');
    } catch (err) { setError((err as Error).message); } finally { setBusy(''); }
  }

  async function action(kind: 'test' | 'webhooks') {
    setBusy(kind); setError(''); setOk('');
    try {
      const r = await api<{ boleto: string; pix: string; config: BankConfig }>(`/finance/bank-integration/${kind}`, 'POST');
      setCfg(r.config);
      const label = kind === 'test' ? 'Conexão' : 'Webhook';
      const msg = `${label} — Cobrança: ${r.boleto === 'ok' ? 'OK' : r.boleto} · Pix: ${r.pix === 'ok' ? 'OK' : r.pix}`;
      if (r.boleto === 'ok' && r.pix === 'ok') setOk(msg); else setError(msg);
    } catch (err) { setError((err as Error).message); } finally { setBusy(''); }
  }

  return <form className="card" onSubmit={submit}>
    <h2>Banco para cobrança — Sicoob (boleto e Pix)</h2>
    <p className="muted">Exclusivo desta empresa. O Client ID e o certificado ficam criptografados e nunca são mostrados de novo. O Sicoob não usa “secret”: a segurança é o certificado digital A1 (TLS mútuo), o mesmo cadastrado no aplicativo do portal Sicoob.</p>
    {error && <div className="alert error">{error}</div>}{ok && <div className="alert ok">{ok}</div>}
    <div className="form-grid">
      <div><label htmlFor="bk-cid">Client ID (aplicativo Sicoob)</label><input id="bk-cid" name="clientId" autoComplete="off" placeholder={cfg.hasClientId ? 'Já configurado — preencha só para trocar' : 'ex.: 45755f34-…'} /></div>
      <div><label htmlFor="bk-cn">Número do cliente (beneficiário)</label><input id="bk-cn" name="clientNumber" inputMode="numeric" defaultValue={cfg.clientNumber ?? ''} placeholder="Código do beneficiário no Sisbr" /><small className="muted">Informado pela cooperativa (“numeroCliente”/código do cedente).</small></div>
      <div><label htmlFor="bk-coop">Cooperativa</label><input id="bk-coop" name="cooperative" defaultValue={cfg.cooperative ?? ''} placeholder="4092" /></div>
      <div><label htmlFor="bk-cc">Conta corrente</label><input id="bk-cc" name="accountNumber" defaultValue={cfg.accountNumber ?? ''} placeholder="69.697-8" /></div>
      <div><label htmlFor="bk-pix">Chave Pix da conta</label><input id="bk-pix" name="pixKey" defaultValue={cfg.pixKey ?? ''} placeholder="CNPJ, e-mail, telefone ou chave aleatória" /></div>
      <div><label htmlFor="bk-acc">Conta financeira de recebimento</label>
        <select id="bk-acc" name="settlementAccountId" value={accId} onChange={(e) => setAccId(e.target.value)}><option value="">Selecione…</option>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name}{a.bankName ? ` · ${a.bankName}` : ''}</option>)}</select>
        <small className="muted">Onde o pagamento é lançado na baixa automática. {!accounts.some((a) => /sicoob/i.test(`${a.name} ${a.bankName ?? ''}`)) && 'Ainda não há conta do Sicoob cadastrada.'}</small>
        {!accounts.some((a) => /sicoob/i.test(`${a.name} ${a.bankName ?? ''}`)) && <button type="button" className="btn sm" style={{ marginTop: 6 }} disabled={!!busy} onClick={createSicoobAccount}>{busy === 'account' ? 'Criando…' : '+ Criar conta Sicoob'}</button>}</div>
      <div><label htmlFor="bk-fine">Multa após o vencimento (%)</label><input id="bk-fine" name="finePct" inputMode="decimal" defaultValue={cfg.finePct ?? 0} /><small className="muted">Até 10%, vale para todos os clientes. Atenção: para pessoa física (consumidor) o Código de Defesa do Consumidor limita a multa a 2%; acima disso pode ser contestada.</small></div>
      <div><label htmlFor="bk-int">Juros de mora (% ao mês)</label><input id="bk-int" name="interestMonthPct" inputMode="decimal" defaultValue={cfg.interestMonthPct ?? 0} /><small className="muted">Usual: 1% ao mês. Acima disso, veja o aviso.</small>{(cfg.interestMonthPct ?? 0) > 1 && <small style={{ display: 'block', color: 'var(--warn, #b45309)' }}>Atenção: juros acima de 1% ao mês podem ser considerados abusivos e reduzidos na Justiça (Lei da Usura / Código Civil). Recomenda-se prever a taxa no contrato com o cliente.</small>}</div>
      <div><label htmlFor="bk-cert">Certificado A1 (.pfx/.p12) — opcional</label><input id="bk-cert" name="certificate" type="file" accept=".p12,.pfx" onChange={(e) => setCertName(e.target.files?.[0]?.name ?? '')} />
        <small className="muted">{certName || (cfg.hasCertificate ? 'Certificado próprio já enviado.' : 'Sem arquivo aqui, usa o certificado A1 já cadastrado no Fiscal.')}</small></div>
      <div><label htmlFor="bk-pwd">Senha do certificado</label><input id="bk-pwd" name="certificatePassword" type="password" autoComplete="new-password" /></div>
    </div>
    <div style={{ display: 'grid', gap: 6, marginTop: 12 }}>
      <label className="row" style={{ gap: 8 }}><input type="checkbox" name="useFiscalCertificate" defaultChecked={cfg.useFiscalCertificate ?? true} style={{ width: 'auto' }} /> Usar o certificado digital do Fiscal (quando não enviar um aqui)</label>
      <label className="row" style={{ gap: 8 }}><input type="checkbox" name="boletoWithPix" defaultChecked={cfg.boletoWithPix ?? true} style={{ width: 'auto' }} /> Boleto com QR Code Pix (o cliente escolhe como pagar)</label>
      <label className="row" style={{ gap: 8 }}><input type="checkbox" name="enabled" defaultChecked={cfg.enabled} style={{ width: 'auto' }} /> <strong>Ativar emissão de boleto e Pix</strong></label>
    </div>
    <div className="row" style={{ marginTop: 14, flexWrap: 'wrap' }}>
      <button className="btn primary" disabled={!!busy}>{busy === 'save' ? 'Salvando…' : 'Salvar configuração'}</button>
      <button type="button" className="btn" disabled={!!busy || !cfg.configured} onClick={() => action('test')}><PlugZap aria-hidden />{busy === 'test' ? 'Testando…' : 'Testar conexão'}</button>
      <button type="button" className="btn" disabled={!!busy || !cfg.configured} onClick={() => action('webhooks')}><Webhook aria-hidden />{busy === 'webhooks' ? 'Cadastrando…' : 'Cadastrar aviso de pagamento (webhook)'}</button>
    </div>
    <ul className="muted" style={{ fontSize: '0.84rem', marginBottom: 0 }}>
      {cfg.lastTestAt && <li>Último teste ({when(cfg.lastTestAt)}): {cfg.lastTestResult}</li>}
      <li>Webhook de boleto: {when(cfg.webhookRegisteredAt) ?? 'não cadastrado'} · Webhook Pix: {when(cfg.pixWebhookAt) ?? 'não cadastrado'}. Sem webhook, o sistema confere os pagamentos a cada 10 minutos.</li>
    </ul>
  </form>;
}
