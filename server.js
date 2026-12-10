const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const { del: blobDelete, get: blobGet, put: blobPut } = require('@vercel/blob');

const app = express();
const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(__dirname, 'data', 'bookings.json');
const USERS_FILE = path.join(__dirname, 'data', 'users.json');
const LOGS_FILE = path.join(__dirname, 'data', 'activity_logs.json');
const ROOMS_FILE = path.join(__dirname, 'data', 'rooms.json');
const PAYMENT_PROOFS_DIR = path.join(__dirname, 'data', 'payment-proofs');
const USERS_BLOB_PATH = 'fallinda/users.json';
const PASSWORD_HASH_LENGTH = 64;
const scryptAsync = promisify(crypto.scrypt);
const ROOM_CATALOG = JSON.parse(fs.readFileSync(ROOMS_FILE, 'utf8'));
const ROOM_TYPES_BY_NUMBER = new Map(
  ROOM_CATALOG.map(room => [String(room.roomNo).trim().toLowerCase(), room.roomType])
);

// Room Rates configuration according to official rate sheet
// Weekdays: Minggu - Kamis (Sunday - Thursday)
// Weekend: Jumat & Sabtu (Friday & Saturday)
const ROOM_RATES = {
  'single': {
    name: 'Single',
    weekday: 200000,
    weekend: 220000
  },
  'superior': {
    name: 'Superior',
    weekday: 250000,
    weekend: 280000
  },
  'deluxe': {
    name: 'Deluxe',
    weekday: 280000,
    weekend: 300000
  },
  'deluxe balkon': {
    name: 'Deluxe Balkon',
    weekday: 300000,
    weekend: 350000
  }
};

function calculateStayPrice(roomType, arrivalDateStr, departureDateStr) {
  if (!roomType || !arrivalDateStr) return 0;
  const key = String(roomType).trim().toLowerCase();
  const rateConfig = ROOM_RATES[key];
  if (!rateConfig) return 0;

  const [arrY, arrM, arrD] = arrivalDateStr.split('-').map(Number);
  const arrDate = new Date(arrY, arrM - 1, arrD);

  let depDate = null;
  if (departureDateStr) {
    const [depY, depM, depD] = departureDateStr.split('-').map(Number);
    depDate = new Date(depY, depM - 1, depD);
  }

  let nights = 1;
  if (depDate && depDate > arrDate) {
    nights = Math.round((depDate.getTime() - arrDate.getTime()) / (1000 * 60 * 60 * 24));
  }

  let total = 0;
  let curr = new Date(arrDate);
  for (let i = 0; i < nights; i++) {
    const day = curr.getDay(); // 0: Sun, 1: Mon, 2: Tue, 3: Wed, 4: Thu, 5: Fri, 6: Sat
    total += (day === 5 || day === 6) ? rateConfig.weekend : rateConfig.weekday;
    curr.setDate(curr.getDate() + 1);
  }
  return total;
}

function isValidIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function validateDateRange(dateStart, dateEnd) {
  if ((dateStart && !isValidIsoDate(dateStart)) || (dateEnd && !isValidIsoDate(dateEnd))) {
    return 'Format tanggal harus YYYY-MM-DD.';
  }
  if (dateStart && dateEnd && dateStart > dateEnd) {
    return 'Tanggal awal tidak boleh melewati tanggal akhir.';
  }
  return null;
}

function filterBookingsByArrivalRange(bookings, dateStart, dateEnd) {
  return bookings.filter(booking =>
    (!dateStart || (booking.arrivalDate && booking.arrivalDate >= dateStart)) &&
    (!dateEnd || (booking.arrivalDate && booking.arrivalDate <= dateEnd))
  );
}

function getMappedRoomType(roomNo) {
  return ROOM_TYPES_BY_NUMBER.get(String(roomNo || '').trim().toLowerCase());
}

function validateRoomType(roomNo, roomType) {
  const mappedRoomType = getMappedRoomType(roomNo);
  if (mappedRoomType && String(roomType || '').trim().toLowerCase() !== mappedRoomType.toLowerCase()) {
    return {
      error: `Kamar ${String(roomNo).trim()} menggunakan tipe ${mappedRoomType}.`,
      roomType: mappedRoomType
    };
  }
  return { roomType: mappedRoomType || roomType };
}

function getTimestampFromBookingReference(id, timestamp) {
  if (typeof timestamp !== 'string' || !timestamp) return null;
  const match = String(id).match(/^SH-(\d+)-(\d+)$/);
  if (!match || match[1] !== timestamp.replace(/[^0-9]/g, '').slice(0, 14)) return null;
  return timestamp;
}

// ==================== SHEETDB CONFIG ====================
const SHEETDB_URL = 'https://sheetdb.io/api/v1/qqpnfejhhldyn';
const SHEET_ROWS_CACHE_MS = 5000;
const SHEETDB_RATE_LIMIT_FALLBACK_SECONDS = 60;
let sheetRowsCache = null;
let sheetRowsCacheExpiresAt = 0;
let sheetRowsRequest = null;
let sheetRateLimitUntil = 0;

function invalidateSheetRowsCache() {
  sheetRowsCache = null;
  sheetRowsCacheExpiresAt = 0;
}

async function createSheetDbError(res, method) {
  const error = new Error(`SheetDB ${method} failed: ${res.status}`);
  const responseBody = await res.text().catch(() => '');
  let detail = responseBody.trim();
  try {
    const parsedBody = JSON.parse(responseBody);
    detail = parsedBody.error || detail;
  } catch {
    // Keep the response text when SheetDB does not return JSON.
  }
  if (detail) error.message += ` (${detail.slice(0, 240)})`;
  if (res.status === 429) {
    const header = res.headers.get('Retry-After');
    const retrySeconds = Number.parseInt(header, 10);
    error.statusCode = 429;
    error.retryAfter = String(
      Number.isFinite(retrySeconds) && retrySeconds > 0
        ? retrySeconds
        : SHEETDB_RATE_LIMIT_FALLBACK_SECONDS
    );
    sheetRateLimitUntil = Date.now() + Number(error.retryAfter) * 1000;
  }
  return error;
}

function createLocalRateLimitError() {
  const remainingSeconds = Math.max(1, Math.ceil((sheetRateLimitUntil - Date.now()) / 1000));
  const error = new Error('SheetDB request cooldown is active');
  error.statusCode = 429;
  error.retryAfter = String(remainingSeconds);
  return error;
}

function sendSheetError(res, context, err) {
  console.error(`${context}:`, err.message);
  if (err.statusCode === 429) {
    const retryAfter = err.retryAfter;
    if (retryAfter) res.set('Retry-After', retryAfter);
    const waitMessage = retryAfter
      ? `Tunggu ${retryAfter} detik sebelum mencoba lagi.`
      : 'Tunggu sebentar sebelum mencoba lagi.';
    return res.status(429).json({
      error: `SheetDB sedang membatasi permintaan. ${waitMessage} Jika tetap terjadi, periksa kuota paket SheetDB.`,
    });
  }
  if (err.statusCode >= 400 && err.statusCode < 500) {
    return res.status(err.statusCode).json({ error: err.message });
  }
  return res.status(500).json({ error: `${context}: ${err.message}` });
}

// Field mapping: SheetDB column name → internal field name
const SHEET_FIELDS = {
  'Timestamp':              'timestamp',
  'Room No':                'roomNo',
  'Room Type':              'roomType',
  'Guest Name':             'guestName',
  'Pax (Number of Guests)': 'pax',
  'Arrival Date':           'arrivalDate',
  'Arrival Time':           'arrivalTime',
  'Departure Date':         'departureDate',
  'Departure Time (Out)':   'departureTime',
  'No HP / WA':             'phone',
  'ID Type':                'idType',
  'ID Number':              'idNumber',
  'Address':                'address',
  'Price':                  'priceRaw',
  'Payment':                'payment',
  'DP Amount':              'dpAmount',
  'DP Method':              'dpMethod',
  'DP Proof':               'dpProofId',
  'Paid at Check-in':       'checkinPaid',
  'Email':                  'email',
  'Remark':                 'remark',
};

