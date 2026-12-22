const express = require('express');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const cookieParser = require('cookie-parser');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const MONGO_URI = process.env.MONGO_URI || '';
const JWT_SECRET = process.env.SESSION_SECRET || 'dev-secret-change-this';
const ADMIN_PASS = process.env.ADMIN_PASS || 'admin123';

app.use(express.json({ limit: '2mb' }));
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));

// Database connection
if (MONGO_URI) {
  mongoose.connect(MONGO_URI)
    .then(() => console.log('MongoDB connected'))
    .catch(err => console.error('MongoDB error:', err));
}

// Default global config
const DEFAULT_CONFIG = {
  paymentNumber: '01XXXXXXXXX',
  templates: [
    { name: 'Dubai', url: '/templates/Document%20editor.pdf' }
  ],
  randomNames: ['Karim Badawi', 'Tariq Al Mansoor', 'Nadia Hassan', 'Omar Farooq'],
  fields: {
    licenseNo:   { label: 'License No', page: 1, x: 250, y: 650, size: 11, whiteBg: false },
    companyName: { label: 'Company Name', page: 1, x: 250, y: 605, size: 11, whiteBg: false },
    companyType: { label: 'Company Type', page: 1, x: 250, y: 560, size: 11, whiteBg: false },
    taxNo:       { label: 'Tax Reg No', page: 1, x: 250, y: 515, size: 11, whiteBg: false },
    address:     { label: 'Address', page: 1, x: 250, y: 470, size: 10, lineHeight: 13, whiteBg: false },
    managerName: { label: 'Manager Name', page: 1, x: 250, y: 390, size: 11, whiteBg: false },
    activities:  { label: 'Activities', source: 'companyType', page: 1, x: 250, y: 345, size: 10, lineHeight: 13, whiteBg: false },
    phone:       { label: 'Phone', page: 1, x: 250, y: 295, size: 11, whiteBg: false }
  }
};

// Schemas
const userSchema = new mongoose.Schema({
  username: { type: String, required: true, unique: true, trim: true },
  passwordHash: { type: String, required: true },
  plan: { type: String, default: null },
  planStatus: { type: String, enum: ['none', 'pending', 'active'], default: 'none' },
  expiryDate: { type: Date, default: null }
});

const paymentSchema = new mongoose.Schema({
  userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  username: String,
  plan: { type: String, required: true },
  amount: Number,
  days: Number,
  senderNumber: { type: String, required: true },
  txid: { type: String, required: true, unique: true, trim: true },
  status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' },
  createdAt: { type: Date, default: Date.now }
});

const siteConfigSchema = new mongoose.Schema({
  key: { type: String, unique: true, default: 'main' },
  paymentNumber: { type: String, default: DEFAULT_CONFIG.paymentNumber },
  templates: { type: Array, default: DEFAULT_CONFIG.templates },
  randomNames: { type: Array, default: DEFAULT_CONFIG.randomNames },
  fields: { type: mongoose.Schema.Types.Mixed, default: DEFAULT_CONFIG.fields },
  updatedAt: { type: Date, default: Date.now }
});

const User = mongoose.model('User', userSchema);
const Payment = mongoose.model('Payment', paymentSchema);
const SiteConfig = mongoose.model('SiteConfig', siteConfigSchema);

const PLANS = {
  weekly: { name: 'Weekly', amount: 200, days: 5 },
  biweekly: { name: 'Bi-Weekly', amount: 450, days: 15 },
  monthly: { name: 'Monthly', amount: 500, days: 30 }
};

async function getOrCreateConfig() {
  let cfg = await SiteConfig.findOne({ key: 'main' });
  if (!cfg) {
    cfg = await SiteConfig.create({ key: 'main', ...DEFAULT_CONFIG });
  }
  return cfg;
}

// Live Active Users tracker (keeps users who pinged in last 60 seconds)
const activeUsers = new Map();

app.post('/api/heartbeat', (req, res) => {
  let userKey = req.ip;
  const token = req.cookies.token;
  if (token) {
    try {
      const decoded = jwt.verify(token, JWT_SECRET);
      userKey = decoded.id;
    } catch {}
  }
  activeUsers.set(userKey, Date.now());
  const now = Date.now();
  for (const [key, lastSeen] of activeUsers.entries()) {
    if (now - lastSeen > 60000) activeUsers.delete(key);
  }
  res.json({ count: activeUsers.size });
});

// Public / Editor config route
app.get('/api/config', async (req, res) => {
  try {
    const cfg = await getOrCreateConfig();
    res.json({
      paymentNumber: cfg.paymentNumber,
      templates: cfg.templates,
      randomNames: cfg.randomNames,
      fields: cfg.fields
    });
  } catch (err) {
    res.json(DEFAULT_CONFIG);
  }
});

// Auth middleware
async function requireAuth(req, res, next) {
  const token = req.cookies.token;
  if (!token) return res.status(401).json({ error: 'Login required' });
  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    const user = await User.findById(decoded.id).select('-passwordHash');
    if (!user) return res.status(401).json({ error: 'User not found' });
    // Auto-expire check
    if (user.planStatus === 'active' && user.expiryDate && user.expiryDate < new Date()) {
      user.planStatus = 'none';
      user.plan = null;
      await user.save();
    }
    req.user = user;
    next();
  } catch {
    res.status(401).json({ error: 'Invalid session' });
  }
}

