/** XML das notas que o Alkord emitiu (SITUACAO 'E' = autorizada), página por página, com novas tentativas quando a API falha. */
export async function alkordInvoices(key: string, secret: string): Promise<string[]> {
  const out: string[] = [];
  for (let start = 0; ;) {
    const url = new URL('https://api.alkord.com.br/notas_fiscais_emitidas');
    url.searchParams.set('registro_inicial', String(start));
    url.searchParams.set('numero_registros', '100');
    let r: Response | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      r = await fetch(url, { headers: { 'application-key': key, 'application-secret': secret }, signal: AbortSignal.timeout(60_000) });
      if (r.ok || ![429, 500, 502, 503, 504].includes(r.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
    }
    if (!r?.ok) throw new Error(`Alkord /notas_fiscais_emitidas: HTTP ${r?.status}`);
    const page = (await r.json()) as { TOTAL_REGISTROS?: number; REGISTROS?: { SITUACAO?: string; NFE?: { XML?: string } }[] };
    const rows = page.REGISTROS ?? [];
    for (const row of rows) if (row.SITUACAO === 'E' && row.NFE?.XML) out.push(String(row.NFE.XML));
    start += rows.length;
    if (!rows.length || start >= Number(page.TOTAL_REGISTROS ?? start)) return out;
    if (start % 1000 === 0) console.error(`lendo notas do Alkord: ${start}/${page.TOTAL_REGISTROS}`);
  }
}
