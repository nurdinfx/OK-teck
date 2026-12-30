// MongoDB finance controller - Full aggregation from Orders, Purchases, Expenses, Finance transactions
import Order from '../models/Order.js';
import Finance from '../models/Finance.js';
import Purchase from '../models/Purchase.js';
import Expense from '../models/Expense.js';
import mongoose from 'mongoose';

/**
 * Helper: build date range query object
 */
const buildDateQuery = (startDate, endDate, fieldName = 'createdAt') => {
  const q = {};
  if (startDate || endDate) {
    q[fieldName] = {};
    if (startDate) q[fieldName].$gte = new Date(startDate);
    if (endDate) {
      const end = new Date(endDate);
      end.setHours(23, 59, 59, 999);
      q[fieldName].$lte = end;
    }
  }
  return q;
};

const getBranchObjectId = (req) => {
  const branchId = req.user?.branch?._id || req.user?.branch?.id || req.user?.branch;
  return new mongoose.Types.ObjectId(branchId);
};

/**
 * Filter out Finance expense entries that mirror an Expense document
 * (created automatically by expenseController.createExpense)
 */
const filterManualFinanceExpenses = (financeDocs, expenseDocs) => {
  const expenseCounts = new Map();
  expenseDocs.forEach((e) => {
    const dayKey = new Date(e.date || e.createdAt).toISOString().slice(0, 10);
    const key = `${Number(e.amount || 0)}|${(e.description || '').trim()}|${dayKey}`;
    expenseCounts.set(key, (expenseCounts.get(key) || 0) + 1);
  });

  return financeDocs.filter((f) => {
    if (f.type !== 'expense') return true;
    if (f.reference && f.reference.startsWith('EXP-')) return false;
    if (!f.reference) {
      const dayKey = new Date(f.date || f.createdAt).toISOString().slice(0, 10);
      const key = `${Number(f.amount || 0)}|${(f.description || '').trim()}|${dayKey}`;
      const remaining = expenseCounts.get(key) || 0;
      if (remaining > 0) {
        expenseCounts.set(key, remaining - 1);
        return false;
      }
    }
    return true;
  });
};

// ─── GET /finance/dashboard ────────────────────────────────────────────────────
export const getDashboardData = async (req, res) => {
  try {
    const bId = getBranchObjectId(req);

    const today = new Date();
    const startOfToday = new Date(today); startOfToday.setHours(0, 0, 0, 0);
    const endOfToday   = new Date(today); endOfToday.setHours(23, 59, 59, 999);
    const startOfMonth = new Date(today.getFullYear(), today.getMonth(), 1);
    const endOfMonth   = new Date(today.getFullYear(), today.getMonth() + 1, 0, 23, 59, 59, 999);

    // ─── Income: paid/completed orders (non-cancelled, non-refunded) ──
    const paidFilter = {
      status: { $ne: 'cancelled' },
      paymentStatus: { $ne: 'refunded' },
      $or: [{ paymentStatus: 'paid' }, { status: 'completed' }]
    };

    const [todayOrderStats, monthOrderStats, allOrderStats, allPurchaseStats, allExpensesList, allFinanceList] = await Promise.all([
      Order.aggregate([
        { $match: { branch: bId, createdAt: { $gte: startOfToday, $lte: endOfToday }, ...paidFilter } },
        { $group: { _id: null, total: { $sum: '$finalTotal' }, count: { $sum: 1 } } }
      ]),
      Order.aggregate([
        { $match: { branch: bId, createdAt: { $gte: startOfMonth, $lte: endOfMonth }, ...paidFilter } },
        { $group: { _id: null, total: { $sum: '$finalTotal' } } }
      ]),
      Order.aggregate([
        { $match: { branch: bId, ...paidFilter } },
        { $group: { _id: null, total: { $sum: '$finalTotal' } } }
      ]),
      Purchase.aggregate([
        { $match: { branch: bId, status: { $ne: 'cancelled' } } },
        { $group: { _id: null, total: { $sum: '$grandTotal' } } }
      ]),
      Expense.find({ branch: bId }).select('amount description date createdAt').lean().catch(() => []),
      Finance.find({ branch: bId }).sort({ date: -1 }).lean()
    ]);

    const dedupedFinance = filterManualFinanceExpenses(allFinanceList, allExpensesList);
    const financeIncome = dedupedFinance
      .filter((f) => f.type === 'income')
      .reduce((s, f) => s + (Number(f.amount) || 0), 0);
    const financeExpenses = dedupedFinance
      .filter((f) => f.type === 'expense')
      .reduce((s, f) => s + (Number(f.amount) || 0), 0);

    const todaySales     = todayOrderStats[0]?.total || 0;
    const todayOrders    = todayOrderStats[0]?.count  || 0;
    const monthSales     = monthOrderStats[0]?.total  || 0;
    const allOrderIncome = allOrderStats[0]?.total    || 0;

    const totalIncome   = allOrderIncome + financeIncome;
    const totalPurchase = allPurchaseStats[0]?.total   || 0;
    const totalExpenses = allExpensesList.reduce((s, e) => s + (Number(e.amount) || 0), 0) + financeExpenses;
    const totalExpense  = totalPurchase + totalExpenses;
    const netProfit     = totalIncome - totalExpense;

    const recentTransactions = allFinanceList.slice(0, 10);

    res.json({
      success: true,
      data: {
        todaySales,
        todayOrders,
        monthSales,
        totalIncome,
        totalExpense,
        totalPurchase,
        totalExpenses,
        netProfit,
        recentTransactions: recentTransactions.map(t => ({
          ...t, _id: t._id.toString(), id: t._id.toString()
        }))
      }
    });
  } catch (error) {
    console.error('Finance dashboard error:', error);
    res.status(500).json({ success: false, message: 'Server error fetching finance data' });
  }
};

