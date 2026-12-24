import mongoose from 'mongoose';

const settingsId = 'whatsapp';
const types = ['expiry', 'fee'];
const languages = ['en', 'en_US', 'en_GB', 'gu', 'hi'];
const defaults = {
  expiryEnabled: false,
  feeEnabled: false,
  expiryDays: 3,
  feeDays: 0,
  hour: 10,
  language: 'en_US',
  expiryTemplate: '',
  feeTemplate: '',
  manualExpiry: 'Hi {name}, your Vision Space membership expires on {date}. Please contact us to renew.',
  manualFee: 'Hi {name}, your Vision Space membership has {balance} pending. Please contact us to pay.',
};

const Settings = mongoose.model('WhatsAppSettings', new mongoose.Schema({
  _id: String,
  expiryEnabled: Boolean,
  feeEnabled: Boolean,
  expiryDays: Number,
  feeDays: Number,
  hour: Number,
  language: String,
  expiryTemplate: String,
  feeTemplate: String,
  manualExpiry: String,
  manualFee: String,
}));

const Dispatch = mongoose.model('WhatsAppReminder', new mongoose.Schema({
  _id: String,
  status: String,
  attempts: Number,
  retryAt: Date,
  providerId: String,
}, { timestamps: true }));

function providerConfig() {
  const { WHATSAPP_GRAPH_VERSION: version, WHATSAPP_PHONE_NUMBER_ID: phoneId,
    WHATSAPP_ACCESS_TOKEN: token } = process.env;
  return /^v\d+\.\d+$/.test(version ?? '') && /^\d+$/.test(phoneId ?? '') && token?.trim()
    ? { version, phoneId, token: token.trim() } : null;
}

export async function whatsappSettings() {
  const saved = await Settings.findById(settingsId).lean();
  const values = Object.fromEntries(Object.keys(defaults).map((key) => [key, saved?.[key] ?? defaults[key]]));
  return { ...values, providerConfigured: !!providerConfig() };
}

export function registerWhatsAppSettings(router, ownerOnly, requireAccess = () => ownerOnly) {
  router.post('/owner/whatsapp-settings', requireAccess('whatsappSettings'), async (req, res) => {
    const settings = {};
    for (const [key, defaultValue] of Object.entries(defaults)) {
      const value = req.body?.[key];
      if (typeof value !== typeof defaultValue) {
        return res.status(400).json({ error: 'Complete all WhatsApp settings before saving.' });
      }
      settings[key] = typeof value === 'string' ? value.trim() : value;
    }
    const { expiryDays, feeDays, hour, language, manualExpiry, manualFee } = settings;
    if (![expiryDays, feeDays, hour].every(Number.isInteger) || expiryDays < 1 || expiryDays > 30 ||
        feeDays < 0 || feeDays > 30 || hour < 0 || hour > 23 || !languages.includes(language) ||
        [manualExpiry, manualFee].some((message) => !message || message.length > 500)) {
      return res.status(400).json({ error: 'Check the reminder timing, language and manual message text.' });
    }
    for (const type of types) {
      const template = settings[type + 'Template'];
      if ((template || settings[type + 'Enabled']) && !/^[a-z0-9_]{1,128}$/.test(template)) {
        return res.status(400).json({ error: 'Use approved template names with lowercase letters, digits and underscores.' });
      }
    }
    await Settings.findByIdAndUpdate(settingsId, { $set: settings }, { upsert: true });
    res.json({ whatsapp: await whatsappSettings() });
  });
}

const dayMs = 86_400_000;
const inDays = (day, offset) => new Date(Date.parse(day) + offset * dayMs).toISOString().slice(0, 10);
const localHour = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Kolkata', hour: 'numeric', hourCycle: 'h23',
});
const currency = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });

async function dispatch(config, key, to, template, language, parameters) {
  let claim;
  try {
    claim = await Dispatch.findOneAndUpdate({
      _id: key, status: 'retry', retryAt: { $lte: new Date() }, attempts: { $lt: 3 },
    }, { $set: { status: 'sending' }, $inc: { attempts: 1 } },
    { upsert: true, returnDocument: 'after' }).lean();
  } catch (error) {
    if (error.code === 11000) return;
    throw error;
  }

  let result;
  try {
    const response = await fetch('https://graph.facebook.com/' + config.version + '/' + config.phoneId + '/messages', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + config.token, 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify({
        messaging_product: 'whatsapp', recipient_type: 'individual', to, type: 'template',
        template: { name: template, language: { code: language },
          components: [{ type: 'body', parameters: parameters.map((text) => ({
            type: 'text', text: String(text).replace(/\s+/g, ' ').trim(),
          })) }] },
      }),
    });
    const body = await response.json().catch(() => null);
    if (response.ok && body?.messages?.[0]?.id) {
      result = { status: 'accepted', providerId: body.messages[0].id };
    } else if (response.status === 429 && claim.attempts < 3) {
      result = { status: 'retry', retryAt: new Date(Date.now() + 15 * 60_000) };
    } else {
      result = { status: response.ok || response.status >= 500 ? 'unconfirmed' : 'rejected' };
      console.warn('WhatsApp reminder outcome:', result.status, response.status);
    }
  } catch {
    // An interrupted response may still have been accepted. Keep the claim to avoid a duplicate.
    result = { status: 'unconfirmed' };
    console.warn('WhatsApp reminder outcome: unconfirmed');
  }
  await Dispatch.updateOne({ _id: key }, { $set: result });
}

export function startWhatsAppReminders({ Student, today, membershipPayment, profilePhone, validDate }) {
  if (!providerConfig()) return;
  let running = false;
  let checkedDay = '';
  let checkedSettings = '';
  let lastScan = 0;

  async function run() {
    if (running || mongoose.connection.readyState !== 1) return;
    running = true;
    try {
      const config = providerConfig();
      const settings = await whatsappSettings();
      const day = today();
      if (!config || (!settings.expiryEnabled && !settings.feeEnabled) ||
          Number(localHour.format(new Date())) < settings.hour) return;
      const settingsKey = JSON.stringify(settings);
      if (checkedDay === day && checkedSettings === settingsKey && Date.now() - lastScan < 15 * 60_000) return;
      const students = Student.find({
        whatsappConsentPhone: { $type: 'string' },
        'assignment.state': { $nin: ['reserved', 'vacated'] },
        'assignment.validFrom': { $lte: day },
        'assignment.validUntil': { $gte: inDays(day, settings.feeEnabled ? -7 : 0), $lte: inDays(day, Math.max(settings.expiryDays, settings.feeDays)) },
      }).select('name phone whatsappConsentPhone assignment payments membershipVerification').lean().cursor();
      for await (const student of students) {
        const phone = profilePhone(student.phone);
        const { validFrom, validUntil } = student.assignment;
        if (!phone || phone !== student.whatsappConsentPhone || !validDate(validFrom) || !validDate(validUntil)) continue;
        const balance = membershipPayment(student).balancePaise ?? 0;
        const term = [student._id, validFrom, validUntil].join(':');
        if (settings.expiryEnabled && validUntil > day && validUntil <= inDays(day, settings.expiryDays)) {
          await dispatch(config, term + ':expiry', '91' + phone, settings.expiryTemplate, settings.language,
            [student.name, validUntil]);
        }
        if (settings.feeEnabled && balance > 0 && validUntil <= inDays(day, settings.feeDays)) {
          await dispatch(config, term + ':fee', '91' + phone, settings.feeTemplate, settings.language,
            [student.name, currency.format(balance), validUntil]);
        }
      }
      checkedDay = day;
      checkedSettings = settingsKey;
      lastScan = Date.now();
    } catch (error) {
      console.error('WhatsApp reminder check failed:', error.name);
    } finally {
      running = false;
    }
  }

  void run();
  const timer = setInterval(() => void run(), 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