// Convert DD/MM/YYYY → YYYY-MM-DD (internal format)
function sheetDateToIso(dateStr) {
  if (!dateStr) return '';
  const m = dateStr.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  return dateStr; // already ISO or empty
}

// Convert YYYY-MM-DD → DD/MM/YYYY (for writing back to Sheet)
function isoDateToSheet(dateStr) {
  if (!dateStr) return '';
  const m = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  return dateStr;
}

// Parse price string like "1.000.000" or "1,000,000" → number
function parsePriceStr(str) {
  if (!str) return 0;
  // Remove all dots and commas that are thousands separators, then parse
  const cleaned = String(str).replace(/\./g, '').replace(/,/g, '');
  return parseInt(cleaned, 10) || 0;
}

function getUniqueSheetLookup(row, rows) {
  const candidateColumns = ['ID Number', 'Email', 'No HP / WA', 'Guest Name'];
  for (const column of candidateColumns) {
    const value = String(row[column] || '').trim();
    if (!value || /[*]/.test(value) || /^[!<>]/.test(value)) continue;
    const normalizedValue = value.toLowerCase();
    const matches = rows.filter(candidate =>
      String(candidate[column] || '').trim().toLowerCase() === normalizedValue
    );
    if (matches.length === 1) return { column, value };
  }
  return null;
}

// Convert a SheetDB row → internal booking object
function sheetRowToBooking(row, index, rows = [row]) {
  // Generate a stable ID based on timestamp + index
  const timestamp = row['Timestamp'] == null ? '' : String(row['Timestamp']);
  const ts = timestamp || String(index);
  const id = `SH-${ts.replace(/[^0-9]/g, '').slice(0, 14)}-${String(index).padStart(3, '0')}`;
  const foStatusColumn = getFoStatusColumn(row);

  const booking = {
    id,
    _sheetId: id,                              // used to find in SheetDB for update/delete
    _sheetTimestamp: timestamp,                // the unique key column for SheetDB lookups
    roomNo:       row['Room No'] || '-',
    roomType:     row['Room Type'] || '-',
    foStatus:     (foStatusColumn && String(row[foStatusColumn] || '').trim()) || 'Confirmed',
    arrivalDate:  sheetDateToIso(row['Arrival Date']),
    arrivalTime:  (row['Arrival Time'] || '').replace(/:\d{2}$/, ''), // strip seconds
    departureDate: sheetDateToIso(row['Departure Date']),
    departureTime: (row['Departure Time (Out)'] || '').replace(/:\d{2}$/, ''),
    guestName:    row['Guest Name'] || '',
    pax:          parseInt(row['Pax (Number of Guests)'] || '1', 10) || 1,
    price:        parsePriceStr(row['Price']),
    payment:      row['Payment'] || '',
    dpAmount:     parsePriceStr(row['DP Amount']),
    dpMethod:     row['DP Method'] || '',
    dpProofId:    row['DP Proof'] || '',
    checkinPaid:  parsePriceStr(row['Paid at Check-in']),
    ...getPaymentSummary(
      parsePriceStr(row['Price']),
      parsePriceStr(row['DP Amount']),
      parsePriceStr(row['Paid at Check-in'])
    ),
    phone:        row['No HP / WA'] || '',
    idType:       row['ID Type'] || '',
    idNumber:     row['ID Number'] || '',
    address:      row['Address'] || '',
    email:        row['Email'] || '',
    remark:       row['Remark'] || '',
    createdAt:    row['Timestamp'] || new Date().toISOString(),
    _source: 'sheetdb',
  };

  if (!timestamp) {
    const lookup = getUniqueSheetLookup(row, rows);
    if (lookup) {
      booking._sheetLookupColumn = lookup.column;
      booking._sheetLookupValue = lookup.value;
    }
  }
  return booking;
}

function getFoStatusColumn(row) {
  const normalizedHeaders = new Map(
    Object.keys(row).map(header => [header.toLowerCase().replace(/[^a-z0-9]/g, ''), header])
  );
  return normalizedHeaders.get('fostatus') || normalizedHeaders.get('column16') || null;
}

// Convert internal booking → SheetDB row object
function bookingToSheetRow(b, foStatusColumn = 'FO Status') {
  const row = {
    'Room No':                b.roomNo || '',
    'Room Type':              b.roomType || '',
    'Guest Name':             b.guestName || '',
    'Pax (Number of Guests)': String(b.pax || 1),
    'Arrival Date':           isoDateToSheet(b.arrivalDate),
    'Arrival Time':           b.arrivalTime || '',
    'Departure Date':         isoDateToSheet(b.departureDate),
    'Departure Time (Out)':   b.departureTime || '',
    'No HP / WA':             b.phone || '',
    'ID Type':                b.idType || '',
    'ID Number':              b.idNumber || '',
    'Address':                b.address || '',
    'Price':                  String(b.price || 0),
    'Payment':                b.payment || '',
    'DP Amount':              String(b.dpAmount || 0),
    'DP Method':              b.dpMethod || '',
    'DP Proof':               b.dpProofId || '',
    'Paid at Check-in':       String(b.checkinPaid || 0),
    'Email':                  b.email || '',
    'Remark':                 b.remark || '',
  };
  row[foStatusColumn] = b.foStatus || 'Confirmed';
  return row;
}

function getPaymentSummary(price, dpAmount, checkinPaid) {
  const total = Number(price) || 0;
  const paid = (Number(dpAmount) || 0) + (Number(checkinPaid) || 0);
  const balanceDue = Math.max(0, total - paid);
  const paymentStatus = total <= 0
    ? 'Belum Dibayar'
    : balanceDue === 0
      ? 'Lunas'
      : Number(dpAmount) > 0
        ? 'DP Dibayar'
        : Number(checkinPaid) > 0
          ? 'Dibayar Sebagian'
          : 'Belum Dibayar';
  return {
    balanceDue,
    paymentStatus,
  };
}

function validatePaymentAmounts(body, existing = {}) {
  const price = body.price !== undefined ? Number(body.price) : Number(existing.price) || 0;
  const dpAmount = body.dpAmount !== undefined ? Number(body.dpAmount) : Number(existing.dpAmount) || 0;
  const checkinPaid = body.checkinPaid !== undefined
    ? Number(body.checkinPaid)
    : Number(existing.checkinPaid) || 0;

  if (![price, dpAmount, checkinPaid].every(Number.isFinite) ||
      price < 0 || dpAmount < 0 || checkinPaid < 0) {
    return { error: 'Harga, DP, dan pembayaran saat check-in harus berupa angka nol atau lebih.' };
  }
  if (dpAmount + checkinPaid > price) {
    return { error: 'Total pembayaran tidak boleh melebihi harga reservasi.' };
  }

  const dpMethod = body.dpMethod !== undefined
    ? String(body.dpMethod).trim()
    : String(existing.dpMethod || '').trim();
  if (dpAmount > 0 && !dpMethod) {
    return { error: 'Metode pembayaran DP wajib diisi jika nominal DP lebih dari nol.' };
  }
  return { price, dpAmount, dpMethod, checkinPaid };
}

