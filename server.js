const express = require('express');
const fs = require('node:fs');
const path = require('path');
const crypto = require('node:crypto');
const morgan = require('morgan');
const dotenv = require('dotenv');
const multer = require('multer');

dotenv.config();

const { handleUpload } = require('@vercel/blob/client');
const { connectDB, disconnectDB, mongoose } = require('./config/db');
const { Shipment, TIMELINE_EVENTS } = require('./models/shipment');
const { SiteSettings } = require('./models/site-settings');

const app = express();
const PORT = process.env.PORT || 3000;
const SHIPMENT_STATUSES = TIMELINE_EVENTS;
const UPLOAD_DIRECTORY = path.join(__dirname, 'public', 'uploads');
const ADMIN_SESSION_COOKIE = 'shoptrack_admin';
const ADMIN_SESSION_MAX_AGE_SECONDS = 8 * 60 * 60;
const DEFAULT_SITE_SETTINGS = Object.freeze({
  siteName: 'ShopTrack',
  contactEmail: 'support@shoptrack.com',
  smartsuppCode: '',
});
const SITE_SETTINGS_CACHE_MS = 5000;
const UPLOAD_TYPES = {
  photo: {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
  },
  video: {
    'video/mp4': '.mp4',
    'video/webm': '.webm',
    'video/quicktime': '.mov',
  },
};
const GEOCODER_USER_AGENT = process.env.GEOCODER_USER_AGENT || 'ShippingByN/1.0';
const GEOCODE_CACHE = new Map();
let geocodeQueue = Promise.resolve();
let lastGeocodeRequestAt = 0;
let cachedSiteSettings = { ...DEFAULT_SITE_SETTINGS };
let siteSettingsCacheExpiresAt = 0;
let lastSiteSettingsUnavailableWarningAt = 0;

class AdminFormError extends Error {}

const proofUpload = multer({
  storage: multer.diskStorage({
    destination(req, file, callback) {
      fs.mkdir(UPLOAD_DIRECTORY, { recursive: true }, (err) => callback(err, UPLOAD_DIRECTORY));
    },
    filename(req, file, callback) {
      const extension = UPLOAD_TYPES[file.fieldname][file.mimetype];
      callback(null, `${crypto.randomBytes(16).toString('hex')}${extension}`);
    },
  }),
  limits: {
    files: 2,
    fileSize: 100 * 1024 * 1024,
    fields: 80,
    fieldSize: 64 * 1024,
  },
  fileFilter(req, file, callback) {
    if (!UPLOAD_TYPES[file.fieldname]?.[file.mimetype]) {
      return callback(new AdminFormError('Choose a supported photo or video format.'));
    }
    callback(null, true);
  },
}).fields([
  { name: 'photo', maxCount: 1 },
  { name: 'video', maxCount: 1 },
]);

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.locals.siteSettings = cachedSiteSettings;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static(path.join(__dirname, 'public')));
app.use(morgan('dev'));
app.use(async (req, res, next) => {
  res.locals.siteSettings = cachedSiteSettings;
  if (req.path.startsWith('/api/')) return next();
  try {
    res.locals.siteSettings = await loadSiteSettings();
    next();
  } catch (err) {
    next(err);
  }
});

function requireDatabase(req, res, next) {
  if (mongoose.connection.readyState !== 1) {
    return res.status(503).render('500', { title: 'Database Unavailable' });
  }
  next();
}

function safeStringEquals(left, right) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length
    && crypto.timingSafeEqual(leftBuffer, rightBuffer);
}

function adminAuthConfigured() {
  return Boolean(
    process.env.ADMIN_EMAIL
    && process.env.ADMIN_PASSWORD
    && process.env.ADMIN_SESSION_SECRET
    && process.env.ADMIN_SESSION_SECRET.length >= 32
  );
}

function adminSessionSignature(expiresAt) {
  return crypto.createHmac('sha256', process.env.ADMIN_SESSION_SECRET)
    .update(`${expiresAt}:${process.env.ADMIN_EMAIL}:${process.env.ADMIN_PASSWORD}`)
    .digest('base64url');
}

function isAdminAuthenticated(req) {
  if (!adminAuthConfigured()) return false;
  const cookiePrefix = `${ADMIN_SESSION_COOKIE}=`;
  const cookie = (req.headers.cookie || '')
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(cookiePrefix));
  if (!cookie) return false;

  let token;
  try {
    token = decodeURIComponent(cookie.slice(cookiePrefix.length));
  } catch {
    return false;
  }
  const [expiresAtText, signature, extra] = token.split('.');
  const expiresAt = Number(expiresAtText);
  if (extra !== undefined || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()) {
    return false;
  }
  return safeStringEquals(signature || '', adminSessionSignature(expiresAtText));
}

function requireAdmin(req, res, next) {
  if (isAdminAuthenticated(req)) return next();
  res.redirect('/admin/login');
}

