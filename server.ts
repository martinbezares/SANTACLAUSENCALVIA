import express, { Request, Response } from 'express';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import dotenv from 'dotenv';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = Number(process.env.PORT) || 3000;

app.use(express.json({ limit: '50kb' }));
app.use(express.urlencoded({ extended: true }));

function cleanStr(val: unknown, maxLen = 300): string {
  if (typeof val !== 'string') return '';
  return val.replace(/^["']|["']$/g, '').trim().slice(0, maxLen);
}

const VALID_DATE_KEYS = new Set([
  '2026-12-06',
  '2026-12-20',
  '2026-12-21',
  '2026-12-22',
  '2026-12-23',
  '2026-12-24',
]);

const MAX_VISITS_PER_DAY = 7;

interface StoredBooking {
  id: string;
  code: string;
  fullName: string;
  phone: string;
  email: string;
  dateKey: string;
  dateLabel: string;
  timeSlot: string;
  preferredTimeWindow?: 'early_evening' | 'evening';
  zone: string;
  address: string;
  kidsInfo: string;
  notes?: string;
  packageId: string;
  packageName: string;
  price: number;
  createdAt: string;
  isExpress?: boolean;
  status: 'solicitud' | 'confirmada';
  routeOrder?: number;
  paymentMethod: string;
}

// Static server-side persistence file (no user input in path)
const DATA_DIR = path.resolve(__dirname, 'data');
const BOOKINGS_FILE = path.resolve(DATA_DIR, 'bookings.json');

function loadBookings(): StoredBooking[] {
  try {
    if (!fs.existsSync(BOOKINGS_FILE)) return [];
    const raw = fs.readFileSync(BOOKINGS_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveBookings(list: StoredBooking[]): void {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    fs.writeFileSync(BOOKINGS_FILE, JSON.stringify(list, null, 2), 'utf8');
  } catch (err) {
    console.error('Error saving bookings:', err);
  }
}

// --- Server-Side Access Gate for Reservations Panel ---
const TOKEN_SIGNING_SECRET = cleanStr(process.env.SESSION_SECRET, 256) || crypto.randomBytes(32).toString('hex');
const TOKEN_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours

// Optional first-run fallback hash in memory only if BOOKINGS_ACCESS_CODE is unset in env
let claimedFallbackHash: { salt: string; hash: string } | null = null;

// Simple in-memory sliding-window rate limiters
const verifyAttempts = new Map<string, number[]>();
const submitAttempts = new Map<string, number[]>();

function checkRateLimit(bucket: Map<string, number[]>, ip: string, maxReq: number, windowMs: number): boolean {
  const now = Date.now();
  const prev = (bucket.get(ip) || []).filter((ts) => now - ts < windowMs);
  if (prev.length >= maxReq) {
    bucket.set(ip, prev);
    return false;
  }
  prev.push(now);
  bucket.set(ip, prev);
  return true;
}

function sha256Buf(str: string): Buffer {
  return crypto.createHash('sha256').update(str, 'utf8').digest();
}

function verifyAccessCode(submitted: string): boolean {
  const normalizedSubmitted = submitted.trim().toLowerCase();
  const envCode = cleanStr(process.env.BOOKINGS_ACCESS_CODE, 128).toLowerCase();
  if (envCode) {
    return crypto.timingSafeEqual(sha256Buf(normalizedSubmitted), sha256Buf(envCode));
  }
  if (claimedFallbackHash) {
    const derived = crypto.scryptSync(normalizedSubmitted, claimedFallbackHash.salt, 64);
    const stored = Buffer.from(claimedFallbackHash.hash, 'hex');
    if (derived.length !== stored.length) return false;
    return crypto.timingSafeEqual(derived, stored);
  }
  return false;
}

function issueAccessToken(): string {
  const payload = JSON.stringify({
    scope: 'bookings_admin',
    exp: Date.now() + TOKEN_TTL_MS,
    nonce: crypto.randomBytes(12).toString('hex'),
  });
  const encoded = Buffer.from(payload, 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SIGNING_SECRET).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyAccessToken(token: string): boolean {
  if (!token || !token.includes('.')) return false;
  const [encoded, sig] = token.split('.');
  if (!encoded || !sig) return false;
  const expectedSig = crypto.createHmac('sha256', TOKEN_SIGNING_SECRET).update(encoded).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return false;
  }
  try {
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    return parsed.scope === 'bookings_admin' && typeof parsed.exp === 'number' && parsed.exp > Date.now();
  } catch {
    return false;
  }
}

function requireAdminToken(req: Request, res: Response): boolean {
  const authHeader = req.get('authorization') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!verifyAccessToken(token)) {
    res.status(401).json({ error: 'Unauthorized' });
    return false;
  }
  return true;
}

function computeConfirmedCounts(list: StoredBooking[]): Record<string, number> {
  const counts: Record<string, number> = {
    '2026-12-06': 0,
    '2026-12-20': 0,
    '2026-12-21': 0,
    '2026-12-22': 0,
    '2026-12-23': 0,
    '2026-12-24': 0,
  };
  for (const b of list) {
    if (b.status === 'confirmada' && b.dateKey in counts) {
      counts[b.dateKey] += 1;
    }
  }
  return counts;
}

/**
 * GET /api/booked-counts
 * Returns confirmed booking counts per visit date (max 7 visits per day)
 */
app.get('/api/booked-counts', (_req: Request, res: Response) => {
  const counts = computeConfirmedCounts(loadBookings());
  return res.json({ counts, source: 'server' });
});

/**
 * POST /api/bookings
 * Records a new customer booking request (status: 'solicitud' until confirmed via WhatsApp & paid via Bizum)
 */
app.post('/api/bookings', (req: Request, res: Response) => {
  const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
  if (!checkRateLimit(submitAttempts, clientIp, 20, 10 * 60 * 1000)) {
    return res.status(429).json({ error: 'Demasiadas solicitudes. Inténtalo en unos minutos.' });
  }

  const body = req.body || {};
  const dateKey = cleanStr(body.dateKey, 20);
  const fullName = cleanStr(body.fullName, 120);
  const phone = cleanStr(body.phone, 40);
  const email = cleanStr(body.email, 120);
  const zone = cleanStr(body.zone, 120);
  const address = cleanStr(body.address, 250);
  const kidsInfo = cleanStr(body.kidsInfo, 250);

  if (!VALID_DATE_KEYS.has(dateKey) || !fullName || !phone || !address || !kidsInfo) {
    return res.status(400).json({ error: 'Faltan datos obligatorios para registrar la solicitud.' });
  }

  const bookings = loadBookings();
  const counts = computeConfirmedCounts(bookings);
  if ((counts[dateKey] || 0) >= MAX_VISITS_PER_DAY) {
    return res.status(409).json({ error: 'Agenda llena para esta fecha.' });
  }

  const preferredTimeWindow =
    body.preferredTimeWindow === 'evening' ? 'evening' : 'early_evening';

  const newBooking: StoredBooking = {
    id: cleanStr(body.id, 64) || `req_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
    code: cleanStr(body.code, 40) || `SANTA-REQ-#${Math.floor(100 + Math.random() * 900)}`,
    fullName,
    phone,
    email,
    dateKey,
    dateLabel: cleanStr(body.dateLabel, 160) || dateKey,
    timeSlot: cleanStr(body.timeSlot, 120) || '17:00–19:00',
    preferredTimeWindow,
    zone: zone || 'Calvià',
    address,
    kidsInfo,
    notes: cleanStr(body.notes, 500),
    packageId: cleanStr(body.packageId, 60) || 'santa-elfo-20-22',
    packageName: cleanStr(body.packageName, 120) || 'Visita Mágica de Santa y su Elfo',
    price: Number(body.price) || 79,
    createdAt: new Date().toISOString(),
    isExpress: false,
    status: 'solicitud',
    routeOrder: typeof body.routeOrder === 'number' ? body.routeOrder : 99,
    paymentMethod: 'Bizum (+34 661 532 237) · Tras confirmar por WhatsApp',
  };

  bookings.unshift(newBooking);
  saveBookings(bookings);

  return res.status(201).json({ ok: true, id: newBooking.id, code: newBooking.code });
});

app.get('/api/bookings-access/status', (_req: Request, res: Response) => {
  const envConfigured = Boolean(cleanStr(process.env.BOOKINGS_ACCESS_CODE, 128));
  res.json({
    configured: envConfigured || Boolean(claimedFallbackHash),
  });
});

app.post('/api/bookings-access/setup', (req: Request, res: Response) => {
  if (cleanStr(process.env.BOOKINGS_ACCESS_CODE, 128) || claimedFallbackHash) {
    return res.status(403).json({ error: 'Access code is already configured.' });
  }
  const newCode = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
  if (newCode.length < 4 || newCode.length > 64) {
    return res.status(400).json({ error: 'Code must be between 4 and 64 characters.' });
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(newCode.toLowerCase(), salt, 64).toString('hex');
  claimedFallbackHash = { salt, hash };
  return res.json({ ok: true, token: issueAccessToken() });
});

app.post('/api/bookings-access/verify', (req: Request, res: Response) => {
  const clientIp = req.ip || req.socket.remoteAddress || 'unknown';
  if (!checkRateLimit(verifyAttempts, clientIp, 15, 10 * 60 * 1000)) {
    return res.status(429).json({ ok: false, error: 'Demasiados intentos. Inténtalo en unos minutos.' });
  }

  const submitted = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
  if (!submitted) {
    return res.status(400).json({ ok: false, error: 'Introduce el código de acceso.' });
  }

  if (!verifyAccessCode(submitted)) {
    return res.status(401).json({ ok: false, error: 'Código incorrecto.' });
  }

  return res.json({ ok: true, token: issueAccessToken() });
});

app.get('/api/bookings-access/records', (req: Request, res: Response) => {
  if (!requireAdminToken(req, res)) return;
  const bookings = loadBookings();
  return res.json({ bookings, counts: computeConfirmedCounts(bookings) });
});

app.patch('/api/bookings-access/records/:id', (req: Request, res: Response) => {
  if (!requireAdminToken(req, res)) return;
  const targetId = cleanStr(req.params.id, 80);
  const nextStatus = req.body?.status === 'confirmada' ? 'confirmada' : 'solicitud';

  const bookings = loadBookings();
  const idx = bookings.findIndex((b) => b.id === targetId || b.code === targetId);
  if (idx === -1) {
    return res.status(404).json({ error: 'Reserva no encontrada.' });
  }

  bookings[idx] = {
    ...bookings[idx],
    status: nextStatus,
  };
  saveBookings(bookings);

  return res.json({
    ok: true,
    booking: bookings[idx],
    counts: computeConfirmedCounts(bookings),
  });
});

app.delete('/api/bookings-access/records/:id', (req: Request, res: Response) => {
  if (!requireAdminToken(req, res)) return;
  const targetId = cleanStr(req.params.id, 80);
  const bookings = loadBookings();
  const next = bookings.filter((b) => b.id !== targetId && b.code !== targetId);
  saveBookings(next);
  return res.json({ ok: true, counts: computeConfirmedCounts(next) });
});

// Health check endpoint
app.get('/api/health', (_req: Request, res: Response) => {
  res.json({ status: 'ok', paymentMethod: 'bizum_after_whatsapp' });
});

async function startServer() {
  if (process.env.NODE_ENV === 'production') {
    app.use(express.static(path.resolve(__dirname, 'dist')));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.resolve(__dirname, 'dist', 'index.html'));
    });
  } else {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running at http://0.0.0.0:${PORT}`);
  });
}

startServer();