// ─── GET /finance/transactions ────────────────────────────────────────────────
export const getTransactions = async (req, res) => {
  try {
    const { page = 1, limit = 50, type = '', startDate = '', endDate = '' } = req.query;
    const bId = getBranchObjectId(req);

    // Build date filter
    const fromDate = startDate ? new Date(startDate) : null;
    const toDate   = endDate   ? (() => { const d = new Date(endDate); d.setHours(23,59,59,999); return d; })() : null;

    const dateFilter = (field) => {
      if (!fromDate && !toDate) return {};
      const f = {};
      if (fromDate) f.$gte = fromDate;
      if (toDate)   f.$lte = toDate;
      return { [field]: f };
    };

    // ── 1. Paid Orders → income entries ────────────────────────────────
    let orderEntries = [];
    if (!type || type === 'income') {
      const paidFilter = {
        status: { $ne: 'cancelled' },
        paymentStatus: { $ne: 'refunded' },
        $or: [{ paymentStatus: 'paid' }, { status: 'completed' }]
      };
      const orders = await Order.find({
        branch: bId,
        ...paidFilter,
        ...dateFilter('createdAt')
      }).sort({ createdAt: -1 });

      orderEntries = orders.map(o => ({
        _id: o._id.toString(),
        id:  o._id.toString(),
        type: 'income',
        source: 'order',
        amount: o.finalTotal || 0,
        date: o.createdAt,
        description: `Order #${o.orderNumber || o._id.toString().slice(-6)} — ${o.items?.length || 0} item(s)`,
        paymentMethod: o.paymentMethod || 'cash',
        reference: o.orderNumber || ''
      }));
    }

    // ── 2. Purchases → expense entries ────────────────────────────────
    let purchaseEntries = [];
    if (!type || type === 'expense') {
      const purchases = await Purchase.find({
        branch: bId,
        status: { $ne: 'cancelled' },
        ...dateFilter('date')
      }).populate('supplier', 'name').sort({ date: -1, createdAt: -1 });

      purchaseEntries = purchases.map(p => ({
        _id: p._id.toString(),
        id:  p._id.toString(),
        type: 'expense',
        source: 'purchase',
        amount: p.grandTotal || 0,
        date: p.date || p.createdAt,
        description: `Purchase from ${p.supplier?.name || 'Supplier'} — ${p.items?.length || 0} item(s)`,
        paymentMethod: p.paymentMethod || 'cash',
        reference: p.purchaseNumber || ''
      }));
    }

    // ── 3. Expenses model ─────────────────────────────────────────────
    let expenseEntries = [];
    let rawExpenses = [];
    try {
      rawExpenses = await Expense.find({
        branch: bId,
        ...dateFilter('date')
      }).sort({ date: -1 });

      if (!type || type === 'expense') {
        expenseEntries = rawExpenses.map(e => ({
          _id: e._id.toString(),
          id:  e._id.toString(),
          type: 'expense',
          source: 'expense',
          amount: e.amount || 0,
          date: e.date || e.createdAt,
          description: e.description || e.title || e.name || 'Expense',
          paymentMethod: e.paymentMethod || 'cash',
          reference: e.reference || ''
        }));
      }
    } catch (_) {}

    // ── 4. Manual & Hotel Finance entries (deduplicated against Expense) ─
    const financeQuery = { branch: bId };
    if (type) financeQuery.type = type;
    Object.assign(financeQuery, dateFilter('date'));

    const financeEntries = await Finance.find(financeQuery).sort({ date: -1 });
    const dedupedFinanceEntries = filterManualFinanceExpenses(financeEntries, rawExpenses);
    const financeRows = dedupedFinanceEntries.map(t => ({
      ...t.toObject(),
      _id: t._id.toString(),
      id:  t._id.toString(),
      source: 'manual'
    }));

    // ── Merge & sort all entries by date desc ─────────────────────────
    const all = [...orderEntries, ...purchaseEntries, ...expenseEntries, ...financeRows]
      .sort((a, b) => new Date(b.date) - new Date(a.date));

    // Totals from merged list
    const totalIncome  = all.filter(t => t.type === 'income') .reduce((s, t) => s + (t.amount || 0), 0);
    const totalExpense = all.filter(t => t.type === 'expense').reduce((s, t) => s + (t.amount || 0), 0);
    const netBalance   = totalIncome - totalExpense;

    // Paginate
    const skip   = (parseInt(page) - 1) * parseInt(limit);
    const paged  = all.slice(skip, skip + parseInt(limit));
    const total  = all.length;

    res.json({
      success: true,
      data: {
        transactions: paged,
        total,
        totalIncome,
        totalExpense,
        netBalance,
        totalPages: Math.ceil(total / parseInt(limit)),
        currentPage: parseInt(page)
      }
    });
  } catch (error) {
    console.error('Get transactions error:', error);
    res.status(500).json({ success: false, message: 'Server error fetching transactions' });
  }
};