function readText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function updateSiteSettingsCache(settings) {
  cachedSiteSettings = {
    siteName: settings?.siteName || DEFAULT_SITE_SETTINGS.siteName,
    contactEmail: settings?.contactEmail || DEFAULT_SITE_SETTINGS.contactEmail,
    smartsuppCode: settings?.smartsuppCode || '',
  };
  app.locals.siteSettings = cachedSiteSettings;
  siteSettingsCacheExpiresAt = Date.now() + SITE_SETTINGS_CACHE_MS;
  return cachedSiteSettings;
}

async function loadSiteSettings() {
  if (Date.now() < siteSettingsCacheExpiresAt) return cachedSiteSettings;
  if (mongoose.connection.readyState !== 1) {
    if (Date.now() - lastSiteSettingsUnavailableWarningAt > 60_000) {
      console.warn('MongoDB is disconnected; using cached/default site settings.');
      lastSiteSettingsUnavailableWarningAt = Date.now();
    }
    return cachedSiteSettings;
  }
  const settings = await SiteSettings.findById('global').lean();
  return updateSiteSettingsCache(settings);
}

function siteSettingsFromForm(body) {
  const siteName = readText(body.siteName);
  const contactEmail = readText(body.contactEmail).toLowerCase();
  const smartsuppCode = typeof body.smartsuppCode === 'string' ? body.smartsuppCode.trim() : '';
  if (!siteName || siteName.length > 80) {
    throw new AdminFormError('Site name is required and must be 80 characters or fewer.');
  }
  if (contactEmail.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contactEmail)) {
    throw new AdminFormError('Enter a valid contact email address.');
  }
  if (smartsuppCode.length > 10000) {
    throw new AdminFormError('Smartsupp embed code must be 10,000 characters or fewer.');
  }
  return { siteName, contactEmail, smartsuppCode };
}

function readNumber(value, label, options = {}) {
  const text = readText(value);
  if (!text) return undefined;

  const number = Number(text);
  if (!Number.isFinite(number)
    || (options.integer && !Number.isInteger(number))
    || (options.min !== undefined && number < options.min)
    || (options.max !== undefined && number > options.max)) {
    throw new AdminFormError(`${label} is invalid.`);
  }
  return number;
}

function readCoordinates(source, label) {
  const longitudeText = readText(source.longitude);
  const latitudeText = readText(source.latitude);
  if (!longitudeText && !latitudeText) return undefined;
  if (!longitudeText || !latitudeText) {
    throw new AdminFormError(`${label} requires both longitude and latitude.`);
  }

  const longitude = readNumber(longitudeText, `${label} longitude`);
  const latitude = readNumber(latitudeText, `${label} latitude`);
  if (longitude < -180 || longitude > 180 || latitude < -90 || latitude > 90) {
    throw new AdminFormError(`${label} coordinates are out of range.`);
  }
  return [longitude, latitude];
}

function readEventTimestamp(body) {
  const localValue = readText(body.eventTimestamp);
  const utcValue = readText(body.eventTimestampUtc);
  const match = localValue.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (localValue && !match) {
    throw new AdminFormError('Update time is invalid.');
  }
  if (match) {
    const [, year, month, day, hour, minute, second = '0'] = match;
    const check = new Date(Date.UTC(
      Number(year),
      Number(month) - 1,
      Number(day),
      Number(hour),
      Number(minute),
      Number(second)
    ));
    if (check.getUTCFullYear() !== Number(year)
      || check.getUTCMonth() !== Number(month) - 1
      || check.getUTCDate() !== Number(day)
      || check.getUTCHours() !== Number(hour)
      || check.getUTCMinutes() !== Number(minute)
      || check.getUTCSeconds() !== Number(second)) {
      throw new AdminFormError('Update time is invalid.');
    }
  }
  if (utcValue) {
    const timestamp = new Date(utcValue);
    if (Number.isNaN(timestamp.getTime()) || timestamp.toISOString() !== utcValue) {
      throw new AdminFormError('Update time is invalid.');
    }
    return timestamp;
  }
  if (!localValue) return undefined;
  const timestamp = new Date(localValue);
  if (Number.isNaN(timestamp.getTime())) {
    throw new AdminFormError('Update time is invalid.');
  }
  return timestamp;
}

