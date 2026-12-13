// 共享主题切换、轻关闭弹窗降级与工具函数
const THEME_KEY = 'llm-usage-theme';

function systemTheme() {
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function currentTheme() {
  const attr = document.documentElement.dataset.theme;
  if (attr === 'dark' || attr === 'light') return attr;
  return systemTheme();
}

export function applyTheme(theme) {
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (theme === 'dark' || theme === 'light') {
    document.documentElement.dataset.theme = theme;
    if (meta) meta.content = theme;
  } else {
    delete document.documentElement.dataset.theme;
    if (meta) meta.content = 'light dark';
  }
  syncThemeButtons();
}

export function syncThemeButtons() {
  const active = currentTheme();
  const nextLabel = active === 'dark' ? '切换到浅色主题' : '切换到深色主题';
  for (const btn of document.querySelectorAll('.theme-toggle')) {
    btn.setAttribute('aria-label', nextLabel);
    btn.title = nextLabel;
  }
}

export function toggleTheme() {
  const next = currentTheme() === 'dark' ? 'light' : 'dark';
  try {
    if (next === systemTheme()) localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, next);
  } catch {}
  applyTheme(next === systemTheme() ? null : next);
}

export function initThemeToggle(selector = '.theme-toggle') {
  syncThemeButtons();
  for (const btn of document.querySelectorAll(selector)) {
    btn.addEventListener('click', toggleTheme);
  }
  window.addEventListener('storage', event => {
    if (event.key !== THEME_KEY) return;
    applyTheme(event.newValue === 'dark' || event.newValue === 'light' ? event.newValue : null);
  });
  window.matchMedia?.('(prefers-color-scheme: dark)').addEventListener?.('change', () => {
    syncThemeButtons();
  });
}

// 配合 <dialog closedby="any">：Safari 暂不支持 closedby 时降级为点击背景关闭
export function bindDialogLightDismiss(dialog) {
  if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return;
  dialog.addEventListener('click', event => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    const inside = (
      rect.top <= event.clientY
      && event.clientY <= rect.top + rect.height
      && rect.left <= event.clientX
      && event.clientX <= rect.left + rect.width
    );
    if (!inside) dialog.close();
  });
}

export async function copyToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }
  const input = document.createElement('textarea');
  input.value = text;
  input.setAttribute('readonly', '');
  input.style.position = 'fixed';
  input.style.opacity = '0';
  document.body.append(input);
  input.select();
  document.execCommand('copy');
  input.remove();
}

export function debounce(fn, delay = 120) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), delay);
  };
}