// ─── POST /finance/transactions ───────────────────────────────────────────────
export const createTransaction = async (req, res) => {
  try {
    const { type, amount, description, date, category, paymentMethod, reference } = req.body;
    const bId = getBranchObjectId(req);

    if (!type || !amount || !description) {
      return res.status(400).json({ success: false, message: 'Type, amount and description are required' });
    }

    const transaction = await Finance.create({
      type,
      amount: parseFloat(amount),
      description,
      date: date ? new Date(date) : new Date(),
      branch: bId,
      category: category || 'General',
      paymentMethod: paymentMethod || 'cash',
      reference: reference || ''
    });

    res.status(201).json({
      success: true,
      message: 'Transaction recorded successfully',
      data: { transaction: { ...transaction.toObject(), _id: transaction._id.toString(), id: transaction._id.toString() } }
    });
  } catch (error) {
    console.error('Create transaction error:', error);
    res.status(500).json({ success: false, message: 'Server error creating transaction' });
  }
};

// ─── POST /finance/reports/generate ──────────────────────────────────────────
export const generateReport = async (req, res) => {
  try {
    const { period, startDate, endDate } = req.body;
    const bId = getBranchObjectId(req);

    const start = new Date(startDate);
    const end   = new Date(endDate); end.setHours(23, 59, 59, 999);

    const paidFilter = {
      status: { $ne: 'cancelled' },
      paymentStatus: { $ne: 'refunded' },
      $or: [{ paymentStatus: 'paid' }, { status: 'completed' }]
    };

    const [ordersStats, purchaseStats, expenseDocs, financeDocs] = await Promise.all([
      Order.aggregate([
        { $match: { branch: bId, createdAt: { $gte: start, $lte: end }, ...paidFilter } },
        { $group: { _id: null, totalIncome: { $sum: '$finalTotal' } } }
      ]),
      Purchase.aggregate([
        { $match: { branch: bId, status: { $ne: 'cancelled' }, date: { $gte: start, $lte: end } } },
        { $group: { _id: null, total: { $sum: '$grandTotal' } } }
      ]),
      Expense.find({ branch: bId, date: { $gte: start, $lte: end } }).lean().catch(() => []),
      Finance.find({ branch: bId, date: { $gte: start, $lte: end } }).lean()
    ]);

    const dedupedFinance = filterManualFinanceExpenses(financeDocs, expenseDocs);
    const financeIncome = dedupedFinance.filter(f => f.type === 'income').reduce((s, f) => s + (Number(f.amount) || 0), 0);
    const financeExpenses = dedupedFinance.filter(f => f.type === 'expense').reduce((s, f) => s + (Number(f.amount) || 0), 0);

    const totalIncome   = (ordersStats[0]?.totalIncome || 0) + financeIncome;
    const totalPurchase = (purchaseStats[0]?.total || 0);
    const totalExpenses = expenseDocs.reduce((s, e) => s + (Number(e.amount) || 0), 0) + financeExpenses;
    const netProfit     = totalIncome - totalPurchase - totalExpenses;

    res.json({
      success: true,
      message: 'Financial report generated successfully',
      data: {
        report: {
          period, startDate: start.toISOString(), endDate: end.toISOString(),
          totalIncome, totalPurchase, totalExpenses,
          totalExpense: totalPurchase + totalExpenses,
          netProfit, generatedAt: new Date().toISOString()
        }
      }
    });
  } catch (error) {
    console.error('Generate report error:', error);
    res.status(500).json({ success: false, message: 'Server error generating financial report' });
  }
};