async function geocodeLocation(query) {
  const normalizedQuery = readText(query).replace(/\s+/g, ' ');
  if (!normalizedQuery) return undefined;
  const cacheKey = normalizedQuery.toLowerCase();
  if (GEOCODE_CACHE.has(cacheKey)) return GEOCODE_CACHE.get(cacheKey);

  const request = geocodeQueue.then(async () => {
    if (GEOCODE_CACHE.has(cacheKey)) return GEOCODE_CACHE.get(cacheKey);

    const delay = Math.max(0, 1000 - (Date.now() - lastGeocodeRequestAt));
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    lastGeocodeRequestAt = Date.now();

    const url = new URL('https://nominatim.openstreetmap.org/search');
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('limit', '1');
    url.searchParams.set('q', normalizedQuery);

    let coordinates;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const response = await fetch(url, {
        headers: {
          'User-Agent': GEOCODER_USER_AGENT,
          'Accept-Language': 'en',
        },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`Geocoder responded with status ${response.status}`);
      const results = await response.json();
      if (Array.isArray(results) && results.length > 0) {
        const latitude = Number(results[0].lat);
        const longitude = Number(results[0].lon);
        if (Number.isFinite(latitude) && Number.isFinite(longitude)
          && latitude >= -90 && latitude <= 90 && longitude >= -180 && longitude <= 180) {
          coordinates = [longitude, latitude];
        }
      }
    } catch (err) {
      console.error('Location lookup failed:', err.message);
    } finally {
      clearTimeout(timeout);
    }

    GEOCODE_CACHE.set(cacheKey, coordinates);
    return coordinates;
  });
  geocodeQueue = request.then(() => undefined, () => undefined);
  return request;
}

async function addressFromForm(body, key) {
  const source = body[key] || {};
  let coordinates = readCoordinates(source, `${key} location`);
  if (!coordinates && key === 'receiver') {
    coordinates = await geocodeLocation(
      [source.city, source.state, source.country].map(readText).filter(Boolean).join(', ')
    );
  }
  return {
    name: source.name,
    company: source.company,
    address1: source.address1,
    address2: source.address2,
    city: source.city,
    state: source.state,
    postalCode: source.postalCode,
    country: source.country,
    phone: source.phone,
    email: source.email,
    location: {
      type: 'Point',
      ...(coordinates ? { coordinates } : {}),
    },
  };
}

async function shipmentFromForm(body) {
  const status = readText(body.status) || 'Pending';
  if (!SHIPMENT_STATUSES.includes(status)) {
    throw new AdminFormError('Choose a valid shipment status.');
  }

  const productName = readText(body.product && body.product.name);
  const productQuantity = readNumber(body.product && body.product.quantity, 'Product quantity', {
    integer: true,
    min: 1,
  });
  const productWeight = readNumber(body.product && body.product.weightKg, 'Product weight', { min: 0 });
  const currentLocation = body.currentLocation || {};
  let currentCoordinates = readCoordinates(currentLocation, 'Current location');
  if (!currentCoordinates) currentCoordinates = await geocodeLocation(currentLocation.name);
  const sender = await addressFromForm(body, 'sender');
  const receiver = await addressFromForm(body, 'receiver');

  return {
    trackingCode: readText(body.trackingCode).toUpperCase(),
    status,
    carrier: readText(body.carrier),
    serviceLevel: readText(body.serviceLevel),
    waybill: readText(body.waybill),
    description: readText(body.description),
    sender,
    receiver,
    products: productName ? [{
      name: productName,
      description: readText(body.product.description),
      quantity: productQuantity || 1,
      weightKg: productWeight,
    }] : [],
    currentLocation: {
      name: readText(currentLocation.name),
      ...(currentCoordinates ? { coordinates: currentCoordinates } : {}),
    },
    progress: readNumber(body.progress, 'Progress', { min: 0, max: 100 }),
    estimatedDelivery: readText(body.estimatedDelivery) || undefined,
    fee: {
      currency: readText(body.fee && body.fee.currency) || 'USD',
      amount: readNumber(body.fee && body.fee.amount, 'Fee amount', { min: 0 }),
      status: readText(body.fee && body.fee.status) || 'Pending',
      note: readText(body.fee && body.fee.note),
    },
    proof: {
      photoUrl: readText(body.proof && body.proof.photoUrl),
      videoUrl: readText(body.proof && body.proof.videoUrl),
      note: readText(body.proof && body.proof.note),
    },
    notes: readText(body.notes),
  };
}

function isAdminFormError(err) {
  return err instanceof AdminFormError
    || err instanceof multer.MulterError
    || err.name === 'ValidationError'
    || err.name === 'CastError'
    || err.code === 11000;
}

function adminFormErrorMessage(err) {
  if (err.code === 11000) return 'A shipment with that tracking code already exists.';
  if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
    return 'Uploads must be smaller than 100 MB. Photos are limited to 10 MB.';
  }
  if (err instanceof multer.MulterError && err.code === 'LIMIT_FIELD_COUNT') {
    return 'The form contains too many fields.';
  }
  if (err instanceof multer.MulterError) return 'Choose one photo and one video at most.';
  return err.message;
}

function handleProofUpload(req, res, next) {
  proofUpload(req, res, (err) => {
    if (err) req.uploadError = err;
    next();
  });
}

function uploadedFiles(req) {
  return Object.values(req.files || {}).flat();
}

function validateUploadSizes(files) {
  const photo = files.find((file) => file.fieldname === 'photo');
  if (photo && photo.size > 10 * 1024 * 1024) {
    throw new AdminFormError('Photos must be 10 MB or smaller.');
  }
}