async function savePaymentProof(dataUrl) {
  const match = typeof dataUrl === 'string' &&
    dataUrl.match(/^data:(image\/(?:jpeg|png|webp)|application\/pdf);base64,([A-Za-z0-9+/]+={0,2})$/);
  if (!match) {
    const error = new Error('Bukti pembayaran harus berupa JPG, PNG, WEBP, atau PDF.');
    error.statusCode = 400;
    throw error;
  }

  const buffer = Buffer.from(match[2], 'base64');
  if (!buffer.length || buffer.length > 2.8 * 1024 * 1024) {
    const error = new Error('Ukuran bukti pembayaran maksimal 2,8 MB.');
    error.statusCode = 400;
    throw error;
  }
  const validSignature = match[1] === 'image/jpeg'
    ? buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff
    : match[1] === 'image/png'
      ? buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
      : match[1] === 'image/webp'
        ? buffer.length >= 12 && buffer.toString('ascii', 0, 4) === 'RIFF' &&
          buffer.toString('ascii', 8, 12) === 'WEBP'
        : buffer.toString('ascii', 0, 5) === '%PDF-';
  if (!validSignature) {
    const error = new Error('Isi file tidak sesuai dengan format bukti pembayaran yang dipilih.');
    error.statusCode = 400;
    throw error;
  }

  const extension = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'application/pdf': '.pdf',
  }[match[1]];
  const id = `${crypto.randomBytes(16).toString('hex')}${extension}`;
  if (usesPrivateBlobStorage()) {
    await writePrivateBlob(`payment-proofs/${id}`, buffer, match[1]);
    return id;
  }
  fs.mkdirSync(PAYMENT_PROOFS_DIR, { recursive: true });
  fs.writeFileSync(path.join(PAYMENT_PROOFS_DIR, id), buffer, { flag: 'wx' });
  return id;
}

async function deletePaymentProof(id) {
  if (!/^[a-f0-9]{32}\.(?:jpg|png|webp|pdf)$/.test(String(id || ''))) return true;
  try {
    if (usesPrivateBlobStorage()) {
      await blobDelete(`payment-proofs/${id}`, { access: 'private' });
      return true;
    }
    const proofPath = path.join(PAYMENT_PROOFS_DIR, id);
    if (!fs.existsSync(proofPath)) return true;
    fs.unlinkSync(proofPath);
    return true;
  } catch (err) {
    console.error(`Gagal menghapus bukti pembayaran ${id}:`, err);
    return false;
  }
}

// ── SheetDB fetch helpers ──────────────────────────────────────────
async function sheetGetRows() {
  if (sheetRowsCache && Date.now() < sheetRowsCacheExpiresAt) return sheetRowsCache;
  if (sheetRowsRequest) return sheetRowsRequest;
  if (Date.now() < sheetRateLimitUntil) throw createLocalRateLimitError();

  sheetRowsRequest = (async () => {
    const res = await fetch(SHEETDB_URL);
    if (!res.ok) throw await createSheetDbError(res, 'GET');
    const rows = await res.json();
    if (!Array.isArray(rows)) throw new Error('SheetDB GET returned an invalid response');
    sheetRowsCache = rows;
    sheetRowsCacheExpiresAt = Date.now() + SHEET_ROWS_CACHE_MS;
    return rows;
  })();

  try {
    return await sheetRowsRequest;
  } finally {
    sheetRowsRequest = null;
  }
}

async function sheetGetAll() {
  const rows = await sheetGetRows();
  return rows.map((row, i) => sheetRowToBooking(row, i, rows));
}

async function sheetCreate(booking) {
  const foStatusColumn = getFoStatusColumn((sheetRowsCache || [])[0] || {}) || 'Column 16';
  const row = bookingToSheetRow(booking, foStatusColumn);
  row.Timestamp = 'TIMESTAMP';
  const res = await fetch(SHEETDB_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ data: [row] }),
  });
  if (!res.ok) {
    throw await createSheetDbError(res, 'POST');
  }
  const result = await res.json();
  invalidateSheetRowsCache();
  return result;
}

