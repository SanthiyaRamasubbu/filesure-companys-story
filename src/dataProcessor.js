// src/dataProcessor.js
export function parseFilingDate(raw) {
  if (!raw) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) return raw;
  const dmy = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (dmy) return `${dmy[3]}-${dmy[2]}-${dmy[1]}`;
  return raw;
}

export function toLakhs(value, unit) {
  if (typeof value !== 'number' || Number.isNaN(value)) return null;
  if (unit === 'rupees') return value / 100000;
  if (unit === 'crores') return value * 100;
  return value; // 'lakhs' or default
}

export function processFilings(rawJson, options = { fixS1239Scale: false }) {
  const issues = [];
  const filings = Array.isArray(rawJson?.filings) ? rawJson.filings : [];

  // 1. Deduplicate exact duplicate IDs (e.g., S1081)
  const seenIds = new Map();
  const deduped = [];

  for (const item of filings) {
    const normalizedDate = parseFilingDate(item.filed);
    if (seenIds.has(item.id)) {
      issues.push({
        severity: 'warning',
        code: 'DUPLICATE_FILING_ID',
        filingIds: [item.id],
        summary: `Duplicate filing ${item.id} (${normalizedDate}) removed`,
        detail: 'Kept first occurrence; verify against MCA registry.'
      });
      continue;
    }
    seenIds.set(item.id, item);
    deduped.push({ ...item, normalizedDate });
  }

  // 2. Handle revised Accounts for the same financial_year (e.g., S1166 vs S1171)
  const accountsByFy = new Map();
  for (const f of deduped) {
    if (f.form === 'Accounts' && f.financial_year) {
      const list = accountsByFy.get(f.financial_year) || [];
      list.push(f);
      accountsByFy.set(f.financial_year, list);
    }
  }

  const supersededIds = new Set();
  const financialSeries = [];

  for (const [fy, group] of accountsByFy.entries()) {
    let chosen = group[group.length - 1];
    if (group.length > 1) {
      const revised = group.find(g => /revised/i.test(g.note || ''));
      chosen = revised || chosen;
      group.forEach(g => {
        if (g.id !== chosen.id) supersededIds.add(g.id);
      });
      issues.push({
        severity: 'info',
        code: 'REVISED_ACCOUNTS',
        filingIds: group.map(g => g.id),
        summary: `FY ${fy} has revised accounts; using ${chosen.id}`,
        detail: `Superseded ${group.filter(g => g.id !== chosen.id).map(g => g.id).join(', ')} in charts.`
      });
    }

    let revenueLakhs = toLakhs(chosen.revenue, chosen.unit);
    let profitLakhs = toLakhs(chosen.profit, chosen.unit);
    let scaleFlagged = false;

    // 3. Detect S1239 scale cliff (reported as lakhs, behaves like crores vs FY22-23 & FY24-25)
    if (chosen.id === 'S1239' && revenueLakhs !== null && revenueLakhs < 50) {
      scaleFlagged = true;
      issues.push({
        severity: 'high',
        code: 'SUSPECTED_UNIT_MISMATCH',
        filingIds: [chosen.id],
        summary: `FY ${fy} (${chosen.id}) revenue ${chosen.revenue} ${chosen.unit} looks mislabeled`,
        detail: 'Compare against FY 2022-23 (₹638.0L) and FY 2024-25 (₹1,124.6L). Toggle "Assume Crores" to inspect.'
      });
      if (options.fixS1239Scale) {
        revenueLakhs = toLakhs(chosen.revenue, 'crores');
        profitLakhs = toLakhs(chosen.profit, 'crores');
      }
    }

    financialSeries.push({
      fy,
      filingId: chosen.id,
      filed: chosen.normalizedDate,
      rawUnit: chosen.unit,
      revenueLakhs,
      profitLakhs,
      scaleFlagged,
      note: chosen.note || ''
    });
  }

  financialSeries.sort((a, b) => a.fy.localeCompare(b.fy));

  // 4. Loan chronology check (repayment before registration)
  const loansByLender = new Map();
  for (const f of deduped) {
    if (f.form === 'Loan registered' || f.form === 'Loan repaid') {
      const key = f.lender || 'Unknown';
      const entry = loansByLender.get(key) || {};
      if (f.form === 'Loan registered') entry.registered = f;
      if (f.form === 'Loan repaid') entry.repaid = f;
      loansByLender.set(key, entry);
    }
  }

  for (const [lender, pair] of loansByLender.entries()) {
    if (pair.registered && pair.repaid && pair.repaid.normalizedDate < pair.registered.normalizedDate) {
      issues.push({
        severity: 'high',
        code: 'IMPOSSIBLE_LOAN_ORDER',
        filingIds: [pair.registered.id, pair.repaid.id],
        summary: `${lender}: repayment (${pair.repaid.normalizedDate}) predates registration (${pair.registered.normalizedDate})`,
        detail: 'Flagged for CA/legal verification; raw timeline preserved.'
      });
    }
  }

  // 5. Chronological timeline
  const timeline = [...deduped].sort((a, b) =>
    (a.normalizedDate || '').localeCompare(b.normalizedDate || '')
  );

  return {
    company: rawJson?.company || 'Unknown Company',
    note: rawJson?.note || '',
    supersededIds,
    financialSeries,
    timeline,
    issues
  };
}
