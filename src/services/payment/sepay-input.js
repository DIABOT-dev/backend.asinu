const { createHmac, timingSafeEqual } = require('node:crypto');

const MAX_ORDER_VND = 9_999_999_999_999;
const MAX_SIGNATURE_AGE_SECONDS = 300;
// SePay's supported VietQR banks use a code or BIN in the QR and a name in the webhook.
const bankAliases = new Map([
  ['VIETINBANK', '970415', 'ICB', 'CTG'],
  ['VIETCOMBANK', '970436', 'VCB'],
  ['MBBANK', '970422', 'MB'],
  ['ACB', '970416'],
  ['VPBANK', '970432', 'VPB'],
  ['TPBANK', '970423', 'TPB'],
  ['MSB', '970426'],
  ['LIENVIETPOSTBANK', '970449', 'LPB', 'LPBANK'],
  ['VIETCAPITALBANK', '970454', 'VCCB', 'BVBANK'],
  ['BIDV', '970418'],
  ['SACOMBANK', '970403', 'STB'],
  ['VIB', '970441'],
  ['HDBANK', '970437', 'HDB'],
  ['SEABANK', '970440', 'SEAB'],
  ['SHINHANBANK', '970424', 'SHBVN'],
  ['AGRIBANK', '970405', 'VBA'],
  ['TECHCOMBANK', '970407', 'TCB'],
  ['BACABANK', '970409', 'BAB'],
  ['ABBANK', '970425', 'ABB'],
  ['EXIMBANK', '970431', 'EIB'],
  ['PUBLICBANK', '970439', 'PBVN'],
  ['OCB', '970448'],
  ['KIENLONGBANK', '970452', 'KLB'],
].flatMap(([name, ...aliases]) => aliases.map((alias) => [alias, name])));

function vndAmount(value, min = 1, max = Number.MAX_SAFE_INTEGER) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d{1,16}$/.test(value))) return null;
  const amount = Number(value);
  return Number.isSafeInteger(amount) && amount >= min && amount <= max ? amount : null;
}

function sepayId(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  return /^\d{1,24}$/.test(String(value)) && BigInt(value) > 0n ? BigInt(value).toString() : null;
}

function bankedTime(value) {
  if (typeof value !== 'string') return null;
  const date = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})?$/.exec(value);
  if (!date) return null;
  const [, year, month, day, hour, minute, second, fraction = '', offset = '+07:00'] = date;
  const calendar = new Date(Date.UTC(+year, +month - 1, +day, +hour, +minute, +second));
  if (+year < 1900 || calendar.getUTCFullYear() !== +year || calendar.getUTCMonth() + 1 !== +month ||
      calendar.getUTCDate() !== +day || +hour >= 24 || +minute >= 60 || +second >= 60) return null;
  if (offset !== 'Z') {
    const hours = Number(offset.slice(1, 3));
    const minutes = Number(offset.slice(4));
    if (hours > 14 || minutes > 59 || (hours === 14 && minutes !== 0)) return null;
  }
  const timestamp = Date.parse(`${year}-${month}-${day}T${hour}:${minute}:${second}.${fraction.padEnd(3, '0')}${offset}`);
  return Number.isFinite(timestamp) ? new Date(timestamp) : null;
}

function payee(account, bank) {
  if (typeof account !== 'string' || typeof bank !== 'string') return null;
  if (!/^[a-z0-9]{1,64}$/i.test(account) || !/^[a-z0-9 _-]{1,64}$/i.test(bank)) return null;
  const identifier = bank.toUpperCase().replace(/[ _-]+/g, '');
  return identifier ? { account: account.toUpperCase(), bank: bankAliases.get(identifier) || identifier } : null;
}

function paymentQrPayee(qrUrl) {
  try {
    const url = new URL(qrUrl);
    if (url.protocol !== 'https:' || url.host !== 'qr.sepay.vn' || url.pathname !== '/img') return null;
    if (url.searchParams.getAll('acc').length !== 1 || url.searchParams.getAll('bank').length !== 1) return null;
    return payee(url.searchParams.get('acc'), url.searchParams.get('bank'));
  } catch {
    return null;
  }
}

