import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { extractInboundMessages } from './whatsapp-payload.js';
import { verifyWhatsAppSignature } from './whatsapp-signature.js';

const SECRET = 'test-app-secret';
const sign = (body: Buffer, secret = SECRET) =>
  'sha256=' + createHmac('sha256', secret).update(body).digest('hex');

const samplePayload = {
  object: 'whatsapp_business_account',
  entry: [
    {
      id: 'waba',
      changes: [
        {
          field: 'messages',
          value: {
            messaging_product: 'whatsapp',
            metadata: { display_phone_number: '15551799596', phone_number_id: '1464479116753239' },
            contacts: [{ wa_id: '593987654321', profile: { name: 'Residente' } }],
            messages: [
              { from: '593987654321', id: 'wamid.A', timestamp: '1796138000', type: 'text', text: { body: 'Hola' } },
              { from: '593987654321', id: 'wamid.B', timestamp: '1796138010', type: 'image', image: { id: 'm1' } },
              { from: 42, id: 'wamid.bad', timestamp: '1796138010', type: 'text' },
            ],
          },
        },
        {
          field: 'messages',
          value: { metadata: { phone_number_id: '999' }, statuses: [{ id: 'wamid.X', status: 'sent' }] },
        },
      ],
    },
  ],
};

describe('verifyWhatsAppSignature', () => {
  const body = Buffer.from(JSON.stringify(samplePayload));

  it('accepts a signature computed with the app secret over the raw body', () => {
    expect(verifyWhatsAppSignature(body, sign(body), SECRET)).toBe(true);
  });

  it('rejects a wrong secret, a tampered body, a missing header or a missing secret (fail closed)', () => {
    expect(verifyWhatsAppSignature(body, sign(body, 'otro'), SECRET)).toBe(false);
    const tampered = Buffer.from(body.toString().replace('Hola', 'Adios'));
    expect(verifyWhatsAppSignature(tampered, sign(body), SECRET)).toBe(false);
    expect(verifyWhatsAppSignature(body, undefined, SECRET)).toBe(false);
    expect(verifyWhatsAppSignature(body, sign(body), undefined)).toBe(false);
    expect(verifyWhatsAppSignature(undefined, sign(body), SECRET)).toBe(false);
  });

  it('rejects a header of a different length without throwing', () => {
    expect(verifyWhatsAppSignature(body, 'sha256=abc', SECRET)).toBe(false);
  });
});

describe('extractInboundMessages', () => {
  it('returns valid user messages with their phone number id, skipping malformed items and statuses', () => {
    const msgs = extractInboundMessages(samplePayload);
    expect(msgs.map((m) => m.waMessageId)).toEqual(['wamid.A', 'wamid.B']);
    expect(msgs[0]).toMatchObject({
      phoneNumberId: '1464479116753239',
      fromWaId: '593987654321',
      messageType: 'text',
      bodyText: 'Hola',
    });
    expect(msgs[0]!.messageTimestamp.toISOString()).toBe(new Date(1796138000 * 1000).toISOString());
    expect(msgs[1]!.bodyText).toBeNull();
  });

  it('returns nothing for unrelated or malformed payloads', () => {
    expect(extractInboundMessages(null)).toEqual([]);
    expect(extractInboundMessages({ object: 'page', entry: [] })).toEqual([]);
    expect(extractInboundMessages({ object: 'whatsapp_business_account', entry: [{ changes: [{ value: 'x' }] }] })).toEqual([]);
  });

  it('truncates very long text bodies', () => {
    const long = JSON.parse(JSON.stringify(samplePayload));
    long.entry[0].changes[0].value.messages[0].text.body = 'x'.repeat(10_000);
    expect(extractInboundMessages(long)[0]!.bodyText!.length).toBe(4096);
  });
});

describe('image messages', () => {
  it('keeps the media id and mime type of an inbound image', () => {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          changes: [
            {
              value: {
                metadata: { phone_number_id: 'p1' },
                messages: [
                  {
                    id: 'wamid.IMG',
                    from: '593978770599',
                    timestamp: '1796166000',
                    type: 'image',
                    image: { id: 'media-77', mime_type: 'image/jpeg' },
                  },
                ],
              },
            },
          ],
        },
      ],
    };
    const [msg] = extractInboundMessages(payload);
    expect(msg).toMatchObject({ messageType: 'image', mediaId: 'media-77', mediaMime: 'image/jpeg', bodyText: null });
  });
});
