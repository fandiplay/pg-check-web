// Dynamic QRIS helpers.
//
// The image generation follows the same method already used by the medsos
// (Vidloc) website: POST { qris: <static payload>, amount } to a QRIS API
// and display the returned qrImageDataUrl. On top of that, the dynamic
// payload is also built locally (EMVCo TLV edit + CRC16) so the order still
// carries a valid payload string if the image API is unreachable.

export function crc16(str) {
  let crc = 0xffff;
  for (let i = 0; i < str.length; i++) {
    crc ^= str.charCodeAt(i) << 8;
    for (let j = 0; j < 8; j++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, '0');
}

// Parse top-level EMVCo TLV tags: [{tag, value}]
export function parseTlv(payload) {
  const tags = [];
  let i = 0;
  while (i + 4 <= payload.length) {
    const tag = payload.slice(i, i + 2);
    const len = Number(payload.slice(i + 2, i + 4));
    if (!Number.isInteger(len) || i + 4 + len > payload.length) {
      throw new Error(`invalid TLV at offset ${i}`);
    }
    tags.push({ tag, value: payload.slice(i + 4, i + 4 + len) });
    i += 4 + len;
  }
  if (i !== payload.length) throw new Error('trailing bytes in payload');
  return tags;
}

function buildTlv(tags) {
  return tags
    .map(({ tag, value }) => tag + String(value.length).padStart(2, '0') + value)
    .join('');
}

// Static QRIS payload -> dynamic payload with the amount locked in.
// Tag 01: 11 (static) -> 12 (dynamic); tag 54: transaction amount;
// tag 63: CRC16 recomputed.
export function toDynamicQris(staticPayload, amount) {
  if (!Number.isInteger(amount) || amount <= 0) throw new Error('amount invalid');
  const tags = parseTlv(String(staticPayload).trim()).filter((t) => t.tag !== '63');
  const set = (tag, value) => {
    const found = tags.find((t) => t.tag === tag);
    if (found) found.value = value;
    else tags.push({ tag, value });
  };
  set('01', '12');
  // Insert/replace amount before country code (58) to keep EMVCo tag order.
  const amountTag = { tag: '54', value: String(amount) };
  const existing = tags.findIndex((t) => t.tag === '54');
  if (existing >= 0) tags[existing] = amountTag;
  else {
    const countryIdx = tags.findIndex((t) => t.tag === '58');
    if (countryIdx >= 0) tags.splice(countryIdx, 0, amountTag);
    else tags.push(amountTag);
  }
  const body = buildTlv(tags) + '6304';
  return body + crc16(body);
}

export function verifyCrc(payload) {
  const p = String(payload).trim();
  if (p.length < 8) return false;
  return crc16(p.slice(0, -4)) === p.slice(-4).toUpperCase();
}

// Same call the medsos website makes from the browser, moved server-side so
// the static payload stays in .env instead of shipping to every visitor.
export async function fetchQrImage(staticPayload, amount, apiUrl) {
  const res = await fetch(apiUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ qris: staticPayload, amount }),
  });
  const result = await res.json().catch(() => null);
  if (!res.ok || !result?.success) {
    throw new Error(result?.error || `QRIS API HTTP ${res.status}`);
  }
  return result.data.qrImageDataUrl;
}
