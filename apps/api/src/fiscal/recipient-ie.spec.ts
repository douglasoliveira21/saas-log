import { contributorIe } from './fiscal-outgoing.service';

describe('inscrição estadual do destinatário', () => {
  it('só é contribuinte quando há número de inscrição', () => {
    expect(contributorIe('062.307.904/0081')).toBe('062.307.904/0081');
    expect(contributorIe(' 12345678 ')).toBe('12345678');
    for (const none of [null, undefined, '', '  ', 'ISENTO', 'Isento', '-', '0']) expect(contributorIe(none)).toBeNull();
  });
});