function applyUploadedProof(data, files, clientUploaded = false) {
  files.forEach((file) => {
    data.proof[file.fieldname === 'photo' ? 'photoUrl' : 'videoUrl'] = `/uploads/${file.filename}`;
  });
  if (files.length > 0 || clientUploaded) data.proof.capturedAt = new Date();
  return data;
}

async function removeUploadedFiles(files) {
  await Promise.all(files.map(async (file) => {
    try {
      await fs.promises.unlink(file.path);
    } catch (err) {
      if (err.code !== 'ENOENT') {
        console.error('Failed to remove an uploaded file:', err.message);
      }
    }
  }));
}

function uploadedPathForUrl(url) {
  if (typeof url !== 'string' || !url.startsWith('/uploads/')) return null;
  const filename = url.slice('/uploads/'.length);
  if (!filename || path.basename(filename) !== filename) return null;
  return path.join(UPLOAD_DIRECTORY, filename);
}

async function removeObsoleteUploads(previousUrls, currentUrls) {
  const current = new Set(currentUrls);
  const obsolete = [...new Set(previousUrls)].filter((url) => url && !current.has(url));
  await removeUploadedFiles(obsolete.map(uploadedPathForUrl).filter(Boolean).map((filePath) => ({ path: filePath })));
}

function notFound(res, title) {
  return res.status(404).render('404', { title });
}

app.get('/admin/login', (req, res) => {
  if (isAdminAuthenticated(req)) return res.redirect('/admin');
  res.setHeader('Cache-Control', 'no-store');
  const configured = adminAuthConfigured();
  res.status(configured ? 200 : 503).render('admin/login', {
    title: 'Admin Login',
    error: configured
      ? ''
      : 'Admin login is not configured. Set ADMIN_EMAIL, ADMIN_PASSWORD, and an ADMIN_SESSION_SECRET with at least 32 characters.',
    email: '',
  });
});

app.post('/admin/login', (req, res) => {
  if (!adminAuthConfigured()) {
    return res.status(503).render('admin/login', {
      title: 'Admin Login',
      error: 'Admin login is not configured. Set ADMIN_EMAIL, ADMIN_PASSWORD, and an ADMIN_SESSION_SECRET with at least 32 characters.',
      email: '',
    });
  }

  const credentials = req.body || {};
  const email = readText(credentials.email).toLowerCase();
  const password = typeof credentials.password === 'string' ? credentials.password : '';
  const expectedEmail = process.env.ADMIN_EMAIL.trim().toLowerCase();
  if (!safeStringEquals(email, expectedEmail)
    || !safeStringEquals(password, process.env.ADMIN_PASSWORD)) {
    return res.status(401).render('admin/login', {
      title: 'Admin Login',
      error: 'Email or password is incorrect.',
      email,
    });
  }

  const expiresAt = Date.now() + ADMIN_SESSION_MAX_AGE_SECONDS * 1000;
  const signature = adminSessionSignature(String(expiresAt));
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie',
    `${ADMIN_SESSION_COOKIE}=${expiresAt}.${signature}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${ADMIN_SESSION_MAX_AGE_SECONDS}${secure}`);
  res.redirect('/admin');
});

app.post('/api/blob-upload', async (req, res) => {
  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    return res.status(503).json({ error: 'Blob storage is not configured. Set BLOB_READ_WRITE_TOKEN.' });
  }

  try {
    const result = await handleUpload({
      body: req.body,
      request: req,
      onBeforeGenerateToken: async (pathname, clientPayload) => {
        if (!isAdminAuthenticated(req)) {
          throw new Error('Admin authentication is required to upload files.');
        }

        let payload;
        try {
          payload = JSON.parse(clientPayload || '{}');
        } catch {
          throw new Error('The upload request is invalid.');
        }
        const { field } = payload;
        if (field !== 'photo' && field !== 'video') {
          throw new Error('Choose a supported photo or video upload.');
        }

        const prefix = `shipment-proof/${field}/`;
        const filename = pathname.startsWith(prefix) ? pathname.slice(prefix.length) : '';
        const extension = path.extname(filename).toLowerCase();
        if (!/^[a-zA-Z0-9._-]{1,180}$/.test(filename)
          || filename.includes('..')
          || !Object.values(UPLOAD_TYPES[field]).includes(extension)) {
          throw new Error('The upload filename or format is invalid.');
        }

        return {
          allowedContentTypes: Object.keys(UPLOAD_TYPES[field]),
          maximumSizeInBytes: field === 'photo' ? 10 * 1024 * 1024 : 100 * 1024 * 1024,
          addRandomSuffix: true,
        };
      },
    });
    res.json(result);
  } catch (err) {
    console.error('Vercel Blob upload request failed:', err.message);
    res.status(400).json({ error: 'Upload could not be authorized. Check the admin session and Blob configuration.' });
  }
});

app.use('/admin', requireAdmin);

