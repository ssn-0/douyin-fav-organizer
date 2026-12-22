// 最小的 DOM 构建与弹窗/提示工具，无第三方依赖。

export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  let deferredValue;
  if (attrs) {
    for (const key of Object.keys(attrs)) {
      const value = attrs[key];
      if (key === 'class') {
        if (value) el.className = value;
        continue;
      }
      if (key === 'text') {
        el.textContent = value == null ? '' : String(value);
        continue;
      }
      if (key === 'on') {
        const handlers = value || {};
        for (const ev of Object.keys(handlers)) el.addEventListener(ev, handlers[ev]);
        continue;
      }
      if (key === 'dataset') {
        const data = value || {};
        for (const dk of Object.keys(data)) el.dataset[dk] = data[dk] == null ? '' : String(data[dk]);
        continue;
      }
      if (key === 'value' && tag === 'select') {
        deferredValue = value;
        continue;
      }
      if (key === 'value' && (tag === 'input' || tag === 'textarea' || tag === 'option')) {
        el.value = value == null ? '' : String(value);
        continue;
      }
      if (key === 'checked' || key === 'disabled' || key === 'hidden' || key === 'selected' || key === 'readOnly') {
        el[key] = !!value;
        continue;
      }
      if (key === 'style' && typeof value === 'string') {
        el.style.cssText = value;
        continue;
      }
      if (value === null || value === undefined || value === false) continue;
      if (value === true) {
        el.setAttribute(key, '');
      } else {
        el.setAttribute(key, String(value));
      }
    }
  }
  appendChildren(el, children);
  if (deferredValue !== undefined) el.value = deferredValue == null ? '' : String(deferredValue);
  return el;
}

function appendChildren(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function clearEl(el) {
  while (el && el.firstChild) el.removeChild(el.firstChild);
}

function modalRoot() {
  return document.getElementById('modal-root');
}

export function showModal({ title, body, actions = [], wide = false }) {
  return new Promise((resolve) => {
    const root = modalRoot();
    if (!root) { resolve(null); return; }
    clearEl(root);
    const onKey = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        close(null);
      }
    };
    const close = (val) => {
      clearEl(root);
      document.removeEventListener('keydown', onKey, true);
      resolve(val);
    };
    document.addEventListener('keydown', onKey, true);
    const buttons = actions.map((a) => h('button', {
      class: 'btn ' + (a.kind || 'ghost'),
      type: 'button',
      text: a.label,
      on: {
        click: () => {
          if (a.onClick) {
            const r = a.onClick();
            if (r === false) return;
          }
          close(a.value !== undefined ? a.value : a.label);
        }
      }
    }));
    const bodyEl = typeof body === 'string' ? h('p', { class: 'modal-text', text: body }) : body;
    const box = h('div', { class: 'modal' + (wide ? ' wide' : ''), role: 'dialog', 'aria-modal': 'true' },
      h('div', { class: 'modal-title', text: title || '' }),
      h('div', { class: 'modal-body' }, bodyEl),
      h('div', { class: 'modal-actions' }, buttons)
    );
    const overlay = h('div', {
      class: 'overlay',
      on: { mousedown: (e) => { if (e.target === overlay) close(null); } }
    }, box);
    root.appendChild(overlay);
    const focusable = box.querySelector('input, select, textarea, button');
    if (focusable) setTimeout(() => { try { focusable.focus(); } catch (err) { /* ignore */ } }, 30);
  });
}

export async function confirmModal({ title, message, confirmText = '确认', cancelText = '取消', danger = false, body = null }) {
  const content = body || h('p', { class: 'modal-text', text: message || '' });
  const res = await showModal({
    title: title || '请确认',
    body: content,
    wide: !!body,
    actions: [
      { label: cancelText, value: false, kind: 'ghost' },
      { label: confirmText, value: true, kind: danger ? 'danger' : 'primary' }
    ]
  });
  return res === true;
}

export async function promptModal({ title, label = '', placeholder = '', value = '', hint = '', confirmText = '确定', maxLength = 20, validate = null }) {
  let inputEl;
  let errEl;
  let validated = null;
  const field = h('div', { class: 'field' },
    label ? h('label', { class: 'field-label', text: label }) : null,
    inputEl = h('input', {
      class: 'input', type: 'text', placeholder: placeholder, value: value || '',
      maxlength: String(maxLength), autocomplete: 'off', spellcheck: 'false'
    }),
    hint ? h('div', { class: 'field-hint', text: hint }) : null,
    errEl = h('div', { class: 'field-error' })
  );
  inputEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      const modal = inputEl.closest('.modal');
      const primary = modal ? modal.querySelector('.modal-actions .btn.primary') : null;
      if (primary) primary.click();
    }
  });
  const res = await showModal({
    title: title || '请输入',
    body: field,
    actions: [
      { label: '取消', value: null, kind: 'ghost' },
      {
        label: confirmText, kind: 'primary', value: '__ok__',
        onClick: () => {
          const v = inputEl.value.trim();
          const err = validate ? validate(v) : (v ? null : '不能为空');
          if (err) {
            errEl.textContent = err;
            inputEl.focus();
            return false;
          }
          errEl.textContent = '';
          validated = v;
          return true;
        }
      }
    ]
  });
  return res === '__ok__' ? validated : null;
}

export function toast(message, kind = 'info', ms = 3600) {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const el = h('div', { class: 'toast ' + kind, text: message });
  root.appendChild(el);
  setTimeout(() => {
    el.classList.add('out');
    setTimeout(() => el.remove(), 240);
  }, ms);
}