async function sheetUpdate(reference, updatedBooking, rows) {
  const sourceRows = rows || sheetRowsCache || [];
  const matchingRows = sourceRows.filter(row =>
    String(row[reference.column] == null ? '' : row[reference.column]) === reference.value
  );
  const sheetRow = matchingRows[0];
  if (sheetRow && reference.column === 'Timestamp') {
    const rowKeys = Object.keys(sheetRow);
    const hasConflictingDuplicates = matchingRows.some(candidate =>
      rowKeys.length !== Object.keys(candidate).length ||
      rowKeys.some(key => candidate[key] !== sheetRow[key])
    );
    if (hasConflictingDuplicates) {
      throw new Error(
        'Timestamp reservasi digunakan oleh beberapa baris dengan data berbeda. Perbarui Timestamp agar unik sebelum menyimpan.'
      );
    }
  }

  const foStatusColumn = getFoStatusColumn(sheetRow || sourceRows[0] || {}) || 'Column 16';

  const row = bookingToSheetRow(updatedBooking, foStatusColumn);
  const encodedColumn = encodeURIComponent(reference.column);
  const encodedValue = encodeURIComponent(reference.value);
  const res = await fetch(`${SHEETDB_URL}/${encodedColumn}/${encodedValue}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ data: row }),
  });
  if (!res.ok) throw await createSheetDbError(res, 'PATCH');

  const result = await res.json();
  invalidateSheetRowsCache();
  const updatedRows = Number(result.updated);
  if (Number.isFinite(updatedRows) && updatedRows < 1) {
    throw new Error('Reservasi tidak ditemukan di Google Sheet saat akan diperbarui.');
  }

  return {
    updatedRows: Number.isFinite(updatedRows) && updatedRows > 0
      ? updatedRows
      : matchingRows.length || 1,
  };
}

async function sheetDelete(reference) {
  const encodedColumn = encodeURIComponent(reference.column);
  const encodedValue = encodeURIComponent(reference.value);
  const res = await fetch(`${SHEETDB_URL}/${encodedColumn}/${encodedValue}`, {
    method: 'DELETE',
  });
  if (!res.ok) {
    throw await createSheetDbError(res, 'DELETE');
  }
  const result = await res.json();
  invalidateSheetRowsCache();
  return result;
}

async function resolveSheetReference(id, timestamp, rows) {
  const idParts = String(id).match(/^SH-(\d+)-(\d+)$/);
  if (!idParts) return null;

  if (typeof timestamp === 'string' && timestamp) {
    const validatedTimestamp = getTimestampFromBookingReference(id, timestamp);
    return validatedTimestamp ? { column: 'Timestamp', value: validatedTimestamp } : null;
  }

  const sourceRows = rows || await sheetGetRows();
  const rowIndex = Number(idParts[2]);
  const row = sourceRows[rowIndex];
  if (!row || sheetRowToBooking(row, rowIndex, sourceRows).id !== id) return null;

  const rowTimestamp = row['Timestamp'] == null ? '' : String(row['Timestamp']);
  if (rowTimestamp) return { column: 'Timestamp', value: rowTimestamp };

  const lookup = getUniqueSheetLookup(row, sourceRows);
  if (!lookup) {
    const error = new Error('Reservasi tidak memiliki Timestamp dan tidak mempunyai kolom unik untuk diperbarui. Isi Timestamp di Google Sheet, lalu muat ulang dashboard.');
    error.statusCode = 409;
    throw error;
  }
  return lookup;
}

app.use(express.json({ limit: '4mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/rooms', (req, res) => {
  res.json(ROOM_CATALOG);
});

app.get('/api/room-rates', (req, res) => {
  res.json(ROOM_RATES);
});

app.get('/api/payment-proofs/:id', requireAuth, async (req, res) => {
  const id = req.params.id;
  if (!/^[a-f0-9]{32}\.(?:jpg|png|webp|pdf)$/.test(id)) {
    return res.status(404).json({ error: 'Bukti pembayaran tidak ditemukan.' });
  }

  try {
    const bookings = await sheetGetAll();
    if (!bookings.some(booking => booking.dpProofId === id)) {
      return res.status(404).json({ error: 'Bukti pembayaran tidak ditemukan.' });
    }
    const extensionContentTypes = {
      '.jpg': 'image/jpeg',
      '.png': 'image/png',
      '.webp': 'image/webp',
      '.pdf': 'application/pdf',
    };
    let contentType = extensionContentTypes[path.extname(id)];
    let content;
    if (usesPrivateBlobStorage()) {
      const proof = await readPrivateBlob(`payment-proofs/${id}`);
      if (!proof) return res.status(404).json({ error: 'File bukti pembayaran tidak tersedia di penyimpanan server.' });
      contentType = proof.contentType || contentType;
      content = Buffer.from(await proof.arrayBuffer());
    } else {
      const proofPath = path.join(PAYMENT_PROOFS_DIR, id);
      if (!fs.existsSync(proofPath)) {
        return res.status(404).json({ error: 'File bukti pembayaran tidak tersedia di penyimpanan server.' });
      }
      content = fs.readFileSync(proofPath);
    }
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Cache-Control', 'private, no-store');
    res.type(contentType).send(content);
  } catch (err) {
    sendSheetError(res, 'Gagal mengambil bukti pembayaran', err);
  }
});

// Helper: read bookings
function getBookings() {
  try {
    if (!fs.existsSync(DATA_FILE)) {
      fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
      fs.writeFileSync(DATA_FILE, '[]', 'utf8');
      return [];
    }
    const data = fs.readFileSync(DATA_FILE, 'utf8');
    return JSON.parse(data || '[]');
  } catch (err) {
    console.error('Error reading bookings:', err);
    return [];
  }
}

// Helper: save bookings
function saveBookings(bookings) {
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFileSync(DATA_FILE, JSON.stringify(bookings, null, 2), 'utf8');
    return true;
  } catch (err) {
    console.error('Error saving bookings:', err);
    return false;
  }
}

function isVercelRuntime() {
  return process.env.VERCEL === '1' || Boolean(process.env.VERCEL_ENV);
}

function usesPrivateBlobStorage() {
  return isVercelRuntime() ||
    Boolean(process.env.BLOB_STORE_ID || process.env.BLOB_READ_WRITE_TOKEN);
}

function requireBlobConfiguration() {
  if (isVercelRuntime() && !process.env.BLOB_STORE_ID && !process.env.BLOB_READ_WRITE_TOKEN) {
    const error = new Error('Vercel Blob belum terhubung. Hubungkan private Blob store ke proyek ini.');
    error.statusCode = 503;
    throw error;
  }
}

function getAuthSecret() {
  const secret = process.env.FALLINDA_AUTH_SECRET;
  if (secret && secret.length >= 32) return secret;
  if (!isVercelRuntime() && process.env.NODE_ENV !== 'production') {
    return 'local-development-only-secret-change-before-deploy';
  }
  const error = new Error('FALLINDA_AUTH_SECRET wajib diatur (minimal 32 karakter).');
  error.statusCode = 503;
  throw error;
}

function createAuthToken(user) {
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(JSON.stringify({
    sub: user.id,
    username: user.username,
    name: user.name,
    role: user.role,
    ver: Number(user.tokenVersion) || 0,
    iat: now,
    exp: now + 8 * 60 * 60,
  })).toString('base64url');
  const signature = crypto.createHmac('sha256', getAuthSecret()).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifyAuthToken(token) {
  const [payload, signature, ...rest] = String(token || '').split('.');
  if (!payload || !signature || rest.length) return null;
  const expected = crypto.createHmac('sha256', getAuthSecret()).update(payload).digest();
  const actual = Buffer.from(signature, 'base64url');
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) return null;

  try {
    const user = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!user.sub || !user.username || !['admin', 'user'].includes(user.role) ||
        !Number.isInteger(user.exp) || user.exp <= Math.floor(Date.now() / 1000)) return null;
    return user;
  } catch {
    return null;
  }
}

async function requireAuth(req, res, next) {
  const origin = req.headers.origin;
  if (origin) {
    try {
      if (new URL(origin).host !== req.headers.host) {
        return res.status(403).json({ error: 'Permintaan lintas situs tidak diizinkan.' });
      }
    } catch {
      return res.status(403).json({ error: 'Origin permintaan tidak valid.' });
    }
  }
  if (req.headers['sec-fetch-site'] === 'cross-site') {
    return res.status(403).json({ error: 'Permintaan lintas situs tidak diizinkan.' });
  }

  const cookie = String(req.headers.cookie || '')
    .split(';')
    .map(value => value.trim())
    .find(value => value.startsWith('fallinda_session='));
  let token = '';
  try {
    token = cookie ? decodeURIComponent(cookie.slice('fallinda_session='.length)) : '';
  } catch {
    return res.status(401).json({ error: 'Sesi login tidak valid. Silakan login kembali.' });
  }
  if (!token) {
    return res.status(401).json({ error: 'Silakan login untuk mengakses data ini.' });
  }
  try {
    const tokenUser = verifyAuthToken(token);
    if (!tokenUser) {
      return res.status(401).json({ error: 'Sesi login tidak valid atau sudah berakhir. Silakan login kembali.' });
    }
    const users = await getUsers();
    const user = users.find(candidate => candidate.id === tokenUser.sub);
    if (!user || user.username !== tokenUser.username ||
        user.role !== tokenUser.role || (Number(user.tokenVersion) || 0) !== tokenUser.ver) {
      return res.status(401).json({ error: 'Sesi login telah dicabut. Silakan login kembali.' });
    }
    req.authUser = getPublicUser(user);
    next();
  } catch (err) {
    console.error('Authentication configuration error:', err.message);
    res.status(err.statusCode || 500).json({ error: err.message });
  }
}

function setAuthCookie(req, res, user) {
  const token = createAuthToken(user);
  const secure = isVercelRuntime() || req.secure;
  res.set('Set-Cookie', `fallinda_session=${encodeURIComponent(token)}; HttpOnly; Path=/; Max-Age=28800; SameSite=Strict${secure ? '; Secure' : ''}`);
}

function clearAuthCookie(req, res) {
  const secure = isVercelRuntime() || req.secure;
  res.set('Set-Cookie', `fallinda_session=; HttpOnly; Path=/; Max-Age=0; SameSite=Strict${secure ? '; Secure' : ''}`);
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derivedKey = await scryptAsync(password, salt, PASSWORD_HASH_LENGTH);
  return `scrypt$${salt.toString('hex')}$${derivedKey.toString('hex')}`;
}

async function verifyPassword(password, user) {
  if (typeof user.passwordHash === 'string') {
    const [, saltHex, keyHex] = user.passwordHash.split('$');
    if (!saltHex || !keyHex) return false;
    const expected = Buffer.from(keyHex, 'hex');
    const actual = await scryptAsync(password, Buffer.from(saltHex, 'hex'), PASSWORD_HASH_LENGTH);
    return expected.length === actual.length && crypto.timingSafeEqual(actual, expected);
  }
  return !isVercelRuntime() && typeof user.password === 'string' && user.password === password;
}

async function readPrivateBlob(pathname) {
  requireBlobConfiguration();
  const result = await blobGet(pathname, { access: 'private', useCache: false });
  if (!result) return null;
  return {
    contentType: result.blob.contentType,
    stream: result.stream,
    text: () => new Response(result.stream).text(),
    arrayBuffer: () => new Response(result.stream).arrayBuffer(),
  };
}

async function writePrivateBlob(pathname, body, contentType) {
  requireBlobConfiguration();
  return blobPut(pathname, body, {
    access: 'private',
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType,
  });
}

function getPublicUser(user) {
  const { password, passwordHash, ...publicUser } = user;
  return publicUser;
}

// Helper: read users from private Blob on Vercel and local JSON during development.
async function getUsers() {
  if (usesPrivateBlobStorage()) {
    const stored = await readPrivateBlob(USERS_BLOB_PATH);
    if (stored) return JSON.parse(await stored.text());

    const username = String(process.env.FALLINDA_ADMIN_USERNAME || '').trim().toLowerCase();
    const password = process.env.FALLINDA_ADMIN_PASSWORD || '';
    if (!username || password.length < 12) {
      const error = new Error('Atur FALLINDA_ADMIN_USERNAME dan FALLINDA_ADMIN_PASSWORD (minimal 12 karakter) untuk membuat admin pertama.');
      error.statusCode = 503;
      throw error;
    }
    const initialAdmin = [{
      id: 'USR-ADMIN',
      username,
      name: 'Administrator Front Office',
      passwordHash: await hashPassword(password),
      role: 'admin',
      createdAt: new Date().toISOString(),
      lastLogin: null,
    }];
    await saveUsers(initialAdmin);
    return initialAdmin;
  }

  if (!fs.existsSync(USERS_FILE)) {
    const defaultUsers = [{
      id: 'USR-ADMIN',
      username: 'admin',
      name: 'Administrator Front Office',
      password: 'admin',
      role: 'admin',
      createdAt: new Date().toISOString(),
      lastLogin: null,
    }];
    await saveUsers(defaultUsers);
    return defaultUsers;
  }
  return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8') || '[]');
}

async function saveUsers(users) {
  if (usesPrivateBlobStorage()) {
    await writePrivateBlob(USERS_BLOB_PATH, Buffer.from(JSON.stringify(users)), 'application/json');
    return;
  }
  fs.mkdirSync(path.dirname(USERS_FILE), { recursive: true });
  fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), 'utf8');
}

// Helper: read activity logs
function getLogs() {
  try {
    if (!fs.existsSync(LOGS_FILE)) {
      fs.mkdirSync(path.dirname(LOGS_FILE), { recursive: true });
      fs.writeFileSync(LOGS_FILE, '[]', 'utf8');
      return [];
    }
    const data = fs.readFileSync(LOGS_FILE, 'utf8');
    return JSON.parse(data || '[]');
  } catch (err) {
    console.error('Error reading logs:', err);
    return [];
  }
}

// Helper: save & log activity
function logActivity(username, name, role, action, details) {
  try {
    const logs = getLogs();
    const entry = {
      id: `LOG-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
      timestamp: new Date().toISOString(),
      username: username || 'anon',
      name: name || username || 'Anonim',
      role: role || 'user',
      action: action || 'UNKNOWN',
      details: details || ''
    };
    logs.unshift(entry);
    // Keep max 500 recent logs
    if (logs.length > 500) logs.pop();
    fs.mkdirSync(path.dirname(LOGS_FILE), { recursive: true });
    fs.writeFileSync(LOGS_FILE, JSON.stringify(logs, null, 2), 'utf8');
    return entry;
  } catch (err) {
    console.error('Error saving activity log:', err);
    return null;
  }
}

