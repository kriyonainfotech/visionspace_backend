import express from 'express';
import mongoose from 'mongoose';
import { indianMobileMessage, indianPhoneMessage, normalizeIndianMobile, normalizeIndianPhone } from './shared/indian-phone.mjs';

const settingsId = 'public-library';
const photoSlots = ['hero', 'hero-card', 'second', 'third'];
const periods = new Map();
const throttlePeriod = 60 * 60_000;
const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const defaultHeroTagline = 'Vision Space Reading Hall';
const defaultHeroTitle = 'A calm space built for deep focus.';
const defaultHeroSubtitle = 'Dedicated reading desks, flexible daily shifts, and a clean digital portal for your assigned seat, membership, and payment receipts.';
const defaultHeroLogoCaption = '';
const defaultMemberCardEyebrow = 'For members';
const defaultMemberCardTitle = 'Student portal';
const defaultMemberCardDescription = 'Check your assigned seat, membership dates, and download fee receipts anytime.';
const defaultMemberCardCta = 'Open student login';
const defaultAboutHeading = 'Designed for consistent daily study.';
const defaultAbout = 'Vision Space is a reading hall for independent study, exam preparation and building a consistent study routine. Enquire about seating, shifts and membership at your preferred branch admin.';
const defaultEnquiryHeading = 'Reserve or ask about a seat.';
const defaultEnquirySubtitle = 'Share your preferred shift or write your own timing. Our library team will reach out with availability.';
const defaultFooterTagline = 'Self-study reading hall with assigned seating and flexible daily shifts.';
const defaultFacilityItems = [
  { title: 'Quiet reading space', description: 'A calm shared hall built for independent study and exam preparation.' },
  { title: 'Shift-based seating', description: 'Choose a morning, afternoon, evening, night, or full-day routine.' },
  { title: 'Assigned study desks', description: 'Dedicated seating so you can settle in and stay consistent every day.' },
  { title: 'Student portal', description: 'View your assigned seat, membership dates, and payment receipts online.' },
];
const defaultSteps = [
  { title: 'Enquire or visit', description: 'Send your preferred branch admin and shift online, or drop by the reading hall.' },
  { title: 'Pick your seat & shift', description: 'Choose an available desk and a study schedule that fits your daily routine.' },
  { title: 'Manage your membership', description: 'View your assigned seat, membership validity, and fee receipts anytime online.' },
];

const Site = mongoose.model('PublicLibrarySettings', new mongoose.Schema({
  _id: String,
  heroTagline: String,
  heroTitle: String,
  heroSubtitle: String,
  heroLogoCaption: String,
  memberCardEyebrow: String,
  memberCardTitle: String,
  memberCardDescription: String,
  memberCardCta: String,
  aboutHeading: String,
  about: String,
  facilities: [String],
  facilityItems: [{ _id: false, title: String, description: String }],
  steps: [{ _id: false, title: String, description: String }],
  enquiryHeading: String,
  enquirySubtitle: String,
  address: String,
  callPhone: String,
  whatsappPhone: String,
  mapEmbed: String,
  footerTagline: String,
  publishFees: Boolean,
  publicShifts: [{ _id: false, name: String, hours: String, fee: String }],
}));
const GalleryPhoto = mongoose.model('PublicLibraryPhoto', new mongoose.Schema({
  _id: String,
  alt: String,
  data: { type: String, select: false },
}, { timestamps: true }));
const Enquiry = mongoose.model('LibraryEnquiry', new mongoose.Schema({
  requestId: { type: String, unique: true, required: true, select: false },
  name: String,
  phone: String,
  email: String,
  branch: String,
  shift: String,
  message: String,
  status: { type: String, enum: ['new', 'contacted'], default: 'new' },
}, { timestamps: true }));

const clean = (value) => typeof value === 'string' ? value.trim() : '';
const validEmail = (value) => value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);

