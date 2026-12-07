import { OutgoingDocument, ProviderCtx } from '../fiscal-provider';
import { buildNfeXml } from './nfe-builder';
import { base } from './sefaz.spec';
import { SefazDirectProvider } from './sefaz-direct.provider';
import { validateAgainst } from './xsd';

describe('IPI na emissão direta: XML', () => {
  it('IPI tributado (CST 50) entra no item, no total vIPI e no vNF; válido no XSD', async () => {
    const item = { ...base().items[0], ipi: { cst: '50', base: 100, rate: 5, amount: 5 } };
    const xml = buildNfeXml(base({ items: [item], payments: [{ tPag: '17', vPag: 105 }] }));
    expect(xml).toContain('<IPI><cEnq>999</cEnq><IPITrib><CST>50</CST><vBC>100.00</vBC><pIPI>5.0000</pIPI><vIPI>5.00</vIPI></IPITrib></IPI>');
    expect(xml).toContain('<vIPI>5.00</vIPI><vIPIDevol>');
    expect(xml).toContain('<vNF>105.00</vNF>');
    expect((await validateAgainst('nfe_v4.00.xsd', xml)).errors.filter((e) => !/Signature/.test(e.message))).toEqual([]);
  });

  it('IPI não tributado (CST 53) vai como IPINT, sem somar no total; válido no XSD', async () => {
    const item = { ...base().items[0], ipi: { cst: '53' } };
    const xml = buildNfeXml(base({ items: [item] }));
    expect(xml).toContain('<IPI><cEnq>999</cEnq><IPINT><CST>53</CST></IPINT></IPI>');
    expect(xml).toContain('<vIPI>0.00</vIPI>');
    expect(xml).toContain('<vNF>100.00</vNF>');
    expect((await validateAgainst('nfe_v4.00.xsd', xml)).errors.filter((e) => !/Signature/.test(e.message))).toEqual([]);
  });

  it('CST de IPI inválido é recusado antes de virar XML', () => {
    const item = { ...base().items[0], ipi: { cst: '77' } };
    expect(() => buildNfeXml(base({ items: [item] }))).toThrow(/CST de IPI 77/);
  });
});

describe('IPI na emissão direta: validação', () => {
  const ctx = (model: '55' | '65' = '55'): ProviderCtx => ({ tenantId: 't', uf: 'MG', certificate: null, csc: { id: '1', token: 'x' }, establishmentId: 'e', providerName: 'SEFAZ_DIRECT', token: null, model, environment: 'HOMOLOGACAO' } as ProviderCtx);
  const doc = (ipi: { cst?: string; base: number; ratePct: number; amount: number }, model: '55' | '65' = '55'): OutgoingDocument => ({
    ref: 'n1', model, environment: 'HOMOLOGACAO', issuedAt: new Date('2026-11-02T12:00:00-03:00'), accessKey: undefined,
    presence: 'COUNTER', destination: 1, finalConsumer: true, marketplace: false,
    emitter: { cnpj: '45723174000110', name: 'EMPRESA TESTE LTDA', tradeName: 'Teste', street: 'Rua A', number: '1', district: 'Centro', city: 'Belo Horizonte', cMun: '3106200', uf: 'MG', zip: '30110000', ie: '1112223340000', regime: 1, cnae: null },
    recipient: { document: '04252011000110', name: 'CLIENTE', ie: null, ieIndicator: 9, street: 'Rua B', number: '2', district: 'Centro', city: 'Belo Horizonte', cMun: '3106200', uf: 'MG', zip: '30110000', phone: null, email: null },
    items: [{
      line: 1, sku: 'P-1', description: 'Produto', ncm: '73181500', cfop: '5102', unit: 'UN', quantity: 1, unitValue: 100, total: 100,
      origin: 0, icmsCode: '102', pisCst: '49', cofinsCst: '49', taxAmounts: { icms: 0, pis: 0, cofins: 0 },
      tax: { icms: { base: 0, rate: 0, amount: 0 }, pis: { base: 0, rate: 0, amount: 0 }, cofins: { base: 0, rate: 0, amount: 0 } },
      taxes: { IPI: ipi },
    }],
    totals: { products: 100, freight: 0, total: 100 }, payments: [{ method: 'CASH', amount: 100 }], additionalInfo: null,
  } as unknown as OutgoingDocument);
  const codes = async (d: OutgoingDocument, c = ctx()) => (await new SefazDirectProvider().validate(d, c)).map((i) => i.code);

  it('IPI com valor bloqueia com mensagem que diz onde corrigir (não mais "use o provedor nacional")', async () => {
    const issues = await new SefazDirectProvider().validate(doc({ cst: '50', base: 100, ratePct: 5, amount: 5 }), ctx());
    expect(issues.map((i) => i.code)).toContain('SEFAZ_IPI_VALUE');
    expect(issues.map((i) => i.code)).not.toContain('SEFAZ_TAX_UNMAPPED');
    expect(issues.find((i) => i.code === 'SEFAZ_IPI_VALUE')!.message).toMatch(/Fiscal → Regras tributárias/);
  });

  it('IPI sem valor (alíquota 0) não bloqueia a nota', async () => {
    const c = await codes(doc({ cst: '53', base: 0, ratePct: 0, amount: 0 }));
    expect(c.filter((x) => x.startsWith('SEFAZ_IPI') || x === 'SEFAZ_TAX_UNMAPPED')).toEqual([]);
  });

  it('CST de IPI inválido na NF-e é apontado', async () => {
    expect(await codes(doc({ cst: '77', base: 0, ratePct: 0, amount: 0 }))).toContain('SEFAZ_IPI_CST');
  });
});
