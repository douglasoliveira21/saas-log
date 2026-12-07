import { api } from '@/lib/api';
import { brl, dateBr } from '@/lib/format';

/** Dados do boleto emitido no Sicoob (GET .../charges/:id/print). Linha digitável e código de barras vêm do banco, sem recálculo. */
export interface BoletoPrintData {
  bank: { code: string; name: string };
  beneficiary: { name: string; document: string; address: string; agency: string; code: string };
  payer: { name: string; document: string; street: string; district: string; city: string; state: string; zipCode: string };
  ourNumber: string; documentNumber: string; orderNumber: number | null; installment: string; description: string;
  amount: number; dueDate: string | null; issuedAt: string; digitableLine: string; barcode: string;
  hasPix: boolean; environment: string; status: string; instructions: string[];
}

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const digits = (s: string) => (s ?? '').replace(/\D/g, '');
/** "3700941" → "370094-1" (último dígito é o verificador, como o Sicoob imprime). */
const withDv = (s: string, pad = 0) => { const d = digits(s).padStart(pad, '0'); return d.length > 1 ? `${d.slice(0, -1)}-${d.slice(-1)}` : d; };
const money = (v: number) => brl(v).replace(/^R\$\s?/, '');
const doc = (s: string) => { const d = digits(s); return d.length === 14 ? d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, '$1.$2.$3/$4-$5') : d.length === 11 ? d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, '$1.$2.$3-$4') : s; };
const cep = (s: string) => { const d = digits(s); return d.length === 8 ? `${d.slice(0, 5)}-${d.slice(5)}` : s; };

/** Linha digitável no formato impresso: 75691.40929 01370.094102 01763.230016 6 16540000030528. */
export function formatDigitableLine(line: string): string {
  const d = digits(line);
  if (d.length !== 47) return line;
  return `${d.slice(0, 5)}.${d.slice(5, 10)} ${d.slice(10, 15)}.${d.slice(15, 21)} ${d.slice(21, 26)}.${d.slice(26, 32)} ${d[32]} ${d.slice(33)}`;
}

// Intercalado 2 de 5 (padrão FEBRABAN): N = barra estreita, W = larga (3×).
const ITF: Record<string, string> = { 0: 'NNWWN', 1: 'WNNNW', 2: 'NWNNW', 3: 'WWNNN', 4: 'NNWNW', 5: 'WNWNN', 6: 'NWWNN', 7: 'NNNWW', 8: 'WNNWN', 9: 'NWNWN' };

/** Código de barras do boleto (44 dígitos) em SVG, no tamanho padrão de 103 mm × 13 mm. */
export function itfSvg(code: string): string {
  const d = digits(code);
  if (d.length !== 44) throw new Error('Código de barras do boleto inválido (precisa de 44 dígitos).');
  const widths: number[] = [1, 1, 1, 1]; // início: barra, espaço, barra, espaço estreitos
  for (let i = 0; i < d.length; i += 2) {
    const bars = ITF[d[i]], spaces = ITF[d[i + 1]];
    for (let k = 0; k < 5; k++) widths.push(bars[k] === 'W' ? 3 : 1, spaces[k] === 'W' ? 3 : 1);
  }
  widths.push(3, 1, 1); // fim: barra larga, espaço, barra estreita
  const total = widths.reduce((s, w) => s + w, 0);
  let x = 0; let rects = '';
  widths.forEach((w, i) => { if (i % 2 === 0) rects += `<rect x="${x}" y="0" width="${w}" height="50"/>`; x += w; });
  return `<svg class="barcode" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} 50" preserveAspectRatio="none" shape-rendering="crispEdges" role="img" aria-label="Código de barras ${d}">${rects}</svg>`;
}

const CSS = `
@page{size:A4;margin:8mm}*{box-sizing:border-box}body{margin:0;font:11px Arial,Helvetica,sans-serif;color:#000;background:#fff}
.b{width:190mm;margin:0 auto}.head{display:flex;align-items:flex-end;border-bottom:2px solid #000;height:9mm}
.logo{width:36mm;height:7mm;display:flex;align-items:flex-end}.logo img{height:6.5mm;width:auto;display:block}.code{font:700 16px Arial;border-left:2px solid #000;border-right:2px solid #000;padding:0 3mm;margin-right:3mm;height:7mm;line-height:7mm}
.line{flex:1;text-align:right;font:700 14px Arial;white-space:nowrap}.title{flex:1;text-align:right;font:700 14px Arial}
table{width:100%;border-collapse:collapse;table-layout:fixed}td{border:1px solid #000;border-top:0;padding:1px 3px 2px;vertical-align:top;height:8.5mm}
td small{display:block;font-size:7px;color:#333}td span{display:block;font-size:11px;padding-left:2mm;margin-top:1px}td span.r{text-align:right;padding-right:1mm}
td.g{background:#e6e6e6}.tall{height:30mm}.cut{border-top:1px dashed #000;margin:4mm 0 1mm;text-align:right;font-size:9px;padding-top:1px}
.auth{text-align:right;font-size:8px;margin-top:1px}.auth b{font-size:8px}.bar{display:flex;justify-content:space-between;align-items:flex-start;margin-top:2mm}
.barcode{width:103mm;height:13mm;display:block}.pix{display:flex;gap:3mm;align-items:center;font-size:9px}.pix img{width:28mm;height:28mm}
.inst div{font-size:10px;font-weight:700;padding-left:2mm}.sign td{height:11mm}.test{border:2px solid #c00;color:#c00;text-align:center;font-weight:700;padding:2px;margin-bottom:2mm}
.sheet + .sheet{break-before:page}
`;

