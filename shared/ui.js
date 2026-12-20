(function () {
  const collator = new Intl.Collator('zh-Hans-CN', { numeric: true, sensitivity: 'base' });

  function escapeHtml(value) {
    return String(value == null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function trailingNumber(text) {
    const m = String(text || '').match(/(\d+)\s*$/);
    return m ? parseInt(m[1], 10) : 0;
  }

  function defaultComparator(a, b) {
    const ta = a.title || a.name || '';
    const tb = b.title || b.name || '';
    const c = collator.compare(ta, tb);
    if (c !== 0) return c;
    if (ta.length !== tb.length) return ta.length - tb.length;
    return trailingNumber(ta) - trailingNumber(tb);
  }

  function searchScore(text, query) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return 0;
    const t = String(text || '').toLowerCase();
    let score = 0;
    const seen = new Set();
    for (const ch of q) {
      if (seen.has(ch)) continue;
      seen.add(ch);
      if (t.includes(ch)) score += 10;
    }
    if (t.includes(q)) score += 120;
    return score;
  }

  function search(items, query, fields) {
    if (!query || !query.trim()) return items;
    const keys = fields || ['title'];
    return items
      .map((item) => {
        const pool = keys.map((k) => item[k] || '').join(' ');
        return { item, score: searchScore(pool, query) };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.item);
  }

  function formatTime(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = Math.floor(sec % 60);
    const pad = (n) => String(n).padStart(2, '0');
    return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }

  function formatDate(ms) {
    if (!ms) return '';
    const d = new Date(ms);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function mediaUrl(filePath) {
    const parts = String(filePath || '').replace(/\\/g, '/').split('/');
    return 'file:///' + parts.map((seg, i) => (i === 0 ? seg : encodeURIComponent(seg))).join('/');
  }

  function uid(str) {
    let h = 2166136261;
    const s = String(str || '');
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0).toString(16).padStart(8, '0');
  }

  function debounce(fn, wait) {
    let timer = null;
    return function () {
      const args = arguments;
      clearTimeout(timer);
      timer = setTimeout(() => fn.apply(this, args), wait || 200);
    };
  }

  function setupTopNav() {
    if (document.querySelector('.topnav')) return;
    const sidebar = document.querySelector('.sidebar');
    const toolbar = document.querySelector('.toolbar');
    if (!sidebar || !toolbar) return;
    const bar = document.createElement('div');
    bar.className = 'topnav';
    Array.from(sidebar.querySelectorAll('.nav-item')).forEach((item) => bar.appendChild(item));
    toolbar.insertBefore(bar, toolbar.firstChild);
    sidebar.remove();
  }

  function toast(message) {
    document.querySelectorAll('.toast').forEach((n) => n.remove());
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = message;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2200);
  }

  function modal(title, bodyHtml, options) {
    return new Promise((resolve) => {
      const opts = options || {};
      const backdrop = document.createElement('div');
      backdrop.className = 'dialog-backdrop';
      const buttons = (opts.buttons || [
        { value: 'cancel', text: '取消' },
        { value: 'ok', text: '确定', primary: true }
      ]).map((b) => `<button class="btn ${b.primary ? 'primary' : ''}" data-value="${escapeHtml(b.value)}">${escapeHtml(b.text)}</button>`).join('');
      backdrop.innerHTML = `<div class="dialog"><h2>${escapeHtml(title)}</h2><div class="dialog-body">${bodyHtml}</div><div class="dialog-actions">${buttons}</div></div>`;
      document.body.appendChild(backdrop);
      const done = (value) => {
        backdrop.remove();
        resolve(value);
      };
      backdrop.querySelectorAll('.dialog-actions button').forEach((btn) => {
        btn.addEventListener('click', () => done(btn.dataset.value));
      });
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop && opts.dismissible !== false) done('cancel');
      });
      const first = backdrop.querySelector('input, textarea, select');
      if (first) setTimeout(() => first.focus(), 30);
      if (opts.onMount) opts.onMount(backdrop, done);
    });
  }

  function confirm(title, message) {
    return modal(title, `<div class="small muted">${escapeHtml(message)}</div>`, {
      buttons: [{ value: 'cancel', text: '取消' }, { value: 'ok', text: '确定', primary: true }]
    }).then((v) => v === 'ok');
  }

  window.ui = {
    escapeHtml, defaultComparator, searchScore, search, formatTime, formatDate,
    mediaUrl, uid, debounce, setupTopNav, toast, modal, confirm, collator
  };
})();
