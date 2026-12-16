// "Solcast data" dialog (live mode) and the top-bar button that opens it:
// API key, what a fetch would cost, request usage, data stored in this browser,
// and where predictability comes from.

import { SOLCAST, todayAEST, fmtDay } from './config.js';
import {
  getKey, setKey, getUsage, forgetFetched, getAccess, resetAccess, ENDPOINTS, ENDPOINT_LABEL,
} from './solcast.js';
import { el } from './ui.js';

const nf = new Intl.NumberFormat('en-AU');
const plural = (n, one, many = `${one}s`) => `${nf.format(n)} ${n === 1 ? one : many}`;
const skippedText = (n) => (n === 1 ? 'the other request wasn’t sent' : `the other ${nf.format(n)} requests weren’t sent`);

/**
 * @param {{ source, getContext: () => { date, regionLabel, sites, hasPredictabilityFile },
 *           onDataChanged: () => Promise<void> }} opts
 */
export function createSourcePanel({ source, getContext, onDataChanged }) {
  const { solcast, store } = source;
  const dialog = document.getElementById('source-dialog');
  const btn = document.getElementById('source-btn');
  const btnLabel = btn.querySelector('.source-label');

  let running = null;   // { done, total } while fetching
  let lastRun = null;   // result of the last fetch
  let lastReload = 0;

  // ---------- Skeleton ----------
  const keyInput = el('input', {
    type: 'password', id: 'solcast-key', autocomplete: 'off', spellcheck: 'false',
    placeholder: 'Paste your Solcast API key', 'aria-label': 'Solcast API key',
  });
  const keyState = el('p', { class: 'dlg-note' });
  const access = el('div', { class: 'access' });
  const planHead = el('span', { class: 'h3-aside' });
  const planList = el('ul', { class: 'plan' });
  const planNotes = el('ul', { class: 'dlg-notes' });
  const fetchBtn = el('button', { type: 'button', class: 'btn btn-primary', onclick: () => fetchNow() });
  const bar = el('i');
  const progress = el('div', { class: 'progress', hidden: true }, bar);
  const result = el('div', { class: 'fetch-result', 'aria-live': 'polite' });
  const usage = el('dl', { class: 'kv' });
  const stored = el('dl', { class: 'kv' });
  const storageWarn = el('p', { class: 'dlg-note dlg-warn', hidden: true },
    'Browser storage isn’t available here, so fetched data only lasts until you reload.');
  const predNote = el('p', { class: 'dlg-note' });

  dialog.replaceChildren(el('form', { method: 'dialog', class: 'dlg' },
    el('header', { class: 'dlg-head' },
      el('div', {},
        el('h2', { class: 'dlg-title' }, 'Solcast data'),
        el('p', { class: 'dlg-lead' }, 'Irradiance, estimated actuals and forecasts at each site. Everything fetched is kept in this browser, so each request is only paid for once.')),
      el('button', { class: 'icon-btn', value: 'close', 'aria-label': 'Close' }, '×')),

    el('section', { class: 'dlg-sec' },
      el('h3', {}, 'API key'),
      el('div', { class: 'key-row' },
        keyInput,
        el('button', { type: 'button', class: 'btn', onclick: saveKey }, 'Save'),
        el('button', { type: 'button', class: 'btn btn-ghost', onclick: forgetKey }, 'Forget')),
      keyState,
      access),

    el('section', { class: 'dlg-sec' },
      el('h3', {}, 'Fetch', planHead),
      planList, planNotes,
      el('div', { class: 'fetch-row' }, fetchBtn, progress),
      result),

    el('section', { class: 'dlg-sec dlg-cols' },
      el('div', {}, el('h3', {}, 'Requests'), usage),
      el('div', {}, el('h3', {}, 'Stored in this browser'), stored)),

    el('section', { class: 'dlg-sec' },
      el('p', { class: 'dlg-note' }, 'Solcast can’t serve past forecasts, so the forecasts stored here are the only record of what was predicted. Export them before clearing.'),
      storageWarn,
      el('div', { class: 'btn-row' },
        el('button', { type: 'button', class: 'btn', onclick: exportData }, 'Export JSON'),
        el('button', { type: 'button', class: 'btn btn-danger', onclick: clearData }, 'Clear stored data'))),

    el('section', { class: 'dlg-sec' },
      el('h3', {}, 'Predictability'),
      predNote),
  ));

  dialog.addEventListener('click', (e) => { if (e.target === dialog) dialog.close(); });
  keyInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveKey(); } });
  btn.addEventListener('click', open);
  btn.hidden = false;
  updateButton();

  // ---------- Actions ----------
  function open() {
    render();
    dialog.showModal();
    if (!getKey()) keyInput.focus();
  }

  async function saveKey() {
    const key = keyInput.value.trim();
    if (!key) return;
    if (key !== getKey()) resetAccess(); // a different key may have a different plan
    setKey(key);
    updateButton();
    await onDataChanged();
    render();
  }

  async function forgetKey() {
    setKey('');
    resetAccess();
    keyInput.value = '';
    updateButton();
    await onDataChanged();
    render();
  }

  async function fetchNow() {
    if (running) return;
    const ctx = getContext();
    const plan = await solcast.plan(ctx.date, ctx.sites);
    if (!plan.calls.length) return;
    navigator.storage?.persist?.().catch(() => {});   // ask the browser not to evict stored data
    running = { done: 0, total: plan.calls.length };
    lastRun = null;
    result.replaceChildren();
    renderProgress();
    updateButton();
    try {
      lastRun = await solcast.run(plan.calls, {
        onProgress: (p) => {
          running = p;
          renderProgress();
          updateButton();
          if (Date.now() - lastReload > 2500) { lastReload = Date.now(); onDataChanged(); }
        },
      });
    } catch (err) {
      lastRun = { ok: 0, errors: [{ message: err.message }], stopped: err.message, notInPlan: [], skipped: 0, notRun: 0 };
    }
    running = null;
    await onDataChanged();
    updateButton();
    if (dialog.open) render();
  }

  async function exportData() {
    const rows = await store.all();
    const nums = (a) => Array.from(a, (v) => (Number.isNaN(v) ? null : Math.round(v * 1000) / 1000));
    const out = {
      exported_at: new Date().toISOString(),
      source: 'Solcast radiation_and_weather',
      interval_min: 5,
      timezone: 'AEST (UTC+10); index 0 = 00:00–00:05',
      note: 'Forecast values are the latest forecast issued before each interval began; issued[] gives when.',
      records: rows.map((r) => ({
        kind: r.kind,
        date: r.date,
        site_id: r.siteId,
        updated_at: new Date(r.updatedAt).toISOString(),
        final: r.final ?? undefined,
        values: Object.fromEntries(Object.entries(r.values).map(([k, v]) => [k, nums(v)])),
        issued: r.issued ? Array.from(r.issued, (v) => (Number.isNaN(v) ? null : new Date(v).toISOString())) : undefined,
      })),
    };
    const url = URL.createObjectURL(new Blob([JSON.stringify(out)], { type: 'application/json' }));
    el('a', { href: url, download: `solcast-stored-${todayAEST()}.json` }).click();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  async function clearData() {
    // eslint-disable-next-line no-alert
    if (!window.confirm('Delete all Solcast data stored in this browser? Past forecasts can’t be fetched again.')) return;
    await store.clear();
    forgetFetched();
    lastRun = null;
    await onDataChanged();
    render();
  }

  // ---------- Rendering ----------
  function updateButton() {
    const hasKey = Boolean(getKey());
    let st = hasKey ? 'ok' : 'nokey';
    let label = hasKey ? 'Solcast' : 'Add Solcast key';
    let title = hasKey ? 'Solcast data: fetch, usage, stored data' : 'Add a Solcast API key to load live data';
    if (running) {
      st = 'busy';
      label = `Fetching ${running.done}/${running.total}`;
    } else if (lastRun?.errors.length) {
      st = 'error';
      title = lastRun.stopped ?? lastRun.errors[0].message;
    }
    btn.dataset.state = st;
    btnLabel.textContent = label;
    btn.title = title;
    btn.setAttribute('aria-label', label);
  }

  function renderProgress() {
    progress.hidden = !running;
    if (running) bar.style.width = `${(running.done / Math.max(1, running.total)) * 100}%`;
    fetchBtn.disabled = Boolean(running);
    if (running) fetchBtn.textContent = `Fetching ${running.done} of ${running.total}…`;
  }

  async function render() {
    const ctx = getContext();
    const hasKey = Boolean(getKey());
    keyInput.value = getKey();
    keyState.textContent = hasKey
      ? 'Saved in this browser only. Requests go through the local server, because Solcast blocks direct browser calls. The server doesn’t keep the key.'
      : 'Get one from your Solcast account (toolkit.solcast.com.au). It’s saved in this browser only.';

    // Plan
    planHead.textContent = `${ctx.date} · ${ctx.regionLabel} · ${plural(ctx.sites.length, 'site')}`;
    const plan = await solcast.plan(ctx.date, ctx.sites);
    const rows = [];
    if (plan.counts.live) rows.push(['Estimated actuals', 'past 7 days', plan.counts.live]);
    if (plan.counts.historic) rows.push(['Estimated actuals', `historic, ${SOLCAST.historicDays} days around this day`, plan.counts.historic]);
    if (plan.counts.forecast) rows.push(['Forecasts', `next ${plan.forecastHours} h`, plan.counts.forecast]);
    planList.replaceChildren(...(rows.length
      ? rows.map(([what, span, n]) => el('li', {}, el('span', {}, what, el('small', {}, span)), el('b', {}, plural(n, 'request'))))
      : [el('li', { class: 'plan-empty' }, el('span', {}, 'Nothing to fetch for this day'))]));
    planNotes.replaceChildren(...plan.notes.map((t) => el('li', {}, t)));
    if (plan.suggest) {
      planNotes.append(el('li', { class: 'note-action' },
        el('button', { type: 'button', class: 'btn', onclick: async () => { await ctx.goToDate(plan.suggest); render(); } },
          `Show ${fmtDay(plan.suggest)}, the latest day your plan covers`)));
    }

    // What the key's plan includes, as learned from Solcast's answers
    const acc = getAccess();
    const STATE = { ok: 'included', denied: 'not in plan', unknown: 'not checked yet' };
    access.replaceChildren(
      el('span', { class: 'access-label' }, 'Your plan'),
      ...ENDPOINTS.map((e) => el('span', { class: `chip chip-${acc[e]}`, title: STATE[acc[e]] },
        el('i', { 'aria-hidden': 'true' }, acc[e] === 'ok' ? '✓' : acc[e] === 'denied' ? '✕' : '?'),
        `${ENDPOINT_LABEL[e]}`)),
      ENDPOINTS.some((e) => acc[e] !== 'unknown')
        ? el('button', { type: 'button', class: 'linkish', title: 'Forget what the plan includes and check again on the next fetch', onclick: async () => { resetAccess(); await onDataChanged(); render(); } }, 'Re-check')
        : el('span', { class: 'access-hint' }, 'checked on first fetch'),
    );
    access.hidden = !hasKey;

    const total = plan.calls.length;
    if (!running) {
      fetchBtn.disabled = !hasKey || !total;
      fetchBtn.textContent = !hasKey ? 'Add a key first' : total ? `Fetch · ${plural(total, 'request')}` : plan.suggest ? 'Not in your plan' : 'Up to date';
    }
    renderProgress();

    // Last result
    result.replaceChildren();
    if (lastRun) {
      const lines = [el('p', {}, `Stored ${plural(lastRun.ok, 'response')}${lastRun.stopped ? ', then stopped:' : '.'}`)];
      if (lastRun.notInPlan?.length) {
        const prose = { historic: 'historic data', live: 'live data', forecast: 'forecasts' };
        const names = lastRun.notInPlan.map((t) => prose[t]).join(' or ');
        lines.push(el('p', { class: 'dlg-note' },
          `Your Solcast plan doesn’t include ${names}. Solcast refused one test request each, so ${skippedText(lastRun.skipped - lastRun.notInPlan.length)}. They won’t be planned again for this key.`));
      }
      const grouped = new Map();
      for (const e of lastRun.errors) grouped.set(e.message, (grouped.get(e.message) ?? 0) + 1);
      if (grouped.size) {
        lines.push(el('ul', { class: 'errors' }, ...[...grouped].map(([msg, n]) => el('li', {}, n > 1 ? `${msg} (${n}×)` : msg))));
      }
      result.append(...lines);
    }

    // Usage
    const u = getUsage();
    const rate = u.rate;
    usage.replaceChildren(
      kv('Sent today (UTC)', nf.format(u.sentToday)),
      kv('Solcast quota left', rate?.remaining != null
        ? `${nf.format(rate.remaining)}${rate.limit != null ? ` of ${nf.format(rate.limit)}` : ''}`
        : 'After first request'),
    );

    // Stored
    const [nA, nF] = await Promise.all([store.count('actual'), store.count('forecast')]);
    stored.replaceChildren(
      kv('Estimated actuals', plural(nA, 'site-day')),
      kv('Forecasts', plural(nF, 'site-day')),
    );
    storageWarn.hidden = store.persistent;

    predNote.replaceChildren(
      'Computed offline and read from ',
      el('code', {}, 'data/predictability/YYYY-MM-DD.json'),
      ` (one file per day). ${ctx.date}: `,
      el('b', {}, ctx.hasPredictabilityFile ? 'loaded' : 'no file yet'),
      '.',
    );
  }

  const kv = (k, v) => el('div', {}, el('dt', {}, k), el('dd', {}, v));

  return { open, updateButton, isRunning: () => Boolean(running) };
}