/** Logo do banco (apps/web/public/bancos). Endereço absoluto: o boleto é impresso em janela/iframe sem endereço base. */
const logoUrl = () => `${typeof window !== 'undefined' ? window.location.origin : ''}/bancos/sicoob.webp`;

function head(d: BoletoPrintData, right: string) {
  return `<div class="head"><div class="logo"><img src="${esc(logoUrl())}" alt="SICOOB"></div><div class="code">${esc(d.bank.code)}</div>${right}</div>`;
}
const cell = (label: string, value: string, opts: { r?: boolean; g?: boolean; span?: number } = {}) =>
  `<td${opts.span ? ` colspan="${opts.span}"` : ''}${opts.g ? ' class="g"' : ''}><small>${esc(label)}</small><span${opts.r ? ' class="r"' : ''}>${value}</span></td>`;

/** Um boleto: comprovante de entrega (destacável, para o cliente assinar), recibo do pagador e ficha de compensação. */
export function boletoSheet(d: BoletoPrintData, origin = ''): string {
  // cooperativa cadastrada com 4 dígitos (sem o verificador) sai como está; com 5, separa o verificador como o Sicoob imprime
  const coop = digits(d.beneficiary.agency).length >= 5 ? withDv(d.beneficiary.agency) : d.beneficiary.agency;
  const agency = `${esc(coop)} / ${esc(withDv(d.beneficiary.code))}`;
  const our = esc(withDv(d.ourNumber, 8));
  const due = esc(dateBr(d.dueDate)); const issued = esc(dateBr(d.issuedAt)); const value = esc(money(d.amount));
  const line = esc(formatDigitableLine(d.digitableLine));
  const ref = d.orderNumber ? `Pedido ${d.orderNumber} · parcela ${d.installment}` : `Parcela ${d.installment}`;
  const payerAddr = [d.payer.street, d.payer.district].filter(Boolean).join(' - ');
  const payerCity = [cep(d.payer.zipCode), d.payer.city && `${d.payer.city}${d.payer.state ? ` ${d.payer.state}` : ''}`].filter(Boolean).join(' - ');
  const pix = d.hasPix && origin ? `<div class="pix"><img src="${esc(origin)}" alt="QR Code Pix"><div>Pague também<br>com <b>Pix</b>:<br>aponte a câmera<br>do app do banco</div></div>` : '';
  return `<div class="sheet b">
${d.environment !== 'PRODUCTION' ? '<div class="test">BOLETO DE TESTE (homologação) — sem valor de pagamento</div>' : ''}
${head(d, '<div class="title">Comprovante de entrega</div>')}
<table><tr>${cell('Nome do beneficiário', esc(d.beneficiary.name), { span: 3 })}${cell('Agência / Código do Beneficiário', agency, { span: 2 })}${cell('Nosso Número', our)}</tr>
<tr>${cell('Nome do pagador', esc(d.payer.name), { span: 3 })}${cell('Referência', esc(ref), { span: 3 })}</tr>
<tr>${cell('Data de Vencimento', due)}${cell('Número do documento', esc(d.documentNumber))}${cell('Espécie', 'R$', { r: true })}${cell('(=) Valor do Documento', value, { r: true, span: 3 })}</tr></table>
<table class="sign"><tr><td style="width:22%"><span style="font-size:9px;padding:0">Recebemos o título e a mercadoria com as características acima</span></td>${cell('Data', '')}${cell('Assinatura', '', { span: 2 })}${cell('Data', '')}${cell('Entregador', '')}</tr></table>
<table><tr>${cell('Local do pagamento', 'Pagável em qualquer Banco', { span: 5 })}${cell('Data processamento', issued)}</tr></table>
<div class="cut">Corte na linha pontilhada</div>
${head(d, `<div class="line">${line}</div>`)}
<table><tr>${cell('Nome do beneficiário', esc(d.beneficiary.name), { span: 2 })}${cell('Endereço do beneficiário', esc(d.beneficiary.address), { span: 4 })}</tr>
<tr>${cell('Nº do Documento', esc(d.documentNumber))}${cell('CNPJ/CPF do beneficiário', esc(doc(d.beneficiary.document)))}${cell('Agência / Código do Beneficiário', agency, { span: 2 })}${cell('Data de Vencimento', due)}${cell('Nosso Número', our)}</tr>
<tr>${cell('(-) Desconto / Abatimentos', '')}${cell('(-) Outras deduções', '')}${cell('(+) Mora / Multa / Juros', '')}${cell('(+) Outros acréscimos', '')}${cell('(=) Valor do Documento', value, { r: true, span: 2 })}</tr>
<tr>${cell('Nome do pagador', esc(d.payer.name), { span: 4 })}${cell('CNPJ/CPF do pagador', esc(doc(d.payer.document)), { span: 2 })}</tr>
<tr>${cell('Endereço do pagador', esc([payerAddr, payerCity].filter(Boolean).join(' - ')), { span: 6 })}</tr></table>
<div class="bar"><div>${pix}</div><div class="auth">Autenticação Mecânica - <b>Recibo do Pagador</b></div></div>
<div class="cut">Corte na linha pontilhada</div>
${head(d, `<div class="line">${line}</div>`)}
<table><tr>${cell('Local de Pagamento', 'Pagável em qualquer Banco', { span: 5 })}${cell('Vencimento', due, { r: true, g: true })}</tr>
<tr>${cell('Beneficiário', esc(d.beneficiary.name), { span: 3 })}${cell('CNPJ/CPF do beneficiário', esc(doc(d.beneficiary.document)), { span: 2 })}${cell('Agência / Código do Beneficiário', agency, { r: true })}</tr>
<tr>${cell('Endereço do beneficiário', esc(d.beneficiary.address), { span: 5 })}${cell('Nosso Número / Cód. do Documento', our, { r: true })}</tr>
<tr>${cell('Data do Documento', issued)}${cell('Nº do Documento', esc(d.documentNumber))}${cell('Espécie Doc.', 'DM')}${cell('Aceite', 'S')}${cell('Data de Processamento', issued)}${cell('(=) Valor do Documento', value, { r: true, g: true })}</tr>
<tr>${cell('Uso do Banco', '')}${cell('Carteira', '1')}${cell('Espécie Moeda', 'R$')}${cell('Quantidade Moeda', '')}${cell('Valor Moeda', '')}${cell('(-) Desconto / Abatimento', '')}</tr>
<tr><td colspan="5" rowspan="4" class="inst"><small>Instruções de responsabilidade do BENEFICIÁRIO. Qualquer dúvida sobre este boleto, contate o BENEFICIÁRIO.</small>${d.instructions.map((i) => `<div>- ${esc(i)}</div>`).join('')}</td>${cell('(-) Outras Deduções', '')}</tr>
<tr>${cell('(+) Mora / Multa / Juros', '')}</tr><tr>${cell('(+) Outros Acréscimos', '')}</tr><tr>${cell('(=) Valor Cobrado', '', { g: true })}</tr>
<tr><td colspan="6" style="height:22mm"><small>Pagador</small><span>${esc(d.payer.name)}${d.payer.document ? `&nbsp;&nbsp;&nbsp; CNPJ/CPF: ${esc(doc(d.payer.document))}` : ''}</span><span>${esc(payerAddr)}</span><span>${esc(payerCity)}</span></td></tr></table>
<div class="bar"><div>${itfSvg(d.barcode)}</div><div class="auth">Autenticação Mecânica - <b>Ficha de Compensação</b></div></div>
</div>`;
}

