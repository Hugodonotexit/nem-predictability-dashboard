// Draggable day timeline: scrub across the 5-minute dispatch intervals, play/pause,
// with total actual vs forecast output drawn behind the track.

import { STEPS_PER_DAY, MARKET_TZ, fmtClock, fmtMW, isNum } from './config.js';
import { linePath, areaPath, extent } from './charts.js';

const ICON_PLAY = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5.5v13a1 1 0 0 0 1.5.86l10.5-6.5a1 1 0 0 0 0-1.72L9.5 4.64A1 1 0 0 0 8 5.5z"/></svg>';
const ICON_PAUSE = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="6" y="5" width="4.5" height="14" rx="1.2"/><rect x="13.5" y="5" width="4.5" height="14" rx="1.2"/></svg>';
const SPEEDS = [1, 2, 4];
const STEPS_PER_SECOND = 6; // at 1×: 30 market-minutes per second

/**
 * @param {HTMLElement} root
 * @param {{ onChange: (index: number, live: boolean) => void }} opts
 *   live = true while dragging or playing; false once the position settles.
 */
export function createTimeline(root, { onChange }) {
  const n = STEPS_PER_DAY;
  root.innerHTML = `
    <div class="tl-controls">
      <button type="button" class="tl-play" aria-label="Play">${ICON_PLAY}</button>
      <div class="tl-clock"><strong>--:--</strong><span>${MARKET_TZ}</span></div>
      <button type="button" class="tl-speed" aria-label="Playback speed">1×</button>
    </div>
    <div class="tl-body">
      <div class="tl-track" role="slider" tabindex="0" aria-label="Time of day"
           aria-valuemin="0" aria-valuemax="${n - 1}">
        <svg class="tl-chart" viewBox="0 0 ${n - 1} 100" preserveAspectRatio="none" aria-hidden="true">
          <defs><linearGradient id="tl-grad" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stop-opacity="0.5"/><stop offset="1" stop-opacity="0"/>
          </linearGradient></defs>
          <path class="tl-area" fill="url(#tl-grad)"/>
          <path class="tl-actual" vector-effect="non-scaling-stroke"/>
          <path class="tl-forecast" vector-effect="non-scaling-stroke"/>
        </svg>
        <div class="tl-empty" hidden></div>
        <div class="tl-future"></div>
        <div class="tl-hover" hidden></div>
        <div class="tl-cursor"><span class="tl-knob"></span></div>
        <div class="tl-tip" hidden></div>
      </div>
      <div class="tl-ticks">${[0, 3, 6, 9, 12, 15, 18, 21]
        .map((h) => `<span style="left:${(h / 24) * 100}%">${String(h).padStart(2, '0')}</span>`).join('')}</div>
    </div>
    <div class="tl-legend">
      <span><i class="key key-area tl-key-actual"></i><b class="tl-label-actual">Actual</b></span>
      <span><i class="key key-dash tl-key-forecast"></i><b class="tl-label-forecast">Forecast</b></span>
    </div>`;

  const $ = (sel) => root.querySelector(sel);
  const track = $('.tl-track');
  const playBtn = $('.tl-play');
  const speedBtn = $('.tl-speed');
  const clock = $('.tl-clock strong');
  const cursor = $('.tl-cursor');
  const future = $('.tl-future');
  const hover = $('.tl-hover');
  const tip = $('.tl-tip');

  let index = 0;
  let series = { actual: [], forecast: [] };
  let labels = { actual: 'Actual', forecast: 'Forecast' };
  let dragging = false;
  let playing = false;
  let speed = 0;
  let raf = 0;
  let last = 0;
  let acc = 0;

  const pct = (i) => `${(i / (n - 1)) * 100}%`;

  function paint() {
    cursor.style.left = pct(index);
    future.style.left = pct(index);
    clock.textContent = fmtClock(index);
    track.setAttribute('aria-valuenow', index);
    track.setAttribute('aria-valuetext', `${fmtClock(index)} ${MARKET_TZ}`);
  }

  function set(i, live) {
    i = Math.max(0, Math.min(n - 1, Math.round(i)));
    if (i === index && live) return;
    index = i;
    paint();
    onChange(index, live);
  }

  const indexAt = (clientX) => {
    const r = track.getBoundingClientRect();
    return Math.round(Math.min(1, Math.max(0, (clientX - r.left) / r.width)) * (n - 1));
  };

  function showHover(i) {
    hover.hidden = false;
    hover.style.left = pct(i);
    tip.hidden = false;
    tip.style.left = pct(i);
    tip.classList.toggle('flip', i > n * 0.8);
    tip.classList.toggle('flip-left', i < n * 0.12);
    const a = series.actual[i];
    const f = series.forecast[i];
    tip.innerHTML = `<b>${fmtClock(i)}</b>`
      + (isNum(a) || isNum(f) ? `<span>${labels.actual} <em>${fmtMW(a)}</em></span><span>${labels.forecast} <em>${fmtMW(f)}</em></span>` : '');
  }
  function hideHover() { hover.hidden = true; tip.hidden = true; }

  // Dragging
  track.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    pause(false);
    dragging = true;
    track.setPointerCapture(e.pointerId);
    root.classList.add('is-dragging');
    set(indexAt(e.clientX), true);
  });
  track.addEventListener('pointermove', (e) => {
    const i = indexAt(e.clientX);
    if (e.pointerType === 'mouse' || dragging) showHover(i);
    if (dragging) set(i, true);
  });
  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    root.classList.remove('is-dragging');
    hideHover();
    onChange(index, false);
  };
  track.addEventListener('pointerup', endDrag);
  track.addEventListener('pointercancel', endDrag);
  track.addEventListener('pointerleave', () => { if (!dragging) hideHover(); });

  // Keyboard: ←/→ 5 min, Shift or PgUp/PgDn 1 h, Home/End.
  track.addEventListener('keydown', (e) => {
    const big = 12;
    const moves = {
      ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageDown: -big, PageUp: big,
    };
    let next = null;
    if (e.key in moves) next = index + moves[e.key] * (e.shiftKey && Math.abs(moves[e.key]) === 1 ? big : 1);
    if (e.key === 'Home') next = 0;
    if (e.key === 'End') next = n - 1;
    if (next == null) return;
    e.preventDefault();
    pause(false);
    set(next, false);
  });

  // Playback
  function tick(ts) {
    if (!playing) return;
    if (!last) last = ts;
    acc += ((ts - last) / 1000) * STEPS_PER_SECOND * SPEEDS[speed];
    last = ts;
    if (acc >= 1) {
      const step = Math.floor(acc);
      acc -= step;
      if (index + step >= n - 1) {
        set(n - 1, true);
        pause();
        return;
      }
      set(index + step, true);
    }
    raf = requestAnimationFrame(tick);
  }

  function play() {
    if (playing) return;
    if (index >= n - 1) set(0, true);
    playing = true;
    last = 0;
    acc = 0;
    root.classList.add('is-playing');
    playBtn.innerHTML = ICON_PAUSE;
    playBtn.setAttribute('aria-label', 'Pause');
    raf = requestAnimationFrame(tick);
  }

  function pause(settle = true) {
    if (!playing) return;
    playing = false;
    cancelAnimationFrame(raf);
    root.classList.remove('is-playing');
    playBtn.innerHTML = ICON_PLAY;
    playBtn.setAttribute('aria-label', 'Play');
    if (settle) onChange(index, false);
  }

  playBtn.addEventListener('click', () => (playing ? pause() : play()));
  speedBtn.addEventListener('click', () => {
    speed = (speed + 1) % SPEEDS.length;
    speedBtn.textContent = `${SPEEDS[speed]}×`;
  });

  return {
    /** Move without firing onChange. */
    setIndex(i) { index = Math.max(0, Math.min(n - 1, i)); paint(); },
    getIndex: () => index,
    toggle: () => (playing ? pause() : play()),
    setSeries(actual, forecast) {
      series = { actual, forecast };
      const hi = (extent([actual, forecast])[1] || 1) * 1.08;
      const y = (v) => 100 - (v / hi) * 90;
      const night = (arr) => Array.from(arr, (v) => (v > 0.5 ? v : null));
      $('.tl-area').setAttribute('d', areaPath(night(actual), y, 100));
      $('.tl-actual').setAttribute('d', linePath(night(actual), y));
      $('.tl-forecast').setAttribute('d', linePath(night(forecast), y));
    },
    /** Series names for the legend and tooltip. */
    setLabels(next) {
      labels = { ...labels, ...next };
      $('.tl-label-actual').textContent = labels.actual;
      $('.tl-label-forecast').textContent = labels.forecast;
    },
    /** Text over an empty track (e.g. no data for the day); null to clear. */
    setMessage(text) {
      const box = $('.tl-empty');
      box.hidden = !text;
      box.textContent = text ?? '';
    },
  };
}