app.post('/admin/logout', (req, res) => {
  const secure = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader('Set-Cookie',
    `${ADMIN_SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${secure}`);
  res.redirect('/admin/login');
});

app.get('/admin/settings', requireDatabase, async (req, res, next) => {
  try {
    res.render('admin/settings', {
      title: 'Site Settings',
      activePage: 'settings',
      settings: await loadSiteSettings(),
      error: '',
      success: req.query.saved === '1' ? 'Site settings saved.' : '',
    });
  } catch (err) {
    next(err);
  }
});

app.post('/admin/settings', requireDatabase, async (req, res, next) => {
  try {
    const settings = siteSettingsFromForm(req.body || {});
    const savedSettings = await SiteSettings.findOneAndUpdate(
      { _id: 'global' },
      { $set: settings },
      { new: true, upsert: true, runValidators: true }
    ).lean();
    updateSiteSettingsCache(savedSettings);
    res.redirect('/admin/settings?saved=1');
  } catch (err) {
    if (err instanceof AdminFormError) {
      const body = req.body || {};
      return res.status(400).render('admin/settings', {
        title: 'Site Settings',
        activePage: 'settings',
        settings: {
          siteName: readText(body.siteName),
          contactEmail: readText(body.contactEmail),
          smartsuppCode: typeof body.smartsuppCode === 'string' ? body.smartsuppCode : '',
        },
        error: err.message,
        success: '',
      });
    }
    next(err);
  }
});

// Landing page (index.ejs)
app.get('/', (req, res) => {
  res.render('index', { title: res.locals.siteSettings.siteName });
});

// Order tracking page
app.get('/track', (req, res) => {
  const code = String(req.query.code || '').trim();
  res.render('track', { title: 'Track Your Package', code });
});

// Tracking results page (views/tracking-results.ejs)
app.get('/trackingresults', async (req, res, next) => {
  try {
    const code = String(req.query.code || '').trim();
    let shipment = null;
    if (code) {
      if (mongoose.connection.readyState !== 1) {
        return res.status(503).render('tracking-results', {
          title: 'Shipment Tracker',
          code: code.toUpperCase(),
          shipment: null,
          dbUnavailable: true,
        });
      }
      shipment = await Shipment.findByTrackingCode(code);
    }
    res.render('tracking-results', {
      title: 'Shipment Tracker',
      code: code.toUpperCase(),
      shipment: shipment ? shipment.toObject() : null,
      dbUnavailable: false,
    });
  } catch (err) {
    next(err);
  }
});

app.get('/admin', requireDatabase, async (req, res, next) => {
  try {
    const [totalShipments, statusRows, recentShipments, shipmentsWithFeesDue] = await Promise.all([
      Shipment.countDocuments(),
      Shipment.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
      Shipment.find().sort({ updatedAt: -1 }).limit(8).lean(),
      Shipment.countDocuments({ 'fee.status': { $in: ['Pending', 'Due on delivery'] } }),
    ]);
    const statusCounts = Object.fromEntries(SHIPMENT_STATUSES.map((status) => [status, 0]));
    statusRows.forEach(({ _id, count }) => {
      statusCounts[_id] = count;
    });

    res.render('admin/dashboard', {
      title: 'Admin Dashboard',
      activePage: 'dashboard',
      totalShipments,
      statusCounts,
      recentShipments,
      shipmentsWithFeesDue,
    });
  } catch (err) {
    next(err);
  }
});

app.get('/admin/shipments', requireDatabase, async (req, res, next) => {
  try {
    const code = readText(req.query.code);
    const status = readText(req.query.status);
    if (code.length > 40 || (status && !SHIPMENT_STATUSES.includes(status))) {
      return res.status(400).render('admin/shipments', {
        title: 'Shipments',
        activePage: 'shipments',
        shipments: [],
        statuses: SHIPMENT_STATUSES,
        code,
        status,
        error: 'The shipment filter is invalid.',
        success: '',
      });
    }

    const filter = {};
    if (code) filter.trackingCode = code.toUpperCase();
    if (status) filter.status = status;
    const shipments = await Shipment.find(filter).sort({ updatedAt: -1 }).lean();
    res.render('admin/shipments', {
      title: 'Shipments',
      activePage: 'shipments',
      shipments,
      statuses: SHIPMENT_STATUSES,
      code,
      status,
      error: '',
      success: req.query.created === '1'
        ? 'Shipment created.'
        : req.query.updated === '1'
          ? 'Shipment updated.'
          : req.query.deleted === '1'
            ? 'Shipment deleted.'
            : '',
    });
  } catch (err) {
    next(err);
  }
});

app.get('/admin/shipments/new', requireDatabase, (req, res) => {
  res.render('admin/shipment-form', {
    title: 'Create Shipment',
    activePage: 'create',
    isEdit: false,
    shipment: null,
    formData: {},
    statuses: SHIPMENT_STATUSES,
    error: '',
    action: '/admin/shipments',
  });
});

