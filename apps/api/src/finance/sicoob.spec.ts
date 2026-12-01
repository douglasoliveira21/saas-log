import forge from 'node-forge';
import { createSecureContext } from 'node:tls';
import { SicoobError, tlsCredentials } from './sicoob';

/** PFX de teste no formato antigo (3DES/RC2), igual a muitos certificados A1 brasileiros que o OpenSSL 3 não lê direto. */
function legacyPfx(password: string, algorithm: '3des' | 'aes256' = '3des'): Buffer {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey; cert.serialNumber = '01';
  cert.validity.notBefore = new Date(); cert.validity.notAfter = new Date(Date.now() + 86_400_000);
  const attrs = [{ name: 'commonName', value: 'EMPRESA TESTE LTDA:11222333000181' }];
  cert.setSubject(attrs); cert.setIssuer(attrs); cert.sign(keys.privateKey, forge.md.sha256.create());
  const asn1 = forge.pkcs12.toPkcs12Asn1(keys.privateKey, [cert], password, { algorithm });
  return Buffer.from(forge.asn1.toDer(asn1).getBytes(), 'binary');
}

describe('certificado A1 para o TLS mútuo do Sicoob', () => {
  it('PFX com criptografia antiga (3DES) é convertido para PEM e o TLS aceita', () => {
    const pfx = legacyPfx('senha123');
    // simula o OpenSSL 3 recusando o PFX antigo (RC2-40), como no erro real "Unsupported PKCS12 PFX data"
    const r = tlsCredentials({ pfx, passphrase: 'senha123' }, () => { throw new Error('Unsupported PKCS12 PFX data'); });
    expect(r).toHaveProperty('key');
    expect((r as { cert: string }).cert).toContain('BEGIN CERTIFICATE');
    expect(() => createSecureContext(r)).not.toThrow();
  });

  it('senha errada: mensagem clara em português', () => {
    const pfx = legacyPfx('certa');
    const legacy = () => { throw new Error('Unsupported PKCS12 PFX data'); };
    expect(() => tlsCredentials({ pfx, passphrase: 'errada' }, legacy)).toThrow(SicoobError);
    expect(() => tlsCredentials({ pfx, passphrase: 'errada' })).toThrow(/Senha do certificado digital incorreta/);
  });

  it('PFX moderno continua usado direto', () => {
    const pfx = legacyPfx('abc', 'aes256');
    expect(tlsCredentials({ pfx, passphrase: 'abc' })).toHaveProperty('pfx');
  });

  it('arquivo que não é certificado: avisa sem travar', () => {
    expect(() => tlsCredentials({ pfx: Buffer.from('não é pfx'), passphrase: 'x' })).toThrow(/certificado digital/);
  });
});