// Format IDR currency
function formatRupiah(number) {
  return new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0
  }).format(number);
}

// Helper: Extract user info from headers
function getReqUser(req) {
  if (req.authUser) {
    return {
      username: req.authUser.username,
      name: req.authUser.name,
      role: req.authUser.role,
    };
  }
  return {
    username: 'anon',
    name: 'Anonim',
    role: 'user',
  };
}

// Middleware: Require Admin
function requireAdmin(req, res, next) {
  if (!req.authUser || req.authUser.role !== 'admin') {
    return res.status(403).json({
      error: 'Akses Ditolak: Fitur ini hanya dapat diakses oleh Administrator.'
    });
  }
  next();
}

// --- AUTH ENDPOINTS ---

// POST /api/auth/login
app.post('/api/auth/login', async (req, res) => {
  const { username, password, role } = req.body;
  if (typeof username !== 'string' || typeof password !== 'string' || !username.trim() || !password) {
    return res.status(400).json({ error: 'Username dan password wajib diisi.' });
  }

  try {
    const users = await getUsers();
    const cleanUsername = username.trim().toLowerCase();
    const user = users.find(u => u.username.toLowerCase() === cleanUsername);
    if (!user || !await verifyPassword(password, user)) {
      return res.status(401).json({ error: 'Username atau password tidak sesuai.' });
    }

    if (role && user.role !== role) {
      return res.status(403).json({
        error: `Akun ini terdaftar sebagai role "${user.role.toUpperCase()}". Silakan pilih tab login ${user.role === 'admin' ? 'Admin' : 'User'}.`
      });
    }

    if (user.password) {
      user.passwordHash = await hashPassword(password);
      delete user.password;
    }
    user.lastLogin = new Date().toISOString();
    await saveUsers(users);

    logActivity(
      user.username,
      user.name,
      user.role,
      'LOGIN',
      `${user.role === 'admin' ? 'Administrator' : 'User/Staff'} "${user.name}" (${user.username}) berhasil login ke sistem`
    );

    const publicUser = getPublicUser(user);
    setAuthCookie(req, res, publicUser);
    res.json({ success: true, user: publicUser });
  } catch (err) {
    console.error('Login gagal:', err.message);
    res.status(err.statusCode || 500).json({ error: err.message || 'Login gagal.' });
  }
});

// POST /api/auth/register (Staff self-registration or signup)
app.post('/api/auth/register', async (req, res) => {
  if (isVercelRuntime() || process.env.NODE_ENV === 'production') {
    return res.status(403).json({ error: 'Pendaftaran staff mandiri dinonaktifkan. Hubungi administrator.' });
  }
  const { username, name, password } = req.body;
  if (typeof username !== 'string' || typeof name !== 'string' ||
      typeof password !== 'string' || !username.trim() || !password || !name.trim()) {
    return res.status(400).json({ error: 'Nama lengkap, username, dan password wajib diisi.' });
  }
  if (password.length < 12) {
    return res.status(400).json({ error: 'Password harus memiliki minimal 12 karakter.' });
  }

  try {
    const users = await getUsers();
    const cleanUsername = username.trim().toLowerCase();
    if (users.some(u => u.username.toLowerCase() === cleanUsername)) {
      return res.status(400).json({ error: 'Username sudah digunakan, silakan pilih username lain.' });
    }

    const newUser = {
      id: `USR-${Date.now()}`,
      username: cleanUsername,
      name: name.trim(),
      passwordHash: await hashPassword(password.trim()),
      role: 'user',
      createdAt: new Date().toISOString(),
      lastLogin: new Date().toISOString(),
      tokenVersion: 0,
    };

    users.push(newUser);
    await saveUsers(users);
    logActivity(
      newUser.username,
      newUser.name,
      newUser.role,
      'REGISTER',
      `User baru "${newUser.name}" (${newUser.username}) berhasil didaftarkan`
    );

    const publicUser = getPublicUser(newUser);
    setAuthCookie(req, res, publicUser);
    res.status(201).json({ success: true, user: publicUser });
  } catch (err) {
    console.error('Pendaftaran staff gagal:', err.message);
    res.status(err.statusCode || 500).json({ error: err.message || 'Pendaftaran staff gagal.' });
  }
});

// POST /api/auth/logout (Tracing logout)
app.post('/api/auth/logout', requireAuth, (req, res) => {
  const user = getReqUser(req);
  if (user.username !== 'anon') {
    logActivity(
      user.username,
      user.name,
      user.role,
      'LOGOUT',
      `${user.role === 'admin' ? 'Admin' : 'User'} "${user.name}" keluar (logout) dari sistem`
    );
  }
  clearAuthCookie(req, res);
  res.json({ success: true, message: 'Berhasil logout' });
});