app.post('/admin/shipments', requireDatabase, handleProofUpload, async (req, res, next) => {
  const files = uploadedFiles(req);
  try {
    if (req.uploadError) throw req.uploadError;
    validateUploadSizes(files);
    const data = applyUploadedProof(
      await shipmentFromForm(req.body),
      files,
      req.body.proofUploaded === '1'
    );
    const shipment = new Shipment(data);
    shipment.addEvent(shipment.status, 'Shipment created', {
      location: shipment.currentLocation?.name,
      coordinates: shipment.currentLocation?.coordinates,
      performedBy: 'Admin',
    });
    await shipment.save();
    res.redirect('/admin/shipments?created=1');
  } catch (err) {
    await removeUploadedFiles(files);
    if (isAdminFormError(err)) {
      return res.status(400).render('admin/shipment-form', {
        title: 'Create Shipment',
        activePage: 'create',
        isEdit: false,
        shipment: null,
        formData: req.body,
        statuses: SHIPMENT_STATUSES,
        error: adminFormErrorMessage(err),
        action: '/admin/shipments',
      });
    }
    next(err);
  }
});

app.get('/admin/shipments/:id/edit', requireDatabase, async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return notFound(res, 'Shipment Not Found');
    const shipment = await Shipment.findById(req.params.id);
    if (!shipment) return notFound(res, 'Shipment Not Found');

    res.render('admin/shipment-edit', {
      title: `Edit ${shipment.trackingCode}`,
      activePage: 'shipments',
      shipment: shipment.toObject(),
      formData: {},
      statuses: SHIPMENT_STATUSES,
      error: '',
      success: req.query.saved === '1' ? 'Changes saved.' : '',
    });
  } catch (err) {
    next(err);
  }
});

app.post('/admin/shipments/:id', requireDatabase, handleProofUpload, async (req, res, next) => {
  const files = uploadedFiles(req);
  try {
    if (req.uploadError) throw req.uploadError;
    validateUploadSizes(files);
    if (!mongoose.isValidObjectId(req.params.id)) {
      await removeUploadedFiles(files);
      return notFound(res, 'Shipment Not Found');
    }
    const shipment = await Shipment.findById(req.params.id);
    if (!shipment) {
      await removeUploadedFiles(files);
      return notFound(res, 'Shipment Not Found');
    }

    const previousMedia = [shipment.proof?.photoUrl, shipment.proof?.videoUrl].filter(Boolean);
    const previousStatus = shipment.status;
    const previousLocationName = shipment.currentLocation?.name || '';
    const previousCoordinates = shipment.currentLocation?.coordinates
      ? [...shipment.currentLocation.coordinates]
      : undefined;
    const updatedData = await shipmentFromForm(req.body);
    const clientUploaded = req.body.proofUploaded === '1';
    if (files.length === 0 && !clientUploaded) {
      updatedData.proof.capturedAt = shipment.proof?.capturedAt;
    }
    Object.assign(shipment, applyUploadedProof(updatedData, files, clientUploaded));
    const eventDescription = readText(req.body.eventDescription);
    const eventLocation = readText(req.body.eventLocation);
    const eventTimestamp = readEventTimestamp(req.body);
    const eventCoordinates = readCoordinates({
      longitude: req.body.eventLongitude,
      latitude: req.body.eventLatitude,
    }, 'Update location');
    if (eventCoordinates) {
      const locationName = eventLocation || shipment.currentLocation?.name;
      if (!locationName) {
        throw new AdminFormError('Enter a location name before adding update coordinates.');
      }
      shipment.currentLocation = { name: locationName, coordinates: eventCoordinates };
    } else if (eventLocation) {
      let eventLocationCoordinates;
      if (eventLocation === shipment.currentLocation?.name) {
        eventLocationCoordinates = shipment.currentLocation.coordinates;
      } else if (eventLocation === previousLocationName) {
        eventLocationCoordinates = previousCoordinates;
      } else {
        eventLocationCoordinates = await geocodeLocation(eventLocation);
      }
      shipment.currentLocation = {
        name: eventLocation,
        ...(eventLocationCoordinates
          ? { coordinates: eventLocationCoordinates }
          : {}),
      };
    }

    const locationName = shipment.currentLocation?.name || '';
    const coordinates = shipment.currentLocation?.coordinates;
    const locationChanged = locationName !== previousLocationName
      || JSON.stringify(coordinates || []) !== JSON.stringify(previousCoordinates || []);
    const statusChanged = shipment.status !== previousStatus;
    if (statusChanged || locationChanged || eventDescription) {
      shipment.addEvent(
        shipment.status,
        eventDescription || (statusChanged
          ? `Status changed to ${shipment.status}`
          : `Location updated to ${locationName || 'shipment location'}`),
        {
          location: locationName || undefined,
          coordinates,
          timestamp: eventTimestamp,
          performedBy: 'Admin',
        }
      );
    }
    await shipment.save();
    await removeObsoleteUploads(
      previousMedia,
      [shipment.proof?.photoUrl, shipment.proof?.videoUrl].filter(Boolean)
    );
    res.redirect('/admin/shipments?updated=1');
  } catch (err) {
    await removeUploadedFiles(files);
    if (isAdminFormError(err)) {
      if (!mongoose.isValidObjectId(req.params.id)) return notFound(res, 'Shipment Not Found');
      const shipment = await Shipment.findById(req.params.id);
      if (!shipment) return notFound(res, 'Shipment Not Found');
      return res.status(400).render('admin/shipment-form', {
        title: `Edit ${shipment.trackingCode}`,
        activePage: 'shipments',
        isEdit: true,
        shipment: shipment.toObject(),
        formData: req.body,
        statuses: SHIPMENT_STATUSES,
        error: adminFormErrorMessage(err),
        action: `/admin/shipments/${shipment.id}`,
      });
    }
    next(err);
  }
});

