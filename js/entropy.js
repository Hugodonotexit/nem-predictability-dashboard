// The entropy measures assessed in Karimi-Arpanahi, Pourmousavi & Mahdavi (2023),
// "Quantifying the predictability of renewable energy data for improving power systems
// decision-making", Patterns 4, 100708 (https://doi.org/10.1016/j.patter.2023.100708).
//
// Each follows the code the authors published (github.com/sahand-karimi/
// Measuring_Predictability_Renewable_Energy), which calls pyentrp for PE and WPE, antropy for
// SpE and SaE, and their own function for DE. Normalised entropies are 0–1, higher is less
// predictable; the paper's predictability is 1 − entropy (its Equation 15).
//
// Gaps (NaN) are allowed, unlike the paper's cleaned data: patterns and templates that touch
// a gap are left out, and SpE fills gaps with the mean before the FFT.

const isNum = (v) => typeof v === 'number' && Number.isFinite(v);

const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
export const factorial = (n) => FACT[n];

/** Block means of `factor` samples; a block with any gap is a gap (the paper averages, §Time series resampling). */
export function resample(x, factor) {
  if (factor === 1) return Float64Array.from(x);
  const out = new Float64Array(Math.floor(x.length / factor));
  for (let b = 0; b < out.length; b++) {
    let sum = 0;
    for (let k = b * factor, end = k + factor; k < end; k++) sum += x[k];
    out[b] = sum / factor; // NaN if any sample is NaN
  }
  return out;
}

/** Mean and population standard deviation of the finite values, and how many there are. */
export function stats(x) {
  let n = 0;
  let sum = 0;
  for (const v of x) if (isNum(v)) { n++; sum += v; }
  const mean = n ? sum / n : NaN;
  let ss = 0;
  for (const v of x) if (isNum(v)) ss += (v - mean) ** 2;
  return { n, mean, std: n ? Math.sqrt(ss / n) : NaN };
}

// ---------- Permutation entropy (Bandt & Pompe 2002) and weighted PE (Fadlallah et al. 2013) ----------

/**
 * Normalised (weighted) permutation entropy, as pyentrp's permutation_entropy and
 * weighted_permutation_entropy with delay 1 and normalize=True. Each window of `d` samples
 * gets its ordinal pattern's Lehmer code (ties rank by position, as pyentrp); WPE weighs each
 * window by its variance. Returns null if no window has weight.
 */
export function permutationEntropy(x, d, weighted = false) {
  const bins = new Float64Array(factorial(d));
  let total = 0;
  const last = x.length - d;
  outer: for (let t = 0; t <= last; t++) {
    let mean = 0;
    for (let k = 0; k < d; k++) {
      const v = x[t + k];
      if (v !== v) continue outer; // window touches a gap
      mean += v;
    }
    let code = 0;
    for (let i = 0; i < d - 1; i++) {
      const xi = x[t + i];
      let smaller = 0;
      for (let k = i + 1; k < d; k++) if (x[t + k] < xi) smaller++;
      code = code * (d - i) + smaller;
    }
    let w = 1;
    if (weighted) {
      mean /= d;
      w = 0;
      for (let k = 0; k < d; k++) w += (x[t + k] - mean) ** 2;
      w /= d;
    }
    bins[code] += w;
    total += w;
  }
  if (!(total > 0)) return null;
  let h = 0;
  for (const b of bins) {
    if (b > 0) {
      const p = b / total;
      h -= p * Math.log2(p);
    }
  }
  return h / Math.log2(bins.length);
}

// ---------- Spectral entropy (Inouye et al. 1991) ----------

/** In-place iterative radix-2 FFT; length a power of two. */
function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    const half = len >> 1;
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < half; k++) {
        const a = i + k;
        const b = a + half;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
}

const chirps = new Map(); // N -> FFT of Bluestein's chirp filter, shared by every site

