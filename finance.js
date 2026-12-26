import mongoose from 'mongoose';

const categories = ['Rent', 'Electricity', 'Salary', 'Internet', 'Maintenance', 'Supplies', 'Other'];
const paymentModes = ['Cash', 'UPI', 'Bank transfer', 'Card', 'Other'];
const accountPaymentModes = ['Cash', 'UPI'];
const FinanceAccount = mongoose.model('FinanceAccount', new mongoose.Schema({
  _id: String,
  name: { type: String, required: true },
  nameKey: { type: String, unique: true, sparse: true },
  method: { type: String, enum: paymentModes, required: true },
  openingPaise: { type: Number, required: true },
  branch: { type: String, default: '' },
  archivedAt: Date,
}, { timestamps: true }));
const TransferRevision = mongoose.model('FinanceTransferRevision', new mongoose.Schema({
  _id: String, revision: Number,
}));
const Transfer = mongoose.model('FinanceTransfer', new mongoose.Schema({
  _id: String,
  sourceId: { type: String, required: true },
  sourceName: { type: String, required: true },
  sourceBranch: { type: String, default: '' },
  destinationId: { type: String, required: true },
  destinationName: { type: String, required: true },
  branch: { type: String, required: true },
  amountPaise: { type: Number, required: true, min: 1 },
  date: { type: String, required: true },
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
const sameBranch = (left = '', right = '') => labelKey(left) === labelKey(right);
const scopedName = (branch, name) => JSON.stringify([labelKey(branch), labelKey(name)]);
const defaultId = (method, branch) => 'default:' + method + (branch ? ':' + labelKey(branch) : '');

async function accountCatalog(_branches = [], session = null) {
  const saved = await FinanceAccount.find().session(session).sort({ name: 1 }).lean();
  return saved.map((record) => ({
    id: record._id, name: record.name, method: record.method, openingPaise: record.openingPaise,
    branch: record.branch ?? '', builtIn: record._id.startsWith('default:'),
    archived: Boolean(record.archivedAt), version: record.updatedAt,
  }));
}

export async function paymentAccountOptions(branch = '') {
  const catalog = await accountCatalog(branch ? [branch] : []);
  return catalog.filter((account) => !account.archived && sameBranch(account.branch, branch))
    .map(({ id, name, method, branch }) => ({ id, name, method, branch }));
}

function accountForEntry(catalog, { accountId, method, branch }) {
  if (accountId) {
    const saved = catalog.find(({ id }) => id === accountId);
    if (saved) return saved;
    if (!branch || !accountId.startsWith('default:')) return undefined;
    // Older bank receipts used the unscoped default ID even for branch payments.
    method = accountId.slice('default:'.length).split(':')[0] || method;
  }
  return catalog.find((account) => account.builtIn && account.method === method && sameBranch(account.branch, branch))
    ?? catalog.find((account) => !account.archived && sameBranch(account.branch, branch) &&
      labelKey(account.name) === labelKey(method));
}

export async function resolvePaymentAccount(id, legacyMethod, branch, allowArchived = false) {
  if (id !== undefined && (typeof id !== 'string' || !id || id.length > 220)) return null;
  const catalog = await accountCatalog([branch]);
  const account = id === undefined ? accountForEntry(catalog, { method: legacyMethod, branch })
    : catalog.find((item) => item.id === id);
  if (!account || !sameBranch(account.branch, branch) || (account.archived && !allowArchived)) return null;
  return { method: account.method, accountId: account.id, accountName: account.name };
}

function accountMovements(path = '') {
  const branch = path ? { $ifNull: ['$payments.branch', '$bookingBranch', {
    $cond: [
      { $and: [
        { $ne: [{ $ifNull: ['$payments.membership.validFrom', ''] }, ''] },
        { $eq: ['$payments.membership.validFrom', '$assignment.validFrom'] },
        { $eq: ['$payments.membership.validUntil', '$assignment.validUntil'] },
      ] },
      '$assignment.branch', '',
    ],
  }] } : { $ifNull: ['$branch', ''] };
  return { $group: {
    _id: {
      accountId: { $ifNull: ['$' + path + 'accountId', null] },
      branch,
      method: { $ifNull: ['$' + path + 'method', ''] },
    },
    amount: { $sum: '$' + path + 'amountPaise' },
  } };
}

function totalsByAccount(groups, catalog) {
  const totals = new Map();
  for (const { _id, amount } of groups) {
    const key = accountForEntry(catalog, _id)?.id;
    if (!key) continue;
    totals.set(key, (totals.get(key) ?? 0) + amount);
  }
  return totals;
}

function accountDetails(body, builtInMethod, allowedModes = accountPaymentModes) {
  const name = cleanLabel(body?.name);
  const method = builtInMethod ?? body?.method;
  const openingBalance = body?.openingBalance;
  if (!name || name.length > 70 || !allowedModes.includes(method) ||
      typeof openingBalance !== 'string' || !/^-?\d{1,7}(?:\.\d{1,2})?$/.test(openingBalance)) return null;
  return { name, method, openingPaise: Math.round(Number(openingBalance) * 100) };
}

async function accountNameAvailable(details, id) {
  const accounts = await accountCatalog([details.branch]);
  return !accounts.some((account) => !account.archived && account.id !== id &&
    sameBranch(account.branch, details.branch) && labelKey(account.name) === labelKey(details.name));
}

export async function renameFinanceAccounts(oldName, newName) {
  const saved = await FinanceAccount.find({ branch: oldName }).lean();
  const renamed = new Map();
  for (const method of paymentModes) {
    const id = defaultId(method, oldName);
    if (!saved.some((account) => account._id.startsWith('default:') && account.method === method)) {
      renamed.set(id, defaultId(method, newName));
    }
  }
  const updates = saved.map((account) => FinanceAccount.updateOne({ _id: account._id, branch: oldName }, {
    $set: { branch: newName, ...(!account.archivedAt && { nameKey: scopedName(newName, account.name) }) },
  }));
  for (const [id, nextId] of renamed) {
    updates.push(
      Expense.updateMany({ branch: oldName, accountId: id }, { $set: { accountId: nextId } }),
      Transfer.updateMany({ sourceBranch: oldName, sourceId: id }, { $set: { sourceId: nextId } }),
      Transfer.updateMany({ branch: oldName, destinationId: id }, { $set: { destinationId: nextId } }),
    );
  }
  await Promise.all(updates);
  return renamed;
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
    accountId: payment.accountId,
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
    { $match: { payments: { $elemMatch: { date: dateRange, amountPaise: { $gt: 0 }, voidedAt: null, hiddenFromFinanceAt: null } } } },
    { $project: { name: 1, assignment: 1, paymentRequests: { _id: 1, booking: 1 }, payments: 1 } },
    { $unwind: '$payments' },
    { $match: { 'payments.date': dateRange, 'payments.amountPaise': { $gt: 0 }, 'payments.voidedAt': null, 'payments.hiddenFromFinanceAt': null } },
    { $project: { name: 1, assignment: 1, paymentRequests: 1, payment: '$payments' } },
  ]);
  return payments.map(paymentEntry);
}

export function registerFinance(router, ownerOnly, { branchNames, findBranch, Student, today, validDate, paymentAmount, serializeUpdates, requireAccess = () => ownerOnly }) {

  async function accountBalances(branches, session = null) {
    const queries = [
      accountCatalog(branches, session),
      Student.aggregate([
        { $match: { payments: { $elemMatch: { voidedAt: null, hiddenFromFinanceAt: null, amountPaise: { $gt: 0 } } } } },
        { $unwind: '$payments' },
        { $match: { 'payments.voidedAt': null, 'payments.hiddenFromFinanceAt': null, 'payments.amountPaise': { $gt: 0 } } },
        { $set: { bookingBranch: { $first: { $map: {
          input: { $filter: { input: { $ifNull: ['$paymentRequests', []] }, as: 'request',
            cond: { $eq: ['$$request._id', '$payments._id'] } } },
          as: 'request', in: '$$request.booking.branch',
        } } } } },
        accountMovements('payments.'),
      ]).session(session),
      Expense.aggregate([{ $match: { voidedAt: null } }, accountMovements()]).session(session),
      Transfer.aggregate([
        { $project: { movements: [
          { id: '$sourceId', amount: { $multiply: ['$amountPaise', -1] } },
          { id: '$destinationId', amount: '$amountPaise' },
        ] } },
        { $unwind: '$movements' },
        { $group: { _id: '$movements.id', amount: { $sum: '$movements.amount' } } },
      ]).session(session),
    ];
    // MongoDB sessions require sequential operations inside a transaction.
    const [catalog, collections, expenses, transfers] = session
      ? [await queries[0], await queries[1], await queries[2], await queries[3]]
      : await Promise.all(queries);
    const received = totalsByAccount(collections, catalog);
    const spent = totalsByAccount(expenses, catalog);
    const net = new Map(transfers.map(({ _id, amount }) => [_id, amount]));
    return catalog.map((account) => {
      const receivedPaise = received.get(account.id) ?? 0;
      const spentPaise = spent.get(account.id) ?? 0;
      const balancePaise = account.openingPaise + receivedPaise - spentPaise + (net.get(account.id) ?? 0);
      return { ...account, receivedPaise, spentPaise, balancePaise };
    });
  }

  router.get('/owner/finance/accounts', requireAccess('finance', 'revenue'), async (req, res) => {
    if (req.isStaff && !req.attendanceBranch) return res.sendStatus(403);
    const branches = req.isStaff ? [] : await branchNames();
    const accounts = await accountBalances(req.isStaff ? [req.attendanceBranch] : branches);
    res.json({ accounts: req.isStaff ? accounts.filter((account) => sameBranch(account.branch, req.attendanceBranch)) : accounts,
      paymentModes: accountPaymentModes, branches });
  });

  router.get('/owner/finance/transfers', requireAccess('transferFunds'), async (req, res) => {
    if (req.isStaff && !req.attendanceBranch) return res.sendStatus(403);
    const branches = await branchNames();
    const [accounts, transfers] = await Promise.all([
      accountBalances(branches), Transfer.find().sort({ createdAt: -1, _id: -1 }).lean(),
    ]);
    const isOwnBranch = (account) => !req.isStaff || sameBranch(account.branch, req.attendanceBranch);
    const visibleAccounts = accounts
      .filter((account) => !account.archived && (!req.isStaff || account.branch))
      .map((account) => isOwnBranch(account)
        ? account
        : { id: account.id, name: account.name, method: account.method, branch: account.branch, archived: false });
    const visibleTransfers = req.isStaff
      ? transfers.filter((entry) => sameBranch(entry.sourceBranch, req.attendanceBranch) || sameBranch(entry.branch, req.attendanceBranch))
      : transfers;
    res.json({
      accounts: visibleAccounts,
      branches,
      sourceBranches: req.isStaff ? [req.attendanceBranch] : branches,
      transfers: visibleTransfers,
    });
  });

  router.post('/owner/finance/transfers', requireAccess('transferFunds'), async (req, res) => {
    const { id, sourceId, sourceBranch = '', destinationId, branch, amount } = req.body ?? {};
    const amountPaise = paymentAmount(amount);
    if (typeof id !== 'string' || !recordId.test(id) || !amountPaise ||
        typeof sourceId !== 'string' || !cleanLabel(sourceBranch) ||
        typeof destinationId !== 'string' || sourceId === destinationId || !cleanLabel(branch)) {
      return res.status(400).json({ error: 'Choose source and destination branches, both accounts, and a positive transfer amount.' });
    }
    if (req.isStaff && (!req.attendanceBranch || !sameBranch(sourceBranch, req.attendanceBranch))) {
      return res.status(403).json({ error: 'You can only transfer from your assigned branch.' });
    }
    await Transfer.init();
    const result = await serializeUpdates(TransferRevision, [sourceId], async (session) => {
      const existing = await Transfer.findById(id).session(session).lean();
      if (existing) {
        if (existing.sourceId === sourceId && existing.destinationId === destinationId &&
            sameBranch(existing.sourceBranch, sourceBranch) &&
            sameBranch(existing.branch, branch) && existing.amountPaise === amountPaise) {
          return { saved: true };
        }
        return { error: 'This transfer ID has already been used.' };
      }
      const accounts = await accountBalances([sourceBranch, branch], session);
      const source = accounts.find((account) => account.id === sourceId && !account.archived);
      const destination = accounts.find((account) => account.id === destinationId && !account.archived);
      if (!source || !sameBranch(source.branch, sourceBranch) || !await findBranch(sourceBranch)) {
        return { error: 'Choose an active account belonging to the selected source branch.' };
      }
      if (!destination || !sameBranch(destination.branch, branch) || !await findBranch(branch)) {
        return { error: 'Choose an active account belonging to the selected destination branch.' };
      }
      if (amountPaise > source.balancePaise) return { error: 'Insufficient balance in the source account.' };
      await new Transfer({
        _id: id, sourceId, sourceName: source.name, sourceBranch: source.branch,
        destinationId, destinationName: destination.name,
        branch: destination.branch, amountPaise, date: today(),
      }).save({ session });
      return { saved: true };
    });
    if (result.error) return res.status(409).json(result);
    res.json(result);
  });

  router.post('/owner/finance/transfers/:id/edit', requireAccess('transferFunds'), async (req, res) => {
    const id = req.params.id;
    const { sourceId, sourceBranch = '', destinationId, branch, amount, date } = req.body ?? {};
    const amountPaise = paymentAmount(amount);
    if (typeof id !== 'string' || !recordId.test(id) || !amountPaise ||
        typeof sourceId !== 'string' || !cleanLabel(sourceBranch) ||
        typeof destinationId !== 'string' || sourceId === destinationId || !cleanLabel(branch) ||
        (date !== undefined && !validDate(date))) {
      return res.status(400).json({ error: 'Choose source and destination branches, both accounts, a valid date, and a positive amount.' });
    }
    if (req.isStaff && (!req.attendanceBranch || !sameBranch(sourceBranch, req.attendanceBranch))) {
      return res.status(403).json({ error: 'You can only transfer from your assigned branch.' });
    }
    const existingPeek = await Transfer.findById(id).lean();
    if (!existingPeek) return res.status(404).json({ error: 'Transfer entry not found.' });
    if (req.isStaff && (!req.attendanceBranch || !sameBranch(existingPeek.sourceBranch, req.attendanceBranch))) {
      return res.status(403).json({ error: 'You can only edit transfers from your assigned branch.' });
    }
    const lockKeys = [...new Set([existingPeek.sourceId, existingPeek.destinationId, sourceId, destinationId])].sort();
    const result = await serializeUpdates(TransferRevision, lockKeys, async (session) => {
      const existing = await Transfer.findById(id).session(session).lean();
      if (!existing) return { status: 404, error: 'Transfer entry not found.' };
      if (req.isStaff && (!req.attendanceBranch || !sameBranch(existing.sourceBranch, req.attendanceBranch))) {
        return { status: 403, error: 'You can only edit transfers from your assigned branch.' };
      }
      const accounts = await accountBalances([existing.sourceBranch, existing.branch, sourceBranch, branch].filter(Boolean), session);
      const source = accounts.find((account) => account.id === sourceId && !account.archived);
      const destination = accounts.find((account) => account.id === destinationId && !account.archived);
      if (!source || !sameBranch(source.branch, sourceBranch) || !await findBranch(sourceBranch)) {
        return { status: 409, error: 'Choose an active account belonging to the selected source branch.' };
      }
      if (!destination || !sameBranch(destination.branch, branch) || !await findBranch(branch)) {
        return { status: 409, error: 'Choose an active account belonging to the selected destination branch.' };
      }
      // Adjust source balance by reversing the existing transfer's effect before checking the new amount.
      let availablePaise = source.balancePaise;
      if (existing.sourceId === sourceId) availablePaise += existing.amountPaise;
      if (existing.destinationId === sourceId) availablePaise -= existing.amountPaise;
      if (amountPaise > availablePaise) {
        return { status: 409, error: 'Insufficient balance in the source account.' };
      }
      await Transfer.findByIdAndUpdate(id, {
        $set: {
          sourceId, sourceName: source.name, sourceBranch: source.branch,
          destinationId, destinationName: destination.name,
          branch: destination.branch, amountPaise, date: date || existing.date,
        },
      }, { session });
      return { saved: true };
    });
    if (result.error) return res.status(result.status || 409).json({ error: result.error });
    res.json(result);
  });

  router.post('/owner/finance/transfers/:id/delete', requireAccess('transferFunds'), async (req, res) => {
    const id = req.params.id;
    if (typeof id !== 'string' || !recordId.test(id)) {
      return res.status(404).json({ error: 'Transfer entry not found.' });
    }
    const existing = await Transfer.findById(id).lean();
    if (!existing) return res.status(404).json({ error: 'Transfer entry not found.' });
    if (req.isStaff && (!req.attendanceBranch || !sameBranch(existing.sourceBranch, req.attendanceBranch))) {
      return res.status(403).json({ error: 'You can only delete transfers from your assigned branch.' });
    }
    const result = await serializeUpdates(TransferRevision, [existing.sourceId, existing.destinationId].sort(), async (session) => {
      const removed = await Transfer.findByIdAndDelete(id).session(session).lean();
      if (!removed) return { status: 404, error: 'Transfer entry not found.' };
      return { removed: true, id };
    });
    if (result.error) return res.status(result.status || 409).json({ error: result.error });
    res.json(result);
  });

  async function setAccountBranch(req, details, saved) {
    const branch = req.body.branch ?? saved?.branch ?? req.attendanceBranch ?? '';
    if (typeof branch !== 'string' || (req.isStaff && !sameBranch(branch, req.attendanceBranch))) return false;
    details.branch = branch ? await findBranch(branch) : '';
    if (details.branch === undefined) return false;
    details.nameKey = scopedName(details.branch, details.name);
    return true;
  }

  router.post('/owner/finance/accounts', requireAccess('manageAccounts'), async (req, res) => {
    if (req.isStaff && !req.attendanceBranch) return res.sendStatus(403);
    const details = accountDetails(req.body);
    if (!details) {
      return res.status(400).json({ error: 'Enter an account name, a payment method and an opening balance.' });
    }
    if (!await setAccountBranch(req, details) || !details.branch) {
      return res.status(400).json({ error: 'Choose a valid branch to create an account.' });
    }
    const nameConflict = 'This branch already has an active account with that name.';
    try {
      await FinanceAccount.init();
      if (!await accountNameAvailable(details)) return res.status(409).json({ error: nameConflict });
      await FinanceAccount.create({ _id: new mongoose.Types.ObjectId().toString(), ...details });
      res.status(201).json({ saved: true });
    } catch (error) {
      if (error.code !== 11000) throw error;
      res.status(409).json({ error: nameConflict });
    }
  });

  router.post('/owner/finance/accounts/update', requireAccess('manageAccounts'), async (req, res) => {
    const { id, action, version } = req.body ?? {};
    if (typeof id !== 'string' || !id || id.length > 220 || !['edit', 'archive', 'restore'].includes(action)) {
      return res.status(400).json({ error: 'Choose a valid account and action.' });
    }
    const saved = await FinanceAccount.findById(id).lean();
    const builtin = (await accountCatalog(await branchNames())).find((account) => account.builtIn && account.id === id);
    const current = saved ?? builtin;
    if (req.isStaff && (!req.attendanceBranch || !sameBranch(current?.branch, req.attendanceBranch))) return res.sendStatus(403);
    if (!saved && !builtin) return res.status(404).json({ error: 'Account not found.' });
    const conflict = 'The account changed. Reload the accounts and try again.';
    if ((saved?.updatedAt?.toISOString() ?? null) !== (version ?? null)) {
      return res.status(409).json({ error: conflict });
    }
    let changes;
    if (action === 'edit') {
      if (saved?.archivedAt) return res.status(409).json({ error: 'Restore this account before editing it.' });
      const allowedModes = [...new Set([...accountPaymentModes, ...(current?.method ? [current.method] : [])])];
      changes = accountDetails(req.body, builtin?.method, allowedModes);
      if (!changes) return res.status(400).json({ error: 'Enter an account name, payment method and opening balance.' });
      if (!await setAccountBranch(req, changes, current)) return res.status(400).json({ error: 'Choose a valid account owner.' });
      if (builtin && !sameBranch(builtin.branch, changes.branch)) {
        return res.status(400).json({ error: 'Choose a custom account to change its branch.' });
      }
      if (!builtin && !changes.branch) {
        return res.status(400).json({ error: 'Choose a valid branch for this account.' });
      }
    } else if (action === 'archive') {
      changes = { archivedAt: new Date() };
    } else {
      changes = { archivedAt: null, name: current.name, branch: current.branch ?? '',
        nameKey: scopedName(current.branch ?? '', current.name) };
    }
    const defaults = !saved && builtin
      ? { name: builtin.name, method: builtin.method, branch: builtin.branch, openingPaise: 0 }
      : {};
    const filter = { _id: id, updatedAt: saved?.updatedAt ?? { $exists: false } };
    const nameConflict = action === 'restore'
      ? 'An active account already uses this name. Rename or delete that account before restoring this one.'
      : 'This owner already has an active account with that name.';
    try {
      await FinanceAccount.init();
      if (changes.nameKey && !await accountNameAvailable(changes, id)) {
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

  router.post('/owner/finance/categories', requireAccess('manageCategories'), async (req, res) => {
    const name = cleanLabel(req.body?.name);
    if (!name || name.length > 60) return res.status(400).json({ error: 'Enter a category name up to 60 characters.' });
    const key = labelKey(name);
    const saved = await FinanceCategory.findOneAndUpdate({ _id: key }, { $setOnInsert: { name } },
      { upsert: true, returnDocument: 'after' }).lean();
    res.json({ category: categories.find((category) => labelKey(category) === key) ?? saved.name });
  });

  router.get('/owner/finance/hidden', requireAccess('voidPayments'), async (req, res) => {
    if (req.isStaff && !req.attendanceBranch) return res.sendStatus(403);
    const payments = await Student.aggregate([
      { $match: { payments: { $elemMatch: { amountPaise: { $gt: 0 }, voidedAt: null, hiddenFromFinanceAt: { $ne: null } } } } },
      { $project: { name: 1, assignment: 1, paymentRequests: { _id: 1, booking: 1 }, payments: 1 } },
      { $unwind: '$payments' },
      { $match: { 'payments.amountPaise': { $gt: 0 }, 'payments.voidedAt': null, 'payments.hiddenFromFinanceAt': { $ne: null } } },
      { $project: { name: 1, assignment: 1, paymentRequests: 1, payment: '$payments' } },
    ]);
    const entries = payments.map(paymentEntry)
      .filter((entry) => !req.isStaff || sameBranch(entry.branch, req.attendanceBranch))
      .sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    res.json({ entries });
  });

  router.get('/owner/finance/all', requireAccess('finance', 'revenue'), async (req, res) => {
    if (req.isStaff && !req.attendanceBranch) return res.sendStatus(403);
    const { start, end } = req.query;
    const dateRange = {};
    if (typeof start === 'string' && start) {
      if (!validDate(start)) return res.status(400).json({ error: 'Choose a valid start date.' });
      dateRange.$gte = start;
    }
    if (typeof end === 'string' && end) {
      if (!validDate(end)) return res.status(400).json({ error: 'Choose a valid end date.' });
      dateRange.$lte = end;
    }
    const rangeFilter = Object.keys(dateRange).length ? dateRange : { $gte: '1970-01-01', $lte: '9999-12-31' };
    const [payments, expenses, seatBranches, expenseBranches] = await Promise.all([
      financePayments(Student, rangeFilter),
      Expense.find({ date: rangeFilter, voidedAt: null }).lean(),
      branchNames(),
      Expense.distinct('branch', { voidedAt: null }),
    ]);
    const accounts = await accountCatalog([...seatBranches, ...expenseBranches, ...payments.map(({ branch }) => branch)]);
    const balances = await accountBalances(accounts.map(({ branch }) => branch));
    const scopedAccounts = accounts
      .filter((acc) => !req.isStaff || sameBranch(acc.branch, req.attendanceBranch))
      .map((acc) => ({ ...acc, balancePaise: balances.get(acc.id) ?? acc.openingPaise }));
    const scopedPayments = payments
      .filter((entry) => !req.isStaff || sameBranch(entry.branch, req.attendanceBranch))
      .map((entry) => {
        const account = accountForEntry(accounts, entry);
        return { ...entry, accountName: account?.name ?? entry.accountName ?? '' };
      })
      .sort((a, b) => b.date.localeCompare(a.date));
    const scopedExpenses = expenses
      .map(expenseEntry)
      .filter((entry) => !req.isStaff || sameBranch(entry.branch, req.attendanceBranch))
      .map((entry) => {
        const account = accountForEntry(accounts, entry);
        return { ...entry, accountName: account?.name ?? entry.accountName ?? '' };
      })
      .sort((a, b) => b.date.localeCompare(a.date));
    res.json({ payments: scopedPayments, expenses: scopedExpenses, accounts: scopedAccounts });
  });

  router.get('/owner/finance', requireAccess('finance', 'revenue'), async (req, res) => {
    const { period = 'monthly', anchor = today() } = req.query;
    if (!['daily', 'weekly', 'monthly'].includes(period) || !validDate(anchor) || anchor > today()) {
      return res.status(400).json({ error: 'Choose a report date up to today and a valid period.' });
    }
    const { start, end } = financePeriod(period, anchor);
    const dateRange = { $gte: start, $lte: end };
    if (req.isStaff && !req.attendanceBranch) return res.sendStatus(403);
    const [payments, expenses, seatBranches, expenseBranches, historicalCategories, savedCategories] = await Promise.all([
      financePayments(Student, dateRange),
      Expense.find({ date: dateRange, voidedAt: null }).lean(),
      branchNames(),
      Expense.distinct('branch', { voidedAt: null }),
      Expense.distinct('category', { voidedAt: null }),
      FinanceCategory.find().select('name').lean(),
    ]);

    const allEntries = [...payments, ...expenses.map(expenseEntry)].sort((a, b) =>
      b.date.localeCompare(a.date) || a.type.localeCompare(b.type) || a._id.localeCompare(b._id));
    const accounts = await accountCatalog([...seatBranches, ...expenseBranches, ...payments.map(({ branch }) => branch)]);
    const entries = allEntries.filter((entry) => !req.isStaff || sameBranch(entry.branch, req.attendanceBranch))
      .map((entry) => {
        const account = accountForEntry(accounts, entry);
        return { ...entry, accountId: account?.id ?? entry.accountId ?? defaultId(entry.method, entry.branch),
          accountName: account?.name ?? entry.accountName,
          accountOwner: account?.branch ?? entry.branch };
      });
    const allBranches = [...new Map([...seatBranches, ...expenseBranches, ...allEntries.map(({ branch }) => branch)]
      .filter(Boolean).map((branch) => [branch.toLowerCase(), branch])).values()].sort((a, b) => a.localeCompare(b));
    const branches = req.isStaff ? [req.attendanceBranch] : allBranches;
    const activeBranches = req.isStaff ? [req.attendanceBranch] : seatBranches;
    const categoryOptions = new Map();
    for (const name of [...categories, ...savedCategories.map(({ name }) => name), ...historicalCategories]) {
      const key = labelKey(name);
      if (!categoryOptions.has(key)) categoryOptions.set(key, name);
    }
    res.json({ period, start, end, branches, activeBranches, entries, paymentModes: accountPaymentModes, allowShared: !req.isStaff,
      accounts: accounts.filter((account) => !account.archived && (!req.isStaff || sameBranch(account.branch, req.attendanceBranch))),
      categories: [...categoryOptions.values()].sort((a, b) => a.localeCompare(b)), today: today() });
  });

  router.post('/owner/finance/expense', requireAccess('addExpense'), async (req, res) => {
    const { id, date, category, method, accountId, amount, version } = req.body ?? {};
    const label = typeof category === 'string' ? category.trim() : '';
    const description = typeof req.body?.description === 'string' ? req.body.description.trim() : '';
    const requestedBranch = typeof req.body?.branch === 'string' ? req.body.branch.trim() : null;
    const amountPaise = paymentAmount(amount);
    if (typeof id !== 'string' || !recordId.test(id) || !validDate(date) || date > today() ||
        !label || label.length > 60 || description.length > 250 ||
        !amountPaise || requestedBranch === null || requestedBranch.length > 80) {
      return res.status(400).json({ error: 'Enter a valid expense date, category, branch admin, payment method and amount.' });
    }
    const existing = await Expense.findById(id).lean();
    if (req.isStaff && existing && !sameBranch(existing.branch, req.attendanceBranch)) {
      return res.status(403).json({ error: 'You can only edit expenses for your assigned branch admin.' });
    }
    if (req.isStaff && (!req.attendanceBranch || !sameBranch(requestedBranch, req.attendanceBranch))) {
      return res.status(403).json({ error: 'You can only record expenses for your assigned branch admin.' });
    }
    let branch = '';
    if (requestedBranch) {
      branch = await findBranch(requestedBranch) ?? (existing?.branch === requestedBranch ? existing.branch : '');
      if (!branch) return res.status(400).json({ error: 'Choose a configured branch admin or a shared expense.' });
    }
    const account = await resolvePaymentAccount(accountId, method, branch,
      version !== undefined && existing?.accountId === accountId);
    if (!account) return res.status(400).json({ error: 'Choose an account for this branch or shared expense.' });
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

  router.post('/owner/finance/expense/:id/void', requireAccess('addExpense'), async (req, res) => {
    const { version } = req.body ?? {};
    if (!recordId.test(req.params.id) || typeof version !== 'string' || !Number.isFinite(Date.parse(version))) {
      return res.status(400).json({ error: 'Reload the expense before removing it.' });
    }
    if (req.isStaff) {
      const existing = await Expense.findById(req.params.id).select('branch').lean();
      if (existing && !sameBranch(existing.branch, req.attendanceBranch)) {
        return res.status(403).json({ error: 'You can only remove expenses for your assigned branch admin.' });
      }
    }
    const saved = await Expense.findOneAndUpdate({ _id: req.params.id, voidedAt: null, updatedAt: new Date(version) },
      { $set: { voidedAt: new Date() } }, { returnDocument: 'after' }).lean();
    if (!saved) return res.status(409).json({ error: 'The expense changed. Reload the report before removing it.' });
    res.json({ removed: saved._id });
  });
}
