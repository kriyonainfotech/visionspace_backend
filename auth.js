import { staffSections } from './shared/staff-permissions.mjs';
import { indianMobileMessage, indianPhoneMessage, normalizeIndianMobile, normalizeIndianPhone } from './shared/indian-phone.mjs';
import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import express from 'express';
import mongoose from 'mongoose';
import { claimQrStudent, registerPublicStudentLibrary, registerStudentPortal, sendPhoto, validDate, validPhoto } from './student.js';

const userSchema = new mongoose.Schema({
  googleId: { type: String, required: true, unique: true },
  email: String,
  phone: String,
}, { timestamps: true });

const User = mongoose.model('User', userSchema);
const sessionDurations = { student: 8 * 60 * 60 * 1000, staff: 8 * 60 * 60 * 1000, superadmin: 30 * 24 * 60 * 60 * 1000 };
const sessionCookies = { student: 'vision_student_session', staff: 'vision_staff_session', superadmin: 'vision_owner_session' };
const derivePassword = promisify(scrypt);
const attemptDuration = 10 * 60 * 1000;
const token = () => randomBytes(32).toString('base64url');
const digest = (value) => createHash('sha256').update(value).digest();
const Session = mongoose.model('Session', new mongoose.Schema({
  _id: String,
  role: { type: String, required: true, enum: ['superadmin', 'student', 'staff'] },
  googleId: String,
  email: String,
  phone: String,
  staffVersion: String,
  expiresAt: { type: Date, required: true, expires: 0 },
}));
const legacyStaffPermissions = ['attendance', 'mark'];
const staffPermissions = staffSections.flatMap(({ key, actions }) => [key, ...actions.map(([id]) => id)]);
const AttendanceStaff = mongoose.model('AttendanceStaff', new mongoose.Schema({
  _id: String,
  name: { type: String, default: '' },
  phone: { type: String, default: '' },
  role: { type: String, default: '' },
  address: { type: String, default: '' },
  emergencyContact: { type: String, default: '' },
  joiningDate: { type: String, default: '' },
  salaryPaise: { type: Number, default: null },
  aadhaarPhoto: { type: String, select: false },
  panPhoto: { type: String, select: false },
  hasAadhaarPhoto: Boolean,
  hasPanPhoto: Boolean,
  branch: { type: String, default: '' },
  permissions: { type: [String], default: undefined },
  passwordSalt: { type: String, select: false },
  passwordHash: { type: String, select: false },
}));

function staffView({ _id, name, phone, role, address, emergencyContact, joiningDate, salaryPaise, hasAadhaarPhoto, hasPanPhoto, branch, permissions }) {
  return {
    email: _id,
    name: name ?? '',
    phone: phone ?? '',
    role: role ?? '',
    address: address ?? '',
    emergencyContact: emergencyContact ?? '',
    joiningDate: joiningDate ?? '',
    salaryPaise: salaryPaise ?? null,
    hasAadhaarPhoto: Boolean(hasAadhaarPhoto),
    hasPanPhoto: Boolean(hasPanPhoto),
    branch: branch ?? '',
    permissions: permissions ?? legacyStaffPermissions,
  };
}

function stripIndianPhonePrefix(phone) {
  return phone.replace(/^\+?91(?=\d{10}$)/, '');
}

function userAccount(user) {
  return {
    role: 'student', email: user.email,
    phone: user.phone && stripIndianPhonePrefix(user.phone),
  };
}

