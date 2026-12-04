'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { api } from '@/lib/api';
import { PageHeader, Alert, Skeleton } from '@/components/ui';
import { PaymentTermsSection } from '@/components/payment-terms';
import { DueRulesSection } from '@/components/due-rules';
import { useSession } from '@/lib/session';

interface Settings { 'commission.event': string; 'sales.maxDiscountPct': number; 'purchases.approvalLimit': number; 'sales.cutoffTime': string; 'sales.cutoffBusinessDaysOnly': boolean; 'customers.inactiveAfterDays': number; 'fiscal.nfceMaxValue': number; 'warehouse.requireCheck': boolean; 'lots.marketplaceMinShelfLifeDays': number; 'sales.allowNegativeStock': boolean }

export default function ConfiguracoesPage() {
  const { can } = useSession();
  const [s, setS] = useState<Settings | null>(null);
  const [error, setError] = useState('');
  const [ok, setOk] = useState('');

  useEffect(() => { api<Settings>('/settings').then(setS).catch((e) => setError(e.message)); }, []);

  async function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault(); setError(''); setOk('');
    const f = new FormData(e.currentTarget);
    try {
      setS(await api<Settings>('/settings', 'PUT', {
        ...(can('company.manage') ? { 'sales.allowNegativeStock': f.get('negstock') === 'on' } : {}),
        'commission.event': f.get('event'),
        'sales.maxDiscountPct': Number(String(f.get('disc')).replace(',', '.')),
        'purchases.approvalLimit': Number(String(f.get('limit')).replace(',', '.')),
        'sales.cutoffTime': String(f.get('cutoff') ?? ''),
        'sales.cutoffBusinessDaysOnly': f.get('weekdays') === 'on',
        'customers.inactiveAfterDays': Number(f.get('inactive')),
        'warehouse.requireCheck': f.get('reqcheck') === 'on',
        'lots.marketplaceMinShelfLifeDays': Number(f.get('mkshelf') || 0),
        'fiscal.nfceMaxValue': Number(String(f.get('nfcemax') ?? '0').replace(/\./g, '').replace(',', '.')),
      }));
      setOk('Políticas salvas (alteração registrada na auditoria).');
    } catch (err) { setError((err as Error).message); }
  }

  return (
    <div className="commercial-policies">
      <PageHeader title="Políticas comerciais" description={<>Valem para novos pedidos e ordens; documentos já confirmados não são recalculados.</>} />
      {error && <Alert kind="error">{error}</Alert>}
      {ok && <Alert kind="ok">{ok}</Alert>}
      {!s && !error && <Skeleton rows={3} />}
      <div className="policy-sections">
      {s && (
        <form className="card policy-section" onSubmit={save}>
          <div className="policy-grid">
          <fieldset className="policy-group policy-group-wide"><legend>Comissões e aprovações</legend>
          <div className="policy-fields policy-fields-commercial">
          <div className="field">
            <label htmlFor="event">Quando a comissão é reconhecida (aprovada)</label>
            <select id="event" name="event" defaultValue={s['commission.event']}>
              <option value="CONFIRMED">Pedido aprovado/confirmado</option><option value="SHIPPED">Pedido enviado</option><option value="DELIVERED">Pedido entregue</option>
            </select>
            <p className="muted">“Venda faturada” e “recebimento confirmado” ficarão disponíveis com os módulos Fiscal e Financeiro.</p>
          </div>
          <div className="field"><label htmlFor="disc">Desconto máximo sem aprovação (%)</label><input id="disc" name="disc" inputMode="decimal" defaultValue={s['sales.maxDiscountPct']} /></div>
          <div className="field"><label htmlFor="limit">Compras: aprovação automática até (R$)</label><input id="limit" name="limit" inputMode="decimal" defaultValue={s['purchases.approvalLimit']} /></div>
          </div></fieldset>
          <fieldset className="policy-group"><legend>Horário de corte das vendas</legend>
          <p className="muted" style={{ marginTop: 0 }}>Vale para vendas <strong>fora de marketplace</strong>. Pedido confirmado antes do horário sai no mesmo dia; a partir dele, no próximo dia de saída. Deixe vazio para não usar corte. Fuso de Brasília; feriados não são considerados.</p>
          <div className="field"><label htmlFor="cutoff">Horário de corte</label><input id="cutoff" name="cutoff" type="time" defaultValue={s['sales.cutoffTime']} className="policy-control-compact" /></div>
          <div className="field"><label className="policy-check"><input type="checkbox" name="weekdays" defaultChecked={s['sales.cutoffBusinessDaysOnly']} />Considerar só dias úteis (seg–sex); fim de semana sai na segunda</label></div>
          </fieldset>
          <fieldset className="policy-group"><legend>Armazém</legend>
          <div className="field"><label className="policy-check"><input type="checkbox" name="reqcheck" defaultChecked={s['warehouse.requireCheck']} />Exigir conferência por código de barras (sem divergência) antes de marcar o pedido como embalado</label></div>
          <div className="field"><label htmlFor="mkshelf">Validade mínima dos lotes em pedidos de marketplace (dias)</label><input id="mkshelf" name="mkshelf" inputMode="numeric" defaultValue={s['lots.marketplaceMinShelfLifeDays']} className="policy-control-compact" /><p className="muted">Marketplace não deixa escolher o lote: o sistema pula os que têm menos dias de validade que isso. 0 = qualquer lote dentro da validade.</p></div>
          </fieldset>
          {can('company.manage') && <fieldset className="policy-group"><legend>Venda sem estoque</legend>
          <div className="field"><label className="policy-check"><input type="checkbox" name="negstock" defaultChecked={s['sales.allowNegativeStock']} />Permitir venda com estoque negativo (vale para todos os usuários)</label><p className="muted">Ligado, o pedido é confirmado mesmo sem saldo e o estoque fica negativo até a próxima entrada. Desligado, a confirmação é recusada. Pedidos de marketplace e produtos com controle de lote sempre exigem saldo. Somente o administrador vê e altera esta opção.</p></div>
          </fieldset>}
          <fieldset className="policy-group"><legend>Cupom fiscal (NFC-e)</legend>
          <div className="field"><label htmlFor="nfcemax">Valor máximo de cada cupom (R$)</label><input id="nfcemax" name="nfcemax" inputMode="decimal" defaultValue={String(s['fiscal.nfceMaxValue']).replace('.', ',')} className="policy-control-compact" /><p className="muted">Pedido em NFC-e acima desse valor é dividido automaticamente em vários cupons, cada um até o limite (ex.: R$ 400.000,00 com limite de R$ 9.999,00 vira 41 cupons). Uma unidade nunca é partida, então um cupom pode fechar um pouco abaixo do limite. Use <strong>0</strong> para não dividir. Não vale para NF-e.</p></div>
          </fieldset>
          <fieldset className="policy-group"><legend>Perfil do cliente</legend>
          <div className="field"><label htmlFor="inactive">Cliente inativo após quantos dias sem comprar?</label><input id="inactive" name="inactive" inputMode="numeric" defaultValue={s['customers.inactiveAfterDays']} className="policy-control-compact" /><p className="muted">Quem compra pela primeira vez é <strong>novo</strong>; quem comprou dentro desse prazo é <strong>ativo</strong>; quem volta depois de mais dias é marcado como <strong>voltou a comprar</strong>.</p></div>
          </fieldset>
          </div>
          <div className="policy-actions"><button className="btn primary">Salvar</button></div>
        </form>
      )}
      {can('company.manage') && <><PaymentTermsSection /><DueRulesSection /></>}
      </div>
    </div>
  );
}