app.get('/api/auth/session', requireAuth, (req, res) => {
  res.json(req.authUser);
});

// --- ADMIN MANAGEMENT & TRACING ENDPOINTS ---

// GET /api/admin/users - List all users with passwords for admin tracing
app.get('/api/admin/users', requireAuth, requireAdmin, async (req, res) => {
  try {
    const users = await getUsers();
    res.json(users.map(getPublicUser));
  } catch (err) {
    res.status(err.statusCode || 500).json({ error: `Gagal mengambil daftar akun: ${err.message}` });
  }
});

// POST /api/admin/users - Admin adds a new user or resets password
app.post('/api/admin/users', requireAuth, requireAdmin, async (req, res) => {
  const { username, name, password, role } = req.body;
  if (typeof username !== 'string' || typeof name !== 'string' ||
      typeof password !== 'string' || !username.trim() || !name.trim() || !password) {
    return res.status(400).json({ error: 'Nama, username, dan password wajib diisi.' });
  }
  if (password.length < 12) {
    return res.status(400).json({ error: 'Password harus memiliki minimal 12 karakter.' });
  }
  if (role && role !== 'user') {
    return res.status(400).json({ error: 'Akun staff hanya dapat dibuat dengan role user.' });
  }

  try {
    const users = await getUsers();
    const cleanUsername = username.trim().toLowerCase();
    const existingIndex = users.findIndex(u => u.username.toLowerCase() === cleanUsername);

    if (existingIndex !== -1) {
      if (users[existingIndex].role === 'admin') {
        return res.status(400).json({ error: 'Akun admin utama tidak dapat diubah dari pengelolaan akun staff.' });
      }
      users[existingIndex].name = name.trim();
      users[existingIndex].passwordHash = await hashPassword(password.trim());
      delete users[existingIndex].password;
      users[existingIndex].tokenVersion = (Number(users[existingIndex].tokenVersion) || 0) + 1;
      users[existingIndex].updatedAt = new Date().toISOString();
      await saveUsers(users);

      const admin = getReqUser(req);
      logActivity(admin.username, admin.name, 'admin', 'USER_UPDATE', `Admin memperbarui kredensial user "${cleanUsername}"`);

      return res.json({ success: true, message: 'Data user berhasil diperbarui', user: getPublicUser(users[existingIndex]) });
    }

    const newUser = {
      id: `USR-${Date.now()}`,
      username: cleanUsername,
      name: name.trim(),
      passwordHash: await hashPassword(password.trim()),
      role: 'user',
      createdAt: new Date().toISOString(),
      lastLogin: null,
      tokenVersion: 0,
    };
    users.push(newUser);
    await saveUsers(users);
    const admin = getReqUser(req);
    logActivity(admin.username, admin.name, 'admin', 'USER_CREATE', `Admin membuat user baru "${newUser.name}" (${newUser.username})`);
    res.status(201).json({ success: true, message: 'User baru berhasil dibuat', user: getPublicUser(newUser) });
  } catch (err) {
    console.error('Gagal menyimpan akun staff:', err.message);
    res.status(err.statusCode || 500).json({ error: `Gagal menyimpan akun staff: ${err.message}` });
  }
});

// DELETE /api/admin/users/:id - Admin deletes a user
app.delete('/api/admin/users/:id', requireAuth, requireAdmin, async (req, res) => {
  try {
    let users = await getUsers();
    const user = users.find(u => u.id === req.params.id);

    if (!user) {
      return res.status(404).json({ error: 'User tidak ditemukan' });
    }
    if (user.role === 'admin') {
      return res.status(400).json({ error: 'Akun Admin utama tidak boleh dihapus.' });
    }

    users = users.filter(u => u.id !== req.params.id);
    await saveUsers(users);

    const admin = getReqUser(req);
    logActivity(admin.username, admin.name, 'admin', 'USER_DELETE', `Admin menghapus user "${user.name}" (${user.username})`);

    res.json({ success: true, message: `User "${user.name}" berhasil dihapus` });
  } catch (err) {
    console.error('Gagal menghapus akun staff:', err.message);
    res.status(err.statusCode || 500).json({ error: `Gagal menghapus akun staff: ${err.message}` });
  }
});

// GET /api/admin/logs - Activity logs for audit & tracing
app.get('/api/admin/logs', requireAuth, requireAdmin, (req, res) => {
  const logs = getLogs();
  res.json(logs);
});

// --- BOOKING ENDPOINTS (SheetDB as primary data source + ROLE ENFORCEMENT) ---

// GET /api/stats - Summary statistics (Both User & Admin)
app.get('/api/stats', requireAuth, async (req, res) => {
  try {
    const bookings = await sheetGetAll();
    const todayStr = new Date().toISOString().split('T')[0];

    const totalBookings = bookings.length;
    const inHouseList = bookings.filter(b => b.foStatus === 'In-House');
    const inHouseCount = inHouseList.length;
    const confirmedCount = bookings.filter(b => b.foStatus === 'Confirmed').length;
    const checkedOutCount = bookings.filter(b => b.foStatus === 'Checked Out').length;
    
    const totalInHouseGuests = inHouseList.reduce((sum, b) => sum + (parseInt(b.pax) || 1), 0);

    const totalRevenue = bookings.reduce((sum, b) => {
      return b.foStatus !== 'Cancelled' ? sum + (Number(b.price) || 0) : sum;
    }, 0);

    const arrivalsToday = bookings.filter(b => b.arrivalDate === todayStr).length;
    const departuresToday = bookings.filter(b => b.departureDate === todayStr).length;

    const totalRoomsCapacity = 20;
    const occupancyRate = Math.min(100, Math.round((inHouseCount / totalRoomsCapacity) * 100));

    const roomTypeCounts = {};
    bookings.forEach(b => {
      const type = b.roomType || 'Other';
      roomTypeCounts[type] = (roomTypeCounts[type] || 0) + 1;
    });

    const paymentCounts = {};
    bookings.forEach(b => {
      const pay = b.payment || 'Unknown';
      paymentCounts[pay] = (paymentCounts[pay] || 0) + 1;
    });

    res.json({
      totalBookings,
      inHouseCount,
      totalInHouseGuests,
      confirmedCount,
      checkedOutCount,
      totalRoomsCapacity,
      occupancyRate,
      arrivalsToday,
      departuresToday,
      totalRevenue,
      totalRevenueFormatted: formatRupiah(totalRevenue),
      roomTypeCounts,
      paymentCounts
    });
  } catch (err) {
    sendSheetError(res, 'Gagal mengambil statistik', err);
  }
});

// GET /api/bookings - Filtered list from SheetDB (Both User & Admin can view)
app.get('/api/bookings', requireAuth, async (req, res) => {
  try {
    const { search, foStatus, roomType, payment, dateStart, dateEnd } = req.query;
    const dateRangeError = validateDateRange(dateStart, dateEnd);
    if (dateRangeError) return res.status(400).json({ error: dateRangeError });

    let bookings = await sheetGetAll();

    if (search) {
      const query = search.toLowerCase();
      bookings = bookings.filter(b =>
        (b.guestName && b.guestName.toLowerCase().includes(query)) ||
        (b.roomNo && b.roomNo.toString().toLowerCase().includes(query)) ||
        (b.phone && b.phone.includes(query)) ||
        (b.email && b.email.toLowerCase().includes(query)) ||
        (b.idNumber && b.idNumber.includes(query))
      );
    }

    if (foStatus && foStatus !== 'all') {
      bookings = bookings.filter(b => b.foStatus === foStatus);
    }

    if (roomType && roomType !== 'all') {
      bookings = bookings.filter(b => b.roomType === roomType);
    }

    if (payment && payment !== 'all') {
      bookings = bookings.filter(b => b.payment === payment);
    }

    bookings = filterBookingsByArrivalRange(bookings, dateStart, dateEnd);

    // Sort by arrival date descending
    bookings.sort((a, b) => new Date(b.arrivalDate || 0) - new Date(a.arrivalDate || 0));

    res.json(bookings);
  } catch (err) {
    sendSheetError(res, 'Gagal mengambil data dari Google Sheet', err);
  }
});

