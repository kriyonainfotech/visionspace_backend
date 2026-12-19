import { registerOwnerLibrary, registerPublicLibrary } from './public-library.js';
import { financePayments, registerFinance } from './finance.js';
import { indianMobileMessage, indianPhoneMessage, normalizeIndianMobile, normalizeIndianPhone } from './shared/indian-phone.mjs';
import { registerWhatsAppSettings, startWhatsAppReminders, whatsappSettings } from './whatsapp.js';
import { createHash, randomBytes } from 'node:crypto';
import mongoose from 'mongoose';
import { bookingsOverlap, dayMs, fullDayShift, shiftDateAt, validShiftTime as validTime } from './shared/booking-times.mjs';
import { defaultSeatFloor, seatKey, seatMapPosition } from './shared/seat-identity.mjs';

const paymentSchema = new mongoose.Schema({
  amountPaise: Number,
  branch: String,
  date: String,
  method: String,
  upiReference: String,
  voidedAt: Date,
  membership: new mongoose.Schema({ validFrom: String, validUntil: String }, { _id: false }),
  settlesMembership: Boolean,
  collectionId: String,
  collectedBy: String,
});
const paymentRequestSchema = new mongoose.Schema({
  amountPaise: Number,
  status: { type: String, enum: ['pending', 'review', 'paid', 'cancelled', 'declined'] },
  upiUrl: String,
  upiReference: String,
  createdAt: Date,
  booking: new mongoose.Schema({
    branch: String, floor: String, seat: String, shift: String, validFrom: String, validUntil: String,
  }, { _id: false }),
});
const attendanceSchema = new mongoose.Schema({
  day: String,
  branch: String,
  floor: String,
  shift: String,
  seat: String,
  checkedInAt: Date,
  source: { type: String, enum: ['manual'] },
}, { _id: false });
const assignmentSchema = new mongoose.Schema({
  branch: String, floor: String, seat: String, shift: String, validFrom: String, validUntil: String,
  feePaise: Number,
  state: { type: String, enum: ['booked', 'reserved', 'vacated'] },
  type: { type: String, enum: ['fixed', 'floating'] },
}, { _id: false });
const assignmentEventSchema = new mongoose.Schema({
  kind: { type: String, enum: ['assigned', 'reserved', 'moved', 'renewed', 'updated', 'released'] },
  at: Date,
  previous: assignmentSchema,
  assignment: assignmentSchema,
});
const studentSchema = new mongoose.Schema({
  googleId: { type: String, required: true, unique: true },
  name: String,
  whatsappConsentPhone: String,
  loginEmail: { type: String, unique: true, sparse: true },
  registrationAnswer: String,
  intakeBranch: String,
  email: String,
  phone: String,
  address: String,
  age: Number,
  emergencyContact: String,
  photo: { type: String, select: false },
  aadhaarPhoto: { type: String, select: false },
  panPhoto: { type: String, select: false },
  hasAadhaarPhoto: Boolean,
  hasPanPhoto: Boolean,
  seatSlots: { type: [String], default: undefined, select: false },
  assignment: { type: assignmentSchema, default: null },
  assignmentHistory: { type: [assignmentEventSchema], default: undefined, select: false },
  shiftTimings: {
    type: Map,
    of: new mongoose.Schema({ branch: String, shift: String, start: String, end: String }, { _id: false }),
    default: undefined,
  },
  payments: [paymentSchema],
  membershipVerification: new mongoose.Schema({
    validFrom: String, validUntil: String,
    status: { type: String, enum: ['pending', 'paid'] },
  }, { _id: false }),
  paymentRequests: [paymentRequestSchema],
  attendance: [attendanceSchema],
}, { timestamps: true });
studentSchema.index({ seatSlots: 1 }, { unique: true, sparse: true });
studentSchema.index({ 'payments.upiReference': 1 }, { unique: true, sparse: true });

const Student = mongoose.model('StudentProfile', studentSchema);
const Seat = mongoose.model('LibrarySeat', new mongoose.Schema({
  key: { type: String, required: true, unique: true },
  branch: String,
  floor: String,
  seat: String,
  type: { type: String, enum: ['fixed', 'floating'] },
  row: String,
  column: Number,
  batchId: mongoose.Schema.Types.ObjectId,
  positionKey: { type: String, select: false, unique: true, sparse: true },
  attendanceToken: { type: String, select: false, unique: true, sparse: true },
}));
const CheckIn = mongoose.model('AttendanceCode', new mongoose.Schema({
  _id: String,
  branch: String,
  shift: String,
  expiresAt: { type: Date, required: true, expires: 0 },
}));
const MembershipSettings = mongoose.model('MembershipSettings', new mongoose.Schema({
  _id: String,
  renewalMonths: { type: [Number], default: undefined },
  upiId: String,
  registration: { photo: String, extraLabel: String, extraRequired: Boolean },
}));
const Branch = mongoose.model('LibraryBranch', new mongoose.Schema({ _id: String, name: { type: String, required: true },
  address: String, contactPerson: String, phone: String,
}));

async function branchDirectory() {
  const AttendanceStaff = mongoose.model('AttendanceStaff');
  const [registered, legacy, staffList] = await Promise.all([
    Branch.find().select('name address contactPerson phone -_id').lean(),
    Seat.distinct('branch'),
    AttendanceStaff.find({ branch: { $ne: '' } }).select('_id branch').sort({ _id: 1 }).lean(),
  ]);
  const staffByBranch = new Map();
  for (const { _id, branch } of staffList) {
    const key = branch.toLowerCase();
    const list = staffByBranch.get(key) ?? [];
    list.push(_id);
    staffByBranch.set(key, list);
  }
  const entries = new Map(legacy.map((name) => [name, { name, staff: staffByBranch.get(name.toLowerCase()) ?? [] }]));
  for (const entry of registered) {
    entries.set(entry.name, { ...entry, staff: staffByBranch.get(entry.name.toLowerCase()) ?? [] });
  }
  return [...entries.values()].sort((a, b) => a.name.localeCompare(b.name));
}

async function branchNames() {
  return (await branchDirectory()).map(({ name }) => name);
}

async function findBranch(name) {
  const registered = await Branch.findById(name.toLowerCase()).lean();
  if (registered) return registered.name;
  const seat = await Seat.findOne({ branch: name }).collation({ locale: 'en', strength: 2 }).select('branch').lean();
  return seat?.branch;
}

const BranchShiftDefault = mongoose.model('BranchShiftDefault', new mongoose.Schema({
  _id: String,
  branch: String,
  shift: String,
  start: String,
  end: String,
  feePaise: Number,
}));
const BookingSchedule = mongoose.model('BookingSchedule', new mongoose.Schema({
  _id: String,
  revision: Number,
}));
const localBookingUpdates = new Map();
const membershipSettingsId = 'membership';
const defaultRenewalMonths = [1, 3, 6];
const merchantUpiId = () => process.env.MERCHANT_UPI_ID?.trim() ?? '';
const validUpiId = (value) => value.length <= 254 && /^[a-z0-9._-]+@[a-z0-9.-]+$/i.test(value);
const codeKey = (code) => createHash('sha256').update(code).digest('hex');
const timeZone = 'Asia/Kolkata';
const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
const checkInTimeFormat = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const today = () => dayFormat.format(new Date());
const checkInLifetime = 5 * 60_000;
const shifts = ['Morning', 'Afternoon', 'Evening', 'Night', fullDayShift];
const shiftTimingKey = (branch, shift) => Buffer.from(JSON.stringify([branch.toLowerCase(), shift])).toString('base64url');
const legacySeatKey = (branch, seat) => JSON.stringify([branch.toLowerCase(), seat.toLowerCase()]);
const seatCollation = { locale: 'en', strength: 2 };
const ownerFields = 'name email phone address age emergencyContact registrationAnswer intakeBranch hasAadhaarPhoto hasPanPhoto createdAt assignment payments membershipVerification shiftTimings';
const registrationSettings = (settings) => ({ photo: settings?.registration?.photo ?? 'required',
  extraLabel: settings?.registration?.extraLabel ?? '', extraRequired: settings?.registration?.extraRequired ?? false });
const normalizedEmail = (value) => typeof value === 'string' ? value.trim().toLowerCase() : '';
const validEmail = (value) => value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const placeholderId = (email) => 'owner:' + email;

function legacySeatFloors(seats) {
  return new Map(seats.filter(({ key, branch, seat }) => key === legacySeatKey(branch, seat))
    .map(({ key, floor }) => [key, floor]));
}

function seatWithFloor(record, legacyFloors) {
  if (!record?.branch || !record.seat || record.floor) return record;
  return { ...record, floor: legacyFloors.get(legacySeatKey(record.branch, record.seat)) ?? defaultSeatFloor };
}

function seatPositionKey(branch, floor, position) {
  return JSON.stringify([branch.toLowerCase(), floor.toLowerCase(), position.row, position.column]);
}

function mapColumn(value) {
  return (typeof value === 'string' || typeof value === 'number') && /^(?:[1-9]|1\d|2[0-4])$/.test(value)
    ? Number(value) : undefined;
}

async function seatLayoutConflicts(branch, floor, seats, movingId) {
  const labels = [...new Set(seats.flatMap(({ seat, row, column }) => [
    seat, ...(row && column ? [row + column, row + '-' + column] : []),
  ]))];
  const keys = labels.map((label) => legacySeatKey(branch, label));
  const inventory = await Seat.find({ $or: [{ branch, floor }, { key: { $in: keys } }] })
    .collation(seatCollation).select('key branch floor seat row column').lean();
  const existing = inventory.filter((seat) => seat.branch.toLowerCase() === branch.toLowerCase() &&
    seat.floor.toLowerCase() === floor.toLowerCase());
  const existingLabels = new Set(existing.map((seat) => seatKey(seat.branch, seat.floor, seat.seat)));
  const oldFloors = legacySeatFloors(inventory);
  const unmatched = labels.filter((label) => !existingLabels.has(seatKey(branch, floor, label)) &&
    !oldFloors.has(legacySeatKey(branch, label)));
  const legacyAssignments = floor.toLowerCase() === defaultSeatFloor.toLowerCase() && unmatched.length
    ? await Student.distinct('assignment.seat', {
      'assignment.branch': branch, 'assignment.seat': { $in: unmatched }, 'assignment.floor': null,
      'assignment.state': { $ne: 'vacated' },
    }).collation(seatCollation) : [];
  const occupied = new Set();
  for (const seat of existing) {
    if (movingId?.equals(seat._id)) continue;
    const position = seatMapPosition(seat);
    if (position) occupied.add(seatPositionKey(branch, floor, position));
  }
  return { existingLabels, occupied, legacyLabels: new Set(legacyAssignments.map((label) => seatKey(branch, floor, label))) };
}

async function resolveSeatFloor(record) {
  if (!record?.branch || !record.seat || record.floor) return record;
  const legacySeat = await Seat.findOne({ key: legacySeatKey(record.branch, record.seat) }).select('floor').lean();
  return { ...record, floor: legacySeat?.floor ?? defaultSeatFloor };
}

function sameSeat(first, second) {
  if (!first?.branch || !first.floor || !first.seat || !second?.branch || !second.floor || !second.seat) return false;
  return seatKey(first.branch, first.floor, first.seat) === seatKey(second.branch, second.floor, second.seat);
}

function seatsByLabel(branch, seat, session = null) {
  return Seat.find({ branch, seat }).collation(seatCollation).session(session).lean();
}

async function resolveBookingSeat(branch, floor, seat, session) {
  const inventory = await seatsByLabel(branch, seat, session);
  if (!inventory.some((item) => item.key === legacySeatKey(branch, seat) ||
      sameSeat(item, { branch, floor: defaultSeatFloor, seat }))) {
    const legacy = await Student.findOne({
      'assignment.branch': branch, 'assignment.seat': seat, 'assignment.floor': null,
      'assignment.state': { $ne: 'vacated' },
    }).collation(seatCollation).select('assignment').session(session).lean();
    if (legacy) inventory.push({ ...legacy.assignment, floor: defaultSeatFloor });
  }
  return { inventory, seat: floor
    ? inventory.find((item) => sameSeat(item, { branch, floor, seat }))
    : inventory.length === 1 ? inventory[0] : null };
}

