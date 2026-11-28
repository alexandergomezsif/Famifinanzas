/**
 * =========================================================================
 * FAMIFINANZAS - MOTORES DE CÁLCULO (funciones puras, sin pantalla)
 * Se separaron de app.js para poder probarlos (ver pruebas.html).
 * Familia Gómez Rico - Desarrollado por Alex Gómez Avendaño
 * =========================================================================
 */

/**
 * Escapa texto del usuario antes de insertarlo como HTML (nombres, notas, categorías).
 * Evita que un texto con < > " ' & rompa la interfaz o ejecute código al compartir datos entre dispositivos.
 */
function esc(value) {
  return String(value === undefined || value === null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** Color seguro para usar dentro de style="" (solo #RGB / #RRGGBB / #RRGGBBAA). */
function safeColor(value, fallback = '#4F46E5') {
  return /^#[0-9a-f]{3}([0-9a-f]{3}([0-9a-f]{2})?)?$/i.test(String(value || '')) ? value : fallback;
}

/**
 * MOTOR MATEMÁTICO FINANCIERO (amortización francesa)
 */
class FinancialEngine {
  /** Convierte una tasa (%) a periódica mensual vencida en decimal. type: 'EA' | 'MV' | 'NA' */
  static convertRateToMonthly(rate, type = 'EA') {
    const r = parseFloat(rate) || 0;
    if (r <= 0) return 0;
    switch (type) {
      case 'MV': return r / 100;
      case 'NA': return (r / 12) / 100;
      case 'EA':
      default: return Math.pow(1 + (r / 100), 1 / 12) - 1;
    }
  }

  /** PMT = P * [i * (1 + i)^n] / [(1 + i)^n - 1] */
  static calculateFrenchPMT(principal, monthlyRate, totalTerms) {
    const P = parseFloat(principal) || 0;
    const i = parseFloat(monthlyRate) || 0;
    const n = parseInt(totalTerms) || 1;
    if (P <= 0 || n <= 0) return 0;
    if (i <= 0) return P / n;
    const factor = Math.pow(1 + i, n);
    const pmt = P * (i * factor) / (factor - 1);
    return isNaN(pmt) ? 0 : pmt;
  }

  /** Cuadro de amortización mes a mes. fixedPMT permite mantener la cuota original al proyectar desde un saldo. */
  static generateAmortizationSchedule(principal, monthlyRate, totalTerms, extraMonthlyPayment = 0, fixedPMT = null) {
    const P = parseFloat(principal) || 0;
    const i = parseFloat(monthlyRate) || 0;
    const n = parseInt(totalTerms) || 1;
    const extra = parseFloat(extraMonthlyPayment) || 0;
    if (P <= 0 || n <= 0) {
      return { schedule: [], totalInterestPaid: 0, totalAmountPaid: 0, totalPeriods: 0, originalPMT: 0 };
    }
    const basePMT = fixedPMT && fixedPMT > 0 ? fixedPMT : this.calculateFrenchPMT(P, i, n);
    const schedule = [];
    let balance = P, totalInterest = 0, totalPaid = 0, period = 1;
    const maxPeriods = Math.max(n + 12, 360);
    while (balance > 0.01 && period <= maxPeriods) {
      const interest = balance * i;
      let capital = Math.max(0, basePMT - interest) + extra;
      if (capital >= balance) capital = balance;
      const payment = interest + capital;
      balance = Math.max(0, balance - capital);
      totalInterest += interest;
      totalPaid += payment;
      schedule.push({ period, payment, capital, interest, balance, isExtra: extra > 0 });
      period++;
    }
    return { schedule, totalInterestPaid: totalInterest, totalAmountPaid: totalPaid, totalPeriods: schedule.length, originalPMT: basePMT };
  }

  /** Compara el plan normal con uno acelerado con abono extra mensual. */
  static simulateDebtAcceleration(principal, monthlyRate, totalTerms, extraMonthlyPayment, fixedPMT = null) {
    const base = this.generateAmortizationSchedule(principal, monthlyRate, totalTerms, 0, fixedPMT);
    const accelerated = this.generateAmortizationSchedule(principal, monthlyRate, totalTerms, extraMonthlyPayment, fixedPMT);
    return {
      base,
      accelerated,
      monthsSaved: Math.max(0, base.totalPeriods - accelerated.totalPeriods),
      interestSaved: Math.max(0, base.totalInterestPaid - accelerated.totalInterestPaid),
      totalSaved: Math.max(0, base.totalAmountPaid - accelerated.totalAmountPaid),
      extraMonthlyPayment
    };
  }

  /**
   * Estado actual de un crédito según las cuotas ya pagadas:
   * saldo de capital pendiente, cuotas restantes y cuota fija original.
   */
  static currentDebtStatus(debtDetails) {
    const dt = debtDetails || {};
    const principal = parseFloat(dt.principal) || 0;
    const term = parseInt(dt.term) || 0;
    const paid = Math.max(0, Math.min(term, parseInt(dt.paidTerms) || 0));
    const monthlyRate = this.convertRateToMonthly(dt.rate, dt.rateType);
    const pmt = this.calculateFrenchPMT(principal, monthlyRate, term || 1);
    let balance = principal;
    if (paid > 0) {
      const full = this.generateAmortizationSchedule(principal, monthlyRate, term || 1, 0);
      const row = full.schedule[paid - 1];
      balance = row ? row.balance : 0;
    }
    return { principal, term, paidTerms: paid, remainingTerms: Math.max(0, term - paid), balance, monthlyRate, pmt };
  }
}

/**
 * MOTOR DE AHORRO PROGRESIVO
 * Los aportes por persona se guardan como objeto { idPersona: monto } (antes era una lista por posición,
 * lo que cruzaba los aportes si cambiaba el orden o la cantidad de integrantes).
 */
class SavingsEngine {
  static calculateIncomeRatios(people) {
    const total = people.reduce((s, p) => s + (parseFloat(p.income) || 0), 0);
    if (total === 0) return people.map(() => (people.length ? 1 / people.length : 0));
    return people.map(p => (parseFloat(p.income) || 0) / total);
  }

  static generateMonthRange(startMonth, endMonth) {
    const months = [];
    const [sy, sm] = startMonth.split('-').map(Number);
    const [ey, em] = endMonth.split('-').map(Number);
    let y = sy, m = sm;
    while (y < ey || (y === ey && m <= em)) {
      months.push(`${y}-${String(m).padStart(2, '0')}`);
      m++;
      if (m > 12) { m = 1; y++; }
    }
    return months;
  }

  static calculateArithmeticIncrement(goal, n, firstPayment) {
    if (n <= 1) return 0;
    return (2 * goal / n - 2 * firstPayment) / (n - 1);
  }

  /** Reparte una cuota entre las personas. Devuelve { idPersona: monto } y la suma es exactamente round(quota). */
  static splitContribution(quota, people, targetType = 'shared') {
    const out = {};
    const total = Math.round(quota);
    if (targetType !== 'shared') {
      people.forEach(p => { out[p.id] = p.id === targetType ? total : 0; });
      return out;
    }
    const ratios = this.calculateIncomeRatios(people);
    let acc = 0;
    people.forEach((p, i) => {
      if (i === people.length - 1) out[p.id] = total - acc;
      else { const v = Math.round(quota * ratios[i]); out[p.id] = v; acc += v; }
    });
    return out;
  }

  static generatePlan(goal, months, method, firstPayment, people, targetType = 'shared') {
    const n = months.length;
    if (n === 0 || goal <= 0) return { schedule: [], valid: false, error: 'Parámetros inválidos.' };
    let amounts = [];
    if (method === 'arithmetic_inc' || method === 'arithmetic_dec') {
      const A = parseFloat(firstPayment) || 0;
      const d = this.calculateArithmeticIncrement(goal, n, A);
      if (method === 'arithmetic_inc' && d < 0) {
        return { schedule: [], valid: false, error: `Plan inviable: El ahorro inicial ($${this.formatCOP(A)}) ya supera la cuota uniforme necesaria para la meta. Reduzca el ahorro inicial o aumente la meta.` };
      }
      if (method === 'arithmetic_dec' && d > 0) {
        return { schedule: [], valid: false, error: 'Para un plan decreciente, el ahorro inicial debe ser mayor que la cuota promedio. Aumente el ahorro inicial.' };
      }
      amounts = Array.from({ length: n }, (_, k) => A + k * d);
      if (amounts.some(a => a < 0)) {
        return { schedule: [], valid: false, error: 'El plan genera cuotas negativas con estos parámetros. Ajuste el ahorro inicial.' };
      }
    } else {
      amounts = Array(n).fill(goal / n);
    }
    // Redondeo a pesos con el ajuste en el último mes para que el total sea exacto
    const planned = amounts.map(a => Math.round(a));
    planned[n - 1] += Math.round(goal) - planned.reduce((s, a) => s + a, 0);

    let accumulated = 0;
    const schedule = months.map((month, i) => {
      accumulated += planned[i];
      return {
        month,
        planned: planned[i],
        contributions: this.splitContribution(planned[i], people, targetType),
        accumulated,
        real: 0,
        realNotes: ''
      };
    });
    return { schedule, valid: true, error: null };
  }

  static formatCOP(value) {
    return Math.round(value).toLocaleString('es-CO', { maximumFractionDigits: 0 });
  }
}

/**
 * Utilidades de meses, obligaciones, ingresos y liquidación entre integrantes.
 */
const FamiCore = {
  NEEDS_DEFAULT: ['Vivienda', 'Servicios Públicos', 'Alimentación y Mercado', 'Salud y Medicina', 'Transporte', 'Seguros', 'Educación'],
  CATEGORIES: ['Vivienda', 'Servicios Públicos', 'Alimentación y Mercado', 'Transporte', 'Salud y Medicina', 'Educación',
    'Entretenimiento', 'Seguros', 'Pago de Deuda', 'Ahorro e Inversión', 'Varios'],

  isMonth(m) { return typeof m === 'string' && /^\d{4}-\d{2}$/.test(m); },

  todayMonth(d = new Date()) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  },

  todayDate(d = new Date()) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  },

  addMonths(month, n) {
    const [y, m] = month.split('-').map(Number);
    const d = new Date(y, m - 1 + n, 1);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  },

  daysInMonth(month) {
    const [y, m] = month.split('-').map(Number);
    return new Date(y, m, 0).getDate();
  },

  /** ¿La obligación cuenta en ese mes? (desde su mes de inicio y hasta el mes en que finalizó) */
  isObligationActiveInMonth(ob, month) {
    if (!ob) return false;
    if (ob.startMonth && month < ob.startMonth) return false;
    if (ob.status === 'finished') {
      const end = ob.finishedDate ? String(ob.finishedDate).slice(0, 7) : null;
      if (!end || month > end) return false;
    }
    return true;
  },

  /** Pago pendiente generado automáticamente y nunca tocado por nadie (se puede quitar sin perder información). */
  isUntouchedPending(p) {
    return p && p.status === 'pending' && !p.date && !p.notes && !p.attachment;
  },

  /**
   * Mes de inicio para obligaciones antiguas que no lo tenían: el primer mes con un pago realizado.
   * Si nunca se ha pagado, el pendiente más antiguo de los últimos 2 meses; si no, el mes actual.
   */
  inferStartMonth(obId, payments, today, timing = 'anticipado') {
    let firstPaid = null, firstPending = null;
    const limit = this.addMonths(today, -2);
    Object.keys(payments || {}).forEach(m => {
      (payments[m] || []).forEach(p => {
        if (!p || p.obligationId !== obId) return;
        if (p.status === 'paid' || !this.isUntouchedPending(p)) { if (!firstPaid || m < firstPaid) firstPaid = m; }
        else if (m >= limit && (!firstPending || m < firstPending)) firstPending = m;
      });
    });
    // "Mes vencido": en el mes actual se paga la cuenta del mes anterior
    return firstPaid || firstPending || (timing === 'vencido' ? this.addMonths(today, -1) : today);
  },

  /** Ingreso base de una persona en un mes, según su historial de cambios de ingreso. */
  incomeForMonth(person, month) {
    const hist = Array.isArray(person && person.incomeHistory) ? person.incomeHistory.slice().sort((a, b) => (a.from < b.from ? -1 : 1)) : [];
    if (!hist.length || !month) return parseFloat(person && person.income) || 0;
    let val = parseFloat(hist[0].amount) || 0;
    hist.forEach(h => { if (h.from <= month) val = parseFloat(h.amount) || 0; });
    return val;
  },

  /** Porcentaje de participación (0..1) de cada persona en un mes. */
  ratiosForMonth(people, month) {
    const incomes = people.map(p => this.incomeForMonth(p, month));
    const total = incomes.reduce((s, v) => s + v, 0);
    const out = {};
    people.forEach((p, i) => { out[p.id] = total > 0 ? incomes[i] / total : (people.length ? 1 / people.length : 0); });
    return out;
  },

  /**
   * Liquidación del mes: cuánto le correspondía pagar a cada persona y cuánto pagó realmente.
   * - Obligación compartida: le corresponde según su % de ingresos. Individual: al responsable.
   * - Gasto variable compartido: igual que una obligación compartida; personal: a quien lo pagó.
   * Devuelve el balance por persona (positivo = puso de más) y las transferencias mínimas para quedar a paz y salvo.
   */
  computeSettlement(people, obligations, monthPayments, monthExpenses, ratios) {
    const res = {};
    people.forEach(p => { res[p.id] = { id: p.id, name: p.name, share: 0, paid: 0, balance: 0 }; });
    const ids = people.map(p => p.id);
    const addShared = (amount) => ids.forEach(id => { res[id].share += amount * (ratios[id] || 0); });
    const obMap = {};
    (obligations || []).forEach(o => { obMap[o.id] = o; });

    (monthPayments || []).forEach(pay => {
      if (!pay || pay.status !== 'paid') return;
      const ob = obMap[pay.obligationId];
      if (!ob) return;
      const amt = parseFloat(pay.amount) || 0;
      const payer = res[pay.paidBy] ? pay.paidBy : (res[ob.responsible] ? ob.responsible : null);
      if (!payer) return; // sin pagador conocido no se puede atribuir
      res[payer].paid += amt;
      if (res[ob.responsible]) res[ob.responsible].share += amt;
      else addShared(amt);
    });

    (monthExpenses || []).forEach(ex => {
      if (!ex) return;
      const amt = parseFloat(ex.amount) || 0;
      if (!res[ex.paidBy]) return;
      res[ex.paidBy].paid += amt;
      if (ex.shared === false) res[ex.paidBy].share += amt;
      else addShared(amt);
    });

    const list = Object.values(res).map(r => Object.assign(r, {
      share: Math.round(r.share), paid: Math.round(r.paid), balance: Math.round(r.paid - r.share)
    }));

    // Transferencias: los que deben le pagan a los que pusieron de más
    const debtors = list.filter(r => r.balance < -1).map(r => ({ id: r.id, name: r.name, amt: -r.balance })).sort((a, b) => b.amt - a.amt);
    const creditors = list.filter(r => r.balance > 1).map(r => ({ id: r.id, name: r.name, amt: r.balance })).sort((a, b) => b.amt - a.amt);
    const transfers = [];
    let i = 0, j = 0;
    while (i < debtors.length && j < creditors.length) {
      const x = Math.min(debtors[i].amt, creditors[j].amt);
      if (x >= 1) transfers.push({ from: debtors[i].id, fromName: debtors[i].name, to: creditors[j].id, toName: creditors[j].name, amount: Math.round(x) });
      debtors[i].amt -= x;
      creditors[j].amt -= x;
      if (debtors[i].amt < 1) i++;
      if (creditors[j].amt < 1) j++;
    }
    return { people: list, transfers };
  },

  /** Días que faltan para el vencimiento (negativo = vencido). null si la obligación no tiene día de pago. */
  daysUntilDue(dueDay, month, today = new Date()) {
    const d = parseInt(dueDay);
    if (!d || !this.isMonth(month)) return null;
    const [y, m] = month.split('-').map(Number);
    const day = Math.min(d, this.daysInMonth(month));
    const due = new Date(y, m - 1, day);
    const t = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    return Math.round((due - t) / 86400000);
  },

  /** Texto CSV con separador ; (Excel en español) y BOM para que abra con tildes. */
  toCSV(rows) {
    const cell = v => {
      const s = v === undefined || v === null ? '' : String(v);
      return /[;"\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    return '﻿' + rows.map(r => r.map(cell).join(';')).join('\r\n');
  }
};

if (typeof window !== 'undefined') {
  window.FamiCore = FamiCore;
  window.FinancialEngine = FinancialEngine;
  window.SavingsEngine = SavingsEngine;
}
