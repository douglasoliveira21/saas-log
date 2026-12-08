import { reportCsv, ruleReport, stRetainedConsistent, stRetainedFromXmls } from './xml-rules';

const note = (n: number, items: string, ide = '<tpNF>1</tpNF><finNFe>1</finNFe><tpAmb>1</tpAmb>') =>
  `<nfeProc><NFe><infNFe Id="NFe${String(n).padStart(44, '0')}"><ide><mod>55</mod><dhEmi>2026-11-0${n}T10:00:00-03:00</dhEmi>${ide}</ide>` +
  `<emit><enderEmit><UF>MG</UF></enderEmit></emit><dest><enderDest><UF>MG</UF></enderDest></dest>${items}</infNFe></NFe></nfeProc>`;
const item = (ncm: string, cfop: string, csosn: string, extra = '') =>
  `<det nItem="1"><prod><NCM>${ncm}</NCM>${extra}<CFOP>${cfop}</CFOP></prod><imposto><ICMS><ICMSSN${csosn}><orig>0</orig><CSOSN>${csosn}</CSOSN></ICMSSN${csosn}></ICMS>` +
  `<PIS><PISOutr><CST>49</CST><pPIS>0.0000</pPIS></PISOutr></PIS><COFINS><COFINSNT><CST>04</CST></COFINSNT></COFINS></imposto></det>`;

describe('regras a partir de XMLs autorizados', () => {
  it('agrupa por NCM, UF e tributos e ignora devolução e homologação', () => {
    const cig = item('24022000', '5405', '500', '<CEST>0400100</CEST>');
    const r = ruleReport([
      note(1, cig + item('73181500', '5102', '102')),
      note(2, cig),
      note(3, cig, '<tpNF>0</tpNF><finNFe>4</finNFe><tpAmb>1</tpAmb>'),
      note(4, cig, '<tpNF>1</tpNF><finNFe>1</finNFe><tpAmb>2</tpAmb>'),
      'isto não é xml',
    ]);
    expect(r).toMatchObject({ read: 5, used: 2, skipped: 3, conflicts: [], unsupported: [] });
    expect(r.combos).toHaveLength(2);
    expect(r.combos[0]).toMatchObject({ ncm: '24022000', cest: '0400100', cfop: '5405', icms: '500', pisCst: '49', pisAliq: '0', cofinsCst: '04', items: 2, notes: 2, lastIssued: '2026-11-02' });
    expect(reportCsv(r).split('\n')).toHaveLength(3);
  });

  it('avisa CFOP diferente para o mesmo NCM e código que o sistema ainda não emite', () => {
    const r = ruleReport([note(1, item('22030000', '5102', '102')), note(2, item('22030000', '5403', '202'))]);
    expect(r.conflicts).toEqual(['modelo 55 MG→MG NCM 22030000: CFOP 5102/ICMS 102 e CFOP 5403/ICMS 202']);
    expect(r.unsupported).toEqual(['ICMS 202']);
  });

  it('ST retido por unidade vem da nota mais recente de cada produto', () => {
    const det = (q: number, base: string, sub: string, ret: string) => `<det nItem="1"><prod><cProd>77</cProd><cEAN>SEM GTIN</cEAN><xProd>CIGARRO X</xProd><NCM>24022000</NCM><CFOP>5405</CFOP><uCom>PCT</uCom><qCom>${q}</qCom></prod>` +
      `<imposto><ICMS><ICMS60><orig>0</orig><CST>60</CST><vBCSTRet>${base}</vBCSTRet><pST>25.00</pST><vICMSSubstituto>${sub}</vICMSSubstituto><vICMSSTRet>${ret}</vICMSSTRet><vBCFCPSTRet>${base}</vBCFCPSTRet><pFCPSTRet>2.00</pFCPSTRet><vFCPSTRet>1</vFCPSTRet></ICMS60></ICMS></imposto></det>`;
    const m = stRetainedFromXmls([note(2, det(10, '120.00', '10.56', '21.84')), note(1, det(1, '99.00', '9', '9'))]);
    expect(m.get('77')).toMatchObject({ name: 'CIGARRO X', ncm: '24022000', gtin: null, unit: 'PCT', perUnit: { base: 12, pct: 25, substitute: 1.056, value: 2.184, fcpPct: 2 } });
    expect(stRetainedConsistent(m.get('77')!.perUnit)).toBe(true);
    expect(stRetainedConsistent({ base: 14.25, pct: 25, substitute: 315.76, value: 2.58, fcpPct: 2 })).toBe(false);
    // nota mais nova zerada não apaga a referência
    expect(stRetainedFromXmls([note(3, det(5, '0.00', '0', '0')), note(2, det(10, '120.00', '10.56', '21.84'))]).get('77')?.perUnit.base).toBe(12);
  });
});