async function getSite() {
  const [site, gallery] = await Promise.all([
    Site.findById(settingsId).lean(),
    GalleryPhoto.find().select('alt updatedAt').lean(),
  ]);
  const bySlot = new Map(gallery.map((photo) => [photo._id, photo]));
  const legacyFacilities = (site?.facilities ?? []).filter(Boolean).map((title) => ({ title, description: '' }));
  const facilityItems = site?.facilityItems !== undefined
    ? site.facilityItems.map(({ title = '', description = '' }) => ({ title, description }))
    : (legacyFacilities.length ? legacyFacilities : defaultFacilityItems);
  const steps = site?.steps !== undefined
    ? site.steps.map(({ title = '', description = '' }) => ({ title, description }))
    : defaultSteps;
  return {
    heroTagline: site?.heroTagline ?? defaultHeroTagline,
    heroTitle: site?.heroTitle ?? defaultHeroTitle,
    heroSubtitle: site?.heroSubtitle ?? defaultHeroSubtitle,
    heroLogoCaption: site?.heroLogoCaption ?? defaultHeroLogoCaption,
    memberCardEyebrow: site?.memberCardEyebrow ?? defaultMemberCardEyebrow,
    memberCardTitle: site?.memberCardTitle ?? defaultMemberCardTitle,
    memberCardDescription: site?.memberCardDescription ?? defaultMemberCardDescription,
    memberCardCta: site?.memberCardCta ?? defaultMemberCardCta,
    aboutHeading: site?.aboutHeading ?? defaultAboutHeading,
    about: site?.about ?? defaultAbout,
    facilities: facilityItems.map(({ title }) => title),
    facilityItems,
    steps,
    enquiryHeading: site?.enquiryHeading ?? defaultEnquiryHeading,
    enquirySubtitle: site?.enquirySubtitle ?? defaultEnquirySubtitle,
    address: site?.address ?? '',
    callPhone: site?.callPhone ?? '',
    whatsappPhone: site?.whatsappPhone ?? '',
    mapEmbed: site?.mapEmbed ?? '',
    footerTagline: site?.footerTagline ?? defaultFooterTagline,
    publishFees: site?.publishFees ?? false,
    publicShifts: (site?.publicShifts ?? []).map(({ name = '', hours = '', fee = '' }) => ({ name, hours, fee })),
    photos: photoSlots.filter((slot) => bySlot.has(slot)).map((slot) => {
      const { alt, updatedAt } = bySlot.get(slot);
      return { slot, alt, src: '/api/public/library/photos/' + slot + '?v=' + updatedAt.getTime() };
    }),
  };
}

function mapEmbedUrl(value) {
  if (!value) return '';
  try {
    const url = new URL(value);
    if (url.origin === 'https://www.google.com' && url.pathname === '/maps/embed' &&
        !url.username && !url.password && url.searchParams.has('pb')) return url.href;
  } catch {}
  return null;
}

function limited(key, limit) {
  const now = Date.now();
  const current = periods.get(key);
  if (current?.expires > now) {
    current.count += 1;
    return current.count > limit;
  }
  if (periods.size >= 1000) {
    for (const [expiredKey, period] of periods) {
      if (period.expires <= now) periods.delete(expiredKey);
    }
    if (periods.size >= 1000) return true;
  }
  periods.set(key, { expires: now + throttlePeriod, count: 1 });
  return false;
}

