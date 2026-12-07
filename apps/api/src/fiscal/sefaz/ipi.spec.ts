import { calculate, ipiIncluded, RuleCandidate } from '../engine';
import { OutgoingDocument, ProviderCtx } from '../fiscal-provider';
import { buildNfeXml } from './nfe-builder';
import { base } from './sefaz.spec';
import { SefazDirectProvider, toNfeInput } from './sefaz-direct.provider';

describe('IPI incluso no preço: cálculo', () => {
  it('separa 60,00 com IPI de 2% em 58,82 de produto + 1,18 de IPI', () => {
    expect(ipiIncluded(60, 2)).toEqual({ net: 58.82, base: 58.82, amount: 1.18 });
  });
  it('produto + IPI sempre fecha com o valor do item, sem perder centavo', () => {
    for (const v of [0.01, 1, 9.99, 33.33, 100, 1234.56]) for (const r of [1, 2, 3.25, 5, 10, 15]) {
      const x = ipiIncluded(v, r);
      expect(Math.round((x.net + x.amount) * 100)).toBe(Math.round(v * 100));
    }
  });
  it('sem alíquota não separa nada', () => { expect(ipiIncluded(60, 0)).toEqual({ net: 60, base: 60, amount: 0 }); });

  it('motor: IPI incluso; PIS/COFINS sobre o líquido; ICMS sobre o valor com IPI só para consumidor final', () => {
    const rule = {
      ruleId: 'r1', name: 'Venda MG', operation: 'SALE', originUf: 'MG', destUf: 'MG', ncmPrefix: null, regime: null, productOrigin: null, recipientKind: null, priority: 0,
      version: { id: 'v1', version: 1, validFrom: new Date('2026-01-01'), validTo: null, sourceReference: 'Referência fiscal 12/2026', config: { cfop: '5102', taxes: { ICMS: { cst: '00', ratePct: 18 }, IPI: { cst: '50', ratePct: 2 }, PIS: { cst: '01', ratePct: 1.65 }, COFINS: { cst: '01', ratePct: 7.6 } } } },
    } as unknown as RuleCandidate;
    const input = { operation: 'SALE' as const, date: new Date('2026-12-07'), originUf: 'MG', destUf: 'MG', regime: 'LUCRO_REAL', items: [{ key: 'a', ncm: '73181500', value: 60 }] };
    const final = calculate({ ...input, finalConsumer: true }, [rule]).items[0].taxes;
    expect(final.IPI).toMatchObject({ base: 58.82, amount: 1.18 });
    expect(final.PIS.base).toBe(58.82);
    expect(final.COFINS.base).toBe(58.82);
    expect(final.ICMS).toMatchObject({ base: 60, amount: 10.8 });
    const reseller = calculate({ ...input, finalConsumer: false }, [rule]).items[0].taxes;
    expect(reseller.ICMS.base).toBe(58.82);
    // NFC-e (noIpi): a mesma regra não destaca IPI; o item inteiro é produto e os demais tributos vão sobre 60,00
    const nfce = calculate({ ...input, finalConsumer: true, noIpi: true }, [rule]).items[0].taxes;
    expect(nfce.IPI).toBeUndefined();
    expect(nfce.PIS.base).toBe(60);
    expect(nfce.ICMS.base).toBe(60);
  });
});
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

  it('IPI com valor e CST 50 na NF-e não bloqueia (IPI incluso no preço)', async () => {
    const c = await codes(doc({ cst: '50', base: 58.82, ratePct: 2, amount: 1.18 }));
    expect(c.filter((x) => x.startsWith('SEFAZ_IPI') || x === 'SEFAZ_TAX_UNMAPPED')).toEqual([]);
  });

  it('IPI com valor: sem CST pede o CST; na NFC-e pede NF-e', async () => {
    const noCst = await new SefazDirectProvider().validate(doc({ base: 58.82, ratePct: 2, amount: 1.18 }), ctx());
    expect(noCst.find((i) => i.code === 'SEFAZ_IPI_CST')!.message).toMatch(/informe o CST do IPI/);
    expect(await codes(doc({ cst: '50', base: 58.82, ratePct: 2, amount: 1.18 }, '65'), ctx('65'))).toContain('SEFAZ_IPI_NFCE');
  });

  it('IPI incluso: o produto vai pelo líquido e o vNF fica igual ao valor da venda (60,00 = 58,82 + 1,18)', () => {
    const d = doc({ cst: '50', base: 58.82, ratePct: 2, amount: 1.18 });
    d.items[0].total = 60; d.items[0].unitValue = 60; d.totals = { products: 60, freight: 0, total: 60 }; d.payments = [{ method: 'CASH', amount: 60 }];
    d.accessKey = '31261145723174000110550010000000011000000010';
    const xml = buildNfeXml(toNfeInput(d, ctx()));
    expect(xml).toContain('<vProd>58.82</vProd>');
    expect(xml).toContain('<vIPI>1.18</vIPI><vIPIDevol>');
    expect(xml).toContain('<vNF>60.00</vNF>');
  });

  it('IPI sem valor (alíquota 0) não bloqueia a nota', async () => {
    const c = await codes(doc({ cst: '53', base: 0, ratePct: 0, amount: 0 }));
    expect(c.filter((x) => x.startsWith('SEFAZ_IPI') || x === 'SEFAZ_TAX_UNMAPPED')).toEqual([]);
  });

  it('CST de IPI inválido na NF-e é apontado', async () => {
    expect(await codes(doc({ cst: '77', base: 0, ratePct: 0, amount: 0 }))).toContain('SEFAZ_IPI_CST');
  });
});
