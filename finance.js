import mongoose from 'mongoose';

const categories = ['Rent', 'Electricity', 'Salary', 'Internet', 'Maintenance', 'Supplies', 'Other'];
const paymentModes = ['Cash', 'UPI', 'Bank transfer', 'Card', 'Other'];
const expenseSchema = new mongoose.Schema({
  _id: String,
  date: { type: String, required: true, index: true },
  branch: { type: String, default: '' },
  category: { type: String, required: true },
  description: String,
  method: { type: String, required: true },
  amountPaise: { type: Number, required: true },
  voidedAt: Date,
}, { timestamps: true });
const Expense = mongoose.model('FinanceExpense', expenseSchema);

const iso = (date) => date.toISOString().slice(0, 10);
const addDays = (day, number) => new Date(Date.parse(day) + 86400000 * number);
const monthStart = (date) => new Date(date).toISOString().slice(0, 7) + '-01';

export function financePeriod(period, anchor) {
  if (period === 'daily') return { start: anchor, end: anchor };
  if (period === 'weekly') {
    const monday = iso(addDays(anchor, -((new Date(anchor).getUTCDay() + 6) % 7)));
    return { start: monday, end: iso(addDays(monday, 6)) };
  }
  const start = monthStart(anchor);
  const next = new Date(start);
  next.setUTCMonth(next.getUTCMonth() + 1);
  return { start, end: iso(addDays(iso(next), -1)) };
}

function paymentEntry(student) {
  const payment = student.payment;
  const paymentRequest = student.paymentRequests?.find(({ _id }) => String(_id) === String(payment._id));
  const booking = paymentRequest?.booking;
  const sameTerm = payment.membership?.validFrom &&
    payment.membership.validFrom === student.assignment?.validFrom &&
    payment.membership.validUntil === student.assignment?.validUntil;
  const branch = payment.branch || booking?.branch || (sameTerm ? student.assignment.branch : '');
  return {
    _id: String(payment._id),
    type: 'income',
    branch,
    branchInferred: !!branch && !payment.branch && !booking?.branch,
    date: payment.date,
    title: student.name || 'Student payment',
    category: 'Membership fee',
    method: payment.method || 'Unspecified',
    amountPaise: payment.amountPaise,
    studentId: String(student._id),
    canVoid: Boolean(payment._id && !payment.upiReference && !paymentRequest),
  };
}

function expenseEntry(expense) {
  return {
    _id: expense._id,
    type: 'expense',
    branch: expense.branch,
    date: expense.date,
    title: expense.description || expense.category,
    description: expense.description,
    category: expense.category,
    method: expense.method,
    amountPaise: expense.amountPaise,
    updatedAt: expense.updatedAt,
  };
}

const recordId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export async function financePayments(Student, dateRange) {
  const payments = await Student.aggregate([
    { $match: { payments: { $elemMatch: { date: dateRange, amountPaise: { $gt: 0 }, voidedAt: null } } } },
    { $project: { name: 1, assignment: 1, paymentRequests: { _id: 1, booking: 1 }, payments: 1 } },
    { $unwind: '$payments' },
    { $match: { 'payments.date': dateRange, 'payments.amountPaise': { $gt: 0 }, 'payments.voidedAt': null } },
    { $project: { name: 1, assignment: 1, paymentRequests: 1, payment: '$payments' } },
  ]);
  return payments.map(paymentEntry);
}

