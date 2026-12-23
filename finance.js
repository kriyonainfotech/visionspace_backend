import mongoose from 'mongoose';

const categories = ['Rent', 'Electricity', 'Salary', 'Internet', 'Maintenance', 'Supplies', 'Other'];
const paymentModes = ['Cash', 'UPI', 'Bank transfer', 'Card', 'Other'];
const defaultAccounts = paymentModes.map((method) => ({ id: 'default:' + method, name: method, method }));
const FinanceAccount = mongoose.model('FinanceAccount', new mongoose.Schema({
  _id: String,
  name: { type: String, required: true },
  nameKey: { type: String, unique: true, sparse: true },
  method: { type: String, enum: paymentModes, required: true },
  openingPaise: { type: Number, required: true },
  archivedAt: Date,
}, { timestamps: true }));
const FinanceCategory = mongoose.model('FinanceCategory', new mongoose.Schema({
  _id: String,
  name: { type: String, required: true },
}));

const expenseSchema = new mongoose.Schema({
  _id: String,
  date: { type: String, required: true, index: true },
  branch: { type: String, default: '' },
  category: { type: String, required: true },
  description: String,
  method: { type: String, required: true },
  accountId: String,
  accountName: String,
  amountPaise: { type: Number, required: true },
  voidedAt: Date,
}, { timestamps: true });
const Expense = mongoose.model('FinanceExpense', expenseSchema);
const labelKey = (label) => label.toLowerCase();
const cleanLabel = (value) => typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';
const accountOption = ({ _id, name, method }) => ({ id: _id, name, method });

async function accountCatalog() {
  const saved = await FinanceAccount.find().sort({ name: 1 }).lean();
  const accounts = new Map(defaultAccounts.map((account) => [account.id,
    { ...account, openingPaise: 0, builtIn: true }]));
  for (const record of saved) {
    accounts.set(record._id, {
      ...accounts.get(record._id), ...accountOption(record), openingPaise: record.openingPaise,
      archived: Boolean(record.archivedAt), version: record.updatedAt,
    });
  }
  return [...accounts.values()];
}

export async function paymentAccountOptions() {
  return (await accountCatalog()).filter(({ archived }) => !archived).map(({ id, name, method }) => ({ id, name, method }));
}

export async function resolvePaymentAccount(id, legacyMethod, allowArchived = false) {
  if (id === undefined) id = 'default:' + legacyMethod;
  if (typeof id !== 'string' || !id || id.length > 220) return null;
  const builtin = defaultAccounts.find((account) => account.id === id);
  const saved = await FinanceAccount.findById(id).select('name method archivedAt').lean();
  if ((!saved && !builtin) || (saved?.archivedAt && !allowArchived)) return null;
  if (builtin) {
    return { method: builtin.method, ...(saved?.name && saved.name !== builtin.name && { accountName: saved.name }) };
  }
  return { method: saved.method, accountId: saved._id, accountName: saved.name };
}

function accountMovements(path = '') {
  return { $group: {
    _id: {
      accountId: { $ifNull: ['$' + path + 'accountId', null] },
      method: { $ifNull: ['$' + path + 'method', ''] },
    },
    amount: { $sum: '$' + path + 'amountPaise' },
  } };
}

function totalsByAccount(groups) {
  const totals = new Map();
  for (const { _id: { accountId, method }, amount } of groups) {
    const key = accountId || 'default:' + method;
    totals.set(key, (totals.get(key) ?? 0) + amount);
  }
  return totals;
}

function accountDetails(body, builtInMethod) {
  const name = cleanLabel(body?.name);
  const method = builtInMethod ?? body?.method;
  const openingBalance = body?.openingBalance;
  if (!name || name.length > 70 || !paymentModes.includes(method) ||
      typeof openingBalance !== 'string' || !/^-?\d{1,7}(?:\.\d{1,2})?$/.test(openingBalance)) return null;
  return { name, nameKey: labelKey(name), method, openingPaise: Math.round(Number(openingBalance) * 100) };
}

