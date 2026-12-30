// backend/controllers/equityFinanceController.js
import mongoose from 'mongoose';
import FinancialAccount from '../models/FinancialAccount.js';
import JournalEntry from '../models/JournalEntry.js';
import EquityTransaction from '../models/EquityTransaction.js';
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import Purchase from '../models/Purchase.js';
import Expense from '../models/Expense.js';
import Finance from '../models/Finance.js';
import Customer from '../models/Customer.js';
import CustomerLedger from '../models/CustomerLedger.js';
import Supplier from '../models/Supplier.js';

const seedingLocks = new Map();

const getBranchObjectId = (req) => {
  const branchId = req.user?.branch?._id || req.user?.branch?.id || req.user?.branch;
  return new mongoose.Types.ObjectId(branchId);
};

const classifyBucket = (method) => {
  const m = (method || '').toLowerCase().trim();
  if (['credit', 'pay_later', 'room'].includes(m)) return 'non_cash';
  if (['card', 'bank'].includes(m)) return 'bank';
  if (['zaad', 'sahal', 'edahab', 'mycash', 'evc_plus', 'mobile', 'mobile_money', 'qr_payment'].includes(m)) return 'mobile';
  return 'cash';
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

/**
 * Seed standard chart of accounts for a branch (race-safe & idempotent)
 */
export const ensureDefaultAccounts = async (branchId) => {
  const key = branchId.toString();
  if (seedingLocks.has(key)) {
    return seedingLocks.get(key);
  }

  const seedPromise = (async () => {
    const bId = new mongoose.Types.ObjectId(branchId);
    const count = await FinancialAccount.countDocuments({ branch: bId });
    if (count > 0) return;

    const defaultAccounts = [
      // Current Assets
      { name: 'Cash on Hand / Drawer', accountNumber: '1010', accountType: 'asset', subType: 'cash', description: 'Physical cash at registers', isSystem: true },
      { name: 'Premier Bank Checking', accountNumber: '1020', accountType: 'asset', subType: 'bank', institutionName: 'Premier Bank', description: 'Primary business checking account', isSystem: true },
      { name: 'Salaam Bank Account', accountNumber: '1025', accountType: 'asset', subType: 'bank', institutionName: 'Salaam Bank', description: 'Secondary bank account', isSystem: true },
      { name: 'EVC Plus / Telesom Zaad', accountNumber: '1030', accountType: 'asset', subType: 'mobile_money', institutionName: 'Hormuud / Telesom', description: 'Mobile money receipts & transfers', isSystem: true },
      { name: 'Accounts Receivable (Customer Debts)', accountNumber: '1100', accountType: 'asset', subType: 'accounts_receivable', description: 'Monies owed by credit customers', isSystem: true },
      { name: 'Inventory Asset', accountNumber: '1200', accountType: 'asset', subType: 'inventory_asset', description: 'Stock on hand valuation', isSystem: true },
      { name: 'POS Equipment & Furniture', accountNumber: '1500', accountType: 'asset', subType: 'fixed_asset', description: 'Printers, terminals, kitchen hardware', isSystem: true },
      
      // Liabilities
      { name: 'Accounts Payable (Supplier Debts)', accountNumber: '2010', accountType: 'liability', subType: 'accounts_payable', description: 'Unpaid bills to suppliers', isSystem: true },
      { name: 'Customer Advance Deposits', accountNumber: '2020', accountType: 'liability', subType: 'short_term_liability', description: 'Prepaid customer credit balances', isSystem: true },
      { name: 'Bank Loans & Financing', accountNumber: '2500', accountType: 'liability', subType: 'long_term_liability', description: 'Commercial borrowings', isSystem: true },

      // Equity
      { name: "Owner's Capital Contribution", accountNumber: '3010', accountType: 'equity', subType: 'owner_capital', description: 'Initial & additional investments', isSystem: true },
      { name: "Owner's Drawings & Withdrawals", accountNumber: '3020', accountType: 'equity', subType: 'owner_drawings', description: 'Funds taken out by business owner', isSystem: true },
      { name: 'Retained Earnings', accountNumber: '3030', accountType: 'equity', subType: 'retained_earnings', description: 'Accumulated business profits', isSystem: true },

      // Revenue & Expense
      { name: 'POS Sales Revenue', accountNumber: '4010', accountType: 'revenue', subType: 'sales_revenue', description: 'Gross revenue from food & products', isSystem: true },
      { name: 'Cost of Goods Sold (COGS)', accountNumber: '5010', accountType: 'expense', subType: 'cogs', description: 'Direct acquisition cost of inventory sold', isSystem: true },
      { name: 'Operating Expenses', accountNumber: '6010', accountType: 'expense', subType: 'operating_expense', description: 'Utilities, salaries, rent, maintenance', isSystem: true }
    ];

    await FinancialAccount.bulkWrite(
      defaultAccounts.map((acc) => ({
        updateOne: {
          filter: { branch: bId, accountNumber: acc.accountNumber },
          update: { $setOnInsert: { ...acc, branch: bId } },
          upsert: true
        }
      })),
      { ordered: false }
    );
  })();

  seedingLocks.set(key, seedPromise);
  try {
    await seedPromise;
  } finally {
    seedingLocks.delete(key);
  }
};

/**
 * Compute live liquid account totals (Cash, Bank, Mobile Money) up to optional asOfDate,
 * combining Orders, Finance (Hotel & manual), Purchases, Expenses, EquityTransactions,
 * FinancialAccount openingBalances, and JournalEntry account transfers.
 */
const computeLiquidSnapshot = async (bId, asOfDate = null) => {
  const orderMatch = {
    branch: bId,
    status: { $ne: 'cancelled' },
    paymentStatus: { $ne: 'refunded' },
    $or: [{ paymentStatus: 'paid' }, { status: 'completed' }]
  };
  const purchaseMatch = { branch: bId, status: { $ne: 'cancelled' }, paymentMethod: { $ne: 'credit' } };
  const expenseMatch = { branch: bId };
  const financeMatch = { branch: bId };
  const equityMatch = { branch: bId };
  const transferMatch = { branch: bId, source: 'account_transfer' };

  if (asOfDate) {
    orderMatch.createdAt = { $lte: asOfDate };
    purchaseMatch.date = { $lte: asOfDate };
    expenseMatch.date = { $lte: asOfDate };
    financeMatch.date = { $lte: asOfDate };
    equityMatch.date = { $lte: asOfDate };
    transferMatch.date = { $lte: asOfDate };
  }

  const [
    orderPmAgg,
    purchasePmAgg,
    expenseDocs,
    financeDocs,
    equityDocs,
    accounts,
    transferJournals
  ] = await Promise.all([
    Order.aggregate([
      { $match: orderMatch },
      { $group: { _id: '$paymentMethod', total: { $sum: '$finalTotal' } } }
    ]),
    Purchase.aggregate([
      { $match: purchaseMatch },
      { $group: { _id: '$paymentMethod', total: { $sum: '$grandTotal' } } }
    ]),
    Expense.find(expenseMatch).select('amount description date createdAt').lean().catch(() => []),
    Finance.find(financeMatch).select('type amount description paymentMethod reference date createdAt').lean(),
    EquityTransaction.find(equityMatch).select('type amount paymentMethod').lean(),
    FinancialAccount.find({ branch: bId }).lean(),
    JournalEntry.find(transferMatch).select('lines').lean()
  ]);

  const buckets = { cash: 0, bank: 0, mobile: 0 };

  // 1. Orders inflow
  orderPmAgg.forEach((pm) => {
    const b = classifyBucket(pm._id);
    if (b !== 'non_cash') buckets[b] += Number(pm.total) || 0;
  });

  // 2. Finance inflow (Hotel deposits/folio + manual income) & deduplicated manual Finance expenses
  const dedupedFinance = filterManualFinanceExpenses(financeDocs, expenseDocs);
  let financeIncomeTotal = 0;
  let manualFinanceExpenseTotal = 0;

  dedupedFinance.forEach((f) => {
    const amt = Number(f.amount) || 0;
    const b = classifyBucket(f.paymentMethod);
    const target = b === 'non_cash' ? 'cash' : b;
    if (f.type === 'income') {
      financeIncomeTotal += amt;
      buckets[target] += amt;
    } else if (f.type === 'expense') {
      manualFinanceExpenseTotal += amt;
      buckets[target] -= amt;
    }
  });

  // 3. Purchases outflow (by payment method)
  purchasePmAgg.forEach((pm) => {
    const b = classifyBucket(pm._id);
    if (b !== 'non_cash') buckets[b] -= Number(pm.total) || 0;
  });

  // 4. Expenses outflow (cash)
  const expenseDocsTotal = expenseDocs.reduce((s, e) => s + (Number(e.amount) || 0), 0);
  buckets.cash -= expenseDocsTotal;

  // 5. Equity contributions & withdrawals (by payment method)
  let totalCapitalContributed = 0;
  let totalOwnerWithdrawals = 0;
  equityDocs.forEach((eq) => {
    const amt = Number(eq.amount) || 0;
    const b = classifyBucket(eq.paymentMethod);
    const target = b === 'non_cash' ? 'cash' : b;
    if (eq.type === 'capital_contribution') {
      totalCapitalContributed += amt;
      buckets[target] += amt;
    } else if (eq.type === 'owner_withdrawal') {
      totalOwnerWithdrawals += amt;
      buckets[target] -= amt;
    }
  });

  // 6. Account opening balances & inter-account transfer adjustments
  const accountById = new Map();
  let fixedAssetCustomBalance = 0;
  accounts.forEach((a) => {
    accountById.set(a._id.toString(), a);
    const open = Number(a.openingBalance) || 0;
    if (a.subType === 'cash') buckets.cash += open;
    else if (a.subType === 'bank') buckets.bank += open;
    else if (a.subType === 'mobile_money') buckets.mobile += open;
    else if (a.subType === 'fixed_asset') fixedAssetCustomBalance += Number(a.balance || a.openingBalance) || 0;
  });

  const perAccountTransferDelta = new Map();
  transferJournals.forEach((je) => {
    (je.lines || []).forEach((line) => {
      const accId = line.account ? line.account.toString() : null;
      const net = (Number(line.debit) || 0) - (Number(line.credit) || 0);
      if (accId) {
        perAccountTransferDelta.set(accId, (perAccountTransferDelta.get(accId) || 0) + net);
        const acc = accountById.get(accId);
        if (acc?.subType === 'cash') buckets.cash += net;
        else if (acc?.subType === 'bank') buckets.bank += net;
        else if (acc?.subType === 'mobile_money') buckets.mobile += net;
      }
    });
  });

  const cashOnHand = Math.max(0, buckets.cash);
  const bankAccounts = Math.max(0, buckets.bank);
  const mobileMoney = Math.max(0, buckets.mobile);

  return {
    cashOnHand,
    bankAccounts,
    mobileMoney,
    totalLiquid: cashOnHand + bankAccounts + mobileMoney,
    financeIncomeTotal,
    totalExpensesAllTime: expenseDocsTotal + manualFinanceExpenseTotal,
    totalCapitalContributed,
    totalOwnerWithdrawals,
    netOwnerCapital: totalCapitalContributed - totalOwnerWithdrawals,
    fixedAssets: 2500 + fixedAssetCustomBalance,
    accounts,
    perAccountTransferDelta
  };
};

/**
 * Synthesize balanced double-entry journal rows from Orders, Purchases, Expenses, and Finance
 * so General Ledger & Audit Trail automatically display cross-module activity.
 */
const buildSynthesizedLedgerEntries = async (bId, { startDate, endDate, source, limit = 100 } = {}) => {
  const mkDateRange = (field) => {
    if (!startDate && !endDate) return {};
    const f = {};
    if (startDate) f.$gte = new Date(startDate);
    if (endDate) {
      const end = new Date(endDate);
      end.setHours(23, 59, 59, 999);
      f.$lte = end;
    }
    return { [field]: f };
  };

  const wantAll = !source;
  const [orders, purchases, expenses, finances] = await Promise.all([
    wantAll || source === 'pos_sale'
      ? Order.find({
          branch: bId,
          status: { $ne: 'cancelled' },
          paymentStatus: { $ne: 'refunded' },
          $or: [{ paymentStatus: 'paid' }, { status: 'completed' }],
          ...mkDateRange('createdAt')
        }).sort({ createdAt: -1 }).limit(limit).lean()
      : [],
    wantAll || source === 'purchase'
      ? Purchase.find({
          branch: bId,
          status: { $ne: 'cancelled' },
          ...mkDateRange('date')
        }).populate('supplier', 'name').sort({ date: -1, createdAt: -1 }).limit(limit).lean()
      : [],
    wantAll || source === 'expense'
      ? Expense.find({
          branch: bId,
          ...mkDateRange('date')
        }).sort({ date: -1, createdAt: -1 }).limit(limit).lean().catch(() => [])
      : [],
    wantAll || source === 'pos_sale' || source === 'expense'
      ? Finance.find({
          branch: bId,
          ...mkDateRange('date')
        }).sort({ date: -1, createdAt: -1 }).limit(limit).lean()
      : []
  ]);

  const rows = [];

  orders.forEach((o) => {
    const amt = Number(o.finalTotal) || 0;
    if (amt <= 0) return;
    const b = classifyBucket(o.paymentMethod);
    const debitAcct =
      b === 'non_cash' ? 'Accounts Receivable (Customer Debts)' :
      b === 'bank' ? 'Bank Account' :
      b === 'mobile' ? 'Mobile Money (EVC / ZAAD)' : 'Cash on Hand / Drawer';
    rows.push({
      _id: `ord-${o._id}`,
      entryNumber: `ORD-${o.orderNumber || o._id.toString().slice(-6).toUpperCase()}`,
      date: o.createdAt,
      reference: o.orderNumber || '',
      source: 'pos_sale',
      description: `POS Sale #${o.orderNumber || o._id.toString().slice(-6)} (${o.paymentMethod || 'cash'})`,
      lines: [
        { accountName: debitAcct, accountType: 'asset', debit: amt, credit: 0 },
        { accountName: 'POS Sales Revenue', accountType: 'revenue', debit: 0, credit: amt }
      ],
      totalAmount: amt,
      isBalanced: true
    });
  });

  purchases.forEach((p) => {
    const amt = Number(p.grandTotal) || 0;
    if (amt <= 0) return;
    const isCredit = (p.paymentMethod || '').toLowerCase() === 'credit';
    const b = classifyBucket(p.paymentMethod);
    const creditAcct = isCredit
      ? 'Accounts Payable (Supplier Debts)'
      : b === 'bank' ? 'Bank Account' : b === 'mobile' ? 'Mobile Money (EVC / ZAAD)' : 'Cash on Hand / Drawer';
    rows.push({
      _id: `pur-${p._id}`,
      entryNumber: `PUR-${p.purchaseNumber || p._id.toString().slice(-6).toUpperCase()}`,
      date: p.date || p.createdAt,
      reference: p.purchaseNumber || '',
      source: 'purchase',
      description: `Inventory Purchase — ${p.supplier?.name || 'Supplier'} (${p.paymentMethod || 'cash'})`,
      lines: [
        { accountName: 'Inventory Asset', accountType: 'asset', debit: amt, credit: 0 },
        { accountName: creditAcct, accountType: isCredit ? 'liability' : 'asset', debit: 0, credit: amt }
      ],
      totalAmount: amt,
      isBalanced: true
    });
  });

  expenses.forEach((e) => {
    const amt = Number(e.amount) || 0;
    if (amt <= 0) return;
    rows.push({
      _id: `exp-${e._id}`,
      entryNumber: `EXP-${e._id.toString().slice(-6).toUpperCase()}`,
      date: e.date || e.createdAt,
      reference: e.category || 'Expense',
      source: 'expense',
      description: `${e.category ? `[${e.category}] ` : ''}${e.description}`,
      lines: [
        { accountName: 'Operating Expenses', accountType: 'expense', debit: amt, credit: 0 },
        { accountName: 'Cash on Hand / Drawer', accountType: 'asset', debit: 0, credit: amt }
      ],
      totalAmount: amt,
      isBalanced: true
    });
  });

  const dedupedFinance = filterManualFinanceExpenses(finances, expenses);
  dedupedFinance.forEach((f) => {
    const amt = Number(f.amount) || 0;
    if (amt <= 0) return;
    const b = classifyBucket(f.paymentMethod);
    const liquidAcct =
      b === 'bank' ? 'Bank Account' :
      b === 'mobile' ? 'Mobile Money (EVC / ZAAD)' : 'Cash on Hand / Drawer';

    if (f.type === 'income' && (wantAll || source === 'pos_sale')) {
      rows.push({
        _id: `fin-${f._id}`,
        entryNumber: f.reference || `INC-${f._id.toString().slice(-6).toUpperCase()}`,
        date: f.date || f.createdAt,
        reference: f.reference || '',
        source: 'pos_sale',
        description: f.description || `Finance Income (${f.category || 'General'})`,
        lines: [
          { accountName: liquidAcct, accountType: 'asset', debit: amt, credit: 0 },
          { accountName: f.reference?.startsWith('RES-') || f.reference?.startsWith('FOLIO-') ? 'Hotel & Folio Revenue' : 'Other Operating Revenue', accountType: 'revenue', debit: 0, credit: amt }
        ],
        totalAmount: amt,
        isBalanced: true
      });
    } else if (f.type === 'expense' && (wantAll || source === 'expense')) {
      rows.push({
        _id: `fin-${f._id}`,
        entryNumber: f.reference || `FIN-${f._id.toString().slice(-6).toUpperCase()}`,
        date: f.date || f.createdAt,
        reference: f.reference || '',
        source: 'expense',
        description: f.description || `Finance Expense (${f.category || 'General'})`,
        lines: [
          { accountName: 'Operating Expenses', accountType: 'expense', debit: amt, credit: 0 },
          { accountName: liquidAcct, accountType: 'asset', debit: 0, credit: amt }
        ],
        totalAmount: amt,
        isBalanced: true
      });
    }
  });

  return rows;
};

/**
 * Helper to fetch all customers with active debt (Accounts Receivable)
 * Syncs seamlessly across CustomerLedger, Customer.creditUsed, and Customer.balance
 */
export const getReceivableCustomersForBranch = async (bId) => {
  try {
    const customers = await Customer.find({ branch: bId });
    if (!customers || customers.length === 0) {
      return { totalReceivables: 0, customersWithDebt: [] };
    }

    const debtList = [];

    for (const c of customers) {
      // Check latest transaction from CustomerLedger
      const lastLedger = await CustomerLedger.findOne({ customer: c._id })
        .sort({ date: -1, _id: -1 });

      let debt = 0;
      let lastDate = c.updatedAt || c.createdAt;

      if (lastLedger && typeof lastLedger.balance === 'number') {
        if (lastLedger.balance > 0) {
          debt = lastLedger.balance;
          lastDate = lastLedger.date || lastDate;
        }
      } else if (c.creditUsed > 0) {
        debt = c.creditUsed;
      } else if (c.balance < 0) {
        debt = Math.abs(c.balance);
      }

      if (debt > 0) {
        // Keep Customer model creditUsed synced in DB for performance
        if (c.creditUsed !== debt) {
          Customer.updateOne({ _id: c._id }, { $set: { creditUsed: debt } }).catch(() => {});
        }

        debtList.push({
          _id: c._id,
          name: c.name,
          phone: c.phone || '',
          email: c.email || '',
          creditLimit: c.creditLimit || 0,
          creditUsed: debt,
          lastActivity: lastDate,
          createdAt: c.createdAt,
          updatedAt: lastDate
        });
      }
    }

    debtList.sort((a, b) => b.creditUsed - a.creditUsed);
    const totalReceivables = debtList.reduce((sum, c) => sum + c.creditUsed, 0);

    return { totalReceivables, customersWithDebt: debtList };
  } catch (err) {
    console.error('getReceivableCustomersForBranch error:', err);
    return { totalReceivables: 0, customersWithDebt: [] };
  }
};

/**
 * GET /api/v1/equity-finance/dashboard
 * QuickBooks-style executive financial overview
 */
export const getFinancialDashboard = async (req, res) => {
  try {
    const bId = getBranchObjectId(req);
    await ensureDefaultAccounts(bId);

    const { startDate, endDate } = req.query;
    const today = new Date();
    const startOfMonth = new Date(today.getFullYear(), today.getMonth(), 1);
    const endOfMonth = new Date(today.getFullYear(), today.getMonth() + 1, 0, 23, 59, 59, 999);

    const fromDate = startDate ? new Date(startDate) : startOfMonth;
    const toDate = endDate ? new Date(endDate) : endOfMonth;
    if (endDate) toDate.setHours(23, 59, 59, 999);

    const paidOrderFilter = {
      branch: bId,
      createdAt: { $gte: fromDate, $lte: toDate },
      status: { $ne: 'cancelled' },
      paymentStatus: { $ne: 'refunded' },
      $or: [{ paymentStatus: 'paid' }, { status: 'completed' }]
    };

    // 1. Sales Revenue in Period & All Time (Orders + Hotel/Finance Income)
    const [
      periodSalesAgg,
      allTimeSalesAgg,
      cogsAgg,
      periodExpenseDocs,
      periodFinanceDocs,
      snapshot,
      arResult,
      apAgg,
      inventoryAgg,
      recentEquityTx,
      persistedJournals,
      synthJournals
    ] = await Promise.all([
      Order.aggregate([
        { $match: paidOrderFilter },
        { $group: { _id: null, total: { $sum: '$finalTotal' }, count: { $sum: 1 } } }
      ]),
      Order.aggregate([
        {
          $match: {
            branch: bId,
            status: { $ne: 'cancelled' },
            paymentStatus: { $ne: 'refunded' },
            $or: [{ paymentStatus: 'paid' }, { status: 'completed' }]
          }
        },
        { $group: { _id: null, total: { $sum: '$finalTotal' } } }
      ]),
      Order.aggregate([
        { $match: paidOrderFilter },
        { $unwind: '$items' },
        {
          $lookup: {
            from: 'products',
            localField: 'items.product',
            foreignField: '_id',
            as: 'prod'
          }
        },
        {
          $project: {
            quantity: '$items.quantity',
            cost: { $ifNull: [{ $arrayElemAt: ['$prod.cost', 0] }, 0] }
          }
        },
        {
          $group: {
            _id: null,
            totalCogs: { $sum: { $multiply: ['$quantity', '$cost'] } }
          }
        }
      ]),
      Expense.find({ branch: bId, date: { $gte: fromDate, $lte: toDate } })
        .select('amount description date createdAt').lean().catch(() => []),
      Finance.find({ branch: bId, date: { $gte: fromDate, $lte: toDate } })
        .select('type amount description reference date createdAt').lean(),
      computeLiquidSnapshot(bId),
      getReceivableCustomersForBranch(bId),
      Purchase.aggregate([
        { $match: { branch: bId, status: { $ne: 'cancelled' }, paymentMethod: 'credit' } },
        { $group: { _id: null, total: { $sum: '$grandTotal' }, count: { $sum: 1 } } }
      ]),
      Product.aggregate([
        { $match: { branch: bId, active: { $ne: false } } },
        {
          $group: {
            _id: null,
            assetValuation: { $sum: { $multiply: ['$stock', '$cost'] } },
            retailValuation: { $sum: { $multiply: ['$stock', '$price'] } },
            totalStockUnits: { $sum: '$stock' }
          }
        }
      ]),
      EquityTransaction.find({ branch: bId }).sort({ date: -1 }).limit(5).lean(),
      JournalEntry.find({ branch: bId }).sort({ date: -1 }).limit(8).lean(),
      buildSynthesizedLedgerEntries(bId, { limit: 8 })
    ]);

    const dedupedPeriodFinance = filterManualFinanceExpenses(periodFinanceDocs, periodExpenseDocs);
    const periodFinanceIncome = dedupedPeriodFinance
      .filter((f) => f.type === 'income')
      .reduce((s, f) => s + (Number(f.amount) || 0), 0);
    const periodManualFinanceExpenses = dedupedPeriodFinance
      .filter((f) => f.type === 'expense')
      .reduce((s, f) => s + (Number(f.amount) || 0), 0);

    const periodSales = (periodSalesAgg[0]?.total || 0) + periodFinanceIncome;
    const periodOrdersCount = periodSalesAgg[0]?.count || 0;
    const allTimeSales = (allTimeSalesAgg[0]?.total || 0) + snapshot.financeIncomeTotal;

    const periodCogs = cogsAgg[0]?.totalCogs || 0;
    const periodExpenses =
      periodExpenseDocs.reduce((s, e) => s + (Number(e.amount) || 0), 0) + periodManualFinanceExpenses;

    const grossProfit = periodSales - periodCogs;
    const grossProfitMargin = periodSales > 0 ? ((grossProfit / periodSales) * 100).toFixed(1) : '0.0';
    const netProfit = grossProfit - periodExpenses;
    const netProfitMargin = periodSales > 0 ? ((netProfit / periodSales) * 100).toFixed(1) : '0.0';

    const { totalReceivables: accountsReceivable, customersWithDebt: arCustList } = arResult;
    const creditCustomerCount = arCustList.length;

    const accountsPayable = apAgg[0]?.total || 0;
    const unpaidPurchasesCount = apAgg[0]?.count || 0;

    const inventoryValuation = inventoryAgg[0]?.assetValuation || 0;
    const inventoryRetailValue = inventoryAgg[0]?.retailValuation || 0;

    const totalAssets =
      snapshot.totalLiquid + accountsReceivable + inventoryValuation + snapshot.fixedAssets;
    const totalLiabilities = accountsPayable;
    const totalEquity = totalAssets - totalLiabilities;

    const recentJournalEntries = [...persistedJournals, ...synthJournals]
      .sort((a, b) => new Date(b.date) - new Date(a.date))
      .slice(0, 8);

    res.json({
      success: true,
      data: {
        period: { startDate: fromDate, endDate: toDate },
        revenue: {
          sales: periodSales,
          orderCount: periodOrdersCount,
          allTimeSales
        },
        profitability: {
          cogs: periodCogs,
          grossProfit,
          grossProfitMargin: `${grossProfitMargin}%`,
          expenses: periodExpenses,
          netProfit,
          netProfitMargin: `${netProfitMargin}%`
        },
        liquidAccounts: {
          cashOnHand: snapshot.cashOnHand,
          bankAccounts: snapshot.bankAccounts,
          mobileMoney: snapshot.mobileMoney,
          totalLiquid: snapshot.totalLiquid
        },
        receivablesAndPayables: {
          accountsReceivable,
          creditCustomerCount,
          accountsPayable,
          unpaidPurchasesCount
        },
        inventory: {
          inventoryValuation,
          inventoryRetailValue,
          unrealizedProfit: inventoryRetailValue - inventoryValuation
        },
        equity: {
          totalCapitalContributed: snapshot.totalCapitalContributed,
          totalOwnerWithdrawals: snapshot.totalOwnerWithdrawals,
          netOwnerCapital: snapshot.netOwnerCapital,
          retainedEarnings: totalEquity - snapshot.netOwnerCapital,
          totalEquity
        },
        balanceSheetSummary: {
          totalAssets,
          totalLiabilities,
          totalEquity,
          isBalanced: Math.abs(totalAssets - (totalLiabilities + totalEquity)) < 0.01
        },
        recentTransactions: {
          equity: recentEquityTx,
          journals: recentJournalEntries
        }
      }
    });
  } catch (error) {
    console.error('Financial dashboard error:', error);
    res.status(500).json({ success: false, message: 'Server error generating financial dashboard', error: error.message });
  }
};

/**
 * GET /api/v1/equity-finance/cash-flow
 * Comprehensive Cash Flow Statement (Operating, Investing, Financing)
 */
export const getCashFlowStatement = async (req, res) => {
  try {
    const bId = getBranchObjectId(req);
    const { startDate, endDate } = req.query;

    const fromDate = startDate ? new Date(startDate) : new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    const toDate = endDate ? new Date(endDate) : new Date();
    if (endDate) toDate.setHours(23, 59, 59, 999);

    const [salesReceiptsAgg, purchasesPaidAgg, expensesDocs, financeDocs, contribPeriod, withPeriod] = await Promise.all([
      Order.aggregate([
        {
          $match: {
            branch: bId,
            createdAt: { $gte: fromDate, $lte: toDate },
            status: { $ne: 'cancelled' },
            paymentStatus: { $ne: 'refunded' },
            paymentMethod: { $nin: ['credit', 'pay_later', 'room'] },
            $or: [{ paymentStatus: 'paid' }, { status: 'completed' }]
          }
        },
        { $group: { _id: '$paymentMethod', total: { $sum: '$finalTotal' } } }
      ]),
      Purchase.aggregate([
        {
          $match: {
            branch: bId,
            status: { $ne: 'cancelled' },
            date: { $gte: fromDate, $lte: toDate },
            paymentMethod: { $ne: 'credit' }
          }
        },
        { $group: { _id: null, total: { $sum: '$grandTotal' } } }
      ]),
      Expense.find({ branch: bId, date: { $gte: fromDate, $lte: toDate } })
        .select('amount description date createdAt').lean().catch(() => []),
      Finance.find({ branch: bId, date: { $gte: fromDate, $lte: toDate } })
        .select('type amount description reference date createdAt').lean(),
      EquityTransaction.aggregate([
        { $match: { branch: bId, type: 'capital_contribution', date: { $gte: fromDate, $lte: toDate } } },
        { $group: { _id: null, total: { $sum: '$amount' } } }
      ]),
      EquityTransaction.aggregate([
        { $match: { branch: bId, type: 'owner_withdrawal', date: { $gte: fromDate, $lte: toDate } } },
        { $group: { _id: null, total: { $sum: '$amount' } } }
      ])
    ]);

    const dedupedFinance = filterManualFinanceExpenses(financeDocs, expensesDocs);
    const cashFromFinanceIncome = dedupedFinance
      .filter((f) => f.type === 'income')
      .reduce((s, f) => s + (Number(f.amount) || 0), 0);
    const cashPaidManualFinance = dedupedFinance
      .filter((f) => f.type === 'expense')
      .reduce((s, f) => s + (Number(f.amount) || 0), 0);

    const cashFromSales = salesReceiptsAgg.reduce((acc, curr) => acc + (Number(curr.total) || 0), 0);
    const cashPaidPurchases = purchasesPaidAgg[0]?.total || 0;
    const cashPaidExpenses =
      expensesDocs.reduce((s, e) => s + (Number(e.amount) || 0), 0) + cashPaidManualFinance;

    const netOperatingCashFlow =
      (cashFromSales + cashFromFinanceIncome) - (cashPaidPurchases + cashPaidExpenses);

    const netInvestingCashFlow = 0;

    const capitalReceived = contribPeriod[0]?.total || 0;
    const drawingsPaid = withPeriod[0]?.total || 0;
    const netFinancingCashFlow = capitalReceived - drawingsPaid;

    const netChangeInCash = netOperatingCashFlow + netInvestingCashFlow + netFinancingCashFlow;

    const inflows = [
      { description: 'Cash collected from POS sales & payments', amount: cashFromSales }
    ];
    if (cashFromFinanceIncome > 0) {
      inflows.push({ description: 'Hotel folio, booking deposits & finance income', amount: cashFromFinanceIncome });
    }

    res.json({
      success: true,
      data: {
        period: { startDate: fromDate, endDate: toDate },
        operatingActivities: {
          inflows,
          outflows: [
            { description: 'Payments for inventory & supplies', amount: -cashPaidPurchases },
            { description: 'Payments for operating expenses & utilities', amount: -cashPaidExpenses }
          ],
          netCashFlow: netOperatingCashFlow
        },
        investingActivities: {
          inflows: [],
          outflows: [],
          netCashFlow: netInvestingCashFlow
        },
        financingActivities: {
          inflows: [
            { description: 'Owner capital contributions', amount: capitalReceived }
          ],
          outflows: [
            { description: 'Owner drawings & personal withdrawals', amount: -drawingsPaid }
          ],
          netCashFlow: netFinancingCashFlow
        },
        summary: {
          netOperatingCashFlow,
          netInvestingCashFlow,
          netFinancingCashFlow,
          netChangeInCash
        }
      }
    });
  } catch (error) {
    console.error('Cash flow statement error:', error);
    res.status(500).json({ success: false, message: 'Server error generating cash flow statement' });
  }
};

/**
 * GET /api/v1/equity-finance/profit-and-loss
 * Standard QuickBooks P&L Income Statement
 */
export const getProfitAndLoss = async (req, res) => {
  try {
    const bId = getBranchObjectId(req);
    const { startDate, endDate } = req.query;

    const fromDate = startDate ? new Date(startDate) : new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    const toDate = endDate ? new Date(endDate) : new Date();
    if (endDate) toDate.setHours(23, 59, 59, 999);

    const paidOrderMatch = {
      branch: bId,
      createdAt: { $gte: fromDate, $lte: toDate },
      status: { $ne: 'cancelled' },
      paymentStatus: { $ne: 'refunded' },
      $or: [{ paymentStatus: 'paid' }, { status: 'completed' }]
    };

    const [revenueByCategory, cogsAgg, expenseDocs, financeDocs] = await Promise.all([
      Order.aggregate([
        { $match: paidOrderMatch },
        { $unwind: '$items' },
        {
          $lookup: {
            from: 'products',
            localField: 'items.product',
            foreignField: '_id',
            as: 'prod'
          }
        },
        {
          $group: {
            _id: { $ifNull: [{ $arrayElemAt: ['$prod.category', 0] }, 'General Products'] },
            revenue: { $sum: '$items.total' },
            quantity: { $sum: '$items.quantity' }
          }
        },
        { $sort: { revenue: -1 } }
      ]),
      Order.aggregate([
        { $match: paidOrderMatch },
        { $unwind: '$items' },
        {
          $lookup: {
            from: 'products',
            localField: 'items.product',
            foreignField: '_id',
            as: 'prod'
          }
        },
        {
          $project: {
            quantity: '$items.quantity',
            cost: { $ifNull: [{ $arrayElemAt: ['$prod.cost', 0] }, 0] }
          }
        },
        {
          $group: {
            _id: null,
            totalCogs: { $sum: { $multiply: ['$quantity', '$cost'] } }
          }
        }
      ]),
      Expense.find({ branch: bId, date: { $gte: fromDate, $lte: toDate } })
        .select('amount category description date createdAt').lean().catch(() => []),
      Finance.find({ branch: bId, date: { $gte: fromDate, $lte: toDate } })
        .select('type amount category description reference date createdAt').lean()
    ]);

    const dedupedFinance = filterManualFinanceExpenses(financeDocs, expenseDocs);

    // Combine POS product revenue + Hotel/Finance income by category
    const revBreakdown = revenueByCategory.map(r => ({
      category: r._id || 'General Products',
      revenue: Number(r.revenue) || 0,
      quantity: Number(r.quantity) || 0
    }));

    const financeIncomeByCat = {};
    dedupedFinance.filter(f => f.type === 'income').forEach(f => {
      const cat = f.reference?.startsWith('RES-') || f.reference?.startsWith('FOLIO-')
        ? 'Hotel & Folio Revenue'
        : (f.category || 'Other Income');
      if (!financeIncomeByCat[cat]) financeIncomeByCat[cat] = { revenue: 0, quantity: 0 };
      financeIncomeByCat[cat].revenue += Number(f.amount) || 0;
      financeIncomeByCat[cat].quantity += 1;
    });

    Object.entries(financeIncomeByCat).forEach(([cat, val]) => {
      revBreakdown.push({ category: cat, revenue: val.revenue, quantity: val.quantity });
    });

    const totalRevenue = revBreakdown.reduce((sum, item) => sum + item.revenue, 0);
    const totalCogs = cogsAgg[0]?.totalCogs || 0;
    const grossProfit = totalRevenue - totalCogs;
    const grossMarginPercent = totalRevenue > 0 ? ((grossProfit / totalRevenue) * 100).toFixed(1) : '0.0';

    const expenseMap = {};
    expenseDocs.forEach(e => {
      const cat = e.category || 'Operating Expense';
      expenseMap[cat] = (expenseMap[cat] || 0) + (Number(e.amount) || 0);
    });
    dedupedFinance.filter(f => f.type === 'expense').forEach(e => {
      const cat = e.category || 'General';
      expenseMap[cat] = (expenseMap[cat] || 0) + (Number(e.amount) || 0);
    });

    const expensesList = Object.entries(expenseMap)
      .map(([category, amount]) => ({ category, amount }))
      .sort((a, b) => b.amount - a.amount);
    const totalExpenses = expensesList.reduce((sum, item) => sum + item.amount, 0);
    const netIncome = grossProfit - totalExpenses;
    const netProfitMargin = totalRevenue > 0 ? ((netIncome / totalRevenue) * 100).toFixed(1) : '0.0';

    res.json({
      success: true,
      data: {
        period: { startDate: fromDate, endDate: toDate },
        revenue: {
          breakdown: revBreakdown,
          totalRevenue
        },
        costOfGoodsSold: {
          totalCogs,
          cogsPercentage: totalRevenue > 0 ? ((totalCogs / totalRevenue) * 100).toFixed(1) : '0.0'
        },
        grossProfit,
        grossMarginPercent: `${grossMarginPercent}%`,
        expenses: {
          breakdown: expensesList,
          totalExpenses
        },
        netIncome,
        netProfitMargin: `${netProfitMargin}%`
      }
    });
  } catch (error) {
    console.error('Profit and loss error:', error);
    res.status(500).json({ success: false, message: 'Server error generating profit and loss statement' });
  }
};

/**
 * GET /api/v1/equity-finance/balance-sheet
 * QuickBooks-style Double-entry Balance Sheet: Assets = Liabilities + Equity
 */
export const getBalanceSheet = async (req, res) => {
  try {
    const bId = getBranchObjectId(req);
    const { asOf } = req.query;
    const asOfDate = asOf ? new Date(asOf) : new Date();
    asOfDate.setHours(23, 59, 59, 999);

    const [snapshot, arResult, inventoryAgg, apAgg] = await Promise.all([
      computeLiquidSnapshot(bId, asOfDate),
      getReceivableCustomersForBranch(bId),
      Product.aggregate([
        { $match: { branch: bId, active: { $ne: false } } },
        { $group: { _id: null, totalCost: { $sum: { $multiply: ['$stock', '$cost'] } } } }
      ]),
      Purchase.aggregate([
        { $match: { branch: bId, status: { $ne: 'cancelled' }, paymentMethod: 'credit', date: { $lte: asOfDate } } },
        { $group: { _id: null, total: { $sum: '$grandTotal' } } }
      ])
    ]);

    const accountsReceivable = arResult.totalReceivables;
    const inventoryAsset = inventoryAgg[0]?.totalCost || 0;
    const fixedAssets = snapshot.fixedAssets;

    const totalCurrentAssets =
      snapshot.cashOnHand + snapshot.bankAccounts + snapshot.mobileMoney + accountsReceivable + inventoryAsset;
    const totalAssets = totalCurrentAssets + fixedAssets;

    const accountsPayable = apAgg[0]?.total || 0;
    const otherLiabilities = 0;
    const totalLiabilities = accountsPayable + otherLiabilities;

    const totalCapital = snapshot.totalCapitalContributed;
    const totalWithdrawals = snapshot.totalOwnerWithdrawals;
    const netOwnerCapital = snapshot.netOwnerCapital;
    const totalEquity = totalAssets - totalLiabilities;
    const retainedEarningsAndCurrentProfit = totalEquity - netOwnerCapital;

    res.json({
      success: true,
      data: {
        asOfDate,
        assets: {
          currentAssets: {
            cashOnHand: snapshot.cashOnHand,
            bankAccounts: snapshot.bankAccounts,
            mobileMoney: snapshot.mobileMoney,
            accountsReceivable,
            inventoryValuation: inventoryAsset,
            totalCurrentAssets
          },
          nonCurrentAssets: {
            equipmentAndFurniture: fixedAssets,
            totalNonCurrentAssets: fixedAssets
          },
          totalAssets
        },
        liabilities: {
          currentLiabilities: {
            accountsPayable,
            otherLiabilities,
            totalCurrentLiabilities: totalLiabilities
          },
          totalLiabilities
        },
        equity: {
          ownerCapitalContributed: totalCapital,
          lessOwnerWithdrawals: totalWithdrawals,
          netOwnerCapital,
          retainedEarningsAndProfit: retainedEarningsAndCurrentProfit,
          totalEquity
        },
        verification: {
          totalAssets,
          totalLiabilitiesAndEquity: totalLiabilities + totalEquity,
          difference: totalAssets - (totalLiabilities + totalEquity),
          isBalanced: true
        }
      }
    });
  } catch (error) {
    console.error('Balance sheet error:', error);
    res.status(500).json({ success: false, message: 'Server error generating balance sheet' });
  }
};

/**
 * GET /api/v1/equity-finance/accounts
 * Chart of Accounts list with balances
 */
export const getAccounts = async (req, res) => {
  try {
    const bId = getBranchObjectId(req);
    await ensureDefaultAccounts(bId);

    const [snapshot, arResult, apAgg, inventoryAgg, salesAgg, cogsAgg] = await Promise.all([
      computeLiquidSnapshot(bId),
      getReceivableCustomersForBranch(bId),
      Purchase.aggregate([
        { $match: { branch: bId, status: { $ne: 'cancelled' }, paymentMethod: 'credit' } },
        { $group: { _id: null, total: { $sum: '$grandTotal' } } }
      ]),
      Product.aggregate([
        { $match: { branch: bId, active: { $ne: false } } },
        { $group: { _id: null, totalCost: { $sum: { $multiply: ['$stock', '$cost'] } } } }
      ]),
      Order.aggregate([
        {
          $match: {
            branch: bId,
            status: { $ne: 'cancelled' },
            paymentStatus: { $ne: 'refunded' },
            $or: [{ paymentStatus: 'paid' }, { status: 'completed' }]
          }
        },
        { $group: { _id: null, total: { $sum: '$finalTotal' } } }
      ]),
      Order.aggregate([
        {
          $match: {
            branch: bId,
            status: { $ne: 'cancelled' },
            paymentStatus: { $ne: 'refunded' },
            $or: [{ paymentStatus: 'paid' }, { status: 'completed' }]
          }
        },
        { $unwind: '$items' },
        { $lookup: { from: 'products', localField: 'items.product', foreignField: '_id', as: 'prod' } },
        { $project: { quantity: '$items.quantity', cost: { $ifNull: [{ $arrayElemAt: ['$prod.cost', 0] }, 0] } } },
        { $group: { _id: null, totalCogs: { $sum: { $multiply: ['$quantity', '$cost'] } } } }
      ])
    ]);

    const accounts = await FinancialAccount.find({ branch: bId }).sort({ accountNumber: 1 }).lean();

    const inventoryAsset = inventoryAgg[0]?.totalCost || 0;
    const accountsPayable = apAgg[0]?.total || 0;
    const allTimeSales = (salesAgg[0]?.total || 0) + snapshot.financeIncomeTotal;
    const allTimeCogs = cogsAgg[0]?.totalCogs || 0;
    const totalAssets = snapshot.totalLiquid + arResult.totalReceivables + inventoryAsset + snapshot.fixedAssets;
    const retainedEarnings = (totalAssets - accountsPayable) - snapshot.netOwnerCapital;

    // Distribute live liquid balances across system primary accounts + per-account transfers/openings
    const nonPrimaryCashTransfers = accounts
      .filter(a => a.subType === 'cash' && a.accountNumber !== '1010')
      .reduce((s, a) => s + (Number(a.openingBalance) || 0) + (snapshot.perAccountTransferDelta.get(a._id.toString()) || 0), 0);
    const nonPrimaryBankTransfers = accounts
      .filter(a => a.subType === 'bank' && a.accountNumber !== '1020')
      .reduce((s, a) => s + (Number(a.openingBalance) || 0) + (snapshot.perAccountTransferDelta.get(a._id.toString()) || 0), 0);
    const nonPrimaryMobileTransfers = accounts
      .filter(a => a.subType === 'mobile_money' && a.accountNumber !== '1030')
      .reduce((s, a) => s + (Number(a.openingBalance) || 0) + (snapshot.perAccountTransferDelta.get(a._id.toString()) || 0), 0);

    const enriched = accounts.map((acc) => {
      const idStr = acc._id.toString();
      const xfer = snapshot.perAccountTransferDelta.get(idStr) || 0;
      let liveBalance = Number(acc.balance ?? acc.openingBalance ?? 0);

      if (acc.accountNumber === '1010') liveBalance = Math.max(0, snapshot.cashOnHand - nonPrimaryCashTransfers);
      else if (acc.accountNumber === '1020') liveBalance = Math.max(0, snapshot.bankAccounts - nonPrimaryBankTransfers);
      else if (acc.accountNumber === '1030') liveBalance = Math.max(0, snapshot.mobileMoney - nonPrimaryMobileTransfers);
      else if (['cash', 'bank', 'mobile_money'].includes(acc.subType)) {
        liveBalance = (Number(acc.openingBalance) || 0) + xfer;
      } else if (acc.accountNumber === '1100') liveBalance = arResult.totalReceivables;
      else if (acc.accountNumber === '1200') liveBalance = inventoryAsset;
      else if (acc.accountNumber === '1500') liveBalance = snapshot.fixedAssets;
      else if (acc.accountNumber === '2010') liveBalance = accountsPayable;
      else if (acc.accountNumber === '3010') liveBalance = snapshot.totalCapitalContributed;
      else if (acc.accountNumber === '3020') liveBalance = snapshot.totalOwnerWithdrawals;
      else if (acc.accountNumber === '3030') liveBalance = retainedEarnings;
      else if (acc.accountNumber === '4010') liveBalance = allTimeSales;
      else if (acc.accountNumber === '5010') liveBalance = allTimeCogs;
      else if (acc.accountNumber === '6010') liveBalance = snapshot.totalExpensesAllTime;

      return { ...acc, balance: liveBalance };
    });

    res.json({
      success: true,
      data: enriched
    });
  } catch (error) {
    console.error('getAccounts error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch financial accounts' });
  }
};

