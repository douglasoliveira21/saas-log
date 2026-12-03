import { calculate } from './engine';
import { buildNfeXml, type NfeInput } from './sefaz/nfe-builder';
import { validateAgainst } from './sefaz/xsd';

const federal = { companyId: 'c', regime: 'LUCRO_PRESUMIDO', pisRate: 0.65, cofinsRate: 3, icmsByUf: [{ uf: 'RJ', cst: '00', ratePct: 12, difalInternalPct: 20, difalInterPct: 12, fcpPct: 2 }] };
const input = { operation: 'SALE' as const, date: new Date(), originUf: 'MG', destUf: 'RJ', regime: 'LUCRO_PRESUMIDO', nonContributorInterstate: true, items: [{ key: '1', ncm: '17049020', productOrigin: 0, value: 100 }] };

describe('DIFAL (venda interestadual a consumidor final)', () => {
  it('calcula a partilha e o FCP pela configuração da UF de destino', () => {
    const out = calculate(input, [], federal);
    expect(out.items[0].difal).toEqual({ base: 100, internalPct: 20, interPct: 12, fcpPct: 2, amount: 8, fcpAmount: 2 });
  });
  it('produto importado usa 4% interestadual', () => {
    const out = calculate({ ...input, items: [{ ...input.items[0], productOrigin: 1 }] }, [], federal);
    expect(out.items[0].difal).toMatchObject({ interPct: 4, amount: 16 });
  });
  it('sem alíquota cadastrada vira pendência; Simples Nacional não recolhe', () => {
    const semUf = calculate(input, [], { ...federal, icmsByUf: [{ uf: 'RJ', cst: '00', ratePct: 12 }] });
    expect(semUf.ready).toBe(false);
    expect(semUf.pendencies[0].message).toContain('DIFAL de RJ');
    const sn = calculate({ ...input, regime: 'SIMPLES_NACIONAL' }, [], federal);
    expect(sn.items[0].difal).toBeUndefined();
  });
  it('gera o grupo ICMSUFDest e os totais em um XML válido no schema', async () => {
    const n: NfeInput = {
      model: '55', environment: 'HOMOLOGACAO', chave: '31261245723174000110550010000000011000000015', natOp: 'VENDA', issuedAt: new Date(), idDest: 2, indFinal: 1, indPres: 9, cMunFG: '3106200', procVersion: 't',
      emitter: { cnpj: '45723174000110', name: 'EMPRESA TESTE LTDA', ie: '1112223340000', crt: 3, street: 'Rua A', number: '1', district: 'Centro', cMun: '3106200', city: 'Belo Horizonte', uf: 'MG', zip: '30110000' },
      recipient: { cpf: '52998224725', name: 'Cliente', indIEDest: 9, street: 'Rua B', number: '2', district: 'Centro', cMun: '3304557', city: 'Rio de Janeiro', uf: 'RJ', zip: '20000000' },
      items: [{ line: 1, code: 'A', gtin: null, description: 'Produto', ncm: '17049020', cfop: '6108', unit: 'UN', quantity: 1, total: 100, icms: { origin: 0, regime: 'NORMAL', code: '00', base: 100, rate: 12, amount: 12 }, pis: { cst: '01', base: 100, rate: 0.65, amount: 0.65 }, cofins: { cst: '01', base: 100, rate: 3, amount: 3 }, difal: { base: 100, internalPct: 20, interPct: 12, fcpPct: 2, amount: 8, fcpAmount: 2 } }],
      freight: 0, payments: [{ tPag: '01', vPag: 100 }],
    };
    const xml = buildNfeXml(n);
    expect(xml).toContain('<vICMSUFDest>8.00</vICMSUFDest><vICMSUFRemet>0.00</vICMSUFRemet></ICMSUFDest>');
    expect(xml).toContain('<vFCPUFDest>2.00</vFCPUFDest><vICMSUFDest>8.00</vICMSUFDest><vICMSUFRemet>0.00</vICMSUFRemet><vFCP>0.00</vFCP>');
    // sem assinatura, o único erro esperado do schema é a falta de Signature
    const r = await validateAgainst('nfe_v4.00.xsd', xml);
    expect(r.errors.filter((e) => !/Signature/.test(e.message))).toEqual([]);
  });
});