export function registerAuth(app) {
  const router = express.Router();
  const attempts = new Map();
  const origin = new URL(process.env.APP_ORIGIN || 'http://localhost:5173').origin;
  const localOrigin = process.env.ALLOW_LOCAL_APP_ORIGIN === 'true' ? new URL('http://localhost:5173') : null;

  registerPublicStudentLibrary(app, origin, localOrigin);

  const secure = origin.startsWith('https:');
  const firebaseProject = process.env.FIREBASE_PROJECT_ID;
  const firebaseKey = process.env.FIREBASE_API_KEY;
  const cookieOptions = { httpOnly: true, secure, sameSite: 'lax', path: '/api/auth' };

  function readCookie(req, name) {
    return req.headers.cookie?.split(';').map((cookie) => cookie.trim())
      .find((cookie) => cookie.startsWith(name + '='))?.slice(name.length + 1);
  }

  function readEntry(entries, key) {
    const entry = entries.get(key);
    if (entry && entry.expires > Date.now()) return entry;
    entries.delete(key);
    return null;
  }

  function clearStaffPasswordAttempts(email) {
    for (const [key, entry] of attempts) {
      const count = entry.staffAccounts?.get(email);
      if (!count) continue;
      entry.staffAccounts.delete(email);
      entry.count -= count;
      if (!entry.count) attempts.delete(key);
    }
  }

  setInterval(() => {
    for (const key of attempts.keys()) readEntry(attempts, key);
  }, 60_000).unref();

  function sessionKey(req, name) {
    const id = readCookie(req, name);
    return id && /^[\w-]{43}$/.test(id) ? digest(id).toString('hex') : null;
  }

  function requireDatabase() {
    if (mongoose.connection.readyState !== 1) {
      throw Object.assign(new Error('Database is unavailable.'), { status: 503 });
    }
  }

  function sessionKeys(req, role) {
    return [sessionKey(req, sessionCookies[role]), sessionKey(req, 'vision_session')].filter(Boolean);
  }

  async function readSession(req, role) {
    const keys = sessionKeys(req, role);
    if (!keys.length) return null;
    requireDatabase();
    return Session.findOne({ _id: { $in: keys }, role, expiresAt: { $gt: new Date() } }).lean();
  }

  async function revokeSession(req, role) {
    const keys = sessionKeys(req, role);
    if (!keys.length) return;
    requireDatabase();
    await Session.deleteMany({ _id: { $in: keys }, role });
  }

  async function startSession(req, res, identity) {
    requireDatabase();
    const { role } = identity;
    await revokeSession(req, role);
    const sessionDuration = sessionDurations[role];
    const id = token();
    await Session.create({
      _id: digest(id).toString('hex'),
      ...identity,
      expiresAt: new Date(Date.now() + sessionDuration),
    });
    res.cookie(sessionCookies[role], id, { ...cookieOptions, maxAge: sessionDuration });
  }

  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const requestOrigin = req.get('Origin');
    const isLocalRequest = localOrigin && requestOrigin === localOrigin.origin && req.get('Host') === localOrigin.host;
    if (req.method === 'POST' && requestOrigin !== origin && !isLocalRequest) {
      return res.status(403).json({ error: 'Request origin does not match APP_ORIGIN.' });
    }
    next();
  });
  const parseAuth = express.json({ limit: '4kb' });
  const parseSeatDeletion = express.json({ limit: '24kb' });
  const parsePublicSettings = express.json({ limit: '8kb' });
  const parsePhotoForm = express.json({ limit: '710kb' });
  const parseDocumentsForm = express.json({ limit: '2400kb' });
  const parseStudentImport = express.json({ limit: '128kb' });
  router.use((req, res, next) => {
    if (req.path.startsWith('/owner/public-library/photos/')) return parsePhotoForm(req, res, next);
    if (req.path === '/owner/public-library') return parsePublicSettings(req, res, next);
    if (req.path === '/owner/students/create' || req.path === '/owner/attendance-staff' ||
        /^\/owner\/students\/[^/]+\/documents$/.test(req.path)) {
      return parseDocumentsForm(req, res, next);
    }
    if (req.path === '/owner/seats/delete' || req.path === '/owner/branches' || req.path === '/owner/branches/edit' || req.path === '/owner/registration-settings') {
      return parseSeatDeletion(req, res, next);
    }
    const parse = ['/student/register', '/student/profile'].includes(req.path) ? parseDocumentsForm : parseAuth;
    parse(req, res, next);
  });

  function requireRole(role) {
    return async (req, res, next) => {
      const session = await readSession(req, role);
      if (!session) return res.status(401).json({ error: 'Sign in to continue.' });
      req.identity = session;
      next();
    };
  }

  async function readStaff(req) {
    const session = await readSession(req, 'staff');
    const staff = session?.email && session.staffVersion
      ? await AttendanceStaff.findOne({ _id: session.email, passwordSalt: session.staffVersion }).lean() : null;
    return staff?.branch?.trim() ? staff : null;
  }

  async function requireAttendanceAccess(req, res, next) {
    if (req.path.startsWith('/owner/')) return requireRole('superadmin')(req, res, next);
    const staff = await readStaff(req);
    if (!staff) return res.status(403).json({ error: 'Attendance access is required.' });
    req.isOwner = false;
    req.isStaff = true;
    req.staffPermissions = staff.permissions ?? legacyStaffPermissions;
    req.attendanceBranch = staff.branch || '';
    req.staffEmail = staff._id;
    next();
  }

  function requireAccess(...required) {
    return async (req, res, next) => {
      const requestedPortal = req.get('X-Vision-Portal');
      if (requestedPortal !== 'staff') {
        const ownerSession = await readSession(req, 'superadmin');
        if (ownerSession) {
          req.identity = ownerSession;
          req.isOwner = true;
          req.isStaff = false;
          return next();
        }
      }
      if (requestedPortal === 'superadmin') {
        return res.status(401).json({ error: 'Sign in to continue.' });
      }
      const staff = await readStaff(req);
      if (!staff) return res.status(401).json({ error: 'Sign in to continue.' });
      const permissions = staff.permissions ?? legacyStaffPermissions;
      if (required.length && !required.some((permission) => permissions.includes(permission))) {
        return res.status(403).json({ error: 'You do not have permission for this action.' });
      }
      req.isOwner = false;
      req.isStaff = true;
      req.staffPermissions = permissions;
      req.attendanceBranch = staff.branch || '';
      req.staffEmail = staff._id;
      next();
    };
  }

  router.post('/owner', async (req, res) => {
    const { OWNER_ID, OWNER_PASSWORD } = process.env;
    if (!OWNER_ID || !OWNER_PASSWORD) {
      return res.status(503).json({ error: 'Owner sign-in is not configured.' });
    }
    const attempt = readEntry(attempts, req.ip) ?? { count: 0, expires: Date.now() + attemptDuration };
    if (attempt.count >= 10) {
      return res.status(429).json({ error: 'Too many sign-in attempts. Try again in 10 minutes.' });
    }
    const { id, password } = req.body ?? {};
    const validId = typeof id === 'string' && timingSafeEqual(digest(id), digest(OWNER_ID));
    const validPassword = typeof password === 'string' && timingSafeEqual(digest(password), digest(OWNER_PASSWORD));
    if (!validId || !validPassword) {
      attempt.count += 1;
      attempts.set(req.ip, attempt);
      return res.status(401).json({ error: 'Invalid owner ID or password.' });
    }
    attempts.delete(req.ip);
    await startSession(req, res, { role: 'superadmin' });
    res.json({ role: 'superadmin' });
  });

  async function verifyGoogle(req, res) {
    const { idToken } = req.body ?? {};
    if (!firebaseKey || !firebaseProject) {
      return res.status(503).json({ error: 'Firebase sign-in is not configured.' });
    }
    if (typeof idToken !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(idToken)) {
      return res.status(400).json({ error: 'A Firebase ID token is required.' });
    }
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ error: 'Database is unavailable.' });
    }

    const lookup = new URL('https://identitytoolkit.googleapis.com/v1/accounts:lookup');
    lookup.searchParams.set('key', firebaseKey);
    let account;
    try {
      const response = await fetch(lookup, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
        signal: AbortSignal.timeout(8000),
      });
      if (!response.ok) {
        if (response.status === 400 || response.status === 401) {
          return res.status(401).json({ error: 'Sign-in expired or could not be verified. Try again.' });
        }
        return res.status(502).json({ error: 'Firebase could not verify your sign-in.' });
      }
      [account] = (await response.json()).users ?? [];
    } catch {
      return res.status(502).json({ error: 'Firebase could not verify your sign-in.' });
    }

    // Firebase has validated this token. Check its project and sign-in provider.
    const claims = JSON.parse(Buffer.from(idToken.split('.')[1], 'base64url').toString('utf8'));
    if (!account?.localId || account.disabled ||
        claims.aud !== firebaseProject || claims.iss !== 'https://securetoken.google.com/' + firebaseProject ||
        claims.sub !== account.localId || claims.firebase?.sign_in_provider !== 'google.com') {
      return res.status(401).json({ error: 'Sign-in could not be verified. Try again.' });
    }
    return account;
  }

  router.post('/firebase', async (req, res) => {
    const account = await verifyGoogle(req, res);
    if (res.headersSent) return;
    const provider = account.providerUserInfo?.find((entry) => entry.providerId === 'google.com');
    if (!account.emailVerified || typeof account.email !== 'string' || !provider?.federatedId) {
      return res.status(401).json({ error: 'Sign in with a verified Google account.' });
    }

    const googleId = provider.federatedId;
    await User.init();
    const user = await User.findOneAndUpdate({ googleId }, { $set: { email: account.email } },
      { upsert: true, returnDocument: 'after' }).lean();
    await claimQrStudent(googleId, user.email);
    await startSession(req, res, { role: 'student', googleId, email: user.email });
    res.json(userAccount(user));
  });

  router.post('/staff/login', async (req, res) => {
    requireDatabase();
    const key = 'staff:' + req.ip;
    const attempt = readEntry(attempts, key) ?? { count: 0, expires: Date.now() + attemptDuration, staffAccounts: new Map() };
    if (attempt.count >= 10) return res.status(429).json({ error: 'Too many attempts. Try again in 10 minutes.' });
    attempt.count += 1;
    attempts.set(key, attempt);
    const { email, password } = req.body ?? {};
    const account = typeof email === 'string' && email.length <= 254 ? email.trim().toLowerCase() : '';
    if (account) attempt.staffAccounts.set(account, (attempt.staffAccounts.get(account) ?? 0) + 1);
    if (!account || typeof password !== 'string' || password.length > 128) {
      return res.status(401).json({ error: 'Invalid management email or password.' });
    }
    const grant = await AttendanceStaff.findById(account).select('+passwordSalt +passwordHash').lean();
    const derived = await derivePassword(password, grant?.passwordSalt ?? 'unconfigured-staff', 64);
    if (!grant?.passwordHash || !timingSafeEqual(derived, Buffer.from(grant.passwordHash, 'hex'))) {
      return res.status(401).json({ error: 'Invalid management email or password.' });
    }
    attempts.delete(key);
    if (!grant.branch?.trim()) {
      await revokeSession(req, 'staff');
      return res.status(403).json({
        error: 'Your account is not assigned to any branch admin yet. Ask the owner to assign you to a branch admin.',
      });
    }
    await startSession(req, res, { role: 'staff', email: grant._id, staffVersion: grant.passwordSalt });
    res.json({
      role: 'staff', email: grant._id, name: grant.name ?? '', branch: grant.branch ?? '',
      permissions: grant.permissions ?? legacyStaffPermissions,
    });
  });

  router.get('/staff/session', async (req, res) => {
    const grant = await readStaff(req);
    res.json(grant ? {
      role: 'staff', email: grant._id, name: grant.name ?? '', branch: grant.branch ?? '',
      permissions: grant.permissions ?? legacyStaffPermissions,
    } : { role: null });
  });

  router.get('/owner/attendance-staff', requireAccess('management', 'branches'), async (req, res) => {
    const filter = req.isStaff ? { branch: req.attendanceBranch } : {};
    const grants = await AttendanceStaff.find(filter).sort({ branch: 1, _id: 1 }).lean();
    res.json({ staff: grants.map(staffView) });
  });

  router.get('/owner/attendance-staff/:email/documents/:kind', requireAccess('management'), async (req, res) => {
    const field = req.params.kind === 'aadhaar' ? 'aadhaarPhoto' : req.params.kind === 'pan' ? 'panPhoto' : null;
    if (!field) return res.sendStatus(404);
    const staff = await AttendanceStaff.findById(req.params.email.trim().toLowerCase()).select('branch +' + field).lean();
    if (!staff?.[field] || (req.isStaff && staff.branch !== req.attendanceBranch)) return res.sendStatus(404);
    sendPhoto(res, staff[field]);
  });

  router.post('/owner/attendance-staff', requireAccess('manageStaff'), async (req, res) => {
    const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Enter the management member’s email address.' });
    }
    const existingStaff = await AttendanceStaff.findById(email).select('name branch permissions').lean();
    if (req.isStaff && existingStaff && existingStaff.branch !== req.attendanceBranch) {
      return res.status(403).json({ error: 'You can only manage accounts in your assigned branch admin.' });
    }
    if (req.body.revoke === true) {
      await AttendanceStaff.deleteOne(req.isStaff ? { _id: email, branch: req.attendanceBranch } : { _id: email });
      await Session.deleteMany({ role: 'staff', email });
      return res.json({ email, revoked: true });
    }
    const hasBranch = req.body.branch !== undefined;
    let branch;
    if (hasBranch) {
      if (typeof req.body.branch !== 'string' || req.body.branch.length > 80) {
        return res.status(400).json({ error: 'Select a configured branch admin.' });
      }
      branch = req.body.branch.trim();
      if (req.isStaff && branch !== req.attendanceBranch) {
        return res.status(403).json({ error: 'You can only assign accounts to your own branch admin.' });
      }
      if (branch &&
          !await mongoose.model('LibraryBranch').exists({ _id: branch.toLowerCase(), name: branch }) &&
          !await mongoose.model('LibrarySeat').exists({ branch }) &&
          !await mongoose.model('StudentProfile').exists({ 'assignment.branch': branch })) {
        return res.status(400).json({ error: 'Select a configured branch admin.' });
      }
    }
    const rawPermissions = req.body.permissions;
    const permissions = Array.isArray(rawPermissions)
      ? [...new Set(rawPermissions.map((p) => p === 'revenue' ? 'finance' : p))]
      : rawPermissions;
    if (permissions !== undefined && (!Array.isArray(permissions) ||
        permissions.some((p) => !staffPermissions.includes(p)) ||
        staffSections.some(({ key, actions }) => !permissions.includes(key) && actions.some(([id]) => permissions.includes(id))))) {
      return res.status(400).json({ error: 'Select valid permissions and their required views.' });
    }
    if (req.isStaff && permissions !== undefined &&
        permissions.some((p) => !req.staffPermissions.includes(p))) {
      return res.status(403).json({ error: 'You can only grant permissions that you have.' });
    }
    const effectiveBranch = hasBranch ? branch : (req.isStaff && !existingStaff ? req.attendanceBranch : undefined);
    const grant = {
      ...(effectiveBranch !== undefined && { branch: effectiveBranch }),
      ...(permissions !== undefined && { permissions: [...new Set(permissions)] }),
    };
    const unset = {};
    if (req.body.name !== undefined || !existingStaff) {
      const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
      if (!name || name.length > 80) {
        return res.status(400).json({ error: 'Enter the management member’s full name (up to 80 characters).' });
      }
      grant.name = name;
    }
    if (req.body.phone !== undefined) {
      if (typeof req.body.phone !== 'string') return res.status(400).json({ error: indianMobileMessage });
      const rawPhone = req.body.phone.trim();
      if (rawPhone) {
        const phone = normalizeIndianMobile(rawPhone);
        if (!phone) return res.status(400).json({ error: indianMobileMessage });
        grant.phone = phone;
      } else {
        grant.phone = '';
      }
    }
    if (req.body.emergencyContact !== undefined) {
      if (typeof req.body.emergencyContact !== 'string') {
        return res.status(400).json({ error: `Emergency contact. ${indianPhoneMessage}` });
      }
      const rawEmergency = req.body.emergencyContact.trim();
      if (rawEmergency) {
        const emergencyContact = normalizeIndianPhone(rawEmergency);
        if (!emergencyContact) return res.status(400).json({ error: `Emergency contact. ${indianPhoneMessage}` });
        grant.emergencyContact = emergencyContact;
      } else {
        grant.emergencyContact = '';
      }
    }
    if (req.body.role !== undefined) {
      if (typeof req.body.role !== 'string' || req.body.role.trim().length > 80) {
        return res.status(400).json({ error: 'Role or designation can be up to 80 characters.' });
      }
      grant.role = req.body.role.trim();
    }
    if (req.body.address !== undefined) {
      if (typeof req.body.address !== 'string' || req.body.address.trim().length > 300) {
        return res.status(400).json({ error: 'Address can be up to 300 characters.' });
      }
      grant.address = req.body.address.trim();
    }
    if (req.body.joiningDate !== undefined) {
      if (typeof req.body.joiningDate !== 'string') return res.status(400).json({ error: 'Enter a valid joining date.' });
      const joiningDate = req.body.joiningDate.trim();
      if (joiningDate && !validDate(joiningDate)) return res.status(400).json({ error: 'Enter a valid joining date.' });
      grant.joiningDate = joiningDate;
    }
    if (req.body.salary !== undefined) {
      const rawSalary = req.body.salary === null ? '' : String(req.body.salary).trim();
      if (!rawSalary) {
        grant.salaryPaise = null;
      } else if (!/^\d{1,7}(?:\.\d{1,2})?$/.test(rawSalary)) {
        return res.status(400).json({ error: 'Enter a valid monthly salary amount.' });
      } else {
        grant.salaryPaise = Math.round(Number(rawSalary) * 100);
      }
    }
    for (const [kind, [field, flag]] of [['aadhaar', ['aadhaarPhoto', 'hasAadhaarPhoto']], ['pan', ['panPhoto', 'hasPanPhoto']]]) {
      const value = req.body[field];
      if (value === undefined) continue;
      if (value === null) {
        unset[field] = 1;
        unset[flag] = 1;
      } else if (!validPhoto(value)) {
        return res.status(400).json({ error: `Choose a JPEG or PNG ${kind === 'aadhaar' ? 'Aadhaar' : 'PAN'} card photo up to 512 KB.` });
      } else {
        grant[field] = value;
        grant[flag] = true;
      }
    }

    const password = req.body.password ?? '';
    const unsetOps = Object.keys(unset).length ? { $unset: unset } : {};
    if (password === '') {
      const updated = Object.keys(grant).length || Object.keys(unset).length
        ? await AttendanceStaff.updateOne(
          { _id: email, passwordHash: { $exists: true } },
          { ...(Object.keys(grant).length && { $set: grant }), ...unsetOps },
        )
        : { matchedCount: await AttendanceStaff.exists({ _id: email, passwordHash: { $exists: true } }) ? 1 : 0 };
      if (!updated.matchedCount) return res.status(400).json({ error: 'Set a password for this management account.' });
    } else {
      if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
        return res.status(400).json({ error: 'Use a management password between 8 and 128 characters.' });
      }
      const passwordSalt = randomBytes(16).toString('hex');
      const passwordHash = (await derivePassword(password, passwordSalt, 64)).toString('hex');
      await AttendanceStaff.updateOne(
        { _id: email },
        { $set: { ...grant, passwordSalt, passwordHash }, ...unsetOps, ...(!hasBranch && { $setOnInsert: { branch: '' } }) },
        { upsert: true },
      );
      clearStaffPasswordAttempts(email);
    }
    const saved = await AttendanceStaff.findById(email).lean();
    res.json(staffView(saved));
  });

  router.get('/owner/session', async (req, res) => {
    const session = await readSession(req, 'superadmin');
    res.json({ role: session?.role ?? null });
  });

  router.get('/session', async (req, res) => {
    const session = await readSession(req, 'student');
    if (!session) return res.json({ role: null });
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ error: 'Database is unavailable.' });
    }
    const user = await User.findOne({ googleId: session.googleId }).lean();
    if (!user) return res.json({ role: null });
    res.json(userAccount(user));
  });

  router.post('/phone', async (req, res) => {
    const session = await readSession(req, 'student');
    if (session?.role !== 'student') return res.status(401).json({ error: 'Sign in with Google first.' });
    const phone = normalizeIndianMobile(req.body?.phone);
    if (!phone) {
      return res.status(400).json({ error: indianMobileMessage });
    }
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ error: 'Database is unavailable.' });
    }
    const user = await User.findOneAndUpdate({ googleId: session.googleId },
      { $set: { phone } }, { returnDocument: 'after' }).lean();
    if (!user) return res.status(401).json({ error: 'Sign in with Google again.' });
    res.json(userAccount(user));
  });

  function signOut(role) {
    return async (req, res) => {
      await revokeSession(req, role);
      res.clearCookie(sessionCookies[role], cookieOptions);
      res.json({ role: null });
    };
  }
  router.post('/logout', signOut('student'));
  router.post('/owner/logout', signOut('superadmin'));
  router.post('/staff/logout', signOut('staff'));

  registerStudentPortal(router, requireRole, origin, requireAttendanceAccess, async (googleId) => {
    const user = await User.findOne({ googleId }).select('phone').lean();
    return user?.phone;
  }, requireAccess);

  router.use((error, _req, res, _next) => {
    if (error.status === 503) return res.status(503).json({ error: 'Database is unavailable.' });
    const status = error.status === 400 || error.status === 413 ? error.status : 500;
    res.status(status).json({ error: status === 500 ? 'Authentication request failed.' : 'Invalid request.' });
  });
  app.use('/api/auth', router);
}