function assignmentTiming(student, defaults) {
  const { branch, shift } = student.assignment;
  const key = shiftTimingKey(branch, shift);
  return student.shiftTimings?.[key] ?? defaults.get(key);
}

function configuredShiftTiming(student, branch, shift) {
  const key = shiftTimingKey(branch, shift);
  return student.shiftTimings?.[key] ?? BranchShiftDefault.findById(key).lean();
}

function createsBookingConflict(booking, bookings, previousDefaults, updatedDefaults, timing) {
  const { assignment } = booking;
  const previousTiming = assignmentTiming(booking, previousDefaults);
  return bookings.some((other) => {
    if (booking._id.equals(other._id) || !sameSeat(other.assignment, assignment)) {
      return false;
    }
    return bookingsOverlap(assignment, timing, other.assignment, assignmentTiming(other, updatedDefaults)) &&
      !bookingsOverlap(assignment, previousTiming, other.assignment, assignmentTiming(other, previousDefaults));
  });
}

async function updateBookingSchedule(branch, update) {
  const keys = [...new Set([branch].flat().map((name) => name.toLowerCase()))].sort();
  const server = await mongoose.connection.db.admin().command({ hello: 1 });
  if (server.setName || server.msg === 'isdbgrid') {
    await BookingSchedule.init();
    for (const key of keys) {
      try {
        await BookingSchedule.updateOne({ _id: key }, { $setOnInsert: { revision: 0 } }, { upsert: true });
      } catch (error) {
        if (error.code !== 11000) throw error;
      }
    }
    return mongoose.connection.transaction(async (session) => {
      // Updating the same document serializes booking and timing changes across API processes.
      for (const key of keys) {
        await BookingSchedule.updateOne({ _id: key }, { $inc: { revision: 1 } }, { session });
      }
      return update(session);
    });
  }

  // The local launcher uses one API process and a standalone MongoDB server.
  const previous = keys.map((key) => localBookingUpdates.get(key)?.catch(() => {}));
  const current = Promise.all(previous).then(() => update(null));
  for (const key of keys) localBookingUpdates.set(key, current);
  try {
    return await current;
  } finally {
    for (const key of keys) {
      if (localBookingUpdates.get(key) === current) localBookingUpdates.delete(key);
    }
  }
}

function seatAssignments(branch, session) {
  return Student.find({ 'assignment.branch': branch, 'assignment.state': { $ne: 'vacated' } })
    .collation({ locale: 'en', strength: 2 }).select('assignment shiftTimings').session(session).lean();
}

async function branchSeatFloors(branch, session) {
  const seats = await Seat.find(branch ? { branch } : {}).collation(seatCollation)
    .select('key branch floor seat').session(session).lean();
  return legacySeatFloors(seats);
}

function studentWithSeatFloor(student, floors) {
  return { ...student, assignment: seatWithFloor(student.assignment, floors) };
}

async function branchTimings(branch, session) {
  const settings = await BranchShiftDefault.find({ branch }).session(session).lean();
  return new Map(settings.map((setting) => [setting._id, setting]));
}

function pendingVerification({ validFrom, validUntil }) {
  return {
    'membershipVerification.validFrom': validFrom,
    'membershipVerification.validUntil': validUntil,
    'membershipVerification.status': 'pending',
  };
}

function membershipTerm(assignment) {
  const { validFrom, validUntil } = assignment ?? {};
  return validFrom && validUntil ? { validFrom, validUntil } : undefined;
}

function assignmentChange(previous, assignment, renewing) {
  if (assignment.state === 'reserved' && previous?.state !== 'reserved') return 'reserved';
  if (!previous || previous.state === 'vacated' || previous.state === 'reserved' && assignment.state === 'booked') return 'assigned';
  const seatChanged = !sameSeat(previous, assignment) || previous.shift !== assignment.shift;
  const datesChanged = previous.validFrom !== assignment.validFrom || previous.validUntil !== assignment.validUntil;
  if (datesChanged && assignment.validUntil > previous.validUntil &&
    (renewing || !seatChanged && assignment.validFrom > previous.validUntil)) return 'renewed';
  if (seatChanged) return 'moved';
  if (datesChanged || previous.feePaise !== assignment.feePaise || previous.type !== assignment.type ||
    (previous.state ?? 'booked') !== assignment.state) return 'updated';
  return null;
}

function membershipReceipts(term, payments) {
  return term ? payments.filter((payment) => !payment.voidedAt && payment.amountPaise > 0 &&
    (payment.membership
      ? payment.membership.validFrom === term.validFrom && payment.membership.validUntil === term.validUntil
      : payment.date >= term.validFrom && payment.date <= term.validUntil)) : [];
}

function membershipPayment({ assignment, payments = [], membershipVerification }) {
  const term = membershipTerm(assignment);
  const feePaise = assignment?.feePaise ?? null;
  const receipts = membershipReceipts(term, payments);
  const receivedPaise = receipts.reduce((total, payment) => total + payment.amountPaise, 0);
  const balancePaise = feePaise === null ? null : Math.max(0, feePaise - receivedPaise);
  const covered = Boolean(term && !['vacated', 'reserved'].includes(assignment.state) &&
    (balancePaise === null ? receipts.some(({ settlesMembership }) => settlesMembership !== false) : balancePaise === 0));
  const verificationPending = Boolean(term && membershipVerification?.status === 'pending' &&
    membershipVerification.validFrom === term.validFrom && membershipVerification.validUntil === term.validUntil);
  const paid = covered && !verificationPending;
  let paidOn = null;
  if (paid) {
    let runningTotal = 0;
    for (const receipt of receipts.filter(({ date }) => validDate(date)).sort((a, b) => a.date.localeCompare(b.date))) {
      runningTotal += receipt.amountPaise;
      if (feePaise === null ? receipt.settlesMembership !== false : runningTotal >= feePaise) {
        paidOn = receipt.date;
        break;
      }
    }
  }
  return { feePaise, receivedPaise, balancePaise, paid, paidOn, covered, verificationPending };
}

function membershipPaid(student) {
  return membershipPayment(student).paid;
}

function ownerStudentView({ payments, membershipVerification, hasAadhaarPhoto, hasPanPhoto, ...student }) {
  const payment = membershipPayment({ assignment: student.assignment, payments, membershipVerification });
  return {
    ...student,
    hasAadhaarPhoto: Boolean(hasAadhaarPhoto),
    hasPanPhoto: Boolean(hasPanPhoto),
    membershipPaid: payment.paid,
    membershipPayment: payment,
  };
}

async function ownerStudentWithSeatFloor(student) {
  return ownerStudentView({ ...student, assignment: await resolveSeatFloor(student.assignment) });
}

function paymentAmount(value) {
  return typeof value === 'string' && /^\d{1,7}(?:\.\d{1,2})?$/.test(value)
    ? Math.round(Number(value) * 100) : 0;
}
const manualPaymentMethods = ['UPI', 'Cash', 'Other'];

function paymentRequestView({ _id, amountPaise, status, upiReference, upiUrl, booking, createdAt }) {
  return {
    _id, amountPaise, status, upiReference, booking,
    requestedOn: createdAt ? dayFormat.format(createdAt) : undefined,
    ...(status === 'pending' && { upiUrl }),
  };
}

function shortText(value) {
  return typeof value === 'string' && value.trim().length <= 80 ? value.trim() : '';
}

export function validDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}

function attendanceAssignment(day, branch, shift) {
  return {
    ...(branch && { 'assignment.branch': branch }),
    ...(shift && { 'assignment.shift': { $in: [shift, shifts.at(-1)] } }),
    'assignment.state': { $nin: ['reserved', 'vacated'] },
    'assignment.validFrom': { $lte: day },
    'assignment.validUntil': { $gte: day },
  };
}

function attendanceSelection(input) {
  const branch = shortText(input?.branch);
  const { day, shift } = input ?? {};
  return branch && shifts.includes(shift) && validDate(day) && day <= today()
    ? { day, branch, shift } : null;
}

export function validPhoto(value) {
  if (typeof value !== 'string') return false;
  const match = /^data:image\/(jpeg|png);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value);
  if (!match) return false;
  const bytes = Buffer.from(match[2], 'base64');
  if (bytes.length > 512 * 1024) return false;
  return bytes.subarray(0, match[1] === 'jpeg' ? 3 : 8).toString('hex') ===
    (match[1] === 'jpeg' ? 'ffd8ff' : '89504e470d0a1a0a');
}

async function studentView(student, day = today()) {
  if (!student) return { status: 'unregistered', today: day };
  const { assignment, name, payments, attendance } = student;
  const visibleAssignment = assignment?.state === 'reserved' ? null : await resolveSeatFloor(assignment);
  const timing = visibleAssignment?.branch && visibleAssignment.shift
    ? await configuredShiftTiming(student, visibleAssignment.branch, visibleAssignment.shift)
    : null;
  const weekStart = new Date(Date.parse(day) - 6 * dayMs).toISOString().slice(0, 10);
  const payment = membershipPayment(student);
  return {
    status: visibleAssignment ? 'approved' : 'pending',
    id: student._id,
    name,
    email: student.email,
    phone: student.phone,
    whatsappReminders: !!student.whatsappConsentPhone && student.whatsappConsentPhone === normalizeIndianMobile(student.phone),
    address: student.address,
    age: student.age,
    emergencyContact: student.emergencyContact,
    hasAadhaarPhoto: Boolean(student.hasAadhaarPhoto),
    hasPanPhoto: Boolean(student.hasPanPhoto),
    assignment: visibleAssignment,
    membershipPaid: payment.paid,
    membershipPayment: payment,
    shiftTiming: timing,
    today: day,
    daysLeft: visibleAssignment ? Math.max(0, (Date.parse(visibleAssignment.validUntil) -
      Math.max(Date.parse(visibleAssignment.validFrom), Date.parse(day))) / dayMs + 1) : null,
    payments: payments.filter(({ voidedAt }) => !voidedAt).sort((first, second) => second.date.localeCompare(first.date)),
    paymentRequests: (student.paymentRequests ?? []).map(paymentRequestView).reverse(),
    attendance: attendance.filter((entry) => entry.day >= weekStart && entry.day <= day)
      .sort((first, second) => second.day.localeCompare(first.day)),
  };
}

export function startStudentReminders() {
  return startWhatsAppReminders({ Student, today, membershipPayment, profilePhone: normalizeIndianMobile, validDate });
}

export function registerPublicStudentLibrary(app, origin, localOrigin) {
  registerPublicLibrary(app, { branchNames, BranchShiftDefault, shifts, origin, localOrigin });
}