function requireAdmin(req, res, next) {
  const pass = req.headers['x-admin-pass'];
  if (pass !== ADMIN_PASS) return res.status(403).json({ error: 'Unauthorized' });
  next();
}

// Auth routes
app.post('/api/signup', async (req, res) => {
  try {
    const { username, password } = req.body;
    if (!username || !password || password.length < 4) {
      return res.status(400).json({ error: 'Username and 4+ char password required' });
    }
    const exists = await User.findOne({ username });
    if (exists) return res.status(400).json({ error: 'Username already taken' });

    const passwordHash = await bcrypt.hash(password, 10);
    const user = await User.create({ username, passwordHash });
    const token = jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '7d' });
    res.cookie('token', token, { httpOnly: true, sameSite: 'lax' });
    res.json({ ok: true, username: user.username });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/login', async (req, res) => {
  try {
    const { username, password } = req.body;
    const user = await User.findOne({ username });
    if (!user || !(await bcrypt.compare(password, user.passwordHash))) {
      return res.status(400).json({ error: 'Wrong username or password' });
    }
    const token = jwt.sign({ id: user._id }, JWT_SECRET, { expiresIn: '7d' });
    res.cookie('token', token, { httpOnly: true, sameSite: 'lax' });
    res.json({ ok: true, username: user.username });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/logout', (req, res) => {
  res.clearCookie('token');
  res.json({ ok: true });
});

app.get('/api/me', requireAuth, (req, res) => {
  res.json({ user: req.user });
});

// Submit manual TXID payment
app.post('/api/pay', requireAuth, async (req, res) => {
  try {
    const { planKey, senderNumber, txid } = req.body;
    const plan = PLANS[planKey];
    if (!plan) return res.status(400).json({ error: 'Invalid plan' });
    if (!senderNumber || !txid) return res.status(400).json({ error: 'Sender number and TXID required' });

    const dup = await Payment.findOne({ txid });
    if (dup) return res.status(400).json({ error: 'This TXID was already submitted' });

    await Payment.create({
      userId: req.user._id,
      username: req.user.username,
      plan: plan.name,
      amount: plan.amount,
      days: plan.days,
      senderNumber,
      txid
    });

    req.user.planStatus = 'pending';
    await req.user.save();

    res.json({ ok: true, message: 'Payment submitted! Waiting for admin verification.' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin: Payments
app.get('/api/admin/payments', requireAdmin, async (req, res) => {
  const payments = await Payment.find().sort({ createdAt: -1 }).limit(100);
  res.json({ payments });
});

app.post('/api/admin/payments/:id/:action', requireAdmin, async (req, res) => {
  try {
    const { id, action } = req.params;
    const payment = await Payment.findById(id);
    if (!payment || payment.status !== 'pending') {
      return res.status(400).json({ error: 'Payment not found or already processed' });
    }
    const user = await User.findById(payment.userId);
    if (action === 'approve') {
      payment.status = 'approved';
      if (user) {
        user.plan = payment.plan;
        user.planStatus = 'active';
        user.expiryDate = new Date(Date.now() + payment.days * 24 * 60 * 60 * 1000);
        await user.save();
      }
    } else if (action === 'reject') {
      payment.status = 'rejected';
      if (user) {
        user.planStatus = 'none';
        await user.save();
      }
    } else {
      return res.status(400).json({ error: 'Invalid action' });
    }
    await payment.save();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin: Users management
app.get('/api/admin/users', requireAdmin, async (req, res) => {
  try {
    const users = await User.find().select('-passwordHash').sort({ _id: -1 }).limit(200);
    res.json({ users });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/users/:id/activate', requireAdmin, async (req, res) => {
  try {
    const days = parseInt(req.body.days, 10) || 30;
    const planName = req.body.plan || `${days}-Day Manual`;
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ error: 'User not found' });

    user.plan = planName;
    user.planStatus = 'active';
    user.expiryDate = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    await user.save();
    res.json({ ok: true, user });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/users/:id/revoke', requireAdmin, async (req, res) => {
  try {
    const user = await User.findById(req.params.id);
    if (!user) return res.status(404).json({ error: 'User not found' });

    user.plan = null;
    user.planStatus = 'none';
    user.expiryDate = null;
    await user.save();
    res.json({ ok: true, user });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Admin: Global site & PDF editor config
app.get('/api/admin/config', requireAdmin, async (req, res) => {
  try {
    const cfg = await getOrCreateConfig();
    res.json({ config: cfg });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/admin/config', requireAdmin, async (req, res) => {
  try {
    const { paymentNumber, templates, randomNames, fields } = req.body;
    const cfg = await getOrCreateConfig();
    if (typeof paymentNumber === 'string') cfg.paymentNumber = paymentNumber.trim();
    if (Array.isArray(templates)) cfg.templates = templates;
    if (Array.isArray(randomNames)) cfg.randomNames = randomNames;
    if (fields && typeof fields === 'object') cfg.fields = fields;
    cfg.updatedAt = new Date();
    cfg.markModified('fields');
    cfg.markModified('templates');
    cfg.markModified('randomNames');
    await cfg.save();
    res.json({ ok: true, config: cfg });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Clean page routes
app.get('/plans', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/editor', (req, res) => res.sendFile(path.join(__dirname, 'public', 'editor.html')));

app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