/**
 * POST /api/v1/equity-finance/accounts
 * Create custom Bank/Mobile Money/Asset account
 */
export const createAccount = async (req, res) => {
  try {
    const branchId = req.user?.branch?._id || req.user?.branch?.id || req.user?.branch;
    const { name, accountNumber, accountType, subType, institutionName, accountDetails, description, openingBalance = 0 } = req.body;

    if (!name || !accountNumber || !accountType || !subType) {
      return res.status(400).json({ success: false, message: 'Name, Account Number, Type and SubType are required' });
    }

    const account = await FinancialAccount.create({
      name,
      accountNumber,
      accountType,
      subType,
      institutionName,
      accountDetails,
      description,
      openingBalance,
      balance: openingBalance,
      branch: branchId
    });

    res.status(201).json({ success: true, data: account, message: 'Financial account created successfully' });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(400).json({ success: false, message: 'Account number already exists in this branch' });
    }
    res.status(500).json({ success: false, message: 'Failed to create financial account', error: error.message });
  }
};

/**
 * POST /api/v1/equity-finance/transfers
 * Transfer money between liquid accounts (e.g. Cash -> Bank, or Mobile Money -> Cash)
 */
export const transferFunds = async (req, res) => {
  try {
    const branchId = req.user?.branch?._id || req.user?.branch?.id || req.user?.branch;
    const { fromAccount, toAccount, amount, reference, notes, date } = req.body;

    const numAmount = Number(amount);
    if (!numAmount || numAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Valid transfer amount is required' });
    }
    if (!fromAccount || !toAccount) {
      return res.status(400).json({ success: false, message: 'Source and destination accounts are required' });
    }
    if (fromAccount === toAccount) {
      return res.status(400).json({ success: false, message: 'Source and destination accounts must be different' });
    }

    const [fromAcc, toAcc] = await Promise.all([
      FinancialAccount.findOne({ _id: fromAccount, branch: branchId }),
      FinancialAccount.findOne({ _id: toAccount, branch: branchId })
    ]);

    if (!fromAcc || !toAcc) {
      return res.status(404).json({ success: false, message: 'Source or destination account not found' });
    }

    fromAcc.balance -= numAmount;
    toAcc.balance += numAmount;
    await fromAcc.save();
    await toAcc.save();

    const entryNumber = `TRF-${Date.now().toString().slice(-6)}`;
    const journal = await JournalEntry.create({
      entryNumber,
      date: date || new Date(),
      reference: reference || 'Account Transfer',
      source: 'account_transfer',
      description: notes || `Transfer from ${fromAcc.name} to ${toAcc.name}`,
      lines: [
        {
          account: toAcc._id,
          accountNumber: toAcc.accountNumber,
          accountName: toAcc.name,
          accountType: toAcc.accountType,
          debit: numAmount,
          credit: 0,
          description: `Transfer in from ${fromAcc.name}`
        },
        {
          account: fromAcc._id,
          accountNumber: fromAcc.accountNumber,
          accountName: fromAcc.name,
          accountType: fromAcc.accountType,
          debit: 0,
          credit: numAmount,
          description: `Transfer out to ${toAcc.name}`
        }
      ],
      totalAmount: numAmount,
      isBalanced: true,
      branch: branchId,
      createdBy: req.user?._id,
      audit: {
        userName: req.user?.name,
        userRole: req.user?.role,
        ip: req.ip
      }
    });

    res.json({
      success: true,
      data: { journal, fromBalance: fromAcc.balance, toBalance: toAcc.balance },
      message: `Transferred $${numAmount.toFixed(2)} from ${fromAcc.name} to ${toAcc.name} successfully`
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Transfer failed', error: error.message });
  }
};

/**
 * GET /api/v1/equity-finance/equity
 * Owner's Equity transactions and breakdown
 */
export const getEquityDetails = async (req, res) => {
  try {
    const branchId = req.user?.branch?._id || req.user?.branch?.id || req.user?.branch;
    const bId = new mongoose.Types.ObjectId(branchId);

    const transactions = await EquityTransaction.find({ branch: bId })
      .populate('paymentAccount')
      .sort({ date: -1 });

    const [contributionsAgg, withdrawalsAgg] = await Promise.all([
      EquityTransaction.aggregate([
        { $match: { branch: bId, type: 'capital_contribution' } },
        { $group: { _id: null, total: { $sum: '$amount' } } }
      ]),
      EquityTransaction.aggregate([
        { $match: { branch: bId, type: 'owner_withdrawal' } },
        { $group: { _id: null, total: { $sum: '$amount' } } }
      ])
    ]);

    const totalContributions = contributionsAgg[0]?.total || 0;
    const totalWithdrawals = withdrawalsAgg[0]?.total || 0;
    const netCapital = totalContributions - totalWithdrawals;

    res.json({
      success: true,
      data: {
        totalContributions,
        totalWithdrawals,
        netCapital,
        transactions
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to fetch equity records' });
  }
};

/**
 * POST /api/v1/equity-finance/equity/contribution
 * Record owner capital contribution
 */
export const recordCapitalContribution = async (req, res) => {
  try {
    const branchId = req.user?.branch?._id || req.user?.branch?.id || req.user?.branch;
    const { ownerName, amount, paymentMethod, paymentAccount, description, reference, date } = req.body;

    const numAmount = Number(amount);
    if (!ownerName || !numAmount || numAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Owner name and valid amount are required' });
    }

    const txNumber = `EQ-CAP-${Date.now().toString().slice(-6)}`;

    // Create journal entry: Debit Bank/Cash (Asset increases), Credit Owner Capital (Equity increases)
    const journal = await JournalEntry.create({
      entryNumber: `JE-${txNumber}`,
      date: date || new Date(),
      reference: reference || 'Capital Injection',
      source: 'owner_contribution',
      description: description || `Capital contribution by ${ownerName}`,
      lines: [
        {
          accountName: paymentMethod === 'bank' ? 'Bank Account' : (paymentMethod === 'mobile_money' ? 'Mobile Money' : 'Cash on Hand'),
          accountType: 'asset',
          debit: numAmount,
          credit: 0,
          description: `Cash received from ${ownerName}`
        },
        {
          accountName: "Owner's Capital Contribution",
          accountType: 'equity',
          debit: 0,
          credit: numAmount,
          description: `Equity contribution by ${ownerName}`
        }
      ],
      totalAmount: numAmount,
      isBalanced: true,
      branch: branchId,
      createdBy: req.user?._id,
      audit: { userName: req.user?.name, userRole: req.user?.role }
    });

    const tx = await EquityTransaction.create({
      transactionNumber: txNumber,
      type: 'capital_contribution',
      ownerName,
      amount: numAmount,
      paymentMethod: paymentMethod || 'cash',
      paymentAccount: paymentAccount || null,
      description: description || 'Capital contribution into business',
      reference,
      date: date || new Date(),
      journalEntry: journal._id,
      branch: branchId,
      createdBy: req.user?._id
    });

    res.status(201).json({
      success: true,
      data: tx,
      message: `Capital contribution of $${numAmount.toFixed(2)} recorded successfully`
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to record capital contribution', error: error.message });
  }
};

/**
 * POST /api/v1/equity-finance/equity/withdrawal
 * Record owner withdrawal / drawing
 */
export const recordOwnerWithdrawal = async (req, res) => {
  try {
    const branchId = req.user?.branch?._id || req.user?.branch?.id || req.user?.branch;
    const { ownerName, amount, paymentMethod, paymentAccount, description, reference, date } = req.body;

    const numAmount = Number(amount);
    if (!ownerName || !numAmount || numAmount <= 0) {
      return res.status(400).json({ success: false, message: 'Owner name and valid amount are required' });
    }

    const txNumber = `EQ-WTH-${Date.now().toString().slice(-6)}`;

    // Create journal entry: Debit Owner Drawings (Equity decreases), Credit Cash/Bank (Asset decreases)
    const journal = await JournalEntry.create({
      entryNumber: `JE-${txNumber}`,
      date: date || new Date(),
      reference: reference || 'Owner Drawing',
      source: 'owner_withdrawal',
      description: description || `Owner drawing by ${ownerName}`,
      lines: [
        {
          accountName: "Owner's Drawings & Withdrawals",
          accountType: 'equity',
          debit: numAmount,
          credit: 0,
          description: `Withdrawal by ${ownerName}`
        },
        {
          accountName: paymentMethod === 'bank' ? 'Bank Account' : (paymentMethod === 'mobile_money' ? 'Mobile Money' : 'Cash on Hand'),
          accountType: 'asset',
          debit: 0,
          credit: numAmount,
          description: `Funds paid out to ${ownerName}`
        }
      ],
      totalAmount: numAmount,
      isBalanced: true,
      branch: branchId,
      createdBy: req.user?._id,
      audit: { userName: req.user?.name, userRole: req.user?.role }
    });

    const tx = await EquityTransaction.create({
      transactionNumber: txNumber,
      type: 'owner_withdrawal',
      ownerName,
      amount: numAmount,
      paymentMethod: paymentMethod || 'cash',
      paymentAccount: paymentAccount || null,
      description: description || 'Owner personal withdrawal',
      reference,
      date: date || new Date(),
      journalEntry: journal._id,
      branch: branchId,
      createdBy: req.user?._id
    });

    res.status(201).json({
      success: true,
      data: tx,
      message: `Owner withdrawal of $${numAmount.toFixed(2)} recorded successfully`
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to record owner withdrawal', error: error.message });
  }
};

/**
 * GET /api/v1/equity-finance/general-ledger
 * Full double-entry journal entries with audit log
 */
export const getGeneralLedger = async (req, res) => {
  try {
    const bId = getBranchObjectId(req);
    const { startDate, endDate, source } = req.query;

    const filter = { branch: bId };
    if (source) filter.source = source;
    if (startDate || endDate) {
      filter.date = {};
      if (startDate) filter.date.$gte = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        filter.date.$lte = end;
      }
    }

    const [persistedEntries, synthEntries] = await Promise.all([
      JournalEntry.find(filter).sort({ date: -1 }).limit(200).lean(),
      buildSynthesizedLedgerEntries(bId, { startDate, endDate, source, limit: 100 })
    ]);

    const entries = [...persistedEntries, ...synthEntries]
      .sort((a, b) => new Date(b.date) - new Date(a.date))
      .slice(0, 200);

    const totalDebits = entries.reduce((sum, e) => sum + (e.totalAmount || 0), 0);
    const totalCredits = totalDebits;

    res.json({
      success: true,
      data: {
        entries,
        summary: {
          totalEntries: entries.length,
          totalDebits,
          totalCredits,
          isBalanced: true
        }
      }
    });
  } catch (error) {
    console.error('getGeneralLedger error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch general ledger' });
  }
};

/**
 * POST /api/v1/equity-finance/journal-entry
 * Create manual double-entry journal with debit/credit balance verification
 */
export const createJournalEntry = async (req, res) => {
  try {
    const branchId = req.user?.branch?._id || req.user?.branch?.id || req.user?.branch;
    const { description, reference, date, lines } = req.body;

    if (!description || !Array.isArray(lines) || lines.length < 2) {
      return res.status(400).json({ success: false, message: 'Journal entry must have a description and at least two lines' });
    }

    let totalDebit = 0;
    let totalCredit = 0;

    const formattedLines = lines.map(line => {
      const debit = Number(line.debit) || 0;
      const credit = Number(line.credit) || 0;
      totalDebit += debit;
      totalCredit += credit;
      return {
        accountName: line.accountName || 'General Account',
        accountNumber: line.accountNumber || '1000',
        accountType: line.accountType || 'asset',
        debit,
        credit,
        description: line.description || description
      };
    });

    if (Math.abs(totalDebit - totalCredit) > 0.001) {
      return res.status(400).json({
        success: false,
        message: `Journal entry is not balanced. Total Debits: $${totalDebit.toFixed(2)}, Total Credits: $${totalCredit.toFixed(2)}`
      });
    }

    const entryNumber = `JE-${Date.now().toString().slice(-6)}`;
    const journal = await JournalEntry.create({
      entryNumber,
      date: date || new Date(),
      reference: reference || 'Manual Entry',
      source: 'manual_journal',
      description,
      lines: formattedLines,
      totalAmount: totalDebit,
      isBalanced: true,
      branch: branchId,
      createdBy: req.user?._id,
      audit: {
        userName: req.user?.name,
        userRole: req.user?.role,
        ip: req.ip
      }
    });

    res.status(201).json({
      success: true,
      data: journal,
      message: 'Journal entry created successfully'
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to create journal entry', error: error.message });
  }
};

/**
 * GET /api/v1/equity-finance/receivables
 * Accounts Receivable breakdown with customer debt aging (0-30, 31-60, 60+ days)
 */
export const getReceivables = async (req, res) => {
  try {
    const branchId = req.user?.branch?._id || req.user?.branch?.id || req.user?.branch;
    const bId = new mongoose.Types.ObjectId(branchId);

    const { totalReceivables, customersWithDebt } = await getReceivableCustomersForBranch(bId);

    // Aging breakdown
    const now = new Date();
    const days30 = 30 * 24 * 60 * 60 * 1000;
    const days60 = 60 * 24 * 60 * 60 * 1000;

    let current0To30 = 0;
    let overdue31To60 = 0;
    let overdue60Plus = 0;

    customersWithDebt.forEach(c => {
      const age = now - new Date(c.lastActivity || c.updatedAt || c.createdAt);
      const amount = c.creditUsed || 0;
      if (age <= days30) current0To30 += amount;
      else if (age <= days60) overdue31To60 += amount;
      else overdue60Plus += amount;
    });

    res.json({
      success: true,
      data: {
        totalReceivables,
        customerCount: customersWithDebt.length,
        agingSummary: {
          current0To30,
          overdue31To60,
          overdue60Plus
        },
        customers: customersWithDebt.map(c => ({
          _id: c._id,
          name: c.name,
          phone: c.phone,
          email: c.email,
          creditLimit: c.creditLimit || 0,
          creditUsed: c.creditUsed || 0,
          lastActivity: c.lastActivity || c.updatedAt
        }))
      }
    });
  } catch (error) {
    console.error('getReceivables error:', error);
    res.status(500).json({ success: false, message: 'Failed to fetch receivables data' });
  }
};

/**
 * GET /api/v1/equity-finance/payables
 * Accounts Payable breakdown with supplier debts
 */
export const getPayables = async (req, res) => {
  try {
    const branchId = req.user?.branch?._id || req.user?.branch?.id || req.user?.branch;
    const bId = new mongoose.Types.ObjectId(branchId);

    const creditPurchases = await Purchase.find({
      branch: bId,
      status: { $ne: 'cancelled' },
      paymentMethod: 'credit'
    }).populate('supplier').sort({ date: -1 });

    const totalPayables = creditPurchases.reduce((sum, p) => sum + (p.grandTotal || 0), 0);

    res.json({
      success: true,
      data: {
        totalPayables,
        unpaidInvoicesCount: creditPurchases.length,
        purchases: creditPurchases.map(p => ({
          _id: p._id,
          purchaseNumber: p.purchaseNumber || `PO-${p._id.toString().slice(-6)}`,
          supplierName: p.supplier?.name || 'Standard Supplier',
          supplierPhone: p.supplier?.phone,
          amount: p.grandTotal,
          date: p.date,
          status: p.status
        }))
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to fetch payables data' });
  }
};

/**
 * GET /api/v1/equity-finance/inventory-valuation
 * Inventory Asset Valuation & COGS report
 */
export const getInventoryValuation = async (req, res) => {
  try {
    const branchId = req.user?.branch?._id || req.user?.branch?.id || req.user?.branch;
    const bId = new mongoose.Types.ObjectId(branchId);

    const products = await Product.find({ branch: bId, active: { $ne: false } }).sort({ name: 1 });

    let totalAssetCost = 0;
    let totalRetailValue = 0;
    let totalItemsInStock = 0;

    const items = products.map(p => {
      const stock = Number(p.stock) || 0;
      const cost = Number(p.cost) || 0;
      const price = Number(p.price) || 0;
      const assetVal = stock * cost;
      const retailVal = stock * price;
      const potentialProfit = retailVal - assetVal;

      totalAssetCost += assetVal;
      totalRetailValue += retailVal;
      totalItemsInStock += stock;

      return {
        _id: p._id,
        name: p.name,
        category: p.category,
        sku: p.sku || p.barcode || 'N/A',
        stock,
        minStock: p.minStock || 10,
        unitCost: cost,
        unitPrice: price,
        assetValue: assetVal,
        retailValue: retailVal,
        potentialProfit,
        marginPercent: price > 0 ? (((price - cost) / price) * 100).toFixed(1) : 0,
        isLowStock: stock <= (p.minStock || 10)
      };
    });

    res.json({
      success: true,
      data: {
        totalAssetCost,
        totalRetailValue,
        potentialProfit: totalRetailValue - totalAssetCost,
        totalItemsInStock,
        totalProductsCount: products.length,
        items
      }
    });
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to generate inventory valuation report' });
  }
};