/** Página completa com um ou mais boletos (um por folha). `qr(i)` devolve o endereço da imagem do QR Pix de cada boleto. */
export function boletoHtml(list: BoletoPrintData[], qr: (i: number) => string = () => ''): string {
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><title>Boleto</title><style>${CSS}</style></head><body>${list.map((d, i) => boletoSheet(d, qr(i))).join('')}</body></html>`;
}

/** Abre o boleto (com comprovante de entrega) numa janela pronta para imprimir. `base`: "/finance" ou "/sales/orders/:id". */
export async function printBoleto(base: string, chargeId: string): Promise<boolean> {
  const w = window.open('', '_blank', 'width=900,height=1100');
  if (!w) return false;
  w.document.write('<!doctype html><title>Preparando boleto…</title><body style="font:14px system-ui;padding:24px">Preparando o boleto…</body>');
  try {
    const data = await api<BoletoPrintData>(`${base}/charges/${chargeId}/print`);
    w.document.open();
    w.document.write(boletoHtml([data], () => `${window.location.origin}/api${base}/charges/${chargeId}/qr`).replace('</body>', '<script>window.onload=function(){setTimeout(function(){window.print()},350)}</script></body>'));
    w.document.close();
    return true;
  } catch (e) { w.close(); throw e; }
}
