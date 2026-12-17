import { supabase } from './auth.js';
import { IDB } from './idb.js';
import { Currency } from './currency.js';
import { Prefs } from './prefs.js';
import { Charges } from './charges.js';

export const Cart = {
  items: [],
  selectedCustomer: null,
  ticketDiscount: 0,
  activeShopId: null,

  init(shopId) {
    this.activeShopId = shopId;
    this.items = [];
    this.selectedCustomer = null;
    this.ticketDiscount = 0;
    this.notifyUpdate();
  },

  // attach (or, with null, remove) the customer of the current ticket
  setCustomer(customer) {
    this.selectedCustomer = customer || null;
    this.notifyUpdate();
  },

  addItem(product, quantity = 1, customPrice = null, discountVal = 0, discountType = 'pct', remark = '') {
    // No open shift => nothing can be sold (the database enforces this too)
    if (window.__qsBillingBlocked) {           // subscription over / suspended (Developer dashboard): no NEW sales
      window.dispatchEvent(new CustomEvent('qs:billing-blocked'));
      return false;
    }
    if (window.__qsSalesBlocked) {
      window.dispatchEvent(new CustomEvent('qs:need-shift'));
      return false;
    }

    // Resolve price gracefully across schema variations
    const rawPrice = customPrice !== null && customPrice !== undefined && customPrice !== '' 
      ? customPrice 
      : (product.retail_price ?? product.price ?? 0);
    const unitPrice = Math.max(0, parseFloat(rawPrice) || 0);
    const qty = Math.max(0.01, parseFloat(quantity) || 1);

    // Calculate line item discount
    let discountAmount = 0;
    if (discountType === 'pct') {
      discountAmount = (unitPrice * qty) * (Math.min(100, Math.max(0, parseFloat(discountVal) || 0)) / 100);
    } else {
      discountAmount = Math.min(unitPrice * qty, Math.max(0, parseFloat(discountVal) || 0));
    }

    const lineTotal = Math.max(0, (unitPrice * qty) - discountAmount);

    const existingIndex = Prefs.get().cartLayout === 'lines' ? -1 : this.items.findIndex(
      (i) => i.id === product.id && i.unitPrice === unitPrice && i.remark === remark
    );

    if (existingIndex > -1) {
      this.items[existingIndex].quantity += qty;
      this.items[existingIndex].discountAmount += discountAmount;
      this.items[existingIndex].total = Math.max(
        0,
        (this.items[existingIndex].quantity * unitPrice) - this.items[existingIndex].discountAmount
      );
    } else {
      this.items.push({
        id: product.id,
        name: product.name || 'Unnamed Item',
        quantity: qty,
        unitPrice: unitPrice,
        costPrice: parseFloat(product.cost_price || 0),
        taxRate: parseFloat(product.tax_rate || 0),
        discountAmount: discountAmount,
        total: lineTotal,
        remark: remark,
      });
    }

    this.notifyUpdate();
  },

  // replace one line with what was entered on the item screen (quantity, price, discount, remark)
  updateLine(index, quantity, price, discountVal, discountType, remark) {
    const it = this.items[index];
    if (!it) return;
    const qty = Math.max(0.01, parseFloat(quantity) || 1);
    const unit = Math.max(0, parseFloat(price) || 0);
    const raw = Math.max(0, parseFloat(discountVal) || 0);
    const discount = discountType === 'pct' ? (unit * qty) * (Math.min(100, raw) / 100) : Math.min(unit * qty, raw);
    it.quantity = qty;
    it.unitPrice = unit;
    it.discountAmount = discount;
    it.remark = remark || '';
    it.total = Math.max(0, unit * qty - discount);
    this.notifyUpdate();
  },

  // change the quantity of one line of the ticket (its discount scales with it)
  setQuantity(index, quantity) {
    const it = this.items[index];
    if (!it) return;
    const qty = Math.max(0.01, parseFloat(quantity) || 1);
    it.discountAmount = it.quantity ? it.discountAmount * (qty / it.quantity) : 0;
    it.quantity = qty;
    it.total = Math.max(0, it.unitPrice * qty - it.discountAmount);
    this.notifyUpdate();
  },

  // remove one line (logged like a cleared ticket, for the audit trail)
  async removeItem(index) {
    const it = this.items[index];
    if (!it) return;
    this.items.splice(index, 1);
    this.notifyUpdate();
    if (!this.activeShopId) return;
    const log = {
      id: crypto.randomUUID(), shop_id: this.activeShopId, product_id: it.id, product_name: it.name,
      quantity: it.quantity, unit_price: it.unitPrice, reason: 'Mobile terminal item removed from ticket', created_at: new Date().toISOString(),
    };
    try {
      if (navigator.onLine && supabase) {
        const { error } = await supabase.from('cart_discard_logs').insert([log]);
        if (error) throw error;
      } else {
        await IDB.queueOutbox('CART_DISCARD', log);
      }
    } catch (e) {
      await IDB.queueOutbox('CART_DISCARD', log);
    }
  },

  setTicketDiscount(amount) {
    this.ticketDiscount = Math.max(0, parseFloat(amount) || 0);
    this.notifyUpdate();
  },

  async clearTicket(audit = true) {
    if (!this.items.length) return;

    if (audit && this.activeShopId) {
      const logs = this.items.map((item) => ({
        id: crypto.randomUUID(),
        shop_id: this.activeShopId,
        product_id: item.id,
        product_name: item.name,
        quantity: item.quantity,
        unit_price: item.unitPrice,
        reason: 'Mobile terminal ticket cleared by user',
        created_at: new Date().toISOString()
      }));

      try {
        if (navigator.onLine && supabase) {
          const { error } = await supabase.from('cart_discard_logs').insert(logs);
          if (error) throw error;
        } else {
          for (const log of logs) {
            await IDB.queueOutbox('CART_DISCARD', log);
          }
        }
      } catch (err) {
        console.warn('[Cart] Online discard logging failed, queued locally:', err);
        for (const log of logs) {
          await IDB.queueOutbox('CART_DISCARD', log);
        }
      }
    }

    this.items = [];
    this.selectedCustomer = null;
    this.ticketDiscount = 0;
    Charges.reset();
    this.notifyUpdate();
  },

  getTotals() {
    let subtotal = 0;
    let totalLineDiscount = 0;
    let taxAmount = 0;

    this.items.forEach((item) => {
      subtotal += item.unitPrice * item.quantity;
      totalLineDiscount += item.discountAmount;
      taxAmount += item.total * (item.taxRate / 100);
    });

    const ch = Charges.compute({ subtotal, discount: totalLineDiscount + this.ticketDiscount, tax: taxAmount });
    taxAmount += ch.tax;
    const grandTotal = Math.max(0, subtotal - totalLineDiscount - this.ticketDiscount + taxAmount + ch.amount);

    return {
      subtotal,
      discountAmount: totalLineDiscount + this.ticketDiscount,
      taxAmount,
      chargeAmount: ch.amount,
      chargeLines: ch.lines,
      grandTotal,
      itemCount: this.items.reduce((acc, curr) => acc + curr.quantity, 0),
    };
  },

  notifyUpdate() {
    const totals = this.getTotals();
    const chargeLabel = document.getElementById('lbl-charge-amount');
    if (chargeLabel) {
      chargeLabel.textContent = Currency.fmt(totals.grandTotal);
    }

    window.dispatchEvent(new CustomEvent('cart-updated', {
      detail: {
        items: this.items,
        totals,
        customer: this.selectedCustomer
      }
    }));
  },
};