const samePayee = (expected, actual) => !!expected && !!actual && expected.account === actual.account && expected.bank === actual.bank;

function sepayConfiguration() {
  const account = process.env.SEPAY_ACCOUNT_NUMBER?.trim();
  const bank = process.env.SEPAY_BANK_CODE?.trim();
  const recipient = payee(account, bank);
  const virtualAccountParent = payee(process.env.SEPAY_VIRTUAL_ACCOUNT_PARENT_NUMBER?.trim(), bank);
  const signingSecret = process.env.SEPAY_WEBHOOK_SECRET?.trim();
  return { account, bank, recipient, virtualAccountParent, signingSecret, apiKey: process.env.SEPAY_API_KEY?.trim() };
}

function sepayRequestAuthenticated(req, config, now = Date.now()) {
  const headers = req.headers || {};
  if (config.signingSecret) {
    const timestamp = headers['x-sepay-timestamp'];
    const signature = headers['x-sepay-signature'];
    if (typeof timestamp !== 'string' || !/^\d{10}$/.test(timestamp) ||
        Math.abs(Math.floor(now / 1000) - Number(timestamp)) > MAX_SIGNATURE_AGE_SECONDS ||
        typeof signature !== 'string' || !/^sha256=[a-f0-9]{64}$/i.test(signature) ||
        !Buffer.isBuffer(req.rawBody)) return false;
    const digest = createHmac('sha256', config.signingSecret).update(`${timestamp}.`).update(req.rawBody).digest();
    return timingSafeEqual(digest, Buffer.from(signature.slice(7), 'hex'));
  }
  const header = headers.authorization;
  const key = typeof header === 'string' && /^Apikey\s+(\S+)\s*$/i.exec(header)?.[1];
  if (!config.apiKey || !key) return false;
  const actual = Buffer.from(key);
  const expected = Buffer.from(config.apiKey);
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function paymentReference(body) {
  const references = new Map();
  const pattern = /(?<![a-z0-9])(asinupay(\d{1,10})order([a-f0-9]{32})|asinudr([a-f0-9]{20})|asinusub(\d{1,10})order([a-z0-9]{1,64}))(?![a-z0-9])/gi;
  for (const value of [body.code || '', body.content]) {
    for (const [, , walletId, walletCode, consultationCode, legacyId, legacyCode] of value.matchAll(pattern)) {
      if (consultationCode) {
        const orderCode = `ASINUDR${consultationCode.toUpperCase()}`;
        references.set(orderCode, { type: 'consultation', orderCode });
      } else {
        const userId = Number(walletId || legacyId);
        if (userId < 1 || userId > 2_147_483_647) continue;
        const type = walletCode ? 'wallet' : 'legacy_subscription';
        const orderCode = walletCode ? walletCode.toLowerCase() : legacyCode;
        references.set(`${type}/${userId}/${orderCode}`, { type, userId, orderCode });
      }
    }
  }
  if (references.size === 1) return references.values().next().value;
  if (references.size > 1) return { type: 'review', reason: 'ambiguous_reference', candidates: [...references.keys()].sort() };
  if (/asinupay|asinudr|asinusub/i.test(`${body.code || ''} ${body.content}`))
    return { type: 'review', reason: 'invalid_reference' };
  return null;
}

const beforeOrder = (bankedAt, createdAt) => bankedAt.getTime() < Math.floor(createdAt.getTime() / 1000) * 1000;
const bankTimeInFuture = (bankedAt) => bankedAt.getTime() > Date.now() + 300_000;

module.exports = {
  MAX_ORDER_VND, vndAmount, sepayId, bankedTime, payee, paymentQrPayee, samePayee,
  sepayConfiguration, sepayRequestAuthenticated, paymentReference, beforeOrder, bankTimeInFuture,
};
