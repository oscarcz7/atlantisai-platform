/**
 * Extracts inbound user messages from a WhatsApp Cloud API webhook payload.
 * Only `messages` are returned; delivery `statuses` are out of scope for this step.
 * Anything malformed is skipped rather than failing the whole delivery.
 */
export interface InboundWhatsAppMessage {
  phoneNumberId: string;
  waMessageId: string;
  fromWaId: string;
  messageType: string;
  bodyText: string | null;
  /** Meta media id for image messages (download with the system token). */
  mediaId: string | null;
  mediaMime: string | null;
  messageTimestamp: Date;
}

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

export function extractInboundMessages(payload: unknown): InboundWhatsAppMessage[] {
  if (!isObj(payload) || payload['object'] !== 'whatsapp_business_account') return [];
  const out: InboundWhatsAppMessage[] = [];
  const entries = Array.isArray(payload['entry']) ? payload['entry'] : [];
  for (const entry of entries) {
    if (!isObj(entry) || !Array.isArray(entry['changes'])) continue;
    for (const change of entry['changes']) {
      if (!isObj(change) || !isObj(change['value'])) continue;
      const value = change['value'];
      const phoneNumberId = isObj(value['metadata']) ? value['metadata']['phone_number_id'] : undefined;
      if (typeof phoneNumberId !== 'string' || !Array.isArray(value['messages'])) continue;
      for (const message of value['messages']) {
        if (!isObj(message)) continue;
        const id = message['id'];
        const from = message['from'];
        const type = message['type'];
        const ts = Number(message['timestamp']);
        if (typeof id !== 'string' || typeof from !== 'string' || typeof type !== 'string') continue;
        if (!Number.isFinite(ts)) continue;
        out.push({
          phoneNumberId,
          waMessageId: id,
          fromWaId: from,
          messageType: type,
          bodyText: type === 'text' && isObj(message['text']) && typeof message['text']['body'] === 'string'
            ? (message['text']['body'] as string).slice(0, 4096)
            : null,
          mediaId: type === 'image' && isObj(message['image']) && typeof message['image']['id'] === 'string'
            ? (message['image']['id'] as string)
            : null,
          mediaMime: type === 'image' && isObj(message['image']) && typeof message['image']['mime_type'] === 'string'
            ? (message['image']['mime_type'] as string)
            : null,
          messageTimestamp: new Date(ts * 1000),
        });
      }
    }
  }
  return out;
}