// GET /api/bookings/:id - Single booking (find by id from SheetDB)
app.get('/api/bookings/:id', requireAuth, async (req, res) => {
  try {
    const bookings = await sheetGetAll();
    const booking = bookings.find(b => b.id === req.params.id);
    if (!booking) {
      return res.status(404).json({ error: 'Data reservasi tidak ditemukan' });
    }
    res.json(booking);
  } catch (err) {
    sendSheetError(res, 'Gagal mengambil data', err);
  }
});

// POST /api/bookings - Create new check-in → writes to SheetDB (User & Admin)
app.post('/api/bookings', requireAuth, async (req, res) => {
  const body = req.body;

  if (!body.guestName || !body.roomType) {
    return res.status(400).json({ error: 'Nama tamu dan tipe kamar wajib diisi.' });
  }

  const roomValidation = validateRoomType(body.roomNo, body.roomType);
  if (roomValidation.error) {
    return res.status(400).json({ error: roomValidation.error });
  }

  const price = Number(body.price) > 0
    ? Number(body.price)
    : calculateStayPrice(roomValidation.roomType, body.arrivalDate, body.departureDate);
  const payment = validatePaymentAmounts({ ...body, price });
  if (payment.error) return res.status(400).json({ error: payment.error });
  if (body.dpProofUpload && payment.dpAmount <= 0) {
    return res.status(400).json({ error: 'Bukti pembayaran hanya dapat diunggah jika nominal DP lebih dari nol.' });
  }

  let uploadedProofId = '';
  const newBooking = {
    id: `BK-TEMP-${Date.now()}`,
    roomNo:       body.roomNo || '-',
    roomType:     roomValidation.roomType || 'Superior',
    foStatus:     body.foStatus || 'In-House',
    arrivalDate:  body.arrivalDate || new Date().toISOString().split('T')[0],
    arrivalTime:  body.arrivalTime || '14:00',
    departureDate: body.departureDate || '',
    departureTime: body.departureTime || '12:00',
    guestName:    body.guestName,
    pax:          Number(body.pax) || 1,
    price,
    payment:      body.payment || 'Cash',
    dpAmount:     payment.dpAmount,
    dpMethod:     payment.dpMethod,
    dpProofId:    '',
    checkinPaid:  payment.checkinPaid,
    ...getPaymentSummary(price, payment.dpAmount, payment.checkinPaid),
    remark:       body.remark || '',
    phone:        body.phone || '',
    idType:       body.idType || 'KTP',
    idNumber:     body.idNumber || '',
    address:      body.address || '',
    email:        body.email || '',
    createdAt:    new Date().toISOString(),
    _source:      'sheetdb',
  };

  try {
    if (body.dpProofUpload) {
      uploadedProofId = await savePaymentProof(body.dpProofUpload);
      newBooking.dpProofId = uploadedProofId;
    }
    await sheetCreate(newBooking);

    const actor = getReqUser(req);
    logActivity(
      actor.username,
      actor.name,
      actor.role,
      'CREATE_BOOKING',
      `Check-in baru oleh ${actor.name} (${actor.role}): Tamu "${newBooking.guestName}", Kamar ${newBooking.roomNo} → disimpan ke Google Sheet`
    );

    res.status(201).json({ success: true, booking: newBooking });
  } catch (err) {
    if (uploadedProofId) await deletePaymentProof(uploadedProofId);
    sendSheetError(res, 'Gagal menyimpan ke Google Sheet', err);
  }
});

// PUT /api/bookings/:id - Update booking in SheetDB by Timestamp key (User & Admin)
app.put('/api/bookings/:id', requireAuth, async (req, res) => {
  let uploadedProofId = '';
  try {
    let timestamp = req.body._sheetTimestamp;
    let sheetRows = sheetRowsCache || [];
    let existing;
    let reference;

    if (typeof timestamp === 'string' && timestamp) {
      const idParts = req.params.id.match(/^SH-(\d+)-(\d+)$/);
      if (!idParts || idParts[1] !== timestamp.replace(/[^0-9]/g, '').slice(0, 14)) {
        return res.status(400).json({ error: 'Referensi reservasi tidak valid. Muat ulang dashboard lalu coba lagi.' });
      }

      const rowIndex = Number(idParts[2]);
      const sheetRow = sheetRows[rowIndex];
      if (sheetRow && String(sheetRow['Timestamp'] || '') !== timestamp) {
        return res.status(409).json({ error: 'Data reservasi berubah. Muat ulang dashboard sebelum menyimpan.' });
      }
      if (sheetRow) existing = sheetRowToBooking(sheetRow, rowIndex, sheetRows);
      reference = { column: 'Timestamp', value: timestamp };
    } else {
      sheetRows = await sheetGetRows();
      const idParts = req.params.id.match(/^SH-\d+-(\d+)$/);
      if (!idParts) {
        return res.status(400).json({ error: 'Referensi reservasi tidak valid. Muat ulang dashboard lalu coba lagi.' });
      }
      const rowIndex = Number(idParts[1]);
      const row = sheetRows[rowIndex];
      existing = row ? sheetRowToBooking(row, rowIndex, sheetRows) : null;
      if (!existing) {
        return res.status(404).json({ error: 'Data reservasi tidak ditemukan di Google Sheet' });
      }
      timestamp = existing._sheetTimestamp;
      reference = await resolveSheetReference(req.params.id, timestamp, sheetRows);
      if (!reference) {
        return res.status(409).json({ error: 'Referensi reservasi berubah. Muat ulang dashboard lalu coba lagi.' });
      }
    }

    const roomNo = req.body.roomNo !== undefined ? req.body.roomNo : (existing?.roomNo || '-');
    const roomType = req.body.roomType !== undefined ? req.body.roomType : (existing?.roomType || '');
    const roomValidation = validateRoomType(roomNo, roomType);
    if (roomValidation.error) {
      return res.status(400).json({ error: roomValidation.error });
    }

    const payment = validatePaymentAmounts(req.body, existing);
    if (payment.error) return res.status(400).json({ error: payment.error });
    if (req.body.dpProofUpload && payment.dpAmount <= 0) {
      return res.status(400).json({ error: 'Bukti pembayaran hanya dapat diunggah jika nominal DP lebih dari nol.' });
    }

    if (req.body.dpProofUpload) uploadedProofId = await savePaymentProof(req.body.dpProofUpload);
    const updated = {
      ...(existing || {}),
      ...req.body,
      id: req.params.id,
      _sheetTimestamp: timestamp,
      _sheetLookupColumn: reference.column === 'Timestamp' ? undefined : reference.column,
      _sheetLookupValue: reference.column === 'Timestamp' ? undefined : reference.value,
      roomNo,
      roomType: roomValidation.roomType,
      pax:   req.body.pax   !== undefined ? Number(req.body.pax)   : (existing?.pax || 1),
      price: payment.price,
      dpAmount: payment.dpAmount,
      dpMethod: payment.dpMethod,
      dpProofId: uploadedProofId || existing?.dpProofId || '',
      checkinPaid: payment.checkinPaid,
      ...getPaymentSummary(payment.price, payment.dpAmount, payment.checkinPaid),
      updatedAt: new Date().toISOString(),
    };

    const updateResult = await sheetUpdate(reference, updated, sheetRows);
    const proofCleanupFailed = uploadedProofId && existing?.dpProofId
      ? !await deletePaymentProof(existing.dpProofId)
      : false;

    const actor = getReqUser(req);
    logActivity(
      actor.username,
      actor.name,
      actor.role,
      'EDIT_BOOKING',
      `Edit data reservasi ${updated.id} (${updated.guestName}, Kamar ${updated.roomNo}) oleh ${actor.name} → Google Sheet diperbarui`
    );

    res.json({
      success: true,
      booking: updated,
      updatedRows: updateResult.updatedRows,
      warning: [
        updateResult.updatedRows > 1
          ? `${updateResult.updatedRows} baris duplikat identik ikut diperbarui.`
          : '',
        proofCleanupFailed ? 'Bukti lama tidak dapat dihapus dari penyimpanan server.' : '',
      ].filter(Boolean).join(' ') || undefined,
    });
  } catch (err) {
    if (uploadedProofId) await deletePaymentProof(uploadedProofId);
    sendSheetError(res, 'Gagal memperbarui data di Google Sheet', err);
  }
});

