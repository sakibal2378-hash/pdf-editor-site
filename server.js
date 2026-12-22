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

app.use(express.json());
app.use(cookieParser());
app.use(express.static(path.join(__dirname, 'public')));

// Database connection
if (MONGO_URI) {
  mongoose.connect(MONGO_URI)
    .then(() => console.log('MongoDB connected'))
    .catch(err => console.error('MongoDB error:', err));
}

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

const User = mongoose.model('User', userSchema);
const Payment = mongoose.model('Payment', paymentSchema);

const PLANS = {
  weekly: { name: 'Weekly', amount: 200, days: 5 },
  biweekly: { name: 'Bi-Weekly', amount: 450, days: 15 },
  monthly: { name: 'Monthly', amount: 500, days: 30 }
};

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

// Admin routes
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

// Clean page routes
app.get('/plans', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/login', (req, res) => res.sendFile(path.join(__dirname, 'public', 'login.html')));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/editor', (req, res) => res.sendFile(path.join(__dirname, 'public', 'editor.html')));

app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