app.post('/admin/shipments/:id/components/:component', requireDatabase, handleProofUpload, async (req, res, next) => {
  const files = uploadedFiles(req);
  try {
    if (req.uploadError) throw req.uploadError;
    validateUploadSizes(files);
    if (!mongoose.isValidObjectId(req.params.id)) {
      await removeUploadedFiles(files);
      return notFound(res, 'Shipment Not Found');
    }
    const shipment = await Shipment.findById(req.params.id);
    if (!shipment) {
      await removeUploadedFiles(files);
      return notFound(res, 'Shipment Not Found');
    }

    const { component } = req.params;
    let validationPaths = [];
    let previousMedia = [];
    if (component === 'shipment') {
      const trackingCode = readText(req.body.trackingCode).toUpperCase();
      const status = readText(req.body.status);
      if (!trackingCode) throw new AdminFormError('Enter a tracking code.');
      if (!SHIPMENT_STATUSES.includes(status)) {
        throw new AdminFormError('Choose a valid shipment status.');
      }

      const previousStatus = shipment.status;
      shipment.trackingCode = trackingCode;
      shipment.status = status;
      shipment.progress = readNumber(req.body.progress, 'Progress', { min: 0, max: 100 });
      shipment.carrier = readText(req.body.carrier);
      shipment.serviceLevel = readText(req.body.serviceLevel);
      shipment.waybill = readText(req.body.waybill);
      shipment.estimatedDelivery = readText(req.body.estimatedDelivery) || undefined;
      shipment.description = readText(req.body.description);
      validationPaths = [
        'trackingCode',
        'status',
        'progress',
        'carrier',
        'serviceLevel',
        'waybill',
        'estimatedDelivery',
        'description',
      ];
      if (status !== previousStatus) {
        shipment.addEvent(status, `Status changed to ${status}`, {
          location: shipment.currentLocation?.name,
          coordinates: shipment.currentLocation?.coordinates,
          performedBy: 'Admin',
        });
      }
    } else if (component === 'sender' || component === 'receiver') {
      shipment[component] = await addressFromForm(req.body, component);
      validationPaths = [component];
    } else if (component === 'package') {
      const productName = readText(req.body.product && req.body.product.name);
      const productQuantity = readNumber(req.body.product && req.body.product.quantity, 'Product quantity', {
        integer: true,
        min: 1,
      });
      const productWeight = readNumber(req.body.product && req.body.product.weightKg, 'Product weight', { min: 0 });
      const currentLocation = req.body.currentLocation || {};
      let coordinates = readCoordinates(currentLocation, 'Current location');
      if (!coordinates) coordinates = await geocodeLocation(currentLocation.name);
      const previousLocationName = shipment.currentLocation?.name || '';
      const previousCoordinates = shipment.currentLocation?.coordinates
        ? [...shipment.currentLocation.coordinates]
        : undefined;

      shipment.products = productName ? [{
        name: productName,
        description: readText(req.body.product.description),
        quantity: productQuantity || 1,
        weightKg: productWeight,
      }] : [];
      shipment.currentLocation = {
        name: readText(currentLocation.name),
        ...(coordinates ? { coordinates } : {}),
      };
      validationPaths = ['products', 'currentLocation'];

      const locationName = shipment.currentLocation.name || '';
      const locationChanged = locationName !== previousLocationName
        || JSON.stringify(coordinates || []) !== JSON.stringify(previousCoordinates || []);
      if (locationChanged) {
        shipment.addEvent(shipment.status, `Location updated to ${locationName || 'shipment location'}`, {
          location: locationName || undefined,
          coordinates,
          performedBy: 'Admin',
        });
      }
    } else if (component === 'proof') {
      previousMedia = [shipment.proof?.photoUrl, shipment.proof?.videoUrl].filter(Boolean);
      const proof = {
        photoUrl: readText(req.body.proof && req.body.proof.photoUrl),
        videoUrl: readText(req.body.proof && req.body.proof.videoUrl),
        note: readText(req.body.proof && req.body.proof.note),
        ...(files.length === 0 && req.body.proofUploaded !== '1' && shipment.proof?.capturedAt
          ? { capturedAt: shipment.proof.capturedAt }
          : {}),
      };
      const data = applyUploadedProof({ proof }, files, req.body.proofUploaded === '1');
      shipment.fee = {
        currency: readText(req.body.fee && req.body.fee.currency) || 'USD',
        amount: readNumber(req.body.fee && req.body.fee.amount, 'Fee amount', { min: 0 }) ?? 0,
        status: readText(req.body.fee && req.body.fee.status) || 'Pending',
        note: readText(req.body.fee && req.body.fee.note),
      };
      shipment.proof = data.proof;
      shipment.notes = readText(req.body.notes);
      validationPaths = ['fee', 'proof', 'notes'];
    } else if (component === 'tracking') {
      const eventDescription = readText(req.body.eventDescription);
      const eventLocation = readText(req.body.eventLocation);
      const eventTimestamp = readEventTimestamp(req.body);
      if (eventDescription.length > 500 || eventLocation.length > 200) {
        throw new AdminFormError('The update description or location is too long.');
      }
      let eventCoordinates = readCoordinates({
        longitude: req.body.eventLongitude,
        latitude: req.body.eventLatitude,
      }, 'Update location');
      if (!eventDescription && !eventLocation && !eventCoordinates) {
        throw new AdminFormError('Enter an update description or location.');
      }

      const locationName = eventLocation || shipment.currentLocation?.name;
      if (eventCoordinates && !locationName) {
        throw new AdminFormError('Enter a location name before adding update coordinates.');
      }
      if (!eventCoordinates && eventLocation) {
        eventCoordinates = eventLocation === shipment.currentLocation?.name
          ? shipment.currentLocation?.coordinates
          : await geocodeLocation(eventLocation);
      }
      const coordinates = eventCoordinates || shipment.currentLocation?.coordinates;
      if (eventLocation || eventCoordinates) {
        shipment.currentLocation = {
          name: locationName,
          ...(coordinates ? { coordinates } : {}),
        };
      }
      shipment.addEvent(shipment.status, eventDescription || `Location updated to ${locationName}`, {
        location: locationName || undefined,
        coordinates,
        timestamp: eventTimestamp,
        performedBy: 'Admin',
      });
      validationPaths = ['currentLocation'];
    } else {
      await removeUploadedFiles(files);
      return notFound(res, 'Shipment Section Not Found');
    }

    await shipment.validate(validationPaths);
    await shipment.save({ validateBeforeSave: false });
    if (previousMedia.length > 0) {
      await removeObsoleteUploads(
        previousMedia,
        [shipment.proof?.photoUrl, shipment.proof?.videoUrl].filter(Boolean)
      );
    }
    res.redirect(`/admin/shipments/${shipment.id}/edit?saved=1`);
  } catch (err) {
    await removeUploadedFiles(files);
    if (isAdminFormError(err)) {
      if (!mongoose.isValidObjectId(req.params.id)) return notFound(res, 'Shipment Not Found');
      const shipment = await Shipment.findById(req.params.id);
      if (!shipment) return notFound(res, 'Shipment Not Found');
      return res.status(400).render('admin/shipment-edit', {
        title: `Edit ${shipment.trackingCode}`,
        activePage: 'shipments',
        shipment: shipment.toObject(),
        formData: req.body,
        statuses: SHIPMENT_STATUSES,
        error: adminFormErrorMessage(err),
        errorComponent: req.params.component,
        success: '',
      });
    }
    next(err);
  }
});