export function registerPublicLibrary(app, { branchNames, branchDirectory, BranchShiftDefault, shifts, origin, localOrigin }) {
  const router = express.Router();
  router.use((_req, res, next) => {
    if (mongoose.connection.readyState !== 1) {
      return res.status(503).json({ error: 'The library website is temporarily unable to load or save this request.' });
    }
    next();
  });
  router.get('/library', async (_req, res) => {
    const [site, directory] = await Promise.all([
      getSite(),
      branchDirectory ? branchDirectory() : branchNames().then((names) => names.map((name) => ({ name }))),
    ]);
    const branches = directory.map(({ name }) => name);
    const branchDetails = directory.map(({ name, address = '', phone = '', mapsUrl = '' }) => ({
      name, address, phone, mapsUrl,
    }));
    const settings = await BranchShiftDefault.find({ branch: { $in: branches }, shift: { $in: shifts } })
      .select(site.publishFees ? 'branch shift start end feePaise -_id' : 'branch shift -_id').lean();
    res.set('Cache-Control', 'no-store').json({
      ...site, branches, branchDetails, shifts, configuredShifts: settings.map(({ branch, shift }) => ({ branch, shift })),
      rates: site.publishFees ? settings : [],
    });
  });

  router.get('/library/photos/:slot', async (req, res) => {
    if (!photoSlots.includes(req.params.slot)) return res.sendStatus(404);
    const photo = await GalleryPhoto.findById(req.params.slot).select('+data').lean();
    if (!photo) return res.sendStatus(404);
    const comma = photo.data.indexOf(',');
    res.set('X-Content-Type-Options', 'nosniff').set('Cache-Control', 'public, max-age=300')
      .type(photo.data.slice(5, photo.data.indexOf(';'))).send(Buffer.from(photo.data.slice(comma + 1), 'base64'));
  });

  router.post('/enquiries', express.json({ limit: '4kb' }), async (req, res) => {
    if (![origin, localOrigin?.origin].filter(Boolean).includes(req.get('Origin'))) {
      return res.status(403).json({ error: 'Open the library website directly to submit an enquiry.' });
    }
    const { requestId } = req.body ?? {};
    const name = clean(req.body?.name);
    const phone = normalizeIndianMobile(req.body?.phone);
    const email = clean(req.body?.email).toLowerCase();
    const branch = clean(req.body?.branch);
    const shift = clean(req.body?.shift);
    const message = clean(req.body?.message);
    if (!phone) return res.status(400).json({ error: indianMobileMessage });
    if (typeof requestId !== 'string' || !requestIdPattern.test(requestId) || !name || name.length > 80 ||
        (email && !validEmail(email)) || branch.length > 80 ||
        shift.length > 80 || !message || message.length > 600) {
      return res.status(400).json({ error: 'Check your name, contact details and message. The message can be up to 600 characters.' });
    }
    if (limited('source:' + req.ip, 100) || limited('mobile:' + phone, 8)) {
      return res.status(429).json({ error: 'Too many enquiries. Please try again later.' });
    }
    if (req.body.website) return res.status(400).json({ error: 'The enquiry could not be submitted.' });
    if (branch && !(await branchNames()).includes(branch)) {
      return res.status(400).json({ error: 'Choose a listed branch admin or Any branch admin.' });
    }
    try {
      await Enquiry.init();
      await Enquiry.create({ requestId, name, phone, email, branch, shift, message });
    } catch (error) {
      if (error.code !== 11000) throw error;
      const same = await Enquiry.exists({ requestId, name, phone, email, branch, shift, message });
      if (!same) return res.status(409).json({ error: 'This enquiry was already submitted. Refresh before sending a new enquiry.' });
    }
    res.status(201).json({ received: true });
  });

  router.use((error, _req, res, _next) => {
    const invalid = error.status === 400 || error.status === 413;
    if (!invalid) console.error('Public library request failed:', error.name);
    res.status(invalid ? error.status : 503).json({ error: invalid ? 'Check your enquiry and try again.' :
      'The library website is temporarily unable to load or save this request.' });
  });
  app.use('/api/public', router);
}