export function registerFinance(router, ownerOnly, { branchNames, findBranch, Student, today, validDate, paymentAmount }) {
  router.get('/owner/finance', ownerOnly, async (req, res) => {
    const { period = 'monthly', anchor = today() } = req.query;
    if (!['daily', 'weekly', 'monthly'].includes(period) || !validDate(anchor) || anchor > today()) {
      return res.status(400).json({ error: 'Choose a report date up to today and a valid period.' });
    }
    const { start, end } = financePeriod(period, anchor);
    const dateRange = { $gte: start, $lte: end };
    const [payments, expenses, seatBranches, expenseBranches, customCategories] = await Promise.all([
      financePayments(Student, dateRange),
      Expense.find({ date: dateRange, voidedAt: null }).lean(),
      branchNames(),
      Expense.distinct('branch', { voidedAt: null }),
      Expense.distinct('category', { voidedAt: null }),
    ]);

    const entries = [...payments, ...expenses.map(expenseEntry)].sort((a, b) =>
      b.date.localeCompare(a.date) || a.type.localeCompare(b.type) || a._id.localeCompare(b._id));
    const branches = [...new Map([...seatBranches, ...expenseBranches, ...entries.map(({ branch }) => branch)]
      .filter(Boolean).map((branch) => [branch.toLowerCase(), branch])).values()].sort((a, b) => a.localeCompare(b));
    res.json({ period, start, end, branches, activeBranches: seatBranches, entries, paymentModes,
      categories: [...new Set([...categories, ...customCategories])], today: today() });
  });

  router.post('/owner/finance/expense', ownerOnly, async (req, res) => {
    const { id, date, category, method, amount, version } = req.body ?? {};
    const label = typeof category === 'string' ? category.trim() : '';
    const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';
    const requestedBranch = typeof req.body?.branch === 'string' ? req.body.branch.trim() : null;
    const amountPaise = paymentAmount(amount);
    if (typeof id !== 'string' || !recordId.test(id) || !validDate(date) || date > today() ||
        !label || label.length > 60 || description.length > 250 || !paymentModes.includes(method) ||
        !amountPaise || requestedBranch === null || requestedBranch.length > 80) {
      return res.status(400).json({ error: 'Enter a valid expense date, category, branch, payment method and amount.' });
    }
    const existing = await Expense.findById(id).lean();
    let branch = '';
    if (requestedBranch) {
      branch = await findBranch(requestedBranch) ?? (existing?.branch === requestedBranch ? existing.branch : '');
      if (!branch) return res.status(400).json({ error: 'Choose a configured branch or a shared expense.' });
    }
    const values = { date, branch, category: label, description, method, amountPaise };
    if (version !== undefined) {
      if (typeof version !== 'string' || !Number.isFinite(Date.parse(version))) {
        return res.status(400).json({ error: 'Reload the expense before editing it.' });
      }
      const updated = await Expense.findOneAndUpdate({ _id: id, voidedAt: null, updatedAt: new Date(version) },
        { $set: values }, { returnDocument: 'after' }).lean();
      if (!updated) return res.status(409).json({ error: 'The expense changed. Reload the report before editing it.' });
      return res.json({ expense: expenseEntry(updated) });
    }
    try {
      const created = await Expense.create({ _id: id, ...values });
      return res.status(201).json({ expense: expenseEntry(created) });
    } catch (error) {
      if (error.code !== 11000) throw error;
      const saved = await Expense.findById(id).lean();
      if (saved && !saved.voidedAt && Object.entries(values).every(([key, value]) => saved[key] === value)) {
        return res.json({ expense: expenseEntry(saved) });
      }
      return res.status(409).json({ error: 'This expense was already submitted. Reload the report before trying again.' });
    }
  });

  router.post('/owner/finance/expense/:id/void', ownerOnly, async (req, res) => {
    const { version } = req.body ?? {};
    if (!recordId.test(req.params.id) || typeof version !== 'string' || !Number.isFinite(Date.parse(version))) {
      return res.status(400).json({ error: 'Reload the expense before removing it.' });
    }
    const saved = await Expense.findOneAndUpdate({ _id: req.params.id, voidedAt: null, updatedAt: new Date(version) },
      { $set: { voidedAt: new Date() } }, { returnDocument: 'after' }).lean();
    if (!saved) return res.status(409).json({ error: 'The expense changed. Reload the report before removing it.' });
    res.json({ removed: saved._id });
  });
}