app.post('/admin/shipments/:id/delete', requireDatabase, async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return notFound(res, 'Shipment Not Found');
    const shipment = await Shipment.findByIdAndDelete(req.params.id);
    if (!shipment) return notFound(res, 'Shipment Not Found');
    await removeObsoleteUploads(
      [shipment.proof?.photoUrl, shipment.proof?.videoUrl].filter(Boolean),
      []
    );
    res.redirect('/admin/shipments?deleted=1');
  } catch (err) {
    next(err);
  }
});

// Newsletter subscription
app.post('/subscribe', async (req, res) => {
  const email = String(req.body.email || '').trim();
  if (!email || !email.includes('@')) {
    return res.redirect('/');
  }
  // TODO: persist subscribers (Subscriber model)
  res.redirect('/');
});

app.use((req, res) => {
  res.status(404).render('404', { title: 'Not Found' });
});

app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  res.status(500).render('500', { title: 'Server Error' });
});

async function start() {
  try {
    await connectDB();
  } catch (err) {
    console.error('Failed to connect to MongoDB:', err.message);
    process.exitCode = 1;
    return;
  }

  app.listen(PORT, () => {
    console.log(`Server running at http://localhost:${PORT}`);
  });
}

process.on('SIGTERM', async () => {
  await disconnectDB();
  process.exit(0);
});

start();