export function registerStudentPortal(router, requireRole, origin, requireAttendanceAccess, studentPhone) {
  const studentOnly = requireRole('student');
  const ownerOnly = requireRole('superadmin');
  registerWhatsAppSettings(router, ownerOnly);
  registerFinance(router, ownerOnly, { branchNames, findBranch, Student, today, validDate, paymentAmount });
  registerOwnerLibrary(router, ownerOnly, { validPhoto });

  router.get('/student', studentOnly, async (req, res) => {
    const student = await Student.findOne({ googleId: req.identity.googleId }).lean();
    const view = await studentView(student);
    if (!student) {
      view.registration = registrationSettings(await MembershipSettings.findById(membershipSettingsId).lean());
    }
    res.json(view);
  });

  router.post('/student/register', studentOnly, async (req, res) => {
    const { googleId, email, phone } = req.identity;
    const existing = await Student.findOne({ googleId }).lean();
    if (existing) return res.json(await studentView(existing));
    const settings = registrationSettings(await MembershipSettings.findById(membershipSettingsId).lean());
    const name = shortText(req.body?.name);
    const { photo, aadhaarPhoto, panPhoto } = req.body ?? {};
    const answer = typeof req.body?.registrationAnswer === 'string' ? req.body.registrationAnswer.trim() : '';
    if (!name || (settings.photo === 'required' && !photo) ||
        (settings.photo !== 'hidden' && photo !== undefined && !validPhoto(photo))) {
      return res.status(400).json({ error: 'Enter your name and follow the photo requirement shown on the form.' });
    }
    if (aadhaarPhoto !== undefined && !validPhoto(aadhaarPhoto)) {
      return res.status(400).json({ error: 'Choose a JPEG or PNG Aadhaar card photo up to 512 KB.' });
    }
    if (panPhoto !== undefined && !validPhoto(panPhoto)) {
      return res.status(400).json({ error: 'Choose a JPEG or PNG PAN card photo up to 512 KB.' });
    }
    if (settings.extraLabel && (answer.length > 150 || (settings.extraRequired && !answer))) {
      return res.status(400).json({ error: 'Complete the additional registration field using up to 150 characters.' });
    }
    const loginEmail = normalizedEmail(email);
    const details = {
      name,
      ...(settings.photo !== 'hidden' && photo && { photo }),
      ...(aadhaarPhoto && { aadhaarPhoto, hasAadhaarPhoto: true }),
      ...(panPhoto && { panPhoto, hasPanPhoto: true }),
      ...(settings.extraLabel && answer && { registrationAnswer: settings.extraLabel + ': ' + answer }),
    };
    await Student.init();
    let student;
    try {
      student = await Student.findOneAndUpdate({ googleId: placeholderId(loginEmail), loginEmail },
        { $set: { ...details, googleId } }, { returnDocument: 'after' }).lean();
      student ??= await Student.findOneAndUpdate({ googleId },
        { $setOnInsert: { googleId, email: loginEmail, loginEmail, phone, ...details } },
        { upsert: true, returnDocument: 'after' }).lean();
    } catch (error) {
      if (error.code !== 11000) throw error;
      student = await Student.findOne({ googleId }).lean();
      if (!student) return res.status(409).json({ error: 'This sign-in email is already linked to a student record.' });
    }
    res.json(await studentView(student));
  });

  const documentFields = { aadhaar: ['aadhaarPhoto', 'hasAadhaarPhoto'], pan: ['panPhoto', 'hasPanPhoto'] };

  function applyDocumentUpdates(body, set, unset) {
    for (const [kind, [field, flag]] of Object.entries(documentFields)) {
      const value = body?.[field];
      if (value === undefined) continue;
      if (value === null) {
        if (unset) {
          unset[field] = 1;
          unset[flag] = 1;
        }
        continue;
      }
      if (!validPhoto(value)) {
        return `Choose a JPEG or PNG ${kind === 'aadhaar' ? 'Aadhaar' : 'PAN'} card photo up to 512 KB.`;
      }
      set[field] = value;
      set[flag] = true;
    }
    return null;
  }

  router.post(['/student/profile', '/student/name'], studentOnly, async (req, res) => {
    const name = shortText(req.body?.name);
    if (!name) return res.status(400).json({ error: 'Enter a full name up to 80 characters.' });
    const photo = req.path === '/student/profile' ? req.body?.photo : undefined;
    if (photo !== undefined && !validPhoto(photo)) {
      return res.status(400).json({ error: 'Choose a JPEG or PNG photo up to 512 KB.' });
    }
    const details = {};
    const unset = {};
    if (req.path === '/student/profile') {
      const { phone, email, address, age, emergencyContact } = req.body;
      if (phone !== undefined) {
        details.phone = normalizeIndianMobile(phone);
        if (!details.phone) return res.status(400).json({ error: indianMobileMessage });
      }
      if (email !== undefined) {
        details.email = typeof email === 'string' ? email.trim().toLowerCase() : '';
        if (details.email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(details.email)) {
          return res.status(400).json({ error: 'Enter a valid contact email.' });
        }
      }
      if (address !== undefined) {
        details.address = typeof address === 'string' ? address.trim() : '';
        if (!details.address || details.address.length > 500) {
          return res.status(400).json({ error: 'Enter an address up to 500 characters.' });
        }
      }
      if (age !== undefined) {
        if (!Number.isInteger(age) || age < 1 || age > 120) {
          return res.status(400).json({ error: 'Enter an age between 1 and 120.' });
        }
        details.age = age;
      }
      if (emergencyContact !== undefined) {
        details.emergencyContact = normalizeIndianPhone(emergencyContact);
        if (!details.emergencyContact) return res.status(400).json({ error: `Emergency contact. ${indianPhoneMessage}` });
      }
      const docError = applyDocumentUpdates(req.body, details, unset);
      if (docError) return res.status(400).json({ error: docError });
    }
    const update = { $set: { name, ...details, ...(photo !== undefined && { photo }) } };
    if (Object.keys(unset).length) update.$unset = unset;
    const student = await Student.findOneAndUpdate({ googleId: req.identity.googleId },
      update, { returnDocument: 'after' }).lean();
    if (!student) return res.status(404).json({ error: 'Submit your registration before editing your profile.' });
    res.json(await studentView(student));
  });

  router.post('/student/whatsapp-reminders', studentOnly, async (req, res) => {
    const { enabled } = req.body ?? {};
    if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'Choose whether to receive reminders.' });
    const filter = { googleId: req.identity.googleId };
    const student = await Student.findOne(filter).select('phone').lean();
    if (!student) return res.status(404).json({ error: 'Complete student registration first.' });
    const phone = normalizeIndianMobile(student.phone);
    if (enabled && !phone) return res.status(400).json({ error: 'Save a mobile number in your student profile first.' });
    const updated = await Student.findOneAndUpdate({ ...filter, ...(enabled && { phone: student.phone }) },
      enabled ? { $set: { whatsappConsentPhone: phone } } : { $unset: { whatsappConsentPhone: 1 } },
      { returnDocument: 'after' }).lean();
    if (!updated) return res.status(409).json({ error: 'Your mobile number changed. Try enabling reminders again.' });
    res.json(await studentView(updated));
  });

  router.get('/student/photo', studentOnly, async (req, res) => {
    const student = await Student.findOne({ googleId: req.identity.googleId }).select('+photo').lean();
    if (!student?.photo) return res.sendStatus(404);
    sendPhoto(res, student.photo);
  });

  router.get('/student/documents/:kind', studentOnly, async (req, res) => {
    const field = documentFields[req.params.kind]?.[0];
    if (!field) return res.sendStatus(404);
    const student = await Student.findOne({ googleId: req.identity.googleId }).select('+' + field).lean();
    if (!student?.[field]) return res.sendStatus(404);
    sendPhoto(res, student[field]);
  });

  router.post('/student/check-in', studentOnly, async (req, res) => {
    const { code, studentId } = req.body ?? {};
    const now = new Date();
    const scanDate = dayFormat.format(now);
    if (typeof studentId !== 'string' || !mongoose.isObjectIdOrHexString(studentId)) {
      return res.status(400).json({ error: 'A valid student ID is required for check-in.' });
    }
    if (typeof code !== 'string' || !/^[\w-]{32}$/.test(code)) {
      return res.status(400).json({ error: 'Scan a valid attendance QR.' });
    }
    const seatQr = await Seat.findOne({ attendanceToken: code }).lean();
    const checkIn = seatQr ?? await CheckIn.findOne({ _id: codeKey(code), expiresAt: { $gt: now } }).lean();
    if (!checkIn) {
      return res.status(400).json({ error: 'This attendance QR has expired. Scan the current QR at your branch.' });
    }
    const { googleId } = req.identity;
    const studentFilter = { _id: studentId, googleId };
    const assigned = await Student.findOne(studentFilter)
      .select('assignment payments membershipVerification shiftTimings').lean();
    if (!assigned) return res.status(403).json({ error: 'This student ID does not match your signed-in account.' });

    const { assignment } = assigned;
    const location = await resolveSeatFloor(assignment);
    const shift = seatQr ? assignment?.shift : checkIn.shift;
    const matchesQr = assignment?.branch && assignment.seat && shifts.includes(assignment.shift) &&
      shifts.includes(shift) && !['reserved', 'vacated'].includes(assignment.state) &&
      (seatQr ? sameSeat(seatQr, location) : assignment.branch === checkIn.branch &&
        (assignment.shift === shift || assignment.shift === fullDayShift));
    const invalidAssignment = 'This QR does not match an active seat assignment for your account.';
    if (!matchesQr) return res.status(403).json({ error: invalidAssignment });

    const { branch, seat, validFrom, validUntil } = assignment;
    const scanTime = checkInTimeFormat.format(now);
    const timing = shift === fullDayShift ? null : await configuredShiftTiming(assigned, branch, shift);
    const shiftDate = shiftDateAt(shift, timing, scanDate, scanTime);
    if (!shiftDate) {
      const error = timing ? 'Check-in is only available during your shift hours (IST).'
        : 'Shift hours are not configured. Ask staff to set your shift hours.';
      return res.status(403).json({ error });
    }
    const day = assignment.shift === fullDayShift ? scanDate : shiftDate;
    if (!validDate(validFrom) || !validDate(validUntil) || day < validFrom || day > validUntil) {
      return res.status(403).json({ error: invalidAssignment });
    }
    if (!membershipPaid(assigned)) {
      return res.status(402).json({ error: 'Membership payment must be confirmed before check-in.' });
    }
    const filter = {
      ...studentFilter,
      ...attendanceAssignment(day, branch, assignment.shift),
      'assignment.seat': seat,
      'assignment.floor': assignment.floor ?? null,
      'assignment.shift': assignment.shift,
      $and: [{ 'assignment.validFrom': validFrom, 'assignment.validUntil': validUntil }],
      $nor: [pendingVerification({ validFrom, validUntil })],
    };
    const student = await Student.findOneAndUpdate({ ...filter, 'attendance.day': { $ne: day } },
      { $push: { attendance: { day, branch, floor: location.floor, seat, shift, checkedInAt: now } } },
      { returnDocument: 'after' }).lean() ?? await Student.findOne({ ...filter, 'attendance.day': day }).lean();
    if (!student) return res.status(403).json({ error: invalidAssignment });
    res.json({ ...await studentView(student, scanDate), checkIn: student.attendance.find((entry) => entry.day === day) });
  });

  router.get(['/owner/attendance', '/staff/attendance'], requireAttendanceAccess, async (req, res) => {
    if (req.staffPermissions && (!req.attendanceBranch || !req.staffPermissions.includes('attendance'))) return res.sendStatus(403);
    const { day, shift = '', branch: branchFilter = '' } = req.query;
    const branch = shortText(branchFilter);
    if (!validDate(day) || day > today() || (branchFilter !== '' && !branch) ||
      (shift !== '' && !shifts.includes(shift))) {
      return res.status(400).json({ error: 'Choose valid attendance filters and a date up to today.' });
    }
    if (req.staffPermissions && branch !== req.attendanceBranch) {
      return res.status(403).json({ error: 'You can only view attendance for your assigned branch.' });
    }
    const eligible = attendanceAssignment(day, branch, shift);
    const recorded = { day, ...(branch && { branch }), ...(shift && { shift }) };
    const [students, floors] = await Promise.all([
      Student.find({ $or: [eligible, { attendance: { $elemMatch: recorded } }] })
        .select(ownerFields).select({ attendance: { $elemMatch: req.attendanceBranch ? recorded : { day } } })
        .sort({ name: 1, _id: 1 }).lean(),
      branchSeatFloors(branch),
    ]);
    res.json({ students: students.map(({ _id, name, assignment, attendance, payments, membershipVerification }) => {
      const entry = attendance?.[0] ?? null;
      const seatRecord = seatWithFloor(entry && (!branch || entry.branch === branch) && (!shift || entry.shift === shift)
        ? entry : assignment, floors);
      return {
        _id, name, branch: seatRecord?.branch, floor: seatRecord?.floor, shift: seatRecord?.shift, seat: seatRecord?.seat,
        attendance: entry,
        ...((!req.staffPermissions || (req.staffPermissions.includes('mark') && assignment?.branch === req.attendanceBranch)) &&
          { paymentPending: !membershipPaid({ assignment, payments, membershipVerification }) }),
      };
    }) });
  });

  router.post(['/owner/attendance/:id/present', '/staff/attendance/:id/present'], requireAttendanceAccess, async (req, res) => {
    if (req.staffPermissions && (!req.attendanceBranch || !req.staffPermissions.includes('mark'))) return res.sendStatus(403);
    const selection = attendanceSelection(req.body);
    if (!selection) return res.status(400).json({ error: 'Choose a branch, shift and a date up to today.' });
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.sendStatus(404);
    const { day, branch, shift } = selection;
    if (req.staffPermissions && branch !== req.attendanceBranch) {
      return res.status(403).json({ error: 'You can only mark attendance for your assigned branch.' });
    }
    const filter = { _id: req.params.id, ...attendanceAssignment(day, branch, shift) };
    const student = await Student.findOne(filter).select('assignment payments membershipVerification').lean();
    const seat = student?.assignment?.seat;
    if (!seat) return res.status(409).json({ error: 'No eligible seat assignment for the selected date, branch and shift.' });
    if (!membershipPaid(student)) return res.status(402).json({ error: 'Confirm membership payment before marking attendance.' });
    const { validFrom, validUntil } = student.assignment;
    const { floor } = await resolveSeatFloor(student.assignment);
    const currentTerm = { ...filter, 'assignment.seat': seat, 'assignment.floor': student.assignment.floor ?? null,
      $nor: [pendingVerification({ validFrom, validUntil })],
      $and: [{ 'assignment.validFrom': validFrom, 'assignment.validUntil': validUntil }] };
    const entry = { ...selection, seat, floor, checkedInAt: new Date(), source: 'manual' };
    const updated = await Student.updateOne({ ...currentTerm, 'attendance.day': { $ne: day } },
      { $push: { attendance: entry } });
    if (updated.modifiedCount) return res.json({ attendance: entry });
    const existing = await Student.findOne({ ...currentTerm, 'attendance.day': day })
      .select({ attendance: { $elemMatch: { day } } }).lean();
    if (!existing?.attendance?.[0]) {
      return res.status(409).json({ error: 'This student has no eligible assignment for the selected date, branch and shift.' });
    }
    if (req.attendanceBranch && existing.attendance[0].branch !== req.attendanceBranch) return res.sendStatus(409);
    res.json({ attendance: existing.attendance[0] });
  });

  const staffAction = (permission) => (req, res, next) => {
    if (!req.attendanceBranch || !req.staffPermissions?.includes(permission)) return res.sendStatus(403);
    if (req.body?.branch !== req.attendanceBranch) return res.status(409).json({ error: 'Branch access changed. Refresh the staff portal.' });
    next();
  };

  function branchStudents(branch) {
    return { $or: [{ 'assignment.branch': branch, 'assignment.state': { $ne: 'vacated' } }, { assignment: null, intakeBranch: branch }] };
  }

  router.post('/staff/students/create', requireAttendanceAccess, staffAction('addStudent'), async (req, res) => {
    const name = shortText(req.body.name);
    const email = normalizedEmail(req.body.email);
    if (!name || !validEmail(email)) return res.status(400).json({ error: 'Enter a name and valid student email.' });
    if (await Student.exists({ email }).collation({ locale: 'en', strength: 2 })) return res.status(409).json({ error: 'Email already registered.' });
    try {
      await Student.create({ name, email, loginEmail: email, googleId: placeholderId(email), intakeBranch: req.attendanceBranch });
    } catch (error) {
      if (error.code !== 11000) throw error;
      return res.status(409).json({ error: 'Email already registered.' });
    }
    res.status(201).json({ saved: true });
  });

  router.post('/staff/students/:id/edit', requireAttendanceAccess, staffAction('editStudent'), async (req, res) => {
    const name = shortText(req.body.name);
    if (!name || !mongoose.isObjectIdOrHexString(req.params.id)) return res.sendStatus(400);
    const changed = await Student.updateOne({ _id: req.params.id, ...branchStudents(req.attendanceBranch) }, { $set: { name } });
    if (!changed.matchedCount) return res.sendStatus(404);
    res.json({ saved: true });
  });

  router.post('/staff/students/:id/delete', requireAttendanceAccess, staffAction('removeStudent'), async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.sendStatus(400);
    const student = await Student.findOne({ _id: req.params.id, intakeBranch: req.attendanceBranch, assignment: null }).select('email').lean();
    if (!student) return res.sendStatus(404);
    const result = await Student.deleteOne({ _id: student._id, intakeBranch: req.attendanceBranch, assignment: null,
      googleId: placeholderId(student.email), 'payments.0': { $exists: false }, 'paymentRequests.0': { $exists: false }, 'attendance.0': { $exists: false } });
    if (!result.deletedCount) return res.status(409).json({ error: 'Only an unused, unclaimed registration can be deleted.' });
    res.json({ removed: true });
  });

  router.post('/staff/seats/:id/edit', requireAttendanceAccess, staffAction('editSeat'), async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id) || !['fixed', 'floating'].includes(req.body.type)) return res.sendStatus(400);
    const changed = await Seat.updateOne({ _id: req.params.id, branch: req.attendanceBranch }, { $set: { type: req.body.type } });
    if (!changed.matchedCount) return res.sendStatus(404);
    res.json({ saved: true });
  });

  async function deleteSeat(req, res) {
    const ids = req.params.id ? [req.params.id] : req.body?.ids;
    if (!Array.isArray(ids) || !ids.length || ids.length > 26 * 24 ||
      !ids.every((id) => mongoose.isObjectIdOrHexString(id))) return res.sendStatus(400);
    const uniqueIds = [...new Set(ids.map((id) => id.toLowerCase()))];
    const filter = { _id: { $in: uniqueIds }, ...(req.attendanceBranch && { branch: req.attendanceBranch }) };
    const target = await Seat.findOne(filter).select('branch floor').lean();
    if (!target) return res.sendStatus(404);
    const result = await updateBookingSchedule(target.branch, async (session) => {
      const seats = await Seat.find(filter).session(session).lean();
      if (seats.length !== uniqueIds.length) return { status: 404, error: 'The selection changed. Refresh the seat map.' };
      if (seats.some(({ branch, floor }) => branch.toLowerCase() !== target.branch.toLowerCase() ||
        floor.toLowerCase() !== target.floor.toLowerCase())) {
        return { status: 400, error: 'Choose seats from the same floor and branch.' };
      }
      const inventory = await Seat.find({ branch: target.branch, seat: { $in: seats.map(({ seat }) => seat) } })
        .collation(seatCollation).session(session).lean();
      const floors = legacySeatFloors(inventory);
      const matches = seats.flatMap(({ branch, floor, seat }) => {
        const legacyFloor = floors.get(legacySeatKey(branch, seat)) ?? defaultSeatFloor;
        const assignment = { 'assignment.seat': seat, 'assignment.floor': floor };
        return legacyFloor.toLowerCase() === floor.toLowerCase()
          ? [assignment, { ...assignment, 'assignment.floor': null }]
          : [assignment];
      });
      const blockingAssignment = req.attendanceBranch ? {} : { 'assignment.state': { $ne: 'vacated' } };
      const linked = await Student.findOne({ 'assignment.branch': target.branch, ...blockingAssignment, $or: matches })
        .select('assignment.seat').collation(seatCollation).session(session).lean();
      if (linked) return { status: 409, error: req.attendanceBranch
        ? 'This seat is linked to a student assignment.'
        : `Remove the booking or reservation for ${linked.assignment.seat} before deleting.` };

      for (const seat of seats) {
        if (seat.key !== legacySeatKey(seat.branch, seat.seat)) continue;
        // Keep the original floor on records that used to infer it from this seat.
        await Student.updateMany({ 'assignment.branch': seat.branch, 'assignment.seat': seat.seat, 'assignment.floor': null },
          { $set: { 'assignment.floor': seat.floor } }, { collation: seatCollation, session });
        await Student.updateMany({ attendance: { $elemMatch: { branch: seat.branch, seat: seat.seat, floor: null } } },
          { $set: { 'attendance.$[entry].floor': seat.floor } }, {
            arrayFilters: [{ 'entry.branch': seat.branch, 'entry.seat': seat.seat, 'entry.floor': null }],
            collation: seatCollation,
            session,
          });
      }
      const { deletedCount } = await Seat.deleteMany(filter, { session });
      return { deletedCount };
    });
    if (result.error) return res.status(result.status).json({ error: result.error });
    res.json({ removed: true, count: result.deletedCount });
  }

  router.post('/staff/seats/:id/delete', requireAttendanceAccess, staffAction('removeSeat'), deleteSeat);
  router.post('/owner/seats/:id/delete', ownerOnly, deleteSeat);
  router.post('/owner/seats/delete', ownerOnly, deleteSeat);

  router.post('/staff/attendance/:id/delete', requireAttendanceAccess, staffAction('removeAttendance'), async (req, res) => {
    const { day, shift } = req.body;
    if (!mongoose.isObjectIdOrHexString(req.params.id) || !validDate(day) || !shifts.includes(shift)) return res.sendStatus(400);
    const entry = { branch: req.attendanceBranch, day, shift, source: 'manual' };
    const result = await Student.updateOne({ _id: req.params.id, attendance: { $elemMatch: entry } }, { $pull: { attendance: entry } });
    if (!result.modifiedCount) return res.status(409).json({ error: 'This manual attendance entry is no longer available.' });
    res.json({ removed: true });
  });

  router.get('/staff/attendance-options', requireAttendanceAccess, async (req, res) => {
    const branch = req.attendanceBranch || '';
    const permissions = req.staffPermissions;
    if (!branch) return res.json({ branch: '', permissions, today: today(), shifts });
    const contact = permissions.includes('contacts');
    const collectFees = permissions.includes('collectFees');
    const fees = permissions.includes('fees') || collectFees;
    const [seats, students, floors] = await Promise.all([
      permissions.includes('seats') ? Seat.find({ branch }).select('floor seat type').sort({ floor: 1, row: 1, column: 1 }).lean() : undefined,
      permissions.includes('students') ? Student.find(branchStudents(branch))
        .select('name assignment googleId email' + (contact ? ' phone' : '') + (fees ? ' payments membershipVerification' : ''))
        .sort({ name: 1 }).lean() : undefined,
      permissions.includes('students') ? branchSeatFloors(branch) : undefined,
    ]);
    res.json({ branch, permissions, today: today(), shifts, seats, students: students?.map((student) => {
      const { assignment } = student;
      const payment = fees ? membershipPayment(student) : null;
      const term = membershipTerm(assignment);
      const canRecord = collectFees && term && !['reserved', 'vacated'].includes(assignment.state) &&
        (payment.balancePaise === null ? !payment.covered : payment.balancePaise > 0);
      return {
        id: student._id, name: student.name, seat: assignment?.seat,
        floor: seatWithFloor(assignment, floors)?.floor, shift: assignment?.shift,
        unclaimed: !assignment && student.googleId === placeholderId(student.email),
        ...(contact && { phone: student.phone }), ...(payment && { paid: payment.paid }),
        ...(canRecord && { feeCollection: { ...term, ...payment } }),
      };
    }) });
  });

  router.post('/staff/students/:id/payment', requireAttendanceAccess, staffAction('collectFees'), async (req, res) => {
    const { id } = req.params;
    const { amount, date, method, validFrom, validUntil, collectionId } = req.body;
    const amountPaise = paymentAmount(amount);
    const settlesMembership = req.body.settlesMembership === 'yes';
    if (!mongoose.isObjectIdOrHexString(id) || amountPaise <= 0 || !validDate(date) || date > today() ||
      !manualPaymentMethods.includes(method) || !validDate(validFrom) || !validDate(validUntil) ||
      typeof collectionId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(collectionId)) {
      return res.status(400).json({ error: 'Enter a valid payment amount, date and method.' });
    }
    const eligible = {
      _id: id, 'assignment.branch': req.attendanceBranch, 'assignment.state': { $nin: ['reserved', 'vacated'] },
    };
    const student = await Student.findOne(eligible).select('assignment payments membershipVerification updatedAt').lean();
    if (!student) return res.status(404).json({ error: 'No approved student with that seat assignment was found in your branch.' });
    const payment = { amountPaise, date, method, settlesMembership, membership: { validFrom, validUntil },
      branch: req.attendanceBranch, collectionId, collectedBy: req.staffEmail };
    const payments = student.payments ?? [];
    const previous = payments.find((receipt) => receipt.collectionId === collectionId);
    if (previous) {
      if (previous.voidedAt || previous.collectedBy !== payment.collectedBy ||
        previous.amountPaise !== amountPaise || previous.date !== date || previous.method !== method ||
        previous.membership?.validFrom !== validFrom || previous.membership?.validUntil !== validUntil ||
        previous.settlesMembership !== settlesMembership || previous.branch !== payment.branch) {
        return res.status(409).json({ error: 'This submission has already been used. Refresh the student list.' });
      }
      return res.json({ amountPaise });
    }
    if (student.assignment.validFrom !== validFrom || student.assignment.validUntil !== validUntil) {
      return res.status(409).json({ error: 'The membership term changed. Close this dialog and reopen the student’s payment.' });
    }
    const { balancePaise, covered } = membershipPayment(student);
    if (balancePaise !== null ? amountPaise > balancePaise : covered) {
      return res.status(409).json({ error: 'This payment exceeds the remaining balance or the membership is already paid.' });
    }
    const result = await Student.updateOne({
      ...eligible,
      'assignment.validFrom': validFrom, 'assignment.validUntil': validUntil,
      updatedAt: student.updatedAt ?? null,
      [`payments.${payments.length}`]: { $exists: false },
      'payments.collectionId': { $ne: collectionId },
    }, { $push: { payments: payment } });
    if (!result.modifiedCount) return res.status(409).json({ error: 'The payment or membership changed. Review the balance and try again.' });
    res.status(201).json({ amountPaise });
  });

  router.post('/owner/students/create', ownerOnly, async (req, res) => {
    const { students, branch } = req.body ?? {};
    if (!Array.isArray(students) || !students.length || students.length > 100) {
      return res.status(400).json({ error: 'Submit between 1 and 100 students at a time.' });
    }
    const intakeBranch = branch ? await findBranch(shortText(branch) || '') : undefined;
    if (branch && !intakeBranch) return res.status(400).json({ error: 'Choose a configured branch.' });
    await Student.init();
    const created = [];
    const skipped = [];
    for (const [index, record] of students.entries()) {
      const name = shortText(record?.name);
      const email = normalizedEmail(record?.email);
      const { phone: suppliedPhone = '' } = record ?? {};
      const phone = normalizeIndianMobile(suppliedPhone);
      if (!name || !validEmail(email)) {
        skipped.push({ index, reason: 'Enter a name and a valid Google email.' });
        continue;
      }
      if (typeof suppliedPhone !== 'string' || (suppliedPhone.trim() && !phone)) {
        skipped.push({ index, reason: indianMobileMessage });
        continue;
      }
      const documents = {};
      const docError = applyDocumentUpdates(record, documents);
      if (docError) {
        skipped.push({ index, reason: docError });
        continue;
      }
      if (await Student.exists({ email }).collation({ locale: 'en', strength: 2 })) {
        skipped.push({ index, reason: 'A student with this email already exists.' });
        continue;
      }
      try {
        const student = await Student.create({
          googleId: placeholderId(email), loginEmail: email, email, name, phone: phone || undefined, intakeBranch, ...documents,
        });
        const { googleId, loginEmail, photo, aadhaarPhoto, panPhoto, ...view } = student.toObject();
        created.push(ownerStudentView(view));
      } catch (error) {
        if (error.code !== 11000) throw error;
        skipped.push({ index, reason: 'A student with this email already exists.' });
      }
    }
    res.json({ created, skipped });
  });

  router.post('/owner/registration-settings', ownerOnly, async (req, res) => {
    const { photo, extraRequired } = req.body ?? {};
    const extraLabel = typeof req.body?.extraLabel === 'string' ? req.body.extraLabel.trim() : '';
    if (!['required', 'optional', 'hidden'].includes(photo) || extraLabel.length > 60 ||
        typeof extraRequired !== 'boolean' || (extraRequired && !extraLabel)) {
      return res.status(400).json({ error: 'Choose a photo setting and provide a label for any required extra field.' });
    }
    const settings = await MembershipSettings.findByIdAndUpdate(membershipSettingsId,
      { $set: { registration: { photo, extraLabel, extraRequired } } },
      { upsert: true, returnDocument: 'after' }).lean();
    res.json({ registration: registrationSettings(settings) });
  });

  async function syncBranchStaff(branchName, staffEmails) {
    const AttendanceStaff = mongoose.model('AttendanceStaff');
    if (staffEmails === undefined) {
      const assigned = await AttendanceStaff.find({ branch: branchName })
        .collation(seatCollation).select('_id').sort({ _id: 1 }).lean();
      return assigned.map(({ _id }) => _id);
    }
    if (staffEmails.length) {
      await AttendanceStaff.updateMany({ _id: { $in: staffEmails } }, { $set: { branch: branchName } });
    }
    await AttendanceStaff.updateMany(
      { branch: branchName, _id: { $nin: staffEmails } },
      { $set: { branch: '' } },
    ).collation(seatCollation);
    return [...staffEmails].sort();
  }

  router.post(['/owner/branches', '/owner/branches/edit'], ownerOnly, async (req, res) => {
    const name = shortText(req.body?.name);
    if (!name) return res.status(400).json({ error: 'Enter a branch name of up to 80 characters.' });
    const { address = '', contactPerson = '', phone = '' } = req.body;
    const mobile = normalizeIndianMobile(phone);
    if (typeof phone !== 'string' || (phone.trim() && !mobile)) {
      return res.status(400).json({ error: indianMobileMessage });
    }
    if (typeof address !== 'string' || address.trim().length > 300 ||
        typeof contactPerson !== 'string' || contactPerson.trim().length > 80) {
      return res.status(400).json({ error: 'Check the address and contact name.' });
    }
    let staffEmails;
    if (req.body.staff !== undefined) {
      if (!Array.isArray(req.body.staff) || req.body.staff.length > 200) {
        return res.status(400).json({ error: 'Select valid staff members.' });
      }
      staffEmails = [...new Set(req.body.staff.map(normalizedEmail))];
      if (staffEmails.some((email) => !validEmail(email))) {
        return res.status(400).json({ error: 'Select valid staff members.' });
      }
      if (staffEmails.length) {
        const count = await mongoose.model('AttendanceStaff').countDocuments({ _id: { $in: staffEmails } });
        if (count !== staffEmails.length) {
          return res.status(400).json({ error: 'One or more selected staff accounts no longer exist. Refresh and try again.' });
        }
      }
    }
    const details = { name, address: address.trim(), contactPerson: contactPerson.trim(), phone: mobile };
    if (req.path.endsWith('/edit')) {
      const registered = await Branch.updateOne({ _id: name.toLowerCase(), name }, { $set: details });
      if (!registered.matchedCount) {
        if (!await Seat.exists({ branch: name })) return res.status(404).json({ error: 'Branch no longer exists.' });
        await Branch.updateOne({ _id: name.toLowerCase() }, { $set: details }, { upsert: true });
      }
      const staff = await syncBranchStaff(name, staffEmails);
      return res.json({ ...details, staff });
    }
    if (await findBranch(name)) return res.status(409).json({ error: 'This branch already exists.' });
    try {
      await Branch.create({ _id: name.toLowerCase(), ...details });
    } catch (error) {
      if (error.code === 11000) return res.status(409).json({ error: 'This branch already exists.' });
      throw error;
    }
    const staff = await syncBranchStaff(name, staffEmails);
    res.status(201).json({ ...details, staff });
  });

  router.post('/owner/branches/delete', ownerOnly, async (req, res) => {
    const name = shortText(req.body?.name);
    if (!name) return res.status(400).json({ error: 'Choose a branch.' });
    const linked = await Promise.all([
      Seat.exists({ branch: name }), BranchShiftDefault.exists({ branch: name }), CheckIn.exists({ branch: name }),
      mongoose.model('AttendanceStaff').exists({ branch: name }), mongoose.model('FinanceExpense').exists({ branch: name }),
      Student.exists({ $or: [
        { intakeBranch: name }, { 'assignment.branch': name }, { 'payments.branch': name }, { 'paymentRequests.booking.branch': name },
        { 'attendance.branch': name }, ...shifts.map((shift) => ({ ['shiftTimings.' + shiftTimingKey(name, shift) + '.branch']: name })),
      ] }),
    ]);
    if (linked.some(Boolean)) return res.status(409).json({ error: 'This branch is linked to seats, staff, settings or activity records and cannot be deleted.' });
    const result = await Branch.deleteOne({ _id: name.toLowerCase(), name });
    if (!result.deletedCount) return res.status(404).json({ error: 'Branch no longer exists.' });
    res.json({ name });
  });

  async function weeklyCollections(day) {
    const since = new Date(Date.parse(day) - 6 * dayMs).toISOString().slice(0, 10);
    const rows = new Map();
    for (const { date, method, branch, amountPaise } of await financePayments(Student, { $gte: since, $lte: day })) {
      const _id = { date, method, branch };
      const key = JSON.stringify(_id);
      const entry = rows.get(key) ?? { _id, amountPaise: 0, count: 0 };
      entry.amountPaise += amountPaise;
      entry.count += 1;
      rows.set(key, entry);
    }
    return [...rows.values()];
  }

  router.get('/owner/collections', ownerOnly, async (_req, res) => {
    const day = today();
    res.json({ today: day, collections: await weeklyCollections(day) });
  });

  router.get('/owner/students', ownerOnly, async (_req, res) => {
    const day = today();
    const [students, collections, membershipSettings, shiftDefaults, whatsapp, branchDetails, floors] = await Promise.all([
      Student.find().select(ownerFields).sort({ createdAt: -1 }).lean(),
      weeklyCollections(day),
      MembershipSettings.findById(membershipSettingsId).lean(),
      BranchShiftDefault.find().lean(),
      whatsappSettings(), branchDirectory(), branchSeatFloors(),
    ]);
    res.json({ students: students.map((student) => ownerStudentView(studentWithSeatFloor(student, floors))),
      shifts, today: day, collections, shiftDefaults, whatsapp, branchDetails,
      branches: branchDetails.map(({ name }) => name),
      registration: registrationSettings(membershipSettings),
      renewalMonths: membershipSettings?.renewalMonths ?? defaultRenewalMonths,
      defaultUpiId: membershipSettings?.upiId ?? merchantUpiId(),
      registrationUrl: origin + '/student/login?join=1' });
  });

  router.post('/owner/membership-settings', ownerOnly, async (req, res) => {
    const value = req.body?.renewalMonths;
    const rawUpiId = req.body?.upiId;
    if (value === undefined && rawUpiId === undefined) {
      return res.status(400).json({ error: 'Choose a setting to save.' });
    }
    const upiId = typeof rawUpiId === 'string' ? rawUpiId.trim() : '';
    if (rawUpiId !== undefined && (typeof rawUpiId !== 'string' || (upiId && !validUpiId(upiId)))) {
      return res.status(400).json({ error: 'Enter a valid UPI ID, such as name@bank.' });
    }
    const choices = typeof value === 'string' && value.trim() ? value.split(',').map((month) => month.trim()) : [];
    if (value !== undefined && (typeof value !== 'string' || choices.some((month) => !/^(?:[1-9]|1[0-2])$/.test(month)))) {
      return res.status(400).json({ error: 'Enter whole months from 1 to 12, separated by commas.' });
    }
    const renewalMonths = [...new Set(choices.map(Number))].sort((first, second) => first - second);
    const settings = await MembershipSettings.findByIdAndUpdate(membershipSettingsId,
      { $set: { ...(value !== undefined && { renewalMonths }), ...(rawUpiId !== undefined && { upiId }) } },
      { upsert: true, returnDocument: 'after' }).lean();
    res.json({ renewalMonths: settings.renewalMonths ?? defaultRenewalMonths, defaultUpiId: settings.upiId ?? merchantUpiId() });
  });

  router.post('/owner/branch-shift-defaults', ownerOnly, async (req, res) => {
    const { shift, start, end, feeAmount } = req.body ?? {};
    const allBranches = req.body?.allBranches === true;
    const branch = shortText(req.body?.branch);
    const feePaise = paymentAmount(feeAmount);
    const fullDay = shift === shifts.at(-1);
    if ((!allBranches && !branch) || !shifts.includes(shift) || !feePaise ||
        (!fullDay && (!validTime(start) || !validTime(end) || start === end))) {
      return res.status(400).json({ error: 'Choose a branch, shift, valid fee and distinct shift times.' });
    }
    const selected = allBranches ? await branchNames() : [await findBranch(branch)].filter(Boolean);
    if (!selected.length) return res.status(404).json({ error: 'Choose a configured branch.' });
    const settings = new Map(selected.map((branch) => [shiftTimingKey(branch, shift),
      { branch, shift, feePaise, ...(fullDay ? {} : { start, end }) },
    ]));
    const conflict = await updateBookingSchedule(selected, async (session) => {
      for (const [key, values] of settings) {
        if (fullDay) continue;
        const configuredBranch = values.branch;
        const defaults = await branchTimings(configuredBranch, session);
        const previous = defaults.get(key);
        if (previous?.start === start && previous?.end === end) continue;
        const yesterday = new Date(Date.parse(today()) - dayMs).toISOString().slice(0, 10);
        const floors = await branchSeatFloors(configuredBranch, session);
        const records = await seatAssignments(configuredBranch, session).where('assignment.validUntil').gte(yesterday);
        const bookings = records.map((student) => studentWithSeatFloor(student, floors));
        const affected = bookings.filter(({ assignment, shiftTimings }) => assignment.shift === shift && !shiftTimings?.[key]);
        const updatedDefaults = new Map(defaults).set(key, values);
        if (affected.some((booking) => createsBookingConflict(booking, bookings, defaults, updatedDefaults, values))) {
          return configuredBranch;
        }
      }
      await BranchShiftDefault.bulkWrite([...settings].map(([_id, values]) => ({
        updateOne: { filter: { _id }, update: { $set: values }, upsert: true },
      })), { session });
    });
    if (conflict) return res.status(409).json({ error: `These hours would overlap bookings for the same seat in ${conflict}.` });
    const saved = [...settings].map(([_id, values]) => ({ _id, ...values }));
    res.json(allBranches ? { settings: saved } : { setting: saved[0] });
  });

  router.post('/owner/students/:id/shift-timing', ownerOnly, async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(404).json({ error: 'Student not found.' });
    const branch = shortText(req.body?.branch);
    const { shift, start, end } = req.body ?? {};
    if (!branch || !shifts.slice(0, -1).includes(shift) || !validTime(start) || !validTime(end) || start === end) {
      return res.status(400).json({ error: 'Choose a branch and shift with different start and end times.' });
    }
    const collation = { locale: 'en', strength: 2 };
    const seat = await Seat.findOne({ branch }).collation(collation).select('branch').lean();
    const existing = seat ? null : await Student.findOne({ _id: req.params.id, 'assignment.branch': branch })
      .collation(collation).select('assignment.branch').lean();
    const configuredBranch = seat?.branch ?? existing?.assignment?.branch;
    if (!configuredBranch) return res.status(404).json({ error: 'Add a branch and seat before setting shift timings.' });
    const timing = { branch: configuredBranch, shift, start, end };
    const key = shiftTimingKey(configuredBranch, shift);
    const result = await updateBookingSchedule(configuredBranch, async (session) => {
      const current = await Student.findById(req.params.id).select('assignment shiftTimings').session(session).lean();
      if (!current) return {};
      const { assignment } = current;
      const yesterday = new Date(Date.parse(today()) - dayMs).toISOString().slice(0, 10);
      if (assignment?.branch?.toLowerCase() === configuredBranch.toLowerCase() && assignment.shift === shift &&
          assignment.state !== 'vacated' && assignment.validUntil >= yesterday) {
        const defaults = await branchTimings(configuredBranch, session);
        const floors = await branchSeatFloors(configuredBranch, session);
        const records = await seatAssignments(configuredBranch, session)
          .where('assignment.seat').equals(assignment.seat).where('assignment.validUntil').gte(yesterday);
        const bookings = records.map((student) => studentWithSeatFloor(student, floors));
        if (createsBookingConflict(studentWithSeatFloor(current, floors), bookings, defaults, defaults, timing)) {
          return { conflict: true };
        }
      }
      const student = await Student.findByIdAndUpdate(req.params.id, { $set: { ['shiftTimings.' + key]: timing } },
        { returnDocument: 'after', session }).select(ownerFields).lean();
      return { student };
    });
    if (result.conflict) return res.status(409).json({ error: 'These shift hours would overlap another booking for this seat.' });
    const { student } = result;
    if (!student) return res.status(404).json({ error: 'Student not found.' });
    res.json({ student: await ownerStudentWithSeatFloor(student) });
  });

  router.get('/owner/students/:id/photo', ownerOnly, async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.sendStatus(404);
    const student = await Student.findById(req.params.id).select('+photo').lean();
    if (!student?.photo) return res.sendStatus(404);
    sendPhoto(res, student.photo);
  });

  router.get('/owner/students/:id/documents/:kind', ownerOnly, async (req, res) => {
    const field = documentFields[req.params.kind]?.[0];
    if (!field || !mongoose.isObjectIdOrHexString(req.params.id)) return res.sendStatus(404);
    const student = await Student.findById(req.params.id).select('+' + field).lean();
    if (!student?.[field]) return res.sendStatus(404);
    sendPhoto(res, student[field]);
  });

  router.post('/owner/students/:id/documents', ownerOnly, async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(404).json({ error: 'Student not found.' });
    const set = {};
    const unset = {};
    const docError = applyDocumentUpdates(req.body, set, unset);
    if (docError) return res.status(400).json({ error: docError });
    if (!Object.keys(set).length && !Object.keys(unset).length) {
      return res.status(400).json({ error: 'Upload or remove an Aadhaar or PAN card photo.' });
    }
    const update = { ...(Object.keys(set).length && { $set: set }), ...(Object.keys(unset).length && { $unset: unset }) };
    const student = await Student.findByIdAndUpdate(req.params.id, update, { returnDocument: 'after' })
      .select(ownerFields).lean();
    if (!student) return res.status(404).json({ error: 'Student not found.' });
    res.json({ student: await ownerStudentWithSeatFloor(student) });
  });

  async function saveAssignment(req, res, fromBooking = false) {
    const { shift, validFrom, validUntil, feeAmount } = req.body ?? {};
    const branchName = shortText(req.body?.branch);
    const seatLabel = shortText(req.body?.seat);
    const requestedFloor = shortText(req.body?.floor);
    if (!branchName || !seatLabel || (req.body?.floor !== undefined && !requestedFloor) || !shifts.includes(shift) || !validDate(validFrom) ||
        !validDate(validUntil) || validFrom > validUntil) {
      return res.status(400).json({ error: 'Enter a branch, seat, shift and valid membership dates.' });
    }
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(404).json({ error: 'Student not found.' });
    const feePaise = feeAmount === undefined ? undefined : paymentAmount(feeAmount);
    if (feeAmount !== undefined && !feePaise) {
      return res.status(400).json({ error: 'Enter a valid membership fee amount.' });
    }
    const state = fromBooking && req.body.state === 'reserved' ? 'reserved' : 'booked';
    const from = Date.parse(validFrom);
    const days = (Date.parse(validUntil) - from) / dayMs + 1;
    if (days > 366) return res.status(400).json({ error: 'Choose a membership period of up to 366 days.' });
    const filter = { _id: req.params.id };
    if (fromBooking) {
      const version = req.body.version;
      if (typeof version !== 'string' || !Number.isFinite(Date.parse(version))) {
        return res.status(400).json({ error: 'Reload the booking map before saving.' });
      }
      filter.updatedAt = new Date(version);
      if (state === 'reserved') {
        filter.$or = [{ assignment: null }, { 'assignment.state': 'reserved' }];
      }
    }
    await Student.init();
    let result;
    try {
      result = await updateBookingSchedule(branchName, async (session) => {
        const selection = await resolveBookingSeat(branchName, requestedFloor, seatLabel, session);
        if (!selection.seat) {
          return !requestedFloor && selection.inventory.length > 1
            ? { status: 409, error: 'This seat label is used on multiple floors. Select a floor.' }
            : { status: 404, error: 'Add this branch, floor and seat in Seats before assigning it to a student.' };
        }
        const { branch, floor, seat, type = 'fixed' } = selection.seat;
        if (type === 'floating' && days !== 1) return { status: 400, error: 'Floating seats can be booked for one date.' };
        const current = await Student.findOne(filter).select('assignment shiftTimings updatedAt').session(session).lean();
        if (!current) return {};
        const assignment = { branch, floor, shift, seat, validFrom, validUntil,
          feePaise: feePaise ?? current.assignment?.feePaise, type, state };
        const occupiedShifts = shift === fullDayShift ? shifts.slice(0, -1) : [shift];
        const key = seatKey(branch, floor, seat);
        const seatSlots = Array.from({ length: days }, (_, offset) => occupiedShifts.map((occupiedShift) =>
          JSON.stringify([key, from + offset * dayMs, occupiedShift]))).flat();
        const defaults = await branchTimings(branch, session);
        const timing = assignmentTiming({ assignment, shiftTimings: current.shiftTimings }, defaults);
        const bookings = await seatAssignments(branch, session)
          .where('assignment.seat').equals(seat).where('_id').ne(current._id);
        const floors = legacySeatFloors(selection.inventory);
        if (bookings.some((booking) => sameSeat(assignment, seatWithFloor(booking.assignment, floors)) &&
          bookingsOverlap(assignment, timing, booking.assignment, assignmentTiming(booking, defaults)))) {
          return { conflict: true };
        }
        const previous = await resolveSeatFloor(current.assignment);
        const kind = assignmentChange(previous, assignment, req.body?.intent === 'renew');
        const change = { $set: { assignment, seatSlots } };
        if (kind) change.$push = { assignmentHistory: { kind, at: new Date(), previous, assignment } };
        const student = await Student.findOneAndUpdate({ ...filter, updatedAt: current.updatedAt ?? null }, change,
          { returnDocument: 'after', session }).select(ownerFields).lean();
        return { student };
      });
    } catch (error) {
      if (error.code !== 11000) throw error;
      result = { conflict: true };
    }
    if (result.error) return res.status(result.status).json({ error: result.error });
    if (result.conflict) return res.status(409).json({ error: 'This seat is already assigned during the requested hours.' });
    const { student } = result;
    if (!student && await Student.exists({ _id: req.params.id })) {
      return res.status(409).json({ error: 'This booking changed or cannot be reserved. Refresh the seat map and try again.' });
    }
    if (!student) return res.status(404).json({ error: 'Student not found.' });
    res.json({ student: ownerStudentView(student) });
  }

  router.post('/owner/students/:id/approve', ownerOnly, (req, res) => saveAssignment(req, res));
  router.post('/owner/bookings/:id/assign', ownerOnly, (req, res) => saveAssignment(req, res, true));

  router.get('/owner/students/:id/history', ownerOnly, async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.sendStatus(404);
    const student = await Student.findById(req.params.id)
      .select('assignment payments.membership payments.voidedAt +assignmentHistory').lean();
    if (!student) return res.sendStatus(404);
    const assignment = await resolveSeatFloor(student.assignment);
    const events = student.assignmentHistory ?? [];
    const termKey = (term) => term ? `${term.validFrom}/${term.validUntil}` : '';
    const knownTerms = new Set([assignment, ...events.flatMap((event) => [event.previous, event.assignment])]
      .map((record) => termKey(membershipTerm(record))));
    const legacyTerms = new Map();
    for (const { membership, voidedAt } of student.payments ?? []) {
      if (!voidedAt && validDate(membership?.validFrom) && validDate(membership?.validUntil)) {
        const key = termKey(membership);
        if (!knownTerms.has(key)) legacyTerms.set(key, {
          _id: key, kind: 'recorded', date: membership.validFrom, assignment: membershipTerm(membership),
        });
      }
    }
    const timeline = [
      ...events.slice().reverse().map((event) => ({ ...event, date: dayFormat.format(event.at) })),
      ...legacyTerms.values(),
    ].sort((first, second) => second.date.localeCompare(first.date));
    res.json({ assignment, timeline });
  });

  router.get('/owner/bookings', ownerOnly, async (_req, res) => {
    const [inventory, students, settings] = await Promise.all([
      Seat.find().select('key branch floor seat type row column batchId').sort({ branch: 1, floor: 1, seat: 1 }).lean(),
      Student.find().select(ownerFields + ' updatedAt').sort({ name: 1 }).lean(),
      BranchShiftDefault.find().lean(),
    ]);
    const defaults = new Map(settings.map((setting) => [setting._id, setting]));
    const floors = legacySeatFloors(inventory);
    const seats = new Map(inventory.map((seat) => {
      const key = seatKey(seat.branch, seat.floor, seat.seat);
      return [key, { ...seat, key }];
    }));
    const bookings = students.map((student) => studentWithSeatFloor(student, floors));
    for (const { assignment } of bookings) {
      if (!assignment || assignment.state === 'vacated') continue;
      const { branch, floor, seat, type = 'fixed' } = assignment;
      const key = seatKey(branch, floor, seat);
      if (!seats.has(key)) seats.set(key, { key, branch, floor, seat, type });
    }
    const natural = (first = '', second = '') => first.localeCompare(second, undefined, { numeric: true, sensitivity: 'base' });
    res.json({
      seats: [...seats.values()].sort((first, second) =>
        natural(first.branch, second.branch) || natural(first.floor, second.floor) || natural(first.seat, second.seat)),
      students: bookings.map((student) => ({
        ...ownerStudentView(student),
        bookingTiming: student.assignment ? assignmentTiming(student, defaults) : null,
      })),
      shifts, shiftDefaults: settings, today: today(), independentSeatLabels: true, seatLayoutVersion: 3,
    });
  });

  router.post(['/owner/seats', '/staff/seats/create'], requireAttendanceAccess, async (req, res) => {
    let branch = shortText(req.body?.branch);
    if (req.staffPermissions && (!req.attendanceBranch || !req.staffPermissions.includes('addSeat') || req.attendanceBranch !== branch)) return res.sendStatus(403);
    let floor = shortText(req.body?.floor);
    const seat = shortText(req.body?.seat);
    const { type } = req.body ?? {};
    const isBatch = req.body?.count !== undefined;
    const rawCount = req.body?.count;
    const count = (typeof rawCount === 'string' || typeof rawCount === 'number') &&
      /^[1-9]\d{0,2}$/.test(rawCount) ? Number(rawCount) : 0;
    if (!branch || !floor || (!isBatch && !seat) || !['fixed', 'floating'].includes(type)) {
      return res.status(400).json({ error: 'Enter the branch, floor and seat details.' });
    }
    const explicitPosition = isBatch || req.body.row !== undefined || req.body.column !== undefined;
    const inferred = seatMapPosition({ seat });
    const row = explicitPosition ? shortText(req.body.row).toUpperCase() : inferred?.row;
    const inputColumn = isBatch ? req.body.column ?? 1 : explicitPosition ? req.body.column : inferred?.column;
    const column = mapColumn(inputColumn);
    if (explicitPosition && (!/^[A-Z]$/.test(row) || column === undefined)) {
      return res.status(400).json({ error: 'Choose a map row from 1–26 and a column from 1–24.' });
    }
    const requestedWidth = req.body.seatsPerRow === undefined ? count : mapColumn(req.body.seatsPerRow);
    const width = Math.min(count, requestedWidth ?? 0);
    const firstRow = row?.charCodeAt(0);
    if (isBatch && (!width || column + width - 1 > 24 || firstRow + Math.ceil(count / width) - 1 > 90)) {
      return res.status(400).json({ error: 'Choose a seat count and row width that fit within map rows 1–26 and columns 1–24.' });
    }
    const labelPrefix = req.body.labelPrefix === undefined ? row : shortText(req.body.labelPrefix).toUpperCase();
    const firstLabel = req.body.firstNumber ?? column;
    const firstNumber = (typeof firstLabel === 'string' || typeof firstLabel === 'number') &&
      /^[1-9]\d{0,2}$/.test(firstLabel) ? Number(firstLabel) : 0;
    if (isBatch && (!/^[A-Z]$/.test(labelPrefix) || !firstNumber || firstNumber + count - 1 > 999)) {
      return res.status(400).json({ error: 'Use one letter for the seat prefix and seat numbers from 1 to 999.' });
    }
    const collation = { locale: 'en', strength: 2 };
    const existingFloor = await Seat.findOne({ branch, floor }).collation(collation).lean();
    if (existingFloor) {
      ({ branch, floor } = existingFloor);
    } else {
      branch = await findBranch(branch) ?? branch;
    }
    const batchId = count > 1 ? new mongoose.Types.ObjectId() : undefined;
    const seats = Array.from({ length: isBatch ? count : 1 }, (_, offset) => {
      const mapRow = isBatch ? String.fromCharCode(firstRow + Math.floor(offset / width)) : row;
      const mapCol = isBatch ? column + offset % width : column;
      const label = isBatch ? labelPrefix + '-' + (firstNumber + offset) : seat;
      return { key: seatKey(branch, floor, label), branch, floor, seat: label, type, row: mapRow, column: mapCol, batchId };
    });
    const records = seats.map((item) => ({
      ...item, _id: new mongoose.Types.ObjectId(),
      positionKey: item.row && item.column ? seatPositionKey(branch, floor, item) : undefined,
    }));
    const { existingLabels, occupied, legacyLabels } = await seatLayoutConflicts(branch, floor, records);
    for (const item of records) {
      if (existingLabels.has(item.key) || isBatch && legacyLabels.has(item.key)) {
        return res.status(409).json({ error: `Seat label ${item.seat} already exists on this floor.` });
      }
      if (!item.positionKey) continue;
      const positionLabels = [item.row + item.column, item.row + '-' + item.column];
      if (occupied.has(item.positionKey) || positionLabels.some((label) => {
        const labelKey = seatKey(branch, floor, label);
        return legacyLabels.has(labelKey) && (isBatch || labelKey !== item.key);
      })) return res.status(409).json({ error: `Row ${item.row.charCodeAt(0) - 64}, column ${item.column} already has a seat.` });
    }
    await Seat.init();
    try {
      if (isBatch) {
        const server = await mongoose.connection.db.admin().command({ hello: 1 });
        if (server.setName || server.msg === 'isdbgrid') {
          await mongoose.connection.transaction((session) => Seat.insertMany(records, { session }));
        } else {
          try {
            await Seat.insertMany(records);
          } catch (error) {
            await Seat.deleteMany({ _id: { $in: records.map(({ _id }) => _id) } });
            throw error;
          }
        }
      } else {
        await Seat.create(records[0]);
      }
      res.status(201).json(isBatch ? { seats } : { seat: seats[0] });
    } catch (error) {
      if (error.code !== 11000) throw error;
      res.status(409).json({ error: error.keyPattern?.positionKey
        ? 'This map position already has a seat.' : 'This seat label already exists on this floor.' });
    }
  });

  router.post('/owner/seats/:id/position', ownerOnly, async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(404).json({ error: 'Seat not found.' });
    const row = shortText(req.body?.row).toUpperCase();
    const column = mapColumn(req.body?.column);
    if (!/^[A-Z]$/.test(row) || column === undefined) {
      return res.status(400).json({ error: 'Choose a map row from 1–26 and a column from 1–24.' });
    }
    const seat = await Seat.findById(req.params.id).lean();
    if (!seat) return res.status(404).json({ error: 'Seat not found.' });
    const { branch, floor } = seat;
    const position = { row, column };
    const positionKey = seatPositionKey(branch, floor, position);
    const { occupied, legacyLabels } = await seatLayoutConflicts(branch, floor, [{ ...seat, ...position }], seat._id);
    const conflict = `Row ${row.charCodeAt(0) - 64}, column ${column} already has a seat.`;
    if (occupied.has(positionKey) || [row + column, row + '-' + column].some((label) =>
      legacyLabels.has(seatKey(branch, floor, label)))) return res.status(409).json({ error: conflict });
    try {
      await Seat.init();
      const saved = await Seat.findByIdAndUpdate(seat._id, { $set: { ...position, positionKey } },
        { returnDocument: 'after' }).lean();
      if (!saved) return res.status(404).json({ error: 'Seat not found.' });
      res.json({ seat: { ...saved, key: seatKey(branch, floor, seat.seat) } });
    } catch (error) {
      if (error.code !== 11000) throw error;
      res.status(409).json({ error: conflict });
    }
  });

  router.post('/owner/bookings/:id/vacate', ownerOnly, async (req, res) => {
    const version = req.body?.version;
    if (!mongoose.isObjectIdOrHexString(req.params.id) || typeof version !== 'string' ||
        !Number.isFinite(Date.parse(version))) {
      return res.status(400).json({ error: 'Reload the booking map before releasing a seat.' });
    }
    const filter = { _id: req.params.id, updatedAt: new Date(version), assignment: { $ne: null } };
    const student = await Student.findOne(filter).select(ownerFields).lean();
    if (!student || student.assignment.state === 'vacated') {
      return res.status(409).json({ error: 'This booking has changed. Refresh the seat map.' });
    }
    const previous = await resolveSeatFloor(student.assignment);
    const update = student.assignment.state === 'reserved' ? { assignment: null } : { 'assignment.state': 'vacated' };
    const released = await Student.findOneAndUpdate(filter,
      { $set: update, $unset: { seatSlots: 1 }, $push: { assignmentHistory: { kind: 'released', at: new Date(), previous } } },
      { returnDocument: 'after' }).select(ownerFields).lean();
    if (!released) return res.status(409).json({ error: 'This booking has changed. Refresh the seat map.' });
    res.json({ student: await ownerStudentWithSeatFloor(released) });
  });

  router.post('/owner/students/:id/payment-status', ownerOnly, async (req, res) => {
    const { status, date, receiptId } = req.body ?? {};
    if (!['pending', 'paid'].includes(status)) return res.status(400).json({ error: 'Choose Pending or Paid.' });
    const correctingDate = date !== undefined || receiptId !== undefined;
    if (correctingDate && (status !== 'paid' || !validDate(date) || date > today() ||
      !mongoose.isObjectIdOrHexString(receiptId))) {
      return res.status(400).json({ error: 'Choose a valid received date up to today.' });
    }
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.sendStatus(404);
    const student = await Student.findById(req.params.id).select(ownerFields).lean();
    if (!student) return res.sendStatus(404);
    if (!membershipPayment(student).covered) {
      return res.status(409).json({ error: 'Record the membership payment before changing its verification status.' });
    }
    const { validFrom, validUntil, state, feePaise } = student.assignment;
    const previousReceipt = correctingDate
      ? membershipReceipts({ validFrom, validUntil }, student.payments).find(({ _id }) => String(_id) === receiptId)
      : null;
    if (correctingDate && !previousReceipt) return res.status(409).json({ error: 'The receipt changed. Open the payment again.' });
    const saved = await Student.findOneAndUpdate({
      _id: student._id,
      'assignment.validFrom': validFrom,
      'assignment.validUntil': validUntil,
      'assignment.state': state ?? null,
      'assignment.feePaise': feePaise ?? null,
      ...(previousReceipt && {
        ...pendingVerification({ validFrom, validUntil }),
        payments: { $elemMatch: { _id: previousReceipt._id, date: previousReceipt.date, voidedAt: null } },
      }),
    }, { $set: {
      membershipVerification: { validFrom, validUntil, status },
      ...(previousReceipt && { 'payments.$.date': date, 'payments.$.membership': { validFrom, validUntil } }),
    } },
    { returnDocument: 'after' }).select(ownerFields).lean();
    if (!saved) return res.status(409).json({ error: 'The membership changed. Refresh the student details and try again.' });
    res.json({
      student: await ownerStudentWithSeatFloor(saved),
      ...(previousReceipt && { previousReceipt, receipt: saved.payments.find(({ _id }) => String(_id) === receiptId) }),
    });
  });

  router.post('/owner/students/:id/payments/:receiptId/void', ownerOnly, async (req, res) => {
    const { id, receiptId } = req.params;
    const { date, amountPaise } = req.body ?? {};
    if (!mongoose.isObjectIdOrHexString(id) || !mongoose.isObjectIdOrHexString(receiptId) ||
      !validDate(date) || !Number.isSafeInteger(amountPaise) || amountPaise <= 0) {
      return res.status(400).json({ error: 'Open the payment from the Finance report and try again.' });
    }
    const student = await Student.findOneAndUpdate({
      _id: id,
      'paymentRequests._id': { $ne: receiptId },
      payments: { $elemMatch: { _id: receiptId, date, amountPaise, upiReference: { $in: [null, ''] }, voidedAt: null } },
    }, { $set: { 'payments.$[receipt].voidedAt': new Date() } }, {
      arrayFilters: [{ 'receipt._id': new mongoose.Types.ObjectId(receiptId) }],
      returnDocument: 'after',
    }).select(ownerFields).lean();
    if (!student) {
      return res.status(409).json({ error: 'This payment changed, was already voided, or was verified through a payment request.' });
    }
    res.json({ student: await ownerStudentWithSeatFloor(student), receipt: student.payments.find(({ _id }) => _id.equals(receiptId)) });
  });

  router.post('/owner/students/:id/payment', ownerOnly, async (req, res) => {
    const { amount, date, method } = req.body ?? {};
    const amountPaise = paymentAmount(amount);
    if (amountPaise <= 0 || !validDate(date) || date > today() || !manualPaymentMethods.includes(method)) {
      return res.status(400).json({ error: 'Enter a valid payment amount, date and method.' });
    }
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(404).json({ error: 'Student not found.' });
    const eligible = { _id: req.params.id, assignment: { $ne: null }, 'assignment.state': { $ne: 'reserved' } };
    const assigned = await Student.findOne(eligible).select('assignment').lean();
    if (!assigned) return res.status(404).json({ error: 'An approved student is required.' });
    const membership = membershipTerm(assigned.assignment);
    const settlesMembership = req.body?.settlesMembership === true || req.body?.settlesMembership === 'yes';
    const student = await Student.findOneAndUpdate({
      ...eligible,
      'assignment.branch': assigned.assignment.branch,
      'assignment.validFrom': membership?.validFrom,
      'assignment.validUntil': membership?.validUntil,
    }, { $push: { payments: { amountPaise, date, method, membership, settlesMembership, branch: assigned.assignment.branch } } },
    { returnDocument: 'after' }).select(ownerFields).lean();
    if (!student) return res.status(404).json({ error: 'An approved student is required.' });
    res.json({ receipt: student.payments.at(-1), student: await ownerStudentWithSeatFloor(student) });
  });

  router.get('/owner/students/:id/payment-requests', ownerOnly, async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.sendStatus(404);
    const [student, settings] = await Promise.all([
      Student.findById(req.params.id).select('paymentRequests payments googleId phone').lean(),
      MembershipSettings.findById(membershipSettingsId).lean(),
    ]);
    if (!student) return res.sendStatus(404);
    res.json({
      requests: (student.paymentRequests ?? []).map(paymentRequestView).reverse(),
      receipts: (student.payments ?? []).filter(({ voidedAt }) => !voidedAt)
        .map(({ _id, amountPaise, date, method, upiReference, membership, settlesMembership }) =>
        ({ _id, amountPaise, date, method, upiReference, membership, settlesMembership })).reverse(),
      studentUrl: origin + '/student/login#payments',
      defaultUpiId: settings?.upiId ?? merchantUpiId(),
      phone: student.phone || await studentPhone(student.googleId),
    });
  });

  router.post('/owner/students/:id/payment-requests', ownerOnly, async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.sendStatus(404);
    const { replaceId } = req.body ?? {};
    if (replaceId !== undefined && !mongoose.isObjectIdOrHexString(replaceId)) return res.sendStatus(404);
    const unavailable = replaceId ? 'Only an awaiting payment QR can be updated.' :
      'An approved student with no open payment request is required.';
    const amountPaise = paymentAmount(req.body?.amount);
    if (amountPaise <= 0) return res.status(400).json({ error: 'Enter a valid payment amount.' });
    const settings = await MembershipSettings.findById(membershipSettingsId).lean();
    const defaultUpiId = settings?.upiId ?? merchantUpiId();
    const inputUpiId = req.body?.upiId;
    const upiId = inputUpiId === undefined ? defaultUpiId : typeof inputUpiId === 'string' ? inputUpiId.trim() : '';
    if (!validUpiId(upiId)) {
      return res.status(400).json({ error: 'Enter a valid UPI ID to generate the payment QR.' });
    }
    const _id = new mongoose.Types.ObjectId();
    const params = new URLSearchParams({
      pa: upiId,
      pn: process.env.MERCHANT_UPI_NAME?.trim() || 'Vision Space',
      tr: _id.toString(),
      tn: 'Vision Space library fee',
      am: (amountPaise / 100).toFixed(2),
      cu: 'INR',
    });
    if (upiId === merchantUpiId() && /^\d{4}$/.test(process.env.MERCHANT_UPI_MCC ?? '')) {
      params.set('mc', process.env.MERCHANT_UPI_MCC);
    }
    const eligible = {
      _id: req.params.id,
      assignment: { $ne: null },
      'assignment.state': { $ne: 'reserved' },
      paymentRequests: replaceId
        ? { $elemMatch: { _id: replaceId, status: 'pending' } }
        : { $not: { $elemMatch: { status: { $in: ['pending', 'review'] } } } },
    };
    const student = await Student.findOne(eligible).select('assignment payments').lean();
    if (!student?.assignment) {
      return res.status(409).json({ error: unavailable });
    }
    const { balancePaise } = membershipPayment(student);
    if (balancePaise !== null && amountPaise > balancePaise) {
      return res.status(400).json({ error: 'The QR request amount cannot exceed the membership balance.' });
    }
    const { branch, seat, shift, validFrom, validUntil, state } = student.assignment;
    const { floor } = await resolveSeatFloor(student.assignment);
    const booking = { branch, floor, seat, shift, validFrom, validUntil };
    const paymentRequest = { _id, amountPaise, status: 'pending', upiUrl: 'upi://pay?' + params, createdAt: new Date(), booking };
    const result = await Student.updateOne({
      ...eligible, 'assignment.branch': branch, 'assignment.floor': student.assignment.floor ?? null,
      'assignment.seat': seat, 'assignment.shift': shift,
      'assignment.validFrom': validFrom, 'assignment.validUntil': validUntil,
      'assignment.feePaise': student.assignment.feePaise ?? { $exists: false },
      ...(state !== undefined && { 'assignment.state': state }),
    }, replaceId ? { $set: { 'paymentRequests.$': paymentRequest } } : { $push: { paymentRequests: paymentRequest } });
    if (!result.modifiedCount) {
      return res.status(409).json({ error: unavailable });
    }
    res.status(replaceId ? 200 : 201).json({ paymentRequest: paymentRequestView(paymentRequest) });
  });

  router.post('/student/payment-requests/:id/reference', studentOnly, async (req, res) => {
    const { id } = req.params;
    const reference = typeof req.body?.reference === 'string' ? req.body.reference.trim() : '';
    if (!mongoose.isObjectIdOrHexString(id) || !/^\d{12}$/.test(reference)) {
      return res.status(400).json({ error: 'Enter the 12-digit UPI reference number from your payment app.' });
    }
    const student = await Student.findOneAndUpdate({
      googleId: req.identity.googleId, paymentRequests: { $elemMatch: { _id: id, status: 'pending' } },
    }, { $set: { 'paymentRequests.$.status': 'review', 'paymentRequests.$.upiReference': reference } },
    { returnDocument: 'after' }).lean();
    if (!student) return res.status(409).json({ error: 'This payment request is no longer awaiting a reference.' });
    res.json(await studentView(student));
  });

  router.post('/owner/students/:id/payment-requests/:requestId/status', ownerOnly, async (req, res) => {
    const { id, requestId } = req.params;
    if (![id, requestId].every((value) => mongoose.isObjectIdOrHexString(value))) return res.sendStatus(404);
    const { status, date } = req.body ?? {};
    if (!['paid', 'declined', 'cancelled'].includes(status) || status === 'paid' && (!validDate(date) || date > today())) {
      return res.status(400).json({ error: 'Choose a valid payment status and receipt date.' });
    }
    const expected = status === 'cancelled' ? 'pending' : 'review';
    const match = { _id: new mongoose.Types.ObjectId(requestId), status: expected };
    const filter = { _id: id, paymentRequests: { $elemMatch: match } };
    const student = await Student.findOne(filter).select('assignment').select({ paymentRequests: { $elemMatch: match } }).lean();
    if (!student?.paymentRequests?.length) return res.status(409).json({ error: 'The payment request status has already changed.' });
    const [paymentRequest] = student.paymentRequests;
    const update = { $set: { 'paymentRequests.$.status': status } };
    let receipt;
    if (status === 'paid') {
      await Student.init();
      const { amountPaise, upiReference } = paymentRequest;
      filter['payments.upiReference'] = { $ne: upiReference };
      receipt = { _id: paymentRequest._id, amountPaise, upiReference, method: 'UPI', date,
        branch: paymentRequest.booking?.branch ?? student.assignment?.branch,
        membership: membershipTerm(paymentRequest.booking ?? student.assignment), settlesMembership: true };
      update.$push = { payments: receipt };
    }
    let saved;
    try {
      saved = await Student.findOneAndUpdate(filter, update, { returnDocument: 'after' }).select(ownerFields).lean();
      if (!saved) return res.status(409).json({ error: 'This request changed or the UPI reference was already recorded.' });
    } catch (error) {
      if (error.code !== 11000) throw error;
      return res.status(409).json({ error: 'This UPI reference was already recorded.' });
    }
    res.json({ paymentRequest: paymentRequestView({ ...paymentRequest, status }), receipt,
      student: await ownerStudentWithSeatFloor(saved) });
  });

  router.post('/owner/check-in-code', ownerOnly, async (req, res) => {
    const branch = shortText(req.body?.branch);
    const { shift } = req.body ?? {};
    if (!branch || !shifts.includes(shift)) return res.status(400).json({ error: 'Choose a branch and shift.' });
    const code = randomBytes(24).toString('base64url');
    const expiresAt = Date.now() + checkInLifetime;
    await CheckIn.create({ _id: codeKey(code), branch, shift, expiresAt: new Date(expiresAt) });
    res.json({ url: origin + '/student/login?checkIn=' + code, expiresAt });
  });

  router.post('/owner/seats/attendance-qr', ownerOnly, async (req, res) => {
    const branch = shortText(req.body?.branch);
    const floor = shortText(req.body?.floor);
    const seat = shortText(req.body?.seat);
    if (!branch || !seat || (req.body?.floor !== undefined && !floor)) {
      return res.status(400).json({ error: 'Select a branch, floor and seat.' });
    }
    const candidates = await seatsByLabel(branch, seat);
    if (!floor && candidates.length > 1) return res.status(409).json({ error: 'This seat label is used on multiple floors. Select a floor.' });
    const selected = floor ? candidates.find((item) => sameSeat(item, { branch, floor, seat })) : candidates[0];
    if (!selected) return res.status(404).json({ error: 'Add this seat in Seats before generating its QR.' });
    await Seat.init();
    const record = await Seat.findOneAndUpdate({ _id: selected._id, attendanceToken: { $exists: false } },
      { $set: { attendanceToken: randomBytes(24).toString('base64url') } },
      { returnDocument: 'after' }).select('+attendanceToken').lean() ??
      await Seat.findById(selected._id).select('+attendanceToken').lean();
    if (!record?.attendanceToken) return res.status(404).json({ error: 'Add this seat in Seats before generating its QR.' });
    res.json({ url: origin + '/student/login?seatCheckIn=' + record.attendanceToken,
      branch: record.branch, floor: record.floor, seat: record.seat });
  });
}

export function sendPhoto(res, photo) {
  const comma = photo.indexOf(',');
  res.set('X-Content-Type-Options', 'nosniff');
  res.type(photo.slice(5, photo.indexOf(';'))).send(Buffer.from(photo.slice(comma + 1), 'base64'));
}