/** |X_k|² of the N-point DFT for k = 0..floor(N/2), any N (Bluestein's algorithm), up to a constant factor. */
function dftPower(x) {
  const N = x.length;
  const half = Math.floor(N / 2);
  const out = new Float64Array(half + 1);
  if ((N & (N - 1)) === 0) {
    const re = Float64Array.from(x);
    const im = new Float64Array(N);
    fft(re, im);
    for (let k = 0; k <= half; k++) out[k] = re[k] * re[k] + im[k] * im[k];
    return out;
  }
  let M = 1;
  while (M < 2 * N - 1) M <<= 1;
  const angle = (k) => (Math.PI * ((k * k) % (2 * N))) / N; // exact k² mod 2N keeps the phase precise
  let B = chirps.get(N);
  if (!B) {
    const re = new Float64Array(M);
    const im = new Float64Array(M);
    for (let k = 0; k < N; k++) {
      re[k] = Math.cos(angle(k));
      im[k] = Math.sin(angle(k));
      if (k) { re[M - k] = re[k]; im[M - k] = im[k]; }
    }
    fft(re, im);
    B = { re, im };
    if (chirps.size > 8) chirps.clear();
    chirps.set(N, B);
  }
  const re = new Float64Array(M);
  const im = new Float64Array(M);
  for (let k = 0; k < N; k++) {
    const a = angle(k);
    re[k] = x[k] * Math.cos(a);
    im[k] = -x[k] * Math.sin(a);
  }
  fft(re, im);
  // Multiply by the filter, then inverse FFT as the conjugate of a forward FFT. |w_k| = 1, so the
  // power of X_k is the power of the convolution (times 1/M², which normalising removes).
  for (let k = 0; k < M; k++) {
    const r = re[k] * B.re[k] - im[k] * B.im[k];
    const i = re[k] * B.im[k] + im[k] * B.re[k];
    re[k] = r;
    im[k] = -i;
  }
  fft(re, im);
  for (let k = 0; k <= half; k++) out[k] = re[k] * re[k] + im[k] * im[k];
  return out;
}

/**
 * Normalised spectral entropy, as antropy's spectral_entropy(sf=1, method='fft', normalize=True):
 * scipy's one-sided periodogram (mean removed, boxcar window, N-point DFT), normalised to sum
 * to 1, Shannon entropy in bits ÷ log2(number of frequency bins, DC included).
 */
export function spectralEntropy(x) {
  const { n, mean } = stats(x);
  if (!n) return null;
  const y = Float64Array.from(x, (v) => (isNum(v) ? v - mean : 0)); // gaps take the mean
  const N = y.length;
  const psd = dftPower(y);
  const top = N % 2 === 0 ? psd.length - 1 : psd.length; // the Nyquist bin isn't doubled
  for (let k = 1; k < top; k++) psd[k] *= 2;
  let total = 0;
  for (const v of psd) total += v;
  if (!(total > 0)) return null;
  let h = 0;
  for (const v of psd) {
    if (v > 0) {
      const p = v / total;
      h -= p * Math.log2(p);
    }
  }
  return h / Math.log2(psd.length);
}

// ---------- Dispersion entropy (Rostaghi & Azami 2016) ----------

/** erfc with fractional error < 1.2e-7 (Numerical Recipes' erfcc). */
function erfc(x) {
  const z = Math.abs(x);
  const t = 1 / (1 + 0.5 * z);
  const r = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418
    + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587
    + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? r : 2 - r;
}
const normCdf = (z) => 0.5 * erfc(-z / Math.SQRT2);

/** Python's round(): halves go to the even neighbour. */
function roundHalfEven(v) {
  const f = Math.floor(v);
  const d = v - f;
  if (d > 0.5) return f + 1;
  if (d < 0.5) return f;
  return f % 2 === 0 ? f : f + 1;
}

/**
 * Normalised dispersion entropy, as the authors' disp_entropy(series, d, c): each sample is mapped
 * to one of c classes through the normal CDF (the series' mean and standard deviation), and the
 * entropy of the d-sample class patterns is divided by log2(c^d).
 */
export function dispersionEntropy(x, d = 5, c = 5) {
  const { n, mean, std } = stats(x);
  if (!n || !(std > 0)) return null;
  const cls = new Int8Array(x.length);
  for (let t = 0; t < x.length; t++) {
    const v = x[t];
    cls[t] = isNum(v) ? Math.min(c, Math.max(1, roundHalfEven(c * normCdf((v - mean) / std) + 0.5))) : 0;
  }
  const counts = new Float64Array(c ** d);
  let total = 0;
  outer: for (let t = 0; t <= x.length - d; t++) {
    let key = 0;
    for (let k = 0; k < d; k++) {
      const z = cls[t + k];
      if (!z) continue outer;
      key = key * c + (z - 1);
    }
    counts[key]++;
    total++;
  }
  if (!total) return null;
  let h = 0;
  for (const v of counts) {
    if (v > 0) {
      const p = v / total;
      h -= p * Math.log2(p);
    }
  }
  return h / Math.log2(counts.length);
}

// ---------- Sample entropy (Richman & Moorman 2000) ----------

/**
 * Pairs of templates x[t..t+L-1] (t < T, no gaps) whose Chebyshev distance is below r.
 * Templates are binned into cells of side r/2. Two templates whose cells are at most one step
 * apart in every coordinate always match, so those pairs are counted without comparing; two whose
 * cells are three or more steps apart in any coordinate never do. Only coordinates two steps apart
 * need comparing. That keeps long runs of similar values (night-time zeros) from costing N².
 */