async function accountNameAvailable(nameKey, id) {
  const accounts = await accountCatalog();
  if (accounts.some((account) => !account.archived && account.id !== id && labelKey(account.name) === nameKey)) {
    return false;
  }
  // Older archived accounts can still carry a key from when their name was reserved.
  await FinanceAccount.updateMany({ nameKey, archivedAt: { $type: 'date' } }, { $unset: { nameKey: 1 } }, { timestamps: false });
  return true;
}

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
    accountName: payment.accountName,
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
    accountId: expense.accountId,
    accountName: expense.accountName,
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
  router.get('/owner/finance/accounts', ownerOnly, async (_req, res) => {
    const [catalog, collections, expenses] = await Promise.all([
      accountCatalog(),
      Student.aggregate([
        { $match: { payments: { $elemMatch: { voidedAt: null, amountPaise: { $gt: 0 } } } } },
        { $unwind: '$payments' },
        { $match: { 'payments.voidedAt': null, 'payments.amountPaise': { $gt: 0 } } },
        accountMovements('payments.'),
      ]),
      Expense.aggregate([{ $match: { voidedAt: null } }, accountMovements()]),
    ]);
    const received = totalsByAccount(collections);
    const spent = totalsByAccount(expenses);
    const accounts = catalog.map((account) => {
      const receivedPaise = received.get(account.id) ?? 0;
      const spentPaise = spent.get(account.id) ?? 0;
      return { ...account, receivedPaise, spentPaise, balancePaise: account.openingPaise + receivedPaise - spentPaise };
    });
    res.json({ accounts, paymentModes });
  });

  router.post('/owner/finance/accounts', ownerOnly, async (req, res) => {
    const details = accountDetails(req.body);
    if (!details) {
      return res.status(400).json({ error: 'Enter an account name, a payment method and an opening balance.' });
    }
    const nameConflict = 'An active account with that name already exists.';
    try {
      await FinanceAccount.init();
      if (!await accountNameAvailable(details.nameKey)) return res.status(409).json({ error: nameConflict });
      await FinanceAccount.create({ _id: new mongoose.Types.ObjectId().toString(), ...details });
      res.status(201).json({ saved: true });
    } catch (error) {
      if (error.code !== 11000) throw error;
      res.status(409).json({ error: nameConflict });
    }
  });

  router.post('/owner/finance/accounts/update', ownerOnly, async (req, res) => {
    const { id, action, version } = req.body ?? {};
    if (typeof id !== 'string' || !id || id.length > 220 || !['edit', 'archive', 'restore'].includes(action)) {
      return res.status(400).json({ error: 'Choose a valid account and action.' });
    }
    const builtin = defaultAccounts.find((account) => account.id === id);
    const saved = await FinanceAccount.findById(id).lean();
    if (!saved && !builtin) return res.status(404).json({ error: 'Account not found.' });
    const conflict = 'The account changed. Reload the accounts and try again.';
    if ((saved?.updatedAt?.toISOString() ?? null) !== (version ?? null)) {
      return res.status(409).json({ error: conflict });
    }
    let changes;
    if (action === 'edit') {
      if (saved?.archivedAt) return res.status(409).json({ error: 'Restore this account before editing it.' });
      changes = accountDetails(req.body, builtin?.method);
      if (!changes) return res.status(400).json({ error: 'Enter an account name, payment method and opening balance.' });
    } else if (action === 'archive') {
      changes = { archivedAt: new Date() };
    } else {
      changes = { archivedAt: null, nameKey: labelKey(saved?.name ?? builtin.name) };
    }
    const defaults = !saved && builtin
      ? { name: builtin.name, method: builtin.method, openingPaise: 0 }
      : {};
    const filter = { _id: id, updatedAt: saved?.updatedAt ?? { $exists: false } };
    const nameConflict = action === 'restore'
      ? 'An active account already uses this name. Rename or delete that account before restoring this one.'
      : 'An active account with that name already exists.';
    try {
      await FinanceAccount.init();
      if (changes.nameKey && !await accountNameAvailable(changes.nameKey, id)) {
        return res.status(409).json({ error: nameConflict });
      }
      const update = { $set: { ...defaults, ...changes }, ...(action === 'archive' && { $unset: { nameKey: 1 } }) };
      const result = await FinanceAccount.updateOne(filter, update, { upsert: !saved });
      if (!result.matchedCount && !result.upsertedCount) return res.status(409).json({ error: conflict });
      res.json({ saved: true });
    } catch (error) {
      if (error.code !== 11000) throw error;
      res.status(409).json({ error: action === 'archive' ? conflict : nameConflict });
    }
  });

  router.post('/owner/finance/categories', ownerOnly, async (req, res) => {
    const name = cleanLabel(req.body?.name);
    if (!name || name.length > 60) return res.status(400).json({ error: 'Enter a category name up to 60 characters.' });
    const key = labelKey(name);
    const saved = await FinanceCategory.findOneAndUpdate({ _id: key }, { $setOnInsert: { name } },
      { upsert: true, returnDocument: 'after' }).lean();
    res.json({ category: categories.find((category) => labelKey(category) === key) ?? saved.name });
  });

  router.get('/owner/finance', ownerOnly, async (req, res) => {
    const { period = 'monthly', anchor = today() } = req.query;
    if (!['daily', 'weekly', 'monthly'].includes(period) || !validDate(anchor) || anchor > today()) {
      return res.status(400).json({ error: 'Choose a report date up to today and a valid period.' });
    }
    const { start, end } = financePeriod(period, anchor);
    const dateRange = { $gte: start, $lte: end };
    const [payments, expenses, seatBranches, expenseBranches, historicalCategories, savedCategories, accounts] = await Promise.all([
      financePayments(Student, dateRange),
      Expense.find({ date: dateRange, voidedAt: null }).lean(),
      branchNames(),
      Expense.distinct('branch', { voidedAt: null }),
      Expense.distinct('category', { voidedAt: null }),
      FinanceCategory.find().select('name').lean(),
      paymentAccountOptions(),
    ]);

    const entries = [...payments, ...expenses.map(expenseEntry)].sort((a, b) =>
      b.date.localeCompare(a.date) || a.type.localeCompare(b.type) || a._id.localeCompare(b._id));
    const branches = [...new Map([...seatBranches, ...expenseBranches, ...entries.map(({ branch }) => branch)]
      .filter(Boolean).map((branch) => [branch.toLowerCase(), branch])).values()].sort((a, b) => a.localeCompare(b));
    const categoryOptions = new Map();
    for (const name of [...categories, ...savedCategories.map(({ name }) => name), ...historicalCategories]) {
      const key = labelKey(name);
      if (!categoryOptions.has(key)) categoryOptions.set(key, name);
    }
    res.json({ period, start, end, branches, activeBranches: seatBranches, entries, paymentModes, accounts,
      categories: [...categoryOptions.values()].sort((a, b) => a.localeCompare(b)), today: today() });
  });

  router.post('/owner/finance/expense', ownerOnly, async (req, res) => {
    const { id, date, category, method, accountId, amount, version } = req.body ?? {};
    const label = typeof category === 'string' ? category.trim() : '';
    const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';
    const requestedBranch = typeof req.body?.branch === 'string' ? req.body.branch.trim() : null;
    const amountPaise = paymentAmount(amount);
    if (typeof id !== 'string' || !recordId.test(id) || !validDate(date) || date > today() ||
        !label || label.length > 60 || description.length > 250 ||
        !amountPaise || requestedBranch === null || requestedBranch.length > 80) {
      return res.status(400).json({ error: 'Enter a valid expense date, category, branch, payment method and amount.' });
    }
    const existing = await Expense.findById(id).lean();
    const selectedId = accountId ?? 'default:' + method;
    const existingId = existing && (existing.accountId ?? 'default:' + existing.method);
    const account = await resolvePaymentAccount(accountId, method, version !== undefined && selectedId === existingId);
    if (!account) return res.status(400).json({ error: 'Choose a valid payment account.' });
    let branch = '';
    if (requestedBranch) {
      branch = await findBranch(requestedBranch) ?? (existing?.branch === requestedBranch ? existing.branch : '');
      if (!branch) return res.status(400).json({ error: 'Choose a configured branch or a shared expense.' });
    }
    const values = { date, branch, category: label, description, ...account, amountPaise };
    if (version !== undefined) {
      if (typeof version !== 'string' || !Number.isFinite(Date.parse(version))) {
        return res.status(400).json({ error: 'Reload the expense before editing it.' });
      }
      const updated = await Expense.findOneAndUpdate({ _id: id, voidedAt: null, updatedAt: new Date(version) },
        { $set: values, $unset: {
          ...(!account.accountId && { accountId: 1 }),
          ...(!account.accountName && { accountName: 1 }),
        } },
        { returnDocument: 'after' }).lean();
      if (!updated) return res.status(409).json({ error: 'The expense changed. Reload the report before editing it.' });
      return res.json({ expense: expenseEntry(updated) });
    }
    try {
      const created = await Expense.create({ _id: id, ...values });
      return res.status(201).json({ expense: expenseEntry(created) });
    } catch (error) {
      if (error.code !== 11000) throw error;
      const saved = await Expense.findById(id).lean();
      if (saved && !saved.voidedAt && saved.accountId === account.accountId &&
          Object.entries(values).every(([key, value]) => saved[key] === value)) {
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