// POST /api/bookings/:id/checkout - Quick Checkout → update row in SheetDB
app.post('/api/bookings/:id/checkout', requireAuth, async (req, res) => {
  try {
    const reference = await resolveSheetReference(req.params.id, req.body._sheetTimestamp);
    if (!reference) {
      return res.status(400).json({ error: 'Referensi reservasi tidak valid. Muat ulang dashboard lalu coba lagi.' });
    }

    const booking = req.body.booking && req.body.booking.id === req.params.id
      ? req.body.booking
      : { id: req.params.id, _sheetTimestamp: req.body._sheetTimestamp || '' };
    booking._sheetTimestamp = reference.column === 'Timestamp' ? reference.value : '';
    booking._sheetLookupColumn = reference.column === 'Timestamp' ? undefined : reference.column;
    booking._sheetLookupValue = reference.column === 'Timestamp' ? undefined : reference.value;
    const now = new Date();
    booking.foStatus = 'Checked Out';
    booking.departureDate = now.toISOString().split('T')[0];
    booking.departureTime = now.toTimeString().split(' ')[0].substring(0, 5);
    booking.updatedAt = now.toISOString();

    const updateResult = await sheetUpdate(reference, booking);

    const actor = getReqUser(req);
    logActivity(
      actor.username,
      actor.name,
      actor.role,
      'CHECKOUT',
      `Tamu "${booking.guestName}" (Kamar ${booking.roomNo}) berhasil di-Check Out oleh ${actor.name} → Google Sheet diperbarui`
    );

    res.json({
      success: true,
      message: 'Tamu berhasil Check-Out',
      booking,
      updatedRows: updateResult.updatedRows,
      warning: updateResult.updatedRows > 1
        ? `${updateResult.updatedRows} baris duplikat identik ikut diperbarui.`
        : undefined,
    });
  } catch (err) {
    sendSheetError(res, 'Gagal update checkout di Google Sheet', err);
  }
});

// DELETE /api/bookings/:id - STRICT: ONLY ADMIN CAN DELETE! USER CANNOT DELETE!
app.delete('/api/bookings/:id', requireAuth, async (req, res) => {
  if (req.authUser.role !== 'admin') {
    return res.status(403).json({
      error: 'Akses Ditolak: User biasa hanya memiliki akses Melihat & Mengedit. Hanya Administrator yang berhak menghapus data reservasi.'
    });
  }

  try {
    const reference = await resolveSheetReference(req.params.id, req.body._sheetTimestamp);
    if (!reference) {
      return res.status(400).json({ error: 'Referensi reservasi tidak valid. Muat ulang dashboard lalu coba lagi.' });
    }

    const item = (await sheetGetAll()).find(booking => booking.id === req.params.id) ||
      { id: req.params.id, guestName: '', roomNo: '-' };
    await sheetDelete(reference);
    const proofCleanupFailed = item.dpProofId ? !await deletePaymentProof(item.dpProofId) : false;

    const actor = getReqUser(req);
    logActivity(
      actor.username,
      actor.name,
      'admin',
      'DELETE_BOOKING',
      `Admin ${actor.name} menghapus data reservasi ${item.id} (${item.guestName}, Kamar ${item.roomNo}) dari Google Sheet`
    );

    res.json({
      success: true,
      message: 'Data reservasi berhasil dihapus dari Google Sheet',
      warning: proofCleanupFailed ? 'Bukti pembayaran tidak dapat dihapus dari penyimpanan server.' : undefined,
    });
  } catch (err) {
    sendSheetError(res, 'Gagal menghapus data dari Google Sheet', err);
  }
});

// GET /api/export/csv - Export CSV from SheetDB data
app.get('/api/export/csv', requireAuth, async (req, res) => {
  try {
    const { dateStart, dateEnd } = req.query;
    const dateRangeError = validateDateRange(dateStart, dateEnd);
    if (dateRangeError) return res.status(400).json({ error: dateRangeError });

    const bookings = filterBookingsByArrivalRange(await sheetGetAll(), dateStart, dateEnd);
    const now = new Date();
    const dateFormatted = `${String(now.getDate()).padStart(2, '0')}/${String(now.getMonth() + 1).padStart(2, '0')}/${now.getFullYear()}`;
    const reportPeriod = dateStart || dateEnd
      ? `${dateStart || 'awal'}_sampai_${dateEnd || 'akhir'}`
      : 'semua_tanggal';
    
    let csv = 'FALLINDA HOTEL,,,,,,,,,,,,,,,,\r\n';
    csv += 'INHOUSE REPORTED,,,,,,,,,,,,,,,,\r\n';
    csv += `Date :,${dateFormatted},,Time :,${now.getHours().toString().padStart(2, '0')}.${now.getMinutes().toString().padStart(2, '0')} WIB,,,,,,,,,,,,\r\n`;
    csv += `Periode Arrival :,${dateStart || 'Awal Data'},,sampai :,${dateEnd || 'Akhir Data'}\r\n`;
    csv += 'No,Room No,Room Type,F.O. Status,Arrival Date,Departure Date,Guest Name,Pax,Price,Payment,Remark,No HP / Wa,ID Type,ID Number,Alamat,Email\r\n';

    bookings.forEach((b, index) => {
      const row = [
        index + 1,
        `"${b.roomNo || ''}"`,
        `"${b.roomType || ''}"`,
        `"${b.foStatus || ''}"`,
        `"${b.arrivalDate || ''}"`,
        `"${b.departureDate || ''}"`,
        `"${b.guestName || ''}"`,
        b.pax || 1,
        b.price || 0,
        `"${b.payment || ''}"`,
        `"${(b.remark || '').replace(/"/g, '""')}"`,
        `"${b.phone || ''}"`,
        `"${b.idType || ''}"`,
        `"${b.idNumber || ''}"`,
        `"${(b.address || '').replace(/"/g, '""')}"`,
        `"${b.email || ''}"`
      ];
      csv += row.join(',') + '\r\n';
    });

    res.header('Content-Type', 'text/csv; charset=utf-8');
    res.attachment(`Inhouse_Report_Fallinda_${reportPeriod}_${dateFormatted.replace(/\//g, '-')}.csv`);
    res.send(csv);
  } catch (err) {
    res.status(500).json({ error: 'Gagal export CSV: ' + err.message });
  }
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`=======================================================`);
    console.log(`🏨 FALLINDA HOTEL - Backend Dashboard with RBAC & Auth is running!`);
    console.log(`🌐 Local URL: http://localhost:${PORT}`);
    console.log(`📁 Inhouse Data: ${DATA_FILE}`);
    console.log(`👥 Users Data: ${USERS_FILE}`);
    console.log(`📜 Activity Logs: ${LOGS_FILE}`);
    console.log(`=======================================================`);
  });
}

module.exports = app;