function matchingPairs(x, T, L, r) {
  const side = r / 2;
  const starts = [];
  let lo = Infinity;
  let hi = -Infinity;
  outer: for (let t = 0; t < T; t++) {
    for (let k = 0; k < L; k++) if (x[t + k] !== x[t + k]) continue outer;
    starts.push(t);
    for (let k = 0; k < L; k++) {
      const c = Math.floor(x[t + k] / side);
      if (c < lo) lo = c;
      if (c > hi) hi = c;
    }
  }
  const n = starts.length;
  if (n < 2) return 0;
  const K = hi - lo + 5; // digits 0..K-1 leave room for the ±2 neighbour offsets
  if (K ** L >= 2 ** 52) return matchingPairsBrute(x, starts, L, r); // cells too fine to key; rare

  // Cell key per template, then templates grouped by cell, values copied contiguously.
  const keys = new Float64Array(n);
  for (let j = 0; j < n; j++) {
    let key = 0;
    for (let k = 0; k < L; k++) key = key * K + (Math.floor(x[starts[j] + k] / side) - lo + 2);
    keys[j] = key;
  }
  const order = Array.from({ length: n }, (_, j) => j).sort((a, b) => keys[a] - keys[b]);
  const vals = new Float64Array(n * L);
  const firsts = [];
  const counts = [];
  const cellKeys = [];
  order.forEach((j, pos) => {
    for (let k = 0; k < L; k++) vals[pos * L + k] = x[starts[j] + k];
    if (cellKeys.length && cellKeys[cellKeys.length - 1] === keys[j]) counts[counts.length - 1]++;
    else { cellKeys.push(keys[j]); firsts.push(pos); counts.push(1); }
  });
  // key -> cell number: a flat array when the grid is small enough (it usually is), else a Map.
  const size = K ** L;
  let cellOf;
  if (size <= 1 << 22) {
    const dense = new Int32Array(size).fill(-1);
    cellKeys.forEach((key, c) => { dense[key] = c; });
    cellOf = (key) => dense[key];
  } else {
    const map = new Map(cellKeys.map((key, c) => [key, c]));
    cellOf = (key) => map.get(key) ?? -1;
  }

  // Neighbour offsets in {-2..2}^L whose first non-zero entry is positive (each cell pair once):
  // the key difference, and the coordinates two steps apart, the only ones that may not match.
  const offsets = [];
  for (let code = 0; code < 5 ** L; code++) {
    const o = [];
    for (let k = 0, c = code; k < L; k++, c = Math.floor(c / 5)) o.push((c % 5) - 2);
    if (!(o.find((v) => v !== 0) > 0)) continue;
    offsets.push({ delta: o.reduce((a, v) => a * K + v, 0), check: Int8Array.from(o.flatMap((v, k) => (Math.abs(v) === 2 ? [k] : []))) });
  }

  let pairs = 0;
  for (let c = 0; c < cellKeys.length; c++) {
    const key = cellKeys[c];
    const a0 = firsts[c];
    const ga = counts[c];
    pairs += (ga * (ga - 1)) / 2; // same cell
    for (const { delta, check } of offsets) {
      const o = cellOf(key + delta);
      if (o < 0) continue;
      const b0 = firsts[o];
      const gb = counts[o];
      const nc = check.length;
      if (!nc) { pairs += ga * gb; continue; } // at most one step apart everywhere: all match
      for (let a = a0 * L, aEnd = (a0 + ga) * L; a < aEnd; a += L) {
        for (let b = b0 * L, bEnd = (b0 + gb) * L; b < bEnd; b += L) {
          let q = 0;
          while (q < nc) {
            const k = check[q];
            const diff = vals[a + k] - vals[b + k];
            if (diff >= r || diff <= -r) break;
            q++;
          }
          if (q === nc) pairs++;
        }
      }
    }
  }
  return pairs;
}

function matchingPairsBrute(x, starts, L, r) {
  let pairs = 0;
  for (let i = 0; i < starts.length; i++) {
    for (let j = i + 1; j < starts.length; j++) {
      let k = 0;
      while (k < L && Math.abs(x[starts[i] + k] - x[starts[j] + k]) < r) k++;
      if (k === L) pairs++;
    }
  }
  return pairs;
}

/**
 * Sample entropy as antropy's sample_entropy(order=m) with the Chebyshev distance and tolerance
 * r = 0.2 × standard deviation: −ln(A/B), where B and A count matching pairs of the first N − m
 * templates of length m and m + 1. Returns { sampen, ratio: A/B }, or null when B is 0.
 */
export function sampleEntropy(x, m = 3, rFactor = 0.2) {
  const { std } = stats(x);
  const r = rFactor * std;
  if (!(r > 0)) return null;
  const T = x.length - m;
  const B = matchingPairs(x, T, m, r);
  if (!B) return null;
  const A = matchingPairs(x, T, m + 1, r);
  return { sampen: A ? -Math.log(A / B) : Infinity, ratio: A / B };
}
