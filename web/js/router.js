export const Router = {
  screens: {},

  init() {
    this.screens = {
      splash: document.getElementById('screen-splash'),
      signin: document.getElementById('screen-signin'),
      register: document.getElementById('screen-register'),
      otp: document.getElementById('screen-otp'),
      forgot: document.getElementById('screen-forgot'),
      'reset-password': document.getElementById('screen-reset-password'),
      pos: document.getElementById('screen-pos'),
      'sales-hub': document.getElementById('screen-sales-hub'),
      sales: document.getElementById('screen-sales'),
      products: document.getElementById('screen-products'),
      inventory: document.getElementById('screen-inventory'),
      settings: document.getElementById('screen-settings'),
    };

    window.addEventListener('popstate', (e) => {
      const v = e.state?.view || 'splash';
      this.renderView(v);
    });
  },

  navigate(viewName, pushHistory = true) {
    if (!this.screens[viewName]) {
      console.warn(`[Router] Screen "${viewName}" not found.`);
      return;
    }

    if (pushHistory) {
      try {
        history.pushState({ view: viewName }, '', `#${viewName}`);
      } catch (e) {}
    }

    this.renderView(viewName);
  },

  renderView(viewName) {
    const previous = this.current;
    this.current = viewName;
    Object.keys(this.screens).forEach((key) => {
      const el = this.screens[key];
      if (el) el.classList.add('hidden');
    });

    const activeEl = this.screens[viewName];
    if (activeEl) {
      activeEl.classList.remove('hidden');
    }

    if (window.lucide) {
      window.lucide.createIcons();
    }

    // Let overlays that live outside the router (e.g. the receipt view) dismiss themselves
    window.dispatchEvent(new CustomEvent('qs:view-changed', { detail: { view: viewName, previous } }));
  },
};
