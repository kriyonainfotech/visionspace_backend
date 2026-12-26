import { registerOwnerLibrary, registerPublicLibrary } from './public-library.js';
import { financePayments, paymentAccountOptions, registerFinance, renameFinanceAccounts, resolvePaymentAccount } from './finance.js';
import { indianMobileMessage, indianPhoneMessage, normalizeIndianMobile, normalizeIndianPhone } from './shared/indian-phone.mjs';
import { registerWhatsAppSettings, startWhatsAppReminders, whatsappSettings } from './whatsapp.js';
import { createHash, randomBytes } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import express from 'express';
import mongoose from 'mongoose';
import { bookingsOverlap, dayMs, fullDayShift, shiftDateAt, validShiftTime as validTime } from './shared/booking-times.mjs';
import { defaultSeatFloor, mapRowCode, mapRowNumber, maxMapRow, seatKey, seatMapPosition } from './shared/seat-identity.mjs';

const paymentSchema = new mongoose.Schema({
  amountPaise: Number,
  branch: String,
  date: String,
  method: String,
  accountId: String,
  accountName: String,
  upiReference: String,
  voidedAt: Date,
  hiddenFromFinanceAt: Date,
  membership: new mongoose.Schema({ validFrom: String, validUntil: String }, { _id: false }),
  settlesMembership: Boolean,
  collectionId: String,
  collectedBy: String,
});
const paymentRequestSchema = new mongoose.Schema({
  amountPaise: Number,
  status: { type: String, enum: ['pending', 'review', 'paid', 'cancelled', 'declined'] },
  upiUrl: String,
  accountId: String,
  accountName: String,
  upiReference: String,
  createdAt: Date,
  booking: new mongoose.Schema({
    branch: String, floor: String, seat: String, shift: String, validFrom: String, validUntil: String, feePaise: Number,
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
  registrationFields: { type: [new mongoose.Schema({
    id: String,
    label: String,
    type: String,
    value: mongoose.Schema.Types.Mixed,
  }, { _id: false })], default: undefined },
  qrRegistration: Boolean,
  renewalRequestedAt: Date,
  intakeBranch: String,
  email: String,
  phone: String,
  address: String,
  age: Number,
  emergencyContact: String,
  paymentMode: String,
  durationDays: Number,
  daysRemaining: Number,
  rentCol1Paise: Number,
  rentCol2Paise: Number,
  rentRaw: String,
  depositPaise: Number,
  depositCol1Paise: Number,
  depositCol2Paise: Number,
  isSemi: Boolean,
  notes: String,
  sheetFlag: String,
  alternatePhone: String,
  whatsappLink: String,
  referenceSeat: String,
  importSource: new mongoose.Schema({
    batch: Number,
    row: Number,
    sheetRowLabel: String,
    blankNameInSheet: Boolean,
  }, { _id: false }),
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
const customFieldSchema = new mongoose.Schema({
  id: String,
  label: String,
  type: String,
  placeholder: String,
  required: Boolean,
  enabled: { type: Boolean, default: true },
  options: { type: [String], default: undefined },
  system: Boolean,
  locked: Boolean,
}, { _id: false });
const MembershipSettings = mongoose.model('MembershipSettings', new mongoose.Schema({
  _id: String,
  renewalMonths: { type: [Number], default: undefined },
  renewalPrices: { type: mongoose.Schema.Types.Mixed, default: undefined },
  upiId: String,
  registration: {
    photo: String,
    extraLabel: String,
    extraRequired: Boolean,
    customFields: { type: [customFieldSchema], default: undefined },
  },
}));
const Branch = mongoose.model('LibraryBranch', new mongoose.Schema({ _id: String, name: { type: String, required: true },
  address: String, contactPerson: String, phone: String, mapsUrl: String,
}));

function validMapsUrl(value) {
  if (!value) return true;
  if (typeof value !== 'string' || value.length > 500) return false;
  try {
    const url = new URL(value);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return false;
    const host = url.hostname.toLowerCase();
    return host === 'maps.app.goo.gl' ||
      host === 'maps.google.com' ||
      (host === 'goo.gl' && url.pathname.startsWith('/maps')) ||
      (/^(?:www\.)?google\.[a-z.]+$/.test(host) && url.pathname.startsWith('/maps'));
  } catch {
    return false;
  }
}

async function branchDirectory() {
  const AttendanceStaff = mongoose.model('AttendanceStaff');
  const [registered, legacy, staffList] = await Promise.all([
    Branch.find().select('name address contactPerson phone mapsUrl -_id').lean(),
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
const localUpdates = new Map();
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
const effectiveShifts = (defaults = []) => [...new Set([...shifts, ...defaults.map((entry) => entry?.shift).filter(Boolean)])];
const validShiftName = (value) => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 60 && value.trim().toLowerCase() !== 'all';
const shiftTimingKey = (branch, shift) => Buffer.from(JSON.stringify([branch.toLowerCase(), shift])).toString('base64url');
const legacySeatKey = (branch, seat) => JSON.stringify([branch.toLowerCase(), seat.toLowerCase()]);
const seatCollation = { locale: 'en', strength: 2 };
const ownerFields = 'name email phone address age emergencyContact paymentMode durationDays daysRemaining rentCol1Paise rentCol2Paise rentRaw depositPaise depositCol1Paise depositCol2Paise isSemi notes sheetFlag alternatePhone whatsappLink referenceSeat importSource registrationAnswer registrationFields intakeBranch qrRegistration hasAadhaarPhoto hasPanPhoto createdAt assignment payments membershipVerification shiftTimings renewalRequestedAt +assignmentHistory';
const allowedPaymentModes = ['Cash', 'UPI', 'Bank transfer', 'Card', 'Other'];
const registrationFieldTypes = ['text', 'textarea', 'number', 'email', 'tel', 'date', 'select', 'radio', 'checkbox', 'file'];
const maxCustomFields = 30;
const optionFieldTypes = new Set(['select', 'radio', 'checkbox']);
const coreRegistrationFields = [
  { id: 'name', label: 'Full name', type: 'text', placeholder: '', required: true, enabled: true, options: [], system: true, locked: true },
  { id: 'age', label: 'Age', type: 'number', placeholder: '', required: true, enabled: true, options: [], system: true, locked: false },
  { id: 'email', label: 'Email', type: 'email', placeholder: '', required: true, enabled: true, options: [], system: true, locked: true },
  { id: 'phone', label: 'Mobile number', type: 'tel', placeholder: '', required: true, enabled: true, options: [], system: true, locked: false },
  { id: 'address', label: 'Address', type: 'textarea', placeholder: '', required: true, enabled: true, options: [], system: true, locked: false },
  { id: 'emergencyContact', label: 'Emergency contact number', type: 'tel', placeholder: '', required: true, enabled: true, options: [], system: true, locked: false },
  { id: 'branch', label: 'Preferred branch admin', type: 'select', placeholder: 'Any branch admin', required: false, enabled: true, options: [], system: true, locked: false },
  { id: 'photo', label: 'Student photo', type: 'file', placeholder: '', required: false, enabled: true, options: [], system: true, locked: false },
  { id: 'aadhaarPhoto', label: 'Aadhaar card', type: 'file', placeholder: '', required: false, enabled: true, options: [], system: true, locked: false },
  { id: 'panPhoto', label: 'PAN card', type: 'file', placeholder: '', required: false, enabled: true, options: [], system: true, locked: false },
];
const coreFieldById = new Map(coreRegistrationFields.map((field) => [field.id, field]));

function photoSettingFromFields(fields) {
  const photo = fields.find((field) => field.id === 'photo');
  if (!photo || photo.enabled === false) return 'hidden';
  return photo.required ? 'required' : 'optional';
}

function registrationCustomFields(settings) {
  const saved = settings?.registration?.customFields;
  if (Array.isArray(saved)) {
    const valid = saved.filter((field) => field?.id && field.label && registrationFieldTypes.includes(field.type));
    const hasCore = valid.some((field) => coreFieldById.has(field.id));
    if (hasCore) {
      const present = new Set(valid.map((field) => field.id));
      const missingCore = coreRegistrationFields.filter((field) => !present.has(field.id));
      return [...missingCore, ...valid].map((field) => {
        const core = coreFieldById.get(field.id);
        return core ? {
          ...core,
          ...field,
          type: core.type,
          system: true,
          locked: core.locked,
          ...(core.locked && { enabled: true, required: true }),
        } : { ...field, system: false, locked: false };
      });
    }
    const photoMode = settings?.registration?.photo ?? 'optional';
    const hydratedCore = coreRegistrationFields.map((field) => field.id === 'photo'
      ? { ...field, enabled: photoMode !== 'hidden', required: photoMode === 'required' }
      : { ...field });
    return [...hydratedCore, ...valid.map((field) => ({ ...field, system: false, locked: false }))];
  }
  const photoMode = settings?.registration?.photo ?? 'optional';
  const hydratedCore = coreRegistrationFields.map((field) => field.id === 'photo'
    ? { ...field, enabled: photoMode !== 'hidden', required: photoMode === 'required' }
    : { ...field });
  const legacyLabel = settings?.registration?.extraLabel?.trim();
  if (!legacyLabel) return hydratedCore;
  return [...hydratedCore, {
    id: 'extra',
    label: legacyLabel,
    type: 'text',
    placeholder: '',
    required: Boolean(settings?.registration?.extraRequired),
    enabled: true,
    options: [],
    system: false,
    locked: false,
  }];
}
const registrationSettings = (settings) => {
  const customFields = registrationCustomFields(settings);
  return {
    photo: photoSettingFromFields(customFields),
    extraLabel: settings?.registration?.extraLabel ?? '',
    extraRequired: settings?.registration?.extraRequired ?? false,
    customFields,
  };
};
function normalizeCustomFields(rawFields) {
  if (!Array.isArray(rawFields)) return { error: 'Invalid fields list.' };
  const customOnlyCount = rawFields.filter((item) => item && !coreFieldById.has(item.id)).length;
  if (customOnlyCount > maxCustomFields) return { error: `You can add up to ${maxCustomFields} custom fields.` };
  const fields = [];
  const usedIds = new Set();
  for (const [index, item] of rawFields.entries()) {
    if (!item || typeof item !== 'object') return { error: 'Invalid field configuration.' };
    const core = typeof item.id === 'string' ? coreFieldById.get(item.id.trim()) : undefined;
    const label = typeof item.label === 'string' ? item.label.trim() : '';
    const type = core ? core.type : item.type;
    const placeholder = typeof item.placeholder === 'string' ? item.placeholder.trim() : '';
    const required = core?.locked ? true : Boolean(item.required);
    const enabled = core?.locked ? true : item.enabled !== false;
    if (!label || label.length > 80) return { error: `Field #${index + 1}: enter a label up to 80 characters.` };
    if (!core && (!registrationFieldTypes.includes(type) || type === 'file')) {
      return { error: `Field "${label}": choose a valid field type.` };
    }
    if (placeholder.length > 120) return { error: `Field "${label}": placeholder can be up to 120 characters.` };
    let options = [];
    if (!core && optionFieldTypes.has(type)) {
      const rawOptions = Array.isArray(item.options)
        ? item.options
        : typeof item.options === 'string' ? item.options.split(/[\n,]/) : [];
      options = [...new Set(rawOptions.map((opt) => typeof opt === 'string' ? opt.trim() : '').filter(Boolean))];
      if (options.length > 50 || options.some((opt) => opt.length > 80)) {
        return { error: `Field "${label}": use up to 50 options (max 80 characters each).` };
      }
      if ((type === 'select' || type === 'radio') && !options.length) {
        return { error: `Field "${label}": add at least one option.` };
      }
    }
    if (core) {
      if (usedIds.has(core.id)) continue;
      usedIds.add(core.id);
      fields.push({ id: core.id, label, type: core.type, placeholder, required, enabled, options: [], system: true, locked: core.locked });
      continue;
    }
    const rawId = typeof item.id === 'string' ? item.id.trim() : '';
    let id = /^[a-z0-9_-]{1,40}$/i.test(rawId)
      ? rawId.toLowerCase()
      : label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32) || `field_${index + 1}`;
    let suffix = 2;
    const baseId = id;
    while (usedIds.has(id) || coreFieldById.has(id)) {
      id = `${baseId.slice(0, 36)}_${suffix++}`;
    }
    usedIds.add(id);
    fields.push({ id, label, type, placeholder, required, enabled, options, system: false, locked: false });
  }
  const missingCore = coreRegistrationFields.filter((core) => !usedIds.has(core.id));
  return { fields: [...missingCore, ...fields] };
}
function validateCustomFieldAnswers(settings, rawAnswers) {
  const fields = (settings?.customFields ?? []).filter((field) => !field.system && !coreFieldById.has(field.id) && field.enabled !== false);
  if (!fields.length) return { entries: [] };
  const input = rawAnswers && typeof rawAnswers === 'object' && !Array.isArray(rawAnswers) ? rawAnswers : {};
  const entries = [];
  for (const field of fields) {
    const raw = input[field.id];
    const hasOptions = Array.isArray(field.options) && field.options.length > 0;
    if (field.type === 'checkbox') {
      if (hasOptions) {
        const values = Array.isArray(raw) ? [...new Set(raw.map((v) => typeof v === 'string' ? v.trim() : '').filter(Boolean))] : [];
        if (field.required && !values.length) return { error: `Select at least one option for "${field.label}".` };
        if (values.some((v) => !field.options.includes(v))) return { error: `Choose valid options for "${field.label}".` };
        if (values.length) entries.push({ id: field.id, label: field.label, type: field.type, value: values });
      } else {
        const checked = raw === true || raw === 'true' || raw === 'yes' || raw === 'on';
        if (field.required && !checked) return { error: `Please check "${field.label}".` };
        entries.push({ id: field.id, label: field.label, type: field.type, value: checked });
      }
      continue;
    }
    const text = typeof raw === 'string' ? raw.trim() : (typeof raw === 'number' && Number.isFinite(raw) ? String(raw) : '');
    if (!text) {
      if (field.required) return { error: `Complete "${field.label}".` };
      continue;
    }
    if (field.type === 'text' && text.length > 200) return { error: `"${field.label}" can be up to 200 characters.` };
    if (field.type === 'textarea' && text.length > 1000) return { error: `"${field.label}" can be up to 1000 characters.` };
    if (field.type === 'number' && !/^-?\d+(?:\.\d+)?$/.test(text)) return { error: `Enter a valid number for "${field.label}".` };
    if (field.type === 'email' && !validEmail(text)) return { error: `Enter a valid email for "${field.label}".` };
    if (field.type === 'tel' && !/^[+\d\s()-]{7,20}$/.test(text)) return { error: `Enter a valid phone number for "${field.label}".` };
    if (field.type === 'date' && !validDate(text)) return { error: `Choose a valid date for "${field.label}".` };
    if ((field.type === 'select' || field.type === 'radio') && !field.options.includes(text)) {
      return { error: `Choose a valid option for "${field.label}".` };
    }
    entries.push({ id: field.id, label: field.label, type: field.type, value: field.type === 'number' ? Number(text) : text });
  }
  return { entries };
}
const normalizedEmail = (value) => typeof value === 'string' ? value.trim().toLowerCase() : '';
const validEmail = (value) => value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const placeholderId = (email) => 'owner:' + email;

function registrationLanOrigins(origin) {
  const url = new URL(origin);
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) return [];
  return Object.values(networkInterfaces()).flat().filter(({ family, internal, address }) =>
    family === 'IPv4' && !internal && /^(?:10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(address)
  ).map(({ address }) => {
    url.hostname = address;
    return url.origin;
  });
}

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

function updateBookingSchedule(branch, update) {
  const keys = [...new Set([branch].flat().map((name) => name.toLowerCase()))].sort();
  return serializeUpdates(BookingSchedule, keys, update);
}

async function serializeUpdates(model, keys, update) {
  const server = await mongoose.connection.db.admin().command({ hello: 1 });
  if (server.setName || server.msg === 'isdbgrid') {
    await model.init();
    for (const key of keys) {
      try {
        await model.updateOne({ _id: key }, { $setOnInsert: { revision: 0 } }, { upsert: true });
      } catch (error) {
        if (error.code !== 11000) throw error;
      }
    }
    return mongoose.connection.transaction(async (session) => {
      // A shared revision serializes changes across API processes.
      for (const key of keys) {
        await model.updateOne({ _id: key }, { $inc: { revision: 1 } }, { session });
      }
      return update(session);
    });
  }

  // The local launcher uses one API process and a standalone MongoDB server.
  const localKeys = keys.map((key) => model.modelName + ':' + key);
  const previous = localKeys.map((key) => localUpdates.get(key)?.catch(() => {}));
  const current = Promise.all(previous).then(() => update(null));
  for (const key of localKeys) localUpdates.set(key, current);
  try {
    return await current;
  } finally {
    for (const key of localKeys) {
      if (localUpdates.get(key) === current) localUpdates.delete(key);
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
  const paymentModes = [...new Set(receipts
    .map((receipt) => receipt.accountName || receipt.method)
    .filter((value) => typeof value === 'string' && value.trim()))];
  const paymentMode = paymentModes.length ? paymentModes.join(', ') : null;
  return { feePaise, receivedPaise, balancePaise, paid, paidOn, covered, verificationPending, paymentModes, paymentMode };
}

function membershipPaid(student) {
  return membershipPayment(student).paid;
}

function paymentBalanceError(student, amountPaise) {
  const { balancePaise, covered } = membershipPayment(student);
  if (covered || balancePaise === 0) return 'This membership fee has already been received.';
  if (balancePaise !== null && amountPaise > balancePaise) return 'This payment exceeds the remaining membership balance.';
  return '';
}

function studentSubscriptions({ assignment, assignmentHistory = [], payments = [], membershipVerification }) {
  const day = today();
  const seen = new Set();
  const list = [];

  function pushTerm(term, isCurrentAssignment) {
    if (!term?.validFrom || !term?.validUntil || term.state === 'vacated') return;
    const key = `${term.validFrom}/${term.validUntil}`;
    if (seen.has(key)) return;
    seen.add(key);
    const receipts = membershipReceipts(term, payments);
    const receivedPaise = receipts.reduce((total, r) => total + r.amountPaise, 0);
    const feePaise = term.feePaise ?? null;
    const balancePaise = feePaise === null ? null : Math.max(0, feePaise - receivedPaise);
    const modes = [...new Set(receipts.map((r) => r.accountName || r.method).filter((v) => typeof v === 'string' && v.trim()))];
    const verificationPending = Boolean(isCurrentAssignment && membershipVerification?.status === 'pending' &&
      membershipVerification.validFrom === term.validFrom && membershipVerification.validUntil === term.validUntil);
    const covered = feePaise === null
      ? receipts.some(({ settlesMembership }) => settlesMembership !== false)
      : balancePaise === 0;
    const paid = covered && !verificationPending;
    const status = term.validFrom <= day && term.validUntil >= day
      ? 'Active'
      : term.validFrom > day ? 'Upcoming' : 'Past';
    list.push({
      validFrom: term.validFrom,
      validUntil: term.validUntil,
      seat: term.seat || '',
      shift: term.shift || '',
      branch: term.branch || '',
      feePaise,
      receivedPaise,
      balancePaise,
      paid,
      paymentMode: modes.length ? modes.join(', ') : null,
      status,
      isCurrentAssignment: Boolean(isCurrentAssignment),
    });
  }

  pushTerm(assignment, true);
  for (let i = assignmentHistory.length - 1; i >= 0; i--) {
    const entry = assignmentHistory[i];
    if (entry?.kind === 'renewed' || entry?.kind === 'released') {
      pushTerm(entry.previous, false);
    }
  }

  const rank = { Active: 0, Upcoming: 1, Past: 2 };
  list.sort((a, b) => {
    const diff = (rank[a.status] ?? 9) - (rank[b.status] ?? 9);
    if (diff !== 0) return diff;
    return a.status === 'Upcoming'
      ? a.validFrom.localeCompare(b.validFrom)
      : b.validFrom.localeCompare(a.validFrom);
  });
  return list;
}

function ownerStudentView({ payments, membershipVerification, hasAadhaarPhoto, hasPanPhoto, assignmentHistory, ...student }) {
  const payment = membershipPayment({ assignment: student.assignment, payments, membershipVerification });
  const subscriptions = studentSubscriptions({ assignment: student.assignment, assignmentHistory, payments, membershipVerification });
  return {
    ...student,
    hasAadhaarPhoto: Boolean(hasAadhaarPhoto),
    hasPanPhoto: Boolean(hasPanPhoto),
    membershipPaid: payment.paid,
    membershipPayment: payment,
    subscriptions,
    subscriptionCount: subscriptions.length,
  };
}

async function ownerStudentWithSeatFloor(student) {
  return ownerStudentView({ ...student, assignment: await resolveSeatFloor(student.assignment) });
}

function paymentAmount(value) {
  return typeof value === 'string' && /^\d{1,7}(?:\.\d{1,2})?$/.test(value)
    ? Math.round(Number(value) * 100) : 0;
}
function paymentRequestView({ _id, amountPaise, status, upiReference, upiUrl, booking, createdAt }) {
  return {
    _id, amountPaise, status, upiReference, booking,
    requestedOn: createdAt ? dayFormat.format(createdAt) : undefined,
    ...(status === 'pending' && { upiUrl }),
  };
}

function ownerPaymentRequestView(request) {
  return { ...paymentRequestView(request), accountId: request.accountId, accountName: request.accountName };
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
  return branch && validShiftName(shift) && validDate(day) && day <= today()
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
    renewalRequestedAt: student.renewalRequestedAt,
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

async function parseStudentRegistrationBody(body, settings, { branchOverride, skipEmail = false, enforceRequired = true } = {}) {
  const { name: rawName, email: rawEmail, phone: rawPhone, branch, registrationAnswer, customFields } = body ?? {};
  const photo = body?.photo === '' ? undefined : body?.photo ?? undefined;
  const fieldConfig = (id) => settings.customFields.find((field) => field.id === id);
  const phoneCfg = fieldConfig('phone');
  const ageCfg = fieldConfig('age');
  const addressCfg = fieldConfig('address');
  const emergencyCfg = fieldConfig('emergencyContact');
  const branchCfg = fieldConfig('branch');
  const aadhaarCfg = fieldConfig('aadhaarPhoto');
  const panCfg = fieldConfig('panPhoto');

  const name = shortText(rawName);
  const email = normalizedEmail(rawEmail);
  if (!name || (!skipEmail && !validEmail(email))) {
    return { error: skipEmail ? 'Enter your full name.' : 'Enter your full name and a valid email.' };
  }

  const phoneText = typeof rawPhone === 'string' ? rawPhone.trim() : '';
  let phone = '';
  if (!enforceRequired) {
    if (phoneText) {
      phone = normalizeIndianMobile(phoneText);
      if (!phone) return { error: indianMobileMessage };
    }
  } else if (phoneCfg?.enabled !== false && (phoneCfg?.required || phoneText)) {
    phone = normalizeIndianMobile(phoneText);
    if (!phone) return { error: indianMobileMessage };
  }

  const contactInput = {};
  const addressText = typeof body?.address === 'string' ? body.address.trim() : '';
  if (addressCfg?.enabled !== false && ((enforceRequired && addressCfg?.required) || addressText)) contactInput.address = addressText;
  const hasAge = body?.age !== undefined && body?.age !== null && body?.age !== '' && Number(body?.age) !== 0;
  if (ageCfg?.enabled !== false && ((enforceRequired && ageCfg?.required) || hasAge)) contactInput.age = Number(body?.age ?? 0);
  const emergencyText = typeof body?.emergencyContact === 'string' ? body.emergencyContact.trim() : '';
  if (emergencyCfg?.enabled !== false && ((enforceRequired && emergencyCfg?.required) || emergencyText)) {
    contactInput.emergencyContact = emergencyText;
  }

  const contact = studentContactDetails(contactInput);
  if (contact.error) return contact;

  const branchText = shortText(branchOverride !== undefined ? branchOverride : branch);
  if (enforceRequired && branchOverride === undefined && branchCfg?.enabled !== false && branchCfg?.required && !branchText) {
    return { error: `Select ${branchCfg.label || 'a branch admin'}.` };
  }
  const intakeBranch = branchText ? await findBranch(branchText) : undefined;
  if (branchText && !intakeBranch) return { error: 'Choose a listed branch admin.' };

  const details = enforceRequired
    ? registrationDetails(settings, photo, registrationAnswer, customFields)
    : (photo !== undefined && !validPhoto(photo)
      ? { error: 'Choose a JPEG or PNG student photo up to 512 KB.' }
      : { ...(photo && { photo }) });
  if (details.error) return details;

  if (enforceRequired && aadhaarCfg?.enabled !== false && aadhaarCfg?.required && !body?.aadhaarPhoto) {
    return { error: `Upload ${aadhaarCfg.label || 'Aadhaar card'}.` };
  }
  if (enforceRequired && panCfg?.enabled !== false && panCfg?.required && !body?.panPhoto) {
    return { error: `Upload ${panCfg.label || 'PAN card'}.` };
  }
  const docError = applyDocumentUpdates(body ?? {}, details);
  if (docError) return { error: docError };

  return { name, email, phone, contact, intakeBranch, details };
}

export function registerPublicStudentLibrary(app, origin, localOrigin) {
  const registration = '/api/public/student-registration';
  const attempts = new Map();
  const windowMs = 15 * 60 * 1000;
  let resetAt = 0;

  app.get(registration, async (_req, res) => {
    res.set('Cache-Control', 'no-store');
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ error: 'Registration is temporarily unavailable. Please try again.' });
    }
    const [settings, branches] = await Promise.all([
      MembershipSettings.findById(membershipSettingsId).lean(),
      branchNames(),
    ]);
    res.json({ ...registrationSettings(settings), branches });
  });

  app.post(registration, (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const requestOrigin = req.get('Origin');
    const requestHost = req.get('Host');
    const localOrigins = [localOrigin?.origin, ...registrationLanOrigins(origin)].filter(Boolean);
    if (requestOrigin !== origin && !localOrigins.some((address) =>
      requestOrigin === address && new URL(address).host === requestHost)) {
      return res.status(403).json({ error: 'Open the registration link directly to submit the form.' });
    }
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ error: 'Registration is temporarily unavailable. Please try again.' });
    }
    if (Date.now() >= resetAt) {
      attempts.clear();
      resetAt = Date.now() + windowMs;
    }
    const count = attempts.get(req.ip) ?? 0;
    if (count >= 100) return res.status(429).json({ error: 'Too many submissions. Please try again later.' });
    attempts.set(req.ip, count + 1);
    next();
  }, express.json({ limit: '2400kb' }), async (req, res) => {
    const body = req.body ?? {};
    const settings = registrationSettings(await MembershipSettings.findById(membershipSettingsId).lean());
    const parsed = await parseStudentRegistrationBody(body, settings, { enforceRequired: true });
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const { name, email, phone, contact, intakeBranch, details } = parsed;
    const rawPaymentMode = typeof body.paymentMode === 'string' ? body.paymentMode.trim() : '';
    if (rawPaymentMode && !allowedPaymentModes.includes(rawPaymentMode)) {
      return res.status(400).json({ error: 'Choose a valid mode of payment.' });
    }

    await Student.init();
    if (!await Student.exists({ email }).collation({ locale: 'en', strength: 2 })) {
      try {
        await Student.create({
          googleId: placeholderId(email), loginEmail: email, email, name, ...(phone && { phone }), intakeBranch,
          ...(rawPaymentMode && { paymentMode: rawPaymentMode }),
          qrRegistration: true, ...contact, ...details,
        });
      } catch (error) {
        if (error.code !== 11000) throw error;
      }
    }
    res.status(201).json({ received: true });
  });

  app.use(registration, (error, _req, res, _next) => {
    const invalid = error.status === 400 || error.status === 413;
    if (!invalid) console.error('Student registration request failed:', error.name);
    res.status(invalid ? error.status : 503).json({
      error: invalid ? 'Check your registration details and photo size.' : 'Registration is temporarily unavailable. Please try again.',
    });
  });

  registerPublicLibrary(app, { branchNames, branchDirectory, BranchShiftDefault, shifts, origin, localOrigin });
}

function studentContactDetails({ address, age, emergencyContact }) {
  const details = {};
  if (address !== undefined) {
    details.address = typeof address === 'string' ? address.trim() : '';
    if (!details.address || details.address.length > 500) {
      return { error: 'Enter an address up to 500 characters.' };
    }
  }
  if (age !== undefined) {
    if (!Number.isInteger(age) || age < 1 || age > 120) {
      return { error: 'Enter an age between 1 and 120.' };
    }
    details.age = age;
  }
  if (emergencyContact !== undefined) {
    details.emergencyContact = normalizeIndianPhone(emergencyContact);
    if (!details.emergencyContact) return { error: `Emergency contact. ${indianPhoneMessage}` };
  }
  return details;
}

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

function registrationDetails(settings, photo, registrationAnswer, customFields) {
  if (settings.photo === 'required' && !photo) return { error: 'Upload a student photo.' };
  if (settings.photo !== 'hidden' && photo !== undefined && !validPhoto(photo)) {
    return { error: 'Choose a JPEG or PNG student photo up to 512 KB.' };
  }
  if (settings.customFields?.length) {
    const validated = validateCustomFieldAnswers(settings, customFields);
    if (validated.error) return { error: validated.error };
    const legacyEntry = validated.entries.find((entry) => entry.id === 'extra');
    return {
      ...(settings.photo !== 'hidden' && photo && { photo }),
      ...(validated.entries.length && { registrationFields: validated.entries }),
      ...(legacyEntry && typeof legacyEntry.value === 'string' && legacyEntry.value && {
        registrationAnswer: legacyEntry.label + ': ' + legacyEntry.value,
      }),
    };
  }
  const answer = typeof registrationAnswer === 'string' ? registrationAnswer.trim() : '';
  if (settings.extraLabel && (answer.length > 150 || (settings.extraRequired && !answer))) {
    return { error: 'Complete the additional registration field using up to 150 characters.' };
  }
  return {
    ...(settings.photo !== 'hidden' && photo && { photo }),
    ...(settings.extraLabel && answer && { registrationAnswer: settings.extraLabel + ': ' + answer }),
  };
}

export async function claimQrStudent(googleId, email) {
  const loginEmail = normalizedEmail(email);
  try {
    await Student.updateOne({ googleId: placeholderId(loginEmail), loginEmail, qrRegistration: true }, { $set: { googleId } });
  } catch (error) {
    if (error.code !== 11000) throw error;
  }
}

export function registerStudentPortal(router, requireRole, origin, requireAttendanceAccess, studentPhone, requireAccess = () => requireRole('superadmin')) {
  const studentOnly = requireRole('student');
  const ownerOnly = requireRole('superadmin');
  const sameBranchText = (left = '', right = '') => left.toLowerCase() === right.toLowerCase();
  const hasPermission = (req, permission) => req.isOwner || (req.staffPermissions ?? []).includes(permission);
  const inStaffBranch = (req, branchName) => !req.isStaff || sameBranchText(branchName, req.attendanceBranch);
  const studentInStaffBranch = (req, student) => {
    if (!req.isStaff) return true;
    const branchName = student?.assignment?.branch ?? student?.intakeBranch ?? '';
    return sameBranchText(branchName, req.attendanceBranch);
  };
  async function requireStaffStudentBranch(req, res, id) {
    if (!req.isStaff) return true;
    if (!mongoose.isObjectIdOrHexString(id)) {
      res.sendStatus(404);
      return false;
    }
    const target = await Student.findById(id).select('assignment.branch intakeBranch').lean();
    if (!target) {
      res.status(404).json({ error: 'Student not found.' });
      return false;
    }
    if (!studentInStaffBranch(req, target)) {
      res.status(403).json({ error: 'You can only access students in your assigned branch admin.' });
      return false;
    }
    return true;
  }
  function sanitizeStaffStudentView(req, view) {
    if (!req.isStaff) return view;
    const next = { ...view };
    if (!hasPermission(req, 'contacts')) {
      delete next.phone;
      delete next.emergencyContact;
      delete next.address;
      next.hasAadhaarPhoto = false;
      next.hasPanPhoto = false;
    }
    if (!hasPermission(req, 'fees') && !hasPermission(req, 'collectFees')) {
      delete next.membershipPayment;
      delete next.membershipPaid;
      delete next.paymentRequests;
    }
    return next;
  }
  registerWhatsAppSettings(router, ownerOnly, requireAccess);
  registerFinance(router, ownerOnly, { branchNames, findBranch, Student, today, validDate, paymentAmount, requireAccess, serializeUpdates });
  registerOwnerLibrary(router, ownerOnly, { validPhoto, requireAccess });

  router.get('/student', studentOnly, async (req, res) => {
    const student = await Student.findOne({ googleId: req.identity.googleId }).lean();
    const view = await studentView(student);
    if (!student) {
      const [settings, branches] = await Promise.all([
        MembershipSettings.findById(membershipSettingsId).lean(),
        branchNames(),
      ]);
      view.registration = registrationSettings(settings);
      view.branches = branches;
    }
    res.json(view);
  });

  router.post('/student/renewal-request', studentOnly, async (req, res) => {
    const { validFrom, validUntil } = req.body ?? {};
    if (!validDate(validFrom) || !validDate(validUntil) || validFrom > today() || validFrom > validUntil) {
      return res.status(400).json({ error: 'Open your current membership before requesting a renewal.' });
    }
    const filter = {
      googleId: req.identity.googleId,
      assignment: { $ne: null },
      'assignment.state': { $nin: ['reserved', 'vacated'] },
      'assignment.type': { $ne: 'floating' },
      'assignment.validFrom': validFrom,
      'assignment.validUntil': validUntil,
    };
    const student = await Student.findOneAndUpdate({ ...filter, renewalRequestedAt: null },
      { $set: { renewalRequestedAt: new Date() } }, { returnDocument: 'after' }).lean()
      ?? await Student.findOne({ ...filter, renewalRequestedAt: { $ne: null } }).lean();
    if (!student) return res.status(409).json({ error: 'Your membership changed. Refresh it before requesting renewal.' });
    res.json(await studentView(student));
  });

  router.get('/owner/renewal-requests', requireAccess('home', 'students'), async (req, res) => {
    const query = { renewalRequestedAt: { $type: 'date' }, 'assignment.state': { $nin: ['reserved', 'vacated'] } };
    if (req.isStaff) query['assignment.branch'] = req.attendanceBranch;
    const students = await Student.find(query).collation(seatCollation)
      .select('renewalRequestedAt assignment.validFrom assignment.validUntil').lean();
    res.json({ students, today: today() });
  });

  router.post('/student/register', studentOnly, async (req, res) => {
    const { googleId, email, phone: sessionPhone } = req.identity;
    const existing = await Student.findOne({ googleId }).lean();
    if (existing) return res.json(await studentView(existing));
    const settings = registrationSettings(await MembershipSettings.findById(membershipSettingsId).lean());
    const parsed = await parseStudentRegistrationBody(req.body ?? {}, settings, { skipEmail: true, enforceRequired: true });
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const loginEmail = normalizedEmail(email);
    const resolvedPhone = parsed.phone || sessionPhone;
    const rawPaymentMode = typeof req.body?.paymentMode === 'string' ? req.body.paymentMode.trim() : '';
    if (rawPaymentMode && !allowedPaymentModes.includes(rawPaymentMode)) {
      return res.status(400).json({ error: 'Choose a valid mode of payment.' });
    }
    const details = {
      name: parsed.name,
      ...(resolvedPhone && { phone: resolvedPhone }),
      ...(parsed.intakeBranch && { intakeBranch: parsed.intakeBranch }),
      ...(rawPaymentMode && { paymentMode: rawPaymentMode }),
      ...parsed.contact,
      ...parsed.details,
    };
    await Student.init();
    let student;
    try {
      student = await Student.findOneAndUpdate({ googleId: placeholderId(loginEmail), loginEmail },
        { $set: { ...details, googleId } }, { returnDocument: 'after' }).lean();
      student ??= await Student.findOneAndUpdate({ googleId },
        { $setOnInsert: { googleId, email: loginEmail, loginEmail, ...details } },
        { upsert: true, returnDocument: 'after' }).lean();
    } catch (error) {
      if (error.code !== 11000) throw error;
      student = await Student.findOne({ googleId }).lean();
      if (!student) return res.status(409).json({ error: 'This sign-in email is already linked to a student record.' });
    }
    res.json(await studentView(student));
  });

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
      const { phone, email } = req.body;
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
      const contact = studentContactDetails(req.body);
      if (contact.error) return res.status(400).json(contact);
      Object.assign(details, contact);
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
      return res.status(400).json({ error: 'This attendance QR has expired. Scan the current QR at your branch admin.' });
    }
    const { googleId } = req.identity;
    const studentFilter = { _id: studentId, googleId };
    const assigned = await Student.findOne(studentFilter)
      .select('assignment payments membershipVerification shiftTimings').lean();
    if (!assigned) return res.status(403).json({ error: 'This student ID does not match your signed-in account.' });

    const { assignment } = assigned;
    const location = await resolveSeatFloor(assignment);
    const shift = seatQr ? assignment?.shift : checkIn.shift;
    const matchesQr = assignment?.branch && assignment.seat && validShiftName(assignment.shift) &&
      validShiftName(shift) && !['reserved', 'vacated'].includes(assignment.state) &&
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
        : 'Shift hours are not configured. Ask management to set your shift hours.';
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
      (shift !== '' && !validShiftName(shift))) {
      return res.status(400).json({ error: 'Choose valid attendance filters and a date up to today.' });
    }
    if (req.staffPermissions && branch !== req.attendanceBranch) {
      return res.status(403).json({ error: 'You can only view attendance for your assigned branch admin.' });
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
    if (!selection) return res.status(400).json({ error: 'Choose a branch admin, shift and a date up to today.' });
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.sendStatus(404);
    const { day, branch, shift } = selection;
    if (req.staffPermissions && branch !== req.attendanceBranch) {
      return res.status(403).json({ error: 'You can only mark attendance for your assigned branch admin.' });
    }
    const filter = { _id: req.params.id, ...attendanceAssignment(day, branch, shift) };
    const student = await Student.findOne(filter).select('assignment payments membershipVerification').lean();
    const seat = student?.assignment?.seat;
    if (!seat) return res.status(409).json({ error: 'No eligible seat assignment for the selected date, branch admin and shift.' });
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
      return res.status(409).json({ error: 'This student has no eligible assignment for the selected date, branch admin and shift.' });
    }
    if (req.attendanceBranch && existing.attendance[0].branch !== req.attendanceBranch) return res.sendStatus(409);
    res.json({ attendance: existing.attendance[0] });
  });

  const staffAction = (permission) => (req, res, next) => {
    if (!req.attendanceBranch || !req.staffPermissions?.includes(permission)) return res.sendStatus(403);
    if (req.body?.branch !== req.attendanceBranch) return res.status(409).json({ error: 'Branch admin access changed. Refresh the management portal.' });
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
        return { status: 400, error: 'Choose seats from the same floor and branch admin.' };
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
  router.post('/owner/seats/:id/delete', requireAccess('removeSeat'), deleteSeat);
  router.post('/owner/seats/delete', requireAccess('removeSeat'), deleteSeat);

  router.post('/staff/attendance/:id/delete', requireAttendanceAccess, staffAction('removeAttendance'), async (req, res) => {
    const { day, shift } = req.body;
    if (!mongoose.isObjectIdOrHexString(req.params.id) || !validDate(day) || !validShiftName(shift)) return res.sendStatus(400);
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
    const [seats, students, floors, accounts] = await Promise.all([
      permissions.includes('seats') ? Seat.find({ branch }).select('floor seat type').sort({ floor: 1, row: 1, column: 1 }).lean() : undefined,
      permissions.includes('students') ? Student.find(branchStudents(branch))
        .select('name assignment googleId email' + (contact ? ' phone' : '') + (fees ? ' payments membershipVerification' : ''))
        .sort({ name: 1 }).lean() : undefined,
      permissions.includes('students') ? branchSeatFloors(branch) : undefined,
      collectFees ? paymentAccountOptions(branch) : undefined,
    ]);
    res.json({ branch, permissions, today: today(), shifts, seats, accounts, students: students?.map((student) => {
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
    const { amount, date, method, accountId, validFrom, validUntil, collectionId } = req.body;
    const amountPaise = paymentAmount(amount);
    const settlesMembership = req.body.settlesMembership === 'yes';
    if (!mongoose.isObjectIdOrHexString(id) || amountPaise <= 0 || !validDate(date) || date > today() ||
      !validDate(validFrom) || !validDate(validUntil) ||
      typeof collectionId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(collectionId)) {
      return res.status(400).json({ error: 'Enter a valid payment amount, date and method.' });
    }
    const account = await resolvePaymentAccount(accountId, method, req.attendanceBranch);
    if (!account) return res.status(400).json({ error: 'Choose a valid payment account.' });
    const eligible = {
      _id: id, 'assignment.branch': req.attendanceBranch, 'assignment.state': { $nin: ['reserved', 'vacated'] },
    };
    const student = await Student.findOne(eligible).select('assignment payments membershipVerification updatedAt').lean();
    if (!student) return res.status(404).json({ error: 'No approved student with that seat assignment was found in your branch admin.' });
    const payment = { amountPaise, date, ...account, settlesMembership, membership: { validFrom, validUntil },
      branch: req.attendanceBranch, collectionId, collectedBy: req.staffEmail };
    const payments = student.payments ?? [];
    const previous = payments.find((receipt) => receipt.collectionId === collectionId);
    if (previous) {
      if (previous.voidedAt || previous.collectedBy !== payment.collectedBy ||
        previous.amountPaise !== amountPaise || previous.date !== date || previous.method !== account.method ||
        previous.accountId !== account.accountId ||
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

  router.post('/owner/students/create', requireAccess('addStudent'), async (req, res) => {
    const { students, branch, enforceRegistration = false } = req.body ?? {};
    if (!Array.isArray(students) || !students.length || students.length > 100) {
      return res.status(400).json({ error: 'Submit between 1 and 100 students at a time.' });
    }
    const defaultBranch = req.isStaff ? req.attendanceBranch : branch;
    if (defaultBranch && !await findBranch(shortText(defaultBranch) || '')) {
      return res.status(400).json({ error: 'Choose a configured branch admin.' });
    }
    const settings = registrationSettings(await MembershipSettings.findById(membershipSettingsId).lean());
    // Staff can add a student before collecting their photo and ID documents.
    if (settings.photo === 'required') settings.photo = 'optional';
    settings.customFields = settings.customFields.map((field) => field.type === 'file' ? { ...field, required: false } : field);
    await Student.init();
    const created = [];
    const skipped = [];
    for (const [index, record] of students.entries()) {
      const parsed = await parseStudentRegistrationBody(
        { ...record, branch: record?.branch ?? defaultBranch ?? '' },
        settings,
        {
          branchOverride: req.isStaff ? req.attendanceBranch : undefined,
          enforceRequired: enforceRegistration === true,
        },
      );
      if (parsed.error) {
        skipped.push({ index, reason: parsed.error });
        continue;
      }
      const { name, email, phone, contact, intakeBranch, details } = parsed;
      const rawMode = typeof record?.paymentMode === 'string' ? record.paymentMode.trim() : '';
      if (rawMode && !allowedPaymentModes.includes(rawMode)) {
        skipped.push({ index, reason: 'Choose a valid mode of payment.' });
        continue;
      }
      if (await Student.exists({ email }).collation({ locale: 'en', strength: 2 })) {
        skipped.push({ index, reason: 'A student with this email already exists.' });
        continue;
      }
      try {
        const student = await Student.create({
          googleId: placeholderId(email), loginEmail: email, email, name,
          ...(phone && { phone }), ...(intakeBranch && { intakeBranch }), ...(rawMode && { paymentMode: rawMode }),
          ...contact, ...details,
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

  router.post('/owner/registration-settings', requireAccess('registrationSettings'), async (req, res) => {
    const { photo, extraRequired, customFields } = req.body ?? {};
    if (customFields === undefined && !['required', 'optional', 'hidden'].includes(photo)) {
      return res.status(400).json({ error: 'Choose a valid photo setting.' });
    }
    let nextRegistration;
    if (customFields !== undefined) {
      const normalized = normalizeCustomFields(customFields);
      if (normalized.error) return res.status(400).json({ error: normalized.error });
      const firstLegacy = normalized.fields.find((field) => field.id === 'extra');
      nextRegistration = {
        photo: photoSettingFromFields(normalized.fields),
        extraLabel: firstLegacy ? firstLegacy.label : '',
        extraRequired: firstLegacy ? firstLegacy.required : false,
        customFields: normalized.fields,
      };
    } else {
      const extraLabel = typeof req.body?.extraLabel === 'string' ? req.body.extraLabel.trim() : '';
      if (extraLabel.length > 60 || typeof extraRequired !== 'boolean' || (extraRequired && !extraLabel)) {
        return res.status(400).json({ error: 'Choose a photo setting and provide a label for any required extra field.' });
      }
      nextRegistration = {
        photo,
        extraLabel,
        extraRequired,
        customFields: extraLabel ? [{
          id: 'extra', label: extraLabel, type: 'text', placeholder: '', required: extraRequired, enabled: true, options: [],
        }] : [],
      };
    }
    const settings = await MembershipSettings.findByIdAndUpdate(membershipSettingsId,
      { $set: { registration: nextRegistration } },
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

  async function renameBranchReferences(oldName, newName) {
    const oldSeats = await Seat.find({ branch: oldName }).lean();
    if (oldSeats.length) {
      await Seat.bulkWrite(oldSeats.map((seat) => ({
        updateOne: {
          filter: { _id: seat._id },
          update: {
            $set: {
              branch: newName,
              key: seatKey(newName, seat.floor, seat.seat),
              ...(seat.row && seat.column && { positionKey: seatPositionKey(newName, seat.floor, seat) }),
            },
          },
        },
      })));
    }
    const oldDefaults = await BranchShiftDefault.find({ branch: oldName }).lean();
    for (const entry of oldDefaults) {
      const nextId = shiftTimingKey(newName, entry.shift);
      if (nextId !== entry._id) {
        await BranchShiftDefault.updateOne(
          { _id: nextId },
          { $set: { branch: newName, shift: entry.shift, start: entry.start, end: entry.end, feePaise: entry.feePaise } },
          { upsert: true },
        );
        await BranchShiftDefault.deleteOne({ _id: entry._id });
      } else {
        await BranchShiftDefault.updateOne({ _id: entry._id }, { $set: { branch: newName } });
      }
    }
    const oldScheduleKey = oldName.toLowerCase();
    const newScheduleKey = newName.toLowerCase();
    if (oldScheduleKey !== newScheduleKey) {
      const oldSchedule = await BookingSchedule.findById(oldScheduleKey).lean();
      if (oldSchedule) {
        await BookingSchedule.updateOne(
          { _id: newScheduleKey },
          { $set: { revision: oldSchedule.revision ?? 0 } },
          { upsert: true },
        );
        await BookingSchedule.deleteOne({ _id: oldScheduleKey });
      }
    }
    const renamedAccounts = await renameFinanceAccounts(oldName, newName);
    const updates = [
      CheckIn.updateMany({ branch: oldName }, { $set: { branch: newName } }),
      mongoose.model('AttendanceStaff').updateMany({ branch: oldName }, { $set: { branch: newName } }),
      mongoose.model('FinanceExpense').updateMany({ branch: oldName }, { $set: { branch: newName } }),
      mongoose.model('FinanceTransfer').updateMany({ branch: oldName }, { $set: { branch: newName } }),
      mongoose.model('FinanceTransfer').updateMany({ sourceBranch: oldName }, { $set: { sourceBranch: newName } }),
    ];
    if (mongoose.models.LibraryEnquiry) {
      updates.push(mongoose.models.LibraryEnquiry.updateMany({ branch: oldName }, { $set: { branch: newName } }));
    }
    await Promise.all(updates);

    const branchShiftNames = effectiveShifts(oldDefaults);
    const oldTimingKeys = branchShiftNames.map((shift) => shiftTimingKey(oldName, shift));
    const students = await Student.find({ $or: [
      { intakeBranch: oldName },
      { 'assignment.branch': oldName },
      { 'payments.branch': oldName },
      { 'paymentRequests.booking.branch': oldName },
      { 'attendance.branch': oldName },
      { 'assignmentHistory.previous.branch': oldName },
      ...oldTimingKeys.map((key) => ({ ['shiftTimings.' + key + '.branch']: oldName })),
    ] }).lean();
    for (const student of students) {
      const set = {};
      const unset = {};
      if (student.intakeBranch === oldName) set.intakeBranch = newName;
      if (student.assignment?.branch === oldName) set['assignment.branch'] = newName;
      if (Array.isArray(student.payments) && student.payments.some((entry) => entry?.branch === oldName)) {
        set.payments = student.payments.map((entry) => entry?.branch === oldName
          ? { ...entry, branch: newName, accountId: renamedAccounts.get(entry.accountId) ?? entry.accountId } : entry);
      }
      if (Array.isArray(student.paymentRequests) && student.paymentRequests.some((entry) => entry?.booking?.branch === oldName)) {
        set.paymentRequests = student.paymentRequests.map((entry) => entry?.booking?.branch === oldName
          ? { ...entry, accountId: renamedAccounts.get(entry.accountId) ?? entry.accountId,
            booking: { ...entry.booking, branch: newName } } : entry);
      }
      if (Array.isArray(student.attendance) && student.attendance.some((entry) => entry?.branch === oldName)) {
        set.attendance = student.attendance.map((entry) => entry?.branch === oldName ? { ...entry, branch: newName } : entry);
      }
      if (Array.isArray(student.assignmentHistory) && student.assignmentHistory.some((entry) => entry?.previous?.branch === oldName)) {
        set.assignmentHistory = student.assignmentHistory.map((entry) => entry?.previous?.branch === oldName
          ? { ...entry, previous: { ...entry.previous, branch: newName } } : entry);
      }
      if (student.shiftTimings && typeof student.shiftTimings === 'object') {
        for (const [oldKey, timing] of Object.entries(student.shiftTimings)) {
          if (timing?.branch === oldName && timing?.shift) {
            const newKey = shiftTimingKey(newName, timing.shift);
            set['shiftTimings.' + newKey] = { ...timing, branch: newName };
            if (newKey !== oldKey) unset['shiftTimings.' + oldKey] = 1;
          }
        }
      }
      if (Object.keys(set).length || Object.keys(unset).length) {
        await Student.updateOne(
          { _id: student._id },
          { ...(Object.keys(set).length && { $set: set }), ...(Object.keys(unset).length && { $unset: unset }) },
        );
      }
    }
  }

  router.post(['/owner/branches', '/owner/branches/edit'], requireAccess('addBranch', 'editBranch'), async (req, res) => {
    const editing = req.path.endsWith('/edit');
    if (req.isStaff && !hasPermission(req, editing ? 'editBranch' : 'addBranch')) {
      return res.status(403).json({ error: 'You do not have permission for this action.' });
    }
    if (req.isStaff && editing && !inStaffBranch(req, shortText(req.body?.previousName))) {
      return res.status(403).json({ error: 'You can only edit your assigned branch admin.' });
    }
    const name = shortText(req.body?.name);
    if (!name) return res.status(400).json({ error: 'Enter a branch admin name of up to 80 characters.' });
    const { address = '', contactPerson = '', phone = '', mapsUrl = '' } = req.body;
    const mobile = normalizeIndianMobile(phone);
    if (typeof phone !== 'string' || (phone.trim() && !mobile)) {
      return res.status(400).json({ error: indianMobileMessage });
    }
    if (typeof address !== 'string' || address.trim().length > 300 ||
        typeof contactPerson !== 'string' || contactPerson.trim().length > 80) {
      return res.status(400).json({ error: 'Check the address and contact name.' });
    }
    const cleanMapsUrl = typeof mapsUrl === 'string' ? mapsUrl.trim() : '';
    if (typeof mapsUrl !== 'string' || !validMapsUrl(cleanMapsUrl)) {
      return res.status(400).json({ error: 'Enter a valid Google Maps link (for example https://maps.app.goo.gl/... or https://www.google.com/maps/...).' });
    }
    let staffEmails;
    if (req.body.staff !== undefined) {
      if (!Array.isArray(req.body.staff) || req.body.staff.length > 200) {
        return res.status(400).json({ error: 'Select valid management members.' });
      }
      staffEmails = [...new Set(req.body.staff.map(normalizedEmail))];
      if (staffEmails.some((email) => !validEmail(email))) {
        return res.status(400).json({ error: 'Select valid management members.' });
      }
      if (staffEmails.length) {
        const count = await mongoose.model('AttendanceStaff').countDocuments({ _id: { $in: staffEmails } });
        if (count !== staffEmails.length) {
          return res.status(400).json({ error: 'One or more selected management accounts no longer exist. Refresh and try again.' });
        }
      }
    }
    const details = { name, address: address.trim(), contactPerson: contactPerson.trim(), phone: mobile, mapsUrl: cleanMapsUrl };
    if (req.path.endsWith('/edit')) {
      const previousName = shortText(req.body?.previousName) || name;
      const oldId = previousName.toLowerCase();
      const newId = name.toLowerCase();
      const renaming = name !== previousName;
      const existing = await Branch.findOne({ _id: oldId, name: previousName }).lean();
      if (!existing && !await Seat.exists({ branch: previousName })) {
        return res.status(404).json({ error: 'Branch admin no longer exists.' });
      }
      if (renaming && newId !== oldId && await findBranch(name)) {
        return res.status(409).json({ error: 'This branch admin already exists.' });
      }
      if (existing && newId !== oldId) {
        try {
          await Branch.create({ _id: newId, ...details });
        } catch (error) {
          if (error.code === 11000) return res.status(409).json({ error: 'This branch admin already exists.' });
          throw error;
        }
        await Branch.deleteOne({ _id: oldId, name: previousName });
      } else {
        await Branch.updateOne({ _id: newId }, { $set: details }, { upsert: true });
      }
      if (renaming) {
        await renameBranchReferences(previousName, name);
      }
      const staff = await syncBranchStaff(name, staffEmails);
      return res.json({ ...details, previousName, staff });
    }
    if (await findBranch(name)) return res.status(409).json({ error: 'This branch admin already exists.' });
    try {
      await Branch.create({ _id: name.toLowerCase(), ...details });
    } catch (error) {
      if (error.code === 11000) return res.status(409).json({ error: 'This branch admin already exists.' });
      throw error;
    }
    const staff = await syncBranchStaff(name, staffEmails);
    res.status(201).json({ ...details, staff });
  });

  router.post('/owner/branches/delete', requireAccess('removeBranch'), async (req, res) => {
    if (req.isStaff && !inStaffBranch(req, shortText(req.body?.name))) {
      return res.status(403).json({ error: 'You can only delete your assigned branch admin.' });
    }
    const name = shortText(req.body?.name);
    const force = req.body?.force === true;
    if (!name) return res.status(400).json({ error: 'Choose a branch admin.' });
    const activeAccountsFilter = { branch: name, archivedAt: null };
    const branchDefaults = await BranchShiftDefault.find({ branch: name }).select('shift -_id').lean();
    const timingKeys = effectiveShifts(branchDefaults).map((shift) => shiftTimingKey(name, shift));
    const linked = await Promise.all([
      mongoose.model('FinanceAccount').exists(activeAccountsFilter),
      Seat.exists({ branch: name }), BranchShiftDefault.exists({ branch: name }), CheckIn.exists({ branch: name }),
      mongoose.model('AttendanceStaff').exists({ branch: name }), mongoose.model('FinanceExpense').exists({ branch: name }),
      Student.exists({ $or: [
        { intakeBranch: name }, { 'assignment.branch': name }, { 'payments.branch': name }, { 'paymentRequests.booking.branch': name },
        { 'attendance.branch': name }, ...timingKeys.map((key) => ({ ['shiftTimings.' + key + '.branch']: name })),
      ] }),
    ]);
    if (linked.some(Boolean) && !force) {
      return res.status(409).json({
        error: 'This branch admin is linked to seats, management, payment accounts, settings or activity records.',
        hasLinks: true,
      });
    }
    if (force) {
      const unsetTimings = Object.fromEntries(timingKeys.map((key) => ['shiftTimings.' + key, 1]));
      await Promise.all([
        mongoose.model('FinanceAccount').updateMany(activeAccountsFilter, { $set: { archivedAt: new Date() }, $unset: { nameKey: 1 } }),
        Seat.deleteMany({ branch: name }),
        BranchShiftDefault.deleteMany({ branch: name }),
        CheckIn.deleteMany({ branch: name }),
        mongoose.model('AttendanceStaff').updateMany({ branch: name }, { $set: { branch: '' } }),
        Student.updateMany({ intakeBranch: name }, { $unset: { intakeBranch: 1 } }),
        Student.updateMany({ 'assignment.branch': name }, { $set: { assignment: null }, $unset: { seatSlots: 1 } }),
        Student.updateMany(
          { $or: timingKeys.map((key) => ({ ['shiftTimings.' + key + '.branch']: name })) },
          { $unset: unsetTimings },
        ),
      ]);
    }
    const result = await Branch.deleteOne({ _id: name.toLowerCase(), name });
    if (!result.deletedCount) return res.status(404).json({ error: 'Branch admin no longer exists.' });
    res.json({ name, forced: force });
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

  router.get('/owner/collections', requireAccess('home', 'finance', 'revenue', 'students'), async (req, res) => {
    const day = today();
    const collections = await weeklyCollections(day);
    res.json({
      today: day,
      collections: req.isStaff ? collections.filter(({ _id }) => inStaffBranch(req, _id.branch)) : collections,
    });
  });

  router.get('/owner/students', requireAccess('home', 'students', 'seats', 'branches', 'management', 'finance', 'revenue', 'enquiries', 'settings', 'joinQr', 'attendance'), async (req, res) => {
    const day = today();
    const includeStudents = hasPermission(req, 'home') || hasPermission(req, 'students');
    const includeCollections = hasPermission(req, 'home') || hasPermission(req, 'finance') || hasPermission(req, 'revenue');
    const includeWhatsapp = hasPermission(req, 'whatsappSettings') || hasPermission(req, 'students');
    const [students, collections, membershipSettings, shiftDefaults, whatsapp, branchDetails, floors] = await Promise.all([
      includeStudents ? Student.find().select(ownerFields).sort({ createdAt: -1 }).lean() : [],
      includeCollections ? weeklyCollections(day) : [],
      MembershipSettings.findById(membershipSettingsId).lean(),
      BranchShiftDefault.find().lean(),
      includeWhatsapp ? whatsappSettings() : null, branchDirectory(), branchSeatFloors(),
    ]);
    const lanOrigin = registrationLanOrigins(origin)[0];
    const scopedStudents = req.isStaff ? students.filter((student) => studentInStaffBranch(req, student)) : students;
    const scopedCollections = req.isStaff ? collections.filter(({ _id }) => inStaffBranch(req, _id.branch)) : collections;
    const scopedBranchDetails = req.isStaff ? branchDetails.filter(({ name }) => inStaffBranch(req, name)) : branchDetails;
    const scopedShiftDefaults = req.isStaff ? shiftDefaults.filter(({ branch }) => inStaffBranch(req, branch)) : shiftDefaults;
    const branches = req.isStaff ? [req.attendanceBranch] : branchDetails.map(({ name }) => name);
    res.json({
      students: scopedStudents.map((student) => sanitizeStaffStudentView(req, ownerStudentView(studentWithSeatFloor(student, floors)))),
      shifts: effectiveShifts(scopedShiftDefaults), today: day, collections: scopedCollections, shiftDefaults: scopedShiftDefaults, whatsapp,
      branchDetails: scopedBranchDetails, branches,
      registration: registrationSettings(membershipSettings),
      renewalMonths: membershipSettings?.renewalMonths ?? defaultRenewalMonths,
      renewalPrices: membershipSettings?.renewalPrices ?? {},
      defaultUpiId: hasPermission(req, 'membershipSettings') || hasPermission(req, 'collectFees')
        ? (membershipSettings?.upiId ?? merchantUpiId()) : '',
      registrationUrl: (lanOrigin || origin) + '/student/register',
      registrationOnLan: Boolean(lanOrigin) });
  });

  router.post('/owner/membership-settings', requireAccess('membershipSettings'), async (req, res) => {
    const value = req.body?.renewalMonths;
    const rawPrices = req.body?.renewalPrices;
    const rawUpiId = req.body?.upiId;
    if (value === undefined && rawUpiId === undefined && rawPrices === undefined) {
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
    let renewalPrices;
    if (rawPrices !== undefined) {
      let parsed = rawPrices;
      if (typeof rawPrices === 'string') {
        try { parsed = JSON.parse(rawPrices || '{}'); } catch { return res.status(400).json({ error: 'Enter valid duration prices.' }); }
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return res.status(400).json({ error: 'Enter valid duration prices.' });
      }
      renewalPrices = {};
      const allowed = new Set(value !== undefined ? renewalMonths : []);
      for (const [monthKey, amount] of Object.entries(parsed)) {
        if (!/^(?:[1-9]|1[0-2])$/.test(monthKey)) continue;
        if (value !== undefined && !allowed.has(Number(monthKey))) continue;
        const text = amount === null || amount === undefined ? '' : String(amount).trim();
        if (!text) continue;
        const paise = paymentAmount(text);
        if (!paise) return res.status(400).json({ error: `Enter a valid price for ${monthKey} month(s).` });
        renewalPrices[monthKey] = paise;
      }
    }
    const settings = await MembershipSettings.findByIdAndUpdate(membershipSettingsId,
      {
        $set: {
          ...(value !== undefined && { renewalMonths }),
          ...(renewalPrices !== undefined && { renewalPrices }),
          ...(rawUpiId !== undefined && { upiId }),
        },
      },
      { upsert: true, returnDocument: 'after' }).lean();
    res.json({
      renewalMonths: settings.renewalMonths ?? defaultRenewalMonths,
      renewalPrices: settings.renewalPrices ?? {},
      defaultUpiId: settings.upiId ?? merchantUpiId(),
    });
  });

  async function renameShiftReferences(branchName, oldShift, newShift, session = null) {
    const oldKey = shiftTimingKey(branchName, oldShift);
    const newKey = shiftTimingKey(branchName, newShift);
    const collation = { locale: 'en', strength: 2 };
    const matched = await Student.find({
      $or: [
        { 'assignment.branch': branchName, 'assignment.shift': oldShift },
        { 'attendance': { $elemMatch: { branch: branchName, shift: oldShift } } },
        { 'paymentRequests.booking': { $elemMatch: { branch: branchName, shift: oldShift } } },
        { [`shiftTimings.${oldKey}`]: { $exists: true } },
      ],
    }).collation(collation).select('assignment shiftTimings attendance paymentRequests').session(session).lean();
    for (const student of matched) {
      const set = {};
      const unset = {};
      if (student.assignment?.branch?.toLowerCase() === branchName.toLowerCase() && student.assignment?.shift === oldShift) {
        set['assignment.shift'] = newShift;
      }
      if (student.shiftTimings && student.shiftTimings[oldKey]) {
        set[`shiftTimings.${newKey}`] = { ...student.shiftTimings[oldKey], branch: branchName, shift: newShift };
        if (newKey !== oldKey) unset[`shiftTimings.${oldKey}`] = 1;
      }
      if (Array.isArray(student.attendance) && student.attendance.some((a) => a.branch?.toLowerCase() === branchName.toLowerCase() && a.shift === oldShift)) {
        set.attendance = student.attendance.map((a) =>
          a.branch?.toLowerCase() === branchName.toLowerCase() && a.shift === oldShift ? { ...a, shift: newShift } : a);
      }
      if (Array.isArray(student.paymentRequests) && student.paymentRequests.some((r) => r.booking?.branch?.toLowerCase() === branchName.toLowerCase() && r.booking?.shift === oldShift)) {
        set.paymentRequests = student.paymentRequests.map((r) =>
          r.booking?.branch?.toLowerCase() === branchName.toLowerCase() && r.booking?.shift === oldShift
            ? { ...r, booking: { ...r.booking, shift: newShift } } : r);
      }
      if (Object.keys(set).length || Object.keys(unset).length) {
        const update = {};
        if (Object.keys(set).length) update.$set = set;
        if (Object.keys(unset).length) update.$unset = unset;
        await Student.updateOne({ _id: student._id }, update, { session });
      }
    }
  }

  router.post('/owner/branch-shift-defaults', requireAccess('shiftSettings'), async (req, res) => {
    if (req.isStaff && req.body?.branch && !inStaffBranch(req, shortText(req.body.branch))) {
      return res.status(403).json({ error: 'You can only update shift defaults for your assigned branch admin.' });
    }
    if (req.isStaff && req.body?.allBranches === true) {
      return res.status(403).json({ error: 'You can only update shift defaults for your assigned branch admin.' });
    }
    const { start, end, feeAmount } = req.body ?? {};
    const shift = typeof req.body?.shift === 'string' ? req.body.shift.trim() : '';
    const previousShift = typeof req.body?.previousShift === 'string' ? req.body.previousShift.trim() : '';
    const renaming = Boolean(previousShift && previousShift !== shift);
    const allBranches = req.body?.allBranches === true;
    const branch = shortText(req.body?.branch);
    const hasFee = feeAmount !== undefined && String(feeAmount).trim() !== '';
    const feePaise = hasFee ? paymentAmount(feeAmount) : undefined;
    const fullDay = shift === fullDayShift;
    if ((!allBranches && !branch) || !validShiftName(shift) || (hasFee && !feePaise) ||
        (!fullDay && (!validTime(start) || !validTime(end) || start === end))) {
      return res.status(400).json({ error: 'Enter a valid shift name (up to 60 characters), branch admin, and distinct shift times.' });
    }
    const selected = allBranches ? await branchNames() : [await findBranch(branch)].filter(Boolean);
    if (!selected.length) return res.status(404).json({ error: 'Choose a configured branch admin.' });
    if (renaming) {
      for (const b of selected) {
        const duplicate = await BranchShiftDefault.exists({ _id: shiftTimingKey(b, shift) });
        if (duplicate) {
          return res.status(409).json({ error: `A shift named "${shift}" already exists in ${b}.` });
        }
      }
    }
    const settings = new Map(selected.map((branchName) => [shiftTimingKey(branchName, shift),
      { branch: branchName, shift, ...(feePaise !== undefined ? { feePaise } : {}), ...(fullDay ? {} : { start, end }) },
    ]));
    const removedIds = [];
    const conflict = await updateBookingSchedule(selected, async (session) => {
      for (const [key, values] of settings) {
        if (fullDay) continue;
        const configuredBranch = values.branch;
        const defaults = await branchTimings(configuredBranch, session);
        const lookupKey = renaming ? shiftTimingKey(configuredBranch, previousShift) : key;
        const previous = defaults.get(lookupKey);
        if (!renaming && previous?.start === start && previous?.end === end) continue;
        const yesterday = new Date(Date.parse(today()) - dayMs).toISOString().slice(0, 10);
        const floors = await branchSeatFloors(configuredBranch, session);
        const records = await seatAssignments(configuredBranch, session).where('assignment.validUntil').gte(yesterday);
        const bookings = records.map((student) => studentWithSeatFloor(student, floors));
        const matchShift = renaming ? previousShift : shift;
        const affected = bookings.filter(({ assignment, shiftTimings }) => assignment.shift === matchShift && !shiftTimings?.[lookupKey]);
        const updatedDefaults = new Map(defaults);
        if (renaming) updatedDefaults.delete(lookupKey);
        updatedDefaults.set(key, values);
        if (affected.some((booking) => createsBookingConflict(booking, bookings, defaults, updatedDefaults, values))) {
          return configuredBranch;
        }
      }
      if (renaming) {
        for (const [newId, values] of settings) {
          const oldId = shiftTimingKey(values.branch, previousShift);
          removedIds.push(oldId);
          await BranchShiftDefault.deleteOne({ _id: oldId }, { session });
          await BranchShiftDefault.updateOne({ _id: newId }, { $set: values }, { upsert: true, session });
          await renameShiftReferences(values.branch, previousShift, shift, session);
        }
      } else {
        await BranchShiftDefault.bulkWrite([...settings].map(([_id, values]) => ({
          updateOne: { filter: { _id }, update: { $set: values }, upsert: true },
        })), { session });
      }
    });
    if (conflict) return res.status(409).json({ error: `These hours would overlap bookings for the same seat in ${conflict}.` });
    const saved = [...settings].map(([_id, values]) => ({ _id, ...values }));
    res.json({
      ...(allBranches ? { settings: saved } : { setting: saved[0] }),
      ...(renaming ? { previousShift, removedIds } : {}),
    });
  });

  router.post('/owner/branch-shift-defaults/delete', requireAccess('shiftSettings'), async (req, res) => {
    if (req.isStaff && req.body?.branch && !inStaffBranch(req, shortText(req.body.branch))) {
      return res.status(403).json({ error: 'You can only delete shift defaults for your assigned branch admin.' });
    }
    if (req.isStaff && req.body?.allBranches === true) {
      return res.status(403).json({ error: 'You can only delete shift defaults for your assigned branch admin.' });
    }
    const shift = typeof req.body?.shift === 'string' ? req.body.shift.trim() : '';
    const allBranches = req.body?.allBranches === true;
    const force = req.body?.force === true;
    const branch = shortText(req.body?.branch);
    if ((!allBranches && !branch) || !validShiftName(shift)) {
      return res.status(400).json({ error: 'Choose a valid branch admin and shift to delete.' });
    }
    const selected = allBranches ? await branchNames() : [await findBranch(branch)].filter(Boolean);
    if (!selected.length) return res.status(404).json({ error: 'Choose a configured branch admin.' });
    const currentDay = today();
    if (!force) {
      const activeCount = await Student.countDocuments({
        'assignment.branch': { $in: selected },
        'assignment.shift': shift,
        'assignment.state': { $ne: 'vacated' },
        'assignment.validUntil': { $gte: currentDay },
      }).collation({ locale: 'en', strength: 2 });
      if (activeCount > 0) {
        return res.status(409).json({
          error: `${activeCount} active ${activeCount === 1 ? 'booking uses' : 'bookings use'} "${shift}". Delete anyway?`,
          activeCount,
        });
      }
    }
    const ids = selected.map((b) => shiftTimingKey(b, shift));
    await BranchShiftDefault.deleteMany({ _id: { $in: ids } });
    res.json({ deletedIds: ids, shift });
  });

  router.post('/owner/students/:id/shift-timing', requireAccess('editStudent'), async (req, res) => {
    if (!await requireStaffStudentBranch(req, res, req.params.id)) return;
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(404).json({ error: 'Student not found.' });
    const branch = shortText(req.body?.branch);
    const { shift, start, end } = req.body ?? {};
    const reset = req.body?.reset === true || req.body?.reset === 'true';
    if (!branch || !validShiftName(shift) || shift === fullDayShift || (!reset && (!validTime(start) || !validTime(end) || start === end))) {
      return res.status(400).json({ error: 'Choose a branch admin and shift with different start and end times.' });
    }
    const collation = { locale: 'en', strength: 2 };
    const seat = await Seat.findOne({ branch }).collation(collation).select('branch').lean();
    const existing = seat ? null : await Student.findOne({ _id: req.params.id, 'assignment.branch': branch })
      .collation(collation).select('assignment.branch').lean();
    const configuredBranch = seat?.branch ?? existing?.assignment?.branch;
    if (!configuredBranch) return res.status(404).json({ error: 'Add a branch admin and seat before setting shift timings.' });
    const key = shiftTimingKey(configuredBranch, shift);
    const result = await updateBookingSchedule(configuredBranch, async (session) => {
      const current = await Student.findById(req.params.id).select('assignment shiftTimings').session(session).lean();
      if (!current) return {};
      const defaults = await branchTimings(configuredBranch, session);
      const defaultTiming = defaults.get(key);
      if (reset && !defaultTiming) return { missingDefault: true };
      const useDefault = reset || Boolean(defaultTiming && defaultTiming.start === start && defaultTiming.end === end);
      const timing = useDefault ? defaultTiming : { branch: configuredBranch, shift, start, end };
      const { assignment } = current;
      const yesterday = new Date(Date.parse(today()) - dayMs).toISOString().slice(0, 10);
      if (assignment?.branch?.toLowerCase() === configuredBranch.toLowerCase() && assignment.shift === shift &&
          assignment.state !== 'vacated' && assignment.validUntil >= yesterday) {
        const floors = await branchSeatFloors(configuredBranch, session);
        const records = await seatAssignments(configuredBranch, session)
          .where('assignment.seat').equals(assignment.seat).where('assignment.validUntil').gte(yesterday);
        const bookings = records.map((student) => studentWithSeatFloor(student, floors));
        if (createsBookingConflict(studentWithSeatFloor(current, floors), bookings, defaults, defaults, timing)) {
          return { conflict: true };
        }
      }
      const update = useDefault
        ? { $unset: { ['shiftTimings.' + key]: 1 } }
        : { $set: { ['shiftTimings.' + key]: timing } };
      const student = await Student.findByIdAndUpdate(req.params.id, update,
        { returnDocument: 'after', session }).select(ownerFields).lean();
      return { student };
    });
    if (result.missingDefault) return res.status(404).json({ error: 'No branch shift default is configured for this shift.' });
    if (result.conflict) return res.status(409).json({ error: 'These shift hours would overlap another booking for this seat.' });
    const { student } = result;
    if (!student) return res.status(404).json({ error: 'Student not found.' });
    res.json({ student: await ownerStudentWithSeatFloor(student) });
  });

  router.get('/owner/students/:id/photo', requireAccess('students', 'contacts'), async (req, res) => {
    if (!await requireStaffStudentBranch(req, res, req.params.id)) return;
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.sendStatus(404);
    const student = await Student.findById(req.params.id).select('+photo').lean();
    if (!student?.photo) return res.sendStatus(404);
    sendPhoto(res, student.photo);
  });

  router.get('/owner/students/:id/documents/:kind', requireAccess('contacts'), async (req, res) => {
    if (!await requireStaffStudentBranch(req, res, req.params.id)) return;
    const field = documentFields[req.params.kind]?.[0];
    if (!field || !mongoose.isObjectIdOrHexString(req.params.id)) return res.sendStatus(404);
    const student = await Student.findById(req.params.id).select('+' + field).lean();
    if (!student?.[field]) return res.sendStatus(404);
    sendPhoto(res, student[field]);
  });

  router.post('/owner/students/:id/documents', requireAccess('editStudent'), async (req, res) => {
    if (!await requireStaffStudentBranch(req, res, req.params.id)) return;
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(404).json({ error: 'Student not found.' });
    const set = {};
    const unset = {};
    const docError = applyDocumentUpdates(req.body, set, unset);
    if (docError) return res.status(400).json({ error: docError });
    if (req.body?.photo !== undefined) {
      if (req.body.photo === null) {
        unset.photo = 1;
      } else if (!validPhoto(req.body.photo)) {
        return res.status(400).json({ error: 'Choose a JPEG or PNG student photo up to 512 KB.' });
      } else {
        set.photo = req.body.photo;
      }
    }
    if (!Object.keys(set).length && !Object.keys(unset).length) {
      return res.status(400).json({ error: 'Upload or remove a student, Aadhaar, or PAN card photo.' });
    }
    const update = { ...(Object.keys(set).length && { $set: set }), ...(Object.keys(unset).length && { $unset: unset }) };
    const student = await Student.findByIdAndUpdate(req.params.id, update, { returnDocument: 'after' })
      .select(ownerFields).lean();
    if (!student) return res.status(404).json({ error: 'Student not found.' });
    res.json({ student: await ownerStudentWithSeatFloor(student) });
  });

  router.post('/owner/students/:id/edit', requireAccess('editStudent'), async (req, res) => {
    if (!await requireStaffStudentBranch(req, res, req.params.id)) return;
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(404).json({ error: 'Student not found.' });
    const current = await Student.findById(req.params.id).select('googleId email loginEmail assignment').lean();
    if (!current) return res.status(404).json({ error: 'Student not found.' });
    const body = req.body ?? {};
    const name = shortText(body.name);
    const email = normalizedEmail(body.email);
    if (!name || !validEmail(email)) {
      return res.status(400).json({ error: 'Enter a full name and a valid email address.' });
    }
    const set = { name, email };
    const unset = {};
    if (body.phone !== undefined) {
      if (typeof body.phone !== 'string') return res.status(400).json({ error: indianMobileMessage });
      const rawPhone = body.phone.trim();
      if (rawPhone) {
        const phone = normalizeIndianMobile(rawPhone);
        if (!phone) return res.status(400).json({ error: indianMobileMessage });
        set.phone = phone;
      } else {
        unset.phone = 1;
      }
    }
    if (body.emergencyContact !== undefined) {
      if (typeof body.emergencyContact !== 'string') {
        return res.status(400).json({ error: `Emergency contact. ${indianPhoneMessage}` });
      }
      const rawEmergency = body.emergencyContact.trim();
      if (rawEmergency) {
        const emergencyContact = normalizeIndianPhone(rawEmergency);
        if (!emergencyContact) return res.status(400).json({ error: `Emergency contact. ${indianPhoneMessage}` });
        set.emergencyContact = emergencyContact;
      } else {
        unset.emergencyContact = 1;
      }
    }
    if (body.age !== undefined) {
      const rawAge = body.age;
      if (rawAge === '' || rawAge === null) {
        unset.age = 1;
      } else {
        const parsedAge = typeof rawAge === 'number' ? rawAge : typeof rawAge === 'string' && /^\d+$/.test(rawAge.trim()) ? Number(rawAge.trim()) : NaN;
        if (!Number.isInteger(parsedAge) || parsedAge < 1 || parsedAge > 120) {
          return res.status(400).json({ error: 'Enter an age between 1 and 120.' });
        }
        set.age = parsedAge;
      }
    }
    if (body.address !== undefined) {
      if (typeof body.address !== 'string' || body.address.trim().length > 500) {
        return res.status(400).json({ error: 'Enter an address up to 500 characters.' });
      }
      const address = body.address.trim();
      if (address) set.address = address;
      else unset.address = 1;
    }
    if (body.paymentMode !== undefined) {
      if (typeof body.paymentMode !== 'string') return res.status(400).json({ error: 'Choose a valid mode of payment.' });
      const mode = body.paymentMode.trim();
      if (mode) {
        if (!allowedPaymentModes.includes(mode)) return res.status(400).json({ error: 'Choose a valid mode of payment.' });
        set.paymentMode = mode;
      } else {
        unset.paymentMode = 1;
      }
    }
    if (body.intakeBranch !== undefined) {
      if (typeof body.intakeBranch !== 'string') return res.status(400).json({ error: 'Choose a listed branch admin.' });
      const requestedBranch = body.intakeBranch.trim();
      if (requestedBranch) {
        const found = await findBranch(shortText(requestedBranch) || '');
        if (!found) return res.status(400).json({ error: 'Choose a listed branch admin.' });
        if (current.assignment && current.assignment.state !== 'vacated' && current.assignment.branch &&
            current.assignment.branch.toLowerCase() !== found.toLowerCase()) {
          return res.status(409).json({
            error: `This student currently has a seat in ${current.assignment.branch}. Vacate that seat before changing branch.`,
          });
        }
        set.intakeBranch = found;
      } else if (current.assignment && current.assignment.state !== 'vacated' && current.assignment.branch) {
        return res.status(409).json({
          error: `This student currently has a seat in ${current.assignment.branch}. Vacate that seat before changing branch.`,
        });
      } else {
        unset.intakeBranch = 1;
      }
    }
    const emailChanged = email !== current.email?.toLowerCase();
    if (emailChanged) {
      const duplicate = await Student.exists({ _id: { $ne: current._id }, email }).collation({ locale: 'en', strength: 2 });
      if (duplicate) return res.status(409).json({ error: 'A student with this email already exists.' });
      if (current.loginEmail && current.googleId === placeholderId(current.loginEmail)) {
        set.googleId = placeholderId(email);
        set.loginEmail = email;
      }
    }
    const update = { $set: set, ...(Object.keys(unset).length && { $unset: unset }) };
    let student;
    try {
      student = await Student.findByIdAndUpdate(current._id, update, { returnDocument: 'after' })
        .select(ownerFields).lean();
    } catch (error) {
      if (error.code === 11000) return res.status(409).json({ error: 'A student with this email already exists.' });
      throw error;
    }
    if (!student) return res.status(404).json({ error: 'Student not found.' });
    res.json({ student: await ownerStudentWithSeatFloor(student) });
  });

  router.post('/owner/students/:id/delete', requireAccess('removeStudent'), async (req, res) => {
    if (!await requireStaffStudentBranch(req, res, req.params.id)) return;
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(404).json({ error: 'Student not found.' });
    const removed = await Student.findByIdAndDelete(req.params.id).select('_id').lean();
    if (!removed) return res.status(404).json({ error: 'Student not found.' });
    res.json({ removed: true, id: String(removed._id) });
  });

  async function saveAssignment(req, res, fromBooking = false) {
    const { shift, validFrom, validUntil, feeAmount } = req.body ?? {};
    const branchName = shortText(req.body?.branch);
    const seatLabel = shortText(req.body?.seat);
    const requestedFloor = shortText(req.body?.floor);
    if (!branchName || !seatLabel || (req.body?.floor !== undefined && !requestedFloor) || !validShiftName(shift) || !validDate(validFrom) ||
        !validDate(validUntil) || validFrom > validUntil) {
      return res.status(400).json({ error: 'Enter a branch admin, seat, shift and valid membership dates.' });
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
            : { status: 404, error: 'Add this branch admin, floor and seat in Seats before assigning it to a student.' };
        }
        const { branch, floor, seat, type = 'fixed' } = selection.seat;
        if (type === 'floating' && days !== 1) return { status: 400, error: 'Floating seats can be booked for one date.' };
        const current = await Student.findOne(filter).select('intakeBranch assignment shiftTimings payments membershipVerification updatedAt').session(session).lean();
        if (!current) return {};
        if (current.intakeBranch && current.intakeBranch.toLowerCase() !== branch.toLowerCase()) {
          return {
            status: 409,
            error: `This student belongs to ${current.intakeBranch} branch and cannot be assigned a seat in ${branch}.`,
          };
        }
        const previous = await resolveSeatFloor(current.assignment);
        if (previous && previous.state !== 'vacated' && !sameSeat(previous, { branch, floor, seat })) {
          return {
            status: 409,
            error: `This student is already assigned to seat ${previous.seat} (${previous.shift} shift, ${previous.branch}). Remove or vacate the existing assignment first.`,
          };
        }
        if (req.body.intent === 'renew' && req.body.previousValidUntil !== undefined &&
            (current.assignment?.validFrom !== req.body.previousValidFrom || current.assignment?.validUntil !== req.body.previousValidUntil ||
            ['reserved', 'vacated'].includes(current.assignment?.state))) {
          return { status: 409, error: 'The membership changed. Refresh the student before renewing.' };
        }
        if (req.body.intent === 'renew' && previous && previous.state !== 'vacated' && previous.validUntil && validFrom <= previous.validUntil) {
          return {
            status: 409,
            error: `New subscription must start after ${previous.validUntil}.`,
          };
        }
        const assignment = { branch, floor, shift, seat, validFrom, validUntil,
          feePaise: feePaise ?? current.assignment?.feePaise, type, state };
        const key = seatKey(branch, floor, seat);
        const defaults = await branchTimings(branch, session);
        const occupiedShifts = shift === fullDayShift
          ? effectiveShifts([...defaults.values()]).filter((s) => s !== fullDayShift)
          : [shift];
        const requestedStart = req.body?.shiftStart;
        const requestedEnd = req.body?.shiftEnd;
        const hasRequestedTiming = shift !== fullDayShift && validTime(requestedStart) && validTime(requestedEnd) && requestedStart !== requestedEnd;
        const timingKey = shiftTimingKey(branch, shift);
        const defaultTiming = defaults.get(timingKey);
        const matchesDefault = hasRequestedTiming && Boolean(defaultTiming && defaultTiming.start === requestedStart && defaultTiming.end === requestedEnd);
        const savedTiming = hasRequestedTiming && !matchesDefault ? { branch, shift, start: requestedStart, end: requestedEnd } : null;
        const clearTiming = matchesDefault && Boolean(current.shiftTimings?.[timingKey]);
        const timing = savedTiming ?? (matchesDefault ? defaultTiming : assignmentTiming({ assignment, shiftTimings: current.shiftTimings }, defaults));
        const seatSlots = Array.from({ length: days }, (_, offset) => occupiedShifts.map((occupiedShift) =>
          shift !== fullDayShift && validTime(timing?.start) && validTime(timing?.end) && timing.start !== timing.end
            ? JSON.stringify([key, from + offset * dayMs, occupiedShift, timing.start, timing.end])
            : JSON.stringify([key, from + offset * dayMs, occupiedShift]))).flat();
        const bookings = await seatAssignments(branch, session)
          .where('assignment.seat').equals(seat).where('_id').ne(current._id);
        const floors = legacySeatFloors(selection.inventory);
        if (bookings.some((booking) => sameSeat(assignment, seatWithFloor(booking.assignment, floors)) &&
          bookingsOverlap(assignment, timing, booking.assignment, assignmentTiming(booking, defaults)))) {
          return { conflict: true };
        }
        const kind = assignmentChange(previous, assignment, req.body?.intent === 'renew');
        const editingSameTermDates = req.body?.intent !== 'renew' && previous && previous.state !== 'vacated' &&
          sameSeat(previous, assignment) && (previous.validFrom !== validFrom || previous.validUntil !== validUntil);
        const setFields = { assignment, seatSlots, ...(!current.intakeBranch && { intakeBranch: branch }), ...(savedTiming && { ['shiftTimings.' + timingKey]: savedTiming }) };
        const updateOptions = { returnDocument: 'after', session };
        if (editingSameTermDates) {
          const hasMatchingReceipt = (current.payments ?? []).some((receipt) =>
            !receipt.voidedAt &&
            receipt.membership?.validFrom === previous.validFrom &&
            receipt.membership?.validUntil === previous.validUntil);
          if (hasMatchingReceipt) {
            setFields['payments.$[termReceipt].membership'] = { validFrom, validUntil };
            updateOptions.arrayFilters = [{
              'termReceipt.voidedAt': null,
              'termReceipt.membership.validFrom': previous.validFrom,
              'termReceipt.membership.validUntil': previous.validUntil,
            }];
          }
          if (current.membershipVerification?.validFrom === previous.validFrom &&
              current.membershipVerification?.validUntil === previous.validUntil) {
            setFields['membershipVerification.validFrom'] = validFrom;
            setFields['membershipVerification.validUntil'] = validUntil;
          }
        }
        const change = { $set: setFields };
        const unset = {};
        if (clearTiming) unset['shiftTimings.' + timingKey] = 1;
        if (state === 'reserved' || previous?.validFrom !== validFrom || previous?.validUntil !== validUntil) {
          unset.renewalRequestedAt = 1;
        }
        if (Object.keys(unset).length) change.$unset = unset;
        if (kind) change.$push = { assignmentHistory: { kind, at: new Date(), previous, assignment } };
        const student = await Student.findOneAndUpdate({ ...filter, updatedAt: current.updatedAt ?? null }, change, updateOptions)
          .select(ownerFields).lean();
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

  router.post('/owner/students/:id/approve', requireAccess('approveStudent'), async (req, res) => {
    if (req.isStaff && !inStaffBranch(req, shortText(req.body?.branch))) {
      return res.status(403).json({ error: 'You can only assign seats in your assigned branch admin.' });
    }
    return saveAssignment(req, res);
  });
  router.post('/owner/bookings/:id/assign', requireAccess('assignSeat'), async (req, res) => {
    if (req.isStaff && !inStaffBranch(req, shortText(req.body?.branch))) {
      return res.status(403).json({ error: 'You can only assign seats in your assigned branch admin.' });
    }
    return saveAssignment(req, res, true);
  });

  router.get('/owner/students/:id/history', requireAccess('students'), async (req, res) => {
    if (!await requireStaffStudentBranch(req, res, req.params.id)) return;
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

  router.get('/owner/bookings', requireAccess('seats', 'students'), async (req, res) => {
    const [inventory, students, settings] = await Promise.all([
      Seat.find().select('key branch floor seat type row column batchId').sort({ branch: 1, floor: 1, seat: 1 }).lean(),
      Student.find().select(ownerFields + ' updatedAt').sort({ name: 1 }).lean(),
      BranchShiftDefault.find().lean(),
    ]);
    const scopedInventory = req.isStaff ? inventory.filter((seat) => inStaffBranch(req, seat.branch)) : inventory;
    const scopedStudents = req.isStaff ? students.filter((student) => studentInStaffBranch(req, student)) : students;
    const scopedSettings = req.isStaff ? settings.filter((setting) => inStaffBranch(req, setting.branch)) : settings;
    const defaults = new Map(scopedSettings.map((setting) => [setting._id, setting]));
    const floors = legacySeatFloors(scopedInventory);
    const seats = new Map(scopedInventory.map((seat) => {
      const key = seatKey(seat.branch, seat.floor, seat.seat);
      return [key, { ...seat, key }];
    }));
    const bookings = scopedStudents.map((student) => studentWithSeatFloor(student, floors));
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
        ...sanitizeStaffStudentView(req, ownerStudentView(student)),
        bookingTiming: student.assignment ? assignmentTiming(student, defaults) : null,
      })),
      shifts: effectiveShifts(scopedSettings), shiftDefaults: scopedSettings, today: today(), independentSeatLabels: true, seatLayoutVersion: 4,
    });
  });

  router.post(['/owner/seats', '/staff/seats/create'], requireAccess('addSeat'), async (req, res) => {
    let branch = shortText(req.body?.branch);
    if (req.staffPermissions && (!req.attendanceBranch || !req.staffPermissions.includes('addSeat') || !inStaffBranch(req, branch))) {
      return res.status(403).json({ error: 'You do not have permission to create seats for this branch.' });
    }
    let floor = shortText(req.body?.floor);
    if (!floor && branch) {
      const branchSeat = await Seat.findOne({ branch }).collation({ locale: 'en', strength: 2 }).select('floor').lean();
      floor = branchSeat?.floor ?? defaultSeatFloor;
    }
    const seat = shortText(req.body?.seat);
    const { type } = req.body ?? {};
    const isBatch = req.body?.count !== undefined;
    const rawCount = req.body?.count;
    const count = (typeof rawCount === 'string' || typeof rawCount === 'number') &&
      /^[1-9]\d{0,2}$/.test(rawCount) ? Number(rawCount) : 0;
    if (!branch || (!isBatch && !seat) || !['fixed', 'floating'].includes(type)) {
      return res.status(400).json({ error: 'Enter the branch admin and seat details.' });
    }
    const explicitPosition = isBatch || req.body.row !== undefined || req.body.column !== undefined;
    const inferred = seatMapPosition({ seat });
    const row = explicitPosition ? mapRowCode(shortText(req.body.row)) : inferred?.row;
    const inputColumn = isBatch ? req.body.column ?? 1 : explicitPosition ? req.body.column : inferred?.column;
    const column = mapColumn(inputColumn);
    if (explicitPosition && (!row || column === undefined)) {
      return res.status(400).json({ error: `Choose a map row from 1–${maxMapRow} and a column from 1–24.` });
    }
    const requestedWidth = req.body.seatsPerRow === undefined ? count : mapColumn(req.body.seatsPerRow);
    const width = Math.min(count, requestedWidth ?? 0);
    const firstRow = mapRowNumber(row);
    if (isBatch && (!width || column + width - 1 > 24 || firstRow + Math.ceil(count / width) - 1 > maxMapRow)) {
      return res.status(400).json({ error: `Choose a seat count and row width that fit within map rows 1–${maxMapRow} and columns 1–24.` });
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
      const mapRow = isBatch ? mapRowCode(firstRow + Math.floor(offset / width)) : row;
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
      })) return res.status(409).json({ error: `Row ${mapRowNumber(item.row)}, column ${item.column} already has a seat.` });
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

  router.post('/owner/seats/:id/position', requireAccess('editSeat'), async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(404).json({ error: 'Seat not found.' });
    const row = mapRowCode(shortText(req.body?.row));
    const column = mapColumn(req.body?.column);
    if (!row || column === undefined) {
      return res.status(400).json({ error: `Choose a map row from 1–${maxMapRow} and a column from 1–24.` });
    }
    const seat = await Seat.findById(req.params.id).lean();
    if (!seat) return res.status(404).json({ error: 'Seat not found.' });
    if (req.isStaff && !inStaffBranch(req, seat.branch)) {
      return res.status(403).json({ error: 'You can only edit seats in your assigned branch admin.' });
    }
    const { branch, floor } = seat;
    const position = { row, column };
    const positionKey = seatPositionKey(branch, floor, position);
    const { occupied, legacyLabels } = await seatLayoutConflicts(branch, floor, [{ ...seat, ...position }], seat._id);
    const conflict = `Row ${mapRowNumber(row)}, column ${column} already has a seat.`;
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

  router.post('/owner/bookings/:id/vacate', requireAccess('assignSeat'), async (req, res) => {
    if (!await requireStaffStudentBranch(req, res, req.params.id)) return;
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
      { $set: update, $unset: { seatSlots: 1, renewalRequestedAt: 1 },
        $push: { assignmentHistory: { kind: 'released', at: new Date(), previous } } },
      { returnDocument: 'after' }).select(ownerFields).lean();
    if (!released) return res.status(409).json({ error: 'This booking has changed. Refresh the seat map.' });
    res.json({ student: await ownerStudentWithSeatFloor(released) });
  });

  router.post('/owner/students/:id/payment-status', requireAccess('collectFees'), async (req, res) => {
    if (!await requireStaffStudentBranch(req, res, req.params.id)) return;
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
    const payment = membershipPayment(student);
    const vacatedAndPaid = student.assignment?.state === 'vacated' && (payment.balancePaise === 0 ||
      membershipPayment({ ...student, assignment: { ...student.assignment, state: 'booked' } }).covered);
    if (vacatedAndPaid) {
      return res.status(409).json({ error: 'This membership fee has already been received.' });
    }
    if (!student.assignment || ['reserved', 'vacated'].includes(student.assignment.state)) {
      return res.status(409).json({ error: 'Assign a seat before recording a payment.' });
    }
    if (!payment.covered) {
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

  router.post('/owner/students/:id/payments/:receiptId/void', requireAccess('voidPayments'), async (req, res) => {
    if (!await requireStaffStudentBranch(req, res, req.params.id)) return;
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

  router.post('/owner/students/:id/payments/:receiptId/hide-finance', requireAccess('voidPayments'), async (req, res) => {
    if (!await requireStaffStudentBranch(req, res, req.params.id)) return;
    const { id, receiptId } = req.params;
    const { date, amountPaise } = req.body ?? {};
    if (!mongoose.isObjectIdOrHexString(id) || !mongoose.isObjectIdOrHexString(receiptId) ||
      !validDate(date) || !Number.isSafeInteger(amountPaise) || amountPaise <= 0) {
      return res.status(400).json({ error: 'Open the payment from the Finance report and try again.' });
    }
    const student = await Student.findOneAndUpdate({
      _id: id,
      'paymentRequests._id': { $ne: receiptId },
      payments: { $elemMatch: { _id: receiptId, date, amountPaise, upiReference: { $in: [null, ''] }, voidedAt: null, hiddenFromFinanceAt: null } },
    }, { $set: { 'payments.$[receipt].hiddenFromFinanceAt': new Date() } }, {
      arrayFilters: [{ 'receipt._id': new mongoose.Types.ObjectId(receiptId) }],
      returnDocument: 'after',
    }).select(ownerFields).lean();
    if (!student) {
      return res.status(409).json({ error: 'This payment changed, was already removed from Finance, or was verified through a payment request.' });
    }
    res.json({ student: await ownerStudentWithSeatFloor(student), receipt: student.payments.find(({ _id }) => _id.equals(receiptId)) });
  });

  router.post('/owner/students/:id/payments/:receiptId/restore-finance', requireAccess('voidPayments'), async (req, res) => {
    if (!await requireStaffStudentBranch(req, res, req.params.id)) return;
    const { id, receiptId } = req.params;
    if (!mongoose.isObjectIdOrHexString(id) || !mongoose.isObjectIdOrHexString(receiptId)) {
      return res.status(400).json({ error: 'Invalid payment reference.' });
    }
    const student = await Student.findOneAndUpdate({
      _id: id,
      payments: { $elemMatch: { _id: receiptId, voidedAt: null, hiddenFromFinanceAt: { $ne: null } } },
    }, { $unset: { 'payments.$[receipt].hiddenFromFinanceAt': 1 } }, {
      arrayFilters: [{ 'receipt._id': new mongoose.Types.ObjectId(receiptId) }],
      returnDocument: 'after',
    }).select(ownerFields).lean();
    if (!student) {
      return res.status(409).json({ error: 'This payment is already visible in Finance or was voided.' });
    }
    res.json({ student: await ownerStudentWithSeatFloor(student), receipt: student.payments.find(({ _id }) => _id.equals(receiptId)) });
  });

  router.post('/owner/students/:id/payment', requireAccess('collectFees'), async (req, res) => {
    if (!await requireStaffStudentBranch(req, res, req.params.id)) return;
    const { amount, date, method, accountId } = req.body ?? {};
    const amountPaise = paymentAmount(amount);
    if (amountPaise <= 0 || !validDate(date) || date > today()) {
      return res.status(400).json({ error: 'Enter a valid payment amount and date.' });
    }
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.status(404).json({ error: 'Student not found.' });
    const eligible = { _id: req.params.id, assignment: { $ne: null }, 'assignment.state': { $nin: ['reserved', 'vacated'] } };
    const assigned = await Student.findOne(eligible).select('assignment payments updatedAt').lean();
    if (!assigned) {
      const exists = await Student.exists({ _id: req.params.id });
      if (!exists) return res.status(404).json({ error: 'Student not found.' });
      return res.status(409).json({ error: 'Assign a seat before recording a payment.' });
    }
    const account = await resolvePaymentAccount(accountId, method, assigned.assignment.branch);
    if (!account) return res.status(400).json({ error: 'Choose a valid payment account.' });
    const membership = membershipTerm(assigned.assignment);
    if (!membership) return res.status(409).json({ error: 'Set the membership dates before recording a payment.' });
    const balanceError = paymentBalanceError({ ...assigned, assignment: { ...assigned.assignment, state: 'booked' } }, amountPaise);
    if (balanceError) return res.status(409).json({ error: balanceError });
    const settlesMembership = req.body?.settlesMembership === true || req.body?.settlesMembership === 'yes';
    const student = await Student.findOneAndUpdate({
      ...eligible,
      'assignment.branch': assigned.assignment.branch,
      'assignment.validFrom': membership.validFrom,
      'assignment.validUntil': membership.validUntil,
      'assignment.feePaise': assigned.assignment.feePaise ?? null,
      updatedAt: assigned.updatedAt ?? null,
      [`payments.${assigned.payments?.length ?? 0}`]: { $exists: false },
    }, { $push: { payments: { amountPaise, date, ...account, membership, settlesMembership, branch: assigned.assignment.branch } } },
    { returnDocument: 'after' }).select(ownerFields).lean();
    if (!student) return res.status(409).json({ error: 'The payment or membership changed. Review the balance and try again.' });
    res.json({ receipt: student.payments.at(-1), student: await ownerStudentWithSeatFloor(student) });
  });

  router.get('/owner/students/:id/payment-requests', requireAccess('fees', 'collectFees'), async (req, res) => {
    if (!await requireStaffStudentBranch(req, res, req.params.id)) return;
    if (!mongoose.isObjectIdOrHexString(req.params.id)) return res.sendStatus(404);
    const [student, settings] = await Promise.all([
      Student.findById(req.params.id).select('paymentRequests payments googleId phone email address createdAt assignment').lean(),
      MembershipSettings.findById(membershipSettingsId).lean(),
    ]);
    if (!student) return res.sendStatus(404);
    const branchName = student.assignment?.branch || '';
    const [accounts, phone, branchDetails] = await Promise.all([
      branchName && inStaffBranch(req, branchName) ? paymentAccountOptions(branchName) : [],
      student.phone || studentPhone(student.googleId),
      branchName ? Branch.findById(branchName.toLowerCase()).select('name address phone contactPerson -_id').lean() : null,
    ]);
    res.json({
      requests: (student.paymentRequests ?? []).map(ownerPaymentRequestView).reverse(),
      receipts: (student.payments ?? []).filter(({ voidedAt }) => !voidedAt)
        .map(({ _id, amountPaise, date, method, accountName, branch, upiReference, membership, settlesMembership }) =>
        ({ _id, amountPaise, date, method, accountName, branch, upiReference, membership, settlesMembership })).reverse(),
      accounts,
      studentUrl: origin + '/student/login#payments',
      defaultUpiId: settings?.upiId ?? merchantUpiId(),
      phone,
      branchDetails: branchDetails ?? (branchName ? { name: branchName, address: '', phone: '', contactPerson: '' } : null),
      studentDetails: {
        _id: student._id,
        email: student.email ?? '',
        phone: phone ?? '',
        address: student.address ?? '',
        createdAt: student.createdAt ?? null,
      },
    });
  });

  router.post('/owner/students/:id/payment-requests', requireAccess('collectFees'), async (req, res) => {
    if (!await requireStaffStudentBranch(req, res, req.params.id)) return;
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
      'assignment.state': { $nin: ['reserved', 'vacated'] },
      paymentRequests: replaceId
        ? { $elemMatch: { _id: replaceId, status: 'pending' } }
        : { $not: { $elemMatch: { status: { $in: ['pending', 'review'] } } } },
    };
    const student = await Student.findOne(eligible).select('assignment payments').lean();
    if (!student?.assignment) {
      const existing = await Student.findById(req.params.id).select('assignment').lean();
      if (!existing) return res.sendStatus(404);
      if (!existing.assignment || ['reserved', 'vacated'].includes(existing.assignment.state)) {
        return res.status(409).json({ error: 'Assign a seat before generating a payment QR.' });
      }
      return res.status(409).json({ error: unavailable });
    }
    const balanceError = paymentBalanceError(student, amountPaise);
    if (balanceError) return res.status(409).json({ error: balanceError });
    const { branch, seat, shift, validFrom, validUntil, state, feePaise } = student.assignment;
    if (!inStaffBranch(req, branch)) return res.sendStatus(403);
    const account = await resolvePaymentAccount(req.body?.accountId, 'UPI', branch);
    if (!account || !['UPI', 'Bank transfer'].includes(account.method)) {
      return res.status(400).json({ error: 'Choose a UPI or bank account for the payment.' });
    }
    const { floor } = await resolveSeatFloor(student.assignment);
    const booking = { branch, floor, seat, shift, validFrom, validUntil, feePaise };
    const { accountId, accountName } = account;
    const paymentRequest = { _id, amountPaise, status: 'pending', upiUrl: 'upi://pay?' + params, createdAt: new Date(), booking,
      accountId, accountName };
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
    res.status(replaceId ? 200 : 201).json({ paymentRequest: ownerPaymentRequestView(paymentRequest) });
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

  router.post('/owner/students/:id/payment-requests/:requestId/status', requireAccess('collectFees'), async (req, res) => {
    if (!await requireStaffStudentBranch(req, res, req.params.id)) return;
    const { id, requestId } = req.params;
    if (![id, requestId].every((value) => mongoose.isObjectIdOrHexString(value))) return res.sendStatus(404);
    const { status, date } = req.body ?? {};
    if (!['paid', 'declined', 'cancelled'].includes(status) || status === 'paid' && (!validDate(date) || date > today())) {
      return res.status(400).json({ error: 'Choose a valid payment status and receipt date.' });
    }
    const expected = status === 'cancelled' ? 'pending' : 'review';
    const match = { _id: new mongoose.Types.ObjectId(requestId), status: expected };
    const filter = { _id: id, paymentRequests: { $elemMatch: match } };
    const student = await Student.findOne(filter).select('assignment payments updatedAt').select({ paymentRequests: { $elemMatch: match } }).lean();
    if (!student?.paymentRequests?.length) return res.status(409).json({ error: 'The payment request status has already changed.' });
    const [paymentRequest] = student.paymentRequests;
    const update = { $set: { 'paymentRequests.$.status': status } };
    let receipt;
    let receivedAccount;
    if (status === 'paid') {
      const previousAccount = paymentRequest.accountId ?? 'default:UPI';
      const chosenAccount = req.body?.accountId ?? previousAccount;
      const branch = paymentRequest.booking?.branch ?? student.assignment?.branch;
      if (!inStaffBranch(req, branch)) return res.sendStatus(403);
      const legacyDefault = chosenAccount === previousAccount && ['default:UPI', 'default:Bank transfer'].includes(chosenAccount);
      const account = await resolvePaymentAccount(legacyDefault ? undefined : chosenAccount,
        legacyDefault ? chosenAccount.slice('default:'.length) : 'UPI', branch, chosenAccount === previousAccount);
      if (!account || !['UPI', 'Bank transfer'].includes(account.method)) {
        return res.status(400).json({ error: 'Choose the UPI or bank account that received the payment.' });
      }
      await Student.init();
      const { amountPaise, upiReference } = paymentRequest;
      const term = membershipTerm(paymentRequest.booking ?? student.assignment);
      if (!term) return res.status(409).json({ error: 'The membership dates for this payment request could not be verified.' });
      const current = membershipTerm(student.assignment);
      const sameTerm = current?.validFrom === term.validFrom && current.validUntil === term.validUntil;
      const feePaise = sameTerm ? student.assignment.feePaise : paymentRequest.booking?.feePaise;
      const balanceError = paymentBalanceError({ assignment: { ...term, feePaise, state: 'booked' }, payments: student.payments },
        amountPaise);
      if (balanceError) return res.status(409).json({ error: balanceError });
      filter['payments.upiReference'] = { $ne: upiReference };
      filter.updatedAt = student.updatedAt ?? null;
      filter[`payments.${student.payments?.length ?? 0}`] = { $exists: false };
      const { accountId, accountName } = account;
      receivedAccount = { accountId, accountName };
      update.$set['paymentRequests.$.accountId'] = receivedAccount.accountId;
      if (accountName) update.$set['paymentRequests.$.accountName'] = accountName;
      else update.$unset = { 'paymentRequests.$.accountName': 1 };
      receipt = { _id: paymentRequest._id, amountPaise, upiReference, method: 'UPI', date,
        accountId, accountName,
        branch: paymentRequest.booking?.branch ?? student.assignment?.branch,
        membership: term, settlesMembership: true };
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
    res.json({ paymentRequest: ownerPaymentRequestView({ ...paymentRequest, ...receivedAccount, status }), receipt,
      student: await ownerStudentWithSeatFloor(saved) });
  });

  router.post('/owner/check-in-code', requireAccess('attendance', 'mark'), async (req, res) => {
    const branch = shortText(req.body?.branch);
    if (req.isStaff && !inStaffBranch(req, branch)) {
      return res.status(403).json({ error: 'You can only generate check-in codes for your assigned branch admin.' });
    }
    const { shift } = req.body ?? {};
    if (!branch || !validShiftName(shift)) return res.status(400).json({ error: 'Choose a branch admin and shift.' });
    const code = randomBytes(24).toString('base64url');
    const expiresAt = Date.now() + checkInLifetime;
    await CheckIn.create({ _id: codeKey(code), branch, shift, expiresAt: new Date(expiresAt) });
    res.json({ url: origin + '/student/login?checkIn=' + code, expiresAt });
  });

  router.post('/owner/seats/attendance-qr', requireAccess('seatQr'), async (req, res) => {
    const branch = shortText(req.body?.branch);
    if (req.isStaff && !inStaffBranch(req, branch)) {
      return res.status(403).json({ error: 'You can only view seat QR codes for your assigned branch admin.' });
    }
    const floor = shortText(req.body?.floor);
    const seat = shortText(req.body?.seat);
    if (!branch || !seat || (req.body?.floor !== undefined && !floor)) {
      return res.status(400).json({ error: 'Select a branch admin, floor and seat.' });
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
    const lanOrigin = registrationLanOrigins(origin)[0];
    res.json({ url: (lanOrigin || origin) + '/student/login?seatCheckIn=' + record.attendanceToken,
      branch: record.branch, floor: record.floor, seat: record.seat });
  });
}

export function sendPhoto(res, photo) {
  const comma = photo.indexOf(',');
  res.set('X-Content-Type-Options', 'nosniff');
  res.type(photo.slice(5, photo.indexOf(';'))).send(Buffer.from(photo.slice(comma + 1), 'base64'));
}