export function registerOwnerLibrary(router, ownerOnly, { validPhoto, requireAccess = () => ownerOnly }) {
  const sameBranch = (left = '', right = '') => left.toLowerCase() === right.toLowerCase();
  router.get('/owner/public-library', requireAccess('websiteSettings', 'settings'), async (_req, res) => res.json(await getSite()));

  router.post('/owner/public-library', requireAccess('websiteSettings'), async (req, res) => {
    const body = req.body ?? {};
    const has = (key) => Object.prototype.hasOwnProperty.call(body, key);
    const updates = {};

    if (has('heroTagline')) {
      const value = clean(body.heroTagline);
      if (value.length > 80) return res.status(400).json({ error: 'Top badge label can be up to 80 characters.' });
      updates.heroTagline = value;
    }
    if (has('heroTitle')) {
      const value = clean(body.heroTitle);
      if (value.length > 140) return res.status(400).json({ error: 'Hero heading can be up to 140 characters.' });
      updates.heroTitle = value;
    }
    if (has('heroSubtitle')) {
      const value = clean(body.heroSubtitle);
      if (value.length > 300) return res.status(400).json({ error: 'Hero subtitle can be up to 300 characters.' });
      updates.heroSubtitle = value;
    }
    if (has('heroLogoCaption')) {
      const value = clean(body.heroLogoCaption);
      if (value.length > 100) return res.status(400).json({ error: 'Logo card badge can be up to 100 characters.' });
      updates.heroLogoCaption = value;
    }
    if (has('memberCardEyebrow')) {
      const value = clean(body.memberCardEyebrow);
      if (value.length > 60) return res.status(400).json({ error: 'Member card label can be up to 60 characters.' });
      updates.memberCardEyebrow = value;
    }
    if (has('memberCardTitle')) {
      const value = clean(body.memberCardTitle);
      if (value.length > 80) return res.status(400).json({ error: 'Member card heading can be up to 80 characters.' });
      updates.memberCardTitle = value;
    }
    if (has('memberCardDescription')) {
      const value = clean(body.memberCardDescription);
      if (value.length > 220) return res.status(400).json({ error: 'Member card description can be up to 220 characters.' });
      updates.memberCardDescription = value;
    }
    if (has('memberCardCta')) {
      const value = clean(body.memberCardCta);
      if (value.length > 60) return res.status(400).json({ error: 'Member card link label can be up to 60 characters.' });
      updates.memberCardCta = value;
    }
    if (has('aboutHeading')) {
      const value = clean(body.aboutHeading);
      if (value.length > 140) return res.status(400).json({ error: 'About heading can be up to 140 characters.' });
      updates.aboutHeading = value;
    }
    if (has('about')) {
      const value = clean(body.about);
      if (value.length > 650) return res.status(400).json({ error: 'About description can be up to 650 characters.' });
      updates.about = value;
    }
    if (has('footerTagline')) {
      const value = clean(body.footerTagline);
      if (value.length > 180) return res.status(400).json({ error: 'Footer tagline can be up to 180 characters.' });
      updates.footerTagline = value;
    }
    if (has('enquiryHeading')) {
      const value = clean(body.enquiryHeading);
      if (value.length > 120) return res.status(400).json({ error: 'Enquiry heading can be up to 120 characters.' });
      updates.enquiryHeading = value;
    }
    if (has('enquirySubtitle')) {
      const value = clean(body.enquirySubtitle);
      if (value.length > 240) return res.status(400).json({ error: 'Enquiry description can be up to 240 characters.' });
      updates.enquirySubtitle = value;
    }
    if (has('facilityItems')) {
      if (!Array.isArray(body.facilityItems) || body.facilityItems.length > 8) {
        return res.status(400).json({ error: 'Add up to eight facilities.' });
      }
      const facilityItems = body.facilityItems
        .map((item) => ({ title: clean(item?.title), description: clean(item?.description) }))
        .filter(({ title }) => title);
      if (facilityItems.some(({ title, description }) => title.length > 80 || description.length > 180)) {
        return res.status(400).json({ error: 'Keep facility titles up to 80 characters and descriptions up to 180 characters.' });
      }
      updates.facilityItems = facilityItems;
      updates.facilities = facilityItems.map(({ title }) => title);
    } else if (has('facilities')) {
      const rawFacilities = clean(body.facilities);
      const facilities = rawFacilities ? rawFacilities.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : [];
      if (facilities.length > 8 || facilities.some((line) => line.length > 80)) {
        return res.status(400).json({ error: 'Add up to eight concise facilities.' });
      }
      updates.facilities = facilities;
    }
    if (has('steps')) {
      if (!Array.isArray(body.steps) || body.steps.length > 6) {
        return res.status(400).json({ error: 'Add up to six onboarding steps.' });
      }
      const steps = body.steps
        .map((item) => ({ title: clean(item?.title), description: clean(item?.description) }))
        .filter(({ title, description }) => title || description);
      if (steps.some(({ title, description }) => title.length > 80 || description.length > 220)) {
        return res.status(400).json({ error: 'Keep step titles and descriptions concise.' });
      }
      updates.steps = steps;
    }
    if (has('publicShifts')) {
      if (!Array.isArray(body.publicShifts) || body.publicShifts.length > 12) {
        return res.status(400).json({ error: 'Add up to 12 website shifts.' });
      }
      const publicShifts = body.publicShifts
        .map((item) => ({ name: clean(item?.name), hours: clean(item?.hours), fee: clean(item?.fee) }))
        .filter(({ name }) => name);
      if (publicShifts.some(({ name, hours, fee }) => name.length > 60 || hours.length > 60 || fee.length > 40)) {
        return res.status(400).json({ error: 'Keep website shift names, timings and fees concise.' });
      }
      updates.publicShifts = publicShifts;
    }
    if (has('publishFees')) {
      if (typeof body.publishFees !== 'boolean') {
        return res.status(400).json({ error: 'Choose a valid shift display mode.' });
      }
      updates.publishFees = body.publishFees;
    }
    if (has('callPhone')) {
      const rawCall = body.callPhone ?? '';
      const callPhone = normalizeIndianPhone(rawCall);
      if (typeof rawCall !== 'string' || (rawCall.trim() && !callPhone)) {
        return res.status(400).json({ error: `Public call number. ${indianPhoneMessage}` });
      }
      updates.callPhone = callPhone;
    }
    if (has('whatsappPhone')) {
      const rawWhatsApp = body.whatsappPhone ?? '';
      const whatsappPhone = normalizeIndianMobile(rawWhatsApp);
      if (typeof rawWhatsApp !== 'string' || (rawWhatsApp.trim() && !whatsappPhone)) {
        return res.status(400).json({ error: `Public WhatsApp number. ${indianMobileMessage}` });
      }
      updates.whatsappPhone = whatsappPhone;
    }
    if (has('address')) {
      const address = clean(body.address);
      if (address.length > 250) return res.status(400).json({ error: 'Address can be up to 250 characters.' });
      updates.address = address;
    }
    if (has('mapEmbed')) {
      const rawMap = clean(body.mapEmbed);
      const mapEmbed = rawMap.length <= 1800 ? mapEmbedUrl(rawMap) : null;
      if (mapEmbed === null) return res.status(400).json({ error: 'Check the Google Maps embed URL.' });
      updates.mapEmbed = mapEmbed;
    }

    if (Object.keys(updates).length) {
      await Site.findByIdAndUpdate(settingsId, { $set: updates }, { upsert: true, setDefaultsOnInsert: true });
    }
    res.json(await getSite());
  });

  router.post('/owner/public-library/photos/:slot', requireAccess('websiteSettings'), async (req, res) => {
    const { slot } = req.params;
    if (!photoSlots.includes(slot)) return res.sendStatus(404);
    if (req.body?.remove === true) {
      await GalleryPhoto.deleteOne({ _id: slot });
    } else {
      const alt = clean(req.body?.alt);
      const data = req.body?.photo;
      if (!alt || alt.length > 140) {
        return res.status(400).json({ error: 'Enter a short photo description (up to 140 characters).' });
      }
      if (!data) {
        const updated = await GalleryPhoto.findByIdAndUpdate(slot, { $set: { alt } });
        if (!updated) return res.status(400).json({ error: 'Upload a valid JPG or PNG photo.' });
      } else if (!validPhoto(data)) {
        return res.status(400).json({ error: 'Enter a short photo description and upload a valid JPG or PNG.' });
      } else {
        await GalleryPhoto.findByIdAndUpdate(slot, { $set: { alt, data } }, { upsert: true });
      }
    }
    res.json(await getSite());
  });

  router.get('/owner/enquiries', requireAccess('enquiries'), async (req, res) => {
    const { before, branch } = req.query;
    if (before !== undefined && (typeof before !== 'string' || !mongoose.isObjectIdOrHexString(before))) {
      return res.status(400).json({ error: 'The enquiry page cursor is invalid.' });
    }
    if (branch !== undefined && (typeof branch !== 'string' || !branch.trim() || branch.length > 80)) {
      return res.status(400).json({ error: 'Choose a valid branch admin.' });
    }
    const branchFilter = req.isStaff ? { branch: req.attendanceBranch } : (branch ? { branch } : {});
    const filter = { ...(before && { _id: { $lt: before } }), ...branchFilter };
    const results = await Enquiry.find(filter).collation({ locale: 'en', strength: 2 }).sort({ _id: -1 }).limit(31).lean();
    const rows = results.slice(0, 30);
    res.json({ rows, next: results.length > 30 ? rows.at(-1)._id : null });
  });

  router.post('/owner/enquiries/:id/status', requireAccess('manageEnquiries'), async (req, res) => {
    const { status } = req.body ?? {};
    if (!mongoose.isObjectIdOrHexString(req.params.id) || !['new', 'contacted'].includes(status)) {
      return res.status(400).json({ error: 'Choose a valid enquiry and status.' });
    }
    if (req.isStaff) {
      const target = await Enquiry.findById(req.params.id).select('branch').lean();
      if (!target) return res.status(404).json({ error: 'Enquiry not found.' });
      if (target.branch && !sameBranch(target.branch, req.attendanceBranch)) {
        return res.status(403).json({ error: 'You can only update enquiries for your assigned branch admin.' });
      }
    }
    const enquiry = await Enquiry.findByIdAndUpdate(req.params.id, { $set: { status } }, { returnDocument: 'after' }).lean();
    if (!enquiry) return res.status(404).json({ error: 'Enquiry not found.' });
    res.json({ enquiry });
  });

  router.post('/owner/enquiries/:id/delete', requireAccess('manageEnquiries'), async (req, res) => {
    if (!mongoose.isObjectIdOrHexString(req.params.id)) {
      return res.status(400).json({ error: 'Choose a valid enquiry.' });
    }
    if (req.isStaff) {
      const target = await Enquiry.findById(req.params.id).select('branch').lean();
      if (!target) return res.status(404).json({ error: 'Enquiry not found.' });
      if (target.branch && !sameBranch(target.branch, req.attendanceBranch)) {
        return res.status(403).json({ error: 'You can only delete enquiries for your assigned branch admin.' });
      }
    }
    const removed = await Enquiry.findByIdAndDelete(req.params.id).select('_id').lean();
    if (!removed) return res.status(404).json({ error: 'Enquiry not found.' });
    res.json({ deleted: true, id: String(removed._id) });
  });
}
